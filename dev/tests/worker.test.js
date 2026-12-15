// Testes do B2: contrato do Worker (6.1, 6.2) com `fetch` da Steam simulado. Rodam em Node e no navegador.
import { test, assert } from '../test-lib.js';
import { handle } from '../../worker/steam-proxy.js';

const KEY = 'FAKEKEY0123456789ABCDEF0123456789';
const SID = '76561190000000000';
const OK = 'https://fulano.github.io';
const env = { STEAM_API_KEY: KEY, STEAM_ID: SID, ALLOWED_ORIGINS: `${OK},http://localhost:8080/` };
const W = 'https://worker.test';

/**
 * Executa `fn` com o fetch global substituído.
 * @param {(url: string) => Response|Promise<Response>} stub
 * @param {() => Promise<void>} fn
 */
async function withFetch(stub, fn) {
  const real = globalThis.fetch;
  /** @type {string[]} */ const calls = [];
  globalThis.fetch = /** @type {any} */ ((/** @type {string} */ u) => { calls.push(String(u)); return Promise.resolve(stub(String(u))); });
  try { await fn(); } finally { globalThis.fetch = real; }
  return calls;
}
/**
 * Requisição simulada. Navegadores descartam o cabeçalho `Origin` em `new Request(...)` (forbidden header name),
 * então o teste entrega ao `handle` um objeto com a mesma interface mínima (`method`, `url`, `headers.get`).
 * @param {string} path @param {string} [origin] @param {string} [method]
 * @returns {Request}
 */
const req = (path, origin = OK, method = 'GET') => /** @type {any} */ ({
  method, url: W + path,
  headers: { get: (/** @type {string} */ name) => (name.toLowerCase() === 'origin' && origin ? origin : null) },
});
const jsonRes = (/** @type {unknown} */ b, status = 200) => new Response(JSON.stringify(b), { status });

