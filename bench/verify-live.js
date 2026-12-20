'use strict';
// Guided LIVE self-test — the half of "bulletproof" the unit suite cannot prove.
//
// The mock-NNTP test suite proves the engine logic (parse/mount/seek/triage/auto-advance/
// concurrency) byte-for-byte, but it runs WITHOUT real usenet creds, so it cannot measure the
// one thing the owner cares about most: does pressing Play on a real movie/episode hit frame in
// ~1-2s against the real provider, with sound, seekable, and does a resume re-check catch a dead
// source? This script drives a RUNNING Triboon server (which holds the encrypted creds +
// indexers) over its real HTTP API and MEASURES wall-clock the way the player experiences it.
//
//   1. press -> ready ......... POST /api/play returns a streamUrl (search + score + NZB +
//                               mount + bounded health gate). This is "press Play to playable".
//   2. play -> first byte ..... GET the streamUrl at the requested resume offset (or byte 0 for a
//                               fresh play): the proxy for time-to-first-frame.
//   3. seek -> first byte ..... GET a Range deep in the file (cold-seek responsiveness).
//   4. audio path ............. the server's playback decision (direct / remux / transcode) and
//                               whether an AAC-safe transcode is needed for this client's caps.
//   5. resume feel ............ a second Play of the same title should reuse the live mount
//                               (~instant), and /api/health re-reports the live triage verdict.
//
// USAGE (PowerShell):
//   $env:TRIBOON_USER="owner"; $env:TRIBOON_PASS="..."; node bench/verify-live.js `
//     --title "Sintel 2010|tt1727587" --title "The Bear S01E01|tt14452776|1|1"
//
//   node bench/verify-live.js --base http://192.168.1.50:7777 --title "Dune Part Two 2024"
//   node bench/verify-live.js --base http://192.168.1.50:7777 --quality 4k --resume-frac 0.45 `
//     --title "Dune Part Two 2024"
//   node bench/verify-live.js --concurrent --title "FROM S01E01||||1080p" `
//     --title "The Super Mario Galaxy Movie||||4k"
//
// A title is "query|imdbid|season|episode|quality" — only the query is required. Pass --title
// repeatedly. Optional quality is 1080p or 4k (overrides --quality for that title).
// --concurrent fires every title's Play + first-byte + seek at the same time (the multi-user
// soak: one 1080p person and one 4K person must not starve each other).
// --iptv plays two video Live TV channels (skips radio) and checks web remux + native first bytes.
// --cc, after each VOD Play, hits /api/ossubs?list=1 (200 or 404 is fine; 401/5xx fails).
// With no --title flags and no --iptv, DEFAULT_TITLES below is used (edit it for your own library).
// Exit code is non-zero if any title or IPTV channel fails to produce a playable stream.

const http = require('http');
const https = require('https');
const { URL } = require('url');
const { pickLiveVideoChannels } = require('./live-channel-pick');

// --- edit these for your own catalog, or pass --title flags instead ---
const DEFAULT_TITLES = [
  'Sintel 2010|tt1727587',
  'Big Buck Bunny 2008|tt1254207',
];

// Budgets (ms). These are "feels local" targets, not hard gates — the report flags SLOW, and the
// owner judges. Only a non-playable title or an HTTP error is a hard FAIL.
const BUDGET = { ready: 3000, firstByte: 1500, seekByte: 2000, resume: 800 };

function parseArgs(argv) {
  const out = {
    base: process.env.TRIBOON_BASE || 'http://localhost:7777', titles: [],
    token: process.env.TRIBOON_TOKEN || null, qualityRank: null, resumeFrac: null,
    concurrent: false, iptv: false, cc: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--base') out.base = argv[++i];
    else if (a === '--title') out.titles.push(argv[++i]);
    else if (a === '--token') out.token = argv[++i];
    else if (a === '--concurrent') out.concurrent = true;
    else if (a === '--iptv') out.iptv = true;
    else if (a === '--cc') out.cc = true;
    else if (a === '--4k') out.qualityRank = 4;
    else if (a === '--quality') {
      out.qualityRank = parseQuality(argv[++i]);
      if (!out.qualityRank) throw new Error('--quality must be 4k, 1080p, or rank 1-4');
    } else if (a === '--resume-frac') {
      out.resumeFrac = Number(argv[++i]);
      if (!(out.resumeFrac > 0.02 && out.resumeFrac < 0.985)) throw new Error('--resume-frac must be between 0.02 and 0.985');
    }
  }
  if (!out.titles.length && !out.iptv) out.titles = DEFAULT_TITLES.slice();
  return out;
}

