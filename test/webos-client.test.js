'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const webosUrl = require('../clients/webos/server-url.js');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

function pngSize(rel) {
  const buf = fs.readFileSync(path.join(root, rel));
  assert.strictEqual(buf.slice(1, 4).toString('ascii'), 'PNG', `${rel} should be a valid PNG`);
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

test('LG webOS client: appinfo.json matches package.json version and enforces TV Back/splash compliance', () => {
  const pkg = JSON.parse(read('package.json'));
  const info = JSON.parse(read('clients/webos/appinfo.json'));
  assert.strictEqual(info.id, 'app.triboon.webos');
  assert.strictEqual(info.version, pkg.version, 'webOS appinfo.json version matches package.json');
  assert.strictEqual(info.type, 'web');
  assert.strictEqual(info.main, 'index.html');
  assert.strictEqual(info.resolution, '1920x1080');
  assert.strictEqual(info.disableBackHistoryAPI, true, 'LG Back key (461) must route to JS instead of browser history');
  assert.ok(Array.isArray(info.requiredACG), 'LG webOS TV 27+ mandatory requiredACG array must be declared');
  assert.strictEqual(info.bgColor, '#0b0b0f');

  assert.deepStrictEqual(pngSize('clients/webos/icon-80.png'), { width: 80, height: 80 });
  assert.deepStrictEqual(pngSize('clients/webos/icon-130.png'), { width: 130, height: 130 });
  assert.deepStrictEqual(pngSize('clients/webos/store-icon-400.png'), { width: 400, height: 400 });
  assert.strictEqual(info.iconColor.toLowerCase(), '#161020', 'appinfo.json iconColor matches flat icon background & LG Seller Lounge tile color');
  for (const rel of ['clients/webos/icon-80.png', 'clients/webos/icon-130.png', 'clients/webos/store-icon-400.png']) {
    const buf = fs.readFileSync(path.join(root, rel));
    assert.strictEqual(buf[25], 2, `${rel} must be 24-bit opaque RGB (no alpha transparency for LG QA pretest)`);
  }
  assert.deepStrictEqual(pngSize('clients/webos/splash-1920x1080.png'), { width: 1920, height: 1080 });
  assert.ok(fs.existsSync(path.join(root, 'clients/webos/WEBOS_STORE_LISTING.md')));
});

test('LG webOS client: server-url helper validates origins, blocks unsafe schemes, and builds launch URLs', () => {
  assert.strictEqual(webosUrl.normalizeServerUrl('192.168.1.50:7777'), 'http://192.168.1.50:7777');
  assert.strictEqual(webosUrl.normalizeServerUrl('192.168.1.50'), 'http://192.168.1.50:7777');
  assert.strictEqual(webosUrl.normalizeServerUrl('media.local'), 'http://media.local:7777');
  assert.strictEqual(webosUrl.normalizeServerUrl('media.local:7777'), 'http://media.local:7777');
  assert.strictEqual(webosUrl.normalizeServerUrl('nas:7777'), 'http://nas:7777');
  assert.strictEqual(webosUrl.normalizeServerUrl('https://tv.example.com/some/path?x=1'), 'https://tv.example.com');
  assert.strictEqual(webosUrl.normalizeServerUrl('javascript:alert(1)'), '');
  assert.strictEqual(webosUrl.normalizeServerUrl('file:///etc/passwd'), '');
  assert.strictEqual(webosUrl.normalizeServerUrl('http://user:pass@192.168.1.50:7777'), '');
  assert.strictEqual(webosUrl.buildServerLaunchUrl('https://tv.example.com/'), 'https://tv.example.com/?triboon_client=webos');
  assert.strictEqual(webosUrl.isValidTriboonServerPayload({ app: 'triboon', version: '3.5.14' }), true);
  assert.strictEqual(webosUrl.isValidTriboonServerPayload({ name: 'Triboon' }), true);
  assert.strictEqual(webosUrl.isValidTriboonServerPayload({ version: '3.5.14' }), true);
  assert.strictEqual(webosUrl.isValidTriboonServerPayload({ hello: 'world' }), false);
});

test('LG webOS client: web/index.html wires TV mode, LG Back/media keys, DTS cap, and LG Store update copy', () => {
  const html = read('web/index.html');
  assert.match(html, /function initWebOSShell\(\)/);
  assert.match(html, /triboon_client.*webos/);
  assert.match(html, /code === 461/);
  assert.match(html, /window\.webOS\.platformBack/);
  assert.match(html, /dts:\s*\(iosSafari \|\| webosTv(?:\s*\|\|\s*tizenTv)?\) \? false/);
  assert.match(html, /function isWebOSTVShell\(\)/);
  assert.match(html, /Triboon for LG TV updates through the LG Content Store\./);
  const connectJs = read('clients/webos/connect.js');
  assert.match(connectJs, /function probeReachableFallback\(/);
  assert.match(connectJs, /mode:\s*'no-cors'/);
  assert.match(connectJs, /let fallbackStarted = false;/);
  assert.match(connectJs, /verifyTriboonAsset/);
  assert.match(connectJs, /PalmSystem\.platformBack/);
  assert.match(connectJs, /webOSRelaunch/);
  const appInfo = JSON.parse(read('clients/webos/appinfo.json'));
  assert.strictEqual(appInfo.requiredPermissions, undefined, 'unused requiredPermissions should be omitted');
  const serverJs = read('server/index.js');
  assert.match(serverJs, /boot:\s*BOOT_ID,\s*\},\s*String\(ctx\.req\.headers\.origin \|\| ''\) === 'null' \? \{ 'access-control-allow-origin': 'null' \} : undefined\)/);

  const wf = read('.github/workflows/webos.yml');
  assert.match(wf, /ares-package/);
  assert.match(wf, /triboon-webos-manifest\.json/);
  const usesRefs = [...wf.matchAll(/^\s*-\s+uses:\s+([^\s#]+)/gm)].map((m) => m[1]);
  assert.ok(usesRefs.length > 0);
  for (const ref of usesRefs) {
    assert.ok(/@[0-9a-f]{40}$/.test(ref), `webos.yml action pinned by full SHA: ${ref}`);
  }
});

test('LG webOS Round 2: cancelable auto-connect splash and Triboon brand ink theme', () => {
  const html = read('clients/webos/index.html');
  const js = read('clients/webos/connect.js');
  assert.match(html, /--bg:\s*#0B0812/);
  assert.match(html, /id="cancelBtn"/);
  assert.match(js, /function cancelConnect\(\)/);
  assert.match(js, /if \(cancelConnect\(\)\) return;/);
  // NEW-P0-5 / Native #14 / Native #23: ES2017 catch(_e) syntax, PNG fallback logo, and unconditional bfcache reset
  assert.doesNotMatch(js, /\bcatch\s*\{/, 'webOS connect.js must not use ES2019 optional catch binding (crashes older webOS WebKit/Chromium)');
  assert.doesNotMatch(read('clients/webos/server-url.js'), /\bcatch\s*\{/, 'webOS server-url.js must not use ES2019 optional catch binding');
  assert.match(js, /\/T-Logo\.png\?t=/, 'webOS CORS fallback must probe /T-Logo.png (present on server), not missing /T-Logo.svg');
  assert.match(js, /if \(e && e\.persisted\)\s*\{[\s\S]{0,160}cancelConnect\(\);[\s\S]{0,60}setBusy\(false\);/);
});
