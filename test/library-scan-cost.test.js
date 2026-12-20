'use strict';

// Library auto-scan cost (result 89, Part A). A pass is sync disk work on the thread that sends
// the video, and a user share answers every listing and every failed open slowly. So:
// - each folder is listed ONCE per pass and an NFO is opened only when the listing has it, and
//   read once;
// - an unchanged pass does not rewrite the library database;
// - the 15-minute auto-scan waits while anything plays (a stream or a Live TV viewer), with a
//   2-hour cap, and "Scan now" never waits.
// Every name here is made up.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { httpJson, bootServer, setupAdmin } = require('./helpers');
const { LibraryDb } = require('../server/library-db');

const put = (root, rel, body = 'V') => {
  const f = path.join(root, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, body);
};

function makeLibrary() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-scancost-'));
  put(root, 'Amber Gate (2001)/Amber Gate.mkv');
  put(root, 'Amber Gate (2001)/Amber Gate.nfo', '<movie><title>Amber Gate</title><year>2001</year><plot>A made-up plot.</plot></movie>');
  put(root, 'Amber Gate (2001)/poster.jpg', 'J');
  put(root, 'Birch Line (2003)/Birch Line.mkv');
  put(root, 'Birch Line (2003)/movie.nfo', '<movie><title>Birch Line</title><thumb aspect="poster">cover.jpg</thumb></movie>');
  put(root, 'Birch Line (2003)/cover.jpg', 'J');
  put(root, 'Cedar Field (2005)/Cedar Field.mkv');
  put(root, 'Dune Harbor/tvshow.nfo', '<tvshow><title>Dune Harbor</title><plot>Made-up show.</plot></tvshow>');
  put(root, 'Dune Harbor/Season 01/Dune Harbor - S01E01.mp4');
  put(root, 'Dune Harbor/Season 01/Dune Harbor - S01E01.nfo', '<episodedetails><title>Pilot</title></episodedetails>');
  put(root, 'Dune Harbor/Season 01/Dune Harbor - S01E02.mp4');
  put(root, 'Dune Harbor/Season 02/Dune Harbor - S02E01.mp4');
  put(root, 'Loose Reel (2007).mkv');
  return root;
}
const FOLDERS = 7; // root, 3 film folders, the show folder, 2 season folders
const NFOS = 4;    // Amber Gate.nfo, movie.nfo, tvshow.nfo, the S01E01 episode NFO

