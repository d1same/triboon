'use strict';
// Auth: scrypt password hashing (stdlib; Argon2id would need a dependency — documented
// deviation), HMAC-signed stateless tokens, single-use expiring invites, profiles, and
// Quick Connect codes (6 digits, 60s TTL, approve-from-phone).
// Stream tokens: players like VLC can't send headers, so /api/stream accepts a signed,
// scoped, expiring token as a query parameter (the Plex pattern).

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// Synchronous short sleep for the boot-time secret retry (only ever runs when secret.json is
// momentarily unreadable right after a Windows install; never on a normal boot).
function sleepMs(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
  catch { const end = Date.now() + ms; while (Date.now() < end) { /* spin fallback */ } }
}

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };
const TOKEN_TTL_MS = 30 * 24 * 3600 * 1000;   // session: 30 days
const STREAM_TTL_MS = 6 * 3600 * 1000;        // stream link: 6 hours (covers any movie + pauses)
const STABLE_STREAM_BUCKET_MS = 60 * 60 * 1000; // cache-stable URLs, still max 6h validity
const INVITE_TTL_MS = 48 * 3600 * 1000;
const QC_TTL_MS = 60 * 1000;
// Longest sign-in name. Account creation refuses longer names and both sign-in routes (web and
// Jellyfin) refuse them before any throttle key is built (audit S2-11), so one constant keeps the
// two from drifting apart.
const SIGN_IN_NAME_MAX = 128;
const TOTP_CHALLENGE_TTL_MS = 5 * 60 * 1000;
const TOTP_PERIOD_SEC = 30;
const TOTP_DIGITS = 6;
const TOTP_ISSUER = 'Triboon';
// Kept copies of a settings.json that could not be opened (audit F1-01). Must never match the
// store's boot temp scrub (/\.json\.tmp\d+$/), or the next boot would delete them.
const SETTINGS_SIDE_COPY_RE = /^settings\.json\.unreadable-.+\.keep$/;
// Plain store table that records which side-copy notice the admin hid (a file name only).
const SETTINGS_NOTICE_TABLE = 'settings-notice';
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function deriveKey(secret, label) {
  return Buffer.from(crypto.hkdfSync(
    'sha256',
    Buffer.from(String(secret || ''), 'utf8'),
    Buffer.from('triboon', 'utf8'),
    Buffer.from(String(label || ''), 'utf8'),
    32
  ));
}

// Per-key attempt throttle for brute-forceable endpoints (login, profile PIN, invites, QC).
// Windowed counter + lockout — small, in-memory, self-cleaning. The map is bounded so a bot
// flooding unique keys can't leak memory (clearing it only ever *loosens* limits briefly).
const RATE_LIMIT_KEYS = 50000;

// Keys longer than this are stored as a fixed prefix + SHA-256 digest, so a caller-chosen key (a
// 1 MB sign-in name) costs a few dozen bytes, not megabytes (audit S2-11).
const RATE_LIMIT_KEY_MAX = 200;
const RATE_LIMIT_SWEEP_MS = 60000;

class RateLimiter {
  constructor(maxKeys = RATE_LIMIT_KEYS, { sweepMs = RATE_LIMIT_SWEEP_MS } = {}) {
    this.hits = new Map(); // key -> { n, resetAt, lockedUntil }
    this.maxKeys = maxKeys;
    this.sweepMs = sweepMs;
    this._sweptAt = Date.now();
  }
  _key(key) {
    const k = String(key);
    return k.length > RATE_LIMIT_KEY_MAX ? `h:${crypto.createHash('sha256').update(k).digest('hex')}` : k;
  }
  // Lazy sweep (no timer: every limiter would hold one and change process exit): at most once
  // per interval, drop entries whose window AND lock are over. Live locks and running counts stay.
  _sweep(now) {
    if (now - this._sweptAt < this.sweepMs) return;
    this._sweptAt = now;
    for (const [k, e] of this.hits) {
      if (e.lockedUntil <= now && now > e.resetAt) this.hits.delete(k);
    }
  }
  check(rawKey, { max = 5, windowMs = 60000, lockMs = 60000 } = {}) {
    const now = Date.now();
    const key = this._key(rawKey);
    this._sweep(now);
    let e = this.hits.get(key);
    if (e && e.lockedUntil > now) return { ok: false, retryMs: e.lockedUntil - now };
    if (!e || now > e.resetAt) {
      this.hits.delete(key);
      if (this.hits.size >= this.maxKeys) this._makeRoom(now);
      e = { n: 0, resetAt: now + windowMs, lockedUntil: 0 };
      this.hits.set(key, e);
    }
    e.n++;
    if (e.n > max) { e.lockedUntil = now + lockMs; return { ok: false, retryMs: lockMs }; }
    return { ok: true };
  }
  // The limiter is shared by every throttle, so a flood of junk keys must never free a real lock.
  // Finished entries go first, then the oldest running counts. A lock stays until it runs out.
  _makeRoom(now) {
    const target = this.maxKeys - Math.max(1, Math.floor(this.maxKeys / 50));
    for (const [key, e] of this.hits) {
      if (this.hits.size <= target) return;
      if (e.lockedUntil <= now && now > e.resetAt) this.hits.delete(key);
    }
    for (const [key, e] of this.hits) {
      if (this.hits.size <= target) return;
      if (e.lockedUntil <= now) this.hits.delete(key);
    }
  }
  // Is this key locked? Unlike check, it counts nothing.
  lockedMs(key) {
    const e = this.hits.get(this._key(key));
    return e && e.lockedUntil > Date.now() ? e.lockedUntil - Date.now() : 0;
  }
  clear(key) { this.hits.delete(this._key(key)); }
}

const MIN_PASSWORD_LENGTH = 4;

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, SCRYPT.keylen, SCRYPT).toString('hex');
  return { salt, hash };
}
// Built-in profile avatars ship as web/avatars/av01.svg..av20.svg; the profile stores only the
// id. 'custom' (an uploaded picture) is set exclusively by the upload route, never accepted
// from a bare profile edit — so a profile can't claim a custom image that was never uploaded.
function newSessionId() { return crypto.randomBytes(6).toString('base64url'); }
function validAvatarId(a) { return /^av(0[1-9]|1\d|20)$/.test(String(a || '')); }
// Every profile gets a face: profiles created before avatars existed (or after a "remove")
// derive a STABLE builtin from their id hash — no migration write, no bare letter tiles, and
// the same face on every device/session. An explicit pick or upload always overrides.
function derivedAvatarId(id) {
  const n = parseInt(String(id || '0').slice(0, 8), 16) || 0;
  return `av${String((n % 20) + 1).padStart(2, '0')}`;
}
function verifyPassword(password, salt, hash) {
  const got = crypto.scryptSync(password, salt, SCRYPT.keylen, SCRYPT);
  const want = Buffer.from(hash, 'hex');
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}
// An unknown name does the same work as a wrong password, so timing does not show which names exist.
let unknownUserHash = null;
function verifyAgainstNobody(password) {
  if (!unknownUserHash) unknownUserHash = hashPassword(crypto.randomBytes(16).toString('hex'));
  verifyPassword(password, unknownUserHash.salt, unknownUserHash.hash);
}

function base32Encode(buf) {
  let bits = 0, value = 0, out = '';
  for (const b of buf) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(input) {
  const clean = String(input || '').toUpperCase().replace(/=+$/g, '').replace(/[^A-Z2-7]/g, '');
  let bits = 0, value = 0;
  const out = [];
  for (const ch of clean) {
    const idx = BASE32.indexOf(ch);
    if (idx < 0) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function totpCode(secret, at = Date.now(), offset = 0) {
  const key = base32Decode(secret);
  const counter = Math.floor(at / 1000 / TOTP_PERIOD_SEC) + offset;
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(Math.max(0, counter)));
  const h = crypto.createHmac('sha1', key).update(msg).digest();
  const o = h[h.length - 1] & 0x0f;
  const n = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % (10 ** TOTP_DIGITS)).padStart(TOTP_DIGITS, '0');
}

function verifyTotpCode(secret, code, at = Date.now()) {
  const got = String(code || '').trim();
  if (!/^\d{6}$/.test(got)) return false;
  for (const offset of [-1, 0, 1]) {
    const want = totpCode(secret, at, offset);
    const a = Buffer.from(got);
    const b = Buffer.from(want);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) return true;
  }
  return false;
}