function parseQuality(value) {
  const v = String(value || '').toLowerCase();
  if (!v) return null;
  if (v === '4k' || v === '2160p' || v === 'uhd') return 4;
  if (v === '1080p' || v === '1080') return 3;
  const n = Number(v);
  return [1, 2, 3, 4].includes(n) ? n : null;
}

function parseTitle(spec) {
  const [q, imdbid, season, ep, quality] = String(spec).split('|').map((s) => (s || '').trim());
  const t = { q };
  if (imdbid) t.imdbid = imdbid;
  if (season) t.season = Number(season);
  if (ep) t.ep = Number(ep);
  const qRank = parseQuality(quality);
  if (qRank) t.qualityRank = qRank;
  return t;
}

// Minimal JSON + Range client (zero deps; honors http/https from the base URL).
function request(method, urlStr, { headers = {}, body = null, rangeBytes = 0, timeoutMs = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const lib = u.protocol === 'https:' ? https : http;
    const opts = { method, hostname: u.hostname, port: u.port, path: u.pathname + u.search, headers: { ...headers } };
    if (body != null) {
      const buf = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
      opts.headers['content-type'] = 'application/json';
      opts.headers['content-length'] = buf.length;
      opts._buf = buf;
    }
    const t0 = process.hrtime.bigint();
    let timedOut = false;
    const req = lib.request(opts, (res) => {
      let firstByteMs = null;
      let received = 0;
      const chunks = [];
      res.on('data', (c) => {
        if (firstByteMs === null) firstByteMs = Number(process.hrtime.bigint() - t0) / 1e6;
        received += c.length;
        // For Range probes we only need the first window; stop early to avoid pulling the file.
        if (rangeBytes && received < rangeBytes + 1) chunks.push(c);
        if (rangeBytes && received >= rangeBytes) { req.destroy(); res.destroy(); }
        else if (!rangeBytes) chunks.push(c);
      });
      res.on('end', () => finish());
      res.on('close', () => finish());
      let done = false;
      function finish() {
        if (done) return; done = true;
        const raw = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(raw.toString('utf8')); } catch {}
        resolve({
          status: timedOut && !res.statusCode ? 0 : res.statusCode,
          headers: res.headers, json, raw, firstByteMs, received,
          totalMs: Number(process.hrtime.bigint() - t0) / 1e6,
          error: timedOut && received === 0 ? 'timeout' : null,
        });
      }
    });
    if (timeoutMs > 0) {
      req.setTimeout(timeoutMs, () => {
        timedOut = true;
        req.destroy();
      });
    }
    req.on('error', (e) => {
      if (e.code === 'ECONNRESET' && (rangeBytes || timedOut)) return;
      if (timedOut) {
        resolve({
          status: 0, headers: {}, json: null, raw: Buffer.alloc(0), firstByteMs: null,
          received: 0, totalMs: Number(process.hrtime.bigint() - t0) / 1e6, error: 'timeout',
        });
        return;
      }
      reject(e);
    });
    if (opts._buf) req.write(opts._buf);
    req.end();
  });
}

const fmt = (ms) => (ms == null ? '  —  ' : `${Math.round(ms)}ms`);
const mark = (ms, budget) => (ms == null ? '?' : ms <= budget ? 'OK' : 'SLOW');

function playBody(t, args) {
  const body = { q: t.q };
  if (t.imdbid) body.imdbid = t.imdbid;
  if (Number.isInteger(t.season) && t.season >= 0) body.season = t.season;
  if (t.ep) body.ep = t.ep;
  const qRank = t.qualityRank || args.qualityRank;
  if (qRank) {
    body.maxResolutionRank = qRank;
    body.preferResolutionRank = qRank;
  }
  if (args.resumeFrac) body.resumeFrac = args.resumeFrac;
  return { body, qRank };
}

