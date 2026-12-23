'use strict';
// NzbFileStream: one usenet-posted file as a seekable byte stream (segment map + read-ahead).
// VirtualFile: Phase 0 wrapper — an NZB's primary file mounted directly (non-archived posts).
// Offsets come from yEnc =ypart headers; we learn the uniform part size from segment 1 (true
// for virtually all posts) and verify per-fetch.

const { decode } = require('./yenc');
const { parseNzb, pickPrimaryFile, fileNameFromSubject } = require('./nzb');
const { streamStartupNeedSlots, linesSummary } = require('./nntp');
const { getSegmentDisk } = require('./segment-cache');
const debug = require('./debug');
const crypto = require('crypto');

const DEFAULT_CACHE_BYTES = 128 * 1024 * 1024;
// A piece the PLAYER is waiting on that takes this long is a stall in the making. The
// client later writes "buffered 12s, nothing ahead"; this is the server half that says
// which piece, how long, and what the usenet lines looked like at that moment.
const SLOW_PIECE_MS = 4000;
const SLOW_PIECE_NOTE_GAP_MS = 15000;
// How long an ABORTED in-flight segment BODY may keep draining before its connection is killed.
// NNTP can't cancel a command — killing is the only true abort, and it costs the whole connection
// (TCP+TLS+AUTH to rebuild) plus the partial transfer. A typical article finishes in well under a
// second, lands in the cache (useful on pause/seek-back), and keeps the connection alive for the
// very next seek; only a slow-but-alive trickle runs into this bound (a true stall is killed
// earlier by the per-chunk inactivity timer). See docs-streaming-performance.md.
const ABORT_DRAIN_MS = 4000;
const READ_WAIT_BOOST_MS = 250;
const READ_AHEAD_BOOST_SEGMENTS = 2;
const READ_AHEAD_BOOST_TTL_MS = 30000;
const READ_AHEAD_BOOST_COOLDOWN_MS = 5000;

// A multi-volume archive is one playback mount, so its decoded-article budget must also be one
// budget. Giving every volume the full cacheMaxBytes allowance multiplies retained memory by the
// number of RAR parts. This coordinator keeps the existing per-file caches/read API, but evicts the
// oldest decoded article across every participating volume when the mount-wide byte cap is crossed.
class SharedCacheBudget {
  constructor(maxBytes = DEFAULT_CACHE_BYTES) {
    this.maxBytes = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : DEFAULT_CACHE_BYTES;
    this.bytes = 0;
    this.entries = 0;
    this.byOwner = new Map();
    this.order = new Set(); // insertion-ordered O(1) add/delete instead of O(N) array scans
  }

  setMaxBytes(maxBytes) {
    if (Number.isFinite(maxBytes) && maxBytes > 0) this.maxBytes = Math.floor(maxBytes);
    this.trim();
  }

  add(owner, index, bytes) {
    let owned = this.byOwner.get(owner);
    if (!owned) { owned = new Map(); this.byOwner.set(owner, owned); }
    const prior = owned.get(index);
    if (prior) this._removeRecord(prior);
    const rec = { owner, index, bytes: Math.max(0, Number(bytes) || 0), active: true };
    owned.set(index, rec);
    this.order.add(rec);
    this.bytes += rec.bytes;
    this.entries++;
    this.trim();
  }

  remove(owner, index) {
    const owned = this.byOwner.get(owner);
    const rec = owned && owned.get(index);
    if (rec) this._removeRecord(rec);
  }

  _removeRecord(rec) {
    if (!rec || !rec.active) return;
    rec.active = false;
    this.order.delete(rec);
    this.bytes = Math.max(0, this.bytes - rec.bytes);
    this.entries = Math.max(0, this.entries - 1);
    const owned = this.byOwner.get(rec.owner);
    if (owned && owned.get(rec.index) === rec) {
      owned.delete(rec.index);
      if (!owned.size) this.byOwner.delete(rec.owner);
    }
  }

  _isPlayheadWindow(owner, index) {
    const part = owner && owner.partSize;
    if (!owner || owner.lastPlaybackOffset == null) return false;
    const off = Number(owner.lastPlaybackOffset);
    if (!(part > 0) || !Number.isFinite(off) || off < 0) return false;
    const start = Math.floor(off / part);
    const keep = start + Math.max(4, Number(owner.readAhead) || 0);
    return index >= start && index <= keep;
  }

  trim() {
    // Preserve the newest decoded article if a provider uses articles larger than the configured
    // cap; the caller still needs that one Buffer to complete its current read. Never drop the
    // pieces sitting on the playhead — that is the "1 MB already ahead" stall: a tail warmup or
    // an old article evicts the next second the TV is about to play.
    while (this.bytes > this.maxBytes && this.entries > 1) {
      let rec = null;
      for (const r of this.order) {
        if (!this._isPlayheadWindow(r.owner, r.index)) { rec = r; break; }
      }
      if (!rec) {
        for (const r of this.order) {
          if (!rec || r.index > rec.index) rec = r;
        }
      }
      if (!rec) break;
      this._removeRecord(rec);
      if (rec.owner && typeof rec.owner._cacheDrop === 'function') {
        rec.owner._cacheDrop(rec.index, { fromSharedBudget: true });
      }
    }
  }
}

function abortError() {
  const e = new Error('read aborted');
  e.code = 'ABORT_ERR';
  return e;
}

function signalAborted(signal) {
  return !!(signal && signal.aborted);
}

function addAbortListener(signal, fn) {
  if (!signal || typeof signal.addEventListener !== 'function') return () => {};
  signal.addEventListener('abort', fn, { once: true });
  return () => signal.removeEventListener('abort', fn);
}

function priorityRank(priority) {
  return ({ startup: 0, seek: 0, playback: 1, health: 2, readAhead: 3, background: 4 })[priority] ?? 1;
}

