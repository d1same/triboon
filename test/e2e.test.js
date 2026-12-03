'use strict';
// Golden test suite (node:test). Builds a fake release, posts it to a mock NNTP server,
// then verifies the full Triboon pipeline: parse → mount → stream → seek → triage → latency.

const { test } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const http = require('http');
const { encodePart, decode, crc32 } = require('../server/yenc');
const { parseNzb, pickPrimaryFile } = require('../server/nzb');
const { NntpPool, ProviderPool, NntpConnection, CONNECT_BURST, shrinkSizeFromLive, CAP_HIT_COOLDOWN_MS, providersReadyToDial, linesSummary } = require('../server/nntp');
const debug = require('../server/debug');
const { VirtualFile, SharedCacheBudget } = require('../server/vfs');
const { createMockNntp } = require('./mock-nntp');

// ---------- helpers ----------
test('nntp: a blank username is not dialed while another account can sign in', () => {
  const out = providersReadyToDial([
    { host: 'news.eweka.nl', user: '', pass: 'kept' },
    { host: 'news.easynews.com', user: 'someone', pass: 'kept' },
  ]);
  assert.deepStrictEqual(out.map((p) => p.host), ['news.easynews.com']);
  assert.strictEqual(providersReadyToDial([{ host: 'news.eweka.nl', user: '  ' }]).length, 1);
});

test('nntp: startup work outranks queued read-ahead when a provider is saturated', async () => {
  const pool = new ProviderPool({}, 1);
  pool.conns.push({ alive: true, lastUsed: Date.now(), close() {} });
  let releaseFirst;
  const first = pool.run(() => new Promise((resolve) => { releaseFirst = resolve; }), 'readAhead');
  const order = [];
  const low = pool.run(async () => { order.push('readAhead'); }, 'readAhead');
  const high = pool.run(async () => { order.push('startup'); }, 'startup');
  releaseFirst();
  await Promise.all([first, low, high]);
  assert.deepStrictEqual(order, ['startup', 'readAhead']);
});

test('nntp: aborted queued work is removed before it reaches a provider lane', async () => {
  const pool = new ProviderPool({}, 1);
  pool.conns.push({ alive: true, lastUsed: Date.now(), close() {} });
  let releaseFirst;
  const first = pool.run(() => new Promise((resolve) => { releaseFirst = resolve; }), 'playback');
  const ac = new AbortController();
  let ran = false;
  const cancelled = pool.run(async () => { ran = true; }, 'readAhead', { signal: ac.signal }).catch((e) => e);

  ac.abort();
  releaseFirst();
  await first;
  const err = await cancelled;
  assert.strictEqual(ran, false, 'aborted read-ahead work should never consume the lane');
  assert.strictEqual(err.code, 'ABORT_ERR');
});

test('nntp: a full Easynews-class pool spills the next article to Newshosting', () => {
  const pool = new NntpPool([{ connections: 50 }, { connections: 100 }]);
  const easy = pool.providers[0];
  const news = pool.providers[1];
  for (let i = 0; i < easy.size; i++) easy.busy.add({ i });
  assert.strictEqual(pool._ordered()[0], news,
    'when Easynews is at its plan cap, the next article must try Newshosting first');
});

test('nntp: idle providers prefer the larger unused plan instead of filling the 50-cap first', () => {
  const pool = new NntpPool([{ connections: 50 }, { connections: 100 }]);
  assert.strictEqual(pool._ordered()[0], pool.providers[1],
    'an idle 100-connection account should take work before we fill the 50-connection account');
});

test('nntp: a 4K startup that cannot fit Easynews leftover spills to Newshosting', () => {
  const pool = new NntpPool([{ connections: 50 }, { connections: 100 }]);
  const easy = pool.providers[0];
  const news = pool.providers[1];
  for (let i = 0; i < 40; i++) easy.busy.add({ i });
  assert.strictEqual(pool._ordered(18)[0], news,
    'Easynews at 40/50 cannot host a 4K that wants 18 slots, so the next Play starts on Newshosting');
  for (let i = 0; i < 90; i++) news.busy.add({ i });
  assert.strictEqual(pool._ordered(10)[0], easy,
    'a 1080 that fits in Easynews leftover 10 uses it when Newshosting is tighter');
});

test('nntp: an account that cannot connect sorts BEHIND a busy account that is downloading', () => {
  // Live 2026-09-27 23:30: Easynews had 0 lines up after a connect failure but a plan of 50, so
  // the headroom rule put it first; every piece waited there for the 8s half-open probe while
  // Newshosting (3/3 busy) was the only account actually serving. Skip waited 4s.
  const pool = new NntpPool([{ connections: 50, host: 'news.easynews.com' }, { connections: 3, host: 'news.newshosting.com' }]);
  const easy = pool.providers[0];
  const news = pool.providers[1];
  easy.lastConnectFailAt = Date.now();          // down(): no line, connect failed within 60s
  news.conns.push({ alive: true, lastUsed: Date.now(), close() {} });
  for (let i = 0; i < 3; i++) news.busy.add({ i });
  assert.strictEqual(easy.down(), true);
  assert.strictEqual(pool._ordered()[0], news, 'the account with a live line goes first even when full');
  assert.strictEqual(pool._ordered(4)[0], news, 'a startup that wants 4 slots still prefers the live account over a dark plan of 50');
  assert.deepStrictEqual(pool._ordered(), [news, easy], 'dark stays in the list as the last resort');
  // Once a line is up again the normal headroom order returns.
  easy.conns.push({ alive: true, lastUsed: Date.now(), close() {} });
  assert.strictEqual(pool._ordered()[0], easy, 'a recovered account with 49 free lines takes the next piece');
});

test('nntp: a line that never opened is written with the host and the reason, once', async () => {
  const pool = new ProviderPool({ host: 'news.easynews.com', port: 1, reconnectBackoffMs: 60000, reconnectProbeMs: 8000 }, 2);
  const seen = [];
  const orig = console.error;
  console.error = (...a) => { seen.push(a.join(' ')); };
  try {
    const failing = { connect: () => Promise.reject(new Error('connect ETIMEDOUT 1.2.3.4:563')), close() {} };
    const NntpConnectionRef = require('../server/nntp').NntpConnection;
    const realConnect = NntpConnectionRef.prototype.connect;
    NntpConnectionRef.prototype.connect = failing.connect;
    try {
      pool._ensure(1);
      await new Promise((r) => setTimeout(r, 30));
    } finally {
      NntpConnectionRef.prototype.connect = realConnect;
    }
  } finally {
    console.error = orig;
    pool.close();
  }
  const line = seen.find((s) => /could not open a line/.test(s));
  assert.ok(line, `expected a "could not open a line" failure line, got:\n${seen.join('\n')}`);
  assert.match(line, /news\.easynews\.com: could not open a line — connect ETIMEDOUT 1\.2\.3\.4:563 — treating the account as down for 60s, probing every 8s/);
});

test('nntp: generic run falls through to the next provider', async () => {
  const pool = new NntpPool([{}, {}], 1);
  pool.providers = [
    { busy: new Set(), queue: [], size: 1, down: () => true, run: async () => { throw new Error('primary down'); }, close() {} },
    { busy: new Set(), queue: [], size: 1, down: () => false, run: async () => 'ok', close() {} },
  ];
  assert.strictEqual(await pool.run(async () => 'unused', 'startup'), 'ok');
});

test('vfs: a slow piece on the player lane is written once with the piece number and the usenet picture', async () => {
  const { articles, nzb } = makeRelease('Slow.Piece.mkv', 160000, 40000);
  const origFail = debug.fail;
  const failed = [];
  debug.fail = (scope, msg) => { failed.push(`${scope}|${msg}`); };
  try {
    let slowOnce = true;
    const pool = {
      body: async (msgId, priority = 'playback') => {
        if (priority === 'playback' && slowOnce) { slowOnce = false; await new Promise((r) => setTimeout(r, 40)); }
        return articles.get(msgId);
      },
      stat: async () => true,
      stats: () => ({ providers: [{ host: 'news.eweka.nl', inUse: 0, open: 0, queued: 3, quiet: true }, { host: 'news.newshosting.com', inUse: 2, open: 4 }] }),
    };
    const vf = new VirtualFile(pool, nzb, { readAhead: 0 });
    await vf.mount();
    vf.slowPieceMs = 10;
    const story = [];
    vf.onTrouble = (text) => story.push(text);
    vf.cache.clear(); vf.cacheOrder = []; vf.inflight.clear();
    for await (const chunk of vf.read(40000, 80000, { priority: 'playback' })) assert.ok(chunk.length);
    const line = failed.find((l) => l.startsWith('buffer|') && /piece 2\/4 took/.test(l));
    assert.ok(line, `the slow piece is written to the failure log: ${failed.join(' || ')}`);
    assert.match(line, /on the playback lane/);
    assert.match(line, /lines: eweka 0\/0 busy \(3 waiting, quiet after 480\); newshosting 2\/4 busy/, 'the usenet picture rides along');
    assert.strictEqual(story.length, 1, 'the play story gets the same line once');
    assert.strictEqual(vf.playbackStats.slowPieces, 1);
    // The next slow piece inside 15s is counted, not written again.
    slowOnce = true;
    vf.cache.clear(); vf.cacheOrder = []; vf.inflight.clear();
    for await (const chunk of vf.read(40000, 80000, { priority: 'playback' })) assert.ok(chunk.length);
    assert.strictEqual(failed.filter((l) => /took/.test(l)).length, 1, 'one line per 15s per file');
    assert.strictEqual(vf.playbackStats.slowPieces, 2);
  } finally {
    debug.fail = origFail;
  }
});

test('vfs: a piece that fails on every account is written with the piece number and the reason', async () => {
  const { articles, nzb } = makeRelease('Dead.Piece.mkv', 160000, 40000);
  const origFail = debug.fail;
  const failed = [];
  debug.fail = (scope, msg) => { failed.push(`${scope}|${msg}`); };
  try {
    const pool = {
      body: async (msgId) => {
        if (msgId === 'seg2@triboon.test') { const e = new Error('no usenet provider could serve the article'); e.code = '430'; throw e; }
        return articles.get(msgId);
      },
      stat: async () => true,
    };
    const vf = new VirtualFile(pool, nzb, { readAhead: 0 });
    await vf.mount();
    const story = [];
    vf.onTrouble = (text) => story.push(text);
    vf.cache.clear(); vf.cacheOrder = []; vf.inflight.clear();
    await assert.rejects((async () => { for await (const chunk of vf.read(40000, 80000, { priority: 'playback' })) assert.ok(chunk.length); })());
    const line = failed.find((l) => /piece 2\/4 failed on the playback lane/.test(l));
    assert.ok(line, `the dead piece is written: ${failed.join(' || ')}`);
    assert.match(line, /no usenet provider could serve the article/);
    assert.strictEqual(story.length, 1);
    assert.strictEqual(vf.playbackStats.failedPieces, 1);
  } finally {
    debug.fail = origFail;
  }
});

test('vfs: caller priority reaches article reads and aborted reads do not fetch', async () => {
  const { articles, nzb } = makeRelease('Priority.Test.mkv', 160000, 40000);
  const calls = [];
  const pool = {
    body: async (msgId, priority = 'playback') => {
      calls.push({ msgId, priority });
      return articles.get(msgId);
    },
    stat: async () => true,
  };
  const vf = new VirtualFile(pool, nzb, { readAhead: 2 });
  await vf.mount();
  assert.strictEqual(calls[0].priority, 'startup', 'mount should fetch the first segment on the startup lane');
  calls.length = 0;
  vf.cache.clear();
  vf.cacheOrder = [];
  vf.inflight.clear();

  const startup = [];
  for await (const chunk of vf.read(0, 20000, { priority: 'startup' })) startup.push(chunk);
  assert.ok(Buffer.concat(startup).length > 0);
  assert.strictEqual(calls.find((c) => c.msgId === 'seg1@triboon.test').priority, 'startup');
  assert.ok(calls.some((c) => c.priority === 'readAhead'), 'reader should still prefetch later segments at readAhead priority');

  calls.length = 0;
  vf.cache.clear();
  vf.cacheOrder = [];
  vf.inflight.clear();
  const bg = [];
  for await (const chunk of vf.read(0, 20000, { priority: 'background' })) bg.push(chunk);
  assert.ok(Buffer.concat(bg).length > 0);
  assert.deepStrictEqual(
    calls.map((c) => c.priority),
    ['background'],
    'background subtitle reads should not trigger read-ahead or outrank playback work',
  );

  const vfSeek = new VirtualFile(pool, nzb, { readAhead: 0 });
  await vfSeek.mount();
  calls.length = 0;
  vfSeek.cache.clear();
  vfSeek.cacheOrder = [];
  vfSeek.inflight.clear();
  const seek = [];
  for await (const chunk of vfSeek.read(0, 60000, { priority: 'seek' })) seek.push(chunk);
  assert.ok(Buffer.concat(seek).length > 40000);
  assert.deepStrictEqual(
    calls.filter((c) => c.msgId === 'seg1@triboon.test' || c.msgId === 'seg2@triboon.test').map((c) => c.priority),
    ['seek', 'playback'],
    'urgent startup/seek priority should boost the first needed segment, then return to normal playback',
  );

  calls.length = 0;
  vfSeek.cache.clear();
  vfSeek.cacheOrder = [];
  vfSeek.inflight.clear();
  await vfSeek.readAt(40000, 1000);
  assert.strictEqual(
    calls.find((c) => c.msgId === 'seg2@triboon.test').priority,
    'startup',
    'header/random access reads used during mount should stay ahead of read-ahead work',
  );

  calls.length = 0;
  vf.cache.clear();
  vf.cacheOrder = [];
  vf.inflight.clear();
  const aborted = { aborted: true };
  const got = [];
  for await (const chunk of vf.read(0, 20000, { priority: 'seek', signal: aborted })) got.push(chunk);
  assert.strictEqual(got.length, 0);
  assert.deepStrictEqual(calls, [], 'aborted reads should stop before queueing article work');

  const vfInflight = new VirtualFile(pool, nzb, { readAhead: 0 });
  await vfInflight.mount();
  calls.length = 0;
  vfInflight.cache.clear();
  vfInflight.cacheOrder = [];
  vfInflight.inflight.clear();
  const ac = new AbortController();
  let bodyStarted;
  let bodyAborted = false;
  const started = new Promise((resolve) => { bodyStarted = resolve; });
  vfInflight.pool = {
    body: (msgId, priority, opts = {}) => {
      calls.push({ msgId, priority });
      bodyStarted();
      return new Promise((resolve, reject) => {
        opts.signal.addEventListener('abort', () => {
          bodyAborted = true;
          const e = new Error('aborted');
          e.code = 'ABORT_ERR';
          reject(e);
        }, { once: true });
      });
    },
    stat: async () => true,
  };
  const iter = vfInflight.read(0, 20000, { priority: 'seek', signal: ac.signal });
  const pending = iter.next();
  await started;
  ac.abort();
  assert.deepStrictEqual(await pending, { value: undefined, done: true });
  assert.strictEqual(bodyAborted, true, 'aborting the last reader should abort the in-flight article BODY');
});

test('vfs: a player piece drops spare read-ahead so the only line is not stuck on later articles', async () => {
  const { articles, nzb } = makeRelease('Yield.ReadAhead.mkv', 160000, 40000);
  const aborted = [];
  const pool = {
    body: async (msgId, priority = 'playback', opts = {}) => {
      if (priority === 'readAhead') {
        return new Promise((_resolve, reject) => {
          const sig = opts && opts.signal;
          if (!sig) return reject(new Error('read-ahead missing signal'));
          sig.addEventListener('abort', () => {
            aborted.push(msgId);
            const e = new Error('aborted');
            e.code = 'ABORT_ERR';
            reject(e);
          }, { once: true });
        });
      }
      return articles.get(msgId);
    },
    stat: async () => true,
  };
  const vf = new VirtualFile(pool, nzb, { readAhead: 0 });
  await vf.mount();
  vf.cache.clear(); vf.cacheOrder = []; vf.inflight.clear();
  vf._fetchSegment(2, 'readAhead').catch(() => {});
  vf._fetchSegment(3, 'readAhead').catch(() => {});
  await new Promise((r) => setImmediate(r));
  const data = await vf._fetchSegment(1, 'playback');
  assert.ok(data.length > 0);
  assert.ok(aborted.includes('seg3@triboon.test') && aborted.includes('seg4@triboon.test'),
    `later articles must stand down: ${aborted.join(',')}`);
  assert.ok(!aborted.includes('seg2@triboon.test'), 'the piece the player asked for is not cancelled');
});

test('vfs: a thin buffer asks the next provider in 400ms, not 3s', async () => {
  const { articles, nzb } = makeRelease('Thin.Hedge.mkv', 160000, 40000);
  let seen = null;
  const pool = {
    body: async (msgId, _priority, opts = {}) => { seen = opts; return articles.get(msgId); },
    stat: async () => true,
  };
  const vf = new VirtualFile(pool, nzb, { readAhead: 0 });
  await vf.mount();
  vf.cache.clear(); vf.cacheOrder = []; vf.cacheBytes = 0; vf.inflight.clear();
  vf.lastPlaybackOffset = 0;
  await vf._fetchSegment(1, 'playback');
  assert.strictEqual(seen && seen.hedgeMs, 400, '1 MB ahead is already a stall — do not wait 3s to try the other account');
});

test('vfs: trim keeps the pieces sitting on the playhead, not the tail warmup', async () => {
  const { nzb } = makeRelease('Keep.Ahead.mkv', 200000, 40000);
  const pool = { body: async () => Buffer.alloc(100), stat: async () => true };
  const vf = new VirtualFile(pool, nzb, { readAhead: 2, cacheSegments: 2, cacheBytes: 90 });
  vf.partSize = 40;
  vf.size = 200;
  vf.lastPlaybackOffset = 80; // piece 3 (0-based index 2)
  for (let i = 0; i < 5; i++) {
    vf.cache.set(i, Buffer.alloc(40));
    vf.cacheBytes += 40;
    vf.cacheOrder.push(i);
  }
  vf.trimCache();
  assert.ok(vf.cache.has(2) && vf.cache.has(3), 'playhead and the next piece stay');
  assert.ok(!vf.cache.has(0), 'old pieces behind the playhead go first');
});

test('vfs: playback upgrades a segment already queued by read-ahead', async () => {
  const { articles, nzb } = makeRelease('Priority.Upgrade.Test.mkv', 160000, 40000);
  const calls = [];
  let releaseReadAhead;
  const readAheadStarted = new Promise((resolve) => { releaseReadAhead = resolve; });
  let finishReadAhead;
  const holdReadAhead = new Promise((resolve) => { finishReadAhead = resolve; });
  const pool = {
    body: async (msgId, priority = 'playback') => {
      calls.push({ msgId, priority });
      if (priority === 'readAhead') {
        releaseReadAhead();
        await holdReadAhead;
      }
      return articles.get(msgId);
    },
    stat: async () => true,
  };
  const vf = new VirtualFile(pool, nzb, { readAhead: 0 });
  await vf.mount();
  calls.length = 0;
  vf.cache.clear();
  vf.cacheOrder = [];
  vf.inflight.clear();

  const low = vf._fetchSegment(1, 'readAhead');
  await readAheadStarted;
  const upgraded = await vf._fetchSegment(1, 'playback');
  finishReadAhead();
  await low;

  assert.ok(upgraded.length > 0, 'urgent playback fetch should return the article bytes');
  assert.deepStrictEqual(
    calls.filter((c) => c.msgId === 'seg2@triboon.test').map((c) => c.priority),
    ['readAhead', 'playback'],
    'playback must not wait behind an already-queued low-priority read-ahead fetch',
  );
});

test('vfs: background warmup does not cancel active player read-ahead', async () => {
  const { data, articles, nzb } = makeRelease('Pause.Warm.Test.mkv', 150000, 30000);
  const calls = [];
  const pool = {
    body: async (msgId, priority = 'playback') => {
      calls.push({ msgId, priority });
      return articles.get(msgId);
    },
    stat: async () => true,
  };
  const vf = new VirtualFile(pool, nzb, { readAhead: 1, cacheSegments: 20, cacheBytes: 1024 * 1024 });
  await vf.mount();
  calls.length = 0;
  vf.cache.clear();
  vf.cacheOrder = [];
  vf.cacheBytes = 0;
  vf.inflight.clear();

  const active = vf.read(0, data.length, { priority: 'startup' })[Symbol.asyncIterator]();
  const first = await active.next();
  assert.strictEqual(first.done, false, 'active player should receive the first segment');

  const warmup = (async () => {
    for await (const _chunk of vf.read(0, 30000, { priority: 'readAhead' })) {
      // Drain like playback warmup does.
    }
  })();

  const activeChunks = [first.value];
  for (;;) {
    const next = await active.next();
    if (next.done) break;
    activeChunks.push(next.value);
  }
  await warmup;

  assert.ok(Buffer.concat(activeChunks).equals(data), 'active playback remains byte-exact while warmup overlaps');
  assert.ok(
    calls.some((c) => c.msgId === 'seg3@triboon.test' && c.priority === 'readAhead'),
    'active playback should keep kicking later read-ahead after background warmup starts',
  );
});

test('vfs: decoded segment cache is capped by bytes, not only segment count', async () => {
  const { articles, nzb } = makeRelease('Cache.Bytes.Test.mkv', 180000, 45000);
  const pool = {
    body: async (msgId) => articles.get(msgId),
    stat: async () => true,
  };
  const vf = new VirtualFile(pool, nzb, { readAhead: 0, cacheSegments: 24, cacheBytes: 90000 });
  await vf.mount();
  const chunks = [];
  for await (const chunk of vf.read(0, 180000)) chunks.push(chunk);
  assert.strictEqual(Buffer.concat(chunks).length, 180000);
  assert.ok(vf.cacheBytes <= vf.cacheMaxBytes, `cache kept ${vf.cacheBytes} bytes over ${vf.cacheMaxBytes}`);
  assert.ok(vf.cache.size <= 2, 'byte cap should evict older decoded segments even when segment cap is high');
});

test('vfs: ahead cache ignores tail warmup so a 0:00 play does not look fat', async () => {
  const { articles, nzb } = makeRelease('Ahead.Cache.Test.mkv', 180000, 45000);
  const pool = {
    body: async (msgId) => articles.get(msgId),
    stat: async () => true,
  };
  const vf = new VirtualFile(pool, nzb, { readAhead: 0, cacheSegments: 24, cacheBytes: 1024 * 1024 });
  await vf.mount();
  for await (const _ of vf.read(0, 45000)) { /* head */ }
  const tailStart = 180000 - 45000;
  for await (const _ of vf.read(tailStart, 180000, { priority: 'readAhead' })) { /* tail warmup */ }
  vf.lastPlaybackOffset = 0;
  const ahead = vf.aheadCacheBytes(0);
  assert.ok(ahead < vf.cacheBytes, 'tail-index warmup must not count as seconds ahead of 0:00');
  assert.ok(ahead <= 45000, 'ahead coverage is the contiguous head run only');
});

