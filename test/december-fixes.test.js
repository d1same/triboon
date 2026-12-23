'use strict';
// Regressions found by the December 2026 audit. Each test failed on 3.8.7.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { bootServer, setupAdmin, httpJson } = require('./helpers');
const { ProviderPool, NntpConnection, CAP_HIT_COOLDOWN_MS } = require('../server/nntp');
const { Pipeline } = require('../server/pipeline');
const { mountNzb } = require('../server/archive');
const { parseNzb, nzbPassword } = require('../server/nzb');
const { encodePart } = require('../server/yenc');
const { pickDebridFile, resolveDebridCandidate, clearDebridCloudCache } = require('../server/debrid');
const { writeRar4Store, writeZipStore, seededPayload } = require('./archive-fixtures');

const PART = 64 * 1024;

test('nntp: a 502 before any line opened keeps the plan, and the account recovers its lines', async (t) => {
  const connect = NntpConnection.prototype.connect;
  const realNow = Date.now;
  let skew = 0, full = true, attempts = 0;
  Date.now = () => realNow() + skew;
  NntpConnection.prototype.connect = async function fakeConnect() {
    attempts++;
    if (full) throw new Error('NNTP auth failed: 502 Too many connections');
    this.alive = true;
    this.lastUsed = Date.now();
  };
  t.after(() => { NntpConnection.prototype.connect = connect; Date.now = realNow; });
  const settle = () => new Promise((r) => setTimeout(r, 20));
  const pool = new ProviderPool({ host: 'x' }, 50);
  pool._ensure(50);
  await settle();
  assert.strictEqual(pool.size, 50, 'the refusal named no limit and no line was open: nothing was learned');
  const first = attempts;
  pool._ensure(50);
  await settle();
  assert.strictEqual(attempts, first, 'no login storm while the account is full');
  full = false;
  skew += 10_000;
  pool._ensure(50);
  await settle();
  assert.strictEqual(pool.conns.length, 1, 'one probe line comes back first');
  skew += CAP_HIT_COOLDOWN_MS + 1;
  for (let i = 0; i < 20; i++) {
    for (const c of pool.conns) c.lastUsed = Date.now();
    pool._ensure(50);
    await settle();
  }
  assert.strictEqual(pool.conns.length, 50, 'after the cooldown the account climbs back to its plan');
  const named = new ProviderPool({ host: 'y' }, 50);
  named._markCapHit(new Error('502 connection limit (20)'));
  assert.strictEqual(named.size, 18, 'a limit the provider names is still learned with headroom');
  pool.close();
  named.close();
});

function rescuePipeline({ priority, relax = true, rescueHit = true, rescueError = null }) {
  const usenetFirst = priority === 'usenet_first';
  const row = (name, pickKey, rank, sourceKind) => ({ name, pickKey, score: 100, sourceKind, attributes: { resolutionRank: rank }, reasons: [] });
  const walked = [];
  const p = Object.create(Pipeline.prototype);
  Object.assign(p, {
    sessions: new Map(), prepareFailUntil: new Map(), metrics: {}, mounts: new Map(),
    indexers: () => [{ type: 'newznab', name: 'n' }],
    forgetMismatchedPrepared() {}, _prepareJobKey: () => 'k', _preparedForPlay: () => null, _deferDied: (_a, l) => l,
    _orderForPipe: (l) => l, _orderForPicture: (l) => l, _findTitlePrepare: () => null,
    _currentSourcePriority: () => priority, _enabledDebridProviders: () => [{ type: 'torbox' }], _usenetIndexers: (l) => l,
    // The usenet-first rescue asks torrent sources instead; only the saved-torrent list answers here.
    _builtInTorrentConfig: () => ({ enabled: true, sources: [{ id: 'x', enabled: true }] }), verdicts: new Map(),
    torrentHttpFn: async () => { throw new Error('offline'); }, debridHttpFn: async () => { throw new Error('offline'); },
    debridMemory: { lookup: () => (rescueHit ? [{ name: 'M.2024.2160p.WEB-DL.H265-debrid', sourceKind: 'debrid', size: 9e9 }] : []) },
    _playableAfterSecondChance: async () => null, _mountMetaOpts: (_a, _b, c) => ({ ...c }), _rememberTitlePrepared() {},
    search: async (_q, policy, opts = {}) => {
      if (opts.includeAllSources) return { candidates: rescueHit ? [row('M.2160p.usenet', 'u4', 4, 'usenet')] : [], errors: [] };
      if (usenetFirst) return { candidates: policy.exactResolutionRank === 4 ? [row('M.2160p.usenet', 'u4', 4, 'usenet')] : [row('M.2160p.usenet', 'u4', 4, 'usenet'), row('M.1080p.usenet', 'u3', 3, 'usenet')], errors: [] };
      return { candidates: !relax || policy.exactResolutionRank === 4 ? [row('M.2160p.debrid', 'd4', 4, 'debrid')]
        : [row('M.2160p.usenet', 'u4', 4, 'usenet'), row('M.1080p.usenet', 'u3', 3, 'usenet')], errors: [] };
    },
    _advance: async (session) => {
      for (const c of session.candidates) {
        walked.push(c.name);
        if (c.name === 'M.2160p.usenet' && rescueError) throw rescueError;
        if (c.attributes.resolutionRank !== 4) return { session, candidate: c, vf: { id: 1 } };
      }
      throw new Error('all candidates failed');
    },
  });
  return { p, walked };
}

