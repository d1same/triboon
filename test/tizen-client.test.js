'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const urlHelper = require('../clients/tizen/server-url.js');

function pngSize(rel) {
  const buf = fs.readFileSync(path.join(root, rel));
  assert.strictEqual(buf.slice(1, 4).toString('ascii'), 'PNG', `${rel} should be a valid PNG`);
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

test('Samsung Tizen: server URL normalization and validation reject unsafe schemes and build tizen launch URL', () => {
  assert.strictEqual(urlHelper.normalizeServerUrl('http://192.168.1.50:7777/'), 'http://192.168.1.50:7777');
  assert.strictEqual(urlHelper.normalizeServerUrl('192.168.1.50:7777'), 'http://192.168.1.50:7777');
  assert.strictEqual(urlHelper.normalizeServerUrl('192.168.1.50'), 'http://192.168.1.50:7777');
  assert.strictEqual(urlHelper.normalizeServerUrl('media.local'), 'http://media.local:7777');
  assert.strictEqual(urlHelper.normalizeServerUrl('media.local:7777'), 'http://media.local:7777');
  assert.strictEqual(urlHelper.normalizeServerUrl('nas:7777'), 'http://nas:7777');
  assert.strictEqual(urlHelper.normalizeServerUrl('https://tv.example.com/foo'), 'https://tv.example.com');
  assert.strictEqual(urlHelper.normalizeServerUrl('javascript:alert(1)'), '');
  assert.strictEqual(urlHelper.normalizeServerUrl('file:///etc/passwd'), '');
  assert.strictEqual(urlHelper.normalizeServerUrl('http://user:pass@192.168.1.50:7777'), '');
  assert.strictEqual(urlHelper.buildServerLaunchUrl('https://tv.example.com'), 'https://tv.example.com/?triboon_client=tizen');
  assert.strictEqual(urlHelper.isValidTriboonServerPayload({ app: 'triboon', version: '3.6.1' }), true);
  assert.strictEqual(urlHelper.isValidTriboonServerPayload({ version: '3.6.1' }), true);
  assert.strictEqual(urlHelper.isValidTriboonServerPayload({}), false);
});

test('Samsung Tizen: config.xml aligns with package.json and artwork matches Tizen TV requirements', () => {
  const pkg = JSON.parse(read('package.json'));
  const cfg = read('clients/tizen/config.xml');
  assert.match(cfg, new RegExp(`version="${pkg.version.replace(/\./g, '\\.')}"`));
  assert.match(cfg, /<tizen:profile name="tv-samsung"\/>/);
  assert.match(cfg, /http:\/\/tizen\.org\/privilege\/internet/);
  assert.match(cfg, /http:\/\/tizen\.org\/privilege\/tv\.inputdevice/);
  assert.match(cfg, /<access origin="\*" subdomains="true"\/>/);
  assert.deepStrictEqual(pngSize('clients/tizen/icon-512.png'), { width: 512, height: 512 });
  assert.deepStrictEqual(pngSize('clients/tizen/splash-1920x1080.png'), { width: 1920, height: 1080 });
});

test('Samsung Tizen: connect shell and web/index.html wire Return (10009), remote keys, DTS cap, and store update copy', () => {
  const connectJs = read('clients/tizen/connect.js');
  const indexHtml = read('clients/tizen/index.html');
  const webHtml = read('web/index.html');
  assert.match(connectJs, /10009/);
  assert.match(connectJs, /getCurrentApplication\(\)\.exit\(\)/);
  assert.match(connectJs, /tvinputdevice/);
  assert.match(indexHtml, /Triboon for Samsung TV/);
  assert.match(webHtml, /function initTizenShell\(\)/);
  assert.match(webHtml, /triboon_client'\) === 'tizen'/);
  assert.match(webHtml, /code === 10009/);
  assert.match(webHtml, /dts:\s*\(iosSafari \|\| webosTv \|\| tizenTv\)/);
  assert.match(webHtml, /Triboon for Samsung TV updates through Samsung Apps\./);
  // Regression: Back/Escape in player must NOT wake OSD before hidePlayerOsdForBack() runs,
  // otherwise Back is trapped forever instead of calling closePlayer().
  assert.match(webHtml, /if \(!\$\('pGuide'\)\.classList\.contains\('open'\) && k !== 'Escape' && k !== 'Backspace'\) showOsd\(\);/);
  assert.match(webHtml, /if \(hidePlayerOsdForBack\(\)\) return;/);
  // Smart TV GPU perf: disable backdrop-filter blurs, transitions, and ambient canvas recalc on Tizen/webOS
  assert.match(webHtml, /body\.tizenApp #trackMenu[\s\S]*backdrop-filter:none!important/);
  assert.match(webHtml, /function applyAmbientArt\(url\) \{\s*if \(window\.__triboonTizen \|\| window\.__triboonWebOS\) return;/);
  // Regression: Player Guide D-pad resolves focus via closest()/visual .focus fallback and never traps on IME
  assert.match(webHtml, /rawActive\.closest\('\.pgBackTop\[data-pg\], #pgMultiBtn, \.pgCat\[data-pg\], \.pgRow\[data-pg\]'\)/);
  assert.match(webHtml, /if \(\(window\.__triboonTizen \|\| window\.__triboonWebOS\) && liveToolbarButtons\(\)\.length\) \{\s*return focusLiveToolbar\(\);/);
  // Regression (85" Samsung Neo QLED hardware QA):
  // 1) Never use document-wide :has(... .focus) CSS selectors — they invalidate all 4k DOM nodes on every D-pad key.
  assert.doesNotMatch(webHtml, /body\[data-theme="graphite"\]\.tv[^\n]*:has\([^)]*\.focus\)/);
  assert.match(webHtml, /body\[data-theme="graphite"\]\.tv #home\.tvWideFocus #hero/);
  assert.match(webHtml, /body\[data-theme="graphite"\]\.tv #bdInfo\.tvWideFocus/);
  // 2) Live TV ontimeupdate/clearReadyFrame must run guide focus restore at most once per tune and never while in pgCatDpadMode.
  assert.match(webHtml, /if \(!pReady\._liveReadyCleared\) \{[\s\S]*pReady\._liveReadyCleared = true;[\s\S]*if \(!S\.pgCatDpadMode\) schedulePlayerGuideFocusRestore/);
  assert.match(webHtml, /playingRef\.item\.type === 'live' && !playingRef\._liveReadyCleared && v\.readyState >= 2/);
  // 3) Clear stale .pgCat.focus and guard restore/Back when in category mode.
  assert.match(webHtml, /document\.querySelectorAll\('#pGuide \.pgRow\.focus, #pGuide \.pgBackTop\.focus, #pGuide \.pgCat\.focus, #pgMultiBtn\.focus'\)/);
  assert.match(webHtml, /if \(!\$\('pGuide'\)\.classList\.contains\('open'\) \|\| S\.pgCatDpadMode\) return false;/);
  assert.match(webHtml, /function playerGuideBackToCategory\(\) \{\s*if \(S\.pgCatDpadMode\) return false;/);
  // 4) Snap horizontal row scroll on ARMv7 Smart TVs, pause hidden animations, and restore Live TV cat focus synchronously.
  assert.match(webHtml, /function rowSlideOk\(\) \{[\s\S]{0,160}if \(window\.__triboonTizen \|\| window\.__triboonWebOS\) return false;/);
  assert.match(webHtml, /#appLoader\.hide,#appLoader\.hide::before,#appLoader\.hide \*\{animation:none!important\}/);
  assert.match(webHtml, /function applyLiveCatRender\(\) \{[\s\S]*renderLiveTvBody\(\);[\s\S]*if \(S\.view === 'livetv' && S\.liveCatDpadMode && Number\.isFinite\(i\)\) focusLiveCategory\(i\);/);
  // 5) Smart TVs (1920x1080 dpr=1) scale viewport to Android TV's exact 1440px 10-foot canvas
  //    using innerWidth (never Math.max with screen.width, which double-zooms 4K Samsung TVs),
  //    and web/index.html avoids CSS inset: shorthand (unsupported on Tizen 6.5 / Chrome 85).
  assert.match(webHtml, /function applySmartTvViewportScale\(\)[\s\S]*width=1440, initial-scale=\$\{scale\}/);
  assert.doesNotMatch(webHtml, /function applySmartTvViewportScale\(\)[\s\S]{0,220}Math\.max\(window\.innerWidth/);
  assert.doesNotMatch(webHtml, /(?:^|[\s;{"'`])inset(?:-block|-inline)?(?:-(?:start|end))?\s*:/im,
    'web/index.html must use top/right/bottom/left longhands instead of CSS inset: for Samsung Tizen 6.5 (Chrome 85)');
  // 6) Cross-platform TV & page-navigation performance guards (Android TV, Shield, Fire TV, Tizen, webOS, Web)
  assert.match(webHtml, /body\.tv #colorBase,body\.tv #colorGlow\{contain:strict;mix-blend-mode:normal\}/);
  assert.match(webHtml, /function setRootVarIfChanged\(name, val\)/);
  assert.match(webHtml, /const layers = \[\$\('colorBase'\), \$\('colorGlow'\)\]\.filter\(Boolean\);/);
  assert.match(connectJs, /function probeReachableFallback\(origin\)/);
  assert.match(connectJs, /let fallbackStarted = false;/);
  assert.match(connectJs, /verifyTriboonAsset/);
  assert.match(read('clients/tizen/config.xml'), /context-menu="disable"/);
});

test('Samsung Tizen: store listing guide and pinned GitHub Actions workflow exist', () => {
  assert.ok(fs.existsSync(path.join(root, 'clients/tizen/TIZEN_STORE_LISTING.md')));
  const wf = read('.github/workflows/tizen.yml');
  assert.match(wf, /Triboon-Samsung-Tizen-v\$\{ver\}\.wgt/);
  const usesRefs = [...wf.matchAll(/^\s*-\s+uses:\s+([^\s#]+)/gm)].map((m) => m[1]);
  assert.ok(usesRefs.length > 0);
  for (const ref of usesRefs) {
    assert.ok(/@[0-9a-f]{40}$/.test(ref), `tizen.yml action pinned by full SHA: ${ref}`);
  }
});

test('Samsung Tizen Round 2: cancelable auto-connect splash and Triboon brand ink theme', () => {
  const html = read('clients/tizen/index.html');
  const js = read('clients/tizen/connect.js');
  assert.match(html, /--bg:\s*#0B0812/);
  assert.match(html, /id="cancelBtn"/);
  assert.match(js, /function cancelConnect\(\)/);
  assert.match(js, /if \(cancelConnect\(\)\) return;/);
  // NEW-P0-5 / Native #14 / Native #23: ES2017 catch(_e) syntax, PNG fallback logo, and unconditional bfcache reset
  assert.doesNotMatch(js, /\bcatch\s*\{/, 'Tizen connect.js must not use ES2019 optional catch binding (crashes Chromium 56/69 TVs)');
  assert.doesNotMatch(read('clients/tizen/server-url.js'), /\bcatch\s*\{/, 'Tizen server-url.js must not use ES2019 optional catch binding');
  assert.match(js, /\/T-Logo\.png\?t=/, 'Tizen CORS fallback must probe /T-Logo.png (present on server), not missing /T-Logo.svg');
  assert.match(js, /if \(e && e\.persisted\)\s*\{[\s\S]{0,160}cancelConnect\(\);[\s\S]{0,60}setBusy\(false\);/);
});
