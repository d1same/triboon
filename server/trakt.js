'use strict';
// Trakt sync. Each USER links their own Trakt account with the device-code flow (enter a
// short code at trakt.tv/activate — the TV-friendly way), then the server:
//   - scrobbles playback (/scrobble/stop with progress) as they watch,
//   - pushes watchlist adds/removes,
//   - on Sync now / 6h tick: exports leftover local watched + in-progress, then pulls
//     Trakt history, playback, and watchlist back down.
// The admin provides the app's client id/secret (a free "API app" on trakt.tv) in Settings.
// Tokens are per-user, kept in the encrypted-at-rest store, refreshed automatically.

const http = require('http');
const https = require('https');

const BASE = () => process.env.TRAKT_BASE || 'https://api.trakt.tv';
const traktHttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 8, maxFreeSockets: 4, keepAliveMsecs: 15000 });
const traktHttpAgent = new http.Agent({ keepAlive: true, maxSockets: 8, maxFreeSockets: 4, keepAliveMsecs: 15000 });
traktHttpsAgent.on('free', (s) => { if (s && typeof s.unref === 'function') s.unref(); });
traktHttpAgent.on('free', (s) => { if (s && typeof s.unref === 'function') s.unref(); });
function destroyTraktAgents() {
  try { traktHttpsAgent.destroy(); } catch {}
  try { traktHttpAgent.destroy(); } catch {}
}

// timeout = socket idle; the deadline is a HARD total budget — a trickling response never
// idles, and several callers (link/exchange) run inside user-facing request handlers.
function request(path, { method = 'POST', body, token, clientId, deadlineMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(BASE() + path);
    const lib = url.protocol === 'https:' ? https : http;
    const payload = body ? JSON.stringify(body) : null;
    const req = lib.request(url, {
      method,
      agent: url.protocol === 'https:' ? traktHttpsAgent : traktHttpAgent,
      headers: {
        'content-type': 'application/json',
        'trakt-api-version': '2',
        // Cloudflare fronts api.trakt.tv and 403s UA-less requests with an HTML block page —
        // which surfaced as "Trakt rejected the client id" while the id was perfectly fine.
        'user-agent': 'Triboon/0.5 (+https://github.com/d1same/triboon)',
        ...(clientId ? { 'trakt-api-key': clientId } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(payload ? { 'content-length': Buffer.byteLength(payload) } : {}),
      },
      timeout: 10000,
    }, (res) => {
      const chunks = [];
      let totalBytes = 0;
      const MAX_TRAKT_BYTES = 16 * 1024 * 1024;
      res.on('data', (c) => {
        if (settled) return;
        totalBytes += c.length;
        if (totalBytes > MAX_TRAKT_BYTES) return stop(new Error('trakt response too large'));
        chunks.push(c);
      });
      res.on('end', () => {
        if (settled) return;
        if (!res.complete) return fail(closedEarly());
        settled = true;
        clearTimeout(deadline);
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null'); } catch {}
        resolve({ status: res.statusCode, json });
      });
      res.on('error', (e) => fail(e || closedEarly()));
      res.on('aborted', () => fail(closedEarly()));
      // `close` also fires after a normal `end`; only an incomplete body is a failure.
      res.on('close', () => { if (!res.complete) fail(closedEarly()); });
    });
    // One exit for every failure (G2-19): a reply cut off after its headers used to leave the
    // promise unsettled past its own deadline. The deadline and idle timeout record their
    // reason first so it wins over a generic "closed early".
    let settled = false;
    let failReason = null;
    const closedEarly = () => new Error('trakt connection closed before the response was complete');
    const fail = (cause) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      const e = failReason || cause;
      reject(e && (e.message || e.code) ? e : Object.assign(new Error((e && e.code) || 'trakt socket error'), { cause: e }));
    };
    const stop = (reason) => {
      if (!failReason) failReason = reason;
      req.destroy(failReason);
      fail(failReason);
    };
    const deadline = setTimeout(() => stop(new Error(`trakt deadline after ${deadlineMs}ms`)), deadlineMs);
    req.on('timeout', () => stop(new Error('trakt timeout')));
    req.on('error', (e) => fail(e));
    req.end(payload);
  });
}

class Trakt {
  constructor(store, getSettings, updateSettings = null, onDelivered = null) {
    this.store = store;
    this.getSettings = getSettings;
    this.updateSettings = updateSettings;
    this.onDelivered = typeof onDelivered === 'function' ? onDelivered : null;
    this.tokenMigrationChecked = false;
    this.pendingCodes = new Map(); // uid -> { deviceCode, interval, expiresAt }
    this._lastScrobble = new Map(); // uid -> { key, progress, at }
  }

  _creds() {
    const s = this.getSettings();
    return { id: s.traktClientId || null, secret: s.traktClientSecret || null };
  }
  configured() { return !!this._creds().id; }

  _secureTokens() {
    const s = this.getSettings() || {};
    return s.traktTokens && typeof s.traktTokens === 'object' && !Array.isArray(s.traktTokens)
      ? s.traktTokens
      : {};
  }
  _tokens() {
    let current = this._secureTokens();
    if (this.tokenMigrationChecked || !this.updateSettings) return current;
    this.tokenMigrationChecked = true;
    const legacy = this.store.read('trakt', {});
    const legacyTokens = legacy && typeof legacy === 'object' && !Array.isArray(legacy) ? legacy : {};
    if (!Object.keys(legacyTokens).length) return current;
    const merged = { ...legacyTokens, ...current };
    this.updateSettings((s) => ({
      ...s,
      traktTokens: {
        ...legacyTokens,
        ...(s.traktTokens && typeof s.traktTokens === 'object' && !Array.isArray(s.traktTokens) ? s.traktTokens : {}),
      },
    }));
    this.store.write('trakt', {});
    this.store.flush(['trakt']);
    return merged;
  }
  _outbox() { return this.store.read('traktOutbox', {}); }
  _saveTokens(all) {
    const next = all && typeof all === 'object' && !Array.isArray(all) ? all : {};
    if (this.updateSettings) {
      this.updateSettings((s) => ({ ...s, traktTokens: next }));
    } else {
      this.store.write('trakt', next);
      this.store.flush(['trakt']);
    }
  }
  _saveToken(uid, tok) {
    const all = { ...this._tokens(), [uid]: tok };
    this._saveTokens(all);
  }
  status(uid) {
    const t = this._tokens()[uid];
    // `broken` = the token was definitively rejected (revoked app / rotated refresh token):
    // still "linked" so the UI can say "needs re-linking" instead of showing the fresh-link flow.
    return { configured: this.configured(), linked: !!t, broken: !!(t && t.broken), user: t ? t.username || null : null };
  }
  _linkEpochFor(uid) {
    if (!this._linkEpoch) this._linkEpoch = new Map();
    return this._linkEpoch.get(uid) || 0;
  }
  _bumpLinkEpoch(uid) {
    if (!this._linkEpoch) this._linkEpoch = new Map();
    this._linkEpoch.set(uid, (this._linkEpoch.get(uid) || 0) + 1);
  }
  unlink(uid) {
    const all = { ...this._tokens() };
    if (Object.hasOwn(all, uid)) {
      delete all[uid];
      this._saveTokens(all);
    }
    this._bumpLinkEpoch(uid);
    this.pendingCodes.delete(uid);
    this._lastScrobble.delete(uid);
    if (this._targetQueues) {
      for (const k of [...this._targetQueues.keys()]) {
        if (k.startsWith(`${uid}:`)) this._targetQueues.delete(k);
      }
    }
    this.store.update('traktOutbox', {}, (out) => {
      if (out && Object.hasOwn(out, uid)) delete out[uid];
      return out;
    });
  }