test('play: when the 4K rescue also dies, a healthy 1080p copy still plays', async () => {
  const policy = { exactResolutionRank: 4, preferResolutionRank: 4, maxResolutionRank: 4 };
  const { p, walked } = rescuePipeline({ priority: 'debrid_first' });
  const r = await p.play({ q: 'M' }, policy);
  assert.strictEqual(r.candidate.name, 'M.1080p.usenet');
  const other = rescuePipeline({ priority: 'usenet_first' });
  assert.strictEqual((await other.p.play({ q: 'M', year: 2024 }, policy)).candidate.name, 'M.1080p.usenet', 'usenet-first accounts too');
  assert.deepStrictEqual(other.walked, ['M.2160p.usenet', 'M.2024.2160p.WEB-DL.H265-debrid', 'M.1080p.usenet']);
  assert.strictEqual(r.relaxedResolution, 4, 'the app is told a lower resolution was used');
  assert.deepStrictEqual(walked, ['M.2160p.debrid', 'M.2160p.usenet', 'M.1080p.usenet'], 'the dead rescue file is not tried twice');
  assert.strictEqual(p.sessions.size <= 1, true, 'failed sessions are cleaned up');

  const stopped = Object.assign(new Error('stopped'), { code: 'ABORT_ERR' });
  const aborted = rescuePipeline({ priority: 'debrid_first', rescueError: stopped });
  await assert.rejects(aborted.p.play({ q: 'M' }, policy), (e) => e === stopped);
  assert.ok(!aborted.walked.includes('M.1080p.usenet'), 'a cancelled Play stops at once');

  const plain = rescuePipeline({ priority: 'debrid_first', relax: false });
  await assert.rejects(plain.p.play({ q: 'M' }, { maxResolutionRank: 4 }), /all candidates failed/, 'without a 4K lock the rescue error is final, as before');
});

async function mountMembers(members) {
  const articles = new Map();
  const files = writeRar4Store(members, { base: 'Movie.2024.1080p' }).map((v) => {
    const total = Math.ceil(v.data.length / PART);
    const segs = Array.from({ length: total }, (_, i) => {
      const id = `${v.name}.${i}@t`;
      articles.set(id, encodePart(v.data, { name: v.name, partNum: i + 1, totalParts: total, begin: i * PART, end: Math.min(v.data.length, (i + 1) * PART), totalSize: v.data.length }));
      return `<segment bytes="${PART}" number="${i + 1}">${id}</segment>`;
    }).join('');
    return `<file subject="&quot;${v.name}&quot; yEnc (1/${total})"><groups><group>a</group></groups><segments>${segs}</segments></file>`;
  });
  const pool = { body: async (id) => articles.get(id), stat: async () => true, stats: () => null };
  return mountNzb(pool, `<nzb>${files.join('')}</nzb>`, { releaseName: 'Movie.2024.1080p' });
}

