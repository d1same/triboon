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
const { fsyncFileSync, fsyncDirSync } = require('./store');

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
  ['watchOrphans', {}],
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
      else if (isPlainObject(v)) {
        // Watchlist is stored as a flat map { "<uid>:<key>": { meta, addedAt } }; count 1 per entry
        // while keeping legacy nested { "<uid>": { "<key>": ... } } fallback intact.
        watchlistEntries += ('meta' in v || 'addedAt' in v) ? 1 : Object.keys(v).length;
      }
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

function collectBackupData({ store, auth, settings }, scopes, { allowUnreadable = false } = {}) {
  const data = {};
  const checkReadable = (table, unreadable) => {
    if (!unreadable) return true;
    if (!allowUnreadable) {
      throw Object.assign(new Error(`Cannot export backup while '${table}' data is unreadable on disk`), { status: 503 });
    }
    return false;
  };
  if (scopes.settings) {
    const s = settings.get() || {};
    if (checkReadable('settings', !!settings.unreadable)) {
      data.settings = structuredClone(s);
    }
  }
  if (scopes.users) {
    const u = auth.exportUsersForBackup();
    if (checkReadable('users', !!(store && store.readFailed && store.readFailed('users')))) {
      data.users = u;
    }
    const inv = store.read('invites', {});
    if (checkReadable('invites', !!(store && store.readFailed && store.readFailed('invites')))) {
      data.invites = structuredClone(inv);
    }
    const pr = store.read('prefs', {});
    if (checkReadable('prefs', !!(store && store.readFailed && store.readFailed('prefs')))) {
      data.prefs = structuredClone(pr);
    }
  }
  if (scopes.watch) {
    for (const [table, fallback] of WATCH_TABLES) {
      const val = store.read(table, fallback);
      if (checkReadable(table, !!(store && store.readFailed && store.readFailed(table)))) {
        data[table] = structuredClone(val != null ? val : fallback);
      }
    }
  }
  if (scopes.libraries) {
    const libs = store.read('libraries', { list: [] });
    if (checkReadable('libraries', !!(store && store.readFailed && store.readFailed('libraries')))) {
      data.libraries = structuredClone(libs);
    }
  }
  return data;
}