  // Clear in-memory Trakt sequence/link caches after backup restore so restored outbox entries
  // re-seed `_opSeq` cleanly and cannot outrank subsequent local mutations (Issue 12).
  resetRuntimeState() {
    this._opSeq = 0;
    this._opSeqInitialized = false;
    if (this._latestSeqByTarget) this._latestSeqByTarget.clear();
    if (this._targetQueues) this._targetQueues.clear();
    if (this._lastScrobble) this._lastScrobble.clear();
    if (this.pendingCodes) this.pendingCodes.clear();
    if (this._linkEpoch) {
      for (const uid of [...this._linkEpoch.keys()]) this._bumpLinkEpoch(uid);
    }
    for (const uid of Object.keys(this._tokens())) this._bumpLinkEpoch(uid);
  }
  linkedTokens() { return this._tokens(); }
  markSynced(uid, at = Date.now()) {
    const all = { ...this._tokens() };
    if (!all[uid]) return false;
    all[uid] = { ...all[uid], syncedAt: at };
    this._saveTokens(all);
    return true;
  }

  // ---- device-code linking ----
  async linkStart(uid) {
    const { id } = this._creds();
    if (!id) throw new Error('Trakt is not configured by the admin');
    const r = await request('/oauth/device/code', { body: { client_id: id } });
    if (r.status !== 200 || !r.json) {
      // Surface WHY — "doesn't work" without the status was undebuggable for admins.
      const why = r.status === 403 || r.status === 404
        ? 'Trakt rejected the client id — re-check Settings → Catalog → Trakt (use the app\'s Client ID, not its name)'
        : `Trakt answered HTTP ${r.status}${r.json && r.json.error_description ? ` — ${r.json.error_description}` : ''}`;
      throw new Error(why);
    }
    this.pendingCodes.set(uid, {
      deviceCode: r.json.device_code,
      interval: (r.json.interval || 5) * 1000,
      expiresAt: Date.now() + (r.json.expires_in || 600) * 1000,
    });
    return { userCode: r.json.user_code, url: r.json.verification_url || 'https://trakt.tv/activate', intervalMs: (r.json.interval || 5) * 1000 };
  }

  async linkPoll(uid) {
    const pending = this.pendingCodes.get(uid);
    if (!pending) return { state: 'none' };
    if (Date.now() > pending.expiresAt) { this.pendingCodes.delete(uid); return { state: 'expired' }; }
    const startEpoch = this._linkEpochFor(uid);
    const { id, secret } = this._creds();
    const r = await request('/oauth/device/token', { body: { code: pending.deviceCode, client_id: id, client_secret: secret } });
    if (this._linkEpochFor(uid) !== startEpoch) return { state: 'cancelled' };
    if (r.status === 200 && r.json && r.json.access_token) {
      this.pendingCodes.delete(uid);
      const tok = {
        access: r.json.access_token, refresh: r.json.refresh_token,
        expiresAt: Date.now() + (r.json.expires_in || 7776000) * 1000,
      };
      // Friendly display name (best effort).
      try {
        const me = await request('/users/settings', { method: 'GET', token: tok.access, clientId: id });
        if (me.json && me.json.user) tok.username = me.json.user.username;
      } catch {}
      if (this._linkEpochFor(uid) !== startEpoch) return { state: 'cancelled' };
      this._saveToken(uid, tok);
      return { state: 'linked', user: tok.username || null };
    }
    if (r.status === 400) return { state: 'pending' };
    this.pendingCodes.delete(uid);
    return { state: r.status === 409 ? 'already-used' : 'denied' };
  }

  // PIN path: Trakt apps with the urn:…:oob redirect show the user an authorization code
  // after approving in the browser — accept it pasted into Triboon and exchange for tokens.
  async exchangeCode(uid, code) {
    const { id, secret } = this._creds();
    if (!id) throw new Error('Trakt is not configured by the admin');
    const startEpoch = this._linkEpochFor(uid);
    const r = await request('/oauth/token', {
      body: { code: String(code || '').trim(), client_id: id, client_secret: secret,
        redirect_uri: 'urn:ietf:wg:oauth:2.0:oob', grant_type: 'authorization_code' },
    });
    if (this._linkEpochFor(uid) !== startEpoch) return { state: 'cancelled' };
    if (r.status !== 200 || !r.json || !r.json.access_token) {
      throw new Error(`Trakt rejected the code (HTTP ${r.status}) — paste the PIN exactly as shown after authorizing`);
    }
    this.pendingCodes.delete(uid);
    const tok = {
      access: r.json.access_token, refresh: r.json.refresh_token,
      expiresAt: Date.now() + (r.json.expires_in || 7776000) * 1000,
    };
    try {
      const me = await request('/users/settings', { method: 'GET', token: tok.access, clientId: id });
      if (me.json && me.json.user) tok.username = me.json.user.username;
    } catch {}
    if (this._linkEpochFor(uid) !== startEpoch) return { state: 'cancelled' };
    this._saveToken(uid, tok);
    return { state: 'linked', user: tok.username || null };
  }

  async _refresh(uid, t, opts = {}) {
    if (!this._refreshInflight) this._refreshInflight = new Map();
    const existing = this._refreshInflight.get(uid);
    if (existing) return existing;
    const job = (async () => {
      // Re-read the latest token: if the account was unlinked before we entered, do not fall back to a stale copy.
      const latest = this._tokens()[uid];
      if (!latest || latest.broken) return null;
      if (!opts.force && Date.now() < latest.expiresAt - 600000) return latest.access;
      const expectedRefresh = latest.refresh;
      const { id, secret } = this._creds();
      const r = await request('/oauth/token', {
        body: { refresh_token: expectedRefresh, client_id: id, client_secret: secret,
          redirect_uri: 'urn:ietf:wg:oauth:2.0:oob', grant_type: 'refresh_token' },
      });
      // Re-verify the slot was not unlinked, deleted, or relinked to another Trakt account mid-refresh.
      const current = this._tokens()[uid];
      if (!current || current.refresh !== expectedRefresh) return null;
      if (r.status === 200 && r.json && r.json.access_token) {
        const tok = { ...current, access: r.json.access_token, refresh: r.json.refresh_token,
          expiresAt: Date.now() + (r.json.expires_in || 7776000) * 1000 };
        delete tok.broken; delete tok.brokenWhy;
        this._saveToken(uid, tok);
        return tok.access;
      }
      // Only definitive auth-rejection statuses (400 invalid_grant / 401 unauthorized) mark the
      // token broken. Transient 429 rate-limits, 408 timeouts, Cloudflare 403s, and 5xx stay unstamped.
      if (r.status === 400 || r.status === 401) {
        this._saveToken(uid, { ...current, broken: Date.now(), brokenWhy: `token refresh rejected (HTTP ${r.status})` });
      }
      return null;
    })().finally(() => {
      if (this._refreshInflight && this._refreshInflight.get(uid) === job) this._refreshInflight.delete(uid);
    });
    this._refreshInflight.set(uid, job);
    return job;
  }

  async _tokenFor(uid) {
    const t = this._tokens()[uid];
    if (!t) return null;
    if (t.broken) return null; // definitively dead — relinking replaces the token and clears this
    if (Date.now() < t.expiresAt - 600000) return t.access;
    return this._refresh(uid, t);
  }

