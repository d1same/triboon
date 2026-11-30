'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'web/index.html'), 'utf8');

function loadComingSoonHelper() {
  const start = html.indexOf('function movieComingSoonInfo(');
  assert.ok(start > 0, 'movieComingSoonInfo helper exists in web/index.html');
  const end = html.indexOf('async function checkAvailability(', start);
  assert.ok(end > start, 'movieComingSoonInfo sits directly before checkAvailability');
  const src = html.slice(start, end);
  const ctx = vm.createContext({
    todayStr: () => '2026-11-30',
    fmtDate: (iso) => iso,
    Date,
    Number,
    String,
    RegExp,
  });
  vm.runInContext(src, ctx, { filename: 'movieComingSoonInfo.js' });
  return ctx.movieComingSoonInfo;
}

test('Coming Soon: theater-only CAM releases and newly released movies without home release show Coming Soon', () => {
  const movieComingSoonInfo = loadComingSoonHelper();

  // 1. Only theater CAMs found (camOnly)
  const camRes = movieComingSoonInfo({ release_date: '2026-11-10', status: 'Released' }, { camOnly: true }, '2026-11-30');
  assert.strictEqual(camRes.comingSoon, true);
  assert.strictEqual(camRes.label, 'Coming Soon');

  // 2. Future theatrical release date
  const futureRes = movieComingSoonInfo({ release_date: '2027-02-14', status: 'Post Production' }, {}, '2026-11-30');
  assert.strictEqual(futureRes.comingSoon, true);
  assert.strictEqual(futureRes.label, 'Coming Soon · 2027-02-14');
  assert.match(futureRes.toast, /2027-02-14/);

  // 3. Recent theatrical movie with scheduled Digital drop (type 4)
  const digitalSoon = movieComingSoonInfo({
    release_date: '2026-10-20',
    status: 'Released',
    release_dates: {
      results: [{ iso_3166_1: 'US', release_dates: [{ type: 3, release_date: '2026-10-20T00:00:00Z' }, { type: 4, release_date: '2026-12-18T00:00:00Z' }] }],
    },
  }, {}, '2026-11-30');
  assert.strictEqual(digitalSoon.comingSoon, true);
  assert.strictEqual(digitalSoon.label, 'Coming Soon · 2026-12-18');

  // 4. Recent theatrical movie (<=120 days) with no Digital/Physical release yet
  const recentTheater = movieComingSoonInfo({
    release_date: '2026-11-01',
    status: 'Released',
    release_dates: {
      results: [{ iso_3166_1: 'US', release_dates: [{ type: 3, release_date: '2026-11-01T00:00:00Z' }] }],
    },
  }, {}, '2026-11-30');
  assert.strictEqual(recentTheater.comingSoon, true);
  assert.strictEqual(recentTheater.label, 'Coming Soon');

  // 5. Older catalog movie (already had Digital release in 2022, even with a future 2027 Blu-ray reissue) -> honest Unavailable
  const oldMovie = movieComingSoonInfo({
    release_date: '2022-05-01',
    status: 'Released',
    release_dates: {
      results: [{ iso_3166_1: 'US', release_dates: [{ type: 4, release_date: '2022-07-15T00:00:00Z' }, { type: 5, release_date: '2027-01-10T00:00:00Z' }] }],
    },
  }, {}, '2026-11-30');
  assert.strictEqual(oldMovie.comingSoon, false);
  assert.strictEqual(oldMovie.label, 'Unavailable');

  // 6. Very old movie with no release_dates metadata -> honest Unavailable
  const ancient = movieComingSoonInfo({ release_date: '1999-03-31', status: 'Released' }, {}, '2026-11-30');
  assert.strictEqual(ancient.comingSoon, false);
  assert.strictEqual(ancient.label, 'Unavailable');
});

test('Coming Soon: web/index.html wires detail button, toast, Sources drawer, and resets comingSoon class', () => {
  assert.match(html, /\.btn\.unavail\.comingSoon\{/);
  assert.match(html, /const info = movieComingSoonInfo\(detail, r\);[\s\S]{0,200}\$\('dPlayLabel'\)\.textContent = info\.label;[\s\S]{0,200}playBtn\.classList\.toggle\('comingSoon', info\.comingSoon\);/);
  assert.match(html, /Coming soon — only cinema copies so far\./);
  assert.match(html, /playBtn\.classList\.remove\('comingSoon'\);/);
});
