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
  constructor(store, getSettings, updateSettings = null) {
    this.store = store;
    this.getSettings = getSettings;
    this.updateSettings = updateSettings;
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
  unlink(uid) {
    const all = { ...this._tokens() };
    delete all[uid];
    this._saveTokens(all);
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
    const { id, secret } = this._creds();
    const r = await request('/oauth/device/token', { body: { code: pending.deviceCode, client_id: id, client_secret: secret } });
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
    const r = await request('/oauth/token', {
      body: { code: String(code || '').trim(), client_id: id, client_secret: secret,
        redirect_uri: 'urn:ietf:wg:oauth:2.0:oob', grant_type: 'authorization_code' },
    });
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
    this._saveToken(uid, tok);
    return { state: 'linked', user: tok.username || null };
  }

  async _refresh(uid, t, opts = {}) {
    if (!this._refreshInflight) this._refreshInflight = new Map();
    const existing = this._refreshInflight.get(uid);
    if (existing) return existing;
    const job = (async () => {
      // Re-read the latest token in case another refresh just completed before we entered.
      const latest = this._tokens()[uid] || t;
      if (!latest || latest.broken) return null;
      if (!opts.force && Date.now() < latest.expiresAt - 600000) return latest.access;
      const { id, secret } = this._creds();
      const r = await request('/oauth/token', {
        body: { refresh_token: latest.refresh, client_id: id, client_secret: secret,
          redirect_uri: 'urn:ietf:wg:oauth:2.0:oob', grant_type: 'refresh_token' },
      });
      if (r.status === 200 && r.json && r.json.access_token) {
        const tok = { ...latest, access: r.json.access_token, refresh: r.json.refresh_token,
          expiresAt: Date.now() + (r.json.expires_in || 7776000) * 1000 };
        delete tok.broken; delete tok.brokenWhy;
        this._saveToken(uid, tok);
        return tok.access;
      }
      // Only definitive auth-rejection statuses (400 invalid_grant / 401 unauthorized) mark the
      // token broken. Transient 429 rate-limits, 408 timeouts, Cloudflare 403s, and 5xx stay unstamped.
      if (r.status === 400 || r.status === 401) {
        this._saveToken(uid, { ...latest, broken: Date.now(), brokenWhy: `token refresh rejected (HTTP ${r.status})` });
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

  _queueOp(uid, op, reason) {
    const now = Date.now();
    this.store.update('traktOutbox', {}, (all) => {
      const list = Array.isArray(all[uid]) ? all[uid] : [];
      const key = this._opKey(op);
      const kept = list.filter((x) => this._opKey(x) !== key);
      kept.push({
        ...op,
        id: `${now}-${Math.random().toString(36).slice(2)}`,
        queuedAt: now,
        attempts: 0,
        lastError: String(reason || 'failed'),
      });
      all[uid] = kept.slice(-500);
      return all;
    });
  }

  _fire(uid, op, label) {
    this._sendOp(uid, op)
      .then((r) => { if (!r.ok) this._queueOp(uid, op, r.status || r.error); })
      .catch((e) => {
        const detail = [e && e.message, e && e.code, e && e.syscall, e && e.address]
          .filter(Boolean).join(' ') || (e && e.stack && String(e.stack).split('\n')[0]) || String(e || 'unknown error');
        this._queueOp(uid, op, detail);
        console.error(`[trakt ${label}]`, detail);
      });
  }

  async flushOutbox(uid, max = 50) {
    const now = Date.now();
    const all = this._outbox();
    const current = Array.isArray(all[uid]) ? all[uid] : [];
    // Dead token: every send would fail 'not linked' — keep the queue intact (a relink drains it)
    // instead of churning attempts/backoff every 6h against a token that can never work.
    const tok = this._tokens()[uid];
    if (tok && tok.broken) return { sent: 0, failed: 0, pending: current.length, broken: true };
    const due = current.filter((op) => !op.nextTryAt || op.nextTryAt <= now).slice(0, max);
    if (!due.length) return { sent: 0, failed: 0, pending: current.length };
    const sent = new Set();
    const failed = new Map();
    for (const op of due) {
      try {
        const r = await this._sendOp(uid, op);
        if (r.ok) sent.add(op.id);
        else {
          const attempts = (op.attempts || 0) + 1;
          failed.set(op.id, {
            ...op,
            attempts,
            lastError: String(r.status || r.error || 'failed'),
            nextTryAt: now + Math.min(6 * 3600000, 300000 * (2 ** Math.min(attempts, 5))),
          });
        }
      } catch (e) {
        const attempts = (op.attempts || 0) + 1;
        failed.set(op.id, {
          ...op,
          attempts,
          lastError: e.message,
          nextTryAt: now + Math.min(6 * 3600000, 300000 * (2 ** Math.min(attempts, 5))),
        });
      }
    }
    let pending = 0;
    this.store.update('traktOutbox', {}, (nextAll) => {
      const list = Array.isArray(nextAll[uid]) ? nextAll[uid] : [];
      nextAll[uid] = list.map((op) => failed.get(op.id) || op).filter((op) => !sent.has(op.id)).slice(-500);
      pending = nextAll[uid].length;
      return nextAll;
    });
    return { sent: sent.size, failed: failed.size, pending };
  }

  // Fire-and-forget playback scrobble (errors only logged — never blocks the player).
  scrobble(uid, key, progress, finished) {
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
    this._fire(uid, { kind: 'scrobble', key, progress: rounded }, 'scrobble');
  }

  watchlist(uid, key, on) {
    if (!Trakt.itemFor(key)) return;
    this._fire(uid, { kind: 'watchlist', key, on: !!on }, 'watchlist');
  }

  // Explicit ✓/unwatch from the UI → Trakt history (scrobble only covers real playback).
  // A bare show key marks/unmarks the WHOLE show — matches the bulk mark-series action.
  history(uid, key, on) {
    if (!Trakt.itemFor(key)) return;
    this._fire(uid, { kind: 'history', key, on: !!on }, 'history');
  }

  // Season/episode-group history for bulk marks: fires ONE op per show+season carrying the exact
  // episode numbers, never a bare show (see _requestForSeasonOp for why that matters on remove).
  historyEpisodes(uid, tmdbId, season, episodes, on) {
    const eps = (Array.isArray(episodes) ? episodes : []).map(Number).filter(Number.isFinite).slice(0, 500);
    if (!(+tmdbId) || !eps.length) return;
    this._fire(uid, {
      kind: 'historySeason', key: `tmdb:tv:${+tmdbId}:s${+season}`,
      tmdbId: +tmdbId, season: +season, episodes: eps, on: !!on,
    }, 'history');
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
    const list = Array.isArray(items) ? items : [];
    let sent = 0, failed = 0;
    const ok = [];
    for (let i = 0; i < list.length; i += chunk) {
      const slice = list.slice(i, i + chunk);
      const body = Trakt.historyBodyForItems(slice);
      if (!body) continue;
      const r = await this.api(uid, '/sync/history', 'POST', body);
      if (r && ((r.status >= 200 && r.status < 300) || r.status === 409)) {
        sent += slice.length;
        ok.push(...slice.map((it) => it.key));
      } else {
        failed += slice.length;
        for (const it of slice) this._queueOp(uid, { kind: 'history', key: it.key, on: true }, (r && (r.status || r.error)) || 'failed');
      }
    }
    return { sent, failed, keys: ok };
  }

  async pushPlaybackItems(uid, items, max = 40) {
    const list = (Array.isArray(items) ? items : []).slice(0, max);
    let sent = 0, failed = 0;
    const ok = [];
    for (const it of list) {
      let pct = Number.isFinite(+it.progress) ? +it.progress : 0;
      if (pct < 1) continue;
      pct = Math.min(79, Math.max(1, Math.round(pct)));
      const r = await this._sendOp(uid, { kind: 'scrobble', key: it.key, progress: pct });
      if (r.ok) { sent++; ok.push(it.key); }
      else { failed++; this._queueOp(uid, { kind: 'scrobble', key: it.key, progress: pct }, r.status || r.error); }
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
