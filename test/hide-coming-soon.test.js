'use strict';
// Settings > Display > Coming soon: a profile can hide titles it cannot watch at home yet.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const vm = require('node:vm');
const { bootServer, setupAdmin, httpJson } = require('./helpers');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'web/index.html'), 'utf8');
const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
const between = (src, start, end) => {
  const i = src.indexOf(start), j = src.indexOf(end, i);
  assert.ok(i >= 0 && j > i, start);
  return src.slice(i, j);
};

// id -> what TMDB says. `see` is whether a profile that hides coming-soon titles keeps the cover.
const MOVIES = {
  1: { see: true, title: 'Old', date: '1999-01-01', status: 'Released' },
  2: { see: false, title: 'Next month', date: day(30), status: 'Post Production' },
  3: { see: false, title: 'In cinemas', date: day(-20), status: 'Released', rel: [[3, day(-20)]] },
  4: { see: true, title: 'On digital', date: day(-60), status: 'Released', rel: [[3, day(-60)], [4, day(-5)]] },
  5: { see: false, title: 'Digital next week', date: day(-60), status: 'Released', rel: [[3, day(-60)], [4, day(7)]] },
  6: { see: true, title: 'No home date, long ago', date: day(-200), status: 'Released', rel: [[3, day(-200)]] },
  7: { see: false, title: 'No date, planned', date: '', status: 'In Production' },
  8: { see: true, title: 'No date, released', date: '', status: 'Released' },
  9: { see: true, title: 'TMDB down', date: day(-10), broken: true },
};
const SHOWS = {
  21: { see: true, title: 'Running', date: day(-400) },
  22: { see: false, title: 'Starts later', date: day(3) },
  23: { see: true, title: 'Started today', date: day(0) },
};
const VISIBLE = (set) => Object.keys(set).filter((id) => set[id].see).map(Number);
const movieRow = (id) => ({ id: +id, title: MOVIES[id].title, release_date: MOVIES[id].date, poster_path: `/${id}.jpg`, vote_count: 100, genre_ids: [18] });
const showRow = (id) => ({ id: +id, name: SHOWS[id].title, first_air_date: SHOWS[id].date, poster_path: `/${id}.jpg`, vote_count: 100, genre_ids: [18] });
const movieRows = () => Object.keys(MOVIES).map(movieRow);
const showRows = () => Object.keys(SHOWS).map(showRow);
const mixed = () => [...movieRows().map((r) => ({ ...r, media_type: 'movie' })), ...showRows().map((r) => ({ ...r, media_type: 'tv' }))];

