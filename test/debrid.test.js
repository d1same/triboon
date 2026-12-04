'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { HttpRangeVfs } = require('../server/http-vfs');
const {
  extractInfoHash,
  pickDebridFile,
  pickDebridSubtitles,
  testDebridProvider,
  checkTorBoxCached,
  checkDebridCached,
  searchTorBox,
  resolveDebridCandidate,
  fetchDebridBuffer,
} = require('../server/debrid');
const { moviehashFromChunks } = require('../server/opensubs');
const { parseNewznabRss, dedupe } = require('../server/newznab');
const { Pipeline, mountNeedsUsenetShare } = require('../server/pipeline');
const { Store, VerdictCache } = require('../server/store');

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

async function readAll(gen) {
  const chunks = [];
  for await (const c of gen) chunks.push(c);
  return Buffer.concat(chunks);
}

test('HttpRangeVfs: probe, Range seeking, 200 fallback, and expired-link refresh', async () => {
  const payload = Buffer.alloc(128 * 1024);
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 31 + 7) & 0xff;

  let expiredHits = 0;
  let freshHits = 0;
  const srv = http.createServer((req, res) => {
    if (req.url === '/expired.mkv') {
      expiredHits++;
      res.writeHead(410, { 'Content-Type': 'text/plain' });
      res.end('gone');
      return;
    }
    if (req.url === '/no-range.mkv') {
      res.writeHead(200, {
        'Content-Type': 'video/x-matroska',
        'Content-Length': String(payload.length),
      });
      res.end(payload);
      return;
    }
    if (req.url === '/fresh.mkv') freshHits++;
    const range = req.headers.range;
    if (range) {
      const m = /bytes=(\d+)-(\d*)/.exec(range);
      const start = Number(m[1]);
      const end = m[2] ? Math.min(payload.length - 1, Number(m[2])) : payload.length - 1;
      const slice = payload.subarray(start, end + 1);
      res.writeHead(206, {
        'Content-Type': 'video/x-matroska',
        'Content-Disposition': 'attachment; filename="Dune.2021.2160p.mkv"',
        'Content-Range': `bytes ${start}-${end}/${payload.length}`,
        'Content-Length': String(slice.length),
        'Accept-Ranges': 'bytes',
      });
      res.end(slice);
      return;
    }
    res.writeHead(200, { 'Content-Length': String(payload.length) });
    res.end(payload);
  });
  const port = await listen(srv);
  try {
    // 1. Standard Range probe + partial read
    const vf = new HttpRangeVfs({ url: `http://127.0.0.1:${port}/video.mkv`, provider: 'realdebrid' });
    await vf.probe();
    assert.equal(vf.size, payload.length);
    assert.equal(vf.name, 'Dune.2021.2160p.mkv');
    assert.equal(vf.sourceKind, 'debrid');
    assert.equal(mountNeedsUsenetShare(vf), false);

    const mid = await readAll(vf.read(10000, 26384));
    assert.deepEqual(mid, payload.subarray(10000, 26384));
    const tail = await readAll(vf.read(payload.length - 4096, payload.length));
    assert.deepEqual(tail, payload.subarray(payload.length - 4096));
    vf.close();

    // 2. Upstream returns 200 instead of 206 -> still slices accurately
    const vf200 = new HttpRangeVfs({ url: `http://127.0.0.1:${port}/no-range.mkv`, size: payload.length });
    const slice200 = await readAll(vf200.read(5000, 9096));
    assert.deepEqual(slice200, payload.subarray(5000, 9096));
    vf200.close();

    // 3. Expired 410 link triggers refreshUrl() and seamlessly completes read
    const vfExp = new HttpRangeVfs({
      url: `http://127.0.0.1:${port}/expired.mkv`,
      size: payload.length,
      refreshUrl: async () => `http://127.0.0.1:${port}/fresh.mkv`,
    });
    const recovered = await readAll(vfExp.read(1024, 4096));
    assert.deepEqual(recovered, payload.subarray(1024, 4096));
    assert.equal(expiredHits, 1);
    assert.equal(freshHits, 1);
    vfExp.close();
  } finally {
    await closeServer(srv);
  }
});

test('debrid.js: pickDebridFile skips samples and picks matching episode from season packs', () => {
  const movieFiles = [
    { id: 1, path: '/Dune.2021/Sample/dune-sample.mkv', bytes: 80e6 },
    { id: 2, path: '/Dune.2021/Dune.2021.2160p.REMUX.mkv', bytes: 62e9 },
    { id: 3, path: '/Dune.2021/Dune.2021.nfo', bytes: 4096 },
  ];
  assert.equal(pickDebridFile(movieFiles).id, 2);

  const packFiles = [
    { id: 10, path: '/Show.S02/Show.S02E01.mkv', bytes: 3.1e9 },
    { id: 11, path: '/Show.S02/Show.S02E05.mkv', bytes: 2.9e9 },
    { id: 12, path: '/Show.S02/Show.S02E05.sample.mkv', bytes: 50e6 },
    { id: 13, path: '/Show.S02/Show.S02E06.mkv', bytes: 3.4e9 },
  ];
  assert.equal(pickDebridFile(packFiles, { s: 2, e: 5 }).id, 11);
});

