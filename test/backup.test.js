'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const { encryptPayload, decryptPayload } = require('../server/backup');
const { totpCode } = require('../server/auth');
const { httpJson, bootServer } = require('./helpers');

async function bootTempServer(secret) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-backup-'));
  const prevSecret = process.env.TRIBOON_SECRET;
  const mod = await bootServer({ TRIBOON_DATA: dataDir, TRIBOON_SECRET: secret, TMDB_BASE: 'http://127.0.0.1:1' });
  const close = async () => {
    try { if (typeof mod.server.closeAllConnections === 'function') mod.server.closeAllConnections(); } catch {}
    await mod.shutdown();
    if (prevSecret === undefined) delete process.env.TRIBOON_SECRET; else process.env.TRIBOON_SECRET = prevSecret;
    try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {}
  };
  return { port: mod.port, dataDir, close };
}

test('backup crypto: encrypt/decrypt round-trip, wrong passphrase & tamper rejection', () => {
  const sample = {
    format: 'triboon-backup',
    version: 1,
    createdAt: new Date().toISOString(),
    appVersion: '3.6.15',
    data: { settings: { tmdbKey: 'super-secret-tmdb-key' } },
  };
  assert.throws(() => encryptPayload(sample, 'short'), /at least 8 characters/i);
  const env = encryptPayload(sample, 'correct-horse-battery');
  const serialized = JSON.stringify(env);
  assert.ok(!serialized.includes('super-secret-tmdb-key'), 'plaintext secrets never appear in encrypted envelope');

  const dec = decryptPayload(env, 'correct-horse-battery');
  assert.equal(dec.data.settings.tmdbKey, 'super-secret-tmdb-key');

  assert.throws(() => decryptPayload(env, 'wrong-passphrase'), /Wrong backup passphrase/i);

  const tampered = { ...env, data: Buffer.from('tampered-ciphertext').toString('base64') };
  assert.throws(() => decryptPayload(tampered, 'correct-horse-battery'), /Wrong backup passphrase/i);
});

