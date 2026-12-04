'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {
  classify,
  cleanTitle,
  recordFinish,
  recordPlayTime,
  removeFinish,
  summarize,
  summarizeEvents,
  countWatched,
  DEDUPE_MS,
  finishStreak,
} = require('../server/watch-stats');
const { bootServer, setupAdmin, httpJson } = require('./helpers');

function memStore(init = {}) {
  const tables = { watchStats: { users: {} }, watch: {}, ...init };
  return {
    read(t, fb) { return tables[t] || fb; },
    update(t, fb, fn) { tables[t] = fn(tables[t] || structuredClone(fb)); return tables[t]; },
    tables,
  };
}

test('classify keeps movies and episodes, skips live music and bare shows', () => {
  assert.deepStrictEqual(classify('tmdb:movie:550', {}), { kind: 'movie', showKey: null });
  assert.deepStrictEqual(classify('tmdb:tv:1399:s1e1', {}), { kind: 'episode', showKey: 'tmdb:tv:1399' });
  assert.strictEqual(classify('live:12', { type: 'live' }), null);
  assert.strictEqual(classify('ytm:dQw4w9WgXcQ', { type: 'music' }), null);
  assert.strictEqual(classify('tmdb:tv:1399', { type: 'tv' }), null);
  assert.strictEqual(classify('audible:book1', { type: 'audiobook' }), null);
  assert.strictEqual(classify('audiobook:B012345678', {}), null);
  assert.strictEqual(cleanTitle('The Office — S07E11 · Classy Christmas', 'episode'), 'The Office');
  assert.strictEqual(cleanTitle('Ostokhan Sooz · S01E02', 'episode'), 'Ostokhan Sooz');
  assert.strictEqual(cleanTitle('Se7en', 'movie'), 'Se7en');
});

test('summarizeEvents counts unique titles and hours in the range', () => {
  const now = Date.parse('2026-08-20T21:00:00-04:00');
  const events = [
    { at: now - 3600000, key: 'tmdb:movie:1', kind: 'movie', duration: 7200, title: 'Dune' },
    { at: now - 1800000, key: 'tmdb:tv:9:s1e1', kind: 'episode', showKey: 'tmdb:tv:9', duration: 1800, title: 'The Boys' },
    { at: now - 8 * 86400000, key: 'tmdb:movie:2', kind: 'movie', duration: 5400, title: 'Old' },
  ];
  const week = summarizeEvents(events, 'week', now);
  assert.strictEqual(week.movies, 1);
  assert.strictEqual(week.episodes, 1);
  assert.strictEqual(week.shows, 1);
  assert.strictEqual(week.hours, 2.5);
  assert.strictEqual(week.peakHour, new Date(now - 3600000).getHours());
  assert.strictEqual(week.weekday, 2);
  assert.strictEqual(week.weekend, 0);
  assert.strictEqual(week.recent[0].title, 'The Boys');
  assert.strictEqual(week.top[0].title, 'Dune');
  const all = summarizeEvents(events, 'all', now);
  assert.strictEqual(all.movies, 2);
});

test('finishStreak counts consecutive local days and keeps yesterday as grace', () => {
  const now = Date.parse('2026-08-20T10:00:00-04:00');
  const day = 86400000;
  assert.strictEqual(finishStreak([], now), 0);
  assert.strictEqual(finishStreak([{ at: now - 3 * day }], now), 0);
  assert.strictEqual(finishStreak([
    { at: now - day },
    { at: now - 2 * day },
    { at: now - 3 * day },
  ], now), 3);
  assert.strictEqual(finishStreak([{ at: now }, { at: now - day }], now), 2);
});

