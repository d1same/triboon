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

test('Coming Soon: server-flagged unreleased movies, theater HC/DCPRip bootlegs, trailers, dead 0-seed spam, and Cyrillic prefix hijacks never appear playable', () => {
  const movieComingSoonInfo = loadComingSoonHelper();
  const { isCamCandidate, scoreRelease, sourceDrawerCandidates, notTheMovie } = require('../server/scoring');
  const { parseWantedTitle, releaseQualifies } = require('../server/pipeline');

  // Server unreleased flag works even before detail.release_date loads
  const srvUnrel = movieComingSoonInfo(null, { unreleased: true, releaseDate: '2026-12-18' }, '2026-12-02');
  assert.strictEqual(srvUnrel.comingSoon, true);
  assert.strictEqual(srvUnrel.label, 'Coming Soon · 2026-12-18');

  // Theater bootlegs & HC rips (e.g. Focker In-Law HC DCPRip) are flagged as CAM and hidden
  for (const bad of [
    'FOCKER-IN-LAW (2026) 1080p HC DCPRip AAC5 1 [Ukr Dub]',
    'FOCKER-IN-LAW (2026) HC DCPRip AAC5 1 [Ukr Dub]',
    'Movie.2026.1080p.HDTC.x264-GRP',
    'Movie.2026.720p.PreDVD.AAC-GRP',
    'Movie.2026.DVDSCR.x264-GRP',
    'Movie.2026.CAMRip.1080p-GRP',
    'Movie.2026.Workprint.1080p.x264',
    'Movie.2026.1080p.HC.AAC.x264-GRP',
  ]) {
    assert.strictEqual(isCamCandidate({ name: bad }), true, `expected CAM/bootleg: ${bad}`);
  }
  // Trailing -HC release group and .ts file extension must NOT false-match as CAM
  assert.strictEqual(isCamCandidate({ name: 'Movie.2026.1080p.WEB-DL.HEVC-HC' }), false);
  assert.strictEqual(isCamCandidate({ name: 'Movie.2026.1080p.WEB-DL.H264-FLUX.ts' }), false);

  // [Ukr Dub] and [Esp] are penalized as foreign-dub, while English+French+Spanish keeps English multi-audio
  const ukrBootleg = scoreRelease({ name: 'FOCKER-IN-LAW (2026) 1080p HC DCPRip AAC5 1 [Ukr Dub]' }, { wantedYear: 2026 });
  assert.ok(ukrBootleg.reasons.some((r) => /source cam/.test(r)));
  assert.ok(ukrBootleg.reasons.some((r) => /foreign-dub/.test(r)));
  const espOnly = scoreRelease({ name: 'Movie 2026 [Bluray 1080p][Esp]' }, { wantedYear: 2026 });
  assert.ok(espOnly.reasons.some((r) => /foreign-dub/.test(r)));
  const multiEng = scoreRelease({ name: 'The Odyssey (2026) (2160p UHD BluRay x265 10bit English French Spanish)' }, { wantedYear: 2026 });
  assert.ok(!multiEng.reasons.some((r) => /foreign-dub/.test(r)));
  assert.ok(multiEng.reasons.some((r) => /preferred-dual-audio/.test(r)));

  // Post-title trailers/teasers are rejected without false-flagging "Trailer Park Boys"
  assert.strictEqual(notTheMovie('Avengers Doomsday 2026 Official Trailer 4K', 'Avengers Doomsday 2026'), 'trailer');
  assert.strictEqual(notTheMovie('Focker In Law 2026 Teaser 1080p', 'Focker In Law 2026'), 'trailer');
  assert.strictEqual(notTheMovie('Trailer Park Boys S01E01 1080p WEB-DL', 'Trailer Park Boys S01E01'), null);

  // Dead 0-seeder uncached public torrent spam is disqualified & hidden from Sources drawer
  const deadSpam = {
    name: 'Avengers Doomsday (2026) 1080p AMZN WEB-DL DDP5 1 H 264-FLUX',
    sourceKind: 'debrid',
    builtInSource: 'knaben',
    cached: false,
    seeders: 0,
    sizeBytes: 1.2e9,
  };
  const scoredSpam = { ...deadSpam, ...scoreRelease(deadSpam, { wantedYear: 2026 }) };
  assert.ok(scoredSpam.score <= -50000);
  assert.strictEqual(sourceDrawerCandidates([scoredSpam], { hideCam: true }).length, 0);

  // Cached 0-seeder or live-seeded torrent stays visible
  const cachedCopy = { ...deadSpam, cached: true };
  const scoredCached = { ...cachedCopy, ...scoreRelease(cachedCopy, { wantedYear: 2026 }) };
  assert.ok(scoredCached.score > 0);
  assert.strictEqual(sourceDrawerCandidates([scoredCached], { hideCam: true }).length, 1);

  // Cyrillic/non-Latin leading title prefixes must NOT get stripped and hijack English titles
  const wantedAvengers = parseWantedTitle('Avengers Doomsday 2026');
  wantedAvengers.movie = true;
  assert.strictEqual(
    releaseQualifies({ name: 'Мстители Судный День [Avengers Doomsday] (2026)' }, wantedAvengers, { q: 'Avengers Doomsday 2026' }),
    false,
    'Cyrillic-prefixed torrent must not hijack anchored Latin movie matching',
  );
  // Accented Latin titles still fold and match cleanly
  const wantedShogun = parseWantedTitle('Shōgun S01E01');
  assert.strictEqual(
    releaseQualifies({ name: 'Shogun.2024.S01E01.1080p.WEB-DL.H264-FLUX' }, wantedShogun, { q: 'Shogun S01E01' }),
    true,
  );
});
