'use strict';
// Disk copy of decoded articles. RAM still serves the next seconds.
// This store is for "I already downloaded this." Default off.
// Play never waits on a write. A full closet deletes the oldest pieces.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const zlib = require('zlib');

// Checksum of a decoded piece as it was written. A blob read back must match it: the length alone
// let a piece zeroed on disk (a crash between write and flush, a bad sector) reach the player.
const blobCrc = typeof zlib.crc32 === 'function' ? (buf) => zlib.crc32(buf) >>> 0 : () => null;

const FLUSH_BYTES = 16 * 1024 * 1024;
const QUEUE_CAP_BYTES = 64 * 1024 * 1024;

function articleKey(messageId) {
  const id = String(messageId || '').replace(/[<>]/g, '').trim();
  if (!id) return '';
  return crypto.createHash('sha256').update(id).digest('hex');
}

// The =ypart origin of a post (review R7/R8): -1 counts from 0, 0 counts from 1, null = unknown
// (a record from an older version, or a grid not decided yet). Unknown leaves the grid open.
function knownOrigin(x) {
  return x === -1 || x === 0 ? x : null;
}

class SegmentDiskCache {
  constructor(opts = {}) {
    this.dir = opts.dir || '';
    this.maxBytes = opts.maxBytes > 0 ? Math.floor(opts.maxBytes) : 10 * 1024 * 1024 * 1024;
    this.enabled = opts.enabled === true && !!this.dir;
    this.index = new Map();
    this.bytes = 0;
    this.queue = [];
    this.queuedBytes = 0;
    this.hits = 0;
    this.misses = 0;
    this.writes = 0;
    this.evictions = 0;
    this._loaded = false;
    this._loading = null;
    this._flushing = null;
    this._timer = null;
    this._indexTimer = null;
  }

  configure({ dir, enabled, maxBytes } = {}) {
    if (dir && dir !== this.dir) {
      this.dir = dir;
      this._loaded = false;
      this.index.clear();
      this.bytes = 0;
    }
    const shrunk = maxBytes > 0 && Math.floor(maxBytes) < this.maxBytes;
    if (maxBytes > 0) this.maxBytes = Math.floor(maxBytes);
    this.enabled = enabled === true && !!this.dir;
    if (!this.enabled) this._clearTimers();
    else if (shrunk && this._loaded && this.bytes > this.maxBytes) {
      this._evict().then(() => this._scheduleIndex()).catch(() => {});
    }
  }

  stats() {
    return {
      enabled: this.enabled,
      bytes: this.bytes,
      maxBytes: this.maxBytes,
      entries: this.index.size,
      hits: this.hits,
      misses: this.misses,
      writes: this.writes,
      evictions: this.evictions,
      queuedBytes: this.queuedBytes,
    };
  }

  async get(messageId) {
    if (!this.enabled) return null;
    const key = articleKey(messageId);
    if (!key) return null;
    await this._ensureLoaded();
    const rec = this.index.get(key);
    if (!rec) {
      this.misses++;
      return null;
    }
    try {
      const data = await fs.promises.readFile(this._blobPath(key));
      // A record with no checksum (written by an older version) cannot be proven: read it again
      // from the network once, which writes it back with one.
      const crc = blobCrc(data);
      if (data.length !== rec.bytes || (crc !== null && rec.crc !== crc)) {
        await this._drop(key);
        this.misses++;
        return null;
      }
      rec.at = Date.now();
      // Maintain O(1) insertion-LRU order in this.index so _evict never O(N log N)-sorts 100k+ keys.
      this.index.delete(key);
      this.index.set(key, rec);
      this.hits++;
      this._scheduleIndex();
      return { data, size: rec.size, partSize: rec.partSize, partOrigin: knownOrigin(rec.partOrigin) };
    } catch {
      await this._drop(key);
      this.misses++;
      return null;
    }
  }

  pin(messageId) {
    if (!this.enabled) return;
    const key = articleKey(messageId);
    if (!key) return;
    const job = this.queue.find((item) => item.key === key);
    if (job) job.pin = true;
    const rec = key && this.index.get(key);
    if (!rec) return;
    rec.pin = true;
    rec.pinAt = Date.now();
    this._scheduleIndex();
  }

