import { t, getLang, formatNumber, formatDate } from '../i18n/index.js';
import { icon } from '../icons.js';
import { db } from '../data-source.js';
import { planMerge, applyMerge } from '../data/model.js';
import { fetchOwned, parseSteamCache } from '../importers/steam.js';
import { fetchGogOwned, fetchEpicOwned, fetchAmazonOwned, fetchLocalSync } from '../importers/stores-sync.js';
import { isGoogleTakeout, extractTakeoutCandidates, takeoutToIncoming, isSyncJson, parseSyncJson } from '../importers/android.js';
import { parseCsv, templateCsv } from '../importers/csv.js';
import { queueCovers, searchCoverMore, probeCoverUrl } from '../importers/covers.js';
import { queueDetails, gamesToComplete } from '../importers/details.js';
import { preloadCovers, queueSaveCovers, clearSavedCovers, pendingCovers } from '../data/cover-cache.js';
import { WORKER_URL } from '../config.js';
import { esc, storeLabel, storeChip, bindCoverFallback } from './grid.js';
import { allStoreIds, customStoreFromText, ensureStore } from '../data/stores.js';
import { handoff } from './backup-flow.js';

const MAX_ERRORS_SHOWN = 100;
const SYNC_META_KEYS = { steam: 'lastSteamSync', epic: 'lastEpicSync', gog: 'lastGogSync', amazon: 'lastAmazonSync' };

/**
 * Tela #/import. Fluxo: escolher fonte (nuvem, local/ADB, Google Takeout, CSV/JSON) → preview do planMerge → confirmar → capas/dados.
 * @param {HTMLElement} root
 * @param {URLSearchParams} [query] `csv=1` leva direto ao envio de arquivo; `store=<id>` pré-seleciona a loja
 * @returns {() => void} limpeza
 */
