'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  BUILTIN_TORRENT_SOURCES,
  BACKOFF_STEPS_MS,
  normalizeBuiltInTorrentConfig,
  getBuiltInTorrentSettings,
  builtInSourceStatusSnapshot,
  validateSourceUrlOrThrow,
  detectBlockOrRateLimit,
  parseTorrentioResponse,
  parseTorrentsCsvResponse,
  parseKnabenResponse,
  parseApibayResponse,
  parseYtsResponse,
  parseEztvResponse,
  parseNyaaRss,
  dedupeTorrentResults,
  searchBuiltInTorrents,
  testBuiltInSource,
  clearBuiltInSearchCache,
  resetBuiltInHealth,
  looksLikeSeasonPackName,
  DebridMemory,
} = require('../server/torrents');
const {
  pickDebridFile,
  searchDebridCloud,
  clearDebridCloudCache,
} = require('../server/debrid');
const { Pipeline, candidateKey, nzbVerdictKey } = require('../server/pipeline');
const { Store, VerdictCache } = require('../server/store');
const { bootServer, setupAdmin, httpJson } = require('./helpers');

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

const H1 = '1111111111111111111111111111111111111111';
const H2 = '2222222222222222222222222222222222222222';
const H3 = '3333333333333333333333333333333333333333';
const H4 = '4444444444444444444444444444444444444444';
const H5 = '5555555555555555555555555555555555555555';

test('torrents.js: parses all 7 API-first adapters accurately', () => {
  // 0a. Torrentio Stremio stream JSON (4K HDR + [PACK] filename hint)
  const torrentio = parseTorrentioResponse({
    streams: [
      {
        name: 'Torrentio\n4k HDR',
        title: 'The.Matrix.1999.2160p.UHD.BluRay.x265.10bit.HDR.TrueHD.7.1.Atmos-IAMABLE\n👤 134 💾 35.09 GB ⚙️ RARBG',
        infoHash: H1.toUpperCase(),
        behaviorHints: { filename: 'The.Matrix.1999.2160p.UHD.BluRay.X265-IAMABLE.mkv' },
      },
      {
        name: 'Torrentio\n4k HDR',
        title: '[PACK] The Matrix 4K UHD Collection (1999-2003)\n👤 80 💾 4.98 GB ⚙️ 1337x',
        infoHash: H2,
        behaviorHints: { filename: 'The Matrix (1999) (2160p HDR BDRip x265 10bit DTS).mkv' },
      },
    ],
  }, { imdb: 'tt0133093' });
  assert.equal(torrentio.length, 2);
  assert.equal(torrentio[0].infoHash, H1);
  assert.equal(torrentio[0].seeders, 134);
  assert.ok(torrentio[0].sizeBytes > 35e9 && torrentio[0].sizeBytes < 36e9);
  assert.equal(torrentio[0].builtInSource, 'torrentio');
  assert.equal(torrentio[0].imdb, 'tt0133093');
  assert.match(torrentio[1].name, /The Matrix \(1999\) \(2160p HDR BDRip x265 10bit DTS\)/);

  // 0b. Torrents-CSV JSON (strips site prefix cleanly)
  const tcsv = parseTorrentsCsvResponse({
    torrents: [
      {
        infohash: H3,
        name: 'www.UIndex.org - Game of Thrones S01E01 Winter Is Coming 1080p BluRay x264-OFT',
        size_bytes: 2_862_479_800,
        seeders: 38,
        leechers: 24,
        created_unix: 1700000000,
      },
    ],
  });
  assert.equal(tcsv.length, 1);
  assert.equal(tcsv[0].infoHash, H3);
  assert.equal(tcsv[0].name, 'Game of Thrones S01E01 Winter Is Coming 1080p BluRay x264-OFT');
  assert.equal(tcsv[0].sizeBytes, 2_862_479_800);
  assert.equal(tcsv[0].seeders, 38);
  assert.equal(tcsv[0].builtInSource, 'torrentscsv');

  // 1. Knaben JSON
  const knaben = parseKnabenResponse({
    hits: [
      {
        title: 'Inception.2010.2160p.BluRay.REMUX.HEVC-EPSiLON',
        hash: H1.toUpperCase(),
        bytes: 58_000_000_000,
        seeders: 74,
        peers: 12,
        date: '2024-01-02T00:00:00Z',
      },
      { title: 'Missing hash row', bytes: 1000 },
    ],
  });
  assert.equal(knaben.length, 1);
  assert.equal(knaben[0].infoHash, H1);
  assert.equal(knaben[0].sizeBytes, 58_000_000_000);
  assert.equal(knaben[0].seeders, 74);
  assert.equal(knaben[0].builtInSource, 'knaben');
  assert.equal(knaben[0].sourceKind, 'debrid');

  // 2. APIBay JSON (skips dummy id="0" / all-zero hash)
  const apibay = parseApibayResponse([
    { id: '0', name: 'No results returned', info_hash: '0000000000000000000000000000000000000000', size: '0', seeders: '0' },
    { id: '991', name: 'Inception.2010.1080p.BluRay.x264-SPARKS', info_hash: H2, size: '10500000000', seeders: '140', leechers: '15', imdb: 'tt1375666', added: '1700000000' },
  ]);
  assert.equal(apibay.length, 1);
  assert.equal(apibay[0].infoHash, H2);
  assert.equal(apibay[0].seeders, 140);
  assert.equal(apibay[0].imdb, 'tt1375666');
  assert.equal(apibay[0].builtInSource, 'apibay');

  // 3. YTS JSON (synthesizes structured movie release name)
  const yts = parseYtsResponse({
    status: 'ok',
    data: {
      movies: [
        {
          title_english: 'Inception',
          year: 2010,
          imdb_code: 'tt1375666',
          torrents: [
            { hash: H3, quality: '2160p', type: 'bluray', video_codec: 'x265', bit_depth: '10', audio_channels: '5.1', size_bytes: 7_200_000_000, seeds: 210, peers: 30 },
            { hash: H4, quality: '1080p', type: 'web', video_codec: 'x264', size_bytes: 2_300_000_000, seeds: 95, peers: 10 },
          ],
        },
      ],
    },
  });
  assert.equal(yts.length, 2);
  assert.match(yts[0].name, /Inception 2010 2160p BluRay x265 10bit 5\.1-YTS/);
  assert.equal(yts[0].infoHash, H3);
  assert.equal(yts[0].imdb, 'tt1375666');
  assert.match(yts[1].name, /Inception 2010 1080p WEB-DL x264-YTS/);

  // 4. EZTV JSON (filters by requested season)
  const eztv = parseEztvResponse({
    torrents: [
      { title: 'Breaking.Bad.S01E01.1080p.BluRay.x264', hash: H1, season: '1', episode: '1', size_bytes: '3200000000', seeds: 80, peers: 9, imdb_id: '0903747', date_released_unix: 1700000000 },
      { title: 'Breaking.Bad.S02E01.1080p.BluRay.x264', hash: H2, season: '2', episode: '1', size_bytes: '3100000000', seeds: 60, peers: 5, imdb_id: '0903747' },
    ],
  }, { season: 1 });
  assert.equal(eztv.length, 1);
  assert.equal(eztv[0].infoHash, H1);
  assert.equal(eztv[0].imdb, 'tt0903747');
  assert.equal(eztv[0].builtInSource, 'eztv');

  // 5. Nyaa RSS XML
  const nyaaXml = `<?xml version="1.0" encoding="UTF-8"?>
  <rss version="2.0" xmlns:nyaa="https://nyaa.si/xmlns/nyaa">
    <channel>
      <item>
        <title>[SubsPlease] Frieren - 01 (1080p) [ABC12345].mkv</title>
        <nyaa:infoHash>${H5}</nyaa:infoHash>
        <nyaa:size>1.4 GiB</nyaa:size>
        <nyaa:seeders>312</nyaa:seeders>
        <nyaa:leechers>20</nyaa:leechers>
        <pubDate>Fri, 29 Sep 2023 15:00:00 -0000</pubDate>
      </item>
    </channel>
  </rss>`;
  const nyaa = parseNyaaRss(nyaaXml);
  assert.equal(nyaa.length, 1);
  assert.equal(nyaa[0].infoHash, H5);
  assert.equal(nyaa[0].seeders, 312);
  assert.ok(nyaa[0].sizeBytes > 1.4e9 && nyaa[0].sizeBytes < 1.6e9);
  assert.equal(nyaa[0].builtInSource, 'nyaa');
});

