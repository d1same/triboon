'use strict';
// Minimal NNTP client + connection pool. TLS or plain. Commands used: AUTHINFO, GROUP, STAT, BODY.

const net = require('net');
const tls = require('tls');
const debug = require('./debug');
const story = require('./playback-log');

// Stall protection — without these, ONE silently-dropped TCP connection (NAT/provider idle
// kill) makes a BODY wait forever, the mount's Promise.all never settles, and /api/play
// hangs the player on "Checking health & buffering…" indefinitely.
const CONNECT_TIMEOUT_MS = 8000;   // TCP+TLS+greeting+AUTH must complete within this
const COMMAND_TIMEOUT_MS = 8000;   // healthy responses are ~60-250ms (bench/RESULTS.md)
const MISS_CACHE_TTL_MS = 5 * 60 * 1000; // remember a definitive 430/451 per provider; timeouts never land here
const MISS_CACHE_MAX = 4000;
const IDLE_RECYCLE_MS = 30000;     // idle sockets are presumed NAT-dropped — reconnect (~150ms)
const AUTH_LOST_FRESH_MS = 15000;  // a 480 this soon after a successful AUTH is the account, not the socket
const AUTH_BROKEN_WINDOW_MS = 60000;
const AUTH_BROKEN_TRIPS = 2;
// Hedged multi-provider failover (see docs-streaming-performance.md): if an active-player BODY
// hasn't answered within this window (queued behind other work, or a provider went slow AFTER the
// load-sort), speculatively start the NEXT provider too and take the first success — so one slow
// provider costs ~HEDGE_MS, not the full COMMAND_TIMEOUT_MS. Only active-player priorities hedge,
// so background/health/read-ahead never double-fetch.
const HEDGE_MS_DEFAULT = 3000;
const HEDGE_PRIORITIES = new Set(['startup', 'seek', 'playback']);
// InfiniDysk model (github.com/infinidysk/infinidysk #913 / #916): a 502 means
// "this account is full", not "make Play wait". Learn the real cap, shrink the
// gate with ~10% teardown headroom, keep every live socket working, and spill
// the next article to another provider immediately. Never snap back to the
// typed plan — that AUTH burst is what bans the account.
const CAP_HIT_COOLDOWN_MS = 120000;
const CONNECT_BURST = 4;
// Picture work (startup/seek/playback) must never sit in a queue next to an idle line. Nothing
// wakes the dispatcher when lines are open, idle, and work is waiting, so a watchdog re-checks.
const STUCK_CHECK_MS = 500;
// Kill switch for cross-account work stealing and idle-line routing (3.3.16). TRIBOON_NNTP_STEAL=0 in
// the container env restores 3.3.15 dispatch without a new image.
function stealingEnabled() { return process.env.TRIBOON_NNTP_STEAL !== '0'; }
const STUCK_PICTURE_MS = 1000;
const STUCK_LOG_EVERY_MS = 10000;
// An idle line may run another viewer's read-ahead/health once that work has waited this long
// (see _lendIdle). TRIBOON_NNTP_LEND=0 restores strict per-viewer lines.
const LEND_IDLE_MS = 500;
function lendingEnabled() { return process.env.TRIBOON_NNTP_LEND !== '0'; }
// While someone is watching, this many lines stay theirs. Other people's
// read-ahead cannot sit on them. Auto-expand may add more lines above this.
const VIEWER_LINE_RESERVE = 4;
// Of a watcher's reserved lines, this many always stay idle for their next picture piece.
const READ_AHEAD_PICTURE_SPARE = 2;