test('worker: origem não permitida ou ausente → 403 origin_not_allowed, sem CORS e sem chamar a Steam', async () => {
  const calls = await withFetch(() => jsonRes({}), async () => {
    for (const o of ['https://evil.test', '']) {
      const r = await handle(req('/steam/owned', o), env);
      assert.equal(r.status, 403);
      assert.deepEqual(await r.json(), { error: 'origin_not_allowed' });
      assert.equal(r.headers.get('Access-Control-Allow-Origin'), null);
    }
    assert.equal((await handle(req('/steam/search?term=a', 'https://evil.test', 'OPTIONS'), env)).status, 403);
  });
  assert.equal(calls.length, 0);
});
test('worker: OPTIONS de origem permitida → 204 com CORS da origem (nunca *); barra final em ALLOWED_ORIGINS é ignorada', async () => {
  for (const o of [OK, 'http://localhost:8080']) {
    const r = await handle(req('/steam/owned', o, 'OPTIONS'), env);
    assert.equal(r.status, 204);
    assert.equal(r.headers.get('Access-Control-Allow-Origin'), o);
    assert.ok(/GET/.test(r.headers.get('Access-Control-Allow-Methods') ?? ''));
  }
});
test('worker: /steam/owned → 200 no formato do contrato, sem steamId nem key na resposta', async () => {
  const calls = await withFetch(() => jsonRes({ response: { game_count: 2, games: [
    { appid: 570, name: 'Dota 2', playtime_forever: 123, rtime_last_played: 1700000000 },
    { appid: 10, name: 'Counter-Strike', playtime_forever: 0, rtime_last_played: 0 },
  ] } }), async () => {
    const r = await handle(req('/steam/owned'), env);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('Access-Control-Allow-Origin'), OK);
    const text = await r.text();
    assert.ok(!text.includes(KEY) && !text.includes(SID), 'vazou key/steamId');
    const b = JSON.parse(text);
    assert.equal(b.count, 2);
    assert.ok(!Number.isNaN(Date.parse(b.fetchedAt)));
    assert.deepEqual(b.games[0], { appid: 570, name: 'Dota 2', playtimeMinutes: 123, lastPlayedAt: '2023-11-14T22:13:20.000Z', coverUrl: 'https://cdn.cloudflare.steamstatic.com/steam/apps/570/library_600x900_2x.jpg' });
    assert.equal(b.games[1].lastPlayedAt, null);
    assert.deepEqual(Object.keys(b).sort(), ['count', 'fetchedAt', 'games']);
  });
  assert.ok(calls[0].includes('GetOwnedGames/v1') && calls[0].includes('include_appinfo=1') && calls[0].includes('include_played_free_games=1'));
});
test('worker: /steam/owned com 0 jogos públicos → 200 vazio; perfil privado ({response:{}}) → 409', async () => {
  await withFetch(() => jsonRes({ response: { game_count: 0 } }), async () => {
    const r = await handle(req('/steam/owned'), env);
    assert.equal(r.status, 200);
    assert.deepEqual((await r.json()).games, []);
  });
  await withFetch(() => jsonRes({ response: {} }), async () => {
    const r = await handle(req('/steam/owned'), env);
    assert.equal(r.status, 409);
    assert.deepEqual(await r.json(), { error: 'profile_private' });
  });
});
test('worker: Steam fora do ar/401/JSON inválido → 502 steam_upstream, key nunca vaza', async () => {
  const cases = [
    () => jsonRes({}, 403),
    () => { throw new TypeError(`falha em https://api.steampowered.com/?key=${KEY}`); },
    () => new Response('<html>', { status: 200 }),
  ];
  for (const c of cases) {
    await withFetch(c, async () => {
      const r = await handle(req('/steam/owned'), env);
      assert.equal(r.status, 502);
      const text = await r.text();
      assert.equal(text, '{"error":"steam_upstream"}');
      assert.ok(!text.includes(KEY));
    });
  }
});
test('worker: sem secrets → 500 misconfigured', async () => {
  const r = await handle(req('/steam/owned'), { ALLOWED_ORIGINS: OK });
  assert.equal(r.status, 500);
  assert.deepEqual(await r.json(), { error: 'misconfigured' });
});
test('worker: /steam/search → 200 com até 10 itens no formato do contrato', async () => {
  const items = Array.from({ length: 12 }, (_, i) => ({ type: 'app', id: 292030 + i, name: `Jogo ${i}`, tiny_image: 'x' }));
  const calls = await withFetch(() => jsonRes({ total: 12, items }), async () => {
    const r = await handle(req('/steam/search?term=' + encodeURIComponent('The Witcher 3')), env);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('Access-Control-Allow-Origin'), OK);
    const b = await r.json();
    assert.equal(b.items.length, 10);
    assert.deepEqual(b.items[0], { appid: 292030, name: 'Jogo 0', coverUrl: 'https://cdn.cloudflare.steamstatic.com/steam/apps/292030/library_600x900_2x.jpg' });
  });
  assert.ok(calls[0].startsWith('https://store.steampowered.com/api/storesearch/?'));
  assert.ok(calls[0].includes('term=The+Witcher+3') && calls[0].includes('l=english') && calls[0].includes('cc=US'));
  assert.ok(!calls[0].includes(KEY), 'search não usa a key');
});
test('worker: /steam/search termo vazio ou >100 → 400 bad_request; upstream ruim → 502', async () => {
  const calls = await withFetch(() => jsonRes({}, 500), async () => {
    for (const p of ['/steam/search', '/steam/search?term=', '/steam/search?term=%20%20', '/steam/search?term=' + 'a'.repeat(101)]) {
      const r = await handle(req(p), env);
      assert.equal(r.status, 400, p);
      assert.deepEqual(await r.json(), { error: 'bad_request' });
    }
    assert.equal((await handle(req('/steam/search?term=' + 'a'.repeat(100)), env)).status, 502);
  });
  assert.equal(calls.length, 2, 'inválidos não chamam a Steam; o termo válido tenta de novo com iniciais maiúsculas');
  assert.ok(calls[1].includes('term=A'.padEnd(6 + 99, 'a')), 'segunda tentativa com a inicial maiúscula');
});
test('worker: rota desconhecida e método não-GET → 404 not_found (com CORS)', async () => {
  for (const r of [await handle(req('/outra'), env), await handle(req('/steam/owned', OK, 'POST'), env)]) {
    assert.equal(r.status, 404);
    assert.deepEqual(await r.json(), { error: 'not_found' });
    assert.equal(r.headers.get('Access-Control-Allow-Origin'), OK);
  }
});