test('recordFinish dedupes the same title within 6 hours and isolates users', () => {
  const store = memStore();
  const t0 = Date.parse('2026-08-20T21:00:00Z');
  recordFinish(store, { userId: 'u1', key: 'tmdb:movie:1', meta: { title: 'Dune' }, duration: 7200, at: t0 });
  recordFinish(store, { userId: 'u1', key: 'tmdb:movie:1', meta: { title: 'Dune' }, duration: 7200, at: t0 + 1000 });
  recordFinish(store, { userId: 'u2', key: 'tmdb:movie:1', meta: { title: 'Dune' }, duration: 3600, at: t0 });
  assert.strictEqual(store.tables.watchStats.users.u1.events.length, 1);
  assert.strictEqual(store.tables.watchStats.users.u2.events.length, 1);
  recordFinish(store, {
    userId: 'u1', key: 'tmdb:movie:1', meta: { title: 'Dune' }, duration: 7200, at: t0 + DEDUPE_MS + 1,
  });
  assert.strictEqual(store.tables.watchStats.users.u1.events.length, 2);
});

test('recordFinish ignores live and music keys', () => {
  const store = memStore();
  assert.strictEqual(recordFinish(store, { userId: 'u1', key: 'live:3', meta: { type: 'live' } }), false);
  assert.strictEqual(recordFinish(store, { userId: 'u1', key: 'ytm:abc', meta: { type: 'music' } }), false);
  assert.deepStrictEqual(store.tables.watchStats.users, {});
});

test('play time adds hours without counting a finish, and finish does not add runtime', () => {
  const store = memStore();
  const t0 = Date.parse('2026-08-22T21:00:00Z');
  recordPlayTime(store, {
    userId: 'u1', key: 'tmdb:movie:1', meta: { title: 'Dune' }, playedSeconds: 1200, at: t0,
  });
  const mid = summarize(store, 'u1', 'week', t0 + 1000);
  assert.strictEqual(mid.hours, 0.3);
  assert.strictEqual(mid.movies, 0);
  assert.strictEqual(mid.eventCount, 0);
  assert.strictEqual(mid.streak, 0);
  recordFinish(store, {
    userId: 'u1', key: 'tmdb:movie:1', meta: { title: 'Dune' }, duration: 7200, at: t0 + 2000,
  });
  recordPlayTime(store, {
    userId: 'u1', key: 'tmdb:movie:1', meta: { title: 'Dune' }, playedSeconds: 600, at: t0 + 3000,
  });
  const done = summarize(store, 'u1', 'week', t0 + 4000);
  assert.strictEqual(done.movies, 1);
  assert.strictEqual(done.hours, 0.5, 'half then the rest is 30 minutes, not half plus the full 2 hours');
  assert.strictEqual(done.eventCount, 1);
  assert.strictEqual(done.streak, 1);
  assert.strictEqual(store.tables.watchStats.users.u1.events.filter((e) => e.source === 'play').length, 1,
    'play flushes for the same title within 15 minutes merge');
});

test('recordPlayTime ignores live and music keys', () => {
  const store = memStore();
  assert.strictEqual(recordPlayTime(store, { userId: 'u1', key: 'live:3', meta: { type: 'live' }, playedSeconds: 60 }), false);
  assert.deepStrictEqual(store.tables.watchStats.users, {});
});

test('all-time counts can use existing watched rows when the ledger is empty', () => {
  const store = memStore({
    watch: {
      'u1:default:tmdb:movie:7': { watched: true, duration: 5400, meta: { title: 'Seven' }, updatedAt: 1 },
      'u1:kids:tmdb:tv:2:s1e1': { watched: true, duration: 1200, meta: { title: 'Pilot', type: 'episode' }, updatedAt: 2 },
      'u2:default:tmdb:movie:7': { watched: true, duration: 5400, meta: { title: 'Seven' }, updatedAt: 3 },
    },
  });
  const mine = summarize(store, 'u1', 'all');
  assert.strictEqual(mine.movies, 1);
  assert.strictEqual(mine.episodes, 1);
  assert.strictEqual(mine.hours, 0, 'legacy rows do not invent hours');
  assert.strictEqual(mine.ledgerEmpty, true);
  const other = summarize(store, 'u2', 'all');
  assert.strictEqual(other.movies, 1);
  assert.strictEqual(other.episodes, 0);
});

