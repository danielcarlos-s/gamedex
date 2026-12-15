// Rotas OAuth e biblioteca das outras lojas no Cloudflare Worker: GOG, Epic Games (PC + Android) e Amazon Games.
// Zero estado no servidor: tokens ficam apenas no IndexedDB do navegador do usuário, nunca em log nem em cache de borda.
//
// Rotas (POST, JSON, Cache-Control: no-store):
//   /gog/auth       { code }                                    → { refreshToken, userId }
//   /gog/owned      { refreshToken }                            → { count, fetchedAt, refreshToken, games }
//   /epic/auth      { code }                                    → { refreshToken, displayName }
//   /epic/owned     { refreshToken }                            → { count, fetchedAt, refreshToken, games, pendingCatalog?, catalogToken? }
//   /epic/catalog   { catalogToken, batches }                   → { games }
//   /amazon/auth    { code, clientId, codeVerifier, serial }    → { refreshToken, serial }
//   /amazon/owned   { refreshToken, serial }                    → { count, fetchedAt, games }

const SEARCH_TTL = 7 * 24 * 60 * 60;
const MAX_BODY_BYTES = 262144;
const MAX_TOKEN_LEN = 32768;

// Credenciais públicas dos clientes oficiais (mesmas usadas por Heroic / Legendary / Lutris / Nile).
const GOG_CLIENT_ID = '46899977096215655';
const GOG_CLIENT_SECRET = '9d85c43b1482497dbbce61f6e4aa173a433796eeae2ca8c5f6129f2dc4de46d9';
const GOG_REDIRECT = 'https://embed.gog.com/on_login_success?origin=client';
const GOG_MAX_PAGES = 25;

const EPIC_CLIENT_ID = '34a02cf8f4414e29b15921876da36f9a';
const EPIC_CLIENT_SECRET = 'daafbccc737745039dffe53d94fc76cf';
const EPIC_BASIC = btoa(`${EPIC_CLIENT_ID}:${EPIC_CLIENT_SECRET}`);
const EPIC_UA = 'UELauncher/11.0.1-14907503+++Portal+Release-Live Windows/10.0.19041.1.256.64bit';
const EPIC_OAUTH = 'https://account-public-service-prod03.ol.epicgames.com/account/api/oauth/token';
const EPIC_LAUNCHER = 'https://launcher-public-service-prod06.ol.epicgames.com/launcher/api/public/assets';
const EPIC_LIBRARY = 'https://library-service.live.use1a.on.epicgames.com/library/api/public/items';
const EPIC_CATALOG = 'https://catalog-public-service-prod06.ol.epicgames.com/catalog/api/shared/namespace';
const EPIC_LIBRARY_MAX_PAGES = 12;
const EPIC_CATALOG_BATCH_LIMIT = 28; // mantém folga abaixo do limite de 50 subrequests do plano gratuito

const AMAZON_API = 'https://api.amazon.com';
const AMAZON_ENTITLEMENTS = 'https://gaming.amazon.com/api/distribution/entitlements';
const AMAZON_KEY_ID = 'd5dc8b8b-86c8-4fc4-ae93-18c0def5314d';
const AMAZON_MAX_PAGES = 35;

/**
 * @param {unknown} body
 * @param {number} status
 * @param {Record<string, string>} headers
 * @returns {Response}
 */
function jsonNoStore(body, status, headers) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
  });
}

/**
 * Lê o JSON do corpo da requisição com limite de tamanho.
 * @param {Request} request
 * @returns {Promise<Record<string, any>>}
 */
