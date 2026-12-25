'use strict';

// Optional store-review demo seeder — activates ONLY when TRIBOON_STORE_DEMO=1.
// Creates isolated, 100% copyright-free libraries:
//   - Open Movies: 4 CC-BY Blender Open Movies (Tears of Steel, Sintel, Big Buck Bunny, Elephants Dream)
//   - Open TV: 1 US Public Domain TV Series (Sherlock Holmes 1954, Season 1 E01–E03)
// plus a non-admin read-only reviewer account so app-store reviewers (Roku, Apple,
// Google, Amazon, Samsung, LG) can test sign-in, browsing, TV episodes, Resume,
// Continue Watching, Next Episode, and direct MP4 playback without private data.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { execFile } = require('node:child_process');

const UA = { 'User-Agent': 'TriboonStoreDemo/1.0 (https://triboon.tv)' };
const REAL_VIDEO_MIN_BYTES = 5 * 1024 * 1024; // Real full-length MP4s are 55–90 MB (placeholders are <1 MB)

const OPEN_MOVIES = [
  {
    folder: 'Tears of Steel (2012)',
    title: 'Tears of Steel',
    year: 2012,
    rating: 6.9,
    runtime: 12,
    genres: ['Sci-Fi', 'Action', 'Short'],
    plot: 'In a futuristic Amsterdam, a group of warriors and scientists gather at the Oude Kerk to stage a crucial event from the past in a desperate attempt to rescue the world from destructive robots. Creative Commons Attribution 3.0 (Blender Foundation).',
    posterFile: 'File:Tos-poster.png',
    backdropFile: 'File:Tears of Steel frame 09 1a.jpg',
    videoUrl: 'https://archive.org/download/Tears-of-Steel/tears_of_steel_1080p.mp4',
    color: '#1b263b',
  },
  {
    folder: 'Sintel (2010)',
    title: 'Sintel',
    year: 2010,
    rating: 7.8,
    runtime: 15,
    genres: ['Animation', 'Fantasy', 'Adventure'],
    plot: 'A lonely young woman journeys across harsh lands in search of Scales, a baby dragon she befriended and lost. Creative Commons Attribution 3.0 (Blender Foundation).',
    posterFile: 'File:Sintel Poster Paintover clean.jpg',
    backdropFile: 'File:Sintel Poster Paintover clean.jpg',
    videoUrl: 'https://archive.org/download/Sintel/sintel-2048-stereo_512kb.mp4',
    color: '#2b192e',
  },
  {
    folder: 'Big Buck Bunny (2008)',
    title: 'Big Buck Bunny',
    year: 2008,
    rating: 7.4,
    runtime: 10,
    genres: ['Animation', 'Comedy', 'Family'],
    plot: 'A gentle giant rabbit enjoys a peaceful morning in the forest until three mischievous rodents push his patience too far. Creative Commons Attribution 3.0 (Blender Foundation).',
    posterFile: 'File:Big buck bunny poster big.jpg',
    backdropFile: 'File:Big buck bunny poster big.jpg',
    videoUrl: 'https://archive.org/download/BigBuckBunny_124/Content/big_buck_bunny_720p_surround.mp4',
    color: '#162d24',
  },
  {
    folder: 'Elephants Dream (2006)',
    title: 'Elephants Dream',
    year: 2006,
    rating: 6.4,
    runtime: 11,
    genres: ['Animation', 'Sci-Fi', 'Short'],
    plot: 'Two strange characters, Proog and Emo, explore a capricious and seemingly infinite surreal machine. Creative Commons Attribution 2.5 (Blender Foundation).',
    posterFile: 'File:ElephantsDreamPoster.jpg',
    backdropFile: 'File:ElephantsDreamPoster.jpg',
    videoUrl: 'https://archive.org/download/ElephantsDream/ed_hd.mp4',
    color: '#23192d',
  },
];