test('torrents.js: media-type routing queries only matching sources', async () => {
  clearBuiltInSearchCache();
  resetBuiltInHealth();
  const calls = [];
  const fakeHttp = async (url, opts = {}) => {
    calls.push({ url, method: opts.method || 'GET' });
    if (url.includes('torrentio')) return { status: 200, json: { streams: [] }, text: '{"streams":[]}', contentType: 'application/json' };
    if (url.includes('torrents-csv')) return { status: 200, json: { torrents: [] }, text: '{"torrents":[]}', contentType: 'application/json' };
    if (url.includes('knaben')) return { status: 200, json: { hits: [] }, text: '{"hits":[]}', contentType: 'application/json' };
    if (url.includes('apibay')) return { status: 200, json: [], text: '[]', contentType: 'application/json' };
    if (url.includes('yts') || url.includes('accel.li')) return { status: 200, json: { data: { movies: [] } }, text: '{"data":{"movies":[]}}', contentType: 'application/json' };
    if (url.includes('eztv')) return { status: 200, json: { torrents: [] }, text: '{"torrents":[]}', contentType: 'application/json' };
    if (url.includes('nyaa')) return { status: 200, text: '<rss><channel></channel></rss>', contentType: 'application/xml' };
    return { status: 404, text: '' };
  };

  // Movie -> Torrentio, Knaben, Torrents-CSV, APIBay, YTS (NOT EZTV, NOT Nyaa)
  const mv = await searchBuiltInTorrents({ enabled: true }, { q: 'Inception 2010', imdbid: 'tt1375666', mediaType: 'movie' }, { httpFn: fakeHttp, bypassCache: true });
  assert.deepEqual([...mv.sourcesQueried].sort(), ['apibay', 'knaben', 'torrentio', 'torrentscsv', 'yts']);

  // TV with IMDb + season/ep -> Torrentio, Knaben, Torrents-CSV, APIBay, EZTV (NOT YTS, NOT Nyaa)
  const tv = await searchBuiltInTorrents({ enabled: true }, { q: 'Breaking Bad S01E01', imdbid: 'tt0903747', mediaType: 'tv', season: 1, ep: 1 }, { httpFn: fakeHttp, bypassCache: true });
  assert.deepEqual([...tv.sourcesQueried].sort(), ['apibay', 'eztv', 'knaben', 'torrentio', 'torrentscsv']);

  // TV without IMDb -> skips EZTV and Torrentio
  const tvNoImdb = await searchBuiltInTorrents({ enabled: true }, { q: 'Some Show S01E01', mediaType: 'tv', season: 1, ep: 1 }, { httpFn: fakeHttp, bypassCache: true });
  assert.deepEqual([...tvNoImdb.sourcesQueried].sort(), ['apibay', 'knaben', 'torrentscsv']);

  // Anime with IMDb -> Torrentio, Knaben, Torrents-CSV, APIBay, EZTV, Nyaa (NOT YTS)
  const anime = await searchBuiltInTorrents({ enabled: true }, { q: 'Frieren S01E01', imdbid: 'tt22248376', mediaType: 'anime', isAnime: true, season: 1, ep: 1 }, { httpFn: fakeHttp, bypassCache: true });
  assert.deepEqual([...anime.sourcesQueried].sort(), ['apibay', 'eztv', 'knaben', 'nyaa', 'torrentio', 'torrentscsv']);

  // Animation movie (mediaType: movie + isAnime: true) -> includes Torrentio, Torrents-CSV, YTS, and Nyaa
  const animeMovie = await searchBuiltInTorrents({ enabled: true }, { q: 'Spirited Away 2001', imdbid: 'tt0245429', mediaType: 'movie', isAnime: true }, { httpFn: fakeHttp, bypassCache: true });
  assert.deepEqual([...animeMovie.sourcesQueried].sort(), ['apibay', 'knaben', 'nyaa', 'torrentio', 'torrentscsv', 'yts']);

  // Bare episode token ("S01E01" with imdbid) skips text-only Knaben/Torrents-CSV/APIBay/Nyaa and queries IMDb-exact Torrentio + EZTV
  const bareEp = await searchBuiltInTorrents({ enabled: true }, { q: 'S01E01', imdbid: 'tt18224594', mediaType: 'tv', season: 1, ep: 1 }, { httpFn: fakeHttp, bypassCache: true });
  assert.deepEqual([...bareEp.sourcesQueried].sort(), ['eztv', 'torrentio']);

  // Audiobook -> Knaben, Torrents-CSV, APIBay (NOT Torrentio/YTS/EZTV/Nyaa)
  const book = await searchBuiltInTorrents({ enabled: true }, { q: 'Dune Frank Herbert', mediaType: 'audiobook' }, { httpFn: fakeHttp, bypassCache: true });
  assert.deepEqual([...book.sourcesQueried].sort(), ['apibay', 'knaben', 'torrentscsv']);
  assert.ok(calls.length > 0);
});

test('torrents.js: concurrent identical searches coalesce into one in-flight fan-out', async () => {
  clearBuiltInSearchCache();
  resetBuiltInHealth();
  let httpCalls = 0;
  const slowHttp = async (url) => {
    httpCalls++;
    await new Promise((r) => setTimeout(r, 40));
    if (url.includes('torrentio')) return { status: 200, json: { streams: [] }, text: '{}', contentType: 'application/json' };
    if (url.includes('torrents-csv')) return { status: 200, json: { torrents: [] }, text: '{}', contentType: 'application/json' };
    if (url.includes('knaben')) return { status: 200, json: { hits: [{ title: 'Blade.Runner.2099.S01E01.2160p', hash: H1, bytes: 12e9, seeders: 60 }] }, text: '{}', contentType: 'application/json' };
    if (url.includes('eztv')) return { status: 200, json: { torrents: [] }, text: '{}', contentType: 'application/json' };
    return { status: 200, json: [], text: '[]', contentType: 'application/json' };
  };
  const params = { q: 'Blade Runner 2099 S01E01', imdbid: 'tt18224594', mediaType: 'tv', season: 1, ep: 1 };
  const [a, b] = await Promise.all([
    searchBuiltInTorrents({ enabled: true }, params, { httpFn: slowHttp }),
    searchBuiltInTorrents({ enabled: true }, params, { httpFn: slowHttp }),
  ]);
  assert.equal(httpCalls, 5, 'concurrent calls must share one 5-source fan-out instead of 10 calls');
  assert.equal(a.results.length, 1);
  assert.equal(b.results.length, 1);
  assert.equal(b.cached, true);
});