test('archive: a small subtitle or proof archive beside the film never replaces it', async () => {
  const film = { name: 'Movie.2024.1080p.mkv', data: seededPayload(400 * 1024) };
  const rar = writeRar4Store([{ name: 'movie.idx', data: seededPayload(900) }, { name: 'movie.sub', data: seededPayload(30000) }], { base: 'subs' })[0].data;
  const zip = writeZipStore([{ name: 'eng.srt', data: seededPayload(5000) }]);
  const sevenZip = Buffer.concat([Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]), seededPayload(2000)]);
  for (const extra of [{ name: 'Subs.rar', data: rar }, { name: 'subs.zip', data: zip }, { name: 'proof.7z', data: sevenZip }]) {
    const vf = await mountMembers([film, extra]);
    assert.strictEqual(vf.streamable, true, extra.name);
    assert.strictEqual(vf.name, film.name, extra.name);
    assert.ok((await vf.readAt(100_000, 5000)).equals(film.data.subarray(100_000, 105_000)), extra.name);
  }
  const wrapped = writeRar4Store([film], { base: 'inner' })[0].data;
  const vf = await mountMembers([{ name: 'inner.rar', data: wrapped }, { name: 'sample.mkv', data: seededPayload(20 * 1024) }]);
  assert.strictEqual(vf.name, film.name, 'a wrapped film with a sample clip outside is still unwrapped');
});

test('debrid: a failed Play deletes only what it added, never a torrent the account already had', async () => {
  const HASH = 'b'.repeat(40);
  const old = new Date(Date.now() - 3 * 86400000);
  const run = async (type, added) => {
    clearDebridCloudCache();
    const deleted = [];
    const ok = (json) => ({ status: 200, json });
    const httpFn = async (url, opts = {}) => {
      if (/controltorrent|magnet\/delete|\/remove$/.test(url)) { deleted.push(url); return ok({ success: true, status: 'success' }); }
      if (/createtorrent/.test(url)) return ok({ success: true, data: { torrent_id: 77 } });
      if (/mylist/.test(url)) return ok({ success: true, data: { id: 77, created_at: added && added.toISOString().replace('Z', ''), download_state: 'downloading', files: [] } });
      if (/magnet\/upload/.test(url)) return ok({ status: 'success', data: { magnets: [{ id: 5, ready: true }] } });
      if (/magnet\/status/.test(url)) return ok({ status: 'success', data: { magnets: { id: 5, statusCode: 4, uploadDate: added && Math.floor(added / 1000) } } });
      if (/magnet\/files/.test(url)) return ok({ status: 'success', data: { magnets: [{ files: [{ n: 'S.S01E01.mkv', s: 1e9, l: 'l1' }, { n: 'S.S01E02.mkv', s: 1e9, l: 'l2' }] }] } });
      if (/seedbox\/add/.test(url)) return ok({ success: true, value: { id: 'z1', created: added && Math.floor(added / 1000), downloadPercent: 10, files: [] } });
      if (/seedbox\/list/.test(url)) return ok({ success: true, value: [{ id: 'z1', created: added && Math.floor(added / 1000), downloadPercent: 10, files: [] }] });
      return ok({ success: true, method: opts.method });
    };
    await assert.rejects(resolveDebridCandidate([{ type, apiKey: 'k', enabled: true }], { infoHash: HASH, name: 'S S01', sourceKind: 'debrid' },
      { waitMs: 60, wantedEpisode: { s: 1, e: 9 } }, { httpFn }));
    return deleted.length;
  };
  for (const type of ['torbox', 'alldebrid', 'debridlink']) {
    assert.strictEqual(await run(type, old), 0, `${type}: a three-day-old torrent is kept`);
    assert.strictEqual(await run(type, new Date()), 1, `${type}: a torrent this Play added is removed`);
    assert.strictEqual(await run(type, null), 1, `${type}: with no date it cleans up as before`);
  }

  // Play cancelled while TorBox's first status is on its way.
  for (const [age, expected] of [[3 * 86400000, 0], [0, 1]]) {
    clearDebridCloudCache();
    const stop = new AbortController();
    let deletes = 0;
    const httpFn = async (url, opts = {}) => {
      if (/controltorrent/.test(url)) { deletes++; return { status: 200, json: { success: true } }; }
      if (/createtorrent/.test(url)) return { status: 200, json: { success: true, data: { torrent_id: 99 } } };
      if (/mylist\?id=/.test(url)) {
        if (opts.signal) { stop.abort(); throw Object.assign(new Error('aborted'), { code: 'ABORT_ERR' }); }
        return { status: 200, json: { success: true, data: { id: 99, created_at: new Date(Date.now() - age).toISOString(), files: [] } } };
      }
      return { status: 200, json: { success: true, data: [] } };
    };
    await assert.rejects(resolveDebridCandidate([{ type: 'torbox', apiKey: 'k', enabled: true }], { infoHash: HASH, name: 'S S01', sourceKind: 'debrid' },
      { waitMs: 60, wantedEpisode: { s: 1, e: 9 } }, { httpFn, signal: stop.signal }));
    assert.strictEqual(deletes, expected, `cancelled Play, torrent ${age ? 'already owned' : 'just added'}`);
  }
});