const reqH = (path, hdrs) => /** @type {any} */ ({
  method: 'GET', url: W + path,
  headers: { get: (/** @type {string} */ n) => (n.toLowerCase() === 'origin' ? OK : hdrs[n] ?? hdrs[n.toLowerCase()] ?? null) },
});
test('worker: credenciais do usuário (X-Steam-Key/Id) substituem os secrets, sem cache e sem vazar', async () => {
  const UKEY = 'ABCDEF0123456789ABCDEF0123456789';
  const USID = '76561198000000001';
  const calls = await withFetch(() => jsonRes({ response: { game_count: 0, games: [] } }), async () => {
    const r = await handle(reqH('/steam/owned', { 'X-Steam-Key': UKEY, 'X-Steam-Id': USID }), { ALLOWED_ORIGINS: OK });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('Cache-Control'), 'no-store');
    const text = await r.text();
    assert.ok(!text.includes(UKEY) && !text.includes(USID), 'vazou credencial do usuário');
  });
  assert.ok(calls[0].includes('key=' + UKEY) && calls[0].includes('steamid=' + USID));
  assert.ok(!calls[0].includes(KEY));
});
test('worker: credenciais do usuário malformadas ou incompletas → 400 bad_request, sem chamar a Steam', async () => {
  const calls = await withFetch(() => jsonRes({}), async () => {
    for (const h of [{ 'X-Steam-Key': 'curta', 'X-Steam-Id': SID }, { 'X-Steam-Key': KEY }, { 'X-Steam-Id': SID }]) {
      const r = await handle(reqH('/steam/owned', h), env);
      assert.equal(r.status, 400);
      assert.deepEqual(await r.json(), { error: 'bad_request' });
    }
  });
  assert.equal(calls.length, 0);
});
test('worker: preflight permite os cabeçalhos X-Steam-Key e X-Steam-Id', async () => {
  const r = await handle(req('/steam/owned', OK, 'OPTIONS'), env);
  const h = r.headers.get('Access-Control-Allow-Headers') || '';
  assert.ok(h.includes('X-Steam-Key') && h.includes('X-Steam-Id'));
});

test('worker: /sgdb/search sem o secret → 200 configured:false e nenhuma chamada externa', async () => {
  const calls = await withFetch(() => jsonRes({}), async () => {
    const r = await handle(req('/sgdb/search?term=Hades'), env);
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { items: [], configured: false });
    assert.equal((await handle(req('/sgdb/search?term='), env)).status, 400);
  });
  assert.equal(calls.length, 0);
});
test('worker: /sgdb/search com o secret → até 5 jogos com a capa https mais votada; chave só no cabeçalho', async () => {
  const KEY2 = 'SGDBSECRET';
  const seen = [];
  const calls = await withFetch((u) => {
    if (u.includes('/search/autocomplete/')) return jsonRes({ success: true, data: [1, 2, 3, 4].map((id) => ({ id, name: `Jogo ${id}` })) });
    const id = Number(u.match(/\/grids\/game\/(\d+)/)[1]);
    if (id === 2) return jsonRes({ data: [] });
    return jsonRes({ data: id === 3
      ? [{ url: 'https://cdn2.steamgriddb.com/grid/3a.png', upvotes: 1, downvotes: 0 }, { url: 'https://cdn2.steamgriddb.com/grid/3b.png', upvotes: 9, downvotes: 1 }]
      : [{ url: `https://cdn2.steamgriddb.com/grid/${id}.png` }] });
  }, async () => {
    const r = await handle(req('/sgdb/search?term=' + encodeURIComponent('Jogo X')), { ...env, STEAMGRIDDB_KEY: KEY2 });
    assert.equal(r.status, 200);
    const b = await r.json();
    assert.equal(b.configured, true);
    assert.deepEqual(b.items.map((i) => i.sgdbId), [1, 3, 4]);
    assert.equal(b.items[0].coverUrl, 'https://cdn2.steamgriddb.com/grid/1.png');
    assert.equal(b.items[1].coverUrl, 'https://cdn2.steamgriddb.com/grid/3b.png', 'a mais votada vence');
    seen.push(JSON.stringify(b));
  });
  assert.equal(calls.length, 5, '1 busca + 4 grids');
  assert.ok(calls.every((u) => !u.includes(KEY2)) && !seen[0].includes(KEY2));
});

