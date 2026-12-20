'use strict';

const fs = require('fs');
const path = require('path');
const { foldLibraryText, unboundLibraryItem } = require('./library-match');

// Compare against one title at a time. A language, actor or category in a
// parent folder is not evidence that a title matches a search.
function librarySearchText(value) {
  return foldLibraryText(value).replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();
}

function librarySearchNames(item) {
  const safe = item.matchOverride === 'none' || item.matchSource === 'auto' ? unboundLibraryItem(item) : item;
  return [safe.title, safe.originalTitle, safe.matchTitle].filter(Boolean).map(librarySearchText).filter(Boolean);
}

function libraryTitleFilter(query) {
  const key = librarySearchText(query);
  if (!key) return () => false;
  // Spaces and half-spaces in Persian compound words vary between sources.
  if (/\p{Script=Arabic}/u.test(key)) {
    const joined = key.replace(/ /g, '');
    return (item) => (item._joinedNames ?? librarySearchNames(item).join('\0').replace(/ /g, '')).includes(joined);
  }
  return (item) => (item._searchNames || librarySearchNames(item)).some((name) => name.includes(key));
}

// The stored item: the relative path is recomputed when needed (library-keys.js), so it does not
// travel in every payload (about 100 bytes x 21,000 items on every changed pass).
function storedPayload(item) {
  if (!item || item.relPath === undefined) return JSON.stringify(item);
  const { relPath: _relPath, ...rest } = item;
  return JSON.stringify(rest);
}