class NzbFileStream {
  constructor(pool, fileEntry, {
    readAhead = 4, cacheSegments = 24, cacheBytes = DEFAULT_CACHE_BYTES, signal = null,
    abortDrainMs = ABORT_DRAIN_MS, viewerId = null, startupLane = null,
  } = {}) {
    this.pool = pool;
    this.file = fileEntry;
    this.name = fileNameFromSubject(fileEntry.subject);
    this.id = crypto.randomBytes(6).toString('hex');
    this.viewerId = viewerId || null;
    this.segments = fileEntry.segments;
    this.size = null;       // learned from =ybegin size=
    this.partSize = null;   // learned from segment 1 (=ypart end - begin)
    this._partOrigin = 0;   // -1 when segment 1 says begin=0 (a writer that counts from 0)
    this._partOriginOpen = false; // segment 1 said begin=0: the first later piece decides (review R7)
    this.readAhead = readAhead;
    this.baseReadAhead = readAhead;
    this.maxReadAhead = readAhead;
    this.adaptiveReadAheadUntil = 0;
    this.lastReadAheadBoostAt = 0;
    this.readWaitBoostMs = READ_WAIT_BOOST_MS;
    this.cache = new Map(); // segIndex -> Buffer (decoded)
    this.sliceCache = new Map(); // segIndex -> { from, buf } suffix-only (mid-seek, not a full article)
    this.cacheOrder = [];
    this.cacheMax = cacheSegments;
    this.cacheMaxBytes = Number.isFinite(cacheBytes) && cacheBytes > 0 ? cacheBytes : DEFAULT_CACHE_BYTES;
    this.cacheBytes = 0;
    this.lastPlaybackOffset = null;
    this.sharedCacheBudget = null;
    this.inflight = new Map(); // segIndex -> Promise<Buffer>
    // Scoped to fetches needed to establish this mount. A hedged source-race loser aborts it so a
    // stalled startup BODY cannot keep an NNTP connection at startup priority until the 30s mount
    // deadline. Normal playback reads deliberately do not inherit this signal.
    this.mountSignal = signal;
    // A background warm-up (Continue Watching / details prepare) mounts while someone else watches.
    // Its header reads asked for the startup lane, ahead of that viewer's playback bytes: on Unraid
    // six warm-ups after a restart left every line busy and 5 player reads waiting (Good Doctor,
    // 3:40). The owner decides per fetch which lane "startup" really means for this mount.
    this.startupLane = typeof startupLane === 'function' ? startupLane : null;
    this.abortDrainMs = abortDrainMs;
    this.readAheadEpoch = 0;
    this.health = { verdict: 'unverified', checkedAt: null, missing: 0, sampled: 0 };
    this.playbackStats = {
      reads: 0,
      segmentsServed: 0,
      cacheHits: 0,
      segmentWaits: 0,
      segmentWaitMs: 0,
      maxSegmentWaitMs: 0,
      readBytes: 0,
      adaptiveBoosts: 0,
      lastBoostAt: null,
      slowPieces: 0,
      failedPieces: 0,
    };
    // Set by the mount owner: sends a trouble line into that play's story. The
    // always-on failure log gets the same line here either way.
    this.onTrouble = null;
    this._slowPieceNotedAt = 0;
    this._slowPiecesSinceNote = 0;
    this.slowPieceMs = SLOW_PIECE_MS;
  }

  _troubleLine(text) {
    const label = String(this.name || this.id || 'file').slice(0, 80);
    debug.fail('buffer', `${label}: ${text}`);
    if (typeof this.onTrouble === 'function') { try { this.onTrouble(text); } catch {} }
  }

  _poolPicture() {
    try {
      return linesSummary(this.pool && typeof this.pool.stats === 'function' ? this.pool.stats() : null);
    } catch { return ''; }
  }

  // The player asked for piece N and waited `waitMs` for it. One line per 15s per file,
  // carrying how many more were slow in between, so a rough patch reads as one story
  // and not as forty lines.
  _noteSlowPiece(segIdx, waitMs, priority) {
    this.playbackStats.slowPieces++;
    this._slowPiecesSinceNote++;
    const now = Date.now();
    if (now - this._slowPieceNotedAt < SLOW_PIECE_NOTE_GAP_MS) return;
    const more = this._slowPiecesSinceNote - 1;
    this._slowPieceNotedAt = now;
    this._slowPiecesSinceNote = 0;
    const total = Array.isArray(this.segments) ? this.segments.length : 0;
    const ahead = typeof this.aheadCacheBytes === 'function' ? Math.round(this.aheadCacheBytes() / 1048576) : null;
    const lines = this._poolPicture();
    this._troubleLine(`piece ${segIdx + 1}${total ? `/${total}` : ''} took ${(waitMs / 1000).toFixed(1)}s on the ${priority} lane`
      + `${more > 0 ? ` (${more} more slow piece${more === 1 ? '' : 's'} since the last note)` : ''}`
      + `${ahead != null ? `, ${ahead} MB already ahead` : ''}${lines ? ` — lines: ${lines}` : ''}`);
  }

  // Every account said no (or died) for this piece. This is the cause behind the
  // player's "connection dropped" / remux death that follows a moment later.
  _noteFailedPiece(segIdx, priority, e) {
    this.playbackStats.failedPieces++;
    const total = Array.isArray(this.segments) ? this.segments.length : 0;
    const why = String((e && e.message) || e || 'unknown error').replace(/\s+/g, ' ').slice(0, 160);
    const lines = this._poolPicture();
    this._troubleLine(`piece ${segIdx + 1}${total ? `/${total}` : ''} failed on the ${priority} lane — ${why}${lines ? ` — lines: ${lines}` : ''}`);
  }

  applyPlaybackWindow(win = {}) {
    const readAhead = Math.max(0, Math.floor(win.readAhead ?? this.readAhead ?? 0));
    const maxReadAhead = Math.max(readAhead, Math.floor(win.maxReadAhead ?? readAhead));
    const now = Date.now();
    this.baseReadAhead = readAhead;
    this.maxReadAhead = maxReadAhead;
    if (!this.adaptiveReadAheadUntil || this.adaptiveReadAheadUntil <= now || this.readAhead < readAhead) {
      this.readAhead = readAhead;
      this.adaptiveReadAheadUntil = 0;
    } else {
      this.readAhead = Math.min(this.readAhead, this.maxReadAhead);
    }
    if (Number.isFinite(win.cacheMax) && win.cacheMax > 0) this.cacheMax = Math.floor(win.cacheMax);
    if (Number.isFinite(win.cacheMaxBytes) && win.cacheMaxBytes > 0) this.cacheMaxBytes = Math.floor(win.cacheMaxBytes);
    if (this.sharedCacheBudget) this.sharedCacheBudget.setMaxBytes(this.cacheMaxBytes);
    this.trimCache();
  }

  setSharedCacheBudget(sharedCacheBudget) {
    if (this.sharedCacheBudget === sharedCacheBudget) return;
    if (this.sharedCacheBudget) {
      for (const index of this.cache.keys()) this.sharedCacheBudget.remove(this, index);
    }
    this.sharedCacheBudget = sharedCacheBudget || null;
    if (this.sharedCacheBudget) {
      for (const [index, buf] of this.cache) this.sharedCacheBudget.add(this, index, buf.length);
    }
  }

  _resetExpiredAdaptiveReadAhead(now = Date.now()) {
    if (this.adaptiveReadAheadUntil && this.adaptiveReadAheadUntil <= now) {
      this.readAhead = this.baseReadAhead;
      this.adaptiveReadAheadUntil = 0;
    }
  }

  _maybeBoostReadAhead(waitMs, now = Date.now()) {
    if (waitMs < this.readWaitBoostMs) return;
    if (this.readAhead >= this.maxReadAhead) return;
    if (now - this.lastReadAheadBoostAt < READ_AHEAD_BOOST_COOLDOWN_MS) return;
    this.readAhead = Math.min(this.maxReadAhead, Math.max(this.readAhead + READ_AHEAD_BOOST_SEGMENTS, this.baseReadAhead + READ_AHEAD_BOOST_SEGMENTS));
    this.adaptiveReadAheadUntil = now + READ_AHEAD_BOOST_TTL_MS;
    this.lastReadAheadBoostAt = now;
    this.playbackStats.adaptiveBoosts++;
    this.playbackStats.lastBoostAt = new Date(now).toISOString();
  }

  aheadCacheBytes(fromOffset = this.lastPlaybackOffset) {
    if (!Number.isFinite(fromOffset)) return null;
    if (!(this.partSize > 0) || !this.cache.size) return 0;
    const startSeg = this._segForOffset(fromOffset);
    let n = 0;
    // Contiguous run from the playhead only. Tail-index warmup (mkv Cues / mp4 moov) is
    // not seconds the player can read next, so it must not look like a fat buffer.
    for (let i = startSeg; this.cache.has(i); i++) {
      const buf = this.cache.get(i);
      if (!buf) break;
      n += buf.length;
    }
    return n;
  }