test('worker: /sgdb/search aceita a chave do usuário no cabeçalho X-Sgdb-Key (sem secret), valida o formato e não faz cache público', async () => {
  const MINE = 'abcdef0123456789abcdef0123456789';
  const r0 = (/** @type {string|null} */ k) => /** @type {any} */ ({ method: 'GET', url: W + '/sgdb/search?term=Hades', headers: { get: (/** @type {string} */ n) => n.toLowerCase() === 'origin' ? OK : n.toLowerCase() === 'x-sgdb-key' ? k : null } });
  /** @type {string[]} */ const auth = [];
  const calls = await withFetch(() => jsonRes({ data: [] }), async () => {
    const real = globalThis.fetch;
    globalThis.fetch = /** @type {any} */ ((/** @type {string} */ u, /** @type {any} */ o) => { auth.push(o?.headers?.Authorization); return real(u, o); });
    try {
      const r = await handle(r0(MINE), env);
      assert.equal(r.status, 200);
      assert.equal(r.headers.get('Cache-Control'), 'no-store');
      assert.equal((await r.json()).configured, true);
      assert.equal((await handle(r0('curto'), env)).status, 400);
      assert.equal((await (await handle(r0(null), env)).json()).configured, false, 'sem cabeçalho e sem secret');
    } finally { globalThis.fetch = real; }
  });
  assert.ok(auth.every((a) => a === 'Bearer ' + MINE), 'a chave do usuário vai ao SteamGridDB');
  assert.ok(calls.every((u) => !u.includes(MINE)));
});

test('worker: /steam/details → gêneros, desenvolvedora e ano; página inexistente → found:false; appid inválido → 400', async () => {
  const calls = await withFetch((u) => u.includes('appids=620')
    ? jsonRes({ 620: { success: true, data: { genres: [{ description: 'Ação' }, { description: 'Aventura' }], developers: ['Valve'], release_date: { date: '19 de abr. de 2011' } } } })
    : jsonRes({ 999: { success: false } }), async () => {
    const b = await (await handle(req('/steam/details?appid=620&lang=pt'), env)).json();
    assert.deepEqual(b, { appid: 620, found: true, genres: ['Ação', 'Aventura'], developer: 'Valve', year: 2011 });
    assert.deepEqual(await (await handle(req('/steam/details?appid=999'), env)).json(), { appid: 999, found: false });
    assert.equal((await handle(req('/steam/details?appid=abc'), env)).status, 400);
  });
  assert.ok(calls[0].includes('l=brazilian') && calls[1].includes('l=english'));
});
test('worker: /steam/achievements conta feitas/total com as credenciais do cabeçalho; sem stats → 0/0; 403 → profile_private', async () => {
  const hdr = { 'x-steam-key': 'abcdef0123456789abcdef0123456789', 'x-steam-id': '76561198000000000' };
  const r0 = (/** @type {string} */ p) => /** @type {any} */ ({ method: 'GET', url: W + p, headers: { get: (/** @type {string} */ n) => n.toLowerCase() === 'origin' ? OK : /** @type {any} */ (hdr)[n.toLowerCase()] ?? null } });
  await withFetch((u) => u.includes('appid=1') ? jsonRes({ playerstats: { achievements: [{ achieved: 1 }, { achieved: 0 }, { achieved: 1 }] } })
    : u.includes('appid=2') ? jsonRes({ playerstats: { error: 'no stats' } }, 400) : jsonRes({}, 403), async () => {
    assert.deepEqual(await (await handle(r0('/steam/achievements?appid=1'), env)).json(), { appid: 1, done: 2, total: 3 });
    assert.deepEqual(await (await handle(r0('/steam/achievements?appid=2'), env)).json(), { appid: 2, done: 0, total: 0 });
    const r = await handle(r0('/steam/achievements?appid=3'), env);
    assert.equal(r.status, 409);
    assert.deepEqual(await r.json(), { error: 'profile_private' });
  });
});
test('worker: /steam/search tenta de novo com iniciais maiúsculas quando a Steam recusa o termo (ex.: "observer" → "Observer")', async () => {
  const calls = await withFetch((u) => u.includes('term=Observer') ? jsonRes({ items: [{ id: 1386900, name: 'Observer: System Redux' }] }) : jsonRes({}, 403), async () => {
    const r = await handle(req('/steam/search?term=observer'), env);
    assert.equal(r.status, 200);
    assert.equal((await r.json()).items[0].appid, 1386900);
  });
  assert.equal(calls.length, 2);
});