class LibraryDb {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, 'library.sqlite');
    this.db = null;
    this.available = false;
    this._newEpisodesStmt = null;
    this._genreCache = new Map(); // libId -> { scannedAt, ids } — genres() is a full table scan; cache it per scan
    this._facetCache = new Map(); // libId -> { scannedAt, facets }
    this._searchCache = new Map(); // libId -> { scannedAt, rows } — top-level non-episode metadata for fast Latin + Persian search
    this._open();
  }

  _open() {
    this._newEpisodesStmt = null;
    this._byIdxStmt = null;
    this._byKeyStmt = null;
    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const { DatabaseSync } = require('node:sqlite');
      this.db = new DatabaseSync(this.file);
      this.db.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        CREATE TABLE IF NOT EXISTS library_meta (
          lib_id TEXT PRIMARY KEY,
          scanned_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS library_items (
          lib_id TEXT NOT NULL,
          idx INTEGER NOT NULL,
          kind TEXT NOT NULL,
          show_idx INTEGER,
          tmdb_id INTEGER,
          season INTEGER,
          episode INTEGER,
          title TEXT,
          title_key TEXT,
          year INTEGER,
          rating REAL,
          added_at INTEGER,
          file TEXT,
          art_file TEXT,
          dir TEXT,
          genres TEXT,
          payload TEXT NOT NULL,
          PRIMARY KEY (lib_id, idx)
        );
        CREATE INDEX IF NOT EXISTS library_items_show_idx
          ON library_items(lib_id, show_idx, season, episode);
        CREATE INDEX IF NOT EXISTS library_items_show_recent_idx
          ON library_items(lib_id, kind, show_idx, added_at DESC, season DESC, episode DESC);
        CREATE INDEX IF NOT EXISTS library_items_tmdb_idx
          ON library_items(tmdb_id, kind, season, episode);
        CREATE INDEX IF NOT EXISTS library_items_title_idx
          ON library_items(lib_id, title_key);
      `);
      // Top-level library paging filters `WHERE lib_id = ? AND kind != 'episode'`. Putting `kind`
      // as a leading key column prevented SQLite from using the sort columns (forcing a full scan
      // of tens of thousands of episode rows + temp B-tree sort on every browse page). Partial
      // indexes (`WHERE kind != 'episode'`) skip episode rows completely — faster scans, smaller
      // DB, and pure index lookups for every top-level sort order and COUNT(*).
      const topIdxDefs = [
        ['library_items_top_idx', "CREATE INDEX IF NOT EXISTS library_items_top_idx ON library_items(lib_id, added_at DESC, idx ASC) WHERE kind != 'episode'"],
        ['library_items_title_sort_idx', "CREATE INDEX IF NOT EXISTS library_items_title_sort_idx ON library_items(lib_id, title COLLATE NOCASE, idx) WHERE kind != 'episode'"],
        ['library_items_year_sort_idx', "CREATE INDEX IF NOT EXISTS library_items_year_sort_idx ON library_items(lib_id, year DESC, title COLLATE NOCASE) WHERE kind != 'episode'"],
        ['library_items_rating_sort_idx', "CREATE INDEX IF NOT EXISTS library_items_rating_sort_idx ON library_items(lib_id, rating DESC, title COLLATE NOCASE) WHERE kind != 'episode'"],
      ];
      const existingIdxSql = new Map(
        this.db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'library_items'")
          .all()
          .map((r) => [r.name, String(r.sql || '')]),
      );
      for (const [name, createSql] of topIdxDefs) {
        const prev = existingIdxSql.get(name);
        if (prev && !/WHERE\s+kind\s*!=\s*'episode'/i.test(prev)) {
          this.db.exec(`DROP INDEX IF EXISTS ${name}`);
        }
        this.db.exec(createSql);
      }
      // The stable key (library-keys.js) in its own column. An index on json_extract(payload) made
      // SQLite parse every payload on each insert and delete: a changed pass over a 21,000-item
      // library rewrote its rows 0.45 s slower, on the thread that sends the video (brief 101).
      const cols = this.db.prepare('PRAGMA table_info(library_items)').all().map((c) => c.name);
      if (!cols.includes('item_key')) {
        this.db.exec('ALTER TABLE library_items ADD COLUMN item_key TEXT');
        this.db.exec("UPDATE library_items SET item_key = json_extract(payload, '$.key') WHERE item_key IS NULL");
      }
      this.db.exec(`
        DROP INDEX IF EXISTS library_items_key_idx;
        CREATE INDEX IF NOT EXISTS library_items_item_key_idx ON library_items(lib_id, item_key);
      `);
      try { this.db.exec('PRAGMA optimize;'); } catch {}
      this.available = true;
      return true;
    } catch (e) {
      this.error = e;
      this.db = null;
      this.available = false;
      return false;
    }
  }

  _isIoError(e) {
    if (!e) return false;
    return e.errcode === 10 || /disk I\/O error/i.test(String(e.message || e.errstr || ''));
  }

  _reopen() {
    this._newEpisodesStmt = null;
    this._byIdxStmt = null;
    this._byKeyStmt = null;
    if (this.db) {
      try { this.db.close(); } catch {}
      this.db = null;
    }
    this.available = false;
    return this._open();
  }

  _withIoRetry(fn) {
    try {
      return fn();
    } catch (e) {
      if (!this._isIoError(e)) throw e;
      if (!this._reopen()) throw e;
      return fn();
    }
  }

  close() {
    this._newEpisodesStmt = null;
    this._byIdxStmt = null;
    this._byKeyStmt = null;
    if (!this.db) { this.available = false; return; }
    this.checkpoint({ truncate: true });
    try { this.db.close(); } catch {}
    this.db = null;
    this.available = false;
  }

  checkpoint({ truncate = false } = {}) {
    if (!this.available || !this.db) return false;
    try {
      this.db.exec(truncate ? 'PRAGMA wal_checkpoint(TRUNCATE); PRAGMA optimize;' : 'PRAGMA wal_checkpoint(PASSIVE);');
      return true;
    } catch (e) {
      this.error = e;
      return false;
    }
  }

  _parsePayload(row) {
    if (!row) return null;
    try { return JSON.parse(row.payload); } catch { return null; }
  }

  _genreList(item) {
    return Array.isArray(item && item.genres)
      ? item.genres.map((g) => parseInt(g, 10) || 0).filter(Boolean)
      : [];
  }

  _genreText(item) {
    const ids = this._genreList(item);
    return ids.length ? `|${ids.join('|')}|` : '';
  }

  _titleKey(s) {
    return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  }

  // An unchanged scan keeps its rows: only the scan time moves.
  touchLibrary(libId, scannedAt) {
    if (!this.available || !this.db) return false;
    try {
      return this._withIoRetry(() => {
        if (!this.available || !this.db) return false;
        const r = this.db.prepare('UPDATE library_meta SET scanned_at = ? WHERE lib_id = ?').run(scannedAt, libId);
        if (r && r.changes) {
          const hit = this._searchCache.get(libId);
          if (hit) hit.scannedAt = scannedAt;
          const gh = this._genreCache.get(libId);
          if (gh) gh.scannedAt = scannedAt;
          const fh = this._facetCache.get(libId);
          if (fh) fh.scannedAt = scannedAt;
        }
        return !!(r && r.changes);
      });
    } catch (e) { this.error = e; return false; }
  }

  replaceLibrary(libId, scannedAt, items = []) {
    if (!this.available || !this.db) return false;
    try {
      return this._withIoRetry(() => {
        if (!this.available || !this.db) return false;
        let inTx = false;
        try {
          const insert = this.db.prepare(`
          INSERT INTO library_items
          (lib_id, idx, kind, show_idx, tmdb_id, season, episode, title, title_key, year, rating,
           added_at, file, art_file, dir, genres, payload, item_key)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
          this.db.exec('BEGIN IMMEDIATE');
          inTx = true;
          this.db.prepare('DELETE FROM library_items WHERE lib_id = ?').run(libId);
          this.db.prepare('INSERT OR REPLACE INTO library_meta (lib_id, scanned_at) VALUES (?, ?)')
            .run(libId, scannedAt);
          for (const item of items) {
            insert.run(
              libId,
              Number.isInteger(item.idx) ? item.idx : 0,
              String(item.kind || 'movie'),
              item.showIdx === undefined || item.showIdx === null ? null : parseInt(item.showIdx, 10),
              item.tmdbId ? parseInt(item.tmdbId, 10) : null,
              item.s !== undefined && item.s !== null && item.s !== '' ? parseInt(item.s, 10) : null,
              item.e !== undefined && item.e !== null && item.e !== '' ? parseInt(item.e, 10) : null,
              String(item.title || ''),
              this._titleKey(item.title),
              item.year ? parseInt(item.year, 10) : null,
              item.rating === undefined || item.rating === null ? null : Number(item.rating),
              item.addedAt ? Math.round(Number(item.addedAt)) : null,
              item.file || null,
              item.artFile || null,
              item.dir || null,
              this._genreText(item),
              storedPayload(item),
              item.key || null,
            );
          }
          this.db.exec('COMMIT');
          inTx = false;
          this._genreCache.delete(libId);
          this._facetCache.delete(libId);
          this._searchCache.delete(libId);
          this.checkpoint({ truncate: false });
          return true;
        } catch (e) {
          if (inTx) { try { this.db.exec('ROLLBACK'); } catch {} }
          throw e;
        }
      });
    } catch (e) {
      this.error = e;
      return false;
    }
  }

  libraryIds() {
    if (!this.available || !this.db) return [];
    try {
      return this.db.prepare('SELECT lib_id FROM library_meta').all().map((r) => r && r.lib_id).filter(Boolean);
    } catch { return []; }
  }

  deleteLibrary(libId) {
    if (!this.available || !this.db) return false;
    try {
      return this._withIoRetry(() => {
        if (!this.available || !this.db) return false;
        let inTx = false;
        try {
          this.db.exec('BEGIN IMMEDIATE');
          inTx = true;
          this.db.prepare('DELETE FROM library_items WHERE lib_id = ?').run(libId);
          this.db.prepare('DELETE FROM library_meta WHERE lib_id = ?').run(libId);
          this.db.exec('COMMIT');
          inTx = false;
          this._genreCache.delete(libId);
          this._facetCache.delete(libId);
          this._searchCache.delete(libId);
          this.checkpoint({ truncate: false });
          return true;
        } catch (e) {
          if (inTx) { try { this.db.exec('ROLLBACK'); } catch {} }
          throw e;
        }
      });
    } catch (e) {
      this.error = e;
      return false;
    }
  }

  item(libId, idx) {
    if (!this.available || !this.db) return null;
    return this._withIoRetry(() => {
      if (!this.available || !this.db) return null;
      if (!this._byIdxStmt) {
        this._byIdxStmt = this.db.prepare('SELECT payload FROM library_items WHERE lib_id = ? AND idx = ?');
      }
      const row = this._byIdxStmt.get(libId, parseInt(idx, 10));
      return this._parsePayload(row);
    });
  }

  // An item by its stable key (`local:<lib>:<id>` or `local:<lib>:<show id>:s<N>e<M>`).
  itemByKey(libId, key) {
    if (!this.available || !this.db || !key) return null;
    return this._withIoRetry(() => {
      if (!this.available || !this.db) return null;
      if (!this._byKeyStmt) {
        this._byKeyStmt = this.db.prepare('SELECT payload FROM library_items WHERE lib_id = ? AND item_key = ? LIMIT 1');
      }
      return this._parsePayload(this._byKeyStmt.get(String(libId), String(key)));
    });
  }

  // How many stored items of a library have no stable key yet (null when the library is not stored).
  unkeyedCount(libId) {
    if (!this.available || !this.db) return null;
    return this._withIoRetry(() => {
      if (!this.available || !this.db) return null;
      const meta = this.db.prepare('SELECT 1 AS hit FROM library_meta WHERE lib_id = ?').get(String(libId));
      if (!meta) return null;
      const row = this.db.prepare('SELECT COUNT(*) AS n FROM library_items WHERE lib_id = ? AND item_key IS NULL').get(String(libId));
      return row ? row.n : 0;
    });
  }

  // Every episode of one show, in season and episode order.
  showEpisodes(libId, showIdx) {
    if (!this.available || !this.db) return null;
    return this._withIoRetry(() => {
      if (!this.available || !this.db) return null;
      return this.db.prepare(`
        SELECT payload FROM library_items WHERE lib_id = ? AND kind = 'episode' AND show_idx = ?
        ORDER BY season ASC, episode ASC, idx ASC
      `).all(String(libId), parseInt(showIdx, 10)).map((r) => this._parsePayload(r)).filter(Boolean);
    });
  }

  // True when a show in one of `libIds` is stored with this TMDB id.
  hasShowTmdb(tmdbId, libIds = []) {
    if (!this.available || !this.db || !libIds.length) return false;
    return this._withIoRetry(() => {
      if (!this.available || !this.db) return false;
      const marks = libIds.map(() => '?').join(',');
      const row = this.db.prepare(`SELECT 1 AS hit FROM library_items WHERE tmdb_id = ? AND kind = 'show' AND lib_id IN (${marks}) LIMIT 1`)
        .get(parseInt(tmdbId, 10), ...libIds.map(String));
      return !!row;
    });
  }

  // Indexed lookup for a movie or specific episode in the user's allowed local libraries.
  findByTmdb(tmdbId, mediaType, libIds = [], season = 0, episode = 0) {
    if (!this.available || !this.db || !libIds.length) return null;
    return this._withIoRetry(() => {
      if (!this.available || !this.db) return null;
      const id = parseInt(tmdbId, 10);
      if (!Number.isFinite(id) || id <= 0) return null;
      const marks = libIds.map(() => '?').join(',');
      const ids = libIds.map(String);
      if (mediaType === 'tv') {
        const s = parseInt(season, 10);
        const e = parseInt(episode, 10);
        if (!(s > 0 && e > 0)) return null;
        const shows = this.db.prepare(
          `SELECT lib_id, idx FROM library_items WHERE tmdb_id = ? AND kind = 'show' AND lib_id IN (${marks}) LIMIT 5`
        ).all(id, ...ids);
        for (const show of shows) {
          const ep = this.db.prepare(
            `SELECT idx FROM library_items WHERE lib_id = ? AND kind = 'episode' AND show_idx = ? AND season = ? AND episode = ? AND file IS NOT NULL AND file != '' LIMIT 1`
          ).get(show.lib_id, show.idx, s, e);
          if (ep) return { libId: show.lib_id, idx: ep.idx };
        }
        return null;
      }
      const mov = this.db.prepare(
        `SELECT lib_id, idx FROM library_items WHERE tmdb_id = ? AND kind = 'movie' AND lib_id IN (${marks}) AND file IS NOT NULL AND file != '' LIMIT 1`
      ).get(id, ...ids);
      return mov ? { libId: mov.lib_id, idx: mov.idx } : null;
    });
  }

  // One episode file for a show cover. Never readLibrary() — a 20K catalog on every
  // poster used to stall the server while the grid kept asking for more pages.
  firstEpisodeFile(libId, showIdx) {
    if (!this.available || !this.db || !Number.isFinite(Number(showIdx))) return null;
    return this._withIoRetry(() => {
      if (!this.available || !this.db) return null;
      const row = this.db.prepare(`
        SELECT file FROM library_items
        WHERE lib_id = ? AND kind = 'episode' AND show_idx = ?
          AND file IS NOT NULL AND file != ''
        ORDER BY season ASC, episode ASC
        LIMIT 1
      `).get(libId, parseInt(showIdx, 10));
      return row && row.file ? row.file : null;
    });
  }

  updateItem(libId, idx, item) {
    if (!this.available || !this.db || !item) return false;
    try {
      return this._withIoRetry(() => {
        if (!this.available || !this.db) return false;
        const info = this.db.prepare(`
        UPDATE library_items
        SET kind = ?, show_idx = ?, tmdb_id = ?, season = ?, episode = ?, title = ?, title_key = ?,
            year = ?, rating = ?, added_at = ?, file = ?, art_file = ?, dir = ?, genres = ?, payload = ?, item_key = ?
        WHERE lib_id = ? AND idx = ?
      `).run(
          String(item.kind || 'movie'),
          item.showIdx === undefined || item.showIdx === null ? null : parseInt(item.showIdx, 10),
          item.tmdbId ? parseInt(item.tmdbId, 10) : null,
          item.s !== undefined && item.s !== null && item.s !== '' ? parseInt(item.s, 10) : null,
          item.e !== undefined && item.e !== null && item.e !== '' ? parseInt(item.e, 10) : null,
          String(item.title || ''),
          this._titleKey(item.title),
          item.year ? parseInt(item.year, 10) : null,
          item.rating === undefined || item.rating === null ? null : Number(item.rating),
          item.addedAt ? Math.round(Number(item.addedAt)) : null,
          item.file || null,
          item.artFile || null,
          item.dir || null,
          this._genreText(item),
          storedPayload(item),
          item.key || null,
          libId,
          parseInt(idx, 10),
        );
        if (!(info && info.changes > 0)) return false;
        this._genreCache.delete(libId); // a match-override can change genres without a rescan
        this._facetCache.delete(libId);
        this._searchCache.delete(libId); // matchTitle/title override updates search index
        return true;
      });
    } catch (e) { this.error = e; return false; }
  }

  readLibrary(libId, max = 100000) {
    if (!this.available || !this.db) return null;
    return this._withIoRetry(() => {
      if (!this.available || !this.db) return null;
      const meta = this.db.prepare('SELECT scanned_at AS scannedAt FROM library_meta WHERE lib_id = ?').get(libId);
      if (!meta) return null;
      const rows = this.db.prepare('SELECT payload FROM library_items WHERE lib_id = ? ORDER BY idx LIMIT ?').all(libId, max);
      return { scannedAt: meta.scannedAt, items: rows.map((r) => this._parsePayload(r)).filter(Boolean) };
    });
  }

  genres(libId) {
    if (!this.available || !this.db) return [];
    return this._withIoRetry(() => {
      if (!this.available || !this.db) return [];
      const rows = this.db.prepare(`
        SELECT genres FROM library_items
        WHERE lib_id = ? AND kind != 'episode' AND genres IS NOT NULL
      `).all(libId);
      const ids = new Set();
      for (const row of rows) {
        for (const part of String(row.genres || '').split('|')) {
          const id = parseInt(part, 10) || 0;
          if (id) ids.add(id);
        }
      }
      return [...ids].sort((a, b) => a - b);
    });
  }

  // genres() full-scans every non-episode row. The set only changes on a (re)scan, so cache it per
  // (libId, scannedAt) — a browse page on a 20K library was paying that scan on EVERY flip.
  genresCached(libId, scannedAt) {
    const hit = this._genreCache.get(libId);
    if (hit && hit.scannedAt === scannedAt) return hit.ids;
    const ids = this.genres(libId);
    this._genreCache.set(libId, { scannedAt, ids });
    return ids;
  }

  facets(libId) {
    if (!this.available || !this.db) return { genres: [], years: [] };
    return this._withIoRetry(() => this._facets(libId));
  }

  _facets(libId) {
    if (!this.available || !this.db) return { genres: [], years: [] };
    const meta = this.db.prepare('SELECT scanned_at AS scannedAt FROM library_meta WHERE lib_id = ?').get(libId);
    const scannedAt = meta ? meta.scannedAt : 0;
    const hit = this._facetCache.get(libId);
    if (hit && hit.scannedAt === scannedAt) return hit.facets;
    const rows = this.db.prepare(`
      SELECT genres, year FROM library_items WHERE lib_id = ? AND kind != 'episode'
    `).all(libId);
    const genres = new Set();
    const years = new Set();
    for (const row of rows) {
      const year = parseInt(row.year, 10);
      if (year) years.add(year);
      for (const part of String(row.genres || '').split('|')) {
        const id = parseInt(part, 10);
        if (id) genres.add(id);
      }
    }
    const facets = { genres: [...genres], years: [...years].sort((a, b) => b - a) };
    this._facetCache.set(libId, { scannedAt, facets });
    return facets;
  }

  page(libId, opts = {}) {
    if (!this.available || !this.db) return null;
    return this._withIoRetry(() => this._page(libId, opts));
  }

  _page(libId, { offset = 0, limit = 72, sort = 'added.desc', genre = 0, genreIds = null, year = 0, years = null, q = '', starts = '', before = '', showIdx = null } = {}) {
    if (!this.available || !this.db) return null;
    const meta = this.db.prepare('SELECT scanned_at AS scannedAt FROM library_meta WHERE lib_id = ?').get(libId);
    if (!meta) return null;
    offset = Math.max(0, parseInt(offset, 10) || 0);
    limit = Math.max(1, Math.min(8000, parseInt(limit, 10) || 72));
    genre = parseInt(genre, 10) || 0;
    const ids = (Array.isArray(genreIds) ? genreIds : []).map((id) => parseInt(id, 10)).filter(Boolean);
    if (genre) ids.push(genre);
    const yearList = (Array.isArray(years) ? years : []).map((n) => parseInt(n, 10)).filter(Boolean);
    if (parseInt(year, 10)) yearList.push(parseInt(year, 10));
    let where = 'lib_id = ?';
    const args = [libId];
    let order = 'added_at DESC, idx ASC';
    let show = null;
    if (showIdx !== null && Number.isFinite(showIdx)) {
      show = this.item(libId, showIdx);
      where += " AND kind = 'episode' AND show_idx = ?";
      args.push(showIdx);
      order = 'season ASC, episode ASC, title_key ASC';
    } else {
      where += " AND kind != 'episode'";
      if (ids.length) {
        where += ` AND (${ids.map(() => 'genres LIKE ?').join(' OR ')})`;
        for (const id of ids) args.push(`%|${id}|%`);
      }
      if (yearList.length) {
        where += ` AND year IN (${yearList.map(() => '?').join(',')})`;
        args.push(...yearList);
      }
      const query = String(q || '').trim().toLowerCase();
      if (query) {
        // Fold once per scan. Filtering before LIMIT keeps paging and facet
        // counts correct even on SQLite builds without Unicode lower().
        const matches = libraryTitleFilter(query);
        const indices = (this._searchIndexFor(libId) || []).filter(matches).map((row) => row.idx);
        where += ' AND idx IN (SELECT value FROM json_each(?))';
        args.push(JSON.stringify(indices));
      }
      const letter = String(starts || '').trim().toLowerCase().replace(/[%_]/g, '');
      if (letter) {
        where += ` AND (
          CASE
            WHEN title_key LIKE 'the %' THEN substr(title_key, 5)
            WHEN title_key LIKE 'an %' THEN substr(title_key, 4)
            WHEN title_key LIKE 'a %' THEN substr(title_key, 3)
            ELSE title_key
          END LIKE ?
          OR lower(substr(title, 1, 1)) = ?
        )`;
        args.push(`${letter}%`, letter);
      }
      if (before) {
        where += ` AND NOT (
          CASE
            WHEN title_key LIKE 'the %' THEN substr(title_key, 5)
            WHEN title_key LIKE 'an %' THEN substr(title_key, 4)
            WHEN title_key LIKE 'a %' THEN substr(title_key, 3)
            ELSE title_key
          END GLOB '[a-z]*'
        )`;
      }
      if (sort === 'title.asc') order = 'title COLLATE NOCASE ASC, idx ASC';
      else if (sort === 'title.desc') order = 'title COLLATE NOCASE DESC, idx ASC';
      else if (sort === 'year.desc') order = 'year DESC, title COLLATE NOCASE ASC';
      else if (sort === 'year.asc') order = 'year ASC, title COLLATE NOCASE ASC';
      else if (sort === 'rating.desc') order = 'rating DESC, title COLLATE NOCASE ASC';
      else if (sort === 'rating.asc') order = 'rating ASC, title COLLATE NOCASE ASC';
      else if (sort === 'added.asc') order = 'added_at ASC, idx ASC';
      else if (sort === 'runtime.desc') order = `CAST(json_extract(payload, '$.runtime') AS REAL) DESC, title COLLATE NOCASE ASC`;
      else if (sort === 'runtime.asc') order = `CAST(json_extract(payload, '$.runtime') AS REAL) ASC, title COLLATE NOCASE ASC`;
      else if (sort === 'content.desc' || sort === 'content.asc') {
        const dir = sort === 'content.asc' ? 'ASC' : 'DESC';
        order = `COALESCE((SELECT MAX(ep.added_at) FROM library_items ep WHERE ep.lib_id = library_items.lib_id AND ep.kind = 'episode' AND ep.show_idx = library_items.idx), library_items.added_at) ${dir}, title COLLATE NOCASE ASC`;
      }
      else if (sort === 'random') order = '(idx * 7919) % 104729 ASC, idx ASC';
    }
    const totalRow = this.db.prepare(`SELECT COUNT(*) AS n FROM library_items WHERE ${where}`).get(...args);
    const rows = this.db.prepare(`
      SELECT payload FROM library_items
      WHERE ${where}
      ORDER BY ${order}
      LIMIT ? OFFSET ?
    `).all(...args, limit, offset);
    const items = rows.map((r) => this._parsePayload(r)).filter(Boolean);
    // Library grid: a show card says which of its episodes are new (batched in one query
    // across all recent shows on the page instead of up to 72 per-show queries).
    if (showIdx === null) {
      const shows = items.filter((item) => item && item.kind === 'show');
      if (shows.length) {
        const infos = this.newEpisodeInfoBatch(libId, shows);
        for (const showItem of shows) {
          const info = infos.get(parseInt(showItem.idx, 10));
          if (info) Object.assign(showItem, info);
        }
      }
    }
    return {
      scannedAt: meta.scannedAt,
      offset,
      limit,
      total: totalRow ? totalRow.n : items.length,
      hasMore: offset + items.length < ((totalRow && totalRow.n) || 0),
      genres: showIdx === null ? this.genresCached(libId, meta.scannedAt) : [],
      show,
      items,
    };
  }

  _contentWords(s) {
    const stop = new Set(['the', 'a', 'an', 'of']);
    const words = this._titleKey(s).split(/\s+/).filter(Boolean);
    const content = words.filter((w) => !stop.has(w));
    return content.length ? content : words;
  }

  _titleMatches(query, title) {
    const need = this._contentWords(query);
    const tw = this._titleKey(title).split(/\s+/).filter(Boolean);
    if (!need.length || !tw.length) return false;
    if (need.every((w) => tw.some((t) => t === w || t === w + 's' || w === t + 's'))) return true;
    const packed = tw.join('');
    return need.every((w) => w.length >= 4 && packed.includes(w));
  }

  hasLibrary(libId) {
    if (!this.available || !this.db) return false;
    return this._withIoRetry(() => {
      if (!this.available || !this.db) return false;
      const row = this.db.prepare('SELECT 1 FROM library_meta WHERE lib_id = ?').get(String(libId));
      return !!row;
    });
  }

  // Top-level (non-episode) search index cached per (libId, scannedAt). A large library can hold
  // 80k+ episodes, but only a few thousand movies/shows; keeping this tiny projection avoids
  // loading + JSON.parsing every episode on every non-library search while keeping Latin,
  // matched-title, typo, and Persian (Yeh/Kaf/ZWNJ-folded) searches sub-millisecond.
  _searchIndexFor(libId) {
    if (!this.available || !this.db) return null;
    const id = String(libId);
    const meta = this.db.prepare('SELECT scanned_at AS scannedAt FROM library_meta WHERE lib_id = ?').get(id);
    if (!meta) {
      this._searchCache.delete(id);
      return null;
    }
    const cached = this._searchCache.get(id);
    if (cached && cached.scannedAt === meta.scannedAt) return cached.rows;
    const sqlRows = this.db.prepare(`
      SELECT idx, title, payload FROM library_items
      WHERE lib_id = ? AND kind != 'episode'
      ORDER BY added_at DESC, idx ASC
    `).all(id);
    const rows = [];
    for (const r of sqlRows) {
      const item = this._parsePayload(r);
      if (!item) continue;
      const title = String(item.title || r.title || '');
      const originalTitle = String(item.originalTitle || '');
      const matchTitle = String(item.matchTitle || '');
      const entry = { idx: r.idx, title, originalTitle, matchTitle };
      entry._searchNames = librarySearchNames(item);
      // A NUL separates aliases so the compact match cannot cross a name
      // boundary. Build it once, not on each keystroke for every row.
      const names = entry._searchNames.join('\0');
      entry._joinedNames = /\p{Script=Arabic}/u.test(names) ? names.replace(/ /g, '') : '';
      rows.push(entry);
    }
    this._searchCache.set(id, { scannedAt: meta.scannedAt, rows });
    return rows;
  }

  searchByMatcher(allowedLibIds = [], matcher, limit = 24) {
    if (!this.available || !this.db || !allowedLibIds.length || typeof matcher !== 'function') return [];
    return this._withIoRetry(() => {
      if (!this.available || !this.db) return [];
      const cap = Math.max(1, Math.min(40, parseInt(limit, 10) || 24));
      const libs = [...new Set(allowedLibIds.map(String))].slice(0, 40);
      const out = [];
      const seen = new Set();
      for (const libId of libs) {
        const rows = this._searchIndexFor(libId);
        if (!rows || !rows.length) continue;
        for (const entry of rows) {
          if (!matcher(entry)) continue;
          const key = `${libId}:${entry.idx}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const full = this.item(libId, entry.idx);
          if (full) out.push({ libId, item: full });
          if (out.length >= cap) return out;
        }
      }
      return out;
    });
  }

  topTitles(allowedLibIds = [], max = 4000) {
    if (!this.available || !this.db || !allowedLibIds.length) return [];
    return this._withIoRetry(() => {
      if (!this.available || !this.db) return [];
      const cap = Math.max(1, parseInt(max, 10) || 4000);
      const out = [];
      const libs = [...new Set(allowedLibIds.map(String))].slice(0, 40);
      for (const libId of libs) {
        const rows = this._searchIndexFor(libId);
        if (!rows || !rows.length) continue;
        for (const entry of rows) {
          if (entry.title) out.push(entry.title);
          if (entry.originalTitle && entry.originalTitle !== entry.title) out.push(entry.originalTitle);
          if (out.length >= cap) return out;
        }
      }
      return out;
    });
  }

  search(query, allowedLibIds = [], limit = 24) {
    if (!this.available || !this.db || !allowedLibIds.length) return [];
    return this._withIoRetry(() => {
      if (!this.available || !this.db) return [];
      const raw = String(query || '').trim();
      if (raw.length < 2) return [];
      const cap = Math.max(1, Math.min(40, parseInt(limit, 10) || 24));
      if (/[^\x00-\x7f]/.test(raw)) {
        return this.searchByMatcher(allowedLibIds, libraryTitleFilter(raw), cap);
      }
      const needles = this._contentWords(raw)
        .map((w) => w.replace(/[%_]/g, ''))
        .filter((w) => w.length >= 2)
        .slice(0, 6);
      if (!needles.length) return [];
      // Include aliases even when another row matched its display name.
      // Pre-filter cheaply, then apply the existing strict word matching.
      return this.searchByMatcher(allowedLibIds, (entry) => entry._searchNames.some((name) =>
        needles.every((word) => name.includes(word)) && this._titleMatches(raw, name)), cap);
    });
  }

  // New episodes of a show, for the "S01E05 new" / "3 new episodes" line on library cards: the
  // episodes that arrived together with its newest one (within `batchMs`), and which is newest.
  // Only when that newest episode came in the last `recentMs`; otherwise nothing is new.
  newEpisodeInfo(libId, show, { batchMs = 3 * 24 * 60 * 60 * 1000, recentMs = 30 * 24 * 60 * 60 * 1000, now = Date.now() } = {}) {
    if (!this.available || !this.db || !show || show.kind !== 'show') return null;
    const newest = Number(show.addedAt) || 0;
    if (!newest || now - newest > recentMs) return null;
    return this._withIoRetry(() => {
      if (!this.available || !this.db) return null;
      if (!this._newEpisodesStmt) {
        this._newEpisodesStmt = this.db.prepare(`
          SELECT season, episode FROM library_items
          WHERE lib_id = ? AND kind = 'episode' AND show_idx = ? AND added_at >= ?
          GROUP BY season, episode
          ORDER BY MAX(added_at) DESC, season DESC, episode DESC
        `);
      }
      const eps = this._newEpisodesStmt.all(libId, parseInt(show.idx, 10), newest - batchMs);
      if (!eps.length) return null;
      return { newEpisodes: eps.length, latestEpisode: { s: eps[0].season, e: eps[0].episode } };
    });
  }

  newEpisodeInfoBatch(libId, shows = [], { batchMs = 3 * 24 * 60 * 60 * 1000, recentMs = 30 * 24 * 60 * 60 * 1000, now = Date.now() } = {}) {
    const out = new Map();
    if (!this.available || !this.db || !Array.isArray(shows) || !shows.length) return out;
    const eligible = [];
    let minCutoff = Infinity;
    for (const show of shows) {
      if (!show || show.kind !== 'show') continue;
      const idx = parseInt(show.idx, 10);
      const newest = Number(show.addedAt) || 0;
      if (!Number.isFinite(idx) || !newest || now - newest > recentMs) continue;
      const cutoff = newest - batchMs;
      if (cutoff < minCutoff) minCutoff = cutoff;
      eligible.push({ idx, cutoff });
    }
    if (!eligible.length) return out;
    const cutoffByIdx = new Map(eligible.map((e) => [e.idx, e.cutoff]));
    const marks = eligible.map(() => '?').join(',');
    const rows = this.db.prepare(`
      SELECT show_idx, season, episode, MAX(added_at) AS added_at FROM library_items
      WHERE lib_id = ? AND kind = 'episode' AND show_idx IN (${marks}) AND added_at >= ?
      GROUP BY show_idx, season, episode
      ORDER BY show_idx ASC, added_at DESC, season DESC, episode DESC
    `).all(String(libId), ...eligible.map((e) => e.idx), minCutoff);
    for (const row of rows) {
      const sIdx = Number(row.show_idx);
      const cutoff = cutoffByIdx.get(sIdx);
      if (cutoff === undefined || Number(row.added_at) < cutoff) continue;
      const cur = out.get(sIdx);
      if (!cur) out.set(sIdx, { newEpisodes: 1, latestEpisode: { s: row.season, e: row.episode } });
      else cur.newEpisodes++;
    }
    return out;
  }

  lookup(keys = [], allowedLibIds = []) {
    if (!this.available || !this.db || !keys.length || !allowedLibIds.length) return {};
    return this._withIoRetry(() => this._lookup(keys, allowedLibIds));
  }

  _lookup(keys = [], allowedLibIds = []) {
    if (!this.available || !this.db || !keys.length || !allowedLibIds.length) return {};
    const out = {};
    const libs = new Set(allowedLibIds.map(String));
    const allForMovie = this.db.prepare("SELECT lib_id, payload FROM library_items WHERE tmdb_id = ? AND kind = 'movie' ORDER BY added_at DESC LIMIT 10");
    const allForEpisode = this.db.prepare("SELECT lib_id, payload FROM library_items WHERE tmdb_id = ? AND kind = 'episode' AND season = ? AND episode = ? ORDER BY added_at DESC LIMIT 10");
    for (const key of keys.map(String)) {
      let rows = [];
      let m = /^tmdb:movie:(\d+)$/i.exec(key);
      if (m) rows = allForMovie.all(parseInt(m[1], 10));
      else {
        m = /^tmdb:tv:(\d+):s(\d+)e(\d+)$/i.exec(key);
        if (m) rows = allForEpisode.all(parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10));
        else {
          // A stable key (12 hex, maybe :s<N>e<M>) names the item on disk; a legacy key (at most 5
          // digits) names a scan position and is still read for rows saved before 3.4.16.
          const stable = /^local:([^:]+):[0-9a-f]{12}(?::s\d+e\d+)?$/i.exec(key);
          m = stable ? null : /^local:([^:]+):(\d{1,5})$/i.exec(key);
          if (stable && libs.has(String(stable[1]))) {
            const item = this.itemByKey(stable[1], key);
            if (item) out[key] = { libId: stable[1], item };
          } else if (m && libs.has(String(m[1]))) {
            const item = this.item(m[1], m[2]);
            if (item) out[key] = { libId: m[1], item };
          }
        }
      }
      const row = rows.find((r) => libs.has(String(r.lib_id)));
      const item = this._parsePayload(row);
      if (item) out[key] = { libId: row.lib_id, item };
    }
    return out;
  }
}

module.exports = { LibraryDb, libraryTitleFilter };