async function scanAndWait(port, id, admin) {
  await httpJson(port, 'POST', `/api/libraries/${id}/scan`, {}, admin);
  for (let i = 0; i < 200; i++) {
    const st = await httpJson(port, 'GET', `/api/libraries/${id}/scanstatus`, null, admin);
    if (!st.json.running) return st.json;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('scan did not finish');
}

function spyFs(root) {
  const seen = { readdir: [], read: [], readFail: [] };
  const origDir = fs.readdirSync;
  const origRead = fs.readFileSync;
  const under = (p) => String(p).startsWith(root);
  fs.readdirSync = function spyReaddir(p, ...a) {
    if (under(p)) seen.readdir.push(String(p));
    return origDir.call(this, p, ...a);
  };
  fs.readFileSync = function spyRead(p, ...a) {
    if (!under(p)) return origRead.call(this, p, ...a);
    try {
      const r = origRead.call(this, p, ...a);
      seen.read.push(String(p));
      return r;
    } catch (e) { seen.readFail.push(String(p)); throw e; }
  };
  seen.restore = () => { fs.readdirSync = origDir; fs.readFileSync = origRead; };
  return seen;
}

test('an unchanged library pass lists each folder once, opens only NFOs that exist, and keeps the database rows', async () => {
  const lib = makeLibrary();
  const srv = await bootServer({ TMDB_BASE: null });
  const replace = LibraryDb.prototype.replaceLibrary;
  let replaced = 0;
  LibraryDb.prototype.replaceLibrary = function counted(...a) { replaced++; return replace.apply(this, a); };
  try {
    const admin = await setupAdmin(srv.port);
    const created = await httpJson(srv.port, 'POST', '/api/libraries', { name: 'Cost', kind: 'movie', path: lib }, admin);
    assert.strictEqual(created.status, 200, created.raw);
    const id = created.json.id;
    const first = await scanAndWait(srv.port, id, admin);
    assert.ok(first.count >= 8, `first scan found the items: ${JSON.stringify(first)}`);
    const writesAfterFirst = replaced;
    assert.ok(writesAfterFirst >= 1, 'the first scan writes the rows');

    const spy = spyFs(lib);
    let second;
    try { second = await scanAndWait(srv.port, id, admin); } finally { spy.restore(); }
    assert.strictEqual(second.count, first.count);
    assert.strictEqual(new Set(spy.readdir).size, spy.readdir.length, `a folder was listed twice: ${spy.readdir.join(' | ')}`);
    assert.strictEqual(spy.readdir.length, FOLDERS, `every folder listed once: ${spy.readdir.join(' | ')}`);
    assert.deepStrictEqual(spy.readFail, [], 'no blind open of an NFO that is not in the listing');
    assert.strictEqual(spy.read.length, NFOS, `each NFO read once: ${spy.read.join(' | ')}`);
    assert.strictEqual(replaced, writesAfterFirst, 'an unchanged pass does not rewrite the library rows');

    // The NFO data still lands: titles, the NFO-named cover and the folder poster.
    assert.strictEqual(second.withLocalArt, first.withLocalArt);
    assert.ok(second.withLocalArt >= 2, 'poster.jpg and the cover named in movie.nfo are found');
    const items = (await httpJson(srv.port, 'GET', `/api/libraries/${id}/items?limit=60`, null, admin)).json.items || [];
    const titles = items.map((i) => i.title);
    assert.ok(titles.includes('Amber Gate') && titles.includes('Birch Line') && titles.includes('Dune Harbor'), titles.join(', '));

    // A new film is a change: that pass writes the rows again.
    put(lib, 'Elm Ridge (2009)/Elm Ridge.mkv');
    const third = await scanAndWait(srv.port, id, admin);
    assert.strictEqual(third.count, first.count + 1);
    assert.strictEqual(replaced, writesAfterFirst + 1, 'a changed pass writes the rows');
  } finally {
    LibraryDb.prototype.replaceLibrary = replace;
    await srv.shutdown();
    fs.rmSync(lib, { recursive: true, force: true });
  }
});

test('the auto-scan waits while a stream or a Live TV viewer plays, runs after playback stops or after 2 h, and Scan now never waits', async () => {
  const lib = makeLibrary();
  const srv = await bootServer({ TMDB_BASE: null });
  try {
    const admin = await setupAdmin(srv.port);
    assert.strictEqual((await httpJson(srv.port, 'POST', '/api/settings', { libAutoScanMin: 15 }, admin)).status, 200);
    const created = await httpJson(srv.port, 'POST', '/api/libraries', { name: 'Wait', kind: 'movie', path: lib }, admin);
    const id = created.json.id;
    await scanAndWait(srv.port, id, admin);
    const t0 = Date.now() + 60 * 60000; // well past any earlier pass
    const MIN = 60000;

    // A stream plays: the due pass waits.
    srv.mounts.set('zz-fake-play', { id: 'zz-fake-play', streamable: true, _activeStreamReads: 1 });
    assert.deepStrictEqual(srv.playbackActiveForAutoScan(t0), { vod: 1, live: 0 });
    assert.strictEqual(srv.autoScanTick(t0), 'deferred');
    assert.strictEqual(srv.autoScanTick(t0 + MIN), 'deferred', 'still waiting a minute later');
    // Scan now is never deferred.
    const manual = await scanAndWait(srv.port, id, admin);
    assert.ok(manual.count >= 8, 'Scan now ran while the stream played');
    // The cap: two hours after it became due, it runs anyway.
    assert.strictEqual(srv.autoScanTick(t0 + 120 * MIN), 'started');
    await scanAndWait(srv.port, id, admin);
    srv.mounts.delete('zz-fake-play');

    // A Live TV viewer counts too.
    const t1 = t0 + 140 * MIN;
    srv.liveStreamsForTest().set('zz-fake-live', { key: 'zz-fake-live' });
    assert.strictEqual(srv.playbackActiveForAutoScan(t1).live, 1);
    assert.strictEqual(srv.autoScanTick(t1), 'deferred');
    // Playback stops: the next tick runs it.
    srv.liveStreamsForTest().delete('zz-fake-live');
    assert.strictEqual(srv.autoScanTick(t1 + MIN), 'started');
    await scanAndWait(srv.port, id, admin);
    assert.strictEqual(srv.autoScanTick(t1 + 2 * MIN), 'not-due', 'the next pass is 15 minutes later');
  } finally {
    srv.mounts.delete('zz-fake-play');
    srv.liveStreamsForTest().delete('zz-fake-live');
    await srv.shutdown();
    fs.rmSync(lib, { recursive: true, force: true });
  }
});

test('the scan reads file sizes without holding the server: a slow size read on the share does not stop other requests', async () => {
  // A user share can take seconds to answer one size read. A sync read froze the whole server
  // (the thread that sends the video) for that long; the async read lets other requests through.
  const lib = makeLibrary();
  const srv = await bootServer({ TMDB_BASE: null });
  const origStat = fs.promises.stat;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let held = 0;
  fs.promises.stat = async function gatedStat(p, ...a) {
    if (String(p).startsWith(lib) && /\.(mkv|mp4)$/i.test(String(p))) { held++; await gate; }
    return origStat.call(this, p, ...a);
  };
  try {
    const admin = await setupAdmin(srv.port);
    const id = (await httpJson(srv.port, 'POST', '/api/libraries', { name: 'Slow', kind: 'movie', path: lib }, admin)).json.id;
    const started = await httpJson(srv.port, 'POST', `/api/libraries/${id}/scan`, {}, admin);
    assert.ok(started.status === 200 || started.status === 202, started.raw);
    for (let i = 0; i < 200 && !held; i++) await new Promise((r) => setTimeout(r, 25));
    assert.ok(held >= 1, 'the scan reads media sizes through the async API');
    const t0 = Date.now();
    const server = await httpJson(srv.port, 'GET', '/api/server', null);
    assert.strictEqual(server.status, 200);
    assert.ok(Date.now() - t0 < 1000, 'the server answers promptly while a size read is still pending');
    const mid = await httpJson(srv.port, 'GET', `/api/libraries/${id}/scanstatus`, null, admin);
    assert.ok(mid.json.running, 'the scan is still waiting on the size read');
    release();
    const done = await scanAndWait(srv.port, id, admin);
    assert.ok(done.count >= 8, `the scan finishes once the share answers: ${JSON.stringify(done)}`);
  } finally {
    release();
    fs.promises.stat = origStat;
    await srv.shutdown();
    fs.rmSync(lib, { recursive: true, force: true });
  }
});

test('a library kept in the JSON store moves into SQLite on the next scan, even when nothing changed', async () => {
  // SQLite could not open (a folder sits where the database file goes): the scan keeps its rows in
  // the JSON store. Once SQLite opens again, the next pass must move them there, as 3.4.14 did; an
  // unchanged pass that only "moves the scan time" found no SQLite row to move and wrote nothing.
  const lib = makeLibrary();
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-scancost-json-'));
  const blocker = path.join(data, 'library.sqlite');
  fs.mkdirSync(blocker);
  let id;
  let first;
  const one = await bootServer({ TRIBOON_DATA: data, TMDB_BASE: null });
  try {
    const admin = await setupAdmin(one.port);
    id = (await httpJson(one.port, 'POST', '/api/libraries', { name: 'Json', kind: 'movie', path: lib }, admin)).json.id;
    first = await scanAndWait(one.port, id, admin);
    assert.ok(first.count >= 8, `the JSON-only scan found the items: ${JSON.stringify(first)}`);
  } finally {
    await one.shutdown();
  }
  fs.rmSync(blocker, { recursive: true, force: true });
  const two = await bootServer({ TRIBOON_DATA: data, TMDB_BASE: null });
  try {
    const login = await httpJson(two.port, 'POST', '/api/login', { name: 'owner', password: 'hunter22' });
    assert.strictEqual(login.status, 200, login.raw);
    const second = await scanAndWait(two.port, id, login.json.token);
    assert.strictEqual(second.count, first.count, 'nothing changed on disk');
  } finally {
    await two.shutdown();
  }
  const db = new LibraryDb(data);
  try {
    assert.ok(db.available, 'SQLite opens now');
    const rec = db.readLibrary(id);
    assert.ok(rec && rec.items && rec.items.length === first.count, `the rows are in SQLite after the scan (${rec ? rec.items.length : 'none'})`);
  } finally {
    db.close();
    fs.rmSync(lib, { recursive: true, force: true });
    fs.rmSync(data, { recursive: true, force: true });
  }
});

test('local-library Continue Watching and Next-Up preserve folder show context for automatic next-episode playback', async () => {
  const lib = makeLibrary();
  const srv = await bootServer({ TMDB_BASE: null });
  try {
    const admin = await setupAdmin(srv.port);
    const created = await httpJson(srv.port, 'POST', '/api/libraries', { name: 'Shows', kind: 'tv', path: lib }, admin);
    assert.strictEqual(created.status, 200, created.raw);
    const id = created.json.id;
    await scanAndWait(srv.port, id, admin);

    const all = await httpJson(srv.port, 'GET', `/api/libraries/${id}/items`, null, admin);
    assert.strictEqual(all.status, 200);
    const show = (all.json.items || []).find((x) => x.kind === 'show' && /Dune Harbor/i.test(x.title));
    const ep1 = (all.json.items || []).find((x) => x.kind === 'episode' && x.showIdx === show.idx && x.s === 1 && x.e === 1);
    const ep2 = (all.json.items || []).find((x) => x.kind === 'episode' && x.showIdx === show.idx && x.s === 1 && x.e === 2);
    assert.ok(show && ep1 && ep2, 'Dune Harbor show + S01E01 + S01E02 scanned');

    // 1. /api/libraries/local-lookup returns libId, idx, showIdx, s, e, kind on a cold client
    const lookup = await httpJson(srv.port, 'GET', `/api/libraries/local-lookup?key=${encodeURIComponent(ep1.watchKey)}`, null, admin);
    assert.strictEqual(lookup.status, 200);
    const hit = lookup.json.items && lookup.json.items[ep1.watchKey];
    assert.ok(hit, 'local-lookup found S01E01 by stable watch key');
    assert.strictEqual(hit.libId, id, 'local-lookup includes libId');
    assert.strictEqual(hit.showIdx, show.idx, 'local-lookup includes showIdx');
    assert.strictEqual(hit.idx, ep1.idx, 'local-lookup includes idx');
    assert.strictEqual(hit.kind, 'episode');

    // 2. Finishing S01E01 produces a Home Next-Up card for S01E02 carrying full folder show context
    const saved = await httpJson(srv.port, 'POST', '/api/watch', {
      key: ep1.watchKey, position: 1500, duration: 1500, watched: true,
      meta: { title: 'Dune Harbor — S01E01 · Pilot', type: 'episode', season: 1, episode: 1 },
    }, admin);
    assert.strictEqual(saved.status, 200);
    const nextRes = await httpJson(srv.port, 'GET', '/api/watch/next', null, admin);
    assert.strictEqual(nextRes.status, 200);
    const nextCard = (nextRes.json || []).find((x) => x && x.key === ep2.watchKey);
    assert.ok(nextCard, 'watch/next generated a local Next-Up card for S01E02');
    assert.strictEqual(nextCard._libId, id);
    assert.strictEqual(nextCard._showIdx, show.idx, 'Next-Up card carries _showIdx');
    assert.strictEqual(nextCard._showOpen, show.idx, 'Next-Up card carries _showOpen');
    assert.strictEqual(nextCard._idx, ep2.idx, 'Next-Up card carries _idx');
    assert.strictEqual(nextCard._local.libId, id, 'Next-Up _local carries libId');
    assert.strictEqual(nextCard._local.showIdx, show.idx, 'Next-Up _local carries showIdx');

    // 3. Cold-boot web client (S.libCache = {}) hydrates S01E01 via localRecFromPayload +
    //    enrichLibraryEpisodeContext -> playingFromLibraryFolder -> prepNextEpisodeJob -> S01E02!
    const ui = fs.readFileSync(path.join(__dirname, '..', 'web', 'index.html'), 'utf8');
    const sliceFn = (name) => {
      const m = new RegExp(`(?:async\\s+)?function ${name}\\(`).exec(ui);
      assert.ok(m, `extract ${name}`);
      let i = ui.indexOf('{', m.index);
      let d = 0;
      for (; i < ui.length; i++) {
        if (ui[i] === '{') d++;
        else if (ui[i] === '}' && --d === 0) return ui.slice(m.index, i + 1);
      }
      throw new Error(`unterminated ${name}`);
    };
    const S = {
      libraries: [], // even before /api/libraries resolves
      libCache: {},
      libByTmdb: {},
      localMap: {},
      playing: null,
      nextEp: null,
    };
    const helpers = new Function('S', 'localLibraryCover', 'attachLocalWatchContext', 'attachLibraryEpisodeFromShow',
      'episodeKeyParts', 'localPlaybackForItem', 'ensureLocalPlaybackForItem', 'updateNextEpisodeButton',
      'localShowEpisodeList', 'localShowItemForEpisode', 'localEpisodeItemOf', 'localEpisodeDisplayName',
      'preferredQualityRankForItem', 'pad2', 'getPlayerEpisodeContext', 'api', 'epItemOf', 'img', 'STILL_W', 'todayStr',
      [
        sliceFn('localRecFromPayload'),
        sliceFn('libraryShowIdx'),
        sliceFn('enrichLibraryEpisodeContext'),
        sliceFn('playingFromLibraryFolder'),
        sliceFn('prepLocalLibraryNextEpisode'),
        sliceFn('prepNextEpisodeJob'),
        'return { localRecFromPayload, enrichLibraryEpisodeContext, playingFromLibraryFolder, prepNextEpisodeJob };',
      ].join('\n'))(
      S,
      () => ({ poster: '', backdrop: '' }),
      (item) => item, // simulates empty S.libCache
      (_show, item) => item,
      () => null, // unmatched local show has no TMDB episode key
      (item) => (item && item._local) || (S.localMap && item && S.localMap[item.key]) || null,
      async (item) => {
        const rec = helpers.localRecFromPayload(hit);
        S.localMap[item.key] = rec;
        return rec;
      },
      () => {},
      async (item) => ({
        lib: item._lib,
        showIdx: item._showIdx,
        show: { title: 'Dune Harbor', idx: show.idx },
        episodes: [
          { idx: ep1.idx, showIdx: show.idx, s: 1, e: 1, key: ep1.key, watchKey: ep1.watchKey, epTitle: 'Pilot' },
          { idx: ep2.idx, showIdx: show.idx, s: 1, e: 2, key: ep2.key, watchKey: ep2.watchKey, epTitle: 'Episode 2' },
        ],
      }),
      (item, ctx) => ({ title: ctx.show.title, _lib: ctx.lib, _showOpen: ctx.showIdx, _idx: ctx.showIdx }),
      (showObj, ep) => ({
        key: ep.watchKey, type: 'episode', season: ep.s, episode: ep.e,
        _lib: showObj._lib, _showIdx: showObj._showOpen, _idx: ep.idx,
      }),
      (ep) => ep.epTitle || `Episode ${ep.e}`,
      () => null,
      (n) => String(n).padStart(2, '0'),
      async () => { throw new Error('must not call TMDB for local folder show'); },
      async () => { throw new Error('must not call TMDB api'); },
      () => { throw new Error('must not build TMDB ep'); },
      () => '', 'w780', () => '2026-12-03',
    );
    const coldCwItem = { key: ep1.watchKey, title: 'Dune Harbor', type: 'episode', resume: 240 };
    S.playing = { item: coldCwItem };
    await helpers.prepNextEpisodeJob(coldCwItem);
    assert.ok(S.nextEp && S.nextEp.item, 'cold-boot Home Continue Watching local episode populates S.nextEp');
    assert.strictEqual(S.nextEp.item.key, ep2.watchKey, 'S.nextEp targets local S01E02 automatically');
    assert.strictEqual(S.nextEp.tag, 'S01E02');

    // 4. attachLibraryEpisodeFromShow must NEVER hijack an unrelated catalog episode when
    //    S.detailItem still holds a local library title.
    const attachFn = new Function('bindLibrarySource',
      `${sliceFn('libraryShowIdx')}\n${sliceFn('attachLibraryEpisodeFromShow')}\nreturn attachLibraryEpisodeFromShow;`)(() => {});
    const localMovieDetail = { key: `local:${id}:abcd1234`, _lib: { id, path: true }, _idx: 12, tmdbId: null };
    const catalogEp = { key: 'tmdb:tv:95396:s1e1', type: 'episode', tmdbId: 95396, title: 'Severance' };
    const guarded = attachFn(localMovieDetail, catalogEp);
    assert.strictEqual(guarded._lib, undefined, 'unrelated catalog episode must not inherit local library _lib');
    const localShowDetail = { key: `local:${id}:show1`, _lib: { id, path: true }, _showOpen: 5, tmdbId: null };
    const ownEp = { key: `local:${id}:show1:s1e1`, type: 'episode', tmdbId: null };
    const otherShowEp = { key: `local:${id}:show2:s1e1`, type: 'episode', tmdbId: null };
    assert.strictEqual(attachFn(localShowDetail, ownEp)._showIdx, 5, 'own local episode inherits show context');
    assert.strictEqual(attachFn(localShowDetail, otherShowEp)._lib, undefined, 'other local show episode is not hijacked');
  } finally {
    await srv.shutdown();
    fs.rmSync(lib, { recursive: true, force: true });
  }
});

test('scan guards keep the catalog intact and never count sidecars or unvisited folders as media', async () => {
  // Supply synthetic listings so CI does not have to create 50,000 files. The real
  // scan, SQLite save, status handler and paged reads still run end-to-end.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-scanguards-'));
  const srv = await bootServer({ TMDB_BASE: null });
  const list = fs.readdirSync, stat = fs.statSync, asyncStat = fs.promises.stat;
  const entry = (name, dir = false) => ({ name, isDirectory: () => dir, isFile: () => !dir });
  const files = (n, ext) => Array.from({ length: n }, (_, i) => entry('File' + i + ext));
  const episodes = (n) => Array.from({ length: n }, (_, i) =>
    entry('S' + (1 + Math.floor(i / 100)) + 'E' + (1 + i % 100) + '.mp4'));
  const fakeFile = (p) => String(p).startsWith(root + path.sep) && String(p).endsWith('.mp4');
  const info = { size: 100, mtimeMs: 12345678 };
  const tree = new Map();
  try {
    const admin = await setupAdmin(srv.port);
    const created = await httpJson(srv.port, 'POST', '/api/libraries',
      { name: 'Bounds', kind: 'tv', path: root, tmdbMatch: 'local' }, admin);
    assert.strictEqual(created.status, 200, created.raw);
    const id = created.json.id;
    const fault = (code) => Object.assign(new Error('fake disk failure under ' + root), { code });
    fs.readdirSync = (p, ...args) => {
      const result = tree.get(p);
      if (result instanceof Error) throw result;
      return result || list(p, ...args);
    };
    fs.statSync = (p, ...args) => fakeFile(p) ? info : stat(p, ...args);
    fs.promises.stat = async (p, ...args) => fakeFile(p) ? info : asyncStat(p, ...args);
    const show = path.join(root, 'Long Series');
    const season = path.join(show, 'Season 1');
    tree.set(root, [...files(10001, '.srt'), entry('Long Series', true), entry('Private', true)]);
    tree.set(path.join(root, 'Private'), fault('EACCES')); // unrelated folder
    tree.set(show, [...files(5001, '.jpg'), entry('Season 1', true)]);
    // Folders inside a season aren't visited by the scanner.
    tree.set(season, [...Array.from({ length: 5001 }, (_, i) => entry('Extra' + i, true)), ...episodes(2000)]);
    const first = await scanAndWait(srv.port, id, admin);
    assert.strictEqual(first.count, 2001, JSON.stringify(first));
    const lastPage = async () => (await httpJson(srv.port, 'GET',
      '/api/libraries/' + id + '/items?showIdx=0&offset=1999&limit=1', null, admin)).json;
    const saved = await lastPage();
    assert.strictEqual(saved.total, 2000);
    assert.strictEqual(saved.items[0].e, 100);

    const expectGuard = async (limit) => {
      const result = await scanAndWait(srv.port, id, admin);
      assert.match(String(result.error), new RegExp(limit + '.*kept'), JSON.stringify(result));
      assert.ok(!result.error.includes(root), 'no private path in status');
      const after = await lastPage();
      assert.strictEqual(after.scannedAt, saved.scannedAt);
      assert.strictEqual(after.items[0].key, saved.items[0].key);
    };
    // A readable sibling prevents the empty-library guard from masking a partial walk.
    tree.set(root, [entry('Long Series', true), entry('Later.mp4')]);
    for (const code of ['EIO', 'ESTALE', 'ENETUNREACH', 'EACCES', 'EPERM']) {
      tree.set(season, fault(code));
      await expectGuard('unreadable');
    }
    tree.set(root, [entry('Other', true), entry('Later.mp4')]);
    tree.set(path.join(root, 'Other'), fault('EIO'));
    await expectGuard('unreadable');
    tree.set(path.join(root, 'Other'), [entry('Broken.mp4')]);
    const mockStat = fs.statSync;
    fs.statSync = (p, ...args) => {
      if (p === path.join(root, 'Other', 'Broken.mp4')) throw fault('EIO');
      return mockStat(p, ...args);
    };
    await expectGuard('unreadable');
    fs.statSync = mockStat;
    tree.set(root, [entry('Long Series', true)]);
    tree.set(season, episodes(2001));
    await expectGuard(2000);
    tree.set(season, files(5001, '.mp4'));
    await expectGuard(5000);
    tree.set(root, files(10001, '.mp4'));
    await expectGuard(10000);

    // One top-level folder can overshoot the total before the next root check.
    tree.set(root, [entry('Collection', true)]);
    const group = path.join(root, 'Collection');
    const shows = Array.from({ length: 25 }, (_, i) => entry('Title' + i, true));
    tree.set(group, shows);
    const series = episodes(2000);
    for (const dir of shows) tree.set(path.join(group, dir.name), series);
    await expectGuard(50000);
    // Exactly 50,000 at a root boundary must not silently drop the next title.
    tree.set(path.join(group, shows.at(-1).name), series.slice(25));
    tree.set(root, [entry('Collection', true), entry('Later.mp4')]);
    await expectGuard(50000);
    // A folder removed between listing and opening can disappear normally.
    tree.set(root, [entry('Long Series', true), entry('Later.mp4')]);
    tree.set(show, fault('ENOENT'));
    const removed = await scanAndWait(srv.port, id, admin);
    assert.strictEqual(removed.count, 1, JSON.stringify(removed));
  } finally {
    fs.readdirSync = list;
    fs.statSync = stat;
    fs.promises.stat = asyncStat;
    await srv.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