  playbackSnapshot() {
    this._resetExpiredAdaptiveReadAhead();
    return {
      readAhead: this.readAhead,
      baseReadAhead: this.baseReadAhead,
      maxReadAhead: this.maxReadAhead,
      adaptiveUntil: this.adaptiveReadAheadUntil ? new Date(this.adaptiveReadAheadUntil).toISOString() : null,
      cacheSegments: this.cache.size,
      cacheBytes: this.cacheBytes,
      aheadCacheBytes: this.aheadCacheBytes(),
      lastPlaybackOffset: this.lastPlaybackOffset,
      inflightSegments: this.inflight.size,
      ...this.playbackStats,
    };
  }

  async mount(priority = 'startup', opts = {}) {
    if (this.size !== null && this.partSize !== null) return this;
    if (typeof opts !== 'object' || opts === null) opts = {};
    const signal = opts.signal || this.mountSignal || null;
    const t0 = Date.now();
    const first = await this._fetchSegment(0, priority || 'startup', { signal });
    if (this.partSize === null) this.partSize = first.length; // single-part post without =ypart
    if (this.size === null) this.size = first.length * this.segments.length; // worst-case fallback
    this.mountMs = Date.now() - t0;
    return this;
  }

  _segForOffset(offset) {
    return Math.min(Math.floor(offset / this.partSize), this.segments.length - 1);
  }

  _cachePut(i, buf, { persist = true, pin = false } = {}) {
    markStart(buf, 0); // the RAM cache only ever holds whole pieces
    this.sliceCache.delete(i);
    const disk = getSegmentDisk();
    const msgId = this.segments[i] && this.segments[i].msgId;
    if (this.cache.has(i)) {
      if (pin && persist && disk && disk.enabled && msgId) disk.pin(msgId);
      return;
    }
    if (this.cache.size === 0 && this.cacheBytes !== 0) {
      this.cacheBytes = 0;
    }
    this.cache.set(i, buf);
    this.cacheBytes += buf.length;
    if (this.sharedCacheBudget) this.sharedCacheBudget.add(this, i, buf.length);
    this.trimCache();
    if (!persist) return;
    if (disk && disk.enabled && msgId) {
      disk.put(msgId, buf, { size: this.size, partSize: this.partSize, partOrigin: this.partOriginForStore(), pin: pin === true });
    }
  }

  _applyDiskMeta(hit) {
    if (hit && this.size == null && Number.isFinite(hit.size) && hit.size > 0) this.size = hit.size;
    if (hit && this.partSize == null && Number.isFinite(hit.partSize) && hit.partSize > 0) {
      this.partSize = hit.partSize;
      this._setPartOrigin(hit.partOrigin); // the grid's origin travels with it (review R7; missing = open, R8)
    }
  }

  _cacheDrop(i, { fromSharedBudget = false } = {}) {
    const old = this.cache.get(i);
    if (!old) return;
    this.cache.delete(i);
    this.cacheBytes = Math.max(0, this.cacheBytes - old.length);
    if (this.sharedCacheBudget && !fromSharedBudget) this.sharedCacheBudget.remove(this, i);
  }

  trimCache() {
    const play = Number.isFinite(this.lastPlaybackOffset) && this.partSize > 0
      ? this._segForOffset(this.lastPlaybackOffset) : -1;
    const keep = play >= 0 ? play + Math.max(4, this.readAhead || 0) : -1;
    const inWindow = (index) => play >= 0 && index >= play && index <= keep;
    // Map iterates in exact insertion order, avoiding O(N^2) cacheOrder.indexOf/splice scans.
    while (this.cache.size > 1
        && (this.cache.size > this.cacheMax || this.cacheBytes > this.cacheMaxBytes)) {
      let index;
      for (const i of this.cache.keys()) {
        if (!inWindow(i)) { index = i; break; }
      }
      if (index === undefined) {
        let far = -1;
        for (const i of this.cache.keys()) if (i > far) far = i;
        index = far;
      }
      if (index === undefined || index < 0) break;
      this._cacheDrop(index);
    }
  }

  _rememberSlice(i, from, buf) {
    if (this._closed) return;
    this.sliceCache.set(i, { from, buf });
    while (this.sliceCache.size > 4) {
      const oldest = this.sliceCache.keys().next().value;
      if (oldest === undefined) break;
      this.sliceCache.delete(oldest);
    }
  }

  _fetchSegment(i, priority = 'playback', opts = {}) {
    if (this._closed) return Promise.reject(abortError());
    const pin = opts.pin === true;
    const disk = getSegmentDisk();
    const msgId = this.segments[i] && this.segments[i].msgId;
    if (this.cache.has(i)) {
      if (pin && disk && disk.enabled && msgId) disk.pin(msgId);
      return Promise.resolve(this.cache.get(i));
    }
    const signal = opts.signal || null;
    if (signalAborted(signal)) return Promise.reject(abortError());
    if (disk && disk.enabled && msgId) {
      if (!this._diskInflight) this._diskInflight = new Map();
      let diskJob = this._diskInflight.get(i);
      if (!diskJob) {
        diskJob = disk.get(msgId).then((hit) => {
          if (this._closed) return null;
          if (!hit || !hit.data || !hit.data.length) return null;
          this._applyDiskMeta(hit);
          markStart(hit.data, 0);
          this._cachePut(i, hit.data, { persist: false, pin });
          if (pin) disk.pin(msgId);
          this.playbackStats.diskHits = (this.playbackStats.diskHits || 0) + 1;
          return hit.data;
        }).catch(() => null).finally(() => {
          if (this._diskInflight && this._diskInflight.get(i) === diskJob) this._diskInflight.delete(i);
        });
        this._diskInflight.set(i, diskJob);
      }
      return diskJob.then((data) => {
        if (this._closed || signalAborted(signal)) throw abortError();
        if (data) {
          if (pin) disk.pin(msgId);
          return data;
        }
        return this._fetchSegmentNet(i, priority, opts);
      });
    }
    return this._fetchSegmentNet(i, priority, opts);
  }

  // Mount-time reads ask for startup (headers) or playback (a small par2/sidecar read whole). For a
  // warm-up standing aside, both drop to the lane its owner names; anything lower is left alone.
  _laneFor(priority) {
    if ((priority !== 'startup' && priority !== 'playback') || !this.startupLane) return priority;
    let lane = 'startup';
    try { lane = this.startupLane() || 'startup'; } catch {}
    return lane === 'startup' ? priority : lane;
  }