export function mountImport(root, query) {
  let phase = 'idle'; // idle | working | takeout | preview | applying | done
  let error = null;
  let pending = null; // { plan, parseErrors, source, syncedStores, byStore }
  let takeout = null; // { items, selected: Set<number>, filter: string }
  let pasteOpen = false;
  let pasteDraft = '';
  let doneInfo = null;
  let cloud = {
    url: '',
    steam: { ready: false, last: null },
    epic: { ready: false, last: null },
    gog: { ready: false, last: null },
    amazon: { ready: false, last: null },
  };
  let defaultStore = allStoreIds().includes(query?.get('store')) ? query.get('store') : '';
  let covers = { missing: 0, totalGames: 0, running: false, checking: false, done: 0, total: 0, result: null, error: null, choice: null, review: null };
  let abort = null;
  let info = { missing: 0, running: false, done: 0, total: 0, result: null, error: null };
  let abortInfo = null;
  let cc = { withCover: 0, saved: 0, running: false, done: 0, total: 0, result: null, error: null };
  let abortCc = null;
  let disposed = false;
  bindCoverFallback(root);

  const stat = (key, n) => `<div class="stat"><span class="stat__n">${esc(formatNumber(n))}</span><span class="t-label">${esc(t('import.stat.' + key))}</span></div>`;

  async function workerUrl() {
    let url = '';
    try { url = (await db.getMeta('workerUrl')) || ''; } catch { /* usa o padrão */ }
    return url || WORKER_URL;
  }

  async function steamCreds() {
    try {
      const [key, steamId] = [await db.getMeta('steamKey'), await db.getMeta('steamId')];
      return key && steamId ? { key, steamId } : null;
    } catch { return null; }
  }

  async function refreshCloudState() {
    const [url, creds, epicAuth, gogAuth, amazonAuth, lsSteam, lsEpic, lsGog, lsAmz] = await Promise.all([
      workerUrl(), steamCreds(),
      db.getMeta('epicAuth'), db.getMeta('gogAuth'), db.getMeta('amazonAuth'),
      db.getMeta('lastSteamSync'), db.getMeta('lastEpicSync'), db.getMeta('lastGogSync'), db.getMeta('lastAmazonSync'),
    ]);
    cloud = {
      url: url || '',
      steam: { ready: !!(url && creds), last: lsSteam || null },
      epic: { ready: !!(url && epicAuth?.refreshToken), last: lsEpic || null },
      gog: { ready: !!(url && gogAuth?.refreshToken), last: lsGog || null },
      amazon: { ready: !!(url && amazonAuth?.refreshToken && amazonAuth?.serial), last: lsAmz || null },
    };
  }

  // ---------- views ----------
  function storeRowHtml(key, chipId, customTitle) {
    const st = cloud[key];
    const lastText = st.last
      ? t('import.steam.last', { date: formatDate(st.last, { dateStyle: 'medium', timeStyle: 'short' }) })
      : t('import.steam.never');
    return `<div class="sync-card">
      <div class="row">
        ${storeChip(chipId)}
        ${customTitle ? `<span class="t-data">${esc(customTitle)}</span>` : ''}
        <span class="t-hint">${esc(lastText)}</span>
      </div>
      <div class="row">
        ${st.ready
          ? `<button type="button" class="btn cut-a-8 is-chamfered" data-act="sync-one" data-store="${key}">${esc(t('import.stores.sync'))}</button>`
          : `<a class="btn btn--ghost cut-a-8 is-chamfered" href="#/settings">${esc(t('import.stores.connect'))}</a>`}
      </div>
    </div>`;
  }

  function idleHtml() {
    const readyList = ['steam', 'epic', 'gog', 'amazon'].filter((k) => cloud[k].ready);
    return `
      <section class="panel panel--live stack">
        <h2 class="t-section">${esc(t('import.stores.title'))}</h2>
        <p class="t-body measure">${esc(t('import.stores.text'))}</p>
        ${readyList.length > 1 ? `<div class="row">
          <button type="button" class="btn btn--primary cut-a-8 is-chamfered" data-act="sync-all">${esc(t('import.stores.all', { n: readyList.length }))}</button>
        </div>` : ''}
        <div class="sync-grid">
          ${storeRowHtml('steam', 'steam', '')}
          ${storeRowHtml('epic', 'epic', t('import.stores.epic.label'))}
          ${storeRowHtml('gog', 'gog', '')}
          ${storeRowHtml('amazon', 'amazon', '')}
        </div>
      </section>
      ${coversHtml()}
      ${detailsHtml()}
      ${savedCoversHtml()}
      <section class="panel stack">
        <h2 class="t-section">${esc(t('import.local.title'))}</h2>
        <p class="t-body measure">${esc(t('import.local.text'))}</p>
        <div class="field"><label class="field__label" for="imp-store">${esc(t('import.store.label'))}</label>
          <select id="imp-store" class="input cut-a-6 is-chamfered">
            <option value="">${esc(t('import.store.none'))}</option>
            ${allStoreIds().map((id) => `<option value="${esc(id)}" ${id === defaultStore ? 'selected' : ''}>${esc(storeLabel(id))}</option>`).join('')}
          </select>
          <p class="t-hint measure">${esc(t('import.store.hint'))}</p></div>
        <div class="row">
          <input id="imp-file" class="visually-hidden" type="file" accept=".csv,.json,text/csv,application/json">
          <label for="imp-file" class="btn btn--primary cut-a-8 is-chamfered" data-role="file-label" tabindex="0" role="button">${icon('upload')}<span>${esc(t('import.file.button'))}</span></label>
          <button type="button" class="btn cut-a-8 is-chamfered" data-act="local-sync">${esc(t('import.local.btn'))}</button>
          <button type="button" class="btn cut-a-8 is-chamfered" data-act="paste-toggle" aria-expanded="${pasteOpen}">${esc(t('import.paste.btn'))}</button>
        </div>
        ${pasteOpen ? `<div class="stack">
          <div class="field">
            <label class="field__label" for="imp-paste">${esc(t('import.paste.label'))}</label>
            <textarea id="imp-paste" class="input input--area cut-a-6 is-chamfered" rows="5">${esc(pasteDraft)}</textarea>
          </div>
          <div class="row">
            <button type="button" class="btn btn--primary cut-a-8 is-chamfered" data-act="paste-run">${esc(t('import.paste.run'))}</button>
          </div>
        </div>` : ''}
        <p class="t-hint measure">${esc(t('import.local.hint'))}</p>
      </section>
      <section class="panel stack">
        <h2 class="t-section">${esc(t('import.template.title'))}</h2>
        <p class="t-body measure">${esc(t('import.template.text'))}</p>
        <div class="row">
          <button type="button" class="btn cut-a-8 is-chamfered" data-act="template" data-lang="pt">${esc(t('import.template.pt'))}</button>
          <button type="button" class="btn cut-a-8 is-chamfered" data-act="template" data-lang="en">${esc(t('import.template.en'))}</button>
        </div>
      </section>`;
  }

  function takeoutVisibleIndices() {
    if (!takeout) return [];
    const q = takeout.filter.trim().toLowerCase();
    const out = [];
    takeout.items.forEach((it, idx) => {
      if (!q || it.title.toLowerCase().includes(q)) out.push(idx);
    });
    return out;
  }

  function takeoutHtml() {
    const tk = takeout;
    const visible = takeoutVisibleIndices();
    const nSel = tk.selected.size;
    return `<section class="panel panel--live stack">
      <h2 class="t-section">${esc(t('import.takeout.title'))}</h2>
      <p class="t-body measure">${esc(t('import.takeout.text', { selected: formatNumber(nSel), total: formatNumber(tk.items.length) }))}</p>
      <div class="field">
        <label class="field__label" for="tk-search">${esc(t('import.takeout.search'))}</label>
        <input id="tk-search" class="input cut-a-6 is-chamfered" type="search" autocomplete="off" value="${esc(tk.filter)}">
      </div>
      <div class="row">
        <button type="button" class="btn cut-a-8 is-chamfered" data-act="tk-all">${esc(t('import.takeout.all'))}</button>
        <button type="button" class="btn cut-a-8 is-chamfered" data-act="tk-none">${esc(t('import.takeout.none'))}</button>
      </div>
      <div class="takeout-list" data-role="tk-list">
        ${visible.map((idx) => {
          const it = tk.items[idx];
          const meta = [it.price, it.date ? formatDate(it.date, { dateStyle: 'medium' }) : null].filter(Boolean).join(' · ');
          return `<label class="choice">
            <input type="checkbox" data-tk-idx="${idx}" ${tk.selected.has(idx) ? 'checked' : ''}>
            <span>
              <span class="choice__title">${esc(it.title)}</span>
              ${meta ? `<span class="t-hint">${esc(meta)}</span>` : ''}
            </span>
          </label>`;
        }).join('')}
      </div>
      ${error ? `<p class="field__error" role="alert">${icon('alert')} ${esc(t('err.' + error))}</p>` : ''}
      <div class="row">
        <button type="button" class="btn btn--primary cut-a-8 is-chamfered" data-act="tk-confirm">${esc(t('import.takeout.continue', { n: formatNumber(nSel) }))}</button>
        <button type="button" class="btn btn--ghost cut-a-8 is-chamfered" data-act="cancel">${esc(t('common.cancel'))}</button>
      </div>
    </section>`;
  }

  function previewHtml() {
    const { plan, parseErrors } = pending;
    const errs = [...parseErrors, ...plan.errors];
    const c = plan.counts;
    const invalid = c.invalid + parseErrors.length;
    const nothing = c.new + c.updated + c.merged === 0;
    const shown = errs.slice(0, MAX_ERRORS_SHOWN);
    return `<section class="panel panel--live stack">
      <h2 class="t-section">${esc(t('import.preview.title'))}</h2>
      <p class="t-body measure">${esc(t('import.preview.text'))}</p>
      <div class="stats">${stat('new', c.new)}${stat('updated', c.updated)}${stat('merged', c.merged)}${stat('invalid', invalid)}</div>
      ${pending.byStore?.size ? `<div class="stack"><h3 class="t-label">${esc(t('import.preview.stores'))}</h3>
        <div class="row">${[...pending.byStore].map(([id, n]) => `<span class="row">${storeChip(id)}<span class="t-data">${esc(formatNumber(n))}</span></span>`).join('')}</div></div>` : ''}
      ${nothing ? `<p class="t-body" role="status">${esc(t('import.preview.nothing'))}</p>` : ''}
      ${errs.length ? `<div class="stack"><h3 class="t-label">${esc(t('import.errors.title'))}</h3>
        <ul class="errlist">${shown.map((e) => `<li><span class="t-data">${e.row != null ? esc(t('import.errors.row', { row: e.row })) : '—'}</span> ${esc(t('err.' + e.code))}</li>`).join('')}</ul>
        ${errs.length > shown.length ? `<p class="t-body">${esc(t('import.errors.more', { n: formatNumber(errs.length - shown.length) }))}</p>` : ''}</div>` : ''}
      ${error ? `<p class="field__error" role="alert">${icon('alert')} ${esc(t('err.' + error))}</p>` : ''}
      <div class="row">
        <button type="button" class="btn btn--primary cut-a-8 is-chamfered" data-act="confirm" ${nothing || phase === 'applying' ? 'disabled' : ''}>${esc(t('import.confirm'))}</button>
        <button type="button" class="btn btn--ghost cut-a-8 is-chamfered" data-act="cancel">${esc(t('common.cancel'))}</button>
      </div></section>`;
  }

  const pickHtml = (it, i) => `<button type="button" class="cover-pick cut-a-6 is-chamfered" data-act="review-pick" data-i="${i}" aria-label="${esc(t('game.cover.pick', { name: it.name }))}"><img src="${esc(it.coverUrl)}" alt="" referrerpolicy="no-referrer" ${it.appid ? `data-appid="${esc(it.appid)}"` : ''} loading="lazy"><span>${esc(it.name)}<small class="t-hint"> · ${esc(it.source === 'sgdb' ? 'SteamGridDB' : 'Steam')}</small></span></button>`;

  function reviewHtml() {
    const r = covers.review;
    const game = r.list[r.i].game;
    return `<section class="panel stack" aria-live="polite">
      <h2 class="t-section">${esc(t('import.review.title'))}</h2>
      <p class="t-body measure">${esc(t('import.review.text', { i: formatNumber(r.i + 1), n: formatNumber(r.list.length) }))}</p>
      <h3 class="state__title">${esc(game.title)}</h3>
      <div class="row"><span class="t-label">${esc(t('import.review.stores'))}</span>${[...new Set((game.ownerships || []).map((o) => o.store))].map(storeChip).join('')}</div>
      ${r.items.length ? `<div class="cover-results">${r.items.map(pickHtml).join('')}</div>` : `<p class="t-body" role="status">${esc(t('game.cover.none'))}</p>`}
      ${r.noMore ? `<p class="t-body" role="status">${esc(t('import.review.nomore'))}</p>` : ''}
      ${r.error ? `<p class="field__error" role="alert">${icon('alert')} ${esc(t('err.' + r.error))}</p>` : ''}
      <div class="field"><label class="field__label" for="rv-term">${esc(t('import.review.term'))}</label>
        <div class="row"><input id="rv-term" class="input cut-a-6 is-chamfered" type="search" autocomplete="off" maxlength="100" value="${esc(r.term ?? game.title)}">
          <button type="button" class="btn cut-a-8 is-chamfered" data-act="review-more" ${r.loading ? 'disabled' : ''}>${esc(t(r.loading ? 'import.review.loading' : 'import.review.more'))}</button></div></div>
      <div class="row">
        <button type="button" class="btn btn--ghost cut-a-8 is-chamfered" data-act="review-skip">${esc(t('import.covers.skip'))}</button>
        <button type="button" class="btn btn--ghost cut-a-8 is-chamfered" data-act="review-skip-all">${esc(t('import.review.skipall'))}</button>
      </div></section>`;
  }

  function coversHtml() {
    const c = covers;
    if (c.review) return reviewHtml();
    if (c.running) {
      const pct = c.total ? Math.round((c.done / c.total) * 100) : 0;
      const msgKey = c.checking ? 'import.covers.checking' : 'import.covers.progress';
      return `<section class="panel stack" aria-live="polite">
        <h2 class="t-section">${esc(t('import.covers.title'))}</h2>
        <div class="bar" role="progressbar" aria-valuemin="0" aria-valuemax="${c.total}" aria-valuenow="${c.done}" aria-label="${esc(t('import.covers.title'))}"><span style="width:${pct}%"></span></div>
        <p class="t-data">${esc(t(msgKey, { done: formatNumber(c.done), total: formatNumber(c.total) }))}</p>
        ${c.choice ? `<div class="panel confirm" role="group" aria-labelledby="cv-t">
          <h3 class="state__title" id="cv-t">${esc(t('import.covers.ambiguous', { title: c.choice.game.title }))}</h3>
          <div class="cover-results">${c.choice.items.map((it, i) => `<button type="button" class="cover-pick cut-a-6 is-chamfered" data-act="cover-choose" data-i="${i}" aria-label="${esc(t('game.cover.pick', { name: it.name }))}"><img src="${esc(it.coverUrl)}" alt="" referrerpolicy="no-referrer" ${it.appid ? `data-appid="${esc(it.appid)}"` : ''} loading="lazy"><span>${esc(it.name)}</span></button>`).join('')}</div>
          <div class="row"><button type="button" class="btn cut-a-8 is-chamfered" data-act="cover-skip">${esc(t('import.covers.skip'))}</button></div></div>` : ''}
        <div class="row"><button type="button" class="btn cut-a-8 is-chamfered" data-act="cover-cancel">${esc(t('import.covers.cancel'))}</button></div>
      </section>`;
    }
    if (c.result) {
      const r = c.result;
      return `<section class="panel stack" role="status"><h2 class="t-section">${esc(t('import.covers.title'))}</h2>
        <p class="t-body">${esc(t(r.cancelled ? 'import.covers.result.cancelled' : 'import.covers.result', { updated: formatNumber(r.updated.length), skipped: formatNumber(r.skipped), notFound: formatNumber(r.notFound), failed: formatNumber(r.failed) }))}</p>
        ${c.error ? `<p class="field__error" role="alert">${icon('alert')} ${esc(t('err.' + c.error))}</p>` : ''}
        ${c.missing ? `<p class="t-body measure">${esc(t('import.covers.remaining', { n: formatNumber(c.missing) }))}</p>` : ''}
        <div class="row">
          ${c.missing ? `<button type="button" class="btn cut-a-8 is-chamfered" data-act="cover-start">${esc(t('import.covers.retry'))}</button>` : ''}
          ${c.totalGames > 0 ? `<button type="button" class="btn btn--ghost cut-a-8 is-chamfered" data-act="cover-fix-broken">${esc(t('import.covers.fix'))}</button>` : ''}
        </div></section>`;
    }
    if (c.error) return `<section class="panel stack"><p class="field__error" role="alert">${icon('alert')} ${esc(t('err.' + c.error))}</p></section>`;
    if (!c.missing && !c.totalGames) return '';
    return `<section class="panel stack">
      <h2 class="t-section">${esc(t('import.covers.title'))}</h2>
      <p class="t-body measure">${esc(c.missing ? t('import.covers.text', { n: formatNumber(c.missing) }) : t('import.covers.text.all', { total: formatNumber(c.totalGames) }))}</p>
      <div class="row">
        ${c.missing ? `<button type="button" class="btn cut-a-8 is-chamfered" data-act="cover-start">${esc(t('import.covers.start'))}</button>` : ''}
        ${c.totalGames > c.missing ? `<button type="button" class="btn btn--ghost cut-a-8 is-chamfered" data-act="cover-fix-broken">${esc(t('import.covers.fix'))}</button>` : ''}
      </div></section>`;
  }

  function detailsHtml() {
    const d = info;
    if (d.running) {
      const pct = d.total ? Math.round((d.done / d.total) * 100) : 0;
      return `<section class="panel stack" aria-live="polite">
        <h2 class="t-section">${esc(t('import.details.title'))}</h2>
        <div class="bar" role="progressbar" aria-valuemin="0" aria-valuemax="${d.total}" aria-valuenow="${d.done}" aria-label="${esc(t('import.details.title'))}"><span style="width:${pct}%"></span></div>
        <p class="t-data">${esc(t('import.details.progress', { done: formatNumber(d.done), total: formatNumber(d.total) }))}</p>
        <div class="row"><button type="button" class="btn cut-a-8 is-chamfered" data-act="details-cancel">${esc(t('import.covers.cancel'))}</button></div>
      </section>`;
    }
    if (d.result) {
      const r = d.result;
      return `<section class="panel stack" role="status"><h2 class="t-section">${esc(t('import.details.title'))}</h2>
        <p class="t-body">${esc(t(r.cancelled ? 'import.details.result.cancelled' : 'import.details.result', { updated: formatNumber(r.updated), notFound: formatNumber(r.notFound), failed: formatNumber(r.failed) }))}</p>
        ${d.error ? `<p class="field__error" role="alert">${icon('alert')} ${esc(t('err.' + d.error))}</p>` : ''}
        ${d.missing ? `<p class="t-body measure">${esc(t('import.details.remaining', { n: formatNumber(d.missing) }))}</p>
        <div class="row"><button type="button" class="btn cut-a-8 is-chamfered" data-act="details-start">${esc(t('import.details.retry'))}</button></div>` : ''}</section>`;
    }
    if (d.error) return `<section class="panel stack"><p class="field__error" role="alert">${icon('alert')} ${esc(t('err.' + d.error))}</p></section>`;
    if (!d.missing) return '';
    return `<section class="panel stack">
      <h2 class="t-section">${esc(t('import.details.title'))}</h2>
      <p class="t-body measure">${esc(t('import.details.text', { n: formatNumber(d.missing) }))}</p>
      <div class="row"><button type="button" class="btn cut-a-8 is-chamfered" data-act="details-start">${esc(t('import.details.start'))}</button></div></section>`;
  }

  function savedCoversHtml() {
    const s = cc;
    if (s.running) {
      const pct = s.total ? Math.round((s.done / s.total) * 100) : 0;
      return `<section class="panel stack" aria-live="polite">
        <h2 class="t-section">${esc(t('import.saved.title'))}</h2>
        <div class="bar" role="progressbar" aria-valuemin="0" aria-valuemax="${s.total}" aria-valuenow="${s.done}" aria-label="${esc(t('import.saved.title'))}"><span style="width:${pct}%"></span></div>
        <p class="t-data">${esc(t('import.saved.progress', { done: formatNumber(s.done), total: formatNumber(s.total) }))}</p>
        <div class="row"><button type="button" class="btn cut-a-8 is-chamfered" data-act="saved-cancel">${esc(t('import.covers.cancel'))}</button></div>
      </section>`;
    }
    if (!s.withCover && !s.saved) return '';
    const left = Math.max(0, s.withCover - s.saved);
    const r = s.result;
    return `<section class="panel stack"><h2 class="t-section">${esc(t('import.saved.title'))}</h2>
      <p class="t-body measure">${esc(t('import.saved.text', { saved: formatNumber(s.saved), total: formatNumber(s.withCover) }))}</p>
      ${r ? `<p class="t-body" role="status">${esc(t(r.cancelled ? 'import.saved.result.cancelled' : 'import.saved.result', { saved: formatNumber(r.saved), failed: formatNumber(r.failed) }))}</p>` : ''}
      ${s.error ? `<p class="field__error" role="alert">${icon('alert')} ${esc(t('err.' + s.error))}</p>` : ''}
      <div class="row">
        ${left ? `<button type="button" class="btn cut-a-8 is-chamfered" data-act="saved-start">${esc(t(s.saved ? 'import.saved.more' : 'import.saved.start'))}</button>` : ''}
        ${s.saved ? `<button type="button" class="btn btn--ghost cut-a-8 is-chamfered" data-act="saved-clear">${esc(t('import.saved.clear'))}</button>` : ''}
      </div></section>`;
  }

  function doneHtml() {
    const c = doneInfo;
    return `<section class="panel panel--live stack" role="status">
        <h2 class="state__title">${icon('check')} ${esc(t('import.done.title'))}</h2>
        <div class="stats">${stat('new', c.new)}${stat('updated', c.updated)}${stat('merged', c.merged)}</div>
        <div class="row"><a class="btn btn--primary cut-a-8 is-chamfered" href="#/">${esc(t('import.go.library'))}</a>
        <button type="button" class="btn btn--ghost cut-a-8 is-chamfered" data-act="again">${esc(t('import.again'))}</button></div>
      </section>${coversHtml()}${detailsHtml()}${savedCoversHtml()}`;
  }

  function render(focusSel) {
    const head = `<div class="view-head"><h1 class="t-heading" tabindex="-1">${esc(t('import.title'))}</h1></div><hr class="divider">`;
    let body;
    if (phase === 'working' || (phase === 'applying' && !pending)) body = `<div class="state panel panel--live" role="status"><div class="loader"></div><span class="t-label">${esc(t('state.loading'))}</span></div>`;
    else if (phase === 'takeout') body = takeoutHtml();
    else if (phase === 'preview' || phase === 'applying') body = previewHtml();
    else if (phase === 'done') body = doneHtml();
    else {
      const needsSettings = error === 'misconfigured' || error === 'steam_no_credentials' || error === 'worker_not_configured' || error === 'auth_expired';
      body = (error ? `<div class="panel state--error stack" role="alert"><span class="row">${icon('alert')}<strong>${esc(t('state.error.title'))}</strong></span><p class="t-body">${esc(t('err.' + error))}</p>${needsSettings ? `<a class="btn cut-a-8 is-chamfered" href="#/settings">${esc(t('import.stores.connect'))}</a>` : ''}</div>` : '') + idleHtml();
    }
    root.innerHTML = `${head}<div class="stack">${body}</div>`;
    if (focusSel) root.querySelector(focusSel)?.focus();
  }

  function reset() { phase = 'idle'; error = null; pending = null; takeout = null; render(); }

  // ---------- fluxo ----------
  async function buildPreview(incoming, parseErrors, source, syncedStores = []) {
    const existing = await db.getAllGames();
    /** @type {Map<string, number>} linhas válidas por loja */
    const byStore = new Map();
    for (const r of incoming) byStore.set(r.store, (byStore.get(r.store) || 0) + 1);
    pending = { plan: planMerge(existing, incoming, { source }), parseErrors, source, syncedStores, byStore };
    phase = 'preview';
  }

  async function fetchOneCloudStore(key, url) {
    if (key === 'steam') {
      const creds = await steamCreds();
      try { return await fetchOwned(url, creds); }
      catch (e) { throw !creds && e?.code === 'misconfigured' ? { code: 'steam_no_credentials' } : e; }
    }
    if (key === 'epic') {
      const auth = await db.getMeta('epicAuth');
      if (!auth?.refreshToken) throw { code: 'auth_expired' };
      const res = await fetchEpicOwned(url, auth.refreshToken, {
        ensureMobileStore: () => ensureStore('Epic Mobile', 280),
      });
      if (res.refreshToken && res.refreshToken !== auth.refreshToken) {
        await db.setMeta('epicAuth', { ...auth, refreshToken: res.refreshToken });
      }
      return res.games;
    }
    if (key === 'gog') {
      const auth = await db.getMeta('gogAuth');
      if (!auth?.refreshToken) throw { code: 'auth_expired' };
      const res = await fetchGogOwned(url, auth.refreshToken);
      if (res.refreshToken && res.refreshToken !== auth.refreshToken) {
        await db.setMeta('gogAuth', { ...auth, refreshToken: res.refreshToken });
      }
      return res.games;
    }
    if (key === 'amazon') {
      const auth = await db.getMeta('amazonAuth');
      if (!auth?.refreshToken || !auth?.serial) throw { code: 'auth_expired' };
      const res = await fetchAmazonOwned(url, auth);
      return res.games;
    }
    return [];
  }

  async function syncStores(keys) {
    error = null; phase = 'working'; render();
    try {
      const url = await workerUrl();
      if (!url) throw { code: 'worker_not_configured' };
      /** @type {any[]} */ const combined = [];
      for (const k of keys) {
        const rows = await fetchOneCloudStore(k, url);
        combined.push(...rows);
      }
      await buildPreview(combined, [], 'api', keys);
    } catch (e) { phase = 'idle'; error = e?.code || 'network'; }
    if (!disposed) render(error ? null : '[data-act="confirm"]');
  }

  async function syncLocalBridge() {
    error = null; phase = 'working'; render();
    try {
      const data = await fetchLocalSync();
      const rows = await parseSyncJson(data, {
        defaultStore: defaultStore || undefined,
        resolveStore: customStoreFromText,
        ensureCustomStore: ensureStore,
      });
      await buildPreview(rows, [], 'api');
    } catch (e) { phase = 'idle'; error = e?.code || 'local_sync_offline'; }
    if (!disposed) render(error ? null : '[data-act="confirm"]');
  }

  async function parseTextInput(rawText, file = null) {
    const text = String(rawText ?? '').replace(/^\uFEFF/, '');
    const head = text.trimStart()[0];
    if (head === '{' || head === '[') {
      let json;
      try { json = JSON.parse(text); } catch { throw { code: 'backup_invalid' }; }
      if (json?.app === 'gamedex') {
        const f = file || new File([text], 'gamedex-backup.json', { type: 'application/json' });
        handoff.file = f;
        location.hash = '#/backup';
        return 'handoff';
      }
      if (isGoogleTakeout(json)) {
        const { items } = extractTakeoutCandidates(json);
        if (!items.length) throw { code: 'backup_invalid' };
        const selected = new Set();
        items.forEach((it, idx) => { if (it.preselected) selected.add(idx); });
        takeout = { items, selected, filter: '' };
        phase = 'takeout';
        return 'takeout';
      }
      if (isSyncJson(json)) {
        const rows = await parseSyncJson(json, {
          defaultStore: defaultStore || undefined,
          resolveStore: customStoreFromText,
          ensureCustomStore: ensureStore,
        });
        await buildPreview(rows, [], 'api');
        return 'preview';
      }
      if (json?.steam_cache) {
        await buildPreview(parseSteamCache(json), [], 'backup');
        return 'preview';
      }
      throw { code: 'backup_invalid' };
    }
    const { rows, errors } = parseCsv(text, { defaultStore: defaultStore || undefined, resolveStore: customStoreFromText });
    if (!rows.length && errors.length) throw { code: errors[0].code };
    await buildPreview(rows, errors, 'csv');
    return 'preview';
  }

  async function onFile(file) {
    error = null; phase = 'working'; render();
    let outcome = null;
    try {
      outcome = await parseTextInput(await file.text(), file);
    } catch (e) { phase = 'idle'; error = e?.code || 'backup_invalid'; }
    if (outcome !== 'handoff' && !disposed) render(outcome === 'preview' ? '[data-act="confirm"]' : outcome === 'takeout' ? '#tk-search' : null);
  }

  async function onPasteRun() {
    pasteDraft = root.querySelector('#imp-paste')?.value || '';
    if (!pasteDraft.trim()) { error = 'csv_empty'; render('#imp-paste'); return; }
    error = null; phase = 'working'; render();
    let outcome = null;
    try {
      outcome = await parseTextInput(pasteDraft, null);
      if (outcome) { pasteDraft = ''; pasteOpen = false; }
    } catch (e) { phase = 'idle'; error = e?.code || 'backup_invalid'; }
    if (outcome !== 'handoff' && !disposed) render(outcome === 'preview' ? '[data-act="confirm"]' : outcome === 'takeout' ? '#tk-search' : '#imp-paste');
  }

  async function confirmTakeout() {
    if (!takeout || takeout.selected.size === 0) {
      error = 'takeout_empty';
      render('[data-act="tk-confirm"]');
      return;
    }
    error = null; phase = 'working'; render();
    try {
      const storeId = defaultStore || (await ensureStore('Google Play', 105));
      const titles = [...takeout.selected].sort((a, b) => a - b).map((idx) => takeout.items[idx].title);
      takeout = null;
      await buildPreview(takeoutToIncoming(titles, storeId), [], 'backup');
    } catch (e) { phase = 'idle'; error = e?.code || 'idb_unavailable'; }
    if (!disposed) render(error ? null : '[data-act="confirm"]');
  }

  async function confirm() {
    phase = 'applying'; error = null; render();
    try {
      const { plan, syncedStores } = pending;
      await applyMerge(plan);
      const now = new Date().toISOString();
      for (const k of syncedStores || []) {
        if (SYNC_META_KEYS[k]) await db.setMeta(SYNC_META_KEYS[k], now);
      }
      await refreshCloudState().catch(() => {});
      doneInfo = { new: plan.counts.new, updated: plan.counts.updated, merged: plan.counts.merged };
      pending = null;
      phase = 'done';
      const counts = await countMissingCovers();
      covers = { missing: counts.missing, totalGames: counts.totalGames, running: false, checking: false, done: 0, total: 0, result: null, error: null, choice: null, review: null };
      info.missing = await countMissingDetails().catch(() => 0);
    } catch (e) { phase = 'preview'; error = e?.code || 'idb_unavailable'; }
    if (!disposed) render(phase === 'done' ? 'h1' : null);
  }

  const needsCover = (g) => !g.coverUrl && !g.coverManual;
  async function countMissingCovers() {
    if (!(await workerUrl())) return { missing: 0, totalGames: 0 };
    const all = await db.getAllGames();
    return { missing: all.filter(needsCover).length, totalGames: all.length };
  }

  async function countMissingDetails() {
    if (!(await workerUrl())) return 0;
    return gamesToComplete(await db.getAllGames(), !!(await steamCreds())).length;
  }

  async function startDetails() {
    const url = await workerUrl();
    const creds = await steamCreds();
    const games = gamesToComplete(await db.getAllGames(), !!creds);
    abortInfo = new AbortController();
    info = { ...info, running: true, done: 0, total: games.length, result: null, error: null };
    render('[data-act="details-cancel"]');
    try {
      info.result = await queueDetails(games, {
        workerUrl: url, lang: getLang(), creds, signal: abortInfo.signal,
        onProgress: (p) => { info.done = p.done; info.total = p.total; if (!disposed) render('[data-act="details-cancel"]'); },
      });
    } catch (e) {
      info.error = e?.code || 'network';
      info.result = { updated: 0, unchanged: 0, notFound: 0, failed: 0, cancelled: true };
    }
    info.running = false; abortInfo = null;
    info.missing = await countMissingDetails().catch(() => 0);
    if (!disposed) render();
  }

  async function countSavedCovers(keepResult = true) {
    await preloadCovers();
    const games = await db.getAllGames();
    const urls = new Set(games.map((g) => g.coverUrl).filter(Boolean));
    cc.withCover = urls.size;
    cc.saved = Math.max(0, urls.size - pendingCovers(games).length);
    if (!keepResult) cc.result = null;
  }

  async function startSaved() {
    abortCc = new AbortController();
    cc = { ...cc, running: true, done: 0, total: 0, result: null, error: null };
    render('[data-act="saved-cancel"]');
    try {
      const games = await db.getAllGames();
      cc.total = pendingCovers(games).length;
      render('[data-act="saved-cancel"]');
      await db.setMeta('coverCache', true);
      cc.result = await queueSaveCovers(games, {
        signal: abortCc.signal,
        onProgress: (p) => { cc.done = p.done; cc.total = p.total; if (!disposed) render('[data-act="saved-cancel"]'); },
      });
    } catch (e) {
      cc.error = e?.code || 'idb_unavailable';
    }
    cc.running = false; abortCc = null;
    await countSavedCovers().catch(() => {});
    if (!disposed) render();
  }

  async function clearSaved() {
    try {
      await clearSavedCovers();
      await db.setMeta('coverCache', false);
      cc.result = null; cc.error = null;
      await countSavedCovers();
    } catch (e) { cc.error = e?.code || 'idb_unavailable'; }
    if (!disposed) render();
  }

  async function startCovers() {
    const url = await workerUrl();
    const games = (await db.getAllGames()).filter(needsCover);
    abort = new AbortController();
    covers = { ...covers, running: true, checking: false, done: 0, total: games.length, result: null, error: null, choice: null };
    render('[data-act="cover-cancel"]');
    try {
      covers.result = await queueCovers(games, {
        workerUrl: url,
        sgdb: true,
        sgdbKey: (await db.getMeta('sgdbKey').catch(() => null)) || undefined,
        verifyImage: probeCoverUrl,
        signal: abort.signal,
        onProgress: (p) => { covers.done = p.done; covers.total = p.total; if (!disposed) render(covers.choice ? null : '[data-act="cover-cancel"]'); },
        concurrency: 4,
        collectAmbiguous: true,
      });
    } catch (e) {
      covers.error = e?.code || 'network';
      covers.result = { updated: [], skipped: 0, notFound: 0, failed: 0, cancelled: true };
    }
    covers.running = false; covers.checking = false; covers.choice = null; abort = null;
    const doubts = covers.result?.ambiguous ?? [];
    if (doubts.length && !covers.result.cancelled) covers.review = { list: doubts, i: 0, items: doubts[0].items.slice(), loading: false, noMore: false, error: null, term: null };
    Object.assign(covers, await countMissingCovers().catch(() => ({ missing: 0, totalGames: 0 })));
    await countSavedCovers().catch(() => {});
    if (!disposed) render(covers.review ? 'h3.state__title' : null);
  }

  async function fixBrokenCovers() {
    const all = await db.getAllGames();
    const toCheck = all.filter((g) => g.coverUrl && !g.coverManual);
    if (!toCheck.length) return startCovers();
    abort = new AbortController();
    covers = { ...covers, running: true, checking: true, done: 0, total: toCheck.length, result: null, error: null, choice: null };
    render('[data-act="cover-cancel"]');
    const broken = [];
    let idx = 0;
    const worker = async () => {
      while (idx < toCheck.length) {
        if (abort.signal.aborted) return;
        const g = toCheck[idx++];
        const ok = await probeCoverUrl(g.coverUrl);
        if (!ok) broken.push({ ...structuredClone(g), coverUrl: null, updatedAt: new Date().toISOString() });
        covers.done++;
        if (!disposed && !abort.signal.aborted) render('[data-act="cover-cancel"]');
      }
    };
    try {
      await Promise.all(Array.from({ length: Math.min(8, toCheck.length) }, worker));
      if (abort.signal.aborted) {
        covers.running = false; covers.checking = false; abort = null;
        if (!disposed) render();
        return;
      }
      if (broken.length) await db.putGames(broken);
    } catch (e) {
      covers.running = false; covers.checking = false; abort = null;
      covers.error = e?.code || 'idb_unavailable';
      if (!disposed) render();
      return;
    }
    covers.checking = false;
    return startCovers();
  }

  async function nextReview() {
    const r = covers.review;
    r.i++;
    if (r.i >= r.list.length) {
      covers.review = null;
      Object.assign(covers, await countMissingCovers().catch(() => ({ missing: 0, totalGames: 0 })));
      await countSavedCovers().catch(() => {});
      if (!disposed) render('h1');
      return;
    }
    Object.assign(r, { items: r.list[r.i].items.slice(), loading: false, noMore: false, error: null, term: null });
    if (!disposed) render('h3.state__title');
  }

  async function reviewPick(i) {
    const r = covers.review;
    const it = r.items[i];
    if (!it) return;
    const copy = structuredClone(r.list[r.i].game);
    Object.assign(copy, { coverUrl: it.coverUrl, coverAppId: it.appid ?? null, coverManual: true, updatedAt: new Date().toISOString() });
    try { await db.putGame(copy); } catch (e) { r.error = e?.code || 'idb_unavailable'; render(); return; }
    covers.result.updated.push(copy);
    await nextReview();
  }

  async function reviewMore() {
    const r = covers.review;
    const game = r.list[r.i].game;
    r.term = root.querySelector('#rv-term')?.value.trim() || game.title;
    r.loading = true; r.noMore = false; r.error = null;
    render('[data-act="review-more"]');
    try {
      const more = await searchCoverMore(r.term, await workerUrl(), { exclude: r.items, sgdbKey: (await db.getMeta('sgdbKey').catch(() => null)) || undefined });
      if (more.length) r.items = [...r.items, ...more]; else r.noMore = true;
    } catch (e) { r.error = e?.code || 'network'; }
    r.loading = false;
    if (!disposed) render('[data-act="review-more"]');
  }

  function reviewSkip(all) {
    const r = covers.review;
    if (all) { covers.result.skipped += r.list.length - r.i; r.i = r.list.length - 1; } else covers.result.skipped++;
    return nextReview();
  }

  root.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.id === 'rv-term') { e.preventDefault(); reviewMore(); }
  });

  root.addEventListener('input', (e) => {
    if (e.target.id === 'imp-paste') pasteDraft = e.target.value;
    if (e.target.id === 'tk-search' && takeout) {
      takeout.filter = e.target.value;
      const pos = e.target.selectionStart;
      render('#tk-search');
      const inp = /** @type {HTMLInputElement|null} */ (root.querySelector('#tk-search'));
      if (inp && pos != null) inp.setSelectionRange(pos, pos);
    }
  });

  root.addEventListener('click', (e) => {
    const b = e.target.closest('[data-act]');
    if (!b || b.disabled) return;
    const a = b.dataset.act;
    if (a === 'sync-one') syncStores([b.dataset.store]);
    else if (a === 'sync-all') syncStores(['steam', 'epic', 'gog', 'amazon'].filter((k) => cloud[k].ready));
    else if (a === 'local-sync') syncLocalBridge();
    else if (a === 'paste-toggle') { pasteOpen = !pasteOpen; render(pasteOpen ? '#imp-paste' : '[data-act="paste-toggle"]'); }
    else if (a === 'paste-run') onPasteRun();
    else if (a === 'tk-all' && takeout) { takeoutVisibleIndices().forEach((idx) => takeout.selected.add(idx)); error = null; render('[data-act="tk-all"]'); }
    else if (a === 'tk-none' && takeout) { takeoutVisibleIndices().forEach((idx) => takeout.selected.delete(idx)); render('[data-act="tk-none"]'); }
    else if (a === 'tk-confirm') confirmTakeout();
    else if (a === 'confirm') confirm();
    else if (a === 'cancel') reset();
    else if (a === 'again') reset();
    else if (a === 'template') {
      const lang = b.dataset.lang || getLang();
      const blob = new Blob(['\uFEFF', templateCsv(lang)], { type: 'text/csv;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a2 = document.createElement('a');
      a2.href = url; a2.download = `gamedex-template-${lang}.csv`;
      document.body.append(a2); a2.click(); a2.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
    else if (a === 'cover-start') startCovers();
    else if (a === 'cover-fix-broken') fixBrokenCovers();
    else if (a === 'details-start') startDetails();
    else if (a === 'saved-start') startSaved();
    else if (a === 'saved-cancel') abortCc?.abort();
    else if (a === 'saved-clear') clearSaved();
    else if (a === 'details-cancel') abortInfo?.abort();
    else if (a === 'cover-cancel') abort?.abort();
    else if (a === 'review-pick') reviewPick(Number(b.dataset.i));
    else if (a === 'review-more') reviewMore();
    else if (a === 'review-skip') reviewSkip(false);
    else if (a === 'review-skip-all') reviewSkip(true);
    else if (a === 'cover-choose') { const ch = covers.choice; covers.choice = null; ch.resolve(ch.items[Number(b.dataset.i)]); render('[data-act="cover-cancel"]'); }
    else if (a === 'cover-skip') { const ch = covers.choice; covers.choice = null; ch.resolve(null); render('[data-act="cover-cancel"]'); }
  });
  root.addEventListener('change', (e) => {
    if (e.target.id === 'imp-store') { defaultStore = e.target.value; return; }
    if (e.target.dataset?.tkIdx !== undefined && takeout) {
      const idx = Number(e.target.dataset.tkIdx);
      if (e.target.checked) takeout.selected.add(idx); else takeout.selected.delete(idx);
      const btn = root.querySelector('[data-act="tk-confirm"]');
      if (btn) btn.textContent = t('import.takeout.continue', { n: formatNumber(takeout.selected.size) });
      return;
    }
    if (e.target.id === 'imp-file' && e.target.files[0]) onFile(e.target.files[0]);
  });
  root.addEventListener('keydown', (e) => {
    const l = e.target.closest?.('[data-role="file-label"]');
    if (l && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); root.querySelector('#imp-file').click(); }
  });

  refreshCloudState().then(() => {
    if (!disposed && phase === 'idle') render(csvFocus ? '[data-role="file-label"]' : null);
  }).catch(() => {});
  countSavedCovers().then(() => { if (!disposed && phase === 'idle' && !cc.running) render(); }).catch(() => {});
  countMissingDetails().then((n) => { info.missing = n; if (!disposed && phase === 'idle' && !info.running) render(); }).catch(() => {});
  countMissingCovers().then((c) => { Object.assign(covers, c); if (!disposed && phase === 'idle' && !covers.running) render(); }).catch(() => {});
  const csvFocus = query?.get('csv') === '1';
  render(csvFocus ? '[data-role="file-label"]' : null);
  return () => { disposed = true; abort?.abort(); abortInfo?.abort(); abortCc?.abort(); covers.choice?.resolve(null); };
}