async function probeTitle(base, authH, spec, args) {
  const t = parseTitle(spec);
  const { body, qRank } = playBody(t, args);
  const row = { title: t.q, ready: null, firstByte: null, seekByte: null, resume: null, method: '?', health: '?', source: '', note: '', qRank };
  try {
    const playT0 = process.hrtime.bigint();
    const play = await request('POST', `${base}/api/play`, { headers: authH, body });
    row.ready = Number(process.hrtime.bigint() - playT0) / 1e6;
    if (play.status !== 200 || !play.json || !play.json.streamUrl) {
      row.note = `PLAY FAILED (${play.status}): ${(play.json && play.json.error) || ''}`.trim();
      if (play.json && play.json.attempts && play.json.attempts.length) row.note += ` [${play.json.attempts.slice(0, 3).map((a) => a.fail).join('; ')}]`;
      return { row, failed: true };
    }
    const m = play.json;
    row.source = (m.candidate && m.candidate.name) || m.name || '';
    if (qRank === 4 && !/(?:2160p|4k|uhd)/i.test(row.source)) {
      row.note += ' requested 4K but mounted source is not labelled 2160p/4K/UHD';
      return { row, failed: true, mount: m, body };
    }
    if (qRank === 3 && /(?:2160p|4k|uhd)/i.test(row.source)) {
      row.note += ' requested 1080p but mounted a 4K-labelled source';
      return { row, failed: true, mount: m, body };
    }
    row.method = (m.playback && m.playback.method) || m.method || (m.streamable ? 'direct' : 'unstreamable');
    const needsAac = !!(m.playback && (m.playback.audioSafe || m.playback.transcodeAudio));
    if (needsAac && /direct/.test(row.method)) row.method += '+aacSafe';
    return { row, failed: false, mount: m, body };
  } catch (e) {
    row.note = `ERROR: ${e.message}`;
    return { row, failed: true };
  }
}

async function probeBytes(base, authH, job, args) {
  const { row, mount: m } = job;
  if (!m || !m.streamUrl) return;
  const sUrl = `${base}${m.streamUrl}`;
  const firstStart = args.resumeFrac && m.size > 200000 ? Math.floor(m.size * args.resumeFrac) : 0;
  const fbHeaders = firstStart > 0 ? { Range: `bytes=${firstStart}-${firstStart + 65535}` } : {};
  const fb = await request('GET', sUrl, { headers: fbHeaders, rangeBytes: 64 * 1024 });
  row.firstByte = fb.firstByteMs;
  if (fb.status >= 400) { row.note = `stream HTTP ${fb.status}`; job.failed = true; }

  if (m.size > 200000) {
    const seekFrac = args.resumeFrac && Math.abs(args.resumeFrac - 0.7) < 0.08 ? 0.35 : 0.7;
    const seekStart = Math.floor(m.size * seekFrac);
    const sk = await request('GET', sUrl, { headers: { Range: `bytes=${seekStart}-${seekStart + 65535}` }, rangeBytes: 64 * 1024 });
    row.seekByte = sk.firstByteMs;
    if (sk.status !== 206 && sk.status !== 200) row.note += ` seek HTTP ${sk.status}`;
  }

  try {
    const h = await request('GET', `${base}/api/health/${m.id}`, { headers: authH });
    row.health = (h.json && h.json.verdict) || '?';
  } catch {}

  if (args.cc) await probeCc(base, authH, job);
}

function streamTokenFromMount(m) {
  if (!m) return '';
  if (m.streamToken) return String(m.streamToken);
  try {
    return new URL(m.streamUrl, 'http://local.invalid').searchParams.get('t') || '';
  } catch {
    return '';
  }
}

// The subtitle route gets the catalog id and episode from the player, not the mount.
function ccProbePath(m, body = {}) {
  const params = new URLSearchParams({ list: '1' });
  const token = streamTokenFromMount(m);
  if (token) params.set('t', token);
  if (body.imdbid) params.set('imdb', body.imdbid);
  if (Number.isInteger(body.season) && body.season >= 0 && Number.isInteger(body.ep) && body.ep > 0) {
    params.set('season', body.season);
    params.set('episode', body.ep);
  }
  return `/api/ossubs/${encodeURIComponent(m.id)}?${params}`;
}

async function probeCc(base, authH, job) {
  const m = job.mount;
  if (!m || !m.id) return;
  const url = base + ccProbePath(m, job.body);
  try {
    const r = await request('GET', url, { headers: authH, timeoutMs: 15000 });
    job.row.cc = r.status;
    if (r.status === 401) {
      job.row.note += ' CC HTTP 401';
      job.failed = true;
    } else if (r.status !== 200 && r.status !== 404) {
      job.row.note += ` CC HTTP ${r.status}`;
      job.failed = true;
    }
  } catch (e) {
    job.row.note += ` CC ${e.message}`;
    job.failed = true;
  }
}