const OPEN_SHOWS = [
  {
    folder: 'Sherlock Holmes (1954)',
    title: 'Sherlock Holmes',
    year: 1954,
    rating: 7.6,
    genres: ['Mystery', 'Crime', 'Drama'],
    plot: 'Detective Sherlock Holmes and his steadfast companion Dr. John Watson solve baffling mysteries across Victorian London in this classic television series starring Ronald Howard. Public Domain.',
    posterUrl: 'https://archive.org/services/img/SherlockHolmes1954',
    backdropUrl: 'https://archive.org/services/img/SherlockHolmes1954',
    color: '#1c1826',
    episodes: [
      {
        s: 1,
        e: 1,
        title: 'The Case of the Cunningham Heritage',
        runtime: 27,
        plot: 'Dr. Watson moves into 221B Baker Street and joins Sherlock Holmes on their very first investigation together to clear a young woman accused of murder. Public Domain.',
        videoUrl: 'https://archive.org/download/SherlockHolmes1954/Sherlock%20Holmes%2001%20The%20Case%20of%20the%20Cunningham%20Heritage.mp4',
      },
      {
        s: 1,
        e: 2,
        title: 'The Case of Lady Beryl',
        runtime: 27,
        plot: 'When a prominent nobleman is found dead at his estate, his wife confesses immediately — but Holmes suspects she is protecting someone else. Public Domain.',
        videoUrl: 'https://archive.org/download/SherlockHolmes1954/Sherlock%20Holmes%2002%20The%20Case%20Of%20Lady%20Beryl.mp4',
      },
      {
        s: 1,
        e: 3,
        title: 'The Case of the Pennsylvania Gun',
        runtime: 27,
        plot: 'Holmes and Watson travel to a remote countryside village to unravel a locked-room shooting tied to an antique American rifle. Public Domain.',
        videoUrl: 'https://archive.org/download/SherlockHolmes1954/Sherlock%20Holmes%2003%20The%20Case%20of%20the%20Pennsylvania%20Gun.mp4',
      },
    ],
  },
];

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    execFile('ffmpeg', args, { timeout: 120000 }, (err, _out, stderr) => {
      if (err) reject(new Error(stderr || err.message));
      else resolve();
    });
  });
}

function escXml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function buildMovieNfo(m) {
  const genres = (m.genres || []).map((g) => `  <genre>${escXml(g)}</genre>`).join('\n');
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<movie>',
    `  <title>${escXml(m.title)}</title>`,
    `  <year>${m.year}</year>`,
    `  <rating>${m.rating}</rating>`,
    `  <runtime>${m.runtime}</runtime>`,
    `  <plot>${escXml(m.plot)}</plot>`,
    genres,
    '</movie>',
    '',
  ].join('\n');
}

function buildShowNfo(show) {
  const genres = (show.genres || []).map((g) => `  <genre>${escXml(g)}</genre>`).join('\n');
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<tvshow>',
    `  <title>${escXml(show.title)}</title>`,
    `  <year>${show.year}</year>`,
    `  <rating>${show.rating}</rating>`,
    `  <plot>${escXml(show.plot)}</plot>`,
    genres,
    '</tvshow>',
    '',
  ].join('\n');
}

function buildEpisodeNfo(ep) {
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<episodedetails>',
    `  <title>${escXml(ep.title)}</title>`,
    `  <season>${ep.s}</season>`,
    `  <episode>${ep.e}</episode>`,
    `  <runtime>${ep.runtime || 27}</runtime>`,
    `  <plot>${escXml(ep.plot || '')}</plot>`,
    '</episodedetails>',
    '',
  ].join('\n');
}

async function fetchCommonsThumbUrl(fileTitle, width) {
  const url = 'https://commons.wikimedia.org/w/api.php?action=query&titles='
    + encodeURIComponent(fileTitle)
    + `&prop=imageinfo&iiprop=url|mime&iiurlwidth=${width}&format=json`;
  const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(12000) });
  if (!res.ok) return null;
  const data = await res.json();
  const page = Object.values((data.query && data.query.pages) || {})[0];
  const ii = page && page.imageinfo && page.imageinfo[0];
  return ii ? (ii.thumburl || ii.url) : null;
}

