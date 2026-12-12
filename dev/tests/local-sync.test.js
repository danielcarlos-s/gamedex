// Testes do sincronizador local (PC e Android via ADB). Roda apenas em Node (`dev/test-node.mjs`).
import { test, assert } from '../test-lib.js';
import {
  humanizePackageName,
  parseAdbPackages,
  parseHeroicCaches,
  parseEpicManifests,
  parseEaInstallerXml,
} from '../../tools/sync-local.mjs';

test('local-sync: parseAdbPackages separa Google Play, Epic Mobile e APK, ignorando apps comuns e a própria loja da Epic', () => {
  const pm = [
    'package:com.epicgames.portal  installer=null',
    'package:com.ninjakiwi.bloonstd6  installer=com.epicgames.portal',
    'package:com.chucklefish.stardewvalley  installer=com.android.vending',
    'package:com.whatsapp  installer=com.android.vending',
    'package:org.citra.emu  installer=null',
  ].join('\n');

  const dumpsys = [
    'Packages:',
    '  Package [com.epicgames.portal] (123):',
    '    category=-1',
    '  Package [com.ninjakiwi.bloonstd6] (124):',
    '    category=-1',
    '    nonLocalizedLabel="Bloons TD 6"',
    '  Package [com.chucklefish.stardewvalley] (125):',
    '    category=0',
    '    pkgFlags=[ HAS_CODE ALLOW_CLEAR_USER_DATA ]',
    '  Package [com.whatsapp] (126):',
    '    category=4',
    '    nonLocalizedLabel="WhatsApp"',
    '  Package [org.citra.emu] (127):',
    '    category=-1',
    '    flags=[ HAS_CODE IS_GAME ]',
  ].join('\n');

  const found = parseAdbPackages(pm, dumpsys);
  assert.deepEqual(found.map((g) => [g.pkg, g.store, g.title]), [
    ['com.ninjakiwi.bloonstd6', 'Epic Mobile', 'Bloons TD 6'],
    ['com.chucklefish.stardewvalley', 'Google Play', 'Stardewvalley'],
    ['org.citra.emu', 'Android', 'Citra'],
  ]);
  assert.equal(humanizePackageName('com.Playdigious.DeadCells'), 'Dead Cells');
});

test('local-sync: parseHeroicCaches, parseEpicManifests e parseEaInstallerXml extraem jogos e pulam DLCs', () => {
  const heroic = parseHeroicCaches({
    legendary: {
      library: [
        { app_name: 'Hades', title: 'Hades', developer: 'Supergiant', is_dlc: false },
        { app_name: 'HadesOST', title: 'Hades Soundtrack', is_dlc: true },
        { app_name: 'MobGame', title: 'Mobile Quest', is_dlc: false, install: { platform: 'Android' } },
      ],
    },
    gog: {
      games: [
        { app_name: '123', title: 'Disco Elysium', install: { is_dlc: false } },
        { app_name: '0', title: 'Galaxy Common Redistributables', install: {} },
      ],
    },
    nile: {
      library: [{ product: { id: 'amz-9', title: 'DeathLoop', productDetail: { details: { developer: 'Arkane' } } } }],
    },
  });
  assert.deepEqual(heroic.map((g) => [g.title, g.store]), [
    ['Hades', 'epic'],
    ['Mobile Quest', 'Epic Mobile'],
    ['Disco Elysium', 'gog'],
    ['DeathLoop', 'amazon'],
  ]);

  const epicItems = parseEpicManifests([
    { DisplayName: 'Alan Wake 2', AppName: 'AW2', MainGameAppName: 'AW2' },
    { DisplayName: 'Alan Wake 2 Night Springs', AppName: 'AW2_DLC1', MainGameAppName: 'AW2' },
  ]);
  assert.deepEqual(epicItems, [{ title: 'Alan Wake 2', store: 'epic', storeGameId: 'AW2' }]);

  const ea = parseEaInstallerXml('<DiPManifest><contentIDs><contentID>Origin.OFR.50.0002</contentID></contentIDs><gameTitles><gameTitle locale="en_US">Mass Effect&amp;apos;s Legendary</gameTitle></gameTitles></DiPManifest>');
  assert.deepEqual(ea, { title: "Mass Effect's Legendary", store: 'ea', storeGameId: 'Origin.OFR.50.0002' });
});