async function firstBytes(base, authH, path, timeoutMs) {
  const r = await request('GET', `${base}${path}`, {
    headers: authH, rangeBytes: 2048, timeoutMs,
  });
  return {
    status: r.status,
    bytes: r.received || 0,
    ms: r.firstByteMs != null ? r.firstByteMs : r.totalMs,
    error: r.error || null,
  };
}

async function probeIptv(base, authH) {
  const ch = await request('GET', `${base}/api/iptv/channels?lean=1`, { headers: authH, timeoutMs: 20000 });
  if (ch.status !== 200 || !ch.json) {
    console.log(`FAIL IPTV channels HTTP ${ch.status}`);
    return 1;
  }
  const list = Array.isArray(ch.json.channels) ? ch.json.channels : [];
  const picks = pickLiveVideoChannels(list, 2);
  console.log(`iptv configured=${!!ch.json.configured} channels=${list.length} videoPicks=${picks.length}`);
  if (!picks.length) {
    console.log('FAIL IPTV: no channels');
    return 1;
  }
  let fails = 0;
  for (const pick of picks) {
    const name = pick.name || pick.title || `idx:${pick.idx}`;
    const play = await request('GET', `${base}/api/iptv/play/${pick.idx}?cid=${encodeURIComponent(pick.id)}`, {
      headers: authH, timeoutMs: 15000,
    });
    if (play.status !== 200 || !play.json || !play.json.streamUrl || !play.json.nativeUrl) {
      console.log(`FAIL IPTV play ${name} HTTP ${play.status}`);
      fails++;
      continue;
    }
    const web = await firstBytes(base, authH, play.json.streamUrl, 12000);
    const native = await firstBytes(base, authH, play.json.nativeUrl, 8000);
    const webOk = web.status >= 200 && web.status < 400 && web.bytes > 0;
    const nativeOk = native.status >= 200 && native.status < 400 && native.bytes > 0;
    console.log(`${webOk && nativeOk ? 'OK' : 'FAIL'} IPTV ${name} web=${web.status}/${web.bytes}b/${Math.round(web.ms || 0)}ms native=${native.status}/${native.bytes}b/${Math.round(native.ms || 0)}ms`);
    if (!webOk || !nativeOk) fails++;
  }
  return fails;
}