const postReq = (path, body, origin = OK) => /** @type {any} */ ({
  method: 'POST',
  url: W + path,
  headers: { get: (/** @type {string} */ name) => (name.toLowerCase() === 'origin' ? origin : name.toLowerCase() === 'content-type' ? 'application/json' : null) },
  json: async () => body,
});

test('worker: /gog/auth e /gog/owned trocam código da URL, paginam biblioteca e rotacionam refresh_token', async () => {
  await withFetch((u) => {
    if (u.includes('auth.gog.com/token') && u.includes('grant_type=authorization_code')) {
      return u.includes('code=GOGCODE123') ? jsonRes({ refresh_token: 'GOG_RT_1', user_id: '42' }) : jsonRes({ error: 'invalid_grant' }, 400);
    }
    if (u.includes('auth.gog.com/token') && u.includes('grant_type=refresh_token')) {
      return u.includes('refresh_token=GOG_RT_1') ? jsonRes({ access_token: 'GOG_AT', refresh_token: 'GOG_RT_2' }) : jsonRes({}, 401);
    }
    if (u.includes('getFilteredProducts') && u.includes('page=1')) {
      return jsonRes({ totalPages: 2, products: [{ id: 100, title: 'The Witcher 3', category: 'RPG' }, { id: 999, title: 'Filme', isMovie: true }] });
    }
    if (u.includes('getFilteredProducts') && u.includes('page=2')) {
      return jsonRes({ totalPages: 2, products: [{ id: 200, title: 'Cyberpunk 2077', category: 'Action' }] });
    }
    return jsonRes({}, 404);
  }, async () => {
    const authRes = await handle(postReq('/gog/auth', { code: 'https://embed.gog.com/on_login_success?origin=client&code=GOGCODE123' }), env);
    assert.equal(authRes.status, 200);
    assert.equal(authRes.headers.get('Cache-Control'), 'no-store');
    assert.deepEqual(await authRes.json(), { refreshToken: 'GOG_RT_1', userId: '42' });

    assert.equal((await handle(postReq('/gog/auth', { code: 'https://embed.gog.com/on_login_success?code=BADCODE1' }), env)).status, 401);

    const ownedRes = await handle(postReq('/gog/owned', { refreshToken: 'GOG_RT_1' }), env);
    assert.equal(ownedRes.status, 200);
    const b = await ownedRes.json();
    assert.equal(b.count, 2);
    assert.equal(b.refreshToken, 'GOG_RT_2');
    assert.deepEqual(b.games, [
      { id: '100', title: 'The Witcher 3', genres: ['RPG'] },
      { id: '200', title: 'Cyberpunk 2077', genres: ['Action'] },
    ]);

    const exp = await handle(postReq('/gog/owned', { refreshToken: 'EXPIRED_TOKEN' }), env);
    assert.equal(exp.status, 401);
    assert.deepEqual(await exp.json(), { error: 'auth_expired' });
  });
});

