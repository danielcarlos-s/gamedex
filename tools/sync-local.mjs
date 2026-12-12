#!/usr/bin/env node
// Sincronizador local opcional do Gamedex (zero dependências npm; Node 18+).
// Coleta jogos de fontes que só existem localmente na máquina ou por cabo/Wi-Fi ADB:
//   1. Celular Android conectado via ADB (filtra pacotes com CATEGORY_GAME / IS_GAME e jogos do app Epic Games Mobile)
//   2. Heroic Games Launcher (caches JSON de Epic/Legendary, GOG e Amazon/Nile)
//   3. Manifestos locais da Epic Games Launcher, EA app / Origin e Ubisoft Connect no Windows
//   4. Bancos SQLite locais da Amazon Games e do GOG Galaxy 2.0 (se `python` estiver disponível no sistema)
//
// Uso:
//   node tools/sync-local.mjs            → gera gamedex-local-sync.json na raiz
//   node tools/sync-local.mjs --serve    → sobe ponte local em http://127.0.0.1:8789 para 1 clique em #/import

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

const PORT = 8789;
const DEFAULT_OUT = 'gamedex-local-sync.json';
const ALLOWED_ORIGINS = new Set([
  'http://localhost:8080',
  'http://127.0.0.1:8080',
  'https://danielcarlos-s.github.io',
]);

/** Pacotes de loja/sistema que nunca devem entrar como jogo mesmo se vierem da loja da Epic/Android. */
const IGNORED_ANDROID_PKGS = new Set([
  'com.epicgames.portal',
  'com.android.vending',
  'com.google.android.play.games',
  'com.valvesoftware.android.steam.community',
  'com.valvesoftware.steamlink',
]);

// ============================================================================
// Helpers puros (exportados para testes unitários)
// ============================================================================

/**
 * Gera um nome legível a partir do `packageName` Android quando o rótulo da loja não está disponível offline
 * (ex.: `com.ninjakiwi.bloonstd6` → `Bloons TD 6` / `Bloonstd6`; `com.Chucklefish.StardewValley` → `Stardew Valley`).
 * @param {string} pkg
 * @returns {string}
 */
export function humanizePackageName(pkg) {
  const parts = String(pkg ?? '').trim().split('.').filter(Boolean);
  if (!parts.length) return '';
  const skip = new Set(['com', 'org', 'net', 'io', 'gg', 'app', 'game', 'games', 'android', 'mobile', 'google', 'gp', 'global', 'en', 'row', 'emu', 'client', 'free', 'paid', 'full', 'lite', 'pro']);
  let slug = parts[parts.length - 1];
  if (skip.has(slug.toLowerCase()) && parts.length >= 2) slug = parts[parts.length - 2];
  const spaced = slug
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Za-z])(\d+)/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim();
  if (!spaced) return pkg;
  return spaced.replace(/\b[a-z]/g, (c) => c.toUpperCase());
}

/**
 * Analisa a saída combinada de `pm list packages -3 -i` e `dumpsys package` do Android (ADB).
 * Identifica jogos por:
 *   - `category=0` (`ApplicationInfo.CATEGORY_GAME` no Android)
 *   - `flags=[ ... IS_GAME ... ]` ou `pkgFlags=[ ... IS_GAME ... ]`
 *   - instalados pelo app da Epic Games Mobile (`installer=com.epicgames.portal`)
 * @param {string} pmOutput saída de `adb shell pm list packages -3 -i`
 * @param {string} dumpsysOutput saída de `adb shell dumpsys package`
 * @returns {{ pkg: string, installer: string|null, store: string, title: string, hasExplicitLabel: boolean }[]}
 */