test('torrents.js: Cloudflare / 403 / 429 exponential backoff, 0ms cooldown skip, and admin Test recovery', async () => {
  clearBuiltInSearchCache();
  resetBuiltInHealth();

  assert.ok(detectBlockOrRateLimit(403, '', 'text/plain', 'json'));
  assert.ok(detectBlockOrRateLimit(429, '', 'text/plain', 'json'));
  assert.ok(detectBlockOrRateLimit(503, '', 'text/plain', 'json'));
  assert.ok(detectBlockOrRateLimit(200, '<!doctype html><title>Just a moment...</title><div class="cf-chl"></div>', 'text/html', 'json'));
  assert.equal(detectBlockOrRateLimit(200, '{"hits":[]}', 'application/json', 'json'), '');

  let knabenCalls = 0;
  let knabenMode = 'cf';
  const fakeHttp = async (url) => {
    if (url.includes('knaben')) {
      knabenCalls++;
      if (knabenMode === 'cf') {
        return { status: 403, text: '<html><title>Just a moment...</title></html>', contentType: 'text/html' };
      }
      if (knabenMode === '429') {
        return { status: 429, text: 'Too Many Requests', contentType: 'text/plain' };
      }
      return {
        status: 200,
        json: { hits: [{ title: 'Inception.2010.1080p.BluRay.x264', hash: H1, bytes: 9e9, seeders: 50 }] },
        text: JSON.stringify({ hits: [{ title: 'Inception.2010.1080p.BluRay.x264', hash: H1, bytes: 9e9, seeders: 50 }] }),
        contentType: 'application/json',
      };
    }
    return { status: 200, json: [], text: '[]', contentType: 'application/json' };
  };

  const onlyKnaben = {
    enabled: true,
    sources: Object.fromEntries(BUILTIN_TORRENT_SOURCES.map((s) => [s.id, { enabled: s.id === 'knaben' }])),
  };

  // Strike 1: HTTP 403 Cloudflare -> cooling for 2m
  const r1 = await searchBuiltInTorrents(onlyKnaben, { q: 'Inception 2010', imdbid: 'tt1375666', mediaType: 'movie' }, { httpFn: fakeHttp, bypassCache: true });
  assert.equal(knabenCalls, 1);
  assert.equal(r1.errors.length, 1);
  const h1 = builtInSourceStatusSnapshot('knaben');
  assert.equal(h1.state, 'cooling');
  assert.equal(h1.strikes, 1);
  assert.ok(h1.cooldownRemainingSec > 60 && h1.cooldownRemainingSec <= BACKOFF_STEPS_MS[0] / 1000 + 2);

  // Immediately re-querying must skip Knaben in 0ms with 0 HTTP calls
  const r2 = await searchBuiltInTorrents(onlyKnaben, { q: 'Dune 2021', imdbid: 'tt1160419', mediaType: 'movie' }, { httpFn: fakeHttp, bypassCache: true });
  assert.equal(knabenCalls, 1, 'cooling source must not receive outbound HTTP call');
  assert.deepEqual(r2.sourcesQueried, []);

  // Strike 2 via admin Test on 429 -> escalates to 'blocked' (10m)
  knabenMode = '429';
  const tFail = await testBuiltInSource('knaben', { httpFn: fakeHttp });
  assert.equal(tFail.ok, false);
  assert.equal(knabenCalls, 2);
  assert.equal(tFail.health.state, 'blocked');
  assert.equal(tFail.health.strikes, 2);
  assert.ok(tFail.health.cooldownRemainingSec > BACKOFF_STEPS_MS[0] / 1000);

  // Recovery via admin Test when source returns 200 OK -> bypasses cooldown & resets strikes to 0
  knabenMode = 'ok';
  const tOk = await testBuiltInSource('knaben', { httpFn: fakeHttp });
  assert.equal(tOk.ok, true);
  assert.equal(tOk.hits, 1);
  assert.equal(tOk.health.state, 'ready');
  assert.equal(tOk.health.strikes, 0);
  assert.equal(tOk.health.cooldownRemainingSec, 0);
});

test('torrents.js: in-memory search cache serves repeat calls with 0 outbound HTTP calls + dedupe consensus', async () => {
  clearBuiltInSearchCache();
  resetBuiltInHealth();
  let outboundCalls = 0;
  const fakeHttp = async (url) => {
    outboundCalls++;
    if (url.includes('knaben')) {
      return {
        status: 200,
        json: { hits: [{ title: 'Inception 2010', hash: H1, bytes: 10e9, seeders: 40 }] },
        text: '{}',
        contentType: 'application/json',
      };
    }
    if (url.includes('apibay')) {
      return {
        status: 200,
        json: [{ id: '1', name: 'Inception.2010.2160p.BluRay.REMUX.HDR.HEVC-EPSiLON', info_hash: H1, size: '52000000000', seeders: '125', leechers: '10', imdb: 'tt1375666' }],
        text: '[]',
        contentType: 'application/json',
      };
    }
    if (url.includes('yts') || url.includes('accel.li')) {
      return {
        status: 200,
        json: { data: { movies: [{ title: 'Inception', year: 2010, imdb_code: 'tt1375666', torrents: [{ hash: H1, quality: '2160p', type: 'bluray', size_bytes: 7e9, seeds: 90 }] }] } },
        text: '{}',
        contentType: 'application/json',
      };
    }
    return { status: 200, json: [], text: '[]', contentType: 'application/json' };
  };

  const first = await searchBuiltInTorrents({ enabled: true }, { q: 'Inception 2010', imdbid: 'tt1375666', mediaType: 'movie' }, { httpFn: fakeHttp });
  assert.equal(first.cached, false);
  assert.equal(outboundCalls, 5);
  assert.equal(first.results.length, 1, 'same infoHash across 3 matching movie sources dedupes to 1 candidate');
  assert.equal(first.results[0].sourceCount, 3);
  assert.equal(first.results[0].seeders, 125);
  assert.equal(first.results[0].sizeBytes, 52_000_000_000);
  assert.match(first.results[0].name, /2160p\.BluRay\.REMUX/, 'keeps richest release title');

  const second = await searchBuiltInTorrents({ enabled: true }, { q: 'Inception 2010', imdbid: 'tt1375666', mediaType: 'movie' }, { httpFn: fakeHttp });
  assert.equal(second.cached, true);
  assert.equal(outboundCalls, 5, 'cached search must make 0 outbound calls');
  assert.equal(second.results.length, 1);

  clearBuiltInSearchCache();
  await searchBuiltInTorrents({ enabled: true }, { q: 'Inception 2010', imdbid: 'tt1375666', mediaType: 'movie' }, { httpFn: fakeHttp });
  assert.equal(outboundCalls, 10, 'clearing cache allows fresh search');
});

