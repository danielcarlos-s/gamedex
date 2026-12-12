// Sincronização OAuth via Worker para GOG, Epic Games (PC + Mobile Android) e Amazon Games, mais ponte local (PC/ADB).
// Sem DOM e sem texto para o usuário: falhas viram `throw { code }`.

import { workerEndpoint } from './steam.js';

/** @typedef {import('../data/model.js').IncomingGame} IncomingGame */

const WORKER_CODES = [
  'origin_not_allowed', 'not_found', 'store_upstream', 'auth_invalid', 'auth_expired', 'misconfigured', 'bad_request',
];
const EPIC_CATALOG_CHUNK = 28;

export const GOG_LOGIN_URL = 'https://auth.gog.com/auth?' + new URLSearchParams({
  client_id: '46899977096215655',
  layout: 'client2',
  redirect_uri: 'https://embed.gog.com/on_login_success?origin=client',
  response_type: 'code',
});

export const EPIC_LOGIN_URL = 'https://www.epicgames.com/id/login?redirectUrl='
  + encodeURIComponent('https://www.epicgames.com/id/api/redirect?clientId=34a02cf8f4414e29b15921876da36f9a&responseType=code');

/**
 * Codifica bytes em base64url sem `=`.
 * @param {Uint8Array} bytes
 * @returns {string}
 */
function base64Url(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Gera uma sessão PKCE nova para o login da Amazon Games (protocolo LWA / Nile).
 * O navegador guarda `{ clientId, codeVerifier, serial }` em memória/sessão até o usuário colar a URL de retorno.
 * @returns {Promise<{ url: string, clientId: string, codeVerifier: string, serial: string }>}
 */
export async function createAmazonLoginSession() {
  const verifierBytes = new Uint8Array(32);
  crypto.getRandomValues(verifierBytes);
  const codeVerifier = base64Url(verifierBytes);

  const hashBuf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(codeVerifier));
  const challenge = base64Url(new Uint8Array(hashBuf));

  const serialBytes = new Uint8Array(16);
  crypto.getRandomValues(serialBytes);
  const serial = [...serialBytes].map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
  const clientId = [...new TextEncoder().encode(`${serial}#A2UMVHOX7UP4V7`)]
    .map((b) => b.toString(16).padStart(2, '0')).join('');

  const url = 'https://www.amazon.com/ap/signin?' + new URLSearchParams({
    'openid.ns': 'http://specs.openid.net/auth/2.0',
    'openid.claimed_id': 'http://specs.openid.net/auth/2.0/identifier_select',
    'openid.identity': 'http://specs.openid.net/auth/2.0/identifier_select',
    'openid.mode': 'checkid_setup',
    'openid.oa2.scope': 'device_auth_access',
    'openid.ns.oa2': 'http://www.amazon.com/ap/ext/oauth/2',
    'openid.oa2.response_type': 'code',
    'openid.oa2.code_challenge_method': 'S256',
    'openid.oa2.client_id': `device:${clientId}`,
    language: 'en_US',
    marketPlaceId: 'ATVPDKIKX0DER',
    'openid.return_to': 'https://www.amazon.com',
    'openid.pape.max_auth_age': '0',
    'openid.assoc_handle': 'amzn_sonic_games_launcher',
    pageId: 'amzn_sonic_games_launcher',
    'openid.oa2.code_challenge': challenge,
  });
  return { url, clientId, codeVerifier, serial };
}

/**
 * POST JSON no Worker com tradução padronizada de códigos de erro.
 * @param {string} workerUrl
 * @param {string} path
 * @param {Record<string, any>} payload
 * @returns {Promise<any>}
 */
async function postWorker(workerUrl, path, payload) {
  const url = workerEndpoint(workerUrl, path);
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch {
    throw { code: 'network' };
  }
  /** @type {any} */ let body = null;
  try { body = await res.json(); } catch { /* tratado abaixo */ }
  if (!res.ok) {
    const code = typeof body?.error === 'string' && WORKER_CODES.includes(body.error) ? body.error : 'store_upstream';
    throw { code };
  }
  if (!body || typeof body !== 'object') throw { code: 'store_upstream' };
  return body;
}

// ---------------------------------------------------------------- GOG