test('vfs: multi-volume decoded caches share one aggregate byte budget', async () => {
  const { data, articles, nzb } = makeRelease('Shared.Archive.Cache.Test.mkv', 180000, 45000);
  const pool = {
    body: async (msgId) => articles.get(msgId),
    stat: async () => true,
  };
  const shared = new SharedCacheBudget(90000);
  const firstVolume = new VirtualFile(pool, nzb, { readAhead: 0, cacheSegments: 24, cacheBytes: 90000 });
  const secondVolume = new VirtualFile(pool, nzb, { readAhead: 0, cacheSegments: 24, cacheBytes: 90000 });
  firstVolume.setSharedCacheBudget(shared);
  secondVolume.setSharedCacheBudget(shared);
  await Promise.all([firstVolume.mount(), secondVolume.mount()]);

  const first = [];
  for await (const chunk of firstVolume.read(0, data.length)) first.push(chunk);
  const second = [];
  for await (const chunk of secondVolume.read(0, data.length)) second.push(chunk);

  assert.ok(Buffer.concat(first).equals(data) && Buffer.concat(second).equals(data),
    'cross-volume eviction never changes bytes returned to the current reader');
  const aggregate = firstVolume.cacheBytes + secondVolume.cacheBytes;
  assert.ok(aggregate <= shared.maxBytes, `aggregate cache kept ${aggregate} bytes over ${shared.maxBytes}`);
  assert.strictEqual(shared.bytes, aggregate, 'the coordinator mirrors the sum retained by every participating volume');
  assert.ok(firstVolume.cacheBytes < firstVolume.cacheMaxBytes,
    'later volume reads evict older decoded articles from earlier volumes instead of multiplying the cap');
});

test('vfs: playback waits temporarily widen read-ahead within the stream cap', async () => {
  const { data, articles, nzb } = makeRelease('Drain.Test.mkv', 120000, 20000);
  const pool = {
    body: async (msgId) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return articles.get(msgId);
    },
    stat: async () => true,
  };
  const vf = new VirtualFile(pool, nzb, { readAhead: 1, cacheSegments: 12, cacheBytes: 1024 * 1024 });
  vf.readWaitBoostMs = 5;
  vf.applyPlaybackWindow({ readAhead: 1, maxReadAhead: 3, cacheMax: 12, cacheMaxBytes: 1024 * 1024 });
  await vf.mount();

  const chunks = [];
  for await (const chunk of vf.read(0, data.length, { priority: 'startup' })) chunks.push(chunk);
  assert.ok(Buffer.concat(chunks).equals(data), 'adaptive read-ahead still streams byte-exact data');

  const stats = vf.playbackSnapshot();
  assert.ok(stats.adaptiveBoosts >= 1, 'playback wait should trigger a temporary boost');
  assert.ok(stats.readAhead > stats.baseReadAhead, 'boost should widen beyond the fair-share base');
  assert.ok(stats.readAhead <= stats.maxReadAhead, 'boost should stay capped by the playback window');
  assert.ok(stats.maxSegmentWaitMs >= 5, 'wait telemetry should record the slow segment');
});

function makeRelease(name, size, partSize, idTag = 'triboon.test') {
  // Deterministic pseudo-random payload (seeded) so failures are reproducible.
  const data = Buffer.allocUnsafe(size);
  let seed = 0x5eed;
  for (let i = 0; i < size; i++) { seed = (seed * 1103515245 + 12345) & 0x7fffffff; data[i] = seed & 0xff; }
  // Sprinkle bytes that force yEnc escapes at boundaries.
  for (let i = 0; i < size; i += 997) data[i] = [0xd6, 0xe8, 0xd3, 0xf3][i % 4]; // -> 0x00,0x0a,0x0d,0x3d after +42

  const totalParts = Math.ceil(size / partSize);
  const articles = new Map();
  const segs = [];
  for (let p = 0; p < totalParts; p++) {
    const begin = p * partSize;
    const end = Math.min(size, begin + partSize);
    const body = encodePart(data, { name, partNum: p + 1, totalParts, begin, end, totalSize: size });
    const msgId = `seg${p + 1}@${idTag}`;
    articles.set(msgId, body);
    segs.push(`    <segment bytes="${body.length}" number="${p + 1}">${msgId}</segment>`);
  }
  const nzb = `<?xml version="1.0" encoding="utf-8"?>
<nzb xmlns="http://www.newzbin.com/DTD/2003/nzb">
  <file poster="tester" date="1700000000" subject="Sintel.2010.Test &quot;${name}&quot; yEnc (1/${totalParts})">
    <groups><group>alt.binaries.triboon</group></groups>
    <segments>
${segs.join('\n')}
    </segments>
  </file>
  <file poster="tester" date="1700000000" subject="repair &quot;${name}.par2&quot; yEnc (1/1)">
    <groups><group>alt.binaries.triboon</group></groups>
    <segments><segment bytes="100" number="1">par@${idTag}</segment></segments>
  </file>
</nzb>`;
  return { data, articles, nzb, totalParts };
}

function fetchRange(port, path, range) {
  return new Promise((resolve, reject) => {
    const headers = range ? { Range: range } : {};
    http.get({ host: '127.0.0.1', port, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on('error', reject);
  });
}

// ---------- unit: yEnc ----------
test('yEnc roundtrip is byte-exact, including escape-heavy data', () => {
  const data = Buffer.allocUnsafe(50000);
  for (let i = 0; i < data.length; i++) data[i] = i & 0xff; // covers every byte value
  const enc = encodePart(data, { name: 'x.bin', partNum: 1, totalParts: 1, begin: 0, end: data.length, totalSize: data.length });
  const dec = decode(enc);
  assert.ok(dec.crcOk, 'CRC must validate');
  assert.strictEqual(dec.size, data.length);
  assert.deepStrictEqual(dec.part, { begin: 0, end: data.length });
  assert.ok(dec.data.equals(data), 'decoded bytes must equal source');
});

test('yEnc CRC catches corruption', () => {
  const data = crypto.randomBytes(4096);
  const enc = encodePart(data, { name: 'x', partNum: 1, totalParts: 1, begin: 0, end: 4096, totalSize: 4096 });
  // Flip a byte inside the body (skip the header lines)
  const idx = enc.indexOf('\r\n', enc.indexOf('=ypart')) + 10;
  enc[idx] = enc[idx] === 0x41 ? 0x42 : 0x41;
  const dec = decode(enc);
  assert.strictEqual(dec.crcOk, false);
});

test('yEnc decoder ignores a dangling escape byte instead of reading past the line', () => {
  const body = Buffer.from('=ybegin line=128 size=1 name=x\r\n=\r\n=yend size=0 pcrc32=00000000\r\n', 'latin1');
  const dec = decode(body);
  assert.strictEqual(dec.data.length, 0);
});

test('yEnc decoder can skip a prefix and still verify the full-part CRC', () => {
  const data = Buffer.allocUnsafe(20000);
  for (let i = 0; i < data.length; i++) data[i] = (i * 17) & 0xff;
  const enc = encodePart(data, { name: 'x.bin', partNum: 1, totalParts: 1, begin: 0, end: data.length, totalSize: data.length });
  const dec = decode(enc, { skipDecoded: 7500 });
  assert.ok(dec.crcOk, 'CRC still covers the skipped prefix');
  assert.ok(dec.data.equals(data.subarray(7500)), 'kept bytes are the unused-prefix suffix');
});

test('yEnc skip past the decoded part returns empty instead of throwing', () => {
  const data = Buffer.allocUnsafe(4000);
  for (let i = 0; i < data.length; i++) data[i] = (i * 13) & 0xff;
  const enc = encodePart(data, { name: 'x.bin', partNum: 1, totalParts: 1, begin: 0, end: data.length, totalSize: data.length });
  const dec = decode(enc, { skipDecoded: data.length + 500 });
  assert.ok(dec.crcOk, 'CRC still covers the whole part');
  assert.strictEqual(dec.data.length, 0);
});

// ---------- unit: NZB ----------
test('NZB parser extracts files/segments and primary-file picker skips par2', () => {
  const { nzb } = makeRelease('Movie.mkv', 100000, 10000);
  const parsed = parseNzb(nzb);
  assert.strictEqual(parsed.files.length, 2);
  const primary = pickPrimaryFile(parsed);
  assert.match(primary.subject, /Movie\.mkv/);
  assert.strictEqual(primary.segments.length, 10);
  assert.strictEqual(primary.segments[0].number, 1);
});

// ---------- e2e: the pipeline ----------
test('e2e: mount, full stream, and 30 fuzzed range reads are byte-exact', async () => {
  const SIZE = 2 * 1024 * 1024 + 137; // odd size to exercise last-partial-segment
  const PART = 96 * 1024;
  const { data, articles, nzb } = makeRelease('Sintel.Test.mkv', SIZE, PART);

  const mock = createMockNntp({ articles, requireAuth: true });
  const port = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port, tls: false, user: 'u', pass: 'p' }, 6);

  const vf = new VirtualFile(pool, nzb, { readAhead: 3 });
  await vf.mount();
  assert.strictEqual(vf.size, SIZE, 'size learned from =ybegin');
  assert.strictEqual(vf.partSize, PART, 'part size learned from segment 1');

  // Full sequential read
  const chunks = [];
  for await (const c of vf.read(0, vf.size)) chunks.push(c);
  const full = Buffer.concat(chunks);
  assert.strictEqual(full.length, SIZE);
  assert.strictEqual(crypto.createHash('sha256').update(full).digest('hex'),
                     crypto.createHash('sha256').update(data).digest('hex'), 'full stream sha256');

  // Seek fuzzing: 30 random [start, end) windows, including cross-segment and tail reads
  let seed = 42;
  const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  for (let i = 0; i < 30; i++) {
    const start = Math.floor(rnd() * (SIZE - 1));
    const len = 1 + Math.floor(rnd() * Math.min(SIZE - start, 300000));
    const got = [];
    for await (const c of vf.read(start, start + len)) got.push(c);
    const win = Buffer.concat(got);
    assert.ok(win.equals(data.subarray(start, start + len)), `fuzz ${i}: [${start}, +${len})`);
  }

  pool.close();
  await mock.close();
});

test('e2e: remux mid-file Range past a short yEnc part keeps streaming', async () => {
  // The Paper froze at ~19s: remux asked for bytes=8388608, skip-decode of that
  // article returned 0 bytes, VFS threw "read out of range", player stuck on Preparing.
  const SIZE = 12 * 96 * 1024;
  const PART = 96 * 1024;
  const { data, articles, nzb } = makeRelease('Paper.Hole.mkv', SIZE, PART, 'paper.hole');
  const hole = 10;
  const shortEnd = hole * PART + 1000;
  // A genuine short part: the article declares 1000 bytes and delivers exactly 1000. (This used to
  // pass an already-sliced buffer into encodePart, which produced an EMPTY article that merely
  // claimed 1000 bytes — a cut-off copy, which is now rejected as corrupt.)
  articles.set(`seg${hole + 1}@paper.hole`, encodePart(data, {
    name: 'Paper.Hole.mkv', partNum: hole + 1, totalParts: 12,
    begin: hole * PART, end: shortEnd, totalSize: SIZE,
  }));

  const mock = createMockNntp({ articles, requireAuth: true });
  const port = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port, tls: false, user: 'u', pass: 'p' }, 4);
  const vf = new VirtualFile(pool, nzb, { readAhead: 1 });
  await vf.mount();

  const start = hole * PART + 5000;
  const chunks = [];
  await assert.doesNotReject(async () => {
    for await (const c of vf.read(start, start + PART)) chunks.push(c);
  }, 'mid-file Range must not throw read out of range');
  const got = Buffer.concat(chunks);
  assert.strictEqual(got.length, PART, 'remux still gets a full window after the short part');
  const holeBytes = (hole + 1) * PART - start;
  assert.ok(got.subarray(0, holeBytes).every((b) => b === 0), 'hole stays aligned with zeros');
  assert.ok(got.subarray(holeBytes).equals(data.subarray((hole + 1) * PART, (hole + 1) * PART + (PART - holeBytes))),
    'bytes after the hole are the next real part');

  pool.close();
  await mock.close();
});

// B06B-02 (E2G-1, E2G-8 part 1; owner answer D-02 = refuse and switch, plus the early grid check).
// Every read path assumes piece i starts at i * partSize. Uneven yEnc parts used to be served
// shifted or zero-padded with no log line. Now each case either reads identical bytes or refuses.
function unevenRelease(name, sizes, { firstEndPlusOne = false } = {}) {
  const total = sizes.reduce((s, n) => s + n, 0);
  const data = Buffer.allocUnsafe(total);
  let seed = 0x0dd5;
  for (let i = 0; i < total; i++) { seed = (seed * 1103515245 + 12345) & 0x7fffffff; data[i] = seed & 0xff; }
  const articles = new Map();
  const segs = [];
  let begin = 0;
  sizes.forEach((len, p) => {
    let body = encodePart(data, { name, partNum: p + 1, totalParts: sizes.length, begin, end: begin + len, totalSize: total });
    if (p === 0 && firstEndPlusOne) {
      body = Buffer.from(body.toString('latin1').replace(/=ypart begin=1 end=\d+/, `=ypart begin=1 end=${len + 1}`), 'latin1');
    }
    const msgId = `u${p + 1}@uneven.test`;
    articles.set(msgId, body);
    segs.push(`<segment bytes="${body.length}" number="${p + 1}">${msgId}</segment>`);
    begin += len;
  });
  const nzb = `<?xml version="1.0"?><nzb><file poster="t" date="1" subject="&quot;${name}&quot; yEnc (1/${sizes.length})"><groups><group>a.b.t</group></groups><segments>${segs.join('')}</segments></file></nzb>`;
  return { data, articles, nzb };
}
function unevenPool(articles) {
  return {
    body(msgId) {
      const raw = articles.get(String(msgId).replace(/[<>]/g, ''));
      return raw ? Promise.resolve(raw) : Promise.reject(Object.assign(new Error('430'), { code: '430' }));
    },
  };
}
// Resolves to { bytes } or { err }; never lets a different byte string pass as a success.
async function readOutcome(fn) {
  try { return { bytes: await fn() }; } catch (err) { return { err }; }
}

test('vfs: uneven yEnc parts are refused (MISPLACED or blocked at mount), never served as shifted bytes', async () => {
  const cases = [
    [1000, 1000, 900, 1000, 1000, 1000],
    [1000, 1000, 1100, 1000, 1000, 1000],
    [1000, 998, 1003, 1001, 997, 1000, 1002, 999],
    [900, 1000, 1000, 1000, 1000, 1000],
  ];
  for (const sizes of cases) {
    const label = sizes.join(',');
    const rel = unevenRelease('Uneven.mkv', sizes);
    const outcomes = [];
    for (const how of ['read', 'seek', 'readAt']) {
      const vf = new VirtualFile(unevenPool(rel.articles), rel.nzb, { readAhead: 0 });
      await vf.mount();
      const out = await readOutcome(async () => {
        if (how === 'readAt') return vf.readAt(4000, 200);
        const [s, e, priority] = how === 'read' ? [0, vf.size, 'playback'] : [4000, 4500, 'seek'];
        const parts = [];
        for await (const c of vf.read(s, e, { priority })) parts.push(c);
        return Buffer.concat(parts);
      });
      const want = how === 'read' ? rel.data : how === 'seek' ? rel.data.subarray(4000, 4500) : rel.data.subarray(4000, 4200);
      if (out.bytes) assert.ok(out.bytes.equals(want), `${label} ${how}: resolved, so the bytes must be the source bytes`);
      else assert.strictEqual(out.err && out.err.code, 'MISPLACED', `${label} ${how}: refused with the typed error (${out.err && out.err.message})`);
      outcomes.push({ how, refused: !out.bytes, blockedAtMount: vf.deadPieceCount() > 0 });
    }
    assert.ok(outcomes.some((o) => o.refused || o.blockedAtMount), `${label}: the release is refused somewhere`);
  }
});

test('vfs: even parts, a short last part and an off-by-one =ypart end on piece 0 read identical bytes', async () => {
  const cases = [
    { sizes: [1000, 1000, 1000, 1000, 1000, 1000] },
    { sizes: [1000, 1000, 1000, 1000, 1000, 400] },
    { sizes: [1000, 1000, 1000, 1000, 1000, 1000], firstEndPlusOne: true },
  ];
  for (const { sizes, firstEndPlusOne } of cases) {
    const label = `${sizes.join(',')}${firstEndPlusOne ? ' (end+1)' : ''}`;
    const rel = unevenRelease('Even.mkv', sizes, { firstEndPlusOne });
    const vf = new VirtualFile(unevenPool(rel.articles), rel.nzb, { readAhead: 0 });
    await vf.mount();
    assert.strictEqual(vf.deadPieceCount(), 0, `${label}: a healthy post is not blocked at mount`);
    const parts = [];
    for await (const c of vf.read(0, vf.size, { priority: 'playback' })) parts.push(c);
    assert.ok(Buffer.concat(parts).equals(rel.data), `${label}: full read is byte-identical`);
    const seek = [];
    for await (const c of vf.read(4000, 4500, { priority: 'seek' })) seek.push(c);
    assert.ok(Buffer.concat(seek).equals(rel.data.subarray(4000, 4500)), `${label}: seek read is byte-identical`);
    assert.ok((await vf.readAt(4000, 200)).equals(rel.data.subarray(4000, 4200)), `${label}: readAt is byte-identical`);
  }
});

// Review R7 (note N6): some writers count =ypart offsets from 0 instead of 1. The Wave 1 base read
// such a post with identical bytes; the strict begin check refused it at piece 2 ("starts at 999,
// expected 1000"). `inclusiveEnd`: begin=0 end=999 (0-based inclusive); otherwise begin=0 end=1000.
function zeroBasedRelease(name, sizes, { inclusiveEnd = true } = {}) {
  const rel = unevenRelease(name, sizes);
  const articles = new Map();
  for (const [id, body] of rel.articles) {
    const text = body.toString('latin1').replace(/=ypart begin=(\d+) end=(\d+)/,
      (_, b, e) => `=ypart begin=${+b - 1} end=${inclusiveEnd ? +e - 1 : +e}`);
    articles.set(id, Buffer.from(text, 'latin1'));
  }
  return { ...rel, articles };
}

test('vfs: a post whose =ypart offsets all count from 0 reads identical bytes and is not refused', async () => {
  for (const sizes of [[1000, 1000, 1000, 1000, 1000, 600], [1000, 1000, 1000, 1000, 1000, 1000]]) {
    for (const inclusiveEnd of [true, false]) {
      const label = `${sizes.join(',')} ${inclusiveEnd ? 'end inclusive' : 'end exclusive'}`;
      const rel = zeroBasedRelease('Zero.mkv', sizes, { inclusiveEnd });
      for (const how of ['read', 'seek', 'readAt']) {
        const vf = new VirtualFile(unevenPool(rel.articles), rel.nzb, { readAhead: 0 });
        await vf.mount();
        assert.strictEqual(vf.deadPieceCount(), 0, `${label} ${how}: not blocked at mount`);
        let got;
        if (how === 'readAt') got = await vf.readAt(4000, 200);
        else {
          const [s, e, priority] = how === 'read' ? [0, vf.size, 'playback'] : [4000, 4500, 'seek'];
          const parts = [];
          for await (const c of vf.read(s, e, { priority })) parts.push(c);
          got = Buffer.concat(parts);
        }
        const want = how === 'read' ? rel.data : how === 'seek' ? rel.data.subarray(4000, 4500) : rel.data.subarray(4000, 4200);
        assert.ok(got.equals(want), `${label} ${how}: byte-identical`);
        assert.strictEqual(vf.deadPieceCount(), 0, `${label} ${how}: nothing marked dead after the read`);
      }
    }
  }
});

// Review R7: begin=0 on piece 1 alone (the rest count from 1) is a lone off-by-one header. Both
// earlier versions played it, so the first later piece decides the grid instead of piece 1.
test('vfs: a post where only piece 1 says begin=0 (the rest count from 1) reads identical bytes', async () => {
  for (const inclusiveEnd of [true, false]) {
    const rel = unevenRelease('FirstZero.mkv', [1000, 1000, 1000, 1000, 1000, 600]);
    const id = 'u1@uneven.test';
    rel.articles.set(id, Buffer.from(rel.articles.get(id).toString('latin1').replace(/=ypart begin=1 end=(\d+)/,
      (_, e) => `=ypart begin=0 end=${inclusiveEnd ? +e - 1 : +e}`), 'latin1'));
    for (const how of ['read', 'seek', 'readAt']) {
      const label = `${inclusiveEnd ? 'end inclusive' : 'end exclusive'} ${how}`;
      const vf = new VirtualFile(unevenPool(rel.articles), rel.nzb, { readAhead: 0 });
      await vf.mount();
      let got;
      if (how === 'readAt') got = await vf.readAt(4000, 200);
      else {
        const [s, e, priority] = how === 'read' ? [0, vf.size, 'playback'] : [4000, 4500, 'seek'];
        const parts = [];
        for await (const c of vf.read(s, e, { priority })) parts.push(c);
        got = Buffer.concat(parts);
      }
      const want = how === 'read' ? rel.data : how === 'seek' ? rel.data.subarray(4000, 4500) : rel.data.subarray(4000, 4200);
      assert.ok(got.equals(want), `${label}: byte-identical`);
      assert.strictEqual(vf.deadPieceCount(), 0, `${label}: not blocked`);
    }
  }
});

test('vfs: a 0-based post with a really misplaced piece is still refused', async () => {
  for (const sizes of [[1000, 1000, 900, 1000, 1000, 1000], [1000, 1000, 1100, 1000, 1000, 1000]]) {
    const label = sizes.join(',');
    const rel = zeroBasedRelease('ZeroUneven.mkv', sizes);
    const outcomes = [];
    for (const how of ['read', 'seek', 'readAt']) {
      const vf = new VirtualFile(unevenPool(rel.articles), rel.nzb, { readAhead: 0 });
      await vf.mount();
      const out = await readOutcome(async () => {
        if (how === 'readAt') return vf.readAt(4000, 200);
        const [s, e, priority] = how === 'read' ? [0, vf.size, 'playback'] : [4000, 4500, 'seek'];
        const parts = [];
        for await (const c of vf.read(s, e, { priority })) parts.push(c);
        return Buffer.concat(parts);
      });
      const want = how === 'read' ? rel.data : how === 'seek' ? rel.data.subarray(4000, 4500) : rel.data.subarray(4000, 4200);
      if (out.bytes) assert.ok(out.bytes.equals(want), `${label} ${how}: resolved, so the bytes must be the source bytes`);
      else assert.strictEqual(out.err && out.err.code, 'MISPLACED', `${label} ${how}: refused with the typed error`);
      outcomes.push(!out.bytes || vf.deadPieceCount() > 0);
    }
    assert.ok(outcomes.some(Boolean), `${label}: the release is refused somewhere`);
  }
  // One piece of a 0-based post shifted by exactly one more byte: refused at that piece.
  const rel = zeroBasedRelease('ZeroShift.mkv', [1000, 1000, 1000, 1000, 1000, 1000]);
  const id = 'u4@uneven.test';
  rel.articles.set(id, Buffer.from(rel.articles.get(id).toString('latin1').replace(/=ypart begin=(\d+) end=(\d+)/,
    (_, b, e) => `=ypart begin=${+b - 1} end=${+e - 1}`), 'latin1'));
  const vf = new VirtualFile(unevenPool(rel.articles), rel.nzb, { readAhead: 0 });
  await vf.mount();
  const out = await readOutcome(() => vf.readAt(3000, 200));
  assert.strictEqual(out.err && out.err.code, 'MISPLACED', 'a piece off the 0-based grid is refused');
});

