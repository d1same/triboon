'use strict';
// Stdlib JSON persistence (zero deps). One JSON document per "table", written atomically
// (write .tmp then rename) so a crash mid-write never corrupts the live file. In-memory cache
// with debounced flush keeps reads fast. Swap to node:sqlite (Node 22+) behind this interface.

const fs = require('fs');
const path = require('path');

// Synchronous short sleep for boot-time read retries. Only ever runs when a file is momentarily
// locked (AV/installer); reads are cached after the first success, so this never hits the hot path.
function sleepMs(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
  catch { const end = Date.now() + ms; while (Date.now() < end) { /* spin fallback */ } }
}

// Tables that hold the user's real, hard-to-recreate state. In "safe mode" (secret unreadable at
// boot) writes to these are frozen so a temporary-key session can't overwrite the intact data on disk.
const CRITICAL_TABLES = new Set(['secret', 'users', 'settings']);
// A rename that fails because something holds the live file (Windows AV, an open reader) is the
// only case that earns the non-atomic in-place write. A full disk fails the temp write instead.
const RENAME_LOCK_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
function isRenameLock(e) { return !!(e && RENAME_LOCK_CODES.has(e.code)); }

class Store {
  constructor(dir = process.env.TRIBOON_DATA || path.join(__dirname, '..', 'data')) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(dir, 0o700); } catch {}
    this.cache = new Map();   // table -> object
    this.unreadable = new Set(); // tables whose file is there but gave up on its last read
    this.dirty = new Set();
    this.timer = null;
    // Debounced-path flush throttle: table -> minimum ms between BACKGROUND flushes. High-frequency
    // writers (watch beacons every 10s/viewer, per-browse tmdb-cache misses, multi-MB EPG/channel/
    // library payloads) used to re-serialize + rewrite the whole table ~every 50ms of activity — on
    // the same event loop serving Range bytes and NNTP data. Explicit flush()/close() IGNORE these
    // (durability on demand); the loss window on crash is at most the interval, and every throttled
    // table is either rebuildable (caches) or loses only seconds of progress (watch).
    this.flushIntervals = {};
    this._lastFlushAt = new Map();
    this._flushingAsync = false;
    this._asyncFlush = null;
    this._syncWrites = new Map(); // table -> sync writes so far, so a slower async write cannot land last
    this._tmpSeq = 0;
    this._scrubStaleTmps();
  }

  // Windows rename can fail (AV/another reader locks the live file). The fallback then writes
  // in place and used to leave table.json.tmpN behind forever. A long-running box accumulated
  // hundreds of leftover watch/verdict copies. Boot + failed-rename cleanup keep data/ tidy.
  _scrubStaleTmps() {
    let names = [];
    try { names = fs.readdirSync(this.dir); } catch { return 0; }
    let n = 0;
    for (const name of names) {
      if (!/\.json\.tmp\d+$/.test(name)) continue;
      this._unlinkTmp(path.join(this.dir, name));
      n++;
    }
    if (n) {
      try { console.log(`[store] boot removed ${n} leftover tmp file(s)`); } catch {}
    }
    return n;
  }

  _unlinkTmp(tmp) {
    try { fs.unlinkSync(tmp); } catch {}
  }

  _file(table) { return path.join(this.dir, `${table}.json`); }

  read(table, fallback = {}) {
    if (this.cache.has(table)) return this.cache.get(table);
    const file = this._file(table);
    // Short negative-cache cooldown so an unreadable/corrupt JSON table does not freeze the event
    // loop for 600ms (Atomics.wait) on every incoming request; still re-checks immediately if the
    // file's mtime or size changed on disk or after 1.5s.
    this._unreadableMeta = this._unreadableMeta || new Map();
    const neg = this._unreadableMeta.get(table);
    if (neg && Date.now() < neg.until) {
      try {
        const st = fs.statSync(file);
        if (st.mtimeMs === neg.mtimeMs && st.size === neg.size) return fallback;
      } catch (e) {
        if (e && e.code !== 'ENOENT') return fallback;
      }
      this._unreadableMeta.delete(table);
    }
    const markUnreadable = () => {
      this.unreadable.add(table);
      let mtimeMs = -1, size = -1;
      try { const st = fs.statSync(file); mtimeMs = st.mtimeMs; size = st.size; } catch {}
      this._unreadableMeta.set(table, { until: Date.now() + 1500, mtimeMs, size });
    };
    // A genuinely MISSING file → fallback (normal). But a file that EXISTS yet can't be read/parsed
    // right now (an AV lock or an ACL change immediately after a Windows installer runs, or a
    // half-written file mid-flush) must NOT be treated as "absent" — callers like the secret, users,
    // and settings loaders would then overwrite real data with defaults (the "settings/users wiped on
    // update" bug). Retry briefly; after that, return the fallback but DON'T cache it, so a later read
    // re-attempts the real file instead of serving empty for the whole process lifetime.
    for (let attempt = 0; ; attempt++) {
      let raw;
      try { raw = fs.readFileSync(file, 'utf8'); }
      catch (e) {
        if (e && e.code === 'ENOENT') { this.unreadable.delete(table); this._unreadableMeta.delete(table); this.cache.set(table, fallback); return fallback; } // truly absent
        if (attempt < 5) { sleepMs(120); continue; }                                          // exists but locked
        markUnreadable();
        return fallback;                                                                       // give up (uncached)
      }
      try { const val = JSON.parse(raw); this.unreadable.delete(table); this._unreadableMeta.delete(table); this.cache.set(table, val); return val; }
      catch { if (attempt < 5) { sleepMs(120); continue; } markUnreadable(); return fallback; }                 // corrupt/partial (uncached)
    }
  }

  readFailed(table) { return this.unreadable.has(table); }

  write(table, value) {
    // Safe mode: when the secret couldn't be read at boot (data is transiently unreadable), the server
    // runs with a temporary key. Persisting the critical tables now would OVERWRITE the real (intact)
    // data on disk with junk encrypted under the wrong key — the exact wipe we're preventing. So drop
    // those writes; the real data stays on disk and recovers on the next clean boot. Everything else
    // (caches, watch) may still write harmlessly.
    if (this.freezeCriticalWrites && CRITICAL_TABLES.has(table)) {
      if (!this._frozeWarned) { this._frozeWarned = true; try { console.error(`[store] safe mode: not writing '${table}' (secret unavailable) — protecting existing data on disk.`); } catch {} }
      this.cache.set(table, value); // keep the in-memory view consistent for this session only
      return value;
    }
    this.cache.set(table, value);
    this.dirty.add(table);
    this._flushSoon();
    return value;
  }

  // Mutate-in-place helper: mutator receives the current doc, return value is persisted.
  update(table, fallback, mutator) {
    const cur = this.read(table, fallback);
    if (this.unreadable.has(table)) {
      try { console.error(`[store] refusing update on unreadable '${table}' — protecting intact file on disk.`); } catch {}
      return cur;
    }
    const next = mutator(cur) ?? cur;
    return this.write(table, next);
  }

  _flushSoon(delay = 50) {
    if (this.timer) return;
    // The timer path must NEVER throw — an EPERM here once crashed the whole server.
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this._flushingAsync) return;
      this._asyncFlush = this._flushAsync().catch(() => { /* per-table failures already handled inside */ });
    }, delay);
    if (this.timer.unref) this.timer.unref();
  }

  _noteFlushFailure(tables) {
    // A persistent flush failure risks silent data loss (settings/watch state stay only in RAM).
    // Surface it to the operator — log the first failure and then sparingly to avoid spam.
    this._flushFails = (this._flushFails || 0) + 1;
    if (this._flushFails === 1 || this._flushFails % 30 === 0) {
      try { console.error(`[store] flush failed for [${[...tables].join(',')}] (attempt ${this._flushFails})${this.lastFlushError ? ': ' + this.lastFlushError.message : ''}`); } catch {}
    }
  }
  _noteFlushRecovered() {
    if (!this._flushFails) return;
    try { console.error(`[store] flush recovered after ${this._flushFails} failed attempt(s)`); } catch {}
    this._flushFails = 0;
  }
  // Each writer renames its OWN tmp file: the sync flush() and the async path can overlap on the
  // same table (e.g. a settings save during a background watch flush), and a shared `.tmp` name
  // would let one writer's fd keep appending into the file another writer just renamed live.
  _tmpFile(file) { return `${file}.tmp${++this._tmpSeq}`; }

  // Background (debounced) flush: async fs so multi-MB tables (19K-item libraries, 8000-channel
  // IPTV lineups, EPG payloads) don't stall the event loop that is serving video bytes; honors
  // flushIntervals so hot tables coalesce. JSON.stringify still runs on the loop (unavoidable
  // without a worker), so the interval throttle is what keeps big tables OFF the hot path.
  async _flushAsync() {
    if (this._flushingAsync) return;
    this._flushingAsync = true;
    let retryIn = 0;
    try {
      const now = Date.now();
      const due = [];
      for (const table of this.dirty) {
        const wait = (this.flushIntervals[table] || 0) - (now - (this._lastFlushAt.get(table) || 0));
        if (wait > 0) retryIn = retryIn ? Math.min(retryIn, wait) : wait;
        else due.push(table);
      }
      for (const table of due) {
        this.dirty.delete(table); // a write() during the awaits below re-marks it
        let json;
        try {
          json = JSON.stringify(this.cache.get(table), null, 0);
        } catch (serErr) {
          this.lastFlushError = serErr;
          this._noteFlushFailure([table]);
          continue;
        }
        const file = this._file(table);
        const syncWrites = this._syncWrites.get(table) || 0;
        let ok = false;
        let err = null;
        const tmp = this._tmpFile(file);
        // Stage 1: the temp copy. If THIS fails (full disk, quota), the live file is untouched:
        // an in-place write would truncate it first and could leave it empty (audit F1-02).
        let tmpWritten = false;
        try {
          await fs.promises.writeFile(tmp, json, { mode: 0o600 });
          tmpWritten = true;
        } catch (e) {
          this._unlinkTmp(tmp);
          err = e;
        }
        // Stage 2: the rename. If a newer synchronous flush already landed on disk while Stage 1
        // was awaiting, discard the older temp file instead of clobbering newer durable bytes.
        let stage2Ran = false;
        if (tmpWritten && (this._syncWrites.get(table) || 0) !== syncWrites) {
          this._unlinkTmp(tmp);
          ok = true;
        } else if (tmpWritten) {
          stage2Ran = true;
          try {
            await fs.promises.rename(tmp, file);
            fs.promises.chmod(file, 0o600).catch(() => {});
            ok = true;
          } catch (renameErr) {
            this._unlinkTmp(tmp);
            if (isRenameLock(renameErr)) {
              try {
                await fs.promises.writeFile(file, json, { mode: 0o600 });
                fs.promises.chmod(file, 0o600).catch(() => {});
                ok = true;
              } catch (e2) { err = e2; }
            } else err = renameErr;
          }
        }
        if (!ok) {
          this.dirty.add(table);
          this.lastFlushError = err;
          this._noteFlushFailure([table]);
        }
        if (ok) { this._lastFlushAt.set(table, Date.now()); this._noteFlushRecovered(); }
        // A sync flush ran during Stage 2's rename, so ensure the newer sync state is on disk.
        if (stage2Ran && (this._syncWrites.get(table) || 0) !== syncWrites) {
          if (!this._writeTableSync(table)) this.dirty.add(table);
        }
      }
    } finally {
      this._flushingAsync = false;
      if (this.dirty.size) this._flushSoon(Math.max(retryIn, this._flushFails ? 1000 : 250));
    }
  }

  // Explicit/synchronous flush: durability on demand (settings saves, token writes, shutdown).
  // Ignores flushIntervals and writes EVERYTHING dirty before returning. Persistence must never
  // take the server down: renames can transiently fail on Windows (file briefly locked by AV/
  // another reader) — fall back to an in-place write (loses atomicity for that one write only),
  // and keep the table dirty for a retry if even that fails. In-memory state stays authoritative.
  //
  // flush(['settings']) writes only the named tables. A settings save (every Trakt sync stamps its
  // token) used to stringify and write EVERY dirty table here, on the thread serving video: the
  // 8,000-channel lineup and the multi-MB guide caches went out synchronously with it, and Unraid
  // logged a 4.5 s event-loop stall with one stream playing. The rest stay on the async path.
  flush(only = null) {
    const pick = only ? new Set(Array.isArray(only) ? only : [only]) : null;
    if (pick) {
      const failed = new Set();
      for (const table of pick) {
        if (!this.dirty.has(table)) continue;
        this.dirty.delete(table);
        if (!this._writeTableSync(table)) failed.add(table);
      }
      for (const table of failed) this.dirty.add(table);
      if (failed.size) this._noteFlushFailure(failed);
      if (this.dirty.size) this._flushSoon(failed.size ? 1000 : 50);
      return;
    }
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    const failed = new Set();
    for (const table of this.dirty) {
      if (!this._writeTableSync(table)) failed.add(table);
    }
    this.dirty = failed;
    if (failed.size) {
      this._noteFlushFailure(failed);
      this._flushSoon(1000);
    } else this._noteFlushRecovered();
  }

  _writeTableSync(table) {
    this._syncWrites.set(table, (this._syncWrites.get(table) || 0) + 1);
    let json;
    try { json = JSON.stringify(this.cache.get(table), null, 0); }
    catch (serErr) { this.lastFlushError = serErr; return false; }
    const file = this._file(table);
    const tmp = this._tmpFile(file);
    // Stage 1: the temp copy. A failure here (full disk) must not touch the live file: the old
    // in-place fallback truncated users.json/settings.json and a second ENOSPC left it empty.
    try {
      fs.writeFileSync(tmp, json, { mode: 0o600 });
    } catch (e) {
      this._unlinkTmp(tmp);
      this.lastFlushError = e;
      return false;
    }
    // Stage 2: the rename. Only a lock (EPERM/EBUSY/EACCES: Windows AV or an open reader) falls
    // back to the in-place write; any other rename error keeps the live copy for a retry.
    try {
      fs.renameSync(tmp, file);
    } catch (renameErr) {
      this._unlinkTmp(tmp);
      if (!isRenameLock(renameErr)) { this.lastFlushError = renameErr; return false; }
      try {
        fs.writeFileSync(file, json, { mode: 0o600 });
      } catch (e2) { this.lastFlushError = e2; return false; }
    }
    try { fs.chmodSync(file, 0o600); } catch {}
    this._lastFlushAt.set(table, Date.now());
    return true;
  }

  close() { this.flush(); }

  // Resolves when a background flush still on its way to disk has landed. For shutdown.
  async settled() { await this._asyncFlush; }
}