test('DebridMemory: remembers season pack across episodes, persists tiny JSON, and enforces cap', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-dmem-'));
  try {
    const store = new Store(dir);
    const mem = new DebridMemory(store, { maxEntries: 5 });

    assert.equal(looksLikeSeasonPackName('Severance.S01.2160p.ATVP.WEB-DL.DDP5.1.H.265-NTb', 1), true);
    assert.equal(looksLikeSeasonPackName('Severance.S01E01.2160p.ATVP.WEB-DL.H.265-NTb', 1), false);

    // Record S01E01 resolved from a season pack
    const ok = mem.record({
      hash: H1,
      name: 'Severance.S01.2160p.ATVP.WEB-DL.DDP5.1.H.265-NTb',
      size: 42_000_000_000,
      provider: 'realdebrid',
      imdbId: 'tt11280740',
      season: 1,
      ep: 1,
      now: 1000,
    });
    assert.equal(ok, true);

    // Lookup for S01E02 immediately returns the remembered season pack
    const ep2 = mem.lookup({ imdbId: 'tt11280740', season: 1, ep: 2 });
    assert.equal(ep2.length, 1);
    assert.equal(ep2[0].infoHash, H1);
    assert.equal(ep2[0].fromMemory, true);
    assert.equal(ep2[0].cached, true);
    assert.equal(ep2[0].rememberedPack, true);
    assert.equal(ep2[0].rememberedProvider, 'realdebrid');

    // Different season does not match
    assert.equal(mem.lookup({ imdbId: 'tt11280740', season: 2, ep: 1 }).length, 0);

    // Reload from disk verifies JSON persistence
    store.flush('debrid-memory');
    const memReloaded = new DebridMemory(new Store(dir), { maxEntries: 5 });
    assert.equal(memReloaded.lookup({ imdbId: 'tt11280740', season: 1, ep: 7 }).length, 1);

    // Cap enforcement evicts oldest entries
    for (let i = 0; i < 8; i++) {
      const hash = String(i + 1).repeat(40);
      memReloaded.record({
        hash,
        name: `Movie.${2010 + i}.1080p.BluRay.x264`,
        imdbId: `tt100000${i}`,
        now: 2000 + i * 100,
      });
    }
    assert.equal(memReloaded.size(), 5);
    store.flush();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('debrid.js: searchDebridCloud fetches ready cloud items across providers, caches, and never throws', async () => {
  clearDebridCloudCache();
  let rdCalls = 0;
  const fakeHttp = async (url) => {
    if (url.includes('real-debrid.com/rest/1.0/torrents')) {
      rdCalls++;
      return {
        status: 200,
        json: [
          { hash: H1, filename: 'Dune.2021.2160p.BluRay.REMUX.mkv', bytes: 60e9, status: 'downloaded' },
          { hash: H2, filename: 'Incomplete.2021.mkv', bytes: 1e9, status: 'downloading' },
        ],
      };
    }
    if (url.includes('torbox.app/v1/api/torrents/mylist')) {
      return {
        status: 200,
        json: {
          success: true,
          data: [
            { hash: H3, name: 'Severance.S01.2160p.WEB-DL', size: 35e9, download_present: true, cached: true },
            { hash: H4, name: 'Queued.Show.S01', size: 10e9, download_present: false, cached: false },
          ],
        },
      };
    }
    if (url.includes('alldebrid.com/v4/magnet/status')) {
      return { status: 500, json: null }; // error must not throw
    }
    return { status: 404, json: null };
  };

  const providers = [
    { type: 'realdebrid', name: 'RD', apiKey: 'rd_cloud_key', enabled: true },
    { type: 'torbox', name: 'TB', apiKey: 'tb_cloud_key', enabled: true },
    { type: 'alldebrid', name: 'AD', apiKey: 'ad_cloud_key', enabled: true },
  ];

  const first = await searchDebridCloud(providers, { httpFn: fakeHttp });
  assert.equal(first.length, 2);
  const rdRow = first.find((r) => r.infoHash === H1);
  const tbRow = first.find((r) => r.infoHash === H3);
  assert.ok(rdRow && rdRow.fromCloud && rdRow.cached && rdRow._cachedOn.has('realdebrid'));
  assert.ok(tbRow && tbRow.fromCloud && tbRow.cached && tbRow._cachedOn.has('torbox'));
  assert.equal(rdCalls, 1);

  // Second call within 60s hits cloud cache
  const second = await searchDebridCloud(providers, { httpFn: fakeHttp });
  assert.equal(second.length, 2);
  assert.equal(rdCalls, 1);
  clearDebridCloudCache();
});

test('Pipeline: Debrid-only without Prowlarr, consensus ranking, season-pack memory reuse, and usenet_first fast-path abort', async () => {
  clearBuiltInSearchCache();
  resetBuiltInHealth();
  clearDebridCloudCache();

  const payload = Buffer.from('SEASON_PACK_STREAM_BYTES_0123456789'.repeat(1024));
  const streamSrv = http.createServer((req, res) => {
    const range = req.headers.range;
    if (range) {
      const m = /bytes=(\d+)-(\d*)/.exec(range);
      const start = Number(m[1]);
      const end = m[2] ? Math.min(payload.length - 1, Number(m[2])) : payload.length - 1;
      const slice = payload.subarray(start, end + 1);
      res.writeHead(206, { 'Content-Range': `bytes ${start}-${end}/${payload.length}`, 'Content-Length': String(slice.length) });
      res.end(slice);
      return;
    }
    res.writeHead(200, { 'Content-Length': String(payload.length) });
    res.end(payload);
  });
  const streamPort = await listen(streamSrv);

  const nzbSrv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    res.end(`<?xml version="1.0"?><rss><channel>
      <item>
        <title>Inception.2010.2160p.BluRay.REMUX.HEVC-EPSiLON</title>
        <enclosure url="http://127.0.0.1/nzb/inception" length="55000000000" type="application/x-nzb"/>
      </item>
    </channel></rss>`);
  });
  const nzbPort = await listen(nzbSrv);

  const pipeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-torrents-pipe-'));
  const pipeStore = new Store(pipeDir);
  const debridMemory = new DebridMemory(pipeStore);

  try {
    const rdProv = { type: 'realdebrid', name: 'Real-Debrid', apiKey: 'rd_test_key', enabled: true };
    const fakeDebridHttp = async (url, opts = {}) => {
      if (url.includes('/torrents?limit=100')) return { status: 200, json: [] };
      if (url.endsWith('/torrents/addMagnet')) return { status: 201, json: { id: 'RD_PACK_1' } };
      if (url.endsWith('/torrents/info/RD_PACK_1')) {
        return {
          status: 200,
          json: {
            id: 'RD_PACK_1',
            status: 'downloaded',
            links: ['https://real-debrid.com/d/PACK_EP1', 'https://real-debrid.com/d/PACK_EP2'],
            files: [
              { id: 1, path: '/Severance.S01/Severance.S01E01.2160p.WEB-DL.mkv', bytes: 4_100_000_000, selected: 1 },
              { id: 2, path: '/Severance.S01/Severance.S01E02.2160p.WEB-DL.mkv', bytes: 4_200_000_000, selected: 1 },
            ],
          },
        };
      }
      if (url.endsWith('/torrents/selectFiles/RD_PACK_1')) return { status: 204, json: null };
      if (url.endsWith('/unrestrict/link')) {
        return { status: 200, json: { download: `http://127.0.0.1:${streamPort}/ep.mkv`, filename: 'Severance.S01E01.2160p.WEB-DL.mkv', filesize: payload.length } };
      }
      return { status: 404, json: null };
    };

    let torrentMode = 'consensus';
    let slowAborted = false;
    let builtInOutboundCalls = 0;
    const fakeTorrentHttp = async (url, opts = {}) => {
      builtInOutboundCalls++;
      if (torrentMode === 'slow') {
        return new Promise((resolve, reject) => {
          const t = setTimeout(() => resolve({ status: 200, json: { hits: [] }, text: '{"hits":[]}', contentType: 'application/json' }), 2500);
          if (opts.signal) {
            opts.signal.addEventListener('abort', () => {
              clearTimeout(t);
              slowAborted = true;
              const e = new Error('request aborted');
              e.code = 'ABORT_ERR';
              reject(e);
            }, { once: true });
          }
        });
      }
      if (torrentMode === 'empty') {
        return { status: 200, json: url.includes('knaben') ? { hits: [] } : [], text: '[]', contentType: 'application/json' };
      }
      if (torrentMode === 'pack') {
        if (url.includes('knaben')) {
          return {
            status: 200,
            json: { hits: [{ title: 'Severance.S01.2160p.ATVP.WEB-DL.DDP5.1.H.265-NTb', hash: H5, bytes: 38e9, seeders: 95 }] },
            text: '{}',
            contentType: 'application/json',
          };
        }
        return { status: 200, json: url.includes('eztv') ? { torrents: [] } : [], text: '[]', contentType: 'application/json' };
      }
      // consensus mode: H1 appears on Knaben + APIBay (consensus=2); H2 only on Knaben (same quality)
      if (url.includes('knaben')) {
        return {
          status: 200,
          json: {
            hits: [
              { title: 'Inception.2010.1080p.WEB-DL.DDP5.1.H.264-NTb', hash: H2, bytes: 8_200_000_000, seeders: 45 },
              { title: 'Inception.2010.1080p.WEB-DL.DDP5.1.H.264-FLUX', hash: H1, bytes: 8_200_000_000, seeders: 45 },
            ],
          },
          text: '{}',
          contentType: 'application/json',
        };
      }
      if (url.includes('apibay')) {
        return {
          status: 200,
          json: [{ id: '2', name: 'Inception.2010.1080p.WEB-DL.DDP5.1.H.264-FLUX', info_hash: H1, size: '8200000000', seeders: '45', imdb: 'tt1375666' }],
          text: '[]',
          contentType: 'application/json',
        };
      }
      return { status: 200, json: { data: { movies: [] } }, text: '{}', contentType: 'application/json' };
    };

    let priority = 'auto';
    let indexers = [];
    const pipe = new Pipeline({
      pool: () => { throw new Error('no usenet providers configured'); },
      verdicts: new VerdictCache(pipeStore),
      mounts: new Map(),
      indexers: () => indexers,
      debridProviders: () => [rdProv],
      builtInTorrentConfig: () => ({ enabled: true }),
      debridMemory,
      sourcePriority: () => priority,
      debridHttpFn: fakeDebridHttp,
      torrentHttpFn: fakeTorrentHttp,
      enforceFeatureSize: false,
    });

    // 1. Debrid-only setup with ZERO Prowlarr/Torznab/Usenet works and ranks consensus H1 above single-source H2
    assert.equal(pipe.hasSources(), true);
    const consensusSearch = await pipe.search({ q: 'Inception 2010', imdbid: 'tt1375666', mediaType: 'movie' }, { maxResolutionRank: 4 });
    assert.equal(consensusSearch.candidates.length, 2);
    assert.equal(consensusSearch.candidates[0].infoHash, H1, 'cross-source consensus hash ranks first');
    assert.equal(consensusSearch.candidates[0].sourceCount, 2);

    // 2. Play S01E01 from season pack -> records pack in DebridMemory; S01E02 finds it even when external APIs return empty!
    torrentMode = 'pack';
    clearBuiltInSearchCache();
    pipe.searchCache.clear();
    const played = await pipe.play({ q: 'Severance S01E01', imdbid: 'tt11280740', mediaType: 'tv', season: 1, ep: 1 }, { maxResolutionRank: 4 });
    assert.equal(played.candidate.infoHash, H5);
    played.vf.close();

    // Now simulate external APIs returning 0 results for S01E02: DebridMemory still supplies the cached season pack!
    torrentMode = 'empty';
    clearBuiltInSearchCache();
    pipe.searchCache.clear();
    const ep2Search = await pipe.search({ q: 'Severance S01E02', imdbid: 'tt11280740', mediaType: 'tv', season: 1, ep: 2 }, { maxResolutionRank: 4 });
    assert.ok(ep2Search.candidates.length >= 1, 'S01E02 must immediately receive remembered season pack');
    assert.equal(ep2Search.candidates[0].infoHash, H5);
    assert.equal(ep2Search.candidates[0].fromMemory, true);
    assert.equal(ep2Search.candidates[0].cached, true);

    // 3. usenet_first fast-path deferral: aborts slow built-in search after short grace once Usenet responds
    priority = 'usenet_first';
    indexers = [{ name: 'MockNZB', url: `http://127.0.0.1:${nzbPort}/api`, apikey: 'k', type: 'newznab' }];
    torrentMode = 'slow';
    slowAborted = false;
    clearBuiltInSearchCache();
    pipe.searchCache.clear();
    const t0 = Date.now();
    const ufRes = await pipe.search({ q: 'Inception 2010', imdbid: 'tt1375666', mediaType: 'movie' }, { maxResolutionRank: 4 });
    const elapsed = Date.now() - t0;
    assert.ok(ufRes.candidates.some((c) => c.sourceKind !== 'debrid'));
    assert.ok(elapsed < 1200, `usenet_first should not wait for 2.5s slow built-in search (took ${elapsed}ms)`);
    assert.equal(slowAborted, true, 'slow built-in search must be aborted when Usenet already won');
    assert.ok(builtInOutboundCalls > 0);
  } finally {
    await closeServer(streamSrv);
    await closeServer(nzbSrv);
    fs.rmSync(pipeDir, { recursive: true, force: true });
  }
});