test('backup E2E: cross-server encrypted migration preserves providers, Debrid, users, 2FA TOTP, and watch history across different TRIBOON_SECRET values', async () => {
  // 1. Boot Server A with secret A and populate settings, users, 2FA, watch history & watchlist
  const srvA = await bootTempServer('server-a-unique-secret-1111');
  let exported;
  let totpSecretA;
  try {
    const setupA = await httpJson(srvA.port, 'POST', '/api/setup', { name: 'ownerA', password: 'ownerA-password-1' });
    assert.equal(setupA.status, 200);
    let adminA = setupA.json.token;

    // Configure providers, Debrid, indexer, TMDB key
    assert.equal((await httpJson(srvA.port, 'POST', '/api/settings', {
      tmdbKey: 'tmdb-key-from-server-a',
      sourcePriority: 'debrid_first',
      addProvider: { host: 'news.server-a.example', port: 563, tls: true, user: 'uA', pass: 'pA-secret', connections: 24 },
      addDebridProvider: { type: 'torbox', name: 'TorBox Main', apiKey: 'tb-secret-a' },
      addIndexer: { name: 'NZBgeek', url: 'https://api.nzbgeek.info', apikey: 'ix-secret-a', type: 'newznab' },
    }, adminA)).status, 200);

    // Enable Admin 2FA on Server A to verify TOTP secret re-encryption across secrets
    const totpSetup = await httpJson(srvA.port, 'POST', '/api/me/totp/setup', { password: 'ownerA-password-1' }, adminA);
    assert.equal(totpSetup.status, 200);
    totpSecretA = totpSetup.json.secret;
    const totpEnable = await httpJson(srvA.port, 'POST', '/api/me/totp/enable', {
      password: 'ownerA-password-1',
      code: totpCode(totpSecretA),
    }, adminA);
    assert.equal(totpEnable.status, 200);
    if (totpEnable.json && totpEnable.json.token) adminA = totpEnable.json.token;

    // Create family user bob with watch history and watchlist
    const inv = await httpJson(srvA.port, 'POST', '/api/invites', { policy: { maxResolutionRank: 3 } }, adminA);
    assert.equal(inv.status, 200, `invite create failed: ${inv.raw}`);
    const bobJoin = await httpJson(srvA.port, 'POST', '/api/invite/accept', {
      token: inv.json.token,
      name: 'bob',
      password: 'bob-password-1',
    });
    assert.equal(bobJoin.status, 200);
    const bobTok = bobJoin.json.token;
    assert.equal((await httpJson(srvA.port, 'POST', '/api/watch', {
      key: 'tmdb:movie:603',
      position: 1234,
      duration: 8160,
      meta: { title: 'The Matrix', type: 'movie', year: '1999' },
    }, bobTok)).status, 200);
    assert.equal((await httpJson(srvA.port, 'POST', '/api/watchlist', {
      key: 'tmdb:tv:1399',
      on: true,
      meta: { title: 'Game of Thrones', type: 'tv' },
    }, bobTok)).status, 200);

    // Wrong admin password is rejected on export
    const badPw = await httpJson(srvA.port, 'POST', '/api/backup/export', {
      password: 'wrong-password',
      passphrase: 'migration-passphrase-99',
      scopes: { settings: true, users: true, watch: true, libraries: false },
    }, adminA);
    assert.equal(badPw.status, 403);

    // Valid export succeeds and never leaks plaintext secrets
    const exp = await httpJson(srvA.port, 'POST', '/api/backup/export', {
      password: 'ownerA-password-1',
      passphrase: 'migration-passphrase-99',
      scopes: { settings: true, users: true, watch: true, libraries: false },
    }, adminA);
    assert.equal(exp.status, 200);
    assert.equal(exp.json.ok, true);
    assert.equal(exp.json.summary.providers, 1);
    assert.equal(exp.json.summary.debridProviders, 1);
    assert.equal(exp.json.summary.indexers, 1);
    assert.equal(exp.json.summary.users, 2);
    assert.ok(exp.json.summary.watchEntries >= 1);
    const rawBlob = JSON.stringify(exp.json.backup);
    assert.ok(!rawBlob.includes('pA-secret') && !rawBlob.includes('tb-secret-a') && !rawBlob.includes(totpSecretA),
      'encrypted export contains no plaintext provider, Debrid, or 2FA secrets');
    exported = exp.json.backup;
  } finally {
    await srvA.close();
  }

  // 2. Boot Server B with a DIFFERENT TRIBOON_SECRET and restore
  const srvB = await bootTempServer('server-b-totally-different-secret-2222');
  try {
    const setupB = await httpJson(srvB.port, 'POST', '/api/setup', { name: 'tempAdmin', password: 'tempB-password-1' });
    assert.equal(setupB.status, 200);
    const adminB = setupB.json.token;

    // Inspect rejects wrong passphrase and previews accurately with right passphrase
    const badInsp = await httpJson(srvB.port, 'POST', '/api/backup/inspect', {
      backup: exported,
      passphrase: 'wrong-passphrase',
    }, adminB);
    assert.equal(badInsp.status, 400);

    const insp = await httpJson(srvB.port, 'POST', '/api/backup/inspect', {
      backup: exported,
      passphrase: 'migration-passphrase-99',
    }, adminB);
    assert.equal(insp.status, 200);
    assert.equal(insp.json.scopes.settings, true);
    assert.equal(insp.json.scopes.users, true);
    assert.equal(insp.json.scopes.watch, true);
    assert.equal(insp.json.scopes.libraries, false);
    assert.equal(insp.json.summary.users, 2);

    // Selective restore: settings ONLY (keeps tempAdmin intact)
    const partial = await httpJson(srvB.port, 'POST', '/api/backup/import', {
      password: 'tempB-password-1',
      passphrase: 'migration-passphrase-99',
      backup: exported,
      scopes: { settings: true, users: false, watch: false, libraries: false },
    }, adminB);
    assert.equal(partial.status, 200);
    assert.deepEqual(partial.json.restoredScopes, ['settings']);
    assert.equal(partial.json.reloginRequired, false);
    assert.ok(partial.json.safetySnapshot, 'pre-import safety snapshot saved automatically');
    assert.ok(fs.existsSync(path.join(srvB.dataDir, 'backups', partial.json.safetySnapshot)));

    const cfgAfterPartial = await httpJson(srvB.port, 'GET', '/api/settings', null, adminB);
    assert.equal(cfgAfterPartial.status, 200);
    assert.equal(cfgAfterPartial.json.sourcePriority, 'debrid_first');
    assert.equal(cfgAfterPartial.json.providers[0].host, 'news.server-a.example');
    assert.equal(cfgAfterPartial.json.debridProviders[0].name, 'TorBox Main');
    assert.equal(cfgAfterPartial.json.indexers[0].name, 'NZBgeek');

    // Full restore: settings + users + watch
    const full = await httpJson(srvB.port, 'POST', '/api/backup/import', {
      password: 'tempB-password-1',
      passphrase: 'migration-passphrase-99',
      backup: exported,
      scopes: { settings: true, users: true, watch: true, libraries: false },
    }, adminB);
    assert.equal(full.status, 200);
    assert.equal(full.json.reloginRequired, true);

    // Old tempAdmin session is invalidated after user restore
    const staleMe = await httpJson(srvB.port, 'GET', '/api/me', null, adminB);
    assert.equal(staleMe.status, 401);

    // Server A's admin signs into Server B with password + Server A's 2FA TOTP code (re-encrypted under Server B's secret!)
    const loginA1 = await httpJson(srvB.port, 'POST', '/api/login', { name: 'ownerA', password: 'ownerA-password-1' });
    assert.equal(loginA1.status, 200);
    assert.equal(loginA1.json.twoFactorRequired, true, '2FA remained enabled after migrating across secrets');
    const loginA2 = await httpJson(srvB.port, 'POST', '/api/login/2fa', {
      challenge: loginA1.json.challenge,
      code: totpCode(totpSecretA),
    });
    assert.equal(loginA2.status, 200);
    assert.ok(loginA2.json.token, 'TOTP verification succeeds on Server B with a different TRIBOON_SECRET');

    // Server A's user bob signs into Server B and sees watch history + watchlist intact
    const bobLogin = await httpJson(srvB.port, 'POST', '/api/login', { name: 'bob', password: 'bob-password-1' });
    assert.equal(bobLogin.status, 200);
    const bobWatch = await httpJson(srvB.port, 'GET', '/api/watch', null, bobLogin.json.token);
    assert.equal(bobWatch.status, 200);
    const matrixWatch = Array.isArray(bobWatch.json)
      ? bobWatch.json.find((x) => x.key === 'tmdb:movie:603')
      : bobWatch.json['tmdb:movie:603'];
    assert.ok(matrixWatch && matrixWatch.position === 1234, 'bob watch position migrated cleanly');
    const bobWl = await httpJson(srvB.port, 'GET', '/api/watchlist', null, bobLogin.json.token);
    assert.equal(bobWl.status, 200);
    assert.ok(bobWl.json.some((x) => x.key === 'tmdb:tv:1399'));
  } finally {
    await srvB.close();
  }
});