test('debrid.js: Real-Debrid resolve happy path + uncached torrent auto-delete cleanup', async () => {
  const calls = [];
  const fakeHttp = async (url, opts = {}) => {
    calls.push({ method: opts.method || 'GET', url, body: opts.body || '' });
    if (url.endsWith('/torrents/addMagnet')) {
      return { status: 201, json: { id: 'RD123' } };
    }
    if (url.endsWith('/torrents/info/RD123')) {
      const selected = calls.some((c) => c.url.includes('/selectFiles/RD123'));
      return {
        status: 200,
        json: selected
          ? { id: 'RD123', status: 'downloaded', links: ['https://real-debrid.com/d/HOSTLINK1'], files: [{ id: 1, path: '/Movie.2024.2160p.mkv', bytes: 12e9 }] }
          : { id: 'RD123', status: 'waiting_files_selection', files: [{ id: 1, path: '/Movie.2024.2160p.mkv', bytes: 12e9 }] },
      };
    }
    if (url.endsWith('/torrents/selectFiles/RD123')) {
      return { status: 204, json: null };
    }
    if (url.endsWith('/unrestrict/link')) {
      return { status: 200, json: { download: 'https://cdn.example/Movie.2024.2160p.mkv', filename: 'Movie.2024.2160p.mkv', filesize: 12e9 } };
    }
    return { status: 404, json: null };
  };

  const provs = [{ type: 'realdebrid', name: 'RD', apiKey: 'rd_secret_key', enabled: true }];
  const res = await resolveDebridCandidate(provs, {
    name: 'Movie.2024.2160p.WEB-DL.mkv',
    infoHash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  }, { waitMs: 500 }, { httpFn: fakeHttp });

  assert.equal(res.provider, 'realdebrid');
  assert.equal(res.url, 'https://cdn.example/Movie.2024.2160p.mkv');
  assert.equal(res.name, 'Movie.2024.2160p.mkv');
  assert.equal(typeof res.refreshUrl, 'function');

  // Uncached case: must throw e.uncached and DELETE the temp torrent
  let deleted = false;
  const uncachedHttp = async (url, opts = {}) => {
    if (url.endsWith('/torrents/addMagnet')) return { status: 201, json: { id: 'RD999' } };
    if (url.endsWith('/torrents/info/RD999')) {
      const selected = opts._sel;
      return {
        status: 200,
        json: { id: 'RD999', status: selected ? 'downloading' : 'waiting_files_selection', files: [{ id: 1, path: '/Slow.mkv', bytes: 5e9 }] },
      };
    }
    if (url.endsWith('/torrents/selectFiles/RD999')) return { status: 204, json: null };
    if (opts.method === 'DELETE' && url.endsWith('/torrents/delete/RD999')) {
      deleted = true;
      return { status: 204, json: null };
    }
    return { status: 200, json: { id: 'RD999', status: 'downloading', files: [{ id: 1, path: '/Slow.mkv', bytes: 5e9 }] } };
  };

  await assert.rejects(
    () => resolveDebridCandidate(provs, { name: 'Slow.2024.1080p', infoHash: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' }, { waitMs: 80 }, { httpFn: uncachedHttp }),
    (e) => e && e.uncached === true,
  );
  assert.equal(deleted, true, 'uncached RD torrent must be deleted to keep account clean');
});

test('debrid.js: TorBox test, checkCached, built-in search, and resolve + uncached cleanup', async () => {
  const prov = { type: 'torbox', name: 'TorBox', apiKey: 'tb_secret', enabled: true, useSearch: true };
  let deletedTid = null;

  const fakeHttp = async (url, opts = {}) => {
    if (url.includes('/user/me')) {
      return { status: 200, json: { success: true, data: { email: 'host@example.com', plan: 2, is_subscribed: true } } };
    }
    if (url.includes('/torrents/checkcached')) {
      return { status: 200, json: { success: true, data: { cccccccccccccccccccccccccccccccccccccccc: { name: 'Cached' } } } };
    }
    if (url.includes('/torrents/imdb:tt1160419')) {
      return {
        status: 200,
        json: {
          success: true,
          data: {
            torrents: [
              { raw_title: 'Dune.2021.2160p.WEB-DL.DDP5.1.Atmos.H.265-FLUX', hash: 'cccccccccccccccccccccccccccccccccccccccc', size: 22e9, cached: true, last_known_seeders: 140 },
            ],
          },
        },
      };
    }
    if (url.includes('/torrents/createtorrent')) {
      const isUncached = String(opts.body || '').includes('dddddddddddddddddddddddddddddddddddddddd');
      return { status: 200, json: { success: true, data: { torrent_id: isUncached ? 77 : 42 } } };
    }
    if (url.includes('/torrents/mylist?id=42')) {
      return {
        status: 200,
        json: {
          success: true,
          data: { id: 42, download_finished: true, files: [{ id: 9, short_name: 'Dune.2021.2160p.mkv', size: 22e9 }] },
        },
      };
    }
    if (url.includes('/torrents/mylist?id=77')) {
      return { status: 200, json: { success: true, data: { id: 77, download_finished: false, download_state: 'downloading', files: [] } } };
    }
    if (url.includes('/torrents/requestdl')) {
      return { status: 200, json: { success: true, data: 'https://cdn.torbox.app/dl/42/Dune.2021.2160p.mkv' } };
    }
    if (url.includes('/torrents/controltorrent')) {
      const body = typeof opts.body === 'string' ? JSON.parse(opts.body || '{}') : (opts.body || {});
      if (body.operation === 'delete') deletedTid = body.torrent_id;
      return { status: 200, json: { success: true } };
    }
    return { status: 404, json: null };
  };

  const info = await testDebridProvider(prov, { httpFn: fakeHttp });
  assert.equal(info.ok, true);
  assert.equal(info.username, 'host@example.com');
  assert.equal(info.plan, 'Pro');

  const cached = await checkTorBoxCached(prov, ['cccccccccccccccccccccccccccccccccccccccc', 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'], { httpFn: fakeHttp });
  assert.equal(cached.has('cccccccccccccccccccccccccccccccccccccccc'), true);
  assert.equal(cached.has('eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'), false);

  const found = await searchTorBox(prov, { q: 'Dune 2021', imdbid: 'tt1160419' }, { httpFn: fakeHttp });
  assert.equal(found.length, 1);
  assert.equal(found[0].sourceKind, 'debrid');
  assert.equal(found[0].cached, true);

  const dl = await resolveDebridCandidate([prov], found[0], { waitMs: 500 }, { httpFn: fakeHttp });
  assert.equal(dl.provider, 'torbox');
  assert.equal(dl.url, 'https://cdn.torbox.app/dl/42/Dune.2021.2160p.mkv');

  await assert.rejects(
    () => resolveDebridCandidate([prov], { name: 'Uncached.2024', infoHash: 'dddddddddddddddddddddddddddddddddddddddd' }, { waitMs: 80 }, { httpFn: fakeHttp }),
    (e) => e && e.uncached === true,
  );
  assert.equal(deletedTid, 77);
});

test('newznab.js: Torznab RSS parsing & sourceKind-aware dedupe', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
  <rss version="2.0" xmlns:torznab="http://torznab.com/schemas/2015/feed">
    <channel>
      <item>
        <title>Dune.2021.2160p.WEB-DL.H.265-FLUX</title>
        <enclosure url="http://prowlarr:9696/1/download?id=1" length="21000000000" type="application/x-bittorrent" />
        <torznab:attr name="infohash" value="1234567890abcdef1234567890abcdef12345678" />
        <torznab:attr name="seeders" value="85" />
        <torznab:attr name="peers" value="100" />
        <torznab:attr name="imdbid" value="1160419" />
      </item>
    </channel>
  </rss>`;

  const items = parseNewznabRss(xml, 'Prowlarr Torznab', { type: 'torznab' });
  assert.equal(items.length, 1);
  assert.equal(items[0].sourceKind, 'debrid');
  assert.equal(items[0].infoHash, '1234567890abcdef1234567890abcdef12345678');
  assert.equal(items[0].seeders, 85);
  assert.ok(items[0].magnetUrl.startsWith('magnet:?xt=urn:btih:1234567890abcdef1234567890abcdef12345678'));

  // Dedupe keeps Usenet and Debrid separate even with identical release name,
  // and merges duplicate Debrid infoHash rows preserving cached=true.
  const merged = dedupe([
    { name: 'Dune.2021.2160p.WEB-DL.H.265-FLUX', sizeBytes: 21e9, nzbUrl: 'https://nzb.test/1', indexer: 'NZBgeek' },
    items[0],
    { ...items[0], indexer: 'TorBox', cached: true, seeders: 120 },
  ]);
  assert.equal(merged.length, 2);
  const usenetRow = merged.find((r) => r.sourceKind !== 'debrid');
  const debridRow = merged.find((r) => r.sourceKind === 'debrid');
  assert.ok(usenetRow);
  assert.ok(debridRow);
  assert.equal(debridRow.cached, true);
  assert.equal(debridRow.seeders, 120);
});

test('Pipeline: Debrid-only Play, sourcePriority modes, and uncached auto-advance', async () => {
  const payload = Buffer.from('DEBRID_STREAM_PAYLOAD_0123456789'.repeat(2048));
  const streamSrv = http.createServer((req, res) => {
    const range = req.headers.range;
    if (range) {
      const m = /bytes=(\d+)-(\d*)/.exec(range);
      const start = Number(m[1]);
      const end = m[2] ? Math.min(payload.length - 1, Number(m[2])) : payload.length - 1;
      const slice = payload.subarray(start, end + 1);
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${payload.length}`,
        'Content-Length': String(slice.length),
      });
      res.end(slice);
      return;
    }
    res.writeHead(200, { 'Content-Length': String(payload.length) });
    res.end(payload);
  });
  const streamPort = await listen(streamSrv);

  // Also spin up a mock Newznab server to verify mixed Usenet + Debrid priority ordering
  const nzbSrv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    res.end(`<?xml version="1.0"?><rss><channel>
      <item>
        <title>Arrival.2016.1080p.WEB-DL.DDP5.1.H.264-NTb</title>
        <enclosure url="http://127.0.0.1/nzb/arrival" length="8500000000" type="application/x-nzb"/>
      </item>
    </channel></rss>`);
  });
  const nzbPort = await listen(nzbSrv);

  try {
    const prov = { type: 'torbox', name: 'TorBox', apiKey: 'tb_key', enabled: true, useSearch: true };
    const fakeHttp = async (url, opts = {}) => {
      if (url.includes('/torrents/imdb:tt2543164') || url.includes('/torrents/search/')) {
        return {
          status: 200,
          json: {
            success: true,
            data: {
              torrents: [
                { raw_title: 'Arrival.2016.2160p.REMUX.HEVC-FraMeSToR', hash: '1111111111111111111111111111111111111111', size: 45e9, cached: false, last_known_seeders: 10 },
                { raw_title: 'Arrival.2016.2160p.WEB-DL.DDP5.1.H.265-FLUX', hash: '2222222222222222222222222222222222222222', size: 14e9, cached: true, last_known_seeders: 90 },
              ],
            },
          },
        };
      }
      if (url.includes('/torrents/checkcached')) {
        return { status: 200, json: { success: true, data: { 2222222222222222222222222222222222222222: true } } };
      }
      if (url.includes('/torrents/createtorrent')) {
        const isFirst = String(opts.body || '').includes('1111111111111111111111111111111111111111');
        return { status: 200, json: { success: true, data: { torrent_id: isFirst ? 101 : 202 } } };
      }
      if (url.includes('/torrents/mylist?id=101')) {
        return { status: 200, json: { success: true, data: { id: 101, download_finished: false, download_state: 'downloading', files: [] } } };
      }
      if (url.includes('/torrents/mylist?id=202')) {
        return { status: 200, json: { success: true, data: { id: 202, download_finished: true, files: [{ id: 1, short_name: 'Arrival.2016.2160p.mkv', size: payload.length }] } } };
      }
      if (url.includes('/torrents/requestdl')) {
        return { status: 200, json: { success: true, data: `http://127.0.0.1:${streamPort}/arrival.mkv` } };
      }
      if (url.includes('/torrents/controltorrent')) return { status: 200, json: { success: true } };
      return { status: 404, json: null };
    };

    // 1. Debrid-only Play (ZERO Usenet providers, ZERO Newznab indexers)
    let priority = 'auto';
    let indexers = [];
    const mounts = new Map();
    const pipeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-debrid-pipe-'));
    const pipeStore = new Store(pipeDir);
    try {
    const pipe = new Pipeline({
      pool: () => { throw new Error('no usenet providers configured'); },
      verdicts: new VerdictCache(pipeStore),
      mounts,
      indexers: () => indexers,
      debridProviders: () => [prov],
      sourcePriority: () => priority,
      debridHttpFn: fakeHttp,
      enforceFeatureSize: false,
    });

    const played = await pipe.play({ q: 'Arrival 2016', imdbid: 'tt2543164' }, { maxResolutionRank: 4 });
    assert.ok(played.vf);
    assert.equal(played.vf.sourceKind, 'debrid');
    assert.equal(played.candidate.sourceKind, 'debrid');
    assert.equal(played.candidate.infoHash, '2222222222222222222222222222222222222222');
    const bytes = await readAll(played.vf.read(0, 128));
    assert.deepEqual(bytes, payload.subarray(0, 128));
    played.vf.close();

    // 2. Mixed Usenet + Debrid priority modes
    indexers = [{ name: 'MockNZB', url: `http://127.0.0.1:${nzbPort}/api`, apikey: 'k', type: 'newznab' }];
    pipe.searchCache.clear();

    priority = 'auto';
    const autoRes = await pipe.search({ q: 'Arrival 2016', imdbid: 'tt2543164' }, { maxResolutionRank: 4 });
    assert.equal(autoRes.candidates[0].sourceKind, 'debrid', 'auto ranks 4K Debrid ahead of 1080p Usenet');

    priority = 'usenet_first';
    const usenetFirst = await pipe.search({ q: 'Arrival 2016', imdbid: 'tt2543164' }, { maxResolutionRank: 4 });
    assert.notEqual(usenetFirst.candidates[0].sourceKind, 'debrid', 'usenet_first puts Usenet first');
    assert.equal(usenetFirst.candidates.some((c) => c.sourceKind === 'debrid'), true, 'Debrid remains as fallback');

    priority = 'debrid_first';
    const debridFirst = await pipe.search({ q: 'Arrival 2016', imdbid: 'tt2543164' }, { maxResolutionRank: 4 });
    assert.equal(debridFirst.candidates[0].sourceKind, 'debrid', 'debrid_first puts Debrid first');

    // 3. Continue Watching pinnedResume keeps exact pinned Debrid file even when sourcePriority switches to usenet_first!
    priority = 'usenet_first';
    const pinnedDebrid = debridFirst.candidates.find((c) => c.infoHash === '2222222222222222222222222222222222222222');
    const resumed = await pipe.play(
      { q: 'Arrival 2016', imdbid: 'tt2543164', pickKey: pinnedDebrid.pickKey, pick: pinnedDebrid.name, pinnedResume: true, resumeFrac: 0.4 },
      { maxResolutionRank: 4, wantedRuntimeMin: 116 },
    );
    assert.equal(resumed.candidate.pickKey, pinnedDebrid.pickKey, 'Continue Watching must resume the exact pinned Debrid source');
    assert.equal(resumed.vf.sourceKind, 'debrid');
    resumed.vf.close();
    } finally {
      try { if (typeof pipeStore.flush === 'function') pipeStore.flush(); } catch {}
      try { fs.rmSync(pipeDir, { recursive: true, force: true }); } catch {}
    }
  } finally {
    await closeServer(streamSrv);
    await closeServer(nzbSrv);
  }
});