function createBackup({ store, auth, settings, appVersion = '0.0.0', scopes, passphrase, allowUnreadable = false }) {
  const normScopes = normalizeScopes(scopes);
  if (!hasAnyScope(normScopes)) {
    throw Object.assign(new Error('Select at least one section to export'), { status: 400 });
  }
  const data = collectBackupData({ store, auth, settings }, normScopes, { allowUnreadable });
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

function validateWatchTable(table, val) {
  // Older backups exported `debrid-memory: null` when DebridMemory initialized the cache with null.
  if (table === 'debrid-memory' && val === null) return true;
  if (!isPlainObject(val)) return false;
  if (table === 'watch' || table === 'watchOrphans') {
    for (const v of Object.values(val)) {
      if (!isPlainObject(v)) return false;
    }
  } else if (table === 'watchlist') {
    for (const v of Object.values(val)) {
      if (!isPlainObject(v) && !Array.isArray(v)) return false;
    }
  } else if (table === 'watchStats') {
    if (val.users !== undefined) {
      if (!isPlainObject(val.users)) return false;
      for (const u of Object.values(val.users)) {
        if (!isPlainObject(u)) return false;
      }
    }
  } else if (table === 'activityHistory') {
    if (val.rows !== undefined) {
      if (!Array.isArray(val.rows)) return false;
      for (const r of val.rows) if (!isPlainObject(r)) return false;
    }
  } else if (table === 'iptvfavs' || table === 'iptvgroups') {
    for (const v of Object.values(val)) {
      if (!Array.isArray(v)) return false;
    }
  } else if (table === 'traktOutbox') {
    for (const v of Object.values(val)) {
      if (!Array.isArray(v) || v.some((op) => !isPlainObject(op))) return false;
    }
  } else if (table === 'debrid-memory') {
    if (val.entries !== undefined) {
      if (!Array.isArray(val.entries)) return false;
      for (const e of val.entries) if (!isPlainObject(e)) return false;
    }
  }
  return true;
}

function validateBackupScopeData(data, reqScopes, auth) {
  if (!isPlainObject(data)) {
    throw Object.assign(new Error('Backup payload data is invalid'), { status: 400 });
  }
  if (reqScopes.settings && data.settings !== undefined) {
    if (!isPlainObject(data.settings)) {
      throw Object.assign(new Error('Backup contains an invalid settings section'), { status: 400 });
    }
    for (const k of ['providers', 'indexers', 'debridProviders', 'iptvSources']) {
      if (data.settings[k] !== undefined && data.settings[k] !== null && !Array.isArray(data.settings[k])) {
        throw Object.assign(new Error(`Backup settings.${k} must be an array`), { status: 400 });
      }
    }
  }
  if (reqScopes.users) {
    if (data.users !== undefined) auth.validateUsersForBackup(data.users);
    if (data.invites !== undefined && !isPlainObject(data.invites)) {
      throw Object.assign(new Error('Backup contains an invalid invites table'), { status: 400 });
    }
    if (data.prefs !== undefined && !isPlainObject(data.prefs)) {
      throw Object.assign(new Error('Backup contains an invalid prefs table'), { status: 400 });
    }
  }
  if (reqScopes.watch) {
    for (const [table] of WATCH_TABLES) {
      if (data[table] !== undefined && !validateWatchTable(table, data[table])) {
        throw Object.assign(new Error(`Backup contains an invalid '${table}' table`), { status: 400 });
      }
    }
  }
  if (reqScopes.libraries && data.libraries !== undefined) {
    if (!isPlainObject(data.libraries) || !Array.isArray(data.libraries.list)) {
      throw Object.assign(new Error('Backup contains an invalid libraries section'), { status: 400 });
    }
    for (const lib of data.libraries.list) {
      if (!isPlainObject(lib) || typeof lib.id !== 'string' || !lib.id.trim()) {
        throw Object.assign(new Error('Backup contains an invalid library record'), { status: 400 });
      }
    }
  }
}

function inspectBackup(rawBackup, passphrase) {
  const payload = decryptPayload(rawBackup, passphrase);
  const availableScopes = {
    settings: isPlainObject(payload.data.settings),
    users: isPlainObject(payload.data.users) && Array.isArray(payload.data.users.list),
    watch: WATCH_TABLES.some(([t]) => validateWatchTable(t, payload.data[t])),
    libraries: isPlainObject(payload.data.libraries) && Array.isArray(payload.data.libraries.list),
  };
  return {
    createdAt: payload.createdAt || null,
    appVersion: payload.appVersion || null,
    scopes: availableScopes,
    summary: summarizeData(payload.data),
  };
}

function saveSafetySnapshot({ store, auth, settings, dataDir, appVersion }) {
  const dir = path.join(dataDir || store.dir, 'backups');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const allScopes = { settings: true, users: true, watch: true, libraries: true };
  // Always derive a 64-char hex passphrase so short custom secrets never fail validatePassphrase.
  const secretPass = crypto.createHash('sha256')
    .update(String((auth && auth.secret) || crypto.randomBytes(16).toString('hex')))
    .digest('hex');
  const snap = createBackup({ store, auth, settings, appVersion, scopes: allScopes, passphrase: secretPass, allowUnreadable: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const name = `pre-import-${stamp}.triboon-backup`;
  const target = path.join(dir, name);
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'w', 0o600);
    fs.writeFileSync(fd, JSON.stringify(snap.backup), 'utf8');
    fsyncFileSync(fd);
    const closeFd = fd;
    fd = null;
    fs.closeSync(closeFd);
    fs.renameSync(tmp, target);
    fsyncDirSync(dir);
  } catch (e) {
    if (fd !== null) {
      const closeFd = fd;
      fd = null;
      try { fs.closeSync(closeFd); } catch {}
    }
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
  try {
    const snaps = fs.readdirSync(dir)
      .filter((f) => /^pre-import-.+\.triboon-backup$/.test(f))
      .sort();
    for (const old of snaps.slice(0, Math.max(0, snaps.length - 5))) {
      try { fs.unlinkSync(path.join(dir, old)); } catch {}
    }
  } catch {}
  return name;
}

function applyBackup({ store, auth, settings, dataDir, appVersion = '0.0.0', rawBackup, passphrase, scopes, onApplied, allowNoSnapshot = false }) {
  if (store && store.freezeCriticalWrites) {
    throw Object.assign(new Error('Server is in safe mode (secret unavailable); resolve storage before restoring a backup'), { status: 503 });
  }
  if (store && (store._restoreRecoveryPending || (typeof store._restoreJournalPath === 'function' && fs.existsSync(store._restoreJournalPath())))) {
    throw Object.assign(new Error('An interrupted backup restore is still pending recovery; restart or resolve storage before importing another backup'), { status: 503 });
  }
  const payload = decryptPayload(rawBackup, passphrase);
  const reqScopes = normalizeScopes(scopes, { defaultAll: true });
  // Validate every present table schema BEFORE creating a snapshot or touching RAM/disk (Issue 01).
  validateBackupScopeData(payload.data, reqScopes, auth);
  const available = {
    settings: isPlainObject(payload.data.settings),
    users: isPlainObject(payload.data.users) && Array.isArray(payload.data.users.list),
    watch: WATCH_TABLES.some(([t]) => validateWatchTable(t, payload.data[t])),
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

  // Build all next table docs in memory BEFORE mutating RAM or disk (Issue 02 two-phase commit).
  const nextEntries = [];
  if (toRestore.settings) {
    nextEntries.push(['settings', settings._encrypt(payload.data.settings)]);
  }
  if (toRestore.users) {
    nextEntries.push(['users', auth.prepareUsersFromBackup(payload.data.users)]);
    if (Object.hasOwn(payload.data, 'invites') && payload.data.invites !== undefined) {
      nextEntries.push(['invites', payload.data.invites]);
    }
    if (Object.hasOwn(payload.data, 'prefs') && payload.data.prefs !== undefined) {
      nextEntries.push(['prefs', payload.data.prefs]);
    }
  }
  if (toRestore.watch) {
    for (const [table, fallback] of WATCH_TABLES) {
      // Preserve tables omitted from older or partial backups (Issue 07). An explicitly
      // empty object in the backup still replaces/clears the table; an absent key is untouched.
      if (!Object.hasOwn(payload.data, table) || payload.data[table] === undefined) continue;
      const nextDoc = payload.data[table] !== null
        ? payload.data[table]
        : structuredClone(fallback);
      nextEntries.push([table, nextDoc]);
    }
  }
  if (toRestore.libraries && payload.data.libraries !== undefined) {
    nextEntries.push(['libraries', payload.data.libraries]);
  }

  // Capture pre-restore snapshots BEFORE creating the safety snapshot or touching disk (Issue 06).
  // Distinguish I/O-unreadable existing files (EACCES/EBUSY/EIO — refuse with 503 because original
  // bytes cannot be preserved for rollback) from corrupt-JSON/wrong-secret files (raw bytes ARE
  // readable and preserved for atomic raw-byte rollback so admins can recover from corruption).
  const readRawWithRetry = (file) => {
    for (let attempt = 0; ; attempt++) {
      try { return { ok: true, exists: true, buf: fs.readFileSync(file) }; }
      catch (e) {
        if (e && e.code === 'ENOENT') return { ok: true, exists: false, buf: null };
        if (attempt < 2) {
          try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); } catch {}
          continue;
        }
        return { ok: false, exists: true, err: e };
      }
    }
  };
  const prevDocs = new Map();
  const prevWasDirty = new Set();
  for (const [table] of nextEntries) {
    if (store.dirty && store.dirty.has(table)) prevWasDirty.add(table);
    const file = typeof store._file === 'function' ? store._file(table) : null;
    if (store.cache && store.cache.has(table)) {
      const fileExisted = !!(file && fs.existsSync(file));
      prevDocs.set(table, { had: true, fileExisted, doc: structuredClone(store.cache.get(table)), rawBytes: null });
    } else if (file) {
      const rawRes = readRawWithRetry(file);
      if (!rawRes.ok) {
        const reason = (rawRes.err && (rawRes.err.code || rawRes.err.message)) || 'unreadable';
        throw Object.assign(
          new Error(`Cannot safely restore '${table}': existing file on disk cannot be read (${reason})`),
          { status: 503 }
        );
      }
      if (!rawRes.exists) {
        prevDocs.set(table, { had: false, fileExisted: false, rawBytes: null });
      } else {
        try {
          const parsed = JSON.parse(rawRes.buf.toString('utf8'));
          prevDocs.set(table, { had: true, fileExisted: true, doc: structuredClone(parsed), rawBytes: rawRes.buf });
        } catch {
          prevDocs.set(table, { had: false, fileExisted: true, rawBytes: rawRes.buf });
        }
      }
    } else {
      prevDocs.set(table, { had: false, fileExisted: false, rawBytes: null });
    }
  }

  let safetySnapshot = null;
  try {
    safetySnapshot = saveSafetySnapshot({ store, auth, settings, dataDir, appVersion });
  } catch (e) {
    if (!allowNoSnapshot) {
      throw Object.assign(new Error(`Could not save pre-import safety snapshot: ${(e && e.message) || 'storage error'}`), { status: 500 });
    }
  }

  if (toRestore.settings) {
    const loaded = settings._load();
    settings._note(loaded.unreadable);
    if (loaded.unreadable) settings._keepUnreadableCopy();
  }

  // Phase 1: Stage EVERY table to its fsynced temp file on disk first. Disk-full / permission /
  // serialization failures abort cleanly here with ZERO RAM mutations, ZERO live files touched,
  // and ZERO dirty tables.
  const stagedList = [];
  const stagedByTable = new Map();
  let journalWritten = false;
  const cleanupStaged = (fromIndex = 0) => {
    for (let i = fromIndex; i < stagedList.length; i++) {
      try { store._unlinkTmp(stagedList[i].tmp); } catch {}
    }
  };
  const jPath = typeof store._restoreJournalPath === 'function' ? store._restoreJournalPath() : null;
  const journalStillOnDisk = () => Boolean(jPath && fs.existsSync(jPath));
  try {
    for (const [table, doc] of nextEntries) {
      const st = store._stageTableSync(table, doc);
      if (!st) throw new Error(`failed to stage ${table}`);
      stagedList.push(st);
      stagedByTable.set(table, st);
    }
    if (typeof store._writeRestoreJournalSync === 'function') {
      store._writeRestoreJournalSync(stagedList, safetySnapshot);
      journalWritten = true;
    }
  } catch (e) {
    // If rename published `.restore-journal.json` before a directory-fsync failure (7th Audit #3),
    // clear the journal BEFORE deleting staged files. If clearing the journal fails, NEVER delete
    // staged files (that would permanently brick all tables across restarts).
    let journalCleared = !journalStillOnDisk();
    if ((journalWritten || (e && e.journalPublished) || !journalCleared)
        && typeof store._clearRestoreJournalSync === 'function') {
      try {
        store._clearRestoreJournalSync({ requireDirFsync: false });
        journalCleared = !journalStillOnDisk();
      } catch {
        journalCleared = !journalStillOnDisk();
      }
    }
    if (journalCleared) {
      cleanupStaged(0);
    } else {
      store._restoreRecoveryPending = true;
      store._restoreRecoveryBlockedAll = true;
      store._protectedRestoreTmps = '*';
    }
    throw Object.assign(
      new Error(`Backup restore failed while staging files to disk (${(e && e.message) || 'storage error'})`),
      { status: 500, journalRetained: !journalCleared, safetySnapshot }
    );
  }

  // Phase 2: Commit staged files live. Track only tables actually mutated (including any table whose
  // in-place rename fallback touched disk) so rollback restores exact prior bytes or unlinks new files.
  const committedTables = [];
  let failedAtIndex = stagedList.length;
  try {
    for (let i = 0; i < stagedList.length; i++) {
      const st = stagedList[i];
      const ok = store._commitStagedSync(st);
      if (!ok) {
        failedAtIndex = i;
        if (st.inPlaceAttempted) committedTables.push(st.table);
        const errMsg = (store.lastFlushError && store.lastFlushError.message) || `failed to write ${st.table}`;
        throw Object.assign(new Error(`Backup restore failed to persist to disk (${errMsg})`), { status: 500 });
      }
      committedTables.push(st.table);
    }
    if (store && store.dir) {
      // Propagate real directory fsync errors (EIO/ENOSPC/EROFS) into rollback instead of returning ok:true (6th Audit #1g).
      fsyncDirSync(store.dir);
    }
  } catch (e) {
    // Clean any non-committed table that had its dirty flag touched by a failed _commitStagedSync.
    for (const [table] of nextEntries) {
      if (committedTables.includes(table)) continue;
      const prev = prevDocs.get(table);
      if (prev && prev.had) store.cache.set(table, prev.doc);
      else if (store.cache) store.cache.delete(table);
      if (store.dirty && !prevWasDirty.has(table)) store.dirty.delete(table);
    }

    // Durable two-phase rollback (8th Audit #4): BEFORE mutating any already-committed live file
    // back to its pre-import image, stage every rollback pre-image on disk and durably flip
    // `.restore-journal.json` to `state: 'rolling_back'`. If staging or publishing the rollback
    // journal fails (e.g. ENOSPC), leave every live file untouched matching the forward
    // `state: 'committing'` journal so next boot converges cleanly forward (preserving 7th Audit §3d).
    // Once `state: 'rolling_back'` is on disk, any crash or journal-unlink failure recovers cleanly
    // backward to 100% pre-import data with zero mixed tables and zero stuck 503 lockouts.
    const rbStaged = [];
    const rbJournalEntries = [];
    const stageRollbackBytes = (table, file, buf, doc, had) => {
      const rbTmp = `${file}.rb-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
      let fd = null;
      try {
        fd = fs.openSync(rbTmp, 'wx', 0o600);
        fs.writeFileSync(fd, buf);
        fsyncFileSync(fd);
        const closeFd = fd;
        fd = null;
        fs.closeSync(closeFd);
      } catch (stageErr) {
        if (fd !== null) {
          const closeFd = fd;
          fd = null;
          try { fs.closeSync(closeFd); } catch {}
        }
        try { fs.unlinkSync(rbTmp); } catch {}
        throw stageErr;
      }
      const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
      const ent = { table, action: 'restore', tmp: rbTmp, file, buf, bytes: buf.length, sha256, doc, had };
      rbStaged.push(ent);
      rbJournalEntries.push(ent);
    };
    const cleanupRollbackStaged = () => {
      for (const ent of rbStaged) {
        try { fs.unlinkSync(ent.tmp); } catch {}
      }
    };
    const commitRollbackFile = (ent) => {
      const { tmp: rbTmp, file: targetFile, buf } = ent;
      try {
        for (let attempt = 0; ; attempt++) {
          try { fs.renameSync(rbTmp, targetFile); break; }
          catch (re) {
            if (re && (re.code === 'EPERM' || re.code === 'EBUSY' || re.code === 'EACCES') && attempt < 4) {
              try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25); } catch {}
              continue;
            }
            throw re;
          }
        }
        try { fs.chmodSync(targetFile, 0o600); } catch {}
      } catch (err) {
        if (err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES')) {
          let wfd = null;
          try {
            try { wfd = fs.openSync(targetFile, 'r+', 0o600); }
            catch (oe) {
              if (oe && oe.code === 'ENOENT') wfd = fs.openSync(targetFile, 'w', 0o600);
              else throw oe;
            }
            let off = 0;
            while (off < buf.length) {
              off += fs.writeSync(wfd, buf, off, buf.length - off, off);
            }
            fs.ftruncateSync(wfd, buf.length);
            fsyncFileSync(wfd);
            const closeFd = wfd;
            wfd = null;
            fs.closeSync(closeFd);
            try { fs.unlinkSync(rbTmp); } catch {}
            try { fs.chmodSync(targetFile, 0o600); } catch {}
            return;
          } catch (e2) {
            if (wfd !== null) {
              const closeFd = wfd;
              wfd = null;
              try { fs.closeSync(closeFd); } catch {}
            }
            throw e2;
          }
        }
        throw err;
      }
    };

    let rollbackFailed = false;
    const rollbackFailedTables = [];
    let rollbackJournalPublished = false;

    if (committedTables.length > 0) {
      let stageErr = null;
      for (const table of committedTables) {
        const prev = prevDocs.get(table);
        const file = typeof store._file === 'function' ? store._file(table) : null;
        if (!file) {
          rollbackFailed = true;
          rollbackFailedTables.push(table);
          continue;
        }
        if (prev && prev.had) {
          const buf = Buffer.from(JSON.stringify(prev.doc, null, 0), 'utf8');
          try {
            stageRollbackBytes(table, file, buf, prev.doc, true);
          } catch (se) {
            stageErr = se;
            rollbackFailed = true;
            rollbackFailedTables.push(table);
            break;
          }
        } else if (prev && prev.fileExisted) {
          if (!prev.rawBytes) {
            rollbackFailed = true;
            rollbackFailedTables.push(table);
            break;
          }
          try {
            stageRollbackBytes(table, file, prev.rawBytes, null, false);
          } catch (se) {
            stageErr = se;
            rollbackFailed = true;
            rollbackFailedTables.push(table);
            break;
          }
        } else {
          rbJournalEntries.push({ table, action: 'unlink', file });
        }
      }

      if (!rollbackFailed && rbJournalEntries.length > 0 && typeof store._writeRestoreJournalSync === 'function') {
        try {
          store._writeRestoreJournalSync(rbJournalEntries, safetySnapshot, 'rolling_back');
          rollbackJournalPublished = true;
        } catch (pubErr) {
          if (pubErr && pubErr.journalPublished) {
            rollbackJournalPublished = true;
          } else {
            rollbackFailed = true;
            stageErr = pubErr;
            for (const t of committedTables) {
              if (!rollbackFailedTables.includes(t)) rollbackFailedTables.push(t);
            }
          }
        }
      }

      if (rollbackFailed && !rollbackJournalPublished) {
        // Staging or pre-rename rollback journal publication failed before any live file was reverted.
        // Leave the forward `state: 'committing'` journal and live committed files untouched so next
        // boot converges cleanly forward (7th Audit §3d).
        cleanupRollbackStaged();
        for (const t of committedTables) {
          const st = stagedByTable.get(t);
          if (st && store.cache) store.cache.set(t, st.doc);
          if (store.dirty) store.dirty.delete(t);
        }
        store._restoreRecoveryPending = true;
        store._restoreRecoveryBlockedAll = true;
        store._protectedRestoreTmps = '*';
        try {
          console.error(`[backup] CRITICAL: restore rollback could not stage [${rollbackFailedTables.join(',')}] (${stageErr && stageErr.message || 'storage error'}); retained forward restore journal for recovery. Safety snapshot: ${safetySnapshot || 'none'}`);
        } catch {}
        throw Object.assign(
          new Error(`${e.message}; rollback also failed to persist [${rollbackFailedTables.join(',')}] (safety snapshot: ${safetySnapshot || 'none'})`),
          { status: 500, rollbackFailed: true, dirtyTables: rollbackFailedTables, journalRetained: true, safetySnapshot }
        );
      }

      // Now `state: 'rolling_back'` is durably on disk: apply every rollback entry live.
      for (const ent of rbJournalEntries) {
        if (ent.action === 'restore') {
          try {
            if (ent.had) {
              store.write(ent.table, ent.doc);
              const rbFlush = store.flush([ent.table]);
              if (rbFlush && rbFlush.ok === false) throw new Error(`rollback flush failed for ${ent.table}`);
              try { fs.unlinkSync(ent.tmp); } catch {}
              if (store.dirty && !prevWasDirty.has(ent.table)) store.dirty.delete(ent.table);
            } else {
              commitRollbackFile(ent);
              if (store.cache) store.cache.delete(ent.table);
              if (store.dirty && !prevWasDirty.has(ent.table)) store.dirty.delete(ent.table);
            }
          } catch {
            rollbackFailed = true;
            if (!rollbackFailedTables.includes(ent.table)) rollbackFailedTables.push(ent.table);
          }
        } else if (ent.action === 'unlink') {
          try {
            if (ent.file && fs.existsSync(ent.file)) fs.unlinkSync(ent.file);
            if (store.cache) store.cache.delete(ent.table);
            if (store.dirty && !prevWasDirty.has(ent.table)) store.dirty.delete(ent.table);
          } catch {
            rollbackFailed = true;
            if (!rollbackFailedTables.includes(ent.table)) rollbackFailedTables.push(ent.table);
          }
        }
      }
      if (!rollbackFailed && store && store.dir) {
        try { fsyncDirSync(store.dir); }
        catch {
          rollbackFailed = true;
          for (const t of committedTables) {
            if (!rollbackFailedTables.includes(t)) rollbackFailedTables.push(t);
          }
        }
      }

      if (rollbackFailed) {
        // The `rolling_back` journal and any unconsumed `.restore-rb-*` files stay on disk so next
        // boot completes rollback deterministically to 100% pre-import data.
        store._restoreRecoveryPending = true;
        store._restoreRecoveryBlockedAll = true;
        store._protectedRestoreTmps = '*';
        try {
          console.error(`[backup] CRITICAL: restore rollback failed to finish [${rollbackFailedTables.join(',')}]; retained rolling_back journal and staged rollback files for boot recovery. Safety snapshot: ${safetySnapshot || 'none'}`);
        } catch {}
        throw Object.assign(
          new Error(`${e.message}; rollback also failed to persist [${rollbackFailedTables.join(',')}] (safety snapshot: ${safetySnapshot || 'none'})`),
          { status: 500, rollbackFailed: true, dirtyTables: rollbackFailedTables, journalRetained: true, safetySnapshot }
        );
      }
    }

    // Rollback succeeded cleanly on disk: clear the restore journal FIRST, and only delete
    // remaining staged files once the journal is confirmed gone (7th Audit #3, 8th Audit #4).
    // If journal removal fails here, the on-disk journal says `state: 'rolling_back'` (when tables
    // were reverted), so next boot verifies pre-import checksums, unlinks the journal, and unblocks!
    let journalCleared = !journalStillOnDisk();
    if (typeof store._clearRestoreJournalSync === 'function') {
      try {
        store._clearRestoreJournalSync({ requireDirFsync: true });
        journalCleared = !journalStillOnDisk();
      } catch {
        journalCleared = !journalStillOnDisk();
      }
    }
    if (journalCleared) {
      cleanupStaged(failedAtIndex);
      cleanupRollbackStaged();
    } else {
      store._restoreRecoveryPending = true;
      store._restoreRecoveryBlockedAll = true;
      store._protectedRestoreTmps = '*';
    }
    throw e;
  }

  // Phase 3: All tables are committed and fsynced on disk. Now clear `.restore-journal.json`.
  // If journal deletion fails (7th Audit #3a), do NOT roll back the committed tables (that would
  // cause checksum mismatch against the stuck journal) and do NOT return ok:true; keep live tables
  // write-blocked so they stay byte-identical to the journal and recover cleanly on next restart.
  if (typeof store._clearRestoreJournalSync === 'function') {
    try {
      store._clearRestoreJournalSync({ requireDirFsync: true });
    } catch (clearErr) {
      if (toRestore.settings) settings.unreadable = false;
      if (toRestore.users) auth.quickConnect.clear();
      try { if (typeof onApplied === 'function') onApplied(toRestore); } catch {}
      throw Object.assign(
        new Error(`Backup files were written, but clearing the restore journal failed (${(clearErr && clearErr.message) || 'storage error'}); writes are paused until restart or storage recovery`),
        { status: 500, code: 'RESTORE_JOURNAL_CLEAR_FAILED', committed: true, journalRetained: true, safetySnapshot }
      );
    }
  }

  if (toRestore.settings) settings.unreadable = false;
  if (toRestore.users) auth.quickConnect.clear();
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
