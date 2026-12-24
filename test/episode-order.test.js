'use strict';
// TMDB vs release episode numbering (brief 127). A made-up show shaped like the real case: TMDB merges
// a two-part hour-long into one episode, the releases number its parts separately, so from there every
// release number is one ahead of TMDB's. Every title, group and file name here is made up.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const http = require('node:http');
const episodeOrder = require('../server/episode-order');
const { Pipeline, parseWantedTitle, releaseMatches } = require('../server/pipeline');

// TMDB season 3: E04 "Harbor Lights" is the merged hour-long (44 min).
const TMDB_S3 = [
  ['Cold Open', 22], ['The Audit', 22], ['Night Shift', 22], ['Harbor Lights', 44], ['Ledger', 22],
  ['The Raise', 22], ['Fire Drill', 22], ['Snow Day', 22], ['Inventory', 22], ['Finale Party', 22],
].map(([name, runtime], i) => ({ episode_number: i + 1, name, runtime }));
const SEASON = TMDB_S3.map((x) => ({ n: x.episode_number, name: x.name }));
// The "Original air date" group: Harbor Lights left out, so slots 4 and 5 are its two parts.
const AIR_GROUP = {
  id: 'grp-air', type: 1,
  groups: [{
    name: 'Season 3', order: 3,
    episodes: TMDB_S3.filter((x) => x.episode_number !== 4).map((x) => ({
      season_number: 3, episode_number: x.episode_number, order: x.episode_number < 4 ? x.episode_number - 1 : x.episode_number,
    })),
  }],
};
// Release numbering: E04 + E05 are Harbor Lights Part 1 and 2; Ledger is E06 … Finale Party is E11.
const RELEASE_TITLE = { 1: 'Cold.Open', 2: 'The.Audit', 3: 'Night.Shift', 4: 'Harbor.Lights.Part.1', 5: 'Harbor.Lights.Part.2', 6: 'Ledger', 7: 'The.Raise', 8: 'Fire.Drill', 9: 'Snow.Day', 10: 'Inventory', 11: 'Finale.Party' };
const pad = (n) => String(n).padStart(2, '0');
function releasesFor(ep, titles = RELEASE_TITLE, season = 3) {
  const s = pad(season);
  const out = [
    { name: `Paper.Street.S${s}E${pad(ep)}.${titles[ep]}.720p.WEB-DL.DD5.1.H.264-GRP`, url: `http://x/${s}t${ep}`, size: 7e8 },
    { name: `Paper.Street.S${s}E${pad(ep)}.1080p.BluRay.x264-BLU`, url: `http://x/${s}b${ep}`, size: 1.4e9 },
    { name: `Paper.Street.S${s}E${pad(ep)}.${titles[ep]}.1080p.AMZN.WEB-DL.DDP5.1.H.264-NTb`, url: `http://x/${s}n${ep}`, size: 1.1e9 },
  ];
  if (season === 3 && (ep === 4 || ep === 5)) out.push({ name: 'Paper.Street.S03E04E05.1080p.BluRay.x264-BLU', url: 'http://x/b45', size: 2.8e9 });
  return out;
}
function rssFor(items) {
  return `<?xml version="1.0"?><rss xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel>
${items.map((i) => `<item><title>${i.name}</title><link>${i.url}</link><enclosure url="${i.url}" length="${i.size}" type="application/x-nzb"/><newznab:attr name="size" value="${i.size}"/></item>`).join('\n')}
</channel></rss>`;
}
async function withIndexer(fn, titles = RELEASE_TITLE, season = 3) {
  const asked = [];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    let ep = Number(u.searchParams.get('ep'));
    const m = new RegExp(`S${pad(season)}E(\\d{2})`, 'i').exec(u.searchParams.get('q') || '');
    if (!ep && m) ep = Number(m[1]);
    if (ep) asked.push(ep);
    res.writeHead(200, { 'content-type': 'application/rss+xml' });
    res.end(rssFor(ep && titles[ep] ? releasesFor(ep, titles, season) : []));
  });
  const port = await new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
  const pipeline = new Pipeline({
    pool: () => null, verdicts: { get: () => null, set: () => {} }, mounts: new Map(),
    indexers: () => [{ name: 'mock', url: `http://127.0.0.1:${port}`, apikey: 'k' }],
  });
  try { return await fn(pipeline, asked); } finally { server.close(); }
}
// What index.js hands the pipeline for TMDB S03E{e}: the TMDB title list and, when the group gives
// a difference, the release number(s).
function policyFor(e, list = SEASON, s = 3) {
  return {
    maxResolutionRank: 4, mediaType: 'tv',
    tmdbEpisode: { s, e }, seasonEpisodes: list,
    episodeTitle: list[e - 1].name, otherEpisodeTitles: list.filter((x) => x.n !== e).map((x) => x.name),
  };
}
const top = (r) => (r.candidates.find((c) => c.score > -5000) || {}).name || '';

test('order: the air-order episode group gives the release numbers, with merged two-parters filling the gaps', () => {
  assert.equal(episodeOrder.pickAirOrderGroup({ results: [
    { id: 'dvd', type: 3, episode_count: 40 }, { id: 'grp-air', type: 1, episode_count: 30 }, { id: 'digital', type: 4, episode_count: 50 },
  ] }), 'grp-air', 'type 1 ("Original air date") is the release order');
  assert.equal(episodeOrder.pickAirOrderGroup({ results: [{ id: 'dvd', type: 3, episode_count: 40 }] }), null);
  const map = episodeOrder.releaseNumbering(TMDB_S3, AIR_GROUP, 3);
  assert.deepEqual([...map].map(([e, r]) => `${e}:${r.join('+')}`),
    ['1:1', '2:2', '3:3', '4:4+5', '5:6', '6:7', '7:8', '8:9', '9:10', '10:11']);
  // Same numbering as TMDB: nothing to translate, the normal path stays.
  const same = { groups: [{ episodes: TMDB_S3.map((x) => ({ season_number: 3, episode_number: x.episode_number, order: x.episode_number - 1 })) }] };
  assert.equal(episodeOrder.releaseNumbering(TMDB_S3, same, 3), null);
  // A different order (DVD-style, numbers not rising) is not a release order.
  const shuffled = { groups: [{ episodes: [{ season_number: 3, episode_number: 1, order: 5 }, { season_number: 3, episode_number: 2, order: 1 }] }] };
  assert.equal(episodeOrder.releaseNumbering(TMDB_S3, shuffled, 3), null);
  // A merged episode at the end of the season takes two slots by its runtime.
  const tail = TMDB_S3.slice(0, 3).concat([{ episode_number: 4, name: 'Harbor Lights', runtime: 44 }]);
  const tailGroup = { groups: [{ episodes: [1, 2, 3].map((e) => ({ season_number: 3, episode_number: e, order: e - 1 })) }] };
  assert.deepEqual(episodeOrder.releaseNumbering(tail, tailGroup, 3).get(4), [4, 5]);
});

test('order: a group whose numbers jump for another reason is not trusted at all', () => {
  // A flat whole-show numbering: season 3 starts at slot 41.
  const flat = { groups: [{ episodes: AIR_GROUP.groups[0].episodes.map((x) => ({ ...x, order: x.order + 40 })) }] };
  assert.equal(episodeOrder.releaseNumbering(TMDB_S3, flat, 3), null);
  // A special sits between two episodes: its slot would shift every later number by one.
  const withSpecial = { groups: [{ episodes: AIR_GROUP.groups[0].episodes.map((x) => ({ ...x, order: x.order >= 6 ? x.order + 1 : x.order }))
    .concat([{ season_number: 0, episode_number: 9, order: 6 }]) }] };
  assert.equal(episodeOrder.releaseNumbering(TMDB_S3, withSpecial, 3), null);
  // A jump with no left-out TMDB episode to fill it (an extra slot after E06).
  const unexplained = { groups: [{ episodes: AIR_GROUP.groups[0].episodes.map((x) => ({ ...x, order: x.episode_number >= 7 ? x.order + 1 : x.order })) }] };
  assert.equal(episodeOrder.releaseNumbering(TMDB_S3, unexplained, 3), null);
});

test('order: a release title is read right after the episode number, part markers dropped', () => {
  assert.deepEqual(episodeOrder.positionalTitle('Paper.Street.S03E09.Snow.Day.720p.WEB-DL'), ['snow', 'day']);
  assert.deepEqual(episodeOrder.positionalTitle('Paper.Street.S03E04.Harbor.Lights.Part.1.720p'), ['harbor', 'lights']);
  assert.deepEqual(episodeOrder.positionalTitle('Paper.Street.S03E09.1080p.BluRay.x264-BLU'), []);
  assert.deepEqual(episodeOrder.positionalTitle('Paper.Street.S03E06.Ledger.EXTENDED.1080p.WEB-DL'), ['ledger']);
  assert.equal(episodeOrder.namedEpisode('Paper.Street.S03E09.Snow.Day.720p', SEASON), 8);
  assert.equal(episodeOrder.namedEpisode('Paper.Street.S03E05.Harbor.Lights.Part.2.720p', SEASON), 4);
  assert.equal(episodeOrder.titleNames(['money', 'in', 'bank'], 'Money'), false, 'a longer title is a different title');
});

test('title check: a release that names another episode is skipped, even with a short one-word title', () => {
  const wanted = parseWantedTitle('Paper Street S03E06');
  wanted.episodeTitle = 'The Raise';
  wanted.otherEpisodeTitles = SEASON.filter((x) => x.n !== 6).map((x) => x.name);
  assert.equal(releaseMatches('Paper.Street.S03E06.Ledger.720p.WEB-DL.DD5.1.H.264-GRP', wanted), false,
    '"Ledger" right after the number names TMDB E05, not The Raise');
  assert.equal(releaseMatches('Paper.Street.S03E06.The.Raise.720p.WEB-DL', wanted), true);
  assert.equal(releaseMatches('Paper.Street.S03E06.1080p.BluRay.x264-BLU', wanted), true, 'no title: the number check alone, as before');
});

