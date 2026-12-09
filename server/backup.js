'use strict';
// Encrypted, portable server backup & restore for Triboon.
//
// Zero runtime npm dependencies: uses Node's built-in crypto (scrypt + AES-256-GCM)
// and zlib (gzip with bounded output length to guard against zip bombs).
//
// Why re-encrypting matters:
//   Server A encrypts settings.json and admin 2FA secrets using Server A's secret.json
//   (or TRIBOON_SECRET). On export, secrets are decrypted in memory and sealed inside
//   a single archive encrypted with the admin's chosen backup passphrase. On import on
//   Server B, the archive is decrypted with that passphrase and re-encrypted using
//   Server B's own secret.json / TRIBOON_SECRET — so migrations across Windows, Linux,
//   Docker, and VPS work seamlessly without copying secret.json.
//
// Disposable caches (tmdb-cache, epgcaches, iptvcaches, library.sqlite, thumbs,
// subcache, segment-cache, verdicts) are intentionally excluded so archives stay tiny
// (~100-500 KB) and portable across operating systems.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const BACKUP_FORMAT = 'triboon-backup';
const BACKUP_VERSION = 1;
const BACKUP_AAD = Buffer.from('triboon-backup-v1', 'utf8');
const MIN_PASSPHRASE_LENGTH = 8;
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;       // 25 MB encrypted JSON envelope cap
const MAX_DECOMPRESSED_BYTES = 64 * 1024 * 1024; // 64 MB gunzip output cap (zip-bomb guard)
const SCRYPT_OPTS = { N: 16384, r: 8, p: 1 };

const VALID_SCOPES = ['settings', 'users', 'watch', 'libraries'];

const WATCH_TABLES = [
  ['watch', {}],
  ['watchlist', {}],
  ['watchStats', { users: {} }],
  ['watchKeyState', {}],
  ['activityHistory', { rows: [] }],
  ['iptvfavs', {}],
  ['iptvgroups', {}],
  ['traktOutbox', {}],
  ['debrid-memory', { v: 1, entries: [] }],
];

function normalizeScopes(raw, { defaultAll = false } = {}) {
  if (!raw || typeof raw !== 'object') {
    return {
      settings: true,
      users: true,
      watch: true,
      libraries: !!defaultAll,
    };
  }
  return {
    settings: !!raw.settings,
    users: !!raw.users,
    watch: !!raw.watch,
    libraries: !!raw.libraries,
  };
}

function hasAnyScope(scopes) {
  return VALID_SCOPES.some((k) => !!(scopes && scopes[k]));
}

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function validatePassphrase(passphrase) {
  const s = String(passphrase || '');
  if (s.length < MIN_PASSPHRASE_LENGTH) {
    throw Object.assign(new Error(`Backup passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters`), { status: 400 });
  }
  if (s.length > 256) {
    throw Object.assign(new Error('Backup passphrase is too long (max 256 characters)'), { status: 400 });
  }
  return s;
}