test('debrid: an episode titled like an extra still plays, a real sample does not', () => {
  const files = (list) => list.map(([name, size], i) => ({ id: i + 1, name, size }));
  const pack = files([['S/Show.S01E05.The.Interview.mkv', 9e8], ['S/Show.S01E06.mkv', 1e9], ['S/Show.S01E07.mkv', 1.1e9]]);
  assert.strictEqual(pickDebridFile(pack, { s: 1, e: 5 }).name, 'S/Show.S01E05.The.Interview.mkv');
  const sample = files([['S/Show.S01E05.sample.mkv', 4e7], ['S/Show.S01E06.mkv', 1e9], ['S/Show.S01E07.mkv', 1e9]]);
  assert.strictEqual(pickDebridFile(sample, { s: 1, e: 5 }), null);
});

test('nzb: a damaged file with thousands of unclosed tags is read in one pass', () => {
  const parse = (xml) => { try { return parseNzb(xml); } catch (e) { return e; } };
  for (const junk of ['<file a>', '<file ', '<file><segment a>', '<file><group>']) {
    const t0 = process.hrtime.bigint();
    parse('<nzb>' + junk.repeat(120_000));
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    assert.ok(ms < 1500, `${junk} took ${Math.round(ms)} ms`);
  }
  const head = '<nzb><file subject="a"><segments></segments></file>';
  const t0 = process.hrtime.bigint();
  for (const junk of ['<head>', '<head x', '<head><meta type="password">']) nzbPassword(head + junk.repeat(120_000));
  assert.ok(Number(process.hrtime.bigint() - t0) / 1e6 < 1500, 'the password lookup reads it in one pass too');
  assert.strictEqual(nzbPassword('<nzb><head><meta type="title">T</meta><META type="password"> a&amp;b </META></head></nzb>'), 'a&b');
  assert.strictEqual(nzbPassword('<nzb><head><meta type="title">T</meta></head></nzb>'), null);
  assert.strictEqual(nzbPassword('<nzb><head><meta type="category"/><meta type="password">secret</meta></head></nzb>'), 'secret');
  assert.strictEqual(nzbPassword('<nzb><head note="a/>b"><meta-info>x</meta-info><meta type="password">secret</meta></head></nzb>'), 'secret');
  assert.strictEqual(parse('<nzb><file subject="a/>b.mkv"><groups><group>g</group></groups><segments><segment bytes="2" number="1">k@x</segment></segments></file></nzb>').files[0].segments.length, 1);
  assert.deepStrictEqual(parse('<nzb><file subject="empty"/><file subject="b"><groups><group/><group>g</group></groups><segments><segment number="1" bytes="3">x@y</segment></segments></file></nzb>')
    .files.map((f) => [f.subject, f.groups, f.segments.length]), [['b', ['g'], 1]], 'an empty tag never swallows the next one');
  const nzb = parse('<nzb><FILE subject="&quot;a.mkv&quot;" poster="p"><groups><group>g.one</group></groups><segments>'
    + '<segment number="2" bytes="5">b@x</segment><segment bytes="4" number="1">&lt;a@x&gt;</segment></segments></FILE><file subject="cut">');
  assert.strictEqual(nzb.files.length, 1);
  assert.deepStrictEqual(nzb.files[0].groups, ['g.one']);
  assert.deepStrictEqual(nzb.files[0].segments.map((s) => [s.msgId, s.bytes]), [['a@x', 4], ['b@x', 5]]);
});

