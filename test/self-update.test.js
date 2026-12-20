'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');

const selfUpdate = require('../server/self-update');
const { bootServer, setupAdmin, httpJson } = require('./helpers');

const REPO_ROOT = path.join(__dirname, '..');

function makeTempInstall(version = '3.6.24', lockOverride = null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-selfupd-'));
  fs.mkdirSync(path.join(dir, 'server'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'web'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'licenses'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'triboon', version, engines: { node: '>=24.0.0' } }, null, 2));
  fs.writeFileSync(path.join(dir, 'server', 'index.js'), `'use strict';\nmodule.exports = { version: '${version}' };\n`);
  fs.writeFileSync(path.join(dir, 'web', 'index.html'), `<!doctype html><title>v${version}</title>`);
  fs.writeFileSync(path.join(dir, 'triboon-service.exe'), 'dummy-winsw');
  fs.writeFileSync(path.join(dir, 'triboon-service.xml'), '<service><id>Triboon</id></service>');
  fs.writeFileSync(path.join(dir, 'node.exe'), 'dummy-node');
  fs.writeFileSync(path.join(dir, 'bin', 'ffmpeg.exe'), 'dummy-ffmpeg');
  const lock = lockOverride || {
    schemaVersion: 1,
    artifacts: {
      node: { version: 'v24.22.1', sha256: 'a'.repeat(64) },
      winsw: { version: 'v2.12.0', sha256: 'b'.repeat(64) },
      ffmpeg: { version: '8.1.2', sha256: 'c'.repeat(64) },
      ytDlp: { version: '2026.07.04', sha256: 'd'.repeat(64) },
      alass: { version: '2.0.0', sha256: 'e'.repeat(64) },
    },
  };
  fs.writeFileSync(path.join(dir, 'licenses', 'windows-dependencies.lock.json'), JSON.stringify(lock, null, 2));
  return dir;
}

function makeFakeBundle(version, extraEntries = [], lockOverride = null, enginesNode = '>=24.0.0') {
  const lock = lockOverride || {
    schemaVersion: 1,
    artifacts: {
      node: { version: 'v24.22.1', sha256: 'a'.repeat(64) },
      winsw: { version: 'v2.12.0', sha256: 'b'.repeat(64) },
      ffmpeg: { version: '8.1.2', sha256: 'c'.repeat(64) },
      ytDlp: { version: '2026.07.04', sha256: 'd'.repeat(64) },
      alass: { version: '2.0.0', sha256: 'e'.repeat(64) },
    },
  };
  const entries = [
    { path: 'package.json', content: JSON.stringify({ name: 'triboon', version, engines: { node: enginesNode } }, null, 2) },
    { path: 'LICENSE', content: 'MIT License\n' },
    { path: 'THIRD-PARTY-NOTICES.md', content: '# Notices\n' },
    { path: 'licenses/THIRD-PARTY-NOTICES.md', content: '# Notices\n' },
    { path: 'licenses/windows-dependencies.lock.json', content: JSON.stringify(lock, null, 2) },
    { path: 'server/index.js', content: `'use strict';\nmodule.exports = { version: '${version}' };\n` },
    { path: 'server/helper.js', content: `'use strict';\nmodule.exports = { ok: true };\n` },
    { path: 'web/index.html', content: `<!doctype html><title>v${version}</title>` },
    ...extraEntries,
  ];
  return selfUpdate.packUstarTarGz(entries);
}

