'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

function pngSize(rel) {
  const buf = fs.readFileSync(path.join(root, rel));
  assert.strictEqual(buf.slice(1, 4).toString('ascii'), 'PNG', `${rel} should be a valid PNG`);
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

test('Amazon Fire TV build: amazonRelease strips self-update, Google Cast/GMS, and datatransport without altering direct/Play builds', () => {
  const gradle = read('android/app/build.gradle');
  assert.match(gradle, /buildConfigField "boolean", "AMAZON_DISTRIBUTION", "false"/);
  assert.match(gradle, /amazonRelease\s*\{[\s\S]*initWith release[\s\S]*buildConfigField "boolean", "AMAZON_DISTRIBUTION", "true"/);
  assert.match(gradle, /assembleAmazonRelease/);
  assert.match(gradle, /debug\.java\.srcDirs \+= 'src\/gmsCast\/java'/);
  assert.match(gradle, /release\.java\.srcDirs \+= 'src\/gmsCast\/java'/);
  assert.match(gradle, /playRelease\.java\.srcDirs \+= 'src\/gmsCast\/java'/);
  assert.doesNotMatch(gradle, /amazonRelease\.java\.srcDirs \+= 'src\/gmsCast\/java'/);
  assert.match(gradle, /'debugImplementation', 'releaseImplementation', 'playReleaseImplementation'/);
  assert.doesNotMatch(gradle, /^\s*implementation\s+"com\.google\.android\.gms:play-services-cast-framework/m);

  const amazonManifest = read('android/app/src/amazonRelease/AndroidManifest.xml');
  assert.match(amazonManifest, /android\.permission\.REQUEST_INSTALL_PACKAGES[\s\S]*tools:node="remove"/);
  assert.match(amazonManifest, /com\.google\.android\.gms\.cast\.framework\.OPTIONS_PROVIDER_CLASS_NAME[\s\S]*tools:node="remove"/);
  assert.match(amazonManifest, /androidx\.core\.content\.FileProvider[\s\S]*tools:node="remove"/);

  const amazonCastStub = read('android/app/src/amazonRelease/java/app/triboon/tv/CastSender.java');
  assert.doesNotMatch(amazonCastStub, /com\.google\.android\.gms|androidx\.mediarouter|androidx\.appcompat/);
  const gmsCast = read('android/app/src/gmsCast/java/app/triboon/tv/CastSender.java');
  assert.match(gmsCast, /com\.google\.android\.gms\.cast\.framework\.CastContext/);
  assert.ok(fs.existsSync(path.join(root, 'android/app/src/gmsCast/java/app/triboon/tv/CastOptionsProvider.java')));
  assert.ok(!fs.existsSync(path.join(root, 'android/app/src/main/java/app/triboon/tv/CastOptionsProvider.java')));
});

test('Amazon Fire TV shell: exclude GMS Cast, gate Audiobooks by capability, and route updates through Amazon Appstore', () => {
  const java = read('android/app/src/main/java/app/triboon/tv/MainActivity.java');
  assert.doesNotMatch(java, /com\.google\.android\.gms|androidx\.mediarouter|androidx\.appcompat/);
  assert.match(java, /BuildConfig\.AMAZON_DISTRIBUTION \? "amazon" :/);
  assert.match(java, /private static final String AMAZON_APPSTORE_ASIN = "B0GZGF3LSG";/);
  assert.match(java, /private void openAmazonAppstoreListing\(\)/);
  assert.match(java, /amzn:\/\/apps\/android\?asin=" \+ AMAZON_APPSTORE_ASIN/);
  assert.match(java, /https:\/\/www\.amazon\.com\/gp\/mas\/dl\/android\?asin=" \+ AMAZON_APPSTORE_ASIN/);
  assert.doesNotMatch(java, /amzn:\/\/apps\/android\?p=/);
  assert.match(java, /if \(BuildConfig\.AMAZON_DISTRIBUTION\)\s*\{\s*openAmazonAppstoreListing\(\);\s*return;\s*\}/);
  assert.match(java, /if \(BuildConfig\.AMAZON_DISTRIBUTION\)\s*\{\s*return null;\s*\}/);

  const html = read('web/index.html');
  assert.match(html, /function isAmazonStoreAndroidShell\(\)/);
  assert.match(html, /ver\.distribution === 'amazon'/);
  assert.match(html, /Triboon updates automatically through the Amazon Appstore\./);
  assert.match(java, /public String appVersion\(\)[\s\S]{0,450}\\"audiobookPlayback\\":true/);
  assert.match(html, /nav === 'audiobooks'\) btn\.style\.display = \(!hideByPref && audiobooksAvailable\(\)\)/);
  assert.match(html, /function renderMenuMgr\([\s\S]{0,540}if \(nav === 'audiobooks' && !audiobooksAvailable\(\)\) return;/);
  assert.match(html, /v === 'audiobooks' && !audiobooksAvailable\(\)\) return switchView\('home'\)/);
});

test('Audiobooks remain hidden on legacy Fire TV clients and for disabled accounts on every platform', () => {
  const vm = require('node:vm');
  const html = read('web/index.html');
  const source = html.slice(html.indexOf('function isAmazonStoreAndroidShell()'), html.indexOf('function isWebOSTVShell()'));
  const available = (version, allowed) => {
    const TriboonTV = version && { appVersion: () => JSON.stringify(version) };
    return vm.runInNewContext(source + '\naudiobooksAvailable()', {
      window: { TriboonTV }, TriboonTV, isAndroidAppShell: () => !!version, S: { user: { audiobooksAllowed: allowed } },
    });
  };
  for (const cap of [undefined, false, 'true', 1]) {
    assert.equal(available({ distribution: 'amazon', audiobookPlayback: cap }, true), false);
  }
  for (const client of [null, { distribution: 'direct' }, { distribution: 'play' },
    { distribution: 'amazon', audiobookPlayback: true }]) {
    assert.equal(available(client, true), true);
    assert.equal(available(client, undefined), true);
    assert.equal(available(client, false), false);
  }
});

test('Remote menu moves skip unavailable sections without removing their saved positions or visibility', () => {
  const vm = require('node:vm');
  const html = read('web/index.html');
  const start = html.indexOf('function renderMenuMgr(');
  const source = html.slice(start, html.indexOf('\n}', start) + 2);
  const rows = [];
  const saved = [];
  const order = ['home', 'kids', 'audiobooks', 'movies'];
  const mgr = { appendChild: el => rows.push(el) };
  const context = {
    S: {}, $: () => mgr, currentMenuMgrFocus: () => null,
    menuPrefs: () => ({ hidden: ['audiobooks'] }), menuRailOrder: () => order.slice(),
    kidsUiAvailable: () => false, audiobooksAvailable: () => false, menuLabelFor: k => k,
    document: { createElement: () => ({ dataset: {}, addEventListener(k, f) { this.click = f; } }) },
    menuButtonAction: () => 'down', esc: x => x, saveMenuPrefs: value => saved.push(value),
    applyMenuPrefs() {}, syncKidsMenuButtons() {}, restoreMenuMgrFocus() {},
  };
  vm.runInNewContext(source + '\nrenderMenuMgr()', context);
  assert.deepEqual(rows.map(r => r.dataset.menuKey), ['home', 'movies']);
  rows[1].click({});
  assert.equal(saved.length, 0);
  rows[0].click({});
  assert.deepEqual(saved[0].order, ['movies', 'kids', 'audiobooks', 'home']);
  assert.deepEqual(saved[0].hidden, ['audiobooks']);
});

test('Amazon Appstore listing assets and CI workflow match Fire TV requirements', () => {
  assert.deepStrictEqual(pngSize('android/amazon-store/icon-512.png'), { width: 512, height: 512 });
  assert.deepStrictEqual(pngSize('android/amazon-store/icon-114.png'), { width: 114, height: 114 });
  assert.deepStrictEqual(pngSize('android/amazon-store/promo-1024x500.png'), { width: 1024, height: 500 });
  assert.deepStrictEqual(pngSize('android/amazon-store/firetv-background-1920x1080.png'), { width: 1920, height: 1080 });
  assert.ok(fs.existsSync(path.join(root, 'android/amazon-store/AMAZON_STORE_LISTING.md')));
  const wf = read('.github/workflows/amazon.yml');
  assert.match(wf, /lintAmazonRelease assembleAmazonRelease/);
  assert.match(wf, /OPTIONS_PROVIDER_CLASS_NAME/);
  assert.match(wf, /upload-amazon\.js/);
  assert.match(wf, /AMAZON_CLIENT_ID/);
  const usesRefs = [...wf.matchAll(/^\s*-\s+uses:\s+([^\s#]+)/gm)].map((m) => m[1]);
  assert.ok(usesRefs.length > 0);
  for (const ref of usesRefs) {
    assert.ok(/@[0-9a-f]{40}$/.test(ref), `amazon.yml action pinned by full SHA: ${ref}`);
  }
});

test('Amazon Appstore API uploader: builds LWA token params, parses args, and handles active review states', () => {
  const uploader = require('../android/amazon-store/upload-amazon.js');
  const params = uploader.buildLwaTokenParams('amzn1.cid', 'secret123');
  assert.strictEqual(params.get('grant_type'), 'client_credentials');
  assert.strictEqual(params.get('scope'), 'appstore::apps:readwrite');
  assert.strictEqual(params.get('client_id'), 'amzn1.cid');
  assert.strictEqual(params.get('client_secret'), 'secret123');
  assert.deepStrictEqual(
    uploader.parseArgs(['--app-id', 'app123', '--apk', 'a.apk', '--draft', '--release-notes', 'v3.6.2']),
    { appId: 'app123', apk: 'a.apk', commit: false, releaseNotes: 'v3.6.2' }
  );
  assert.strictEqual(uploader.isEditableStatus('IN_PROGRESS'), true);
  assert.strictEqual(uploader.isEditableStatus('SUBMITTED'), false);
  assert.strictEqual(uploader.isInReviewError(409, 'An active upcoming version is already in review'), true);
  assert.strictEqual(uploader.isInReviewError(500, 'Internal error'), false);
});

test('Amazon Appstore API uploader (F20): preserves manual DRAFT edits, fails closed on 503/missing status/listing errors', async () => {
  const os = require('node:os');
  const uploader = require('../android/amazon-store/upload-amazon.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-amzn-'));
  const fakeApk = path.join(tmpDir, 'triboon-amazon-v3.7.22.apk');
  fs.writeFileSync(fakeApk, 'fake-apk-bytes');
  const origFetch = global.fetch;
  const origCid = process.env.AMAZON_CLIENT_ID;
  const origSec = process.env.AMAZON_CLIENT_SECRET;
  process.env.AMAZON_CLIENT_ID = 'amzn-cid';
  process.env.AMAZON_CLIENT_SECRET = 'amzn-sec';

  const makeRes = (status, json, etag = 'etag-1') => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => (String(k).toLowerCase() === 'etag' ? etag : null) },
    text: async () => (json == null ? '' : JSON.stringify(json)),
  });

  try {
    // 1) Pre-existing manual DRAFT must be skipped without replacing APK or committing
    const calls1 = [];
    global.fetch = async (url, opts = {}) => {
      const method = opts.method || 'GET';
      calls1.push({ method, url: String(url) });
      if (String(url).includes('/auth/o2/token')) return makeRes(200, { access_token: 'lwa-tok' });
      if (String(url).endsWith('/edits') && method === 'GET') return makeRes(200, { id: 'edit-manual', status: 'DRAFT' });
      throw new Error(`Unexpected Amazon call on existing DRAFT: ${method} ${url}`);
    };
    const r1 = await uploader.runUpload({ appId: 'app-1', apk: fakeApk, commit: true, releaseNotes: 'notes' });
    assert.strictEqual(r1.skipped, true);
    assert.strictEqual(r1.reason, 'existing_draft');
    assert.strictEqual(calls1.some((c) => c.url.includes('/commit') || c.url.includes('/replace')), false);

    // 2) GET /edits HTTP 503 must fail closed (never POST a new edit)
    global.fetch = async (url, opts = {}) => {
      const method = opts.method || 'GET';
      if (String(url).includes('/auth/o2/token')) return makeRes(200, { access_token: 'lwa-tok' });
      if (String(url).endsWith('/edits') && method === 'GET') return makeRes(503, { message: 'Temporary failure' });
      throw new Error(`Unexpected Amazon call after 503: ${method} ${url}`);
    };
    await assert.rejects(
      () => uploader.runUpload({ appId: 'app-1', apk: fakeApk, commit: true }),
      /503/
    );

    // 3) PUT /listings/en-US failure must abort BEFORE /commit AND clean up the self-created edit (NEW-P1-11)
    const calls3 = [];
    global.fetch = async (url, opts = {}) => {
      const method = opts.method || 'GET';
      calls3.push({ method, url: String(url) });
      if (String(url).includes('/auth/o2/token')) return makeRes(200, { access_token: 'lwa-tok' });
      if (String(url).endsWith('/edits') && method === 'GET') return makeRes(404, { message: 'Not Found' });
      if (String(url).endsWith('/edits') && method === 'POST') return makeRes(200, { id: 'edit-new', status: 'IN_PROGRESS' });
      if (String(url).endsWith('/edits/edit-new/apks') && method === 'GET') return makeRes(200, []);
      if (String(url).endsWith('/apks/upload') && method === 'POST') return makeRes(200, { id: 'apk-1' });
      if (String(url).endsWith('/listings/en-US') && method === 'GET') return makeRes(200, { title: 'Triboon' });
      if (String(url).endsWith('/listings/en-US') && method === 'PUT') return makeRes(500, { message: 'Listing failed' });
      if (String(url).endsWith('/edits/edit-new') && method === 'GET') return makeRes(200, { id: 'edit-new' }, 'etag-del');
      if (String(url).endsWith('/edits/edit-new') && method === 'DELETE') return makeRes(200, {});
      throw new Error(`Should not continue after listing PUT failure: ${method} ${url}`);
    };
    await assert.rejects(
      () => uploader.runUpload({ appId: 'app-1', apk: fakeApk, commit: true, releaseNotes: 'v3.7.22' }),
      /500/
    );
    assert.strictEqual(calls3.some((c) => c.url.includes('/commit')), false, 'must NOT commit after listing PUT failure');
    assert.strictEqual(
      calls3.some((c) => c.method === 'DELETE' && c.url.endsWith('/edits/edit-new')),
      true,
      'must delete the self-created incomplete edit on mid-upload failure'
    );

    // 3b) Missing status on existing edit must fail closed without touching it
    global.fetch = async (url, opts = {}) => {
      const method = opts.method || 'GET';
      if (String(url).includes('/auth/o2/token')) return makeRes(200, { access_token: 'lwa-tok' });
      if (String(url).endsWith('/edits') && method === 'GET') return makeRes(200, { id: 'edit-nostatus' });
      throw new Error(`Unexpected call on missing status: ${method} ${url}`);
    };
    await assert.rejects(
      () => uploader.runUpload({ appId: 'app-1', apk: fakeApk, commit: true }),
      /missing status/i
    );

    // 3c) Failing GET on existing APK detail when reusing a draft must abort without DELETEing the pre-existing draft
    const calls3c = [];
    global.fetch = async (url, opts = {}) => {
      const method = opts.method || 'GET';
      calls3c.push({ method, url: String(url) });
      if (String(url).includes('/auth/o2/token')) return makeRes(200, { access_token: 'lwa-tok' });
      if (String(url).endsWith('/edits') && method === 'GET') return makeRes(200, { id: 'edit-manual', status: 'DRAFT' });
      if (String(url).endsWith('/edits/edit-manual/apks') && method === 'GET') return makeRes(200, [{ id: 'apk-old' }]);
      if (String(url).endsWith('/edits/edit-manual/apks/apk-old') && method === 'GET') return makeRes(500, { message: 'Boom' });
      throw new Error(`Unexpected call after oldDetail 500: ${method} ${url}`);
    };
    await assert.rejects(
      () => uploader.runUpload({ appId: 'app-1', apk: fakeApk, commit: true, reuseDraft: true }),
      /Failed to inspect existing Amazon APK/
    );
    assert.strictEqual(calls3c.some((c) => c.method === 'DELETE'), false, 'must NEVER delete a pre-existing manual draft on error');

    // 4) amazon.yml separates publish_to_amazon (default false) from build_signed, exposes reuse_draft, and fails closed on missing secrets
    const wf = read('.github/workflows/amazon.yml');
    assert.match(wf, /publish_to_amazon:[\s\S]{0,160}default:\s*false/);
    assert.match(wf, /reuse_draft:/);
    assert.match(wf, /--reuse-draft/);
    assert.match(wf, /inputs\.build_signed\s*&&\s*inputs\.publish_to_amazon/);
    assert.match(wf, /d1same\/triboon.*refs\/tags\/v\*/);
  } finally {
    global.fetch = origFetch;
    if (origCid === undefined) delete process.env.AMAZON_CLIENT_ID; else process.env.AMAZON_CLIENT_ID = origCid;
    if (origSec === undefined) delete process.env.AMAZON_CLIENT_SECRET; else process.env.AMAZON_CLIENT_SECRET = origSec;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