test('vfs: an NZB whose first article was dropped from the list refuses at mount with MISPLACED', async () => {
  const rel = unevenRelease('NoFirst.mkv', [1000, 1000, 1000, 1000, 1000, 1000]);
  const nzb = rel.nzb.replace(/<segment bytes="\d+" number="1">u1@uneven\.test<\/segment>/, '');
  assert.notStrictEqual(nzb, rel.nzb, 'precondition: article 1 removed');
  const vf = new VirtualFile(unevenPool(rel.articles), nzb, { readAhead: 0 });
  await assert.rejects(() => vf.mount(), (e) => e && e.code === 'MISPLACED');
  assert.ok(vf.deadPieceCount() > 0, 'the release is marked dead so the player switches release');
});

// Review R1 (B06B-02): a reposted part listed twice in the NZB (same part number, second message
// id) is neither a gap nor an uneven part (D-02). The Wave 1 base read the last-part shape with
// identical bytes; the early grid check then refused it ("7 pieces of 1000 bytes cannot hold 5600").
function withRepeatedPart(rel, part) {
  const re = new RegExp(`<segment bytes="(\\d+)" number="${part}">u${part}@uneven\\.test</segment>`);
  const nzb = rel.nzb.replace(re, (m, bytes) => `${m}<segment bytes="${bytes}" number="${part}">u${part}b@uneven.test</segment>`);
  assert.notStrictEqual(nzb, rel.nzb, `precondition: part ${part} listed twice`);
  const articles = new Map(rel.articles);
  articles.set(`u${part}b@uneven.test`, rel.articles.get(`u${part}@uneven.test`));
  return { ...rel, nzb, articles };
}

test('nzb: a part number listed twice keeps its first entry; meaningless numbering is left as listed', () => {
  const rel = withRepeatedPart(unevenRelease('Twice.mkv', [1000, 1000, 1000, 1000, 1000, 600]), 3);
  const segs = parseNzb(rel.nzb).files[0].segments;
  assert.deepStrictEqual(segs.map((s) => s.number), [1, 2, 3, 4, 5, 6]);
  assert.strictEqual(segs[2].msgId, 'u3@uneven.test', 'the first listed copy is kept');
  const flat = '<nzb><file subject="&quot;Flat.mkv&quot; yEnc"><segments>'
    + [1, 2, 3, 4].map((p) => `<segment bytes="10" number="1">f${p}@x</segment>`).join('') + '</segments></file></nzb>';
  assert.deepStrictEqual(parseNzb(flat).files[0].segments.map((s) => s.msgId), ['f1@x', 'f2@x', 'f3@x', 'f4@x'],
    'when most entries share one number the numbering says nothing, so nothing is dropped');
});

// Review R9 (re-check notes 2 and 3): two segments that share a number say nothing about the parts,
// and a segment with no `number` attribute only gets a position, so neither may drop an entry.
test('nzb: a 2-segment file with one shared number, or a segment without a number, is left as listed', () => {
  const file = (segs) => `<nzb><file subject="&quot;Small.nfo&quot; yEnc"><segments>${segs}</segments></file></nzb>`;
  const ids = (xml) => parseNzb(xml).files[0].segments.map((s) => s.msgId);
  assert.deepStrictEqual(ids(file('<segment bytes="10" number="1">a@x</segment><segment bytes="10" number="1">b@x</segment>')),
    ['a@x', 'b@x'], 'two segments numbered 1: both kept, as before R1');
  assert.deepStrictEqual(ids(file('<segment bytes="10">u@x</segment><segment bytes="10" number="1">e1@x</segment><segment bytes="10" number="2">e2@x</segment>')),
    ['u@x', 'e1@x', 'e2@x'], 'a segment without a number never makes an explicitly numbered one drop');
  assert.deepStrictEqual(ids(file('<segment bytes="10" number="1">e1@x</segment><segment bytes="10">u@x</segment><segment bytes="10" number="2">e2@x</segment><segment bytes="10" number="3">e3@x</segment>')),
    ['e1@x', 'u@x', 'e2@x', 'e3@x'], 'nor the other way round');
  // Explicit repeats in a longer list are still dropped (R1).
  assert.deepStrictEqual(ids(file('<segment bytes="10" number="1">e1@x</segment><segment bytes="10" number="2">e2@x</segment><segment bytes="10" number="2">e2b@x</segment>')),
    ['e1@x', 'e2@x'], 'an explicit repeat in a 3-entry list is still dropped');
});

test('vfs: a part listed twice in the NZB (last, middle or first) reads identical bytes and is not blocked', async () => {
  const sizes = [1000, 1000, 1000, 1000, 1000, 600];
  for (const part of [6, 3, 1]) {
    const rel = withRepeatedPart(unevenRelease('Twice.mkv', sizes), part);
    for (const how of ['read', 'seek', 'readAt']) {
      const vf = new VirtualFile(unevenPool(rel.articles), rel.nzb, { readAhead: 0 });
      await vf.mount();
      assert.strictEqual(vf.deadPieceCount(), 0, `part ${part} twice, ${how}: not blocked at mount`);
      let got;
      if (how === 'readAt') got = await vf.readAt(4000, 200);
      else {
        const [s, e, priority] = how === 'read' ? [0, vf.size, 'playback'] : [4000, 4500, 'seek'];
        const parts = [];
        for await (const c of vf.read(s, e, { priority })) parts.push(c);
        got = Buffer.concat(parts);
      }
      const want = how === 'read' ? rel.data : how === 'seek' ? rel.data.subarray(4000, 4500) : rel.data.subarray(4000, 4200);
      assert.ok(got.equals(want), `part ${part} twice, ${how}: byte-identical`);
      assert.strictEqual(vf.deadPieceCount(), 0, `part ${part} twice, ${how}: nothing marked dead after the read`);
    }
  }
  // A repeated part does not hide a real gap: the gap is still refused at mount.
  const rel = withRepeatedPart(unevenRelease('Twice.mkv', sizes), 6);
  const gapNzb = rel.nzb.replace(/<segment bytes="\d+" number="4">u4@uneven\.test<\/segment>/, '');
  assert.notStrictEqual(gapNzb, rel.nzb, 'precondition: article 4 removed');
  const vf = new VirtualFile(unevenPool(rel.articles), gapNzb, { readAhead: 0 });
  await vf.mount();
  assert.ok(vf.deadPieceCount() > 0, 'a gap next to a repeated part is still refused');
});

test('yenc: a cut-off, empty or length-mismatched article is not intact, and a single-part crc32 is checked', () => {
  const data = Buffer.from('The quick brown fox jumps over the lazy dog'.repeat(40));
  const good = encodePart(data, { name: 'a.bin', partNum: 1, totalParts: 1, begin: 0, end: data.length, totalSize: data.length });
  const ok = decode(good);
  assert.ok(ok.crcOk && ok.intact, 'a normal article is intact');
  const text = good.toString('latin1');
  const cut = Buffer.from(text.slice(0, text.indexOf('=yend')), 'latin1');
  assert.strictEqual(decode(cut).intact, false, 'truncated before =yend');
  const header = text.slice(0, text.indexOf('\r\n', text.indexOf('=ypart')) + 2);
  const empty = Buffer.from(header + '=yend size=' + data.length + ' part=1 pcrc32=00000000\r\n', 'latin1');
  assert.strictEqual(decode(empty).intact, false, 'a header that declares bytes the article does not carry');
  const hello = Buffer.from([0x68, 0x65, 0x6c, 0x6c, 0x6f].map((b) => (b + 42) & 0xff)).toString('latin1');
  const single = Buffer.from('=ybegin line=128 size=5 name=x\r\n' + hello + '\r\n=yend size=5 crc32=deadbeef\r\n', 'latin1');
  assert.strictEqual(decode(single).crcOk, false, 'a single-part post that only has crc32= is verified against it');
});

test('yenc: a matching checksum wins over odd declared sizes (whole-file =yend size, off-by-one =ypart end)', () => {
  const data = Buffer.from('payload '.repeat(500));
  const good = encodePart(data, { name: 'a.bin', partNum: 1, totalParts: 2, begin: 0, end: data.length, totalSize: data.length * 2 }).toString('latin1');
  const quirky = Buffer.from(good.replace(/=yend size=\d+/, '=yend size=' + data.length * 2), 'latin1'); // whole-file size in =yend
  const dec = decode(quirky);
  assert.ok(dec.crcOk && dec.intact, 'the checksum matched, so the article is fine');
  const off = Buffer.from(good.replace(/=ypart begin=1 end=\d+/, '=ypart begin=1 end=' + (data.length + 1)), 'latin1');
  assert.ok(decode(off).intact, 'an off-by-one =ypart end with a matching checksum is accepted too');
});

test('vfs: a cut-off copy on one provider fails over to a clean copy on the next', async () => {
  const PART = 64 * 1024;
  const { data, articles, nzb } = makeRelease('Cutoff.mkv', 4 * PART, PART, 'cutoff');
  const full = articles.get('seg3@cutoff');
  const cutArticles = new Map(articles);
  const txt = full.toString('latin1');
  cutArticles.set('seg3@cutoff', Buffer.from(txt.slice(0, Math.floor(txt.length / 2)), 'latin1')); // no =yend
  const bad = createMockNntp({ articles: cutArticles });
  const good = createMockNntp({ articles });
  const [pa, pb] = [await bad.listen(), await good.listen()];
  const pool = new NntpPool([
    { host: '127.0.0.1', port: pa, tls: false },
    { host: '127.0.0.1', port: pb, tls: false },
  ], 4);
  const vf = new VirtualFile(pool, nzb, { readAhead: 1 });
  try {
    await vf.mount();
    const chunks = [];
    for await (const c of vf.read(2 * PART, 3 * PART)) chunks.push(c);
    assert.ok(Buffer.concat(chunks).equals(data.subarray(2 * PART, 3 * PART)), 'the clean copy was served, not zeros');
  } finally {
    pool.close();
    await bad.close();
    await good.close();
  }
});

test('e2e: HTTP Range endpoint serves 206 with correct bytes and headers', async () => {
  const SIZE = 512 * 1024;
  const PART = 64 * 1024;
  const { data, articles, nzb } = makeRelease('Range.Test.mp4', SIZE, PART);
  const mock = createMockNntp({ articles });
  const nntpPort = await mock.listen();

  const { bootServer, setupAdmin, httpJson } = require('./helpers');
  const { server, shutdown, port } = await bootServer({
    NNTP_HOST: '127.0.0.1', NNTP_PORT: nntpPort, NNTP_TLS: 'false', NNTP_USER: null,
  });
  const token = await setupAdmin(port);

  // Mount via API (admin-authenticated under the Phase 3 security model)
  const mountRes = (await httpJson(port, 'POST', '/api/mount', nzb, token)).json;
  assert.strictEqual(mountRes.size, SIZE);
  assert.ok(mountRes.mountMs < 2000, `mount under 2s (was ${mountRes.mountMs}ms)`);

  const full = await fetchRange(port, mountRes.streamUrl);
  assert.strictEqual(full.status, 200);
  assert.ok(full.body.equals(data));

  const mid = await fetchRange(port, mountRes.streamUrl, 'bytes=100000-199999');
  assert.strictEqual(mid.status, 206);
  assert.strictEqual(mid.headers['content-range'], `bytes 100000-199999/${SIZE}`);
  assert.ok(mid.body.equals(data.subarray(100000, 200000)));

  const open = await fetchRange(port, mountRes.streamUrl, `bytes=${SIZE - 5000}-`);
  assert.strictEqual(open.status, 206);
  assert.ok(open.body.equals(data.subarray(SIZE - 5000)));

  const suf = await fetchRange(port, mountRes.streamUrl, 'bytes=-5000');
  assert.strictEqual(suf.status, 206);
  assert.ok(suf.body.equals(data.subarray(SIZE - 5000)), 'suffix range = last N bytes');

  const bad = await fetchRange(port, mountRes.streamUrl, `bytes=${SIZE + 10}-`);
  assert.strictEqual(bad.status, 416);

  await shutdown();
  await mock.close();
});

test('e2e: a piece that fails mid-response drops the connection instead of leaving the player waiting', async () => {
  // Headers (with Content-Length) are already out when a piece dies on every provider. Node closes
  // the connection on the short body, so the player errors at once; this pins that behaviour (a
  // review suspected the player would wait for its own 30s read timeout — it does not).
  const SIZE = 512 * 1024;
  const PART = 64 * 1024;
  const { articles, nzb } = makeRelease('Cut.Test.mp4', SIZE, PART);
  const mock = createMockNntp({ articles });
  const nntpPort = await mock.listen();
  const { bootServer, setupAdmin, httpJson } = require('./helpers');
  const { shutdown, port } = await bootServer({
    NNTP_HOST: '127.0.0.1', NNTP_PORT: nntpPort, NNTP_TLS: 'false', NNTP_USER: null,
  });
  try {
    const token = await setupAdmin(port);
    const mountRes = (await httpJson(port, 'POST', '/api/mount', nzb, token)).json;
    mock.markMissing('seg5@triboon.test');
    const outcome = await new Promise((resolve) => {
      const http = require('http');
      const req = http.request({ host: '127.0.0.1', port, path: mountRes.streamUrl, method: 'GET' }, (res) => {
        let got = 0;
        res.on('data', (d) => { got += d.length; });
        res.on('end', () => resolve({ ended: res.complete, got, want: Number(res.headers['content-length']) }));
        res.on('aborted', () => resolve({ aborted: true, got }));
        res.on('error', () => resolve({ aborted: true, got }));
        res.on('close', () => { if (!res.complete) resolve({ aborted: true, got }); });
      });
      req.on('error', () => resolve({ aborted: true, got: 0 }));
      req.end();
      setTimeout(() => resolve({ hung: true }), 8000);
    });
    assert.ok(!outcome.hung, 'the response must not hang waiting for bytes that never come');
    assert.ok(outcome.aborted, `the connection is cut so the player sees the error (got ${JSON.stringify(outcome)})`);
  } finally {
    await shutdown();
    await mock.close();
  }
});

test('triage: verdicts for healthy, degraded, and dead releases', async () => {
  const { articles, nzb } = makeRelease('Health.Test.mkv', 600000, 60000);
  const mock = createMockNntp({ articles });
  const port = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port, tls: false }, 4);

  const vf = new VirtualFile(pool, nzb);
  await vf.mount();
  let h = await vf.triage(8);
  assert.strictEqual(h.verdict, 'verified');

  mock.markMissing('seg5@triboon.test');
  // Force the sample to include seg5 by sampling all
  h = await vf.triage(100);
  assert.strictEqual(h.verdict, 'degraded');
  assert.strictEqual(h.missing, 1);

  for (let i = 1; i <= 10; i++) mock.markMissing(`seg${i}@triboon.test`);
  h = await vf.triage(100);
  assert.strictEqual(h.verdict, 'blocked');

  pool.close();
  await mock.close();
});

test('triage: probes retry known failures and grow coverage before re-proving proven segments', async () => {
  const { nzb } = makeRelease('RetryMissing.Test.mkv', 512 * 1024, 64 * 1024); // 8 segments
  const statCounts = new Map();
  const dead = new Set(['seg1@triboon.test']); // first segment — triage always samples it
  const pool = { stat: async (id) => { statCounts.set(id, (statCounts.get(id) || 0) + 1); return !dead.has(id); } };
  const vf = new VirtualFile(pool, nzb);
  const h1 = await vf.triage(6);
  assert.strictEqual(h1.verdict, 'degraded');
  assert.strictEqual(statCounts.size, 6, 'first triage spends its full budget');
  const h2 = await vf.triage(6);
  assert.strictEqual(statCounts.get('seg1@triboon.test'), 2, 're-triage retries the known failure first');
  assert.ok(statCounts.size > 6, 're-triage grows coverage into never-sampled segments instead of re-proving the same picks');
  assert.strictEqual(h2.verdict, 'degraded', 'the still-dead article keeps the mount degraded');
  dead.clear(); // the article heals (another provider / late propagation)
  const h3 = await vf.triage(6);
  assert.strictEqual(h3.missing, 0, 'the healed failure is retried and clears');
  assert.strictEqual(h3.verdict, 'verified', 'a healed article flips the verdict on retry');
});

// ---------- nntp reliability: dead/wedged connections must never hang playback ----------
// The real-world failure: NAT/provider silently kills pooled connections while the user
// browses; the next BODY is written into a dead socket. Without timeouts the mount's
// Promise.all never settles and /api/play hangs forever ("Checking health & buffering…").
test('nntp: a wedged socket times out and the command retries on a fresh connection', async () => {
  const { data, articles, nzb } = makeRelease('Stall.Test.mkv', 256 * 1024, 64 * 1024);
  const mock = createMockNntp({ articles });
  const port = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port, tls: false, commandTimeoutMs: 250 }, 2);

  const vf = new VirtualFile(pool, nzb);
  await vf.mount();
  mock.stallNext(1); // one command vanishes into a NAT-dropped socket
  const t0 = Date.now();
  const got = [];
  for await (const c of vf.read(0, vf.size)) got.push(c);
  assert.ok(Buffer.concat(got).equals(data), 'stream still byte-exact after a wedged socket');
  assert.ok(Date.now() - t0 < 5000, 'recovered via timeout+retry, not a hang');

  pool.close();
  await mock.close();
});

test('nntp: a 430 is remembered per provider so the next fetch skips that host', async () => {
  const { articles } = makeRelease('MissCache.mkv', 64 * 1024, 64 * 1024);
  const mockA = createMockNntp({ articles });
  const mockB = createMockNntp({ articles });
  const portA = await mockA.listen();
  const portB = await mockB.listen();
  const msgId = [...articles.keys()][0];
  mockA.markMissing(msgId);
  const pool = new NntpPool([
    { host: '127.0.0.1', port: portA, tls: false },
    { host: '127.0.0.1', port: portB, tls: false },
  ], 2);
  const first = await pool.body(msgId, 'background');
  const second = await pool.body(msgId, 'background');
  assert.ok(first.equals(second));
  assert.strictEqual(mockA.bodyCount(msgId), 1, 'provider A is not asked again after its 430');
  assert.ok(mockB.bodyCount(msgId) >= 1, 'provider B served the article');
  pool.close();
  await mockA.close();
  await mockB.close();
});

test('nntp: a stall on one provider leaves immediately when another provider is up', async () => {
  const { articles } = makeRelease('StallLeave.mkv', 64 * 1024, 64 * 1024);
  const mockA = createMockNntp({ articles });
  const mockB = createMockNntp({ articles });
  const portA = await mockA.listen();
  const portB = await mockB.listen();
  const msgId = [...articles.keys()][0];
  mockA.stallNext(8);
  const pool = new NntpPool([
    { host: '127.0.0.1', port: portA, tls: false, commandTimeoutMs: 120 },
    { host: '127.0.0.1', port: portB, tls: false, commandTimeoutMs: 120 },
  ], 2);
  const t0 = Date.now();
  const body = await pool.body(msgId, 'background');
  assert.ok(body && body.length > 0);
  assert.ok(Date.now() - t0 < 800, 'one stall window, then the healthy provider');
  assert.strictEqual(mockA.bodyCount(msgId), 1, 'stalled provider is not retried when a peer exists');
  pool.close();
  await mockA.close();
  await mockB.close();
});

test('vfs: a mid-segment seek skips unused yEnc prefix bytes and stays byte-exact', async () => {
  const { data, articles, nzb } = makeRelease('SeekSkip.mkv', 200000, 50000);
  const mock = createMockNntp({ articles });
  const port = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port, tls: false }, 2);
  const vf = new VirtualFile(pool, nzb);
  await vf.mount();
  const off = 50000 + 12000;
  const got = [];
  for await (const c of vf.read(off, off + 8000, { priority: 'seek' })) got.push(c);
  assert.ok(Buffer.concat(got).equals(data.subarray(off, off + 8000)));
  assert.strictEqual(vf.cache.has(1), false, 'prefix-skipped segment is not stored as a full article');
  pool.close();
  await mock.close();
});

// The command timeout must be a STALL (inactivity) timeout, not a hard deadline from send: a big
// 4K-segment BODY or a healthy-but-slow provider (remote user on a thin uplink) legitimately takes
// longer than commandTimeoutMs to transfer in full. A hard deadline destroyed that connection
// mid-transfer → retry churn → "plays fine then stalls" on every client. As long as bytes keep
// arriving, the transfer must complete.
test('nntp: a slow-but-alive BODY transfer completes instead of being killed mid-flight', async () => {
  const { articles } = makeRelease('Slow.Transfer.mkv', 64 * 1024, 64 * 1024);
  const mock = createMockNntp({ articles });
  const port = await mock.listen();
  // 120ms timeout, but the BODY dribbles in 8 pieces 60ms apart (~420ms total). Each gap (60ms) is
  // under the timeout; the TOTAL transfer (420ms) is well over it. Old hard-deadline-from-send code
  // killed the socket at 120ms; the stall timer re-arms on every inbound chunk, so an alive-but-slow
  // transfer must ride through to a byte-exact success.
  const pool = new NntpPool({ host: '127.0.0.1', port, tls: false, commandTimeoutMs: 120 }, 2);
  const msgId = [...articles.keys()][0];
  mock.trickleNext(8, 60);
  const t0 = Date.now();
  const body = await pool.body(msgId, 'playback');
  const elapsed = Date.now() - t0;
  assert.ok(body && body.length > 0, 'the slow BODY transfer completed');
  assert.ok(elapsed >= 300, `the transfer outlasted the timeout window (${elapsed}ms) — proves the stall timer re-armed on progress`);

  pool.close();
  await mock.close();
});

// NNTP has no command cancel — aborting an in-flight BODY used to destroy the whole connection
// (TCP+TLS+AUTH to rebuild). A 4K pause/skip storm aborted every in-flight read-ahead article at
// once and killed most of the pool → reconnect storm → the NEXT seek had no connections ("gets
// laggy after skipping a few times"). With opts.drainMs, an aborted ON-WIRE transfer drains to
// completion (article cached, connection preserved); queued work still cancels instantly, and the
// grace bounds a slow-but-alive trickle (a true stall is killed by the inactivity timer as before).
test('nntp: an aborted in-flight BODY with drainMs drains to completion instead of killing the connection', async () => {
  const { articles } = makeRelease('Drain.Test.mkv', 64 * 1024, 64 * 1024);
  const mock = createMockNntp({ articles });
  const port = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port, tls: false, commandTimeoutMs: 500 }, 1);
  const msgId = [...articles.keys()][0];
  mock.trickleNext(8, 60); // ~420ms slow-but-alive transfer
  const ac = new AbortController();
  const p = pool.body(msgId, 'readAhead', { signal: ac.signal, drainMs: 5000 });
  await new Promise((r) => setTimeout(r, 120)); // mid-transfer
  ac.abort();
  const body = await p; // resolves — the transfer drained instead of dying
  assert.ok(body && body.length > 0, 'the drained BODY resolved with the article');
  const again = await pool.body(msgId, 'playback');
  assert.ok(again && again.length > 0, 'the next fetch still works');
  assert.strictEqual(mock.connCount(), 1, 'the connection survived the abort — no reconnect');
  pool.close();
  await mock.close();
});