function makeRawTarWithSingleEntry(name, typeFlag, contentBuf = Buffer.from('x')) {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, 100, 'utf8');
  header.write('0000644\0', 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write(contentBuf.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
  header.write('00000000000\0', 136, 12, 'ascii');
  header.fill(0x20, 148, 156);
  header[156] = typeFlag.charCodeAt(0);
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += header[i];
  header.write(sum.toString(8).padStart(6, '0'), 148, 6, 'ascii');
  header[154] = 0;
  header[155] = 0x20;
  const pad = (512 - (contentBuf.length % 512)) % 512;
  const tar = Buffer.concat([header, contentBuf, Buffer.alloc(pad, 0), Buffer.alloc(1024, 0)]);
  return zlib.gzipSync(tar);
}

test('self-update: buildAppBundle is deterministic, executable-free, and includes all server + web assets', () => {
  const gz1 = selfUpdate.buildAppBundle(REPO_ROOT);
  const gz2 = selfUpdate.buildAppBundle(REPO_ROOT);
  assert.ok(gz1.equals(gz2), 'bundle bytes are deterministic across builds');
  const files = selfUpdate.unpackUstarTarGz(gz1);
  assert.ok(files.has('package.json'));
  assert.ok(files.has('server/index.js'));
  assert.ok(files.has('server/self-update.js'));
  assert.ok(files.has('web/index.html'));
  assert.ok(files.has('web/manifest.webmanifest'), 'PWA manifest is included in bundle');
  assert.ok(files.has('licenses/windows-dependencies.lock.json'));
  for (const rel of files.keys()) {
    assert.doesNotMatch(rel, /\.(exe|dll|ps1|bat|cmd|vbs|msi)$/i, `no executable allowed in bundle: ${rel}`);
  }
});

test('self-update: tar parser rejects traversal, symlinks, hardlinks, executables, bad checksums, and oversized payloads', () => {
  assert.strictEqual(selfUpdate.isAllowedBundlePath('server/index.js'), true);
  assert.strictEqual(selfUpdate.isAllowedBundlePath('web/brand/logo.svg'), true);
  assert.strictEqual(selfUpdate.isAllowedBundlePath('../escape.js'), false);
  assert.strictEqual(selfUpdate.isAllowedBundlePath('/etc/passwd'), false);
  assert.strictEqual(selfUpdate.isAllowedBundlePath('C:\\Windows\\evil.js'), false);
  assert.strictEqual(selfUpdate.isAllowedBundlePath('server/evil.exe'), false);
  assert.strictEqual(selfUpdate.isAllowedBundlePath('bin/node.exe'), false);
  assert.strictEqual(selfUpdate.isAllowedBundlePath('triboon-service.xml'), false);
  assert.strictEqual(selfUpdate.isAllowedBundlePath('web/evil.ps1'), false);

  assert.throws(() => selfUpdate.unpackUstarTarGz(makeRawTarWithSingleEntry('../pwn.js', '0')), /Disallowed path/);
  assert.throws(() => selfUpdate.unpackUstarTarGz(makeRawTarWithSingleEntry('server/link.js', '2')), /Disallowed tar entry type/);
  assert.throws(() => selfUpdate.unpackUstarTarGz(makeRawTarWithSingleEntry('server/hard.js', '1')), /Disallowed tar entry type/);
  assert.throws(() => selfUpdate.unpackUstarTarGz(makeRawTarWithSingleEntry('node.exe', '0')), /Disallowed path/);

  const goodGz = makeFakeBundle('3.6.25');
  const badTar = zlib.gunzipSync(goodGz);
  badTar[10] ^= 0xff; // corrupt header without updating checksum
  assert.throws(() => selfUpdate.unpackUstarTarGz(zlib.gzipSync(badTar)), /checksum mismatch/i);

  assert.throws(() => selfUpdate.unpackUstarTarGz(goodGz, { maxTarBytes: 256 }), /decompression failed/i);
});

test('self-update: detectSelfUpdateSupport blocks git checkout, container, non-Windows, and missing service files', () => {
  const repoCheck = selfUpdate.detectSelfUpdateSupport({ appRoot: REPO_ROOT, platform: 'win32', inContainer: false });
  assert.strictEqual(repoCheck.supported, false);
  assert.strictEqual(repoCheck.reason, 'git-checkout');

  const dir = makeTempInstall('3.6.24');
  try {
    assert.strictEqual(selfUpdate.detectSelfUpdateSupport({ appRoot: dir, platform: 'win32', inContainer: true }).reason, 'container');
    assert.strictEqual(selfUpdate.detectSelfUpdateSupport({ appRoot: dir, platform: 'linux', inContainer: false }).reason, 'unsupported-platform');

    const ok = selfUpdate.detectSelfUpdateSupport({ appRoot: dir, platform: 'win32', inContainer: false });
    assert.strictEqual(ok.supported, true);
    assert.strictEqual(ok.reason, 'windows-service');

    fs.unlinkSync(path.join(dir, 'triboon-service.xml'));
    assert.strictEqual(selfUpdate.detectSelfUpdateSupport({ appRoot: dir, platform: 'win32', inContainer: false }).reason, 'not-packaged-service');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('self-update: applyServerUpdate verifies SHA-256, runs node --check, swaps code atomically, and preserves service/runtime files', async () => {
  selfUpdate.resetSelfUpdateStateForTest();
  const dir = makeTempInstall('3.6.24');
  const newLock = {
    schemaVersion: 1,
    artifacts: {
      node: { version: 'v24.22.1', sha256: 'a'.repeat(64) },
      winsw: { version: 'v2.12.0', sha256: 'b'.repeat(64) },
      ffmpeg: { version: '8.2.0', sha256: 'f'.repeat(64) }, // changed runtime
      ytDlp: { version: '2026.07.04', sha256: 'd'.repeat(64) },
      alass: { version: '2.0.0', sha256: 'e'.repeat(64) },
    },
  };
  const bundleGz = makeFakeBundle('3.6.25', [], newLock);
  const sha = crypto.createHash('sha256').update(bundleGz).digest('hex');
  const sums = `${sha}  triboon-app-v3.6.25.tar.gz\n`;

  const mockFetch = async (url) => {
    if (url.endsWith('/releases/latest')) {
      return { statusCode: 302, finalUrl: 'https://github.com/d1same/triboon/releases/tag/v3.6.25', body: Buffer.alloc(0) };
    }
    if (url.endsWith('/v3.6.25/SHA256SUMS.txt')) {
      return { statusCode: 200, finalUrl: url, body: Buffer.from(sums, 'utf8') };
    }
    if (url.endsWith('/v3.6.25/triboon-app-v3.6.25.tar.gz')) {
      return { statusCode: 200, finalUrl: url, body: bundleGz };
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  try {
    const status = await selfUpdate.checkForServerUpdate({
      appRoot: dir, platform: 'win32', inContainer: false, fresh: true, fetchBuffer: mockFetch,
    });
    assert.strictEqual(status.supported, true);
    assert.strictEqual(status.updateAvailable, true);
    assert.strictEqual(status.bundleAvailable, true);
    assert.strictEqual(status.latestVersion, '3.6.25');

    const res = await selfUpdate.applyServerUpdate({
      appRoot: dir, platform: 'win32', inContainer: false, fetchBuffer: mockFetch,
    });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.from, '3.6.24');
    assert.strictEqual(res.to, '3.6.25');
    assert.strictEqual(res.restarting, true);
    assert.strictEqual(res.runtimeUpdateAvailable, true);
    assert.deepStrictEqual(res.changedRuntimes, ['ffmpeg']);

    // Updated code landed cleanly
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version, '3.6.25');
    assert.match(fs.readFileSync(path.join(dir, 'server', 'index.js'), 'utf8'), /3\.6\.25/);
    assert.ok(fs.existsSync(path.join(dir, 'server', 'helper.js')));
    assert.match(fs.readFileSync(path.join(dir, 'web', 'index.html'), 'utf8'), /v3\.6\.25/);

    // Service config, signed node.exe, and bin/ untouched; backup captured prior version
    assert.strictEqual(fs.readFileSync(path.join(dir, 'triboon-service.xml'), 'utf8'), '<service><id>Triboon</id></service>');
    assert.strictEqual(fs.readFileSync(path.join(dir, 'node.exe'), 'utf8'), 'dummy-node');
    assert.strictEqual(fs.readFileSync(path.join(dir, 'bin', 'ffmpeg.exe'), 'utf8'), 'dummy-ffmpeg');
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, '.update-backup', 'package.json'), 'utf8')).version, '3.6.24');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    selfUpdate.resetSelfUpdateStateForTest();
  }
});