test('search: with the group translation, TMDB S03E08 plays release S03E09 "Snow Day"', async () => {
  const map = episodeOrder.releaseNumbering(TMDB_S3, AIR_GROUP, 3);
  await withIndexer(async (pipeline, asked) => {
    const r = await pipeline.search({ q: 'Paper Street', season: 3, ep: map.get(8)[0] }, policyFor(8));
    assert.match(top(r), /S03E09/);
    assert.ok(r.candidates.every((c) => c.score <= -5000 || /S03E09/.test(c.name)), 'nothing from release E08 (Fire Drill)');
    assert.ok(asked.every((e) => e === 9), 'one release number searched, no retry');
  });
});

test('search: a TMDB two-parter prefers the release that holds both parts', async () => {
  const map = episodeOrder.releaseNumbering(TMDB_S3, AIR_GROUP, 3);
  const [e, eTo] = [map.get(4)[0], map.get(4)[1]];
  await withIndexer(async (pipeline) => {
    const r = await pipeline.search({ q: 'Paper Street', season: 3, ep: e, epTo: eTo }, policyFor(4));
    assert.equal(top(r), 'Paper.Street.S03E04E05.1080p.BluRay.x264-BLU');
    const part1 = r.candidates.find((c) => /S03E04\.Harbor\.Lights\.Part\.1/.test(c.name));
    assert.ok(part1 && part1.score > -5000, 'Part 1 alone stays a fallback');
  });
});

test('search: without a group, the release titles move the search to the right number', async () => {
  // TMDB S03E08 "Snow Day" searched as E08: release E08 is "Fire Drill" (TMDB E07). One retry at E09.
  await withIndexer(async (pipeline, asked) => {
    const r = await pipeline.search({ q: 'Paper Street', season: 3, ep: 8 }, policyFor(8));
    assert.match(top(r), /S03E09/, `played ${top(r)}`);
    assert.ok(r.candidates.every((c) => !/S03E08/.test(c.name)), 'the untitled S03E08 copies are Fire Drill too');
    assert.deepEqual(r.episodeNumbering, { from: 8, to: 9, evidence: 7 });
    assert.ok(r.candidates.every((c) => c.releaseEpisode && c.releaseEpisode.e === 9), 'a pack would mount release E09');
    assert.ok(asked.includes(9));
  });
});

test('search: two merged two-parters before the episode: the names are followed for several hops', async () => {
  // TMDB season 4: E01 "Kickoff" and E02 "Two Lunches" are merged hour-longs; releases split both.
  const s4 = ['Kickoff', 'Two Lunches', 'Payday', 'Quiet Week', 'Last Call'].map((name, i) => ({ n: i + 1, name }));
  const titles = { 1: 'Kickoff.Part.1', 2: 'Kickoff.Part.2', 3: 'Two.Lunches.Part.1', 4: 'Two.Lunches.Part.2', 5: 'Payday', 6: 'Quiet.Week', 7: 'Last.Call' };
  await withIndexer(async (pipeline, asked) => {
    // TMDB E04 "Quiet Week" searched as E04: E04 names TMDB E02, E06 names TMDB E04.
    const r = await pipeline.search({ q: 'Paper Street', season: 4, ep: 4 }, policyFor(4, s4, 4));
    assert.match(top(r), /S04E06/, `played ${top(r)}`);
    assert.equal(r.episodeNumbering.to, 6);
    // TMDB E03 "Payday" searched as E03: E03 names E02, E04 names E02 again, E05 is Payday.
    const p = await pipeline.search({ q: 'Paper Street', season: 4, ep: 3 }, policyFor(3, s4, 4));
    assert.match(top(p), /S04E05/, `played ${top(p)}`);
    assert.deepEqual(p.episodeNumbering, { from: 3, to: 5, evidence: 2 });
  }, titles, 4);
});

test('search: when no number confirms the episode, Play does not start a copy of the wrong one', async () => {
  // TMDB E05 "Last Call" has no release at all; release E05 names TMDB E03 (twice: titled and named).
  const s4 = ['Kickoff', 'Two Lunches', 'Payday', 'Quiet Week', 'Last Call'].map((name, i) => ({ n: i + 1, name }));
  const titles = { 1: 'Kickoff.Part.1', 2: 'Kickoff.Part.2', 3: 'Two.Lunches.Part.1', 4: 'Two.Lunches.Part.2', 5: 'Payday', 6: 'Quiet.Week' };
  await withIndexer(async (pipeline) => {
    const r = await pipeline.search({ q: 'Paper Street', season: 4, ep: 5 }, policyFor(5, s4, 4));
    assert.equal(top(r), '', 'nothing auto-plays');
    const listed = r.candidates.filter((c) => /S04E05/.test(c.name));
    assert.ok(listed.length >= 1, 'the copies stay listed for Sources');
    assert.ok(listed.every((c) => c.reasons.includes('episode-number names TMDB E3')));
  }, titles, 4);
});

// The episode card sends its own query with the TMDB number in it ("Paper Street S03E08"), next to
// season/ep. The release number in ep (or a title-evidence hop) must win over that token, or the
// indexer and the verifier keep asking for the TMDB number (3.5.4 second check, The Office S06E15).
test('search: a card query with the TMDB SxxEyy token still searches the release number (group path)', async () => {
  const map = episodeOrder.releaseNumbering(TMDB_S3, AIR_GROUP, 3);
  await withIndexer(async (pipeline, asked) => {
    const r = await pipeline.search({ q: 'Paper Street S03E08', season: 3, ep: map.get(8)[0] }, policyFor(8));
    assert.match(top(r), /S03E09/, `played ${top(r)}`);
    assert.ok(r.candidates.every((c) => c.score <= -5000 || /S03E09/.test(c.name)), 'nothing from release E08 (Fire Drill)');
    assert.ok(asked.length && asked.every((e) => e === 9), `searched ${asked.join(',')}`);
  });
});
test('search: structured season and episode override stale or spaced card numbers', async () => {
  for (const q of ['Paper Street S02E01', 'Paper Street S03 E09', 'Paper Street 03x09']) {
    await withIndexer(async (pipeline, asked) => {
      const r = await pipeline.search({ q, season: 3, ep: 9 }, policyFor(8));
      assert.match(top(r), /S03E09/, q);
      assert.ok(asked.length && asked.every((e) => e === 9), q);
    });
  }
});

test('search: resolve shifted numbering before spending an NZB grab on the wrong episode', async () => {
  await withIndexer(async (pipeline) => {
    const grabs = [];
    pipeline._startNzbFetch = async (candidate) => { grabs.push(candidate.name); };
    for (let i = 0; i < 2; i++) {
      const r = await pipeline.search({ q: 'Paper Street S03E08', season: 3, ep: 8 }, policyFor(8));
      assert.match(top(r), /S03E09/);
    }
    assert.equal(grabs.length, 1, 'one warm fetch across cold search and repeat');
    assert.match(grabs[0], /S03E09/, 'E08 was a different episode');
  });
});

test('search: a card query with the TMDB token follows the release titles (evidence path)', async () => {
  await withIndexer(async (pipeline, asked) => {
    const r = await pipeline.search({ q: 'Paper Street S03E08', season: 3, ep: 8 }, policyFor(8));
    assert.match(top(r), /S03E09/, `played ${top(r)}`);
    assert.deepEqual(r.episodeNumbering, { from: 8, to: 9, evidence: 7 });
    assert.ok(asked.includes(9), `searched ${asked.join(',')}`);
  });
});
test('search: a card query for a TMDB two-parter prefers the file that holds both parts', async () => {
  const map = episodeOrder.releaseNumbering(TMDB_S3, AIR_GROUP, 3);
  const [e, eTo] = [map.get(5)[0], undefined];
  await withIndexer(async (pipeline) => {
    // TMDB E05 "Ledger" is release E06; the card still says S03E05.
    const r = await pipeline.search({ q: 'Paper Street S03E05', season: 3, ep: e, epTo: eTo }, policyFor(5));
    assert.match(top(r), /S03E06/, `played ${top(r)}`);
    const both = await pipeline.search({ q: 'Paper Street S03E04', season: 3, ep: map.get(4)[0], epTo: map.get(4)[1] }, policyFor(4));
    assert.equal(top(both), 'Paper.Street.S03E04E05.1080p.BluRay.x264-BLU');
  });
});
test('search: a card query for a normal show is unchanged', async () => {
  await withIndexer(async (pipeline, asked) => {
    const r = await pipeline.search({ q: 'Paper Street S03E02', season: 3, ep: 2 }, policyFor(2));
    assert.match(top(r), /S03E02/);
    assert.ok(!r.episodeNumbering);
    assert.ok(asked.every((x) => x === 2));
  });
});

test('search: a normal show (names agree with TMDB) takes one search, no retry', async () => {
  await withIndexer(async (pipeline, asked) => {
    const r = await pipeline.search({ q: 'Paper Street', season: 3, ep: 2 }, policyFor(2));
    assert.match(top(r), /S03E02/);
    assert.ok(!r.episodeNumbering);
    assert.ok(asked.every((e) => e === 2));
  });
});