function encryptPayload(payloadObj, passphrase) {
  const pass = validatePassphrase(passphrase);
  const jsonBuf = Buffer.from(JSON.stringify(payloadObj), 'utf8');
  const gzBuf = zlib.gzipSync(jsonBuf, { level: 6 });
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(pass, salt, 32, SCRYPT_OPTS);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(BACKUP_AAD);
  const ct = Buffer.concat([cipher.update(gzBuf), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    format: BACKUP_FORMAT,
    v: BACKUP_VERSION,
    kdf: 'scrypt',
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    data: ct.toString('base64'),
  };
}

function parseEnvelope(rawBackup) {
  let env = rawBackup;
  if (typeof env === 'string') {
    if (Buffer.byteLength(env, 'utf8') > MAX_UPLOAD_BYTES) {
      throw Object.assign(new Error('Backup file is too large (max 25 MB)'), { status: 413 });
    }
    try { env = JSON.parse(env); }
    catch { throw Object.assign(new Error('Invalid backup file format (not valid JSON)'), { status: 400 }); }
  }
  if (!isPlainObject(env) || env.format !== BACKUP_FORMAT || env.v !== BACKUP_VERSION) {
    throw Object.assign(new Error('Unrecognized backup file (expected a Triboon v1 backup)'), { status: 400 });
  }
  for (const field of ['salt', 'iv', 'tag', 'data']) {
    if (typeof env[field] !== 'string' || !env[field].length) {
      throw Object.assign(new Error('Backup file is incomplete or corrupted'), { status: 400 });
    }
  }
  return env;
}

function decryptPayload(rawBackup, passphrase) {
  const env = parseEnvelope(rawBackup);
  const pass = String(passphrase || '');
  if (!pass) {
    throw Object.assign(new Error('Enter the backup passphrase'), { status: 400 });
  }
  let gzBuf;
  try {
    const salt = Buffer.from(env.salt, 'base64');
    const iv = Buffer.from(env.iv, 'base64');
    const tag = Buffer.from(env.tag, 'base64');
    const ct = Buffer.from(env.data, 'base64');
    if (salt.length !== 16 || iv.length !== 12 || tag.length !== 16 || !ct.length) {
      throw new Error('bad envelope lengths');
    }
    const key = crypto.scryptSync(pass, salt, 32, SCRYPT_OPTS);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(BACKUP_AAD);
    decipher.setAuthTag(tag);
    gzBuf = Buffer.concat([decipher.update(ct), decipher.final()]);
  } catch {
    throw Object.assign(new Error('Wrong backup passphrase or corrupted backup file'), { status: 400 });
  }
  let rawJson;
  try {
    rawJson = zlib.gunzipSync(gzBuf, { maxOutputLength: MAX_DECOMPRESSED_BYTES }).toString('utf8');
  } catch (e) {
    const msg = e && e.code === 'ERR_BUFFER_TOO_LARGE'
      ? 'Backup archive exceeds maximum unpacked size (64 MB)'
      : 'Corrupted backup archive payload';
    throw Object.assign(new Error(msg), { status: 400 });
  }
  let payload;
  try { payload = JSON.parse(rawJson); }
  catch { throw Object.assign(new Error('Corrupted backup JSON payload'), { status: 400 }); }
  if (!isPlainObject(payload) || payload.format !== BACKUP_FORMAT || payload.version !== BACKUP_VERSION || !isPlainObject(payload.data)) {
    throw Object.assign(new Error('Backup payload schema is invalid'), { status: 400 });
  }
  return payload;
}

function summarizeData(data = {}) {
  const s = isPlainObject(data.settings) ? data.settings : null;
  const usersDoc = isPlainObject(data.users) && Array.isArray(data.users.list) ? data.users.list : null;
  const invitesDoc = isPlainObject(data.invites) ? data.invites : null;
  const watchDoc = isPlainObject(data.watch) ? data.watch : null;
  const wlDoc = isPlainObject(data.watchlist) ? data.watchlist : null;
  const libsDoc = isPlainObject(data.libraries) && Array.isArray(data.libraries.list) ? data.libraries.list
    : Array.isArray(data.libraries) ? data.libraries : null;
  let profiles = 0;
  if (usersDoc) {
    for (const u of usersDoc) profiles += Array.isArray(u && u.profiles) ? u.profiles.length : 1;
  }
  let watchlistEntries = 0;
  if (wlDoc) {
    for (const v of Object.values(wlDoc)) {
      if (Array.isArray(v)) watchlistEntries += v.length;
      else if (isPlainObject(v)) watchlistEntries += Object.keys(v).length;
    }
  }
  const iptvCount = s
    ? (Array.isArray(s.iptvSources) ? s.iptvSources.length : ((s.iptvUrl || s.xtHost) ? 1 : 0))
    : 0;
  return {
    providers: s && Array.isArray(s.providers) ? s.providers.length : 0,
    debridProviders: s && Array.isArray(s.debridProviders) ? s.debridProviders.length : 0,
    indexers: s && Array.isArray(s.indexers) ? s.indexers.length : 0,
    iptvSources: iptvCount,
    tmdbConfigured: !!(s && s.tmdbKey),
    users: usersDoc ? usersDoc.length : 0,
    profiles,
    invites: invitesDoc ? Object.keys(invitesDoc).length : 0,
    watchEntries: watchDoc ? Object.keys(watchDoc).length : 0,
    watchlistEntries,
    libraries: libsDoc ? libsDoc.length : 0,
  };
}

function collectBackupData({ store, auth, settings }, scopes) {
  const data = {};
  if (scopes.settings) {
    data.settings = structuredClone(settings.get() || {});
  }
  if (scopes.users) {
    data.users = auth.exportUsersForBackup();
    data.invites = structuredClone(store.read('invites', {}));
    data.prefs = structuredClone(store.read('prefs', {}));
  }
  if (scopes.watch) {
    for (const [table, fallback] of WATCH_TABLES) {
      data[table] = structuredClone(store.read(table, fallback));
    }
  }
  if (scopes.libraries) {
    data.libraries = structuredClone(store.read('libraries', { list: [] }));
  }
  return data;
}

function createBackup({ store, auth, settings, appVersion = '0.0.0', scopes, passphrase }) {
  const normScopes = normalizeScopes(scopes);
  if (!hasAnyScope(normScopes)) {
    throw Object.assign(new Error('Select at least one section to export'), { status: 400 });
  }
  const data = collectBackupData({ store, auth, settings }, normScopes);
  const summary = summarizeData(data);
  const payload = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    createdAt: new Date().toISOString(),
    appVersion: String(appVersion || '0.0.0'),
    scopes: normScopes,
    summary,
    data,
  };
  const backup = encryptPayload(payload, passphrase);
  const stamp = new Date().toISOString().slice(0, 10);
  return {
    filename: `triboon-backup-${stamp}.triboon-backup`,
    createdAt: payload.createdAt,
    scopes: normScopes,
    summary,
    bytes: Buffer.byteLength(JSON.stringify(backup), 'utf8'),
    backup,
  };
}