async function readBody(request) {
  const len = Number(request.headers?.get?.('content-length') || 0);
  if (len > MAX_BODY_BYTES) throw { code: 'bad_request' };
  let data;
  try {
    data = await request.json();
  } catch {
    throw { code: 'bad_request' };
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw { code: 'bad_request' };
  return /** @type {Record<string, any>} */ (data);
}

/**
 * Faz fetch sem vazar URL/tokens em caso de falha de rede.
 * @param {string} url
 * @param {RequestInit & { cf?: Record<string, any> }} [init]
 * @returns {Promise<Response>}
 */
async function safeFetch(url, init) {
  try {
    return await fetch(url, init);
  } catch {
    throw { code: 'store_upstream' };
  }
}

/**
 * @param {unknown} v
 * @returns {number|null}
 */
function parseYear(v) {
  const m = String(v ?? '').match(/\b(19|20)\d{2}\b/);
  return m ? Number(m[0]) : null;
}

// ============================================================================
// GOG
// ============================================================================

/**
 * Aceita o código puro ou a URL completa de redirecionamento (`on_login_success?origin=client&code=...`).
 * @param {unknown} raw
 * @returns {string|null}
 */
export function parseGogCode(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  let code = s;
  if (s.includes('code=') || /^https?:\/\//i.test(s)) {
    try {
      code = new URL(s).searchParams.get('code') || '';
    } catch {
      const m = s.match(/[?&]code=([^&#\s]+)/);
      code = m ? decodeURIComponent(m[1]) : '';
    }
  }
  return /^[A-Za-z0-9._~-]{6,4096}$/.test(code) ? code : null;
}

/**
 * @param {Record<string, any>} body
 * @param {Record<string, string>} headers
 */
async function gogAuth(body, headers) {
  const code = parseGogCode(body.code);
  if (!code) return jsonNoStore({ error: 'bad_request' }, 400, headers);
  const res = await safeFetch('https://auth.gog.com/token?' + new URLSearchParams({
    client_id: GOG_CLIENT_ID,
    client_secret: GOG_CLIENT_SECRET,
    grant_type: 'authorization_code',
    code,
    redirect_uri: GOG_REDIRECT,
  }), { headers: { Accept: 'application/json' } });
  if (res.status === 400 || res.status === 401) return jsonNoStore({ error: 'auth_invalid' }, 401, headers);
  if (!res.ok) throw { code: 'store_upstream' };
  /** @type {any} */ let tok = null;
  try { tok = await res.json(); } catch { throw { code: 'store_upstream' }; }
  if (!tok?.refresh_token) return jsonNoStore({ error: 'auth_invalid' }, 401, headers);
  return jsonNoStore({
    refreshToken: String(tok.refresh_token),
    userId: tok.user_id != null ? String(tok.user_id) : null,
  }, 200, headers);
}

/**
 * Fallback caso `getFilteredProducts` não devolva JSON: `/user/data/games` + `/products?ids=...` em lotes de 50.
 * @param {string} accessToken
 * @returns {Promise<{id: string, title: string, genres: string[]}[]>}
 */
async function gogOwnedByIds(accessToken) {
  const res = await safeFetch('https://embed.gog.com/user/data/games', {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
  });
  if (res.status === 401) throw { code: 'auth_expired' };
  if (!res.ok) throw { code: 'store_upstream' };
  /** @type {any} */ let data = null;
  try { data = await res.json(); } catch { throw { code: 'store_upstream' }; }
  const ids = (Array.isArray(data?.owned) ? data.owned : []).filter((/** @type {any} */ x) => /^\d+$/.test(String(x)));
  const games = [];
  for (let i = 0; i < ids.length && i < 1500; i += 50) {
    const chunk = ids.slice(i, i + 50).join(',');
    const pRes = await safeFetch(`https://api.gog.com/products?ids=${chunk}`, { headers: { Accept: 'application/json' } });
    if (!pRes.ok) continue;
    /** @type {any} */ let list = null;
    try { list = await pRes.json(); } catch { continue; }
    for (const p of Array.isArray(list) ? list : []) {
      if (p?.game_type && p.game_type !== 'game') continue;
      const title = String(p?.title ?? '').trim();
      if (p?.id != null && title) games.push({ id: String(p.id), title, genres: [] });
    }
  }
  return games;
}

/**
 * @param {Record<string, any>} body
 * @param {Record<string, string>} headers
 */
async function gogOwned(body, headers) {
  const rt = typeof body.refreshToken === 'string' ? body.refreshToken.trim() : '';
  if (rt.length < 6 || rt.length > MAX_TOKEN_LEN) return jsonNoStore({ error: 'bad_request' }, 400, headers);

  const tokRes = await safeFetch('https://auth.gog.com/token?' + new URLSearchParams({
    client_id: GOG_CLIENT_ID,
    client_secret: GOG_CLIENT_SECRET,
    grant_type: 'refresh_token',
    refresh_token: rt,
  }), { headers: { Accept: 'application/json' } });
  if (tokRes.status === 400 || tokRes.status === 401) return jsonNoStore({ error: 'auth_expired' }, 401, headers);
  if (!tokRes.ok) throw { code: 'store_upstream' };
  /** @type {any} */ let tok = null;
  try { tok = await tokRes.json(); } catch { throw { code: 'store_upstream' }; }
  if (!tok?.access_token) return jsonNoStore({ error: 'auth_expired' }, 401, headers);

  const accessToken = String(tok.access_token);
  const nextRefresh = String(tok.refresh_token || rt);
  const authHeaders = { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' };

  /** @type {Map<string, {id: string, title: string, genres: string[]}>} */
  const seen = new Map();
  let useFallback = false;
  let totalPages = 1;

  for (let page = 1; page <= totalPages && page <= GOG_MAX_PAGES; page++) {
    const res = await safeFetch(`https://embed.gog.com/account/getFilteredProducts?mediaType=1&page=${page}`, { headers: authHeaders });
    if (res.status === 401) return jsonNoStore({ error: 'auth_expired' }, 401, headers);
    if (!res.ok) { if (page === 1) { useFallback = true; break; } throw { code: 'store_upstream' }; }
    /** @type {any} */ let data = null;
    try { data = await res.json(); } catch { if (page === 1) { useFallback = true; break; } throw { code: 'store_upstream' }; }
    if (!Array.isArray(data?.products)) { if (page === 1) { useFallback = true; break; } break; }
    totalPages = Number.isInteger(data.totalPages) && data.totalPages > 0 ? data.totalPages : 1;
    for (const p of data.products) {
      if (p?.isMovie) continue;
      const id = p?.id != null ? String(p.id) : '';
      const title = String(p?.title ?? '').trim();
      if (!id || !title || seen.has(id)) continue;
      const cat = typeof p.category === 'string' ? p.category.trim() : '';
      seen.set(id, { id, title, genres: cat ? [cat] : [] });
    }
  }

  const games = useFallback ? await gogOwnedByIds(accessToken) : [...seen.values()];
  return jsonNoStore({
    count: games.length,
    fetchedAt: new Date().toISOString(),
    refreshToken: nextRefresh,
    games,
  }, 200, headers);
}

// ============================================================================
// EPIC GAMES (PC + Mobile Android)
// ============================================================================

/**
 * Aceita o código puro, o JSON da página de redirect (`{"authorizationCode":"..."}`) ou a URL com `?code=`.
 * @param {unknown} raw
 * @returns {string|null}
 */
export function parseEpicCode(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  let code = s;
  if (s.startsWith('{')) {
    try {
      const j = JSON.parse(s);
      code = String(j?.authorizationCode ?? j?.code ?? '').trim();
    } catch { return null; }
  } else if (s.includes('authorizationCode') || s.includes('code=') || /^https?:\/\//i.test(s)) {
    try {
      code = new URL(s).searchParams.get('code') || '';
    } catch {
      const m = s.match(/(?:authorizationCode|code)["'\s:=]+([A-Za-z0-9]{16,128})/);
      code = m ? m[1] : '';
    }
  }
  return /^[A-Za-z0-9._~-]{16,1024}$/.test(code) ? code : null;
}

/**
 * Detecta DLCs, engines, assets da Unreal/Fab e itens não-jogáveis da Epic.
 * @param {any} item
 * @returns {boolean}
 */
function isEpicNonGame(item) {
  if (!item || typeof item !== 'object') return true;
  if (item.mainGameItem) return true; // DLC de outro jogo
  if (item.entitlementType === 'AUDIENCE') return true;
  const cats = (Array.isArray(item.categories) ? item.categories : [])
    .map((/** @type {any} */ c) => String(c?.path ?? ''))
    .filter(Boolean);
  if (cats.some((p) => p === 'mods' || p === 'engines' || p === 'plugins' || p === 'type/format-item' || p.startsWith('asset-format'))) return true;
  if (cats.includes('addons') && !cats.some((p) => p === 'games' || p.startsWith('games/edition/base'))) return true;
  if (item.customAttributes && typeof item.customAttributes === 'object' && 'ListingIdentifier' in item.customAttributes) return true;
  const rel = Array.isArray(item.releaseInfo) ? item.releaseInfo : [];
  if (rel.some((/** @type {any} */ r) => r && typeof r === 'object' && Array.isArray(r.compatibleApps) && r.compatibleApps.length > 0)) return true;
  return false;
}

/**
 * Converte metadados de um item da Epic em registro limpo com plataformas (`pc` e/ou `android`).
 * @param {any} details
 * @param {string} appName
 * @param {string[]} knownPlatforms
 */
function formatEpicGame(details, appName, knownPlatforms) {
  if (isEpicNonGame(details)) return null;
  const title = String(details.title ?? '').trim();
  if (!title || title === 'Galaxy Common Redistributables') return null;

  const plats = new Set(knownPlatforms);
  for (const r of Array.isArray(details.releaseInfo) ? details.releaseInfo : []) {
    const list = [...(Array.isArray(r?.platform) ? r.platform : []), ...(Array.isArray(r?.compatiblePlatforms) ? r.compatiblePlatforms : [])];
    for (const p of list) {
      const low = String(p).toLowerCase();
      if (low === 'android') plats.add('android');
      else if (low === 'windows' || low === 'win32' || low === 'mac') plats.add('pc');
    }
  }
  if (plats.size === 0) plats.add('pc');

  const imgs = Array.isArray(details.keyImages) ? details.keyImages : [];
  const tallTypes = ['DieselGameBoxTall', 'OfferImageTall', 'DieselStoreFrontTall', 'Thumbnail', 'VaultClosed'];
  const tall = tallTypes.map((type) => imgs.find((/** @type {any} */ i) => i?.type === type && typeof i.url === 'string' && i.url.startsWith('https://'))).find(Boolean);

  const relDate = details.releaseInfo?.[0]?.releaseDate || details.releaseInfo?.[0]?.dateAdded || details.effectiveDate;
  return {
    id: String(appName || details.id || ''),
    title,
    platforms: [...plats].sort(),
    developer: typeof details.developer === 'string' && details.developer.trim() ? details.developer.trim() : null,
    year: parseYear(relDate),
    coverUrl: tall ? tall.url : null,
  };
}

/**
 * Busca detalhes em lote para uma lista de grupos `{ namespace, items }`.
 * @param {string} accessToken
 * @param {{ namespace: string, items: { catalogItemId: string, appName: string, platforms: string[] }[] }[]} groups
 */
async function fetchEpicCatalogGroups(accessToken, groups) {
  const headers = { Authorization: `Bearer ${accessToken}`, Accept: 'application/json', 'User-Agent': EPIC_UA };
  const results = await Promise.all(groups.map(async (grp) => {
    const ids = [...new Set(grp.items.map((i) => i.catalogItemId))];
    const url = `${EPIC_CATALOG}/${encodeURIComponent(grp.namespace)}/bulk/items?` + new URLSearchParams({
      id: ids.join(','),
      includeDLCDetails: 'true',
      includeMainGameDetails: 'true',
      country: 'US',
      locale: 'en',
    });
    const res = await safeFetch(url, {
      headers,
      cf: { cacheEverything: true, cacheTtlByStatus: { '200-299': SEARCH_TTL, '400-599': 0 } },
    }).catch(() => null);
    if (!res || !res.ok) return [];
    /** @type {any} */ let map = null;
    try { map = await res.json(); } catch { return []; }
    const out = [];
    for (const item of grp.items) {
      const details = map?.[item.catalogItemId];
      const formatted = details ? formatEpicGame(details, item.appName, item.platforms) : null;
      if (formatted && formatted.id) out.push(formatted);
    }
    return out;
  }));
  return results.flat();
}

/**
 * @param {Record<string, any>} body
 * @param {Record<string, string>} headers
 */
async function epicAuth(body, headers) {
  const code = parseEpicCode(body.code);
  if (!code) return jsonNoStore({ error: 'bad_request' }, 400, headers);
  const res = await safeFetch(EPIC_OAUTH, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${EPIC_BASIC}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
      'User-Agent': EPIC_UA,
    },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, token_type: 'eg1' }).toString(),
  });
  /** @type {any} */ let tok = null;
  try { tok = await res.json(); } catch { /* tratado abaixo */ }
  if (res.status === 400 || res.status === 401 || tok?.errorCode) return jsonNoStore({ error: 'auth_invalid' }, 401, headers);
  if (!res.ok || !tok?.refresh_token) throw { code: 'store_upstream' };
  return jsonNoStore({
    refreshToken: String(tok.refresh_token),
    displayName: tok.displayName ? String(tok.displayName) : null,
  }, 200, headers);
}

/**
 * @param {Record<string, any>} body
 * @param {Record<string, string>} headers
 */
async function epicOwned(body, headers) {
  const rt = typeof body.refreshToken === 'string' ? body.refreshToken.trim() : '';
  if (rt.length < 8 || rt.length > MAX_TOKEN_LEN) return jsonNoStore({ error: 'bad_request' }, 400, headers);

  const tokRes = await safeFetch(EPIC_OAUTH, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${EPIC_BASIC}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
      'User-Agent': EPIC_UA,
    },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: rt, token_type: 'eg1' }).toString(),
  });
  /** @type {any} */ let tok = null;
  try { tok = await tokRes.json(); } catch { /* tratado abaixo */ }
  if (tokRes.status === 400 || tokRes.status === 401 || tok?.errorCode) return jsonNoStore({ error: 'auth_expired' }, 401, headers);
  if (!tokRes.ok || !tok?.access_token) throw { code: 'store_upstream' };

  const accessToken = String(tok.access_token);
  const nextRefresh = String(tok.refresh_token || rt);
  const authHeaders = { Authorization: `Bearer ${accessToken}`, Accept: 'application/json', 'User-Agent': EPIC_UA };

  const fetchAssets = async (/** @type {string} */ plat) => {
    const r = await safeFetch(`${EPIC_LAUNCHER}/${plat}?label=Live`, { headers: authHeaders }).catch(() => null);
    if (!r || !r.ok) return [];
    try {
      const j = await r.json();
      return Array.isArray(j) ? j : [];
    } catch { return []; }
  };

  const [winAssets, androidAssets, firstPageRes] = await Promise.all([
    fetchAssets('Windows'),
    fetchAssets('Android'),
    safeFetch(`${EPIC_LIBRARY}?includeMetadata=true`, { headers: authHeaders }),
  ]);

  if (firstPageRes.status === 401) return jsonNoStore({ error: 'auth_expired' }, 401, headers);
  if (!firstPageRes.ok) throw { code: 'store_upstream' };
  /** @type {any} */ let pageData = null;
  try { pageData = await firstPageRes.json(); } catch { throw { code: 'store_upstream' }; }

  const rawRecords = Array.isArray(pageData?.records) ? [...pageData.records] : [];
  let cursor = pageData?.responseMetadata?.nextCursor || null;
  let pages = 1;
  while (cursor && pages < EPIC_LIBRARY_MAX_PAGES) {
    pages++;
    const r = await safeFetch(`${EPIC_LIBRARY}?` + new URLSearchParams({ includeMetadata: 'true', cursor: String(cursor) }), { headers: authHeaders });
    if (!r.ok) break;
    /** @type {any} */ let d = null;
    try { d = await r.json(); } catch { break; }
    if (Array.isArray(d?.records)) rawRecords.push(...d.records);
    cursor = d?.responseMetadata?.nextCursor || null;
  }

  /** @type {Map<string, { namespace: string, catalogItemId: string, appName: string, platforms: Set<string>, metadata: any }>} */
  const merged = new Map();
  const upsert = (/** @type {any} */ rec, /** @type {string|null} */ plat) => {
    const ns = String(rec?.namespace ?? '').trim();
    const cid = String(rec?.catalogItemId ?? '').trim();
    if (!ns || !cid || ns === 'ue') return;
    const key = `${ns}:${cid}`;
    let cur = merged.get(key);
    if (!cur) {
      cur = { namespace: ns, catalogItemId: cid, appName: String(rec?.appName ?? '').trim(), platforms: new Set(), metadata: null };
      merged.set(key, cur);
    }
    if (!cur.appName && rec?.appName) cur.appName = String(rec.appName).trim();
    if (plat) cur.platforms.add(plat);
    for (const p of Array.isArray(rec?.platform) ? rec.platform : []) {
      const low = String(p).toLowerCase();
      if (low === 'android') cur.platforms.add('android');
      else if (low === 'windows' || low === 'win32' || low === 'mac') cur.platforms.add('pc');
    }
    if (rec?.metadata && typeof rec.metadata === 'object' && rec.metadata.title) cur.metadata = rec.metadata;
    else if (typeof rec?.title === 'string' && rec.title.trim() && !cur.metadata) cur.metadata = rec;
  };

  for (const a of winAssets) upsert(a, 'pc');
  for (const a of androidAssets) upsert(a, 'android');
  for (const r of rawRecords) upsert(r, null);

  const games = [];
  /** @type {Map<string, { catalogItemId: string, appName: string, platforms: string[] }[]>} */
  const needCatalog = new Map();

  for (const item of merged.values()) {
    const plats = [...item.platforms];
    if (item.metadata) {
      const g = formatEpicGame(item.metadata, item.appName || item.catalogItemId, plats);
      if (g && g.id) games.push(g);
    } else {
      let arr = needCatalog.get(item.namespace);
      if (!arr) { arr = []; needCatalog.set(item.namespace, arr); }
      arr.push({ catalogItemId: item.catalogItemId, appName: item.appName || item.catalogItemId, platforms: plats });
    }
  }

  const allGroups = [...needCatalog.entries()].map(([namespace, items]) => ({ namespace, items }));
  const immediate = allGroups.slice(0, EPIC_CATALOG_BATCH_LIMIT);
  const pending = allGroups.slice(EPIC_CATALOG_BATCH_LIMIT);
  if (immediate.length) {
    games.push(...(await fetchEpicCatalogGroups(accessToken, immediate)));
  }

  /** @type {Record<string, any>} */
  const resp = {
    count: games.length,
    fetchedAt: new Date().toISOString(),
    refreshToken: nextRefresh,
    games,
  };
  if (pending.length) {
    resp.pendingCatalog = pending;
    resp.catalogToken = accessToken;
  }
  return jsonNoStore(resp, 200, headers);
}