test('part: a file holding this episode and the one before starts at this part', () => {
  assert.deepEqual(episodeOrder.episodePartOf('Show.S05E14E15.1080p.BluRay', 5, 15), { index: 2, of: 2 });
  assert.deepEqual(episodeOrder.episodePartOf('Show.S05E14-E15.1080p.WEB', 5, 15), { index: 2, of: 2 });
  assert.equal(episodeOrder.episodePartOf('Show.S05E14E15.1080p.BluRay', 5, 14), null, 'the first part starts at 0:00');
  assert.equal(episodeOrder.episodePartOf('Show.S05E15.1080p', 5, 15), null);
  const ui = fs.readFileSync(path.join(__dirname, '..', 'web', 'index.html'), 'utf8');
  const start = ui.indexOf('async function applyEpisodePartStart(p) {');
  const end = ui.indexOf('\nfunction ', start);
  assert.ok(start > 0 && end > start);
  const seeks = [], toasts = [];
  const S = {};
  const run = (chapters) => new Function('S', 'api', 'seekTo', 'toast', `${ui.slice(start, end)}\nreturn applyEpisodePartStart;`)(
    S, async () => ({ chapters }), (s) => seeks.push(s), (m) => toasts.push(m));
  return (async () => {
    const p = { episodePart: { index: 2, of: 2 }, mountId: 'm1', item: { resume: 0 }, tracks: { duration: 2640 } };
    S.playing = p;
    await run([{ startMs: 0 }, { startMs: 600000 }, { startMs: 1322000 }, { startMs: 2000000 }])(p);
    assert.deepEqual(seeks, [1322], 'the chapter at Part 2');
    const q = { episodePart: { index: 2, of: 2 }, mountId: 'm2', item: { resume: 0 }, tracks: { duration: 2640 } };
    S.playing = q;
    await run([])(q);
    assert.equal(seeks.length, 1, 'no chapter: no guessed jump');
    assert.match(toasts[1], /holds Parts 1 to 2 together\. Part 2 starts later/);
    const r = { episodePart: { index: 2, of: 2 }, mountId: 'm3', item: { resume: 300 }, tracks: { duration: 2640 } };
    S.playing = r;
    await run([{ startMs: 1322000 }])(r);
    assert.equal(seeks.length, 1, 'a saved position wins');
  })();
});

test('server: Play and Sources search the release numbers, while the card keeps TMDB numbers', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
  const grab = (name) => {
    const s = src.indexOf(`function ${name}(`);
    return src.slice(s, src.indexOf('\n}', s) + 2);
  };
  const { playSearchParams } = new Function(`${grab('releaseEpisodeOf')}\n${grab('releaseEpisodeToOf')}\n${grab('playSearchParams')}\nreturn { playSearchParams };`)();
  const body = { q: 'Paper Street', season: 3, ep: 4, releaseEpisodes: [4, 5] };
  assert.deepEqual(playSearchParams(body), { q: 'Paper Street', imdbid: undefined, tvdbid: undefined, season: 3, ep: 4, epTo: 5, aliases: undefined });
  assert.equal(playSearchParams({ ...body, ep: 8, releaseEpisodes: [9] }).ep, 9);
  assert.equal(playSearchParams({ q: 'X', season: 1, ep: 2 }).ep, 2, 'no translation: TMDB number as before');
  assert.equal(body.ep, 4, 'the request body (card, watch key, subtitles) keeps the TMDB number');
  // Subtitles and the watch identity use the body's TMDB numbers, not the search numbers.
  assert.match(src, /vf\._subQuery = episodeSubtitleQuery\(body\.q, body\.season, body\.ep\);/);
  // The merged two-parter skips the per-episode runtime check (a Part 1 file is half the hour).
  assert.match(src, /out\.releaseEpisodes = slots\.slice\(\);\s+if \(slots\.length > 1\) out\.runtimeMin = 0;/);
  // The release order loads beside the season list, not in front of it.
  assert.match(src, /await Promise\.all\(\[\s+tmdb\.get\(`\/tv\/\$\{id\}\/season\/\$\{s\}`\)\.catch\(\(\) => null\),\s+tmdb\.get\(`\/tv\/\$\{id\}\/episode_groups`\)\.catch\(\(\) => null\),/);
});

test('subtitles: the episode number of the file that plays (brief 131, The Office TMDB S07E21 = file S07E22)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
  const grab = (name) => {
    const s = src.indexOf(`function ${name}(`);
    return src.slice(s, src.indexOf('\n}', s) + 2);
  };
  const { subtitleEpisodeFor, subtitleEpisodeNumber } = new Function(`${grab('releaseEpisodeOf')}\n${grab('subtitleEpisodeFor')}\n${grab('subtitleEpisodeNumber')}\nreturn { subtitleEpisodeFor, subtitleEpisodeNumber };`)();
  const card = { q: 'Paper Street S07E21', season: 7, ep: 21 };
  // Air-order translation (releaseEpisodes from catalogFactsFor).
  assert.deepEqual(subtitleEpisodeFor({ ...card, releaseEpisodes: [22] }, null, 'Paper.Street.S07E22.Goodbye.1080p.WEB-DL-GRP.mkv'), { season: 7, tmdbEp: 21, ep: 22 });
  // Release-title hop (candidate.releaseEpisode from pipeline.search).
  assert.deepEqual(subtitleEpisodeFor(card, { releaseEpisode: { s: 7, e: 22 } }, 'Paper.Street.S07E22.mkv'), { season: 7, tmdbEp: 21, ep: 22 });
  // A two-part file holds the release number.
  assert.deepEqual(subtitleEpisodeFor({ q: 'P', season: 6, ep: 16, releaseEpisodes: [17, 18] }, null, 'Paper.Street.S06E17E18.720p.BluRay-GRP'), { season: 6, tmdbEp: 16, ep: 17 });
  assert.deepEqual(subtitleEpisodeFor({ q: 'P', season: 6, ep: 16, releaseEpisodes: [17, 18] }, null, 'Paper.Street.S06E17-E18.Delivery'), { season: 6, tmdbEp: 16, ep: 17 });
  // An opaque or pack name still follows Play's number.
  assert.deepEqual(subtitleEpisodeFor({ ...card, releaseEpisodes: [22] }, null, 'Feature.mkv'), { season: 7, tmdbEp: 21, ep: 22 });
  // The file's own name has the last word: a file numbered like the card keeps the card's number.
  assert.equal(subtitleEpisodeFor({ ...card, releaseEpisodes: [22] }, null, 'Paper.Street.S07E21.Goodbye.mkv'), null);
  // Normal shows, films and no translation: null, so the subtitle path is today's.
  assert.equal(subtitleEpisodeFor(card, null, 'Paper.Street.S07E21.mkv'), null);
  assert.equal(subtitleEpisodeFor({ ...card, releaseEpisodes: [21] }, null, 'Paper.Street.S07E21.mkv'), null);
  assert.equal(subtitleEpisodeFor({ q: 'Film 2024' }, null, 'Film.2024.mkv'), null);
  assert.equal(subtitleEpisodeFor(card, { releaseEpisode: { s: 6, e: 22 } }, 'x'), null, 'another season is not this translation');
  // The handler translates only the card episode the mount was played for.
  const vf = { _subEpisode: { season: 7, tmdbEp: 21, ep: 22 } };
  assert.equal(subtitleEpisodeNumber(vf, '7', '21'), 22);
  assert.equal(subtitleEpisodeNumber(vf, 7, 22), 22);
  assert.equal(subtitleEpisodeNumber(vf, 7, 23), 23);
  assert.equal(subtitleEpisodeNumber(vf, 6, 21), 21);
  assert.equal(subtitleEpisodeNumber({}, 7, 21), 21);
  // Every usenet play route records it; a backup copy keeps it.
  assert.match(src, /vf\._subEpisode = session\.subEpisode = subtitleEpisodeFor\(body, candidate, subtitleReleaseName\(vf\)\);[\s\S]{0,200}vf\._caps = parseCaps\(body\.caps\); session\.caps = vf\._caps;/);
  assert.match(src, /const subEp = session\.subEpisode;\s+vf\._subEpisode = subEp \? subtitleEpisodeFor\(/);
});

test('scoring: on shifted seasons, title-confirmed releases beat untitled year+English releases (The Office S07 HONE bug)', () => {
  const { rankReleases } = require('../server/scoring');
  const policy = {
    maxResolutionRank: 4, mediaType: 'tv', wantedYear: 2005, originalLanguage: 'en', preferredAudioLanguage: 'en',
    tmdbEpisode: { s: 7, e: 23 }, wantedEpisode: { s: 7, e: 24 }, releaseEpisodes: [24],
    episodeTitle: 'Dwight K. Schrute, (Acting) Manager', wantedRuntimeMin: 23,
  };
  const ranked = rankReleases([
    { name: 'The Office (2005) S07E24 (1080p PCOK WEB-DL H264 SDR DDP 5.1 English - HONE)', sizeBytes: 3.8e9 },
    { name: 'The.Office.US.S07E24.Dwight.K.Schrute.Acting.Manager.1080p.AMZN.WEB-DL.DDP5.1.H.264-playWEB', sizeBytes: 1.5e9 },
    { name: 'The.Office.US.S07E24.Dwight.K.Schrute.Acting.Manager.Extended.Cut.1080p.PCOK.WEB-DL.DDP5.1.H.264-FLUX', sizeBytes: 2.1e9 },
    { name: 'The.Office.US.S07E24.Dwight.K.Schrute.Acting.Manager.1080p.AMZN.WEB-DL.DDP5.1.H.264-Kitsune', sizeBytes: 1.6e9 },
  ], policy);
  assert.match(ranked[0].name, /Dwight\.K\.Schrute\.Acting\.Manager/, `expected title-confirmed #1, got ${ranked[0].name}`);
  assert.ok(ranked[0].reasons.includes('episode-title-match +120'));
  assert.equal(ranked[ranked.length - 1].name.includes('HONE'), true, 'untitled HONE drops below all title-confirmed copies');
});

test('parts: explicit Part 1/2 conflicts are rejected on split episodes and demoted on merged hour-longs', () => {
  const { rankReleases } = require('../server/scoring');
  assert.equal(episodeOrder.partNumber('Lecture Circuit (1)'), 1);
  assert.equal(episodeOrder.partNumber('Lecture Circuit (2)'), 2);
  assert.equal(episodeOrder.partNumber('Stress Relief'), null);
  assert.equal(episodeOrder.partNumber('Room 104'), null);
  assert.equal(episodeOrder.partNumber('Classy Christmas Part 1 and 2'), 0);
  assert.equal(episodeOrder.releasePartNumber('Show.S05E13.Stress.Relief.Part.1.1080p.WEB-DL-GRP'), 1);
  assert.equal(episodeOrder.releasePartNumber('Show.S05E15.Lecture.Circuit.Part.2.1080p.WEB-DL-GRP'), 2);
  assert.equal(episodeOrder.releasePartNumber('Show.S05E14.Part1.1080p.WEB-DL-GRP'), 1);
  assert.equal(episodeOrder.releasePartNumber('Show.S05E14-E15.Lecture.Circuit.Part.1.and.2.1080p.WEB-DL-GRP'), 0);
  assert.equal(episodeOrder.releasePartNumber('Show.S05E13.Stress.Relief.1080p.WEB-DL-GRP'), null);

  // Split episode "Lecture Circuit (2)" rejects Part 1 and prefers Part 2 over unnumbered.
  const wantedPart2 = parseWantedTitle('Paper Street S05E15');
  wantedPart2.episodeTitle = 'Lecture Circuit (2)';
  wantedPart2.otherEpisodeTitles = ['Lecture Circuit (1)', 'Blood Drive'];
  assert.equal(releaseMatches('Paper.Street.S05E15.Lecture.Circuit.Part.1.1080p.WEB-DL-GRP', wantedPart2), false);
  assert.equal(releaseMatches('Paper.Street.S05E15.Lecture.Circuit.Part.2.1080p.WEB-DL-GRP', wantedPart2), true);
  assert.equal(releaseMatches('Paper.Street.S05E15.Lecture.Circuit.1080p.WEB-DL-GRP', wantedPart2), true);
  const splitRanked = rankReleases([
    { name: 'Paper.Street.S05E15.Lecture.Circuit.1080p.AMZN.WEB-DL.DDP5.1.H.264-FLUX', sizeBytes: 2e9 },
    { name: 'Paper.Street.S05E15.Lecture.Circuit.Part.2.1080p.AMZN.WEB-DL.DDP5.1.H.264-playWEB', sizeBytes: 1.7e9 },
  ], { maxResolutionRank: 4, mediaType: 'tv', episodeTitle: 'Lecture Circuit (2)', wantedRuntimeMin: 22 });
  assert.match(splitRanked[0].name, /Part\.2/, 'exact Part 2 beats unnumbered copy');

  // Merged hour-long "Stress Relief" (42m) prefers full copy over Part 1 only.
  const mergedRanked = rankReleases([
    { name: 'Paper.Street.S05E13.Stress.Relief.Part.1.1080p.AMZN.WEB-DL.DDP5.1.H.264-FLUX', sizeBytes: 2.9e9 },
    { name: 'Paper.Street.S05E13.Stress.Relief.1080p.AMZN.WEB-DL.DDP5.1.H.264-playWEB', sizeBytes: 3.1e9 },
  ], { maxResolutionRank: 4, mediaType: 'tv', episodeTitle: 'Stress Relief', wantedRuntimeMin: 42 });
  assert.equal(mergedRanked[0].name, 'Paper.Street.S05E13.Stress.Relief.1080p.AMZN.WEB-DL.DDP5.1.H.264-playWEB');
  assert.ok(mergedRanked[1].reasons.includes('partial-episode-part -60'));
  assert.ok(mergedRanked[1].score > -5000, 'Part 1 stays a playable fallback');
});

test('search: 1 lone TMDB-numbered release does not block overwhelming title evidence from hopping', async () => {
  // Simulate release E08 having 6 copies naming TMDB E07 ("Fire Drill") + 1 lone TMDB-ordered rip naming E08 ("Snow Day"),
  // while release E09 has 3 copies naming TMDB E08 ("Snow Day"). Fallback must still hop to E09.
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    let ep = Number(u.searchParams.get('ep'));
    const m = /S03E(\d{2})/i.exec(u.searchParams.get('q') || '');
    if (!ep && m) ep = Number(m[1]);
    let items = [];
    if (ep === 8) {
      items = [
        { name: 'Paper.Street.S03E08.Fire.Drill.1080p.AMZN.WEB-DL-A', url: 'http://x/8a', size: 1.5e9 },
        { name: 'Paper.Street.S03E08.Fire.Drill.1080p.PCOK.WEB-DL-B', url: 'http://x/8b', size: 1.6e9 },
        { name: 'Paper.Street.S03E08.Fire.Drill.720p.WEB-DL-C', url: 'http://x/8c', size: 8e8 },
        { name: 'Paper.Street.S03E08.Fire.Drill.1080p.BluRay-D', url: 'http://x/8d', size: 2.1e9 },
        { name: 'Paper.Street.S03E08.Fire.Drill.1080p.WEB-DL-E', url: 'http://x/8e', size: 1.4e9 },
        { name: 'Paper.Street.S03E08.Fire.Drill.720p.HDTV-F', url: 'http://x/8f', size: 7e8 },
        { name: 'Paper.Street.S03E08.Snow.Day.1080p.BluRay.x265-lone', url: 'http://x/8g', size: 1.0e9 },
        { name: 'Paper.Street.S03E08.1080p.AMZN.WEB-DL-PlayWEB', url: 'http://x/8u', size: 1.8e9 },
      ];
    } else if (ep === 9) {
      items = [
        { name: 'Paper.Street.S03E09.Snow.Day.1080p.AMZN.WEB-DL.DDP5.1.H.264-playWEB', url: 'http://x/9a', size: 1.5e9 },
        { name: 'Paper.Street.S03E09.Snow.Day.1080p.PCOK.WEB-DL.DDP5.1.H.264-FLUX', url: 'http://x/9b', size: 1.8e9 },
        { name: 'Paper.Street.S03E09.Snow.Day.720p.WEB-DL-C', url: 'http://x/9c', size: 8e8 },
      ];
    }
    res.writeHead(200, { 'content-type': 'application/rss+xml' });
    res.end(rssFor(items));
  });
  const port = await new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
  const pipeline = new Pipeline({
    pool: () => null, verdicts: { get: () => null, set: () => {} }, mounts: new Map(),
    indexers: () => [{ name: 'mock', url: `http://127.0.0.1:${port}`, apikey: 'k' }],
  });
  try {
    const r = await pipeline.search({ q: 'Paper Street', season: 3, ep: 8 }, policyFor(8));
    assert.match(top(r), /S03E09\.Snow\.Day/, `expected hop to S03E09, got ${top(r)}`);
    assert.deepEqual(r.episodeNumbering, { from: 8, to: 9, evidence: 7 });
  } finally {
    server.close();
  }
});