function normalizeRecoveryCode(code) {
  return String(code || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
}

function generateRecoveryCode() {
  const raw = base32Encode(crypto.randomBytes(6)).slice(0, 10);
  return `${raw.slice(0, 5)}-${raw.slice(5)}`;
}

const MATURITY_LEVEL_NAMES = ['G', 'PG', 'PG-13', 'R', 'No limit'];
function accountMaturityCap(u) {
  if (!u || u.role === 'admin') return 4;
  const raw = u.policy && u.policy.maxMaturityLevel;
  if (raw === undefined || raw === null || raw === '') return 4;
  const n = parseInt(raw, 10);
  return Number.isInteger(n) ? Math.max(0, Math.min(4, n)) : 4;
}

class Auth {
  constructor(store, secret) {
    this.store = store;
    // Server secret: env first; else generated ONCE and persisted. This secret encrypts settings and
    // signs tokens — regenerating it orphans every encrypted setting (the "settings wiped on update"
    // bug). We ONLY generate when secret.json genuinely does not exist. If it EXISTS but can't be read
    // yet (an AV/permission lock right after a Windows reinstall), we RETRY PATIENTLY here — the server
    // can't function without the real secret, and the lock almost always clears within seconds. We must
    // NEVER crash while waiting (that surfaces as Error 1067 "the service won't start"), and never
    // regenerate unless the file is truly unrecoverable — and even then we PRESERVE the old one.
    if (secret) {
      this.secret = secret;
      // An env secret that differs from a secret.json on disk means the encrypted settings were
      // most likely made with the other one (audit F1-01). Compare only; never print either value.
      try {
        if (fs.existsSync(path.join(store.dir, 'secret.json'))) {
          const sec = store.read('secret', {});
          if (sec && sec.value && sec.value !== secret) {
            console.error('[triboon] WARNING: TRIBOON_SECRET differs from the secret in secret.json. Settings saved '
              + 'under the other secret will not open (they read as empty). If settings look blank, restore the '
              + 'previous TRIBOON_SECRET (or remove it to use secret.json) and restart before saving anything.');
          }
        }
      } catch {}
    } else {
      const secFile = path.join(store.dir, 'secret.json');
      const sec = store.read('secret', {});
      if (sec && sec.value) {
        this.secret = sec.value;                       // normal path
      } else if (fs.existsSync(secFile)) {
        // Exists but unreadable RIGHT NOW (an AV scan or the installer's ACL change on the data dir
        // can lock/deny the file for seconds after a Windows reinstall). Retry directly for a generous
        // window — the lock clears and we recover the REAL secret with zero data touched.
        const tries = Math.max(1, parseInt(process.env.TRIBOON_SECRET_READ_RETRIES, 10) || 30);
        const delay = Math.max(20, parseInt(process.env.TRIBOON_SECRET_READ_DELAY_MS, 10) || 1000);
        let value = null, lastErr = null;
        for (let i = 0; i < tries && !value; i++) {
          try { const v = JSON.parse(fs.readFileSync(secFile, 'utf8')); if (v && v.value) value = v.value; }
          catch (e) { lastErr = e; }
          if (!value) sleepMs(delay);
        }
        if (value) {
          this.secret = value;
          try { store.write('secret', { value }); } catch {}   // recovered — prime the cache, no rewrite of content
          console.error('[triboon] secret.json was temporarily unreadable at boot; recovered it on retry — no data touched.');
        } else {
          // Still unreadable after the whole window. CRITICAL: do NOT touch a single file — never
          // rename, regenerate, or overwrite the secret (that IS the data-wipe). Instead run in a SAFE
          // read-only mode: an in-memory ephemeral key just so the process stays up, and FREEZE writes
          // to the critical tables (secret/users/settings) so the transiently-unreadable data on disk
          // can never be clobbered. The next boot (once the file is readable) recovers everything.
          this.secret = crypto.randomBytes(32).toString('hex'); // ephemeral, NEVER written to disk
          this.secretUnavailable = true;
          try { store.freezeCriticalWrites = true; } catch {}
          console.error('[triboon] SAFE MODE: secret.json is present but unreadable after '
            + `${tries} attempts (last error: ${lastErr && (lastErr.code || lastErr.message)}). Running read-only `
            + 'with a temporary key so NOTHING on disk is overwritten — your data is intact. This is almost '
            + 'always a transient AV/permission lock right after an install; simply restart the Triboon service '
            + '(or reboot) and it will load your real secret and data. File: ' + secFile);
        }
      } else {
        // A NEW secret next to existing data: the encrypted settings (and TOTP secrets) were made
        // with a key that is now gone. Say so loudly; the settings side copy (SecureSettings) keeps
        // the old blob before anything overwrites it (audit F1-01).
        const existing = ['users.json', 'settings.json'].filter((n) => { try { return fs.existsSync(path.join(store.dir, n)); } catch { return false; } });
        if (existing.length) {
          try {
            console.error(`[triboon] WARNING: secret.json is missing but ${existing.join(' and ')} already exist. A new secret `
              + 'is being made, so encrypted settings saved under the old secret will NOT open (they read as empty). '
              + 'To recover, stop the server, restore the old secret.json (or TRIBOON_SECRET) and restart before saving anything.');
          } catch {}
        }
        const value = crypto.randomBytes(32).toString('hex');
        store.write('secret', { value }); store.flush(['secret']);
        this.secret = value;                           // fresh install
      }
    }
    this.tokenKey = deriveKey(this.secret, 'auth-token-hmac-v1');
    this.totpKey = deriveKey(this.secret, 'admin-totp-aes-gcm-v1');
    this.quickConnect = new Map(); // code -> { createdAt, deviceName, token? }
    this._migrateMaturitySchema();
    this._warnLongSignInNames();
  }

  // Accounts made before the sign-in name cap may hold a longer name, which can no longer sign in.
  // Nothing is renamed or cut; one warning per such account names its id and length (never the name).
  _warnLongSignInNames() {
    let list;
    try { list = this._users().list || []; } catch { return; }
    for (const u of list) {
      const len = String((u && u.name) ?? '').length;
      if (len > SIGN_IN_NAME_MAX) {
        console.warn(`[triboon] account ${u.id} has a sign-in name of ${len} characters, over the `
          + `${SIGN_IN_NAME_MAX}-character limit, so it cannot sign in by name.`);
      }
    }
  }

  // One-time maturity-tier migration (v1 → v2). v1 tiers: 0 Kids(≤PG) · 1 Teen(≤PG-13) ·
  // 2 Family(≤PG-13) · 3 Adult(all). v2 tiers: 0 G · 1 PG · 2 PG-13 · 3 R · 4 No limit. The remap
  // PRESERVES each profile's certification cap so NO profile ever becomes more permissive:
  // Teen→PG-13, Family→PG-13, Adult→No limit; Kids stays 0 (now "G" — a slight tightening on cert,
  // never a loosening). Legacy profiles with no stored level back-fill from the old `kid` flag
  // first (kid → 0, else old-Adult 3). Idempotent + guarded by a stored schema stamp so it runs once.
  _migrateMaturitySchema() {
    let users;
    try { users = this._users(); } catch { return; }
    if ((users.maturitySchema || 0) >= 2) return;
    // NEVER stamp+save an empty users file over real accounts: if users.json EXISTS on disk but we
    // read an empty list, the read failed transiently (lock/corrupt) — skip and let a later boot with
    // a clean read do the migration. Otherwise this wipes the admin ("create admin again after update").
    if ((!users.list || !users.list.length) && fs.existsSync(path.join(this.store.dir, 'users.json'))) return;
    const REMAP = { 0: 0, 1: 2, 2: 2, 3: 4 };
    for (const u of users.list || []) {
      for (const p of (u.profiles || [])) {
        const old = p.level ?? (p.kid ? 0 : 3);   // old-scheme effective level
        const next = REMAP[old] ?? 4;              // unknown/out-of-range → No limit (matches back-fill)
        p.level = next;
        p.kid = next === 0;
      }
    }
    users.maturitySchema = 2;
    this._saveUsers(users);
  }

  _users() { return this.store.read('users', { list: [] }); }
  _saveUsers(u) { this.store.write('users', u); }

  // Transactional user-table mutation: works on a clone, flushes users.json synchronously, and
  // rolls back RAM + throws 500 if disk persistence fails (prevents Issue 03 zombie accounts/tokens).
  _commitUsers(mutator) {
    if (this.store && this.store.freezeCriticalWrites) {
      throw Object.assign(new Error('Server is in safe mode (secret unavailable); resolve storage before modifying accounts'), { status: 503 });
    }
    if (this.usersUnreadable()) throw Object.assign(new Error('user data could not be read'), { status: 503 });
    const prev = structuredClone(this._users());
    const next = structuredClone(prev);
    const wasDirty = !!(this.store && this.store.dirty && this.store.dirty.has('users'));
    const result = mutator(next);
    this._saveUsers(next);
    if (this.store && typeof this.store.flush === 'function') {
      const fl = this.store.flush(['users']);
      if (fl && fl.ok === false) {
        this.store.cache.set('users', prev);
        if (!wasDirty && this.store.dirty) this.store.dirty.delete('users');
        throw Object.assign(
          new Error(`Could not persist user changes to disk${fl.error ? ': ' + fl.error.message : ''}`),
          { status: 500, flushError: fl.error }
        );
      }
    }
    return result;
  }

  commitUsers(mutator) { return this._commitUsers(mutator); }

  hasUsers() { return this._users().list.length > 0; }
  // A users file that is there but unreadable reads as an empty list. That must never look like a
  // fresh install: setup would make a new admin and overwrite the real accounts.
  usersUnreadable() { this._users(); return this.store.readFailed('users'); }

  createUser({ name, password, role = 'user', policy = {} }) {
    if (this.usersUnreadable()) throw Object.assign(new Error('user data could not be read'), { status: 503 });
    const cleanName = typeof name === 'string' ? name.trim() : '';
    if (!cleanName) throw new Error('name is required');
    if (String(password || '').length < MIN_PASSWORD_LENGTH) throw new Error(`password must be at least ${MIN_PASSWORD_LENGTH} characters`);
    // Every account-creation path comes through here (first-run setup and invite accept). A name
    // the sign-in routes would refuse must never become an account that can never sign in.
    if (cleanName.length > SIGN_IN_NAME_MAX) {
      throw Object.assign(new Error(`name must be at most ${SIGN_IN_NAME_MAX} characters`), { code: 'NAME_TOO_LONG' });
    }
    name = cleanName;
    return this._commitUsers((users) => {
      if (users.list.some((u) => u.name.toLowerCase() === name.toLowerCase())) {
        throw new Error('user already exists');
      }
      const { salt, hash } = hashPassword(password);
      const normPolicy = { maxResolutionRank: 4, allowTranscode: true, ...policy };
      if (role === 'admin') {
        normPolicy.maxMaturityLevel = 4;
      } else if (normPolicy.maxMaturityLevel !== undefined && normPolicy.maxMaturityLevel !== null && normPolicy.maxMaturityLevel !== '') {
        const m = parseInt(normPolicy.maxMaturityLevel, 10);
        normPolicy.maxMaturityLevel = Number.isInteger(m) ? Math.max(0, Math.min(4, m)) : 4;
      } else {
        normPolicy.maxMaturityLevel = 4;
      }
      const initLevel = role === 'admin' ? 4 : normPolicy.maxMaturityLevel;
      const user = {
        id: crypto.randomBytes(6).toString('hex'), name, role, salt, hash,
        sessionEpoch: 0,
        policy: normPolicy,
        profiles: [{ id: crypto.randomBytes(4).toString('hex'), name, level: initLevel, kid: initLevel === 0 }],
        createdAt: new Date().toISOString(),
      };
      users.list.push(user);
      return this.publicUser(user);
    });
  }

  publicUser(u) {
    const cap = accountMaturityCap(u);
    return { id: u.id, name: u.name, role: u.role, policy: u.policy,
      twoFactorEnabled: !!(u.totp && u.totp.enabled),
      profiles: (u.profiles || []).map((p, idx) => this.publicProfile(p, { isAdminUser: u.role === 'admin', isPrimary: idx === 0, maxMaturityLevel: cap })) };
  }

  // Maturity tiers by rating cap: 0 G · 1 PG · 2 PG-13 · 3 R · 4 No limit. The catalog is filtered
  // to the profile's tier (a G/PG profile never sees mature titles). Optional 4-digit PIN = parental lock.
  // `callerLevel` (the HTTP route passes it): a profile ABOVE the caller's own level needs the
  // account password, or a kid on the session could add a level-4 profile and lift the cap
  // (F1-08). Compared on the normalized level so the stored level and the check agree.
  // On an admin account, only the primary owner profile gets Server settings admin access by default;
  // every 2nd+ profile defaults to adminAccess=false unless the owner explicitly grants it (No limit + account password).
  // Non-admin accounts are hard-capped at `policy.maxMaturityLevel` set by the server admin.
  addProfile(uid, { name, level = 4, pin, avatar, callerLevel, callerAllowsLiveTv = true, password, adminAccess, allowLiveTv } = {}) {
    return this._commitUsers((users) => {
      const u = users.list.find((x) => x.id === uid);
      if (!u) throw new Error('unknown user');
      if (!name || !String(name).trim()) throw new Error('profile name required');
      if ((u.profiles || []).length >= 8) throw new Error('profile limit reached');
      const lvl = Math.max(0, Math.min(4, parseInt(level, 10) || 0));
      const cap = accountMaturityCap(u);
      if (u.role !== 'admin' && cap < 4 && (u.profiles || []).length >= 1) {
        throw new Error('only unrestricted accounts can add profiles');
      }
      if (u.role !== 'admin' && lvl > cap) {
        throw new Error(`rating cap is set to ${MATURITY_LEVEL_NAMES[cap]} by the server admin`);
      }
      const isPrimary = (u.profiles || []).length === 0;
      const wantsAdmin = u.role === 'admin' && !isPrimary && adminAccess === true;
      const hasValidPw = password !== undefined && password !== null && password !== '' && verifyPassword(String(password), u.salt, u.hash);
      const effectiveAllowLiveTv = allowLiveTv !== undefined ? !!allowLiveTv : (isPrimary || callerAllowsLiveTv !== false || hasValidPw);
      const wantsLiveUpgrade = !isPrimary && callerAllowsLiveTv === false && effectiveAllowLiveTv === true;
      const needsPw = (Number.isInteger(callerLevel) && lvl > callerLevel) || wantsAdmin || wantsLiveUpgrade;
      if (needsPw) {
        if (password === undefined || password === null || password === '') throw new Error('account password required');
        if (!verifyPassword(String(password), u.salt, u.hash)) throw new Error('account password incorrect');
      }
      const profile = {
        id: crypto.randomBytes(4).toString('hex'), name: String(name).trim().slice(0, 24),
        level: lvl, kid: lvl === 0,
      };
      if (!isPrimary && effectiveAllowLiveTv === false) profile.allowLiveTv = false;
      if (u.role === 'admin') {
        profile.adminAccess = isPrimary ? true : (lvl >= 4 && wantsAdmin);
      }
      if (validAvatarId(avatar)) profile.avatar = String(avatar);
      if (pin && /^\d{4}$/.test(String(pin))) profile.pinHash = hashPassword(String(pin));
      u.profiles = u.profiles || [];
      u.profiles.push(profile);
      return this.publicProfile(profile, { isAdminUser: u.role === 'admin', isPrimary, maxMaturityLevel: cap });
    });
  }

  // Avatar is cosmetic — unlike name/level it needs NO account password (a kid picking a fox
  // face is fine; the trust model only guards maturity/identity changes). 'custom' is set by
  // the upload route after it has stored a sanitized image; null clears back to the initial.
  setProfileAvatar(uid, profileId, avatar) {
    return this._commitUsers((users) => {
      const u = users.list.find((x) => x.id === uid);
      if (!u) throw new Error('unknown user');
      const idx = (u.profiles || []).findIndex((x) => x.id === profileId);
      if (idx < 0) throw new Error('unknown profile');
      const p = u.profiles[idx];
      if (avatar === null || avatar === '') delete p.avatar;
      else if (validAvatarId(avatar) || avatar === 'custom') p.avatar = String(avatar);
      else throw new Error('unknown avatar');
      return this.publicProfile(p, { isAdminUser: u.role === 'admin', isPrimary: idx === 0, maxMaturityLevel: accountMaturityCap(u) });
    });
  }

  publicProfile(p, { isAdminUser = false, isPrimary = false, maxMaturityLevel = 4 } = {}) {
    const rawLevel = p.level ?? (p.kid ? 0 : 4); // back-fill any profile still missing a tier (kid → G, else No limit)
    const level = isAdminUser ? rawLevel : Math.min(rawLevel, maxMaturityLevel);
    const adminAccess = isAdminUser ? (isPrimary ? true : (level >= 4 && p.adminAccess === true)) : false;
    return { id: p.id, name: p.name, level, kid: level === 0, locked: !!p.pinHash,
      adminAccess, isPrimary: !!(isAdminUser && isPrimary),
      allowLiveTv: p.allowLiveTv !== false,
      avatar: p.avatar || derivedAvatarId(p.id) }; // everyone gets a face (stable id-derived default)
  }

  // Set, change, or remove a profile's PIN. The ACCOUNT PASSWORD is required so a kid using
  // the session can't simply lift the parental lock.
  setProfilePin(uid, profileId, accountPassword, pin) {
    return this._commitUsers((users) => {
      const u = users.list.find((x) => x.id === uid);
      if (!u || !verifyPassword(String(accountPassword || ''), u.salt, u.hash)) throw new Error('account password incorrect');
      const idx = (u.profiles || []).findIndex((x) => x.id === profileId);
      if (idx < 0) throw new Error('unknown profile');
      const p = u.profiles[idx];
      if (pin === null || pin === '') delete p.pinHash;
      else if (/^\d{4}$/.test(String(pin))) p.pinHash = hashPassword(String(pin));
      else throw new Error('PIN must be 4 digits');
      return this.publicProfile(p, { isAdminUser: u.role === 'admin', isPrimary: idx === 0, maxMaturityLevel: accountMaturityCap(u) });
    });
  }

  // Signed proof that this session passed a profile's PIN. A new PIN or a new password ends it.
  profileProof(uid, profileId) {
    const u = this.getUser(uid);
    const p = u && (u.profiles || []).find((x) => x.id === profileId);
    if (!p || !p.pinHash) return undefined;
    return this.signToken({ uid, scope: 'profile', pid: p.id, pin: p.pinHash.salt.slice(0, 8), epoch: u.sessionEpoch || 0 }, TOKEN_TTL_MS);
  }

  profileProofValid(user, profile, proof) {
    const c = this.verifyToken(proof, 'profile');
    return !!(c && profile.pinHash && c.uid === user.id && c.pid === profile.id
      && c.pin === profile.pinHash.salt.slice(0, 8) && (c.epoch || 0) === (user.sessionEpoch || 0));
  }

  verifyProfilePin(uid, profileId, pin) {
    const u = this.getUser(uid);
    const p = u && (u.profiles || []).find((x) => x.id === profileId);
    if (!p) throw new Error('unknown profile');
    if (!p.pinHash) return true; // no lock
    return verifyPassword(String(pin || ''), p.pinHash.salt, p.pinHash.hash);
  }

  // Rename / change level / toggle per-profile Server settings admin access — ACCOUNT PASSWORD
  // required so kids or secondary profiles cannot self-promote.
  editProfile(uid, profileId, accountPassword, { name, level, adminAccess, allowLiveTv } = {}) {
    return this._commitUsers((users) => {
      const u = users.list.find((x) => x.id === uid);
      if (!u || !verifyPassword(String(accountPassword || ''), u.salt, u.hash)) throw new Error('account password incorrect');
      const idx = (u.profiles || []).findIndex((x) => x.id === profileId);
      if (idx < 0) throw new Error('unknown profile');
      const p = u.profiles[idx];
      const isPrimary = idx === 0;
      const cap = accountMaturityCap(u);
      if (level !== undefined && [0, 1, 2, 3, 4].includes(+level)) {
        if (u.role !== 'admin' && +level > cap) {
          throw new Error(`rating cap is set to ${MATURITY_LEVEL_NAMES[cap]} by the server admin`);
        }
        if (!(u.role === 'admin' && isPrimary)) {
          p.level = +level;
          p.kid = +level === 0;
        }
      }
      if (name !== undefined && String(name).trim()) p.name = String(name).trim().slice(0, 20);
      if (!isPrimary && allowLiveTv !== undefined) {
        if (allowLiveTv) delete p.allowLiveTv;
        else p.allowLiveTv = false;
      }
      if (u.role === 'admin') {
        const effLevel = p.level ?? (p.kid ? 0 : 4);
        if (isPrimary) { p.level = 4; p.kid = false; p.adminAccess = true; }
        else if (effLevel < 4) p.adminAccess = false;
        else if (adminAccess !== undefined) p.adminAccess = !!adminAccess;
      }
      return this.publicProfile(p, { isAdminUser: u.role === 'admin', isPrimary, maxMaturityLevel: cap });
    });
  }

  deleteProfile(uid, profileId, accountPassword) {
    return this._commitUsers((users) => {
      const u = users.list.find((x) => x.id === uid);
      if (!u || !verifyPassword(String(accountPassword || ''), u.salt, u.hash)) throw new Error('account password incorrect');
      const i = (u.profiles || []).findIndex((x) => x.id === profileId);
      if (i < 0) throw new Error('unknown profile');
      if (u.role === 'admin' && i === 0) throw new Error('the primary owner profile cannot be deleted');
      if (u.role !== 'admin' && accountMaturityCap(u) < 4 && (u.profiles || []).length <= 1) {
        throw new Error('the main profile cannot be deleted while an account rating cap is active');
      }
      u.profiles.splice(i, 1);
      return { ok: true };
    });
  }

  // Admin resets a user's password (forgot-password path — no old password needed; the
  // route gating this is admin-only). Never allowed on admin accounts: an admin's password
  // changes only via their own changePassword (knows-the-current-one proof).
  adminSetPassword(targetUid, newPassword) {
    return this._commitUsers((users) => {
      const u = users.list.find((x) => x.id === targetUid);
      if (!u) throw new Error('user not found');
      if (u.role === 'admin') throw new Error('admin passwords can only be changed by the admin themselves');
      if (String(newPassword || '').length < MIN_PASSWORD_LENGTH) throw new Error('new password too short');
      const { salt, hash } = hashPassword(String(newPassword));
      u.salt = salt; u.hash = hash;
      u.sessionEpoch = (u.sessionEpoch || 0) + 1;
      return true;
    });
  }

  // Admin removes a user. Admin accounts are not deletable (there is exactly one owner).
  deleteUser(targetUid) {
    return this._commitUsers((users) => {
      const i = users.list.findIndex((x) => x.id === targetUid);
      if (i < 0) throw new Error('user not found');
      if (users.list[i].role === 'admin') throw new Error('the admin account cannot be deleted');
      const removed = users.list.splice(i, 1)[0];
      return { ok: true, name: removed.name };
    });
  }

  changePassword(uid, oldPassword, newPassword) {
    return this._commitUsers((users) => {
      const u = users.list.find((x) => x.id === uid);
      if (!u || !verifyPassword(String(oldPassword), u.salt, u.hash)) throw new Error('current password incorrect');
      if (String(newPassword).length < MIN_PASSWORD_LENGTH) throw new Error('new password too short');
      const { salt, hash } = hashPassword(String(newPassword));
      u.salt = salt; u.hash = hash;
      u.sessionEpoch = (u.sessionEpoch || 0) + 1;
      return true;
    });
  }

  revokeAllSessions(uid) {
    return this._commitUsers((users) => {
      const u = users.list.find((x) => x.id === uid);
      if (!u) throw new Error('user not found');
      u.sessionEpoch = (u.sessionEpoch || 0) + 1;
      return { ok: true, sessionEpoch: u.sessionEpoch };
    });
  }

  // `sid` is a random per-login id: it lets the server tell two devices of one account apart
  // (Live TV slots, S1-2). Old tokens without it stay valid.
  sessionForUser(u) {
    return this.signToken({ uid: u.id, role: u.role, scope: 'session', epoch: u.sessionEpoch || 0, sid: newSessionId() }, TOKEN_TTL_MS);
  }

  _encryptTotpSecret(secret) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.totpKey, iv);
    const ct = Buffer.concat([cipher.update(String(secret), 'utf8'), cipher.final()]);
    return { v: 1, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: ct.toString('base64') };
  }

  _decryptTotpSecret(blob) {
    if (!blob || !blob.iv || !blob.tag || !blob.data) throw new Error('2FA secret is missing');
    const decipher = crypto.createDecipheriv('aes-256-gcm', this.totpKey, Buffer.from(blob.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(blob.tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(blob.data, 'base64')), decipher.final()]).toString('utf8');
  }

  _assertAdminWithPassword(u, accountPassword) {
    if (!u || u.role !== 'admin') throw new Error('admin only');
    if (!verifyPassword(String(accountPassword || ''), u.salt, u.hash)) throw new Error('current password incorrect');
  }

  verifyAdminPassword(uid, accountPassword) {
    const u = this._users().list.find((x) => x.id === uid);
    this._assertAdminWithPassword(u, accountPassword);
    return u;
  }

  exportUsersForBackup() {
    const doc = structuredClone(this._users() || { list: [] });
    if (!Array.isArray(doc.list)) doc.list = [];
    for (const u of doc.list) {
      if (u && u.totp && u.totp.secret && typeof u.totp.secret === 'object') {
        try {
          u.totp = { ...u.totp, plainSecret: this._decryptTotpSecret(u.totp.secret) };
          delete u.totp.secret;
          delete u.totp.pending;
          delete u.totp.pendingAt;
        } catch {
          // If unreadable, drop TOTP cleanly rather than exporting an undecryptable server-bound blob.
          delete u.totp;
        }
      } else if (u && u.totp) {
        delete u.totp.pending;
        delete u.totp.pendingAt;
      }
    }
    return doc;
  }

  validateUsersForBackup(doc) {
    if (!doc || typeof doc !== 'object' || Array.isArray(doc) || !Array.isArray(doc.list) || !doc.list.length) {
      throw Object.assign(new Error('Backup contains no valid user accounts'), { status: 400 });
    }
    let adminCount = 0;
    for (const u of doc.list) {
      if (!u || typeof u !== 'object' || Array.isArray(u)
        || typeof u.id !== 'string' || !u.id.trim()
        || typeof u.name !== 'string' || !u.name.trim()
        || typeof u.salt !== 'string' || !u.salt
        || typeof u.hash !== 'string' || !u.hash) {
        throw Object.assign(new Error('Backup contains an invalid user record'), { status: 400 });
      }
      if (u.profiles !== undefined) {
        if (!Array.isArray(u.profiles)) {
          throw Object.assign(new Error('Backup contains an invalid user profiles list'), { status: 400 });
        }
        for (const p of u.profiles) {
          if (!p || typeof p !== 'object' || Array.isArray(p) || typeof p.id !== 'string' || !p.id.trim() || typeof p.name !== 'string') {
            throw Object.assign(new Error('Backup contains an invalid profile record'), { status: 400 });
          }
          if (p.pinHash !== undefined && p.pinHash !== null) {
            if (typeof p.pinHash !== 'object' || Array.isArray(p.pinHash)
              || typeof p.pinHash.salt !== 'string' || !p.pinHash.salt
              || typeof p.pinHash.hash !== 'string' || !p.pinHash.hash) {
              throw Object.assign(new Error('Backup contains an invalid profile PIN record'), { status: 400 });
            }
          }
        }
      }
      if (u.role === 'admin') adminCount++;
    }
    if (!adminCount) {
      throw Object.assign(new Error('Backup users list must include at least one valid admin account'), { status: 400 });
    }
    return true;
  }

  prepareUsersFromBackup(doc) {
    this.validateUsersForBackup(doc);
    const prevEpochs = new Map();
    for (const u of (this._users().list || [])) {
      if (u && u.id) prevEpochs.set(u.id, Number(u.sessionEpoch) || 0);
    }
    const next = structuredClone(doc);
    for (const u of next.list) {
      if (u && u.totp && typeof u.totp.plainSecret === 'string' && u.totp.plainSecret) {
        u.totp = { ...u.totp, secret: this._encryptTotpSecret(u.totp.plainSecret) };
        delete u.totp.plainSecret;
        delete u.totp.pending;
        delete u.totp.pendingAt;
      } else if (u && u.totp) {
        // Cannot verify a foreign server's encrypted blob or an enabled flag lacking a secret; drop instead of locking admin out.
        delete u.totp;
      }
      const prev = (u && u.id && prevEpochs.get(u.id)) || 0;
      u.sessionEpoch = Math.max(Number(u.sessionEpoch) || 0, prev) + 1;
    }
    return next;
  }

  importUsersFromBackup(doc) {
    const next = this.prepareUsersFromBackup(doc);
    this._saveUsers(next);
    const fl = this.store.flush(['users']);
    if (fl && fl.ok === false) {
      throw Object.assign(new Error('Could not persist restored users to disk'), { status: 500, flushError: fl.error });
    }
    this.quickConnect.clear();
    return next.list.length;
  }

  _verifyTotpOrRecovery(u, code) {
    if (!u || !u.totp || !u.totp.enabled) throw new Error('2FA is not enabled');
    const secret = this._decryptTotpSecret(u.totp.secret);
    if (verifyTotpCode(secret, code)) return { ok: true, recoveryUsed: false };
    const normalized = normalizeRecoveryCode(code);
    if (normalized.length >= 8) {
      const recovery = Array.isArray(u.totp.recovery) ? u.totp.recovery : [];
      for (let i = 0; i < recovery.length; i++) {
        const h = recovery[i];
        if (h && verifyPassword(normalized, h.salt, h.hash)) {
          recovery.splice(i, 1);
          u.totp.recovery = recovery;
          return { ok: true, recoveryUsed: true };
        }
      }
    }
    return { ok: false, recoveryUsed: false };
  }

  twoFactorStatus(uid) {
    const u = this.getUser(uid);
    const t = u && u.totp;
    return {
      enabled: !!(t && t.enabled),
      pending: !!(t && t.pending),
      recoveryCodesRemaining: t && Array.isArray(t.recovery) ? t.recovery.length : 0,
    };
  }

  startTotpSetup(uid, accountPassword) {
    return this._commitUsers((users) => {
      const u = users.list.find((x) => x.id === uid);
      this._assertAdminWithPassword(u, accountPassword);
      const secret = base32Encode(crypto.randomBytes(20));
      const label = `${TOTP_ISSUER}:${u.name}`;
      const otpauthUrl = `otpauth://totp/${encodeURIComponent(label)}?secret=${secret}&issuer=${encodeURIComponent(TOTP_ISSUER)}&period=${TOTP_PERIOD_SEC}&digits=${TOTP_DIGITS}`;
      u.totp = {
        ...(u.totp || {}),
        pending: this._encryptTotpSecret(secret),
        pendingAt: new Date().toISOString(),
      };
      return { secret, otpauthUrl, issuer: TOTP_ISSUER, account: u.name, period: TOTP_PERIOD_SEC, digits: TOTP_DIGITS };
    });
  }

  enableTotp(uid, accountPassword, code) {
    return this._commitUsers((users) => {
      const u = users.list.find((x) => x.id === uid);
      this._assertAdminWithPassword(u, accountPassword);
      if (!u.totp || !u.totp.pending) throw new Error('start 2FA setup first');
      const secret = this._decryptTotpSecret(u.totp.pending);
      if (!verifyTotpCode(secret, code)) throw new Error('invalid 2FA code');
      const recoveryCodes = Array.from({ length: 8 }, () => generateRecoveryCode());
      u.totp = {
        enabled: true,
        secret: this._encryptTotpSecret(secret),
        recovery: recoveryCodes.map((c) => hashPassword(normalizeRecoveryCode(c))),
        enabledAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      u.sessionEpoch = (u.sessionEpoch || 0) + 1;
      return { ok: true, user: this.publicUser(u), token: this.sessionForUser(u), recoveryCodes };
    });
  }

  disableTotp(uid, accountPassword, code) {
    return this._commitUsers((users) => {
      const u = users.list.find((x) => x.id === uid);
      this._assertAdminWithPassword(u, accountPassword);
      if (u.totp && u.totp.enabled) {
        const verdict = this._verifyTotpOrRecovery(u, code);
        if (!verdict.ok) throw new Error('invalid 2FA code');
      }
      delete u.totp;
      u.sessionEpoch = (u.sessionEpoch || 0) + 1;
      return { ok: true, user: this.publicUser(u), token: this.sessionForUser(u) };
    });
  }

  regenerateTotpRecovery(uid, accountPassword, code) {
    return this._commitUsers((users) => {
      const u = users.list.find((x) => x.id === uid);
      this._assertAdminWithPassword(u, accountPassword);
      const verdict = this._verifyTotpOrRecovery(u, code);
      if (!verdict.ok) throw new Error('invalid 2FA code');
      const recoveryCodes = Array.from({ length: 8 }, () => generateRecoveryCode());
      u.totp.recovery = recoveryCodes.map((c) => hashPassword(normalizeRecoveryCode(c)));
      u.totp.updatedAt = new Date().toISOString();
      return { ok: true, recoveryCodes, recoveryCodesRemaining: u.totp.recovery.length };
    });
  }

  login(name, password) {
    const u = this._users().list.find((x) => x.name.toLowerCase() === String(name).toLowerCase());
    if (!u) { verifyAgainstNobody(String(password)); throw new Error('invalid credentials'); }
    if (!verifyPassword(String(password), u.salt, u.hash)) throw new Error('invalid credentials');
    if (u.role === 'admin' && u.totp && u.totp.enabled) {
      return {
        twoFactorRequired: true,
        challenge: this.signToken({ uid: u.id, role: u.role, scope: 'totp', epoch: u.sessionEpoch || 0 }, TOTP_CHALLENGE_TTL_MS),
        user: this.publicUser(u),
      };
    }
    return { token: this.sessionForUser(u), user: this.publicUser(u) };
  }

  completeTotpLogin(challenge, code) {
    const claims = this.verifyToken(challenge, 'totp');
    if (!claims) throw new Error('2FA challenge expired');
    const u0 = this._users().list.find((x) => x.id === claims.uid);
    if (!u0 || !this.claimsValidForUser(claims, u0)) throw new Error('2FA challenge expired');
    if (!u0.totp || !u0.totp.enabled) throw new Error('2FA is not enabled');
    const secret = this._decryptTotpSecret(u0.totp.secret);
    if (verifyTotpCode(secret, code)) {
      return { token: this.sessionForUser(u0), user: this.publicUser(u0), recoveryUsed: false };
    }
    let recoveryUsed = false;
    const outUser = this._commitUsers((users) => {
      const u = users.list.find((x) => x.id === claims.uid);
      if (!u || !this.claimsValidForUser(claims, u)) throw new Error('2FA challenge expired');
      const verdict = this._verifyTotpOrRecovery(u, code);
      if (!verdict.ok) throw new Error('invalid 2FA code');
      recoveryUsed = !!verdict.recoveryUsed;
      return u;
    });
    return { token: this.sessionForUser(outUser), user: this.publicUser(outUser), recoveryUsed };
  }

  getUser(uid) {
    const u = this._users().list.find((x) => x.id === uid);
    return u || null;
  }

  // ---- tokens: base64url(payload).hmac ----
  signToken(claims, ttlMs) {
    const payload = Buffer.from(JSON.stringify({ ...claims, exp: Date.now() + ttlMs })).toString('base64url');
    const sig = crypto.createHmac('sha256', this.tokenKey).update(payload).digest('base64url');
    return `${payload}.${sig}`;
  }

  verifyToken(token, scope = 'session') {
    if (!token || typeof token !== 'string') return null;
    const parts = token.split('.');
    if (parts.length !== 2) return null; // anything after a second dot would go unsigned
    const [payload, sig] = parts;
    const sigBuf = Buffer.from(sig || '', 'utf8');
    const signatures = [crypto.createHmac('sha256', this.tokenKey).update(payload).digest('base64url')];
    // Legacy sessions were signed directly with TRIBOON_SECRET. Keep old browser logins
    // alive through expiry, but never accept legacy raw-secret signatures for stream URLs.
    if (scope === 'session') signatures.push(crypto.createHmac('sha256', this.secret).update(payload).digest('base64url'));
    let ok = false;
    for (const want of signatures) {
      const wantBuf = Buffer.from(want, 'utf8');
      if (sigBuf.length === wantBuf.length && crypto.timingSafeEqual(sigBuf, wantBuf)) { ok = true; break; }
    }
    if (!ok) return null;
    let claims;
    try { claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); } catch { return null; }
    // Reject missing/non-numeric exp too: a token with no expiry must never validate.
    if (typeof claims.exp !== 'number' || claims.exp < Date.now()) return null;
    if (scope && claims.scope !== scope) return null;
    return claims;
  }

  claimsValidForUser(claims, user) {
    if (!claims || !user) return false;
    return (claims.epoch || 0) === (user.sessionEpoch || 0);
  }

  // Stream tokens are BOUND to one resource (mount id / local:<lib>:<idx> / iptv:<idx>):
  // a leaked VLC URL streams that one thing, not everything the account can reach.
  // `extra` adds claims (for example a Live TV device id); it can never override the binding.
  streamToken(uid, sub, extra = null) {
    const u = this.getUser(uid);
    const more = extra && typeof extra === 'object' ? extra : {};
    return this.signToken({ ...more, uid, scope: 'stream', sub: sub || null, epoch: u ? (u.sessionEpoch || 0) : 0 }, STREAM_TTL_MS);
  }

  // STABLE stream token: same (uid, sub) -> same token for a one-hour cache bucket, with
  // expiry capped at the normal 6h stream-token lifetime. Library art/thumb/file URLs minted
  // per /items request used to differ on every call, so the browser cache never held covers.
  stableStreamToken(uid, sub) {
    const now = Date.now();
    const exp = Math.min(now + STREAM_TTL_MS,
      Math.floor(now / STABLE_STREAM_BUCKET_MS) * STABLE_STREAM_BUCKET_MS + STREAM_TTL_MS);
    const u = this.getUser(uid);
    const payload = Buffer.from(JSON.stringify({ uid, scope: 'stream', sub: sub || null, exp })).toString('base64url');
    const withEpoch = JSON.stringify({ uid, scope: 'stream', sub: sub || null, epoch: u ? (u.sessionEpoch || 0) : 0, exp });
    const epochPayload = Buffer.from(withEpoch).toString('base64url');
    const sig = crypto.createHmac('sha256', this.tokenKey).update(epochPayload).digest('base64url');
    if (payload === epochPayload) return `${payload}.${sig}`;
    return `${epochPayload}.${sig}`;
  }

  // ---- invites ----
  createInvite(createdBy, { policy = {} } = {}) {
    this.store.read('invites', {});
    if (this.store.readFailed('invites')) {
      throw Object.assign(new Error('invites data temporarily unavailable'), { status: 503 });
    }
    const token = crypto.randomBytes(12).toString('base64url');
    const expiresAt = Date.now() + INVITE_TTL_MS;
    this.store.update('invites', {}, (all) => {
      all[token] = { createdBy, policy, expiresAt, usedBy: null };
      return all;
    });
    if (this.store && typeof this.store.flush === 'function') {
      const fl = this.store.flush(['invites']);
      if (fl && fl.ok === false) {
        this.store.update('invites', {}, (all) => { delete all[token]; return all; });
        if (this.store.dirty) this.store.dirty.delete('invites');
        throw Object.assign(
          new Error(`Could not persist invite to disk${fl.error ? ': ' + fl.error.message : ''}`),
          { status: 500, flushError: fl.error }
        );
      }
    }
    return { token, expiresAt };
  }

  listInvites() {
    const all = this.store.read('invites', {});
    return Object.entries(all).map(([token, v]) => ({ token, ...v }));
  }

  acceptInvite(token, { name, password }) {
    // Claim the invite ATOMICALLY first (store.update runs synchronously — no interleaving),
    // so two concurrent accepts can't both consume one single-use invite. Roll back if the
    // account can't be created (e.g. name taken).
    // Fail closed if invites.json is unreadable: store.update() refuses to run its mutator on
    // unreadable tables, which must NEVER bypass invite validation (NEW-P0-2).
    this.store.read('invites', {});
    if (this.store.readFailed('invites')) {
      throw Object.assign(new Error('invites data temporarily unavailable'), { status: 503 });
    }
    // Own keys only: the invite table is a plain object, and a name like a built-in property would
    // otherwise find something that is not an invite.
    const isInvite = (a) => typeof token === 'string' && Object.hasOwn(a, token);
    let policy;
    let claimed = false;
    this.store.update('invites', {}, (a) => {
      const inv = isInvite(a) ? a[token] : null;
      if (!inv) throw new Error('invalid invite');
      if (inv.usedBy) throw new Error('invite already used');
      if (inv.expiresAt < Date.now()) throw new Error('invite expired');
      inv.usedBy = 'pending'; policy = inv.policy; claimed = true;
      return a;
    });
    if (!claimed) throw Object.assign(new Error('invites data temporarily unavailable'), { status: 503 });
    // Persist the 'pending' claim to disk BEFORE creating the user account (Issue 11):
    // if invites.json cannot be written (e.g. ENOSPC), fail closed without creating an orphan
    // account or allowing single-use invite reuse after restart.
    if (this.store && typeof this.store.flush === 'function') {
      const flClaim = this.store.flush(['invites']);
      if (flClaim && flClaim.ok === false) {
        this.store.update('invites', {}, (a) => { if (isInvite(a)) a[token].usedBy = null; return a; });
        if (this.store.dirty) this.store.dirty.delete('invites');
        throw Object.assign(
          new Error(`Could not persist invite claim to disk${flClaim.error ? ': ' + flClaim.error.message : ''}`),
          { status: 500, flushError: flClaim.error }
        );
      }
    }
    let user;
    try {
      user = this.createUser({ name, password, role: 'user', policy });
    } catch (e) {
      this.store.update('invites', {}, (a) => { if (isInvite(a)) a[token].usedBy = null; return a; });
      if (this.store && typeof this.store.flush === 'function') this.store.flush(['invites']);
      throw e;
    }
    this.store.update('invites', {}, (a) => { if (isInvite(a)) a[token].usedBy = user.id; return a; });
    if (this.store && typeof this.store.flush === 'function') {
      const flDone = this.store.flush(['invites']);
      if (flDone && flDone.ok === false) {
        // Roll back the user account if finalizing the invite fails; 'pending' is already on disk
        // so the invite cannot be reused after restart either. Also revert in-memory usedBy back
        // to 'pending' and clear dirty so a later flush cannot persist a claim referencing the
        // rolled-back user.id (Issue 10).
        let userRolledBack = false;
        try {
          this._commitUsers((users) => {
            users.list = users.list.filter((u) => u && u.id !== user.id);
          });
          userRolledBack = true;
        } catch {}
        if (userRolledBack) {
          const invDoc = this.store.cache && this.store.cache.get('invites');
          if (invDoc && isInvite(invDoc)) invDoc[token].usedBy = 'pending';
          if (this.store.dirty) this.store.dirty.delete('invites');
        }
        throw Object.assign(
          new Error(`Could not finalize invite claim on disk${flDone.error ? ': ' + flDone.error.message : ''}`),
          { status: 500, flushError: flDone.error }
        );
      }
    }
    return this.login(name, password);
  }

  // ---- Quick Connect (TV enters a code, phone approves) ----
  qcCreate(deviceName = 'TV', ttlMs = QC_TTL_MS, opts = {}) {
    if (this.quickConnect.size >= 1000) {
      this.sweepQuickConnect();
      while (this.quickConnect.size >= 1000) {
        const oldest = this.quickConnect.keys().next().value;
        if (oldest === undefined) break;
        this.quickConnect.delete(oldest);
      }
    }
    let code;
    do { code = String(crypto.randomInt(0, 1000000)).padStart(6, '0'); } while (this.quickConnect.has(code));
    const secret = crypto.randomBytes(16).toString('hex');
    const ttl = Math.max(1000, Number(ttlMs) || QC_TTL_MS);
    const source = opts && opts.source ? String(opts.source) : 'triboon';
    const creatorIp = opts && opts.creatorIp ? String(opts.creatorIp) : '';
    this.quickConnect.set(code, { createdAt: Date.now(), deviceName, token: null, secret, ttlMs: ttl, source, creatorIp });
    return { code, secret, ttlMs: ttl };
  }
  _qcTtl(entry) {
    return Math.max(1000, Number(entry && entry.ttlMs) || QC_TTL_MS);
  }
  _qcGet(code) {
    const e = this.quickConnect.get(code);
    if (!e) return null;
    if (Date.now() - e.createdAt > this._qcTtl(e)) { this.quickConnect.delete(code); return null; }
    return e;
  }
  qcFindBySecret(secret) {
    const want = String(secret || '');
    if (!want) return null;
    const wantBuf = Buffer.from(want);
    for (const [code, e] of this.quickConnect) {
      const curBuf = Buffer.from(String(e.secret || ''));
      if (curBuf.length === wantBuf.length && crypto.timingSafeEqual(curBuf, wantBuf)) {
        return this._qcGet(code) ? code : null;
      }
    }
    return null;
  }
  sweepQuickConnect() { // expired codes are otherwise only purged on access
    const now = Date.now();
    for (const [code, e] of this.quickConnect) if (now - e.createdAt > this._qcTtl(e)) this.quickConnect.delete(code);
  }
  qcApprove(code, approverUid) {
    const e = this._qcGet(code);
    if (!e) throw new Error('code expired or unknown');
    const u = this.getUser(approverUid);
    if (!u) throw new Error('unknown user');
    e.token = this.signToken({ uid: u.id, role: u.role, scope: 'session', epoch: u.sessionEpoch || 0, sid: newSessionId() }, TOKEN_TTL_MS);
    return { ok: true, deviceName: e.deviceName };
  }
  qcPoll(code, opts = {}) {
    const e = this._qcGet(code);
    if (!e) return { status: 'expired' };
    if (opts && opts.expectedSource && e.source && e.source !== opts.expectedSource) {
      return { status: 'expired' };
    }
    const providedSecret = opts && opts.secret != null ? String(opts.secret) : '';
    if (providedSecret) {
      const a = Buffer.from(providedSecret);
      const b = Buffer.from(String(e.secret || ''));
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        return { status: 'forbidden' };
      }
    } else if (opts && opts.requireSecretOrSameIp) {
      // Legacy pre-v3.7.23 TV clients omit ?secret=: allow polling only from the exact same client IP
      // that created the code, preventing cross-device/cross-IP token theft while preserving LAN compat.
      if (!e.creatorIp || !opts.clientIp || String(opts.clientIp) !== String(e.creatorIp)) {
        return { status: 'forbidden' };
      }
    }
    if (!e.token) return { status: 'pending' };
    const token = e.token;
    this.quickConnect.delete(code);
    return { status: 'approved', token };
  }
}

