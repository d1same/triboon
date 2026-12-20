'use strict';
// Phase 2 golden corpus: TRaSH-style scoring, newznab fan-out, and the press-play pipeline
// with verdict cache + auto-advance. Mock indexer (newznab RSS over http) + mock NNTP.

const { test } = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { parseRelease, scoreRelease, rankReleases, isCamCandidate, camScoringEnabled, DEFAULT_SCORING_KEYWORDS, sourceDrawerCandidates } = require('../server/scoring');
const { parseNewznabRss, dedupe, fanout, searchIndexer, normTitle, clearIndexerCooldowns } = require('../server/newznab');
const { Store, VerdictCache, scrubOrphanTempDirs } = require('../server/store');
const {
  Pipeline, GATE_MS, nzbVerdictKey, releaseFingerprint, summarizeAttempts, stubFeatureReason, mountHasActivePlayback, mountNeedsUsenetShare,
  ACTIVE_PLAYBACK_GRACE_MS, allocateStreamConnections, classifyStreamNeed,
  streamNeedMbps, streamIsUhd, autoStreamCap, oneViewerOpenCap, cacheNeedWeight, playbackRamFraction, playbackCacheCapMb, preparedPeekSockets,
  parseWantedTitle, widenSearchQueries, widenSearchJobs,
} = require('../server/pipeline');

// One search job now also runs remux/size-desc/yearless extras. Play must still join that
// job — the hit count is 1 + extras, not 1, and a second Play must not add more.
function expectedIndexerHits(q, extra = {}) {
  return 1 + widenSearchJobs(q, parseWantedTitle(q), extra).length;
}
const { NntpPool, ProviderPool, TransferMeter, streamStartupNeedSlots } = require('../server/nntp');
const { NzbFileStream } = require('../server/vfs');
const { createMockNntp } = require('./mock-nntp');
const { encodePart } = require('../server/yenc');
const { seededPayload, writeRar4Store } = require('./archive-fixtures');

// ---------- scoring ----------
test('scoring: parses release attributes', () => {
  const a = parseRelease('Movie.2024.2160p.WEB-DL.DV.HDR10Plus.DDP5.1.Atmos.H.265-FLUX');
  assert.strictEqual(a.resolution, '2160p');
  assert.strictEqual(a.source, 'web-dl');
  assert.strictEqual(a.codec, 'hevc');
  assert.ok(a.features.includes('dovi') && a.features.includes('atmos'));
  assert.strictEqual(a.group, 'FLUX');
  assert.strictEqual(a.groupClass, 'trusted');
});

test('scoring: source tiers, group tiers, and junk penalties order sanely', () => {
  const ranked = rankReleases([
    { name: 'Movie.2024.1080p.WEBRip.x264-GalaxyRG', sizeBytes: 2e9 },
    { name: 'Movie.2024.1080p.BluRay.x264.DTS-FGT', sizeBytes: 9e9 },
    { name: 'Movie.2024.1080p.WEB-DL.DDP5.1.H.264-FLUX', sizeBytes: 6e9 },
    { name: 'Movie.2024.HDCAM.x264-QFX', sizeBytes: 2e9 },
    { name: 'Movie.2024.1080p.BluRay.x265-YTS', sizeBytes: 1.4e9 },
  ]);
  const names = ranked.map((r) => r.name);
  assert.ok(names.indexOf('Movie.2024.1080p.WEB-DL.DDP5.1.H.264-FLUX') < 2, 'trusted WEB-DL near top');
  assert.ok(names[names.length - 1].includes('HDCAM'), 'cam dead last');
  assert.ok(names.indexOf('Movie.2024.1080p.BluRay.x265-YTS') > names.indexOf('Movie.2024.1080p.BluRay.x264.DTS-FGT'),
    'LQ re-encode group below proper BluRay');
  assert.ok(ranked[0].reasons.length > 0, 'reasons are reported for transparency');
});

test('scoring: unknown resolution is neutral — not rejected for an SD-capped user, not boosted', () => {
  // A release with no resolution token must not be over-cap-penalized for a 480p user…
  const sd = rankReleases([
    { name: 'Old.Movie.1968.BluRay.x264-GRP', sizeBytes: 2e9 },          // unknown res
    { name: 'Old.Movie.1968.480p.DVDRip.x264-GRP', sizeBytes: 1e9 },     // known 480p
  ], { maxResolutionRank: 0 });
  assert.ok(sd.every((r) => r.score > -5000), 'no candidate disqualified by unknown resolution');
  // …and unknown must not outrank a known higher resolution purely from a phantom 720p default.
  const hd = rankReleases([
    { name: 'Show.S01E01.WEB-DL.H.264-NTb', sizeBytes: 3e9 },            // unknown res
    { name: 'Show.S01E01.1080p.WEB-DL.H.264-NTb', sizeBytes: 3e9 },      // known 1080p
  ], { maxResolutionRank: 4 });
  assert.ok(hd[0].name.includes('1080p'), 'known 1080p beats unknown-resolution sibling');
});

test('scoring: per-user cap — a 1080p-capped user never gets a 2160p pick', () => {
  const ranked = rankReleases([
    { name: 'Movie.2024.2160p.UHD.BluRay.REMUX.TrueHD.Atmos-FraMeSToR', sizeBytes: 60e9 },
    { name: 'Movie.2024.1080p.WEB-DL.DDP5.1.H.264-NTb', sizeBytes: 7e9 },
  ], { maxResolutionRank: 3 });
  assert.ok(ranked[0].name.includes('1080p'), 'source-fit beats transcoding');
  assert.ok(ranked[1].score < -5000, 'over-cap source is disqualified, not merely demoted');
});

test('scoring: explicit 1080p/4K picks choose the matching source class', () => {
  const releases = [
    { name: 'Movie.2024.2160p.WEB-DL.DDP5.1.HEVC-FLUX', sizeBytes: 30e9 },
    { name: 'Movie.2024.1080p.WEB-DL.DDP5.1.H.264-NTb', sizeBytes: 7e9 },
  ];
  // Press-play default: the lean 1080p WEB-DL wins (size shaping)…
  const auto = rankReleases(releases.map((r) => ({ ...r })), { maxResolutionRank: 4 });
  assert.ok(auto[0].name.includes('1080p'), 'default auto-pick favors the lean 1080p');
  // Explicit 1080p is a cap AND a preference: 4K must not win and then transcode.
  const hd = rankReleases(releases.map((r) => ({ ...r })), { maxResolutionRank: 3, preferResolutionRank: 3 });
  assert.ok(hd[0].name.includes('1080p'), '1080p selection leads with a 1080p source');
  assert.ok(hd[1].score < -5000, '1080p selection rejects 2160p sources');
  // …but the user explicitly tapping the 4K toggle must put 2160p first, 1080p as fallback.
  const picked = rankReleases(releases.map((r) => ({ ...r })), { maxResolutionRank: 4, preferResolutionRank: 4, exactResolutionRank: 4 });
  assert.ok(picked[0].name.includes('2160p'), '4K leads when explicitly selected');
  assert.ok(picked[1].score < -5000, '4K selection rejects 1080p fallback sources');
  // The preference NEVER overrides the cap — a 1080p-capped user asking for 4K still gets 1080p.
  const capped = rankReleases(releases.map((r) => ({ ...r })), { maxResolutionRank: 3, preferResolutionRank: 4 });
  assert.ok(capped[0].name.includes('1080p'), 'cap still wins over preference');
});

test('scoring: Atmos/TrueHD remuxes are preferred only for capable passthrough devices', () => {
  const releases = [
    { name: 'Movie.2024.2160p.UHD.BluRay.REMUX.TrueHD.Atmos.HEVC-FraMeSToR', sizeBytes: 20e9 },
    { name: 'Movie.2024.2160p.WEB-DL.DDP5.1.Atmos.HEVC-FLUX', sizeBytes: 15e9 },
  ];
  const plain = rankReleases(releases.map((r) => ({ ...r })), { maxResolutionRank: 4 });
  assert.ok(plain[0].name.includes('WEB-DL'), 'without passthrough, the safer DDP WEB-DL wins');
  const capable = rankReleases(releases.map((r) => ({ ...r })), {
    maxResolutionRank: 4,
    audioPassthrough: true,
    audioTrueHd: true,
  });
  assert.ok(capable[0].name.includes('REMUX.TrueHD.Atmos'), 'TrueHD passthrough devices can prefer the lossless Atmos remux');
  const budget = rankReleases(releases.map((r) => ({ ...r })), {
    maxResolutionRank: 4,
    lowPowerDevice: true,
    audioPassthrough: true,
    audioTrueHd: true,
  });
  assert.ok(budget[0].name.includes('WEB-DL'), 'budget devices stay conservative even if a broad passthrough flag appears');
});

test('scoring: AV1 4K is de-ranked on a device without an AV1 hardware decoder (Shield), but stays a fallback', () => {
  const releases = [
    { name: 'Movie.2022.2160p.UHD.BluRay.AV1.Opus-dAV1nci', sizeBytes: 15e9 },
    { name: 'Movie.2022.2160p.WEB-DL.DDP5.1.HEVC-FLUX', sizeBytes: 16e9 },
  ];
  // av1Hardware:false (Shield-class, no AV1 decoder) → the decodable HEVC 4K must win; AV1 would
  // software-decode and stutter ("plays fine, then buffers / falls back" on a few titles).
  const noAv1 = rankReleases(releases.map((r) => ({ ...r })), { maxResolutionRank: 4, av1Hardware: false });
  assert.ok(noAv1[0].name.includes('HEVC'), 'a no-AV1-HW device prefers the decodable HEVC 4K over AV1');
  const av1NoHw = noAv1.find((r) => /\bAV1\b/.test(r.name));
  assert.ok(av1NoHw && av1NoHw.score > -5000, 'AV1 stays above the playable cut (last-resort manual pick), not disqualified');
  // A device WITH AV1 hardware (or no claim) applies no such penalty.
  const withAv1 = rankReleases(releases.map((r) => ({ ...r })), { maxResolutionRank: 4, av1Hardware: true });
  const av1Hw = withAv1.find((r) => /\bAV1\b/.test(r.name));
  assert.ok(av1Hw.score > av1NoHw.score, 'AV1 is only de-ranked when the device lacks an AV1 hardware decoder');
});

test('scoring: a browser that said it cannot decode HEVC prefers the H.264 release, but HEVC stays playable (DEV-1)', () => {
  const releases = [
    { name: 'Movie.2022.2160p.WEB-DL.DDP5.1.x265-FLUX', sizeBytes: 16e9 },
    { name: 'Movie.2022.2160p.WEB-DL.DDP5.1.x264-FLUX', sizeBytes: 16e9 },
  ];
  const noHevc = rankReleases(releases.map((r) => ({ ...r })), { maxResolutionRank: 4, browserHevc: false });
  assert.ok(/x264/.test(noHevc[0].name), 'the H.264 release ranks first for a browser without HEVC');
  const hevc = noHevc.find((r) => /x265/.test(r.name));
  assert.ok(hevc && hevc.score > -5000, 'HEVC is a penalty, not a filter: an HEVC-only title still plays (via transcode)');
  assert.ok((hevc.reasons || []).some((x) => String(x).startsWith('browser-no-hevc')), 'the reason is visible in Sources');
  // No claim (native, Jellyfin, or a browser that decodes HEVC): no penalty.
  const noClaim = rankReleases(releases.map((r) => ({ ...r })), { maxResolutionRank: 4 });
  assert.ok(!(noClaim.find((r) => /x265/.test(r.name)).reasons || []).some((x) => String(x).startsWith('browser-no-hevc')));
  // A title-prepare job made for one must not be joined by the other.
  const pipeline = new Pipeline({ pool: () => null, verdicts: { get: () => null, set: () => {} }, mounts: new Map(), indexers: () => [] });
  assert.notStrictEqual(pipeline._prepareJobKey({ q: 'Movie 2022' }, { browserHevc: false }), pipeline._prepareJobKey({ q: 'Movie 2022' }, {}),
    'the prepare/warm-up key separates a no-HEVC browser from a client that decodes HEVC');
});

test('scoring: soundtracks, bonus discs and bare audio rips are disqualified outright', () => {
  // Both top names are the REAL releases that bit users: the soundtrack album auto-played
  // for a film with no video releases yet, and the bonus disc outranked the actual movie.
  const ranked = rankReleases([
    { name: 'John Williams - Disclosure Day (Original Motion Picture Soundtrack) FLAC 24bit', sizeBytes: 0.9e9 },
    { name: 'Inception 2010 Special Features 1080p BluRay REMUX DD 2.0 AVC-d3g', sizeBytes: 12e9 },
    { name: 'Movie.2024.Discography.MP3.320kbps', sizeBytes: 0.4e9 },
    { name: 'Inception.2010.1080p.BluRay.x264.DTS-FGT', sizeBytes: 9e9 },
    { name: 'Movie.2024.2160p.BluRay.REMUX.FLAC.7.1.x265-GROUP', sizeBytes: 14e9 }, // FLAC *audio track* in a real movie
  ], { maxResolutionRank: 4 });
  assert.ok(!/soundtrack|special features|discography/i.test(ranked[0].name), 'a real movie wins');
  for (const c of ranked) {
    const isJunk = /soundtrack|special features|discography/i.test(c.name);
    if (isJunk) assert.ok(c.score < -5000, `${c.name} below the playability cutoff (got ${c.score})`);
    else assert.ok(c.score > -5000, `${c.name} stays playable (got ${c.score})`);
  }
  const { notTheMovie, unstreamableContainer, scoreRelease } = require('../server/scoring');
  assert.strictEqual(notTheMovie('Movie.2160p.REMUX.FLAC.7.1.x265-G'), null, 'FLAC audio in a remux is fine');
  assert.strictEqual(notTheMovie('Artist - Album (2024) FLAC'), 'audio-only');
  assert.strictEqual(notTheMovie('Show.S01.Extras.Only.720p.WEB'), 'extras-disc');
  assert.strictEqual(unstreamableContainer('Mayday.2026.2160p.COMPLETE.UHD.BLURAY-GROUP'), 'full-disc',
    'largest complete discs are named before we waste a mount');
  assert.strictEqual(unstreamableContainer('Mayday.2026.2160p.UHD.BluRay.ISO-GROUP'), 'iso');
  assert.strictEqual(unstreamableContainer('Mayday.2026.2160p.UHD.BluRay.REMUX.MKV-GROUP'), null,
    'a remux is streamable even when the name also says BluRay');
  assert.ok(scoreRelease({ name: 'Mayday.2026.2160p.UHD.BluRay.ISO-GROUP', sizeBytes: 70e9 }).score < -5000,
    'an ISO is below the auto-play cutoff');
  assert.strictEqual(unstreamableContainer('The.Boys.S02.COMPLETE.1080p.BluRay.x264-FLUX'), null,
    'a COMPLETE season encode is not a disc image');
});

test('title verification: a file that names a different episode is skipped', () => {
  const { parseWantedTitle, releaseMatches } = require('../server/pipeline');
  const launch = parseWantedTitle('The Office S04E03');
  launch.year = 2005;
  launch.episodeTitle = 'Launch Party';
  launch.otherEpisodeTitles = ['Fun Run', 'Dunder Mifflin Infinity', 'Money', 'The Dundies', 'The List'];
  const wrong = 'The.Office.US.S04E03.Dunder.Mifflin.Infinity.Part.1.1080p.Extended.Cut.AMZN.WEB-DL.DDP5.1.H.264-FLUX';
  assert.ok(!releaseMatches(wrong, launch), 'S04E03 named Dunder Mifflin Infinity is not Launch Party');
  assert.ok(releaseMatches('The.Office.US.S04E03.Launch.Party.1080p.WEB-DL.x265', launch), 'the file that names Launch Party still plays');
  assert.ok(releaseMatches('The.Office.US.S04E03.1080p.AMZN.WEB-DL.DDP5.1.H.264-FLUX', launch), 'a file with no episode title still plays');
  assert.ok(releaseMatches('The.Office.US.S04E03.Money.In.The.Bank.1080p.WEB-DL', launch), 'a short episode title like Money is not trusted on its own');
  const dundies = parseWantedTitle('The Office S02E01');
  dundies.year = 2005;
  dundies.episodeTitle = 'The Dundies';
  dundies.otherEpisodeTitles = ['Sexual Harassment', 'Office Olympics', 'The Fire'];
  assert.ok(releaseMatches('The.Office.S02E01.The.Dundies.1080p.AMZN.WEB-DL', dundies), 'the named episode still matches');
  assert.ok(releaseMatches('The.Office.S02E01.2005.1080p.Amazon.WEB-DL.AVC.DDP.2.0-DBTV', dundies), 'a normal Office episode with no title in the name still plays');
  const bare = parseWantedTitle('The Office S04E03');
  bare.year = 2005;
  assert.ok(releaseMatches(wrong, bare), 'without a season title list the old number check is unchanged');
});

test('title verification: short titles match only releases that ARE that title', () => {
  // Real incident: pressing Play on "From" S01E01 streamed "Stranger Things Tales From 85"
  // — the old check accepted the title words ANYWHERE in the name, so every one-word title
  // ("From", "It", "Angel") matched countless other releases, and quality ranking then put
  // a 2160p Atmos wrong-show above the real 1080p one. All names below are real indexer hits.
  const { parseWantedTitle, releaseMatches } = require('../server/pipeline');
  const from = parseWantedTitle('from s01e01');
  for (const good of [
    'FROM.S01E01.Long.Days.Journey.Into.Night.1080p.AMZN.WEB-DL.DDP5.1.H.264-FLUX',
    'From.2022.S01E01.2160p.MGMP.WEB-DL.H.265.AAC-UBWEB',
    'FROM S01E01 Long Days Journey Into Night 1080p AMZN WEB-DL DDP5 1 H 264-FLUX',
  ]) assert.ok(releaseMatches(good, from), `accepts ${good}`);
  for (const bad of [
    'Stranger.Things.Tales.From.85.S01E01.Chapter.One.2160p.WEBRip.DDP.5.1.Atmos.DV.HDR10.x265-MarkIII',
    'Colin.from.Accounts.S01E01.1080p.DUAL.TV+.WEB-DL.x264.AAC-HdT',          // anchored: title ≠ first token
    'Splinter.Cell.Deathwatch.S01E01.Up.From.the.Grave.720p.WEBRip.x265-V3',  // "from" mid-episode-title
    'From.Dusk.Till.Dawn.S01E01.1080p.WEB-DL.DD5.1.H.264-NTb',                // boundary: plain word after title
    'From.Hong.Kong.to.Beijing.2023.S01E01.1080p.WEB-DL.H.264-UBWEB',
  ]) assert.ok(!releaseMatches(bad, from), `rejects ${bad}`);

  // Raw-subject wrappers (posting counter + quotes, site tags) sit in front of real releases on
  // some indexers; the anchored check used to throw those good FLUX/Kitsune copies away.
  const slow = parseWantedTitle('slow horses s04e01');
  for (const wrapped of [
    "[1 10] 'Slow.Horses.S04E01.Identity.Theft.1080p.ATVP.WEB-DL.DDP5.1.Atmos.H.264-FLUX.mkv'",
    '[01/26] "Slow.Horses.S04E01.Identity.Theft.1080p.ATVP.WEB-DL.DDP5.1.Atmos.H.264-GP-TV-NLsubs.par2"',
    'www.UIndex.org.-.Slow.Horses.S04E01.Identity.Theft.2160p.ATVP.WEB-DL.DDP5.1.DV.HDR.H.265-Kitsune',
    '[www.some-site.net] Slow.Horses.S04E01.1080p.WEB.H264-NTb',
  ]) assert.ok(releaseMatches(wrapped, slow), `accepts wrapped ${wrapped}`);
  // …but the wrapper strip must not loosen the anchor for genuinely different titles.
  assert.ok(!releaseMatches('[1 10] "Fast.Horses.S04E01.1080p.WEB-NTb"', slow));
  assert.ok(!releaseMatches('Dot.Com.2024.1080p.WEB-DL-GRP', parseWantedTitle('com 2024')), 'a title-looking domain word without www./brackets is left alone');

  // The year disambiguates one-word movie titles ("It").
  const it = parseWantedTitle('it 2017');
  assert.ok(releaseMatches('It.2017.1080p.BluRay.REMUX.AVC.DTS-HD.MA.TrueHD.7.1.Atmos-FGT', it));
  assert.ok(!releaseMatches('It.Chapter.Two.2019.2160p.UHD.BluRay.x265-TERMiNAL', it), 'sequel: wrong year + plain word after title');
  assert.ok(!releaseMatches('Power.Rangers.2017.2160p.UHD.BDRip.HEVC-MUSHR00M', it), 'same year, different film');

  // Real incident: a detail page restored from a link had no year yet, so Sources for the 2026 film
  // "Mayday" listed Mayday.S26E10 (the TV show) at score 735. The catalog media type alone must
  // keep SxxEyy releases out of a film request, year or not.
  const mayday = parseWantedTitle('mayday');
  assert.ok(releaseMatches('Mayday.S26E10.Mixed.Measures.2160p.CRAV.WEB-DL.DDP5.1.H.265-Kitsune', mayday), 'a bare title-only query is still permissive');
  mayday.movie = true;
  assert.ok(!releaseMatches('Mayday.S26E10.Mixed.Measures.2160p.CRAV.WEB-DL.DDP5.1.H.265-Kitsune', mayday), 'movie request rejects an episode');
  assert.ok(!releaseMatches('Mayday.26x10.720p.HDTV-GRP', mayday), 'movie request rejects NxMM too');
  assert.ok(releaseMatches('Mayday.2026.2160p.ATVP.WEB-DL.DDPA.5.1.DV.HDR.H.265-PiRaTeS', mayday), 'the film still matches');
  // Season packs (no episode token) and scene-music streams were the last stragglers in the drawer.
  const mayday26 = parseWantedTitle('mayday 2026');
  assert.ok(!releaseMatches('Mayday.S11.1080p.AMZN.WEB-DL.DD+2.0.H.264-playWEB', mayday26), 'season pack rejected for a film');
  assert.ok(!releaseMatches('Mayday.Season.12.1080p.WEB-DL-GRP', mayday26), 'spelled season pack rejected for a film');
  assert.ok(!releaseMatches('Mayday 2026-Klaudia Gawlas Live-STREAM-04-30-2026-CiN INT', mayday26), 'dashed US date + no video token = music');
  assert.ok(!releaseMatches('Mayday 2025-Klaudia Gawlas Live (Poland)-STREAM-11-10-2025-CiN INT', mayday26), 'year ±1 music stream rejected too');
  assert.ok(releaseMatches('Mayday.2026.1080p.BluRay.x264.AAC5.1-LAMA', mayday26));
  assert.ok(releaseMatches('The.Daily.Show.2026-04-30.1080p.WEB.h264-EDITH', parseWantedTitle('the daily show 2026')), 'YYYY-MM-DD dailies are video, untouched');
  assert.ok(releaseMatches('S1m0ne.2002.1080p.BluRay.x264-GRP', parseWantedTitle('s1m0ne 2002')), 'a title with an s+digit inside a word is not a season token');

  // Wide audit (2026-09-20) findings, one assertion each:
  // Accents: "Shōgun" tokenized as sh+gun and rejected every plain Shogun release.
  const shogun = parseWantedTitle('Shōgun s01e01');
  assert.deepStrictEqual(shogun.words, ['shogun']);
  assert.ok(releaseMatches('Shogun.2024.S01E01.Anjin.2160p.DSNP.WEB-DL.DDP5.1.HDR.H.265-NTb', shogun));
  assert.ok(releaseMatches('Shōgun.2024.S01E01.Anjin.1080p.WEB.h264-EDITH', shogun), 'macron in the release still matches');
  assert.ok(releaseMatches('Amelie.2001.1080p.BluRay.x264-GRP', parseWantedTitle('Amélie 2001')));
  // "U.S." spelled with dots is the catalog's US edition, not two stray letters.
  assert.ok(releaseMatches('The.Office.U.S.S01E01.Pilot.720p.NF.WEB-DL.AAC5.1.H.264-NINJACENTRAL', parseWantedTitle('the office us s01e01')));
  assert.ok(releaseMatches('Shameless.U.S.S01E01.Pilot.1080p.NF.WEB-DL.DDP.5.1.H.264-CHDWEB', parseWantedTitle('shameless us s01e01')));
  // An EXTRA leading article on an episode is a different show ("The Dark" ≠ "Dark"); movies keep
  // the tolerance (The.Mutiny.2026 for Mutiny) because scene names add "The" to films.
  assert.ok(!releaseMatches('The.Dark.S01E01.1080p.AMZN.WEB-DL.DDP2.0.H.264-RAWR', parseWantedTitle('dark s01e01')));
  assert.ok(releaseMatches('Dark.S01E01.Secrets.2160p.NF.WEB-DL.DUAL.DDP5.1.Atmos.H.265-Kitsune', parseWantedTitle('dark s01e01')));
  assert.ok(releaseMatches('The.Mutiny.2026.1080p.WEB-DL-NTb', parseWantedTitle('mutiny 2026')));
  // Air year after the episode must fit the season: S01E01.2024 is the 2023 revival, not the 2005 show.
  const who = parseWantedTitle('doctor who s01e01'); who.year = 2005;
  assert.ok(!releaseMatches('Doctor.Who.S01E01.2024.2160p.DSNP.WEB-DL.HEVC.HDR10.DDP.5.1-DBTV', who));
  assert.ok(releaseMatches('Doctor.Who.2005.S01E01.Rose.1080p.BluRay.x264-SHORTBREHD', who));
  assert.ok(releaseMatches('Doctor.Who.S01E01.2005.1080p.BluRay.x264-GRP', who), 'first-air year after the episode is fine');
  const simpsons = parseWantedTitle('the simpsons s35e05'); simpsons.year = 1989;
  assert.ok(releaseMatches('The.Simpsons.S35E05.2024.1080p.WEB.h264-GRP', simpsons), 'later seasons air later');
  assert.ok(!releaseMatches('The.Simpsons.S35E05.1985.1080p.WEB.h264-GRP', simpsons), 'no season airs before the show began');
  // Other same-title films (TMDB facts) close the ±1 drift hole and the year-less hole.
  const nos = parseWantedTitle('nosferatu 2024'); nos.otherYears = [1922, 1979, 2023];
  assert.ok(!releaseMatches('Nosferatu.2023.1080p.WEBRip.x264.AAC-LAMA', nos), 'the 2023 film is not the 2024 film');
  assert.ok(!releaseMatches('Nosferatu.1080p.BluRay.REMUX.AVC.DTS-HD-MA.5.1-UnKn0wn', nos), 'year-less name is ambiguous across three Nosferatus');
  assert.ok(releaseMatches('Nosferatu.2024.Extended.Cut.2160p.UHD.BluRay.x265.DV.HDR.DDP.7.1-HONE', nos));
  assert.ok(releaseMatches('Avatar.The.Way.of.Water.2023.2160p.BDRip.x265-MarkII', parseWantedTitle('avatar the way of water 2022')), 'drift stays allowed when no other film shares the title');
  assert.ok(releaseMatches('The.Batman.2160p.PLAY.WEB-DL.TrueHD.7.1.Atmos.VP9-DRX', parseWantedTitle('the batman 2022')), 'year-less stays allowed for a unique title');
  // Broadcasts named by year (F1.2026.Grosser.Preis.von.Spanien…) are not the film F1.
  const f1 = parseWantedTitle('f1 2025');
  assert.ok(!releaseMatches('F1.2026.Grosser.Preis.von.Spanien.Vorberichte.Rennen.Analysen.in.Madrid.German.1080p.HDTV.x264-F1ANA', f1));
  assert.ok(releaseMatches('F1.2025.UHD.BluRay.2160p.DDP.Atmos.5.1.DV.HDR10Plus.x265-hallowed', f1));
  assert.ok(releaseMatches('Alien.1979.Directors.Cut.UHD.BluRay.2160p.DDP.5.1-hallowed', parseWantedTitle('alien 1979')), 'editions after the year stay');
  assert.ok(releaseMatches('Star.Wars.1977.Despecialized.Edition.v2.7.1080p.x264-Harmy', parseWantedTitle('star wars 1977')));
  assert.ok(releaseMatches('Harry.Potter.and.the.Half-Blood.Prince.2009.Ultimate.Extended.Edition.1080p.BluRay-GRP', parseWantedTitle('harry potter and the half-blood prince 2009')));
  // TMDB alternative titles (server facts) verify the copies the plain title rejected.
  const dune = parseWantedTitle('dune 2021'); dune.akaWords = [parseWantedTitle('Dune: Part One').words];
  assert.ok(releaseMatches('Dune.Part.One.2021.2160p.UHD.BDRip.HEVC.10bit.DV.HDR.TrueHD.7.1.Atmos-MUSHR00M', dune));
  assert.ok(!releaseMatches('Dune.Part.Two.2024.2160p.WEB-DL-FLUX', dune), 'an aka never loosens the anchor for a different film');
  const sw = parseWantedTitle('star wars 1977'); sw.akaWords = [parseWantedTitle('Star Wars: Episode IV - A New Hope').words];
  assert.ok(releaseMatches('Star.Wars.Episode.IV.A.New.Hope.1977.1080p.ITV.WEB-DL.AAC.2.0.H.264-PiRaTeS', sw));
  // Numerals: Part One / Part 1 / Part I are one word.
  const wicked = parseWantedTitle('wicked 2024'); wicked.akaWords = [parseWantedTitle('Wicked Part 1').words];
  assert.ok(releaseMatches('Wicked.Part.I.2024.2160p.UHD.Remux.HEVC.DoVi.TrueHD.Atmos.7.1-playBD', wicked));
  assert.ok(releaseMatches('Wicked.Part.One.2024.1080p.BluRay-GRP', wicked));
  assert.ok(releaseMatches('Dune.Part.1.2021.2160p.Opus.AV1', dune));
  assert.ok(!releaseMatches('Wicked.Part.II.2025.1080p.WEB-DL-GRP', wicked), 'Part II is not Part 1');
  // A season's own air year before the episode fits the season; a remake year does not.
  const tlou = parseWantedTitle('the last of us s02e01'); tlou.year = 2023;
  assert.ok(releaseMatches('The.Last.of.Us.2025.S02E01.MULTi.VFi.2160p.UHD.BluRay.REMUx.HEVC-GRP', tlou));
  const office = parseWantedTitle('the office s02e01'); office.year = 2005;
  assert.ok(!releaseMatches('The.Office.2024.S02E01.1080p.AMZN.WEB-DL-GRP', office), '2024 cannot be season 2 of a 2005 show');
  // Live find 2026-09-20: Utopia (UK, 2013) played "Utopia (2014) S01E01 … NF" — the Australian
  // sitcom, one first-air year later, inside the ±1 remake-year slack. TMDB knows the neighbour.
  const utopia = parseWantedTitle('utopia s01e01'); utopia.year = 2013; utopia.otherYears = [2014, 2020];
  assert.ok(!releaseMatches('Utopia (2014) S01E01 (1080p NF WEB-DL H264 SDR DDP 2.0 English - HONE)', utopia), 'the other show at the neighbouring year is rejected');
  assert.ok(!releaseMatches('Utopia.2020.S01E01.1080p.AMZN.WEB-DL-NTb', utopia), 'the US remake is rejected as before');
  assert.ok(releaseMatches('Utopia.2013.S01E01.1080p.BluRay.x264-SHORTBREHD', utopia));
  assert.ok(releaseMatches('Utopia.S01E01.1080p.BluRay.x264-SHORTBREHD', utopia), 'year-less TV names stay accepted (that is the scene norm)');
  const utopiaNoFacts = parseWantedTitle('utopia s01e01'); utopiaNoFacts.year = 2013;
  assert.ok(releaseMatches('Utopia (2014) S01E01 (1080p NF WEB-DL H264 SDR DDP 2.0 English - HONE)', utopiaNoFacts), 'without TMDB facts the ±1 drift tolerance still applies');

  // Spin-off trap: the structural-boundary rule keeps longer-titled shows out.
  const twd = parseWantedTitle('the walking dead s01e01');
  assert.ok(releaseMatches('The.Walking.Dead.S01E01.Days.Gone.Bye.2010.BluRay.1080p.AVC.TrueHD.5.1.REMUX-FraMeSToR', twd));
  for (const spin of [
    'The.Walking.Dead.Daryl.Dixon.S01E01.Lame.Perdue.1080p.AMZN.WEB-DL.DDP5.1.H.264-GRiMM',
    'The.Walking.Dead.Dead.City.S01E01.2023.1080p.NF.WEB-DL.DDP5.1.H.264-HDSWEB',
    'Tales.of.the.Walking.Dead.S01E01.Evie.Joe.1080p.AMZN.WEB-DL.DDP5.1.H.265-GRiMM',
  ]) assert.ok(!releaseMatches(spin, twd), `rejects spin-off ${spin}`);

  // Long titles still tolerate the regional word swap (and apostrophes vanish).
  const hp = parseWantedTitle('harry potter and the sorcerers stone 2001');
  assert.ok(releaseMatches('Harry.Potter.and.the.Sorcerers.Stone.2001.UHD.BluRay.2160p.DDP.7.1.DV.HDR.x265-BHDStudio', hp));
  assert.ok(releaseMatches("Harry.Potter.and.the.Philosopher's.Stone.2001.1080p.BluRay.DTS.x264-ESiR", hp), 'one-word substitution allowed');

  // "&" titles: catalogs spell "&" but scene names spell "and" (or drop it) — the "&" used to
  // produce NO token, so `law, order` could never consecutively match `law, and, order` and whole
  // franchises returned "no playable releases found".
  const law = parseWantedTitle('law & order s01e01');
  assert.deepStrictEqual(law.words, ['law', 'and', 'order'], '& becomes the word "and"');
  assert.ok(releaseMatches('Law.and.Order.S01E01.1080p.AMZN.WEB-DL.DDP5.1.H.264-NTb', law), 'scene spelling "and" matches');
  assert.ok(releaseMatches('Law.Order.S01E01.720p.HDTV.x264-GRP', law), 'releases that DROP the "and" still match');
  assert.ok(!releaseMatches('Law.and.Order.Special.Victims.Unit.S01E01.1080p.WEB-DL-GRP', law),
    'the structural boundary still rejects the longer-titled spin-off (SVU)');
  const fast = parseWantedTitle('fast & furious 2009');
  assert.ok(releaseMatches('Fast.and.Furious.2009.1080p.BluRay.x264-METiS', fast), '& title matches the and-spelled movie release');
  assert.ok(!releaseMatches('Fast.and.Furious.Presents.Hobbs.and.Shaw.2019.1080p.WEB-DL-GRP', fast),
    'spin-off with a longer title stays rejected');
  const tj = parseWantedTitle('tom & jerry 2021');
  assert.ok(releaseMatches('Tom.and.Jerry.2021.1080p.HMAX.WEB-DL.DD5.1.H.264-CMRG', tj));

  // Long franchise titles must not fuzzily slide into a sibling movie.
  const fellowship = parseWantedTitle('the lord of the rings the fellowship of the ring 2001');
  const fellowshipNoYear = parseWantedTitle('the lord of the rings the fellowship of the ring');
  const fellowshipCatalog = parseWantedTitle('the lord of the rings: the fellowship of the ring 2001');
  for (const wanted of [fellowship, fellowshipNoYear, fellowshipCatalog]) {
    assert.ok(releaseMatches('The.Lord.of.the.Rings.The.Fellowship.of.the.Ring.2001.EXTENDED.1080p.BluRay.x264-CtrlHD', wanted),
      'accepts the exact Fellowship release');
    assert.ok(releaseMatches('Lord.of.the.Rings.Fellowship.of.the.Ring.2001.1080p.BluRay.x265-GROUP', wanted),
      'accepts harmless missing articles in release names');
    for (const wrong of [
      'The.Lord.of.the.Rings.The.Two.Towers.2002.EXTENDED.1080p.BluRay.x264-CtrlHD',
      'The.Lord.of.the.Rings.The.Return.of.the.King.2003.EXTENDED.1080p.BluRay.x264-CtrlHD',
      'The.Lord.of.the.Rings.The.Rings.of.Power.S01E01.1080p.WEB-DL.x264-GROUP',
    ]) assert.ok(!releaseMatches(wrong, wanted), `rejects sibling LOTR title ${wrong}`);
  }
  assert.ok(releaseMatches('Fellowship.of.the.Ring.2001.EXTENDED.1080p.BluRay.x264-CtrlHD', fellowshipCatalog),
    'colon catalog title still matches the short unique movie name');
  assert.ok(!releaseMatches('Two.Towers.2002.EXTENDED.1080p.BluRay.x264-CtrlHD', fellowshipCatalog),
    'short unique name of a SIBLING movie stays rejected');
  const { shortTitleQuery } = require('../server/pipeline');
  assert.ok(/fellowship of the ring 2001/i.test(shortTitleQuery(
    'The Lord of the Rings The Fellowship of the Ring 2001', fellowshipCatalog)),
    'indexer retry searches the unique movie name, not the shared franchise prefix');
});

test('title verification: branded catalog titles still match the short scene name', () => {
  // Real incident: Play on Special Ops: Lioness only found 7 Special.Ops.Lioness leftovers.
  // Indexers had 140+ Lioness.S02E01 WEB-DLs (NTb/FLUX) that the long catalog title never saw.
  // Short-name matching is locked to colon / possessive catalog titles so "House of the Dragon"
  // cannot collapse to a random show named Dragon.
  const { parseWantedTitle, releaseMatches, shortTitleQuery } = require('../server/pipeline');
  const lioness = parseWantedTitle('special ops: lioness s02e01');
  assert.ok(lioness.branded, 'colon catalog titles are branded');
  for (const good of [
    'Lioness.S02E01.Beware.the.Old.Soldier.2160p.AMZN.WEB-DL.DDP5.1.H.265-FLUX',
    'Lioness.2023.S02E01.Beware.the.Old.Soldier.2160p.AMZN.WEB-DL.DDP5.1.H.265-NTb',
    'Special.Ops.Lioness.S02E01.Beware.the.Old.Soldier.2160p.AMZN.WEB-DL.DDP5.1.H.265-FLUX',
    'Special Ops Lioness - S02E01 - Beware the Old Soldier - [h264-WEBDL-1080p EAC3-2.0]',
  ]) assert.ok(releaseMatches(good, lioness), `accepts ${good}`);
  for (const bad of [
    'The.Lion.King.S02E01.1080p.WEB-DL.H.264-GRP',
    'Lioness.Gone.Wild.S02E01.1080p.WEB-DL-GRP',
    'American.Lioness.S02E01.1080p.WEB-DL-GRP',
    'FROM.S02E01.Long.Days.Journey.Into.Night.1080p.AMZN.WEB-DL.DDP5.1.H.264-FLUX',
    'Stranger.Things.S02E01.1080p.WEB-DL.H.264-NTb',
  ]) assert.ok(!releaseMatches(bad, lioness), `rejects ${bad}`);

  assert.strictEqual(shortTitleQuery('Special Ops Lioness S02E01', lioness), 'lioness S02E01');
  const twd = parseWantedTitle('the walking dead s01e01');
  assert.ok(!twd.branded);
  assert.strictEqual(shortTitleQuery('The Walking Dead S01E01', twd), '',
    'dropping only "the" must not fire a second indexer search');
  const ryan = parseWantedTitle("tom clancy's jack ryan s01e01");
  assert.ok(ryan.branded, "possessive catalog titles are branded");
  assert.ok(releaseMatches('Jack.Ryan.S01E01.1080p.AMZN.WEB-DL.DDP5.1.H.264-NTb', ryan),
    'Tom Clancy branded show still matches the short Jack.Ryan scene name');
  assert.ok(shortTitleQuery("Tom Clancy's Jack Ryan S01E01", ryan).toLowerCase().startsWith('jack ryan'));

  const greys = parseWantedTitle("grey's anatomy s01e01");
  assert.ok(!greys.branded, "Grey's Anatomy is the real title, not a brand prefix");
  assert.ok(releaseMatches('Greys.Anatomy.S01E01.1080p.WEB-DL-NTb', greys));
  assert.ok(!releaseMatches('Anatomy.S01E01.1080p.WEB-DL-NTb', greys),
    "Grey's Anatomy must not play a show named Anatomy");
  assert.strictEqual(shortTitleQuery("Grey's Anatomy S01E01", greys), '');

  const gambit = parseWantedTitle("the queen's gambit s01e01");
  assert.ok(!gambit.branded);
  assert.ok(releaseMatches('The.Queens.Gambit.S01E01.1080p.NF.WEB-DL-NTb', gambit));
  assert.ok(!releaseMatches('Gambit.S01E01.1080p.WEB-DL-NTb', gambit),
    "The Queen's Gambit must not play a show named Gambit");

  const daredevil = parseWantedTitle("marvel's daredevil s01e01");
  assert.ok(daredevil.branded, "Marvel's is a known brand prefix");
  assert.ok(releaseMatches('Daredevil.S01E01.1080p.NF.WEB-DL-NTb', daredevil));
  assert.ok(releaseMatches('Marvels.Daredevil.S01E01.1080p.NF.WEB-DL-NTb', daredevil));

  const sunny = parseWantedTitle("it's always sunny in philadelphia s01e01");
  assert.ok(!sunny.branded, "It's Always Sunny must not peel off It's as a brand");
  assert.ok(releaseMatches('Its.Always.Sunny.in.Philadelphia.S01E01.1080p.WEB-DL-NTb', sunny));
  assert.ok(!releaseMatches('It.S01E01.1080p.WEB-DL-NTb', sunny));

  const dragon = parseWantedTitle('house of the dragon s01e01');
  assert.ok(!dragon.branded);
  assert.ok(releaseMatches('House.of.the.Dragon.S01E01.1080p.WEB-DL.H.264-NTb', dragon));
  assert.ok(!releaseMatches('Dragon.S01E01.1080p.WEB-DL.H.264-NTb', dragon),
    'House of the Dragon must not play a show named Dragon');
  assert.strictEqual(shortTitleQuery('House of the Dragon S01E01', dragon), '');

  const thrones = parseWantedTitle('game of thrones s01e01');
  assert.ok(!releaseMatches('Thrones.S01E01.1080p.WEB-DL-GRP', thrones));
  const witches = parseWantedTitle('a discovery of witches s01e01');
  assert.ok(!releaseMatches('Witches.S01E01.1080p.WEB-DL-GRP', witches));
  const materials = parseWantedTitle('his dark materials s01e01');
  assert.ok(releaseMatches('His.Dark.Materials.S01E01.1080p.WEB-DL-GRP', materials));
  assert.ok(!releaseMatches('Materials.S01E01.1080p.WEB-DL-GRP', materials));
  assert.ok(!releaseMatches('Dark.Materials.S01E01.1080p.WEB-DL-GRP', materials));

  const impossible = parseWantedTitle('mission: impossible 1996');
  assert.ok(releaseMatches('Mission.Impossible.1996.1080p.BluRay.x264-GRP', impossible));
  assert.ok(!releaseMatches('Impossible.1996.1080p.BluRay.x264-GRP', impossible),
    'a one-word movie subtitle must not play a different film');
  assert.strictEqual(shortTitleQuery('Mission Impossible 1996', impossible), '');

  const noWay = parseWantedTitle('spider-man: no way home 2021');
  assert.ok(releaseMatches('Spider.Man.No.Way.Home.2021.2160p.WEB-DL-GRP', noWay));
  assert.ok(releaseMatches('No.Way.Home.2021.2160p.WEB-DL-GRP', noWay),
    'unique movie subtitle is a valid short scene name');
  assert.ok(!releaseMatches('Spider.Man.Homecoming.2017.2160p.WEB-DL-GRP', noWay));
  assert.ok(!releaseMatches('Spider.Man.Far.From.Home.2019.2160p.WEB-DL-GRP', noWay));
});

test('pipeline: a wanted episode matches a season PACK or covering RANGE (season exact), and the mount picks that episode', () => {
  const { parseWantedTitle, releaseMatches } = require('../server/pipeline');
  const { parseNzb, pickPrimaryFile, episodeInName } = require('../server/nzb');
  const w = parseWantedTitle('the boys s02e05');
  for (const good of [
    'The.Boys.S02E05.1080p.AMZN.WEB-DL.DDP5.1.H.264-FLUX',        // exact episode
    'The.Boys.S02.1080p.AMZN.WEB-DL.DDP5.1.H.264-FLUX',           // whole-season pack (S02, no ep token)
    'The.Boys.Season.2.COMPLETE.1080p.AMZN.WEB-DL.DDP5.1-FLUX',   // "Season 2" pack
    'The.Boys.S02E01-E08.1080p.AMZN.WEB-DL.DDP5.1.H.264-FLUX',    // range covering E05
  ]) assert.ok(releaseMatches(good, w), `accepts ${good}`);
  for (const bad of [
    'The.Boys.S03.1080p.AMZN.WEB-DL.DDP5.1.H.264-FLUX',           // wrong season (pack) — season stays exact
    'The.Boys.S02E07.1080p.AMZN.WEB-DL.DDP5.1.H.264-FLUX',        // a DIFFERENT single episode
    'The.Boys.S02E01-E04.1080p.AMZN.WEB-DL.H.264-FLUX',           // range NOT covering E05
    'The.Boys.S02.Episode.7.1080p.WEB-DL.H.264-FLUX',            // VERBOSE single episode must not read as a pack
    'The.Boys.S02.EP07.1080p.WEB-DL.H.264-FLUX',                 // "EP07" single episode
    'The.Boys.Season.2.Episode.7.1080p.WEB-DL-FLUX',            // "Season 2 Episode 7" single episode
  ]) assert.ok(!releaseMatches(bad, w), `rejects ${bad}`);
  // advance() (auto-advance on source rot) must re-thread the wanted episode, or a season pack advances to E01.
  const pipelineSrc = require('fs').readFileSync(require('path').join(__dirname, '..', 'server', 'pipeline.js'), 'utf8');
  assert.match(pipelineSrc, /async advance\(sessionId[\s\S]+wantedEpisodeOf\(session\.query\)[\s\S]+const nextOpts = _we \? \{ \.\.\.rest, wantedEpisode: _we \} : rest;[\s\S]+_advance\(session, nextOpts,[\s\S]+\{ width: RECOVERY_RACE_WIDTH \}\)/,
    'advance() keeps the requested pack episode while using the bounded source-recovery hedge');

  // Loose-file season-pack NZB: mount the WANTED episode file, not the largest. (E01 is bigger here.)
  const q = (name, bytes) => `<file subject="a &quot;${name}&quot; yEnc (1/1)"><segments><segment bytes="${bytes}" number="1">${name}@x</segment></segments></file>`;
  const parsed = parseNzb('<?xml version="1.0"?><nzb>'
    + q('The.Boys.S02E01.1080p.WEB-DL.mkv', 900000000)
    + q('The.Boys.S02E05.1080p.WEB-DL.mkv', 500000000) + '</nzb>');
  assert.match(pickPrimaryFile(parsed, { wantedEpisode: { s: 2, e: 5 } }).subject, /S02E05/i, 'mounts the requested episode even though E01 is larger');
  assert.match(pickPrimaryFile(parsed).subject, /S02E01/i, 'no wanted episode → largest file (movie behavior unchanged)');
  assert.strictEqual(episodeInName('The_Boys_S02E05_1080p_WEB-DL.mkv', 2, 5), true,
    'underscore-separated scene names still identify the requested episode');
  assert.strictEqual(episodeInName('The_Boys_2x05_1080p_WEB-DL.mkv', 2, 5), true,
    'underscore-separated NxMM names still identify the requested episode');
  assert.strictEqual(episodeInName('The_Boys_S02E050_1080p_WEB-DL.mkv', 2, 5), false,
    'episode boundaries must not accept a longer episode number');
  assert.strictEqual(episodeInName('The_Boys_S02E05-E06_1080p_WEB-DL.mkv', 2, 6), true,
    'a combined payload covering E05-E06 must satisfy the E06 request accepted by release matching');
  assert.strictEqual(episodeInName('The_Boys_S02E05-E06_1080p_WEB-DL.mkv', 2, 7), false,
    'a combined payload range must not claim an episode outside its end marker');
  const underscored = parseNzb('<?xml version="1.0"?><nzb>'
    + q('The_Boys_S02E01_1080p_WEB-DL.mkv', 900000000)
    + q('The_Boys_S02E05_1080p_WEB-DL.mkv', 500000000) + '</nzb>');
  assert.match(pickPrimaryFile(underscored, { wantedEpisode: { s: 2, e: 5 } }).subject, /S02E05/i,
    'underscore-delimited loose season packs mount the requested episode, not the largest member');
  const combined = parseNzb('<?xml version="1.0"?><nzb>'
    + q('The.Boys.S02E05-E06.1080p.WEB-DL.mkv', 500000000) + '</nzb>');
  assert.match(pickPrimaryFile(combined, { wantedEpisode: { s: 2, e: 6 } }).subject, /E05-E06/i,
    'a combined episode file remains selectable for every episode its range covers');
});

test('episode identity: search, NZB and debrid agree on older TV lists, ranges, specials and verbose names', () => {
  const { releaseMatches } = require('../server/pipeline');
  const { pickPrimaryFile, releaseNamesExactEpisode } = require('../server/nzb');
  const { pickDebridFile } = require('../server/debrid');
  const wanted = parseWantedTitle('The Office S01E02');
  const wantedEpisode = { s: 1, e: 2 };
  const opts = { wantedEpisode, releaseName: 'The.Office.S01.COMPLETE' };
  const file = (name, size = 300e6) => ({ name, size, subject: '"' + name + '" yEnc', segments: [{ bytes: size }] });
  const larger = file('The.Office.Season.1.Episode.3.mkv', 500e6);
  for (const token of ['01x02', 'Season.1.Episode.2', 'S01.720p.EP02', 'S01E01E02E04', 'S01E01-S01E08', 'S01E01-E08']) {
    const name = 'The.Office.' + token + '.1080p.mkv';
    const good = file(name), files = [larger, good];
    assert.ok(releaseMatches(name, wanted), name);
    assert.strictEqual(pickPrimaryFile({ files }, opts), good, name);
    assert.strictEqual(pickDebridFile(files, wantedEpisode).name, name);
  }
  for (const token of ['01x03', 'Season.1.Episode.3', 'S01.720p.EP03', 'S01E01E03', 'S01E03E04E05',
    'S01E03-S01E08', 'S01E01-S02E08', 'S01E020', 'S00E02']) {
    const name = 'The.Office.' + token + '.1080p.mkv', files = [file(name)];
    assert.ok(!releaseMatches(name, wanted), name);
    assert.throws(() => pickPrimaryFile({ files }, opts), { code: 'EPISODE_SELECTION' }, name);
    assert.strictEqual(pickDebridFile(files, wantedEpisode), null, name);
  }
  assert.ok(!releaseNamesExactEpisode('Show.S01E01-S01E08', 1, 2));
  assert.ok(!releaseNamesExactEpisode('Show.S01E01E02E04', 1, 2));
  assert.ok(releaseMatches('The.Office.00x02.1080p', parseWantedTitle('The Office S00E02')));
  assert.strictEqual(pickDebridFile([file('Season 0/Episode 2.mkv'), larger], { s: 0, e: 2 }).name, 'Season 0/Episode 2.mkv');
  assert.strictEqual(pickDebridFile([file('The.Office.S01E01-E08/The.Office.S01E03.mkv')], wantedEpisode), null);
  assert.strictEqual(pickDebridFile([file('The.Office.S01E01-E08/abc.mkv'), file('The.Office.S01E01-E08/def.mkv')], wantedEpisode), null);
  assert.strictEqual(pickDebridFile([file('Season 2/abc.mkv')], wantedEpisode), null);
  assert.strictEqual(pickDebridFile([file('Season 1/abc.mkv')], wantedEpisode).name, 'Season 1/abc.mkv');
  assert.strictEqual(pickDebridFile([file('Episode 2.mkv')], wantedEpisode).name, 'Episode 2.mkv');
  assert.strictEqual(pickDebridFile([file('Episode 3.mkv')], wantedEpisode), null);
  assert.strictEqual(pickDebridFile([file('9cf1048b.mkv')], wantedEpisode).name, '9cf1048b.mkv');
});

test('episode identity: archive and debrid sidecars reject other episodes even under a range folder', async () => {
  const { mountNzb } = require('../server/archive');
  const { pickDebridSubtitles } = require('../server/debrid');
  const wantedEpisode = { s: 1, e: 2 };
  const video = 'The_Office_S01E02_1080p.mkv';
  const right = ['The_Office_S01E02_eng.srt', 'The.Office.01x02.es.srt', 'The.Office.S01E01-E03.fr.srt', 'English.srt'];
  const wrong = ['The_Office_S01E03_eng.srt', 'The.Office.Season.1.Episode.3.fr.srt', 'The.Office.S01E01E03.de.srt'];
  const names = [video, ...right, ...wrong];
  const { nzb, articles } = nzbFor(names.map((name) => ({ name, data: Buffer.alloc(name === video ? 16000 : 7000) })), 32000, 'office');
  const vf = await mountNzb({ body: async (id) => articles.get(id) }, nzb, { wantedEpisode });
  try {
    assert.deepStrictEqual(vf.releaseSubs.map((f) => f.name).sort(), [...right].sort());
  } finally { vf.cancelReadAhead(); }
  const files = names.map((name) => ({ path: 'The.Office.S01E01-E08/Subs/' + name, size: 7000 }));
  files.push({ path: 'Season 2/Subs/English.srt', size: 7000 });
  assert.deepStrictEqual(pickDebridSubtitles(files, video, wantedEpisode).map((f) => f.name).sort(), [...right].sort());
});

test('episode identity: only a covering collection gets a size exemption or a two-part boost', () => {
  const score = (token) => scoreRelease({ name: 'The.Office.' + token + '.1080p.WEB-DL', sizeBytes: 40e9 },
    { maxSizeGb1080: 20, wantedEpisode: { s: 1, e: 2, eTo: 3 } });
  assert.ok(score('S01E01-S01E08').score > -5000);
  assert.ok(score('S01E01E03').score < -5000);
  assert.ok(score('S01.720p.E02').score < -5000);
  assert.ok(score('S01E01-S01E08').reasons.some((r) => /whole two-part episode/.test(r)));
  assert.ok(!score('S01E02E04').reasons.some((r) => /whole two-part episode/.test(r)));
});

test('pipeline: loose-pack probe and mount selection require one exact requested episode', () => {
  const { parseNzb, pickPrimaryFile } = require('../server/nzb');
  const { firstProbeMsgId } = require('../server/pipeline');
  const q = (name, bytes, id = name) => `<file subject="a &quot;${name}&quot; yEnc (1/1)"><segments><segment bytes="${bytes}" number="1">${id}@x</segment></segments></file>`;
  const xml = (...files) => `<?xml version="1.0"?><nzb>${files.join('')}</nzb>`;
  const wanted = { wantedEpisode: { s: 2, e: 5 } };

  const healthyPack = xml(
    q('Show.S02E01.1080p.mkv', 900, 'episode-one'),
    q('Show.S02E05.1080p.mkv', 500, 'episode-five'),
  );
  assert.strictEqual(firstProbeMsgId(healthyPack, wanted), 'episode-five@x',
    'the cheap STAT probe targets the same loose-pack episode mountNzb will mount');

  const missing = parseNzb(xml(
    q('Show.S02E01.1080p.mkv', 900),
    q('Show.S02E02.1080p.mkv', 800),
  ));
  assert.throws(() => pickPrimaryFile(missing, wanted), (e) => e && e.code === 'EPISODE_SELECTION',
    'a pack missing E05 rejects instead of silently mounting another episode');

  const ambiguous = parseNzb(xml(
    q('Show.S02E05.Part1.mkv', 500),
    q('Show.S02E05.Part2.mkv', 480),
  ));
  assert.throws(() => pickPrimaryFile(ambiguous, wanted), (e) => e && e.code === 'EPISODE_SELECTION',
    'multiple exact E05 payloads reject instead of guessing which file is the episode');

  const opaque = parseNzb(xml(q('8f3c10a9.bin', 500)));
  assert.match(pickPrimaryFile(opaque, wanted).subject, /8f3c10a9\.bin/i,
    'a single obfuscated video remains a safe fallback because no competing payload exists');
  const opaquePair = parseNzb(xml(q('8f3c10a9.bin', 500), q('91ae02c4.bin', 480)));
  assert.throws(() => pickPrimaryFile(opaquePair, wanted), (e) => e && e.code === 'EPISODE_SELECTION',
    'multiple opaque payloads reject because the requested episode cannot be identified safely');
  assert.throws(() => pickPrimaryFile(opaquePair, {
    ...wanted,
    releaseName: 'Show.S02E05.1080p.WEB-DL',
  }), (e) => e && e.code === 'EPISODE_SELECTION',
    'an exact-episode release name still must not guess among competing opaque NZB files');

  const exactDupes = parseNzb(xml(
    q('Lioness.S01E01.720p.mkv', 400),
    q('Lioness.S01E01.1080p.mkv', 800),
  ));
  assert.throws(() => pickPrimaryFile(exactDupes, { wantedEpisode: { s: 1, e: 1 } }),
    (e) => e && e.code === 'EPISODE_SELECTION',
    'two S01E01 videos without a release name remain ambiguous');
  assert.match(pickPrimaryFile(exactDupes, {
    wantedEpisode: { s: 1, e: 1 },
    releaseName: 'Lioness.2023.S01E01.1080p.WEB-DL',
  }).subject, /1080p/i, 'an exact-episode release name may pick the largest matching video');
  assert.throws(() => pickPrimaryFile(ambiguous, {
    ...wanted,
    releaseName: 'Show.S02E05.1080p.WEB-DL',
  }), (e) => e && e.code === 'EPISODE_SELECTION',
    'Part1/Part2 still reject even when the release already names the episode');
});

test('pipeline: a dead largest Sources pick advances to the next playable file', async () => {
  const pipeline = new Pipeline({
    pool: () => null,
    verdicts: { get: () => null, set: () => {} },
    mounts: new Map(),
  });
  const iso = { name: 'Mayday.2026.2160p.UHD.BluRay.ISO-GROUP', pickKey: 'iso', sizeBytes: 70e9, nzbUrl: 'https://indexer.test/iso.nzb' };
  const mkv = { name: 'Mayday.2026.2160p.UHD.BluRay.REMUX-GROUP', pickKey: 'mkv', sizeBytes: 45e9, nzbUrl: 'https://indexer.test/mkv.nzb' };
  pipeline._tryCandidate = async (candidate) => candidate === iso
    ? { fail: 'unstreamable: iso' }
    : { vf: { id: 'mayday-mkv', streamable: true, size: 45e9, name: mkv.name } };
  const session = { id: 'mayday', query: {}, cursor: 0, history: [], candidates: [iso, mkv] };
  const result = await pipeline._advance(session, {}, { width: 1 });
  assert.strictEqual(result.candidate, mkv, 'Play skips the dead disc and starts the next file');
  assert.match(result.attempts[0].fail, /unstreamable: iso/);
});

test('pipeline: a named ISO verdict does not poison other copies of the title', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  const store = new Store(dir);
  const verdicts = new VerdictCache(store);
  const pipeline = new Pipeline({ pool: () => null, verdicts, mounts: new Map(), indexers: () => [] });
  const iso = { name: 'Mayday.2026.2160p.UHD.BluRay.ISO-GROUP', nzbUrl: 'https://indexer.test/iso.nzb' };
  pipeline._recordVerdict(iso, 'unstreamable', { streamClass: 'iso' });
  assert.ok(verdicts.get(nzbVerdictKey(iso.nzbUrl)), 'this ISO NZB is remembered as unstreamable');
  assert.ok(!verdicts.get('t:' + normTitle(iso.name)),
    'an ISO fail must not mark every Mayday 2026 release unstreamable');
  store.close();
});

test('dedupe: the same release from a second indexer stays as a spare download link', () => {
  const rows = dedupe([
    { name: 'Dune.2021.1080p.WEB-DL-FLUX', sizeBytes: 5e9, nzbUrl: 'https://a.test/1.nzb', indexer: 'A' },
    { name: 'Dune.2021.1080p.WEB-DL-FLUX', sizeBytes: 5.01e9, nzbUrl: 'https://b.test/9.nzb', indexer: 'B' },
  ]);
  assert.strictEqual(rows.length, 1, 'still one row in the list');
  assert.deepStrictEqual(rows[0].mirrors, [{ url: 'https://b.test/9.nzb', indexer: 'B' }],
    'indexer B is kept as the backup link');
});

test('pipeline: a dead NZB link falls back to the twin from another indexer', async () => {
  const xml = '<?xml version="1.0"?><nzb><file subject="a"><segments><segment bytes="1" number="1">x@y</segment></segments></file></nzb>';
  const srv = http.createServer((req, res) => {
    if (req.url === '/dead.nzb') { res.writeHead(404); return res.end('gone'); }
    res.writeHead(200, { 'content-type': 'application/x-nzb' });
    res.end(xml);
  });
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const pipeline = new Pipeline({ pool: () => null, verdicts: { get: () => null, set: () => {} }, mounts: new Map(), indexers: () => [] });
    const got = await pipeline._startNzbFetch({
      name: 'Dune.2021.1080p.WEB-DL-FLUX', indexer: 'A', nzbUrl: `${base}/dead.nzb`,
      mirrors: [{ url: `${base}/good.nzb`, indexer: 'B' }],
    });
    assert.match(got, /<file\b/, 'the backup link served the release');
  } finally {
    srv.close();
  }
});

test('pipeline: named disc/ISO sources fail before an NZB grab', async () => {
  const pipeline = new Pipeline({
    pool: () => null,
    verdicts: { get: () => null, set: () => {} },
    mounts: new Map(),
  });
  let grabbed = 0;
  pipeline._startNzbFetch = async () => { grabbed += 1; return '<nzb/>'; };
  const r = await pipeline._runCandidateFresh({
    name: 'Mayday.2026.2160p.ISO-GROUP',
    nzbUrl: 'https://indexer.test/iso.nzb',
  });
  assert.match(r.fail, /unstreamable: iso/);
  assert.strictEqual(grabbed, 0, 'do not spend an indexer grab on a named ISO');
});

test('pipeline: an unsafe episode pack advances without poisoning release-wide health', async () => {
  const q = (name, bytes) => `<file subject="a &quot;${name}&quot; yEnc (1/1)"><segments><segment bytes="${bytes}" number="1">${name}@x</segment></segments></file>`;
  const badXml = `<?xml version="1.0"?><nzb>${q('Show.S02E01.mkv', 900)}${q('Show.S02E02.mkv', 800)}</nzb>`;
  const verdicts = [];
  const pipeline = new Pipeline({
    pool: () => null,
    verdicts: { get: () => null, set: (...args) => verdicts.push(args) },
    mounts: new Map(),
  });
  const bad = { name: 'Show.S02.COMPLETE', nzbUrl: 'https://indexer.test/wrong-pack.nzb' };
  const good = { name: 'Show.S02E05', nzbUrl: 'https://indexer.test/right-episode.nzb' };
  pipeline.nzbCache.set(bad.nzbUrl, badXml);
  const realTry = pipeline._tryCandidate.bind(pipeline);
  pipeline._tryCandidate = (candidate, opts) => candidate === bad
    ? realTry(candidate, opts)
    : Promise.resolve({ vf: { id: 'right-episode-vf', streamable: true, size: 0 } });
  const session = { id: 'episode-advance', query: {}, cursor: 0, history: [], candidates: [bad, good] };
  const result = await pipeline._advance(session, { wantedEpisode: { s: 2, e: 5 } });
  assert.strictEqual(result.candidate, good, 'the source walk advances to the next release');
  assert.match(result.attempts[0].fail, /^episode:/, 'the unsafe pack has an explicit request-scoped failure');
  assert.deepStrictEqual(verdicts, [], 'one missing member does not poison the release for its other episodes');
});

test('scoring: a season pack requested for one episode escapes the size cap, but a movie does not', () => {
  const pack = { name: 'The.Boys.S02.COMPLETE.1080p.WEB-DL.H.264-FLUX', sizeBytes: 40e9 };
  const movie = { name: 'Big.Movie.2024.1080p.WEB-DL.H.264-FLUX', sizeBytes: 40e9 };
  const capPolicy = { maxResolutionRank: 4, maxSizeGb1080: 20 };
  assert.ok(scoreRelease(movie, capPolicy).score < -5000, 'a 40GB movie is size-cap disqualified');
  assert.ok(scoreRelease(pack, { ...capPolicy, wantedEpisode: { s: 2, e: 5 } }).score > -5000,
    'a season pack is NOT disqualified when one episode is requested (only that episode streams)');
  assert.ok(scoreRelease(pack, capPolicy).score < -5000,
    'the same pack IS capped when not requested as an episode (movies/non-episode requests unaffected)');
  // A covering RANGE is exempt too (consistent with what releaseMatches accepts).
  const range = { name: 'The.Boys.S02E01-E08.1080p.WEB-DL.H.264-FLUX', sizeBytes: 40e9 };
  assert.ok(scoreRelease(range, { ...capPolicy, wantedEpisode: { s: 2, e: 5 } }).score > -5000,
    'a covering episode range escapes the size cap for the requested episode');
  // A VERBOSE single episode is NOT a pack → stays capped even with an episode requested.
  const verboseEp = { name: 'The.Boys.S02.Episode.7.1080p.WEB-DL.H.264-FLUX', sizeBytes: 40e9 };
  assert.ok(scoreRelease(verboseEp, { ...capPolicy, wantedEpisode: { s: 2, e: 5 } }).score < -5000,
    'a verbose single episode is not treated as a pack for the cap exemption');
  // Startup speed: for ONE requested episode an equal-quality single must outrank the whole-season
  // pack (bigger NZB, file hunt inside it before the first byte). Adolescence/Task auto-picked the
  // Vyndros S01 pack over the identical single until the pack carried its own penalty.
  const ep = { name: 'The.Boys.S02E05.1080p.WEB-DL.H.264-FLUX', sizeBytes: 3e9 };
  const smallPack = { name: 'The.Boys.S02.1080p.WEB-DL.H.264-FLUX', sizeBytes: 3e9 };
  const epPolicy = { maxResolutionRank: 4, wantedEpisode: { s: 2, e: 5 } };
  const packScore = scoreRelease(smallPack, epPolicy);
  assert.ok(packScore.reasons.some((r) => /season pack for one episode/.test(r)), 'pack carries the reason');
  assert.ok(scoreRelease(ep, epPolicy).score > packScore.score, 'single episode outranks the pack at equal quality');
  assert.ok(!scoreRelease(smallPack, { maxResolutionRank: 4 }).reasons.some((r) => /season pack/.test(r)), 'no episode requested: no pack penalty');
});

test('pipeline: title verification holds for year-titled movies and detached episode markers (never the wrong item)', () => {
  const { parseWantedTitle, releaseMatches } = require('../server/pipeline');
  // FP-1/FN-1: a movie whose TITLE is a bare year must ANCHOR on that number, not swallow it as the year.
  const y1917 = parseWantedTitle('1917 2019');
  assert.ok(releaseMatches('1917.2019.1080p.BluRay.x264-SPARKS', y1917), '1917 finds its own release');
  for (const wrong of ['Joker.2019.1080p.BluRay.x264-SPARKS', 'Parasite.2019.1080p.BluRay-GRP',
    'Cats.2019.1080p.WEB-DL-GRP', 'Random.Movie.2020.1080p-GRP']) {
    assert.ok(!releaseMatches(wrong, y1917), `1917 rejects a different same-year film: ${wrong}`);
  }
  const y2012 = parseWantedTitle('2012 2009');
  assert.ok(releaseMatches('2012.2009.1080p.BluRay.x264-GRP', y2012));
  assert.ok(!releaseMatches('Avatar.2009.1080p.BluRay-GRP', y2012), '2012 rejects a different 2009 film');
  assert.ok(releaseMatches('2001.A.Space.Odyssey.1968.1080p.BluRay.x264-AMIABLE',
    parseWantedTitle('2001 a space odyssey 1968')), 'a year-first title still finds its own release');
  // TV shows named after a year (1923) used the same swallow-as-year hole: zero title words meant
  // ANY S01E01 matched, including Yellowstone. The digits must stay the title.
  const y1923 = parseWantedTitle('1923 s01e01');
  assert.deepStrictEqual(y1923.words, ['1923']);
  assert.strictEqual(y1923.year, null);
  assert.ok(releaseMatches('1923.S01E01.1080p.Paramount.WEB-DL-NTb', y1923));
  for (const wrong of ['Yellowstone.S01E01.1080p.WEB-DL-NTb', '1883.S01E01.1080p.WEB-DL-NTb',
    'The.Boys.S01E01.1080p.AMZN.WEB-DL-NTb', 'House.S01E01.1080p.WEB-DL-NTb']) {
    assert.ok(!releaseMatches(wrong, y1923), `1923 rejects a different S01E01: ${wrong}`);
  }

  // FP-2/FN-4: a DETACHED or VERBOSE episode marker matches ONLY when it names the WANTED episode.
  const boys = parseWantedTitle('the boys s02e05');
  assert.ok(releaseMatches('The.Boys.S02.720p.E05.WEB-DL-GRP', boys), 'detached E05 (the wanted episode) matches');
  assert.ok(releaseMatches('The.Boys.S02.Episode.5.1080p.WEB-DL-GRP', boys), 'verbose "Episode 5" (wanted) matches');
  for (const wrong of ['The.Boys.S02.720p.E07.WEB-DL-GRP', 'The.Boys.S02.720p.WEB-DL.E11',
    'The.Boys.Season.2.720p.x264-GRP.E11']) {
    assert.ok(!releaseMatches(wrong, boys), `rejects a detached WRONG episode: ${wrong}`);
  }
});

test('scoring: admin custom formats — group tiers override built-ins, keywords add their score', () => {
  const releases = [
    { name: 'Movie.2024.1080p.WEB-DL.DDP5.1.H.264-FLUX', sizeBytes: 6e9 },
    { name: 'Movie.2024.1080p.WEB-DL.DDP5.1.H.264-NOBODY', sizeBytes: 6e9 },
  ];
  // Default (recommended): built-in trusted FLUX outranks the unknown group.
  const def = rankReleases(releases.map((r) => ({ ...r })), {});
  assert.ok(def[0].name.endsWith('-FLUX'), 'built-in tiers apply when no custom scoring is set');
  // Admin demotes FLUX and trusts NOBODY → the tier is REPLACED (override), not stacked.
  const flipped = rankReleases(releases.map((r) => ({ ...r })),
    { customScoring: { groupsTrusted: ['nobody'], groupsAvoid: ['flux'] } });
  assert.ok(flipped[0].name.endsWith('-NOBODY'), 'admin group tiers override the built-ins');
  const flux = flipped.find((c) => c.name.endsWith('-FLUX'));
  assert.ok(flux.reasons.some((r) => r.includes('avoid·admin') && r.includes('-50')),
    'override replaces the built-in +50 with -50, never both');
  // Keywords: word-boundary match; spaces in the term match scene separators (dot/dash/_).
  const kw = rankReleases(releases.map((r) => ({ ...r })),
    { customScoring: { keywords: [{ term: 'DDP5 1', score: 120 }, { term: 'XYZNOPE', score: 500 }] } });
  assert.ok(kw[0].reasons.some((r) => r.includes('custom:DDP5 1 +120')), 'keyword matched across dots');
  assert.ok(kw.every((c) => !c.reasons.some((r) => r.includes('XYZNOPE'))), 'non-matching keyword adds nothing');
});

test('scoring: hard size caps — over-cap releases are disqualified, not just deranked', () => {
  const releases = [
    { name: 'Movie.2024.2160p.UHD.BluRay.REMUX.TrueHD-FraMeSToR', sizeBytes: 58e9 },
    { name: 'Movie.2024.2160p.WEB-DL.DDP5.1.HEVC-FLUX', sizeBytes: 14e9 },
    { name: 'Movie.2024.1080p.BluRay.REMUX.AVC.DTS-HD-EbP', sizeBytes: 28e9 },
    { name: 'Movie.2024.1080p.WEB-DL.DDP5.1.H.264-NTb', sizeBytes: 7e9 },
    { name: 'Movie.2024.WEB-DL.H.264-GRP', sizeBytes: 30e9 }, // unknown res, monster size
  ];
  const capped = rankReleases(releases.map((r) => ({ ...r })), { maxSizeGb4k: 30, maxSizeGb1080: 20 });
  const dead = capped.filter((c) => c.score < -50000).map((c) => c.name);
  assert.ok(dead.some((n) => n.includes('UHD.BluRay.REMUX')), '58GB 4K remux over the 30GB 4K cap');
  assert.ok(dead.some((n) => n.includes('1080p.BluRay.REMUX')), '28GB 1080p remux over the 20GB HD cap');
  assert.ok(dead.some((n) => !/2160p|1080p/.test(n)), 'unknown-res 30GB falls under the HD cap (could be anything)');
  assert.ok(capped.find((c) => c.name.includes('2160p.WEB-DL')).score > -5000, '14GB 4K WEB-DL survives');
  assert.ok(capped.find((c) => c.name.includes('1080p.WEB-DL')).score > -5000, '7GB 1080p WEB-DL survives');
  // No caps configured → nothing disqualified by size (only the soft shaping applies).
  const open = rankReleases(releases.map((r) => ({ ...r })), {});
  assert.ok(open.every((c) => c.score > -50000), 'without caps no release is size-disqualified');
});

test('scoring: press-play size shaping — sane-size 4K beats a 60GB remux even uncapped', () => {
  const ranked = rankReleases([
    { name: 'Movie.2024.UHD.BluRay.2160p.FLAC.HEVC.REMUX-FraMeSToR', sizeBytes: 60e9 },
    { name: 'Movie.2024.2160p.WEB-DL.DDP5.1.HEVC-FLUX', sizeBytes: 18e9 },
  ], { maxResolutionRank: 4 });
  assert.ok(ranked[0].name.includes('WEB-DL'), 'time-to-first-frame beats archival quality by default');
  // …but the remux is demoted, not disqualified: still offered in the Sources drawer.
  assert.ok(ranked[1].score > -5000, 'remux remains pickable');
});

test('scoring: a full resolution step outranks a trusted release group (comparable size, uncapped)', () => {
  // v2.3.1: the resolution ladder (2160 sits 70 above 1080) + the trimmed group tier (<=25) mean a
  // 2160p from an unknown group beats a 1080p from a top group when sizes are comparable — the
  // "picked the lower-quality file" bug. (The heavy-4K size default is a SEPARATE case, above.)
  const ranked = rankReleases([
    { name: 'Movie.2024.1080p.WEB-DL.DDP5.1.H.264-FLUX', sizeBytes: 8e9 },      // trusted group
    { name: 'Movie.2024.2160p.WEB-DL.DDP5.1.HEVC-NoOneKnows', sizeBytes: 12e9 }, // unknown group, still lean
  ], { maxResolutionRank: 4 });
  assert.ok(ranked[0].name.includes('2160p'), 'a comparably-lean 2160p beats a 1080p from a trusted group');
  // A trusted group can never, on its own, flip a full resolution step.
  const score1080Trusted = scoreRelease({ name: 'Movie.2024.1080p.WEB-DL.HEVC-FLUX', sizeBytes: 8e9 }, { maxResolutionRank: 4 }).score;
  const score2160Unknown = scoreRelease({ name: 'Movie.2024.2160p.WEB-DL.HEVC-NoOneKnows', sizeBytes: 12e9 }, { maxResolutionRank: 4 }).score;
  assert.ok(score2160Unknown > score1080Trusted, '2160p-unknown outscores 1080p-trusted head to head');
});

test('scoring: "HC" only flags hardcoded subs next to a source token, and HDR10 gets HDR credit without double-counting HDR10+', () => {
  const hcRip = scoreRelease({ name: 'Movie.2023.HC.HDRip.x264-JUNK' }, {}).reasons.join(' ');
  assert.match(hcRip, /hardcoded-subs -200/, 'HC.HDRip is flagged as hardcoded subs');
  const bareHc = scoreRelease({ name: 'Movie.2023.1080p.WEB-DL.HEVC-HC' }, {}).reasons.join(' ');
  assert.doesNotMatch(bareHc, /hardcoded-subs/, 'a bare "HC" (group fragment) is NOT penalized');
  assert.notEqual(parseRelease('Movie.2023.1080p.WEB-DL.HEVC-HC').source, 'cam', 'WEB-DL-HC group is not a cam');
  const hdr10 = scoreRelease({ name: 'Movie.2024.2160p.HDR10.WEB-DL.HEVC-x', sizeBytes: 12e9 }, { maxResolutionRank: 4 }).reasons.join(' ');
  assert.match(hdr10, /\bhdr \+10\b/, 'plain HDR10 earns the HDR credit (was missed by the old \\bhdr\\b)');
  const hdr10plus = scoreRelease({ name: 'Movie.2024.2160p.HDR10Plus.WEB-DL.HEVC-x', sizeBytes: 12e9 }, { maxResolutionRank: 4 }).reasons.join(' ');
  assert.match(hdr10plus, /hdr10plus/, 'HDR10+ earns the hdr10plus credit');
  assert.doesNotMatch(hdr10plus, /\bhdr \+10\b/, 'HDR10+ does NOT also earn the plain-HDR credit (no double-count)');
});

test('scoring: HC.V2 theater cams are not auto-playable "best" sources', () => {
  const oak = parseRelease('The.End.of.Oak.Street.2026.1080p.HC.V2.x264-DKS');
  assert.strictEqual(oak.source, 'cam', '1080p.HC.V2 is a cam, not an unknown WEB');
  const scored = scoreRelease({ name: 'The.End.of.Oak.Street.2026.1080p.HC.V2.x264-DKS' }, {});
  assert.ok(scored.score < -5000, 'auto-play skips the cam');
  assert.equal(isCamCandidate(scored), true);
  assert.equal(isCamCandidate({ name: 'Movie.2026.1080p.WEB-DL.HEVC-HC' }), false);
  assert.equal(camScoringEnabled(undefined), true);
  assert.equal(camScoringEnabled({ keywords: DEFAULT_SCORING_KEYWORDS }), true);
  assert.equal(camScoringEnabled({ keywords: [] }), false, 'deleting the CAM keyword turns the penalty off');
  const allowed = scoreRelease({ name: 'The.End.of.Oak.Street.2026.1080p.HC.V2.x264-DKS' }, { customScoring: { keywords: [] } });
  assert.ok(allowed.score > -5000, 'without the CAM rule a theater rip can auto-play');
  assert.match(scored.reasons.join(' '), /source cam/);
  const ranked = rankReleases([
    { name: 'The.End.of.Oak.Street.2026.1080p.HC.V2.x264-DKS', sizeBytes: 2e9 },
    { name: 'The.End.of.Oak.Street.2026.1080p.WEB-DL.DDP5.1.H.264-NTb', sizeBytes: 7e9 },
  ]);
  assert.ok(ranked[0].name.includes('WEB-DL'), 'a real WEB-DL beats the HC.V2 cam');
});

test('scoring: press-play prefers unverified WEB-DL H.264 over remux/DV/HEVC-at-1080p', () => {
  const fourk = rankReleases([
    { name: 'Show.S01E01.2160p.UHD.BluRay.REMUX.DV.HDR.HEVC-FLUX', sizeBytes: 40e9 },
    { name: 'Show.S01E01.2160p.WEB-DL.DDP5.1.HEVC-NTb', sizeBytes: 16e9 },
  ], { maxResolutionRank: 4, exactResolutionRank: 4 });
  assert.ok(fourk[0].name.includes('WEB-DL'), '4K toggle tries WEB-DL before an unverified remux');
  const hd = rankReleases([
    { name: 'Show.S01E01.1080p.HEVC.x265-MeGusta', sizeBytes: 2e9 },
    { name: 'Show.S01E01.1080p.WEB-DL.DDP5.1.H.264-FLUX', sizeBytes: 6e9 },
  ], { maxResolutionRank: 3 });
  assert.ok(hd[0].name.includes('H.264-FLUX'), '1080p H.264 WEB-DL beats 1080p x265');
  const reasons = scoreRelease({ name: 'Show.S01E01.1080p.HEVC.x265-MeGusta' }, { maxResolutionRank: 3 }).reasons.join(' ');
  assert.match(reasons, /hevc-at-hd/);
});

test('scoring: unmappable WEB-DL stays auto-playable; 7z does not', () => {
  const name = 'FROM.S01E01.1080p.AMZN.WEB-DL.DDP5.1.H.264-FLUX';
  const mapped = scoreRelease({ name, streamClass: 'unmappable' });
  assert.ok(mapped.score > -5000, 'unmappable is a demotion, not a hard skip');
  assert.match(mapped.reasons.join(' '), /stream:unmappable/);
  const dead = scoreRelease({ name, streamClass: 'unsupported' });
  assert.ok(dead.score < -5000, 'true 7z/unsupported stays unplayable');
});

test('scoring: unsupported lossless audio is penalized cleanly (no dilution from a flat FEATURE credit)', () => {
  // v2.3.1: atmos/truehd/dts-hd used to be credited by the flat FEATURE loop AND re-scored by the
  // device-aware passthrough block — diluting the unsupported penalty. The passthrough block is now
  // the sole authority, so on a non-passthrough device the atmos reason is the full negative.
  const r = scoreRelease({ name: 'Movie.2024.2160p.WEB-DL.DDP5.1.Atmos.HEVC-FLUX', sizeBytes: 14e9 }, { maxResolutionRank: 4 }).reasons.join(' ');
  assert.match(r, /unsupported-atmos -45/, 'atmos on a non-passthrough device is the full -45, not diluted');
  assert.doesNotMatch(r, /\batmos \+14\b/, 'the flat FEATURE atmos credit no longer double-counts');
});

test('scoring: Onn-class Android TV prefers lighter 4K WEB sources over huge remuxes', () => {
  const ranked = rankReleases([
    { name: 'Movie.2024.2160p.UHD.BluRay.REMUX.TrueHD.Atmos-FraMeSToR', sizeBytes: 62e9 },
    { name: 'Movie.2024.2160p.WEB-DL.DDP5.1.HEVC-FLUX', sizeBytes: 16e9 },
    { name: 'Movie.2024.2160p.WEBRip.HEVC-GRP', sizeBytes: 8e9 },
  ], {
    maxResolutionRank: 4, preferResolutionRank: 4, exactResolutionRank: 4,
    lowPowerDevice: true, sizePreferenceGB: 10, dolbyVision: false,
  });
  assert.ok(ranked[0].name.includes('WEB-DL'), 'budget Android TV should avoid 4K remux as the default pick');
  assert.ok(ranked.find((r) => r.name.includes('REMUX')), 'heavy remux remains available in ranked sources');
});

test('scoring: budget Android TV defaults to safer 1080p AVC when available', () => {
  const ranked = rankReleases([
    { name: 'Movie.2024.1080p.BluRay.HEVC-LEGi0N', sizeBytes: 5e9 },
    { name: 'Movie.2024.1080p.WEB-DL.H.264-NTb', sizeBytes: 7e9 },
    { name: 'Movie.2024.1080p.WEB-DL.AV1-GRP', sizeBytes: 4e9 },
  ], {
    maxResolutionRank: 3,
    preferResolutionRank: 3,
    lowPowerDevice: true,
  });
  assert.ok(ranked[0].name.includes('H.264-NTb'), 'low-power Android should auto-pick the AVC source first');
  assert.ok(ranked.find((r) => r.name.includes('HEVC-LEGi0N')).score > -5000, 'HEVC remains available as a fallback/manual source');
  assert.ok(ranked[0].reasons.some((r) => r.includes('device-safe-avc')),
    'the compatibility preference is visible in scoring reasons');
});

test('scoring: streamability and health verdicts shape the order (Triboon edge)', () => {
  const ranked = rankReleases([
    { name: 'Movie.2024.1080p.BluRay.x264-FGT', sizeBytes: 9e9, streamClass: 'compressed' },
    { name: 'Movie.2024.1080p.WEB-DL.H.264-NTb', sizeBytes: 7e9, streamClass: 'store', health: 'verified' },
    { name: 'Movie.2024.1080p.BluRay.x264-SPARKS', sizeBytes: 9e9, health: 'blocked' },
  ]);
  assert.ok(ranked[0].name.includes('NTb'), 'verified store release wins');
  assert.ok(ranked[0].score - ranked[1].score > 200, '🐢 compressed clearly demoted');
  assert.ok(ranked[2].score < -5000, 'blocked release is disqualified, not just demoted');
});

// ---------- newznab ----------
function rssFor(items) {
  return `<?xml version="1.0"?><rss xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel>
${items.map((i) => `<item><title>${i.name}</title><link>${i.url}</link>
<enclosure url="${i.url}" length="${i.size}" type="application/x-nzb"/>
<newznab:attr name="size" value="${i.size}"/>${i.imdb ? `<newznab:attr name="imdbid" value="${i.imdb}"/>` : ''}${i.tvdbid ? `<newznab:attr name="tvdbid" value="${i.tvdbid}"/>` : ''}${i.poster ? `<newznab:attr name="poster" value="${i.poster}"/>` : ''}${i.usenetDate ? `<newznab:attr name="usenetdate" value="${i.usenetDate}"/>` : ''}</item>`).join('\n')}
</channel></rss>`;
}

test('newznab: decodes XML entities in titles and urls (dedupe keys stay clean)', () => {
  const xml = rssFor([{ name: 'Tom &amp; Jerry 2024 1080p WEB-DL', url: 'http://x/a?b=1&amp;c=2', size: 4e9 }]);
  const parsed = parseNewznabRss(xml, 'ix');
  assert.strictEqual(parsed[0].name, 'Tom & Jerry 2024 1080p WEB-DL');
  assert.strictEqual(parsed[0].nzbUrl, 'http://x/a?b=1&c=2');
});

test('newznab: TV episodes use tvsearch even when an IMDb id is also present', async () => {
  let seen;
  const srv = http.createServer((req, res) => {
    seen = new URL(req.url, 'http://127.0.0.1');
    res.writeHead(200, { 'content-type': 'application/rss+xml' });
    res.end(rssFor([{ name: 'House.S03E22.1080p.WEB-DL.H.264-NTb', url: 'http://x/house.nzb', size: 2e9 }]));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const rows = await searchIndexer(
      { name: 'ix', url: `http://127.0.0.1:${srv.address().port}`, apikey: 'secret' },
      { q: 'House S03E22', imdbid: 'tt0412142', tvdbid: '73255', season: 3, ep: 22 },
      { timeoutMs: 1000 }
    );
    assert.strictEqual(seen.searchParams.get('t'), 'tvsearch');
    assert.strictEqual(seen.searchParams.get('tvdbid'), '73255');
    assert.strictEqual(seen.searchParams.get('season'), '3');
    assert.strictEqual(seen.searchParams.get('ep'), '22');
    assert.strictEqual(seen.searchParams.get('imdbid'), '0412142', 'IMDb is a tvsearch hint');
    assert.ok(seen.searchParams.get('t') !== 'movie', 'IMDb must not force movie search for an episode');
    assert.strictEqual(rows[0].name, 'House.S03E22.1080p.WEB-DL.H.264-NTb');
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test('scoring: Sources lists over-size-cap remuxes so Largest can reach them', () => {
  const web = { name: 'Cap.Test.2024.1080p.WEB-DL.H.264-NTb', sizeBytes: 5e9, score: 200, nzbUrl: 'http://x/web' };
  const remux = {
    name: 'Cap.Test.2024.1080p.BluRay.REMUX.AVC-EbP', sizeBytes: 60e9, score: -100000,
    nzbUrl: 'http://x/remux', reasons: ['over-size-cap 60.0GB>20GB'],
  };
  const cam = { name: 'Cap.Test.2024.1080p.HDCAM.x264-DKS', sizeBytes: 2e9, score: -8000, nzbUrl: 'http://x/cam' };
  const visible = sourceDrawerCandidates([web, remux, cam], { hideCam: true });
  assert.ok(visible.some((c) => c.name.includes('WEB-DL')));
  assert.ok(visible.some((c) => c.name.includes('REMUX')), 'over-cap remux stays in Sources');
  assert.ok(!visible.some((c) => /HDCAM/.test(c.name)), 'default CAM rule still hides theater rips');
  assert.ok(visible.find((c) => c.name.includes('REMUX')).score < -5000, 'Auto Play still skips the remux');
});

test('scoring: PROPER/REPACK outrank the same release without the tag', () => {
  const plain = scoreRelease({ name: 'Movie.2024.1080p.WEB-DL.H.264-NTb', sizeBytes: 6e9 });
  const proper = scoreRelease({ name: 'Movie.2024.1080p.WEB-DL.PROPER.H.264-NTb', sizeBytes: 6e9 });
  const repack = scoreRelease({ name: 'Movie.2024.1080p.WEB-DL.REPACK.H.264-NTb', sizeBytes: 6e9 });
  assert.ok(proper.score > plain.score, 'PROPER should beat the unfixed sibling');
  assert.ok(repack.score > plain.score, 'REPACK should beat the unfixed sibling');
});

test('newznab: size-desc uses order, not dir', async () => {
  let seen;
  const srv = http.createServer((req, res) => {
    seen = new URL(req.url, 'http://127.0.0.1');
    res.writeHead(200, { 'content-type': 'application/rss+xml' });
    res.end(rssFor([{ name: 'It.2017.1080p.BluRay.REMUX-FGT', url: 'http://x/it.nzb', size: 20e9 }]));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    await searchIndexer(
      { name: 'ix', url: `http://127.0.0.1:${srv.address().port}`, apikey: 'secret' },
      { q: 'It', sort: 'size', dir: 'desc' },
      { timeoutMs: 1000 }
    );
    assert.strictEqual(seen.searchParams.get('sort'), 'size');
    assert.strictEqual(seen.searchParams.get('order'), 'desc');
    assert.strictEqual(seen.searchParams.get('dir'), null);
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test('newznab: minsize is forwarded so remux extras skip tiny encodes', async () => {
  let seen;
  const srv = http.createServer((req, res) => {
    seen = new URL(req.url, 'http://127.0.0.1');
    res.writeHead(200, { 'content-type': 'application/rss+xml' });
    res.end(rssFor([{ name: 'It.2017.1080p.BluRay.REMUX-FGT', url: 'http://x/it.nzb', size: 20e9 }]));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    await searchIndexer(
      { name: 'ix', url: `http://127.0.0.1:${srv.address().port}`, apikey: 'secret' },
      { q: 'It remux', minsize: 1500e6 },
      { timeoutMs: 1000 }
    );
    assert.strictEqual(seen.searchParams.get('minsize'), '1500000000');
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test('opensubs: SRT→VTT conversion + search-query parsing', () => {
  const { srtToVtt, shiftVtt, parseQuery } = require('../server/opensubs');
  const vtt = srtToVtt('1\r\n00:00:01,000 --> 00:00:02,500\r\nHello\r\n');
  assert.ok(vtt.startsWith('WEBVTT\n'), 'VTT header prepended');
  assert.match(vtt, /00:00:01\.000 --> 00:00:02\.500/, 'comma timestamps become dots');
  assert.ok(!vtt.includes('\r'), 'CRLF normalized');
  assert.strictEqual(srtToVtt('WEBVTT\n\nalready vtt'), 'WEBVTT\n\nalready vtt', 'VTT passes through');
  assert.match(shiftVtt(vtt, 0.5), /00:00:01\.500 --> 00:00:03\.000/, 'positive shift moves cues later');
  assert.match(shiftVtt(vtt, -2), /00:00:00\.000 --> 00:00:00\.500/, 'negative shift clamps cue starts at zero');
  const speeding = 'WEBVTT\n\n00:01:00.000 --> 00:01:02.000\nLater\n';
  assert.match(shiftVtt(speeding, 0, 1500, 20), /00:01:02\.000 --> 00:01:04\.100/, 'a framerate slide moves a later cue by the extra seconds');
  // Hours are OPTIONAL in WebVTT ("01:23.456" is valid) — genuine-VTT subs use them, and the
  // manual sync-adjust used to silently no-op on those files (regex demanded HH:MM:SS).
  const hourless = 'WEBVTT\n\n01:23.456 --> 01:27.000 align:middle\nHi\n';
  assert.match(shiftVtt(hourless, 1), /00:01:24\.456 --> 00:01:28\.000/, 'hourless cues shift and normalize to HH:MM:SS');
  assert.deepStrictEqual(parseQuery('The Boys S01E02'), { title: 'The Boys', season: 1, ep: 2, year: null });
  assert.deepStrictEqual(parseQuery('Movie Name 2024'), { title: 'Movie Name', season: null, ep: null, year: 2024 });
});

test('subs: Wyzie file download is authenticated without leaking keys to unrelated hosts', async () => {
  const { downloadSubtitle, _subtitleDownloadUrl } = require('../server/opensubs');
  const seen = [];
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    seen.push({ path: u.pathname, headerKey: req.headers['api-key'], queryKey: u.searchParams.get('key') });
    if (u.pathname === '/c/mock/id/1') {
      if (u.searchParams.get('key') !== 'test-key') {
        res.writeHead(401);
        return res.end('missing key on Wyzie file route');
      }
      res.writeHead(302, { location: '/file.srt?format=srt' });
      return res.end();
    }
    if (u.pathname !== '/file.srt' || u.searchParams.get('key') !== 'test-key') {
      res.writeHead(401);
      return res.end('missing query key');
    }
    res.writeHead(200);
    return res.end('1\r\n00:00:01,000 --> 00:00:02,500\r\nAuthenticated\r\n');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const base = `http://127.0.0.1:${srv.address().port}`;
    const vtt = await downloadSubtitle({ url: `${base}/c/mock/id/1?format=srt`, format: 'srt' }, { key: 'test-key', base });
    assert.ok(vtt.startsWith('WEBVTT'), 'downloaded subtitle converts to WebVTT');
    assert.match(vtt, /Authenticated/);
    assert.ok(seen.some((h) => h.path === '/file.srt' && h.queryKey === 'test-key'),
      'subtitle file redirects keep the Wyzie query key on the next same-host request');
    assert.strictEqual(_subtitleDownloadUrl('http://cdn.example/sub.srt', { key: 'secret', base }),
      'http://cdn.example/sub.srt', 'keys are not appended to unrelated subtitle hosts');
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test('subs: non-UTF-8 subtitle bodies are decoded by language (no mojibake)', async () => {
  const { decodeSubtitleBuffer, downloadSubtitle } = require('../server/opensubs');
  // Unit: windows-1256 Arabic + windows-1251 Cyrillic decode correctly; ASCII/UTF-8 pass through; BOM stripped.
  const arBytes = Buffer.from([0xC7, 0xE1, 0xD3, 0xE1, 0xC7, 0xE5]);
  const ar = decodeSubtitleBuffer(arBytes, 'ar');
  assert.ok(!ar.includes('�'), 'Arabic windows-1256 decodes without replacement chars');
  assert.strictEqual(ar, 'السلاه', 'Arabic windows-1256 maps to the right code points');
  assert.strictEqual(decodeSubtitleBuffer(Buffer.from([0xCF, 0xF0, 0xE8]), 'ru'), 'При', 'Cyrillic windows-1251 decodes correctly');
  assert.strictEqual(decodeSubtitleBuffer(Buffer.from('Hello', 'utf8'), 'en'), 'Hello', 'ASCII unchanged');
  assert.strictEqual(decodeSubtitleBuffer(Buffer.from('café', 'utf8'), 'fr'), 'café', 'valid UTF-8 preserved untouched');
  assert.strictEqual(decodeSubtitleBuffer(Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('WEBVTT', 'utf8')]), 'en'), 'WEBVTT', 'UTF-8 BOM stripped');

  // Integration: a Wyzie download of a windows-1256 SRT keeps the Arabic glyphs in the VTT.
  const srt = Buffer.concat([Buffer.from('1\r\n00:00:01,000 --> 00:00:02,500\r\n', 'latin1'), arBytes, Buffer.from('\r\n', 'latin1')]);
  const srv = http.createServer((req, res) => { res.writeHead(200); res.end(srt); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const base = `http://127.0.0.1:${srv.address().port}`;
    const vtt = await downloadSubtitle({ url: `${base}/x.srt`, format: 'srt', language: 'ar' }, { base });
    assert.ok(vtt.startsWith('WEBVTT'), 'still converts to WebVTT');
    assert.ok(!vtt.includes('�'), 'no mojibake in the served subtitle');
    assert.ok(vtt.includes('السلاه'), 'Arabic text survives the charset decode');
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test('subs: ranking respects forced + SDH preference; declared encoding honored', () => {
  const { rankSubs, decodeSubtitleBuffer } = require('../server/opensubs');
  // Forced / foreign-parts-only never auto-picks over a full sub of the same release — even with far more downloads.
  const fdata = [
    { id: 'full', url: 'u1', format: 'srt', display: 'Show.S01E01.1080p.WEB-DL-GRP', language: 'en', downloadCount: 5 },
    { id: 'forced', url: 'u2', format: 'srt', display: 'Show.S01E01.1080p.WEB-DL-GRP.forced', language: 'en', downloadCount: 9000 },
  ];
  const fr = rankSubs(fdata, 'Show.S01E01.1080p.WEB-DL-GRP', {});
  assert.strictEqual(fr[0].id, 'full', 'a full sub outranks a forced one even with far more downloads');
  assert.strictEqual(fr.find((v) => v.id === 'forced').forced, true, 'forced subs are flagged for the menu');

  // SDH preference: avoid -> dialogue-only wins; prefer -> SDH wins; both stay listed either way.
  const sdata = [
    { id: 'plain', url: 'p', format: 'srt', display: 'Movie.2020.1080p.BluRay-X', language: 'en', isHearingImpaired: false },
    { id: 'sdh', url: 's', format: 'srt', display: 'Movie.2020.1080p.BluRay-X', language: 'en', isHearingImpaired: true, downloadCount: 5000 },
  ];
  assert.strictEqual(rankSubs(sdata, 'Movie.2020.1080p.BluRay-X', { sdhPref: 'avoid' })[0].id, 'plain', 'avoid prefers dialogue-only');
  assert.strictEqual(rankSubs(sdata, 'Movie.2020.1080p.BluRay-X', { sdhPref: 'prefer' })[0].id, 'sdh', 'prefer favors SDH');
  assert.strictEqual(rankSubs(sdata, 'Movie.2020.1080p.BluRay-X', { sdhPref: 'avoid' }).length, 2, 'both variants remain listed');

  // Wyzie returns a per-subtitle `encoding`; honor the declared charset over a UTF-8 assumption.
  assert.strictEqual(decodeSubtitleBuffer(Buffer.from([0xCF, 0xF0, 0xE8]), '', 'windows-1251'), 'При', 'declared windows-1251 decoded correctly');
  assert.strictEqual(decodeSubtitleBuffer(Buffer.from('café', 'utf8'), '', 'UTF-8'), 'café', 'declared UTF-8 passes through');
});

test('opensubs: translated double episodes allow a card label only with an exact file match', () => {
  const { rankSubs, usableVariants, hasConfidentAutoPick } = require('../server/opensubs');
  const opts = { releaseName: 'The.Office.US.S04E05E06.Launch.Party', season: 4, episode: 5, cardEpisode: 3 };
  const row = (ep, hash) => ({
    id: ep, display: 'The.Office.US.S04E0' + ep, format: 'srt',
    url: 'opensubtitles:' + ep, _provider: 'opensubtitles', moviehashMatch: hash,
  });
  const menu = (...rows) => usableVariants(rankSubs(rows, opts.releaseName, opts), opts);
  const exact = menu(row(5, false), row(3, true));
  assert.strictEqual(exact[0].raw.id, 3);
  assert.deepStrictEqual(exact.filter(x => x.selected).map(x => x.raw.id), [3]);
  assert.ok(hasConfidentAutoPick(menu(row(3, true)), opts));
  assert.ok(!hasConfidentAutoPick(menu(row(3, false)), opts));
  assert.ok(!hasConfidentAutoPick(menu(row(2, true)), opts));
  assert.ok(!hasConfidentAutoPick(menu(row(3, true)), { ...opts, cardEpisode: null }));
  assert.deepStrictEqual(menu(row(5, false), row(3, false)).map(x => x.raw.id), [5]);
});

test('opensubs: numbered episodes use the series parent ID, while movie and standalone episode IDs stay direct', () => {
  const { _osSearchUrl } = require('../server/opensubs');
  const series = _osSearchUrl({ imdbId: 'tt0386676', query: 'The Office', season: 1, episode: 1 }).searchParams;
  assert.strictEqual(Number(series.get('parent_imdb_id')), 386676);
  assert.strictEqual(series.has('imdb_id'), false);
  assert.strictEqual(series.get('season_number'), '1');
  assert.strictEqual(series.get('episode_number'), '1');
  const special = _osSearchUrl({ tmdbId: '2316', query: 'The Office', season: 0, episode: 3 }).searchParams;
  assert.strictEqual(special.get('parent_tmdb_id'), '2316');
  assert.strictEqual(special.has('tmdb_id'), false);
  assert.strictEqual(special.get('season_number'), '0');
  assert.strictEqual(special.get('episode_number'), '3');

  const movie = _osSearchUrl({ tmdbId: '12345', query: 'Movie' }).searchParams;
  assert.strictEqual(movie.get('tmdb_id'), '12345');
  assert.strictEqual(movie.has('parent_tmdb_id'), false);
  const standalone = _osSearchUrl({ imdbId: 'tt0991234', query: 'The Office' }).searchParams;
  assert.strictEqual(standalone.get('imdb_id'), '0991234');
  assert.strictEqual(standalone.has('parent_imdb_id'), false);
  assert.strictEqual(standalone.has('episode_number'), false);
});

test('opensubs: primary and title fallback reject another series with the same name and episode number', async () => {
  const { osSearch } = require('../server/opensubs');
  const row = (id, details) => ({
    id: String(id),
    attributes: { release: 'The.Office.S01E01.WEB-DL', files: [{ file_id: id }], feature_details: details },
  });
  const seen = [];
  const srv = http.createServer((req, res) => {
    const params = new URL(req.url, 'http://127.0.0.1').searchParams;
    seen.push(params);
    const byTitle = params.has('query');
    const imdb = params.has('parent_imdb_id');
    const data = imdb ? [
      row(1, { parent_imdb_id: 'tt0290978' }),
      row(2, { parent_imdb_id: 386676, imdb_id: 666001 }),
      row(3, { parent_imdb_id: 'tt00386676' }),
      row(4, undefined),
    ] : byTitle ? [
      row(5, { parent_tmdb_id: '9999' }),
      row(6, { parent_tmdb_id: 2316, tmdb_id: 666002 }),
      row(7, { parent_tmdb_id: '002316' }),
      row(8, { episode_number: 1 }),
    ] : [row(9, { parent_tmdb_id: 9999 })];
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data }));
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  try {
    const opts = { apiKey: 'fixture', base: `http://127.0.0.1:${srv.address().port}`, query: 'The Office S01E01', season: 1, episode: 1, attempts: 1 };
    const primary = await osSearch({ ...opts, imdbId: 'tt0386676' });
    assert.deepStrictEqual(primary.map(r => r.id), ['2', '3', '4']);
    assert.strictEqual(seen.length, 1, 'good matches should avoid an extra provider request');
    const fallback = await osSearch({ ...opts, tmdbId: '2316' });
    assert.deepStrictEqual(fallback.map(r => r.id), ['6', '7', '8']);
    assert.strictEqual(seen.length, 3, 'a page of mismatches is a miss and should trigger the title fallback');
    assert.strictEqual(seen[1].get('parent_tmdb_id'), '2316');
    assert.ok(seen[2].has('query') && !seen[2].has('parent_tmdb_id'));
  } finally { await new Promise((resolve) => srv.close(resolve)); }
});

test('opensubs: osSearch falls back to a TITLE query when an id-keyed search returns nothing', async () => {
  const { osSearch } = require('../server/opensubs');
  const seen = [];
  // A brand-new spin-off (e.g. "Goosebumps: The Vanishing" = tmdb 281666, imdb null) that the
  // provider never mapped to that tmdb id: the id search dead-ends, only the plain title finds it.
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    seen.push(u.search);
    const hasId = ['tmdb_id', 'imdb_id', 'parent_tmdb_id', 'parent_imdb_id'].some(k => u.searchParams.has(k));
    const hasQuery = u.searchParams.has('query');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: (!hasId && hasQuery)
      ? [{ id: '1', attributes: { release: 'The.Vanishing.S01E01.1080p', files: [{ file_id: 9 }] } }]
      : [] }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const base = `http://127.0.0.1:${srv.address().port}/api/v1`;
    const out = await osSearch({ apiKey: 'k', base, tmdbId: '281666', query: 'Goosebumps: The Vanishing S01E01', season: 1, episode: 1, attempts: 1 });
    assert.equal(out.length, 1, 'the title fallback returned the subtitle the id search missed');
    assert.equal(seen.length, 2, 'searched twice: id first, then title fallback');
    assert.ok(seen[0].includes('tmdb_id=281666'), 'first search keyed on the tmdb id');
    assert.strictEqual(new URLSearchParams(seen[0]).get('parent_tmdb_id'), '281666', 'the ID belongs to the show');
    assert.ok(seen[1].includes('query=') && !seen[1].includes('tmdb_id'), 'fallback dropped the id and used the title');
  } finally { srv.close(); }
});

test('opensubs: osSearch does NOT re-search when the id-keyed search already found subtitles', async () => {
  const { osSearch } = require('../server/opensubs');
  let count = 0;
  const srv = http.createServer((req, res) => {
    count++;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: '1', attributes: { release: 'x', files: [{ file_id: 9 }] } }] }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const base = `http://127.0.0.1:${srv.address().port}/api/v1`;
    const out = await osSearch({ apiKey: 'k', base, tmdbId: '281666', query: 'Whatever S01E01', season: 1, episode: 1, attempts: 1 });
    assert.equal(out.length, 1);
    assert.equal(count, 1, 'a successful id search must not trigger the title fallback');
  } finally { srv.close(); }
});

test('subs: auto-match falls through stale subtitle file links', async () => {
  const { fetchOnlineSub, downloadBestSubtitle } = require('../server/opensubs');
  const downloads = [];
  let base;
  const results = () => [
    {
      id: 'dead',
      url: `${base}/dead.srt`,
      format: 'srt',
      display: 'Movie.2024.1080p.WEB-DL-GRP',
      fileName: 'Movie.2024.1080p.WEB-DL-GRP.srt',
    },
    {
      id: 'ok',
      url: `${base}/ok.srt`,
      format: 'srt',
      display: 'Movie.2024.1080p.WEB-DL',
    },
  ];
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/search') {
      assert.strictEqual(u.searchParams.get('key'), 'test-key');
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(results()));
    }
    downloads.push(u.pathname);
    if (u.pathname === '/dead.srt') {
      res.writeHead(401);
      return res.end('stale provider link');
    }
    if (u.pathname === '/ok.srt') {
      res.writeHead(200);
      return res.end('1\r\n00:00:01,000 --> 00:00:02,500\r\nHealthy fallback\r\n');
    }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    base = `http://127.0.0.1:${srv.address().port}`;
    const vtt = await fetchOnlineSub({
      key: 'test-key',
      tmdbId: '123',
      query: 'Movie 2024',
      lang: 'en',
      releaseName: 'Movie.2024.1080p.WEB-DL-GRP.mkv',
      base,
      attempts: 1,
      retryDelayMs: 0,
    });
    assert.match(vtt, /^WEBVTT/);
    assert.match(vtt, /Healthy fallback/);
    assert.deepStrictEqual(downloads, ['/dead.srt', '/ok.srt']);
    downloads.length = 0;
    const preferred = await downloadBestSubtitle(results(), {
      key: 'test-key',
      releaseName: 'Movie.2024.1080p.WEB-DL-GRP.mkv',
      preferredId: 'dead',
      base,
      attempts: 1,
      retryDelayMs: 0,
    });
    assert.match(preferred.vtt, /Healthy fallback/);
    assert.deepStrictEqual(downloads, ['/dead.srt', '/ok.srt']);
    // The caller's sync-state (skip-alass-when-release-matched) must be judged from the sub
    // ACTUALLY served: the release-matched 'dead' pick fell back to the unmatched 'ok' sub, so
    // `served` reports the fallback's metadata — stamping from the chosen pick used to mark
    // fallback subs 'synced' forever (drifting CC + a dead Fix-sync button).
    assert.strictEqual(preferred.served.id, 'ok');
    const { subtitleLooksSynced } = require('../server/opensubs');
    assert.strictEqual(subtitleLooksSynced(preferred.served, 'Movie.2024.1080p.WEB-DL-GRP.mkv'), false);
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test('subs: pickSub matches the sub to OUR release cut (sync depends on it)', () => {
  const { pickSub, rankSubs } = require('../server/opensubs');
  // Wyzie's flat result shape: { id, url, format, display, isHearingImpaired }.
  const data = [
    { id: 1, url: 'http://x/1.srt', format: 'srt', display: 'Show.S01E01.720p.BluRay.x264-GRP' },
    { id: 2, url: 'http://x/2.srt', format: 'srt', display: 'Show.S01E01.1080p.AMZN.WEB-DL-NTb' },
    { id: 3, url: 'http://x/3.sub', format: 'sub', display: 'Show.S01E01.VOBSUB' }, // bitmap — can't become VTT
    { id: 4, format: 'srt', display: 'no url — unusable' },
  ];
  const forWeb = pickSub(data, 'Show.S01E01.1080p.AMZN.WEB-DL.DDP5.1.H.264-NTb.mkv');
  assert.strictEqual(forWeb.id, 2, 'WEB-DL source picks the WEB-DL sub');
  const fromCuts = [
    { id: 'cakes', url: 'http://x/cakes.srt', format: 'srt', display: 'From.S01E10.720p.WEB.H264-CAKES', release: 'From.S01E10.720p.WEB.H264-CAKES' },
    { id: 'amzn', url: 'http://x/amzn.srt', format: 'srt', display: 'From.S01E10.1080p.AMZN.WEB-DL.x265-t3nzin', release: 'From (2022) - S01E10 (1080p AMZN WEB-DL x265 t3nzin)' },
  ];
  assert.strictEqual(pickSub(fromCuts, 'FROM.S01E10.Oh.the.Places.Well.Go.1080p.AMZN.WEB-DL.DDP5.1.H.264-FLUX.mkv', { season: 1, episode: 10 }).id, 'amzn',
    'an Amazon WEB-DL episode must not auto-pick a 720p WEB rip that sits behind the picture');
  const exactFile = [
    { id: 'generic', url: 'http://x/generic.srt', format: 'srt', display: 'Show.S01E01.1080p.WEB-DL' },
    { id: 'exact', url: 'http://x/exact.srt', format: 'srt', fileName: 'Show.S01E01.1080p.AMZN.WEB-DL.DDP5.1.H.264-NTb.srt' },
  ];
  assert.strictEqual(pickSub(exactFile, 'Show.S01E01.1080p.AMZN.WEB-DL.DDP5.1.H.264-NTb.mkv').id, 'exact',
    'exact subtitle file/release matches beat generic same-title rows');
  const runnerCuts = [
    { id: 'playweb', url: 'http://x/pw.srt', format: 'srt', display: 'WEB-DL - PlayWEB', downloads: 9000, fromTrusted: true },
    { id: 'amzn', url: 'http://x/amzn.srt', format: 'srt', display: 'The.Runner.2026.1080p.AMZN.WEB-DL.DDP.5.1.H.264-NTb' },
    { id: 'pirates', url: 'http://x/pirates.srt', format: 'srt', display: 'The.Runner.2026.1080p.AMZN.WEB-DL.DDP.5.1.H.264-PiRaTeS' },
  ];
  const runnerFile = 'The.Runner.2026.1080p.AMZN.WEB-DL.DDP.5.1.H.264-PiRaTeS.mkv';
  assert.strictEqual(pickSub(runnerCuts, runnerFile).id, 'pirates',
    'an Amazon PiRaTeS movie must not auto-pick a popular PlayWEB row');
  assert.strictEqual(pickSub(runnerCuts.filter((d) => d.id !== 'pirates'), runnerFile).id, 'amzn',
    'when the same group is missing, the Amazon WEB-DL still beats PlayWEB');
  const forBlu = pickSub(data, 'Show.S01E01.1080p.BluRay.x264-GRP.mkv');
  assert.strictEqual(forBlu.id, 1, 'BluRay source matches the BluRay sub');
  const normalCut = [
    { id: 'plain', url: 'http://x/plain.srt', format: 'srt', display: 'Sec.Test.2024.WEB-DL-GRP' },
    { id: 'extended', url: 'http://x/extended.srt', format: 'srt', display: 'Sec.Test.2024.Extended.Edition.WEB-DL-GRP' },
  ];
  assert.strictEqual(pickSub(normalCut, 'Sec.Test.2024.WEB-DL-GRP.mkv').id, 'plain',
    'edition-tagged subtitles must not auto-win for normal theatrical-looking releases');
  const rookie = [
    { id: 'e1', url: 'http://x/e1.srt', format: 'srt', display: 'The.Rookie.S01E01.1080p.WEB-DL-GRP' },
    { id: 'e3', url: 'http://x/e3.srt', format: 'srt', display: 'The.Rookie.S01E03.1080p.WEB-DL-GRP' },
    { id: 'show', url: 'http://x/show.srt', format: 'srt', display: 'The.Rookie.1080p.WEB-DL-GRP' },
  ];
  assert.strictEqual(pickSub(rookie, 'The.Rookie.S01E03.1080p.WEB-DL-GRP.mkv').id, 'e3',
    'TV subtitles must prefer the exact episode over same-show/wrong-episode files');
  const hashed = [
    { id: 'e1', url: 'http://x/e1.srt', format: 'srt', display: 'The.Rookie.S01E01.1080p.WEB-DL-GRP' },
    { id: 'e5', url: 'http://x/e5.srt', format: 'srt', display: 'The.Rookie.S01E05.1080p.WEB-DL-GRP' },
  ];
  assert.strictEqual(pickSub(hashed, 'a4f91c0e8b.mkv', { season: 1, episode: 5 }).id, 'e5',
    'a hashed episode file still picks the episode the player is watching');
  assert.notStrictEqual(pickSub(hashed, 'a4f91c0e8b.mkv', { season: 1, episode: 5 }).id, 'e1',
    'episode 5 must not inherit episode 1 dialogue');
  const rookieRanked = rankSubs(rookie, 'The.Rookie.S01E03.1080p.WEB-DL-GRP.mkv');
  assert.strictEqual(rookieRanked[0].id, 'e3', 'the exact episode is the selected subtitle variant');
  assert.match(rookieRanked[0].label, /S01E03 - WEB-DL - GRP/,
    'ranked TV subtitle labels should call out episode, source, and release group');
  assert.ok(rookieRanked.find((v) => v.id === 'e1').score < rookieRanked.find((v) => v.id === 'show').score,
    'wrong-episode subtitle files rank below generic fallback rows');
  const lotr = [
    { id: 10, url: 'http://x/theatrical.srt', format: 'srt', display: 'The.Lord.of.the.Rings.The.Return.of.the.King.2003.Theatrical.1080p.BluRay.x264-GRP' },
    { id: 11, url: 'http://x/extended.srt', format: 'srt', display: 'The.Lord.of.the.Rings.The.Return.of.the.King.2003.Extended.Edition.1080p.BluRay.x264-GRP' },
  ];
  assert.strictEqual(pickSub(lotr, 'The.Lord.of.the.Rings.The.Return.of.the.King.2003.1080p.BluRay.x264-GRP.mkv',
    { durationSeconds: 15796 }).id, 11, 'very long cuts prefer Extended Edition subtitles');
  assert.strictEqual(pickSub(lotr, 'The.Lord.of.the.Rings.The.Return.of.the.King.2003.Theatrical.1080p.BluRay.x264-GRP.mkv').id,
    10, 'explicit theatrical releases prefer theatrical subtitles');
  const ranked = rankSubs(lotr, 'The.Lord.of.the.Rings.The.Return.of.the.King.2003.1080p.BluRay.x264-GRP.mkv',
    { durationSeconds: 15796 });
  assert.strictEqual(ranked[0].id, '11', 'ranked variants expose the same auto-selected extended cut');
  assert.match(ranked[0].label, /Extended/i, 'variant label calls out the cut');
  assert.ok(ranked[0].selected, 'the best automatic match is marked for the UI');
  assert.strictEqual(ranked[1].id, '10', 'alternate cuts remain available instead of disappearing');
  assert.strictEqual(rankSubs(lotr, '', { durationSeconds: 13698 })[0].id, '11',
    'a 3h48 feature still infers an extended cut even if the release name is generic');
  assert.notStrictEqual(pickSub(data, '').id, 3, 'bitmap formats never win');
  assert.ok(pickSub([{ id: 9, format: 'srt' }], '') === undefined, 'url-less results are skipped entirely');
});

test('subs: usableVariants trims the wrong-episode / unplayable rows from the menu', () => {
  const { rankSubs, usableVariants } = require('../server/opensubs');
  // A long-running show (House-style) where the provider returns lots of cross-episode noise +
  // a bitmap. The user is watching S02E05; the menu must NOT advertise the wrong episodes or the
  // bitmap, both of which "don't work" when picked.
  const house = [
    { id: 'right', url: 'http://x/right.srt', format: 'srt', display: 'House.S02E05.1080p.WEB-DL-GRP' },
    { id: 'wrong1', url: 'http://x/w1.srt', format: 'srt', display: 'House.S02E04.1080p.WEB-DL-GRP' },
    { id: 'wrong2', url: 'http://x/w2.srt', format: 'srt', display: 'House.S03E12.720p.HDTV-GRP' },
    { id: 'generic', url: 'http://x/g.srt', format: 'srt', display: 'House.Complete.Series.Pack' },
    { id: 'bitmap', url: 'http://x/b.sub', format: 'sub', display: 'House.S02E05.VOBSUB' },
  ];
  const release = 'House.S02E05.1080p.WEB-DL.DDP5.1.H.264-GRP.mkv';
  const ranked = rankSubs(house, release);
  assert.ok(ranked.some((v) => v.id === 'wrong1'), 'rankSubs still keeps wrong-episode rows for auto-pick/fallback reasoning');
  const menu = usableVariants(ranked, { releaseName: release });
  const ids = menu.map((v) => v.id);
  assert.deepStrictEqual(ids.sort(), ['generic', 'right'], 'menu keeps only the right episode + the generic/no-episode fallback');
  assert.ok(!ids.includes('wrong1') && !ids.includes('wrong2'), 'explicit wrong-episode subs are hidden');
  assert.ok(!ids.includes('bitmap'), 'bitmap (non-text) subs are hidden — they can never render');
  assert.ok(menu.find((v) => v.id === 'right').selected, 'the right episode stays selected after the trim');

  // Movie target (no episode): only the bitmap is unplayable, everything else stays.
  const movie = [
    { id: 'srt', url: 'http://x/m.srt', format: 'srt', display: 'Some.Movie.2024.1080p.WEB-DL-GRP' },
    { id: 'pgs', url: 'http://x/m.sup', format: 'sup', display: 'Some.Movie.2024.PGS' },
  ];
  const mMenu = usableVariants(rankSubs(movie, 'Some.Movie.2024.1080p.WEB-DL-GRP.mkv'), { releaseName: 'Some.Movie.2024.1080p.WEB-DL-GRP.mkv' });
  assert.deepStrictEqual(mMenu.map((v) => v.id), ['srt'], 'movies drop only the unplayable bitmap row');
  const { pickSub, hasConfidentAutoPick } = require('../server/opensubs');
  const marioFile = 'The.Super.Mario.Galaxy.Movie.2026.1080p.BluRay.x264.AAC5.1-LAMA.mkv';
  const mario = [
    { id: 'ff', url: 'http://x/ff.srt', format: 'srt', display: 'Forensic Files - 13x10 - Sex Crimes - Window Watcher', downloads: 9000, fromTrusted: true },
    { id: 'bluray', url: 'http://x/br.srt', format: 'srt', display: 'The.Super.Mario.Galaxy.Movie.2026.1080p.BluRay.x264-PSA' },
  ];
  assert.strictEqual(pickSub(mario, marioFile).id, 'bluray', 'a movie does not auto-pick a TV episode caption');
  const onlyEpisode = rankSubs([mario[0]], marioFile);
  assert.strictEqual(usableVariants(onlyEpisode, { releaseName: marioFile }).length, 0, 'the menu hides a TV episode when that is the only movie hit');
  assert.strictEqual(hasConfidentAutoPick(onlyEpisode, { releaseName: marioFile }), false, 'auto-pick would rather show no captions than the wrong show');

  // Degrade gracefully: if EVERY result is a wrong episode, do not return an empty menu.
  const allWrong = [
    { id: 'a', url: 'http://x/a.srt', format: 'srt', display: 'House.S01E01.WEB-DL-GRP' },
    { id: 'b', url: 'http://x/b.srt', format: 'srt', display: 'House.S01E02.WEB-DL-GRP' },
  ];
  const fallback = usableVariants(rankSubs(allWrong, release), { releaseName: release });
  assert.strictEqual(fallback.length, 2, 'when nothing matches the episode we keep best-effort rows rather than show nothing');
  assert.ok(fallback.some((v) => v.selected), 'a best-effort row is still marked selected');
});

test('subs: Office two-part files stay with both halves and the cut follows the runtime', () => {
  const { pickSub, rankSubs, usableVariants, distinctVariants } = require('../server/opensubs');
  // Niagara is one hour that the catalog splits into episode 4 and episode 5.
  // The subtitle is named S06E04-E05. Episode 5 must still be allowed to use it.
  const niagara = [
    { id: 'both', url: 'http://x/both.srt', format: 'srt', display: 'The.Office.US.S06E04-E05.Niagara.720p.BluRay.x264-CLUE' },
    { id: 'only4', url: 'http://x/e4.srt', format: 'srt', display: 'The.Office.US.S06E04.720p.BluRay.x264-CLUE' },
  ];
  const playing5 = 'The.Office.US.S06E05.720p.BluRay.x264-CLUE.mkv';
  const menu = usableVariants(rankSubs(niagara, playing5, { season: 6, episode: 5 }), { releaseName: playing5, season: 6, episode: 5 });
  assert.ok(menu.some((v) => v.id === 'both'), 'episode 5 keeps the subtitle that covers E04 and E05');
  assert.ok(!menu.some((v) => v.id === 'only4'), 'a file that is only episode 4 stays hidden');

  // Launch Party is about 42 minutes. The disc subtitle and the first-half subtitle
  // are the wrong clock. The row that says both parts is the one that matches.
  const launch = [
    { id: 'hour', url: 'http://x/hour.srt', format: 'srt', display: 'The Office S04E03 Launch Party (Pt1)&(Pt2)' },
    { id: 'dvd', url: 'http://x/dvd.srt', format: 'srt', display: 'Office S04E03 Launch Party.DVD.NonHI.en', downloadCount: 5000, fromTrusted: true },
    { id: 'half', url: 'http://x/half.srt', format: 'srt', display: 'The.Office.US.S04E03.Launch.Party.Part.1.1080p.WEB-DL.x264-XEON' },
  ];
  const file = 'The.Office.US.S04E03.1080p.WEB-DL.x264-NTb.mkv';
  assert.strictEqual(pickSub(launch, file, { durationSeconds: 42 * 60, season: 4, episode: 3 }).id, 'hour', 'a 42-minute play picks the two-part subtitle');
  assert.notStrictEqual(pickSub(launch, file, { durationSeconds: 22 * 60, season: 4, episode: 3 }).id, 'hour', 'a 22-minute play does not pick the glued hour');
  const rows = distinctVariants(rankSubs(launch, file, { durationSeconds: 42 * 60, season: 4, episode: 3 }), { season: 4, episode: 3 });
  assert.ok(rows.some((v) => /Both parts/.test(v.label)), 'the glued hour stays as its own row');
  assert.ok(rows.some((v) => /DVD/.test(v.label)), 'the disc subtitle stays visible instead of being the only choice');
});

test('subs: provider priority wins ties but never beats correctness signals', () => {
  const { rankSubs } = require('../server/opensubs');
  const release = 'Some.Show.S01E02.1080p.WEB-DL-GRP.mkv';
  // Two comparable generic subs, one per provider (Wyzie entries carry no _provider tag).
  const comparable = [
    { id: 'wy', url: 'http://x/wy.srt', format: 'srt', display: 'Some.Show.S01E02.WEBRip' },
    { id: 'os', url: 'opensubtitles:1', _osFileId: 1, format: 'srt', display: 'Some.Show.S01E02.WEBRip', _provider: 'opensubtitles' },
  ];
  assert.strictEqual(rankSubs(comparable, release, { preferProvider: 'opensubtitles' })[0].id, 'os',
    'OpenSubtitles-first promotes the OS sub between comparable results');
  assert.strictEqual(rankSubs(comparable, release, { preferProvider: 'wyzie' })[0].id, 'wy',
    'Wyzie-first promotes the Wyzie sub between comparable results');
  // Correctness still outranks preference: a moviehash-exact OS sub beats a preferred Wyzie one,
  // and a right-episode Wyzie sub beats a preferred wrong-episode OS one.
  const hash = [
    { id: 'wy', url: 'http://x/wy.srt', format: 'srt', display: 'Some.Show.S01E02.WEBRip' },
    { id: 'os-hash', url: 'opensubtitles:2', _osFileId: 2, format: 'srt', display: 'other-name', moviehashMatch: true, _provider: 'opensubtitles' },
  ];
  assert.strictEqual(rankSubs(hash, release, { preferProvider: 'wyzie' })[0].id, 'os-hash',
    'a hash-exact match beats the preferred provider');
  const wrongEp = [
    { id: 'wy-right', url: 'http://x/r.srt', format: 'srt', display: 'Some.Show.S01E02.WEBRip' },
    { id: 'os-wrong', url: 'opensubtitles:3', _osFileId: 3, format: 'srt', display: 'Some.Show.S01E05.WEBRip', _provider: 'opensubtitles' },
  ];
  assert.strictEqual(rankSubs(wrongEp, release, { preferProvider: 'opensubtitles' })[0].id, 'wy-right',
    'the right episode beats the preferred provider');
});

test('subs: OpenSubtitles adds a title text-query fallback for old/obscure titles with no catalog id', () => {
  const { _osSearchUrl } = require('../server/opensubs');
  // No id at all → obscure title. The old id/hash-only search dead-ended in "no subtitles"; a
  // plain title (+year) query is the only thing that finds subs for a film TMDB never matched.
  const obscure = _osSearchUrl({ query: 'The Forgotten Reel 1974', lang: 'en' });
  assert.strictEqual(obscure.searchParams.get('query'), 'The Forgotten Reel', 'title text query is sent when there is no id');
  assert.strictEqual(obscure.searchParams.get('year'), '1974', 'year narrows same-name/remake matches');

  // A TV episode with no id still text-searches, and still scopes to the exact episode.
  const tv = _osSearchUrl({ query: 'Obscure Show S03E07', lang: 'en' });
  assert.strictEqual(tv.searchParams.get('query'), 'Obscure Show', 'episode title text-searches too');
  assert.strictEqual(tv.searchParams.get('season_number'), '3');
  assert.strictEqual(tv.searchParams.get('episode_number'), '7');

  const special = _osSearchUrl({ query: 'Obscure Show', season: 0, episode: 4, lang: 'en' });
  assert.strictEqual(special.searchParams.get('season_number'), '0', 'explicit season-zero specials remain scoped');
  assert.strictEqual(special.searchParams.get('episode_number'), '4');

  // When a structured id IS present, follow OpenSubtitles guidance: key on the id, NOT free text.
  const byId = _osSearchUrl({ imdbId: 'tt0111161', query: 'The Shawshank Redemption 1994', lang: 'en' });
  assert.strictEqual(byId.searchParams.get('imdb_id'), '0111161', 'imdb id is used when present');
  assert.strictEqual(byId.searchParams.get('query'), null, 'text query is NOT mixed with an id search');

  // moviehash alone (streamed file, no id, no title) is still a valid search and must not throw.
  assert.doesNotThrow(() => _osSearchUrl({ moviehash: '8e245d9679d31e12', lang: 'en' }));
  // Nothing to search on at all → explicit error rather than a bogus empty query.
  assert.throws(() => _osSearchUrl({ lang: 'en' }), /moviehash, catalog id, or title/);
});

test('subs: the subtitle list counts a converted ASS row of this episode as confident (second check 3.5.5)', () => {
  const { rankSubs, hasConfidentAutoPick } = require('../server/opensubs');
  const release = 'Some.Anime.S01E05.1080p.WEB-DL-GRP.mkv';
  const assOnly = rankSubs([
    { id: 'a', url: 'http://x/a.ass', format: 'ass', display: 'Some.Anime.S01E05.1080p.WEB-DL-GRP' },
  ], release);
  // 3.5.4 started this row on its own (the page asked for its id). The list's flag keeps that.
  assert.ok(hasConfidentAutoPick(assOnly, { releaseName: release, convertsAss: true }), 'an ASS row of this episode may start on its own');
  // The server's own no-row auto pick is unchanged.
  assert.ok(!hasConfidentAutoPick(assOnly, { releaseName: release }), 'the plain auto pick rule stays text-only');
  const assWrong = rankSubs([
    { id: 'w', url: 'http://x/w.ass', format: 'ass', display: 'Some.Anime.S01E04.1080p.WEB-DL-GRP' },
  ], release);
  assert.ok(!hasConfidentAutoPick(assWrong, { releaseName: release, convertsAss: true }), 'another episode is still refused');
  const image = rankSubs([{ id: 'i', url: 'http://x/i.sub', format: 'sub', display: 'Some.Anime.S01E05.1080p.WEB-DL-GRP' }], release);
  assert.ok(!hasConfidentAutoPick(image, { releaseName: release, convertsAss: true }), 'an image subtitle never counts');
});

test('subs: hasConfidentAutoPick guards the automatic pick against wrong-episode-only results', () => {
  const { rankSubs, hasConfidentAutoPick } = require('../server/opensubs');
  const release = 'House.S02E05.1080p.WEB-DL-GRP.mkv';
  const right = rankSubs([
    { id: 'r', url: 'http://x/r.srt', format: 'srt', display: 'House.S02E05.WEB-DL-GRP' },
    { id: 'w', url: 'http://x/w.srt', format: 'srt', display: 'House.S02E04.WEB-DL-GRP' },
  ], release);
  assert.ok(hasConfidentAutoPick(right, { releaseName: release }), 'a right-episode match is a confident auto-pick');
  const generic = rankSubs([{ id: 'g', url: 'http://x/g.srt', format: 'srt', display: 'House.Complete.Pack' }], release);
  assert.ok(hasConfidentAutoPick(generic, { releaseName: release }), 'a generic/no-episode row is acceptable to auto-serve');
  const allWrong = rankSubs([
    { id: 'a', url: 'http://x/a.srt', format: 'srt', display: 'House.S01E01.WEB-DL-GRP' },
    { id: 'b', url: 'http://x/b.srt', format: 'srt', display: 'House.S03E09.WEB-DL-GRP' },
  ], release);
  assert.ok(!hasConfidentAutoPick(allWrong, { releaseName: release }),
    'when EVERY result is a confirmed different episode there is no confident auto-pick (report no-subs, do not feed wrong dialogue)');
  const hashedName = 'a4f91c0e8b.mkv';
  const hashedWrong = rankSubs([
    { id: 'a', url: 'http://x/a.srt', format: 'srt', display: 'House.S01E01.WEB-DL-GRP' },
  ], hashedName, { season: 2, episode: 5 });
  assert.ok(!hasConfidentAutoPick(hashedWrong, { releaseName: hashedName, season: 2, episode: 5 }),
    'a hashed file still refuses another episode when the player said which episode this is');
  const movie = rankSubs([{ id: 'm', url: 'http://x/m.srt', format: 'srt', display: 'Some.Movie.2024.WEB-DL' }], 'Some.Movie.2024.WEB-DL.mkv');
  assert.ok(hasConfidentAutoPick(movie, { releaseName: 'Some.Movie.2024.WEB-DL.mkv' }), 'movies (no episode) auto-pick any text sub');
});

test('subs: popularity/trust break ties without overriding release or episode matches', () => {
  const { rankSubs, pickSub } = require('../server/opensubs');
  // Two equally-generic English subs for the same movie: the far more downloaded one should win.
  const tie = [
    { id: 'rare', url: 'http://x/rare.srt', format: 'srt', display: 'Some.Movie.2024.1080p.WEB-DL', downloadCount: 3 },
    { id: 'popular', url: 'http://x/pop.srt', format: 'srt', display: 'Some.Movie.2024.1080p.WEB-DL', downloadCount: 5000, fromTrusted: true },
  ];
  assert.strictEqual(pickSub(tie, 'Some.Movie.2024.1080p.WEB-DL-GRP.mkv').id, 'popular',
    'among equal-quality matches the popular/trusted sub is the default pick');
  // But popularity must NOT beat a real release-name match, and must NEVER beat the right episode.
  const release = [
    { id: 'exactBlu', url: 'http://x/blu.srt', format: 'srt', display: 'Some.Movie.2024.1080p.BluRay.x264-GRP', downloadCount: 1 },
    { id: 'popularWeb', url: 'http://x/web.srt', format: 'srt', display: 'Some.Movie.2024.1080p.WEB-DL-OTHER', downloadCount: 999999 },
  ];
  assert.strictEqual(pickSub(release, 'Some.Movie.2024.1080p.BluRay.x264-GRP.mkv').id, 'exactBlu',
    'a popular wrong-cut sub never beats the matching release cut');
  const ep = [
    { id: 'rightEp', url: 'http://x/e.srt', format: 'srt', display: 'House.S02E05.WEB-DL-GRP', downloadCount: 2 },
    { id: 'popularWrongEp', url: 'http://x/we.srt', format: 'srt', display: 'House.S02E04.WEB-DL-GRP', downloadCount: 999999 },
  ];
  assert.strictEqual(rankSubs(ep, 'House.S02E05.1080p.WEB-DL-GRP.mkv')[0].id, 'rightEp',
    'a hugely popular wrong-episode sub never out-ranks the correct episode');
});

test('subs: variant labels are distinct and fall back to the release name, not "Subtitle version"', () => {
  const { rankSubs } = require('../server/opensubs');
  // Results with no episode/source/group structure must not all collapse to one label.
  const blank = [
    { id: 'a', url: 'http://x/a.srt', format: 'srt', display: 'House.MD.Season.2.Complete' },
    { id: 'b', url: 'http://x/b.srt', format: 'srt', display: 'House.M.D.S02.PROPER' },
  ];
  const ranked = rankSubs(blank, '');
  const labels = ranked.map((v) => v.label);
  assert.ok(!labels.some((l) => /^Subtitle version$/i.test(l)), 'rows fall back to the readable release name');
  assert.strictEqual(new Set(labels).size, labels.length, 'no two rows share an identical label');
  // Genuinely identical display strings still get disambiguated with a numeric suffix.
  const dupe = rankSubs([
    { id: '1', url: 'http://x/1.srt', format: 'srt', display: 'House' },
    { id: '2', url: 'http://x/2.srt', format: 'srt', display: 'House' },
  ], '');
  assert.strictEqual(new Set(dupe.map((v) => v.label)).size, 2, 'duplicate display strings are still made unique');
});

test('subs: sync shift is one gap, and a multi-minute jump is rejected', () => {
  const { syncShiftMs, windowSrt } = require('../server/opensubs');
  const line = (n, start, text) => `${n}\n${start} --> ${start.replace(/,000$/, ',400')}\n${text}`;
  const input = [
    line(1, '00:00:00,000', 'one'),
    line(2, '00:00:02,000', 'two'),
    line(3, '00:00:04,000', 'three'),
    line(4, '00:00:06,000', 'four'),
  ].join('\n\n');
  const later = [
    line(1, '00:00:03,200', 'one'),
    line(2, '00:00:05,200', 'two'),
    line(3, '00:00:07,200', 'three'),
    line(4, '00:00:09,200', 'four'),
  ].join('\n\n');
  const jumped = [
    line(1, '00:24:00,000', 'one'),
    line(2, '00:24:02,000', 'two'),
    line(3, '00:24:04,000', 'three'),
    line(4, '00:24:06,000', 'four'),
  ].join('\n\n');
  assert.equal(syncShiftMs(input, later), 3200);
  assert.equal(syncShiftMs(input, jumped), null);
  const movie = [
    line(1, '00:00:10,000', 'open'),
    line(2, '01:05:10,000', 'now'),
    line(3, '01:05:12,000', 'still'),
    line(4, '01:05:14,000', 'here'),
    line(5, '01:05:16,000', 'talking'),
    line(6, '01:40:00,000', 'end'),
  ].join('\n\n');
  const slice = windowSrt(movie, 65 * 60 * 1000, 120000);
  assert.equal(slice.count, 4);
  assert.match(slice.srt, /00:00:10,000 -->/);
  assert.doesNotMatch(slice.srt, /open|end/);
});

test('subs: a one-second gap keeps the playhead slice when a neighbour line disagrees', () => {
  const { pickAgreedSyncShift } = require('../server/opensubs');
  // Lanterns S01E02: the minute you are watching is about 1s late, and the next
  // slice locked onto a different line. The playhead answer stays.
  assert.deepEqual(pickAgreedSyncShift([-1007, 2279, -980]), { shiftMs: -1007, agreed: 2 });
  // A bad first slice (0.2s) against a real 5.2s gap loses to the two slices that agree.
  assert.deepEqual(pickAgreedSyncShift([200, 5200, 5000]), { shiftMs: 5200, agreed: 2 });
  assert.deepEqual(pickAgreedSyncShift([-1100, -1000]), { shiftMs: -1100, agreed: 2 });
  assert.equal(pickAgreedSyncShift([-1007, 2279]), null);
  assert.equal(pickAgreedSyncShift([200, 5200, -3000]), null);
});

test('subs: a short exchange does not get to veto the conversation you are watching', () => {
  const { nextStrongSyncWindow, syncSliceIsStrong } = require('../server/opensubs');
  assert.equal(syncSliceIsStrong(4, 6300), false);
  assert.equal(syncSliceIsStrong(8, 23700), true);
  const line = (n, start, text) => `${n}\n${start} --> ${start.replace(/,000$/, ',400')}\n${text}`;
  // 38:50 is four lines in six seconds. The real back-and-forth is forty seconds earlier.
  const srt = [
    line(1, '00:38:11,000', 'one'),
    line(2, '00:38:16,000', 'two'),
    line(3, '00:38:21,000', 'three'),
    line(4, '00:38:22,000', 'thanks'),
    line(5, '00:38:24,000', 'decaf'),
    line(6, '00:38:26,000', 'of course'),
    line(7, '00:38:28,000', 'yeah'),
  ].join('\n\n');
  const witness = nextStrongSyncWindow(srt, 2330 * 1000, -1);
  assert.equal(witness.originMs, 2290 * 1000);
  assert.ok(witness.spanMs >= 12000);
  const { syncWitnessWindow } = require('../server/opensubs');
  assert.equal(syncWitnessWindow(srt, 2330 * 1000, -1).originMs, 2290 * 1000);
});

test('subs: the conversation next door beats the theme song', () => {
  const { syncWitnessWindow } = require('../server/opensubs');
  const line = (n, start, text) => `${n}\n${start} --> ${start.replace(/,000$/, ',400')}\n${text}`;
  const srt = [
    line(1, '00:01:40,000', 'theme one'),
    line(2, '00:01:48,000', 'theme two'),
    line(3, '00:01:56,000', 'theme three'),
    line(4, '00:02:04,000', 'theme four'),
    line(5, '00:02:12,000', 'theme five'),
    line(6, '00:02:32,000', 'jim'),
    line(7, '00:02:38,000', 'pam'),
    line(8, '00:02:44,000', 'dwight'),
    line(9, '00:02:50,000', 'michael'),
    line(10, '00:02:56,000', 'andy'),
  ].join('\n\n');
  assert.equal(syncWitnessWindow(srt, 180 * 1000, -1).originMs, 150 * 1000);
});

test('subs: a quiet opening still finds the next spoken stretch', () => {
  const { speechWindow } = require('../server/opensubs');
  const line = (n, start, text) => `${n}\n${start} --> ${start.replace(/,000$/, ',400')}\n${text}`;
  const logos = [
    line(1, '00:02:10,000', 'one'),
    line(2, '00:02:12,000', 'two'),
    line(3, '00:02:14,000', 'three'),
    line(4, '00:02:16,000', 'four'),
  ].join('\n\n');
  const found = speechWindow(logos, 0);
  assert.ok(found, 'logos with speech a minute later still sync');
  assert.ok(found.originMs >= 20000 && found.originMs <= 130000);
  assert.equal(found.count, 4);
  const talking = [
    line(1, '00:10:00,000', 'one'),
    line(2, '00:10:02,000', 'two'),
    line(3, '00:10:04,000', 'three'),
    line(4, '00:10:06,000', 'four'),
  ].join('\n\n');
  const stay = speechWindow(talking, (10 * 60 - 20) * 1000);
  assert.equal(stay.originMs, (10 * 60 - 20) * 1000);
});

test('subs: subSyncResultOk rejects corrupt alass alignments (cue count must be preserved)', () => {
  const { subSyncResultOk } = require('../server/opensubs');
  const cue = (a, b, t) => `00:00:0${a},000 --> 00:00:0${b},000\n${t}\n`;
  const input = [cue(1, 2, 'one'), cue(3, 4, 'two'), cue(5, 6, 'three')].join('\n');
  const reTimed = [cue(2, 3, 'one'), cue(4, 5, 'two'), cue(6, 7, 'three')].join('\n'); // same 3 cues, shifted
  assert.ok(subSyncResultOk(input, reTimed), 'a correctly re-timed sub with the same cue count is accepted');
  assert.ok(!subSyncResultOk(input, ''), 'empty alass output is rejected');
  assert.ok(!subSyncResultOk(input, 'WEBVTT\n\nno timestamps here'), 'output without timestamps is rejected');
  assert.ok(!subSyncResultOk(input, [cue(1, 2, 'only one')].join('\n')), 'dropping most cues is rejected as corrupt');
  // Tiny tolerance: one extra/blank cue on a large sub is still accepted.
  const big = Array.from({ length: 100 }, (_, i) => cue(1, 2, 'line' + i)).join('\n');
  const bigPlus1 = big + '\n' + cue(9, 9, 'trailing');
  assert.ok(subSyncResultOk(big, bigPlus1), 'a single trailing cue within tolerance is accepted');
  const bigDropped = Array.from({ length: 80 }, (_, i) => cue(1, 2, 'line' + i)).join('\n');
  assert.ok(!subSyncResultOk(big, bigDropped), 'dropping 20% of cues exceeds tolerance and is rejected');
});

test('subs: distinctVariants collapses Wyzie mirror-duplicate rows into a few meaningful choices', () => {
  const { rankSubs, usableVariants, distinctVariants } = require('../server/opensubs.js');
  // Mirrors what live Wyzie returns for an episode: one BluRay + one HDTV + one SDH, plus a pile of
  // interchangeable generic English SRTs (no source info) re-uploaded across sites.
  const release = 'House.S02E05.1080p.BluRay.x264-DON.mkv';
  const data = [
    { id: 'blu', url: 'http://x/blu.srt', format: 'srt', display: 'House.S02E05.1080p.BluRay-DON', language: 'en' },
    { id: 'hdtv', url: 'http://x/hdtv.srt', format: 'srt', display: 'House.S02E05.720p.HDTV-LOL', language: 'en' },
    { id: 'sdh', url: 'http://x/sdh.srt', format: 'srt', display: 'House.S02E05.WEB-DL', language: 'en', isHearingImpaired: true },
  ];
  for (let i = 0; i < 8; i++) data.push({ id: 'gen' + i, url: `http://x/g${i}.srt`, format: 'srt', display: 'House.S02E05', language: 'en', downloadCount: i });
  const trimmed = usableVariants(rankSubs(data, release), { releaseName: release }).slice(0, 12);
  const menu = distinctVariants(trimmed);
  assert.ok(menu.length <= 5, `12 near-identical rows collapse to a handful of distinct choices (got ${menu.length})`);
  // The 8 generic English SRTs collapse to ONE row that records how many it stood in for.
  const generic = menu.find((v) => !/blu|hdtv|web/i.test(String(v.raw.display)) || /House\.S02E05$/.test(v.raw.display));
  assert.ok(menu.some((v) => v.dupes >= 6), 'the interchangeable generic mirrors collapse into one row with a dupes count');
  assert.ok(menu.some((v) => /BluRay/i.test(v.label)), 'the distinct BluRay source is preserved as its own choice');
  assert.ok(menu.some((v) => v.hearingImpaired), 'the SDH variant survives as a distinct choice');
  assert.ok(menu.some((v) => v.selected), 'a row stays selected after collapse');
  assert.strictEqual(menu.find((v) => v.selected).id, 'blu', 'the release-matched BluRay sub is the auto-pick');
});

test('subs: Wyzie search sends catalog id + episode but NO slow release/file hints', async () => {
  const { searchOnlineSubs } = require('../server/opensubs');
  let seen;
  const srv = http.createServer((req, res) => {
    seen = new URL(req.url, 'http://127.0.0.1');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify([{ id: 'ok', url: 'http://x/sub.srt', format: 'srt', display: 'Show.S01E01.1080p.WEB-DL-GRP' }]));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const release = 'Show.S01E01.1080p.AMZN.WEB-DL.DDP5.1.H.264-NTb.mkv';
    await searchOnlineSubs({
      tmdbId: '123', query: 'Show S01E01', lang: 'en', releaseName: release,
      base: `http://127.0.0.1:${srv.address().port}`,
    });
    assert.strictEqual(seen.searchParams.get('id'), '123');
    assert.strictEqual(seen.searchParams.get('source'), 'all');
    assert.strictEqual(seen.searchParams.get('season'), '1');
    assert.strictEqual(seen.searchParams.get('episode'), '1');
    // Release/file hints are deliberately NOT sent: measured on a live key, that hinted lookup is
    // ~2x slower (~10s) AND almost always 400s "no matching release". We rank by release/episode/
    // edition LOCALLY in rankSubs, so the hint added latency for nothing.
    assert.strictEqual(seen.searchParams.has('release'), false, 'no slow release hint sent to Wyzie');
    assert.strictEqual(seen.searchParams.has('origin'), false);
    assert.strictEqual(seen.searchParams.has('fileName'), false);
    assert.strictEqual(seen.searchParams.has('file'), false);
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test('subs: explicit season/episode override the query so the right episode reaches Wyzie', async () => {
  const { searchOnlineSubs } = require('../server/opensubs');
  let seen;
  const srv = http.createServer((req, res) => {
    seen = new URL(req.url, 'http://127.0.0.1');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify([{ id: 'ok', url: 'http://x/sub.srt', format: 'srt', display: 'Show.S02E05.1080p.WEB-DL-GRP' }]));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    // The remembered query carries NO episode (the regression: a play route never stamped SxxExx).
    // The player now sends season/episode explicitly, so Wyzie must still be asked for exactly S02E05
    // rather than the whole show.
    await searchOnlineSubs({
      tmdbId: '123', query: 'Show', season: 2, episode: 5, lang: 'en',
      base: `http://127.0.0.1:${srv.address().port}`,
    });
    assert.strictEqual(seen.searchParams.get('season'), '2', 'explicit season is sent even with an episode-less query');
    assert.strictEqual(seen.searchParams.get('episode'), '5', 'explicit episode is sent even with an episode-less query');

    // And explicit params WIN over a stale/wrong SxxExx left in the query string.
    await searchOnlineSubs({
      tmdbId: '123', query: 'Show S01E09', season: 2, episode: 5, lang: 'en',
      base: `http://127.0.0.1:${srv.address().port}`,
    });
    assert.strictEqual(seen.searchParams.get('season'), '2', 'explicit season overrides a stale query SxxExx');
    assert.strictEqual(seen.searchParams.get('episode'), '5', 'explicit episode overrides a stale query SxxExx');
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test('subs: Wyzie search prefers IMDb id when available for paid provider coverage', async () => {
  const { searchOnlineSubs, _wyzieCatalogId } = require('../server/opensubs');
  let seen;
  const srv = http.createServer((req, res) => {
    seen = new URL(req.url, 'http://127.0.0.1');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify([{ id: 'ok', url: 'http://x/sub.srt', format: 'srt', display: 'Catch.Me.If.You.Can.2002.WEB-DL' }]));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    await searchOnlineSubs({
      tmdbId: '640', imdbId: 'TT0264464', query: 'Catch Me If You Can 2002', lang: 'en',
      base: `http://127.0.0.1:${srv.address().port}`,
    });
    assert.strictEqual(_wyzieCatalogId({ tmdbId: '640', imdbId: 'TT0264464' }), 'tt0264464');
    assert.strictEqual(seen.searchParams.get('id'), 'tt0264464',
      'IMDb ids keep the tt prefix for providers that match by IMDb');
    assert.strictEqual(seen.searchParams.get('source'), 'all',
      'paid keys query every enabled Wyzie provider');
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

// A response that TRICKLES (a byte under every idle window) defeats socket timeouts — only a
// hard total deadline stops it. Same lesson as the NNTP stall bug: timeouts on every wire.
test('subs: Wyzie search is a single ID-only call (no wasted release-filter round-trip)', async () => {
  const { searchOnlineSubs } = require('../server/opensubs');
  const seen = [];
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    seen.push(u);
    // A real Wyzie 400s a release-hinted query — if we ever sent one again this mock would surface it.
    if (u.searchParams.has('release')) {
      res.writeHead(400, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ message: 'No matching release found' }));
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify([{ id: 'fallback', url: 'http://x/sub.srt', format: 'srt', display: 'Show.S01E01.1080p.WEB-DL-GRP' }]));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const rows = await searchOnlineSubs({
      tmdbId: '123', query: 'Show S01E01', lang: 'en', releaseName: 'Show.S01E01.Unknown.Release-GRP.mkv',
      base: `http://127.0.0.1:${srv.address().port}`,
    });
    assert.strictEqual(rows[0].id, 'fallback');
    assert.strictEqual(seen.length, 1, 'exactly one Wyzie call — the slow release-hinted round-trip was removed');
    assert.strictEqual(seen[0].searchParams.has('release'), false, 'release filters are never sent');
    assert.strictEqual(seen[0].searchParams.get('id'), '123');
    assert.strictEqual(seen[0].searchParams.get('season'), '1');
    assert.strictEqual(seen[0].searchParams.get('episode'), '1');
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test('subs: Wyzie no-subtitles response is a clean no-results error', async () => {
  const { searchOnlineSubs, _isNoSubtitleError } = require('../server/opensubs');
  let calls = 0;
  const srv = http.createServer((req, res) => {
    calls++;
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ message: 'No subtitles found' }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    await assert.rejects(searchOnlineSubs({
      tmdbId: '123', query: 'Unknown Show S01E01', lang: 'en',
      base: `http://127.0.0.1:${srv.address().port}`,
      attempts: 1,
      retryDelayMs: 0,
    }), (e) => {
      assert.strictEqual(_isNoSubtitleError(e), true);
      assert.strictEqual(e.permanent, true);
      assert.match(e.message, /no en subtitles found/i);
      return true;
    });
    assert.strictEqual(calls, 1, 'no-results responses do not retry as transient failures');
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test('opensubs/trakt: hard deadline kills trickling responses; redirect loops bounded', async () => {
  const { _request: osReq } = require('../server/opensubs');
  const { _request: tkReq } = require('../server/trakt');
  const trickle = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    const t = setInterval(() => res.write('x'), 50);
    res.on('close', () => clearInterval(t));
  });
  await new Promise((r) => trickle.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${trickle.address().port}`;
  let t0 = Date.now();
  await assert.rejects(osReq('GET', base + '/sub', { deadlineMs: 300 }), /deadline/, 'opensubs trickle hits the deadline');
  assert.ok(Date.now() - t0 < 5000, 'rejected by the deadline, not a long idle timeout');
  const oldBase = process.env.TRAKT_BASE;
  process.env.TRAKT_BASE = base;
  try {
    t0 = Date.now();
    await assert.rejects(tkReq('/oauth/token', { deadlineMs: 300 }), /deadline/, 'trakt trickle hits the deadline');
    assert.ok(Date.now() - t0 < 5000, 'trakt rejected by the deadline');
  } finally {
    if (oldBase === undefined) delete process.env.TRAKT_BASE; else process.env.TRAKT_BASE = oldBase;
  }
  const loop = http.createServer((req, res) => { res.writeHead(302, { location: '/again' }); res.end(); });
  await new Promise((r) => loop.listen(0, '127.0.0.1', r));
  await assert.rejects(osReq('GET', `http://127.0.0.1:${loop.address().port}/a`, {}), /redirect loop/, 'self-redirect bounded');
  trickle.close(); loop.close();
});

// A minimal Trakt harness: mutable settings for tokens, a fake store for the outbox.
function traktFixture(tokens, outbox = {}) {
  const { Trakt } = require('../server/trakt');
  let s = { traktClientId: 'cid', traktClientSecret: 'sec', traktTokens: tokens };
  const t = new Trakt(
    { read: (table, def) => (table === 'traktOutbox' ? outbox : (def !== undefined ? def : {})),
      write() {}, flush() {}, update(table, def, fn) { if (table === 'traktOutbox') fn(outbox); } },
    () => s, (fn) => { s = fn(s); },
  );
  return t;
}

test('trakt: historyBodyForItems batches movies + per-episode shows and never a bare show', () => {
  const { Trakt } = require('../server/trakt');
  const body = Trakt.historyBodyForItems([
    { key: 'tmdb:movie:111', watchedAt: Date.parse('2026-01-02T00:00:00.000Z') },
    { key: 'tmdb:tv:1399:s1e1', watchedAt: Date.parse('2026-01-03T00:00:00.000Z') },
    { key: 'tmdb:tv:1399:s1e2' },
    { key: 'tmdb:tv:1399' }, // bare show — must not expand to every season
    { key: 'local:lib:1' },
  ]);
  assert.deepStrictEqual(body.movies, [{ ids: { tmdb: 111 }, watched_at: '2026-01-02T00:00:00.000Z' }]);
  assert.strictEqual(body.shows.length, 1);
  assert.strictEqual(body.shows[0].ids.tmdb, 1399);
  assert.deepStrictEqual(body.shows[0].seasons, [{
    number: 1,
    episodes: [
      { number: 1, watched_at: '2026-01-03T00:00:00.000Z' },
      { number: 2 },
    ],
  }]);
  assert.strictEqual(Trakt.historyBodyForItems([{ key: 'tmdb:tv:1399' }]), null, 'bare show alone yields no request');
});

test('trakt leftover export: leftover local watched/in-progress go up, imports and local-only stay out', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
  const start = src.indexOf('function collectLocalTraktExport(uid)');
  const end = src.indexOf('// ---- Trakt two-way sync', start);
  assert.ok(start >= 0 && end > start, 'leftover Trakt export helpers should be extractable');
  const { Trakt } = require('../server/trakt');
  const watch = {
    'u1:default:tmdb:movie:111': { watched: true, updatedAt: 1000, position: 0, duration: 100 },
    'u1:kids:tmdb:movie:111': { watched: false, position: 10, duration: 100, updatedAt: 50 },
    'u1:default:tmdb:tv:9:s1e1': { watched: false, position: 400, duration: 1200, updatedAt: 2000 },
    'u1:default:tmdb:tv:9': { watched: true, updatedAt: 3000 },
    'u1:default:local:abc:1': { watched: true, updatedAt: 4000 },
    'u1:default:tmdb:movie:222': { watched: true, fromTrakt: true, updatedAt: 5000 },
    'u1:default:tmdb:movie:333': { watched: true, traktExportedAt: 9000, updatedAt: 8000 },
    'u1:default:tmdb:movie:444': { watched: true, updatedAt: 6000 },
    'u2:default:tmdb:movie:555': { watched: true, updatedAt: 7000 },
    'u1:default:tmdb:tv:9:s1e2': { hidden: true, watched: true, updatedAt: 8000 },
  };
  let written = null;
  const store = {
    read: (table, def) => (table === 'watch' ? watch : def),
    update: (table, def, fn) => { written = fn({ ...watch }); return written; },
  };
  const sent = { history: [], playback: [] };
  const trakt = {
    pushHistoryItems: async (_uid, items) => {
      sent.history = items;
      return { sent: items.length, failed: 0, keys: items.map((it) => it.key) };
    },
    pushPlaybackItems: async (_uid, items) => {
      sent.playback = items;
      return { sent: items.length, failed: 0, keys: items.map((it) => it.key) };
    },
  };
  const fns = new Function('store', 'Trakt', 'trakt', `${src.slice(start, end)}\nreturn { collectLocalTraktExport, pushLocalWatchToTrakt };`)(store, Trakt, trakt);
  const local = fns.collectLocalTraktExport('u1');
  assert.deepStrictEqual(local.watched.map((r) => r.key).sort(), ['tmdb:movie:111', 'tmdb:movie:444']);
  assert.deepStrictEqual(local.playback.map((r) => r.key), ['tmdb:tv:9:s1e1']);

  const exported = await fns.pushLocalWatchToTrakt('u1', [{ key: 'tmdb:movie:444' }], []);
  assert.strictEqual(exported.watched, 1, 'rows already on Trakt are not sent again');
  assert.strictEqual(exported.playback, 1);
  assert.strictEqual(sent.history[0].key, 'tmdb:movie:111');
  assert.strictEqual(sent.playback[0].key, 'tmdb:tv:9:s1e1');
  assert.ok(written['u1:default:tmdb:movie:111'].traktExportedAt, 'successful leftover export stamps the local row');
});

test('trakt: season bulk history ops stay season-scoped (a bare-show remove would wipe the whole show)', () => {
  const t = traktFixture({});
  // The op a season-unwatch queues: explicit show+season+episodes, NEVER a bare show — Trakt
  // expands a bare show to every season, so /sync/history/remove would delete ALL the user's
  // plays for the show when they only unwatched one season.
  const off = t._requestForOp({ kind: 'historySeason', key: 'tmdb:tv:1399:s2', tmdbId: 1399, season: 2, episodes: [1, 2, 10], on: false });
  assert.strictEqual(off.path, '/sync/history/remove');
  assert.deepStrictEqual(off.body, { shows: [{ ids: { tmdb: 1399 }, seasons: [{ number: 2, episodes: [{ number: 1 }, { number: 2 }, { number: 10 }] }] }] });
  const on = t._requestForOp({ kind: 'historySeason', key: 'tmdb:tv:1399:s2', tmdbId: 1399, season: 2, episodes: [3], on: true });
  assert.strictEqual(on.path, '/sync/history');
  // Outbox keys are season-granular: two queued seasons of the same show must never coalesce
  // (the outbox dedupes by _opKey, so a shared key would silently drop one season's op).
  assert.notStrictEqual(
    t._opKey({ kind: 'historySeason', key: 'tmdb:tv:1399:s1' }),
    t._opKey({ kind: 'historySeason', key: 'tmdb:tv:1399:s2' }));
  // Junk-safe: no episodes -> no request (never degrade to a bare-show op).
  assert.strictEqual(t._requestForOp({ kind: 'historySeason', key: 'tmdb:tv:1399:s1', tmdbId: 1399, season: 1, episodes: [], on: false }), null);
});

test('trakt: definitively-rejected tokens stamp broken — sync stops pretending instead of silently no-oping', async () => {
  const oldBase = process.env.TRAKT_BASE;
  let refreshHits = 0; let apiHits = 0;
  const srv = http.createServer((req, res) => {
    if (req.url === '/oauth/token') { refreshHits++; res.writeHead(401, { 'content-type': 'application/json' }); return res.end('{"error":"invalid_grant"}'); }
    apiHits++; res.writeHead(401, { 'content-type': 'application/json' }); res.end('{}');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  process.env.TRAKT_BASE = `http://127.0.0.1:${srv.address().port}`;
  try {
    // (1) EXPIRED access token + refresh rejected 4xx -> broken stamped, api() -> null.
    const outbox = { u1: [{ id: 'op1', kind: 'history', key: 'tmdb:movie:1', on: true }] };
    const t = traktFixture({ u1: { access: 'a', refresh: 'r', expiresAt: 1 } }, outbox);
    assert.strictEqual(await t.api('u1', '/sync/playback', 'GET'), null);
    assert.strictEqual(t.status('u1').broken, true, 'refresh 4xx stamps the token broken');
    assert.strictEqual(t.status('u1').linked, true, 'still linked so the UI can say re-link, not fresh-link');
    // (2) Broken short-circuits: no further network churn from token lookups or the outbox.
    const before = refreshHits + apiHits;
    assert.strictEqual(await t.api('u1', '/sync/playback', 'GET'), null);
    const flush = await t.flushOutbox('u1');
    assert.deepStrictEqual(flush, { sent: 0, failed: 0, pending: 1, broken: true }, 'outbox kept intact for a future relink, not retried');
    assert.strictEqual(refreshHits + apiHits, before, 'a broken token makes zero network calls');
    // (3) The mainline revoke case: UNEXPIRED cached token gets API 401 -> one forced refresh
    // (which 401s -> broken). Without this, a revoked app looked healthy for up to ~90 days.
    const t2 = traktFixture({ u2: { access: 'a2', refresh: 'r2', expiresAt: Date.now() + 86400000 } });
    const r = await t2.api('u2', '/sync/playback', 'GET');
    assert.strictEqual(r.status, 401, 'original 401 surfaced when the forced refresh also fails');
    assert.strictEqual(t2.status('u2').broken, true, 'API-401-with-dead-refresh stamps broken too');
  } finally {
    if (oldBase === undefined) delete process.env.TRAKT_BASE; else process.env.TRAKT_BASE = oldBase;
    srv.close();
  }
});

test('newznab: an HTTP-200 <error> document (wrong API key) fails the search instead of parsing as 0 items', async () => {
  // Newznab reports a bad API key as HTTP 200 + <error code="100"> — parsing that as "0 items"
  // made the admin connection test show a green checkmark on a WRONG KEY, and let a mis-keyed
  // indexer silently contribute nothing to every fan-out.
  const srv2 = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    res.writeHead(200, { 'content-type': 'application/xml' });
    if (u.searchParams.get('apikey') === 'right-key') {
      return res.end(rssFor([{ name: 'Movie.2026.1080p.WEB-DL-GRP', url: 'http://x/1', size: 1000000000 }]));
    }
    res.end('<?xml version="1.0" encoding="UTF-8"?>\n<error code="100" description="Incorrect user credentials"/>');
  });
  await new Promise((r) => srv2.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv2.address().port}`;
  try {
    await assert.rejects(
      searchIndexer({ name: 'ix', url: base, apikey: 'wrong-key' }, { q: 'test' }, { timeoutMs: 3000 }),
      /Incorrect user credentials \(code 100\)/,
      'a wrong key surfaces the indexer message instead of ok/0-items');
    const { results, errors } = await fanout(
      [{ name: 'good', url: base, apikey: 'right-key' }, { name: 'bad', url: base, apikey: 'wrong-key' }],
      { q: 'test' }, { timeoutMs: 3000 });
    assert.strictEqual(results.length, 1, 'the healthy indexer still returns results');
    assert.strictEqual(errors.length, 1, 'the mis-keyed indexer is attributed in errors');
    assert.match(errors[0].error, /Incorrect user credentials/);
  } finally { await new Promise((r) => srv2.close(r)); }
});

test('newznab: limit/429 cools the indexer so the next search does not hammer it', async () => {
  clearIndexerCooldowns();
  let hits = 0;
  const srv = http.createServer((req, res) => {
    hits++;
    res.writeHead(200, { 'content-type': 'application/xml' });
    res.end('<?xml version="1.0"?><error code="500" description="Download limit reached"/>');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    await assert.rejects(
      searchIndexer({ name: 'limited', url: base, apikey: 'k' }, { q: 'test' }, { timeoutMs: 2000 }),
      /Download limit reached \(code 500\)/);
    await assert.rejects(
      searchIndexer({ name: 'limited', url: base, apikey: 'k' }, { q: 'test' }, { timeoutMs: 2000 }),
      /cooling down after a rate limit/);
    assert.strictEqual(hits, 1, 'the second search must not hit the indexer during cooldown');
  } finally {
    clearIndexerCooldowns();
    await new Promise((r) => srv.close(r));
  }
});

test('newznab: parses RSS, dedupes by title + size window', () => {
  const xml = rssFor([
    { name: 'Show.S01E01.1080p.WEB-DL-NTb', url: 'http://x/1', size: 4000000000 },
    { name: 'Show S01E01 1080p WEB-DL-NTb', url: 'http://y/1', size: 4010000000 }, // dupe (1.0025x)
    { name: 'Show.S01E01.720p.HDTV-LOL', url: 'http://x/2', size: 800000000 },
  ]);
  const parsed = parseNewznabRss(xml, 'ix');
  assert.strictEqual(parsed.length, 3);
  const dd = dedupe(parsed);
  assert.strictEqual(dd.length, 2, 'cross-indexer duplicate collapsed');
  assert.strictEqual(dd[0].sizeBytes, 4000000000);

  // Raw-subject wrappers are stripped ONCE at the indexer boundary, so verification, dedupe,
  // verdict keys and the Sources drawer all see the real release name.
  const { stripSubjectWrapper } = require('../server/newznab');
  const wrapped = rssFor([
    { name: `[1 10] &apos;Slow.Horses.S04E01.Identity.Theft.1080p.ATVP.WEB-DL.DDP5.1.Atmos.H.264-FLUX.mkv&apos;`, url: 'http://x/3', size: 3500000000 },
    { name: 'Slow.Horses.S04E01.Identity.Theft.1080p.ATVP.WEB-DL.DDP5.1.Atmos.H.264-FLUX', url: 'http://y/3', size: 3520000000 },
    { name: 'www.UIndex.org.-.Alien.Earth.S01E01.Neverland.2160p.DSNP.WEB-DL.DDP5.1.DV.H.265-Kitsune', url: 'http://x/4', size: 9000000000 },
  ]);
  const pw = parseNewznabRss(wrapped, 'ix');
  assert.strictEqual(pw[0].name, 'Slow.Horses.S04E01.Identity.Theft.1080p.ATVP.WEB-DL.DDP5.1.Atmos.H.264-FLUX.mkv');
  assert.strictEqual(pw[2].name, 'Alien.Earth.S01E01.Neverland.2160p.DSNP.WEB-DL.DDP5.1.DV.H.265-Kitsune');
  assert.strictEqual(stripSubjectWrapper('[www.some-site.net] Show.S01E01.1080p.WEB-NTb'), 'Show.S01E01.1080p.WEB-NTb');
  assert.strictEqual(stripSubjectWrapper('Dot.Com.2024.1080p.WEB-DL-GRP'), 'Dot.Com.2024.1080p.WEB-DL-GRP', 'a bare domain-looking title word is not a wrapper');
  assert.strictEqual(stripSubjectWrapper('[01/26] "Some.Movie.2024.1080p-GRP.par2"'), 'Some.Movie.2024.1080p-GRP.par2');
});

test('newznab: dedupe stays near-linear on large unique result sets', () => {
  const rows = Array.from({ length: 10000 }, (_, i) => ({
    name: `Movie ${i} 2026 1080p WEB-DL-GRP`,
    sizeBytes: 1_000_000_000 + i,
    nzbUrl: `https://indexer.test/${i}.nzb`,
    indexer: i % 2 ? 'b' : 'a',
  }));
  const t0 = Date.now();
  const out = dedupe(rows);
  const elapsed = Date.now() - t0;
  assert.strictEqual(out.length, rows.length);
  assert.ok(elapsed < 750, `dedupe should not rescan every prior row for unrelated titles (${elapsed}ms)`);
});

test('newznab: fan-out keeps the fast indexer when another times out', async () => {
  const fastSockets = new Set();
  const fast = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/rss+xml' });
    res.end(rssFor([{ name: 'Movie.1080p.WEB-DL-FLUX', url: 'http://f/1', size: 5e9 }]));
  });
  fast.on('connection', (sock) => {
    fastSockets.add(sock);
    sock.on('close', () => fastSockets.delete(sock));
  });
  const slowSockets = new Set();
  const slow = http.createServer(() => { /* never responds */ });
  slow.on('connection', (sock) => {
    slowSockets.add(sock);
    sock.on('close', () => slowSockets.delete(sock));
  });
  await new Promise((r) => fast.listen(0, '127.0.0.1', r));
  await new Promise((r) => slow.listen(0, '127.0.0.1', r));

  try {
    const t0 = Date.now();
    const { results, errors } = await fanout([
      { name: 'fast', url: `http://127.0.0.1:${fast.address().port}`, apikey: 'k' },
      { name: 'slow', url: `http://127.0.0.1:${slow.address().port}`, apikey: 'k' },
    ], { q: 'movie' }, { timeoutMs: 400 });
    const elapsed = Date.now() - t0;

    assert.strictEqual(results.length, 1);
    assert.strictEqual(errors.length, 1);
    assert.match(errors[0].error, /timeout|deadline/);
    assert.ok(elapsed < 1500, `fan-out bounded by budget (took ${elapsed}ms)`);
  } finally {
    for (const sock of fastSockets) sock.destroy();
    for (const sock of slowSockets) sock.destroy();
    if (typeof fast.closeAllConnections === 'function') fast.closeAllConnections();
    if (typeof slow.closeAllConnections === 'function') slow.closeAllConnections();
    fast.close();
    slow.close();
  }
});

test('pipeline: indexers that all fail answer empty candidates WITH errors, and the next search asks again (SRC-1)', async () => {
  // The web reads "no candidates + errors" as "indexers failed", not "no release exists".
  let hits500 = 0, hitsDrop = 0;
  const failing = http.createServer((req, res) => { hits500++; res.writeHead(500); res.end('boom'); });
  const dropping = http.createServer((req) => { hitsDrop++; req.socket.destroy(); });
  await new Promise((r) => failing.listen(0, '127.0.0.1', r));
  await new Promise((r) => dropping.listen(0, '127.0.0.1', r));
  const pipeline = new Pipeline({
    pool: () => null, verdicts: { get: () => null, set: () => {} }, mounts: new Map(),
    indexers: () => [
      { name: 'five-hundred', url: `http://127.0.0.1:${failing.address().port}`, apikey: 'k' },
      { name: 'drops', url: `http://127.0.0.1:${dropping.address().port}`, apikey: 'k' },
    ],
  });
  try {
    const first = await pipeline.search({ q: 'Some Movie 2024' }, {}, { widenSearch: false });
    assert.strictEqual(first.candidates.length, 0);
    assert.strictEqual(first.errors.length, 2, 'both failed indexers are reported');
    const before = hits500 + hitsDrop;
    const second = await pipeline.search({ q: 'Some Movie 2024' }, {}, { widenSearch: false });
    assert.strictEqual(second.candidates.length, 0);
    assert.ok(hits500 + hitsDrop > before, 'a failed (empty + errors) answer is not cached; the next search asks again');
  } finally {
    if (typeof failing.closeAllConnections === 'function') failing.closeAllConnections();
    if (typeof dropping.closeAllConnections === 'function') dropping.closeAllConnections();
    failing.close();
    dropping.close();
  }
});

test('newznab: overlapping fan-outs can cap per-search indexer concurrency', async () => {
  let active = 0, peak = 0;
  const server = http.createServer((req, res) => {
    active++;
    peak = Math.max(peak, active);
    setTimeout(() => {
      active--;
      res.writeHead(200, { 'content-type': 'application/rss+xml' });
      res.end(rssFor([{ name: 'Movie.1080p.WEB-DL-FLUX', url: 'http://x/1', size: 5e9 }]));
    }, 50);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const ixs = Array.from({ length: 6 }, (_, i) => ({
    name: `ix${i}`, url: `http://127.0.0.1:${port}`, apikey: 'k',
  }));
  try {
    await Promise.all([
      fanout(ixs, { q: 'a' }, { timeoutMs: 2000, concurrency: 2 }),
      fanout(ixs, { q: 'b' }, { timeoutMs: 2000, concurrency: 2 }),
      fanout(ixs, { q: 'c' }, { timeoutMs: 2000, concurrency: 2 }),
    ]);
    assert.ok(peak <= 6, `three capped fan-outs should share indexer sockets, peak=${peak}`);
    assert.ok(peak >= 3, `overlapping searches should still run together, peak=${peak}`);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('newznab: a single fan-out still hits every indexer at once', async () => {
  let active = 0, peak = 0;
  const server = http.createServer((req, res) => {
    active++;
    peak = Math.max(peak, active);
    setTimeout(() => {
      active--;
      res.writeHead(200, { 'content-type': 'application/rss+xml' });
      res.end(rssFor([{ name: 'Movie.1080p.WEB-DL-FLUX', url: 'http://x/1', size: 5e9 }]));
    }, 40);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const ixs = Array.from({ length: 5 }, (_, i) => ({
    name: `ix${i}`, url: `http://127.0.0.1:${port}`, apikey: 'k',
  }));
  try {
    await fanout(ixs, { q: 'movie' }, { timeoutMs: 2000 });
    assert.strictEqual(peak, 5, `single search must keep full parallelism, peak=${peak}`);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('newznab: search timeout is a hard total budget, not a 3x trickle window', async () => {
  const trickle = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/rss+xml' });
    const t = setInterval(() => res.write(' '), 40);
    res.on('close', () => clearInterval(t));
  });
  await new Promise((r) => trickle.listen(0, '127.0.0.1', r));
  try {
    const t0 = Date.now();
    await assert.rejects(
      () => searchIndexer(
        { name: 'trickle', url: `http://127.0.0.1:${trickle.address().port}`, apikey: 'k' },
        { q: 'movie' },
        { timeoutMs: 250 }
      ),
      /deadline/
    );
    assert.ok(Date.now() - t0 < 1200, 'trickling indexers cannot stretch source search into a long wait');
  } finally {
    await new Promise((r) => trickle.close(r));
  }
});

// ---------- pipeline e2e ----------
// Mock indexer that also serves the NZB downloads; releases map to mock-NNTP articles.
function makeMockIndexer(releases) {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/api') {
      res.writeHead(200, { 'content-type': 'application/rss+xml' });
      const port = server.address().port;
      return res.end(rssFor(releases.map((r, i) => ({
        name: r.name, url: `http://127.0.0.1:${port}/nzb/${i}`, size: r.size,
        poster: r.poster, usenetDate: r.usenetDate,
      }))));
    }
    const m = /^\/nzb\/(\d+)$/.exec(u.pathname);
    if (m) { res.writeHead(200); return res.end(releases[+m[1]].nzb); }
    res.writeHead(404); res.end();
  });
  return { server, listen: () => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port))) };
}

function nzbFor(volumes, partSize, prefix, poster = 't') {
  const articles = new Map();
  const fileXml = volumes.map((v, fi) => {
    const totalParts = Math.ceil(v.data.length / partSize) || 1;
    const segs = [];
    for (let p = 0; p < totalParts; p++) {
      const begin = p * partSize, end = Math.min(v.data.length, begin + partSize);
      const body = encodePart(v.data, { name: v.name, partNum: p + 1, totalParts, begin, end, totalSize: v.data.length });
      const msgId = `${prefix}f${fi}s${p}@t.test`;
      articles.set(msgId, body);
      segs.push(`<segment bytes="${body.length}" number="${p + 1}">${msgId}</segment>`);
    }
    return `<file poster="${poster}" date="1" subject="[r] &quot;${v.name}&quot; yEnc (1/${totalParts})"><groups><group>a.b</group></groups><segments>${segs.join('')}</segments></file>`;
  }).join('');
  return { nzb: `<?xml version="1.0"?><nzb>${fileXml}</nzb>`, articles };
}

test('pipeline: cached unmappable tags do not title-poison the next WEB-DL copy', async () => {
  const ix = makeMockIndexer([
    { name: 'Show.S01E01.1080p.AMZN.WEB-DL.DDP5.1.H.264-FLUX', size: 6e9, nzb: '<nzb/>' },
  ]);
  const ixPort = await ix.listen();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-unmap-'));
  const store = new Store(dir);
  const verdicts = new VerdictCache(store);
  const name = 'Show.S01E01.1080p.AMZN.WEB-DL.DDP5.1.H.264-FLUX';
  verdicts.set('t:' + normTitle(name), 'unstreamable', { streamClass: 'unsupported', tags: ['unmappable'] });
  const pipeline = new Pipeline({
    pool: () => { throw new Error('search-only'); },
    verdicts, mounts: new Map(),
    indexers: () => [{ name: 'mock', url: `http://127.0.0.1:${ixPort}`, apikey: 'k' }],
  });
  try {
    const { candidates } = await pipeline.search({ q: 'Show S01E01' }, { maxResolutionRank: 3 });
    const hit = candidates.find((c) => c.name === name);
    assert.ok(hit, 'FLUX is still listed');
    assert.strictEqual(hit.streamClass, 'unmappable');
    assert.ok(hit.score > -5000, 'unmappable FLUX stays auto-playable');
    pipeline._recordVerdict({ name: 'Other.S01E01.1080p.WEB-DL.H.264-NTb', nzbUrl: 'http://127.0.0.1/nzb/x' },
      'unstreamable', { streamClass: 'unmappable', tags: ['unmappable'] });
    assert.strictEqual(verdicts.get('t:' + normTitle('Other.S01E01.1080p.WEB-DL.H.264-NTb')), null,
      'unmappable must not write a title-wide verdict');
    assert.ok(verdicts.get(nzbVerdictKey('http://127.0.0.1/nzb/x')), 'this NZB is still remembered');
  } finally {
    ix.server.close(); store.close();
  }
});

test('pipeline: 4K search fans out a 2160p query and merges UHD hits', async () => {
  const seen = [];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname !== '/api') { res.writeHead(404); return res.end(); }
    seen.push(u.searchParams.get('q') || '');
    const port = server.address().port;
    const q = String(u.searchParams.get('q') || '');
    const rows = /\b2160p\b/i.test(q)
      ? [{ name: 'Show.S01E01.2160p.WEB-DL.HEVC-NTb', size: 16e9, id: 'uhd' }]
      : [{ name: 'Show.S01E01.1080p.WEB-DL.H.264-FLUX', size: 6e9, id: 'hd' }];
    res.writeHead(200, { 'content-type': 'application/rss+xml' });
    res.end(rssFor(rows.map((r) => ({
      name: r.name, url: `http://127.0.0.1:${port}/nzb/${r.id}`, size: r.size,
    }))));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-uhd-'));
  const store = new Store(dir);
  const verdicts = new VerdictCache(store);
  const pipeline = new Pipeline({
    pool: () => { throw new Error('search-only'); },
    verdicts, mounts: new Map(),
    indexers: () => [{ name: 'mock', url: `http://127.0.0.1:${server.address().port}`, apikey: 'k' }],
  });
  try {
    const hd = await pipeline.search({ q: 'Show S01E01' }, { maxResolutionRank: 3 });
    assert.ok(hd.candidates.every((c) => !c.name.includes('2160p')), '1080p search stays on the first page');
    const uhd = await pipeline.search({ q: 'Show S01E01' }, { maxResolutionRank: 4, exactResolutionRank: 4 });
    assert.ok(uhd.candidates.some((c) => c.name.includes('2160p')), '4K search merged the UHD hit');
    assert.ok(seen.some((q) => /\b2160p\b/i.test(q)), 'indexer saw the extra 2160p query');
  } finally {
    server.close(); store.close();
  }
});

test('pipeline: detail warmup and immediate Play share one indexer fan-out', async () => {
  const payload = seededPayload(90 * 1024, 0xfa5);
  const good = nzbFor(writeRar4Store([{ name: 'Movie.mkv', data: payload }], { base: 'warm' }), 30000, 'warm');
  const articles = new Map([...good.articles]);
  const mock = createMockNntp({ articles });
  const nntpPort = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port: nntpPort, tls: false }, 4);
  let indexerFanouts = 0;
  let nzbHits = 0;
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/api') {
      indexerFanouts++;
      const port = server.address().port;
      return setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/rss+xml' });
        res.end(rssFor([{ name: 'Movie.2024.1080p.WEB-DL.H.264-NTb', url: `http://127.0.0.1:${port}/nzb/0`, size: 5e9 }]));
      }, 80);
    }
    if (u.pathname === '/nzb/0') {
      nzbHits++;
      return setTimeout(() => { res.writeHead(200); res.end(good.nzb); }, 160);
    }
    res.writeHead(404); res.end();
  });
  const ixPort = await new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  const store = new Store(dir);
  const pipeline = new Pipeline({
    pool: () => pool, verdicts: new VerdictCache(store), mounts: new Map(),
    indexers: () => [{ name: 'mock', url: `http://127.0.0.1:${ixPort}`, apikey: 'k' }],
  });

  const [search, play] = await Promise.all([
    pipeline.search({ q: 'Movie 2024' }),
    pipeline.play({ q: 'Movie 2024' }),
  ]);

  assert.strictEqual(indexerFanouts, expectedIndexerHits('Movie 2024'), 'a quick Play should join the active detail-page warmup search');
  assert.strictEqual(search.candidates[0].name, 'Movie.2024.1080p.WEB-DL.H.264-NTb');
  assert.strictEqual(play.candidate.name, 'Movie.2024.1080p.WEB-DL.H.264-NTb');
  assert.strictEqual(nzbHits, 1, 'Play should join the detail-page NZB prefetch instead of downloading it twice');
  const metrics = pipeline.metricsSnapshot();
  assert.strictEqual(metrics.search.fanouts, indexerFanouts, 'metrics should preserve the single search-job proof');
  assert.ok(metrics.search.inflightJoins >= 1, 'metrics should show Play joined the warmup search');
  assert.ok(metrics.nzb.prefetches >= 1, 'detail warmup should still start the cheap NZB prefetch');
  assert.ok(metrics.nzb.inflightJoins >= 1, 'metrics should show Play joined the active NZB prefetch');
  assert.strictEqual(metrics.mount.successes, 1, 'playback should mount exactly one chosen source');
  assert.ok(metrics.firstProbe.present >= 1, 'first-article probe should record the healthy source');

  pool.close(); await mock.close(); server.close(); store.close();
});

test('pipeline: exact-id Play reuses title-only detail warmup search', async () => {
  const payload = seededPayload(60 * 1024, 0xfa6);
  const good = nzbFor([{ name: 'Movie.mkv', data: payload }], 30000, 'idwarm');
  const articles = new Map([...good.articles]);
  const mock = createMockNntp({ articles });
  const nntpPort = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port: nntpPort, tls: false }, 4);
  let indexerFanouts = 0;
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/api') {
      indexerFanouts++;
      const port = server.address().port;
      res.writeHead(200, { 'content-type': 'application/rss+xml' });
      return res.end(rssFor([{ name: 'Movie.2024.1080p.WEB-DL.H.264-NTb', url: `http://127.0.0.1:${port}/nzb/0`, size: 5e9 }]));
    }
    if (u.pathname === '/nzb/0') { res.writeHead(200); return res.end(good.nzb); }
    res.writeHead(404); res.end();
  });
  const ixPort = await new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  const store = new Store(dir);
  const pipeline = new Pipeline({
    pool: () => pool, verdicts: new VerdictCache(store), mounts: new Map(),
    indexers: () => [{ name: 'mock', url: `http://127.0.0.1:${ixPort}`, apikey: 'k' }],
  });

  await pipeline.search({ q: 'Movie 2024' });
  const play = await pipeline.play({ q: 'Movie 2024', imdbid: 'tt1234567' });

  assert.strictEqual(indexerFanouts, expectedIndexerHits('Movie 2024'), 'Play with catalog ids should reuse the title-only warmup search');
  assert.strictEqual(play.candidate.name, 'Movie.2024.1080p.WEB-DL.H.264-NTb');
  assert.ok(pipeline.metricsSnapshot().search.cacheHits >= 1, 'metrics should record the warmup cache hit');

  pool.close(); await mock.close(); server.close(); store.close();
});

test('pipeline: TV episode Play reuses detail warmup even when season and episode types differ', async () => {
  const payload = seededPayload(60 * 1024, 0xfa7);
  const good = nzbFor([{ name: 'Show.S03E01.mkv', data: payload }], 30000, 'tvwarm');
  const articles = new Map([...good.articles]);
  const mock = createMockNntp({ articles });
  const nntpPort = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port: nntpPort, tls: false }, 4);
  let indexerFanouts = 0;
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/api') {
      indexerFanouts++;
      const port = server.address().port;
      res.writeHead(200, { 'content-type': 'application/rss+xml' });
      return res.end(rssFor([{ name: 'Show.S03E01.1080p.WEB-DL.H.264-NTb', url: `http://127.0.0.1:${port}/nzb/0`, size: 3e9 }]));
    }
    if (u.pathname === '/nzb/0') { res.writeHead(200); return res.end(good.nzb); }
    res.writeHead(404); res.end();
  });
  const ixPort = await new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  const store = new Store(dir);
  const pipeline = new Pipeline({
    pool: () => pool, verdicts: new VerdictCache(store), mounts: new Map(),
    indexers: () => [{ name: 'mock', url: `http://127.0.0.1:${ixPort}`, apikey: 'k' }],
  });

  await pipeline.search({ q: 'Show', season: '3', ep: '1' });
  const play = await pipeline.play({ q: 'Show', season: 3, ep: 1 });

  assert.strictEqual(indexerFanouts, expectedIndexerHits('Show S03E01'), 'URL-string detail warmup should satisfy numeric Play episode keys');
  assert.strictEqual(play.candidate.name, 'Show.S03E01.1080p.WEB-DL.H.264-NTb');
  assert.ok(pipeline.metricsSnapshot().search.cacheHits >= 1, 'metrics should record the episode warmup cache hit');

  pool.close(); await mock.close(); server.close(); store.close();
});

test('pipeline: prepared detail source is reused by Play without a second mount', async () => {
  const payload = seededPayload(90 * 1024, 0xfa8);
  const good = nzbFor(writeRar4Store([{ name: 'Movie.mkv', data: payload }], { base: 'prepare' }), 30000, 'prepare');
  const articles = new Map([...good.articles]);
  const mock = createMockNntp({ articles });
  const nntpPort = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port: nntpPort, tls: false }, 4);
  let indexerFanouts = 0;
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/api') {
      indexerFanouts++;
      const port = server.address().port;
      res.writeHead(200, { 'content-type': 'application/rss+xml' });
      return res.end(rssFor([{ name: 'Movie.2024.1080p.WEB-DL.H.264-NTb', url: `http://127.0.0.1:${port}/nzb/0`, size: 5e9 }]));
    }
    if (u.pathname === '/nzb/0') { res.writeHead(200); return res.end(good.nzb); }
    res.writeHead(404); res.end();
  });
  const ixPort = await new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  const store = new Store(dir);
  const pipeline = new Pipeline({
    pool: () => pool, verdicts: new VerdictCache(store), mounts: new Map(),
    indexers: () => [{ name: 'mock', url: `http://127.0.0.1:${ixPort}`, apikey: 'k' }],
  });

  await pipeline.search({ q: 'Movie 2024' });
  const [prepared, play] = await Promise.all([
    pipeline.prepare({ q: 'Movie 2024' }),
    pipeline.play({ q: 'Movie 2024' }),
  ]);

  assert.strictEqual(prepared.prepared, true, 'detail prepare should mount the top source');
  assert.strictEqual(play.vf.id, prepared.vf.id, 'Play should reuse the prepared live mount');
  assert.strictEqual(indexerFanouts, expectedIndexerHits('Movie 2024'), 'prepare and Play should reuse the warmed search');
  assert.strictEqual(pipeline.metricsSnapshot().mount.successes, 1, 'Play should not mount a second copy');
  assert.ok(pipeline.metricsSnapshot().prepare.inflightJoins >= 1, 'Play should join the in-flight title prepare');

  pool.close(); await mock.close(); server.close(); store.close();
});

test('pipeline: Play after a finished prepare skips a stale indexer search', async () => {
  const payload = seededPayload(90 * 1024, 0xfa9);
  const good = nzbFor(writeRar4Store([{ name: 'Movie.mkv', data: payload }], { base: 'ready' }), 30000, 'ready');
  const articles = new Map([...good.articles]);
  const mock = createMockNntp({ articles });
  const nntpPort = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port: nntpPort, tls: false }, 4);
  let indexerFanouts = 0;
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/api') {
      indexerFanouts++;
      const port = server.address().port;
      res.writeHead(200, { 'content-type': 'application/rss+xml' });
      return res.end(rssFor([{ name: 'Movie.2024.1080p.WEB-DL.H.264-NTb', url: `http://127.0.0.1:${port}/nzb/0`, size: 5e9 }]));
    }
    if (u.pathname === '/nzb/0') { res.writeHead(200); return res.end(good.nzb); }
    res.writeHead(404); res.end();
  });
  const ixPort = await new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  const store = new Store(dir);
  const pipeline = new Pipeline({
    pool: () => pool, verdicts: new VerdictCache(store), mounts: new Map(),
    indexers: () => [{ name: 'mock', url: `http://127.0.0.1:${ixPort}`, apikey: 'k' }],
  });

  const prepared = await pipeline.prepare({ q: 'Movie 2024' });
  assert.strictEqual(prepared.prepared, true, 'next-episode prepare should leave a live mount');
  const warmedHits = expectedIndexerHits('Movie 2024');
  assert.strictEqual(indexerFanouts, warmedHits, 'prepare should search once');
  for (const hit of pipeline.searchCache.values()) hit.at = Date.now() - 120000;
  const joinsBefore = pipeline.metricsSnapshot().prepare.inflightJoins;
  const play = await pipeline.play({ q: 'Movie 2024' });

  assert.strictEqual(play.vf.id, prepared.vf.id, 'Play Next should reuse the finished prepare mount');
  assert.strictEqual(indexerFanouts, warmedHits, 'a stale 60s search cache must not force another indexer fan-out');
  assert.ok(pipeline.metricsSnapshot().prepare.inflightJoins > joinsBefore,
    'Play should count a ready-mount join after prepare has already finished');
  assert.strictEqual(pipeline.metricsSnapshot().mount.successes, 1, 'Play must not remount a prepared episode');

  pool.close(); await mock.close(); server.close(); store.close();
});

test('pipeline: an empty indexer fan-out does not erase a good search cache', () => {
  const pipeline = new Pipeline({
    pool: () => null,
    verdicts: { get: () => null, set() {} },
    mounts: new Map(),
  });
  const key = 'mario-2026';
  pipeline._rememberSearchHit(key, {
    at: Date.now() - 1000,
    results: [{ name: 'The.Super.Mario.Galaxy.Movie.2026.1080p.WEBRip', nzbUrl: 'http://x/nzb' }],
    errors: [],
  });
  pipeline._rememberSearchHit(key, { at: Date.now(), results: [], errors: ['throttled'] });
  const hit = pipeline.searchCache.get(key);
  assert.ok(hit && hit.results && hit.results.length,
    'a throttle/empty fan-out must not clobber the last good indexer hit');
  assert.match(hit.results[0].name, /Mario\.Galaxy/);
  pipeline.searchCache.clear();
  pipeline._rememberSearchHit('empty-only', { at: Date.now(), results: [], errors: ['throttled'] });
  assert.strictEqual(pipeline.searchCache.has('empty-only'), false,
    'an empty indexer response is not cached, so the next Play can refetch');
});

test('pipeline: smash Play during prepare does not open a full-width NZB race', async () => {
  const goodPayload = seededPayload(90 * 1024, 0xfc1);
  const bad = nzbFor([{ name: 'Missing.mkv', data: seededPayload(40 * 1024, 0xfc2) }], 30000, 'smash-bad');
  const good = nzbFor(writeRar4Store([{ name: 'Movie.mkv', data: goodPayload }], { base: 'smash-good' }), 30000, 'smash-good');
  const articles = new Map([...good.articles]);
  const mock = createMockNntp({ articles });
  const nntpPort = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port: nntpPort, tls: false }, 4);
  let nzbHits = 0;
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/api') {
      const port = server.address().port;
      res.writeHead(200, { 'content-type': 'application/rss+xml' });
      return res.end(rssFor([
        { name: 'Movie.2024.1080p.WEB-DL.DDP5.1.H.264-FLUX', url: `http://127.0.0.1:${port}/nzb/0`, size: 6e9 },
        { name: 'Movie.2024.1080p.WEB-DL.H.264-NTb', url: `http://127.0.0.1:${port}/nzb/1`, size: 5e9 },
        { name: 'Movie.2024.1080p.WEBRip.x264-GalaxyRG', url: `http://127.0.0.1:${port}/nzb/2`, size: 3e9 },
        { name: 'Movie.2024.1080p.WEBRip.x264-RARBG', url: `http://127.0.0.1:${port}/nzb/3`, size: 2.5e9 },
        { name: 'Movie.2024.1080p.WEBRip.x264-YTS', url: `http://127.0.0.1:${port}/nzb/4`, size: 1.8e9 },
      ]));
    }
    const nzb = /^\/nzb\/(\d+)$/.exec(u.pathname);
    if (nzb) {
      nzbHits++;
      if (nzb[1] === '0') { res.writeHead(200); return res.end(bad.nzb); }
      setTimeout(() => {
        if (nzb[1] === '1') { res.writeHead(200); res.end(good.nzb); }
        else { res.writeHead(404); res.end(); }
      }, nzb[1] === '1' ? 400 : 2000);
      return;
    }
    res.writeHead(404); res.end();
  });
  const ixPort = await new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  const store = new Store(dir);
  const pipeline = new Pipeline({
    pool: () => pool, verdicts: new VerdictCache(store), mounts: new Map(),
    indexers: () => [{ name: 'mock', url: `http://127.0.0.1:${ixPort}`, apikey: 'k' }],
  });

  const preparedP = pipeline.prepare({ q: 'Movie 2024' });
  assert.strictEqual(pipeline.titlePrepareInflight.size, 1, 'prepare should register a title-level job before Play starts');
  const [prepared, play] = await Promise.all([
    preparedP,
    pipeline.play({ q: 'Movie 2024' }),
  ]);

  assert.ok(pipeline.metricsSnapshot().prepare.inflightJoins >= 1,
    `Play should attach to the title-level prepare job (joins=${pipeline.metricsSnapshot().prepare.inflightJoins})`);
  assert.strictEqual(play.vf.id, prepared.vf.id, 'smash Play should join the in-flight prepare mount');
  assert.ok(nzbHits <= 3, `smash Play must not flood extra NZBs during prepare (got ${nzbHits})`);
  assert.strictEqual(pipeline.metricsSnapshot().mount.successes, 1, 'the healthy fallback should mount once');

  pool.close(); await mock.close(); server.close(); store.close();
});

test('pipeline: Play with catalog ids joins a title-only in-flight prepare', async () => {
  const payload = seededPayload(90 * 1024, 0xfc3);
  const good = nzbFor(writeRar4Store([{ name: 'Movie.mkv', data: payload }], { base: 'idjoin' }), 30000, 'idjoin');
  const articles = new Map([...good.articles]);
  const mock = createMockNntp({ articles });
  const nntpPort = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port: nntpPort, tls: false }, 4);
  let indexerFanouts = 0;
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/api') {
      indexerFanouts++;
      const port = server.address().port;
      res.writeHead(200, { 'content-type': 'application/rss+xml' });
      return res.end(rssFor([{ name: 'Movie.2024.1080p.WEB-DL.H.264-NTb', url: `http://127.0.0.1:${port}/nzb/0`, size: 5e9 }]));
    }
    if (u.pathname === '/nzb/0') { res.writeHead(200); return res.end(good.nzb); }
    res.writeHead(404); res.end();
  });
  const ixPort = await new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  const store = new Store(dir);
  const pipeline = new Pipeline({
    pool: () => pool, verdicts: new VerdictCache(store), mounts: new Map(),
    indexers: () => [{ name: 'mock', url: `http://127.0.0.1:${ixPort}`, apikey: 'k' }],
  });

  const [prepared, play] = await Promise.all([
    pipeline.prepare({ q: 'Movie 2024' }),
    pipeline.play({ q: 'Movie 2024', imdbid: 'tt1234567' }),
  ]);

  assert.strictEqual(play.vf.id, prepared.vf.id, 'IMDb Play should reuse the title-only prepare mount');
  assert.strictEqual(indexerFanouts, expectedIndexerHits('Movie 2024'), 'id Play should join the title-only search already in flight');
  assert.strictEqual(pipeline.metricsSnapshot().mount.successes, 1);
  assert.ok(pipeline.metricsSnapshot().prepare.inflightJoins >= 1);

  pool.close(); await mock.close(); server.close(); store.close();
});

test('pipeline: detail prepare skips a bad top source and warms the next playable source', async () => {
  const goodPayload = seededPayload(90 * 1024, 0xfa9);
  const bad = nzbFor([{ name: 'Missing.mkv', data: seededPayload(40 * 1024, 0xfb0) }], 30000, 'prepare-bad');
  const good = nzbFor(writeRar4Store([{ name: 'Movie.mkv', data: goodPayload }], { base: 'prepare-good' }), 30000, 'prepare-good');
  const articles = new Map([...good.articles]);
  const mock = createMockNntp({ articles });
  const nntpPort = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port: nntpPort, tls: false }, 4);
  let indexerFanouts = 0;
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/api') {
      indexerFanouts++;
      const port = server.address().port;
      res.writeHead(200, { 'content-type': 'application/rss+xml' });
      return res.end(rssFor([
        { name: 'Movie.2024.1080p.WEB-DL.H.264-NTb', url: `http://127.0.0.1:${port}/nzb/0`, size: 5e9 },
        { name: 'Movie.2024.1080p.WEBRip.x264-GalaxyRG', url: `http://127.0.0.1:${port}/nzb/1`, size: 3e9 },
      ]));
    }
    if (u.pathname === '/nzb/0') { res.writeHead(200); return res.end(bad.nzb); }
    if (u.pathname === '/nzb/1') { res.writeHead(200); return res.end(good.nzb); }
    res.writeHead(404); res.end();
  });
  const ixPort = await new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  const store = new Store(dir);
  const pipeline = new Pipeline({
    pool: () => pool, verdicts: new VerdictCache(store), mounts: new Map(),
    indexers: () => [{ name: 'mock', url: `http://127.0.0.1:${ixPort}`, apikey: 'k' }],
  });

  const prepared = await pipeline.prepare({ q: 'Movie 2024' });
  const play = await pipeline.play({ q: 'Movie 2024' });

  assert.strictEqual(prepared.prepared, true, 'prepare should continue past the bad top source');
  assert.match(prepared.attempts[0].fail, /missing: first article unavailable/);
  assert.strictEqual(prepared.candidate.name, 'Movie.2024.1080p.WEBRip.x264-GalaxyRG');
  assert.strictEqual(play.vf.id, prepared.vf.id, 'Play should reuse the warmed fallback source');
  assert.strictEqual(indexerFanouts, expectedIndexerHits('Movie 2024'), 'prepare and Play should still share one warmed search');
  assert.strictEqual(pipeline.metricsSnapshot().mount.successes, 1, 'the fallback source should mount once');

  pool.close(); await mock.close(); server.close(); store.close();
});

test('pipeline: timed-out health gate does not duplicate background triage', async () => {
  const payload = seededPayload(90 * 1024, 0xfa7);
  const good = nzbFor([{ name: 'Movie.mkv', data: payload }], 30000, 'slowhealth');
  const articles = new Map([...good.articles]);
  let startupStats = 0;
  let startupAborts = 0;
  let healthStats = 0;
  const slowPool = {
    stat(msgId, priority = 'health', opts = {}) {
      if (priority === 'startup') startupStats++;
      else healthStats++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve(true), priority === 'startup' ? 2000 : 900);
        if (opts.signal) {
          opts.signal.addEventListener('abort', () => {
            clearTimeout(timer);
            startupAborts++;
            const e = new Error('aborted');
            e.code = 'ABORT_ERR';
            reject(e);
          }, { once: true });
        }
      });
    },
    body(msgId) {
      const body = articles.get(msgId);
      if (!body) return Promise.reject(new Error('missing body'));
      return Promise.resolve(body);
    },
  };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/api') {
      const port = server.address().port;
      res.writeHead(200, { 'content-type': 'application/rss+xml' });
      return res.end(rssFor([{ name: 'Movie.2024.1080p.WEB-DL.H.264-NTb', url: `http://127.0.0.1:${port}/nzb/0`, size: 5e9 }]));
    }
    if (u.pathname === '/nzb/0') { res.writeHead(200); return res.end(good.nzb); }
    res.writeHead(404); res.end();
  });
  const ixPort = await new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  const store = new Store(dir);
  const pipeline = new Pipeline({
    pool: () => slowPool, verdicts: new VerdictCache(store), mounts: new Map(),
    indexers: () => [{ name: 'mock', url: `http://127.0.0.1:${ixPort}`, apikey: 'k' }],
  });

  await pipeline.play({ q: 'Movie 2024' });

  // The health gate is synchronous within play(): the timeout must NOT spawn a second triage batch.
  assert.strictEqual(healthStats, 4, 'health gate timeout should keep the original triage instead of starting a second batch');
  assert.ok(pipeline.metricsSnapshot().healthGate.timeouts >= 1, 'metrics should record the bounded health-gate timeout');

  // The first-article probe now runs CONCURRENTLY with the mount (startup win #1) — it no longer
  // gates play, so its STAT is aborted on the 800ms probe timeout shortly AFTER play() returns.
  // Assert the probe lifecycle after a settle rather than synchronously on the critical path.
  await new Promise((r) => setTimeout(r, 950));
  assert.strictEqual(startupStats, 1, 'first-article probe should start once');
  assert.strictEqual(startupAborts, 1, 'timed-out first-article probe should abort its STAT');
  assert.ok(pipeline.metricsSnapshot().firstProbe.timeout >= 1, 'metrics should record the probe timeout');
  server.close(); store.close();
});

test('pipeline: imdb/tvdb source searches fall back to verified title search', async () => {
  const seen = [];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    seen.push(Object.fromEntries(u.searchParams.entries()));
    res.writeHead(200, { 'content-type': 'application/rss+xml' });
    if (u.searchParams.get('imdbid')) return res.end(rssFor([]));
    res.end(rssFor([
      { name: 'The.Lord.of.the.Rings.The.Fellowship.of.the.Ring.2001.Extended.1080p.BluRay.x264-GRP', url: 'http://x/good', size: 8e9 },
      { name: 'The.Lord.of.the.Rings.The.Two.Towers.2002.Extended.1080p.BluRay.x264-GRP', url: 'http://x/wrong2', size: 8e9 },
      { name: 'The.Lord.of.the.Rings.The.Return.of.the.King.2003.1080p.BluRay.x264-GRP', url: 'http://x/wrong', size: 8e9 },
      { name: 'The.Lord.of.the.Rings.The.Rings.of.Power.S01E01.1080p.WEB-DL.x264-GRP', url: 'http://x/wrong3', size: 5e9 },
    ]));
  });
  const ixPort = await new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
  const pipeline = new Pipeline({
    pool: () => null, verdicts: { get: () => null, set: () => {} }, mounts: new Map(),
    indexers: () => [{ name: 'mock', url: `http://127.0.0.1:${ixPort}`, apikey: 'k' }],
  });
  try {
    const r = await pipeline.search({ q: 'The Lord of the Rings The Fellowship of the Ring 2001', imdbid: 'tt0120737' });
    assert.strictEqual(seen[0].t, 'movie', 'first try uses the precise catalog id');
    assert.strictEqual(seen[0].imdbid, '0120737');
    assert.strictEqual(seen.at(-1).t, 'search', 'empty id search falls back to title search');
    assert.deepStrictEqual(r.candidates.map((c) => c.name), [
      'The.Lord.of.the.Rings.The.Fellowship.of.the.Ring.2001.Extended.1080p.BluRay.x264-GRP',
    ], 'title fallback still rejects sibling franchise movies');
  } finally {
    server.close();
  }
});

test('pipeline: branded TV alias uses a plain title search so Lioness.S01E01 WEB-DLs merge', async () => {
  // Real incident: tvsearch+tvdbid returned 7 Special.Ops.Lioness leftovers. The short-name
  // retry used tvsearch WITHOUT tvdbid, which those indexers treat as empty, so the 140
  // Lioness.S01E01 NTb/FLUX rows never merged.
  const seen = [];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const t = u.searchParams.get('t');
    const q = u.searchParams.get('q') || '';
    seen.push({ t, q, tvdbid: u.searchParams.get('tvdbid') || '', season: u.searchParams.get('season') || '' });
    res.writeHead(200, { 'content-type': 'application/rss+xml' });
    if (u.searchParams.get('tvdbid')) {
      return res.end(rssFor([
        { name: 'Special.Ops.Lioness.S01E01.1080p.WEB-DL.H.264-GRP', url: 'http://x/special', size: 3e9 },
      ]));
    }
    if (t === 'tvsearch') return res.end(rssFor([]));
    res.end(rssFor([
      { name: 'Lioness.S01E01.1080p.AMZN.WEB-DL.DDP5.1.H.264-NTb', url: 'http://x/ntb', size: 4.7e9 },
      { name: 'Lioness.2021.S01E01.1080p.AMZN.WEB-DL.DDP2.0.H.264-LEEQRI', url: 'http://x/wrong-year', size: 4.7e9 },
      { name: 'The.Lion.King.S01E01.1080p.WEB-DL.H.264-GRP', url: 'http://x/wrong-show', size: 2e9 },
    ]));
  });
  const ixPort = await new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
  const pipeline = new Pipeline({
    pool: () => null, verdicts: { get: () => null, set: () => {} }, mounts: new Map(),
    indexers: () => [{ name: 'mock', url: `http://127.0.0.1:${ixPort}`, apikey: 'k' }],
  });
  try {
    const r = await pipeline.search({
      q: 'Special Ops: Lioness S01E01', tvdbid: '421590', season: 1, ep: 1,
    });
    assert.ok(seen.some((s) => s.t === 'tvsearch' && s.tvdbid === '421590'),
      'catalog id still uses tvsearch');
    assert.ok(seen.some((s) => s.t === 'search' && /^lioness\s+S01E01$/i.test(s.q) && !s.tvdbid && !s.season),
      'short-name alias is a plain title search, not tvsearch without an id');
    const names = r.candidates.map((c) => c.name);
    assert.ok(names.includes('Lioness.S01E01.1080p.AMZN.WEB-DL.DDP5.1.H.264-NTb'),
      'scene-named WEB-DLs from the title index merge into Sources');
    assert.ok(names.includes('Special.Ops.Lioness.S01E01.1080p.WEB-DL.H.264-GRP'),
      'the ID-tagged long name still appears');
    assert.ok(!names.includes('The.Lion.King.S01E01.1080p.WEB-DL.H.264-GRP'),
      'a different show still fails title verification');
  } finally {
    server.close();
  }
});

test('pipeline: short catalog title still pairs tvdbid with a plain title search', async () => {
  // TMDB now names the show "Lioness" (not "Special Ops: Lioness"), so there is no branded
  // alias. tvsearch+tvdbid still only returns the 7 ID-tagged leftovers unless we also
  // t=search "Lioness S01E01" and merge the WEB-DLs.
  const seen = [];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const t = u.searchParams.get('t');
    const q = u.searchParams.get('q') || '';
    seen.push({ t, q, tvdbid: u.searchParams.get('tvdbid') || '', season: u.searchParams.get('season') || '' });
    res.writeHead(200, { 'content-type': 'application/rss+xml' });
    if (u.searchParams.get('tvdbid')) {
      return res.end(rssFor([
        { name: 'Lioness.S01E01.1080p.WEB-DL.H.264-BAWLS', url: 'http://x/bawls', size: 1.2e9 },
      ]));
    }
    if (t === 'tvsearch') return res.end(rssFor([]));
    res.end(rssFor([
      { name: 'Lioness.S01E01.1080p.AMZN.WEB-DL.DDP5.1.H.264-NTb', url: 'http://x/ntb', size: 4.7e9 },
      { name: 'The.Lion.King.S01E01.1080p.WEB-DL.H.264-GRP', url: 'http://x/wrong-show', size: 2e9 },
    ]));
  });
  const ixPort = await new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
  const pipeline = new Pipeline({
    pool: () => null, verdicts: { get: () => null, set: () => {} }, mounts: new Map(),
    indexers: () => [{ name: 'mock', url: `http://127.0.0.1:${ixPort}`, apikey: 'k' }],
  });
  try {
    const r = await pipeline.search({ q: 'Lioness S01E01', tvdbid: '421590', season: 1, ep: 1 });
    assert.ok(seen.some((s) => s.t === 'tvsearch' && s.tvdbid === '421590'),
      'catalog id still uses tvsearch');
    assert.ok(seen.some((s) => s.t === 'search' && /^lioness\s+S01E01$/i.test(s.q) && !s.tvdbid && !s.season),
      'short catalog titles still get a plain t=search alongside tvdbid');
    const names = r.candidates.map((c) => c.name);
    assert.ok(names.includes('Lioness.S01E01.1080p.AMZN.WEB-DL.DDP5.1.H.264-NTb'),
      'scene-named WEB-DLs from the title index merge into Sources');
    assert.ok(names.includes('Lioness.S01E01.1080p.WEB-DL.H.264-BAWLS'),
      'the ID-tagged leftover still appears');
    assert.ok(!names.includes('The.Lion.King.S01E01.1080p.WEB-DL.H.264-GRP'),
      'a different show still fails title verification');
  } finally {
    server.close();
  }
});

test('pipeline: TV episode fallback keeps SxxEyy instead of broad show search', async () => {
  const seen = [];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    seen.push(Object.fromEntries(u.searchParams.entries()));
    res.writeHead(200, { 'content-type': 'application/rss+xml' });
    if (u.searchParams.get('tvdbid')) return res.end(rssFor([]));
    res.end(rssFor([
      { name: 'House.S03E22.1080p.WEB-DL.H.264-NTb', url: 'http://x/good', size: 2e9 },
      { name: 'House.S03E21.1080p.WEB-DL.H.264-NTb', url: 'http://x/wrong-episode', size: 2e9 },
      { name: 'House.of.Cards.S03E22.1080p.WEB-DL.H.264-NTb', url: 'http://x/wrong-show', size: 2e9 },
    ]));
  });
  const ixPort = await new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
  const pipeline = new Pipeline({
    pool: () => null, verdicts: { get: () => null, set: () => {} }, mounts: new Map(),
    indexers: () => [{ name: 'mock', url: `http://127.0.0.1:${ixPort}`, apikey: 'k' }],
  });
  try {
    const r = await pipeline.search({ q: 'House', imdbid: 'tt0412142', tvdbid: '73255', season: 3, ep: 22 });
    assert.ok(seen.some((s) => s.t === 'tvsearch' && s.tvdbid === '73255' && s.q === 'House S03E22'),
      'catalog id still uses tvsearch');
    assert.ok(seen.some((s) => s.t === 'search' && s.q === 'House S03E22' && !s.tvdbid),
      'empty tvdbid still recovers via a plain title search that keeps SxxEyy');
    assert.deepStrictEqual(r.candidates.map((c) => c.name), [
      'House.S03E22.1080p.WEB-DL.H.264-NTb',
    ]);
  } finally {
    server.close();
  }
});

test('pipeline: catalog identity drops a tagged remake from a title-only warmup', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/rss+xml' });
    res.end(rssFor([
      { name: 'The.Office.S01E01.1080p.WEB-DL-NTb', url: 'http://x/us', size: 2e9, imdb: '0386676' },
      { name: 'The.Office.S01E01.1080p.AMZN.WEB-DL-HONE', url: 'http://x/remake', size: 3e9, imdb: '31806028' },
      { name: 'The.Office.2024.S01E01.2160p.AMZN.WEB-DL-HONE', url: 'http://x/remake-year', size: 4e9 },
    ]));
  });
  const ixPort = await new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
  const pipeline = new Pipeline({
    pool: () => null, verdicts: { get: () => null, set: () => {} }, mounts: new Map(),
    indexers: () => [{ name: 'mock', url: `http://127.0.0.1:${ixPort}`, apikey: 'k' }],
  });
  try {
    const warm = await pipeline.search({ q: 'The Office', season: 1, ep: 1 }, { wantedYear: 2005 });
    assert.ok(warm.candidates.some((c) => c.name.includes('WEB-DL-NTb')));
    assert.ok(warm.candidates.some((c) => c.name.includes('WEB-DL-HONE')),
      'yearless remake filename still survives a year-only warmup');
    const play = await pipeline.search(
      { q: 'The Office', season: 1, ep: 1, imdbid: 'tt0386676' },
      { wantedYear: 2005 }
    );
    const names = play.candidates.map((c) => c.name);
    assert.deepStrictEqual(names, ['The.Office.S01E01.1080p.WEB-DL-NTb']);
  } finally {
    server.close();
  }
});

test('pipeline: a year-less film request (restored page) keeps the same-name TV show out of Sources', async () => {
  // Owner saw Mayday.S26E10 (Air Crash Investigation) next to the 2026 film in Sources: the
  // page was restored from a link, so `q=Mayday` went out with no year. mediaType=movie on the
  // policy must reject SxxEyy rows, and the cached hit is re-filtered per request (a later TV
  // query for the show must still see its episodes).
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/rss+xml' });
    res.end(rssFor([
      { name: 'Mayday.2026.2160p.ATVP.WEB-DL.DDPA.5.1.DV.HDR.H.265-PiRaTeS', url: 'http://x/film', size: 12e9 },
      { name: 'Mayday.S26E10.Mixed.Measures.2160p.CRAV.WEB-DL.DDP5.1.H.265-Kitsune', url: 'http://x/ep', size: 4e9 },
      { name: 'Mayday.2021.1080p.WEB-DL.DDP5.1.H.264-CMRG', url: 'http://x/other-film', size: 5e9 },
    ]));
  });
  const ixPort = await new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
  const pipeline = new Pipeline({
    pool: () => null, verdicts: { get: () => null, set: () => {} }, mounts: new Map(),
    indexers: () => [{ name: 'mock', url: `http://127.0.0.1:${ixPort}`, apikey: 'k' }],
  });
  try {
    const loose = await pipeline.search({ q: 'Mayday' }, {});
    assert.ok(loose.candidates.some((c) => /S26E10/.test(c.name)), 'no catalog hint at all: still permissive');
    const film = await pipeline.search({ q: 'Mayday' }, { mediaType: 'movie' });
    assert.ok(!film.candidates.some((c) => /S26E10/.test(c.name)), 'mediaType=movie drops the episode');
    assert.ok(film.candidates.some((c) => /PiRaTeS/.test(c.name)));
    const filmYear = await pipeline.search({ q: 'Mayday' }, { mediaType: 'movie', wantedYear: 2026 });
    assert.deepStrictEqual(filmYear.candidates.map((c) => c.name), ['Mayday.2026.2160p.ATVP.WEB-DL.DDPA.5.1.DV.HDR.H.265-PiRaTeS'],
      'server-filled year also drops the 2021 film');
    const show = await pipeline.search({ q: 'Mayday', season: 26, ep: 10 }, { mediaType: 'tv' });
    assert.deepStrictEqual(show.candidates.map((c) => c.name), ['Mayday.S26E10.Mixed.Measures.2160p.CRAV.WEB-DL.DDP5.1.H.265-Kitsune']);
  } finally {
    server.close();
  }
});

test('pipeline: a probed runtime that does not fit the film is remembered per title (same-name different film)', async () => {
  // Three TMDB films are called "The Odyssey" (2026); the indexer rows carry no IMDb tag, so the
  // 86-minute knock-off mounted on Nolan's page (173 min) and even saved its progress there.
  const { runtimeMismatch, runtimeVerdictKeys, RUNTIME_VERDICT_TTL_MS } = require('../server/pipeline');
  const { VerdictCache, Store } = require('../server/store');
  // Tolerance: knock-offs far shorter (or longer) fail; extended cuts (≤ ~35% longer) and shorts pass.
  assert.deepStrictEqual(runtimeMismatch(86 * 60, 173), { fileMin: 86, titleMin: 173, ratio: 0.5 });
  assert.ok(runtimeMismatch(173 * 60, 86), 'the real film mounted on the knock-off page is flagged too');
  assert.strictEqual(runtimeMismatch(228 * 60, 178), null, 'LOTR Extended (228) fits the 178-min catalog runtime');
  assert.strictEqual(runtimeMismatch(20 * 60, 25), null, 'shorts (<40 min) are never judged');
  assert.strictEqual(runtimeMismatch(5000, 0), null, 'unknown catalog runtime is never judged');
  assert.deepStrictEqual(runtimeVerdictKeys({ nzbUrl: 'http://x/odyssey', name: 'The.Odyssey.2026.1080p.AMZN.WEB-DL-Kitsune' }, 0), [], 'no catalog id → no runtime verdict');

  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/rss+xml' });
    res.end(rssFor([
      { name: 'The.Odyssey.2026.1080p.AMZN.WEB-DL.DDP5.1.H.264-Kitsune', url: 'http://x/kitsune-a', size: 5.1e9 },
      { name: 'The Odyssey 2026 1080p AMZN WEB-DL DDP5 1 H 264-Kitsune', url: 'http://x/kitsune-b', size: 5.3e9 },
      { name: 'The.Odyssey.2026.720p.TUBI.WEB-DL.AAC2.0-NOtLAN', url: 'http://x/notlan', size: 1.5e9 },
    ]));
  });
  const ixPort = await new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-runtime-'));
  const store = new Store(dir);
  const verdicts = new VerdictCache(store);
  const pipeline = new Pipeline({
    pool: () => null, verdicts, mounts: new Map(),
    indexers: () => [{ name: 'mock', url: `http://127.0.0.1:${ixPort}`, apikey: 'k' }],
  });
  try {
    const nolan = { mediaType: 'movie', wantedYear: 2026, catalogTmdbId: 1368337 };
    const knockoff = { mediaType: 'movie', wantedYear: 2026, catalogTmdbId: 1698863 };
    const before = await pipeline.search({ q: 'The Odyssey 2026' }, nolan);
    assert.strictEqual(before.candidates[0].name, 'The.Odyssey.2026.1080p.AMZN.WEB-DL.DDP5.1.H.264-Kitsune');
    assert.ok(before.candidates.every((c) => c.score > -5000), 'nothing known yet: every copy is auto-playable');

    // The mount's probe said 86 minutes on the 173-minute film.
    assert.ok(pipeline.recordRuntimeMismatch(before.candidates[0], 1368337, runtimeMismatch(86 * 60, 173)));
    const after = await pipeline.search({ q: 'The Odyssey 2026' }, nolan);
    const kitsune = after.candidates.filter((c) => /Kitsune/.test(c.name));
    assert.strictEqual(kitsune.length, 2);
    for (const c of kitsune) {
      assert.strictEqual(c.health, 'wrong-runtime', `sibling indexer copy shares the title-level verdict: ${c.name}`);
      assert.ok(c.score < -5000, 'never auto-picked again for this title');
      assert.deepStrictEqual(c.runtimeMismatch, { fileMin: 86, titleMin: 173 }, 'Sources can show why');
      assert.ok(pipeline._manualWalkable(c), 'a deliberate tap in Sources may still override');
    }
    assert.strictEqual(after.candidates[0].name, 'The.Odyssey.2026.720p.TUBI.WEB-DL.AAC2.0-NOtLAN', 'Auto moves on to the next copy');
    assert.strictEqual(pipeline._playableCandidates(after.candidates).length, 1);
    // The pinned resume of the knock-off is not owed on this title any more.
    const pinned = pipeline._playableCandidates(after.candidates, { pinnedResume: true, pickKey: kitsune[0].pickKey });
    assert.ok(!pinned.some((c) => c.pickKey === kitsune[0].pickKey), 'wrong-film pin is dropped from the resume race');

    // Same NZBs on the knock-off's OWN page are perfectly fine.
    const own = await pipeline.search({ q: 'The Odyssey 2026' }, knockoff);
    assert.ok(own.candidates.filter((c) => /Kitsune/.test(c.name)).every((c) => c.health === undefined && c.score > -5000),
      'the verdict is scoped to the catalog title it was measured against');

    // The memory outlives the 6h health TTL (the file will not change).
    const key = runtimeVerdictKeys(before.candidates[0], 1368337)[0];
    const raw = store.read('verdicts', {})[key];
    assert.strictEqual(raw.verdict, 'wrong-runtime');
    assert.strictEqual(raw.ttlMs, RUNTIME_VERDICT_TTL_MS);
    const later = new VerdictCache(store);
    later._now = () => Date.now() + 7 * 24 * 3600 * 1000;
    assert.ok(later.get(key), 'still remembered a week later');
    later._now = () => Date.now() + 31 * 24 * 3600 * 1000;
    assert.strictEqual(later.get(key), null, 'forgotten after 30 days');
  } finally {
    server.close();
    store.close();
  }
});

test('pipeline: obfuscated hash.NN volumes probe the first slice instead of failing episode pick', () => {
  const { firstProbeMsgId } = require('../server/pipeline');
  const q = (name, bytes, id) => `<file subject="a &quot;${name}&quot; yEnc (1/1)"><segments><segment bytes="${bytes}" number="1">${id}</segment></segments></file>`;
  const xml = `<?xml version="1.0"?><nzb>${
    q('6d39eaa050fe5efd40583b0ae2971eba.10', 44000000, 'slice-10@x')
    + q('6d39eaa050fe5efd40583b0ae2971eba.11', 44000000, 'slice-11@x')
    + q('6d39eaa050fe5efd40583b0ae2971eba.12', 12000000, 'slice-12@x')
  }</nzb>`;
  assert.strictEqual(firstProbeMsgId(xml, { wantedEpisode: { s: 1, e: 1 } }, 'Lioness.2023.S01E01.1080p.WEB-DL'),
    'slice-10@x', 'numeric obfuscated slices are one volume set; probe the first slice');
});

test('archive: obfuscated .7z.001 split volumes are detected as unsupported, never streamed as flat', async () => {
  const { mountNzb } = require('../server/archive');
  // Real-world failure: an obfuscated post named 9fZq….7z.001 fell through volume detection,
  // mounted FLAT, and "played" raw 7z bytes as if they were video.
  const sevenZip = Buffer.concat([Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]), seededPayload(40 * 1024, 5)]);
  const { nzb, articles } = nzbFor([
    { name: '9fZqmGjksLftVfRCM.7z.001', data: sevenZip },
    { name: '9fZqmGjksLftVfRCM.7z.002', data: seededPayload(40 * 1024, 6) },
  ], 30000, 'sz');
  const mock = createMockNntp({ articles });
  const port = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port, tls: false }, 2);
  const vf = await mountNzb(pool, nzb);
  assert.strictEqual(vf.streamable, false, 'split 7z must not stream as flat video');
  assert.ok(vf.tags.includes('unsupported-container'), `tags: ${vf.tags}`);
  pool.close();
  await mock.close();
});

test('archive: a RAR season pack mounts the requested episode, not the largest inner file', async () => {
  const { mountNzb } = require('../server/archive');
  const ep1 = seededPayload(100 * 1024, 0xe201);
  const ep5 = seededPayload(60 * 1024, 0xe205);
  const packed = nzbFor(writeRar4Store([
    { name: 'Show.S02E01.1080p.WEB-DL.mkv', data: ep1 },
    { name: 'Show.S02E05.1080p.WEB-DL.mkv', data: ep5 },
  ], { base: 'show-s02' }), 30000, 'rar-season');
  const mock = createMockNntp({ articles: packed.articles });
  const port = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port, tls: false }, 4);
  try {
    const vf = await mountNzb(pool, packed.nzb, { wantedEpisode: { s: 2, e: 5 } });
    assert.match(vf.name, /S02E05/i, 'the requested archive member wins even though E01 is larger');
    const chunks = [];
    for await (const chunk of vf.read(0, vf.size, { priority: 'playback' })) chunks.push(chunk);
    assert.deepStrictEqual(Buffer.concat(chunks), ep5, 'the mounted bytes are the requested episode');
  } finally {
    pool.close();
    await mock.close();
  }
});

test('archive: multi-volume RAR mount enforces one aggregate decoded cache budget', async () => {
  const { mountNzb } = require('../server/archive');
  const payload = seededPayload(260 * 1024, 0xca4e);
  const packed = nzbFor(writeRar4Store([
    { name: 'Shared.Cache.2160p.mkv', data: payload },
  ], { base: 'shared-cache', volSize: 55 * 1024 }), 30000, 'shared-cache');
  const mock = createMockNntp({ articles: packed.articles });
  const port = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port, tls: false }, 6);
  try {
    const cap = 90000;
    const vf = await mountNzb(pool, packed.nzb, { readAhead: 0, cacheSegments: 100, cacheBytes: cap });
    assert.ok(vf.vols.length > 1, 'fixture must exercise multiple archive volumes');
    const shared = vf.vols[0].sharedCacheBudget;
    assert.ok(shared && vf.vols.every((vol) => vol.sharedCacheBudget === shared),
      'mountNzb attaches one coordinator to every archive volume before reads begin');
    const chunks = [];
    for await (const chunk of vf.read(0, vf.size, { priority: 'playback' })) chunks.push(chunk);
    assert.deepStrictEqual(Buffer.concat(chunks), payload, 'aggregate eviction preserves byte-exact archive playback');
    const aggregate = vf.vols.reduce((bytes, vol) => bytes + vol.cacheBytes, 0);
    assert.ok(aggregate <= cap, `archive retained ${aggregate} decoded bytes over its ${cap}-byte mount cap`);
    assert.strictEqual(shared.bytes, aggregate);
  } finally {
    pool.close();
    await mock.close();
  }
});

test('pipeline: live-mount reuse is isolated by episode for one season-pack NZB', async () => {
  const ep1 = seededPayload(92 * 1024, 0xc201);
  const ep5 = seededPayload(64 * 1024, 0xc205);
  const packed = nzbFor(writeRar4Store([
    { name: 'Show.S02E01.1080p.WEB-DL.mkv', data: ep1 },
    { name: 'Show.S02E05.1080p.WEB-DL.mkv', data: ep5 },
  ], { base: 'show-complete-s02' }), 30000, 'reuse-season');
  const mock = createMockNntp({ articles: packed.articles });
  const nntpPort = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port: nntpPort, tls: false }, 4);
  const ix = makeMockIndexer([{
    name: 'Show.S02.COMPLETE.1080p.WEB-DL.H.264-GRP', size: 8e9, nzb: packed.nzb,
  }]);
  const ixPort = await ix.listen();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  const store = new Store(dir);
  const pipeline = new Pipeline({
    pool: () => pool,
    verdicts: new VerdictCache(store),
    mounts: new Map(),
    indexers: () => [{ name: 'mock', url: `http://127.0.0.1:${ixPort}`, apikey: 'k' }],
  });
  try {
    const first = await pipeline.play({ q: 'Show', season: 2, ep: 1 });
    const fifth = await pipeline.play({ q: 'Show', season: 2, ep: 5 });
    assert.match(first.vf.name, /S02E01/i);
    assert.match(fifth.vf.name, /S02E05/i);
    assert.notStrictEqual(first.vf.id, fifth.vf.id, 'E05 must not reuse the E01 virtual file');
  } finally {
    pool.close();
    await mock.close();
    ix.server.close();
    store.close();
  }
});

test('pipeline: season-zero specials keep their episode selection and mount identity', async () => {
  const special1 = seededPayload(92 * 1024, 0xc001);
  const special5 = seededPayload(64 * 1024, 0xc005);
  const packed = nzbFor(writeRar4Store([
    { name: 'Show.S00E01.1080p.WEB-DL.mkv', data: special1 },
    { name: 'Show.S00E05.1080p.WEB-DL.mkv', data: special5 },
  ], { base: 'show-specials-s00' }), 30000, 'reuse-specials');
  const mock = createMockNntp({ articles: packed.articles });
  const nntpPort = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port: nntpPort, tls: false }, 4);
  const ix = makeMockIndexer([{
    name: 'Show.S00.COMPLETE.1080p.WEB-DL.H.264-GRP', size: 8e9, nzb: packed.nzb,
  }]);
  const ixPort = await ix.listen();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  const store = new Store(dir);
  const pipeline = new Pipeline({
    pool: () => pool,
    verdicts: new VerdictCache(store),
    mounts: new Map(),
    indexers: () => [{ name: 'mock', url: `http://127.0.0.1:${ixPort}`, apikey: 'k' }],
  });
  try {
    // q deliberately has no S00E token: search() must append it from the explicit catalog fields.
    const first = await pipeline.play({ q: 'Show', season: 0, ep: 1 });
    const fifth = await pipeline.play({ q: 'Show', season: 0, ep: 5 });
    assert.match(first.vf.name, /S00E01/i);
    assert.match(fifth.vf.name, /S00E05/i);
    assert.notStrictEqual(first.vf.id, fifth.vf.id, 'one specials-pack mount cannot alias another episode');
  } finally {
    pool.close();
    await mock.close();
    ix.server.close();
    store.close();
  }
});

test('pipeline: indexer daily NZB limit skips the grab without poisoning the verdict cache', async () => {
  const payload = seededPayload(80 * 1024, 0xcc1);
  const good = nzbFor([{ name: 'Limited.mkv', data: payload }], 30000, 'lim');
  const mock = createMockNntp({ articles: good.articles });
  const nntpPort = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port: nntpPort, tls: false }, 4);
  const ix = makeMockIndexer([{ name: 'Movie.2024.1080p.WEB-DL.H.264-NTb', size: 5e9, nzb: good.nzb }]);
  const ixPort = await ix.listen();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  const store = new Store(dir);
  const verdicts = new VerdictCache(store);
  let grabs = 0, allowed = false;
  const p = new Pipeline({
    pool: () => pool, verdicts, mounts: new Map(),
    indexers: () => [{ name: 'mock', url: `http://127.0.0.1:${ixPort}`, apikey: 'k' }],
    usage: { canGrab: () => allowed, onGrab: () => grabs++ },
  });

  await assert.rejects(() => p.play({ q: 'movie' }, {}), (e) => {
    assert.ok(e.attempts.every((a) => /daily NZB limit/.test(a.fail)), JSON.stringify(e.attempts));
    return true;
  });
  assert.strictEqual(grabs, 0, 'blocked grab is never counted');
  // The quota is the INDEXER's problem, not the release's — no failure verdict cached.
  assert.strictEqual(verdicts.get(`http://127.0.0.1:${ixPort}/nzb/0`), null, 'verdict cache untouched');

  allowed = true; // a new day (or another indexer tier) — the same release plays normally
  const r = await p.play({ q: 'movie' }, {});
  assert.strictEqual(r.vf.streamable, true);
  assert.strictEqual(grabs, 1, 'successful fetch counted exactly once');

  pool.close(); await mock.close(); ix.server.close(); store.close();
});

test('pipeline e2e: ranks, skips dead + unstreamable candidates, plays the good one, caches verdicts', async () => {
  const payload = seededPayload(150 * 1024, 0xab1);
  const good = nzbFor(writeRar4Store([{ name: 'Movie.mkv', data: payload }], { volSize: 60 * 1024, base: 'good' }), 30000, 'good');
  const comp = nzbFor([{ name: 'comp.rar', data: fs.readFileSync(path.join(__dirname, 'fixtures', 'real', 'comp5.rar')) }], 30000, 'comp');
  const dead = nzbFor([{ name: 'Dead.mkv', data: seededPayload(60 * 1024, 7) }], 30000, 'dead');

  // NNTP mock holds articles for good + comp, but NOT for dead (its articles 430 on mount).
  const articles = new Map([...good.articles, ...comp.articles]);
  const mock = createMockNntp({ articles });
  const nntpPort = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port: nntpPort, tls: false }, 6);

  // Stream-first ranking: an unverified remux is no longer the default #1. A dead
  // WEB-DL still leads, then compressed bluray, then a healthy webrip.
  const ix = makeMockIndexer([
    { name: 'Movie.2024.1080p.WEB-DL.DDP5.1.H.264-FLUX', size: 6e9, nzb: dead.nzb },
    { name: 'Movie.2024.1080p.BluRay.x264.DTS-FGT', size: 8e9, nzb: comp.nzb },
    { name: 'Movie.2024.1080p.WEBRip.x264-GECKOS', size: 7e9, nzb: good.nzb },
  ]);
  const ixPort = await ix.listen();

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  const store = new Store(dir);
  const verdicts = new VerdictCache(store);
  const mounts = new Map();
  const pipeline = new Pipeline({
    pool: () => pool, verdicts, mounts,
    indexers: () => [{ name: 'mock', url: `http://127.0.0.1:${ixPort}`, apikey: 'k' }],
  });

  const t0 = Date.now();
  const { vf, candidate, session } = await pipeline.play({ q: 'movie' }, { maxResolutionRank: 3 });
  const elapsed = Date.now() - t0;

  assert.strictEqual(candidate.name, 'Movie.2024.1080p.WEBRip.x264-GECKOS', 'good release wins after failures');
  assert.strictEqual(vf.container, 'rar');
  assert.strictEqual(vf.streamable, true);
  assert.ok(mounts.has(vf.id), 'mount registered for streaming');
  assert.strictEqual(session.history.length, 3, 'dead + compressed + good all recorded');
  assert.match(session.history[0].outcome, /missing|mount|nzb/);
  assert.match(session.history[1].outcome, /unstreamable/);
  assert.ok(elapsed < 5000, `pipeline under the 5s cold budget (took ${elapsed}ms)`);
  // Playback read-ahead boost: streamable mounts leave the conservative default behind, while
  // decoded segment retention stays byte-capped so large 4K posts cannot balloon memory.
  for (const v of (vf.vols || [vf])) {
    // Owner-approved 2026-10-11: the Auto minimum is 6 lines (2 stay free for the picture, 4 fetch ahead).
    assert.strictEqual(v.readAhead, 6, 'playback mount starts at the need-based Auto window');
    assert.strictEqual(v.cacheMax, 36, 'playback mount cache window boosted without retaining too many decoded segments');
    assert.strictEqual(v.cacheMaxBytes, 96 * 1024 * 1024, 'playback mount cache byte budget set');
  }

  // Bytes are the proof: stream the mounted result and compare.
  const chunks = [];
  for await (const c of vf.read(0, vf.size)) chunks.push(c);
  assert.ok(Buffer.concat(chunks).equals(payload), 'streamed bytes byte-exact');

  // Verdict cache: a fresh search must now demote the compressed and dead candidates.
  const { candidates } = await pipeline.search({ q: 'movie' }, { maxResolutionRank: 3 });
  assert.strictEqual(candidates[0].name, 'Movie.2024.1080p.WEBRip.x264-GECKOS', 'verdict-informed re-rank');
  const compC = candidates.find((c) => c.name.includes('FGT'));
  assert.strictEqual(compC.streamClass, 'compressed', 'compressed verdict cached');

  pool.close(); await mock.close(); ix.server.close(); store.close();
});

test('pipeline: 4K preferred — when every UHD source is dead, fall back to the best healthy lower-res instead of failing', async () => {
  // Owner rule: keep trying the preferred (4K) tier until one works; only when ZERO healthy 4K
  // remain, fall back to 1080p. The 4K toggle sets exactResolutionRank, which scores every non-4K
  // below the playable cut — so the 1080p must NOT be reachable until the UHD tier is exhausted.
  const payload = seededPayload(120 * 1024, 0x4ca);
  const good1080 = nzbFor([{ name: 'HotD.S03E01.1080p.WEB-DL.mkv', data: payload }], 30000, 'h1080');
  const dead4kA = nzbFor([{ name: 'HotD.S03E01.2160p.A.mkv', data: seededPayload(60 * 1024, 7) }], 30000, 'd4ka');
  const dead4kB = nzbFor([{ name: 'HotD.S03E01.2160p.B.mkv', data: seededPayload(60 * 1024, 8) }], 30000, 'd4kb');

  // Mock NNTP holds ONLY the 1080p articles — every 2160p article 430s (provider source rot).
  const mock = createMockNntp({ articles: new Map([...good1080.articles]) });
  const nntpPort = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port: nntpPort, tls: false }, 6);

  const ix = makeMockIndexer([
    { name: 'House.of.the.Dragon.S03E01.2160p.HMAX.WEB-DL.DDP5.1.H.265-NTb', size: 8e9, nzb: dead4kA.nzb },
    { name: 'House.of.the.Dragon.S03E01.2160p.AMZN.WEB-DL.DDP5.1.H.265-FLUX', size: 8e9, nzb: dead4kB.nzb },
    { name: 'House.of.the.Dragon.S03E01.1080p.WEB-DL.DDP5.1.H.264-NTb', size: 4e9, nzb: good1080.nzb },
  ]);
  const ixPort = await ix.listen();

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  const store = new Store(dir);
  const pipeline = new Pipeline({
    pool: () => pool, verdicts: new VerdictCache(store), mounts: new Map(),
    indexers: () => [{ name: 'mock', url: `http://127.0.0.1:${ixPort}`, apikey: 'k' }],
  });

  const r = await pipeline.play({ q: 'House of the Dragon' }, { maxResolutionRank: 4, preferResolutionRank: 4, exactResolutionRank: 4 });
  assert.match(r.candidate.name, /1080p/, 'fell back to the healthy 1080p after both 2160p sources 430d');
  assert.strictEqual(r.relaxedResolution, 4, 'signals the UI that the preferred 4K was relaxed to a lower res');
  assert.strictEqual(r.vf.streamable, true, 'the fallback release actually mounts + streams');

  pool.close(); await mock.close(); ix.server.close(); store.close();
});

test('pipeline: the 4K toggle on a title with NO 4K release still warms the best release (prepare falls back like play)', async () => {
  // Unraid: "prepare failed House S04E06 — Found 33 releases, none playable (33 disqualified by
  // score)". House has no 2160p; the exact-4K lock disqualified every release, the warm-up failed and
  // was cached as failed, and every episode then started cold. play() already relaxed; prepare didn't.
  const payload = seededPayload(120 * 1024, 0x40e);
  const only1080 = nzbFor([{ name: 'House.S04E06.1080p.BluRay.mkv', data: payload }], 30000, 'house1080');
  const mock = createMockNntp({ articles: new Map([...only1080.articles]) });
  const nntpPort = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port: nntpPort, tls: false }, 6);
  const ix = makeMockIndexer([
    { name: 'House.S04E06.1080p.BluRay.x264-ROVERS', size: 3e9, nzb: only1080.nzb },
  ]);
  const ixPort = await ix.listen();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  const store = new Store(dir);
  const pipeline = new Pipeline({
    pool: () => pool, verdicts: new VerdictCache(store), mounts: new Map(),
    indexers: () => [{ name: 'mock', url: `http://127.0.0.1:${ixPort}`, apikey: 'k' }],
  });
  try {
    const r = await pipeline.prepare({ q: 'House S04E06' }, { maxResolutionRank: 4, preferResolutionRank: 4, exactResolutionRank: 4 });
    assert.ok(r, 'the warm-up succeeded instead of "no playable releases found"');
    const name = (r.candidate && r.candidate.name) || r.name || (r.vf && r.vf.name) || '';
    assert.match(name, /1080p/, 'it warmed the 1080p release, the best that exists');
  } finally {
    pool.close(); await mock.close(); ix.server.close(); store.close();
  }
});

test('pipeline: playback warmup pre-fetches BOTH the head and the tail (container index) so remux/ExoPlayer parse hits warm cache', async () => {
  // Regression for "plays fine, then buffers after a minute": the remux/ExoPlayer parse the
  // container index (mkv Cues / mp4 moov, usually at the END for WEB-DL) before streaming. A cold
  // tail made those seeks multi-second uncached reads → the remux trickled below the play bitrate
  // for ~30s and the startup buffer drained. The warmup must warm the tail too, not just the head.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  const store = new Store(dir);
  const pipeline = new Pipeline({ pool: () => null, verdicts: new VerdictCache(store), mounts: new Map(), indexers: () => [] });
  const reads = [];
  const size = 8e9; // a "big" (4K) mount
  const fakeVf = {
    streamable: true, size,
    read(from, to) { reads.push([from, to]); return (async function* () {})(); },
  };
  pipeline._startPlaybackWarmup(fakeVf, { cacheMaxBytes: 1024 * 1024 * 1024 });
  await new Promise((r) => setTimeout(r, 300)); // warmup fires on a 150ms timer
  assert.ok(reads.some(([f]) => f === 0), 'warms the head from offset 0');
  assert.ok(reads.some(([, t]) => t === size), 'warms the TAIL up to EOF (mkv Cues / mp4 moov)');
  store.close();
});

test('pipeline: a fast top-ranked source wins without launching a speculative grab', async () => {
  const pipeline = new Pipeline({
    pool: () => null,
    verdicts: { get: () => null, set: () => {} },
    mounts: new Map(),
  });
  const calls = [];
  pipeline._tryCandidate = async (candidate) => {
    calls.push(candidate.name);
    await new Promise((resolve) => setTimeout(resolve, 25));
    return { vf: { id: 'top-vf', streamable: true, size: 0 } };
  };
  const session = {
    id: 'fast-top', query: {}, cursor: 0, history: [],
    candidates: [
      { name: 'top', nzbUrl: 'https://indexer.test/top.nzb' },
      { name: 'unused', nzbUrl: 'https://indexer.test/unused.nzb' },
    ],
  };
  const result = await pipeline._advance(session, {}, { width: 2 });
  assert.strictEqual(result.candidate.name, 'top');
  assert.deepStrictEqual(calls, ['top'], 'a healthy fast top pick costs no second NZB grab');
});

test('pipeline: a ready healthy understudy escapes a stalled top source within a bounded grace', async () => {
  const pipeline = new Pipeline({
    pool: () => null,
    verdicts: { get: () => null, set: () => {} },
    mounts: new Map(),
  });
  const calls = [];
  pipeline._tryCandidate = (candidate) => {
    calls.push(candidate.name);
    if (candidate.name === 'stalled-top') return new Promise(() => {});
    return Promise.resolve({ vf: { id: `${candidate.name}-vf`, streamable: true, size: 0 } });
  };
  const session = {
    id: 'hedged-start', query: {}, cursor: 0, history: [],
    candidates: [
      { name: 'stalled-top', nzbUrl: 'https://indexer.test/stalled.nzb' },
      { name: 'healthy-second', nzbUrl: 'https://indexer.test/second.nzb' },
      { name: 'must-not-launch', nzbUrl: 'https://indexer.test/third.nzb' },
    ],
  };
  const t0 = Date.now();
  const result = await pipeline._advance(session, {}, { width: 2 });
  const elapsed = Date.now() - t0;
  assert.strictEqual(result.candidate.name, 'healthy-second');
  assert.deepStrictEqual(calls, ['stalled-top', 'healthy-second'],
    'once a healthy fallback is ready, do not keep consuming NZB grabs behind the stalled leader');
  assert.ok(elapsed >= 700 && elapsed < 2200,
    `fallback should commit after the hedge plus short rank grace, not the 30s mount deadline (${elapsed}ms)`);
});

test('pipeline: committing a healthy hedge cancels the stalled loser and releases startup work', async () => {
  const pipeline = new Pipeline({
    pool: () => null,
    verdicts: { get: () => null, set: () => {} },
    mounts: new Map(),
  });
  let startupReleased = false;
  pipeline._tryCandidateFresh = (candidate, mountOpts) => {
    if (candidate.name !== 'stalled-top') {
      return Promise.resolve({ vf: { id: 'healthy-vf', streamable: true, size: 0 } });
    }
    return new Promise((resolve) => {
      mountOpts.signal.addEventListener('abort', () => {
        startupReleased = true;
        resolve({ fail: 'cancelled startup' });
      }, { once: true });
    });
  };
  const session = {
    id: 'hedge-cleanup', query: {}, cursor: 0, history: [],
    candidates: [
      { name: 'stalled-top', nzbUrl: 'https://indexer.test/stalled-cleanup.nzb' },
      { name: 'healthy-second', nzbUrl: 'https://indexer.test/healthy-cleanup.nzb' },
    ],
  };
  const result = await pipeline._advance(session, {}, { width: 2 });
  assert.strictEqual(result.candidate.name, 'healthy-second');
  assert.strictEqual(startupReleased, true,
    'winner commit aborts the losing mount rather than leaving startup-priority NNTP work alive');
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(pipeline.prepareInflight.size, 0, 'the cancelled loser is removed from shared prepare state');
});

test('pipeline: source recovery hedges a stalled next release instead of waiting serially', async () => {
  const pipeline = new Pipeline({
    pool: () => null,
    verdicts: { get: () => null, set: () => {} },
    mounts: new Map(),
  });
  const calls = [];
  pipeline._tryCandidate = (candidate) => {
    calls.push(candidate.name);
    if (candidate.name === 'stalled-recovery-source') return new Promise(() => {});
    return Promise.resolve({ vf: { id: `${candidate.name}-vf`, streamable: true, size: 0 } });
  };
  const session = {
    id: 'recovery-hedge', query: {}, cursor: 0, history: [],
    candidates: [
      { name: 'stalled-recovery-source', nzbUrl: 'https://indexer.test/recovery-stalled.nzb' },
      { name: 'healthy-recovery-source', nzbUrl: 'https://indexer.test/recovery-healthy.nzb' },
      { name: 'must-not-launch', nzbUrl: 'https://indexer.test/recovery-unused.nzb' },
    ],
  };
  pipeline.sessions.set(session.id, session);

  const t0 = Date.now();
  const result = await pipeline.advance(session.id, { resumeFrac: 0.55 });
  const elapsed = Date.now() - t0;
  assert.strictEqual(result.candidate.name, 'healthy-recovery-source');
  assert.deepStrictEqual(calls, ['stalled-recovery-source', 'healthy-recovery-source'],
    'recovery launches one bounded hedge and stops once a healthy replacement is ready');
  assert.ok(elapsed >= 700 && elapsed < 2200,
    `recovery should commit the healthy hedge in about one second, not wait for the 30s mount deadline (${elapsed}ms)`);
  assert.strictEqual(session.query.resumeFrac, 0.55, 'the replacement still warms the live resume window');
});

test('pipeline: cancelling one hedge consumer preserves another play joined to the same mount', async () => {
  const pipeline = new Pipeline({
    pool: () => null,
    verdicts: { get: () => null, set: () => {} },
    mounts: new Map(),
  });
  let finish;
  let freshCalls = 0;
  let masterAborted = false;
  pipeline._tryCandidateFresh = (_candidate, opts) => {
    freshCalls++;
    opts.signal.addEventListener('abort', () => { masterAborted = true; }, { once: true });
    return new Promise((resolve) => { finish = resolve; });
  };
  const candidate = { name: 'shared', nzbUrl: 'https://indexer.test/shared.nzb' };
  const first = new AbortController();
  const second = new AbortController();
  const p1 = pipeline._tryCandidate(candidate, { signal: first.signal });
  const p2 = pipeline._tryCandidate(candidate, { signal: second.signal });
  await new Promise((resolve) => setImmediate(resolve));
  first.abort();
  assert.match((await p1).fail, /^cancelled:/);
  assert.strictEqual(masterAborted, false, 'one loser cannot abort startup work still needed by another play');
  finish({ vf: { id: 'shared-vf', streamable: true, size: 0 } });
  assert.strictEqual((await p2).vf.id, 'shared-vf');
  assert.strictEqual(freshCalls, 1, 'both consumers share one underlying mount');
});

test('pipeline: a fast missing probe aborts its BODY and stays scoped to the requested pack episode', async () => {
  const verdicts = [];
  let bodyStartedResolve;
  let bodyAborted = false;
  const bodyStarted = new Promise((resolve) => { bodyStartedResolve = resolve; });
  const abortErr = () => { const e = new Error('aborted'); e.code = 'ABORT_ERR'; return e; };
  const pool = {
    stat: async () => false,
    body: (_msgId, _priority, opts = {}) => new Promise((_resolve, reject) => {
      bodyStartedResolve();
      const abort = () => { bodyAborted = true; reject(abortErr()); };
      if (opts.signal && opts.signal.aborted) abort();
      else if (opts.signal) opts.signal.addEventListener('abort', abort, { once: true });
    }),
  };
  const pipeline = new Pipeline({
    pool: () => pool,
    verdicts: { get: () => null, set: (...args) => verdicts.push(args) },
    mounts: new Map(),
  });
  const q = (name, id, bytes) => `<file subject="a &quot;${name}&quot; yEnc (1/1)"><segments><segment bytes="${bytes}" number="1">${id}</segment></segments></file>`;
  const xml = `<?xml version="1.0"?><nzb>${q('Show.S02E01.mkv', 'e01@x', 900)}${q('Show.S02E05.mkv', 'e05@x', 500)}</nzb>`;
  const candidate = { name: 'Show.S02.COMPLETE', nzbUrl: 'https://indexer.test/episode-probe.nzb' };
  pipeline.nzbCache.set(candidate.nzbUrl, xml);

  const pending = pipeline._tryCandidate(candidate, { wantedEpisode: { s: 2, e: 5 } });
  await bodyStarted;
  const result = await pending;
  assert.match(result.fail, /^episode: first article unavailable$/);
  assert.strictEqual(bodyAborted, true,
    'a decisive missing STAT must abort the already-running mount BODY before returning');
  assert.deepStrictEqual(verdicts, [],
    'a rotten E05 member must not poison the release-wide verdict for healthy E01 and other members');
  assert.strictEqual(pipeline.prepareInflight.size, 0, 'terminal probe failure leaves no shared prepare record');
});

test('pipeline: blocked post-mount health for one pack episode never blacklists its healthy sibling', async () => {
  const verdicts = [];
  const payloads = new Map([
    ['e01@x', { name: 'Show.S02E01.mkv', data: seededPayload(48 * 1024, 0xe201) }],
    ['e05@x', { name: 'Show.S02E05.mkv', data: seededPayload(48 * 1024, 0xe205) }],
  ]);
  const pool = {
    stat: async (msgId, priority) => priority === 'startup' || msgId === 'e01@x',
    body: async (msgId) => {
      const item = payloads.get(msgId);
      return encodePart(item.data, {
        name: item.name, partNum: 1, totalParts: 1,
        begin: 1, end: item.data.length, totalSize: item.data.length,
      });
    },
  };
  const pipeline = new Pipeline({
    pool: () => pool,
    verdicts: { get: () => null, set: (...args) => verdicts.push(args) },
    mounts: new Map(),
  });
  const q = (name, id, bytes) => `<file subject="a &quot;${name}&quot; yEnc (1/1)"><segments><segment bytes="${bytes}" number="1">${id}</segment></segments></file>`;
  const xml = `<?xml version="1.0"?><nzb>${q('Show.S02E01.mkv', 'e01@x', 49152)}${q('Show.S02E05.mkv', 'e05@x', 49152)}</nzb>`;
  const candidate = { name: 'Show.S02.COMPLETE', nzbUrl: 'https://indexer.test/episode-health.nzb' };
  pipeline.nzbCache.set(candidate.nzbUrl, xml);

  const fifth = await pipeline._tryCandidate(candidate, { wantedEpisode: { s: 2, e: 5 } });
  assert.strictEqual(fifth.fail, 'health: blocked');
  assert.deepStrictEqual(verdicts, [],
    'selected-member health must not write release-wide blocked/degraded/verified verdicts');
  const first = await pipeline._tryCandidate(candidate, { wantedEpisode: { s: 2, e: 1 } });
  assert.ok(first.vf && !first.fail, 'the healthy sibling still mounts after E05 was blocked');
  assert.match(first.vf.name, /S02E01/);
  assert.deepStrictEqual(verdicts, [], 'the healthy sibling remains request-scoped too');
});

test('pipeline: an ordinary exact-episode release still caches its blocked verdict for fast skipping', async () => {
  const verdicts = [];
  const payload = seededPayload(48 * 1024, 0xe505);
  const pool = {
    stat: async (_msgId, priority) => priority === 'startup',
    body: async () => encodePart(payload, {
      name: 'Show.S02E05.mkv', partNum: 1, totalParts: 1,
      begin: 1, end: payload.length, totalSize: payload.length,
    }),
  };
  const pipeline = new Pipeline({
    pool: () => pool,
    verdicts: { get: () => null, set: (...args) => verdicts.push(args) },
    mounts: new Map(),
  });
  const xml = '<?xml version="1.0"?><nzb><file subject="a &quot;Show.S02E05.mkv&quot; yEnc (1/1)"><segments><segment bytes="49152" number="1">e05@x</segment></segments></file></nzb>';
  const candidate = { name: 'Show.S02E05.1080p.WEB-DL', nzbUrl: 'https://indexer.test/exact-episode-health.nzb' };
  pipeline.nzbCache.set(candidate.nzbUrl, xml);

  const result = await pipeline._tryCandidate(candidate, { wantedEpisode: { s: 2, e: 5 } });
  assert.strictEqual(result.fail, 'health: blocked');
  assert.ok(verdicts.some(([, verdict]) => verdict === 'blocked'),
    'single-episode failures remain release-wide cache entries so later source walks skip them quickly');
});

// B06B-02 (owner answer D-02, early grid check): an NZB whose article list has a gap is refused at
// mount time, even when the health STATs are slow enough that the bounded gate would time out.
test('pipeline: an NZB with a gap in its article list is refused at mount, before the bounded gate', async () => {
  const part = 16 * 1024;
  const payload = seededPayload(4 * part, 0x6a90);
  const articles = new Map();
  const segs = [];
  for (let p = 0; p < 4; p++) {
    const id = `gap${p + 1}@x`;
    articles.set(id, encodePart(payload, {
      name: 'Gap.Movie.2020.mkv', partNum: p + 1, totalParts: 4,
      begin: p * part, end: (p + 1) * part, totalSize: payload.length,
    }));
    if (p !== 2) segs.push(`<segment bytes="${part}" number="${p + 1}">${id}</segment>`);
  }
  const pool = {
    stat: () => new Promise(() => {}), // health never answers: the gate would time out and play
    body: async (msgId) => articles.get(String(msgId).replace(/[<>]/g, '')),
  };
  const pipeline = new Pipeline({ pool: () => pool, verdicts: { get: () => null, set: () => {} }, mounts: new Map() });
  const xml = `<?xml version="1.0"?><nzb><file subject="a &quot;Gap.Movie.2020.mkv&quot; yEnc (1/4)"><segments>${segs.join('')}</segments></file></nzb>`;
  const candidate = { name: 'Gap.Movie.2020.1080p.WEB-DL', nzbUrl: 'https://indexer.test/gap.nzb' };
  pipeline.nzbCache.set(candidate.nzbUrl, xml);
  const t0 = Date.now();
  const result = await pipeline._tryCandidate(candidate, {});
  assert.strictEqual(result.fail, 'health: blocked');
  assert.ok(Date.now() - t0 < 400, 'refused before the bounded gate, not after it');
});

// Review R1 (B06B-02): a reposted last part listed twice is not a gap. The pre-gate refusal above
// must not fire for it, and no house-wide `blocked` verdict may be written.
test('pipeline: an NZB that lists its last part twice mounts and writes no blocked verdict', async () => {
  const part = 16 * 1024;
  const payload = seededPayload(3 * part + 4000, 0x6a91);
  const articles = new Map();
  const segs = [];
  for (let p = 0; p < 4; p++) {
    const id = `dup${p + 1}@x`;
    const end = Math.min(payload.length, (p + 1) * part);
    articles.set(id, encodePart(payload, {
      name: 'Dup.Movie.2020.mkv', partNum: p + 1, totalParts: 4,
      begin: p * part, end, totalSize: payload.length,
    }));
    segs.push(`<segment bytes="${end - p * part}" number="${p + 1}">${id}</segment>`);
  }
  articles.set('dup4b@x', articles.get('dup4@x'));
  segs.push(`<segment bytes="4000" number="4">dup4b@x</segment>`);
  const verdicts = [];
  const pool = {
    stat: async () => true,
    body: async (msgId) => articles.get(String(msgId).replace(/[<>]/g, '')),
  };
  const pipeline = new Pipeline({ pool: () => pool, verdicts: { get: () => null, set: (...a) => verdicts.push(a) }, mounts: new Map() });
  const xml = `<?xml version="1.0"?><nzb><file subject="a &quot;Dup.Movie.2020.mkv&quot; yEnc (1/4)"><segments>${segs.join('')}</segments></file></nzb>`;
  const candidate = { name: 'Dup.Movie.2020.1080p.WEB-DL', nzbUrl: 'https://indexer.test/dup.nzb' };
  pipeline.nzbCache.set(candidate.nzbUrl, xml);
  const result = await pipeline._tryCandidate(candidate, {});
  assert.ok(result.vf && !result.fail, `the release mounts (${result.fail || 'ok'})`);
  assert.strictEqual(result.vf.deadPieceCount(), 0);
  assert.ok(!verdicts.some(([, verdict]) => verdict === 'blocked'), 'no house-wide blocked verdict');
  const parts = [];
  for await (const c of result.vf.read(0, result.vf.size, { priority: 'playback' })) parts.push(c);
  assert.ok(Buffer.concat(parts).equals(payload), 'byte-identical');
});

// B07A-01 (14-P1): Newznab NZB links often carry the user id and API key in the PATH
// (.../getnzb/<id>.nzb&i=<uid>&r=<key>, no "?"), so `url.split('?')[0]` kept the key in every
// fetchUrl error text, and those texts reached attempts[].fail in Play/prepare/advance answers.
function nzbLeakServer(kind) {
  const net = require('net');
  const srv = net.createServer((sock) => {
    sock.on('error', () => {});
    sock.once('data', () => {
      if (kind === 'early') { sock.write('HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n<nzb>'); sock.end(); }
      else if (kind === 'loop') { sock.write('HTTP/1.1 302 Found\r\nLocation: /getnzb/abc.nzb&i=42&r=MARKERKEY\r\nContent-Length: 0\r\n\r\n'); sock.end(); }
      // 'silent': accept and never answer
    });
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv)));
}

test('fetchUrl: error texts name only the host, never a path-style indexer key', async () => {
  const { fetchUrl } = require('../server/newznab');
  const runs = [
    ['silent', { timeoutMs: 200, deadlineMs: 2000 }, /^timeout after 200ms: /],
    ['silent', { timeoutMs: 2000, deadlineMs: 200 }, /^deadline after 200ms: /],
    ['early', { timeoutMs: 1000, deadlineMs: 2000 }, /^connection closed before the response was complete: /],
    ['loop', { timeoutMs: 1000, deadlineMs: 4000 }, /^too many redirects: /],
  ];
  for (const [kind, opts, words] of runs) {
    const srv = await nzbLeakServer(kind);
    const port = srv.address().port;
    try {
      const err = await fetchUrl(`http://127.0.0.1:${port}/getnzb/abc.nzb&i=42&r=MARKERKEY`, opts).then(() => null, (e) => e);
      assert.ok(err, `${kind}: rejects`);
      assert.match(err.message, words, `${kind}: the leading words stay (search errors are classified by them)`);
      assert.ok(!/MARKERKEY|getnzb|&i=/.test(err.message), `${kind}: no key or path in "${err.message}"`);
      assert.ok(err.message.includes(`127.0.0.1:${port}`), `${kind}: the host stays for the log`);
    } finally { srv.close(); }
  }
  const big = http.createServer((req, res) => { res.writeHead(200); res.end(Buffer.alloc(4096)); });
  await new Promise((r) => big.listen(0, '127.0.0.1', r));
  try {
    const err = await fetchUrl(`http://127.0.0.1:${big.address().port}/getnzb/abc.nzb&i=42&r=MARKERKEY`, { maxBytes: 1024 }).then(() => null, (e) => e);
    assert.match(err.message, /^response too large \(>1024 bytes\): /);
    assert.ok(!/MARKERKEY|getnzb/.test(err.message));
  } finally { big.close(); }
});

test('pipeline: an NZB download failure gives a fixed nzb: reason without the link or its key', async () => {
  for (const [kind, want] of [['early', /^nzb: connection closed early$/], ['loop', /^nzb: too many redirects$/]]) {
    const srv = await nzbLeakServer(kind);
    try {
      const pipeline = new Pipeline({ pool: () => null, verdicts: { get: () => null, set: () => {} }, mounts: new Map() });
      const candidate = { name: 'Leak.Movie.2020.1080p.WEB-DL', indexer: 'idx', nzbUrl: `http://127.0.0.1:${srv.address().port}/getnzb/abc.nzb&i=42&r=MARKERKEY` };
      const res = await pipeline._tryCandidate(candidate, {});
      assert.match(String(res.fail), want);
      assert.ok(!/http|MARKERKEY|getnzb/.test(res.fail), `no link in "${res.fail}"`);
    } finally { srv.close(); }
  }
  const pipeline = new Pipeline({ pool: () => null, verdicts: { get: () => null, set: () => {} }, mounts: new Map() });
  const refused = await pipeline._tryCandidate({ name: 'Leak.Movie.2020.1080p.WEB-DL', indexer: 'idx', nzbUrl: 'http://127.0.0.1:1/getnzb/abc.nzb&i=42&r=MARKERKEY' }, {});
  assert.match(String(refused.fail), /^nzb: download failed \(ECONNREFUSED\)$/);
  assert.ok(/couldn't reach a provider/.test(summarizeAttempts([refused])), 'a refused connection is still summarized as a connection problem');
});

test('debug.redact: path-style Newznab keys are masked', () => {
  const debug = require('../server/debug');
  const out = debug.redact('fetch x/getnzb/1.nzb&i=42&r=MARKERKEY failed; also /r=OTHERKEY/ and ?apikey=K');
  assert.ok(!/MARKERKEY|OTHERKEY/.test(out), out);
  assert.ok(!/&i=42/.test(out), out);
});

test('pipeline: a short upload is remembered for that NZB only, so a full re-post with the same name still plays', () => {
  const keys = [];
  const pipeline = new Pipeline({
    pool: () => null,
    verdicts: { get: () => null, set: (key) => keys.push(key) },
    mounts: new Map(),
  });
  const candidate = { name: 'Heat.1995.1080p.BluRay.x264-GRP', nzbUrl: 'https://indexer.test/short.nzb' };
  pipeline._recordVerdict(candidate, 'unstreamable', { streamClass: 'stub', sizeGb: 0.2 });
  assert.ok(!keys.some((k) => String(k).startsWith('t:')), 'no title-wide verdict for a stub');
  keys.length = 0;
  pipeline._recordVerdict(candidate, 'unstreamable', { streamClass: 'compressed' });
  assert.ok(keys.some((k) => String(k).startsWith('t:')), 'compressed still skips every copy of that release name');
});

test('pipeline: a provider outage during mount is not saved as a broken release', async () => {
  for (const make of [
    () => Object.assign(new Error('no usenet provider reachable'), { code: 'NO_PROVIDER' }),
    () => Object.assign(new Error('connect ECONNREFUSED 10.0.0.9:563'), { code: 'ECONNREFUSED' }),
    () => new Error('481 Authentication failed'),
  ]) {
    const verdicts = [];
    const pool = {
      stat: async () => true,
      body: async () => { throw make(); },
    };
    const pipeline = new Pipeline({
      pool: () => pool,
      verdicts: { get: () => null, set: (...args) => verdicts.push(args) },
      mounts: new Map(),
    });
    const xml = '<?xml version="1.0"?><nzb><file subject="a &quot;Movie.2026.mkv&quot; yEnc (1/1)"><segments><segment bytes="900" number="1">movie@x</segment></segments></file></nzb>';
    const candidate = { name: 'Movie.2026', nzbUrl: 'https://indexer.test/outage.nzb' };
    pipeline.nzbCache.set(candidate.nzbUrl, xml);
    const result = await pipeline._tryCandidate(candidate);
    assert.match(String(result.fail), /^mount:|provider unreachable/);
    assert.deepStrictEqual(verdicts.map(([, v]) => v), [],
      `"${make().message}" must not hide this release for 6 hours`);
  }
});

test('pipeline: mount deadline aborts underlying BODY before returning the timeout', async () => {
  const verdicts = [];
  let bodyStartedResolve;
  let bodyAborted = false;
  const bodyStarted = new Promise((resolve) => { bodyStartedResolve = resolve; });
  const pool = {
    stat: async () => true,
    body: (_msgId, _priority, opts = {}) => new Promise((_resolve, reject) => {
      bodyStartedResolve();
      const abort = () => {
        bodyAborted = true;
        const e = new Error('aborted'); e.code = 'ABORT_ERR'; reject(e);
      };
      if (opts.signal && opts.signal.aborted) abort();
      else if (opts.signal) opts.signal.addEventListener('abort', abort, { once: true });
    }),
  };
  const pipeline = new Pipeline({
    pool: () => pool,
    verdicts: { get: () => null, set: (...args) => verdicts.push(args) },
    mounts: new Map(),
    mountDeadlineMs: 20,
  });
  const xml = '<?xml version="1.0"?><nzb><file subject="a &quot;Movie.2026.mkv&quot; yEnc (1/1)"><segments><segment bytes="900" number="1">movie@x</segment></segments></file></nzb>';
  const candidate = { name: 'Movie.2026', nzbUrl: 'https://indexer.test/timeout.nzb' };
  pipeline.nzbCache.set(candidate.nzbUrl, xml);

  const pending = pipeline._tryCandidate(candidate);
  await bodyStarted;
  const result = await pending;
  assert.match(result.fail, /^mount: mount timeout/);
  assert.strictEqual(bodyAborted, true,
    'the deadline result must synchronously release its startup BODY instead of waiting on provider timeout');
  assert.ok(verdicts.some(([, verdict]) => verdict === 'mount-failed'),
    'a genuine mount deadline remains a source-health failure for a non-episode release');
  assert.strictEqual(pipeline.prepareInflight.size, 0, 'terminal mount timeout leaves no shared prepare record');
});

test('pipeline: hedge cancellation aborts BODY without poisoning source health or failure metrics', async () => {
  const verdicts = [];
  let bodyStartedResolve;
  let bodyAborted = false;
  const bodyStarted = new Promise((resolve) => { bodyStartedResolve = resolve; });
  const pool = {
    stat: async () => true,
    body: (_msgId, _priority, opts = {}) => new Promise((_resolve, reject) => {
      bodyStartedResolve();
      const abort = () => {
        bodyAborted = true;
        const e = new Error('aborted'); e.code = 'ABORT_ERR'; reject(e);
      };
      if (opts.signal && opts.signal.aborted) abort();
      else if (opts.signal) opts.signal.addEventListener('abort', abort, { once: true });
    }),
  };
  const pipeline = new Pipeline({
    pool: () => pool,
    verdicts: { get: () => null, set: (...args) => verdicts.push(args) },
    mounts: new Map(),
  });
  const xml = '<?xml version="1.0"?><nzb><file subject="a &quot;Healthy.But.Slower.2026.mkv&quot; yEnc (1/1)"><segments><segment bytes="900" number="1">slow@x</segment></segments></file></nzb>';
  const candidate = { name: 'Healthy.But.Slower.2026', nzbUrl: 'https://indexer.test/healthy-slower.nzb' };
  pipeline.nzbCache.set(candidate.nzbUrl, xml);
  const consumer = new AbortController();

  const pending = pipeline._tryCandidate(candidate, { signal: consumer.signal });
  await bodyStarted;
  consumer.abort();
  assert.match((await pending).fail, /^cancelled:/);
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(bodyAborted, true, 'the losing hedge releases its active BODY');
  assert.deepStrictEqual(verdicts, [], 'cancellation never records missing/mount-failed verdicts');
  assert.strictEqual(pipeline.metrics.mountFailures, 0, 'cancellation is not counted as a source mount failure');
});

test('pipeline: a play arriving after master abort starts a fresh prepare record', async () => {
  const pipeline = new Pipeline({
    pool: () => null,
    verdicts: { get: () => null, set: () => {} },
    mounts: new Map(),
  });
  const finish = [];
  let freshCalls = 0;
  pipeline._tryCandidateFresh = () => {
    freshCalls++;
    return new Promise((resolve) => { finish.push(resolve); });
  };
  const candidate = { name: 'shared-after-abort', nzbUrl: 'https://indexer.test/shared-after-abort.nzb' };
  const firstConsumer = new AbortController();
  const first = pipeline._tryCandidate(candidate, { signal: firstConsumer.signal });
  await new Promise((resolve) => setImmediate(resolve));
  firstConsumer.abort();
  assert.match((await first).fail, /^cancelled:/);

  const second = pipeline._tryCandidate(candidate);
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(freshCalls, 2,
    'the later play must not join an aborted master still unwinding a shared NZB fetch');
  assert.strictEqual(pipeline.prepareInflight.size, 1, 'only the replacement prepare record remains joinable');
  finish[0]({ fail: 'old cancelled record unwound' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(pipeline.prepareInflight.size, 1,
    'the old record finishing cannot delete the replacement record');
  finish[1]({ vf: { id: 'replacement-vf', streamable: true, size: 0 } });
  assert.strictEqual((await second).vf.id, 'replacement-vf');
  assert.strictEqual(pipeline.prepareInflight.size, 0);
});

test('pipeline: rank grace still preserves a nearly-ready higher-ranked source', async () => {
  const pipeline = new Pipeline({
    pool: () => null,
    verdicts: { get: () => null, set: () => {} },
    mounts: new Map(),
  });
  const calls = [];
  pipeline._tryCandidate = async (candidate) => {
    calls.push(candidate.name);
    if (candidate.name === 'top') await new Promise((resolve) => setTimeout(resolve, 920));
    return { vf: { id: `${candidate.name}-vf`, streamable: true, size: 0 } };
  };
  const session = {
    id: 'rank-grace', query: {}, cursor: 0, history: [],
    candidates: [
      { name: 'top', nzbUrl: 'https://indexer.test/top.nzb' },
      { name: 'second', nzbUrl: 'https://indexer.test/second.nzb' },
      { name: 'unused', nzbUrl: 'https://indexer.test/unused.nzb' },
    ],
  };
  const result = await pipeline._advance(session, {}, { width: 2 });
  assert.strictEqual(result.candidate.name, 'top', 'the short grace preserves rank when top is nearly ready');
  assert.deepStrictEqual(calls, ['top', 'second']);
});

test('pipeline: playback warmup warms the RESUME byte window so a Continue-Watching resume is not a cold seek', async () => {
  // A resume seeks straight to a deep mid-file byte offset that the head/tail warm never primed —
  // the 20-30s native resume lag. resumeFrac (resume seconds / duration, supplied by the client)
  // warms THAT window on the read-ahead lane (plus only a small head, since the head isn't played on
  // a resume). With NO resumeFrac the behaviour is unchanged (full head + tail).
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  const store = new Store(dir);
  const pipeline = new Pipeline({ pool: () => null, verdicts: new VerdictCache(store), mounts: new Map(), indexers: () => [] });
  const size = 8e9; // a "big" (4K) mount
  const reads = [];
  const resumeVf = { streamable: true, size, read(from, to) { reads.push([from, to]); return (async function* () {})(); } };
  pipeline._startPlaybackWarmup(resumeVf, { cacheMaxBytes: 1024 * 1024 * 1024 }, 0.5); // resume at ~50%
  await new Promise((r) => setTimeout(r, 300));
  const mid = size * 0.5;
  assert.ok(reads.some(([f, t]) => f <= mid && t >= mid), 'warms a byte window covering the ~50% resume offset');
  assert.ok(reads.some(([f]) => f === 0), 'still warms a (small) head for the container-header parse');

  const reads2 = [];
  const freshVf = { streamable: true, size, read(from, to) { reads2.push([from, to]); return (async function* () {})(); } };
  pipeline._startPlaybackWarmup(freshVf, { cacheMaxBytes: 1024 * 1024 * 1024 }); // no resumeFrac
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(reads2.some(([f]) => f === 0) && reads2.some(([, t]) => t === size), 'no resumeFrac → classic head + tail warm');
  assert.ok(!reads2.some(([f, t]) => f > size * 0.2 && t < size * 0.8), 'no resumeFrac → no mid-file resume warm');

  const reads3 = [];
  const startOverVf = { streamable: true, size, read(from, to) { reads3.push([from, to]); return (async function* () {})(); } };
  pipeline._startPlaybackWarmup(startOverVf, { cacheMaxBytes: 1024 * 1024 * 1024 }, 0.5);
  await new Promise((r) => setTimeout(r, 300));
  const resumeHead = reads3.filter(([f]) => f === 0).map(([, t]) => t);
  assert.ok(resumeHead.some((t) => t <= 16 * 1024 * 1024), 'resume prepare warms only a small head');
  pipeline._startPlaybackWarmup(startOverVf, { cacheMaxBytes: 1024 * 1024 * 1024 }, 0);
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(reads3.some(([f, t]) => f === 0 && t >= 96 * 1024 * 1024),
    'Start Over on a resume-prepared mount must expand to a full 0:00 head warm');
  store.close();
});

test('pipeline: active mount rebalance shrinks read-ahead when another stream starts', async () => {
  const now = Date.now();
  const mounts = new Map();
  const pipeline = new Pipeline({
    pool: () => null,
    verdicts: { get: () => null, set: () => {} },
    mounts,
    performance: () => ({
      usableConnections: 20,
      reserveConnections: 4,
      maxConnPerStream1080: 12,
      maxConnPerStream4k: 20,
    }),
  });
  const mk = (id) => ({
    id, size: 2e9, streamable: true, _touched: now, _playbackTouched: now, trimCalls: 0,
    trimCache() { this.trimCalls++; },
  });

  const first = mk('first');
  mounts.set(first.id, first);
  assert.strictEqual(pipeline.rebalancePlaybackWindows(now), 1);
  // Owner-approved 2026-10-11: the Auto minimum is 6 lines (2 stay free for the picture, 4 fetch ahead).
  assert.strictEqual(first.readAhead, 6, 'single Auto stream starts at the 1080p need and leaves spare for the next Play');
  assert.strictEqual(first.maxReadAhead, 6, 'a healthy Auto stream does not boost past the bandwidth cap');
  assert.strictEqual(first.cacheMaxBytes, 96 * 1024 * 1024, 'single stream gets the full 1080p cache budget');
  first._warmedResumeFrac = 0.5;
  first._warmedResumeRange = { start: 100, end: 200, at: now };

  const second = mk('second');
  mounts.set(second.id, second);
  assert.strictEqual(pipeline.rebalancePlaybackWindows(now), 2);
  assert.strictEqual(first.readAhead, 6, 'existing stream stays on the 1080p need when a neighbor joins');
  assert.strictEqual(second.readAhead, 6, 'new stream gets the same 1080p need, not leftover spare');
  assert.strictEqual(first.maxReadAhead, 6, 'existing stream does not borrow spare just because a second Play started');
  assert.strictEqual(second.maxReadAhead, 6, 'new stream boost ceiling stays on the need');
  assert.strictEqual(first.cacheMaxBytes, 48 * 1024 * 1024, 'existing stream cache budget shrinks with concurrency');
  assert.strictEqual(second.cacheMaxBytes, 48 * 1024 * 1024, 'new stream cache budget matches concurrency');
  assert.strictEqual(first._warmedResumeRange, null, 'an active fair-share cache shrink invalidates stale resume coverage');
  first._warmedResumeRange = { start: 100, end: 200, at: now };
  pipeline.rebalancePlaybackWindows(now);
  assert.deepStrictEqual(first._warmedResumeRange, { start: 100, end: 200, at: now },
    'identical active-window reapplication preserves fresh resume coverage');
  assert.ok(first.trimCalls >= 2, 'rebalance trims retained decoded bytes after shrinking');
  assert.strictEqual(pipeline.metricsSnapshot().windowRebalances, 3, 'rebalance telemetry should track every window recalculation');
});

test('pipeline: auto grow/give-away uses playhead coverage, not tail cache or a fresh Play', () => {
  const now = 2_000_000;
  const perf = {
    usableConnections: 20,
    reserveConnections: 4,
    maxConnPerStream1080: 12,
    maxConnPerStream4k: 20,
    connectionMode: 'auto',
  };
  const held = (kind, ahead, extra = {}) => ({
    size: 2e9,
    aheadCacheBytes: ahead,
    _activeStreamReads: 1,
    _playbackTouched: now - 60_000,
    _allocKind: kind,
    _allocKindSince: now - 15_000,
    ...extra,
  });

  const even = allocateStreamConnections(
    [{ size: 2e9, _playbackTouched: now, _activeStreamReads: 1 }, { size: 2e9, _playbackTouched: now, _activeStreamReads: 1 }],
    perf,
    { viewerChanged: true, now, holdMs: 8000 },
  );
  // Owner-approved 2026-10-11: the Auto minimum is 6 lines (2 stay free for the picture, 4 fetch ahead).
  assert.deepStrictEqual([...even], [6, 6], 'unknown coverage stays on the need-based share');

  const join = allocateStreamConnections(
    [held('fat', 200e6), held('starve', 0)],
    perf,
    { viewerChanged: true, now, holdMs: 8000, lastStealAt: 0 },
  );
  assert.deepStrictEqual([...join], [6, 6], 'a new Play must not dump a healthy stream below the floor');

  const steal = allocateStreamConnections(
    [held('fat', 200e6), held('starve', 0)],
    perf,
    { viewerChanged: false, now, holdMs: 8000, lastStealAt: 0 },
  );
  assert.ok(steal[1] > steal[0], 'a held starve grows from leftover spare or a fat stream');
  assert.ok(steal[0] >= 4, 'give-away never steals the playback-head floor');

  const custom = allocateStreamConnections(
    [held('fat', 200e6), held('starve', 0)],
    { ...perf, connectionMode: 'custom' },
    { viewerChanged: false, now, holdMs: 0, lastStealAt: 0 },
  );
  assert.deepStrictEqual([...custom], [8, 8], 'Custom mode keeps even split even when one stream is starving');

  const tailLooksFat = classifyStreamNeed({
    size: 2e9,
    cacheBytes: 200e6,
    _activeStreamReads: 1,
    _playbackTouched: now - 60_000,
  }, now);
  assert.strictEqual(tailLooksFat, 'ok', 'total cache without playhead-ahead bytes must not look fat');

  const tailAhead = classifyStreamNeed({
    size: 2e9,
    aheadCacheBytes: 2e6,
    cacheBytes: 200e6,
    _activeStreamReads: 1,
    _playbackTouched: now - 60_000,
  }, now);
  assert.strictEqual(tailAhead, 'starve', 'only bytes ahead of the playhead count as coverage');

  const pausedEmpty = classifyStreamNeed({
    size: 2e9,
    aheadCacheBytes: 0,
    _activeStreamReads: 0,
    _playbackTouched: now - 10_000,
  }, now);
  assert.strictEqual(pausedEmpty, 'ok', 'a paused empty mount must not steal sockets as if it were starving');

  const fresh = classifyStreamNeed({
    size: 2e9,
    aheadCacheBytes: 0,
    _activeStreamReads: 1,
    _playbackTouched: now - 1000,
  }, now);
  assert.strictEqual(fresh, 'ok', 'the first seconds of Play stay on fair-share');

  const tight = allocateStreamConnections(
    [
      { size: 8e9, _tracks: { duration: 700 }, _activeStreamReads: 1, _playbackTouched: now - 60_000 },
      { size: 8e9, _tracks: { duration: 700 }, _activeStreamReads: 1, _playbackTouched: now - 60_000 },
    ],
    { ...perf, usableConnections: 40, reserveConnections: 4, serverDownloadMbps: 40, maxConnPerStream4k: 20 },
    { viewerChanged: false, now },
  );
  assert.ok(tight.every((n) => n <= 6), 'a tight download pipe must not grow extra sockets');

  const frozen = allocateStreamConnections(
    [held('fat', 200e6), held('starve', 0)],
    perf,
    { viewerChanged: false, now, holdMs: 0, lastStealAt: 0, growFrozen: true },
  );
  assert.deepStrictEqual([...frozen], [6, 6], 'a recent 502 freezes grow and give-away');

  const cached = allocateStreamConnections(
    [
      {
        size: 800e6,
        lastPlaybackOffset: 0,
        aheadCacheBytes: 800e6,
        _tracks: { duration: 5400 },
        _activeStreamReads: 1,
        _playbackTouched: now - 60_000,
      },
      held('starve', 0, { size: 8e9, _tracks: { duration: 700 } }),
    ],
    perf,
    { viewerChanged: false, now, holdMs: 0, lastStealAt: 0 },
  );
  assert.strictEqual(cached[0], 6, 'a small movie already in RAM drips to the floor so the next play can use those sockets');

  const freshCached = allocateStreamConnections(
    [{
      size: 800e6,
      lastPlaybackOffset: 0,
      aheadCacheBytes: 800e6,
      _tracks: { duration: 5400 },
      _activeStreamReads: 1,
      _playbackTouched: now,
    }],
    perf,
    { viewerChanged: false, now },
  );
  assert.strictEqual(freshCached[0], 6, 'a fresh small Play starts at the need, not leftover spare');
});

test('pipeline: Auto sizes sockets from bitrate, grows only when behind, and sizes cache by RAM need', () => {
  const now = 2_000_000;
  const perf = { usableConnections: 24, reserveConnections: 4, connectionMode: 'auto' };
  const alone = allocateStreamConnections(
    [{ size: 2e9, _playbackTouched: now - 60_000, _activeStreamReads: 1 }],
    perf,
    { viewerChanged: false, now },
  );
  // Owner-approved 2026-10-11: the Auto minimum is 6 lines (2 stay free for the picture, 4 fetch ahead).
  assert.deepStrictEqual([...alone], [6], 'a healthy 1080p Play uses the need, not leftover sockets');

  const behind = allocateStreamConnections(
    [{
      size: 8e9, _tracks: { duration: 700 }, aheadCacheBytes: 0,
      _activeStreamReads: 1, _playbackTouched: now - 60_000,
      _allocKind: 'starve', _allocKindSince: now - 15_000,
    }],
    perf,
    { viewerChanged: false, now, holdMs: 0 },
  );
  assert.ok(behind[0] > 10, 'a 4K that is falling behind gets more than 10');

  const fat = allocateStreamConnections(
    [{
      size: 2e9, aheadCacheBytes: 200e6,
      _activeStreamReads: 1, _playbackTouched: now - 60_000,
      _allocKind: 'fat', _allocKindSince: now - 15_000,
    }],
    perf,
    { viewerChanged: false, now, holdMs: 0 },
  );
  assert.deepStrictEqual([...fat], [6], 'a fat 1080p Play stays at the need so spare is ready for someone else');

  assert.ok(autoStreamCap({ size: 8e9, _tracks: { duration: 700 } }, perf, { starving: true })
    > autoStreamCap({ size: 2e9 }, perf),
    'a starving 4K may use more sockets than a healthy 1080');
  const starveW = cacheNeedWeight({
    size: 2e9, aheadCacheBytes: 0, _activeStreamReads: 1, _playbackTouched: now - 60_000,
  }, now);
  const fatW = cacheNeedWeight({
    size: 2e9, aheadCacheBytes: 200e6, _activeStreamReads: 1, _playbackTouched: now - 60_000,
  }, now);
  assert.ok(starveW > fatW, 'a falling-behind playhead gets a larger share of the RAM cache');
  assert.ok(playbackRamFraction(3000) < playbackRamFraction(16000), 'a small box keeps a shallower RAM cache');

  const starting = allocateStreamConnections(
    [{ size: 8e9, _tracks: { duration: 700 }, _playbackTouched: now, _activeStreamReads: 1 }],
    perf,
    { viewerChanged: false, now },
  );
  assert.ok(starting[0] > 10, 'a fresh 4K Play may use leftover spare immediately so first picture fills faster');

  const capped = allocateStreamConnections(
    [{
      size: 8e9, _tracks: { duration: 700 }, aheadCacheBytes: 0,
      _activeStreamReads: 1, _playbackTouched: now - 60_000,
      _allocKind: 'starve', _allocKindSince: now - 15_000,
    }],
    { ...perf, usableConnections: 80, reserveConnections: 8, maxConnPerStream4k: 12 },
    { viewerChanged: false, now, holdMs: 0 },
  );
  assert.ok(capped[0] <= 12, 'Auto still honors Max 4K connections as a ceiling');
});

test('pipeline: a 4K episode under 4GB still gets 4K sockets and bitrate, not 1080p', () => {
  const now = 2_000_000;
  const ep4k = {
    size: 3.2e9,
    _releaseName: 'Show.Name.S01E01.2160p.WEB-DL.HDR.x265-GROUP',
    _tracks: { duration: 3300 },
    _activeStreamReads: 1,
    _playbackTouched: now - 60_000,
    _allocKind: 'starve',
    _allocKindSince: now - 15_000,
    aheadCacheBytes: 0,
  };
  const ep1080 = {
    size: 3.2e9,
    _releaseName: 'Show.Name.S01E01.1080p.WEB-DL.x264-GROUP',
    _tracks: { duration: 3300 },
    _activeStreamReads: 1,
    _playbackTouched: now - 60_000,
  };
  assert.equal(streamIsUhd(ep4k), true, '2160p in the release name is 4K even under 4GB');
  assert.equal(streamIsUhd(ep1080), false, 'same-size 1080p episode stays 1080p');
  assert.ok(streamNeedMbps(ep4k) > streamNeedMbps(ep1080), '4K episode asks for more bitrate than 1080p');

  const customPerf = {
    usableConnections: 40,
    reserveConnections: 4,
    connectionMode: 'custom',
    maxConnPerStream1080: 12,
    maxConnPerStream4k: 20,
  };
  const custom4k = allocateStreamConnections([ep4k], customPerf, { viewerChanged: false, now });
  const custom1080 = allocateStreamConnections([ep1080], customPerf, { viewerChanged: false, now });
  assert.equal(custom4k[0], 20, 'Custom 4K cap applies to a short 2160p episode');
  assert.equal(custom1080[0], 12, 'Custom 1080p cap stays on a same-size 1080p episode');

  const autoPerf = { usableConnections: 24, reserveConnections: 4, connectionMode: 'auto' };
  const starve4k = allocateStreamConnections([ep4k], autoPerf, { viewerChanged: false, now, holdMs: 0 });
  const healthy1080 = allocateStreamConnections([ep1080], autoPerf, { viewerChanged: false, now });
  assert.ok(starve4k[0] > healthy1080[0], 'a starving 4K episode grows past a healthy 1080p');
  assert.equal(streamStartupNeedSlots(3.2e9, 'startup', ep4k._releaseName), 18,
    'short 2160p episode still asks for 4K startup slots');
  assert.equal(streamStartupNeedSlots(3.2e9, 'startup', ep1080._releaseName), 10,
    'same-size 1080p episode keeps the 1080p startup budget');
  assert.equal(streamStartupNeedSlots(3.2e9, 'readAhead', ep4k._releaseName), 0,
    'read-ahead does not reserve startup slots');
});

test('vfs: the player takes the read-ahead copy when it lands before the fast-lane re-fetch', async () => {
  const part = 24 * 1024;
  const data = seededPayload(part * 2, 0x5eed);
  const piece = (n) => encodePart(data, {
    name: 'Ahead.mkv', partNum: n + 1, totalParts: 2,
    begin: n * part, end: (n + 1) * part, totalSize: data.length,
  });
  let fastAborted = false;
  const pool = {
    stat: async () => true,
    body: (msgId, priority, opts = {}) => {
      if (msgId === 'p1@x') return Promise.resolve(piece(0));
      if (priority === 'readAhead') return new Promise((resolve) => setTimeout(() => resolve(piece(1)), 30));
      return new Promise((_resolve, reject) => {
        opts.signal.addEventListener('abort', () => {
          fastAborted = true;
          reject(Object.assign(new Error('aborted'), { code: 'ABORT_ERR' }));
        }, { once: true });
      });
    },
  };
  const vf = new NzbFileStream(pool, {
    subject: '"Ahead.mkv" yEnc (1/2)',
    segments: [{ msgId: 'p1@x', bytes: part }, { msgId: 'p2@x', bytes: part }],
  }, { readAhead: 0 });
  await vf.mount();
  vf._fetchSegment(1, 'readAhead').catch(() => {});
  const got = await Promise.race([
    vf._fetchSegment(1, 'playback'),
    new Promise((_, reject) => setTimeout(() => reject(new Error('player waited on the stuck re-fetch')), 2000)),
  ]);
  assert.ok(Buffer.from(got).equals(data.subarray(part)), 'the player gets the second piece');
  assert.strictEqual(fastAborted, true, 'the spare fast-lane fetch is let go');
});

test('vfs: unreachable providers do not mark a release blocked', async () => {
  const fileEntry = {
    subject: 'Show.S01E01.mkv (1/6)',
    segments: [
      { msgId: 'a@test', bytes: 1000 },
      { msgId: 'b@test', bytes: 1000 },
      { msgId: 'c@test', bytes: 1000 },
      { msgId: 'd@test', bytes: 1000 },
      { msgId: 'e@test', bytes: 1000 },
      { msgId: 'f@test', bytes: 1000 },
    ],
  };
  const down = {
    async stat() {
      const e = new Error('no usenet provider reachable');
      e.code = 'NO_PROVIDER';
      throw e;
    },
  };
  const missing = { async stat() { return false; } };
  const downHealth = await new NzbFileStream(down, fileEntry).triage(6);
  assert.notEqual(downHealth.verdict, 'blocked', 'a down provider is not a rotten NZB');
  assert.equal(downHealth.unreachable, true);
  assert.equal(downHealth.missing, 0);
  const blocked = await new NzbFileStream(missing, fileEntry).triage(6);
  assert.equal(blocked.verdict, 'blocked', 'real missing articles still block');
});

test('pipeline: two fresh Plays split leftover sockets instead of the first one taking them all', () => {
  const now = 2_000_000;
  const fat4k = {
    size: 8e9,
    _tracks: { duration: 700 },
    _playbackTouched: now,
    _activeStreamReads: 1,
  };
  const assigned = allocateStreamConnections(
    [fat4k, { ...fat4k }],
    { usableConnections: 28, reserveConnections: 4, connectionMode: 'auto' },
    { viewerChanged: false, now },
  );
  assert.deepStrictEqual([...assigned], [12, 12], 'two 4K Plays share the pipe instead of each taking 15');
});

test('pipeline: Auto uses fewer sockets when each one is fast, more when evening is slow, and freezes on a full home pipe', () => {
  const now = 2_000_000;
  const uhd = {
    size: 8e9, _tracks: { duration: 700 },
    _activeStreamReads: 1, _playbackTouched: now - 60_000,
  };
  const hd = {
    size: 2e9,
    _activeStreamReads: 1, _playbackTouched: now - 60_000,
  };
  const fast = allocateStreamConnections(
    [uhd, hd],
    {
      usableConnections: 40, reserveConnections: 4, connectionMode: 'auto',
      serverDownloadMbps: 800, liveMbpsPerConn: 28, // lines measured fast RIGHT NOW (a saved test alone is derated)
    },
    { viewerChanged: false, now },
  );
  assert.ok(fast[0] >= fast[1], '4K still gets at least as many sockets as 1080p');
  assert.ok(fast[0] <= 8, 'a 28 Mbps socket feeds 4K (with headroom) without opening a pile of them');
  assert.ok(fast.reduce((s, n) => s + n, 0) * 28 < 800 * 0.8, 'fast sockets stay under the 800 Mbps safe pipe');

  const evening = allocateStreamConnections(
    [{
      ...uhd, aheadCacheBytes: 0,
      _allocKind: 'starve', _allocKindSince: now - 15_000,
    }],
    {
      usableConnections: 40, reserveConnections: 4, connectionMode: 'auto',
      serverDownloadMbps: 800, liveMbpsPerConn: 8,
    },
    { viewerChanged: false, now, holdMs: 0 },
  );
  assert.ok(evening[0] > fast[0], 'evening-slow sockets add more so the 4K still fills');

  const fullPipe = allocateStreamConnections(
    [{
      ...uhd, aheadCacheBytes: 0,
      _allocKind: 'starve', _allocKindSince: now - 15_000,
    }],
    {
      usableConnections: 40, reserveConnections: 4, connectionMode: 'auto',
      serverDownloadMbps: 800, liveMbpsPerConn: 8, liveHouseMbps: 520,
    },
    { viewerChanged: false, now, holdMs: 0 },
  );
  assert.ok(fullPipe[0] < evening[0], 'a full home pipe does not add more sockets on top of congestion');
});

test('nntp: TransferMeter reports house fill and per-connection speed from real article bytes', () => {
  const meter = new TransferMeter(8000);
  const t0 = Date.now();
  meter.note(2_500_000, 2);
  meter.note(2_500_000, 2);
  const snap = meter.snapshot(t0 + 1000);
  assert.ok(snap.houseMbps > 20, 'two 2.5MB hits in a second are tens of Mbps');
  assert.ok(snap.mbpsPerConn > 10 && snap.mbpsPerConn < snap.houseMbps, 'per-connection is house fill divided by busy sockets');
  assert.strictEqual(snap.samples, 2);
});

test('pipeline: prepared-only mounts keep a bounded speculative window without consuming a viewer share', () => {
  const now = Date.now();
  const mounts = new Map();
  const performance = {
    usableConnections: 20,
    reserveConnections: 4,
    maxConnPerStream1080: 12,
    maxConnPerStream4k: 20,
  };
  const pipeline = new Pipeline({
    pool: () => null,
    verdicts: { get: () => null, set: () => {} },
    mounts,
    performance: () => performance,
  });
  const playing = {
    id: 'playing', size: 2e9, streamable: true, _touched: now, _playbackTouched: now,
    trimCache() {},
  };
  const prepared = {
    id: 'prepared', size: 7e9, streamable: true, _touched: now, _preparedOnly: true,
    trimCache() {},
  };
  mounts.set(playing.id, playing);
  mounts.set(prepared.id, prepared);

  prepared._warmedResumeFrac = 0.5;
  prepared._warmedResumeRange = { start: 100, end: 200, at: now };
  pipeline._applyPreparedWindow(prepared, {
    readAhead: 20, maxReadAhead: 20, cacheMax: 1024, cacheMaxBytes: 1024 * 1024 * 1024,
  });
  assert.strictEqual(mountHasActivePlayback(prepared, now), false, 'prepare/lifecycle touches are not real playback');
  assert.strictEqual(prepared.readAhead, 8, 'with no live provider snapshot the details peek may use the wide default');
  assert.strictEqual(prepared.cacheMaxBytes, 384 * 1024 * 1024, 'a 4K details peek stays deep until provider load is high');
  assert.strictEqual(prepared._warmedResumeRange, null, 'prepared cache trimming invalidates stale resume-byte coverage');
  prepared._warmedResumeFrac = 0.5;
  prepared._warmedResumeRange = { start: 100, end: 200, at: now };
  pipeline._applyPreparedWindow(prepared, prepared._activePlayWin || {
    readAhead: 20, maxReadAhead: 20, cacheMax: 1024, cacheMaxBytes: 1024 * 1024 * 1024,
  });
  assert.deepStrictEqual(prepared._warmedResumeRange, { start: 100, end: 200, at: now },
    'identical prepared-window reapplication preserves fresh resume coverage');

  assert.strictEqual(pipeline.rebalancePlaybackWindows(now), 1, 'only the mount with a real player read consumes a viewer share');
  // Owner-approved 2026-10-11: the Auto minimum is 6 lines (2 stay free for the picture, 4 fetch ahead).
  assert.strictEqual(playing.readAhead, 6, 'focused/prepared cards do not shrink the live Auto window');
  assert.strictEqual(playing.cacheMaxBytes, 96 * 1024 * 1024, 'focused/prepared cards do not shrink the live stream cache window');
  assert.strictEqual(prepared.cacheMaxBytes, 384 * 1024 * 1024, 'rebalance leaves the wide details peek intact while the house has room');

  prepared._preparedOnly = false;
  prepared._playbackTouched = now;
  assert.strictEqual(pipeline.rebalancePlaybackWindows(now), 2, 'promotion by a real player read joins fair-share accounting');
  assert.strictEqual(playing.readAhead, 6); // Auto minimum is 6 (owner-approved 2026-10-11)
  assert.ok(prepared.readAhead >= 4 && prepared.readAhead > playing.readAhead, 'a promoted 4K prepare takes a larger need-based share than the live 1080p');
});

test('pipeline: a saved speed test alone is derated, live speed is clamped to it, and neither is ever optimistic', () => {
  const { sizingMbpsPerConn } = require('../server/pipeline');
  assert.strictEqual(sizingMbpsPerConn({ measuredMbpsPerConn: 22.6 }), 22.6 * 0.5,
    'a quiet one-account test overstates lines under household load');
  assert.strictEqual(sizingMbpsPerConn({ measuredMbpsPerConn: 22.6, liveMbpsPerConn: 6 }), 22.6 * 0.5,
    'a noisy low live reading never drops below half the saved test (bursty fetching into full buffers reads low)');
  assert.strictEqual(sizingMbpsPerConn({ measuredMbpsPerConn: 22.6, liveMbpsPerConn: 15 }), 15, 'a live reading inside that band wins');
  assert.strictEqual(sizingMbpsPerConn({ liveMbpsPerConn: 6 }), 6, 'with no saved test, live is all there is');
  assert.strictEqual(sizingMbpsPerConn({ measuredMbpsPerConn: 10, liveMbpsPerConn: 30 }), 10,
    'live can never claim more than the saved test');
  assert.strictEqual(sizingMbpsPerConn({}), 8, 'unmeasured falls back to the default');
});

test('pipeline: Auto gives a fresh 4K enough lines to start (Unraid 4K timed out at 0:05 on 4 lines)', () => {
  const now = 5_000_000;
  const perf = {
    connectionMode: 'auto', usableConnections: 142, reserveConnections: 36, serverDownloadMbps: 900,
    measuredMbpsPerConn: 22.6, maxConnPerStream1080: 10, maxConnPerStream4k: 12,
  };
  const uhd = { size: 9e9, _releaseName: 'Show.S03E02.2160p.WEB-DL.H.265', _tracks: { duration: 2520 },
    _activeStreamReads: 1, _playbackTouched: now - 30_000, aheadCacheBytes: 0 };
  const [lines] = allocateStreamConnections([uhd], perf, { now });
  assert.ok(lines >= 9, `a 4K with an empty buffer got ${lines} lines; it needs its stream share, not the 4-line floor`);
  assert.ok(lines <= 12, 'but never above the owner Max 4K setting');
});

test('pipeline: Auto jumps a nearly empty buffer to its ceiling without waiting out the hold time', () => {
  const now = 5_000_000;
  const perf = { connectionMode: 'auto', usableConnections: 142, reserveConnections: 36, serverDownloadMbps: 900,
    measuredMbpsPerConn: 22.6, maxConnPerStream4k: 12 };
  const mk = (aheadSec) => {
    const m = { size: 9e9, _releaseName: 'Show.2160p.WEB-DL', _tracks: { duration: 2520 },
      _activeStreamReads: 1, _playbackTouched: now - 30_000 };
    m.aheadCacheBytes = Math.floor(aheadSec * streamNeedMbps(m) * 1e6 / 8);
    return m;
  };
  const [empty] = allocateStreamConnections([mk(2)], perf, { now });
  const [comfy] = allocateStreamConnections([mk(45)], perf, { now });
  assert.strictEqual(empty, 12, 'a buffer under 8s is an emergency: full ceiling at once');
  assert.ok(comfy < empty, 'a comfortable buffer does not hog lines');
});

test('pipeline: six viewers share the pool without exceeding it, and a starving 4K is served first', () => {
  const now = 5_000_000;
  const perf = { connectionMode: 'auto', usableConnections: 142, reserveConnections: 36, serverDownloadMbps: 900,
    measuredMbpsPerConn: 22.6, maxConnPerStream1080: 10, maxConnPerStream4k: 12 };
  const mk = (name, gb, aheadSec) => {
    const m = { size: gb * 1e9, _releaseName: name, _tracks: { duration: 2520 },
      _activeStreamReads: 1, _playbackTouched: now - 30_000 };
    m.aheadCacheBytes = Math.floor(aheadSec * streamNeedMbps(m) * 1e6 / 8);
    return m;
  };
  const mounts = [
    mk('A.2160p.WEB-DL', 9, 1), mk('B.2160p.WEB-DL', 9, 120), mk('C.2160p.WEB-DL', 9, 120),
    mk('D.1080p.WEB-DL', 3, 120), mk('E.1080p.WEB-DL', 3, 120), mk('F.1080p.WEB-DL', 3, 120),
  ];
  const out = allocateStreamConnections(mounts, perf, { now });
  const total = out.reduce((n, v) => n + v, 0);
  assert.ok(total <= 142 - 36, `six viewers took ${total} lines of a 106-line pool`);
  assert.ok(out.every((n) => n >= 4), 'nobody drops under the 4-line floor');
  assert.ok(out[0] > out[1] && out[0] >= out[3], 'the starving 4K gets more than the comfortable ones');
  assert.ok(out[3] <= out[1], 'a comfortable 1080p never outgrows a comfortable 4K');
});

test('pipeline: a local library Play does not steal usenet sockets', () => {
  const now = Date.now();
  const mounts = new Map();
  const pipeline = new Pipeline({
    pool: () => null,
    verdicts: { get: () => null, set: () => {} },
    mounts,
    performance: () => ({
      usableConnections: 20,
      reserveConnections: 4,
      maxConnPerStream1080: 12,
      maxConnPerStream4k: 20,
    }),
  });
  const usenet = {
    id: 'usenet', size: 2e9, streamable: true, _touched: now, _playbackTouched: now,
    _activeStreamReads: 1, trimCache() {},
  };
  const local = {
    id: 'local', size: 20e9, streamable: true, _local: { file: 'D:\\Movies\\foo.mkv' },
    _touched: now, _playbackTouched: now, _activeStreamReads: 1, trimCache() {},
  };
  mounts.set(usenet.id, usenet);
  assert.strictEqual(pipeline.rebalancePlaybackWindows(now), 1);
  // A just-started stream grows on its second pass; settle it first so the comparison below is
  // about the local file, not about startup growth.
  assert.strictEqual(pipeline.rebalancePlaybackWindows(now), 1);
  const ahead = usenet.readAhead;
  const cache = usenet.cacheMaxBytes;
  mounts.set(local.id, local);
  assert.strictEqual(mountHasActivePlayback(local, now), true, 'the local file is still a live player');
  assert.strictEqual(mountNeedsUsenetShare(local, now), false, 'disk add-ins do not take NNTP sockets');
  assert.strictEqual(pipeline.rebalancePlaybackWindows(now), 1, 'local Play is not a second usenet viewer');
  assert.strictEqual(usenet.readAhead, ahead, 'FROM keeps its sockets when someone plays a ripped movie');
  assert.strictEqual(usenet.cacheMaxBytes, cache, 'FROM keeps its cache when someone plays a ripped movie');
});

test('pipeline: an idle details prepare uses leftover sockets so Play is further along', () => {
  const now = Date.now();
  const mounts = new Map();
  const pipeline = new Pipeline({
    pool: () => null,
    verdicts: { get: () => null, set: () => {} },
    mounts,
    performance: () => ({ usableConnections: 24, reserveConnections: 4, connectionMode: 'auto' }),
  });
  const prepared = {
    id: 'idle-prep', size: 7e9, streamable: true, _touched: now, _preparedOnly: true,
    trimCache() {},
  };
  mounts.set(prepared.id, prepared);
  pipeline._applyPreparedWindow(prepared, {
    readAhead: 20, maxReadAhead: 20, cacheMax: 1024, cacheMaxBytes: 1024 * 1024 * 1024,
  });
  assert.strictEqual(prepared.readAhead, 8, 'an idle details peek may use 8 sockets');
  assert.strictEqual(prepared.cacheMaxBytes, 384 * 1024 * 1024, 'an idle 4K peek may keep a deeper open');
});

test('pipeline: details prepare drops to 4 sockets only when the house is near its provider cap', () => {
  const now = Date.now();
  const tightPool = {
    providers: [{ size: 200, busy: { size: 160 }, connecting: 0, queue: [] }],
  };
  const roomyPool = {
    providers: [{ size: 200, busy: { size: 40 }, connecting: 0, queue: [] }],
  };
  const mk = (pool) => {
    const mounts = new Map();
    const pipeline = new Pipeline({
      pool: () => pool,
      verdicts: { get: () => null, set: () => {} },
      mounts,
    });
    const playing = {
      id: 'playing', size: 2e9, streamable: true, _touched: now, _playbackTouched: now, trimCache() {},
    };
    const prepared = {
      id: 'prep', size: 7e9, streamable: true, _touched: now, _preparedOnly: true, trimCache() {},
    };
    mounts.set(playing.id, playing);
    mounts.set(prepared.id, prepared);
    pipeline._applyPreparedWindow(prepared, {
      readAhead: 20, maxReadAhead: 20, cacheMax: 1024, cacheMaxBytes: 1024 * 1024 * 1024,
    });
    return prepared;
  };
  const tight = mk(tightPool);
  assert.strictEqual(tight.readAhead, 4, 'a house at 80% of its own provider cap must shrink the details peek');
  assert.strictEqual(tight.cacheMaxBytes, 192 * 1024 * 1024);
  const roomy = mk(roomyPool);
  assert.strictEqual(roomy.readAhead, 8, 'a large house with spare capacity keeps a deeper details peek even if someone is watching');
  assert.strictEqual(roomy.cacheMaxBytes, 384 * 1024 * 1024);
  const small = mk({ providers: [{ size: 50, busy: { size: 5 }, connecting: 0, queue: [] }] });
  assert.strictEqual(small.readAhead, 4, 'a 50-connection house must not spend 8 sockets on a details peek');
  assert.strictEqual(preparedPeekSockets([{ size: 50, busy: { size: 8 } }]), 4);
  assert.strictEqual(preparedPeekSockets([{ size: 200, busy: { size: 20 } }]), 8);
  assert.strictEqual(preparedPeekSockets([{ size: 50 }, { size: 50 }, { size: 100, busy: { size: 10 } }]), 8,
    'combined provider caps, not one account, size the peek');
});

test('pipeline: one 4K cache cannot balloon the Node heap, and details warmup stays off the fast lane while someone is watching', () => {
  assert.ok(playbackCacheCapMb(true, 8000) <= 640, 'an 8 GB box must not keep a 3 GB 4K bag');
  assert.ok(playbackCacheCapMb(true, 32000) <= 1536, 'even a large box keeps one mount under 1.5 GB');
  const now = Date.now();
  const mounts = new Map();
  const pipeline = new Pipeline({
    pool: () => ({ providers: [{ size: 200, busy: { size: 20 }, connecting: 0, queue: [] }] }),
    verdicts: { get: () => null, set: () => {} },
    mounts,
  });
  mounts.set('live', {
    id: 'live', streamable: true, _playbackTouched: now, _activeStreamReads: 1,
  });
  assert.strictEqual(pipeline._prepareWarmIsHot(), false,
    'a details peek must not use seek/startup while another title is playing');
});

test('pipeline: 4K play does not join a 1080 leftover parked under the 4K key', () => {
  const mounts = new Map();
  const pipeline = new Pipeline({
    pool: () => null,
    verdicts: { get: () => null, set: () => {} },
    mounts,
  });
  const hd = { id: 'mutiny-1080', size: 3e9, streamable: true, tags: [] };
  mounts.set(hd.id, hd);
  const params = { q: 'Mutiny', imdbid: 'tt1' };
  const policy4 = { exactResolutionRank: 4, preferResolutionRank: 4, maxResolutionRank: 4 };
  const cand = { name: 'Mutiny.2026.Retail.DKsubs.1080p.WEB-DL.H.264.DDP5.1-ADDICTION', pickKey: 'h' };
  pipeline._rememberTitlePrepared(params, policy4, hd, cand);
  assert.equal(pipeline._findTitlePreparedReady(params, policy4), null,
    'Resume/Start Over on 4K must skip the 1080 leftover and race 4K sources');
  const remember = pipeline._rememberPolicyForCandidate(policy4, cand);
  assert.equal(remember.exactResolutionRank, undefined);
  assert.equal(remember.preferResolutionRank, 3);
  pipeline._rememberTitlePrepared(params, remember, hd, cand);
  assert.equal(pipeline._findTitlePreparedReady(params, policy4), null,
    'a correctly parked 1080 must stay off the 4K join key');
  const hdReady = pipeline._findTitlePreparedReady(params, { preferResolutionRank: 3, maxResolutionRank: 3 });
  assert.ok(hdReady && hdReady.vf === hd, '1080 Play can still join that parked file');
});

test('pipeline: a paused movie past its grace stops its warm jobs', () => {
  const mounts = new Map();
  const pipeline = new Pipeline({
    pool: () => null,
    verdicts: { get: () => null, set: () => {} },
    mounts,
  });
  const now = Date.now();
  const controller = new AbortController();
  const vf = {
    id: 'paused', size: 3e9, streamable: true, tags: [],
    _playbackTouched: now - 10 * 60 * 1000, _activeStreamReads: 0,
    _playbackWarmupJobs: new Map([['resume', { controller, timer: null }]]),
  };
  mounts.set(vf.id, vf);
  pipeline.rebalancePlaybackWindows(now);
  assert.strictEqual(vf._preparedOnly, true);
  assert.strictEqual(controller.signal.aborted, true, 'the resume warm stops pulling articles');
  assert.strictEqual(vf._playbackWarmupJobs.size, 0);
});

test('pipeline: Details warmup that lands while Play is searching is joined, not raced again', async () => {
  const mounts = new Map();
  const pipeline = new Pipeline({
    pool: () => null,
    verdicts: { get: () => null, set: () => {} },
    mounts,
  });
  const warm = { id: 'warm-1', size: 3e9, streamable: true, tags: [] };
  const cand = { name: 'Heat.1995.1080p.BluRay.x264-GRP', pickKey: 'heat', nzbUrl: 'http://x/heat.nzb' };
  const params = { q: 'Heat', imdbid: 'tt0113277' };
  const policy = { maxResolutionRank: 3, preferResolutionRank: 3 };
  pipeline._fitsPipe = () => true;
  let searches = 0;
  pipeline.search = async () => {
    searches++;
    if (searches === 1) {
      mounts.set(warm.id, warm);
      pipeline._rememberTitlePrepared(params, policy, warm, cand);
    }
    return { candidates: [cand], errors: [] };
  };
  pipeline._advance = async () => { throw new Error('Play opened a second mount next to the warm one'); };
  pipeline._commitMount = (session, candidate, vf) => ({ session, vf, candidate, attempts: [] });
  pipeline._attachStandby = () => {};
  const r = await pipeline.play(params, policy);
  assert.strictEqual(r.vf, warm, 'Play uses the copy Details already opened');
  assert.strictEqual(pipeline.metrics.titlePrepareJoins, 1);
});

test('pipeline: 4K stop then 1080 play drops the other-quality prepared mount', () => {
  const mounts = new Map();
  const pipeline = new Pipeline({
    pool: () => null,
    verdicts: { get: () => null, set: () => {} },
    mounts,
  });
  const uhd = { id: 'uhd-prep', size: 2e10, streamable: true, tags: [] };
  const hd = { id: 'hd-prep', size: 3e9, streamable: true, tags: [] };
  mounts.set(uhd.id, uhd);
  mounts.set(hd.id, hd);
  const params = { q: 'From', imdbid: 'tt1' };
  pipeline._rememberTitlePrepared(params, { exactResolutionRank: 4 }, uhd, { name: 'From.2160p', pickKey: 'u' });
  pipeline._rememberTitlePrepared(params, { exactResolutionRank: 3 }, hd, { name: 'From.1080p', pickKey: 'h' });
  const dropped = pipeline.forgetMismatchedPrepared(params, { exactResolutionRank: 3 });
  assert.ok(dropped >= 1, 'the leftover 4K warm mount must go');
  assert.ok(!mounts.has('uhd-prep'));
  assert.ok(mounts.has('hd-prep'));
});

test('pipeline: first login stays at the admin share, not the 140-connection plan', () => {
  assert.equal(oneViewerOpenCap({
    connectionMode: 'custom', maxConnPerStream1080: 12, usableConnections: 140,
  }), 12);
  let cap = null;
  const mounts = new Map();
  const pipeline = new Pipeline({
    pool: () => ({ setPlaybackOpenCap: (n) => { cap = n; } }),
    performance: () => ({
      connectionMode: 'custom',
      maxConnPerStream1080: 12,
      maxConnPerStream4k: 20,
      usableConnections: 140,
      reserveConnections: 20,
    }),
    verdicts: { get: () => null, set: () => {} },
    mounts,
  });
  pipeline.rebalancePlaybackWindows();
  assert.equal(cap, 1, 'a details page or Continue Watching card must open one login, not the playback handful');
  const now = Date.now();
  mounts.set('m', {
    id: 'm', streamable: true, size: 2e9, name: 'Movie.2024.1080p.mkv',
    _playbackTouched: now, _activeStreamReads: 1,
  });
  pipeline.rebalancePlaybackWindows(now);
  assert.ok(cap > 0 && cap <= 12, `one movie asked for ${cap} connections on a 140-line plan`);
});

test('pipeline: a playing show reserves its own lines', () => {
  let shares = null;
  let cap = null;
  const vf = {
    id: 'show-a', streamable: true, size: 2e9, name: 'Runner.2026.1080p.mkv',
    _activeStreamReads: 1,
  };
  const pipeline = new Pipeline({
    pool: () => ({
      setPlaybackOpenCap: (n) => { cap = n; },
      setViewerShares: (rows) => { shares = rows; },
    }),
    performance: () => ({
      connectionMode: 'auto',
      usableConnections: 80,
      reserveConnections: 8,
    }),
    verdicts: { get: () => null, set: () => {} },
    mounts: new Map([[vf.id, vf]]),
  });
  pipeline.rebalancePlaybackWindows();
  assert.ok(shares && shares.length === 1, 'the playing show is the only share');
  assert.equal(shares[0].id, 'show-a');
  assert.ok(shares[0].lines >= 4, `reserved share starts at 4 (${shares[0].lines})`);
  assert.ok(cap >= shares[0].lines, 'the house cap covers that share');
});

test('pipeline: provider 502 pressure shrinks the 4K connection window', () => {
  const pipeline = new Pipeline({
    pool: () => ({ providers: [{ capHitAt: Date.now() }] }),
    verdicts: { get: () => null, set: () => {} },
    mounts: new Map(),
  });
  const win = pipeline._playbackWindowFor(
    { size: 2e10 },
    1,
    { usableConnections: 40, reserveConnections: 4, maxConnPerStream4k: 20, maxConnPerStream1080: 12 },
  );
  assert.ok(win.readAhead <= 10, 'when every live provider is at 502, the next Play must use fewer sockets');
});

test('pipeline: one provider 502 does not squeeze the house when others have room', () => {
  const pipeline = new Pipeline({
    pool: () => ({
      providers: [
        { capHitAt: Date.now(), down: () => false },
        { capHitAt: 0, down: () => false },
        { capHitAt: 0, down: () => false },
        { capHitAt: 0, down: () => false },
      ],
    }),
    verdicts: { get: () => null, set: () => {} },
    mounts: new Map(),
  });
  const win = pipeline._playbackWindowFor(
    { size: 2e10 },
    1,
    { usableConnections: 160, reserveConnections: 20, maxConnPerStream4k: 20, maxConnPerStream1080: 12 },
  );
  assert.strictEqual(win.readAhead, autoStreamCap({ size: 2e10 }, { usableConnections: 160 }),
    'spare providers keep the Auto 4K bandwidth window; one full account is not a household 502');
});

test('pipeline: many prepared 4K mounts share one RAM-derived speculative cache pool', () => {
  const now = Date.now();
  const mounts = new Map();
  const pipeline = new Pipeline({
    pool: () => null,
    verdicts: { get: () => null, set: () => {} },
    mounts,
    totalMemMb: 512,
  });
  const activeWin = { readAhead: 20, maxReadAhead: 20, cacheMax: 1024, cacheMaxBytes: 1024 * 1024 * 1024 };
  const addPrepared = (id) => {
    const vf = {
      id, size: 8e9, streamable: true, _touched: now, _preparedOnly: true,
      _activePlayWin: activeWin, trimCache() {},
    };
    mounts.set(id, vf);
    return vf;
  };
  const first = addPrepared('prepared-0');
  pipeline.rebalancePreparedWindows(now);
  assert.strictEqual(first.cacheMaxBytes, 96 * 1024 * 1024,
    'a low-memory host still gives the first prepare the bounded 1080-class speculative floor');
  for (let i = 1; i < 16; i++) addPrepared(`prepared-${i}`);
  assert.strictEqual(pipeline.rebalancePreparedWindows(now), 16);
  const prepared = [...mounts.values()];
  const retainedCaps = prepared.reduce((sum, vf) => sum + vf.cacheMaxBytes, 0);
  assert.ok(retainedCaps <= pipeline._preparedCacheTotalBytes(),
    `prepared caps ${retainedCaps} must fit aggregate pool ${pipeline._preparedCacheTotalBytes()}`);
  assert.ok(prepared.every((vf) => vf.readAhead === 8 && vf.cacheMaxBytes < 96 * 1024 * 1024),
    'as focus prepares accumulate, each mount shrinks its cache instead of multiplying the per-title cap');
});

test('pipeline: grace expiry demotes stopped 4K mounts and restores a long-lived viewer share', async () => {
  const now = Date.now();
  const mounts = new Map();
  const pipeline = new Pipeline({
    pool: () => null,
    verdicts: { get: () => null, set: () => {} },
    mounts,
    totalMemMb: 1024,
    performance: () => ({
      usableConnections: 20,
      reserveConnections: 4,
      maxConnPerStream4k: 20,
    }),
  });
  const survivor = {
    id: 'survivor', size: 8e9, streamable: true, _touched: now,
    _playbackTouched: now, _activeStreamReads: 1, trimCache() {},
  };
  mounts.set(survivor.id, survivor);
  const stopped = [];
  for (let i = 0; i < 6; i++) {
    const vf = {
      id: `stopped-${i}`, size: 8e9, streamable: true, _touched: now,
      _playbackTouched: now - ACTIVE_PLAYBACK_GRACE_MS + 60, trimCache() {},
    };
    stopped.push(vf);
    mounts.set(vf.id, vf);
  }
  try {
    assert.strictEqual(pipeline.rebalancePlaybackWindows(now), 7);
    const crowdedReadAhead = survivor.readAhead;
    pipeline.schedulePlaybackExpiryRebalance(now);
    await new Promise((resolve) => setTimeout(resolve, 110));
    assert.ok(stopped.every((vf) => vf._preparedOnly), 'expired stopped streams are demoted while still mounted for reuse');
    assert.ok(survivor.readAhead > crowdedReadAhead, 'the remaining long-lived stream automatically regains its larger fair share');
    const stoppedCaps = stopped.reduce((sum, vf) => sum + vf.cacheMaxBytes, 0);
    assert.ok(stoppedCaps <= pipeline._preparedCacheTotalBytes(),
      'sequentially stopped 4K mounts no longer retain active 1GB-class buffers until the 45-minute TTL');
  } finally {
    pipeline.disposePlaybackRuntime();
    assert.strictEqual(pipeline.schedulePlaybackExpiryRebalance(Date.now()), null,
      'shutdown/disposal prevents a late stream-finally callback from recreating the expiry timer');
    assert.strictEqual(pipeline._playbackExpiryTimer, null);
  }
});

test('pipeline: 4K buffer seconds raise decoded segment retention for small article posts', async () => {
  const now = Date.now();
  const mounts = new Map();
  const pipeline = new Pipeline({
    pool: () => null,
    verdicts: { get: () => null, set: () => {} },
    mounts,
    performance: () => ({
      usableConnections: 119,
      reserveConnections: 24,
      maxConnPerStream4k: 18,
      connectionMode: 'custom',
      buffer4kSec: 120,
    }),
  });
  const vf = {
    id: 'uhd',
    size: 7 * 1024 * 1024 * 1024,
    partSize: 700 * 1024,
    segments: Array.from({ length: 10486 }, (_, i) => ({ msgId: `seg${i}` })),
    streamable: true,
    _touched: now,
    _playbackTouched: now,
    _tracks: { duration: 700 }, // 7 GB / 700 s ≈ 86 Mbps — a high-bitrate 4K (DV/HDR) stream
    trimCache() {},
  };
  mounts.set(vf.id, vf);

  assert.strictEqual(pipeline.rebalancePlaybackWindows(now), 1);
  assert.strictEqual(vf.readAhead, 18, '4K stream still respects the configured connection window');
  // The byte budget is now sized from the file's REAL ~86 Mbps bitrate, not a fixed 24 Mbps — so it
  // is far deeper than the old 360 MB (~38s) that froze on latency spikes. (Bounded by ~20% RAM.)
  assert.ok(vf.cacheMaxBytes > 360 * 1024 * 1024,
    '120s goal on a high-bitrate 4K file maps to a much deeper decoded-byte budget than the old fixed sizing');
  assert.ok(vf.cacheMax >= Math.ceil(vf.cacheMaxBytes / vf.partSize),
    'segment cap should be high enough to retain the decoded-byte budget for small articles');
});

test('pipeline: playback warmup is bounded and stays below active playback priority', async () => {
  const pipeline = new Pipeline({
    pool: () => null,
    verdicts: { get: () => null, set: () => {} },
    mounts: new Map(),
  });
  const calls = [];
  const signals = [];
  const vf = {
    streamable: true,
    size: 7 * 1024 * 1024 * 1024,
    async *read(start, end, opts = {}) {
      signals.push(opts.signal);
      calls.push({ start, end, priority: opts.priority });
      yield Buffer.alloc(1);
    },
  };

  pipeline._startPlaybackWarmup(vf, { cacheMaxBytes: 360 * 1024 * 1024 });
  pipeline._startPlaybackWarmup(vf, { cacheMaxBytes: 360 * 1024 * 1024 });
  await new Promise((resolve) => setTimeout(resolve, 220));

  // Once per mounted source (the 2nd call is deduped), and ONE warmup now warms the head AND the
  // tail (container index) — so two reads, not four. Both stay on the low-priority read-ahead lane.
  assert.strictEqual(calls.length, 2, 'warmup starts once per mounted source (head + tail), even if called twice');
  assert.deepStrictEqual(calls[0], {
    start: 0,
    end: 96 * 1024 * 1024,
    priority: 'readAhead',
  }, '4K warmup should fill a bounded HEAD chunk on the low-priority lane');
  assert.deepStrictEqual(calls[1], {
    start: vf.size - 48 * 1024 * 1024,
    end: vf.size,
    priority: 'readAhead',
  }, '4K warmup should also warm the TAIL (mkv Cues / mp4 moov) on the low-priority lane');
  assert.ok(signals.every((signal) => signal && typeof signal.addEventListener === 'function'),
    'every speculative warm read is independently cancellable');
  assert.ok(signals.every((signal) => signal.aborted),
    'normal warm completion closes its signal so trailing fire-and-forget VFS prefetch cannot linger');
});

test('pipeline: Play/resume warmup uses the startup lane so first picture beats background fill', async () => {
  const pipeline = new Pipeline({
    pool: () => null,
    verdicts: { get: () => null, set: () => {} },
    mounts: new Map(),
  });
  const calls = [];
  const vf = {
    streamable: true,
    size: 7 * 1024 * 1024 * 1024,
    async *read(start, end, opts = {}) {
      calls.push(opts.priority);
      yield Buffer.alloc(1);
    },
  };
  pipeline._startPlaybackWarmup(vf, { cacheMaxBytes: 360 * 1024 * 1024 }, 0.4, { hot: true });
  await new Promise((resolve) => setTimeout(resolve, 220));
  assert.ok(calls.includes('seek'), 'the first-picture resume slice uses seek');
  assert.ok(calls.includes('readAhead'), 'the rest of a 4K warm stays off the seek lane');
  assert.ok(calls.filter((p) => p === 'seek').length <= 2, 'seek is only the short first-picture slice');
});

test('pipeline: resume warmup supersession and mount cleanup abort only tracked speculative jobs', async () => {
  const pipeline = new Pipeline({
    pool: () => null,
    verdicts: { get: () => null, set: () => {} },
    mounts: new Map(),
  });
  const size = 8e9;
  const calls = [];
  const superseded = {
    streamable: true,
    size,
    async *read(start, end, opts = {}) {
      calls.push({ start, end, signal: opts.signal });
      yield Buffer.alloc(1);
    },
  };

  pipeline._startPlaybackWarmup(superseded, { cacheMaxBytes: 1024 * 1024 * 1024 }, 0.25);
  const oldResume = superseded._playbackWarmupJobs.get('resume');
  const originalHead = superseded._playbackWarmupJobs.get('head');
  const originalTail = superseded._playbackWarmupJobs.get('tail');
  pipeline._startPlaybackWarmup(superseded, { cacheMaxBytes: 1024 * 1024 * 1024 }, 0.75);
  assert.strictEqual(oldResume.controller.signal.aborted, true, 'a newer Continue-Watching position aborts the obsolete resume warm');
  assert.strictEqual(superseded._playbackWarmupJobs.get('head'), originalHead, 'resume supersession leaves the one-time head warm intact');
  assert.strictEqual(superseded._playbackWarmupJobs.get('tail'), originalTail, 'resume supersession leaves the one-time tail warm intact');
  await new Promise((resolve) => setTimeout(resolve, 220));
  assert.ok(calls.some(({ start, end }) => start <= size * 0.75 && end >= size * 0.75), 'the newest resume window runs');
  assert.ok(!calls.some(({ start, end }) => start <= size * 0.25 && end >= size * 0.25), 'the superseded resume window never consumes provider work');
  pipeline._startPlaybackWarmup(superseded, { cacheMaxBytes: 1024 * 1024 * 1024 }, 0);
  assert.strictEqual(superseded._warmedResumeFrac, null, 'Start Over clears the completed resume marker too');
  pipeline._startPlaybackWarmup(superseded, { cacheMaxBytes: 1024 * 1024 * 1024 }, 0.75);
  assert.ok(superseded._playbackWarmupJobs.has('resume'), 'the same position can be warmed again after Start Over reset it');
  pipeline.cancelPlaybackWarmups(superseded);

  const huge = {
    streamable: true,
    size: 80 * 1024 * 1024 * 1024,
    async *read() { yield Buffer.alloc(1); },
  };
  pipeline._startPlaybackWarmup(huge, { cacheMaxBytes: 1024 * 1024 * 1024 }, 0.50);
  const hugeOldResume = huge._playbackWarmupJobs.get('resume');
  pipeline._startPlaybackWarmup(huge, { cacheMaxBytes: 1024 * 1024 * 1024 }, 0.51);
  assert.strictEqual(hugeOldResume.controller.signal.aborted, true,
    'a 1% change on an 80GB file rewarms when its byte target is far outside the prior 96MB interval');
  assert.notStrictEqual(huge._playbackWarmupJobs.get('resume'), hugeOldResume,
    'resume dedupe is based on byte coverage, not a fixed fraction delta');
  const hugeCurrentResume = huge._playbackWarmupJobs.get('resume');
  pipeline._startPlaybackWarmup(huge, { cacheMaxBytes: 1024 * 1024 * 1024 }, 0.51);
  assert.strictEqual(huge._playbackWarmupJobs.get('resume'), hugeCurrentResume,
    'an immediate target safely inside the fresh byte interval dedupes');
  huge._warmedResumeRange.at -= 120001;
  pipeline._startPlaybackWarmup(huge, { cacheMaxBytes: 1024 * 1024 * 1024 }, 0.51);
  assert.notStrictEqual(huge._playbackWarmupJobs.get('resume'), hugeCurrentResume,
    'expired coverage rewarms because FIFO playback may have evicted those bytes');
  pipeline.cancelPlaybackWarmups(huge);

  let started = 0;
  let aborted = 0;
  let bothStarted;
  const startedPromise = new Promise((resolve) => { bothStarted = resolve; });
  const evicted = {
    streamable: true,
    size,
    async *read(_start, _end, opts = {}) {
      started++;
      if (started === 2) bothStarted();
      await new Promise((resolve) => opts.signal.addEventListener('abort', () => {
        aborted++;
        resolve();
      }, { once: true }));
    },
  };
  pipeline._startPlaybackWarmup(evicted, { cacheMaxBytes: 1024 * 1024 * 1024 });
  await startedPromise;
  assert.strictEqual(pipeline.cancelPlaybackWarmups(evicted), 2, 'eviction cancels the tracked head and tail jobs');
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(aborted, 2, 'both running speculative reads observe their own abort signals');
  assert.strictEqual(evicted._playbackWarmupJobs.size, 0, 'cancelled jobs are removed from mount state');
});

test('pipeline: a manual Sources pick leads, then walks remaining playable files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  const store = new Store(dir);
  const pipeline = new Pipeline({ pool: () => null, verdicts: new VerdictCache(store), mounts: new Map(), indexers: () => [] });
  const cands = [
    { pickKey: 'e', sizeBytes: 40e9, score: -6000 }, // bigger than the pick — not auto-playable
    { pickKey: 'p', sizeBytes: 38e9, score: -6000 }, // over-cap manual pick (auto-scorer would reject it)
    { pickKey: 'b', sizeBytes: 30e9, score: -6000 },
    { pickKey: 'c', sizeBytes: 15e9, score: 200 },    // best auto-ranked (within cap)
    { pickKey: 'd', sizeBytes: 12e9, score: 100 },
  ];
  const order = pipeline._playableCandidates(cands, { pickKey: 'p' }).map((c) => c.pickKey);
  assert.deepStrictEqual(order, ['p', 'c', 'd', 'e', 'b'],
    'manual pick leads; if it dies the walk continues to other streamable files, not only Auto-ranked');
  const largest = pipeline._playableCandidates(cands, { pickKey: 'p', sourceSort: 'largest' }).map((c) => c.pickKey);
  assert.deepStrictEqual(largest, ['p', 'e', 'b', 'c', 'd'],
    'Largest sort keeps the tap first, then the next biggest streamable file');
  const missing = pipeline._playableCandidates(cands, { pickKey: 'nope', sourceSort: 'largest' }).map((c) => c.pickKey);
  assert.deepStrictEqual(missing, ['e', 'p', 'b', 'c', 'd'],
    'a vanished pickKey on Largest still walks the big 4K rows instead of jumping to a small Auto file');
  const auto = pipeline._playableCandidates(cands, {}).map((c) => c.pickKey);
  assert.deepStrictEqual(auto, ['c', 'd'], 'with no manual pick, only within-cap auto-ranked releases are playable');
  store.close();
});

test('pipeline: a Largest 4K tap walks other over-cap 4K files before a 16GB 1080p', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  const store = new Store(dir);
  const pipeline = new Pipeline({ pool: () => null, verdicts: new VerdictCache(store), mounts: new Map(), indexers: () => [] });
  const cands = [
    { pickKey: '4k-38', name: 'Mayday.2026.2160p.WEB-DL-AOC', sizeBytes: 38.5e9, score: -100000, reasons: ['over-size-cap 38.5GB>25GB'] },
    { pickKey: '4k-35', name: 'Mayday.2026.2160p.WEB-DL-NTb', sizeBytes: 35.5e9, score: -100000, reasons: ['over-size-cap 35.5GB>25GB'] },
    { pickKey: '4k-26', name: 'Mayday.2026.2160p.WEB-DL-FLUX', sizeBytes: 26e9, score: -100000, reasons: ['over-size-cap 26.0GB>25GB'] },
    { pickKey: 'hd-16', name: 'Mayday.2026.1080p.WEB-DL-NTb', sizeBytes: 16e9, score: 200, reasons: ['not-requested-resolution 1080p'] },
  ];
  const largest = pipeline._playableCandidates(cands, { pickKey: '4k-38', sourceSort: 'largest' }).map((c) => c.pickKey);
  assert.deepStrictEqual(largest, ['4k-38', '4k-35', '4k-26'],
    'Largest 4K tap must not jump to the 16GB 1080p while other 4K files remain');
  const smallest = pipeline._playableCandidates(cands, { pickKey: '4k-26', sourceSort: 'smallest' }).map((c) => c.pickKey);
  assert.deepStrictEqual(smallest, ['4k-26', '4k-35', '4k-38'],
    'Smallest 4K tap walks the next smallest 4K files before the 16GB 1080p');
  const best = pipeline._playableCandidates(cands, { pickKey: '4k-35' }).map((c) => c.pickKey);
  assert.deepStrictEqual(best, ['4k-35', '4k-38', '4k-26'],
    'Best tap still walks the other 4K files instead of the locked-out 1080p');
  store.close();
});

test('pipeline: a pinned resume source leads only while playable, and never turns resume into a serial walk', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  const store = new Store(dir);
  const pipeline = new Pipeline({ pool: () => null, verdicts: new VerdictCache(store), mounts: new Map(), indexers: () => [] });
  const cands = [
    { pickKey: 'e', sizeBytes: 40e9, score: -6000 },
    { pickKey: 'dead', sizeBytes: 41e9, score: -100000, reasons: ['missing'], health: 'missing' },
    { pickKey: 'p', sizeBytes: 20e9, score: 150 },   // the pinned source, still healthy
    { pickKey: 'b', sizeBytes: 18e9, score: -6000 }, // next-smaller by size — must NOT be fronted for a pin
    { pickKey: 'c', sizeBytes: 15e9, score: 200 },   // top-ranked auto
    { pickKey: 'd', sizeBytes: 12e9, score: 100 },
    { pickKey: 'big', sizeBytes: 38e9, score: -100000, reasons: ['over-size-cap 38.0GB>25GB'] },
  ];
  const healthy = pipeline._playableCandidates(cands, { pickKey: 'p', pinnedResume: true }).map((c) => c.pickKey);
  assert.deepStrictEqual(healthy, ['p', 'c', 'd'],
    'healthy pin resumes the same source first, then the ranked list — no manual-pick size-window detour');
  const lastBig = pipeline._playableCandidates(cands, { pickKey: 'big', pinnedResume: true }).map((c) => c.pickKey);
  assert.deepStrictEqual(lastBig, ['big', 'p', 'c', 'd'],
    'Continue Watching resumes the last over-size-cap file the viewer actually watched');
  const custom1080 = [
    { pickKey: 'uhd', score: 400, reasons: [] },
    { pickKey: 'p1080', score: -100000, reasons: ['not-requested-resolution 1080p'] },
  ];
  const keptCustom = pipeline._playableCandidates(custom1080, { pickKey: 'p1080', pinnedResume: true }).map((c) => c.pickKey);
  assert.deepStrictEqual(keptCustom, ['p1080', 'uhd'],
    'a custom 1080 Sources pin stays first even when a 4K exact lock would auto-skip it');
  const overCap4k = [
    { pickKey: 'ok1080', score: 200, reasons: [] },
    { pickKey: 'tooBig4k', score: -100000, reasons: ['over-cap 2160p'] },
  ];
  const droppedCap = pipeline._playableCandidates(overCap4k, { pickKey: 'tooBig4k', pinnedResume: true }).map((c) => c.pickKey);
  assert.deepStrictEqual(droppedCap, ['ok1080'],
    'a 4K pin above the device/account cap is skipped so resume stays inside the cap');
  const rotted = pipeline._playableCandidates(cands, { pickKey: 'dead', pinnedResume: true }).map((c) => c.pickKey);
  assert.deepStrictEqual(rotted, ['p', 'c', 'd'],
    'a pin that is now missing/blocked is skipped outright — resume behaves like auto-pick');
  const manual = pipeline._playableCandidates(cands, { pickKey: 'e' }).map((c) => c.pickKey);
  assert.deepStrictEqual(manual, ['e', 'c', 'p', 'd', 'b', 'big'],
    'a MANUAL pick still leads even when the auto-scorer rejects it, then the ranked backups');
  const manualLargest = pipeline._playableCandidates(cands, { pickKey: 'e', sourceSort: 'largest' }).map((c) => c.pickKey);
  assert.deepStrictEqual(manualLargest, ['e', 'big', 'p', 'b', 'c', 'd'],
    'Largest sort after a dead tap continues to the next biggest streamable file');
  store.close();
  // Race-width contract: a pinned resume must keep the hedged parallel walk; only explicit human
  // picks (Sources drawer) collapse the race to a direct width-1 mount.
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'pipeline.js'), 'utf8');
  assert.match(src, /let ready = this\._findTitlePreparedReady\(params, policy\);[\s\S]+if \(ready && \(params\.pickKey \|\| params\.pick\)\) \{[\s\S]+ready\.candidate\.pickKey === params\.pickKey/,
    'Play must not join a prepared auto mount when the resume pin or Sources pick is a different file');
  assert.match(src, /const explicitPick = \(params\.pickKey \|\| params\.pick\) && !params\.pinnedResume;[\s\S]+const width = explicitPick \? 1 : \(joiningPrepare \? 2 : PLAY_RACE_WIDTH\);/,
    'play() keeps PLAY_RACE_WIDTH for pinned resumes, width 1 only for explicit picks, and a 2-wide join when Details prepare is already in flight');
});

test('pipeline: a source walk skips sibling-indexer copies of a release that already died this walk, without spending attempts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  const store = new Store(dir);
  const verdicts = new VerdictCache(store);
  const pipeline = new Pipeline({ pool: () => null, verdicts, mounts: new Map(), indexers: () => [] });
  const c = (name, indexer) => ({ name, indexer, nzbUrl: `https://${indexer}.test/nzb/${encodeURIComponent(name)}`, sizeBytes: 1e9 });
  const session = {
    cursor: 0,
    history: [],
    candidates: [
      c('Lucky.2026.S01E01.1080p.WEB.h264-ETHEL', 'geek'),
      c('Lucky.2026.S01E01.1080p.WEB.h264-ETHEL', 'planet'),   // same name, other indexer
      c('Lucky 2026 S01E01 1080p WEB h264-ETHEL', 'ninja'),    // same name, spaced
      c('Lucky.2026.S01E01.1080p.x265-ELiTE', 'geek'),
      c('Lucky.2026.S01E01.1080p.x265-ELiTE', 'planet'),
      c('Lucky.2026.S01E01.1080p.10bit.WEBRip.6CH.x265.HEVC-PSA', 'geek'),
    ],
  };
  const first = pipeline._nextWalkCandidate(session);
  assert.strictEqual(first.indexer, 'geek');
  // The first copy dies with a release-wide verdict (first article gone) …
  pipeline._recordVerdict(first, 'missing', { stage: 'first-article' });
  const next = pipeline._nextWalkCandidate(session);
  assert.strictEqual(next.name, 'Lucky.2026.S01E01.1080p.x265-ELiTE', '… so both sibling copies are skipped, not mounted');
  assert.deepStrictEqual(session.history.map((h) => h.outcome), [
    'missing: same release already failed (skipped)',
    'missing: same release already failed (skipped)',
  ]);
  // 7z is release-wide too (every copy of that name is the same 7z post).
  pipeline._recordVerdict(next, 'unstreamable', { streamClass: 'unsupported', tags: ['unsupported-container'] });
  assert.strictEqual(pipeline._nextWalkCandidate(session).name, 'Lucky.2026.S01E01.1080p.10bit.WEBRip.6CH.x265.HEVC-PSA');
  // "unmappable" describes ONE NZB's extents; another indexer's copy may be fine and must still be tried.
  const um = c('Some.Movie.2026.1080p.WEB-DL-GRP', 'geek');
  pipeline._recordVerdict(um, 'unstreamable', { streamClass: 'unmappable', tags: ['unmappable'] });
  assert.strictEqual(pipeline._walkSkipReason(c('Some.Movie.2026.1080p.WEB-DL-GRP', 'planet')), null);
  assert.strictEqual(pipeline._nextWalkCandidate(session), null, 'exhausted list ends the walk');
  store.close();
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'pipeline.js'), 'utf8');
  assert.match(src, /while \(session\.cursor < session\.candidates\.length && attempts\.length < MAX_ATTEMPTS && budgetLeft\(\)\) \{\s*const candidate = this\._nextWalkCandidate\(session\);/,
    'the one-at-a-time walk pulls through the skip filter');
  assert.match(src, /const launchOne = \(kind = 'hedge'\) => \{[\s\S]{0,200}const candidate = this\._nextWalkCandidate\(session\);/,
    'the hedged parallel walk pulls through the skip filter');
});

test('scoring: the exact year outranks a ±1 twin, and only when the query carries a year', () => {
  const twinA = { name: 'Some.Movie.2023.1080p.WEB-DL.DDP5.1.H.264-NTb', sizeBytes: 8e9 };
  const twinB = { name: 'Some.Movie.2024.1080p.WEB-DL.DDP5.1.H.264-NTb', sizeBytes: 8e9 };
  const ranked = rankReleases([twinA, twinB], { wantedYear: 2024 });
  assert.strictEqual(ranked[0].name, twinB.name, 'the exact-year release leads its ±1 twin');
  assert.ok(ranked[0].reasons.some((r) => /exact year \+20/.test(r)), 'the boost is visible in scoring reasons');
  const neutral = rankReleases([twinA, twinB], {});
  assert.strictEqual(neutral[0].score, neutral[1].score, 'without a wanted year the twins stay tied — no hidden penalty');

  // Catalog year is a RANK hint, not a hide. Lioness 2021 drops below 2023; untagged / ±1 / title-years stay.
  const lionessYear = rankReleases([
    { name: 'Lioness.2021.S01E01.1080p.AMZN.WEB-DL.DDP2.0.H.264-LEEQRI', sizeBytes: 4.7e9 },
    { name: 'Lioness.2023.S01E01.1080p.AMZN.WEB-DL.DDP2.0.H.264-LEEQRI', sizeBytes: 4.7e9 },
    { name: 'Lioness.S01E01.1080p.WEB-DL.DDP5.1.H.264-NTb', sizeBytes: 4.7e9 },
  ], { wantedYear: 2023, originalLanguage: 'en', preferredAudioLanguage: 'en', maxResolutionRank: 3, preferResolutionRank: 3 });
  assert.ok(lionessYear[0].name.includes('2023') || !/\b(19|20)\d{2}\b/.test(lionessYear[0].name),
    'the 2023 or untagged Lioness leads the 2021 collision');
  assert.ok(lionessYear.find((c) => c.name.includes('2021')),
    'the 2021 file is still listed — year is rank-only so other shows are not hidden');
  assert.ok(lionessYear.find((c) => c.name.includes('2021')).score > -5000,
    'wrong-year is a demotion, not a disqualify');
  const fromUntagged = scoreRelease(
    { name: 'From.S01E01.1080p.WEB-DL.DDP5.1.H.264-NTb', sizeBytes: 4e9 },
    { wantedYear: 2022, originalLanguage: 'en', preferredAudioLanguage: 'en' },
  );
  assert.ok(!fromUntagged.reasons.some((r) => r.startsWith('wrong year')),
    'an untagged From episode is not punished for the show year');
  const y1923 = scoreRelease(
    { name: '1923.S01E01.1080p.Paramount.WEB-DL-NTb', sizeBytes: 4e9 },
    { wantedYear: 2022, originalLanguage: 'en', preferredAudioLanguage: 'en' },
  );
  assert.ok(!y1923.reasons.some((r) => r.startsWith('wrong year')),
    '1923 the show: the leading 1923 is the title, not a wrong air year');
  const breakingAirYear = scoreRelease(
    { name: 'Breaking.Bad.2013.S05E16.1080p.WEB-DL.H.264-NTb', sizeBytes: 3e9 },
    { wantedYear: 2008, originalLanguage: 'en', preferredAudioLanguage: 'en' },
  );
  assert.ok(breakingAirYear.score > -5000,
    'an episode tagged with its air year still plays for a 2008 series');
});

test('server: /api/prepare offers a device prefetch only for direct-play mounts within the owner budget', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
  assert.match(src, /const preloadMb = streamingRuntimeProfile\(\)\.devicePreloadMb;/,
    'the prefetch offer is budgeted by the owner-tunable devicePreloadMb setting');
  assert.match(src, /decidePlayback\(vf\.name, parseCaps\(body\.caps\)\)\.method === 'direct'/,
    'only DIRECT-play mounts are offered for device pre-caching (remux/transcode bytes are per-spawn)');
  assert.match(src, /devicePreloadMb: clampInt\(raw\.devicePreloadMb, 12, 0, 64\),/,
    'devicePreloadMb defaults to 12MB and clamps 0..64 (0 = off)');
});

test('server: NNTP pipelining is an owner setting that rides provider opts, env as fallback', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
  assert.match(src, /nntpPipelineDepth: clampInt\(raw\.nntpPipelineDepth, 0, 0, 4\),/,
    'the setting defaults OFF and clamps 0..4 (the bench curve flattens past 4)');
  assert.match(src, /const depth = normalizeStreamingPerformance\(s\.streamingPerformance \|\| \{\}\)\.nntpPipelineDepth[\s\S]{0,120}TRIBOON_NNTP_PIPELINE/,
    'the setting wins; the env var stays as a fallback for pre-setting deployments');
  assert.match(src, /for \(const p of list\) p\.pipelineDepth = depth;/,
    'the depth rides every provider\'s pool opts');
  assert.match(src, /\[p\.host, p\.port, p\.user, p\.connections, p\.pipelineDepth \|\| 0, p\.backup === true\]/,
    'saving the setting (or flipping Backup only) changes the pool key, so pools rebuild without a restart');
});

test('pipeline: auto-advance mounts the next candidate when the current source dies', async () => {
  const pay1 = seededPayload(90 * 1024, 11);
  const pay2 = seededPayload(90 * 1024, 22);
  const r1 = nzbFor(writeRar4Store([{ name: 'A.mkv', data: pay1 }], { base: 'r1' }), 30000, 'r1');
  const r2 = nzbFor(writeRar4Store([{ name: 'B.mkv', data: pay2 }], { base: 'r2' }), 30000, 'r2');
  const articles = new Map([...r1.articles, ...r2.articles]);
  const mock = createMockNntp({ articles });
  const nntpPort = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port: nntpPort, tls: false }, 4);
  const ix = makeMockIndexer([
    { name: 'Movie.2024.1080p.WEB-DL.H.264-FLUX', size: 7e9, nzb: r1.nzb },
    { name: 'Movie.2024.1080p.WEB-DL.H.264-NTb', size: 7e9, nzb: r2.nzb },
  ]);
  const ixPort = await ix.listen();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  const store = new Store(dir);
  const mounts = new Map();
  const pipeline = new Pipeline({
    pool: () => pool, verdicts: new VerdictCache(store), mounts,
    indexers: () => [{ name: 'mock', url: `http://127.0.0.1:${ixPort}`, apikey: 'k' }],
  });

  const first = await pipeline.play({ q: 'movie' }, {});
  assert.strictEqual(first.candidate.name, 'Movie.2024.1080p.WEB-DL.H.264-FLUX');

  // Mid-stream death of source 1 → player calls advance → source 2 mounts, byte-exact.
  const next = await pipeline.advance(first.session.id);
  assert.strictEqual(next.candidate.name, 'Movie.2024.1080p.WEB-DL.H.264-NTb');
  assert.notStrictEqual(next.vf.id, first.vf.id);
  const chunks = [];
  for await (const c of next.vf.read(0, next.vf.size)) chunks.push(c);
  assert.ok(Buffer.concat(chunks).equals(pay2), 'advanced source streams byte-exact');

  await assert.rejects(() => pipeline.advance('nope'), /unknown play session/);

  pool.close(); await mock.close(); ix.server.close(); store.close();
});

// Recovery used to fix only the LIVE session: the player abandoned a stalling source, but nothing
// persisted, so the next resume re-ranked the same rotten release #1 and served it again. A
// recovery-advance now records a TTL'd 'playback-failed' verdict for the abandoned source (movies
// only — a release-wide verdict from one episode's stall must not blacklist a season pack's
// healthy siblings, per the post-mount judgment contract).
test('pipeline: recovery-advance demotes the abandoned movie source so the next play avoids it', async () => {
  const pay1 = seededPayload(90 * 1024, 31);
  const pay2 = seededPayload(90 * 1024, 32);
  const r1 = nzbFor(writeRar4Store([{ name: 'A.mkv', data: pay1 }], { base: 'pf1' }), 30000, 'pf1');
  const r2 = nzbFor(writeRar4Store([{ name: 'B.mkv', data: pay2 }], { base: 'pf2' }), 30000, 'pf2');
  const articles = new Map([...r1.articles, ...r2.articles]);
  const mock = createMockNntp({ articles });
  const nntpPort = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port: nntpPort, tls: false }, 4);
  const ix = makeMockIndexer([
    { name: 'Movie.2024.1080p.WEB-DL.H.264-FLUX', size: 7e9, nzb: r1.nzb },
    { name: 'Movie.2024.1080p.WEB-DL.H.264-NTb', size: 7e9, nzb: r2.nzb },
  ]);
  const ixPort = await ix.listen();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  const store = new Store(dir);
  const verdicts = new VerdictCache(store);
  const pipeline = new Pipeline({
    pool: () => pool, verdicts, mounts: new Map(),
    indexers: () => [{ name: 'mock', url: `http://127.0.0.1:${ixPort}`, apikey: 'k' }],
  });

  const first = await pipeline.play({ q: 'movie' }, {});
  assert.strictEqual(first.candidate.name, 'Movie.2024.1080p.WEB-DL.H.264-FLUX');
  const abandonedKey = nzbVerdictKey(first.candidate.nzbUrl);
  const before = verdicts.get(abandonedKey);
  assert.notStrictEqual(before && before.verdict, 'playback-failed',
    'a healthy committed source starts without a playback failure verdict');

  // The player declares the active source dead mid-playback → advance.
  await pipeline.advance(first.session.id);
  const v = verdicts.get(abandonedKey);
  assert.ok(v && v.verdict === 'playback-failed',
    `the abandoned source is remembered as playback-failed (got ${v && v.verdict})`);

  // A completely fresh play (a later resume) now ranks the abandoned source DOWN.
  const again = await pipeline.play({ q: 'movie' }, {});
  assert.strictEqual(again.candidate.name, 'Movie.2024.1080p.WEB-DL.H.264-NTb',
    'resume auto-pick prefers the replacement instead of re-serving the abandoned source');

  pool.close(); await mock.close(); ix.server.close(); store.close();
});

test('pipeline: an episode-scoped recovery-advance demotes only that NZB (pack protection)', async () => {
  const payA = seededPayload(90 * 1024, 41);
  const payB = seededPayload(90 * 1024, 42);
  const rA = nzbFor(writeRar4Store([{ name: 'Show.S01E01.mkv', data: payA }], { base: 'pe1' }), 30000, 'pe1');
  const rB = nzbFor(writeRar4Store([{ name: 'Show.S01E01.mkv', data: payB }], { base: 'pe2' }), 30000, 'pe2');
  const articles = new Map([...rA.articles, ...rB.articles]);
  const mock = createMockNntp({ articles });
  const nntpPort = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port: nntpPort, tls: false }, 4);
  const ix = makeMockIndexer([
    { name: 'Show.2024.S01E01.1080p.WEB-DL.H.264-FLUX', size: 4e9, nzb: rA.nzb },
    { name: 'Show.2024.S01E01.1080p.WEB-DL.H.264-NTb', size: 4e9, nzb: rB.nzb },
  ]);
  const ixPort = await ix.listen();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  const store = new Store(dir);
  const verdicts = new VerdictCache(store);
  const pipeline = new Pipeline({
    pool: () => pool, verdicts, mounts: new Map(),
    indexers: () => [{ name: 'mock', url: `http://127.0.0.1:${ixPort}`, apikey: 'k' }],
  });

  const first = await pipeline.play({ q: 'Show 2024', season: 1, ep: 1 }, {});
  const abandonedKey = nzbVerdictKey(first.candidate.nzbUrl);
  await pipeline.advance(first.session.id);
  const v = verdicts.get(abandonedKey);
  assert.ok(v && v.verdict === 'playback-failed',
    'the exact abandoned episode NZB is demoted so the next warmup skips it');
  const titleV = verdicts.get('t:' + normTitle(first.candidate.name));
  assert.notStrictEqual(titleV && titleV.verdict, 'playback-failed',
    'an episode-scoped advance must not write a title-wide playback-failed verdict');
  const again = await pipeline.play({ q: 'Show 2024', season: 1, ep: 1 }, {});
  assert.strictEqual(again.candidate.name, 'Show.2024.S01E01.1080p.WEB-DL.H.264-NTb',
    'the next play of this episode skips the abandoned NZB');

  pool.close(); await mock.close(); ix.server.close(); store.close();
});

test('pipeline: standby prefers the same resolution so a swap does not jump 4K to 720p', () => {
  const pipeline = new Pipeline({
    pool: () => null, verdicts: { get() { return null; }, set() {} }, mounts: new Map(),
    indexers: () => [],
  });
  const list = [
    { pickKey: 'a', score: 100, name: 'Show.2025.2160p.WEB-DL-FLUX', attributes: { resolutionRank: 4 } },
    { pickKey: 'b', score: 90, name: 'Show.2025.720p.WEB-DL-NTb', attributes: { resolutionRank: 2 } },
    { pickKey: 'c', score: 80, name: 'Show.2025.2160p.WEB-DL-NTb', attributes: { resolutionRank: 4 } },
  ];
  const next = pipeline._pickStandbyCandidate(list, 'a', list[0]);
  assert.strictEqual(next.pickKey, 'c', 'backup stays 4K instead of the higher-ranked 720p');
});

test('a good search stays fresh for two hours and a bad release is a separate memory', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'pipeline.js'), 'utf8');
  assert.match(src, /const SEARCH_FRESH_MS = 2 \* 60 \* 60 \* 1000/);
  assert.match(src, /allowStale \? Number\.POSITIVE_INFINITY : SEARCH_FRESH_MS/);
  assert.match(src, /DEAD_RELEASE_VERDICTS = new Set\(\['missing', 'blocked'\]\)/);
  const pipeline = new Pipeline({
    pool: () => null, verdicts: { get() { return null; } }, mounts: new Map(), indexers: () => [],
  });
  pipeline.searchCache.set('evening', { at: Date.now() - 90 * 60 * 1000, results: [{ name: 'Movie' }], errors: [] });
  assert.ok(pipeline._getFreshSearchHit('evening', 2 * 60 * 60 * 1000), 'ninety minutes later the same search is still good');
  assert.equal(pipeline._getFreshSearchHit('evening', 60000), null, 'the old one-minute window would have searched again');
});

test('pipeline: prepare warms a standby and advance commits it without a cold walk', async () => {
  const pay1 = seededPayload(90 * 1024, 51);
  const pay2 = seededPayload(90 * 1024, 52);
  const r1 = nzbFor(writeRar4Store([{ name: 'A.mkv', data: pay1 }], { base: 'sb1' }), 30000, 'sb1');
  const r2 = nzbFor(writeRar4Store([{ name: 'B.mkv', data: pay2 }], { base: 'sb2' }), 30000, 'sb2');
  const articles = new Map([...r1.articles, ...r2.articles]);
  const mock = createMockNntp({ articles });
  const nntpPort = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port: nntpPort, tls: false }, 4);
  const ix = makeMockIndexer([
    { name: 'Movie.2024.1080p.WEB-DL.H.264-FLUX', size: 7e9, nzb: r1.nzb },
    { name: 'Movie.2024.1080p.WEB-DL.H.264-NTb', size: 7e9, nzb: r2.nzb },
  ]);
  const ixPort = await ix.listen();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  const store = new Store(dir);
  const verdicts = new VerdictCache(store);
  const pipeline = new Pipeline({
    pool: () => pool, verdicts, mounts: new Map(),
    indexers: () => [{ name: 'mock', url: `http://127.0.0.1:${ixPort}`, apikey: 'k' }],
  });

  const prepared = await pipeline.prepare({ q: 'movie' }, {});
  assert.ok(prepared.prepared && prepared.vf, 'prepare mounts the first healthy source');
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(pipeline._findTitleStandby({ q: 'movie' }, {}), null,
    'Details must not log into a second file before Play');
  const first = await pipeline.play({ q: 'movie' }, {});
  assert.ok(first.session && first.vf, 'Play still starts from the prepared file');

  pool.close(); await mock.close(); ix.server.close(); store.close();
});

test('pipeline: a standby warmed after Play is the one a switch uses, with no cold walk', async () => {
  const pay1 = seededPayload(90 * 1024, 61);
  const pay2 = seededPayload(90 * 1024, 62);
  const r1 = nzbFor(writeRar4Store([{ name: 'A.mkv', data: pay1 }], { base: 'lat1' }), 30000, 'lat1');
  const r2 = nzbFor(writeRar4Store([{ name: 'B.mkv', data: pay2 }], { base: 'lat2' }), 30000, 'lat2');
  const mock = createMockNntp({ articles: new Map([...r1.articles, ...r2.articles]) });
  const nntpPort = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port: nntpPort, tls: false }, 4);
  const ix = makeMockIndexer([
    { name: 'Movie.2024.1080p.WEB-DL.H.264-FLUX', size: 7e9, nzb: r1.nzb },
    { name: 'Movie.2024.1080p.WEB-DL.H.264-NTb', size: 7e9, nzb: r2.nzb },
  ]);
  const ixPort = await ix.listen();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  const store = new Store(dir);
  const pipeline = new Pipeline({
    pool: () => pool, verdicts: new VerdictCache(store), mounts: new Map(),
    indexers: () => [{ name: 'mock', url: `http://127.0.0.1:${ixPort}`, apikey: 'k' }],
  });
  const first = await pipeline.play({ q: 'movie' }, {});
  let warm = null;
  for (let i = 0; i < 400 && !warm; i++) { await new Promise((r) => setTimeout(r, 50)); warm = pipeline._findTitleStandby(first.session.query || {}, first.session.policy || {}); }
  assert.ok(warm, 'Play armed a backup copy');
  assert.equal(first.session.standby || null, null, 'it landed in the title list, after commit');
  pipeline._advance = async () => { throw new Error('cold walk'); };
  const next = await pipeline.advance(first.session.id, {});
  assert.equal(next.vf.id, warm.vf.id, 'the switch took the warmed copy');
  pool.close(); await mock.close(); ix.server.close(); store.close();
});

test('pipeline: a backup that stood aside for the opening buffer tries again, and stops when the title stops', async () => {
  const pipeline = new Pipeline({ pool: () => null, verdicts: { get: () => null, set() {} }, mounts: new Map(), indexers: () => [], performance: () => ({}) });
  pipeline.standbyRetryMs = 5;
  const next = { pickKey: 'b', score: 100, name: 'Movie.2024.1080p.WEB-DL.H.264-NTb' };
  const primary = { pickKey: 'a', score: 200, name: 'Movie.2024.1080p.WEB-DL.H.264-FLUX' };
  let tries = 0;
  pipeline._tryCandidate = async () => { tries++; return { fail: 'mount: warm-up waited behind a playing stream' }; };
  const session = { id: 's', activeCandidate: primary, released: false };
  pipeline.sessions.set('s', session);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  pipeline._armStandby({ q: 'movie' }, {}, {}, [primary, next], 'a', 0, primary);
  await wait(250);
  assert.equal(tries, 4, 'one try plus three retries, then it gives up');
  tries = 0;
  pipeline._armStandby({ q: 'movie' }, {}, {}, [primary, next], 'a', 0, primary);
  await wait(1);
  session.released = true;
  await wait(150);
  assert.equal(tries, 1, 'no retries for a title nobody is watching any more');
  tries = 0;
  session.released = false;
  pipeline._tryCandidate = async () => { tries++; return { fail: 'first article missing' }; };
  pipeline._armStandby({ q: 'movie' }, {}, {}, [primary, next], 'a', 0, primary);
  await wait(150);
  assert.equal(tries, 1, 'a real failure is not retried');
});

test('pipeline: Play opens a viewer share of lines before it mounts, and an idle house falls back to one', async () => {
  const caps = [];
  const pool = { setPlaybackOpenCap: (n) => caps.push(n) };
  const pipeline = new Pipeline({ pool: () => pool, verdicts: { get: () => null, set() {} }, mounts: new Map(), indexers: () => [], performance: () => ({}) });
  let during = null;
  pipeline._advanceBody = async () => { during = caps[caps.length - 1]; return { ok: true }; };
  await pipeline._advance({ id: 's' }, {}, { width: 1 });
  assert.ok(during >= 4, 'the mount gets a viewer share, not the one warm line');
  assert.equal(caps[caps.length - 1], 1, 'with nothing playing the house drops back to one line');
  pipeline._advanceBody = async () => { throw new Error('all candidates failed'); };
  await assert.rejects(pipeline._advance({ id: 's' }, {}, { width: 1 }));
  assert.equal(caps[caps.length - 1], 1, 'a failed start does not leave lines open');
  assert.equal(pipeline._startingPlays, 0);
});

test('pipeline: with the segment cache on, details save the start instead of only the header', async () => {
  const { configureSegmentDisk, getSegmentDisk } = require('../server/segment-cache');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-segprep-'));
  configureSegmentDisk({ dir, enabled: true, maxBytes: 32 * 1024 * 1024 });
  const pay = seededPayload(2 * 1024 * 1024, 77);
  const packed = nzbFor(writeRar4Store([{ name: 'Movie.mkv', data: pay }], { base: 'warm1' }), 30000, 'warm1');
  const mock = createMockNntp({ articles: packed.articles });
  const nntpPort = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port: nntpPort, tls: false }, 4);
  const ix = makeMockIndexer([
    { name: 'Movie.2024.1080p.WEB-DL.H.264-FLUX', size: 7e9, nzb: packed.nzb },
  ]);
  const ixPort = await ix.listen();
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  const store = new Store(storeDir);
  const pipeline = new Pipeline({
    pool: () => pool, verdicts: new VerdictCache(store), mounts: new Map(),
    indexers: () => [{ name: 'mock', url: `http://127.0.0.1:${ixPort}`, apikey: 'k' }],
  });
  const bodies = () => [...packed.articles.keys()].reduce((n, id) => n + mock.bodyCount(id), 0);
  try {
    const prepared = await pipeline.prepare({ q: 'movie', resumeFrac: 0.5 }, {});
    assert.ok(prepared.prepared && prepared.vf, 'prepare still mounts one file');
    const before = bodies();
    await new Promise((r) => setTimeout(r, 1500));
    await getSegmentDisk().flush();
    assert.ok(bodies() > before, 'opening the page fetches the start, the end, and the resume spot');
    assert.ok(getSegmentDisk().stats().bytes > 0, 'those pieces land on disk');
    assert.equal(pipeline._findTitleStandby({ q: 'movie' }, {}), null,
      'that save still does not open a second file');
  } finally {
    pool.close();
    await mock.close();
    ix.server.close();
    store.close();
    configureSegmentDisk({ enabled: false });
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(storeDir, { recursive: true, force: true });
  }
});

test('pipeline: continue watching still fetches the resume spot on the fast lane', async () => {
  const pipeline = new Pipeline({
    pool: () => null, verdicts: { get() { return null; } }, mounts: new Map(), indexers: () => [],
  });
  const reads = [];
  const vf = {
    id: 'resume-1',
    streamable: true,
    size: 80 * 1024 * 1024,
    _playWin: { cacheMaxBytes: 32 * 1024 * 1024 },
    async *read(_from, _to, opts) {
      reads.push(opts && opts.priority);
    },
  };
  pipeline._startPlaybackWarmup(vf, vf._playWin, 0.5, { hot: false });
  await new Promise((r) => setTimeout(r, 250));
  pipeline._startPlaybackWarmup(vf, vf._playWin, 0.5, { hot: true });
  await new Promise((r) => setTimeout(r, 250));
  assert.ok(reads.includes('seek'), 'pressing Play moves the saved spot off the slow lane');
  pipeline.cancelPlaybackWarmups(vf);
});

test('pipeline: a screen that cannot do Dolby Vision starts the normal copy', () => {
  const pipeline = new Pipeline({
    pool: () => null, verdicts: { get() { return null; } }, mounts: new Map(), indexers: () => [],
  });
  const dv = { pickKey: 'dv', score: 400, name: 'Movie.2024.2160p.DV.HDR.WEB-DL.HEVC-FLUX' };
  const plain = { pickKey: 'plain', score: 180, name: 'Movie.2024.2160p.HDR.WEB-DL.HEVC-NTb' };
  const ordered = pipeline._orderForPicture([dv, plain], { dolbyVision: false });
  assert.equal(ordered[0].pickKey, 'plain', 'Auto starts the copy that will not paint the picture green');
  assert.equal(ordered[1].pickKey, 'dv', 'the Dolby Vision file stays available behind it');
  assert.equal(pipeline._orderForPicture([dv, plain], { dolbyVision: true })[0].pickKey, 'dv',
    'a TV that can do Dolby Vision keeps that file first');
  assert.equal(pipeline._orderForPicture([dv], { dolbyVision: false })[0].pickKey, 'dv',
    'a title that only exists in Dolby Vision still plays');
});

test('pipeline: a switch never lands on a warmed Dolby Vision standby the screen cannot show', async () => {
  const build = () => {
    const mounts = new Map([['warm', { id: 'warm', streamable: true }]]);
    const pipeline = new Pipeline({ pool: () => null, verdicts: { get: () => null, set() {} }, mounts, indexers: () => [], performance: () => ({}) });
    pipeline._clearTitleStandby = () => {};
    const seen = [];
    pipeline._commitMount = () => { seen.push('standby'); return { ok: true }; };
    pipeline._advance = async () => { seen.push('walk'); return { ok: true }; };
    return { pipeline, seen };
  };
  const session = (candidateName, dolbyVision) => ({
    id: 's', query: {}, policy: { dolbyVision }, activeCandidate: null,
    standby: { vf: { id: 'warm' }, candidate: { pickKey: 'b', name: candidateName } },
  });
  const dvName = 'Show.S01E01.DV.2160p.WEB.h265-ETHEL';
  const hdrName = 'Show.S01E01.HDR.2160p.WEB.h265-ETHEL';
  const noScreen = build();
  noScreen.pipeline.sessions.set('s', session(dvName, false));
  await noScreen.pipeline.advance('s', {});
  assert.deepStrictEqual(noScreen.seen, ['walk'], 'the green copy is skipped and the screen-ordered list decides');
  const hdr = build();
  hdr.pipeline.sessions.set('s', session(hdrName, false));
  await hdr.pipeline.advance('s', {});
  assert.deepStrictEqual(hdr.seen, ['standby'], 'a plain standby stays the instant switch');
  const dvScreen = build();
  dvScreen.pipeline.sessions.set('s', session(dvName, true));
  await dvScreen.pipeline.advance('s', {});
  assert.deepStrictEqual(dvScreen.seen, ['standby'], 'a Dolby Vision TV keeps its warmed copy');
});

test('pipeline: the next-episode warm-up shares a line with read-ahead instead of waiting out the mount deadline', () => {
  const fs = require('fs');
  const path = require('path');
  const { warmUpLane } = require('../server/pipeline');
  assert.equal(warmUpLane({ nextUp: true }), 'readAhead', 'the next episode is not a guess');
  assert.equal(warmUpLane({}), 'background', 'a focus or home-row warm-up still stands behind a viewer');
  assert.equal(warmUpLane(), 'background');
  const root = path.join(__dirname, '..');
  const ui = fs.readFileSync(path.join(root, 'web', 'index.html'), 'utf8');
  const index = fs.readFileSync(path.join(root, 'server', 'index.js'), 'utf8');
  assert.match(ui, /function maybePrepareNextEpisode[\s\S]{0,1600}body: \{ \.\.\.playbackRequestBody\(item, null, qRank\), nextUp: true \}/, 'only the next-episode warm-up asks for it');
  assert.match(index, /policy,\s+\{ nextUp: body\.nextUp === true \}\s+\);/);
  assert.match(fs.readFileSync(path.join(root, 'server', 'nntp.js'), 'utf8'), /startup: 0, seek: 0, playback: 1, health: 2, readAhead: 3, background: 4/, 'the player still outranks it');
});

test('android: Dolby Vision support needs the screen as well as the decoder', () => {
  const android = require('fs').readFileSync(require('path').join(__dirname, '..', 'android/app/src/main/java/app/triboon/tv/MainActivity.java'), 'utf8');
  assert.match(android, /j\.put\("dovi", nativeDecoderAvailable\("video\/dolby-vision"\) && nativeDisplayShowsDolbyVision\(\)\);/,
    'a decoder alone says yes on any TV, and Profile 5 then comes up green');
  assert.match(android, /private boolean nativeDisplayShowsDolbyVision\(\) \{\s+if \(Build\.VERSION\.SDK_INT < Build\.VERSION_CODES\.N\) return false;/, 'minSdk 23 has no HDR capability call');
  assert.match(android, /type == android\.view\.Display\.HdrCapabilities\.HDR_TYPE_DOLBY_VISION\) return true;[\s\S]{0,160}return false;/, 'no answer counts as no');
});

test('pipeline: a fat file yields to a lighter copy the connection can feed', () => {
  const pipeline = new Pipeline({
    pool: () => ({ providers: [{ size: 4, authCapped: true, busy: { size: 0 } }] }),
    verdicts: { get() { return null; } }, mounts: new Map(), indexers: () => [],
  });
  pipeline.performance = () => ({ measuredMbpsPerConn: 8 });
  const fat = { pickKey: 'fat', score: 200, sizeBytes: 40e9, name: 'Movie.2024.1080p.BluRay.REMUX-FLUX' };
  const light = { pickKey: 'light', score: 90, sizeBytes: 8e9, name: 'Movie.2024.1080p.WEB-DL.H.264-NTb' };
  const ordered = pipeline._orderForPipe([fat, light], { wantedRuntimeMin: 120 });
  assert.equal(ordered[0].pickKey, 'light', 'a 40GB file on 4 lines starts the smaller 1080p instead');
  const roomy = new Pipeline({
    pool: () => ({ providers: [{ size: 24, busy: { size: 0 } }] }),
    verdicts: { get() { return null; } }, mounts: new Map(), indexers: () => [],
  });
  roomy.performance = () => ({ measuredMbpsPerConn: 8 });
  assert.equal(roomy._orderForPipe([fat, light], { wantedRuntimeMin: 120 })[0].pickKey, 'fat',
    'a fast connection keeps the bigger file');
});

test('pipeline: next-episode prepare does not mount a standby while another episode is playing', async () => {
  const pay1 = seededPayload(90 * 1024, 61);
  const pay2 = seededPayload(90 * 1024, 62);
  const r1 = nzbFor(writeRar4Store([{ name: 'A.mkv', data: pay1 }], { base: 'nx1' }), 30000, 'nx1');
  const r2 = nzbFor(writeRar4Store([{ name: 'B.mkv', data: pay2 }], { base: 'nx2' }), 30000, 'nx2');
  const articles = new Map([...r1.articles, ...r2.articles]);
  const mock = createMockNntp({ articles });
  const nntpPort = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port: nntpPort, tls: false }, 4);
  const ix = makeMockIndexer([
    { name: 'Show.2024.S01E02.1080p.WEB-DL.H.264-FLUX', size: 3e9, nzb: r1.nzb },
    { name: 'Show.2024.S01E02.1080p.WEB-DL.H.264-NTb', size: 3e9, nzb: r2.nzb },
  ]);
  const ixPort = await ix.listen();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  const store = new Store(dir);
  const pipeline = new Pipeline({
    pool: () => pool, verdicts: new VerdictCache(store), mounts: new Map(),
    indexers: () => [{ name: 'mock', url: `http://127.0.0.1:${ixPort}`, apikey: 'k' }],
  });
  pipeline.mounts.set('playing-e1', {
    id: 'playing-e1', streamable: true, _activeStreamReads: 1, _playbackTouched: Date.now(),
  });

  const prepared = await pipeline.prepare({ q: 'Show', season: 1, ep: 2 }, {});
  assert.ok(prepared.prepared && prepared.vf, 'the next episode still gets one warmed mount');
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(pipeline._findTitleStandby({ q: 'Show', season: 1, ep: 2 }, {}), null,
    'a second source must wait until the current episode is done');

  pool.close(); await mock.close(); ix.server.close(); store.close();
});

test('pipeline: resume re-checks health and auto-advances when the saved source died while away', async () => {
  // Continue Watching gap: a source that mounted and streamed fine can ROT on the provider
  // before the user resumes (retention expiry / DMCA takedown). On resume the player re-checks
  // health (the /api/health route runs vf.triage); a now-blocked verdict must hand off to a
  // healthy source so the user resumes from their timestamp instead of staring at a dead stream.
  const pay1 = seededPayload(300 * 1024, 71);
  const pay2 = seededPayload(300 * 1024, 72);
  const r1 = nzbFor([{ name: 'Resume.A.mkv', data: pay1 }], 30000, 'res1');
  const r2 = nzbFor([{ name: 'Resume.B.mkv', data: pay2 }], 30000, 'res2');
  const mock = createMockNntp({ articles: new Map([...r1.articles, ...r2.articles]) });
  const nntpPort = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port: nntpPort, tls: false }, 6);
  const ix = makeMockIndexer([
    { name: 'Resume.Movie.2024.1080p.WEB-DL.H.264-FLUX', size: 7e9, nzb: r1.nzb },
    { name: 'Resume.Movie.2024.1080p.WEB-DL.H.264-NTb', size: 7e9, nzb: r2.nzb },
  ]);
  const ixPort = await ix.listen();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  const store = new Store(dir);
  const pipeline = new Pipeline({
    pool: () => pool, verdicts: new VerdictCache(store), mounts: new Map(),
    indexers: () => [{ name: 'mock', url: `http://127.0.0.1:${ixPort}`, apikey: 'k' }],
  });

  try {
    // Initial watch: source 1 mounts and is healthy.
    const first = await pipeline.play({ q: 'Resume Movie 2024' }, {});
    assert.strictEqual(first.candidate.name, 'Resume.Movie.2024.1080p.WEB-DL.H.264-FLUX');
    assert.strictEqual((await first.vf.triage(100)).verdict, 'verified', 'source is healthy at first watch');

    // ...time passes; every article of source 1 is taken down on the provider.
    for (const id of r1.articles.keys()) mock.markMissing(id);

    // Resume re-checks health on the SAME live mount: it must now report blocked, never silently
    // serve dead bytes. (A cached "verified" from the first watch would defeat the whole point.)
    const recheck = await first.vf.triage(100);
    assert.strictEqual(recheck.verdict, 'blocked', 'resume health re-check catches the rotted source live');

    // The player hands off to the next ranked source, byte-exact and seekable to the resume point.
    const resumed = await pipeline.advance(first.session.id);
    assert.strictEqual(resumed.candidate.name, 'Resume.Movie.2024.1080p.WEB-DL.H.264-NTb');
    assert.notStrictEqual(resumed.vf.id, first.vf.id, 'resume mounts a fresh healthy source, not the dead one');
    const chunks = [];
    for await (const c of resumed.vf.read(0, resumed.vf.size)) chunks.push(c);
    assert.ok(Buffer.concat(chunks).equals(pay2), 'resumed healthy source streams byte-exact');
    // A deep cold seek to the resume timestamp must also be exact on the recovered source.
    const seekStart = Math.floor(resumed.vf.size * 0.6);
    const seek = [];
    for await (const c of resumed.vf.read(seekStart, resumed.vf.size, { priority: 'seek' })) seek.push(c);
    assert.ok(Buffer.concat(seek).equals(pay2.subarray(seekStart)), 'resume-point seek on the recovered source is byte-exact');
  } finally {
    pool.close(); await mock.close(); ix.server.close(); store.close();
  }
});

test('pipeline: multi-user concurrent VOD streams stay byte-exact and never exceed the connection cap', async () => {
  // Real-world gap (docs-architecture / CLAUDE.md "still open"): several 1080p/4K starts and
  // seeks at once must ALL stream correctly while sharing one provider's bounded connection
  // pool — no stream starves, every byte stays exact, and the pool never opens more sockets than
  // its cap (a connection leak under load would exhaust the provider and "stick buffering").
  const { VirtualFile } = require('../server/vfs');
  const STREAMS = 4;
  const POOL = 12;
  const releases = Array.from({ length: STREAMS }, (_, i) => {
    const data = seededPayload(512 * 1024 + i * 4096, 0xd00 + i); // distinct sizes + seeds
    return { ...nzbFor([{ name: `Concurrent${i}.mkv`, data }], 48 * 1024, `cc${i}`), data };
  });
  const articles = new Map();
  for (const r of releases) for (const [k, v] of r.articles) articles.set(k, v);
  const mock = createMockNntp({ articles, latencyMs: 12 }); // simulate provider RTT under load
  const port = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port, tls: false }, POOL);

  try {
    const vfs = [];
    for (const r of releases) {
      const vf = new VirtualFile(pool, r.nzb, { readAhead: 4 });
      await vf.mount();
      vfs.push(vf);
    }

    const t0 = Date.now();
    // Each "user" does a full sequential read AND a deep cold seek — all four concurrently,
    // contending for the same 12 connections.
    const results = await Promise.all(vfs.map(async (vf, i) => {
      const data = releases[i].data;
      const full = [];
      for await (const c of vf.read(0, vf.size, { priority: 'startup' })) full.push(c);
      const seekStart = Math.floor(vf.size * 0.7);
      const seek = [];
      for await (const c of vf.read(seekStart, vf.size, { priority: 'seek' })) seek.push(c);
      return { full: Buffer.concat(full), seek: Buffer.concat(seek), data, seekStart };
    }));
    const elapsed = Date.now() - t0;

    for (let i = 0; i < STREAMS; i++) {
      assert.ok(results[i].full.equals(results[i].data), `stream ${i} full read byte-exact under contention`);
      assert.ok(results[i].seek.equals(results[i].data.subarray(results[i].seekStart)),
        `stream ${i} cold seek byte-exact under contention`);
    }
    assert.ok(mock.connCount() <= POOL,
      `pool stayed within its ${POOL}-connection cap (opened ${mock.connCount()}) — no leaked connections under load`);
    assert.ok(elapsed < 15000, `four concurrent streams finished within budget (${elapsed}ms)`);
  } finally {
    pool.close(); await mock.close();
  }
});

test('startup gate: a second Play is served before the first Play\'s extra hedges', async () => {
  const { StartupGate } = require('../server/pipeline');
  const g = new StartupGate(3);
  const a = await g.acquire({ priority: 'play' });
  const b = await g.acquire({ priority: 'play' });
  const hedgeHeld = await g.acquire({ priority: 'hedge' });
  const hedgeAc = new AbortController();
  let secondPlay = false;
  const playP = g.acquire({ priority: 'play' }).then((t) => { secondPlay = true; return t; });
  const hedgeP = g.acquire({ priority: 'hedge', signal: hedgeAc.signal });
  await new Promise((r) => setImmediate(r));
  assert.equal(secondPlay, false, 'gate is full until a slot is released');
  hedgeHeld.release();
  const c = await playP;
  assert.equal(secondPlay, true, 'Play front-runners beat queued hedges');
  hedgeAc.abort();
  await assert.rejects(() => hedgeP, /aborted/);
  a.release(); b.release(); c.release();
  assert.equal(g.active, 0);
});

test('startup gate: a Play stuck behind three background prepares preempts one of them, never a Play', async () => {
  const { StartupGate } = require('../server/pipeline');
  const g = new StartupGate(3);
  let preempted = 0;
  const prep = () => g.acquire({ priority: 'prepare', preempt: () => { preempted++; } });
  const p1 = await prep();
  const p2 = await prep();
  const p3 = await prep();
  let served = false;
  const play = g.acquire({ priority: 'play' }).then((t) => { served = true; return t; });
  await new Promise((r) => setImmediate(r));
  assert.equal(preempted, 1, 'exactly one prepare holder is asked to stand down');
  assert.equal(g.preemptions, 1);
  assert.equal(served, false, 'the slot is only free once the prepare actually releases');
  // A second waiting hedge must NOT preempt anything (hedges are speculative too).
  const hedge = g.acquire({ priority: 'hedge' });
  await new Promise((r) => setImmediate(r));
  assert.equal(preempted, 1, 'hedges do not preempt');
  p1.release(); // the preempted prepare unwinds
  const t = await play;
  assert.equal(served, true, 'the Play takes the freed slot');
  t.release(); p2.release();
  (await hedge).release();
  p3.release();
  assert.equal(g.active, 0);
  // Plays holding slots are never preemption targets.
  const g2 = new StartupGate(1);
  let badPreempt = 0;
  const held = await g2.acquire({ priority: 'play', preempt: () => { badPreempt++; } });
  const waiter = g2.acquire({ priority: 'play' });
  await new Promise((r) => setImmediate(r));
  assert.equal(badPreempt, 0, 'a Play never preempts another Play');
  held.release(); (await waiter).release();
  // Contract: the record shared by play/prepare stops being preemptible once a real Play joins it.
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'pipeline.js'), 'utf8');
  assert.match(src, /preemptible: mountOpts\.startupPriority === 'prepare'/, 'only prepare-started records are preemptible');
  assert.match(src, /record\.consumers\+\+;\s*if \(mountOpts\.startupPriority !== 'prepare'\) record\.preemptible = false;/,
    'a joined Play protects the shared prepare record from preemption');
  assert.match(src, /preempt: \(\) => \{ if \(record\.preemptible && !record\.settled\) controller\.abort\(\); \}/,
    'preemption aborts the record controller so NNTP startup work stops too');
});

test('pipeline: three concurrent Plays all become ready without serializing', async () => {
  const { STARTUP_SLOTS } = require('../server/pipeline');
  const STREAMS = 3;
  const releases = Array.from({ length: STREAMS }, (_, i) => {
    const data = seededPayload(80 * 1024, 0xa10 + i);
    return {
      ...nzbFor(writeRar4Store([{ name: `Ready${i}.mkv`, data }], { base: `rdy${i}` }), 24 * 1024, `rdy${i}`),
      name: `Ready${i}.2024.1080p.WEB-DL.H.264-NTb`,
    };
  });
  const articles = new Map();
  for (const r of releases) for (const [k, v] of r.articles) articles.set(k, v);
  const mock = createMockNntp({ articles, latencyMs: 20 });
  const nntpPort = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port: nntpPort, tls: false }, 12);
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/api') {
      const i = Number((/Ready(\d+)/i.exec(u.searchParams.get('q') || '') || [])[1]);
      const r = releases[i];
      const port = server.address().port;
      res.writeHead(200, { 'content-type': 'application/rss+xml' });
      return res.end(rssFor([{ name: r.name, url: `http://127.0.0.1:${port}/nzb/${i}`, size: 5e9 }]));
    }
    const m = /^\/nzb\/(\d+)$/.exec(u.pathname);
    if (m) { res.writeHead(200); return res.end(releases[+m[1]].nzb); }
    res.writeHead(404); res.end();
  });
  const ixPort = await new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  const store = new Store(dir);
  const pipeline = new Pipeline({
    pool: () => pool, verdicts: new VerdictCache(store), mounts: new Map(),
    indexers: () => [{ name: 'mock', url: `http://127.0.0.1:${ixPort}`, apikey: 'k' }],
  });
  try {
    const t0 = Date.now();
    const plays = await Promise.all(releases.map((r, i) => pipeline.play({ q: `Ready${i} 2024` })));
    const elapsed = Date.now() - t0;
    for (let i = 0; i < STREAMS; i++) {
      assert.ok(plays[i].vf && plays[i].vf.streamable, `play ${i} should mount`);
      assert.ok(plays[i].candidate.name.includes(`Ready${i}`), `play ${i} mounted its own title`);
    }
    assert.ok(pipeline._startupGate.peak <= STARTUP_SLOTS,
      `startup slots peaked at ${pipeline._startupGate.peak}, cap is ${STARTUP_SLOTS}`);
    assert.ok(elapsed < 2500, `three overlapping Plays should not serialize (${elapsed}ms)`);
  } finally {
    pool.close(); await mock.close(); server.close(); store.close();
  }
});

test('pipeline: a healthy Play is not stuck behind another title\'s dead-source race', async () => {
  const dead = Array.from({ length: 5 }, (_, i) => {
    const data = seededPayload(48 * 1024, 0xb00 + i);
    return {
      ...nzbFor(writeRar4Store([{ name: `Dead${i}.mkv`, data }], { base: `dead${i}` }), 16 * 1024, `dead${i}`),
      name: `WalkSlow.2024.2160p.UHD.BluRay.REMUX.TrueHD-FraMeSToR.${i}`,
    };
  });
  const liveData = seededPayload(80 * 1024, 0xc0c);
  const live = {
    ...nzbFor(writeRar4Store([{ name: 'Fast.mkv', data: liveData }], { base: 'fast' }), 24 * 1024, 'fast'),
    name: 'WalkFast.2024.1080p.WEB-DL.H.264-NTb',
  };
  const articles = new Map([...live.articles]);
  const mock = createMockNntp({ articles, latencyMs: 40 });
  for (const d of dead) for (const id of d.articles.keys()) mock.markMissing(id);
  const nntpPort = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port: nntpPort, tls: false }, 4);
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const port = server.address().port;
    if (u.pathname === '/api') {
      const q = (u.searchParams.get('q') || '').toLowerCase();
      res.writeHead(200, { 'content-type': 'application/rss+xml' });
      if (q.includes('walkslow')) {
        return res.end(rssFor(dead.map((d, i) => ({
          name: d.name, url: `http://127.0.0.1:${port}/nzb/d${i}`, size: 50e9,
        }))));
      }
      return res.end(rssFor([{ name: live.name, url: `http://127.0.0.1:${port}/nzb/live`, size: 5e9 }]));
    }
    const deadHit = /^\/nzb\/d(\d+)$/.exec(u.pathname);
    if (deadHit) { res.writeHead(200); return res.end(dead[+deadHit[1]].nzb); }
    if (u.pathname === '/nzb/live') { res.writeHead(200); return res.end(live.nzb); }
    res.writeHead(404); res.end();
  });
  const ixPort = await new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  const store = new Store(dir);
  const pipeline = new Pipeline({
    pool: () => pool, verdicts: new VerdictCache(store), mounts: new Map(),
    indexers: () => [{ name: 'mock', url: `http://127.0.0.1:${ixPort}`, apikey: 'k' }],
  });
  try {
    const slowP = pipeline.play({ q: 'WalkSlow 2024' }).catch((e) => e);
    const t0 = Date.now();
    const fast = await pipeline.play({ q: 'WalkFast 2024' });
    const fastMs = Date.now() - t0;
    assert.ok(fast.vf && fast.vf.streamable, 'healthy title should mount');
    assert.ok(fast.candidate.name.includes('WalkFast'), 'healthy title mounted its own source');
    assert.ok(fastMs < 1500, `healthy Play must not wait on the other title's dead race (${fastMs}ms)`);
    await slowP;
  } finally {
    pool.close(); await mock.close(); server.close(); store.close();
  }
});

test('pipeline: explicit pickKey mounts the chosen source before auto-pick', async () => {
  const autoPayload = seededPayload(90 * 1024, 51);
  const pickedPayload = seededPayload(90 * 1024, 52);
  const auto = nzbFor(writeRar4Store([{ name: 'Auto.mkv', data: autoPayload }], { base: 'auto' }), 30000, 'auto');
  const picked = nzbFor(writeRar4Store([{ name: 'Picked.mkv', data: pickedPayload }], { base: 'picked' }), 30000, 'picked');
  const mock = createMockNntp({ articles: new Map([...auto.articles, ...picked.articles]) });
  const nntpPort = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port: nntpPort, tls: false }, 4);
  const ix = makeMockIndexer([
    { name: 'Manual.Pick.2024.1080p.WEB-DL.H.264-FLUX', size: 6e9, nzb: auto.nzb },
    { name: 'Manual.Pick.2024.1080p.BluRay.REMUX.AVC-FraMeSToR', size: 49e9, nzb: picked.nzb },
  ]);
  const ixPort = await ix.listen();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  const store = new Store(dir);
  const pipeline = new Pipeline({
    pool: () => pool, verdicts: new VerdictCache(store), mounts: new Map(),
    indexers: () => [{ name: 'mock', url: `http://127.0.0.1:${ixPort}`, apikey: 'k' }],
  });

  try {
    const { candidates } = await pipeline.search({ q: 'Manual Pick 2024' }, {});
    assert.strictEqual(candidates[0].name, 'Manual.Pick.2024.1080p.WEB-DL.H.264-FLUX',
      'auto-pick remains the faster/smaller source');
    const remux = candidates.find((c) => c.name.includes('REMUX'));
    assert.ok(remux && remux.pickKey, 'manual Sources row has a stable pick key');

    const first = await pipeline.play({ q: 'Manual Pick 2024' }, {});
    assert.strictEqual(first.candidate.name, 'Manual.Pick.2024.1080p.WEB-DL.H.264-FLUX',
      'initial play mounts the auto-pick first');
    const firstChunks = [];
    for await (const c of first.vf.read(0, first.vf.size)) firstChunks.push(c);
    assert.ok(Buffer.concat(firstChunks).equals(autoPayload), 'initial auto source streams byte-exact');

    const r = await pipeline.play({ q: 'Manual Pick 2024', pickKey: remux.pickKey }, {});
    assert.strictEqual(r.candidate.name, remux.name, 'manual source pick is mounted first, not auto-pick');
    assert.notStrictEqual(r.vf.id, first.vf.id, 'manual source swap creates/returns the selected mount, not the old active one');
    const chunks = [];
    for await (const c of r.vf.read(0, r.vf.size)) chunks.push(c);
    assert.ok(Buffer.concat(chunks).equals(pickedPayload), 'picked source streams byte-exact');
  } finally {
    pool.close(); await mock.close(); ix.server.close(); store.close();
  }
});

test('pipeline: quality policy streams the matching 1080p or 4K source bytes', async () => {
  const hdPayload = seededPayload(90 * 1024, 61);
  const uhdPayload = seededPayload(90 * 1024, 62);
  const hd = nzbFor(writeRar4Store([{ name: 'Quality.1080p.mkv', data: hdPayload }], { base: 'quality-hd' }), 30000, 'quality-hd');
  const uhd = nzbFor(writeRar4Store([{ name: 'Quality.2160p.mkv', data: uhdPayload }], { base: 'quality-uhd' }), 30000, 'quality-uhd');
  const mock = createMockNntp({ articles: new Map([...hd.articles, ...uhd.articles]) });
  const nntpPort = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port: nntpPort, tls: false }, 4);
  const ix = makeMockIndexer([
    { name: 'Quality.Match.2024.2160p.WEB-DL.HEVC-FLUX', size: 16e9, nzb: uhd.nzb },
    { name: 'Quality.Match.2024.1080p.WEB-DL.H.264-NTb', size: 6e9, nzb: hd.nzb },
  ]);
  const ixPort = await ix.listen();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  const store = new Store(dir);
  const pipeline = new Pipeline({
    pool: () => pool, verdicts: new VerdictCache(store), mounts: new Map(),
    indexers: () => [{ name: 'mock', url: `http://127.0.0.1:${ixPort}`, apikey: 'k' }],
  });
  const readAll = async (vf) => {
    const chunks = [];
    for await (const c of vf.read(0, vf.size)) chunks.push(c);
    return Buffer.concat(chunks);
  };

  try {
    const hdPlay = await pipeline.play(
      { q: 'Quality Match 2024' },
      { maxResolutionRank: 3, preferResolutionRank: 3 }
    );
    assert.strictEqual(hdPlay.candidate.attributes.resolution, '1080p',
      '1080p selection should mount a 1080p source');
    assert.ok((await readAll(hdPlay.vf)).equals(hdPayload),
      '1080p selection should stream bytes from the 1080p NZB');

    const uhdPlay = await pipeline.play(
      { q: 'Quality Match 2024' },
      { maxResolutionRank: 4, preferResolutionRank: 4, exactResolutionRank: 4 }
    );
    assert.strictEqual(uhdPlay.candidate.attributes.resolution, '2160p',
      '4K selection should mount a 2160p source');
    assert.ok(uhdPlay.session.candidates.every((c) => c.attributes.resolution === '2160p'),
      '4K selection should not leave a 1080p source in the playable queue');
    assert.ok((await readAll(uhdPlay.vf)).equals(uhdPayload),
      '4K selection should stream bytes from the 2160p NZB');
  } finally {
    pool.close(); await mock.close(); ix.server.close(); store.close();
  }
});

test('pipeline: 4K toggle with no 4K source falls back to the best available instead of failing', async () => {
  // "I tapped 4K and nothing plays": exactResolutionRank=4 disqualifies every non-4K release, so a
  // title with only a 1080p source would throw. The fallback re-ranks without the exact lock.
  const hdPayload = seededPayload(90 * 1024, 63);
  const hd = nzbFor(writeRar4Store([{ name: 'Only.1080p.mkv', data: hdPayload }], { base: 'only-hd' }), 30000, 'only-hd');
  const mock = createMockNntp({ articles: new Map([...hd.articles]) });
  const nntpPort = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port: nntpPort, tls: false }, 4);
  const ix = makeMockIndexer([
    { name: 'No4K.Movie.2024.1080p.WEB-DL.H.264-NTb', size: 6e9, nzb: hd.nzb },
  ]);
  const ixPort = await ix.listen();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  const store = new Store(dir);
  const pipeline = new Pipeline({
    pool: () => pool, verdicts: new VerdictCache(store), mounts: new Map(),
    indexers: () => [{ name: 'mock', url: `http://127.0.0.1:${ixPort}`, apikey: 'k' }],
  });
  try {
    const r = await pipeline.play({ q: 'No4K Movie 2024' },
      { maxResolutionRank: 4, preferResolutionRank: 4, exactResolutionRank: 4 });
    assert.strictEqual(r.candidate.name, 'No4K.Movie.2024.1080p.WEB-DL.H.264-NTb',
      'falls back to the best available 1080p instead of throwing "no playable releases"');
    assert.strictEqual(r.candidate.attributes.resolution, '1080p');
    const chunks = [];
    for await (const c of r.vf.read(0, r.vf.size)) chunks.push(c);
    assert.ok(Buffer.concat(chunks).equals(hdPayload), 'fallback source streams byte-exact');
  } finally {
    pool.close(); await mock.close(); ix.server.close(); store.close();
  }
});

test('pipeline: 1080 toggle with only 4K sources plays the 4K instead of failing', async () => {
  // "I switched 4K → 1080 and Play said no playable": the 1080 search drops the extra 2160p
  // fan-out and caps 4K as over-cap, so a UHD-only title used to throw. Play the 4K.
  const uhdPayload = seededPayload(90 * 1024, 77);
  const uhd = nzbFor(writeRar4Store([{ name: 'Only.2160p.mkv', data: uhdPayload }], { base: 'only-uhd' }), 30000, 'only-uhd');
  const mock = createMockNntp({ articles: new Map([...uhd.articles]) });
  const nntpPort = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port: nntpPort, tls: false }, 4);
  const ix = makeMockIndexer([
    { name: 'OnlyUhd.Movie.2024.2160p.WEB-DL.H.265-FLUX', size: 20e9, nzb: uhd.nzb },
  ]);
  const ixPort = await ix.listen();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  const store = new Store(dir);
  const pipeline = new Pipeline({
    pool: () => pool, verdicts: new VerdictCache(store), mounts: new Map(),
    indexers: () => [{ name: 'mock', url: `http://127.0.0.1:${ixPort}`, apikey: 'k' }],
  });
  try {
    const r = await pipeline.play({ q: 'OnlyUhd Movie 2024' },
      { maxResolutionRank: 3, preferResolutionRank: 3 });
    assert.strictEqual(r.candidate.attributes.resolution, '2160p',
      '1080 toggle must not toast no-playable when only 4K exists');
    const chunks = [];
    for await (const c of r.vf.read(0, r.vf.size)) chunks.push(c);
    assert.ok(Buffer.concat(chunks).equals(uhdPayload), 'fallback 4K source streams byte-exact');
  } finally {
    pool.close(); await mock.close(); ix.server.close(); store.close();
  }
});

test('pipeline: a picked SAMPLE file fails the candidate and auto-advance finds the feature', async () => {
  // Real incident: a sample-only post ("From.S01E01.GERMAN.DL.2160p" — 68MB) mounted its
  // sample.mkv and auto-played as the episode. The indexer DECLARED a big size, so scoring
  // can't catch it — the mount-level name guard must.
  const pay1 = seededPayload(90 * 1024, 33);
  const pay2 = seededPayload(90 * 1024, 44);
  const r1 = nzbFor(writeRar4Store([{ name: 'movie.2024.2160p-grp-sample.mkv', data: pay1 }], { base: 's1' }), 30000, 's1');
  const r2 = nzbFor(writeRar4Store([{ name: 'Movie.mkv', data: pay2 }], { base: 's2' }), 30000, 's2');
  const mock = createMockNntp({ articles: new Map([...r1.articles, ...r2.articles]) });
  const nntpPort = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port: nntpPort, tls: false }, 4);
  const ix = makeMockIndexer([
    // FLUX outranks NTb (trusted-group tier), so the sample post is GUARANTEED first pick;
    // it lies about its size, so only the mount-level name guard can catch it.
    { name: 'Movie.2024.1080p.WEB-DL.H.264-FLUX', size: 7e9, nzb: r1.nzb },
    { name: 'Movie.2024.1080p.WEB-DL.H.264-NTb', size: 7e9, nzb: r2.nzb },
  ]);
  const ixPort = await ix.listen();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  const store = new Store(dir);
  const pipeline = new Pipeline({
    pool: () => pool, verdicts: new VerdictCache(store), mounts: new Map(),
    indexers: () => [{ name: 'mock', url: `http://127.0.0.1:${ixPort}`, apikey: 'k' }],
  });

  try {
    const r = await pipeline.play({ q: 'movie' }, {});
    assert.strictEqual(r.candidate.name, 'Movie.2024.1080p.WEB-DL.H.264-NTb', 'sample post skipped');
    assert.ok(r.attempts.some((a) => /sample/i.test(a.fail)), 'failure names the sample pick');
  } finally {
    // finally: an assertion failure must not leak sockets — a leaked mock server keeps the
    // test runner's event loop alive forever, which reads as a "hung" suite.
    pool.close(); await mock.close(); ix.server.close(); store.close();
  }
});

test('pipeline: stubFeatureReason rejects a tiny file masquerading as a real feature (the 220MB-as-4K bug)', () => {
  // The Mortal Kombat II incident: a ~220MB file auto-played as a "2160p movie" because the indexer's
  // DECLARED size lied past scoring; only a check on the ACTUAL mounted bytes can catch it.
  assert.ok(/stub|incomplete/i.test(stubFeatureReason(220 * 1e6, 'Mortal.Kombat.II.2026.2160p.WEB-DL.DV.HDR-Grp', 8e9)),
    '220MB is rejected when the indexer billed a feature-sized 4K');
  assert.match(stubFeatureReason(220 * 1e6, 'Movie.2024.2160p-Grp', 8e9), /2160p/);
  assert.ok(stubFeatureReason(50 * 1e6, 'Whatever.no.res.tag'), '50MB rejected even with no resolution tag (<80MB floor)');
  assert.strictEqual(stubFeatureReason(180 * 1e6, 'Sintel.2010.4K.DM.x264-EbP', 180e6), '',
    'a real short 4K whose listed size matches the mount is not a stub');
  // Real features pass — and an unknown size is never guessed at.
  assert.strictEqual(stubFeatureReason(8 * 1e9, 'Movie.2024.2160p.WEB-DL-Grp'), '', '8GB 2160p is a real feature');
  assert.strictEqual(stubFeatureReason(600 * 1e6, 'Movie.2024.no.res'), '', '600MB no-res file passes the 80MB floor');
  assert.strictEqual(stubFeatureReason(0, 'Movie.2024.2160p'), '', 'unknown size (0) is not flagged');
});

test('scoring: a short 4K film stays playable so exact-4K does not silently mount 1080p', () => {
  const policy = { maxResolutionRank: 4, preferResolutionRank: 4, exactResolutionRank: 4 };
  const short4k = scoreRelease({ name: 'Sintel.2010.4K.DM.x264-EbP', sizeBytes: 180e6 }, policy);
  assert.ok(short4k.score > -5000, 'Sintel-sized 4K stays above the playable cut');
  assert.ok(short4k.reasons.some((r) => /suspiciously-small-feature/.test(r)),
    '80–300MB 4K is a soft penalty, not a sample disqualify');
  const stub68 = scoreRelease({ name: 'Movie.2024.2160p.WEB-DL-Grp', sizeBytes: 68e6 }, policy);
  assert.ok(stub68.score <= -5000, 'a 68MB 4K sample is still disqualified');
});

test('pipeline: noPlayableError says WHY nothing played — failed indexers by name, or the verdicts on what was found', () => {
  const { noPlayableError, summarizeUnplayable } = require('../server/pipeline');
  // Every indexer down: the owner must read "indexers", not "no releases".
  const allDown = noPlayableError([], [
    { indexer: 'NZBgeek', error: 'NZBgeek: HTTP 429' },
    { indexer: 'DrunkenSlug', error: 'deadline after 2000ms: https://api.drunkenslug.com/api' },
  ], 2);
  assert.strictEqual(allDown.message, 'no playable releases found', 'the message the client and the prepare cache key on is unchanged');
  assert.match(allDown.summary, /Every indexer failed \(2 of 2\)/);
  assert.deepStrictEqual(allDown.attempts.map((a) => a.name), ['NZBgeek', 'DrunkenSlug']);
  assert.match(allDown.attempts[0].fail, /HTTP 429/);
  assert.ok(!/\?/.test(allDown.attempts[1].fail), 'indexer errors never carry a query string (api keys)');
  // One of three indexers down, nothing found.
  const partial = noPlayableError([], [{ indexer: 'NZBgeek', error: 'NZBgeek: HTTP 503' }], 3);
  assert.match(partial.summary, /No releases found; 1 of 3 indexers failed/);
  // Nothing found and nobody failed: usenet simply has nothing.
  const none = noPlayableError([], [], 3);
  assert.match(none.summary, /No releases found on 3 indexers/);
  assert.strictEqual(none.attempts, undefined);
  // Releases found, all dead: the verdicts explain it.
  const found = noPlayableError([
    { name: 'A.2160p.mkv', health: 'missing', score: -100000 },
    { name: 'B.1080p.mkv', health: 'missing', score: -100000 },
    { name: 'C.1080p.mkv', health: 'encrypted', score: -100000 },
    { name: 'D.1080p.mkv', health: 'wrong-runtime', score: -100000 },
    { name: 'E.1080p-sample.mkv', score: -100000 },
  ], [{ indexer: 'NZBgeek', error: 'NZBgeek: HTTP 429' }], 2);
  assert.match(found.summary, /Found 5 releases, none playable \(/);
  assert.match(found.summary, /2 removed\/missing/);
  assert.match(found.summary, /1 password-protected/);
  assert.match(found.summary, /1 wrong runtime/);
  assert.match(found.summary, /1 incomplete\/sample/);
  assert.match(found.summary, /1 indexer also failed/);
  assert.strictEqual(summarizeUnplayable([{ name: 'X.mkv', score: -10 }]), '1 below the quality cap or filtered');
});

test('pipeline: summarizeAttempts turns raw fail reasons into one actionable sentence', () => {
  // Dead-source title (the real Mortal Kombat II 2026 case): removed + encrypted + stub.
  const dead = summarizeAttempts([
    { fail: 'mount: BODY abc: 430 No Such Article' },
    { fail: 'unstreamable: encrypted,headers-encrypted' },
    { fail: 'stub/incomplete: only 220MB for a 2160p release' },
    { fail: 'mount: BODY def: 430 No Such Article' },
  ]);
  assert.match(dead, /No healthy source/i);
  assert.match(dead, /2 removed\/missing/);
  assert.match(dead, /1 password-protected/);
  assert.match(dead, /1 incomplete\/sample/);
  assert.match(dead, /add more indexers/i);

  // Slow-connection title: mostly timeouts => a DIFFERENT, connection-focused headline.
  const slow = summarizeAttempts([
    { fail: 'mount: mount timeout' }, { fail: 'mount: mount timeout' }, { fail: 'health: blocked' },
  ]);
  assert.match(slow, /timing out/i);

  // Unreachable providers (VPN/port/creds) must read as a CONNECTION problem, NOT "removed/missing"
  // — the exact mislabel that sent the owner chasing source rot when nothing could connect.
  const down = summarizeAttempts([
    { fail: 'provider unreachable: no usenet provider could be reached (connection/VPN/port/credentials)' },
    { fail: 'mount: connect ETIMEDOUT 1.2.3.4:563' },
    { fail: 'nzb: fetch-failed' },
  ]);
  assert.match(down, /connection problem/i);
  assert.doesNotMatch(down, /removed\/missing/);
  assert.match(down, /Settings . Providers|VPN/i);

  assert.match(summarizeAttempts([]), /No sources were available/i);

  const packs = summarizeAttempts([
    { fail: 'episode: requested episode S02E01 is not uniquely present in this release' },
    { fail: 'episode: requested episode S02E01 is ambiguous (multiple matching payloads)' },
    { fail: 'provider unreachable: no usenet provider could be reached (connection/VPN/port/credentials)' },
  ]);
  assert.match(packs, /2 didn't contain that episode/);
  assert.doesNotMatch(packs, /\bother\b/);

  // Budget exhaustion with sources still in flight must not read as "removed" or "other".
  const pending = summarizeAttempts([
    { fail: 'pending: walk budget (45s) ran out first — startup gate 3/3 busy, 4 waiting' },
    { fail: 'pending: walk budget (45s) ran out first — startup gate 3/3 busy, 4 waiting' },
    { fail: 'mount: BODY x@y: 430 No Such Article' },
  ]);
  assert.match(pending, /still opening sources when the start budget ran out/);
  assert.match(pending, /2 still loading when time ran out/);
  assert.match(pending, /Press Play again/);
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'pipeline.js'), 'utf8');
  assert.match(src, /for \(const r of results\) \{\s*if \(r\.state !== 'pending'\) continue;[\s\S]{0,200}attempts\.push\(\{ name: r\.candidate\.name, fail: pendingNote \}\);/,
    'a hedged walk that runs out of budget reports every still-pending source instead of an empty attempts list');
});

test('nntp: ProviderPool never opens more than its configured size, even under heavy concurrent load', async () => {
  // The owner's guarantee: "if I set 100 on Newshosting, the app must never open more than 100."
  // Fire far more concurrent fetches than the cap and prove simultaneous connections stay <= size.
  const payload = seededPayload(40 * 1024, 0x31);
  const r = nzbFor(writeRar4Store([{ name: 'cap.mkv', data: payload }], { base: 'cap' }), 30000, 'cap');
  const mock = createMockNntp({ articles: r.articles });
  const port = await mock.listen();
  const SIZE = 3;
  const pool = new ProviderPool({ host: '127.0.0.1', port, tls: false }, SIZE);
  const msgIds = [...r.articles.keys()];
  try {
    let peak = 0;
    const sampler = setInterval(() => { peak = Math.max(peak, pool.conns.length + pool.connecting); }, 2);
    const tasks = [];
    for (let i = 0; i < 30; i++) tasks.push(pool.body(msgIds[i % msgIds.length]).catch(() => null)); // 30 ≫ 3
    await Promise.all(tasks);
    clearInterval(sampler);
    peak = Math.max(peak, pool.conns.length + pool.connecting);
    assert.ok(peak <= SIZE, `pool peaked at ${peak} simultaneous connections for size=${SIZE} — must never exceed the cap`);
  } finally { pool.close(); await mock.close(); }
});

test('nntp: pool stats report per-provider connection usage (host + in-use/open/size) without credentials', async () => {
  const payload = seededPayload(40 * 1024, 0x42);
  const r = nzbFor(writeRar4Store([{ name: 'stat.mkv', data: payload }], { base: 'stat' }), 30000, 'stat');
  const mock = createMockNntp({ articles: r.articles });
  const port = await mock.listen();
  const SIZE = 4;
  const pool = new NntpPool({ host: '127.0.0.1', port, tls: false, user: 'secret-user', pass: 'secret-pass' }, SIZE);
  const msgIds = [...r.articles.keys()];
  try {
    const idle = pool.stats();
    assert.strictEqual(idle.providers.length, 1, 'one provider in the pool');
    assert.strictEqual(idle.providers[0].host, '127.0.0.1', 'stats expose the host label');
    assert.strictEqual(idle.providers[0].size, SIZE, 'stats expose the configured cap');
    assert.strictEqual(idle.inUse, 0, 'nothing in use before any fetch');
    assert.ok(!JSON.stringify(idle).includes('secret'), 'connection stats never leak credentials');

    let peakInUse = 0;
    const sampler = setInterval(() => { peakInUse = Math.max(peakInUse, pool.stats().inUse); }, 2);
    await Promise.all(Array.from({ length: 12 }, (_, i) => pool.body(msgIds[i % msgIds.length]).catch(() => null)));
    clearInterval(sampler);
    assert.ok(peakInUse > 0 && peakInUse <= SIZE, `in-use connections (${peakInUse}) tracked and bounded by the cap`);
    assert.strictEqual(pool.stats().inUse, 0, 'in-use returns to zero once work drains');
  } finally { pool.close(); await mock.close(); }
});

test('nntp: combined stat throws NO_PROVIDER when unreachable (so a down link is not mislabeled "missing")', async () => {
  // 127.0.0.1:1 refuses instantly — stands in for "no provider reachable" (VPN/port/firewall).
  const pool = new NntpPool({ host: '127.0.0.1', port: 1, tls: false }, 2);
  try {
    // Opt-in: callers that need to tell "down" from "article gone" get a throw, not a silent false.
    await assert.rejects(
      () => pool.stat('x@y.test', 'health', { throwIfUnreachable: true }),
      (e) => e.code === 'NO_PROVIDER',
      'unreachable providers reject with NO_PROVIDER',
    );
    // Legacy contract unchanged: without the opt, an unreachable stat still resolves false.
    assert.strictEqual(await pool.stat('x@y.test', 'health'), false, 'default stat stays false (back-compat)');
  } finally { pool.close(); }
});

test('nntp: hedged failover — a slow provider does not hold an article the next provider serves fast', async () => {
  const payload = seededPayload(24 * 1024, 0x51);
  const r = nzbFor(writeRar4Store([{ name: 'hedge.mkv', data: payload }], { base: 'hedge' }), 30000, 'hedge');
  const id = [...r.articles.keys()][0];
  const slow = createMockNntp({ articles: r.articles, latencyMs: 600 }); // provider 0: HAS it, but slow
  const fast = createMockNntp({ articles: r.articles });                 // provider 1: HAS it, instant
  const slowPort = await slow.listen();
  const fastPort = await fast.listen();
  const pool = new NntpPool([
    { host: '127.0.0.1', port: slowPort, tls: false },
    { host: '127.0.0.1', port: fastPort, tls: false },
  ], 2);
  try {
    const t0 = Date.now();
    const body = await pool.body(id, 'playback', { hedgeMs: 80 });
    const ms = Date.now() - t0;
    assert.ok(Buffer.isBuffer(body) && body.length > 0, 'article served');
    assert.ok(fast.connCount() > 0, 'the hedge started the fast secondary provider');
    assert.ok(ms < 500, `served in ${ms}ms via the hedge, not the slow provider's ~600ms+`);
  } finally { pool.close(); await slow.close(); await fast.close(); }
});

test('nntp: hedged failover advances immediately on a 430 (does not wait out the hedge window)', async () => {
  const payload = seededPayload(24 * 1024, 0x52);
  const r = nzbFor(writeRar4Store([{ name: 'miss.mkv', data: payload }], { base: 'miss' }), 30000, 'miss');
  const id = [...r.articles.keys()][0];
  const p0 = createMockNntp({ articles: r.articles }); p0.markMissing(id); // 430 for this id (fast)
  const p1 = createMockNntp({ articles: r.articles });                    // has it
  const port0 = await p0.listen();
  const port1 = await p1.listen();
  const pool = new NntpPool([
    { host: '127.0.0.1', port: port0, tls: false },
    { host: '127.0.0.1', port: port1, tls: false },
  ], 2);
  try {
    const t0 = Date.now();
    const body = await pool.body(id, 'playback', { hedgeMs: 5000 }); // a huge hedge that must NOT be waited on
    const ms = Date.now() - t0;
    assert.ok(Buffer.isBuffer(body) && body.length > 0, 'served by the second provider');
    assert.ok(ms < 2000, `a 430 advanced to the next provider immediately (${ms}ms), not after the 5s hedge`);
  } finally { pool.close(); await p0.close(); await p1.close(); }
});

test('nntp: hedged failover — a copy that fails opts.verify (bad CRC) advances to the next provider, and is never miss-cached', async () => {
  const payload = seededPayload(24 * 1024, 0x54);
  const r = nzbFor(writeRar4Store([{ name: 'crc.mkv', data: payload }], { base: 'crc' }), 30000, 'crc');
  const id = [...r.articles.keys()][0];
  const good = r.articles.get(id);
  const bad = Buffer.from(good); bad[Math.floor(bad.length / 2)] ^= 0x01; // provider 0 serves a damaged copy
  const p0 = createMockNntp({ articles: new Map([[id, bad]]) });
  const p1 = createMockNntp({ articles: r.articles });
  const port0 = await p0.listen();
  const port1 = await p1.listen();
  const pool = new NntpPool([
    { host: '127.0.0.1', port: port0, tls: false },
    { host: '127.0.0.1', port: port1, tls: false },
  ], 2);
  try {
    const seen = [];
    const verify = (raw) => { const ok = raw.equals(good); seen.push(ok); return ok; };
    const body = await pool.body(id, 'playback', { hedgeMs: 5000, verify });
    assert.ok(body.equals(good), 'the clean copy from the second provider is what the caller gets');
    assert.strictEqual(seen[seen.length - 1], true, 'the pool kept asking until a copy verified');
    if (p0.bodyCount(id) > 0) assert.strictEqual(seen[0], false, 'provider 0 answered a damaged copy first and was rejected without waiting out the hedge');
    assert.strictEqual(p1.bodyCount(id), 1, 'the clean provider was asked exactly once');
    assert.ok(!pool.missCache.has(pool.providers[0], id), 'a corrupt copy is not a 430 — never miss-cached');
    // Every provider corrupt → the error says so, so the mount can give the piece up for good.
    const both = new NntpPool([
      { host: '127.0.0.1', port: port0, tls: false },
      { host: '127.0.0.1', port: port0, tls: false },
    ], 2);
    try {
      await assert.rejects(() => both.body(id, 'playback', { verify: () => false }),
        (e) => e.code === 'CORRUPT_ARTICLE' && e.everyProviderDefinitive === true);
      await assert.rejects(() => both.body(id, 'background', { verify: () => false }),
        (e) => e.code === 'CORRUPT_ARTICLE' && e.everyProviderDefinitive === true, 'sequential lanes report the same');
    } finally { both.close(); }
  } finally { pool.close(); await p0.close(); await p1.close(); }
});

test('nntp: "Backup only" account is never dialed while a primary can serve, and takes over when the primaries fail', async () => {
  const payload = seededPayload(24 * 1024, 0x55);
  const r = nzbFor(writeRar4Store([{ name: 'backup.mkv', data: payload }], { base: 'bk' }), 30000, 'bk');
  const id = [...r.articles.keys()][0];
  const primary = createMockNntp({ articles: r.articles, latencyMs: 400 }); // slow but healthy
  const backup = createMockNntp({ articles: r.articles });
  const primaryPort = await primary.listen();
  const backupPort = await backup.listen();
  // The backup is listed FIRST and has the bigger plan: the idle-tie headroom rule alone would dial it.
  const pool = new NntpPool([
    { host: '127.0.0.1', port: backupPort, tls: false, connections: 40, backup: true },
    { host: '127.0.0.1', port: primaryPort, tls: false, connections: 8 },
  ], 8);
  try {
    const ordered = pool._ordered(0);
    assert.strictEqual(ordered[0].opts.port, primaryPort, 'the primary is ordered first no matter the list order or headroom');
    assert.strictEqual(ordered[1].opts.port, backupPort, 'the backup sits behind it as the failover');
    pool.warm(1);
    await new Promise((ok) => setTimeout(ok, 150));
    assert.strictEqual(backup.connCount(), 0, 'the boot login goes to the primary, not the backup');
    // Player lane, tiny hedge: a SLOW primary must not make the pool speculate onto the backup.
    const body = await pool.body(id, 'playback', { hedgeMs: 50 });
    assert.ok(Buffer.isBuffer(body) && body.length > 0, 'served');
    assert.strictEqual(backup.connCount(), 0, 'a slow primary is not a failed primary — the backup stayed cold');
    assert.strictEqual(primary.bodyCount(id), 1, 'the primary served it');
    // A real failure on the primary (430) advances to the backup at once.
    primary.markMissing(id);
    const healed = await pool.body(id, 'playback', { hedgeMs: 5000 });
    assert.ok(healed.equals(body), 'the backup served the piece the primary no longer has');
    assert.strictEqual(backup.bodyCount(id), 1, 'the backup was asked exactly once, after the primary failed');
    // Sequential lanes (read-ahead) walk the same order.
    assert.ok((await pool.body(id, 'readAhead')).equals(body), 'read-ahead fails over to the backup too');
    // Health STAT: primary answers 430, backup 223 → the article is still "present" via the backup.
    assert.strictEqual(await pool.stat(id, 'health'), true, 'a backup copy still counts for health');
  } finally { pool.close(); await primary.close(); await backup.close(); }
});

test('nntp: a backup is preferred over a primary that is dark (connect failure, no line up)', async () => {
  const payload = seededPayload(8 * 1024, 0x56);
  const r = nzbFor(writeRar4Store([{ name: 'dark.mkv', data: payload }], { base: 'dk' }), 30000, 'dk');
  const id = [...r.articles.keys()][0];
  const backup = createMockNntp({ articles: r.articles });
  const backupPort = await backup.listen();
  const pool = new NntpPool([
    { host: '127.0.0.1', port: 1, tls: false, connections: 8 },                       // primary: refuses instantly
    { host: '127.0.0.1', port: backupPort, tls: false, connections: 8, backup: true },
  ], 4);
  try {
    const first = await pool.body(id, 'playback');
    assert.ok(first.length > 0, 'the backup took over when the only primary could not open a line');
    // Now the primary is "down" (connect failure < 60s, no socket): the backup is ordered ahead of it,
    // so the next piece does not wait out the primary's half-open probe.
    const ordered = pool._ordered(0);
    assert.strictEqual(ordered[0].opts.port, backupPort, 'dark primary sinks behind the backup');
    assert.ok(ordered[0].isBackup() && !ordered[1].isBackup(), 'both accounts stay in the walk (a wrong breaker cannot lose an article)');
  } finally { pool.close(); await backup.close(); }
});

test('nntp: an account with no username that answers 480 is skipped for good, not re-dialed every two minutes', async () => {
  const payload = seededPayload(8 * 1024, 0x57);
  const r = nzbFor(writeRar4Store([{ name: 'nologin.mkv', data: payload }], { base: 'nl' }), 30000, 'nl');
  const id = [...r.articles.keys()][0];
  const locked = createMockNntp({ articles: r.articles, requireAuth: true }); // Eweka with no username saved
  const good = createMockNntp({ articles: r.articles });
  const lockedPort = await locked.listen();
  const goodPort = await good.listen();
  // The no-login account has the bigger plan, so the idle-tie rule dials it first.
  const pool = new NntpPool([
    { host: '127.0.0.1', port: lockedPort, tls: false, connections: 40 },
    { host: '127.0.0.1', port: goodPort, tls: false, connections: 8, user: 'u', pass: 'p' },
  ], 8);
  try {
    const first = await pool.body(id, 'playback');
    assert.ok(first.length > 0, 'the piece still plays from the account that has a login');
    const noLogin = pool.providers[0];
    assert.strictEqual(noLogin.noLogin, true, 'the 480 on a line that never sent AUTHINFO marks the account "no login saved"');
    assert.strictEqual(noLogin.authBroken(), true);
    assert.strictEqual(noLogin.stats().noLogin, true, 'Activity can say why it is skipped');
    // The two-minute quiet window ends. Before the fix this is where it was dialed (and 480ed) again.
    noLogin.capHitAt = Date.now() - 10 * 60 * 1000;
    noLogin.authLostAt = [];
    const dialed = locked.connCount();
    for (let i = 0; i < 4; i++) assert.ok((await pool.body(id, 'playback')).equals(first));
    await pool.stat(id, 'health');
    assert.strictEqual(locked.connCount(), dialed, 'no new login on the no-username account after the quiet window');
    assert.strictEqual(pool._ordered(0)[0].opts.port, goodPort, 'the working account leads');
  } finally { pool.close(); await locked.close(); await good.close(); }
});

test('nntp: circuit-breaker half-open probe recovers a provider before the full backoff', async () => {
  const payload = seededPayload(24 * 1024, 0x53);
  const r = nzbFor(writeRar4Store([{ name: 'probe.mkv', data: payload }], { base: 'probe' }), 30000, 'probe');
  const id = [...r.articles.keys()][0];
  const mock = createMockNntp({ articles: r.articles });
  const port = await mock.listen();
  await mock.close(); // the port now REFUSES — the provider trips the breaker on first use
  const pool = new NntpPool([{ host: '127.0.0.1', port, tls: false, reconnectBackoffMs: 60000, reconnectProbeMs: 40 }], 2);
  try {
    await assert.rejects(() => pool.body(id, 'playback'), 'a refused provider fails the body');
    assert.strictEqual(pool.providers[0].down(), true, 'the provider is circuit-broken (down)');
    // Bring the SAME port back up — recovery must not wait out the 60s backoff.
    await new Promise((res, rej) => { mock.server.once('error', rej); mock.server.listen(port, '127.0.0.1', res); });
    await new Promise((res) => setTimeout(res, 60)); // past the 40ms probe throttle, far under the 60s backoff
    const body = await pool.body(id, 'playback');
    assert.ok(Buffer.isBuffer(body) && body.length > 0, 'the half-open probe reconnected and served');
  } finally { pool.close(); await mock.close(); }
});

test('nntp: parked work with no line open re-pumps itself (no zombie queue after a cap hit or a lost line)', async () => {
  // Owner saw Now Watching stuck at "0 open · 24 queued" on one account for hours while nobody
  // watched: the queue had work, no line was open, and nothing ever dialed again because _pump
  // only runs on events (a task finishing, a socket connecting) and none were coming.
  const payload = seededPayload(24 * 1024, 0x54);
  const r = nzbFor(writeRar4Store([{ name: 'park.mkv', data: payload }], { base: 'park' }), 30000, 'park');
  const id = [...r.articles.keys()][0];
  const mock = createMockNntp({ articles: r.articles });
  const port = await mock.listen();
  const pool = new NntpPool([{ host: '127.0.0.1', port, tls: false, reconnectBackoffMs: 60000, reconnectProbeMs: 40 }], 4);
  const p = pool.providers[0];
  const withTimeout = (pr, ms, what) => Promise.race([pr, new Promise((_, rej) => setTimeout(() => rej(new Error(`${what} still parked after ${ms}ms`)), ms))]);
  try {
    // 1) A cap hit closed the last line a moment ago: _ensure is inside the probe throttle, so the
    //    first pump does nothing — and with no more events the STAT used to sit there forever.
    p.capHitAt = Date.now(); p.lastProbeAt = Date.now();
    await withTimeout(pool.stat(id, 'health'), 1500, 'STAT after a cap hit');
    assert.ok(p.conns.length > 0, 'the retry pump dialed a probe line and ran the work');
    // 2) A piece was told to "stay on a live line", then that line went away (idle cull / 480).
    //    With no live socket there is nothing to stay on: it must count as pending and dial.
    for (const c of p.conns) { try { c.close(); } catch {} c.alive = false; }
    p.conns = [];
    p.capHitAt = 0; p.lastProbeAt = 0;
    const parked = new Promise((resolve, reject) => {
      p.queue.push({ fn: (c) => c.stat(id), resolve, reject, priority: 'health', stayOnLive: true });
    });
    p._pump();
    await withTimeout(parked, 1500, 'stayOnLive STAT with no live line');
    assert.strictEqual(p.queue.length, 0, 'nothing left parked');
  } finally { pool.close(); await mock.close(); }

  // 3) Household cap of 1 (nothing playing) and the one warm login sits on account A. Work
  //    routed to account B (a 430 failover, or the idle tie) had no room to open a line and
  //    parked forever. B may hold ONE line while it has work; the sort also stops sending the
  //    next piece to a no-room account while A's login is up.
  const mockA = createMockNntp({ articles: r.articles }); const portA = await mockA.listen();
  const mockB = createMockNntp({ articles: r.articles }); const portB = await mockB.listen();
  const two = new NntpPool([
    { host: '127.0.0.1', port: portA, tls: false, connections: 40 },
    { host: '127.0.0.1', port: portB, tls: false, connections: 60 },
  ], 60);
  const [a, b] = two.providers;
  try {
    two.setPlaybackOpenCap(1);
    a.warm(1);
    await withTimeout(new Promise((res) => { const t = setInterval(() => { if (a.conns.length === 1) { clearInterval(t); res(); } }, 10); }), 1500, 'warm line on A');
    assert.strictEqual(two._ordered()[0], a, 'the account with the login up takes the next piece, not the bigger idle plan');
    assert.strictEqual(b._roomForNewLine(), 0, 'B has no room under the household cap');
    await withTimeout(b.stat(id, 'health'), 1500, 'STAT on the no-room account');
    assert.strictEqual(b.queue.length, 0, 'B ran its work on a floor line');
    await new Promise((res) => setTimeout(res, 50));
    assert.ok(a.conns.length + b.conns.length <= 1,
      `the household is back to one login once the work is done (A ${a.conns.length}, B ${b.conns.length})`);
  } finally { two.close(); await mockA.close(); await mockB.close(); }
});

test('scoring: sample-size stubs and foreign-language dubs sink; duals stay honest fallbacks', () => {
  // The 68MB "2160p" sample post is disqualified outright on its DECLARED size…
  const ranked = rankReleases([
    { name: 'From.S01E01.GERMAN.DL.2160p.WEB.H265-VoDTv', sizeBytes: 68e6 },
    { name: 'FROM.S01E01.1080p.AMZN.WEB-DL.DDP5.1.H.264-FLUX', sizeBytes: 3e9 },
  ], {});
  assert.strictEqual(ranked[0].name.includes('FLUX'), true);
  assert.ok(ranked[1].score < -5000, `sample-size post disqualified (got ${ranked[1].score})`);
  // …while a legit small SD episode is merely "tiny", not dead.
  const sd = rankReleases([{ name: 'Old.Show.S01E01.480p.DVDRip.x264-GRP', sizeBytes: 250e6 }], {});
  assert.ok(sd[0].score > -5000, 'small SD episode stays playable');

  // Language: English-native > foreign DUAL > dubbed-only, even when the dub has more pixels.
  const lang = rankReleases([
    { name: 'Movie.2024.GERMAN.2160p.WEB.H265-DUB', sizeBytes: 12e9 },        // dubbed only
    { name: 'Movie.2024.GERMAN.DL.2160p.WEB.H265-VoDTv', sizeBytes: 12e9 },   // dual (orig audio aboard)
    { name: 'Movie.2024.1080p.WEB-DL.DDP5.1.H.264-FLUX', sizeBytes: 7e9 },    // English-native
  ], {});
  assert.strictEqual(lang[0].name.includes('FLUX'), true, 'English 1080p beats foreign 2160p');
  assert.ok(lang.findIndex((c) => c.name.includes('DL.2160p')) < lang.findIndex((c) => c.name.includes('H265-DUB')),
    'dual ranks above dubbed-only');

  const lang4kPref = rankReleases([
    { name: 'Lioness.S01E01.FRENCH.2160p.WEB.H265-DUB', sizeBytes: 12e9 },
    { name: 'Lioness.S01E01.GERMAN.DL.2160p.WEB.H265-VoDTv', sizeBytes: 12e9 },
    { name: 'Lioness.S01E01.VFF.2160p.WEB.H265-DUB', sizeBytes: 12e9 },
    { name: 'Lioness.S01E01.MULTi.1080p.WEB.H265-FRENCHPACK', sizeBytes: 8e9 },
    { name: 'Lioness.S01E01.1080p.WEB-DL.DDP5.1.H.264-FLUX', sizeBytes: 7e9 },
  ], { originalLanguage: 'en', preferResolutionRank: 4, maxResolutionRank: 4 });
  assert.ok(lang4kPref[0].name.includes('FLUX'),
    'English 1080p still beats preferred-4K French/German/VFF/MULTi');

  const foreignOriginal = rankReleases([
    { name: 'Parasite.2019.KOREAN.1080p.BluRay.x264-GRP', sizeBytes: 9e9 },
    { name: 'Parasite.2019.KOREAN.DL.1080p.BluRay.x264-GRP', sizeBytes: 9e9 },
    { name: 'Parasite.2019.GERMAN.2160p.WEB.H265-DUB', sizeBytes: 12e9 },
  ], { originalLanguage: 'ko', preferredAudioLanguage: 'en' });
  assert.ok(foreignOriginal[0].name.includes('KOREAN.DL.1080p'),
    'foreign-original titles prefer original-language dual/multi-audio when English audio is desired');
  assert.ok(foreignOriginal.findIndex((c) => c.name.includes('KOREAN.1080p')) <
    foreignOriginal.findIndex((c) => c.name.includes('GERMAN.2160p')),
    'original-language release beats unrelated dubbed 4K for non-English originals');

  const foreignWithEnglish = rankReleases([
    { name: 'Parasite.2019.KOREAN.1080p.BluRay.x264-GRP', sizeBytes: 9e9 },
    { name: 'Parasite.2019.ENGLISH.1080p.WEB-DL.H.264-NTb', sizeBytes: 6e9 },
    { name: 'Parasite.2019.GERMAN.2160p.WEB.H265-DUB', sizeBytes: 12e9 },
  ], { originalLanguage: 'ko', preferredAudioLanguage: 'en' });
  assert.ok(foreignWithEnglish[0].name.includes('ENGLISH'),
    'an English dub of a foreign title wins when it exists');

  // Scene names almost never print "English". Untagged WEB-DLs of an English show must
  // count as original audio so Lioness-style AMZN rips are not 80 points behind 7 tagged HEVCs.
  const enPolicy = { originalLanguage: 'en', preferredAudioLanguage: 'en', maxResolutionRank: 3, preferResolutionRank: 3 };
  const untagged = rankReleases([
    { name: 'Lioness.S01E01.1080p.WEB-DL.DDP5.1.English.H.264-FLUX', sizeBytes: 4e9 },
    { name: 'Lioness.S01E01.1080p.WEB-DL.DDP5.1.H.264-FLUX', sizeBytes: 4e9 },
    { name: 'Lioness.S01E01.FRENCH.1080p.WEB.H265-DUB', sizeBytes: 4e9 },
  ], enPolicy);
  const taggedEn = untagged.find((c) => c.name.includes('English'));
  const assumedEn = untagged.find((c) => !c.name.includes('English') && c.name.includes('FLUX'));
  const french = untagged.find((c) => c.name.includes('FRENCH'));
  assert.ok(taggedEn.reasons.some((r) => r.startsWith('preferred-language')),
    'a clean English-only token still gets the preferred-language hint');
  assert.ok(assumedEn.reasons.some((r) => r.startsWith('assumed-original-audio')),
    'untagged English-original WEB-DL is assumed original audio, not language-unknown');
  assert.ok(taggedEn.score > assumedEn.score,
    'printing English still wins the tie against an otherwise identical untagged name');
  assert.ok(assumedEn.score > french.score,
    'untagged English-original still beats a tagged French dub');
  assert.ok(untagged.findIndex((c) => c.name.includes('FLUX') && !c.name.includes('English')) <
    untagged.findIndex((c) => c.name.includes('FRENCH')),
    'the untagged WEB-DL ranks in the English pack, not with foreign dubs');

  // Same names as the Lioness Sources drawer: verified French must stay under English, even
  // when the dub is the only verified WEB and the English rows are BluRay.
  const drawer = rankReleases([
    { name: 'Lioness.S01E01.1080p-NONPLAYER.WEB-DL.H.264-UBWEB', sizeBytes: 1.9e9, health: 'verified' },
    { name: 'Lioness.S01E01.FRENCH.1080p.WEB.H264-RAWLS', sizeBytes: 4.0e9, health: 'verified' },
    { name: 'Lioness.S01E01.FRENCH.720p.WEB.H264-RAWLS', sizeBytes: 2.3e9, health: 'verified' },
    { name: 'Lioness.2023.S01E01.1080p.BluRay.x265.HDR.DDP.5.1.English.GarQ', sizeBytes: 2.7e9 },
    { name: 'Lioness.2023.S01E01.1080p.AMZN.WEB-DL.DDP2.0.H.264-LEEQRI', sizeBytes: 4.7e9 },
  ], enPolicy);
  assert.ok(drawer[0].name.includes('UBWEB') || drawer[0].name.includes('English') || drawer[0].name.includes('LEEQRI'),
    'auto-pick stays an English 2023/untagged file');
  assert.ok(drawer.findIndex((c) => c.name.includes('FRENCH.1080p')) >
    drawer.findIndex((c) => c.name.includes('English') || c.name.includes('LEEQRI')),
    'verified French 1080p stays below English BluRay/WEB-DL');

  const lyingEnglish = scoreRelease(
    { name: 'Lioness.S01E01.FRENCH.English.1080p.WEB.H265-DUB', sizeBytes: 4e9 },
    enPolicy,
  );
  assert.ok(lyingEnglish.reasons.some((r) => r.startsWith('foreign-dub')),
    'FRENCH + English without MULTi is a French dub (English is subs), not preferred-language');
  assert.ok(!lyingEnglish.reasons.some((r) => r.startsWith('preferred-language')),
    'the word English must not override an explicit French audio tag');

  const vffEnglish = scoreRelease(
    { name: 'Lioness.S01E01.VFF.ENGSUB.1080p.WEB.H265-YELLO', sizeBytes: 4e9 },
    enPolicy,
  );
  assert.ok(vffEnglish.reasons.some((r) => r.startsWith('foreign-dub')),
    'VFF + English subs is still a French soundtrack');

  const itaEng = scoreRelease(
    { name: 'Lioness.S01E01.ITA.ENG.1080p.AMZN.WEB-DL.DDP.H.264-MeM', sizeBytes: 4e9 },
    enPolicy,
  );
  const ntb = scoreRelease(
    { name: 'Lioness.S01E01.1080p.AMZN.WEB-DL.DDP5.1.H.264-NTb', sizeBytes: 4e9 },
    enPolicy,
  );
  assert.ok(itaEng.reasons.some((r) => r.startsWith('preferred-dual-audio')),
    'ITA.ENG is dual audio with English aboard, not a clean English WEB-DL');
  assert.ok(ntb.score > itaEng.score,
    'a clean unlabeled English WEB-DL auto-picks ahead of ITA.ENG (first track is often Italian)');

  const koUntagged = scoreRelease(
    { name: 'Parasite.2019.1080p.BluRay.x264-GRP', sizeBytes: 9e9 },
    { originalLanguage: 'ko', preferredAudioLanguage: 'en' },
  );
  assert.ok(koUntagged.reasons.some((r) => r.startsWith('assumed-original-language')),
    'untagged foreign-original is the original soundtrack, not a fake English dub');
  assert.ok(!koUntagged.reasons.some((r) => r.startsWith('assumed-original-audio')),
    'Korean-original untagged must not get the English-original audio bonus');
});

test('store: a failing flush never throws and retries once the disk recovers', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  const s = new Store(dir);
  s.write('t', { a: 1 });
  const realDir = s.dir;
  s.dir = path.join(realDir, 'does', 'not', 'exist'); // both write paths will fail
  assert.doesNotThrow(() => s.flush(), 'flush failure must not propagate (it once crashed prod)');
  assert.ok(s.dirty.has('t'), 'table stays dirty for retry');
  s.dir = realDir;
  s.flush();
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(realDir, 't.json'), 'utf8')), { a: 1 });
  s.close();
});

test('store: the debounced background flush is async, atomic, and leaves no tmp litter', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  const s = new Store(dir);
  s.write('bg', { hello: 'world' });
  // No explicit flush(): the 50ms debounce must land the write via the ASYNC path (the sync
  // whole-table writeFileSync on the event loop was stalling Range/NNTP serving under load).
  const file = path.join(dir, 'bg.json');
  let ok = false;
  for (let i = 0; i < 40 && !ok; i++) {
    await new Promise((r) => setTimeout(r, 50));
    try { ok = JSON.parse(fs.readFileSync(file, 'utf8')).hello === 'world'; } catch {}
  }
  assert.ok(ok, 'debounced write reached disk without an explicit flush');
  assert.deepStrictEqual(fs.readdirSync(dir).filter((f) => /\.tmp/.test(f)), [], 'no tmp files left behind');
  // Unique tmp names per write: overlapping sync+async flushes of the same table must never share
  // a tmp file (a shared name lets one writer's fd keep writing into the just-renamed live file).
  assert.notStrictEqual(s._tmpFile('x'), s._tmpFile('x'));
  s.close();
});

test('store: a failed atomic rename still removes the tmp file and boot scrubs leftovers', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  fs.writeFileSync(path.join(dir, 'watch.json.tmp99'), '{"stale":true}');
  const s = new Store(dir);
  assert.ok(!fs.existsSync(path.join(dir, 'watch.json.tmp99')), 'boot must delete leftover table.json.tmpN files');
  const orig = fs.renameSync;
  fs.renameSync = () => { const err = new Error('locked'); err.code = 'EPERM'; throw err; };
  try {
    s.write('watch', { x: 1 });
    s.flush();
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'watch.json'), 'utf8')), { x: 1 });
    assert.deepStrictEqual(fs.readdirSync(dir).filter((f) => /\.tmp/.test(f)), [], 'fallback write must not leave tmp litter');
  } finally {
    fs.renameSync = orig;
    s.close();
  }
});

test('boot: orphan ffmpeg temp dirs and thumb files are removed, live caches are not', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  fs.mkdirSync(path.join(dir, 'triboon-hls-dead1'));
  fs.mkdirSync(path.join(dir, 'triboon-subsync-dead2'));
  fs.writeFileSync(path.join(dir, 'triboon-thumb-x.jpg'), 'x');
  fs.writeFileSync(path.join(dir, 'triboon-ytc-dead.txt'), 'y');
  fs.writeFileSync(path.join(dir, 'watch.json'), '{"keep":true}');
  fs.mkdirSync(path.join(dir, 'other-app-temp'));
  assert.strictEqual(scrubOrphanTempDirs(dir), 4);
  assert.ok(!fs.existsSync(path.join(dir, 'triboon-hls-dead1')));
  assert.ok(!fs.existsSync(path.join(dir, 'triboon-subsync-dead2')));
  assert.ok(!fs.existsSync(path.join(dir, 'triboon-thumb-x.jpg')));
  assert.ok(!fs.existsSync(path.join(dir, 'triboon-ytc-dead.txt')));
  assert.ok(fs.existsSync(path.join(dir, 'watch.json')), 'persistent /data files must survive boot tidy');
  assert.ok(fs.existsSync(path.join(dir, 'other-app-temp')), 'unrelated temp folders are left alone');
});

test('store: flushIntervals throttle only the background path — explicit flush() stays durable', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  const s = new Store(dir);
  s.flushIntervals = { hot: 60000 };
  const file = path.join(dir, 'hot.json');
  s.write('hot', { v: 1 });
  s.flush(); // explicit: writes immediately AND stamps the last-flush time
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { v: 1 });
  s.write('hot', { v: 2 });
  await new Promise((r) => setTimeout(r, 400)); // way past the 50ms debounce
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { v: 1 },
    'background flush defers a hot table inside its interval (this is the event-loop protection)');
  assert.ok(s.dirty.has('hot'), 'the deferred table stays dirty');
  s.flush(); // durability on demand ignores the interval
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { v: 2 });
  s.close();
});

test('verdict cache: pruning is lazy (every ~50 writes), not a full-table scan per write', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  const store = new Store(dir);
  store.write('verdicts', { 'nzb:expired-old': { verdict: 'missing', checkedAt: Date.now() - 60000 } });
  const vc = new VerdictCache(store, 5000); // 5s TTL → the seeded entry is long expired
  vc.set('nzb:fresh-1', 'verified');
  const all = () => store.read('verdicts', {});
  assert.ok(all()['nzb:expired-old'], 'one write does NOT trigger the full-table prune (lazy)');
  assert.strictEqual(vc.get('nzb:expired-old'), null, 'reads still TTL-filter expired entries');
  for (let i = 2; i <= 50; i++) vc.set(`nzb:fresh-${i}`, 'verified');
  assert.strictEqual(all()['nzb:expired-old'], undefined, 'the 50th write sweeps expired entries');
  assert.ok(all()['nzb:fresh-50'], 'fresh verdicts survive the sweep');
  store.close();
});

test('store: data directory is owner-only on POSIX filesystems', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  const s = new Store(dir);
  try {
    if (process.platform !== 'win32') {
      assert.strictEqual(fs.statSync(dir).mode & 0o777, 0o700);
    }
  } finally {
    s.close();
  }
});

test('store: atomic persistence round-trip and verdict TTL', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  const s1 = new Store(dir);
  s1.write('users', { admin: { name: 'a' } });
  s1.flush();
  const s2 = new Store(dir);
  assert.deepStrictEqual(s2.read('users'), { admin: { name: 'a' } });

  const vc = new VerdictCache(s2, 50);
  vc.set('k1', 'verified', { streamClass: 'store' });
  assert.strictEqual(vc.get('k1').verdict, 'verified');
  return new Promise((r) => setTimeout(() => {
    assert.strictEqual(vc.get('k1'), null, 'verdict expired after TTL');
    s1.close(); s2.close(); r();
  }, 80));
});

test('verdict cache: NZB keys are sanitized hashes and legacy secret URLs are scrubbed', () => {
  const a = nzbVerdictKey('https://api.nzbgeek.info/api?t=get&id=abc&apikey=secret-one');
  const b = nzbVerdictKey('https://api.nzbgeek.info/api?apikey=secret-two&id=abc&t=get');
  assert.strictEqual(a, b, 'API key differences do not affect the stable verdict key');
  assert.ok(a.startsWith('nzb:'), 'verdict key is namespaced');
  assert.ok(!a.includes('secret'), 'secret is not present in the key');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  const store = new Store(dir);
  store.write('verdicts', {
    'https://api.nzbgeek.info/api?t=get&id=abc&apikey=secret-one': { verdict: 'missing', checkedAt: Date.now() },
    'nzb:already-safe': { verdict: 'verified', checkedAt: Date.now() },
    'nzb:old-unmappable': { verdict: 'unstreamable', detail: { streamClass: 'unmappable', tags: ['unmappable'] }, checkedAt: Date.now() },
    'nzb:still-7z': { verdict: 'unstreamable', detail: { streamClass: 'unsupported', tags: ['unsupported-container'] }, checkedAt: Date.now() },
  });
  store.flush();
  const verdicts = new VerdictCache(store);
  store.flush();
  const raw = JSON.stringify(store.read('verdicts', {}));
  assert.ok(!raw.includes('secret-one'), 'legacy URL key with API key is removed');
  assert.strictEqual(verdicts.get('nzb:already-safe').verdict, 'verified', 'safe key survives scrub');
  assert.strictEqual(verdicts.get('nzb:old-unmappable'), null,
    'pre-deobfuscation "unmappable" verdicts are forgotten at boot so healthy reposts are retried immediately');
  assert.strictEqual(verdicts.get('nzb:still-7z').verdict, 'unstreamable', 'a 7z verdict is still true and stays');
  store.close();
});

test('pipeline: dead-release fingerprint matches the same post across indexer URLs', () => {
  const a = {
    sizeBytes: 5e9, poster: 'alice@usenet.test', pubDate: '1700000000',
    nzbUrl: 'http://ix-a/get?id=1', name: 'Movie.2024.1080p-ONE',
  };
  const b = {
    sizeBytes: 5e9, poster: 'alice@usenet.test', pubDate: '1700000000',
    nzbUrl: 'http://ix-b/get?id=2', name: 'Movie.2024.1080p-TWO',
  };
  assert.strictEqual(releaseFingerprint(a), releaseFingerprint(b));
  assert.ok(releaseFingerprint(a).startsWith('fp:'));
  assert.strictEqual(releaseFingerprint({ sizeBytes: 5e9, poster: 't' }), null,
    'fixture-style posters without @ do not fingerprint');
});

test('newznab: poster and usenetdate attrs are parsed for fingerprints', () => {
  const xml = rssFor([{
    name: 'Movie.2024.1080p', url: 'http://x/a.nzb', size: 4e9,
    poster: 'bob@usenet.test', usenetDate: '1700000000',
  }]);
  const parsed = parseNewznabRss(xml, 'ix');
  assert.strictEqual(parsed[0].poster, 'bob@usenet.test');
  assert.strictEqual(parsed[0].usenetDate, '1700000000');
  assert.ok(releaseFingerprint(parsed[0]));
});

test('pipeline: a known-dead fingerprint skips the same post on a second indexer URL', async () => {
  const dead = nzbFor([{ name: 'Movie.mkv', data: seededPayload(50 * 1024, 1) }], 30000, 'fpdead', 'alice@usenet.test');
  const twin = nzbFor([{ name: 'Movie.mkv', data: seededPayload(50 * 1024, 2) }], 30000, 'fptwin', 'alice@usenet.test');
  const mock = createMockNntp({ articles: new Map() });
  const nntpPort = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port: nntpPort, tls: false }, 2);
  const ix = makeMockIndexer([
    { name: 'Movie.2024.1080p.WEB-DL.H.264-ONE', size: 5e9, nzb: dead.nzb, poster: 'alice@usenet.test' },
    { name: 'Movie.2024.1080p.WEB-DL.H.264-TWO', size: 5e9, nzb: twin.nzb, poster: 'alice@usenet.test' },
  ]);
  const ixPort = await ix.listen();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  const store = new Store(dir);
  const verdicts = new VerdictCache(store);
  const pipeline = new Pipeline({
    pool: () => pool, verdicts, mounts: new Map(),
    indexers: () => [{ name: 'mock', url: `http://127.0.0.1:${ixPort}`, apikey: 'k' }],
  });
  let playErr;
  try {
    await pipeline.play({ q: 'movie' }, { maxResolutionRank: 3 });
  } catch (e) { playErr = e; }
  assert.ok(playErr, 'both copies of the dead post fail');
  assert.ok((playErr.attempts || []).some((a) => /same usenet post already known dead/.test(a.fail)),
    JSON.stringify(playErr.attempts));
  const keys = Object.keys(store.read('verdicts', {}));
  assert.ok(keys.some((k) => k.startsWith('fp:')), 'missing verdict also stored under the fingerprint');
  pool.close(); await mock.close(); ix.server.close(); store.close();
});

test('pipeline: cheap missing-article probe skips stale NZBs past the old four-source cap', async () => {
  const goodPayload = seededPayload(100 * 1024, 0x5ca1e);
  const dead = Array.from({ length: 5 }, (_, i) =>
    nzbFor([{ name: `Dead${i}.mkv`, data: seededPayload(50 * 1024, i + 1) }], 30000, `dead${i}`));
  const good = nzbFor(writeRar4Store([{ name: 'Movie.mkv', data: goodPayload }], { base: 'good-after-dead' }), 30000, 'good-after-dead');

  const mock = createMockNntp({ articles: new Map([...good.articles]) });
  const nntpPort = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port: nntpPort, tls: false }, 4);
  const ix = makeMockIndexer([
    ...dead.map((d, i) => ({ name: `Movie.2024.1080p.WEB-DL.H.264-DEAD${i}`, size: 5e9, nzb: d.nzb })),
    { name: 'Movie.2024.1080p.WEB-DL.H.264-GOOD', size: 5e9, nzb: good.nzb },
  ]);
  const ixPort = await ix.listen();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  const store = new Store(dir);
  const verdicts = new VerdictCache(store);
  const pipeline = new Pipeline({
    pool: () => pool, verdicts, mounts: new Map(),
    indexers: () => [{ name: 'mock', url: `http://127.0.0.1:${ixPort}`, apikey: 'secret-indexer-key' }],
  });

  const started = Date.now();
  const r = await pipeline.play({ q: 'movie' }, { maxResolutionRank: 3 });
  assert.strictEqual(r.candidate.name, 'Movie.2024.1080p.WEB-DL.H.264-GOOD');
  assert.strictEqual(r.attempts.length, 5, 'five stale sources were skipped before the good one');
  assert.ok(r.attempts.every((a) => /^missing:/.test(a.fail)), JSON.stringify(r.attempts));
  assert.ok(Date.now() - started < 5000, 'missing sources are skipped by STAT, not slow BODY mounts');
  const keys = Object.keys(store.read('verdicts', {}));
  assert.ok(keys.every((k) => /^(nzb:|t:|fp:)/.test(k)), 'verdict keys do not persist raw NZB URLs');
  assert.ok(!JSON.stringify(store.read('verdicts', {})).includes('secret-indexer-key'), 'verdict cache does not persist indexer secrets');

  pool.close(); await mock.close(); ix.server.close(); store.close();
});

test('pipeline: slow first-article probe does not reject an otherwise playable source', async () => {
  const payload = seededPayload(90 * 1024, 0x51a0);
  const good = nzbFor([{ name: 'Movie.mkv', data: payload }], 200000, 'slow-probe');

  // Simulate a healthy provider that answers just after the cheap 800ms startup STAT budget.
  // The probe is only an optimization; timeout must continue into the real mount path.
  const mock = createMockNntp({ articles: new Map([...good.articles]), latencyMs: 950 });
  const nntpPort = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port: nntpPort, tls: false }, 4);
  const ix = makeMockIndexer([
    { name: 'Movie.2024.1080p.WEB-DL.H.264-SLOWPROBE', size: 5e9, nzb: good.nzb },
  ]);
  const ixPort = await ix.listen();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  const store = new Store(dir);
  const verdicts = new VerdictCache(store);
  const pipeline = new Pipeline({
    pool: () => pool, verdicts, mounts: new Map(),
    indexers: () => [{ name: 'mock', url: `http://127.0.0.1:${ixPort}`, apikey: 'secret-indexer-key' }],
  });

  const r = await pipeline.play({ q: 'movie' }, { maxResolutionRank: 3 });
  assert.strictEqual(r.candidate.name, 'Movie.2024.1080p.WEB-DL.H.264-SLOWPROBE');
  assert.deepStrictEqual(r.attempts, [], 'slow STAT preflight is not a candidate failure');
  const verdictJson = JSON.stringify(store.read('verdicts', {}));
  assert.ok(!verdictJson.includes('probe-timeout'), 'slow preflight does not poison the verdict cache');

  pool.close(); await mock.close(); ix.server.close(); store.close();
});

test('pipeline: a clean STAT never erases a playback failure, and repeats stay a demotion (never a house-wide block)', () => {
  const store = new Map();
  const verdicts = {
    get: (k) => store.get(k) || null,
    set: (k, verdict, detail) => store.set(k, { verdict, detail, checkedAt: Date.now() }),
  };
  const pipeline = new Pipeline({ pool: () => null, verdicts, mounts: new Map(), performance: () => ({}) });
  const cand = { nzbUrl: 'http://indexer.test/getnzb/abc', name: 'The.Good.Doctor.S02E15.1080p.WEB-DL-FLUX' };
  pipeline._recordPlaybackFailed(cand, { episodeScoped: true });
  const key = [...store.keys()][0];
  assert.strictEqual(store.get(key).verdict, 'playback-failed', 'first failure demotes');
  pipeline._recordVerdict(cand, 'verified', {});
  assert.strictEqual(store.get(key).verdict, 'playback-failed', 'the next clean mount does not erase it');
  pipeline._recordPlaybackFailed(cand, { episodeScoped: true });
  assert.strictEqual(store.get(key).verdict, 'playback-failed',
    'a second client-reported failure is still only a demotion: one weak Wi-Fi or throttled line must not block a season pack house-wide for 6h');
  assert.strictEqual(store.get(key).detail.count, 2, 'but the repeat is counted for diagnostics');
  pipeline._recordVerdict(cand, 'verified', {});
  assert.strictEqual(store.get(key).verdict, 'playback-failed', 'and a clean STAT does not revive it');
});

test('scoring: plain WEB, upscales and DDP5.1 are read correctly, and a title word is not a source', () => {
  const { scoreRelease } = require('../server/scoring');
  const score = (name, sizeBytes = 3e9) => scoreRelease({ name, sizeBytes }, {}).score;
  assert.ok(score('Show.S01E01.1080p.WEB.h264-ETHEL') > score('Movie.2020.720p.HDTV.x264'),
    'a scene .WEB. 1080p beats a 720p HDTV (it scored 165 vs 175 while WEB was unrecognised)');
  assert.ok(score('Show.S01E01.1080p.WEB.h264-ETHEL') < score('Show.S01E01.1080p.WEB-DL.H.264-ETHEL'),
    'WEB-DL stays above plain WEB');
  assert.ok(score("Charlotte's.Web.2006.DVDRip.XviD") <= 60, "a title word 'Web' never upgrades a DVDRip");
  assert.ok(score('Movie.2020.2160p.AI.UPSCALED.WEB-DL.x265', 8e9) < score('Movie.2020.2160p.WEB-DL.x265', 8e9) - 100,
    'UPSCALED is penalised (the old pattern could not match it)');
  assert.strictEqual(score('Movie.2020.1080p.WEB-DL.DDP5.1.H.264-NTb'), score('Movie.2020.1080p.WEB-DL.DDP.5.1.H.264-NTb'),
    'DDP5.1 and DDP.5.1 earn the same audio bonus');
});

test('search: a multi-episode file is accepted for each episode it contains', () => {
  const { releaseMatches, parseWantedTitle } = require('../server/pipeline');
  const e2 = parseWantedTitle('Show S01E02');
  assert.strictEqual(releaseMatches('Show.S01E01E02.720p.HDTV.x264-GRP', e2), true, 'S01E01E02 contains E02');
  assert.strictEqual(releaseMatches('Show.S01E01E02E03.720p.HDTV.x264-GRP', e2), true, 'so does S01E01E02E03');
  assert.strictEqual(releaseMatches('Show.S01E01E02.720p.HDTV.x264-GRP', parseWantedTitle('Show S01E05')), false,
    'but it is not episode 5');
});

test('search: a result that is missing an indexer answer is retried after a minute, not served for two hours', () => {
  const pipeline = new Pipeline({ pool: () => null, verdicts: { get: () => null, set: () => {} }, mounts: new Map(), performance: () => ({}) });
  const twoHours = 2 * 60 * 60 * 1000;
  const rows = [{ name: 'Movie.2020.1080p.WEB-DL-GRP', nzbUrl: 'http://ix/1' }];
  pipeline._rememberSearchHit('whole', { at: Date.now() - 5 * 60 * 1000, results: rows, errors: [] });
  pipeline._rememberSearchHit('thin', { at: Date.now() - 5 * 60 * 1000, results: rows, errors: [{ indexer: 'B', error: 'timeout' }], partial: true });
  assert.ok(pipeline._getFreshSearchHit('whole', twoHours), 'a complete fan-out stays fresh for the evening');
  assert.strictEqual(pipeline._getFreshSearchHit('thin', twoHours), null, 'one that lost an indexer is searched again after a minute');
  pipeline._rememberSearchHit('thin2', { at: Date.now() - 10 * 1000, results: rows, errors: [{ indexer: 'B' }], partial: true });
  assert.ok(pipeline._getFreshSearchHit('thin2', twoHours), 'but a seconds-old partial hit is still reused');
});

test('search: the yearless query drops only the wanted year, never a number that is part of the title', () => {
  const { yearlessSearchQuery } = require('../server/pipeline');
  assert.strictEqual(yearlessSearchQuery('Blade Runner 2049 2017', { year: 2017 }), 'Blade Runner 2049');
  assert.strictEqual(yearlessSearchQuery('1917 2019', { year: 2019 }), '1917');
  assert.strictEqual(yearlessSearchQuery('2001 A Space Odyssey 1968', { year: 1968 }), '2001 A Space Odyssey');
  assert.strictEqual(yearlessSearchQuery('Dune 2021', { year: 2021 }), 'Dune');
  assert.strictEqual(yearlessSearchQuery('Heat', { year: 1995 }), '', 'nothing to drop');
});

test('pipeline: with only a saved speed test, a realistic 4K still gets a bounded number of sockets', () => {
  const { autoStreamCap, streamNeedMbps } = require('../server/pipeline');
  const uhd = { size: 9e9, _releaseName: 'Show.2160p.WEB-DL', _tracks: { duration: 2520 } };
  const need = streamNeedMbps(uhd);
  const cap = autoStreamCap(uhd, { measuredMbpsPerConn: 28 });
  assert.ok(need > 50 && need < 80, `a 9 GB 42-minute 4K needs ~${Math.round(need)} Mbps`);
  assert.ok(cap >= 6 && cap <= 8, `saved-test-only sizing gives ${cap} sockets (need x1.5 over a derated 14 Mbps), not a pile and not 4`);
});

test('search: only transient indexer errors make a result short-lived; a bad key or quota does not', () => {
  const { isTransientSearchError } = require('../server/pipeline');
  assert.strictEqual(isTransientSearchError('timeout after 2000ms'), true);
  assert.strictEqual(isTransientSearchError({ indexer: 'A', error: 'connect ECONNRESET' }), true);
  assert.strictEqual(isTransientSearchError({ indexer: 'A', error: 'HTTP 503' }), true);
  assert.strictEqual(isTransientSearchError({ indexer: 'A', error: 'Incorrect user credentials (api key)' }), false);
  assert.strictEqual(isTransientSearchError({ indexer: 'A', error: 'daily API limit reached' }), false);
});

test('search: a glued multi-episode name is a LIST, a spaced one is a range; and WEB never beats a cam tag', () => {
  const { releaseMatches, parseWantedTitle } = require('../server/pipeline');
  const { scoreRelease } = require('../server/scoring');
  assert.strictEqual(releaseMatches('Show.S01E01E03.720p.HDTV.x264-GRP', parseWantedTitle('Show S01E02')), false, 'E01E03 is not E02');
  assert.strictEqual(releaseMatches('Show.S01E01E03.720p.HDTV.x264-GRP', parseWantedTitle('Show S01E03')), true);
  assert.strictEqual(releaseMatches('Show.S01E01-E08.720p.HDTV.x264-GRP', parseWantedTitle('Show S01E04')), true, 'a hyphen range covers E04');
  const sc = (name) => scoreRelease({ name, sizeBytes: 3e9 }, {}).score;
  assert.ok(sc('The.Web.2024.HDCAM') < -5000, 'a title word Web next to a cam tag stays a cam');
  assert.ok(sc('Show.S01E01.1080p.WEB.h264-ETHEL') > 200, 'but a scene .WEB. release is still a WEB source');
});

test('pipeline: a switch caused by repeated stalls moves on without demoting the release; a real failure still demotes', async () => {
  const store = new Map();
  const verdicts = { get: (k) => store.get(k) || null, set: (k, verdict, detail) => store.set(k, { verdict, detail, checkedAt: Date.now() }) };
  const pipeline = new Pipeline({ pool: () => null, verdicts, mounts: new Map(), performance: () => ({}) });
  pipeline._advance = async () => ({ ok: true });
  pipeline._clearTitleStandby = () => {};
  const cand = { nzbUrl: 'http://ix/getnzb/1', name: 'Movie.2020.1080p.WEB-DL-GRP', pickKey: 'k1' };
  pipeline.sessions.set('s1', { id: 's1', activeCandidate: cand, query: {}, policy: {} });
  await pipeline.advance('s1', { cause: 'stall-repeat' });
  assert.strictEqual(store.size, 0, 'repeated stalls may be the viewer’s own line: no verdict for anyone else');
  assert.strictEqual(pipeline.sessions.get('s1').activeCandidate, null, 'but this session still moves past the source');
  pipeline.sessions.set('s2', { id: 's2', activeCandidate: cand, query: {}, policy: {} });
  await pipeline.advance('s2', {});
  assert.ok([...store.values()].some((v) => v.verdict === 'playback-failed'), 'an advance without the stall cause (old clients, content errors) still demotes');
});

test('pipeline: a file that died is not picked again for that title (backup, prepared copy, next Play) unless nothing else is left', async () => {
  const store = new Map();
  const verdicts = { get: (k) => store.get(k) || null, set: (k, verdict, detail) => store.set(k, { verdict, detail, checkedAt: Date.now() }) };
  const mounts = new Map();
  const pipeline = new Pipeline({ pool: () => null, verdicts, mounts, performance: () => ({}) });
  const query = { q: 'Show S06E24', season: 6, ep: 24 };
  const dead = { nzbUrl: 'http://ix/getnzb/1', name: 'Show.S06E26.EXTENDED.1080p.WEB-DL.DDP5.1.H.264-GRP', pickKey: 'k1', score: 300 };
  const other = { nzbUrl: 'http://ix/getnzb/2', name: 'Show.S06E26.1080p.AMZN.WEB-DL.DDP5.1.H.264-OTH', pickKey: 'k2', score: 250 };
  const third = { nzbUrl: 'http://ix/getnzb/3', name: 'Show.S06E26.720p.WEB-DL-THR', pickKey: 'k3', score: 100 };
  // The dead file is the title's prepared copy too, as in the log (prepare ready → joined prepared).
  const vf = { id: 'm1', streamable: true };
  mounts.set('m1', vf);
  pipeline._rememberTitlePrepared(query, {}, vf, dead);
  let walked = null;
  pipeline._advance = async (session) => { walked = session.candidates.slice(session.cursor).map((c) => c.pickKey); return { ok: true }; };
  const armed = [];
  pipeline._tryCandidate = (c) => { armed.push(c.pickKey); return new Promise(() => {}); };
  // The same release name from a second indexer sits ahead of the cursor, as in the log's 60-copy list.
  const twin = { ...dead, nzbUrl: 'http://ix2/getnzb/1', pickKey: 'k1b' };
  pipeline.sessions.set('s1', { id: 's1', activeCandidate: dead, currentMountId: 'm1', candidates: [dead, twin, other, third], cursor: 1, query, policy: {}, history: [] });
  await pipeline.advance('s1', { cause: 'stall-repeat', reason: 'failed at 0s: ERROR_CODE_TIMEOUT' });
  assert.strictEqual(store.size, 0, 'a stall-caused switch still leaves the release reputation alone for everyone else');
  assert.deepStrictEqual(walked, ['k2', 'k3', 'k1b'], 'the walk tries every other copy first; another copy of the dead file only as the last one left');
  assert.strictEqual(pipeline._preparedForPlay(query, {}), null, 'the next Play does not join the dead file through the prepared copy');
  assert.deepStrictEqual(pipeline._playableCandidates([dead, other, third], query).map((c) => c.pickKey), ['k2', 'k3', 'k1'],
    'a fresh search for the same title ranks the dead file last');
  pipeline._armStandby(query, {}, {}, [dead, other, third], 'k2', 0, other);
  assert.deepStrictEqual(armed, ['k3'], 'the backup for the new copy is not the file that just died');
  assert.strictEqual(pipeline._pickStandbyCandidate([dead, other], 'k2', other, (c) => pipeline._diedForTitle(query, c)).pickKey, 'k1',
    'when the dead file is the only other copy it can still be the backup');
  assert.deepStrictEqual(pipeline._playableCandidates([dead, other], { q: 'Show S06E25', season: 6, ep: 25 }).map((c) => c.pickKey), ['k1', 'k2'],
    'another title keeps its own order');
});


test('pipeline: a file the byte check proved damaged is never the backup, even as the only other copy, and an armed backup of it is dropped', async () => {
  const pipeline = new Pipeline({ pool: () => null, verdicts: { get: () => null, set: () => {} }, mounts: new Map(), performance: () => ({}) });
  const query = { q: 'Show S04E04', season: 4, ep: 4 };
  const broken = { nzbUrl: 'http://ix/getnzb/1', name: 'Show.S04E04.2160p.AMZN.WEB-DL.DDP5.1.H.265-GRP', pickKey: 'k1', score: 300 };
  const next = { nzbUrl: 'http://ix/getnzb/2', name: 'Show.S04E04.2160p.WEB.H265-OTH', pickKey: 'k2', score: 250 };
  const died = (c) => pipeline._diedForTitle(query, c);
  pipeline._noteDiedForTitle(query, broken);
  assert.strictEqual(pipeline._pickStandbyCandidate([broken, next], 'k2', next, died).pickKey, 'k1',
    'a file that only died may still be the last backup');
  // The backup was already armed before the byte check finished (the log: warming at 09:17:45, verdict at 09:17:45).
  const vf = { id: 'm9', streamable: true };
  pipeline.mounts.set('m9', vf);
  pipeline._rememberTitleStandby(query, {}, vf, broken);
  const session = { id: 's1', query, policy: {}, standby: { vf, candidate: broken } };
  pipeline.sessions.set('s1', session);
  pipeline._onByteCheckVerdict(query, {}, broken, { fault: 'file', text: 'FILE damaged: …' });
  assert.strictEqual(pipeline._pickStandbyCandidate([broken, next], 'k2', next, died), null,
    'once the byte check proves the file damaged it is never the backup');
  assert.strictEqual(pipeline._findTitleStandby(query, {}), null, 'the backup already armed on it is dropped');
  assert.strictEqual(session.standby, null, 'and the playing session no longer holds it');
  assert.deepStrictEqual(pipeline._playableCandidates([broken, next], query).map((c) => c.pickKey), ['k2', 'k1'],
    'the walk still ranks it last (it plays up to the damage)');
  const other = { q: 'Show S04E05', season: 4, ep: 5 };
  pipeline._onByteCheckVerdict(other, {}, next, { fault: 'triboon', text: 'TRIBOON likely' });
  assert.strictEqual(pipeline._diedForTitle(other, next), false, 'a verdict that blames Triboon marks nothing');
});

test('pipeline: a backup still warming when the byte check proves its file damaged is not kept, and the dead file stops being the title\'s prepared copy', async () => {
  const pipeline = new Pipeline({ pool: () => null, verdicts: { get: () => null, set: () => {} }, mounts: new Map(), performance: () => ({}) });
  const query = { q: 'Show S04E04', season: 4, ep: 4 };
  const broken = { nzbUrl: 'http://ix/getnzb/1', name: 'Show.S04E04.2160p.AMZN.WEB-DL.DDP5.1.H.265-GRP', pickKey: 'k1', score: 300 };
  const next = { nzbUrl: 'http://ix/getnzb/2', name: 'Show.S04E04.2160p.WEB.H265-OTH', pickKey: 'k2', score: 250 };
  // The dead file only died, so it is the last backup left; its mount finishes after the verdict.
  pipeline._noteDiedForTitle(query, broken);
  let finish;
  pipeline._tryCandidate = () => new Promise((r) => { finish = r; });
  pipeline._startPlaybackWarmup = () => {};
  pipeline._armStandby(query, {}, {}, [broken, next], 'k2', 0, next);
  pipeline._onByteCheckVerdict(query, {}, broken, { fault: 'file', text: 'FILE damaged' });
  finish({ vf: { id: 'm7', streamable: true } });
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(pipeline._findTitleStandby(query, {}), null, 'a warm-up that lands after the verdict is not kept as the backup');

  // The prepared record pointed at the file that died: advance drops it, so prepare warms another copy.
  const vf = { id: 'm1', streamable: true };
  pipeline.mounts.set('m1', vf);
  const q2 = { q: 'Show S06E24', season: 6, ep: 24 };
  const dead = { nzbUrl: 'http://ix/getnzb/9', name: 'Show.S06E26.1080p.WEB-DL-GRP', pickKey: 'k9', score: 300 };
  pipeline._rememberTitlePrepared(q2, {}, vf, dead);
  pipeline._advance = async () => ({ ok: true });
  pipeline._tryCandidate = () => new Promise(() => {});
  pipeline.sessions.set('s2', { id: 's2', activeCandidate: dead, currentMountId: 'm1', candidates: [dead], cursor: 1, query: q2, policy: {}, history: [] });
  await pipeline.advance('s2', { cause: 'stall-repeat' });
  assert.strictEqual(pipeline._findTitlePreparedReady(q2, {}), null, 'the title no longer answers "prepared" with the dead file');
});

test('subtitles: malformed SRT timestamps from old fan subs become valid VTT; dialogue digits are untouched', () => {
  const { srtToVtt } = require('../server/opensubs');
  const vtt = srtToVtt('1\r\n0:00:01,500 --> 00:00:04,5\r\nHello 1:23:45,6 world\r\n\r\n2\r\n00:00:05,000 --> 00:00:06.250\r\nok\r\n');
  assert.match(vtt, /^WEBVTT\n\n1\n00:00:01\.500 --> 00:00:04\.500\n/, 'one-digit hour and one-digit ms are padded');
  assert.match(vtt, /Hello 1:23:45,6 world/, 'text lines keep their digits');
  assert.match(vtt, /00:00:05\.000 --> 00:00:06\.250/, 'normal stamps are unchanged');
});

test('subtitles: the same group/source/episode at another resolution counts as already synced', () => {
  const { subtitleLooksSynced } = require('../server/opensubs');
  const mine = 'Lanterns.S01E01.Pilot.REPACK.1080p.AMZN.WEB-DL.DDP5.1.Atmos.H.264-FLUX';
  assert.strictEqual(subtitleLooksSynced({ release: 'Lanterns.S01E01.Pilot.REPACK.720p.AMZN.WEB-DL.DDP5.1.H.264-FLUX' }, mine), true,
    'FLUX 720p and 1080p of one episode share timing: no audio pull, no nudge');
  assert.strictEqual(subtitleLooksSynced({ release: 'Lanterns.S01E01.Pilot.REPACK.2160p.AMZN.WEB-DL.DDP5.1.Atmos.H.265-FLUX' }, mine), true);
  assert.strictEqual(subtitleLooksSynced({ release: 'Lanterns.S01E01.Pilot.1080p.AMZN.WEB-DL.DDP5.1.H.264-NTb' }, mine), false, 'another group is not assumed in sync');
  assert.strictEqual(subtitleLooksSynced({ release: 'Lanterns.S01E02.Pilot.REPACK.720p.AMZN.WEB-DL.DDP5.1.H.264-FLUX' }, mine), false, 'another episode is not');
  assert.strictEqual(subtitleLooksSynced({ release: 'Lanterns.S01E01.Pilot.REPACK.1080p.HMAX.WEB-DL.DDP5.1.H.264-FLUX' }, mine), false, 'another service cut is not');
});

test('subtitles: drift is only a framerate ratio, snapped, with the right sign; slice noise never stretches the file', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
  const a = src.indexOf('const FRAMERATE_DRIFT_MS_PER_30S');
  const b = src.indexOf('async function onDemandSubSync');
  assert.ok(a > 0 && b > a);
  const drift = new Function(`${src.slice(a, b)}\nreturn subtitleDriftPer30s;`)();
  // PAL sub on a 23.976 file: the offset grows ~1281ms per 30s of subtitle time.
  assert.strictEqual(drift(1281, 630000, 0, 600000), Math.round(30000 * (25 / 23.976 - 1)), 'measured later slice ahead by 1.28s -> +1281/30s');
  assert.strictEqual(drift(0, 600000, 1281, 630000), Math.round(30000 * (25 / 23.976 - 1)),
    'same slide measured with the paired slice AFTER the first: same sign (the old code inverted it)');
  assert.strictEqual(drift(2562, 660000, 0, 600000), Math.round(30000 * (25 / 23.976 - 1)), 'a slice 60s away is not doubled');
  assert.strictEqual(drift(-1229, 630000, 0, 600000), Math.round(30000 * (23.976 / 25 - 1)), 'the opposite ratio');
  assert.strictEqual(drift(700, 630000, 0, 600000), 0, 'a 0.7s disagreement is noise, not a framerate');
  assert.strictEqual(drift(3000, 630000, 0, 600000), 0, 'a 3s jump is two slices on different lines, not a slide');
  assert.strictEqual(drift(1281, 605000, 0, 600000), 0, 'slices too close together prove nothing');
  assert.match(src, /if \(farShift == null \|\| Math\.abs\(farShift - predicted\) > 700\) driftMsPer30s = 0;/,
    'a third slice two minutes away must confirm the slide before the whole file is stretched');
  assert.match(src, /if \(Math\.abs\(shiftMs\) < 400 && !\(pairedShift != null && Math\.abs\(pairedShift - shiftMs\) <= 200\)\) shiftMs = 0;/,
    'a sub-400ms move needs two agreeing slices');
});

// result 126: the server's real onDemandSubSync, with alass and ffmpeg replaced by a hearing stub.
// hear(windowed, opts) returns the gap (ms) that alass would report for that slice, or throws.
function subSyncCoreWith(hear) {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
  const a = src.indexOf('function vttToSrt(');
  const b = src.indexOf('function clampInt(', a);
  assert.ok(a > 0 && b > a, 'the sync code is one block');
  const code = src.slice(a, b)
    .replace('async function measureSubSyncWindow(', 'async function realMeasureSubSyncWindow(')
    .replace(/async function measurePaddedSyncWindow\(/, 'async function realMeasurePaddedSyncWindow(')
    + '\nasync function measureSubSyncWindow(dir, tag, url, w) { return hear(w, { padded: false, tag }); }'
    + '\nasync function measurePaddedSyncWindow(dir, tag, url, w) { return hear(w, { padded: true, tag }); }'
    + '\nreturn onDemandSubSync;';
  const o = require('../server/opensubs');
  return new Function('fs', 'path', 'require', 'speechWindow', 'windowSrt', 'shiftVtt', 'subSyncResultOk', 'syncShiftMs',
    'pickAgreedSyncShift', 'localMediaInput', 'detectFfmpeg', 'spawnSubSync', 'spawnResumePad', 'server', 'auth', 'hear', code)(
    fs, path, require, o.speechWindow, o.windowSrt, o.shiftVtt, o.subSyncResultOk, o.syncShiftMs, o.pickAgreedSyncShift,
    () => 'local.mkv', () => null, () => { throw new Error('no alass in this test'); }, () => { throw new Error('no ffmpeg'); },
    null, null, hear);
}
function subSyncTestVtt(cues) {
  const f = (ms) => {
    const n = Math.max(0, Math.round(ms));
    const h = Math.floor(n / 3600000); const m = Math.floor(n / 60000) % 60; const s = Math.floor(n / 1000) % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(n % 1000).padStart(3, '0')}`;
  };
  return `WEBVTT\n\n${cues.map((c) => `${f(c.start)} --> ${f(c.start + 1500)}\nline ${c.n}\n`).join('\n')}`;
}
function subSyncCueStarts(vtt) {
  return [...String(vtt).matchAll(/(\d{2}):(\d{2}):(\d{2})\.(\d{3}) -->/g)].map((m) => ((+m[1] * 60 + +m[2]) * 60 + +m[3]) * 1000 + +m[4]);
}
// An ideal hearing: the median gap between the slice's lines and where they are truly spoken.
function subSyncIdealHear(truthOf) {
  return (w) => {
    const rel = [...String(w.srt).matchAll(/(\d{2}):(\d{2}):(\d{2}),(\d{3}) -->/g)].map((m) => ((+m[1] * 60 + +m[2]) * 60 + +m[3]) * 1000 + +m[4]);
    const gaps = rel.map((r) => truthOf(w.originMs + r) - (w.originMs + r)).sort((x, y) => x - y);
    const mid = Math.floor(gaps.length / 2);
    return Math.round(gaps.length % 2 ? gaps[mid] : (gaps[mid - 1] + gaps[mid]) / 2);
  };
}

test('subtitles: a failed sync audio pull never logs the stream token, even cut short (brief 135)', async () => {
  // ffmpeg echoes its input URL, and the sync reads /api/stream/<mount>?t=<token>. The error kept
  // only its last 160 characters, which cut off "t=" and left the token's tail in the server log
  // and the play story (seen on a 7790 copy after Up next released the mount).
  const { EventEmitter } = require('events');
  const token = 'eyJ1aWQiOiJ1MSIsIm1vdW50IjoiYWJjIn0' + 'Q'.repeat(90) + '.Zx9SIGNATUREpart42';
  const url = `http://127.0.0.1:7941/api/stream/abc123?t=${token}&priority=background`;
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
  const a = src.indexOf('function vttToSrt(');
  const b = src.indexOf('function clampInt(', a);
  const spawnResumePad = () => {
    const p = new EventEmitter();
    p.stderr = new EventEmitter();
    p.kill = () => {};
    setImmediate(() => {
      p.stderr.emit('data', Buffer.from(`[http @ 0x7f] HTTP error 404 Not Found\n[in#0 @ 0x7f] Error opening input: Server returned 404 Not Found\nError opening input file ${url}.\n`));
      p.emit('close', 1);
    });
    return p;
  };
  const { extractSyncSample } = new Function('fs', 'path', 'require', 'detectFfmpeg', 'spawnResumePad',
    `${src.slice(a, b)}\nreturn { extractSyncSample };`)(fs, path, require, () => ({ path: 'ffmpeg' }), spawnResumePad);
  const err = await extractSyncSample(url, '/tmp/x.wav', 300, 0).then(() => null, (e) => e);
  assert.ok(err, 'the pull fails');
  assert.match(err.message, /subtitle sync audio sample failed/);
  for (let i = 0; i + 8 <= token.length; i += 4) {
    assert.ok(!err.message.includes(token.slice(i, i + 8)), `no piece of the token in "${err.message}"`);
  }
  // ffmpeg's last words for a dead remux or transcode go to the failure log and the story too.
  const debug = require('../server/debug');
  const t0 = src.indexOf('function ffmpegErrorTail(');
  const t1 = src.indexOf('\n}', t0) + 2;
  const ffmpegErrorTail = new Function('debug', `${src.slice(t0, t1)}\nreturn ffmpegErrorTail;`)(debug);
  const tail = ffmpegErrorTail(`Error opening input file ${url}\nhttp://x/sub.srt?key=WYZIEKEY123&lang=en: 403 Forbidden`, 120);
  for (let i = 0; i + 8 <= token.length; i += 4) assert.ok(!tail.includes(token.slice(i, i + 8)), tail);
  assert.doesNotMatch(tail, /WYZIEKEY123/, 'a key= query value is masked too');
});

test('subtitles: a framerate stretch pivots on the line it was measured at, so every line lands (result 126)', async () => {
  // A PAL caption on a 23.976 file: line n is spoken at truth(n) but the file says truth(n) * 25/23.976.
  const ratio = 25 / 23.976;
  const truth = Array.from({ length: 200 }, (_, n) => ({ n, start: 2000 + n * 3100 + (n % 3) * 400 }));
  const vtt = subSyncTestVtt(truth.map((c) => ({ n: c.n, start: c.start * ratio })));
  const onDemandSubSync = subSyncCoreWith(subSyncIdealHear((subMs) => subMs / ratio));
  const res = await onDemandSubSync({ id: 't' }, vtt, 'u', 330, 0);
  assert.ok(res.driftMsPer30s, 'the slide is found and confirmed by the far slice');
  const got = subSyncCueStarts(res.vtt);
  const worst = Math.max(...truth.map((c, k) => Math.abs(got[k] - c.start)));
  assert.ok(worst <= 150, `every line within 150ms after the stretch (worst ${worst}ms)`);
});

test('subtitles: slices that disagree are heard again with a padded clip; two wrong slices never outvote (result 126)', async () => {
  const vtt = subSyncTestVtt(Array.from({ length: 70 }, (_, n) => ({ n, start: 1500 + n * 2900 })));
  // Real alass 2.0.0 readings, offline, words 8.5s early (the right move is +8.5s). 30s clips: the
  // playhead slice (a), the slice before (b), the tie slice after (c). With the padded clip all hear 8.46s.
  const heard = (table) => { const calls = []; const hear = (w, o) => { calls.push(o.padded ? 'p' : o.tag); return o.padded ? 8461 : table[o.tag]; }; return { hear, calls }; };
  // At 2:20: a right, b and c wrong but 1.47s apart. The old code applied b (-0.5s, the wrong way).
  const one = heard({ a: 8388, b: -506, c: 963 });
  const r1 = await subSyncCoreWith(one.hear)({ id: 't' }, vtt, 'u', 140, 0);
  assert.strictEqual(r1.shiftMs, 8461, 'two wrong slices 1.47s apart do not outvote; the padded clip answers');
  // At 1:40: only b right. The old code gave up ("witnesses disagree") and the words stayed 8.5s early.
  const two = heard({ a: -5143, b: 8464, c: -1914 });
  const r2 = await subSyncCoreWith(two.hear)({ id: 't' }, vtt, 'u', 100, 0);
  assert.strictEqual(r2.shiftMs, 8461);
  assert.deepStrictEqual(two.calls, ['a', 'b', 'c', 'p', 'p'], 'two padded slices that agree end the retry (no third 50s pull)');
  // A timeout is not a "no" vote: it ends the try, so the handler's timeout stop still applies.
  const slow = (w, o) => { if (o.padded) throw new Error('subtitle sync audio sample took too long'); return { a: -5143, b: 8464, c: -1914 }[o.tag]; };
  await assert.rejects(subSyncCoreWith(slow)({ id: 't' }, vtt, 'u', 100, 0), /took too long/);
  const slowTie = (w, o) => { if (o.tag === 'c') throw new Error('subtitle sync took too long'); return o.padded ? 8461 : { a: -5143, b: 8464 }[o.tag]; };
  await assert.rejects(subSyncCoreWith(slowTie)({ id: 't' }, vtt, 'u', 100, 0), /took too long/);
  // Slices that agree never pay for the padded clip.
  const calm = heard({ a: -2534, b: -2536 });
  const r3 = await subSyncCoreWith(calm.hear)({ id: 't' }, vtt, 'u', 100, 0);
  assert.strictEqual(r3.shiftMs, -2534);
  assert.deepStrictEqual(calm.calls, ['a', 'b'], 'two agreeing 30s slices: no third pull, no padded pull');
  // A caption that fits nowhere (wrong language): the padded clip disagrees too, and nothing is applied.
  let k = 0;
  const lost = (w, o) => (o.padded ? [-4809, 2914, 5618][k++] : { a: 3232, b: -1119, c: 5618 }[o.tag]);
  await assert.rejects(subSyncCoreWith(lost)({ id: 't' }, vtt, 'u', 100, 0), /witnesses disagree \(3232ms vs -1119ms\)/);
});

test('subtitles: Play waits for the moviehash only when OpenSubtitles (its only user) is on', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
  assert.match(src, /if \(!variant && osActive && vf\._moviehash === undefined\) \{/);
});

test('startup gate: while someone watches, only one background prepare runs; Play still goes first', async () => {
  const { StartupGate } = require('../server/pipeline');
  let watching = true;
  const gate = new StartupGate(3, { prepareLimit: () => (watching ? 1 : 3) });
  const p1 = await gate.acquire({ priority: 'prepare' });
  let p2 = null;
  const p2Promise = gate.acquire({ priority: 'prepare' }).then((t) => { p2 = t; return t; });
  await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(p2, null, 'a second prepare waits while one already runs next to a viewer');
  const play = await gate.acquire({ priority: 'play' });
  assert.ok(play, 'a pressed Play is not held back by the prepare cap');
  p1.release();
  await p2Promise;
  assert.ok(p2, 'the waiting prepare runs once the first one finishes');
  play.release(); p2.release();
  // With nobody watching the cap opens back up to every slot.
  watching = false;
  const a = await gate.acquire({ priority: 'prepare' });
  const b = await gate.acquire({ priority: 'prepare' });
  assert.ok(a && b, 'two prepares at once when nobody is watching');
  a.release(); b.release();
});

test('startup gate: a prepare parked by the cap wakes up on its own when the viewer stops', async () => {
  const { StartupGate } = require('../server/pipeline');
  let watching = true;
  const gate = new StartupGate(3, { prepareLimit: () => (watching ? 0 : 3) });
  let got = null;
  gate.acquire({ priority: 'prepare' }).then((t) => { got = t; });
  await new Promise((r) => setTimeout(r, 50));
  assert.strictEqual(got, null);
  watching = false;
  await new Promise((r) => setTimeout(r, 2300));
  assert.ok(got, 'the drain timer admitted it without any other event');
  got.release();
});

// v3.4.3 (Unraid 2026-10-22, The Good Doctor S05E03): NTb went "source health blocked" at 3:40 and
// FLUX at 4:40 while every line was busy. One account's bad copy, with the other account only
// skipped (no free line / not logged in), counted as "every provider said no" and killed the piece.
function quietAccount(pool) {
  const quiet = pool.providers[1];
  quiet.refusingNewLogins = () => true;
  quiet.hasLiveSocket = () => false;
  pool._ordered = () => [pool.providers[0], quiet];
  return quiet;
}

test('nntp: one account\'s bad copy while the other account was only skipped does not kill the piece', async () => {
  const payload = seededPayload(24 * 1024, 0x343);
  const r = nzbFor(writeRar4Store([{ name: 'lone.mkv', data: payload }], { base: 'lone' }), 30000, 'lone');
  const id = [...r.articles.keys()][0];
  const good = r.articles.get(id);
  const bad = Buffer.from(good); bad[Math.floor(bad.length / 2)] ^= 0x01;
  const p0 = createMockNntp({ articles: new Map([[id, bad]]) });
  const p1 = createMockNntp({ articles: r.articles });
  const port0 = await p0.listen();
  const port1 = await p1.listen();
  const pool = new NntpPool([
    { host: '127.0.0.1', port: port0, tls: false },
    { host: 'localhost', port: port1, tls: false },
  ], 2);
  try {
    const verify = (raw) => raw.equals(good);
    const quiet = quietAccount(pool); // account 2 has no line and refuses new logins right now
    await assert.rejects(() => pool.body(id, 'playback', { verify }),
      (e) => e.code === 'CORRUPT_ARTICLE' && !e.everyProviderDefinitive,
      'a lone bad copy is a retry, not a dead piece');
    // Once account 2 is known to 430 the article, nobody has a good copy: dead for real.
    pool.missCache.mark(quiet, id);
    await assert.rejects(() => pool.body(id, 'playback', { verify }),
      (e) => e.code === 'CORRUPT_ARTICLE' && e.everyProviderDefinitive === true,
      'bad copy + a known 430 elsewhere is still definitive');
  } finally { pool.close(); await p0.close(); await p1.close(); }
});

test('vfs: a lone bad copy under a busy second account leaves the mount healthy (no release switch)', async () => {
  const { parseNzb } = require('../server/nzb');
  const payload = seededPayload(90 * 1024, 0x344);
  const r = nzbFor(writeRar4Store([{ name: 'Busy.mkv', data: payload }], { base: 'busy' }), 30000, 'busy');
  const parsed = parseNzb(r.nzb);
  const file = parsed.files.find((f) => f.segments.length >= 2);
  const victim = file.segments[1].msgId;
  const bad = new Map(r.articles);
  const b = Buffer.from(r.articles.get(victim)); b[Math.floor(b.length / 2)] ^= 0x01; bad.set(victim, b);
  const p0 = createMockNntp({ articles: bad });
  const p1 = createMockNntp({ articles: r.articles });
  const port0 = await p0.listen();
  const port1 = await p1.listen();
  const pool = new NntpPool([
    { host: '127.0.0.1', port: port0, tls: false },
    { host: 'localhost', port: port1, tls: false },
  ], 2);
  try {
    const quiet = quietAccount(pool);
    const vf = new NzbFileStream(pool, file, { readAhead: 0 });
    await vf.mount();
    await assert.rejects(() => vf._fetchSegment(1, 'playback'), /corrupt article/);
    assert.strictEqual(vf.deadPieceCount(), 0, 'the piece is not remembered as dead');
    assert.notStrictEqual(vf.health.verdict, 'blocked', 'health stays unblocked, so the player keeps this release');
    // The second account frees up: the retry is served.
    delete quiet.refusingNewLogins; delete quiet.hasLiveSocket;
    pool._ordered = () => [quiet, pool.providers[0]];
    const data = await vf._fetchSegment(1, 'playback');
    assert.ok(data.length > 0, 'the retry on a free line reads the piece');
  } finally { pool.close(); await p0.close(); await p1.close(); }
});

test('vfs: a warm-up mount asks the lane its owner names for startup and playback reads, never lower lanes', async () => {
  const payload = seededPayload(3 * 20000, 0x345);
  const parts = [0, 1, 2].map((k) => encodePart(payload, {
    name: 'w.mkv', partNum: k + 1, totalParts: 3, begin: k * 20000, end: (k + 1) * 20000, totalSize: payload.length,
  }));
  const seen = [];
  const fakePool = {
    body: (msgId, priority, opts) => {
      seen.push(priority);
      const raw = parts[Number(msgId.slice(1))];
      if (opts && typeof opts.verify === 'function' && !opts.verify(raw)) return Promise.reject(new Error('verify'));
      return Promise.resolve(raw);
    },
    stats: () => null,
  };
  let lane = 'background';
  const file = { subject: '"w.mkv" yEnc', segments: [0, 1, 2].map((k) => ({ msgId: `s${k}`, number: k + 1, bytes: 20000 })) };
  const vf = new NzbFileStream(fakePool, file, { readAhead: 0, startupLane: () => lane });
  await vf.mount('startup');
  await vf._fetchSegment(1, 'playback');
  await vf._fetchSegment(2, 'readAhead');
  assert.deepStrictEqual(seen, ['background', 'background', 'readAhead'],
    'a warm-up standing aside reads its headers on the background lane; read-ahead is untouched');
  lane = 'startup'; // a Play joined: back to the top lane
  vf._cacheDrop(2);
  await vf._fetchSegment(2, 'startup');
  assert.strictEqual(seen[seen.length - 1], 'startup', 'a joined Play gets the startup lane again');
});

test('pipeline: a Continue Watching warm-up mounts on the background lane while someone else watches', async () => {
  const payload = seededPayload(90 * 1024, 0x346);
  const good = nzbFor(writeRar4Store([{ name: 'Movie.mkv', data: payload }], { base: 'cw' }), 30000, 'cw');
  const mock = createMockNntp({ articles: new Map([...good.articles]) });
  const nntpPort = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port: nntpPort, tls: false }, 4);
  const lanes = [];
  const realBody = pool.body.bind(pool);
  pool.body = (id, priority, opts) => { lanes.push(priority); return realBody(id, priority, opts); };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/api') {
      const port = server.address().port;
      res.writeHead(200, { 'content-type': 'application/rss+xml' });
      return res.end(rssFor([{ name: 'Movie.2024.1080p.WEB-DL.H.264-NTb', url: `http://127.0.0.1:${port}/nzb/0`, size: 5e9 }]));
    }
    if (u.pathname === '/nzb/0') { res.writeHead(200); return res.end(good.nzb); }
    res.writeHead(404); res.end();
  });
  const ixPort = await new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  const store = new Store(dir);
  const pipeline = new Pipeline({
    pool: () => pool, verdicts: new VerdictCache(store), mounts: new Map(),
    indexers: () => [{ name: 'mock', url: `http://127.0.0.1:${ixPort}`, apikey: 'k' }],
  });
  try {
    pipeline._hasActiveForeignPlayback = () => true; // another title is playing
    const prepared = await pipeline.prepare({ q: 'Movie 2024' });
    assert.strictEqual(prepared.prepared, true, 'the warm-up still mounts');
    assert.ok(lanes.length > 0, 'the warm-up read articles');
    assert.ok(!lanes.includes('startup') && !lanes.includes('playback') && !lanes.includes('seek'),
      `no warm-up BODY outranks the viewer (saw ${[...new Set(lanes)].join(',')})`);
  } finally { pool.close(); await mock.close(); server.close(); store.close(); }
});

test('store: a settings save writes only settings synchronously; big cache tables stay on the async path', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  const store = new Store(dir);
  try {
    store.write('iptvcaches', { big: 'x'.repeat(1000) });
    store.write('settings', { a: 1 });
    store.flush(['settings']);
    assert.ok(fs.existsSync(path.join(dir, 'settings.json')), 'settings is on disk at once');
    assert.ok(!fs.existsSync(path.join(dir, 'iptvcaches.json')), 'the lineup was not written on the caller\'s turn');
    assert.ok(store.dirty.has('iptvcaches'), 'the lineup stays queued');
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(fs.existsSync(path.join(dir, 'iptvcaches.json')), 'the async flush writes it shortly after');
    store.write('watch', { w: 1 });
    store.flush(); // shutdown / explicit full flush still writes everything
    assert.ok(fs.existsSync(path.join(dir, 'watch.json')));
  } finally { store.close(); }
});

test('debug: a CPU profile is reduced to the functions that held the thread', () => {
  const { summarizeCpuProfile } = require('../server/debug');
  const profile = {
    nodes: [
      { id: 1, callFrame: { functionName: '(root)', url: '' }, hitCount: 0 },
      { id: 2, callFrame: { functionName: '(idle)', url: '' }, hitCount: 50 },
      { id: 3, callFrame: { functionName: 'stringify', url: 'file:///app/server/store.js', lineNumber: 150 }, hitCount: 30 },
      { id: 4, callFrame: { functionName: 'decode', url: 'file:///app/server/yenc.js', lineNumber: 9 }, hitCount: 20 },
    ],
    samples: new Array(100).fill(3),
  };
  const top = summarizeCpuProfile(profile);
  assert.deepStrictEqual(top.map((t) => t.fn), ['stringify server/store.js:151', 'decode server/yenc.js:10']);
  assert.strictEqual(top[0].pct, 30);
  assert.deepStrictEqual(summarizeCpuProfile(null), []);
});

test('vfs: a valid article for another slot drops that line and the piece is read from the next account', async () => {
  const { parseNzb } = require('../server/nzb');
  const payload = seededPayload(90 * 1024, 0x347);
  const r = nzbFor(writeRar4Store([{ name: 'Step.mkv', data: payload }], { base: 'step' }), 30000, 'step');
  const file = parseNzb(r.nzb).files.find((f) => f.segments.length >= 3);
  const slot1 = file.segments[1].msgId;
  const shifted = new Map(r.articles);
  shifted.set(slot1, r.articles.get(file.segments[2].msgId)); // the neighbour's article, good CRC
  const p0 = createMockNntp({ articles: shifted });
  const p1 = createMockNntp({ articles: r.articles });
  const port0 = await p0.listen();
  const port1 = await p1.listen();
  const pool = new NntpPool([
    { host: '127.0.0.1', port: port0, tls: false },
    { host: 'localhost', port: port1, tls: false },
  ], 2);
  try {
    pool._ordered = () => [pool.providers[0], pool.providers[1]];
    const vf = new NzbFileStream(pool, file, { readAhead: 0 });
    await vf.mount();
    const before = p0.connCount();
    const data = await vf._fetchSegment(1, 'playback');
    const { decode } = require('../server/yenc');
    assert.ok(data.equals(decode(r.articles.get(slot1)).data), 'the right article came from the second account');
    assert.ok(p0.bodyCount(slot1) >= 1, 'the first account was asked and handed back the wrong slot');
    assert.strictEqual(vf.deadPieceCount(), 0);
    // The out-of-step line is gone: the next request on account 1 needs a fresh login.
    pool._ordered = () => [pool.providers[0]];
    await vf._fetchSegment(2, 'playback');
    assert.ok(p0.connCount() > before, 'account 1 dialed a new line after the misplaced copy');
  } finally { pool.close(); await p0.close(); await p1.close(); }
});

// v3.4.4 (Unraid 3.4.3, The Good Doctor S05E15 NTb: "source health blocked" at 10:11 with every
// line busy, and nothing in the log said why). A health STAT where one account THREW (stalled or
// forgotten line, a 5xx) and the next said 430 was counted as missing, and retry-only-missing asked
// about that same piece first on every triage.
function twoAccountStatPool(answers) {
  // answers: [fn(msgId) for account 1, fn for account 2]; each returns true/false or throws.
  const pool = new NntpPool([
    { host: '127.0.0.1', port: 1, tls: false, label: 'acct-a' },
    { host: 'localhost', port: 1, tls: false, label: 'acct-b' },
  ], 1);
  pool._ordered = () => [pool.providers[0], pool.providers[1]];
  pool.providers.forEach((p, k) => { p.stat = async (msgId) => answers[k](msgId); });
  return pool;
}
const threw = (code) => () => { const e = new Error(`STAT: ${code}`); e.code = code; throw e; };

test('nntp: a health STAT where one account threw and the other said 430 is inconclusive, not missing', async () => {
  const pool = twoAccountStatPool([threw('NNTP_STALL'), () => false]);
  try {
    const trace = [];
    await assert.rejects(() => pool.stat('a@x', 'health', { throwIfUnreachable: true, trace }),
      (e) => e.code === 'PROBE_INCONCLUSIVE', 'one account could not say yes or no');
    assert.deepStrictEqual(trace, ['acct-a threw NNTP_STALL', 'acct-b 430']);
    assert.strictEqual(await pool.stat('a@x', 'health'), false, 'callers without throwIfUnreachable keep the old answer');
  } finally { pool.close(); }
  const both = twoAccountStatPool([() => false, () => false]);
  try {
    assert.strictEqual(await both.stat('b@x', 'health', { throwIfUnreachable: true }), false, 'two 430s are still missing');
  } finally { both.close(); }
  const remembered = twoAccountStatPool([threw('should not be asked'), threw('should not be asked')]);
  try {
    remembered.providers.forEach((p) => remembered.missCache.mark(p, 'c@x'));
    const trace = [];
    assert.strictEqual(await remembered.stat('c@x', 'health', { throwIfUnreachable: true, trace }), false,
      'every account remembered as 430 is missing, not "unreachable"');
    assert.deepStrictEqual(trace, ['acct-a 430 (remembered)', 'acct-b 430 (remembered)']);
  } finally { remembered.close(); }
  const dark = twoAccountStatPool([threw('ECONNREFUSED'), threw('ECONNREFUSED')]);
  try {
    await assert.rejects(() => dark.stat('d@x', 'health', { throwIfUnreachable: true }), (e) => e.code === 'NO_PROVIDER',
      'nobody answering at all is still "unreachable"');
  } finally { dark.close(); }
});

test('vfs: triage ignores inconclusive samples, keeps the last verdict when nothing answered, and logs a block once', async () => {
  const segments = Array.from({ length: 10 }, (_, k) => ({ msgId: `seg${k}@x`, number: k + 1, bytes: 1000 }));
  const answer = new Map(); // msgId -> 'ok' | 'missing' | 'inconclusive'
  const fakePool = {
    stat: async (msgId, priority, opts) => {
      const a = answer.get(msgId) || 'ok';
      if (opts && Array.isArray(opts.trace)) opts.trace.push(`acct-a ${a === 'ok' ? '223' : a === 'missing' ? '430' : 'threw NNTP_STALL'}`);
      if (a === 'ok') return true;
      if (a === 'missing') return false;
      const e = new Error('inconclusive'); e.code = 'PROBE_INCONCLUSIVE'; throw e;
    },
    stats: () => null,
  };
  const vf = new NzbFileStream(fakePool, { subject: '"T.mkv" yEnc', segments }, { readAhead: 0 });
  const lines = [];
  vf.onTrouble = (t) => lines.push(t);
  // Every piece inconclusive (lines busy): nothing proves rot, the earlier verdict stands.
  vf.health = { verdict: 'verified', missing: 0, sampled: 6 };
  for (const s of segments) answer.set(s.msgId, 'inconclusive');
  let h = await vf.triage(6);
  assert.strictEqual(h.verdict, 'verified', 'an all-inconclusive pass keeps the last verdict');
  assert.strictEqual(h.inconclusive, 6);
  assert.strictEqual(vf._statMissing.size, 0, 'no inconclusive piece is queued as missing');
  // Mixed: 1 real 430 among inconclusive checks is not "half the sample missing".
  answer.set('seg0@x', 'missing');
  h = await vf.triage(6);
  assert.notStrictEqual(h.verdict, 'blocked', `one real miss among inconclusive checks does not block (got ${JSON.stringify(h)})`);
  assert.deepStrictEqual([...vf._statMissing], [0], 'only the piece every account said 430 for is remembered missing');
  assert.strictEqual(lines.length, 0, 'nothing to log while the mount is not blocked');
  // Real rot: every piece 430 on every account -> blocked, and the log names the rule and answers.
  for (const s of segments) answer.set(s.msgId, 'missing');
  h = await vf.triage(6);
  assert.strictEqual(h.verdict, 'blocked');
  assert.strictEqual(lines.length, 1, 'the block is logged once');
  assert.match(lines[0], /^health blocked: 6\/6 sampled pieces missing — piece \d+\/10 missing: acct-a 430/);
  await vf.triage(6);
  assert.strictEqual(lines.length, 1, 'staying blocked does not log again');
});

test('vfs: a piece killed by read-ahead says so in the log, with every account\'s answer', async () => {
  const payload = seededPayload(90 * 1024, 0x348);
  const { parseNzb } = require('../server/nzb');
  const r = nzbFor(writeRar4Store([{ name: 'Rot.mkv', data: payload }], { base: 'rot' }), 30000, 'rot');
  const file = parseNzb(r.nzb).files.find((f) => f.segments.length >= 3);
  const gone = file.segments[2].msgId;
  const m0 = createMockNntp({ articles: r.articles });
  const m1 = createMockNntp({ articles: r.articles });
  m0.markMissing(gone); m1.markMissing(gone);
  const port0 = await m0.listen();
  const port1 = await m1.listen();
  const pool = new NntpPool([
    { host: '127.0.0.1', port: port0, tls: false, label: 'news-a' },
    { host: 'localhost', port: port1, tls: false, label: 'news-b' },
  ], 2);
  try {
    const vf = new NzbFileStream(pool, file, { readAhead: 0 });
    const lines = [];
    vf.onTrouble = (t) => lines.push(t);
    await vf.mount();
    await assert.rejects(() => vf._fetchSegment(2, 'readAhead'));
    assert.strictEqual(vf.deadPieceCount(), 1);
    assert.strictEqual(vf.health.verdict, 'blocked');
    const line = lines.find((l) => /marked dead/.test(l)) || '';
    assert.match(line, /health blocked: piece 3\/\d+ marked dead on the readAhead lane \(430\)/);
    assert.match(line, /news-a 430/);
    assert.match(line, /news-b 430/);
  } finally { pool.close(); await m0.close(); await m1.close(); }
});

test('vfs: the shared verdict rule treats unreachable and inconclusive samples the same way for archives', () => {
  const { healthFromSamples } = require('../server/vfs');
  const prev = { verdict: 'degraded', missing: 1, sampled: 6 };
  assert.strictEqual(healthFromSamples(prev, [{ state: 'unreachable' }, { state: 'unreachable' }]).verdict, 'degraded');
  assert.strictEqual(healthFromSamples(prev, [{ state: 'unreachable' }]).unreachable, true);
  assert.strictEqual(healthFromSamples(null, [{ state: 'inconclusive' }, { state: 'missing' }, { state: 'ok' }]).verdict, 'blocked',
    'two real answers with one miss still meet the half-missing rule');
  assert.strictEqual(healthFromSamples(null, [{ state: 'ok' }], 1).verdict, 'blocked', 'a dead piece always blocks');
});

test('pipeline: "file died" always logs what the player said and the dying mount\'s server health', async () => {
  const mounts = new Map();
  const pipeline = new Pipeline({ pool: () => null, verdicts: { get: () => null, set: () => {} }, mounts });
  pipeline._tryCandidate = (candidate) => Promise.resolve({ vf: { id: `${candidate.name}-vf`, streamable: true, size: 0 } });
  mounts.set('dying-vf', { id: 'dying-vf', health: { verdict: 'blocked', missing: 0, sampled: 6, dead: 1, reason: 'piece 812/1400 unreadable on every provider: BODY: 430' } });
  const session = {
    id: 'died-log', query: {}, cursor: 1, history: [], currentMountId: 'dying-vf',
    activeCandidate: { name: 'Show.S05E15.1080p.WEB-DL-NTb', nzbUrl: 'https://indexer.test/dying.nzb' },
    candidates: [
      { name: 'Show.S05E15.1080p.WEB-DL-NTb', nzbUrl: 'https://indexer.test/dying.nzb' },
      { name: 'Show.S05E15.1080p.WEB-DL-FLUX', nzbUrl: 'https://indexer.test/next.nzb' },
    ],
  };
  pipeline.sessions.set(session.id, session);
  const logged = [];
  const orig = console.error;
  console.error = (...a) => { logged.push(a.join(' ')); };
  try {
    await pipeline.advance(session.id, { reason: 'source health blocked (picture waited; dead piece: piece 812/1400)' });
  } finally { console.error = orig; }
  const line = logged.find((l) => /\[fail:play\].*file died/.test(l)) || '';
  assert.match(line, /player: source health blocked \(picture waited; dead piece: piece 812\/1400\)/);
  assert.match(line, /server health: blocked, 0\/6 missing, dead pieces 1: piece 812\/1400 unreadable on every provider/);
});

// A viewer pressed Play on a title whose Details warm-up was still waiting for a start slot. The
// Play joined that warm-up and so waited in the warm-up's place: behind every other warm-up, one at
// a time while someone counted as watching. It waited ~2 minutes and then failed. A joined Play now
// takes a Play's place in line.
test('startup gate: a queued request raised to Play waits behind Plays already in line, never ahead', async () => {
  const { StartupGate } = require('../server/pipeline');
  const g = new StartupGate(2);
  const a = await g.acquire({ priority: 'play' });
  const b = await g.acquire({ priority: 'play' });
  const order = [];
  const firstPlay = g.acquire({ priority: 'play' }).then((t) => { order.push('first play'); return t; });
  const req = {};
  const warm = g.acquire({ priority: 'prepare', request: req }).then((t) => { order.push('joined warm-up'); return t; });
  const hedge = g.acquire({ priority: 'hedge' }).then((t) => { order.push('hedge'); return t; });
  assert.strictEqual(req.setPriority('play'), 'queued', 'the queued warm-up changes line');
  assert.deepStrictEqual([g.playWait.length, g.hedgeWait.length, g.prepWait.length], [2, 1, 0]);
  a.release();
  const t1 = await firstPlay;
  b.release();
  const t2 = await warm;
  assert.strictEqual(t2.priority, 'play', 'its slot is held as a Play slot, so no other Play can stop it');
  t1.release();
  const t3 = await hedge;
  assert.deepStrictEqual(order, ['first play', 'joined warm-up', 'hedge']);
  t2.release(); t3.release();
  assert.strictEqual(g.active, 0, 'every slot came back exactly once');
});

test('startup gate: a raised request takes a free slot at once, or stops one warm-up like any Play', async () => {
  const { StartupGate } = require('../server/pipeline');
  // Parked only by the warm-up cap (someone counts as watching): a slot is free.
  const capped = new StartupGate(3, { prepareLimit: () => 1 });
  const running = await capped.acquire({ priority: 'prepare' });
  const req = {};
  let got = null;
  const p = capped.acquire({ priority: 'prepare', request: req }).then((t) => { got = t; return t; });
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(got, null, 'a second warm-up waits while one runs');
  req.setPriority('play');
  const t = await p;
  assert.strictEqual(t.priority, 'play');
  assert.strictEqual(capped.active, 2);
  t.release(); running.release();
  assert.strictEqual(capped.active, 0);
  // Every slot busy with warm-ups: the raised request stops exactly one of them.
  const full = new StartupGate(2);
  const stopped = [];
  const w1 = await full.acquire({ priority: 'prepare', preempt: () => { stopped.push(1); w1.release(); } });
  const w2 = await full.acquire({ priority: 'prepare', preempt: () => { stopped.push(2); } });
  const req2 = {};
  const joined = full.acquire({ priority: 'prepare', request: req2 });
  req2.setPriority('play');
  const t2 = await joined;
  assert.deepStrictEqual(stopped, [1], 'one speculative warm-up stood down for the Play');
  t2.release(); w2.release();
  assert.strictEqual(full.active, 0);
});

test('startup gate: a request lowered back, aborted, or raised while held is counted exactly once', async () => {
  const { StartupGate } = require('../server/pipeline');
  const g = new StartupGate(1);
  const held = await g.acquire({ priority: 'play' });
  const order = [];
  const early = g.acquire({ priority: 'prepare' }).then((t) => { order.push('earlier warm-up'); return t; });
  const req = {};
  const warm = g.acquire({ priority: 'prepare', request: req }).then((t) => { order.push('joined warm-up'); return t; });
  assert.strictEqual(req.setPriority('play'), 'queued');
  assert.deepStrictEqual([g.playWait.length, g.prepWait.length], [1, 1]);
  // The Play leaves before a slot came: the warm-up goes back to the FRONT of the warm-up line.
  assert.strictEqual(req.setPriority('prepare'), 'queued');
  assert.deepStrictEqual([g.playWait.length, g.prepWait.length], [0, 2]);
  held.release();
  const w = await warm;
  assert.strictEqual(w.priority, 'prepare');
  w.release();
  (await early).release();
  assert.deepStrictEqual(order, ['joined warm-up', 'earlier warm-up']);
  assert.strictEqual(g.active, 0);
  // Raised, then the client goes away: it leaves the line it is in now, and no slot is lost.
  const held2 = await g.acquire({ priority: 'play' });
  const req2 = {};
  const ac = new AbortController();
  const gone = g.acquire({ priority: 'prepare', request: req2, signal: ac.signal });
  req2.setPriority('play');
  ac.abort();
  await assert.rejects(() => gone, /aborted/);
  assert.deepStrictEqual([g.playWait.length, g.prepWait.length], [0, 0]);
  assert.strictEqual(req2.setPriority('prepare'), null, 'a gone request changes nothing');
  held2.release();
  assert.strictEqual(g.active, 0);
  // A held warm-up slot that a Play joined is no longer a target for another Play.
  const req3 = {};
  const h = await g.acquire({ priority: 'prepare', request: req3, preempt: () => assert.fail('a joined slot must not be stopped') });
  assert.strictEqual(req3.setPriority('play'), 'held');
  const other = g.acquire({ priority: 'play' });
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(g.preemptions, 0);
  h.release();
  (await other).release();
  assert.strictEqual(g.active, 0);
  assert.strictEqual(g.holders.size, 0);
});

function joinedPlayRig({ watching, blockers, holdMs, preemptibleBlockers = false }) {
  const payload = seededPayload(200 * 1024, 0x7a);
  const good = nzbFor([{ name: 'Movie.2024.1080p.WEB-DL.H.264-NTb.mkv', data: payload }], 40000, 'jp');
  const mock = createMockNntp({ articles: good.articles });
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/api') {
      const port = server.address().port;
      res.writeHead(200, { 'content-type': 'application/rss+xml' });
      return res.end(rssFor([{ name: 'Movie.2024.1080p.WEB-DL.H.264-NTb', url: `http://127.0.0.1:${port}/nzb/0`, size: 5e9 }]));
    }
    if (u.pathname === '/nzb/0') { res.writeHead(200); return res.end(good.nzb); }
    res.writeHead(404); res.end();
  });
  return {
    async start() {
      const nntpPort = await mock.listen();
      this.pool = new NntpPool({ host: '127.0.0.1', port: nntpPort, tls: false }, 8);
      const ixPort = await new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
      this.store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-')));
      const pool = this.pool;
      this.pipeline = new Pipeline({
        pool: () => pool, verdicts: new VerdictCache(this.store), mounts: new Map(),
        indexers: () => [{ name: 'mock', url: `http://127.0.0.1:${ixPort}`, apikey: 'k' }],
      });
      if (watching) this.pipeline._hasActiveForeignPlayback = () => true; // a counted viewer elsewhere
      // Other titles' warm-ups ahead in line (one runs, the rest wait), each holding its slot a while.
      this.stopped = 0;
      this.timers = [];
      this.blockers = [];
      for (let i = 0; i < blockers; i++) {
        let ticket = null;
        let done;
        const finished = new Promise((r) => { done = r; });
        const free = () => { if (ticket) { ticket.release(); ticket = null; } done(); };
        this.blockers.push(finished);
        this.pipeline._startupGate.acquire({
          priority: 'prepare',
          preempt: preemptibleBlockers ? () => { this.stopped++; free(); } : null,
        }).then((t) => {
          ticket = t;
          if (this.done) return free();
          const tm = setTimeout(free, holdMs);
          if (tm.unref) tm.unref();
          this.timers.push(tm);
        });
      }
    },
    async stop() {
      this.done = true;
      for (const t of this.timers) clearTimeout(t);
      await Promise.race([Promise.all(this.blockers), new Promise((r) => setTimeout(r, 50))]);
      this.pool.close(); await mock.close(); server.close(); this.store.close();
    },
  };
}

test('pipeline: a Play that joins a queued warm-up starts at once while someone counts as watching', async () => {
  const rig = joinedPlayRig({ watching: true, blockers: 3, holdMs: 1500 });
  await rig.start();
  try {
    const { pipeline } = rig;
    assert.strictEqual(pipeline._startupGate.prepareLimit(), 1, 'one warm-up at a time beside a viewer');
    const prepP = pipeline.prepare({ q: 'Movie 2024' });
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(pipeline._startupGate.prepWait.length >= 3, 'the title warm-up waits behind the others');
    const t0 = Date.now();
    const play = await pipeline.play({ q: 'Movie 2024' });
    const ms = Date.now() - t0;
    assert.ok(play.vf && play.vf.streamable, 'the Play mounted the file');
    assert.ok(ms < 1200, `the joined Play did not wait behind the warm-ups (${ms}ms, they hold 3 x 1500ms)`);
    const prepared = await prepP;
    assert.strictEqual(prepared.vf.id, play.vf.id, 'one shared mount, not a second copy');
    assert.strictEqual(pipeline.metricsSnapshot().mount.successes, 1);
  } finally { await rig.stop(); }
});

test('pipeline: a Play that joins a queued warm-up starts at once with every slot busy and nobody watching', async () => {
  const rig = joinedPlayRig({ watching: false, blockers: 4, holdMs: 3000, preemptibleBlockers: true });
  await rig.start();
  try {
    const { pipeline } = rig;
    const prepP = pipeline.prepare({ q: 'Movie 2024' });
    await new Promise((r) => setTimeout(r, 300));
    assert.strictEqual(pipeline._startupGate.active, 3, 'every start slot is held by another warm-up');
    const t0 = Date.now();
    const play = await pipeline.play({ q: 'Movie 2024' });
    const ms = Date.now() - t0;
    assert.ok(ms < 1200, `the joined Play took a slot like any Play (${ms}ms)`);
    assert.strictEqual(rig.stopped, 1, 'exactly one speculative warm-up stood down');
    assert.strictEqual((await prepP).vf.id, play.vf.id);
  } finally { await rig.stop(); }
});

test('pipeline: a Play that leaves before a slot came gives the warm-up its old place back', async () => {
  const pipeline = new Pipeline({ pool: () => null, verdicts: { get: () => null, set: () => {} }, mounts: new Map() });
  pipeline._hasActiveForeignPlayback = () => true;
  const gate = pipeline._startupGate;
  const busy = await gate.acquire({ priority: 'play' });
  const busy2 = await gate.acquire({ priority: 'play' });
  const busy3 = await gate.acquire({ priority: 'play' });
  let runs = 0;
  pipeline._runCandidateFresh = async () => { runs++; return { fail: 'test: stop here' }; };
  const candidate = { name: 'Movie.2024.1080p.WEB-DL.H.264-NTb', nzbUrl: 'http://x.test/nzb/1' };
  const warm = pipeline._tryCandidate(candidate, { startupPriority: 'prepare' });
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(gate.prepWait.length, 1);
  const ac = new AbortController();
  const play = pipeline._tryCandidate(candidate, { startupPriority: 'play', signal: ac.signal });
  await new Promise((r) => setImmediate(r));
  assert.deepStrictEqual([gate.playWait.length, gate.prepWait.length], [1, 0], 'the joined Play moved the request up');
  ac.abort();
  assert.deepStrictEqual(await play, { fail: 'cancelled: source race loser' });
  assert.deepStrictEqual([gate.playWait.length, gate.prepWait.length], [0, 1], 'back in the warm-up line');
  busy.release();
  assert.deepStrictEqual(await warm, { fail: 'test: stop here' }, 'the warm-up itself still runs');
  assert.strictEqual(runs, 1);
  busy2.release(); busy3.release();
  assert.strictEqual(gate.active, 0);
});

// The source walk only looked at its budget BETWEEN results. One source stuck behind the start gate
// held the viewer 112 s against a 45 s budget, and when that source finally came back ready the walk
// threw it away and said "No sources were available to try for this title".
function walkRig({ maxAdvanceMs, candidates }) {
  const pipeline = new Pipeline({ pool: () => null, verdicts: { get: () => null, set: () => {} }, mounts: new Map(), maxAdvanceMs });
  const calls = new Map();
  pipeline._tryCandidate = (candidate, opts = {}) => new Promise((resolve) => {
    const call = { resolve, opts };
    calls.set(candidate.name, call);
    if (opts.signal) opts.signal.addEventListener('abort', () => resolve({ fail: 'cancelled: source race loser' }), { once: true });
  });
  pipeline._commitMount = (session, candidate, vf, attempts) => ({ session, vf, candidate, attempts });
  const session = { id: 'walk', query: {}, cursor: 0, history: [], candidates: candidates.map((name) => ({ name, nzbUrl: `http://x.test/${name}` })) };
  return { pipeline, session, calls };
}
async function waitFor(fn, ms = 3000) {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}
function withClock(fn) {
  const realNow = Date.now;
  const clock = { skew: 0 };
  Date.now = () => realNow() + clock.skew;
  return Promise.resolve().then(() => fn(clock)).finally(() => { Date.now = realNow; });
}
function captureDebug() {
  const lines = [];
  const prevEnv = process.env.TRIBOON_DEBUG;
  const prevLog = console.log;
  process.env.TRIBOON_DEBUG = '1';
  console.log = (...a) => { lines.push(a.join(' ')); };
  return { lines, restore() { console.log = prevLog; if (prevEnv === undefined) delete process.env.TRIBOON_DEBUG; else process.env.TRIBOON_DEBUG = prevEnv; } };
}

test('pipeline walk: a source that is ready when the budget ends is used, not thrown away', async () => {
  await withClock(async (clock) => {
    const { pipeline, session, calls } = walkRig({ maxAdvanceMs: 60000, candidates: ['Only.Copy.2024.1080p.WEB-DL-NTb'] });
    const dbg = captureDebug();
    try {
      const walk = pipeline._advanceBody(session, {}, { width: 2 });
      await waitFor(() => calls.size === 1);
      clock.skew = 120000; // the source waited out the whole budget (it was stuck behind the start gate)
      calls.get('Only.Copy.2024.1080p.WEB-DL-NTb').resolve({ vf: { id: 'late-vf', streamable: true } });
      const r = await walk;
      assert.strictEqual(r.vf.id, 'late-vf', 'the ready mount plays');
      assert.strictEqual(r.candidate.name, 'Only.Copy.2024.1080p.WEB-DL-NTb');
    } finally { dbg.restore(); }
    assert.ok(dbg.lines.some((l) => /walk budget ran out, used the ready source at rank 1/.test(l)), dbg.lines.join('\n'));
  });
});

test('pipeline walk: a ready lower rank is used at the budget even while a higher rank is still opening', async () => {
  await withClock(async (clock) => {
    const { pipeline, session, calls } = walkRig({ maxAdvanceMs: 60000, candidates: ['Top.2024.2160p.WEB-DL-NTb', 'Next.2024.2160p.WEB-DL-FLUX'] });
    const walk = pipeline._advanceBody(session, {}, { width: 2 });
    await waitFor(() => calls.size === 2); // the stalled top pick got its understudy after 800 ms
    calls.get('Next.2024.2160p.WEB-DL-FLUX').resolve({ vf: { id: 'next-vf', streamable: true } });
    await new Promise((r) => setTimeout(r, 20)); // the walk now gives the top pick a short last chance
    clock.skew = 120000;
    calls.get('Top.2024.2160p.WEB-DL-NTb').resolve({ fail: 'mount: mount timeout' });
    const r = await walk;
    assert.strictEqual(r.vf.id, 'next-vf');
    assert.deepStrictEqual(r.attempts.map((a) => a.fail), ['mount: mount timeout'], 'the top pick\'s failure is written');
  });
});

test('pipeline walk: a source still opening fails at the budget with the pending note, not after it', async () => {
  const { pipeline, session } = walkRig({ maxAdvanceMs: 300, candidates: ['Only.Copy.2024.1080p.WEB-DL-NTb'] });
  const dbg = captureDebug();
  const t0 = Date.now();
  let err = null;
  try {
    err = await Promise.race([
      pipeline._advanceBody(session, {}, { width: 2 }).then(() => null, (e) => e),
      new Promise((r) => setTimeout(() => r(new Error('the walk ignored its budget')), 3000)),
    ]);
  } finally { dbg.restore(); }
  const ms = Date.now() - t0;
  assert.strictEqual(err.message, 'all candidates failed', err.message);
  assert.ok(ms < 1500, `ended at the budget (${ms}ms)`);
  assert.strictEqual(err.attempts.length, 1);
  assert.match(err.attempts[0].fail, /^pending: walk budget \(0s\) ran out first — startup gate 0\/3 busy, 0 waiting$/);
  assert.match(err.summary, /still opening sources when the start budget ran out/);
  assert.doesNotMatch(err.summary, /No sources were available/);
  assert.ok(dbg.lines.some((l) => /walk failed attempts=1 .* why=walk budget 0s ran out, 1 still opening/.test(l)), dbg.lines.join('\n'));
});

test('pipeline walk: a hedge that failed while the top pick was still opening is written to attempts', async () => {
  const { pipeline, session, calls } = walkRig({ maxAdvanceMs: 1300, candidates: ['Top.2024.1080p.WEB-DL-NTb', 'Next.2024.1080p.WEB-DL-FLUX'] });
  const walk = pipeline._advanceBody(session, {}, { width: 2 }).then(() => null, (e) => e);
  await waitFor(() => calls.size === 2);
  calls.get('Next.2024.1080p.WEB-DL-FLUX').resolve({ fail: 'missing: first article unavailable' });
  const err = await Promise.race([walk, new Promise((r) => setTimeout(() => r(new Error('the walk ignored its budget')), 4000))]);
  assert.strictEqual(err.message, 'all candidates failed', err.message);
  const byName = new Map(err.attempts.map((a) => [a.name, a.fail]));
  assert.strictEqual(err.attempts.length, 2, 'both sources are named');
  assert.match(byName.get('Top.2024.1080p.WEB-DL-NTb'), /^pending: walk budget/);
  assert.strictEqual(byName.get('Next.2024.1080p.WEB-DL-FLUX'), 'missing: first article unavailable', 'the failed hedge is written');
  assert.strictEqual(calls.get('Top.2024.1080p.WEB-DL-NTb').opts.signal.aborted, true, 'the still-opening source was detached');
});

test('pipeline walk: a one-at-a-time walk (Sources pick) also stops at its budget', async () => {
  const { pipeline, session, calls } = walkRig({ maxAdvanceMs: 300, candidates: ['Picked.2024.1080p.WEB-DL-NTb'] });
  const t0 = Date.now();
  const err = await Promise.race([
    pipeline._advanceBody(session, {}, { width: 1 }).then(() => null, (e) => e),
    new Promise((r) => setTimeout(() => r(new Error('the walk ignored its budget')), 3000)),
  ]);
  assert.strictEqual(err.message, 'all candidates failed', err.message);
  assert.ok(Date.now() - t0 < 1500);
  assert.match(err.attempts[0].fail, /^pending: walk budget/);
  assert.strictEqual(calls.get('Picked.2024.1080p.WEB-DL-NTb').opts.signal.aborted, true, 'its consumer detached; a shared mount lives on');
});

test('pipeline walk: an empty list still says no sources were available', async () => {
  const { pipeline, session } = walkRig({ maxAdvanceMs: 300, candidates: [] });
  const err = await pipeline._advanceBody(session, {}, { width: 2 }).then(() => null, (e) => e);
  assert.strictEqual(err.attempts.length, 0);
  assert.strictEqual(err.summary, 'No sources were available to try for this title.');
});

// A warm-up slot that a Play (or its hedge) joined and then left is labelled a warm-up again, but its
// mount stays protected, so it cannot stand down. A second viewer's Play spent its one stop on it and
// waited behind a real warm-up instead of stopping that one.
test('startup gate: a holder that cannot stand down does not use up a Play\'s stop', async () => {
  const { StartupGate } = require('../server/pipeline');
  const g = new StartupGate(3);
  const asked = [];
  const stuck = await g.acquire({ priority: 'prepare', preempt: () => asked.push('stuck'), canPreempt: () => false });
  let real = null;
  real = await g.acquire({ priority: 'prepare', preempt: () => { asked.push('real'); setImmediate(() => real.release()); } }); // a real stop unwinds a moment later
  const other = await g.acquire({ priority: 'play' });
  const waiting = g.acquire({ priority: 'play' });
  const t = await Promise.race([waiting, new Promise((r) => setTimeout(() => r(null), 500))]);
  assert.ok(t, 'the Play got a slot: a real warm-up stood down');
  assert.deepStrictEqual(asked, ['real'], 'the holder that cannot stand down was skipped, the next warm-up stopped');
  assert.strictEqual(g.preemptions, 1, 'only the warm-up that really stopped is counted');
  t.release(); other.release(); stuck.release();
  assert.strictEqual(g.active, 0);
  assert.strictEqual(g.holders.size, 0);
});

async function leftWarmUpRig(firstCaller) {
  const pipeline = new Pipeline({ pool: () => null, verdicts: { get: () => null, set: () => {} }, mounts: new Map() });
  const gate = pipeline._startupGate;
  const running = new Map();
  const finishes = [];
  pipeline._runCandidateFresh = (candidate, opts) => new Promise((resolve) => {
    running.set(candidate.name, resolve);
    finishes.push(() => resolve({ fail: 'test: done' }));
    opts.signal.addEventListener('abort', () => resolve({ fail: 'cancelled: source race loser' }), { once: true });
  });
  const c = (name) => ({ name, nzbUrl: `http://x.test/${name}` });
  const settled = (p) => Promise.race([p.then(() => 'settled'), new Promise((r) => setTimeout(() => r('open'), 50))]);
  // Slot 1: a mount that a Play's hedge (or a warm-up) started, which a title warm-up shares.
  const ac = new AbortController();
  const firstOpts = firstCaller === 'hedge' ? { startupPriority: 'hedge', signal: ac.signal } : { startupPriority: 'prepare' };
  const first = pipeline._tryCandidate(c('Shared.2024.1080p.WEB-DL-NTb'), firstOpts);
  await new Promise((r) => setImmediate(r));
  const warm = pipeline._tryCandidate(c('Shared.2024.1080p.WEB-DL-NTb'), { startupPriority: 'prepare' });
  let playOnShared = null;
  const playAc = new AbortController();
  if (firstCaller === 'prepare') {
    // A viewer's Play joins the running warm-up, then goes back before it is ready.
    playOnShared = pipeline._tryCandidate(c('Shared.2024.1080p.WEB-DL-NTb'), { startupPriority: 'play', signal: playAc.signal });
    await new Promise((r) => setImmediate(r));
    playAc.abort();
  } else {
    ac.abort(); // the hedge lost the rank race (or the viewer went back)
  }
  await new Promise((r) => setImmediate(r));
  // Slot 2: a real warm-up of another title, free to stand down. Slot 3: another viewer's Play.
  const realWarm = pipeline._tryCandidate(c('Other.2024.1080p.WEB-DL-NTb'), { startupPriority: 'prepare' });
  await new Promise((r) => setImmediate(r));
  const busyPlay = await gate.acquire({ priority: 'play' });
  assert.strictEqual(gate.active, 3, 'every start slot is held');
  const labels = [...gate.holders].map((h) => h.priority);
  // A second viewer presses Play on a third file.
  const t0 = Date.now();
  const secondPlay = pipeline._tryCandidate(c('Third.2024.1080p.WEB-DL-NTb'), { startupPriority: 'play' });
  await new Promise((r) => setTimeout(r, 50));
  const result = {
    labels,
    realWarmStopped: await settled(realWarm) === 'settled' ? await realWarm : null,
    secondPlayRunning: running.has('Third.2024.1080p.WEB-DL-NTb'),
    waitedMs: Date.now() - t0,
    preemptions: gate.preemptions,
  };
  // Clean up: free the held Play slot and finish every run (runs that start later included) until
  // everything settled; every slot must come back.
  busyPlay.release();
  const all = Promise.all([first, warm, realWarm, secondPlay, playOnShared].filter(Boolean));
  let done = false;
  all.then(() => { done = true; });
  for (let i = 0; i < 100 && !done; i++) {
    for (const f of finishes) f();
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.ok(done, 'every run settled');
  result.activeAfter = gate.active;
  result.holdersAfter = gate.holders.size;
  return result;
}

test('pipeline: a second viewer\'s Play stops a real warm-up, not the slot a hedge left to a warm-up', async () => {
  const r = await leftWarmUpRig('hedge');
  assert.deepStrictEqual(r.labels, ['prepare', 'prepare', 'play'], 'the hedge\'s slot is now a warm-up slot');
  assert.deepStrictEqual(r.realWarmStopped, { fail: 'cancelled: source race loser' }, 'the real warm-up stood down');
  assert.strictEqual(r.secondPlayRunning, true, `the second Play is running at once (${r.waitedMs}ms)`);
  assert.strictEqual(r.preemptions, 1);
  assert.strictEqual(r.activeAfter, 0, 'no slot leaked');
  assert.strictEqual(r.holdersAfter, 0);
});

test('pipeline: a second viewer\'s Play stops a real warm-up, not a warm-up a Play joined and left', async () => {
  const r = await leftWarmUpRig('prepare');
  assert.deepStrictEqual(r.realWarmStopped, { fail: 'cancelled: source race loser' }, 'the real warm-up stood down');
  assert.strictEqual(r.secondPlayRunning, true, `the second Play is running at once (${r.waitedMs}ms)`);
  assert.strictEqual(r.preemptions, 1);
  assert.strictEqual(r.activeAfter, 0, 'no slot leaked');
  assert.strictEqual(r.holdersAfter, 0);
});

// The pending summary promised "the work already done is kept". That is false when this Play was the
// only one opening the source: the walk lets it go at the budget.
test('pipeline walk: the ran-out-of-time message promises nothing the server may not keep', () => {
  const text = summarizeAttempts([{ fail: 'pending: walk budget (45s) ran out first — startup gate 3/3 busy, 2 waiting' }]);
  assert.match(text, /still opening sources when the start budget ran out/);
  assert.match(text, /Press Play again/);
  assert.doesNotMatch(text, /kept|usually starts at once/i, text);
});

test('probe facts: forced, SDH, default, commentary and the channel layout reach every track (brief 137 step 1)', () => {
  const { parseProbeStreams, probeCacheKey } = require('../server/transcode');
  // A saved ffprobe -show_streams shape like a WEB-DL whose FIRST English text track is the forced one.
  const probe = parseProbeStreams({
    format: { duration: '9000.5', format_name: 'matroska,webm', bit_rate: '8000000' },
    streams: [
      { codec_type: 'video', codec_name: 'h264', height: 1080, width: 1920, disposition: { default: 1 } },
      { codec_type: 'audio', codec_name: 'eac3', profile: 'Dolby Digital Plus + Dolby Atmos', channels: 6,
        channel_layout: '5.1(side)', tags: { language: 'eng' }, disposition: { default: 1, comment: 0, visual_impaired: 0 } },
      { codec_type: 'audio', codec_name: 'ac3', channels: 2, channel_layout: 'stereo',
        tags: { language: 'eng', title: 'Director Commentary' }, disposition: { default: 0, comment: 0 } },
      { codec_type: 'audio', codec_name: 'aac', channels: 2, channel_layout: 'stereo',
        tags: { language: 'eng' }, disposition: { default: 0, comment: 1 } },
      { codec_type: 'subtitle', codec_name: 'subrip', tags: { language: 'eng' }, disposition: { default: 1, forced: 1 } },
      { codec_type: 'subtitle', codec_name: 'subrip', tags: { language: 'eng' }, disposition: { default: 0, forced: 0 } },
      { codec_type: 'subtitle', codec_name: 'subrip', tags: { language: 'eng' }, disposition: { hearing_impaired: 1 } },
      { codec_type: 'subtitle', codec_name: 'subrip', tags: { language: 'eng', title: 'English [SDH]' }, disposition: {} },
      { codec_type: 'subtitle', codec_name: 'hdmv_pgs_subtitle', tags: { language: 'eng', title: 'English Forced' } },
    ],
  });
  assert.strictEqual(probe.duration, 9000.5);
  assert.deepStrictEqual(probe.audio.map((t) => [t.rel, t.channelLayout, t.default, t.comment]), [
    [0, '5.1(side)', true, false], [1, 'stereo', false, true], [2, 'stereo', false, true],
  ], 'audio rows keep layout, default and commentary (flag or title)');
  assert.strictEqual(probe.audio[0].profile, 'Dolby Digital Plus + Dolby Atmos');
  assert.deepStrictEqual(probe.subs.map((t) => [t.rel, t.text, t.forced, t.sdh, t.default]), [
    [0, true, true, false, true], [1, true, false, false, false], [2, true, false, true, false],
    [3, true, false, true, false], [4, false, true, false, false],
  ], 'subtitle rows keep forced and SDH from the flag, with the title as the fallback');
  // The probe memo key changes shape so a probe saved before these fields existed is never reused.
  assert.notStrictEqual(probeCacheKey('Probe.Key.Movie.mkv', 1234), 'Probe.Key.Movie.mkv|1234');
  assert.strictEqual(probeCacheKey('', 1), '');
});

test('lossless names with a glued channel count are read, and the Windows app is not marked down for lossless (brief 137 step 2)', () => {
  const feats = (n) => parseRelease(n).features;
  assert.ok(feats('Show.S01E10.2022.Bluray.2160p.TrueHD7.1.HDR.x265.10bit-GRP').includes('truehd'), 'TrueHD7.1');
  assert.ok(feats('Movie.2010.2160p.BluRay.TrueHDAtmos7.1-GRP').includes('truehd'), 'TrueHDAtmos7.1');
  assert.ok(feats('Movie.2010.2160p.BluRay.TrueHDAtmos7.1-GRP').includes('atmos'), 'TrueHDAtmos7.1 is Atmos');
  assert.ok(feats('Movie.2010.1080p.BluRay.DTS-HDMA7.1.x264-GRP').includes('dts-hd'), 'DTS-HDMA7.1');
  assert.ok(feats('Movie.2010.1080p.BluRay.DTSMA7.1-GRP').includes('dts-hd'), 'DTSMA7.1');
  assert.ok(feats('Movie.2010.1080p.BluRay.DTS-HD.MA7.1.x264-GRP').includes('dts-hd'), 'DTS-HD.MA7.1 still matches');
  assert.ok(!feats('Movie.2010.1080p.WEB.DTS-x264-GRP').includes('dts-hd'), 'DTS-x264 is not DTS:X');
  assert.ok(!feats('Movie.2010.1080p.BluRay.Atmospheric-GRP').includes('atmos'), 'a word that starts with atmos is not Atmos');
  assert.ok(!feats('Movie.2010.1080p.BluRay.TrueHDX-GRP').includes('truehd'));

  const name = 'Show.S01E10.2022.Bluray.2160p.TrueHD7.1.HDR.x265.10bit-GRP';
  const plain = 'Show.S01E10.2022.Bluray.2160p.DDP5.1.HDR.x265.10bit-GRP';
  const tv = { audioPassthrough: false, audioTrueHd: false };
  const tvScore = scoreRelease({ name }, tv);
  assert.ok(tvScore.reasons.some((r) => /unsupported-truehd/.test(r)), 'a no-passthrough TV gets the TrueHD rule: ' + tvScore.reasons);
  const win = { audioPassthrough: false, audioTrueHd: true, audioDecodesLossless: true };
  const winScore = scoreRelease({ name }, win);
  assert.ok(!winScore.reasons.some((r) => /unsupported-(truehd|atmos|dts-hd)/.test(r)), 'libmpv is not marked down: ' + winScore.reasons);
  assert.ok(winScore.reasons.some((r) => /decodes-lossless-audio/.test(r)), winScore.reasons);
  const atmos = 'Movie.2010.2160p.BluRay.TrueHD.7.1.Atmos.x265-GRP';
  assert.strictEqual(scoreRelease({ name: atmos }, win).score, scoreRelease({ name: atmos }, {}).score + 120 + 45,
    'on libmpv the TrueHD (-120) and Atmos (-45) penalties are gone, and nothing is added in their place');
  assert.strictEqual(scoreRelease({ name: plain }, win).score, scoreRelease({ name: plain }, {}).score, 'a lossy name scores the same on libmpv');
  const { decidePlayback, detectFfmpeg } = require('../server/transcode');
  const winCaps = { native: true, source: 'libmpv', mkv: true, mp4: true, hevc: true, aac: true, ac3: true, eac3: true, dts: true, truehd: true, passthrough: false };
  for (const n of ['Movie.2010.2160p.BluRay.TrueHD.7.1.Atmos.x265-GRP.mkv', 'Movie.2010.1080p.BluRay.DTS-HD.MA.5.1.x264-GRP.mkv']) {
    assert.strictEqual(decidePlayback(n, winCaps).method, 'direct', 'libmpv plays lossless direct: ' + n);
  }
  const exoNoPass = { ...winCaps, source: 'exo-mediacodec', truehd: false };
  if (detectFfmpeg()) assert.strictEqual(decidePlayback('Movie.2010.2160p.BluRay.TrueHD7.1.x265-GRP.mkv', exoNoPass).method, 'remux',
    'a no-passthrough Android TV still leaves direct play for TrueHD7.1');
  const ui = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
  assert.match(ui, /policy\.audioDecodesLossless = nativeDecodesAllAudio\(caps\);/, 'Play passes the libmpv decode fact to scoring');
});

test('the Windows app plays an obfuscated release with no file extension direct, not through the AAC remux (brief 137 step 2)', () => {
  const { decidePlayback } = require('../server/transcode');
  const win = { native: true, source: 'libmpv', mkv: true, mp4: true, hevc: true, aac: true, ac3: true, eac3: true, dts: true, truehd: true, passthrough: false };
  assert.strictEqual(decidePlayback('r5eKHsUGHvtkXxv', win).method, 'direct');
  assert.strictEqual(decidePlayback('Some.Film.2019.2160p.BluRay.TrueHD.7.1.Atmos-GRP', win).method, 'direct');
  const tv = { ...win, source: 'exo-mediacodec', truehd: false };
  const { detectFfmpeg } = require('../server/transcode');
  if (detectFfmpeg()) assert.strictEqual(decidePlayback('r5eKHsUGHvtkXxv', tv).method, 'remux', 'Android keeps the unknown-container remux');
  const lowPower4k = { ...win, lowPower: true, hevc: false };
  assert.notStrictEqual(decidePlayback('Film.2160p.mkv', lowPower4k).method, 'direct', 'the 4K help rule still wins');
});

test('pipeline: "Other versions" switches to the picked release without blaming the one that was playing (brief 137 step 6)', async () => {
  const pay1 = seededPayload(90 * 1024, 31);
  const pay2 = seededPayload(90 * 1024, 32);
  const pay3 = seededPayload(90 * 1024, 33);
  const r1 = nzbFor(writeRar4Store([{ name: 'A.mkv', data: pay1 }], { base: 'v1' }), 30000, 'v1');
  const r2 = nzbFor(writeRar4Store([{ name: 'B.mkv', data: pay2 }], { base: 'v2' }), 30000, 'v2');
  const r3 = nzbFor(writeRar4Store([{ name: 'C.mkv', data: pay3 }], { base: 'v3' }), 30000, 'v3');
  // r3's articles are never served: a dead pick.
  const articles = new Map([...r1.articles, ...r2.articles]);
  const mock = createMockNntp({ articles });
  const nntpPort = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port: nntpPort, tls: false }, 4);
  const ix = makeMockIndexer([
    { name: 'Movie.2024.1080p.WEB-DL.DDP5.1.H.264-FLUX', size: 7e9, nzb: r1.nzb },
    { name: 'Movie.2024.1080p.BluRay.TrueHD.7.1.Atmos.x264-NTb', size: 7e9, nzb: r2.nzb },
    { name: 'Movie.2024.1080p.BluRay.DTS-HD.MA.5.1.x264-EbP', size: 7e9, nzb: r3.nzb },
  ]);
  const ixPort = await ix.listen();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-test-'));
  const store = new Store(dir);
  const verdicts = new VerdictCache(store);
  const pipeline = new Pipeline({
    pool: () => pool, verdicts, mounts: new Map(),
    indexers: () => [{ name: 'mock', url: `http://127.0.0.1:${ixPort}`, apikey: 'k' }],
  });
  const first = await pipeline.play({ q: 'movie' }, {});
  assert.strictEqual(first.candidate.name, 'Movie.2024.1080p.WEB-DL.DDP5.1.H.264-FLUX');
  const sid = first.session.id;
  const byName = (n) => first.session.candidates.find((c) => c.name === n);
  const truehd = byName('Movie.2024.1080p.BluRay.TrueHD.7.1.Atmos.x264-NTb');
  const dts = byName('Movie.2024.1080p.BluRay.DTS-HD.MA.5.1.x264-EbP');
  assert.ok(truehd && truehd.pickKey && dts && dts.pickKey);

  await assert.rejects(() => pipeline.switchTo(sid, 'no-such-key'), /picked source not found/);
  await assert.rejects(() => pipeline.switchTo(sid, first.candidate.pickKey), /already playing that source/);
  await assert.rejects(() => pipeline.switchTo('nope', truehd.pickKey), /unknown play session/);
  const savedReasons = truehd.reasons;
  truehd.reasons = [...(savedReasons || []), 'over-cap 2160p'];
  await assert.rejects(() => pipeline.switchTo(sid, truehd.pickKey), /picked source not found/, 'never over the resolution cap');
  truehd.reasons = [...(savedReasons || []), 'over-admin-cap 2160p'];
  await assert.rejects(() => pipeline.switchTo(sid, truehd.pickKey), /picked source not found/, 'never over the admin cap');
  truehd.reasons = savedReasons;
  // Second check 3.5.6: a screen that said it has no Dolby Vision is never switched onto it (the
  // picture turns green), the same rule advance() keeps for its standby.
  const savedPolicy = first.session.policy;
  const savedAttrs = truehd.attributes;
  first.session.policy = { ...(savedPolicy || {}), dolbyVision: false };
  truehd.attributes = { ...(savedAttrs || {}), features: [...((savedAttrs && savedAttrs.features) || []), 'dovi'] };
  await assert.rejects(() => pipeline.switchTo(sid, truehd.pickKey), /picked source not found/, 'never a Dolby Vision copy on a screen without it');
  first.session.policy = { ...(savedPolicy || {}), dolbyVision: true };
  truehd.attributes = savedAttrs;
  first.session.policy = savedPolicy;

  // A dead pick fails and leaves the session on the copy that plays; nothing is demoted.
  const cursorBefore = first.session.cursor;
  await assert.rejects(() => pipeline.switchTo(sid, dts.pickKey));
  assert.strictEqual(first.session.activeCandidate.pickKey, first.candidate.pickKey, 'still on the playing copy');
  assert.strictEqual(first.session.currentMountId, first.vf.id);
  assert.strictEqual(first.session.candidates.length, 3, 'the full ranked list is back');
  assert.strictEqual(first.session.cursor, cursorBefore);

  // The real pick mounts the TrueHD release, byte-exact, at the asked position.
  const next = await pipeline.switchTo(sid, truehd.pickKey, { resumeFrac: 0.4 });
  assert.strictEqual(next.candidate.name, truehd.name);
  assert.strictEqual(next.session.query.resumeFrac, 0.4);
  const chunks = [];
  for await (const c of next.vf.read(0, next.vf.size)) chunks.push(c);
  assert.ok(Buffer.concat(chunks).equals(pay2));
  const flux = verdicts.get('t:' + normTitle('Movie.2024.1080p.WEB-DL.DDP5.1.H.264-FLUX'));
  assert.ok(!flux || !/failed|dead|blocked/i.test(String(flux.verdict || '')), 'the copy the viewer left is not marked failed');

  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
  assert.match(src, /const pickKey = b && typeof b\.pickKey === 'string' \? b\.pickKey\.slice\(0, 512\) : '';[\s\S]{0,200}return send\(ctx\.res, 400, \{ error: 'pickKey must be a string'[\s\S]{0,120}\? await pipeline\.switchTo\(ctx\.m\[1\], pickKey, \{ resumeFrac: b\.resumeFrac \}\)/,
    '/api/advance takes an optional pickKey on the same route, auth and throttle');
  pool.close(); await mock.close(); ix.server.close(); store.close();
});

test('a probe that never finished is a failure, not an empty file that gets cached (brief 137)', () => {
  const { parseProbeStreams } = require('../server/transcode');
  assert.throws(() => parseProbeStreams({}), /no audio or video stream/, 'ffprobe killed with no output');
  assert.throws(() => parseProbeStreams({ streams: [], format: { duration: '10' } }), /no audio or video stream/);
  assert.throws(() => parseProbeStreams({ streams: [{ codec_type: 'subtitle', codec_name: 'subrip' }] }), /no audio or video stream/);
  assert.strictEqual(parseProbeStreams({ streams: [{ codec_type: 'audio', codec_name: 'aac', channels: 2 }] }).audio.length, 1, 'an audio-only file is a real answer');
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
  assert.match(src, /probeTracks\(selfUrl\)\.then\(\(t\) => \{[\s\S]{0,120}rememberProbe\(probeCacheKey\(vf\.name, vf\.size\), t\);[\s\S]{0,200}\}\)\.catch\(/,
    'only a probe that resolved is remembered');
});

test('a failed track probe waits a minute before the next one, so seeks do not re-probe (second check 3.5.6)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
  assert.match(src, /function probeFailedRecently\(vf, now = Date\.now\(\)\) \{\s*return !!\(vf && vf\._probeFailedAt && now - vf\._probeFailedAt < PROBE_RETRY_MS\);\s*\}/);
  // The remux route: every seek restarts the remux, and a 4K source whose probe cannot finish in 30 s
  // used to start another startup-lane probe beside each seek.
  assert.match(src, /if \(!vf\._tracks && detectFfprobe\(\) && !vf\._probing && !probeFailedRecently\(vf\)\) \{\s*vf\._probing = true;\s*probeTracks\(selfUrl\)\.then\(\(t\) => \{[\s\S]{0,200}\}\)\.catch\(\(\) => \{ vf\._probeFailedAt = Date\.now\(\); \}\)\.finally/);
  // The shared menu probe: a failure is remembered the same way, and a recent one answers at once.
  assert.match(src, /function probeMountTracks\(vf, uid\) \{[\s\S]{0,400}if \(probeFailedRecently\(vf\)\) return Promise\.reject\(new Error\('track probe failed a moment ago'\)\);[\s\S]{0,900}\}\)\.catch\(\(e\) => \{ vf\._probeFailedAt = Date\.now\(\); throw e; \}\)\.finally\(\(\) => \{ vf\._tracksProbe = null; \}\);/);
});

test('scoring TRaSH defaults: 3D split-screen blocked, individual default groups removable, and built-in rules toggleable', () => {
  const { BUILTIN_SCORING_RULES, DEFAULT_TRUSTED_GROUPS, DEFAULT_AVOID_GROUPS } = require('../server/scoring');
  assert.ok(BUILTIN_SCORING_RULES.length >= 8, 'exposes built-in TRaSH press-play rules');
  assert.ok(DEFAULT_TRUSTED_GROUPS.includes('FLUX') && DEFAULT_TRUSTED_GROUPS.includes('CMRG'), 'TRaSH trusted groups included');
  assert.ok(DEFAULT_AVOID_GROUPS.includes('YTS') && DEFAULT_AVOID_GROUPS.includes('PSA'), 'TRaSH avoid groups included');

  // 3D Half-SBS / Half-OU blocked by default, without false-matching plain 2D releases of a "3D" title.
  const sbs = scoreRelease({ name: 'Avatar.2009.1080p.BluRay.3D.HSBS.x264-GRP', sizeBytes: 8e9 }, {});
  assert.ok(sbs.score < -5000, '3D HSBS release is blocked from auto-play by default');
  assert.ok(sbs.reasons.some((r) => r.includes('3d-format')), 'names 3d-format reason');
  const title3d = scoreRelease({ name: 'Step.Up.3D.2010.1080p.WEB-DL.H.264-NTb', sizeBytes: 6e9 }, {});
  assert.ok(title3d.score > 0 && !title3d.reasons.some((r) => r.includes('3d-format')),
    'plain 2D rip of a movie with "3D" in the title is NOT blocked');
  const sbsAllowed = scoreRelease({ name: 'Avatar.2009.1080p.BluRay.3D.HSBS.x264-GRP', sizeBytes: 8e9 },
    { customScoring: { disabledRules: ['3d'] } });
  assert.ok(sbsAllowed.score > 0, 'disabling 3d rule removes the -8000 penalty');

  // Removing a default Trusted or Avoid group with replaceDefaultGroups truly zeros its built-in score.
  const ytsDefault = scoreRelease({ name: 'Movie.2024.1080p.WEB-DL.H.264-YTS', sizeBytes: 6e9 }, {});
  assert.ok(ytsDefault.reasons.some((r) => r.includes('group YTS') && r.includes('-50')), 'YTS penalized by default');
  const ytsRemoved = scoreRelease({ name: 'Movie.2024.1080p.WEB-DL.H.264-YTS', sizeBytes: 6e9 }, {
    customScoring: {
      replaceDefaultGroups: true,
      groupsTrusted: DEFAULT_TRUSTED_GROUPS,
      groupsAvoid: DEFAULT_AVOID_GROUPS.filter((g) => g !== 'YTS'),
    },
  });
  assert.ok(!ytsRemoved.reasons.some((r) => r.includes('group YTS')), 'removing YTS from avoid removes its -50 penalty');

  const fluxRemoved = scoreRelease({ name: 'Movie.2024.1080p.WEB-DL.H.264-FLUX', sizeBytes: 6e9 }, {
    customScoring: {
      replaceDefaultGroups: true,
      groupsTrusted: DEFAULT_TRUSTED_GROUPS.filter((g) => g !== 'FLUX'),
      groupsAvoid: DEFAULT_AVOID_GROUPS,
    },
  });
  assert.ok(!fluxRemoved.reasons.some((r) => r.includes('group FLUX')), 'removing FLUX from trusted removes its +25 bonus');

  // Built-in TRaSH rules can be toggled off individually (e.g. 1080p HEVC, stream-first-remux, hardcoded-subs).
  const hevcOff = scoreRelease({ name: 'Movie.2024.1080p.WEB-DL.HEVC.x265-GRP', sizeBytes: 4e9 },
    { customScoring: { disabledRules: ['hevc-at-hd'] } });
  assert.ok(!hevcOff.reasons.some((r) => r.includes('hevc-at-hd')), 'hevc-at-hd can be toggled off');
  const remuxOff = scoreRelease({ name: 'Movie.2024.2160p.UHD.BluRay.REMUX.HEVC-GRP', sizeBytes: 18e9 },
    { customScoring: { disabledRules: ['stream-first-remux'] } });
  assert.ok(!remuxOff.reasons.some((r) => r.includes('stream-first-remux')), 'stream-first-remux can be toggled off');
});