export function parseAdbPackages(pmOutput, dumpsysOutput) {
  /** @type {Map<string, string|null>} pkg → installer */
  const thirdParty = new Map();
  for (const rawLine of String(pmOutput ?? '').split(/\r?\n/)) {
    const m = rawLine.trim().match(/^package:([^\s=]+)(?:\s+installer=(\S+))?/);
    if (!m) continue;
    const pkg = m[1];
    if (IGNORED_ANDROID_PKGS.has(pkg)) continue;
    const inst = m[2] && m[2] !== 'null' ? m[2] : null;
    thirdParty.set(pkg, inst);
  }
  if (!thirdParty.size) return [];

  /** @type {Map<string, { isGame: boolean, label: string|null }>} */
  const meta = new Map();
  let currentPkg = null;
  for (const rawLine of String(dumpsysOutput ?? '').split(/\r?\n/)) {
    const header = rawLine.match(/^\s*Package \[([^\]]+)\]/);
    if (header) {
      currentPkg = thirdParty.has(header[1]) ? header[1] : null;
      if (currentPkg && !meta.has(currentPkg)) meta.set(currentPkg, { isGame: false, label: null });
      continue;
    }
    if (!currentPkg) continue;
    const entry = /** @type {{ isGame: boolean, label: string|null }} */ (meta.get(currentPkg));
    if (/\bcategory=0\b/.test(rawLine) || /\bIS_GAME\b/.test(rawLine)) entry.isGame = true;
    if (!entry.label) {
      const lbl = rawLine.match(/\bnonLocalizedLabel=(?:"([^"]+)"|([^\s]+))/);
      const val = (lbl?.[1] ?? lbl?.[2] ?? '').trim();
      if (val && val !== 'null') entry.label = val;
    }
  }

  const out = [];
  for (const [pkg, installer] of thirdParty.entries()) {
    const info = meta.get(pkg);
    const fromEpic = installer === 'com.epicgames.portal';
    if (!fromEpic && !info?.isGame) continue;
    const store = fromEpic ? 'Epic Mobile' : installer === 'com.android.vending' ? 'Google Play' : 'Android';
    const title = info?.label || humanizePackageName(pkg);
    out.push({ pkg, installer, store, title, hasExplicitLabel: !!info?.label });
  }
  return out;
}

/**
 * Lê caches JSON do Heroic Games Launcher (`legendary_library.json`, `gog_library.json`, `nile_library.json`).
 * @param {{ legendary?: any, gog?: any, nile?: any }} caches
 * @returns {any[]}
 */
export function parseHeroicCaches(caches = {}) {
  const games = [];
  for (const g of Array.isArray(caches.legendary?.library) ? caches.legendary.library : []) {
    if (g?.is_dlc || !g?.title || !g?.app_name) continue;
    games.push({
      title: String(g.title).trim(),
      store: g.install?.platform === 'Android' ? 'Epic Mobile' : 'epic',
      storeGameId: String(g.app_name),
      developer: g.developer ? String(g.developer).trim() : undefined,
      coverUrl: typeof g.art_square === 'string' && g.art_square.startsWith('https://') ? g.art_square : undefined,
    });
  }
  for (const g of Array.isArray(caches.gog?.games) ? caches.gog.games : []) {
    if (g?.install?.is_dlc || !g?.title || g.title === 'Galaxy Common Redistributables' || !g?.app_name) continue;
    games.push({
      title: String(g.title).trim(),
      store: 'gog',
      storeGameId: String(g.app_name),
      developer: g.developer ? String(g.developer).trim() : undefined,
    });
  }
  for (const g of Array.isArray(caches.nile?.library) ? caches.nile.library : []) {
    const p = g?.product ?? g;
    if (!p?.title || !p?.id) continue;
    games.push({
      title: String(p.title).trim(),
      store: 'amazon',
      storeGameId: String(p.id),
      developer: p?.productDetail?.details?.developer ? String(p.productDetail.details.developer).trim() : undefined,
    });
  }
  return games;
}

/**
 * Extrai jogos instalados dos manifestos `.item` do Epic Games Launcher no Windows.
 * @param {any[]} manifests objetos JSON lidos dos arquivos `.item`
 * @returns {any[]}
 */
export function parseEpicManifests(manifests) {
  const out = [];
  for (const m of Array.isArray(manifests) ? manifests : []) {
    if (!m || typeof m !== 'object') continue;
    if (m.MainGameAppName && m.AppName && m.MainGameAppName !== m.AppName) continue; // DLC
    const title = String(m.DisplayName ?? '').trim();
    const id = String(m.AppName ?? m.CatalogItemId ?? '').trim();
    if (title && id) out.push({ title, store: 'epic', storeGameId: id });
  }
  return out;
}

/**
 * Extrai jogos instalados dos arquivos `installerdata.xml` do EA app / Origin.
 * @param {string} xml
 * @returns {{ title: string, store: 'ea', storeGameId?: string }|null}
 */
export function parseEaInstallerXml(xml) {
  const text = String(xml ?? '');
  const titleMatch = text.match(/<gameTitle[^>]*>([^<]+)<\/gameTitle>/i)
    || text.match(/<title[^>]*>([^<]+)<\/title>/i);
  if (!titleMatch) return null;
  const title = titleMatch[1].replace(/&amp;/g, '&').replace(/&apos;/g, "'").replace(/&quot;/g, '"').trim();
  if (!title) return null;
  const idMatch = text.match(/<contentID[^>]*>([^<]+)<\/contentID>/i);
  return {
    title,
    store: 'ea',
    ...(idMatch?.[1]?.trim() ? { storeGameId: idMatch[1].trim() } : {}),
  };
}

