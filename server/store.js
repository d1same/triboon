'use strict';
// Stdlib JSON persistence (zero deps). One JSON document per "table", written atomically
// (write .tmp then rename) so a crash mid-write never corrupts the live file. In-memory cache
// with debounced flush keeps reads fast. Swap to node:sqlite (Node 22+) behind this interface.

const crypto = require('crypto');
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

// Only ignore fsync on filesystems/descriptors that genuinely do not support it; propagate real
// storage errors (EIO, ENOSPC, EDQUOT, EROFS, ESTALE, ENODEV) (Issue 07, 6th Audit #1g).
const FSYNC_UNSUPPORTED_CODES = new Set(['EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']);
const DIR_FSYNC_IGNORABLE_CODES = process.platform === 'win32'
  ? new Set(['EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EISDIR', 'EBADF', 'EPERM', 'EACCES'])
  : new Set(['EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EISDIR', 'EBADF']);
function fsyncFileSync(fd) {
  try {
    fs.fsyncSync(fd);
  } catch (e) {
    if (e && FSYNC_UNSUPPORTED_CODES.has(e.code)) return;
    throw e;
  }
}
function fsyncDirSync(dir) {
  let dfd = null;
  try {
    dfd = fs.openSync(dir, 'r');
    fs.fsyncSync(dfd);
    const closeFd = dfd;
    dfd = null;
    fs.closeSync(closeFd);
  } catch (e) {
    if (dfd !== null) {
      const closeFd = dfd;
      dfd = null;
      try { fs.closeSync(closeFd); } catch {}
    }
    if (e && DIR_FSYNC_IGNORABLE_CODES.has(e.code)) return;
    throw e;
  }
}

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
    this._instanceId = crypto.randomBytes(4).toString('hex');
    this._tmpSeq = 0;
    this.syncReadRetries = 5;
    this._writeGen = new Map();
    this._readInflight = new Map();
    this._pendingRestoreTables = new Set();
    this._restoreRecoveryBlockedAll = false;
    this._recoverRestoreJournal();
    this._scrubStaleTmps();
  }

  enterRuntimeMode() {
    this.syncReadRetries = 0;
  }

  _bumpWriteGen(table) {
    this._writeGen.set(table, (this._writeGen.get(table) || 0) + 1);
  }

  _restoreJournalPath() {
    return path.join(this.dir, '.restore-journal.json');
  }

  restoreRecoveryBlocks(table) {
    if (!this._restoreRecoveryPending) return false;
    if (this._restoreRecoveryBlockedAll) return true;
    return this._pendingRestoreTables instanceof Set && this._pendingRestoreTables.has(table);
  }

  _renameWithRetrySync(src, dst) {
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(src, dst);
        return;
      } catch (e) {
        if (isRenameLock(e) && attempt < 4) {
          sleepMs(25);
          continue;
        }
        throw e;
      }
    }
  }

  async _renameWithRetryAsync(src, dst) {
    for (let attempt = 0; ; attempt++) {
      try {
        await fs.promises.rename(src, dst);
        return;
      } catch (e) {
        if (isRenameLock(e) && attempt < 3) {
          await new Promise((r) => setTimeout(r, 25));
          continue;
        }
        throw e;
      }
    }
  }

  // Crash-consistent recovery for multi-table backup restores (Issues 05, 06, 6th Audit #1):
  // After Phase 1 has fsynced EVERY staged table temp file to disk, backup.js writes
  // `.restore-journal.json` with `{ state: 'committing', entries: [{ table, tmp, bytes, sha256 }] }`.
  // If power loss or SIGKILL interrupts Phase 2 mid-commit, the next boot finishes committing
  // every verified staged temp file BEFORE `_scrubStaleTmps()` runs, guaranteeing all-or-nothing convergence.
  // - Never unlink a corrupt/truncated or unreadable journal (retains all staged recovery files & blocks mutations).
  // - Compact committed entries out of the journal incrementally so later saves to already-recovered tables
  //   cannot trap recovery pending forever.
  // - Block writes to any table still pending recovery so acknowledged saves are never wiped on the next boot.
  // - Propagate real directory fsync errors before unlinking the journal.
  _recoverRestoreJournal() {
    this._restoreRecoveryPending = false;
    this._restoreRecoveryBlockedAll = false;
    this._pendingRestoreTables = new Set();
    this._protectedRestoreTmps = null;
    const jPath = this._restoreJournalPath();
    if (!fs.existsSync(jPath)) return 0;
    let journal = null;
    let lastJournalErr = null;
    for (let attempt = 0; ; attempt++) {
      let rawJournal;
      try {
        rawJournal = fs.readFileSync(jPath, 'utf8');
      } catch (e) {
        if (e && e.code === 'ENOENT') return 0;
        lastJournalErr = e;
        if (attempt < 4) { sleepMs(120); continue; }
        this._restoreRecoveryPending = true;
        this._restoreRecoveryBlockedAll = true;
        this._protectedRestoreTmps = '*';
        try { console.error(`[store] boot could not read restore journal (${e.code || e.message}); retaining journal and staged files`); } catch {}
        return 0;
      }
      try {
        const parsed = JSON.parse(rawJournal);
        const isValidCommitEntry = (ent) => {
          if (!ent || typeof ent !== 'object' || Array.isArray(ent)) return false;
          if (typeof ent.table !== 'string' || !/^[A-Za-z0-9_-]+$/.test(ent.table)) return false;
          if (typeof ent.tmp !== 'string' || !ent.tmp.length || ent.tmp === '.' || ent.tmp === '..' || path.basename(ent.tmp) !== ent.tmp) return false;
          if (!Number.isInteger(ent.bytes) || ent.bytes < 0) return false;
          if (typeof ent.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(ent.sha256)) return false;
          return true;
        };
        const isValidRollbackEntry = (ent) => {
          if (!ent || typeof ent !== 'object' || Array.isArray(ent)) return false;
          if (typeof ent.table !== 'string' || !/^[A-Za-z0-9_-]+$/.test(ent.table)) return false;
          if (ent.action === 'unlink') return true;
          if (ent.action === 'restore') return isValidCommitEntry(ent);
          return false;
        };
        if (parsed && parsed.state === 'committing' && Array.isArray(parsed.entries) && parsed.entries.length
            && parsed.entries.every(isValidCommitEntry)) {
          journal = parsed;
          break;
        }
        if (parsed && parsed.state === 'rolling_back' && Array.isArray(parsed.entries) && parsed.entries.length
            && parsed.entries.every(isValidRollbackEntry)) {
          journal = parsed;
          break;
        }
        lastJournalErr = new Error('invalid restore journal schema');
      } catch (parseErr) {
        lastJournalErr = parseErr;
      }
      if (attempt < 3) { sleepMs(120); continue; }
      // Truncated, empty, or malformed restore journal: NEVER unlink it or let _scrubStaleTmps
      // destroy staged recovery files (6th Audit #1e, 7th Audit #3b). Freeze writes until resolved.
      this._restoreRecoveryPending = true;
      this._restoreRecoveryBlockedAll = true;
      this._protectedRestoreTmps = '*';
      try { console.error(`[store] CRITICAL: restore journal is truncated or invalid (${lastJournalErr && lastJournalErr.message}); retaining journal and staged files`); } catch {}
      return 0;
    }
    const readWithRetry = (filePath) => {
      for (let attempt = 0; ; attempt++) {
        try { return { ok: true, buf: fs.readFileSync(filePath) }; }
        catch (e) {
          if (e && e.code === 'ENOENT') return { ok: false, missing: true, err: e };
          if (attempt < 4) { sleepMs(120); continue; }
          return { ok: false, missing: false, err: e };
        }
      }
    };
    const matchesEntry = (buf, ent) => {
      if (!Buffer.isBuffer(buf) || !ent) return false;
      if (!Number.isInteger(ent.bytes) || ent.bytes < 0 || buf.length !== ent.bytes) return false;
      if (typeof ent.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(ent.sha256)) return false;
      const hash = crypto.createHash('sha256').update(buf).digest('hex');
      return hash === ent.sha256.toLowerCase();
    };
    let recovered = 0;
    const remainingEntries = [];
    for (const ent of journal.entries) {
      if (ent.committed === true) continue;
      const targetPath = this._file(ent.table);
      if (journal.state === 'rolling_back' && ent.action === 'unlink') {
        let unlinked = false;
        for (let attempt = 0; ; attempt++) {
          try {
            fs.unlinkSync(targetPath);
            unlinked = true;
            break;
          } catch (ue) {
            if (ue && ue.code === 'ENOENT') { unlinked = true; break; }
            if (isRenameLock(ue) && attempt < 4) { sleepMs(25); continue; }
            break;
          }
        }
        if (unlinked) recovered++;
        else remainingEntries.push(ent);
        continue;
      }
      const tmpPath = path.join(this.dir, path.basename(ent.tmp));
      const stagedRead = readWithRetry(tmpPath);
      if (!stagedRead.ok) {
        if (!stagedRead.missing) {
          // Transient I/O error reading staged temp file — keep it and the journal for next boot.
          remainingEntries.push(ent);
          continue;
        }
        // Staged temp file is absent: verify live target actually holds the committed bytes/checksum
        // before considering this table recovered (Issue 05).
        const liveRead = readWithRetry(targetPath);
        if (!liveRead.ok || !matchesEntry(liveRead.buf, ent)) {
          remainingEntries.push(ent);
        }
        continue;
      }
      const raw = stagedRead.buf;
      if (!matchesEntry(raw, ent)) {
        // Staged file itself is corrupted; do not blindly overwrite live data.
        remainingEntries.push(ent);
        continue;
      }
      try {
        this._renameWithRetrySync(tmpPath, targetPath);
      } catch (renameErr) {
        if (!isRenameLock(renameErr)) { remainingEntries.push(ent); continue; }
        let wfd = null;
        try {
          try { wfd = fs.openSync(targetPath, 'r+', 0o600); }
          catch (oe) {
            if (oe && oe.code === 'ENOENT') wfd = fs.openSync(targetPath, 'w', 0o600);
            else throw oe;
          }
          let off = 0;
          while (off < raw.length) {
            off += fs.writeSync(wfd, raw, off, raw.length - off, off);
          }
          fs.ftruncateSync(wfd, raw.length);
          fsyncFileSync(wfd);
          const closeFd = wfd;
          wfd = null;
          fs.closeSync(closeFd);
          this._unlinkTmp(tmpPath);
        } catch {
          if (wfd !== null) {
            const closeFd = wfd;
            wfd = null;
            try { fs.closeSync(closeFd); } catch {}
          }
          remainingEntries.push(ent);
          continue;
        }
      }
      try { fs.chmodSync(targetPath, 0o600); } catch {}
      recovered++;
    }
    if (remainingEntries.length === 0) {
      try {
        fsyncDirSync(this.dir);
        for (let attempt = 0; ; attempt++) {
          try { fs.unlinkSync(jPath); break; }
          catch (ue) {
            if (ue && ue.code === 'ENOENT') break;
            if (isRenameLock(ue) && attempt < 4) { sleepMs(25); continue; }
            throw ue;
          }
        }
        fsyncDirSync(this.dir);
        this._restoreRecoveryPending = false;
        this._restoreRecoveryBlockedAll = false;
        this._pendingRestoreTables = new Set();
        this._protectedRestoreTmps = null;
      } catch (dirErr) {
        // Final directory fsync or journal unlink failed — retain pending state and journal until storage recovers.
        this._restoreRecoveryPending = true;
        this._restoreRecoveryBlockedAll = true;
        this._protectedRestoreTmps = '*';
        try { console.error(`[store] boot restore recovery could not finalize journal cleanup (${dirErr && (dirErr.code || dirErr.message)}); retaining pending protection`); } catch {}
      }
    } else {
      const protectedSet = new Set();
      const pendingTables = new Set();
      for (const ent of remainingEntries) {
        if (ent && typeof ent.tmp === 'string') protectedSet.add(path.basename(ent.tmp));
        if (ent && typeof ent.table === 'string') pendingTables.add(ent.table);
      }
      this._restoreRecoveryPending = true;
      this._pendingRestoreTables = pendingTables;
      this._protectedRestoreTmps = protectedSet;
      // Compact already-committed entries out of the journal so later saves to recovered tables
      // never fail checksum verification on subsequent boots (6th Audit #1d).
      if (remainingEntries.length < journal.entries.length) {
        try {
          this._writeRestoreJournalSync(remainingEntries, journal.safetySnapshot || null, journal.state);
        } catch (compactErr) {
          // Journal could not be compacted on disk -> keep all tables write-blocked so recovered tables
          // stay checksum-intact until the next boot finishes recovery.
          this._restoreRecoveryBlockedAll = true;
          try { console.error(`[store] boot restore journal compaction failed (${compactErr && (compactErr.code || compactErr.message)}); blocking writes until recovery completes`); } catch {}
        }
      }
      try { console.error('[store] boot backup-restore recovery incomplete; retaining restore journal and staged files'); } catch {}
    }
    if (recovered) {
      try { console.log(`[store] boot recovered ${recovered} interrupted backup-restore table(s) from journal`); } catch {}
    }
    return recovered;
  }

  _writeRestoreJournalSync(entries, safetySnapshot = null, state = 'committing') {
    const jPath = this._restoreJournalPath();
    const tmp = `${jPath}.tmp-${process.pid}-${this._instanceId}-${++this._tmpSeq}`;
    const journalState = state === 'rolling_back' ? 'rolling_back' : 'committing';
    const payload = JSON.stringify({
      v: 1,
      state: journalState,
      safetySnapshot: safetySnapshot || null,
      startedAt: Date.now(),
      entries: (entries || []).map((st) => (
        journalState === 'rolling_back'
          ? (st.action === 'unlink'
              ? { table: st.table, action: 'unlink' }
              : {
                  table: st.table,
                  action: 'restore',
                  tmp: path.basename(st.tmp),
                  bytes: st.bytes,
                  sha256: st.sha256,
                })
          : {
              table: st.table,
              tmp: path.basename(st.tmp),
              bytes: st.bytes,
              sha256: st.sha256,
            }
      )),
    });
    let fd = null;
    let published = false;
    try {
      fd = fs.openSync(tmp, 'wx', 0o600);
      fs.writeFileSync(fd, payload, 'utf8');
      fsyncFileSync(fd);
      const closeFd = fd;
      fd = null;
      fs.closeSync(closeFd);
      this._renameWithRetrySync(tmp, jPath);
      published = true;
      fsyncDirSync(this.dir);
    } catch (e) {
      if (fd !== null) {
        const closeFd = fd;
        fd = null;
        try { fs.closeSync(closeFd); } catch {}
      }
      this._unlinkTmp(tmp);
      if (published && e && typeof e === 'object') e.journalPublished = true;
      throw e;
    }
  }

  _clearRestoreJournalSync({ requireDirFsync = true } = {}) {
    const jPath = this._restoreJournalPath();
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          fs.unlinkSync(jPath);
          break;
        } catch (e) {
          if (e && e.code === 'ENOENT') break;
          if (isRenameLock(e) && attempt < 4) { sleepMs(25); continue; }
          throw e;
        }
      }
      if (requireDirFsync) fsyncDirSync(this.dir);
    } catch (e) {
      this._restoreRecoveryPending = true;
      this._restoreRecoveryBlockedAll = true;
      this._protectedRestoreTmps = '*';
      throw e;
    }
    this._restoreRecoveryPending = false;
    this._restoreRecoveryBlockedAll = false;
    this._pendingRestoreTables = new Set();
    this._protectedRestoreTmps = null;
  }

  // Windows rename can fail (AV/another reader locks the live file). The fallback then writes
  // in place and used to leave table.json.tmpN behind forever. A long-running box accumulated
  // hundreds of leftover watch/verdict copies. Boot + failed-rename cleanup keep data/ tidy.
  _scrubStaleTmps() {
    // Never delete staged temp files while an interrupted restore journal still exists (Issue 05).
    if (this._restoreRecoveryPending || this._protectedRestoreTmps === '*' || fs.existsSync(this._restoreJournalPath())) {
      return 0;
    }
    let names = [];
    try { names = fs.readdirSync(this.dir); } catch { return 0; }
    let n = 0;
    for (const name of names) {
      if (!/\.json\.(?:tmp\d+|tmp-[^/\\]+|restore-[^/\\]+|rb-[^/\\]+)$/.test(name)) continue;
      if (this._protectedRestoreTmps && this._protectedRestoreTmps.has(name)) continue;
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
    if (neg && neg.kind === 'corrupt' && Date.now() < neg.until) {
      try {
        const st = fs.statSync(file);
        if (st.mtimeMs === neg.mtimeMs && st.size === neg.size) return fallback;
      } catch (e) {
        if (e && e.code !== 'ENOENT') return fallback;
      }
      this._unreadableMeta.delete(table);
    }
    const markUnreadable = (kind) => {
      this.unreadable.add(table);
      if (kind === 'corrupt') {
        let mtimeMs = -1, size = -1;
        try { const st = fs.statSync(file); mtimeMs = st.mtimeMs; size = st.size; } catch {}
        this._unreadableMeta.set(table, { until: Date.now() + 1500, mtimeMs, size, kind: 'corrupt' });
      } else {
        // Transient I/O / AV lock: keep unreadable write-protection active, but do NOT pin
        // a 1.5s negative cache so the next request recovers immediately once storage heals (Round 10 #7).
        this._unreadableMeta.delete(table);
      }
    };
    // A genuinely MISSING file → fallback (normal). But a file that EXISTS yet can't be read/parsed
    // right now (an AV lock or an ACL change immediately after a Windows installer runs, or a
    // half-written file mid-flush) must NOT be treated as "absent" — callers like the secret, users,
    // and settings loaders would then overwrite real data with defaults (the "settings/users wiped on
    // update" bug). Retry briefly; after that, return the fallback but DON'T cache it, so a later read
    // re-attempts the real file instead of serving empty for the whole process lifetime.
    const maxRetries = Number.isInteger(this.syncReadRetries) && this.syncReadRetries >= 0 ? this.syncReadRetries : 0;
    for (let attempt = 0; ; attempt++) {
      let raw;
      try { raw = fs.readFileSync(file, 'utf8'); }
      catch (e) {
        if (e && e.code === 'ENOENT') { this.unreadable.delete(table); this._unreadableMeta.delete(table); this.cache.set(table, fallback); return fallback; } // truly absent
        if (attempt < maxRetries) { sleepMs(120); continue; }                                  // exists but locked
        markUnreadable('io');
        return fallback;                                                                       // give up (uncached)
      }
      try { const val = JSON.parse(raw); this.unreadable.delete(table); this._unreadableMeta.delete(table); this.cache.set(table, val); return val; }
      catch { if (attempt < maxRetries) { sleepMs(120); continue; } markUnreadable('corrupt'); return fallback; } // corrupt/partial (uncached)
    }
  }

  // Non-blocking async read for HTTP request handlers (7th Audit #8): avoids freezing the Node
  // event loop with synchronous Atomics.wait retries while preserving unreadable write protection.
  async readAsync(table, fallback = {}) {
    if (this.cache.has(table)) return this.cache.get(table);
    const file = this._file(table);
    this._unreadableMeta = this._unreadableMeta || new Map();
    const neg = this._unreadableMeta.get(table);
    if (neg && neg.kind === 'corrupt' && Date.now() < neg.until) {
      try {
        const st = await fs.promises.stat(file);
        if (st.mtimeMs === neg.mtimeMs && st.size === neg.size) return fallback;
      } catch (e) {
        if (e && e.code !== 'ENOENT') return fallback;
      }
      this._unreadableMeta.delete(table);
    }
    if (this._readInflight.has(table)) {
      const shared = await this._readInflight.get(table);
      if (this.cache.has(table)) return this.cache.get(table);
      return shared.found ? shared.val : fallback;
    }
    const startGen = this._writeGen.get(table) || 0;
    const job = (async () => {
      const markUnreadable = async (kind) => {
        if ((this._writeGen.get(table) || 0) !== startGen) return;
        this.unreadable.add(table);
        if (kind === 'corrupt') {
          let mtimeMs = -1, size = -1;
          try { const st = await fs.promises.stat(file); mtimeMs = st.mtimeMs; size = st.size; } catch {}
          if ((this._writeGen.get(table) || 0) !== startGen) return;
          this._unreadableMeta.set(table, { until: Date.now() + 1500, mtimeMs, size, kind: 'corrupt' });
        } else {
          // Transient I/O / AV lock: keep unreadable write-protection active, but do NOT pin
          // a 1.5s negative cache so the next request recovers immediately once storage heals.
          this._unreadableMeta.delete(table);
        }
      };
      for (let attempt = 0; ; attempt++) {
        if (this.cache.has(table)) return { found: true, val: this.cache.get(table) };
        let raw;
        try { raw = await fs.promises.readFile(file, 'utf8'); }
        catch (e) {
          if (e && e.code === 'ENOENT') {
            if ((this._writeGen.get(table) || 0) !== startGen || this.cache.has(table)) {
              return { found: this.cache.has(table), val: this.cache.has(table) ? this.cache.get(table) : fallback };
            }
            this.unreadable.delete(table);
            this._unreadableMeta.delete(table);
            this.cache.set(table, fallback);
            return { found: true, val: this.cache.get(table) };
          }
          if (attempt < 3) { await new Promise((r) => setTimeout(r, 40)); continue; }
          if ((this._writeGen.get(table) || 0) !== startGen && this.cache.has(table)) {
            return { found: true, val: this.cache.get(table) };
          }
          await markUnreadable('io');
          return { found: false, val: fallback };
        }
        try {
          const val = JSON.parse(raw);
          if ((this._writeGen.get(table) || 0) === startGen) {
            this.unreadable.delete(table);
            this._unreadableMeta.delete(table);
            this.cache.set(table, val);
          }
          return { found: true, val: this.cache.has(table) ? this.cache.get(table) : val };
        } catch {
          if (attempt < 3) { await new Promise((r) => setTimeout(r, 40)); continue; }
          if ((this._writeGen.get(table) || 0) !== startGen && this.cache.has(table)) {
            return { found: true, val: this.cache.get(table) };
          }
          await markUnreadable('corrupt');
          return { found: false, val: fallback };
        }
      }
    })().finally(() => {
      if (this._readInflight.get(table) === job) this._readInflight.delete(table);
    });
    this._readInflight.set(table, job);
    const res = await job;
    if (this.cache.has(table)) return this.cache.get(table);
    return res.found ? res.val : fallback;
  }

  readFailed(table) { return this.unreadable.has(table); }

  write(table, value) {
    if (this.restoreRecoveryBlocks(table)) {
      throw Object.assign(
        new Error(`Backup restore recovery is still pending for '${table}'; restart or resolve storage before saving`),
        { status: 503, code: 'RESTORE_RECOVERY_PENDING' }
      );
    }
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
    this._bumpWriteGen(table);
    this.cache.set(table, value);
    this.unreadable.delete(table);
    if (this._unreadableMeta) this._unreadableMeta.delete(table);
    this.dirty.add(table);
    this._flushSoon();
    return value;
  }

  // Mutate-in-place helper: mutator receives the current doc, return value is persisted.
  update(table, fallback, mutator) {
    if (this.restoreRecoveryBlocks(table)) {
      throw Object.assign(
        new Error(`Backup restore recovery is still pending for '${table}'; restart or resolve storage before saving`),
        { status: 503, code: 'RESTORE_RECOVERY_PENDING' }
      );
    }
    const cur = this.read(table, fallback);
    if (this.unreadable.has(table)) {
      try { console.error(`[store] refusing update on unreadable '${table}' — protecting intact file on disk.`); } catch {}
      return cur;
    }
    const next = mutator(cur) ?? cur;
    return this.write(table, next);
  }

  _hasFlushableDirty() {
    for (const table of this.dirty) {
      if (!this.restoreRecoveryBlocks(table)) return true;
    }
    return false;
  }

  // Ref-counted pause/resume around multi-table atomic operations (e.g. backup import) so
  // background flushes never race staged restores AND every error or partial-scope return path
  // reliably re-arms timers for remaining unblocked dirty tables (9th Audit #7).
  pauseBackgroundFlush() {
    this._flushPaused = (this._flushPaused || 0) + 1;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
  }

  resumeBackgroundFlush() {
    this._flushPaused = Math.max(0, (this._flushPaused || 0) - 1);
    if (this._flushPaused > 0 || this._flushingAsync || this.timer) return;
    if (!this._hasFlushableDirty()) return;
    const now = Date.now();
    let minWait = Infinity;
    for (const table of this.dirty) {
      if (this.restoreRecoveryBlocks(table)) continue;
      const wait = Math.max(0, (this.flushIntervals[table] || 0) - (now - (this._lastFlushAt.get(table) || 0)));
      if (wait < minWait) minWait = wait;
    }
    this._flushSoon(Number.isFinite(minWait) ? Math.max(50, minWait) : 50);
  }

  _flushSoon(delay = 50) {
    if (this.timer || (this._flushPaused || 0) > 0 || !this._hasFlushableDirty()) return;
    // The timer path must NEVER throw — an EPERM here once crashed the whole server.
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this._flushingAsync || (this._flushPaused || 0) > 0) return;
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
  // Each writer renames its OWN unique tmp file (PID + per-instance random nonce + seq) and uses
  // a separate `.restore-*` namespace for backup staging so ordinary writes can NEVER collide with
  // protected recovery temp files across restarts (6th Audit #1c).
  _tmpFile(file) { return `${file}.tmp-${process.pid}-${this._instanceId}-${++this._tmpSeq}`; }
  _restoreTmpFile(file) { return `${file}.restore-${process.pid}-${this._instanceId}-${++this._tmpSeq}`; }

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
        if (this.restoreRecoveryBlocks(table)) continue;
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
          await fs.promises.writeFile(tmp, json, { mode: 0o600, flag: 'wx' });
          tmpWritten = true;
        } catch (e) {
          if (!e || e.code !== 'EEXIST') this._unlinkTmp(tmp);
          err = e;
        }
        // Stage 2: the rename. If a newer synchronous flush already landed on disk while Stage 1
        // was awaiting, discard the older temp file instead of clobbering newer durable bytes.
        let stage2Ran = false;
        let discardedForSync = false;
        if (tmpWritten && (this._syncWrites.get(table) || 0) !== syncWrites) {
          this._unlinkTmp(tmp);
          ok = true;
          discardedForSync = true;
        } else if (tmpWritten) {
          stage2Ran = true;
          try {
            await this._renameWithRetryAsync(tmp, file);
            fs.promises.chmod(file, 0o600).catch(() => {});
            ok = true;
          } catch (renameErr) {
            if (isRenameLock(renameErr)) {
              let fh = null;
              try {
                const buf = Buffer.from(json, 'utf8');
                try { fh = await fs.promises.open(file, 'r+', 0o600); }
                catch (oe) {
                  if (oe && oe.code === 'ENOENT') fh = await fs.promises.open(file, 'w', 0o600);
                  else throw oe;
                }
                let off = 0;
                while (off < buf.length) {
                  const wr = await fh.write(buf, off, buf.length - off, off);
                  off += wr.bytesWritten;
                }
                await fh.truncate(buf.length);
                await fh.sync();
                const closeFh = fh;
                fh = null;
                await closeFh.close();
                fs.promises.chmod(file, 0o600).catch(() => {});
                this._unlinkTmp(tmp);
                ok = true;
              } catch (e2) {
                if (fh) { try { await fh.close(); } catch {} }
                err = e2;
              }
            } else {
              this._unlinkTmp(tmp);
              err = renameErr;
            }
          }
        }
        if (!ok) {
          this.dirty.add(table);
          this.lastFlushError = err;
          this._noteFlushFailure([table]);
        } else if (!discardedForSync) {
          this._lastFlushAt.set(table, Date.now());
          this._noteFlushRecovered();
        }
        // A sync flush ran during Stage 2's rename, so ensure the newer sync state is on disk.
        if (stage2Ran && (this._syncWrites.get(table) || 0) !== syncWrites) {
          if (!this._writeTableSync(table)) this.dirty.add(table);
        }
      }
    } finally {
      this._flushingAsync = false;
      if (!((this._flushPaused || 0) > 0) && this._hasFlushableDirty()) {
        this._flushSoon(Math.max(retryIn, this._flushFails ? 1000 : 250));
      }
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
      return { ok: failed.size === 0, failed: [...failed], error: failed.size ? this.lastFlushError : null };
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
    return { ok: failed.size === 0, failed: [...failed], error: failed.size ? this.lastFlushError : null };
  }

  // Stage a table write into a temp file WITHOUT mutating RAM or live disk files.
  // Used by two-phase operations (e.g. backup restore) so ENOSPC / serialization failures
  // abort cleanly before any table is modified.
  _stageTableSync(table, doc) {
    let json;
    try { json = JSON.stringify(doc, null, 0); }
    catch (serErr) { this.lastFlushError = serErr; throw serErr; }
    const buf = Buffer.from(json, 'utf8');
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    const file = this._file(table);
    const tmp = this._restoreTmpFile(file);
    let fd = null;
    try {
      fd = fs.openSync(tmp, 'wx', 0o600);
      fs.writeFileSync(fd, buf);
      fsyncFileSync(fd);
      const closeFd = fd;
      fd = null;
      fs.closeSync(closeFd);
    } catch (e) {
      if (fd !== null) {
        const closeFd = fd;
        fd = null;
        try { fs.closeSync(closeFd); } catch {}
      }
      if (!e || e.code !== 'EEXIST') this._unlinkTmp(tmp);
      this.lastFlushError = e;
      throw e;
    }
    return { table, file, tmp, json, doc, bytes: buf.length, sha256, inPlaceAttempted: false };
  }

  _commitStagedSync(staged) {
    if (!staged) return false;
    // If a test overrode _writeTableSync for fault injection, honor that hook cleanly.
    if (this._writeTableSync !== Store.prototype._writeTableSync) {
      this._unlinkTmp(staged.tmp);
      this.cache.set(staged.table, staged.doc);
      this.dirty.delete(staged.table);
      const ok = this._writeTableSync(staged.table);
      if (ok) {
        this.unreadable.delete(staged.table);
        if (this._unreadableMeta) this._unreadableMeta.delete(staged.table);
      } else {
        this.dirty.add(staged.table);
      }
      return ok;
    }
    try {
      this._renameWithRetrySync(staged.tmp, staged.file);
    } catch (renameErr) {
      if (!isRenameLock(renameErr)) { this.lastFlushError = renameErr; return false; }
      let wfd = null;
      try {
        // In-place fallback: open 'r+' (no upfront O_TRUNC) so a write failure or crash cannot
        // truncate an existing live file to 0 bytes; ftruncate only AFTER all bytes are written (6th Audit #1f).
        const buf = Buffer.from(staged.json, 'utf8');
        try { wfd = fs.openSync(staged.file, 'r+', 0o600); }
        catch (oe) {
          if (oe && oe.code === 'ENOENT') wfd = fs.openSync(staged.file, 'w', 0o600);
          else throw oe;
        }
        staged.inPlaceAttempted = true;
        let off = 0;
        while (off < buf.length) {
          off += fs.writeSync(wfd, buf, off, buf.length - off, off);
        }
        fs.ftruncateSync(wfd, buf.length);
        fsyncFileSync(wfd);
        const closeFd = wfd;
        wfd = null;
        fs.closeSync(closeFd);
        // Unlink staged.tmp ONLY after in-place write+fsync+close succeed so a crash mid-fallback
        // still retains the intact staged recovery file on disk (6th Audit #1f).
        this._unlinkTmp(staged.tmp);
      } catch (e2) {
        if (wfd !== null) {
          const closeFd = wfd;
          wfd = null;
          try { fs.closeSync(closeFd); } catch {}
        }
        this.lastFlushError = e2;
        return false;
      }
    }
    try { fs.chmodSync(staged.file, 0o600); } catch {}
    this._bumpWriteGen(staged.table);
    this.cache.set(staged.table, staged.doc);
    this.unreadable.delete(staged.table);
    if (this._unreadableMeta) this._unreadableMeta.delete(staged.table);
    this.dirty.delete(staged.table);
    this._syncWrites.set(staged.table, (this._syncWrites.get(staged.table) || 0) + 1);
    this._lastFlushAt.set(staged.table, Date.now());
    return true;
  }

  _writeTableSync(table) {
    let json;
    try { json = JSON.stringify(this.cache.get(table), null, 0); }
    catch (serErr) { this.lastFlushError = serErr; return false; }
    const file = this._file(table);
    const tmp = this._tmpFile(file);
    // Stage 1: the temp copy. A failure here (full disk) must not touch the live file: the old
    // in-place fallback truncated users.json/settings.json and a second ENOSPC left it empty.
    try {
      fs.writeFileSync(tmp, json, { mode: 0o600, flag: 'wx' });
    } catch (e) {
      if (!e || e.code !== 'EEXIST') this._unlinkTmp(tmp);
      this.lastFlushError = e;
      return false;
    }
    // Stage 2: the rename. Retry transient Windows AV locks first; only fall back to in-place
    // write+fsync when still locked, and unlink `tmp` ONLY after the fallback write succeeds.
    try {
      this._renameWithRetrySync(tmp, file);
    } catch (renameErr) {
      if (!isRenameLock(renameErr)) {
        this._unlinkTmp(tmp);
        this.lastFlushError = renameErr;
        return false;
      }
      let wfd = null;
      try {
        const buf = Buffer.from(json, 'utf8');
        try { wfd = fs.openSync(file, 'r+', 0o600); }
        catch (oe) {
          if (oe && oe.code === 'ENOENT') wfd = fs.openSync(file, 'w', 0o600);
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
        this._unlinkTmp(tmp);
      } catch (e2) {
        if (wfd !== null) {
          const closeFd = wfd;
          wfd = null;
          try { fs.closeSync(closeFd); } catch {}
        }
        this.lastFlushError = e2;
        return false;
      }
    }
    try { fs.chmodSync(file, 0o600); } catch {}
    this._syncWrites.set(table, (this._syncWrites.get(table) || 0) + 1);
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

module.exports = { Store, VerdictCache, scrubOrphanTempDirs, fsyncFileSync, fsyncDirSync };
