// Importadores para Android (Google Play Takeout) e JSON de sincronização multi-loja (script local / scripts de loja).
// Sem DOM e sem texto para o usuário: falhas viram `throw { code }`.

import { isStoreId, normalizeTitle } from '../data/model.js';

/** @typedef {import('../data/model.js').IncomingGame} IncomingGame */

/**
 * @typedef {object} TakeoutCandidate
 * @property {string} title
 * @property {string|null} date ISO
 * @property {string|null} price
 * @property {boolean} preselected true quando o título não parece um utilitário/rede social/banco
 */

/** Tipos do Google Takeout que NÃO são o app/jogo em si (microtransações, assinaturas, livros, filmes). */
const SKIP_DOC_TYPES = /\b(in[- ]?app|item no app|in-app-artikel|subscription|assinatura|book|livro|ebook|movie|filme|tv|music|musica|magazine|newsstand)\b/i;

/** Palavras típicas de apps utilitários/bancos/redes sociais no Android para desmarcar por padrão na revisão do Takeout. */
const NON_GAME_HINT = new RegExp([
  '^google(\\s|$)', '^samsung(\\s|$)', '^xiaomi(\\s|$)', '^motorola(\\s|$)', '^microsoft(\\s|$)', '^adobe(\\s|$)',
  '\\b(whatsapp|instagram|facebook|messenger|telegram|tiktok|twitter|threads|linkedin|discord|reddit|pinterest|snapchat)\\b',
  '\\b(youtube|netflix|spotify|deezer|prime video|disney\\+|hbo|max|globoplay|twitch|crunchyroll|vlc)\\b',
  '\\b(uber|99pop|ifood|rappi|mercado livre|mercado pago|shopee|aliexpress|amazon shopping|shein|magalu|olx)\\b',
  '\\b(nubank|itau|itaú|bradesco|santander|banco do brasil|caixa|tem|picpay|inter|c6 bank|neon|next|pagbank|recargapay|ame digital|gov\\.br|carteira digital|meu inss|conectesus|fgts|serasa)\\b',
  '\\b(gmail|chrome|firefox|opera|brave|edge|authenticator|drive|photos|fotos|maps|waze|earth|translate|tradutor|lens|meet|zoom|teams|classroom|docs|sheets|slides|keep|calendar|agenda)\\b',
  '\\b(keyboard|teclado|gboard|swiftkey|launcher|calculator|calculadora|clock|relogio|relógio|weather|clima|scanner|camscanner|pdf|antivirus|antivírus|vpn|cleaner|file manager|gerenciador de arquivos|recorder|gravador|alarme|alarm|contacts|contatos|messages|mensagens|phone|telefone|gallery|galeria|camera|câmera|wallpaper|icon pack)\\b',
].join('|'), 'i');

const STORE_MAP = {
  steam: 'steam',
  epic: 'epic', epicgames: 'epic', epicgamesstore: 'epic', egs: 'epic',
  gog: 'gog', goggalaxy: 'gog', gogcom: 'gog',
  ubisoft: 'ubisoft', ubisoftconnect: 'ubisoft', uplay: 'ubisoft',
  ea: 'ea', eaapp: 'ea', origin: 'ea',
  amazon: 'amazon', amazongames: 'amazon', primegaming: 'amazon',
  other: 'other', outro: 'other', outra: 'other',
};

/** @type {Record<string, { name: string, hue: number }>} lojas criadas automaticamente quando aparecem num sync */
const AUTO_CUSTOM_STORES = {
  epicmobile: { name: 'Epic Mobile', hue: 280 },
  epicandroid: { name: 'Epic Mobile', hue: 280 },
  googleplay: { name: 'Google Play', hue: 105 },
  playstore: { name: 'Google Play', hue: 105 },
  googleplaystore: { name: 'Google Play', hue: 105 },
  android: { name: 'Android', hue: 85 },
  apk: { name: 'Android', hue: 85 },
};

const squash = (/** @type {unknown} */ s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '');

/**
 * O título parece ser um jogo (e não um app utilitário/banco/rede social)?
 * @param {string} title
 * @returns {boolean}
 */