// ============================================================================
// Coletores de sistema (Windows / Linux / macOS + ADB)
// ============================================================================

function findAdbBin() {
  const candidates = ['adb'];
  if (process.env.LOCALAPPDATA) {
    candidates.push(join(process.env.LOCALAPPDATA, 'Android', 'Sdk', 'platform-tools', 'adb.exe'));
  }
  for (const bin of candidates) {
    try {
      execFileSync(bin, ['version'], { stdio: 'ignore', timeout: 3000 });
      return bin;
    } catch { /* tenta o próximo */ }
  }
  return null;
}

/**
 * Tenta descobrir o título comercial na Play Store para pacotes cujo `dumpsys` só trouxe `labelRes` hexadecimal.
 * Nunca falha: se estiver sem rede ou o pacote não estiver na Play Store, mantém o nome humanizado.
 * @param {string} pkg
 * @returns {Promise<string|null>}
 */
async function fetchPlayStoreTitle(pkg) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 2500);
  try {
    const res = await fetch(`https://play.google.com/store/apps/details?id=${encodeURIComponent(pkg)}&hl=pt_BR`, {
      headers: { Accept: 'text/html' },
      signal: ctrl.signal,
    });
    if (!res.ok) return null;
    const html = (await res.text()).slice(0, 60000);
    const og = html.match(/<meta\s+property=["']og:title["']\s+content=["']([^"']+)["']/i)
      || html.match(/<title>([^<]+)<\/title>/i);
    if (!og) return null;
    const raw = og[1]
      .replace(/\s*[-–—]\s*Apps\s+no\s+Google\s+Play.*$/i, '')
      .replace(/\s*[-–—]\s*Apps\s+on\s+Google\s+Play.*$/i, '')
      .replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"')
      .trim();
    return raw || null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function collectAndroidAdb({ resolveOnlineTitles = true } = {}) {
  const adb = findAdbBin();
  if (!adb) return { games: [], source: null };
  let devicesOut = '';
  try {
    devicesOut = execFileSync(adb, ['devices'], { encoding: 'utf8', timeout: 5000 });
  } catch { return { games: [], source: null }; }
  const connected = devicesOut.split(/\r?\n/).slice(1).some((l) => /\tdevice\s*$/.test(l));
  if (!connected) return { games: [], source: null };

  try {
    const pm = execFileSync(adb, ['shell', 'pm', 'list', 'packages', '-3', '-i'], { encoding: 'utf8', timeout: 15000, maxBuffer: 8 * 1024 * 1024 });
    const dump = execFileSync(adb, ['shell', 'dumpsys', 'package'], { encoding: 'utf8', timeout: 30000, maxBuffer: 64 * 1024 * 1024 });
    const parsed = parseAdbPackages(pm, dump);
    if (resolveOnlineTitles) {
      const needTitle = parsed.filter((g) => !g.hasExplicitLabel).slice(0, 80);
      await Promise.all(needTitle.map(async (g) => {
        const online = await fetchPlayStoreTitle(g.pkg);
        if (online) g.title = online;
      }));
    }
    const games = parsed.map((g) => ({ title: g.title, store: g.store, storeGameId: g.pkg, source: 'api' }));
    return { games, source: `android-adb (${games.length})` };
  } catch {
    return { games: [], source: null };
  }
}

function collectHeroic() {
  const roots = [
    process.env.APPDATA ? join(process.env.APPDATA, 'heroic', 'store_cache') : '',
    join(homedir(), '.config', 'heroic', 'store_cache'),
    join(homedir(), '.var', 'app', 'com.heroicgameslauncher.hgl', 'config', 'heroic', 'store_cache'),
  ].filter(Boolean);

  for (const dir of roots) {
    if (!existsSync(dir)) continue;
    const readJson = (f) => {
      const p = join(dir, f);
      if (!existsSync(p)) return null;
      try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; }
    };
    const games = parseHeroicCaches({
      legendary: readJson('legendary_library.json'),
      gog: readJson('gog_library.json'),
      nile: readJson('nile_library.json'),
    });
    if (games.length) return { games, source: `heroic (${games.length})` };
  }
  return { games: [], source: null };
}

function collectEpicInstalled() {
  const dir = process.env.PROGRAMDATA ? join(process.env.PROGRAMDATA, 'Epic', 'EpicGamesLauncher', 'Data', 'Manifests') : '';
  if (!dir || !existsSync(dir)) return { games: [], source: null };
  try {
    const items = readdirSync(dir)
      .filter((f) => f.endsWith('.item'))
      .map((f) => { try { return JSON.parse(readFileSync(join(dir, f), 'utf8')); } catch { return null; } })
      .filter(Boolean);
    const games = parseEpicManifests(items);
    return games.length ? { games, source: `epic-local (${games.length})` } : { games: [], source: null };
  } catch { return { games: [], source: null }; }
}

function collectEaAndUbisoftWindows() {
  if (process.platform !== 'win32') return { games: [], sources: [] };
  const games = [];
  const sources = [];

  // EA app / Origin: lê registro Uninstall do Windows para jogos instalados da EA e da Ubisoft Connect
  try {
    const ps = [
      'Get-ItemProperty',
      'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*,',
      'HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
      '-ErrorAction SilentlyContinue |',
      'Select-Object PSChildName, DisplayName, Publisher, InstallLocation | ConvertTo-Json -Compress',
    ].join(' ');
    const raw = execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8', timeout: 8000, maxBuffer: 16 * 1024 * 1024 });
    const entries = JSON.parse(raw);
    let uplayCount = 0;
    let eaCount = 0;
    for (const e of Array.isArray(entries) ? entries : [entries]) {
      const key = String(e?.PSChildName ?? '');
      const name = String(e?.DisplayName ?? '').trim();
      if (!name) continue;
      const uplay = key.match(/^Uplay Install (\d+)$/i);
      if (uplay) {
        games.push({ title: name, store: 'ubisoft', storeGameId: uplay[1] });
        uplayCount++;
        continue;
      }
      if (e?.InstallLocation) {
        const xmlPath = join(String(e.InstallLocation), '__Installer', 'installerdata.xml');
        if (existsSync(xmlPath)) {
          const parsed = parseEaInstallerXml(readFileSync(xmlPath, 'utf8'));
          if (parsed) { games.push(parsed); eaCount++; }
        }
      }
    }
    if (uplayCount) sources.push(`ubisoft-installed (${uplayCount})`);
    if (eaCount) sources.push(`ea-installed (${eaCount})`);
  } catch { /* sem PowerShell ou registro inacessível */ }

  return { games, sources };
}

function collectSqliteViaPython() {
  const amzDb = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Amazon Games', 'Data', 'Games', 'Sql', 'GameProductInfo.sqlite') : '';
  const galaxyDb = process.env.PROGRAMDATA ? join(process.env.PROGRAMDATA, 'GOG.com', 'Galaxy', 'storage', 'galaxy-2.0.db') : '';
  if ((!amzDb || !existsSync(amzDb)) && (!galaxyDb || !existsSync(galaxyDb))) return { games: [], sources: [] };

  const pyScript = `
import json, os, sqlite3, sys
amz, gal = sys.argv[1], sys.argv[2]
out = {"amazon": [], "galaxy": []}
if amz and os.path.exists(amz):
    try:
        con = sqlite3.connect(f"file:{amz}?mode=ro", uri=True)
        cur = con.cursor()
        for row in cur.execute("SELECT Id, ProductTitle FROM DbSet WHERE ProductTitle IS NOT NULL"):
            out["amazon"].append({"id": str(row[0]), "title": str(row[1])})
        con.close()
    except Exception:
        pass
if gal and os.path.exists(gal):
    try:
        con = sqlite3.connect(f"file:{gal}?mode=ro", uri=True)
        cur = con.cursor()
        q = """
        SELECT gp.releaseKey, gp.value, pt.minutesInGame
        FROM GamePieces gp
        JOIN GamePieceTypes gpt ON gp.gamePieceTypeId = gpt.id AND gpt.type = 'originalTitle'
        LEFT JOIN UserRelease Tags ON Tags.releaseKey = gp.releaseKey
        LEFT JOIN PlayTimes pt ON pt.releaseKey = gp.releaseKey
        """
        for rk, val, mins in cur.execute(q):
            try:
                title = json.loads(val).get("title")
            except Exception:
                title = None
            if title and rk and "_" in rk:
                plat, gid = rk.split("_", 1)
                out["galaxy"].append({"plat": plat, "id": gid, "title": title, "mins": mins})
        con.close()
    except Exception:
        pass
print(json.dumps(out))
`;
  for (const py of ['python', 'python3', 'py']) {
    try {
      const stdout = execFileSync(py, ['-c', pyScript, amzDb, galaxyDb], { encoding: 'utf8', timeout: 8000, maxBuffer: 16 * 1024 * 1024 });
      const parsed = JSON.parse(stdout);
      const games = [];
      const sources = [];
      if (Array.isArray(parsed.amazon) && parsed.amazon.length) {
        for (const a of parsed.amazon) games.push({ title: a.title, store: 'amazon', storeGameId: a.id });
        sources.push(`amazon-sqlite (${parsed.amazon.length})`);
      }
      const platMap = { gog: 'gog', epic: 'epic', uplay: 'ubisoft', ubisoft: 'ubisoft', origin: 'ea', ea: 'ea', amazon: 'amazon', steam: 'steam' };
      if (Array.isArray(parsed.galaxy) && parsed.galaxy.length) {
        let n = 0;
        for (const g of parsed.galaxy) {
          const st = platMap[String(g.plat).toLowerCase()];
          if (!st || g.title === 'Galaxy Common Redistributables') continue;
          games.push({
            title: g.title,
            store: st,
            storeGameId: g.id,
            ...(Number.isFinite(g.mins) && g.mins > 0 ? { playtimeMinutes: Math.round(g.mins) } : {}),
          });
          n++;
        }
        if (n) sources.push(`gog-galaxy-db (${n})`);
      }
      return { games, sources };
    } catch { /* tenta próximo binário python */ }
  }
  return { games: [], sources: [] };
}

/**
 * Executa todas as coletas locais disponíveis e deduplica por `(store, storeGameId || title)`.
 */
export async function scanAllLocal(opts = {}) {
  const sources = [];
  const raw = [];

  const adb = await collectAndroidAdb(opts);
  if (adb.source) { sources.push(adb.source); raw.push(...adb.games); }

  const heroic = collectHeroic();
  if (heroic.source) { sources.push(heroic.source); raw.push(...heroic.games); }

  const epic = collectEpicInstalled();
  if (epic.source) { sources.push(epic.source); raw.push(...epic.games); }

  const win = collectEaAndUbisoftWindows();
  if (win.sources.length) { sources.push(...win.sources); raw.push(...win.games); }

  const sql = collectSqliteViaPython();
  if (sql.sources.length) { sources.push(...sql.sources); raw.push(...sql.games); }

  const seen = new Set();
  const games = [];
  for (const g of raw) {
    const key = `${String(g.store).toLowerCase()}\u0000${String(g.storeGameId || g.title).toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    games.push(g);
  }
  return {
    gamedexSync: 1,
    exportedAt: new Date().toISOString(),
    sources,
    games,
  };
}

// ============================================================================
// CLI e servidor HTTP local (`--serve`)
// ============================================================================

function corsHeaders(origin) {
  const allowed = origin && (ALLOWED_ORIGINS.has(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin))
    ? origin
    : 'http://localhost:8080';
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Accept',
    'Access-Control-Allow-Private-Network': 'true',
    Vary: 'Origin',
  };
}

async function main() {
  const args = process.argv.slice(2);
  const serve = args.includes('--serve');
  const offline = args.includes('--offline');
  const outIdx = args.indexOf('--out');
  const outPath = resolve(outIdx >= 0 && args[outIdx + 1] ? args[outIdx + 1] : DEFAULT_OUT);

  const payload = await scanAllLocal({ resolveOnlineTitles: !offline });
  writeFileSync(outPath, JSON.stringify(payload, null, 2), 'utf8');
  console.log(`[gamedex] ${payload.games.length} jogos locais encontrados (${payload.sources.join(', ') || 'nenhuma fonte ativa'}).`);
  console.log(`[gamedex] Arquivo salvo em: ${outPath}`);

  if (!serve) {
    console.log(`[gamedex] Dica: rode "node tools/sync-local.mjs --serve" para sincronizar em 1 clique na tela Importar.`);
    return;
  }

  const srv = createServer(async (req, res) => {
    const origin = (req.headers.origin || '').replace(/\/+$/, '');
    const headers = corsHeaders(origin);
    if (req.method === 'OPTIONS') {
      res.writeHead(204, headers);
      res.end();
      return;
    }
    if (req.method === 'GET' && (req.url === '/local/owned' || req.url?.startsWith('/local/owned?'))) {
      try {
        const fresh = await scanAllLocal({ resolveOnlineTitles: !offline });
        writeFileSync(outPath, JSON.stringify(fresh, null, 2), 'utf8');
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
        res.end(JSON.stringify(fresh));
      } catch {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
        res.end(JSON.stringify({ error: 'scan_failed' }));
      }
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
    res.end(JSON.stringify({ error: 'not_found' }));
  });

  srv.listen(PORT, '127.0.0.1', () => {
    console.log(`[gamedex] Ponte local pronta em http://127.0.0.1:${PORT}/local/owned (Ctrl+C para encerrar)`);
  });
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isDirectRun) {
  main().catch((err) => {
    console.error('[gamedex] falha no sincronizador local:', err?.message || err);
    process.exitCode = 1;
  });
}