test('self-update: rejects SHA-256 mismatch, syntax error, downgrade, and incompatible Node major without touching live files', async () => {
  selfUpdate.resetSelfUpdateStateForTest();
  const dir = makeTempInstall('3.6.24');
  try {
    // 1) SHA-256 mismatch
    const bundle = makeFakeBundle('3.6.25');
    await assert.rejects(
      () => selfUpdate.applyServerUpdate({
        appRoot: dir, platform: 'win32', inContainer: false,
        fetchBuffer: async (url) => {
          if (url.endsWith('/releases/latest')) return { statusCode: 302, finalUrl: 'https://github.com/d1same/triboon/releases/tag/v3.6.25', body: Buffer.alloc(0) };
          if (url.endsWith('SHA256SUMS.txt')) return { statusCode: 200, finalUrl: url, body: Buffer.from(`${'0'.repeat(64)}  triboon-app-v3.6.25.tar.gz\n`) };
          return { statusCode: 200, finalUrl: url, body: bundle };
        },
      }),
      /SHA-256 mismatch/
    );
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version, '3.6.24');

    // 2) Syntax error caught by node --check preflight before swap
    const brokenBundle = selfUpdate.packUstarTarGz([
      { path: 'package.json', content: JSON.stringify({ name: 'triboon', version: '3.6.25' }) },
      { path: 'server/index.js', content: 'function broken( { return;;;' },
      { path: 'web/index.html', content: '<!doctype html>' },
    ]);
    const brokenSha = crypto.createHash('sha256').update(brokenBundle).digest('hex');
    await assert.rejects(
      () => selfUpdate.applyServerUpdate({
        appRoot: dir, platform: 'win32', inContainer: false,
        fetchBuffer: async (url) => {
          if (url.endsWith('/releases/latest')) return { statusCode: 302, finalUrl: 'https://github.com/d1same/triboon/releases/tag/v3.6.25', body: Buffer.alloc(0) };
          if (url.endsWith('SHA256SUMS.txt')) return { statusCode: 200, finalUrl: url, body: Buffer.from(`${brokenSha}  triboon-app-v3.6.25.tar.gz\n`) };
          return { statusCode: 200, finalUrl: url, body: brokenBundle };
        },
      })
    );
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version, '3.6.24', 'live install untouched after failed preflight');

    // 3) Same-version / downgrade rejected
    await assert.rejects(
      () => selfUpdate.applyServerUpdate({
        appRoot: dir, platform: 'win32', inContainer: false,
        fetchBuffer: async () => ({ statusCode: 302, finalUrl: 'https://github.com/d1same/triboon/releases/tag/v3.6.24', body: Buffer.alloc(0) }),
      }),
      /already up to date/i
    );

    // 4) Incompatible engines.node rejected
    const node99Bundle = makeFakeBundle('3.6.25', [], null, '>=99.0.0');
    const node99Sha = crypto.createHash('sha256').update(node99Bundle).digest('hex');
    await assert.rejects(
      () => selfUpdate.applyServerUpdate({
        appRoot: dir, platform: 'win32', inContainer: false,
        fetchBuffer: async (url) => {
          if (url.endsWith('/releases/latest')) return { statusCode: 302, finalUrl: 'https://github.com/d1same/triboon/releases/tag/v3.6.25', body: Buffer.alloc(0) };
          if (url.endsWith('SHA256SUMS.txt')) return { statusCode: 200, finalUrl: url, body: Buffer.from(`${node99Sha}  triboon-app-v3.6.25.tar.gz\n`) };
          return { statusCode: 200, finalUrl: url, body: node99Bundle };
        },
      }),
      /requires Node >=99/
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    selfUpdate.resetSelfUpdateStateForTest();
  }
});