test('server/index.js: builtInDebridSearch settings persistence, URL validation, and admin-only test endpoint', async () => {
  clearBuiltInSearchCache();
  resetBuiltInHealth();

  // Local mock Knaben mirror server (0 live internet calls)
  const mockMirror = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      hits: [
        { title: 'Inception.2010.1080p.BluRay.x264-TEST', hash: H1, bytes: 8_500_000_000, seeders: 42 },
      ],
    }));
  });
  const mirrorPort = await listen(mockMirror);

  const srv = await bootServer({ TRIBOON_DISABLE_BUILTIN_TORRENTS: '0' });
  try {
    const adminToken = await setupAdmin(srv.port);

    // Create a non-admin member via invite to verify 403 on /api/test/builtin-torrent
    const inv = await httpJson(srv.port, 'POST', '/api/invites', { policy: {} }, adminToken);
    assert.equal(inv.status, 200);
    const reg = await httpJson(srv.port, 'POST', '/api/invite/accept', {
      token: inv.json.token,
      name: 'member1',
      password: 'password123',
    });
    assert.equal(reg.status, 200);
    const memberToken = reg.json.token;

    // 1. GET /api/settings returns builtInDebridSearch with all 5 sources and health objects
    const s0 = await httpJson(srv.port, 'GET', '/api/settings', null, adminToken);
    assert.equal(s0.status, 200);
    assert.equal(s0.json.builtInDebridSearch.enabled, true);
    assert.equal(s0.json.builtInDebridSearch.sources.length, BUILTIN_TORRENT_SOURCES.length);
    assert.equal(s0.json.builtInDebridSearch.sources[0].health.state, 'ready');

    // 2. Reject invalid mirror URL (javascript:/embedded creds) with 400
    const badUrl = await httpJson(srv.port, 'POST', '/api/settings', {
      builtInDebridSearch: { enabled: true, sources: { knaben: { enabled: true, url: 'javascript:alert(1)' } } },
    }, adminToken);
    assert.equal(badUrl.status, 400);

    const credUrl = await httpJson(srv.port, 'POST', '/api/settings', {
      builtInDebridSearch: { enabled: true, sources: { knaben: { enabled: true, url: 'https://user:pass@mirror.example/v1' } } },
    }, adminToken);
    assert.equal(credUrl.status, 400);

    // 3. Persist valid per-source toggle + custom mirror URL
    const mirrorUrl = `http://127.0.0.1:${mirrorPort}/v1`;
    const save = await httpJson(srv.port, 'POST', '/api/settings', {
      builtInDebridSearch: {
        enabled: true,
        sources: {
          knaben: { enabled: true, url: mirrorUrl },
          yts: { enabled: false, url: '' },
        },
      },
    }, adminToken);
    assert.equal(save.status, 200);

    const s1 = await httpJson(srv.port, 'GET', '/api/settings', null, adminToken);
    const knabenCfg = s1.json.builtInDebridSearch.sources.find((x) => x.id === 'knaben');
    const ytsCfg = s1.json.builtInDebridSearch.sources.find((x) => x.id === 'yts');
    assert.equal(knabenCfg.url, mirrorUrl);
    assert.equal(knabenCfg.enabled, true);
    assert.equal(ytsCfg.enabled, false);

    // 4. Auth checks on POST /api/test/builtin-torrent
    const unauth = await httpJson(srv.port, 'POST', '/api/test/builtin-torrent', { source: 'knaben', url: mirrorUrl });
    assert.equal(unauth.status, 401);
    const nonAdmin = await httpJson(srv.port, 'POST', '/api/test/builtin-torrent', { source: 'knaben', url: mirrorUrl }, memberToken);
    assert.equal(nonAdmin.status, 403);

    // 5. Admin test succeeds against local mock mirror
    const okTest = await httpJson(srv.port, 'POST', '/api/test/builtin-torrent', { source: 'knaben' }, adminToken);
    assert.equal(okTest.status, 200);
    assert.equal(okTest.json.ok, true);
    assert.equal(okTest.json.source, 'knaben');
    assert.equal(okTest.json.hits, 1);
    assert.equal(okTest.json.health.state, 'ready');

    // 6. Settings API persists usenet_only and debrid_only modes cleanly
    for (const mode of ['usenet_only', 'debrid_only', 'auto']) {
      const r = await httpJson(srv.port, 'POST', '/api/settings', { sourcePriority: mode }, adminToken);
      assert.equal(r.status, 200);
      const got = await httpJson(srv.port, 'GET', '/api/settings', null, adminToken);
      assert.equal(got.json.sourcePriority, mode);
    }
    const invalidMode = await httpJson(srv.port, 'POST', '/api/settings', { sourcePriority: 'bogus_mode' }, adminToken);
    assert.equal(invalidMode.status, 200);
    const gotFallback = await httpJson(srv.port, 'GET', '/api/settings', null, adminToken);
    assert.equal(gotFallback.json.sourcePriority, 'auto');
  } finally {
    await srv.shutdown();
    await closeServer(mockMirror);
  }
});