test('nntp: an abort without drainMs still kills the in-flight command immediately (hedge-loser semantics)', async () => {
  const { articles } = makeRelease('Kill.Test.mkv', 64 * 1024, 64 * 1024);
  const mock = createMockNntp({ articles });
  const port = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port, tls: false, commandTimeoutMs: 500 }, 1);
  const msgId = [...articles.keys()][0];
  mock.trickleNext(8, 60);
  const ac = new AbortController();
  const p = pool.body(msgId, 'readAhead', { signal: ac.signal });
  await new Promise((r) => setTimeout(r, 120));
  const t0 = Date.now();
  ac.abort();
  await assert.rejects(p, (e) => e.code === 'ABORT_ERR');
  assert.ok(Date.now() - t0 < 200, 'no drain — the abort landed immediately');
  const again = await pool.body(msgId, 'playback');
  assert.ok(again && again.length > 0);
  assert.strictEqual(mock.connCount(), 2, 'the hard abort destroyed the connection (its documented cost)');
  pool.close();
  await mock.close();
});

test('nntp: a draining transfer that outlives its grace is still killed — drain is bounded', async () => {
  const { articles } = makeRelease('Grace.Test.mkv', 64 * 1024, 64 * 1024);
  const mock = createMockNntp({ articles });
  const port = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port, tls: false, commandTimeoutMs: 1000 }, 1);
  const msgId = [...articles.keys()][0];
  mock.trickleNext(40, 100); // ~4s trickle — far beyond the grace, but each gap beats the stall timer
  const ac = new AbortController();
  const p = pool.body(msgId, 'readAhead', { signal: ac.signal, drainMs: 300 });
  await new Promise((r) => setTimeout(r, 120));
  const t0 = Date.now();
  ac.abort();
  await assert.rejects(p, (e) => e.code === 'ABORT_ERR');
  const waited = Date.now() - t0;
  assert.ok(waited >= 250, `the drain grace ran before the kill (${waited}ms)`);
  assert.ok(waited < 900, `the kill came from the drain grace, not the stall timer (${waited}ms)`);
  pool.close();
  await mock.close();
});

// ---- NNTP pipelining prototype (TRIBOON_NNTP_PIPELINE / opts.pipelineDepth, default OFF) ----
// Low-lane (readAhead/background) fetches may stack up to `depth` commands on one socket to hide
// per-article RTT; responses map back through the connection's FIFO waiters. High lanes
// (startup/seek/playback/health) keep the one-command-per-connection contract.

test('nntp: 502 too many connections stops opening more sockets', async () => {
  const orig = NntpConnection.prototype.connect;
  NntpConnection.prototype.connect = async () => { throw new Error('502 too many connections'); };
  try {
    const pool = new ProviderPool({ host: 'x' }, 8);
    pool.conns.push({ alive: true, lastUsed: Date.now(), close() {} });
    pool._ensure(8);
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(pool.capHitAt > 0, 'a provider 502 must be remembered');
    assert.strictEqual(pool.size, 1, 'do not open more sockets than the provider just allowed');
  } finally {
    NntpConnection.prototype.connect = orig;
  }
});

test('nntp: 482 too many connections (TorBox Pro NNTP) shrinks cap without marking authCapped', async () => {
  const orig = NntpConnection.prototype.connect;
  NntpConnection.prototype.connect = async () => {
    throw new Error('NNTP auth failed: 482 too many connections for your user');
  };
  try {
    const pool = new ProviderPool({ host: 'nntp.torbox.app' }, 16);
    for (let i = 0; i < 10; i++) pool.conns.push({ alive: true, lastUsed: Date.now(), close() {} });
    pool._ensure(16);
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(pool.capHitAt > 0, '482 too many connections must record a cap hit');
    assert.strictEqual(pool.size, shrinkSizeFromLive(10, null), 'shrink target cleanly below the 10 live sockets');
    assert.strictEqual(!!pool.authCapped, false, '482 too many connections must not flag the account as authCapped');
    assert.strictEqual(pool.refusingNewLogins(), false, '482 too many connections must not put the account into quiet/refusingNewLogins mode');
    assert.strictEqual(pool.conns.length, 10, 'existing live sockets stay open and usable');
  } finally {
    NntpConnection.prototype.connect = orig;
  }
});

test('nntp: 502 with zero live sockets still freezes the plan', async () => {
  const orig = NntpConnection.prototype.connect;
  let attempts = 0;
  NntpConnection.prototype.connect = async () => {
    attempts++;
    throw new Error('NNTP auth failed: 502 Too many connections');
  };
  try {
    const pool = new ProviderPool({ host: 'x', reconnectProbeMs: 60_000 }, 20);
    pool._ensure(20);
    await new Promise((r) => setTimeout(r, 40));
    const firstWave = attempts;
    assert.ok(pool.capHitAt > 0, 'empty-pool 502 must still set capHitAt');
    assert.ok(firstWave <= CONNECT_BURST, 'do not AUTH the whole plan when the account is already full');
    pool._ensure(20);
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(attempts, firstWave, 'a second _ensure during cooldown must not open more sockets');
  } finally {
    NntpConnection.prototype.connect = orig;
  }
});

test('nntp: after a 502, keep live sockets and never snap back to the typed plan', () => {
  const orig = NntpConnection.prototype.connect;
  NntpConnection.prototype.connect = () => new Promise(() => {});
  try {
    const pool = new ProviderPool({ host: 'x' }, 20);
    for (let i = 0; i < 10; i++) pool.conns.push({ alive: true, lastUsed: Date.now(), close() {} });
    pool.size = 20;
    pool._markCapHit(new Error('502 Too many connections'));
    assert.strictEqual(pool.size, shrinkSizeFromLive(10, null), 'shrink with headroom, keep the 10 live sockets');
    assert.strictEqual(pool.conns.length, 10, 'Play keeps using the sockets already open');
    pool._ensure(20);
    assert.strictEqual(pool.size, shrinkSizeFromLive(10, null), 'do not refill the leftover 10 and AUTH-spam');
  } finally {
    NntpConnection.prototype.connect = orig;
  }
});

test('nntp: a connection that lost its login (480) is destroyed and the article retries on a fresh AUTH', async () => {
  const { articles } = makeRelease('Auth.Lost.mkv', 64 * 1024, 64 * 1024);
  const id = [...articles.keys()][0];
  const mock = createMockNntp({ articles, requireAuth: true });
  const port = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port, tls: false, user: 'u', pass: 'p' }, 1);
  try {
    const first = await pool.body(id, 'playback');
    assert.ok(first.length > 0, 'warm-up BODY works on the authenticated socket');
    const before = mock.connCount();
    // Provider forgets the session: the live socket now answers 480 to everything.
    mock.deauthSockets();
    const again = await pool.body(id, 'playback');
    assert.ok(again.equals(first), 'the SAME article is served after the 480, not an error and not a "missing"');
    assert.strictEqual(mock.connCount(), before + 1, 'exactly one fresh (re-authenticated) connection was opened');
    mock.deauthSockets();
    assert.strictEqual(await pool.stat(id, 'startup'), true,
      'a STAT hitting 480 must not read as "article missing" — it reconnects and answers truthfully');
  } finally {
    pool.close();
    await mock.close();
  }
});

test('nntp: a 480 on one open line moves the piece to another open line', async () => {
  const orig = NntpConnection.prototype.connect;
  let connects = 0;
  NntpConnection.prototype.connect = async () => {
    connects++;
    throw new Error('should not open a login');
  };
  try {
    const pool = new ProviderPool({ host: 'easynews.example' }, 4);
    const bad = { alive: true, served: true, lastUsed: Date.now(), close() {} };
    const good = { alive: true, served: true, lastUsed: Date.now(), close() {} };
    pool.conns.push(bad, good);
    const err = new Error('BODY: 480 Authentication Required (connection lost its login; reconnecting)');
    err.code = 'NNTP_AUTH_LOST';
    let usedGood = false;
    const result = await pool.run((c) => {
      if (c === bad) {
        bad.alive = false;
        return Promise.reject(err);
      }
      usedGood = true;
      return Promise.resolve('ok');
    }, 'playback');
    assert.strictEqual(result, 'ok', 'the piece is fetched on a line that is already signed in');
    assert.strictEqual(usedGood, true);
    assert.strictEqual(connects, 0, 'that move does not open a new login');
  } finally {
    NntpConnection.prototype.connect = orig;
  }
});

test('nntp: an account that answers 480 on fresh logins trips a breaker — other providers take the article without paying its handshakes', async () => {
  const { articles } = makeRelease('Auth.Broken.mkv', 64 * 1024, 64 * 1024);
  const id = [...articles.keys()][0];
  // Provider A: logs in fine, then 480s every command (exhausted block / over its session cap).
  const bad = createMockNntp({ articles, requireAuth: true, authThenReject: true });
  const badPort = await bad.listen();
  const good = createMockNntp({ articles });
  const goodPort = await good.listen();
  const pool = new NntpPool([
    { host: '127.0.0.1', port: badPort, tls: false, user: 'u', pass: 'p', connections: 8 },
    { host: '127.0.0.1', port: goodPort, tls: false, connections: 4 },
  ], 4);
  const badProvider = pool.providers[0];
  try {
    // Routing now prefers an account with an idle open line, so after the first failover the pool
    // stops trying the broken account at all. Provoke the fresh-login 480s on it directly, then
    // check the pool still serves every article through the healthy one.
    for (let i = 0; i < 3; i++) {
      try { await badProvider.body(id, 'readAhead'); } catch { /* expected: this account answers 480 */ }
      const body = await pool.body(id, 'readAhead'); // non-hedged path: sequential failover
      assert.ok(body.length > 0, `article ${i} still served via the healthy provider`);
    }
    assert.strictEqual(badProvider.authBroken(), true, 'two fresh-login 480s inside the window trip the breaker');
    assert.strictEqual(badProvider.authCapped, true, 'a burst of 480s stops opening more sockets on that account');
    assert.strictEqual(badProvider.size, 8, 'a 480 pause keeps the plan instead of cutting the house to 4 lines');
    assert.strictEqual(badProvider.stats().authBroken, true, 'Status can show "login rejected"');
    const connsBefore = bad.connCount();
    await pool.body(id, 'readAhead');
    await pool.body(id, 'readAhead');
    assert.strictEqual(bad.connCount(), connsBefore, 'while broken, the bad account is not even dialed');
    assert.strictEqual(pool._ordered()[0], pool.providers[1]);
    assert.strictEqual(pool._ordered().length, 1, 'the broken provider is left out of the rotation, not merely sorted last');
  } finally {
    pool.close();
    await bad.close();
    await good.close();
  }
});

test('nntp: when both accounts refuse logins, the next piece does not open another login', async () => {
  const { articles } = makeRelease('Both.Full.mkv', 64 * 1024, 64 * 1024);
  const id = [...articles.keys()][0];
  const a = createMockNntp({ articles, requireAuth: true, authThenReject: true });
  const b = createMockNntp({ articles, requireAuth: true, authThenReject: true });
  const [pa, pb] = await Promise.all([a.listen(), b.listen()]);
  const pool = new NntpPool([
    { host: '127.0.0.1', port: pa, tls: false, user: 'u', pass: 'p', connections: 8 },
    { host: '127.0.0.1', port: pb, tls: false, user: 'u', pass: 'p', connections: 8 },
  ], 4);
  const origFail = debug.fail;
  const origIssue = debug.issue;
  let logged = 0;
  debug.fail = (scope, msg) => {
    if (/480|refused a new login/i.test(String(msg))) logged++;
    return origFail(scope, msg);
  };
  debug.issue = (msg) => {
    if (/480|refused a new login/i.test(String(msg))) logged++;
    return origIssue(msg);
  };
  try {
    for (let i = 0; i < 4; i++) await pool.body(id, 'readAhead').catch(() => {});
    assert.strictEqual(pool.providers[0].authBroken(), true, 'the first account stops taking new logins');
    assert.strictEqual(pool.providers[1].authBroken(), true, 'the second account stops taking new logins');
    assert.strictEqual(pool.providers[0].authCapped, true);
    assert.strictEqual(pool.providers[1].authCapped, true);
    const beforeA = a.connCount();
    const beforeB = b.connCount();
    logged = 0;
    for (let i = 0; i < 3; i++) {
      await assert.rejects(pool.body(id, 'readAhead'), (err) => err && err.code === 'NO_PROVIDER');
      await assert.rejects(
        pool.stat(id, 'startup', { throwIfUnreachable: true, parallel: true }),
        (err) => err && err.code === 'NO_PROVIDER',
      );
    }
    assert.strictEqual(a.connCount(), beforeA, 'Easynews is not dialed again after it said no');
    assert.strictEqual(b.connCount(), beforeB, 'Eweka is not dialed again after it said no');
    assert.strictEqual(logged, 0, 'the same 480 is not written again on every piece');
    assert.strictEqual(pool._ordered().length, 0);
  } finally {
    debug.fail = origFail;
    debug.issue = origIssue;
    pool.close();
    await a.close();
    await b.close();
  }
});

test('nntp: a full account that still has an open line keeps that line', () => {
  const pool = new NntpPool([
    { host: 'easynews.example', connections: 8 },
    { host: 'eweka.example', connections: 8 },
  ], 4);
  const [easy, eweka] = pool.providers;
  const now = Date.now();
  for (const p of pool.providers) {
    p.authCapped = true;
    p.capHitAt = now;
    p._authCapAnnounced = true;
    p.authLostAt = [now, now];
  }
  assert.strictEqual(pool._ordered().length, 0, 'no open line means no new login on either account');
  easy.conns.push({ alive: true, lastUsed: now, close() {} });
  assert.deepStrictEqual(pool._ordered(), [easy], 'the line that is already open keeps downloading');
  assert.strictEqual(eweka.conns.length, 0, 'the other account is not dialed');
});

test('nntp: a full account that is not login-broken is still not dialed with no open line', () => {
  const pool = new NntpPool([
    { host: 'easynews.example', connections: 8 },
    { host: 'eweka.example', connections: 8 },
  ], 4);
  for (const p of pool.providers) {
    p.authCapped = true;
    p.capHitAt = Date.now();
  }
  assert.strictEqual(pool.providers[0].authBroken(), false, 'an old session 480 is not the fresh-login breaker');
  assert.strictEqual(pool._ordered().length, 0, 'the next episode must not log in to either account');
});

test('nntp: a full account keeps an idle line instead of logging in again', () => {
  const pool = new ProviderPool({ host: 'eweka.example', idleRecycleMs: 1 }, 8);
  pool.authCapped = true;
  pool.capHitAt = Date.now();
  const sock = { alive: true, lastUsed: Date.now() - 60_000, close() { sock.alive = false; } };
  pool.conns.push(sock);
  pool._pump();
  assert.strictEqual(pool.conns.length, 1, 'the idle login stays up during the quiet window');
  assert.strictEqual(sock.alive, true);
});

test('nntp: a 480 pause keeps the plan and opens lines again after two minutes', async () => {
  const orig = NntpConnection.prototype.connect;
  let attempts = 0;
  NntpConnection.prototype.connect = () => new Promise(() => { attempts++; });
  try {
    const pool = new ProviderPool({ host: 'easynews.example' }, 20);
    pool.conns.push({ alive: true, lastUsed: Date.now(), close() {} });
    pool._markAuthCap();
    assert.strictEqual(pool.size, 20, 'six people still have the plan, not 4 lines');
    assert.strictEqual(pool.conns.filter((c) => c.alive).length, 1, 'the open line stays signed in');
    const during = attempts;
    pool._ensure(20);
    assert.strictEqual(attempts, during, 'no new login during the two quiet minutes');
    pool.capHitAt = Date.now() - (CAP_HIT_COOLDOWN_MS + 1);
    assert.strictEqual(pool.refusingNewLogins(), false);
    pool._ensure(6);
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(attempts > during, 'after two minutes the normal share can open lines again');
    assert.ok(attempts - during <= CONNECT_BURST, 'it does not sign in the whole plan at once');
  } finally {
    NntpConnection.prototype.connect = orig;
  }
});

test('nntp: a 480 during the login itself stops the next login', async () => {
  const orig = NntpConnection.prototype.connect;
  let attempts = 0;
  NntpConnection.prototype.connect = async () => {
    attempts++;
    throw new Error('NNTP auth failed: 480 Authentication Required');
  };
  try {
    const pool = new ProviderPool({ host: 'easynews.example' }, 20);
    pool._ensure(20);
    await new Promise((r) => setTimeout(r, 40));
    const first = attempts;
    assert.ok(first > 0 && first <= CONNECT_BURST, 'the first wave does not AUTH the whole plan');
    assert.strictEqual(pool.authCapped, true, 'a 480 at login is the same full account as a 480 on STAT');
    pool._ensure(20);
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(attempts, first, 'the quiet window does not open another login');
  } finally {
    NntpConnection.prototype.connect = orig;
  }
});

test('nntp: work parked on an account whose last line got 480 moves to a peer instead of waiting two minutes', async () => {
  const orig = NntpConnection.prototype.connect;
  let attempts = 0;
  NntpConnection.prototype.connect = () => new Promise(() => { attempts++; });
  try {
    const pool = new ProviderPool({ host: 'eweka.example' }, 8);
    pool.peerCanTakeOver = () => true;
    pool.authCapped = true;
    pool.capHitAt = Date.now();
    pool._authCapAnnounced = true;
    let ran = false;
    const readAhead = pool.run(() => { ran = true; return Promise.resolve('x'); }, 'readAhead');
    await assert.rejects(readAhead, (e) => e && e.code === 'NNTP_AUTH_LOST' && /no line open/.test(e.message));
    assert.strictEqual(ran, false, 'nothing ran here — the peer gets the piece');
    assert.strictEqual(attempts, 0, 'no login is opened during the quiet window');
    assert.strictEqual(pool.queue.length, 0, 'nothing is left parked in the queue');
  } finally {
    NntpConnection.prototype.connect = orig;
  }
});

test('nntp: a solo account keeps parked work through the quiet window and wakes it afterwards', async () => {
  const orig = NntpConnection.prototype.connect;
  let attempts = 0;
  NntpConnection.prototype.connect = () => new Promise(() => { attempts++; });
  try {
    const pool = new ProviderPool({ host: 'eweka.example' }, 8);
    pool._markAuthCap();
    assert.ok(pool._quietWakeTimer, 'a wake-up is scheduled for the end of the quiet window');
    let settled = false;
    const p = pool.run(() => Promise.resolve('x'), 'readAhead');
    p.then(() => { settled = true; }, () => { settled = true; });
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(settled, false, 'with no peer the piece waits instead of failing');
    assert.strictEqual(attempts, 0, 'and no login is opened while the account is quiet');
    pool.capHitAt = Date.now() - (CAP_HIT_COOLDOWN_MS + 1);
    pool.lastProbeAt = pool.capHitAt;
    pool._pump(); // what the wake timer does when the window ends
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(attempts > 0, 'once the window passes the parked piece opens a line again');
    pool.close();
    assert.strictEqual(pool._quietWakeTimer, null, 'closing the pool drops the wake-up');
  } finally {
    NntpConnection.prototype.connect = orig;
  }
});

test('nntp: a 480 burst after the quiet window is told again and starts a new quiet window', async () => {
  const orig = NntpConnection.prototype.connect;
  const origFail = debug.fail;
  let attempts = 0;
  let told = 0;
  NntpConnection.prototype.connect = async () => {
    attempts++;
    throw new Error('NNTP auth failed: 480 Authentication Required');
  };
  debug.fail = (scope, msg) => { if (/refused a new login/.test(String(msg))) told++; };
  try {
    const pool = new ProviderPool({ host: 'eweka.example' }, 20);
    pool._ensure(20);
    await new Promise((r) => setTimeout(r, 40));
    assert.strictEqual(told, 1, 'the first burst is written once');
    assert.strictEqual(pool.refusingNewLogins(), true);
    const first = attempts;
    // Two minutes later the account still answers 480 on login.
    pool.capHitAt = Date.now() - (CAP_HIT_COOLDOWN_MS + 1);
    pool.lastProbeAt = pool.capHitAt;
    assert.strictEqual(pool.refusingNewLogins(), false);
    pool._ensure(20);
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(attempts > first && attempts - first <= CONNECT_BURST, 'one small wave of logins, not the plan');
    assert.strictEqual(told, 2, 'the second burst is news again — it is written once more');
    assert.strictEqual(pool.refusingNewLogins(), true, 'and it starts a new quiet window');
    const afterSecond = attempts;
    pool._ensure(20);
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(attempts, afterSecond, 'the new window stops the next login');
    pool.close();
  } finally {
    NntpConnection.prototype.connect = orig;
    debug.fail = origFail;
  }
});

test('nntp: a 480 on a line is quiet during the window and written again once the window has passed', () => {
  const origFail = debug.fail;
  const origIssue = debug.issue;
  let told = 0;
  debug.fail = () => { told++; };
  debug.issue = () => {};
  try {
    const mk = (refusing) => {
      const c = new NntpConnection({ host: 'eweka.example' });
      c.pool = { refusingNewLogins: () => refusing, _authCapAnnounced: true };
      c.sock = { destroy() {} };
      c.waiters = [];
      return c;
    };
    const err = new Error('STAT: 480 Authentication Required');
    err.code = 'NNTP_AUTH_LOST';
    mk(true)._fail(err);
    assert.strictEqual(told, 0, 'inside the quiet window the refusal was already explained');
    mk(false)._fail(err);
    assert.strictEqual(told, 1, 'after the window a fresh 480 is written again');
  } finally {
    debug.fail = origFail;
    debug.issue = origIssue;
  }
});

test('nntp: play does not hedge onto an account that already refused', async () => {
  const { articles } = makeRelease('Hedge.Quiet.mkv', 64 * 1024, 64 * 1024);
  const id = [...articles.keys()][0];
  const good = createMockNntp({ articles });
  const bad = createMockNntp({ articles, requireAuth: true, authThenReject: true });
  const [pg, pb] = await Promise.all([good.listen(), bad.listen()]);
  const pool = new NntpPool([
    { host: '127.0.0.1', port: pg, tls: false, connections: 4 },
    { host: '127.0.0.1', port: pb, tls: false, user: 'u', pass: 'p', connections: 8 },
  ], 4);
  pool.providers[1].authCapped = true;
  pool.providers[1].capHitAt = Date.now();
  pool.providers[1]._authCapAnnounced = true;
  try {
    const body = await pool.body(id, 'playback');
    assert.ok(body.length > 0, 'play uses the account that is still working');
    assert.strictEqual(bad.connCount(), 0, 'a slow play does not log into the account that already said no');
  } finally {
    pool.close();
    await good.close();
    await bad.close();
  }
});

test('nntp: a cold startup probe logs into one account, not every account', async () => {
  const { articles } = makeRelease('Probe.One.mkv', 64 * 1024, 64 * 1024);
  const id = [...articles.keys()][0];
  const a = createMockNntp({ articles: new Map(), latencyMs: 200 });
  const b = createMockNntp({ articles });
  const [pa, pb] = await Promise.all([a.listen(), b.listen()]);
  const pool = new NntpPool([
    { host: '127.0.0.1', port: pa, tls: false, connections: 20 },
    { host: '127.0.0.1', port: pb, tls: false, connections: 20 },
  ], 20);
  try {
    const pending = pool.stat(id, 'startup', { parallel: true });
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(a.connCount() <= 1, `first account opened ${a.connCount()} logins for one STAT`);
    assert.strictEqual(b.connCount(), 0, 'the second account must stay logged out until the first misses');
    await pending;
  } finally {
    pool.close();
    await a.close();
    await b.close();
  }
});