// ---- settings encrypted at rest (AES-256-GCM, key derived from the server secret) ----
class SecureSettings {
  constructor(store, secret) {
    this.store = store;
    this.key = deriveKey(secret, 'settings-aes-gcm-v1');
    this.legacyKey = crypto.createHash('sha256').update('triboon-settings:' + secret).digest();
    this.unreadable = false; // live mark: settings.json is there but does not open (see _load)
  }
  _encrypt(obj) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    const ct = Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final()]);
    return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: ct.toString('base64') };
  }
  _decryptRaw(blob) {
    const open = (key) => {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(blob.iv, 'base64'));
      decipher.setAuthTag(Buffer.from(blob.tag, 'base64'));
      return Buffer.concat([decipher.update(Buffer.from(blob.data, 'base64')), decipher.final()]).toString('utf8');
    };
    try { return open(this.key); }
    catch { return open(this.legacyKey); }
  }
  _decrypt(blob) {
    return JSON.parse(this._decryptRaw(blob));
  }
  // Reads the blob and reports whether it opens. A MISSING file is the normal first run (defaults,
  // not unreadable). A file that is there but damaged/locked (the store gives up and returns null
  // without caching it), a blob that is not an encrypted settings object, or one that does not
  // decrypt with this secret (TRIBOON_SECRET changed, secret.json lost) is UNREADABLE (audit F1-01).
  // readFailed() is checked only in the null-blob branch: the store never clears that mark on a
  // write, so checking it first would keep serving defaults after the admin saves again.
  _load() {
    const blob = this.store.read('settings', null);
    if (!blob) {
      this._cachedBlob = null; this._cachedRaw = null; this._cachedReadonly = null;
      if (!this.store.readFailed('settings')) return { value: null, unreadable: false };
      // A 0-byte or whitespace-only file holds nothing to lose: treat it like a missing file (defaults,
      // no flag, no side copy). Any other file that does not open, or a raw read that fails (a lock),
      // stays unreadable.
      return { value: null, unreadable: !this._settingsFileBlank() };
    }
    if (!blob.iv) return { value: null, unreadable: true };
    if (blob === this._cachedBlob && this._cachedRaw != null) {
      return { value: JSON.parse(this._cachedRaw), unreadable: false };
    }
    try {
      const raw = this._decryptRaw(blob);
      const parsed = JSON.parse(raw);
      this._cachedBlob = blob;
      this._cachedRaw = raw;
      this._cachedReadonly = parsed;
      return { value: JSON.parse(raw), unreadable: false };
    } catch {
      this._cachedBlob = null; this._cachedRaw = null; this._cachedReadonly = null;
      return { value: null, unreadable: true };
    }
  }
  // Fast read-only snapshot for hot checks (e.g., debugLogging) — avoids both AES decrypt and JSON.parse.
  peek() {
    const blob = this.store.read('settings', null);
    if (blob && blob === this._cachedBlob && this._cachedReadonly) return this._cachedReadonly;
    return this.get();
  }
  _note(unreadable) {
    this.unreadable = unreadable;
    if (unreadable && !this._unreadableWarned) {
      this._unreadableWarned = true;
      try {
        console.error('[triboon] settings.json is present but cannot be opened with the current secret (TRIBOON_SECRET '
          + 'changed, secret.json lost or replaced, or the file is damaged). Settings read as EMPTY until the old '
          + 'secret is restored and the server restarted. The original file is kept as a side copy before any save.');
      } catch {}
    }
  }
  get() {
    const { value, unreadable } = this._load();
    this._note(unreadable);
    return value || { providers: [], indexers: [], tmdbKey: null };
  }
  _settingsFileBlank() {
    try { return fs.readFileSync(path.join(this.store.dir, 'settings.json'), 'utf8').trim() === ''; }
    catch (e) { return !!(e && e.code === 'ENOENT'); }
  }
  // The admin may hide the notice for the newest side copy. Only the copy's NAME is recorded, in a
  // plain store table (not the encrypted settings); the .keep file itself is never touched. A newer
  // side copy has a new name, so its notice shows again.
  sideCopyNotice() {
    const copy = this.sideCopyName();
    let dismissed = null;
    try { dismissed = (this.store.read(SETTINGS_NOTICE_TABLE, {}) || {}).dismissedSideCopy || null; } catch {}
    return { copy, dismissed: !!copy && dismissed === copy };
  }
  dismissSideCopyNotice(name) {
    this.store.write(SETTINGS_NOTICE_TABLE, { dismissedSideCopy: String(name), at: new Date().toISOString() });
    this.store.flush([SETTINGS_NOTICE_TABLE]);
  }
  // Newest kept copy of an unreadable settings.json, for the admin banner (null when none).
  sideCopyName() {
    try {
      const names = fs.readdirSync(this.store.dir).filter((n) => SETTINGS_SIDE_COPY_RE.test(n)).sort();
      return names.length ? names[names.length - 1] : null;
    } catch { return null; }
  }
  // Before the first write over an unreadable settings.json, keep its RAW bytes once (the store
  // cache never holds an unreadable file). If that copy cannot be made, refuse THIS write: the
  // caller sees an error and the old blob stays recoverable with the old secret.
  _keepUnreadableCopy() {
    if (this.store.freezeCriticalWrites) return; // safe mode: the frozen store touches nothing on disk
    const file = path.join(this.store.dir, 'settings.json');
    let raw;
    try { raw = fs.readFileSync(file); }
    catch (e) {
      if (e && e.code === 'ENOENT') return; // nothing on disk to lose
      try { console.error(`[triboon] settings save refused: could not read the unreadable settings.json to keep a copy (${e.code || e.message}).`); } catch {}
      throw new Error('settings save refused: the existing settings file could not be kept; try again');
    }
    if (!raw.toString('utf8').trim()) return; // blank: nothing to lose (see _load)
    let names = [];
    try { names = fs.readdirSync(this.store.dir).filter((n) => SETTINGS_SIDE_COPY_RE.test(n)); } catch {}
    for (const n of names) {
      try { if (raw.equals(fs.readFileSync(path.join(this.store.dir, n)))) return; } catch {}
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    let name = `settings.json.unreadable-${stamp}.keep`;
    for (let i = 2; names.includes(name) || fs.existsSync(path.join(this.store.dir, name)); i++) name = `settings.json.unreadable-${stamp}-${i}.keep`;
    try { fs.writeFileSync(path.join(this.store.dir, name), raw, { mode: 0o600, flag: 'wx' }); }
    catch (e) {
      try { console.error(`[triboon] settings save refused: could not keep a copy of the unreadable settings.json (${e.code || e.message}).`); } catch {}
      throw new Error('settings save refused: the existing settings file could not be kept; try again');
    }
    try { console.error(`[triboon] kept the unreadable settings.json as ${name} before saving new settings. Restore the old secret and this file to recover the old settings.`); } catch {}
  }
  set(settings) {
    const { unreadable } = this._load();
    this._note(unreadable);
    if (unreadable) this._keepUnreadableCopy();
    const hadPrev = this.store.cache && this.store.cache.has('settings');
    const prevRaw = hadPrev ? this.store.cache.get('settings') : undefined;
    const wasDirty = !!(this.store.dirty && this.store.dirty.has('settings'));
    this.store.write('settings', this._encrypt(settings));
    const fl = this.store.flush(['settings']);
    if (fl && fl.ok === false) {
      if (this.store.cache) {
        if (hadPrev) this.store.cache.set('settings', prevRaw);
        else this.store.cache.delete('settings');
      }
      if (!wasDirty && this.store.dirty) this.store.dirty.delete('settings');
      throw Object.assign(
        new Error(`Could not persist settings to disk${fl.error ? ': ' + fl.error.message : ''}`),
        { status: 500, flushError: fl.error }
      );
    }
    if (!this.store.freezeCriticalWrites) this.unreadable = false;
    return settings;
  }
  update(mutator) { return this.set(mutator(this.get())); }
}

module.exports = { Auth, SecureSettings, RateLimiter, SIGN_IN_NAME_MAX, hashPassword, verifyPassword, deriveKey, totpCode };