async function snapshotStatus(base, authH) {
  try {
    const s = (await request('GET', `${base}/api/status`, { headers: authH })).json || {};
    const nntp = s.nntp || {};
    const pb = s.playback || {};
    return {
      mounts: s.mounts,
      providers: nntp.providers,
      totalConnections: nntp.totalConnections,
      active: pb.active || pb.playing || pb.streams,
    };
  } catch {
    return null;
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const base = args.base.replace(/\/$/, '');
  const tags = [
    args.concurrent ? 'CONCURRENT soak' : '',
    args.iptv ? 'IPTV' : '',
    args.cc ? 'CC' : '',
  ].filter(Boolean);
  console.log(`\nTriboon live self-test → ${base}${tags.length ? `  [${tags.join(' + ')}]` : ''}\n${'='.repeat(64)}`);

  // 1) Auth: token from flag/env, else log in with TRIBOON_USER/TRIBOON_PASS.
  let token = args.token;
  if (!token) {
    const user = process.env.TRIBOON_USER, pass = process.env.TRIBOON_PASS;
    if (!user || !pass) { console.error('Set TRIBOON_USER + TRIBOON_PASS (or pass --token / TRIBOON_TOKEN).'); process.exit(2); }
    const r = await request('POST', `${base}/api/login`, { body: { name: user, password: pass } });
    if (r.status !== 200 || !r.json || !r.json.token) {
      console.error(`Login failed (${r.status}). ${r.json && r.json.challenge ? '2FA is enabled — pass --token from a logged-in session.' : (r.json && r.json.error) || ''}`);
      process.exit(2);
    }
    token = r.json.token;
  }
  const authH = { authorization: `Bearer ${token}` };

  try {
    const srv = (await request('GET', `${base}/api/server`, { headers: authH })).json || {};
    console.log(`server: v${srv.version || '?'} ffmpeg=${!!srv.ffmpeg} subSync(alass)=${!!srv.subSync} subtitles=${!!srv.opensubs} iptv=${!!srv.iptv}`);
    if (srv.needsSetup) console.log('⚠ server reports needsSetup — finish first-run setup in the dashboard before testing playback.');
  } catch {}
  const before = await snapshotStatus(base, authH);
  if (before) console.log(`status: mounts=${before.mounts} providers=${before.providers} cap=${before.totalConnections || '?'} conns`);
  console.log('');

  let hardFail = 0;

  if (args.iptv) {
    hardFail += await probeIptv(base, authH);
    if (!args.titles.length) {
      console.log('='.repeat(64));
      if (hardFail) { console.error(`\n${hardFail} IPTV check(s) failed.`); process.exit(1); }
      console.log('\nLive TV first-byte + retune produced playable streams.');
      return;
    }
    console.log('');
  }

  if (args.concurrent) {
    const wall0 = process.hrtime.bigint();
    const jobs = await Promise.all(args.titles.map((spec) => probeTitle(base, authH, spec, args)));
    const readyMs = Number(process.hrtime.bigint() - wall0) / 1e6;
    await Promise.all(jobs.map((job) => (job.mount ? probeBytes(base, authH, job, args) : null)));
    const wallMs = Number(process.hrtime.bigint() - wall0) / 1e6;
    for (const job of jobs) {
      if (job.failed) hardFail++;
      console.log(line(job.row));
    }
    const after = await snapshotStatus(base, authH);
    console.log(`\noverlap: both Plays returned in ${Math.round(readyMs)}ms; Play+first-byte+seek wall ${Math.round(wallMs)}ms`);
    if (after) console.log(`status after: mounts=${after.mounts} (was ${before && before.mounts}) providers=${after.providers} cap=${after.totalConnections || '?'} conns`);
  } else {
    for (const spec of args.titles) {
      const job = await probeTitle(base, authH, spec, args);
      if (job.mount) await probeBytes(base, authH, job, args);
      if (!job.failed && job.mount && job.body) {
        const rT0 = process.hrtime.bigint();
        const again = await request('POST', `${base}/api/play`, { headers: authH, body: job.body });
        job.row.resume = Number(process.hrtime.bigint() - rT0) / 1e6;
        if (again.json && again.json.id !== job.mount.id) job.row.note += ' (resume remounted, not reused)';
      }
      if (job.failed) hardFail++;
      console.log(line(job.row));
    }
  }

  console.log('='.repeat(64));
  console.log(legend());
  if (hardFail) { console.error(`\n${hardFail} title(s) failed to produce a playable stream — see notes above.`); process.exit(1); }
  console.log('\nAll titles produced a playable stream. Compare the ms columns against your "feels local" bar.');
}

function line(r) {
  const cell = (label, ms, budget) => `${label} ${fmt(ms)} ${mark(ms, budget)}`.padEnd(22);
  const head = (r.title || '').slice(0, 26).padEnd(28);
  const body = [
    cell('ready', r.ready, BUDGET.ready),
    cell('1stByte', r.firstByte, BUDGET.firstByte),
    cell('seek', r.seekByte, BUDGET.seekByte),
    cell('resume', r.resume, BUDGET.resume),
  ].join('');
  let s = `${head}${body} ${r.method.padEnd(14)} health=${String(r.health).padEnd(9)}`;
  if (r.cc != null) s += ` cc=${r.cc}`;
  if (r.source) s += `\n${' '.repeat(28)}↳ ${r.source}`;
  if (r.note) s += `\n${' '.repeat(28)}⚠ ${r.note}`;
  return s;
}

function legend() {
  return `budgets: ready≤${BUDGET.ready}  1stByte≤${BUDGET.firstByte}  seek≤${BUDGET.seekByte}  resume≤${BUDGET.resume} (ms). OK within budget, SLOW over.\n`
    + `method: direct = no transcode; +aacSafe = audio transcoded to AAC for this client; remux/transcode = ffmpeg in the path.\n`
    + `health: verified/degraded/blocked from a live triage on the mounted source.`;
}

if (require.main === module) {
  main().catch((e) => { console.error(e); process.exit(2); });
}

module.exports = { parseArgs, parseTitle, parseQuality, playBody, ccProbePath };