  async api(uid, path, method = 'GET', body) {
    const token = await this._tokenFor(uid);
    if (!token) return null;
    const r = await request(path, { method, body, token, clientId: this._creds().id });
    // 401 on an UNEXPIRED access token = the user revoked the app on trakt.tv (the cached token
    // stays "valid" locally for up to ~90 days, so the refresh path above never runs). Force one
    // real refresh — which stamps `broken` on a definitive rejection — and retry once.
    if (r && r.status === 401) {
      const t = this._tokens()[uid];
      // If a sibling concurrent request already rotated the access token, reuse it instead of
      // forcing a second OAuth refresh-token rotation against Trakt.
      if (t && !t.broken && t.access && t.access !== token) {
        return request(path, { method, body, token: t.access, clientId: this._creds().id });
      }
      const fresh = t && !t.broken ? await this._refresh(uid, t, { force: true }) : null;
      if (!fresh) return r;
      return request(path, { method, body, token: fresh, clientId: this._creds().id });
    }
    return r;
  }

  // ---- the payload Trakt wants for one of our watch keys ----
  // tmdb:movie:603 → { movie:{ids:{tmdb:603}} }
  // tmdb:tv:1399:s1e2 → { show:{ids:{tmdb:1399}}, episode:{season:1, number:2} }
  static itemFor(key) {
    let m = /^tmdb:movie:(\d+)$/.exec(key || '');
    if (m) return { movie: { ids: { tmdb: +m[1] } } };
    m = /^tmdb:tv:(\d+):s(\d+)e(\d+)$/.exec(key || '');
    if (m) return { show: { ids: { tmdb: +m[1] } }, episode: { season: +m[2], number: +m[3] } };
    m = /^tmdb:tv:(\d+)$/.exec(key || '');
    if (m) return { show: { ids: { tmdb: +m[1] } } };
    return null;
  }

  _opKey(op) { return `${op.kind}:${op.key}`; }

  _requestForOp(op) {
    if (op.kind === 'historySeason') return this._requestForSeasonOp(op);
    const item = Trakt.itemFor(op.key);
    if (!item) return null;
    if (op.kind === 'scrobble') {
      if (item.show && !item.episode) return null; // bare shows aren't scrobblable
      return { path: '/scrobble/stop', body: { ...item, progress: op.progress } };
    }
    if (op.kind === 'watchlist') {
      const body = item.movie ? { movies: [item.movie] } : { shows: [item.show] };
      return { path: op.on ? '/sync/watchlist' : '/sync/watchlist/remove', body };
    }
    if (op.kind === 'history') {
      const body = item.movie ? { movies: [item.movie] }
        : item.episode ? { shows: [{ ...item.show, seasons: [{ number: item.episode.season, episodes: [{ number: item.episode.number }] }] }] }
        : { shows: [item.show] };
      return { path: op.on ? '/sync/history' : '/sync/history/remove', body };
    }
    return null;
  }

  // Season-scoped history op (bulk marks). Carries its own explicit payload — Trakt expands a
  // bare show to EVERY season, so a bare-show op for a one-season action would (on remove) wipe
  // the user's entire history for the show. Keyed per show+season so two queued seasons of the
  // same show never coalesce in the outbox.
  _requestForSeasonOp(op) {
    const eps = (op.episodes || []).map((n) => ({ number: +n })).filter((e) => Number.isFinite(e.number));
    if (!(+op.tmdbId) || !eps.length) return null;
    return {
      path: op.on ? '/sync/history' : '/sync/history/remove',
      body: { shows: [{ ids: { tmdb: +op.tmdbId }, seasons: [{ number: +op.season, episodes: eps }] }] },
    };
  }

  async _sendOp(uid, op) {
    const req = this._requestForOp(op);
    if (!req) return { ok: true, skipped: true };
    const r = await this.api(uid, req.path, 'POST', req.body);
    if (!r) return { ok: false, status: 0, error: 'not linked' };
    return { ok: (r.status >= 200 && r.status < 300) || r.status === 409, status: r.status };
  }

  _ensureOpSeq() {
    if (this._opSeqInitialized) return;
    const outbox = this._outbox();
    // Do not lock in seq=0 if traktOutbox.json was transiently unreadable.
    if (this.store && typeof this.store.readFailed === 'function' && this.store.readFailed('traktOutbox')) return;
    this._opSeqInitialized = true;
    let maxSeq = Number(this._opSeq) || 0;
    if (outbox && typeof outbox === 'object') {
      for (const list of Object.values(outbox)) {
        if (!Array.isArray(list)) continue;
        for (const op of list) {
          const s = Number(op && op.seq) || 0;
          if (s > maxSeq) maxSeq = s;
        }
      }
    }
    this._opSeq = maxSeq;
  }

  _nextOpSeq() {
    this._ensureOpSeq();
    this._opSeq = (Number(this._opSeq) || 0) + 1;
    return this._opSeq;
  }

  // Effective history direction for an op: true (watched), false (unwatched), or null when the op
  // does NOT mutate Trakt watch history (watchlist or <80% playback progress scrobble) (7th Audit #9).
  _historyDirection(op) {
    if (!op) return null;
    if (op.kind === 'history' || op.kind === 'historySeason') return !!op.on;
    if (op.kind === 'scrobble') return Number(op.progress) >= 80 ? true : null;
    return null;
  }

  _opTargets(op) {
    if (!op) return [];
    if (op.kind === 'watchlist') return [`wl:${op.key}`];
    if (op.kind === 'scrobble') return [Number(op.progress) >= 80 ? `hist:${op.key}` : `pb:${op.key}`];
    if (op.kind === 'history') return [`hist:${op.key}`];
    if (op.kind === 'historySeason') {
      const eps = Array.isArray(op.episodes) ? op.episodes : [];
      const out = [];
      for (const n of eps) if (Number.isFinite(+n)) out.push(`hist:tmdb:tv:${+op.tmdbId}:s${+op.season}e${+n}`);
      return out.length ? out : [`hist:${op.key}`];
    }
    return [this._opKey(op)];
  }

  _opsConflict(existing, newer) {
    if (!existing || !newer) return false;
    const existDir = this._historyDirection(existing);
    const newDir = this._historyDirection(newer);
    // Playback-only (<80%) scrobbles never supersede explicit history ops or >=80% finish scrobbles;
    // they only conflict with another playback-only scrobble on the exact same key (7th Audit #9).
    if (newer.kind === 'scrobble' && newDir === null) {
      return existing.kind === 'scrobble' && existDir === null && existing.key === newer.key;
    }
    // A newer explicit history op or >=80% scrobble supersedes an older <80% playback scrobble for
    // the same item (or any child of a bare-show / matching season).
    if (existing.kind === 'scrobble' && existDir === null && newDir !== null) {
      if (newer.kind === 'history' && /^tmdb:tv:\d+$/.test(String(newer.key || ''))
          && String(existing.key || '').startsWith(`${newer.key}:`)) {
        return true;
      }
      if (newer.kind === 'historySeason' && Number.isFinite(+newer.tmdbId)) {
        const m = /^tmdb:tv:(\d+):s(\d+)e(\d+)$/.exec(String(existing.key || ''));
        if (m && +m[1] === +newer.tmdbId && +m[2] === +newer.season
            && Array.isArray(newer.episodes) && newer.episodes.map(Number).includes(+m[3])) {
          return true;
        }
      }
      if ((newer.kind === 'history' || newer.kind === 'scrobble') && existing.key === newer.key) return true;
      return false;
    }
    if (existing.kind !== 'historySeason' && newer.kind !== 'historySeason' && this._opKey(existing) === this._opKey(newer)) return true;
    const eTargets = new Set(this._opTargets(existing));
    for (const t of this._opTargets(newer)) if (eTargets.has(t)) return true;
    // A bare show history op supersedes per-episode/season history/scrobble ops for that show.
    if (newer.kind === 'history' && /^tmdb:tv:\d+$/.test(String(newer.key || ''))
        && (existing.kind === 'history' || existing.kind === 'historySeason' || existing.kind === 'scrobble')
        && (String(existing.key || '').startsWith(`${newer.key}:`)
          || (existing.kind === 'historySeason' && String(newer.key) === `tmdb:tv:${+existing.tmdbId}`))) {
      return true;
    }
    // Direction-aware symmetric rule (6th Audit #16 + 7th Audit #9): a newer child episode/season
    // history op supersedes an older queued bare-show op ONLY when it moves in the OPPOSITE
    // direction (e.g. episode unwatch after whole-show watch). A <80% playback scrobble or a
    // same-direction episode watch must NOT discard the remaining queued whole-show update!
    if (existing.kind === 'history' && /^tmdb:tv:\d+$/.test(String(existing.key || ''))
        && newDir !== null && newDir !== !!existing.on
        && (String(newer.key || '').startsWith(`${existing.key}:`)
          || (newer.kind === 'historySeason' && String(existing.key) === `tmdb:tv:${+newer.tmdbId}`))) {
      return true;
    }
    return false;
  }