/**
 * Troca o código (ou URL `on_login_success?code=...`) por `{ refreshToken, userId }`.
 * @param {string} workerUrl
 * @param {string} codeOrUrl
 * @returns {Promise<{ refreshToken: string, userId: string|null }>}
 */
export async function connectGog(workerUrl, codeOrUrl) {
  const code = String(codeOrUrl ?? '').trim();
  if (!code) throw { code: 'bad_request' };
  const b = await postWorker(workerUrl, '/gog/auth', { code });
  if (typeof b.refreshToken !== 'string' || !b.refreshToken) throw { code: 'store_upstream' };
  return { refreshToken: b.refreshToken, userId: b.userId ?? null };
}

/**
 * Busca a biblioteca da GOG pelo Worker. Devolve também o `refreshToken` atualizado (rotação OAuth).
 * @param {string} workerUrl
 * @param {string} refreshToken
 * @returns {Promise<{ games: IncomingGame[], refreshToken: string }>}
 */
export async function fetchGogOwned(workerUrl, refreshToken) {
  const b = await postWorker(workerUrl, '/gog/owned', { refreshToken: String(refreshToken ?? '').trim() });
  if (!Array.isArray(b.games)) throw { code: 'store_upstream' };
  const games = b.games.map((/** @type {any} */ g, /** @type {number} */ i) => {
    /** @type {IncomingGame} */
    const row = {
      title: String(g.title ?? ''),
      store: 'gog',
      storeGameId: String(g.id ?? ''),
      source: 'api',
      row: i + 1,
    };
    if (Array.isArray(g.genres) && g.genres.length) row.genres = g.genres.map(String);
    return row;
  });
  return { games, refreshToken: typeof b.refreshToken === 'string' && b.refreshToken ? b.refreshToken : refreshToken };
}

// ---------------------------------------------------------------- Epic Games (PC + Mobile)

/**
 * Troca o código/JSON da Epic por `{ refreshToken, displayName }`.
 * @param {string} workerUrl
 * @param {string} codeOrJson
 * @returns {Promise<{ refreshToken: string, displayName: string|null }>}
 */
export async function connectEpic(workerUrl, codeOrJson) {
  const code = String(codeOrJson ?? '').trim();
  if (!code) throw { code: 'bad_request' };
  const b = await postWorker(workerUrl, '/epic/auth', { code });
  if (typeof b.refreshToken !== 'string' || !b.refreshToken) throw { code: 'store_upstream' };
  return { refreshToken: b.refreshToken, displayName: b.displayName ?? null };
}

/**
 * Busca a biblioteca da Epic Games (PC + Mobile Android).
 * - Jogos com plataforma `pc` entram em `store: 'epic'`.
 * - Jogos com plataforma `android` entram na loja mobile devolvida por `ensureMobileStore()` (ex.: "Epic Mobile").
 * - Jogos presentes nas duas plataformas geram duas entradas para o `planMerge` juntar num mesmo card com 2 selos.
 * @param {string} workerUrl
 * @param {string} refreshToken
 * @param {{ ensureMobileStore?: () => Promise<string>|string }} [options]
 * @returns {Promise<{ games: IncomingGame[], refreshToken: string, pcCount: number, mobileCount: number }>}
 */
export async function fetchEpicOwned(workerUrl, refreshToken, options = {}) {
  const b = await postWorker(workerUrl, '/epic/owned', { refreshToken: String(refreshToken ?? '').trim() });
  if (!Array.isArray(b.games)) throw { code: 'store_upstream' };
  const rawGames = [...b.games];

  if (Array.isArray(b.pendingCatalog) && b.pendingCatalog.length && typeof b.catalogToken === 'string') {
    for (let i = 0; i < b.pendingCatalog.length; i += EPIC_CATALOG_CHUNK) {
      const batches = b.pendingCatalog.slice(i, i + EPIC_CATALOG_CHUNK);
      const extra = await postWorker(workerUrl, '/epic/catalog', { catalogToken: b.catalogToken, batches });
      if (Array.isArray(extra?.games)) rawGames.push(...extra.games);
    }
  }

  const hasAndroid = rawGames.some((g) => Array.isArray(g?.platforms) && g.platforms.includes('android'));
  const mobileStore = hasAndroid && options.ensureMobileStore ? await options.ensureMobileStore() : 'epic';

  /** @type {IncomingGame[]} */
  const games = [];
  let pcCount = 0;
  let mobileCount = 0;
  let rowNum = 1;

  for (const g of rawGames) {
    const plats = Array.isArray(g?.platforms) && g.platforms.length ? g.platforms : ['pc'];
    const targets = [];
    if (plats.includes('pc')) { targets.push('epic'); pcCount++; }
    if (plats.includes('android')) { targets.push(mobileStore); mobileCount++; }
    if (!targets.length) { targets.push('epic'); pcCount++; }

    for (const store of [...new Set(targets)]) {
      /** @type {IncomingGame} */
      const item = {
        title: String(g.title ?? ''),
        store: /** @type {any} */ (store),
        storeGameId: String(g.id ?? ''),
        source: 'api',
        row: rowNum++,
      };
      if (g.developer) item.developer = String(g.developer);
      if (Number.isInteger(g.year)) item.year = g.year;
      if (typeof g.coverUrl === 'string' && g.coverUrl.startsWith('https://')) item.coverUrl = g.coverUrl;
      games.push(item);
    }
  }

  return {
    games,
    refreshToken: typeof b.refreshToken === 'string' && b.refreshToken ? b.refreshToken : refreshToken,
    pcCount,
    mobileCount,
  };
}