test('byte check: a post that counts from 0 is compared at the right place', async () => {
  const data = seededPayload(6 * PART + 500);
  for (const shift of [0, 1]) {
    const articles = new Map();
    const total = Math.ceil(data.length / PART);
    const segs = Array.from({ length: total }, (_, i) => {
      const part = encodePart(data, { name: 'm.mkv', partNum: i + 1, totalParts: total, begin: i * PART, end: Math.min(data.length, (i + 1) * PART), totalSize: data.length });
      articles.set(`${i}@t`, Buffer.from(Buffer.from(part).toString('latin1')
        .replace(/=ypart begin=(\d+) end=(\d+)/, (_m, a, b) => `=ypart begin=${a - shift} end=${b - shift}`), 'latin1'));
      return `<segment bytes="${PART}" number="${i + 1}">${i}@t</segment>`;
    }).join('');
    const vf = await mountNzb({ body: async (id) => articles.get(id), stat: async () => true, stats: () => null },
      `<nzb><file subject="&quot;m.mkv&quot; yEnc (1/${total})"><groups><group>a</group></groups><segments>${segs}</segments></file></nzb>`, {});
    for (const [from, to] of [[100, PART + 100], [2 * PART + 100, 4 * PART + 100]]) {
      const played = await vf.readAt(from, to - from);
      const fresh = await vf.freshBytes(from, to);
      assert.ok(played.equals(data.subarray(from, to)));
      assert.ok(fresh.buf.equals(played), `begin shifted by ${shift}`);
      assert.ok(fresh.pieces.every((p) => !p.offGrid));
    }
    // A mount restored from disk may not know yet whether the post counts from 0.
    vf._partOrigin = 0; vf._partOriginOpen = true;
    assert.ok((await vf.freshBytes(2 * PART, 3 * PART)).pieces.every((p) => !p.offGrid), 'undecided origin');
  }
});