test('Server API: /api/test/debrid auth + encrypted settings masking + Torznab type persistence', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-debrid-srv-'));
  const port = 17900 + Math.floor(Math.random() * 900);
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: path.resolve(__dirname, '..'),
    env: {
      ...process.env,
      PORT: String(port),
      TRIBOON_DATA: tmpDir,
      TRIBOON_SECRET: 'test-debrid-secret-key-0123456789',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const reqJson = (method, urlPath, body, token) => new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: urlPath,
      method,
      headers: {
        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });

  // Wait for server startup
  let ready = false;
  for (let i = 0; i < 60; i++) {
    try {
      const r = await reqJson('GET', '/api/server');
      if (r.status === 200) { ready = true; break; }
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(ready, true, 'server failed to start');

  try {
    // Unauthenticated access to /api/test/debrid must 401
    const anon = await reqJson('POST', '/api/test/debrid', { provider: { type: 'realdebrid', apiKey: 'abc' } });
    assert.equal(anon.status, 401);

    // Setup admin + regular user
    const setup = await reqJson('POST', '/api/setup', { name: 'admin', password: 'password1234' });
    assert.equal(setup.status, 200);
    const adminToken = setup.json.token;

    const inv = await reqJson('POST', '/api/invites', { policy: {} }, adminToken);
    const acc = await reqJson('POST', '/api/invite/accept', { token: inv.json.token, name: 'guest', password: 'password1234' });
    assert.equal(acc.status, 200);
    const userToken = acc.json.token;

    // Regular user must get 403 on /api/test/debrid
    const userTry = await reqJson('POST', '/api/test/debrid', { provider: { type: 'realdebrid', apiKey: 'abc' } }, userToken);
    assert.equal(userTry.status, 403);

    // Save Debrid provider + Torznab indexer + sourcePriority
    const save = await reqJson('POST', '/api/settings', {
      addDebridProvider: { type: 'torbox', name: 'My TorBox', apiKey: 'super_secret_tb_key_999', useSearch: true },
      addIndexer: { name: 'Prowlarr Torznab', url: 'http://localhost:9696/1/api', apikey: 'ix_secret_123', type: 'torznab' },
      sourcePriority: 'debrid_first',
    }, adminToken);
    assert.equal(save.status, 200, `settings save failed: ${save.text}`);

    // GET /api/settings must mask secrets and return metadata + type + priority
    const cfg = await reqJson('GET', '/api/settings', null, adminToken);
    assert.equal(cfg.status, 200);
    assert.equal(cfg.json.sourcePriority, 'debrid_first');
    assert.equal(cfg.json.debridProviders.length, 1);
    assert.equal(cfg.json.debridProviders[0].type, 'torbox');
    assert.equal(cfg.json.debridProviders[0].name, 'My TorBox');
    assert.equal(cfg.json.debridProviders[0].apiKey, '•••');
    assert.equal(cfg.text.includes('super_secret_tb_key_999'), false, 'raw debrid API key must never appear in GET /api/settings');
    assert.equal(cfg.json.indexers[0].type, 'torznab');

    // On-disk settings.json must NOT contain plaintext debrid key
    const diskText = fs.readFileSync(path.join(tmpDir, 'settings.json'), 'utf8');
    assert.equal(diskText.includes('super_secret_tb_key_999'), false, 'debrid API key must be encrypted at rest');

    // Edit & pause in-place preserves secret; remove clears list
    await reqJson('POST', '/api/settings', { editDebridProvider: { index: 0, enabled: false } }, adminToken);
    const paused = await reqJson('GET', '/api/settings', null, adminToken);
    assert.equal(paused.json.debridProviders[0].enabled, false);
    assert.equal(paused.json.debridProviders[0].apiKey, '•••');

    await reqJson('POST', '/api/settings', { removeDebridProvider: 0 }, adminToken);
    const cleared = await reqJson('GET', '/api/settings', null, adminToken);
    assert.equal(cleared.json.debridProviders.length, 0);
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 200));
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('Debrid rescue: Usenet 0-results & Usenet DMCA-missing same release both rescue cleanly via Debrid', async () => {
  const payload = Buffer.alloc(160 * 1024, 0x42);
  const srtText = '1\n00:00:01,000 --> 00:00:03,000\nHello from Debrid sidecar subtitle!\n';
  const streamSrv = http.createServer((req, res) => {
    if (req.url === '/subs/en.srt') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(srtText);
      return;
    }
    const range = req.headers.range;
    if (range) {
      const m = /bytes=(\d+)-(\d*)/.exec(range);
      const start = Number(m[1]);
      const end = m[2] ? Math.min(payload.length - 1, Number(m[2])) : payload.length - 1;
      const slice = payload.subarray(start, end + 1);
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${payload.length}`,
        'Content-Length': String(slice.length),
      });
      res.end(slice);
      return;
    }
    res.writeHead(200, { 'Content-Length': String(payload.length) });
    res.end(payload);
  });
  const streamPort = await listen(streamSrv);

  // Mock Usenet indexer returning 0 hits for rare anime, and a dead/unreachable NZB for a DMCA'd movie
  let usenetMode = 'empty';
  const nzbSrv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    if (usenetMode === 'empty') {
      res.end('<?xml version="1.0"?><rss><channel></channel></rss>');
      return;
    }
    res.end(`<?xml version="1.0"?><rss><channel>
      <item>
        <title>Perfect.Days.2023.1080p.WEB-DL.DDP5.1.H.264-FLUX</title>
        <enclosure url="http://127.0.0.1:${nzbPort}/dead.nzb" length="9000000000" type="application/x-nzb"/>
      </item>
    </channel></rss>`);
  });
  const nzbPort = await listen(nzbSrv);

  const pipeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-debrid-rescue-'));
  const pipeStore = new Store(pipeDir);
  try {
    let createTorrentCalls = 0;
    let checkCachedCalls = 0;
    const prov = { type: 'torbox', name: 'TorBox', apiKey: 'tb_key', enabled: true, useSearch: true };
    const fakeHttp = async (url) => {
      if (url.includes('/torrents/checkcached')) {
        checkCachedCalls++;
        return { status: 200, json: { success: true, data: {} } };
      }
      if (url.includes('/torrents/imdb:') || url.includes('/torrents/search/')) {
        const title = usenetMode === 'empty'
          ? 'Mushishi.S01E01.1080p.BluRay.x264-Coalgirls'
          : 'Perfect.Days.2023.1080p.WEB-DL.DDP5.1.H.264-FLUX';
        return {
          status: 200,
          json: {
            success: true,
            data: {
              torrents: [{
                raw_title: title,
                hash: 'abcdefabcdefabcdefabcdefabcdefabcdefabcd',
                size: 4.5e9,
                cached: true,
                last_known_seeders: 50,
              }],
            },
          },
        };
      }
      if (url.includes('/torrents/createtorrent')) {
        createTorrentCalls++;
        return { status: 200, json: { success: true, data: { torrent_id: 55 } } };
      }
      if (url.includes('/torrents/mylist?id=55')) {
        return {
          status: 200,
          json: {
            success: true,
            data: {
              id: 55,
              download_finished: true,
              files: [
                { id: 1, short_name: 'Perfect.Days.2023.1080p.mkv', size: payload.length },
                { id: 2, short_name: 'Subs/Perfect.Days.2023.English.srt', size: Buffer.byteLength(srtText) },
              ],
            },
          },
        };
      }
      if (url.includes('/torrents/requestdl') && url.includes('file_id=2')) {
        return { status: 200, json: { success: true, data: `http://127.0.0.1:${streamPort}/subs/en.srt` } };
      }
      if (url.includes('/torrents/requestdl')) {
        return { status: 200, json: { success: true, data: `http://127.0.0.1:${streamPort}/video.mkv` } };
      }
      if (url.endsWith('/subs/en.srt')) {
        return { status: 200, text: srtText, json: null };
      }
      return { status: 404, json: null };
    };

    const verdicts = new VerdictCache(pipeStore);
    const pipe = new Pipeline({
      pool: () => { throw new Error('no usenet providers configured'); },
      verdicts,
      mounts: new Map(),
      indexers: () => [{ name: 'MockNZB', url: `http://127.0.0.1:${nzbPort}/api`, apikey: 'k', type: 'newznab' }],
      debridProviders: () => [prov],
      sourcePriority: () => 'usenet_first',
      debridHttpFn: fakeHttp,
      enforceFeatureSize: false,
    });

    // 1. Details-page prepare() on a title Usenet can't find warms searchCache WITHOUT calling createtorrent
    const prep = await pipe.prepare({ q: 'Mushishi S01E01', season: 1, ep: 1 });
    assert.equal(prep.prepared, false);
    assert.equal(prep.candidate.sourceKind, 'debrid');
    assert.equal(createTorrentCalls, 0, 'prepare() must never spam Debrid createtorrent/addMagnet while browsing');

    // 2. Pressing Play immediately uses the warm search cache and plays the Debrid copy
    const rarePlay = await pipe.play({ q: 'Mushishi S01E01', season: 1, ep: 1 });
    assert.equal(rarePlay.vf.sourceKind, 'debrid');
    assert.equal(createTorrentCalls, 1);

    // 3. Health triage, moviehash, and Debrid torrent sidecar subtitles all work on the mount!
    const h = await rarePlay.vf.triage();
    assert.equal(h.verdict, 'verified');
    assert.equal(rarePlay.vf.releaseSubs.length, 1);
    assert.equal(rarePlay.vf.releaseSubs[0].lang, 'eng');
    const subBuf = await rarePlay.vf.readReleaseSub(rarePlay.vf.releaseSubs[0].id);
    assert.equal(subBuf.toString('utf8'), srtText);

    const head = await readAll(rarePlay.vf.read(0, 65536));
    const tail = await readAll(rarePlay.vf.read(rarePlay.vf.size - 65536, rarePlay.vf.size));
    const mh = moviehashFromChunks(head, tail, rarePlay.vf.size);
    assert.match(mh, /^[0-9a-f]{16}$/, 'HttpRangeVfs produces a valid OpenSubtitles moviehash');
    rarePlay.vf.close();

    // 4. Usenet DMCA rescue: pre-record a Usenet 'missing' title verdict on the EXACT same release name!
    usenetMode = 'dmca';
    pipe.searchCache.clear();
    verdicts.set('t:perfect.days.2023.1080p.web.dl.ddp5.1.h.264.flux', 'missing', { stage: 'usenet-dmca' });
    checkCachedCalls = 0;

    const rescued = await pipe.play({ q: 'Perfect Days 2023', imdbid: 'tt27503384' });
    assert.equal(rescued.vf.sourceKind, 'debrid', 'healthy Debrid copy must rescue a DMCA-missing Usenet release of the same name');
    assert.equal(checkCachedCalls, 0, 'usenet_first skips TorBox checkcached when Usenet already returned hits');
    rescued.vf.close();

    // 5. Subtitle picker handles season packs cleanly
    const packSubs = pickDebridSubtitles([
      { id: 1, path: 'Show/Subs/Show.S01E02.eng.srt', size: 42000 },
      { id: 2, path: 'Show/Subs/Show.S01E03.eng.srt', size: 41000 },
      { id: 3, path: 'Show/Subs/Show.S01E02.eng.forced.srt', size: 2000 },
    ], 'Show.S01E02.1080p.mkv', { s: 1, e: 2 });
    assert.equal(packSubs.length, 2);
    assert.equal(packSubs[0].forced, false, 'full English sub ranks above forced sub');
    assert.equal(packSubs[0].lang, 'eng');
  } finally {
    try { if (typeof pipeStore.flush === 'function') pipeStore.flush(); } catch {}
    try { fs.rmSync(pipeDir, { recursive: true, force: true }); } catch {}
    await closeServer(streamSrv);
    await closeServer(nzbSrv);
  }
});

test('debrid.js: AllDebrid v4.1, Premiumize, Debrid-Link v2, and EasyDebrid adapters + unified cache check', async () => {
  const hash = 'f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0';

  // 1. AllDebrid v4.1 (upload -> status -> files nested tree -> unlock + sidecar sub)
  const adHttp = async (url) => {
    if (url.includes('/v4/user')) return { status: 200, json: { status: 'success', data: { user: { username: 'aduser', isPremium: true } } } };
    if (url.includes('/v4/magnet/upload')) return { status: 200, json: { status: 'success', data: { magnets: [{ id: 88, ready: true }] } } };
    if (url.includes('/v4/magnet/files')) {
      return {
        status: 200,
        json: {
          status: 'success',
          data: {
            magnets: [{
              id: 88,
              files: [{
                n: 'Movie.2024',
                e: [
                  { n: 'Movie.2024.1080p.mkv', s: 9e9, l: 'https://alldebrid.com/dl/vid' },
                  { n: 'Movie.2024.eng.srt', s: 45000, l: 'https://alldebrid.com/dl/sub' },
                ],
              }],
            }],
          },
        },
      };
    }
    if (url.includes('/v4/link/unlock')) {
      return { status: 200, json: { status: 'success', data: { link: 'https://cdn.alldebrid.com/Movie.2024.1080p.mkv', filename: 'Movie.2024.1080p.mkv', filesize: 9e9 } } };
    }
    return { status: 404, json: null };
  };
  const adProv = { type: 'alldebrid', apiKey: 'ad_key', enabled: true };
  const adTest = await testDebridProvider(adProv, { httpFn: adHttp });
  assert.equal(adTest.ok, true);
  assert.equal(adTest.username, 'aduser');
  const adRes = await resolveDebridCandidate([adProv], { name: 'Movie.2024.1080p', infoHash: hash }, { waitMs: 500 }, { httpFn: adHttp });
  assert.equal(adRes.provider, 'alldebrid');
  assert.equal(adRes.url, 'https://cdn.alldebrid.com/Movie.2024.1080p.mkv');
  assert.equal(adRes.releaseSubs.length, 1);

  // 2. Premiumize (account/info + cache/check + 1-call transfer/directdl + sidecar sub)
  const pmHttp = async (url) => {
    if (url.includes('/account/info')) return { status: 200, json: { status: 'success', customer_id: 'pm99', premium_until: Math.floor(Date.now() / 1000) + 86400 * 30 } };
    if (url.includes('/cache/check')) return { status: 200, json: { status: 'success', response: [true] } };
    if (url.includes('/transfer/directdl')) {
      return {
        status: 200,
        json: {
          status: 'success',
          content: [
            { path: 'Film.2024/Film.2024.2160p.mkv', size: 18e9, link: 'https://cdn.premiumize.me/film.mkv' },
            { path: 'Film.2024/Subs/English.srt', size: 32000, link: 'https://cdn.premiumize.me/en.srt' },
          ],
        },
      };
    }
    return { status: 404, json: null };
  };
  const pmProv = { type: 'premiumize', apiKey: 'pm_key', enabled: true };
  const pmTest = await testDebridProvider(pmProv, { httpFn: pmHttp });
  assert.equal(pmTest.ok, true);
  assert.equal(pmTest.premium, true);
  const pmCached = await checkDebridCached([pmProv], [hash], { httpFn: pmHttp });
  assert.equal(pmCached.has(hash), true);
  const pmRes = await resolveDebridCandidate([pmProv], { name: 'Film.2024.2160p', infoHash: hash }, {}, { httpFn: pmHttp });
  assert.equal(pmRes.provider, 'premiumize');
  assert.equal(pmRes.url, 'https://cdn.premiumize.me/film.mkv');
  assert.equal(pmRes.releaseSubs.length, 1);

  // 3. Debrid-Link v2 (account/infos + seedbox/add)
  const dlHttp = async (url) => {
    if (url.includes('/account/infos')) return { status: 200, json: { success: true, value: { username: 'dluser', premiumLeft: 86400 * 14 } } };
    if (url.includes('/seedbox/add')) {
      return {
        status: 200,
        json: {
          success: true,
          value: {
            id: 'dl_1',
            downloadPercent: 100,
            files: [{ id: 'f1', name: 'Show.S01E01.1080p.mkv', size: 3e9, downloadUrl: 'https://dl.debrid-link.com/show.mkv', downloadPercent: 100 }],
          },
        },
      };
    }
    return { status: 404, json: null };
  };
  const dlProv = { type: 'debridlink', apiKey: 'dl_key', enabled: true };
  assert.equal((await testDebridProvider(dlProv, { httpFn: dlHttp })).username, 'dluser');
  const dlRes = await resolveDebridCandidate([dlProv], { name: 'Show.S01E01.1080p', infoHash: hash }, {}, { httpFn: dlHttp });
  assert.equal(dlRes.provider, 'debridlink');
  assert.equal(dlRes.url, 'https://dl.debrid-link.com/show.mkv');

  // 4. EasyDebrid v1 (user/details + link/lookup + link/generate)
  const edHttp = async (url) => {
    if (url.includes('/user/details')) return { status: 200, json: { id: 'ed_user', paid_until: Math.floor(Date.now() / 1000) + 86400 * 60 } };
    if (url.includes('/link/lookup')) return { status: 200, json: { cached: [true] } };
    if (url.includes('/link/generate')) {
      return {
        status: 200,
        json: {
          files: [{ filename: 'Indie.2024.1080p.mkv', directory: ['Indie.2024'], size: 6e9, url: 'https://cdn.easydebrid.com/indie.mkv' }],
        },
      };
    }
    return { status: 404, json: null };
  };
  const edProv = { type: 'easydebrid', apiKey: 'ed_key', enabled: true };
  assert.equal((await testDebridProvider(edProv, { httpFn: edHttp })).username, 'ed_user');
  const edCached = await checkDebridCached([edProv], [hash], { httpFn: edHttp });
  assert.equal(edCached.has(hash), true);
  const edRes = await resolveDebridCandidate([edProv], { name: 'Indie.2024.1080p', infoHash: hash }, {}, { httpFn: edHttp });
  assert.equal(edRes.provider, 'easydebrid');
  assert.equal(edRes.url, 'https://cdn.easydebrid.com/indie.mkv');
});

test('HttpRangeVfs: pauses idle timer across consumer yield and supports repeated cooldown link refreshes', async () => {
  const payload = Buffer.alloc(64 * 1024);
  for (let i = 0; i < payload.length; i++) payload[i] = i & 0xff;
  let activeToken = 'tok1';
  let refreshCalls = 0;
  const srv = http.createServer((req, res) => {
    if (req.url === '/probe') {
      res.writeHead(206, {
        'Content-Range': `bytes 0-1/${payload.length}`,
        'Content-Length': '2',
      });
      res.end(payload.subarray(0, 2));
      return;
    }
    if (!req.url.includes(activeToken)) {
      res.writeHead(403);
      res.end('expired');
      return;
    }
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    const start = m ? Number(m[1]) : 0;
    const end = m && m[2] ? Math.min(payload.length - 1, Number(m[2])) : payload.length - 1;
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${payload.length}`,
      'Content-Length': String(end - start + 1),
    });
    // Drip chunks so the consumer pauses between yields for longer than idleTimeoutMs.
    res.write(payload.subarray(start, Math.min(end + 1, start + 16384)));
    setTimeout(() => {
      res.end(payload.subarray(Math.min(end + 1, start + 16384), end + 1));
    }, 10);
  });
  const port = await listen(srv);
  try {
    const vfs = new HttpRangeVfs({
      url: `http://127.0.0.1:${port}/stream?t=tok0`,
      name: 'Movie.mkv',
      size: payload.length,
      idleTimeoutMs: 80,
      refreshCooldownMs: 15,
      refreshUrl: async () => {
        refreshCalls++;
        activeToken = `tok${refreshCalls}`;
        return `http://127.0.0.1:${port}/stream?t=${activeToken}`;
      },
    });
    const out = [];
    let chunkCount = 0;
    for await (const chunk of vfs.read(0, payload.length)) {
      out.push(chunk);
      chunkCount++;
      // Pause for 150ms (> 80ms idleTimeoutMs) while holding yield — must NOT trip ETIMEDOUT!
      if (chunkCount === 1) await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(Buffer.concat(out).equals(payload), true);
    assert.equal(refreshCalls, 1);

    // Expire link again after cooldown — second refresh must also work!
    activeToken = 'tok_expired';
    await new Promise((r) => setTimeout(r, 25));
    const slice = await readAll(vfs.read(0, 1024));
    assert.equal(slice.equals(payload.subarray(0, 1024)), true);
    assert.equal(refreshCalls, 2);
    vfs.close();
  } finally {
    await closeServer(srv);
  }
});

test('debrid.js: Base32 BTIH decoding, binary Windows-1256 subtitle redirect fetch, and post-abort refreshUrl', async () => {
  // Base32 BTIH -> 40-char hex (RFC 4648: JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP -> 48656c6c6f21deadbeef48656c6c6f21deadbeef)
  const hex = extractInfoHash('magnet:?xt=urn:btih:JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&dn=Test');
  assert.equal(hex, '48656c6c6f21deadbeef48656c6c6f21deadbeef');
  assert.equal(extractInfoHash('JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP'), '48656c6c6f21deadbeef48656c6c6f21deadbeef');

  // Binary Windows-1256 Persian bytes ("سلام" = D3 E1 C7 E3) fetched across a 302 redirect without UTF-8 corruption
  const rawWin1256 = Buffer.from([0x31, 0x0a, 0xd3, 0xe1, 0xc7, 0xe3, 0x0a]);
  const bigBuf = Buffer.alloc(4096, 0x41);
  const subSrv = http.createServer((req, res) => {
    if (req.url === '/redir') {
      res.writeHead(302, { Location: '/real.srt' });
      res.end();
      return;
    }
    if (req.url === '/real.srt') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(rawWin1256);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    res.end(bigBuf);
  });
  const port = await listen(subSrv);
  try {
    const got = await fetchDebridBuffer(`http://127.0.0.1:${port}/redir`, { maxBytes: 1024 });
    assert.equal(got.equals(rawWin1256), true, 'raw non-UTF-8 subtitle bytes must be preserved across 302 redirect');
    await assert.rejects(() => fetchDebridBuffer(`http://127.0.0.1:${port}/big`, { maxBytes: 1024 }), /too large/i);
  } finally {
    await closeServer(subSrv);
  }

  // refreshUrl must succeed even after the mount-time AbortController aborts!
  const mountAc = new AbortController();
  let calls = 0;
  const fakeHttp = async (url, opts) => {
    if (opts && opts.signal && opts.signal.aborted) {
      const e = new Error('aborted'); e.code = 'ABORT_ERR'; throw e;
    }
    if (url.includes('/transfer/directdl')) {
      calls++;
      return {
        status: 200,
        json: {
          status: 'success',
          content: [{ path: 'Movie.2024.1080p.mkv', size: 5e9, link: `https://cdn.example/v${calls}.mkv` }],
        },
      };
    }
    return { status: 404, json: null };
  };
  const resolved = await resolveDebridCandidate(
    [{ type: 'premiumize', apiKey: 'pm_key', enabled: true }],
    { name: 'Movie.2024.1080p', infoHash: hex },
    {},
    { httpFn: fakeHttp, signal: mountAc.signal },
  );
  assert.equal(resolved.url, 'https://cdn.example/v1.mkv');
  mountAc.abort();
  const refreshed = await resolved.refreshUrl();
  assert.equal(refreshed, 'https://cdn.example/v2.mkv', 'refreshUrl must not reuse aborted mount signal');
});

test('Pipeline: searchAudiobook/isAvailable ignore Torznab & usenet_first skips slow Torznab when Usenet hits fast', async () => {
  let torznabHits = 0;
  const fastUsenetSrv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    res.end(`<?xml version="1.0"?><rss><channel>
      <item>
        <title>Arrival.2016.1080p.BluRay.x264-SPARKS</title>
        <enclosure url="http://127.0.0.1:${usenetPort}/arrival.nzb" length="8500000000" type="application/x-nzb"/>
      </item>
    </channel></rss>`);
  });
  const usenetPort = await listen(fastUsenetSrv);

  const slowTorznabSrv = http.createServer((req, res) => {
    torznabHits++;
    setTimeout(() => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      res.end('<?xml version="1.0"?><rss><channel></channel></rss>');
    }, 1500);
  });
  const torznabPort = await listen(slowTorznabSrv);

  const pipeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-debrid-fast-'));
  const pipeStore = new Store(pipeDir);
  try {
    const pipe = new Pipeline({
      pool: () => { throw new Error('unused'); },
      indexers: () => [
        { name: 'FastUsenet', url: `http://127.0.0.1:${usenetPort}/api`, apikey: 'u', type: 'newznab' },
        { name: 'SlowTorznab', url: `http://127.0.0.1:${torznabPort}/api`, apikey: 't', type: 'torznab' },
      ],
      debridProviders: () => [{ type: 'realdebrid', name: 'RD', apiKey: 'rd_key', enabled: true }],
      sourcePriority: () => 'usenet_first',
      verdicts: new VerdictCache(pipeStore),
      mounts: new Map(),
      enforceFeatureSize: false,
    });

    // 1. searchAudiobook & isAvailable must NEVER query Torznab indexers
    const abRes = await pipe.searchAudiobook({ title: 'Dune', author: 'Frank Herbert' }, { timeoutMs: 800 });
    assert.ok(Array.isArray(abRes.candidates));
    await pipe.isAvailable({ title: 'Dune', author: 'Frank Herbert' }, { timeoutMs: 800 });
    assert.equal(torznabHits, 0, 'audiobook queries must never hit Torznab indexers');

    // 2. usenet_first search must NOT wait 1500ms on slow Torznab once Usenet returns hits
    const t0 = Date.now();
    const sr = await pipe.search({ q: 'Arrival 2016', year: 2016 }, {}, { timeoutMs: 2000, widenSearch: false });
    const elapsed = Date.now() - t0;
    assert.ok(sr.candidates.length >= 1, 'Usenet hit returned');
    assert.notEqual(sr.candidates[0].sourceKind, 'debrid');
    assert.ok(elapsed < 900, `usenet_first should finish fast without waiting 1500ms on slow Torznab (took ${elapsed}ms)`);
  } finally {
    await closeServer(fastUsenetSrv);
    await closeServer(slowTorznabSrv);
    try { fs.rmSync(pipeDir, { recursive: true, force: true }); } catch {}
  }
});