test('Backup & Restore UI panel lives cleanly under Settings -> Status with Export/Restore tabs and scope checkboxes', () => {
  const ui = fs.readFileSync(path.join(__dirname, '..', 'web', 'index.html'), 'utf8');
  assert.match(ui, /<div class="setGrid" data-stab="server">[\s\S]*?<div class="panel" id="backupPanel"><h2>Backup &amp; Restore<\/h2>/,
    'Backup & Restore panel is placed inside Settings -> Status without adding a new sidebar section');
  assert.match(ui, /id="bkModeTabs"[\s\S]*?data-bk-tab="export"[\s\S]*?data-bk-tab="import"/,
    'Backup panel separates Export and Restore via a compact sub-tab bar');
  for (const id of ['bkExpSettings', 'bkExpUsers', 'bkExpWatch', 'bkExpLibs', 'bkImpSettings', 'bkImpUsers', 'bkImpWatch', 'bkImpLibs']) {
    assert.match(ui, new RegExp(`id="${id}"`), `Backup checkbox #${id} exists`);
  }
});

test('Backup & Restore (F02): fails closed and rolls back RAM on flush failure, counts flat watchlist as 1, preserves watchOrphans, supports short secret', () => {
  const os = require('node:os');
  const { Store } = require('../server/store');
  const { Auth, SecureSettings } = require('../server/auth');
  const backup = require('../server/backup');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-bk-f02-'));
  try {
    const store = new Store(dir);
    // Short secret (<8 chars) must still produce a valid safety snapshot via SHA-256 derived passphrase
    const auth = new Auth(store, 'tiny');
    const settings = new SecureSettings(store, auth.secret);
    settings.set({ tmdbKey: 'orig-tmdb', providers: [{ host: 'news.orig.example' }] });
    store.write('watch', { 'u1:default:tmdb:movie:1': { position: 450, duration: 3600, updatedAt: 1000 } });
    store.write('watchOrphans', { 'u1:default:orphan1': { position: 99 } });
    store.write('watchlist', { 'u1:tmdb:movie:1': { meta: { title: 'One' }, addedAt: 100 } });
    store.flush();

    // 1) summarizeData counts flat { meta, addedAt } watchlist record as 1 (not 2)
    const exp = backup.createBackup({
      store, auth, settings,
      passphrase: 'backup-passphrase-123',
      scopes: { settings: true, users: true, watch: true, libraries: false },
    });
    const inspected = backup.inspectBackup(exp.backup, 'backup-passphrase-123');
    const decrypted = backup.decryptPayload(exp.backup, 'backup-passphrase-123');
    assert.strictEqual(inspected.summary.watchlistEntries, 1, 'single flat watchlist record must count as 1, not 2');
    assert.ok(decrypted.data.watchOrphans && decrypted.data.watchOrphans['u1:default:orphan1'], 'watchOrphans must be included in backup export');

    // Prepare a second encrypted backup with watch position=200 to restore
    const restorePayload = JSON.parse(JSON.stringify(decrypted));
    restorePayload.data.watch = { 'u1:default:tmdb:movie:1': { position: 200, duration: 3600, updatedAt: 2000 } };
    const restoreEnvelope = backup.encryptPayload(restorePayload, 'backup-passphrase-123');

    // 2) Inject disk flush failure on 'watch' table during applyBackup
    const origWriteSync = store._writeTableSync.bind(store);
    let failWatch = true;
    store._writeTableSync = function injectedWrite(name, doc) {
      if (failWatch && name === 'watch') return false;
      return origWriteSync(name, doc);
    };

    assert.throws(
      () => backup.applyBackup({
        store, auth, settings,
        rawBackup: restoreEnvelope,
        passphrase: 'backup-passphrase-123',
        scopes: { settings: false, users: false, watch: true, libraries: false },
        dataDir: dir,
      }),
      /failed to persist|flush|rolled back/i
    );
    // In-memory state must be rolled back to 450 (not left mutated at 200!)
    assert.strictEqual(store.read('watch', {})['u1:default:tmdb:movie:1'].position, 450, 'failed restore must roll back in-memory watch state to 450');

    // 3) Safety snapshot succeeded despite short secret ('tiny')
    const snaps = fs.existsSync(path.join(dir, 'backups')) ? fs.readdirSync(path.join(dir, 'backups')) : [];
    assert.ok(snaps.length >= 1, 'safety snapshot must succeed even with a short auth.secret');

    // 4) Once disk is healthy again, restore succeeds and restores watchOrphans
    failWatch = false;
    store.write('watchOrphans', {});
    const okRes = backup.applyBackup({
      store, auth, settings,
      rawBackup: restoreEnvelope,
      passphrase: 'backup-passphrase-123',
      scopes: { settings: false, users: false, watch: true, libraries: false },
      dataDir: dir,
    });
    assert.strictEqual(okRes.ok, true);
    assert.strictEqual(store.read('watch', {})['u1:default:tmdb:movie:1'].position, 200);
    assert.strictEqual(store.read('watchOrphans', {})['u1:default:orphan1'].position, 99);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Backup & Restore (Issues 01 & 02): rejects malformed tables before mutation (HTTP 400) and commits atomically via staged writes with disk consistency check', () => {
  const { Store } = require('../server/store');
  const { Auth, SecureSettings } = require('../server/auth');
  const backup = require('../server/backup');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-bk-i0102-'));
  try {
    const store = new Store(dir);
    const auth = new Auth(store, 'backup-atomic-secret-123456');
    const settings = new SecureSettings(store, auth.secret);
    settings.set({ tmdbKey: 'keep-tmdb', providers: [{ host: 'news.keep.example' }], indexers: [], debridProviders: [], iptvSources: [] });
    auth.createUser({ name: 'owner', password: 'owner-pass-1', role: 'admin' });
    store.write('watch', { 'u1:default:tmdb:movie:1': { position: 450, duration: 3600, updatedAt: 1000 } });
    store.write('watchlist', { 'u1:tmdb:movie:1': { meta: { title: 'Keep' }, addedAt: 100 } });
    store.write('prefs', { u1: { theme: 'dark' } });
    store.write('watchStats', { users: { u1: { totalSec: 450 } } });
    store.flush();

    const base = backup.decryptPayload(
      backup.createBackup({
        store, auth, settings,
        passphrase: 'passphrase-strong-1',
        scopes: { settings: true, users: true, watch: true, libraries: false },
      }).backup,
      'passphrase-strong-1'
    );

    // 1) Issue 01: malformed watch/watchStats/prefs/users tables are rejected with status=400 BEFORE snapshot or mutation
    const badCases = [
      ['watch array', (d) => { d.watch = []; }, { settings: false, users: false, watch: true, libraries: false }],
      ['watchStats bad users', (d) => { d.watchStats = { users: 'bad' }; }, { settings: false, users: false, watch: true, libraries: false }],
      ['prefs array', (d) => { d.prefs = []; }, { settings: false, users: true, watch: false, libraries: false }],
      ['users profiles not array', (d) => { d.users.list[0].profiles = {}; }, { settings: false, users: true, watch: false, libraries: false }],
    ];
    for (const [label, mutate, scopes] of badCases) {
      const bad = JSON.parse(JSON.stringify(base));
      mutate(bad.data);
      const env = backup.encryptPayload(bad, 'passphrase-strong-1');
      assert.throws(
        () => backup.applyBackup({ store, auth, settings, rawBackup: env, passphrase: 'passphrase-strong-1', scopes, dataDir: dir }),
        (err) => err && err.status === 400,
        `${label} must throw HTTP 400 before mutating`
      );
      assert.strictEqual(store.read('watch', {})['u1:default:tmdb:movie:1'].position, 450, `${label} must not touch watch history`);
    }
    assert.strictEqual(fs.existsSync(path.join(dir, 'backups')), false, 'pre-validation failure must not even create safety snapshots');

    // 2) Issue 02: staging failure on 2nd table leaves ZERO disk writes across ALL tables (no memory/disk split!)
    const nextDoc = JSON.parse(JSON.stringify(base));
    nextDoc.data.watch = { 'u1:default:tmdb:movie:1': { position: 200, duration: 3600, updatedAt: 2000 } };
    nextDoc.data.watchlist = { 'u1:tmdb:movie:2': { meta: { title: 'New' }, addedAt: 200 } };
    const nextEnv = backup.encryptPayload(nextDoc, 'passphrase-strong-1');

    const origStage = store._stageTableSync.bind(store);
    let stageCalls = 0;
    store._stageTableSync = function failSecondStage(table, doc) {
      stageCalls++;
      if (stageCalls === 2) return null;
      return origStage(table, doc);
    };
    assert.throws(
      () => backup.applyBackup({
        store, auth, settings,
        rawBackup: nextEnv,
        passphrase: 'passphrase-strong-1',
        scopes: { settings: false, users: false, watch: true, libraries: false },
        dataDir: dir,
      }),
      (err) => err && err.status === 500 && !err.rollbackFailed
    );
    store._stageTableSync = origStage;
    // Reopen fresh Store from disk: watch.json MUST still have 450s and store must have 0 dirty tables
    const freshAfterStageFail = new Store(dir);
    assert.strictEqual(freshAfterStageFail.read('watch', {})['u1:default:tmdb:movie:1'].position, 450, 'disk watch.json must remain 450s after staging failure');
    assert.strictEqual(store.dirty.size, 0, 'no dirty tables left after clean staging abort');

    // 3) Issue 02: sustained disk-full during commit AND rollback surfaces rollbackFailed=true and dirtyTables
    const origCommit = store._commitStagedSync.bind(store);
    const origWrite = store._writeTableSync.bind(store);
    let commitCalls = 0;
    let failWrites = false;
    store._commitStagedSync = function failSecondCommit(staged) {
      commitCalls++;
      if (commitCalls === 2) {
        failWrites = true;
        return false;
      }
      return origCommit(staged);
    };
    store._writeTableSync = function failRollbackWrite(name, doc) {
      if (failWrites) return false;
      return origWrite(name, doc);
    };
    assert.throws(
      () => backup.applyBackup({
        store, auth, settings,
        rawBackup: nextEnv,
        passphrase: 'passphrase-strong-1',
        scopes: { settings: false, users: false, watch: true, libraries: false },
        dataDir: dir,
      }),
      (err) => err && err.status === 500 && err.rollbackFailed === true && Array.isArray(err.dirtyTables) && err.dirtyTables.length > 0 && !!err.safetySnapshot
    );
    store._commitStagedSync = origCommit;
    store._writeTableSync = origWrite;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