test('server: normalizeCatalogMediaType treats episode/series and season+ep requests as tv', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
  const s = src.indexOf('function normalizeCatalogMediaType(');
  assert.ok(s > 0);
  const fnSrc = src.slice(s, src.indexOf('\n}', s) + 2);
  const normalizeCatalogMediaType = new Function(`${fnSrc}\nreturn normalizeCatalogMediaType;`)();
  assert.equal(normalizeCatalogMediaType('tv', 7, 16), 'tv');
  assert.equal(normalizeCatalogMediaType('episode', 7, 16), 'tv');
  assert.equal(normalizeCatalogMediaType('series', 7, 16), 'tv');
  assert.equal(normalizeCatalogMediaType('', 7, 16), 'tv');
  assert.equal(normalizeCatalogMediaType(undefined, 7, 16), 'tv');
  assert.equal(normalizeCatalogMediaType('movie', undefined, undefined), 'movie');
  assert.equal(normalizeCatalogMediaType('', undefined, undefined), 'movie');
});

test('scoring guard: non-shifted 4K TV and movies are never downgraded by episode-title matching', () => {
  const { rankReleases, scoreRelease } = require('../server/scoring');
  // Normal 1:1 show (not shifted): untitled 2160p WEB-DL still beats titled 1080p WEB-DL (+70 res > +45 title).
  const normalPolicy = {
    maxResolutionRank: 4, mediaType: 'tv', wantedYear: 2022, originalLanguage: 'en', preferredAudioLanguage: 'en',
    tmdbEpisode: { s: 2, e: 1 }, wantedEpisode: { s: 2, e: 1 },
    episodeTitle: 'Hello, Ms. Cobel', wantedRuntimeMin: 50,
  };
  const normalRanked = rankReleases([
    { name: 'Severance.S02E01.Hello.Ms.Cobel.1080p.ATVP.WEB-DL.DDP5.1.H.264-NTb', sizeBytes: 2.2e9 },
    { name: 'Severance.S02E01.2160p.ATVP.WEB-DL.DDP5.1.HDR.H.265-NTb', sizeBytes: 6.5e9 },
  ], normalPolicy);
  assert.match(normalRanked[0].name, /2160p/, 'normal 1:1 show keeps 2160p ahead of titled 1080p');

  // Movies: episode-title logic never triggers at all.
  const movieScore = scoreRelease(
    { name: 'Dune.Part.Two.2024.2160p.WEB-DL.DDP5.1.H.265-FLUX', sizeBytes: 15e9 },
    { maxResolutionRank: 4, mediaType: 'movie', wantedYear: 2024, wantedRuntimeMin: 166 }
  );
  assert.ok(!movieScore.reasons.some((r) => /episode-title|episode-part/.test(r)), 'movie scoring untouched');

  // Budget Android TV / non-HEVC browser: H.264 whole two-parter still beats x265 two-parter on low-power devices.
  const budgetRanked = rankReleases([
    { name: 'The Office (US) (2005) S06E04-E05 Niagara (1080p BDRip x265 10bit AC3 5.1 - DrainedDay)[TAoE]', sizeBytes: 4e9 },
    { name: 'The.Office.US.S06E04E05.BluRay.1080p.DD.5.1.x264-BHDStudio', sizeBytes: 3e9 },
  ], {
    maxResolutionRank: 4, mediaType: 'tv', wantedYear: 2005, originalLanguage: 'en', preferredAudioLanguage: 'en',
    tmdbEpisode: { s: 6, e: 4 }, wantedEpisode: { s: 6, e: 4, eTo: 5 }, releaseEpisodes: [4, 5],
    episodeTitle: 'Niagara', lowPowerDevice: true,
  });
  assert.match(budgetRanked[0].name, /x264-BHDStudio/, 'low-power TV box keeps H.264 ahead of x265');
});