test('HttpRangeVfs & subtitles: bounded early-EOF failure marks mount blocked, single-flight refresh, 32-lang subs', async () => {
  const { releaseSubLanguage } = require('../server/archive');
  // 1. Both archive.js (Usenet) and debrid.js detect folder-delimited & expanded languages
  assert.equal(releaseSubLanguage('Subs/Persian.srt'), 'fas');
  assert.equal(releaseSubLanguage('Subs\\Arabic (SDH).srt'), 'ara');
  assert.equal(releaseSubLanguage('Subs/Movie[Hindi].vtt'), 'hin');
  const debridSubs = pickDebridSubtitles([
    { id: 1, path: 'Movie\\Subs\\Persian.srt', size: 35000 },
    { id: 2, path: 'Movie/Subs/Show.S01E04.Korean.srt', size: 36000 },
    { id: 3, path: 'Movie/Subs/Hebrew.ass', size: 40000 },
  ], 'Movie.2024.1080p.mkv', null);
  assert.deepEqual(debridSubs.map((s) => s.lang).sort(), ['fas', 'heb', 'kor']);

  // 2. Clean 0-byte EOF must NOT spin infinitely; must fail bounded and mark vf.health.verdict === 'blocked'
  let hits = 0;
  const zeroSrv = http.createServer((req, res) => {
    hits++;
    res.writeHead(206, { 'Content-Range': 'bytes 0-1023/1024', 'Content-Length': '1024' });
    res.end(); // clean immediate EOF with 0 bytes!
  });
  const zeroPort = await listen(zeroSrv);
  try {
    const vfs = new HttpRangeVfs({
      url: `http://127.0.0.1:${zeroPort}/dead.mkv`,
      name: 'Dead.mkv',
      size: 1024,
      idleTimeoutMs: 500,
    });
    await assert.rejects(() => readAll(vfs.read(0, 1024)), /ended|reset|abort/i);
    assert.ok(hits <= 4, `clean 0-byte EOF must stop after bounded retries (got ${hits} hits)`);
    assert.equal(vfs.health.verdict, 'blocked', 'permanent read failure must mark HttpRangeVfs health blocked');
    vfs.close();
  } finally {
    await closeServer(zeroSrv);
  }

  // 3. Concurrent 403 reads share a single refreshUrl flight instead of storming Debrid API
  const data = Buffer.alloc(4096, 0x5a);
  let tok = 'v1';
  let refreshCount = 0;
  const stormSrv = http.createServer((req, res) => {
    if (!req.url.includes(tok)) { res.writeHead(403); res.end('expired'); return; }
    res.writeHead(206, { 'Content-Range': `bytes 0-${data.length - 1}/${data.length}`, 'Content-Length': String(data.length) });
    res.end(data);
  });
  const stormPort = await listen(stormSrv);
  try {
    const vfs = new HttpRangeVfs({
      url: `http://127.0.0.1:${stormPort}/f?t=stale`,
      name: 'Storm.mkv',
      size: data.length,
      refreshCooldownMs: 5000,
      refreshUrl: async () => {
        refreshCount++;
        await new Promise((r) => setTimeout(r, 30));
        return `http://127.0.0.1:${stormPort}/f?t=${tok}`;
      },
    });
    const [a, b, c] = await Promise.all([
      readAll(vfs.read(0, data.length)),
      readAll(vfs.read(0, data.length)),
      readAll(vfs.read(0, data.length)),
    ]);
    assert.equal(refreshCount, 1, 'concurrent 403s must coalesce into one single-flight refreshUrl call');
    assert.equal(a.equals(data) && b.equals(data) && c.equals(data), true);
    vfs.close();
  } finally {
    await closeServer(stormSrv);
  }

  // 4. normalizeDebridProviders strips apiBase/searchBase by default (SSRF defense)
  const { normalizeDebridProviders } = require('../server/debrid');
  const stripped = normalizeDebridProviders([
    { type: 'torbox', apiKey: 'k1', apiBase: 'http://127.0.0.1:9999', searchBase: 'http://169.254.169.254' },
  ]);
  assert.equal(stripped[0].apiBase, undefined, 'custom apiBase must be stripped in production mode');
  assert.equal(stripped[0].searchBase, undefined, 'custom searchBase must be stripped in production mode');
});