test('GET /api/watch-stats is per-account and records a local finish', async () => {
  const srv = await bootServer();
  try {
    const admin = await setupAdmin(srv.port);
    const inv = await httpJson(srv.port, 'POST', '/api/invites', { policy: {} }, admin);
    const joined = await httpJson(srv.port, 'POST', '/api/invite/accept', {
      token: inv.json.token, name: 'guest', password: 'guest-pass1',
    });
    const guest = joined.json.token;

    const mark = await httpJson(srv.port, 'POST', '/api/watch', {
      key: 'tmdb:movie:550', watched: true, position: 7200, duration: 7200, meta: { title: 'Fight Club' },
    }, admin);
    assert.strictEqual(mark.status, 200);

    const live = await httpJson(srv.port, 'POST', '/api/watch', {
      key: 'live:1', watched: true, duration: 600, meta: { title: 'CNN', type: 'live' },
    }, admin);
    assert.strictEqual(live.status, 200);

    const again = await httpJson(srv.port, 'POST', '/api/watch', {
      key: 'tmdb:movie:550', watched: true, position: 7200, duration: 7200, meta: { title: 'Fight Club' },
    }, admin);
    assert.strictEqual(again.status, 200);

    const mine = await httpJson(srv.port, 'GET', '/api/watch-stats?range=week', null, admin);
    assert.strictEqual(mine.status, 200);
    assert.strictEqual(mine.json.movies, 1);
    assert.strictEqual(mine.json.hours, 0, 'mark-watched does not invent play hours');
    assert.strictEqual(mine.json.eventCount, 1);
    assert.ok(mine.json.top.some((t) => t.title === 'Fight Club'));

    const played = await httpJson(srv.port, 'POST', '/api/watch', {
      key: 'tmdb:movie:550', position: 1800, duration: 7200, playedSeconds: 1200, meta: { title: 'Fight Club' },
    }, admin);
    assert.strictEqual(played.status, 200);
    const afterPlay = await httpJson(srv.port, 'GET', '/api/watch-stats?range=week', null, admin);
    assert.strictEqual(afterPlay.json.movies, 1);
    assert.strictEqual(afterPlay.json.hours, 0.3);

    const theirs = await httpJson(srv.port, 'GET', '/api/watch-stats?range=week', null, guest);
    assert.strictEqual(theirs.status, 200);
    assert.strictEqual(theirs.json.movies, 0);
    assert.strictEqual(theirs.json.eventCount, 0);
    assert.strictEqual(theirs.json.ledgerEmpty, true);

    const guestId = joined.json.user.id;
    const adminMe = await httpJson(srv.port, 'GET', '/api/me', null, admin);
    assert.strictEqual(adminMe.status, 200);
    const asAdmin = await httpJson(srv.port, 'GET', `/api/watch-stats?range=week&user=${guestId}`, null, admin);
    assert.strictEqual(asAdmin.status, 200);
    assert.strictEqual(asAdmin.json.movies, 0, 'admin peeking a guest sees that guest’s empty ledger');
    const forbidden = await httpJson(srv.port, 'GET', `/api/watch-stats?range=week&user=${adminMe.json.id}`, null, guest);
    assert.strictEqual(forbidden.status, 403);
    const missing = await httpJson(srv.port, 'GET', '/api/watch-stats?range=week&user=no-such-user', null, admin);
    assert.strictEqual(missing.status, 404);
  } finally {
    await srv.shutdown();
  }
});