test('nntp: one article does not log into the whole stream share', async () => {
  const { articles } = makeRelease('One.Login.mkv', 64 * 1024, 64 * 1024);
  const id = [...articles.keys()][0];
  const mock = createMockNntp({ articles, latencyMs: 300 });
  const port = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port, tls: false }, 40);
  pool.setPlaybackOpenCap(12);
  try {
    const job = pool.body(id, 'playback');
    await new Promise((r) => setTimeout(r, 120));
    assert.ok(mock.connCount() <= 1, `one article opened ${mock.connCount()} logins`);
    await job;
  } finally {
    pool.close();
    await mock.close();
  }
});

test('nntp: boot warms one account, not every plan', async () => {
  const a = createMockNntp({ articles: new Map() });
  const b = createMockNntp({ articles: new Map() });
  const [pa, pb] = await Promise.all([a.listen(), b.listen()]);
  const pool = new NntpPool([
    { host: '127.0.0.1', port: pa, tls: false, connections: 40 },
    { host: '127.0.0.1', port: pb, tls: false, connections: 60 },
  ], 60);
  try {
    pool.warm(4);
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(a.connCount() <= 1, `boot opened ${a.connCount()} logins on the first account`);
    assert.strictEqual(b.connCount(), 0, 'boot must not log into the second account');
  } finally {
    pool.close();
    await a.close();
    await b.close();
  }
});

test('nntp: the startup probe STATs every provider at once — one round trip decides, losers are not aborted', async () => {
  const { articles } = makeRelease('Probe.Fast.mkv', 64 * 1024, 64 * 1024);
  const id = [...articles.keys()][0];
  // Three providers: two slow misses (430 after 400ms), one fast hit.
  const slowA = createMockNntp({ articles: new Map(), latencyMs: 400 });
  const slowB = createMockNntp({ articles: new Map(), latencyMs: 400 });
  const fast = createMockNntp({ articles });
  const [pa, pb, pf] = await Promise.all([slowA.listen(), slowB.listen(), fast.listen()]);
  const pool = new NntpPool([
    { host: '127.0.0.1', port: pa, tls: false, connections: 2 },
    { host: '127.0.0.1', port: pb, tls: false, connections: 2 },
    { host: '127.0.0.1', port: pf, tls: false, connections: 2 },
  ], 2);
  try {
    const t0 = Date.now();
    const seq = await pool.stat(id, 'startup');
    const seqMs = Date.now() - t0;
    assert.strictEqual(seq, true);
    assert.ok(seqMs >= 700, `sequential walk pays every slow miss first (${seqMs}ms)`);
    const t1 = Date.now();
    const par = await pool.stat(id, 'startup', { parallel: true });
    const parMs = Date.now() - t1;
    assert.strictEqual(par, true);
    assert.ok(parMs < 350, `parallel probe settles on the fast hit (${parMs}ms)`);
    // Losers finish on their own and land in the miss cache; no connection was torn down for them.
    await new Promise((r) => setTimeout(r, 600));
    assert.ok(pool.missCache.has(pool.providers[0], id) && pool.missCache.has(pool.providers[1], id),
      'late 430s still feed the per-provider miss cache');
    assert.ok(pool.providers[0].conns.every((c) => c.alive), 'slow providers keep their sockets');
    // All-miss: every provider answered → false, not "unreachable".
    assert.strictEqual(await pool.stat('nobody@nowhere', 'startup', { parallel: true, throwIfUnreachable: true }), false);
  } finally {
    pool.close();
    await Promise.all([slowA.close(), slowB.close(), fast.close()]);
  }
});

test('nntp: STAT treats only 430/423 as missing — a 5xx server fault is an error, never a dead-source verdict', async () => {
  const c = new NntpConnection({});
  c._cmd = async () => ({ status: '503 backend fault', body: null });
  await assert.rejects(() => c.stat('x@y'), (e) => e.code === '503');
  c._cmd = async () => ({ status: '430 no such article', body: null });
  assert.strictEqual(await c.stat('x@y'), false);
  c._cmd = async () => ({ status: '223 0 <x@y>', body: null });
  assert.strictEqual(await c.stat('x@y'), true);
});

test('nntp: late AUTH after a 502 is closed instead of joining the pool', () => {
  const pool = new ProviderPool({ host: 'x' }, 8);
  pool.conns.push({ alive: true, lastUsed: Date.now(), close() {} });
  pool.size = 1;
  pool.capHitAt = Date.now();
  let closed = 0;
  const extra = { close() { closed++; } };
  assert.strictEqual(pool._admitConn(extra), false);
  assert.strictEqual(pool.conns.length, 1);
  assert.strictEqual(closed, 1, 'the extra socket must be closed, not kept');
});

test('nntp pipelining: OFF by default — a second low-lane task waits for a free connection', async () => {
  const pool = new ProviderPool({}, 1);
  pool.conns.push({ alive: true, lastUsed: Date.now(), close() {} });
  let releaseFirst;
  const first = pool.run(() => new Promise((resolve) => { releaseFirst = resolve; }), 'readAhead');
  let secondRan = false;
  const second = pool.run(async () => { secondRan = true; }, 'readAhead');
  await new Promise((r) => setTimeout(r, 50));
  assert.strictEqual(secondRan, false, 'without the flag, one command per connection stands');
  releaseFirst();
  await Promise.all([first, second]);
  assert.strictEqual(secondRan, true);
});

test('nntp pipelining: low-lane work stacks up to depth on one socket; high lanes never share it', async () => {
  const pool = new ProviderPool({ pipelineDepth: 3 }, 1);
  pool.conns.push({ alive: true, lastUsed: Date.now(), close() {} });
  const release = [];
  const started = [];
  const hold = (name) => pool.run(() => new Promise((resolve) => { started.push(name); release.push(resolve); }), name.startsWith('ra') ? 'readAhead' : 'startup');
  const ra1 = hold('ra1');
  const ra2 = hold('ra2');
  const ra3 = hold('ra3');
  const ra4 = hold('ra4');
  const hi = hold('startup');
  await new Promise((r) => setTimeout(r, 50));
  // depth 3: ra1..ra3 stacked; ra4 over depth waits; startup NEVER stacks onto the low-lane socket.
  assert.deepStrictEqual(started, ['ra1', 'ra2', 'ra3'], 'exactly depth low-lane tasks share the socket; startup does not');
  release.splice(0).forEach((fn) => fn());
  await new Promise((r) => setTimeout(r, 50));
  // The freed socket goes to the QUEUED work by priority: startup first, then ra4 may stack again.
  assert.strictEqual(started[3], 'startup', 'the freed connection served the high lane before more read-ahead');
  release.splice(0).forEach((fn) => fn());
  await new Promise((r) => setTimeout(r, 50));
  assert.strictEqual(started[4], 'ra4', 'the remaining read-ahead ran once the high lane was served');
  release.splice(0).forEach((fn) => fn());
  await Promise.all([ra1, ra2, ra3, ra4, hi]);
});

test('nntp pipelining: two stacked BODYs on one real socket return byte-identical articles in order', async () => {
  const { articles } = makeRelease('Pipeline.Order.mkv', 128 * 1024, 64 * 1024); // 2 segments
  const ids = [...articles.keys()];
  const mock = createMockNntp({ articles });
  const port = await mock.listen();
  const serialPool = new NntpPool({ host: '127.0.0.1', port, tls: false }, 1);
  const expected = [await serialPool.body(ids[0], 'playback'), await serialPool.body(ids[1], 'playback')];
  serialPool.close();
  const pool = new NntpPool({ host: '127.0.0.1', port, tls: false, pipelineDepth: 2 }, 1);
  mock.trickleNext(4, 40); // slow FIRST body so the second genuinely queues behind it on the wire
  const [b0, b1] = await Promise.all([pool.body(ids[0], 'readAhead'), pool.body(ids[1], 'readAhead')]);
  assert.ok(b0.equals(expected[0]), 'first pipelined article is byte-identical to the serial fetch');
  assert.ok(b1.equals(expected[1]), 'second pipelined article is byte-identical to the serial fetch');
  assert.strictEqual(mock.connCount(), 2, 'serial pool + pipelined pool = two connections total; the stacked pair shared one');
  pool.close();
  await mock.close();
});

test('nntp pipelining: a stacked waiter survives a long healthy head transfer (timers re-arm on socket progress)', async () => {
  const { articles } = makeRelease('Pipeline.Stall.mkv', 128 * 1024, 64 * 1024); // 2 segments
  const ids = [...articles.keys()];
  const mock = createMockNntp({ articles });
  const port = await mock.listen();
  // 120ms stall window; the head BODY trickles ~420ms. The STACKED second command would blow its
  // send-time window if timers weren't re-armed for every queued waiter on inbound bytes.
  const pool = new NntpPool({ host: '127.0.0.1', port, tls: false, commandTimeoutMs: 120, pipelineDepth: 2 }, 1);
  mock.trickleNext(8, 60);
  const [b0, b1] = await Promise.all([pool.body(ids[0], 'readAhead'), pool.body(ids[1], 'readAhead')]);
  assert.ok(b0.length > 0 && b1.length > 0, 'both stacked transfers completed');
  assert.strictEqual(mock.connCount(), 1, 'one socket carried both — the stacked waiter was not stall-killed');
  pool.close();
  await mock.close();
});

test('vfs: read-ahead in flight when the reader aborts drains into the cache — a skip keeps its connections', async () => {
  const { data, articles, nzb } = makeRelease('DrainVfs.Test.mkv', 512 * 1024, 64 * 1024); // 8 segments
  const mock = createMockNntp({ articles, latencyMs: 150 });
  const port = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port, tls: false }, 3);
  const vf = new VirtualFile(pool, nzb, { readAhead: 4 });
  await vf.mount();
  const ac = new AbortController();
  const it = vf.read(0, vf.size, { signal: ac.signal });
  const first = await it.next(); // one chunk consumed — read-ahead for the next segments is now in flight
  assert.ok(first.value && first.value.length > 0);
  ac.abort(); // the "user skipped" moment
  await new Promise((r) => setTimeout(r, 600)); // let the in-flight articles drain
  assert.ok(vf.cache.size >= 2, `drained read-ahead landed in the cache (${vf.cache.size} segments)`);
  const got = [];
  for await (const c of vf.read(0, vf.size)) got.push(c);
  assert.ok(Buffer.concat(got).equals(data), 'byte-exact after the abort');
  assert.ok(mock.connCount() <= 3, `no reconnect churn — the pool never exceeded its size (${mock.connCount()} connects)`);
  pool.close();
  await mock.close();
});

// A reader can join a shared in-flight fetch whose previous (sole) consumer already aborted — the
// drain grace widens that window from milliseconds to seconds. The joined fetch dying with
// ABORT_ERR must NOT truncate the live reader's stream: it retries with a fresh fetch.
test('vfs: a live reader that joined an aborted, draining fetch retries instead of truncating', async () => {
  const { data, articles, nzb } = makeRelease('JoinAbort.Test.mkv', 128 * 1024, 64 * 1024); // 2 segments
  const mock = createMockNntp({ articles });
  const port = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port, tls: false, commandTimeoutMs: 2000 }, 2);
  const vf = new VirtualFile(pool, nzb, { readAhead: 0, abortDrainMs: 250 }); // short grace forces the kill
  await vf.mount();
  mock.trickleNext(40, 100); // segment 2's BODY dribbles ~4s — the grace will kill it first
  const acA = new AbortController();
  const readerA = (async () => {
    try { for await (const c of vf.read(0, vf.size, { signal: acA.signal })) void c; } catch {}
  })();
  await new Promise((r) => setTimeout(r, 150)); // A's segment-2 BODY is mid-trickle
  acA.abort();                                  // A leaves — the fetch drains, grace kill due in ~250ms
  await new Promise((r) => setTimeout(r, 100)); // inside the drain window
  const got = [];
  for await (const c of vf.read(0, vf.size)) got.push(c); // B joins the doomed fetch
  await readerA;
  assert.ok(Buffer.concat(got).equals(data), 'reader B retried the killed shared fetch and stayed byte-exact');
  pool.close();
  await mock.close();
});

// Multi-user fairness: the capacity contract says one saturating stream must never starve another
// user's first frame. Two streams flooding the pool with read-ahead may not delay a third user's
// startup beyond roughly "finish the in-flight article, then jump the queue" — if this regresses,
// startup latency degenerates to FIFO behind every queued read-ahead article.
test('vfs: two saturating streams cannot starve a third stream startup (multi-user fairness)', async () => {
  const relA = makeRelease('UserA.mkv', 16 * 64 * 1024, 64 * 1024, 'user-a.test');
  const relB = makeRelease('UserB.mkv', 16 * 64 * 1024, 64 * 1024, 'user-b.test');
  const relC = makeRelease('UserC.mkv', 2 * 64 * 1024, 64 * 1024, 'user-c.test');
  const articles = new Map([...relA.articles, ...relB.articles, ...relC.articles]);
  const RTT = 150;
  const mock = createMockNntp({ articles, latencyMs: RTT });
  const port = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port, tls: false }, 4);
  const vfA = new VirtualFile(pool, relA.nzb, { readAhead: 8 });
  const vfB = new VirtualFile(pool, relB.nzb, { readAhead: 8 });
  await Promise.all([vfA.mount(), vfB.mount()]);
  const collect = async (vf) => { const out = []; for await (const c of vf.read(0, vf.size)) out.push(c); return Buffer.concat(out); };
  const readA = collect(vfA);
  const readB = collect(vfB);
  await new Promise((r) => setTimeout(r, 100)); // both streams now saturate the pool + queue
  // User C presses play. Startup priority must jump every queued read-ahead article.
  const t0 = Date.now();
  const vfC = new VirtualFile(pool, relC.nzb);
  await vfC.mount();
  const itC = vfC.read(0, vfC.size, { priority: 'startup' });
  const firstC = await itC.next();
  const startupMs = Date.now() - t0;
  assert.ok(firstC.value && firstC.value.length > 0, 'user C got a first byte');
  // Priority path ≈ finish one in-flight article (≤1 RTT) + C's own fetch (1 RTT) + slack.
  // FIFO starvation behind ~2×8 queued read-ahead articles on 4 connections would be ≥ 4×RTT more.
  assert.ok(startupMs < RTT * 4, `user C startup stayed bounded under load (${startupMs}ms, RTT ${RTT}ms)`);
  const [gotA, gotB] = await Promise.all([readA, readB]);
  assert.ok(gotA.equals(relA.data) && gotB.equals(relB.data), 'the saturating streams still complete byte-exact');
  pool.close();
  await mock.close();
});

// Seek storm: five rapid skips in a row. Each skip's first byte must stay near one article fetch,
// and the pool must never lose a connection to the aborted read-ahead left behind by the previous
// skip (the pre-drain engine destroyed most of the pool here — the "gets laggy after skipping a
// few times" report).
test('vfs: a rapid seek storm keeps first-byte latency bounded and never churns connections', async () => {
  const rel = makeRelease('SeekStorm.Test.mkv', 16 * 64 * 1024, 64 * 1024);
  const RTT = 100;
  const mock = createMockNntp({ articles: rel.articles, latencyMs: RTT });
  const port = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port, tls: false }, 4);
  const vf = new VirtualFile(pool, rel.nzb, { readAhead: 4 });
  await vf.mount();
  const firstByteMs = [];
  for (const seg of [5, 11, 2, 14, 8]) {
    const ac = new AbortController();
    const t0 = Date.now();
    const it = vf.read(seg * 64 * 1024, vf.size, { priority: 'seek', signal: ac.signal });
    const first = await it.next();
    firstByteMs.push(Date.now() - t0);
    assert.ok(first.value && first.value.length > 0, `seek to segment ${seg} produced bytes`);
    ac.abort(); // the user immediately skips again
  }
  for (const ms of firstByteMs) {
    assert.ok(ms < RTT * 6, `every skip stayed responsive (${firstByteMs.join(', ')}ms)`);
  }
  assert.ok(mock.connCount() <= 4, `no reconnect churn across the storm (${mock.connCount()} connects for a pool of 4)`);
  pool.close();
  await mock.close();
});

test('vfs: after a seek, the new reader keeps reading ahead when the old request\'s cancel lands late', async () => {
  // Shield, The Rookie 28:05: ExoPlayer opened the new Range before the server saw the old socket
  // close. That close bumped the mount's read-ahead epoch AFTER the new reader captured it, so the
  // new reader never read ahead again: one article at a time, and a 30s freeze until the watchdog.
  const rel = makeRelease('LateCancel.Test.mkv', 20 * 64 * 1024, 64 * 1024);
  const mock = createMockNntp({ articles: rel.articles, latencyMs: 40 });
  const port = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port, tls: false }, 4);
  const vf = new VirtualFile(pool, rel.nzb, { readAhead: 4 });
  await vf.mount();
  const ac = new AbortController();
  const it = vf.read(5 * 64 * 1024, vf.size, { priority: 'seek', signal: ac.signal });
  assert.ok((await it.next()).value, 'the seek produced its first piece');
  vf.cancelReadAhead(); // the OLD request's close, handled after the new one began
  for (let k = 0; k < 3; k++) assert.ok((await it.next()).value, `piece ${6 + k} arrived`);
  await new Promise((r) => setTimeout(r, 60));
  const asked = [11, 12].map((n) => mock.bodyCount(`seg${n}@triboon.test`));
  assert.ok(asked.some((n) => n > 0), `the live reader went back to reading ahead (pieces 11/12 requested: ${asked.join(',')})`);
  ac.abort();
  pool.close();
  await mock.close();
});

test('vfs: a stray cancel on a live reader\'s piece is fetched again, not ended short', async () => {
  // A pipelined line draining (or a shared fetch whose other readers left) rejects with ABORT_ERR
  // while THIS request is still open. read() used to return quietly: the HTTP body ended short of
  // its Content-Length and the player waited 30s for bytes that never came.
  const rel = makeRelease('StrayAbort.Test.mkv', 6 * 64 * 1024, 64 * 1024);
  const real = rel.articles;
  // Piece 3 is already on its way as read-ahead (slow) when the player needs it, so the player
  // takes the "boost" path: a fast re-fetch raced against the read-ahead copy. The fast copy dies
  // with a cancel the player never asked for; the read-ahead copy still lands a moment later.
  let strayLeft = 1;
  const fakePool = {
    body(msgId, priority) {
      const id = String(msgId).replace(/[<>]/g, '');
      const raw = real.get(id);
      if (!raw) return Promise.reject(Object.assign(new Error('430'), { code: '430' }));
      if (id === 'seg3@triboon.test' && priority === 'readAhead') return new Promise((r) => setTimeout(() => r(raw), 120));
      if (id === 'seg3@triboon.test' && strayLeft > 0) {
        strayLeft--;
        return Promise.reject(Object.assign(new Error('aborted'), { code: 'ABORT_ERR', name: 'AbortError' }));
      }
      return Promise.resolve(raw);
    },
  };
  const vf = new VirtualFile(fakePool, rel.nzb, { readAhead: 2 });
  await vf.mount();
  const ac = new AbortController();
  const parts = [];
  for await (const chunk of vf.read(0, vf.size, { priority: 'playback', signal: ac.signal })) parts.push(chunk);
  const got = Buffer.concat(parts);
  assert.strictEqual(got.length, vf.size, 'every byte arrived; the stream was not cut short');
  assert.ok(got.equals(rel.data), 'and they are the right bytes');
  assert.strictEqual(strayLeft, 0, 'the stray cancel really happened');
});

// B06B-03 (E2-1): when the player's fast copy fails, the boost fallback took the lower-priority
// copy even when that copy starts LATER in the piece: the player got bytes from S served as if
// they started at F (right length, wrong bytes, nothing logged).
test('vfs: a failed boost never serves a lower-priority tail that starts later in the piece', async () => {
  const P = 64 * 1024;
  for (const fastFails of [true, false]) {
    const rel = makeRelease('BoostTail.Test.mkv', 6 * P, P);
    let failLeft = fastFails ? 1 : 0;
    const fakePool = {
      body(msgId, priority) {
        const id = String(msgId).replace(/[<>]/g, '');
        const raw = rel.articles.get(id);
        if (!raw) return Promise.reject(Object.assign(new Error('430'), { code: '430' }));
        if (id === 'seg4@triboon.test' && priority === 'background') return new Promise((r) => setTimeout(() => r(raw), 150));
        if (id === 'seg4@triboon.test' && priority === 'playback' && failLeft > 0) {
          failLeft--;
          return new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error('NNTP command timed out'), { code: 'NNTP_STALL' })), 20));
        }
        return Promise.resolve(raw);
      },
    };
    const vf = new VirtualFile(fakePool, rel.nzb, { readAhead: 0 });
    await vf.mount();
    const collect = async (start, end, priority) => {
      const out = [];
      for await (const c of vf.read(start, end, { priority })) out.push(c);
      return Buffer.concat(out);
    };
    // A low-priority reader (moviehash tail, byte check, warm-up) is fetching piece 3 from +40000.
    const low = collect(3 * P + 40000, 4 * P, 'background');
    await new Promise((r) => setTimeout(r, 10));
    const player = await collect(3 * P + 10000, 4 * P, 'playback');
    assert.ok(player.equals(rel.data.subarray(3 * P + 10000, 4 * P)), `fastFails=${fastFails}: the player gets the bytes from its own start`);
    assert.ok((await low).equals(rel.data.subarray(3 * P + 40000, 4 * P)), `fastFails=${fastFails}: the low reader still gets its bytes`);
    if (fastFails) assert.strictEqual(failLeft, 0, 'the fast copy really failed');
  }
  // Unit rule: a buffer tagged as starting after `from` is never sliced from 0.
  const { _sliceStartFor, _markStart } = require('../server/vfs');
  const tail = _markStart(Buffer.alloc(10), 40000);
  assert.strictEqual(_sliceStartFor(tail, 10000, false), -1);
  assert.strictEqual(_sliceStartFor(tail, 40005, false), 5);
  assert.strictEqual(_sliceStartFor(Buffer.alloc(10), 3, true), 3, 'untagged buffers keep the old rule');
});

test('nntp: a BODY reply that names a different article drops the out-of-step line instead of returning it', async () => {
  // Shield on 3.4.0: blocky picture + a jump ahead on two different releases. A reply for article A
  // handed to the request for article B is a valid article with a good CRC — just the wrong one.
  const conn = new NntpConnection({ host: '127.0.0.1', port: 1, tls: false });
  let destroyed = false;
  conn.sock = { destroy() { destroyed = true; }, end() {} };
  conn.alive = true;
  conn._cmd = async () => ({ status: '222 0 <seg9@triboon.test>', body: Buffer.from('x') });
  await assert.rejects(() => conn.body('seg4@triboon.test'), (e) => e.code === 'NNTP_DESYNC');
  assert.strictEqual(conn.alive, false, 'the line is no longer used');
  assert.ok(destroyed, 'and its socket is closed');
  const ok = new NntpConnection({ host: '127.0.0.1', port: 1, tls: false });
  ok._cmd = async () => ({ status: '222 0 <seg4@triboon.test>', body: Buffer.from('y') });
  assert.strictEqual(String(await ok.body('<seg4@triboon.test>')), 'y', 'a reply that names the right article is returned');
  const bare = new NntpConnection({ host: '127.0.0.1', port: 1, tls: false });
  bare._cmd = async () => ({ status: '222 body follows', body: Buffer.from('z') });
  assert.strictEqual(String(await bare.body('seg4@triboon.test')), 'z', 'a server that does not echo the id is trusted as before');
});