test('Pipeline & UI: usenet_only and debrid_only isolate backends cleanly with zero cross-backend queries', async () => {
  clearBuiltInSearchCache();
  resetBuiltInHealth();
  clearDebridCloudCache();

  const hOnly = '7777777777777777777777777777777777777777';
  let newznabCalls = 0;
  let builtInCalls = 0;
  let debridCalls = 0;

  const newznabSrv = http.createServer((req, res) => {
    newznabCalls++;
    res.writeHead(200, { 'content-type': 'application/rss+xml' });
    res.end(`<?xml version="1.0"?><rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel>
      <item><title>Arrival.2016.2160p.UHD.BluRay.x265-NTb</title><enclosure url="http://127.0.0.1/arrival.nzb" length="14000000000" type="application/x-nzb"/></item>
    </channel></rss>`);
  });
  const nzPort = await listen(newznabSrv);

  let mode = 'usenet_only';
  const pipe = new Pipeline({
    pool: null,
    indexers: () => [{ name: 'MockNZB', type: 'newznab', url: `http://127.0.0.1:${nzPort}/api`, apikey: 'k' }],
    debridProviders: () => [{ id: 'tb1', type: 'torbox', name: 'TorBox', apiKey: 'tb-key', enabled: true, useSearch: false }],
    sourcePriority: () => mode,
    builtInTorrentConfig: () => ({ enabled: true, sources: { knaben: { enabled: true }, apibay: { enabled: false }, yts: { enabled: false }, eztv: { enabled: false }, nyaa: { enabled: false } } }),
    torrentHttpFn: async () => {
      builtInCalls++;
      const data = {
        hits: [{ title: 'Arrival.2016.2160p.WEB-DL.DDP5.1.H265-FLUX', hash: hOnly, bytes: 15e9, seeders: 60 }],
      };
      return {
        status: 200,
        json: data,
        text: JSON.stringify(data),
        contentType: 'application/json',
      };
    },
    debridHttpFn: async (url) => {
      debridCalls++;
      if (String(url).includes('/torrents/checkcached')) {
        return { status: 200, json: { success: true, data: [{ hash: hOnly }] } };
      }
      if (String(url).includes('/torrents/mylist')) {
        return { status: 200, json: { success: true, data: [] } };
      }
      return { status: 404, json: null };
    },
  });

  try {
    // 1. usenet_only: queries ONLY Newznab; 0 built-in / 0 Debrid calls; only Usenet candidates returned
    mode = 'usenet_only';
    assert.equal(pipe.hasSources(), true);
    const uRes = await pipe.search({ q: 'Arrival 2016', imdbid: 'tt2543164', mediaType: 'movie' }, {}, { widenSearch: false });
    assert.ok(uRes.candidates.length >= 1, 'usenet_only returns Usenet hits');
    assert.ok(uRes.candidates.every((c) => c.sourceKind !== 'debrid'), 'usenet_only never returns Debrid candidates');
    assert.ok(newznabCalls >= 1, 'usenet_only queries Newznab');
    assert.equal(builtInCalls, 0, 'usenet_only makes 0 built-in Debrid calls');
    assert.equal(debridCalls, 0, 'usenet_only makes 0 Debrid API calls');

    // 2. debrid_only: queries ONLY Debrid; 0 Newznab calls; only Debrid candidates returned
    pipe.searchCache.clear();
    clearBuiltInSearchCache();
    newznabCalls = 0; builtInCalls = 0; debridCalls = 0;
    mode = 'debrid_only';
    assert.equal(pipe.hasSources(), true);
    const dRes = await pipe.search({ q: 'Arrival 2016', imdbid: 'tt2543164', mediaType: 'movie' }, {}, { widenSearch: false });
    assert.ok(dRes.candidates.length >= 1, 'debrid_only returns Debrid hits');
    assert.ok(dRes.candidates.every((c) => c.sourceKind === 'debrid'), 'debrid_only never returns Usenet candidates');
    assert.equal(newznabCalls, 0, 'debrid_only makes 0 Newznab calls');
    assert.ok(builtInCalls >= 1, 'debrid_only queries built-in Debrid');
    assert.ok(debridCalls >= 1, 'debrid_only runs Debrid API checks');

    // 3. Single-backend error clarity when the chosen "only" side has nothing configured
    const usenetOnlyNoIx = new Pipeline({
      pool: null,
      indexers: () => [],
      debridProviders: () => [{ id: 'tb1', type: 'torbox', name: 'TorBox', apiKey: 'tb-key', enabled: true }],
      sourcePriority: () => 'usenet_only',
      builtInTorrentConfig: () => ({ enabled: true }),
    });
    assert.equal(usenetOnlyNoIx.hasSources(), false);
    await assert.rejects(() => usenetOnlyNoIx.search({ q: 'Arrival 2016' }), /Usenet only mode/);

    const debridOnlyNoAcc = new Pipeline({
      pool: null,
      indexers: () => [{ name: 'MockNZB', type: 'newznab', url: `http://127.0.0.1:${nzPort}/api`, apikey: 'k' }],
      debridProviders: () => [],
      sourcePriority: () => 'debrid_only',
      builtInTorrentConfig: () => ({ enabled: true }),
    });
    assert.equal(debridOnlyNoAcc.hasSources(), false);
    await assert.rejects(() => debridOnlyNoAcc.search({ q: 'Arrival 2016' }), /Debrid only mode/);

    // 4. Web UI hides inactive provider panels cleanly via [data-prov-group]
    const html = fs.readFileSync(path.join(__dirname, '..', 'web', 'index.html'), 'utf8');
    assert.match(html, /\[data-prov-group\]\[hidden\]\{display:none!important\}/);
    assert.match(html, /<option value="usenet_only">/);
    assert.match(html, /<option value="debrid_only">/);
    assert.match(html, /data-prov-group="usenet"/);
    assert.match(html, /data-prov-group="debrid"/);
    assert.match(html, /function applyProviderModeVisibility\(mode\)/);
  } finally {
    await closeServer(newznabSrv);
  }
});