test('Just finished deduplicates shows, cleans episode titles, respects viewer tz, and countWatched deduplicates profiles', () => {
  const t0 = Date.parse('2026-08-21T01:30:00Z'); // 9:30 PM EDT (UTC-4, Thursday) / 1:30 AM UTC (Friday)
  const tPrev = Date.parse('2026-08-20T01:30:00Z'); // 9:30 PM EDT Wednesday
  const events = [
    { at: tPrev, key: 'tmdb:movie:1', kind: 'movie', title: 'Dune', poster: 'https://image.tmdb.org/t/p/w342/dune.jpg', source: 'finish' },
    { at: t0 - 60000, key: 'tmdb:tv:2316:s7e11', kind: 'episode', showKey: 'tmdb:tv:2316', title: 'The Office — S07E11 · Classy Christmas', poster: 'https://image.tmdb.org/t/p/w342/office.jpg', source: 'finish' },
    { at: t0, key: 'tmdb:tv:2316:s7e12', kind: 'episode', showKey: 'tmdb:tv:2316', title: 'The Office — S07E12 · Ultimatum', poster: '', source: 'finish' },
  ];
  // Viewer in EDT (getTimezoneOffset() === 240): 01:30Z is 21:00 local (9pm) on Thursday/Wednesday.
  const edt = summarizeEvents(events, 'week', t0 + 60000, 240);
  assert.strictEqual(edt.peakHour, 21, 'viewer timezone shifts UTC 01:30 back to 9pm local');
  assert.strictEqual(edt.streak, 2, 'consecutive viewer local days count as a 2-day streak');
  assert.strictEqual(edt.episodes, 2);
  assert.strictEqual(edt.shows, 1);
  assert.strictEqual(edt.recent.length, 2, 'Just finished deduplicates episodes of the same show onto one card');
  assert.strictEqual(edt.recent[0].title, 'The Office', 'Just finished strips episode suffix from legacy show title');
  assert.strictEqual(edt.recent[0].poster, 'https://image.tmdb.org/t/p/w342/office.jpg', 'inherits show poster when latest episode omitted it');
  assert.strictEqual(edt.recent[1].title, 'Dune');
  assert.strictEqual(edt.top[0].title, 'The Office', 'Most completed uses clean show title, not last episode string');
  assert.strictEqual(edt.top[0].count, 2);

  // Multi-profile countWatched deduplication + no raw-key title clobber.
  const all = countWatched({
    'u1:default:tmdb:movie:550': { watched: true, duration: 7200, meta: { title: 'Fight Club' }, updatedAt: 10 },
    'u1:kids:tmdb:movie:550': { watched: true, duration: 7200, meta: {}, updatedAt: 20 },
    'u1:default:tmdb:tv:2316:s1e1': { watched: true, duration: 1300, meta: { title: 'The Office — S01E01 · Pilot' }, updatedAt: 15 },
    'u1:kids:tmdb:tv:2316:s1e1': { watched: true, duration: 1300, meta: {}, updatedAt: 25 },
  }, 'u1');
  assert.strictEqual(all.movies, 1);
  assert.strictEqual(all.episodes, 1);
  const fc = all.top.find((t) => t.key === 'tmdb:movie:550');
  const off = all.top.find((t) => t.key === 'tmdb:tv:2316');
  assert.strictEqual(fc.count, 1, 'same movie watched on two profiles counts once in countWatched');
  assert.strictEqual(fc.title, 'Fight Club', 'empty meta on second profile never clobbers real title with raw key');
  assert.strictEqual(off.count, 1, 'same episode watched on two profiles counts once in countWatched');
  assert.strictEqual(off.title, 'The Office', 'episode suffix stripped in countWatched');
});