// Friends "The One with the Proposal" exists only as two files. Play used to stop after part 1, mark
// the episode watched and go to the next one.
const grabFrom = (src, name) => {
  const s = src.indexOf(`function ${name}(`);
  assert.ok(s >= 0, `${name} exists`);
  return src.slice(s, src.indexOf('\n}', s) + 2).replace(/\r/g, '');
};
const serverSrc = () => fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
const webSrc = () => fs.readFileSync(path.join(__dirname, '..', 'web', 'index.html'), 'utf8').replace(/\r/g, '');

test('two-file episode, server: part 2 searches only its own release number', () => {
  const src = serverSrc();
  const { selectEpisodePart, playSplitPart, playSearchParams, subtitleEpisodeFor } = new Function('episodeInfo',
    `${['releaseEpisodeOf', 'releaseEpisodeToOf', 'subtitleEpisodeFor', 'selectEpisodePart', 'playSplitPart', 'playSearchParams'].map((n) => grabFrom(src, n)).join('\n')}
     return { selectEpisodePart, playSplitPart, playSearchParams, subtitleEpisodeFor };`)(require('../server/nzb').episodeInfo);
  const facts = () => ({ q: 'Paper Street S03E04', season: 3, ep: 4, releaseEpisodes: [4, 5], wholeRuntimeMin: 44 });
  const one = selectEpisodePart(facts());
  assert.equal(playSearchParams(one).ep, 4);
  assert.equal(playSearchParams(one).epTo, 5, 'part 1 still prefers a file with both parts');
  assert.equal(playSplitPart(one, { name: 'Paper.Street.S03E04E05.1080p.WEB-DL' }), undefined, 'that file is the whole hour');
  assert.ok(playSplitPart(one, { name: 'Paper.Street.S03E04.1080p.WEB-DL' }));
  assert.deepEqual(playSplitPart(one), { index: 1, of: 2, runtimeMin: 44, nextEp: 5 });
  const two = selectEpisodePart({ ...facts(), part: 2 });
  assert.equal(playSearchParams(two).ep, 5);
  assert.equal(playSearchParams(two).epTo, undefined);
  assert.equal(two.ep, 4, 'the card and the watch key keep the TMDB number');
  assert.deepEqual(playSplitPart(two), { index: 2, of: 2, runtimeMin: 44, nextEp: undefined });
  assert.equal(playSearchParams(selectEpisodePart(facts(), new URLSearchParams('ep=4&part=2'))).ep, 5, 'Sources sends the same choice as a query');
  assert.deepEqual(subtitleEpisodeFor(two, null, 'Paper.Street.S03E05.mkv'), { season: 3, tmdbEp: 4, ep: 5 });
  for (const bad of [3, 0, -1, '2x', 1.5, null, {}]) assert.equal(playSearchParams(selectEpisodePart({ ...facts(), part: bad })).ep, 4);
  // A normal or shifted episode has no parts, whatever the page sends.
  const normal = selectEpisodePart({ q: 'P', season: 3, ep: 6, releaseEpisodes: [7], episodeParts: [1, 2], episodePartIndex: 2, wholeRuntimeMin: 44, part: 2 });
  assert.equal(playSearchParams(normal).ep, 7);
  assert.equal(playSplitPart(normal), undefined);
  assert.equal(playSplitPart(selectEpisodePart({ q: 'F', season: 1, ep: 2, part: 2 })), undefined);
  assert.equal(playSplitPart(selectEpisodePart({ ...facts(), wholeRuntimeMin: 0 })), undefined, 'no listed runtime: today\'s behaviour');
});