test('Debrid CW resume key stability, max 4K/1080p caps, confirmed-uncached demotion, and Debrid Audiobooks', async () => {
  clearBuiltInSearchCache();
  resetBuiltInHealth();
  clearDebridCloudCache();

  // 1. candidateKey & nzbVerdictKey stay identical across Knaben / APIBay / Debrid Memory for the same infoHash
  const hSame = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const k1 = candidateKey({
    sourceKind: 'debrid',
    infoHash: hSame,
    indexer: 'Knaben',
    nzbUrl: `magnet:?xt=urn:btih:${hSame}&dn=Movie.A`,
    name: 'Movie.2024.2160p.WEB-DL-FLUX',
    sizeBytes: 14e9,
  });
  const k2 = candidateKey({
    sourceKind: 'debrid',
    infoHash: hSame.toUpperCase(),
    indexer: 'Debrid Memory',
    nzbUrl: `magnet:?xt=urn:btih:${hSame}&dn=DifferentName`,
    name: 'Movie.2024.2160p.mkv',
    sizeBytes: 13_900_000_000,
  });
  assert.equal(k1, k2, 'Debrid pickKey must remain stable across sources for Continue Watching pinnedResume');
  assert.equal(
    nzbVerdictKey(`magnet:?xt=urn:btih:${hSame}&dn=KnabenTitle`),
    nzbVerdictKey(`magnet:?xt=urn:btih:${hSame.toUpperCase()}&dn=ApibayTitle&tr=udp://tracker`),
    'Magnet verdicts must deduplicate by infoHash across sources',
  );

  // 2. Manual 4K & 1080p max size caps apply equally to Debrid releases (while exempting season packs)
  const { scoreRelease } = require('../server/scoring');
  const big4k = scoreRelease(
    { sourceKind: 'debrid', name: 'Dune.Part.Two.2024.2160p.UHD.BluRay.REMUX-FraMeSToR', sizeBytes: 62e9 },
    { maxSizeGb4k: 25, maxSizeGb1080: 10 },
  );
  assert.ok(big4k.score <= -5000, 'Over-cap 4K Debrid movie is disqualified from auto-play');
  const ok4k = scoreRelease(
    { sourceKind: 'debrid', name: 'Dune.Part.Two.2024.2160p.WEB-DL.DDP5.1.H265-FLUX', sizeBytes: 18e9 },
    { maxSizeGb4k: 25, maxSizeGb1080: 10 },
  );
  assert.ok(ok4k.score > 0, 'Under-cap 4K Debrid movie stays playable');
  const big1080 = scoreRelease(
    { sourceKind: 'debrid', name: 'Dune.Part.Two.2024.1080p.BluRay.REMUX-FraMeSToR', sizeBytes: 32e9 },
    { maxSizeGb4k: 25, maxSizeGb1080: 10 },
  );
  assert.ok(big1080.score <= -5000, 'Over-cap 1080p Debrid movie is disqualified from auto-play');
  const pack1080 = scoreRelease(
    { sourceKind: 'debrid', name: 'Severance.S01.1080p.ATVP.WEB-DL.DDP5.1.H264-NTb', sizeBytes: 35e9 },
    { maxSizeGb4k: 25, maxSizeGb1080: 10, wantedEpisode: { s: 1, e: 2 } },
  );
  assert.ok(pack1080.score > 0, '1080p Debrid season pack stays exempt from single-episode max cap');

  // 3. Auto mode demotes confirmed-uncached TorBox/Premiumize torrents below healthy Usenet & cached Debrid
  const pipeMix = new Pipeline({
    pool: null,
    indexers: () => [],
    debridProviders: () => [{ id: 'tb', type: 'torbox', name: 'TorBox', apiKey: 'k', enabled: true }],
    sourcePriority: () => 'auto',
  });
  const rankedMix = pipeMix._applySourcePriority([
    { sourceKind: 'debrid', name: 'Uncached.2160p-FLUX', score: 620, cached: false, _cacheChecked: new Set(['torbox']), sourceCount: 3, seeders: 90 },
    { sourceKind: 'usenet', name: 'Usenet.2160p-NTb', score: 610 },
    { sourceKind: 'debrid', name: 'Cached.2160p-NTb', score: 605, cached: true, _cacheChecked: new Set(['torbox']), sourceCount: 2, seeders: 40 },
  ]);
  assert.equal(rankedMix[0].name, 'Cached.2160p-NTb', 'Verified cached Debrid wins over equal-tier uncached');
  assert.equal(rankedMix[1].name, 'Usenet.2160p-NTb', 'Healthy Usenet beats confirmed-uncached Debrid');
  assert.equal(rankedMix[2].name, 'Uncached.2160p-FLUX', 'Confirmed-uncached torrent drops to last fallback');

  // 4. pickDebridFile({ audiobook: true }) picks single M4B and skips multi-chapter MP3 folders
  const pickedM4b = pickDebridFile([
    { id: 1, path: 'Cover.jpg', bytes: 80000 },
    { id: 2, path: 'Project Hail Mary.m4b', bytes: 420_000_000 },
  ], null, { audiobook: true });
  assert.equal(pickedM4b && pickedM4b.id, 2, 'Audiobook picker selects single .m4b file');

  const multiMp3 = pickDebridFile([
    { id: 1, path: 'Chapter 01.mp3', bytes: 15_000_000 },
    { id: 2, path: 'Chapter 02.mp3', bytes: 15_000_000 },
    { id: 3, path: 'Chapter 03.mp3', bytes: 15_000_000 },
    { id: 4, path: 'Chapter 04.mp3', bytes: 15_000_000 },
  ], null, { audiobook: true });
  assert.equal(multiMp3, null, 'Audiobook picker rejects multi-file MP3 folder instead of stopping at Track 1');

  // 5. searchAudiobook & isAvailable work in debrid_only mode with 0 Usenet calls
  let usenetAbCalls = 0;
  let knabenAbCat = null;
  const usenetAbSrv = http.createServer((req, res) => {
    usenetAbCalls++;
    res.writeHead(200, { 'content-type': 'application/rss+xml' });
    res.end('<?xml version="1.0"?><rss><channel></channel></rss>');
  });
  const abPort = await listen(usenetAbSrv);
  try {
    const hBook = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const pipeAb = new Pipeline({
      pool: null,
      indexers: () => [{ name: 'UsenetIX', type: 'newznab', url: `http://127.0.0.1:${abPort}/api`, apikey: 'k' }],
      debridProviders: () => [{ id: 'tb', type: 'torbox', name: 'TorBox', apiKey: 'k', enabled: true, useSearch: false }],
      sourcePriority: () => 'debrid_only',
      builtInTorrentConfig: () => ({ enabled: true, sources: { knaben: { enabled: true }, apibay: { enabled: false }, yts: { enabled: false }, eztv: { enabled: false }, nyaa: { enabled: false } } }),
      torrentHttpFn: async (url, opts) => {
        if (opts && opts.body && opts.body.categories) knabenAbCat = opts.body.categories;
        const data = {
          hits: [{ title: 'Andy Weir - Project Hail Mary (Unabridged) [M4B]', hash: hBook, bytes: 420_000_000, seeders: 25 }],
        };
        return { status: 200, json: data, text: JSON.stringify(data), contentType: 'application/json' };
      },
      debridHttpFn: async (url) => {
        if (String(url).includes('/torrents/checkcached')) {
          return { status: 200, json: { success: true, data: [{ hash: hBook }] } };
        }
        return { status: 404, json: null };
      },
    });
    const avail = await pipeAb.isAvailable({ title: 'Project Hail Mary', author: 'Andy Weir' });
    assert.equal(avail, true, 'isAvailable finds audiobook via built-in Debrid in debrid_only mode');
    const abRes = await pipeAb.searchAudiobook({ title: 'Project Hail Mary', author: 'Andy Weir' });
    assert.equal(abRes.candidates.length, 1);
    assert.equal(abRes.candidates[0].sourceKind, 'debrid');
    assert.equal(abRes.candidates[0].cached, true);
    assert.deepEqual(knabenAbCat, [1003000], 'Knaben audiobook queries filter to Audio/Audiobook category 1003000');
    assert.equal(usenetAbCalls, 0, 'debrid_only audiobook queries make 0 Usenet indexer calls');
  } finally {
    await closeServer(usenetAbSrv);
  }
});