test('worker: /epic/auth e /epic/owned detectam jogos de PC e Android (Epic Mobile) e filtram DLC/Unreal', async () => {
  const CODE = 'abcdef0123456789abcdef0123456789';
  const LONG_JWT = 'eg1~' + 'a'.repeat(4500);
  await withFetch((u) => {
    if (u.includes('/account/api/oauth/token')) {
      return jsonRes({ access_token: LONG_JWT, refresh_token: LONG_JWT, displayName: 'Daniel' });
    }
    if (u.includes('/assets/Windows')) {
      return jsonRes([
        { namespace: 'ns_both', catalogItemId: 'cid_both', appName: 'BloonsTD6' },
        { namespace: 'ns_pc', catalogItemId: 'cid_pc', appName: 'AlanWake2' },
        { namespace: 'ue', catalogItemId: 'cid_ue', appName: 'UE_Asset' },
      ]);
    }
    if (u.includes('/assets/Android')) {
      return jsonRes([
        { namespace: 'ns_both', catalogItemId: 'cid_both', appName: 'BloonsTD6' },
        { namespace: 'ns_mob', catalogItemId: 'cid_mob', appName: 'KOTOR_Android' },
      ]);
    }
    if (u.includes('/library/api/public/items')) {
      return jsonRes({
        records: [
          {
            namespace: 'ns_both', catalogItemId: 'cid_both', appName: 'BloonsTD6',
            metadata: { title: 'Bloons TD 6', developer: 'Ninja Kiwi', effectiveDate: '2022-07-01T00:00:00Z', keyImages: [{ type: 'DieselGameBoxTall', url: 'https://cdn.epic.test/btd6.jpg' }] },
          },
          { namespace: 'ns_pc', catalogItemId: 'cid_pc', appName: 'AlanWake2' },
          { namespace: 'ns_dlc', catalogItemId: 'cid_dlc', appName: 'AW2_DLC', metadata: { title: 'AW2 Expansion', mainGameItem: { id: 'cid_pc' } } },
        ],
        responseMetadata: {},
      });
    }
    if (u.includes('/catalog/api/shared/namespace/ns_pc/bulk/items')) {
      return jsonRes({ cid_pc: { id: 'cid_pc', title: 'Alan Wake 2', developer: 'Remedy', releaseInfo: [{ releaseDate: '2023-10-27', platform: ['Windows'] }] } });
    }
    if (u.includes('/catalog/api/shared/namespace/ns_mob/bulk/items')) {
      return jsonRes({ cid_mob: { id: 'cid_mob', title: 'STAR WARS: KOTOR', developer: 'Aspyr', releaseInfo: [{ platform: ['Android'] }] } });
    }
    return jsonRes({}, 404);
  }, async () => {
    const auth = await handle(postReq('/epic/auth', { code: `{"redirectUrl":"https://epic","authorizationCode":"${CODE}"}` }), env);
    assert.equal(auth.status, 200);
    assert.deepEqual(await auth.json(), { refreshToken: LONG_JWT, displayName: 'Daniel' });

    const owned = await handle(postReq('/epic/owned', { refreshToken: LONG_JWT }), env);
    assert.equal(owned.status, 200);
    const b = await owned.json();
    assert.equal(b.refreshToken, LONG_JWT);
    const byId = Object.fromEntries(b.games.map((/** @type {any} */ g) => [g.id, g]));
    assert.equal(b.count, 3, 'DLC e Unreal Engine filtrados');
    assert.deepEqual(byId.BloonsTD6.platforms, ['android', 'pc']);
    assert.equal(byId.BloonsTD6.coverUrl, 'https://cdn.epic.test/btd6.jpg');
    assert.deepEqual(byId.AlanWake2.platforms, ['pc']);
    assert.equal(byId.AlanWake2.year, 2023);
    assert.deepEqual(byId.KOTOR_Android.platforms, ['android']);

    const cat = await handle(postReq('/epic/catalog', {
      catalogToken: LONG_JWT,
      batches: [{ namespace: 'ns_pc', items: [{ catalogItemId: 'cid_pc', appName: 'AlanWake2', platforms: ['pc'] }] }],
    }), env);
    assert.equal(cat.status, 200);
    assert.equal((await cat.json()).games[0].id, 'AlanWake2');
  });
});