  _fetchSegmentNet(i, priority = 'playback', opts = {}) {
    if (this._closed) return Promise.reject(abortError());
    if (this.cache.has(i)) return Promise.resolve(this.cache.get(i));
    priority = this._laneFor(priority);
    const signal = opts.signal || null;
    const pin = opts.pin === true;
    if (signalAborted(signal)) return Promise.reject(abortError());
    const skipDecoded = Math.max(0, Math.floor(Number(opts.skipDecoded) || 0));
    if (skipDecoded > 0) {
      const sl = this.sliceCache.get(i);
      if (sl && sl.from <= skipDecoded) {
        const sliced = markStart(sl.buf.subarray(skipDecoded - sl.from), skipDecoded);
        if (sliced.length) return Promise.resolve(sliced);
      }
    }
    // The pool checks the CRC BEFORE it accepts a provider's copy, so a corrupt article on one
    // backbone fails over to the next provider instead of failing the piece. The accepted copy is
    // decoded once here and reused below (a skip-decode still re-decodes from its offset).
    let verified = null; // { raw, dec } for the copy the pool accepted
    const verify = (raw) => {
      try {
        const dec = decode(raw);
        if (!dec.crcOk || !dec.intact) return false;
        // A valid article for the WRONG slot (a line out of step, or a gap in the NZB's list) is not
        // this piece: reject this copy so the next account is tried. If every account hands back the
        // same misplaced article, the NZB itself is off and the piece is dead for this release.
        if (i > 0 && dec.part && Number.isFinite(dec.part.begin) && Number(this.partSize) > 0
            && Math.abs(dec.part.begin - this._partOrigin - i * this.partSize) >= Math.floor(this.partSize / 2)) return 'misplaced';
        verified = { raw, dec };
        return true;
      } catch { return false; }
    };
    const bodyOpts = (sig) => {
      const ahead = this.aheadCacheBytes();
      const player = priority === 'playback' || priority === 'seek' || priority === 'startup';
      const thin = player && Number.isFinite(ahead) && ahead < 4 * 1024 * 1024;
      return {
        signal: sig, verify, drainMs: this.abortDrainMs, viewer: this.viewerId || this.id,
        needSlots: streamStartupNeedSlots(this.size, priority, this._releaseName || this.name),
        // 1 MB ahead is ~1s of 1080p. A 3s hedge is too late — the TV is already empty.
        ...(thin ? { hedgeMs: 400 } : {}),
      };
    };
    if ((priority === 'playback' || priority === 'seek' || priority === 'startup') && !this.inflight.has(i)) {
      this._yieldReadAhead(i);
    }
    // Each article's own =ypart header says which file bytes it holds. Offsets map to articles by
    // grid (offset / partSize), so one missing or duplicated entry in the NZB's article list shifts
    // every later article by a whole piece: reading straight on mostly resyncs, but a seek lands on
    // the wrong bytes every time (Shield, FLUX 1080p: +95 s audio jump at 31:29, then "Invalid
    // integer size" at 34:00 on every retry). A piece more than half a part away from its slot is
    // dead for this release, so the player switches release instead of being fed garbage.
    // A small shift is refused too (E2G-1, owner answer D-02: refuse and switch release): pieces of
    // uneven length put every later byte off the grid, and the player got shifted or zero-padded
    // bytes with no log line. Only `begin` is compared, never the length: a short LAST piece is
    // normal and its begin is on the grid. Piece 0 must start at byte 0 (E2G-8 part 1): an NZB
    // whose first article was dropped from the list shifts the whole file. For piece 0 only a shift
    // of at least half the piece is refused (that is the dropped-article case); existing test
    // fixtures encode a lone piece with a 1-byte begin, and that is left as it was.
    const misplaced = (message) => {
      const e = new Error(message);
      e.code = 'MISPLACED';
      e.everyProviderDefinitive = true;
      if (!this._misplacedLogged) {
        this._misplacedLogged = true;
        try { this._troubleLine(e.message); } catch {}
      }
      return e;
    };
    const checkPlaced = (dec) => {
      if (!dec || !dec.part || !Number.isFinite(dec.part.begin)) return;
      if (i === 0) {
        const own = Number(this.partSize) || Number(dec.decodedLen) || 0;
        if (own > 0 && dec.part.begin >= Math.floor(own / 2)) throw misplaced(`piece 1 holds file bytes from ${dec.part.begin}, expected 0 (the NZB's article list is missing its first article)`);
        return;
      }
      const ps = Number(this.partSize) || 0;
      if (!(ps > 0)) return;
      // A post that counts =ypart offsets from 0 (piece 1 said begin=0) has every begin one byte
      // low; compare on that post's own origin (review R7). Piece 1's begin=0 may also be a lone
      // off-by-one header on a post that counts from 1 (both earlier versions played that), so the
      // first later piece decides between exactly those two grids, and the grid is locked after.
      if (this._partOriginOpen) {
        if (dec.part.begin === i * ps) { this._partOrigin = 0; this._partOriginOpen = false; return; }
        if (dec.part.begin === i * ps - 1) { this._partOrigin = -1; this._partOriginOpen = false; return; }
      }
      const want = i * ps + this._partOrigin;
      if (dec.part.begin === want) return;
      if (Math.abs(dec.part.begin - want) >= Math.floor(ps / 2)) {
        throw misplaced(`piece ${i + 1} holds file bytes from ${dec.part.begin}, expected ${want} (the NZB's article list has a gap or a duplicate)`);
      }
      throw misplaced(`piece ${i + 1} starts at ${dec.part.begin}, expected ${want} (uneven yEnc parts)`);
    };
    const decodeAndCache = (raw, skip) => {
      // Reuse the already-verified full decode even on mid-segment seeks (skip > 0) instead of
      // decoding and CRC-checking the entire 750 KB article a second time.
      const reusedFull = !!(verified && verified.raw === raw && verified.dec);
      let dec = reusedFull ? verified.dec : decode(raw, skip > 0 ? { skipDecoded: skip } : undefined);
      const effectiveSkip = reusedFull ? 0 : skip;
      checkPlaced(dec);
      // A mid-segment skip past this article's real decoded size (short last/uneven
      // yEnc part, or a partSize grid that drifted) used to return 0 bytes. Remux
      // then threw "read out of range" and the player froze on Preparing.
      if (effectiveSkip > 0 && (!dec.data || dec.data.length === 0)) {
        dec = decode(raw);
        if (!dec.crcOk) throw new Error(`segment ${i} CRC mismatch`);
        if (dec.size !== null) this.size = dec.size;
        if (!this._closed) this._cachePut(i, dec.data, { pin });
        return markStart(dec.data, 0);
      }
      if (!dec.crcOk) throw new Error(`segment ${i} CRC mismatch`);
      if (!dec.intact) throw new Error(`segment ${i} is cut off or its length does not match its own header`);
      if (dec.size !== null) this.size = dec.size;
      // A malformed =ypart (begin without a valid end) would yield NaN here and poison ALL
      // offset→segment math (NaN segment indices). Only learn partSize from a sane header.
      if (dec.part && i === 0) {
        let ps = dec.part.end - dec.part.begin;
        // Some writers put an off-by-one =ypart end on an intact article (its checksum matched).
        // Learning the grid from that end shifted every later piece by one byte per piece, and the
        // strict start check would refuse a healthy post. The decoded length is the real size.
        if (Number.isFinite(ps) && Number.isFinite(dec.decodedLen) && Math.abs(ps - dec.decodedLen) === 1) ps = dec.decodedLen;
        if (Number.isFinite(ps) && ps > 0) {
          // yEnc 1.3 counts from 1 (begin=1 is stored as 0). begin=0 (stored as -1) marks a
          // writer that counts from 0: every later piece carries the same one-byte offset.
          this._setPartOrigin(dec.part.begin === -1 ? -1 : 0);
          this.partSize = ps;
          this._checkGrid();
        }
      }
      if (skip > 0 && reusedFull && dec.data && skip < dec.data.length) {
        const tail = Buffer.from(dec.data.subarray(skip));
        this._rememberSlice(i, skip, tail);
        // Keep slice-only caching for mid-segment seek expectations (e2e.test.js), while still
        // persisting/pinning the full decoded segment to disk cache when enabled.
        const disk = getSegmentDisk();
        const mid = this.segments[i] && this.segments[i].msgId;
        if (!this._closed && disk && disk.enabled && mid) {
          disk.put(mid, dec.data, {
            size: this.size,
            partSize: this.partSize,
            partOrigin: this._partOrigin,
            pin,
          });
        }
        return markStart(tail, skip);
      }
      if (effectiveSkip > 0) {
        if (!this._closed) this._rememberSlice(i, effectiveSkip, dec.data);
        return markStart(dec.data, effectiveSkip);
      }
      if (!this._closed) this._cachePut(i, dec.data, { pin });
      return markStart(dec.data, 0);
    };
    let rec = this.inflight.get(i);
    if (rec && priorityRank(priority) < priorityRank(rec.priority) && priorityRank(priority) <= priorityRank('playback')) {
      // The read-ahead copy may already be on the wire. Take whichever copy lands
      // first instead of waiting on the fast-lane re-fetch while the bytes sit ready.
      const boost = new AbortController();
      const unlink = addAbortListener(signal, () => boost.abort());
      const fast = this.pool.body(this.segments[i].msgId, priority, bodyOpts(boost.signal))
        .then((raw) => decodeAndCache(raw, 0));
      const ahead = (rec.skipDecoded || 0) === 0 ? rec.promise : null;
      return new Promise((resolve, reject) => {
        let settled = false;
        const win = (data) => {
          if (settled) return;
          settled = true;
          unlink();
          if (!boost.signal.aborted) boost.abort();
          resolve(data);
        };
        fast.then(win, (e) => {
          if (settled) return;
          if (signalAborted(signal)) { settled = true; unlink(); reject(e); return; }
          // A cancel we did not ask for (pipelined line draining) falls back to the read-ahead copy
          // like any other failure. Rejecting with ABORT_ERR here cut the player's response short.
          const lose = (e2) => { if (!settled) { settled = true; unlink(); reject(e2); } };
          // Only a copy that starts at or before the player's own byte can stand in (E2-1). A
          // lower-priority tail from later in the piece (moviehash, warm-up, byte check, an extent
          // read) was served as if it started at the player's byte: right length, wrong bytes.
          // Then fetch the whole piece once on the player's lane. Not via _fetchSegment: the
          // low-priority rec is still in flight there, so that would take this boost path again.
          if ((rec.skipDecoded || 0) <= skipDecoded) { rec.promise.then(win, lose); return; }
          this.pool.body(this.segments[i].msgId, priority, bodyOpts(signal))
            .then((raw) => decodeAndCache(raw, 0))
            .then(win, lose);
        });
        if (ahead) ahead.then(win, () => {});
      });
    }
    if (rec && (rec.skipDecoded || 0) > skipDecoded) rec = null;
    if (!rec) {
      const controller = new AbortController();
      rec = { consumers: 0, controller, priority, promise: null, skipDecoded };
      // drainMs: an abort of this fetch while it's ON THE WIRE lets the article finish (into the
      // cache, connection preserved) instead of destroying the connection; a still-queued fetch is
      // dequeued immediately either way. This is what keeps a 4K pause/skip storm from killing the
      // whole pool's connections and lagging the next seek behind a reconnect storm.
      // Delete only our own record: a seek can replace it (line above) and the newer fetch must
      // stay tracked so it is still cancelled when its readers leave.
      const own = rec;
      rec.promise = this.pool.body(this.segments[i].msgId, priority, bodyOpts(controller.signal)).then((raw) => {
        if (this.inflight.get(i) === own) this.inflight.delete(i);
        return decodeAndCache(raw, skipDecoded);
      }).catch((e) => { if (this.inflight.get(i) === own) this.inflight.delete(i); this._noteDeadPiece(i, e, priority); throw e; });
      this.inflight.set(i, rec);
    }
    rec.consumers++;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      rec.consumers = Math.max(0, rec.consumers - 1);
      if (typeof removeAbort === 'function') removeAbort();
      if (rec.consumers === 0 && this.inflight.get(i) === rec
          && !rec.controller.signal.aborted && signalAborted(signal)) {
        rec.controller.abort();
      }
    };
    let removeAbort = addAbortListener(signal, release);
    // A shared fetch can die with ABORT_ERR through no fault of THIS consumer: it joined a rec
    // whose last previous consumer had already aborted (the drain grace widens that window from
    // milliseconds to seconds). Swallowing that as "aborted" would silently TRUNCATE a live
    // reader's stream mid-file — instead, a consumer whose own signal is still live retries with
    // a fresh fetch (the settled rec has already left this.inflight).
    return rec.promise.then((data) => {
      if (this.cache.has(i)) return data;
      const startedAt = rec.skipDecoded || 0;
      if (startedAt > 0 && skipDecoded > startedAt) return markStart(data.subarray(skipDecoded - startedAt), skipDecoded);
      return data;
    }).catch((e) => {
      const isLowPriority = priorityRank(priority) >= priorityRank('readAhead');
      if (e && e.code === 'ABORT_ERR' && !signalAborted(signal) && !rec.yielded && !isLowPriority && !(opts && opts._abortRetried)) {
        return this._fetchSegment(i, priority, { ...(opts || {}), _abortRetried: true });
      }
      throw e;
    }).finally(release);
  }

  // Every provider that answered said no for good (430/451 or a corrupt copy on each), or two
  // different accounts both returned a corrupt copy. STAT still says the article exists, so
  // triage alone kept this mount "verified" while the player died at the same second on every
  // remount. Remember the piece; triage reports the mount blocked and the health poll moves the
  // player to the next release. One timeout mixed with a single corrupt copy never lands here.
  _noteDeadPiece(i, e, lane = '') {
    if (!e || !e.everyProviderDefinitive) return;
    this._deadPieces = this._deadPieces || new Map();
    if (this._deadPieces.has(i)) return;
    this._deadPieces.set(i, String(e.message || e.code || 'unreadable'));
    // This used to be silent. A read-ahead fetch can kill a piece the player never asked for, and
    // the cached health then switches the release with nothing in the log (Unraid 3.4.3, The Good
    // Doctor S05E15 at 10:11). Say which piece, which lane, and what every account answered.
    const total = Array.isArray(this.segments) ? this.segments.length : 0;
    const asked = Array.isArray(e.asked) && e.asked.length ? ` — ${e.asked.join(', ')}` : '';
    this._troubleLine(`health blocked: piece ${i + 1}${total ? `/${total}` : ''} marked dead on the ${lane || 'unknown'} lane (${e.code || 'unreadable'})${asked}`);
    if (this.health && this.health.verdict !== 'blocked') this.health = { ...this.health, verdict: 'blocked', dead: this._deadPieces.size };
  }
  // -1: piece 1 said begin=0 (a post that counts from 0, or a lone off-by-one header); left open
  // until the first later piece shows which grid the post uses. 0: yEnc 1.3, counts from 1.
  _setPartOrigin(origin) {
    // Review R8: anything else (a record from an older version has no field) is unknown: open,
    // so the first later piece decides between the two grids, exactly as for begin=0.
    if (origin === 0) { this._partOrigin = 0; this._partOriginOpen = false; return; }
    this._partOrigin = origin === -1 ? -1 : 0;
    this._partOriginOpen = true;
  }
  // What a saved map or disk record keeps: -1 (counts from 0, or piece 1 said begin=0 and no later
  // piece decided yet: reopens on replay), 0 (decided: counts from 1), null (unknown, still open).
  partOriginForStore() {
    if (this._partOrigin === -1) return -1;
    return this._partOriginOpen ? null : 0;
  }
  // Early grid check (owner answer D-02): once piece 0 has taught us partSize, the piece count must
  // be able to hold the file. If it cannot (a gap in the NZB's article list, or uneven parts), the
  // grid is wrong somewhere and later bytes would be served shifted. The mount is marked blocked
  // at once so Play switches release; piece 0 itself is fine and is not rejected. A one-article
  // file has no later piece that a wrong grid could shift, so it keeps today's behaviour.
  _checkGrid() {
    const n = Array.isArray(this.segments) ? this.segments.length : 0;
    const ps = Number(this.partSize) || 0;
    const size = Number(this.size);
    if (this._gridBroken || !(n > 1) || !(ps > 0) || !Number.isFinite(size) || !(size > 0)) return;
    if (size <= n * ps && size > (n - 1) * ps) return;
    this._gridBroken = `${n} pieces of ${ps} bytes cannot hold ${size} bytes (a gap in the NZB's article list or uneven yEnc parts)`;
    try { this._troubleLine(`health blocked: ${this._gridBroken}`); } catch {}
    if (this.health && this.health.verdict !== 'blocked') this.health = { ...this.health, verdict: 'blocked', dead: this.deadPieceCount() };
  }
  deadPieceCount() {
    return (this._deadPieces ? this._deadPieces.size : 0) + (this._gridBroken ? 1 : 0);
  }
  deadPieceReason() {
    if ((!this._deadPieces || !this._deadPieces.size) && this._gridBroken) return `unreadable layout: ${this._gridBroken}`;
    if (!this._deadPieces || !this._deadPieces.size) return '';
    const [i, why] = this._deadPieces.entries().next().value;
    return `piece ${i + 1}/${this.segments.length} unreadable on every provider: ${why}`;
  }

  cancelReadAhead() {
    this.readAheadEpoch++;
  }

  close() {
    this._closed = true;
    this.cancelReadAhead();
    if (this._diskInflight) this._diskInflight.clear();
    for (const rec of this.inflight.values()) {
      if (rec && rec.controller && !rec.controller.signal.aborted) {
        rec.yielded = true;
        try { rec.controller.abort(); } catch {}
      }
    }
    this.inflight.clear();
    if (this.sharedCacheBudget) {
      for (const i of [...this.cache.keys()]) this._cacheDrop(i);
    } else {
      this.cache.clear();
      this.cacheBytes = 0;
    }
    this.sliceCache.clear();
    if (this._audioStreams instanceof Map) {
      for (const s of this._audioStreams.values()) {
        if (s && s !== this && typeof s.close === 'function') { try { s.close(); } catch {} }
      }
      this._audioStreams.clear();
    }
  }

  // The player needs piece N now. Later articles already on the only line would make N wait
  // 40s (house soak: 1 MB ahead, piece took 45s). Drop spare read-ahead so that line is free.
  _yieldReadAhead(keepIndex) {
    for (const [i, rec] of this.inflight) {
      if (i === keepIndex || !rec) continue;
      if (priorityRank(rec.priority) < priorityRank('readAhead')) continue;
      rec.yielded = true;
      try { rec.controller.abort(); } catch {}
    }
  }

  // Read [start, end) — returns an async generator of Buffers, with read-ahead.
  async *read(start, end, opts = {}) {
    if (typeof opts === 'string') opts = { priority: opts };
    const priority = opts.priority || 'playback';
    let activePriority = priority;
    const signal = opts.signal || null;
    // Multiple readers may legitimately touch the same mount at once: the active
    // player, playback warmup, probes, subtitle extraction, or sequential HTTP
    // ranges. Starting one read must not silently disable another reader's
    // future read-ahead; only a true interrupted request/seek calls
    // cancelReadAhead() and advances this epoch.
    let readAheadEpoch = this.readAheadEpoch;
    const aborted = () => !!(signal && signal.aborted);
    if (this.partSize === null) await this.mount(priority);
    end = Math.min(end, this.size);
    let offset = start;
    this.playbackStats.reads++;
    if (priority === 'playback' || priority === 'startup' || priority === 'seek') {
      this.lastPlaybackOffset = start;
    }
    while (offset < end) {
      if (priority === 'playback' || priority === 'startup' || priority === 'seek') {
        this.lastPlaybackOffset = offset;
      }
      if (aborted()) return;
      this._resetExpiredAdaptiveReadAhead();
      const segIdx = this._segForOffset(offset);
      const segStart = segIdx * this.partSize;
      const from = offset - segStart;
      const wasCached = this.cache.has(segIdx);
      const waitStart = Date.now();
      // Start the needed playback/startup/seek segment FIRST so _yieldReadAhead() cancels only
      // stale pre-seek work and activePriority gets first pick of any idle NNTP line. Then kick
      // read-ahead for segIdx+1..segIdx+readAhead so it pipelines cleanly instead of being
      // immediately aborted by our own fetch.
      const segP = this._fetchSegment(segIdx, activePriority, {
        signal, skipDecoded: wasCached ? 0 : from, pin: priority === 'seek' || opts.pin === true,
      });
      if (priority !== 'background' && priority !== 'health' && readAheadEpoch === this.readAheadEpoch && !aborted()) {
        // A RAR volume ends in pieces no extent needs. Fetching one anyway could mark it dead and
        // block a release whose video bytes are all there.
        const aheadEnd = Math.min(this.segments.length, Number.isFinite(opts.aheadEnd) ? opts.aheadEnd : Infinity);
        for (let a = 1; a <= this.readAhead; a++) {
          const n = segIdx + a;
          if (n < aheadEnd && !this.cache.has(n) && !this.inflight.has(n)) {
            this._fetchSegment(n, 'readAhead', { signal }).catch(() => {});
          }
        }
      }
      let data;
      try {
        data = await segP;
      } catch (e) {
        if (aborted()) return;
        let err = e;
        if (e && e.code === 'ABORT_ERR') {
          // Our own request is still open, so someone else's cancel (a pipelined line draining, a
          // shared fetch whose other readers left) killed this piece. Returning here ended the
          // HTTP body short of its Content-Length and the player waited 30s for bytes that never
          // came. Fetch it once more on our own; if that fails too, fail loudly.
          try {
            data = await this._fetchSegment(segIdx, activePriority, { signal, skipDecoded: wasCached ? 0 : from, pin: priority === 'seek' || opts.pin === true });
            err = null;
          } catch (e2) {
            if (aborted()) return;
            err = e2;
          }
        }
        if (err) {
          // A second cancel is not the source's fault; do not count it against the release.
          if (err.code !== 'ABORT_ERR') this._noteFailedPiece(segIdx, activePriority, err);
          throw err;
        }
      }
      const waitMs = Date.now() - waitStart;
      if (wasCached) this.playbackStats.cacheHits++;
      else {
        this.playbackStats.segmentWaits++;
        this.playbackStats.segmentWaitMs += waitMs;
        this.playbackStats.maxSegmentWaitMs = Math.max(this.playbackStats.maxSegmentWaitMs, waitMs);
        if (activePriority === 'playback') this._maybeBoostReadAhead(waitMs);
        if (waitMs >= this.slowPieceMs && (activePriority === 'playback' || activePriority === 'startup' || activePriority === 'seek')) {
          this._noteSlowPiece(segIdx, waitMs, activePriority);
        }
      }
      if (activePriority === 'startup' || activePriority === 'seek') activePriority = 'playback';
      if (aborted()) return;
      // On a seek ExoPlayer opens the new Range before the server sees the old socket close, so
      // the old request's cancelReadAhead() lands AFTER this reader captured the epoch. It then
      // never read ahead again: one article at a time after every skip, and the Shield sat 30s on
      // a spinner until its watchdog reopened the stream (The Rookie, 28:05). The cancel already
      // stopped the stale prefetch; a reader that is still live and just got its piece resumes.
      if (readAheadEpoch !== this.readAheadEpoch) readAheadEpoch = this.readAheadEpoch;
      // Slice by where these bytes START in the piece. Deciding by "is the piece in the cache now?"
      // skipped the head twice when read-ahead cached the whole piece while our tail fetch was out:
      // the player got bytes from the wrong offset (Shield, 10:02: MKV element size 335 MB ->
      // ArrayIndexOutOfBounds, PARSING_CONTAINER_MALFORMED, a 52 s audio jump).
      let startInBuf = sliceStartFor(data, from, this.cache.has(segIdx));
      if (startInBuf < 0) {
        // A tail that starts after our byte cannot serve it: fetch the whole piece instead.
        data = await this._fetchSegment(segIdx, activePriority, { signal, skipDecoded: 0 });
        startInBuf = sliceStartFor(data, from, this.cache.has(segIdx));
        if (startInBuf < 0) throw new Error(`piece ${segIdx + 1} came back starting after byte ${from} twice`);
      }
      let want = Math.min(data.length - startInBuf, end - offset);
      if (want <= 0 && from > 0 && !this.cache.has(segIdx)) {
        data = await this._fetchSegment(segIdx, activePriority, { signal, skipDecoded: 0 });
        const retryFrom = sliceStartFor(data, from, this.cache.has(segIdx));
        if (retryFrom < 0) throw new Error(`piece ${segIdx + 1} came back starting after byte ${from} twice`);
        want = Math.min(data.length - retryFrom, end - offset);
        if (want > 0) {
          this.playbackStats.segmentsServed++;
          this.playbackStats.readBytes += want;
          yield data.subarray(retryFrom, retryFrom + want);
          offset += want;
          continue;
        }
      }
      if (want <= 0) {
        // Short/uneven yEnc part: keep the file clock aligned so remux does not
        // die with "read out of range" (The Paper froze at ~19s / 8MB).
        const slotEnd = Math.min(end, this.size, (segIdx + 1) * this.partSize);
        const hole = slotEnd - offset;
        if (hole > 0) {
          // Zeros in the picture look like a glitch or a container parse error. Count them and say
          // so in the log, unless this is the final (legitimately short) slot.
          this.playbackStats.holes = (this.playbackStats.holes || 0) + 1;
          if (slotEnd < this.size && (this.playbackStats.holes === 1 || this.playbackStats.holes % 50 === 0)) {
            this._troubleLine(`${this.playbackStats.holes} piece(s) shorter than their slot were padded with zeros (uneven yEnc parts)`);
          }
          this.playbackStats.segmentsServed++;
          this.playbackStats.readBytes += hole;
          yield Buffer.alloc(hole);
          offset += hole;
          continue;
        }
        throw new Error(`read out of range: seg ${segIdx} off ${offset} size=${this.size} part=${this.partSize} piece=${data ? data.length : 0} from=${from}`);
      }
      this.playbackStats.segmentsServed++;
      this.playbackStats.readBytes += want;
      yield data.subarray(startInBuf, startInBuf + want);
      offset += want;
    }
  }

  // The same byte range rebuilt straight from the articles, past every cache and placed by each
  // article's own =ypart header instead of the slot grid. Only the byte check uses this.
  async freshBytes(start, end, { signal = null } = {}) {
    if (this.partSize === null) await this.mount('background');
    end = Math.min(end, this.size);
    const first = this._segForOffset(start);
    const last = this._segForOffset(end - 1);
    const out = Buffer.alloc(Math.max(0, end - start));
    const pieces = [];
    // Window-relative [from, to) of the slots whose article could not be re-read. Those bytes stay
    // zero in `out` and say nothing about the file. A short article is NOT listed: the tail of its
    // slot is the hole read() pads with zeros, so the player got those zeros too.
    const unread = [];
    const fetchOne = async (i) => {
      const piece = { i, slot: i * this.partSize, crcOk: false, intact: false, offGrid: false };
      pieces.push(piece);
      try {
        const raw = await this.pool.body(this.segments[i].msgId, 'background', { signal, viewer: this.viewerId || this.id });
        const dec = decode(raw);
        piece.crcOk = dec.crcOk;
        piece.intact = dec.intact;
        piece.complete = dec.complete;
        let begin = dec.part && Number.isFinite(dec.part.begin) ? dec.part.begin : piece.slot;
        // A post that counts =ypart from 0 writes every begin one byte low (see checkPlaced). Play
        // already allows for that; without it here the byte check blamed Triboon for good bytes.
        if (begin === piece.slot - 1 && (i === 0 || this._partOrigin === -1 || this._partOriginOpen)) begin = piece.slot;
        piece.offGrid = begin !== piece.slot;
        const from = Math.max(begin, start);
        const to = Math.min(begin + dec.data.length, end);
        if (to > from) dec.data.copy(out, from - start, from - begin, to - begin);
        const missing = piece.offGrid ? 0 : Math.max(0, Math.min(this.partSize, this.size - piece.slot) - dec.data.length);
        if (dec.crcOk && dec.intact) piece.short = missing; // served as posted, the rest padded on play
        else if (missing > 0) {
          // A cut or corrupt copy: play refuses it, so the rest of its slot is not padding the
          // player got. Those zeros were not re-read either.
          const gapFrom = Math.max(piece.slot + dec.data.length, start);
          const gapTo = Math.min(piece.slot + this.partSize, end);
          if (gapTo > gapFrom) unread.push([gapFrom - start, gapTo - start]);
        }
      } catch (e) {
        piece.error = String((e && e.message) || e).slice(0, 100);
        const from = Math.max(piece.slot, start);
        const to = Math.min(piece.slot + this.partSize, end);
        if (to > from) unread.push([from - start, to - start]);
      }
    };
    const queue = [];
    for (let i = first; i <= last; i++) queue.push(i);
    await Promise.all(Array.from({ length: 4 }, async () => {
      while (queue.length) await fetchOne(queue.shift());
    }));
    return { buf: out, pieces, edges: [], unread };
  }

  // Random-access for header parsing: fetches ONLY the segments covering [start, start+len),
  // in parallel, with no read-ahead — header peeks must not flood the pool with prefetch.
  async readAt(start, len, opts = {}) {
    if (typeof opts === 'string') opts = { priority: opts };
    const priority = opts.priority || 'startup';
    const signal = opts.signal || (priority === 'startup' ? this.mountSignal : null);
    if (this.partSize === null) await this.mount(priority, { signal });
    const end = Math.min(start + len, this.size);
    if (start >= end) return Buffer.alloc(0);
    const first = this._segForOffset(start);
    const last = this._segForOffset(end - 1);
    const parts = await Promise.all(
      Array.from({ length: last - first + 1 }, (_, k) => this._fetchSegment(first + k, priority, { signal }))
    );
    const base = first * this.partSize;
    const buf = parts.length === 1 ? parts[0] : Buffer.concat(parts);
    return buf.subarray(start - base, end - base);
  }

  // Health triage: STAT `sampleCount` segments in parallel and verdict the sample.
  // Retry-only-missing (SABnzbd 5.1's semantic, adapted to sampling): the probe budget is spent by
  // PRIORITY — known failures first (a 430 can heal via another provider or late propagation),
  // then segments never sampled, then the least-recently-proven. Repeat triages therefore retry
  // the real failures and GROW coverage instead of re-proving the same random picks, while the
  // budget itself is never shrunk — a wide sweep (sampleCount >= segments) still samples
  // everything, so new mid-session rot (takedowns during playback) is found exactly as before.
  async triage(sampleCount = 6) {
    const now = Date.now();
    this._statOkAt = this._statOkAt || new Map(); // segment index -> last proved-at
    this._statMissing = this._statMissing || new Set();
    const want = Math.min(sampleCount, this.segments.length);
    const idxs = new Set();
    for (const i of [0, this.segments.length - 1]) if (!this._statOkAt.has(i)) idxs.add(i);
    for (const i of this._statMissing) { if (idxs.size >= want) break; idxs.add(i); }
    // Random sample WITHOUT replacement: guarded random draws could under-fill the budget on an
    // unlucky run (a triage that probes 3 of its 4 slots skews the verdict math and flakes).
    if (idxs.size < want) {
      const unproven = [];
      for (let i = 0; i < this.segments.length; i++) {
        if (!this._statOkAt.has(i) && !this._statMissing.has(i) && !idxs.has(i)) unproven.push(i);
      }
      while (idxs.size < want && unproven.length) {
        idxs.add(unproven.splice(Math.floor(Math.random() * unproven.length), 1)[0]);
      }
    }
    if (idxs.size < want) {
      const byAge = [...this._statOkAt.entries()].filter(([i]) => !idxs.has(i)).sort((a, b) => a[1] - b[1]);
      for (const [i] of byAge) { if (idxs.size >= want) break; idxs.add(i); }
    }
    const list = [...idxs];
    const samples = await Promise.all(list.map((i) => statSample(this.pool, this.segments[i].msgId)));
    samples.forEach((r, k) => {
      // Only a real answer moves a piece between proven and missing. An inconclusive check (an
      // account threw while another said 430) leaves the piece where it was.
      if (r.state === 'ok') { this._statOkAt.set(list[k], now); this._statMissing.delete(list[k]); }
      else if (r.state === 'missing') { this._statMissing.add(list[k]); this._statOkAt.delete(list[k]); }
    });
    const prev = this.health;
    const dead = this.deadPieceCount();
    this.health = healthFromSamples(prev, samples, dead);
    // A piece that decodes wrong on every provider still STATs fine. That is not "degraded".
    if (dead > 0) { this.health.dead = dead; this.health.reason = this.deadPieceReason(); }
    if (this.health.verdict === 'blocked' && !(prev && prev.verdict === 'blocked')) {
      this._troubleLine(blockedLine(this.health, samples, list, this.segments.length));
    }
    return this.health;
  }
}