test('torrents.js: fast-quorum early return aborts hanging stragglers and timeout enters backoff', async () => {
  clearBuiltInSearchCache();
  resetBuiltInHealth();
  let stragglerAborted = false;
  let slowCalls = 0;
  const fakeHttp = (url, opts = {}) => new Promise((resolve, reject) => {
    if (url.includes('torrentio')) {
      const streams = Array.from({ length: 12 }, (_, i) => ({
        title: `The.Matrix.1999.2160p.BluRay.x265-G${i}\n👤 50 💾 25 GB`,
        infoHash: `${String(i + 10).padStart(40, 'a')}`,
      }));
      return resolve({ status: 200, json: { streams }, text: JSON.stringify({ streams }), contentType: 'application/json' });
    }
    if (url.includes('eztv') || url.includes('apibay')) {
      slowCalls++;
      const t = setTimeout(() => resolve({ status: 200, json: [], text: '[]', contentType: 'application/json' }), 2000);
      if (opts.signal) {
        opts.signal.addEventListener('abort', () => {
          clearTimeout(t);
          stragglerAborted = true;
          const e = new Error('request aborted');
          e.code = 'ABORT_ERR';
          reject(e);
        }, { once: true });
      }
      return;
    }
    return resolve({ status: 200, json: { hits: [], torrents: [], data: { movies: [] } }, text: '{}', contentType: 'application/json' });
  });

  const t0 = Date.now();
  const res = await searchBuiltInTorrents(
    { enabled: true },
    { q: 'The Matrix 1999', imdbid: 'tt0133093', mediaType: 'movie' },
    { httpFn: fakeHttp, quorumGraceMs: 80, timeoutMs: 2000 },
  );
  const elapsed = Date.now() - t0;
  assert.equal(res.results.length, 12);
  assert.equal(stragglerAborted, true, 'hanging straggler must be aborted after fast-quorum grace');
  assert.ok(elapsed < 700, `fast-quorum cut must return well before 2000ms timeout (took ${elapsed}ms)`);

  // Fast-quorum result is cached cleanly (0 outbound calls on repeat)
  const beforeCached = slowCalls;
  const cached = await searchBuiltInTorrents(
    { enabled: true },
    { q: 'The Matrix 1999', imdbid: 'tt0133093', mediaType: 'movie' },
    { httpFn: fakeHttp, quorumGraceMs: 80 },
  );
  assert.equal(cached.cached, true);
  assert.equal(slowCalls, beforeCached);

  // Network timeout enters backoff so subsequent search skips the hanging host in 0ms
  resetBuiltInHealth();
  clearBuiltInSearchCache();
  let eztvAttempts = 0;
  const timeoutHttp = async (url) => {
    if (url.includes('eztv')) {
      eztvAttempts++;
      const e = new Error('timeout after 2000ms');
      e.code = 'ETIMEDOUT';
      throw e;
    }
    return { status: 200, json: [], text: '[]', contentType: 'application/json' };
  };
  const onlyEztv = {
    enabled: true,
    sources: Object.fromEntries(BUILTIN_TORRENT_SOURCES.map((s) => [s.id, { enabled: s.id === 'eztv' }])),
  };
  await searchBuiltInTorrents(onlyEztv, { q: 'Show S01E01', imdbid: 'tt0944947', mediaType: 'tv', season: 1, ep: 1 }, { httpFn: timeoutHttp, bypassCache: true });
  assert.equal(eztvAttempts, 1);
  assert.equal(builtInSourceStatusSnapshot('eztv').state, 'cooling', 'timeout must cool down the hanging host');
  const next = await searchBuiltInTorrents(onlyEztv, { q: 'Show S01E02', imdbid: 'tt0944947', mediaType: 'tv', season: 1, ep: 2 }, { httpFn: timeoutHttp, bypassCache: true });
  assert.equal(eztvAttempts, 1, 'cooled timed-out host must be skipped in 0ms');
  assert.deepEqual(next.sourcesQueried, []);
});

test('debrid.js pickDebridFile: multi-movie pack picks requested movie instead of largest sequel and rejects wrong packs', () => {
  const trilogyFiles = [
    { id: 1, path: 'The Matrix Collection/The Matrix (1999) 2160p HDR.mkv', bytes: 4.98e9 },
    { id: 2, path: 'The Matrix Collection/The Matrix Reloaded (2003) 2160p HDR.mkv', bytes: 6.42e9 },
    { id: 3, path: 'The Matrix Collection/The Matrix Revolutions (2003) 2160p HDR.mkv', bytes: 5.95e9 },
    { id: 4, path: 'The Matrix Collection/The Matrix Official Trailer.mkv', bytes: 0.12e9 },
  ];
  // Without fileHint, wantedTitle + wantedYear picks The Matrix (1999), NOT the larger Reloaded (2003)
  const byTitle = pickDebridFile(trilogyFiles, null, { wantedTitle: 'The Matrix', wantedYear: 1999 });
  assert.ok(byTitle);
  assert.equal(byTitle.id, 1);

  // Explicit Torrentio fileHint / fileIdx picks exact member
  const byHint = pickDebridFile(trilogyFiles, null, { wantedFileName: 'The Matrix (1999) 2160p HDR.mkv' });
  assert.ok(byHint);
  assert.equal(byHint.id, 1);
  const byIdx = pickDebridFile(trilogyFiles, null, { wantedFileIdx: 0 });
  assert.ok(byIdx);
  assert.equal(byIdx.id, 1);

  // Unrelated multi-movie pack returns null instead of playing a random movie
  const wrongPack = pickDebridFile(trilogyFiles, null, { wantedTitle: 'Inception', wantedYear: 2010 });
  assert.equal(wrongPack, null);

  // Torrentio parser preserves fileHint and fileIdx, and keeps unknown seeders as null (not 0)
  const parsed = parseTorrentioResponse({
    streams: [
      {
        title: '[PACK] The Matrix 4K UHD Collection (1999-2003)\n💾 4.98 GB',
        infoHash: H1,
        fileIdx: 0,
        behaviorHints: { filename: 'The Matrix (1999) 2160p HDR.mkv' },
      },
    ],
  }, { imdb: 'tt0133093' });
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].fileHint, 'The Matrix (1999) 2160p HDR.mkv');
  assert.equal(parsed[0].fileIdx, 0);
  assert.equal(parsed[0].seeders, null);
});
