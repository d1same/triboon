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
  searchDebridCloud,
  clearDebridCloudCache,
} = require('../server/debrid');
const { Pipeline } = require('../server/pipeline');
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

test('torrents.js: parses all 5 API-first adapters accurately', () => {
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
    if (url.includes('knaben')) return { status: 200, json: { hits: [] }, text: '{"hits":[]}', contentType: 'application/json' };
    if (url.includes('apibay')) return { status: 200, json: [], text: '[]', contentType: 'application/json' };
    if (url.includes('yts')) return { status: 200, json: { data: { movies: [] } }, text: '{"data":{"movies":[]}}', contentType: 'application/json' };
    if (url.includes('eztv')) return { status: 200, json: { torrents: [] }, text: '{"torrents":[]}', contentType: 'application/json' };
    if (url.includes('nyaa')) return { status: 200, text: '<rss><channel></channel></rss>', contentType: 'application/xml' };
    return { status: 404, text: '' };
  };

  // Movie -> Knaben, APIBay, YTS (NOT EZTV, NOT Nyaa)
  const mv = await searchBuiltInTorrents({ enabled: true }, { q: 'Inception 2010', imdbid: 'tt1375666', mediaType: 'movie' }, { httpFn: fakeHttp, bypassCache: true });
  assert.deepEqual([...mv.sourcesQueried].sort(), ['apibay', 'knaben', 'yts']);

  // TV with IMDb -> Knaben, APIBay, EZTV (NOT YTS, NOT Nyaa)
  const tv = await searchBuiltInTorrents({ enabled: true }, { q: 'Breaking Bad S01E01', imdbid: 'tt0903747', mediaType: 'tv', season: 1, ep: 1 }, { httpFn: fakeHttp, bypassCache: true });
  assert.deepEqual([...tv.sourcesQueried].sort(), ['apibay', 'eztv', 'knaben']);

  // TV without IMDb -> skips EZTV too
  const tvNoImdb = await searchBuiltInTorrents({ enabled: true }, { q: 'Some Show S01E01', mediaType: 'tv', season: 1, ep: 1 }, { httpFn: fakeHttp, bypassCache: true });
  assert.deepEqual([...tvNoImdb.sourcesQueried].sort(), ['apibay', 'knaben']);

  // Anime with IMDb -> Knaben, APIBay, EZTV, Nyaa (NOT YTS)
  const anime = await searchBuiltInTorrents({ enabled: true }, { q: 'Frieren S01E01', imdbid: 'tt22248376', mediaType: 'anime', isAnime: true, season: 1, ep: 1 }, { httpFn: fakeHttp, bypassCache: true });
  assert.deepEqual([...anime.sourcesQueried].sort(), ['apibay', 'eztv', 'knaben', 'nyaa']);

  // Animation movie (mediaType: movie + isAnime: true) -> includes both YTS and Nyaa
  const animeMovie = await searchBuiltInTorrents({ enabled: true }, { q: 'Spirited Away 2001', imdbid: 'tt0245429', mediaType: 'movie', isAnime: true }, { httpFn: fakeHttp, bypassCache: true });
  assert.deepEqual([...animeMovie.sourcesQueried].sort(), ['apibay', 'knaben', 'nyaa', 'yts']);

  // Bare episode token ("S01E01" with imdbid) skips text-only Knaben/APIBay/Nyaa and queries ONLY EZTV
  const bareEp = await searchBuiltInTorrents({ enabled: true }, { q: 'S01E01', imdbid: 'tt18224594', mediaType: 'tv', season: 1, ep: 1 }, { httpFn: fakeHttp, bypassCache: true });
  assert.deepEqual(bareEp.sourcesQueried, ['eztv']);
  assert.ok(calls.length > 0);
});

test('torrents.js: concurrent identical searches coalesce into one in-flight fan-out', async () => {
  clearBuiltInSearchCache();
  resetBuiltInHealth();
  let httpCalls = 0;
  const slowHttp = async (url) => {
    httpCalls++;
    await new Promise((r) => setTimeout(r, 40));
    if (url.includes('knaben')) return { status: 200, json: { hits: [{ title: 'Blade.Runner.2099.S01E01.2160p', hash: H1, bytes: 12e9, seeders: 60 }] }, text: '{}', contentType: 'application/json' };
    if (url.includes('eztv')) return { status: 200, json: { torrents: [] }, text: '{}', contentType: 'application/json' };
    return { status: 200, json: [], text: '[]', contentType: 'application/json' };
  };
  const params = { q: 'Blade Runner 2099 S01E01', imdbid: 'tt18224594', mediaType: 'tv', season: 1, ep: 1 };
  const [a, b] = await Promise.all([
    searchBuiltInTorrents({ enabled: true }, params, { httpFn: slowHttp }),
    searchBuiltInTorrents({ enabled: true }, params, { httpFn: slowHttp }),
  ]);
  assert.equal(httpCalls, 3, 'concurrent calls must share one 3-source fan-out instead of 6 calls');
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

  const onlyKnaben = { enabled: true, sources: { knaben: { enabled: true }, apibay: { enabled: false }, yts: { enabled: false }, eztv: { enabled: false }, nyaa: { enabled: false } } };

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
    if (url.includes('yts')) {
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
  assert.equal(outboundCalls, 3);
  assert.equal(first.results.length, 1, 'same infoHash across 3 sources dedupes to 1 candidate');
  assert.equal(first.results[0].sourceCount, 3);
  assert.equal(first.results[0].seeders, 125);
  assert.equal(first.results[0].sizeBytes, 52_000_000_000);
  assert.match(first.results[0].name, /2160p\.BluRay\.REMUX/, 'keeps richest release title');

  const second = await searchBuiltInTorrents({ enabled: true }, { q: 'Inception 2010', imdbid: 'tt1375666', mediaType: 'movie' }, { httpFn: fakeHttp });
  assert.equal(second.cached, true);
  assert.equal(outboundCalls, 3, 'cached search must make 0 outbound calls');
  assert.equal(second.results.length, 1);

  clearBuiltInSearchCache();
  await searchBuiltInTorrents({ enabled: true }, { q: 'Inception 2010', imdbid: 'tt1375666', mediaType: 'movie' }, { httpFn: fakeHttp });
  assert.equal(outboundCalls, 6, 'clearing cache allows fresh search');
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
  } finally {
    await srv.shutdown();
    await closeServer(mockMirror);
  }
});