test('self-update defers before downloading and before replacing files, then retries once idle', async () => {
  selfUpdate.resetSelfUpdateStateForTest();
  const dir = makeTempInstall();
  const backup = path.join(dir, '.update-backup');
  fs.mkdirSync(backup);
  fs.writeFileSync(path.join(backup, 'previous'), 'keep');
  const bundle = makeFakeBundle('3.6.25');
  const hash = crypto.createHash('sha256').update(bundle).digest('hex');
  let watching = true, startDuringDownload = true, downloads = 0;
  const opts = {
    appRoot: dir, platform: 'win32', inContainer: false, tag: 'v3.6.25',
    isPlaybackActive: () => watching,
    fetchBuffer: async (url) => {
      downloads++;
      if (url.endsWith('/SHA256SUMS.txt')) return { body: Buffer.from(hash + '  triboon-app-v3.6.25.tar.gz\n') };
      if (startDuringDownload) watching = true;
      return { body: bundle };
    },
  };
  const busy = { statusCode: 409, code: 'PLAYBACK_ACTIVE' };
  try {
    await assert.rejects(selfUpdate.applyServerUpdate(opts), busy);
    assert.strictEqual(downloads, 0);
    watching = false;
    await assert.rejects(selfUpdate.applyServerUpdate(opts), busy);
    assert.strictEqual(downloads, 2);
    assert.strictEqual(fs.readFileSync(path.join(backup, 'previous'), 'utf8'), 'keep');
    assert.match(fs.readFileSync(path.join(dir, 'server', 'index.js'), 'utf8'), /3\.6\.24/);
    assert.strictEqual(fs.readdirSync(dir).some(n => n.startsWith('.update-staging-')), false);
    await assert.rejects(selfUpdate.applyServerUpdate(opts), busy);
    assert.strictEqual(downloads, 2);
    watching = false;
    startDuringDownload = false;
    const result = await selfUpdate.applyServerUpdate(opts);
    assert.strictEqual(result.restarting, true);
    assert.strictEqual(result.to, '3.6.25');
    await assert.rejects(selfUpdate.applyServerUpdate(opts), /already in progress/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    selfUpdate.resetSelfUpdateStateForTest();
  }
});

test('admin update POST protects fresh VOD and live viewers, not completed players or cached mounts', async () => {
  const srv = await bootServer();
  try {
    const admin = await setupAdmin(srv.port);
    const activity = async (data) => {
      const r = await httpJson(srv.port, 'POST', '/api/activity', {
        sessionId: 'update-test', type: 'movie', state: 'watching', title: 'Private title', ...data,
      }, admin);
      assert.strictEqual(r.status, 200);
    };
    const checkBusy = async () => {
      assert.strictEqual(srv.playbackActiveForServerUpdate(), true);
      const r = await httpJson(srv.port, 'POST', '/api/server/update', {}, admin);
      assert.strictEqual(r.status, 409);
      assert.strictEqual(r.json.code, 'PLAYBACK_ACTIVE');
      assert.strictEqual(r.json.retryAfterSec, 60);
      assert.strictEqual(r.headers['retry-after'], '60');
      assert.doesNotMatch(r.raw, /Private title/);
    };
    await activity({ position: 999, duration: 1000 });
    await checkBusy(); // rounded 100% is not the end
    assert.strictEqual(srv.playbackActiveForServerUpdate(Date.now() + 46000), false);
    await activity({ position: 1000, duration: 1000 });
    assert.strictEqual(srv.playbackActiveForServerUpdate(), false);
    await activity({ type: 'live', position: 600, duration: 600 });
    await checkBusy();
    await activity({ state: 'stopped' });
    assert.strictEqual(srv.playbackActiveForServerUpdate(), false);
    srv.liveStreamsForTest().set('update-live', {});
    await checkBusy();
    srv.liveStreamsForTest().delete('update-live');
    const vf = { id: 'update-vod', streamable: true, _activeStreamReads: 1, _playbackTouched: Date.now() };
    srv.mounts.set(vf.id, vf);
    await checkBusy();
    vf._activeStreamReads = 0;
    assert.strictEqual(srv.playbackActiveForServerUpdate(), false);
  } finally {
    srv.liveStreamsForTest().delete('update-live');
    srv.mounts.delete('update-vod');
    await srv.shutdown();
  }
});

test('self-update HTTP route: GET /api/server/update and ?fresh=1 answer 200 without ctx.q crash (Issue #87)', async () => {
  const srv = await bootServer();
  try {
    const admin = await setupAdmin(srv.port);
    const res1 = await httpJson(srv.port, 'GET', '/api/server/update', null, admin);
    assert.strictEqual(res1.status, 200, `expected 200, got ${res1.status}: ${JSON.stringify(res1.json)}`);
    assert.strictEqual(typeof res1.json.supported, 'boolean');
    assert.strictEqual(typeof res1.json.currentVersion, 'string');
    assert.strictEqual(res1.json.error, undefined);

    const res2 = await httpJson(srv.port, 'GET', '/api/server/update?fresh=1', null, admin);
    assert.strictEqual(res2.status, 200, `expected 200 on ?fresh=1, got ${res2.status}: ${JSON.stringify(res2.json)}`);
    assert.strictEqual(res2.json.currentVersion, res1.json.currentVersion);
  } finally {
    await srv.shutdown();
  }
});

test('self-update UI contract: server updates live in one single panel under Server -> Status', () => {
  const ui = fs.readFileSync(path.join(__dirname, '..', 'web', 'index.html'), 'utf8');
  assert.ok(!ui.includes('id="winServerUpdate"'), 'Preferences -> App updates must not duplicate a second Windows server update button');
  assert.ok(ui.includes('id="serverUpdatePanel"'), 'Server -> Status must host the single authoritative Server update panel');
  assert.match(ui, /#apkUpdateStatus\.updateAvail,#srvUpdateStatus\.updateAvail\{/, 'server update availability hint shares the amber highlight style');
  assert.match(ui, /\.btn\[hidden\]\{display:none!important\}/, 'hidden buttons like #srvUpdateNowBtn and #srvUpdateExeBtn actually hide over .btn display:inline-flex');
  assert.match(ui, /if \(isSrv && key === 'server'\) loadServerUpdateStatus\(false\);/, 'switching to Server -> Status refreshes server update status automatically');
});

test('self-update (NEW-20): mid-swap rename failure atomically restores prior server dir, service xml resets failure counter, installer cleans .update-*', async () => {
  selfUpdate.resetSelfUpdateStateForTest();
  const dir = makeTempInstall('3.6.24');
  const origRename = fs.renameSync;
  try {
    const bundle = makeFakeBundle('3.6.25');
    const sha = crypto.createHash('sha256').update(bundle).digest('hex');
    let webSwapAttempted = false;
    fs.renameSync = function patchedRename(src, dst) {
      // Let `server` swap succeed, then fail swapping `web` to prove atomic rollback restores `server`!
      if (!webSwapAttempted && String(dst).endsWith(`${path.sep}web`) && String(src).includes('.update-staging-')) {
        webSwapAttempted = true;
        const e = new Error('Simulated mid-swap EIO');
        e.code = 'EIO';
        throw e;
      }
      return origRename.call(fs, src, dst);
    };
    await assert.rejects(
      () => selfUpdate.applyServerUpdate({
        appRoot: dir, platform: 'win32', inContainer: false, skipSyntaxCheck: true,
        fetchBuffer: async (url) => {
          if (url.endsWith('/releases/latest')) return { statusCode: 302, finalUrl: 'https://github.com/d1same/triboon/releases/tag/v3.6.25', body: Buffer.alloc(0) };
          if (url.endsWith('SHA256SUMS.txt')) return { statusCode: 200, finalUrl: url, body: Buffer.from(`${sha}  triboon-app-v3.6.25.tar.gz\n`) };
          return { statusCode: 200, finalUrl: url, body: bundle };
        },
      }),
      /Simulated mid-swap EIO/
    );
    assert.strictEqual(webSwapAttempted, true);
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version, '3.6.24');
    assert.match(fs.readFileSync(path.join(dir, 'server', 'index.js'), 'utf8'), /3\.6\.24/, 'server/index.js restored to original 3.6.24 after mid-swap failure');
    assert.match(fs.readFileSync(path.join(dir, 'web', 'index.html'), 'utf8'), /3\.6\.24/, 'web/index.html restored to original 3.6.24 after mid-swap failure');

    // Service XML resets SCM failure counter and Inno installer cleans .update-* leftovers
    const xml = fs.readFileSync(path.join(__dirname, '..', 'installer', 'windows', 'triboon-service.xml'), 'utf8');
    assert.match(xml, /<resetfailure>1 hour<\/resetfailure>/);
    const iss = fs.readFileSync(path.join(__dirname, '..', 'installer', 'windows', 'Triboon.iss'), 'utf8');
    assert.match(iss, /\.update-\*/);
  } finally {
    fs.renameSync = origRename;
    fs.rmSync(dir, { recursive: true, force: true });
    selfUpdate.resetSelfUpdateStateForTest();
  }
});