async function rig(t) {
  const asked = [];
  const mock = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname.replace(/^\/3/, '');
    asked.push({ path: p, q: url.searchParams });
    const send = (body, code = 200) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    const page = (results) => send({ page: 1, total_pages: 5, total_results: 100, results });
    const one = /^\/movie\/(\d+)$/.exec(p);
    if (one && MOVIES[one[1]]) {
      const m = MOVIES[one[1]];
      if (m.broken) return send({ status_message: 'down' }, 500);
      return send({
        ...movieRow(one[1]), status: m.status,
        release_dates: { results: [{ iso_3166_1: 'US', release_dates: (m.rel || []).map(([type, release_date]) => ({ type, release_date: `${release_date}T00:00:00.000Z` })) }] },
        recommendations: { page: 1, results: movieRows() }, similar: { page: 1, results: movieRows() },
        videos: { results: [{ id: 'abc123', name: 'Trailer', site: 'YouTube', type: 'Trailer', key: 'k' }] },
        credits: { cast: [{ id: 2, name: 'Actor' }] },
      });
    }
    if (/^\/tv\/21$/.test(p)) return send({ ...showRow(21), status: 'Returning Series', recommendations: { results: showRows() } });
    if (/^\/person\/5$/.test(p)) return send({ id: 5, name: 'Actor', combined_credits: { cast: mixed(), crew: mixed() } });
    if (/combined_credits$/.test(p)) return send({ id: 5, cast: mixed(), crew: mixed() });
    if (/^\/collection\//.test(p)) return send({ id: 9, parts: movieRows() });
    if (/^\/movie\/\d+\/videos$/.test(p)) return send({ id: 1, results: [{ id: '7', name: 'Trailer', site: 'YouTube', type: 'Trailer', key: 'k' }] });
    if (/^\/genre\/movie/.test(p)) return send({ genres: [{ id: 2, name: 'Drama' }] });
    if (/^\/trending\/all/.test(p)) return page(mixed());
    if (/tv/.test(p)) return page(showRows());
    return page(movieRows());
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  t.after(() => mock.close());
  const app = await bootServer({ TMDB_BASE: `http://127.0.0.1:${mock.address().port}/3` });
  t.after(() => app.shutdown());
  const token = await setupAdmin(app.port);
  await httpJson(app.port, 'POST', '/api/settings', { tmdbKey: 'offline-fixture' }, token);
  const get = async (route, headers = {}) => {
    const r = await fetch(`http://127.0.0.1:${app.port}/api/tmdb/${route}`, { headers: { authorization: `Bearer ${token}`, ...headers } });
    return { status: r.status, cache: r.headers.get('cache-control') || '', json: await r.json() };
  };
  return { app, token, asked, get };
}
const ids = (rows) => rows.map((r) => r.id);

test('hide coming soon: every catalog list keeps only titles that can be watched at home', async (t) => {
  const { asked, get } = await rig(t);
  const all = Object.keys(MOVIES).map(Number), shows = Object.keys(SHOWS).map(Number);
  assert.deepStrictEqual(ids((await get('movie/popular')).json.results), all, 'an app that says nothing sees what it saw before');
  assert.ok(!asked.some((a) => /^\/movie\/\d+$/.test(a.path)), 'and costs no extra TMDB calls');

  const popular = await get('movie/popular?_rel=1');
  assert.deepStrictEqual(ids(popular.json.results), VISIBLE(MOVIES));
  assert.strictEqual(popular.json.total_pages, 5, 'paging still works');
  assert.ok(asked.every((a) => !a.q.has('_rel')), '_rel never reaches TMDB');
  const looked = asked.filter((a) => /^\/movie\/\d+$/.test(a.path)).map((a) => a.path);
  assert.ok(!looked.includes('/movie/1') && !looked.includes('/movie/2'), 'old and future films need no lookup');
  assert.deepStrictEqual(ids((await get('movie/popular?_rel=1&page=2')).json.results), VISIBLE(MOVIES));
  const again = asked.filter((a) => /^\/movie\/\d+$/.test(a.path) && a.path !== '/movie/9').length;
  assert.strictEqual(again, looked.filter((p) => p !== '/movie/9').length, 'answers are remembered');

  assert.deepStrictEqual(ids((await get('tv/popular?_rel=1')).json.results), VISIBLE(SHOWS));
  assert.deepStrictEqual(ids((await get('trending/all/day?_rel=1')).json.results), [...VISIBLE(MOVIES), ...VISIBLE(SHOWS)]);
  assert.deepStrictEqual(ids((await get('movie/upcoming?_rel=1')).json.results), VISIBLE(MOVIES));
  assert.deepStrictEqual(ids((await get('collection/9?_rel=1')).json.parts), VISIBLE(MOVIES));
  const person = (await get('person/5/combined_credits?_rel=1')).json;
  assert.deepStrictEqual(ids(person.cast), [...VISIBLE(MOVIES), ...VISIBLE(SHOWS)]);
  assert.deepStrictEqual(ids(person.crew), [...VISIBLE(MOVIES), ...VISIBLE(SHOWS)]);
  assert.deepStrictEqual(ids((await get('person/5?append_to_response=combined_credits&_rel=1')).json.combined_credits.cast), [...VISIBLE(MOVIES), ...VISIBLE(SHOWS)]);

  const detail = (await get('movie/3?append_to_response=recommendations,similar,videos,credits&_rel=1')).json;
  assert.strictEqual(detail.title, 'In cinemas', 'a coming-soon page itself still opens');
  assert.deepStrictEqual(ids(detail.recommendations.results), VISIBLE(MOVIES));
  assert.deepStrictEqual(ids(detail.similar.results), VISIBLE(MOVIES));
  assert.strictEqual(detail.videos.results.length, 1, 'trailers are not titles');
  assert.strictEqual(detail.credits.cast.length, 1, 'actors are not titles');
  assert.strictEqual((await get('movie/1/videos?_rel=1')).json.results.length, 1);
  assert.strictEqual((await get('genre/movie/list?_rel=1')).json.genres.length, 1);

  assert.deepStrictEqual(ids((await get('search/movie?query=Next&_rel=1')).json.results), all, 'search stays complete');
  assert.deepStrictEqual(ids((await get('search/multi?query=Next&_rel=1')).json.results), all);
  assert.deepStrictEqual(ids((await get('movie/popular?_rel=0')).json.results), all, 'the shared cached answer was not changed');
  assert.deepStrictEqual(ids((await get('tv/popular?_rel=0')).json.results), shows);
});

test('hide coming soon: discover asks TMDB for released titles, so pages stay full', async (t) => {
  const { asked, get } = await rig(t);
  const last = async (route) => { asked.length = 0; await get(route); return asked.find((a) => a.path.startsWith('/discover/')).q; };
  const today = day(0);
  assert.strictEqual((await last('discover/movie?sort_by=popularity.desc&_rel=1')).get('primary_release_date.lte'), today);
  assert.strictEqual((await last('discover/tv?sort_by=popularity.desc&_rel=1')).get('first_air_date.lte'), today);
  assert.strictEqual((await last('discover/movie?primary_release_date.lte=2010-12-31&_rel=1')).get('primary_release_date.lte'), '2010-12-31', 'an older decade keeps its own end');
  assert.strictEqual((await last(`discover/movie?primary_release_date.lte=${day(200)}&_rel=1`)).get('primary_release_date.lte'), today);
  assert.strictEqual((await last(`discover/movie?primary_release_date.lte=${day(200)}&_rel=0`)).get('primary_release_date.lte'), day(200));
});

test('hide coming soon: an app that does not know the setting follows the saved choice of its profile', async (t) => {
  const { app, token, get } = await rig(t);
  const all = Object.keys(MOVIES).map(Number);
  const user = app.store.read('users').list[0].id;
  app.store.update('users', {}, (u) => { u.list[0].profiles = [{ id: 'a', name: 'A', level: 4 }, { id: 'b', name: 'B', level: 4 }]; return u; });
  const saved = await httpJson(app.port, 'POST', '/api/me/prefs', { profile: 'a', prefs: { hideComingSoon: '1' } }, token);
  assert.strictEqual(saved.status, 200);
  assert.strictEqual(app.store.read('prefs')[`${user}:a`].hideComingSoon, '1', 'the choice is kept on the account');
  const a = await get('movie/popular?_pf=a');
  assert.deepStrictEqual(ids(a.json.results), VISIBLE(MOVIES));
  assert.match(a.cache, /no-store/, 'an answer that depends on a saved choice is not kept by the app');
  const b = await get('movie/popular?_pf=b');
  assert.deepStrictEqual(ids(b.json.results), all, 'other profiles are not touched');
  assert.doesNotMatch(b.cache, /no-store/);
  assert.deepStrictEqual(ids((await get('movie/popular?_pf=a&_rel=0')).json.results), all, 'what the app says wins');
  assert.deepStrictEqual(ids((await get('search/movie?query=Next&_pf=a')).json.results), all);
});

test('hide coming soon: a cover that is kept never opens a page that says Coming Soon', () => {
  const server = fs.readFileSync(path.join(root, 'server/index.js'), 'utf8');
  const rules = vm.createContext({ Date });
  vm.runInContext(between(server, 'const CINEMA_ONLY_DAYS', 'const releaseFactsCache') + between(server, 'const isoDaysAgo', 'async function releaseFactsFor('), rules);
  const page = vm.createContext({ todayStr: () => day(0), fmtDate: String });
  vm.runInContext(between(html, 'function movieComingSoonInfo(', 'async function checkAvailability('), page);
  let kept = 0, hidden = 0;
  for (const primary of ['', day(-400), day(-130), day(-119), day(-10), day(0), day(5)]) {
    for (const cinema of [null, day(-130), day(-30), day(4)]) for (const home of [null, day(-90), day(-1), day(0), day(6)]) for (const type of [4, 5]) {
      for (const status of ['Released', 'Post Production', 'In Production', '']) {
        const entries = [cinema && { type: 3, release_date: cinema }, home && { type, release_date: home }].filter(Boolean);
        const d = { release_date: primary, status, release_dates: { results: [{ iso_3166_1: 'US', release_dates: entries }] } };
        const hide = rules.factsAreComingSoon('movie', rules.releaseFactsFrom('movie', d));
        if (hide) hidden++; else kept++;
        const soon = page.movieComingSoonInfo(d, {}, day(0)).comingSoon;
        if (!hide) assert.ok(!soon, `kept but the page says Coming Soon: ${JSON.stringify(d)}`);
      }
    }
  }
  assert.ok(kept > 100 && hidden > 100, `${kept} kept, ${hidden} hidden`);
});

test('hide coming soon: the web setting is per profile, tells the server, and refreshes every cover list', async () => {
  const store = new Map(), urls = [], ran = [];
  const S = { profile: { id: 'p1' }, view: 'movies', pageCache: { x: 1 }, detailPageCache: { x: 1 }, detailRelatedCache: { x: 1 } };
  const ctx = vm.createContext({
    S, SCREENSAVER_TRENDING_STORE: 'ss',
    localStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) },
    syncProfilePrefsUp: () => ran.push('sync'), refreshCatalogLanguage: () => ran.push('home'),
    runBrowse: () => ran.push('browse'), runKidsBrowse: () => ran.push('kids'), toast: () => {}, syncChoiceButtons: () => {},
  });
  vm.runInContext(between(html, 'function profilePrefKey(name)', '// ---- per-profile preference sync')
    + between(html, 'function comingSoonPref()', 'function refreshCatalogLanguage()'), ctx);
  assert.strictEqual(ctx.comingSoonPref(), '', 'nothing saved: the server decides, and everything shows');
  ctx.saveComingSoonPref('show');
  assert.deepStrictEqual(ran, [], 'choosing what is already on does nothing');
  ctx.saveComingSoonPref('hide');
  assert.strictEqual(store.get('triboon.profile.p1.hideComingSoon'), '1');
  assert.deepStrictEqual(ran, ['sync', 'home', 'browse']);
  assert.deepStrictEqual([S.pageCache, S.detailPageCache, S.detailRelatedCache].map((o) => Object.keys(o).length), [0, 0, 0]);
  S.profile = { id: 'p2' };
  assert.strictEqual(ctx.comingSoonPref(), '', 'another profile keeps its own choice');
  S.profile = { id: 'p1' };
  ctx.saveComingSoonPref('bogus');
  assert.strictEqual(ctx.comingSoonPref(), 'hide');
  ctx.saveComingSoonPref('show');
  assert.strictEqual(store.get('triboon.profile.p1.hideComingSoon'), '0');

  const tag = between(html, '  // Hide coming soon: the server drops titles', "  if (opts.body && typeof opts.body !== 'string')");
  const tagger = (choice) => vm.runInNewContext(`(path, opts = {}) => { ${tag}; return path; }`, { comingSoonPref: () => choice });
  assert.strictEqual(tagger('hide')('/api/tmdb/movie/popular'), '/api/tmdb/movie/popular?_rel=1');
  assert.strictEqual(tagger('show')('/api/tmdb/movie/popular?page=2'), '/api/tmdb/movie/popular?page=2&_rel=0');
  assert.strictEqual(tagger('')('/api/tmdb/movie/popular'), '/api/tmdb/movie/popular');
  assert.strictEqual(tagger('hide')('/api/tmdb/search/multi?query=x'), '/api/tmdb/search/multi?query=x');
  assert.strictEqual(tagger('hide')('/api/watch'), '/api/watch');
  assert.match(html, /id="prefComingSoon" role="group" aria-labelledby="comingSoonLabel"/);
});