async function downloadToJpg(url, dest) {
  const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const tmp = `${dest}.raw`;
  fs.writeFileSync(tmp, buf);
  try {
    await runFfmpeg(['-y', '-loglevel', 'error', '-i', tmp, '-q:v', '3', dest]);
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
}

async function ensureFallbackJpg(dest, w, h, color) {
  await runFfmpeg([
    '-y', '-loglevel', 'error',
    '-f', 'lavfi', '-i', `color=c=${color}:s=${w}x${h}:d=1`,
    '-frames:v', '1', '-q:v', '3', dest,
  ]);
}

async function ensurePlaceholderMp4(mp4Path, fanartPath) {
  if (fs.existsSync(mp4Path) && fs.statSync(mp4Path).size > 16384) return;
  // 10s 720p H.264/AAC MP4 with gentle stereo sine tone + faststart: instant Direct Play while full MP4 streams in.
  await runFfmpeg([
    '-y', '-loglevel', 'error', '-threads', '2',
    '-loop', '1', '-i', fanartPath,
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=10',
    '-t', '10', '-r', '24',
    '-vf', 'scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720',
    '-c:v', 'libx264', '-profile:v', 'main', '-level', '3.1', '-preset', 'ultrafast', '-tune', 'stillimage', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-af', 'volume=0.05',
    '-shortest', '-movflags', '+faststart',
    mp4Path,
  ]);
}

function hasValidMp4Header(filePath) {
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(12);
      const n = fs.readSync(fd, buf, 0, 12, 0);
      return n >= 8 && buf.subarray(4, 8).toString('ascii') === 'ftyp';
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

async function downloadRealMp4(url, destPath, label) {
  if (!url) return false;
  try {
    if (fs.existsSync(destPath) && fs.statSync(destPath).size >= REAL_VIDEO_MIN_BYTES && hasValidMp4Header(destPath)) {
      return false; // Already upgraded to real full video
    }
  } catch {}
  const tmpPath = `${destPath}.part`;
  try {
    const res = await fetch(url, { headers: UA, redirect: 'follow', signal: AbortSignal.timeout(240000) });
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmpPath));
    const size = fs.statSync(tmpPath).size;
    if (size < REAL_VIDEO_MIN_BYTES || !hasValidMp4Header(tmpPath)) {
      throw new Error(`invalid MP4 (${size} bytes)`);
    }
    fs.renameSync(tmpPath, destPath);
    console.log(`[demo-seed] Upgraded ${label} to real video (${(size / (1024 * 1024)).toFixed(1)} MB)`);
    return true;
  } catch (e) {
    try { fs.unlinkSync(tmpPath); } catch {}
    console.warn(`[demo-seed] Keeping fallback clip for ${label}: ${e && e.message}`);
    return false;
  }
}

async function ensureDemoMovie(mediaDir, m) {
  const dir = path.join(mediaDir, m.folder);
  fs.mkdirSync(dir, { recursive: true });
  const posterPath = path.join(dir, 'poster.jpg');
  const fanartPath = path.join(dir, 'fanart.jpg');
  const nfoPath = path.join(dir, `${m.folder}.nfo`);
  const mp4Path = path.join(dir, `${m.folder}.mp4`);

  if (!fs.existsSync(nfoPath)) {
    fs.writeFileSync(nfoPath, buildMovieNfo(m), 'utf8');
  }
  if (!fs.existsSync(posterPath)) {
    try {
      const pUrl = m.posterUrl || (m.posterFile ? await fetchCommonsThumbUrl(m.posterFile, 600) : null);
      if (pUrl) await downloadToJpg(pUrl, posterPath);
    } catch {}
    if (!fs.existsSync(posterPath)) await ensureFallbackJpg(posterPath, 600, 900, m.color);
  }
  if (!fs.existsSync(fanartPath)) {
    try {
      const bUrl = m.backdropUrl || (m.backdropFile ? await fetchCommonsThumbUrl(m.backdropFile, 1280) : null);
      if (bUrl) await downloadToJpg(bUrl, fanartPath);
    } catch {}
    if (!fs.existsSync(fanartPath)) await ensureFallbackJpg(fanartPath, 1280, 720, m.color);
  }
  await ensurePlaceholderMp4(mp4Path, fanartPath);
  return { label: m.title, mp4Path, videoUrl: m.videoUrl };
}