// Where in its segment a decoded buffer starts (0 = the whole piece, N = a tail from byte N).
const BUF_START = new WeakMap();
function markStart(buf, start) {
  if (buf && typeof buf === 'object') BUF_START.set(buf, Math.max(0, Number(start) || 0));
  return buf;
}
// Offset inside `data` of segment byte `from`. Untagged buffers keep the old rule. -1 = these
// bytes start AFTER `from` (E2-1): they cannot serve it, and clamping to 0 served wrong bytes.
function sliceStartFor(data, from, inCache) {
  const start = data && typeof data === 'object' ? BUF_START.get(data) : undefined;
  if (start === undefined) return inCache ? from : 0;
  if (start > from) return -1;
  return from - start;
}

// One health STAT for triage: 'ok', 'missing' (every account asked said 430, or is remembered
// to), 'unreachable' (no account answered at all) or 'inconclusive' (an account could not say yes
// or no). Only ok/missing count toward a verdict.
function statSample(pool, msgId) {
  const trace = [];
  return pool.stat(msgId, 'health', { throwIfUnreachable: true, trace })
    .then((ok) => ({ state: ok ? 'ok' : 'missing', trace }))
    .catch((e) => ({ state: e && e.code === 'NO_PROVIDER' ? 'unreachable' : 'inconclusive', trace, code: (e && (e.code || e.message)) || 'error' }));
}