test('Pipeline: manual Debrid Sources pick beats Usenet prepared mount, usenet_first defer cache, cross-quality cache, and pinned resume', async () => {
  const hash1080 = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
  const hash4k = 'f6e5d4c3b2a1f6e5d4c3b2a1f6e5d4c3b2a1f6e5';
  const fileBuf = Buffer.alloc(64 * 1024, 0x33);

  const cdnSrv = http.createServer((req, res) => {
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'Content-Length': String(fileBuf.length), 'Accept-Ranges': 'bytes' });
      return res.end();
    }
    res.writeHead(206, {
      'Content-Range': `bytes 0-${fileBuf.length - 1}/${fileBuf.length}`,
      'Content-Length': String(fileBuf.length),
      'Accept-Ranges': 'bytes',
    });
    res.end(fileBuf);
  });
  const cdnPort = await listen(cdnSrv);

  const fastUsenetSrv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    res.end(`<?xml version="1.0"?><rss><channel>
      <item>
        <title>Interstellar.2014.2160p.UHD.BluRay.x265-USENET</title>
        <enclosure url="http://127.0.0.1:${usenetPort}/interstellar.nzb" length="18000000000" type="application/x-nzb"/>
      </item>
    </channel></rss>`);
  });
  const usenetPort = await listen(fastUsenetSrv);

  // Slow Torznab (260ms > 150ms fast-path grace) so usenet_first auto-search defers it,
  // while Sources drawer (includeAllSources) and explicit Debrid picks MUST wait and include it!
  const slowTorznabSrv = http.createServer((req, res) => {
    setTimeout(() => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      res.end(`<?xml version="1.0"?><rss><channel>
        <item>
          <title>Interstellar.2014.1080p.BluRay.x264-DEBRID</title>
          <enclosure url="magnet:?xt=urn:btih:${hash1080}" length="9500000000" type="application/x-bittorrent"/>
          <torznab:attr name="infohash" value="${hash1080}"/>
          <torznab:attr name="seeders" value="250"/>
        </item>
        <item>
          <title>Interstellar.2014.2160p.WEB-DL.x265-DEBRID4K</title>
          <enclosure url="magnet:?xt=urn:btih:${hash4k}" length="15000000000" type="application/x-bittorrent"/>
          <torznab:attr name="infohash" value="${hash4k}"/>
          <torznab:attr name="seeders" value="180"/>
        </item>
      </channel></rss>`);
    }, 260);
  });
  const torznabPort = await listen(slowTorznabSrv);

  const fakeDebridHttp = async (url) => {
    if (url.includes('/transfer/directdl')) {
      return {
        status: 200,
        json: {
          status: 'success',
          content: [{ path: 'Interstellar.2014.1080p.BluRay.mkv', size: fileBuf.length, link: `http://127.0.0.1:${cdnPort}/movie.mkv` }],
        },
      };
    }
    if (url.includes('/cache/check')) {
      return { status: 200, json: { status: 'success', response: [true, true] } };
    }
    return { status: 404, json: null };
  };

  const pipeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-debrid-pick-'));
  const pipeStore = new Store(pipeDir);
  try {
    const pipe = new Pipeline({
      pool: () => { throw new Error('Usenet pool must NOT be touched when Debrid is manually picked'); },
      indexers: () => [
        { name: 'FastUsenet', url: `http://127.0.0.1:${usenetPort}/api`, apikey: 'u', type: 'newznab' },
        { name: 'SlowTorznab', url: `http://127.0.0.1:${torznabPort}/api`, apikey: 't', type: 'torznab' },
      ],
      debridProviders: () => [{ type: 'premiumize', name: 'PM', apiKey: 'pm_key', enabled: true }],
      sourcePriority: () => 'usenet_first',
      debridHttpFn: fakeDebridHttp,
      validateDebridUrl: () => true,
      verdicts: new VerdictCache(pipeStore),
      mounts: new Map(),
      enforceFeatureSize: false,
    });

    // 1. Auto fast-path search under usenet_first caches a Usenet-only (debridDeferred) hit
    const fastAuto = await pipe.search({ q: 'Interstellar 2014', year: 2014 }, { preferResolutionRank: 4 }, { timeoutMs: 2000, widenSearch: false });
    assert.ok(fastAuto.candidates.every((c) => c.sourceKind !== 'debrid'), 'usenet_first fast path returned Usenet without waiting on slow Torznab');

    // 2. Opening Sources drawer (includeAllSources: true) MUST bypass the deferred cache and show Debrid
    const drawer = await pipe.search({ q: 'Interstellar 2014', year: 2014 }, { preferResolutionRank: 4 }, { timeoutMs: 2000, widenSearch: false, includeAllSources: true });
    const debrid1080 = drawer.candidates.find((c) => c.sourceKind === 'debrid' && c.name.includes('1080p'));
    const debrid4k = drawer.candidates.find((c) => c.sourceKind === 'debrid' && c.name.includes('2160p'));
    assert.ok(debrid1080 && debrid4k, 'Sources drawer includes both Debrid candidates');

    // 3. Seed fake prepared Usenet mounts (both 1080p & 4K) simulating Details warmup before user tapped Debrid
    const usenetCand = drawer.candidates.find((c) => c.sourceKind !== 'debrid');
    const fakeUsenetVf = { id: 'usenet-prep-1', name: usenetCand.name, size: 18e9, close() {} };
    pipe.mounts.set(fakeUsenetVf.id, fakeUsenetVf);
    const prepKey = pipe._prepareJobKey({ q: 'Interstellar 2014', year: 2014 }, { preferResolutionRank: 3, maxResolutionRank: 3 });
    const prepKey4k = pipe._prepareJobKey({ q: 'Interstellar 2014', year: 2014 }, { preferResolutionRank: 4, maxResolutionRank: 4 });
    const fakeRec = {
      titleId: pipe._titleIdentity({ q: 'Interstellar 2014', year: 2014 }),
      candidate: usenetCand,
      vf: fakeUsenetVf,
      at: Date.now(),
    };
    pipe.titlePreparedReady.set(prepKey, fakeRec);
    pipe.titlePreparedReady.set(prepKey4k, fakeRec);

    // 4. User manually picks the 1080p Debrid row (wantUhd flips false vs Sources' wantUhd=true!):
    //    MUST ignore the prepared Usenet mount, play the exact 1080p Debrid release, and replace/evict old Usenet warmups.
    const playRes = await pipe.play(
      { q: 'Interstellar 2014', year: 2014, pick: debrid1080.name, pickKey: debrid1080.pickKey },
      { preferResolutionRank: 3, maxResolutionRank: 3 },
    );
    assert.equal(playRes.candidate.sourceKind, 'debrid', 'manual Debrid pick MUST play Debrid, not Usenet');
    assert.equal(playRes.candidate.pickKey, debrid1080.pickKey);
    assert.equal(pipe.titlePreparedReady.get(prepKey).candidate.pickKey, debrid1080.pickKey, 'prepared entry replaced with new Debrid source');
    assert.equal(pipe.titlePreparedReady.has(prepKey4k), false, 'stale 4K Usenet prepared mount evicted after manual Debrid pick');

    // 5. Fallback order on manual Debrid pick prefers OTHER Debrid candidates before Usenet
    const ordered = pipe._playableCandidates(drawer.candidates, { pickKey: debrid1080.pickKey, pick: debrid1080.name });
    assert.equal(ordered[0].pickKey, debrid1080.pickKey);
    assert.equal(ordered[1].sourceKind, 'debrid', 'if manually picked Debrid fails, another Debrid candidate comes before Usenet');

    // 6. Subsequent Continue Watching / Resume with pinnedResume: true on that Debrid pickKey (still in usenet_first!)
    //    MUST replay the pinned Debrid source instead of reverting to Usenet!
    pipe.searchCache.clear();
    const resumeRes = await pipe.play(
      { q: 'Interstellar 2014', year: 2014, pick: debrid1080.name, pickKey: debrid1080.pickKey, pinnedResume: true },
      { preferResolutionRank: 3, maxResolutionRank: 4 },
    );
    assert.equal(resumeRes.candidate.sourceKind, 'debrid', 'pinned Debrid resume replays Debrid even in usenet_first mode');
    assert.equal(resumeRes.candidate.pickKey, debrid1080.pickKey);
  } finally {
    await closeServer(cdnSrv);
    await closeServer(fastUsenetSrv);
    await closeServer(slowTorznabSrv);
    try { fs.rmSync(pipeDir, { recursive: true, force: true }); } catch {}
  }
});