function learnedConnectionLimit(e) {
  const m = /connection limit\s*\((\d+)\)/i.exec(String((e && e.message) || e || ''));
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function shrinkSizeFromLive(live, learned) {
  const cap = learned != null ? learned : live;
  if (!(cap > 0)) return 0;
  const headroom = Math.max(1, Math.floor(cap / 10));
  return Math.max(1, cap - headroom);
}

const MAX_NNTP_BODY_BYTES = 64 * 1024 * 1024; // one yEnc article should never be remotely this large

function abortError() {
  const e = new Error('NNTP command aborted');
  e.code = 'ABORT_ERR';
  return e;
}

function isAbortError(e) {
  return e && (e.code === 'ABORT_ERR' || e.name === 'AbortError');
}

function isTooManyConnections(e) {
  return /too many connection|\b502\b/i.test(String((e && e.message) || e));
}

function providerHeadroom(p) {
  const cap = Math.max(0, Number(p && p.size) || 0);
  const used = ((p && p.busy && p.busy.size) || 0) + (Number(p && p.connecting) || 0) + ((p && p.queue && p.queue.length) || 0);
  return cap - used;
}

function providerPickScore(p, needSlots = 0) {
  if (!p || (typeof p.down === 'function' && p.down())) return Infinity;
  if (typeof p.authBroken === 'function' && p.authBroken()) return Infinity;
  const cap = Math.max(1, Number(p.size) || 1);
  const used = ((p.busy && p.busy.size) || 0) + (Number(p.connecting) || 0) + ((p.queue && p.queue.length) || 0);
  let load = used / cap;
  if (p.capHitAt && Date.now() - p.capHitAt < CAP_HIT_COOLDOWN_MS) load = Math.max(load, 0.99);
  const headroom = cap - used;
  if (needSlots > 0 && headroom < needSlots) load += 10;
  else if (load >= 0.85) load += 1;
  return load;
}

// Rolling download sample from real article bodies. Play uses this instead of a
// second speed-test so evening slowness shows up without fighting the movie for
// sockets. houseMbps = home pipe fill; mbpsPerConn = fill / busy sockets.
class TransferMeter {
  constructor(windowMs = 8000) {
    this.windowMs = windowMs;
    this.events = [];
  }
  note(bytes, busy = 1) {
    const n = Number(bytes) || 0;
    if (!(n > 0)) return;
    this.events.push({ t: Date.now(), bytes: n, busy: Math.max(1, Number(busy) || 1) });
    this._trim();
  }
  _trim(now = Date.now()) {
    const cut = now - this.windowMs;
    while (this.events.length && this.events[0].t < cut) this.events.shift();
  }
  snapshot(now = Date.now()) {
    this._trim(now);
    if (!this.events.length) return { houseMbps: 0, mbpsPerConn: 0, at: 0, samples: 0 };
    const bytes = this.events.reduce((s, e) => s + e.bytes, 0);
    const t0 = this.events[0].t;
    const secs = Math.max(0.25, (now - t0) / 1000);
    const houseMbps = (bytes * 8) / 1e6 / secs;
    const busyAvg = this.events.reduce((s, e) => s + e.busy, 0) / this.events.length;
    const mbpsPerConn = houseMbps / Math.max(1, busyAvg);
    return {
      houseMbps: Number(houseMbps.toFixed(2)),
      mbpsPerConn: Number(mbpsPerConn.toFixed(2)),
      at: now,
      samples: this.events.length,
    };
  }
}

function streamStartupNeedSlots(size, priority, name) {
  if (priority !== 'startup' && priority !== 'seek') return 0;
  const bytes = Number(size) || 0;
  const label = String(name || '');
  // Same 4K rule as streamIsUhd: a 3 GB 2160p episode still needs the 4K startup
  // slot budget. Size-only treated short 4K episodes as 1080p and picked the
  // wrong provider on a multi-account box.
  const uhd = bytes > 4e9 || /\b(?:2160p|4320p|uhd|4k)\b/i.test(label);
  return uhd ? 18 : 10;
}

function signalAborted(signal) {
  return !!(signal && signal.aborted);
}

function addAbortListener(signal, fn) {
  if (!signal || typeof signal.addEventListener !== 'function') return () => {};
  signal.addEventListener('abort', fn, { once: true });
  return () => signal.removeEventListener('abort', fn);
}

function isDefinitiveMiss(e) {
  const code = String(e && e.code || '');
  return code === '430' || code === '451';
}

// A provider answered 222 with bytes whose yEnc CRC does not match. That copy is bad on THAT
// account; another backbone usually still has a clean one. Not a miss (never miss-cached) and not
// a line fault (the socket is fine) — the pool simply asks the next provider.
// NNTP dot-stuffing: a body line that starts with "." was sent as "..". Buffer-only (the legacy
// path round-tripped the whole article through a latin1 string and a regex).
function unstuffNntpBody(body) {
  const MARK = Buffer.from('\r\n..', 'latin1');
  let start = body.length >= 2 && body[0] === 0x2e && body[1] === 0x2e ? 1 : 0;
  let i = body.indexOf(MARK, start);
  if (i === -1) return start ? body.subarray(1) : body;
  const parts = [];
  let from = start;
  while (i !== -1) {
    parts.push(body.subarray(from, i + 3)); // keep "\r\n."
    from = i + 4;                           // drop the second "."
    i = body.indexOf(MARK, from);
  }
  parts.push(body.subarray(from));
  return Buffer.concat(parts);
}

function corruptArticleError(provider, msgId) {
  const e = new Error(`corrupt article from ${providerLabel(provider)}: <${msgId}>`);
  e.code = 'CORRUPT_ARTICLE';
  return e;
}
function isCorruptArticle(e) {
  return !!(e && e.code === 'CORRUPT_ARTICLE');
}
// One account's answer for a log line: "430", "corrupt", "NNTP_STALL"...
function bodyOutcome(e) {
  if (isCorruptArticle(e)) return 'corrupt copy';
  return String((e && (e.code || e.message)) || 'error').slice(0, 24);
}
// "Every provider we could ask said no for good" (430/451 or a corrupt copy). Timeouts, resets,
// and refused logins are NOT definitive — those can heal on the next socket or the next minute.
function isDefinitiveFailure(e) {
  return isDefinitiveMiss(e) || isCorruptArticle(e);
}
function providerLabel(p) {
  const o = (p && p.opts) || {};
  return String(o.label || o.name || o.host || 'provider');
}
// STAT out of step this many times in a row on one account pauses STAT there (ProviderPool).
const STAT_DESYNC_TRIP = 3;
const STAT_DESYNC_QUIET_MS = 60000;
// The account answered STAT, just not with 223/430: a numeric NNTP reply, or a reply out of step
// (NNTP_DESYNC, also the paused answer). That is "inconclusive", never "unreachable".
function accountAnswered(e) {
  const code = String((e && e.code) || '');
  return /^\d{3}$/.test(code) || code === 'NNTP_DESYNC';
}
function providerHostKey(p) {
  const o = (p && p.opts) || {};
  return `${String(o.host || '').toLowerCase()}:${o.port != null ? o.port : ''}`;
}

// 480 = authentication required, 481/482 = authentication rejected/out of sequence (RFC 4643).
function isAuthLostStatus(status) {
  return /^48[012]\b/.test(String(status || ''));
}

function stallError(cmdName) {
  const e = new Error(`NNTP stall timeout: ${cmdName}`);
  e.code = 'NNTP_STALL';
  return e;
}

// RAM-only: skip a provider that already said "no such article" for this message-id.
// Timeouts, resets, and CRC errors must never be stored — those can heal on the next socket.
class ArticleMissCache {
  constructor({ ttlMs = MISS_CACHE_TTL_MS, max = MISS_CACHE_MAX } = {}) {
    this.ttlMs = ttlMs;
    this.max = max;
    this.map = new Map();
  }
  _key(provider, msgId) {
    const host = String(provider && provider.opts && provider.opts.host || '');
    const port = provider && provider.opts && provider.opts.port != null ? provider.opts.port : '';
    return `${host}:${port}|${String(msgId || '').replace(/[<>]/g, '')}`;
  }
  has(provider, msgId) {
    const key = this._key(provider, msgId);
    const exp = this.map.get(key);
    if (exp == null) return false;
    if (Date.now() >= exp) { this.map.delete(key); return false; }
    return true;
  }
  mark(provider, msgId) {
    if (this.map.size >= this.max) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
    this.map.set(this._key(provider, msgId), Date.now() + this.ttlMs);
  }
}

class NntpConnection {
  constructor(opts) {
    this.opts = opts; // { host, port, tls, user, pass, connectTimeoutMs?, commandTimeoutMs? }
    this.sock = null;
    this.buf = Buffer.alloc(0);
    this.waiters = []; // FIFO of { resolve, reject, multiline, timer }
    this.alive = false;
    this.lastUsed = Date.now();
  }

  connect() {
    return new Promise((resolve, reject) => {
      const { host, port } = this.opts;
      if (/[\r\n\0]/.test(String(host || '')) || /[\r\n\0]/.test(String(this.opts.user || '')) || /[\r\n\0]/.test(String(this.opts.pass || ''))) {
        return reject(new Error('NNTP configuration contains invalid control characters'));
      }
      const onConn = () => {};
      const verifyCert = this.opts.allowInsecureTls === true || process.env.TRIBOON_NNTP_INSECURE_TLS === '1'
        ? false : !net.isIP(String(host || ''));
      const tlsOpts = { host, port, rejectUnauthorized: verifyCert };
      if (!net.isIP(String(host || ''))) tlsOpts.servername = host;
      if (this.opts.tls && Buffer.isBuffer(this.opts.tlsSession)) tlsOpts.session = this.opts.tlsSession;
      this.sock = this.opts.tls
        ? tls.connect(tlsOpts, onConn)
        : net.connect({ host, port }, onConn);
      if (this.opts.tls && typeof this.opts.onTlsSession === 'function') {
        this.sock.on('session', (sess) => {
          if (Buffer.isBuffer(sess)) this.opts.onTlsSession(sess);
        });
      }
      this.sock.setNoDelay(true);
      this.sock.on('data', (d) => this._onData(d));
      this.sock.on('error', (e) => this._fail(e));
      this.sock.on('close', () => this._fail(new Error('NNTP connection closed')));
      // One timer covers TCP+TLS+greeting+AUTH — _fail rejects whichever step is pending.
      this._connectTimer = setTimeout(
        () => this._fail(new Error(`NNTP connect timeout (${host}:${port})`)),
        this.opts.connectTimeoutMs || CONNECT_TIMEOUT_MS
      );
      // Server greeting is the first "response" (single-line).
      this.waiters.push({ resolve, reject, multiline: false });
    }).then(async (greeting) => {
      if (!/^20[01]/.test(greeting.status)) throw new Error(`NNTP greeting: ${greeting.status}`);
      if (this.opts.user) {
        const u = await this._cmd(`AUTHINFO USER ${this.opts.user}`);
        if (u.status.startsWith('381')) {
          const p = await this._cmd(`AUTHINFO PASS ${this.opts.pass}`);
          if (!p.status.startsWith('281')) throw new Error(`NNTP auth failed: ${p.status}`);
        } else if (!u.status.startsWith('281')) {
          throw new Error(`NNTP auth failed: ${u.status}`);
        }
      }
      clearTimeout(this._connectTimer);
      this.alive = true;
      this.lastUsed = Date.now();
      this.connectedAt = Date.now();
      return this;
    }).catch((e) => { clearTimeout(this._connectTimer); throw e; });
  }

  _fail(err) {
    const msg = String(err && err.message || '');
    // The "refused a new login" line already explained a 480 burst.
    // Later refusals on that same quiet window must not fill the log again.
    // Once the window has passed, the next 480 is news again — a flag that
    // never reset hid every later burst on this account for the whole run.
    const alreadyTold = err && err.code === 'NNTP_AUTH_LOST' && this.pool
      && typeof this.pool.refusingNewLogins === 'function' && this.pool.refusingNewLogins();
    if (!alreadyTold && err && (err.code === 'NNTP_STALL' || err.code === 'NNTP_AUTH_LOST' || err.code === 'NNTP_UNASKED' || /connect timeout|auth failed|body too large/i.test(msg))) {
      const host = (this.opts && this.opts.host) || 'usenet';
      const waiting = (this.waiters || []).map((w) => w && w.cmdName).filter(Boolean).slice(0, 4).join(', ');
      const line = `${host}: ${msg || err.code || 'socket stopped'}${waiting ? ` while waiting on ${waiting}` : ''}`;
      debug.fail('buffer', line);
      const loginRefused = err && (err.code === 'NNTP_AUTH_LOST' || /48[012]|auth failed/i.test(msg));
      debug.issue(`${loginRefused ? 'login refused' : 'connection dropped'} — reason: ${line}`);
      story.noteOpen(`${loginRefused ? 'login refused' : 'connection dropped'} — reason: ${line}`);
    }
    this.alive = false;
    clearTimeout(this._connectTimer);
    const ws = this.waiters; this.waiters = [];
    for (const w of ws) {
      clearTimeout(w.timer);
      clearTimeout(w.drainTimer);
      if (typeof w.cleanupAbort === 'function') w.cleanupAbort();
      w.reject(err);
    }
    try { this.sock.destroy(); } catch {}
  }

  _onData(d) {
    if (process.env.TRIBOON_NNTP_PARSER === 'legacy') return this._onDataLegacy(d);
    return this._onDataChunked(d);
  }

  // Bytes that arrive while no command waits (N1-1). Keeping them handed the stray line to the
  // NEXT command, so each later STAT read the answer of the STAT before it: "present" and
  // "missing" swapped with no error, and the miss cache stored the wrong verdicts. A live line
  // that hears an unasked reply is out of step: drop it (one log line; the pool retries the task
  // on a fresh line). A line we closed ourselves (QUIT → "205 bye") drops the bytes silently.
  _unasked(data) {
    if (!this.alive) return;
    const shown = Buffer.from(data).subarray(0, 40).toString('latin1').replace(/[^\x20-\x7e]/g, '.');
    const err = new Error(`unasked reply on an idle line ("${shown}"), line dropped`);
    err.code = 'NNTP_UNASKED';
    this._fail(err);
  }

  // Article bodies arrive in TLS-record-sized pieces (~16 KB). The legacy path re-copied the whole
  // buffer and re-scanned it for the end marker on every piece: ~9 ms of main-thread CPU per
  // 790 KB article, on the thread that also writes video to every player. This keeps the pieces in
  // a list, scans only the new bytes (plus a 4-byte carry for a marker split across pieces), and
  // joins once per article: ~0.4 ms. Output is byte-identical (differential test in e2e).
  _onDataChunked(d) {
    if (d && d.length) for (const w of this.waiters) this._armWaiterTimer(w);
    let data = d;
    while (data && data.length) {
      const w = this.waiters[0];
      if (!w) { this.buf = Buffer.alloc(0); this._unasked(data); return; }
      if (!w.statusLine) {
        const head = this.buf.length ? Buffer.concat([this.buf, data]) : data;
        const nl = head.indexOf(0x0a);
        if (nl === -1) {
          if (head.length > 16384) {
            this.buf = Buffer.alloc(0);
            this._fail(new Error('NNTP status line too long'));
            return;
          }
          this.buf = head;
          return;
        }
        this.buf = Buffer.alloc(0);
        w.statusLine = head.toString('latin1', 0, head[nl - 1] === 0x0d ? nl - 1 : nl);
        data = head.subarray(nl + 1);
        const code = w.statusLine.slice(0, 3);
        if (!(w.multiline && /^(2)/.test(code))) { // only 2xx carries a body
          this._finishWaiter(w, null);
          continue;
        }
        w.chunks = [];
        w.bodyLen = 0;
        // The status line's own CRLF opens the body, so an empty body (".\r\n") and a body whose
        // first line is dot-stuffed are found by the same "\r\n.\r\n" search as every other end.
        // Reusable 4-byte tail + 8-byte probe buffers avoid allocating Buffer.concat on every TCP chunk.
        w.tailBuf = Buffer.from('\r\n\0\0', 'latin1');
        w.tailLen = 2;
        w.probeBuf = Buffer.allocUnsafe(8);
        if (!data.length) return;
      }
      const end = this._findBodyEnd(w, data);
      if (!end) {
        w.chunks.push(data);
        w.bodyLen += data.length;
        if (data.length >= 4) {
          data.copy(w.tailBuf, 0, data.length - 4, data.length);
          w.tailLen = 4;
        } else if (data.length > 0) {
          const total = w.tailLen + data.length;
          if (total <= 4) {
            data.copy(w.tailBuf, w.tailLen, 0, data.length);
            w.tailLen = total;
          } else {
            const drop = total - 4;
            w.tailBuf.copy(w.tailBuf, 0, drop, w.tailLen);
            data.copy(w.tailBuf, w.tailLen - drop, 0, data.length);
            w.tailLen = 4;
          }
        }
        if (w.bodyLen > MAX_NNTP_BODY_BYTES) { this._fail(new Error('NNTP body too large')); return; }
        return;
      }
      if (end.bodyLen > MAX_NNTP_BODY_BYTES) { this._fail(new Error('NNTP body too large')); return; }
      const parts = end.consumed > 0 ? w.chunks.concat([data.subarray(0, end.consumed)]) : w.chunks;
      let body = Buffer.concat(parts, w.bodyLen + Math.max(0, end.consumed)).subarray(0, end.bodyLen);
      body = unstuffNntpBody(body);
      data = data.subarray(Math.max(0, end.consumed));
      w.chunks = null;
      this._finishWaiter(w, body);
    }
  }

  // Where does this body end, given the bytes seen so far (w.bodyLen + the 4-byte w.tailBuf) and the
  // new piece? Coordinates are "bytes after the status line". bodyLen keeps the last line's CRLF,
  // exactly like the legacy slice (term + 2). consumed = how much of `data` belongs to this reply.
  _findBodyEnd(w, data) {
    const MARK = '\r\n.\r\n';
    const tLen = w.tailLen;
    const virtualStart = 2; // the status-line CRLF that opens the stream
    const streamLenBefore = virtualStart + w.bodyLen; // stream length before `data`
    const headLen = Math.min(4, data.length);
    w.tailBuf.copy(w.probeBuf, 0, 0, tLen);
    if (headLen > 0) data.copy(w.probeBuf, tLen, 0, headLen);
    const p = w.probeBuf.subarray(0, tLen + headLen).indexOf(MARK);
    if (p !== -1 && p < tLen) {
      const termStart = streamLenBefore - tLen + p;
      return { bodyLen: Math.max(0, termStart), consumed: termStart + 5 - streamLenBefore };
    }
    const i = data.indexOf(MARK);
    if (i === -1) return null;
    return { bodyLen: w.bodyLen + i + 2, consumed: i + 5 };
  }

  _finishWaiter(w, body) {
    this.waiters.shift();
    clearTimeout(w.timer);
    clearTimeout(w.drainTimer);
    if (typeof w.cleanupAbort === 'function') w.cleanupAbort();
    this.lastUsed = Date.now();
    w.resolve({ status: w.statusLine, body });
  }

  _onDataLegacy(d) {
    if (!this.waiters.length) {
      if (d && d.length) { this.buf = Buffer.alloc(0); this._unasked(d); }
      return;
    }
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    // Progress on in-flight commands (NNTP responses are strictly FIFO, so waiters[0] is the one
    // being answered): reset stall timers so a slow-but-alive BODY transfer is never killed
    // mid-flight — only a genuinely wedged socket (no bytes at all for the window) trips it.
    // EVERY queued waiter is re-armed, not just the head: with pipelining more than one command
    // can be on the wire, and a waiter behind a long healthy transfer must not hit its send-time
    // window while the socket is demonstrably alive (bytes flowing = progress for the whole FIFO).
    if (d && d.length) for (const w of this.waiters) this._armWaiterTimer(w);
    while (this.waiters.length) {
      const w = this.waiters[0];
      const nl = this.buf.indexOf(0x0a);
      if (nl === -1) return;
      if (!w.statusLine) {
        w.statusLine = this.buf.toString('latin1', 0, this.buf[nl - 1] === 0x0d ? nl - 1 : nl);
        this.buf = this.buf.subarray(nl + 1);
        const code = w.statusLine.slice(0, 3);
        const isMulti = w.multiline && /^(2)/.test(code); // only 2xx carries a body
        if (!isMulti) {
          this.waiters.shift();
          clearTimeout(w.timer);
          clearTimeout(w.drainTimer);
          if (typeof w.cleanupAbort === 'function') w.cleanupAbort();
          this.lastUsed = Date.now();
          w.resolve({ status: w.statusLine, body: null });
          continue;
        }
        w.chunks = [];
      }
      // Multiline: read until CRLF.CRLF terminator.
      const term = this.buf.indexOf('\r\n.\r\n');
      if (term === -1) {
        // also handle body that begins with ".\r\n" terminator edge (empty body)
        if (this.buf.length >= 3 && this.buf[0] === 0x2e && this.buf[1] === 0x0d && this.buf[2] === 0x0a) {
          this.buf = this.buf.subarray(3);
          this.waiters.shift();
          clearTimeout(w.timer);
          clearTimeout(w.drainTimer);
          if (typeof w.cleanupAbort === 'function') w.cleanupAbort();
          this.lastUsed = Date.now();
          w.resolve({ status: w.statusLine, body: Buffer.alloc(0) });
          continue;
        }
        if (this.buf.length > MAX_NNTP_BODY_BYTES) {
          this._fail(new Error('NNTP body too large'));
          return;
        }
        return; // wait for more data
      }
      if (term > MAX_NNTP_BODY_BYTES) {
        this._fail(new Error('NNTP body too large'));
        return;
      }
      let body = this.buf.subarray(0, term + 2); // keep trailing CRLF of last line
      this.buf = this.buf.subarray(term + 5);
      // Un-dot-stuff: lines beginning ".." -> "."
      if (body.includes('\r\n..')) body = Buffer.from(body.toString('latin1').replace(/\r\n\.\./g, '\r\n.'), 'latin1');
      if (body[0] === 0x2e && body[1] === 0x2e) body = body.subarray(1);
      this.waiters.shift();
      clearTimeout(w.timer);
      clearTimeout(w.drainTimer);
      if (typeof w.cleanupAbort === 'function') w.cleanupAbort();
      this.lastUsed = Date.now();
      w.resolve({ status: w.statusLine, body });
    }
    // Bytes left after the last waiter's reply in the same chunk: nobody asked for them.
    if (this.buf.length && !this.waiters.length) {
      const extra = this.buf;
      this.buf = Buffer.alloc(0);
      this._unasked(extra);
    }
  }

  // (Re)arm a waiter's stall timer. The timeout is measured from the LAST activity, not from when
  // the command was sent: _onData re-arms it on every inbound chunk. A large BODY (a 4K segment's
  // yEnc article) or a healthy-but-slow provider — remote users on a constrained uplink — can take
  // well over COMMAND_TIMEOUT_MS to transfer in full; a hard deadline from send-time destroyed that
  // connection MID-TRANSFER (rejecting everything queued behind it → retry churn), which surfaced as
  // "plays fine, then stalls" on every client. What the timeout is really meant to catch is a WEDGED
  // socket — one making no progress — so the window is now "no bytes for this long", which fires on a
  // truly dead connection but never on a slow-but-progressing one. The multi-provider hedge still
  // races a faster provider at HEDGE_MS, so a slow transfer also loses that race and is aborted.
  _armWaiterTimer(w) {
    if (!w) return;
    clearTimeout(w.timer);
    w.timer = setTimeout(
      () => this._fail(stallError(w.cmdName)),
      this.opts.commandTimeoutMs || COMMAND_TIMEOUT_MS
    );
  }

  _cmd(line, multiline = false, opts = {}) {
    return new Promise((resolve, reject) => {
      const signal = opts.signal;
      if (signalAborted(signal)) return reject(abortError());
      if (!this.sock || this.sock.destroyed) return reject(new Error('NNTP not connected'));
      const w = { resolve, reject, multiline, cmdName: line.split(' ')[0] };
      // NNTP has no command cancel: once a BODY is on the wire, the only way to "abort" it is to
      // destroy the whole connection (and pay TCP+TLS+AUTH to rebuild it). For callers that opt in
      // via opts.drainMs (segment fetches), an abort mid-transfer DRAINS instead: let the response
      // finish and resolve normally — the article lands in the mount cache and the connection
      // survives for the very next seek. Without drain, a pause/skip storm on a 4K stream aborted
      // every in-flight read-ahead article and destroyed most of the pool at once (reconnect storm
      // → the NEXT seek had no connections → "gets laggy after skipping a few times"). The grace
      // bounds a slow-but-alive trickle; the per-chunk inactivity timer still kills true stalls.
      w.cleanupAbort = addAbortListener(signal, () => {
        const drainMs = opts.drainMs;
        if (!(Number.isFinite(drainMs) && drainMs > 0)) return this._fail(abortError());
        if (!w.drainTimer) {
          w.drainTimer = setTimeout(() => this._fail(abortError()), drainMs);
          if (typeof w.drainTimer.unref === 'function') w.drainTimer.unref();
        }
      });
      this._armWaiterTimer(w);
      this.waiters.push(w);
      this.lastUsed = Date.now();
      this.sock.write(line + '\r\n');
    });
  }

  // 480/481/482 on an OPEN connection means the provider forgot our AUTHINFO (session expiry,
  // idle reset, backend failover). The socket is useless from here on: every later STAT reads
  // as "missing" and every BODY fails, and the pool would keep handing it out. Destroy it so
  // the next task rebuilds a fresh, re-authenticated connection. Owner-visible symptom this
  // fixes: one title "all candidates failed" 18/18 with `480 Authentication Required` while a
  // server restart made the same releases play at once.
  _authLost(cmd, status) {
    const err = new Error(`${cmd}: ${status} (connection lost its login; reconnecting)`);
    err.code = 'NNTP_AUTH_LOST';
    this._fail(err);
    return err;
  }

  _desync(cmd, want, got) {
    this.alive = false;
    try { this.sock.destroy(); } catch {}
    const err = new Error(`${cmd} <${want}>: reply was for <${got}> — connection out of step, dropped`);
    err.code = 'NNTP_DESYNC';
    return err;
  }

  async stat(msgId, opts = {}) {
    const cleanId = String(msgId || '').replace(/[<>\r\n\0\s]/g, '');
    if (!cleanId) throw new Error('STAT: empty message-id');
    const r = await this._cmd(`STAT <${cleanId}>`, false, opts);
    if (isAuthLostStatus(r.status)) throw this._authLost('STAT', r.status);
    this.served = true; // a real answer means this login worked; a 480 before this is the account
    if (r.status.startsWith('223')) {
      // "223 0 <id>" names the article (N1-1). A reply for a DIFFERENT article means the line is
      // out of step with its queue, and its present/missing answers belong to other articles.
      // Drop the line; the pool asks again on a fresh one. No id named = trusted as before.
      const named = /<([^<>\s]+)>/.exec(r.status);
      const want = cleanId;
      if (named && named[1] !== want) throw this._desync('STAT', want, named[1]);
      return true;
    }
    // STAT answers 223 or an error, never another 2xx. A "200"/"205"/"222" read here is a stray
    // line that landed after this STAT was sent (a provider notice, or an idle-line reply that a
    // slow ACK held back), and this STAT's real answer is still on the wire: kept, it answered the
    // NEXT command, so a present article read as missing. Drop the line, like body() does; the
    // pool asks again on a fresh line.
    if (/^2\d\d/.test(r.status)) {
      const named = /<([^<>\s]+)>/.exec(r.status);
      throw this._desync('STAT', cleanId, named ? named[1] : r.status.slice(0, 3));
    }
    // Only "no such article" is a real "missing". Any other reply (500 command unknown, 503
    // fault, 400 shutting down) is the SERVER'S problem and must not be cached as a dead source.
    if (r.status.startsWith('430') || r.status.startsWith('423')) return false;
    const err = new Error(`STAT ${cleanId}: ${r.status}`);
    err.code = r.status.slice(0, 3);
    throw err;
  }

  async body(msgId, opts = {}) {
    const cleanId = String(msgId || '').replace(/[<>\r\n\0\s]/g, '');
    if (!cleanId) throw new Error('BODY: empty message-id');
    const r = await this._cmd(`BODY <${cleanId}>`, true, opts);
    if (!r.status.startsWith('222')) {
      if (isAuthLostStatus(r.status)) throw this._authLost('BODY', r.status);
      this.served = true;
      // A 2xx other than 222 in reply to BODY (a "223" STAT answer, a "200" notice) was read by
      // the wrong waiter: the line is out of step. Drop it so the pool retries on a fresh line.
      if (/^2\d\d/.test(r.status)) {
        const named = /<([^<>\s]+)>/.exec(r.status);
        throw this._desync('BODY', cleanId, named ? named[1] : r.status.slice(0, 3));
      }
      const err = new Error(`BODY ${cleanId}: ${r.status}`);
      err.code = r.status.slice(0, 3);
      throw err;
    }
    this.served = true;
    // "222 0 <message-id>" names the article this reply belongs to. A reply for a DIFFERENT article
    // means the connection is out of step with its command queue (an earlier reply was consumed by
    // the wrong waiter): every later reply on it is shifted too. Its bytes are a valid article with a
    // good CRC, just the wrong one — on screen that was blocky video and a jump ahead. Drop the line;
    // the pool retries the piece once on a fresh connection.
    const named = /<([^<>\s]+)>/.exec(r.status);
    const want = String(msgId).replace(/[<>]/g, '');
    if (named && named[1] !== want) throw this._desync('BODY', want, named[1]);
    return r.body;
  }

  close({ force = false, graceMs = 1000 } = {}) {
    this.alive = false;
    if (this._connectTimer) { clearTimeout(this._connectTimer); this._connectTimer = null; }
    if (this.waiters && this.waiters.length) {
      const pending = this.waiters.splice(0, this.waiters.length);
      const err = new Error('NNTP connection closed');
      err.code = 'NNTP_CLOSED';
      for (const w of pending) {
        if (w.timer) clearTimeout(w.timer);
        if (w.drainTimer) clearTimeout(w.drainTimer);
        if (typeof w.cleanupAbort === 'function') { try { w.cleanupAbort(); } catch {} }
        try { w.reject(err); } catch {}
      }
    }
    this.buf = Buffer.alloc(0);
    if (!this.sock) return;
    if (force) {
      try { this.sock.destroy(); } catch {}
      return;
    }
    try { this.sock.end('QUIT\r\n'); } catch { try { this.sock.destroy(); } catch {} return; }
    const sock = this.sock;
    const killer = setTimeout(() => { try { if (!sock.destroyed) sock.destroy(); } catch {} }, graceMs);
    if (killer.unref) killer.unref();
    sock.once('close', () => clearTimeout(killer));
  }
}

class ProviderPool {
  constructor(opts, size = 8) {
    this.opts = opts;
    this.configuredSize = size;
    this.size = size;
    this.capHitAt = 0;
    this.conns = [];
    this._connectingConns = new Set();
    this.queue = []; // pending tasks { fn, resolve, reject, priority }
    this.busy = new Set();
    this.inflight = new Map(); // conn -> { n, lowOnly } (pipelining bookkeeping; busy stays the 1-per-conn source of truth)
    this.connecting = 0;   // in-flight connection attempts
    this.lastErr = null;   // most recent connect failure
    this.closed = false;
    this.authLostAt = [];  // recent 480-on-a-FRESH-login timestamps (account-level fault signal)
    this.statDesyncRun = 0;     // STAT replies out of step in a row on this account
    this.statPausedUntil = 0;   // STAT on this account answers "inconclusive" without a login until then
    this.ewmaMs = 0;            // rolling article BODY latency (ms) for cap-shrink and slow-line migration
    this._lastMigrateAt = 0;
  }

  // A provider that answers EVERY STAT with a 2xx other than 223 (RFC 3977 forbids it) cost two
  // new logins per check: the line is dropped (NNTP_DESYNC) and the pool asks once more on a
  // fresh one. After a few in a row, STAT on this account stops for a quiet period and answers
  // "inconclusive" at once (never "missing"); one more out-of-step reply after it pauses again.
  // A real answer (223, 430, any numeric reply) ends the run. BODY is not affected.
  statChecksPaused() {
    return Date.now() < this.statPausedUntil;
  }

  _statPausedError() {
    const err = new Error(`STAT on ${providerLabel(this)} paused: replies out of step`);
    err.code = 'NNTP_DESYNC';
    err.noRetry = true;
    return err;
  }

  // Returns true when this desync started a pause (the caller then does not retry).
  _noteStatDesync(e) {
    this.statDesyncRun++;
    if (this.statDesyncRun < STAT_DESYNC_TRIP) return false;
    const quietMs = this.opts.statDesyncQuietMs > 0 ? this.opts.statDesyncQuietMs : STAT_DESYNC_QUIET_MS;
    this.statPausedUntil = Date.now() + quietMs;
    const got = /reply was for <([^<>]{1,24})>/.exec(String(e && e.message || ''));
    // Fixed text per account: debug.fail writes it at most once a minute.
    debug.fail('buffer', `${providerLabel(this)}: article checks (STAT) get replies out of step${got ? ` ("${got[1]}" instead of 223)` : ''}; lines dropped, checks on this account paused ${Math.round(quietMs / 1000)}s and counted as inconclusive, not missing`);
    return true;
  }

  // A socket that logged in fine (281) and then got 480 on its first commands is not a stale
  // session — the ACCOUNT is refusing work (exhausted block, over its session cap, suspended).
  // Two such fresh failures inside the window trip the breaker: the pool stops routing to this
  // provider (others take the article at once) instead of paying connect+TLS+AUTH twice per
  // article, and Status shows "login rejected". Self-heals when the window passes.
  noteAuthLost(conn) {
    const now = Date.now();
    // No username saved: we never sent AUTHINFO, so every line on this account will 480.
    // The 2-minute quiet window used to end and dial it again, forever. Settings changes
    // rebuild the pool, which is the only thing that can fix this.
    if (!this.opts.user) {
      if (!this.noLogin) {
        this.noLogin = true;
        const line = `${(this.opts && this.opts.host) || 'usenet'} asks for a login but none is saved — skipping it until a username is saved in Settings → Usenet providers`;
        debug.fail('buffer', line);
        debug.issue(`login refused — reason: ${line}`);
        story.noteOpen(`login refused — reason: ${line}`);
      }
      return;
    }
    const fresh = conn && conn.connectedAt && now - conn.connectedAt < AUTH_LOST_FRESH_MS;
    if (fresh) {
      this.authLostAt = this.authLostAt.filter((t) => now - t < AUTH_BROKEN_WINDOW_MS);
      this.authLostAt.push(now);
      if (this.authLostAt.length > 20) this.authLostAt.shift();
    }
    // Easynews and Eweka answer 480 when the account is full, not only when a
    // socket forgot its login. A burst means "stop opening more lines".
    this._authLostRecent = (this._authLostRecent || []).filter((t) => now - t < AUTH_LOST_FRESH_MS);
    this._authLostRecent.push(now);
    if (this._authLostRecent.length > 20) this._authLostRecent.shift();
    // One forgotten login on a small pool still reconnects. A burst means
    // "do not open more lines for two minutes." The plan (the 100) stays,
    // so six people are not stuck on 4 lines after the pause.
    if (this._authLostRecent.length >= 2 && this.size > 4) this._markAuthCap();
  }
  // Easynews or Eweka already said the account is full. For two minutes, do not
  // open a new login. Lines that are already up keep downloading.
  refusingNewLogins() {
    return !!(this.authCapped && this.capHitAt && (Date.now() - this.capHitAt < CAP_HIT_COOLDOWN_MS));
  }
  hasLiveSocket() {
    return (this.conns || []).some((c) => c && c.alive);
  }
  _peerCanTakeOver() {
    return typeof this.peerCanTakeOver === 'function' && this.peerCanTakeOver();
  }
  _markAuthCap() {
    const now = Date.now();
    // Already quiet. Another 480 in this window must not open a new login.
    if (this.authCapped && now - this.capHitAt < CAP_HIT_COOLDOWN_MS) {
      this._authCapAnnounced = true;
      return;
    }
    // A 480 burst is a pause, not a new plan of 4. Easynews and Eweka still
    // allow the lines that are already signed in. Two minutes later the
    // normal share (about 4 per person, more if the house has room) comes back.
    this.capHitAt = now;
    this.lastProbeAt = now;
    this.authCapped = true;
    this._authCapAnnounced = true;
    // Nothing dials this account during the quiet window, so nothing pumps it
    // either. Work still queued here when the window ends would sit until an
    // unrelated article happened to land on this provider. Wake it ourselves.
    if (this._quietWakeTimer) clearTimeout(this._quietWakeTimer);
    this._quietWakeTimer = setTimeout(() => {
      this._quietWakeTimer = null;
      if (!this.closed) { try { this._pump(); } catch {} }
    }, CAP_HIT_COOLDOWN_MS + 50);
    if (this._quietWakeTimer.unref) this._quietWakeTimer.unref();
    const open = (this.conns || []).filter((c) => c && c.alive).length;
    const host = (this.opts && this.opts.host) || 'usenet';
    const refused = open > 0
      ? `${host} refused a new login, so playback is staying on the ${open} lines already open`
      : `${host} refused a new login, so playback will not open another line for two minutes`;
    debug.fail('buffer', refused);
    debug.issue(`login refused — reason: ${refused}`);
    story.noteOpen(`login refused — reason: ${refused}`);
  }
  authBroken() {
    if (this.noLogin) return true;
    const now = Date.now();
    let n = 0;
    for (const t of this.authLostAt) if (now - t < AUTH_BROKEN_WINDOW_MS) n++;
    return n >= AUTH_BROKEN_TRIPS;
  }

  // Open all missing connections IN PARALLEL (non-blocking). Each becomes available to the
  // dispatcher as soon as its TLS+AUTH handshake completes — work starts on the first ready
  // connection instead of waiting for the whole pool. Sequential connect was the dominant
  // mount-time cost against a real provider (16 × ~150ms handshakes).
  // Pre-open a few connections so the FIRST play after boot doesn't pay the TLS+AUTH wall.
  warm(n = 4) {
    this._ensure(Math.min(n, this.size));
  }

  _markCapHit(err) {
    this.capHitAt = Date.now();
    this.lastProbeAt = Date.now();
    const next = shrinkSizeFromLive(this.conns.length, learnedConnectionLimit(err));
    // Refused before a single line opened and no limit named: the refusal says the account is
    // busy right now, not how many lines it allows. Keep the plan. Storing 0 here left the
    // account on one line until a restart. The cooldown and one-line probe still hold it back.
    if (next > 0 && next < this.size) this.size = next;
    const host = (this.opts && this.opts.host) || 'usenet';
    const full = next > 0
      ? `${host} is full, so playback is using ${this.size} connections`
      : `${host} is full and no connection could open, so it is retried one connection at a time`;
    debug.fail('buffer', full);
    debug.issue(`account full — reason: ${full}`);
    story.noteOpen(`account full — reason: ${full}`);
  }

  _admitConn(c) {
    const limit = this._playbackCap() ? this._openLimit() : this.size;
    if (this.closed || this.conns.length >= limit) {
      try { c.close(); } catch {}
      return false;
    }
    this.conns.push(c);
    return true;
  }

  _ensure(target = this.size) {
    if (this.closed) return;
    // A fresh 502 or 480 burst already told us the account is full. Replacing
    // closed sockets immediately is what keeps Newshosting at 82 and makes
    // Easynews/Eweka answer 480. Hold still, except one probe when nothing is left.
    if (this.capHitAt && Date.now() - this.capHitAt < CAP_HIT_COOLDOWN_MS && (this.conns.length > 0 || this.connecting > 0)) return;
    // Quiet window: no new login at all, even a single probe. The lines already
    // open keep working. A probe here is what asked Easynews and Eweka again.
    if (this.refusingNewLogins() && !this.hasLiveSocket()) return;
    const fullyDark = this.down() || (this.capHitAt && this.conns.length === 0);
    if (fullyDark) {
      // Half-open probe only when this provider has ZERO live sockets. Play already
      // spilled to the next account — this is recovery, not a user wait.
      const probeMs = this.opts.reconnectProbeMs || 8000;
      if (this.connecting > 0 || Date.now() - (this.lastProbeAt || 0) < probeMs) return;
      this.lastProbeAt = Date.now();
      target = 1;
      if (this.size < 1) this.size = 1;
    }
    const room = this._playbackCap() ? this._openLimit() : target;
    const want = Math.min(target, this.size, room);
    while (!this.closed && this.conns.length + this.connecting < want && this.connecting < CONNECT_BURST) {
      this.connecting++;
      const c = new NntpConnection(this.opts.tls
        ? { ...this.opts, tlsSession: this._tlsSession || null, onTlsSession: (sess) => { this._tlsSession = sess; } }
        : this.opts);
      c.pool = this;
      this._connectingConns.add(c);
      c.connect().then(() => {
        this._connectingConns.delete(c);
        this.connecting--;
        if (this._admitConn(c)) this._pump();
      }, (e) => {
        this._connectingConns.delete(c);
        this.connecting--;
        this.lastErr = e;
        this.lastConnectFailAt = Date.now();
        try { c.close({ force: true }); } catch {}
        if (isTooManyConnections(e)) {
          // Some providers (e.g. TorBox Pro NNTP) report over-limit connections with
          // 482 ("482 too many connections for your user") instead of 502. Treat it as
          // a connection-cap shrink rather than an auth rejection so existing live lines
          // stay healthy and work-stealing stays enabled.
          this._markCapHit(e);
        } else if (e && /auth failed/i.test(String(e.message || ''))) {
          const authLost = /48[012]/.test(String(e.message || ''));
          // Login itself got 480. That is the same full account as a STAT 480.
          // Say it once per quiet window, then stop opening sockets. _markAuthCap
          // dedups inside the window; a 480 after the window starts a new one.
          // Gating on the old "announced" flag left every later login-480 with
          // no quiet window at all, so this account was dialed again and again.
          if (authLost) {
            this._markAuthCap();
          } else {
            const authLine = `${(this.opts && this.opts.host) || 'usenet'}: ${e.message}`;
            debug.fail('buffer', authLine);
            debug.issue(`login refused — reason: ${authLine}`);
            story.noteOpen(`login refused — reason: ${authLine}`);
          }
        } else {
          // A line that never opened (DNS, TCP refused, TLS, 8s connect timeout) used
          // to fail silently: the account showed "0/0 busy (N waiting)" with no reason.
          // debug.fail dedups the same text for 60s, so a dead provider is one line.
          const host = (this.opts && this.opts.host) || 'usenet';
          const why = String((e && e.message) || e || 'unknown error').replace(/[\r\n]+/g, ' ').slice(0, 160);
          const open = (this.conns || []).filter((x) => x && x.alive).length;
          const line = open > 0
            ? `${host}: could not open another line — ${why} (${open} still open)`
            : `${host}: could not open a line — ${why} — treating the account as down for ${Math.round((this.opts.reconnectBackoffMs || 60000) / 1000)}s, probing every ${Math.round((this.opts.reconnectProbeMs || 8000) / 1000)}s`;
          debug.fail('buffer', line);
          debug.issue(`provider unreachable — reason: ${line}`);
          story.noteOpen(`provider unreachable — reason: ${line}`);
        }
        // If every attempt failed and nothing is live, queued work can never run — fail it.
        if (this.connecting === 0 && this.conns.length === 0 && this.queue.length) {
          const q = this.queue; this.queue = [];
          for (const t of q) { if (typeof t.cleanupAbort === 'function') t.cleanupAbort(); t.reject(e); }
        } else {
          this._pump();
        }
      });
    }
  }

  _priorityRank(priority) {
    return ({ startup: 0, seek: 0, playback: 1, health: 2, readAhead: 3, background: 4 })[priority] ?? 1;
  }

  // Run fn(conn) on a free connection; queue by priority if all busy.
  run(fn, priority = 'playback', opts = {}) {
    return new Promise((resolve, reject) => {
      const signal = opts.signal;
      if (signalAborted(signal)) return reject(abortError());
      const task = { fn, resolve, reject, priority, signal, at: Date.now(), viewer: opts.viewer ? String(opts.viewer) : '', stealable: opts.stealable === true, msgId: opts.msgId || '' };
      task.cleanupAbort = addAbortListener(signal, () => {
        const idx = this.queue.indexOf(task);
        if (idx !== -1) {
          this.queue.splice(idx, 1);
          task.cleanupAbort();
          reject(abortError());
        }
      });
      this.queue.push(task);
      this._pump();
      // Nothing here to run it? An idle line on another account has no event of its own to wake it.
      if (task.stealable && this.household && typeof this.household.nudgeIdle === 'function' && this.immediateRoom() < 0) {
        this.household.nudgeIdle(this);
      }
    });
  }

  // True if any queued (non-aborted) task is active-player work — startup/seek/playback (rank
   // ≤ playback). Such work bypasses the read-ahead connection reserve and may use the whole pool.
  _hasActivePlayerWorkQueued() {
    const playbackRank = this._priorityRank('playback');
    for (const t of this.queue) {
      if (signalAborted(t.signal)) continue;
      if (this._priorityRank(t.priority) <= playbackRank) return true;
    }
    return false;
  }

  _shiftTask() {
    while (this.queue.length) {
      if (this.queue.length <= 1) {
        const task = this.queue.shift();
        if (signalAborted(task.signal)) {
          if (typeof task.cleanupAbort === 'function') task.cleanupAbort();
          task.reject(abortError());
          continue;
        }
        return task;
      }
      let best = 0, rank = this._priorityRank(this.queue[0].priority);
      for (let i = 1; i < this.queue.length; i++) {
        const r = this._priorityRank(this.queue[i].priority);
        if (r < rank) { best = i; rank = r; }
      }
      const task = this.queue.splice(best, 1)[0];
      if (signalAborted(task.signal)) {
        if (typeof task.cleanupAbort === 'function') task.cleanupAbort();
        task.reject(abortError());
        continue;
      }
      return task;
    }
    return null;
  }

  _pump() {
    this._purgeAborted();
    this._pumpNow();
    this._watchParked();
    this._watchStuck();
  }

  // A cancelled task must leave the queue and settle. The share-aware pickers skip aborted entries
  // without removing them, so one whose listener was gone sat there for good: it inflated
  // "waiting" (routing pushed work off the big account), and a reader that joined its fetch hung.
  _purgeAborted() {
    if (!this.queue.length) return;
    for (let i = this.queue.length - 1; i >= 0; i--) {
      const t = this.queue[i];
      if (!signalAborted(t.signal)) continue;
      this.queue.splice(i, 1);
      if (typeof t.cleanupAbort === 'function') t.cleanupAbort();
      try { t.reject(abortError()); } catch {}
    }
  }

  // Put a task back after its line failed. _launch removed its abort listener, so re-arm it:
  // without one, a seek that cancels it while it waits left it in the queue forever.
  _requeue(task) {
    if (signalAborted(task.signal)) { task.reject(abortError()); return; }
    task.cleanupAbort = addAbortListener(task.signal, () => {
      const idx = this.queue.indexOf(task);
      if (idx !== -1) {
        this.queue.splice(idx, 1);
        task.cleanupAbort();
        task.reject(abortError());
      }
    });
    this.queue.push(task);
  }

  // Queues are per account, but an article is the same on every account. A line that is open and
  // idle here takes eligible waiting work from another account's queue instead of sitting idle
  // while a viewer's early piece waits behind lines that belong to somebody else (simulation:
  // a 1080p viewer never started in 30s with 20+ idle lines in the house).
  _stealIdle() {
    if (!stealingEnabled()) return;
    if (this.closed || !this.household || typeof this.household.stealFor !== 'function') return;
    const sharesOn = !!(this.household.viewerSharesActive && this.household.viewerSharesActive());
    const playbackReserve = this.opts.playbackReserve != null ? this.opts.playbackReserve : (this.size >= 4 ? 2 : 1);
    const reserve = sharesOn ? 0 : Math.max(0, Math.min(playbackReserve, this.size - 1));
    for (const c of this.conns) {
      if (!c.alive || this.busy.has(c)) continue;
      const idleNow = this.conns.reduce((n, x) => n + ((x.alive && !this.busy.has(x)) ? 1 : 0), 0);
      const task = this.household.stealFor(this, c, { lowAllowed: idleNow > reserve });
      if (!task) return;
      this._launch(c, task);
    }
  }

  // Idle open lines minus work already queued here: above 0, a new piece starts without waiting.
  immediateRoom() {
    let idle = 0;
    for (const c of this.conns) if (c.alive && !this.busy.has(c)) idle++;
    return idle - this.queue.length;
  }

  // Viewer-aware immediate room under active viewer shares: counts ONLY idle lines that this
  // specific `(viewer, priority)` task is actually permitted to run on (so another viewer's idle
  // held lines on a fast provider do not lure read-ahead into a blocked queue; 9th Audit #9).
  immediateRoomFor(viewer, priority = 'playback', snap = null) {
    if (!viewer || !this.household || !this.household.viewerSharesActive()) return this.immediateRoom();
    const s = snap || this.household._snapshotViewerState();
    const probe = { viewer: String(viewer), priority };
    let usableIdle = 0;
    for (const c of this.conns) {
      if (!c.alive || this.busy.has(c)) continue;
      if (this.household.viewerTaskMayUse(this, c, probe, s)) usableIdle++;
    }
    const wantRank = this._priorityRank(priority);
    let competing = 0;
    for (const t of this.queue) {
      if (signalAborted(t.signal)) continue;
      if (t.viewer === probe.viewer || this._priorityRank(t.priority) <= wantRank) competing++;
    }
    return usableIdle - competing;
  }

  // What is waiting here and how many lines sit idle. "Picture" = startup/seek/playback work the
  // player is blocked on; everything else (read-ahead, health, background) can wait.
  _queueDetail(now = Date.now()) {
    const pictureRank = this._priorityRank('playback');
    let picture = 0, low = 0, oldestPictureMs = 0;
    for (const t of this.queue) {
      if (signalAborted(t.signal)) continue;
      if (this._priorityRank(t.priority) <= pictureRank) {
        picture++;
        oldestPictureMs = Math.max(oldestPictureMs, now - (t.at || now));
      } else low++;
    }
    let idle = 0;
    for (const c of this.conns) if (c.alive && !this.busy.has(c)) idle++;
    return { picture, low, oldestPictureMs, idle };
  }

  // _pumpNow only runs on events. Lines open and idle with work queued has no event coming (the
  // parked watcher only covers ZERO lines), so a picture piece could wait for the player's own
  // 30s timeout beside a free socket. While that state holds, re-check twice a second and hand
  // picture work to an idle line no matter whose share it is. Read-ahead is left to the share rules.
  _watchStuck() {
    const d = this.closed ? null : this._queueDetail();
    if (!d || d.idle <= 0 || d.picture + d.low <= 0) {
      if (this._stuckTimer) { clearTimeout(this._stuckTimer); this._stuckTimer = null; }
      return;
    }
    if (this._stuckTimer) return;
    this._stuckTimer = setTimeout(() => {
      this._stuckTimer = null;
      if (this.closed) return;
      try { this._rescueStuck(); this._pump(); } catch {}
    }, STUCK_CHECK_MS);
    if (this._stuckTimer.unref) this._stuckTimer.unref();
  }

  _rescueStuck() {
    const now = Date.now();
    const d = this._queueDetail(now);
    if (d.idle > 0 && (d.picture <= 0 || d.oldestPictureMs < STUCK_PICTURE_MS)) {
      this._lendIdle(now);
      return;
    }
    if (d.idle <= 0 || d.picture <= 0 || d.oldestPictureMs < STUCK_PICTURE_MS) return;
    this.stuckRescues = (this.stuckRescues || 0) + 1;
    if (now - (this._stuckLoggedAt || 0) >= STUCK_LOG_EVERY_MS) {
      this._stuckLoggedAt = now;
      const host = (this.opts && this.opts.host) || 'usenet';
      const why = `${host}: ${d.picture} picture request(s) waited ${(d.oldestPictureMs / 1000).toFixed(1)}s beside ${d.idle} idle line(s) — handing them to the idle line`;
      debug.fail('buffer', why);
      debug.issue(`dispatch stuck — reason: ${why}`);
    }
    this._dispatchStarved();
  }

  // Lend an idle line. A viewer's lines are theirs for the picture, but a line that has sat idle
  // beside another viewer's read-ahead for LEND_IDLE_MS helps nobody: Unraid 20:01:49 showed
  // "news-us 0/4 busy (10 waiting, 4 idle beside waiting work)" and that viewer's stream timed out.
  // Only when the line's owner has no picture piece waiting, and never the account's last idle
  // line, so the owner's next piece still finds a line (a borrowed one frees in one article).
  _lendIdle(now = Date.now()) {
    const hh = this.household;
    if (!lendingEnabled()) return;
    if (!hh || typeof hh.viewerSharesActive !== 'function' || !hh.viewerSharesActive()) return;
    let idle = this.conns.filter((c) => c.alive && !this.busy.has(c));
    let lent = 0;
    while (idle.length > 1 && this.queue.length) {
      let best = -1;
      for (let i = 0; i < this.queue.length; i++) {
        const t = this.queue[i];
        if (signalAborted(t.signal)) continue;
        if (now - (t.at || now) < LEND_IDLE_MS) continue;
        if (best < 0 || this._priorityRank(t.priority) < this._priorityRank(this.queue[best].priority)) best = i;
      }
      if (best < 0) break;
      const lineIdx = idle.findIndex((c) => !c.owner || typeof hh._ownerWaiting !== 'function' || !hh._ownerWaiting(c.owner));
      if (lineIdx < 0) break;
      const c = idle.splice(lineIdx, 1)[0];
      const task = this.queue.splice(best, 1)[0];
      if (typeof task.cleanupAbort === 'function') task.cleanupAbort();
      this._launch(c, task);
      lent++;
    }
    if (lent) this.linesLent = (this.linesLent || 0) + lent;
  }

  // _pumpNow only runs on events: a task finishing, a socket connecting, the quiet-window
  // wake. Work queued while NO line is open and nothing is dialing (probe throttle, a cap hit
  // that closed the last line, a "stay on a live line" piece whose line then went away) has no
  // event coming — it sat as "0 open · 24 queued" for hours and that account was never used
  // again, because the load-sort routes new work to the less-loaded peers. Re-pump on the
  // probe cadence until a line is open or the queue is empty.
  _watchParked() {
    this._watchDialing();
    const parked = !this.closed && this.queue.length > 0 && this.conns.length === 0 && this.connecting === 0;
    if (!parked) {
      if (this._parkedWakeTimer) { clearTimeout(this._parkedWakeTimer); this._parkedWakeTimer = null; }
      return;
    }
    if (this._parkedWakeTimer) return;
    const ms = Math.max(50, this.opts.reconnectProbeMs || 8000);
    this._parkedWakeTimer = setTimeout(() => {
      this._parkedWakeTimer = null;
      if (!this.closed) { try { this._pump(); } catch {} }
    }, ms);
    if (this._parkedWakeTimer.unref) this._parkedWakeTimer.unref();
  }

  // Work queued here while NO line is open and logins are still dialing waits for those logins (a
  // slow provider takes many seconds), and nothing told the idle lines on other accounts: stealing
  // ran only when work was queued or when the THIEF pumped. Unraid 08:29: "news-us 0/4 busy;
  // newshosting 0/0 busy (2 waiting, 1 dialing)" — the picture froze beside 4 idle lines. While
  // that holds, ask the other accounts' idle lines to take it, on the stuck-check cadence.
  _watchDialing() {
    const dialing = !this.closed && this.queue.length > 0 && this.connecting > 0
      && !this.conns.some((c) => c.alive);
    if (!dialing) {
      if (this._dialingTimer) { clearTimeout(this._dialingTimer); this._dialingTimer = null; }
      return;
    }
    if (this._dialingTimer) return;
    this._dialingTimer = setTimeout(() => {
      this._dialingTimer = null;
      if (this.closed) return;
      try {
        if (this.household && typeof this.household.nudgeIdle === 'function') this.household.nudgeIdle(this);
      } catch {}
      this._watchDialing();
    }, STUCK_CHECK_MS);
    if (this._dialingTimer.unref) this._dialingTimer.unref();
  }

  _pumpNow() {
    // Cull FIRST: dead sockets and long-idle ones (NAT/provider silently drops idle NNTP
    // connections — writing into one hangs until the command timeout). Culling before the
    // _ensure accounting also guarantees dead conns never block reconnection.
    const now = Date.now();
    const idleMs = this.opts.idleRecycleMs || IDLE_RECYCLE_MS;
    this.conns = this.conns.filter((c) => {
      if (!c.alive) return false;
      // During the quiet window an idle line is still a good login. Closing it
      // would force a new AUTH, and that AUTH is what gets the next 480.
      if (!this.busy.has(c) && !this.refusingNewLogins() && now - c.lastUsed > idleMs) { c.close(); return false; }
      return true;
    });
    if (this.queue.length && this.conns.length === 0 && this.connecting === 0 && this.down()) {
      this._ensure(this._openLimit()); // give the breaker a throttled half-open probe before failing work over
      if (this.connecting > 0) return; // probing — its resolve (recovered) / reject (still down) re-pumps
      const q = this.queue; this.queue = [];
      const err = this.lastErr || new Error('provider temporarily unavailable');
      for (const t of q) { if (typeof t.cleanupAbort === 'function') t.cleanupAbort(); t.reject(err); }
      return;
    }
    // A 480 burst just closed the last line on this account. down() is false
    // (no connect failed) and _ensure will not dial during the quiet window, so
    // the articles waiting here have no line to run on. Read-ahead parked like
    // this kept its segments "in flight" for two minutes: the buffer stopped
    // growing past them and the player paid a fresh fetch for each one. Hand
    // the work to a peer now; a solo account waits for the wake timer instead.
    if (this.queue.length && this.conns.length === 0 && this.connecting === 0 && this.refusingNewLogins()) {
      if (!this._peerCanTakeOver()) return;
      const q = this.queue; this.queue = [];
      const host = (this.opts && this.opts.host) || 'usenet';
      const err = new Error(`${host} refused a new login and has no line open`);
      err.code = 'NNTP_AUTH_LOST';
      for (const t of q) { if (typeof t.cleanupAbort === 'function') t.cleanupAbort(); t.reject(err); }
      return;
    }
    // A movie follows Streaming settings, not the account maximum. One title
    // used to dial every line the plan allows (50 on Eweka, 40 on the next
    // account) because any queued article grew the pool to this.size.
    const limit = this._openLimit();
    if (this._playbackCap() && this.conns.length > limit) {
      // Drop extra idle lines, but keep a watcher's reserved lines until the
      // expand lines are gone. Closing their 4 is how the next piece got stuck.
      const idle = this.conns.filter((c) => c.alive && !this.busy.has(c));
      idle.sort((a, b) => (a.hold === b.hold) ? 0 : (a.hold ? 1 : -1));
      for (const c of idle) {
        if (this.conns.filter((x) => x.alive).length <= limit) break;
        try { c.close(); } catch {}
        c.alive = false;
      }
      this.conns = this.conns.filter((c) => c.alive);
    }
    const ceiling = this._playbackCap() ? limit : this.size;
    const sharesOn = !!(this.household && this.household.viewerSharesActive());
    if (sharesOn) this.household.holdViewerLines();
    // One queued article is one login. The admin share is the ceiling once that
    // many articles are actually waiting — not a reason to AUTH 12 sockets for
    // a single STAT. Opening the whole share on the first command is what made
    // Easynews and Eweka answer 480 before the movie had started.
    let pending = 0;
    // "Stay on a live line" only means something while a line is live. Once the last one is
    // gone (idle cull, its own 480) the piece is ordinary pending work again, or it never dials.
    const anyLive = this.hasLiveSocket();
    for (const t of this.queue) {
      if (!anyLive) t.stayOnLive = false;
      if (!signalAborted(t.signal) && !t.stayOnLive) pending++;
    }
    const openNow = this.conns.length + this.connecting;
    if (sharesOn) {
      // Open each watcher's reserved lines, plus expand lines only when that
      // viewer's read-ahead is actually waiting. One viewer's queue must not
      // dial the whole plan.
      const want = this.household.viewerOpenWant();
      const householdOpen = typeof this.householdOpen === 'function' ? this.householdOpen() : openNow;
      if (householdOpen < want) this._ensure(Math.min(ceiling, openNow + (want - householdOpen)));
      // Failover parks pieces on accounts that have no line. The house being at its target does
      // not help them: only a line on THIS account can run its queue.
      else if (pending && openNow === 0 && ceiling > 0) this._ensure(1);
    } else {
      const need = Math.min(ceiling, Math.max(openNow, pending));
      if (pending && openNow < need) this._ensure(need);
    }
    // Active-player connection reserve: read-ahead/background must NEVER occupy the last
    // `reserve` idle connections. Otherwise read-ahead (up to maxConnPerStream) saturates the
    // pool and the next-needed PLAYBACK segment waits for a read-ahead fetch to finish to get a
    // connection — a multi-second head-of-line stall (the "plays fine then buffers after a couple
    // minutes" bug: the startup/seek burst fills the buffer, then every stall drains it). The pool
    // already prioritises the QUEUE, but priority can't preempt an in-flight fetch — only a free
    // connection can. Startup/seek/playback bypass the reserve and may use every connection; see
    // docs-streaming-performance.md ("read-ahead must never outrank bytes needed by the player").
    const playbackReserve = this.opts.playbackReserve != null
      ? this.opts.playbackReserve
      : (this.size >= 4 ? 2 : 1);
    const reserve = sharesOn ? 0 : Math.max(0, Math.min(playbackReserve, this.size - 1));
    for (const c of this.conns) {
      if (!this.queue.length) break;
      if (this.busy.has(c) || !c.alive) continue;
      // Hold the reserved connections idle for the active player unless the highest-priority
      // queued work IS active-player work (startup/seek/playback), which may use the whole pool.
      // Per-viewer shares replace this house-wide spare: each watcher keeps their own 4.
      if (reserve > 0 && !this._hasActivePlayerWorkQueued()) {
        const idleFree = this.conns.reduce((n, x) => n + ((x.alive && !this.busy.has(x)) ? 1 : 0), 0);
        const alive = this.conns.reduce((n, x) => n + (x.alive ? 1 : 0), 0);
        // Keep the spare sockets idle for the player. If every socket is inside
        // that spare, the article would wait forever — do the work instead.
        if (idleFree <= reserve && idleFree < alive) break;
      }
      const task = sharesOn
        ? ((this.household && typeof this.household.stealAgedOwnerTask === 'function' && this.household.stealAgedOwnerTask(this, c)) || this._shiftTaskFor(c))
        : this._shiftTask();
      if (!task) continue;
      if (typeof task.cleanupAbort === 'function') task.cleanupAbort();
      this._launch(c, task);
    }
    if (sharesOn && this.queue.length) this._dispatchStarved();
    this._stealIdle();
    // Opt-in NNTP pipelining (TRIBOON_NNTP_PIPELINE=2..4, default off): stack ADDITIONAL low-lane
    // (readAhead/background) fetches onto connections already running ONLY low-lane work, up to
    // `depth` in flight per socket. NNTP answers strictly in order (the connection's waiter FIFO
    // maps responses back), and keeping the socket's request queue non-empty hides one RTT per
    // article (the SABnzbd 5.0.4 / nzbfast tactic). Startup/seek/playback/health NEVER share a
    // socket: a pipelined queue would park the player's bytes behind a read-ahead transfer
    // (head-of-line), so high lanes keep the one-command-per-connection contract and the idle
    // dispatch above. This pass consumes no idle connections at all, so the playback reserve is
    // untouched — it only raises throughput on sockets read-ahead already owns.
    // The stacking pass stands down ENTIRELY while any above-low work (startup/seek/playback/
    // health) is queued: those tasks are waiting for a socket to fully drain, and stacking more
    // read-ahead onto a draining socket would park them behind it — the exact priority inversion
    // the lanes exist to prevent.
    const depth = this._pipelineDepth();
    if (depth > 1 && !this._hasAboveLowQueued()) {
      const pipeSnap = this.household && this.household.viewerSharesActive() ? this.household._snapshotViewerState() : null;
      for (const c of this.conns) {
        if (!this.queue.length) break;
        if (!c.alive || c.hold) continue;
        const st = this.inflight.get(c);
        if (!st || !st.lowOnly) continue;
        while (st.n < depth && this.queue.length) {
          const task = this._shiftLowTask(c, pipeSnap);
          if (!task) break;
          if (typeof task.cleanupAbort === 'function') task.cleanupAbort();
          this._launch(c, task);
        }
      }
    }
  }

  // Viewer shares pick WHO gets a line first; they must never leave a line idle while work
  // waits on this same account. With every watcher's piece refused somewhere (a share full on
  // another account, an owner "waiting" on a different queue), Unraid sat at 13 open, 0 busy,
  // 24 waiting and the picture paid 24s. Only picture work (startup/seek/playback) is rescued:
  // read-ahead staying off reserved lines is the share contract, and it can wait.
  _dispatchStarved() {
    const pictureRank = this._priorityRank('playback');
    for (const c of this.conns) {
      if (!c.alive || this.busy.has(c)) continue;
      let best = -1, rank = Infinity;
      for (let i = 0; i < this.queue.length; i++) {
        const t = this.queue[i];
        if (signalAborted(t.signal)) continue;
        const r = this._priorityRank(t.priority);
        if (r <= pictureRank && r < rank) { best = i; rank = r; }
      }
      if (best < 0) return;
      const task = this.queue.splice(best, 1)[0];
      if (typeof task.cleanupAbort === 'function') task.cleanupAbort();
      this._launch(c, task);
    }
  }

  _hasAboveLowQueued() {
    const lowRank = this._priorityRank('readAhead');
    for (const t of this.queue) {
      if (signalAborted(t.signal)) continue;
      if (this._priorityRank(t.priority) < lowRank) return true;
    }
    return false;
  }

  // Highest-priority queued task this socket is allowed to run. A watcher's
  // reserved line skips everyone else's work instead of making them wait.
  _shiftTaskFor(conn) {
    const snap = this.household && this.household.viewerSharesActive() ? this.household._snapshotViewerState() : null;
    let best = -1;
    let rank = Infinity;
    for (let i = 0; i < this.queue.length; i++) {
      const t = this.queue[i];
      if (signalAborted(t.signal)) continue;
      if (this.household && !this.household.viewerTaskMayUse(this, conn, t, snap)) continue;
      const r = this._priorityRank(t.priority);
      if (r < rank) { best = i; rank = r; }
    }
    if (best < 0) return null;
    const task = this.queue.splice(best, 1)[0];
    if (signalAborted(task.signal)) {
      if (typeof task.cleanupAbort === 'function') task.cleanupAbort();
      task.reject(abortError());
      return this._shiftTaskFor(conn);
    }
    return task;
  }

  // Run one task on a connection with in-flight bookkeeping. `busy` keeps meaning "has ≥1
  // in-flight command" (idle/cull/reserve checks are unchanged); `inflight` carries the count and
  // whether every command on the socket is low-lane (the only mix pipelining may stack onto).
  _launch(c, task) {
    if (task.viewer && this.household && this.household.viewerSharesActive()) {
      if (!c.owner) c.owner = task.viewer;
      if (c.owner === task.viewer) {
        const lines = this.household._viewerShares.get(task.viewer) || 0;
        const reserve = Math.min(VIEWER_LINE_RESERVE, lines);
        const held = this.household._ownedBy(task.viewer).filter((row) => row.c.hold).length;
        const playback = this._priorityRank(task.priority) <= this._priorityRank('playback');
        if (playback && !c.hold && held < reserve) c.hold = true;
        // A reserved line borrowed by its own watcher's read-ahead stays reserved.
        if (!playback && held > reserve) c.hold = false;
      }
    }
    const low = this._priorityRank(task.priority) >= this._priorityRank('readAhead');
    const st = this.inflight.get(c) || { n: 0, lowOnly: true };
    st.n++;
    if (!low) st.lowOnly = false;
    this.inflight.set(c, st);
    this.busy.add(c);
    task.fn(c)
      .then(task.resolve, (e) => {
        // An NNTP status reply (e.code = '430' etc.) is a real answer — pass it through.
        // A connection-level failure (timeout/closed/reset) gets ONE retry on a fresh
        // connection so a single dead socket can't sink a whole mount.
        if (e && e.code === 'NNTP_AUTH_LOST') this.noteAuthLost(c);
        if (!isAbortError(e) && !task.retried && !(e && e.noRetry) && !isCorruptArticle(e) && !/^\d{3}$/.test(String(e && e.code || ''))) {
          // One dead socket must not sink a solo-provider mount. With a second provider ready,
          // leave immediately so the stall window is paid once, on the next host — not twice here.
          if (e && e.code === 'NNTP_STALL' && this.preferPeerFailover) task.reject(e);
          // The piece was on a line the provider just forgot. Another line is
          // already signed in. Move the piece there (bounded to avoid cascading across all sockets).
          else if (e && e.code === 'NNTP_AUTH_LOST' && this.hasLiveSocket() && (task.authMoves || 0) < 2) {
            task.authMoves = (task.authMoves || 0) + 1;
            task.stayOnLive = true;
            this._requeue(task);
          }
          // A brand-new socket that 480s never finished a command. Logging in
          // again on the same account is a second strike, not a retry.
          // Once the account is quiet, only a peer that can still take the piece
          // gets it. If that peer also said no, do not open a login on either.
          else if (e && e.code === 'NNTP_AUTH_LOST' && this._peerCanTakeOver()
              && (!(c && c.served) || this.authBroken() || this.authCapped || this.refusingNewLogins())) task.reject(e);
          else if (e && e.code === 'NNTP_AUTH_LOST' && this.refusingNewLogins()) task.reject(e);
          else { task.retried = true; task.stayOnLive = false; this._requeue(task); }
        } else task.reject(e);
      })
      .finally(() => {
        const cur = this.inflight.get(c);
        if (cur && --cur.n <= 0) {
          this.inflight.delete(c);
          this.busy.delete(c);
          if (this.household && typeof this.household._maybeMigrateSlowIdle === 'function') {
            try { this.household._maybeMigrateSlowIdle(this, c); } catch {}
          }
        }
        this._pump();
      });
  }

  // Lowest-rank low-lane task (readAhead/background) for the pipelining pass. Aborted entries are
  // left in place for _shiftTask's normal cleanup path.
  _shiftLowTask(conn, snap = null) {
    const lowRank = this._priorityRank('readAhead');
    let best = -1, rank = Infinity;
    for (let i = 0; i < this.queue.length; i++) {
      const t = this.queue[i];
      if (signalAborted(t.signal)) continue;
      const r = this._priorityRank(t.priority);
      if (r >= lowRank && r < rank) {
        if (conn && this.household && this.household.viewerSharesActive()
            && !this.household.viewerTaskMayUse(this, conn, t, snap, { pipelining: true })) continue;
        best = i;
        rank = r;
      }
    }
    return best === -1 ? null : this.queue.splice(best, 1)[0];
  }

  // 0 is tests and tools only: they may use the pool size they passed in.
  // A real server always sets a positive cap (one viewer's admin share).
  // That cap is the household total for every usenet account together.
  _playbackCap() {
    if (typeof this.playbackOpenCap !== 'function') return 0;
    const n = Number(this.playbackOpenCap());
    return Number.isFinite(n) && n > 0 ? n : 0;
  }

  // Lines this account may hold under the household cap once the other accounts' lines are
  // counted. No floor — the routing sort uses this to put a "no room, no line" account behind
  // one that already has a login up.
  _roomForNewLine() {
    const cap = this._playbackCap();
    if (!cap) return this.size;
    const open = typeof this.householdOpen === 'function'
      ? this.householdOpen()
      : (this.conns.length + this.connecting);
    const others = Math.max(0, open - this.conns.length - this.connecting);
    return Math.min(this.size, Math.max(0, cap - others));
  }

  _hasPendingWork() {
    for (const t of this.queue) if (!signalAborted(t.signal)) return true;
    return false;
  }

  _openLimit() {
    let room = this._roomForNewLine();
    // The whole household share is held by OTHER accounts' lines (at boot that is the one warm
    // login) while this account has real work queued and no line of its own. Nothing ever
    // closes a peer's idle line on this account's behalf, so the work parked forever — Now
    // Watching read "0 open · 24 queued" for hours. Allow ONE line while the work lasts; the
    // over-share cull in _pumpNow drops it again once the queue is empty, and the peer's idle
    // line goes the same way, so the single login simply moves to the account that needs it.
    if (room === 0 && this._playbackCap() && this.conns.length <= 1 && this._hasPendingWork()) room = 1;
    return room;
  }

  _pipelineDepth() {
    const v = this.opts.pipelineDepth != null
      ? +this.opts.pipelineDepth
      : parseInt(process.env.TRIBOON_NNTP_PIPELINE || '0', 10);
    return Number.isFinite(v) && v > 1 ? Math.min(4, v) : 0;
  }

  stat(msgId, priority = 'health', opts = {}) {
    if (this.statChecksPaused()) return Promise.reject(this._statPausedError());
    return this.run(async (c) => {
      // Queued before the pause began: answer at once on the line already handed out.
      if (this.statChecksPaused()) throw this._statPausedError();
      try {
        const ok = await c.stat(msgId, opts);
        this.statDesyncRun = 0;
        return ok;
      } catch (e) {
        if (e && e.code === 'NNTP_DESYNC') {
          if (this._noteStatDesync(e) || this.statChecksPaused()) throw this._statPausedError();
        } else if (/^\d{3}$/.test(String(e && e.code || ''))) this.statDesyncRun = 0;
        throw e;
      }
    }, priority, opts);
  }
  body(msgId, priority = 'playback', opts = {}) {
    return this.run(async (c) => {
      const t0 = Date.now();
      const buf = await c.body(msgId, opts);
      const dt = Math.max(1, Date.now() - t0);
      this.ewmaMs = this.ewmaMs > 0 ? (this.ewmaMs * 0.8 + dt * 0.2) : dt;
      if (this.meter) this.meter.note(buf && buf.length, this.busy.size);
      // Judge the bytes HERE, on the account that fetched them. A copy fetched by an idle line of
      // another account (a steal) that fails the check must go back to its owner and be tried there,
      // not be blamed on the owner and tip two accounts into "corrupt on every provider".
      if (typeof opts.verify === 'function') {
        const v = opts.verify(buf, this);
        if (!v || v === 'misplaced') {
          // 'misplaced' = a good article for ANOTHER slot. Providers whose 222 reply names no
          // message-id slip past the NNTP_DESYNC check, so an out-of-step line kept handing out its
          // neighbours' articles. Drop that line; a CRC-bad copy leaves the socket alone.
          if (v === 'misplaced' && c) { c.alive = false; try { c.sock.destroy(); } catch {} }
          throw corruptArticleError(this, msgId);
        }
      }
      return buf;
    }, priority, { ...opts, stealable: true, msgId });
  }
  // Circuit breaker: a provider with zero live connections and a connect failure in the last
  // 60s is "down" — multi-provider routing deprioritizes it instead of paying the failure on
  // EVERY article. It self-heals: after 60s (or one successful connect) it's back in rotation.
  down() {
    const backoffMs = this.opts.reconnectBackoffMs || 60000;
    return this.conns.length === 0 && !!this.lastConnectFailAt && Date.now() - this.lastConnectFailAt < backoffMs;
  }
  // Instantaneous connection snapshot for the admin Activity screen. Never includes credentials —
  // only the host and live counts. inUse = connections actively running a command right now.
  stats() {
    const d = this._queueDetail();
    return {
      host: String(this.opts.host || ''),
      inUse: this.busy.size,
      open: this.conns.length,
      connecting: this.connecting,
      size: this.size,
      queued: this.queue.length,
      pictureWaiting: d.picture,
      lowWaiting: d.low,
      oldestPictureMs: d.oldestPictureMs,
      idle: d.idle,
      stuckRescues: this.stuckRescues || 0,
      down: this.down(),
      authBroken: this.authBroken(),
      noLogin: !!this.noLogin,
      quiet: this.refusingNewLogins(),
      backup: this.isBackup(),
    };
  }
  // "Backup only" account (Settings → Usenet providers). Never dialed while a primary can take the
  // piece; it takes over when every primary is down, refusing logins, or has no clean copy.
  isBackup() {
    return this.opts.backup === true;
  }
  // Admin speed test only (S3-1): log out every logged-in line with no command in flight, so the
  // test can use this account's slots. Releases nothing while anything uses or waits for the
  // account. Each line gets QUIT; one the provider never closes is destroyed after graceMs, so the
  // caller's wait is bounded. The pool stays open and dials again on the next piece of work.
  // In a quiet window (a 480 burst: new logins are refused) the kept lines are the only ones this
  // account can have, so nothing is released and the speed test behaves as before (review R6).
  releaseIdle({ graceMs = 2000 } = {}) {
    if (this.closed || this.busy.size || this.connecting || this.queue.length || this.refusingNewLogins()) return Promise.resolve(0);
    const idle = this.conns.filter((c) => !this.busy.has(c) && !this.inflight.has(c));
    if (!idle.length) return Promise.resolve(0);
    this.conns = this.conns.filter((c) => !idle.includes(c));
    return Promise.all(idle.map((c) => new Promise((resolve) => {
      const sock = c.sock;
      try { c.close(); } catch {}
      if (!sock || sock.destroyed) return resolve();
      const timer = setTimeout(() => { try { sock.destroy(); } catch {} resolve(); }, Math.max(0, Number(graceMs) || 0));
      sock.once('close', () => { clearTimeout(timer); resolve(); });
    }))).then(() => idle.length);
  }
  close() {
    this.closed = true;
    if (this._quietWakeTimer) { clearTimeout(this._quietWakeTimer); this._quietWakeTimer = null; }
    if (this._parkedWakeTimer) { clearTimeout(this._parkedWakeTimer); this._parkedWakeTimer = null; }
    if (this._dialingTimer) { clearTimeout(this._dialingTimer); this._dialingTimer = null; }
    if (this._stuckTimer) { clearInterval(this._stuckTimer); this._stuckTimer = null; }
    if (this.queue && this.queue.length) {
      const pending = this.queue.splice(0, this.queue.length);
      for (const t of pending) {
        if (t && typeof t.cleanupAbort === 'function') { try { t.cleanupAbort(); } catch {} }
        else if (t && t.signal && t.onAbort) { try { t.signal.removeEventListener('abort', t.onAbort); } catch {} }
        if (t && typeof t.reject === 'function') {
          try { t.reject(new Error('NNTP pool closed')); } catch {}
        }
      }
    }
    for (const c of this._connectingConns) c.close({ force: true });
    this._connectingConns.clear();
    for (const c of this.conns) c.close({ force: true });
    this.conns = [];
  }
}

// Multi-provider pool with per-article failover: a 430 (or dead connection) on one provider
// transparently retries the next, in configured order. Single-opts construction keeps the
// Phase 0 signature working.
class NntpPool {
  constructor(optsOrList, size = 8) {
    const list = Array.isArray(optsOrList) ? optsOrList : [optsOrList];
    // Each provider honors its own connection limit (falls back to the pool default).
    this.providers = list.map((o) => new ProviderPool(o, o.connections || size));
    this.opts = list[0];
    this.size = size;
    this.missCache = new ArticleMissCache();
    this.meter = new TransferMeter();
    const preferPeerFailover = this.providers.length > 1;
    const self = this;
    this._viewerShares = new Map();
    for (const p of this.providers) {
      p.household = this;
      p.preferPeerFailover = preferPeerFailover;
      p.meter = this.meter;
      // A peer can take the piece when it is not in the two-minute quiet window,
      // or when it still has a line that is already logged in.
      p.peerCanTakeOver = () => self.providers.some((o) => {
        if (o === p) return false;
        if (typeof o.authBroken === 'function' && o.authBroken()) return false;
        if (typeof o.refusingNewLogins === 'function' && o.refusingNewLogins() && !o.hasLiveSocket()) return false;
        return true;
      });
    }
  }

  // One account, one socket, until a movie actually needs more. Warming every
  // provider at boot (4 + 2 + 2 + 2) left idle logins on Easynews and Eweka
  // before anyone pressed play. A single-provider pool can still warm `n`.
  warm(n = 1) {
    if (!this.providers.length) return;
    if (this.providers.length === 1) return this.providers[0].warm(n);
    // The one boot login goes to a primary. A backup-only account is not dialed until needed.
    const first = this.providers.find((p) => !p.isBackup()) || this.providers[0];
    first.warm(1);
  }

  // Each person who is watching keeps `lines` sockets. The first 4 are only
  // for their picture. Lines above 4 are the auto-expand share for read-ahead.
  // An empty list means nobody is watching, so the old house-wide spare applies.
  setViewerShares(list) {
    const next = new Map();
    for (const row of (Array.isArray(list) ? list : [])) {
      const id = row && row.id != null ? String(row.id) : '';
      const lines = Math.max(0, Math.floor(Number(row && row.lines) || 0));
      if (!id || !(lines > 0)) continue;
      next.set(id, lines);
    }
    this._viewerShares = next;
    if (!next.size) {
      for (const p of this.providers) {
        for (const c of p.conns || []) {
          if (c && !p.busy.has(c)) { c.owner = null; c.hold = false; }
        }
      }
    }
    for (const p of this.providers) {
      try { p._pump(); } catch {}
    }
  }

  viewerSharesActive() {
    return this._viewerShares instanceof Map && this._viewerShares.size > 0;
  }

  // An account that just queued work it cannot start now lets idle peers look at it.
  nudgeIdle(except) {
    if (!stealingEnabled()) return;
    for (const p of this.providers) {
      if (p === except || p.closed) continue;
      let idle = false;
      for (const c of p.conns) if (c.alive && !p.busy.has(c)) { idle = true; break; }
      if (idle) { try { p._stealIdle(); } catch {} }
    }
  }

  // Prevent cross-provider head-of-line starvation for a viewer: if `conn.owner` has an older
  // stealable task waiting >=400ms on another provider (e.g. a slower provider that shrank),
  // steal that earlier piece BEFORE fetching newer read-ahead for the same viewer on `thief` (9th Audit #9).
  stealAgedOwnerTask(thief, conn, minWaitMs = 400) {
    if (!stealingEnabled() || this.providers.length < 2 || !conn || !conn.owner) return null;
    if (thief.isBackup() || thief.authBroken() || thief.refusingNewLogins() || thief.down()) return null;
    const owner = conn.owner;
    const now = Date.now();
    // Never preempt local high-priority picture/startup/seek work queued on `thief` for this owner.
    const playbackRank = thief._priorityRank('playback');
    for (const lt of thief.queue) {
      if (!signalAborted(lt.signal) && lt.viewer === owner && thief._priorityRank(lt.priority) <= playbackRank) return null;
    }
    const snap = this.viewerSharesActive() ? this._snapshotViewerState() : null;
    let best = null, bestQ = null, bestIdx = -1, bestRank = Infinity, bestAt = Infinity;
    for (const q of this.providers) {
      if (q === thief || !q.queue.length) continue;
      for (let i = 0; i < q.queue.length; i++) {
        const t = q.queue[i];
        if (!t || t.viewer !== owner || !t.stealable || t.stolen || t.noSteal || signalAborted(t.signal)) continue;
        const at = t.at || now;
        if (now - at < minWaitMs) continue;
        if (t.msgId && this.missCache.has(thief, t.msgId)) continue;
        if (snap && !this.viewerTaskMayUse(thief, conn, t, snap)) continue;
        const r = q._priorityRank(t.priority);
        if (r < bestRank || (r === bestRank && at < bestAt)) { best = t; bestQ = q; bestIdx = i; bestRank = r; bestAt = at; }
      }
    }
    if (!best) return null;
    bestQ.queue.splice(bestIdx, 1);
    if (typeof best.cleanupAbort === 'function') best.cleanupAbort();
    best.stolen = true;
    const origin = bestQ;
    const finalReject = best.reject;
    best.reject = (e) => {
      if (!best.noSteal && !isAbortError(e) && !origin.closed && !signalAborted(best.signal)) {
        best.noSteal = true;
        best.reject = finalReject;
        best.retried = false;
        best.stayOnLive = false;
        best.cleanupAbort = addAbortListener(best.signal, () => {
          const i = origin.queue.indexOf(best);
          if (i !== -1) {
            origin.queue.splice(i, 1);
            best.cleanupAbort();
            finalReject(abortError());
          }
        });
        origin.queue.push(best);
        try { origin._pump(); } catch {}
      } else finalReject(signalAborted(best.signal) ? abortError() : e);
    };
    return best;
  }

  // Take one waiting article from another account's queue for `conn` (idle, on `thief`). Picture
  // work first, then read-ahead; oldest first. Each task is stolen at most once. If the thief
  // account errors on it, the task goes back to its own account and tries there for real, so a
  // 430 from the thief never marks the owner account as missing the article.
  stealFor(thief, conn, { lowAllowed = true } = {}) {
    if (this.providers.length < 2) return null;
    // A backup-only account is reached only when every primary ran out; an account that refuses
    // logins or is dark takes nothing new either.
    if (thief.isBackup() || thief.authBroken() || thief.refusingNewLogins() || thief.down()) return null;
    const lowRank = thief._priorityRank('readAhead');
    const pictureRank = thief._priorityRank('playback');
    let best = null, bestQ = null, bestIdx = -1, bestRank = Infinity, bestAt = Infinity;
    const snap = this.viewerSharesActive() ? this._snapshotViewerState() : null;
    for (const q of this.providers) {
      if (q === thief || !q.queue.length) continue;
      for (let i = 0; i < q.queue.length; i++) {
        const t = q.queue[i];
        if (!t || !t.stealable || t.stolen || t.noSteal || signalAborted(t.signal)) continue;
        const r = q._priorityRank(t.priority);
        if (r > lowRank) continue;
        if (r > pictureRank && !lowAllowed) continue; // keep the thief's playback reserve free
        if (t.msgId && this.missCache.has(thief, t.msgId)) continue; // known 430 here: do not pay it again
        if (snap && !this.viewerTaskMayUse(thief, conn, t, snap)) continue;
        const at = t.at || 0;
        if (r < bestRank || (r === bestRank && at < bestAt)) { best = t; bestQ = q; bestIdx = i; bestRank = r; bestAt = at; }
      }
    }
    if (!best) return null;
    bestQ.queue.splice(bestIdx, 1);
    if (typeof best.cleanupAbort === 'function') best.cleanupAbort();
    best.stolen = true;
    const origin = bestQ;
    const finalReject = best.reject;
    best.reject = (e) => {
      if (!best.noSteal && !isAbortError(e) && !origin.closed && !signalAborted(best.signal)) {
        best.noSteal = true;
        best.reject = finalReject;
        best.retried = false;
        best.stayOnLive = false;
        // Re-arm the abort listener the steal removed, so a cancelled hedge loser leaves the
        // owner's queue instead of sitting there inflating its counts.
        best.cleanupAbort = addAbortListener(best.signal, () => {
          const i = origin.queue.indexOf(best);
          if (i !== -1) {
            origin.queue.splice(i, 1);
            best.cleanupAbort();
            finalReject(abortError());
          }
        });
        origin.queue.push(best);
        try { origin._pump(); } catch {}
      } else finalReject(signalAborted(best.signal) ? abortError() : e);
    };
    return best;
  }

  _eachConn() {
    const rows = [];
    for (const p of this.providers) {
      for (const c of p.conns || []) {
        if (c && c.alive) rows.push({ p, c });
      }
    }
    return rows;
  }

  _ownedBy(id) {
    return this._eachConn().filter(({ c }) => c.owner === id);
  }

  _reserveFor(lines) {
    return Math.min(VIEWER_LINE_RESERVE, Math.max(0, Math.floor(Number(lines) || 0)));
  }

  _reserveDeficitExcept(skipId) {
    let n = 0;
    for (const [id, lines] of this._viewerShares) {
      if (id === skipId) continue;
      const reserve = this._reserveFor(lines);
      const held = this._ownedBy(id).filter(({ c }) => c.hold).length;
      if (held < reserve) n += reserve - held;
    }
    return n;
  }

  // Tag idle lines round-robin so one show cannot take all four of someone
  // else's reserved lines before they have any.
  holdViewerLines() {
    if (!this.viewerSharesActive()) return;
    this._trimViewerLines();
    const idle = [];
    for (const { p, c } of this._eachConn()) {
      if (!c.owner && !p.busy.has(c)) idle.push(c);
    }
    const ids = [...this._viewerShares.keys()];
    let progressed = true;
    while (progressed && idle.length) {
      progressed = false;
      for (const id of ids) {
        const reserve = this._reserveFor(this._viewerShares.get(id));
        const held = this._ownedBy(id).filter(({ c }) => c.hold).length;
        if (held >= reserve) continue;
        const c = idle.shift();
        if (!c) return;
        c.owner = id;
        c.hold = true;
        progressed = true;
      }
    }
  }

  _trimViewerLines() {
    for (const { p, c } of this._eachConn()) {
      if (!c.owner) { c.hold = false; continue; }
      if (!this._viewerShares.has(c.owner) && !p.busy.has(c)) {
        c.owner = null;
        c.hold = false;
      }
    }
    for (const [id, lines] of this._viewerShares) {
      const reserve = this._reserveFor(lines);
      let kept = 0;
      for (const { p, c } of this._ownedBy(id)) {
        kept++;
        if (kept <= reserve) c.hold = true;
        else if (kept <= lines) c.hold = false;
        else if (!p.busy.has(c)) { c.owner = null; c.hold = false; kept--; }
        else c.hold = false;
      }
    }
  }

  // How many lines to hold open: reserve per watcher, plus extra up to the watcher's share when
  // either high-lane startup/seek/playback work or read-ahead is waiting on that watcher.
  viewerOpenWant() {
    if (!this.viewerSharesActive()) return 0;
    const queuedByViewer = new Map();
    for (const p of this.providers) {
      for (const t of p.queue || []) {
        if (!t || !t.viewer || signalAborted(t.signal)) continue;
        queuedByViewer.set(t.viewer, (queuedByViewer.get(t.viewer) || 0) + 1);
      }
    }
    let total = 0;
    for (const [id, lines] of this._viewerShares) {
      const reserve = this._reserveFor(lines);
      const expand = Math.max(0, lines - reserve);
      const queued = Math.min(expand, queuedByViewer.get(id) || 0);
      const lowBusy = this._ownedBy(id).filter(({ p, c }) => p.busy.has(c) && !c.hold).length;
      total += reserve + Math.max(queued, Math.min(expand, lowBusy));
    }
    return total;
  }

  _idleOwned(id, provider) {
    let n = 0;
    for (const { p, c } of this._ownedBy(id)) if ((!provider || p === provider) && !p.busy.has(c)) n++;
    return n;
  }

  _ownerWaiting(id) {
    if (!id) return false;
    const playback = this.providers[0] ? this.providers[0]._priorityRank('playback') : 1;
    for (const p of this.providers) {
      for (const t of p.queue || []) {
        if (!t || t.viewer !== id || signalAborted(t.signal)) continue;
        if (p._priorityRank(t.priority) <= playback) return true;
      }
    }
    return false;
  }

  // Single O(C+Q) pre-pass snapshot so _shiftTaskFor / stealFor evaluate every queued task in O(1)
  // instead of rescanning all providers/connections per (conn, task) pair at high concurrency.
  _snapshotViewerState() {
    const waiting = new Set();
    const ownedCount = new Map();
    const heldCount = new Map();
    const idleHeldCount = new Map();
    const lowBusyCount = new Map();
    const idleByProvider = new Map();
    const playbackRank = this.providers[0] ? this.providers[0]._priorityRank('playback') : 1;
    for (const p of this.providers) {
      const pIdle = new Map();
      idleByProvider.set(p, pIdle);
      for (const c of p.conns || []) {
        if (!c || !c.alive || !c.owner) continue;
        const id = c.owner;
        ownedCount.set(id, (ownedCount.get(id) || 0) + 1);
        const isBusy = p.busy.has(c);
        if (c.hold) {
          heldCount.set(id, (heldCount.get(id) || 0) + 1);
          if (!isBusy) idleHeldCount.set(id, (idleHeldCount.get(id) || 0) + 1);
        } else if (isBusy) {
          lowBusyCount.set(id, (lowBusyCount.get(id) || 0) + 1);
        }
        if (!isBusy) pIdle.set(id, (pIdle.get(id) || 0) + 1);
      }
      for (const t of p.queue || []) {
        if (!t || !t.viewer || signalAborted(t.signal)) continue;
        if (p._priorityRank(t.priority) <= playbackRank) waiting.add(t.viewer);
      }
    }
    const deficitById = new Map();
    let totalDeficit = 0;
    for (const [id, lines] of this._viewerShares) {
      const reserve = this._reserveFor(lines);
      const held = heldCount.get(id) || 0;
      if (held < reserve) {
        const d = reserve - held;
        deficitById.set(id, d);
        totalDeficit += d;
      }
    }
    return { waiting, ownedCount, heldCount, idleHeldCount, lowBusyCount, idleByProvider, deficitById, totalDeficit };
  }

  // True when this socket may run this article. A held line belongs to one
  // watcher. Read-ahead, even their own, uses only the auto-expand lines.
  viewerTaskMayUse(provider, conn, task, snap = null, opts = null) {
    if (!this.viewerSharesActive()) return true;
    const me = task && task.viewer ? String(task.viewer) : '';
    const playback = provider._priorityRank(task && task.priority) <= provider._priorityRank('playback');
    const ownerWaiting = (id) => (snap ? snap.waiting.has(id) : this._ownerWaiting(id));
    if (!me || !this._viewerShares.has(me)) {
      // Health checks and a RAR volume's own picture may use a show's idle
      // reserved line. They wait if that show's piece is already in line.
      // Read-ahead stays off those 4 lines.
      const pictureOrHealth = playback || provider._priorityRank(task.priority) <= provider._priorityRank('health');
      if (!pictureOrHealth) return !conn.owner && !conn.hold;
      if (conn.owner && ownerWaiting(conn.owner)) return false;
      return true;
    }
    if (conn.owner && conn.owner !== me) {
      // Another show's line. Borrow it only for the picture, only when that
      // show is not waiting, and only when this show has no free line of its own.
      // That is the small-plan case: 4 lines total cannot hold 4 per person.
      // A free line of my own only helps if it is on this account: queues are per provider,
      // so an idle Eweka line cannot fetch the piece waiting here on Easynews.
      if (!playback) return false;
      if (ownerWaiting(conn.owner)) return false;
      const idleMine = snap ? ((snap.idleByProvider.get(provider) && snap.idleByProvider.get(provider).get(me)) || 0) : this._idleOwned(me, provider);
      if (idleMine > 0) return false;
      return true;
    }
    const lines = this._viewerShares.get(me) || 0;
    const reserve = this._reserveFor(lines);
    const ownedLen = snap ? (snap.ownedCount.get(me) || 0) : this._ownedBy(me).length;
    const held = snap ? (snap.heldCount.get(me) || 0) : this._ownedBy(me).filter(({ c }) => c.hold).length;
    const deficitExcept = () => (snap ? (snap.totalDeficit - (snap.deficitById.get(me) || 0)) : this._reserveDeficitExcept(me));
    if (playback) {
      if (conn.owner === me) return true;
      if (ownedLen >= lines) return false;
      if (held < reserve) return true;
      return deficitExcept() === 0;
    }
    if (conn.hold) {
      // A share of exactly 4 has no expand lines, so read-ahead never ran and a fresh start
      // fetched one piece at a time (Unraid Lanterns, 8s at 0:48 with 16 lines idle). Own
      // reserved lines may read ahead while 2 stay free and no picture piece of mine waits.
      if (conn.owner !== me || ownerWaiting(me)) return false;
      const idleHeld = snap ? (snap.idleHeldCount.get(me) || 0) : this._ownedBy(me).filter(({ p, c }) => c.hold && !p.busy.has(c)).length;
      return idleHeld > READ_AHEAD_PICTURE_SPARE;
    }
    // When pipelining onto an already-busy expand socket owned by `me`, we do NOT consume any new
    // connection — allow stacking so NNTP pipelining (depth=2..4) works under active shares (NEW-4C).
    if (opts && opts.pipelining && conn.owner === me && !conn.hold && provider.busy.has(conn)) {
      return !ownerWaiting(me);
    }
    const lowBusy = snap ? (snap.lowBusyCount.get(me) || 0) : this._ownedBy(me).filter(({ p, c }) => p.busy.has(c) && !c.hold).length;
    if (lowBusy >= Math.max(0, lines - reserve)) return false;
    if (conn.owner === me) return true;
    if (held < reserve) return false;
    if (ownedLen >= lines) return false;
    return deficitExcept() === 0;
  }

  // While a movie or show is playing, this is how many usenet lines the whole
  // house may hold open. Local library files never set it. 0 clears the cap.
  setPlaybackOpenCap(n) {
    const cap = Math.max(0, Math.floor(Number(n) || 0));
    this._playbackOpenCap = cap;
    const self = this;
    for (const p of this.providers) {
      p.playbackOpenCap = () => self._playbackOpenCap;
      p.householdOpen = () => self.providers.reduce((sum, x) => sum + x.conns.length + (x.connecting || 0), 0);
    }
    // Drop idle logins that are already over the new share — slowest providers FIRST so a
    // house-cap contraction (e.g. startup 63 -> steady 54) retains fast providers instead of
    // culling whichever fast provider finished its article first (9th Audit #9).
    const shrinkOrder = [...this.providers].sort((a, b) => (b.ewmaMs || 0) - (a.ewmaMs || 0));
    for (const p of shrinkOrder) {
      try { p._pump(); } catch {}
    }
  }

  // Under a full household cap, gently retire 1 non-held idle socket on a significantly slower
  // provider (>1.35x fastest primary latency) when a faster primary has plan headroom and waiting
  // work, so the house cap converges onto faster providers without exceeding openCap or CONNECT_BURST.
  _maybeMigrateSlowIdle(slowPool, conn) {
    if (!this._playbackOpenCap || this.providers.length < 2) return false;
    if (!slowPool || !conn || !conn.alive || conn.hold || slowPool.busy.has(conn)) return false;
    if (!(slowPool.ewmaMs > 0)) return false;
    const now = Date.now();
    if (now - (slowPool._lastMigrateAt || 0) < 150) return false;
    let fastest = null;
    for (const p of this.providers) {
      if (p === slowPool || p.closed || p.isBackup()) continue;
      if (p.down() || p.authBroken() || p.refusingNewLogins()) continue;
      if (p.capHitAt && now - p.capHitAt < CAP_HIT_COOLDOWN_MS) continue;
      if (!(p.ewmaMs > 0) || p.conns.length + p.connecting >= p.size || p.connecting >= CONNECT_BURST) continue;
      if (p.queue.length <= 0) continue;
      if (!fastest || p.ewmaMs < fastest.ewmaMs) fastest = p;
    }
    if (!fastest || slowPool.ewmaMs <= fastest.ewmaMs * 1.35) return false;
    // Before retiring a slow socket, let faster peers with idle lines steal any waiting work
    // queued on this slow provider so no viewer's earlier readAhead gets stranded behind a 1-line pool.
    if (slowPool.queue.length > 0) {
      try { this.nudgeIdle(slowPool); } catch {}
      if (slowPool.queue.length > 0 && slowPool.conns.length <= 2) return false;
    }
    const idx = slowPool.conns.indexOf(conn);
    if (idx === -1) return false;
    slowPool._lastMigrateAt = now;
    slowPool.conns.splice(idx, 1);
    conn.alive = false;
    try { conn.close(); } catch {}
    try { fastest._pump(); } catch {}
    return true;
  }

  // COMBINED multi-provider mode: each article goes to the healthiest provider with room.
  // Score is used/size. A provider at ≥85% (or a fresh 502) is pushed back so a new Play
  // spills to Newshosting while Easynews is full, instead of opening the 502. Tie at idle
  // prefers the larger unused plan so we do not fill the 50-cap account first. A circuit-
  // broken provider sinks to the back but is still tried last (a wrong breaker cannot lose
  // an article). If the winner does not have the article, body() fails over as before.
  _ordered(needSlots = 0, opts = null) {
    if (this.providers.length === 1) return this.providers;
    const need = Math.max(0, Number(needSlots) || 0);
    // An account that rejects logins (480 on fresh sockets) is skipped outright while any other
    // provider is usable: trying it "last" would still cost connect+TLS+AUTH on every article the
    // healthy accounts do not have. It rejoins by itself when its breaker window passes.
    const broken = (p) => typeof p.authBroken === 'function' && p.authBroken();
    const refusing = (p) => typeof p.refusingNewLogins === 'function' && p.refusingNewLogins();
    const live = (p) => typeof p.hasLiveSocket === 'function' && p.hasLiveSocket();
    const usable = this.providers.filter((p) => !broken(p));
    let list;
    if (usable.length) {
      // An account that just refused new logins is not dialed again while
      // another account can take the piece. A line it already has stays usable.
      const keep = usable.filter((p) => !refusing(p) || live(p));
      // No open line on a full account means do not dial it. One "just in case"
      // login was enough to get another 480 on the next episode.
      list = keep;
    } else {
      // Every account said no. Keep downloading on a line that is already open.
      // If none is open, dialing all of them again is what filled the log.
      const stillUp = this.providers.filter(live);
      list = stillUp.length ? stillUp : [];
    }
    // An account with no line up and a connect failure in the last minute is dark.
    // Its plan still shows headroom, so the fit rule below used to put it FIRST
    // ahead of a busy account that is actually downloading. The piece then sat
    // in the dark queue for the 8s half-open probe ("easynews 0/0 busy (1
    // waiting)" while the player waited). Dark goes last; it is still a fallback.
    const dark = (p) => !live(p) && typeof p.down === 'function' && p.down();
    // Under the household cap, an account with no line up and no room to open one (the
    // share is held by a peer's login) is not the place for the next piece either: at boot
    // the 60-plan account won the idle tie on headroom while the one warm login sat on the
    // 40-plan account, and every health check parked there. Reuse the login that is up.
    const noRoom = (p) => !live(p) && typeof p._roomForNewLine === 'function' && p._roomForNewLine() === 0;
    // A line that is open and idle runs the piece NOW; an account's plan size says nothing about
    // how many of its lines are actually open. Under the household cap the biggest plan kept
    // attracting work (27 waiting on 9 open lines) while smaller accounts held 20+ idle ones.
    const viewerId = opts && opts.viewer ? String(opts.viewer) : '';
    const reqPriority = (opts && opts.priority) || 'playback';
    const viewerSnap = (viewerId && this.viewerSharesActive()) ? this._snapshotViewerState() : null;
    const readyNow = (p) => (viewerSnap && typeof p.immediateRoomFor === 'function'
      ? p.immediateRoomFor(viewerId, reqPriority, viewerSnap)
      : (typeof p.immediateRoom === 'function' ? p.immediateRoom() : 0));
    const capActive = !!(viewerSnap && this._playbackOpenCap > 0);
    let minEwma = Infinity;
    if (capActive) {
      for (const p of list) if (p.ewmaMs > 0 && p.ewmaMs < minEwma) minEwma = p.ewmaMs;
    }
    const effectiveScore = (p) => {
      if (!capActive) return providerPickScore(p, need);
      const base = providerPickScore(p, need);
      if (!Number.isFinite(base)) return base;
      const roomNew = typeof p._roomForNewLine === 'function' ? Math.max(0, p._roomForNewLine()) : 0;
      const effCap = Math.max(1, p.conns.length + (p.connecting || 0) + roomNew);
      const used = ((p.busy && p.busy.size) || 0) + (Number(p.connecting) || 0) + ((p.queue && p.queue.length) || 0);
      const latFactor = (Number.isFinite(minEwma) && minEwma > 0 && p.ewmaMs > 0) ? (p.ewmaMs / minEwma) : 1;
      return (used / effCap) * latFactor;
    };
    const sorted = [...list].sort((a, b) => {
      const da = dark(a) || noRoom(a);
      const db = dark(b) || noRoom(b);
      if (da !== db) return da ? 1 : -1;
      // Startup/seek pieces too (need = 10 for 1080p, 18 for 4K): the fit rule below sent them to
      // an account with NO open line because its whole plan counted as headroom, so a resumed 4K
      // paid connect+TLS+AUTH on a cold, slow account while two others sat on 10 idle lines
      // (Unraid 20:01, "newshosting 0/0 busy (3 waiting, 2 dialing)", buffered 8s then 24s).
      if (stealingEnabled()) {
        const ra = readyNow(a);
        const rb = readyNow(b);
        if ((ra > 0) !== (rb > 0)) return ra > 0 ? -1 : 1;
        if (ra > 0 && rb > 0 && ra !== rb) return rb - ra;
      }
      const ha = providerHeadroom(a);
      const hb = providerHeadroom(b);
      const aFit = need <= 0 || ha >= need;
      const bFit = need <= 0 || hb >= need;
      if (aFit !== bFit) return aFit ? -1 : 1;
      if (!aFit && !bFit) return hb - ha;
      const sa = effectiveScore(a);
      const sb = effectiveScore(b);
      if (sa !== sb) return sa - sb;
      return hb - ha;
    });
    // "Backup only" accounts sit behind every primary that can still take a piece. Load balancing
    // happens among the primaries; a backup is reached only when the failover walk (430 / corrupt
    // copy / line fault / hedge past the last primary) runs out of primaries, or when every
    // primary is dark or has no room to open a line. Idle-tie headroom used to put the biggest
    // untouched plan first — that is how Eweka got a fresh login (and a 480) on every episode.
    const backup = (p) => typeof p.isBackup === 'function' && p.isBackup();
    if (!sorted.some(backup)) return sorted;
    const stuck = (p) => dark(p) || noRoom(p);
    return [
      ...sorted.filter((p) => !backup(p) && !stuck(p)),
      ...sorted.filter(backup),
      ...sorted.filter((p) => !backup(p) && stuck(p)),
    ];
  }

  // True if ANY provider has the article.
  // opts.parallel: ask every usable provider at once and settle on the first 223. The press-play
  // first-article probe has an 800ms budget; walking four accounts one 430 at a time (~4 RTT) blew
  // it on most dead copies, so those fell through to the far slower BODY mount chain instead of
  // being skipped in one round trip. Health triage keeps the sequential, load-friendly walk.
  _nobodyCanAnswer() {
    const e = new Error('no usenet provider reachable');
    e.code = 'NO_PROVIDER';
    return e;
  }

  async stat(msgId, priority = 'health', opts = {}) {
    if (opts.parallel && this.providers.length > 1) return this._parallelStat(msgId, priority, opts);
    const ordered = this._ordered(opts.needSlots);
    // opts.trace (an array) collects one short line per account: what it answered, or why it was
    // not asked. Health triage logs it when a release goes blocked; nothing is logged here.
    const trace = Array.isArray(opts.trace) ? opts.trace : null;
    const note = (p, what) => { if (trace && trace.length < 8) trace.push(`${providerLabel(p)} ${what}`); };
    if (trace) for (const p of this.providers) if (!ordered.includes(p)) note(p, 'not asked');
    // Both accounts refused. That is not "this file is missing".
    if (!ordered.length && this.providers.length) throw this._nobodyCanAnswer();
    let reachedAny = false; // did at least one provider actually ANSWER (vs. all connections failing)?
    let knownMiss = 0;
    let errored = 0;
    for (const p of ordered) {
      if (this.missCache.has(p, msgId)) { knownMiss++; note(p, '430 (remembered)'); continue; }
      try {
        const ok = await p.stat(msgId, priority, opts);
        reachedAny = true;            // a real answer (present, or a 430 not-found) came back
        note(p, ok ? '223' : '430');
        if (ok) return true;
        this.missCache.mark(p, msgId);
      } catch (e) {
        if (isAbortError(e)) throw e;
        errored++;
        // Out of step (or paused for it): the account answered, so this is not "unreachable".
        // Other errors keep their old meaning here.
        if (e && e.code === 'NNTP_DESYNC') reachedAny = true;
        note(p,`threw ${String((e && (e.code || e.message)) || 'error').slice(0, 24)}`);
        /* provider down -> try next */
      }
    }
    // Distinguish "no provider HAS it" (genuine missing) from "no provider was REACHABLE" (a
    // connection / auth / VPN / port problem). Without this, both collapse to `false` and the caller
    // mislabels an unreachable server as a removed article ("18 removed/missing — add indexers").
    // An account already known to 430 this article IS an answer: every account remembered as
    // missing it means "missing", not "unreachable".
    if (!reachedAny && !knownMiss && opts.throwIfUnreachable) {
      const e = new Error('no usenet provider reachable');
      e.code = 'NO_PROVIDER';
      throw e;
    }
    // One account could not say yes or no (a stalled or forgotten line, a 5xx while every line was
    // busy) and the next one said 430. That counted as missing, and triage's retry-only-missing
    // asked about the same piece first on every pass, keeping the false miss alive while the lines
    // stayed busy (Unraid 3.4.3, The Good Doctor S05E15: blocked at 10:11 with every line busy).
    if (errored > 0 && opts.throwIfUnreachable) {
      const e = new Error('article check was inconclusive');
      e.code = 'PROBE_INCONCLUSIVE';
      throw e;
    }
    return false;
  }

  _parallelStat(msgId, priority, opts = {}) {
    const orderedAll = this._ordered(opts.needSlots);
    if (!orderedAll.length && this.providers.length) return Promise.reject(this._nobodyCanAnswer());
    const ordered = orderedAll.filter((p) => !this.missCache.has(p, msgId));
    if (!ordered.length) return Promise.resolve(false);
    const alreadyIn = ordered.filter((p) => (p.conns || []).some((c) => c.alive));
    // Reuse logins we already hold. A cold check opens one new login, not one
    // per account. Four simultaneous AUTHs for one STAT is a throttle.
    const providers = alreadyIn.length ? alreadyIn : ordered.slice(0, 1);
    if (!providers.length) return Promise.resolve(false);
    // The caller's abort only stops WAITING. The STATs themselves run to completion: a STAT
    // answers in one round trip, hard-aborting the losers would destroy their connections
    // (TCP+TLS+AUTH to rebuild) on every successful probe, and a late 430 still feeds the miss
    // cache for the BODY chain that follows.
    const { signal, ...rest } = opts;
    // One short-retention account answering 430 is not "this release is missing": that verdict
    // is release-wide and lasts 6h. If everyone asked said 430, ask the accounts that were not
    // asked yet, one at a time (at most one new login each), before concluding missing. A non-430
    // answer (503, 480, a dropped line) is an ERROR, never a miss.
    const unasked = ordered.filter((p) => !providers.includes(p));
    return new Promise((resolve, reject) => {
      let pending = providers.length;
      let reachedAny = false;
      let missed = 0;
      let errored = 0;
      let settled = false;
      const extCleanup = addAbortListener(signal, () => { if (!settled) { settled = true; reject(abortError()); } });
      const finish = (fn) => { if (settled) return; settled = true; extCleanup(); fn(); };
      if (signalAborted(signal)) return finish(() => reject(abortError()));
      const conclude = async () => {
        if (missed > 0 && errored === 0 && unasked.length) {
          for (const p of unasked) {
            if (settled) return;
            try {
              const ok = await p.stat(msgId, priority, rest);
              reachedAny = true;
              if (ok) return finish(() => resolve(true));
              missed++;
              this.missCache.mark(p, msgId);
            } catch (e) {
              if (isAbortError(e)) return;
              errored++;
              if (accountAnswered(e)) reachedAny = true;
            }
          }
        }
        if (!reachedAny && rest.throwIfUnreachable) {
          const err = new Error('no usenet provider reachable');
          err.code = 'NO_PROVIDER';
          return finish(() => reject(err));
        }
        if (errored > 0 && rest.throwIfUnreachable) {
          // Some account could not say yes or no. Do not let that become a release-wide "missing".
          const err = new Error('first-article check was inconclusive');
          err.code = 'PROBE_INCONCLUSIVE';
          return finish(() => reject(err));
        }
        finish(() => resolve(false));
      };
      for (const p of providers) {
        p.stat(msgId, priority, rest).then(
          (ok) => {
            if (ok) return finish(() => resolve(true));
            reachedAny = true;
            missed++;
            this.missCache.mark(p, msgId);
            if (--pending === 0) conclude();
          },
          (e) => {
            errored++;
            if (accountAnswered(e)) reachedAny = true; // a real NNTP answer (or out of step), just not 223/430
            if (--pending === 0) conclude();
          },
        );
      }
    });
  }

  async body(msgId, priority = 'playback', opts = {}) {
    const ordered = this._ordered(opts.needSlots, { viewer: opts.viewer, priority });
    if (!ordered.length) throw this.providers.length ? this._nobodyCanAnswer() : new Error('no usenet providers configured');
    // Plain sequential failover for single-provider setups and non-critical work (no speculative
    // double-fetch): a 430/connection error advances immediately to the next provider.
    if (ordered.length === 1 || !HEDGE_PRIORITIES.has(priority)) {
      let lastErr;
      let failures = 0, definitive = 0, corrupt = 0, knownMisses = 0, corruptErr = null;
      const corruptHosts = new Set();
      const asked = new Map();
      for (const p of ordered) {
        if (this.missCache.has(p, msgId)) { knownMisses++; asked.set(p, '430 (remembered)'); continue; }
        try { return await this._verifiedBody(p, msgId, priority, opts); }
        catch (e) {
          if (isAbortError(e)) throw e;
          asked.set(p, bodyOutcome(e));
          if (isDefinitiveMiss(e)) this.missCache.mark(p, msgId);
          if (isCorruptArticle(e)) { corruptHosts.add(providerHostKey(p)); corruptErr = e; corrupt++; }
          failures++;
          if (isDefinitiveFailure(e)) definitive++;
          lastErr = e;
        }
      }
      throw this._finalBodyError(lastErr, failures, definitive, corruptHosts.size, corruptErr, corrupt, knownMisses, asked);
    }
    return this._hedgedBody(ordered, msgId, priority, opts);
  }

  // opts.verify(raw, provider) → false means "these bytes are not the article" (yEnc CRC). The
  // caller used to check the CRC AFTER the pool had already picked one provider's copy, so a
  // corrupt article on one backbone failed the piece outright while the other backbone had a
  // clean copy (Dickensian S01E03 looped on "segment 6 CRC mismatch" with two idle providers).
  async _verifiedBody(p, msgId, priority, opts) {
    return p.body(msgId, priority, opts); // verified inside the provider that fetched it
  }

  // Tell the caller whether this article is dead. A mount only gives a piece up (health →
  // blocked → next release) on that signal. One corrupt copy plus a timeout still retries —
  // the next account may have the real bytes. Two different accounts that both returned a
  // corrupt copy means the article itself is bad (same message-id on Newshosting and Eweka).
  // A third account that only timed out must not keep that file on screen.
  //
  // One account's bad copy alone is not "every provider": the other accounts may only have been
  // skipped because their lines were busy or logged out. That lone copy (a cut-off article, or an
  // out-of-step line handing back a neighbour's article) used to mark the piece dead and switch a
  // healthy release mid-episode (Unraid 2026-10-22, The Good Doctor: NTb at 3:40, then FLUX at 4:40,
  // with every line busy). The read fails this once and the retry asks again on a fresh line.
  _finalBodyError(lastErr, failures, definitive, corruptProviders = 0, corruptErr = null, corrupt = 0, knownMisses = 0, asked = null) {
    const e = (corruptProviders >= 2 && corruptErr) ? corruptErr : (lastErr || new Error('no usenet provider could serve the article'));
    if (!lastErr && !corruptErr && failures === 0 && knownMisses > 0) e.code = '430';
    // What each account said (or that it was never asked), for the dead-piece log line.
    if (asked) e.asked = this.providers.slice(0, 8).map((p) => `${providerLabel(p)} ${asked.get(p) || 'not asked'}`);
    const loneCorrupt = corrupt > 0 && corrupt === failures && corruptProviders < 2 && knownMisses === 0
      && new Set(this.providers.map(providerHostKey)).size > 1;
    const allAccounted = (failures + knownMisses) >= this.providers.length;
    if ((failures > 0 || knownMisses > 0) && allAccounted && definitive === failures && !loneCorrupt) e.everyProviderDefinitive = true;
    if (corruptProviders >= 2) {
      e.everyProviderDefinitive = true;
      e.corruptProviders = corruptProviders;
    }
    return e;
  }

  // Hedged failover across providers: start provider 0; if it hasn't answered within HEDGE_MS
  // (slow / queued), ALSO start the next provider without cancelling the first, and take whichever
  // resolves first — then abort the losers. A genuine failure (430 / connection error) advances
  // immediately rather than waiting for the hedge timer. Bounds a slow provider's cost to ~HEDGE_MS
  // instead of COMMAND_TIMEOUT_MS while preserving load-based ordering and per-provider retry.
  _hedgedBody(ordered, msgId, priority, opts) {
    const hedgeMs = Number(opts.hedgeMs) > 0 ? Number(opts.hedgeMs) : HEDGE_MS_DEFAULT;
    const external = opts.signal || null;
    return new Promise((resolve, reject) => {
      if (signalAborted(external)) return reject(abortError());
      let idx = 0, pending = 0, settled = false, lastErr = null, hedgeTimer = null;
      let failures = 0, definitive = 0, corrupt = 0, knownMisses = 0, corruptErr = null;
      const corruptHosts = new Set();
      const asked = new Map();
      const giveUp = () => settle(() => reject(this._finalBodyError(lastErr, failures, definitive, corruptHosts.size, corruptErr, corrupt, knownMisses, asked)));
      const controllers = [];
      let extCleanup = () => {};
      const clearHedge = () => { if (hedgeTimer) { clearTimeout(hedgeTimer); hedgeTimer = null; } };
      const settle = (fn) => {
        if (settled) return;
        settled = true;
        clearHedge();
        extCleanup();
        for (const c of controllers) { try { c.abort(); } catch {} } // abort the losing (or unstarted-signal) attempts
        fn();
      };
      const armHedge = () => {
        clearHedge();
        if (idx >= ordered.length) return; // no more providers to speculate onto
        // A slow primary is not a failed primary: never speculate onto a backup-only account.
        // A real failure (430 / corrupt / line fault / command timeout) still advances to it.
        if (typeof ordered[idx].isBackup === 'function' && ordered[idx].isBackup()) return;
        // Only player lanes reach this function. Health and read-ahead stay on
        // one provider until it actually fails, so a slow check does not log in next.
        hedgeTimer = setTimeout(() => { hedgeTimer = null; startNext(); }, hedgeMs);
        if (hedgeTimer && hedgeTimer.unref) hedgeTimer.unref();
      };
      const quietWithNoLine = (p) => p && typeof p.refusingNewLogins === 'function' && p.refusingNewLogins()
        && !(typeof p.hasLiveSocket === 'function' && p.hasLiveSocket());
      const startNext = (allowNewLogin = true) => {
        if (settled) return;
        while (idx < ordered.length) {
          if (this.missCache.has(ordered[idx], msgId)) { asked.set(ordered[idx], '430 (remembered)'); idx++; knownMisses++; continue; }
          if (quietWithNoLine(ordered[idx])) { idx++; continue; }
          break;
        }
        if (!allowNewLogin) {
          while (idx < ordered.length && !(ordered[idx].conns || []).some((c) => c.alive)) idx++;
        }
        if (idx >= ordered.length) {
          if (pending === 0) giveUp();
          return;
        }
        const p = ordered[idx++];
        pending++;
        const ac = new AbortController();
        controllers.push(ac);
        this._verifiedBody(p, msgId, priority, { ...opts, signal: ac.signal }).then(
          (v) => settle(() => resolve(v)),
          (e) => {
            pending--;
            if (settled) return;
            if (ac.signal.aborted && isAbortError(e)) return; // a loser we aborted on success — ignore
            if (isAbortError(e) && signalAborted(external)) return settle(() => reject(e));
            asked.set(p, bodyOutcome(e));
            if (isDefinitiveMiss(e)) this.missCache.mark(p, msgId);
            if (isCorruptArticle(e)) { corruptHosts.add(providerHostKey(p)); corruptErr = e; corrupt++; }
            failures++;
            if (isDefinitiveFailure(e)) definitive++;
            lastErr = e;
            startNext(); // failure advances immediately, don't wait out the hedge window
            if (pending === 0 && idx >= ordered.length) giveUp();
          },
        );
        armHedge();
      };
      extCleanup = addAbortListener(external, () => settle(() => reject(abortError())));
      startNext();
    });
  }

  async run(fn, priority = 'playback', opts = {}) {
    let lastErr;
    for (const p of this._ordered(opts.needSlots)) {
      try { return await p.run(fn, priority, opts); } catch (e) { if (isAbortError(e)) throw e; lastErr = e; }
    }
    throw lastErr || new Error('no NNTP providers available');
  }
  // Per-provider + aggregate connection usage for the admin Activity screen.
  stats() {
    const providers = this.providers.map((p) => p.stats());
    return {
      providers,
      inUse: providers.reduce((n, p) => n + p.inUse, 0),
      open: providers.reduce((n, p) => n + p.open, 0),
      size: providers.reduce((n, p) => n + p.size, 0),
      queued: providers.reduce((n, p) => n + p.queued, 0),
      openCap: this._playbackOpenCap || 0,
      throughput: this.meter ? this.meter.snapshot() : { houseMbps: 0, mbpsPerConn: 0, at: 0, samples: 0 },
    };
  }
  close() { for (const p of this.providers) p.close(); }
}

// A saved password with a blank username still looks like a free account.
// Playback then asks it first, gets "not logged in", and the desktop gives up
// before an account that can sign in gets the movie.
// One short clause per account for the playback log, shared by every "lines:" line. Host and
// counts only. Extra detail appears only when there is something to explain: what kind of work is
// waiting, how long the picture has waited, and lines sitting idle beside waiting work.
function linesSummary(stats) {
  if (!stats) return '';
  const providers = Array.isArray(stats.providers) && stats.providers.length ? stats.providers : [stats];
  const rows = providers.map((p) => {
    const host = String(p.host || 'usenet').toLowerCase().replace(/^news\./, '').split('.')[0];
    const flags = [];
    if (p.queued > 0) flags.push(`${p.queued} waiting`);
    if (p.connecting > 0) flags.push(`${p.connecting} dialing`);
    if (p.quiet) flags.push('quiet after 480');
    if (p.down) flags.push('down');
    if (p.noLogin) flags.push('no login saved');
    else if (p.authBroken) flags.push('login rejected');
    if (p.pictureWaiting > 0) flags.push(`${p.pictureWaiting} picture, oldest ${(p.oldestPictureMs / 1000).toFixed(1)}s`);
    if (p.idle > 0 && p.queued > 0) flags.push(`${p.idle} idle beside waiting work`);
    if (p.stuckRescues > 0) flags.push(`${p.stuckRescues} rescued`);
    return `${host} ${p.inUse || 0}/${p.open || 0} busy${flags.length ? ` (${flags.join(', ')})` : ''}`;
  });
  const house = stats.openCap > 0 && Number.isFinite(stats.open) ? ` [house ${stats.open} open of ${stats.openCap}]` : '';
  return rows.join('; ') + house;
}

function providersReadyToDial(list) {
  const rows = Array.isArray(list) ? list : [];
  const ready = rows.filter((p) => p && String(p.user || '').trim());
  return ready.length ? ready : rows;
}

module.exports = {
  NntpConnection, NntpPool, ProviderPool, ArticleMissCache, TransferMeter, isTooManyConnections,
  providersReadyToDial, linesSummary,
  providerPickScore, providerHeadroom, streamStartupNeedSlots,
  learnedConnectionLimit, shrinkSizeFromLive, CAP_HIT_COOLDOWN_MS, CONNECT_BURST,
  isCorruptArticle, isDefinitiveFailure, unstuffNntpBody,
};
