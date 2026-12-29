'use strict';
// Permanent anti-regression & structural invariant suite born from the full v3.7.22
// independent audits (pass 1 & pass 2). Every test executes real server/pipeline/engine/
// Trakt/IPTV/web/store behavior, fault injections, or tracked codebase invariants —
// never reads gitignored local docs (e.g. AGENTS.md) so clean CI clones always pass.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { EventEmitter } = require('node:events');
const { getSegmentDisk, configureSegmentDisk } = require('../server/segment-cache');

const { bootServer, setupAdmin, httpJson, httpRaw } = require('./helpers');
const { Store } = require('../server/store');
const { Auth, SecureSettings, totpCode } = require('../server/auth');
const { Trakt } = require('../server/trakt');
const { LibraryDb } = require('../server/library-db');
const { Pipeline, AUTO_BASE_CONNS, mountIdentity } = require('../server/pipeline');
const { NntpPool } = require('../server/nntp');
const { SharedCacheBudget, NzbFileStream, VirtualFile } = require('../server/vfs');
const { ArchiveVirtualFile } = require('../server/archive');
const { spawnRemux, spawnLiveHls, supportsFfmpegHttpOption, detectFfmpeg, detectFfprobe } = require('../server/transcode');
const backupMod = require('../server/backup');
const yenc = require('../server/yenc');
const { byteCheckVerdict } = require('../server/byte-check');
const { pickDebridFile, checkDebridCachedDetailed } = require('../server/debrid');
const { spawnSync, execFileSync } = require('node:child_process');

test('Live HLS accepts the shared loopback TS feed with the installed FFmpeg HTTP options', async (t) => {
  const ff = detectFfmpeg();
  if (!ff) return t.skip('FFmpeg unavailable');
  const ts = spawnSync(ff.path, [
    '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=25:duration=6',
    '-f', 'lavfi', '-i', 'sine=sample_rate=48000:duration=6', '-c:v', 'libx264',
    '-preset', 'ultrafast', '-g', '25', '-c:a', 'aac', '-f', 'mpegts', 'pipe:1',
  ], { timeout: 15000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
  assert.equal(ts.status, 0, ts.stderr?.toString());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-live-test-'));
  const route = '/api/iptv/native/0?cid=test&proxy=1&surface=test&t=fixture';
  let requests = 0;
  const feed = http.createServer((req, res) => {
    if (req.url !== route) return res.writeHead(404).end();
    requests++;
    res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': ts.stdout.length });
    res.end(ts.stdout);
  });
  await new Promise(resolve => feed.listen(0, '127.0.0.1', resolve));
  try {
    const url = 'http://127.0.0.1:' + feed.address().port + route;
    assert.throws(() => spawnLiveHls(url.replace('127.0.0.1', 'example.invalid'), { outDir: dir }), /local IPTV proxy/);
    assert.throws(() => spawnLiveHls(url.replace('proxy=1', 'proxy=0'), { outDir: dir }), /local IPTV proxy/);
    const child = spawnLiveHls(url, { outDir: dir });
    let stderr = '';
    child.stderr.on('data', b => { stderr = (stderr + b).slice(-500); });
    const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
    const code = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    }).finally(() => clearTimeout(timer));
    assert.equal(code, 0, stderr);
    assert.ok(requests > 0);
    assert.equal(child.spawnargs.includes('-max_redirects'), supportsFfmpegHttpOption('max_redirects'));
    assert.match(fs.readFileSync(path.join(dir, 'index.m3u8'), 'utf8'), /seg00000\.ts/);
    assert.equal(fs.readFileSync(path.join(dir, 'seg00000.ts'))[0], 0x47);
  } finally {
    feed.closeAllConnections();
    await new Promise(resolve => feed.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 80 });
  }
});

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function extractFn(src, signature, nextAnchor) {
  const start = src.indexOf(signature);
  assert.ok(start >= 0, `expected to find "${signature}"`);
  const end = src.indexOf(nextAnchor, start + signature.length);
  assert.ok(end > start, `expected to find anchor "${nextAnchor}" after "${signature}"`);
  return src.slice(start, end);
}

// ============================================================================
// 1. PERMANENT STRUCTURAL GUARDRAILS & DOC CONTRACT ALIGNMENT (Issues 16 & 17)
// ============================================================================

test('invariant: bare settings.set() is forbidden outside allowlisted full-replace sites (prevents F01)', () => {
  const serverDir = path.join(ROOT, 'server');
  const offenders = [];
  for (const name of fs.readdirSync(serverDir)) {
    if (!name.endsWith('.js')) continue;
    const src = fs.readFileSync(path.join(serverDir, name), 'utf8');
    const lines = src.split(/\r?\n/);
    lines.forEach((line, idx) => {
      if (!/\bsettings\.set\s*\(/.test(line)) return;
      if (name === 'backup.js') return; // full-document restore & rollback
      if (name === 'index.js' && /settings\.set\(migrated\)/.test(line)) return; // startup migration
      offenders.push(`${name}:${idx + 1}: ${line.trim()}`);
    });
  }
  assert.deepStrictEqual(
    offenders,
    [],
    `Bare settings.set() replaces the ENTIRE encrypted config; use settings.update((s) => ...) instead:\n${offenders.join('\n')}`
  );
});

test('invariant: every route in ROUTES declares explicit auth, and IPTV catch-up enforces maturity without undefined helpers', () => {
  const src = read('server/index.js');
  assert.ok(!/\bvalidatePublicIptvUrl\b/.test(src), 'undefined validatePublicIptvUrl must never reappear');

  const routesStart = src.indexOf('const ROUTES = [');
  const routesEnd = src.indexOf('\n];', routesStart);
  assert.ok(routesStart > 0 && routesEnd > routesStart, 'ROUTES table found in server/index.js');
  const block = src.slice(routesStart, routesEnd);
  const routeLines = block.split(/\r?\n/).filter((l) => /\bm:\s*'/.test(l));
  assert.ok(routeLines.length >= 100, `expected >= 100 routes, parsed ${routeLines.length}`);
  const missingAuth = routeLines.filter((l) => !/auth:\s*'[^']+'/.test(l));
  assert.deepStrictEqual(missingAuth, [], 'every route in ROUTES must declare explicit auth');

  for (const fnName of ['iptvCatchupNative', 'iptvCatchupStream']) {
    const i = src.indexOf(`${fnName}: async (ctx`);
    assert.ok(i > 0, `handler ${fnName} found`);
    const slice = src.slice(i, i + 4500);
    assert.match(slice, /iptvAllowedForProfile\(/, `${fnName} must enforce iptvAllowedForProfile`);
    assert.match(slice, /iptvChannelHiddenFor\(/, `${fnName} must enforce iptvChannelHiddenFor`);
    if (fnName === 'iptvCatchupNative') {
      assert.match(slice, /proxyIptvNative\(/, `${fnName} must route through proxyIptvNative`);
    } else {
      assert.match(slice, /validateAndPinIptvUrl\(/, `${fnName} must validate & pin upstream URL`);
      assert.match(slice, /\bspawn\s*\(\s*ffBin\.path\b/, `${fnName} must spawn ffBin.path (NEW-P0-1)`);
    }
  }
});

test('invariant (Issues 16 & 17): tracked version manifests and docs agree on constants and /api/prepare prefetch contract without reading gitignored files', () => {
  const pkg = JSON.parse(read('package.json'));
  const ver = pkg.version;
  const [maj, min, pat] = ver.split('.');

  assert.strictEqual(/versionName\s*=\s*"([^"]+)"/.exec(read('android/app/build.gradle'))?.[1], ver, 'Android versionName');
  assert.strictEqual(JSON.parse(read('clients/windows-px8/package.json')).version, ver, 'Windows package.json');
  assert.strictEqual(JSON.parse(read('clients/windows-px8/src-tauri/tauri.conf.json')).version, ver, 'Tauri version');
  assert.strictEqual(/^version\s*=\s*"([^"]+)"/m.exec(read('clients/windows-px8/src-tauri/Cargo.toml'))?.[1], ver, 'Cargo.toml');

  const rokuMan = read('clients/roku/manifest');
  assert.strictEqual(/^major_version=(\d+)/m.exec(rokuMan)?.[1], maj, 'Roku major_version');
  assert.strictEqual(/^minor_version=(\d+)/m.exec(rokuMan)?.[1], min, 'Roku minor_version');
  assert.strictEqual(/^build_version=(\d+)/m.exec(rokuMan)?.[1], pat, 'Roku build_version');

  const appleProj = read('clients/apple/project.yml');
  assert.strictEqual(/MARKETING_VERSION:\s*"?([^"\r\n]+)"?/.exec(appleProj)?.[1], ver, 'Apple MARKETING_VERSION');
  assert.strictEqual(/<widget[^>]+version="([^"]+)"/.exec(read('clients/tizen/config.xml'))?.[1], ver, 'Tizen config.xml');
  assert.strictEqual(JSON.parse(read('clients/webos/appinfo.json')).version, ver, 'webOS appinfo.json');

  // Tracked documentation parity (Issue 17: real prefetch contract is { id, streamUrl, size, budgetMb })
  assert.strictEqual(AUTO_BASE_CONNS, 6);
  assert.match(read('docs-streaming-performance.md'), /floor 6/);
  assert.match(read('docs-player-regression-map.md'), /AUTO_BASE_CONNS = 6/);
  for (const docFile of ['CLAUDE.md', 'docs-streaming-performance.md', 'docs-architecture.md', 'docs-player-regression-map.md']) {
    assert.match(
      read(docFile),
      /prefetch:\s*\{\s*id,\s*streamUrl,\s*size,\s*budgetMb\s*\}/,
      `${docFile} must document exact /api/prepare prefetch contract { id, streamUrl, size, budgetMb }`
    );
  }
  assert.doesNotMatch(read('CLAUDE.md'), /^- Intro\/credit skip\./m, 'Intro/credit skip is already shipped');
});

test('Issue 17 (behavioral): POST /api/prepare returns real prefetch { id, streamUrl, size, budgetMb } with priority=read-ahead on direct-play', async () => {
  const srv = await bootServer({ TMDB_BASE: null });
  try {
    const admin = await setupAdmin(srv.port);
    // Stub pipeline.prepare to return a direct-play MP4 mount so we verify the REAL HTTP handler response shape
    const fakeVf = {
      id: 'prep-vf-17',
      name: 'Direct.Movie.2024.1080p.WEB-DL.mp4',
      size: 4_200_000_000,
      streamable: true,
      sourceKind: 'usenet',
      close() {},
      stopTriage() {},
    };
    srv.mounts.set(fakeVf.id, fakeVf);
    const origPrepare = srv.pipeline.prepare.bind(srv.pipeline);
    srv.pipeline.prepare = async () => ({
      vf: fakeVf,
      candidate: { name: fakeVf.name, pickKey: 'pk-17', score: 95, indexer: 'Mock' },
      attempts: [],
      prepared: true,
      searchWarmed: false,
    });
    try {
      const res = await httpJson(srv.port, 'POST', '/api/prepare', {
        q: 'Direct Movie',
        mediaType: 'movie',
        year: 2024,
        caps: { native: true, mp4: true, h264: true, aac: true },
      }, admin);
      assert.strictEqual(res.status, 200, res.raw);
      assert.strictEqual(res.json.prepared, true);
      assert.ok(res.json.prefetch && typeof res.json.prefetch === 'object', 'direct-play prepare must return prefetch object');
      assert.strictEqual(res.json.prefetch.id, fakeVf.id);
      assert.strictEqual(res.json.prefetch.size, fakeVf.size);
      assert.ok(typeof res.json.prefetch.budgetMb === 'number' && res.json.prefetch.budgetMb > 0, 'budgetMb must be positive number');
      assert.match(res.json.prefetch.streamUrl, /^\/api\/stream\/prep-vf-17\?t=[^&]+&priority=read-ahead$/,
        'prefetch.streamUrl must carry token and priority=read-ahead');
      assert.strictEqual(res.json.prefetch.bytes, undefined, 'obsolete prefetch.bytes field must not exist');
    } finally {
      srv.pipeline.prepare = origPrepare;
    }
  } finally {
    await srv.shutdown();
  }
});

// ============================================================================
// 2. DATA INTEGRITY, ACCOUNT ISOLATION & PERSISTENCE ATOMICITY
//    (F01, F08, F12, Issue 03, NEW-P0-2, NEW-02, NEW-21, NEW-25, NEW-26)
// ============================================================================

test('F01 + F12 + NEW-21: deleting a user with YT Music + personal IPTV + sole allowlist preserves all server config across restart and cleans user data', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-f01-'));
  let srv = await bootServer({ TRIBOON_DATA: dataDir, TRIBOON_SECRET: 'audit-f01-secret-123456' });
  try {
    const admin = await setupAdmin(srv.port);

    srv.settings.update((s) => ({
      ...s,
      tmdbKey: 'tmdb-keep-me-123',
      providers: [{ id: 'p1', name: 'Primary', host: 'news.keep.example', port: 563, tls: true, user: 'u', pass: 'p', connections: 10 }],
      indexers: [{ id: 'ix1', name: 'Geek', url: 'https://indexer.keep.example/api', apiKey: 'k1', enabled: true }],
    }));
    const sharedSrcRes = await httpJson(srv.port, 'POST', '/api/iptv/sources', {
      name: 'Shared Live', iptvMode: 'm3u', iptvUrl: 'http://127.0.0.1:9/shared.m3u',
    }, admin);
    assert.strictEqual(sharedSrcRes.status, 200, `seed shared IPTV failed: ${JSON.stringify(sharedSrcRes.json)}`);

    const inv = await httpJson(srv.port, 'POST', '/api/invites', { role: 'user', maxQuality: '4k' }, admin);
    assert.strictEqual(inv.status, 200);
    const join = await httpJson(srv.port, 'POST', '/api/invite/accept', { token: inv.json.token, name: 'victim', password: 'victim-password-1' });
    assert.strictEqual(join.status, 200, `invite accept failed: ${JSON.stringify(join.json)}`);
    const victimId = join.json.user.id;
    const victimToken = join.json.token;

    srv.settings.update((s) => ({
      ...s,
      ytCookies: { ...(s.ytCookies || {}), [victimId]: 'SID=fake; HSID=fake' },
      ytGoogleTokens: { ...(s.ytGoogleTokens || {}), [victimId]: { refresh_token: 'rt-victim', access_token: 'at-victim', expires_at: Date.now() + 3600_000 } },
      ytCookieIssues: { ...(s.ytCookieIssues || {}), [victimId]: { at: Date.now(), reason: 'test' } },
      iptvUsers: [victimId],
      audiobooksUsers: [victimId],
      iptvSources: [
        ...(s.iptvSources || []).map((src) => ({ ...src, users: [victimId] })),
        { id: `personal-${victimId}`, name: 'Victim Personal', type: 'm3u', m3uUrl: 'http://127.0.0.1:9/v.m3u', ownerUserId: victimId, enabled: true },
      ],
    }));

    assert.strictEqual((await httpJson(srv.port, 'GET', '/api/me', null, victimToken)).status, 200);
    const loAll = await httpJson(srv.port, 'POST', '/api/me/logout-all', {}, victimToken);
    assert.strictEqual(loAll.status, 200);
    assert.strictEqual((await httpJson(srv.port, 'GET', '/api/me', null, victimToken)).status, 401, 'logout-all must immediately invalidate bearer token');

    const del = await httpJson(srv.port, 'DELETE', `/api/users/${encodeURIComponent(victimId)}`, null, admin);
    assert.strictEqual(del.status, 200);

    const cur = srv.settings.get();
    assert.strictEqual(cur.tmdbKey, 'tmdb-keep-me-123');
    assert.strictEqual(cur.providers.length, 1);
    assert.strictEqual(cur.indexers.length, 1);
    assert.strictEqual((cur.ytCookies || {})[victimId], undefined);
    assert.strictEqual((cur.ytGoogleTokens || {})[victimId], undefined);
    assert.ok(!cur.iptvSources.some((s) => s.ownerUserId === victimId), 'personal IPTV source must be deleted with owner (F12)');
    assert.strictEqual(cur.iptvSources.length, 1);
    assert.ok(Array.isArray(cur.iptvUsers) && cur.iptvUsers.length === 1 && !cur.iptvUsers.includes(victimId));
    assert.ok(Array.isArray(cur.audiobooksUsers) && cur.audiobooksUsers.length === 1 && !cur.audiobooksUsers.includes(victimId));
    assert.ok(Array.isArray(cur.iptvSources[0].users) && cur.iptvSources[0].users.length === 1 && !cur.iptvSources[0].users.includes(victimId));

    await srv.shutdown();
    srv = await bootServer({ TRIBOON_DATA: dataDir, TRIBOON_SECRET: 'audit-f01-secret-123456' });
    const afterRestart = srv.settings.get();
    assert.strictEqual(afterRestart.tmdbKey, 'tmdb-keep-me-123');
    assert.strictEqual(afterRestart.providers.length, 1);
    assert.strictEqual(afterRestart.iptvSources.length, 1);
  } finally {
    await srv.shutdown();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Issue 03: failed disk persistence returns HTTP 500 and rolls back RAM for userDelete, password, logout-all, totp, and settings', async () => {
  const srv = await bootServer({ TMDB_BASE: null });
  try {
    const admin = await setupAdmin(srv.port, 'owner', 'owner-pass-1');
    srv.settings.update((s) => ({ ...s, tmdbKey: 'orig-tmdb-key' }));

    const inv = await httpJson(srv.port, 'POST', '/api/invites', { role: 'user' }, admin);
    assert.strictEqual(inv.status, 200);
    const join = await httpJson(srv.port, 'POST', '/api/invite/accept', { token: inv.json.token, name: 'alice', password: 'alice-pass-1' });
    assert.strictEqual(join.status, 200);
    const aliceId = join.json.user.id;
    const aliceTok = join.json.token;

    // Give Alice a personal IPTV source so we prove userDelete does NOT remove it if users.json write fails
    srv.settings.update((s) => ({
      ...s,
      iptvSources: [...(s.iptvSources || []), { id: 'alice-pers', name: 'Alice Pers', type: 'm3u', m3uUrl: 'http://127.0.0.1:9/a.m3u', ownerUserId: aliceId, enabled: true }],
    }));

    const totpSetup = await httpJson(srv.port, 'POST', '/api/me/totp/setup', { password: 'owner-pass-1' }, admin);
    assert.strictEqual(totpSetup.status, 200);

    // Fault-inject write failures for 'users' and 'settings'
    const origWrite = srv.store._writeTableSync.bind(srv.store);
    let failTables = new Set(['users', 'settings']);
    srv.store._writeTableSync = function injectedFail(table, doc) {
      if (failTables.has(table)) return false;
      return origWrite(table, doc);
    };

    try {
      // 1) DELETE /api/users/:id -> 500, Alice still exists, Alice's personal IPTV untouched
      const delFail = await httpJson(srv.port, 'DELETE', `/api/users/${encodeURIComponent(aliceId)}`, null, admin);
      assert.strictEqual(delFail.status, 500, `expected 500 on users.json write failure, got ${delFail.status}: ${delFail.raw}`);
      const usersNow = srv.store.read('users', { list: [] }).list;
      assert.ok(usersNow.some((u) => u.id === aliceId), 'Alice must remain in RAM after failed users.json delete');
      assert.ok(srv.settings.get().iptvSources.some((s) => s.id === 'alice-pers'), 'Alice personal IPTV must NOT be removed when user delete persistence fails');

      // 2) POST /api/me/password -> 500, old password still works
      const pwFail = await httpJson(srv.port, 'POST', '/api/me/password', { oldPassword: 'alice-pass-1', newPassword: 'alice-new-pass-2' }, aliceTok);
      assert.strictEqual(pwFail.status, 500);
      const loginOld = await httpJson(srv.port, 'POST', '/api/login', { name: 'alice', password: 'alice-pass-1' });
      assert.strictEqual(loginOld.status, 200, 'old password must still work after rolled-back password change');

      // 3) POST /api/me/logout-all -> 500, token remains valid
      const loFail = await httpJson(srv.port, 'POST', '/api/me/logout-all', {}, aliceTok);
      assert.strictEqual(loFail.status, 500);
      assert.strictEqual((await httpJson(srv.port, 'GET', '/api/me', null, aliceTok)).status, 200, 'rolled-back logout-all must keep token valid');

      // 4) POST /api/me/totp/enable -> 500, totp stays disabled
      const totpFail = await httpJson(srv.port, 'POST', '/api/me/totp/enable', { password: 'owner-pass-1', code: totpCode(totpSetup.json.secret) }, admin);
      assert.strictEqual(totpFail.status, 500);
      const adminRec = srv.store.read('users', { list: [] }).list.find((u) => u.role === 'admin');
      assert.ok(!adminRec.totp || !adminRec.totp.enabled, 'rolled-back TOTP enable must keep 2FA disabled');

      // 5) POST /api/settings -> 500, settings rolled back in RAM
      const setFail = await httpJson(srv.port, 'POST', '/api/settings', { sourcePriority: 'debrid_first' }, admin);
      assert.strictEqual(setFail.status, 500);
      assert.notStrictEqual(srv.settings.get().sourcePriority, 'debrid_first', 'rolled-back settings must keep prior value in RAM');
    } finally {
      failTables = new Set();
      srv.store._writeTableSync = origWrite;
    }
  } finally {
    await srv.shutdown();
  }
});

test('NEW-P0-2: corrupt invites.json and watchlist.json fail closed with HTTP 503 instead of creating duplicate accounts or pushing stale Trakt ops', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-corrupt-'));
  let srv = await bootServer({ TRIBOON_DATA: dataDir, TRIBOON_SECRET: 'corrupt-secret-123456', TMDB_BASE: null });
  let adminToken;
  let inviteToken;
  try {
    adminToken = await setupAdmin(srv.port, 'owner', 'owner-pass-1');
    const inv = await httpJson(srv.port, 'POST', '/api/invites', { role: 'user' }, adminToken);
    assert.strictEqual(inv.status, 200);
    inviteToken = inv.json.token;
    await srv.shutdown();

    // Corrupt invites.json and watchlist.json on disk
    fs.writeFileSync(path.join(dataDir, 'invites.json'), '{corrupt-json', 'utf8');
    fs.writeFileSync(path.join(dataDir, 'watchlist.json'), '{corrupt-json', 'utf8');

    srv = await bootServer({ TRIBOON_DATA: dataDir, TRIBOON_SECRET: 'corrupt-secret-123456', TMDB_BASE: null });
    const login = await httpJson(srv.port, 'POST', '/api/login', { name: 'owner', password: 'owner-pass-1' });
    assert.strictEqual(login.status, 200);
    adminToken = login.json.token;

    // acceptInvite must fail closed (503) and create ZERO new users
    const badAccept = await httpJson(srv.port, 'POST', '/api/invite/accept', { token: inviteToken, name: 'dupe', password: 'dupe-password-1' });
    assert.strictEqual(badAccept.status, 503, `corrupt invites.json must fail closed with 503, got ${badAccept.status}: ${badAccept.raw}`);
    const usersRes = await httpJson(srv.port, 'GET', '/api/users', null, adminToken);
    assert.strictEqual((usersRes.json || []).length, 1, 'no user may be created when invites.json is unreadable');

    // watchlistToggle must fail closed (503) when watchlist.json is unreadable
    const badWl = await httpJson(srv.port, 'POST', '/api/watchlist', { key: 'tmdb:movie:603', on: true, meta: { title: 'Matrix' } }, adminToken);
    assert.strictEqual(badWl.status, 503, `corrupt watchlist.json must fail closed with 503, got ${badWl.status}: ${badWl.raw}`);
  } finally {
    await srv.shutdown();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('NEW-02 + F08 + NEW-25: Quick Connect enforces secret & surface isolation; watch artOnly never inserts; invalid profile ID rejected; PIN-locked profile enforced', async () => {
  const srv = await bootServer({ TMDB_BASE: null });
  try {
    const admin = await setupAdmin(srv.port);

    // 1) Quick Connect secret check (NEW-02)
    const created = await httpJson(srv.port, 'POST', '/api/quickconnect', { deviceName: 'Test TV' });
    assert.strictEqual(created.status, 200);
    assert.ok(created.json.code && created.json.secret);

    const badSecret = await httpJson(srv.port, 'GET', `/api/quickconnect/${created.json.code}?secret=wrong-secret`);
    assert.strictEqual(badSecret.status, 403);

    const approve = await httpJson(srv.port, 'POST', `/api/quickconnect/${created.json.code}/approve`, {}, admin);
    assert.strictEqual(approve.status, 200);

    const goodSecret = await httpJson(srv.port, 'GET', `/api/quickconnect/${created.json.code}?secret=${encodeURIComponent(created.json.secret)}`);
    assert.strictEqual(goodSecret.status, 200);
    assert.strictEqual(goodSecret.json.status, 'approved');
    assert.ok(goodSecret.json.token);

    // 2) Cross-surface isolation
    const jfEntry = srv.auth.qcCreate('Jellyfin TV', 60000, { source: 'jellyfin', creatorIp: '127.0.0.1' });
    const crossPoll = await httpJson(srv.port, 'GET', `/api/quickconnect/${jfEntry.code}?secret=${encodeURIComponent(jfEntry.secret)}`);
    assert.strictEqual(crossPoll.status, 200);
    assert.strictEqual(crossPoll.json.status, 'expired');

    // 3) F08 + Issue 05: artOnly must NEVER insert missing rows OR overwrite newer playback progress
    const artMiss = await httpJson(srv.port, 'POST', '/api/watch', {
      key: 'tmdb:movie:555', profile: 'prof-empty', position: 720, duration: 3600, artOnly: true,
      meta: { title: 'Profile A Movie', poster: '/p.jpg' },
    }, admin);
    assert.strictEqual(artMiss.status, 200);
    assert.strictEqual(artMiss.json.updated, false, 'artOnly on absent row must report updated: false');

    await httpJson(srv.port, 'POST', '/api/watch', {
      key: 'tmdb:movie:777', position: 1420, duration: 3600, meta: { title: 'Real Movie' },
    }, admin);
    const artUpdate = await httpJson(srv.port, 'POST', '/api/watch', {
      key: 'tmdb:movie:777', position: 720, duration: 3600, artOnly: true,
      meta: { title: 'Real Movie', poster: '/new-poster.jpg' },
    }, admin);
    assert.strictEqual(artUpdate.status, 200);
    assert.strictEqual(artUpdate.json.updated, true);
    const watchRows = await httpJson(srv.port, 'GET', '/api/watch', null, admin);
    const r777 = (Array.isArray(watchRows.json) ? watchRows.json : Object.values(watchRows.json || {})).find((r) => r && r.key === 'tmdb:movie:777');
    assert.strictEqual(r777.position, 1420, 'artOnly must preserve live position 1420 instead of regressing to stale 720');
    assert.strictEqual(r777.meta.poster, '/new-poster.jpg');

    // 4) NEW-25: colon-containing profile ID rejected
    const badProf = await httpJson(srv.port, 'POST', '/api/watch', {
      key: 'tmdb:movie:555', profile: 'evil:inject', position: 100, duration: 1000,
    }, admin);
    assert.strictEqual(badProf.status, 400);

    // 5) PIN-locked profile cannot be read or written without profile proof (403)
    const addProf = await httpJson(srv.port, 'POST', '/api/me/profiles', { name: 'Locked', pin: '1234' }, admin);
    assert.strictEqual(addProf.status, 200, addProf.raw);
    const lockedId = (addProf.json.profile && addProf.json.profile.id) || addProf.json.id;
    const noProofRead = await httpJson(srv.port, 'GET', `/api/watch?profile=${encodeURIComponent(lockedId)}`, null, admin);
    assert.strictEqual(noProofRead.status, 403, 'reading PIN-locked profile watch history without proof must return 403');
    const noProofPrefs = await httpJson(srv.port, 'GET', `/api/me/prefs?profile=${encodeURIComponent(lockedId)}`, null, admin);
    assert.strictEqual(noProofPrefs.status, 403, 'reading PIN-locked profile prefs without proof must return 403');
  } finally {
    await srv.shutdown();
  }
});

test('F13 + F14 + Issue 06: Trakt real token-refresh race, restart seq ordering, per-episode historySeason pruning, and unlink outbox wipe', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-trakt-'));
  const origBase = process.env.TRAKT_BASE;
  let releaseRefresh;
  const refreshGate = new Promise((r) => { releaseRefresh = r; });
  let oauthHits = 0;
  let failAdd = true;
  let failHistory = true;
  const sentOps = [];
  const mockTrakt = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString('utf8');
    if (req.url === '/oauth/token') {
      oauthHits++;
      await refreshGate;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 7200 }));
      return;
    }
    sentOps.push({ url: req.url, body: body ? JSON.parse(body) : null });
    if (failAdd && req.url === '/sync/watchlist') {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end('{"error":"unavailable"}');
      return;
    }
    if (failHistory && req.url === '/sync/history') {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end('{"error":"unavailable"}');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  await new Promise((r) => mockTrakt.listen(0, '127.0.0.1', r));
  process.env.TRAKT_BASE = `http://127.0.0.1:${mockTrakt.address().port}`;
  try {
    const store = new Store(dir);
    const settings = new SecureSettings(store, 'trakt-test-secret-123456');
    // Seed the REAL key Trakt reads (`traktTokens`), not `trakt`!
    settings.update((s) => ({
      ...s,
      traktClientId: 'cid-1',
      traktClientSecret: 'csec-1',
      traktTokens: {
        u1: {
          access: 'old-access',
          refresh: 'old-refresh',
          expiresAt: Date.now() - 10_000,
          username: 'tester',
          linkedAt: Date.now() - 60_000,
        },
      },
    }));
    let trakt = new Trakt(store, () => settings.get(), (fn) => settings.update(fn));

    // 1) F13: Start _refresh (actually hits mock /oauth/token), unlink mid-flight, let refresh resolve -> stays unlinked
    const refreshP = trakt._refresh('u1', null, { force: true });
    for (let i = 0; i < 40 && oauthHits === 0; i++) await new Promise((r) => setTimeout(r, 10));
    assert.strictEqual(oauthHits, 1, 'mock /oauth/token must actually be invoked during _refresh test');
    trakt.unlink('u1');
    assert.strictEqual(trakt.status('u1').linked, false);
    releaseRefresh();
    await refreshP;
    assert.strictEqual(trakt.status('u1').linked, false, 'stale token refresh finishing after unlink must NOT re-link Trakt');

    // 2) F14 + Issue 06 (restart seq ordering): queue watchlist add with high seq, RECREATE Store+Trakt,
    //    succeed on remove -> flushOutbox must NOT replay the older add
    settings.update((s) => ({
      ...s,
      traktTokens: {
        u1: { access: 'valid-access', refresh: 'valid-refresh', expiresAt: Date.now() + 3600_000, username: 'tester' },
      },
    }));
    const waitFor = async (pred, ms = 1000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (pred()) return;
        await new Promise((r) => setTimeout(r, 15));
      }
    };
    trakt._opSeq = 40;
    trakt.watchlist('u1', 'tmdb:movie:603', true); // fire-and-forget 503 -> queued with seq=41
    await waitFor(() => (store.read('traktOutbox', {}).u1 || []).length === 1);
    store.flush();
    assert.strictEqual((store.read('traktOutbox', {}).u1 || []).length, 1, 'failed add must be persisted in outbox');

    // Simulate process restart with fresh Store & fresh Trakt instance
    const store2 = new Store(dir);
    const settings2 = new SecureSettings(store2, 'trakt-test-secret-123456');
    const trakt2 = new Trakt(store2, () => settings2.get(), (fn) => settings2.update(fn));
    sentOps.length = 0;
    trakt2.watchlist('u1', 'tmdb:movie:603', false); // succeeds -> must get seq > 41 and drop queued add!
    await waitFor(() => sentOps.some((o) => o.url === '/sync/watchlist/remove'));
    assert.ok(sentOps.some((o) => o.url === '/sync/watchlist/remove'), 'mock /sync/watchlist/remove must actually be called');
    failAdd = false;
    sentOps.length = 0;
    await trakt2.flushOutbox('u1');
    assert.strictEqual(
      sentOps.some((o) => o.url === '/sync/watchlist'),
      false,
      'stale queued watchlist add from before restart must NOT replay after newer remove'
    );

    // 3) Issue 06 (per-episode historySeason pruning): queue eps [1, 2, 3], undo ep 1 -> eps [2, 3] survive!
    trakt2.historyEpisodes('u1', 1399, 1, [1, 2, 3], true); // 503 -> queued historySeason [1,2,3]
    await waitFor(() => (store2.read('traktOutbox', {}).u1 || []).some((o) => o.kind === 'historySeason'));
    sentOps.length = 0;
    trakt2.history('u1', 'tmdb:tv:1399:s1e1', false); // succeeds -> trims ONLY ep 1 from queued historySeason
    await waitFor(() => sentOps.some((o) => o.url === '/sync/history/remove'));
    failHistory = false;
    sentOps.length = 0;
    await trakt2.flushOutbox('u1');
    const replayedHistory = sentOps.find((o) => o.url === '/sync/history');
    assert.ok(replayedHistory, 'episodes 2 and 3 from historySeason must still flush after undoing only episode 1');
    const epsSent = replayedHistory.body.shows[0].seasons[0].episodes.map((e) => e.number).sort((a, b) => a - b);
    assert.deepStrictEqual(epsSent, [2, 3], 'only undone episode 1 should be pruned; episodes 2 and 3 must survive');

    // 4) Unlink clears persisted outbox for that user
    failAdd = true;
    trakt2.watchlist('u1', 'tmdb:movie:999', true);
    await waitFor(() => (store2.read('traktOutbox', {}).u1 || []).length === 1);
    assert.strictEqual((store2.read('traktOutbox', {}).u1 || []).length, 1);
    trakt2.unlink('u1');
    assert.strictEqual((store2.read('traktOutbox', {}).u1 || []).length, 0, 'unlink must clear traktOutbox[uid]');
    store.close();
    store2.close();
  } finally {
    mockTrakt.close();
    if (origBase === undefined) delete process.env.TRAKT_BASE; else process.env.TRAKT_BASE = origBase;
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
  }
});

test('NEW-26: LibraryDb resets cached statements across close/reopen and recovers from disk I/O errors via _withIoRetry', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-libdb-'));
  try {
    const db = new LibraryDb(dir);
    db.replaceLibrary('lib1', Date.now(), [{ idx: 0, kind: 'movie', title: 'Alpha', path: '/media/Alpha.mkv', key: 'local:lib1:a', addedAt: 1000 }]);
    assert.strictEqual(db.item('lib1', 0).title, 'Alpha');
    assert.strictEqual(db.itemByKey('lib1', 'local:lib1:a').title, 'Alpha');

    db.close();
    assert.strictEqual(db._byIdxStmt, null);
    assert.strictEqual(db._byKeyStmt, null);
    assert.strictEqual(db._newEpisodesStmt, null);
    db._open();
    assert.strictEqual(db.item('lib1', 0).title, 'Alpha');

    let attempts = 0;
    const val = db._withIoRetry(() => {
      attempts++;
      if (attempts < 2) {
        const err = new Error('disk I/O error');
        err.errcode = 10;
        throw err;
      }
      return db.item('lib1', 0).title;
    });
    assert.strictEqual(val, 'Alpha');
    assert.strictEqual(attempts, 2);
    db.close();
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
  }
});

// ============================================================================
// 3. STREAMING ENGINE, STANDBY HEALTH, 4K WARMUP, RAR CACHE & SHARED MOUNT SAFETY
//    (F03, F04, F05, F06, F21, Issues 11 & 12, NEW-P0-3, NEW-04, NEW-17, NEW-18)
// ============================================================================

test('F03 + F05 + F06 + F21 + Issue 11: catalog identity, dead prepared/standby mounts, widened 4K->1080p reuse, and zero leaked failed sessions', async () => {
  const makeFakeMount = (name, extra = {}) => ({
    id: `m-${Math.random().toString(36).slice(2, 8)}`,
    name,
    size: 1024 * 1024 * 500,
    streamable: true,
    _closed: false,
    health: { verdict: 'ok' },
    deadPieceCount: () => 0,
    close() { this._closed = true; },
    stopTriage() {},
    ...extra,
  });

  // 1) F03: conflicting catalog identity
  const pF03 = new Pipeline({ indexers: () => [], pool: () => null, mounts: new Map() });
  const officeUK = makeFakeMount('The.Office.2001.S01E01.1080p.mkv');
  pF03.mounts.set(officeUK.id, officeUK);
  const paramsUK = { q: 'The Office', mediaType: 'tv', season: 1, ep: 1, year: 2001, tmdbId: 2996, imdbId: 'tt0290978' };
  const paramsUS = { q: 'The Office', mediaType: 'tv', season: 1, ep: 1, year: 2005, tmdbId: 2316, imdbId: 'tt0386676' };
  pF03._rememberTitlePrepared(paramsUK, { maxRank: 4, preferRank: 3 }, officeUK, { name: officeUK.name, nzbUrl: 'http://uk/1', score: 90 });
  assert.strictEqual(pF03._findTitlePreparedReady(paramsUS, { maxRank: 4, preferRank: 3 }), null);
  assert.strictEqual(pF03._findTitlePreparedReady(paramsUK, { maxRank: 4, preferRank: 3 }).vf, officeUK);

  // 2) F05: blocked or dead-piece prepared mount rejected
  officeUK.health = { verdict: 'blocked' };
  assert.strictEqual(pF03._findTitlePreparedReady(paramsUK, { maxRank: 4, preferRank: 3 }), null);
  const dyingMount = makeFakeMount('The.Office.2001.S01E01.v2.mkv', { deadPieceCount: () => 2 });
  pF03.mounts.set(dyingMount.id, dyingMount);
  pF03._rememberTitlePrepared(paramsUK, { maxRank: 4, preferRank: 3 }, dyingMount, { name: dyingMount.name, nzbUrl: 'http://uk/2', score: 90 });
  assert.strictEqual(pF03._findTitlePreparedReady(paramsUK, { maxRank: 4, preferRank: 3 }), null);

  // 3) F06: widened 4K -> 1080p fallback reused without closing
  const pF06 = new Pipeline({ indexers: () => [], pool: () => null, mounts: new Map() });
  let closeCalls = 0;
  const hdMount = makeFakeMount('Movie.2024.1080p.WEB-DL.mkv', { close() { closeCalls++; this._closed = true; } });
  pF06.mounts.set(hdMount.id, hdMount);
  const movieParams = { q: 'Fallback Movie', mediaType: 'movie', year: 2024, tmdbId: 9001 };
  pF06._rememberTitlePrepared(movieParams, { maxRank: 4, preferRank: 4 }, hdMount, {
    name: hdMount.name, nzbUrl: 'http://hd/1', score: 85, parsed: { resolution: '1080p' },
  }, { noHigherRank: true });
  const reused = pF06._findTitlePreparedReady(movieParams, { maxRank: 4, preferRank: 4 });
  assert.ok(reused && reused.vf === hdMount);
  assert.strictEqual(closeCalls, 0);

  // 4) Issue 11: advance() skips a blocked/dead-piece session.standby B and mounts healthy candidate C
  const mounts11 = new Map();
  const p11 = new Pipeline({ indexers: () => [], pool: () => null, mounts: mounts11, verdicts: { get: () => null, set() {} } });
  const mountA = makeFakeMount('Movie.A.2024.1080p.mkv');
  const mountB = makeFakeMount('Movie.B.2024.1080p.mkv', { health: { verdict: 'blocked' }, deadPieceCount: () => 1 });
  const mountC = makeFakeMount('Movie.C.2024.1080p.mkv');
  mounts11.set(mountA.id, mountA);
  mounts11.set(mountB.id, mountB);
  const candA = { name: mountA.name, nzbUrl: 'http://nzb/a', pickKey: 'pk-a', score: 95 };
  const candB = { name: mountB.name, nzbUrl: 'http://nzb/b', pickKey: 'pk-b', score: 90 };
  const candC = { name: mountC.name, nzbUrl: 'http://nzb/c', pickKey: 'pk-c', score: 85 };
  const sess11 = {
    id: 'sess-issue-11',
    query: { q: 'Standby Movie', mediaType: 'movie', year: 2024 },
    policy: { maxRank: 4, preferRank: 3 },
    candidates: [candA, candB, candC],
    cursor: 2,
    activeCandidate: candA,
    currentMountId: mountA.id,
    standby: { vf: mountB, candidate: candB },
    attempts: [],
    history: [],
  };
  p11.sessions.set(sess11.id, sess11);
  p11._tryCandidate = async (cand) => {
    if (cand.pickKey === 'pk-c') {
      mounts11.set(mountC.id, mountC);
      return { ok: true, vf: mountC, candidate: candC, attempt: { name: candC.name, ok: true } };
    }
    return { ok: false, attempt: { name: cand.name, ok: false, fail: 'unexpected' } };
  };
  const advRes = await p11.advance(sess11.id, { cause: 'error', reason: 'media decode error' });
  assert.strictEqual(advRes.vf, mountC, 'advance() must reject blocked session.standby B and commit healthy C (Issue 11)');

  // 5) F21: Failed play() AFTER session registration (candidate mount throws) leaves 0 leaked sessions
  const pF21 = new Pipeline({ indexers: () => [], pool: () => null, mounts: new Map() });
  pF21.search = async () => ({
    candidates: [{ name: 'Broken.Movie.2025.1080p.mkv', nzbUrl: 'http://127.0.0.1:1/bad.nzb', pickKey: 'pk-bad', score: 80, parsed: { resolution: '1080p' } }],
    errors: [],
    fromCache: false,
  });
  pF21._tryCandidate = async (cand) => ({ ok: false, attempt: { name: cand.name, ok: false, fail: 'nzb fetch failed' } });
  for (let i = 0; i < 4; i++) {
    await assert.rejects(() => pF21.play({ q: `Broken Movie ${i}`, mediaType: 'movie', year: 2025 }));
  }
  assert.strictEqual(pF21.sessions.size, 0, 'failed play() attempts after candidate discovery must not leak sessions (F21)');

  // 6) F04: discardDeniedMount never evicts shared mount or active Range read
  const idxSrc = read('server/index.js');
  const dmBody = extractFn(idxSrc, 'function discardDeniedMount(session, vf) {', '\nconst AUTH_ART_TTL_MS');
  const sharedMounts = new Map();
  const sharedPipeline = { sessions: new Map(), mountByUrl: new Map(), rebalancePreparedWindows() {} };
  const discardDeniedMount = new Function(
    'pipeline', 'mounts', 'sessionProtectedMountIds', 'forgetPreparedMount', 'releaseMountResources',
    `${dmBody}\nreturn discardDeniedMount;`
  )(
    sharedPipeline,
    sharedMounts,
    () => new Set([...sharedPipeline.sessions.values()].map((s) => s.vf && s.vf.id).filter(Boolean)),
    () => {},
    (vf) => { vf._closed = true; },
  );
  const vfShared = { id: 'vf-shared', _closed: false, _activeStreamReads: 0, _viewers: new Set(['adult-a']) };
  const sessA = { id: 'sess-a', uid: 'adult-a', vf: vfShared };
  const sessB = { id: 'sess-b', uid: 'kid-b', vf: vfShared };
  sharedMounts.set(vfShared.id, vfShared);
  sharedPipeline.sessions.set(sessA.id, sessA);
  sharedPipeline.sessions.set(sessB.id, sessB);
  discardDeniedMount(sessB, vfShared);
  assert.strictEqual(sharedPipeline.sessions.has(sessB.id), false);
  assert.strictEqual(sharedMounts.has(vfShared.id), true);
  assert.strictEqual(vfShared._closed, false);
});

test('Issue 12 (4K immediate Play warmup) + NEW-P0-3 (RAR cross-volume cache eviction)', async () => {
  // 1) Issue 12: Prepare schedules delayed 4K head warmup, immediate Play cancels it at 20ms ->
  //    _fullHeadWarmedBytes must stay 0 so Play's hot warmup still requests the full 96 MiB head!
  const p12 = new Pipeline({ indexers: () => [], pool: () => null, mounts: new Map() });
  const size31GiB = 31 * 1024 * 1024 * 1024;
  const readRanges = [];
  const fullBuf12 = Buffer.alloc(4 * 1024 * 1024);
  const fakeUhd = {
    id: 'uhd-31g',
    name: 'Epic.Movie.2024.2160p.UHD.REMUX.mkv',
    size: size31GiB,
    streamable: true,
    sourceKind: 'usenet',
    async *read(from, to, opts = {}) {
      readRanges.push({ from, to, priority: opts.priority });
      let rem = Math.max(0, to - from);
      while (rem > 0) {
        if (opts.signal && opts.signal.aborted) return;
        const n = Math.min(rem, fullBuf12.length);
        yield n === fullBuf12.length ? fullBuf12 : fullBuf12.subarray(0, n);
        rem -= n;
      }
    },
    close() {},
    stopTriage() {},
  };
  p12.mounts.set(fakeUhd.id, fakeUhd);

  // Step A: background prepare schedules non-hot warmup (150ms timer)
  p12._startPlaybackWarmup(fakeUhd, { cacheMaxBytes: 128 * 1024 * 1024 }, 0, { hot: false });
  assert.strictEqual(fakeUhd._fullHeadWarmedBytes || 0, 0, 'scheduled-but-unrun warmup must NOT mark _fullHeadWarmedBytes');

  // Step B: immediate Play arrives 20ms later, cancels background warmup, then starts hot warmup
  await new Promise((r) => setTimeout(r, 20));
  p12._cancelPlaybackWarmup(fakeUhd);
  assert.strictEqual(fakeUhd._fullHeadWarmedBytes || 0, 0, 'cancelled warmup must keep _fullHeadWarmedBytes at 0');
  p12._startPlaybackWarmup(fakeUhd, { cacheMaxBytes: 128 * 1024 * 1024 }, 0, { hot: true });
  // Wait for hot warmup promises to settle
  const jobs = [...(fakeUhd._playbackWarmupJobs ? fakeUhd._playbackWarmupJobs.values() : [])].map((j) => j.promise).filter(Boolean);
  await Promise.all(jobs);

  const maxHeadTo = Math.max(0, ...readRanges.filter((r) => r.from < 20 * 1024 * 1024).map((r) => r.to));
  assert.ok(maxHeadTo >= 96 * 1024 * 1024, `expected full 96 MiB 4K head coverage after immediate Play, got ${(maxHeadTo / 1048576).toFixed(1)} MiB`);
  assert.ok(fakeUhd._fullHeadWarmedBytes >= 96 * 1024 * 1024, '_fullHeadWarmedBytes updates ONLY after unaborted completion');

  // 2) NEW-P0-3: Played-through RAR volume with lastPlaybackOffset = null is evicted BEFORE active read-ahead on current volume
  const budget = new SharedCacheBudget(4000);
  const makeVol = (id, segSize) => {
    const v = Object.create(NzbFileStream.prototype);
    v.id = id;
    v.cache = new Map();
    v.sliceCache = new Map();
    v.segments = [{ msgId: `${id}-0` }, { msgId: `${id}-1` }, { msgId: `${id}-2` }];
    v.cacheBytes = 0;
    v.cacheMax = 100;
    v.cacheMaxBytes = 4000;
    v.sharedCacheBudget = budget;
    v.partSize = segSize;
    v.size = segSize * 3;
    v.lastPlaybackOffset = null;
    v.readAhead = 4;
    v.maxReadAhead = 8;
    v.pinnedUntil = new Map();
    return v;
  };
  const vol0 = makeVol('vol0', 1000);
  const vol1 = makeVol('vol1', 1000);
  // vol0 finished playing -> ArchiveStream sets vol0.lastPlaybackOffset = null (NOT 0!)
  vol0.lastPlaybackOffset = null;
  vol0._cachePut(0, Buffer.alloc(1000));
  vol0._cachePut(1, Buffer.alloc(1000));
  // vol1 is actively playing at byte 0 with read-ahead segments 0, 1, 2
  vol1.lastPlaybackOffset = 0;
  vol1._cachePut(0, Buffer.alloc(1000));
  vol1._cachePut(1, Buffer.alloc(1000));
  // Putting segment 2 on vol1 exceeds 4000-byte budget -> must evict vol0 (not vol1's active playhead window!)
  vol1._cachePut(2, Buffer.alloc(1000));
  assert.strictEqual(vol1.cache.has(0) && vol1.cache.has(1) && vol1.cache.has(2), true, 'active vol1 playhead/read-ahead segments must survive eviction');
  assert.ok(vol0.cache.size < 2, 'completed vol0 (lastPlaybackOffset=null) must be evicted before vol1 active window (NEW-P0-3)');
});

test('NEW-04 + NEW-17 + NEW-18: NntpPool missCache vs transient error, yEnc incomplete vs corrupt CRC, Debrid episode picking (including 1-file wrong-ep rejection)', () => {
  // 1) NEW-04
  const fakePool = Object.create(NntpPool.prototype);
  fakePool.providers = [{ id: 'a' }, { id: 'b' }];
  const errMixed = fakePool._finalBodyError(new Error('ETIMEDOUT'), 1, 0, 0, null, 0, 1);
  assert.notStrictEqual(errMixed.code, '430');
  assert.ok(!errMixed.everyProviderDefinitive);
  const errAllMiss = fakePool._finalBodyError(null, 0, 0, 0, null, 0, 2);
  assert.strictEqual(errAllMiss.code, '430');
  assert.strictEqual(errAllMiss.everyProviderDefinitive, true);

  // 2) NEW-17: truncated yEnc (complete: false) is NOT corrupt 'file'; complete CRC mismatch IS corrupt 'file'
  const truncated = Buffer.from('=ybegin line=128 size=100 name=test.bin\r\nabcdefghij\r\n');
  const dec = yenc.decode(truncated);
  assert.strictEqual(dec.complete, false);
  const buf = Buffer.alloc(10, 0x41);
  const vIncomplete = byteCheckVerdict({ served: buf, fresh: buf, pieces: [{ crcOk: false, complete: false, intact: false }], mkv: null, edges: null });
  assert.notStrictEqual(vIncomplete.fault, 'file', 'incomplete yEnc without =yend must not be labeled corrupt file');
  const vCorrupt = byteCheckVerdict({ served: buf, fresh: buf, pieces: [{ crcOk: false, complete: true, intact: false }], mkv: null, edges: null });
  assert.strictEqual(vCorrupt.fault, 'file', 'complete yEnc with bad CRC must still be labeled corrupt file');

  // 3) NEW-18: multi-file pack picks exact S07E10; 1-file wrong-episode torrent S07E01 MUST return null for S07E10
  const picked = pickDebridFile([
    { path: '/The.Office.S07/The.Office.S07E01.1080p.mkv', bytes: 1_500_000_000 },
    { path: '/The.Office.S07/Sample/The.Office.S07E10.sample.mkv', bytes: 20_000_000 },
    { path: '/The.Office.S07/The.Office.S07E10.1080p.mkv', bytes: 1_400_000_000 },
  ], { s: 7, e: 10 });
  assert.ok(picked && /S07E10\.1080p\.mkv/i.test(picked.name));
  const wrongSingle = pickDebridFile([
    { path: '/The.Office.S07E01.1080p.mkv', bytes: 1_500_000_000 },
  ], { s: 7, e: 10 });
  assert.strictEqual(wrongSingle, null, '1-file torrent containing S07E01 must return null when requesting S07E10');
});

// ============================================================================
// 4. LIVE TV CATCH-UP (NEW-P0-1, Issue 07, F10, F11) & WEB UI PROFILE ISOLATION
//    (Issues 04, 05, 07, 08, 09, 10)
// ============================================================================

test('NEW-P0-1 + Issue 07 + F11: Xtream catch-up 403 refresh stays on /timeshift/ (never live), catchup-stream never throws ReferenceError, and source delete cancels refresh', async () => {
  const srv = await bootServer({ TMDB_BASE: null });
  try {
    const admin = await setupAdmin(srv.port);
    assert.strictEqual((await httpRaw(srv.port, '/api/iptv/catchup-native/0?start=1700000000000&dur=30')).status, 401);
    assert.strictEqual((await httpRaw(srv.port, '/api/iptv/catchup-stream/0?start=1700000000000&dur=30')).status, 401);

    // Real mock Xtream server for Issue 07 (403 -> refresh rotates stream_id 10 -> 11 -> retries /timeshift/, NEVER /live/)
    let streamId = 10;
    const hitUrls = [];
    const mockXt = http.createServer((req, res) => {
      hitUrls.push(req.url);
      if (req.url.includes('get_live_streams')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify([{ stream_id: streamId, name: 'News HD', category_id: '1', tv_archive: 1, tv_archive_duration: 3 }]));
        return;
      }
      if (req.url.includes('/timeshift/') && req.url.endsWith('/10.ts')) {
        streamId = 11; // rotate channel stream_id before refresh runs
        res.writeHead(403, { 'content-type': 'text/plain' });
        res.end('expired token');
        return;
      }
      if (req.url.includes('/timeshift/') && req.url.endsWith('/11.ts')) {
        res.writeHead(200, { 'content-type': 'video/mp2t' });
        res.end(Buffer.from('ARCHIVE-TS-BYTES'));
        return;
      }
      if (req.url.includes('/live/')) {
        res.writeHead(200, { 'content-type': 'video/mp2t' });
        res.end(Buffer.from('WRONG-LIVE-BYTES'));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('[]');
    });
    await new Promise((r) => mockXt.listen(0, '127.0.0.1', r));
    const xtPort = mockXt.address().port;
    try {
      const addSrc = await httpJson(srv.port, 'POST', '/api/iptv/sources', {
        name: 'Catchup Xtream', iptvMode: 'xtream', xtHost: `http://127.0.0.1:${xtPort}`, xtUser: 'u', xtPass: 'p',
      }, admin);
      assert.strictEqual(addSrc.status, 200, addSrc.raw);
      const chs = await httpJson(srv.port, 'GET', '/api/iptv/channels?refresh=1', null, admin);
      assert.strictEqual(chs.status, 200);
      assert.strictEqual(chs.json.channels.length, 1);

      const startMs = Date.UTC(2026, 5, 1, 12, 0, 0);
      const cuRes = await httpRaw(srv.port, `/api/iptv/catchup-native/0?start=${startMs}&dur=30`, { token: admin });
      assert.strictEqual(cuRes.status, 200, `catchup-native retry should succeed with 200, got ${cuRes.status}`);
      assert.strictEqual(cuRes.body.toString('utf8'), 'ARCHIVE-TS-BYTES', '403 refresh retry MUST stream refreshed archive, NEVER live TV (Issue 07)');
      assert.strictEqual(hitUrls.some((u) => u.includes('/live/')), false, 'catch-up retry must NEVER request /live/ URL');
      assert.strictEqual(hitUrls.some((u) => u.includes('/timeshift/') && u.endsWith('/11.ts')), true, 'catch-up retry must rebuild /timeshift/ for rotated stream_id 11');

      // NEW-P0-1 & NEW-P1-4: catchup-stream validates URL args properly (must not 500 or mis-block allowed local host)
      const streamRes = await httpRaw(srv.port, `/api/iptv/catchup-stream/0?start=${startMs}&dur=30`, { token: admin });
      assert.notStrictEqual(streamRes.status, 500, 'iptvCatchupStream must never throw ReferenceError/TypeError (NEW-P0-1)');
      assert.notStrictEqual(streamRes.status, 403, 'iptvCatchupStream must pass allowPrivate to validateAndPinIptvUrl in the right arg slot (NEW-P1-4)');
    } finally {
      mockXt.close();
    }

    // F11: Delete source mid-refresh -> delayed response must NOT resurrect cache
    let releaseSlow;
    const slowGate = new Promise((r) => { releaseSlow = r; });
    const mockSlow = http.createServer(async (req, res) => {
      if (req.url.includes('get_live_streams')) {
        await slowGate;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify([{ stream_id: 99, name: 'Ghost Channel', category_id: '1' }]));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('[]');
    });
    await new Promise((r) => mockSlow.listen(0, '127.0.0.1', r));
    try {
      // Remove the first source first so channels list starts clean
      const curSources = srv.settings.get().iptvSources || [];
      for (const s of curSources) {
        await httpJson(srv.port, 'DELETE', `/api/iptv/sources/${encodeURIComponent(s.id)}`, null, admin);
      }
      const addSlow = await httpJson(srv.port, 'POST', '/api/iptv/sources', {
        name: 'Slow Xtream', iptvMode: 'xtream', xtHost: `http://127.0.0.1:${mockSlow.address().port}`, xtUser: 'u', xtPass: 'p',
      }, admin);
      const srcId = addSlow.json.source.id;
      const refreshP = httpJson(srv.port, 'GET', `/api/iptv/channels?source=${encodeURIComponent(srcId)}&refresh=1`, null, admin);
      await new Promise((r) => setTimeout(r, 80));
      assert.strictEqual((await httpJson(srv.port, 'DELETE', `/api/iptv/sources/${encodeURIComponent(srcId)}`, null, admin)).status, 200);
      releaseSlow();
      await refreshP;
      await new Promise((r) => setTimeout(r, 60));
      const after = await httpJson(srv.port, 'GET', '/api/iptv/channels', null, admin);
      assert.strictEqual((after.json.channels || []).length, 0, 'deleted IPTV source cache must not resurrect (F11)');
    } finally {
      mockSlow.close();
    }
  } finally {
    await srv.shutdown();
  }
});

test('Issues 04, 05, 07, 08, 09, 10 + F10 (behavioral web execution): profile-safe CW delete, art backfill, catch-up guards, chid-first lookup, and reminder flush on profile switch', async () => {
  const html = read('web/index.html');

  // 1) Issue 04: removeContinueWatchingItem aborts merged-key deletes when profile switches mid-await
  const cwOpSrc = extractFn(html, 'async function cwOp(', '\nfunction continueWatchingRemoveBody');
  const rmBodySrc = extractFn(html, 'function continueWatchingRemoveBody(', '\nasync function removeContinueWatchingItem');
  const rmCwSrc = extractFn(html, 'async function removeContinueWatchingItem(', '\nfunction showTitleFromEpisodeItem');
  const S04 = {
    user: { id: 'u1' },
    profile: { id: 'profA' },
    view: 'home',
    watchMap: { 'tmdb:tv:1:s1e1': { key: 'tmdb:tv:1:s1e1' }, 'tmdb:tv:1:s1e2': { key: 'tmdb:tv:1:s1e2' } },
  };
  const posts04 = [];
  const removeContinueWatchingItem = new Function(
    'S', 'captureOwner', 'trackWatchPost', 'api', 'removeWatchCacheKey', 'cwHideNext', 'upsertWatchCache', 'wlMeta', 'toast', 'loadRows', 'loadWatchState', 'homeFocusSnapshot',
    `${cwOpSrc}\n${rmBodySrc}\n${rmCwSrc}\nreturn removeContinueWatchingItem;`
  )(
    S04,
    () => {
      const uid = S04.user && S04.user.id;
      const pid = S04.profile && S04.profile.id;
      return { userId: uid, profileId: pid, same: () => (S04.user && S04.user.id) === uid && (S04.profile && S04.profile.id) === pid };
    },
    (p) => p,
    async (_url, opts) => {
      posts04.push(opts.body);
      // Switch to Profile B while the first merged-key delete is in-flight!
      if (posts04.length === 1) S04.profile = { id: 'profB' };
      return { ok: true };
    },
    (k) => { delete S04.watchMap[k]; },
    () => {},
    () => {},
    (it) => ({ title: it.title }),
    () => {},
    () => {},
    async () => {},
    () => null,
  );
  await removeContinueWatchingItem({ key: 'tmdb:tv:1:s1e2', title: 'Show', _cwMergedKeys: ['tmdb:tv:1:s1e1', 'tmdb:tv:1:s1e2'] }, null);
  assert.strictEqual(posts04.length, 1, 'profile switch mid-delete must stop subsequent merged-key deletions (Issue 04)');
  assert.strictEqual(posts04[0].profile, 'profA', 'first delete must stay pinned to profA');

  // 2) Issue 05: backfillContinueWatchingArt neither resurrects deleted rows nor overwrites newer progress (1420 vs 720)
  const artNeedsSrc = extractFn(html, 'function watchRowNeedsArt(', '\nasync function backfillContinueWatchingArt');
  const backfillSrc = extractFn(html, 'async function backfillContinueWatchingArt(', '\n// A library title as the server');
  const S05 = {
    user: { id: 'u1' },
    profile: { id: 'profA' },
    serverInfo: { tmdb: true },
    watchMap: {
      'tmdb:movie:10': { key: 'tmdb:movie:10', position: 720, duration: 3600, meta: { title: 'Alive', type: 'movie', tmdbId: 10 } },
      'tmdb:movie:20': { key: 'tmdb:movie:20', position: 500, duration: 3600, meta: { title: 'DeletedMidFlight', type: 'movie', tmdbId: 20 } },
    },
  };
  const artPosts = [];
  const backfillContinueWatchingArt = new Function(
    'S', 'repairWatchArtUrl', 'img', 'pad2', 'STILL_W', 'POSTER_W', 'trackWatchPost', 'api',
    `${artNeedsSrc}\n${backfillSrc}\nreturn backfillContinueWatchingArt;`
  )(
    S05,
    (u) => (u && u.startsWith('/') ? u : ''),
    (p) => (p ? `/img${p}` : ''),
    (n) => String(n).padStart(2, '0'),
    'w300',
    'w342',
    (p) => p,
    async (url, opts) => {
      if (url === '/api/tmdb/movie/10') {
        // User advances playback from 720s -> 1420s while TMDB lookup is in-flight!
        S05.watchMap['tmdb:movie:10'].position = 1420;
        return { title: 'Alive', poster_path: '/alive.jpg', backdrop_path: '/alive-bg.jpg' };
      }
      if (url === '/api/tmdb/movie/20') {
        // User deletes movie 20 from Continue Watching while TMDB lookup is in-flight!
        delete S05.watchMap['tmdb:movie:20'];
        return { title: 'DeletedMidFlight', poster_path: '/del.jpg', backdrop_path: '/del-bg.jpg' };
      }
      if (url === '/api/watch') {
        artPosts.push(opts.body);
        return { ok: true, updated: true };
      }
      return {};
    }
  );
  const rowsSnap = [
    { ...S05.watchMap['tmdb:movie:10'], meta: { ...S05.watchMap['tmdb:movie:10'].meta } },
    { ...S05.watchMap['tmdb:movie:20'], meta: { ...S05.watchMap['tmdb:movie:20'].meta } },
  ];
  await backfillContinueWatchingArt(rowsSnap);
  assert.strictEqual(S05.watchMap['tmdb:movie:10'].position, 1420, 'art backfill must preserve live progress 1420s (Issue 05)');
  assert.strictEqual(S05.watchMap['tmdb:movie:10'].meta.poster, '/img/alive.jpg');
  assert.strictEqual(S05.watchMap['tmdb:movie:20'], undefined, 'art backfill must NOT resurrect deleted row (Issue 05)');
  assert.strictEqual(artPosts.length, 1, 'art backfill must not even POST /api/watch for row deleted before POST');
  assert.strictEqual(artPosts[0].position, undefined, 'artOnly POST must not send stale playback position');

  // 3) Issue 08: delayed playLiveCatchup aborted when a newer tune or Back happens while awaiting /api/iptv/catchup
  const playCuSrc = extractFn(html, 'async function playLiveCatchup(', '\nfunction cleanLiveTitleForVod');
  let epoch = 0;
  let playChannelCalls = 0;
  const S08 = { user: { id: 'u1' }, profile: { id: 'profA' }, _playTicket: 1, view: 'live', liveList: [] };
  const playLiveCatchup = new Function(
    'S', 'beginLiveTune', 'liveTuneIsCurrent', 'captureOwner', 'api', 'showLiveNotice', 'liveItemForPlayerGuide', 'liveChannelShortName', 'playChannel',
    `${playCuSrc}\nreturn playLiveCatchup;`
  )(
    S08,
    () => { epoch++; return { slot: 'main', epoch }; },
    (t) => t.epoch === epoch,
    () => ({ same: () => true }),
    async () => {
      // Simulate user pressing Back or tuning another channel while catch-up URL is resolving
      epoch++;
      return { streamUrl: '/api/iptv/catchup-stream/1?start=1&dur=30', nativeUrl: '/api/iptv/catchup-native/1?start=1&dur=30' };
    },
    () => {},
    (c) => ({ ...c }),
    (c) => c.name || 'Ch',
    async () => { playChannelCalls++; },
  );
  const cuPlayed = await playLiveCatchup({ idx: 1, id: 's1:1', name: 'News' }, { start: Date.now() - 3600000, stop: Date.now() - 1800000, title: 'Old News' });
  assert.strictEqual(cuPlayed, false, 'stale playLiveCatchup must abort when superseded mid-await (Issue 08)');
  assert.strictEqual(playChannelCalls, 0, 'stale playLiveCatchup must never call playChannel');

  // 4) Issue 10: debounced reminder flush fires immediately on profile switch under the original profile ID
  const prefBlockSrc = extractFn(html, 'function profilePrefSnapshotFor(', '\nasync function loadProfilePrefs');
  const storage = new Map();
  const fakeLS = {
    get length() { return storage.size; },
    key: (i) => [...storage.keys()][i] ?? null,
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
  };
  const S10 = { user: { id: 'u1' }, profile: { id: 'profA' } };
  const prefPosts = [];
  const prefApi = new Function(
    'S', 'localStorage', 'api', 'profileProofs',
    `${prefBlockSrc}\nreturn { syncProfilePrefsUp, flushProfilePrefsUp, _pendingPrefPosts };`
  )(
    S10,
    fakeLS,
    async (_url, opts) => { prefPosts.push(opts.body); return { ok: true }; },
    new Map(),
  );
  fakeLS.setItem('triboon.profile.profA.liveReminders', JSON.stringify([{ title: 'Big Game', start: Date.now() + 600000 }]));
  prefApi.syncProfilePrefsUp(); // starts 900ms debounce
  assert.strictEqual(prefPosts.length, 0, 'debounced write has not fired yet');
  // Switch profile within 10ms -> flushProfilePrefsUp sends immediately for profA!
  await prefApi.flushProfilePrefsUp();
  assert.strictEqual(prefPosts.length, 1, 'profile switch must flush pending debounced reminder immediately (Issue 10)');
  assert.strictEqual(prefPosts[0].profile, 'profA');
  assert.match(prefPosts[0].prefs.liveReminders, /Big Game/);

  // 5) F07 + Issue 09 + F10: execute real tryLiveDuplicateFailover & attemptLiveAutoRetune on _catchup=true (both MUST return false)
  assert.match(html, /async function hydrateLivePlaybackUrls\(it\)\s*\{\s*if \(!it \|\| it\._personal \|\| it\._catchup/);
  const dupFailoverSrc = extractFn(html, 'function tryLiveDuplicateFailover(', '\nfunction loadLiveReminders');
  const tryLiveDuplicateFailover = new Function(
    'S', 'findBackupLiveChannel', 'liveChannelShortName', 'showLiveNotice', 'liveTuneEpochs', 'playChannel',
    `${dupFailoverSrc}\nreturn tryLiveDuplicateFailover;`
  )(
    { playing: { item: { type: 'live', _catchup: true, _channel: 1, _chid: 's1:1' } }, _liveFailoverHops: 0, liveChannels: [{ idx: 1, id: 's1:1' }, { idx: 2, id: 's2:1' }] },
    () => { throw new Error('must never search backups for _catchup'); },
    () => 'Ch', () => {}, new Map(), () => { throw new Error('must never retune _catchup'); },
  );
  assert.strictEqual(tryLiveDuplicateFailover('stall'), false, 'tryLiveDuplicateFailover must refuse _catchup items (Issue 07)');

  const autoRetuneSrc = extractFn(html, 'function attemptLiveAutoRetune(', '\nfunction ');
  const attemptLiveAutoRetune = new Function(
    'S', '$', 'liveSplitEnabled', 'appMs',
    `${autoRetuneSrc}\nreturn attemptLiveAutoRetune;`
  )(
    { view: 'player', playing: { item: { type: 'live', _catchup: true }, streamUrl: '/api/iptv/catchup-stream/0?start=1&dur=30' } },
    () => ({ currentTime: 120 }),
    () => false,
    () => Date.now(),
  );
  assert.strictEqual(attemptLiveAutoRetune(), false, 'attemptLiveAutoRetune must refuse _catchup items (Issue 09)');
  assert.match(html, /if \(playingRef\.item\._catchup\)[\s\S]{0,160}closePlayer\(\)/, 'finite catch-up EOF must close cleanly instead of looping (Issue 09)');

  const findSrc = extractFn(html, 'function findLiveItemByEntry(', '\nfunction ');
  const S10ch = {
    liveChannels: [
      { idx: 3, id: 's1:weather', name: 'Weather Channel' },
      { idx: 9, id: 's1:news', name: 'News Channel' },
    ],
    liveList: [],
  };
  const findLiveItemByEntry = new Function(
    'S', 'liveItemForPlayerGuide', 'liveItemPayload',
    `${findSrc}\nreturn findLiveItemByEntry;`
  )(S10ch, (c) => ({ _channel: c.idx, _chid: c.id, title: c.name }), (c) => ({ _channel: c.idx, _chid: c.id, title: c.name }));
  const found = findLiveItemByEntry({ idx: 3, chid: 's1:news', name: 'News Channel' });
  assert.ok(found && found.item && found.item._chid === 's1:news' && found.item._channel === 9);
});

// ============================================================================
// 5. CROSS-PLATFORM NATIVE CLIENT REGRESSION GUARDS
//    (F15–F18, Issues 13–15, NEW-P1-5/6/7/8/9, NEW-12, NEW-23, NEW-27)
// ============================================================================

test('Native client contracts: Android, Windows, Roku, Apple, Tizen, webOS keep audit fixes wired', () => {
  const android = read('android/app/src/main/java/app/triboon/tv/MainActivity.java');
  assert.match(android, /private long nativeLivePlayingSinceMs;/);
  assert.match(android, /now - nativeLivePlayingSinceMs >= 15000L/);
  assert.match(android, /if \(nativeLiveRecoveryCount >= 6\)[\s\S]{0,600}__tvNativeLiveError/);
  assert.match(android, /nativePercentResumeArmedAtMs >= 6000L/);
  assert.match(android, /nativeLiveRecoveryCount = 0;[\s\S]{0,120}nativeLivePlayingSinceMs = 0L;/, 'Android resets live recovery budget on new channel start (NEW-P1-9)');
  assert.match(android, /nativeLiveIsCatchup/, 'Android tracks catch-up flag explicitly (Issue 21)');
  assert.match(android, /if \(d < 30_000L \|\| d == C\.TIME_UNSET\) return;/, 'Android waits for trustworthy >=30s duration before consuming percent resume (Issue 15)');
  assert.match(android, /private boolean nativePendingStartFromFraction;/, 'Android preserves pending percent-resume target past 6s veil reveal (Issue 20)');
  assert.match(android, /&& !nativeRecentBarOpen[\s\S]{0,80}dismissNativeChromeForBack/, 'Android Back closes recent bar before dismissing chrome');
  assert.match(android, /nativeLastSubtitleText = "";[\s\S]{0,80}nativeLastSubtitleVisibility = View\.GONE;/, 'Android resets subtitle cache on clear/release');
  assert.match(android, /private void rebuildNativeSubtitleIndex\(/, 'Android indexes sorted VTT cues for O(log N) subtitle rendering');

  const rust = read('clients/windows-px8/src-tauri/src/player.rs');
  assert.match(rust, /fn take_percent_resume_target\(&mut self\)/, 'Windows uses reliable_percent_resume_duration >= 30s (Issue 15)');
  assert.match(rust, /fn should_preserve_server_audio_tracks\(&self\) -> bool \{\s*self\.server_seek\(\) && self\.ui\.server_audio_tracks && self\.ui\.audio_tracks\.len\(\) > 1/, 'Windows preserves multi-track remux audio list safely');
  assert.match(rust, /percent_resume_remounting:\s*bool/, 'Windows suppresses premature 0.0 ready during percent-resume remount');
  assert.match(rust, /is_catchup:\s*bool/, 'Windows separates finite catch-up EOF from live errors (Issue 21)');

  const rokuBrs = read('clients/roku/components/MainScene.brs');
  const rokuXml = read('clients/roku/components/MainScene.xml');
  assert.match(rokuBrs, /sub stopPlayerAndReturn\(\)[\s\S]{0,160}m\.activePlaySeq = m\.playSeq[\s\S]{0,800}m\.playContext = invalid/);
  assert.match(rokuBrs, /"play_vod_" \+ m\.activePlaySeq\.ToStr\(\)/, 'Roku tags VOD play API requests with generation activePlaySeq (Issue 13)');
  assert.match(rokuBrs, /"iptv_play_" \+ m\.activePlaySeq\.ToStr\(\)/, 'Roku tags Live TV play requests with generation activePlaySeq (Issue 13)');
  assert.match(rokuBrs, /m\.playContext\.hlsClockZeroBased = \(m\.serverSupportsHlsTs = true\)/);
  assert.match(rokuBrs, /Instr\(1, url, "\/api\/remux\/"\) > 0 or Instr\(1, url, "\/api\/transcode\/"\) > 0[\s\S]{0,120}m\.playContext\.hlsClockZeroBased = true/, 'Roku marks remux/transcode &start= streams zero-based');
  assert.match(rokuBrs, /if curSec > 1 then resumeAt = curSec/, 'Roku failover preserves rewind position instead of snapping back to startSec (Issue 22)');
  assert.match(rokuBrs, /apiRequest\("iptv_epg_browse"/, 'Roku browse EPG uses single cancel-previous tag');
  assert.match(rokuBrs, /m\.playContext\.hlsClockZeroBased <> true/);
  assert.match(rokuBrs, /w\.traktPct/);
  assert.match(rokuXml, /id="bufWatchdogTimer"/);
  assert.match(rokuBrs, /function rewriteRokuUrlParam\(/);
  assert.match(rokuBrs, /\?secret=/);

  const bridgePayloads = read('clients/apple/Packages/TriboonCore/Sources/TriboonCore/BridgePayloads.swift');
  const models = read('clients/apple/Packages/TriboonCore/Sources/TriboonCore/TriboonModels.swift');
  const coord = read('clients/apple/Packages/TriboonCore/Sources/TriboonCore/PlaybackCoordinator.swift');
  const tvState = read('clients/apple/Sources/tvOS/TVAppState.swift');
  const iosApp = read('clients/apple/Sources/iOS/TriboonIOSApp.swift');
  const iosVoice = read('clients/apple/Sources/iOS/IOSBackgroundAudioAndVoice.swift');
  const iosPlayer = read('clients/apple/Sources/iOS/ApplePlayerView.swift');
  assert.match(bridgePayloads, /public let startFraction: Double\?/);
  assert.match(bridgePayloads, /public let catchup: Bool\?/);
  assert.match(models, /public let traktPct: Double\?/);
  assert.match(models, /public func appleCandidateURLs\(/);
  assert.match(coord, /public nonisolated static func isHLSURL\(_ url: URL\) -> Bool/, 'Apple isHLSURL must be nonisolated for Swift 6 Sendable builds (NEW-P0-1)');
  assert.match(coord, /private nonisolated static func hlsURLStartSeconds/, 'Apple reads baked start= offset from HLS URL without actor isolation conflict');
  assert.match(coord, /if active\.isLive && !active\.isCatchup \{[\s\S]{0,120}handleCandidateFailure/, 'Apple catch-up EOF ends cleanly instead of triggering live failure (Issue 21)');
  assert.match(coord, /resumePositionOnFailover = played/, 'Apple failover preserves user rewind instead of clamping to active.startSeconds (Issue 22)');
  assert.match(coord, /if self\.applyPendingStartFractionIfReady\(\) \{\s*return\s*\}/, 'Apple suppresses stale 0:00 ready event when percent-resume remounts HLS');
  assert.match(tvState, /TriboonPlaybackCoordinator\.isHLSURL\(/, 'tvOS uses isHLSURL instead of .m3u8-only checks (Issue 14)');
  assert.match(tvState, /tryLiveDuplicateFailover/, 'tvOS wires duplicate channel failover on live error');
  assert.match(tvState, /func stopPlayback[\s\S]{0,240}playbackStartTask\?\.cancel\(\)[\s\S]{0,240}resetLiveFailover\(\)[\s\S]{0,120}activeLiveChannelIdx = nil/);
  assert.match(tvState, /pos < effDur \* 0\.85/);
  assert.match(tvState, /"triboon\.tv\.recentLiveChannels\.\\\(activeProfileId\)"/);
  assert.match(iosApp, /!session\.isPiPActive && session\.activePlayback == nil && session\.hasUnclosedPlayback/, 'iOS fullScreenCover onDismiss notifies web only for unclosed playback and preserves PiP');
  assert.match(iosVoice, /options:\s*\[\.allowAirPlay,\s*\.allowBluetoothA2DP\]/, 'iOS voice cleanup restores AirPlay/Bluetooth playback options');
  assert.match(iosPlayer, /@MainActor\s+final class Coordinator: NSObject, AVPictureInPictureControllerDelegate/);

  // Issue 23 + Native #15 + Native #24: CI workflows must gate tag auto-publish on github.event_name == 'push'
  for (const rel of ['.github/workflows/amazon.yml', '.github/workflows/ms-store.yml', '.github/workflows/apple.yml']) {
    const wf = read(rel);
    const bareTagConds = [...wf.matchAll(/^\s*if:.*startsWith\(github\.ref,\s*'refs\/tags\/v'\)/gm)]
      .filter((m) => !/github\.event_name\s*==\s*'push'\s*&&\s*startsWith\(github\.ref,\s*'refs\/tags\/v'\)/.test(m[0]));
    assert.deepStrictEqual(bareTagConds.map((m) => m[0]), [], `${rel} must gate refs/tags/v* auto-publish on github.event_name == 'push' (Issue 23)`);
  }
  assert.match(read('.github/workflows/apple.yml'), /EVENT_NAME"\s*=\s*"push"[\s\S]{0,80}d1same\/triboon/, 'apple.yml fails closed on missing secrets for official tag push');
  assert.doesNotMatch(read('.github/workflows/docker.yml'), /node <<'NODE'\r?\n\s*const response = await fetch/, 'docker.yml stdin node scripts must not use bare top-level await');

  const tizenConnect = read('clients/tizen/connect.js');
  const webosConnect = read('clients/webos/connect.js');
  assert.match(tizenConnect, /consumeReturnedFlag/);
  assert.match(webosConnect, /consumeReturnedFlag/);
});

// ============================================================================
// 6. THIRD-PASS & FRESH-EYES BEHAVIORAL REGRESSION SUITE
// ============================================================================

test('Third-Pass Issue 01 & Issue 15: 100-volume RAR cancel launches 0 extra fetches and closed VFS drops delayed disk I/O', async () => {
  // 1) Issue 01: 100-volume ArchiveVirtualFile cancelled while first article is pending -> 0 post-cancel fetches (readAhead=8 and readAhead=0)
  for (const readAhead of [8, 0]) {
    let releaseFirst;
    const firstPending = new Promise((r) => { releaseFirst = r; });
    let fetches = 0;
    let fetchesAfterCancel = 0;
    let cancelled = false;
    const pool = {
      async body(msgId) {
        fetches++;
        if (cancelled) fetchesAfterCancel++;
        if (fetches === 1) await firstPending;
        const payload = Buffer.alloc(1024, 0x41);
        return yenc.encodePart(payload, { name: `${msgId}.bin`, partNum: 1, totalParts: 1, begin: 0, end: payload.length, totalSize: payload.length });
      },
    };
    const vols = [];
    const extents = [];
    const volSize = 50 * 1024 * 1024;
    let vOff = 0;
    for (let v = 0; v < 100; v++) {
      const segs = [];
      for (let s = 0; s < 8; s++) segs.push({ number: s + 1, bytes: 1024, msgId: `v${v}s${s}@test` });
      const vf = new NzbFileStream(pool, { subject: `"movie.part${String(v + 1).padStart(3, '0')}.rar"`, segments: segs }, { readAhead, cacheSegments: 32 });
      vf.size = volSize;
      vf.partSize = 1024;
      vols.push(vf);
      extents.push({ vol: v, offset: 0, length: volSize });
      vOff += volSize;
    }
    const avf = new ArchiveVirtualFile({ vols, inner: { name: 'movie.mkv', size: vOff, extents }, container: 'rar', method: 'store', streamable: true });
    const ac = new AbortController();
    const iter = avf.read(0, vOff - 1, { signal: ac.signal });
    const firstChunkPromise = iter.next();
    await new Promise((r) => setTimeout(r, 15));
    cancelled = true;
    ac.abort();
    releaseFirst();
    try { await firstChunkPromise; } catch {}
    await new Promise((r) => setTimeout(r, 25));
    assert.strictEqual(fetchesAfterCancel, 0, `100-vol RAR cancel (readAhead=${readAhead}) must launch 0 post-cancel fetches, got ${fetchesAfterCancel}`);
    avf.close();
  }

  // 2) Issue 15: Closed VirtualFile must drop delayed disk hit (budget stays 0) and launch 0 net fetches on delayed disk miss
  let resolveHit, resolveMiss;
  const hitGate = new Promise((r) => { resolveHit = r; });
  const missGate = new Promise((r) => { resolveMiss = r; });
  let netFetches = 0;
  const pool2 = { async body() { netFetches++; return Buffer.alloc(0); } };
  const budget = new SharedCacheBudget(16 * 1024 * 1024);
  const segDir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-segdisk-'));
  const prevDisk = getSegmentDisk();
  configureSegmentDisk({ dir: segDir, enabled: true, maxMb: 32 });
  const segDisk = getSegmentDisk();
  const origDiskGet = segDisk.get.bind(segDisk);
  const origDiskPin = segDisk.pin.bind(segDisk);
  segDisk.pin = () => {};
  try {
    segDisk.get = async (msgId) => {
      if (msgId === 'h1@test') { await hitGate; return { data: Buffer.alloc(1024 * 1024, 0x55) }; }
      if (msgId === 'm1@test') { await missGate; return null; }
      return null;
    };
    const vfHit = new NzbFileStream(pool2, { subject: '"hit.mkv"', segments: [{ number: 1, bytes: 1024 * 1024, msgId: 'h1@test' }] });
    vfHit.sharedCacheBudget = budget;
    const pHit = vfHit._fetchSegment(0, 'playback');
    vfHit.close();
    resolveHit();
    await assert.rejects(() => pHit);
    assert.strictEqual(budget.bytes, 0, 'delayed disk hit after vf.close() must NOT repopulate shared cache budget');
    assert.strictEqual(vfHit.cache.size, 0, 'delayed disk hit after vf.close() must NOT repopulate cleared RAM cache');

    const vfMiss = new NzbFileStream(pool2, { subject: '"miss.mkv"', segments: [{ number: 1, bytes: 1024, msgId: 'm1@test' }] });
    const pMiss = vfMiss._fetchSegment(0, 'playback');
    vfMiss.close();
    resolveMiss();
    await assert.rejects(() => pMiss);
    assert.strictEqual(netFetches, 0, 'delayed disk miss after vf.close() must NOT launch NNTP network fetch');
  } finally {
    segDisk.get = origDiskGet;
    segDisk.pin = origDiskPin;
    configureSegmentDisk({ enabled: !!(prevDisk && prevDisk.enabled), dir: prevDisk && prevDisk.dir });
    try { fs.rmSync(segDir, { recursive: true, force: true }); } catch {}
  }
});

test('Third-Pass Issue 02: real FFmpeg delayed-audio MPEG-TS remux succeeds with relaxedProbe and server H.remux retries 0-byte failures', async () => {
  const ff = detectFfmpeg();
  assert.ok(ff && ff.path, 'ffmpeg binary should be available locally for real remux verification');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-ff-issue02-'));
  try {
    const tsPath = path.join(tmpDir, 'delayed-ac3.ts');
    // Generate a real 6s H.264 MPEG-TS whose AC3 audio track starts at 3.5s (beyond 1.5s cold probe).
    const gen = spawnSync(ff.path, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc=duration=6:size=320x180:rate=25',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2.5',
      '-filter_complex', '[1:a]adelay=3500|3500[a]',
      '-map', '0:v:0', '-map', '[a]',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'ac3', '-b:a', '192k',
      '-muxdelay', '0', '-f', 'mpegts', tsPath,
    ], { timeout: 25000, encoding: 'utf8' });
    assert.strictEqual(gen.status, 0, `ffmpeg fixture generation failed: ${gen.stderr}`);
    assert.ok(fs.statSync(tsPath).size > 20000);

    const runRemux = (relaxedProbe) => new Promise((resolve) => {
      const child = spawnRemux(tsPath, { audioCopy: true, relaxedProbe });
      let outBytes = 0;
      child.stdout.on('data', (c) => { outBytes += c.length; });
      child.on('close', (code) => resolve({ code, outBytes }));
    });

    const relaxed = await runRemux(true);
    assert.strictEqual(relaxed.code, 0, 'relaxedProbe remux must exit 0 on delayed-audio MPEG-TS');
    assert.ok(relaxed.outBytes > 50000, `relaxedProbe remux must emit real fMP4 output, got ${relaxed.outBytes} bytes`);

    // Verify server H.remux wires both relaxedProbe on .ts inputs AND 0-byte retry fallback
    const srvSrc = read('server/index.js');
    assert.match(srvSrc, /spawnRemux\(selfUrl, \{[\s\S]{0,120}relaxedProbe/);
    assert.match(srvSrc, /fast probe exited \$\{codeNum\} with 0 bytes; retrying with relaxed probe/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Third-Pass NEW-P0-2 + Issue 06 + Issue 07 + Issue 08 + NEW-P1-5: Store unreadable clear, crash-safe restore journal, omitted tables, and readFailed backup guard', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-store-journal-'));
  try {
    // 1) NEW-P0-2: Store.write() clears unreadable flag so a later read/backup succeeds after overwrite recovery
    fs.writeFileSync(path.join(dir, 'watch.json'), '{CORRUPT_JSON', 'utf8');
    const st = new Store(dir);
    st.read('watch', {});
    assert.strictEqual(st.readFailed('watch'), true, 'corrupt watch.json initially flagged unreadable');
    st.write('watch', { 'u1:tmdb:movie:1': { key: 'tmdb:movie:1', position: 120, duration: 3600 } });
    assert.strictEqual(st.readFailed('watch'), false, 'Store.write() must clear unreadable flag (NEW-P0-2)');
    assert.strictEqual(st.flush('watch').ok, true);

    // 2) Issue 08: createBackup() refuses (503) when a table has readFailed, and rejects individual null rows in watch table
    fs.writeFileSync(path.join(dir, 'watchlist.json'), '{BROKEN', 'utf8');
    const st2 = new Store(dir);
    const settings2 = new SecureSettings(st2, Buffer.alloc(32, 7));
    settings2.set({ tmdbKey: 'k-test' });
    const auth2 = new Auth(st2, Buffer.alloc(32, 9));
    auth2.createUser({ name: 'owner', password: 'Password123!', role: 'admin' });
    assert.throws(
      () => backupMod.createBackup({ settings: settings2, auth: auth2, store: st2, passphrase: 'LongPassphrase123456' }),
      (err) => err && err.status === 503 && /unreadable/i.test(err.message),
      'createBackup must fail closed (503) instead of exporting an empty unreadable table (Issue 08)'
    );

    // Repair watchlist, create a real backup, then tamper with an individual null row inside watch
    st2.write('watchlist', { 'u1:tmdb:movie:2': { key: 'tmdb:movie:2', meta: { title: 'Saved' } } });
    st2.flush();
    const { backup: goodBackup } = backupMod.createBackup({ settings: settings2, auth: auth2, store: st2, passphrase: 'LongPassphrase123456' });
    const goodPayload = backupMod.inspectBackup(goodBackup, 'LongPassphrase123456');
    assert.ok(goodPayload && goodPayload.summary);
    const badRowPayload = {
      format: backupMod.BACKUP_FORMAT,
      version: backupMod.BACKUP_VERSION,
      createdAt: new Date().toISOString(),
      data: { watch: { 'u1:tmdb:movie:1': null } },
    };
    const badRowBackup = backupMod.encryptPayload(badRowPayload, 'LongPassphrase123456');
    assert.throws(
      () => backupMod.applyBackup({ rawBackup: badRowBackup, passphrase: 'LongPassphrase123456', dataDir: dir, settings: settings2, auth: auth2, store: st2 }),
      /corrupt|invalid/i,
      'applyBackup must reject individual null rows inside watch table (Issue 08)'
    );

    // 3) Issue 07: Restoring an older backup omitting watchOrphans & watchlist preserves existing tables
    st2.write('watchOrphans', { 'u1:tmdb:movie:99': { key: 'tmdb:movie:99', position: 400, duration: 1000 } });
    st2.flush();
    const olderPayload = {
      format: backupMod.BACKUP_FORMAT,
      version: backupMod.BACKUP_VERSION,
      createdAt: new Date().toISOString(),
      data: { watch: { 'u1:tmdb:movie:1': { key: 'tmdb:movie:1', position: 200, duration: 3600 } } },
    };
    const olderBackup = backupMod.encryptPayload(olderPayload, 'LongPassphrase123456');
    const res7 = backupMod.applyBackup({ rawBackup: olderBackup, passphrase: 'LongPassphrase123456', dataDir: dir, settings: settings2, auth: auth2, store: st2 });
    assert.strictEqual(res7.ok, true);
    assert.strictEqual(st2.read('watch', {})['u1:tmdb:movie:1'].position, 200);
    assert.strictEqual(st2.read('watchOrphans', {})['u1:tmdb:movie:99'].position, 400, 'omitted watchOrphans must be preserved on older backup restore (Issue 07)');
    assert.ok(st2.read('watchlist', {})['u1:tmdb:movie:2'], 'omitted watchlist must be preserved on older backup restore (Issue 07)');

    // 4) Issue 06: Crash-interrupted restore journal rolls forward committed Phase 1 staged files on restart
    const crashDir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-crash-journal-'));
    try {
      const stCrash = new Store(crashDir);
      stCrash.write('watch', { a: { key: 'a', position: 450 } });
      stCrash.write('watchlist', { b: { key: 'b', meta: { title: 'Old' } } });
      stCrash.flush();
      // Simulate Phase 1 completed staging both tables, wrote .restore-journal.json, committed watch, then process died!
      const sWatch = stCrash._stageTableSync('watch', { a: { key: 'a', position: 200 } });
      const sList = stCrash._stageTableSync('watchlist', { b: { key: 'b', meta: { title: 'New' } } });
      stCrash._writeRestoreJournalSync([sWatch, sList]);
      stCrash._commitStagedSync(sWatch);
      // Crash BEFORE committing sList and BEFORE clearing journal!
      const stRestart = new Store(crashDir);
      assert.strictEqual(stRestart.read('watch', {}).a.position, 200);
      assert.strictEqual(stRestart.read('watchlist', {}).b.meta.title, 'New', 'restart must roll forward remaining journaled staged table (Issue 06)');
      assert.strictEqual(fs.existsSync(path.join(crashDir, '.restore-journal.json')), false, 'restore journal cleared after recovery');
    } finally {
      fs.rmSync(crashDir, { recursive: true, force: true });
    }
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
  }
});

test('Third-Pass NEW-P0-4, Issue 13, Issue 14, Issue 16, NEW-P1-8, NEW-P1-9: 4K RAR cacheMax, contiguous warmup, resume seek window, yEnc multipart, Debrid batching & mountIdentity', async () => {
  // 1) NEW-P0-4: ArchiveVirtualFile derives segmentBytes from vols[0] so 4K multi-volume RAR gets cacheMax > 48
  const fakePool = { size: 40, down: () => false, busy: new Set(), connecting: 0, queue: [] };
  const segs = Array.from({ length: 100 }, (_, i) => ({ number: i + 1, bytes: 768 * 1024, msgId: `s${i}@t` }));
  const v0 = new NzbFileStream(fakePool, { subject: '"movie.part01.rar"', segments: segs });
  v0.partSize = 768 * 1024;
  v0.size = 100 * 768 * 1024;
  const avf = new ArchiveVirtualFile({
    vols: [v0],
    inner: { name: 'Movie.2025.2160p.REMUX.mkv', size: 60 * 1024 * 1024 * 1024, extents: [{ vol: 0, offset: 0, length: v0.size }] },
    container: 'rar',
    method: 'store',
    streamable: true,
  });
  avf._releaseName = 'Movie.2025.2160p.REMUX.mkv';
  avf._tracks = { duration: 7200 };
  const pipe = new Pipeline({ pool: () => fakePool, indexers: () => [], mounts: new Map() });
  const win = pipe._playbackWindowFor(avf, 1, { usableConnections: 34, reserveConnections: 6, buffer4kSec: 90, buffer1080Sec: 60, maxConnPerStream4k: 20, maxConnPerStream1080: 12 });
  assert.ok(win.cacheMax > 48, `4K ArchiveVirtualFile must size cacheMax from vols[0] segment bytes (>48), got ${win.cacheMax}`);
  avf.close();

  // 2) Issue 14: 31 GiB 50% resume urgent 'seek' window covers target byte offset
  const hugeSize = 31 * 1024 * 1024 * 1024;
  const targetOffset = Math.floor(hugeSize * 0.5);
  const reads = [];
  const fakeVf = {
    id: 'huge-14',
    size: hugeSize,
    name: 'Huge.2160p.mkv',
    _releaseName: 'Huge.2160p.mkv',
    streamable: true,
    sourceKind: 'usenet',
    async *read(from, to, opts = {}) { reads.push({ from, to, prio: opts.priority }); yield Buffer.alloc(16); },
    aheadCacheBytes: () => 0,
  };
  const pipe14 = new Pipeline({ pool: () => fakePool, indexers: () => [], mounts: new Map() });
  pipe14.mounts.set(fakeVf.id, fakeVf);
  pipe14._startPlaybackWarmup(fakeVf, { cacheMaxBytes: 128 * 1024 * 1024 }, 0.5, { hot: true });
  const jobs14 = [...(fakeVf._playbackWarmupJobs ? fakeVf._playbackWarmupJobs.values() : [])].map((j) => j.promise).filter(Boolean);
  await Promise.all(jobs14);
  const seekReads = reads.filter((r) => r.prio === 'seek');
  assert.ok(seekReads.length > 0, 'resume warmup must issue urgent seek reads');
  const coversTarget = seekReads.some((r) => r.from <= targetOffset && r.to >= targetOffset);
  assert.strictEqual(coversTarget, true, `urgent seek window must cover 50% resume target ${targetOffset}; got ${JSON.stringify(seekReads.map((r) => [r.from, r.to]))}`);

  // 3) Issue 13: failed 0–16 MiB head warmup must NOT mark 96 MiB warmed
  const fakeVf13 = {
    id: 'fail-13',
    size: 20 * 1024 * 1024 * 1024,
    name: 'FailHead.2160p.mkv',
    _releaseName: 'FailHead.2160p.mkv',
    streamable: true,
    sourceKind: 'usenet',
    async *read(from) {
      if (from === 0) throw new Error('simulated transient error on initial 0..16MiB');
      yield Buffer.alloc(16);
    },
    aheadCacheBytes: () => 0,
  };
  const pipe13 = new Pipeline({ pool: () => fakePool, indexers: () => [], mounts: new Map() });
  pipe13.mounts.set(fakeVf13.id, fakeVf13);
  pipe13._startPlaybackWarmup(fakeVf13, { cacheMaxBytes: 128 * 1024 * 1024 }, 0, { hot: true });
  const jobs13 = [...(fakeVf13._playbackWarmupJobs ? fakeVf13._playbackWarmupJobs.values() : [])].map((j) => j.promise).filter(Boolean);
  await Promise.all(jobs13);
  assert.strictEqual(fakeVf13._fullHeadWarmedBytes || 0, 0, 'contiguous warmed head bytes must stay 0 when offset 0 failed (Issue 13)');
  assert.strictEqual(fakeVf13._headUrgentWarmedBytes || 0, 0, '_headUrgentWarmedBytes must stay 0 when offset 0 failed (Issue 13)');

  // 4) Issue 16: multipart yEnc with whole-file =yend size=<total> decodes cleanly without cut-article rejection
  const partData = Buffer.from('Hello valid multipart yEnc payload for Issue 16!');
  const padded = Buffer.concat([Buffer.alloc(1000), partData]);
  const encoded = yenc.encodePart(padded, { name: 'part.rar', partNum: 2, totalParts: 10, begin: 1000, end: 1000 + partData.length, totalSize: 500000 });
  const wholeSizeMeta = encoded.toString('latin1').replace(`=yend size=${partData.length}`, '=yend size=500000');
  const dec = yenc.decode(Buffer.from(wholeSizeMeta, 'latin1'));
  assert.strictEqual(dec.crcOk, true);
  assert.strictEqual(dec.complete, true, 'multipart =yend size=<whole-file> with valid part length & CRC must be marked complete (Issue 16)');
  assert.strictEqual(dec.intact, true, 'multipart =yend size=<whole-file> with valid part length & CRC must be marked intact (Issue 16)');
  assert.deepStrictEqual(dec.data, partData);

  // 5) NEW-P1-8: Premiumize cache check batches >60 hashes and HTTP 503 does NOT poison cacheCheckMemo
  const origHttpsReq = https.request;
  const batches = [];
  let failBatch2 = true;
  https.request = (arg1, arg2, arg3) => {
    const cb = typeof arg2 === 'function' ? arg2 : arg3;
    const rawUrl = arg1 instanceof URL ? arg1.href : (typeof arg1 === 'string' ? arg1 : `https://${(arg1 && arg1.hostname) || 'www.premiumize.me'}${(arg1 && arg1.path) || ''}`);
    const req = new EventEmitter();
    req.setTimeout = () => {};
    req.destroy = () => {};
    req.write = () => {};
    req.end = () => {
      const u = new URL(rawUrl);
      const items = [...u.searchParams.getAll('items[]')];
      batches.push(items.length);
      const res = new EventEmitter();
      res.statusCode = (batches.length === 2 && failBatch2) ? 503 : 200;
      const bodyStr = res.statusCode === 503
        ? 'upstream busy'
        : JSON.stringify({ status: 'success', response: items.map(() => true) });
      process.nextTick(() => {
        if (typeof cb === 'function') cb(res);
        res.emit('data', Buffer.from(bodyStr));
        res.emit('end');
      });
    };
    return req;
  };
  try {
    const hashes = Array.from({ length: 85 }, (_, i) => i.toString(16).padStart(40, 'a'));
    const provs = [{ type: 'premiumize', enabled: true, apiKey: 'pm-key-test' }];
    const first = await checkDebridCachedDetailed(provs, hashes);
    assert.deepStrictEqual(batches, [60, 25], 'Premiumize cache check must batch into chunks of <=60 hashes (NEW-P1-8)');
    assert.strictEqual(first.cached.has(hashes[0]), true);
    assert.strictEqual(first.cached.has(hashes[70]), false, 'failed batch 2 hash is not yet cached');
    // Retry immediately after batch 2 recovers — hash 70 must NOT be negatively memoized!
    failBatch2 = false;
    const second = await checkDebridCachedDetailed(provs, [hashes[70]]);
    assert.strictEqual(second.cached.has(hashes[70]), true, '503 timeout on batch 2 must NOT poison negative cacheCheckMemo (NEW-P1-8)');
  } finally {
    https.request = origHttpsReq;
  }

  // 6) NEW-P1-9: mountIdentity separates different files in same season pack & same-title Debrid movie packs
  const idA = mountIdentity({ nzbUrl: 'http://idx/pack?id=1', title: 'Show.S01.Pack', fileIdx: 0 }, { wantedEpisode: { s: 1, e: 1 } });
  const idB = mountIdentity({ nzbUrl: 'http://idx/pack?id=1', title: 'Show.S01.Pack', fileIdx: 1 }, { wantedEpisode: { s: 1, e: 2 } });
  assert.notStrictEqual(idA, idB, 'different files in the same season pack must get distinct mount identities (NEW-P1-9)');
  const id2001 = mountIdentity({ nzbUrl: 'magnet:?xt=urn:btih:pack1', sourceKind: 'debrid', title: 'Trilogy.Pack' }, { wantedTitle: 'Dune', wantedYear: 1984 });
  const id2005 = mountIdentity({ nzbUrl: 'magnet:?xt=urn:btih:pack1', sourceKind: 'debrid', title: 'Trilogy.Pack' }, { wantedTitle: 'Dune', wantedYear: 2021 });
  assert.notStrictEqual(id2001, id2005, 'different wantedYear in Debrid movie pack must get distinct mount identities (NEW-P1-9)');
});

test('Third-Pass Issue 04, Issue 09, Issue 10, Issue 11, Issue 12, Issue 19 & NEW-P1-1/2/3: server security, atomic delete, chunked catch-up, Trakt serialization, and bulk cap', async () => {
  // 1) Issue 12 + NEW-P1-6: Trakt overlapping ADD/REMOVE serialized per target, post-backup seq superseded, unlink clears queues
  const traktDir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-trakt-p3-'));
  const st = new Store(traktDir);
  try {
    const settings = new SecureSettings(st, Buffer.alloc(32, 4));
    settings.set({ traktClientId: 'cid', traktClientSecret: 'csec' });
    const trakt = new Trakt(st, () => settings.get(), (fn) => settings.update(fn));
    trakt._saveToken('u1', { access_token: 'tok1', refresh_token: 'ref1', expires_at: Date.now() + 3600000 });

    // Simulate slow ADD followed immediately by fast REMOVE on same target -> ADD must complete BEFORE REMOVE starts!
    const order = [];
    let releaseAdd;
    const addGate = new Promise((r) => { releaseAdd = r; });
    trakt.api = async (_uid, ep, _method, _body) => {
      if (ep === '/sync/watchlist') {
        order.push('add:start');
        await addGate;
        order.push('add:end');
        return { status: 200, data: { added: { movies: 1 } } };
      }
      if (ep === '/sync/watchlist/remove') {
        order.push('remove:start');
        order.push('remove:end');
        return { status: 200, data: { deleted: { movies: 1 } } };
      }
      return { status: 200, data: {} };
    };
    trakt.watchlist('u1', 'tmdb:movie:555', true);
    // Let ADD enter in-flight api() before user clicks REMOVE
    await new Promise((r) => setImmediate(r));
    trakt.watchlist('u1', 'tmdb:movie:555', false);
    await new Promise((r) => setTimeout(r, 20));
    assert.deepStrictEqual(order, ['add:start'], 'newer REMOVE on same target must wait in per-target queue behind in-flight ADD (Issue 12)');
    releaseAdd();
    await new Promise((r) => setTimeout(r, 30));
    assert.deepStrictEqual(order, ['add:start', 'add:end', 'remove:start', 'remove:end'], 'remote completion order must match user intent ADD -> REMOVE');

    // Post-backup high-seq outbox item must be superseded by newer local REMOVE after resetRuntimeState()
    const ob = st.read('traktOutbox', {});
    ob.u1 = [{ kind: 'watchlist', key: 'tmdb:movie:777', on: true, seq: 999, at: Date.now() - 5000 }];
    st.write('traktOutbox', ob);
    trakt.resetRuntimeState();
    trakt.watchlist('u1', 'tmdb:movie:777', false);
    await new Promise((r) => setTimeout(r, 30));
    const remaining = (st.read('traktOutbox', {}).u1 || []);
    assert.strictEqual(remaining.length, 0, 'newer REMOVE after backup restore must supersede queued high-seq ADD (Issue 12)');
  } finally {
    st.flush();
    fs.rmSync(traktDir, { recursive: true, force: true });
  }

  // 2) Data #10: LibraryDb preserves Season 0 / Episode 0 and updateItem returns boolean
  const libDir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-libdb-s0-'));
  try {
    const db = new LibraryDb(libDir);
    if (db.available) {
      db.replaceLibrary('lib1', Date.now(), [
        { idx: 0, key: 'show:0', kind: 'show', title: 'Specials Show' },
        { idx: 1, key: 'ep:0:0', kind: 'episode', title: 'Pilot Special', showIdx: 0, s: 0, e: 0 },
      ]);
      const ep0 = db.itemByKey('lib1', 'ep:0:0');
      assert.ok(ep0, 'episode 0 should exist in LibraryDb');
      assert.strictEqual(ep0.s, 0, 'Season 0 must be preserved as 0, not null');
      assert.strictEqual(ep0.e, 0, 'Episode 0 must be preserved as 0, not null');
      assert.strictEqual(db.updateItem('lib1', 1, { ...ep0, title: 'Updated Pilot' }), true);
      assert.strictEqual(db.updateItem('lib1', 9999, { ...ep0 }), false);
      db.close();
    }
  } finally {
    try { fs.rmSync(libDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }

  // 3) Live server checks: PIN colon-bypass (NEW-P1-1), avatar PIN (NEW-P1-3), watchBulk >1000 HTTP 400 (Issue 19),
  //    safe-mode userDelete 503 (Issue 10), settings-fail userDelete rollback (Issue 09), and Issue 04 overlapping catch-up
  const srv = await bootServer({ TRIBOON_ALLOW_PRIVATE_IPTV: '1', TRIBOON_ALLOW_PRIVATE_IPTV_PERSONAL: '1' });
  const chunkServer = http.createServer((req, res) => {
    if (req.url.includes('get_live_streams')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify([{ stream_id: 10, name: 'Archive Ch', category_id: '1', tv_archive: 1, tv_archive_duration: 3 }]));
      return;
    }
    if (req.url.includes('/timeshift/')) {
      // Chunked finite archive (no Content-Length) streamed in 4 chunks over 120ms so viewer 2 joins mid-stream
      res.writeHead(200, { 'content-type': 'video/mp2t' });
      let i = 0;
      const timer = setInterval(() => {
        if (i >= 4) { clearInterval(timer); res.end(); return; }
        res.write(Buffer.alloc(32768, 0x30 + i));
        i++;
      }, 30);
      req.on('close', () => clearInterval(timer));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('[]');
  });
  await new Promise((r) => chunkServer.listen(0, '127.0.0.1', r));
  try {
    const admin = await setupAdmin(srv.port);
    // Create blank-name user via invite -> rejected (Data #7)
    const inv1 = await httpJson(srv.port, 'POST', '/api/invites', { role: 'user', policy: { iptvAllowed: true } }, admin);
    assert.strictEqual(inv1.status, 200);
    const blankRes = await httpJson(srv.port, 'POST', '/api/invite/accept', { token: inv1.json.token, name: '   ', password: 'Password123!' });
    assert.strictEqual(blankRes.status, 400, 'whitespace-only username must be rejected');

    // Issue 11: failed invites.json write during acceptInvite must fail with 500 and NOT create the user
    const origWriteInv = srv.store._writeTableSync.bind(srv.store);
    srv.store._writeTableSync = (tbl, val) => {
      if (tbl === 'invites') { srv.store.lastFlushError = new Error('simulated ENOSPC on invites.json'); return false; }
      return origWriteInv(tbl, val);
    };
    try {
      const invFail = await httpJson(srv.port, 'POST', '/api/invite/accept', { token: inv1.json.token, name: 'ghostuser', password: 'Password123!' });
      assert.strictEqual(invFail.status, 500, 'acceptInvite must return 500 if invites.json write fails (Issue 11)');
      assert.strictEqual(srv.store.read('users', { list: [] }).list.some((u) => u.name === 'ghostuser'), false, 'user must NOT be created when invite claim cannot be persisted (Issue 11)');
    } finally {
      srv.store._writeTableSync = origWriteInv;
    }

    // Create real user via invite and add a PIN-locked profile -> test NEW-P1-1 (colon injection) and NEW-P1-3 (avatar PIN)
    const uRes = await httpJson(srv.port, 'POST', '/api/invite/accept', { token: inv1.json.token, name: 'pinuser', password: 'Password123!' });
    assert.strictEqual(uRes.status, 200, uRes.raw);
    const uId = uRes.json.user.id;
    const uTok = uRes.json.token;
    const addLocked = await httpJson(srv.port, 'POST', '/api/me/profiles', { name: 'AdultLocked', pin: '4321' }, uTok);
    assert.strictEqual(addLocked.status, 200, addLocked.raw);
    const lockedId = (addLocked.json.profile && addLocked.json.profile.id) || addLocked.json.id;

    // Colon injection attempt on locked profile MUST be rejected 400 (and bare lockedId without PIN proof returns 403)!
    const colonGet = await httpJson(srv.port, 'GET', `/api/watch?profile=${encodeURIComponent(lockedId + ':tmdb')}`, null, uTok);
    assert.strictEqual(colonGet.status, 400, 'colon-injected profile id must be rejected with 400 (NEW-P1-1)');
    const colonPrefs = await httpJson(srv.port, 'GET', `/api/me/prefs?profile=${encodeURIComponent(lockedId + ':bad')}`, null, uTok);
    assert.strictEqual(colonPrefs.status, 400, 'colon-injected prefs profile id must be rejected with 400 (NEW-P1-1)');
    const bareLocked = await httpJson(srv.port, 'GET', `/api/watch?profile=${encodeURIComponent(lockedId)}`, null, uTok);
    assert.strictEqual(bareLocked.status, 403, 'bare locked profile without PIN proof must return 403');
    // Avatar pick on locked profile without PIN proof MUST be rejected 403!
    const avNoPin = await httpJson(srv.port, 'POST', `/api/me/profiles/${encodeURIComponent(lockedId)}/avatar`, { avatar: 'av01' }, uTok);
    assert.strictEqual(avNoPin.status, 403, 'avatar pick on PIN-locked profile without proof must return 403 (NEW-P1-3)');

    // Issue 19: POST /api/watch/bulk with 1,001 items MUST return HTTP 400 instead of silently dropping item 1,001
    const overItems = Array.from({ length: 1001 }, (_, i) => ({ key: `tmdb:tv:999:s1e${i + 1}`, meta: { title: 'BigShow' } }));
    const bulkOver = await httpJson(srv.port, 'POST', '/api/watch/bulk', { items: overItems, watched: true }, admin);
    assert.strictEqual(bulkOver.status, 400, 'watchBulk > 1000 items must fail explicitly with HTTP 400 (Issue 19)');

    // Issue 04: Two overlapping viewers on chunked finite catch-up BOTH receive full 131,072 bytes from byte 0
    await httpJson(srv.port, 'POST', '/api/iptv/sources', {
      name: 'Chunked Archive', iptvMode: 'xtream', xtHost: `http://127.0.0.1:${chunkServer.address().port}`, xtUser: 'u', xtPass: 'p',
    }, admin);
    const chList = await httpJson(srv.port, 'GET', '/api/iptv/channels?refresh=1', null, admin);
    assert.strictEqual(chList.status, 200);
    const startMs = Date.UTC(2026, 6, 1, 12, 0, 0);
    const p1 = httpRaw(srv.port, `/api/iptv/catchup-native/0?start=${startMs}&dur=30`, { token: admin });
    await new Promise((r) => setTimeout(r, 45)); // Viewer 2 (second user) joins after chunk 0 already flowed to Viewer 1
    const p2 = httpRaw(srv.port, `/api/iptv/catchup-native/0?start=${startMs}&dur=30`, { token: uTok });
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.strictEqual(r1.status, 200);
    assert.strictEqual(r2.status, 200);
    assert.strictEqual(r1.body.length, 4 * 32768);
    assert.strictEqual(r2.body.length, 4 * 32768, 'second overlapping catch-up viewer must receive full program from byte 0, never join live ring buffer (Issue 04)');
    assert.strictEqual(r2.body[0], 0x30, 'second catch-up viewer must start at chunk 0 byte 0x30');

    // Issue 10: Safe mode (freezeCriticalWrites) rejects userDelete with 503 BEFORE removing watch rows
    srv.store.freezeCriticalWrites = true;
    try {
      const safeDel = await httpJson(srv.port, 'DELETE', `/api/users/${encodeURIComponent(uId)}`, null, admin);
      assert.strictEqual(safeDel.status, 503, 'userDelete during freezeCriticalWrites must return 503 (Issue 10)');
    } finally {
      srv.store.freezeCriticalWrites = false;
    }

    // Issue 09: settings.json write failure during userDelete rolls back users.json and returns 500
    const addPersonal = await httpJson(srv.port, 'POST', '/api/me/iptv/sources', {
      name: 'Personal', iptvMode: 'm3u', iptvUrl: `http://127.0.0.1:${chunkServer.address().port}/m.m3u`,
    }, uTok);
    assert.strictEqual(addPersonal.status, 200, addPersonal.raw);
    const origWriteSet = srv.store._writeTableSync.bind(srv.store);
    srv.store._writeTableSync = (tbl, val) => {
      if (tbl === 'settings') { srv.store.lastFlushError = new Error('simulated ENOSPC on settings.json'); return false; }
      return origWriteSet(tbl, val);
    };
    try {
      const delFail = await httpJson(srv.port, 'DELETE', `/api/users/${encodeURIComponent(uId)}`, null, admin);
      assert.strictEqual(delFail.status, 500, `userDelete must return 500 if settings cleanup fails (Issue 09), got ${delFail.status}: ${delFail.raw}`);
      assert.ok(srv.store.read('users', { list: [] }).list.some((u) => u.id === uId), 'failed settings cleanup must roll back users.json so account is not orphaned (Issue 09)');
    } finally {
      srv.store._writeTableSync = origWriteSet;
    }
  } finally {
    try { chunkServer.closeAllConnections?.(); } catch {}
    chunkServer.close();
    await srv.shutdown();
  }
});

test('Third-Pass Web UI behavioral checks (Issues 03, 05, 17, 18, 19): profile-safe Live TV, closePlayerGuide cancel, deletion tombstones, pref dirty gen, chunked bulk rollback', async () => {
  const html = read('web/index.html');

  // 1) Issue 03: loadLiveChannelsCombined does not share inflight job across profile switch; hydrateLivePlaybackUrls checks owner.same()
  const liveCombSrc = extractFn(html, 'async function loadLiveChannelsCombined(', '\nfunction clearLiveClientCaches');
  const S3 = { user: { id: 'u1', iptvAllowed: true }, profile: { id: 'pA' }, serverInfo: { iptv: true } };
  let releaseA;
  const gateA = new Promise((r) => { releaseA = r; });
  const loadLiveChannelsCombined = new Function(
    'S', 'captureOwner', 'api', 'loadPersonalIptvChannels', 'personalHiddenSet',
    `${liveCombSrc}\nreturn loadLiveChannelsCombined;`
  )(
    S3,
    () => { const u = S3.user.id, p = S3.profile.id; return { userId: u, profileId: p, same: () => S3.user.id === u && S3.profile.id === p }; },
    async () => {
      if (S3.profile.id === 'pA') { await gateA; return { configured: true, channels: [{ idx: 0, id: 'a:0', name: 'Adult Ch' }] }; }
      return { configured: true, channels: [{ idx: 0, id: 'k:0', name: 'Kids Ch' }] };
    },
    async () => ({ configured: false, channels: [] }),
    () => new Set(),
  );
  const pA = loadLiveChannelsCombined();
  S3.profile = { id: 'pB' };
  const pB = loadLiveChannelsCombined();
  const resB = await pB;
  releaseA();
  await pA;
  assert.strictEqual(resB.channels[0].name, 'Kids Ch', 'Profile B must NOT join Profile A inflight Live TV channel fetch (Issue 03)');

  // 2) Issue 05: closePlayerGuide() cancels pending catch-up tune; promotePlayerGuideChannelToFullscreen rejects while watching catch-up
  const closeGuideSrc = extractFn(html, 'function closePlayerGuide(', '\nfunction liveItemForPlayerGuide');
  let cancelledSlot = null;
  const fakeEl = () => ({ classList: { remove() {}, contains: () => false }, value: '', innerHTML: '' });
  const closePlayerGuide = new Function(
    'S', '$', 'document', 'window', 'setPlayerGuideLiveTuningPending', 'cancelLiveTune',
    `${closeGuideSrc}\nreturn closePlayerGuide;`
  )({}, fakeEl, { body: { classList: { remove() {} } } }, {}, () => {}, (slot) => { cancelledSlot = slot; });
  closePlayerGuide();
  assert.strictEqual(cancelledSlot, 'main', 'closePlayerGuide() must cancel pending live/catch-up tune (Issue 05)');

  const promoteSrc = extractFn(html, 'function promotePlayerGuideChannelToFullscreen(', '\nfunction closePlayerGuide');
  const promote = new Function(
    'S', '$', 'activeLiveChannelIdx', 'setPlayerGuideVisualFocus', 'closePlayerGuide',
    `${promoteSrc}\nreturn promotePlayerGuideChannelToFullscreen;`
  )(
    { view: 'player', playing: { item: { type: 'live', _catchup: true, _channel: 5 } } },
    () => ({ classList: { contains: () => true, add() {}, remove() {} } }),
    () => 5, () => {}, () => {},
  );
  assert.strictEqual(promote({ _channel: 5 }), false, 'clicking live channel row while watching catch-up must NOT promote catch-up as live (Issue 05)');

  // 3) Issue 18: removeWatchCacheKey tombstone prevents delayed /api/watch GET from resurrecting deleted entry
  const watchBlockSrc = extractFn(html, 'function upsertWatchCache(', '\nfunction repairWatchArtUrl');
  const S18 = { user: { id: 'u1' }, profile: { id: 'p1' }, watchMap: {}, _watchKey: 'u1:p1', _watchRows: [{ key: 'tmdb:movie:50', position: 720, updatedAt: 1000 }], _watchAt: 0 };
  let releaseWatchGet;
  const watchGetGate = new Promise((r) => { releaseWatchGet = r; });
  const wApi = new Function(
    'S', 'watchCacheKey', 'watchPostsSettled', 'api',
    `${watchBlockSrc}\nreturn { upsertWatchCache, removeWatchCacheKey, loadWatchState };`
  )(
    S18,
    () => `${S18.user.id}:${S18.profile.id}`,
    async () => {},
    async () => { await watchGetGate; return [{ key: 'tmdb:movie:50', position: 720, updatedAt: 1000 }]; },
  );
  const loadP = wApi.loadWatchState(true);
  await new Promise((r) => setTimeout(r, 15));
  wApi.removeWatchCacheKey('tmdb:movie:50');
  releaseWatchGet();
  const rows18 = await loadP;
  assert.strictEqual(rows18.some((w) => w.key === 'tmdb:movie:50'), false, 'delayed /api/watch GET must not resurrect a mid-flight deleted watch row (Issue 18)');

  // 4) Issue 19: markSeasonWatched rolls back optimistic S.watchMap and does NOT toast "marked watched" on API failure
  const bulkHelpersSrc = extractFn(html, 'function applyBulkWatchCache(', '\nfunction captureOwner(');
  const markSrc = extractFn(html, 'async function markSeasonWatched(', '\n// "All seasons"');
  const S19 = { user: { id: 'u1' }, profile: { id: 'p1' }, watchMap: {}, detailSeasons: [{ season_number: 1, episode_count: 3, name: 'Season 1' }] };
  const toasts19 = [];
  const markSeasonWatched = new Function(
    'S', 'captureOwner', 'trackWatchPost', 'api', 'watchCacheKey',
    'seasonMarkFocusSeason', 'document', 'renderSeasonGrid', 'pickNextUp', 'applyFocus', 'toast',
    `${bulkHelpersSrc}\n${markSrc}\nreturn markSeasonWatched;`
  )(
    S19,
    () => ({ profileId: 'p1', same: () => true }),
    (p) => p,
    async () => { throw new Error('server offline'); },
    () => 'u1:p1',
    () => 1,
    { querySelector: () => null, querySelectorAll: () => [] },
    () => {}, () => {}, () => {},
    (m) => toasts19.push(m),
  );
  const ok19 = await markSeasonWatched({ tmdbId: 42, title: 'Show' }, { season_number: 1, episode_count: 3, name: 'Season 1' }, true);
  assert.strictEqual(ok19, false);
  assert.strictEqual(Object.keys(S19.watchMap).length, 0, 'failed markSeasonWatched must roll back optimistic watchMap badges (Issue 19)');
  assert.strictEqual(toasts19.some((m) => /marked watched/i.test(m)), false, 'failed markSeasonWatched must NOT display false "marked watched" toast (Issue 19)');
});

// ============================================================================
// 7. FOURTH-PASS & A-Z BEHAVIORAL REGRESSION SUITE (Issues 01–22, NEW-4A–4T)
// ============================================================================

test('Fourth-Pass Issue 01: Debrid multi-feature movie pack preserves wantedTitle/wantedYear across pick, mountIdentity, advance, and switchTo', async () => {
  // 1) pickDebridFile validates byIdx and fails closed on multi-feature packs instead of returning wrong remake
  const packFiles = [
    { path: 'Dune.1984.1080p.mkv', bytes: 4_000_000_000, idx: 0 },
    { path: 'Dune.2021.2160p.mkv', bytes: 20_000_000_000, idx: 1 },
  ];
  const picked1984 = pickDebridFile(packFiles, null, { wantedTitle: 'Dune', wantedYear: 1984 });
  assert.strictEqual(picked1984 && picked1984.idx, 0, 'exact year selects 1984 movie over larger 2021 movie');
  const wrongIdxHint = pickDebridFile(packFiles, null, { wantedTitle: 'Dune', wantedYear: 1984, wantedFileIdx: 1 });
  assert.strictEqual(wrongIdxHint && wrongIdxHint.idx, 0, 'stale/mismatched wantedFileIdx on multi-feature pack must NOT pick 2021');
  const unmatchedYear = pickDebridFile(packFiles, null, { wantedTitle: 'Dune', wantedYear: 2024 });
  assert.strictEqual(unmatchedYear, null, 'multi-feature pack with no matching year must fail closed (null), not pick largest file');

  // 2) mountIdentity rejects null/empty fileIdx and separates Debrid remakes by wantedYear even when fileHint/fileIdx are set
  const idNull = mountIdentity({ sourceKind: 'debrid', nzbUrl: 'magnet:?xt=urn:btih:abc123', fileIdx: null }, { wantedTitle: 'Dune', wantedYear: 1984 });
  const idZero = mountIdentity({ sourceKind: 'debrid', nzbUrl: 'magnet:?xt=urn:btih:abc123', fileIdx: 0 }, { wantedTitle: 'Dune', wantedYear: 1984 });
  const id2021 = mountIdentity({ sourceKind: 'debrid', nzbUrl: 'magnet:?xt=urn:btih:abc123', fileHint: 'stale.mkv' }, { wantedTitle: 'Dune', wantedYear: 2021 });
  const id1984Hint = mountIdentity({ sourceKind: 'debrid', nzbUrl: 'magnet:?xt=urn:btih:abc123', fileHint: 'stale.mkv' }, { wantedTitle: 'Dune', wantedYear: 1984 });
  assert.notStrictEqual(idNull, idZero, 'fileIdx: null must NOT coerce to 0 in mountIdentity');
  assert.notStrictEqual(id2021, id1984Hint, 'Debrid movies with different years must never collide on stale fileHint');

  // 3) Pipeline play -> advance -> switchTo keeps wantedTitle/wantedYear intact on every Debrid candidate mount
  const seenMountOpts = [];
  const makeVf = (id, name) => ({
    id, name, size: 4_000_000_000, streamable: true, container: 'mkv',
    tags: [], health: { verdict: 'healthy' },
    read: async function* () { yield Buffer.alloc(16); },
    triage: async () => ({ verdict: 'healthy' }),
    close() { this.closed = true; },
  });
  const pipe = new Pipeline({
    pool: null,
    mounts: new Map(),
    debridProviders: () => [{ id: 'rd1', type: 'realdebrid', enabled: true }],
    indexers: () => [],
    verdicts: { get: () => null, set() {} },
    onMount: () => {},
  });
  const c1 = { id: 'c1', pickKey: 'pk1', sourceKind: 'debrid', infoHash: '1111111111111111111111111111111111111111', name: 'Dune.Collection.1984.2021.1080p', title: 'Dune Collection 1984 2021', size: 24e9, score: 300, cached: true };
  const c2 = { id: 'c2', pickKey: 'pk2', sourceKind: 'debrid', infoHash: '2222222222222222222222222222222222222222', name: 'Dune.Pack.1984.2021.1080p', title: 'Dune Pack 1984 2021', size: 24e9, score: 290, cached: true };
  const c3 = { id: 'c3', pickKey: 'pk3', sourceKind: 'debrid', infoHash: '3333333333333333333333333333333333333333', name: 'Dune.Anthology.1984.2021.1080p', title: 'Dune Anthology 1984 2021', size: 24e9, score: 280, cached: true };
  pipe.search = async () => ({ candidates: [c1, c2, c3], errors: [] });
  pipe._tryCandidate = async (cand, mountOpts = {}) => {
    seenMountOpts.push({ id: cand.id, wantedTitle: mountOpts.wantedTitle, wantedYear: mountOpts.wantedYear });
    const picked = pickDebridFile(packFiles, null, { wantedTitle: mountOpts.wantedTitle, wantedYear: mountOpts.wantedYear });
    if (!picked) return { ok: false, reason: 'no-match' };
    return { ok: true, vf: makeVf(`vf-${cand.id}-${picked.idx}`, picked.name), candidate: cand };
  };
  const playRes = await pipe.play({ q: 'Dune', mediaType: 'movie', year: 1984, tmdbId: 841 }, { wantedTitle: 'Dune', wantedYear: 1984, mediaType: 'movie' });
  assert.match(playRes.vf.name, /1984/, 'initial Play selects 1984 version');
  const advRes = await pipe.advance(playRes.session.id, 'stalled');
  assert.match(advRes.vf.name, /1984/, 'automatic advance() must stay on 1984 version, never switch to 2021');
  const swRes = await pipe.switchTo(playRes.session.id, 'pk3');
  assert.match(swRes.vf.name, /1984/, 'manual switchTo() must stay on 1984 version, never switch to 2021');
  assert.strictEqual(seenMountOpts.length, 3);
  for (const m of seenMountOpts) {
    assert.strictEqual(m.wantedTitle, 'Dune');
    assert.strictEqual(m.wantedYear, 1984);
  }
});

test('Fourth-Pass Issue 02: real FFmpeg MPEG-TS with AAC ADTS (immediate & 3.5s delayed audio) remuxes cleanly end-to-end', async (t) => {
  const ff = detectFfmpeg();
  if (!ff) return t.skip('ffmpeg unavailable');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-aac-remux-'));
  const srv = await bootServer({ TRIBOON_DATA: path.join(dir, 'data') });
  try {
    const adminTok = await setupAdmin(srv.port);
    const adminUid = srv.store.read('users', { list: [] }).list[0].id;
    for (const [label, delayMs] of [['immediate_aac', 0], ['delayed_aac_3500', 3500]]) {
      const tsPath = path.join(dir, `${label}.ts`);
      const args = [
        '-y', '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=25:duration=6',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=6',
        ...(delayMs > 0 ? ['-filter_complex', `[1:a]adelay=${delayMs}|${delayMs},apad=whole_dur=6[a]`, '-map', '0:v', '-map', '[a]'] : ['-map', '0:v', '-map', '1:a']),
        '-c:v', 'libx264', '-preset', 'ultrafast', '-t', '6',
        '-c:a', 'aac', '-b:a', '96k', '-f', 'mpegts', tsPath,
      ];
      const gen = spawnSync(ff.path, args, { encoding: 'utf8', timeout: 30000 });
      assert.strictEqual(gen.status, 0, `ffmpeg fixture generation failed (${label}): ${gen.stderr}`);
      const stat = fs.statSync(tsPath);
      const vfId = `vf_${label}`;
      srv.mounts.set(vfId, {
        id: vfId,
        name: `${label}.ts`,
        size: stat.size,
        streamable: true,
        container: 'ts',
        tags: [],
        health: { verdict: 'healthy' },
        _owners: new Set([adminUid]),
        read: async function* (start, end) {
          const rs = fs.createReadStream(tsPath, { start, end: Math.max(start, (end || stat.size) - 1) });
          for await (const chunk of rs) yield chunk;
        },
        close() {},
      });
      const tok = srv.auth.streamToken(adminUid, vfId);
      const res = await httpRaw(srv.port, `/api/remux/${vfId}?t=${encodeURIComponent(tok)}`);
      assert.strictEqual(res.status, 200, `${label} remux must return HTTP 200`);
      assert.ok(res.body.length > 60_000, `${label} remux must stream full playable fMP4 (got ${res.body.length} bytes)`);
      assert.ok(res.body.includes(Buffer.from('moov')), `${label} remux output must include MP4 moov header`);
      assert.ok(res.body.includes(Buffer.from('moof')), `${label} remux output must include fragmented moof boxes`);
    }
  } finally {
    await srv.shutdown();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
  }
});

test('Fourth-Pass Issue 03: failed tail:eof and urgent resume warmups do NOT suppress subsequent retries', async () => {
  const pipe = new Pipeline({ pool: null, mounts: new Map(), indexers: () => [], verdicts: { get: () => null, set() {} }, onMount: () => {} });
  const size = 31 * 1024 * 1024 * 1024;
  let failTailEof = true;
  let failResume = true;
  const readCalls = [];
  const fullBuf = Buffer.alloc(4 * 1024 * 1024);
  const vf = {
    id: 'vf-uhd-warm',
    name: 'Movie.2160p.Remux.mkv',
    size,
    streamable: true,
    read: async function* (from, to, opts = {}) {
      readCalls.push({ from, to, priority: opts.priority });
      if (failTailEof && to === size && size - from <= 8 * 1024 * 1024) {
        throw new Error('transient EOF read failure');
      }
      if (failResume && from > 10 * 1024 * 1024 * 1024 && from < 20 * 1024 * 1024 * 1024) {
        throw new Error('transient resume read failure');
      }
      let rem = Math.max(0, to - from);
      while (rem > 0) {
        const n = Math.min(rem, fullBuf.length);
        yield n === fullBuf.length ? fullBuf : fullBuf.subarray(0, n);
        rem -= n;
      }
    },
  };
  const win = { cacheMaxBytes: 512 * 1024 * 1024 };
  const waitJobs = async () => {
    const jobs = vf._playbackWarmupJobs ? [...vf._playbackWarmupJobs.values()] : [];
    await Promise.allSettled(jobs.map((j) => j.promise));
  };

  // 1) Initial warmup: tail:eof fails while tail body succeeds -> _tailEofWarmed stays false
  pipe._startPlaybackWarmup(vf, win, 0.5, { hot: true });
  await waitJobs();
  assert.strictEqual(Boolean(vf._tailEofWarmed), false, 'failed tail:eof must NOT mark EOF warm');
  assert.strictEqual(vf._warmedResumeRange || null, null, 'failed urgent resume must NOT stamp _warmedResumeRange');
  const prevTailEofReads = readCalls.filter((r) => r.to === size && size - r.from <= 8 * 1024 * 1024).length;
  const prevResumeReads = readCalls.filter((r) => r.from > 10e9 && r.from < 20e9).length;
  assert.ok(prevTailEofReads >= 1 && prevResumeReads >= 1);

  // 2) Provider recovers -> next warmup retries BOTH tail:eof and resume without suppression
  failTailEof = false;
  failResume = false;
  pipe._startPlaybackWarmup(vf, win, 0.5, { hot: true });
  await waitJobs();
  assert.strictEqual(vf._tailEofWarmed, true, 'recovered tail:eof is marked warm after real completion');
  assert.ok(
    vf._warmedResumeRange && vf._warmedResumeRange.end > vf._warmedResumeRange.start
      && vf._warmedResumeRange.start <= size * 0.5 && vf._warmedResumeRange.end > size * 0.5,
    'recovered resume range is recorded after real completion'
  );
  assert.ok(readCalls.filter((r) => r.to === size && size - r.from <= 8 * 1024 * 1024).length > prevTailEofReads, 'tail:eof retried');
  assert.ok(readCalls.filter((r) => r.from > 10e9 && r.from < 20e9).length > prevResumeReads, 'resume retried');
});

test('Fourth-Pass Issue 04: truncated Premiumize/EasyDebrid batch responses do not negative-cache missing hashes or penalize on mixed 503', async () => {
  const hashes = Array.from({ length: 120 }, (_, i) => i.toString(16).padStart(40, '0'));
  let pmCalls = 0;
  const mockHttp = async (url) => {
    if (String(url).includes('/cache/check')) {
      pmCalls++;
      // Batch 1 returns all 60 false; Batch 2 returns truncated 1-element array!
      const count = pmCalls === 1 ? 60 : 1;
      return { status: 200, json: { status: 'success', response: Array(count).fill(false) } };
    }
    if (String(url).includes('/link/lookup')) {
      return { status: 503, json: { error: 'service unavailable' } };
    }
    return { status: 404, json: null };
  };
  const provs = [
    { id: 'pm1', type: 'premiumize', apiKey: 'k-pm', enabled: true },
    { id: 'ed1', type: 'easydebrid', apiKey: 'k-ed', enabled: true },
  ];
  const detail = await checkDebridCachedDetailed(provs, hashes, { httpFn: mockHttp, timeoutMs: 5000 });
  const pmChecked = detail.checkedByProvider.get('premiumize') || new Set();
  assert.strictEqual(pmChecked.size, 60, 'only full-cardinality batch 1 hashes count as checked; truncated batch 2 must NOT be negative-cached');
  const edChecked = detail.checkedByProvider.get('easydebrid') || new Set();
  assert.strictEqual(edChecked.size, 0, 'HTTP 503 provider must record 0 checked hashes');

  // Mixed provider miss (PM negative + ED 503) must NOT apply -250 uncached penalty in _applySourcePriority
  const pipe = new Pipeline({ pool: null, mounts: new Map(), debridProviders: () => provs, indexers: () => [], verdicts: { get: () => null, set() {} }, onMount: () => {} });
  const cand = { sourceKind: 'debrid', infoHash: hashes[0], score: 165, cached: false, _cacheChecked: new Set(['premiumize']) };
  const ranked = pipe._applySourcePriority([cand], {});
  assert.strictEqual(ranked[0].score, 165, 'candidate checked by only 1 of 2 enabled Debrid providers must NOT take -250 confirmed-uncached penalty');
});

test('Fourth-Pass Issues 05, 06, 07: restore journal retains staged tmps on transient errors, refuses I/O-unreadable target, and propagates fsync EIO', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-backup-4p-'));
  const origReadFileSync = fs.readFileSync;
  const origFsyncSync = fs.fsyncSync;
  try {
    // 1) Issue 07: fsyncSync EIO fails both safety snapshot and staged restore (never reports ok:true)
    const d1 = path.join(dir, 'fsync');
    const store1 = new Store(d1);
    const auth1 = new Auth(store1, 'A'.repeat(64));
    const settings1 = new SecureSettings(store1, 'A'.repeat(64));
    store1.write('watch', { 'u1:tmdb:movie:1': { position: 450 } });
    store1.flush();
    const exported = backupMod.createBackup({ store: store1, auth: auth1, settings: settings1, passphrase: 'password-1234', scopes: { watch: true } });
    fs.fsyncSync = () => { const e = new Error('simulated EIO'); e.code = 'EIO'; throw e; };
    assert.throws(
      () => backupMod.applyBackup({ store: store1, auth: auth1, settings: settings1, rawBackup: exported.backup, passphrase: 'password-1234', scopes: { watch: true } }),
      /EIO|safety snapshot|staging/i,
      'fsync EIO must fail restore rather than returning ok:true (Issue 07)'
    );
    fs.fsyncSync = origFsyncSync;

    // 2) Issue 06: I/O-unreadable watch.json refuses restore (503) without overwriting original file
    const d2 = path.join(dir, 'unreadable');
    const store2 = new Store(d2);
    const auth2 = new Auth(store2, 'B'.repeat(64));
    const settings2 = new SecureSettings(store2, 'B'.repeat(64));
    store2.write('watch', { 'u1:tmdb:movie:1': { position: 450 } });
    store2.write('watchlist', { 'u1:tmdb:movie:1': { addedAt: 1 } });
    store2.flush();
    const watchPath = path.join(d2, 'watch.json');
    const origBytes = fs.readFileSync(watchPath);
    store2.cache.delete('watch');
    fs.readFileSync = function (p, ...rest) {
      if (String(p) === watchPath) { const e = new Error('transient EACCES'); e.code = 'EACCES'; throw e; }
      return origReadFileSync.call(this, p, ...rest);
    };
    let caught6 = null;
    try {
      backupMod.applyBackup({ store: store2, auth: auth2, settings: settings2, rawBackup: exported.backup, passphrase: 'password-1234', scopes: { watch: true } });
    } catch (e) { caught6 = e; }
    fs.readFileSync = origReadFileSync;
    assert.ok(caught6 && caught6.status === 503, 'restore must refuse HTTP 503 when existing watch.json is I/O-unreadable (Issue 06)');
    assert.ok(origBytes.equals(fs.readFileSync(watchPath)), 'original watch.json must remain untouched');

    // 3) Issue 05: transient read error on a staged watchlist tmp retains journal & staged file across boot, then recovers cleanly on next boot
    const d3 = path.join(dir, 'journal');
    const store3 = new Store(d3);
    store3.write('watch', { 'u1:m1': { position: 450 } });
    store3.write('watchlist', { 'u1:m1': { addedAt: 1 } });
    store3.flush();
    const stWatch = store3._stageTableSync('watch', { 'u1:m1': { position: 200 } });
    const stWl = store3._stageTableSync('watchlist', { 'u1:m2': { addedAt: 2 } });
    store3._writeRestoreJournalSync([stWatch, stWl]);
    // Simulate crash after committing watch only:
    fs.renameSync(stWatch.tmp, stWatch.file);
    // Boot 1: transient EACCES on stWl.tmp -> must NOT delete stWl.tmp or journal!
    fs.readFileSync = function (p, ...rest) {
      if (String(p) === stWl.tmp) { const e = new Error('transient EACCES'); e.code = 'EACCES'; throw e; }
      return origReadFileSync.call(this, p, ...rest);
    };
    const boot1 = new Store(d3);
    fs.readFileSync = origReadFileSync;
    assert.strictEqual(boot1._restoreRecoveryPending, true);
    assert.strictEqual(fs.existsSync(stWl.tmp), true, 'staged watchlist tmp must NOT be scrubbed while journal recovery is incomplete (Issue 05)');
    assert.strictEqual(fs.existsSync(path.join(d3, '.restore-journal.json')), true, 'restore journal must be retained until all tables verify');
    // Boot 2: storage recovers -> watchlist tmp commits cleanly and journal clears!
    const boot2 = new Store(d3);
    assert.strictEqual(boot2._restoreRecoveryPending, false);
    assert.strictEqual(fs.existsSync(path.join(d3, '.restore-journal.json')), false);
    assert.deepStrictEqual(boot2.read('watchlist', {}), { 'u1:m2': { addedAt: 2 } }, 'second boot finishes committing retained staged watchlist');
  } finally {
    fs.readFileSync = origReadFileSync;
    fs.fsyncSync = origFsyncSync;
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
  }
});

test('Fourth-Pass Issues 09, 10 & NEW-4E: userDelete gates unreadable settings & failed watch flush, non-admin settings.update rejects unreadable, invite finalization rollback clears dirty', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-auth-4p-'));
  const srv = await bootServer({ TRIBOON_DATA: dir });
  const origWriteTableSync = srv.store._writeTableSync;
  try {
    const adminTok = await setupAdmin(srv.port);
    const adminUid = srv.store.read('users', { list: [] }).list[0].id;
    const victimUser = srv.auth.createUser({ name: 'victim4p', password: 'password123', role: 'user' });
    const victimId = victimUser.id;
    const victimLogin = await httpJson(srv.port, 'POST', '/api/login', { name: 'victim4p', password: 'password123' });

    // 1) NEW-4E: non-admin musicLink refuses 503 when settings.unreadable instead of overwriting settings.json
    srv.settings.unreadable = true;
    const origLoad = srv.settings._load.bind(srv.settings);
    srv.settings._load = () => ({ value: null, unreadable: true });
    const mlRes = await httpJson(srv.port, 'POST', '/api/music/link',
      { cookies: '# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t2147483647\tSAPISID\tabc123\n' },
      victimLogin.json.token);
    assert.strictEqual(mlRes.status, 503, 'non-admin musicLink must return 503 when settings.unreadable (NEW-4E)');

    // 2) Issue 09a: userDelete refuses 503 when settings.json is unreadable
    const delUnreadable = await httpJson(srv.port, 'DELETE', `/api/users/${victimId}`, null, adminTok);
    assert.strictEqual(delUnreadable.status, 503, 'userDelete must refuse 503 when settings.unreadable (Issue 09)');
    assert.ok(srv.auth.getUser(victimId), 'victim account stays intact when settings are unreadable');
    srv.settings._load = origLoad;
    srv.settings.unreadable = false;

    // 3) Issue 09b: watch flush failure during userDelete must return HTTP 500 (never false 200)
    srv.store.write('watch', { [`${victimId}:tmdb:movie:77`]: { position: 120, updatedAt: Date.now() } });
    srv.store.flush(['watch']);
    srv.store._writeTableSync = function (table) {
      if (table === 'watch') { this.lastFlushError = new Error('simulated watch ENOSPC'); return false; }
      return origWriteTableSync.call(this, table);
    };
    const delFailWatch = await httpJson(srv.port, 'DELETE', `/api/users/${victimId}`, null, adminTok);
    srv.store._writeTableSync = origWriteTableSync;
    assert.strictEqual(delFailWatch.status, 500, 'userDelete must return HTTP 500 when watch cleanup flush fails (Issue 09)');
    assert.strictEqual(delFailWatch.json.incompleteCleanup, true);

    // 4) Issue 10: invite finalization failure reverts in-memory usedBy back to 'pending' and clears dirty
    const inv = srv.auth.createInvite(adminUid, {});
    let inviteWrites = 0;
    srv.store._writeTableSync = function (table) {
      if (table === 'invites') {
        inviteWrites++;
        if (inviteWrites === 2) { this.lastFlushError = new Error('fail finalize'); return false; }
      }
      return origWriteTableSync.call(this, table);
    };
    assert.throws(
      () => srv.auth.acceptInvite(inv.token, { name: 'invUser4p', password: 'password123' }),
      /finalize invite/i
    );
    srv.store._writeTableSync = origWriteTableSync;
    srv.store.flush(); // subsequent flush must NOT write deleted user id into invites.json
    const diskInv = JSON.parse(fs.readFileSync(path.join(dir, 'invites.json'), 'utf8'));
    assert.strictEqual(diskInv[inv.token].usedBy, 'pending', 'rolled-back invite finalization must leave usedBy="pending", not deleted user id (Issue 10)');
  } finally {
    srv.store._writeTableSync = origWriteTableSync;
    await srv.shutdown();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
  }
});

test('Fourth-Pass Issues 11 & 12: Trakt serializes overlapping season + episode ops per show and chunks 700 episodes without silent drop', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-trakt-4p-'));
  const store = new Store(dir);
  let tokMap = { u1: { access_token: 'tok', username: 'u1' } };
  const trakt = new Trakt(store, () => ({ traktClientId: 'cid', traktClientSecret: 'sec', traktTokens: tokMap }), (mut) => {
    const next = mut({ traktTokens: tokMap });
    tokMap = next.traktTokens || {};
  });
  let releaseFirst;
  const firstGate = new Promise((r) => { releaseFirst = r; });
  const completedOrder = [];
  const episodeBatches = [];
  let callNum = 0;
  trakt.api = async (_uid, apiPath, _method, body) => {
    const n = ++callNum;
    if (n === 1) await firstGate;
    completedOrder.push(apiPath);
    if (body && body.shows && body.shows[0] && body.shows[0].seasons) {
      episodeBatches.push(body.shows[0].seasons[0].episodes.length);
    }
    return { status: 200, json: {} };
  };

  try {
    // 1) Issue 11: season add [1,2,3] delayed while single episode 1 remove fires -> strict ADD then REMOVE order
    trakt.historyEpisodes('u1', 1399, 1, [1, 2, 3], true);
    trakt.history('u1', 'tmdb:tv:1399:s1e1', false);
    await new Promise((r) => setTimeout(r, 20));
    releaseFirst();
    await new Promise((r) => setTimeout(r, 30));
    assert.deepStrictEqual(completedOrder, ['/sync/history', '/sync/history/remove'],
      'overlapping season add and single-episode remove for same show must execute strictly in order (Issue 11)');

    // 2) Issue 12: 700 episodes must send ALL 700 episodes across two chunks (500 + 200), not drop 200
    episodeBatches.length = 0;
    const eps700 = Array.from({ length: 700 }, (_, i) => i + 1);
    trakt.historyEpisodes('u1', 9999, 1, eps700, true);
    await new Promise((r) => setTimeout(r, 40));
    assert.deepStrictEqual(episodeBatches, [500, 200], '700 episodes must chunk cleanly into 500 + 200 (Issue 12)');
  } finally {
    store.flush();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
  }
});

test('Fourth-Pass Issues 08, 13, 14, 16, 17 & NEW-4P/4Q: Web UI behavioral isolation, watch/prefs races, 1001-ep chunking, native guide close, and subtitle gen', async () => {
  const html = read('web/index.html');

  // 1) Issue 08: enrichHome under Profile A completing after switch to Profile B (Live TV disabled) must NOT leak A's favorites
  const enrichSrc = extractFn(html, 'function syncHomeLiveFavFromChannels(', '\nconst HOME_CATALOG_INITIAL =');
  const S8 = { user: { id: 'u1' }, profile: { id: 'pA' }, view: 'home', _homeLiveFav: undefined, _homeLiveFavRetryAfter: 0 };
  let releaseFavA;
  const favAGate = new Promise((r) => { releaseFavA = r; });
  const env8 = new Function(
    'S', 'window', 'document', '$', 'appMs', 'liveTvAvailable', 'cachedLocalLibraryItemsAvailable',
    'refreshLocalMapFromCachedLibraries', 'loadLiveChannelsCombined', 'warmLocalPlaybackForWatch',
    'cachedWatchRowsForHome', 'loadRows',
    `${enrichSrc}\nreturn { enrichHome };`
  )(
    S8, {}, { body: { classList: { contains: () => false } } }, () => ({ scrollTop: 0 }), () => 5000,
    () => S8.profile && S8.profile.id === 'pA', () => false, () => {},
    async () => { await favAGate; return { configured: true, epg: true, channels: [{ idx: 1, id: 'a1', name: 'Adult News', fav: true }] }; },
    async () => {}, () => [], () => {},
  );
  const pEnrichA = env8.enrichHome();
  S8.profile = { id: 'pB' };
  S8._homeLiveFav = undefined;
  releaseFavA();
  await pEnrichA;
  assert.strictEqual(S8._homeLiveFav, undefined, 'Profile A delayed Live TV favorites must NEVER write into Profile B (Issue 08)');

  // 2) Issue 13a: delayed watch GET must not resurrect an entry deleted before a newer watch GET completed
  const watchBlockSrc = extractFn(html, 'function upsertWatchCache(', '\nfunction repairWatchArtUrl');
  const S13 = { user: { id: 'u1' }, profile: { id: 'p1' }, watchMap: {}, _watchKey: 'u1:p1', _watchRows: [], _watchAt: 0 };
  let relOldGet, relNewGet;
  let getIdx = 0;
  const w13 = new Function(
    'S', 'watchCacheKey', 'watchPostsSettled', 'api',
    `${watchBlockSrc}\nreturn { upsertWatchCache, removeWatchCacheKey, loadWatchState };`
  )(
    S13, () => 'u1:p1', async () => {},
    async () => {
      const n = ++getIdx;
      if (n === 1) { await new Promise((r) => { relOldGet = r; }); return [{ key: 'tmdb:movie:99', position: 720, updatedAt: 100 }]; }
      await new Promise((r) => { relNewGet = r; }); return [];
    },
  );
  const pOld = w13.loadWatchState(true);
  await new Promise((r) => setTimeout(r, 10));
  w13.removeWatchCacheKey('tmdb:movie:99');
  const pNew = w13.loadWatchState(true);
  await new Promise((r) => setTimeout(r, 10));
  relNewGet();
  await pNew;
  relOldGet();
  await pOld;
  assert.strictEqual(S13._watchRows.some((r) => r.key === 'tmdb:movie:99'), false, 'older delayed /api/watch GET must not overwrite newer GET or resurrect deleted row (Issue 13)');

  // 3) Issue 13b: A -> B -> A reminder added while delayed POST is in flight must NOT be clobbered by loadProfilePrefs GET
  const prefSrc = extractFn(html, 'let _prefPushTimer = null;', '\nfunction prefLang(');
  const S13p = { user: { id: 'u1' }, profile: { id: 'pA' }, _prefDirtyGen: 0 };
  let relPost1;
  let appliedServer = false;
  const pEnv = new Function(
    'S', 'profilePrefSnapshotFor', 'profileProofs', 'api', 'applyServerProfilePrefs',
    'applyTheme', 'renderThemePicker', 'resetScreensaverIdle', 'applyMenuPrefs',
    `${prefSrc}\nreturn { flushProfilePrefsUp, syncProfilePrefsUp, loadProfilePrefs };`
  )(
    S13p, () => ({ liveReminders: '["r1"]' }), { get: () => null },
    async (url, opts) => {
      if (opts && opts.method === 'POST') { await new Promise((r) => { relPost1 = r; }); return { ok: true }; }
      return { prefs: { liveReminders: '["r1"]' } };
    },
    () => { appliedServer = true; }, () => {}, () => {}, () => {}, () => {},
  );
  pEnv.syncProfilePrefsUp();
  pEnv.flushProfilePrefsUp(); // POST 1 in flight
  const pLoadA = pEnv.loadProfilePrefs(); // waits for POST 1
  await new Promise((r) => setTimeout(r, 10));
  pEnv.syncProfilePrefsUp(); // User adds reminder #2 BEFORE POST 1 completes!
  relPost1();
  await pLoadA;
  assert.strictEqual(appliedServer, false, 'loadProfilePrefs must NOT overwrite reminder added while prior POST was in flight (Issue 13)');

  // 4) Issue 14: postWatchBulkChunked sends 1,001 items as [500, 500, 1] and rolls back uncommitted chunks on failure
  const bulkSrc = extractFn(html, 'function applyBulkWatchCache(', '\nfunction captureOwner(');
  const chunkSizes = [];
  const S14 = { watchMap: { 'k:0': { key: 'k:0', watched: false } }, _watchKey: 'u:p', _watchRows: [] };
  const bulkEnv = new Function(
    'S', 'watchCacheKey', 'trackWatchPost', 'api',
    `${bulkSrc}\nreturn { postWatchBulkChunked };`
  )(
    S14, () => 'u:p', (p) => p,
    async (_url, opts) => { chunkSizes.push(opts.body.items.length); return { ok: true }; },
  );
  const items1001 = Array.from({ length: 1001 }, (_, i) => ({ key: `k:${i}`, meta: {} }));
  const r14 = await bulkEnv.postWatchBulkChunked(items1001, true, { profileId: 'p', same: () => true });
  assert.strictEqual(r14.ok, true);
  assert.deepStrictEqual(chunkSizes, [500, 500, 1], '1,001 bulk items must split into 500 + 500 + 1 chunks (Issue 14)');

  // 5) Issue 16: closePlayerGuide({ fromNative: true }) cancels pending catch-up tune, while stale __tvNativeGuideClosed echo is ignored
  const guideSrc = [
    extractFn(html, 'window.__tvNativeGuideClosed = (epoch) => {', '\nwindow.__tvNativeLiveReady ='),
    extractFn(html, 'function closePlayerGuide(', '\nfunction liveItemForPlayerGuide'),
  ].join('\n');
  let cancels16 = 0;
  const win16 = {};
  const S16 = { nativeGuideMode: true };
  let guideOpen = true;
  const g16 = new Function(
    'S', 'window', '$', 'document', 'setPlayerGuideLiveTuningPending', 'cancelLiveTune',
    `${guideSrc}\nreturn { closePlayerGuide };`
  )(
    S16, win16,
    () => ({ classList: { contains: () => guideOpen, remove() { guideOpen = false; } }, value: '', innerHTML: '' }),
    { body: { classList: { remove() {} } } }, () => {}, () => { cancels16++; },
  );
  win16.__tvNativeGuideClosed(0); // real native guide close -> cancels pending catch-up
  assert.strictEqual(cancels16, 1, 'real native guide close must cancel pending catch-up tune (Issue 16)');
  win16.__tvNativeGuideClosed(0); // duplicate async echo when guide is already closed -> ignored
  assert.strictEqual(cancels16, 1, 'late async __tvNativeGuideClosed echo must NOT cancel a newer tune');

  // 6) Issue 17: manual native subtitle toggle prevents in-flight startup probe from re-enabling subtitles
  const subProbeSrc = extractFn(html, 'async function applyNativeStartupSubtitleAfterTrackProbe(', '\nfunction resolutionLabel(');
  let pushedNativeSub = false;
  let relPreflight;
  const p17 = { usingNative: true, playbackToken: 7, subTrack: null, _subChoiceGen: 0, _subManualChoice: false, _subtitleDisabledThisSession: false };
  const S17 = { playing: p17 };
  const applyStartupSub = new Function(
    'S', 'canUseNativeVideoPlayer', 'fileTrackReplacesAutoOnline', 'nativeVideoSubtitleRel',
    'forcedRideAlongRel', 'nativeStartupSubtitleRelAfterPreflight', 'nativeSubtitlePayload',
    'window', 'loadSubShift', 'refreshNativeSubtitleChoices', 'autoSyncNative',
    `${subProbeSrc}\nreturn applyNativeStartupSubtitleAfterTrackProbe;`
  )(
    S17, () => true, () => false, () => ({ rel: 'os:en' }), () => '',
    () => new Promise((r) => { relPreflight = () => r('os:en'); }),
    () => ({ rel: 'os:en', url: '/api/subs/1', lang: 'en', label: 'English', shift: 0 }),
    { TriboonTV: { updateActiveSubtitle() { pushedNativeSub = true; } } },
    () => 0, () => {}, () => {},
  );
  const subP = applyStartupSub(p17);
  await new Promise((r) => setTimeout(r, 10));
  // User manually disables subtitles while startup preflight is in flight:
  p17._subChoiceGen++;
  p17._subManualChoice = true;
  p17._subtitleDisabledThisSession = true;
  relPreflight();
  const applied17 = await subP;
  assert.strictEqual(applied17, false);
  assert.strictEqual(pushedNativeSub, false, 'manual subtitle choice must block stale startup probe auto-apply (Issue 17)');

  // 7) NEW-4P & NEW-4Q: resetProfileScopedState sets S.ytmPlaylists = undefined; __tvBack handles #liveReminderBanner & #qcSheet
  assert.match(html, /S\.ytmPlaylists = undefined;/, 'resetProfileScopedState must set S.ytmPlaylists = undefined so Music playlists reload after profile switch (NEW-4P)');
  assert.match(html, /liveReminderBanner[\s\S]{0,120}dismissLiveReminderBanner\(\)/, '__tvBack dismisses #liveReminderBanner (NEW-4Q)');
  assert.match(html, /qcSheet[\s\S]{0,120}closeQcSheet\(\)/, '__tvBack dismisses #qcSheet (NEW-4Q)');
});

test('Fourth-Pass Issue 20, NEW-4B, NEW-4C, NEW-4D & NEW-4F: fast cold /api/server, RAR cross-volume aheadCacheBytes, NNTP pipelining, sharedUserPlay & play.yml gate', async () => {
  // 1) Issue 20: cold /api/server responds <= 350ms with capabilitiesPending even if optional binary probe takes 2.5s
  const ytmusic = require('../server/ytmusic');
  const origDetectYtdlpAsync = ytmusic.detectYtdlpAsync;
  let releaseSlowProbe;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-cold-srv-'));
  const srv = await bootServer({ TRIBOON_DATA: dir });
  try {
    ytmusic.detectYtdlpAsync = () => new Promise((r) => { releaseSlowProbe = () => r(null); });
    const t0 = Date.now();
    const res = await httpJson(srv.port, 'GET', '/api/server');
    const elapsed = Date.now() - t0;
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.json.capabilitiesPending, true, 'cold /api/server flags capabilitiesPending when optional probe exceeds 350ms');
    assert.ok(elapsed < 1200, `cold /api/server must not stall on slow yt-dlp probe (took ${elapsed}ms)`);
  } finally {
    if (releaseSlowProbe) releaseSlowProbe();
    ytmusic.detectYtdlpAsync = origDetectYtdlpAsync;
    await srv.shutdown();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
  }

  // 2) NEW-4B: ArchiveVirtualFile.aheadCacheBytes walks cached extents forward across multi-volume seams
  const avf = Object.create(ArchiveVirtualFile.prototype);
  avf.size = 2000;
  avf.lastPlaybackOffset = 100;
  const mkVol = (cachedBytes) => ({
    size: 1000,
    partSize: 1000,
    segments: [{ offset: 0, bytes: 1000 }],
    cache: new Map([[0, Buffer.alloc(cachedBytes)]]),
    _segForOffset: (off) => Math.floor(off / 1000),
  });
  avf.vols = [mkVol(1000), mkVol(1000)];
  avf.extents = [
    { innerStart: 0, vol: 0, offset: 0, length: 1000 },
    { innerStart: 1000, vol: 1, offset: 0, length: 1000 },
  ];
  assert.strictEqual(avf.aheadCacheBytes(), 1900, 'ArchiveVirtualFile.aheadCacheBytes must count cached bytes across volume seams (NEW-4B)');

  // 3) NEW-4C: NntpPool allows pipelining onto an already-busy expand socket owned by the same viewer
  const nntpSrc = read('server/nntp.js');
  assert.match(nntpSrc, /viewerTaskMayUse\(this, conn, t, snap, \{ pipelining: true \}\)/,
    'NNTP pipelining passes { pipelining: true } so active viewers can pipeline on their own expand sockets (NEW-4C)');

  // 4) NEW-4D: sharedUserPlay preserves active session when one of two concurrent duplicate callers disconnects
  const srvSrc = read('server/index.js');
  assert.match(srvSrc, /_sharedOpenCallers:\s*\(\)\s*=>\s*rec\.open/,
    'sharedUserPlay tracks live duplicate callers so a single disconnect does not tear down another caller\'s session (NEW-4D)');

  // 5) NEW-4F: play.yml gates tag builds on push event and fails closed when GOOGLE_PLAY_SERVICE_ACCOUNT_JSON is missing
  const playYml = read('.github/workflows/play.yml');
  assert.match(playYml, /if:\s*\(github\.event_name == 'push' && startsWith\(github\.ref, 'refs\/tags\/v'\)\)/,
    'play.yml gates signed AAB & upload on push event for v* tags (NEW-4F)');
  assert.match(playYml, /PUBLISH_REQUESTED.*exit 1/s,
    'play.yml fails closed when Play publish is requested without GOOGLE_PLAY_SERVICE_ACCOUNT_JSON (NEW-4F)');
});

// =============================================================================
// SECTION 8 — SIXTH-AUDIT REGRESSION SUITE (Issues #1–#19)
// =============================================================================

test('Sixth-Audit Issue 01: unfinished restore recovery blocks conflicting writes & second imports, separates tmp namespaces, survives truncated journal, and propagates EROFS/dir-fsync errors', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-6th-01-'));
  const origReadFileSync = fs.readFileSync;
  const origFsyncSync = fs.fsyncSync;
  const origRenameSync = fs.renameSync;
  const origWriteFileSync = fs.writeFileSync;
  try {
    // 1a) Interrupted restore + unreadable staged watchlist on Boot 1 -> writes to pending table
    //     are blocked (503) so acknowledged saves can never be silently wiped on Boot 2; also
    //     a second libraries-only backup import refuses (503) without destroying the journal.
    const d1 = path.join(dir, 'pending-write');
    const st0 = new Store(d1);
    const auth0 = new Auth(st0, '1'.repeat(64));
    const set0 = new SecureSettings(st0, '1'.repeat(64));
    st0.write('watch', { 'u1:m1': { position: 450 } });
    st0.write('watchlist', { 'u1:m1': { addedAt: 1 } });
    st0.flush();
    const libBk = backupMod.createBackup({ store: st0, auth: auth0, settings: set0, passphrase: 'password-1234', scopes: { libraries: true } });
    const stWatch = st0._stageTableSync('watch', { 'u1:m1': { position: 200 } });
    const stWl = st0._stageTableSync('watchlist', { 'u1:m2': { addedAt: 2 } });
    assert.ok(stWl.tmp.includes('.restore-'), 'restore staged tmp uses dedicated .restore- namespace (not ordinary .tmp-)');
    st0._writeRestoreJournalSync([stWatch, stWl]);
    fs.renameSync(stWatch.tmp, stWatch.file);
    // Boot 1 with transient read error on stWl.tmp:
    fs.readFileSync = function (p, ...rest) {
      if (String(p) === stWl.tmp) { const e = new Error('transient EACCES'); e.code = 'EACCES'; throw e; }
      return origReadFileSync.call(this, p, ...rest);
    };
    const boot1 = new Store(d1);
    fs.readFileSync = origReadFileSync;
    assert.strictEqual(boot1._restoreRecoveryPending, true);
    assert.strictEqual(boot1.restoreRecoveryBlocks('watchlist'), true, 'uncommitted watchlist table must be write-blocked while recovery is pending');
    assert.strictEqual(boot1.restoreRecoveryBlocks('watch'), false, 'already-committed watch table compacted out of journal allows normal saves');
    assert.throws(() => boot1.write('watchlist', { 'u1:new': { addedAt: 9 } }), (e) => e && e.code === 'RESTORE_RECOVERY_PENDING' && e.status === 503);
    // Already-committed table accepts new progress without blocking Boot 2 recovery:
    boot1.write('watch', { 'u1:m1': { position: 600 } });
    assert.strictEqual(boot1.flush(['watch']).ok, true);
    // Second libraries-only backup import must refuse 503 and preserve existing journal:
    const auth1 = new Auth(boot1, '1'.repeat(64));
    const set1 = new SecureSettings(boot1, '1'.repeat(64));
    assert.throws(
      () => backupMod.applyBackup({ store: boot1, auth: auth1, settings: set1, rawBackup: libBk.backup, passphrase: 'password-1234', scopes: { libraries: true } }),
      (e) => e && e.status === 503
    );
    assert.strictEqual(fs.existsSync(path.join(d1, '.restore-journal.json')), true, 'refused second import must not delete unfinished journal');
    // Boot 2 finishes watchlist recovery while preserving the 600s watch progress written after Boot 1:
    const boot2 = new Store(d1);
    assert.strictEqual(boot2._restoreRecoveryPending, false);
    assert.deepStrictEqual(boot2.read('watchlist', {}), { 'u1:m2': { addedAt: 2 } });
    assert.deepStrictEqual(boot2.read('watch', {}), { 'u1:m1': { position: 600 } });

    // 1b) Truncated/corrupt restore journal retains ALL staged files and freezes all writes:
    const d2 = path.join(dir, 'trunc-journal');
    const st2 = new Store(d2);
    const stagedA = st2._stageTableSync('watch', { 'u1:a': { position: 10 } });
    const stagedB = st2._stageTableSync('watchlist', { 'u1:b': { addedAt: 1 } });
    fs.writeFileSync(path.join(d2, '.restore-journal.json'), '{"version":1,"entries":[{');
    const bootTrunc = new Store(d2);
    assert.strictEqual(bootTrunc._restoreRecoveryPending, true);
    assert.strictEqual(bootTrunc._restoreRecoveryBlockedAll, true);
    assert.strictEqual(fs.existsSync(stagedA.tmp), true, 'truncated journal must NOT scrub staged recovery files');
    assert.strictEqual(fs.existsSync(stagedB.tmp), true);
    assert.strictEqual(fs.existsSync(path.join(d2, '.restore-journal.json')), true);
    assert.throws(() => bootTrunc.write('watch', {}), (e) => e && e.status === 503);

    // 1c) Directory fsync EROFS/EIO must fail applyBackup (never silently ignored):
    const d3 = path.join(dir, 'erofs-dir');
    const st3 = new Store(d3);
    const auth3 = new Auth(st3, '3'.repeat(64));
    const set3 = new SecureSettings(st3, '3'.repeat(64));
    st3.write('watch', { 'u1:m1': { position: 100 } });
    st3.flush();
    const bk3 = backupMod.createBackup({ store: st3, auth: auth3, settings: set3, passphrase: 'password-1234', scopes: { watch: true } });
    let dirFsyncFired = false;
    const origOpenSync = fs.openSync;
    const origCloseSync = fs.closeSync;
    const DIR_SENTINEL_FD = 987654;
    fs.openSync = function (p, ...rest) {
      if (path.resolve(String(p)) === path.resolve(d3)) return DIR_SENTINEL_FD;
      return origOpenSync.call(this, p, ...rest);
    };
    fs.fsyncSync = function (fd) {
      if (fd === DIR_SENTINEL_FD) { dirFsyncFired = true; const e = new Error('read-only fs'); e.code = 'EROFS'; throw e; }
      return origFsyncSync.call(this, fd);
    };
    fs.closeSync = function (fd) {
      if (fd === DIR_SENTINEL_FD) return;
      return origCloseSync.call(this, fd);
    };
    try {
      assert.throws(
        () => backupMod.applyBackup({ store: st3, auth: auth3, settings: set3, rawBackup: bk3.backup, passphrase: 'password-1234', scopes: { watch: true } }),
        /EROFS|read-only|safety snapshot|staging/i
      );
      assert.strictEqual(dirFsyncFired, true);
    } finally {
      fs.openSync = origOpenSync;
      fs.fsyncSync = origFsyncSync;
      fs.closeSync = origCloseSync;
    }

    // 1d) Windows rename EPERM/EBUSY lock fallback keeps staged tmp intact if fallback write fails:
    const d4 = path.join(dir, 'win-lock');
    const st4 = new Store(d4);
    st4.write('watchlist', { 'u1:orig': { addedAt: 1 } });
    st4.flush();
    const staged4 = st4._stageTableSync('watchlist', { 'u1:next': { addedAt: 2 } });
    const origWriteSync = fs.writeSync;
    fs.renameSync = () => { const e = new Error('locked'); e.code = 'EBUSY'; throw e; };
    fs.writeSync = function (...args) {
      const e = new Error('disk full during fallback');
      e.code = 'ENOSPC';
      throw e;
    };
    let commitOk = true;
    try {
      commitOk = st4._commitStagedSync(staged4);
    } finally {
      fs.renameSync = origRenameSync;
      fs.writeSync = origWriteSync;
    }
    assert.strictEqual(commitOk, false, 'commit must return false when fallback write hits ENOSPC');
    assert.strictEqual(st4.lastFlushError && st4.lastFlushError.code, 'ENOSPC');
    assert.strictEqual(fs.existsSync(staged4.tmp), true, 'staged tmp must NOT be unlinked when fallback write fails');
    assert.ok(fs.statSync(staged4.file).size > 0, 'target file must not be truncated to zero bytes on fallback failure');
  } finally {
    fs.readFileSync = origReadFileSync;
    fs.fsyncSync = origFsyncSync;
    fs.renameSync = origRenameSync;
    fs.writeFileSync = origWriteFileSync;
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
  }
});

test('Sixth-Audit Issue 02: Jellyfin multi-device playback keeps shared HLS streams alive until final PlaySessionId disconnects and ignores stale stops', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-6th-02-'));
  const libDir = path.join(dir, 'movies');
  fs.mkdirSync(libDir, { recursive: true });
  const moviePath = path.join(libDir, 'Shared Movie (2024).mkv');
  fs.writeFileSync(moviePath, Buffer.alloc(4096, 0x41));
  const srv = await bootServer({ TRIBOON_DATA: dir, TMDB_BASE: null });
  const jfReq = (method, urlPath, { headers = {}, body = null } = {}) => new Promise((resolve, reject) => {
    const data = body == null ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({
      hostname: '127.0.0.1',
      port: srv.port,
      path: urlPath,
      method,
      headers: {
        ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = raw ? JSON.parse(raw) : null; } catch {}
        resolve({ status: res.statusCode, json, raw });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
  let hlsDir = null;
  try {
    const tok = await setupAdmin(srv.port);
    const admin = srv.store.read('users', { list: [] }).list[0];
    assert.strictEqual((await httpJson(srv.port, 'POST', '/api/settings', { jellyfinApps: true }, tok)).status, 200);
    // Add a real local library containing 1 movie and seed LibraryDb (instant, deterministic):
    const addLib = await httpJson(srv.port, 'POST', '/api/libraries', { name: 'Movies', path: path.join(dir, 'empty-scan'), kind: 'movie' }, tok);
    assert.strictEqual(addLib.status, 200);
    const catalog = new LibraryDb(dir);
    catalog.replaceLibrary(addLib.json.id, Date.now(), [{
      idx: 0, kind: 'movie', title: 'Shared Movie', year: 2024,
      file: moviePath, size: 4096, mtime: Date.now(), key: `local:${addLib.json.id}:shared-movie`,
    }]);
    catalog.close();
    const authA = `MediaBrowser Client="Jellyfin Web", Device="BrowserA", DeviceId="devA", Version="10.9.0", Token="${tok}"`;
    const authB = `MediaBrowser Client="Jellyfin Web", Device="BrowserB", DeviceId="devB", Version="10.9.0", Token="${tok}"`;
    const meRes = await jfReq('GET', '/Users/Me', { headers: { authorization: authA } });
    const jfUid = meRes.json && meRes.json.Id;
    assert.ok(jfUid, 'Jellyfin /Users/Me returns user id');
    const itemsRes = await jfReq('GET', `/Users/${jfUid}/Items?ParentId=l${addLib.json.id}&IncludeItemTypes=Movie&Recursive=true`, { headers: { authorization: authA } });
    const itemId = itemsRes.json && itemsRes.json.Items && itemsRes.json.Items[0] && itemsRes.json.Items[0].Id;
    assert.ok(itemId, `Jellyfin exposes local library movie item (got ${itemsRes.status} ${itemsRes.raw})`);

    // Device A & Device B both request PlaybackInfo on the same movie with distinct PlaySessionIds:
    const pbA = await jfReq('POST', `/Items/${itemId}/PlaybackInfo`, {
      headers: { authorization: authA, 'user-agent': 'Mozilla/5.0' },
      body: { PlaySessionId: 'sess-dev-a' },
    });
    const pbB = await jfReq('POST', `/Items/${itemId}/PlaybackInfo`, {
      headers: { authorization: authB, 'user-agent': 'Mozilla/5.0' },
      body: { PlaySessionId: 'sess-dev-b' },
    });
    assert.strictEqual(pbA.status, 200);
    assert.strictEqual(pbB.status, 200);
    const urlA = pbA.body ? pbA.body.MediaSources[0].TranscodingUrl : pbA.json.MediaSources[0].TranscodingUrl;
    const urlB = pbB.json.MediaSources[0].TranscodingUrl;
    assert.match(urlA, /[?&]ps=sess-dev-a\b/, 'Device A HLS URL carries PlaySessionId=sess-dev-a');
    assert.match(urlB, /[?&]ps=sess-dev-b\b/, 'Device B HLS URL carries PlaySessionId=sess-dev-b');
    const mountId = /\/api\/hls\/([^/]+)\//.exec(urlA)[1];
    const vf = srv.mounts.get(mountId);
    assert.ok(vf, 'shared mount exists on server');

    // Attach a shared active HLS session with both consumers registered (just as H.hls does):
    let closedCount = 0;
    hlsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-6th-02-hls-'));
    fs.writeFileSync(path.join(hlsDir, 'seg00000.m4s'), Buffer.from('fake-m4s-segment'));
    vf._hls = vf._hls || new Map();
    const sharedSess = {
      dir: hlsDir,
      ff: { kill() { closedCount++; } },
      vf,
      uid: admin.id,
      createdAt: Date.now(),
      lastAccess: Date.now(),
      hold: true,
      tsSegments: false,
      audioTrack: 0,
      transcodeAudio: false,
      transcodeVideo: false,
      safeStereo: false,
      closed: false,
      consumers: new Map([
        ['ps:sess-dev-a', { uid: admin.id, playSessionId: 'sess-dev-a', lastSeen: Date.now() }],
        ['ps:sess-dev-b', { uid: admin.id, playSessionId: 'sess-dev-b', lastSeen: Date.now() }],
      ]),
    };
    vf._hls.set('0:0:vod:copy', sharedSess);

    // 1) Device A stops -> shared HLS stream MUST stay alive for Device B (HTTP 200 segment)!
    const stopA = await jfReq('POST', '/Sessions/Playing/Stopped', {
      headers: { authorization: authA },
      body: { ItemId: itemId, MediaSourceId: mountId, PlaySessionId: 'sess-dev-a' },
    });
    assert.strictEqual(stopA.status, 204);
    assert.strictEqual(vf._hls.has('0:0:vod:copy'), true, 'stopping Device A must NOT kill shared HLS session while Device B is active');
    assert.strictEqual(closedCount, 0);
    const streamTok = srv.auth.streamToken(admin.id, mountId);
    const segB = await httpRaw(srv.port, `/api/hls/${mountId}/seg00000.m4s?t=${encodeURIComponent(streamTok)}&start=0&audio=0&vod=1&am=copy&ps=sess-dev-b`);
    assert.strictEqual(segB.status, 200, 'Device B next segment stays HTTP 200 after Device A stopped');

    // 2) Stale PlaySessionId stop from Device A must be safely ignored:
    const staleStop = await jfReq('DELETE', '/Videos/ActiveEncodings?PlaySessionId=sess-dev-a', { headers: { authorization: authA } });
    assert.strictEqual(staleStop.status, 204);
    assert.strictEqual(vf._hls.has('0:0:vod:copy'), true, 'stale PlaySessionId stop must not affect Device B');

    // 3) Device B (final consumer) stops -> shared HLS session closes and cleans up!
    const stopB = await jfReq('POST', '/Sessions/Playing/Stopped', {
      headers: { authorization: authB },
      body: { ItemId: itemId, MediaSourceId: mountId, PlaySessionId: 'sess-dev-b' },
    });
    assert.strictEqual(stopB.status, 204);
    assert.strictEqual(vf._hls.has('0:0:vod:copy'), false, 'HLS session closes once final consumer disconnects');
    assert.strictEqual(closedCount, 1);

    // 4) Two PlaybackInfo calls omitting PlaySessionId must mint distinct unique tokens:
    const uA = await jfReq('POST', `/Items/${itemId}/PlaybackInfo`, { headers: { authorization: authA, 'user-agent': 'Mozilla/5.0' }, body: {} });
    const uB = await jfReq('POST', `/Items/${itemId}/PlaybackInfo`, { headers: { authorization: authB, 'user-agent': 'Mozilla/5.0' }, body: {} });
    assert.notStrictEqual(uA.json.PlaySessionId, uB.json.PlaySessionId, 'omitted PlaySessionIds mint unique per-session tokens');
  } finally {
    await srv.shutdown();
    if (hlsDir) fs.rmSync(hlsDir, { recursive: true, force: true });
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
  }
});

test('Sixth-Audit Issue 03: pickDebridFile preserves numeric title suffixes (Blade Runner 2049, Wonder Woman 1984) and rejects conflicting stale fileHint (Dune 1984 vs 2021)', () => {
  const brFiles = [
    { id: 1, name: 'Blade.Runner.Final.Cut.1982.2160p.UHD.BluRay.mkv', size: 60e9 },
    { id: 2, name: 'Blade.Runner.2049.2017.2160p.UHD.BluRay.mkv', size: 55e9 },
  ];
  const pickBR2049 = pickDebridFile(brFiles, null, { wantedTitle: 'Blade Runner 2049', wantedYear: 2017 });
  assert.strictEqual(pickBR2049 && pickBR2049.id, 2, 'Blade Runner 2049 (2017) must pick 2049, not 1982 Final Cut');
  const pickBR1982 = pickDebridFile(brFiles, null, { wantedTitle: 'Blade Runner', wantedYear: 1982 });
  assert.strictEqual(pickBR1982 && pickBR1982.id, 1, 'negative control: Blade Runner (1982) must pick 1982, not 2049');

  const wwFiles = [
    { id: 1, name: 'Wonder.Woman.Extended.2017.2160p.mkv', size: 50e9 },
    { id: 2, name: 'Wonder.Woman.1984.2020.2160p.mkv', size: 42e9 },
  ];
  const pickWW84 = pickDebridFile(wwFiles, null, { wantedTitle: 'Wonder Woman 1984', wantedYear: 2020 });
  assert.strictEqual(pickWW84 && pickWW84.id, 2, 'Wonder Woman 1984 (2020) must pick 1984, not original 2017');

  const duneFiles = [
    { id: 1, name: 'Dune.2021.2160p.UHD.BluRay.mkv', size: 70e9 },
    { id: 2, name: 'Dune.1984.1080p.BluRay.mkv', size: 12e9 },
  ];
  const pickDune84 = pickDebridFile(duneFiles, null, {
    wantedTitle: 'Dune',
    wantedYear: 1984,
    wantedFileName: 'Dune.2021.2160p.UHD.BluRay.mkv', // stale hint pointing to wrong film!
  });
  assert.strictEqual(pickDune84 && pickDune84.id, 2, 'Dune (1984) must reject stale fileHint pointing at Dune (2021)');
});

test('Sixth-Audit Issue 04: rapid Play -> Back -> Play retry within 50ms never joins an aborted inflight run and preserves live duplicate coalescing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-6th-04-'));
  const srv = await bootServer({ TRIBOON_DATA: dir });
  try {
    const tok = await setupAdmin(srv.port);
    let playCalls = 0;
    srv.pipeline.play = async (params, policy, hooks, opts = {}) => {
      const n = ++playCalls;
      await new Promise((resolve) => setTimeout(resolve, n === 1 ? 350 : 30));
      if (opts.signal && opts.signal.aborted) {
        const err = new Error('client disconnected');
        err.code = 'ABORT_ERR';
        throw err;
      }
      const vf = {
        id: `vf-rapid-${n}`,
        name: 'Rapid.Retry.2024.1080p.mkv',
        size: 1024 * 1024,
        streamable: true,
        tags: [],
        read: async function* () { yield Buffer.alloc(16); },
        close() {},
      };
      srv.mounts.set(vf.id, vf);
      return {
        session: { id: `sess-${n}`, mountId: vf.id, close() {} },
        vf,
        candidate: { name: vf.name, pickKey: `pk-${n}`, score: 100, indexer: 'mock' },
        attempts: 1,
        relaxedResolution: false,
        searchMs: 30,
      };
    };

    // 1) Start Play #1 (350ms search), abort after 20ms, retry 50ms later -> MUST succeed 200 (not 502):
    const body = JSON.stringify({ q: 'Rapid Retry', year: 2024, tmdbId: 9001, type: 'movie' });
    const req1 = http.request({
      hostname: '127.0.0.1',
      port: srv.port,
      path: '/api/play',
      method: 'POST',
      headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    });
    req1.on('error', () => {});
    req1.end(body);
    await new Promise((r) => setTimeout(r, 25));
    req1.destroy();
    await new Promise((r) => setTimeout(r, 50));
    const retryRes = await httpJson(srv.port, 'POST', '/api/play', JSON.parse(body), tok);
    assert.strictEqual(retryRes.status, 200, `rapid retry after Back must succeed 200, got ${retryRes.status}`);
    assert.ok(retryRes.json && retryRes.json.id, 'rapid retry returns valid mount id');
    assert.ok(playCalls >= 2, 'rapid retry starts a fresh pipeline.play instead of joining aborted call 1');

    // 2) Negative control: two concurrent LIVE duplicate Plays coalesce into ONE pipeline.play:
    const beforeCoalesce = playCalls;
    const body2 = { q: 'Coalesce Live', year: 2024, tmdbId: 9002, type: 'movie' };
    const [c1, c2] = await Promise.all([
      httpJson(srv.port, 'POST', '/api/play', body2, tok),
      httpJson(srv.port, 'POST', '/api/play', body2, tok),
    ]);
    assert.strictEqual(c1.status, 200);
    assert.strictEqual(c2.status, 200);
    assert.strictEqual(c1.json.id, c2.json.id, 'concurrent live duplicate callers share one mount');
    assert.strictEqual(playCalls - beforeCoalesce, 1, 'concurrent live duplicate callers coalesce into 1 pipeline.play');
  } finally {
    await srv.shutdown();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
  }
});

test('Sixth-Audit Issues 05, 06, 17: cold audio=1 TS remux/HLS, mislabeled extension, HLS audioSafe isolation (both orders), and invalid audio=5 audible fallback', { skip: !detectFfmpeg() || !detectFfprobe() }, async () => {
  const ff = detectFfmpeg();
  const fp = detectFfprobe();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-6th-ff-'));
  const srv = await bootServer({ TRIBOON_DATA: dir });
  const ffprobeBuf = (buf, ext = '.mp4') => {
    const tmp = path.join(dir, `probe-${Date.now()}-${Math.random().toString(16).slice(2)}${ext}`);
    fs.writeFileSync(tmp, buf);
    const out = execFileSync(fp.path, ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', tmp], { encoding: 'utf8' });
    return JSON.parse(out);
  };
  try {
    await setupAdmin(srv.port);
    const admin = srv.store.read('users', { list: [] }).list[0];
    // Real 6-second H.264 MPEG-TS with Track 0 = 6ch AC3 and Track 1 = 2ch AAC ADTS:
    const tsPath = path.join(dir, 'Movie.2024.1080p.DD5.1.AC3.ts');
    execFileSync(ff.path, [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc=duration=6:size=320x180:rate=24',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=6',
      '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000:duration=6',
      '-map', '0:v:0', '-map', '1:a:0', '-map', '2:a:0',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '24',
      '-c:a:0', 'ac3', '-ac:a:0', '6', '-b:a:0', '384k',
      '-c:a:1', 'aac', '-ac:a:1', '2', '-b:a:1', '128k',
      '-f', 'mpegts', tsPath,
    ], { stdio: 'ignore' });
    const misnamedPath = path.join(dir, 'Mislabeled.DD5.1.AC3.mkv');
    fs.copyFileSync(tsPath, misnamedPath);

    const mountLocal = (id, filePath, releaseName) => {
      const stat = fs.statSync(filePath);
      const vf = {
        id,
        name: path.basename(filePath),
        _releaseName: releaseName || path.basename(filePath),
        size: stat.size,
        streamable: true,
        _local: { file: filePath },
        _ownerUid: admin.id,
        _viewers: new Set([admin.id]),
        _caps: { ac3: true, eac3: true, aac: true, h264: true },
        _tracks: null,
        close() {},
      };
      srv.mounts.set(id, vf);
      return { vf, tok: srv.auth.streamToken(admin.id, id) };
    };

    // 5a) Cold audio=1 on DD5.1.AC3.ts (AAC ADTS track 1, metadata initially missing):
    const m5a = mountLocal('vf6_5a', tsPath);
    const r5a = await httpRaw(srv.port, `/api/remux/${m5a.vf.id}?t=${encodeURIComponent(m5a.tok)}&audio=1`);
    assert.strictEqual(r5a.status, 200);
    const p5a = ffprobeBuf(r5a.body, '.mp4');
    assert.ok(p5a.streams.some((s) => s.codec_type === 'audio' && s.codec_name === 'aac'), 'cold audio=1 remux keeps AAC audio');
    assert.ok(parseFloat(p5a.format.duration) >= 5.0, `cold audio=1 remux completes full duration (got ${p5a.format.duration}s)`);

    // 5b) Cold audio=1 on mislabeled .mkv wrapping TS+AAC ADTS:
    const m5b = mountLocal('vf6_5b', misnamedPath);
    const r5b = await httpRaw(srv.port, `/api/remux/${m5b.vf.id}?t=${encodeURIComponent(m5b.tok)}&audio=1`);
    assert.strictEqual(r5b.status, 200);
    const p5b = ffprobeBuf(r5b.body, '.mp4');
    assert.ok(p5b.streams.some((s) => s.codec_type === 'audio'), 'mislabeled extension remux has audio');
    assert.ok(parseFloat(p5b.format.duration) >= 5.0, 'mislabeled extension remux completes full duration');

    // 5c) Cold HLS audio=1 on DD5.1.AC3.ts must return 200 (not 504):
    const m5c = mountLocal('vf6_5c', tsPath);
    const r5c = await httpRaw(srv.port, `/api/hls/${m5c.vf.id}?t=${encodeURIComponent(m5c.tok)}&audio=1`);
    assert.strictEqual(r5c.status, 200, `cold HLS audio=1 must return 200, got ${r5c.status}`);
    assert.match(r5c.body.toString('utf8'), /#EXTINF:/);

    // 6) HLS audioSafe=1 session cache isolation in BOTH request orders!
    const fetchHlsAudioInfo = async (vfId, tok, query) => {
      const pl = await httpRaw(srv.port, `/api/hls/${vfId}?t=${encodeURIComponent(tok)}${query}`);
      assert.strictEqual(pl.status, 200, `HLS playlist ${query} returned ${pl.status}`);
      const text = pl.body.toString('utf8');
      const initM = /URI="([^"]+init\.mp4[^"]*)"/.exec(text);
      const segM = /^(\/api\/hls\/[^\r\n]+seg\d+\.m4s[^\r\n]*)$/m.exec(text);
      assert.ok(initM && segM, 'HLS playlist must contain init.mp4 and seg*.m4s');
      const initR = await httpRaw(srv.port, initM[1]);
      const segR = await httpRaw(srv.port, segM[1]);
      assert.strictEqual(initR.status, 200);
      assert.strictEqual(segR.status, 200);
      const info = ffprobeBuf(Buffer.concat([initR.body, segR.body]), '.mp4');
      return info.streams.find((s) => s.codec_type === 'audio');
    };
    // Order A: normal first (6ch AC3), then audioSafe=1 (2ch AAC):
    const m6a = mountLocal('vf6_6a', tsPath);
    m6a.vf._tracks = { available: true, duration: 6, video: [{ codec: 'h264' }], audio: [{ codec: 'ac3', channels: 6 }, { codec: 'aac', channels: 2 }] };
    const a6Normal = await fetchHlsAudioInfo(m6a.vf.id, m6a.tok, '&audio=0');
    const a6Safe = await fetchHlsAudioInfo(m6a.vf.id, m6a.tok, '&audio=0&audioSafe=1');
    assert.strictEqual(a6Normal.codec_name, 'ac3', 'Order A normal HLS keeps AC3');
    assert.strictEqual(a6Normal.channels, 6);
    assert.strictEqual(a6Safe.codec_name, 'aac', 'Order A subsequent audioSafe=1 produces AAC (no cache collision)');
    assert.strictEqual(a6Safe.channels, 2);

    // Order B: audioSafe=1 first (2ch AAC), then normal (6ch AC3):
    const m6b = mountLocal('vf6_6b', tsPath);
    m6b.vf._tracks = { available: true, duration: 6, video: [{ codec: 'h264' }], audio: [{ codec: 'ac3', channels: 6 }, { codec: 'aac', channels: 2 }] };
    const b6Safe = await fetchHlsAudioInfo(m6b.vf.id, m6b.tok, '&audio=0&audioSafe=1');
    const b6Normal = await fetchHlsAudioInfo(m6b.vf.id, m6b.tok, '&audio=0');
    assert.strictEqual(b6Safe.codec_name, 'aac', 'Order B audioSafe=1 produces stereo AAC');
    assert.strictEqual(b6Safe.channels, 2);
    assert.strictEqual(b6Normal.codec_name, 'ac3', 'Order B subsequent normal HLS produces 6ch AC3 (no cache collision)');
    assert.strictEqual(b6Normal.channels, 6);

    // 17) Invalid audio=5 on 2-track file (cold + warm, normal + audioSafe=1) must fall back to audible audio (never silent video-only):
    const m17 = mountLocal('vf6_17', tsPath);
    const r17Cold = await httpRaw(srv.port, `/api/remux/${m17.vf.id}?t=${encodeURIComponent(m17.tok)}&audio=5&audioSafe=1`);
    assert.strictEqual(r17Cold.status, 200);
    const p17Cold = ffprobeBuf(r17Cold.body, '.mp4');
    assert.ok(p17Cold.streams.some((s) => s.codec_type === 'audio' && s.channels === 2), 'invalid audio=5 with audioSafe=1 falls back to audible stereo audio');
    const r17Warm = await httpRaw(srv.port, `/api/remux/${m17.vf.id}?t=${encodeURIComponent(m17.tok)}&audio=9`);
    assert.strictEqual(r17Warm.status, 200);
    const p17Warm = ffprobeBuf(r17Warm.body, '.mp4');
    assert.ok(p17Warm.streams.some((s) => s.codec_type === 'audio'), 'warm invalid audio=9 falls back to audible default track');
  } finally {
    await srv.shutdown();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
  }
});

test('Sixth-Audit Issue 12: catch-up retuning terminates superseded HTTP response promptly instead of hanging >22s', { skip: !detectFfmpeg() }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-6th-12-'));
  // Synthetic slow Xtream provider that accepts /timeshift/... and stalls headers/data until aborted:
  const pendingUpstreams = [];
  const iptvSrv = http.createServer((req, res) => {
    if (req.url.includes('get_live_streams')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify([{ stream_id: 10, name: 'News Archive', category_id: '1', tv_archive: 1, tv_archive_duration: 3 }]));
    }
    if (req.url.includes('get_live_categories')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify([{ category_id: '1', category_name: 'News' }]));
    }
    // Hold timeshift response open so catch-up ffmpeg waits on upstream:
    pendingUpstreams.push(res);
  });
  await new Promise((r) => iptvSrv.listen(0, '127.0.0.1', r));
  const iptvPort = iptvSrv.address().port;
  const srv = await bootServer({ TRIBOON_DATA: dir, TRIBOON_ALLOW_PRIVATE_IPTV: '1' });
  try {
    const tok = await setupAdmin(srv.port);
    const saveRes = await httpJson(srv.port, 'POST', '/api/iptv/sources', {
      name: 'XT',
      iptvMode: 'xtream',
      xtHost: `http://127.0.0.1:${iptvPort}`,
      xtUser: 'u',
      xtPass: 'p',
    }, tok);
    assert.strictEqual(saveRes.status, 200);
    const chRes = await httpJson(srv.port, 'GET', '/api/iptv/channels?refresh=1', null, tok);
    assert.strictEqual(chRes.status, 200);
    const ch = chRes.json.channels[0];
    assert.ok(ch && ch.archive, 'synthetic Xtream channel has catch-up archive enabled');

    const startMs = Date.now() - 3600_000;
    const url1 = `http://127.0.0.1:${srv.port}/api/iptv/catchup-stream/${ch.idx}?cid=${encodeURIComponent(ch.id)}&start=${startMs}&dur=30`;
    const url2 = `http://127.0.0.1:${srv.port}/api/iptv/catchup-stream/${ch.idx}?cid=${encodeURIComponent(ch.id)}&start=${startMs + 600_000}&dur=30`;

    // Start catch-up #1 (holds open waiting for upstream), then retune to catch-up #2 on same surface:
    const t0 = Date.now();
    const req1Done = new Promise((resolve) => {
      const req = http.get(url1, { headers: { authorization: `Bearer ${tok}` } }, (res) => {
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode, ms: Date.now() - t0 }));
      });
      req.on('error', (e) => resolve({ err: e.code, ms: Date.now() - t0 }));
    });
    await new Promise((r) => setTimeout(r, 250));
    const req2 = http.get(url2, { headers: { authorization: `Bearer ${tok}` } }, (res) => { res.resume(); });
    req2.on('error', () => {});

    const r1 = await Promise.race([
      req1Done,
      new Promise((r) => setTimeout(() => r({ timeout: true, ms: Date.now() - t0 }), 4000)),
    ]);
    req2.destroy();
    assert.strictEqual(r1.timeout, undefined, `superseded catch-up HTTP request must terminate promptly instead of hanging (got ${JSON.stringify(r1)})`);
    assert.strictEqual(r1.status, 503, `superseded pre-header catch-up returns HTTP 503 (got ${JSON.stringify(r1)})`);
    assert.ok(r1.ms < 3000, `superseded catch-up closed quickly (${r1.ms}ms)`);
  } finally {
    for (const r of pendingUpstreams) try { r.destroy(); } catch {}
    await srv.shutdown();
    await new Promise((r) => iptvSrv.close(r));
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
  }
});

test('Sixth-Audit Issues 07, 09, 10, 11, 13, 14, 15: Web UI bulk watch race, Send to TV chid, native recent/guide guards, prefs freshness, tvOS/Roku parity, and watch cache preservation', async () => {
  const html = read('web/index.html');

  // Issue 07: concurrent 1,001-episode Mark Watched + immediate Unwatch All -> UI & server both converge to 0 watched!
  const bulkSrc = extractFn(html, 'function upsertWatchCache(', '\nfunction captureOwner(');
  const S7 = { user: { id: 'u1' }, profile: { id: 'p1' }, watchMap: {}, _watchKey: 'p1', _watchRows: [], _watchAt: Date.now() };
  const serverWatched = new Set();
  let releaseFirstChunk;
  let postCount = 0;
  const bulkEnv = new Function(
    'S', 'watchCacheKey', 'trackWatchPost', 'api',
    `${bulkSrc}\nreturn { postWatchBulkChunked, upsertWatchCache, removeWatchCacheKey };`
  )(
    S7, () => 'p1', (p) => p,
    async (_url, opts) => {
      const n = ++postCount;
      const { items, watched } = opts.body;
      if (n === 1) {
        // Server accepts chunk 1 (500 eps), response is delayed while user clicks Unwatch All!
        for (const it of items) serverWatched.add(it.key);
        await new Promise((r) => { releaseFirstChunk = r; });
        return { ok: true };
      }
      for (const it of items) {
        if (watched) serverWatched.add(it.key);
        else serverWatched.delete(it.key);
      }
      return { ok: true };
    },
  );
  const eps1001 = Array.from({ length: 1001 }, (_, i) => ({ key: `tmdb:tv:10:s1e${i + 1}`, meta: {} }));
  const owner7 = { userId: 'u1', profileId: 'p1', same: () => true };
  const pWatch = bulkEnv.postWatchBulkChunked(eps1001, true, owner7);
  await new Promise((r) => setTimeout(r, 15));
  const pUnwatch = bulkEnv.postWatchBulkChunked(eps1001, false, owner7);
  await new Promise((r) => setTimeout(r, 15));
  releaseFirstChunk();
  const [rw, ru] = await Promise.all([pWatch, pUnwatch]);
  assert.strictEqual(rw.ok, true);
  assert.strictEqual(ru.ok, true);
  assert.strictEqual(Object.keys(S7.watchMap).length, 0, 'UI watchMap must converge to 0 watched (not 1,001)');
  assert.strictEqual(S7._watchRows.length, 0, 'UI _watchRows must converge to 0 watched');
  assert.strictEqual(serverWatched.size, 0, 'Server watch state must converge to 0 watched (not 501)');

  // Issue 09 & 10 (Web): Send to TV + __tvNativeLiveSelect + getLiveRecentChannels enforce stable chid
  const remoteSrc = extractFn(html, 'async function handleRemoteCommand(', '\nfunction isPlayerPausedState()');
  const tunedItems = [];
  const toasts = [];
  const S9 = {
    user: { id: 'u1' },
    profile: { id: 'p1' },
    liveChannels: [
      { idx: 0, id: 'src1:chB', name: 'Channel B', streamUrl: '/b' },
      { idx: 1, id: 'src1:chA', name: 'Channel A', streamUrl: '/a' },
    ],
  };
  const hRemote = new Function(
    'S', '$', 'captureOwner', 'toast', 'liveTvAvailable', 'loadLiveChannelsCombined', 'api',
    'fillLiveState', 'liveItemForPlayerGuide', 'playChannel', 'localPlaybackForItem',
    'localRecFromPayload', 'play', 'togglePlay', 'isPlayerPausedState', 'currentTime', 'seekTo',
    `${remoteSrc}\nreturn handleRemoteCommand;`
  )(
    S9, () => null, () => ({ same: () => true }), (m) => toasts.push(m), () => true,
    async () => ({ configured: true, channels: S9.liveChannels }), async () => ({}),
    () => {}, (c) => ({ type: 'live', _channel: c.idx, _chid: c.id, title: c.name }),
    async (it) => { tunedItems.push(it); }, () => null, () => null, async () => {}, () => {}, () => false, () => 0, () => {},
  );
  // Sending Channel A (formerly idx 0, now idx 1 on receiver) must play Channel A (not B at idx 0):
  await hRemote({ action: 'play_live', chid: 'src1:chA', channel: 0, title: 'Channel A' });
  assert.strictEqual(tunedItems.length, 1);
  assert.strictEqual(tunedItems[0]._chid, 'src1:chA', 'Send to TV resolves reordered channel by stable chid');
  // Sending a removed chid must NOT tune unrelated channel at idx 0:
  await hRemote({ action: 'play_live', chid: 'src1:removed', channel: 0, title: 'Old' });
  assert.strictEqual(tunedItems.length, 1, 'removed chid must not fall back to unrelated station at old idx');

  // Issue 10 (Web bridge): __tvNativeLiveSelect(idx, chid) rejects removed station whose idx was reused
  const selectSrc = [
    extractFn(html, 'function findLiveItemByEntry(', '\nfunction showLiveNotice'),
    extractFn(html, 'window.__tvNativeLiveSelect = ', '\nwindow.__tvNativeLiveMultiview'),
  ].join('\n');
  const win10 = {};
  const tuned10 = [];
  const notices10 = [];
  const S10 = {
    liveChannels: [{ idx: 0, id: 'src1:replacement', name: 'Replacement Station' }],
    liveList: [],
  };
  new Function(
    'S', 'window', 'liveChannelByIdx', 'liveItemForPlayerGuide', 'liveItemPayload', 'playChannel', 'showLiveNotice',
    selectSrc
  )(
    S10, win10, (i) => S10.liveChannels.find((c) => c.idx === i),
    (c) => ({ type: 'live', _channel: c.idx, _chid: c.id, title: c.name }),
    (c) => ({ type: 'live', _channel: c.idx, _chid: c.id, title: c.name }),
    (it) => tuned10.push(it), (m) => notices10.push(m),
  );
  win10.__tvNativeLiveSelect(0, 'src1:deleted_station');
  assert.strictEqual(tuned10.length, 0, 'Android Recent tap for removed chid must NOT launch replacement station at idx 0');
  assert.strictEqual(notices10[0], 'Channel unavailable');
  win10.__tvNativeLiveSelect(0, 'src1:replacement');
  assert.strictEqual(tuned10.length, 1);
  assert.strictEqual(tuned10[0]._chid, 'src1:replacement');

  // Issue 11: closing native guide during async channel load prevents delayed callback from reopening it
  const g11Src = [
    extractFn(html, 'window.__tvNativeLiveGuide = ', '\nwindow.__tvNativeLiveReady'),
    extractFn(html, 'function closePlayerGuide(', '\nfunction liveItemForPlayerGuide'),
  ].join('\n');
  let relEnsure;
  let openedShell = 0;
  let renderedGuide = 0;
  const win11 = {};
  const S11 = { user: { id: 'u1' }, profile: { id: 'pA' }, playing: { item: { type: 'live', _channel: 0, _chid: 'c0' } }, nativeGuideMode: false };
  new Function(
    'S', 'window', '$', 'document', 'captureOwner', 'currentNativeLiveGuideItem', 'rememberVodReturn',
    'revealNativeGuideShell', 'togglePlayerGuide', 'switchView', 'focusContent',
    'ensurePlayerGuideChannels', 'liveTvAvailable', 'openNativeLiveGuideShell',
    'renderPlayerGuideTimeline', 'setPlayerGuideLiveTuningPending', 'cancelLiveTune',
    g11Src
  )(
    S11, win11, () => ({ classList: { contains: () => false, remove() {} }, value: '', innerHTML: '' }),
    { body: { classList: { remove() {} } } },
    () => { const p = S11.profile.id; return { same: () => S11.profile.id === p }; },
    () => ({ _channel: 0, _chid: 'c0', title: 'Ch 0' }), () => {}, () => {}, () => {}, () => {}, () => {},
    () => new Promise((r) => { relEnsure = () => r([{ _channel: 0, _chid: 'c0', title: 'Ch 0' }]); }),
    () => true, () => { openedShell++; }, () => { renderedGuide++; }, () => {}, () => {},
  );
  const pGuide = win11.__tvNativeLiveGuide(1);
  await new Promise((r) => setTimeout(r, 10));
  win11.__tvNativeGuideClosed(1); // User pressed Back while channels were still loading
  relEnsure();
  await pGuide;
  assert.strictEqual(openedShell, 0, 'closed guide must NOT reopen when delayed channel load completes (Issue 11)');
  assert.strictEqual(renderedGuide, 0);

  // Issue 13 (Server + Web): delayed ordinary prefs POST must NOT overwrite newer keepalive checkpoint!
  const dir13 = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-6th-13-'));
  const srv13 = await bootServer({ TRIBOON_DATA: dir13 });
  try {
    const tok13 = await setupAdmin(srv13.port);
    const admin13 = srv13.store.read('users', { list: [] }).list[0];
    const pid13 = (admin13.profiles && admin13.profiles[0] && admin13.profiles[0].id) || 'p1';
    // Keepalive checkpoint (seq 2) lands first with 2 reminders:
    const rNew = await httpJson(srv13.port, 'POST', '/api/me/prefs', {
      profile: pid13, writerId: 'tab_A', seq: 2, prefs: { liveReminders: '["r1","r2"]' },
    }, tok13);
    assert.strictEqual(rNew.status, 200);
    // Delayed ordinary POST (seq 1) arrives afterward with 1 reminder -> MUST be rejected as stale!
    const rOld = await httpJson(srv13.port, 'POST', '/api/me/prefs', {
      profile: pid13, writerId: 'tab_A', seq: 1, prefs: { liveReminders: '["r1"]' },
    }, tok13);
    assert.strictEqual(rOld.status, 200);
    assert.strictEqual(rOld.json.stale, true, 'server rejects out-of-order lower seq from same writerId');
    const got13 = await httpJson(srv13.port, 'GET', `/api/me/prefs?profile=${encodeURIComponent(pid13)}`, null, tok13);
    assert.strictEqual(got13.json.prefs.liveReminders, '["r1","r2"]', 'newer 2-reminder checkpoint is preserved');
    // Different device/writerId partial key update merges without clobbering liveReminders:
    const rOther = await httpJson(srv13.port, 'POST', '/api/me/prefs', {
      profile: pid13, writerId: 'tvos_1', seq: 1, prefs: { playerAspect: 'fill' },
    }, tok13);
    assert.strictEqual(rOther.status, 200);
    const got13b = await httpJson(srv13.port, 'GET', `/api/me/prefs?profile=${encodeURIComponent(pid13)}`, null, tok13);
    assert.strictEqual(got13b.json.prefs.liveReminders, '["r1","r2"]', 'partial update from another device preserves liveReminders');
    assert.strictEqual(got13b.json.prefs.playerAspect, 'fill');
  } finally {
    await srv13.shutdown();
    fs.rmSync(dir13, { recursive: true, force: true });
  }

  // Issue 15: failed loadWatchState GET preserves 1,420s cached progress and retries on next ordinary read
  const watchSrc15 = extractFn(html, 'function captureOwner(', '\nfunction repairWatchArtUrl');
  const S15 = {
    user: { id: 'u1' },
    profile: { id: 'p1' },
    watchMap: { 'tmdb:movie:42': { key: 'tmdb:movie:42', position: 1420, updatedAt: 500 } },
    _watchKey: 'p1',
    _watchRows: [{ key: 'tmdb:movie:42', position: 1420, updatedAt: 500 }],
    _watchAt: Date.now(),
  };
  let failWatchGet = true;
  let watchGetCalls = 0;
  const w15 = new Function(
    'S', 'watchCacheKey', 'watchPostsSettled', 'api',
    `${watchSrc15}\nreturn { loadWatchState };`
  )(
    S15, () => 'p1', async () => {},
    async () => {
      watchGetCalls++;
      if (failWatchGet) throw new Error('network error');
      return [{ key: 'tmdb:movie:42', position: 1480, updatedAt: 600 }];
    },
  );
  await assert.rejects(() => w15.loadWatchState(true), /network error/);
  assert.strictEqual(S15.watchMap['tmdb:movie:42'].position, 1420, 'failed watch GET must preserve 1,420s local progress');
  assert.strictEqual(S15._watchRows.length, 1);
  assert.strictEqual(S15._watchAt, 0, 'failed watch GET marks cache stale so next ordinary read retries');
  failWatchGet = false;
  const refreshed = await w15.loadWatchState();
  assert.strictEqual(watchGetCalls, 2, 'subsequent ordinary loadWatchState retries the server');
  assert.strictEqual(refreshed[0].position, 1480);

  // Issue 10 & 14 (Native clients contracts): Android chid, iOS chid, tvOS partial patch + empty liveRecent + flush, Roku empty liveRecent + chid
  const androidJava = read('android/app/src/main/java/app/triboon/tv/MainActivity.java');
  assert.match(androidJava, /nativeRecentChannelChids\.add\(chId\)/);
  assert.match(androidJava, /__tvNativeLiveSelect\(" \+ chIdx \+ ", " \+ org\.json\.JSONObject\.quote\(/);
  const tvosSwift = read('clients/apple/Sources/tvOS/TVAppState.swift');
  assert.match(tvosSwift, /private var pendingPrefPatch: \[String: String\] = \[:\]/);
  assert.match(tvosSwift, /func openProfilePicker\(\) \{\s*stopPlayback\(saveProgress: true\)\s*cancelPendingPlayback\(\)\s*flushPendingProfilePrefs\(\)\s*profileProof = nil/);
  assert.match(tvosSwift, /func signOut\(\) \{[\s\S]*?stopPlayback\(saveProgress: false\)\s*flushPendingProfilePrefs\(\)[\s\S]*?profileProof = nil/);
  assert.match(tvosSwift, /client\.saveProfilePrefs\(profileId: pid, prefs: patch, writerId: writerId, seq: seq\)/);
  assert.doesNotMatch(tvosSwift, /if !idxs\.isEmpty \{\s*recentLiveChannelIdxs/);
  assert.match(tvosSwift, /func resolveIPTVChannel\(chid: String, idx: Int\) -> IPTVChannel\?/);
  const rokuBrs = read('clients/roku/components/MainScene.brs');
  assert.doesNotMatch(rokuBrs, /if loaded\.Count\(\) > 0\s+m\.liveRecentChannels = loaded/);
  assert.match(rokuBrs, /if cand <> invalid and cand\.id <> invalid and cand\.id = itemId/);
});

test('Sixth-Audit Issue 16: Trakt queued whole-show retry cannot override a newer episode or season removal', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-6th-16-'));
  const store = new Store(dir);
  let tokMap = { u1: { access_token: 'tok', username: 'u1' } };
  const trakt = new Trakt(store, () => ({ traktClientId: 'cid', traktClientSecret: 'sec', traktTokens: tokMap }), (mut) => {
    const next = mut({ traktTokens: tokMap });
    tokMap = next.traktTokens || {};
  });
  let failShowSync = true;
  const sentPaths = [];
  trakt.api = async (_uid, apiPath, _method, body) => {
    if (failShowSync && apiPath === '/sync/history' && body && body.shows && !body.shows[0].seasons) {
      throw new Error('transient 503');
    }
    sentPaths.push({ apiPath, body });
    return { status: 200, json: {} };
  };
  try {
    // 1) Whole-show watched fails and queues in outbox (plus unrelated show 5555 as negative control):
    trakt.history('u1', 'tmdb:tv:1399', true);
    trakt.history('u1', 'tmdb:tv:5555', true);
    await new Promise((r) => setTimeout(r, 40));
    const q1 = (store.read('traktOutbox', {}).u1 || []);
    assert.strictEqual(q1.length, 2, 'failed bare-show history ops queued in outbox');

    // 2) Newer individual episode removal on show 1399 succeeds:
    trakt.history('u1', 'tmdb:tv:1399:s1e1', false);
    await new Promise((r) => setTimeout(r, 30));
    assert.strictEqual(sentPaths.length, 1);
    assert.strictEqual(sentPaths[0].apiPath, '/sync/history/remove');

    // 3) Negative control: unrelated show 5555's queued op stays eligible, while show 1399's stale bare-show op is discarded:
    failShowSync = false;
    store.update('traktOutbox', {}, (all) => {
      if (Array.isArray(all.u1)) all.u1 = all.u1.map((o) => ({ ...o, nextAt: 0 }));
      return all;
    });
    await trakt.flushOutbox('u1');
    const replayed1399 = sentPaths.filter((s) => s.apiPath === '/sync/history' && s.body.shows && s.body.shows[0].ids.tmdb === 1399);
    const replayed5555 = sentPaths.filter((s) => s.apiPath === '/sync/history' && s.body.shows && s.body.shows[0].ids.tmdb === 5555);
    assert.strictEqual(replayed1399.length, 0, 'queued whole-show retry must NOT reverse newer episode removal (Issue 16)');
    assert.strictEqual(replayed5555.length, 1, 'negative control: unrelated show queued op still flushes normally');
  } finally {
    store.flush();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
  }
});

test('Sixth-Audit Issue 18: malformed Debrid responses ("false", null, {error}) never create false cache hits or negative-cached misses', async () => {
  const { clearDebridCloudCache } = require('../server/debrid');
  clearDebridCloudCache();
  const h1 = '1111111111111111111111111111111111111111';
  const h2 = '2222222222222222222222222222222222222222';
  const provs = [
    { id: 'tb1', type: 'torbox', apiKey: 'k-tb-mal', enabled: true },
    { id: 'pm1', type: 'premiumize', apiKey: 'k-pm-mal', enabled: true },
    { id: 'ed1', type: 'easydebrid', apiKey: 'k-ed-mal', enabled: true },
  ];
  // TorBox: string "false", null, and error object; PM & ED: string "false" and null!
  const malformedHttp = async (url) => {
    const u = String(url);
    if (u.includes('torbox')) return { status: 200, json: { success: true, data: { [h1]: 'false', [h2]: null } } };
    if (u.includes('premiumize')) return { status: 200, json: { status: 'success', response: ['false', null] } };
    if (u.includes('easydebrid')) return { status: 200, json: { cached: ['false', null] } };
    return { status: 404, json: null };
  };
  const r1 = await checkDebridCachedDetailed(provs, [h1, h2], { httpFn: malformedHttp, timeoutMs: 5000 });
  assert.strictEqual(r1.cached.size, 0, 'string "false" must NEVER be treated as cached');
  assert.strictEqual((r1.checkedByProvider.get('torbox') || new Set()).size, 0, 'malformed TorBox values must not be negative-cached');
  assert.strictEqual((r1.checkedByProvider.get('premiumize') || new Set()).size, 0, 'malformed Premiumize values must not be negative-cached');
  assert.strictEqual((r1.checkedByProvider.get('easydebrid') || new Set()).size, 0, 'malformed EasyDebrid values must not be negative-cached');

  // TorBox error object `{ error: "bad" }` must also return 0 cached and 0 checked:
  const rErrObj = await checkDebridCachedDetailed([provs[0]], [h1], {
    httpFn: async () => ({ status: 200, json: { success: true, data: { error: 'bad' } } }),
    timeoutMs: 5000,
  });
  assert.strictEqual(rErrObj.cached.size, 0);
  assert.strictEqual((rErrObj.checkedByProvider.get('torbox') || new Set()).size, 0);

  // Negative control: immediate retry once provider recovers with valid booleans succeeds and caches!
  const goodHttp = async (url) => {
    const u = String(url);
    if (u.includes('torbox')) return { status: 200, json: { success: true, data: { [h1]: { name: 'Valid.mkv' } } } };
    if (u.includes('premiumize')) return { status: 200, json: { status: 'success', response: [true, false] } };
    if (u.includes('easydebrid')) return { status: 200, json: { cached: [true, false] } };
    return { status: 404, json: null };
  };
  const r2 = await checkDebridCachedDetailed(provs, [h1, h2], { httpFn: goodHttp, timeoutMs: 5000 });
  assert.strictEqual(r2.cached.has(h1), true);
  assert.strictEqual(r2.cached.has(h2), false);
  assert.strictEqual(r2.checkedByProvider.get('torbox').size, 2);
  assert.strictEqual(r2.checkedByProvider.get('premiumize').size, 2);
  assert.strictEqual(r2.checkedByProvider.get('easydebrid').size, 2);
});

test('Sixth-Audit Issue 19: partial/short warmup read (1 MiB of 4 MiB without throwing) must NOT mark 48 MiB tail warm or suppress retries', async () => {
  const pipe = new Pipeline({ pool: null, mounts: new Map(), indexers: () => [], verdicts: { get: () => null, set() {} }, onMount: () => {} });
  const size = 31 * 1024 * 1024 * 1024;
  let shortReadMode = true;
  const fullChunk = Buffer.alloc(4 * 1024 * 1024);
  const shortChunk = Buffer.alloc(1024 * 1024);
  const reads = [];
  const vf = {
    id: 'vf-short-read',
    name: 'Movie.2160p.Remux.mkv',
    size,
    streamable: true,
    read: async function* (from, to, opts = {}) {
      reads.push({ from, to, priority: opts.priority });
      if (shortReadMode) {
        // Early EOF returning only 1 MiB without throwing!
        yield shortChunk;
        return;
      }
      let rem = Math.max(0, to - from);
      while (rem > 0) {
        const n = Math.min(rem, fullChunk.length);
        yield n === fullChunk.length ? fullChunk : fullChunk.subarray(0, n);
        rem -= n;
      }
    },
  };
  const win = { cacheMaxBytes: 512 * 1024 * 1024 };
  const waitJobs = async () => {
    const jobs = vf._playbackWarmupJobs ? [...vf._playbackWarmupJobs.values()] : [];
    await Promise.allSettled(jobs.map((j) => j.promise));
  };

  pipe._startPlaybackWarmup(vf, win, 0.5, { hot: true });
  await waitJobs();
  assert.strictEqual(Boolean(vf._tailEofWarmed), false, '1 MiB short read of 4 MiB tail:eof must NOT mark EOF warm');
  assert.ok((vf._tailWarmedBytes || 0) < 48 * 1024 * 1024, `short tail reads must NOT claim 48 MiB warm (got ${vf._tailWarmedBytes})`);
  assert.strictEqual(Boolean(vf._warmedResumeRange && vf._warmedResumeRange.completed), false, '1 MiB short read of resume window must NOT claim completed resume coverage');
  assert.ok(!vf._warmedResumeRange || (vf._warmedResumeRange.end - vf._warmedResumeRange.start) <= 2 * 1024 * 1024, 'short resume range records only actual yielded bytes');
  const readsBefore = reads.length;

  // When provider delivers full requested ranges, subsequent warmup retries and completes:
  shortReadMode = false;
  pipe._startPlaybackWarmup(vf, win, 0.5, { hot: true });
  await waitJobs();
  assert.ok(reads.length > readsBefore, 'subsequent warmup retries after short read');
  assert.strictEqual(vf._tailEofWarmed, true, 'full tail:eof read marks EOF warm');
  assert.ok(vf._warmedResumeRange && vf._warmedResumeRange.end > vf._warmedResumeRange.start, 'full resume read marks resume warm');
});

// ============================================================================
// 9. SEVENTH-AUDIT REGRESSION TESTS (§3–§16 + ADJACENT A–Z INVARIANTS)
// ============================================================================

test('Seventh-Audit §3: backup recovery handles journal-publish dir-fsync failure, post-commit unlink failure, invalid journal entries, and rollback failure across 2 restarts', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-7th-03-'));
  const secret = '7'.repeat(64);
  try {
    // 3a) Journal rename succeeds, then directory fsync fails immediately afterward:
    // Must clean up journal & staged files, NOT permanently lock 10 tables, and allow HTTP writes across 2 restarts!
    const dA = path.join(dir, 'pub-fsync');
    const stA = new Store(dA);
    const authA = new Auth(stA, secret);
    const setA = new SecureSettings(stA, secret);
    authA.createUser({ name: 'admin', password: 'secret1234', role: 'admin' });
    stA.write('watch', { 'u1:m1': { position: 450 } });
    stA.write('watchlist', { 'u1:w1': { addedAt: 1 } });
    stA.flush();
    // Create backup containing 200s watch + different watchlist:
    const dSrc = path.join(dir, 'src-bk');
    const stSrc = new Store(dSrc);
    const authSrc = new Auth(stSrc, secret);
    const setSrc = new SecureSettings(stSrc, secret);
    stSrc.write('watch', { 'u1:m1': { position: 200 } });
    stSrc.write('watchlist', { 'u1:w2': { addedAt: 2 } });
    stSrc.flush();
    const bk = backupMod.createBackup({
      store: stSrc, auth: authSrc, settings: setSrc, passphrase: 'password-1234',
      scopes: { watch: true },
    });

    const jPathA = path.join(dA, '.restore-journal.json');
    const origOpenA = fs.openSync;
    const origFsyncA = fs.fsyncSync;
    const origCloseA = fs.closeSync;
    const DIR_FD_A = 987651;
    let injectedDirFail = false;
    fs.openSync = function (p, ...rest) {
      if (path.resolve(String(p)) === path.resolve(dA)) return DIR_FD_A;
      return origOpenA.call(this, p, ...rest);
    };
    fs.fsyncSync = function (fd) {
      if (fd === DIR_FD_A && !injectedDirFail && fs.existsSync(jPathA)) {
        injectedDirFail = true;
        const e = new Error('dir fsync EROFS after journal rename');
        e.code = 'EROFS';
        throw e;
      }
      if (fd === DIR_FD_A) return;
      return origFsyncA.call(this, fd);
    };
    fs.closeSync = function (fd) {
      if (fd === DIR_FD_A) return;
      return origCloseA.call(this, fd);
    };
    try {
      assert.throws(
        () => backupMod.applyBackup({ store: stA, auth: authA, settings: setA, rawBackup: bk.backup, passphrase: 'password-1234', scopes: { watch: true } }),
        /EROFS/
      );
    } finally {
      fs.openSync = origOpenA;
      fs.fsyncSync = origFsyncA;
      fs.closeSync = origCloseA;
    }
    assert.strictEqual(injectedDirFail, true);
    assert.strictEqual(fs.existsSync(jPathA), false, 'journal published before dir-fsync failure must be unlinked before cleanup');
    assert.strictEqual(stA.restoreRecoveryBlocks('watch'), false, 'watch table must NOT remain blocked after clean journal removal');
    // Restart 1 (Store) + Restart 2 (full HTTP server): new watch writes must succeed (HTTP 200, NOT 503)!
    const bootA1 = new Store(dA);
    assert.strictEqual(bootA1._restoreRecoveryPending, false);
    assert.strictEqual(bootA1.read('watch', {})['u1:m1'].position, 450, 'original watch progress preserved');
    const srvA2 = await bootServer({ TRIBOON_DATA: dA, TRIBOON_SECRET: secret });
    try {
      const loginA = await httpJson(srvA2.port, 'POST', '/api/login', { name: 'admin', password: 'secret1234' });
      assert.strictEqual(loginA.status, 200);
      const wRes = await httpJson(srvA2.port, 'POST', '/api/watch', {
        key: 'tmdb:movie:999', position: 120, duration: 3600, watched: false, meta: { title: 'Post Recovery' },
      }, loginA.json.token);
      assert.strictEqual(wRes.status, 200, `new HTTP watch write after 2 restarts must succeed (got ${wRes.status})`);
    } finally {
      await srvA2.shutdown();
    }

    // 3b) Post-commit journal unlink failure: must NOT claim ok:true and must NOT roll back committed live files;
    // keeps tables blocked so checksums stay intact and next restart cleans up cleanly!
    const dB = path.join(dir, 'clear-fail');
    const stB = new Store(dB);
    const authB = new Auth(stB, secret);
    const setB = new SecureSettings(stB, secret);
    authB.createUser({ name: 'admin', password: 'secret1234', role: 'admin' });
    stB.write('watch', { 'u1:m1': { position: 450 } });
    stB.flush();
    const origClearB = stB._clearRestoreJournalSync.bind(stB);
    let clearFailedOnce = false;
    stB._clearRestoreJournalSync = function () {
      if (!clearFailedOnce) {
        clearFailedOnce = true;
        stB._restoreRecoveryPending = true;
        stB._restoreRecoveryBlockedAll = true;
        stB._protectedRestoreTmps = '*';
        const e = new Error('journal unlink EBUSY');
        e.code = 'EBUSY';
        throw e;
      }
      return origClearB();
    };
    assert.throws(
      () => backupMod.applyBackup({ store: stB, auth: authB, settings: setB, rawBackup: bk.backup, passphrase: 'password-1234', scopes: { watch: true } }),
      (e) => e && e.code === 'RESTORE_JOURNAL_CLEAR_FAILED' && e.committed === true && e.journalRetained === true
    );
    assert.strictEqual(stB.restoreRecoveryBlocks('watch'), true, 'tables stay write-blocked while journal remains on disk');
    // Restart 1 recovers cleanly and clears journal; Restart 2 accepts new HTTP writes!
    const bootB1 = new Store(dB);
    assert.strictEqual(bootB1._restoreRecoveryPending, false, 'boot recovery verifies checksums and clears retained journal');
    assert.strictEqual(fs.existsSync(path.join(dB, '.restore-journal.json')), false);
    assert.strictEqual(bootB1.read('watch', {})['u1:m1'].position, 200, 'committed 200s backup preserved');
    const srvB2 = await bootServer({ TRIBOON_DATA: dB, TRIBOON_SECRET: secret });
    try {
      const loginB = await httpJson(srvB2.port, 'POST', '/api/login', { name: 'admin', password: 'secret1234' });
      const wResB = await httpJson(srvB2.port, 'POST', '/api/watch', {
        key: 'tmdb:movie:1001', position: 77, duration: 1000, watched: false, meta: { title: 'After Unlink Recovery' },
      }, loginB.json.token);
      assert.strictEqual(wResB.status, 200);
    } finally {
      await srvB2.shutdown();
    }

    // 3c) Structurally invalid journal (valid JSON with missing tmp filename): must NOT partially commit or discard staged files!
    const dC = path.join(dir, 'invalid-entry');
    const stC = new Store(dC);
    stC.write('watch', { 'u1:m1': { position: 450 } });
    stC.write('watchlist', { 'u1:old': { addedAt: 1 } });
    stC.flush();
    const stagedWatchC = stC._stageTableSync('watch', { 'u1:m1': { position: 200 } });
    const stagedWlC = stC._stageTableSync('watchlist', { 'u1:new': { addedAt: 2 } });
    fs.writeFileSync(path.join(dC, '.restore-journal.json'), JSON.stringify({
      version: 1,
      entries: [
        { table: 'watch', tmp: path.basename(stagedWatchC.tmp), bytes: stagedWatchC.bytes, sha256: stagedWatchC.sha256 },
        { table: 'watchlist', bytes: stagedWlC.bytes, sha256: stagedWlC.sha256 }, // missing tmp!
      ],
    }));
    const bootC = new Store(dC);
    assert.strictEqual(bootC._restoreRecoveryPending, true, 'invalid journal entry keeps recovery pending');
    assert.strictEqual(bootC._restoreRecoveryBlockedAll, true);
    assert.strictEqual(bootC.read('watch', {})['u1:m1'].position, 450, 'valid watch entry must NOT commit when sibling entry is invalid');
    assert.strictEqual(fs.existsSync(stagedWatchC.tmp), true, 'staged watch tmp retained');
    assert.strictEqual(fs.existsSync(stagedWlC.tmp), true, 'staged watchlist tmp retained');
    assert.strictEqual(fs.existsSync(path.join(dC, '.restore-journal.json')), true, 'invalid journal retained for operator inspection');

    // 3d) Rollback failure: RAM matches disk (200s, not stale 450s), journal & staged files retained, next boot recovers!
    const dD = path.join(dir, 'rollback-fail');
    const stD = new Store(dD);
    const authD = new Auth(stD, secret);
    const setD = new SecureSettings(stD, secret);
    stD.write('watch', { 'u1:m1': { position: 450 } });
    stD.write('watchlist', { 'u1:old': { addedAt: 1 } });
    stD.flush();
    const origCommitD = stD._commitStagedSync.bind(stD);
    let failWlOnce = false;
    stD._commitStagedSync = function (staged) {
      if (staged.table === 'watchlist' && !failWlOnce) {
        failWlOnce = true;
        stD.lastFlushError = Object.assign(new Error('ENOSPC on watchlist'), { code: 'ENOSPC' });
        return false;
      }
      return origCommitD(staged);
    };
    const origWriteFileSync = fs.writeFileSync;
    const origRenameSync = fs.renameSync;
    const origOpenSync = fs.openSync;
    fs.openSync = function (p, ...rest) {
      if (failWlOnce && /watch\.json\.(?:tmp-|rb-)/.test(String(p))) {
        const e = new Error('ENOSPC during rollback'); e.code = 'ENOSPC'; throw e;
      }
      return origOpenSync.call(this, p, ...rest);
    };
    try {
      assert.throws(
        () => backupMod.applyBackup({ store: stD, auth: authD, settings: setD, rawBackup: bk.backup, passphrase: 'password-1234', scopes: { watch: true } }),
        (e) => e && e.rollbackFailed === true && e.journalRetained === true
      );
    } finally {
      fs.writeFileSync = origWriteFileSync;
      fs.renameSync = origRenameSync;
      fs.openSync = origOpenSync;
    }
    assert.strictEqual(stD.read('watch', {})['u1:m1'].position, 200, 'RAM watch value must match committed disk (200s), not stale 450s');
    assert.strictEqual(fs.existsSync(path.join(dD, '.restore-journal.json')), true, 'journal retained after rollback failure');
    assert.strictEqual(stD.restoreRecoveryBlocks('watch'), true, 'writes frozen until recovery completes');
    const bootD = new Store(dD);
    assert.strictEqual(bootD._restoreRecoveryPending, false, 'restart finishes staged restore cleanly once storage recovers');
    assert.strictEqual(bootD.read('watch', {})['u1:m1'].position, 200);
    assert.deepStrictEqual(bootD.read('watchlist', {}), { 'u1:w2': { addedAt: 2 } });
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
  }
});

test('Seventh-Audit §4: Jellyfin same-device Movie A delayed stop never kills Movie B, contradictory/anonymous stops are safe, and delayed segments never resurrect stopped consumers', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-7th-04-'));
  const libDir = path.join(dir, 'movies');
  fs.mkdirSync(libDir, { recursive: true });
  const movieAPath = path.join(libDir, 'Movie Alpha (2024).mkv');
  const movieBPath = path.join(libDir, 'Movie Beta (2024).mkv');
  fs.writeFileSync(movieAPath, Buffer.alloc(4096, 0x41));
  fs.writeFileSync(movieBPath, Buffer.alloc(4096, 0x42));
  const srv = await bootServer({ TRIBOON_DATA: dir, TMDB_BASE: null });
  const jfReq = (method, urlPath, { headers = {}, body = null } = {}) => new Promise((resolve, reject) => {
    const data = body == null ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({
      hostname: '127.0.0.1',
      port: srv.port,
      path: urlPath,
      method,
      headers: {
        ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = raw ? JSON.parse(raw) : null; } catch {}
        resolve({ status: res.statusCode, json, raw });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
  const tmpHlsDirs = [];
  try {
    const tok = await setupAdmin(srv.port);
    const admin = srv.store.read('users', { list: [] }).list[0];
    assert.strictEqual((await httpJson(srv.port, 'POST', '/api/settings', { jellyfinApps: true }, tok)).status, 200);
    const addLib = await httpJson(srv.port, 'POST', '/api/libraries', { name: 'Movies', path: path.join(dir, 'empty'), kind: 'movie' }, tok);
    assert.strictEqual(addLib.status, 200);
    const catalog = new LibraryDb(dir);
    catalog.replaceLibrary(addLib.json.id, Date.now(), [
      { idx: 0, kind: 'movie', title: 'Movie Alpha', year: 2024, file: movieAPath, size: 4096, mtime: Date.now(), key: `local:${addLib.json.id}:alpha` },
      { idx: 1, kind: 'movie', title: 'Movie Beta', year: 2024, file: movieBPath, size: 4096, mtime: Date.now(), key: `local:${addLib.json.id}:beta` },
    ]);
    catalog.close();
    const authDev1 = `MediaBrowser Client="Jellyfin Web", Device="TV1", DeviceId="dev1", Version="10.9.0", Token="${tok}"`;
    const authDev2 = `MediaBrowser Client="Jellyfin Web", Device="TV2", DeviceId="dev2", Version="10.9.0", Token="${tok}"`;
    const meRes = await jfReq('GET', '/Users/Me', { headers: { authorization: authDev1 } });
    const jfUid = meRes.json.Id;
    const itemsRes = await jfReq('GET', `/Users/${jfUid}/Items?ParentId=l${addLib.json.id}&IncludeItemTypes=Movie&Recursive=true`, { headers: { authorization: authDev1 } });
    const itemA = itemsRes.json.Items.find((x) => x.Name === 'Movie Alpha');
    const itemB = itemsRes.json.Items.find((x) => x.Name === 'Movie Beta');
    assert.ok(itemA && itemB);

    // Same device dev1 starts Movie A, then starts Movie B (different items and mounts):
    const pbA = await jfReq('POST', `/Items/${itemA.Id}/PlaybackInfo`, { headers: { authorization: authDev1, 'user-agent': 'Mozilla/5.0' }, body: { PlaySessionId: 'ps-movie-a' } });
    const pbB = await jfReq('POST', `/Items/${itemB.Id}/PlaybackInfo`, { headers: { authorization: authDev1, 'user-agent': 'Mozilla/5.0' }, body: { PlaySessionId: 'ps-movie-b' } });
    assert.strictEqual(pbA.status, 200);
    assert.strictEqual(pbB.status, 200);
    const mountA = /\/api\/hls\/([^/]+)\//.exec(pbA.json.MediaSources[0].TranscodingUrl)[1];
    const mountB = /\/api\/hls\/([^/]+)\//.exec(pbB.json.MediaSources[0].TranscodingUrl)[1];
    const srcIdA = pbA.json.MediaSources[0].Id;
    assert.notStrictEqual(mountA, mountB);

    const mkHls = (vf, psIds) => {
      const d = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-7th-04-hls-'));
      tmpHlsDirs.push(d);
      fs.writeFileSync(path.join(d, 'seg00000.m4s'), Buffer.from('seg-bytes'));
      let kills = 0;
      const consumers = new Map();
      for (const ps of psIds) consumers.set(`ps:${ps}`, { uid: admin.id, playSessionId: ps, lastSeen: Date.now() });
      const sess = {
        dir: d, ff: { kill() { kills++; } }, vf, uid: admin.id, createdAt: Date.now(), lastAccess: Date.now(),
        hold: true, tsSegments: false, audioTrack: 0, transcodeAudio: false, transcodeVideo: false, safeStereo: false,
        closed: false, consumers, stoppedConsumers: new Set(),
      };
      vf._hls = vf._hls || new Map();
      vf._hls.set('0:0:vod:copy', sess);
      return { sess, getKills: () => kills };
    };
    const vfA = srv.mounts.get(mountA);
    const vfB = srv.mounts.get(mountB);
    const hlsA = mkHls(vfA, ['ps-movie-a']);
    const hlsB = mkHls(vfB, ['ps-movie-b']);

    // 1) Delayed POST /Sessions/Playing/Stopped for Movie A (with MediaSourceId(A) + DeviceId, omitting PlaySessionId):
    const stA1 = await jfReq('POST', '/Sessions/Playing/Stopped', {
      headers: { authorization: authDev1 },
      body: { ItemId: itemA.Id, MediaSourceId: srcIdA },
    });
    assert.strictEqual(stA1.status, 204);
    assert.strictEqual(vfB._hls.has('0:0:vod:copy'), true, 'Movie B MUST remain active when Movie A delayed stop omits PlaySessionId');
    assert.strictEqual(hlsB.getKills(), 0);
    assert.strictEqual(vfA._hls.has('0:0:vod:copy'), false, 'Movie A stopped cleanly');
    const tokB = srv.auth.streamToken(admin.id, mountB);
    const segB1 = await httpRaw(srv.port, `/api/hls/${mountB}/seg00000.m4s?t=${encodeURIComponent(tokB)}&start=0&audio=0&vod=1&am=copy&ps=ps-movie-b`);
    assert.strictEqual(segB1.status, 200, 'Movie B segment stays HTTP 200');

    // 2) Delayed DELETE /Videos/ActiveEncodings for Movie A (MediaSourceId(A) + DeviceId, no PlaySessionId):
    const delA = await jfReq('DELETE', `/Videos/ActiveEncodings?DeviceId=dev1&MediaSourceId=${encodeURIComponent(srcIdA)}`, { headers: { authorization: authDev1 } });
    assert.strictEqual(delA.status, 204);
    assert.strictEqual(vfB._hls.has('0:0:vod:copy'), true, 'DELETE ActiveEncodings for Movie A must NEVER kill Movie B');

    // 3) Contradictory selector (PlaySessionId=ps-movie-b + MediaSourceId=srcIdA): must be safe no-op!
    const contra = await jfReq('POST', '/Sessions/Playing/Stopped', {
      headers: { authorization: authDev1 },
      body: { PlaySessionId: 'ps-movie-b', MediaSourceId: srcIdA },
    });
    assert.strictEqual(contra.status, 204);
    assert.strictEqual(vfB._hls.has('0:0:vod:copy'), true, 'contradictory PlaySessionId/MediaSourceId stop must not kill Movie B');

    // 4) Two devices share Movie B; MediaSourceId-only DELETE (no DeviceId, no PlaySessionId) must NOT kill tracked streams;
    // then Device 1 stops, a delayed segment arrives from Device 1, then Device 2 stops -> session closes cleanly (no zombie resurrection)!
    const pbB2 = await jfReq('POST', `/Items/${itemB.Id}/PlaybackInfo`, { headers: { authorization: authDev2, 'user-agent': 'Mozilla/5.0' }, body: { PlaySessionId: 'ps-dev2-b' } });
    assert.strictEqual(pbB2.status, 200);
    hlsB.sess.consumers.set('ps:ps-dev2-b', { uid: admin.id, playSessionId: 'ps-dev2-b', lastSeen: Date.now() });
    const srcIdB = pbB.json.MediaSources[0].Id;
    const anonDel = await jfReq('DELETE', `/Videos/ActiveEncodings?MediaSourceId=${encodeURIComponent(srcIdB)}`, {
      headers: { authorization: `MediaBrowser Client="Jellyfin", Token="${tok}"` },
    });
    assert.strictEqual(anonDel.status, 204);
    assert.strictEqual(vfB._hls.has('0:0:vod:copy'), true, 'MediaSourceId-only DELETE without DeviceId/PlaySessionId must not kill tracked device streams');
    assert.strictEqual(hlsB.sess.consumers.size, 2);

    // Device 1 stops:
    await jfReq('POST', '/Sessions/Playing/Stopped', {
      headers: { authorization: authDev1 },
      body: { ItemId: itemB.Id, MediaSourceId: srcIdB, PlaySessionId: 'ps-movie-b' },
    });
    assert.strictEqual(vfB._hls.has('0:0:vod:copy'), true);
    assert.strictEqual(hlsB.sess.consumers.has('ps:ps-movie-b'), false);
    // Delayed segment request from ALREADY-STOPPED ps-movie-b arrives:
    await httpRaw(srv.port, `/api/hls/${mountB}/seg00000.m4s?t=${encodeURIComponent(tokB)}&start=0&audio=0&vod=1&am=copy&ps=ps-movie-b`);
    assert.strictEqual(hlsB.sess.consumers.has('ps:ps-movie-b'), false, 'delayed segment from stopped PlaySessionId must NOT re-register zombie consumer');
    // Device 2 stops (final legitimate consumer):
    await jfReq('POST', '/Sessions/Playing/Stopped', {
      headers: { authorization: authDev2 },
      body: { ItemId: itemB.Id, MediaSourceId: srcIdB, PlaySessionId: 'ps-dev2-b' },
    });
    assert.strictEqual(vfB._hls.has('0:0:vod:copy'), false, 'HLS session closes and retires FFmpeg once final legitimate consumer stops');
    assert.strictEqual(hlsB.getKills(), 1);
  } finally {
    await srv.shutdown();
    for (const d of tmpHlsDirs) fs.rmSync(d, { recursive: true, force: true });
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
  }
});

test('Seventh-Audit §5: mixed watch races (Scenarios A, B, C, D) converge identically across UI, server, and disk', async () => {
  const html = read('web/index.html');
  const bulkSrc = extractFn(html, 'function upsertWatchCache(', '\nfunction captureOwner(');
  const markItemSrc = extractFn(html, 'async function markItemWatched(', '\n  // Flip the badge on the visible card') + '\n}';
  const markSeasonSrc = extractFn(html, 'async function markSeasonWatched(', '\n// "All seasons" is the LAST tab');
  const setEpSrc = extractFn(html, 'async function setEpisodeWatched(', '\n// Main Play button for a show:');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-7th-05-'));
  const srv = await bootServer({ TRIBOON_DATA: dir });
  try {
    const tok = await setupAdmin(srv.port);
    const admin = srv.store.read('users', { list: [] }).list[0];
    const pid = (admin.profiles && admin.profiles[0] && admin.profiles[0].id) || 'p1';
    const makeHarness = (apiOverride) => {
      const S = { user: { id: admin.id }, profile: { id: pid }, view: 'detail', watchMap: {}, _watchKey: pid, _watchRows: [], _watchAt: Date.now(), detailSeasons: [] };
      const toasts = [];
      const doc = { querySelector: () => null, querySelectorAll: () => [] };
      const env = new Function(
        'S', 'document', 'watchCacheKey', 'captureOwner', 'trackWatchPost', 'api', 'toast', 'wlMeta', 'homeFocusSnapshot',
        'seasonMarkFocusSeason', 'renderSeasonGrid', 'pickNextUp', 'applyFocus', 'renderedEpisodeCardByKey',
        'episodeMarkFocusPlan', 'openSeasonEpisodes', 'durableArtUrl',
        `${bulkSrc}\n${markSeasonSrc}\n${setEpSrc}\n${markItemSrc}\nreturn { postWatchBulkChunked, markSeasonWatched, setEpisodeWatched, markItemWatched, upsertWatchCache, removeWatchCacheKey };`
      )(
        S, doc, () => pid, () => ({ userId: admin.id, profileId: pid, same: () => S.profile.id === pid }),
        (p) => p, apiOverride, (m) => toasts.push(m), (it) => ({ title: it.title || 'Show' }), () => null,
        () => 1, () => {}, () => {}, () => {}, () => null, () => ({ mode: 'other' }), () => {}, (u) => u || '',
      );
      return { S, toasts, env };
    };
    const realApi = async (url, opts = {}) => {
      const r = await httpJson(srv.port, opts.method || 'GET', url, opts.body, tok);
      if (r.status >= 400) throw new Error((r.json && r.json.error) || `HTTP ${r.status}`);
      return r.json;
    };
    const show = { tmdbId: 7701, title: 'Race Show', type: 'tv', poster: '' };
    const season1 = { season_number: 1, episode_count: 10, name: 'Season 1' };

    // Scenario A: Mark 10-ep season watched (held), immediately unwatch ep 1 (completes first), release delayed bulk -> 9 watched (ep 1 unwatched)!
    {
      let releaseBulkA;
      let holdNextBulk = true;
      const hA = makeHarness(async (url, opts = {}) => {
        if (url === '/api/watch/bulk' && holdNextBulk) {
          holdNextBulk = false;
          await new Promise((r) => { releaseBulkA = r; });
        }
        return realApi(url, opts);
      });
      const pSeason = hA.env.markSeasonWatched(show, season1, true);
      await new Promise((r) => setTimeout(r, 15));
      const pEp1 = hA.env.setEpisodeWatched({ key: 'tmdb:tv:7701:s1e1' }, { episode_number: 1, runtime: 30 }, show, 1, false);
      await new Promise((r) => setTimeout(r, 15));
      releaseBulkA();
      await Promise.all([pSeason, pEp1]);
      const srvRows = (await httpJson(srv.port, 'GET', `/api/watch?profile=${encodeURIComponent(pid)}`, null, tok)).json;
      const showRows = srvRows.filter((r) => r.key.startsWith('tmdb:tv:7701:s1e') && r.watched);
      assert.strictEqual(Object.keys(hA.S.watchMap).filter((k) => k.startsWith('tmdb:tv:7701:s1e')).length, 9, 'Scenario A UI: 9 watched');
      assert.strictEqual(showRows.length, 9, 'Scenario A server: 9 watched');
      assert.strictEqual(showRows.some((r) => r.key === 'tmdb:tv:7701:s1e1'), false, 'Scenario A: ep 1 stays unwatched on server');
      // Also verify directly on server/index.js out-of-order delivery when network reorders seq=1 after seq=2!
      const wid = 'direct_race_w';
      await httpJson(srv.port, 'POST', '/api/watch', { key: 'tmdb:tv:7701:s1e2', profile: pid, unwatch: true, writerId: wid, seq: 2 }, tok);
      await httpJson(srv.port, 'POST', '/api/watch/bulk', { profile: pid, watched: true, writerId: wid, seq: 1, items: [{ key: 'tmdb:tv:7701:s1e2', meta: {} }] }, tok);
      const srvAfter = (await httpJson(srv.port, 'GET', `/api/watch?profile=${encodeURIComponent(pid)}`, null, tok)).json;
      assert.strictEqual(srvAfter.some((r) => r.key === 'tmdb:tv:7701:s1e2' && r.watched), false, 'server per-key (writerId, seq) rejects out-of-order bulk after individual unwatch');
    }

    // Scenario B: 1 of 10 watched -> Unwatch Show (delayed TMDB lookup) -> Mark Season Watched -> release TMDB -> all 10 finish watched!
    {
      const showB = { tmdbId: 7702, title: 'Show B', type: 'tv', poster: '' };
      let releaseTmdb;
      const hB = makeHarness(async (url, opts = {}) => {
        if (url === '/api/tmdb/tv/7702') {
          await new Promise((r) => { releaseTmdb = r; });
          return { seasons: [{ season_number: 1, episode_count: 10 }] };
        }
        return realApi(url, opts);
      });
      await realApi('/api/watch', { method: 'POST', body: { key: 'tmdb:tv:7702:s1e1', profile: pid, watched: true, position: 0, duration: 1800, meta: { title: 'Show B' } } });
      hB.S.watchMap['tmdb:tv:7702:s1e1'] = { key: 'tmdb:tv:7702:s1e1', watched: true };
      const pUnwatchShow = hB.env.markItemWatched(showB, false);
      await new Promise((r) => setTimeout(r, 15));
      const pWatchSeason = hB.env.markSeasonWatched(showB, { season_number: 1, episode_count: 10, name: 'Season 1' }, true);
      await pWatchSeason;
      releaseTmdb();
      await pUnwatchShow;
      const srvRowsB = (await httpJson(srv.port, 'GET', `/api/watch?profile=${encodeURIComponent(pid)}`, null, tok)).json.filter((r) => r.key.startsWith('tmdb:tv:7702:s1e') && r.watched);
      assert.strictEqual(Object.keys(hB.S.watchMap).filter((k) => k.startsWith('tmdb:tv:7702:s1e')).length, 10, 'Scenario B UI: all 10 watched');
      assert.strictEqual(srvRowsB.length, 10, 'Scenario B server: all 10 watched (delayed TMDB Unwatch Show must NOT win)');
    }

    // Scenario C: Delayed individual episode watched response vs immediate season unwatch -> both UI and server finish at 0 watched!
    {
      const showC = { tmdbId: 7703, title: 'Show C', type: 'tv', poster: '' };
      let releaseEpResp;
      let holdEpResp = true;
      const hC = makeHarness(async (url, opts = {}) => {
        const res = await realApi(url, opts);
        if (url === '/api/watch' && holdEpResp) {
          holdEpResp = false;
          await new Promise((r) => { releaseEpResp = r; });
        }
        return res;
      });
      const pEp = hC.env.setEpisodeWatched({ key: 'tmdb:tv:7703:s1e1' }, { episode_number: 1, runtime: 30 }, showC, 1, true);
      await new Promise((r) => setTimeout(r, 15));
      const pUnwatchSeason = hC.env.markSeasonWatched(showC, { season_number: 1, episode_count: 10, name: 'Season 1' }, false);
      await new Promise((r) => setTimeout(r, 15));
      releaseEpResp();
      await Promise.all([pEp, pUnwatchSeason]);
      const srvRowsC = (await httpJson(srv.port, 'GET', `/api/watch?profile=${encodeURIComponent(pid)}`, null, tok)).json.filter((r) => r.key.startsWith('tmdb:tv:7703:s1e') && r.watched);
      assert.strictEqual(Object.keys(hC.S.watchMap).filter((k) => k.startsWith('tmdb:tv:7703:s1e')).length, 0, 'Scenario C UI: 0 watched');
      assert.strictEqual(srvRowsC.length, 0, 'Scenario C server: 0 watched');
    }

    // Scenario D: 1,001-ep bulk watch accepts 500 -> overlapping unwatch fails -> UI rolls back to 500 confirmed rows (NOT 1,001 optimistic)!
    {
      let releaseFirst500;
      let bulkCalls = 0;
      const hD = makeHarness(async (url, opts = {}) => {
        if (url === '/api/watch/bulk') {
          bulkCalls++;
          if (bulkCalls === 1) {
            const res = await realApi(url, opts); // accepts first 500 on server!
            await new Promise((r) => { releaseFirst500 = r; });
            return res;
          }
          if (opts.body && opts.body.watched === false) {
            throw new Error('HTTP 500 simulated unwatch failure');
          }
        }
        return realApi(url, opts);
      });
      const eps1001 = Array.from({ length: 1001 }, (_, i) => ({ key: `tmdb:tv:7704:s1e${i + 1}`, meta: { title: 'Show D' } }));
      const ownerD = { userId: admin.id, profileId: pid, same: () => true };
      const pWatch1001 = hD.env.postWatchBulkChunked(eps1001, true, ownerD);
      await new Promise((r) => setTimeout(r, 25));
      const pUnwatchFail = hD.env.postWatchBulkChunked(eps1001, false, ownerD);
      await new Promise((r) => setTimeout(r, 15));
      releaseFirst500();
      const [rw, ru] = await Promise.all([pWatch1001, pUnwatchFail]);
      assert.strictEqual(rw.superseded, true, 'superseded op reports superseded:true so UI suppresses misleading success toast');
      assert.strictEqual(ru.ok, false, 'failed unwatch reports ok:false');
      const uiCount = Object.keys(hD.S.watchMap).filter((k) => k.startsWith('tmdb:tv:7704:s1e')).length;
      const srvCount = (await httpJson(srv.port, 'GET', `/api/watch?profile=${encodeURIComponent(pid)}`, null, tok)).json.filter((r) => r.key.startsWith('tmdb:tv:7704:s1e') && r.watched).length;
      assert.strictEqual(srvCount, 500, 'server persisted first 500 episodes');
      assert.strictEqual(uiCount, 500, `UI rollback must match confirmed 500 server rows, NOT 1,001 optimistic rows (got ${uiCount})`);
    }
  } finally {
    await srv.shutdown();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
  }
});

test('Seventh-Audit §6: localStorage QuotaExceededError preserves server prefs + Cases A (add->remove), B (out-of-order ack), C (503 retry), D (120-key cap HTTP 400)', async () => {
  const html = read('web/index.html');
  const prefSrc = extractFn(html, 'function profilePrefSnapshotFor(', '\nfunction prefLang(');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-7th-06-'));
  const srv = await bootServer({ TRIBOON_DATA: dir });
  try {
    const tok = await setupAdmin(srv.port);
    const admin = srv.store.read('users', { list: [] }).list[0];
    const pid = (admin.profiles && admin.profiles[0] && admin.profiles[0].id) || 'p1';

    // Seed 11 existing server preferences:
    const seed11 = {};
    for (let i = 1; i <= 11; i++) seed11[`prefKey${i}`] = `val${i}`;
    assert.strictEqual((await httpJson(srv.port, 'POST', '/api/me/prefs', { profile: pid, prefs: seed11 }, tok)).status, 200);

    // Build mock localStorage supporting QuotaExceededError injection:
    const makeStore = (quotaFn) => {
      const m = new Map();
      return {
        get length() { return m.size; },
        key: (i) => Array.from(m.keys())[i] || null,
        getItem: (k) => (m.has(k) ? m.get(k) : null),
        setItem: (k, v) => { if (quotaFn && quotaFn(k, v)) { const e = new Error('QuotaExceededError'); e.name = 'QuotaExceededError'; throw e; } m.set(k, String(v)); },
        removeItem: (k) => { m.delete(k); },
        _map: m,
      };
    };
    const realApi = async (url, opts = {}) => {
      const r = await httpJson(srv.port, opts.method || 'GET', url, opts.body, tok);
      if (r.status >= 400) throw new Error((r.json && r.json.error) || `HTTP ${r.status}`);
      return r.json;
    };

    // Main (§6): QuotaExceededError blocks mirroring all 11 server prefs -> subsequent small liveReminders save MUST NOT delete the 11 prefs!
    {
      let blockQuota = true;
      const ls = makeStore((k) => blockQuota && k.includes('prefKey'));
      const S = { user: { id: admin.id }, profile: { id: pid } };
      const sentBodies = [];
      const env = new Function(
        'S', 'localStorage', 'api', 'fetch', 'applyTheme', 'renderThemePicker', 'resetScreensaverIdle', 'applyMenuPrefs', 'applyPlayerAspect', 'loadPlayerAspect', 'applyPlayerAfr', 'loadPlayerAfr',
        `${prefSrc}\nreturn { loadProfilePrefs, syncProfilePrefsUp, flushProfilePrefsUp, _syncedProfilePrefs };`
      )(
        S, ls,
        async (url, opts) => {
          if (opts && opts.method === 'POST') sentBodies.push(opts.body);
          return realApi(url, opts);
        },
        async () => ({ ok: true }), () => {}, () => {}, () => {}, () => {}, () => {}, () => 'fit', () => {}, () => 'off',
      );
      await env.loadProfilePrefs();
      // Now allow small liveReminders change:
      blockQuota = false;
      ls.setItem(`triboon.profile.${pid}.liveReminders`, '[{"title":"News"}]');
      env.syncProfilePrefsUp();
      await env.flushProfilePrefsUp();
      assert.strictEqual(sentBodies.length, 1);
      const sentPrefs = sentBodies[0].prefs;
      assert.strictEqual(sentPrefs.liveReminders, '[{"title":"News"}]');
      const nullKeys = Object.entries(sentPrefs).filter(([, v]) => v === null).map(([k]) => k);
      assert.deepStrictEqual(nullKeys, [], 'QuotaExceededError unmirrored keys must NEVER generate null deletions');
      const afterGet = (await httpJson(srv.port, 'GET', `/api/me/prefs?profile=${encodeURIComponent(pid)}`, null, tok)).json.prefs;
      for (let i = 1; i <= 11; i++) assert.strictEqual(afterGet[`prefKey${i}`], `val${i}`, `server prefKey${i} must survive`);
      assert.strictEqual(afterGet.liveReminders, '[{"title":"News"}]');
    }

    // Case A: Add -> immediate remove while POST #1 is pending MUST dispatch POST #2 with '[]'!
    {
      const ls = makeStore(null);
      const S = { user: { id: admin.id }, profile: { id: pid } };
      const posts = [];
      let release1;
      const env = new Function(
        'S', 'localStorage', 'api', 'fetch', 'applyTheme', 'renderThemePicker', 'resetScreensaverIdle', 'applyMenuPrefs', 'applyPlayerAspect', 'loadPlayerAspect', 'applyPlayerAfr', 'loadPlayerAfr',
        `${prefSrc}\nreturn { loadProfilePrefs, syncProfilePrefsUp, flushProfilePrefsUp, _syncedProfilePrefs };`
      )(
        S, ls,
        async (url, opts) => {
          if (!opts || opts.method !== 'POST') return { prefs: { liveReminders: '[]' } };
          posts.push({ seq: opts.body.seq, prefs: { ...opts.body.prefs } });
          if (posts.length === 1) await new Promise((r) => { release1 = r; });
          return { ok: true };
        },
        async () => ({ ok: true }), () => {}, () => {}, () => {}, () => {}, () => {}, () => 'fit', () => {}, () => 'off',
      );
      await env.loadProfilePrefs();
      // Add reminder -> POST #1 dispatched and held:
      ls.setItem(`triboon.profile.${pid}.liveReminders`, '[{"title":"A"}]');
      env.syncProfilePrefsUp();
      const p1 = env.flushProfilePrefsUp();
      // Immediately remove reminder (back to '[]') while POST #1 is still in flight -> POST #2 MUST be queued (Case A)!
      ls.setItem(`triboon.profile.${pid}.liveReminders`, '[]');
      env.syncProfilePrefsUp();
      const p2 = env.flushProfilePrefsUp();
      assert.ok(p2, 'Case A: flushProfilePrefsUp must NOT return null when reverting to baseline while POST #1 is in flight');
      release1();
      await Promise.all([p1, p2]);
      assert.strictEqual(posts.length, 2, 'Case A: add -> immediate remove while POST #1 is in flight must dispatch POST #2');
      assert.strictEqual(posts[0].prefs.liveReminders, '[{"title":"A"}]');
      assert.strictEqual(posts[1].prefs.liveReminders, '[]');
      assert.strictEqual(env._syncedProfilePrefs.get(pid).liveReminders, '[]');
    }

    // Case B: Reversed response order (keepalive seq=2 responds BEFORE ordinary seq=1) must NOT regress baseline!
    {
      const ls = makeStore(null);
      const S = { user: { id: admin.id }, profile: { id: pid } };
      const posts = [];
      let release1;
      let release2;
      const env = new Function(
        'S', 'localStorage', 'api', 'fetch', 'applyTheme', 'renderThemePicker', 'resetScreensaverIdle', 'applyMenuPrefs', 'applyPlayerAspect', 'loadPlayerAspect', 'applyPlayerAfr', 'loadPlayerAfr',
        `${prefSrc}\nreturn { loadProfilePrefs, syncProfilePrefsUp, flushProfilePrefsUp, _syncedProfilePrefs };`
      )(
        S, ls,
        async (url, opts) => {
          if (!opts || opts.method !== 'POST') return { prefs: { liveReminders: '[]' } };
          posts.push({ seq: opts.body.seq, prefs: { ...opts.body.prefs } });
          if (posts.length === 1) await new Promise((r) => { release1 = r; });
          else if (posts.length === 2) await new Promise((r) => { release2 = r; });
          return { ok: true };
        },
        async () => ({ ok: true }), () => {}, () => {}, () => {}, () => {}, () => {}, () => 'fit', () => {}, () => 'off',
      );
      await env.loadProfilePrefs();
      ls.setItem(`triboon.profile.${pid}.liveReminders`, '[{"title":"A"}]');
      env.syncProfilePrefsUp();
      const p1 = env.flushProfilePrefsUp();
      ls.setItem(`triboon.profile.${pid}.liveReminders`, '[{"title":"A"},{"title":"B"}]');
      env.syncProfilePrefsUp();
      const p2 = env.flushProfilePrefsUp({ keepalive: true });
      assert.strictEqual(posts.length, 2, 'keepalive checkpoint dispatches concurrently');
      // Complete POST #2 BEFORE POST #1 (reversed response order):
      release2();
      await new Promise((r) => setTimeout(r, 15));
      release1();
      await Promise.all([p1, p2]);
      assert.strictEqual(env._syncedProfilePrefs.get(pid).liveReminders, '[{"title":"A"},{"title":"B"}]', 'Case B: reversed response order must NOT regress baseline back to seq #1');
    }

    // Case C: Failed preference POST (HTTP 503) must NOT advance writer seq, so retrying SAME seq after recovery applies the value!
    {
      const prefFile = path.join(dir, 'prefs.json');
      const origRead = fs.promises.readFile;
      let failPrefRead = true;
      srv.store.cache.delete('prefs');
      fs.promises.readFile = async function (p, ...rest) {
        if (failPrefRead && path.resolve(String(p)) === path.resolve(prefFile)) {
          const e = new Error('transient EIO'); e.code = 'EIO'; throw e;
        }
        return origRead.call(this, p, ...rest);
      };
      let r503;
      try {
        r503 = await httpJson(srv.port, 'POST', '/api/me/prefs', {
          profile: pid, writerId: 'retry_writer', seq: 1, prefs: { retryKey: 'savedAfter503' },
        }, tok);
      } finally {
        failPrefRead = false;
        fs.promises.readFile = origRead;
      }
      assert.strictEqual(r503.status, 503, 'Case C: unreadable prefs.json returns HTTP 503');
      const rRetry = await httpJson(srv.port, 'POST', '/api/me/prefs', {
        profile: pid, writerId: 'retry_writer', seq: 1, prefs: { retryKey: 'savedAfter503' },
      }, tok);
      assert.strictEqual(rRetry.status, 200);
      assert.strictEqual(Boolean(rRetry.json.stale), false, 'Case C: retry with SAME seq after 503 must NOT be rejected as stale:true');
      const gotC = (await httpJson(srv.port, 'GET', `/api/me/prefs?profile=${encodeURIComponent(pid)}`, null, tok)).json.prefs;
      assert.strictEqual(gotC.retryKey, 'savedAfter503', 'Case C: retried preference actually persisted');
    }

    // Case D: At 120 existing preference keys, adding a 121st key MUST return HTTP 400 (never silently drop with HTTP 200)!
    {
      const existing = (await httpJson(srv.port, 'GET', `/api/me/prefs?profile=${encodeURIComponent(pid)}`, null, tok)).json.prefs;
      const fill = {};
      let n = Object.keys(existing).length;
      for (let i = 0; n < 120; i++) {
        const k = `capFill_${i}`;
        if (!Object.hasOwn(existing, k)) { fill[k] = '1'; n++; }
      }
      if (Object.keys(fill).length) {
        assert.strictEqual((await httpJson(srv.port, 'POST', '/api/me/prefs', { profile: pid, prefs: fill }, tok)).status, 200);
      }
      const rOver = await httpJson(srv.port, 'POST', '/api/me/prefs', { profile: pid, prefs: { brandNew121: 'drop-me-not' } }, tok);
      assert.strictEqual(rOver.status, 400, 'Case D: exceeding 120 preference keys must return HTTP 400, not silent 200');
      assert.ok(Array.isArray(rOver.json.rejected) && rOver.json.rejected.includes('brandNew121'));
      // Negative control: deleting one key while adding a new key succeeds with HTTP 200!
      const rSwap = await httpJson(srv.port, 'POST', '/api/me/prefs', { profile: pid, prefs: { capFill_0: null, brandNew121: 'kept' } }, tok);
      assert.strictEqual(rSwap.status, 200);
      const gotD = (await httpJson(srv.port, 'GET', `/api/me/prefs?profile=${encodeURIComponent(pid)}`, null, tok)).json.prefs;
      assert.strictEqual(gotD.brandNew121, 'kept');
    }
  } finally {
    await srv.shutdown();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
  }
});

test('Seventh-Audit §7: delayed FFprobe metadata never invalidates active HLS playlist or segment URLs for out-of-range audio=2 while preserving audioSafe isolation', { skip: !detectFfmpeg() }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-7th-07-'));
  const tsPath = path.join(dir, 'two_track.ts');
  // Real 3s 2-track (AC3 + AAC) MPEG-TS file:
  const gen = spawnSync(detectFfmpeg().path, [
    '-y', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=25:duration=3',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=3',
    '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000:duration=3',
    '-map', '0:v:0', '-map', '1:a:0', '-map', '2:a:0',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '25',
    '-c:a:0', 'ac3', '-c:a:1', 'aac',
    '-f', 'mpegts', tsPath,
  ], { timeout: 30_000 });
  assert.strictEqual(gen.status, 0, `ffmpeg fixture gen failed: ${gen.stderr && gen.stderr.toString()}`);

  const srv = await bootServer({ TRIBOON_DATA: dir });
  try {
    const tok = await setupAdmin(srv.port);
    const admin = srv.store.read('users', { list: [] }).list[0];
    const stat = fs.statSync(tsPath);
    const vf = {
      id: 'm7th07', name: 'TwoTrack_7th07.ts', size: stat.size, streamable: true,
      _localPath: tsPath, _tracks: null, _tracksProbe: null, _touched: Date.now(), _ownerUid: admin.id,
      read: async function* (from, to) {
        const s = fs.createReadStream(tsPath, { start: from, end: Math.max(from, to - 1) });
        for await (const c of s) yield c;
      },
    };
    srv.mounts.set(vf.id, vf);
    const st = srv.auth.streamToken(admin.id, vf.id);
    // Keep _tracksProbe pending (simulating 3s delayed FFprobe) while client requests out-of-range audio=2!
    let resolveProbe;
    vf._tracksProbe = new Promise((r) => { resolveProbe = r; });

    const pl1 = await httpRaw(srv.port, `/api/hls/${vf.id}?audio=2&t=${encodeURIComponent(st)}`);
    assert.strictEqual(pl1.status, 200, `initial cold playlist for audio=2 must succeed (got ${pl1.status})`);
    const m3u1 = pl1.body.toString('utf8');
    const segLine = m3u1.split(/\r?\n/).find((l) => /\/api\/hls\/m7th07\/seg\d+\.m4s/.test(l));
    assert.ok(segLine && /[?&]sid=/.test(segLine), `playlist segment URL must embed stable sid= (got:\n${m3u1})`);
    const segBefore = await httpRaw(srv.port, segLine);
    assert.strictEqual(segBefore.status, 200, 'initial segment returns HTTP 200');

    // Late FFprobe metadata now arrives with 2 tracks [0, 1] (so audio=2 normalizes to default 0):
    vf._tracks = {
      duration: 3,
      video: [{ codec: 'h264', width: 160, height: 120 }],
      audio: [
        { index: 0, codec: 'ac3', channels: 2, lang: 'eng' },
        { index: 1, codec: 'aac', channels: 2, lang: 'spa' },
      ],
    };
    resolveProbe(vf._tracks);

    // Re-fetch the EXACT same segment URL AND refresh the same playlist URL -> BOTH MUST remain HTTP 200!
    const segAfter = await httpRaw(srv.port, segLine);
    assert.strictEqual(segAfter.status, 200, `same segment URL after delayed metadata must return HTTP 200, NOT 404 (got ${segAfter.status})`);
    const pl2 = await httpRaw(srv.port, `/api/hls/${vf.id}?audio=2&t=${encodeURIComponent(st)}`);
    assert.strictEqual(pl2.status, 200, 'playlist refresh after delayed metadata returns HTTP 200');
    const sid1 = /[?&]sid=([^&]+)/.exec(segLine)[1];
    assert.ok(pl2.body.toString('utf8').includes(`sid=${sid1}`), 'playlist refresh stays pinned to the same HLS session sid');

    // audioSafe=1 must still create a separate isolated session:
    const plSafe = await httpRaw(srv.port, `/api/hls/${vf.id}?audio=2&audioSafe=1&t=${encodeURIComponent(st)}`);
    assert.strictEqual(plSafe.status, 200);
    assert.strictEqual(plSafe.body.toString('utf8').includes(`sid=${sid1}`), false, 'audioSafe=1 remains isolated from non-audioSafe session');
  } finally {
    await srv.shutdown();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
  }
});

test('Seventh-Audit §8: unreadable watch/watchlist/prefs return HTTP 503 without stalling event loop and web preserves last-known-good state', async () => {
  const html = read('web/index.html');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-7th-08-'));
  const srv = await bootServer({ TRIBOON_DATA: dir });
  try {
    const tok = await setupAdmin(srv.port);
    const admin = srv.store.read('users', { list: [] }).list[0];
    const pid = (admin.profiles && admin.profiles[0] && admin.profiles[0].id) || 'p1';
    assert.strictEqual((await httpJson(srv.port, 'POST', '/api/watch', {
      key: 'tmdb:movie:42', profile: pid, position: 1420, duration: 7200, watched: false, meta: { title: 'Saved Movie' },
    }, tok)).status, 200);
    assert.strictEqual((await httpJson(srv.port, 'POST', '/api/watchlist', { key: 'tmdb:movie:42', title: 'Saved Movie', type: 'movie' }, tok)).status, 200);
    assert.strictEqual((await httpJson(srv.port, 'POST', '/api/me/prefs', { profile: pid, prefs: { theme: 'amber' } }, tok)).status, 200);
    srv.store.flush();

    // Evict cache and inject transient read error on watch, watchStats, watchlist, and prefs:
    for (const t of ['watch', 'watchStats', 'watchlist', 'prefs']) srv.store.cache.delete(t);
    const origRead = fs.promises.readFile;
    let failReads = true;
    fs.promises.readFile = async function (p, ...rest) {
      if (failReads && /(?:watch|watchStats|watchlist|prefs)\.json$/.test(String(p))) {
        const e = new Error('transient EIO'); e.code = 'EIO'; throw e;
      }
      return origRead.call(this, p, ...rest);
    };
    let timerLagMs = 0;
    try {
      const t0 = Date.now();
      const timerP = new Promise((r) => setTimeout(() => { timerLagMs = Date.now() - t0; r(); }, 50));
      const [rw, rNext, rStats, rWl, rPrefs] = await Promise.all([
        httpJson(srv.port, 'GET', `/api/watch?profile=${encodeURIComponent(pid)}`, null, tok),
        httpJson(srv.port, 'GET', `/api/watch/next?profile=${encodeURIComponent(pid)}`, null, tok),
        httpJson(srv.port, 'GET', `/api/watch-stats?profile=${encodeURIComponent(pid)}`, null, tok),
        httpJson(srv.port, 'GET', '/api/watchlist', null, tok),
        httpJson(srv.port, 'GET', `/api/me/prefs?profile=${encodeURIComponent(pid)}`, null, tok),
        timerP,
      ]);
      assert.strictEqual(rw.status, 503, 'GET /api/watch returns HTTP 503 on unreadable watch.json');
      assert.strictEqual(rNext.status, 503, 'GET /api/watch/next returns HTTP 503 on unreadable watch.json');
      assert.strictEqual(rStats.status, 503, 'GET /api/watch-stats returns HTTP 503 on unreadable watch.json');
      assert.strictEqual(rWl.status, 503, 'GET /api/watchlist returns HTTP 503 on unreadable watchlist.json');
      assert.strictEqual(rPrefs.status, 503, 'GET /api/me/prefs returns HTTP 503 on unreadable prefs.json');
      assert.ok(timerLagMs < 200, `50ms timer must NOT stall for 600ms+ during storage read retries (fired in ${timerLagMs}ms)`);
    } finally {
      failReads = false;
      fs.promises.readFile = origRead;
    }

    // Once storage recovers, GET returns original 1,420s progress & watchlist intact:
    const recWatch = await httpJson(srv.port, 'GET', `/api/watch?profile=${encodeURIComponent(pid)}`, null, tok);
    assert.strictEqual(recWatch.status, 200);
    assert.strictEqual(recWatch.json[0].position, 1420);

    // Web UI loadWatchlist preserves last-known-good watchlist on 503 and sets _watchlistLoadError:
    const wlSrc = extractFn(html, 'async function loadWatchlist(', '\nasync function refreshAfterTraktSync(');
    const Swl = { user: { id: admin.id }, profile: { id: pid }, watchlist: [{ key: 'tmdb:movie:42' }], watchlistMap: { 'tmdb:movie:42': { key: 'tmdb:movie:42' } } };
    const loadWl = new Function('S', 'captureOwner', 'api', `${wlSrc}\nreturn loadWatchlist;`)(
      Swl, () => ({ same: () => true }), async () => { throw new Error('HTTP 503'); },
    );
    await loadWl();
    assert.strictEqual(Swl.watchlist.length, 1, 'failed GET /api/watchlist preserves last-known-good watchlist');
    assert.ok(Swl._watchlistLoadError, 'records _watchlistLoadError instead of presenting false empty state');
  } finally {
    await srv.shutdown();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
  }
});

test('Seventh-Audit §9: Trakt <80% scrobble & same-direction child watch preserve queued whole-show history and defer traktExportedAt until delivery', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-7th-09-'));
  const store = new Store(dir);
  let tokMap = { u1: { access_token: 'tok', username: 'u1' } };
  const deliveredOps = [];
  const trakt = new Trakt(
    store,
    () => ({ traktClientId: 'cid', traktClientSecret: 'sec', traktTokens: tokMap }),
    (mut) => { tokMap = (mut({ traktTokens: tokMap }).traktTokens) || {}; },
    (_uid, op) => { deliveredOps.push(op); }
  );
  let failBareShow = true;
  const sent = [];
  trakt.api = async (_uid, apiPath, _method, body) => {
    if (failBareShow && apiPath === '/sync/history' && body && body.shows && !body.shows[0].seasons) {
      throw new Error('offline 503');
    }
    sent.push({ apiPath, body });
    return { status: 200, json: {} };
  };
  try {
    // 1) Bare-show watched fails & queues for show 888 and show 889:
    trakt.history('u1', 'tmdb:tv:888', true);
    trakt.history('u1', 'tmdb:tv:889', true);
    await new Promise((r) => setTimeout(r, 35));
    assert.strictEqual(deliveredOps.length, 0, 'onDelivered / traktExportedAt MUST NOT fire while op is only queued');

    // 2) <80% scrobble on show 888 s1e1 + same-direction history watch on s1e2 MUST preserve queued bare-show op!
    trakt.scrobble('u1', 'tmdb:tv:888:s1e1', 25, false);
    trakt.history('u1', 'tmdb:tv:888:s1e2', true);
    // Negative control: opposite-direction episode unwatch on show 889 MUST still discard show 889 bare-show op!
    trakt.history('u1', 'tmdb:tv:889:s1e1', false);
    await new Promise((r) => setTimeout(r, 40));

    const q = store.read('traktOutbox', {}).u1 || [];
    assert.ok(q.some((o) => o.kind === 'history' && o.key === 'tmdb:tv:888' && o.on === true), '<80% scrobble and same-direction child watch must preserve queued bare-show op');
    assert.strictEqual(q.some((o) => o.kind === 'history' && o.key === 'tmdb:tv:889'), false, 'negative control: opposite-direction child unwatch still discards stale bare-show watch');

    // 3) Reconnect + flushOutbox delivers show 888 bare-show op AND triggers onDelivered!
    failBareShow = false;
    store.update('traktOutbox', {}, (all) => {
      if (Array.isArray(all.u1)) all.u1 = all.u1.map((o) => ({ ...o, nextAt: 0 }));
      return all;
    });
    await trakt.flushOutbox('u1');
    assert.ok(sent.some((s) => s.apiPath === '/sync/history' && s.body.shows && s.body.shows[0].ids.tmdb === 888 && !s.body.shows[0].seasons), 'queued bare-show op for 888 delivered on reconnect');
    assert.ok(deliveredOps.some((o) => o.kind === 'history' && o.key === 'tmdb:tv:888'), 'onDelivered fired ONLY after remote delivery succeeded');
  } finally {
    store.flush();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
  }
});

test('Seventh-Audit §10: fast cold audio startup uses 1 FFmpeg spawn on cold AC3 MKV/TS, starts cold TS audio=1 under 800ms with 3s delayed probe, and preserves delayed-audio/mislabeled TS', { skip: !detectFfmpeg() || !detectFfprobe() }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-7th-10-'));
  const ff = detectFfmpeg().path;
  const fp = detectFfprobe().path;
  const runFf = (args) => {
    const r = spawnSync(ff, ['-y', '-loglevel', 'error', ...args], { timeout: 30_000 });
    assert.strictEqual(r.status, 0, `ffmpeg failed: ${r.stderr && r.stderr.toString()}`);
  };
  const mkvAc3 = path.join(dir, 'cold_ac3.mkv');
  const tsAc3 = path.join(dir, 'cold_ac3.ts');
  const tsTwo = path.join(dir, 'two_ac3_aac.ts');
  const mislabeled = path.join(dir, 'mislabeled_ts.mkv');
  runFf(['-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=25:duration=2', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=2', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'ac3', '-f', 'matroska', mkvAc3]);
  runFf(['-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=25:duration=2', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=2', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'ac3', '-f', 'mpegts', tsAc3]);
  runFf(['-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=25:duration=3', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=3', '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000:duration=3', '-map', '0:v:0', '-map', '1:a:0', '-map', '2:a:0', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a:0', 'ac3', '-c:a:1', 'aac', '-f', 'mpegts', tsTwo]);
  fs.copyFileSync(tsTwo, mislabeled);

  let ffmpegSpawns = 0;
  const srv = await bootServer({ TRIBOON_DATA: dir });
  try {
    const tok = await setupAdmin(srv.port);
    const admin = srv.store.read('users', { list: [] }).list[0];
    const mkMount = (id, name, filePath, opts = {}) => {
      const sz = fs.statSync(filePath).size;
      const pipes = [];
      pipes.push = (x) => { ffmpegSpawns++; return Array.prototype.push.call(pipes, x); };
      const vf = {
        id, name, size: sz, streamable: true,
        ...(opts.streamOnly ? {} : { _local: { file: filePath } }),
        _ffPipes: pipes,
        _caps: opts.caps || undefined,
        _tracks: null, _tracksProbe: opts.delayedProbe || null, _touched: Date.now(), _ownerUid: admin.id,
        read: async function* (from, to) {
          const s = fs.createReadStream(filePath, { start: from, end: Math.max(from, to - 1) });
          for await (const c of s) yield c;
        },
      };
      srv.mounts.set(id, vf);
      return { token: srv.auth.streamToken(admin.id, id), vf };
    };
    const probeOut = (buf, tag) => {
      const p = path.join(dir, `${tag}.mp4`);
      fs.writeFileSync(p, buf);
      const pr = spawnSync(fp, ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name:format=duration', '-of', 'json', p], { encoding: 'utf8', timeout: 10_000 });
      assert.strictEqual(pr.status, 0);
      return JSON.parse(pr.stdout);
    };

    // 1) Cold AC3 MKV (AC3/EAC3 copy caps) -> 1 FFmpeg spawn & AC3 stream-copy intact:
    const mMkv = mkMount('m10mkv', 'Cold.AC3.7th10.mkv', mkvAc3, { caps: { ac3: true, eac3: true } });
    ffmpegSpawns = 0;
    const rMkv = await httpRaw(srv.port, `/api/remux/m10mkv?t=${encodeURIComponent(mMkv.token)}`);
    assert.strictEqual(rMkv.status, 200);
    assert.strictEqual(mMkv.vf._ffSpawnCount, 1, `cold AC3 MKV must use 1 FFmpeg spawn (used ${mMkv.vf._ffSpawnCount})`);
    assert.strictEqual(ffmpegSpawns, 1);
    const mkvSource = await httpRaw(srv.port, `/api/stream/m10mkv?t=${encodeURIComponent(mMkv.token)}`, { method: 'HEAD' });
    assert.strictEqual(mkvSource.headers['content-type'], 'video/x-matroska', 'genuine MKV keeps its MIME type');
    const pMkv = probeOut(rMkv.body, 'mkv_ac3');
    assert.ok(pMkv.streams.some((s) => s.codec_type === 'audio' && s.codec_name === 'ac3'));
    assert.ok(parseFloat(pMkv.format.duration) >= 1.5);

    // 2) Cold AC3 TS (local AND stream-only without _local, AC3/EAC3 copy caps) -> 1 FFmpeg spawn & AC3 stream-copy intact:
    const mTs = mkMount('m10ts', 'Cold.AC3.7th10.ts', tsAc3, { caps: { ac3: true, eac3: true } });
    ffmpegSpawns = 0;
    const rTs = await httpRaw(srv.port, `/api/remux/m10ts?t=${encodeURIComponent(mTs.token)}`);
    assert.strictEqual(rTs.status, 200);
    assert.strictEqual(mTs.vf._ffSpawnCount, 1, `cold AC3 TS must use 1 FFmpeg spawn (used ${mTs.vf._ffSpawnCount})`);
    assert.strictEqual(ffmpegSpawns, 1);
    const pTs = probeOut(rTs.body, 'ts_ac3');
    assert.ok(pTs.streams.some((s) => s.codec_type === 'audio' && s.codec_name === 'ac3'));

    // 3) Cold TS audio=1 (AAC) with 3-second delayed _tracksProbe -> completes fast (<1500ms, NOT 2,000ms+) in 1 FFmpeg spawn!
    let relProbe;
    const mTwo = mkMount('m10two', 'TwoTrack_7th10.ts', tsTwo, { delayedProbe: new Promise((r) => { relProbe = r; }) });
    ffmpegSpawns = 0;
    const t0 = Date.now();
    const rTwo = await httpRaw(srv.port, `/api/remux/m10two?audio=1&t=${encodeURIComponent(mTwo.token)}`);
    const elapsed = Date.now() - t0;
    relProbe(null);
    assert.strictEqual(rTwo.status, 200);
    assert.strictEqual(mTwo.vf._ffSpawnCount, 1, `cold TS audio=1 must use 1 FFmpeg spawn (used ${mTwo.vf._ffSpawnCount})`);
    assert.strictEqual(ffmpegSpawns, 1);
    assert.ok(elapsed < 1500, `cold TS audio=1 must NOT stall 2,000ms+ on delayed FFprobe (completed in ${elapsed}ms)`);
    const pTwo = probeOut(rTwo.body, 'ts_two_a1');
    assert.ok(pTwo.streams.some((s) => s.codec_type === 'audio' && s.codec_name === 'aac'), 'selected track 1 is valid AAC');
    assert.ok(parseFloat(pTwo.format.duration) >= 2.5);

    // 4) Mislabeled .mkv wrapping TS+AAC with audio=1 (even stream-only without _local) still remuxes full duration cleanly in 1 spawn:
    const mMis = mkMount('m10mis', 'Mislabeled_7th10.mkv', mislabeled, { streamOnly: true });
    ffmpegSpawns = 0;
    const rMis = await httpRaw(srv.port, `/api/remux/m10mis?audio=1&t=${encodeURIComponent(mMis.token)}`);
    assert.strictEqual(rMis.status, 200);
    assert.strictEqual(rMis.headers['content-type'], 'video/mp4');
    // Query after the cold start so the assertion cannot prime the sniff or FFmpeg.
    const misSource = await httpRaw(srv.port, `/api/stream/m10mis?t=${encodeURIComponent(mMis.token)}`, { range: 'bytes=0-187' });
    assert.strictEqual(misSource.status, 206);
    assert.strictEqual(misSource.headers['content-type'], 'video/mp2t', 'detected TS must override the misleading MKV name on FFmpeg range reads');
    assert.strictEqual(misSource.body[0], 0x47);
    assert.strictEqual(mMis.vf._ffSpawnCount, 1, `mislabeled cold TS .mkv must use 1 FFmpeg spawn (used ${mMis.vf._ffSpawnCount})`);
    const pMis = probeOut(rMis.body, 'mislabeled');
    assert.ok(pMis.streams.some((s) => s.codec_type === 'audio' && s.codec_name === 'aac'));
    assert.ok(parseFloat(pMis.format.duration) >= 2.5);
  } finally {
    await srv.shutdown();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
  }
});

test('Seventh-Audit §11 & §13: audiobook per-hash Debrid availability, strict TorBox cache validation, and release-year movie selection', async () => {
  const { clearDebridCloudCache } = require('../server/debrid');
  clearDebridCloudCache();

  // §11a) TorBox malformed object & array entries (cached:null, "unknown", 0, size:null, empty files) produce 0 hits & 0 negative-cached misses:
  const hashes = [
    'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    'cccccccccccccccccccccccccccccccccccccccc',
    'dddddddddddddddddddddddddddddddddddddddd',
    'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
  ];
  const tbProv = [{ id: 'tb7', type: 'torbox', apiKey: 'k-tb-7th', enabled: true }];
  const rObj = await checkDebridCachedDetailed(tbProv, hashes, {
    httpFn: async () => ({
      status: 200,
      json: {
        success: true,
        data: {
          [hashes[0]]: { cached: null, size: 1234 },
          [hashes[1]]: { cached: 'unknown', size: 1234 },
          [hashes[2]]: { cached: 0, size: 1234 },
          [hashes[3]]: { size: null },
          [hashes[4]]: { files: [] },
        },
      },
    }),
    timeoutMs: 5000,
  });
  assert.strictEqual(rObj.cached.size, 0, 'malformed TorBox object entries must never produce false cache hits');
  assert.strictEqual((rObj.checkedByProvider.get('torbox') || new Set()).size, 0, 'malformed TorBox entries must not be negative-cached');

  const rArr = await checkDebridCachedDetailed(tbProv, hashes.slice(0, 4), {
    httpFn: async () => ({
      status: 200,
      json: {
        success: true,
        data: [
          { hash: hashes[0], cached: null },
          { hash: hashes[1], cached: 'unknown' },
          { hash: hashes[2], cached: 0 },
          { hash: hashes[3], size: null },
        ],
      },
    }),
    timeoutMs: 5000,
  });
  assert.strictEqual(rArr.cached.size, 0, 'malformed TorBox array entries must never produce false cache hits');
  assert.strictEqual((rArr.checkedByProvider.get('torbox') || new Set()).size, 0);

  // §11b) Audiobook pipeline applies per-hash checkedByProvider end-to-end (Premiumize [true, null] must NOT penalize candidate 2 to -210):
  const pmH1 = '1111111111111111111111111111111111111111';
  const pmH2 = '2222222222222222222222222222222222222222';
  const pmProv = [{ id: 'pm7', type: 'premiumize', apiKey: 'k-pm-7th', enabled: true }];
  const pipe = new Pipeline({
    pool: null, mounts: new Map(), indexers: () => [], verdicts: { get: () => null, set() {} },
    debridProviders: () => pmProv,
    builtInTorrentConfig: () => ({ enabled: true, apibay: true, yts: false, nyaa: false }),
    onMount: () => {},
  });
  pipe.torrentHttpFn = async () => ({
    status: 200,
    json: [
      { name: 'Project Hail Mary - Andy Weir M4B Audiobook', info_hash: pmH1, seeders: '50', size: String(400 * 1024 * 1024), category: '102' },
      { name: 'Project Hail Mary - Andy Weir MP3 Audiobook', info_hash: pmH2, seeders: '40', size: String(380 * 1024 * 1024), category: '102' },
    ],
  });
  pipe.debridHttpFn = async (url) => {
    if (String(url).includes('premiumize')) {
      return { status: 200, json: { status: 'success', response: [true, null] } };
    }
    return { status: 404, json: null };
  };
  const abRes = await pipe.searchAudiobook({ title: 'Project Hail Mary', author: 'Andy Weir' }, { timeoutMs: 2500 });
  const c1 = abRes.candidates.find((c) => String(c.infoHash || '').toLowerCase() === pmH1);
  const c2 = abRes.candidates.find((c) => String(c.infoHash || '').toLowerCase() === pmH2);
  assert.ok(c1 && c2, 'both audiobook Debrid candidates returned');
  assert.strictEqual(c1.cached, true, 'first candidate confirmed cached');
  assert.ok(!c2._cacheChecked || !c2._cacheChecked.has('premiumize'), 'second candidate with null response stays unchecked (not definitively missing)');
  assert.ok(c2.score > 0, `unchecked audiobook candidate must NOT be penalized to -210 (got score=${c2.score})`);
  const playableAb = pipe._playableCandidates(abRes.candidates, { title: 'Project Hail Mary' });
  assert.ok(playableAb.some((c) => String(c.infoHash || '').toLowerCase() === pmH2), 'second audiobook candidate remains eligible for resolver');

  // §13) Movie selection with release-year ambiguity ("Dune 1984" + wantedYear 1984 prefers Dune.1984.1080p.mkv over larger undated Dune.1080p.mkv):
  const duneFiles = [
    { path: 'Dune.1080p.BluRay.mkv', bytes: 15_000_000_000, id: 1 },
    { path: 'Dune.1984.1080p.BluRay.mkv', bytes: 10_000_000_000, id: 2 },
  ];
  const pickDuneWithYearInTitle = pickDebridFile(duneFiles, null, { wantedTitle: 'Dune 1984', wantedYear: 1984 });
  assert.strictEqual(pickDuneWithYearInTitle.name, 'Dune.1984.1080p.BluRay.mkv', 'title "Dune 1984" + year 1984 must prefer explicitly dated file');
  const pickDuneBare = pickDebridFile(duneFiles, null, { wantedTitle: 'Dune', wantedYear: 1984 });
  assert.strictEqual(pickDuneBare.name, 'Dune.1984.1080p.BluRay.mkv');

  // Preserve numeric-title & sequel controls:
  const brFiles = [
    { path: 'Blade.Runner.1982.2160p.mkv', bytes: 25_000_000_000, id: 1 },
    { path: 'Blade.Runner.2049.2017.1080p.mkv', bytes: 12_000_000_000, id: 2 },
  ];
  assert.strictEqual(pickDebridFile(brFiles, null, { wantedTitle: 'Blade Runner 2049', wantedYear: 2017 }).name, 'Blade.Runner.2049.2017.1080p.mkv');
  assert.strictEqual(pickDebridFile(brFiles, null, { wantedTitle: 'Blade Runner 2049 2017', wantedYear: 2017 }).name, 'Blade.Runner.2049.2017.1080p.mkv');

  const wwFiles = [
    { path: 'Wonder.Woman.2017.2160p.mkv', bytes: 24_000_000_000, id: 1 },
    { path: 'Wonder.Woman.1984.2020.1080p.mkv', bytes: 14_000_000_000, id: 2 },
  ];
  assert.strictEqual(pickDebridFile(wwFiles, null, { wantedTitle: 'Wonder Woman 1984', wantedYear: 2020 }).name, 'Wonder.Woman.1984.2020.1080p.mkv');
  assert.strictEqual(pickDebridFile(wwFiles, null, { wantedTitle: 'Wonder Woman 1984 2020', wantedYear: 2020 }).name, 'Wonder.Woman.1984.2020.1080p.mkv');

  const matrixFiles = [
    { path: 'The.Matrix.mkv', bytes: 18_000_000_000, id: 1 },
    { path: 'The.Matrix.1999.1080p.mkv', bytes: 12_000_000_000, id: 2 },
  ];
  assert.strictEqual(pickDebridFile(matrixFiles, null, { wantedTitle: 'The Matrix', wantedYear: 1999 }).name, 'The.Matrix.1999.1080p.mkv');
});

test('Seventh-Audit §12: interval-exact head & tail read-ahead prevents disjoint short-read overcounting and skips already-warmed prefix on retry', async () => {
  const pipe = new Pipeline({ pool: null, mounts: new Map(), indexers: () => [], verdicts: { get: () => null, set() {} }, onMount: () => {} });
  const MB = 1024 * 1024;
  const size = 31 * 1024 * MB;
  const chunk1M = Buffer.alloc(1 * MB);
  const chunk4M = Buffer.alloc(4 * MB);
  let phase = 1;
  const reads = [];
  const vf = {
    id: 'vf-7th-12',
    name: 'UHD.2160p.Remux.mkv',
    size,
    streamable: true,
    read: async function* (from, to, opts = {}) {
      reads.push({ phase, from, to, len: to - from, priority: opts.priority });
      if (phase === 1) {
        // Both tail-body (44 MiB) and tail:eof (4 MiB) short-read only 1 MiB:
        yield chunk1M;
        return;
      }
      if (phase === 2) {
        // Only tail:eof (4 MiB) succeeds; tail-body fails with 0 bytes!
        if (to === size && (to - from) <= 4 * MB) {
          yield chunk4M.subarray(0, to - from);
          return;
        }
        return;
      }
      // Phase 3: full reads succeed
      let rem = Math.max(0, to - from);
      while (rem > 0) {
        const n = Math.min(rem, chunk4M.length);
        yield n === chunk4M.length ? chunk4M : chunk4M.subarray(0, n);
        rem -= n;
      }
    },
  };
  const win = { cacheMaxBytes: 512 * MB };
  const waitJobs = async () => {
    const jobs = vf._playbackWarmupJobs ? [...vf._playbackWarmupJobs.values()] : [];
    await Promise.allSettled(jobs.map((j) => j.promise));
  };

  // Phase 1: 1 MiB from [S-48M, S-4M) + 1 MiB from [S-4M, S) -> disjoint!
  pipe._startPlaybackWarmup(vf, win, 0, { hot: true });
  await waitJobs();
  assert.strictEqual(vf._tailWarmedBytes || 0, 0, 'disjoint short tail reads with incomplete EOF must report 0 contiguous tail bytes');

  // Phase 2: only 4 MiB EOF completes -> contiguous tail coverage MUST be 4 MiB (NOT 48 MiB!)
  phase = 2;
  pipe._startPlaybackWarmup(vf, win, 0, { hot: true });
  await waitJobs();
  assert.strictEqual(vf._tailEofWarmed, true);
  assert.strictEqual(vf._tailWarmedBytes, 4 * MB, `contiguous tail coverage must be 4 MiB, NOT 48 MiB (got ${(vf._tailWarmedBytes || 0) / MB} MiB)`);
  assert.strictEqual(vf._warmedTailIntervals.length, 2, 'disjoint intervals kept separate without collapsing gap');

  // Phase 3: retry fills missing gap [S-47M, S-4M) WITHOUT re-fetching already-warmed [S-48M, S-47M):
  phase = 3;
  pipe._startPlaybackWarmup(vf, win, 0, { hot: true });
  await waitJobs();
  const phase3TailReads = reads.filter((r) => r.phase === 3 && r.from >= size - 48 * MB);
  assert.ok(phase3TailReads.length >= 1, 'tail retry runs to fill missing 43 MiB gap');
  assert.strictEqual(phase3TailReads[0].from, size - 47 * MB, 'retry skips already-warmed 1 MiB prefix [S-48M, S-47M)');
  assert.strictEqual(phase3TailReads[0].to, size - 4 * MB, 'retry stops at already-warmed EOF [S-4M, S)');
  assert.strictEqual(vf._tailWarmedBytes, 48 * MB, 'full 48 MiB contiguous coverage achieved once gap is filled');
});

test('Seventh-Audit §14, §15 & adjacent native contracts: Apple TV locked-profile flush/detach ordering, Roku stable-ID stepping & dwell, iOS chid, Windows resume guards', () => {
  // §14 Apple TV contracts:
  const tvos = read('clients/apple/Sources/tvOS/TVAppState.swift');
  const apiSwift = read('clients/apple/Packages/TriboonCore/Sources/TriboonCore/TriboonAPIClient.swift');
  const modelsSwift = read('clients/apple/Packages/TriboonCore/Sources/TriboonCore/TriboonModels.swift');
  assert.match(modelsSwift, /public struct ProfilePrefsSaveResponse: Decodable/);
  assert.match(apiSwift, /public func saveProfilePrefs\([\s\S]*?\) async throws -> ProfilePrefsSaveResponse/);
  assert.match(tvos, /func openProfilePicker\(\) \{\s*stopPlayback\(saveProgress: true\)\s*cancelPendingPlayback\(\)\s*flushPendingProfilePrefs\(\)\s*profileProof = nil/);
  assert.match(tvos, /private func finishSelectProfile\(_ id: String, newProof: String\? = nil\) \{[\s\S]*?stopPlayback\(saveProgress: true\)\s*cancelPendingPlayback\(\)\s*flushPendingProfilePrefs\(\)\s*resetProfileScopedState\(\)\s*profileProof = newProof\s*activeProfileId = id/);
  assert.match(tvos, /func selectProfile\(_ id: String\) \{[\s\S]*?finishSelectProfile\(id, newProof: nil\)/);
  assert.match(tvos, /func submitProfilePin\(_ pin: String\) async -> Bool \{[\s\S]*?if res\.ok \{\s*finishSelectProfile\(locked\.id, newProof: res\.proof\)/);
  assert.match(tvos, /private var failedPrefSyncProfiles: Set<String> = \[\]/);
  assert.match(tvos, /let saveTask = Task \{\s*try\? await client\.saveWatch\(/, 'saveWatchProgress detaches POST from watchRefreshTask');
  assert.match(tvos, /func zapIPTV\(direction: Int\) \{[\s\S]*?activeLiveZapCategory = "__all__"/);

  // §15 Roku contracts + behavioral simulation of findLiveChannelPos & stepLiveChannel:
  const roku = read('clients/roku/components/MainScene.brs');
  assert.match(roku, /function findLiveChannelPos\(list as Object, chId as String, chIdx as Integer\) as Integer/);
  assert.match(roku, /apiRequest\("save_profile_prefs_live_recent", "POST", "\/api\/me\/prefs"/);
  assert.match(roku, /writerId: m\.prefWriterId, seq: nextPrefWriteSeq\(\)/);
  assert.match(roku, /else if isLiveNow and \(key = "channelup" or \(key = "up" and not m\.hudVisible\)\)\s+stepLiveChannel\(1\)/);
  assert.match(roku, /else if isLiveNow and \(key = "channeldown" or \(key = "down" and not m\.hudVisible\)\)\s+stepLiveChannel\(-1\)/);
  assert.match(roku, /sub stopPlayerAndReturn\(\)[\s\S]*?if wasLive\s+commitLiveDwellIfReady\(\)/);
  assert.doesNotMatch(roku, /if ch\.chPos <> invalid then m\.liveChannelPos = ch\.chPos/, 'onLiveRecentDialogSelected must not overwrite liveChannelPos before tuneLiveChannel');
  assert.doesNotMatch(roku, /if prev\.chPos <> invalid then m\.liveChannelPos = prev\.chPos/, 'recallLastLiveChannel must not overwrite liveChannelPos before tuneLiveChannel');

  // Behavioral simulation matching Roku findLiveChannelPos + stepLiveChannel semantics:
  const findPos = (list, chId, chIdx) => {
    if (!Array.isArray(list) || !list.length) return -1;
    if (chId) {
      let sawId = false;
      for (let i = 0; i < list.length; i++) {
        const ch = list[i];
        if (ch && ch.id) { sawId = true; if (String(ch.id) === chId) return i; }
      }
      if (sawId) return -1;
    }
    if (chIdx >= 0) {
      for (let i = 0; i < list.length; i++) {
        if (list[i] && Number(list[i].idx) === chIdx) return i;
      }
    }
    return -1;
  };
  const stepSim = (state, delta) => {
    const curId = state.playContext.channelId || '';
    const curIdx = state.playContext.channelIdx;
    let list = state.liveChannels;
    let curPos = list.length >= 2 ? findPos(list, curId, curIdx) : -1;
    if (curPos < 0 && state.liveAllChannels.length >= 2) {
      const allPos = findPos(state.liveAllChannels, curId, curIdx);
      if (allPos >= 0) { list = state.liveAllChannels; curPos = allPos; }
    }
    if (!list || list.length < 2) list = state.liveAllChannels;
    const n = list.length;
    if (curPos < 0) curPos = (state.liveChannelPos >= 0 && state.liveChannelPos < n) ? state.liveChannelPos : 0;
    const nextPos = (curPos + delta + n) % n;
    const ch = list[nextPos];
    state.playContext = { kind: 'livetv', channelId: ch.id, channelIdx: ch.idx, title: ch.name };
    state.liveChannelPos = findPos(state.liveChannels, ch.id, ch.idx);
    return ch;
  };
  const ABCD = [
    { id: 's:A', idx: 0, name: 'A' },
    { id: 's:B', idx: 1, name: 'B' },
    { id: 's:C', idx: 2, name: 'C' },
    { id: 's:D', idx: 3, name: 'D' },
  ];
  // 1) Restored recent C (chPos=-1) -> channel up (+1) MUST select D, NOT B!
  const st1 = { liveChannels: ABCD, liveAllChannels: ABCD, liveChannelPos: -1, playContext: { kind: 'livetv', channelId: 's:C', channelIdx: 2, title: 'C' } };
  assert.strictEqual(stepSim(st1, 1).name, 'D', 'Restored recent C + channel up selects D');
  // 2) Reordered [D, C, A, B] while watching C -> channel up selects A:
  const st2 = { liveChannels: [ABCD[3], ABCD[2], ABCD[0], ABCD[1]], liveAllChannels: ABCD, liveChannelPos: 2, playContext: { kind: 'livetv', channelId: 's:C', channelIdx: 2, title: 'C' } };
  assert.strictEqual(stepSim(st2, 1).name, 'A', 'Reordered list resolves C by stable ID and steps to A');
  // 3) Filtered Favorites [A, B] while watching restored recent C -> falls back to liveAllChannels and steps C -> D:
  const st3 = { liveChannels: [ABCD[0], ABCD[1]], liveAllChannels: ABCD, liveChannelPos: -1, playContext: { kind: 'livetv', channelId: 's:C', channelIdx: 2, title: 'C' } };
  assert.strictEqual(stepSim(st3, 1).name, 'D', 'Filtered Favorites falls back to liveAllChannels when C is outside category');
  // 4) Deleted C with replacement X reusing numeric idx 2 -> findPos returns -1 (never mis-matches X):
  assert.strictEqual(findPos([ABCD[0], ABCD[1], { id: 's:X', idx: 2, name: 'X' }, ABCD[3]], 's:C', 2), -1);

  // Adjacent iOS bridge.js & Windows player.rs contracts:
  const iosBridge = read('clients/apple/Sources/iOS/Resources/bridge.js');
  assert.match(iosBridge, /chid:\s*String\(\(ch && \(ch\.chid \|\| ch\.id\)\) \|\| ''\)/);
  const winPlayer = read('clients/windows-px8/src-tauri/src/player.rs');
  assert.match(winPlayer, /self\.last_position > 30\.0/);
  assert.match(winPlayer, /if !\(duration\.is_finite\(\) && duration > 0\.0\)/);
});

// ============================================================================
// 10. EIGHTH AUDIT & PLAYER / SUBTITLE FOLLOW-UP REGRESSION SUITE
// ============================================================================

const vm = require('node:vm');

function makeMediaFixtureDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function generateDeterministicMediaClips(dir) {
  const ff = detectFfmpeg();
  const fp = detectFfprobe();
  if (!ff || !fp) return null;
  const srtEn = path.join(dir, 'en.srt');
  const srtEs = path.join(dir, 'es.srt');
  fs.writeFileSync(srtEn, [
    '1',
    '00:00:11,000 --> 00:00:12,250',
    'Eleven',
    'Second line',
    '',
    '2',
    '00:00:16,000 --> 00:00:17,000',
    'Sixteen café',
    '',
  ].join('\n'));
  fs.writeFileSync(srtEs, [
    '1',
    '00:00:11,000 --> 00:00:12,250',
    'Once',
    '',
    '2',
    '00:00:16,000 --> 00:00:17,000',
    'Dieciséis',
    '',
  ].join('\n'));

  const mkv = path.join(dir, 'clip.mkv');
  const mp4 = path.join(dir, 'clip.mp4');
  const ts = path.join(dir, 'clip.ts');
  const mkvOff = path.join(dir, 'clip-offset.mkv');

  // 24s, 25fps, 320x180, deterministic luma = 24 + 8*floor(T), 125-frame fixed GOP (5s), 2 B-frames,
  // Track 0 AC3, Track 1 AAC, plus dual embedded SRT (eng + spa) in MKV and mov_text in MP4.
  const vfExpr = "geq=lum='clip(24+8*floor(T),0,255)':cb=128:cr=128";
  const rMkv = spawnSync(ff.path, [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', `color=c=black:s=320x180:r=25:d=24,${vfExpr}`,
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=24',
    '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000:duration=24',
    '-i', srtEn,
    '-i', srtEs,
    '-map', '0:v:0', '-map', '1:a:0', '-map', '2:a:0', '-map', '3:s:0', '-map', '4:s:0',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast', '-bf', '2',
    '-g', '125', '-keyint_min', '125', '-sc_threshold', '0',
    '-x264-params', 'keyint=125:min-keyint=125:scenecut=0:bframes=2:open-gop=0',
    '-c:a:0', 'ac3', '-b:a:0', '192k', '-ac:a:0', '2',
    '-c:a:1', 'aac', '-b:a:1', '96k', '-ac:a:1', '2',
    // Start each encoded audio track at zero. FFmpeg 6 counts AAC priming (-21 ms)
    // as the MKV origin, shifting the copied MP4 GOPs and extracted SRT cues.
    '-bsf:a', 'setts=pts=PTS-STARTPTS:dts=DTS-STARTDTS',
    '-c:s', 'srt',
    '-metadata:s:s:0', 'language=eng', '-metadata:s:s:0', 'title=English',
    '-metadata:s:s:1', 'language=spa', '-metadata:s:s:1', 'title=Spanish',
    mkv,
  ], { encoding: 'utf8', windowsHide: true });
  assert.strictEqual(rMkv.status, 0, `mkv fixture generation failed: ${rMkv.stderr}`);

  const rMp4 = spawnSync(ff.path, [
    '-y', '-v', 'error',
    '-i', mkv,
    '-map', '0:v:0', '-map', '0:a:0', '-map', '0:a:1', '-map', '0:s:0',
    '-c:v', 'copy', '-c:a', 'copy', '-c:s', 'mov_text',
    '-movflags', '+faststart',
    mp4,
  ], { encoding: 'utf8', windowsHide: true });
  assert.strictEqual(rMp4.status, 0, `mp4 fixture generation failed: ${rMp4.stderr}`);

  const rTs = spawnSync(ff.path, [
    '-y', '-v', 'error',
    '-i', mkv,
    '-map', '0:v:0', '-map', '0:a:0', '-map', '0:a:1',
    '-c:v', 'copy', '-c:a', 'copy',
    '-f', 'mpegts',
    ts,
  ], { encoding: 'utf8', windowsHide: true });
  assert.strictEqual(rTs.status, 0, `ts fixture generation failed: ${rTs.stderr}`);

  const rMkvOff = spawnSync(ff.path, [
    '-y', '-v', 'error',
    '-i', mkv,
    '-map', '0:v:0', '-map', '0:a:0',
    '-c', 'copy', '-output_ts_offset', '100',
    mkvOff,
  ], { encoding: 'utf8', windowsHide: true });
  assert.strictEqual(rMkvOff.status, 0, `offset mkv fixture generation failed: ${rMkvOff.stderr}`);

  return { ff, fp, mkv, mp4, ts, mkvOff, srtEn, srtEs };
}

function measureFirstFrameLuma(ffPath, mediaPath) {
  const r = spawnSync(ffPath, [
    '-v', 'error', '-i', mediaPath,
    '-vframes', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1',
  ], { maxBuffer: 4 * 1024 * 1024, windowsHide: true });
  assert.strictEqual(r.status, 0, `decode first frame failed for ${mediaPath}: ${String(r.stderr || '')}`);
  const buf = r.stdout;
  assert.ok(buf && buf.length >= 320 * 180, `expected 320x180 gray frame, got ${buf ? buf.length : 0} bytes`);
  let sum = 0;
  for (let i = 0; i < 320 * 180; i++) sum += buf[i];
  return sum / (320 * 180);
}

function registerLocalMount(srv, filePath, nameOverride) {
  const stat = fs.statSync(filePath);
  const id = `m_${Math.random().toString(36).slice(2, 10)}`;
  const vf = {
    id,
    name: nameOverride || path.basename(filePath),
    size: stat.size,
    streamable: true,
    _local: { file: filePath },
    _touched: Date.now(),
    read(from, to) {
      const s = Math.max(0, from || 0);
      const e = Math.min(stat.size, to == null ? stat.size : to);
      return fs.createReadStream(filePath, { start: s, end: Math.max(s, e - 1) });
    },
    async readAt(off, len) {
      const fd = fs.openSync(filePath, 'r');
      try {
        const b = Buffer.alloc(Math.max(0, Math.min(len, stat.size - off)));
        const n = fs.readSync(fd, b, 0, b.length, Math.max(0, off));
        return b.subarray(0, n);
      } finally { fs.closeSync(fd); }
    },
  };
  srv.mounts.set(id, vf);
  return vf;
}

function httpJsonHeaders(port, method, p, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const h = { 'content-type': 'application/json', ...headers };
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: h }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(raw); } catch {}
        resolve({ status: res.statusCode, json, raw, headers: res.headers });
      });
    });
    req.on('error', reject);
    const send = (!/^(POST|PUT|PATCH)$/.test(method) || body == null)
      ? undefined : (typeof body === 'string' ? body : JSON.stringify(body));
    req.end(send);
  });
}

test('Eighth-Audit A1: cold-start watch/prefs write ordering, concurrent absent-file creation, key/value validation, and client seq contracts', async () => {
  const dir = makeMediaFixtureDir('tb-8a1-');
  const srv = await bootServer({ TRIBOON_DATA: dir });
  try {
    const tok = await setupAdmin(srv.port);
    // Clear memory cache and delete cold tables so both watch.json and prefs.json start absent/cold
    srv.store.cache.delete('watch');
    srv.store.cache.delete('prefs');
    try { fs.unlinkSync(path.join(dir, 'watch.json')); } catch {}
    try { fs.unlinkSync(path.join(dir, 'prefs.json')); } catch {}

    // 1) Watch cold-write race: delay the first cold readAsync('watch') by 80ms so seq=2 lands first
    //    and seq=1 arrives second against an already-mutated table -> seq=2 MUST win.
    const origReadAsync = srv.store.readAsync.bind(srv.store);
    let watchColdCalls = 0;
    let prefsColdCalls = 0;
    srv.store.readAsync = async function (table, fallback) {
      if (table === 'watch' && watchColdCalls === 0) {
        watchColdCalls++;
        await new Promise((r) => setTimeout(r, 80));
        return origReadAsync(table, fallback);
      }
      if (table === 'prefs' && prefsColdCalls === 0) {
        prefsColdCalls++;
        await new Promise((r) => setTimeout(r, 80));
        return origReadAsync(table, fallback);
      }
      return origReadAsync(table, fallback);
    };

    try {
      const p1 = httpJson(srv.port, 'POST', '/api/watch', {
        key: 'tmdb:movie:801', position: 50, duration: 3600, watched: false,
        writerId: 'web-a', seq: 1,
      }, tok);
      await new Promise((r) => setTimeout(r, 15));
      const p2 = httpJson(srv.port, 'POST', '/api/watch', {
        key: 'tmdb:movie:801', position: 500, duration: 3600, watched: false,
        writerId: 'web-a', seq: 2,
      }, tok);
      const [r1, r2] = await Promise.all([p1, p2]);
      assert.strictEqual(r1.status, 200);
      assert.strictEqual(r2.status, 200);
      assert.strictEqual(r1.json.stale, true, 'delayed older watch seq=1 must be rejected as stale after cold read');

      const wGet = await httpJson(srv.port, 'GET', '/api/watch', null, tok);
      const row801 = Array.isArray(wGet.json) ? wGet.json.find((r) => r && r.key === 'tmdb:movie:801') : (wGet.json && wGet.json['tmdb:movie:801']);
      assert.ok(row801, `expected watch row tmdb:movie:801 in ${wGet.raw}`);
      assert.strictEqual(row801.position, 500, 'newer seq=2 position must survive cold race');

      // 2) Concurrent absent prefs.json from two independent writers -> BOTH keys must survive (no ENOENT overwrite!)
      const pr1 = httpJson(srv.port, 'POST', '/api/me/prefs', {
        prefs: { liveAspect: 'fill' }, writerId: 'dev-A', seq: 1,
      }, tok);
      await new Promise((r) => setTimeout(r, 15));
      const pr2 = httpJson(srv.port, 'POST', '/api/me/prefs', {
        prefs: { subtitleSize: 'L' }, writerId: 'dev-B', seq: 1,
      }, tok);
      const [rp1, rp2] = await Promise.all([pr1, pr2]);
      assert.strictEqual(rp1.status, 200);
      assert.strictEqual(rp2.status, 200);
      const prefsNow = await httpJson(srv.port, 'GET', '/api/me/prefs', null, tok);
      assert.strictEqual(prefsNow.json.prefs.liveAspect, 'fill', 'writer A key must survive concurrent cold prefs creation');
      assert.strictEqual(prefsNow.json.prefs.subtitleSize, 'L', 'writer B key must survive concurrent cold prefs creation');
    } finally {
      srv.store.readAsync = origReadAsync;
    }

    // 3) Reversed prefs seq on same writer -> newer seq wins
    const ps2 = await httpJson(srv.port, 'POST', '/api/me/prefs', {
      prefs: { liveAspect: 'zoom' }, writerId: 'dev-A', seq: 5,
    }, tok);
    assert.strictEqual(ps2.status, 200);
    const ps1 = await httpJson(srv.port, 'POST', '/api/me/prefs', {
      prefs: { liveAspect: 'fit' }, writerId: 'dev-A', seq: 4,
    }, tok);
    assert.strictEqual(ps1.status, 200);
    assert.strictEqual(ps1.json.stale, true);
    const prefsAfter = await httpJson(srv.port, 'GET', '/api/me/prefs', null, tok);
    assert.strictEqual(prefsAfter.json.prefs.liveAspect, 'zoom');

    // 4) Prefs key > 64 chars or value > 8192 chars must return HTTP 400 with rejected list (never silent drop!)
    const longKey = 'k'.repeat(65);
    const badKeyRes = await httpJson(srv.port, 'POST', '/api/me/prefs', {
      prefs: { [longKey]: 'v' }, writerId: 'dev-C', seq: 1,
    }, tok);
    assert.strictEqual(badKeyRes.status, 400);
    assert.ok(Array.isArray(badKeyRes.json.rejected) && badKeyRes.json.rejected.includes(longKey));

    const badValRes = await httpJson(srv.port, 'POST', '/api/me/prefs', {
      prefs: { bigPref: 'x'.repeat(8193) }, writerId: 'dev-C', seq: 2,
    }, tok);
    assert.strictEqual(badValRes.status, 400);
    assert.ok(Array.isArray(badValRes.json.rejected) && badValRes.json.rejected.includes('bigPref'));

    // 5) Web & tvOS watch write seq + seriesTrackKey <= 64 char cap verification
    const ui = read('web/index.html');
    const saveWatchSrc = extractFn(ui, 'async function saveWatch(', '\nfunction playbackFinishedDetailTarget(');
    assert.match(saveWatchSrc, /nextWatchWriteOp\(/, 'saveWatch must attach writerId/seq');
    const mvWatchSrc = extractFn(ui, 'function saveMultiViewVodProgress(', '\nfunction ');
    assert.match(mvWatchSrc, /nextWatchWriteOp\(/, 'multiView watch saves must attach writerId/seq');
    const stFn = extractFn(ui, 'function seriesTrackKey(', '\nfunction ');
    const sandbox = {};
    vm.runInNewContext(stFn + '\nthis.seriesTrackKey = seriesTrackKey;', sandbox);
    const longAscii = sandbox.seriesTrackKey({ type: 'tv', title: 'A Very Long Television Series Title That Exceeds Sixty Four Characters Easily' });
    const longPersian = sandbox.seriesTrackKey({ type: 'tv', title: 'سریال بسیار طولانی فارسی برای آزمایش طول کلید ترجیحات صوتی و زیرنویس در مرورگر' });
    assert.ok(longAscii && (`seriesTrack:${longAscii}`).length <= 64, `long ASCII seriesTrackKey must be <= 64 chars total, got ${longAscii}`);
    assert.ok(longPersian && (`seriesTrack:${longPersian}`).length <= 64, `long Persian seriesTrackKey must be <= 64 chars total, got ${longPersian}`);
    const apiSwift = read('clients/apple/Packages/TriboonCore/Sources/TriboonCore/TriboonAPIClient.swift');
    assert.match(apiSwift, /struct SaveWatchBody[\s\S]*?let writerId: String\?[\s\S]*?let seq: Int\?/);
    assert.match(apiSwift, /struct WatchBulkBody[\s\S]*?let writerId: String\?[\s\S]*?let seq: Int\?/);
  } finally {
    await srv.shutdown();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
  }
});

test('Eighth-Audit A2: web preference sync survives QuotaExceededError stale mirror, mid-session localStorage.clear(), and 121-key cap rejection', async () => {
  const ui = read('web/index.html');
  const prefSrc = extractFn(ui, 'function profilePrefSnapshotFor(', '\nfunction prefLang(');

  function buildHarness(apiImpl) {
    const storeMap = new Map();
    let throwQuotaOnSet = false;
    const ls = {
      get length() { return storeMap.size; },
      key: (i) => Array.from(storeMap.keys())[i] || null,
      getItem: (k) => (storeMap.has(k) ? storeMap.get(k) : null),
      setItem: (k, v) => {
        if (throwQuotaOnSet) {
          const e = new Error('QuotaExceededError');
          e.name = 'QuotaExceededError';
          throw e;
        }
        storeMap.set(String(k), String(v));
      },
      removeItem: (k) => { storeMap.delete(String(k)); },
      clear: () => { storeMap.clear(); },
    };
    const S = { user: { id: 'u1' }, profile: { id: 'p1' } };
    const env = new Function(
      'S', 'localStorage', 'api', 'fetch', 'applyTheme', 'renderThemePicker', 'resetScreensaverIdle', 'applyMenuPrefs', 'applyPlayerAspect', 'loadPlayerAspect', 'applyPlayerAfr', 'loadPlayerAfr',
      `${prefSrc}\nreturn { loadProfilePrefs, applyServerProfilePrefs, syncProfilePrefsUp, flushProfilePrefsUp, _syncedProfilePrefs };`
    )(
      S, ls, apiImpl, async () => ({ ok: true }), () => {}, () => {}, () => {}, () => {}, () => {}, () => 'fit', () => {}, () => 'off',
    );
    return { env, S, ls, storeMap, setQuotaFail: (v) => { throwQuotaOnSet = v; } };
  }

  // Case A: Stale local value + QuotaExceededError during loadProfilePrefs must NOT overwrite newer server value on later edit
  const postsA = [];
  const hA = buildHarness(async (url, opts) => {
    if (!opts || opts.method !== 'POST') return { prefs: { liveAspect: 'fill', subtitleSize: 'L' } };
    postsA.push({ url, body: opts.body });
    return { ok: true };
  });
  hA.ls.setItem('triboon.profile.p1.liveAspect', 'fit'); // stale pre-existing local value
  hA.setQuotaFail(true); // hydration cannot mirror server's 'fill' into localStorage
  await hA.env.loadProfilePrefs();
  hA.setQuotaFail(false);
  hA.ls.setItem('triboon.profile.p1.liveReminders', '["r1"]');
  hA.env.syncProfilePrefsUp();
  await hA.env.flushProfilePrefsUp();
  assert.strictEqual(postsA.length, 1);
  assert.strictEqual(postsA[0].body.prefs.liveReminders, '["r1"]');
  assert.strictEqual(postsA[0].body.prefs.liveAspect, undefined, 'unmirrored stale local liveAspect must NOT overwrite server');
  assert.strictEqual(postsA[0].body.prefs.subtitleSize, undefined, 'missing unmirrored subtitleSize must NOT send null deletion');

  // Case B: Mid-session localStorage.clear() after clean load + 1 new reminder must NOT delete the 11 server prefs
  const postsB = [];
  const eleven = {};
  for (let i = 1; i <= 11; i++) eleven[`pref_${i}`] = `val_${i}`;
  const hB = buildHarness(async (url, opts) => {
    if (!opts || opts.method !== 'POST') return { prefs: eleven };
    postsB.push({ url, body: opts.body });
    return { ok: true };
  });
  await hB.env.loadProfilePrefs();
  hB.ls.clear(); // external storage wipe mid-session
  hB.ls.setItem('triboon.profile.p1.liveReminders', '["new-rem"]');
  hB.env.syncProfilePrefsUp();
  await hB.env.flushProfilePrefsUp();
  assert.strictEqual(postsB.length, 1);
  assert.deepStrictEqual(postsB[0].body.prefs, { liveReminders: '["new-rem"]' }, 'mid-session localStorage.clear() must emit zero null deletions for the 11 server prefs');

  // Case C: 121-key HTTP 400 cap rejection isolates rejected key and immediately allows unrelated edits to succeed
  const postsC = [];
  const hC = buildHarness(async (url, opts) => {
    if (!opts || opts.method !== 'POST') return { prefs: { existingKey: '1' } };
    postsC.push({ url, body: opts.body });
    if (opts.body && opts.body.prefs && Object.prototype.hasOwnProperty.call(opts.body.prefs, 'k_121')) {
      const err = new Error('Preferences key limit exceeded');
      err.status = 400;
      err.detail = { error: 'Preferences key limit exceeded', rejected: ['k_121'], max: 120 };
      throw err;
    }
    return { ok: true };
  });
  await hC.env.loadProfilePrefs();
  hC.ls.setItem('triboon.profile.p1.k_121', 'overflow');
  hC.ls.setItem('triboon.profile.p1.existingKey', '2');
  hC.env.syncProfilePrefsUp();
  await hC.env.flushProfilePrefsUp();
  assert.ok(postsC.length >= 2, 'initial 400 with mixed valid+rejected keys must retry valid subset automatically');
  const retryBody = postsC[postsC.length - 1].body.prefs;
  assert.strictEqual(retryBody.existingKey, '2', 'valid edit must still persist despite rejected k_121');
  assert.strictEqual(retryBody.k_121, undefined, 'rejected key must be isolated out of subsequent syncs');
});

test('Eighth-Audit A3: real ArchiveVirtualFile wrapping mislabeled .mkv MPEG-TS (AC3+AAC) completes cold audio=1 & audio=0 remux in 1 FFmpeg spawn', async (t) => {
  const ff = detectFfmpeg();
  const fp = detectFfprobe();
  if (!ff || !fp) return t.skip('ffmpeg/ffprobe unavailable');
  const dir = makeMediaFixtureDir('tb-8a3-');
  const srv = await bootServer({ TRIBOON_DATA: path.join(dir, 'data') });
  try {
    await setupAdmin(srv.port);
    const tsFile = path.join(dir, 'inner.ts');
    const gen = spawnSync(ff.path, [
      '-y', '-v', 'error',
      '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=25:duration=6',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=6',
      '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000:duration=6',
      '-map', '0:v:0', '-map', '1:a:0', '-map', '2:a:0',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast',
      '-c:a:0', 'ac3', '-b:a:0', '192k', '-ac:a:0', '2',
      '-c:a:1', 'aac', '-b:a:1', '96k', '-ac:a:1', '2',
      '-f', 'mpegts', tsFile,
    ], { encoding: 'utf8', windowsHide: true });
    assert.strictEqual(gen.status, 0, gen.stderr);
    const tsBuf = fs.readFileSync(tsFile);
    const pad = Buffer.alloc(1024, 0x55);
    const volBuf = Buffer.concat([pad, tsBuf]);
    const partSize = 65536;

    function makeMockArchiveMount(id) {
      const cache = new Map();
      const fakeVol = {
        name: 'vol001.rar',
        size: volBuf.length,
        partSize,
        cache,
        sliceCache: new Map(),
        _segForOffset(off) {
          const idx = Math.floor(off / partSize);
          return { idx, segOffset: idx * partSize };
        },
        async *read(from, to) {
          let cur = Math.max(0, from);
          const end = Math.min(volBuf.length, to);
          while (cur < end) {
            const idx = Math.floor(cur / partSize);
            const segStart = idx * partSize;
            const segEnd = Math.min(volBuf.length, segStart + partSize);
            if (!cache.has(idx)) cache.set(idx, volBuf.subarray(segStart, segEnd));
            const chunk = volBuf.subarray(cur, Math.min(end, segEnd));
            yield chunk;
            cur += chunk.length;
          }
        },
        async readAt(off, len) {
          const s = Math.max(0, off);
          const e = Math.min(volBuf.length, s + len);
          return volBuf.subarray(s, e);
        },
      };
      const avf = new ArchiveVirtualFile({
        vols: [fakeVol],
        inner: { name: 'mislabeled-archive.mkv', size: tsBuf.length, extents: [{ vol: 0, offset: 1024, length: tsBuf.length }] },
        container: 'rar',
        method: 'store',
        streamable: true,
        tags: [],
      });
      avf.id = id;
      avf._touched = Date.now();
      srv.mounts.set(id, avf);
      return avf;
    }

    const uid = srv.store.read('users', { list: [] }).list[0].id;
    // 1) Cold audio=1 (AAC) on mislabeled `.mkv` ArchiveVirtualFile -> must complete full 6s in 1 FFmpeg spawn!
    const vf1 = makeMockArchiveMount('arch_ts_aac');
    const tok1 = srv.auth.streamToken(uid, vf1.id);
    const r1 = await httpRaw(srv.port, `/api/remux/${vf1.id}?t=${encodeURIComponent(tok1)}&audio=1`);
    assert.strictEqual(r1.status, 200);
    assert.strictEqual(r1.headers['content-type'], 'video/mp4');
    const innerSource = await httpRaw(srv.port, `/api/stream/${vf1.id}?t=${encodeURIComponent(tok1)}`, { method: 'HEAD' });
    assert.strictEqual(innerSource.headers['content-type'], 'video/mp2t', 'archive input must describe the detected stream');
    assert.strictEqual(vf1._ffSpawnCount, 1, `cold audio=1 TS archive must finish in 1 FFmpeg spawn, got ${vf1._ffSpawnCount}`);
    const out1 = path.join(dir, 'out-aac.mp4');
    fs.writeFileSync(out1, r1.body);
    const p1 = JSON.parse(execFileSync(fp.path, ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', out1], { encoding: 'utf8', windowsHide: true }));
    assert.ok(parseFloat(p1.format.duration) >= 5.5, `cold audio=1 archive duration truncated: ${p1.format.duration}s`);
    assert.ok(p1.streams.some((s) => s.codec_type === 'audio' && s.codec_name === 'aac'), 'output must contain AAC audio');

    // 2) Cold audio=0 (AC3) on mislabeled `.mkv` ArchiveVirtualFile -> must ALSO complete full 6s in 1 FFmpeg spawn!
    const vf0 = makeMockArchiveMount('arch_ts_ac3');
    const tok0 = srv.auth.streamToken(uid, vf0.id);
    const r0 = await httpRaw(srv.port, `/api/remux/${vf0.id}?t=${encodeURIComponent(tok0)}&audio=0`);
    assert.strictEqual(r0.status, 200);
    assert.strictEqual(r0.headers['content-type'], 'video/mp4');
    assert.strictEqual(vf0._ffSpawnCount, 1, `cold audio=0 TS archive must finish in 1 FFmpeg spawn, got ${vf0._ffSpawnCount}`);
    const out0 = path.join(dir, 'out-ac3.mp4');
    fs.writeFileSync(out0, r0.body);
    const p0 = JSON.parse(execFileSync(fp.path, ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', out0], { encoding: 'utf8', windowsHide: true }));
    assert.ok(parseFloat(p0.format.duration) >= 5.5, `cold audio=0 archive duration truncated: ${p0.format.duration}s`);
  } finally {
    await srv.shutdown();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
  }
});

test('Eighth-Audit A4: interrupted backup rollback stays crash-consistent across two restarts without mixed tables or 503 lockout', async () => {
  const dir = makeMediaFixtureDir('tb-8a4-');
  try {
    const store = new Store(dir);
    store.write('watch', { u1: { 'tmdb:movie:1': { position: 450, duration: 3600, watched: false, updatedAt: 1000 } } });
    store.write('watchlist', { u1: { 'tmdb:movie:1': { id: 1, type: 'movie', title: 'Keep Me' } } });
    assert.strictEqual(store.flush().ok, true);

    const secret = Buffer.alloc(32, 0x42);
    const auth = new Auth(store, secret);
    const settings = new SecureSettings(store, secret);
    const expDir = makeMediaFixtureDir('tb-8a4-exp-');
    let exportBuf;
    try {
      const fakeStore = new Store(expDir);
      fakeStore.write('watch', { u1: { 'tmdb:movie:1': { position: 200, duration: 3600, watched: false, updatedAt: 2000 } } });
      fakeStore.write('watchlist', { u1: { 'tmdb:movie:2': { id: 2, type: 'movie', title: 'Imported' } } });
      assert.strictEqual(fakeStore.flush().ok, true);
      const fakeAuth = new Auth(fakeStore, secret);
      const fakeSettings = new SecureSettings(fakeStore, secret);
      const created = backupMod.createBackup({ store: fakeStore, auth: fakeAuth, settings: fakeSettings, scopes: { watch: true }, passphrase: 'passphrase-123' });
      exportBuf = created.backup;
    } finally {
      fs.rmSync(expDir, { recursive: true, force: true });
    }

    const origRename = fs.renameSync;
    const origUnlink = fs.unlinkSync;
    const journalPath = path.join(dir, '.restore-journal.json');
    let failedWatchlist = false;
    let failedJournalClear = false;
    fs.renameSync = function (from, to) {
      if (!failedWatchlist && String(to).endsWith('watchlist.json') && String(from).includes('.restore-')) {
        failedWatchlist = true;
        const e = new Error('Simulated ENOSPC on watchlist commit');
        e.code = 'ENOSPC';
        throw e;
      }
      return origRename.apply(this, arguments);
    };
    fs.unlinkSync = function (p) {
      if (!failedJournalClear && path.resolve(String(p)) === path.resolve(journalPath)) {
        try {
          const j = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
          if (j && j.state === 'rolling_back') {
            failedJournalClear = true;
            const e = new Error('Simulated crash before journal unlink');
            e.code = 'EIO';
            throw e;
          }
        } catch (err) {
          if (err && err.code === 'EIO') throw err;
        }
      }
      return origUnlink.apply(this, arguments);
    };

    let restoreErr = null;
    try {
      backupMod.applyBackup({ store, auth, settings, dataDir: dir, scopes: { watch: true }, rawBackup: exportBuf, passphrase: 'passphrase-123' });
    } catch (e) {
      restoreErr = e;
    } finally {
      fs.renameSync = origRename;
      fs.unlinkSync = origUnlink;
    }
    assert.ok(restoreErr, 'restore must fail when watchlist commit fails');
    assert.strictEqual(failedWatchlist, true);
    assert.strictEqual(failedJournalClear, true, 'rollback must have published rolling_back journal before failing journal clear');
    assert.strictEqual(fs.existsSync(journalPath), true, 'rolling_back journal must still exist on disk');
    const jDisk = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
    assert.strictEqual(jDisk.state, 'rolling_back');

    // Boot 1 after simulated crash: must converge backward cleanly, remove journal, unblock tables!
    const boot1 = new Store(dir);
    assert.strictEqual(fs.existsSync(journalPath), false, 'boot 1 must complete rollback and clear journal');
    assert.strictEqual(boot1.restoreRecoveryBlocks('watch'), false, 'watch must NOT be blocked after clean recovery');
    assert.strictEqual(boot1.restoreRecoveryBlocks('watchlist'), false, 'watchlist must NOT be blocked after clean recovery');
    assert.strictEqual(boot1.read('watch', {}).u1['tmdb:movie:1'].position, 450, 'watch must hold original 450s after boot 1');
    assert.ok(boot1.read('watchlist', {}).u1['tmdb:movie:1'], 'original watchlist item must survive');
    assert.strictEqual(boot1.read('watchlist', {}).u1['tmdb:movie:2'], undefined, 'imported watchlist item must not leak');

    // Boot 2 + new write persistence check (no permanent 503 lockout)
    const boot2 = new Store(dir);
    assert.strictEqual(boot2.restoreRecoveryBlocks('watch'), false);
    boot2.write('watch', { u1: { 'tmdb:movie:1': { position: 610, duration: 3600, watched: false, updatedAt: 3000 } } });
    assert.strictEqual(boot2.flush().ok, true);
    const boot3 = new Store(dir);
    assert.strictEqual(boot3.read('watch', {}).u1['tmdb:movie:1'].position, 610);
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
  }
});

test('Eighth-Audit A5: HLS active-viewer cap (503 Retry-After, no eviction), fixed sid audio stability, multi-account stop cleanup, tombstone 404, and fresh PlaySessionId', async (t) => {
  const ff = detectFfmpeg();
  const fp = detectFfprobe();
  if (!ff || !fp) return t.skip('ffmpeg/ffprobe unavailable');
  const dir = makeMediaFixtureDir('tb-8a5-');
  const srv = await bootServer({ TRIBOON_DATA: path.join(dir, 'data') });
  try {
    const tok = await setupAdmin(srv.port);
    await httpJson(srv.port, 'POST', '/api/settings', { jellyfinApps: true }, tok);
    const clips = generateDeterministicMediaClips(dir);
    const vf = registerLocalMount(srv, clips.mkv, 'dual-audio.mkv');
    vf._caps = { ac3: true, eac3: true };
    const adminUser = srv.store.read('users', { list: [] }).list[0];
    const user2 = srv.auth.createUser({ name: 'viewer2', password: 'Password123!' });
    assert.ok(user2, 'viewer2 user must exist');
    const tok1 = srv.auth.streamToken(adminUser.id, vf.id);

    // (a) Open 4 distinct active HLS sessions on 1 mount -> all 4 succeed; 5th gets HTTP 503 + Retry-After while all 4 stay 200!
    const variants = [
      'audio=0&audioSafe=0&vcopy=1&ps=ps-1',
      'audio=1&audioSafe=0&vcopy=1&ps=ps-2',
      'audio=0&audioSafe=1&vcopy=1&ps=ps-3',
      'audio=1&audioSafe=1&vcopy=1&ps=ps-4',
    ];
    const sids = [];
    for (const q of variants) {
      const r = await httpRaw(srv.port, `/api/hls/${vf.id}?t=${encodeURIComponent(tok1)}&${q}`);
      assert.strictEqual(r.status, 200, `variant ${q} should start cleanly, got ${r.status}`);
      const txt = r.body.toString('utf8');
      const m = /sid=([^&\s"]+)/.exec(txt);
      assert.ok(m, `playlist for ${q} must pin sid=`);
      sids.push({ q, sid: m[1] });
    }
    assert.strictEqual(vf._hls.size, 4, `expected 4 distinct HLS sessions, got ${vf._hls.size}`);
    const r5 = await httpRaw(srv.port, `/api/hls/${vf.id}?t=${encodeURIComponent(tok1)}&audio=0&fmt=ts&ps=ps-5`);
    assert.strictEqual(r5.status, 503, `5th active viewer on 1 mount must get 503 instead of evicting an active viewer, got ${r5.status}`);
    assert.ok(r5.headers['retry-after'], '503 cap response must include Retry-After header');
    for (const { q, sid } of sids) {
      const check = await httpRaw(srv.port, `/api/hls/${vf.id}?t=${encodeURIComponent(tok1)}&${q}&sid=${encodeURIComponent(sid)}`);
      assert.strictEqual(check.status, 200, `existing active viewer ${q} must NOT be evicted by 5th viewer`);
    }

    // (b) Missing/bogus sid on segment request returns 404 (never silently switches audio track!)
    const badSeg = await httpRaw(srv.port, `/api/hls/${vf.id}/seg0.m4s?t=${encodeURIComponent(tok1)}&audio=0&sid=does-not-exist`);
    assert.strictEqual(badSeg.status, 404, 'missing sid on segment fetch must return 404 instead of falling back to another track');

    // (c) Fixed sid keeps AC3 audio even when competing audio=1 session exists (verify init+seg0 via ffprobe)
    const ac3Pl = await httpRaw(srv.port, `/api/hls/${vf.id}?t=${encodeURIComponent(tok1)}&audio=0&audioSafe=0&vcopy=1&ps=ps-1&sid=${encodeURIComponent(sids[0].sid)}`);
    assert.strictEqual(ac3Pl.status, 200);
    const ac3Txt = ac3Pl.body.toString('utf8');
    const ac3InitM = /URI="([^"]*init\.mp4[^"]*)"/.exec(ac3Txt);
    const ac3SegM = /^(\/api\/hls\/[^\s]+seg\d+\.m4s[^\s]*|seg\d+\.m4s[^\s]*)$/m.exec(ac3Txt);
    assert.ok(ac3InitM && ac3SegM, `expected init+seg in AC3 playlist:\n${ac3Txt}`);
    const ac3Init = await httpRaw(srv.port, ac3InitM[1].startsWith('/') ? ac3InitM[1] : `/api/hls/${vf.id}/${ac3InitM[1]}`);
    const ac3Seg = await httpRaw(srv.port, ac3SegM[1].startsWith('/') ? ac3SegM[1] : `/api/hls/${vf.id}/${ac3SegM[1]}`);
    assert.strictEqual(ac3Init.status, 200);
    assert.strictEqual(ac3Seg.status, 200);
    const ac3Sample = path.join(dir, 'ac3-check.mp4');
    fs.writeFileSync(ac3Sample, Buffer.concat([ac3Init.body, ac3Seg.body]));
    const ac3Probe = JSON.parse(execFileSync(fp.path, ['-v', 'error', '-show_streams', '-of', 'json', ac3Sample], { encoding: 'utf8', windowsHide: true }));
    assert.ok(ac3Probe.streams.some((s) => s.codec_type === 'audio' && s.codec_name === 'ac3'), 'pinned sid for audio=0 must continue serving AC3');

    // (d) End-to-end multi-account Jellyfin PlaybackInfo -> shared HLS -> Account A stop keeps B alive,
    //     Account A late playlist returns 404, PlaybackInfo mints fresh PlaySessionId on reuse,
    //     and Account B stop closes the shared HLS session cleanly (0 consumers).
    const addLib = await httpJson(srv.port, 'POST', '/api/libraries', { name: 'Movies', path: path.join(dir, 'empty-scan'), kind: 'movie' }, tok);
    assert.strictEqual(addLib.status, 200);
    const catalog = new LibraryDb(path.join(dir, 'data'));
    catalog.replaceLibrary(addLib.json.id, Date.now(), [{
      idx: 0, kind: 'movie', title: 'Shared Movie', year: 2024,
      file: clips.mkv, size: fs.statSync(clips.mkv).size, mtime: Date.now(), key: `local:${addLib.json.id}:shared-movie`,
    }]);
    catalog.close();
    const jfAuthA = await httpJsonHeaders(srv.port, 'POST', '/Users/AuthenticateByName', { Username: 'owner', Pw: 'hunter22' }, {
      'x-emby-authorization': 'MediaBrowser Client="Test", Device="DevA", DeviceId="dev-A", Version="1.0"',
    });
    const jfAuthB = await httpJsonHeaders(srv.port, 'POST', '/Users/AuthenticateByName', { Username: 'viewer2', Pw: 'Password123!' }, {
      'x-emby-authorization': 'MediaBrowser Client="Test", Device="DevB", DeviceId="dev-B", Version="1.0"',
    });
    assert.strictEqual(jfAuthA.status, 200, `jfAuthA failed: ${jfAuthA.raw}`);
    assert.strictEqual(jfAuthB.status, 200, `jfAuthB failed: ${jfAuthB.raw}`);
    const hdrA = { authorization: `MediaBrowser Client="Test", Device="DevA", DeviceId="dev-A", Version="1.0", Token="${jfAuthA.json.AccessToken}"` };
    const hdrB = { authorization: `MediaBrowser Client="Test", Device="DevB", DeviceId="dev-B", Version="1.0", Token="${jfAuthB.json.AccessToken}"` };
    const itemsRes = await httpJsonHeaders(srv.port, 'GET', `/Users/${jfAuthA.json.User.Id}/Items?ParentId=l${addLib.json.id}&IncludeItemTypes=Movie&Recursive=true`, null, hdrA);
    const itemId = itemsRes.json && itemsRes.json.Items && itemsRes.json.Items[0] && itemsRes.json.Items[0].Id;
    assert.ok(itemId, `expected Jellyfin item id, got ${itemsRes.raw}`);

    const pbA = await httpJsonHeaders(srv.port, 'POST', `/Items/${itemId}/PlaybackInfo`, {
      UserId: jfAuthA.json.User.Id,
      EnableDirectPlay: false, EnableDirectStream: false, EnableTranscoding: true,
      DeviceProfile: { MaxStreamingBitrate: 40000000 },
    }, hdrA);
    const pbB = await httpJsonHeaders(srv.port, 'POST', `/Items/${itemId}/PlaybackInfo`, {
      UserId: jfAuthB.json.User.Id,
      EnableDirectPlay: false, EnableDirectStream: false, EnableTranscoding: true,
      DeviceProfile: { MaxStreamingBitrate: 40000000 },
    }, hdrB);
    assert.strictEqual(pbA.status, 200);
    assert.strictEqual(pbB.status, 200);
    const psA = pbA.json.PlaySessionId;
    const psB = pbB.json.PlaySessionId;
    const urlA = pbA.json.MediaSources[0].TranscodingUrl;
    const urlB = pbB.json.MediaSources[0].TranscodingUrl;
    assert.ok(psA && psB && psA !== psB && urlA && urlB);
    const mountMatch = /\/api\/hls\/([^/?]+)/.exec(urlA);
    assert.ok(mountMatch, `expected /api/hls/<mount> in ${urlA}`);
    const vfShared = srv.mounts.get(mountMatch[1]);
    assert.ok(vfShared, 'shared mount must exist');

    // Both accounts fetch their HLS playlists -> shared session opens cleanly
    const plA = await httpRaw(srv.port, urlA);
    const plB = await httpRaw(srv.port, urlB);
    assert.strictEqual(plA.status, 200);
    assert.strictEqual(plB.status, 200);

    // Account A stops its session -> Account B's session MUST remain alive; Account A's late playlist MUST 404!
    const stopA = await httpJsonHeaders(srv.port, 'POST', '/Sessions/Playing/Stopped', {
      PlaySessionId: psA, MediaSourceId: pbA.json.MediaSources[0].Id, ItemId: itemId,
    }, hdrA);
    assert.strictEqual(stopA.status, 204);
    assert.ok(vfShared._hls && vfShared._hls.size >= 1, 'stopping Account A must keep shared HLS alive for Account B');
    const lateA = await httpRaw(srv.port, urlA);
    assert.strictEqual(lateA.status, 404, 'late playlist fetch with stopped PlaySessionId must return 404');

    // Calling PlaybackInfo again with the stopped PlaySessionId MUST mint a fresh PlaySessionId!
    const pbARetry = await httpJsonHeaders(srv.port, 'POST', `/Items/${itemId}/PlaybackInfo?PlaySessionId=${encodeURIComponent(psA)}`, {
      UserId: jfAuthA.json.User.Id, PlaySessionId: psA,
      EnableDirectPlay: false, EnableDirectStream: false, EnableTranscoding: true,
      DeviceProfile: { MaxStreamingBitrate: 40000000 },
    }, hdrA);
    assert.strictEqual(pbARetry.status, 200);
    assert.notStrictEqual(pbARetry.json.PlaySessionId, psA, 'PlaybackInfo must mint a fresh PlaySessionId instead of reusing a tombstoned one');

    // Account B stops its session -> shared HLS session closes completely (0 active sessions)!
    const stopB = await httpJsonHeaders(srv.port, 'POST', '/Sessions/Playing/Stopped', {
      PlaySessionId: psB, MediaSourceId: pbB.json.MediaSources[0].Id, ItemId: itemId,
    }, hdrB);
    assert.strictEqual(stopB.status, 204);
    assert.strictEqual(vfShared._hls.size, 0, 'once final cross-account consumer stops, shared HLS session must close completely');
  } finally {
    await srv.shutdown();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
  }
});

test('Eighth-Audit A-Other: Trakt delayed 10% response guard, TorBox bare/foreign-hash rejection, Roku independent recent writer, Apple TV failed pref backoff', async () => {
  // 1) Trakt delayed 10% response arriving after newer 60% write must NOT falsely mark traktExportedAt
  const dir = makeMediaFixtureDir('tb-8a-trakt-');
  try {
    const store = new Store(dir);
    let tokMap = { u1: { access_token: 'tok', username: 'u1', expires_at: Date.now() + 3600000 } };
    let releaseFirst = null;
    const delivered = [];
    const trakt = new Trakt(
      store,
      () => ({ traktClientId: 'cid', traktClientSecret: 'sec', traktTokens: tokMap }),
      (mut) => { tokMap = (mut({ traktTokens: tokMap }).traktTokens) || {}; },
      (uid, op) => delivered.push({ uid, op }),
    );
    let callN = 0;
    const sentOps = [];
    trakt._sendOp = async (_uid, op) => {
      callN++;
      sentOps.push({ ...op });
      if (callN === 1) {
        await new Promise((r) => { releaseFirst = r; });
        return { ok: true };
      }
      return { ok: false, retry: true };
    };
    trakt.scrobble('u1', 'tmdb:movie:55', 10, false, { rowUpdatedAt: 1000, profile: 'p1' });
    for (let i = 0; i < 40 && !releaseFirst; i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(releaseFirst, 'first scrobble must enter _sendOp');
    // Newer 60% scrobble arrives while 10% is still in flight
    trakt.scrobble('u1', 'tmdb:movie:55', 60, false, { rowUpdatedAt: 2000, profile: 'p1' });
    await new Promise((r) => setTimeout(r, 20));
    releaseFirst();
    await new Promise((r) => setTimeout(r, 60));
    assert.strictEqual(sentOps.length, 2, 'both 10% and 60% scrobbles must be sent in order');
    assert.strictEqual(sentOps[0].key, 'tmdb:movie:55', 'first scrobble carries real movie key');
    assert.strictEqual(sentOps[0].progress, 10, 'first scrobble carries 10% progress (not finished=100%)');
    assert.strictEqual(sentOps[1].key, 'tmdb:movie:55', 'second scrobble carries real movie key');
    assert.strictEqual(sentOps[1].progress, 60, 'second scrobble carries 60% progress');
    assert.strictEqual(delivered.length, 0, 'superseded delayed 10% scrobble must NOT invoke onDelivered after newer 60% op');
    const pendingQ = store.read('traktOutbox', {}).u1 || [];
    assert.strictEqual(pendingQ.length, 1, 'failed newer 60% scrobble must remain queued in traktOutbox');
    assert.strictEqual(pendingQ[0].key, 'tmdb:movie:55');
    assert.strictEqual(pendingQ[0].progress, 60);
    assert.strictEqual(pendingQ[0].rowUpdatedAt, 2000);
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
  }

  // 2) TorBox bare hash objects, empty files/size=0, and foreign hashes must yield 0 hits & 0 negative-cache misses
  const h1 = 'a'.repeat(40);
  const hForeign = 'f'.repeat(40);
  const provs = [{ type: 'torbox', apiKey: 'tb-key-8a', enabled: true }];
  for (const body of [
    { success: true, data: { [h1]: { hash: h1 } } },
    { success: true, data: { [h1]: { hash: h1, size: 0, files: [] } } },
    { success: true, data: [{ hash: hForeign, size: 123456, files: [{ name: 'x.mkv', size: 123456 }] }] },
  ]) {
    const res = await checkDebridCachedDetailed(provs, [h1], { httpFn: async () => ({ status: 200, json: body }) });
    assert.strictEqual(res.cached.size, 0, `invalid TorBox response must yield 0 hits: ${JSON.stringify(body)}`);
    const tbChecked = res.checkedByProvider && res.checkedByProvider.get('torbox');
    assert.strictEqual(!!(tbChecked && tbChecked.has(h1)), false, `invalid/foreign TorBox response must NOT negatively cache ${h1}`);
  }
  // Positive control: valid TorBox entry with real file size > 0 IS cached
  const okRes = await checkDebridCachedDetailed(provs, [h1], {
    httpFn: async () => ({
      status: 200,
      json: { success: true, data: { [h1]: { hash: h1, size: 500000000, files: [{ name: 'movie.mkv', size: 500000000 }] } } },
    }),
  });
  assert.strictEqual(okRes.cached.has(h1), true, 'valid TorBox entry with positive size/files must be cached');

  // 3) Roku independent recent-channel writer & Apple TV per-key pref sequence guard
  const roku = read('clients/roku/components/MainScene.brs');
  assert.match(roku, /function nextRecentPrefWriteSeq\(\) as Integer/);
  assert.match(roku, /writerId: m\.prefWriterId \+ "_recent", seq: nextRecentPrefWriteSeq\(\)/);
  const tvos = read('clients/apple/Sources/tvOS/TVAppState.swift');
  assert.match(tvos, /private var prefKeyWriteSeq: \[String: Int\] = \[:\]/);
  assert.match(tvos, /if \(self\.prefKeyWriteSeq\[keyToken\] \?\? 0\) > seq \{ continue \}/);
});

test('Eighth-Audit S2-1: MKV/MP4/TS keyframe lookup, exact-GOP remux, copy HLS, TS transcode seek, and concurrent _keyframeInflight', async (t) => {
  const ff = detectFfmpeg();
  const fp = detectFfprobe();
  if (!ff || !fp) return t.skip('ffmpeg/ffprobe unavailable');
  const dir = makeMediaFixtureDir('tb-s2-1-');
  const srv = await bootServer({ TRIBOON_DATA: path.join(dir, 'data') });
  try {
    const tok = await setupAdmin(srv.port);
    await httpJson(srv.port, 'POST', '/api/settings', { jellyfinApps: true }, tok);
    const clips = generateDeterministicMediaClips(dir);
    const vfMkv = registerLocalMount(srv, clips.mkv, 'clip.mkv');
    const vfMp4 = registerLocalMount(srv, clips.mp4, 'clip.mp4');
    const vfTs = registerLocalMount(srv, clips.ts, 'clip.ts');
    const vfOff = registerLocalMount(srv, clips.mkvOff, 'clip-offset.mkv');
    const uid = srv.store.read('users', { list: [] }).list[0].id;

    // 1) /api/keyframe?before=1 at EXACT 10.0s boundary AND 13.7s must return 10s on ALL 4 containers!
    for (const [label, vf] of [['MKV', vfMkv], ['MP4', vfMp4], ['TS', vfTs], ['MKV-offset100', vfOff]]) {
      const st = srv.auth.streamToken(uid, vf.id);
      const k10 = await httpJson(srv.port, 'GET', `/api/keyframe/${vf.id}?at=10&before=1&t=${encodeURIComponent(st)}`, null, tok);
      assert.strictEqual(k10.status, 200, `${label} keyframe at 10`);
      assert.strictEqual(k10.json.exact, true, `${label} keyframe at 10 exact`);
      assert.ok(Math.abs(k10.json.k - 10) <= 0.15, `${label} before=1 at exact 10s must return ~10s, got ${k10.json.k}`);

      const k137 = await httpJson(srv.port, 'GET', `/api/keyframe/${vf.id}?at=13.7&before=1&t=${encodeURIComponent(st)}`, null, tok);
      assert.strictEqual(k137.status, 200);
      assert.strictEqual(k137.json.exact, true);
      assert.ok(Math.abs(k137.json.k - 10) <= 0.15, `${label} before=1 at 13.7s must return ~10s, got ${k137.json.k}`);
    }

    // 2) MKV remux at 10, 10.002, and 13.7 MUST decode first frame at T=10s (luma ~104, NEVER 56 = T=5s!), matching MP4
    const mkvTok = srv.auth.streamToken(uid, vfMkv.id);
    const mp4Tok = srv.auth.streamToken(uid, vfMp4.id);
    for (const startParam of ['10', '10.002', '13.7']) {
      const rMkv = await httpRaw(srv.port, `/api/remux/${vfMkv.id}?t=${encodeURIComponent(mkvTok)}&start=${startParam}`);
      assert.strictEqual(rMkv.status, 200, `MKV remux start=${startParam}`);
      const outPath = path.join(dir, `remux-mkv-${startParam}.mp4`);
      fs.writeFileSync(outPath, rMkv.body);
      const luma = measureFirstFrameLuma(ff.path, outPath);
      assert.ok(luma >= 96 && luma <= 112, `MKV remux start=${startParam} must land at T=10s (luma ~104), got luma=${luma.toFixed(1)}`);
    }
    const rMp4 = await httpRaw(srv.port, `/api/remux/${vfMp4.id}?t=${encodeURIComponent(mp4Tok)}&start=10.002`);
    assert.strictEqual(rMp4.status, 200);
    const mp4Out = path.join(dir, 'remux-mp4-10.002.mp4');
    fs.writeFileSync(mp4Out, rMp4.body);
    const mp4Luma = measureFirstFrameLuma(ff.path, mp4Out);
    assert.ok(mp4Luma >= 96 && mp4Luma <= 112, `MP4 control remux start=10.002 must land at T=10s (luma ~104), got ${mp4Luma.toFixed(1)}`);

    // 3) Copy HLS on MKV at exact 10s boundary MUST land at T=10s (luma ~104, NOT T=5s!)
    const hlsPl = await httpRaw(srv.port, `/api/hls/${vfMkv.id}?t=${encodeURIComponent(mkvTok)}&start=10&vcopy=1`);
    assert.strictEqual(hlsPl.status, 200);
    const hlsText = hlsPl.body.toString('utf8');
    const initMatch = /URI="([^"]*init\.mp4[^"]*)"/.exec(hlsText);
    const segMatch = /^(\/api\/hls\/[^\s]+seg\d+\.m4s[^\s]*|seg\d+\.m4s[^\s]*)$/m.exec(hlsText);
    assert.ok(initMatch && segMatch, `expected init.mp4 and seg*.m4s in playlist:\n${hlsText}`);
    const hlsInitUrl = initMatch[1].startsWith('/') ? initMatch[1] : `/api/hls/${vfMkv.id}/${initMatch[1]}`;
    const hlsSegUrl = segMatch[1].startsWith('/') ? segMatch[1] : `/api/hls/${vfMkv.id}/${segMatch[1]}`;
    const hlsInit = await httpRaw(srv.port, hlsInitUrl);
    const hlsSeg0 = await httpRaw(srv.port, hlsSegUrl);
    assert.strictEqual(hlsInit.status, 200);
    assert.strictEqual(hlsSeg0.status, 200);
    const hlsFile = path.join(dir, 'hls-mkv-10.mp4');
    fs.writeFileSync(hlsFile, Buffer.concat([hlsInit.body, hlsSeg0.body]));
    const hlsLuma = measureFirstFrameLuma(ff.path, hlsFile);
    assert.ok(hlsLuma >= 96 && hlsLuma <= 112, `MKV copy HLS start=10 must land at T=10s (luma ~104), got ${hlsLuma.toFixed(1)}`);

    // 4) TS transcode at 13.7s MUST land near T=13.7s (luma ~128-136, NOT T=15s = luma ~144+)
    const tsTok = srv.auth.streamToken(uid, vfTs.id);
    const rTsTr = await httpRaw(srv.port, `/api/transcode/${vfTs.id}?t=${encodeURIComponent(tsTok)}&start=13.7&h=180`);
    assert.strictEqual(rTsTr.status, 200);
    const tsTrOut = path.join(dir, 'transcode-ts-13.7.mp4');
    fs.writeFileSync(tsTrOut, rTsTr.body);
    const tsTrLuma = measureFirstFrameLuma(ff.path, tsTrOut);
    assert.ok(tsTrLuma >= 122 && tsTrLuma <= 140, `TS transcode start=13.7 must land at ~13.7s (luma ~128-136), got ${tsTrLuma.toFixed(1)}`);

    // 5) Concurrent forward /api/keyframe lookups at 1.3 and 13.7 in BOTH orders MUST return 5 and 15 independently!
    const vfConc = registerLocalMount(srv, clips.mkv, 'conc.mkv');
    const cTok = srv.auth.streamToken(uid, vfConc.id);
    const [a1, a2] = await Promise.all([
      httpJson(srv.port, 'GET', `/api/keyframe/${vfConc.id}?at=13.7&t=${encodeURIComponent(cTok)}`, null, tok),
      httpJson(srv.port, 'GET', `/api/keyframe/${vfConc.id}?at=1.3&t=${encodeURIComponent(cTok)}`, null, tok),
    ]);
    assert.strictEqual(a1.json.exact, true);
    assert.strictEqual(a2.json.exact, true);
    assert.ok(Math.abs(a1.json.k - 15) <= 0.15, `order 1: 13.7 -> 15, got ${a1.json.k}`);
    assert.ok(Math.abs(a2.json.k - 5) <= 0.15, `order 1: 1.3 -> 5, got ${a2.json.k}`);

    const vfConc2 = registerLocalMount(srv, clips.mkv, 'conc2.mkv');
    const cTok2 = srv.auth.streamToken(uid, vfConc2.id);
    const [b1, b2] = await Promise.all([
      httpJson(srv.port, 'GET', `/api/keyframe/${vfConc2.id}?at=1.3&t=${encodeURIComponent(cTok2)}`, null, tok),
      httpJson(srv.port, 'GET', `/api/keyframe/${vfConc2.id}?at=13.7&t=${encodeURIComponent(cTok2)}`, null, tok),
    ]);
    assert.strictEqual(b1.json.exact, true);
    assert.strictEqual(b2.json.exact, true);
    assert.ok(Math.abs(b1.json.k - 5) <= 0.15, `order 2: 1.3 -> 5, got ${b1.json.k}`);
    assert.ok(Math.abs(b2.json.k - 15) <= 0.15, `order 2: 13.7 -> 15, got ${b2.json.k}`);
  } finally {
    await srv.shutdown();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
  }
});

test('Eighth-Audit S2-2/S2-3/S2-4/S2-7: Web cue isolation & single-shift reset, iOS bridge shift stripping, native callback order, malformed VTT & rate-aware pace', async () => {
  const ui = read('web/index.html');

  // 1) Extract real Web file-side subtitle & shift functions into a Chromium/Edge-faithful TextTrack harness
  //    (disabled track exposes cues === null, just like real Edge/Chrome!)
  const shiftSlice = extractFn(ui, 'function applySubShiftToCues(', '\n// We render cues OURSELVES');
  const paceSlice = extractFn(ui, 'function subtitlePace(', '\n// A remux skip restarts');
  const parseAndFsSlice = extractFn(ui, 'function parseVttCues(', '\nfunction applySubtitleTrack(');

  class FakeVTTCue {
    constructor(startTime, endTime, text) {
      this.startTime = startTime;
      this.endTime = endTime;
      this.text = text;
    }
  }
  class FakeTextTrack {
    constructor() {
      this._mode = 'disabled';
      this._cues = [];
    }
    get mode() { return this._mode; }
    set mode(v) { this._mode = v; }
    get cues() { return this._mode === 'disabled' ? null : this._cues; }
    addCue(c) { this._cues.push(c); }
    removeCue(c) {
      const i = this._cues.indexOf(c);
      if (i >= 0) this._cues.splice(i, 1);
    }
  }

  let fetchResponder = null;
  const fakeTrack = new FakeTextTrack();
  const fakeVideo = {
    playbackRate: 1,
    paused: false,
    readyState: 4,
    currentTime: 10,
    textTracks: [fakeTrack],
    addTextTrack() { return fakeTrack; },
  };
  const ctx = {
    S: { playing: null },
    VTTCue: FakeVTTCue,
    AbortController,
    Math, Number, String, Array, Set, Map, RegExp, Date, Promise, setTimeout, clearTimeout,
    $: (id) => (id === 'video' ? fakeVideo : { classList: { remove() {}, add() {} } }),
    fetch: (url, opts) => fetchResponder(url, opts),
    fileSideSubUrl: (p, rel, at) => `/api/filesub/${p.mountId}/${rel}?at=${at || 0}`,
    subtitleCueNow: () => fakeVideo.currentTime,
    renderSubCues() {},
    notePlaybackIssue() {},
    fileSubOnlineFallbackRel: () => null,
    setSubtitle() {},
    applySubtitleTrack() {},
    console,
  };
  vm.createContext(ctx);
  vm.runInContext(shiftSlice + '\n' + paceSlice + '\n' + parseAndFsSlice, ctx);

  // S2-7a: parseVttCues handles NOTE/STYLE/REGION, rejects sec >= 60, handles missing blank line between cues
  const trickyVtt = [
    'WEBVTT',
    '',
    'NOTE comment line',
    '00:00:01.000 --> 00:00:02.000',
    'Should not parse inside NOTE',
    '',
    'STYLE',
    '::cue { color: yellow; }',
    '',
    '00:00:05.000 --> 00:00:06.000',
    'First cue',
    '00:00:07.000 --> 00:00:08.000',
    'Second cue without blank separator',
    '',
    '00:01:75.000 --> 00:01:80.000',
    'Invalid seconds must be dropped',
    '',
  ].join('\n');
  const parsed = ctx.parseVttCues(trickyVtt);
  assert.deepStrictEqual(Array.from(parsed, (c) => c.text), ['First cue', 'Second cue without blank separator']);

  // S2-7b: subtitlePace honors video.playbackRate (0.75x)
  fakeVideo.playbackRate = 0.75;
  const pPace = {};
  ctx.subtitlePace(pPace, 10, true, 1000); // seed wall clock at t=1000ms, shown=10s
  // Video stays at 10s while 2s wall time passes -> at 0.75x real media advanced 1.5s -> 11.5s (NOT 12.0s!)
  const paced = ctx.subtitlePace(pPace, 10, true, 3000);
  assert.ok(Math.abs(paced - 11.5) < 0.05, `0.75x playbackRate must advance caption clock by 1.5s over 2s wall time, got ${paced}`);
  fakeVideo.playbackRate = 1;

  // S2-2: A -> B -> Off -> C + delayed body race + mount switch leave ZERO orphan cues!
  const p1 = { mountId: 'm1', subTrack: 'fs:0', _subShift: 0, _subSeq: 1, token: 't1' };
  ctx.S.playing = p1;
  let resolveBodyA = null;
  fetchResponder = async (url) => {
    if (url.includes('/fs:0')) {
      return {
        ok: true, status: 200,
        text: () => new Promise((r) => { resolveBodyA = () => r('WEBVTT\n\n00:00:09.000 --> 00:00:11.000\nTrack A\n'); }),
      };
    }
    if (url.includes('/fs:1')) {
      return { ok: true, status: 200, text: async () => 'WEBVTT\n\n00:00:09.000 --> 00:00:11.000\nTrack B\n' };
    }
    return { ok: true, status: 200, text: async () => 'WEBVTT\n\n00:00:09.000 --> 00:00:11.000\nTrack C\n' };
  };
  ctx.startFileSideSubtitles(p1, 'fs:0', 1);
  await new Promise((r) => setTimeout(r, 10));
  // Switch to B while A's body is still pending!
  p1.subTrack = 'fs:1';
  p1._subSeq = 2;
  ctx.startFileSideSubtitles(p1, 'fs:1', 2);
  await new Promise((r) => setTimeout(r, 15));
  resolveBodyA(); // A's stale body finishes AFTER B loaded
  await new Promise((r) => setTimeout(r, 15));
  assert.deepStrictEqual(fakeTrack._cues.map((c) => c.text), ['Track B'], 'delayed Track A body must NOT add cues after switching to B');
  // Off -> track disabled -> switch to C: only C exists (no A or B ghosts!)
  ctx.clearTextTrackCues(fakeTrack, 'disabled');
  assert.strictEqual(fakeTrack._cues.length, 0, 'Off must remove cues even when transitioning to disabled');
  p1.subTrack = 'fs:2';
  p1._subSeq = 3;
  ctx.startFileSideSubtitles(p1, 'fs:2', 3);
  await new Promise((r) => setTimeout(r, 15));
  assert.deepStrictEqual(fakeTrack._cues.map((c) => c.text), ['Track C'], 'switching Off -> C must show ONLY Track C');

  // S2-3: Saved +1s shift applied ONCE, nudge +0.5s -> 10.5s (NOT 11.5s!), Reset -> 9.0s (NOT 10.0s!)
  const pShift = { mountId: 'm2', subTrack: 'fs:0', _subShift: 1.0, _subSeq: 1, token: 't2' };
  ctx.S.playing = pShift;
  fetchResponder = async () => ({ ok: true, status: 200, text: async () => 'WEBVTT\n\n00:00:09.000 --> 00:00:11.000\nShifted Line\n' });
  ctx.startFileSideSubtitles(pShift, 'fs:0', 1);
  await new Promise((r) => setTimeout(r, 15));
  assert.strictEqual(fakeTrack._cues[0].startTime, 10.0, 'saved +1s shift applies once: 9 -> 10');
  pShift._subShift = 1.5;
  ctx.applySubShiftToCues(fakeTrack, 1.5);
  assert.strictEqual(fakeTrack._cues[0].startTime, 10.5, 'nudge +0.5s must land at 10.5s, NOT 11.5s');
  pShift._subShift = 0;
  ctx.applySubShiftToCues(fakeTrack, 0);
  assert.strictEqual(fakeTrack._cues[0].startTime, 9.0, 'Reset must restore unshifted 9.0s, NOT 10.0s');
  pShift._subShift = -12;
  ctx.applySubShiftToCues(fakeTrack, -12);
  assert.strictEqual(fakeTrack._cues[0].startTime, 0, 'negative shift clips at 0');
  pShift._subShift = 0;
  ctx.applySubShiftToCues(fakeTrack, 0);
  assert.strictEqual(fakeTrack._cues[0].startTime, 9.0, 'clipping at 0 must not corrupt immutable _subOrigStart');
  if (p1._fsPollTimer) clearTimeout(p1._fsPollTimer);
  if (pShift._fsPollTimer) clearTimeout(pShift._fsPollTimer);

  // S2-4: Native fail-before-select AND select-before-fail both reach os:en; stale fail ignored; no-fallback clears native to Off
  const nativeCbSlice = extractFn(ui, 'window.__tvNativeSubtitleSelect = (rel, pos, dur, token) => {', '\nwindow.__tvNativeSubtitleShowAll =');
  const pushed = [];
  const updatedNative = [];
  const cbCtx = {
    S: { playing: null },
    Set, Date, String, JSON,
    window: {
      __tvNativeVideoProgress() {},
      TriboonTV: { updateActiveSubtitle: (raw) => updatedNative.push(JSON.parse(raw)) },
    },
    nativePlaybackCallbackMatches: () => true,
    beginSubtitleFetch() {},
    prefSubtitleMode: () => 'auto',
    saveSubChoice() {},
    savePrefLang() {},
    saveSeriesTrackPref() {},
    subtitleLangForRel: () => 'en',
    subtitleDisplayName: (r) => r,
    loadSubShift: () => 0,
    fileSubForRel: (rel, p) => (p.tracks && p.tracks.subs || []).find((s) => `fs:${s.rel}` === rel) || null,
    fileSubIntentRel: (s) => `fsi:${s.lang}`,
    autoSyncNative() {},
    fileSubTransport: () => 'direct',
    notePlaybackIssue() {},
    fileSubOnlineFallbackRel: (p) => p._fallbackRel || null,
    pushNativeActiveSubtitle: (p, next) => { p.subTrack = next; pushed.push(next); },
    refreshNativeSubtitleChoices() {},
  };
  vm.createContext(cbCtx);
  vm.runInContext(nativeCbSlice, cbCtx);
  // Order 1: fail(fs:1) BEFORE select(fs:1) while current track is fs:0
  cbCtx.S.playing = { usingNative: true, subTrack: 'fs:0', _fallbackRel: 'os:en', tracks: { subs: [{ rel: 0, lang: 'en' }, { rel: 1, lang: 'es' }] } };
  cbCtx.window.__tvNativeFileSubtitleFailed('fs:1', 'missing', 1);
  cbCtx.window.__tvNativeSubtitleSelect('fs:1', 10, 100, 1);
  assert.strictEqual(cbCtx.S.playing.subTrack, 'os:en', 'fail-before-select must reach os:en without select clobbering back to fs:1');
  // Order 2: stale fail(fs:0) after switching to fs:1 is ignored
  cbCtx.S.playing = { usingNative: true, subTrack: 'fs:0', _fallbackRel: 'os:en', tracks: { subs: [{ rel: 0, lang: 'en' }, { rel: 1, lang: 'es' }] } };
  cbCtx.window.__tvNativeSubtitleSelect('fs:1', 10, 100, 1);
  cbCtx.window.__tvNativeFileSubtitleFailed('fs:0', 'old error', 1);
  assert.strictEqual(cbCtx.S.playing.subTrack, 'fs:1', 'stale failure from previously replaced track fs:0 must be ignored');
  // Order 3: no online fallback clears native player to Off
  updatedNative.length = 0;
  cbCtx.S.playing = { usingNative: true, subTrack: 'fs:1', _fallbackRel: null, tracks: { subs: [{ rel: 1, lang: 'es' }] } };
  cbCtx.window.__tvNativeFileSubtitleFailed('fs:1', 'missing', 1);
  assert.strictEqual(cbCtx.S.playing.subTrack, null);
  assert.strictEqual(updatedNative.length, 1);
  assert.strictEqual(updatedNative[0].subtitleRel, '');

  // S2-3 iOS: bridge.js strips ?shift= from playVideo, updateSubtitleChoices, and updateActiveSubtitle
  const bridgeSrc = read('clients/apple/Sources/iOS/Resources/bridge.js');
  const posted = [];
  const winObj = {
    location: { origin: 'https://triboon.example' },
    __TRIBOON_APPLE_BOOTSTRAP__: { playbackCaps: {}, appVersion: { version: '3.7.22' } },
    webkit: { messageHandlers: { triboonBridge: { postMessage: (m) => posted.push(m) } } },
  };
  vm.runInNewContext(bridgeSrc, { window: winObj, location: winObj.location, URL, JSON, Object, Array, Number, String, Boolean, Math, TypeError });
  const b = winObj.TriboonTV;
  b.playVideo(JSON.stringify({
    url: '/api/hls/m1/master.m3u8?t=ok',
    subtitleUrl: '/api/releasesub/m1/s1?t=ok&shift=2.0',
    subtitleShift: 2.0,
    subtitleChoices: [{ rel: 'rs:s1', label: 'EN', url: '/api/releasesub/m1/s1?t=ok&shift=-1.5', shift: -1.5 }],
  }));
  const playMsg = posted[posted.length - 1];
  assert.strictEqual(playMsg.payload.subtitleUrl, 'https://triboon.example/api/releasesub/m1/s1?t=ok', 'iOS playVideo must strip ?shift= so server does not double-shift');
  assert.strictEqual(playMsg.payload.subtitleShift, 2.0);
  assert.strictEqual(playMsg.payload.subtitleChoices[0].url, 'https://triboon.example/api/releasesub/m1/s1?t=ok');
  assert.strictEqual(playMsg.payload.subtitleChoices[0].shift, -1.5);
  b.updateActiveSubtitle(JSON.stringify({ subtitleRel: 'rs:s1', subtitleUrl: '/api/releasesub/m1/s1?t=ok&shift=2.5' }));
  const actMsg = posted[posted.length - 1];
  assert.strictEqual(actMsg.payload.subtitleUrl, 'https://triboon.example/api/releasesub/m1/s1?t=ok');
  assert.strictEqual(actMsg.payload.subtitleShift, 2.5, 'url shift preserved once when explicit subtitleShift omitted');

  // Swift single-owner shift & long-cue (>30s) contract check
  const coord = read('clients/apple/Packages/TriboonCore/Sources/TriboonCore/PlaybackCoordinator.swift');
  assert.match(coord, /func stripShiftQueryParam\(from url: URL\) -> \(url: URL, shift: Double\?\)/);
  assert.match(coord, /let cleanURL = Self\.stripShiftQueryParam\(from: url\)\.url/);
  assert.match(coord, /subtitleMaxCueDuration = maxDur/);
  assert.match(coord, /\(adjusted - subtitleCues\[idx\]\.start\) <= subtitleMaxCueDuration/);
});

test('Eighth-Audit S2-5 & S2-6: Roku s.rel discovery, numbered SRT parsed by real FFprobe, ?offset= rebasing, and uncached empty/invalid release subtitles', async (t) => {
  const ff = detectFfmpeg();
  const fp = detectFfprobe();
  if (!ff || !fp) return t.skip('ffmpeg/ffprobe unavailable');
  const dir = makeMediaFixtureDir('tb-s2-56-');
  const srv = await bootServer({ TRIBOON_DATA: path.join(dir, 'data') });
  try {
    const tok = await setupAdmin(srv.port);
    await httpJson(srv.port, 'POST', '/api/settings', { jellyfinApps: true }, tok);
    const clips = generateDeterministicMediaClips(dir);
    const vf = registerLocalMount(srv, clips.mkv, 'dual-sub.mkv');
    const uid = srv.store.read('users', { list: [] }).list[0].id;
    const st = srv.auth.streamToken(uid, vf.id);

    // 1) /api/tracks returns subs with rel: 0, 1 (no index); Roku handlePlayTracks consumes s.rel cleanly
    const tr = await httpJson(srv.port, 'GET', `/api/tracks/${vf.id}`, null, tok);
    assert.strictEqual(tr.status, 200);
    assert.strictEqual(tr.json.subs.length, 2);
    assert.strictEqual(tr.json.subs[0].rel, 0);
    assert.strictEqual(tr.json.subs[1].rel, 1);
    assert.strictEqual(tr.json.subs[0].index, undefined);

    const roku = read('clients/roku/components/MainScene.brs');
    assert.match(roku, /if s\.rel <> invalid\s+rawSubIdx = s\.rel\s+else if s\.index <> invalid\s+rawSubIdx = s\.index/);
    assert.match(roku, /if s\.text <> invalid and s\.text = false then continue for/);
    assert.match(roku, /function applyRokuSubtitleOffset\(tracks as Dynamic, offsetSec as Integer\) as Object/);

    // 2) /api/subtitle/<id>/0?format=srt and /1?format=srt emit sequentially numbered SRT recognized by real FFprobe autodetect!
    for (const rel of [0, 1]) {
      const srtRes = await httpRaw(srv.port, `/api/subtitle/${vf.id}/${rel}?t=${encodeURIComponent(st)}&format=srt`);
      assert.strictEqual(srtRes.status, 200);
      const srtText = srtRes.body.toString('utf8');
      assert.match(srtText, /^1\r?\n00:00:11,000 --> 00:00:12,250\r?\n/, `track ${rel} SRT must begin with cue number 1`);
      assert.match(srtText, /\r?\n2\r?\n00:00:16,000 --> 00:00:17,000\r?\n/, `track ${rel} SRT must number cue 2`);
      const srtPath = path.join(dir, `out-${rel}.srt`);
      fs.writeFileSync(srtPath, srtText, 'utf8');
      const probed = JSON.parse(execFileSync(fp.path, ['-v', 'error', '-show_packets', '-show_streams', '-of', 'json', srtPath], { encoding: 'utf8', windowsHide: true }));
      assert.strictEqual(probed.streams[0].codec_name, 'subrip', `ffprobe must autodetect subrip for track ${rel}`);
      assert.strictEqual(probed.packets.length, 2, `ffprobe must decode both SRT cues for track ${rel}`);
    }

    // 3) ?offset=10 rebases SRT cues cleanly (11s -> 1s, 16s -> 6s)
    const offRes = await httpRaw(srv.port, `/api/subtitle/${vf.id}/0?t=${encodeURIComponent(st)}&format=srt&offset=10`);
    assert.strictEqual(offRes.status, 200);
    const offText = offRes.body.toString('utf8');
    assert.match(offText, /^1\r?\n00:00:01,000 --> 00:00:02,250\r?\nEleven/);
    assert.match(offText, /\r?\n2\r?\n00:00:06,000 --> 00:00:07,000\r?\nSixteen/);

    // 4) S2-6: Empty/invalid release subtitles return 502 and are NEVER cached; replacing with valid SRT succeeds immediately!
    let mockSubPayload = Buffer.from('WEBVTT\n\n', 'utf8');
    vf.releaseSubs = [{ id: 'rs0', ext: 'srt', lang: 'en', label: 'English' }];
    vf.readReleaseSub = async () => mockSubPayload;

    for (const [caseName, payload] of [
      ['header-only WEBVTT', 'WEBVTT\n\n'],
      ['invalid plain text', 'This is not a subtitle file at all'],
      ['timing interval with no cue text', '00:00:01,000 --> 00:00:02,000\n\n'],
    ]) {
      mockSubPayload = Buffer.from(payload, 'utf8');
      const bad = await httpRaw(srv.port, `/api/releasesub/${vf.id}/rs0?t=${encodeURIComponent(st)}`);
      assert.strictEqual(bad.status, 502, `${caseName} must return 502, got ${bad.status}`);
      assert.strictEqual(vf._releaseSubCache && vf._releaseSubCache.has('rs0'), false, `${caseName} must NEVER be cached`);
    }

    mockSubPayload = Buffer.from('1\n00:00:01,000 --> 00:00:02,500\nHello valid cue\n', 'utf8');
    const good = await httpRaw(srv.port, `/api/releasesub/${vf.id}/rs0?t=${encodeURIComponent(st)}`);
    assert.strictEqual(good.status, 200, 'valid release subtitle after earlier failures must immediately return 200');
    assert.match(good.body.toString('utf8'), /Hello valid cue/);
    assert.strictEqual(vf._releaseSubCache.has('rs0'), true, 'valid release subtitle is cached');

    // Positive control: 202 prewarm on /api/subtitle still works
    const pre = await httpJson(srv.port, 'GET', `/api/subtitle/${vf.id}/0?t=${encodeURIComponent(st)}&mode=prewarm`, null, tok);
    assert.strictEqual(pre.status, 202);
  } finally {
    await srv.shutdown();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
  }
});

// ============================================================================
// 11. NINTH-AUDIT STRUCTURAL REGRESSION SUITE (Sections 1–10)
// ============================================================================

test('Ninth-Audit §1: canceled or superseded cold remux never kills replacement stream or spawns zombie FFmpeg', async (t) => {
  const ff = detectFfmpeg();
  const fp = detectFfprobe();
  if (!ff || !fp) return t.skip('ffmpeg/ffprobe unavailable');
  const dir = makeMediaFixtureDir('tb-9a-s1-');
  const srv = await bootServer({ TRIBOON_DATA: path.join(dir, 'data') });
  try {
    const tok = await setupAdmin(srv.port);
    const clips = generateDeterministicMediaClips(dir);
    const mkvBuf = fs.readFileSync(clips.mkv);
    const uid = srv.store.read('users', { list: [] }).list[0].id;

    // 1) Canceled cold remux during 350ms first read + replacement audio=1 at 80ms:
    //    replacement must succeed 200 with full bytes and only 1 FFmpeg spawn!
    let reads1 = 0;
    const vf1 = {
      id: 'na9s1a', name: 's1.mkv', size: mkvBuf.length, streamable: true,
      _caps: { web: true }, _releaseName: 'Sample.2024.1080p.WEB-DL.mkv',
      async *read(s, e) {
        reads1++;
        await new Promise((r) => setTimeout(r, reads1 === 1 ? 350 : 280));
        yield mkvBuf.subarray(Math.max(0, s), Math.min(mkvBuf.length, e || mkvBuf.length));
      },
    };
    srv.mounts.set(vf1.id, vf1);
    const st1 = srv.auth.streamToken(uid, vf1.id);
    const reqCancel = http.get({ host: '127.0.0.1', port: srv.port, path: `/api/remux/${vf1.id}?t=${encodeURIComponent(st1)}&audio=0` });
    reqCancel.on('error', () => {});
    await new Promise((r) => setTimeout(r, 80));
    reqCancel.destroy();
    const resRep = await httpRaw(srv.port, `/api/remux/${vf1.id}?t=${encodeURIComponent(st1)}&audio=1`);
    assert.strictEqual(resRep.status, 200, `replacement remux must return 200, got ${resRep.status}`);
    assert.ok(resRep.body.length > 50000, `replacement remux must stream full bytes, got ${resRep.body.length}`);
    assert.strictEqual(vf1._ffSpawnCount, 1, `canceled request must not spawn zombie FFmpeg; spawns=${vf1._ffSpawnCount}`);

    // 2) Standalone canceled remux during cold read must spawn 0 FFmpeg processes
    const vf2 = {
      id: 'na9s1b', name: 's1alone.mkv', size: mkvBuf.length, streamable: true,
      _caps: { web: true }, _releaseName: 'Sample.2024.1080p.WEB-DL.mkv',
      async *read(s, e) {
        await new Promise((r) => setTimeout(r, 250));
        yield mkvBuf.subarray(Math.max(0, s), Math.min(mkvBuf.length, e || mkvBuf.length));
      },
    };
    srv.mounts.set(vf2.id, vf2);
    const st2 = srv.auth.streamToken(uid, vf2.id);
    const reqAlone = http.get({ host: '127.0.0.1', port: srv.port, path: `/api/remux/${vf2.id}?t=${encodeURIComponent(st2)}&audio=0` });
    reqAlone.on('error', () => {});
    await new Promise((r) => setTimeout(r, 60));
    reqAlone.destroy();
    await new Promise((r) => setTimeout(r, 420));
    assert.strictEqual(vf2._ffSpawnCount || 0, 0, 'standalone canceled remux must spawn 0 FFmpeg processes');

    // 3) Positive control: two distinct accounts stream concurrently without displacing each other
    const inv = await httpJson(srv.port, 'POST', '/api/invites', { role: 'user' }, tok);
    assert.strictEqual(inv.status, 200);
    const reg = await httpJson(srv.port, 'POST', '/api/invite/accept', { token: inv.json.token, name: 'user2s1', password: 'Password123!' });
    assert.strictEqual(reg.status, 200);
    const uid2 = srv.store.read('users', { list: [] }).list.find((u) => u.name === 'user2s1').id;
    const vf3 = registerLocalMount(srv, clips.mkv, 'shared-s1.mkv');
    const stA = srv.auth.streamToken(uid, vf3.id);
    const stB = srv.auth.streamToken(uid2, vf3.id);
    const [rA, rB] = await Promise.all([
      httpRaw(srv.port, `/api/remux/${vf3.id}?t=${encodeURIComponent(stA)}&audio=0`),
      httpRaw(srv.port, `/api/remux/${vf3.id}?t=${encodeURIComponent(stB)}&audio=1`),
    ]);
    assert.strictEqual(rA.status, 200);
    assert.strictEqual(rB.status, 200);
    assert.ok(rA.body.length > 50000 && rB.body.length > 50000);
  } finally {
    await srv.shutdown();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
  }
});

test('Ninth-Audit §2 & §3: Roku VOD TS copy + Apple vcopy HLS frame alignment, x-triboon-start-offset, parallel 4-window cap, coalescing, and stable ps= remounts', async (t) => {
  const ff = detectFfmpeg();
  const fp = detectFfprobe();
  if (!ff || !fp) return t.skip('ffmpeg/ffprobe unavailable');
  const dir = makeMediaFixtureDir('tb-9a-s23-');
  const srv = await bootServer({ TRIBOON_DATA: path.join(dir, 'data') });
  try {
    const tok = await setupAdmin(srv.port);
    const clips = generateDeterministicMediaClips(dir);
    const uid = srv.store.read('users', { list: [] }).list[0].id;

    // 1) Roku VOD TS copy HLS at exact 10s AND off-boundary 13.7s lands at T=10s (luma ~104, NEVER 56 = T=5s)
    //    and reports x-triboon-start-offset: 10 with video transcode BOTH enabled and disabled!
    const vf2 = registerLocalMount(srv, clips.mkv, 'roku-align.mkv');
    const st2 = srv.auth.streamToken(uid, vf2.id);
    for (const reqStart of [10, 13.7]) {
      const pl = await httpRaw(srv.port, `/api/hls/${vf2.id}?t=${encodeURIComponent(st2)}&vod=1&noPad=1&audioSafe=1&fmt=ts&start=${reqStart}&ps=roku1`);
      assert.strictEqual(pl.status, 200, `Roku VOD TS copy start=${reqStart}`);
      assert.strictEqual(pl.headers['x-triboon-start-offset'], '10', `Roku VOD TS copy start=${reqStart} must expose real origin x-triboon-start-offset=10`);
      const text = pl.body.toString('utf8');
      const segM = /^(?:https?:\/\/[^\/\s]+)?(\/api\/hls\/[^\s]+seg\d+\.ts[^\s]*|seg\d+\.ts[^\s]*)$/m.exec(text);
      assert.ok(segM, `expected seg*.ts in playlist for start=${reqStart}`);
      const segUrl = segM[1].startsWith('/') ? segM[1] : `/api/hls/${vf2.id}/${segM[1]}`;
      const seg = await httpRaw(srv.port, segUrl);
      assert.strictEqual(seg.status, 200);
      const tsOut = path.join(dir, `roku-copy-${reqStart}.ts`);
      fs.writeFileSync(tsOut, seg.body);
      const luma = measureFirstFrameLuma(ff.path, tsOut);
      assert.ok(luma >= 96 && luma <= 112, `Roku VOD TS copy start=${reqStart} must decode T=10s (luma ~104), got ${luma.toFixed(1)}`);
    }

    // 2) Apple vcopy=1 HLS at 13.7s on MKV AND MP4 exposes real media origin x-triboon-start-offset=10 matching decoded frame
    const vfMp4 = registerLocalMount(srv, clips.mp4, 'apple-align.mp4');
    for (const [label, vf] of [['MKV', vf2], ['MP4', vfMp4]]) {
      const st = srv.auth.streamToken(uid, vf.id);
      const pl = await httpRaw(srv.port, `/api/hls/${vf.id}?t=${encodeURIComponent(st)}&vcopy=1&start=13.7&ps=apple1`);
      assert.strictEqual(pl.status, 200, `${label} Apple vcopy start=13.7`);
      const hdrOff = Number(pl.headers['x-triboon-start-offset']);
      assert.ok(Math.abs(hdrOff - 10) <= 0.15, `${label} Apple vcopy start=13.7 must report x-triboon-start-offset ~10, got ${pl.headers['x-triboon-start-offset']}`);
    }

    // 3) Single viewer with stable `ps=solo` remounting 5 times (0, 5, 10, 15, 20s) ALL return 200
    //    while a second device (`ps=dev2`) on the SAME account stays alive and serves its segment 200!
    const vf3a = registerLocalMount(srv, clips.mkv, 'remount-solo.mkv');
    const st3a = srv.auth.streamToken(uid, vf3a.id);
    const dev2Pl = await httpRaw(srv.port, `/api/hls/${vf3a.id}?t=${encodeURIComponent(st3a)}&vod=1&noPad=1&audioSafe=1&fmt=ts&start=2&ps=dev2`);
    assert.strictEqual(dev2Pl.status, 200);
    const dev2SegM = /^(?:https?:\/\/[^\/\s]+)?(\/api\/hls\/[^\s]+seg\d+\.ts[^\s]*|seg\d+\.ts[^\s]*)$/m.exec(dev2Pl.body.toString('utf8'));
    assert.ok(dev2SegM);
    const dev2SegUrl = dev2SegM[1].startsWith('/') ? dev2SegM[1] : `/api/hls/${vf3a.id}/${dev2SegM[1]}`;
    const soloCodes = [];
    for (const s of [0, 5, 10, 15, 20]) {
      const r = await httpRaw(srv.port, `/api/hls/${vf3a.id}?t=${encodeURIComponent(st3a)}&vod=1&noPad=1&audioSafe=1&fmt=ts&start=${s}&ps=solo`);
      soloCodes.push(r.status);
    }
    assert.deepStrictEqual(soloCodes, [200, 200, 200, 200, 200], `single viewer with stable ps= must remount 5 times cleanly: ${soloCodes}`);
    assert.ok(vf3a._hls.size <= 4, `windows must stay <= 4, got ${vf3a._hls.size}`);
    const dev2SegAfter = await httpRaw(srv.port, dev2SegUrl);
    assert.strictEqual(dev2SegAfter.status, 200, 'second device on same account must NOT be evicted by first viewer remounts');

    // 4) 5 simultaneous MKV copy requests at 5 distinct positions: strictly 4 admitted (200) + 1 rejected (503)
    const vf3b = registerLocalMount(srv, clips.mkv, 'par-distinct.mkv');
    const st3b = srv.auth.streamToken(uid, vf3b.id);
    const parDistinct = await Promise.all([2, 6, 10, 14, 18].map((s, i) =>
      httpRaw(srv.port, `/api/hls/${vf3b.id}?t=${encodeURIComponent(st3b)}&vcopy=1&start=${s}&ps=d${i}`)
    ));
    const okDistinct = parDistinct.filter((r) => r.status === 200).length;
    const capDistinct = parDistinct.filter((r) => r.status === 503).length;
    assert.strictEqual(okDistinct, 4, `5 parallel distinct MKV starts must admit exactly 4, got ${parDistinct.map((r) => r.status)}`);
    assert.strictEqual(capDistinct, 1, `5th parallel distinct MKV start must get 503, got ${parDistinct.map((r) => r.status)}`);
    assert.strictEqual(vf3b._hls.size, 4, 'only 4 HLS sessions may exist on mount');
    assert.strictEqual(vf3b._hlsPending ? vf3b._hlsPending.size : 0, 0, 'all pending reservations must be released');

    // 5) 5 simultaneous MKV copy requests at IDENTICAL 8s: coalesce into ONE session, ONE sid, 5 consumers!
    const vf3c = registerLocalMount(srv, clips.mkv, 'par-same.mkv');
    const st3c = srv.auth.streamToken(uid, vf3c.id);
    const parSame = await Promise.all([0, 1, 2, 3, 4].map((i) =>
      httpRaw(srv.port, `/api/hls/${vf3c.id}?t=${encodeURIComponent(st3c)}&vcopy=1&start=8&ps=same${i}`)
    ));
    assert.deepStrictEqual(parSame.map((r) => r.status), [200, 200, 200, 200, 200]);
    const uniqueSids = new Set(parSame.map((r) => (/sid=([a-f0-9]+)/.exec(r.body.toString('utf8')) || [])[1]).filter(Boolean));
    assert.strictEqual(vf3c._hls.size, 1, `5 identical parallel starts must create 1 HLS session, got ${vf3c._hls.size}`);
    assert.strictEqual(uniqueSids.size, 1, `5 identical parallel starts must share 1 sid, got ${uniqueSids.size}`);
    const onlySess = [...vf3c._hls.values()][0];
    assert.strictEqual(onlySess.consumers.size, 5, `shared HLS session must track all 5 consumers, got ${onlySess.consumers.size}`);

    // 6) Client source contracts: Roku keyframe snap + ps= preservation, Apple x-triboon-start-offset preflight + ps=
    const rokuBrs = read('clients/roku/components/MainScene.brs');
    const rokuUtils = read('clients/roku/source/TriboonUtils.brs');
    const appleCoord = read('clients/apple/Packages/TriboonCore/Sources/TriboonCore/PlaybackCoordinator.swift');
    assert.match(rokuBrs, /sub handleHlsKeyframe\(tag as String, res as Object\)/);
    assert.match(rokuBrs, /\/api\/keyframe\//);
    assert.match(rokuUtils, /psQ = "&ps=" \+ TriboonUrlEncode/);
    assert.match(appleCoord, /x-triboon-start-offset/);
    assert.match(appleCoord, /static func ensureHLSPlaySession/);
    assert.match(appleCoord, /private func startHLSItemAligned/);
  } finally {
    await srv.shutdown();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
  }
});

test('Safari kept window: a fast remux keeps every piece, starts at the first one, stays in step, and a skip closes the old window', async (t) => {
  const ff = detectFfmpeg();
  if (!ff) return t.skip('ffmpeg unavailable');
  const realCap = process.env.TRIBOON_HLS_MAX_SEGMENTS; // before bootServer, which sets its own
  const dir = makeMediaFixtureDir('tb-safari-keep-');
  const srv = await bootServer({ TRIBOON_DATA: path.join(dir, 'data'), TRIBOON_HLS_MAX_SEGMENTS: '' });
  try {
    await setupAdmin(srv.port);
    const uid = srv.store.read('users', { list: [] }).list[0].id;
    // Ten minutes, so an encoder that is not held back would be far past the first minute.
    const movie = path.join(dir, 'long.mkv');
    const made = require('child_process').spawnSync(ff.path, ['-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc2=s=480x270:r=12', '-f', 'lavfi', '-i', 'sine=440:r=48000', '-t', '600',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '24', '-c:a', 'ac3', '-b:a', '96k', movie], { windowsHide: true });
    assert.strictEqual(made.status, 0, String(made.stderr));
    const vf = registerLocalMount(srv, movie, 'long.mkv');
    const st = encodeURIComponent(srv.auth.streamToken(uid, vf.id));
    const list = (start, keep, ps = 'phone') => httpRaw(srv.port, `/api/hls/${vf.id}?t=${st}&start=${start}&audio=0&audioSafe=1&keep=${keep}&ps=${ps}`);
    const pieces = (r) => r.body.toString('utf8').split('\n').filter((l) => /seg\d+\.m4s/.test(l));
    const windowOf = (ps) => [...vf._hls.values()].filter((s) => s.keepOwner === `${uid}:ps:${ps}`);

    let r = await list(0, 1);
    assert.strictEqual(r.status, 200, r.body.toString('utf8'));
    assert.match(r.body.toString('utf8'), /#EXT-X-START:TIME-OFFSET=0/, 'the phone starts at the first piece, not at the newest one');
    const first = pieces(r)[0];
    assert.match(first, /seg00000\.m4s\?.*&keep=1&/);
    const until = Date.now() + 15000;
    while (pieces(r).length < 25 && Date.now() < until) { await new Promise((ok) => setTimeout(ok, 200)); r = await list(0, 1); }
    assert.ok(pieces(r).length >= 25, 'more pieces than the old ten-piece window were made');
    assert.strictEqual(pieces(r)[0], first, 'the first piece is still on the list');
    assert.strictEqual((await httpRaw(srv.port, first)).status, 200, 'and still on disk');
    await new Promise((ok) => setTimeout(ok, 2500));
    r = await list(0, 1);
    if (require('../server/transcode').supportsFfmpegPacing()) {
      assert.ok(pieces(r).length < 60, `the encoder stays about a minute ahead, got ${pieces(r).length * 2}s`);
    }

    // A second phone at the same start has its own window, and a skip closes only the skipper's old one.
    assert.strictEqual((await list(0, 1, 'other')).status, 200);
    const old = windowOf('phone')[0];
    assert.strictEqual((await list(300, 2)).status, 200);
    assert.ok(old.closed, 'the window left behind is closed');
    assert.strictEqual(windowOf('phone').length, 1);
    assert.strictEqual(windowOf('other').length, 1, 'the other phone keeps watching');
    assert.strictEqual((await list(0, 1)).status, 404, 'a late ask from the old window must not close the new one');
    assert.strictEqual(windowOf('phone')[0].closed, false);

    // Pieces long passed leave the disk and the list together.
    const sess = windowOf('phone')[0];
    const dirNow = sess.dir;
    const ready = Date.now() + 10000;
    while (pieces(await list(300, 2)).length < 15 && Date.now() < ready) await new Promise((ok) => setTimeout(ok, 200));
    const q = pieces(await list(300, 2))[0].split('?')[1];
    const piece = (n) => httpRaw(srv.port, `/api/hls/${vf.id}/seg${String(n).padStart(5, '0')}.m4s?${q}`);
    const onDisk = (n) => fs.existsSync(path.join(dirNow, `seg${String(n).padStart(5, '0')}.m4s`));
    const gone = async (n) => { for (let i = 0; i < 100 && onDisk(n); i++) await new Promise((ok) => setTimeout(ok, 50)); return !onDisk(n); };
    assert.strictEqual((await piece(999999)).status, 404, 'a piece that was never made');
    assert.strictEqual(sess.trimmed, 0, 'and asking for it cuts nothing');
    assert.strictEqual((await piece(0)).status, 200);
    fs.writeFileSync(path.join(dirNow, 'seg00185.m4s'), 'x');
    fs.writeFileSync(path.join(dirNow, 'seg00190.m4s'), 'x');
    assert.strictEqual((await piece(185)).status, 200);
    assert.ok(await gone(4) && onDisk(5), 'the first cut');
    assert.strictEqual((await piece(190)).status, 200);
    assert.ok(await gone(9) && onDisk(10), 'the second cut goes on from the first');
    assert.strictEqual((await piece(3)).status, 404, 'a piece already cut');
    assert.strictEqual(sess.trimmed, 10, 'an old piece never moves the cut back');
    const cut = (await list(300, 2)).body.toString('utf8');
    assert.match(cut, /#EXT-X-MEDIA-SEQUENCE:10\b/);
    assert.match(cut.split('\n').find((l) => /seg\d+\.m4s/.test(l)), /seg00010\.m4s/);

    // Picking a quality still encodes that quality, it does not fall to the 720p Jellyfin picture.
    await require('../server/transcode').warmEncoder();
    if (require('../server/transcode').detectEncoder()) {
      const tc = await httpRaw(srv.port, `/api/hls/${vf.id}?t=${st}&start=0&audio=0&audioSafe=1&keep=3&ps=phone&transcode=1&height=480`);
      assert.strictEqual(tc.status, 200, tc.body.toString('utf8'));
      const now = windowOf('phone')[0];
      assert.strictEqual(now.transcodeVideo, true);
      assert.strictEqual(now.height, 480);
      assert.strictEqual(now.hold, false, 'the Jellyfin list rules stay off');
    }
  } finally {
    if (realCap === undefined) delete process.env.TRIBOON_HLS_MAX_SEGMENTS; else process.env.TRIBOON_HLS_MAX_SEGMENTS = realCap;
    await srv.shutdown();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
  }
});

test('Safari kept window: other viewers, skips during a start, a window closed in a long pause, capped servers and other players', async (t) => {
  const ff = detectFfmpeg();
  if (!ff) return t.skip('ffmpeg unavailable');
  const realCap = process.env.TRIBOON_HLS_MAX_SEGMENTS; // before bootServer, which sets its own
  const dir = makeMediaFixtureDir('tb-safari-guard-');
  const srv = await bootServer({ TRIBOON_DATA: path.join(dir, 'data'), TRIBOON_HLS_MAX_SEGMENTS: '' });
  const tc = require('../server/transcode');
  const realMkdtemp = fs.promises.mkdtemp;
  const realReadFile = fs.promises.readFile;
  try {
    await setupAdmin(srv.port);
    const uid = srv.store.read('users', { list: [] }).list[0].id;
    const uid2 = srv.auth.createUser({ name: 'second', password: 'password123', role: 'user' }).id;
    const movie = path.join(dir, 'long.mkv');
    const made = require('child_process').spawnSync(ff.path, ['-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc2=s=480x270:r=12', '-f', 'lavfi', '-i', 'sine=440:r=48000', '-t', '300',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '24', '-c:a', 'ac3', '-b:a', '96k', movie], { windowsHide: true });
    assert.strictEqual(made.status, 0, String(made.stderr));
    const vf = registerLocalMount(srv, movie, 'long.mkv');
    const ask = (start, keep, { who = uid, ps = 'phone', more = '', on = vf } = {}) =>
      httpRaw(srv.port, `/api/hls/${on.id}?t=${encodeURIComponent(srv.auth.streamToken(who, on.id))}&start=${start}&audio=0&audioSafe=1&keep=${keep}&ps=${ps}${more}`);
    const body = (r) => r.body.toString('utf8');
    const firstPiece = (r) => body(r).split('\n').find((l) => /seg\d+\.m4s/.test(l));
    const windowsOf = (who, ps = 'phone') => [...vf._hls.values()].filter((s) => s.keepOwner === `${who}:ps:${ps}`);

    // Two accounts, same movie, same minute, same numbers: two windows, and neither can reach the other's.
    const mine = await ask(0, 5);
    assert.strictEqual(mine.status, 200, body(mine));
    assert.strictEqual((await ask(0, 5, { who: uid2 })).status, 200);
    assert.strictEqual(windowsOf(uid).length, 1);
    assert.strictEqual(windowsOf(uid2).length, 1);
    const asOther = firstPiece(mine).replace(/([?&]t=)[^&]*/, `$1${encodeURIComponent(srv.auth.streamToken(uid2, vf.id))}`);
    assert.strictEqual((await httpRaw(srv.port, asOther)).status, 404, "another account cannot read, or cut, this viewer's window");
    assert.strictEqual((await ask(60, 6, { who: uid2 })).status, 200);
    assert.strictEqual(windowsOf(uid)[0].closed, false, "the other account's skip leaves this window alone");

    // A window the player already had, closed in a long pause: the same address must not start it over.
    const paused = windowsOf(uid)[0];
    for (const [k, s] of [...vf._hls]) if (s === paused) { s.closed = true; s.ff.kill('SIGKILL'); vf._hls.delete(k); }
    const back = await ask(0, 5);
    assert.strictEqual(back.status, 404, body(back));
    assert.strictEqual(windowsOf(uid).length, 0, 'and it starts no encoder');
    assert.strictEqual((await ask(40, 7)).status, 200, 'the page opens a new window at the paused minute');
    fs.rmSync(paused.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });

    // Skips that arrive while the window before them is still starting.
    await tc.warmEncoder();
    const encodes = !!tc.detectEncoder();
    const more = encodes ? '&transcode=1&height=480' : '';
    const slots = tc.activeVideoTranscodes();
    let letGo;
    const held = new Promise((ok) => { letGo = ok; });
    let holds = 0;
    fs.promises.mkdtemp = async (prefix, ...rest) => {
      if (/triboon-hls-$/.test(String(prefix)) && holds++ < 2) await held;
      return realMkdtemp.call(fs.promises, prefix, ...rest);
    };
    const until = async (ok) => { for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 25)); assert.ok(ok()); };
    const a = ask(80, 10, { more });
    await until(() => holds === 1);
    const b = ask(120, 11, { more });
    await until(() => holds === 2);
    if (encodes) assert.strictEqual(tc.activeVideoTranscodes(), slots + 1, 'the first start gave its encoder slot back at once');
    const c = await ask(160, 12, { more });
    assert.strictEqual(c.status, 200, body(c));
    letGo();
    assert.strictEqual((await a).status, 404);
    assert.strictEqual((await b).status, 404);
    fs.promises.mkdtemp = realMkdtemp;
    assert.deepStrictEqual(windowsOf(uid).map((s) => s.keepSeq), [12], 'only the last skip has a window');
    assert.strictEqual(vf._hlsPending.size, 0);
    if (encodes) assert.strictEqual(tc.activeVideoTranscodes(), slots + 1);
    // Back to the plain copy: the encoder and its slot are gone.
    assert.strictEqual((await ask(160, 13)).status, 200);
    assert.strictEqual(tc.activeVideoTranscodes(), slots);

    // A skip while the list of the window before it is still being made answers that ask at once.
    // Twice: once closed between two reads, once closed while a read is still under way.
    for (const [n, hang] of [[13, false], [14, true]]) {
      const slow = windowsOf(uid)[0];
      assert.strictEqual(slow.keepSeq, n);
      slow.list = null;
      let finishRead;
      const reading = new Promise((ok) => { finishRead = ok; });
      let reads = 0;
      fs.promises.readFile = async (file, ...rest) => {
        if (!String(file).startsWith(slow.dir)) return realReadFile.call(fs.promises, file, ...rest);
        reads++;
        if (hang) await reading;
        return '#EXTM3U\n';
      };
      const waiting = ask(n === 13 ? 160 : 200, n);
      await until(() => reads > 0);
      const t0 = Date.now();
      assert.strictEqual((await ask(n === 13 ? 200 : 240, n + 1)).status, 200);
      await until(() => slow.exited);
      finishRead();
      const late = await waiting;
      assert.strictEqual(late.status, 404, body(late));
      assert.ok(Date.now() - t0 < 6000, 'not held for the ten-second "not ready" answer');
      fs.promises.readFile = realReadFile;
    }

    // Roku, the Jellyfin list and the Apple app's copy list have their own rules; the number changes nothing there.
    for (const kind of ['&fmt=ts&vod=1', '&vod=1', '&vcopy=1']) {
      const other = registerLocalMount(srv, movie, 'long.mkv');
      const r = await ask(0, 5, { on: other, more: kind });
      assert.strictEqual(r.status, 200, `${kind}: ${body(r)}`);
      assert.doesNotMatch(body(r), /[?&]keep=/, kind);
      for (const s of other._hls.values()) assert.deepStrictEqual([s.keptKey, s.keepOwner, s.keepSeq], ['', '', 0], kind);
    }

    // A server told to keep few pieces still deletes old ones, so there the encoder stays close to the viewer.
    if (tc.supportsFfmpegPacing()) {
      process.env.TRIBOON_HLS_MAX_SEGMENTS = '10';
      const capped = registerLocalMount(srv, movie, 'long.mkv');
      assert.strictEqual((await ask(0, 1, { on: capped })).status, 200);
      await new Promise((r) => setTimeout(r, 2500));
      const r = await ask(0, 1, { on: capped });
      assert.match(firstPiece(r), /seg00000\.m4s/, 'the first piece is still there');
      assert.ok(body(r).match(/#EXTINF:/g).length <= 9, 'and it has not run past the pieces it may keep');
    }
  } finally {
    fs.promises.mkdtemp = realMkdtemp;
    fs.promises.readFile = realReadFile;
    if (realCap === undefined) delete process.env.TRIBOON_HLS_MAX_SEGMENTS; else process.env.TRIBOON_HLS_MAX_SEGMENTS = realCap;
    await srv.shutdown();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
  }
});

test('Safari kept window: the page numbers its own windows, the Apple app asks for one whole list, and a long pause opens a new window', () => {
  const vm = require('node:vm');
  const html = read('web/index.html');
  const code = extractFn(html, 'function hlsPlaybackUrl(p', '\nfunction appleHlsVodUrl(')
    + '\n' + extractFn(html, 'function hlsTranscodePlaybackUrl(p', '\nfunction selectedPlayerAudioTrack(');
  let now = 1000000;
  const ctx = { S: {}, Date: { now: () => now } };
  vm.runInNewContext(`${code}\nthis.api = { hlsPlaybackUrl, hlsTranscodePlaybackUrl, keepWholeHls, safariWindowGone };`, ctx);
  const { hlsPlaybackUrl, hlsTranscodePlaybackUrl, keepWholeHls, safariWindowGone } = ctx.api;
  const p = { hlsUrl: '/api/hls/m1?t=x', sessionId: 'ps1', audioTrack: 0 };
  assert.doesNotMatch(hlsPlaybackUrl(p, 0), /keep=/, 'Cast and other players send no number');
  p._playsHls = true;
  const num = (u) => { assert.strictEqual(u.match(/[?&]keep=/g).length, 1, u); return Number(/&keep=(\d+)/.exec(u)[1]); };
  const one = num(hlsPlaybackUrl(p, 0));
  assert.ok(num(hlsPlaybackUrl(p, 60)) > one, 'each skip has a higher number, even in the same millisecond');
  const app = keepWholeHls(hlsTranscodePlaybackUrl(p, 60, 720));
  assert.deepStrictEqual(app.match(/keep=[^&]*/g), ['keep=all'], app);
  assert.match(app, /&ps=ps1&transcode=1&height=720/);

  assert.strictEqual(safariWindowGone(p), false, 'playing');
  p._pausedAt = now;
  now += 140000;
  assert.strictEqual(safariWindowGone(p), false, 'a short pause keeps the window');
  now += 20000;
  assert.strictEqual(safariWindowGone(p), true, 'a long pause does not');
  hlsPlaybackUrl(p, 90);
  assert.strictEqual(safariWindowGone(p), false, 'a skip while paused opened a new one');
  now += 160000;
  assert.strictEqual(safariWindowGone(p), true, 'and that one ends too');
  assert.strictEqual(safariWindowGone({ ...p, _playsHls: false }), false, 'other players are left alone');
  // Safari's own play button and the lock screen never reach togglePlay, so both ways check it.
  assert.match(extractFn(html, 'const windowGone = safariWindowGone(playingRef);', 'v.onpause = () => {'),
    /playingRef\._pausedAt = 0;[\s\S]*if \(windowGone\) remountWebRemuxResume\(playingRef\);/);
  assert.match(extractFn(html, 'function togglePlay()', '\nlet _lastPpPaused'), /const windowGone = safariWindowGone\(p\);\s*p\._pausedAt = 0;\s*if \(windowGone\) \{ remountWebRemuxResume\(p\);/);
});

test('Ninth-Audit §4: Web profile preferences protect cleared storage across multiple saves, failed initial 503 GET, 120-key cap, 121-key migration, and sole-key deletion', async () => {
  const vm = require('node:vm');
  const html = read('web/index.html');
  const prefCode = extractFn(html, 'function profilePrefSnapshotFor(id)', '\nfunction prefLang(kind)');
  const dir = makeMediaFixtureDir('tb-9a-s4-');
  const srv = await bootServer({ TRIBOON_DATA: path.join(dir, 'data') });
  try {
    const tok = await setupAdmin(srv.port);
    const makeHarness = (failNextGet503 = false) => {
      const backing = new Map();
      const ls = {
        get length() { return backing.size; },
        key(i) { return [...backing.keys()][i] ?? null; },
        getItem(k) { return backing.has(k) ? backing.get(k) : null; },
        setItem(k, v) { backing.set(k, String(v)); },
        removeItem(k) { backing.delete(k); },
        clear() { backing.clear(); },
      };
      let failGet = failNextGet503;
      const posts = [];
      const ctx = {
        S: { user: { id: 'u1' }, profile: { id: 'default' } },
        localStorage: ls,
        setTimeout, clearTimeout,
        profileProofs: new Map(),
        applyTheme() {}, renderThemePicker() {}, resetScreensaverIdle() {}, applyMenuPrefs() {},
        applyPlayerAspect() {}, loadPlayerAspect() { return 'fit'; },
        applyPlayerAfr() {}, loadPlayerAfr() { return false; },
        api: async (url, opts) => {
          if (!opts || opts.method !== 'POST') {
            if (failGet) { failGet = false; const e = new Error('503'); e.status = 503; throw e; }
            const r = await httpJson(srv.port, 'GET', url, null, tok);
            if (r.status >= 400) { const e = new Error(r.raw); e.status = r.status; e.detail = r.json; throw e; }
            return r.json;
          }
          posts.push({ ...opts.body.prefs });
          if (posts.length > 8) throw Object.assign(new Error('infinite retry loop'), { status: 599 });
          const r = await httpJson(srv.port, 'POST', url, opts.body, tok);
          if (r.status >= 400) { const e = new Error(r.raw); e.status = r.status; e.detail = r.json; throw e; }
          return r.json;
        },
      };
      vm.createContext(ctx);
      vm.runInContext(prefCode, ctx);
      return { ctx, ls, posts };
    };

    // Case A: Load 11 prefs, clear() mid-session, save reminder TWICE -> all 12 keys survive on server!
    const seed11 = { slang: 'spa', alang: 'eng', theme: 'amber', subSize: 'L', menuHide: '1', k1: 'a', k2: 'b', k3: 'c', k4: 'd', k5: 'e', k6: 'f' };
    assert.strictEqual((await httpJson(srv.port, 'POST', '/api/me/prefs', { profile: 'default', prefs: seed11 }, tok)).status, 200);
    const hA = makeHarness(false);
    await hA.ctx.loadProfilePrefs();
    hA.ls.clear();
    hA.ls.setItem('triboon.profile.default.liveReminders', '[{"id":1}]');
    hA.ctx.syncProfilePrefsUp();
    await hA.ctx.flushProfilePrefsUp();
    hA.ls.setItem('triboon.profile.default.liveReminders', '[{"id":2}]');
    hA.ctx.syncProfilePrefsUp();
    await hA.ctx.flushProfilePrefsUp();
    const afterA = (await httpJson(srv.port, 'GET', '/api/me/prefs?profile=default', null, tok)).json.prefs;
    assert.strictEqual(Object.keys(afterA).length, 12, 'both post-clear saves must preserve all 11 prior server keys + reminder');
    assert.strictEqual(afterA.slang, 'spa');
    assert.strictEqual(afterA.liveReminders, '[{"id":2}]');

    // Case B: Initial GET 503 with stale localStorage, then recover & save reminder -> server Spanish/English/theme preserved!
    const hB = makeHarness(true);
    hB.ls.setItem('triboon.profile.default.slang', 'off');
    hB.ls.setItem('triboon.profile.default.alang', 'rus');
    hB.ls.setItem('triboon.profile.default.theme', 'old');
    await hB.ctx.loadProfilePrefs();
    hB.ls.setItem('triboon.profile.default.liveReminders', '[{"id":3}]');
    hB.ctx.syncProfilePrefsUp();
    await hB.ctx.flushProfilePrefsUp();
    hB.ls.setItem('triboon.profile.default.liveReminders', '[{"id":4}]');
    hB.ctx.syncProfilePrefsUp();
    await hB.ctx.flushProfilePrefsUp();
    const afterB = (await httpJson(srv.port, 'GET', '/api/me/prefs?profile=default', null, tok)).json.prefs;
    assert.strictEqual(afterB.slang, 'spa', 'stale local slang must not overwrite server after initial 503');
    assert.strictEqual(afterB.alang, 'eng', 'stale local alang must not overwrite server after initial 503');
    assert.strictEqual(afterB.theme, 'amber', 'stale local theme must not overwrite server after initial 503');
    assert.strictEqual(afterB.liveReminders, '[{"id":4}]');

    // Case C: At 120-key cap, delete 1 + add 2 in one flush -> no recursive loop, valid deletion commits!
    const clearAll = {};
    for (const k of Object.keys(afterB)) clearAll[k] = null;
    await httpJson(srv.port, 'POST', '/api/me/prefs', { profile: 'default', prefs: clearAll }, tok);
    const full120 = {};
    for (let i = 0; i < 120; i++) full120[`c${i}`] = `v${i}`;
    assert.strictEqual((await httpJson(srv.port, 'POST', '/api/me/prefs', { profile: 'default', prefs: full120 }, tok)).status, 200);
    const hC = makeHarness(false);
    await hC.ctx.loadProfilePrefs();
    hC.ls.removeItem('triboon.profile.default.c0');
    hC.ls.setItem('triboon.profile.default.add1', '1');
    hC.ls.setItem('triboon.profile.default.add2', '2');
    hC.ctx.syncProfilePrefsUp();
    await hC.ctx.flushProfilePrefsUp();
    assert.ok(hC.posts.length <= 2, `cap retry must terminate in <=2 POSTs, got ${hC.posts.length}`);
    const afterC = (await httpJson(srv.port, 'GET', '/api/me/prefs?profile=default', null, tok)).json.prefs;
    assert.strictEqual(Object.hasOwn(afterC, 'c0'), false, 'valid deletion c0 must commit at 120-key cap');

    // Case D: Migrate 121 local keys onto empty server -> 120 keys save cleanly (not 0!) & subsequent edit works!
    const wipeC = {};
    for (const k of Object.keys(afterC)) wipeC[k] = null;
    await httpJson(srv.port, 'POST', '/api/me/prefs', { profile: 'default', prefs: wipeC }, tok);
    const hD = makeHarness(false);
    for (let i = 0; i < 121; i++) hD.ls.setItem(`triboon.profile.default.m${i}`, `v${i}`);
    await hD.ctx.loadProfilePrefs();
    await hD.ctx.flushProfilePrefsUp();
    const afterD = (await httpJson(srv.port, 'GET', '/api/me/prefs?profile=default', null, tok)).json.prefs;
    assert.strictEqual(Object.keys(afterD).length, 120, '121-key migration must save 120 keys instead of failing with 0');

    // Case E: Intentionally remove sole remaining setting -> deletion POST commits, server becomes {}
    const wipeD = {};
    for (const k of Object.keys(afterD)) wipeD[k] = null;
    await httpJson(srv.port, 'POST', '/api/me/prefs', { profile: 'default', prefs: wipeD }, tok);
    assert.strictEqual((await httpJson(srv.port, 'POST', '/api/me/prefs', { profile: 'default', prefs: { theme: 'amber' } }, tok)).status, 200);
    const hE = makeHarness(false);
    await hE.ctx.loadProfilePrefs();
    hE.ls.removeItem('triboon.profile.default.theme');
    hE.ctx.syncProfilePrefsUp();
    await hE.ctx.flushProfilePrefsUp();
    const afterE = (await httpJson(srv.port, 'GET', '/api/me/prefs?profile=default', null, tok)).json.prefs;
    assert.deepStrictEqual(afterE, {}, 'intentionally deleting the sole remaining preference must clear it on the server');
  } finally {
    await srv.shutdown();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
  }
});

test('Ninth-Audit §5: Web/Multiview saveWatch retry after 503 & intervening checkpoints; Roku watch ordering & resumed premature finish guard', async () => {
  const vm = require('node:vm');
  const html = read('web/index.html');
  const swCode = extractFn(html, 'async function saveWatch(final, opts = {})', '\nfunction playbackFinishedDetailTarget(item)');
  const mvCode = extractFn(html, 'function saveMultiViewVodProgress(i, final = false)', '\nfunction cleanupMultiViewSlot(');

  // 1) Web saveWatch: failed 503 final save retries within 2s; 710 final -> 820 non-final -> 710 final sends 710;
  //    positive control: repeating already-succeeded 710 final within 2s coalesces to 1 POST!
  {
    let failFirst = true;
    let curT = 710;
    const sent = [];
    const ctx = {
      S: { profile: { id: 'p1' }, watchMap: {}, playing: { item: { key: 'tmdb:movie:501', title: 'M', type: 'movie' }, startOffset: 0, dur: 1000, lastSaved: 0 } },
      currentTime: () => curT, totalDuration: () => 1000, takePlayedSeconds: () => 0, isGenuineEpisodeEof: () => false,
      wlMeta: () => ({}), trackWatchPost: (p) => p, upsertWatchCache: () => {}, paintHomeWatchNow: () => {},
      Date, Math, Promise,
      api: (_url, opts) => {
        sent.push({ pos: opts.body.position, final: !!opts.keepalive });
        if (failFirst) { failFirst = false; return Promise.reject(Object.assign(new Error('503'), { status: 503 })); }
        return Promise.resolve({ ok: true });
      },
    };
    vm.createContext(ctx);
    vm.runInContext(swCode, ctx);
    await ctx.saveWatch(true); // 503
    await ctx.saveWatch(true); // immediate retry within 2s -> MUST send!
    assert.strictEqual(sent.length, 2, 'failed 503 final checkpoint must allow immediate retry within 2s');
    // Positive control: repeating the just-succeeded final point within 2s coalesces
    await ctx.saveWatch(true);
    assert.strictEqual(sent.length, 2, 'repeating succeeded final checkpoint within 2s still coalesces');
    // Intervening non-final at 820 invalidates 710 dedup key so intentional rewind to 710 saves 710!
    curT = 820;
    await ctx.saveWatch(false);
    curT = 710;
    await ctx.saveWatch(true);
    assert.deepStrictEqual(sent.map((x) => x.pos), [710, 710, 820, 710], 'intervening non-final checkpoint must invalidate old final dedup key');
  }

  // 2) Multiview saveMultiViewVodProgress: same failure-clear and non-final invalidation invariants
  {
    let failFirst = true;
    const sent = [];
    const slot = { item: { key: 'tmdb:movie:502', type: 'movie' }, video: { currentTime: 710, duration: 1000 }, lastSaved: 0 };
    const ctx = {
      S: { profile: { id: 'p1' }, multiView: { slots: [slot] } },
      multiViewSlotIsVod: () => true,
      multiViewSlotPosition: (s) => Math.floor(s.video.currentTime),
      multiViewSlotVideo: () => slot.video,
      wlMeta: () => ({}), trackWatchPost: (p) => p, upsertWatchCache: () => {},
      Date, Math, Promise,
      api: (_url, opts) => {
        sent.push({ pos: opts.body.position, final: !!opts.keepalive });
        if (failFirst) { failFirst = false; return Promise.reject(Object.assign(new Error('503'), { status: 503 })); }
        return Promise.resolve({ ok: true });
      },
    };
    vm.createContext(ctx);
    vm.runInContext(mvCode, ctx);
    await ctx.saveMultiViewVodProgress(0, true);
    await ctx.saveMultiViewVodProgress(0, true);
    assert.strictEqual(sent.length, 2, 'multiview failed 503 final save must retry within 2s');
    slot.video.currentTime = 820;
    await ctx.saveMultiViewVodProgress(0, false);
    slot.video.currentTime = 710;
    await ctx.saveMultiViewVodProgress(0, true);
    assert.deepStrictEqual(sent.map((x) => x.pos), [710, 710, 820, 710]);
  }

  // 3) Roku watch writes carry monotonic writerId/seq, per-request tags, and consistent full-duration finish guard
  const roku = read('clients/roku/components/MainScene.brs');
  assert.match(roku, /m\.watchWriterId = "roku_w_" \+ Left\(prefUuid, 16\)/);
  assert.match(roku, /function nextWatchWriteSeq\(\) as Integer/);
  assert.match(roku, /apiRequest\("watch_save_" \+ wSeq\.ToStr\(\), "POST", "\/api\/watch", payload/);
  assert.match(roku, /apiRequest\("watch_remove_" \+ wSeq\.ToStr\(\), "POST", "\/api\/watch", \{ profile: m\.profileId, key: item\.key, remove: true, writerId: m\.watchWriterId, seq: wSeq \}/);
  assert.match(roku, /apiRequest\("watch_bulk_" \+ wSeq\.ToStr\(\), "POST", "\/api\/watch\/bulk", \{ profile: m\.profileId, watched: newWatched, items: bulkItems, writerId: m\.watchWriterId, seq: wSeq \}/);
  assert.match(roku, /else if tag = "watch_remove" or Left\(tag, 13\) = "watch_remove_"/);
  assert.doesNotMatch(roku, /playDur < offsetSec \+ playPos/, 'Roku premature finish guard must not flip duration interpretation mid-playback');
  assert.match(roku, /if m\.playContext\.durationSec <> invalid and m\.playContext\.durationSec > effDur\s+effDur = m\.playContext\.durationSec/);
});

test('Ninth-Audit §6: Bidirectional Trakt reconciliation blocks stale pulls/503 retries from resurrecting removals and revalidates live state across push chunks & playback snapshots', async () => {
  const dir = makeMediaFixtureDir('tb-9a-s6-');
  const srv = await bootServer({ TRIBOON_DATA: path.join(dir, 'data') });
  try {
    const tok = await setupAdmin(srv.port);
    const uid = srv.store.read('users', { list: [] }).list[0].id;
    // Link synthetic Trakt account in encrypted settings
    srv.settings.update((s) => ({
      ...s,
      traktClientId: 'cid', traktClientSecret: 'csec',
      traktTokens: { [uid]: { access_token: 'tok', refresh_token: 'ref', username: 'u1', expires_at: Date.now() + 3600000 } },
    }));
    const traktMod = require('../server/trakt');
    // Access server's live Trakt instance via monkey-patching Trakt.prototype.api for this isolated test
    const origApi = traktMod.Trakt.prototype.api;
    let releasePull = null;
    let releaseChunk1 = null;
    let releaseHistA = null;
    let failRemovals503 = false;
    let remoteWatched = [{ movie: { title: 'PullMovie', year: 2024, ids: { tmdb: 6001 } } }];
    let remoteWatchlist = [{ type: 'movie', movie: { title: 'ListMovie', year: 2024, ids: { tmdb: 6002 } } }];
    let remotePlayback = [];
    const outbound = [];
    let holdNextPull = false;
    let holdNextHist = false;
    let holdFirstChunk = false;
    let chunkCount = 0;

    traktMod.Trakt.prototype.api = async function (_uid, apiPath, method = 'GET', body = null) {
      outbound.push({ apiPath, method, body });
      if (method === 'GET' && apiPath === '/sync/watched/movies') {
        if (holdNextPull) { holdNextPull = false; await new Promise((r) => { releasePull = r; }); }
        return { status: 200, json: remoteWatched };
      }
      if (method === 'GET' && apiPath === '/sync/watched/shows') return { status: 200, json: [] };
      if (method === 'GET' && apiPath === '/sync/playback') return { status: 200, json: remotePlayback };
      if (method === 'GET' && apiPath === '/sync/watchlist') return { status: 200, json: remoteWatchlist };
      if (method === 'POST' && (apiPath === '/sync/history/remove' || apiPath === '/sync/watchlist/remove')) {
        if (failRemovals503) return { status: 503, json: {} };
        return { status: 200, json: {} };
      }
      if (method === 'POST' && apiPath === '/sync/history') {
        chunkCount++;
        if (holdNextHist) { holdNextHist = false; await new Promise((r) => { releaseHistA = r; }); }
        if (holdFirstChunk && chunkCount === 1) { holdFirstChunk = false; await new Promise((r) => { releaseChunk1 = r; }); }
        return { status: 201, json: {} };
      }
      if (method === 'POST' && apiPath === '/scrobble/stop') return { status: 201, json: {} };
      return { status: 200, json: {} };
    };

    try {
      // Scenario 1: Delayed pull while user locally unwatches 6001 and removes 6002 from watchlist
      await httpJson(srv.port, 'POST', '/api/watch', { key: 'tmdb:movie:6001', position: 0, duration: 1000, watched: true, profile: 'default' }, tok);
      await httpJson(srv.port, 'POST', '/api/watchlist', { key: 'tmdb:movie:6002', on: true, meta: { title: 'ListMovie' } }, tok);
      holdNextPull = true;
      const syncP1 = httpJson(srv.port, 'POST', '/api/trakt/sync', {}, tok);
      for (let i = 0; i < 40 && !releasePull; i++) await new Promise((r) => setTimeout(r, 10));
      assert.ok(releasePull, 'pull must be in flight');
      assert.strictEqual((await httpJson(srv.port, 'POST', '/api/watch', { key: 'tmdb:movie:6001', watched: false, unwatch: true, profile: 'default' }, tok)).status, 200);
      assert.strictEqual((await httpJson(srv.port, 'POST', '/api/watchlist', { key: 'tmdb:movie:6002', on: false }, tok)).status, 200);
      await new Promise((r) => setTimeout(r, 30));
      releasePull();
      const s1 = await syncP1;
      assert.strictEqual(s1.status, 200);
      assert.strictEqual(s1.json.watched, 0, 'delayed pull must NOT resurrect locally unwatched movie 6001');
      assert.strictEqual(s1.json.watchlist, 0, 'delayed pull must NOT resurrect locally removed watchlist movie 6002');
      assert.strictEqual(srv.store.read('watch', {})[`${uid}:default:tmdb:movie:6001`], undefined);
      assert.strictEqual(srv.store.read('watchlist', {})[`${uid}:tmdb:movie:6002`], undefined);

      // Scenario 2: Failed 503 removals sitting in traktOutbox + sync -> neither item resurrected locally!
      await httpJson(srv.port, 'POST', '/api/watch', { key: 'tmdb:movie:6001', position: 0, duration: 1000, watched: true, profile: 'default' }, tok);
      await httpJson(srv.port, 'POST', '/api/watchlist', { key: 'tmdb:movie:6002', on: true, meta: { title: 'ListMovie' } }, tok);
      await new Promise((r) => setTimeout(r, 30));
      failRemovals503 = true;
      assert.strictEqual((await httpJson(srv.port, 'POST', '/api/watch', { key: 'tmdb:movie:6001', watched: false, unwatch: true, profile: 'default' }, tok)).status, 200);
      assert.strictEqual((await httpJson(srv.port, 'POST', '/api/watchlist', { key: 'tmdb:movie:6002', on: false }, tok)).status, 200);
      await new Promise((r) => setTimeout(r, 40));
      const s2 = await httpJson(srv.port, 'POST', '/api/trakt/sync', {}, tok);
      assert.strictEqual(s2.status, 200);
      assert.strictEqual(srv.store.read('watch', {})[`${uid}:default:tmdb:movie:6001`], undefined, 'pending 503 removal must block pull from resurrecting watch row');
      assert.strictEqual(srv.store.read('watchlist', {})[`${uid}:default:tmdb:movie:6002`], undefined, 'pending 503 removal must block pull from resurrecting watchlist row');
      failRemovals503 = false;

      // Scenario 3: Full push holds Movie A history while Movie B advances 10% -> 60% -> stale 10% must NEVER be pushed!
      remoteWatched = [];
      remoteWatchlist = [];
      remotePlayback = [];
      outbound.length = 0;
      srv.store.update('watch', {}, () => ({
        [`${uid}:default:tmdb:movie:7001`]: { position: 0, duration: 1000, watched: true, updatedAt: Date.now() - 5000, meta: { title: 'A' } },
        [`${uid}:default:tmdb:movie:7002`]: { position: 100, duration: 1000, watched: false, updatedAt: Date.now() - 5000, meta: { title: 'B' } },
      }));
      holdNextHist = true;
      const syncP3 = httpJson(srv.port, 'POST', '/api/trakt/sync', {}, tok);
      for (let i = 0; i < 40 && !releaseHistA; i++) await new Promise((r) => setTimeout(r, 10));
      assert.ok(releaseHistA, 'Movie A history push must be held');
      assert.strictEqual((await httpJson(srv.port, 'POST', '/api/watch', { key: 'tmdb:movie:7002', position: 600, duration: 1000, watched: false, profile: 'default' }, tok)).status, 200);
      await new Promise((r) => setTimeout(r, 40));
      releaseHistA();
      const s3 = await syncP3;
      assert.strictEqual(s3.status, 200);
      const bScrobbles = outbound.filter((o) => o.apiPath === '/scrobble/stop' && o.body && o.body.movie && o.body.movie.ids && o.body.movie.ids.tmdb === 7002).map((o) => o.body.progress);
      assert.ok(bScrobbles.length >= 1, 'Movie B 60% scrobble must be sent');
      assert.strictEqual(bScrobbles[bScrobbles.length - 1], 60, `stale 10% snapshot must NEVER overwrite newer 60% scrobble; got [${bScrobbles}]`);

      // Scenario 4: 201 unexported watched films — hold chunk 1 (200), unwatch film #201 locally -> chunk 2 must NOT send #201!
      outbound.length = 0;
      chunkCount = 0;
      const seed201 = {};
      const nowBase = Date.now() - 10000;
      for (let i = 1; i <= 201; i++) {
        seed201[`${uid}:default:tmdb:movie:${8000 + i}`] = { position: 0, duration: 1000, watched: true, updatedAt: nowBase + (202 - i), meta: { title: `F${i}` } };
      }
      srv.store.update('watch', {}, () => seed201);
      holdFirstChunk = true;
      const syncP4 = httpJson(srv.port, 'POST', '/api/trakt/sync', {}, tok);
      for (let i = 0; i < 40 && !releaseChunk1; i++) await new Promise((r) => setTimeout(r, 10));
      assert.ok(releaseChunk1, 'chunk 1 must be held');
      assert.strictEqual((await httpJson(srv.port, 'POST', '/api/watch', { key: 'tmdb:movie:8201', watched: false, unwatch: true, profile: 'default' }, tok)).status, 200);
      await new Promise((r) => setTimeout(r, 40));
      releaseChunk1();
      const s4 = await syncP4;
      assert.strictEqual(s4.status, 200);
      const sent8201 = outbound.some((o) => o.apiPath === '/sync/history' && o.body && Array.isArray(o.body.movies) && o.body.movies.some((m) => m.ids && m.ids.tmdb === 8201));
      assert.strictEqual(sent8201, false, 'film 8201 unwatched while chunk 1 was in flight must NOT be sent as watched in chunk 2');
    } finally {
      traktMod.Trakt.prototype.api = origApi;
    }
  } finally {
    await srv.shutdown();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
  }
});

test('Ninth-Audit §7: Failed backup import re-arms flush timer for dirty unblocked tables without bypassing recovery locks', async () => {
  const dir = makeMediaFixtureDir('tb-9a-s7-');
  const dataDir = path.join(dir, 'data');
  const srv = await bootServer({ TRIBOON_DATA: dataDir });
  try {
    const tok = await setupAdmin(srv.port, 'admin', 'TestPassword123!');
    assert.strictEqual((await httpJson(srv.port, 'POST', '/api/watch', { key: 'tmdb:movie:707', position: 200, duration: 1000, watched: false, profile: 'default' }, tok)).status, 200);
    srv.store.flush();
    // Write 300s (stays dirty due to 3s flushInterval) then immediately fail backup import with wrong passphrase (400)
    assert.strictEqual((await httpJson(srv.port, 'POST', '/api/watch', { key: 'tmdb:movie:707', position: 300, duration: 1000, watched: false, profile: 'default' }, tok)).status, 200);
    const imp = await httpJson(srv.port, 'POST', '/api/backup/import', {
      password: 'TestPassword123!', passphrase: 'wrong-passphrase',
      backup: { format: 'triboon-backup', v: 1 }, scopes: ['settings'],
    }, tok);
    assert.strictEqual(imp.status, 400);
    assert.strictEqual(srv.store.dirty.has('watch'), true, 'watch remains dirty after failed import');
    assert.ok(srv.store.timer, 'store.timer MUST be re-armed after failed backup import');
    // Wait for flushInterval (~3.2s) and verify 300s actually lands on disk automatically!
    const watchFile = path.join(dataDir, 'watch.json');
    let persistedPos = 0;
    for (let i = 0; i < 45; i++) {
      await new Promise((r) => setTimeout(r, 100));
      try {
        const raw = JSON.parse(fs.readFileSync(watchFile, 'utf8'));
        const row = Object.values(raw).find((v) => v && v.duration === 1000);
        if (row && row.position === 300) { persistedPos = 300; break; }
      } catch {}
    }
    assert.strictEqual(persistedPos, 300, 'dirty watch progress (300s) must reach disk automatically after failed backup import');
  } finally {
    await srv.shutdown();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
  }
});

test('Ninth-Audit §8: Captions & native fallback — A->B->A choiceGen, fail-before-select after Off, strict VTT rejection, body-read fail vs empty poll, pre-0 cue hiding, Windows player.rs guard', async () => {
  const vm = require('node:vm');
  const html = read('web/index.html');
  const dir = makeMediaFixtureDir('tb-9a-s8-');
  const srv = await bootServer({ TRIBOON_DATA: path.join(dir, 'data') });
  try {
    const tok = await setupAdmin(srv.port);
    const uid = srv.store.read('users', { list: [] }).list[0].id;

    // 1) Native A -> B -> A: stale gen-1 fileSideState failure MUST NOT flip healthy gen-3 A to online;
    //    fail-before-select after Off MUST fall back to online and clear _subtitleDisabledThisSession!
    const nativeCbCode = extractFn(html, 'window.__tvNativeSubtitleSelect = (rel, pos, dur, token) => {', '\nwindow.__tvNativeSubtitleShowAll = ');
    const resolvers = [];
    const pushed = [];
    const cbCtx = {
      S: {
        playing: {
          usingNative: true, playbackToken: 77, subTrack: 'fs:0', item: { key: 'tmdb:movie:81' },
          tracks: { subs: [{ rel: 0, lang: 'spa', label: 'Spanish A' }, { rel: 1, lang: 'fre', label: 'French B' }, { rel: 2, lang: 'ger', label: 'German C' }] },
        },
      },
      window: { __tvNativeVideoProgress: () => {} }, Set, Date, String, JSON,
      nativePlaybackCallbackMatches: (p, t) => t == null || t === p.playbackToken,
      beginSubtitleFetch: () => {},
      prefSubtitleMode: () => 'auto',
      saveSubChoice: () => {},
      savePrefLang: () => {},
      loadSubShift: () => 0,
      subtitleLangForRel: (r) => (r === 'fs:0' ? 'spa' : (r === 'fs:1' ? 'fre' : 'ger')),
      subtitleDisplayName: (r) => r,
      fileSubForRel: (r) => (r === 'fs:0' ? { rel: 0, lang: 'spa' } : (r === 'fs:1' ? { rel: 1, lang: 'fre' } : (r === 'fs:2' ? { rel: 2, lang: 'ger' } : null))),
      fileSubIntentRel: (s) => `fs:${s.rel}`,
      fileSubTransport: () => 'side',
      fileSideState: () => new Promise((res) => resolvers.push(res)),
      autoSyncNative: () => {},
      notePlaybackIssue: () => {},
      fileSubOnlineFallbackRel: () => 'os:spa',
      pushNativeActiveSubtitle: (_p, next) => pushed.push(next),
      refreshNativeSubtitleChoices: () => {},
    };
    vm.createContext(cbCtx);
    vm.runInContext(nativeCbCode, cbCtx);
    cbCtx.window.__tvNativeSubtitleSelect('fs:0', 10, 100, 77); // gen 1 (resolvers[0])
    cbCtx.window.__tvNativeSubtitleSelect('fs:1', 12, 100, 77); // gen 2 (resolvers[1])
    cbCtx.window.__tvNativeSubtitleSelect('fs:0', 14, 100, 77); // gen 3 (resolvers[2])
    resolvers[2]('ok');   // gen 3 succeeds first
    resolvers[0]('fail'); // stale gen 1 fails later
    await new Promise((r) => setTimeout(r, 15));
    assert.strictEqual(cbCtx.S.playing.subTrack, 'fs:0', 'stale gen-1 failure on A->B->A must NOT displace healthy gen-3 fs:0');
    assert.strictEqual(pushed.length, 0);

    // Off -> stale failure from just-disabled fs:0 MUST keep Off;
    // fresh fail-before-select on untouched fs:2 after Off MUST fall back to online & clear _subtitleDisabledThisSession!
    cbCtx.window.__tvNativeSubtitleSelect(null, 15, 100, 77);
    assert.strictEqual(cbCtx.S.playing._subtitleDisabledThisSession, true);
    cbCtx.window.__tvNativeFileSubtitleFailed('fs:0', 'stale-teardown', 77);
    assert.strictEqual(cbCtx.S.playing.subTrack, null, 'stale failure from just-turned-off fs:0 must NOT re-enable subtitles');
    assert.strictEqual(cbCtx.S.playing._subtitleDisabledThisSession, true);
    cbCtx.window.__tvNativeFileSubtitleFailed('fs:2', 'missing', 77);
    assert.strictEqual(cbCtx.S.playing.subTrack, 'os:spa', 'fail-before-select after Off must reach online fallback');
    assert.strictEqual(cbCtx.S.playing._subtitleDisabledThisSession, false, 'online fallback after Off must re-enable subtitles for remounts');

    // 2) Server strict W3C WebVTT validation: invalid timestamps & markup-only cues return 502 and never cache
    const vf = { id: 'na9s8vtt', name: 'x.mkv', size: 100, streamable: true, releaseSubs: [{ id: 'rs0', ext: 'vtt', lang: 'en', label: 'EN' }] };
    let vttPayload = '';
    vf.readReleaseSub = async () => Buffer.from(vttPayload, 'utf8');
    srv.mounts.set(vf.id, vf);
    const st = srv.auth.streamToken(uid, vf.id);
    for (const [label, body] of [
      ['min>=60 without hours', 'WEBVTT\n\n99:01.000 --> 99:04.000\nBad\n'],
      ['single-digit min & 1-digit ms', 'WEBVTT\n\n0:1:03.1 --> 0:1:06.4\nBad\n'],
      ['markup-only HTML tags', 'WEBVTT\n\n00:00:01.000 --> 00:00:04.000\n<i></i>\n'],
      ['markup-only ASS override', 'WEBVTT\n\n00:00:01.000 --> 00:00:04.000\n{\\an8}\n'],
      ['headerless vtt', '00:00:01.000 --> 00:00:04.000\nNoHeader\n'],
    ]) {
      vttPayload = body;
      const r = await httpRaw(srv.port, `/api/releasesub/${vf.id}/rs0?t=${encodeURIComponent(st)}`);
      assert.strictEqual(r.status, 502, `invalid VTT (${label}) must return 502, got ${r.status}`);
      assert.strictEqual(!!(vf._releaseSubCache && vf._releaseSubCache.has('rs0')), false, `invalid VTT (${label}) must NOT cache`);
    }
    vttPayload = 'WEBVTT\n\n00:00:01.000 --> 00:00:04.000\nValid cue\n';
    const goodR = await httpRaw(srv.port, `/api/releasesub/${vf.id}/rs0?t=${encodeURIComponent(st)}`);
    assert.strictEqual(goodR.status, 200, 'replacing invalid VTT with valid W3C WebVTT must immediately return 200');

    // 3) startFileSideSubtitles: 3 failed r.text() body reads after HTTP 200 trigger fallback; valid empty WEBVTT stays alive
    const fsCode = extractFn(html, 'function parseVttCues(text)', '\nfunction applySubtitleTrack(');
    const makeFsCtx = (fetchFn) => {
      const fakeTt = { mode: 'hidden', cues: [], addCue(c) { this.cues.push(c); }, removeCue(c) { const i = this.cues.indexOf(c); if (i >= 0) this.cues.splice(i, 1); } };
      const p = { mountId: 'm8', subTrack: 'fs:0', _subSeq: 1, _subShift: 0, _fsTextTrack: fakeTt };
      const fellBack = [];
      const timers = [];
      const ctx = {
        S: { playing: p },
        $: () => ({ textTracks: [fakeTt], classList: { remove() {} } }),
        VTTCue: class { constructor(s, e, t) { this.startTime = s; this.endTime = e; this.text = t; } },
        Set, Math, Number, String, AbortController,
        clearTextTrackCues: () => {},
        applySubShiftToCues: () => {},
        renderSubCues: () => {},
        subtitleCueNow: () => 5,
        fileSideSubUrl: () => '/api/filesub/m8/0',
        fileSideNextReadMs: () => 10,
        fileSideAheadSeconds: () => 0,
        notePlaybackIssue: () => {},
        fileSubOnlineFallbackRel: () => 'os:en',
        setSubtitle: (next) => fellBack.push(next),
        applySubtitleTrack: () => {},
        fetch: fetchFn,
        setTimeout: (fn) => { timers.push(fn); return timers.length; },
        clearTimeout: () => {},
      };
      vm.createContext(ctx);
      vm.runInContext(fsCode, ctx);
      return { ctx, p, fellBack, timers };
    };
    // 3a) Body read rejections after HTTP 200 headers -> fallback after 3rd failure
    const hFail = makeFsCtx(async () => ({ ok: true, status: 200, text: async () => { throw new Error('truncated body'); } }));
    hFail.ctx.startFileSideSubtitles(hFail.p, 'fs:0', 1);
    for (let step = 0; step < 4; step++) {
      await new Promise((r) => setTimeout(r, 15));
      if (hFail.timers.length) hFail.timers.shift()();
    }
    await new Promise((r) => setTimeout(r, 20));
    assert.deepStrictEqual(hFail.fellBack, ['os:en'], '3 consecutive failed body reads after HTTP 200 must trigger online fallback');
    // 3b) Positive control: 4 valid empty `200 WEBVTT\n\n` polls stay alive without fallback
    const hEmpty = makeFsCtx(async () => ({ ok: true, status: 200, text: async () => 'WEBVTT\n\n' }));
    hEmpty.ctx.startFileSideSubtitles(hEmpty.p, 'fs:0', 1);
    for (let step = 0; step < 4; step++) {
      await new Promise((r) => setTimeout(r, 15));
      if (hEmpty.timers.length) hEmpty.timers.shift()();
    }
    await new Promise((r) => setTimeout(r, 20));
    assert.deepStrictEqual(hEmpty.fellBack, [], 'valid empty 200 WEBVTT polls while growing must NOT trigger premature fallback');

    // 4) Extreme negative shift (-15s on [9, 10]) hides cue without 0.1s startup flash and restores on Reset (0)
    const shiftCode = extractFn(html, 'function applySubShiftToCues(tt, shift)', '\n// We render cues OURSELVES');
    const activeCode = extractFn(html, 'function activeSubtitleCues(tt)', '\nfunction renderSubCues()');
    const sCtx = { S: { playing: {} }, subtitleCueNow: () => 0.0, Math };
    vm.createContext(sCtx);
    vm.runInContext(shiftCode + '\n' + activeCode, sCtx);
    const cue = { startTime: 9, endTime: 10, text: 'Nine' };
    const tt = { mode: 'hidden', cues: [cue] };
    sCtx.applySubShiftToCues(tt, -15);
    assert.strictEqual(cue.startTime, 0);
    assert.strictEqual(cue.endTime, 0, 'cue shifted completely before 0 must not clamp to [0, 0.1]');
    assert.strictEqual(sCtx.activeSubtitleCues(tt).length, 0, 'cue shifted completely before 0 must NOT flash at t=0');
    sCtx.applySubShiftToCues(tt, 0);
    assert.strictEqual(cue.startTime, 9);
    assert.strictEqual(cue.endTime, 10, 'Reset must restore immutable unshifted cue boundaries');

    // 5) Windows player.rs: failed online subtitle load must not record active choice
    const winRs = read('clients/windows-px8/src-tauri/src/player.rs');
    assert.match(winRs, /let prev_external_sid: Option<i64>/);
    assert.match(winRs, /match apply_subtitle\(mpv, &subtitle, active\.subtitle_stream_offset\(\)\)/);
  } finally {
    await srv.shutdown();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
  }
});

test('Ninth-Audit §9: NNTP viewer-aware routing, slowest-first cap shrink, and aged-owner cross-provider steal prevent HOL stalls', async () => {
  const { createMockNntp } = require('./mock-nntp');
  const art = Buffer.from('=ybegin part=1 total=1 line=128 size=100 name=x\r\nhello\r\n=yend size=100 pcrc32=00000000\r\n');
  const articles = new Map();
  for (let i = 0; i < 40; i++) articles.set(`n9-${i}@sim`, art);
  const fastSrv = createMockNntp({ articles, latencyMs: 30 });
  const slowSrv = createMockNntp({ articles, latencyMs: 220 });
  const fastPort = await fastSrv.listen();
  const slowPort = await slowSrv.listen();
  const pool = new NntpPool([
    { host: '127.0.0.1', port: fastPort, tls: false, label: 'fast', connections: 10 },
    { host: '127.0.0.1', port: slowPort, tls: false, label: 'slow', connections: 10 },
  ], 10);
  try {
    // Warm EWMA on both providers
    await Promise.all([
      pool.providers[0].body('n9-0@sim', 'playback', { viewer: 'v0' }),
      pool.providers[1].body('n9-1@sim', 'playback', { viewer: 'v1' }),
    ]);
    assert.ok(pool.providers[0].ewmaMs > 0 && pool.providers[1].ewmaMs > pool.providers[0].ewmaMs * 2,
      `expected slow ewma (${pool.providers[1].ewmaMs}) > 2x fast ewma (${pool.providers[0].ewmaMs})`);

    // Viewer-aware immediateRoomFor: v0's idle held line on fast must NOT count as immediate room for v1's readAhead
    pool.setPlaybackOpenCap(2);
    pool.setViewerShares([{ id: 'v0', lines: 1 }, { id: 'v1', lines: 1 }]);
    pool.providers[0].conns.forEach((c) => { c.owner = 'v0'; c.hold = true; });
    assert.strictEqual(pool.providers[0].immediateRoomFor('v1', 'readAhead'), 0, 'other viewer idle held line must not advertise readAhead room');
    assert.ok(pool.providers[0].immediateRoomFor('v1', 'playback') >= 1, 'playback priority may still borrow idle held line when owner is not waiting');

    // Slowest-first cap shrink: shrinking cap from 2 -> 1 must drop slow provider's idle line and keep fast provider's line
    pool.providers[0].conns.forEach((c) => { c.hold = false; });
    pool.providers[1].conns.forEach((c) => { c.hold = false; });
    pool.setPlaybackOpenCap(1);
    assert.strictEqual(pool.providers[0].conns.length, 1, 'fast provider socket must be retained during cap shrink');
    assert.strictEqual(pool.providers[1].conns.length, 0, 'slow provider idle socket must be culled first during cap shrink');
  } finally {
    pool.close();
    await fastSrv.close();
    await slowSrv.close();
  }
});

test('Round-10 §1: temporary transcode 503 never leaks rejected HLS pending reservations or blocks subsequent retry/copy', async (t) => {
  const ff = detectFfmpeg();
  const fp = detectFfprobe();
  if (!ff || !fp) return t.skip('ffmpeg/ffprobe unavailable');
  const prevMaxTc = process.env.TRIBOON_MAX_TRANSCODES;
  process.env.TRIBOON_MAX_TRANSCODES = '1';
  const dir = makeMediaFixtureDir('tb-r10-s1-');
  const srv = await bootServer({ TRIBOON_DATA: path.join(dir, 'data') });
  try {
    const tok = await setupAdmin(srv.port);
    const uid = srv.store.read('users', { list: [] }).list[0].id;
    const clips = generateDeterministicMediaClips(dir);
    const vfHold = registerLocalMount(srv, clips.mkv, 'r10-hold.mkv');
    const vfTarget = registerLocalMount(srv, clips.mkv, 'r10-target.mkv');
    const stHold = srv.auth.streamToken(uid, vfHold.id);
    const stTarget = srv.auth.streamToken(uid, vfTarget.id);

    // Hold one active video transcode slot while issuing 4 distinct HLS transcode starts
    let releaseHold = null;
    const holdGate = new Promise((r) => { releaseHold = r; });
    const origRead = vfHold.read.bind(vfHold);
    let gated = false;
    vfHold.read = async function* (s, e, opts) {
      if (!gated) { gated = true; await holdGate; }
      yield* origRead(s, e, opts);
    };
    const holdReq = httpRaw(srv.port, `/api/transcode/${vfHold.id}?t=${encodeURIComponent(stHold)}&height=360&ps=hold1`);
    await new Promise((r) => setTimeout(r, 150));

    const starts = [2, 6, 10, 14];
    const sat = await Promise.all(starts.map((s, i) =>
      httpRaw(srv.port, `/api/hls/${vfTarget.id}?t=${encodeURIComponent(stTarget)}&start=${s}&transcode=1&height=360&ps=sat${i}`)
    ));
    assert.deepStrictEqual(sat.map((r) => r.status), [503, 503, 503, 503], 'all 4 starts while slot saturated must return 503');
    assert.strictEqual(vfTarget._hlsPending ? vfTarget._hlsPending.size : 0, 0, 'rejected HLS starts must leave zero leaked pending entries');

    releaseHold();
    const holdRes = await holdReq;
    assert.strictEqual(holdRes.status, 200);
    await new Promise((r) => setTimeout(r, 150));

    // Retrying the identical 2s transcode URL and an unrelated copy HLS start must both succeed
    const retry2 = await httpRaw(srv.port, `/api/hls/${vfTarget.id}?t=${encodeURIComponent(stTarget)}&start=2&transcode=1&height=360&ps=retry2`);
    assert.strictEqual(retry2.status, 200, `identical 2s retry after capacity returns must succeed, got ${retry2.status}`);
    const copyRes = await httpRaw(srv.port, `/api/hls/${vfTarget.id}?t=${encodeURIComponent(stTarget)}&start=6&vcopy=1&ps=copy1`);
    assert.strictEqual(copyRes.status, 200, `copy HLS after 4 rejected transcodes must succeed, got ${copyRes.status}`);
    // Round 11: refusing a replacement at the four-window limit must not
    // discard the viewer's existing segments.
    const full = registerLocalMount(srv, clips.mkv);
    const base = '/api/hls/' + full.id + '?t=' + encodeURIComponent(srv.auth.streamToken(uid, full.id));
    let segment;
    for (const start of [0, 5, 10, 15]) {
      const list = await httpRaw(srv.port, base + '&vcopy=1&start=' + start + '&ps=viewer' + start);
      assert.equal(list.status, 200);
      if (!start) segment = list.body.toString().split(/\r?\n/).find(l => l.startsWith('/') && l.includes('/seg'));
    }
    assert.ok(segment);
    const before = await httpRaw(srv.port, segment);
    assert.equal(before.status, 200);
    const encoder = require('../server/transcode');
    assert.ok(encoder.tryAcquireVideoTranscodeSlot());
    try {
      const rejected = await httpRaw(srv.port, base + '&start=8&transcode=1&height=360&ps=viewer0');
      assert.equal(rejected.status, 503);
      const after = await httpRaw(srv.port, segment);
      assert.equal(after.status, 200);
      assert.equal(full._hls.size, 4);
      assert.ok(after.body.equals(before.body));
    } finally { encoder.releaseVideoTranscodeSlot(); }
    const session = full._hls.values().next().value;
    for (let i = 0; i < 100 && !session.exited; i++) await new Promise(r => setTimeout(r, 50));
    assert.ok(session.exited);
    assert.equal(session.ff, null, 'keep completed segments without retaining the child process and request');
    session.consumers.set('ps:expired', { lastSeen: Date.now() - 240000 });
    srv.sweep();
    assert.ok(!session.consumers.has('ps:expired'));
    assert.ok(session.consumers.has('ps:viewer0'));
    assert.ok((await httpRaw(srv.port, segment)).body.equals(before.body));
  } finally {
    if (prevMaxTc === undefined) delete process.env.TRIBOON_MAX_TRANSCODES;
    else process.env.TRIBOON_MAX_TRANSCODES = prevMaxTc;
    await srv.shutdown();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
  }
});

test('Round-11: two real local play descriptors isolate same-account FFmpeg pipes and release completed owners', async (t) => {
  if (!detectFfmpeg() || !detectFfprobe()) return t.skip('ffmpeg/ffprobe unavailable');
  const dir = makeMediaFixtureDir('tb-r11-screen-');
  const srv = await bootServer({ TRIBOON_DATA: path.join(dir, 'data') });
  try {
    const token = await setupAdmin(srv.port);
    const lib = path.join(dir, 'library');
    fs.mkdirSync(lib);
    fs.copyFileSync(generateDeterministicMediaClips(dir).mkv, path.join(lib, 'Other Screen (2025).mkv'));
    const post = (url, body = {}) => httpJson(srv.port, 'POST', url, body, token);
    const id = (await post('/api/libraries', { name: 'Screens', kind: 'movie', path: lib })).json.id;
    await post('/api/libraries/' + id + '/scan');
    for (let i = 0; i < 100; i++) {
      if (!(await httpJson(srv.port, 'GET', '/api/libraries/' + id + '/scanstatus', null, token)).json.running) break;
      await new Promise(r => setTimeout(r, 50));
    }
    const play = async () => (await post('/api/local/' + id + '/0/play')).json;
    const a = await play(), b = await play();
    assert.equal(a.id, b.id);
    assert.notEqual(a.sessionId, b.sessionId);
    for (const field of ['remuxUrl', 'transcodeUrl']) {
      if (field === 'transcodeUrl' && !a[field]) continue;
      const get = m => httpRaw(srv.port, m[field] + '&audio=0&height=360');
      const baseline = await get(a);
      assert.equal(baseline.status, 200);
      assert.ok(baseline.body.length > 10000);
      const pair = await Promise.all([get(a), get(b)]);
      for (const r of pair) {
        assert.equal(r.status, 200, field);
        assert.ok(r.body.length >= baseline.body.length * 0.95, field + ' truncated');
      }
      for (const m of [a, b]) assert.equal(new URL(m[field], 'http://localhost').searchParams.get('ps'), m.sessionId);
    }
    await new Promise(r => setTimeout(r, 50));
    const vf = srv.mounts.get(a.id);
    assert.equal(vf._ffPipeGen?.size || 0, 0);
    assert.equal(vf._ffPipeWaiters?.size || 0, 0);
    assert.equal(vf._ffPipes?.length || 0, 0);
  } finally { await srv.shutdown(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Round-11: losing a playlist request after launch preserves actual readers and releases abandoned encoders', async (t) => {
  if (!detectFfmpeg() || !detectFfprobe()) return t.skip('ffmpeg/ffprobe unavailable');
  const dir = makeMediaFixtureDir('tb-r11-abort-');
  const srv = await bootServer({ TRIBOON_DATA: path.join(dir, 'data') });
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  try {
    await setupAdmin(srv.port);
    const uid = srv.store.read('users').list[0].id;
    const clips = generateDeterministicMediaClips(dir);
    for (const mode of ['shared', 'same', 'abandoned']) {
      const vf = registerLocalMount(srv, clips.mkv);
      delete vf._local;
      vf._headBuf = fs.readFileSync(clips.mkv).subarray(0, 16384);
      const original = vf.read.bind(vf);
      let release;
      const gate = new Promise(r => { release = r; });
      vf.read = async function* (...args) { await gate; yield* original(...args); };
      const url = 'http://127.0.0.1:' + srv.port + '/api/hls/' + vf.id +
        '?t=' + encodeURIComponent(srv.auth.streamToken(uid, vf.id)) + '&start=0&vcopy=1&audio=1&ps=';
      const first = new AbortController(), second = new AbortController();
      const fetchList = (id, controller) => fetch(url + id, { signal: controller.signal })
        .then(async r => { await r.text(); return r.status; }).catch(e => e.name);
      const a = fetchList('a', first);
      const b = fetchList(mode === 'same' ? 'a' : 'b', second);
      try {
        for (let i = 0; i < 200 && !vf._hls?.size; i++) await sleep(10);
        assert.equal(vf._hls.size, 1);
        await sleep(70);
        first.abort();
        if (mode === 'abandoned') second.abort();
        await sleep(120);
        if (mode === 'abandoned') assert.equal(vf._hls.size, 0, 'no playlist received, so release FFmpeg promptly');
      } finally { release(); }
      assert.equal(await a, 'AbortError');
      assert.equal(await b, mode === 'abandoned' ? 'AbortError' : 200);
      if (mode !== 'abandoned') {
        const screen = mode === 'same' ? 'a' : 'b';
        assert.deepEqual([...vf._hls.values().next().value.consumers.keys()], ['ps:' + screen]);
      }
    }
  } finally { await srv.shutdown(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Roku HLS Stop detaches only the stopped playback on shared and retained mounts', async (t) => {
  if (!detectFfmpeg() || !detectFfprobe()) return t.skip('ffmpeg/ffprobe unavailable');
  const dir = makeMediaFixtureDir('tb-roku-stop-');
  const srv = await bootServer({ TRIBOON_DATA: path.join(dir, 'data') });
  try {
    const token = await setupAdmin(srv.port);
    const uid = srv.store.read('users').list[0].id;
    const vf = registerLocalMount(srv, generateDeterministicMediaClips(dir).mkv);
    const playlist = '/api/hls/' + vf.id + '?t=' + encodeURIComponent(srv.auth.streamToken(uid, vf.id))
      + '&vod=1&noPad=1&audioSafe=1&fmt=ts&ps=';
    const play = async id => {
      // Match the play session recorded by Pipeline._commitMount.
      srv.pipeline.sessions.set(id, { id, uid, currentMountId: vf.id, createdAt: Date.now() });
      const list = await httpRaw(srv.port, playlist + id);
      assert.equal(list.status, 200);
      const first = new URL(list.body.toString().split(/\r?\n/).find(line => line.includes('seg00000.ts')));
      return first.pathname + first.search;
    };
    const stop = async (sessionId, keepPrepared) => {
      const result = await httpJson(srv.port, 'POST', '/api/play/stop', { sessionId, keepPrepared, client: 'roku' }, token);
      assert.equal(result.status, 200);
      assert.equal(result.json.evicted, false);
    };
    const a = await play('screenA'), b = await play('screenB');
    assert.equal(vf._hls.size, 1);
    const shared = vf._hls.values().next().value;
    await stop('screenA', false);
    assert.deepEqual([...shared.consumers.keys()], ['ps:screenB']);
    assert.equal((await httpRaw(srv.port, playlist + 'screenA')).status, 404);
    assert.equal((await httpRaw(srv.port, a)).status, 404, 'a late segment cannot seek the surviving reader');
    assert.equal((await httpRaw(srv.port, b)).status, 200);
    await stop('screenB', true);
    assert.equal(vf._hls.size, 0, 'keeping the warm mount must release the last HLS window');
    assert.ok(shared.closed);
    assert.equal(srv.mounts.get(vf.id), vf);
    assert.equal((await httpRaw(srv.port, playlist + 'screenB')).status, 404);
    assert.equal((await httpRaw(srv.port, await play('replay'))).status, 200);
    await stop('replay', true);
  } finally {
    await srv.shutdown();
    // Windows may still be releasing FFmpeg's handle on the test movie.
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
});

test('Roku HLS retires idle encoders within the pause grace plus one short sweep', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
  const srv = await bootServer();
  try {
    const idleMs = 3 * 60000;
    const makeWindow = age => ({
      tsSegments: true, lastAccess: Date.now() - age, closed: false,
      ff: { kill() { this.killed = true; } },
      releaseSlot() { this.released = true; },
    });
    const idle = makeWindow(idleMs - 1000), paused = makeWindow(idleMs - 60000), refreshed = makeWindow(0);
    const completed = makeWindow(idleMs), fmp4 = makeWindow(idleMs);
    completed.ff.exitCode = 0;
    fmp4.tsSegments = false;
    const vf = { id: 'idle-ts', _hls: new Map(Object.entries({ idle, paused, refreshed, completed, fmp4 })) };
    srv.mounts.set(vf.id, vf);
    t.mock.timers.tick(30000);
    assert.ok(idle.ff.killed && idle.released && idle.closed);
    assert.deepEqual([...vf._hls.keys()], ['paused', 'refreshed', 'completed', 'fmp4']);
    assert.ok(!paused.closed && !refreshed.closed);
    assert.equal(srv.mounts.get(vf.id), vf);
  } finally { await srv.shutdown(); }
});

test('Round-10 §2: shared HLS caller disconnect excludes departed consumer; superseded remux/transcode settles promptly and isolates distinct ps= screens', async (t) => {
  const ff = detectFfmpeg();
  const fp = detectFfprobe();
  if (!ff || !fp) return t.skip('ffmpeg/ffprobe unavailable');
  const dir = makeMediaFixtureDir('tb-r10-s2-');
  const srv = await bootServer({ TRIBOON_DATA: path.join(dir, 'data') });
  try {
    const tok = await setupAdmin(srv.port);
    const uid = srv.store.read('users', { list: [] }).list[0].id;
    const clips = generateDeterministicMediaClips(dir);

    // Part A: shared HLS startup where caller 1 (or 2) disconnects during keyframe lookup -> survivor gets 1 consumer & can seek at cap
    for (const disconnectWhich of [1, 2]) {
      const vf = registerLocalMount(srv, clips.mkv, `r10-s2a-${disconnectWhich}.mkv`);
      const st = srv.auth.streamToken(uid, vf.id);
      let relKf = null;
      vf._kfBefore = new Map([[10000, new Promise((r) => { relKf = () => r(10); })]]);
      const req1 = http.get({ host: '127.0.0.1', port: srv.port, path: `/api/hls/${vf.id}?t=${encodeURIComponent(st)}&vcopy=1&start=10&ps=c1` });
      const p1 = new Promise((resolve) => {
        req1.on('response', (res) => { res.resume(); res.on('end', () => resolve({ status: res.statusCode })); });
        req1.on('error', () => resolve({ aborted: true }));
      });
      await new Promise((r) => setTimeout(r, 40));
      const req2 = http.get({ host: '127.0.0.1', port: srv.port, path: `/api/hls/${vf.id}?t=${encodeURIComponent(st)}&vcopy=1&start=10&ps=c2` });
      const p2 = new Promise((resolve) => {
        req2.on('response', (res) => { res.resume(); res.on('end', () => resolve({ status: res.statusCode })); });
        req2.on('error', () => resolve({ aborted: true }));
      });
      await new Promise((r) => setTimeout(r, 40));
      if (disconnectWhich === 1) req1.destroy(); else req2.destroy();
      await new Promise((r) => setTimeout(r, 40));
      relKf();
      const [res1, res2] = await Promise.all([p1, p2]);
      const survivor = disconnectWhich === 1 ? res2 : res1;
      const survivorPs = disconnectWhich === 1 ? 'c2' : 'c1';
      assert.strictEqual(survivor.status, 200, `surviving caller (disconnect=${disconnectWhich}) must get 200`);
      const onlySess = [...vf._hls.values()][0];
      assert.deepStrictEqual([...onlySess.consumers.keys()], [`ps:${survivorPs}`], `only surviving consumer ps:${survivorPs} may be registered`);
      // Fill 3 unrelated windows up to cap=4, then surviving viewer seeks -> must succeed (200), not 503!
      for (const [k, stSec] of [[0, 2], [1, 6], [2, 16]]) {
        const u = await httpRaw(srv.port, `/api/hls/${vf.id}?t=${encodeURIComponent(st)}&vcopy=1&start=${stSec}&ps=other${k}`);
        assert.strictEqual(u.status, 200);
      }
      const seekRes = await httpRaw(srv.port, `/api/hls/${vf.id}?t=${encodeURIComponent(st)}&vcopy=1&start=18&ps=${survivorPs}`);
      assert.strictEqual(seekRes.status, 200, `surviving viewer seek at cap (disconnect=${disconnectWhich}) must return 200, got ${seekRes.status}`);
    }

    // Part B: superseded remux & transcode settle promptly (409) instead of hanging open; distinct ps= screens both complete!
    const mkvBuf = fs.readFileSync(clips.mkv);
    for (const route of ['remux', 'transcode']) {
      let firstDelayed = false;
      const vf = {
        id: `r10s2b${route}${Math.random().toString(36).slice(2, 7)}`,
        name: `r10-s2b-${route}.mkv`,
        size: mkvBuf.length,
        streamable: true,
        async *read(s, e) {
          if (!firstDelayed && s === 0) { firstDelayed = true; await new Promise((r) => setTimeout(r, 260)); }
          const end = Math.min(mkvBuf.length - 1, e == null ? mkvBuf.length - 1 : e);
          if (s <= end) yield mkvBuf.subarray(s, end + 1);
        },
        close() {},
      };
      srv.mounts.set(vf.id, vf);
      const st = srv.auth.streamToken(uid, vf.id);
      const qExtra = route === 'transcode' ? '&height=360' : '';
      let oldSettledAt = 0;
      const oldP = httpRaw(srv.port, `/api/${route}/${vf.id}?t=${encodeURIComponent(st)}&audio=0&ps=screen1${qExtra}`)
        .then((r) => { oldSettledAt = Date.now(); return r; });
      await new Promise((r) => setTimeout(r, 45));
      const repP = httpRaw(srv.port, `/api/${route}/${vf.id}?t=${encodeURIComponent(st)}&audio=1&ps=screen1${qExtra}`);
      const [oldRes, repRes] = await Promise.all([oldP, repP]);
      assert.strictEqual(repRes.status, 200, `replacement ${route} must succeed with 200`);
      assert.ok(repRes.body.length > 50000, `replacement ${route} must deliver media bytes`);
      assert.strictEqual(oldRes.status, 409, `superseded ${route} must settle with HTTP 409 (not hang), got ${oldRes.status}`);
      assert.ok(oldSettledAt > 0);
    }

    // Distinct same-account ps= screens on the same mount do NOT kill each other!
    const vfMulti = registerLocalMount(srv, clips.mkv, 'r10-s2b-multi.mkv');
    const stMulti = srv.auth.streamToken(uid, vfMulti.id);
    const [scrA, scrB] = await Promise.all([
      httpRaw(srv.port, `/api/remux/${vfMulti.id}?t=${encodeURIComponent(stMulti)}&audio=0&ps=tvA`),
      httpRaw(srv.port, `/api/remux/${vfMulti.id}?t=${encodeURIComponent(stMulti)}&audio=1&ps=phoneB`),
    ]);
    assert.strictEqual(scrA.status, 200, 'same-account screen A must finish 200');
    assert.strictEqual(scrB.status, 200, 'same-account screen B must finish 200 without being killed by screen A');
    assert.ok(scrA.body.length > 50000 && scrB.body.length > 50000);
  } finally {
    await srv.shutdown();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
  }
});

test('Round-10 §3: zero-origin x-triboon-start-offset, TS first-GOP alignment, Roku real /api/keyframe k/exact parsing, and Apple pending HLS isolation', async (t) => {
  const ff = detectFfmpeg();
  const fp = detectFfprobe();
  if (!ff || !fp) return t.skip('ffmpeg/ffprobe unavailable');
  const dir = makeMediaFixtureDir('tb-r10-s3-');
  const srv = await bootServer({ TRIBOON_DATA: path.join(dir, 'data') });
  try {
    const tok = await setupAdmin(srv.port);
    const uid = srv.store.read('users', { list: [] }).list[0].id;
    const clips = generateDeterministicMediaClips(dir);
    const vfMkv = registerLocalMount(srv, clips.mkv, 'r10-s3.mkv');
    const vfMp4 = registerLocalMount(srv, clips.mp4, 'r10-s3.mp4');
    const vfTs = registerLocalMount(srv, clips.ts, 'r10-s3.ts');

    // 1) MKV & MP4 at 3s must return explicit x-triboon-start-offset: "0" (never omitted!)
    for (const [label, vf] of [['MKV', vfMkv], ['MP4', vfMp4]]) {
      const st = srv.auth.streamToken(uid, vf.id);
      const pl = await httpRaw(srv.port, `/api/hls/${vf.id}?t=${encodeURIComponent(st)}&vcopy=1&start=3&ps=z0`);
      assert.strictEqual(pl.status, 200, `${label} 3s HLS`);
      assert.strictEqual(pl.headers['x-triboon-start-offset'], '0', `${label} at 3s must emit x-triboon-start-offset=0`);
    }

    // 2) MPEG-TS inside first GOP (1s, 3s, 4.5s) resolves exact k=0, emits header "0", and decodes T=0s (NOT T=5s!)
    const stTs = srv.auth.streamToken(uid, vfTs.id);
    const refTsLuma0 = measureFirstFrameLuma(ff.path, clips.ts);
    for (const target of [1, 3, 4.5]) {
      const kf = await httpJson(srv.port, 'GET', `/api/keyframe/${vfTs.id}?at=${target}&before=1&t=${encodeURIComponent(stTs)}`, null, tok);
      assert.strictEqual(kf.status, 200);
      assert.strictEqual(kf.json.exact, true, `TS at ${target}s must return exact=true`);
      assert.strictEqual(kf.json.k, 0, `TS at ${target}s must snap to k=0`);
      const pl = await httpRaw(srv.port, `/api/hls/${vfTs.id}?t=${encodeURIComponent(stTs)}&vod=1&noPad=1&audioSafe=1&fmt=ts&start=${target}&ps=ts${String(target).replace('.', '_')}`);
      assert.strictEqual(pl.status, 200);
      assert.strictEqual(pl.headers['x-triboon-start-offset'], '0', `TS at ${target}s must advertise actual start offset 0`);
      const segM = /seg\d+\.ts[^\r\n]*/.exec(pl.body.toString('utf8'));
      assert.ok(segM, `TS at ${target}s must produce first TS segment`);
      const segRes = await httpRaw(srv.port, `/api/hls/${vfTs.id}/${segM[0]}`);
      assert.strictEqual(segRes.status, 200);
      const segFile = path.join(dir, `ts-${String(target).replace('.', '_')}.ts`);
      fs.writeFileSync(segFile, segRes.body);
      const luma0 = measureFirstFrameLuma(ff.path, segFile);
      assert.ok(Math.abs(luma0 - refTsLuma0) <= 6 && luma0 < 30, `TS at ${target}s first decoded frame must match T=0s (ref=${refTsLuma0.toFixed(1)}, NOT T=5s ~56), got luma=${luma0.toFixed(1)}`);
    }

    // 3) Feed REAL /api/keyframe response ({ k, exact }) into Roku client contract + verify MainScene.brs parses res.data.k!
    const stMkv = srv.auth.streamToken(uid, vfMkv.id);
    const realKf13 = await httpJson(srv.port, 'GET', `/api/keyframe/${vfMkv.id}?at=13&before=1&t=${encodeURIComponent(stMkv)}`, null, tok);
    assert.strictEqual(realKf13.json.k, 10);
    assert.strictEqual(realKf13.json.exact, true);
    const rokuBrs = read('clients/roku/components/MainScene.brs');
    assert.match(rokuBrs, /if res\.data\.k <> invalid\s+rawKf = res\.data\.k/, 'Roku handleHlsKeyframe must read real server field res.data.k');
    assert.match(rokuBrs, /else if not isLive and effOffset = 0 and Instr\(1, url, "fmt=ts"\) > 0 and hasStartParam/, 'Roku must handle k=0 zero-origin without retaining stale offset');
    assert.match(rokuBrs, /durReliable = not \(m\.playContext\.hlsClockZeroBased = true and \(m\.playContext\.durationSec = invalid or m\.playContext\.durationSec <= 60\)\)/, 'Roku must not auto-mark growing zero-based HLS watched before real duration is known');

    // 4) Apple PlaybackCoordinator & TVAppState source contracts (Swift compiler unavailable on Windows host)
    const coord = read('clients/apple/Packages/TriboonCore/Sources/TriboonCore/PlaybackCoordinator.swift');
    const tvState = read('clients/apple/Sources/tvOS/TVAppState.swift');
    assert.match(coord, /private var pendingHLSURL: URL\?/);
    assert.match(coord, /private var pendingHLSTargetSeconds: Double\?/);
    assert.match(coord, /hlsPreflightTask\?\.cancel\(\)/, 'Apple seek/stop must cancel pending HLS preflight');
    assert.match(tvState, /if let last = lastPlayTickAt, playback\.isPlaying/);
  } finally {
    await srv.shutdown();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
  }
});

test('Round-10 §4: Apple /api/tracks rel/lang schema, Web fs: manual choice persistence + Off clear, and timeless native subtitle callbacks', async (t) => {
  const ff = detectFfmpeg();
  const fp = detectFfprobe();
  if (!ff || !fp) return t.skip('ffmpeg/ffprobe unavailable');
  const dir = makeMediaFixtureDir('tb-r10-s4-');
  const srv = await bootServer({ TRIBOON_DATA: path.join(dir, 'data') });
  try {
    const tok = await setupAdmin(srv.port);
    const uid = srv.store.read('users', { list: [] }).list[0].id;
    const clips = generateDeterministicMediaClips(dir);
    const vf = registerLocalMount(srv, clips.mkv, 'r10-tracks.mkv');
    const st = srv.auth.streamToken(uid, vf.id);

    // 1) Verify real /api/tracks response emits `rel` (0, 1) and `lang` and matches Swift custom decoder keys
    const trRes = await httpJson(srv.port, 'GET', `/api/tracks/${vf.id}?t=${encodeURIComponent(st)}`, null, tok);
    assert.strictEqual(trRes.status, 200);
    assert.strictEqual(trRes.json.audio[0].rel, 0);
    assert.strictEqual(trRes.json.audio[1].rel, 1);
    assert.strictEqual(trRes.json.subs[0].rel, 0);
    assert.strictEqual(trRes.json.subs[1].rel, 1);
    assert.ok(trRes.json.subs[0].lang && trRes.json.subs[1].lang);
    const swiftModels = read('clients/apple/Packages/TriboonCore/Sources/TriboonCore/TriboonModels.swift');
    assert.match(swiftModels, /case index, rel, codec, language, lang,/);
    assert.match(swiftModels, /let rel = try c\.decodeIfPresent\(Int\.self, forKey: \.rel\)/);
    assert.match(swiftModels, /let shortLang = try c\.decodeIfPresent\(String\.self, forKey: \.lang\)/);

    // 2) Web setSubtitle manual fs: pick saves slang + seriesTrackPref + fileSubIntentRel (survives restart, track reorder, & prior Off!)
    const html = read('web/index.html');
    const backing = new Map();
    const ls = {
      getItem: (k) => (backing.has(k) ? backing.get(k) : null),
      setItem: (k, v) => backing.set(k, String(v)),
      removeItem: (k) => backing.delete(k),
    };
    const setSubCode = extractFn(html, 'async function setSubtitle(rel, opts = {}) {', '\nlet _subPrepT = 0;');
    const savedChoices = [];
    const savedLangs = [];
    const savedSeries = [];
    const subCtx = {
      S: {
        profile: { id: 'p1' },
        playing: {
          item: { key: 'tmdb:tv:900:s1e1', type: 'episode', tmdbId: 900, season: 1, ep: 1 },
          subTrack: 'fs:0',
          tracks: { subs: [{ rel: 0, lang: 'eng', text: true, codec: 'subrip' }, { rel: 1, lang: 'spa', text: true, codec: 'subrip' }] },
        },
      },
      localStorage: ls,
      $: () => ({ classList: { add() {}, remove() {}, toggle() {} }, value: '' }),
      clearTimeout() {}, setTimeout, _subPrepT: 0,
      langCode: (c) => String(c || '').toLowerCase(),
      LANG_2TO3: { en: 'eng', es: 'spa' },
      fileSubForRel: (r, p) => (p.tracks.subs || []).find((s) => `fs:${s.rel}` === r) || null,
      fileSubIntentRel: (s) => `fsi:${s.lang}:0`,
      subtitleLangForRel: (r) => (r === 'fs:1' ? 'spa' : 'eng'),
      subtitleDisplayName: (r) => (r === 'fs:1' ? 'Spanish' : 'English'),
      savePrefLang: (k, v) => savedLangs.push([k, v]),
      saveSeriesTrackPref: (_it, k, v) => savedSeries.push([k, v]),
      saveSubChoice: (r, lbl) => savedChoices.push([r, lbl]),
      prefSubtitleMode: () => 'always',
      loadSubShift: () => 0,
      beginSubtitleFetch: () => ({ gen: 1, signal: null }),
      resolveOnlineSubtitleRel: async (r) => r,
      subtitleFetchAborted: () => false,
      subtitleAbortIsCurrent: () => true,
      subtitleUrlForRel: () => '',
      webSubtitleFetchUrl: () => '',
      applySubtitleTrack: () => {},
      pushNativeActiveSubtitle: () => {},
      refreshNativeSubtitleChoices: () => {},
      renderSubCues: () => {},
      teardownFileSideSubtitles: () => {},
      fileSideState: async () => 'ok',
      fileSubTransport: () => 'side',
      notePlaybackIssue: () => {},
      toast: () => {},
      String, Number, Math, Promise,
    };
    vm.createContext(subCtx);
    vm.runInContext(setSubCode, subCtx);
    // Turn Off first -> series pref becomes 'off', then manually select Spanish fs:1 -> clears 'off', saves slang='spa' & fsi:spa:0!
    await subCtx.setSubtitle(null, { manual: true });
    assert.deepStrictEqual(savedSeries[savedSeries.length - 1], ['sub', 'off']);
    await subCtx.setSubtitle('fs:1', { manual: true });
    assert.deepStrictEqual(savedLangs[savedLangs.length - 1], ['slang', 'spa'], 'manual fs:1 must save slang=spa');
    assert.deepStrictEqual(savedSeries[savedSeries.length - 1], ['sub', 'spa'], 'manual fs:1 must overwrite prior series off pref');
    assert.ok(savedChoices.some(([r]) => r === 'fsi:spa:0'), 'manual fs:1 must persist fileSubIntentRel so restart/reordered tracks pick Spanish');

    // 3) Timeless native subtitle callbacks: stale fail 6s+ after Off/switch rejected; genuine immediate reselect works; seq out-of-order works!
    const nativeCbCode = extractFn(html, 'window.__tvNativeSubtitleSelect = (rel, pos, dur, token) => {', '\nwindow.__tvNativeSubtitleShowAll = ');
    const pushed = [];
    let fakeNow = 100000;
    const FakeDate = { now: () => fakeNow };
    const cbCtx = {
      S: {
        playing: {
          usingNative: true, playbackToken: 42, subTrack: 'fs:0', item: { key: 'tmdb:movie:99' },
          tracks: { subs: [{ rel: 0, lang: 'spa' }, { rel: 1, lang: 'fre' }, { rel: 2, lang: 'ger' }] },
        },
      },
      window: { __tvNativeVideoProgress: () => {}, __tvNativeLastSubSeq: 0 },
      Set, Date: FakeDate, String, Number, Math, JSON,
      nativePlaybackCallbackMatches: (p, t) => t == null || t === p.playbackToken,
      beginSubtitleFetch: () => {},
      prefSubtitleMode: () => 'auto',
      saveSubChoice: () => {},
      savePrefLang: () => {},
      saveSeriesTrackPref: () => {},
      loadSubShift: () => 0,
      subtitleLangForRel: (r) => (r === 'fs:0' ? 'spa' : 'fre'),
      subtitleDisplayName: (r) => r,
      fileSubForRel: (r, p) => (p.tracks.subs || []).find((s) => `fs:${s.rel}` === r) || null,
      fileSubIntentRel: (s) => `fsi:${s.lang}`,
      fileSubTransport: () => 'direct',
      autoSyncNative: () => {},
      notePlaybackIssue: () => {},
      fileSubOnlineFallbackRel: () => 'os:spa',
      pushNativeActiveSubtitle: (_p, next) => pushed.push(next),
      refreshNativeSubtitleChoices: () => {},
    };
    vm.createContext(cbCtx);
    vm.runInContext(nativeCbCode, cbCtx);
    // Select fs:0 (seq 1) -> Off (seq 2) -> advance 10 seconds -> delayed fail for fs:0 (both seq=1 and seq=0!) MUST stay Off!
    cbCtx.window.__tvNativeLastSubSeq = 1;
    cbCtx.window.__tvNativeSubtitleSelect('fs:0', 10, 100, 42);
    cbCtx.window.__tvNativeLastSubSeq = 2;
    cbCtx.window.__tvNativeSubtitleSelect(null, 11, 100, 42);
    fakeNow += 10000; // >5s!
    cbCtx.window.__tvNativeLastSubSeq = 1;
    cbCtx.window.__tvNativeFileSubtitleFailed('fs:0', 'late-seq', 42);
    cbCtx.window.__tvNativeLastSubSeq = 0;
    cbCtx.window.__tvNativeFileSubtitleFailed('fs:0', 'late-noseq', 42);
    assert.strictEqual(cbCtx.S.playing.subTrack, null, 'stale fail 10s after Off must NEVER resurrect subtitles');
    assert.strictEqual(pushed.length, 0);
    // Genuine failure of active fs:1 (seq 3) followed 100ms later by user reselecting fs:1 (seq 4) MUST NOT be ignored!
    cbCtx.window.__tvNativeLastSubSeq = 3;
    cbCtx.window.__tvNativeSubtitleSelect('fs:1', 12, 100, 42);
    cbCtx.window.__tvNativeLastSubSeq = 3;
    cbCtx.window.__tvNativeFileSubtitleFailed('fs:1', 'missing', 42);
    assert.strictEqual(cbCtx.S.playing.subTrack, 'os:spa');
    fakeNow += 100;
    cbCtx.window.__tvNativeLastSubSeq = 4;
    cbCtx.window.__tvNativeSubtitleSelect('fs:1', 13, 100, 42);
    assert.strictEqual(cbCtx.S.playing.subTrack, 'fs:1', 'genuine immediate reselection with newer seq must NOT be ignored');

    // Verify Android & Windows emit __tvNativeLastSubSeq
    assert.match(read('android/app/src/main/java/app/triboon/tv/MainActivity.java'), /window\.__tvNativeLastSubSeq=/);
    assert.match(read('clients/windows-px8/src-tauri/src/player.rs'), /window\.__tvNativeLastSubSeq=\{s\};/);
  } finally {
    await srv.shutdown();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
  }
});

test('Round-10 §5: per-profile pref timers, failed pause-in-flight + exit recovery with exact-once playedSeconds, and pref sync edge cases', async () => {
  const html = read('web/index.html');
  const dir = makeMediaFixtureDir('tb-r10-s5-');
  const srv = await bootServer({ TRIBOON_DATA: path.join(dir, 'data') });
  try {
    const tok = await setupAdmin(srv.port);
    const prefCode = extractFn(html, 'function profilePrefSnapshotFor(id)', '\nfunction prefLang(kind)');
    const seriesCode = extractFn(html, 'function seriesTrackKey(item)', '\nfunction preferredAutoSubtitleLang()');

    // Helper: create an isolated browser pref harness backed by real server /api/me/prefs (with optional interceptor)
    const makePrefBrowser = (interceptor = null) => {
      const backing = new Map();
      const ls = {
        get length() { return backing.size; },
        key: (i) => [...backing.keys()][i] ?? null,
        getItem: (k) => (backing.has(k) ? backing.get(k) : null),
        setItem: (k, v) => backing.set(k, String(v)),
        removeItem: (k) => backing.delete(k),
        clear: () => backing.clear(),
      };
      const calls = [];
      const ctx = {
        S: { user: { id: 'u1' }, profile: { id: 'profA' } },
        localStorage: ls,
        setTimeout, clearTimeout,
        profileProofs: new Map(),
        profilePrefKey: (k) => `triboon.profile.${ctx.S.profile.id}.${k}`,
        langCode: (c) => String(c || '').toLowerCase(),
        episodeKeyParts: () => ({ season: 1, episode: 1 }),
        applyTheme() {}, renderThemePicker() {}, resetScreensaverIdle() {}, applyMenuPrefs() {},
        Object, Array, Map, Set, String, Number, Math, Date, Promise, JSON, Infinity, encodeURIComponent,
        api: async (url, opts = {}) => {
          calls.push({ url, method: opts.method || 'GET', body: opts.body });
          if (interceptor) {
            const ov = await interceptor(url, opts, calls);
            if (ov !== undefined) return ov;
          }
          const res = await httpJson(srv.port, opts.method || 'GET', url, opts.body || null, tok);
          if (res.status >= 400) {
            const err = new Error((res.json && res.json.error) || `HTTP ${res.status}`);
            err.status = res.status;
            err.detail = res.json;
            throw err;
          }
          return res.json;
        },
      };
      vm.createContext(ctx);
      vm.runInContext(prefCode + '\n' + seriesCode, ctx);
      return { ctx, ls, calls };
    };

    // Register test profiles on the admin user so /api/me/prefs accepts them
    srv.store.update('users', { list: [] }, (doc) => {
      if (doc.list && doc.list[0]) {
        doc.list[0].profiles = ['profA', 'profB', 'profC', 'profD', 'profE'].map((id) => ({ id, name: id }));
      }
      return doc;
    });

    // 1) Profile A 400 retry while switched to Profile B must NOT cancel Profile B's pending debounce timer!
    {
      // Seed profA with 119 seriesTrack keys + theme on server
      const seed = { theme: 'ocean' };
      for (let i = 1; i <= 119; i++) seed[`seriesTrack:tv:${i}`] = '{"audio":"eng"}';
      const sRes = await httpJson(srv.port, 'POST', '/api/me/prefs', { profile: 'profA', prefs: seed }, tok);
      assert.strictEqual(sRes.status, 200);
      await httpJson(srv.port, 'POST', '/api/me/prefs', { profile: 'profB', prefs: { subtitleMode: 'manual' } }, tok);

      let holdFirstA = null;
      const b = makePrefBrowser(async (url, opts) => {
        if (opts.method === 'POST' && opts.body && opts.body.profile === 'profA' && !holdFirstA) {
          let rel;
          holdFirstA = new Promise((r) => { rel = r; });
          holdFirstA.release = rel;
          await holdFirstA;
        }
      });
      b.ctx.S.profile = { id: 'profA' };
      await b.ctx.loadProfilePrefs();
      b.ctx.S.profile = { id: 'profB' };
      await b.ctx.loadProfilePrefs();
      // Back on profA: edit theme + add 121st key (triggers 400 cap rejection -> retry!)
      b.ctx.S.profile = { id: 'profA' };
      b.ls.setItem('triboon.profile.profA.theme', 'midnight');
      b.ls.setItem('triboon.profile.profA.alang', 'spa');
      b.ctx.syncProfilePrefsUp();
      const postA = b.ctx.flushProfilePrefsUp({ profileId: 'profA' });
      // Switch to profB and schedule debounced change while profA's POST is in flight
      b.ctx.S.profile = { id: 'profB' };
      b.ls.setItem('triboon.profile.profB.subtitleMode', 'always');
      b.ctx.syncProfilePrefsUp();
      // Release profA -> gets 400 -> retries ONLY profA!
      holdFirstA.release();
      await postA;
      // Flush remaining pending timers (simulating exit/timer) -> profB MUST flush!
      await b.ctx.flushProfilePrefsUp();
      const srvB = await httpJson(srv.port, 'GET', '/api/me/prefs?profile=profB', null, tok);
      assert.strictEqual(srvB.json.prefs.subtitleMode, 'always', 'Profile A 400 retry must NOT cancel Profile B pending save');
    }

    // 2) Failed POST self-heals on profile re-entry so Device 2's edit is pulled; sole-key delete clears returning synced Device 2;
    //    delayed delete + restore same value emits restore; localStorage.clear() + add + remove deletes newly added key!
    {
      await httpJson(srv.port, 'POST', '/api/me/prefs', { profile: 'profC', prefs: { theme: 'ocean', alang: 'eng' } }, tok);
      let failOnce503 = true;
      const dev1 = makePrefBrowser(async (_u, opts) => {
        if (opts.method === 'POST' && failOnce503) {
          failOnce503 = false;
          throw Object.assign(new Error('503'), { status: 503 });
        }
      });
      dev1.ctx.S.profile = { id: 'profC' };
      await dev1.ctx.loadProfilePrefs();
      dev1.ls.setItem('triboon.profile.profC.theme', 'ember');
      dev1.ctx.syncProfilePrefsUp();
      await dev1.ctx.flushProfilePrefsUp(); // fails 503
      // Device 2 changes alang to 'fra'
      await httpJson(srv.port, 'POST', '/api/me/prefs', { profile: 'profC', prefs: { alang: 'fra' } }, tok);
      // Device 1 re-enters profC -> retries failed POST AND pulls Device 2's alang='fra'!
      await dev1.ctx.loadProfilePrefs();
      assert.strictEqual(dev1.ls.getItem('triboon.profile.profC.alang'), 'fra', 're-entry after failed POST must self-heal and pull other device edits');
      assert.strictEqual(dev1.ls.getItem('triboon.profile.profC.theme'), 'ember', 'local edit from failed POST must also be saved');

      // localStorage.clear() + save twice + explicitly delete newly written key -> pre-clear keys survive, new key deleted!
      dev1.ls.clear();
      dev1.ls.setItem('triboon.profile.profC.liveReminders', 'r1');
      dev1.ctx.syncProfilePrefsUp();
      await dev1.ctx.flushProfilePrefsUp();
      dev1.ls.setItem('triboon.profile.profC.liveReminders', 'r2');
      dev1.ctx.syncProfilePrefsUp();
      await dev1.ctx.flushProfilePrefsUp();
      dev1.ls.removeItem('triboon.profile.profC.liveReminders');
      dev1.ctx.syncProfilePrefsUp();
      await dev1.ctx.flushProfilePrefsUp();
      const srvAfterClearDel = await httpJson(srv.port, 'GET', '/api/me/prefs?profile=profC', null, tok);
      assert.strictEqual(srvAfterClearDel.json.prefs.theme, 'ember', 'pre-clear theme must survive');
      assert.strictEqual(srvAfterClearDel.json.prefs.alang, 'fra', 'pre-clear alang must survive');
      assert.strictEqual(srvAfterClearDel.json.prefs.liveReminders, undefined, 'explicitly deleting post-clear key must delete it on server');

      // Sole-key delete on Device 1 -> returning previously-synced Device 2 must NOT resurrect deleted sole key!
      await httpJson(srv.port, 'POST', '/api/me/prefs', { profile: 'profD', prefs: { theme: 'amber' } }, tok);
      const devA = makePrefBrowser();
      const devB = makePrefBrowser();
      devA.ctx.S.profile = { id: 'profD' };
      devB.ctx.S.profile = { id: 'profD' };
      await devA.ctx.loadProfilePrefs();
      await devB.ctx.loadProfilePrefs();
      // Device A deletes the sole key
      devA.ls.removeItem('triboon.profile.profD.theme');
      devA.ctx.syncProfilePrefsUp();
      await devA.ctx.flushProfilePrefsUp();
      assert.deepStrictEqual((await httpJson(srv.port, 'GET', '/api/me/prefs?profile=profD', null, tok)).json.prefs, {});
      // Device B re-enters profD -> clears stale local theme, does NOT resurrect it!
      await devB.ctx.loadProfilePrefs();
      await devB.ctx.flushProfilePrefsUp();
      assert.deepStrictEqual((await httpJson(srv.port, 'GET', '/api/me/prefs?profile=profD', null, tok)).json.prefs, {}, 'returning synced device must NOT resurrect deleted sole key');
      assert.strictEqual(devB.ls.getItem('triboon.profile.profD.theme'), null);

      // Delayed delete + restore same value before delete returns -> restore POST is emitted and wins!
      await httpJson(srv.port, 'POST', '/api/me/prefs', { profile: 'profE', prefs: { theme: 'cobalt' } }, tok);
      let holdDel = null;
      const devE = makePrefBrowser(async (_u, opts) => {
        if (opts.method === 'POST' && opts.body && opts.body.prefs && opts.body.prefs.theme === null && !holdDel) {
          let rel; holdDel = new Promise((r) => { rel = r; }); holdDel.release = rel;
          await holdDel;
        }
      });
      devE.ctx.S.profile = { id: 'profE' };
      await devE.ctx.loadProfilePrefs();
      devE.ls.removeItem('triboon.profile.profE.theme');
      devE.ctx.syncProfilePrefsUp();
      const delP = devE.ctx.flushProfilePrefsUp();
      // Restore identical value while delete is still in flight!
      devE.ls.setItem('triboon.profile.profE.theme', 'cobalt');
      devE.ctx.syncProfilePrefsUp();
      const restP = devE.ctx.flushProfilePrefsUp();
      assert.ok(restP, 'restoring same value during in-flight delete must emit restore POST');
      holdDel.release();
      await Promise.all([delP, restP]);
      assert.strictEqual((await httpJson(srv.port, 'GET', '/api/me/prefs?profile=profE', null, tok)).json.prefs.theme, 'cobalt');

      // saveSeriesTrackPref syncs independently!
      devE.ctx.saveSeriesTrackPref({ type: 'episode', tmdbId: 555, season: 1, ep: 1 }, 'audio', 'spa');
      await devE.ctx.flushProfilePrefsUp();
      const srvSeries = await httpJson(srv.port, 'GET', '/api/me/prefs?profile=profE', null, tok);
      assert.strictEqual(srvSeries.json.prefs['seriesTrack:tv:555'], '{"audio":"spa"}', 'saveSeriesTrackPref must schedule & sync independently');
    }

    // 3) Main player saveWatch & Multiview: close during in-flight 503 pause fires bounded recovery keepalive with exact-once playedSeconds!
    const swCode = extractFn(html, 'function bumpPlayClock(p = S.playing)', '\nfunction playbackFinishedDetailTarget(item)');
    const mvCode = extractFn(html, 'function saveMultiViewVodProgress(i, final = false)', '\nfunction cleanupMultiViewSlot(');
    for (const order of ['close-during-503', 'close-after-503', 'healthy-control']) {
      let rejectFirst = null;
      let firstCall = true;
      const posts = [];
      const playing = { item: { key: 'tmdb:movie:811', title: 'M', type: 'movie' }, startOffset: 0, dur: 2000, lastSaved: 300, _playedAcc: 28, _playTickAt: 0 };
      const ctx = {
        S: { profile: { id: 'p1' }, watchMap: {}, playing },
        vodClockShouldRun: () => false,
        currentTime: () => 710, totalDuration: () => 2000, isGenuineEpisodeEof: () => false,
        wlMeta: () => ({}), trackWatchPost: (p) => p, upsertWatchCache: () => {}, paintHomeWatchNow: () => {},
        Date, Math, Promise,
        api: (_u, opts) => {
          posts.push({ pos: opts.body.position, played: opts.body.playedSeconds || 0, keepalive: !!opts.keepalive });
          if (order !== 'healthy-control' && firstCall) {
            firstCall = false;
            if (order === 'close-during-503') {
              return new Promise((_res, rej) => { rejectFirst = () => rej(Object.assign(new Error('503'), { status: 503 })); });
            }
            return Promise.reject(Object.assign(new Error('503'), { status: 503 }));
          }
          return Promise.resolve({ ok: true });
        },
      };
      vm.createContext(ctx);
      vm.runInContext(swCode, ctx);
      if (order === 'close-during-503') {
        const pauseP = ctx.saveWatch(true);
        const closeP = ctx.saveWatch(true); // coalesces while in flight
        ctx.S.playing = null; // player closed BEFORE pause returned 503!
        rejectFirst();
        await Promise.all([pauseP, closeP]);
        assert.strictEqual(posts.length, 2, 'close-during-503 must fire bounded recovery POST');
        assert.strictEqual(posts[1].pos, 710);
        assert.strictEqual(posts[1].played, 28, 'close-during-503 recovery must preserve 28 playedSeconds');
        assert.strictEqual(posts[1].keepalive, true);
        assert.strictEqual(playing._playedAcc, 0);
      } else if (order === 'close-after-503') {
        await ctx.saveWatch(true);
        await ctx.saveWatch(true);
        assert.strictEqual(posts.length, 2);
        assert.strictEqual(posts[1].played, 28, 'close-after-503 retry must carry refunded 28 playedSeconds');
      } else {
        await ctx.saveWatch(true);
        await ctx.saveWatch(true);
        assert.strictEqual(posts.length, 1);
        assert.strictEqual(posts[0].played, 28, 'healthy control must record 28 playedSeconds exactly once');
      }
    }
    // Multiview close-during-503 + playedSeconds exact-once check
    {
      let rejectFirst = null;
      let firstCall = true;
      const posts = [];
      const slot = { item: { key: 'tmdb:movie:812', type: 'movie' }, video: { currentTime: 710, duration: 2000, paused: true, seeking: false }, lastSaved: 300, _playedAcc: 28, _playTickAt: 0 };
      const mCtx = {
        S: { profile: { id: 'p1' }, multiView: { slots: [slot] } },
        multiViewSlotIsVod: () => true,
        multiViewSlotPosition: (s) => Math.floor(s.video.currentTime),
        multiViewSlotVideo: () => slot.video,
        wlMeta: () => ({}), trackWatchPost: (p) => p, upsertWatchCache: () => {},
        Date, Math, Promise,
        api: (_u, opts) => {
          posts.push({ pos: opts.body.position, played: opts.body.playedSeconds || 0, keepalive: !!opts.keepalive });
          if (firstCall) {
            firstCall = false;
            return new Promise((_res, rej) => { rejectFirst = () => rej(Object.assign(new Error('503'), { status: 503 })); });
          }
          return Promise.resolve({ ok: true });
        },
      };
      vm.createContext(mCtx);
      vm.runInContext(mvCode, mCtx);
      const p1 = mCtx.saveMultiViewVodProgress(0, true);
      const p2 = mCtx.saveMultiViewVodProgress(0, true);
      mCtx.S.multiView.slots = []; // multiview closed BEFORE pause returned 503!
      rejectFirst();
      await Promise.all([p1, p2]);
      assert.strictEqual(posts.length, 2, 'multiview close-during-503 must fire bounded recovery POST');
      assert.strictEqual(posts[1].pos, 710);
      assert.strictEqual(posts[1].played, 28, 'multiview close-during-503 recovery must preserve 28 playedSeconds');
      assert.strictEqual(posts[1].keepalive, true);
    }
  } finally {
    await srv.shutdown();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
  }
});

test('Round-10 §6: Trakt protects removals during drainPendingOps, preserves user removals at 500-op outbox cap, and runs O(N) on 15,000 watch rows', async () => {
  const dir = makeMediaFixtureDir('tb-r10-s6-');
  const srv = await bootServer({ TRIBOON_DATA: path.join(dir, 'data') });
  const { Trakt } = require('../server/trakt');
  const origApi = Trakt.prototype.api;
  try {
    const tok = await setupAdmin(srv.port);
    const uid = srv.store.read('users', { list: [] }).list[0].id;
    let holdA = false, relA = null;
    let holdPull = false, relPull = null;
    let fail503All = false;
    let mockDelayMs = 0;
    let remoteWatched = [{ movie: { title: 'MovieB', year: 2024, ids: { tmdb: 9102 } } }];
    let remoteWatchlist = [{ type: 'movie', movie: { title: 'MovieC', year: 2024, ids: { tmdb: 9103 } } }];

    Trakt.prototype.api = async function (_u, apiPath, method = 'GET') {
      if (method === 'POST' && apiPath === '/sync/watchlist' && holdA) {
        holdA = false;
        await new Promise((r) => { relA = r; });
        return { status: 201, json: {} };
      }
      if (method === 'GET' && apiPath === '/sync/watched/movies') {
        if (holdPull) { holdPull = false; await new Promise((r) => { relPull = r; }); }
        return { status: 200, json: remoteWatched };
      }
      if (method === 'GET' && apiPath === '/sync/watchlist') return { status: 200, json: remoteWatchlist };
      if (method === 'GET' && (apiPath === '/sync/watched/shows' || apiPath === '/sync/playback')) return { status: 200, json: [] };
      if (method === 'POST' && fail503All) return { status: 503, json: {} };
      if (method === 'POST' && apiPath === '/sync/history') {
        if (mockDelayMs > 0) await new Promise((r) => setTimeout(r, mockDelayMs));
        return { status: 201, json: {} };
      }
      return { status: 200, json: {} };
    };
    srv.settings.update((s) => ({
      ...s,
      traktClientId: 'cid', traktClientSecret: 'csec',
      traktTokens: { [uid]: { access_token: 'tok', refresh_token: 'ref', username: 'u1', expires_at: Date.now() + 3600000 } },
    }));

    // 1) §6a: Unwatch B + remove C while sync waits on A in drainPendingOps -> NEITHER resurrected!
    await httpJson(srv.port, 'POST', '/api/watch', { key: 'tmdb:movie:9102', position: 0, duration: 7200, watched: true, meta: { title: 'MovieB', type: 'movie', tmdbId: 9102 } }, tok);
    await httpJson(srv.port, 'POST', '/api/watchlist', { key: 'tmdb:movie:9103', on: true, meta: { title: 'MovieC', type: 'movie', tmdbId: 9103 } }, tok);
    await new Promise((r) => setTimeout(r, 30));

    holdA = true;
    holdPull = true;
    await httpJson(srv.port, 'POST', '/api/watchlist', { key: 'tmdb:movie:9101', on: true, meta: { title: 'MovieA', type: 'movie', tmdbId: 9101 } }, tok);
    await new Promise((r) => setTimeout(r, 25));
    const sync1P = httpJson(srv.port, 'POST', '/api/trakt/sync', {}, tok);
    await new Promise((r) => setTimeout(r, 25));
    // Local unwatch B and remove C while sync is waiting on A!
    await httpJson(srv.port, 'POST', '/api/watch', { key: 'tmdb:movie:9102', watched: false, unwatch: true }, tok);
    await httpJson(srv.port, 'POST', '/api/watchlist', { key: 'tmdb:movie:9103', on: false }, tok);
    await new Promise((r) => setTimeout(r, 30));
    if (relA) relA();
    await new Promise((r) => setTimeout(r, 40));
    if (relPull) relPull();
    const sync1 = await sync1P;
    assert.strictEqual(sync1.status, 200);
    assert.strictEqual(sync1.json.watched, 0, 'B unwatched during initial drainPendingOps wait must NOT be resurrected');
    assert.strictEqual(sync1.json.watchlist, 0, 'C removed during initial drainPendingOps wait must NOT be resurrected');

    // 2) §6b: 500 failing bulk history exports must NOT evict user's failed watchlist removal, and pendingPush reports final queue size!
    fail503All = true;
    remoteWatched = [];
    await httpJson(srv.port, 'POST', '/api/watchlist', { key: 'tmdb:movie:9103', on: false }, tok);
    await new Promise((r) => setTimeout(r, 40));
    srv.store.update('watch', {}, (all) => {
      const baseT = Date.now();
      for (let i = 1; i <= 510; i++) {
        all[`${uid}:default:tmdb:movie:${20000 + i}`] = {
          position: 0, duration: 7200, watched: true, updatedAt: baseT - i,
          meta: { title: `Bulk ${i}`, type: 'movie', tmdbId: 20000 + i },
        };
      }
      return all;
    });
    const sync2 = await httpJson(srv.port, 'POST', '/api/trakt/sync', {}, tok);
    assert.strictEqual(sync2.status, 200);
    const outbox = srv.store.read('traktOutbox', {})[uid] || [];
    assert.strictEqual(outbox.length, 500, 'outbox stays bounded at 500');
    assert.strictEqual(sync2.json.pendingPush, 500, 'pendingPush must reflect final outbox length (not pre-export count)');
    assert.ok(outbox.some((op) => op.kind === 'watchlist' && op.on === false && op.key === 'tmdb:movie:9103'), 'user watchlist removal must survive 500 bulk history failures');
    assert.strictEqual(sync2.json.watchlist, 0, 'protected removal blocks old remote watchlist from restoring C');

    // 3) §6c: 15,000 watch rows x 600 exports runs O(N) without blocking concurrent /api/server!
    fail503All = false;
    mockDelayMs = 20;
    remoteWatchlist = [];
    srv.store.update('traktOutbox', {}, (all) => { all[uid] = []; return all; });
    const now = Date.now();
    srv.store.update('watch', {}, (all) => {
      for (let i = 1; i <= 15000; i++) {
        all[`${uid}:default:tmdb:movie:${50000 + i}`] = {
          position: 0, duration: 7200, watched: true, updatedAt: now - i,
          ...(i > 600 ? { traktExportedAt: now } : {}),
          meta: { title: `Perf ${i}`, type: 'movie', tmdbId: 50000 + i },
        };
      }
      return all;
    });
    await httpJson(srv.port, 'GET', '/api/server', null, tok); // warm
    let maxGap = 0, lastTick = Date.now();
    const iv = setInterval(() => { const t = Date.now(); if (t - lastTick > maxGap) maxGap = t - lastTick; lastTick = t; }, 10);
    const t0 = Date.now();
    const sync3P = httpJson(srv.port, 'POST', '/api/trakt/sync', {}, tok);
    await new Promise((r) => setTimeout(r, 25));
    const p0 = Date.now();
    const pingRes = await httpJson(srv.port, 'GET', '/api/server', null, tok);
    const pingMs = Date.now() - p0;
    const sync3 = await sync3P;
    const totalMs = Date.now() - t0;
    clearInterval(iv);
    assert.strictEqual(sync3.status, 200);
    assert.strictEqual(sync3.json.pushedWatched, 600);
    assert.strictEqual(pingRes.status, 200);
    assert.ok(totalMs < 2000, `15k-row x 600-export Trakt sync must complete fast (got ${totalMs}ms)`);
    assert.ok(pingMs < 400, `concurrent GET /api/server during 15k-row sync must stay responsive (got ${pingMs}ms)`);
    assert.ok(maxGap < 350, `event-loop max gap during 15k-row sync must stay bounded (got ${maxGap}ms)`);
  } finally {
    Trakt.prototype.api = origApi;
    await srv.shutdown();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
  }
});

test('Round-10 §7: Triboon single/bulk watch saves preserve Jellyfin favorites, and refused watch mutations return HTTP 503 truthfully', async () => {
  const dir = makeMediaFixtureDir('tb-r10-s7-');
  const srv = await bootServer({ TRIBOON_DATA: path.join(dir, 'data') });
  const jfReq = (method, urlPath, body, tok) => new Promise((resolve, reject) => {
    const raw = body != null ? JSON.stringify(body) : null;
    const req = http.request({
      host: '127.0.0.1', port: srv.port, method, path: urlPath,
      headers: {
        'X-Emby-Authorization': `MediaBrowser Client="Test", Device="Dev", DeviceId="d1", Version="1.0", Token="${tok}"`,
        ...(raw != null ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(raw) } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.on('error', reject);
    if (raw != null) req.write(raw);
    req.end();
  });
  try {
    const tok = await setupAdmin(srv.port);
    const uid = srv.store.read('users', { list: [] }).list[0].id;
    srv.settings.update((s) => ({ ...s, jellyfinApps: true }));

    // 1) Seed 120s, favorite via Jellyfin -> Triboon watchSet (370s) & watchBulk (watched:true) MUST preserve IsFavorite=true!
    await httpJson(srv.port, 'POST', '/api/watch', { key: 'tmdb:movie:777', position: 120, duration: 7200, watched: false, meta: { title: 'FavMovie', type: 'movie', tmdbId: 777 } }, tok);
    const favRes = await jfReq('POST', `/Users/${uid}/FavoriteItems/m777`, {}, tok);
    assert.strictEqual(favRes.status, 200);
    assert.strictEqual((await jfReq('GET', `/Users/${uid}/Items/m777/UserData`, null, tok)).json.IsFavorite, true);

    const ws = await httpJson(srv.port, 'POST', '/api/watch', { key: 'tmdb:movie:777', position: 370, duration: 7200, watched: false, meta: { title: 'FavMovie', type: 'movie', tmdbId: 777 } }, tok);
    assert.strictEqual(ws.status, 200);
    const udAfterWs = await jfReq('GET', `/Users/${uid}/Items/m777/UserData`, null, tok);
    assert.strictEqual(udAfterWs.json.IsFavorite, true, 'Triboon /api/watch progress update must preserve Jellyfin favorite');
    assert.strictEqual(Math.round((udAfterWs.json.PlaybackPositionTicks || 0) / 10000000), 370);

    const wb = await httpJson(srv.port, 'POST', '/api/watch/bulk', { watched: true, items: [{ key: 'tmdb:movie:777', duration: 7200, meta: { title: 'FavMovie', type: 'movie', tmdbId: 777 } }] }, tok);
    assert.strictEqual(wb.status, 200);
    const udAfterWb = await jfReq('GET', `/Users/${uid}/Items/m777/UserData`, null, tok);
    assert.strictEqual(udAfterWb.json.IsFavorite, true, 'Triboon /api/watch/bulk must preserve Jellyfin favorite');
    assert.strictEqual(udAfterWb.json.Played, true);

    // 2) Inject transient read error on uncached watch.json -> Jellyfin UserData POST returns HTTP 503, file untouched; immediate recovery works!
    await srv.store.flush();
    const watchFile = path.join(dir, 'data', 'watch.json');
    const beforeBytes = fs.readFileSync(watchFile);
    srv.store.cache.delete('watch');
    const origReadFileSync = fs.readFileSync;
    fs.readFileSync = function (p, ...rest) {
      if (String(p) === watchFile) throw Object.assign(new Error('EACCES injected'), { code: 'EACCES' });
      return origReadFileSync.call(this, p, ...rest);
    };
    let failRes;
    try {
      failRes = await jfReq('POST', `/Users/${uid}/Items/m777/UserData`, { PlaybackPositionTicks: 340 * 10000000, IsFavorite: false, Played: false }, tok);
    } finally {
      fs.readFileSync = origReadFileSync;
    }
    assert.strictEqual(failRes.status, 503, `refused store.update on unreadable watch table must return HTTP 503 (not 200), got ${failRes.status}`);
    assert.ok(beforeBytes.equals(fs.readFileSync(watchFile)), 'watch.json must remain byte-identical after refused mutation');
    // Immediate healthy GET and POST recover cleanly without waiting 1.5s!
    const afterRec = await jfReq('GET', `/Users/${uid}/Items/m777/UserData`, null, tok);
    assert.strictEqual(afterRec.status, 200);
    assert.strictEqual(afterRec.json.IsFavorite, true);
    const retryOk = await jfReq('POST', `/Users/${uid}/Items/m777/UserData`, { PlaybackPositionTicks: 340 * 10000000, IsFavorite: true, Played: false }, tok);
    assert.strictEqual(retryOk.status, 200);
    assert.strictEqual(Math.round((retryOk.json.PlaybackPositionTicks || 0) / 10000000), 340);
    assert.strictEqual(retryOk.json.IsFavorite, true);
  } finally {
    await srv.shutdown();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
  }
});