  // Prune or trim `existing` when `newer` supersedes some or all of its targets.
  // Returns `existing` unchanged, a trimmed copy (for historySeason), or `null` to drop it.
  _pruneConflictingOp(existing, newer) {
    if (!this._opsConflict(existing, newer)) return existing;
    const existSeq = Number(existing && existing.seq) || 0;
    const newSeq = Number(newer && newer.seq) || 0;
    if (newSeq > 0 && existSeq > newSeq) return existing;
    if (existing.kind === 'historySeason' && Array.isArray(existing.episodes)) {
      // Bare show history op supersedes the whole season op.
      if (newer.kind === 'history' && /^tmdb:tv:\d+$/.test(String(newer.key || ''))
          && String(existing.key || '').startsWith(`${newer.key}:`)) {
        return null;
      }
      const dropEps = new Set();
      if (newer.kind === 'historySeason' && +newer.tmdbId === +existing.tmdbId && +newer.season === +existing.season) {
        for (const n of newer.episodes || []) if (Number.isFinite(+n)) dropEps.add(+n);
      } else if (newer.kind === 'history' || (newer.kind === 'scrobble' && this._historyDirection(newer) !== null)) {
        const m = /^tmdb:tv:(\d+):s(\d+)e(\d+)$/.exec(String(newer.key || ''));
        if (m && +m[1] === +existing.tmdbId && +m[2] === +existing.season) dropEps.add(+m[3]);
      }
      if (dropEps.size) {
        const remaining = existing.episodes.map(Number).filter((n) => Number.isFinite(n) && !dropEps.has(n));
        if (!remaining.length) return null;
        if (remaining.length !== existing.episodes.length) return { ...existing, episodes: remaining };
      }
    }
    return null;
  }

  _recordOpSeq(uid, op) {
    if (!this._latestSeqByTarget) this._latestSeqByTarget = new Map();
    const seq = this._nextOpSeq();
    const stamped = { ...op, seq };
    const dir = this._historyDirection(stamped);
    for (const t of this._opTargets(stamped)) {
      this._latestSeqByTarget.set(`${uid}:${t}`, seq);
      // A newer history mutation also supersedes older queued <80% playback scrobbles for that item.
      if (dir !== null && t.startsWith('hist:')) {
        this._latestSeqByTarget.set(`${uid}:pb:${t.slice(5)}`, seq);
      }
    }
    // Track latest child-level sequence PER DIRECTION per TV show so an opposite-direction child
    // mutation blocks replay of an older bare-show op (6th Audit #16), while a <80% playback
    // progress scrobble or same-direction child watch leaves the queued whole-show op intact (7th Audit #9).
    if (dir !== null) {
      const dirTag = dir ? 'on' : 'off';
      if (stamped.kind === 'historySeason' && Number.isFinite(+stamped.tmdbId)) {
        this._latestSeqByTarget.set(`${uid}:hist-child:${dirTag}:tmdb:tv:${+stamped.tmdbId}`, seq);
      } else if (stamped.kind === 'history' || stamped.kind === 'scrobble') {
        const cm = /^tmdb:tv:(\d+):/.exec(String(stamped.key || ''));
        if (cm) this._latestSeqByTarget.set(`${uid}:hist-child:${dirTag}:tmdb:tv:${cm[1]}`, seq);
      }
    }
    // Prune/trim any older conflicting queued ops immediately so a succeeding newer action cannot be
    // reversed later by an older queued retry (e.g. failed watchlist add replayed after remove), while
    // preserving non-overlapping episodes inside a multi-episode historySeason op.
    const existing = this._outbox()[uid];
    if (Array.isArray(existing) && existing.length) {
      this.store.update('traktOutbox', {}, (all) => {
        const list = Array.isArray(all[uid]) ? all[uid] : [];
        let changed = false;
        const nextList = [];
        for (const x of list) {
          const kept = this._pruneConflictingOp(x, stamped);
          if (kept !== x) changed = true;
          if (kept) nextList.push(kept);
        }
        if (changed) all[uid] = nextList;
        return all;
      });
    }
    return stamped;
  }

  // Returns null if fully superseded, a trimmed op for partially-superseded historySeason, or op unchanged.
  _filterUnsupersededOp(uid, op) {
    if (!op) return null;
    const seq = Number(op.seq) || 0;
    if (!this._latestSeqByTarget) return op;
    const keyStr = String(op.key || '');
    const showMatch = /^tmdb:tv:(\d+):/.exec(keyStr);
    if (showMatch && (op.kind === 'history' || op.kind === 'historySeason' || op.kind === 'scrobble')) {
      const bareLatest = this._latestSeqByTarget.get(`${uid}:hist:tmdb:tv:${showMatch[1]}`) || 0;
      if (bareLatest > seq) return null;
    }
    if (op.kind === 'history') {
      const bareShow = /^tmdb:tv:(\d+)$/.exec(keyStr);
      if (bareShow) {
        const oppDir = op.on ? 'off' : 'on';
        const childLatest = this._latestSeqByTarget.get(`${uid}:hist-child:${oppDir}:tmdb:tv:${bareShow[1]}`) || 0;
        if (childLatest > seq) return null;
      }
    }
    if (op.kind === 'historySeason' && Array.isArray(op.episodes)) {
      const kept = [];
      for (const n of op.episodes) {
        if (!Number.isFinite(+n)) continue;
        const latest = this._latestSeqByTarget.get(`${uid}:hist:tmdb:tv:${+op.tmdbId}:s${+op.season}e${+n}`) || 0;
        if (latest <= seq) kept.push(+n);
      }
      if (!kept.length) return null;
      return kept.length === op.episodes.length ? op : { ...op, episodes: kept };
    }
    for (const t of this._opTargets(op)) {
      const latest = this._latestSeqByTarget.get(`${uid}:${t}`) || 0;
      if (latest > seq) return null;
    }
    return op;
  }

  _opSuperseded(uid, op) {
    return this._filterUnsupersededOp(uid, op) === null;
  }

  _queueOp(uid, op, reason) {
    this._queueOps(uid, [op], reason);
  }