// B06A-01 (N1-1): one unasked status line on an idle line used to be kept and handed to the next
// command, so every later STAT got the answer of the STAT before it ("present" and "missing" swap).
test('nntp: an unasked line on an idle connection drops the line instead of shifting later STAT answers', async () => {
  const articles = new Map([['here@unasked', Buffer.from('x')]]);
  for (const parser of ['chunked', 'legacy']) {
    const old = process.env.TRIBOON_NNTP_PARSER;
    if (parser === 'legacy') process.env.TRIBOON_NNTP_PARSER = 'legacy'; else delete process.env.TRIBOON_NNTP_PARSER;
    const mock = createMockNntp({ articles });
    const port = await mock.listen();
    const conn = new NntpConnection({ host: '127.0.0.1', port, tls: false });
    try {
      await conn.connect();
      assert.strictEqual(await conn.stat('here@unasked'), true, `${parser}: precondition`);
      mock.sendUnasked('200 hello');
      // Wait for the stray line to arrive (Linux loopback can take ~40 ms), not a fixed time.
      for (let i = 0; i < 200 && conn.alive; i++) await new Promise((r) => setTimeout(r, 10));
      assert.strictEqual(conn.alive, false, `${parser}: the out-of-step line is no longer used`);
      let missing = null; let present = null;
      try { missing = await conn.stat('gone@unasked'); } catch (e) { missing = e; }
      try { present = await conn.stat('here@unasked'); } catch (e) { present = e; }
      assert.notStrictEqual(missing, true, `${parser}: a missing article never reads as present`);
      assert.notStrictEqual(present, false, `${parser}: a present article never reads as missing`);
      for (const r of [missing, present]) {
        if (r instanceof Error) assert.ok(!/^\d{3}$/.test(String(r.code || '')), `${parser}: a dropped line is not an NNTP answer (${r.code})`);
      }
      const fresh = new NntpConnection({ host: '127.0.0.1', port, tls: false });
      await fresh.connect();
      assert.strictEqual(await fresh.stat('gone@unasked'), false);
      assert.strictEqual(await fresh.stat('here@unasked'), true);
      fresh.close();
    } finally {
      if (old === undefined) delete process.env.TRIBOON_NNTP_PARSER; else process.env.TRIBOON_NNTP_PARSER = old;
      try { conn.close(); } catch {}
      await mock.close();
    }
  }
});

test('nntp: pool STAT verdicts stay right after an unasked line on an idle connection', async () => {
  const articles = new Map([['here@unasked', Buffer.from('x')]]);
  const mock = createMockNntp({ articles });
  const port = await mock.listen();
  const pool = new NntpPool([{ host: '127.0.0.1', port, tls: false }], 1);
  try {
    assert.strictEqual(await pool.stat('here@unasked'), true, 'precondition: the line is open and idle');
    const line = pool.providers[0].conns[0];
    mock.sendUnasked('200 hello');
    // Wait for the stray line to reach the idle line (Linux loopback can take ~40 ms), not a fixed time.
    for (let i = 0; i < 200 && line.alive; i++) await new Promise((r) => setTimeout(r, 10));
    assert.strictEqual(line.alive, false, 'the idle line that heard the unasked line is dropped');
    assert.strictEqual(await pool.stat('gone@unasked'), false);
    assert.strictEqual(await pool.stat('here@unasked'), true);
    assert.strictEqual(pool.missCache.has(pool.providers[0], 'here@unasked'), false, 'a present article is never remembered as missing');
  } finally {
    pool.close();
    await mock.close();
  }
});

// The same stray line can also land just AFTER the client sent its next STAT: Linux loopback holds
// a small second write ~40 ms for the ACK, and a real network can do the same on any system. That
// STAT then read the stray "200" as its answer (an error, line kept), and its real 430 answered
// the STAT after it: a present article read as missing.
test('nntp: an unasked line that lands after the next STAT drops the line instead of shifting later answers', async () => {
  const articles = new Map([['here@unasked', Buffer.from('x')]]);
  for (const parser of ['chunked', 'legacy']) {
    for (const stray of ['200 hello', '223 0 <other@unasked>']) {
      const tag = `${parser} / "${stray}"`;
      const old = process.env.TRIBOON_NNTP_PARSER;
      if (parser === 'legacy') process.env.TRIBOON_NNTP_PARSER = 'legacy'; else delete process.env.TRIBOON_NNTP_PARSER;
      const mock = createMockNntp({ articles });
      const port = await mock.listen();
      const conn = new NntpConnection({ host: '127.0.0.1', port, tls: false, commandTimeoutMs: 2000 });
      try {
        await conn.connect();
        assert.strictEqual(await conn.stat('here@unasked'), true, `${tag}: precondition`);
        mock.unaskedOnNextStat(stray);
        let missing = null; let present = null;
        try { missing = await conn.stat('gone@unasked'); } catch (e) { missing = e; }
        assert.ok(missing instanceof Error && missing.code === 'NNTP_DESYNC', `${tag}: the STAT that read the stray line reports the line out of step (${missing && (missing.code || missing)})`);
        assert.strictEqual(conn.alive, false, `${tag}: the out-of-step line is no longer used`);
        try { present = await conn.stat('here@unasked'); } catch (e) { present = e; }
        assert.notStrictEqual(present, false, `${tag}: a present article never reads as missing`);
        if (present instanceof Error) assert.ok(!/^\d{3}$/.test(String(present.code || '')), `${tag}: a dropped line is not an NNTP answer (${present.code})`);
      } finally {
        if (old === undefined) delete process.env.TRIBOON_NNTP_PARSER; else process.env.TRIBOON_NNTP_PARSER = old;
        try { conn.close(); } catch {}
        await mock.close();
      }
    }
  }
});

test('nntp: pool STAT verdicts stay right when an unasked line lands after the next STAT', async () => {
  const articles = new Map([['here@unasked', Buffer.from('x')]]);
  const mock = createMockNntp({ articles });
  const port = await mock.listen();
  const pool = new NntpPool([{ host: '127.0.0.1', port, tls: false, commandTimeoutMs: 2000 }], 1);
  const within = (p, what) => {
    let t;
    return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${what}: no verdict within 5s`)), 5000); })])
      .finally(() => clearTimeout(t));
  };
  try {
    assert.strictEqual(await within(pool.stat('here@unasked'), 'precondition'), true, 'precondition: the line is open and idle');
    mock.unaskedOnNextStat('200 hello');
    assert.strictEqual(await within(pool.stat('gone@unasked'), 'missing article'), false);
    assert.strictEqual(await within(pool.stat('here@unasked'), 'present article'), true, 'a present article never reads as missing');
    assert.strictEqual(pool.missCache.has(pool.providers[0], 'here@unasked'), false, 'a present article is never remembered as missing');
  } finally {
    pool.close();
    await mock.close();
  }
});

test('nntp: a 2xx reply to STAT other than 223 drops the line; 430 and error replies behave as before', async () => {
  const conn = new NntpConnection({ host: '127.0.0.1', port: 1, tls: false });
  let destroyed = false;
  conn.sock = { destroy() { destroyed = true; }, end() {} };
  conn.alive = true;
  conn._cmd = async () => ({ status: '200 hello' });
  await assert.rejects(() => conn.stat('want@x'), (e) => e.code === 'NNTP_DESYNC');
  assert.strictEqual(conn.alive, false, 'the out-of-step line is no longer used');
  assert.ok(destroyed, 'and its socket is closed');
  const miss = new NntpConnection({ host: '127.0.0.1', port: 1, tls: false });
  miss._cmd = async () => ({ status: '430 no such article' });
  assert.strictEqual(await miss.stat('want@x'), false, 'a real 430 is still "missing"');
  const fault = new NntpConnection({ host: '127.0.0.1', port: 1, tls: false });
  fault.sock = { destroy() { throw new Error('a server error reply must not close the line'); }, end() {} };
  fault.alive = true;
  fault._cmd = async () => ({ status: '503 program fault' });
  await assert.rejects(() => fault.stat('want@x'), (e) => e.code === '503');
  assert.strictEqual(fault.alive, true, 'a 5xx reply is the server\'s answer and keeps the line, as before');
});

test('nntp: a STAT reply that names a different article drops the line; a reply without an id is trusted', async () => {
  const conn = new NntpConnection({ host: '127.0.0.1', port: 1, tls: false });
  let destroyed = false;
  conn.sock = { destroy() { destroyed = true; }, end() {} };
  conn.alive = true;
  conn._cmd = async () => ({ status: '223 0 <other@x>' });
  await assert.rejects(() => conn.stat('want@x'), (e) => e.code === 'NNTP_DESYNC');
  assert.strictEqual(conn.alive, false, 'the out-of-step line is no longer used');
  assert.ok(destroyed, 'and its socket is closed');
  const same = new NntpConnection({ host: '127.0.0.1', port: 1, tls: false });
  same._cmd = async () => ({ status: '223 0 <want@x>' });
  assert.strictEqual(await same.stat('<want@x>'), true);
  const bare = new NntpConnection({ host: '127.0.0.1', port: 1, tls: false });
  bare._cmd = async () => ({ status: '223' });
  assert.strictEqual(await bare.stat('want@x'), true, 'some providers leave the id out');
  // A 2xx other than 222 in reply to BODY is a STAT answer read by the wrong waiter.
  const body = new NntpConnection({ host: '127.0.0.1', port: 1, tls: false });
  let bodyDestroyed = false;
  body.sock = { destroy() { bodyDestroyed = true; }, end() {} };
  body.alive = true;
  body._cmd = async () => ({ status: '223 0 <want@x>', body: null });
  await assert.rejects(() => body.body('want@x'), (e) => e.code === 'NNTP_DESYNC');
  assert.strictEqual(body.alive, false);
  assert.ok(bodyDestroyed);
});

test('vfs: an NZB missing one article entry never feeds the player shifted bytes; the release is marked dead', async () => {
  // Shield, FLUX 1080p: +95 s audio jump at 31:29, then "Invalid integer size" at 34:00 on every
  // retry. Offsets map to articles by grid; a gap in the NZB's list shifts every later article.
  const part = 64 * 1024;
  const rel = makeRelease('NzbGap.Test.mkv', 8 * part, part);
  const gapNzb = rel.nzb.replace(/\s*<segment bytes="\d+" number="5">seg5@triboon\.test<\/segment>/, '');
  assert.notStrictEqual(gapNzb, rel.nzb, 'precondition: article 5 removed from the NZB');
  const fakePool = {
    body(msgId) {
      const raw = rel.articles.get(String(msgId).replace(/[<>]/g, ''));
      return raw ? Promise.resolve(raw) : Promise.reject(Object.assign(new Error('430'), { code: '430' }));
    },
  };
  const vf = new VirtualFile(fakePool, gapNzb, { readAhead: 0 });
  await vf.mount();
  const head = [];
  for await (const c of vf.read(0, 4 * part, { priority: 'playback' })) head.push(c);
  assert.ok(Buffer.concat(head).equals(rel.data.subarray(0, 4 * part)), 'the pieces before the gap read correctly');
  // Slot 4 now holds article 6 (file bytes from 5*part). It must not be served as slot 4.
  const got = [];
  await assert.rejects(async () => {
    for await (const c of vf.read(4 * part + 100, 5 * part, { priority: 'seek' })) got.push(c);
  }, (e) => e && e.code === 'MISPLACED');
  assert.strictEqual(got.length, 0, 'no shifted bytes were handed to the player');
  assert.ok(vf.deadPieceCount() > 0, 'the release is marked dead so the player switches release');
});

test('vfs: a tail fetch that lands after the whole piece was cached still returns the right bytes', async () => {
  // Shield 10:02: the player got bytes from the wrong offset (MKV element size 335 MB,
  // ArrayIndexOutOfBounds, PARSING_CONTAINER_MALFORMED). read() chose its slice start by "is the
  // piece in the cache now?" after awaiting a TAIL fetch; read-ahead had cached the WHOLE piece
  // meanwhile, so the head was skipped twice.
  const part = 64 * 1024;
  const rel = makeRelease('TailRace.Test.mkv', 6 * part, part);
  let calls = 0;
  const fakePool = {
    body(msgId) {
      const id = String(msgId).replace(/[<>]/g, '');
      const raw = rel.articles.get(id);
      if (!raw) return Promise.reject(Object.assign(new Error('430'), { code: '430' }));
      if (id !== 'seg3@triboon.test') return Promise.resolve(raw);
      calls++;
      // first request (the tail) is slow, the second (the whole piece) lands first
      return new Promise((r) => setTimeout(() => r(raw), calls === 1 ? 120 : 10));
    },
  };
  const vf = new VirtualFile(fakePool, rel.nzb, { readAhead: 0 });
  await vf.mount();
  const from = 2 * part + 1000;
  const a = vf.read(from, from + 4096, { priority: 'seek' });
  const aFirst = a.next();
  await new Promise((r) => setTimeout(r, 5));
  const b = vf.read(2 * part, 2 * part + 10, { priority: 'playback' });
  await b.next(); // the whole piece is now in the cache
  const got = (await aFirst).value;
  assert.ok(got && got.length > 0, 'the tail reader got bytes');
  assert.ok(Buffer.from(got).equals(rel.data.subarray(from, from + got.length)),
    'they are the bytes at the requested offset, not 1000 bytes further on');
  assert.strictEqual(calls, 2, 'precondition: a tail fetch and a whole-piece fetch both ran');
});

test('nntp: a requeued piece that the player then cancels leaves the queue and settles', async () => {
  // A line dropped mid-article; _launch puts the piece back but had already removed its cancel
  // listener. The seek then cancelled it: with viewer shares on, the pickers skip aborted entries
  // without removing them, so it sat in "waiting" forever and a reader that joined it hung.
  const pool = new ProviderPool({}, 1);
  const ac = new AbortController();
  let settled = null;
  const task = { fn: () => Promise.resolve(), resolve: () => { settled = 'resolved'; }, reject: (e) => { settled = e && e.code; }, priority: 'seek', signal: ac.signal, at: Date.now(), viewer: '' };
  pool._requeue(task);
  assert.strictEqual(pool.queue.length, 1);
  ac.abort();
  assert.strictEqual(pool.queue.length, 0, 'the cancel removed it from the queue');
  assert.strictEqual(settled, 'ABORT_ERR', 'and its promise settled');
  // Belt and braces: an aborted entry with no listener at all is swept on the next dispatch pass.
  const ac2 = new AbortController();
  let settled2 = null;
  pool.queue.push({ fn: () => Promise.resolve(), resolve: () => {}, reject: (e) => { settled2 = e && e.code; }, priority: 'seek', signal: ac2.signal, at: Date.now(), viewer: '' });
  ac2.abort();
  pool._purgeAborted();
  assert.strictEqual(pool.queue.length, 0);
  assert.strictEqual(settled2, 'ABORT_ERR');
  pool.close();
});

test('nntp: a fully stalled provider fails within the timeout budget instead of hanging', async () => {
  const { articles, nzb } = makeRelease('Dead.Test.mkv', 128 * 1024, 64 * 1024);
  const mock = createMockNntp({ articles });
  const port = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port, tls: false, commandTimeoutMs: 200 }, 2);

  mock.stallNext(99); // provider answers NOTHING from here on
  const vf = new VirtualFile(pool, nzb);
  const t0 = Date.now();
  await assert.rejects(() => vf.mount(), /timeout/i);
  assert.ok(Date.now() - t0 < 3000, 'failed fast (one timeout + one retry), not forever');

  pool.close();
  await mock.close();
});

// B04-01 (S3-1): the admin speed test logs out a kept pool's idle lines first. A provider that
// never answers QUIT and never closes must not hang that release, and a line with a command in
// flight is never touched.
test('nntp: releaseIdle logs out idle lines within its grace even when the provider never closes them', async () => {
  const net = require('net');
  const held = new Set();
  const silent = net.createServer({ allowHalfOpen: true }, (sock) => {
    held.add(sock); sock.on('close', () => held.delete(sock)); sock.on('error', () => {});
    sock.write('200 silent ready\r\n'); // then never answers anything, QUIT included, and never closes
  });
  await new Promise((r) => silent.listen(0, '127.0.0.1', r));
  const pool = new NntpPool({ host: '127.0.0.1', port: silent.address().port, tls: false, commandTimeoutMs: 200 }, 3);
  const pp = pool.providers[0];
  try {
    pp.warm(3);
    for (let i = 0; i < 200 && pp.conns.length < 3; i++) await new Promise((r) => setTimeout(r, 10));
    assert.strictEqual(pp.conns.length, 3, 'three idle logged-in lines');
    const lines = pp.conns.slice();
    const t0 = Date.now();
    const released = await pp.releaseIdle({ graceMs: 150 });
    assert.strictEqual(released, 3, 'all three idle lines released');
    assert.ok(Date.now() - t0 < 1500, `bounded by the grace, not by the provider (${Date.now() - t0}ms)`);
    assert.strictEqual(pp.conns.length, 0, 'the pool no longer lists them');
    assert.ok(lines.every((c) => c.alive === false && c.sock.destroyed), 'each socket is really gone on our side');
    assert.strictEqual(pool.providers[0].closed, false, 'the pool itself stays open');
  } finally {
    pool.close();
    for (const s of held) s.destroy();
    await new Promise((r) => silent.close(r));
  }
});

test('nntp: releaseIdle never touches a line with a command in flight, and the pool dials again after it', async () => {
  const { articles } = makeRelease('ReleaseIdle.mkv', 64 * 1024, 64 * 1024);
  const mock = createMockNntp({ articles });
  const port = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port, tls: false, commandTimeoutMs: 200 }, 2);
  const pp = pool.providers[0];
  const msgId = [...articles.keys()][0];
  try {
    mock.stallNext(1); // this command never gets an answer: the line stays busy until its timeout
    const stalled = pool.body(msgId, 'background').catch((e) => e);
    for (let i = 0; i < 200 && !pp.busy.size; i++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(pp.busy.size >= 1, 'a command is in flight');
    const busyLines = pp.conns.slice();
    assert.strictEqual(await pp.releaseIdle({ graceMs: 50 }), 0, 'nothing is released while the account is in use');
    assert.ok(busyLines.every((c) => pp.conns.includes(c) && c.alive), 'the busy line is untouched');
    await stalled; // ends by the inactivity timeout or its one retry, not by the release
    for (let i = 0; i < 200 && (pp.busy.size || pp.queue.length || pp.connecting); i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(await pp.releaseIdle({ graceMs: 200 }) >= 1, 'once idle, the lines are released');
    assert.strictEqual(pp.conns.length, 0);
    const body = await pool.body(msgId, 'background');
    assert.ok(body && body.length > 0, 'the next read dials a new line and works');
  } finally {
    pool.close();
    await mock.close();
  }
});

// Review R6 (B04-01): in a quiet window after a 480 burst the pool keeps its signed-in lines on
// purpose (a new login would be refused). The speed test's release must not log them out.
test('nntp: releaseIdle keeps every line while the account refuses new logins', async () => {
  const { articles } = makeRelease('QuietRelease.mkv', 64 * 1024, 64 * 1024);
  const mock = createMockNntp({ articles });
  const port = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port, tls: false, commandTimeoutMs: 500 }, 3);
  const pp = pool.providers[0];
  try {
    pp.warm(3);
    for (let i = 0; i < 200 && pp.conns.length < 3; i++) await new Promise((r) => setTimeout(r, 10));
    assert.strictEqual(pp.conns.length, 3, 'three idle logged-in lines');
    const lines = pp.conns.slice();
    pp.authCapped = true;
    pp.capHitAt = Date.now();
    assert.strictEqual(pp.refusingNewLogins(), true, 'precondition: quiet window');
    assert.strictEqual(await pp.releaseIdle({ graceMs: 50 }), 0, 'nothing is released in a quiet window');
    assert.ok(lines.every((c) => pp.conns.includes(c) && c.alive), 'every kept line stays signed in');
  } finally {
    pool.close();
    await mock.close();
  }
});

test('nntp: read-ahead never takes the last connection — the active player always gets one (no head-of-line stall)', async () => {
  // Regression for "plays fine, then buffers every couple minutes": read-ahead (up to
  // maxConnPerStream segments) used to be able to occupy EVERY connection, so the next-needed
  // PLAYBACK segment had to wait for a read-ahead fetch to finish to get a socket — a multi-second
  // head-of-line stall once the startup/seek burst buffer drained.
  const { articles } = makeRelease('Reserve.Test.mkv', 512 * 1024, 64 * 1024); // 8 segments
  const ids = [...articles.keys()];
  const RTT = 400;
  const mock = createMockNntp({ articles, latencyMs: RTT }); // each BODY answers after ~400ms
  const port = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port, tls: false }, 3); // size 3 -> reserve 1
  pool.warm(3);
  await new Promise((r) => setTimeout(r, RTT + 150)); // let all 3 connections establish

  // Saturate with read-ahead. With the reserve, only 2 occupy connections; 1 is held free.
  const ra = [pool.body(ids[0], 'readAhead'), pool.body(ids[1], 'readAhead'), pool.body(ids[2], 'readAhead')];
  await new Promise((r) => setTimeout(r, 80)); // let 2 dispatch + the 3rd queue behind the reserve

  // The player needs its next segment NOW. It must land on the reserved connection immediately,
  // not queue behind an in-flight read-ahead fetch (which would take ~2× RTT).
  const t0 = Date.now();
  await pool.body(ids[3], 'playback');
  const playbackMs = Date.now() - t0;
  assert.ok(playbackMs < RTT + 200, `playback got a reserved connection (~1 RTT): ${playbackMs}ms (a head-of-line stall would be ~${2 * RTT}ms)`);

  await Promise.all(ra); // read-ahead still completes — the reserve doesn't starve it
  pool.close();
  await mock.close();
});

test('nntp: each watcher keeps 4 lines the others cannot use', async () => {
  // The house-wide spare is 2 lines. Once those are taken, the next person's
  // piece waits for someone else's in-flight download. That wait is the spin.
  const articles = new Map();
  for (let i = 0; i < 16; i++) articles.set(`share${i}@reserve`, Buffer.from(`part-${i}\r\n`));
  const ids = [...articles.keys()];
  const RTT = 700;
  const mock = createMockNntp({ articles, latencyMs: RTT });
  const port = await mock.listen();
  try {
    const shared = new NntpPool({ host: '127.0.0.1', port, tls: false }, 40);
    shared.setPlaybackOpenCap(8);
    const ra = ids.slice(0, 8).map((id) => shared.body(id, 'readAhead', { viewer: 'A' }));
    const filled = Date.now() + 3000;
    while (Date.now() < filled && shared.stats().inUse < 4) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const sharedTimes = [];
    await Promise.all(ids.slice(8, 12).map(async (id, n) => {
      const t0 = Date.now();
      await shared.body(id, 'playback', { viewer: ['B', 'C', 'D', 'E'][n] });
      sharedTimes.push(Date.now() - t0);
    }));
    assert.ok(sharedTimes.filter((ms) => ms < RTT + 300).length >= 1, `someone got a spare line (${sharedTimes.join(', ')})`);
    assert.ok(sharedTimes.some((ms) => ms > RTT + 500), `someone waited on the other download (${sharedTimes.join(', ')})`);
    await Promise.all(ra);
    shared.close();

    const reserved = new NntpPool({ host: '127.0.0.1', port, tls: false }, 40);
    reserved.setViewerShares([
      { id: 'A', lines: 8 },
      { id: 'B', lines: 4 },
      { id: 'C', lines: 4 },
      { id: 'D', lines: 4 },
      { id: 'E', lines: 4 },
    ]);
    reserved.setPlaybackOpenCap(24);
    const until = Date.now() + 4000;
    while (Date.now() < until && reserved.stats().open < 20) {
      await new Promise((r) => setTimeout(r, 40));
    }
    const ahead = ids.slice(0, 8).map((id) => reserved.body(id, 'readAhead', { viewer: 'A' }));
    await new Promise((r) => setTimeout(r, 150));
    const busyOwners = new Set();
    for (const p of reserved.providers) {
      for (const c of p.conns) {
        if (p.busy.has(c) && c.owner && c.owner !== 'A') busyOwners.add(c.owner);
      }
    }
    assert.equal(busyOwners.size, 0, `read-ahead sat on someone else's line (${[...busyOwners].join(', ')})`);
    const ownTimes = [];
    await Promise.all(['B', 'C', 'D', 'E'].map(async (who, n) => {
      const t0 = Date.now();
      await reserved.body(ids[8 + n], 'playback', { viewer: who });
      ownTimes.push(Date.now() - t0);
    }));
    for (const ms of ownTimes) {
      assert.ok(ms < RTT + 400, `reserved line was one fetch, not a wait (${ownTimes.join(', ')})`);
    }
    await Promise.all(ahead);
    reserved.close();
  } finally {
    await mock.close();
  }
});