/**
 * @param {Record<string, any>} body
 * @param {Record<string, string>} headers
 */
async function epicCatalog(body, headers) {
  const token = typeof body.catalogToken === 'string' ? body.catalogToken.trim() : '';
  const batches = Array.isArray(body.batches) ? body.batches : null;
  if (!token || token.length > MAX_TOKEN_LEN || !batches || batches.length === 0 || batches.length > 35) {
    return jsonNoStore({ error: 'bad_request' }, 400, headers);
  }
  const clean = [];
  for (const b of batches) {
    const ns = String(b?.namespace ?? '').trim();
    const items = (Array.isArray(b?.items) ? b.items : [])
      .filter((/** @type {any} */ i) => /^[^\s/?#]{1,256}$/.test(String(i?.catalogItemId ?? '')))
      .slice(0, 50)
      .map((/** @type {any} */ i) => ({
        catalogItemId: String(i.catalogItemId),
        appName: String(i.appName || i.catalogItemId),
        platforms: (Array.isArray(i.platforms) ? i.platforms : []).filter((/** @type {any} */ p) => p === 'pc' || p === 'android'),
      }));
    if (/^[^\s/?#]{1,256}$/.test(ns) && items.length) clean.push({ namespace: ns, items });
  }
  if (!clean.length) return jsonNoStore({ games: [] }, 200, headers);
  const games = await fetchEpicCatalogGroups(token, clean);
  return jsonNoStore({ games }, 200, headers);
}

// ============================================================================
// AMAZON GAMES (Prime Gaming / protocolo LWA + Nile)
// ============================================================================

/**
 * Extrai `openid.oa2.authorization_code` da URL final da Amazon ou aceita o código puro.
 * @param {unknown} raw
 * @returns {string|null}
 */
export function parseAmazonCode(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  let code = s;
  if (s.includes('authorization_code=') || s.includes('code=') || /^https?:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      code = u.searchParams.get('openid.oa2.authorization_code') || u.searchParams.get('code') || '';
    } catch {
      const m = s.match(/(?:openid\.oa2\.authorization_code|code)=([^&#\s]+)/);
      code = m ? decodeURIComponent(m[1]) : '';
    }
  }
  return /^[A-Za-z0-9._~|-]{6,4096}$/.test(code) ? code : null;
}

/**
 * SHA-256 hexadecimal em maiúsculas (usado no `hardwareHash` do `GetEntitlements`).
 * @param {string} text
 * @returns {Promise<string>}
 */
async function sha256UpperHex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
}

/**
 * @param {Record<string, any>} body
 * @param {Record<string, string>} headers
 */
async function amazonAuth(body, headers) {
  const code = parseAmazonCode(body.code);
  const clientId = typeof body.clientId === 'string' ? body.clientId.trim() : '';
  const codeVerifier = typeof body.codeVerifier === 'string' ? body.codeVerifier.trim() : '';
  const serial = typeof body.serial === 'string' ? body.serial.trim() : '';
  if (!code || !/^[0-9a-fA-F]{16,256}$/.test(clientId) || !/^[A-Za-z0-9._~-]{16,256}$/.test(codeVerifier) || serial.length < 4 || serial.length > 128 || /\s/.test(serial)) {
    return jsonNoStore({ error: 'bad_request' }, 400, headers);
  }

  const res = await safeFetch(`${AMAZON_API}/auth/register`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      Accept: 'application/json',
      'User-Agent': 'AGSLauncher/1.0.0',
    },
    body: JSON.stringify({
      auth_data: {
        authorization_code: code,
        client_domain: 'DeviceLegacy',
        client_id: clientId,
        code_algorithm: 'SHA-256',
        code_verifier: codeVerifier,
        use_global_authentication: false,
      },
      registration_data: {
        app_name: 'AGSLauncher for Windows',
        app_version: '1.0.0',
        device_model: 'Windows',
        device_name: null,
        device_serial: serial,
        device_type: 'A2UMVHOX7UP4V7',
        domain: 'Device',
        os_version: '10.0.19044.0',
      },
      requested_extensions: ['customer_info', 'device_info'],
      requested_token_type: ['bearer', 'mac_dms'],
      user_context_map: {},
    }),
  });
  /** @type {any} */ let data = null;
  try { data = await res.json(); } catch { /* tratado abaixo */ }
  const ok = data?.response?.success;
  const rt = ok?.tokens?.bearer?.refresh_token;
  if (res.status === 400 || res.status === 401 || data?.response?.error) return jsonNoStore({ error: 'auth_invalid' }, 401, headers);
  if (!res.ok || !rt) throw { code: 'store_upstream' };
  const devSerial = ok?.extensions?.device_info?.device_serial_number || serial;
  return jsonNoStore({ refreshToken: String(rt), serial: String(devSerial) }, 200, headers);
}

/**
 * @param {Record<string, any>} body
 * @param {Record<string, string>} headers
 */
async function amazonOwned(body, headers) {
  const rt = typeof body.refreshToken === 'string' ? body.refreshToken.trim() : '';
  const serial = typeof body.serial === 'string' ? body.serial.trim() : '';
  if (rt.length < 8 || rt.length > MAX_TOKEN_LEN || serial.length < 4 || serial.length > 128 || /\s/.test(serial)) {
    return jsonNoStore({ error: 'bad_request' }, 400, headers);
  }

  const tokRes = await safeFetch(`${AMAZON_API}/auth/token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      Accept: 'application/json',
      'User-Agent': 'AGSLauncher/1.0.0',
    },
    body: JSON.stringify({
      source_token: rt,
      source_token_type: 'refresh_token',
      requested_token_type: 'access_token',
      app_name: 'AGSLauncher for Windows',
      app_version: '1.0.0',
    }),
  });
  if (tokRes.status === 400 || tokRes.status === 401 || tokRes.status === 403) return jsonNoStore({ error: 'auth_expired' }, 401, headers);
  if (!tokRes.ok) throw { code: 'store_upstream' };
  /** @type {any} */ let tok = null;
  try { tok = await tokRes.json(); } catch { throw { code: 'store_upstream' }; }
  if (!tok?.access_token) return jsonNoStore({ error: 'auth_expired' }, 401, headers);

  const accessToken = String(tok.access_token);
  const hardwareHash = await sha256UpperHex(serial);
  /** @type {Map<string, { id: string, title: string, developer: string|null, year: number|null, genres: string[] }>} */
  const seen = new Map();
  /** @type {string|null} */ let nextToken = null;

  for (let page = 0; page < AMAZON_MAX_PAGES; page++) {
    const entRes = await safeFetch(AMAZON_ENTITLEMENTS, {
      method: 'POST',
      headers: {
        'X-Amz-Target': 'com.amazon.animusdistributionservice.entitlement.AnimusEntitlementsService.GetEntitlements',
        'x-amzn-token': accessToken,
        'User-Agent': 'com.amazon.agslauncher.win/3.0.9202.1',
        'Content-Type': 'application/json',
        'Content-Encoding': 'amz-1.0',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        Operation: 'GetEntitlements',
        clientId: 'Sonic',
        syncPoint: null,
        nextToken,
        maxResults: 50,
        productIdFilter: null,
        keyId: AMAZON_KEY_ID,
        hardwareHash,
      }),
    });
    if (entRes.status === 401 || entRes.status === 403) return jsonNoStore({ error: 'auth_expired' }, 401, headers);
    if (!entRes.ok) throw { code: 'store_upstream' };
    /** @type {any} */ let data = null;
    try { data = await entRes.json(); } catch { throw { code: 'store_upstream' }; }

    for (const ent of Array.isArray(data?.entitlements) ? data.entitlements : []) {
      const p = ent?.product;
      const id = p?.id != null ? String(p.id).trim() : '';
      const title = String(p?.title ?? '').trim();
      if (!id || !title || seen.has(id)) continue;
      const det = p?.productDetail?.details || {};
      const genres = (Array.isArray(det.genres) ? det.genres : []).map((/** @type {any} */ g) => String(g ?? '').trim()).filter(Boolean).slice(0, 8);
      seen.set(id, {
        id,
        title,
        developer: typeof det.developer === 'string' && det.developer.trim() ? det.developer.trim() : null,
        year: parseYear(det.releaseDate),
        genres,
      });
    }
    if (!data?.nextToken) break;
    nextToken = String(data.nextToken);
  }

  const games = [...seen.values()];
  return jsonNoStore({
    count: games.length,
    fetchedAt: new Date().toISOString(),
    games,
  }, 200, headers);
}

// ============================================================================
// Roteador POST das lojas extras
// ============================================================================

/**
 * Despacha uma rota POST de loja extra, ou devolve `null` se não pertencer a este módulo.
 * @param {string} pathname
 * @param {Request} request
 * @param {Record<string, string>} headers
 * @returns {Promise<Response|null>}
 */
export async function handleStorePost(pathname, request, headers) {
  const routes = {
    '/gog/auth': gogAuth,
    '/gog/owned': gogOwned,
    '/epic/auth': epicAuth,
    '/epic/owned': epicOwned,
    '/epic/catalog': epicCatalog,
    '/amazon/auth': amazonAuth,
    '/amazon/owned': amazonOwned,
  };
  const fn = /** @type {Record<string, ((b: Record<string, any>, h: Record<string, string>) => Promise<Response>)|undefined>} */ (routes)[pathname];
  if (!fn) return null;
  try {
    const body = await readBody(request);
    return await fn(body, headers);
  } catch (err) {
    const code = err && typeof err === 'object' ? /** @type {any} */ (err).code : null;
    if (code === 'bad_request') return jsonNoStore({ error: 'bad_request' }, 400, headers);
    if (code === 'auth_expired' || code === 'auth_invalid') return jsonNoStore({ error: code }, 401, headers);
    return jsonNoStore({ error: 'store_upstream' }, 502, headers);
  }
}