// The verdict rule, shared by flat and archive mounts. With no conclusive sample the previous
// verdict stands: "nothing answered" is neither proof of health nor proof of rot.
function healthFromSamples(prev, samples, dead = 0) {
  const checkedAt = new Date().toISOString();
  const reached = samples.filter((r) => r.state === 'ok' || r.state === 'missing');
  const missing = reached.filter((r) => r.state === 'missing').length;
  const inconclusive = samples.filter((r) => r.state === 'inconclusive').length;
  if (!dead && samples.length && !reached.length) {
    const out = { verdict: (prev && prev.verdict) || 'unverified', missing: 0, sampled: 0, checkedAt };
    if (inconclusive) out.inconclusive = inconclusive; else out.unreachable = true;
    return out;
  }
  const out = {
    verdict: dead > 0 ? 'blocked' : missing === 0 ? 'verified' : ((reached.length >= 2 || reached.length === samples.length) && missing >= reached.length / 2) ? 'blocked' : 'degraded',
    missing,
    sampled: reached.length,
    checkedAt,
  };
  if (inconclusive) out.inconclusive = inconclusive;
  return out;
}

// One log line when a mount turns blocked: which rule fired and what each account said for the
// pieces that were not proven present. debug.fail keeps 400 characters, so it stays compact.
function blockedLine(health, samples, idxs, total) {
  const branch = health.dead > 0
    ? `dead piece (${health.reason || 'unreadable on every provider'})`
    : `${health.missing}/${health.sampled} sampled pieces missing${health.inconclusive ? `, ${health.inconclusive} inconclusive` : ''}`;
  const bad = samples.map((r, k) => ({ r, i: idxs[k] })).filter(({ r }) => r.state !== 'ok').slice(0, 4)
    .map(({ r, i }) => `piece ${i + 1}${total ? `/${total}` : ''} ${r.state}: ${(r.trace || []).join(', ') || r.code || '-'}`);
  return `health blocked: ${branch}${bad.length ? ` — ${bad.join('; ')}` : ''}`;
}

class VirtualFile extends NzbFileStream {
  constructor(pool, nzbXml, opts) {
    const nzb = parseNzb(nzbXml);
    super(pool, pickPrimaryFile(nzb), opts);
  }
}

module.exports = {
  VirtualFile, NzbFileStream, SharedCacheBudget, statSample, healthFromSamples, blockedLine,
  _sliceStartFor: sliceStartFor, _markStart: markStart,
};