async function ensureDemoShow(tvDir, show) {
  const dir = path.join(tvDir, show.folder);
  const seasonDir = path.join(dir, 'Season 01');
  fs.mkdirSync(seasonDir, { recursive: true });
  const posterPath = path.join(dir, 'poster.jpg');
  const fanartPath = path.join(dir, 'fanart.jpg');
  const showNfoPath = path.join(dir, 'tvshow.nfo');

  if (!fs.existsSync(showNfoPath)) {
    fs.writeFileSync(showNfoPath, buildShowNfo(show), 'utf8');
  }
  if (!fs.existsSync(posterPath)) {
    try {
      const pUrl = show.posterUrl || (show.posterFile ? await fetchCommonsThumbUrl(show.posterFile, 600) : null);
      if (pUrl) await downloadToJpg(pUrl, posterPath);
    } catch {}
    if (!fs.existsSync(posterPath)) await ensureFallbackJpg(posterPath, 600, 900, show.color);
  }
  if (!fs.existsSync(fanartPath)) {
    try {
      const bUrl = show.backdropUrl || (show.backdropFile ? await fetchCommonsThumbUrl(show.backdropFile, 1280) : null);
      if (bUrl) await downloadToJpg(bUrl, fanartPath);
    } catch {}
    if (!fs.existsSync(fanartPath)) await ensureFallbackJpg(fanartPath, 1280, 720, show.color);
  }

  const jobs = [];
  for (const ep of (show.episodes || [])) {
    const code = `S${String(ep.s).padStart(2, '0')}E${String(ep.e).padStart(2, '0')}`;
    const baseName = `${show.folder} - ${code} - ${ep.title}`;
    const mp4Path = path.join(seasonDir, `${baseName}.mp4`);
    const epNfoPath = path.join(seasonDir, `${baseName}.nfo`);
    if (!fs.existsSync(epNfoPath)) {
      fs.writeFileSync(epNfoPath, buildEpisodeNfo(ep), 'utf8');
    }
    await ensurePlaceholderMp4(mp4Path, fanartPath);
    jobs.push({ label: `${show.title} ${code}`, mp4Path, videoUrl: ep.videoUrl });
  }
  return jobs;
}