export function isLikelyGameTitle(title) {
  const clean = String(title ?? '').trim();
  if (!clean || !normalizeTitle(clean)) return false;
  return !NON_GAME_HINT.test(clean.normalize('NFD').replace(/[\u0300-\u036f]/g, ''));
}

// ---------------------------------------------------------------- Google Play Takeout

/**
 * Detecta `Library.json` ou `Purchase History.json` da pasta `Takeout/Google Play Store/`.
 * @param {unknown} json objeto já parseado
 * @returns {boolean}
 */
export function isGoogleTakeout(json) {
  if (!Array.isArray(json) || json.length === 0) return false;
  return json.some((x) => x && typeof x === 'object' && (x.libraryDoc?.doc || x.purchaseHistory?.doc));
}

/**
 * Extrai candidatos únicos de um arquivo `Library.json` ou `Purchase History.json` do Google Takeout,
 * já ignorando compras dentro de app (gemas/moedas), assinaturas, livros e filmes.
 * @param {unknown} json
 * @returns {{ kind: 'purchase'|'library', items: TakeoutCandidate[] }}
 */
export function extractTakeoutCandidates(json) {
  if (!isGoogleTakeout(json)) throw { code: 'backup_invalid' };
  const list = /** @type {any[]} */ (json);
  const kind = list.some((x) => x?.purchaseHistory?.doc) ? 'purchase' : 'library';
  /** @type {Map<string, TakeoutCandidate>} */
  const seen = new Map();

  for (const entry of list) {
    const ph = entry?.purchaseHistory;
    const ld = entry?.libraryDoc;
    const doc = ph?.doc ?? ld?.doc;
    if (!doc || typeof doc !== 'object') continue;
    const docType = String(doc.documentType ?? '').trim();
    if (docType && SKIP_DOC_TYPES.test(docType)) continue;

    // Em Purchase History, compras in-app às vezes vêm como "Pacote de Gemas (Clash Royale)" mesmo com docType variado
    const rawTitle = String(doc.title ?? '').trim();
    if (!rawTitle) continue;
    const tk = normalizeTitle(rawTitle);
    if (!tk || seen.has(tk)) continue;

    const rawDate = ph?.purchaseTime ?? ld?.acquisitionTime ?? null;
    const date = typeof rawDate === 'string' && !Number.isNaN(Date.parse(rawDate)) ? rawDate : null;
    const price = typeof ph?.invoicePrice === 'string' && ph.invoicePrice.trim() ? ph.invoicePrice.trim() : null;

    seen.set(tk, {
      title: rawTitle,
      date,
      price,
      preselected: isLikelyGameTitle(rawTitle),
    });
  }

  const items = [...seen.values()].sort((a, b) => Number(b.preselected) - Number(a.preselected) || a.title.localeCompare(b.title));
  return { kind, items };
}

/**
 * Converte os títulos confirmados pelo usuário na revisão do Takeout em `IncomingGame[]`.
 * @param {string[]} titles
 * @param {string} storeId id da loja (ex.: loja criada "Google Play")
 * @returns {IncomingGame[]}
 */
export function takeoutToIncoming(titles, storeId) {
  if (!isStoreId(storeId)) throw { code: 'bad_request' };
  return titles
    .map((t) => String(t ?? '').trim())
    .filter((t) => normalizeTitle(t) !== '')
    .map((title, i) => ({
      title,
      store: /** @type {any} */ (storeId),
      source: 'backup',
      row: i + 1,
    }));
}

// ---------------------------------------------------------------- JSON multi-loja (script local / console das lojas)

/**
 * Detecta um JSON de sincronização multi-loja (`{ gamedexSync: 1, games: [...] }`), export de pedidos da Epic
 * (`{ rawOrders, games }`) ou JSON `getFilteredProducts` da GOG (`{ products: [...] }`).
 * @param {unknown} json
 * @returns {boolean}
 */
export function isSyncJson(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return false;
  const d = /** @type {any} */ (json);
  if (d.gamedexSync === 1 && Array.isArray(d.games)) return true;
  if (Array.isArray(d.rawOrders) && Array.isArray(d.games)) return true;
  if (Array.isArray(d.products) && d.products.some((/** @type {any} */ p) => p && typeof p.title === 'string' && p.id != null)) return true;
  return false;
}