test('nntp: auto-expand adds lines above the reserved 4 and does not give them away', async () => {
  const articles = new Map();
  for (let i = 0; i < 8; i++) articles.set(`grow${i}@reserve`, Buffer.from(`part-${i}\r\n`));
  const ids = [...articles.keys()];
  const RTT = 400;
  const mock = createMockNntp({ articles, latencyMs: RTT });
  const port = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port, tls: false }, 40);
  pool.setViewerShares([{ id: 'A', lines: 4 }, { id: 'B', lines: 4 }]);
  pool.setPlaybackOpenCap(8);
  try {
    const until = Date.now() + 3000;
    while (Date.now() < until && pool.stats().open < 8) {
      await new Promise((r) => setTimeout(r, 40));
    }
    const ahead = ids.slice(0, 4).map((id) => pool.body(id, 'readAhead', { viewer: 'A' }));
    await new Promise((r) => setTimeout(r, 200));
    // Owner-approved 2026-10-04: a share of exactly 4 may read ahead on its own reserved lines,
    // but 2 always stay free for the picture (Unraid Lanterns stalled with read-ahead locked out).
    const aBusy = pool.providers.reduce((n, p) => n + p.conns.filter((c) => p.busy.has(c) && c.owner === 'A').length, 0);
    assert.ok(aBusy >= 1 && aBusy <= 2, `read-ahead uses at most 2 of A's reserved 4 (${aBusy})`);
    const bBusy = pool.providers.reduce((n, p) => n + p.conns.filter((c) => p.busy.has(c) && c.owner === 'B').length, 0);
    assert.equal(bBusy, 0, "A's read-ahead never touches B's reserved lines");
    const tPic = Date.now();
    await pool.body(ids[5], 'playback', { viewer: 'A' });
    assert.ok(Date.now() - tPic < RTT + 250, `A's own picture piece still found a free line (${Date.now() - tPic}ms)`);
    pool.setViewerShares([{ id: 'A', lines: 8 }, { id: 'B', lines: 4 }]);
    pool.setPlaybackOpenCap(12);
    const grew = Date.now() + 3000;
    while (Date.now() < grew && pool.stats().inUse < 1) {
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.ok(pool.stats().inUse >= 1, 'auto-expand let read-ahead use the extra lines');
    const t0 = Date.now();
    await pool.body(ids[4], 'playback', { viewer: 'B' });
    const ms = Date.now() - t0;
    assert.ok(ms < RTT + 250, `B still had a free line after A grew (${ms}ms)`);
    let aOwned = 0;
    for (const p of pool.providers) {
      for (const c of p.conns) if (c.owner === 'A') aOwned++;
    }
    assert.ok(aOwned <= 8, `A stayed inside the expanded share (${aOwned})`);
    await Promise.all(ahead);
  } finally {
    pool.close();
    await mock.close();
  }
});

test('nntp: an idle line on another account does not stop the picture borrowing this account\'s line', () => {
  // Onn 2026-10-04: "piece took 56s — easynews 0/1 busy (4 waiting); eweka 0/1 busy (7 waiting)".
  // Each account's only line was held by an ended session, and the viewer's own idle line was on
  // a different account, which cannot run work queued here.
  const pool = new NntpPool([
    { host: '127.0.0.1', port: 1, tls: false },
    { host: '127.0.0.2', port: 1, tls: false },
  ], 4);
  const [easynews, eweka] = pool.providers;
  const fake = (owner) => ({ alive: true, owner, hold: true, close() { this.alive = false; } });
  try {
    pool._viewerShares = new Map([['me', 4], ['old', 4]]);
    const othersLine = fake('old');
    const myIdleElsewhere = fake('me');
    easynews.conns = [othersLine];
    eweka.conns = [myIdleElsewhere];
    const piece = { viewer: 'me', priority: 'playback' };
    assert.strictEqual(pool.viewerTaskMayUse(easynews, othersLine, piece), true,
      'the picture may borrow an idle line when my own free line is on another account');
    const myIdleHere = fake('me');
    easynews.conns = [othersLine, myIdleHere];
    assert.strictEqual(pool.viewerTaskMayUse(easynews, othersLine, piece), false,
      'with my own free line on this account, I use it instead of borrowing');
    assert.strictEqual(pool.viewerTaskMayUse(easynews, othersLine, { viewer: 'me', priority: 'readAhead' }), false,
      'read-ahead still never borrows another show\'s line');
  } finally {
    pool.close();
  }
});

test('nntp: the picture never waits while a line on its account sits idle', async () => {
  // Unraid 2026-10-04 17:38: "piece took 23.9s — news-us 0/6 busy (11 waiting); secure-us 0/2
  // busy (4 waiting); newshosting 0/3 busy (5 waiting); eweka 0/2 busy (4 waiting)". Every share
  // rule said no somewhere, so 13 open lines idled while the picture waited.
  const pool = new NntpPool([
    { host: '127.0.0.1', port: 1, tls: false },
    { host: '127.0.0.2', port: 1, tls: false },
  ], 4);
  const [easynews, eweka] = pool.providers;
  const fake = (owner) => ({ alive: true, owner, hold: !!owner, close() { this.alive = false; } });
  try {
    pool._viewerShares = new Map([['me', 4]]);
    const idleHere = fake(null);
    easynews.conns = [idleHere];
    eweka.conns = [fake('me'), fake('me'), fake('me'), fake('me')];
    for (const c of eweka.conns) eweka.busy.add(c);
    const picture = { viewer: 'me', priority: 'playback' };
    assert.strictEqual(pool.viewerTaskMayUse(easynews, idleHere, picture), false,
      'precondition: the share rule alone refuses this line (my 4 are busy on the other account)');

    let ran = null;
    const done = new Promise((resolve) => {
      easynews.queue.push({ ...picture, fn: (c) => { ran = c; return Promise.resolve('ok'); }, resolve, reject: resolve });
    });
    const ahead = { viewer: 'me', priority: 'readAhead', fn: () => Promise.resolve('ra'), resolve() {}, reject() {} };
    easynews.queue.push(ahead);
    easynews._pumpNow();
    assert.strictEqual(await done, 'ok', 'the queued picture piece ran');
    assert.strictEqual(ran, idleHere, 'it ran on the idle line of its own account');
    assert.ok(easynews.queue.includes(ahead), 'read-ahead is not rescued onto a line its share refuses');
  } finally {
    easynews.queue = [];
    pool.close();
  }
});

test('nntp: an idle line is lent to another viewer\'s read-ahead that has waited, never while its owner\'s picture waits', async () => {
  // Unraid 20:01:49: "news-us 0/4 busy (10 waiting, 4 idle beside waiting work)" — viewer A's lines
  // sat idle while viewer B's read-ahead waited, and B's stream timed out.
  const pool = new NntpPool([{ host: '127.0.0.1', port: 1, tls: false }], 4);
  const [acct] = pool.providers;
  const fake = (owner) => ({ alive: true, owner, hold: true, close() { this.alive = false; } });
  const prevLend = process.env.TRIBOON_NNTP_LEND;
  try {
    pool._viewerShares = new Map([['a', 4], ['b', 4]]);
    acct.conns = [fake('a'), fake('a'), fake('a')];
    const old = Date.now() - 1000;
    let ran = null;
    const bAhead = { viewer: 'b', priority: 'readAhead', at: old, fn: (c) => { ran = c; return Promise.resolve('ra'); }, resolve() {}, reject() {} };
    assert.strictEqual(pool.viewerTaskMayUse(acct, acct.conns[0], bAhead), false, 'precondition: the share rule refuses A\'s line to B\'s read-ahead');

    // A has a picture piece waiting somewhere: nothing is lent.
    const aPicture = { viewer: 'a', priority: 'playback', at: Date.now(), fn: () => new Promise(() => {}), resolve() {}, reject() {} };
    const other = pool.providers[0];
    acct.queue = [bAhead];
    other.queue.push(aPicture);
    acct._lendIdle();
    assert.strictEqual(ran, null, 'no lending while the owner\'s picture waits');
    other.queue.splice(other.queue.indexOf(aPicture), 1);

    process.env.TRIBOON_NNTP_LEND = '0';
    acct._lendIdle();
    assert.strictEqual(ran, null, 'TRIBOON_NNTP_LEND=0 keeps lines strictly per viewer');
    delete process.env.TRIBOON_NNTP_LEND;

    const fresh = { viewer: 'b', priority: 'readAhead', at: Date.now(), fn: () => Promise.resolve('x'), resolve() {}, reject() {} };
    acct.queue = [fresh];
    acct._lendIdle();
    assert.ok(acct.queue.includes(fresh), 'work that just arrived waits for the normal share rules');

    acct.queue = [bAhead];
    acct._lendIdle();
    assert.ok(acct.conns.includes(ran), 'B\'s read-ahead that waited 1s ran on one of A\'s idle lines');
    const idleLeft = acct.conns.filter((c) => !acct.busy.has(c)).length;
    assert.ok(idleLeft >= 1, `A keeps at least one idle line for its next picture piece (${idleLeft} idle)`);

    // Unowned background work (e.g. subtitle extraction or post-speed-test reads) must also be lent
    // an idle line after LEND_IDLE_MS instead of starving for the full 120s viewer-share grace window.
    let bgRan = null;
    const bgTask = { priority: 'background', at: old, fn: (c) => { bgRan = c; return Promise.resolve('bg'); }, resolve() {}, reject() {} };
    acct.busy.clear();
    acct.queue = [bgTask];
    acct._lendIdle();
    assert.ok(acct.conns.includes(bgRan), 'waiting background work is lent an idle line instead of starving');
    assert.ok(acct.conns.filter((c) => !acct.busy.has(c)).length >= 1, 'viewer still keeps at least one free line');
  } finally {
    if (prevLend === undefined) delete process.env.TRIBOON_NNTP_LEND; else process.env.TRIBOON_NNTP_LEND = prevLend;
    acct.queue = [];
    pool.close();
  }
});

test('nntp: a picture piece waiting beside an idle line is handed to it without any other event', async () => {
  // Unraid 2026-10-07 18:22: "eweka 0/1 busy (2 waiting)" — a line open and idle, work queued, and
  // the player gave up after 30s. Nothing re-runs the dispatcher in that state (the parked watcher
  // only covers zero lines), so a missed event stranded the piece. The watchdog must rescue it.
  const pool = new NntpPool([{ host: '127.0.0.1', port: 1, tls: false }], 4);
  const [acct] = pool.providers;
  const idle = { alive: true, owner: null, hold: false, lastUsed: Date.now(), close() { this.alive = false; } };
  try {
    acct.conns = [idle];
    let ran = null;
    const done = new Promise((resolve) => {
      acct.queue.push({
        viewer: 'me', priority: 'playback', at: Date.now() - 3000,
        fn: (c) => { ran = c; return Promise.resolve('ok'); }, resolve, reject: resolve,
      });
    });
    const read = acct.stats();
    assert.strictEqual(read.pictureWaiting, 1, 'stats count the picture piece');
    assert.strictEqual(read.idle, 1, 'stats count the idle line');
    assert.ok(read.oldestPictureMs >= 2900, 'stats carry how long the picture has waited');
    acct._watchStuck(); // no _pumpNow: this is the missed-event state
    assert.strictEqual(await Promise.race([done, new Promise((r) => setTimeout(() => r('stuck'), 3000))]), 'ok',
      'the watchdog dispatched it');
    assert.strictEqual(ran, idle);
    assert.ok(acct.stats().stuckRescues >= 1, 'the rescue is counted for the log');
  } finally {
    acct.queue = [];
    pool.close();
  }
});

test('nntp: the lines log says what is waiting, how long, and where lines sit idle', () => {
  const line = linesSummary({
    openCap: 14, open: 9,
    providers: [
      { host: 'news.eweka.nl', inUse: 0, open: 1, queued: 3, pictureWaiting: 2, lowWaiting: 1, oldestPictureMs: 4100, idle: 1 },
      { host: 'news-us.newshosting.com', inUse: 2, open: 5, queued: 0, idle: 3 },
    ],
  });
  assert.match(line, /eweka 0\/1 busy \(3 waiting, 2 picture, oldest 4\.1s, 1 idle beside waiting work\)/);
  assert.match(line, /news-us 2\/5 busy(;|\s)/, 'a healthy account stays terse');
  assert.match(line, /\[house 9 open of 14\]/, 'the household cap rides along');
  assert.strictEqual(linesSummary(null), '');
});

test('nntp: an idle line takes waiting work from another account instead of sitting idle', async () => {
  // Simulation 2026-10-07: a 1080p viewer's early piece waited 20s in the biggest account's queue
  // (every line there belonged to someone else) while 20+ lines on other accounts sat idle.
  const pool = new NntpPool([
    { host: '127.0.0.1', port: 1, tls: false },
    { host: '127.0.0.2', port: 1, tls: false },
  ], 4);
  const [busyAcct, idleAcct] = pool.providers;
  const mkIdle = () => ({ alive: true, owner: null, hold: false, lastUsed: Date.now(), close() { this.alive = false; } });
  const idleLines = [mkIdle(), mkIdle(), mkIdle()]; // more than the playback reserve of 2
  try {
    idleAcct.conns = [...idleLines];
    let ran = null;
    const done = new Promise((resolve) => {
      busyAcct.queue.push({
        viewer: 'me', priority: 'readAhead', stealable: true, at: Date.now() - 5000,
        fn: (c) => { ran = c; return Promise.resolve('ok'); }, resolve, reject: resolve,
      });
    });
    idleAcct._pumpNow();
    assert.strictEqual(await Promise.race([done, new Promise((r) => setTimeout(() => r('not stolen'), 2000))]), 'ok', 'the waiting piece ran');
    assert.ok(idleLines.includes(ran), 'it ran on an idle line of the OTHER account');
    assert.strictEqual(busyAcct.queue.length, 0, 'and left the first account queue');
    // A thief with no spare line beyond its playback reserve does not take read-ahead.
    idleAcct.conns = [mkIdle()];
    let ranLow = false;
    busyAcct.queue.push({
      viewer: 'me', priority: 'readAhead', stealable: true, at: Date.now(),
      fn: () => { ranLow = true; return Promise.resolve('x'); }, resolve() {}, reject() {},
    });
    idleAcct._pumpNow();
    assert.strictEqual(ranLow, false, 'read-ahead never takes the last lines kept free for the picture');
    assert.strictEqual(busyAcct.queue.length, 1, 'it stays queued on its own account');
  } finally {
    pool.close();
  }
});

test('nntp: work queued on an account that is still logging in moves to an idle line elsewhere without any other event', async () => {
  // Unraid 08:29 (3.3.22): "news-us 0/4 busy; newshosting 0/0 busy (2 waiting, 1 dialing)" — the
  // picture froze beside 4 idle lines until newshosting's slow login finished.
  const pool = new NntpPool([
    { host: '127.0.0.1', port: 1, tls: false },
    { host: '127.0.0.2', port: 1, tls: false },
  ], 4);
  const [owner, thief] = pool.providers;
  const idle = { alive: true, owner: null, hold: false, lastUsed: Date.now(), close() { this.alive = false; } };
  try {
    thief.conns = [idle];
    owner.conns = [];
    owner.connecting = 1; // a login is dialing, nothing is open
    let ranOn = null;
    const done = new Promise((resolve) => {
      owner.queue.push({ viewer: 'me', priority: 'playback', stealable: true, at: Date.now(),
        fn: (c) => { ranOn = c; return Promise.resolve('ok'); }, resolve, reject: resolve });
    });
    owner._watchDialing();
    const got = await Promise.race([done, new Promise((r) => setTimeout(() => r('timeout'), 1500))]);
    assert.strictEqual(got, 'ok', 'the waiting piece ran instead of waiting for the slow login');
    assert.strictEqual(ranOn, idle, 'on the idle line of the other account');
  } finally {
    owner.connecting = 0;
    owner.queue = [];
    pool.close();
  }
});

test('nntp: stolen work that fails on the thief goes back to its own account, and non-body work is never stolen', async () => {
  const pool = new NntpPool([
    { host: '127.0.0.1', port: 1, tls: false },
    { host: '127.0.0.2', port: 1, tls: false },
  ], 4);
  const [owner, thief] = pool.providers;
  const idle = { alive: true, owner: null, hold: false, lastUsed: Date.now(), close() { this.alive = false; } };
  try {
    thief.conns = [idle];
    owner._pump = () => {}; // keep the returned task visible; the owner has no real server here
    let rejected = null;
    const task = {
      viewer: 'me', priority: 'playback', stealable: true, at: Date.now(),
      fn: () => Promise.reject(Object.assign(new Error('430 no such article'), { code: '430' })),
      resolve() {}, reject: (e) => { rejected = e; },
    };
    owner.queue.push(task);
    thief._pumpNow();
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(rejected, null, 'the thief 430 is not the final answer — the owning account must try it');
    assert.ok(owner.queue.includes(task), 'the task is back on its own account');
    assert.strictEqual(task.noSteal, true, 'and can no longer be stolen');
    owner.queue = [];
    const statTask = { viewer: 'me', priority: 'health', at: Date.now(), fn: () => Promise.resolve('x'), resolve() {}, reject() {} };
    owner.queue.push(statTask);
    thief._pumpNow();
    assert.ok(owner.queue.includes(statTask), 'a task that is not a plain article fetch stays where it is');
  } finally {
    owner.queue = [];
    pool.close();
  }
});

test('nntp: stealing never feeds a backup account, a known miss, or a copy that fails its check on the thief', async () => {
  const mkIdle = () => ({ alive: true, owner: null, hold: false, lastUsed: Date.now(), close() { this.alive = false; } });
  const mkTask = (extra = {}) => ({
    viewer: 'me', priority: 'playback', stealable: true, at: Date.now(), msgId: 'seg1@x',
    fn: () => Promise.resolve('ok'), resolve() {}, reject() {}, ...extra,
  });
  const pool = new NntpPool([
    { host: '127.0.0.1', port: 1, tls: false },
    { host: '127.0.0.2', port: 1, tls: false, backup: true },
  ], 4);
  const [owner, backup] = pool.providers;
  try {
    backup.conns = [mkIdle(), mkIdle(), mkIdle()];
    owner.queue.push(mkTask());
    backup._pumpNow();
    assert.strictEqual(owner.queue.length, 1, 'a backup-only account never takes primary work');
    backup.opts.backup = false;
    pool.missCache.mark(backup, 'seg1@x');
    backup._pumpNow();
    assert.strictEqual(owner.queue.length, 1, 'an article already known missing on the thief is not stolen to pay another 430');
    // A copy that fails verify on the thief is judged there and goes back to the owner.
    let rejected = null;
    owner.queue = [];
    owner._pump = () => {};
    const task = {
      viewer: 'me', priority: 'playback', stealable: true, at: Date.now(), msgId: 'seg2@x',
      fn: () => Promise.reject(Object.assign(new Error('corrupt'), { code: 'CORRUPT_ARTICLE' })),
      resolve() {}, reject: (e) => { rejected = e; },
    };
    owner.queue.push(task);
    backup.opts.backup = false;
    backup._pumpNow();
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(rejected, null, 'a corrupt copy on the thief is not the final answer');
    assert.ok(owner.queue.includes(task) && task.noSteal === true, 'it returns to its own account for a real attempt');
  } finally {
    owner.queue = [];
    pool.close();
  }
});

test('nntp: routing prefers an account that can start the piece now over the biggest plan', () => {
  const pool = new NntpPool([
    { host: '127.0.0.1', port: 1, tls: false, connections: 100 },
    { host: '127.0.0.2', port: 1, tls: false, connections: 20 },
  ], 4);
  const [big, small] = pool.providers;
  try {
    big.size = 100; small.size = 20;
    big.conns = [{ alive: true, close() {} }]; big.busy.add(big.conns[0]);                        // one line, busy
    small.conns = [{ alive: true, close() {} }, { alive: true, close() {} }]; small.queue = [];               // two idle lines
    assert.strictEqual(pool._ordered()[0], small, 'the small account has a free line right now');
    // Unraid 20:01: news-us (a 6-line plan, lines open and idle) lost a 4K startup piece to an
    // account with no open line whose 100-line plan "fit" 18.
    const cold = big.conns; big.conns = []; big.busy.clear();
    small.size = 6;
    assert.strictEqual(pool._ordered(18)[0], small,
      'a 4K startup piece goes to the open idle line, not to a cold plan that would have to log in first');
    assert.strictEqual(pool._ordered(10)[0], small, 'and a 1080p one');
    big.conns = cold; big.busy.add(big.conns[0]); small.size = 20;
    small.busy.add(small.conns[0]); small.busy.add(small.conns[1]);
    assert.strictEqual(pool._ordered()[0], big, 'with no free line anywhere the plan-size rule applies again');
  } finally {
    pool.close();
  }
});

test('nntp: a piece queued on an account with no line dials one even when the house share is full', () => {
  // Unraid 3.3.13 19:40: "buffered 18s — news-us 0/7 busy (11 waiting); secure-us 0/1 busy
  // (9 waiting); newshosting 0/0 busy (6 waiting); eweka 0/0 busy (3 waiting)". Failover put
  // pieces on accounts with no line, and with viewer shares on an account only dialed while the
  // whole house was under its target, so those pieces never got a line.
  const pool = new NntpPool([
    { host: '127.0.0.1', port: 1, tls: false },
    { host: '127.0.0.2', port: 1, tls: false },
  ], 4);
  const [newsUs, newshosting] = pool.providers;
  const fake = (owner) => ({ alive: true, owner, hold: true, close() { this.alive = false; } });
  try {
    pool.setPlaybackOpenCap(4);
    pool._viewerShares = new Map([['me', 4]]);
    newsUs.conns = [fake('me'), fake('me'), fake('me'), fake('me')];
    for (const c of newsUs.conns) newsUs.busy.add(c);
    const asked = [];
    newshosting._ensure = (n) => { asked.push(n); };
    newshosting.queue.push({ viewer: 'me', priority: 'playback', fn: () => Promise.resolve('ok'), resolve() {}, reject() {} });
    newshosting._pumpNow();
    assert.ok(asked.some((n) => n >= 1), `the account holding the piece dialed a line (asked ${JSON.stringify(asked)})`);
    assert.ok(asked.every((n) => n <= 1), 'it dials one line, not the whole plan');
  } finally {
    newshosting.queue = [];
    pool.close();
  }
});