test('scoring: RiffTrax and commentary-only tracks are strongly demoted below normal copies yet stay pickable', () => {
  const { scoreRelease } = require('../server/scoring');
  const normal = scoreRelease({
    name: 'The.Matrix.1999.1080p.BluRay.x264-GROUP',
    sizeBytes: 10e9,
  }, { maxResolutionRank: 4 });
  const riff = scoreRelease({
    name: 'The.Matrix.1999.RiffTrax.2160p.UHD.BluRay.REMUX.DV.HDR10.TrueHD.Atmos-GROUP',
    sizeBytes: 55e9,
  }, { maxResolutionRank: 4, preferResolutionRank: 4 });
  const commOnly = scoreRelease({
    name: 'The.Matrix.1999.Commentary.Track.Only.1080p.BluRay',
    sizeBytes: 8e9,
  }, { maxResolutionRank: 4 });
  assert.ok(riff.reasons.some((r) => r.startsWith('rifftrax-commentary')), 'RiffTrax receives rifftrax-commentary reason');
  assert.ok(commOnly.reasons.some((r) => r.startsWith('rifftrax-commentary')), 'Commentary Track Only receives rifftrax-commentary reason');
  assert.ok(normal.score > riff.score, 'normal 1080p copy outranks 4K RiffTrax remux');
  assert.ok(riff.score > -5000, 'RiffTrax remains manually pickable in Sources');
});

test('debrid.js: TorBox useSearch defaults off and skips retired search-api.torbox.app when no searchBase is set', async () => {
  const { normalizeDebridProviders } = require('../server/debrid');
  const [norm] = normalizeDebridProviders([{ type: 'torbox', apiKey: 'tb_key' }]);
  assert.equal(norm.useSearch, false, 'TorBox useSearch must default to false after search-api.torbox.app retirement');
  const rows = await searchTorBox({ type: 'torbox', apiKey: 'tb_key', useSearch: true }, { imdbid: 'tt0133093' });
  assert.deepEqual(rows, [], 'searchTorBox with no custom searchBase must return [] immediately without hitting retired host');
});

test('debrid.js: checkDebridCachedDetailed coalesces concurrent calls and memoizes within TTL', async () => {
  const { checkDebridCachedDetailed, clearDebridCloudCache } = require('../server/debrid');
  clearDebridCloudCache();
  let calls = 0;
  const hHit = '1111111111111111111111111111111111111111';
  const hMiss = '2222222222222222222222222222222222222222';
  const fakeHttp = async (url) => {
    calls++;
    await new Promise((r) => setTimeout(r, 25));
    return {
      status: 200,
      json: { success: true, data: { [hHit]: { name: 'Cached.Movie.2024.mkv' } } },
    };
  };
  const provs = [{ type: 'torbox', name: 'TorBox', apiKey: 'tb_memo_test_key', enabled: true }];

  // Two simultaneous callers (e.g. /api/search + /api/prepare) share a single outbound HTTP call
  const [r1, r2] = await Promise.all([
    checkDebridCachedDetailed(provs, [hHit, hMiss], { httpFn: fakeHttp }),
    checkDebridCachedDetailed(provs, [hMiss, hHit], { httpFn: fakeHttp }),
  ]);
  assert.equal(calls, 1, 'concurrent identical cache-check batches must coalesce into 1 HTTP call');
  assert.equal(r1.cached.has(hHit), true);
  assert.equal(r1.cached.has(hMiss), false);
  assert.equal(r2.cached.has(hHit), true);

  // Subsequent repeat lookup within TTL is served from memo with 0 additional HTTP calls
  const r3 = await checkDebridCachedDetailed(provs, [hHit, hMiss], { httpFn: fakeHttp });
  assert.equal(calls, 1, 'repeat lookup within TTL must hit memo cache');
  assert.equal(r3.cached.has(hHit), true);

  // clearDebridCloudCache() flushes the memo so fresh lookups hit the provider again
  clearDebridCloudCache();
  const r4 = await checkDebridCachedDetailed(provs, [hHit], { httpFn: fakeHttp });
  assert.equal(calls, 2, 'clearDebridCloudCache must clear cached hash verdicts');
  assert.equal(r4.cached.has(hHit), true);
});