test('jellyfin: a season folder offers this episode\'s subtitles, not its neighbours\'', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
  const from = src.indexOf('const SIDECAR_VIDEO =');
  const to = src.indexOf('function jellyfinLocalSubtitles(', from);
  assert.ok(from > 0 && to > from);
  const list = new Function('fs', 'path', 'SUB_FILE', `${src.slice(from, to)}; return jellyfinSidecarSubtitles;`)(fs, path, new Set(['.srt', '.vtt', '.ass', '.ssa']));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-sidecar-'));
  const names = (base) => list(dir, base).map((s) => s.title);
  try {
    for (const f of ['Show - S01E01.mkv', 'Show - S01E10.mkv', 'Show - S01E01.en.srt', 'Show - S01E10.en.srt', 'show.s01e01.fa.srt', 'show.s01e02.fa.srt', 'English.srt']) fs.writeFileSync(path.join(dir, f), 'x');
    assert.deepStrictEqual(names('Show - S01E01'), ['Show - S01E01.en.srt', 'English.srt', 'show.s01e01.fa.srt']);
    assert.deepStrictEqual(names('Show - S01E10'), ['Show - S01E10.en.srt', 'English.srt']);
    fs.writeFileSync(path.join(dir, 'show_s01e02.ar.srt'), 'x');
    fs.writeFileSync(path.join(dir, 'show_s01e01.ar.srt'), 'x');
    assert.deepStrictEqual(names('Show - S01E01').filter((n) => /\.ar\./.test(n)), ['show_s01e01.ar.srt'], 'underscores separate names too');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('web: Live TV logos are escaped once, so an address with & still loads', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'web', 'index.html'), 'utf8');
  assert.ok(!/esc\(safeUrl\(/.test(html), 'safeUrl already escapes');
});

test('jellyfin: an account age limit hides titles from shelves, search, details and Resume, not only playback', async (t) => {
  const certs = { 1: 'G', 2: 'R', 3: 'PG', 4: 'NC-17', 5: 'PG' };
  const asked = [];
  const movie = (id) => ({ id, title: `Movie ${id}`, release_date: '2001-01-01', poster_path: `/${id}.jpg`, genre_ids: [16, 10751] });
  const mock = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const id = Number(/^\/3\/movie\/(\d+)/.exec(url.pathname)?.[1]);
    asked.push(req.url);
    res.setHeader('content-type', 'application/json');
    if (Number(url.searchParams.get('page')) > 1) return res.end(JSON.stringify({ page: 2, total_pages: 1, total_results: 5, results: [] }));
    if (/recommendations$/.test(url.pathname) || /\/(discover|search)\/movie$/.test(url.pathname)) {
      return res.end(JSON.stringify({ page: 1, total_pages: 1, total_results: 5, results: [1, 2, 3, 4, 5].map(movie) }));
    }
    if (id) return res.end(JSON.stringify({ ...movie(id), release_dates: { results: [{ iso_3166_1: 'US', release_dates: [{ certification: certs[id], type: 3, release_date: '2001-01-01' }] }] } }));
    return res.end(JSON.stringify({ page: 1, total_pages: 1, total_results: 0, results: [] }));
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  t.after(() => mock.close());
  const app = await bootServer({ TMDB_BASE: `http://127.0.0.1:${mock.address().port}/3` });
  t.after(() => app.shutdown());
  const token = await setupAdmin(app.port);
  await httpJson(app.port, 'POST', '/api/settings', { tmdbKey: 'offline-fixture' }, token);
  app.settings.update((s) => ({ ...s, jellyfinApps: true }));
  const uid = app.store.read('users').list[0].id;
  const headers = { 'x-emby-authorization': `MediaBrowser Client="T", Device="D", DeviceId="d", Version="1", Token="${token}"` };
  const get = async (route) => {
    const r = await fetch(`http://127.0.0.1:${app.port}${route}`, { headers });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  const names = (r) => (r.json.Items || r.json.SearchHints || r.json).map((x) => x.Name);
  await httpJson(app.port, 'POST', '/api/watch', { key: 'tmdb:movie:2', position: 400, duration: 2000, meta: { title: 'Movie 2', type: 'movie', tmdbId: 2 } }, token);
  const shelf = `/Users/${uid}/Items?IncludeItemTypes=Movie&Limit=20`;
  assert.strictEqual(names(await get(shelf)).length, 5, 'no limit: the whole shelf');
  assert.strictEqual((await get(`/Users/${uid}/Items/m2`)).status, 200);
  assert.deepStrictEqual(names(await get(`/Users/${uid}/Items/Resume`)), ['Movie 2']);

  const setProfiles = (profiles) => app.store.update('users', {}, (u) => { u.list[0].profiles = profiles; return u; });
  setProfiles([{ id: 'kids', name: 'Kids', level: 1 }]);
  assert.deepStrictEqual(names(await get(shelf)), ['Movie 1', 'Movie 3', 'Movie 5']);
  assert.ok(asked.some((u) => /discover\/movie.*certification\.lte=PG(&|$)/.test(u)), 'TMDB is asked for the right shelf first');
  const page = await get(`/Users/${uid}/Items?IncludeItemTypes=Movie&Limit=2&StartIndex=2`);
  assert.deepStrictEqual(names(page), ['Movie 5'], 'pages continue where the last one ended');
  assert.strictEqual(page.json.TotalRecordCount, 3);
  assert.deepStrictEqual(names(await get(`/Search/Hints?searchTerm=Movie&IncludeItemTypes=Movie`)), ['Movie 1', 'Movie 3', 'Movie 5']);
  assert.deepStrictEqual(names(await get('/Items/m1/Similar')), ['Movie 1', 'Movie 3', 'Movie 5']);
  assert.deepStrictEqual(names(await get(`/Users/${uid}/Items/Resume`)), []);
  assert.strictEqual((await get(`/Users/${uid}/Items/m2`)).status, 404);
  assert.strictEqual((await get('/Items/m2/Similar')).status, 404);
  assert.strictEqual((await get(`/Items/m2/PlaybackInfo?UserId=${uid}`)).status, 403);
  assert.strictEqual((await get(`/Users/${uid}/Items/m3`)).status, 200);

  // A page of hidden favourites must not look like the end of the list.
  for (const id of [1, 2, 4]) {
    const r = await fetch(`http://127.0.0.1:${app.port}/Users/${uid}/FavoriteItems/m${id}`, { method: 'POST', headers });
    assert.ok(r.status === 200 || id !== 1, `favourite ${id}: ${r.status}`);
  }
  setProfiles([]);
  for (const id of [2, 4]) await fetch(`http://127.0.0.1:${app.port}/Users/${uid}/FavoriteItems/m${id}`, { method: 'POST', headers });
  for (const route of [`/Users/${uid}/Items?Filters=IsFavorite&IncludeItemTypes=Movie&Limit=2`, `/Users/${uid}/Items?Filters=IsFavorite&IncludeItemTypes=Movie,Series&Limit=2`, `/Users/${uid}/Items?ParentId=viewmovies&Filters=IsFavorite&Limit=2`]) {
    setProfiles([]);
    assert.strictEqual((await get(route)).json.TotalRecordCount, 3, route);
    setProfiles([{ id: 'kids', name: 'Kids', level: 1 }]);
    const liked = await get(route);
    assert.deepStrictEqual([names(liked), liked.json.TotalRecordCount], [['Movie 1'], 1], route);
  }

  // Jellyfin cannot tell who is watching when every profile has a PIN: shelves show what the
  // least limited profile may see, never more.
  setProfiles([{ id: 'me', name: 'Me', level: 4, pinHash: 'deadbeef' }]);
  assert.strictEqual(names(await get(shelf)).length, 5);
  setProfiles([{ id: 'kids', name: 'Kids', level: 1, pinHash: 'deadbeef' }]);
  assert.deepStrictEqual(names(await get(shelf)), ['Movie 1', 'Movie 3', 'Movie 5']);
  assert.strictEqual((await get(`/Users/${uid}/Items/m2`)).status, 404);
});

test('jellyfin: one page of an age-limited catalogue costs a bounded number of TMDB lookups', async (t) => {
  let lookups = 0;
  const mock = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const id = Number(/^\/3\/movie\/(\d+)/.exec(url.pathname)?.[1]);
    const page = Number(url.searchParams.get('page')) || 1;
    res.setHeader('content-type', 'application/json');
    if (id) {
      lookups++;
      return res.end(JSON.stringify({ id, title: `Movie ${id}`, release_dates: { results: [{ iso_3166_1: 'US', release_dates: [{ certification: 'R', type: 3 }] }] } }));
    }
    return res.end(JSON.stringify({ page, total_pages: 500, total_results: 10000, results: Array.from({ length: 20 }, (_, i) => ({ id: page * 100 + i, title: 'M', release_date: '2001-01-01', poster_path: '/a.jpg' })) }));
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  t.after(() => mock.close());
  const app = await bootServer({ TMDB_BASE: `http://127.0.0.1:${mock.address().port}/3` });
  t.after(() => app.shutdown());
  const token = await setupAdmin(app.port);
  await httpJson(app.port, 'POST', '/api/settings', { tmdbKey: 'offline-fixture' }, token);
  app.settings.update((s) => ({ ...s, jellyfinApps: true }));
  const uid = app.store.read('users').list[0].id;
  app.store.update('users', {}, (u) => { u.list[0].profiles = [{ id: 'kids', name: 'Kids', level: 1 }]; return u; });
  const headers = { 'x-emby-authorization': `MediaBrowser Client="T", Device="D", DeviceId="d", Version="1", Token="${token}"` };
  const get = async (query) => (await fetch(`http://127.0.0.1:${app.port}/Users/${uid}/Items?IncludeItemTypes=Movie&${query}`, { headers })).json();
  const count = await get('Limit=0');
  assert.strictEqual(lookups, 0, 'a count alone looks nothing up');
  assert.ok(count.TotalRecordCount > 0);
  const deep = await get('Limit=20&StartIndex=5000');
  assert.ok(lookups <= 800, `${lookups} lookups`);
  assert.deepStrictEqual([deep.Items.length, deep.TotalRecordCount], [0, 0], 'the list ends instead of promising more');
});