test('worker: /amazon/auth e /amazon/owned registram LWA e paginam GetEntitlements', async () => {
  const SERIAL = '0123456789ABCDEF0123456789ABCDEF';
  const CID = '3031323334353637383941424344454630313233343536373839414243444546234132554d56484f58375550345637';
  const VERIFIER = 'a'.repeat(43);
  let entCalls = 0;
  await withFetch((u) => {
    if (u.includes('/auth/register')) {
      return jsonRes({ response: { success: { tokens: { bearer: { refresh_token: 'Atnr|AMZ_RT_123' } }, extensions: { device_info: { device_serial_number: SERIAL } } } } });
    }
    if (u.includes('/auth/token')) {
      return jsonRes({ access_token: 'Atna|AMZ_AT_123', expires_in: 3600 });
    }
    if (u.includes('/api/distribution/entitlements')) {
      entCalls++;
      return entCalls === 1
        ? jsonRes({ nextToken: 'P2', entitlements: [{ product: { id: 'amzn-1', title: 'Control', productDetail: { details: { developer: 'Remedy', releaseDate: '2019-08-27', genres: ['Action'] } } } }] })
        : jsonRes({ entitlements: [{ product: { id: 'amzn-2', title: 'Celeste', productDetail: { details: { developer: 'Maddy Makes Games', releaseDate: '2018-01-25' } } } }, { product: { id: 'amzn-1', title: 'Control' } }] });
    }
    return jsonRes({}, 404);
  }, async () => {
    const auth = await handle(postReq('/amazon/auth', {
      code: 'https://www.amazon.com/?openid.assoc_handle=amzn_sonic_games_launcher&openid.oa2.authorization_code=AN_AMZ_CODE_999',
      clientId: CID,
      codeVerifier: VERIFIER,
      serial: SERIAL,
    }), env);
    assert.equal(auth.status, 200);
    assert.deepEqual(await auth.json(), { refreshToken: 'Atnr|AMZ_RT_123', serial: SERIAL });

    const owned = await handle(postReq('/amazon/owned', { refreshToken: 'Atnr|AMZ_RT_123', serial: SERIAL }), env);
    assert.equal(owned.status, 200);
    const b = await owned.json();
    assert.equal(b.count, 2, 'deduplicado entre páginas');
    assert.deepEqual(b.games[0], { id: 'amzn-1', title: 'Control', developer: 'Remedy', year: 2019, genres: ['Action'] });
    assert.equal(b.games[1].year, 2018);
  });
});

test('worker: /sgdb/search aceita appid Steam, inclui 660x930 e faz fallback sem filtro de dimensão para retrato custom', async () => {
  const calls = await withFetch((u) => {
    if (u.includes('/grids/steam/12345')) {
      assert.ok(u.includes('660x930'));
      return jsonRes({ data: [{ url: 'https://cdn2.steamgriddb.com/grid/steam_direct.png', upvotes: 5 }] });
    }
    if (u.includes('/search/autocomplete/')) return jsonRes({ data: [{ id: 77, name: 'Indie Quest' }] });
    if (u.includes('/grids/game/77?dimensions=')) return jsonRes({ data: [] });
    if (u.includes('/grids/game/77?types=static')) {
      return jsonRes({ data: [
        { url: 'https://cdn2.steamgriddb.com/grid/wide.png', width: 920, height: 430, upvotes: 99 },
        { url: 'https://cdn2.steamgriddb.com/grid/custom_portrait.png', width: 800, height: 1200, upvotes: 2 },
      ] });
    }
    return jsonRes({ data: [] });
  }, async () => {
    const r1 = await handle(req('/sgdb/search?term=DirectGame&appid=12345'), { ...env, STEAMGRIDDB_KEY: 'SGDBSECRET' });
    assert.equal(r1.status, 200);
    const b1 = await r1.json();
    assert.equal(b1.items[0].coverUrl, 'https://cdn2.steamgriddb.com/grid/steam_direct.png');

    const r2 = await handle(req('/sgdb/search?term=Indie%20Quest'), { ...env, STEAMGRIDDB_KEY: 'SGDBSECRET' });
    assert.equal(r2.status, 200);
    const b2 = await r2.json();
    assert.deepEqual(b2.items, [{ sgdbId: 77, name: 'Indie Quest', coverUrl: 'https://cdn2.steamgriddb.com/grid/custom_portrait.png' }]);
  });
  assert.ok(calls.some((u) => u.includes('/grids/steam/12345')));
});