test('nntp: a playing movie stays at the stream share instead of the account plan', async () => {
  const { articles } = makeRelease('Cap.Test.mkv', 20 * 64 * 1024, 64 * 1024);
  const ids = [...articles.keys()];
  const mock = createMockNntp({ articles, latencyMs: 400 });
  const port = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port, tls: false }, 40);
  pool.setPlaybackOpenCap(8);
  try {
    const jobs = ids.slice(0, 20).map((id) => pool.body(id, 'playback'));
    await new Promise((r) => setTimeout(r, 700));
    assert.ok(mock.connCount() <= 8, `one movie opened ${mock.connCount()} lines on a 40-line account`);
    await Promise.all(jobs);
  } finally {
    pool.close();
    await mock.close();
  }
});

test('nntp: connections dropped while idle are replaced transparently on the next read', async () => {
  const { data, articles, nzb } = makeRelease('Idle.Test.mkv', 128 * 1024, 64 * 1024);
  const mock = createMockNntp({ articles });
  const port = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port, tls: false }, 2);

  const vf = new VirtualFile(pool, nzb);
  await vf.mount();
  mock.dropConnections(); // provider idle-kills every pooled connection between plays
  await new Promise((r) => setTimeout(r, 50));
  const got = [];
  for await (const c of vf.read(64 * 1024, vf.size)) got.push(c); // segment 1 isn't cached
  assert.ok(Buffer.concat(got).equals(data.subarray(64 * 1024)), 'reconnected and streamed');

  pool.close();
  await mock.close();
});

test('nntp: sockets idle past the recycle window are reconnected, not reused', async () => {
  const { data, articles, nzb } = makeRelease('Recycle.Test.mkv', 128 * 1024, 64 * 1024);
  const mock = createMockNntp({ articles });
  const port = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port, tls: false, idleRecycleMs: 30 }, 1);

  const vf = new VirtualFile(pool, nzb);
  await vf.mount();
  const before = mock.connCount();
  await new Promise((r) => setTimeout(r, 120)); // idle long enough to be presumed NAT-dropped
  const got = [];
  for await (const c of vf.read(64 * 1024, vf.size)) got.push(c);
  assert.ok(Buffer.concat(got).equals(data.subarray(64 * 1024)), 'read still works after recycle');
  assert.ok(mock.connCount() > before, 'stale idle socket was replaced with a fresh connection');

  pool.close();
  await mock.close();
});

test('speed budget: time-to-first-byte after seek < 250ms on local mock', async () => {
  const SIZE = 4 * 1024 * 1024;
  const PART = 128 * 1024;
  const { articles, nzb } = makeRelease('Speed.Test.mkv', SIZE, PART);
  const mock = createMockNntp({ articles, latencyMs: 20 }); // simulate 20ms provider RTT
  const port = await mock.listen();
  const pool = new NntpPool({ host: '127.0.0.1', port, tls: false }, 8);
  const vf = new VirtualFile(pool, nzb, { readAhead: 4 });
  await vf.mount();

  // Cold seek deep into the file
  const t0 = process.hrtime.bigint();
  const it = vf.read(3 * 1024 * 1024 + 777, 3 * 1024 * 1024 + 777 + 1024);
  await it.next();
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  assert.ok(ms < 250, `first byte after cold seek took ${ms.toFixed(1)}ms`);

  pool.close();
  await mock.close();
});

test('nntp: the first-article check asks every account before calling a release missing', async () => {
  const mk = () => new NntpPool([
    { host: '127.0.0.1', port: 1, tls: false },
    { host: '127.0.0.2', port: 1, tls: false },
  ], 4);
  const answer = (p, fn) => { p.stat = fn; };
  let pool = mk();
  try {
    const [a, b] = pool.providers;
    let bAsked = 0;
    answer(a, async () => false);                    // short-retention account: 430
    answer(b, async () => { bAsked++; return true; }); // the other account has it
    assert.strictEqual(await pool.stat('x@y', 'startup', { parallel: true, throwIfUnreachable: true }), true,
      'one account 430 + another has it = present (it used to record a release-wide 6h "missing")');
    assert.strictEqual(bAsked, 1, 'the unasked account was asked exactly once');
  } finally { pool.close(); }
  pool = mk();
  try {
    const [a, b] = pool.providers;
    answer(a, async () => false);
    answer(b, async () => false);
    assert.strictEqual(await pool.stat('x@z', 'startup', { parallel: true, throwIfUnreachable: true }), false, 'every account 430 = missing');
  } finally { pool.close(); }
  pool = mk();
  try {
    const [a] = pool.providers;
    answer(a, async () => { throw Object.assign(new Error('503 service unavailable'), { code: '503' }); });
    await assert.rejects(pool.stat('x@w', 'startup', { parallel: true, throwIfUnreachable: true }),
      (e) => e.code === 'PROBE_INCONCLUSIVE', 'a 503 is an error, never a miss');
  } finally { pool.close(); }
});

test('nntp: TRIBOON_NNTP_STEAL=0 turns work stealing and idle-line routing off without a new image', () => {
  const pool = new NntpPool([
    { host: '127.0.0.1', port: 1, tls: false },
    { host: '127.0.0.2', port: 1, tls: false },
  ], 4);
  const [owner, idleAcct] = pool.providers;
  const mkIdle = () => ({ alive: true, owner: null, hold: false, lastUsed: Date.now(), close() { this.alive = false; } });
  const prev = process.env.TRIBOON_NNTP_STEAL;
  try {
    process.env.TRIBOON_NNTP_STEAL = '0';
    idleAcct.conns = [mkIdle(), mkIdle(), mkIdle()];
    owner.queue.push({ viewer: 'me', priority: 'playback', stealable: true, at: Date.now(), fn: () => Promise.resolve('x'), resolve() {}, reject() {} });
    idleAcct._pumpNow();
    assert.strictEqual(owner.queue.length, 1, 'with the switch off, nothing is stolen');
  } finally {
    if (prev === undefined) delete process.env.TRIBOON_NNTP_STEAL; else process.env.TRIBOON_NNTP_STEAL = prev;
    owner.queue = [];
    pool.close();
  }
});

test('nntp: the chunked receive loop resolves every reply exactly like the legacy loop (differential fuzz)', () => {
  // The legacy loop re-copied and re-scanned the whole article on every network piece (~9 ms per
  // 790 KB article). The chunked loop must be byte-identical for every split, dot-stuffed line,
  // single-line reply and error reply. (Mid-stream EMPTY bodies are left out: there the legacy loop
  // merged two replies, and the chunked loop is the correct one — pinned in the next test.)
  let seed = 4242;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  const body = () => {
    const lines = []; const n = 1 + rnd(30);
    for (let i = 0; i < n; i++) {
      const k = rnd(10);
      if (k === 0) lines.push('.'); else if (k === 1) lines.push('..x'); else if (k === 2) lines.push('');
      else { let l = ''; const len = rnd(100); for (let j = 0; j < len; j++) l += String.fromCharCode(33 + rnd(90)); lines.push(l); }
    }
    return lines.map((l) => (l.startsWith('.') ? '.' + l : l) + '\r\n').join('');
  };
  const reply = () => {
    const k = rnd(4);
    if (k === 0) return { wire: '223 0 <a@b> exists\r\n', multiline: false };
    if (k === 1) return { wire: '430 no such article\r\n', multiline: true };
    return { wire: '222 0 <a@b> body\r\n' + body() + '.\r\n', multiline: true };
  };
  const run = (mode, wire, specs, cuts) => {
    const prev = process.env.TRIBOON_NNTP_PARSER;
    process.env.TRIBOON_NNTP_PARSER = mode;
    try {
      const c = new NntpConnection({ host: 'x', port: 1, commandTimeoutMs: 600000 });
      c.sock = { destroy() {} };
      c.buf = Buffer.alloc(0);
      const out = [];
      c.waiters = specs.map((s, i) => ({ multiline: s.multiline, cmdName: 'X', resolve: (r) => out.push([i, r.status, r.body && r.body.toString('latin1')]), reject: (e) => out.push([i, 'ERR', e.message]) }));
      const buf = Buffer.from(wire, 'latin1');
      let at = 0;
      for (const cut of cuts) { c._onData(buf.subarray(at, cut)); at = cut; }
      c._onData(buf.subarray(at));
      for (const w of c.waiters) clearTimeout(w.timer);
      return JSON.stringify(out);
    } finally {
      if (prev === undefined) delete process.env.TRIBOON_NNTP_PARSER; else process.env.TRIBOON_NNTP_PARSER = prev;
    }
  };
  for (let iter = 0; iter < 1500; iter++) {
    const specs = Array.from({ length: 1 + rnd(4) }, reply);
    const wire = specs.map((s) => s.wire).join('');
    const cuts = Array.from({ length: rnd(10) }, () => 1 + rnd(Math.max(1, wire.length - 1))).sort((a, b) => a - b);
    assert.strictEqual(run('', wire, specs, cuts), run('legacy', wire, specs, cuts), `split ${JSON.stringify(cuts)}`);
  }
  const small = '222 0 <a@b>\r\nab\r\n..c\r\n.\r\n223 0 <c@d>\r\n';
  const specs = [{ multiline: true }, { multiline: false }];
  for (let i = 1; i < small.length; i++) for (let j = i; j < small.length; j++) {
    assert.strictEqual(run('', small, specs, [i, j]), run('legacy', small, specs, [i, j]), `marker split at ${i},${j}`);
  }
});

test('nntp: back-to-back empty article bodies stay separate replies (the legacy loop merged them)', () => {
  const c = new NntpConnection({ host: 'x', port: 1, commandTimeoutMs: 600000 });
  c.sock = { destroy() {} };
  c.buf = Buffer.alloc(0);
  const out = [];
  c.waiters = [0, 1, 2].map(() => ({ multiline: true, cmdName: 'B', resolve: (r) => out.push(r.body.toString('latin1')), reject() {} }));
  c._onData(Buffer.from('222 0 <a>\r\n.\r\n222 0 <b>\r\n.\r\n222 0 <c>\r\nhi\r\n.\r\n', 'latin1'));
  assert.deepStrictEqual(out, ['', '', 'hi\r\n']);
});

test('yenc: the zlib.crc32 decoder matches the table decoder on every field (differential fuzz)', () => {
  const { decodeLegacy } = require('../server/yenc');
  let seed = 99;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  for (let iter = 0; iter < 2500; iter++) {
    const len = rnd(2500);
    const data = Buffer.alloc(len);
    for (let i = 0; i < len; i++) data[i] = rnd(256);
    for (let i = 0; i < len; i += 1 + rnd(40)) data[i] = [0xd6, 0xe8, 0xd3, 0xf3, 0x04, 0xf6][rnd(6)];
    let art = encodePart(data, { name: 'f', partNum: 1, totalParts: 1 + rnd(2), begin: 0, end: len, lineLen: [16, 64, 128][rnd(3)], totalSize: len }).toString('latin1');
    const m = rnd(7);
    if (m === 0) art = art.slice(0, rnd(art.length));
    else if (m === 1) art = art.split('\r\n').join('\n');
    else if (m === 2) { const k = rnd(art.length); art = art.slice(0, k) + String.fromCharCode(rnd(256)) + art.slice(k + 1); }
    else if (m === 3) art = art.replace(/=yend[^\r\n]*/, '');
    else if (m === 4) art = art.replace(/ pcrc32=[0-9a-f]{8}/, ' crc32=deadbeef');
    else if (m === 5) art = art.replace(/=yend size=\d+/, '=yend size=' + (len + 7));
    const buf = Buffer.from(art, 'latin1');
    for (const skip of [0, 1, rnd(len + 10), len + 10]) {
      const a = decodeLegacy(buf, skip ? { skipDecoded: skip } : undefined);
      const b = decode(buf, skip ? { skipDecoded: skip } : undefined);
      assert.deepStrictEqual({ ...b, data: b.data.toString('base64') }, { ...a, data: a.data.toString('base64') }, `mutation ${m} skip ${skip}`);
    }
  }
});

// A provider that answers EVERY STAT with a 2xx other than 223 (RFC 3977 forbids it; none is
// known). Since 3.4.12 each such reply drops the line and the pool asks once more on a fresh one.
// The account did answer, just out of step: that is "inconclusive", never "unreachable" (which
// ended every Play candidate at once) and never "missing". After a few in a row the account stops
// paying two new logins per check for a quiet period, and one log line names the cause.
function statDesyncWithin(p, ms, what) {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${what}: not settled within ${ms}ms`)), ms); })])
    .finally(() => clearTimeout(t));
}
async function statDesyncCode(p, what) {
  try { return { ok: await statDesyncWithin(p, 5000, what) }; } catch (e) { return { code: e && e.code, message: e && e.message }; }
}
function statDesyncLogs() {
  const lines = [];
  const orig = console.error;
  console.error = (...a) => { lines.push(a.map(String).join(' ')); };
  return { lines, restore: () => { console.error = orig; } };
}

test('nntp: accounts that answer every STAT out of step make the startup probe inconclusive, not unreachable', async () => {
  const mocks = [createMockNntp({ articles: new Map() }), createMockNntp({ articles: new Map() })];
  const ports = [];
  for (const m of mocks) { ports.push(await m.listen()); m.answerEveryStat('200 x'); }
  const cap = statDesyncLogs();
  const two = new NntpPool(ports.map((port, i) => ({ host: '127.0.0.1', port, tls: false, commandTimeoutMs: 2000, label: `desync-probe-${i}` })), 2);
  const one = new NntpPool([{ host: '127.0.0.1', port: ports[0], tls: false, commandTimeoutMs: 2000, label: 'desync-probe-solo' }], 2);
  try {
    // The exact call of pipeline.js probeFirstArticle. NO_PROVIDER there ends the candidate with
    // "provider unreachable"; any other error lets the mount decide (the Play goes on).
    const r2 = await statDesyncCode(two.stat('first@probe', 'startup', { throwIfUnreachable: true, parallel: true }), 'two accounts');
    assert.strictEqual(r2.code, 'PROBE_INCONCLUSIVE', `two accounts: inconclusive, the mount goes on (got ${r2.code || r2.ok})`);
    const r1 = await statDesyncCode(one.stat('first@probe', 'startup', { throwIfUnreachable: true, parallel: true }), 'one account');
    assert.strictEqual(r1.code, 'PROBE_INCONCLUSIVE', `one account: inconclusive, the mount goes on (got ${r1.code || r1.ok})`);
    for (const pool of [two, one]) {
      for (const p of pool.providers) assert.strictEqual(pool.missCache.has(p, 'first@probe'), false, 'never remembered as missing');
    }
  } finally {
    cap.restore();
    two.close(); one.close();
    for (const m of mocks) await m.close();
  }
});

test('nntp: health triage never counts an account that answers STAT out of step as missing', async () => {
  const { statSample, healthFromSamples } = require('../server/vfs');
  const mocks = [createMockNntp({ articles: new Map() }), createMockNntp({ articles: new Map() })];
  const ports = [];
  for (const m of mocks) { ports.push(await m.listen()); m.answerEveryStat('200 x'); }
  const cap = statDesyncLogs();
  const pool = new NntpPool(ports.map((port, i) => ({ host: '127.0.0.1', port, tls: false, commandTimeoutMs: 2000, label: `desync-triage-${i}` })), 2);
  try {
    const samples = [];
    for (let i = 0; i < 6; i++) samples.push(await statDesyncWithin(statSample(pool, `seg${i}@triage`), 5000, `sample ${i}`));
    for (const s of samples) assert.strictEqual(s.state, 'inconclusive', `out of step is inconclusive, not ${s.state}`);
    const h = healthFromSamples({ verdict: 'verified' }, samples);
    assert.strictEqual(h.verdict, 'verified', 'nothing conclusive: the previous verdict stands');
    assert.strictEqual(h.missing, 0);
    assert.strictEqual(h.inconclusive, samples.length);
    assert.ok(!h.unreachable, 'the accounts answered, so this is not "no provider answered"');
    for (const p of pool.providers) for (let i = 0; i < 6; i++) assert.strictEqual(pool.missCache.has(p, `seg${i}@triage`), false);
  } finally {
    cap.restore();
    pool.close();
    for (const m of mocks) await m.close();
  }
});

test('nntp: STAT out of step on every reply pauses checks on that account instead of logging in twice per check, then asks again', async () => {
  const mock = createMockNntp({ articles: new Map([['here@loop', Buffer.from('x')]]) });
  const port = await mock.listen();
  mock.answerEveryStat('200 x');
  const cap = statDesyncLogs();
  const quietMs = 400;
  const pool = new NntpPool([{ host: '127.0.0.1', port, tls: false, commandTimeoutMs: 2000, label: 'desync-loop', statDesyncQuietMs: quietMs }], 1);
  try {
    for (let i = 0; i < 10; i++) {
      const r = await statDesyncCode(pool.stat(`a${i}@loop`, 'health', { throwIfUnreachable: true }), `check ${i}`);
      assert.strictEqual(r.code, 'PROBE_INCONCLUSIVE', `check ${i}: inconclusive (got ${r.code || r.ok})`);
    }
    // 3.4.12: 2 logins per check = 20. Now a few in a row, then the account rests.
    const loginsBurst = mock.connCount();
    assert.ok(loginsBurst <= 4, `10 out-of-step checks cost ${loginsBurst} logins (at most 4)`);
    assert.ok(pool.providers[0].statChecksPaused(), 'checks on this account are paused');
    const named = cap.lines.filter((l) => /desync-loop/.test(l) && /out of step/i.test(l));
    assert.strictEqual(named.length, 1, `one log line names the cause (got ${named.length}: ${cap.lines.join(' | ')})`);
    assert.match(named[0], /STAT/);
    // The quiet period ends on its own. Still broken: one check, at most one login, paused again.
    await new Promise((r) => setTimeout(r, quietMs + 100));
    assert.strictEqual(pool.providers[0].statChecksPaused(), false, 'the pause ends after the quiet period');
    for (let i = 0; i < 5; i++) {
      const r = await statDesyncCode(pool.stat(`b${i}@loop`, 'health', { throwIfUnreachable: true }), `late check ${i}`);
      assert.strictEqual(r.code, 'PROBE_INCONCLUSIVE');
    }
    assert.ok(mock.connCount() - loginsBurst <= 1, `after the pause a still-broken account costs at most 1 login (got ${mock.connCount() - loginsBurst})`);
    assert.ok(pool.providers[0].statChecksPaused(), 'one more out-of-step reply pauses it again at once');
    assert.strictEqual(cap.lines.filter((l) => /desync-loop/.test(l)).length, 1, 'the log line is rate-limited');
    // The provider is fixed: after the quiet period the account answers normally again.
    mock.answerEveryStat(null);
    await new Promise((r) => setTimeout(r, quietMs + 100));
    assert.strictEqual(await statDesyncWithin(pool.stat('here@loop'), 5000, 'recovered present'), true);
    assert.strictEqual(await statDesyncWithin(pool.stat('gone@loop'), 5000, 'recovered missing'), false);
    assert.strictEqual(pool.providers[0].statChecksPaused(), false);
  } finally {
    cap.restore();
    pool.close();
    await mock.close();
  }
});

test('nntp: a single stray line, or stray lines between good answers, never pauses STAT on an account', async () => {
  const mock = createMockNntp({ articles: new Map([['here@single', Buffer.from('x')]]) });
  const port = await mock.listen();
  const cap = statDesyncLogs();
  const pool = new NntpPool([{ host: '127.0.0.1', port, tls: false, commandTimeoutMs: 2000, label: 'desync-single' }], 1);
  try {
    assert.strictEqual(await statDesyncWithin(pool.stat('here@single'), 5000, 'precondition'), true);
    for (let round = 0; round < 4; round++) {
      mock.unaskedOnNextStat('200 hello');
      assert.strictEqual(await statDesyncWithin(pool.stat('gone@single'), 5000, `round ${round} missing`), false, `round ${round}: missing stays missing`);
      assert.strictEqual(await statDesyncWithin(pool.stat('here@single'), 5000, `round ${round} present`), true, `round ${round}: present stays present`);
      assert.strictEqual(pool.providers[0].statChecksPaused(), false, `round ${round}: a stray line between good answers does not pause the account`);
    }
    assert.strictEqual(pool.missCache.has(pool.providers[0], 'here@single'), false);
  } finally {
    cap.restore();
    pool.close();
    await mock.close();
  }
});

test('nntp: while STAT is paused on an account, checks settle at once even with its only line wedged (stall)', async () => {
  const id = 'wedge@pause';
  const mock = createMockNntp({ articles: new Map([[id, Buffer.from('=ybegin line=128 size=1 name=a\r\nx\r\n=yend size=1\r\n')]]) });
  const port = await mock.listen();
  mock.answerEveryStat('200 x');
  const cap = statDesyncLogs();
  const pool = new NntpPool([{ host: '127.0.0.1', port, tls: false, commandTimeoutMs: 1500, label: 'desync-stall', statDesyncQuietMs: 60000 }], 1);
  let wedged = null;
  try {
    for (let i = 0; i < 3 && !pool.providers[0].statChecksPaused(); i++) {
      await statDesyncCode(pool.stat(`t${i}@pause`, 'health', { throwIfUnreachable: true }), `trip ${i}`);
    }
    assert.ok(pool.providers[0].statChecksPaused(), 'precondition: checks on this account are paused');
    // The only line now hangs on a BODY that never answers.
    mock.stallNext(1);
    wedged = pool.body(id, 'background').catch((e) => e);
    for (let i = 0; i < 50 && !pool.providers[0].busy.size; i++) await new Promise((r) => setTimeout(r, 10));
    const logins = mock.connCount();
    const stats = mock.statCount();
    const t0 = Date.now();
    for (let i = 0; i < 5; i++) {
      const r = await statDesyncCode(pool.stat(`p${i}@pause`, 'health', { throwIfUnreachable: true }), `paused check ${i}`);
      assert.strictEqual(r.code, 'PROBE_INCONCLUSIVE', `paused check ${i}: inconclusive (got ${r.code || r.ok})`);
    }
    const tookMs = Date.now() - t0;
    assert.ok(tookMs < 500, `paused checks do not wait behind the wedged line (${tookMs}ms)`);
    assert.strictEqual(pool.providers[0].queue.length, 0, 'nothing left waiting in the queue');
    assert.strictEqual(mock.connCount(), logins, 'no new login while paused');
    assert.strictEqual(mock.statCount(), stats, 'no STAT sent while paused');
  } finally {
    cap.restore();
    if (wedged) await statDesyncWithin(wedged, 10000, 'wedged BODY settles').catch(() => {});
    pool.close();
    await mock.close();
  }
});