test('Debrid rescue: usenet_first live DMCA failure during _advance rescues via Debrid without ReferenceError', async () => {
  const payload = Buffer.alloc(128 * 1024, 0x33);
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

  // Usenet indexer returns an un-verdicted NZB whose grab URL 404s (simulating live DMCA / failed grab during _advance)
  const nzbSrv = http.createServer((req, res) => {
    if (req.url.includes('dmca.nzb')) {
      res.writeHead(404);
      res.end('gone');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    res.end(`<?xml version="1.0"?><rss><channel>
      <item>
        <title>Live.DMCA.Rescue.2024.1080p.WEB-DL.H.264-GRP</title>
        <enclosure url="http://127.0.0.1:${nzbPort}/dmca.nzb" length="4000000000" type="application/x-nzb"/>
      </item>
    </channel></rss>`);
  });
  const nzbPort = await listen(nzbSrv);

  const pipeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-live-dmca-rescue-'));
  const pipeStore = new Store(pipeDir);
  try {
    const prov = { type: 'torbox', name: 'TorBox', apiKey: 'tb_live_rescue_key', enabled: true, useSearch: true };
    const fakeHttp = async (url) => {
      if (url.includes('/torrents/imdb:') || url.includes('/torrents/search/')) {
        return {
          status: 200,
          json: {
            success: true,
            data: {
              torrents: [{
                raw_title: 'Live.DMCA.Rescue.2024.1080p.WEB-DL.H.264-GRP',
                hash: 'fedcbafedcbafedcbafedcbafedcbafedcbafedc',
                size: 4e9,
                cached: true,
                last_known_seeders: 40,
              }],
            },
          },
        };
      }
      if (url.includes('/torrents/createtorrent')) return { status: 200, json: { success: true, data: { torrent_id: 77 } } };
      if (url.includes('/torrents/mylist?id=77')) {
        return {
          status: 200,
          json: {
            success: true,
            data: { id: 77, download_finished: true, files: [{ id: 1, short_name: 'Live.DMCA.Rescue.2024.1080p.mkv', size: payload.length }] },
          },
        };
      }
      if (url.includes('/torrents/requestdl')) return { status: 200, json: { success: true, data: `http://127.0.0.1:${streamPort}/movie.mkv` } };
      return { status: 404, json: null };
    };

    const pipe = new Pipeline({
      pool: () => ({ stat: async () => false, body: async () => { throw new Error('430'); } }),
      verdicts: new VerdictCache(pipeStore),
      mounts: new Map(),
      indexers: () => [{ name: 'MockNZB', url: `http://127.0.0.1:${nzbPort}/api`, apikey: 'k', type: 'newznab' }],
      debridProviders: () => [prov],
      sourcePriority: () => 'usenet_first',
      debridHttpFn: fakeHttp,
      enforceFeatureSize: false,
    });

    const rescued = await pipe.play({ q: 'Live DMCA Rescue 2024', imdbid: 'tt9998887' });
    assert.ok(rescued && rescued.vf, 'live DMCA rescue must return a playable mount');
    assert.equal(rescued.vf.sourceKind, 'debrid');
    rescued.vf.close();
  } finally {
    try { if (typeof pipeStore.flush === 'function') pipeStore.flush(); } catch {}
    try { fs.rmSync(pipeDir, { recursive: true, force: true }); } catch {}
    await closeServer(streamSrv);
    await closeServer(nzbSrv);
  }
});

test('Pipeline: debrid_first fast path skips slow Usenet, coalesces wantUhd searches, and preserves Sources drawer + mode switches', async () => {
  const { clearDebridCloudCache } = require('../server/debrid');
  clearDebridCloudCache();
  let usenetReqs = 0;
  const slowUsenetSrv = http.createServer((req, res) => {
    usenetReqs++;
    setTimeout(() => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      res.end(`<?xml version="1.0"?><rss><channel>
        <item>
          <title>Blade.Runner.2099.S01E01.2160p.WEB-DL.H.265-USENET</title>
          <enclosure url="http://127.0.0.1:${usenetPort}/br2099.nzb" length="6800000000" type="application/x-nzb"/>
        </item>
      </channel></rss>`);
    }, 1200);
  });
  const usenetPort = await listen(slowUsenetSrv);

  const hash = '1234567890abcdef1234567890abcdef12345678';
  let torboxSearches = 0;
  const fakeDebridHttp = async (url) => {
    if (url.includes('/torrents/imdb:') || url.includes('/torrents/search/')) {
      torboxSearches++;
      await new Promise((r) => setTimeout(r, 30));
      return {
        status: 200,
        json: {
          success: true,
          data: {
            torrents: [{
              raw_title: 'Blade.Runner.2099.S01E01.2160p.AMZN.WEB-DL.DDP5.1.H.265-DEBRID',
              hash,
              size: 6.8e9,
              cached: true,
              last_known_seeders: 120,
            }],
          },
        },
      };
    }
    if (url.includes('/torrents/checkcached')) {
      return { status: 200, json: { success: true, data: { [hash]: { name: 'Blade.Runner.2099' } } } };
    }
    return { status: 404, json: null };
  };

  const pipeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-debrid-first-fast-'));
  const pipeStore = new Store(pipeDir);
  try {
    let priority = 'debrid_first';
    const pipe = new Pipeline({
      pool: () => { throw new Error('unused'); },
      verdicts: new VerdictCache(pipeStore),
      mounts: new Map(),
      indexers: () => [{ name: 'SlowUsenet', url: `http://127.0.0.1:${usenetPort}/api`, apikey: 'u', type: 'newznab' }],
      debridProviders: () => [{ type: 'torbox', name: 'TorBox', apiKey: 'tb_fast_key', enabled: true, useSearch: true }],
      sourcePriority: () => priority,
      debridHttpFn: fakeDebridHttp,
      enforceFeatureSize: false,
    });

    // 1. Concurrent wantUhd=true + wantUhd=false in debrid_first finishes fast (<700ms vs 1200ms Usenet)
    //    AND coalesces into a single outbound search (no duplicate fanout).
    const t0 = Date.now();
    const [r4k, rAvail] = await Promise.all([
      pipe.search({ q: 'Blade Runner 2099 S01E01', imdbid: 'tt18224594', season: 1, ep: 1 }, { preferResolutionRank: 4 }, { timeoutMs: 2500 }),
      pipe.search({ q: 'Blade Runner 2099 S01E01', imdbid: 'tt18224594', season: 1, ep: 1 }, {}, { timeoutMs: 2500 }),
    ]);
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 800, `debrid_first fast path should not wait 1200ms on slow Usenet (took ${elapsed}ms)`);
    assert.equal(r4k.candidates[0].sourceKind, 'debrid');
    assert.equal(rAvail.candidates[0].sourceKind, 'debrid');
    assert.equal(torboxSearches, 1, 'concurrent wantUhd=true and wantUhd=false searches must coalesce into 1 flight');
    assert.equal(usenetReqs, 1, 'debrid_first fast path skips widened Usenet extras (only 1 cancellable main query)');

    // 2. Switching to usenet_first invalidates the usenetDeferred cache and returns Usenet!
    priority = 'usenet_first';
    const uFirst = await pipe.search({ q: 'Blade Runner 2099 S01E01', imdbid: 'tt18224594', season: 1, ep: 1 }, { preferResolutionRank: 4 }, { timeoutMs: 2500, widenSearch: false });
    assert.equal(uFirst.candidates[0].sourceKind, undefined, 'usenet_first bypasses usenetDeferred cache and returns Usenet first');

    // 3. Back to debrid_first: Sources drawer (includeAllSources: true) MUST include BOTH Debrid and Usenet.
    priority = 'debrid_first';
    pipe.searchCache.clear();
    await pipe.search({ q: 'Blade Runner 2099 S01E01', imdbid: 'tt18224594', season: 1, ep: 1 }, { preferResolutionRank: 4 }, { timeoutMs: 2500, widenSearch: false });
    const drawer = await pipe.search({ q: 'Blade Runner 2099 S01E01', imdbid: 'tt18224594', season: 1, ep: 1 }, { preferResolutionRank: 4 }, { timeoutMs: 2500, widenSearch: false, includeAllSources: true });
    assert.equal(drawer.candidates.some((c) => c.sourceKind === 'debrid'), true, 'Sources drawer keeps Debrid');
    assert.equal(drawer.candidates.some((c) => c.sourceKind !== 'debrid'), true, 'Sources drawer bypasses usenetDeferred and includes Usenet');
  } finally {
    try { if (typeof pipeStore.flush === 'function') pipeStore.flush(); } catch {}
    try { fs.rmSync(pipeDir, { recursive: true, force: true }); } catch {}
    await closeServer(slowUsenetSrv);
  }
});