function inspectBackup(rawBackup, passphrase) {
  const payload = decryptPayload(rawBackup, passphrase);
  const availableScopes = {
    settings: isPlainObject(payload.data.settings),
    users: isPlainObject(payload.data.users) && Array.isArray(payload.data.users.list),
    watch: WATCH_TABLES.some(([t]) => payload.data[t] !== undefined),
    libraries: payload.data.libraries !== undefined,
  };
  return {
    createdAt: payload.createdAt || null,
    appVersion: payload.appVersion || null,
    scopes: availableScopes,
    summary: summarizeData(payload.data),
  };
}

function saveSafetySnapshot({ store, auth, settings, dataDir, appVersion }) {
  try {
    const dir = path.join(dataDir || store.dir, 'backups');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const allScopes = { settings: true, users: true, watch: true, libraries: true };
    const secretPass = String(auth.secret || crypto.randomBytes(16).toString('hex')).slice(0, 64);
    const snap = createBackup({ store, auth, settings, appVersion, scopes: allScopes, passphrase: secretPass });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const name = `pre-import-${stamp}.triboon-backup`;
    fs.writeFileSync(path.join(dir, name), JSON.stringify(snap.backup), { mode: 0o600 });
    try {
      const snaps = fs.readdirSync(dir)
        .filter((f) => /^pre-import-.+\.triboon-backup$/.test(f))
        .sort();
      for (const old of snaps.slice(0, Math.max(0, snaps.length - 5))) {
        try { fs.unlinkSync(path.join(dir, old)); } catch {}
      }
    } catch {}
    return name;
  } catch {
    return null;
  }
}

function applyBackup({ store, auth, settings, dataDir, appVersion = '0.0.0', rawBackup, passphrase, scopes, onApplied }) {
  if (store && store.freezeCriticalWrites) {
    throw Object.assign(new Error('Server is in safe mode (secret unavailable); resolve storage before restoring a backup'), { status: 503 });
  }
  const payload = decryptPayload(rawBackup, passphrase);
  const reqScopes = normalizeScopes(scopes, { defaultAll: true });
  const available = {
    settings: isPlainObject(payload.data.settings),
    users: isPlainObject(payload.data.users) && Array.isArray(payload.data.users.list),
    watch: WATCH_TABLES.some(([t]) => payload.data[t] !== undefined),
    libraries: isPlainObject(payload.data.libraries) && Array.isArray(payload.data.libraries.list),
  };
  const toRestore = {
    settings: reqScopes.settings && available.settings,
    users: reqScopes.users && available.users,
    watch: reqScopes.watch && available.watch,
    libraries: reqScopes.libraries && available.libraries,
  };
  if (!hasAnyScope(toRestore)) {
    throw Object.assign(new Error('None of the selected sections exist in this backup file'), { status: 400 });
  }
  // Pre-validate users before writing ANY table so an invalid users list never leaves a half-restored server.
  if (toRestore.users) {
    auth.validateUsersForBackup(payload.data.users);
  }

  const safetySnapshot = saveSafetySnapshot({ store, auth, settings, dataDir, appVersion });
  const writtenTables = [];

  if (toRestore.settings) {
    settings.set(payload.data.settings);
  }
  if (toRestore.users) {
    auth.importUsersFromBackup(payload.data.users);
    if (isPlainObject(payload.data.invites)) {
      store.write('invites', payload.data.invites);
      writtenTables.push('invites');
    }
    if (isPlainObject(payload.data.prefs)) {
      store.write('prefs', payload.data.prefs);
      writtenTables.push('prefs');
    }
  }
  if (toRestore.watch) {
    for (const [table, fallback] of WATCH_TABLES) {
      if (payload.data[table] !== undefined && isPlainObject(payload.data[table])) {
        store.write(table, payload.data[table] ?? fallback);
        writtenTables.push(table);
      }
    }
  }
  if (toRestore.libraries && payload.data.libraries !== undefined) {
    store.write('libraries', payload.data.libraries);
    writtenTables.push('libraries');
  }
  if (writtenTables.length) store.flush(writtenTables);
  if (typeof onApplied === 'function') onApplied(toRestore);

  const restoredScopes = VALID_SCOPES.filter((k) => toRestore[k]);
  return {
    ok: true,
    restoredScopes,
    summary: summarizeData(payload.data),
    safetySnapshot,
    reloginRequired: toRestore.users,
  };
}

module.exports = {
  BACKUP_FORMAT,
  BACKUP_VERSION,
  MIN_PASSPHRASE_LENGTH,
  MAX_UPLOAD_BYTES,
  MAX_DECOMPRESSED_BYTES,
  createBackup,
  inspectBackup,
  applyBackup,
  encryptPayload,
  decryptPayload,
};