  put(messageId, buf, meta = {}) {
    if (!this.enabled || !buf || !buf.length) return;
    if (buf.length > this.maxBytes) return;
    if (this.queuedBytes + buf.length > QUEUE_CAP_BYTES) return;
    const key = articleKey(messageId);
    if (!key) return;
    const prior = this.queue.find((job) => job.key === key);
    if (prior) {
      this.queuedBytes -= prior.buf.length;
      prior.buf = buf;
      prior.size = meta.size;
      prior.partSize = meta.partSize;
      prior.partOrigin = knownOrigin(meta.partOrigin);
      if (meta.pin === true) prior.pin = true;
      this.queuedBytes += buf.length;
    } else {
      this.queue.push({
        key,
        buf,
        size: Number.isFinite(meta.size) ? meta.size : null,
        partSize: Number.isFinite(meta.partSize) ? meta.partSize : null,
        // -1 for a post that counts =ypart offsets from 0 (review R7); the header is not kept.
        partOrigin: knownOrigin(meta.partOrigin),
        pin: meta.pin === true,
      });
      this.queuedBytes += buf.length;
    }
    if (this.queuedBytes >= FLUSH_BYTES) this.flush({ saveIndex: false });
    else this._scheduleFlush();
  }

  flush({ saveIndex = true } = {}) {
    if (this._flushing) return saveIndex ? this._flushing.then(() => this._saveIndex()) : this._flushing;
    this._clearFlushTimer();
    this._flushing = this._flushNow({ saveIndex }).finally(() => {
      this._flushing = null;
      // Drain items queued while the previous flush was writing so the queue can never wedge at 64 MB.
      if (this.enabled && this.queue.length) {
        if (this.queuedBytes >= FLUSH_BYTES) this.flush({ saveIndex: false });
        else this._scheduleFlush();
      }
    });
    return this._flushing;
  }

  async clear() {
    this._gen = (this._gen || 0) + 1;
    this._clearTimers();
    this.queue = [];
    this.queuedBytes = 0;
    if (this._loading) { try { await this._loading; } catch {} }
    if (this._flushing) { try { await this._flushing; } catch {} }
    if (this._savingIndex) { try { await this._savingIndex; } catch {} }
    this.index.clear();
    this.bytes = 0;
    this._loaded = true;
    if (!this.dir) return;
    await fs.promises.rm(this.dir, { recursive: true, force: true });
  }

  async _ensureLoaded() {
    if (this._loaded) return;
    if (!this._loading) this._loading = this._load().finally(() => { this._loading = null; });
    await this._loading;
  }

  async _load() {
    const gen = this._gen || 0;
    this.index.clear();
    this.bytes = 0;
    if (!this.dir) {
      this._loaded = true;
      return;
    }
    try {
      const raw = await fs.promises.readFile(path.join(this.dir, 'index.json'), 'utf8');
      if (gen !== (this._gen || 0)) return;
      const parsed = JSON.parse(raw);
      const entries = parsed && parsed.entries ? parsed.entries : {};
      for (const [key, rec] of Object.entries(entries)) {
        if (!/^[a-f0-9]{64}$/.test(key) || !rec || !(rec.bytes > 0)) continue;
        this.index.set(key, {
          bytes: rec.bytes,
          crc: Number.isInteger(rec.crc) ? rec.crc >>> 0 : null,
          size: rec.size ?? null,
          partSize: rec.partSize ?? null,
          partOrigin: knownOrigin(rec.partOrigin),
          at: rec.at || 0,
          pin: rec.pin === true,
          pinAt: rec.pinAt || 0,
        });
        this.bytes += rec.bytes;
      }
    } catch {
      // Missing index is a cold closet.
    }
    if (gen === (this._gen || 0)) this._loaded = true;
  }

  async _flushNow({ saveIndex = false } = {}) {
    const gen = this._gen || 0;
    if (!this.enabled || !this.dir) {
      this.queue = [];
      this.queuedBytes = 0;
      return;
    }
    await this._ensureLoaded();
    if (gen !== (this._gen || 0)) return;
    const jobs = this.queue;
    this.queue = [];
    this.queuedBytes = 0;
    await fs.promises.mkdir(this.dir, { recursive: true });
    for (const job of jobs) {
      if (gen !== (this._gen || 0)) return;
      let tmp = null;
      try {
        const dest = this._blobPath(job.key);
        await fs.promises.mkdir(path.dirname(dest), { recursive: true });
        tmp = `${dest}.${process.pid}.${(this._tmpSeq = (this._tmpSeq || 0) + 1)}.tmp`;
        await fs.promises.writeFile(tmp, job.buf);
        await fs.promises.rename(tmp, dest);
        tmp = null;
        const prior = this.index.get(job.key);
        if (prior) {
          this.bytes -= prior.bytes;
          this.index.delete(job.key);
        }
        const priorPin = prior && prior.pin === true;
        this.index.set(job.key, {
          bytes: job.buf.length,
          crc: blobCrc(job.buf),
          size: job.size,
          partSize: job.partSize,
          partOrigin: knownOrigin(job.partOrigin),
          at: Date.now(),
          pin: job.pin === true || priorPin,
          pinAt: job.pin === true ? Date.now() : ((prior && prior.pinAt) || 0),
        });
        this.bytes += job.buf.length;
        this.writes++;
      } catch {
        if (tmp) await fs.promises.rm(tmp, { force: true }).catch(() => {});
        // A failed copy must not stall Play. The article stays in RAM.
      }
    }
    if (gen !== (this._gen || 0)) return;
    await this._evict();
    if (saveIndex) await this._saveIndex();
    else this._scheduleIndex();
  }