test('Debrid prepare & TorBox cloud reuse: zero-clutter cloud warm, live mount reuse, and 404 fallback', async () => {
  const { clearDebridCloudCache, searchDebridCloud } = require('../server/debrid');
  clearDebridCloudCache();
  const payload = Buffer.alloc(128 * 1024, 0x42);
  const streamSrv = http.createServer((req, res) => {
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    const start = m ? Number(m[1]) : 0;
    const end = m && m[2] ? Math.min(payload.length - 1, Number(m[2])) : payload.length - 1;
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${payload.length}`,
      'Content-Length': String(end - start + 1),
      'Accept-Ranges': 'bytes',
    });
    res.end(payload.subarray(start, end + 1));
  });
  const streamPort = await listen(streamSrv);

  const cloudHash = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const freshHash = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  let createCalls = 0;
  let requestDlCalls = 0;
  let failCloudRequestDl = false;

  const prov = { type: 'torbox', name: 'TorBox', apiKey: 'tb_cloud_reuse_key', enabled: true, useSearch: true };
  const fakeHttp = async (url) => {
    if (url.includes('/torrents/mylist?bypass_cache=false')) {
      return {
        status: 200,
        json: {
          success: true,
          data: [{
            id: 909,
            hash: cloudHash,
            name: 'Doomsday.2008.2160p.UHD.BluRay.x265-B0MBARDiERS',
            size: 18e9,
            download_present: true,
            download_finished: true,
            files: [{ id: 11, short_name: 'doomsday.2008.2160p.mkv', size: payload.length }],
          }],
        },
      };
    }
    if (url.includes('/torrents/imdb:') || url.includes('/torrents/search/')) {
      const isDoom = url.includes('tt0483607') || /doomsday/i.test(url);
      return {
        status: 200,
        json: {
          success: true,
          data: {
            torrents: [{
              raw_title: isDoom
                ? 'Doomsday.2008.2160p.UHD.BluRay.x265-B0MBARDiERS'
                : 'Fresh.Movie.2024.1080p.WEB-DL.H.264-GROUP',
              hash: isDoom ? cloudHash : freshHash,
              size: isDoom ? 18e9 : 6.5e9,
              cached: true,
              last_known_seeders: 80,
            }],
          },
        },
      };
    }
    if (url.includes('/torrents/createtorrent')) {
      createCalls++;
      return { status: 200, json: { success: true, data: { torrent_id: 910 } } };
    }
    if (url.includes('/torrents/mylist?id=910')) {
      return {
        status: 200,
        json: {
          success: true,
          data: { id: 910, download_finished: true, files: [{ id: 12, short_name: 'doomsday.2008.2160p.mkv', size: payload.length }] },
        },
      };
    }
    if (url.includes('/torrents/requestdl')) {
      requestDlCalls++;
      if (failCloudRequestDl && url.includes('torrent_id=909')) {
        return { status: 404, json: { success: false, detail: 'deleted from cloud' } };
      }
      return { status: 200, json: { success: true, data: `http://127.0.0.1:${streamPort}/movie.mkv` } };
    }
    return { status: 404, json: null };
  };

  const pipeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-debrid-cloud-prep-'));
  const pipeStore = new Store(pipeDir);
  try {
    // Seed cloud cache as built-in search does in production.
    const cloudRows = await searchDebridCloud([prov], { httpFn: fakeHttp });
    assert.equal(cloudRows.length, 1);

    const pipe = new Pipeline({
      pool: () => { throw new Error('unused'); },
      verdicts: new VerdictCache(pipeStore),
      mounts: new Map(),
      indexers: () => [],
      debridProviders: () => [prov],
      sourcePriority: () => 'debrid_first',
      debridHttpFn: fakeHttp,
      enforceFeatureSize: false,
    });

    // 1. Cloud-owned title (Continue Watching!) pre-mounts during prepare() with ZERO createtorrent calls!
    const prepCloud = await pipe.prepare({ q: 'Doomsday 2008', imdbid: 'tt0483607' });
    assert.equal(prepCloud.prepared, true, 'cloud-owned Debrid title pre-mounts cleanly during prepare()');
    assert.equal(createCalls, 0, 'TorBox cloud direct reuse skips createtorrent completely');
    assert.equal(requestDlCalls, 1, 'only 1 requestdl call needed');

    // 2. Subsequent prepare() reuses the already-live mount at 0 API calls!
    const prepAgain = await pipe.prepare({ q: 'Doomsday 2008', imdbid: 'tt0483607' });
    assert.equal(prepAgain.prepared, true);
    assert.equal(prepAgain.vf.id, prepCloud.vf.id);
    assert.equal(requestDlCalls, 1, 're-prepare reuses already-live mount with 0 API calls');

    // 3. Play joins the prepared Debrid mount in 0ms (0 extra API calls)!
    const played = await pipe.play({ q: 'Doomsday 2008', imdbid: 'tt0483607' });
    assert.equal(played.vf.id, prepCloud.vf.id);
    assert.equal(requestDlCalls, 1, 'play() joins prepared cloud Debrid mount with 0 extra API calls');
    assert.equal(createCalls, 0);
    played.vf.close();

    // 4. Un-owned fresh movie does NOT call createtorrent during prepare(); marks searchWarmed: true
    const prepFresh = await pipe.prepare({ q: 'Fresh Movie 2024', imdbid: 'tt1112223' });
    assert.equal(prepFresh.prepared, false);
    assert.equal(prepFresh.searchWarmed, true);
    assert.equal(createCalls, 0, 'un-owned fresh title still never spams createtorrent in prepare()');

    // 5. If a stale cloud torrent_id 404s on requestdl, resolveDebridCandidate falls back to createtorrent!
    failCloudRequestDl = true;
    const fb = await resolveDebridCandidate([prov], { name: 'Doomsday.2008.2160p', infoHash: cloudHash }, {}, { httpFn: fakeHttp });
    assert.equal(createCalls, 1, 'stale cloud 404 falls back cleanly to createtorrent');
    assert.equal(fb.provider, 'torbox');
  } finally {
    try { if (typeof pipeStore.flush === 'function') pipeStore.flush(); } catch {}
    try { fs.rmSync(pipeDir, { recursive: true, force: true }); } catch {}
    await closeServer(streamSrv);
  }
});

test('HttpRangeVfs: bounded head/tail RAM cache serves repeat header/Cues reads with 0 CDN round-trips and frees on close', async () => {
  const size = 3 * 1024 * 1024; // 3 MB (>= 2 MB auto-cache threshold)
  const payload = Buffer.alloc(size);
  for (let i = 0; i < size; i += 4) payload.writeUInt32BE((i * 2654435761) >>> 0, i);

  const rangesRequested = [];
  const srv = http.createServer((req, res) => {
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    const start = m ? Number(m[1]) : 0;
    const end = m && m[2] ? Math.min(size - 1, Number(m[2])) : size - 1;
    rangesRequested.push([start, end]);
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${size}`,
      'Content-Length': String(end - start + 1),
      'Accept-Ranges': 'bytes',
    });
    res.end(payload.subarray(start, end + 1));
  });
  const port = await listen(srv);
  try {
    const vf = new HttpRangeVfs({
      url: `http://127.0.0.1:${port}/video.mkv`,
      name: 'Big.Movie.2024.mkv',
      size,
      provider: 'torbox',
    });
    await vf.probe();
    // Wait for background warmTail() to finish
    await vf.warmTail();
    const afterWarmReqs = rangesRequested.length;
    assert.equal(afterWarmReqs, 2, 'probe (head 256KB) + warmTail (tail 256KB) should be exactly 2 upstream requests');

    // Repeat head & tail reads (simulating ffprobe + ExoPlayer + ffmpeg remux) -> ZERO upstream requests!
    const h1 = await readAll(vf.read(0, 65536));
    const h2 = await readAll(vf.read(4096, 131072));
    const t1 = await readAll(vf.read(size - 65536, size));
    const t2 = await readAll(vf.read(size - 200000, size - 100000));
    assert.equal(h1.equals(payload.subarray(0, 65536)), true);
    assert.equal(h2.equals(payload.subarray(4096, 131072)), true);
    assert.equal(t1.equals(payload.subarray(size - 65536, size)), true);
    assert.equal(t2.equals(payload.subarray(size - 200000, size - 100000)), true);
    assert.equal(rangesRequested.length, afterWarmReqs, 'repeat head and tail reads must hit RAM with 0 upstream requests');

    // Spanning read (100KB..350KB) serves 100KB..256KB from RAM and fetches ONLY 256KB..350KB upstream!
    const span = await readAll(vf.read(100000, 350000));
    assert.equal(span.equals(payload.subarray(100000, 350000)), true);
    assert.equal(rangesRequested.length, afterWarmReqs + 1);
    assert.deepEqual(rangesRequested[rangesRequested.length - 1], [256 * 1024, 349999]);

    vf.close();
    assert.equal(vf._headBuf, null, 'close() must release head RAM buffer');
    assert.equal(vf._tailBuf, null, 'close() must release tail RAM buffer');
  } finally {
    await closeServer(srv);
  }
});

test('Pipeline: Usenet unstreamable/encrypted archive verdict never skips or poisons a Debrid copy of the same release name', () => {
  const { lookupVerdict } = require('../server/pipeline');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-debrid-verdict-'));
  const st = new Store(dir);
  try {
    const verdicts = new VerdictCache(st);
    const pipe = new Pipeline({
      pool: () => { throw new Error('unused'); },
      verdicts,
      mounts: new Map(),
      indexers: () => [],
    });
    const relName = 'The.Gallerist.2026.1080p.WEB.H264-NAISU';
    const usenetCopy = { name: relName, nzbUrl: 'https://ix.example/nzb/1', sourceKind: 'usenet' };
    const debridCopy = { name: relName, nzbUrl: 'magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', sourceKind: 'debrid' };

    // Usenet upload was an unsupported-container (e.g. 7z/compressed RAR)
    pipe._recordVerdict(usenetCopy, 'unstreamable', { streamClass: 'unsupported', tags: ['unsupported-container'] });
    assert.ok(pipe._walkSkipReason({ ...usenetCopy, nzbUrl: 'https://ix.example/nzb/2' }),
      'duplicate Usenet copies of the unsupported archive are still skipped');
    assert.equal(lookupVerdict(verdicts, debridCopy), null,
      'Usenet archive-packaging unstreamable verdict must NOT poison a Debrid copy of the same release name');
    assert.equal(pipe._walkSkipReason(debridCopy), null,
      '_walkSkipReason must NOT skip a healthy Debrid copy when Usenet had an unstreamable container verdict');

    // Content-level CAM verdict still carries across to Debrid
    const camName = 'New.Movie.2026.1080p.WEB.H264-FAKE';
    pipe._recordVerdict({ name: camName, nzbUrl: 'https://ix.example/nzb/3', sourceKind: 'usenet' }, 'unstreamable', { streamClass: 'cam' });
    const camDebrid = { name: camName, nzbUrl: 'magnet:?xt=urn:btih:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', sourceKind: 'debrid' };
    assert.equal(lookupVerdict(verdicts, camDebrid).verdict, 'unstreamable', 'content-level CAM verdict still applies to Debrid');
    assert.ok(pipe._walkSkipReason(camDebrid), 'content-level CAM verdict still skips in walk');
  } finally {
    try { st.close(); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});
