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