  async _evict() {
    if (this.bytes <= this.maxBytes) return;
    const pinCap = Math.max(1, Math.floor(this.maxBytes * 0.2));
    let pinned = 0;
    for (const rec of this.index.values()) if (rec.pin) pinned += rec.bytes;
    if (pinned > pinCap) {
      const pins = [...this.index.entries()].filter(([, rec]) => rec.pin)
        .sort((a, b) => (a[1].pinAt || 0) - (b[1].pinAt || 0));
      for (const [, rec] of pins) {
        if (pinned <= pinCap) break;
        rec.pin = false;
        pinned -= rec.bytes;
      }
    }
    // this.index is maintained in insertion-LRU order (oldest first); walk directly without copying.
    for (const [key, rec] of this.index) {
      if (this.bytes <= this.maxBytes) break;
      if (this.index.size <= 1) break;
      if (rec.pin) continue;
      await this._drop(key);
      this.evictions++;
    }
  }

  async _drop(key) {
    const rec = this.index.get(key);
    if (!rec) return;
    this.index.delete(key);
    this.bytes = Math.max(0, this.bytes - rec.bytes);
    try { await fs.promises.rm(this._blobPath(key), { force: true }); } catch {}
  }

  _saveIndex() {
    if (!this.dir) return Promise.resolve();
    const run = async () => {
      const gen = this._gen || 0;
      const entries = {};
      for (const [key, rec] of this.index) entries[key] = rec;
      const dest = path.join(this.dir, 'index.json');
      const tmp = `${dest}.${process.pid}.${(this._tmpSeq = (this._tmpSeq || 0) + 1)}.tmp`;
      try {
        await fs.promises.mkdir(this.dir, { recursive: true });
        if (gen !== (this._gen || 0)) return;
        await fs.promises.writeFile(tmp, JSON.stringify({ v: 1, entries }));
        if (gen !== (this._gen || 0)) {
          await fs.promises.rm(tmp, { force: true }).catch(() => {});
          return;
        }
        await fs.promises.rename(tmp, dest);
      } catch {
        try { await fs.promises.rm(tmp, { force: true }); } catch {}
      }
    };
    const prev = this._savingIndex || Promise.resolve();
    const next = prev.catch(() => {}).then(run);
    this._savingIndex = next.finally(() => {
      if (this._savingIndex === next) this._savingIndex = null;
    });
    return this._savingIndex;
  }

  _blobPath(key) {
    return path.join(this.dir, key.slice(0, 2), key);
  }

  _scheduleFlush() {
    if (this._timer) return;
    this._timer = setTimeout(() => {
      this._timer = null;
      this.flush({ saveIndex: false });
    }, 50);
    if (this._timer.unref) this._timer.unref();
  }

  _scheduleIndex() {
    if (this._indexTimer) return;
    this._indexTimer = setTimeout(() => {
      this._indexTimer = null;
      this._saveIndex();
    }, 15000);
    if (this._indexTimer.unref) this._indexTimer.unref();
  }

  _clearFlushTimer() {
    if (this._timer) clearTimeout(this._timer);
    this._timer = null;
  }

  _clearTimers() {
    this._clearFlushTimer();
    if (this._indexTimer) clearTimeout(this._indexTimer);
    this._indexTimer = null;
  }
}

let active = null;

function getSegmentDisk() {
  return active;
}

function configureSegmentDisk(opts) {
  if (!opts || !opts.dir) {
    if (active) active.configure({ enabled: false });
    return active;
  }
  if (!active) active = new SegmentDiskCache(opts);
  else active.configure(opts);
  return active;
}

module.exports = {
  SegmentDiskCache, articleKey, getSegmentDisk, configureSegmentDisk, FLUSH_BYTES,
};