test('unwatch clears watch row + Dashboard finish (unless another profile still watched), preserves hours, resolves tmdb-cache posters, and userDelete cleans watchStats + activityHistory', async () => {
  const srv = await bootServer();
  try {
    const admin = await setupAdmin(srv.port);
    const adminMe = await httpJson(srv.port, 'GET', '/api/me', null, admin);
    const adminId = adminMe.json.id;

    // Seed tmdb-cache so a mark-watched without poster still renders a real cover in Just finished.
    const cache = srv.store.read('tmdb-cache', {});
    cache['/movie/603?append_to_response=videos,credits'] = { at: Date.now(), data: { poster_path: '/matrix.jpg' } };
    srv.store.write('tmdb-cache', cache);

    // Play + finish The Matrix (no poster in payload, plus a Trakt-imported watched row test).
    await httpJson(srv.port, 'POST', '/api/watch', {
      key: 'tmdb:movie:603', watched: true, position: 7200, duration: 7200, playedSeconds: 1800,
      meta: { title: 'The Matrix' },
    }, admin);
    const beforeUnwatch = await httpJson(srv.port, 'GET', '/api/watch-stats?range=week&tz=300', null, admin);
    assert.strictEqual(beforeUnwatch.json.movies, 1);
    assert.strictEqual(beforeUnwatch.json.hours, 0.5);
    assert.strictEqual(beforeUnwatch.json.recent[0].poster, 'https://image.tmdb.org/t/p/w342/matrix.jpg',
      'Just finished falls back to tmdb-cache poster when watch/stats row lacks one');

    // Inject a Trakt pct on the row, then unwatch via Detail path (watched:false, unwatch:true).
    srv.store.update('watch', {}, (all) => {
      const k = `${adminId}:default:tmdb:movie:603`;
      if (all[k]) { all[k].traktPct = 45; all[k].fromTrakt = true; }
      return all;
    });
    await httpJson(srv.port, 'POST', '/api/watch', {
      key: 'tmdb:movie:603', watched: false, unwatch: true, position: 0, duration: 7200, meta: { title: 'The Matrix' },
    }, admin);
    const watchAfter = await httpJson(srv.port, 'GET', '/api/watch', null, admin);
    assert.strictEqual(watchAfter.json.some((r) => r.key === 'tmdb:movie:603'), false,
      'single-item unwatch deletes watch row cleanly without ghost row or resurrected traktPct');
    const afterUnwatch = await httpJson(srv.port, 'GET', '/api/watch-stats?range=week', null, admin);
    assert.strictEqual(afterUnwatch.json.movies, 0, 'unwatch clears Dashboard movie finish');
    assert.strictEqual(afterUnwatch.json.recent.length, 0, 'unwatch removes item from Just finished');
    assert.strictEqual(afterUnwatch.json.hours, 0.5, 'unwatch keeps genuine played hours intact');

    // Multi-profile unwatch: if profile A still has it watched, unwatching on profile B preserves account finish.
    await httpJson(srv.port, 'POST', '/api/watch', {
      key: 'tmdb:movie:550', profile: 'p1', watched: true, position: 7200, duration: 7200, meta: { title: 'Fight Club' },
    }, admin);
    await httpJson(srv.port, 'POST', '/api/watch', {
      key: 'tmdb:movie:550', profile: 'p2', watched: true, position: 7200, duration: 7200, meta: { title: 'Fight Club' },
    }, admin);
    await httpJson(srv.port, 'POST', '/api/watch', {
      key: 'tmdb:movie:550', profile: 'p2', watched: false, unwatch: true, position: 0, duration: 7200, meta: { title: 'Fight Club' },
    }, admin);
    const stillThere = await httpJson(srv.port, 'GET', '/api/watch-stats?range=week', null, admin);
    assert.strictEqual(stillThere.json.movies, 1, 'unwatching on one profile keeps finish while another profile still watched it');

    // Bulk mark + bulk unwatch removes season finishes cleanly.
    await httpJson(srv.port, 'POST', '/api/watch/bulk', {
      watched: true,
      items: [
        { key: 'tmdb:tv:1399:s1e1', meta: { title: 'Game of Thrones', type: 'episode' } },
        { key: 'tmdb:tv:1399:s1e2', meta: { title: 'Game of Thrones', type: 'episode' } },
      ],
    }, admin);
    const afterBulk = await httpJson(srv.port, 'GET', '/api/watch-stats?range=week', null, admin);
    assert.strictEqual(afterBulk.json.episodes, 2);
    await httpJson(srv.port, 'POST', '/api/watch/bulk', {
      watched: false,
      items: [
        { key: 'tmdb:tv:1399:s1e1' },
        { key: 'tmdb:tv:1399:s1e2' },
      ],
    }, admin);
    const afterBulkUnwatch = await httpJson(srv.port, 'GET', '/api/watch-stats?range=week', null, admin);
    assert.strictEqual(afterBulkUnwatch.json.episodes, 0, 'bulk unwatch removes season episode finishes from Dashboard');

    // Trakt-imported watched movie: finishing it locally records in watchStats once.
    srv.store.update('watch', {}, (all) => {
      all[`${adminId}:default:tmdb:movie:155`] = {
        position: 0, duration: 0, watched: true, fromTrakt: true,
        meta: { title: 'The Dark Knight', type: 'movie' }, updatedAt: Date.now() - 1000,
      };
      return all;
    });
    await httpJson(srv.port, 'POST', '/api/watch', {
      key: 'tmdb:movie:155', watched: true, position: 9000, duration: 9120, playedSeconds: 600,
      meta: { title: 'The Dark Knight', type: 'movie' },
    }, admin);
    const afterTraktFinish = await httpJson(srv.port, 'GET', '/api/watch-stats?range=week', null, admin);
    assert.ok(afterTraktFinish.json.recent.some((r) => r.key === 'tmdb:movie:155'),
      'finishing a previously Trakt-imported watched title still records in Dashboard');

    // userDelete cleans both watchStats and activityHistory for the deleted user.
    const inv = await httpJson(srv.port, 'POST', '/api/invites', { policy: {} }, admin);
    const joined = await httpJson(srv.port, 'POST', '/api/invite/accept', {
      token: inv.json.token, name: 'tempuser', password: 'temp-pass1',
    });
    const tempTok = joined.json.token;
    const tempId = joined.json.user.id;
    await httpJson(srv.port, 'POST', '/api/watch', {
      key: 'tmdb:movie:603', watched: true, position: 7200, duration: 7200, meta: { title: 'The Matrix' },
    }, tempTok);
    await httpJson(srv.port, 'POST', '/api/activity', {
      sessionId: 'temp-sess-1', state: 'watching', key: 'tmdb:movie:603', type: 'movie', title: 'The Matrix', position: 60, duration: 7200,
    }, tempTok);
    const del = await httpJson(srv.port, 'DELETE', `/api/users/${tempId}`, null, admin);
    assert.strictEqual(del.status, 200);
    const wsDoc = srv.store.read('watchStats', { users: {} });
    assert.strictEqual(wsDoc.users[tempId], undefined, 'userDelete removes watchStats for deleted account');
    const act = await httpJson(srv.port, 'GET', '/api/activity', null, admin);
    assert.strictEqual((act.json.history || []).some((r) => r.userId === tempId), false,
      'userDelete removes activityHistory rows for deleted account');
  } finally {
    await srv.shutdown();
  }
});