// A TTL verdict/health cache keyed by sanitized NZB hash AND normalized title.
class VerdictCache {
  constructor(store, ttlMs = 6 * 3600 * 1000, maxEntries = 20000) {
    this.store = store; this.ttl = ttlMs; this.maxEntries = maxEntries;
    this._scrubUnsafeKeys();
  }
  _now() { return Date.now(); }
  // Health verdicts (missing/blocked/mount-failed) forgive after the cache TTL because usenet
  // heals and providers differ. A few verdicts describe the FILE ITSELF and never change — a
  // release whose runtime says it is a different film is still that film tomorrow — so an entry
  // may carry its own longer `ttlMs`. Never shorter than the cache default.
  _expired(v, now = this._now()) {
    if (!v || !v.checkedAt) return true;
    const ttl = Math.max(this.ttl, Number(v.ttlMs) || 0);
    return now - v.checkedAt > ttl;
  }
  _prune(all) {
    const now = this._now();
    for (const [k, v] of Object.entries(all || {})) {
      if (this._expired(v, now)) delete all[k];
    }
    const keys = Object.keys(all || {});
    if (keys.length > this.maxEntries) {
      keys.sort((a, b) => ((all[a] && all[a].checkedAt) || 0) - ((all[b] && all[b].checkedAt) || 0));
      for (const k of keys.slice(0, keys.length - this.maxEntries)) delete all[k];
    }
    return all;
  }
  _scrubUnsafeKeys() {
    const all = this.store.read('verdicts', {});
    let changed = false;
    for (const [k, v] of Object.entries(all)) {
      if (/^https?:\/\//i.test(k) || /[?&](apikey|api_key|key|token|access_token|auth|password)=/i.test(k)) {
        delete all[k];
        changed = true;
        continue;
      }
      // "unmappable" used to be the verdict for every per-volume-obfuscated repost (each slice its
      // own random name). Those releases mount fine now that the par2/RAR5 headers restore the
      // volume order, so a cached copy of that verdict would only hide good sources for up to 6h
      // after the upgrade. Forget them once at boot; genuinely broken NZBs re-earn it on next play.
      const tags = (v && v.detail && v.detail.tags) || [];
      if (v && v.verdict === 'unstreamable' && ((v.detail && v.detail.streamClass === 'unmappable') || tags.includes('unmappable'))) {
        delete all[k];
        changed = true;
      }
    }
    if (changed) this.store.write('verdicts', all);
  }
  get(key) {
    const all = this.store.read('verdicts', {});
    const v = all[key];
    if (!v) return null;
    if (this._expired(v)) return null;
    return v;
  }
  set(key, verdict, detail = {}, { ttlMs } = {}) {
    this.store.update('verdicts', {}, (all) => {
      // Prune LAZILY: a full Object.entries scan (+ sort when over cap) of a 20K-entry table on
      // EVERY write is pure hot-path waste — one hard press-play walk records ~2 verdicts per
      // candidate across up to 18 candidates while the user watches the spinner. get() already
      // TTL-filters reads, so expired entries between prunes are invisible; the table can only
      // drift ~100 entries past the cap before the next sweep.
      this._sets = (this._sets || 0) + 1;
      if (this._sets % 50 === 0) all = this._prune(all);
      all[key] = { verdict, detail, checkedAt: this._now() };
      if (Number.isFinite(ttlMs) && ttlMs > this.ttl) all[key].ttlMs = Math.min(ttlMs, 365 * 24 * 3600 * 1000);
      return all;
    });
  }
}

// Unraid/Docker restart keeps the container writable layer, so ffmpeg HLS/thumb/subsync
// folders in os.tmpdir() can survive a SIGKILL. Sweep only our prefixes. Never touch /data
// caches (TMDB, IPTV, verdicts, watch) — wiping those would make every array reboot slow.
const ORPHAN_TEMP_DIR = /^triboon-(hls|livehls|subsync)-/;
const ORPHAN_TEMP_FILE = /^triboon-(thumb|ytc)-/;
function scrubOrphanTempDirs(tmpRoot = require('os').tmpdir()) {
  let names = [];
  try { names = fs.readdirSync(tmpRoot); } catch { return 0; }
  let n = 0;
  for (const name of names) {
    const full = path.join(tmpRoot, name);
    try {
      const st = fs.lstatSync(full);
      if (st.isDirectory() && ORPHAN_TEMP_DIR.test(name)) {
        fs.rmSync(full, { recursive: true, force: true });
        n++;
      } else if (st.isFile() && ORPHAN_TEMP_FILE.test(name)) {
        fs.unlinkSync(full);
        n++;
      }
    } catch {}
  }
  return n;
}

module.exports = { Store, VerdictCache, scrubOrphanTempDirs };