test('hide coming soon: Roku saves the choice on the profile and tags every catalog request except search', () => {
  const scene = fs.readFileSync(path.join(root, 'clients/roku/components/MainScene.brs'), 'utf8').replace(/\r/g, '');
  const utils = fs.readFileSync(path.join(root, 'clients/roku/source/TriboonUtils.brs'), 'utf8');
  const request = between(scene, 'sub apiRequest(', 'end sub');
  assert.match(request, /if m\.hideComingSoon <> "" and Left\(reqPath, 10\) = "\/api\/tmdb\/" and Left\(reqPath, 17\) <> "\/api\/tmdb\/search\/"[\s\S]+"_rel=" \+ m\.hideComingSoon[\s\S]+task\.url = m\.serverUrl \+ reqPath/);
  assert.strictEqual('/api/tmdb/'.length, 10);
  assert.strictEqual('/api/tmdb/search/'.length, 17);
  assert.strictEqual('save_coming_soon_'.length, 17);
  const toggle = between(scene, 'sub toggleComingSoon()', 'end sub');
  assert.match(toggle, /m\.searchTrendingCache = invalid/);
  assert.match(toggle, /apiRequest\(m\.comingSoonSaveTag, "POST", "\/api\/me\/prefs", \{ profile: m\.profileId, prefs: \{ hideComingSoon: choice \}/);
  assert.match(utils, /"hideComingSoon"\]/, 'the saved name keeps its capitals');
  assert.match(scene, /item\.actionId = "toggle_coming_soon"\s+toggleComingSoon\(\)/);
  assert.match(between(scene, 'sub fetchProfilePrefs()', 'end sub'), /m\.hideComingSoon = ""\s+if m\.comingSoonUnsaved\.DoesExist/, 'a new profile starts from the server\'s saved choice');
  assert.match(between(scene, 'sub clearUserSessionCaches()', 'end sub'), /m\.hideComingSoon = ""/);
});

test('hide coming soon: an empty Calendar says so on Roku, and a new choice survives a profile switch', () => {
  const scene = fs.readFileSync(path.join(root, 'clients/roku/components/MainScene.brs'), 'utf8').replace(/\r/g, '');
  const sub = (name) => scene.slice(scene.indexOf(`sub ${name}(`), scene.indexOf('\nend sub', scene.indexOf(`sub ${name}(`)));
  assert.match(sub('rebuildCalendarRows'), /else if not pendingRecommendations\("cal_tab_"\) and not pendingRecommendations\("cal_tv_"\)\n\s+m\.browseStatus\.text = "Nothing upcoming/);
  assert.doesNotMatch(sub('clearUserSessionCaches'), /m\.comingSoonUnsaved\s*=/);
});

test('hide coming soon: Apple TV rebuilds its API client and drops rows that were loading with the old choice', () => {
  const read = (p) => fs.readFileSync(path.join(root, 'clients/apple', p), 'utf8').replace(/\r/g, '');
  const state = read('Sources/tvOS/TVAppState.swift');
  assert.match(state, /var hideComingSoon: Bool\? \{ didSet \{ invalidateAPICache\(\) \} \}/);
  assert.match(state, /profileId: activeProfileId,\s+hideComingSoon: hideComingSoon/);
  const set = between(state, 'func setHideComingSoon(', '\n    }\n');
  assert.match(set, /comingSoonRevision &\+= 1[\s\S]+queueProfilePrefSync\(key: "hideComingSoon", value: hide \? "1" : "0"\)[\s\S]+refreshHome\(\)/);
  assert.match(state, /guard epoch == profileEpoch, requestedComingSoonRevision == comingSoonRevision, !Task\.isCancelled else \{ return \}/);
  assert.match(read('Sources/tvOS/TVHomeView.swift'), /setHideComingSoon\(true\)[\s\S]{0,120}hideComingSoon == true/);
});