  // Batched, priority-preserving outbox enqueue:
  // - Filters superseded ops before and inside store.update.
  // - Never evicts user-initiated actions or removals (`on === false` or `!op.bulk`) to make room
  //   for lower-priority bulk sync exports (`op.bulk === true && op.on !== false`) at the 500 cap.
  // - Enqueues a whole failed export chunk in ONE store.update instead of N separate writes (Round 10 #6).
  _queueOps(uid, ops, reason) {
    const filtered = (Array.isArray(ops) ? ops : [])
      .map((op) => this._filterUnsupersededOp(uid, op))
      .filter(Boolean);
    if (!filtered.length) return;
    const now = Date.now();
    const MAX_OUTBOX = 500;
    this.store.update('traktOutbox', {}, (all) => {
      let kept = Array.isArray(all[uid]) ? [...all[uid]] : [];
      for (const rawOp of filtered) {
        let candidate = this._filterUnsupersededOp(uid, rawOp);
        if (!candidate) continue;
        const seq = Number(candidate.seq) || 0;
        // First trim/drop candidate against any newer conflicting op already queued.
        for (const x of kept) {
          const xSeq = Number(x && x.seq) || 0;
          if (seq > 0 && xSeq > seq) {
            candidate = this._pruneConflictingOp(candidate, x);
            if (!candidate) break;
          }
        }
        if (!candidate) continue;
        // Then prune/trim older conflicting queued ops against candidate.
        const nextKept = [];
        for (const x of kept) {
          const remaining = this._pruneConflictingOp(x, candidate);
          if (remaining) nextKept.push(remaining);
        }
        nextKept.push({
          ...candidate,
          id: `${now}-${Math.random().toString(36).slice(2)}`,
          queuedAt: now,
          attempts: 0,
          lastError: String(reason || 'failed'),
        });
        kept = nextKept;
      }
      if (kept.length > MAX_OUTBOX) {
        const isBulkExport = (op) => !!(op && op.bulk === true && op.on !== false);
        const priorityOps = [];
        const bulkOps = [];
        for (const op of kept) {
          if (isBulkExport(op)) bulkOps.push(op);
          else priorityOps.push(op);
        }
        const keptPriority = priorityOps.slice(-MAX_OUTBOX);
        const bulkSlots = Math.max(0, MAX_OUTBOX - keptPriority.length);
        const keptBulk = bulkSlots > 0 ? bulkOps.slice(-bulkSlots) : [];
        const survivors = new Set([...keptPriority, ...keptBulk]);
        kept = kept.filter((op) => survivors.has(op));
      }
      all[uid] = kept;
      return all;
    });
  }

  pendingCount(uid) {
    const list = this._outbox()[uid];
    return Array.isArray(list) ? list.length : 0;
  }

  _queueKeyForOp(op) {
    if (!op) return 'misc';
    // Serialize all history/scrobble actions for the same show or movie (episode, season batch,
    // and bare-show) through one entity queue so overlapping season + episode ops can never land
    // out of order on Trakt (Issue 11). Watchlist ops serialize independently per entity.
    if (op.kind === 'historySeason' && +op.tmdbId) return `hist:entity:tmdb:tv:${+op.tmdbId}`;
    const m = /^tmdb:(movie|tv):(\d+)/.exec(String(op.key || ''));
    if (m) {
      if (op.kind === 'watchlist') return `wl:entity:tmdb:${m[1]}:${m[2]}`;
      if (op.kind === 'history' || op.kind === 'scrobble') return `hist:entity:tmdb:${m[1]}:${m[2]}`;
    }
    const targets = this._opTargets(op);
    return targets.length === 1 ? targets[0] : `${op.kind}:${op.key || ''}`;
  }

  _enqueueTargetTask(uid, targetKey, fn) {
    if (!this._targetQueues) this._targetQueues = new Map();
    const k = `${uid}:${targetKey}`;
    const prev = this._targetQueues.get(k) || Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    const wrapped = next.finally(() => {
      if (this._targetQueues && this._targetQueues.get(k) === wrapped) this._targetQueues.delete(k);
    });
    this._targetQueues.set(k, wrapped);
    return wrapped;
  }

  _enqueueMultiTargetTask(uid, targetKeys, fn) {
    const keys = [...new Set((targetKeys || []).filter(Boolean))];
    if (!keys.length) return fn();
    if (keys.length === 1) return this._enqueueTargetTask(uid, keys[0], fn);
    if (!this._targetQueues) this._targetQueues = new Map();
    const fullKeys = keys.map((tk) => `${uid}:${tk}`);
    const prevs = fullKeys.map((k) => (this._targetQueues.get(k) || Promise.resolve()).catch(() => {}));
    const next = Promise.all(prevs).then(fn);
    const wrapped = next.finally(() => {
      for (const k of fullKeys) {
        if (this._targetQueues && this._targetQueues.get(k) === wrapped) this._targetQueues.delete(k);
      }
    });
    for (const k of fullKeys) this._targetQueues.set(k, wrapped);
    return wrapped;
  }

  _fire(uid, op, label) {
    const startEpoch = this._linkEpochFor(uid);
    const stamped = this._recordOpSeq(uid, op);
    const queueKey = this._queueKeyForOp(stamped);
    const isRemoval = stamped && stamped.on === false && (stamped.kind === 'history' || stamped.kind === 'historySeason' || stamped.kind === 'watchlist');
    if (isRemoval) {
      if (!this._inflightRemovals) this._inflightRemovals = new Map();
      let set = this._inflightRemovals.get(uid);
      if (!set) { set = new Set(); this._inflightRemovals.set(uid, set); }
      set.add(stamped);
    }
    this._enqueueTargetTask(uid, queueKey, async () => {
      try {
        if (this._linkEpochFor(uid) !== startEpoch || !this._tokens()[uid]) return;
        const active = this._filterUnsupersededOp(uid, stamped);
        if (!active) return;
        try {
          const r = await this._sendOp(uid, active);
          if (this._linkEpochFor(uid) !== startEpoch || !this._tokens()[uid]) return;
          if (r.ok) {
            const stillActive = this._filterUnsupersededOp(uid, active);
            if (!r.skipped && stillActive && this.onDelivered) { try { this.onDelivered(uid, stillActive); } catch {} }
          } else if (r.error !== 'not linked') {
            this._queueOp(uid, active, r.status || r.error);
          }
        } catch (e) {
          if (this._linkEpochFor(uid) !== startEpoch || !this._tokens()[uid]) return;
          const detail = [e && e.message, e && e.code, e && e.syscall, e && e.address]
            .filter(Boolean).join(' ') || (e && e.stack && String(e.stack).split('\n')[0]) || String(e || 'unknown error');
          this._queueOp(uid, active, detail);
          console.error(`[trakt ${label}]`, detail);
        }
      } finally {
        if (isRemoval && this._inflightRemovals) {
          const set = this._inflightRemovals.get(uid);
          if (set) {
            set.delete(stamped);
            if (!set.size) this._inflightRemovals.delete(uid);
          }
        }
      }
    });
  }

  // Wait for currently in-flight outbound Trakt mutations for `uid` to finish (either delivered
  // or persisted to traktOutbox) before starting a Trakt pull, preventing 1ms pre-pull races.
  async drainPendingOps(uid) {
    if (!this._targetQueues || !this._targetQueues.size) return;
    const prefix = `${uid}:`;
    const snap = [];
    for (const [k, p] of this._targetQueues.entries()) {
      if (k.startsWith(prefix) && p) snap.push(p.catch(() => {}));
    }
    if (snap.length) await Promise.all(snap);
  }