test('Dashboard & Watch History web UI contracts: revisit refresh, pause play-clock flush, cross-device deletion, and backup schema', () => {
  const ui = fs.readFileSync(path.join(__dirname, '..', 'web', 'index.html'), 'utf8');
  const backupSrc = fs.readFileSync(path.join(__dirname, '..', 'server', 'backup.js'), 'utf8');

  assert.match(ui, /function bumpPlayClock\(p = S\.playing\) \{[\s\S]{0,220}if \(p\._playTickAt\) \{[\s\S]{0,180}p\._playTickAt = vodClockShouldRun\(p\) \? now : 0;/,
    'bumpPlayClock flushes elapsed play seconds even after v.paused/nativePaused/castPaused flipped true');
  assert.match(ui, /if \(b\.classList\.contains\('on'\) && visible\) \{[\s\S]{0,200}if \(!isSrv && key === 'dash'\) loadWatchDashboard\(\);/,
    'reopening Settings on the already-active Dashboard tab refreshes Dashboard instead of returning stale DOM');
  assert.match(ui, /function trackWatchPost\(job\) \{\s*S\._dashCache = null;/,
    'any watch/finish/unwatch POST invalidates the 15s Dashboard cache');
  assert.match(ui, /for \(const \[k, loc\] of localBy\) \{\s*if \(loc && loc\._localAt > fetchStart && !merged\.some/,
    'loadWatchState only keeps mid-flight local writes and never resurrects rows deleted on another device');
  assert.match(ui, /if \(isSrv && key === 'users' && !S\.activityPayload\) refreshActivity\(\);/,
    'opening Users tab loads recent-playback activity so other users’ last-3-days covers paint immediately');
  assert.match(ui, /openLibraryDetailsFor\(mapped\)/,
    'clicking an unmatched local title in Just finished opens its library detail page instead of calling play()');
  assert.match(backupSrc, /\['activityHistory',\s*\{\s*rows:\s*\[\]\s*\}\]/,
    'backup.js uses the real activityHistory { rows: [] } schema');
  assert.match(backupSrc, /\['watchStats',\s*\{\s*users:\s*\{\}\s*\}\]/,
    'backup.js uses the real watchStats { users: {} } schema');
});