test('two-file episode, server: the search for part 2 never returns part 1 or the next episode', async () => {
  const src = serverSrc();
  for (const route of ['search', 'play', 'prepare']) {
    const s = src.indexOf(`\n  ${route}: async (ctx) => {`);
    const facts = src.indexOf('catalogFactsFor(', s);
    assert.match(src.slice(facts, facts + 700), /selectEpisodePart\(/, `${route} selects the part right after the TMDB facts`);
  }
  assert.ok(releaseMatches('Paper.Street.S03E05.Harbor.Lights.2.1080p.WEB-DL', parseWantedTitle('Paper Street S03E05')));
  assert.ok(!releaseMatches('Paper.Street.S03E04.Harbor.Lights.1.1080p.WEB-DL', parseWantedTitle('Paper Street S03E05')));
  assert.ok(!releaseMatches('Paper.Street.S03E06.Ledger.1080p.WEB-DL', parseWantedTitle('Paper Street S03E05')));
});

// Friends on TMDB: one 44 minute "Harbor Lights", no air-order list, two files on usenet.
test('two-file episode without a TMDB air order: only the release names prove it', () => {
  const { namesFirstPart, hourLongRuntime } = require('../server/episode-order');
  const T = 'The One with the Harbor';
  assert.ok(namesFirstPart('Paper.Street.S06E24.The.One.with.the.Harbor.1.1080p.WEB-DL', T));
  assert.ok(namesFirstPart('Paper.Street.S06E24.The.One.with.the.Harbor.Part.1.1080p.WEB-DL', T));
  for (const name of ['Paper.Street.S06E24.The.One.with.the.Harbor.1080p.WEB-DL', 'Paper.Street.S06E25.The.One.with.the.Harbor.2.1080p.WEB-DL',
    'Paper.Street.S06E24.1080p.WEB-DL', 'Paper.Street.S06E24.Ledger.1.1080p.WEB-DL']) assert.ok(!namesFirstPart(name, T), name);
  for (const name of ['Paper.Street.S06E24.The.One.with.the.Harbor.5.1.1080p.WEB-DL', 'Paper.Street.S06E24.The.One.with.the.Harbor.7.1.1080p']) assert.ok(!namesFirstPart(name, T), name);
  assert.ok(!namesFirstPart('Paper.Street.S02E12.After.the.Bowl.1.1080p', 'After the Bowl (1)'), 'TMDB already lists both halves');
  assert.ok(!namesFirstPart('Paper.Street.S02E12.Area.Code.1.1080p', 'Area Code 1'), 'the number belongs to the title');
  const rows = [22, 22, 23, 44, 22].map((runtime, i) => ({ n: i + 1, name: `E${i + 1}`, runtime }));
  assert.equal(hourLongRuntime(rows, 4), 44);
  assert.equal(hourLongRuntime(rows, 3), 0);
  assert.equal(hourLongRuntime([{ n: 1, name: 'Bowl (1)', runtime: 44 }, ...rows.slice(1)], 1), 0);
  assert.equal(hourLongRuntime([], 1), 0);
});

test('two-file episode without a TMDB air order, server: part 2 uses the number part 1 gave', () => {
  const { selectEpisodePart, playSplitPart, playSearchParams } = new Function('episodeInfo',
    `${['releaseEpisodeOf', 'releaseEpisodeToOf', 'selectEpisodePart', 'playSplitPart', 'playSearchParams'].map((n) => grabFrom(serverSrc(), n)).join('\n')}
     return { selectEpisodePart, playSplitPart, playSearchParams };`)(require('../server/nzb').episodeInfo);
  const body = (x) => ({ q: 'Paper Street S06E23', season: 6, ep: 23, hourLongMin: 44, ...x });
  const one = selectEpisodePart(body());
  assert.equal(playSearchParams(one).ep, 23);
  assert.deepEqual(playSplitPart(one, { splitPart: { ep: 24 } }), { index: 1, of: 2, runtimeMin: 44, nextEp: 25 });
  assert.equal(playSplitPart(one, {}), undefined, 'names did not prove two files');
  const two = selectEpisodePart(body({ part: 2, partEp: 25 }));
  assert.equal(playSearchParams(two).ep, 25);
  assert.equal(two.ep, 23, 'watch key and card keep the TMDB number');
  for (const partEp of [undefined, 23, 1, 99, 24.5, 'x']) assert.equal(playSearchParams(selectEpisodePart(body({ part: 2, partEp }))).ep, 23);
  // The page cannot turn a normal episode into another one.
  assert.equal(playSearchParams(selectEpisodePart(body({ hourLongMin: 0, part: 2, partEp: 25 }))).ep, 23);
});

test('two-file episode: a player that does not know parts gets part 1 minutes, or nothing to resume', () => {
  const f = new Function(`${grabFrom(serverSrc(), 'partlessWatchRow')}\nreturn partlessWatchRow;`)();
  assert.deepEqual(f({ position: 700, duration: 2640, meta: { part: 1, partOf: 2, partAt: 700, partLen: 1320 } }).duration, 1320);
  const two = f({ position: 1920, duration: 2640, meta: { part: 2, partOf: 2, partAt: 600, partLen: 1320 } });
  assert.deepEqual([two.position, two.duration], [0, 0], 'never half way into part 1');
  for (const row of [{ position: 9, duration: 90, meta: {} }, { position: 9, duration: 90 }, { position: 2600, duration: 2640, watched: true, meta: { part: 2, partOf: 2 } }]) assert.equal(f(row), row);
  const src = serverSrc();
  assert.match(src, /searchParams\.get\('parts'\) === '1' \? rows : rows\.map\(partlessWatchRow\)/);
  assert.match(webSrc(), /'\/api\/watch' \+ profileParam \+ \(profileParam \? '&' : '\?'\) \+ 'parts=1'/);
});

test('two-file episode, search: part 2 never follows the names back to part 1', async () => {
  const s3 = ['Harbor Lights', 'Ledger', 'Snow Day'].map((name, i) => ({ n: i + 1, name }));
  // Releases post Harbor Lights as E01 + E02, but most files under E02 use the TMDB numbers (Ledger).
  const titles = { 1: 'Harbor.Lights.1', 2: 'Ledger', 3: 'Ledger' };
  await withIndexer(async (pipeline, asked) => {
    const plain = await pipeline.search({ q: 'Paper Street', season: 3, ep: 2 }, policyFor(1, s3, 3));
    assert.match(top(plain), /S03E01/, 'without a part, the names do lead there');
    asked.length = 0;
    const r = await pipeline.search({ q: 'Paper Street', season: 3, ep: 2 }, { ...policyFor(1, s3, 3), episodePartIndex: 2 });
    assert.equal(top(r), '', 'no part 2 to play is better than part 1 again');
    assert.ok(asked.every((e) => e === 2), `searched ${asked.join(',')}`);
    const named = await pipeline.search({ q: 'Paper Street', season: 3, ep: 2 }, { ...policyFor(1, s3, 3), episodePartIndex: 2, hourLongMin: 44 });
    assert.equal(named.candidates.length, 0, 'without a TMDB order only the title proves part 2');
  }, titles, 3);
});

test('two-file episode, search: names mark both halves, and an old wrong-length note no longer hides them', async () => {
  const s3 = ['Harbor Lights', 'Ledger'].map((name, i) => ({ n: i + 1, name }));
  await withIndexer(async (pipeline) => {
    const policy = { ...policyFor(1, s3, 3), hourLongMin: 44 };
    const one = await pipeline.search({ q: 'Paper Street', season: 3, ep: 1 }, policy);
    assert.match(top(one), /S03E01/);
    const half = one.candidates.find((c) => /Harbor\.Lights\.1/.test(c.name));
    assert.deepEqual(half.splitPart, { ep: 1 });
    assert.ok(pipeline.recordRuntimeMismatch(half, policy.catalogTmdbId || 77, { fileMin: 22, titleMin: 44 }));
    const again = await pipeline.search({ q: 'Paper Street', season: 3, ep: 1 }, { ...policy, catalogTmdbId: policy.catalogTmdbId || 77 });
    assert.notEqual(again.candidates.find((c) => c.name === half.name).health, 'wrong-runtime');
    const two = await pipeline.search({ q: 'Paper Street', season: 3, ep: 2 }, { ...policy, episodePartIndex: 2 });
    assert.match(top(two), /S03E02/);
    assert.ok(two.candidates.every((c) => !/S03E01/.test(c.name)));
    // The same names under a normal-length episode mean nothing.
    const normal = await pipeline.search({ q: 'Paper Street', season: 3, ep: 1 }, policyFor(1, s3, 3));
    assert.ok(normal.candidates.every((c) => !c.splitPart));
  }, { 1: 'Harbor.Lights.1', 2: 'Harbor.Lights.2', 3: 'Ledger' }, 3);
});

test('two-file episode, player: part 2 is queued, saved and resumed; a whole file has no part 2', () => {
  const ui = webSrc();
  const names = ['watchLooksFinished', 'savedEpisodePart', 'watchRowInFile', 'episodePartItem', 'resumePositionForItem', 'resolvePlaybackResume', 'startOverItem', 'currentPlayerKind', 'catalogRuntimeSeconds', 'streamRuntimeSeconds', 'playingPartCount', 'nextEpisodePart', 'queueNextEpisodePart', 'episodeCodeMeta'];
  const S = { watchMap: {} };
  const f = new Function('S', 'totalDuration', 'playingFileSeconds', 'updateNextEpisodeButton',
    `${names.map((n) => grabFrom(ui, n)).join('\n')}\nreturn { ${names.join(', ')} };`)(S, () => 0, (p) => p.duration || 0, () => {});
  const key = 'tmdb:tv:77:s3e4';
  const item = { key, type: 'episode', title: 'Paper Street — S03E04 · Harbor Lights', resume: 900, _preparedAt: 5 };
  const sp = (index) => ({ index, of: 2, runtimeMin: 44 });
  S.playing = { item, splitPart: sp(1), tracks: { duration: 1320 } };
  S.nextEp = { item: { key: 'tmdb:tv:77:s3e5' } };
  S.nextEpPrepared = true;
  f.queueNextEpisodePart();
  assert.equal(S.nextEp.item.key, key);
  assert.equal(S.nextEp.item._part, 2);
  assert.equal(S.nextEp.item._afterPart.key, 'tmdb:tv:77:s3e5', 'no source for part 2: Next still reaches the next episode');
  assert.match(ui, /if \(it\._afterPart && opts\.why === 'next' && [^\n]+\{\n[^\n]+play\(it\._afterPart, null, \{ directHandoff: true, why: 'next' \}\)/);
  assert.equal(S.nextEp.item.resume, 0);
  assert.equal(S.nextEp.item._preparedAt, undefined, 'part 2 was not warmed yet');
  assert.equal(S.nextEpPrepared, false);
  // Another source of this episode turns out to hold the whole hour: back to the real next episode.
  S.playing = { ...S.playing, tracks: { duration: 2600 } };
  f.queueNextEpisodePart();
  assert.equal(S.nextEp.item.key, 'tmdb:tv:77:s3e5');
  // The same on the last episode of a show: there is nothing after it.
  S.playing = { ...S.playing, tracks: { duration: 1320 } };
  S.nextEp = null;
  f.queueNextEpisodePart();
  assert.equal(S.nextEp.item._part, 2);
  S.playing = { ...S.playing, tracks: { duration: 2600 } };
  f.queueNextEpisodePart();
  assert.equal(S.nextEp, null);
  S.nextEp = { item: { key: 'tmdb:tv:77:s3e5' } };
  S.playing = { ...S.playing, tracks: { duration: 1320 } };
  f.queueNextEpisodePart();
  assert.match(S.nextEp.tag, /S03E04 · Part 2/);
  // Part 2, a normal episode, a file with the whole hour, and an unknown length all keep the next episode.
  for (const playing of [
    { item, splitPart: sp(2), tracks: { duration: 1320 } },
    { item, splitPart: null, tracks: { duration: 1320 } },
    { item, splitPart: sp(1), tracks: { duration: 2600 } },
    { item, splitPart: { index: 1, of: 2, runtimeMin: 60 }, tracks: { duration: 2520 } }, // 42 minutes in a 60 minute slot
    { item, splitPart: sp(1), tracks: null, _reportedFileDuration: 35, usingRemux: true }, // a remux still growing
    { item, splitPart: sp(1), tracks: null, duration: 0 },
  ]) {
    S.playing = playing;
    S.nextEp = { item: { key: 'tmdb:tv:77:s3e5' } };
    f.queueNextEpisodePart();
    assert.equal(S.nextEp.item.key, 'tmdb:tv:77:s3e5');
  }
  // The row saved at the end of part 1 is half way, and opens part 2 at 0:00.
  const meta2 = (partAt) => ({ part: 2, partOf: 2, partAt, partLen: 1320, partEp: 5 });
  S.watchMap[key] = { key, position: 1320, duration: 2640, watched: false, meta: meta2(0) };
  let r = f.resolvePlaybackResume({ key, type: 'episode', resume: 1320 });
  assert.deepEqual([r._part, r._partEp, r.resume], [2, 5, 0]);
  // 15 seconds into part 2 stays in Continue Watching (position 1335, not 15) and resumes there.
  S.watchMap[key] = { key, position: 1335, duration: 2640, watched: false, meta: meta2(15) };
  r = f.resolvePlaybackResume({ key, type: 'episode', resume: 1335 });
  assert.deepEqual([r._part, r.resume], [2, 15]);
  assert.equal(f.episodePartItem({ key, type: 'episode' })._part, 2, 'Sources and prepare ask for the same part');
  assert.equal(f.episodePartItem({ key, type: 'episode', _part: 1 })._part, 1);
  for (const fn of ['sourceSearchQuery', 'playbackRequestBody', 'playbackWarmKey', 'prepareTargetKey']) assert.match(grabFrom(ui, fn), /it = episodePartItem\(it\)/);
  // Start over is part 1.
  r = f.resolvePlaybackResume(f.startOverItem(r));
  assert.deepEqual([r._part, r.resume], [0, 0]);
  // The saved minute of part 1 is not used for part 2, and its own length is used for the warm-up.
  S.watchMap[key] = { key, position: 1000, duration: 2640, watched: false, meta: { part: 1, partOf: 2, partAt: 1000, partLen: 1320 } };
  r = f.resolvePlaybackResume({ key, type: 'episode', _part: 2, resume: 0 });
  assert.deepEqual([r._part, r.resume], [2, 0]);
  assert.equal(f.resolvePlaybackResume({ key, type: 'episode' }).resume, 1000);
  assert.deepEqual(f.watchRowInFile(S.watchMap[key]), { position: 1000, duration: 1320 });
  assert.deepEqual(f.watchRowInFile({ position: 5, duration: 50 }), { position: 5, duration: 50 });
  // Every seed of the player's length reads the file's clock: the row's hour doubled on each resume.
  assert.match(ui, /const knownDuration = [^\n]+watchRowInFile\(watchRow\)\.duration/);
  // Finished: watching again starts at part 1.
  S.watchMap[key] = { key, position: 2620, duration: 2640, watched: true, meta: meta2(1300) };
  r = f.resolvePlaybackResume({ key, type: 'episode', resume: 0 });
  assert.ok(!(r._part > 1));
});

// The page's own code for the saved row, run for real. `row` is what the server returned before.
function realSaver({ playing, row = null, pos }) {
  const ui = webSrc();
  const names = ['watchLooksFinished', 'savedEpisodePart', 'watchRowInFile', 'currentPlayerKind', 'catalogRuntimeSeconds', 'fileRuntimeSeconds', 'streamRuntimeSeconds', 'playingPartCount',
    'splitPartSeconds', 'splitWatchPayload', 'loadMultiViewPartLength', 'nextEpisodePart', 'queueNextEpisodePart', 'episodeCodeMeta', 'noteFileDuration', 'knownPlaybackSeconds', 'fetchPlayerTracks', 'saveMultiViewVodProgress'];
  const key = 'tmdb:tv:77:s3e4', sent = [], asked = [];
  const item = { key, type: 'episode', runtime: 44, resume: 0 };
  const p = { item, startedAt: 1, lastSaved: 0, ...playing };
  const S = { watchMap: row ? { [key]: row } : {}, playing: p };
  const slot = { item, lastSaved: 0, ...playing };
  S.multiView = { slots: [slot] };
  const env = {
    S, currentTime: () => S.pos, totalDuration: () => f.knownPlaybackSeconds(p, p.nativeDuration || p.duration || 0), takePlayedSeconds: () => 0, isGenuineEpisodeEof: () => false,
    wlMeta: () => ({ type: 'episode' }), upsertWatchCache: (r) => { S.watchMap[key] = r; }, trackWatchPost: (j) => j, waitMs: () => null, updateNextEpisodeButton() {},
    api: async (url, o) => { if (o) { sent.push(o.body); return { ok: true }; } asked.push(url); if (!S.probe) throw new Error('busy'); return S.probe; },
    scheduleEmbeddedSubtitlePrewarm() {}, noteRuntimeMismatch() {}, multiViewSlotIsVod: () => true, multiViewSlotPosition: () => S.pos, multiViewSlotVideo: () => null,
  };
  const f = new Function(...Object.keys(env), `${names.map((n) => grabFrom(ui, n)).join('\n')}\nasync ${grabFrom(ui, 'saveWatch')}\nreturn { ${names.join(', ')}, saveWatch };`.replace(/async async/g, 'async'))(...Object.values(env));
  S.pos = pos;
  return { f, S, p, slot, sent, asked, key };
}
const HALF = { index: 1, of: 2, runtimeMin: 44, nextEp: 5 };

test('two-file episode, saving: a row or listing with the whole hour never doubles the length', async () => {
  // 3.8.8 saved part 1 against the listed hour, with no parts; the player starts from that length.
  const old = { position: 600, duration: 2640, meta: {} };
  const t = realSaver({ playing: { splitPart: HALF, tracksUrl: '/t', tracks: null, duration: 2640, _lastKnownDuration: 2640 }, row: old, pos: 700 });
  await t.f.saveWatch(false);
  assert.deepEqual([t.sent[0].position, t.sent[0].duration, t.sent[0].meta.part], [700, 2640, undefined], 'length not known yet: a plain row');
  t.S.probe = { duration: 1320 };
  await t.f.fetchPlayerTracks(t.p);
  assert.deepEqual([t.p.duration, t.p._lastKnownDuration], [1320, 1320], 'the probe of a half replaces the hour');
  t.S.pos = 710;
  for (let i = 0; i < 3; i++) { t.S.pos += 10; await t.f.saveWatch(false); }
  let last = t.sent.at(-1);
  assert.deepEqual([last.position, last.duration, last.watched], [740, 2640, false]);
  assert.deepEqual([last.meta.part, last.meta.partAt, last.meta.partLen], [1, 740, 1320]);
  t.S.pos = 1319; await t.f.saveWatch(true);
  last = t.sent.at(-1);
  assert.deepEqual([last.position, last.duration, last.watched, last.meta.part, last.meta.partEp], [1320, 2640, false, 2, 5], 'the end of part 1 is half way');

  // Part 2 before its probe lands, seeded with the hour.
  const two = realSaver({ playing: { splitPart: { index: 2, of: 2, runtimeMin: 44 }, tracks: null, duration: 2640 }, row: old, pos: 300 });
  await two.f.saveWatch(false);
  assert.deepEqual([two.sent[0].position, two.sent[0].duration], [1620, 2640]);

  // The same on a native player, whose length starts as a copy of that hour (Neon, round 3).
  const tv = realSaver({ playing: { splitPart: { index: 2, of: 2, runtimeMin: 44 }, tracks: null, duration: 2640, nativeDuration: 2640, usingNative: true, startedAt: 1 }, row: old, pos: 300 });
  await tv.f.saveWatch(false);
  assert.deepEqual([tv.sent[0].position, tv.sent[0].duration, tv.sent[0].meta.partLen], [1620, 2640, 1320]);
  assert.match(webSrc(), /duration: splitHour > 0 && knownDuration > splitHour \* 0\.62 \? 0 : knownDuration/);
  // A file with the whole hour stays a normal row.
  const whole = realSaver({ playing: { splitPart: HALF, tracksUrl: '/t', tracks: null, duration: 0 }, pos: 1500 });
  whole.S.probe = { duration: 2600 };
  await whole.f.fetchPlayerTracks(whole.p);
  await whole.f.saveWatch(false);
  assert.deepEqual([whole.sent[0].position, whole.sent[0].meta.part], [1500, undefined]);
  assert.ok(whole.sent[0].duration >= 2600 && whole.sent[0].duration <= 2640);
});

test('two-file episode: the length request is repeated when it fails, and never answers for another file', async () => {
  const t = realSaver({ playing: { splitPart: HALF, tracksUrl: '/a', tracks: null, duration: 0 }, pos: 30 });
  t.S.nextEp = { item: { key: 'tmdb:tv:77:s3e5' } };
  const tick = () => new Promise((r) => setImmediate(r));
  t.f.queueNextEpisodePart(); await tick();
  t.f.queueNextEpisodePart(); await tick();
  assert.equal(t.asked.length, 1, 'not on every player tick');
  t.S.probe = { duration: 1320 };
  t.p._partProbeAt -= 21000;
  t.f.queueNextEpisodePart(); await tick();
  t.f.queueNextEpisodePart();
  assert.equal(t.S.nextEp.item._part, 2);
  // The old file's late answer after a switch.
  let answer; t.S.probe = new Promise((r) => { answer = r; });
  Object.assign(t.p, { tracksUrl: '/old', tracks: null });
  const old = t.f.fetchPlayerTracks(t.p);
  Object.assign(t.p, { tracksUrl: '/new', tracks: null, _tracksJob: null, duration: 0 });
  const next = t.f.fetchPlayerTracks(t.p), job = t.p._tracksJob;
  t.S.probe = null; answer({ duration: 1320 });
  assert.equal(await old, null);
  await next; await tick();
  assert.equal(t.p.tracks.duration, 1320);
  assert.ok(job);
});

test('two-file episode, subtitles: part 2 starts its own subtitle, not the version picked for part 1', () => {
  const ui = webSrc();
  const at = ui.indexOf('function subChoiceKey(');
  const block = ui.slice(at, ui.indexOf('function loadSubShift(', at));
  const box = new Map();
  const localStorage = { getItem: (k) => (box.has(k) ? box.get(k) : null), setItem: (k, v) => box.set(k, String(v)), removeItem: (k) => box.delete(k) };
  const S = { profile: { id: 'p1' } };
  const f = new Function('S', 'localStorage', 'cleanSubtitleLabel', `${block}\nreturn { loadSubChoice, loadSubChoiceLabel, saveSubChoice };`)(S, localStorage, (x) => x);
  const item = { key: 'tmdb:tv:77:s3e4' };
  const on = (part) => { S.playing = { item: part ? { ...item, _part: part } : item }; };
  // The list of part 2 holds other files. Asking it for part 1's version is refused, and nothing shows.
  on(0); f.saveSubChoice('os:en:1234', 'WEB-DL');
  on(2); assert.equal(f.loadSubChoice(), 'os:en', 'the language is kept, the version is picked for this half');
  assert.equal(f.loadSubChoiceLabel(), '');
  // A pick made in part 2 stays there and does not replace the one of part 1.
  f.saveSubChoice('os:en:5678', 'BluRay');
  assert.equal(f.loadSubChoice(), 'os:en:5678');
  assert.equal(f.loadSubChoiceLabel(), 'BluRay');
  on(1); assert.equal(f.loadSubChoice(), 'os:en:1234');
  assert.equal(f.loadSubChoiceLabel(), 'WEB-DL');
  // Off, and a choice of the file's own track, carry over to the other half.
  box.clear(); on(1); f.saveSubChoice(null);
  on(2); assert.equal(f.loadSubChoice(), 'off');
  box.clear(); on(1); f.saveSubChoice('fs:en:sdh', 'English SDH');
  on(2); assert.equal(f.loadSubChoice(), 'fs:en:sdh');
  assert.equal(f.loadSubChoiceLabel(), 'English SDH');
  box.clear(); assert.equal(f.loadSubChoice(), '');
});

test('two-file episode, Multiview: the saved row counts on the whole hour there too', async () => {
  const t = realSaver({ playing: { splitPart: HALF, tracks: null, duration: 500 }, pos: 480 });
  t.f.saveMultiViewVodProgress(0);
  assert.equal(t.sent.length, 0, 'length not known: nothing is saved as watched');
  t.slot.tracks = { duration: 1320 };
  t.f.saveMultiViewVodProgress(0);
  assert.deepEqual([t.sent[0].position, t.sent[0].duration, t.sent[0].watched, t.sent[0].meta.part], [480, 2640, false, 1]);
  t.S.pos = 700; t.slot.duration = 705; // a remux reports its length so far
  t.f.saveMultiViewVodProgress(0);
  assert.deepEqual([t.sent.pop().position, t.S.watchMap[t.key].meta.part], [700, 1]);
  t.S.pos = 1319;
  t.f.saveMultiViewVodProgress(0);
  assert.deepEqual([t.sent[1].position, t.sent[1].watched, t.sent[1].meta.part], [1320, false, 2]);
  // Part 2 whose probe has no length: no division by zero, nothing marked watched.
  const two = realSaver({ playing: { splitPart: { index: 2, of: 2, runtimeMin: 44 }, tracks: {}, duration: 0 }, pos: 15 });
  two.f.saveMultiViewVodProgress(0);
  assert.deepEqual([two.sent[0].position, two.sent[0].duration, two.sent[0].watched], [1335, 2640, false]);
  const blind = realSaver({ playing: { splitPart: { index: 2, of: 2, runtimeMin: 0 }, tracks: {}, duration: 0 }, pos: 15 });
  blind.f.saveMultiViewVodProgress(0);
  assert.equal(blind.sent[0].watched, false);
  // Opened from the player before the length was known, and when the probe fails.
  t.S.probe = { duration: 1320 };
  const slot = { splitPart: HALF, tracks: null };
  t.f.loadMultiViewPartLength(slot, '/t');
  await new Promise((r) => setImmediate(r));
  assert.equal(slot.tracks.duration, 1320);
  const none = { splitPart: HALF, tracks: null };
  t.f.loadMultiViewPartLength(none, '');
  assert.deepEqual(none.tracks, {});
  for (const fn of ['playMultiViewVodItem', 'playMultiViewExistingVodFromPlayer']) assert.match(grabFrom(webSrc(), fn), /loadMultiViewPartLength\(slot, /);
  assert.match(grabFrom(webSrc(), 'playMultiViewVodItem'), /slot\.splitPart = \(mount && mount\.splitPart\) \|\| null;/);
});

test('two-file episode: another copy, the library file, and another device keep the right part', () => {
  const ui = webSrc(), srv = serverSrc();
  // The server tells the player again after every change of copy.
  assert.match(srv, /session\.splitFacts = splitPartFacts\(body\)/);
  assert.match(srv, /splitPart: playSplitPart\(session\.splitFacts, candidate\) \|\| null/);
  assert.match(ui, /if \(r\.splitPart !== undefined\) p\.splitPart = r\.splitPart;/);
  assert.match(ui, /p\.splitPart = r\.splitPart \|\| null;/);
  // Your own library file is the whole episode or part 1, never part 2.
  const key = 'tmdb:tv:77:s3e4', S = { watchMap: {}, localMap: { [key]: { streamUrl: '/l' } } };
  const names = ['watchLooksFinished', 'savedEpisodePart', 'watchRowInFile', 'episodePartItem', 'resumePositionForItem', 'libraryFileItem', 'resolvePlaybackResume', 'localPlaybackForItem', 'localTitleHasPlayback', 'hasPinnedNonLocalResume', 'remoteVodItemPayload'];
  const f = new Function('S', 'localCopiesForTmdbKey', 'qualityRankForItem', 'shouldReplayResumePin', 'episodeKeyParts', `${names.map((n) => grabFrom(ui, n)).join('\n')}\nreturn { ${names.join(', ')} };`)(
    S, () => [], () => 3, () => false, () => null);
  const row = { key, position: 1920, duration: 2640, watched: false, meta: { part: 2, partOf: 2, partAt: 600, partLen: 1320, partEp: 5 } };
  const card = { key, type: 'episode', resume: 1920, _local: { streamUrl: '/l' } };
  assert.equal(f.hasPinnedNonLocalResume(card, 3, row), true, 'the card is built before the saved rows are in the map');
  assert.equal(f.hasPinnedNonLocalResume(card, 3, { ...row, meta: {} }), false);
  S.watchMap[key] = row;
  const two = f.resolvePlaybackResume(card);
  assert.deepEqual([two._part, two.resume, two._local, f.localPlaybackForItem(two), f.localTitleHasPlayback(two)], [2, 600, undefined, null, false]);
  // Opened from the library page itself: that file plays, from its start.
  const opened = f.resolvePlaybackResume(f.libraryFileItem(card));
  assert.deepEqual([opened.resume, opened._local], [0, card._local]);
  assert.match(grabFrom(ui, 'playLocal'), /it = libraryFileItem\(it\);\r?\n  it = enrichLibraryEpisodeContext\(resolvePlaybackResume\(it\)\);/);
  assert.match(ui, /_part: r\.splitPart\.index \+ 1, [^\n]+ resume: 0, _sentPart: undefined,/);
  assert.match(srv, /const dropParts = patch\.position !== undefined \|\| unwatch;/);
  S.watchMap = {};
  assert.ok(f.localPlaybackForItem(card) && f.localTitleHasPlayback(card));
  // Send to TV: the part and its own second arrive, and win over that TV's older row.
  const sent = f.remoteVodItemPayload(two, two.resume);
  assert.deepEqual([sent._part, sent._partEp, sent.resume], [2, 5, 600]);
  const scrub = new Function('scrubActivityText', `${grabFrom(srv, 'scrubRemoteItem')}\nreturn scrubRemoteItem;`)((x) => x);
  const got = scrub(sent);
  assert.deepEqual([got._part, got._partEp, got.resume], [2, 5, 600]);
  S.watchMap[key] = { key, position: 100, duration: 2640, watched: false, meta: { part: 1, partOf: 2, partAt: 100, partLen: 1320 } };
  assert.equal(f.resolvePlaybackResume({ ...got, _sentPart: true }).resume, 600);
  assert.match(grabFrom(ui, 'handleRemoteCommand'), /cmd\.item\._part \? \{ \.\.\.cmd\.item, _sentPart: true \}/);
});

test('Up Next: a browser player at 0:00 does not read the native clock', () => {
  const ui = webSrc();
  const f = new Function('playingFileSeconds', 'playingFileLooksComplete', `${grabFrom(ui, 'upNextLeadSeconds')}\n${grabFrom(ui, 'upNextWindowReady')}\nreturn upNextWindowReady;`)(() => 1320, () => true);
  assert.equal(f({ item: {}, nativePos: 1310 }, 0, 1320), false);
  assert.equal(f({ item: {}, nativePos: 1310, usingNative: true }, 0, 1320), true);
});

// Seeking back out of the credits called a function that does not exist: the countdown went on and
// jumped to the next episode, and every player tick after it failed.
test('Up Next: rewinding out of the credits cancels the countdown, and the card returns at the end', () => {
  const ui = webSrc();
  const S = { nextEp: { item: { key: 'k' } }, upNextShown: true, upNextTimer: 7, playing: {} };
  let ready = false; const calls = [];
  const f = new Function('S', 'upNextWindowReady', 'hideUpNextUi', 'showUpNext', '$', 'playingFileSeconds', 'armUpNextCountdown', 'UP_NEXT_COUNTDOWN_SECONDS',
    `${grabFrom(ui, 'upNextLeadSeconds')}\n${grabFrom(ui, 'maybeShowUpNext')}\nreturn maybeShowUpNext;`)(S, () => ready, () => { calls.push('hide'); S.upNextTimer = null; },
    () => { calls.push('show'); S.upNextShown = true; }, () => ({ paused: false }), () => 1320, () => calls.push('arm'), 10);
  f(600, 1320);
  assert.deepEqual([calls, S.upNextShown, S.upNextTimer], [['hide'], false, null]);
  f(601, 1320);
  assert.deepEqual(calls, ['hide'], 'hidden once');
  ready = true;
  f(1315, 1320);
  assert.deepEqual(calls, ['hide', 'show', 'arm']);
  // The last second of the file is not a rewind: the countdown that runs there must go on.
  ready = false; S.upNextTimer = 8;
  for (const t of [1319.9, 1320, 1321]) f(t, 1320);
  assert.deepEqual([calls, S.upNextShown, S.upNextTimer], [['hide', 'show', 'arm'], true, 8]);
  assert.ok(ui.includes('function hideUpNextUi()') && !/\bhideUpNext\(/.test(ui));
});

test('the page never calls a function it does not have (media keys, end of first setup)', () => {
  const ui = webSrc();
  for (const gone of ['hideUpNext', 'seekBy', 'loadHome']) assert.ok(!new RegExp(`(^|[^.\\w])${gone}\\(`, 'm').test(ui), gone);
  for (const used of ['nudgeSeek', 'loadRows', 'hideUpNextUi']) assert.match(ui, new RegExp(`function ${used}\\(`));
  assert.match(ui, /if \(isLive\) zapChannel\(1\);\s*else nudgeSeek\(30\);/);
  assert.match(ui, /if \(isLive\) zapChannel\(-1\);\s*else nudgeSeek\(-10\);/);
});