  // Return all keys that have a pending (queued in traktOutbox or currently in-flight) removal
  // for `uid`, so a Trakt pull/sync never resurrects items whose removal has not reached Trakt yet.
  pendingRemovalKeys(uid) {
    const history = new Set();
    const historyShows = new Set();
    const watchlist = new Set();
    const collect = (op) => {
      if (!op || op.on !== false) return;
      if (op.kind === 'watchlist' && op.key) {
        watchlist.add(String(op.key));
      } else if (op.kind === 'history' && op.key) {
        const key = String(op.key);
        history.add(key);
        if (/^tmdb:tv:\d+$/.test(key)) historyShows.add(key);
      } else if (op.kind === 'historySeason' && Number.isFinite(+op.tmdbId) && Number.isFinite(+op.season) && Array.isArray(op.episodes)) {
        const base = `tmdb:tv:${+op.tmdbId}:s${+op.season}e`;
        for (const ep of op.episodes) {
          if (Number.isFinite(+ep)) history.add(`${base}${+ep}`);
        }
      }
    };
    const outbox = this._outbox()[uid];
    if (Array.isArray(outbox)) for (const op of outbox) collect(op);
    const inflight = this._inflightRemovals && this._inflightRemovals.get(uid);
    if (inflight) for (const op of inflight) collect(op);
    return { history, historyShows, watchlist };
  }

  // Build a single-pass O(N) live-watch lookup index for `uid` so revalidating 600+ export candidates
  // against 15,000+ watch rows takes ~1-2 ms instead of 600 full-table scans (~9s stall) (Round 10 #6).
  _buildLiveWatchIndex(uid) {
    if (!this.store || typeof this.store.read !== 'function') return null;
    const all = this.store.read('watch', {});
    const prefix = `${uid}:`;
    const pLen = prefix.length;
    const watchedKeys = new Set();
    const playbackState = new Map();
    for (const fullKey in all) {
      if (!Object.prototype.hasOwnProperty.call(all, fullKey)) continue;
      if (!fullKey.startsWith(prefix)) continue;
      const v = all[fullKey];
      if (!v || v.fromTrakt) continue;
      const sep = fullKey.indexOf(':', pLen);
      if (sep <= pLen) continue;
      const key = fullKey.slice(sep + 1);
      if (v.watched && !v.hidden) watchedKeys.add(key);
      let st = playbackState.get(key);
      if (v.watched || v.hidden) {
        if (!st) playbackState.set(key, { blocked: true, found: false, maxUpd: 0 });
        else st.blocked = true;
        continue;
      }
      const pct = v.duration > 0 ? ((v.position || 0) / v.duration) * 100 : 0;
      if ((v.position || 0) > 30 || pct >= 2) {
        const upd = v.updatedAt || 0;
        if (!st) playbackState.set(key, { blocked: false, found: true, maxUpd: upd });
        else {
          st.found = true;
          if (upd > st.maxUpd) st.maxUpd = upd;
        }
      }
    }
    const writeGen = this.store._writeGen instanceof Map ? (this.store._writeGen.get('watch') || 0) : -1;
    return { watchedKeys, playbackState, writeGen };
  }

  _liveWatchMatchesHistoryExport(uid, key, liveIdx = null) {
    if (!this.store || typeof this.store.read !== 'function') return true;
    if (liveIdx) return liveIdx.watchedKeys.has(key);
    const all = this.store.read('watch', {});
    const prefix = `${uid}:`;
    const pLen = prefix.length;
    for (const fullKey in all) {
      if (!Object.prototype.hasOwnProperty.call(all, fullKey)) continue;
      if (!fullKey.startsWith(prefix)) continue;
      const v = all[fullKey];
      if (!v || v.hidden || v.fromTrakt) continue;
      const sep = fullKey.indexOf(':', pLen);
      if (sep <= pLen || fullKey.slice(sep + 1) !== key) continue;
      if (v.watched) return true;
    }
    return false;
  }

  _liveWatchMatchesPlaybackExport(uid, key, expectedUpdatedAt, liveIdx = null) {
    if (!this.store || typeof this.store.read !== 'function') return true;
    if (liveIdx) {
      const st = liveIdx.playbackState.get(key);
      if (!st || st.blocked || !st.found) return false;
      if (Number.isFinite(+expectedUpdatedAt) && +expectedUpdatedAt > 0 && st.maxUpd !== +expectedUpdatedAt) return false;
      return true;
    }
    const all = this.store.read('watch', {});
    const prefix = `${uid}:`;
    const pLen = prefix.length;
    let maxUpd = 0;
    let found = false;
    for (const fullKey in all) {
      if (!Object.prototype.hasOwnProperty.call(all, fullKey)) continue;
      if (!fullKey.startsWith(prefix)) continue;
      const v = all[fullKey];
      if (!v || v.fromTrakt) continue;
      const sep = fullKey.indexOf(':', pLen);
      if (sep <= pLen || fullKey.slice(sep + 1) !== key) continue;
      if (v.watched || v.hidden) return false;
      const pct = v.duration > 0 ? ((v.position || 0) / v.duration) * 100 : 0;
      if ((v.position || 0) > 30 || pct >= 2) {
        found = true;
        if ((v.updatedAt || 0) > maxUpd) maxUpd = v.updatedAt || 0;
      }
    }
    if (!found) return false;
    if (Number.isFinite(+expectedUpdatedAt) && +expectedUpdatedAt > 0 && maxUpd !== +expectedUpdatedAt) return false;
    return true;
  }

  async flushOutbox(uid, max = 50) {
    if (!this._flushInflight) this._flushInflight = new Map();
    if (this._flushInflight.has(uid)) return this._flushInflight.get(uid);
    const job = this._flushOutboxRun(uid, max).finally(() => {
      if (this._flushInflight && this._flushInflight.get(uid) === job) this._flushInflight.delete(uid);
    });
    this._flushInflight.set(uid, job);
    return job;
  }

  async _flushOutboxRun(uid, max = 50) {
    const startEpoch = this._linkEpochFor(uid);
    const now = Date.now();
    const all = this._outbox();
    const current = Array.isArray(all[uid]) ? all[uid] : [];
    // Dead token: every send would fail 'not linked' — keep the queue intact (a relink drains it)
    // instead of churning attempts/backoff every 6h against a token that can never work.
    const tok = this._tokens()[uid];
    if (!tok || tok.broken) return { sent: 0, failed: 0, pending: current.length, broken: !!(tok && tok.broken) };
    const due = current.filter((op) => !op.nextTryAt || op.nextTryAt <= now).slice(0, max);
    if (!due.length) return { sent: 0, failed: 0, pending: current.length };
    const sent = new Set();
    const dropped = new Set();
    const failed = new Map();
    for (const op of due) {
      if (this._linkEpochFor(uid) !== startEpoch || !this._tokens()[uid]) break;
      const queueKey = this._queueKeyForOp(op);
      await this._enqueueTargetTask(uid, queueKey, async () => {
        if (this._linkEpochFor(uid) !== startEpoch || !this._tokens()[uid]) return;
        // Re-read live outbox before sending: unlink or a newer action during an earlier await may have
        // pruned or trimmed this entry.
        const liveList = Array.isArray(this._outbox()[uid]) ? this._outbox()[uid] : [];
        const liveOp = liveList.find((x) => x && x.id === op.id);
        if (!liveOp) return;
        const activeOp = this._filterUnsupersededOp(uid, liveOp);
        if (!activeOp) { dropped.add(op.id); return; }
        try {
          const r = await this._sendOp(uid, activeOp);
          if (this._linkEpochFor(uid) !== startEpoch || !this._tokens()[uid]) return;
          if (r.ok) {
            sent.add(op.id);
            const stillActive = this._filterUnsupersededOp(uid, activeOp);
            if (!r.skipped && stillActive && this.onDelivered) { try { this.onDelivered(uid, stillActive); } catch {} }
          } else if (r.error !== 'not linked') {
            const attempts = (activeOp.attempts || 0) + 1;
            failed.set(op.id, {
              ...activeOp,
              attempts,
              lastError: String(r.status || r.error || 'failed'),
              nextTryAt: now + Math.min(6 * 3600000, 300000 * (2 ** Math.min(attempts, 5))),
            });
          }
        } catch (e) {
          if (this._linkEpochFor(uid) !== startEpoch || !this._tokens()[uid]) return;
          const attempts = (activeOp.attempts || 0) + 1;
          failed.set(op.id, {
            ...activeOp,
            attempts,
            lastError: e.message,
            nextTryAt: now + Math.min(6 * 3600000, 300000 * (2 ** Math.min(attempts, 5))),
          });
        }
      });
    }
    if (this._linkEpochFor(uid) !== startEpoch) return { sent: sent.size, failed: 0, pending: 0 };
    let pending = 0;
    this.store.update('traktOutbox', {}, (nextAll) => {
      const list = Array.isArray(nextAll[uid]) ? nextAll[uid] : [];
      const nextList = [];
      for (const cur of list) {
        if (sent.has(cur.id) || dropped.has(cur.id)) continue;
        const failUpd = failed.get(cur.id);
        if (!failUpd) { nextList.push(cur); continue; }
        // Preserve any episode trimming applied to `cur` while the failed attempt was in flight.
        const merged = cur.kind === 'historySeason' && Array.isArray(cur.episodes)
          ? { ...failUpd, episodes: cur.episodes }
          : failUpd;
        const alive = this._filterUnsupersededOp(uid, merged);
        if (alive) nextList.push(alive);
      }
      nextAll[uid] = nextList.slice(-500);
      pending = nextAll[uid].length;
      return nextAll;
    });
    return { sent: sent.size, failed: failed.size, pending };
  }