async function runPool(items, concurrency, fn) {
  let idx = 0;
  const results = [];
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (idx < items.length) {
      const i = idx++;
      results[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return results;
}

async function scanLib(lib, performScan, scanStates) {
  if (!lib || typeof performScan !== 'function') return null;
  const state = { running: true, startedAt: Date.now(), progress: 0, mode: 'scan' };
  if (scanStates) scanStates.set(lib.id, state);
  const sum = await performScan(lib, state, 'scan');
  if (scanStates) scanStates.set(lib.id, { running: false, finishedAt: Date.now(), mode: 'scan', ...sum });
  return sum;
}

function scrubStoreDemoSettings(settings) {
  if (!settings || typeof settings.update !== 'function') return null;
  return settings.update((cur) => ({
    ...(cur || {}),
    providers: [],
    debridProviders: [],
    indexers: [],
    builtInDebridSearch: { enabled: false },
    iptvSources: [],
    iptvUrl: null,
    iptvMode: null,
    xtHost: null,
    xtUser: null,
    xtPass: null,
    tmdbKey: null,
    openSubsKey: null,
    // Store reviewers see only the bundled Open Movies and Open TV.
    audiobooksEnabled: false,
  }));
}

async function seedStoreDemo({ dataDir, auth, store, settings, performScan, scanStates }) {
  const mediaDir = path.join(dataDir, 'demo-media');
  const tvDir = path.join(dataDir, 'demo-tv');
  fs.mkdirSync(mediaDir, { recursive: true });
  fs.mkdirSync(tvDir, { recursive: true });
  console.log('[demo-seed] Preparing copyright-free Open Movies & Open TV demo libraries...');

  // Guarantee zero Usenet, Debrid, indexer, IPTV, or external catalog credentials exist on a store demo server.
  if (settings) scrubStoreDemoSettings(settings);

  // Create accounts first so reviewers can sign in immediately while media prepares.
  if (!auth.hasUsers()) {
    const adminPass = crypto.randomBytes(24).toString('base64url');
    auth.createUser({ name: 'demo-admin', password: adminPass, role: 'admin' });
  }

  const demoUser = String(process.env.TRIBOON_DEMO_USER || 'reviewer@triboon.tv').trim();
  const demoPass = String(process.env.TRIBOON_DEMO_PASS || 'TriboonDemo2026!').trim();
  try {
    auth.createUser({ name: demoUser, password: demoPass, role: 'user' });
    console.log(`[demo-seed] Created read-only reviewer account: ${demoUser}`);
  } catch (e) {
    if (!/already exists/i.test(String(e && e.message))) throw e;
  }

  // Run sequentially (1 ffmpeg at a time) so low-vCPU hosts like Railway never starve and time out.
  const movieJobs = [];
  for (const m of OPEN_MOVIES) {
    try { movieJobs.push(await ensureDemoMovie(mediaDir, m)); }
    catch (e) { console.warn(`[demo-seed] Skipping movie ${m.title}: ${e && e.message}`); }
  }
  const tvJobGroups = [];
  for (const s of OPEN_SHOWS) {
    try { tvJobGroups.push(await ensureDemoShow(tvDir, s)); }
    catch (e) { console.warn(`[demo-seed] Skipping show ${s.title}: ${e && e.message}`); }
  }
  const allVideoJobs = [...movieJobs, ...tvJobGroups.flat()];

  let movieLib = null;
  let tvLib = null;
  store.update('libraries', { list: [] }, (s) => {
    const list = Array.isArray(s.list) ? [...s.list] : [];
    const upsert = (spec) => {
      const existing = list.find((l) => l && l.id === spec.id);
      if (existing) {
        existing.path = spec.path;
        existing.tmdbMatch = 'local';
        return existing;
      }
      const created = { ...spec, users: [], tmdbMatch: 'local', createdAt: Date.now() };
      list.push(created);
      return created;
    };
    movieLib = upsert({ id: 'openmovies', name: 'Open Movies', kind: 'movie', mediaType: 'movie', path: mediaDir, icon: 'movie' });
    tvLib = upsert({ id: 'opentv', name: 'Open TV', kind: 'tv', mediaType: 'tv', path: tvDir, icon: 'tv' });
    s.list = list;
    return s;
  });

  const mSum = await scanLib(movieLib, performScan, scanStates);
  const tSum = await scanLib(tvLib, performScan, scanStates);
  console.log(`[demo-seed] Open Movies ready (${(mSum && mSum.count) || OPEN_MOVIES.length} items) · Open TV ready (${(tSum && tSum.count) || allVideoJobs.length - OPEN_MOVIES.length} items)`);

  // Non-blocking background upgrade: replaces 45s fallback clips with full-length real CC-BY / Public Domain MP4s.
  if (process.env.TRIBOON_DEMO_REAL_VIDEO !== '0') {
    runPool(allVideoJobs, 2, (job) => downloadRealMp4(job.videoUrl, job.mp4Path, job.label))
      .then(async (upgraded) => {
        if (upgraded.some(Boolean)) {
          await scanLib(movieLib, performScan, scanStates);
          await scanLib(tvLib, performScan, scanStates);
          console.log('[demo-seed] Full-length copyright-free videos ready & rescanned.');
        }
      })
      .catch((e) => console.warn('[demo-seed] Background video upgrade error:', e && e.message));
  }

  return { demoUser, libId: 'openmovies', tvLibId: 'opentv', mediaDir, tvDir };
}

module.exports = {
  OPEN_MOVIES,
  OPEN_SHOWS,
  buildMovieNfo,
  buildShowNfo,
  buildEpisodeNfo,
  scrubStoreDemoSettings,
  seedStoreDemo,
};