/**
 * Converte um JSON de sincronização multi-loja em `IncomingGame[]`, criando automaticamente lojas como
 * "Epic Mobile", "Google Play" ou "Android" quando necessário.
 * @param {unknown} json
 * @param {{
 *   resolveStore?: (name: string) => string|null,
 *   ensureCustomStore?: (name: string, hue: number) => Promise<string>|string,
 *   defaultStore?: string,
 * }} [options]
 * @returns {Promise<IncomingGame[]>}
 */
export async function parseSyncJson(json, options = {}) {
  if (!isSyncJson(json)) throw { code: 'backup_invalid' };
  const d = /** @type {any} */ (json);

  /** @type {any[]} */
  let list;
  let fallbackStore = options.defaultStore || '';
  if (d.gamedexSync === 1) {
    list = d.games;
  } else if (Array.isArray(d.rawOrders)) {
    list = d.games;
    fallbackStore = 'epic';
  } else {
    list = d.products.filter((/** @type {any} */ p) => !p?.isMovie).map((/** @type {any} */ p) => ({
      title: p.title,
      store: 'gog',
      storeGameId: String(p.id),
      genres: p.category ? [String(p.category)] : undefined,
    }));
  }

  /** @type {Map<string, string>} cache de resolução de loja neste lote */
  const storeCache = new Map();
  const resolveOneStore = async (/** @type {string} */ raw) => {
    const clean = String(raw || fallbackStore || '').trim();
    if (!clean) return null;
    if (isStoreId(clean)) return clean;
    const sq = squash(clean);
    if (storeCache.has(sq)) return storeCache.get(sq) || null;
    if (STORE_MAP[sq]) { storeCache.set(sq, STORE_MAP[sq]); return STORE_MAP[sq]; }
    const existing = options.resolveStore?.(clean);
    if (existing && isStoreId(existing)) { storeCache.set(sq, existing); return existing; }
    const auto = AUTO_CUSTOM_STORES[sq];
    if (options.ensureCustomStore) {
      const id = await options.ensureCustomStore(auto ? auto.name : clean.slice(0, 30), auto ? auto.hue : 195);
      storeCache.set(sq, id);
      return id;
    }
    return null;
  };

  /** @type {IncomingGame[]} */
  const out = [];
  let row = 1;
  for (const g of list) {
    const title = String(g?.title ?? g?.name ?? '').trim();
    if (!title || !normalizeTitle(title)) { row++; continue; }
    const storeId = await resolveOneStore(g?.store);
    if (!storeId) { row++; continue; }

    /** @type {IncomingGame} */
    const item = {
      title,
      store: /** @type {any} */ (storeId),
      source: g?.source === 'api' || g?.source === 'csv' || g?.source === 'manual' || g?.source === 'backup' ? g.source : 'api',
      row: row++,
    };
    const sid = g?.storeGameId ?? g?.id ?? g?.appid ?? g?.orderId;
    if (sid != null && String(sid).trim() !== '') item.storeGameId = String(sid).trim();
    if (Number.isFinite(g?.playtimeMinutes) && g.playtimeMinutes >= 0) item.playtimeMinutes = Math.round(g.playtimeMinutes);
    if (typeof g?.lastPlayedAt === 'string' && !Number.isNaN(Date.parse(g.lastPlayedAt))) item.lastPlayedAt = g.lastPlayedAt;
    if (typeof g?.developer === 'string' && g.developer.trim()) item.developer = g.developer.trim();
    if (Number.isInteger(g?.year) && g.year >= 1970) item.year = g.year;
    if (Array.isArray(g?.genres) && g.genres.length) item.genres = g.genres.map((/** @type {any} */ x) => String(x).trim()).filter(Boolean);
    if (Array.isArray(g?.tags) && g.tags.length) item.tags = g.tags.map((/** @type {any} */ x) => String(x).trim()).filter(Boolean);
    if (typeof g?.coverUrl === 'string' && /^https?:\/\//i.test(g.coverUrl)) item.coverUrl = g.coverUrl;
    out.push(item);
  }
  return out;
}