  // Fire-and-forget playback scrobble (errors only logged — never blocks the player).
  scrobble(uid, key, progress, finished, opts = {}) {
    if (!Trakt.itemFor(key)) return;
    let pct = Number.isFinite(+progress) ? +progress : 0;
    if (finished) pct = 100;
    else if (pct < 1) return;
    else pct = Math.min(79, pct); // /scrobble/stop marks watched above 80%.
    const rounded = Math.max(1, Math.min(100, Math.round(pct)));
    const now = Date.now();
    const prev = this._lastScrobble.get(uid);
    // Watch beacons fire every few seconds. Same title + same percent does not need another
    // Trakt POST — that was the empty `[trakt scrobble]` spam on every heartbeat.
    if (!finished && prev && prev.key === key && prev.progress === rounded && now - prev.at < 45000) return;
    this._lastScrobble.set(uid, { key, progress: rounded, at: now });
    const op = { kind: 'scrobble', key, progress: rounded };
    if (opts && Number.isFinite(+opts.rowUpdatedAt) && +opts.rowUpdatedAt > 0) op.rowUpdatedAt = +opts.rowUpdatedAt;
    if (opts && typeof opts.profile === 'string' && opts.profile) op.profile = opts.profile;
    this._fire(uid, op, 'scrobble');
  }

  watchlist(uid, key, on) {
    if (!Trakt.itemFor(key)) return;
    this._fire(uid, { kind: 'watchlist', key, on: !!on }, 'watchlist');
  }

  // Explicit ✓/unwatch from the UI → Trakt history (scrobble only covers real playback).
  // A bare show key marks/unmarks the WHOLE show — matches the bulk mark-series action.
  history(uid, key, on, opts = {}) {
    if (!Trakt.itemFor(key)) return;
    const op = { kind: 'history', key, on: !!on };
    if (opts && Number.isFinite(+opts.rowUpdatedAt) && +opts.rowUpdatedAt > 0) op.rowUpdatedAt = +opts.rowUpdatedAt;
    if (opts && typeof opts.profile === 'string' && opts.profile) op.profile = opts.profile;
    this._fire(uid, op, 'history');
  }

  // Season/episode-group history for bulk marks: deduplicates and chunks into 500-episode
  // Trakt ops so long-running shows (>500 eps) never silently drop episodes (Issue 12).
  // Carries exact episode numbers, never a bare show (see _requestForSeasonOp).
  historyEpisodes(uid, tmdbId, season, episodes, on, opts = null) {
    const effOpts = opts || this._nextOpMeta || {};
    this._nextOpMeta = null;
    const seen = new Set();
    const eps = [];
    for (const raw of Array.isArray(episodes) ? episodes : []) {
      const n = Number(raw);
      if (!Number.isFinite(n) || seen.has(n)) continue;
      seen.add(n);
      eps.push(n);
    }
    if (!(+tmdbId) || !eps.length) return;
    const CHUNK = 500;
    for (let i = 0; i < eps.length; i += CHUNK) {
      const slice = eps.slice(i, i + CHUNK);
      const op = {
        kind: 'historySeason', key: `tmdb:tv:${+tmdbId}:s${+season}`,
        tmdbId: +tmdbId, season: +season, episodes: slice, on: !!on,
      };
      if (effOpts && Number.isFinite(+effOpts.rowUpdatedAt) && +effOpts.rowUpdatedAt > 0) op.rowUpdatedAt = +effOpts.rowUpdatedAt;
      if (effOpts && typeof effOpts.profile === 'string' && effOpts.profile) op.profile = effOpts.profile;
      if (effOpts && effOpts.rowUpdatedAtByKey && typeof effOpts.rowUpdatedAtByKey === 'object') op.rowUpdatedAtByKey = effOpts.rowUpdatedAtByKey;
      this._fire(uid, op, 'history');
    }
  }

  async _getList(uid, path, label) {
    const r = await this.api(uid, path, 'GET');
    if (!r) {
      const e = new Error('Trakt is not linked');
      e.status = 400;
      throw e;
    }
    if (r.status !== 200) {
      const e = new Error(`Trakt ${label} failed (HTTP ${r.status})`);
      e.status = 502;
      throw e;
    }
    return Array.isArray(r.json) ? r.json : [];
  }

  // Batch local watched keys up to Trakt history. Movies + per-episode shows only —
  // never a bare-show payload (that would mark/unmark every season).
  static historyBodyForItems(items) {
    const movies = [];
    const shows = new Map();
    for (const it of items || []) {
      const item = Trakt.itemFor(it && it.key);
      if (!item || (item.show && !item.episode)) continue;
      const watchedAt = Number.isFinite(+it.watchedAt) && +it.watchedAt > 0
        ? new Date(+it.watchedAt).toISOString() : undefined;
      if (item.movie) {
        movies.push(watchedAt ? { ...item.movie, watched_at: watchedAt } : item.movie);
        continue;
      }
      const id = item.show.ids.tmdb;
      if (!shows.has(id)) shows.set(id, { show: item.show, seasons: new Map() });
      const rec = shows.get(id);
      if (!rec.seasons.has(item.episode.season)) rec.seasons.set(item.episode.season, []);
      rec.seasons.get(item.episode.season).push(watchedAt
        ? { number: item.episode.number, watched_at: watchedAt }
        : { number: item.episode.number });
    }
    const showPayload = [...shows.values()].map((s) => ({
      ...s.show,
      seasons: [...s.seasons.entries()].map(([n, eps]) => ({ number: n, episodes: eps })),
    }));
    if (!movies.length && !showPayload.length) return null;
    return {
      ...(movies.length ? { movies } : {}),
      ...(showPayload.length ? { shows: showPayload } : {}),
    };
  }