// ---------------------------------------------------------------- Amazon Games

/**
 * Registra o dispositivo LWA da Amazon e devolve `{ refreshToken, serial }`.
 * @param {string} workerUrl
 * @param {string} redirectUrlOrCode
 * @param {{ clientId: string, codeVerifier: string, serial: string }} session
 * @returns {Promise<{ refreshToken: string, serial: string }>}
 */
export async function connectAmazon(workerUrl, redirectUrlOrCode, session) {
  const code = String(redirectUrlOrCode ?? '').trim();
  if (!code || !session?.clientId || !session?.codeVerifier || !session?.serial) throw { code: 'bad_request' };
  const b = await postWorker(workerUrl, '/amazon/auth', {
    code,
    clientId: session.clientId,
    codeVerifier: session.codeVerifier,
    serial: session.serial,
  });
  if (typeof b.refreshToken !== 'string' || !b.refreshToken) throw { code: 'store_upstream' };
  return { refreshToken: b.refreshToken, serial: String(b.serial || session.serial) };
}

/**
 * Busca 100% dos jogos resgatados na conta Amazon Games / Prime Gaming.
 * @param {string} workerUrl
 * @param {{ refreshToken: string, serial: string }} auth
 * @returns {Promise<{ games: IncomingGame[] }>}
 */
export async function fetchAmazonOwned(workerUrl, auth) {
  if (!auth?.refreshToken || !auth?.serial) throw { code: 'bad_request' };
  const b = await postWorker(workerUrl, '/amazon/owned', {
    refreshToken: String(auth.refreshToken).trim(),
    serial: String(auth.serial).trim(),
  });
  if (!Array.isArray(b.games)) throw { code: 'store_upstream' };
  const games = b.games.map((/** @type {any} */ g, /** @type {number} */ i) => {
    /** @type {IncomingGame} */
    const row = {
      title: String(g.title ?? ''),
      store: 'amazon',
      storeGameId: String(g.id ?? ''),
      source: 'api',
      row: i + 1,
    };
    if (g.developer) row.developer = String(g.developer);
    if (Number.isInteger(g.year)) row.year = g.year;
    if (Array.isArray(g.genres) && g.genres.length) row.genres = g.genres.map(String);
    return row;
  });
  return { games };
}

// ---------------------------------------------------------------- Sincronizador local (PC / Android ADB)

/**
 * Busca os jogos detectados pelo script local `node tools/sync-local.mjs --serve` (`http://127.0.0.1:8789/local/owned`).
 * @param {string} [baseUrl]
 * @returns {Promise<{ gamedexSync: number, games: any[], sources?: string[] }>}
 */
export async function fetchLocalSync(baseUrl = 'http://127.0.0.1:8789') {
  const url = workerEndpoint(baseUrl, '/local/owned');
  let res;
  try {
    res = await fetch(url, { headers: { Accept: 'application/json' } });
  } catch {
    throw { code: 'local_sync_offline' };
  }
  /** @type {any} */ let body = null;
  try { body = await res.json(); } catch { throw { code: 'backup_invalid' }; }
  if (!res.ok || !body || !Array.isArray(body.games)) throw { code: 'backup_invalid' };
  return body;
}