  async pushHistoryItems(uid, items, chunk = 200) {
    const startEpoch = this._linkEpochFor(uid);
    const list = Array.isArray(items) ? items : [];
    // Assign sequence numbers to ALL snapshot items upfront (BEFORE awaiting chunk 1) so an
    // unwatch occurring while chunk 1 is in flight always has a strictly higher seq than chunk 2+
    // and can never be superseded or reversed by a delayed batch (9th Audit #6).
    const allStamped = list.map((it) => ({
      it,
      op: this._recordOpSeq(uid, {
        kind: 'history',
        key: it.key,
        on: true,
        bulk: true,
        ...(Number.isFinite(+it.watchedAt) && +it.watchedAt > 0 ? { rowUpdatedAt: +it.watchedAt } : {}),
      }),
    }));
    let sent = 0, failed = 0;
    const ok = [];
    for (let i = 0; i < allStamped.length; i += chunk) {
      if (this._linkEpochFor(uid) !== startEpoch || !this._tokens()[uid]) break;
      if (i > 0) await new Promise((r) => setImmediate(r));
      const stamped = allStamped.slice(i, i + chunk);
      const queueKeys = stamped.map(({ op }) => this._queueKeyForOp(op));
      await this._enqueueMultiTargetTask(uid, queueKeys, async () => {
        if (this._linkEpochFor(uid) !== startEpoch || !this._tokens()[uid]) return;
        const needsReval = stamped.some(({ it }) => it && it._revalidate);
        const liveIdx = needsReval ? this._buildLiveWatchIndex(uid) : null;
        const activeEntries = stamped.filter(({ it, op }) => {
          if (!this._filterUnsupersededOp(uid, op)) return false;
          if (it && it._revalidate && !this._liveWatchMatchesHistoryExport(uid, it.key, liveIdx)) return false;
          return true;
        });
        if (!activeEntries.length) return;
        const body = Trakt.historyBodyForItems(activeEntries.map((e) => e.it));
        if (!body) return;
        const r = await this.api(uid, '/sync/history', 'POST', body);
        if (this._linkEpochFor(uid) !== startEpoch || !this._tokens()[uid]) return;
        if (r && ((r.status >= 200 && r.status < 300) || r.status === 409)) {
          sent += activeEntries.length;
          ok.push(...activeEntries.map((e) => e.it.key));
        } else {
          failed += activeEntries.length;
          if (r && r.error === 'not linked') return;
          this._queueOps(uid, activeEntries.map(({ op }) => op), (r && (r.status || r.error)) || 'failed');
        }
      });
    }
    return { sent, failed, keys: ok };
  }

  async pushPlaybackItems(uid, items, max = 40) {
    const startEpoch = this._linkEpochFor(uid);
    const list = (Array.isArray(items) ? items : []).slice(0, max);
    // Assign sequence numbers to ALL playback items upfront (BEFORE awaiting earlier items) and
    // revalidate against live store state right before sending so a newer progress/watch update
    // arriving mid-push is never overwritten by an older snapshot (9th Audit #6).
    const prepared = [];
    for (const it of list) {
      let pct = Number.isFinite(+it.progress) ? +it.progress : 0;
      if (pct < 1) continue;
      pct = Math.min(79, Math.max(1, Math.round(pct)));
      const op = this._recordOpSeq(uid, {
        kind: 'scrobble',
        key: it.key,
        progress: pct,
        bulk: true,
        ...(Number.isFinite(+it.updatedAt) && +it.updatedAt > 0 ? { rowUpdatedAt: +it.updatedAt } : {}),
      });
      prepared.push({ it, op });
    }
    let sent = 0, failed = 0;
    const ok = [];
    let cachedLiveIdx = null;
    for (const { it, op } of prepared) {
      if (this._linkEpochFor(uid) !== startEpoch || !this._tokens()[uid]) break;
      await this._enqueueTargetTask(uid, this._queueKeyForOp(op), async () => {
        if (this._linkEpochFor(uid) !== startEpoch || !this._tokens()[uid]) return;
        const activeOp = this._filterUnsupersededOp(uid, op);
        if (!activeOp) return;
        if (it && it._revalidate) {
          const curGen = this.store && this.store._writeGen instanceof Map ? (this.store._writeGen.get('watch') || 0) : -2;
          if (!cachedLiveIdx || curGen < 0 || cachedLiveIdx.writeGen !== curGen) {
            cachedLiveIdx = this._buildLiveWatchIndex(uid);
          }
          if (!this._liveWatchMatchesPlaybackExport(uid, it.key, it.updatedAt, cachedLiveIdx)) return;
        }
        const r = await this._sendOp(uid, activeOp);
        if (this._linkEpochFor(uid) !== startEpoch || !this._tokens()[uid]) return;
        if (r.ok) { sent++; ok.push(it.key); }
        else {
          failed++;
          if (r.error !== 'not linked') this._queueOp(uid, activeOp, r.status || r.error);
        }
      });
    }
    return { sent, failed, keys: ok };
  }

  // Everything the user has WATCHED on Trakt → our watch keys. Movies + per-episode shows.
  async pullWatched(uid) {
    const keys = [];
    const [mv, sh] = await Promise.all([
      this._getList(uid, '/sync/watched/movies', 'watched movies'),
      this._getList(uid, '/sync/watched/shows', 'watched shows'),
    ]);
    for (const e of mv) {
      const id = e.movie && e.movie.ids && e.movie.ids.tmdb;
      if (id) keys.push({ key: `tmdb:movie:${id}`, title: e.movie.title || '', year: e.movie.year || null, type: 'movie', tmdbId: id });
    }
    for (const e of sh) {
      const id = e.show && e.show.ids && e.show.ids.tmdb;
      if (!id) continue;
      for (const s of e.seasons || []) {
        for (const ep of s.episodes || []) {
          keys.push({ key: `tmdb:tv:${id}:s${s.number}e${ep.number}`, title: e.show.title || '', year: e.show.year || null, type: 'episode', tmdbId: id });
        }
      }
    }
    return keys.slice(0, 20000); // a heavy account stays bounded
  }

  // In-progress playback (Trakt stores a PERCENT, not seconds) → continue-watching imports.
  async pullPlayback(uid) {
    const rows = await this._getList(uid, '/sync/playback', 'in-progress playback');
    const out = [];
    for (const e of rows.slice(0, 100)) {
      const pct = +e.progress || 0;
      if (pct < 2 || pct > 96) continue; // ends are noise — finished or barely started
      if (e.movie && e.movie.ids && e.movie.ids.tmdb) {
        out.push({ key: `tmdb:movie:${e.movie.ids.tmdb}`, pct, title: e.movie.title || '', year: e.movie.year || null, type: 'movie', tmdbId: e.movie.ids.tmdb, pausedAt: Date.parse(e.paused_at || '') || Date.now() });
      } else if (e.episode && e.show && e.show.ids && e.show.ids.tmdb) {
        out.push({ key: `tmdb:tv:${e.show.ids.tmdb}:s${e.episode.season}e${e.episode.number}`, pct,
          title: `${e.show.title || ''} — S${String(e.episode.season).padStart(2, '0')}E${String(e.episode.number).padStart(2, '0')}`,
          year: e.show.year || null, type: 'episode', tmdbId: e.show.ids.tmdb, pausedAt: Date.parse(e.paused_at || '') || Date.now() });
      }
    }
    return out;
  }

  // Pull the user's Trakt watchlist → [{key, title, type, year}] for merging into ours.
  async pullWatchlist(uid) {
    const rows = await this._getList(uid, '/sync/watchlist', 'watchlist');
    const out = [];
    for (const e of rows.slice(0, 500)) {
      const media = e.movie || e.show;
      const type = e.movie ? 'movie' : 'tv';
      if (!media || !media.ids || !media.ids.tmdb) continue;
      out.push({ key: `tmdb:${type}:${media.ids.tmdb}`, title: media.title || '', type, year: media.year || null, tmdbId: media.ids.tmdb });
    }
    return out;
  }
  destroyAgents() { destroyTraktAgents(); }
}

module.exports = { Trakt, _request: request, destroyTraktAgents };
