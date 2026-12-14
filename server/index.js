'use strict';
// Triboon server. SECURITY MODEL: deny-by-default routing — every endpoint lives in ROUTES
// and declares its auth level (public | user | admin | stream); anything not in the table is
// a 404, and the route-coverage test (test/security.test.js) enforces the declaration.
// Stream auth uses signed expiring query tokens so VLC/ExoPlayer/<video> can play URLs.

const http = require('http');
const fs = require('fs');
const path = require('path');
const { NntpPool, NntpConnection, providersReadyToDial, linesSummary } = require('./nntp');
const { mountNzb } = require('./archive');
const { configureSegmentDisk, getSegmentDisk } = require('./segment-cache');
const { safeMediaType } = require('./media-type');
const { configureNzbStore } = require('./nzb-store');
const { configureMountMap } = require('./mount-map');
const { Store, VerdictCache, scrubOrphanTempDirs } = require('./store');
const selfUpdate = require('./self-update');
const watchStats = require('./watch-stats');
const { LibraryDb } = require('./library-db');
const { resolveLibraryPath, existingMediaPath } = require('./library-path');
const { assignStableKeys, watchKeyFor, parseLocalKey, itemRelPath } = require('./library-keys');
const { planMoves, applyLibraryMoves, parkVanished, restoreReturned, parkLibraryRows, rowConfirms } = require('./watch-keys');
const { pickLibraryTmdbHit, libraryNfoPrefersLocal, libraryAutoTmdbMatch, libraryScanUsesLocalMetaOnly, libraryItemMatchesTmdb, unboundLibraryItem, findLibraryArt, libraryNameParts, libraryTmdbQueries, isLibrarySeasonDir, librarySeasonFromDir, libraryEpisodeNumber, solarToGregorian, foldPersian, cleanNfoTitle } = require('./library-match');
const { Auth, SecureSettings, RateLimiter, SIGN_IN_NAME_MAX } = require('./auth');
const {
  JELLYFIN_ROUTES, JELLYFIN_MAX_RANK, bindJellyfin, jellyfinEnabled, isJellyfinPath, normalizeJellyfinPath, jellyfinToken, jellyfinCors, clientAddress,
  attachJellyfinSocket, closeJellyfinSockets,
  streamsWithSubtitles, resumeClockPlaylist, fullTimelinePlaylist, playlistClockShift, loadingCardPng, loadingHoldPlaylist, pictureAfterLoadingCard,
  directGrantUser,
} = require('./jellyfin-api');
const { Pipeline, mountHasActivePlayback, streamIsUhd, foldDiacritics: pipelineFoldDiacritics, runtimeMismatch: pipelineRuntimeMismatch, articleFlipQuery, collectArticleSiblings, sizingMbpsPerConn } = require('./pipeline');
const {
  isCamCandidate, isCamKeywordTerm, camScoringEnabled, sourceDrawerCandidates,
  DEFAULT_TRUSTED_GROUPS, DEFAULT_AVOID_GROUPS, DEFAULT_SCORING_KEYWORDS,
  BUILTIN_SCORING_RULES, VALID_BUILTIN_RULE_IDS,
} = require('./scoring');
const { TmdbProxy } = require('./tmdb');
const episodeOrder = require('./episode-order');
const { normChName: normalizeXmltvChannelName, decodeXmltvPayload, parseXmltvInWorker, shutdownXmltvWorkers } = require('./xmltv');
const { AudibleProxy } = require('./audible');
const pubaudio = require('./pubaudio');
const { Trakt } = require('./trakt');
const { MkvSubtitleTap } = require('./mkvsubs');
const { normalizeDebridProviders, testDebridProvider, clearDebridCloudCache, SUPPORTED_DEBRID_TYPES, debridLabel } = require('./debrid');
const {
  BUILTIN_TORRENT_SOURCES,
  normalizeBuiltInTorrentConfig,
  getBuiltInTorrentSettings,
  testBuiltInSource,
  clearBuiltInSearchCache,
  validateSourceUrlOrThrow,
  DebridMemory,
} = require('./torrents');
const {
  createBackup,
  inspectBackup,
  applyBackup,
  MAX_UPLOAD_BYTES: BACKUP_MAX_BYTES,
} = require('./backup');
const { detectFfmpeg, detectFfprobe, detectEncoder, warmEncoder, encoderIsHardware, setAllowSoftware4k, canTranscode4k, setVideoTranscodeEnabled, videoTranscodeEnabled, videoTranscodeEnvDisabled, ffmpegThreads, maxVideoTranscodes, activeVideoTranscodes, tryAcquireVideoTranscodeSlot, releaseVideoTranscodeSlot, trackVideoTranscodeProcess, hlsMaxSegments, decidePlayback, tsVideoCopyUnsafe, probeTracks, probeChapters, probeLiveVideoCodec, spawnRemux, spawnTranscode, spawnHls, spawnLiveHls, spawnLiveRemux, spawnLiveRemuxStdin, spawnSubtitleExtract, detectSubSync, spawnSubSync, makeThumb, LADDER, audioCopyOk, audioHintFromName, ffprobeKeyframeAtOrAfter, ffprobeKeyframeAtOrBefore, recallProbe, rememberProbe, probeCacheKey, defaultAudioTrack } = require('./transcode');
const { spawn: spawnResumePad } = require('child_process');
let resumePadReady = null;
function ensureResumePad() {
  if (resumePadReady) return resumePadReady;
  const ff = detectFfmpeg();
  const dir = path.join(require('os').tmpdir(), 'triboon-hls-pad');
  const seg = path.join(dir, 'pad.m4s');
  const init = path.join(dir, 'padinit.mp4');
  const stamp = path.join(dir, 'loading-card');
  if (!ff) return Promise.resolve(null);
  resumePadReady = new Promise((resolve) => {
    try { fs.mkdirSync(dir, { recursive: true }); } catch { resumePadReady = null; return resolve(null); }
    if (fs.existsSync(seg) && fs.existsSync(init) && fs.existsSync(stamp)) return resolve(dir);
    try {
      fs.rmSync(seg, { force: true });
      fs.rmSync(init, { force: true });
      fs.writeFileSync(path.join(dir, 'loading.png'), loadingCardPng());
    } catch { resumePadReady = null; return resolve(null); }
    const p = spawnResumePad(ff.path, [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-loop', '1', '-i', 'loading.png',
      '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000',
      '-t', '2', '-shortest',
      '-vf', 'scale=1280:720,format=yuv420p',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast', '-profile:v', 'high', '-g', '60',
      '-c:a', 'aac', '-b:a', '32k', '-ac', '2',
      '-f', 'hls', '-hls_time', '2', '-hls_list_size', '0', '-hls_playlist_type', 'vod',
      '-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', 'padinit.mp4',
      '-hls_segment_filename', 'pad%01d.m4s', 'pad.m3u8',
    ], { cwd: dir, stdio: 'ignore', windowsHide: true });
    let settled = false;
    const done = (v) => { if (settled) return; settled = true; clearTimeout(killer); if (!v) resumePadReady = null; resolve(v); };
    const killer = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} done(null); }, 15000);
    if (killer.unref) killer.unref();
    p.on('error', () => done(null));
    p.on('close', (code) => {
      const numbered = path.join(dir, 'pad0.m4s');
      try { if (!fs.existsSync(seg) && fs.existsSync(numbered)) fs.renameSync(numbered, seg); } catch {}
      if (code === 0 && fs.existsSync(seg) && fs.existsSync(init) && fs.statSync(seg).size > 0 && fs.statSync(init).size > 0) {
        try { fs.writeFileSync(stamp, 'loading'); } catch {}
        done(dir);
      } else done(null);
    });
  });
  return resumePadReady;
}
const ytmusic = require('./ytmusic');
const https = require('https');
const dns = require('dns').promises;
const net = require('net');
const zlib = require('zlib');
const { StringDecoder } = require('string_decoder');

const PORT = parseInt(process.env.PORT || '7777', 10);
const WEB_DIR = path.join(__dirname, '..', 'web');
const APP_VERSION = (() => {
  try { return require('../package.json').version || 'dev'; }
  catch { return 'dev'; }
})();
const BOOT_ID = require('crypto').randomBytes(8).toString('hex'); // one per process start

// ---------- state ----------
// Resolve %VAR% in TRIBOON_DATA before anything reads it. On Windows the WinSW service passes
// "%ProgramData%\Triboon\data"; WinSW doesn't reliably expand that, so without this the server would
// treat it as a LITERAL folder name and write data INSIDE the install dir (wiped on every upgrade),
// losing settings/users. Node exposes the real values (process.env.ProgramData), so expand them here —
// a no-op on Linux/Docker (paths like /data have no %VAR%).
if (process.env.TRIBOON_DATA && process.env.TRIBOON_DATA.includes('%')) {
  process.env.TRIBOON_DATA = process.env.TRIBOON_DATA.replace(/%([^%]+)%/g, (m, v) => process.env[v] || m);
}
const store = new Store();
// Background-flush throttles for the HOT, big, or high-frequency tables — every debounced flush
// re-serializes + rewrites the whole table on the event loop that also serves video bytes, and
// these tables were being rewritten every ~50ms of activity (watch beacons fire every 10s per
// viewer; tmdb-cache on every browse miss; the EPG/channel/library payloads are multi-MB). All of
// them are rebuildable or lose at most seconds of progress on a crash; settings/users/invites/
// trakt tokens are deliberately NOT throttled (and their writers call flush() explicitly anyway).
store.flushIntervals = {
  watch: 3000,             // ≤3s of playback position at risk on hard crash
  watchStats: 3000,        // finish ledger for the Settings Dashboard
  activityHistory: 10000,  // diagnostics
  verdicts: 10000,         // 6h-TTL health cache
  'debrid-memory': 10000,  // tiny capped (~50KB) cached-hash & season-pack memory
  'tmdb-cache': 15000,     // pure proxy cache
  'maturity-certs': 30000, // compact persisted rating verdicts (~60B/title, 7-day TTL)
  iptvcaches: 30000,       // channel lineups (8000+ channels), refreshed from the provider
  iptvcache: 30000,        // legacy single-source fallback
  epgcaches: 30000,        // XMLTV guide payloads
  epgcache: 30000,         // legacy single-source fallback
  xtreamepgcaches: 30000,  // Xtream guide payloads (up to 5000 entries per fetch)
  xtreamepgcache: 30000,   // legacy single-source fallback
  libitems: 5000,          // scan output (19K+ items on big libraries; SQLite is the read path)
  'audible-search': 15000, // audiobook search proxy cache
  'audible-browse': 20000, // audiobook discovery-row cache
  'audible-charts': 20000, // real Audible best-seller charts (scraped)
  'audiobook-avail': 20000, // 24h usenet-availability verdicts (discovery dead-end filter)
  'pubaudio-cache': 20000,  // 24h LibriVox/Archive discovery + search results (speeds up audiobooks)
  'audible-book': 30000,   // audiobook detail cache (effectively immutable)
  'audible-chapters': 30000, // audiobook chapter cache (effectively immutable)
};
const debug = require('./debug');
const story = require('./playback-log');
const auth = new Auth(store, process.env.TRIBOON_SECRET);
const settings = new SecureSettings(store, auth.secret);
debug.bindSettings(() => settings.get());
// Brief 137 (lead decision, owner yes): built-in subtitles are on by default from 3.5.6. Before
// 3.5.6 every settings save stored builtInSubtitlesEnabled=false, so a stored false was rarely a
// choice. Turn it on ONCE; the marker makes any "off" saved after this stick. A fresh install has
// nothing stored, so nothing is written for it.
const BUILT_IN_SUBTITLE_MIGRATION = 356;
function migrateBuiltInSubtitleSetting(s) {
  if (!s || typeof s !== 'object') return null;
  if (Number(s.builtInSubtitlesMigrated) >= BUILT_IN_SUBTITLE_MIGRATION) return null;
  if (s.builtInSubtitlesEnabled !== false) return null;
  const next = { ...s, builtInSubtitlesMigrated: BUILT_IN_SUBTITLE_MIGRATION };
  delete next.builtInSubtitlesEnabled;
  return next;
}
try {
  if (!settings.unreadable) {
    const migrated = migrateBuiltInSubtitleSetting(settings.get());
    if (migrated) {
      settings.set(migrated);
      console.log('[boot] built-in subtitles are now on (3.5.6); turn them off in Settings');
    }
  }
} catch (e) { console.error('[boot] built-in subtitle migration skipped: ' + debug.redact(String(e && e.message || e))); }
function transcode4kHardwareOnly(s = settings.get()) {
  return s.transcode4kHardwareOnly !== false;
}
function videoTranscodeAllowedSetting(s = settings.get()) {
  return !videoTranscodeEnvDisabled() && s.videoTranscodeEnabled !== false;
}
function applyTranscode4kPolicy(s = settings.get()) {
  setAllowSoftware4k(!transcode4kHardwareOnly(s));
  setVideoTranscodeEnabled(s.videoTranscodeEnabled !== false);
}
applyTranscode4kPolicy();
const verdicts = new VerdictCache(store);
const mounts = new Map(); // id -> virtual file
const scanStates = new Map(); // library id -> { running, startedAt, progress, ...summary }
const legacyThumbsCleaned = new Set(); // library ids already swept for legacy <lib>-<idx>.jpg thumbs this process
const thumbJobs = new Map(); // thumb path -> in-flight generation promise (no double-spawn)
const THUMB_CONCURRENCY = 2;
let thumbActive = 0;
const thumbWait = [];
function runThumbSlot(work) {
  return new Promise((resolve, reject) => {
    const start = () => {
      thumbActive += 1;
      Promise.resolve().then(work).then(resolve, reject).finally(() => {
        thumbActive -= 1;
        const next = thumbWait.shift();
        if (next) next();
      });
    };
    if (thumbActive < THUMB_CONCURRENCY) start();
    else thumbWait.push(start);
  });
}
const activitySessions = new Map(); // heartbeat-only "now watching"; short TTL, not the retained history
const presenceSessions = new Map(); // online presence (browsing OR watching), keyed `${uid}:${deviceId}`, short TTL
const remoteCommands = new Map(); // queued "Play on TV" commands, keyed `${uid}:${deviceId}`, short TTL
const REMOTE_CMD_TTL_MS = 60000;
const REMOTE_ACTIONS = new Set(['play_vod', 'play_live', 'pause', 'resume', 'toggle_pause', 'seek', 'stop']);
function presenceIsTv(row = {}) {
  if (row.isTv) return true;
  const s = `${row.deviceName || ''} ${row.device || ''}`;
  return /TriboonTV|Android TV|Google TV|Shield|Fire TV|Chromecast|Windows|Tizen|webOS|Roku/i.test(s);
}
function scrubRemoteItem(it) {
  if (!it || typeof it !== 'object') return null;
  const out = {};
  for (const k of ['key', 'type', 'title', 'epTitle', 'epLabel', 'poster', 'backdrop', 'imdbId', 'libId']) {
    if (it[k] !== undefined && it[k] !== null) out[k] = scrubActivityText(String(it[k]), k === 'poster' || k === 'backdrop' ? 300 : 180);
  }
  for (const k of ['tmdbId', 'year', 'season', 'episode', 'resume', 'localId', 'runtime', 'duration']) {
    const n = Number(it[k]);
    if (Number.isFinite(n) && n >= 0) out[k] = n;
  }
  return Object.keys(out).length ? out : null;
}
function pruneRemoteCommands(now = Date.now()) {
  for (const [key, list] of remoteCommands) {
    const keep = (list || []).filter((c) => c && now - (c.at || 0) <= REMOTE_CMD_TTL_MS);
    if (keep.length) remoteCommands.set(key, keep);
    else remoteCommands.delete(key);
  }
}
const DATA_DIR = process.env.TRIBOON_DATA || path.join(__dirname, '..', 'data');
const libraryDb = new LibraryDb(DATA_DIR);
const MAX_PROVIDER_CONNECTIONS = 150;
const ACTIVITY_TTL_MS = 45000;
const ACTIVITY_HISTORY_DAYS = 3;
const ACTIVITY_HISTORY_RETENTION_MS = ACTIVITY_HISTORY_DAYS * 24 * 60 * 60 * 1000;
const ACTIVITY_HISTORY_MAX_ROWS = 60; // a real ~3-day window, not just the last handful
const PRESENCE_TTL_MS = 70000; // ~3 missed 25s presence heartbeats before a device is dropped as offline

function effectiveOpenSubsKey(s = settings.get()) {
  const configured = String((s && s.openSubsKey) || '').trim();
  if (configured) return configured;
  return String(process.env.TRIBOON_WYZIE_KEY || '').trim() || null;
}

// Google Cast receiver application id. Default = Google's Default Media Receiver (CC1AD845): no
// registration, no HTTPS media, plays a plain tokened MP4/fMP4 URL — this is what Phase 1/3 ship,
// so the default MUST keep everything working. The owner registers a Custom Web Receiver in the
// Google Cast SDK Developer Console (pointed at https://<host>/cast/receiver) and drops the issued
// app-id into Settings (or TRIBOON_CAST_APP_ID) to switch on branding/subtitle-sidecar/adaptive.
// Both the web sender (setupCastContext) and the Android sender (CastOptionsProvider) read this id.
const DEFAULT_CAST_RECEIVER_APP_ID = 'CC1AD845';
function effectiveCastReceiverAppId(s = settings.get()) {
  const configured = String((s && s.castReceiverAppId) || process.env.TRIBOON_CAST_APP_ID || '').trim().toUpperCase();
  // Cast app-ids are 8 hex chars (custom) or the known default; ignore anything malformed and fall
  // back to the safe default so a bad setting can never brick casting.
  return /^[0-9A-F]{8}$/.test(configured) ? configured : DEFAULT_CAST_RECEIVER_APP_ID;
}

function advertisedLanOrigin() {
  const os = require('os');
  const found = [];
  for (const list of Object.values(os.networkInterfaces() || {})) {
    for (const n of list || []) {
      const ipv4 = n.family === 'IPv4' || n.family === 4;
      if (!ipv4 || n.internal || !n.address) continue;
      if (n.address.startsWith('172.17.') || n.address.startsWith('172.18.')) continue;
      found.push(n.address);
    }
  }
  const ip = found.find((addr) => addr.startsWith('10.') || addr.startsWith('192.168.')
    || /^172\.(1[6-9]|2\d|3[0-1])\./.test(addr)) || found[0];
  return ip ? `http://${ip}:${PORT}` : '';
}

// HLS output variant (Cast Phase 2). Feature-flagged OFF by default so the locked
// direct→remux→transcode ladder is unchanged unless the owner opts in (custom Cast receiver or
// AirPlay-to-m3u8 use cases). Enable with TRIBOON_HLS=1 or settings.hlsEnabled.
function hlsEnabled(s = settings.get()) {
  if (String(process.env.TRIBOON_HLS || '').trim() === '1') return true;
  return !!(s && s.hlsEnabled);
}

// Subtitle provider policy (admin-set): which providers search and which wins ties.
// 'wyzie-first' is the historical default (Wyzie's key-authenticated free tier +
// OpenSubtitles riding along for hash-exact wins). The '-only' modes disable the
// other provider entirely; the '-first' modes search both and give the primary a
// ranking edge on otherwise-comparable subtitles — the
// correctness signals (moviehash, exact release, right episode) still outrank the preference,
// so priority can never pick a wrong-episode/wrong-cut sub over a correct one.
const SUBTITLE_SOURCE_MODES = ['wyzie-first', 'opensubtitles-first', 'wyzie-only', 'opensubtitles-only'];
function subtitleSourceMode(s = settings.get()) {
  const v = String((s && s.subtitleSource) || '').trim();
  return SUBTITLE_SOURCE_MODES.includes(v) ? v : 'wyzie-first';
}
// OPTIONAL OpenSubtitles provider (hash-exact matching Wyzie can't do). Fully gated: returns
// null unless an API key + login are configured (settings first, env fallback for headless
// testing). When null, the Wyzie path runs exactly as before — zero behavior change.
function effectiveOpenSubtitles(s = settings.get()) {
  // Dashboard names FIRST (osApiKey/openSubsUser/openSubsPass are what Settings → Subtitles
  // saves) — the old openSubtitles* names only ever existed as internal spellings and made
  // dashboard-entered credentials silently inert (only the env vars worked). Both still read.
  const apiKey = String((s && (s.osApiKey || s.openSubtitlesApiKey)) || process.env.TRIBOON_OS_API_KEY || '').trim();
  const username = String((s && (s.openSubsUser || s.openSubtitlesUser)) || process.env.TRIBOON_OS_USER || '').trim();
  const password = String((s && (s.openSubsPass || s.openSubtitlesPass)) || process.env.TRIBOON_OS_PASS || '').trim();
  // All three required — LIVE-VERIFIED: /download returns 401 without a user token (the 406
  // "Invalid file_id" you get first is input validation, which makes key-only LOOK authorized
  // until a real file id is used). The key alone can only SEARCH; rows that can't download are
  // worse than no rows, so a key-only config keeps the provider off and the settings status
  // line says exactly what's missing.
  if (!apiKey || !username || !password) return null;
  return { apiKey, username, password, base: process.env.OPENSUBTITLES_BASE || undefined };
}
// OpenSubtitles download needs a short-lived JWT (≈24h). Cache it across requests so we don't
// burn the login rate limit; re-login on expiry or auth failure.
let _osTokenCache = null; // { token, baseUrl, at }
async function osBearer(cfg, { force = false } = {}) {
  if (!force && _osTokenCache && Date.now() - _osTokenCache.at < 20 * 3600000) return _osTokenCache;
  const login = await osLogin({ apiKey: cfg.apiKey, username: cfg.username, password: cfg.password, base: cfg.base });
  _osTokenCache = { token: login.token, baseUrl: login.baseUrl, at: Date.now() };
  return _osTokenCache;
}
async function collectStream(gen) {
  const chunks = [];
  for await (const c of gen) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  return Buffer.concat(chunks);
}
// ---- persistent OpenSubtitles VTT cache (data/subcache) ----
// OpenSubtitles downloads are QUOTA'D per day, and the per-mount cache dies with the mount — so
// rewatching/resuming the same title kept re-downloading identical files. Subtitle files are
// immutable per file_id: cache the converted VTT on disk forever (lang in the key because the
// mojibake decode is language-hinted). Bounded by a lazy oldest-first prune. Failures are
// swallowed everywhere — the cache is an accelerator, never a dependency.
const OS_SUB_CACHE_DIR = path.join(DATA_DIR, 'subcache');
const OS_SUB_CACHE_MAX_FILES = 600; // VTTs are ~50-200KB → worst case ~120MB
function osSubCachePath(fileId, lang) {
  return path.join(OS_SUB_CACHE_DIR, `os-${String(fileId).replace(/\W/g, '')}-${String(lang || 'en').replace(/\W/g, '').slice(0, 8)}.vtt`);
}
async function readOsSubCache(fileId, lang) {
  try {
    const vtt = await fs.promises.readFile(osSubCachePath(fileId, lang), 'utf8');
    return vtt && vtt.startsWith('WEBVTT') ? vtt : null;
  } catch { return null; }
}
function writeOsSubCache(fileId, lang, vtt) {
  if (!vtt || !vtt.startsWith('WEBVTT')) return;
  (async () => {
    await fs.promises.mkdir(OS_SUB_CACHE_DIR, { recursive: true });
    await fs.promises.writeFile(osSubCachePath(fileId, lang), vtt, 'utf8');
    const names = await fs.promises.readdir(OS_SUB_CACHE_DIR);
    if (names.length <= OS_SUB_CACHE_MAX_FILES) return;
    const stats = await Promise.all(names.map(async (n) => {
      try { const s = await fs.promises.stat(path.join(OS_SUB_CACHE_DIR, n)); return { n, at: s.mtimeMs }; }
      catch { return null; }
    }));
    const doomed = stats.filter(Boolean).sort((a, b) => a.at - b.at).slice(0, names.length - OS_SUB_CACHE_MAX_FILES);
    for (const d of doomed) fs.promises.rm(path.join(OS_SUB_CACHE_DIR, d.n), { force: true }).catch(() => {});
  })().catch(() => {});
}
// A no-hash auto-pick must not stay cached once we know the file's real fingerprint.
// The next Play then downloads the hash-exact subtitle instead of the popular stand-in.
function forgetNoHashSubtitles(vf) {
  if (!vf._osCache) return;
  for (const k of [...vf._osCache.keys()]) {
    if (String(k).endsWith(':auto:nohash') || String(k).endsWith(':nohash')) vf._osCache.delete(k);
  }
}
// Compute the OpenSubtitles moviehash on the mounted file (first+last 64KB + size), cached on
// the mount. Uses the lowest NNTP lane so it never competes with playback. Null on any failure.
// One shared job: publishing null before the read finished made every later caller give up.
function moviehashForMount(vf) {
  if (vf._moviehashJob) return vf._moviehashJob;
  if (vf._moviehash !== undefined) return Promise.resolve(vf._moviehash);
  vf._moviehashJob = (async () => {
    let hash = null;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 8000);
    if (timer.unref) timer.unref();
    try {
      const size = Number(vf.size) || 0;
      if (size >= 131072 && typeof vf.read === 'function') {
        const readOpts = { priority: 'background', signal: ac.signal };
        let head, tail;
        if (vf.sourceKind === 'debrid') {
          [head, tail] = await Promise.all([
            collectStream(vf.read(0, 65536, readOpts)),
            collectStream(vf.read(size - 65536, size, readOpts)),
          ]);
        } else {
          head = await collectStream(vf.read(0, 65536, readOpts));
          tail = await collectStream(vf.read(size - 65536, size, readOpts));
        }
        hash = moviehashFromChunks(head, tail, size) || null;
      }
    } catch { hash = null; }
    finally { clearTimeout(timer); }
    vf._moviehash = hash;
    vf._moviehashJob = null;
    if (hash) forgetNoHashSubtitles(vf);
    return hash;
  })();
  return vf._moviehashJob;
}
// Normalized OpenSubtitles variants for a mount. Never throws — any failure yields [] so the
// Wyzie results stand alone. Hash search runs first (best signal), id search as the fallback.
async function openSubtitlesVariantsForMount(vf, { imdbId, tmdbId, lang, season = null, episode = null, query = null, hashWaitMs = 2500 }) {
  const cfg = effectiveOpenSubtitles();
  if (!cfg) return [];
  try {
    // The moviehash needs a head+tail read of the mount. The CC menu caps that wait so the
    // list stays fast. Play waits longer before it calls in, then passes hashWaitMs 0.
    // usedHash is the fingerprint this search actually sent, so a no-hash list is never
    // stored as if it were the exact-file list.
    const wait = Math.max(0, Number(hashWaitMs) || 0);
    const moviehash = await Promise.race([
      moviehashForMount(vf).catch(() => null),
      new Promise((r) => { const t = setTimeout(() => r(null), wait); if (t.unref) t.unref(); }),
    ]);
    const usedHash = moviehash || '';
    const data = await osSearch({
      apiKey: cfg.apiKey, base: cfg.base, moviehash: usedHash,
      // Use the caller's query when provided: for a resolved EPISODE-level imdb the handler strips
      // SxxExx, and passing the RAW vf._subQuery here let osSearch re-derive season/episode and send
      // them ALONGSIDE the episode imdb — which OpenSubtitles treats as over-constrained and returns
      // ZERO (proven: episode-imdb + season/episode → 0; episode-imdb alone → 2). That was the OS
      // "not found" for no-show-imdb TV like Goosebumps: The Vanishing.
      imdbId, tmdbId, query: query != null ? query : (vf._subQuery || vf._q || ''), lang, season, episode,
    });
    const variants = (Array.isArray(data) ? data : []).map(osNormalize).filter((v) => v && v._osFileId);
    variants.usedHash = usedHash;
    return variants;
  } catch { return []; }
}

// WebVTT -> SRT for the sync engine's input (alass parses SRT reliably). Inverse of srtToVtt:
// drop the WEBVTT header, turn the millisecond dot back into a comma. Cue indices are optional.
function vttToSrt(vtt) {
  return String(vtt || '').replace(/^﻿/, '').replace(/\r/g, '')
    .replace(/^WEBVTT[^\n]*\n+/, '')
    // Hours are OPTIONAL in WebVTT cue times but REQUIRED in SRT — normalize "MM:SS.mmm" to
    // "00:MM:SS,mmm" (alass parses SRT strictly; hourless lines made auto-sync error out on
    // genuine-VTT subtitles while looking like "sync is broken" to the user).
    .replace(/(?:(\d{2,}):)?(\d{2}:\d{2})\.(\d{3})/g, (m0, h, ms, frac) => `${h || '00'}:${ms},${frac}`)
    // Drop VTT cue settings after the end time ("align:middle position:50%") — invalid in SRT.
    .replace(/(-->\s*\d{2,}:\d{2}:\d{2},\d{3})[^\n]*/g, '$1');
}
function sendSubtitleText(ctx, vtt, shift = 0, extraHeaders = {}) {
  const shifted = shift ? shiftVtt(vtt, shift) : String(vtt || '');
  const wantSrt = String(ctx.url.searchParams.get('format') || '').toLowerCase() === 'srt';
  if (wantSrt) {
    return send(ctx.res, 200, vttToSrt(shifted), { 'content-type': 'application/x-subrip; charset=utf-8', ...extraHeaders });
  }
  return send(ctx.res, 200, shifted, { 'content-type': 'text/vtt; charset=utf-8', ...extraHeaders });
}
// Align an already-fetched VTT to the mount's audio with alass, against the same localhost
// tokened stream URL ffmpeg already uses for embedded subs. Heavy (alass reads the audio via
// ffmpeg), so callers only invoke it for subs that aren't already in sync. Returns the corrected
// VTT; throws on failure so the caller falls back to the unsynced cue track.
// Thirty seconds of the first audio track, starting at atSec. alass then measures the gap
// in that slice. A longer slice that crosses a quiet gap, or the whole caption lined up
// against the opening, is what shoved the words to the wrong scene.
// A sync job that nobody waits for any more is stopped (brief 134 S3): its ffmpeg and alass
// children are killed, so a replaced or cut ask does not keep pulling audio beside the viewers.
// The job's stop signal and counters ({ signal, slices, audioSec }), set around it by the subtitle
// route (subSyncStop.run), so the slice functions keep their shape (phase4 pins them).
const subSyncStop = new (require('async_hooks').AsyncLocalStorage)();
function subSyncStopped() { return Object.assign(new Error('subtitle sync stopped'), { stopped: true }); }
function killOnStop(p, signal, reject) {
  if (!signal) return () => {};
  const onStop = () => { try { p.kill('SIGKILL'); } catch {} reject(subSyncStopped()); };
  if (signal.aborted) { onStop(); return () => {}; }
  signal.addEventListener('abort', onStop, { once: true });
  return () => signal.removeEventListener('abort', onStop);
}
// ffmpeg echoes its input URL in its errors, and the sync reads /api/stream/<mount>?t=<token>. Mask
// every token or key query value BEFORE the text is cut short: keeping only the tail used to drop
// "t=" and leave the token's end in the server log and the play story (brief 135). Kept inside this
// block, which tests and bench rigs slice out on its own.
function redactSyncError(text) {
  return String(text == null ? '' : text).replace(/([?&](?:t|token|access_token|api_?key|key|sig|signature)=)[^&\s'"]+/gi, '$1***');
}
function extractSyncSample(streamUrl, wavPath, atSec = 0, audioIndex = 0, durSec = 30) {
  const job = subSyncStop.getStore() || null;
  const signal = job && job.signal;
  const ff = detectFfmpeg();
  if (!ff) return Promise.reject(new Error('ffmpeg not available'));
  if (signal && signal.aborted) return Promise.reject(subSyncStopped());
  const at = Math.max(0, Number(atSec) || 0);
  const audio = Math.max(0, Math.min(15, parseInt(audioIndex, 10) || 0));
  const span = Math.max(1, Math.min(60, Number(durSec) || 30));
  if (job) { job.slices = (job.slices || 0) + 1; job.audioSec = (job.audioSec || 0) + span; }
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin'];
  if (at >= 1) args.push('-ss', at.toFixed(3));
  args.push('-i', streamUrl, '-t', String(span), '-map', `0:a:${audio}`, '-vn', '-ac', '1', '-ar', '16000', '-f', 'wav', wavPath);
  return new Promise((resolve, reject) => {
    const p = spawnResumePad(ff.path, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    let err = '';
    let settled = false;
    let unhook = () => {};
    const finish = (fn) => { if (settled) return; settled = true; clearTimeout(killer); unhook(); fn(); };
    unhook = killOnStop(p, signal, (e) => finish(() => reject(e)));
    const killer = setTimeout(() => {
      try { p.kill('SIGKILL'); } catch {}
      finish(() => reject(new Error('subtitle sync audio sample took too long')));
    }, 90000);
    p.stderr.on('data', (d) => { if (err.length < 2000) err += d.toString(); });
    p.on('error', (e) => finish(() => reject(e)));
    p.on('close', (code) => finish(() => {
      if (code === 0) resolve();
      else reject(new Error(`subtitle sync audio sample failed: ${redactSyncError(err).slice(-160)}`));
    }));
  });
}
// Measure the gap for one 30-second slice: pull that audio, hand alass only the lines
// from the same slice, and demand one clean shift back. Throws when the slice is unusable.
async function measureSubSyncWindow(dir, tag, streamUrl, windowed, audioIndex) {
  const fsp = fs.promises;
  const inSrt = path.join(dir, `in-${tag}.srt`);
  const outSrt = path.join(dir, `out-${tag}.srt`);
  const wav = path.join(dir, `ref-${tag}.wav`);
  await fsp.writeFile(inSrt, windowed.srt, 'utf8');
  await extractSyncSample(streamUrl, wav, windowed.originMs / 1000, audioIndex);
  await new Promise((resolve, reject) => {
    // --no-split keeps one offset for the whole movie. Framerate guessing
    // stretches that slice so the lines no longer share one gap, and we then
    // throw the correction away. Runner's Amazon caption was 5.2s behind;
    // guessing turned that into a scatter and the words stayed late.
    const p = spawnSubSync(wav, inSrt, outSrt, ['--no-split', '--disable-fps-guessing']);
    let err = '';
    const unhook = killOnStop(p, (subSyncStop.getStore() || {}).signal || null, reject);
    const killer = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} reject(new Error('subtitle sync took too long')); }, 60000);
    p.stderr.on('data', (d) => { if (err.length < 4000) err += d.toString(); });
    p.on('error', (e) => { clearTimeout(killer); unhook(); reject(e); });
    p.on('close', (code) => { clearTimeout(killer); unhook(); code === 0 ? resolve() : reject(new Error(`alass exited ${code}: ${redactSyncError(err).slice(-200)}`)); });
  });
  const out = await fsp.readFile(outSrt, 'utf8');
  // alass only re-times existing cues; a changed cue count (or empty output) means a corrupt
  // alignment — reject it so the caller falls back to the unsynced track instead of garbage.
  if (!subSyncResultOk(windowed.srt, out)) throw new Error('alass output failed the cue-count sanity check');
  const shiftMs = syncShiftMs(windowed.srt, out);
  if (shiftMs == null) throw new Error('subtitle sync offset was not a single gap');
  return shiftMs;
}
// The second try when the 30-second slices disagree: the same lines, with audio reaching
// SUBSYNC_PAD_MS past both ends (50s of audio for 30s of lines). When the words are 8s early,
// their speech sits 8s after the lines; a clip cut at the lines' own edges does not hold it, so
// alass locked onto a neighbouring line (result 126, alass 2.0.0 offline: at -10..+10s 7 of 42
// cases gave up or moved the words the wrong way; 0 of 42 with the padded clip). Only used after
// a disagreement: on a framerate-drifting caption the longer clip measured worse.
const SUBSYNC_PAD_MS = 10000;
function moveSrtTimes(srt, ms) {
  const add = Math.round(Number(ms) || 0);
  if (!add) return String(srt || '');
  return String(srt || '').replace(/(\d{2,}):(\d{2}):(\d{2}),(\d{3})/g, (m0, h, m, s, f) => {
    let n = Math.max(0, ((+h * 60 + +m) * 60 + +s) * 1000 + +f + add);
    const hh = Math.floor(n / 3600000); n -= hh * 3600000;
    const mm = Math.floor(n / 60000); n -= mm * 60000;
    const ss = Math.floor(n / 1000); n -= ss * 1000;
    return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')},${String(n).padStart(3, '0')}`;
  });
}
async function measurePaddedSyncWindow(dir, tag, streamUrl, windowed, audioIndex) {
  const fsp = fs.promises;
  // The clip starts at 0 or at least 1s in (extractSyncSample does not seek under 1s).
  const origin = Math.max(0, Number(windowed.originMs) || 0);
  const pad = origin - SUBSYNC_PAD_MS >= 1000 ? SUBSYNC_PAD_MS : origin;
  const lines = moveSrtTimes(windowed.srt, pad);
  const inSrt = path.join(dir, `in-${tag}.srt`);
  const outSrt = path.join(dir, `out-${tag}.srt`);
  const wav = path.join(dir, `ref-${tag}.wav`);
  await fsp.writeFile(inSrt, lines, 'utf8');
  await extractSyncSample(streamUrl, wav, (windowed.originMs - pad) / 1000, audioIndex, (30000 + pad + SUBSYNC_PAD_MS) / 1000);
  await new Promise((resolve, reject) => {
    const p = spawnSubSync(wav, inSrt, outSrt, ['--no-split', '--disable-fps-guessing']);
    let err = '';
    const unhook = killOnStop(p, (subSyncStop.getStore() || {}).signal || null, reject);
    const killer = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} reject(new Error('subtitle sync took too long')); }, 60000);
    p.stderr.on('data', (d) => { if (err.length < 4000) err += d.toString(); });
    p.on('error', (e) => { clearTimeout(killer); unhook(); reject(e); });
    p.on('close', (code) => { clearTimeout(killer); unhook(); code === 0 ? resolve() : reject(new Error(`alass exited ${code}: ${redactSyncError(err).slice(-200)}`)); });
  });
  const out = await fsp.readFile(outSrt, 'utf8');
  if (!subSyncResultOk(lines, out)) throw new Error('alass output failed the cue-count sanity check');
  const shiftMs = syncShiftMs(lines, out);
  if (shiftMs == null) throw new Error('subtitle sync offset was not a single gap');
  return shiftMs;
}
// How fast the offset changes, per 30s of subtitle time, from two measured slices. Only a
// framerate mismatch makes a real linear slide (PAL 25 vs 23.976/24 fps: about 1.2-1.3s every 30s),
// so anything else is two slices that grabbed different lines: no stretch. The value is snapped to
// the known ratio so slice noise cannot stretch a whole episode (a 1.2s disagreement used to move a
// 40:00 cue by 72s). Sign and spacing come from where the paired slice really was.
const FRAMERATE_DRIFT_MS_PER_30S = [30000 * (25 / 23.976 - 1), 30000 * (25 / 24 - 1), 30000 * (23.976 / 25 - 1), 30000 * (24 / 25 - 1)];
function subtitleDriftPer30s(shiftA, originA, shiftB, originB) {
  const spanMs = Number(originA) - Number(originB);
  if (!Number.isFinite(spanMs) || Math.abs(spanMs) < 15000) return 0;
  const per30 = ((Number(shiftA) - Number(shiftB)) * 30000) / spanMs;
  if (!Number.isFinite(per30)) return 0;
  let best = 0;
  let bestErr = Infinity;
  for (const r of FRAMERATE_DRIFT_MS_PER_30S) {
    const err = Math.abs(per30 - r) / Math.abs(r);
    if (err < bestErr) { bestErr = err; best = r; }
  }
  return bestErr <= 0.15 ? Math.round(best) : 0;
}
// The subtitle second of a slice's middle line (the slice's lines are timed from originMs).
function syncMedianLineSec(windowed) {
  const starts = [];
  const re = /(\d{2,}):(\d{2}):(\d{2}),(\d{3})\s*-->/g;
  let m;
  while ((m = re.exec(String((windowed && windowed.srt) || '')))) starts.push(((+m[1] * 60 + +m[2]) * 60 + +m[3]) * 1000 + +m[4]);
  const origin = Number(windowed && windowed.originMs) || 0;
  if (!starts.length) return origin / 1000;
  starts.sort((x, y) => x - y);
  const mid = Math.floor(starts.length / 2);
  const med = starts.length % 2 ? starts[mid] : (starts[mid - 1] + starts[mid]) / 2;
  return (origin + med) / 1000;
}
async function onDemandSubSync(vf, vtt, uid, atSec = 0, audioIndex = 0) {
  const os2 = require('os');
  const fsp = fs.promises;
  const dir = await fsp.mkdtemp(path.join(os2.tmpdir(), 'triboon-subsync-'));
  try {
    // Sample just before the playhead so a line that is early is still in the clip, then
    // only hand alass the cues from that same short clip. The gap it finds is applied to
    // the whole file. A long clip that crosses a quiet gap is what delayed every line.
    const at = Math.max(0, Number(atSec) || 0);
    const srt = vttToSrt(vtt);
    const spoken = speechWindow(srt, Math.round(Math.max(0, at - 30) * 1000));
    if (!spoken) throw new Error('subtitle sync could not find words near this minute');
    const origin = spoken.originMs / 1000;
    // &priority=background is critical: the sample pull uses this stream URL, and without an
    // explicit priority those reads classify as startup/seek — the TOP NNTP lane, which also
    // bypasses the active-player connection reserve — so enabling CC mid-playback would steal
    // connections from the live video and cause buffering. Local add-ins skip the HTTP hop.
    const selfUrl = localMediaInput(vf) || `http://127.0.0.1:${server.address().port}/api/stream/${vf.id}?t=${auth.streamToken(uid, vf.id)}&priority=background`;
    // The other side of the playhead slice: the tie-breaker, and the third slice of a padded retry.
    const tieAtFor = (hasBefore) => (hasBefore ? spoken.originMs + 30000
      : (spoken.originMs >= 30000 ? spoken.originMs - 30000 : spoken.originMs + 60000));
    // When the 30-second slices cannot agree, hear the same lines again with a padded clip (see
    // measurePaddedSyncWindow). Two padded slices that agree win; otherwise nothing is applied.
    let rescued = null;
    // A slice whose lines found no single gap is one more "no" vote. Anything else (a timeout, a
    // failed audio pull) still ends the try, so the handler's timeout and failure stops apply.
    const unalignedSlice = (e) => {
      if (!/not a single gap|cue-count/i.test(String(e && e.message))) throw e;
      return null;
    };
    const paddedRetry = async (why, witnessWin) => {
      const tieAt = tieAtFor(witnessWin && witnessWin.originMs < spoken.originMs);
      const tieWin = windowSrt(srt, tieAt, 30000);
      const wins = [spoken, witnessWin, tieWin ? { ...tieWin, originMs: tieAt } : null].filter(Boolean);
      // Two padded slices first; the third only when those two do not agree. Each padded slice
      // reads 50s of audio, so stopping early keeps the retry short beside the viewer.
      const xs = [];
      let pick = null;
      for (let k = 0; k < wins.length && !pick; k++) {
        xs.push(await measurePaddedSyncWindow(dir, `p${k}`, selfUrl, wins[k], audioIndex).catch(unalignedSlice));
        if (k >= 1) pick = pickAgreedSyncShift(xs.map((x) => (x == null ? NaN : x)));
      }
      if (!pick || pick.agreed < 2) throw new Error(why);
      const partner = xs.filter((x) => x != null && x !== pick.shiftMs)
        .sort((x, y) => Math.abs(x - pick.shiftMs) - Math.abs(y - pick.shiftMs))[0];
      rescued = { shiftMs: pick.shiftMs, partner: partner == null ? pick.shiftMs : partner };
      return pick.shiftMs;
    };
    let firstErr = null;
    let shiftMs = await measureSubSyncWindow(dir, 'a', selfUrl, spoken, audioIndex).catch((e) => {
      if (!/not a single gap|cue-count/i.test(String(e && e.message))) throw e;
      firstErr = e;
      return null;
    });
    // Second witness. Five lines in thirty seconds can lock onto the neighbouring line
    // when the gap is close to the spacing between lines (proven offline: a 5.2s-late
    // caption came back as 0.2s). The slice already played is cheap; the slice after the
    // playhead is the fallback. Sparse dialogue with no second slice keeps the single answer.
    const before = spoken.originMs >= 30000 ? windowSrt(srt, spoken.originMs - 30000, 30000) : null;
    const after = windowSrt(srt, spoken.originMs + 30000, 30000);
    const witness = before ? { ...before, originMs: spoken.originMs - 30000 }
      : (after ? { ...after, originMs: spoken.originMs + 30000 } : null);
    let agreed = 1;
    let driftMsPer30s = 0;
    let pairedShift = null;
    if (shiftMs == null && !witness) throw firstErr;
    if (shiftMs == null) {
      // The playhead slice gave no single gap: the padded clip hears it again.
      await paddedRetry(String(firstErr && firstErr.message), witness);
    } else if (witness) {
      const second = await measureSubSyncWindow(dir, 'b', selfUrl, witness, audioIndex);
      let paired = second;
      let pairedOrigin = witness.originMs;
      if (Math.abs(second - shiftMs) > 1500) {
        // One slice grabbed the next line (several seconds off) and the other did not.
        // A third slice breaks the tie. Two that agree win. The two witnesses sit a minute
        // apart and must agree closely (no framerate pair is that far apart and within 0.6s of
        // each other by accident: result 126 had two wrong slices 1.47s apart outvote a right
        // one). Otherwise the padded clip hears all three again; if that cannot agree either,
        // the correction is thrown away, so a real multi-second gap is not replaced by noise.
        const tieAt = tieAtFor(!!before);
        const tie = windowSrt(srt, tieAt, 30000);
        const third = tie ? await measureSubSyncWindow(dir, 'c', selfUrl, { ...tie, originMs: tieAt }, audioIndex).catch(unalignedSlice) : null;
        if (third != null && Math.abs(third - shiftMs) <= 1500) { paired = third; pairedOrigin = tieAt; }
        else if (third != null && Math.abs(third - second) <= 600) shiftMs = second;
        else await paddedRetry(`subtitle sync witnesses disagree (${shiftMs}ms vs ${second}ms)`, witness);
      }
      if (!rescued) {
        agreed = 2;
        pairedShift = paired;
        driftMsPer30s = subtitleDriftPer30s(shiftMs, spoken.originMs, paired, pairedOrigin);
      }
      if (driftMsPer30s) {
        // Two slices can look like a framerate slide by accident. Stretch the whole file only when
        // a slice two minutes away lands where that slide predicts.
        const farAt = spoken.originMs >= 150000 ? spoken.originMs - 120000 : spoken.originMs + 120000;
        const far = windowSrt(srt, farAt, 30000);
        const farShift = far ? await measureSubSyncWindow(dir, 'd', selfUrl, { ...far, originMs: farAt }, audioIndex).catch(() => null) : null;
        const predicted = shiftMs + (driftMsPer30s * (farAt - spoken.originMs)) / 30000;
        if (farShift == null || Math.abs(farShift - predicted) > 700) driftMsPer30s = 0;
      }
    }
    if (rescued) {
      shiftMs = rescued.shiftMs;
      agreed = 2;
      pairedShift = rescued.partner;
      driftMsPer30s = 0;
    }
    // A sub-400ms move is within what one slice can mis-measure. Keep it only when both slices
    // agree within 200ms; otherwise leave the words where they were.
    if (Math.abs(shiftMs) < 400 && !(pairedShift != null && Math.abs(pairedShift - shiftMs) <= 200)) shiftMs = 0;
    // The stretch pivots on the line the gap was measured at: alass reports the median gap of the
    // slice's lines, which belongs to its middle line, not to the slice's first second. Pivoting
    // 15-20s early left every line of a stretched file about 0.6-0.8s off (result 126).
    const anchor = driftMsPer30s ? syncMedianLineSec(spoken) : origin;
    return { vtt: shiftVtt(vtt, shiftMs / 1000, driftMsPer30s, anchor), shiftMs, originSec: origin, cues: spoken.count, agreed, driftMsPer30s };
  } finally {
    fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
// The sync engine the subtitle route calls. Tests swap in a stand-in (subSyncForTest) to count jobs
// and hold an answer past the 30 s socket cut without alass or real audio.
// cutGraceMs (brief 137, gate fault 6): how long a sync job keeps running after its last asker was
// cut off. A reverse proxy cuts slow asks (often at 60-100 s); the page and the TV app ask again on
// their next tick, so the retry rejoins the running job instead of pulling the audio again.
const subSyncEngine = { detect: () => detectSubSync(), run: onDemandSubSync, cutGraceMs: 30000 };
// Brief 135 Step 2b: the newest correction per file, subtitle row and audio track, across mounts. A page
// reload plays the same file on a new mount; near the measured minute it keeps the synced words at
// once instead of the raw ones while it measures again.
const subSyncByFile = new Map();
// The file inside the release is part of the key: a season pack is one release name for every
// episode, and an episode card asks with the show's IMDb id, so without it episode 2 took episode 1's
// synced words (second check 3.5.5).
function subSyncFileKey(vf, syncKey) { return `${subtitleReleaseName(vf) || vf.name}|${vf.name || ''}|${syncKey}`; }

function clampInt(value, fallback, min, max) {
  const n = parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function providerConnections(value, fallback = 16) {
  return clampInt(value, fallback, 1, MAX_PROVIDER_CONNECTIONS);
}

function normalizeProviders(list) {
  return (Array.isArray(list) ? list : []).map((p) => ({
    ...p,
    host: String(p.host || '').trim(),
    port: parseInt(p.port, 10) || 563,
    tls: p.tls !== false,
    user: String(p.user || ''),
    pass: String(p.pass || ''),
    connections: providerConnections(p.connections),
    backup: p.backup === true, // "Backup only": dialed only when every primary fails
  })).filter((p) => p.host);
}

function envProvider() {
  if (!process.env.NNTP_HOST) return null;
  return {
    host: process.env.NNTP_HOST,
    port: parseInt(process.env.NNTP_PORT || '563', 10),
    tls: (process.env.NNTP_TLS || 'true') === 'true',
    user: process.env.NNTP_USER || '',
    pass: process.env.NNTP_PASS || '',
    connections: providerConnections(process.env.NNTP_CONNECTIONS || '16'),
  };
}
function providerList() {
  if (process.env.TRIBOON_STORE_DEMO === '1') return [];
  const s = settings.get();
  const list = (s.providers && s.providers.length) ? normalizeProviders(s.providers) : [envProvider()].filter(Boolean);
  // NNTP pipelining rides the provider opts so getPool()'s key change rebuilds pools when the
  // owner saves the setting. The Streaming-performance setting wins; the TRIBOON_NNTP_PIPELINE
  // env stays as a fallback for deployments configured before the setting existed.
  const depth = normalizeStreamingPerformance(s.streamingPerformance || {}).nntpPipelineDepth
    || Math.min(4, Math.max(0, parseInt(process.env.TRIBOON_NNTP_PIPELINE || '0', 10) || 0));
  for (const p of list) p.pipelineDepth = depth;
  return list;
}

function normalizeStreamingPerformance(raw = {}) {
  // Legacy cosmetic profiles (fast/balanced/large) fold into 'auto'; intent presets are capacity-relative.
  const profile = ['auto', 'quality', 'concurrency', 'custom'].includes(raw.profile) ? raw.profile : 'auto';
  const mix = ['1080p', '4k', 'mixed'].includes(raw.streamMix) ? raw.streamMix : 'mixed';
  return {
    profile,
    expectedUsers: clampInt(raw.expectedUsers, 4, 1, 50),
    remoteUsers: clampInt(raw.remoteUsers, 0, 0, 50),
    streamMix: mix,
    serverDownloadMbps: clampInt(raw.serverDownloadMbps, 0, 0, 100000),
    serverUploadMbps: clampInt(raw.serverUploadMbps, 0, 0, 100000),
    buffer1080Sec: clampInt(
      (Number(raw.buffer4kSec) === 90 && (raw.buffer1080Sec == null || Number(raw.buffer1080Sec) === 180))
        ? 200 : raw.buffer1080Sec,
      200, 30, 600,
    ),
    buffer4kSec: clampInt(
      (Number(raw.buffer4kSec) === 90 && (raw.buffer1080Sec == null || Number(raw.buffer1080Sec) === 180))
        ? 200 : raw.buffer4kSec,
      200, 30, 360,
    ),
    startupReservePct: clampInt(raw.startupReservePct, 25, 10, 50),
    maxConnPerStream1080: clampInt(raw.maxConnPerStream1080, 12, 4, 60),
    maxConnPerStream4k: clampInt(raw.maxConnPerStream4k, 20, 6, 80),
    healthProbeLimit: clampInt(raw.healthProbeLimit, 6, 2, 12),
    // Device-side preload budget (MB) for the Android native pre-cache: how many opening bytes a
    // TV may pull ahead of press-play (detail-open and Up Next). 0 disables. Owner-tunable so a
    // slow uplink isn't taxed by speculative fetches; the on-device LRU cap is a client concern.
    devicePreloadMb: clampInt(raw.devicePreloadMb, 12, 0, 64),
    // NNTP pipelining depth: how many article requests each connection keeps on the wire for
    // LOW-LANE work (read-ahead/background only; player lanes never share a socket). 0 = off.
    // Capped at 4 — the bench curve flattens past it and deeper stacks make cancels expensive.
    nntpPipelineDepth: clampInt(raw.nntpPipelineDepth, 0, 0, 4),
    // Disk copy of articles already downloaded. Off until the owner turns it on,
    // so a small Unraid appdata drive does not fill by surprise.
    segmentCacheEnabled: raw.segmentCacheEnabled === true,
    segmentCacheGb: clampInt(raw.segmentCacheGb, 10, 1, 200),
    measuredMbpsPerConn: Math.max(0, Math.min(1000, Number(raw.measuredMbpsPerConn) || 0)),
    measuredConnCap: clampInt(raw.measuredConnCap, 0, 0, 1000),
    connectionMode: raw.connectionMode === 'custom' ? 'custom' : 'auto',
  };
}

function applyDurableCaches(perf = normalizeStreamingPerformance(settings.get().streamingPerformance || {})) {
  configureNzbStore(path.join(DATA_DIR, 'nzb-cache'));
  configureMountMap(path.join(DATA_DIR, 'mount-map'));
  const gb = perf.segmentCacheGb > 0 ? perf.segmentCacheGb : 10;
  configureSegmentDisk({
    dir: path.join(DATA_DIR, 'segment-cache'),
    enabled: perf.segmentCacheEnabled === true,
    maxBytes: gb * 1024 * 1024 * 1024,
  });
}

function totalProviderConnections(provs = providerList()) {
  return provs.reduce((n, p) => n + providerConnections(p.connections), 0);
}

const lastMeasuredProviderSpeed = { mbpsPerConn: 0, connCap: 0, at: 0 };

function livePipeSnapshot() {
  try {
    if (!pool || !pool.meter) return { houseMbps: 0, mbpsPerConn: 0, at: 0, samples: 0 };
    return pool.meter.snapshot();
  } catch {
    return { houseMbps: 0, mbpsPerConn: 0, at: 0, samples: 0 };
  }
}

function streamingRuntimeProfile() {
  const perf = normalizeStreamingPerformance(settings.get().streamingPerformance || {});
  const totalConnections = totalProviderConnections();
  const usableConnections = Math.max(0, Math.floor(totalConnections * 0.85));
  const reserveConnections = usableConnections
    ? Math.max(2, Math.ceil(usableConnections * perf.startupReservePct / 100))
    : 0;
  const live = livePipeSnapshot();
  const liveFresh = live.at > 0 && (Date.now() - live.at) < 15000 && live.mbpsPerConn > 0;
  const savedMbps = Number(perf.measuredMbpsPerConn) > 0
    ? Number(perf.measuredMbpsPerConn)
    : (Number(lastMeasuredProviderSpeed.mbpsPerConn) || 0);
  const measuredMbpsPerConn = liveFresh ? live.mbpsPerConn : savedMbps;
  const measuredConnCap = Number(perf.measuredConnCap) > 0
    ? Number(perf.measuredConnCap)
    : (Number(lastMeasuredProviderSpeed.connCap) || 0);
  return {
    ...perf,
    totalConnections,
    usableConnections,
    reserveConnections,
    measuredMbpsPerConn,
    measuredConnCap,
    liveHouseMbps: live.houseMbps || 0,
    liveMbpsPerConn: live.mbpsPerConn || 0,
  };
}

// Throttle the per-Range rebalance: the stream handler fired pipeline.rebalancePlaybackWindows() on
// EVERY byte-range request (ffmpeg's demuxer + browser players issue many), each snapshotting all
// mounts. Read-ahead windows are advisory sizing already applied at commit + on mount lifecycle, so
// 1s staleness is harmless — this removes redundant work from the hottest streaming path. (P14: this
// changes only WHEN windows recompute on the stream path, never the capacity math.)
let _lastStreamRebalance = 0;
// Gzip buffers for compressible static assets, keyed by full path; entry invalidated on size/mtime
// change so an edit/redeploy re-compresses. The ~1.2MB UI gzips ~3.9x smaller.
const _staticGzipCache = new Map();

// Approximate per-stream bitrate (Mbps) implied by a GB release-size cap over a typical feature
// runtime. 1 GB ≈ 8192 Mbit; assume ~2h. e.g. a 40 GB 4K cap ≈ 45 Mbps, a 20 GB 1080p cap ≈ 23 Mbps.
function bitrateFromSizeGb(gb, runtimeSec = 7200) {
  const n = Number(gb) || 0;
  if (n <= 0 || runtimeSec <= 0) return 0;
  return (n * 8192) / runtimeSec;
}
function recommendStreamingPerformance(input = {}, s = settings.get()) {
  const current = normalizeStreamingPerformance({ ...(s.streamingPerformance || {}), ...input });
  const providers = normalizeProviders(s.providers || []);
  if (!providers.length) {
    const env = envProvider();
    if (env) providers.push(env);
  }
  const totalConnections = providers.reduce((n, p) => n + providerConnections(p.connections), 0);
  const usableConnections = Math.max(0, Math.floor(totalConnections * 0.85));
  const reservePct = totalConnections >= 80 ? 20 : 25;
  const reserveConnections = usableConnections ? Math.max(2, Math.ceil(usableConnections * reservePct / 100)) : 0;
  // Intent presets scale with the server's REAL capacity (never hardcoded numbers): "quality" plans
  // for fewer concurrent streams (each gets a bigger share + deeper buffer), "concurrency" plans for
  // more. Everything still derives from total connections, so 40 and 300 both get sane numbers.
  const planUsers = current.profile === 'quality' ? Math.max(1, Math.ceil(current.expectedUsers / 2))
    : current.profile === 'concurrency' ? Math.max(1, Math.ceil(current.expectedUsers * 1.5))
    : current.expectedUsers;
  const bufferScale = current.profile === 'quality' ? 1.25 : current.profile === 'concurrency' ? 0.85 : 1;
  const activeBudget = Math.max(0, usableConnections - reserveConnections);
  const perUser = planUsers ? Math.max(1, Math.floor(activeBudget / planUsers)) : activeBudget;

  const mixMbps = current.streamMix === '4k' ? 55 : current.streamMix === '1080p' ? 12 : 28;
  const usableDown = current.serverDownloadMbps ? current.serverDownloadMbps * 0.8 : 0;
  const projectedDown = current.expectedUsers * mixMbps;
  const tightDownload = usableDown > 0 && projectedDown > usableDown * 0.75;
  const generousDownload = usableDown > 0 && projectedDown < usableDown * 0.45;

  const rec1080 = Math.max(4, Math.min(24, perUser >= 16 ? 14 : perUser >= 10 ? 12 : perUser >= 6 ? 8 : 6));
  const rec4k = Math.max(6, Math.min(36, perUser >= 24 ? 24 : perUser >= 16 ? 18 : perUser >= 10 ? 14 : 10));
  const buffer1080Sec = clampInt(Math.round((tightDownload ? 120 : 200) * bufferScale), 200, 30, 600);
  const buffer4kSec = clampInt(Math.round((tightDownload ? 120 : 200) * bufferScale), 200, 30, 360);
  const remotePerStreamMbps = current.remoteUsers && current.serverUploadMbps
    ? Math.max(1, Math.floor((current.serverUploadMbps * 0.8) / current.remoteUsers))
    : 0;

  const warnings = [];
  if (!providers.length) warnings.push('Add at least one usenet provider before applying a streaming profile.');
  if (!current.serverDownloadMbps) warnings.push('Server download speed is unknown, so download pressure is estimated from connections only.');
  if (current.remoteUsers && !current.serverUploadMbps) warnings.push('Remote users need an upload speed value for a reliable remote-stream recommendation.');
  if (tightDownload) warnings.push('Projected playback load is close to the safe download budget; read-ahead should stay conservative.');
  if (totalConnections && perUser < 6) warnings.push('Connection budget per user is tight; add provider connections or lower expected simultaneous users.');
  if (remotePerStreamMbps && remotePerStreamMbps < 20 && current.streamMix !== '1080p') warnings.push('Remote upload budget is low for 4K; use per-user quality caps for remote users.');

  // Phase 2 — feed the Max release size caps + measured provider speed/cap into the recommendation.
  const manualCaps = s.sizeCapMode === 'manual';
  const br4k = manualCaps && Number(s.sizeCap4kGb) > 0 ? Math.max(20, Math.min(120, Math.round(bitrateFromSizeGb(s.sizeCap4kGb)))) : 55;
  const br1080 = manualCaps && Number(s.sizeCap1080Gb) > 0 ? Math.max(8, Math.min(60, Math.round(bitrateFromSizeGb(s.sizeCap1080Gb)))) : 18;
  const measuredPerConn = Number(input.measuredMbpsPerConn) > 0 ? Number(input.measuredMbpsPerConn) : 0;
  const measuredCap = clampInt(input.measuredConnCap, 0, 0, 1000);
  // Size per-stream connections for the PEAK bitrate (VBR 4K spikes well above its average), so a
  // latency dip on a connection or two can't drop fill below the playback rate. 4K gets a higher
  // floor — running a high-bitrate stream on a handful of connections is what let the buffer drain
  // to zero mid-movie even with hundreds of connections idle.
  // A measured connection cap is a hard ceiling — usable capacity can't exceed what the account accepts.
  const effTotal = measuredCap > 0 ? Math.min(totalConnections || measuredCap, measuredCap) : totalConnections;
  const effUsable = Math.max(0, Math.floor(effTotal * 0.85));
  const effActive = Math.max(0, effUsable - (effUsable ? Math.max(2, Math.ceil(effUsable * reservePct / 100)) : 0));
  // Per-stream connections = your fair SHARE of the active budget for the number of streams the chosen
  // intent plans for, but never below what sustains the PEAK bitrate. This is what makes the preset
  // scale with capacity: fewer planned streams → bigger share → richer streams; more → more viewers fit.
  const share = planUsers ? Math.floor(effActive / planUsers) : effActive;
  // Same honest per-line figure Auto sizes sockets from (the saved test is derated), so the ceiling
  // we recommend can actually carry the peak bitrate of one stream.
  const sizingPerConn = measuredPerConn > 0 ? sizingMbpsPerConn({ measuredMbpsPerConn: measuredPerConn }) : 0;
  const floor1080 = sizingPerConn > 0 ? Math.ceil((br1080 * 1.6) / sizingPerConn) : rec1080;
  const floor4k = sizingPerConn > 0 ? Math.ceil((br4k * 2.5) / sizingPerConn) : rec4k;
  const perStream1080 = Math.max(6, Math.min(24, Math.max(floor1080, share)));
  const perStream4k = Math.max(12, Math.min(40, Math.max(floor4k, share)));
  // Simultaneous viewers are limited by the SMALLER of two ceilings:
  //   (1) connections — each stream needs perStream connections out of the active budget; and
  //   (2) throughput — total deliverable Mbps ÷ the per-stream bitrate. Deliverable is the min of
  //       what the connections can pull (measured per-conn × active connections) and what the
  //       server's internet line can carry (entered download Mbps × 0.8). Whichever is the real wall.
  const connThroughputMbps = measuredPerConn > 0 ? effActive * measuredPerConn : 0;
  let deliverableMbps = 0;
  if (connThroughputMbps && usableDown) deliverableMbps = Math.min(connThroughputMbps, usableDown);
  else deliverableMbps = connThroughputMbps || usableDown || 0; // fall back to whichever is known
  const byConns = (perStream, n) => (perStream ? Math.floor(n / perStream) : 0);
  const byRate = (br) => (deliverableMbps ? Math.floor(deliverableMbps / br) : Infinity);
  const maxSimultaneous1080 = Math.max(0, Math.min(byConns(perStream1080, effActive), byRate(br1080)));
  const maxSimultaneous4k = Math.max(0, Math.min(byConns(perStream4k, effActive), byRate(br4k)));
  if (measuredCap > 0 && totalConnections > measuredCap) {
    warnings.push(`Providers accept about ${measuredCap} connections but ${totalConnections} are configured — lower per-account connection counts to <= ${measuredCap} to avoid "too many connections" stalls.`);
  }
  if (!current.serverDownloadMbps) {
    warnings.push('Enter your server download speed (Mbps) — it caps how many simultaneous streams your internet line can carry, so the viewer estimate is connection-only until you add it.');
  }

  const recommendation = normalizeStreamingPerformance({
    ...current,
    profile: ['quality', 'concurrency'].includes(current.profile) ? current.profile : 'auto',
    startupReservePct: reservePct,
    buffer1080Sec,
    buffer4kSec,
    maxConnPerStream1080: perStream1080,
    maxConnPerStream4k: perStream4k,
    healthProbeLimit: perUser < 6 ? 4 : 6,
    measuredMbpsPerConn: current.measuredMbpsPerConn || lastMeasuredProviderSpeed.mbpsPerConn || 0,
    measuredConnCap: current.measuredConnCap || lastMeasuredProviderSpeed.connCap || 0,
    connectionMode: current.connectionMode === 'custom' ? 'custom' : 'auto',
  });

  return {
    ok: true,
    recommendation,
    capacity: {
      providers: providers.length,
      totalConnections,
      usableConnections,
      reserveConnections,
      playbackConnections: activeBudget,
      perUserConnections: perUser,
      projectedDownloadMbps: projectedDown,
      usableDownloadMbps: usableDown ? Math.floor(usableDown) : 0,
      remotePerStreamMbps,
      maxSimultaneous1080,
      maxSimultaneous4k,
      streamBitrate1080: br1080,
      streamBitrate4k: br4k,
      deliverableMbps: Math.round(deliverableMbps) || 0,
      measuredMbpsPerConn: measuredPerConn || 0,
      measuredConnCap: measuredCap || 0,
      liveHouseMbps: livePipeSnapshot().houseMbps || 0,
      liveMbpsPerConn: livePipeSnapshot().mbpsPerConn || 0,
    },
    warnings,
  };
}

// Live provider speed probe (the "Test speed" button). It opens its own short-lived
// connections, separate from playback, and never more than a handful. Dialing the
// whole plan to "find the cap" is what makes the account answer 480. Closed in finally.
const SPEEDTEST_GROUPS = ['alt.binaries.boneless', 'alt.binaries.teevee', 'alt.binaries.moovee', 'alt.binaries.hdtv', 'alt.binaries.misc'];
const SPEEDTEST_MAX_CONNS = 4;      // a speed test must not log into the whole plan
const SPEEDTEST_SAMPLE_CONNS = 4;   // throughput sample — same handful, then close them
const speedTestInFlight = new Set(); // provider indices being speed-tested — one at a time per provider
function isTooManyConnections(e) { return /too many connection|\b502\b/i.test(String((e && e.message) || e)); }
// The pool entries (current pool plus retired pools) that dial the SAME account as provider p.
// Matched by identity, not list index: the pool skips accounts with no login, so pool.providers[i]
// can be another account. Not certain (a duplicate account in the list, or two entries in one
// pool) → the caller releases nothing and keeps the old behaviour.
function speedTestPoolEntries(p) {
  const id = (o) => (o ? [String(o.host || '').trim().toLowerCase(), Number(o.port) || 0, String(o.user || ''), o.tls !== false].join('\n') : '');
  const want = id(p);
  if (providerList().filter((o) => id(o) === want).length !== 1) return { certain: false, entries: [] };
  const entries = [];
  for (const pl of [pool, ...retiredPools.keys()]) {
    if (!pl || !Array.isArray(pl.providers)) continue;
    const hits = pl.providers.filter((pp) => id(pp.opts) === want);
    if (hits.length > 1) return { certain: false, entries: [] };
    entries.push(...hits);
  }
  return { certain: true, entries };
}
// "Playback is active" for the speed test (lead decision, S3-1): an open player read on a Usenet
// mount, or a Triboon player's heartbeat inside its TTL (sent every 10 s, paused or with a full
// buffer too). A recent read alone does not count. Gap: an outside (Jellyfin) client that closed
// its request is not seen; the server keeps no Jellyfin playback-report time stamp.
function speedTestPlaybackActive(now = Date.now()) {
  for (const vf of mounts.values()) if (vf && !vf._local && (Number(vf._activeStreamReads) || 0) > 0) return true;
  for (const row of activitySessions.values()) {
    if (row && row.type !== 'live' && now - (Number(row.updatedAt) || 0) <= ACTIVITY_TTL_MS) return true;
  }
  return false;
}
async function speedTestProvider(p, { targetConns, sampleMs = 3500 } = {}) {
  const configured = providerConnections(p.connections);
  // Never open MORE than the provider's configured cap — testing past it would violate the very
  // limit the admin set (and trip the provider's "too many connections"). The ceiling is the
  // configured count, not SPEEDTEST_MAX_CONNS.
  const want = clampInt(targetConns, configured, 1, Math.min(configured, SPEEDTEST_MAX_CONNS));
  const conns = [];
  let capHit = false;
  const openOne = async () => {
    const c = new NntpConnection({ ...p, connectTimeoutMs: 8000, commandTimeoutMs: 12000 });
    try { await c.connect(); conns.push(c); return c; }
    catch (e) { try { c.close(); } catch {} if (isTooManyConnections(e)) { capHit = true; return null; } if (!conns.length) throw e; return null; }
  };
  try {
    // Phase A — open a SMALL sample first and measure throughput on these FRESH connections, BEFORE
    // the (possibly long) full cap-open below can let early connections idle out. Sampling on
    // stale first-opened connections is what made a 100-connection provider read 0 Mbps.
    const sampleTarget = Math.min(want, SPEEDTEST_SAMPLE_CONNS);
    for (let i = 0; i < sampleTarget; i++) { if (!(await openOne())) break; }
    if (!conns.length) throw new Error('could not open any connection');
    const sampledConns = conns.length;
    const rtt0 = Date.now();
    try { await conns[0].stat('triboon-speedtest@invalid'); } catch {}
    const rttMs = Date.now() - rtt0;
    let group = null;
    for (const g of SPEEDTEST_GROUPS) {
      try {
        const r = await conns[0]._cmd(`GROUP ${g}`);
        if (r.status.startsWith('211')) {
          const [, count, first, last] = r.status.trim().split(/\s+/).map(Number);
          if (count > 1000) { group = { name: g, first, last }; break; }
        }
      } catch {}
    }
    let mbsPerConn = 0, articles = 0;
    if (group) {
      const sample = conns.slice(0, sampledConns);
      const t0 = Date.now(); let bytes = 0;
      await Promise.all(sample.map(async (c) => {
        try { await c._cmd(`GROUP ${group.name}`); } catch { return; }
        while (Date.now() - t0 < sampleMs) {
          try {
            const win = Math.min(group.last - group.first, 500000);
            const art = group.last - Math.floor(Math.random() * win);
            const r = await c._cmd(`BODY ${art}`, true);
            if (r.status.startsWith('222')) { bytes += r.body.length; articles++; }
          } catch { if (!c.alive) return; }
        }
      }));
      const secs = Math.max(0.1, (Date.now() - t0) / 1000);
      mbsPerConn = sample.length ? (bytes / 1e6 / secs) / sample.length : 0;
    }
    return {
      ok: true, host: p.host,
      configured,
      connections: conns.length,             // how many actually opened = real usable for this provider
      connCap: capHit ? conns.length : null,  // set only when the provider refused below the configured count
      capHit,                                 // true = configured count exceeds the plan's real limit
      sampledConns,
      rttMs,
      mbpsPerConn: +(mbsPerConn * 8).toFixed(1),
      mbpsTotal: +(mbsPerConn * 8 * conns.length).toFixed(1), // projected across all opened connections
      articles,
      group: group ? group.name : null,
    };
  } finally {
    for (const c of conns) { try { c.close(); } catch {} }
  }
}

let pool = null, poolKey = '';
// A replaced pool is RETIRED, not closed: running streams keep reading through it until their
// mounts end (owner decision D-05), then it closes. Nothing else may close a pool under a live
// mount — that cuts every running stream (S3-1).
const retiredPools = new Map(); // NntpPool -> retiredAt
const RETIRED_POOL_BUSY_GRACE_MS = 2 * 60000;
// Everything that changes how the pool dials. The password enters only as a one-way
// fingerprint; this key is never logged.
function poolKeyFor(list) {
  return JSON.stringify(list.map((p) => [[p.host, p.port, p.user, p.connections, p.pipelineDepth || 0, p.backup === true],
    p.tls !== false, poolPassFingerprint(p.pass)]));
}
function poolPassFingerprint(pass) {
  return require('crypto').createHash('sha256').update(String(pass || '')).digest('hex').slice(0, 16);
}
function mountPoolOf(vf) {
  if (!vf) return null;
  if (vf.pool) return vf.pool;
  if (Array.isArray(vf.vols)) for (const v of vf.vols) if (v && v.pool) return v.pool;
  return null;
}
function retirePool(old) {
  if (!old) return;
  if (!retiredPools.has(old)) retiredPools.set(old, Date.now());
  closeIdleRetiredPools();
}
// Close each retired pool once no mount still reads through it. A pool that still has work in
// flight (a mount being built when the pool was replaced) gets a short grace first.
function closeIdleRetiredPools(now = Date.now()) {
  for (const [old, at] of retiredPools) {
    if (old === pool) { retiredPools.delete(old); continue; }
    let used = false;
    for (const vf of mounts.values()) if (mountPoolOf(vf) === old) { used = true; break; }
    if (used) continue;
    let busy = false;
    try { const st = old.stats(); busy = (st.inUse || 0) > 0 || (st.queued || 0) > 0; } catch {}
    if (busy && now - at < RETIRED_POOL_BUSY_GRACE_MS) continue;
    retiredPools.delete(old);
    try { old.close(); } catch {}
  }
}
// After a settings save: retire the pool now when the providers changed, so a removed account
// is not left logged in; otherwise keep it.
function retirePoolIfProvidersChanged() {
  if (!pool) return;
  let key = '';
  try { key = poolKeyFor(providersReadyToDial(providerList())); } catch { key = ''; }
  if (key && key === poolKey) return;
  const old = pool;
  pool = null; poolKey = '';
  retirePool(old);
}
function getPool() {
  // This PC keeps a copy of the house logins. A local boot used to dial Usenet
  // and the provider dropped the TV. Set TRIBOON_SKIP_USENET=1 to open the page only.
  if (process.env.TRIBOON_SKIP_USENET === '1') {
    const e = new Error('usenet is paused on this copy');
    e.status = 409;
    throw e;
  }
  const list = providersReadyToDial(providerList());
  if (!list.length) { const e = new Error('no usenet provider configured'); e.status = 409; throw e; }
  const key = poolKeyFor(list);
  if (pool && poolKey === key) return pool;
  if (pool) retirePool(pool);
  poolKey = key;
  pool = new NntpPool(list, Math.max(...list.map((p) => providerConnections(p.connections))));
  // Nothing is playing yet, so keep a single login. Play raises this to the
  // admin handful. The account plan stays a ceiling, not the number we dial.
  try { pool.setPlaybackOpenCap(1); } catch {}
  pool.warm(1); // one login on the first account; do not AUTH every provider at boot
  return pool;
}

// Admin "max release size" caps. ONLY manual mode hard-hides releases — hiding must be an
// explicit admin decision. auto (default) applies NO hard cap: the press-play size shaping
// in scoring.js already keeps oversized releases from winning auto-pick, but they stay
// findable in Sources. (The old auto mode invented caps from connection count and silently
// hid every 50GB+ remux — "I can't find any big 4K movies" with nothing to explain why.)
function sizeCaps() {
  const s = settings.get();
  if ((s.sizeCapMode || 'auto') !== 'manual') return {};
  return {
    maxSizeGb4k: Number(s.sizeCap4kGb) > 0 ? Number(s.sizeCap4kGb) : undefined,
    maxSizeGb1080: Number(s.sizeCap1080Gb) > 0 ? Number(s.sizeCap1080Gb) : undefined,
  };
}

// Admin scoring tweaks (TRaSH-style custom-formats lite): custom group tiers override the
// built-in tiers; keyword=score pairs extend the weights. Empty settings = pure defaults.
function sameScoringGroups(a, b) {
  const norm = (arr) => [...(arr || [])].map((g) => String(g).trim().toLowerCase()).filter(Boolean).sort();
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
}
function sameScoringKeywords(a, b) {
  const norm = (arr) => [...(arr || [])]
    .map((k) => `${String((k && k.term) || '').trim().toLowerCase()}=${Number(k && k.score)}`)
    .filter((x) => !x.startsWith('='))
    .sort();
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
}
function scoringIsFactory(s) {
  return s.scoringCustom !== true;
}
function effectiveSavedScoringLists(s) {
  // Legacy settings stored `[]` to mean "same as factory default" when only another field changed.
  // New saves store `scoringExactLists: true` so intentionally removing defaults (even down to `[]`)
  // is preserved faithfully across restarts and UI reloads.
  const exact = s.scoringExactLists === true;
  const trusted = Array.isArray(s.scoringGroupsTrusted)
    ? ((exact || s.scoringGroupsTrusted.length) ? s.scoringGroupsTrusted : DEFAULT_TRUSTED_GROUPS.slice())
    : DEFAULT_TRUSTED_GROUPS.slice();
  const avoid = Array.isArray(s.scoringGroupsAvoid)
    ? ((exact || s.scoringGroupsAvoid.length) ? s.scoringGroupsAvoid : DEFAULT_AVOID_GROUPS.slice())
    : DEFAULT_AVOID_GROUPS.slice();
  const keywords = Array.isArray(s.scoringKeywords) ? s.scoringKeywords : [];
  const disabled = Array.isArray(s.scoringDisabledRules)
    ? s.scoringDisabledRules.filter((id) => VALID_BUILTIN_RULE_IDS.has(String(id)))
    : [];
  // Keep the CAM toggle and CAM keyword row in sync so there is never a split brain.
  const hasCamKw = keywords.some((k) => isCamKeywordTerm(k && k.term));
  const disabledSet = new Set(disabled);
  if (!hasCamKw) disabledSet.add('cam');
  return { trusted, avoid, keywords, disabledRules: [...disabledSet] };
}
function scoringPrefs() {
  const s = settings.get();
  if (scoringIsFactory(s)) return {};
  const { trusted, avoid, keywords, disabledRules } = effectiveSavedScoringLists(s);
  return {
    customScoring: {
      replaceDefaultGroups: s.scoringExactLists === true,
      groupsTrusted: trusted,
      groupsAvoid: avoid,
      keywords,
      disabledRules,
    },
  };
}
function scoringForUi(s) {
  const meta = {
    scoringBuiltinRules: BUILTIN_SCORING_RULES,
    scoringDefaults: {
      trusted: DEFAULT_TRUSTED_GROUPS.slice(),
      avoid: DEFAULT_AVOID_GROUPS.slice(),
      keywords: DEFAULT_SCORING_KEYWORDS.map((k) => ({ ...k })),
    },
  };
  if (scoringIsFactory(s)) {
    return {
      ...meta,
      scoringCustom: false,
      scoringGroupsTrusted: DEFAULT_TRUSTED_GROUPS.slice(),
      scoringGroupsAvoid: DEFAULT_AVOID_GROUPS.slice(),
      scoringKeywords: DEFAULT_SCORING_KEYWORDS.map((k) => ({ ...k })),
      scoringDisabledRules: [],
    };
  }
  const { trusted, avoid, keywords, disabledRules } = effectiveSavedScoringLists(s);
  return {
    ...meta,
    scoringCustom: true,
    scoringGroupsTrusted: trusted,
    scoringGroupsAvoid: avoid,
    scoringKeywords: keywords,
    scoringDisabledRules: disabledRules,
  };
}

// ---- per-indexer daily usage (API hits + NZB grabs) for admin-set limits ----
const todayKey = () => new Date().toISOString().slice(0, 10);
function ixUsageToday() {
  const u = store.read('ixusage', { date: null, byIndexer: {} });
  return u.date === todayKey() ? u : { date: todayKey(), byIndexer: {} };
}
function bumpIxUsage(name, field) {
  if (!name) return;
  store.update('ixusage', { date: null, byIndexer: {} }, (u) => {
    if (u.date !== todayKey()) { u.date = todayKey(); u.byIndexer = {}; } // midnight rollover
    const e = (u.byIndexer[name] = u.byIndexer[name] || { api: 0, grabs: 0 });
    e[field]++;
    return u;
  });
}
const ixByName = (name) => (settings.get().indexers || []).find((i) => i.name === name) || {};

async function validateDebridStreamUrl(rawUrl) {
  let u;
  try { u = new URL(String(rawUrl || '')); } catch { throw new Error('invalid debrid stream URL'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('debrid stream must use http or https');
  if (process.env.TRIBOON_ALLOW_LOCAL_DEBRID === '1') return { href: u.href };
  const host = cleanUrlHostForPolicy(u.hostname);
  if (isPrivateIptvHost(host)) {
    throw new Error('debrid stream host blocked (private or loopback address)');
  }
  const pinned = await validateAndPinIptvUrl(rawUrl, 'Debrid stream URL');
  if (!pinned.lookup && !net.isIP(host)) {
    // Even if allowPrivateIptv is enabled for LAN tuners (HDHomeRun), still DNS-validate Debrid CDNs.
    const addrs = await resolveIptvHost(host);
    if (!addrs.length || addrs.some((a) => isPrivateIptvHost(a && a.address))) {
      throw new Error('debrid stream DNS resolves to a private or loopback address');
    }
    const pick = addrs.find((a) => a && a.family === 4) || addrs[0];
    return { ...pinned, lookup: pinnedIptvLookup(pick.address, pick.family) };
  }
  return pinned;
}

const debridMemory = new DebridMemory(store);
const pipeline = new Pipeline({
  pool: getPool, verdicts, mounts,
  performance: streamingRuntimeProfile,
  debridProviders: () => normalizeDebridProviders(settings.get().debridProviders || []).filter((p) => p.enabled !== false),
  sourcePriority: () => settings.get().sourcePriority || 'auto',
  validateDebridUrl: validateDebridStreamUrl,
  builtInTorrentConfig: () => (process.env.TRIBOON_DISABLE_BUILTIN_TORRENTS === '1'
    ? { enabled: false, sources: {} }
    : settings.get().builtInDebridSearch),
  debridMemory,
  // real playback: a sub-300MB "2160p" mount is junk, never auto-play it. (Tests disable via env —
  // their mount fixtures are intentionally KB-scale; the guard's logic is unit-tested directly.)
  enforceFeatureSize: process.env.TRIBOON_FEATURE_SIZE_GUARD !== '0',

  // API-exhausted indexers drop out of the fan-out for the rest of the day. If EVERY indexer
  // is exhausted, say so honestly instead of the generic "no indexers configured".
  indexers: () => {
    const all = settings.get().indexers || [];
    const usable = all.filter((ix) => {
      if (!ix.apiDayLimit) return true;
      const u = ixUsageToday().byIndexer[ix.name];
      return !u || u.api < ix.apiDayLimit;
    });
    if (all.length && !usable.length) {
      const e = new Error('every indexer has hit its daily API limit — resets at midnight');
      e.status = 429; throw e;
    }
    return usable;
  },
  usage: {
    onSearch: (name) => bumpIxUsage(name, 'api'),
    canGrab: (name) => {
      const lim = ixByName(name).grabDayLimit;
      if (!lim) return true;
      const u = ixUsageToday().byIndexer[name];
      return !u || u.grabs < lim;
    },
    onGrab: (name) => bumpIxUsage(name, 'grabs'),
  },
});
const { fetchUrl: fetchUrlExt, searchIndexer } = require('./newznab');
const {
  fetchOnlineSub, searchOnlineSubs, downloadBestSubtitle, rankSubs, usableVariants, distinctVariants, hasConfidentAutoPick, srtToVtt, shiftVtt, decodeSubtitleBuffer,
  osSearch, osNormalize, osLogin, osDownloadVtt, moviehashFromChunks, subtitleLooksSynced, subSyncResultOk, syncShiftMs, pickAgreedSyncShift, windowSrt, speechWindow,
  _isTransientError: isTransientSubError,
  _isNoSubtitleError: isNoSubtitleError,
} = require('./opensubs');
const IPTV_CACHE_TTL_MS = 24 * 3600000;
const EPG_CACHE_TTL_MS = 12 * 3600000;
const EPG_EMPTY_TTL_MS = 5 * 60000;
const EPG_CACHE_STALE_MS = 7 * 24 * 3600000;
const IPTV_WARM_DELAY_MS = 1500;
const IPTV_STARTUP_WARM_DELAY_MS = Math.max(5 * 60000, Math.min(30 * 60000, Number(process.env.TRIBOON_IPTV_STARTUP_WARM_DELAY_MS || 10 * 60000)));
const IPTV_WARM_INTERVAL_MS = 12 * 3600000;
const IPTV_WARM_XTREAM_GUIDE_MAX = 96;
const LIVE_REMUX_FIRST_BYTE_TIMEOUT_MS = 12000;
// Per-attempt first-byte budget vs the overall startup cap. Previously ONE global 12s deadline
// was shared across every retry/alternate source, so the first (slow) source drained it and later
// ranked sources got exponentially less time (~2s, then <500ms) — effectively no fallback. Now
// each source/attempt gets its own budget, bounded by the overall cap so a dead multi-source
// channel still fails in reasonable time. A single-source channel behaves exactly as before (12s).
const LIVE_REMUX_ATTEMPT_BUDGET_MS = LIVE_REMUX_FIRST_BYTE_TIMEOUT_MS;
const LIVE_REMUX_TOTAL_STARTUP_BUDGET_MS = 30000;
const LIVE_REMUX_IDLE_TIMEOUT_MS = 45000;
const LIVE_UPSTREAM_STALL_MS = 25000;
const IPTV_NATIVE_FIRST_BYTE_TIMEOUT_MS = 10000;
const IPTV_NATIVE_ERROR_TTL_MS = 30000;
// Provider bot-protection / rate-limit backoff. Kept short (90s) so a provider that recovers —
// or a channel whose URL was just refreshed — is retried quickly instead of staying dark for
// minutes. Tunable via TRIBOON_IPTV_PROVIDER_PROTECTION_TTL_MS.
const IPTV_PROVIDER_PROTECTION_ERROR_TTL_MS = 90000;
const IPTV_LIVE_RETUNE_GRACE_MS = 650;
// The ffmpeg-remux path (browser) needs ~650ms for the old ffmpeg process to exit before respawning.
// The NATIVE proxy just destroys one Node socket (synchronous, single-digit ms on the same TCP
// path), so it only needs a small teardown cushion — 650ms there was ~530ms of dead air on every
// Android channel switch. Eviction (prev.close → up.destroy) is synchronous and independent of this
// grace, so shrinking it does NOT let a second upstream stack (the maxActiveStreams===1 contract).
const IPTV_LIVE_RETUNE_GRACE_NATIVE_MS = 120;
const IPTV_PLAYBACK_API_QUIET_MS = 7000;
const IPTV_GROUP_SEPARATOR = ' \u00B7 ';
const IPTV_PRIVATE_URL_CACHE_MS = 30 * 60000;
let iptvCache = { key: null, at: 0, channels: [] };
const iptvAggregateCaches = new Map(); // aggregateKey -> { key, at, channels, sourceErrors } (max 16)
let epgCache = { key: null, at: 0, byChannel: new Map(), byName: new Map() };
let xtreamEpgCache = { key: null, byStream: new Map() };
let iptvSourceCaches = new Map(); // sourceId -> { key, at, channels }
let epgSourceCaches = new Map();  // sourceId -> { key, at, byChannel, byName }
let xtreamEpgSourceCaches = new Map(); // sourceId -> { key, byStream }
let iptvRefreshingSources = new Set();
let iptvNativeErrorCache = new Map();
let activeIptvLiveStreams = new Map();
let iptvPlaybackHotUntil = 0;
let iptvRefreshPausedLogAt = 0;
const idHash = (s) => require('crypto').createHash('sha1').update(String(s)).digest('hex').slice(0, 12);

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

const IPTV_LEGACY_SOURCE_ID = 'default';
function cleanIptvSourceId(id, fallback = IPTV_LEGACY_SOURCE_ID) {
  const s = String(id || '').replace(/[^\w-]/g, '').slice(0, 40);
  return s || fallback;
}
function normalizeIptvMode(v) {
  return v === 'xtream' ? 'xtream' : 'm3u';
}
function iptvUrlHost(raw) {
  try { return new URL(String(raw || '')).host || null; } catch { return raw ? '•••' : null; }
}
function normalizeIptvHttpUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (/^https?:\/\//i.test(s)) return s;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return s;
  return `http://${s}`;
}
function allowPrivateIptvTargets({ personal = false } = {}) {
  const base = /^(1|true|yes)$/i.test(String(process.env.TRIBOON_ALLOW_PRIVATE_IPTV || ''));
  if (!base) return false;
  if (personal) return /^(1|true|yes)$/i.test(String(process.env.TRIBOON_ALLOW_PRIVATE_IPTV_PERSONAL || ''));
  return true;
}
// Loud startup warning: this env var disables SSRF protection for IPTV/EPG fetches (private/loopback
// targets become reachable). It's an intentional escape hatch, but the operator must know it's on.
if (allowPrivateIptvTargets()) {
  console.warn('[security] TRIBOON_ALLOW_PRIVATE_IPTV is ENABLED — IPTV/EPG requests to private/loopback addresses are NOT blocked (SSRF protection off). Only use this on a trusted LAN.');
}
const iptvUrlSafetyCache = new Map();
function cleanUrlHostForPolicy(hostname) {
  return String(hostname || '').trim().replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
}
function isPrivateIpv4(ip) {
  const parts = String(ip || '').split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return false;
  const [a, b] = parts;
  return a === 0 || a === 10 || a === 127
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 198 && (b === 18 || b === 19))
    || a >= 224;
}
function ipv6Words(ip) {
  let s = cleanUrlHostForPolicy(ip).split('%')[0];
  if (!s || !s.includes(':')) return null;
  if (s.includes('.')) {
    const i = s.lastIndexOf(':');
    const dotted = s.slice(i + 1);
    const parts = dotted.split('.').map((p) => Number(p));
    if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return null;
    s = `${s.slice(0, i)}:${((parts[0] << 8) | parts[1]).toString(16)}:${((parts[2] << 8) | parts[3]).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if (left.some((x) => !x) || right.some((x) => !x)) return null;
  const missing = halves.length === 2 ? 8 - left.length - right.length : 0;
  const words = [...left, ...Array(Math.max(0, missing)).fill('0'), ...right]
    .map((x) => parseInt(x, 16));
  if (words.length !== 8 || words.some((x) => !Number.isInteger(x) || x < 0 || x > 0xffff)) return null;
  return words;
}
function ipv4FromWords(words, i) {
  const hi = words[i], lo = words[i + 1];
  return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
}
function embeddedIpv4FromIpv6(ip) {
  const w = ipv6Words(ip);
  if (!w) return null;
  const firstFiveZero = w.slice(0, 5).every((x) => x === 0);
  const firstSixZero = firstFiveZero && w[5] === 0;
  if (firstFiveZero && w[5] === 0xffff) return ipv4FromWords(w, 6); // ::ffff:127.0.0.1
  if (firstSixZero) return ipv4FromWords(w, 6); // deprecated ::127.0.0.1 / ::7f00:1
  if (w[0] === 0x64 && w[1] === 0xff9b && w.slice(2, 6).every((x) => x === 0)) return ipv4FromWords(w, 6); // 64:ff9b::/96 NAT64
  if (w[0] === 0x2002) return ipv4FromWords(w, 1); // 6to4 embeds IPv4 in 2002::/16
  if (w[0] === 0x2001 && w[1] === 0x0000) return '0.0.0.0'; // Teredo tunnels are blanket-blocked instead of decoded.
  return null;
}
function isPrivateIpv6(ip) {
  const s = cleanUrlHostForPolicy(ip);
  const words = ipv6Words(s);
  if (!words) return false;
  if (words.every((word) => word === 0)
    || (words.slice(0, 7).every((word) => word === 0) && words[7] === 1)) return true;
  const first = words[0];
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((first & 0xffc0) === 0xfec0) return true; // fec0::/10 deprecated site-local remains non-public
  if ((first & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  const embedded = embeddedIpv4FromIpv6(s);
  if (embedded && isPrivateIpv4(embedded)) return true;
  return false;
}
function isPrivateIptvHost(hostname) {
  const host = cleanUrlHostForPolicy(hostname);
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  const ipKind = net.isIP(host);
  if (ipKind === 4) return isPrivateIpv4(host);
  if (ipKind === 6) return isPrivateIpv6(host);
  return false;
}
function iptvPolicyError(label, detail) {
  const e = new Error(`${label} is not allowed: ${detail}`);
  e.status = 400;
  return e;
}
async function resolveIptvHost(host) {
  let timer;
  try {
    const addrs = await Promise.race([
      dns.lookup(host, { all: true, verbatim: true }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('dns timeout')), 3000);
        if (timer.unref) timer.unref();
      }),
    ]);
    // Return all addresses so validateAndPinIptvUrl checks both A and AAAA for private/loopback
    // records before preferring IPv4 for pinning/probing.
    return Array.isArray(addrs) ? addrs : [];
  } finally {
    if (timer) clearTimeout(timer);
  }
}
function pinnedIptvLookup(address, family) {
  return (_host, opts, cb) => {
    if (typeof opts === 'function') { cb = opts; opts = {}; }
    const pinnedFamily = family || net.isIP(address) || 4;
    process.nextTick(() => {
      if (opts && opts.all) cb(null, [{ address, family: pinnedFamily }]);
      else cb(null, address, pinnedFamily);
    });
  };
}
function iptvHostHeader(u) {
  const host = u && u.host ? String(u.host) : '';
  return host && !/[\r\n]/.test(host) ? host : '';
}
function pinnedIptvHref(u, address, family) {
  if (!address) return u.href;
  const cleanAddress = String(address).split('%')[0];
  const ipFamily = family || net.isIP(cleanAddress);
  const host = ipFamily === 6 ? `[${cleanAddress}]` : cleanAddress;
  const port = u.port ? `:${u.port}` : '';
  return `${u.protocol}//${host}${port}${u.pathname}${u.search}${u.hash}`;
}
function iptvRemuxInputHref(pin, fallbackUrl) {
  const href = (pin && pin.href) || fallbackUrl;
  if (!href) return href;
  try {
    const u = new URL(href);
    // ffmpeg derives TLS SNI from the URL host. Keep HTTPS provider hostnames intact so
    // Cloudflare/shared panels present the right certificate; plain HTTP can use the pinned IP.
    if (u.protocol === 'https:') return href;
  } catch {}
  return (pin && pin.pinnedHref) || href;
}
function cachedIptvAddressKey(addr = {}) {
  return `${addr.family || net.isIP(addr.address) || 4}:${String(addr.address || '').split('%')[0]}`;
}
function pickCachedIptvAddress(host) {
  const hit = iptvUrlSafetyCache.get(host);
  if (!hit || !Array.isArray(hit.addrs) || !hit.addrs.length) return null;
  const now = Date.now();
  const failures = hit.failures || {};
  const addrs = hit.addrs.filter((a) => {
    const badUntil = failures[cachedIptvAddressKey(a)] || 0;
    return !badUntil || badUntil <= now;
  });
  const pool = addrs.length ? addrs : hit.addrs;
  if (!addrs.length) hit.failures = {};
  const offset = Math.max(0, hit.next || 0);
  const picked = pool[offset % pool.length];
  const pickedIdx = hit.addrs.findIndex((a) => cachedIptvAddressKey(a) === cachedIptvAddressKey(picked));
  hit.next = pickedIdx >= 0 ? pickedIdx + 1 : offset + 1;
  return picked || null;
}
function markIptvPinnedAddressFailure(pin, ttlMs = 60000) {
  if (!pin || !pin.cacheHost || !pin.address) return;
  const hit = iptvUrlSafetyCache.get(pin.cacheHost);
  if (!hit || !Array.isArray(hit.addrs)) return;
  const key = cachedIptvAddressKey(pin);
  hit.failures = hit.failures || {};
  hit.failures[key] = Date.now() + ttlMs;
  const idx = hit.addrs.findIndex((a) => cachedIptvAddressKey(a) === key);
  if (idx >= 0) hit.next = idx + 1;
}
async function validateAndPinIptvUrl(raw, label = 'IPTV URL', opts = {}) {
  const text = String(raw || '').trim();
  let u;
  try { u = new URL(text); }
  catch { throw iptvPolicyError(label, 'invalid URL'); }
  if (!['http:', 'https:'].includes(u.protocol)) throw iptvPolicyError(label, 'only http/https URLs are supported');
  if (allowPrivateIptvTargets({ personal: !!opts.personal })) return { href: u.href, pinnedHref: u.href, hostHeader: '' };
  const host = cleanUrlHostForPolicy(u.hostname);
  if (isPrivateIptvHost(host)) throw iptvPolicyError(label, 'private, loopback, or link-local hosts are blocked by default');
  let picked = null;
  let safeHit = null;
  if (net.isIP(host)) {
    picked = { address: host, family: net.isIP(host) };
  } else {
    const hit = iptvUrlSafetyCache.get(host);
    if (!hit || hit.expiresAt <= Date.now()) {
      let addrs;
      try { addrs = await resolveIptvHost(host); }
      catch { throw iptvPolicyError(label, 'host could not be resolved safely'); }
      if (!addrs.length) throw iptvPolicyError(label, 'host has no DNS addresses');
      const blocked = addrs.find((a) => isPrivateIptvHost(a && a.address));
      if (blocked) throw iptvPolicyError(label, 'DNS resolves to a private, loopback, or link-local address');
      // Prefer IPv4 after all A/AAAA records pass the private-IP check (Docker/Unraid hosts often
      // have no IPv6 route, so pinning IPv4 avoids ENETUNREACH while keeping IPv6 SSRF blocked).
      const v4 = addrs.filter((a) => a && a.family === 4);
      const pinAddrs = v4.length ? v4 : addrs;
      // Make room first: the entry stored here is the one this call pins from.
      iptvUrlSafetyCache.delete(host);
      while (iptvUrlSafetyCache.size >= 1000) iptvUrlSafetyCache.delete(iptvUrlSafetyCache.keys().next().value);
      iptvUrlSafetyCache.set(host, { expiresAt: Date.now() + IPTV_PRIVATE_URL_CACHE_MS, addrs: pinAddrs });
    }
    safeHit = iptvUrlSafetyCache.get(host);
    picked = safeHit && Array.isArray(safeHit.addrs) ? pickCachedIptvAddress(host) : null;
    // No pin means the request would do its own DNS lookup, past this check.
    if (!picked) throw iptvPolicyError(label, 'host could not be resolved safely');
  }
  return {
    href: u.href,
    pinnedHref: pinnedIptvHref(u, picked && picked.address, picked && picked.family),
    hostHeader: iptvHostHeader(u),
    cacheHost: net.isIP(host) ? '' : host,
    address: picked && picked.address,
    family: picked && picked.family,
    addressCount: safeHit && Array.isArray(safeHit.addrs) ? safeHit.addrs.length : (picked ? 1 : 0),
    lookup: picked && picked.address ? pinnedIptvLookup(picked.address, picked.family) : undefined,
    onFailure: () => markIptvPinnedAddressFailure({ cacheHost: net.isIP(host) ? '' : host, address: picked && picked.address, family: picked && picked.family }),
  };
}
async function assertIptvUrlAllowed(raw, label = 'IPTV URL', opts = {}) {
  return (await validateAndPinIptvUrl(raw, label, opts)).href;
}
async function assertIptvSourceAllowed(src = {}) {
  const opts = { personal: !!(src && src.ownerUserId) };
  if (src.iptvMode === 'xtream') {
    if (src.xtHost) await assertIptvUrlAllowed(src.xtHost, 'Xtream host', opts);
  } else if (src.iptvUrl) {
    await assertIptvUrlAllowed(src.iptvUrl, 'M3U playlist URL', opts);
  }
  if (src.epgUrl) await assertIptvUrlAllowed(src.epgUrl, 'XMLTV EPG URL', opts);
  return src;
}
function iptvFetchOptions(opts = {}) {
  const personal = !!opts.personal;
  return { ...opts, validateUrl: (url) => validateAndPinIptvUrl(url, 'IPTV upstream URL', { personal }) };
}
function iptvSourceName(src = {}) {
  const explicit = String(src.name || '').trim().slice(0, 48);
  if (explicit) return explicit;
  if (normalizeIptvMode(src.iptvMode || src.mode) === 'xtream') return iptvUrlHost(src.xtHost) || 'Xtream playlist';
  return iptvUrlHost(src.iptvUrl) || 'M3U playlist';
}
// How many provider streams Triboon may hold for one source at once: 1 to 10, or null (no limit).
function normalizeIptvMaxConnections(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = parseInt(v, 10);
  return Number.isInteger(n) && n >= 1 && n <= 10 ? n : null;
}
function normalizeIptvSource(raw = {}, fallbackId = IPTV_LEGACY_SOURCE_ID) {
  const mode = normalizeIptvMode(raw.iptvMode || raw.mode || raw.type);
  const src = {
    id: cleanIptvSourceId(raw.id, fallbackId),
    name: iptvSourceName(raw),
    iptvMode: mode,
    enabled: raw.enabled !== false,
    iptvUrl: normalizeIptvHttpUrl(raw.iptvUrl || raw.url),
    xtHost: normalizeIptvHttpUrl(raw.xtHost || raw.host),
    xtUser: raw.xtUser || raw.username || raw.user || null,
    xtPass: raw.xtPass || raw.password || raw.pass || null,
    epgUrl: normalizeIptvHttpUrl(raw.epgUrl || raw.xmltvUrl),
    users: Array.isArray(raw.users) ? raw.users.map(String).slice(0, 100) : [],
    ownerUserId: raw.ownerUserId ? String(raw.ownerUserId).slice(0, 64) : null,
    maxConnections: normalizeIptvMaxConnections(raw.maxConnections),
  };
  if (mode === 'xtream') src.iptvUrl = null;
  else { src.xtHost = null; src.xtUser = null; src.xtPass = null; }
  return src;
}
function iptvSourceConfigured(src = {}) {
  return !!(src.enabled !== false && ((src.iptvMode === 'xtream' && src.xtHost) || src.iptvUrl));
}
function legacyIptvSource(s = {}) {
  const mode = normalizeIptvMode(s.iptvMode);
  if (!((mode === 'xtream' && s.xtHost) || s.iptvUrl)) return null;
  return normalizeIptvSource({
    id: IPTV_LEGACY_SOURCE_ID,
    name: 'Default Live TV',
    iptvMode: mode,
    iptvUrl: s.iptvUrl || null,
    xtHost: s.xtHost || null,
    xtUser: s.xtUser || null,
    xtPass: s.xtPass || null,
    epgUrl: s.epgUrl || null,
    users: Array.isArray(s.iptvUsers) ? s.iptvUsers : [],
  }, IPTV_LEGACY_SOURCE_ID);
}
function iptvSourcesFromSettings(s = settings.peek()) {
  const seen = new Set();
  const out = [];
  const push = (src) => {
    const norm = normalizeIptvSource(src, `src_${idHash(JSON.stringify(src || {}))}`);
    if (!iptvSourceConfigured(norm) || seen.has(norm.id)) return;
    seen.add(norm.id);
    out.push(norm);
  };
  if (Array.isArray(s.iptvSources) && s.iptvSources.length) s.iptvSources.forEach(push);
  const legacy = legacyIptvSource(s);
  if (!out.length && legacy) push(legacy);
  return out;
}
function iptvConfigured(s = settings.peek()) {
  return iptvSourcesFromSettings(s).length > 0;
}
function userCanAccessIptvSource(user, src = {}) {
  const users = Array.isArray(src.users) ? src.users : [];
  return !user || user.role === 'admin' || src.ownerUserId === user.id || !users.length || users.includes(user.id);
}
// Audiobooks visibility (admin-controlled): a global OFF hides it for EVERYONE (the admin re-enables
// from Settings, which is never gated). When ON, an allowlist (empty = everyone) restricts to specific
// users, and admins are always in the allowlist so they can manage it. Same model as Live TV sharing.
function audiobooksAllowedFor(user, s = settings.peek()) {
  if (s.audiobooksEnabled === false) return false;
  const list = Array.isArray(s.audiobooksUsers) ? s.audiobooksUsers : [];
  return !user || user.role === 'admin' || !list.length || list.includes(user.id);
}
// Persistent 24h cache for the slow pubaudio (LibriVox/Archive) discovery + search results.
function pubaudioCacheSet(key, data) {
  store.update('pubaudio-cache', {}, (c) => {
    c[key] = { at: Date.now(), data };
    const ks = Object.keys(c);
    if (ks.length > 500) for (const k of ks.slice(0, ks.length - 400)) delete c[k];
    return c;
  });
}
function iptvSourcesForUser(user, s = settings.peek()) {
  return iptvSourcesFromSettings(s).filter((src) => userCanAccessIptvSource(user, src));
}
function iptvOwnedSourcesForUser(user, s = settings.peek()) {
  return iptvSourcesFromSettings(s).filter((src) => user && src.ownerUserId === user.id);
}
function redactIptvSource(src = {}) {
  return {
    id: src.id,
    name: src.name,
    iptvMode: src.iptvMode,
    mode: src.iptvMode,
    enabled: src.enabled !== false,
    iptvUrl: src.iptvUrl ? iptvUrlHost(src.iptvUrl) : null,
    xtHost: src.xtHost ? iptvUrlHost(src.xtHost) : null,
    epgUrl: src.epgUrl ? iptvUrlHost(src.epgUrl) : null,
    users: src.users || [],
    personal: !!src.ownerUserId,
    maxConnections: src.maxConnections || null,
  };
}
function makeIptvSourceFromBody(b = {}, existing = null) {
  const mode = normalizeIptvMode(b.iptvMode || b.mode || (existing && existing.iptvMode));
  const src = normalizeIptvSource({
    id: existing && existing.id ? existing.id : `src_${require('crypto').randomBytes(5).toString('hex')}`,
    name: b.name !== undefined ? b.name : (existing && existing.name),
    iptvMode: mode,
    iptvUrl: b.iptvUrl !== undefined ? (b.iptvUrl || null) : (existing && existing.iptvUrl),
    xtHost: b.xtHost !== undefined ? (b.xtHost || null) : (existing && existing.xtHost),
    xtUser: b.xtUser !== undefined ? (b.xtUser || null) : (existing && existing.xtUser),
    xtPass: b.xtPass !== undefined ? (b.xtPass || null) : (existing && existing.xtPass),
    epgUrl: b.epgUrl !== undefined ? (b.epgUrl || null) : (existing && existing.epgUrl),
    users: b.iptvUsers !== undefined ? b.iptvUsers : (b.users !== undefined ? b.users : (existing && existing.users)),
    ownerUserId: b.ownerUserId !== undefined ? b.ownerUserId : (existing && existing.ownerUserId),
    enabled: b.enabled !== undefined ? b.enabled !== false : !(existing && existing.enabled === false),
    maxConnections: b.maxConnections !== undefined ? b.maxConnections : (existing && existing.maxConnections),
  });
  if (!iptvSourceConfigured(src)) {
    const e = new Error(mode === 'xtream' ? 'Xtream host is required' : 'M3U playlist URL is required');
    e.status = 400;
    throw e;
  }
  return src;
}
const IPTV_LEAN_CACHE_MAX = 8;
const iptvLeanResponseCache = new Map(); // cacheKey -> { rawBuf, gzBuf, gzPromise }
const iptvChannelArrayIds = new WeakMap();
let iptvChannelArraySeq = 0;
function iptvChannelsVersion(channels) {
  if (!Array.isArray(channels)) return 0;
  let id = iptvChannelArrayIds.get(channels);
  if (!id) {
    id = ++iptvChannelArraySeq;
    iptvChannelArrayIds.set(channels, id);
  }
  return id;
}
function clearIptvAggregateCache() {
  iptvCache = { key: null, at: 0, channels: [], sourceErrors: [] };
  iptvAggregateCaches.clear();
  iptvLeanResponseCache.clear();
}
function clearIptvSourceRuntime(sourceId) {
  const id = cleanIptvSourceId(sourceId);
  cancelXmltvFetchesForSource(id, 'XMLTV guide cancelled because its source changed');
  iptvSourceCaches.delete(id);
  epgSourceCaches.delete(id);
  // Tombstone the per-source Xtream guide cache before dropping it: an in-flight guide fetch
  // holds this exact object and would otherwise re-persist a stale block on resolve. The
  // _deleted flag makes persistXtreamEpgCache a no-op and neutralizes the pending block.
  const staleXtream = xtreamEpgSourceCaches.get(id);
  if (staleXtream) { staleXtream._deleted = true; staleXtream.guideBlockedUntil = 0; staleXtream.guideBlockedReason = ''; }
  xtreamEpgSourceCaches.delete(id);
  iptvRefreshingSources.delete(id);
  clearIptvAggregateCache();
  // Drop the negative (4xx/5xx/backoff) cache too, or a freshly fixed/re-added source stays dark
  // for the cached TTL (up to several minutes for provider-protection codes). It self-rebuilds.
  iptvNativeErrorCache = new Map();
  if (epgCache.sourceId === id) epgCache = { key: null, at: 0, byChannel: new Map(), byName: new Map() };
  if (xtreamEpgCache.sourceId === id) { xtreamEpgCache._deleted = true; xtreamEpgCache = { key: null, byStream: new Map() }; }
}
function clearAllIptvRuntime() {
  cancelAllXmltvFetches('XMLTV guide cancelled because IPTV settings changed');
  iptvSourceCaches.clear();
  epgSourceCaches.clear();
  xtreamEpgSourceCaches.clear();
  iptvRefreshingSources.clear();
  clearIptvAggregateCache();
  epgCache = { key: null, at: 0, byChannel: new Map(), byName: new Map() };
  xtreamEpgCache = { key: null, byStream: new Map() };
  iptvNativeErrorCache = new Map();
}
function cleanupDeletedIptvSource(sourceId, removed = null) {
  clearIptvSourceRuntime(sourceId);
  forgetIptvSourceLimitState(sourceId);
  deleteIptvDiskCache(sourceId);
  store.update('iptvfavs', {}, (all) => {
    const prefix = `${sourceId}:`;
    for (const uid of Object.keys(all || {})) {
      if (Array.isArray(all[uid])) all[uid] = all[uid].filter((id) => !String(id).startsWith(prefix));
    }
    return all;
  });
  if (removed) cleanupIptvGroupPrefix(removed, `${removed.name}${IPTV_GROUP_SEPARATOR}`);
}
// Per-user hidden groups are labels ("<source> · <group>"), so a name prefix can also match
// another source with the same name. A personal playlist is visible only to its owner, so its
// cleanup touches only the owner's list (S2-2); admin sources keep the all-users cleanup.
function cleanupIptvGroupPrefix(src, prefix) {
  const onlyUid = src && src.ownerUserId ? String(src.ownerUserId) : null;
  store.update('iptvgroups', {}, (all) => {
    for (const uid of Object.keys(all || {})) {
      if (onlyUid && uid !== onlyUid) continue;
      if (Array.isArray(all[uid])) all[uid] = all[uid].filter((g) => !String(g).startsWith(prefix));
    }
    return all;
  });
}
function cleanupEditedIptvSource(sourceId, before = null, after = null) {
  clearIptvSourceRuntime(sourceId);
  deleteIptvDiskCache(sourceId);
  const upstreamChanged = before && after && iptvSourceKey(before) !== iptvSourceKey(after);
  if (upstreamChanged) {
    store.update('iptvfavs', {}, (all) => {
      const prefix = `${sourceId}:`;
      for (const uid of Object.keys(all || {})) {
        if (Array.isArray(all[uid])) all[uid] = all[uid].filter((id) => !String(id).startsWith(prefix));
      }
      return all;
    });
  }
  if (before && before.name && (!after || before.name !== after.name || upstreamChanged)) {
    cleanupIptvGroupPrefix(before, `${before.name}${IPTV_GROUP_SEPARATOR}`);
  }
}
function iptvEditBodyForExisting(b = {}, existing = null) {
  if (!existing) return b;
  const out = { ...b };
  const mode = normalizeIptvMode(out.iptvMode || out.mode || existing.iptvMode);
  const sameMode = mode === existing.iptvMode;
  if (sameMode && mode === 'xtream') {
    if (out.xtHost !== undefined && !String(out.xtHost || '').trim()) delete out.xtHost;
    if (out.xtUser !== undefined && !String(out.xtUser || '').trim()) delete out.xtUser;
    if (out.xtPass !== undefined && out.xtPass === '') delete out.xtPass;
  }
  if (sameMode && mode === 'm3u' && out.iptvUrl !== undefined && !String(out.iptvUrl || '').trim()) {
    delete out.iptvUrl;
  }
  if (out.epgUrl !== undefined && !String(out.epgUrl || '').trim()) out.epgUrl = null;
  return out;
}
function readIptvDiskCaches() {
  const all = store.read('iptvcaches', {});
  if (all && typeof all === 'object' && !Array.isArray(all)) return all;
  const legacy = store.read('iptvcache', null);
  return legacy ? { [IPTV_LEGACY_SOURCE_ID]: legacy } : {};
}
function writeIptvDiskCache(sourceId, value) {
  const id = cleanIptvSourceId(sourceId);
  store.update('iptvcaches', {}, (all) => {
    if (!all || typeof all !== 'object' || Array.isArray(all)) all = {};
    all[id] = value;
    return all;
  });
  if (id === IPTV_LEGACY_SOURCE_ID) store.write('iptvcache', value);
}
function deleteIptvDiskCache(sourceId) {
  const id = cleanIptvSourceId(sourceId);
  store.update('iptvcaches', {}, (all) => {
    if (!all || typeof all !== 'object' || Array.isArray(all)) all = {};
    delete all[id];
    return all;
  });
  if (id === IPTV_LEGACY_SOURCE_ID) store.write('iptvcache', null);
  store.update('xtreamepgcaches', {}, (all) => { delete all[id]; return all; });
  store.update('epgcaches', {}, (all) => { delete all[id]; return all; });
}

// Channels from either source, normalized: { idx, id (stable), name, logo, group, tvgId, url (secret) }.
// Xtream channel URL is derived from settings — the DISK cache stores channels WITHOUT it
// (credentials stay encrypted-at-rest in settings only) and rebuilds it on read.
function xtUrlFor(s, streamId, ext = 'm3u8') {
  const base = String(s.xtHost || '').replace(/\/+$/, '');
  const safeExt = String(ext || 'm3u8').replace(/[^a-z0-9]/gi, '') || 'm3u8';
  return `${base}/live/${encodeURIComponent(s.xtUser || '')}/${encodeURIComponent(s.xtPass || '')}/${streamId}.${safeExt}`;
}
function xtChannelUrls(s, streamId) {
  return {
    url: xtUrlFor(s, streamId, 'm3u8'),
    nativeUrl: xtUrlFor(s, streamId, 'ts'),
    nativeMime: 'video/mp2t',
    nativeFallbackUrl: xtUrlFor(s, streamId, 'm3u8'),
    nativeFallbackMime: 'application/x-mpegURL',
  };
}
function xtChannelCatchupUrls(s, streamId, startMs, durMin) {
  const base = String((s && s.xtHost) || '').replace(/\/+$/, '');
  const u = encodeURIComponent((s && s.xtUser) || '');
  const p = encodeURIComponent((s && s.xtPass) || '');
  const dur = Math.max(5, Math.min(360, Math.round(Number(durMin) || 60)));
  const d = new Date(Number(startMs) || Date.now());
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}:${pad(d.getUTCHours())}-${pad(d.getUTCMinutes())}`;
  const sid = encodeURIComponent(String(streamId || ''));
  return {
    nativeUrl: `${base}/timeshift/${u}/${p}/${dur}/${stamp}/${sid}.ts`,
    fallbackUrl: `${base}/timeshift/${u}/${p}/${dur}/${stamp}/${sid}.m3u8`,
    stamp,
    dur,
  };
}
function hydrateXtreamCachedChannels(s, rawChannels) {
  if (!Array.isArray(rawChannels)) return [];
  return rawChannels
    .filter((c) => c && c.xtreamId !== undefined && c.xtreamId !== null && c.xtreamId !== '')
    .slice(0, 20000)
    .map((c, i) => ({
      ...c,
      idx: i,
      ...xtChannelUrls(s, c.xtreamId),
    }));
}
function iptvNativeMime(url) {
  const u = String(url || '').toLowerCase();
  if (/\.m3u8(?:[?#]|$)/.test(u)) return 'application/x-mpegURL';
  if (/\.(?:ts|mpegts)(?:[?#]|$)/.test(u)) return 'video/mp2t';
  return '';
}
function resolveIptvHlsUri(uri, baseUrl) {
  const raw = String(uri || '').trim();
  if (!raw) return raw;
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^https?:/i.test(raw) && !raw.startsWith('//')) return raw;
  try { return new URL(raw, baseUrl).href; } catch { return raw; }
}
function rewriteIptvHlsPlaylist(text, baseUrl, mediaUri = null) {
  if (!baseUrl) return String(text || '');
  const item = (raw) => {
    const abs = resolveIptvHlsUri(raw, baseUrl);
    return mediaUri && /^https?:/i.test(abs) ? mediaUri(abs) : abs;
  };
  return String(text || '').split(/\r?\n/).map((line) => {
    if (!line) return line;
    if (line[0] === '#') {
      return line.replace(/URI=(?:"([^"]*)"|([^,]*))/gi, (match, quoted, bare) => {
        const abs = item(quoted != null ? quoted : bare);
        return quoted != null ? `URI="${abs}"` : `URI=${abs}`;
      });
    }
    return item(line);
  }).join('\n');
}
// A provider address can hold the source's login, and a playlist is the provider's text: it can name
// any host. So a viewer who is not an admin gets opaque items, and the server fetches each one through
// the same address check as the channel itself. Ids live only here, so a playlist poll keeps them alive.
const iptvMediaRefs = new Map(); // id -> { url, uid, idx, until }
const IPTV_MEDIA_REF_MS = 10 * 60000;
const IPTV_MEDIA_REF_CAP = 20000;
const IPTV_MEDIA_PLAYLIST_MAX = 2 * 1024 * 1024;
function iptvMediaRef(url, uid, idx) {
  const id = require('crypto').createHmac('sha256', auth.tokenKey).update(`${uid}|${idx}|${url}`).digest('hex').slice(0, 32);
  iptvMediaRefs.delete(id);
  while (iptvMediaRefs.size >= IPTV_MEDIA_REF_CAP) iptvMediaRefs.delete(iptvMediaRefs.keys().next().value);
  iptvMediaRefs.set(id, { url, uid, idx, until: Date.now() + IPTV_MEDIA_REF_MS });
  return id;
}
function iptvMediaUriFor(ctx, user, ch) {
  const q = new URLSearchParams();
  for (const name of ['cid', 't']) { const v = ctx.url.searchParams.get(name); if (v) q.set(name, v); }
  const query = q.toString() ? `?${q}` : '';
  return (url) => {
    let ext = '';
    try { ext = (/\.(m3u8|ts|m4s|mp4|aac|mp3|vtt|key)$/i.exec(new URL(url).pathname) || [''])[0].toLowerCase(); } catch {}
    return `/api/iptv/media/${ch.idx}/${iptvMediaRef(url, user.id, ch.idx)}${ext}${query}`;
  };
}
const IPTV_NATIVE_PROXY_UA = 'Mozilla/5.0 (SMART-TV; Linux) AppleWebKit/537.36 TriboonTV/1.0';
const IPTV_PLAYBACK_USER_AGENTS = [
  IPTV_NATIVE_PROXY_UA,
  'VLC/3.0.20 LibVLC/3.0.20',
  'IPTVSmartersPro/4.0',
];
function iptvPlaybackUserAgent(idx = 0) {
  return IPTV_PLAYBACK_USER_AGENTS[Math.max(0, Math.min(IPTV_PLAYBACK_USER_AGENTS.length - 1, idx))] || IPTV_NATIVE_PROXY_UA;
}
function shouldRetryIptvUserAgent(status, reason, uaIndex = 0) {
  if (uaIndex >= IPTV_PLAYBACK_USER_AGENTS.length - 1) return false;
  const r = String(reason || '').toLowerCase();
  return (status === 401 || status === 403) && (r.includes('bot-protection') || r.includes('bot protection'));
}
function iptvStatusFromError(err) {
  const m = /HTTP\s+(\d{3})/i.exec(String(err && err.message ? err.message : err || ''));
  return m ? parseInt(m[1], 10) : 0;
}
function shouldRetryIptvFetchUserAgent(err, uaIndex = 0) {
  if (uaIndex >= IPTV_PLAYBACK_USER_AGENTS.length - 1) return false;
  const status = iptvStatusFromError(err);
  const text = String(err && err.message ? err.message : err || '').toLowerCase();
  return (status === 401 || status === 403)
    && (text.includes('bot-protection') || text.includes('bot protection') || text.includes('m3u playlist http'));
}
function iptvNativeLogLabel(meta = {}) {
  const idx = Number.isInteger(meta.idx) ? `#${meta.idx}` : '#?';
  const name = String(meta.name || 'channel').replace(/[\r\n]+/g, ' ').slice(0, 80);
  return `${idx} "${name}"${meta.alt ? ' fallback' : ''}`;
}
function iptvLiveSlotKey(ctx) {
  const uid = ctx && ctx.claims && ctx.claims.uid ? ctx.claims.uid : 'unknown';
  const ip = ctx && ctx.req && ctx.req.socket ? (ctx.req.socket.remoteAddress || '') : '';
  const ua = ctx && ctx.req && ctx.req.headers ? String(ctx.req.headers['user-agent'] || '').slice(0, 80) : '';
  // The client sends a per-surface id (main / split / mv0..3) so concurrent multiview panes each
  // get their own live slot instead of evicting one another. Retuning the SAME surface still
  // reuses its key and closes the old upstream stream, as intended.
  const surface = ctx && ctx.url && ctx.url.searchParams ? String(ctx.url.searchParams.get('surface') || '').slice(0, 16) : '';
  // Behind a proxy two boxes of one account share the address and User-Agent; the per-login
  // device id in the stream token keeps their slots apart (S1-2). Old tokens: key as before.
  const dev = iptvTokenDevice(ctx);
  return idHash(dev ? `${uid}|${ip}|${ua}|${surface}|${dev}` : `${uid}|${ip}|${ua}|${surface}`);
}
function iptvTokenDevice(ctx) {
  const dev = ctx && ctx.claims && typeof ctx.claims.dev === 'string' ? ctx.claims.dev : '';
  return dev.slice(0, 32);
}
// Stable per login, never per Play: each Play mints a new stream token, and a per-token id
// would let one device hold two provider connections across a zap.
function iptvDeviceClaim(ctx) {
  const c = ctx && ctx.claims;
  if (!c || c.scope !== 'session') return null;
  if (typeof c.sid === 'string' && c.sid) return { dev: c.sid.slice(0, 32) };
  return { dev: idHash(`${c.uid}|${c.exp}`).slice(0, 12) };
}
function markIptvPlaybackHot() {
  iptvPlaybackHotUntil = Math.max(iptvPlaybackHotUntil, Date.now() + IPTV_PLAYBACK_API_QUIET_MS);
}
function iptvPlaybackBusy() {
  return activeIptvLiveStreams.size > 0 || Date.now() < iptvPlaybackHotUntil;
}
function beginIptvLiveSlot(ctx, meta = {}, shareKey = '') {
  markIptvPlaybackHot();
  const key = iptvLiveSlotKey(ctx);
  const prev = activeIptvLiveStreams.get(key);
  const label = iptvNativeLogLabel(meta);
  const devTag = iptvTokenDevice(ctx).slice(0, 4);
  let replaced = false;
  if (prev && typeof prev.close === 'function') {
    replaced = true;
    prev.close('retuned', label);
  }
  // ExoPlayer/web often DROP the old request before opening the next channel. That leave is
  // "client closed" (linger), not "retuned". Kill a lingering different-channel hub so one
  // app/surface never holds ESPN+CNN against a 1-connection provider.
  const userId = String((ctx.user && ctx.user.id) || (ctx.claims && ctx.claims.uid) || '');
  const sourceId = String(meta.sourceId || '');
  closeIptvViewerLingers(key, shareKey, userId, sourceId);
  const entry = {
    key,
    userId,
    sourceId,
    label,
    replaced,
    // What kind of stream was evicted — the retune grace protects the PREVIOUS stream's provider-
    // side teardown (1-connection cap), so its length depends on how the OLD upstream closes:
    // Node-owned sockets ('ts-pipe' / 'native-proxy') are destroyed synchronously by close() above,
    // while the legacy ffmpeg-owned connection only releases when the killed process exits.
    replacedKind: (replaced && prev && prev.kind) || '',
    kind: null, // set by whichever path serves this slot (ts-pipe / ffmpeg-url / native-proxy)
    closed: false,
    closer: null,
    setCloser(fn) { this.closer = typeof fn === 'function' ? fn : null; },
    close(reason = 'closed', nextLabel = '') {
      if (this.closed) return;
      this.closed = true;
      try { if (this.closer) this.closer(reason); } catch {}
      if (activeIptvLiveStreams.get(key) === this) activeIptvLiveStreams.delete(key);
      if (reason === 'retuned') {
        console.log(`[iptv live] closed previous stream ${label}${nextLabel ? ` before tuning ${nextLabel}` : ''}${devTag ? ` dev=${devTag}` : ''}`);
      }
    },
    done() {
      if (this.closed) return;
      this.closed = true;
      if (activeIptvLiveStreams.get(key) === this) activeIptvLiveStreams.delete(key);
    },
  };
  activeIptvLiveStreams.set(key, entry);
  return entry;
}
const liveHlsSessions = new Map();
function closeLiveHlsSession(sess) {
  if (!sess || sess.closed) return;
  sess.closed = true;
  if (sess.idleTimer) { clearInterval(sess.idleTimer); sess.idleTimer = null; }
  if (sess.key && liveHlsSessions.get(sess.key) === sess) liveHlsSessions.delete(sess.key);
  try { if (sess.ff && !sess.ff.killed) sess.ff.kill('SIGKILL'); } catch {}
  if (sess.dir) fs.promises.rm(sess.dir, { recursive: true, force: true }).catch(() => {});
}
function closeAllLiveHlsSessions() {
  for (const sess of [...liveHlsSessions.values()]) closeLiveHlsSession(sess);
  liveHlsSessions.clear();
}
function closeAllIptvLiveStreams(reason = 'shutdown') {
  closeAllLiveHlsSessions();
  for (const slot of [...activeIptvLiveStreams.values()]) {
    if (slot && typeof slot.close === 'function') slot.close(reason);
  }
  activeIptvLiveStreams.clear();
  for (const hub of new Set(iptvViewerLingerHubs.values())) {
    if (hub && typeof hub.close === 'function') hub.close(reason);
  }
  iptvViewerLingerHubs.clear();
}
function iptvSafeHost(raw) {
  try { return new URL(String(raw || '')).host || 'unknown'; }
  catch {
    return String(raw || '')
      .replace(/^https?:\/\//i, '')
      .split('/')[0]
      .replace(/[^\w.:-]/g, '')
      .slice(0, 80) || 'unknown';
  }
}
function iptvChannelLogLabel(ch = {}) {
  const idx = Number.isInteger(ch.idx) ? `#${ch.idx}` : '#?';
  const name = String(ch.name || 'channel').replace(/[\r\n]+/g, ' ').slice(0, 80);
  const stream = ch.xtreamId !== undefined && ch.xtreamId !== null && ch.xtreamId !== '' ? ` stream=${ch.xtreamId}` : '';
  return `${idx} "${name}"${stream}`;
}
function sanitizeIptvLogError(err) {
  return sanitizeIptvFfmpegError(err && err.message ? err.message : err) || 'unknown error';
}
function iptvNativeFailureReason(status, body) {
  const text = String(body || '').toLowerCase();
  if (text.includes('bot-protection') || text.includes('bot protection')) return 'provider bot-protection';
  if (status === 429) return 'provider rate limit';
  if (status === 401 || status === 403) return 'provider rejected this channel';
  if (status === 404) return 'channel is offline';
  return 'live stream unavailable';
}
function iptvNativeFailureCacheTtl(status, reason) {
  const r = String(reason || '').toLowerCase();
  if (r.includes('bot-protection') || r.includes('rate limit') || status === 429) {
    return iptvProviderProtectionTtlMs();
  }
  if (status === 401 || status === 403) return iptvProviderProtectionTtlMs();
  return IPTV_NATIVE_ERROR_TTL_MS;
}
function iptvProviderProtectionTtlMs() {
  const raw = Number(process.env.TRIBOON_IPTV_PROVIDER_PROTECTION_TTL_MS);
  if (!Number.isFinite(raw) || raw <= 0) return IPTV_PROVIDER_PROTECTION_ERROR_TTL_MS;
  return Math.max(1000, Math.min(15 * 60000, Math.floor(raw)));
}
function logIptvRefreshPaused(channels, label) {
  const now = Date.now();
  if (now - iptvRefreshPausedLogAt < 60000) return;
  iptvRefreshPausedLogAt = now;
  console.log(`[iptv refresh] paused channel refresh during playback; keeping ${channels.length} cached ${label} channel(s)`);
}
function iptvRemuxStatusFromFfmpeg(err) {
  const text = String(err || '');
  const m = /Server returned\s+(\d{3})/i.exec(text) || /HTTP error\s+(\d{3})/i.exec(text);
  return m ? parseInt(m[1], 10) : 0;
}
function ffmpegRejectedHlsOptions(err) {
  // The hlsFriendly attempt passes HLS-demuxer-private options (-extension_picky/-allowed_extensions).
  // ONLY a NON-HLS input or an older ffmpeg that predates those options aborts on the option itself —
  // that is the single case where retrying WITHOUT them ("plain") can help. A network/IO/redirect
  // failure must NOT drop the options: on a genuine HLS stream, a plain retry just guarantees the
  // next failure ("URL ... is not in allowed_segment_extensions"). So gate the plain retry on this.
  return /option .*not found|unrecognized option|invalid argument|error setting option|trailing option/i.test(String(err || ''));
}
function iptvRemuxTargets(ch = {}) {
  const out = [];
  const seen = new Set();
  const add = (url, label = '') => {
    const u = String(url || '').trim();
    if (!u || seen.has(u)) return;
    seen.add(u);
    out.push({ url: u, label });
  };
  // Browser remux prefers HLS first when available. Xtream TS URLs often redirect or trip
  // provider rate protection before ffmpeg emits a frame; native Android still receives TS.
  add(ch.url, iptvNativeMime(ch.url) === 'application/x-mpegURL' ? 'hls' : 'primary');
  add(ch.nativeFallbackUrl, 'fallback');
  if (ch.nativeUrl && iptvNativeMime(ch.nativeUrl) === 'video/mp2t') add(ch.nativeUrl, 'ts');
  add(ch.nativeUrl, 'native');
  return out;
}
function iptvRemuxTargetLikelyHls(target = {}) {
  return target.label === 'hls' || target.label === 'fallback' || /\.m3u8(?:[?#]|$)/i.test(target.url || '');
}
// Browser Live TV plays H.264 only; HEVC/MPEG-2 channels must be transcoded for the web player (native
// ExoPlayer decodes them directly, so it keeps the copy path). We probe the channel's video codec ONCE
// and cache it per channel (codec is stable), so only the first-ever browser play of a channel pays a
// short, SEQUENTIAL probe (never a second concurrent provider connection) and every later zap is instant.
const iptvVideoCodecCache = new Map(); // channel id -> { codec, at }
const IPTV_CODEC_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const BROWSER_LIVE_VIDEO_COPY_OK = new Set(['h264', 'avc1', 'avc', '']); // '' = probe failed → default to copy
async function iptvBrowserNeedsVideoTranscode(ch, target, ctx) {
  if (!detectEncoder()) return false; // no encoder available → can't transcode, fall back to copy
  // REGRESSION FIX: an ffprobe of the channel URL opens the provider's .ts stream a moment BEFORE the
  // play opens it again. Many panels treat two opens of the same stream within ~1s as abuse and return
  // HTTP 429 / bot-protection — which surfaced as "provider rate limit / extra stream" on MOST channels
  // (every first play probed), even on multi-connection accounts. So we do NOT open a separate probe
  // connection. Transcode only when the codec is already known from a connection-free source (the play
  // stream's own analysis — a future, connection-safe detector populates this cache). Absent that, copy
  // (H.264 plays everywhere; native/Shield decodes HEVC/MPEG-2 directly regardless).
  const key = String(ch.id != null ? ch.id : ch.idx);
  const cached = iptvVideoCodecCache.get(key);
  const codec = cached && Date.now() - cached.at < IPTV_CODEC_CACHE_TTL_MS ? cached.codec : '';
  return !BROWSER_LIVE_VIDEO_COPY_OK.has(codec);
}
function iptvRequestIsBrowser(ctx) {
  // The Android app (native ExoPlayer) sends a TriboonTV UA and decodes HEVC/MPEG-2 itself, so its
  // remux fallback keeps the cheap copy. Everything else (browsers + the WebView2 Windows client) is
  // codec-limited and gets the transcode when the source isn't H.264.
  const ua = String((ctx && ctx.req && ctx.req.headers && ctx.req.headers['user-agent']) || '');
  return !/TriboonTV/i.test(ua);
}
function sanitizeIptvFfmpegError(err) {
  return String(err || '')
    .replace(/https?:\/\/[^\s"'<>]+/gi, (raw) => {
      try {
        const u = new URL(raw.replace(/[),.;]+$/, ''));
        return `${u.protocol}//${u.host}/redacted`;
      } catch { return '[redacted-url]'; }
    })
    .replace(/\/live\/[^/\s]+\/[^/\s]+\/([^/\s]+)/gi, '/live/redacted/redacted/$1')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}
function sendIptvNativeError(res, status, reason) {
  const code = status >= 400 && status < 600 ? status : 502;
  const headerReason = String(reason || '').replace(/[^\x20-\x7e]/g, '-').slice(0, 160);
  const body = JSON.stringify({ error: reason });
  res.writeHead(code, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    connection: 'close',
    'x-content-type-options': 'nosniff',
    'x-triboon-iptv-error': headerReason,
  });
  res.end(body);
}
// ---- shared live upstream fan-out ----
// ONE provider connection per (channel, variant), shared by every viewer of that channel:
// N televisions/browsers on the same game cost ONE upstream connection instead of N — the
// provider sees exactly what a single-connection customer looks like, and re-joins/zap-backs
// within the linger window start instantly off the ring buffer with no new provider handshake.
// Scope: continuous byte streams only (TS). Playlist bodies (m3u8) are never shared — their
// segment fetches don't flow through this proxy, so there is nothing to fan out.
// Native viewers get the TS bytes on the HTTP response. Browser remux viewers subscribe in
// `pipe` mode: the same TS is teed into each viewer's stdin-fed ffmpeg, which remuxes to fMP4.
const IPTV_SHARE_RING_MAX_BYTES = 3 * 1024 * 1024; // ~1-3s of a typical live TS: instant joins
const IPTV_SHARE_LINGER_MS = 12000;                // same-channel reconnect grace before the upstream closes
const iptvSharedHubs = new Map(); // shareKey -> hub
const iptvViewerLingerHubs = new Map(); // slotKey -> hub (killed on a different-channel open)
function forgetIptvViewerLinger(hub) {
  for (const [key, held] of iptvViewerLingerHubs) {
    if (held === hub) iptvViewerLingerHubs.delete(key);
  }
}
function rememberIptvViewerLinger(slotKey, hub, userId = '') {
  if (!slotKey || !hub) return;
  iptvViewerLingerHubs.set(slotKey, hub);
  if (userId) hub.lingerUserId = String(userId);
}
// A new stream ends the lingering (zero-viewer) hubs this viewer left behind on a different
// channel: the one on its own slot, and every one the same user left on the same source from
// another screen, app or device. Without the second part a stop on the TV and a different
// channel on the phone within the 12 s linger held two provider connections (brief 113, P1-1).
// The same channel is kept, so a reconnect or a zap back still rejoins it instantly.
function closeIptvViewerLingers(slotKey, shareKey, userId = '', sourceId = '') {
  for (const [key, lingering] of [...iptvViewerLingerHubs]) {
    const sameSlot = key === slotKey;
    const sameUserSource = !!(userId && sourceId && lingering.lingerUserId === String(userId) && lingering.sourceId === sourceId);
    if (!sameSlot && !sameUserSource) continue;
    if (shareKey && lingering.shareKey === shareKey && lingering.joinable()) continue;
    iptvViewerLingerHubs.delete(key);
    if (lingering.subs && lingering.subs.size > 0) continue;
    lingering.close('retuned');
  }
}
// ---- per-source provider connection limit (brief 113, P1-2) ----
// Every provider stream Triboon holds for a source is one entry: a shared hub (native proxy or
// browser TS pipe, a lingering one included) or a legacy browser remux whose ffmpeg opens the
// URL itself. Joining a live hub costs nothing and is not counted. HLS playlists are snapshots
// (their segments are separate short requests) and are not counted either.
const IPTV_LIMIT_STOP_HOLD_MS = 20000;
const iptvSourceStreams = new Map(); // sourceId -> Set(entry)
const iptvLimitStops = new Map();    // `${slotKey}|${sourceId}` -> { at, max } (the stopped screen)
function iptvSourceMaxConnections(sourceId) {
  if (!sourceId) return 0;
  const src = iptvSourcesFromSettings(settings.get()).find((x) => x.id === sourceId);
  return (src && normalizeIptvMaxConnections(src.maxConnections)) || 0;
}
function iptvLimitMessage(max) {
  return `This channel was stopped because the provider allows ${max} connection${max === 1 ? '' : 's'}`;
}
function trackIptvSourceStream(entry) {
  if (!entry || !entry.sourceId) return () => {};
  entry.openedAt = Date.now();
  let set = iptvSourceStreams.get(entry.sourceId);
  if (!set) { set = new Set(); iptvSourceStreams.set(entry.sourceId, set); }
  set.add(entry);
  return () => {
    const cur = iptvSourceStreams.get(entry.sourceId);
    if (!cur) return;
    cur.delete(entry);
    if (!cur.size) iptvSourceStreams.delete(entry.sourceId);
  };
}
function iptvHubLimitEntry(hub) {
  return {
    sourceId: hub.sourceId,
    kind: 'hub',
    label: hub.label,
    isClosed: () => hub.closed,
    // A hub still starting has its opener waiting even before the opener subscribes.
    viewerCount: () => (hub.state === 'starting' ? Math.max(1, hub.subs.size) : hub.subs.size),
    viewerSlots: () => {
      const slots = new Set([...hub.subs].map((sub) => sub.slot && sub.slot.key).filter(Boolean));
      if (hub.state === 'starting' && hub.openerSlotKey) slots.add(hub.openerSlotKey);
      return slots;
    },
    close: (reason) => hub.close(reason),
  };
}
function trackIptvHub(hub, openerSlotKey = '') {
  hub.openerSlotKey = String(openerSlotKey || '');
  hub.untrack = trackIptvSourceStream(iptvHubLimitEntry(hub));
}
// Right before a NEW provider stream opens on `sourceId`. Under the limit: nothing to do. At the
// limit: stop lingering (zero-viewer) streams of the source first, then the oldest ones, so the
// new stream opens at once (with the usual short grace) — never a queue. The viewers whose stream
// was stopped get the reason when their player asks again; for 20 s such a retry from the stopped
// screen does not stop the other stream in turn (no ping-pong between two screens): it gets the
// reason instead. Another screen, or the same user's deliberate new pane, is not held back.
// `evict: false` (an HLS playlist request): only the hold applies. A playlist is a short snapshot
// that is not counted, and a TV app polls it every few seconds, so letting it stop the oldest
// stream would cut another screen on every poll (second check, result 115 P1-1).
function makeRoomOnIptvSource(sourceId, slotKey, opts = {}) {
  const max = iptvSourceMaxConnections(sourceId);
  if (!max) return { ok: true, closed: 0, ffmpegClosed: false };
  const set = iptvSourceStreams.get(sourceId);
  const live = set ? [...set].filter((e) => !e.isClosed()) : [];
  if (live.length < max) return { ok: true, closed: 0, ffmpegClosed: false };
  const now = Date.now();
  const stop = iptvLimitStops.get(`${slotKey}|${sourceId}`);
  if (stop && now - stop.at < IPTV_LIMIT_STOP_HOLD_MS) {
    // Each refused retry renews the hold: a player that keeps retrying stays stopped, and the
    // screen gets the stream back only after 20 s of silence (result 115 P2-1).
    stop.at = now;
    return { ok: false, status: 429, reason: iptvLimitMessage(max) };
  }
  if (opts.evict === false) return { ok: true, closed: 0, ffmpegClosed: false };
  const byAge = (a, b) => a.openedAt - b.openedAt;
  const idle = live.filter((e) => e.viewerCount() === 0).sort(byAge);
  const busy = live.filter((e) => e.viewerCount() > 0).sort(byAge);
  let count = live.length;
  let closed = 0;
  let ffmpegClosed = false;
  for (const e of [...idle, ...busy]) {
    if (count < max) break;
    if (e.viewerCount() > 0) {
      for (const key of e.viewerSlots()) iptvLimitStops.set(`${key}|${sourceId}`, { at: now, max });
    }
    if (e.kind === 'ffmpeg-url') ffmpegClosed = true;
    console.log(`[iptv limit] ${e.label} stopped: the source allows ${max} connection(s)`);
    e.close('provider limit');
    count--;
    closed++;
  }
  if (iptvLimitStops.size > 500) {
    for (const [k, v] of iptvLimitStops) if (now - v.at >= IPTV_LIMIT_STOP_HOLD_MS) iptvLimitStops.delete(k);
  }
  return { ok: true, closed, ffmpegClosed };
}
function forgetIptvSourceLimitState(sourceId) {
  const suffix = `|${sourceId}`;
  for (const k of [...iptvLimitStops.keys()]) if (k.endsWith(suffix)) iptvLimitStops.delete(k);
}
function iptvShareKey(meta, cid, alt) {
  const srcPart = meta && meta.sourceId ? `${meta.sourceId}:` : '';
  const chPart = (meta && meta.id) || cid || (Number.isInteger(meta && meta.idx) ? meta.idx : 'x');
  return `${srcPart}${chPart}:${alt ? 1 : 0}`;
}
function createIptvLiveHub(shareKey, label, opts = {}) {
  const hub = {
    shareKey, label,
    sourceId: String(opts.sourceId || ''),
    lingerUserId: '',
    openerSlotKey: '',
    untrack: null,     // removes this hub from the per-source limit count
    _untrack() { if (this.untrack) { const u = this.untrack; this.untrack = null; u(); } },
    state: 'starting', // starting -> live -> closed
    subs: new Set(),   // { res, slot, stallTimer, backpressured }
    headers: null,
    status: 200,
    upstream: null,    // the provider response stream (owned by the hub once live)
    upstreamReq: null, // the provider request (destroyed on close)
    ring: [],          // recent chunks for instant join backfill
    ringBytes: 0,
    lingerTimer: null,
    upstreamStallTimer: null,
    closed: false,
    _armUpstreamStall() {
      if (this.upstreamStallTimer) clearTimeout(this.upstreamStallTimer);
      if (this.closed || this.finite) return;
      this.upstreamStallTimer = setTimeout(() => this.close('upstream stalled'), LIVE_UPSTREAM_STALL_MS);
      if (this.upstreamStallTimer.unref) this.upstreamStallTimer.unref();
    },
    joinable() { return !this.closed && (this.state === 'starting' || this.state === 'live'); },
    subscribe(ctx, slot, subLabel, opts = {}) {
      const sub = {
        res: ctx.res, req: ctx.req, slot, stallTimer: null, label: subLabel,
        mode: opts.mode === 'pipe' ? 'pipe' : 'http',
        lastBytesWritten: (ctx.res && ctx.res.socket && Number(ctx.res.socket.bytesWritten)) || 0,
        onDrain: null,
        // This viewer's OWN playlist relay choice (null = provider addresses: admin/source owner).
        // A shared HLS answer is rewritten per viewer with it (audit S1-1).
        mediaUri: typeof opts.mediaUri === 'function' ? opts.mediaUri : null,
        onChunk: typeof opts.onChunk === 'function' ? opts.onChunk : null,
        onLive: typeof opts.onLive === 'function' ? opts.onLive : null,
        onFail: typeof opts.onFail === 'function' ? opts.onFail : null,
        onClose: typeof opts.onClose === 'function' ? opts.onClose : null,
      };
      this.subs.add(sub);
      if (this.lingerTimer) { clearTimeout(this.lingerTimer); this.lingerTimer = null; }
      forgetIptvViewerLinger(this);
      const drop = (reason) => this.unsubscribe(sub, reason);
      slot.setCloser((reason) => drop(reason));
      ctx.req.once('close', () => drop('client closed'));
      ctx.res.once('close', () => drop('client closed'));
      ctx.res.once('error', () => drop('client error'));
      if (sub.mode === 'http' && typeof ctx.res.on === 'function') {
        sub.onDrain = () => {
          sub.lastBytesWritten = (ctx.res.socket && Number(ctx.res.socket.bytesWritten)) || sub.lastBytesWritten;
          this._armStall(sub);
        };
        ctx.res.on('drain', sub.onDrain);
      }
      if (this.state === 'live') {
        try {
          if (sub.mode === 'pipe') {
            if (sub.onLive) sub.onLive();
            for (const chunk of this.ring) {
              if (sub.onChunk && sub.onChunk(chunk) !== false) this._armStall(sub);
            }
          } else {
            ctx.res.writeHead(this.status, this.headers);
            for (const chunk of this.ring) ctx.res.write(chunk); // backfill → instant first frame
            this._armStall(sub);
          }
        } catch { this.unsubscribe(sub, 'write failed'); }
      }
      return sub;
    },
    unsubscribe(sub, reason = 'closed', opts = {}) {
      if (!this.subs.has(sub)) return;
      this.subs.delete(sub);
      if (sub.stallTimer) { clearTimeout(sub.stallTimer); sub.stallTimer = null; }
      if (sub.onDrain && sub.res && typeof sub.res.off === 'function') {
        try { sub.res.off('drain', sub.onDrain); } catch {}
        sub.onDrain = null;
      }
      if (sub.mode === 'pipe') {
        try { if (sub.onClose) sub.onClose(reason); } catch {}
      } else {
        try { if (!sub.res.destroyed && !sub.res.writableEnded) sub.res.destroy(); } catch {}
      }
      // A browser TS pipe that gives up keeps its live slot: the same request goes on to the URL
      // remux fallback, and a done slot would stop it (brief 113, P2-1).
      if (!opts.keepSlot) sub.slot.done(reason);
      // Only a LIVE hub self-manages its lifecycle here — while 'starting', the opener request
      // owns cleanup (a queued joiner bailing must not close the hub under the opener's feet).
      if (this.subs.size === 0 && !this.closed && this.state === 'live') {
        // Last viewer left. A RETUNE (or shutdown) closes the upstream IMMEDIATELY — the viewer
        // is about to open ANOTHER channel, and on a 1-connection provider the old stream must be
        // gone before the new one opens. A drop-then-open zap (ExoPlayer) is "client closed" and
        // would linger; beginIptvLiveSlot then kills that linger if the next channel is different.
        // Same-channel reconnects still reuse this hub off the ring buffer.
        // A pipe that falls back to the URL remux is not coming back to this hub either.
        if (/retuned|shutdown|remux fallback/i.test(String(reason || ''))) return this.close(reason);
        rememberIptvViewerLinger(sub.slot && sub.slot.key, this, sub.slot && sub.slot.userId);
        this.lingerTimer = setTimeout(() => this.close('idle (no viewers)'), IPTV_SHARE_LINGER_MS);
        if (this.lingerTimer.unref) this.lingerTimer.unref();
      }
    },
    // Per-subscriber dead-client watchdog (same rationale as the solo pump): a stalled client
    // only ever drops ITSELF — the shared upstream keeps flowing for everyone else.
    _armStall(sub) {
      if (sub.stallTimer) clearTimeout(sub.stallTimer);
      sub.stallTimer = setTimeout(() => this.unsubscribe(sub, 'client stalled'), LIVE_REMUX_IDLE_TIMEOUT_MS);
      if (sub.stallTimer.unref) sub.stallTimer.unref();
    },
    attach(upstreamRes, upstreamReq, status, headers, opts = {}) {
      if (this.closed) { try { upstreamReq.destroy(); } catch {} return; }
      this.state = 'live';
      this.upstream = upstreamRes;
      this.upstreamReq = upstreamReq;
      this.status = status;
      this.headers = { ...headers, 'x-content-type-options': 'nosniff' };
      // Before the playlist test below: that test is a loose match, so a hostile type could pass it.
      if (this.headers['content-type']) this.headers['content-type'] = safeMediaType(this.headers['content-type']);
      const playlistBase = String((opts && opts.playlistBase) || '');
      const isHlsHeader = /mpegurl/i.test(String(this.headers['content-type'] || ''))
        || (/\.m3u8(?:$|\?)/i.test(playlistBase) && !/^video\//i.test(String(this.headers['content-type'] || '')));
      // FINITE bodies (an HLS playlist, a ranged response) are snapshots, not streams: the subs
      // queued during startup all get the same bytes (they arrived milliseconds apart — fine for
      // a playlist), but LATE joins are wrong (live playlists go stale in seconds), so the hub
      // leaves the share map immediately and each later viewer fetches fresh. Continuous TS keeps
      // the hub joinable and drops length headers so late joiners get an unbounded stream.
      this.finite = !!this.headers['content-length'] || status === 206 || isHlsHeader;
      if (this.finite) { iptvSharedHubs.delete(this.shareKey); this._untrack(); }
      else { delete this.headers['content-length']; delete this.headers['content-range']; }
      if (isHlsHeader && playlistBase) {
        this._serveHlsPlaylist(upstreamRes, status, playlistBase, opts && opts.mediaUri);
        return;
      }
      let started = false;
      const startBinary = (firstChunk) => {
        if (started || this.closed) return;
        started = true;
        for (const sub of [...this.subs]) {
          try {
            if (sub.mode === 'pipe') {
              if (sub.onLive) sub.onLive();
              this._armStall(sub);
            } else {
              sub.res.writeHead(this.status, this.headers);
              this._armStall(sub);
            }
          } catch { this.unsubscribe(sub, 'write failed'); }
        }
        const pushChunk = (chunk) => {
          if (this.closed) return;
          this._armUpstreamStall();
          this.ring.push(chunk);
          this.ringBytes += chunk.length;
          while (this.ringBytes > IPTV_SHARE_RING_MAX_BYTES && this.ring.length > 1) {
            this.ringBytes -= this.ring.shift().length;
          }
          for (const sub of [...this.subs]) {
            if (sub.mode === 'pipe') {
              try {
                // Same contract as HTTP: never pause the shared upstream for one slow remux.
                if (sub.onChunk && sub.onChunk(chunk) !== false) this._armStall(sub);
              } catch { this.unsubscribe(sub, 'write failed'); }
              continue;
            }
            if (sub.res.destroyed) { this.unsubscribe(sub, 'client closed'); continue; }
            if ((sub.res.writableLength || 0) > 8 * 1024 * 1024) {
              this.unsubscribe(sub, 'subscriber buffer overflow');
              try { sub.res.destroy(); } catch {}
              continue;
            }
            try {
              // Never pause the shared upstream for one slow client: its socket buffers (bounded
              // by both the 8 MB cap and the stall watchdog) while everyone else stays real-time.
              // Re-arm on successful write OR whenever socket bytesWritten advanced so an actively
              // draining HD/Wi-Fi viewer hovering above Node's 16 KB highWaterMark isn't falsely dropped.
              if (sub.res.write(chunk)) this._armStall(sub);
              else if (sub.res.socket && Number(sub.res.socket.bytesWritten) > (sub.lastBytesWritten || 0)) this._armStall(sub);
              if (sub.res.socket && Number(sub.res.socket.bytesWritten) > (sub.lastBytesWritten || 0)) {
                sub.lastBytesWritten = Number(sub.res.socket.bytesWritten);
              }
            } catch { this.unsubscribe(sub, 'write failed'); }
          }
        };
        this._armUpstreamStall();
        if (firstChunk && firstChunk.length) pushChunk(firstChunk);
        upstreamRes.on('data', pushChunk);
        upstreamRes.on('end', () => {
          for (const sub of [...this.subs]) {
            if (sub.mode === 'pipe') continue;
            try { if (!sub.res.destroyed) sub.res.end(); } catch {}
          }
          this.close('upstream ended');
        });
        upstreamRes.on('error', () => this.close('upstream error'));
      };
      // Headers landed but no bytes ever arrive → tear everyone down; the players re-request
      // (this replaces the solo path's post-headers first-byte timeout).
      const firstByte = setTimeout(() => this.close('no first byte'), IPTV_NATIVE_FIRST_BYTE_TIMEOUT_MS);
      if (firstByte.unref) firstByte.unref();
      const onPreEnd = () => {
        clearTimeout(firstByte);
        if (started || this.closed) return;
        startBinary(null);
        for (const sub of [...this.subs]) {
          if (sub.mode === 'pipe') continue;
          try { if (!sub.res.destroyed) sub.res.end(); } catch {}
        }
        this.close('upstream ended');
      };
      const onPreErr = () => { clearTimeout(firstByte); this.close('upstream error'); };
      upstreamRes.once('end', onPreEnd);
      upstreamRes.once('error', onPreErr);
      upstreamRes.once('data', (firstChunk) => {
        clearTimeout(firstByte);
        upstreamRes.off('end', onPreEnd);
        upstreamRes.off('error', onPreErr);
        if (this.closed) return;
        const headText = firstChunk.subarray(0, 64).toString('utf8').replace(/^\uFEFF/, '').trimStart();
        if (playlistBase && headText.startsWith('#EXTM3U')) {
          this.finite = true;
          iptvSharedHubs.delete(this.shareKey);
          this._untrack();
          this._serveHlsPlaylist(upstreamRes, status, playlistBase, opts && opts.mediaUri, [firstChunk]);
          return;
        }
        startBinary(firstChunk);
      });
    },
    // `mediaUri` is the OPENER's relay choice and is used only for pipe subscribers (browser remux
    // tee). Every http subscriber gets the playlist rewritten with its own `sub.mediaUri`: each
    // relay closure carries that viewer's token and user id, so one shared rewrite would hand a
    // user the admin's raw provider addresses, or the admin a user's relay links (audit S1-1).
    _serveHlsPlaylist(upstreamRes, status, playlistBase, mediaUri, initialChunks = []) {
      const chunks = Array.isArray(initialChunks) ? [...initialChunks] : [];
      let len = chunks.reduce((a, b) => a + b.length, 0);
      const firstByte = setTimeout(() => this.close('no first byte'), IPTV_NATIVE_FIRST_BYTE_TIMEOUT_MS);
      if (firstByte.unref) firstByte.unref();
      upstreamRes.on('data', (chunk) => {
        if (this.closed) return;
        if (!len) clearTimeout(firstByte);
        const room = (512 * 1024) - len;
        if (room > 0) chunks.push(chunk.length > room ? chunk.subarray(0, room) : chunk);
        len += chunk.length;
      });
      upstreamRes.on('end', () => {
        if (this.closed) return;
        const text = Buffer.concat(chunks).toString('utf8');
        let openerBuf = null; // pipe subscribers: today's opener rewrite, made at most once
        const headersFor = (buf) => ({
          ...this.headers,
          'content-type': this.headers['content-type'] || 'application/vnd.apple.mpegurl',
          'content-length': String(buf.length),
        });
        for (const sub of [...this.subs]) {
          if (sub.mode === 'pipe') {
            try {
              if (!openerBuf) openerBuf = Buffer.from(rewriteIptvHlsPlaylist(text, playlistBase, mediaUri));
              if (sub.onLive) sub.onLive();
              if (sub.onChunk) sub.onChunk(openerBuf);
            } catch { this.unsubscribe(sub, 'write failed'); }
            continue;
          }
          try {
            const buf = Buffer.from(rewriteIptvHlsPlaylist(text, playlistBase, sub.mediaUri));
            if (!sub.res.headersSent && !sub.res.destroyed) sub.res.writeHead(status, headersFor(buf));
            if (!sub.res.destroyed) sub.res.end(buf);
          } catch { this.unsubscribe(sub, 'write failed'); }
        }
        this.close('playlist sent');
      });
      upstreamRes.on('error', () => this.close('upstream error'));
    },
    failAll(respond) {
      // Startup failed before any bytes: every queued viewer gets the SAME error response the
      // solo path would have produced (negative cache handling already ran in the opener).
      this.closed = true;
      this._untrack();
      // Only remove OUR entry: a finite hub leaves the map early, and a newer hub may now hold
      // this key for other viewers (audit S1-8).
      if (iptvSharedHubs.get(this.shareKey) === this) iptvSharedHubs.delete(this.shareKey);
      for (const sub of [...this.subs]) {
        this.subs.delete(sub);
        if (sub.stallTimer) clearTimeout(sub.stallTimer);
        if (sub.mode === 'pipe') {
          // The pipe's owner decides: its onFail runs the URL remux fallback on the same slot,
          // or ends the request and the slot itself when no fallback can run.
          try { if (sub.onFail) sub.onFail(); } catch {}
          continue;
        }
        try { respond(sub.res); } catch {}
        sub.slot.done('startup failed');
      }
    },
    close(reason = 'closed') {
      if (this.closed) return;
      this.closed = true;
      this._untrack();
      if (this.lingerTimer) clearTimeout(this.lingerTimer);
      if (this.upstreamStallTimer) { clearTimeout(this.upstreamStallTimer); this.upstreamStallTimer = null; }
      forgetIptvViewerLinger(this);
      if (iptvSharedHubs.get(this.shareKey) === this) iptvSharedHubs.delete(this.shareKey); // see failAll (S1-8)
      try { if (this.upstreamReq) { this.upstreamReq.removeAllListeners('error'); this.upstreamReq.on('error', () => {}); this.upstreamReq.destroy(); } } catch {}
      for (const sub of [...this.subs]) this.unsubscribe(sub, reason);
      if (reason !== 'idle (no viewers)' && reason !== 'playlist sent') {
        console.log(`[iptv share] ${this.label} hub closed (${reason})`);
      }
    },
  };
  return hub;
}

function proxyIptvNative(ctx, target, hops = 0, meta = {}) {
  const shareCid = ctx.url && ctx.url.searchParams ? String(ctx.url.searchParams.get('cid') || '') : '';
  const shareKey = iptvShareKey(meta, shareCid, !!meta.alt);
  const slot = beginIptvLiveSlot(ctx, meta, shareKey);
  slot.kind = 'native-proxy'; // Node owns the upstream; eviction destroys it synchronously
  // Shared fan-out: if this channel is ALREADY flowing (or starting) for another viewer, join
  // its hub — no new provider connection, ring-buffer backfill = instant start. Otherwise this
  // request becomes the hub's opener: it runs the full hardened open flow below and hands the
  // upstream to the hub on success, so late same-channel viewers join instead of re-opening.
  const existingHub = iptvSharedHubs.get(shareKey);
  if (existingHub && existingHub.joinable()) {
    existingHub.subscribe(ctx, slot, iptvNativeLogLabel(meta), { mediaUri: meta.mediaUri });
    console.log(`[iptv share] ${iptvNativeLogLabel(meta)} joined shared upstream (${existingHub.subs.size} viewer(s))`);
    return;
  }
  // A new provider stream: make room under the source's "Max connections" first (brief 113).
  const room = makeRoomOnIptvSource(meta.sourceId, slot.key, { evict: iptvNativeMime(target) !== 'application/x-mpegURL' });
  if (!room.ok) {
    slot.done('provider limit');
    return sendIptvNativeError(ctx.res, room.status, room.reason);
  }
  const hub = createIptvLiveHub(shareKey, iptvNativeLogLabel(meta), { sourceId: meta.sourceId });
  // HLS playlists are snapshots, not a TS pipe. Mark finite before the first byte so a remux
  // opener cannot join this hub and treat the playlist as a media stream.
  if (iptvNativeMime(target) === 'application/x-mpegURL') hub.finite = true;
  else trackIptvHub(hub, slot.key);
  iptvSharedHubs.set(shareKey, hub);
  let handedOff = false; // once the hub owns the upstream, the solo teardown below must not touch it
  let up = null;
  let done = false;
  let delayTimer = null;
  let firstByteTimer = null;
  let clientStallTimer = null;
  let refreshedForStaleChannel = false;
  const label = iptvNativeLogLabel(meta);
  const clearFirstByteTimer = () => { if (firstByteTimer) clearTimeout(firstByteTimer); firstByteTimer = null; };
  const clearClientStall = () => { if (clientStallTimer) clearTimeout(clientStallTimer); clientStallTimer = null; };
  // Dead-client watchdog: an Android WebView renderer crash can half-close the client socket WITHOUT
  // firing 'close'/'aborted', so pipe backpressure would pause the upstream forever and pin a provider
  // connection. Armed after headers and re-armed on every drained write; if the client drains nothing
  // for the idle window it's dead — reclaim the upstream. A healthy (even slow) client keeps draining.
  const armClientStall = () => {
    clearClientStall();
    clientStallTimer = setTimeout(() => stop('client stalled'), LIVE_REMUX_IDLE_TIMEOUT_MS);
    if (clientStallTimer.unref) clientStallTimer.unref();
  };
  const stop = (reason = 'closed', err) => {
    if (done) return;
    done = true;
    if (delayTimer) clearTimeout(delayTimer);
    clearFirstByteTimer();
    clearClientStall();
    if (handedOff) return; // the hub owns the upstream + this client now; solo teardown is over
    try { if (up) up.destroy(err || new Error(`live stream ${reason}`)); } catch {}
    if (/client closed|retuned|shutdown/i.test(String(reason || ''))) {
      try { if (ctx.req.socket && !ctx.req.socket.destroyed) ctx.req.socket.destroy(); } catch {}
      try { if (!ctx.res.destroyed && !ctx.res.writableEnded) ctx.res.destroy(); } catch {}
    }
    slot.done(reason);
    // The opener died before the upstream went live — any viewers QUEUED on the hub would hang
    // forever; give them a retryable error (their players re-request and one becomes the opener).
    hub.failAll((res) => { if (!res.headersSent && !res.destroyed) sendIptvNativeError(res, 503, 'live stream restarting - retry'); });
    ctx.req.off('close', onClientClose);
    ctx.req.off('aborted', onClientClose);
    ctx.res.off('close', onClientClose);
    ctx.res.off('error', onClientClose);
  };
  const onClientClose = () => stop('client closed');
  const fail = (status, body) => {
    const respond = (res) => {
      if (!res.headersSent && !res.destroyed) {
        if (typeof body === 'string') send(res, status, { error: body });
        else sendIptvNativeError(res, body.status || status || 502, body.reason || 'live stream unavailable');
      }
    };
    // Queued same-channel viewers get the SAME verdict the opener got (before stop() hands them
    // the generic retry error — a real upstream failure is more useful than "restarting").
    hub.failAll(respond);
    stop('failed');
    respond(ctx.res);
  };
  slot.setCloser((reason) => {
    stop(reason, new Error(`live stream ${reason}`));
    try { if (!ctx.res.destroyed) ctx.res.destroy(); } catch {}
  });
  ctx.req.once('close', onClientClose);
  ctx.req.once('aborted', onClientClose);
  ctx.res.once('close', onClientClose);
  ctx.res.once('error', onClientClose); // a socket error must reclaim the upstream (pipe() alone won't)

  const open = (rawTarget, hop, pinRetries = 0, uaIndex = 0) => {
    if (done || slot.closed) return;
    validateAndPinIptvUrl(rawTarget, 'Live stream URL', { personal: !!meta.personal }).then((pin) => openAllowed(rawTarget, hop, pin, pinRetries, uaIndex)).catch((e) => {
      console.error(`[iptv native] ${label} blocked upstream url: ${sanitizeIptvLogError(e)}`);
      fail(e.status || 400, e.message || 'blocked live stream url');
    });
  };
  const openAllowed = (rawTarget, hop, pin = null, pinRetries = 0, uaIndex = 0) => {
    if (done || slot.closed) return;
    let u;
    try {
      u = new URL(rawTarget);
      if (!/^https?:$/.test(u.protocol)) throw new Error('unsupported protocol');
    } catch {
      console.error(`[iptv native] ${label} invalid upstream url`);
      return fail(502, 'invalid live stream url');
    }
    if (hop > 5) {
      console.error(`[iptv native] ${label} too many redirects`);
      return fail(502, 'too many live stream redirects');
    }
    // Key the negative cache by endpoint (not per-UA): the attempt loop below already cycles
    // through every playback identity before it caches, so a cached failure means the endpoint
    // rejected ALL of them — re-trying the same identities on the next request is pointless
    // hammering. (The cache is cleared on any successful response, and the backoff TTL is short.)
    const failureKey = idHash(`${u.protocol}//${u.host}${u.pathname}`);
    const cachedFailure = iptvNativeErrorCache.get(failureKey);
    if (cachedFailure && cachedFailure.until > Date.now()) {
      if (!refreshedForStaleChannel && [401, 403, 429].includes(cachedFailure.status)) {
        refreshedForStaleChannel = true;
        const staleCh = meta.ch || (iptvCache.channels && Number.isInteger(meta.idx) ? iptvCache.channels[meta.idx] : null);
        refreshXtreamChannelForPlayback(staleCh, `cached native HTTP ${cachedFailure.status}`)
          .then((nextCh) => {
            const nextTarget = nextCh
              ? (meta.alt && nextCh.nativeFallbackUrl ? nextCh.nativeFallbackUrl : (nextCh.nativeUrl || nextCh.url))
              : '';
            if (nextTarget && nextTarget !== rawTarget && !done && !slot.closed) {
              console.error(`[iptv native] ${label} retrying refreshed Xtream channel #${nextCh.idx} "${nextCh.name}" after cached failure`);
              open(nextTarget, hop + 1);
              return;
            }
            fail(cachedFailure.status, cachedFailure);
          })
          .catch((e) => {
            console.error(`[iptv refresh] cached native failure refresh failed: ${sanitizeIptvLogError(e)}`);
            fail(cachedFailure.status, cachedFailure);
          });
        return;
      }
      return fail(cachedFailure.status, cachedFailure);
    }
    const lib = u.protocol === 'https:' ? https : http;
    const headers = {
      'user-agent': iptvPlaybackUserAgent(uaIndex),
      accept: '*/*',
      connection: 'close',
    };
    if (ctx.req.headers.range) headers.range = ctx.req.headers.range;
    const markPinFailure = () => {
      if (pin && typeof pin.onFailure === 'function') {
        try { pin.onFailure(); } catch {}
      }
    };
    const retryPinnedAddress = (reason) => {
      markPinFailure();
      if (ctx.res.headersSent || ctx.res.destroyed || done || slot.closed) return false;
      if (!pin || !pin.cacheHost || !pin.address || (pin.addressCount || 0) <= pinRetries + 1) return false;
      clearFirstByteTimer();
      const old = up; up = null;
      try {
        if (old) {
          old.removeAllListeners('error');
          // Destroying an aborted ClientRequest emits 'error' ASYNCHRONOUSLY (next tick), outside
          // this try/catch. With the real handler removed and no replacement, that becomes an
          // unhandled 'error' event and crashes the whole process — taking every stream down for a
          // single channel's startup timeout. Swallow the abort error: we are intentionally
          // discarding this request and the new attempt below owns error handling.
          old.on('error', () => {});
          old.destroy();
        }
      } catch {}
      console.error(`[iptv native] ${label} pinned upstream failed (${reason}); retrying next address`);
      open(rawTarget, hop, pinRetries + 1, uaIndex);
      return true;
    };
    up = lib.request(u, {
      method: 'GET',
      headers,
      agent: false,
      ...(pin && typeof pin.lookup === 'function' ? { lookup: pin.lookup } : {}),
    }, (r) => {
      clearFirstByteTimer();
      if (done || slot.closed) { r.resume(); return; }
      if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location) {
        r.resume();
        return open(new URL(r.headers.location, u).href, hop + 1);
      }
      if ((r.statusCode || 0) >= 400) {
        const chunks = [];
        let len = 0;
        r.on('data', (c) => {
          if (len < 2048) chunks.push(c.slice(0, Math.max(0, 2048 - len)));
          len += c.length;
        });
        r.on('end', async () => {
          if (done || slot.closed) return;
          const body = Buffer.concat(chunks).toString('utf8');
          const status = r.statusCode || 502;
          const reason = iptvNativeFailureReason(status, body);
          if (!refreshedForStaleChannel && (status === 401 || status === 403)) {
            refreshedForStaleChannel = true;
            const staleCh = meta.ch || (iptvCache.channels && Number.isInteger(meta.idx) ? iptvCache.channels[meta.idx] : null);
            const nextCh = await refreshXtreamChannelForPlayback(staleCh, `native HTTP ${status}`);
            const nextTarget = nextCh
              ? (meta.alt && nextCh.nativeFallbackUrl ? nextCh.nativeFallbackUrl : (nextCh.nativeUrl || nextCh.url))
              : '';
            if (nextTarget && nextTarget !== rawTarget && !done && !slot.closed) {
              console.error(`[iptv native] ${label} retrying refreshed Xtream channel #${nextCh.idx} "${nextCh.name}"`);
              return open(nextTarget, hop + 1);
            }
          }
          if (shouldRetryIptvUserAgent(status, reason, uaIndex) && !done && !slot.closed) {
            console.error(`[iptv native] ${label} provider bot-protection with playback identity ${uaIndex + 1}; retrying alternate identity`);
            return open(rawTarget, hop, pinRetries, uaIndex + 1);
          }
          iptvNativeErrorCache.set(failureKey, {
            status,
            reason,
            until: Date.now() + iptvNativeFailureCacheTtl(status, reason),
          });
          if (iptvNativeErrorCache.size > 2000) iptvNativeErrorCache = new Map([...iptvNativeErrorCache].slice(-1000));
          console.error(`[iptv native] ${label} upstream HTTP ${status} (${reason})`);
          fail(status, { status, reason });
        });
        return;
      }
      // Provider accepted this identity — drop any stale negative entry so a channel that just
      // came back doesn't stay shadow-blocked for the remainder of the backoff TTL.
      iptvNativeErrorCache.delete(failureKey);
      const out = {
        'content-type': r.headers['content-type'] || 'application/octet-stream',
        'cache-control': 'no-store',
        connection: 'close',
        'x-content-type-options': 'nosniff',
        'x-accel-buffering': 'no',
      };
      for (const h of ['content-length', 'content-range', 'accept-ranges']) {
        if (r.headers[h]) out[h] = r.headers[h];
      }
      // HANDOFF: the shared hub owns the upstream from here. This viewer becomes subscriber #1
      // (subscribe rewires their slot closer to hub.unsubscribe), every queued/later same-channel
      // viewer is fanned the same bytes, and the solo teardown machinery above stands down —
      // stop() no-ops via handedOff, and the upstream lifecycle (per-subscriber stall watchdogs,
      // first-byte watchdog, linger, last-leave close) belongs to the hub.
      clearFirstByteTimer();
      clearClientStall();
      handedOff = true;
      done = true;
      const upstreamReq = up;
      up = null;
      ctx.req.off('close', onClientClose);
      ctx.req.off('aborted', onClientClose);
      ctx.res.off('close', onClientClose);
      ctx.res.off('error', onClientClose);
      hub.subscribe(ctx, slot, label, { mediaUri: meta.mediaUri });
      // attach's mediaUri is the opener's, for pipe subscribers only; http viewers use their own.
      hub.attach(r, upstreamReq, r.statusCode || 200, out, { playlistBase: u.href, mediaUri: meta.mediaUri });
    });
    slot.setCloser((reason) => {
      stop(reason, new Error(`live stream ${reason}`));
      try { if (!ctx.res.destroyed) ctx.res.destroy(); } catch {}
    });
    up.on('error', (e) => {
      if (done || slot.closed || /live stream (retuned|client closed|shutdown)/i.test(String(e && e.message))) return;
      if (retryPinnedAddress('connection error')) return;
      markPinFailure();
      console.error(`[iptv native] ${label} upstream error: ${String(e.message).slice(0, 160)}`);
      if (!ctx.res.headersSent) send(ctx.res, 502, { error: 'live stream failed' });
      else try { ctx.res.destroy(e); } catch {}
      stop('upstream error');
    });
    firstByteTimer = setTimeout(() => {
      if (retryPinnedAddress('startup timeout')) return;
      markPinFailure();
      fail(504, { status: 504, reason: 'live stream startup timeout' });
    }, IPTV_NATIVE_FIRST_BYTE_TIMEOUT_MS);
    firstByteTimer.unref();
    // A hub handoff or a retune clears `up`, and this socket's timer can still fire after that.
    const thisRequest = up;
    thisRequest.setTimeout(IPTV_NATIVE_FIRST_BYTE_TIMEOUT_MS, () => {
      if (up !== thisRequest) return;
      if (retryPinnedAddress('upstream timeout')) return;
      markPinFailure();
      thisRequest.destroy(new Error('live stream upstream timeout'));
    });
    up.end();
  };

  if ((slot.replaced || room.closed) && hops === 0) {
    // A stream stopped for the limit gets the same short grace as a retune (longer if its
    // connection belonged to an ffmpeg that has to exit first).
    const graceMs = room.ffmpegClosed ? IPTV_LIVE_RETUNE_GRACE_MS : IPTV_LIVE_RETUNE_GRACE_NATIVE_MS;
    delayTimer = setTimeout(() => { delayTimer = null; open(target, hops); }, graceMs);
    delayTimer.unref();
  } else {
    open(target, hops);
  }
}
// One playlist item for a viewer who is not an admin. No live slot: a player asks for several of
// these beside its playlist polls, and each lasts seconds. Every hop passes the address check.
async function proxyIptvMedia(ctx, rawUrl, mediaUri, opts = {}) {
  let up = null;
  ctx.res.once('close', () => { try { if (up) up.destroy(); } catch {} });
  let current = rawUrl;
  for (let hop = 0; hop <= 5; hop++) {
    let pin;
    try { pin = await validateAndPinIptvUrl(current, 'Live stream URL', { personal: !!opts.personal }); }
    catch (e) { return send(ctx.res, e.status || 400, { error: e.message || 'blocked live stream url' }); }
    if (ctx.res.destroyed) return undefined;
    const u = new URL(pin.href);
    const headers = { 'user-agent': IPTV_NATIVE_PROXY_UA, accept: '*/*', connection: 'close' };
    if (ctx.req.headers.range) headers.range = ctx.req.headers.range;
    const r = await new Promise((resolve) => {
      const req = (u.protocol === 'https:' ? https : http).request(u, {
        method: 'GET',
        headers,
        agent: false,
        ...(typeof pin.lookup === 'function' ? { lookup: pin.lookup } : {}),
      }, resolve);
      up = req;
      req.on('error', () => { if (pin.onFailure) pin.onFailure(); resolve(null); });
      req.setTimeout(IPTV_NATIVE_FIRST_BYTE_TIMEOUT_MS, () => req.destroy(new Error('live stream upstream timeout')));
      req.end();
    });
    if (ctx.res.destroyed) { if (r) r.resume(); return undefined; }
    if (!r) return sendIptvNativeError(ctx.res, 502, 'live stream unavailable');
    const status = r.statusCode || 502;
    if (status >= 300 && status < 400 && r.headers.location) {
      r.resume();
      current = new URL(r.headers.location, u).href;
      continue;
    }
    if (status >= 400) {
      r.resume();
      return sendIptvNativeError(ctx.res, status, 'live stream unavailable');
    }
    const out = {
      'content-type': safeMediaType(r.headers['content-type'] || 'application/octet-stream'),
      'cache-control': 'no-store',
      connection: 'close',
      'x-content-type-options': 'nosniff',
      'x-accel-buffering': 'no',
    };
    const serveRewrittenPlaylist = (initialChunks = []) => {
      const chunks = [...initialChunks];
      let len = chunks.reduce((a, b) => a + b.length, 0);
      r.on('data', (c) => {
        len += c.length;
        if (len > IPTV_MEDIA_PLAYLIST_MAX) r.destroy(new Error('playlist too large'));
        else chunks.push(c);
      });
      r.once('error', () => sendIptvNativeError(ctx.res, 502, 'live stream unavailable'));
      r.once('end', () => {
        const body = Buffer.from(rewriteIptvHlsPlaylist(Buffer.concat(chunks).toString('utf8'), u.href, mediaUri));
        if (ctx.res.destroyed) return;
        ctx.res.writeHead(status, { ...out, 'content-length': String(body.length) });
        ctx.res.end(body);
      });
    };
    if (/mpegurl/i.test(out['content-type']) || /\.m3u8$/i.test(u.pathname)) {
      serveRewrittenPlaylist();
      return undefined;
    }
    for (const h of ['content-length', 'content-range', 'accept-ranges']) {
      if (r.headers[h]) out[h] = r.headers[h];
    }
    const onEmptyEnd = () => {
      if (ctx.res.destroyed || ctx.res.headersSent) return;
      ctx.res.writeHead(status, out);
      ctx.res.end();
    };
    const onPreErr = () => {
      if (!ctx.res.headersSent) sendIptvNativeError(ctx.res, 502, 'live stream unavailable');
      else try { ctx.res.destroy(); } catch {}
    };
    r.once('end', onEmptyEnd);
    r.once('error', onPreErr);
    r.once('data', (firstChunk) => {
      r.off('end', onEmptyEnd);
      r.off('error', onPreErr);
      if (ctx.res.destroyed) { r.resume(); return; }
      const headText = firstChunk.subarray(0, 64).toString('utf8').replace(/^\uFEFF/, '').trimStart();
      if (headText.startsWith('#EXTM3U')) {
        delete out['content-length'];
        delete out['content-range'];
        delete out['accept-ranges'];
        serveRewrittenPlaylist([firstChunk]);
        return;
      }
      ctx.res.writeHead(status, out);
      ctx.res.write(firstChunk);
      r.on('error', () => { try { ctx.res.destroy(); } catch {} });
      r.pipe(ctx.res);
    });
    return undefined;
  }
  return sendIptvNativeError(ctx.res, 502, 'too many live stream redirects');
}
function shouldResolveIptvRemuxRedirect(err) {
  const text = String(err || '');
  return /redirect|server returned\s+30\d|http error\s+30\d|error opening input|i\/o error/i.test(text);
}
async function resolveIptvRemuxRedirect(rawTarget, maxHops = 5) {
  let current = String(rawTarget || '').trim();
  for (let hop = 0; hop <= maxHops; hop++) {
    const pin = await validateAndPinIptvUrl(current, 'Live stream URL');
    const u = new URL(pin.href);
    const lib = u.protocol === 'https:' ? https : http;
    const next = await new Promise((resolve, reject) => {
      const req = lib.request(u, {
        method: 'GET',
        headers: {
          'user-agent': IPTV_NATIVE_PROXY_UA,
          accept: '*/*',
          connection: 'close',
        },
        agent: false,
        ...(pin && typeof pin.lookup === 'function' ? { lookup: pin.lookup } : {}),
      }, (res) => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          resolve(new URL(res.headers.location, u).href);
          return;
        }
        req.destroy();
        resolve('');
      });
      req.on('error', reject);
      req.setTimeout(2500, () => req.destroy(new Error('live remux redirect probe timeout')));
      req.end();
    });
    if (!next) return current;
    current = next;
  }
  throw new Error('too many live stream redirects');
}
async function resolveIptvRemuxRedirectFor(rawTarget, { maxHops = 5, personal = false } = {}) {
  if (!personal) return resolveIptvRemuxRedirect(rawTarget, maxHops);
  let current = String(rawTarget || '').trim();
  for (let hop = 0; hop <= maxHops; hop++) {
    const pin = await validateAndPinIptvUrl(current, 'Live stream URL', { personal: true });
    const u = new URL(pin.href);
    const lib = u.protocol === 'https:' ? https : http;
    const next = await new Promise((resolve, reject) => {
      const req = lib.request(u, {
        method: 'GET',
        headers: { 'user-agent': IPTV_NATIVE_PROXY_UA, accept: '*/*', connection: 'close' },
        agent: false,
        ...(pin && typeof pin.lookup === 'function' ? { lookup: pin.lookup } : {}),
      }, (res) => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          resolve(new URL(res.headers.location, u).href);
          return;
        }
        req.destroy();
        resolve('');
      });
      req.on('error', reject);
      req.setTimeout(2500, () => req.destroy(new Error('live remux redirect probe timeout')));
      req.end();
    });
    if (!next) return current;
    current = next;
  }
  throw new Error('too many live stream redirects');
}
let iptvRefreshing = false;
let iptvWarmRunning = false;
let iptvWarmTimer = null;
let iptvWarmSoonTimer = null;
let iptvWarmNextAt = 0;
let iptvWarmSoonNextAt = 0;
let iptvWarmReason = '';
let iptvPlaybackRefreshPromise = null;
function iptvSourceKey(s) {
  const mode = s.iptvMode === 'xtream' ? 'xt' : 'm3u';
  const source = mode === 'xt'
    ? `${s.xtHost || ''}|${s.xtUser || ''}|${s.xtPass || ''}`
    : `${s.iptvUrl || ''}`;
  return `${cleanIptvSourceId(s.id)}:${mode}:${idHash(source)}`;
}
function epgSourceKey(s) {
  return idHash(`${iptvSourceKey(s)}|epg:${xmltvGuideUrl(s) || ''}`);
}
function xmltvGuideUrl(s) {
  if (s.epgUrl) return s.epgUrl;
  if (s.iptvMode !== 'xtream' || !s.xtHost || !s.xtUser || !s.xtPass) return '';
  const base = String(s.xtHost || '').replace(/\/+$/, '');
  return `${base}/xmltv.php?username=${encodeURIComponent(s.xtUser || '')}&password=${encodeURIComponent(s.xtPass || '')}`;
}
function iptvPlaybackNameKey(s) {
  return String(s || '').toLowerCase()
    .replace(/^\s*\|[a-z]{2,3}\|\s*/i, '')
    .replace(/^\s*[a-z]{2,3}\s*[:|-]\s*/i, '')
    .replace(/\[[^\]]*\]|\([^)]*\)/g, ' ')
    .replace(/\b(uhd|fhd|hd|sd|4k|8k|1080p?|720p?|h26[45]|hevc|raw|vip|backup)\b/gi, ' ')
    .replace(/[^a-z0-9]+/g, '');
}
function findRefreshedXtreamChannel(staleCh, channels) {
  if (!staleCh || !Array.isArray(channels) || !channels.length) return null;
  const staleId = String(staleCh.id || '');
  const staleStream = String(staleCh.xtreamId || '');
  const byId = staleId ? channels.find((c) => String(c.id || '') === staleId) : null;
  if (byId) return byId;
  const key = iptvPlaybackNameKey(staleCh.name);
  if (!key) return null;
  const matches = channels.filter((c) => iptvPlaybackNameKey(c.name) === key);
  if (!matches.length) return null;
  if (staleCh.group) {
    const groupKey = iptvPlaybackNameKey(staleCh.group);
    const sameGroup = matches.find((c) => iptvPlaybackNameKey(c.group) === groupKey);
    if (sameGroup) return sameGroup;
  }
  return matches.find((c) => String(c.xtreamId || '') !== staleStream) || matches[0];
}
function persistXtreamChannelCache(key, channels, sourceId = IPTV_LEGACY_SOURCE_ID) {
  try {
    writeIptvDiskCache(sourceId, {
      key,
      at: Date.now(),
      channels: channels.map(({ url: _u, nativeUrl: _nu, nativeFallbackUrl: _nfu, ...c }) => c),
    });
  } catch {}
}
function xtreamPanelFetchOptions(opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (!headers['user-agent']) headers['user-agent'] = IPTV_NATIVE_PROXY_UA;
  return {
    ...opts,
    headers: {
      ...headers,
      'cache-control': 'no-cache',
      pragma: 'no-cache',
    },
  };
}
function xtreamM3uPlaylistUrl(s) {
  const base = String(s.xtHost || '').replace(/\/+$/, '');
  return `${base}/get.php?username=${encodeURIComponent(s.xtUser || '')}&password=${encodeURIComponent(s.xtPass || '')}&output=ts&type=m3u_plus&_=${Date.now().toString(36)}`;
}
function xtreamIdFromStreamUrl(raw) {
  try {
    const u = new URL(String(raw || ''));
    const m = /\/live\/[^/]+\/[^/]+\/(\d+)\.(?:ts|m3u8)(?:$|[?#])/i.exec(u.pathname);
    return m ? m[1] : '';
  } catch { return ''; }
}
async function fetchXtreamM3uChannelsForPlayback(s, key, reason) {
  let list = [];
  let lastError = null;
  for (let uaIndex = 0; uaIndex < IPTV_PLAYBACK_USER_AGENTS.length; uaIndex++) {
    try {
      list = await fetchM3uChannelsStream(xtreamM3uPlaylistUrl(s), {
        personal: !!(s && s.ownerUserId),
        maxChannels: 20000,
        timeoutMs: 15000,
        deadlineMs: 90000,
        headers: {
          'cache-control': 'no-cache',
          pragma: 'no-cache',
          'user-agent': iptvPlaybackUserAgent(uaIndex),
        },
      });
      lastError = null;
      break;
    } catch (e) {
      lastError = e;
      if (!shouldRetryIptvFetchUserAgent(e, uaIndex)) throw e;
      console.error(`[iptv refresh] Xtream M3U fallback hit provider protection with playback identity ${uaIndex + 1}; retrying alternate identity`);
    }
  }
  if (lastError) throw lastError;
  const channels = list.map((c, i) => {
    const xtreamId = xtreamIdFromStreamUrl(c.url);
    if (!xtreamId) return { ...c, idx: i };
    return {
      ...c,
      idx: i,
      id: 'xt' + xtreamId,
      xtreamId,
      ...xtChannelUrls(s, xtreamId),
    };
  }).filter((c) => c.xtreamId);
  if (channels.length) {
    const sourceId = cleanIptvSourceId(s.id);
    const nextCache = { key, at: Date.now(), channels };
    iptvSourceCaches.set(sourceId, nextCache);
    persistXtreamChannelCache(key, channels, sourceId);
    clearIptvAggregateCache();
    console.error(`[iptv refresh] Xtream M3U fallback refreshed ${channels.length} channel(s) after ${reason}`);
  }
  return channels;
}
async function refreshXtreamChannelForPlayback(staleCh, reason = 'playback rejection') {
  const s = sourceForIptvChannel(staleCh);
  if (!s || s.iptvMode !== 'xtream' || !staleCh || !staleCh.xtreamId) return null;
  const key = iptvSourceKey(s);
  const sourceId = cleanIptvSourceId(s.id);
  if (!iptvPlaybackRefreshPromise || iptvPlaybackRefreshPromise.sourceId !== sourceId) {
    iptvPlaybackRefreshPromise = fetchIptvChannels(s, key)
      .catch((e) => {
        console.error(`[iptv refresh] forced Xtream channel refresh failed after ${reason}: ${sanitizeIptvLogError(e)}`);
        return [];
      })
      .finally(() => { iptvPlaybackRefreshPromise = null; });
    iptvPlaybackRefreshPromise.sourceId = sourceId;
  }
  const channels = await iptvPlaybackRefreshPromise;
  let next = findRefreshedXtreamChannel(staleCh, channels);
  let source = 'API';
  if (!next || String(next.xtreamId || '') === String(staleCh.xtreamId || '')) {
    try {
      const m3uChannels = await fetchXtreamM3uChannelsForPlayback(s, key, reason);
      const m3uNext = findRefreshedXtreamChannel(staleCh, m3uChannels);
      if (m3uNext) {
        next = m3uNext;
        source = 'M3U';
      }
    } catch (e) {
      console.error(`[iptv refresh] Xtream M3U fallback failed after ${reason}: ${sanitizeIptvLogError(e)}`);
    }
  }
  if (!next) {
    console.error(`[iptv refresh] forced Xtream channel refresh found no replacement after ${reason}: "${staleCh.name}" stream=${staleCh.xtreamId}`);
    return null;
  }
  if (String(next.xtreamId || '') === String(staleCh.xtreamId || '')) {
    console.error(`[iptv refresh] forced Xtream channel refresh kept same stream after ${reason}: "${staleCh.name}" stream=${staleCh.xtreamId}`);
    return null;
  }
  console.error(`[iptv refresh] stale Xtream channel refreshed via ${source} after ${reason}: "${staleCh.name}" stream=${staleCh.xtreamId} -> stream=${next.xtreamId}`);
  return next;
}
function sourceForIptvChannel(ch = {}) {
  const id = ch && ch.sourceId ? cleanIptvSourceId(ch.sourceId) : IPTV_LEGACY_SOURCE_ID;
  return iptvSourcesFromSettings(settings.peek()).find((src) => src.id === id) || null;
}
function scopeIptvChannels(src, channels) {
  const sourceId = cleanIptvSourceId(src.id);
  return (channels || []).slice(0, 20000).map((c, i) => {
    const rawId = String(c.sourceRawId || c.id || c.xtreamId || idHash(c.url || `${c.name}:${i}`));
    const scopedId = rawId.startsWith(`${sourceId}:`) ? rawId : `${sourceId}:${rawId}`;
    const sourceGroup = c.sourceGroup || c.group || 'Other';
    return {
      ...c,
      id: scopedId,
      sourceRawId: rawId.startsWith(`${sourceId}:`) ? rawId.slice(sourceId.length + 1) : rawId,
      sourceId,
      sourceName: src.name,
      sourceIdx: Number.isInteger(c.sourceIdx) ? c.sourceIdx : i,
      idx: i,
      sourceGroup,
      group: sourceGroup,
    };
  });
}
function aggregateIptvChannels(rows) {
  const activeRows = rows.filter((r) => r && Array.isArray(r.channels) && r.channels.length);
  const multiple = activeRows.length > 1;
  let idx = 0;
  return activeRows.flatMap(({ src, channels }) => channels.map((c) => {
    const sourceGroup = c.sourceGroup || c.group || 'Other';
    return {
      ...c,
      idx: idx++,
      sourceIdx: Number.isInteger(c.sourceIdx) ? c.sourceIdx : c.idx,
      group: multiple ? `${src.name}${IPTV_GROUP_SEPARATOR}${sourceGroup}` : sourceGroup,
      sourceGroup,
      _adult: computeAdultIptvChannel(c, sourceGroup),
    };
  }));
}
function sourceCacheLabel(src, channels) {
  return `${src.iptvMode === 'xtream' ? 'Xtream' : 'playlist'} source=${src.name} channels=${channels.length}`;
}
function iptvSourceErrorPayload(src, e) {
  return {
    sourceId: cleanIptvSourceId(src && src.id),
    sourceName: (src && src.name) || 'Live TV',
    mode: normalizeIptvMode(src && src.iptvMode),
    error: sanitizeIptvLogError(e).slice(0, 220),
  };
}
function publicIptvError(err = {}) {
  return {
    sourceId: cleanIptvSourceId(err.sourceId),
    sourceName: String(err.sourceName || 'Live TV').slice(0, 80),
    mode: normalizeIptvMode(err.mode),
    error: sanitizeIptvLogError(err.error || '').slice(0, 220),
  };
}
function isIptvChannelLoadError(errorText) {
  const text = String(errorText || '').toLowerCase();
  return text.includes('xtream channel load')
    || text.includes('m3u playlist')
    || text.includes('playlist upstream')
    || text.includes('no live channels found')
    || text.includes('xtream returned invalid json');
}
async function backgroundRefreshIptvSource(src, key, cachedChannels, label) {
  const sourceId = cleanIptvSourceId(src.id);
  if (iptvRefreshingSources.has(sourceId)) return;
  if (iptvPlaybackBusy()) {
    logIptvRefreshPaused(cachedChannels, label);
    return;
  }
  iptvRefreshingSources.add(sourceId);
  fetchIptvChannels(src, key)
    .then(() => clearIptvAggregateCache())
    .catch((e) => {
      console.error(`[iptv refresh] background channel refresh failed; keeping cached ${sourceCacheLabel(src, cachedChannels)}: ${sanitizeIptvLogError(e)}`);
      const hit = iptvSourceCaches.get(sourceId);
      if (hit) hit.at = Date.now() - (IPTV_CACHE_TTL_MS - 600000);
    })
    .finally(() => { iptvRefreshingSources.delete(sourceId); });
}
async function loadIptvChannelsForSource(src) {
  const sourceId = cleanIptvSourceId(src.id);
  const key = iptvSourceKey(src);
  const hit = iptvSourceCaches.get(sourceId);
  if (hit && hit.key === key && Date.now() - hit.at < IPTV_CACHE_TTL_MS) return hit.channels;
  if (hit && hit.key === key && hit.channels.length) {
    backgroundRefreshIptvSource(src, key, hit.channels, src.iptvMode === 'xtream' ? 'Xtream' : 'playlist');
    return hit.channels;
  }
  if (src.iptvMode === 'xtream') {
    const disk = readIptvDiskCaches()[sourceId];
    const channels = disk && disk.key === key ? scopeIptvChannels(src, hydrateXtreamCachedChannels(src, disk.channels)) : [];
    if (channels.length) {
      const next = { key, at: Number(disk.at) || 0, channels };
      iptvSourceCaches.set(sourceId, next);
      backgroundRefreshIptvSource(src, key, channels, 'persisted Xtream');
      return channels;
    }
  }
  try {
    return await fetchIptvChannels(src, key);
  } catch (e) {
    const disk = readIptvDiskCaches()[sourceId];
    if (src.iptvMode === 'xtream' && disk && disk.key === key && Array.isArray(disk.channels) && disk.channels.length) {
      const ageMin = Math.max(0, Math.round((Date.now() - (Number(disk.at) || 0)) / 60000));
      console.error(`[iptv] Xtream source failed; serving last cached playlist source=${src.name} channels=${disk.channels.length} age=${ageMin}m: ${sanitizeIptvLogError(e)}`);
      const channels = scopeIptvChannels(src, hydrateXtreamCachedChannels(src, disk.channels));
      iptvSourceCaches.set(sourceId, { key, at: Date.now() - (IPTV_CACHE_TTL_MS - 600000), channels });
      return channels;
    }
    throw e;
  }
}
function iptvAggregateKeyForSources(sources = []) {
  return (sources || []).filter(iptvSourceConfigured).map((src) => `${src.id}:${iptvSourceKey(src)}`).join('|');
}
async function loadIptvChannelState(sources = iptvSourcesFromSettings(settings.get())) {
  const usable = (sources || []).filter(iptvSourceConfigured);
  if (!usable.length) {
    return { channels: [], sourceErrors: [] };
  }
  const aggregateKey = iptvAggregateKeyForSources(usable);
  const aggHit = iptvAggregateCaches.get(aggregateKey);
  if (aggHit && Date.now() - aggHit.at < IPTV_CACHE_TTL_MS) {
    iptvCache = aggHit;
    return { channels: aggHit.channels, sourceErrors: aggHit.sourceErrors || [] };
  }
  if (iptvCache.key === aggregateKey && Date.now() - iptvCache.at < IPTV_CACHE_TTL_MS) {
    return { channels: iptvCache.channels, sourceErrors: iptvCache.sourceErrors || [] };
  }
  const rows = [];
  const errors = [];
  await mapLimit(usable, Math.min(3, usable.length), async (src) => {
    try {
      const channels = await loadIptvChannelsForSource(src);
      if (channels.length) rows.push({ src, channels });
      else {
        errors.push({ src, error: new Error('no live channels found in this source') });
        console.error(`[iptv] source "${src.name}" loaded no live channels`);
      }
    } catch (e) {
      errors.push({ src, error: e });
      console.error(`[iptv] source "${src.name}" failed: ${sanitizeIptvLogError(e)}`);
    }
  });
  const channels = aggregateIptvChannels(rows);
  const sourceErrors = errors.map(({ src, error }) => iptvSourceErrorPayload(src, error));
  const next = { key: aggregateKey, at: Date.now(), channels, sourceErrors };
  iptvAggregateCaches.delete(aggregateKey);
  iptvAggregateCaches.set(aggregateKey, next);
  while (iptvAggregateCaches.size > 16) iptvAggregateCaches.delete(iptvAggregateCaches.keys().next().value);
  iptvCache = next;
  return { channels, sourceErrors };
}
async function ensureIptvChannelStateForUser(user) {
  if (!user) {
    return { sources: [], channels: [], sourceErrors: [] };
  }
  const sources = iptvSourcesForUser(user, settings.peek());
  const aggregateKey = iptvAggregateKeyForSources(sources);
  if (!aggregateKey) {
    return { sources, channels: [], sourceErrors: [] };
  }
  const aggHit = iptvAggregateCaches.get(aggregateKey);
  if (aggHit && Array.isArray(aggHit.channels) && Date.now() - aggHit.at < IPTV_CACHE_TTL_MS) {
    iptvCache = aggHit;
    return { sources, channels: aggHit.channels, sourceErrors: aggHit.sourceErrors || [] };
  }
  if (iptvCache.key === aggregateKey && Array.isArray(iptvCache.channels) && Date.now() - iptvCache.at < IPTV_CACHE_TTL_MS) {
    return { sources, channels: iptvCache.channels || [], sourceErrors: iptvCache.sourceErrors || [] };
  }
  const state = await loadIptvChannelState(sources);
  return { sources, ...state };
}
const M3U_ATTR_RE = new Map();
function m3uAttr(meta, name) {
  let re = M3U_ATTR_RE.get(name);
  if (!re) { re = new RegExp(`${name}="([^"]*)"`, 'i'); M3U_ATTR_RE.set(name, re); }
  const m = re.exec(meta);
  return m ? m[1] : '';
}
function m3uChannelFromPair(meta, streamUrl, idx) {
  const name = (meta.split(',').pop() || '').trim();
  if (!name || !/^https?:\/\//i.test(streamUrl)) return null;
  return {
    idx,
    id: idHash(streamUrl),
    name,
    logo: m3uAttr(meta, 'tvg-logo'),
    group: m3uAttr(meta, 'group-title') || 'Other',
    tvgId: m3uAttr(meta, 'tvg-id'),
    url: streamUrl,
  };
}
function fetchM3uChannelsStream(playlistUrl, opts = {}) {
  const maxChannels = opts.maxChannels || 20000;
  const maxBytes = opts.maxBytes || 768 * 1024 * 1024;
  // Cap on the carried (unfinished) line only, never on the whole body.
  const maxLineBytes = opts.maxLineBytes || 1024 * 1024;
  const timeoutMs = opts.timeoutMs || 15000;
  const deadlineMs = opts.deadlineMs || 180000;
  const redirects = opts.redirects || 0;
  if (redirects > 5) return Promise.reject(new Error('m3u playlist has too many redirects'));
  let u;
  try { u = new URL(playlistUrl); } catch { return Promise.reject(new Error('invalid m3u playlist url')); }
  if (!['http:', 'https:'].includes(u.protocol)) return Promise.reject(new Error('invalid m3u playlist protocol'));
  let validated = null;
  return Promise.resolve()
    .then(() => validateAndPinIptvUrl(playlistUrl, 'M3U playlist URL', { personal: !!opts.personal }))
    .then((v) => { validated = v; })
    .then(() => new Promise((resolve, reject) => {
    const channels = [];
    const decoder = new StringDecoder('utf8');
    const client = u.protocol === 'https:' ? https : http;
    let settled = false, bytes = 0, carry = '', pendingMeta = null, req = null, resRef = null;
    const done = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      try { if (req) req.destroy(); } catch {}
      try { if (resRef) resRef.destroy(); } catch {}
      if (err) reject(err); else resolve(channels);
    };
    const consumeLine = (lineRaw) => {
      const line = String(lineRaw || '').trim();
      if (!line) return;
      if (line.startsWith('#EXTINF')) { pendingMeta = line; return; }
      if (line.startsWith('#')) return;
      if (!pendingMeta) return;
      const ch = m3uChannelFromPair(pendingMeta, line, channels.length);
      pendingMeta = null;
      if (ch) channels.push(ch);
      if (channels.length >= maxChannels) done();
    };
    const deadline = setTimeout(() => done(new Error(`m3u playlist timed out after ${Math.round(deadlineMs / 1000)}s`)), deadlineMs);
    const requestOptions = {
      headers: { ...(opts.headers || {}), 'user-agent': (opts.headers && opts.headers['user-agent']) || IPTV_NATIVE_PROXY_UA },
      ...(validated && typeof validated.lookup === 'function' ? { lookup: validated.lookup } : {}),
    };
    const markPinFailure = () => {
      if (validated && typeof validated.onFailure === 'function') {
        try { validated.onFailure(); } catch {}
      }
    };
    req = client.get(u, requestOptions, (res) => {
      resRef = res;
      if ([301, 302, 303, 307, 308].includes(res.statusCode || 0) && res.headers.location) {
        res.resume();
        try {
          const nextUrl = new URL(res.headers.location, u).toString();
          settled = true;
          clearTimeout(deadline);
          fetchM3uChannelsStream(nextUrl, { ...opts, redirects: redirects + 1 }).then(resolve, reject);
        } catch { reject(new Error('invalid m3u playlist redirect')); }
        return;
      }
      if ((res.statusCode || 0) < 200 || (res.statusCode || 0) >= 300) {
        res.resume();
        done(new Error(`m3u playlist HTTP ${res.statusCode || 0}`));
        return;
      }
      res.on('data', (chunk) => {
        bytes += chunk.length;
        if (bytes > maxBytes) return done(new Error(`m3u playlist too large (>${maxBytes} bytes)`));
        carry += decoder.write(chunk);
        // Split only when the new chunk can end a line: re-splitting one long partial line
        // on every chunk costs O(n^2) on a body with no line breaks (S2-8).
        if (chunk.includes(10)) {
          const lines = carry.split(/\r?\n/);
          carry = lines.pop() || '';
          for (const line of lines) {
            consumeLine(line);
            if (settled) return;
          }
        }
        if (carry.length > maxLineBytes) {
          done(new Error(`m3u playlist has no line breaks (line over ${Math.round(maxLineBytes / 1048576) || 1} MB)`));
        }
      });
      res.on('end', () => {
        carry += decoder.end();
        if (carry) consumeLine(carry);
        done();
      });
      res.on('error', (e) => { markPinFailure(); done(e); });
    });
    req.on('error', (e) => { markPinFailure(); done(e); });
    req.setTimeout(timeoutMs, () => { markPinFailure(); done(new Error('m3u playlist upstream timeout')); });
  }));
}
function keptIptvChannelCount(s, sourceId, key) {
  const hit = iptvSourceCaches.get(sourceId);
  if (hit && hit.key === key && Array.isArray(hit.channels) && hit.channels.length) return hit.channels.length;
  if (s.iptvMode === 'xtream') {
    const disk = readIptvDiskCaches()[sourceId];
    if (disk && disk.key === key && Array.isArray(disk.channels) && disk.channels.length) return disk.channels.length;
  }
  return 0;
}
async function fetchIptvChannels(s, key) {
  const sourceId = cleanIptvSourceId(s.id);
  const curXt = xtreamEpgSourceCaches.get(sourceId);
  if (!curXt || curXt.key !== key) xtreamEpgSourceCaches.delete(sourceId);
  let channels = [];
  if (s.iptvMode === 'xtream' && s.xtHost) {
    const base = String(s.xtHost).replace(/\/+$/, '');
    const apiBase = `${base}/player_api.php?username=${encodeURIComponent(s.xtUser || '')}&password=${encodeURIComponent(s.xtPass || '')}`;
    const fetchPanel = async (action, opts) => {
      let lastError = null;
      try {
        const u = `${apiBase}&action=${action}&_=${Date.now().toString(36)}`;
        for (let uaIndex = 0; uaIndex < IPTV_PLAYBACK_USER_AGENTS.length; uaIndex++) {
          try {
            const r = await fetchUrlExt(u, iptvFetchOptions(xtreamPanelFetchOptions({
              ...opts,
              personal: !!(s && s.ownerUserId),
              headers: { ...(opts && opts.headers ? opts.headers : {}), 'user-agent': iptvPlaybackUserAgent(uaIndex) },
            })));
            if ((r.status || 0) >= 400) {
              const body = r.body.toString('utf8', 0, 2048);
              throw new Error(`HTTP ${r.status} (${iptvNativeFailureReason(r.status || 502, body)})`);
            }
            return r;
          } catch (e) {
            lastError = e;
            if (!shouldRetryIptvFetchUserAgent(e, uaIndex)) throw e;
            console.error(`[iptv xtream] ${action} hit provider protection with playback identity ${uaIndex + 1}; retrying alternate identity`);
          }
        }
      } catch (e) {
        if (action === 'get_live_categories') {
          console.error(`[iptv xtream] optional category load failed for source "${String(s.name || 'Live TV').slice(0, 80)}": ${sanitizeIptvLogError(e)}; loading streams without categories`);
          return { status: 200, body: Buffer.from('[]') };
        }
        throw new Error(`Xtream channel load action=${action} host=${iptvSafeHost(s.xtHost)} failed: ${sanitizeIptvLogError(e)}`);
      }
      throw lastError || new Error('Xtream channel load failed');
    };
    try {
      const [catsR, streamsR] = await Promise.all([
        fetchPanel('get_live_categories', { timeoutMs: 10000, deadlineMs: 25000, maxBytes: 5 * 1024 * 1024 }),
        fetchPanel('get_live_streams', { timeoutMs: 10000, deadlineMs: 40000, maxBytes: 30 * 1024 * 1024 }),
      ]);
      let cats = {};
      try {
        cats = Object.fromEntries((JSON.parse(catsR.body.toString('utf8') || '[]') || []).map((c) => [String(c.category_id), c.category_name]));
      } catch (e) {
        console.error(`[iptv xtream] optional category JSON failed for source "${String(s.name || 'Live TV').slice(0, 80)}": ${sanitizeIptvLogError(e)}; loading streams without categories`);
      }
      let streams;
      try {
        streams = JSON.parse(streamsR.body.toString('utf8') || '[]') || [];
      } catch {
        throw new Error('xtream stream list returned invalid JSON (check host/credentials)');
      }
      channels = streams.slice(0, 20000).map((x, i) => {
        const hasArchive = Number(x.tv_archive) > 0;
        const archiveDays = hasArchive ? Math.max(1, Math.min(30, parseInt(x.tv_archive_duration || '1', 10) || 1)) : 0;
        return {
          idx: i, id: 'xt' + x.stream_id, name: x.name || 'Channel ' + x.stream_id,
          logo: x.stream_icon || '', group: cats[String(x.category_id)] || 'Other',
          tvgId: x.epg_channel_id || '', xtreamId: x.stream_id,
          ...(hasArchive ? { archive: true, archiveDays } : {}),
          ...xtChannelUrls(s, x.stream_id),
        };
      });
    } catch (panelError) {
      let fallback = [];
      try {
        fallback = await fetchXtreamM3uChannelsForPlayback(s, key, 'panel channel list failure');
      } catch (fallbackError) {
        throw new Error(`${sanitizeIptvLogError(panelError)}; Xtream M3U fallback failed: ${sanitizeIptvLogError(fallbackError)}`);
      }
      if (!fallback.length) throw new Error(`${sanitizeIptvLogError(panelError)}; Xtream M3U fallback returned no live channels`);
      console.error(`[iptv xtream] source "${String(s.name || 'Live TV').slice(0, 80)}" loaded ${fallback.length} channel(s) from M3U after panel list failed: ${sanitizeIptvLogError(panelError)}`);
      channels = fallback;
    }
  } else if (s.iptvUrl) {
    // Real-world playlists can exceed 500MB because providers mix live, FAST, VOD, and
    // series in one file. Stream-parse and stop at the channel cap instead of buffering it.
    channels = await fetchM3uChannelsStream(s.iptvUrl, { maxChannels: 20000, personal: !!(s && s.ownerUserId) });
  }
  channels = scopeIptvChannels(s, channels);
  if (!channels.length) {
    // One empty 200 answer must not replace a good list for 24 h (S2-3). Keep the prior list
    // for the same source and key and report it; a first-ever empty answer stays empty.
    const kept = keptIptvChannelCount(s, sourceId, key);
    if (kept) {
      console.error(`[iptv] source "${String(s.name || 'Live TV').slice(0, 80)}" returned 0 channels; keeping ${kept} cached`);
      throw new Error(`source returned 0 channels; keeping ${kept} cached channels`);
    }
  }
  iptvSourceCaches.set(sourceId, { key, at: Date.now(), channels });
  // Persist Xtream playlists for restart survival — WITHOUT credential-bearing stream URLs
  // (rebuilt from encrypted settings on read). M3U playlists may embed third-party tokens
  // in every line, so those stay memory-only.
  if (s.iptvMode === 'xtream') {
    persistXtreamChannelCache(key, channels, sourceId);
  }
  return channels;
}

// XMLTV: fetch and parse only the programmes for channels we actually carry.
function hydrateXmltvCache(raw, key) {
  if (!raw || raw.key !== key || !Array.isArray(raw.byChannel) || !Array.isArray(raw.byName)) return null;
  const at = Number(raw.at) || 0;
  if (!at || Date.now() - at > EPG_CACHE_STALE_MS) return null;
  const byChannel = new Map(raw.byChannel.map(([id, list]) => [String(id), Array.isArray(list) ? list : []]));
  const byName = new Map(raw.byName.map(([name, id]) => [String(name), String(id)]));
  return { key, at, byChannel, byName };
}
function persistXmltvCache(cache) {
  try {
    const sourceId = cleanIptvSourceId(cache.sourceId);
    const body = {
      key: cache.key,
      at: cache.at,
      byChannel: [...cache.byChannel.entries()],
      byName: [...cache.byName.entries()],
    };
    store.update('epgcaches', {}, (all) => { all[sourceId] = body; return all; });
    if (sourceId === IPTV_LEGACY_SOURCE_ID) store.write('epgcache', body);
  } catch {}
}
// A single cold guide request fans out across several channels from the same source. Without a
// shared promise every callback can download the same 50-120 MB XMLTV file and start its own worker.
// Scope the join by source + credential-safe guide key so settings changes never join stale input.
const epgFetchInflight = new Map(); // source + guide key -> { promise, controller, generation, sourceId }
const xmltvSourceGenerations = new Map();
let xmltvShuttingDown = false;
function xmltvCancellationError(message = 'XMLTV guide cancelled') {
  const err = new Error(message);
  err.code = 'XMLTV_CANCELLED';
  return err;
}
function isXmltvCancellationError(err) {
  return !!(err && (err.code === 'XMLTV_CANCELLED' || err.code === 'ABORT_ERR'));
}
function xmltvSourceGeneration(sourceId) {
  return xmltvSourceGenerations.get(cleanIptvSourceId(sourceId)) || 0;
}
function cancelXmltvFetchesForSource(sourceId, reason = 'XMLTV guide cancelled') {
  const id = cleanIptvSourceId(sourceId);
  const records = [...epgFetchInflight.values()].filter((record) => record.sourceId === id);
  if (!records.length) {
    // No stale job can publish, so no generation tombstone is needed. This keeps repeated
    // create/delete churn from growing a permanent map of random source ids.
    xmltvSourceGenerations.delete(id);
    return;
  }
  xmltvSourceGenerations.set(id, xmltvSourceGeneration(id) + 1);
  for (const record of records) {
    if (record.controller.signal.aborted) continue;
    record.controller.abort(xmltvCancellationError(reason));
  }
}
function cancelAllXmltvFetches(reason = 'XMLTV guide cancelled') {
  const sourceIds = new Set([...epgFetchInflight.values()].map((record) => record.sourceId));
  for (const sourceId of sourceIds) cancelXmltvFetchesForSource(sourceId, reason);
}
function assertXmltvFetchCurrent(s, key, generation, signal) {
  const sourceId = cleanIptvSourceId(s.id);
  if (xmltvShuttingDown || (signal && signal.aborted)) {
    throw (signal && signal.reason instanceof Error) ? signal.reason : xmltvCancellationError('XMLTV guide cancelled during shutdown');
  }
  if (xmltvSourceGeneration(sourceId) !== generation) {
    throw xmltvCancellationError('XMLTV guide cancelled because its source changed');
  }
  const current = iptvSourcesFromSettings(settings.get()).find((src) => cleanIptvSourceId(src.id) === sourceId);
  if (!current || epgSourceKey(current) !== key) {
    throw xmltvCancellationError('XMLTV guide cancelled because its source is no longer current');
  }
}
function refreshXmltvInBackground(s, key, sourceChannels) {
  const sourceId = cleanIptvSourceId(s.id);
  if (epgRefreshingSources.has(sourceId)) return;
  epgRefreshingSources.add(sourceId);
  fetchXmltv(s, key, sourceChannels).catch((e) => {
    if (!isXmltvCancellationError(e)) console.error('[xmltv refresh]', e.message);
  })
    .finally(() => { epgRefreshingSources.delete(sourceId); });
}
async function ensureXmltv(s = iptvSourcesFromSettings(settings.get())[0], sourceChannels = null) {
  const xmltvUrl = xmltvGuideUrl(s);
  if (!xmltvUrl) return null;
  const sourceId = cleanIptvSourceId(s.id);
  const key = epgSourceKey(s);
  const hit = epgSourceCaches.get(sourceId);
  if (hit && hit.key === key && Date.now() - hit.at < EPG_CACHE_TTL_MS) return hit;
  if (hit && hit.key === key && hit.byChannel && hit.byChannel.size) {
    refreshXmltvInBackground(s, key, sourceChannels);
    return hit;
  }
  const diskAll = store.read('epgcaches', {});
  const diskRaw = diskAll && diskAll[sourceId] ? diskAll[sourceId] : (sourceId === IPTV_LEGACY_SOURCE_ID ? store.read('epgcache', null) : null);
  const disk = hydrateXmltvCache(diskRaw, key);
  if (disk && disk.byChannel.size) {
    disk.sourceId = sourceId;
    epgSourceCaches.set(sourceId, disk);
    epgCache = disk;
    if (Date.now() - disk.at >= EPG_CACHE_TTL_MS) refreshXmltvInBackground(s, key, sourceChannels);
    return disk;
  }
  return fetchXmltv(s, key, sourceChannels);
}
let epgRefreshing = false;
let epgRefreshingSources = new Set();
async function fetchXmltv(s, key = epgSourceKey(s), sourceChannels = null) {
  if (xmltvShuttingDown) throw xmltvCancellationError('XMLTV guide cancelled during shutdown');
  const sourceId = cleanIptvSourceId(s.id);
  const inflightKey = `${sourceId}:${key}`;
  const generation = xmltvSourceGeneration(sourceId);
  const pending = epgFetchInflight.get(inflightKey);
  if (pending && pending.generation === generation) return pending.promise;
  const controller = new AbortController();
  const promise = fetchXmltvFresh(s, key, sourceChannels, { generation, signal: controller.signal });
  const record = { promise, controller, generation, sourceId };
  epgFetchInflight.set(inflightKey, record);
  try { return await promise; }
  finally {
    if (epgFetchInflight.get(inflightKey) === record) epgFetchInflight.delete(inflightKey);
    const stillInflight = [...epgFetchInflight.values()].some((entry) => entry.sourceId === sourceId);
    const stillConfigured = iptvSourcesFromSettings(settings.get()).some((src) => cleanIptvSourceId(src.id) === sourceId);
    if (!stillInflight && !stillConfigured) xmltvSourceGenerations.delete(sourceId);
  }
}
async function fetchXmltvFresh(s, key = epgSourceKey(s), sourceChannels = null, { generation = xmltvSourceGeneration(s.id), signal = null } = {}) {
  const xmltvUrl = xmltvGuideUrl(s);
  if (!xmltvUrl) return null;
  assertXmltvFetchCurrent(s, key, generation, signal);
  const r = await fetchUrlExt(xmltvUrl, iptvFetchOptions({
    personal: !!(s && s.ownerUserId),
    timeoutMs: 20000, deadlineMs: 90000, maxBytes: 128 * 1024 * 1024, signal,
  }));
  assertXmltvFetchCurrent(s, key, generation, signal);
  if (!r || r.status < 200 || r.status >= 300) {
    throw new Error(`XMLTV guide HTTP ${r && Number.isInteger(r.status) ? r.status : 'unknown'}`);
  }
  let xml = await decodeXmltvPayload(r.body);
  assertXmltvFetchCurrent(s, key, generation, signal);
  if (xml.length > 120 * 1024 * 1024) xml = xml.subarray(0, 120 * 1024 * 1024); // parse cap
  // Parsing a provider's 50-120 MB guide with global regexes can monopolize Node's only HTTP/
  // streaming event loop. Transfer the capped buffer to a bounded worker and keep serving video,
  // zaps, health checks, and API requests while the schedule is indexed.
  const carried = sourceChannels || (iptvSourceCaches.get(cleanIptvSourceId(s.id)) || {}).channels || [];
  const parsed = await parseXmltvInWorker(xml, carried, { signal });
  // Source deletion/edit and shutdown can race the network fetch, gzip decode, or worker. Only a
  // still-current generation may publish its result to memory or the persistent cache.
  assertXmltvFetchCurrent(s, key, generation, signal);
  const byChannel = new Map(Array.isArray(parsed && parsed.byChannel) ? parsed.byChannel : []);
  const byName = new Map(Array.isArray(parsed && parsed.byName) ? parsed.byName : []);
  epgCache = { key, sourceId: cleanIptvSourceId(s.id), at: Date.now(), byChannel, byName };
  epgSourceCaches.set(epgCache.sourceId, epgCache);
  persistXmltvCache(epgCache);
  return epgCache;
}
async function shutdownXmltvGuideJobs() {
  xmltvShuttingDown = true;
  const pending = [...epgFetchInflight.values()];
  for (const record of pending) {
    if (!record.controller.signal.aborted) {
      record.controller.abort(xmltvCancellationError('XMLTV guide cancelled during shutdown'));
    }
  }
  // Stop queued/active parser work before awaiting the fetch promises. Downloads are aborted by the
  // controllers above; active parses are terminated here, so no job can hold shutdown for 45-90s.
  await shutdownXmltvWorkers();
  await Promise.allSettled(pending.map((record) => record.promise));
  epgFetchInflight.clear();
}
// Programme list for one channel: tvg-id first, normalized display-name second.
function xmltvListFor(epg, ch) {
  if (!epg) return [];
  let list = ch.tvgId ? epg.byChannel.get(ch.tvgId) : null;
  if (!list) {
    const id = epg.byName.get(normalizeXmltvChannelName(ch.name));
    if (id) list = epg.byChannel.get(id);
  }
  return list || [];
}
function maybeB64(s) {
  const raw = String(s || '').trim();
  if (!raw) return '';
  const compact = raw.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compact) || compact.length % 4 === 1) return raw;
  try {
    const buf = Buffer.from(compact, 'base64');
    if (buf.toString('base64').replace(/=+$/, '') !== compact.replace(/=+$/, '')) return raw;
    const decoded = buf.toString('utf8').replace(/\0/g, '').trim();
    if (!decoded || decoded.includes('\uFFFD') || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(decoded) || !/[\p{L}\p{N}]/u.test(decoded)) return raw;
    const printable = (decoded.match(/[\p{L}\p{N}\p{M}\p{P}\p{S}\p{Z}\t\r\n]/gu) || []).length / Math.max(1, [...decoded].length);
    return printable > 0.85 ? decoded : raw;
  } catch { return raw; }
}
function parseXtreamTime(v) {
  if (v === undefined || v === null || v === '') return 0;
  if (typeof v === 'number' || /^\d+$/.test(String(v))) {
    const n = +v;
    return n > 100000000000 ? n : n * 1000;
  }
  const s = String(v).trim();
  const parsed = Date.parse(s.includes('T') ? s : s.replace(' ', 'T'));
  return Number.isFinite(parsed) ? parsed : 0;
}
function xtreamProgramme(e) {
  if (!e) return null;
  const title = maybeB64(e.title || e.name);
  const start = parseXtreamTime(e.start_timestamp ?? e.start ?? e.start_time);
  const stop = parseXtreamTime(e.stop_timestamp ?? e.end_timestamp ?? e.stop ?? e.end ?? e.end_time);
  return title && start && stop ? { title, start, stop } : null;
}
function fallbackGuideTitle(ch) {
  let title = String(ch && ch.name || '').trim();
  if (!title) return '';
  title = title
    .replace(/[✶⋆]+/g, ' ')
    .replace(/^\([^)]*\)\s*:\s*/i, '')
    .replace(/^[A-Z]{2}\s*\([^)]*\)\s*:\s*/i, '')
    .replace(/^ENDED\s*:\s*/i, 'Ended: ')
    .replace(/\s*:\s+(?:USA|UK|US|BR|TR|GLOBAL|EN)\s*:.*$/i, '')
    .replace(/\s*\[(?:\d{3,4}p|h26[45]|hevc|uhd|fhd|hd|sd|4k-q|raw|extra)\]\s*/gi, ' ')
    .replace(/\s*\(\d{4}-\d{2}-\d{2}[^)]*\)\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return /[a-z0-9]/i.test(title) ? title : '';
}
function fallbackProgramme(ch, from, to) {
  const title = fallbackGuideTitle(ch);
  return title ? { title, start: from, stop: to, synthetic: true, source: 'channel' } : null;
}
function xtreamEpgStoreKey(key) {
  return idHash(`xtreamepg:${key}`);
}
function hydrateXtreamEpgCache(key, sourceId = IPTV_LEGACY_SOURCE_ID) {
  const sid = cleanIptvSourceId(sourceId);
  const all = store.read('xtreamepgcaches', {});
  const raw = all && all[sid] ? all[sid] : (sid === IPTV_LEGACY_SOURCE_ID ? store.read('xtreamepgcache', null) : null);
  if (!raw || raw.key !== xtreamEpgStoreKey(key) || !Array.isArray(raw.streams)) {
    const empty = { key, sourceId: sid, byStream: new Map() };
    xtreamEpgSourceCaches.set(sid, empty);
    xtreamEpgCache = empty;
    return empty;
  }
  const byStream = new Map();
  for (const [id, entry] of raw.streams) {
    if (!entry || !Array.isArray(entry.list)) continue;
    const at = Number(entry.at) || 0;
    if (at && Date.now() - at <= EPG_CACHE_STALE_MS) byStream.set(String(id), { at, list: entry.list });
  }
  // Expire a stale provider-protection block on load: a source re-added (or the server
  // restarted) after the block window should start fresh, not inherit a dead pause.
  const rawBlocked = Number(raw.guideBlockedUntil) || 0;
  const guideBlockedUntil = rawBlocked > Date.now() ? rawBlocked : 0;
  xtreamEpgCache = { key, sourceId: sid, byStream, guideBlockedUntil };
  xtreamEpgSourceCaches.set(sid, xtreamEpgCache);
  return xtreamEpgCache;
}
const xtreamEpgPersistTimers = new Map();
function schedulePersistXtreamEpgCache(cache = xtreamEpgCache) {
  if (!cache || cache._deleted) return;
  const sourceId = cleanIptvSourceId(cache.sourceId);
  if (xtreamEpgPersistTimers.has(sourceId)) return;
  const timer = setTimeout(() => {
    xtreamEpgPersistTimers.delete(sourceId);
    persistXtreamEpgCache(cache);
  }, 4000);
  if (timer && typeof timer.unref === 'function') timer.unref();
  xtreamEpgPersistTimers.set(sourceId, { timer, cache });
}
function flushPendingXtreamEpgPersists() {
  for (const [sid, entry] of [...xtreamEpgPersistTimers]) {
    clearTimeout(entry.timer);
    xtreamEpgPersistTimers.delete(sid);
    persistXtreamEpgCache(entry.cache);
  }
}
function warmXmltvFromRam(src) {
  if (!src || !xmltvGuideUrl(src)) return null;
  const sourceId = cleanIptvSourceId(src.id);
  const cached = epgSourceCaches.get(sourceId);
  if (cached && cached.key === epgSourceKey(src) && cached.byChannel && cached.byChannel.size) return cached;
  return null;
}
function persistXtreamEpgCache(cache = xtreamEpgCache) {
  // A guide fetch started before the source was deleted can resolve afterward and try to
  // re-write the disk entry we just purged — which would resurrect stale channels and, worse,
  // a stale provider-protection block. Skip persisting a cache that was marked deleted.
  if (cache && cache._deleted) return;
  try {
    const sourceId = cleanIptvSourceId(cache.sourceId);
    const streams = [...cache.byStream.entries()]
      .filter(([, e]) => e && Array.isArray(e.list) && e.list.length)
      .slice(-5000)
      .map(([id, e]) => [id, { at: Number(e.at) || 0, list: e.list }]);
    const guideBlockedUntil = Number(cache.guideBlockedUntil) || 0;
    const body = { key: xtreamEpgStoreKey(cache.key), at: Date.now(), streams };
    if (guideBlockedUntil > Date.now()) body.guideBlockedUntil = guideBlockedUntil;
    store.update('xtreamepgcaches', {}, (all) => { all[sourceId] = body; return all; });
    if (sourceId === IPTV_LEGACY_SOURCE_ID) store.write('xtreamepgcache', body);
  } catch {}
}
async function fetchXtreamEpgAction(s, ch, limit, action, timeouts = {}) {
  const base = String(s.xtHost).replace(/\/+$/, '');
  const u = `${base}/player_api.php?username=${encodeURIComponent(s.xtUser || '')}&password=${encodeURIComponent(s.xtPass || '')}&action=${action}&stream_id=${ch.xtreamId}&limit=${Math.max(2, Math.min(48, limit))}`;
  let r;
  try {
    r = await fetchUrlExt(u, iptvFetchOptions({ personal: !!(s && s.ownerUserId), timeoutMs: timeouts.timeoutMs || 8000, deadlineMs: timeouts.deadlineMs || 15000, maxBytes: 2 * 1024 * 1024 }));
  } catch (e) {
    throw new Error(`action=${action} host=${iptvSafeHost(s.xtHost)} failed: ${sanitizeIptvLogError(e)}`);
  }
  if ((r.status || 0) >= 400) {
    const body = r.body.toString('utf8', 0, 2048);
    throw new Error(`action=${action} host=${iptvSafeHost(s.xtHost)} HTTP ${r.status} (${iptvNativeFailureReason(r.status || 502, body)})`);
  }
  let json, raw;
  try {
    json = JSON.parse(r.body.toString('utf8') || '{}');
    raw = Array.isArray(json) ? json : (json.epg_listings || json.epg || json.listings || json.programmes || json.programs || []);
    if (raw && !Array.isArray(raw) && typeof raw === 'object') raw = Object.values(raw);
  } catch { raw = []; }
  return raw.map(xtreamProgramme).filter(Boolean).sort((a, b) => a.start - b.start);
}
async function fetchXtreamEpgList(s, ch, limit) {
  const short = await fetchXtreamEpgAction(s, ch, limit, 'get_short_epg');
  if (short.length) return short;
  try {
    return await fetchXtreamEpgAction(s, ch, limit, 'get_simple_data_table', { timeoutMs: 5000, deadlineMs: 9000 });
  } catch (e) {
    console.error(`[iptv xtream guide] ${iptvChannelLogLabel(ch)} simple-table fallback failed; using empty guide: ${sanitizeIptvLogError(e)}`);
    return short;
  }
}
function xtreamGuideFailureTtlMs(err) {
  const text = String(err && err.message ? err.message : err || '').toLowerCase();
  if (text.includes('bot-protection') || text.includes('rate limit') || /\b(401|403|429|503)\b/.test(text)) {
    return iptvProviderProtectionTtlMs();
  }
  return EPG_EMPTY_TTL_MS;
}
function isXtreamGuideProviderProtection(err) {
  const text = String(err && err.message ? err.message : err || '').toLowerCase();
  // 503 on get_short_epg is the whole Xtream panel failing, not one channel. Treat it
  // like 429 so we pause the source instead of logging thousands of refresh failures.
  return text.includes('bot-protection') || text.includes('rate limit')
    || /\b(401|403|429|503)\b/.test(text);
}
function xtreamGuideSourceBlocked(cache) {
  return !!(cache && Number(cache.guideBlockedUntil || 0) > Date.now());
}
function markXtreamGuideSourceBlocked(cache, err, src = {}) {
  if (!cache || !isXtreamGuideProviderProtection(err)) return false;
  const until = Date.now() + xtreamGuideFailureTtlMs(err);
  if (Number(cache.guideBlockedUntil || 0) >= until - 1000) return true;
  cache.guideBlockedUntil = until;
  cache.guideBlockedReason = sanitizeIptvLogError(err);
  persistXtreamEpgCache(cache);
  const ttlSec = Math.max(1, Math.round((until - Date.now()) / 1000));
  console.warn(`[iptv xtream guide] source "${src.name || cache.sourceId || 'Xtream'}" paused for ${ttlSec}s after provider rejection: ${cache.guideBlockedReason}`);
  return true;
}
function pruneXtreamEpgStreamCache(cache) {
  if (!cache || !cache.byStream || cache.byStream.size <= 5000) return;
  const entries = [...cache.byStream.entries()]
    .sort((a, b) => ((a[1] && (a[1].at || a[1].until)) || 0) - ((b[1] && (b[1].at || b[1].until)) || 0));
  for (const [id] of entries.slice(0, Math.max(1, entries.length - 4500))) cache.byStream.delete(id);
}
async function xtreamEpgList(ch, { limit = 24, allowBusy = false } = {}) {
  const s = sourceForIptvChannel(ch);
  if (!s || s.iptvMode !== 'xtream' || !ch.xtreamId) return [];
  const sourceId = cleanIptvSourceId(s.id);
  const key = iptvSourceKey(s);
  let cache = xtreamEpgSourceCaches.get(sourceId);
  if (!cache || cache.key !== key) cache = hydrateXtreamEpgCache(key, sourceId);
  const id = String(ch.xtreamId);
  const hit = cache.byStream.get(id);
  if (hit && hit.until && Date.now() < hit.until) return hit.list || [];
  if (hit && Date.now() - hit.at < (hit.list && hit.list.length ? EPG_CACHE_TTL_MS : EPG_EMPTY_TTL_MS)) return hit.list;
  if (iptvPlaybackBusy() && !allowBusy) return hit && hit.list ? hit.list : [];
  if (xtreamGuideSourceBlocked(cache)) return hit && hit.list ? hit.list : [];
  if (hit && hit.list && hit.list.length && Date.now() - hit.at <= EPG_CACHE_STALE_MS) {
    if (!hit.promise) {
      const p = fetchXtreamEpgList(s, ch, limit).then((list) => {
        cache.guideBlockedUntil = 0;
        cache.guideBlockedReason = '';
        cache.byStream.set(id, { at: Date.now(), list });
        pruneXtreamEpgStreamCache(cache);
        if (list.length) schedulePersistXtreamEpgCache(cache);
        return list;
      }).catch((e) => {
        // Stale-cache refresh is fire-and-forget; provider timeouts must not surface as
        // unhandled rejections that can kill the container.
        markXtreamGuideSourceBlocked(cache, e, s);
        const ageMin = Math.max(0, Math.round((Date.now() - hit.at) / 60000));
        if (!xtreamGuideSourceBlocked(cache)) console.error(`[iptv xtream guide] ${iptvChannelLogLabel(ch)} refresh failed; serving stale cache age=${ageMin}m: ${sanitizeIptvLogError(e)}`);
        cache.byStream.set(id, { at: hit.at, list: hit.list });
        return hit.list;
      });
      cache.byStream.set(id, { ...hit, promise: p });
    }
    return hit.list;
  }
  if (hit && hit.promise) return hit.promise;
  const p = fetchXtreamEpgList(s, ch, limit).then((list) => {
    cache.guideBlockedUntil = 0;
    cache.guideBlockedReason = '';
    cache.byStream.set(id, { at: Date.now(), list });
    pruneXtreamEpgStreamCache(cache);
    if (list.length) schedulePersistXtreamEpgCache(cache);
    return list;
  });
  cache.byStream.set(id, { at: 0, list: hit ? hit.list : [], promise: p });
  try {
    return await p;
  } catch (e) {
    const sourceBlocked = markXtreamGuideSourceBlocked(cache, e, s);
    if (!sourceBlocked) console.error(`[iptv xtream guide] ${iptvChannelLogLabel(ch)} fetch failed; using ${hit && hit.list ? 'previous cache' : 'channel-title fallback'}: ${sanitizeIptvLogError(e)}`);
    cache.byStream.set(id, { at: hit && hit.at ? hit.at : Date.now(), list: hit && hit.list ? hit.list : [], until: Date.now() + xtreamGuideFailureTtlMs(e) });
    pruneXtreamEpgStreamCache(cache);
    if (hit) return hit.list;
    return [];
  }
}
async function epgNowNext(ch) {
  const s = sourceForIptvChannel(ch);
  if (!s) return {};
  const now = Date.now();
  // Check already-warm RAM XMLTV first (instant, zero upstream panel load).
  const ramEpg = warmXmltvFromRam(s);
  if (ramEpg) {
    const list = xmltvListFor(ramEpg, ch);
    const i = list.findIndex((p) => p.start <= now && p.stop > now);
    if (i !== -1) return { now: list[i], next: list[i + 1] || null };
  }
  if (s.iptvMode === 'xtream' && ch.xtreamId) {
    const list = await xtreamEpgList(ch, { limit: 24, allowBusy: true });
    const i = list.findIndex((p) => p.start <= now && p.stop > now);
    if (i !== -1) return { now: list[i], next: list[i + 1] || null };
    const next = list.find((p) => p.start > now);
    if (next) return { now: null, next };
  }
  if (xmltvGuideUrl(s)) {
    const epg = await ensureXmltv(s, (iptvSourceCaches.get(cleanIptvSourceId(s.id)) || {}).channels || []);
    const list = xmltvListFor(epg, ch);
    const i = list.findIndex((p) => p.start <= now && p.stop > now);
    if (i === -1) return {};
    return { now: list[i], next: list[i + 1] || null };
  }
  return {};
}
function xtreamGuideWarmTargets(channels, cache = xtreamEpgCache) {
  const out = [];
  const seen = new Set();
  const add = (ch) => {
    if (!ch || !ch.xtreamId || seen.has(ch.id)) return;
    seen.add(ch.id);
    out.push(ch);
  };
  const favIds = new Set();
  const favs = store.read('iptvfavs', {});
  for (const list of Object.values(favs || {})) {
      if (Array.isArray(list)) for (const id of list) favIds.add(String(id));
  }
  for (const ch of channels) if (favIds.has(String(ch.id))) add(ch);
  const cachedStreams = cache.byStream && cache.byStream.size
    ? new Set([...cache.byStream.keys()].map(String)) : new Set();
  for (const ch of channels) if (cachedStreams.has(String(ch.xtreamId))) add(ch);
  channels.slice(0, 48).forEach(add);
  return out.slice(0, IPTV_WARM_XTREAM_GUIDE_MAX);
}
function readIptvSyncState() {
  const raw = store.read('iptvsync', {});
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
}
function writeIptvSyncState(patch = {}) {
  const next = { ...readIptvSyncState(), ...patch };
  store.write('iptvsync', next);
  return next;
}
function iptvGuideStatusForSource(src, channels = []) {
  const sourceId = cleanIptvSourceId(src.id);
  const out = { kind: 'none', cachedAt: 0, guideChannels: 0, xtreamGuideChannels: 0 };
  if (xmltvGuideUrl(src)) {
    const cache = epgSourceCaches.get(sourceId)
      || hydrateXmltvCache((store.read('epgcaches', {}) || {})[sourceId]
        || (sourceId === IPTV_LEGACY_SOURCE_ID ? store.read('epgcache', null) : null), epgSourceKey(src));
    out.kind = 'xmltv';
    out.cachedAt = cache && Number(cache.at) || 0;
    out.guideChannels = cache && cache.byChannel ? cache.byChannel.size : 0;
  }
  if (src.iptvMode === 'xtream') {
    const key = iptvSourceKey(src);
    const cache = xtreamEpgSourceCaches.get(sourceId) || hydrateXtreamEpgCache(key, sourceId);
    out.kind = out.kind === 'xmltv' ? 'xtream+xmltv' : 'xtream';
    out.xtreamGuideChannels = cache && cache.byStream ? cache.byStream.size : 0;
    let newest = out.cachedAt;
    if (cache && cache.byStream) {
      for (const e of cache.byStream.values()) newest = Math.max(newest, Number(e && e.at) || 0);
    }
    out.cachedAt = newest;
    out.guideChannels = Math.max(out.guideChannels, out.xtreamGuideChannels);
  }
  if (channels.length && out.kind === 'none') out.guideChannels = 0;
  return out;
}
function iptvSyncSnapshot() {
  const sources = iptvSourcesFromSettings(settings.get());
  const activeSourceIds = new Set(sources.map((src) => cleanIptvSourceId(src.id)));
  const state = readIptvSyncState();
  const savedSourceErrors = (iptvCache.sourceErrors && iptvCache.sourceErrors.length ? iptvCache.sourceErrors : (state.sourceErrors || []))
    .map(publicIptvError)
    .filter((e) => activeSourceIds.has(e.sourceId));
  const nextScheduledAt = [iptvWarmSoonNextAt, iptvWarmNextAt].filter((n) => n && n > Date.now()).sort((a, b) => a - b)[0] || 0;
  const sourceStatusBase = sources.map((src) => {
    const sourceId = cleanIptvSourceId(src.id);
    const runtime = iptvSourceCaches.get(sourceId);
    const channels = runtime && Array.isArray(runtime.channels) ? runtime.channels : [];
    const guide = iptvGuideStatusForSource(src, channels);
    return {
      sourceId,
      sourceName: src.name,
      mode: src.iptvMode,
      channelCount: channels.length,
      channelCachedAt: runtime && Number(runtime.at) || 0,
      guideKind: guide.kind,
      guideChannels: guide.guideChannels,
      guideCachedAt: guide.cachedAt,
      refreshing: iptvRefreshingSources.has(sourceId) || epgRefreshingSources.has(sourceId),
    };
  });
  const loadedSourceIds = new Set(sourceStatusBase.filter((s) => s.channelCount > 0).map((s) => s.sourceId));
  const sourceErrors = savedSourceErrors.filter((e) => !(loadedSourceIds.has(e.sourceId) && isIptvChannelLoadError(e.error)));
  const sourceStatus = sourceStatusBase.map((row) => {
    const err = sourceErrors.find((e) => e.sourceId === row.sourceId) || null;
    return { ...row, error: err ? err.error : null };
  });
  const channelCount = (iptvCache.channels || []).length
    || sourceStatus.reduce((sum, s) => sum + (Number(s.channelCount) || 0), 0);
  return {
    configured: sources.length > 0,
    running: iptvWarmRunning,
    reason: iptvWarmReason || state.reason || null,
    startedAt: state.startedAt || 0,
    finishedAt: state.finishedAt || 0,
    nextScheduledAt,
    nextReason: nextScheduledAt ? (iptvWarmSoonNextAt && (!iptvWarmNextAt || iptvWarmSoonNextAt < iptvWarmNextAt) ? 'pending change' : 'scheduled') : null,
    channelCount,
    sourceCount: sources.length,
    loadedSourceCount: sourceStatus.filter((s) => s.channelCount > 0).length,
    guideSourceCount: sourceStatus.filter((s) => s.guideChannels > 0).length,
    xtreamGuideChannels: sourceStatus.reduce((sum, s) => sum + (s.guideKind.includes('xtream') ? s.guideChannels : 0), 0),
    sourceErrors,
    sources: sourceStatus,
    lastResult: state.lastResult || null,
  };
}
async function warmIptvCaches(reason = 'scheduled', opts = {}) {
  if (iptvWarmRunning) return { ...iptvSyncSnapshot(), skipped: 'running' };
  const sources = iptvSourcesFromSettings(settings.get());
  if (!sources.length) {
    const empty = { configured: false, reason, startedAt: Date.now(), finishedAt: Date.now(), channelCount: 0, sourceErrors: [] };
    writeIptvSyncState({ ...empty, lastResult: empty });
    return empty;
  }
  const force = !!opts.force;
  const skipGuide = !!opts.skipGuide;
  const startedAt = Date.now();
  iptvWarmReason = reason;
  iptvWarmRunning = true;
  writeIptvSyncState({ running: true, reason, startedAt, sourceErrors: [] });
  try {
    const result = {
      configured: true, reason, startedAt, finishedAt: 0,
      channels: 0, channelCount: 0, sources: sources.length, loadedSources: 0,
      xmltv: false, xtreamGuide: 0, sourceErrors: [], sourceStatuses: [],
    };
    await mapLimit(sources, Math.min(3, sources.length), async (src) => {
      const sourceId = cleanIptvSourceId(src.id);
      let channels = [];
      const sourceStatus = {
        sourceId, sourceName: src.name, mode: src.iptvMode,
        channelCount: 0, guideKind: xmltvGuideUrl(src) ? 'xmltv' : (src.iptvMode === 'xtream' ? 'xtream' : 'none'),
        guideChannels: 0, xtreamGuideChannels: 0,
      };
      try {
        const key = iptvSourceKey(src);
        channels = force ? await fetchIptvChannels(src, key) : await loadIptvChannelsForSource(src);
        sourceStatus.channelCount = channels.length;
        result.channels += channels.length;
        result.channelCount += channels.length;
        if (channels.length) result.loadedSources++;
        else {
          const err = iptvSourceErrorPayload(src, new Error('no live channels found in this source'));
          result.sourceErrors.push(err);
          sourceStatus.error = err.error;
          console.error(`[iptv] source "${src.name}" loaded no live channels`);
        }
      } catch (e) {
        const err = iptvSourceErrorPayload(src, e);
        result.sourceErrors.push(err);
        sourceStatus.error = err.error;
        console.error(`[iptv warm] source "${src.name}" failed: ${err.error}`);
      }
      if (!skipGuide && channels.length && xmltvGuideUrl(src)) {
        try {
          const epg = force ? await fetchXmltv(src, epgSourceKey(src), channels) : await ensureXmltv(src, channels);
          sourceStatus.guideChannels = epg && epg.byChannel ? epg.byChannel.size : 0;
          result.xmltv = true;
        } catch (e) {
          const err = iptvSourceErrorPayload(src, new Error(`XMLTV guide failed: ${sanitizeIptvLogError(e)}`));
          result.sourceErrors.push(err);
          sourceStatus.error = sourceStatus.error || err.error;
        }
      }
      if (!skipGuide && channels.length && src.iptvMode === 'xtream') {
        try {
          const key = iptvSourceKey(src);
          let cache = xtreamEpgSourceCaches.get(sourceId);
          if (!cache || cache.key !== key) cache = hydrateXtreamEpgCache(key, sourceId);
          const guideBlocked = xtreamGuideSourceBlocked(cache);
          const targets = (iptvPlaybackBusy() || guideBlocked) ? [] : xtreamGuideWarmTargets(channels, cache);
          await mapLimit(targets, 1, async (ch) => {
            if (iptvPlaybackBusy()) return;
            if (xtreamGuideSourceBlocked(cache)) return;
            if (force && cache && cache.byStream) cache.byStream.delete(String(ch.xtreamId));
            await xtreamEpgList(ch, { limit: 24 });
          });
          const nextCache = xtreamEpgSourceCaches.get(sourceId) || cache;
          const cachedGuideCount = nextCache && nextCache.byStream ? nextCache.byStream.size : targets.length;
          sourceStatus.xtreamGuideChannels = cachedGuideCount;
          sourceStatus.guideChannels = Math.max(sourceStatus.guideChannels, cachedGuideCount);
          result.xtreamGuide += targets.length;
          result.xtreamGuidePaused = result.xtreamGuidePaused || (targets.length === 0 && iptvPlaybackBusy());
          result.xtreamGuideBackoff = result.xtreamGuideBackoff || (targets.length === 0 && guideBlocked);
          if (guideBlocked) sourceStatus.guidePaused = 'provider backoff';
        } catch (e) {
          const err = iptvSourceErrorPayload(src, new Error(`Xtream guide failed: ${sanitizeIptvLogError(e)}`));
          result.sourceErrors.push(err);
          sourceStatus.error = sourceStatus.error || err.error;
        }
      }
      result.sourceStatuses.push(sourceStatus);
    });
    if (sources.length) {
      const cachedRows = sources.map((src) => ({ src, channels: (iptvSourceCaches.get(cleanIptvSourceId(src.id)) || {}).channels || [] }));
      iptvCache = {
        key: sources.map((src) => `${src.id}:${iptvSourceKey(src)}`).join('|'),
        at: Date.now(),
        channels: aggregateIptvChannels(cachedRows),
        sourceErrors: result.sourceErrors.map(publicIptvError),
      };
    }
    result.finishedAt = Date.now();
    writeIptvSyncState({ running: false, reason, startedAt, finishedAt: result.finishedAt, sourceErrors: result.sourceErrors, lastResult: result });
    return result;
  } finally {
    iptvWarmRunning = false;
    iptvWarmReason = '';
  }
}
function scheduleIptvWarmSoon(reason = 'changed', delayMs = IPTV_WARM_DELAY_MS, opts = {}) {
  if (iptvWarmSoonTimer) clearTimeout(iptvWarmSoonTimer);
  iptvWarmSoonNextAt = Date.now() + delayMs;
  iptvWarmReason = reason;
  iptvWarmSoonTimer = setTimeout(() => {
    iptvWarmSoonTimer = null;
    iptvWarmSoonNextAt = 0;
    warmIptvCaches(reason, opts)
      .then((r) => {
        if (r && r.configured) console.log(`[iptv] warmed ${r.channels || 0} channels${r.xmltv ? ' + XMLTV' : ''}${r.xtreamGuide ? ` + ${r.xtreamGuide} Xtream guide channel(s)` : ''}${r.xtreamGuidePaused ? ' + Xtream guide paused during playback' : ''}${r.xtreamGuideBackoff ? ' + Xtream guide paused by provider backoff' : ''}`);
      })
      .catch((e) => console.error('[iptv warm]', e.message));
  }, delayMs);
  iptvWarmSoonTimer.unref();
}
function clearPendingIptvWarmSoon() {
  if (iptvWarmSoonTimer) clearTimeout(iptvWarmSoonTimer);
  iptvWarmSoonTimer = null;
  iptvWarmSoonNextAt = 0;
}
function msUntilNextIptvWarm(nowMs = Date.now()) {
  const d = new Date(nowMs);
  const anchor = new Date(d);
  anchor.setHours(0, 0, 0, 0);
  const elapsed = Math.max(0, nowMs - anchor.getTime());
  const nextAt = anchor.getTime() + (Math.floor(elapsed / IPTV_WARM_INTERVAL_MS) + 1) * IPTV_WARM_INTERVAL_MS;
  return Math.max(1, nextAt - nowMs);
}
function scheduleNextIptvWarm() {
  if (iptvWarmTimer) clearTimeout(iptvWarmTimer);
  iptvWarmNextAt = Date.now() + msUntilNextIptvWarm();
  iptvWarmTimer = setTimeout(() => {
    iptvWarmTimer = null;
    iptvWarmNextAt = 0;
    scheduleIptvWarmSoon('scheduled-guide-sync', 1);
    scheduleNextIptvWarm();
  }, Math.max(1, iptvWarmNextAt - Date.now()));
  iptvWarmTimer.unref();
}
const tmdb = new TmdbProxy(store, () => settings.peek().tmdbKey, process.env.TMDB_BASE || undefined);
const audible = new AudibleProxy(store, {
  audibleBase: process.env.AUDIBLE_BASE || undefined,
  audnexBase: process.env.AUDNEX_BASE || undefined,
});
const trakt = new Trakt(store, () => settings.get(), (mutator) => settings.update(mutator));

// ---- Maturity gate: server-authoritative age restriction enforced across catalog + PLAY ----
// The client filters the catalog and blocks play by cert, but that is bypassable (missing-cert
// items, crafted requests, tampered clients). This enforces it on the server too. Mirrors the
// client's CERT_RANK/levelAllows so the play bar matches the catalog bar exactly.
const MATURITY_CERT_RANK = {
  G: 0, 'TV-Y': 0, 'TV-G': 0, U: 0, AL: 0, ALL: 0, L: 0, '0': 0, C: 0, TP: 0,
  'TV-Y7': 1, 'TV-Y7-FV': 1, PG: 1, 'TV-PG': 1, '6': 1, '7': 1, '8': 1, '9': 1, '10': 1, 'PG-8': 1, 'FSK 6': 1,
  'PG-13': 2, 'TV-14': 2, '12': 2, '12A': 2, '12+': 2, '13': 2, '13+': 2, '14': 2, '14A': 2, '14+': 2, M: 2, 'FSK 12': 2, 'PG13': 2, 'G12': 2, APPROVED: 2, PASSED: 2,
  R: 3, 'TV-MA': 3, '15': 3, '15+': 3, '16': 3, '16+': 3, 'MA15+': 3, 'MA 15+': 3, 'R-15': 3, 'R15+': 3, '18A': 3, 'FSK 16': 3, 'M/16': 3, NC16: 3, VM14: 3,
  'NC-17': 4, NR: 4, UNRATED: 4, X: 4, XXX: 4, '18': 4, '18+': 4, '19': 4, '19+': 4, R18: 4, 'R-18': 4, 'R18+': 4, 'X18+': 4, 'FSK 18': 4, M18: 4, R21: 4, VM18: 4, AO: 4, A: 4, 'NC17': 4,
};
// Softcore / erotica / nudity keyword IDs & name patterns blocked for G, PG, and PG-13 profiles
// even when TMDB leaves `adult: false` (TMDB reserves `adult: true` for explicit pornography only).
const MATURITY_EXPLICIT_KW_IDS = new Set([155477, 190370, 365656, 159551, 10053, 325693]);
const MATURITY_EXPLICIT_KW_RE = /\b(nudity|nude|softcore|erotic|erotica|sexploitation|pink film|pornograph\w*|hentai|ecchi|stripper|striptease|bdsm|fetish|sex scene|explicit sex|prostitut\w*|brothel|adult animation|nsfw)\b/i;
// Explicit terms blocked in search queries AND title/overview metadata on G/PG profiles (level <= 1),
// plus hard-explicit terms blocked on PG-13 profiles (level === 2). Word boundaries avoid false
// positives like "Essex", "Sussex", or "Unisex".
const MATURITY_KID_EXPLICIT_TEXT_RE = /\b(sex|sexual|sexy|porn|porno|pornograph\w*|nude|nudity|naked|erotic|erotica|softcore|sexploitation|xxx|hentai|ecchi|stripper|striptease|prostitut\w*|escort|brothel|bdsm|fetish|orgy|orgasm|boobs?|milf|playboy|penthouse|hustler|camgirl|onlyfans|swingers?|kamasutra|kama\s+sutra)\b|섹스/i;
const MATURITY_TEEN_EXPLICIT_TEXT_RE = /\b(porn|porno|pornograph\w*|softcore|erotic|erotica|sexploitation|xxx|hentai|ecchi|striptease|bdsm|fetish|orgy|milf|playboy|penthouse|hustler|camgirl|onlyfans|best\s+sex|indie\s+sex|sex\s+(games|trip|weather|model|tape|appeal|drive|traffic|scandal))\b|섹스/i;

function isExplicitTextForLevel(level, text) {
  const s = String(text || '');
  if (!s || level >= 3) return false;
  if (level <= 1) return MATURITY_KID_EXPLICIT_TEXT_RE.test(s);
  return MATURITY_TEEN_EXPLICIT_TEXT_RE.test(s);
}

// Adult / XXX / 18+ / Sex Live TV channels & categories stripped automatically for all restricted
// profiles (G, PG, PG-13, R — only No limit sees explicit adult IPTV). Single compiled regex pass
// (<2ms for 20k channels, zero extra memory). Preserves "Adult Swim" and place names like "Essex".
const MATURITY_ADULT_SWIM_RE = /\badult\s+swim\b/ig;
const MATURITY_ADULT_IPTV_RE = /(?:^|[\s|:\-_\/\[\](·])(?:xxx|18\+|\+18|21\+|\+21|nsfw|sex|sexy|porn\w*|erotic\w*|erotik\w*|playboy|hustler|blue\s*hustler|brazzers|penthouse|dorcel|babestation|vivid\s*tv|redlight|private\s*(?:spice|tv)|venus\s*tv|pinko|extasy|passion\s*xxx|xxl\s*tv|x-?rated|for\s*adults?|adults?\s*only|adults?\s*(?:18\+?|xxx|channels?|movies?|vod|tv)|adultos?|adultes?|onlyfans|camgirls?)(?:$|[\s|:\-_\/\[\])·])/i;
const MATURITY_ADULT_GROUP_RE = /(?:^|[\s|:\-_\/\[\](·])(?:adults?|adultos?|adultes?|for\s+adults?|18\+|\+18|xxx|sex|erotic\w*|erotik\w*|porn\w*)(?:$|[\s|:\-_\/\[\])·])/i;
const MATURITY_ADULT_AUDIOBOOK_RE = /\b(erotica|erotic\s+romance|steamy\s+romance|adult\s+romance|explicit\s+sex|bdsm|pornograph\w*|softcore|hentai|xxx)\b/i;

function computeAdultIptvChannel(ch, preGroup) {
  if (!ch) return false;
  const rawGrp = preGroup !== undefined ? String(preGroup || '') : String(ch.sourceGroup || ch.group || '');
  const grp = rawGrp.includes('dult') || rawGrp.includes('DULT') ? rawGrp.replace(MATURITY_ADULT_SWIM_RE, '') : rawGrp;
  if (grp && (MATURITY_ADULT_GROUP_RE.test(grp) || MATURITY_ADULT_IPTV_RE.test(grp))) return true;
  const rawName = String(ch.name || '');
  const name = rawName.includes('dult') || rawName.includes('DULT') ? rawName.replace(MATURITY_ADULT_SWIM_RE, '') : rawName;
  return !!name && MATURITY_ADULT_IPTV_RE.test(name);
}

function isAdultIptvChannel(ch) {
  if (!ch) return false;
  if (typeof ch._adult === 'boolean') return ch._adult;
  return computeAdultIptvChannel(ch);
}

function isExplicitAudiobookForLevel(level, book) {
  if (level >= 3 || !book) return false;
  if (book.isAdultProduct === true || book.adult === true) return true;
  const genres = Array.isArray(book.genres)
    ? book.genres.map((g) => (typeof g === 'string' ? g : (g && g.name) || '')).join(' ')
    : String(book.genre || '');
  const text = `${book.title || ''} ${book.subtitle || ''} ${book.summary || book.description || ''} ${genres}`;
  if (MATURITY_ADULT_AUDIOBOOK_RE.test(text)) return true;
  return isExplicitTextForLevel(level, text);
}

function normCertRank(raw) {
  const k = String(raw || '').trim().toUpperCase().replace(/\s+/g, ' ');
  if (!k) return null;
  if (Object.prototype.hasOwnProperty.call(MATURITY_CERT_RANK, k)) return MATURITY_CERT_RANK[k];
  if (/청소년\s*관람불가|청불/.test(k)) return 4;
  const m = /(?:^|[^0-9])(1[0-9]|2[01]|[0-9])(?:세|\+|A)?$/.exec(k);
  if (m) {
    const age = parseInt(m[1], 10);
    if (age <= 6) return 0;
    if (age <= 10) return 1;
    if (age <= 14) return 2;
    if (age <= 16) return 3;
    return 4;
  }
  return null;
}

function usCertFromTmdb(d, type) {
  try {
    if (type === 'tv') {
      const us = (d.content_ratings.results || []).find((r) => r.iso_3166_1 === 'US');
      return us && us.rating ? us.rating : '';
    }
    const us = (d.release_dates.results || []).find((r) => r.iso_3166_1 === 'US');
    return (us && (us.release_dates || []).map((x) => x.certification).find(Boolean)) || '';
  } catch { return ''; }
}

function certRankFromTmdb(d, type) {
  const us = usCertFromTmdb(d, type);
  if (us) {
    const usRank = normCertRank(us);
    return usRank !== null ? usRank : 4;
  }
  // No US certification: check international certifications and take the strictest recognized rank
  // so legitimate international kids titles (e.g., GB "U", DE "FSK 6") still show, while foreign
  // 18+/softcore titles are blocked cleanly.
  let maxRank = null;
  try {
    const rows = type === 'tv'
      ? (d && d.content_ratings && d.content_ratings.results) || []
      : (d && d.release_dates && d.release_dates.results) || [];
    for (const row of rows) {
      const certs = type === 'tv'
        ? [row && row.rating]
        : ((row && row.release_dates) || []).map((x) => x && x.certification);
      for (const c of certs) {
        const r = normCertRank(c);
        if (r !== null && (maxRank === null || r > maxRank)) maxRank = r;
      }
    }
  } catch {}
  return maxRank;
}

function hasExplicitTmdbKeywords(d) {
  try {
    const kws = (d && d.keywords && (d.keywords.keywords || d.keywords.results)) || [];
    for (const kw of kws) {
      if (!kw) continue;
      if (MATURITY_EXPLICIT_KW_IDS.has(Number(kw.id))) return true;
      if (kw.name && MATURITY_EXPLICIT_KW_RE.test(String(kw.name))) return true;
    }
  } catch {}
  return false;
}
// The active profile's maturity tier (0 G · 1 PG · 2 PG-13 · 3 R · 4 No limit), read from the STORED
// profile (server-authoritative) by the id the client sends. The id is only a claim, so it never
// reaches past what this session has shown it may use: a profile with no PIN, which anyone on the
// session can pick, or a PIN profile with its signed proof. No id means the best of those, so an
// account with no PINs behaves as before, and leaving the id out cannot beat a PIN.
function accountMaturityCapOf(user) {
  return (user && user.role !== 'admin' && user.policy && user.policy.maxMaturityLevel !== undefined && user.policy.maxMaturityLevel !== null)
    ? Math.max(0, Math.min(4, parseInt(user.policy.maxMaturityLevel, 10) || 0))
    : 4;
}
function profileCanUseAdmin(user, ctx) {
  if (!user || user.role !== 'admin') return false;
  const profiles = user.profiles || [];
  if (!profiles.length) return true;
  const isAdminProfile = (p, idx) => !!p && (idx === 0 || ((p.level ?? (p.kid ? 0 : 4)) >= 4 && p.adminAccess === true));
  const rawProof = ctx && ctx.req && ctx.req.headers['x-triboon-profile'];
  const pf = ctx && ctx.url && (ctx.url.searchParams.get('_pf') ?? ctx.url.searchParams.get('profileId'));
  if (pf) {
    const idx = profiles.findIndex((x) => x.id === pf);
    const p = idx >= 0 ? profiles[idx] : null;
    if (!p || !isAdminProfile(p, idx)) return false;
    if (!p.pinHash) return true;
    return auth.profileProofValid(user, p, rawProof);
  }
  if (rawProof) {
    const c = auth.verifyToken(rawProof, 'profile');
    const idx = c ? profiles.findIndex((x) => x.id === c.pid) : -1;
    if (idx >= 0 && auth.profileProofValid(user, profiles[idx], rawProof)) {
      return isAdminProfile(profiles[idx], idx);
    }
  }
  return profiles.some((p, idx) => !p.pinHash && isAdminProfile(p, idx));
}
function profileLevelFor(user, profileId, ctx) {
  const accountCap = accountMaturityCapOf(user);
  const profiles = (user && user.profiles) || [];
  const levelOf = (p) => Math.min(accountCap, p.level ?? (p.kid ? 0 : 4));
  const open = profiles.filter((p) => !p.pinHash).map(levelOf);
  const reachable = !profiles.length ? accountCap : (open.length ? Math.max(...open) : 0);
  const rawProof = ctx && ctx.req && ctx.req.headers['x-triboon-profile'];
  if (!profileId) {
    // Adult/PIN-locked profiles send their signed x-triboon-profile proof without always tagging _pf;
    // honor a valid proof for that profile while keeping omitted-proof requests capped at `reachable`.
    if (rawProof) {
      const c = auth.verifyToken(rawProof, 'profile');
      const proved = c && profiles.find((x) => x.id === c.pid);
      if (proved && auth.profileProofValid(user, proved, rawProof)) return Math.min(accountCap, Math.max(reachable, levelOf(proved)));
    }
    return Math.min(accountCap, reachable);
  }
  // A profileId that's PROVIDED yet matches none of the user's profiles is anomalous (stale client
  // state or tampering) — fail CLOSED to the strictest tier (0 = G). Legacy profiles with no stored
  // level back-fill from the old `kid` flag; the schema migration in auth.js normalizes these.
  const p = profiles.find((x) => x.id === profileId);
  if (!p) return 0;
  if (!p.pinHash) return levelOf(p);
  return auth.profileProofValid(user, p, rawProof) ? levelOf(p) : Math.min(levelOf(p), reachable);
}
// May a profile at `level` (tier index 0..4) see/play this title? No limit (4) always passes with no
// lookup (keeps the common/owner case zero-latency). Otherwise fetch the title's US/international
// certification, TMDB adult flag, and keywords (cached 7d in a tiny dedicated store table) and enforce:
//   - TMDB `adult` flag always blocks below No limit (4).
//   - Nudity/erotica/softcore keywords always block for G/PG/PG-13 (level <= 2).
//   - Unrated titles (no US or international rating at all) fail CLOSED for G/PG/PG-13 (level <= 2)
//     so unrated softcore / foreign / revealing-cover titles never appear to kids or teens.
const maturityCertCache = new Map(); // "type:id" -> { adult, explicit, kidExplicitText, teenExplicitText, rank, at }
const maturityCertInflight = new Map();
let maturityCertLoaded = false;
const MATURITY_CERT_TTL_MS = 7 * 24 * 3600 * 1000;
const MATURITY_CERT_MAX = 10000;
let maturityTmdbActive = 0;
const maturityTmdbQueue = [];
const MATURITY_TMDB_MAX_CONCURRENCY = 16;
function runWithMaturityLimit(fn) {
  if (maturityTmdbActive < MATURITY_TMDB_MAX_CONCURRENCY) {
    maturityTmdbActive++;
    return Promise.resolve().then(fn).finally(() => {
      maturityTmdbActive--;
      const next = maturityTmdbQueue.shift();
      if (next) next();
    });
  }
  return new Promise((resolve, reject) => {
    maturityTmdbQueue.push(() => {
      maturityTmdbActive++;
      Promise.resolve().then(fn).then(resolve, reject).finally(() => {
        maturityTmdbActive--;
        const next = maturityTmdbQueue.shift();
        if (next) next();
      });
    });
  });
}
function ensureMaturityCertCacheLoaded() {
  if (maturityCertLoaded) return;
  maturityCertLoaded = true;
  try {
    const saved = store.read('maturity-certs', {});
    const now = Date.now();
    for (const [k, v] of Object.entries(saved || {})) {
      if (v && typeof v === 'object' && now - (v.at || 0) < MATURITY_CERT_TTL_MS) {
        maturityCertCache.set(k, v);
      }
    }
  } catch {}
}
function recordMaturityFromTmdb(type, id, d) {
  if (!d || typeof d !== 'object') return null;
  ensureMaturityCertCacheLoaded();
  const ckey = `${type === 'tv' ? 'tv' : 'movie'}:${parseInt(id, 10)}`;
  const textBlob = `${(d.title || d.name) || ''} ${(d.original_title || d.original_name) || ''} ${d.overview || ''}`;
  const entry = {
    adult: !!d.adult,
    explicit: hasExplicitTmdbKeywords(d),
    kidExplicitText: MATURITY_KID_EXPLICIT_TEXT_RE.test(textBlob),
    teenExplicitText: MATURITY_TEEN_EXPLICIT_TEXT_RE.test(textBlob),
    rank: certRankFromTmdb(d, type === 'tv' ? 'tv' : 'movie'),
    at: Date.now(),
  };
  maturityCertCache.delete(ckey);
  maturityCertCache.set(ckey, entry);
  while (maturityCertCache.size > MATURITY_CERT_MAX) maturityCertCache.delete(maturityCertCache.keys().next().value);
  try {
    store.update('maturity-certs', {}, (c) => {
      delete c[ckey];
      c[ckey] = entry;
      const ks = Object.keys(c);
      if (ks.length > MATURITY_CERT_MAX) for (const k of ks.slice(0, ks.length - Math.floor(MATURITY_CERT_MAX * 0.85))) delete c[k];
      return c;
    });
  } catch {}
  return entry;
}
function evalMaturityEntry(level, entry) {
  if (!entry) return level > 2;
  if (entry.adult) return false;
  if (level <= 2 && entry.explicit) return false;
  if (level <= 1 && entry.kidExplicitText) return false;
  if (level === 2 && entry.teenExplicitText) return false;
  if (entry.rank === null || entry.rank === undefined) return level > 2;
  return entry.rank <= level;
}
async function maturityAllowsPlay(level, tmdbId, mediaType) {
  if (level >= 4) return true;
  const id = parseInt(tmdbId, 10);
  if (!id) return false;
  if (!settings.peek().tmdbKey) return true;
  ensureMaturityCertCacheLoaded();
  const type = mediaType === 'tv' ? 'tv' : 'movie';
  const ckey = `${type}:${id}`;
  const cached = maturityCertCache.get(ckey);
  if (cached && Date.now() - cached.at < MATURITY_CERT_TTL_MS) {
    maturityCertCache.delete(ckey);
    maturityCertCache.set(ckey, cached);
    return evalMaturityEntry(level, cached);
  }
  let job = maturityCertInflight.get(ckey);
  if (!job) {
    job = runWithMaturityLimit(async () => {
      try {
        const d = await tmdb.get(
          `/${type}/${id}?append_to_response=${type === 'tv' ? 'content_ratings,keywords' : 'release_dates,keywords'}`,
          { noCache: true, timeoutMs: 3500 }
        );
        return recordMaturityFromTmdb(type, id, d);
      } catch {
        return null;
      }
    }).finally(() => { if (maturityCertInflight.get(ckey) === job) maturityCertInflight.delete(ckey); });
    maturityCertInflight.set(ckey, job);
  }
  const entry = await job;
  return evalMaturityEntry(level, entry);
}
// Animation · Family · Kids-TV — the kid-safe genres the client's passesMaturity() requires for the
// strictest tier (0 = G). Kept in sync with the web KID_GENRES set.
const MATURITY_LIST_KID_GENRES = new Set([16, 10751, 10762]);
async function maturityFilterItems(level, items, defaultType = null, opts = {}) {
  if (level >= 4 || !Array.isArray(items) || !items.length) return items;
  const skipPosterless = !!(opts && opts.skipPosterless);
  const keep = await mapLimit(items, 8, async (x) => {
    if (!x || typeof x.id === 'undefined') return true;
    if (x.adult) return false;
    const mt = x.media_type || defaultType;
    if (mt === 'person') return !isExplicitTextForLevel(level, `${x.name || ''} ${x.original_name || ''}`);
    if (mt === 'collection') return !isExplicitTextForLevel(level, `${x.name || ''} ${x.original_name || ''} ${x.overview || ''}`);
    if (mt && mt !== 'movie' && mt !== 'tv') return true;
    if (skipPosterless && ('poster_path' in x || 'backdrop_path' in x) && !x.poster_path && !x.backdrop_path) return false;
    const rowText = `${x.title || x.name || ''} ${x.original_title || x.original_name || ''} ${x.overview || ''}`;
    if (isExplicitTextForLevel(level, rowText)) return false;
    const type = mt
      ? (mt === 'tv' ? 'tv' : 'movie')
      : (x.name && !x.title ? 'tv' : 'movie');
    if (level === 0 && Array.isArray(x.genre_ids) && !x.genre_ids.some((g) => MATURITY_LIST_KID_GENRES.has(g))) return false;
    return maturityAllowsPlay(level, x.id, type);
  });
  const prelim = [];
  for (let i = 0; i < items.length; i++) if (keep[i]) prelim.push(items[i]);
  return Promise.all(prelim.map(async (row) => {
    if (row && Array.isArray(row.known_for) && row.known_for.length) {
      const kf = await maturityFilterItems(level, row.known_for, null, opts);
      return kf.length === row.known_for.length ? row : { ...row, known_for: kf };
    }
    return row;
  }));
}
function isMediaCreditList(arr) {
  return Array.isArray(arr) && arr.length > 0 && arr.some((x) => x && (x.title || x.name) && (x.media_type === 'movie' || x.media_type === 'tv' || x.poster_path !== undefined));
}
function capFilmography(arr, max = 80) {
  if (!Array.isArray(arr) || arr.length <= max) return arr;
  return [...arr].sort((a, b) => ((Number(b && b.popularity) || 0) - (Number(a && a.popularity) || 0)) || ((Number(b && b.vote_count) || 0) - (Number(a && a.vote_count) || 0))).slice(0, max);
}
// Remove over-cap, unrated (for G/PG/PG-13), adult, and explicit-keyword titles from ALL TMDB
// list-bearing payloads so restricted profiles never even see forbidden cover art across Browse,
// Search, Recommendations, Similar, Person filmographies, or Collections.
async function maturityFilterList(level, data, opts = {}) {
  if (level >= 4 || !data || typeof data !== 'object') return data;
  let out = data;
  const setField = (k, v) => { if (out === data) out = { ...data }; out[k] = v; };
  const tasks = [];
  const defaultType = (opts && opts.defaultType) || null;
  if (Array.isArray(data.results) && data.results.length) {
    tasks.push(maturityFilterItems(level, data.results, defaultType, opts).then((kept) => {
      if (kept.length !== data.results.length || kept.some((r, i) => r !== data.results[i])) setField('results', kept);
    }));
  }
  if (isMediaCreditList(data.cast)) {
    const src = capFilmography(data.cast);
    tasks.push(maturityFilterItems(level, src, defaultType === 'movie' || defaultType === 'tv' ? defaultType : null).then((kept) => {
      if (kept.length !== data.cast.length) setField('cast', kept);
    }));
  }
  if (isMediaCreditList(data.crew)) {
    const src = capFilmography(data.crew);
    tasks.push(maturityFilterItems(level, src, defaultType === 'movie' || defaultType === 'tv' ? defaultType : null).then((kept) => {
      if (kept.length !== data.crew.length) setField('crew', kept);
    }));
  }
  if (Array.isArray(data.parts) && data.parts.length) {
    tasks.push(maturityFilterItems(level, data.parts, 'movie').then((kept) => {
      if (kept.length !== data.parts.length) setField('parts', kept);
    }));
  }
  if (data.recommendations && Array.isArray(data.recommendations.results) && data.recommendations.results.length) {
    tasks.push(maturityFilterItems(level, data.recommendations.results, defaultType === 'movie' || defaultType === 'tv' ? defaultType : null).then((kept) => {
      if (kept.length !== data.recommendations.results.length) setField('recommendations', { ...data.recommendations, results: kept });
    }));
  }
  if (data.similar && Array.isArray(data.similar.results) && data.similar.results.length) {
    tasks.push(maturityFilterItems(level, data.similar.results, defaultType === 'movie' || defaultType === 'tv' ? defaultType : null).then((kept) => {
      if (kept.length !== data.similar.results.length) setField('similar', { ...data.similar, results: kept });
    }));
  }
  for (const [ck, cType] of [['combined_credits', null], ['movie_credits', 'movie'], ['tv_credits', 'tv']]) {
    const grp = data[ck];
    if (!grp || typeof grp !== 'object') continue;
    const hasCast = isMediaCreditList(grp.cast);
    const hasCrew = isMediaCreditList(grp.crew);
    if (!hasCast && !hasCrew) continue;
    tasks.push(Promise.all([
      hasCast ? maturityFilterItems(level, capFilmography(grp.cast), cType) : null,
      hasCrew ? maturityFilterItems(level, capFilmography(grp.crew), cType) : null,
    ]).then(([keptCast, keptCrew]) => {
      const next = { ...grp };
      let changed = false;
      if (keptCast && keptCast.length !== grp.cast.length) { next.cast = keptCast; changed = true; }
      if (keptCrew && keptCrew.length !== grp.crew.length) { next.crew = keptCrew; changed = true; }
      if (changed) setField(ck, next);
    }));
  }
  if (tasks.length) await Promise.all(tasks);
  return out;
}
async function maturityFilterLocalItems(level, items, { showTmdbByIdx = null, maxKeep = 0 } = {}) {
  if (level >= 4 || !Array.isArray(items) || !items.length) return items;
  const checkOne = async (item) => {
    if (!item) return false;
    let tmdbId = parseInt(item.tmdbId, 10);
    if (!tmdbId && item.kind === 'episode' && showTmdbByIdx && item.showIdx !== undefined && item.showIdx !== null) {
      tmdbId = parseInt(showTmdbByIdx.get(item.showIdx), 10) || 0;
    }
    if (!tmdbId) return level > 2; // Hide unmatched/unrated local movies & shows for G/PG/PG-13
    const type = item.kind === 'show' || item.kind === 'episode' ? 'tv' : 'movie';
    return maturityAllowsPlay(level, tmdbId, type);
  };
  if (maxKeep > 0) {
    const kept = [];
    const chunkSize = 24;
    for (let i = 0; i < items.length && kept.length < maxKeep; i += chunkSize) {
      const slice = items.slice(i, i + chunkSize);
      const flags = await mapLimit(slice, 8, checkOne);
      for (let j = 0; j < slice.length && kept.length < maxKeep; j++) {
        if (flags[j]) kept.push(slice[j]);
      }
    }
    return kept;
  }
  const keep = await mapLimit(items, 8, checkOne);
  return items.filter((_, i) => keep[i]);
}
async function localItemMaturityAllowed(level, libId, item) {
  if (level >= 4) return true;
  if (!item) return false;
  let tmdbId = parseInt(item.tmdbId, 10) || 0;
  if (!tmdbId && item.kind === 'episode' && item.showIdx !== undefined && item.showIdx !== null) {
    try {
      const show = libraryDb.available ? libraryDb.item(libId, item.showIdx) : null;
      if (show && show.tmdbId) tmdbId = parseInt(show.tmdbId, 10) || 0;
      else {
        const rec = libraryRecord(libId);
        const sRow = rec && (rec.items || []).find((x) => x && x.idx === item.showIdx);
        if (sRow && sRow.tmdbId) tmdbId = parseInt(sRow.tmdbId, 10) || 0;
      }
    } catch {}
  }
  if (!tmdbId) return level > 2;
  const type = item.kind === 'show' || item.kind === 'episode' ? 'tv' : 'movie';
  return maturityAllowsPlay(level, tmdbId, type);
}
function maturityBlockedResponse(ctx) {
  return send(ctx.res, 403, { error: 'This title is restricted for this profile.', restricted: true });
}
// Release a mount+session we built speculatively but must not hand to a restricted profile: play()
// runs the age check IN PARALLEL with search+mount, so the mount can already exist when the check
// comes back denied. Nothing playable ever left the server (the stream token + random vf.id are
// only in the withheld 200), so this is resource hygiene, not the security boundary — that's the
// 403 we return instead. Dereference now so the mount frees immediately rather than at the sweep.
function discardDeniedMount(session, vf) {
  try { releaseMountResources(vf); } catch {}
  try { if (vf) mounts.delete(vf.id); } catch {}
  try { if (vf) for (const [url, id] of pipeline.mountByUrl) if (id === vf.id) pipeline.mountByUrl.delete(url); } catch {}
  try { if (session && session.id) pipeline.sessions.delete(session.id); } catch {}
  try { pipeline.rebalancePreparedWindows(); } catch {}
}
const AUTH_ART_TTL_MS = 6 * 3600 * 1000;
let authArtCache = { expiresAt: 0, items: [] };

function tmdbImageUrl(p, size = 'w1280') {
  const path = String(p || '');
  if (!/^\/[A-Za-z0-9_.-]+$/.test(path)) return null;
  return `https://image.tmdb.org/t/p/${size}${path}`;
}

function normalizeAuthArtItem(x) {
  if (!x || x.media_type === 'person') return null;
  const kind = x.media_type === 'tv' || (!x.media_type && x.name) ? 'tv' : 'movie';
  const title = String(x.title || x.name || '').trim();
  const backdrop = tmdbImageUrl(x.backdrop_path, 'w1280');
  if (!title || !backdrop) return null;
  return {
    tmdbId: Number.isFinite(Number(x.id)) ? Number(x.id) : undefined,
    title: title.slice(0, 96),
    kind,
    backdrop,
    poster: tmdbImageUrl(x.poster_path, 'w342') || backdrop,
  };
}

async function loadAuthArt() {
  const now = Date.now();
  if (authArtCache.items.length && now < authArtCache.expiresAt) return { items: authArtCache.items, cached: true };
  const feeds = await Promise.allSettled([
    tmdb.get('/trending/all/day?include_adult=false'),
    tmdb.get('/discover/movie?sort_by=popularity.desc&vote_count.gte=300&include_adult=false&page=1'),
    tmdb.get('/discover/tv?sort_by=popularity.desc&vote_count.gte=100&include_adult=false&page=1'),
  ]);
  const seen = new Set();
  const items = [];
  for (const feed of feeds) {
    const rows = feed.status === 'fulfilled' && Array.isArray(feed.value.results) ? feed.value.results : [];
    for (const row of rows) {
      if (!row || row.adult) continue;
      if (isExplicitTextForLevel(1, `${row.title || row.name || ''} ${row.original_title || row.original_name || ''} ${row.overview || ''}`)) continue;
      const item = normalizeAuthArtItem(row);
      if (!item) continue;
      const key = `${item.kind}:${item.tmdbId || item.title.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      items.push(item);
      if (items.length >= 18) break;
    }
    if (items.length >= 18) break;
  }
  if (items.length) authArtCache = { expiresAt: now + AUTH_ART_TTL_MS, items };
  return { items: items.length ? items : authArtCache.items, cached: false };
}

// ---------- helpers ----------
// The line an owner reads when Play fails. Each tried source (or failed indexer) is
// named WITH its reason — "file.mkv: 430 no such article" — not just listed. A
// list of names said what we tried; it never said why each one lost.
function playFailDetail(e) {
  const summary = e && e.summary ? ` — ${e.summary}` : '';
  const rows = Array.isArray(e && e.attempts)
    ? e.attempts.slice(0, 4).map((row) => {
      const name = String((row && (row.name || row.indexer)) || '').slice(0, 70);
      const why = String((row && row.fail) || '').replace(/\s+/g, ' ').trim().slice(0, 110);
      return name && why ? `${name}: ${why}` : (name || why);
    }).filter(Boolean)
    : [];
  const which = rows.length ? ` — tried: ${rows.join(' | ')}` : '';
  return `${(e && e.message) || 'error'}${summary}${which}`;
}

// ffmpeg writes a banner, then a progress line every second, then — only at the very
// end — the one line that says what killed it. Keeping the HEAD of stderr and printing
// its first 400 chars logged the banner on every death and never the reason. Keep the
// tail, drop the progress heartbeat, and print the last real lines.
function ffmpegErrorTail(stderrTail, max = 320) {
  const lines = String(stderrTail || '').split(/\r?\n|\r/)
    .map((l) => l.trim())
    .filter((l) => l && !/^(frame|size|fps|bitrate|speed|out_time|progress|total_size|drop_frames|dup_frames|stream_\d|Press \[q\])/i.test(l)
      && !/^\s*(ffmpeg version|built with|configuration:|lib(av|sw|post)\w*\s+\d)/i.test(l));
  return debug.redact(lines.slice(-3).join(' | ')).slice(-max);
}
// Live TV needs both ends of stderr: the HEAD carries the HTTP status ffmpeg got when it
// opened the provider url (401/403/429 decide the retry), the TAIL carries the death line
// hours later. Keep 2 KB of head and 5 KB of tail; the middle is heartbeat.
function keepFfmpegStderr(buf, chunk) {
  const next = String(buf || '') + chunk;
  if (next.length <= 8000) return next;
  return `${next.slice(0, 2000)}\n...\n${next.slice(-5000)}`;
}
// One line for a remux/transcode process that died mid-play: which mount, where in the
// film, what audio path, exit code, and ffmpeg's own last words. Goes to the always-on
// failure log and to the play story so the owner sees it next to "buffered 12s".
function noteFfmpegDeath(kind, vf, code, stderrTail, ctx = {}) {
  const tail = ffmpegErrorTail(stderrTail);
  const where = Number(ctx.startSeconds) > 0 ? ` from ${Math.round(Number(ctx.startSeconds))}s` : ' from the start';
  const audio = ctx.audio ? ` audio=${ctx.audio}` : '';
  const line = `${kind} died${where} (exit ${code}${audio}) — "${String((vf && vf.name) || '').slice(0, 80)}" — reason: ${tail || 'ffmpeg gave no reason'}`;
  debug.fail(kind, `${(vf && vf.id) || '-'} ${line}`);
  debug.issue(line);
  if (vf && vf.id) story.noteMount(vf.id, line);
}

function send(res, code, body, headers = {}) {
  if (code >= 400 && res && res._failScope) {
    const why = body && typeof body === 'object' && !Buffer.isBuffer(body) && body.error
      ? ` ${String(body.error).slice(0, 140)}` : '';
    debug.fail(res._failScope, `${res._failWhat || 'request'} ${code}${why}`);
  }
  const isObj = typeof body === 'object' && !Buffer.isBuffer(body);
  let out = isObj ? JSON.stringify(body) : body;
  const finalHeaders = {
    'content-type': isObj ? 'application/json' : 'text/plain',
    'x-content-type-options': 'nosniff',
    ...headers,
  };
  const acceptsGzip = !!res._acceptsGzip;
  const type = String(finalHeaders['content-type'] || '').toLowerCase();
  const compressible = acceptsGzip && !finalHeaders['content-encoding']
    && (type.includes('json') || type.startsWith('text/') || type.includes('javascript'))
    && (typeof out === 'string' || Buffer.isBuffer(out));
  const byteLength = compressible ? (Buffer.isBuffer(out) ? out.length : Buffer.byteLength(String(out))) : 0;
  const finishSend = (payload) => {
    const namedLength = Object.keys(finalHeaders).some((k) => {
      const name = k.toLowerCase();
      return name === 'content-length' || name === 'transfer-encoding';
    });
    if ((typeof payload === 'string' || Buffer.isBuffer(payload)) && !namedLength) {
      finalHeaders['content-length'] = String(Buffer.isBuffer(payload) ? payload.length : Buffer.byteLength(payload));
    }
    if (res.writableEnded || res.destroyed) return;
    res.writeHead(code, finalHeaders);
    res.end(payload);
  };
  if (compressible && byteLength >= 32768) {
    const rawBuf = Buffer.isBuffer(out) ? out : Buffer.from(String(out));
    finalHeaders['content-encoding'] = 'gzip';
    finalHeaders.vary = finalHeaders.vary ? `${finalHeaders.vary}, Accept-Encoding` : 'Accept-Encoding';
    // Offload multi-MB JSON compression (IPTV lineups, large library pages, EPG) to libuv's
    // threadpool so video Range reads and NNTP sockets never stall on gzipSync.
    zlib.gzip(rawBuf, { level: 1 }, (err, gz) => {
      if (err) {
        delete finalHeaders['content-encoding'];
        return finishSend(rawBuf);
      }
      finishSend(gz);
    });
    return;
  }
  if (compressible && byteLength >= 512) {
    out = zlib.gzipSync(Buffer.isBuffer(out) ? out : Buffer.from(String(out)), { level: 1 });
    finalHeaders['content-encoding'] = 'gzip';
    finalHeaders.vary = finalHeaders.vary ? `${finalHeaders.vary}, Accept-Encoding` : 'Accept-Encoding';
  }
  finishSend(out);
}
async function readBody(req, limit = 50 * 1024 * 1024) {
  return await new Promise((resolve, reject) => {
    const chunks = [];
    let len = 0;
    let settled = false;
    const done = (err, body) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
      req.off('close', onClose);
      if (err) reject(err);
      else resolve(body || Buffer.concat(chunks));
    };
    const fail = (message, status) => {
      if (status === 499) {
        try { if (req.socket && !req.socket.destroyed) req.socket.destroy(); } catch {}
      }
      const e = new Error(message);
      if (status) e.status = status;
      done(e);
    };
    const onData = (c) => {
      len += c.length;
      if (len > limit) {
        try { req.destroy(); } catch {}
        return fail('body too large', 413);
      }
      chunks.push(c);
    };
    const onEnd = () => done(null);
    const onError = (e) => done(e);
    const onAborted = () => fail('request aborted', 499);
    const onClose = () => {
      if (!req.complete && !settled) fail('request aborted', 499);
    };
    const timer = setTimeout(() => {
      try { req.destroy(); } catch {}
      fail('request body timeout', 408);
    }, 10000);
    timer.unref();
    req.on('data', onData);
    req.once('end', onEnd);
    req.once('error', onError);
    req.once('aborted', onAborted);
    req.once('close', onClose);
  });
}
async function readJson(req, limit = 1024 * 1024) {
  const raw = (await readBody(req, limit)).toString('utf8');
  try { return JSON.parse(raw || '{}'); } catch { const e = new Error('bad json'); e.status = 400; throw e; }
}
// Strictly-monotonic timestamp so same-millisecond writes keep a deterministic recency order.
let _lastStamp = 0;
function nextStamp() { return (_lastStamp = Math.max(Date.now(), _lastStamp + 1)); }

function videoMime(name) {
  if (/\.mp4$/i.test(name)) return 'video/mp4';
  if (/\.webm$/i.test(name)) return 'video/webm';
  if (/\.mkv$/i.test(name)) return 'video/x-matroska';
  // Local music libraries & audiobooks stream through the same route — give browsers playable types.
  if (/\.mp3$/i.test(name)) return 'audio/mpeg';
  if (/\.flac$/i.test(name)) return 'audio/flac';
  if (/\.(m4a|m4b)$/i.test(name)) return 'audio/mp4';
  if (/\.aac$/i.test(name)) return 'audio/aac';
  if (/\.(ogg|oga|opus)$/i.test(name)) return 'audio/ogg';
  if (/\.wav$/i.test(name)) return 'audio/wav';
  return 'application/octet-stream';
}
// Optional VOD startup profiler — OFF unless TRIBOON_STARTUP_TRACE=1. Logs one line per phase of a
// fresh play so a slow 4K start can be pinned to a cause: NZB/RAR mount, the health gate, the ffmpeg
// remux probe (incl. a lossless-audio re-encode), or a moov-at-tail seek (a served byte deep in a
// huge file → the player fetched the trailing moov before any frame). Reads the breadcrumb stamped
// on vf._su by pipeline.play(). Pure logging — no effect on playback behaviour.
const STARTUP_TRACE = process.env.TRIBOON_STARTUP_TRACE === '1';
function logStartupTrace(vf, where, extra = {}) {
  const su = (vf && vf._su) || {};
  const gb = ((Number(su.size) || 0) / 1e9).toFixed(1);
  let pos = '';
  if (typeof extra.offset === 'number') {
    const size = Number(su.size) || 0;
    pos = size && extra.offset > size * 0.5
      ? ` TAIL@${(extra.offset / 1e9).toFixed(1)}GB(moov?)`
      : ` head@${extra.offset}`;
  }
  const parts = [
    `[startup-trace] ${where} "${su.name || (vf && vf.id) || '?'}" ${gb}GB ${su.container || '?'}/${su.method || '?'}`,
    `mount=${su.mountMs ?? '?'}ms gate=${su.gateMs ?? '?'}ms`,
  ];
  if (typeof extra.seekSec === 'number') parts.push(`seek@${Math.round(extra.seekSec)}s`);
  if (typeof extra.remuxProbeMs === 'number') parts.push(`remuxProbe=${extra.remuxProbeMs}ms audio=${extra.audio}`);
  if (typeof extra.ttfbMs === 'number') parts.push(`ttfb=${extra.ttfbMs}ms${pos}`);
  console.log(parts.join(' | '));
}
function bearer(req, url, allowQuery = false) {
  const h = req.headers.authorization;
  if (h && h.startsWith('Bearer ')) return h.slice(7);
  // The ?t= query token is ONLY honored for stream-tier media routes (which scope-check it via
  // streamScopeOk). Session tokens must arrive in the Authorization header — never the URL query,
  // where they leak into logs/referer/history. So a user/admin route never authenticates from ?t=.
  return allowQuery ? url.searchParams.get('t') : null;
}

// ---------- media CORS (Cast custom receiver) ----------
// A Custom Web Receiver runs on a DIFFERENT origin (https://<host>/cast/receiver, or Google's
// hosted receiver domain) and its Shaka/MPL player fetches adaptive/subtitle media via XHR/fetch,
// which is a cross-origin request subject to CORS. The Default Media Receiver (CC1AD845) uses the
// device's NATIVE loader and does NOT need this — so these headers are additive and change nothing
// for Phase 1/3. We REFLECT the request Origin rather than send '*': the token lives in the URL
// (?t=), there is no cookie/credential on stream routes, so a reflected origin is both correct for
// the receiver and does not widen exposure of any credentialed surface. Applied to media routes ONLY.
// Media routes that a Cast receiver may fetch cross-origin: the mount stream, the ffmpeg
// remux/transcode/HLS variants, and the WebVTT subtitle endpoints (side-loaded caption tracks are
// fetched by the receiver too and REQUIRE CORS per Google's docs). Never the API/control surface.
const MEDIA_CORS_ROUTES = [
  /^\/api\/stream\/\w+$/,
  /^\/api\/remux\/\w+$/,
  /^\/api\/transcode\/\w+$/,
  /^\/api\/hls\/\w+(?:\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?(?:\/[\w.-]+)?$/,
  /^\/api\/iptv\/(?:native|hls|media)\/\d+(?:\/[\w.-]+)?$/,
  /^\/api\/subtitle\/\w+\/\d+$/,
  /^\/api\/filesub\/\w+\/\d+$/,
  /^\/api\/releasesub\/\w+\/[a-z0-9_-]+$/,
  /^\/api\/ossubs\/\w+$/,
];
function isMediaCorsPath(p) { return MEDIA_CORS_ROUTES.some((re) => re.test(p)); }
// Reflect a syntactically valid Origin header only; never echo junk into a header.
function safeOrigin(req) {
  const o = String(req.headers.origin || '').trim();
  if (!o || o.length > 512) return null;
  return /^https?:\/\/[^\s/]+$/i.test(o) ? o : null;
}
function mediaCorsHeaders(req) {
  const origin = safeOrigin(req);
  const h = {
    'access-control-allow-origin': origin || '*',
    'access-control-allow-methods': 'GET, HEAD, OPTIONS',
    'access-control-allow-headers': 'Range, Content-Type, Accept-Encoding, Authorization, X-Emby-Token, X-Emby-Authorization, X-MediaBrowser-Token',
    'access-control-expose-headers': 'Content-Range, Content-Length, Accept-Ranges',
    'access-control-max-age': '86400',
  };
  // When we echo a specific Origin the response varies by it — keep caches/CDNs honest.
  if (origin) h.vary = 'Origin';
  return h;
}
// Merge the CORS headers into a media response's header object in place (lowercased keys match
// the rest of this file's header maps). Returns the same object for chaining.
function withMediaCors(req, headers = {}) { return Object.assign(headers, mediaCorsHeaders(req)); }

// Brute-force throttles (login / 4-digit PIN / invites / Quick Connect codes).
// Behind a trusted reverse proxy (TRIBOON_TRUST_PROXY=1), use the proxy-appended final
// x-forwarded-for hop so one abusive client cannot lock out the entire server.
const limiter = new RateLimiter();
const clientIp = (ctx) => {
  if (envFlag('TRIBOON_TRUST_PROXY')) {
    const h = (ctx && ctx.req && ctx.req.headers) || {};
    const forwarded = String(h['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean).pop();
    if (forwarded) return forwarded;
  }
  return (ctx && ctx.req && ctx.req.socket && ctx.req.socket.remoteAddress) || '?';
};
function throttled(ctx, key, opts) {
  const r = limiter.check(key, opts);
  if (r.ok) return false;
  send(ctx.res, 429, { error: 'too many attempts — try again later', retryAfterMs: r.retryMs },
    { 'retry-after': String(Math.ceil(r.retryMs / 1000)) });
  return true;
}
// One address may fail this many logins, whatever names it tries. Checked before the per-name keys,
// never cleared by a good login, and only failures count, so a shared address is not locked by the
// household signing in.
const LOGIN_IP_LIMIT = { max: parseInt(process.env.TRIBOON_LOGIN_IP_MAX, 10) || 300, windowMs: 15 * 60000, lockMs: 15 * 60000 };
function loginIpLocked(ctx) {
  const retryMs = limiter.lockedMs(`login-ip:${clientIp(ctx)}`);
  if (!retryMs) return false;
  send(ctx.res, 429, { error: 'too many attempts — try again later', retryAfterMs: retryMs },
    { 'retry-after': String(Math.ceil(retryMs / 1000)) });
  return true;
}
function noteLoginFailure(ctx) { limiter.check(`login-ip:${clientIp(ctx)}`, LOGIN_IP_LIMIT); }
// Longest sign-in name accepted before any throttle key is built. Account creation refuses longer
// names with the same constant (server/auth.js), so no account can hold a name that cannot sign in.
const LOGIN_NAME_MAX = SIGN_IN_NAME_MAX;
function throttleUserRoute(ctx, routeKey, opts) {
  const uid = (ctx.user && ctx.user.id) || (ctx.claims && ctx.claims.uid) || clientIp(ctx);
  return throttled(ctx, `route:${routeKey}:${uid}`, opts);
}
// Streaming/media/Range/live routes close their socket after each response so aborted player
// streams never linger in CloseWait or share a socket with later API calls. Fast JSON API and
// static/art routes keep HTTP/1.1 keep-alive (bounded by keepAliveTimeout + maxRequestsPerSocket)
// so browsing, posters, and polling avoid a new TCP/TLS handshake on every request.
const STREAMING_SOCKET_RE = /^\/(?:api\/(?:stream|remux|transcode|hls|local|iptv\/(?:stream|native|hls)|audio|music\/stream|audiobooks\/stream|trailer|jellyfin)\b|(?:Videos|Audio)\/[^/]+\/(?:stream(?:\.[a-z0-9]+)?|master\.m3u8|main\.m3u8|live\.m3u8|universal)\b|Items\/[^/]+\/(?:Download|File)\b)/i;
function isStreamingSocketPath(p) {
  return STREAMING_SOCKET_RE.test(p) || isMediaCorsPath(p);
}

// A source walk is allowed MAX_ADVANCE_MS (45s) while nothing crosses the wire. server.timeout is
// 30s of socket silence, so a hard title — many dead copies, a 30s mount deadline in the race —
// had its Play socket destroyed at 30s: the browser saw "socket hang up" / "Failed to fetch" and
// closed the player while the server finished mounting a second later. Give the long-walk routes
// the room the pipeline already budgets for, and disable keep-alive on this socket so the raised
// timeout never carries over to a subsequent request.
const PLAY_ROUTE_TIMEOUT_MS = 75000;
function extendPlayRouteTimeout(ctx) {
  try { if (ctx.res) ctx.res.shouldKeepAlive = false; } catch {}
  try { if (ctx.req && typeof ctx.req.setTimeout === 'function') ctx.req.setTimeout(PLAY_ROUTE_TIMEOUT_MS); } catch {}
  try { if (ctx.res && typeof ctx.res.setTimeout === 'function') ctx.res.setTimeout(PLAY_ROUTE_TIMEOUT_MS); } catch {}
  try { const s = ctx.req && ctx.req.socket; if (s && typeof s.setTimeout === 'function') s.setTimeout(PLAY_ROUTE_TIMEOUT_MS); } catch {}
}
// A stream-scope token must be bound to the resource it's used on. Session tokens pass.
// A group the admin hid is gone for regular users on every route that plays a channel, not only the
// list. A stream token names a channel, so the check reads the live user, who may have lost access.
function iptvAllowedForProfile(user, profileId, ctx) {
  const profiles = (user && user.profiles) || [];
  if (!profiles.length) return true;
  if (!profileId && profiles.every((x) => x.allowLiveTv !== false)) return true;
  const rawProof = ctx && ctx.req && ctx.req.headers['x-triboon-profile'];
  if (profileId) {
    const p = profiles.find((x) => x.id === profileId);
    if (!p) return false;
    if (p.allowLiveTv === false) return false;
    if (!p.pinHash) return true;
    if (auth.profileProofValid(user, p, rawProof)) return true;
    // Locked profile without proof: fall back to whether any unlocked profile allows Live TV.
    return profiles.some((x) => !x.pinHash && x.allowLiveTv !== false);
  }
  if (rawProof) {
    const c = auth.verifyToken(rawProof, 'profile');
    const proved = c && profiles.find((x) => x.id === c.pid);
    if (proved && auth.profileProofValid(user, proved, rawProof)) return proved.allowLiveTv !== false;
  }
  const open = profiles.filter((x) => !x.pinHash);
  if (!open.length) return false;
  return open.some((x) => x.allowLiveTv !== false);
}

function iptvChannelHiddenFor(user, ch, s = settings.peek(), matLevel = 4) {
  if (!user) return true;
  if (matLevel < 4 && isAdultIptvChannel(ch)) return true;
  // Admin accounts on a restricted profile (Kids/Teen/R) obey globalHidden just like regular users.
  if (user.role === 'admin' && matLevel >= 4) return false;
  return iptvGroupHiddenGlobally(ch, new Set(s.iptvHiddenGroups || []));
}
// The display label is "<source> · <group>" only when the caller sees more than one loaded
// source, so matching the label alone lets an admin hide slip for a user who sees fewer (or
// more) sources (S2-1). Match the stable source name + source group too, and a bare group
// name in any source. Fails closed: a bare label hides that group in every source.
function iptvGroupHiddenGlobally(ch, hidden) {
  if (!ch || !hidden || !hidden.size) return false;
  if (hidden.has(ch.group || 'Other')) return true;
  const sourceGroup = ch.sourceGroup || ch.group || 'Other';
  if (hidden.has(sourceGroup)) return true;
  return !!ch.sourceName && hidden.has(`${ch.sourceName}${IPTV_GROUP_SEPARATOR}${sourceGroup}`);
}
function streamScopeOk(ctx, resource) {
  if (ctx.claims.scope !== 'stream') return true;
  return ctx.claims.sub === resource;
}
// ---- profile avatar storage (custom uploads live under data/avatars, never the web root) ----
const AVATARS_DIR = path.join(DATA_DIR, 'avatars');
const JELLYFIN_COVERS_DIR = path.join(DATA_DIR, 'jellyfin-covers');
const JELLYFIN_COVER_FILES = {
  movies: 'movies.png',
  shows: 'shows.png',
  library: 'library.png',
  'custom-movies': 'custom-movies.jpg',
  'custom-shows': 'custom-shows.jpg',
};
function jellyfinCoverCustom(slot) {
  if (!JELLYFIN_COVER_FILES[slot]) return '';
  const file = path.join(JELLYFIN_COVERS_DIR, `${slot}.img`);
  return fs.existsSync(file) ? file : '';
}
function jellyfinCoverPath(slot) {
  const custom = jellyfinCoverCustom(slot);
  if (custom) return custom;
  const name = JELLYFIN_COVER_FILES[slot];
  if (!name) return '';
  const built = path.join(__dirname, '..', 'web', 'jellyfin-covers', name);
  return fs.existsSync(built) ? built : '';
}
function jellyfinServerName(value) {
  return String(value || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 40);
}
function avatarFilePath(uid, pid) {
  // uid/pid are server-minted hex ids, and the routes constrain them to \w+ — belt & braces.
  return path.join(AVATARS_DIR, `${String(uid).replace(/\W/g, '')}-${String(pid).replace(/\W/g, '')}.img`);
}
// Content type comes from the BYTES, never from the client. Anything unrecognized is rejected
// at upload and served as octet-stream if it somehow lands on disk.
function sniffAvatarMime(buf) {
  if (!buf || buf.length < 12) return '';
  if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return 'image/png';
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return '';
}
// Custom avatars render via <img>, which can't send an Authorization header — decorate the
// profile with a tokenized URL (stable stream token bound to exactly this avatar), the same
// pattern local library art uses.
function profileWithAvatarUrl(uid, p) {
  if (!p || p.avatar !== 'custom') return p;
  return { ...p, avatarUrl: `/api/avatar/${uid}/${p.id}?t=${auth.stableStreamToken(uid, `avatar:${uid}:${p.id}`)}` };
}
function mountAccessOk(ctx, vf) {
  if (!vf) return false;
  if (ctx.user && ctx.user.role === 'admin') return true;
  if (ctx.claims && ctx.claims.scope === 'stream') return true;
  return !vf._ownerUid || (!!ctx.user && mountViewerOk(vf, ctx.user.id));
}
// Mounts are shared per release: every account that was handed this mount (rememberMountOwner)
// may read its tracks, health and chapters, not only the first one (S3-10). `_ownerUid` stays
// the first account for the per-user mount cap.
function mountViewerOk(vf, uid) {
  if (!vf || !uid) return false;
  return vf._ownerUid === uid || !!(vf._viewers && vf._viewers.has(uid));
}
// Tear down one HLS session (kill its ffmpeg + delete its temp segment dir). Safe to call twice.
async function highestHlsSegment(dir) {
  let max = -1;
  let names = [];
  try { names = await fs.promises.readdir(dir); } catch { return -1; }
  for (const name of names) {
    const m = /^seg(\d+)\.(?:m4s|ts)$/.exec(name);
    if (!m) continue;
    const n = parseInt(m[1], 10);
    if (n > max) max = n;
  }
  return max;
}

// The audio track a remux/transcode/HLS request plays. A client that names one gets it (a saved or
// manual pick). Without `audio=`, the file's default is used, which is never an Audio Description
// track while a normal one exists in the same language (brief 121).
function requestedAudioTrack(ctx, vf) {
  const raw = ctx.url.searchParams.get('audio');
  if (raw !== null && raw !== '') return parseInt(raw, 10) || 0;
  return defaultAudioTrack(vf && vf._tracks && vf._tracks.audio);
}

// A drag past the pieces already made used to fall off the end of a short bar.
// Start the encoder at that minute instead, and keep the pieces already saved.
function repositionHls(sess, index) {
  return new Promise((resolve) => {
    if (!sess || sess.closed) return resolve();
    if (typeof sess.releaseSlot === 'function') {
      try { sess.releaseSlot(); } catch {}
      sess.releaseSlot = null;
    }
    try { if (sess.ff) sess.ff.kill('SIGKILL'); } catch {}
    const step = sess.segmentTime || 2;
    const start = (sess.sessionStart || 0) + index * step;
    const allowVideoEncode = sess.allowVideoEncode !== false;
    const willEncodeVideo = !!sess.transcodeVideo || (!sess.tsSegments && allowVideoEncode);
    let acquiredSlot = false;
    if (willEncodeVideo) {
      if (!tryAcquireVideoTranscodeSlot()) {
        debug.fail('hls', `${(sess.vf && sess.vf.id) || '-'} seek skipped: server transcode limit reached`);
        return resolve();
      }
      acquiredSlot = true;
    }
    let ff;
    try {
      ff = spawnHls(sess.input, {
        startSeconds: start,
        audioTrack: sess.audioTrack || 0,
        transcodeAudio: !!sess.transcodeAudio,
        transcodeVideo: !!sess.transcodeVideo,
        height: sess.height || 0,
        hdr: !!sess.hdr,
        allowVideoEncode,
        safeStereo: true,
        outDir: sess.dir,
        segmentTime: step,
        holdSegments: true,
        startNumber: index,
        initName: 'seekinit.mp4',
        playlistName: `seek${index}.m3u8`,
        tsOffset: index * step,
        segmentType: sess.tsSegments ? 'mpegts' : 'fmp4',
      });
      // index.m3u8 still lists the pieces made before the jump. Keep it; a drag
      // back to them must not wait 20s on a list that no longer names them.
      sess.playlists = [...(sess.playlists || []), `seek${index}.m3u8`].slice(-8);
    } catch (e) {
      if (acquiredSlot) releaseVideoTranscodeSlot();
      console.error('[hls seek]', e.message);
      return resolve();
    }
    if (sess.closed) {
      if (acquiredSlot) releaseVideoTranscodeSlot();
      try { ff.kill('SIGKILL'); } catch {}
      return resolve();
    }
    if (acquiredSlot) sess.releaseSlot = trackVideoTranscodeProcess(ff);
    sess.ff = ff;
    sess.encodeAt = index;
    let err = '';
    ff.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
    ff.on('error', (e) => debug.fail('hls', `${(sess.vf && sess.vf.id) || '-'} could not start ffmpeg for the seek: ${e.message}`));
    ff.on('close', (codeNum) => {
      if (codeNum) noteFfmpegDeath('hls seek', sess.vf || null, codeNum, err, { startSeconds: index * (sess.segmentTime || 2) + (sess.sessionStart || 0) });
    });
    resolve();
  });
}

async function ensureHlsSegment(sess, index, req) {
  while (sess.seekLock) await sess.seekLock;
  if (sess.closed) return null;
  const highest = await highestHlsSegment(sess.dir);
  if (sess.closed) return null;
  const encodeAt = Number.isInteger(sess.encodeAt) ? sess.encodeAt : 0;
  // The phone loads about a minute ahead. Only a drag past that — or backward into
  // an unencoded gap earlier than encodeAt — starts over at the new minute. Starting
  // over for the normal look-ahead would skip.
  if (index < encodeAt || index > Math.max(highest, encodeAt) + 40) {
    if (!sess.seekLock) sess.seekLock = repositionHls(sess, index).finally(() => { sess.seekLock = null; });
    await sess.seekLock;
  }
  if (sess.closed) return null;
  const ext = sess.tsSegments ? 'ts' : 'm4s';
  const name = `seg${String(index).padStart(5, '0')}.${ext}`;
  const full = path.join(sess.dir, name);
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (sess.closed || (req && (req.destroyed || req.aborted))) return null;
    // The file grows while it is written. Handing that half-written piece to
    // the desktop player is the "loading failed" dialog. The playlist line is
    // added only after the piece is closed.
    const listed = await hlsSegmentListed(sess, name);
    if (listed) {
      try {
        const stat = await fs.promises.stat(full);
        if (stat.size > 0) return stat;
      } catch {}
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  try {
    if (sess.closed || !(await hlsSegmentListed(sess, name))) return null;
    const stat = await fs.promises.stat(full);
    return stat.size > 0 ? stat : null;
  } catch { return null; }
}

async function hlsSegmentListed(sess, name) {
  for (const list of ['index.m3u8', ...(sess.playlists || [])]) {
    try {
      const text = await fs.promises.readFile(path.join(sess.dir, list), 'utf8');
      if (text.includes(name)) return true;
    } catch {}
  }
  return false;
}

function closeHlsSession(sess) {
  if (!sess) return;
  sess.closed = true;
  if (typeof sess.releaseSlot === 'function') {
    try { sess.releaseSlot(); } catch {}
    sess.releaseSlot = null;
  }
  const ff = sess.ff;
  const dir = sess.dir;
  const rmDir = () => {
    if (!dir) return;
    fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {});
  };
  if (ff && typeof ff.once === 'function' && ff.exitCode === null && ff.signalCode === null) {
    let cleaned = false;
    const cleanup = () => { if (cleaned) return; cleaned = true; clearTimeout(fb); rmDir(); };
    const fb = setTimeout(cleanup, 1500);
    if (fb.unref) fb.unref();
    ff.once('close', cleanup);
    try { ff.kill('SIGKILL'); } catch { cleanup(); }
  } else {
    try { if (ff) ff.kill('SIGKILL'); } catch {}
    rmDir();
  }
}
// Tear down every HLS session on a mount (called on mount eviction so temp segments don't leak).
function closeMountHls(vf) {
  if (!vf || !vf._hls) return;
  for (const sess of vf._hls.values()) closeHlsSession(sess);
  vf._hls.clear();
}
// Remux/transcode pipes are one ffmpeg per GET. A skip-back storm used to keep the old
// HTTP open, so leftover encoders kept reading usenet after the player had already moved.
// One live encoder per user per mount — the new seek kills THAT viewer's leftover, not
// someone else remuxing the same title.
const MAX_USER_FFMPEG_PIPES = 1;
function attachMountFfmpegPipe(vf, ff, uid) {
  if (!vf || !ff) return;
  const who = uid || '';
  vf._ffPipes = vf._ffPipes || [];
  vf._ffPipes.push({ ff, at: Date.now(), uid: who });
  const mine = vf._ffPipes.filter((x) => (x.uid || '') === who);
  while (mine.length > MAX_USER_FFMPEG_PIPES) {
    const old = mine.shift();
    vf._ffPipes = (vf._ffPipes || []).filter((x) => x !== old);
    try { if (old && old.ff && old.ff !== ff) old.ff.kill('SIGKILL'); } catch {}
  }
  const drop = () => { vf._ffPipes = (vf._ffPipes || []).filter((x) => x.ff !== ff); };
  ff.once('close', drop);
  ff.once('error', drop);
}
function closeMountFfmpegPipes(vf) {
  if (!vf || !vf._ffPipes) return;
  for (const p of vf._ffPipes) {
    try { if (p && p.ff) p.ff.kill('SIGKILL'); } catch {}
  }
  vf._ffPipes = [];
}
// ---- The file's own subtitles on a remux/transcode (brief 143) ----
// The remux carries no subtitle stream, and an ffmpeg subtitle output beside the picture held each
// line until the next one was read. So the server reads the subtitle blocks itself (mkvsubs.js) out
// of the Matroska bytes /api/stream already hands the remux: no extra read, nothing added to the
// picture path. /api/filesub serves one text track as WebVTT on the movie's own clock. A local
// file (ffmpeg reads it from disk) is read ahead of the picture here; the OS cache then serves the
// remux the same pages.
function mountSubtitleTap(vf) {
  if (!vf || !vf.streamable || !builtInSubtitlesEnabledNow()) return null;
  if (!vf._subTap) vf._subTap = new MkvSubtitleTap();
  return vf._subTap.notMkv ? null : vf._subTap;
}
function builtInSubtitlesEnabledNow() {
  try { return settings.peek().builtInSubtitlesEnabled !== false; } catch { return true; }
}
// The header (track list) from the first bytes: usually already read by the probe or the remux.
async function ensureSubtitleTapHeader(vf, tap) {
  if (tap.header || tap.notMkv) return;
  if (vf._subTapHeadJob) return vf._subTapHeadJob;
  vf._subTapHeadJob = (async () => {
    const file = localMediaInput(vf);
    if (file) {
      const fh = await fs.promises.open(file, 'r');
      try {
        for (let off = 0; off < 8 * 1048576 && !tap.header && !tap.notMkv; off += 1048576) {
          const b = Buffer.alloc(1048576);
          const { bytesRead } = await fh.read(b, 0, b.length, off);
          if (!bytesRead) break;
          tap.feed(off, b.subarray(0, bytesRead));
        }
      } finally { await fh.close(); }
      return;
    }
    if (typeof vf.read !== 'function') return;
    let off = 0;
    for await (const chunk of vf.read(0, Math.min(Number(vf.size) || 4194304, 4194304), { priority: 'background' })) {
      tap.feed(off, chunk); off += chunk.length;
      if (tap.header || tap.notMkv) break;
    }
  })().catch(() => {}).finally(() => { vf._subTapHeadJob = null; });
  return vf._subTapHeadJob;
}
// A local file: read the region from the picture to ~90 s past it, once, then onward as it plays.
const LOCAL_SUB_AHEAD_SEC = 90;
const LOCAL_SUB_READ_CAP = 256 * 1048576;
async function readLocalSubtitlesAhead(vf, tap, at) {
  const file = localMediaInput(vf);
  if (!file || !tap.header || !(at >= 0)) return;
  const st = vf._subLocal = vf._subLocal || { from: -1, to: -1, next: 0, job: null };
  if (st.job) return st.job;
  if (st.from >= 0 && at >= st.from - 2 && at <= st.to && st.to - at >= LOCAL_SUB_AHEAD_SEC / 2) return;
  st.job = (async () => {
    const size = Number(vf.size) || fs.statSync(file).size;
    const dur = Number(tap.header.duration) || Number(vf._tracks && vf._tracks.duration) || 0;
    const contiguous = st.from >= 0 && at >= st.from - 2 && at <= st.to + 5;
    let off;
    if (contiguous) off = st.next;
    else {
      // A guess from the share of the running time, early enough to land before the picture.
      off = dur > 0 ? Math.max(0, Math.floor(size * (Math.max(0, at - 20) / dur)) - 8 * 1048576) : 0;
      st.from = -1; st.to = -1;
    }
    const fh = await fs.promises.open(file, 'r');
    try {
      // Second check 3.5.7: coverage is what THIS read reached (its own first and last cluster
      // times), not the latest time any reader ever saw. With that running maximum, a seek back
      // stopped after one read and marked minutes it never read as covered, so their lines never came.
      let read = 0; let startOff = off; let back = 0; let span = null; let eof = false;
      const b = Buffer.allocUnsafe(4 * 1048576);
      for (;;) {
        const { bytesRead } = await fh.read(b, 0, b.length, off);
        if (!bytesRead) { eof = true; break; }
        tap.feed(off, b.subarray(0, bytesRead));
        off += bytesRead; read += bytesRead;
        st.next = off;
        const seen = tap.timesAt(off);
        if (seen) span = { first: span ? span.first : seen.first, last: seen.last };
        // The guess landed past the picture (a variable bitrate): start earlier, a few times at most.
        if (!contiguous && span && span.first > at + 1 && startOff > 0 && back < 4) {
          startOff = Math.max(0, startOff - 16 * 1048576); off = startOff; back += 1; read = 0; span = null;
          continue;
        }
        if (span && span.last >= at + LOCAL_SUB_AHEAD_SEC) break;
        if (read >= LOCAL_SUB_READ_CAP) break;
        if (!span && read > 64 * 1048576) break; // no clusters here: give up for this ask
      }
      if (span) {
        st.from = contiguous && st.from >= 0 ? Math.min(st.from, span.first) : span.first;
        st.to = contiguous ? Math.max(st.to, span.last) : span.last;
      }
      if (eof) st.to = Infinity;
    } finally { await fh.close(); }
  })().catch(() => {}).finally(() => { st.job = null; });
  return st.job;
}

// Cancel only this mount's speculative warm jobs; their AbortSignals are independent consumers, so
// eviction/supersession never aborts an active player sharing the same VFS article fetch.
function releaseMountResources(vf) {
  if (!vf) return;
  try { pipeline.cancelPlaybackWarmups(vf); } catch {}
  if (vf._audioStreams && vf._audioStreams.size) {
    for (const s of vf._audioStreams.values()) {
      try { s.cancelReadAhead(); } catch {}
      try { if (s.cache && s.cache.clear) s.cache.clear(); } catch {}
    }
    vf._audioStreams.clear();
  }
  closeMountHls(vf);
  closeMountFfmpegPipes(vf);
  if (vf._subFfPipes && vf._subFfPipes.size) {
    for (const ff of Array.from(vf._subFfPipes)) { try { ff.kill('SIGKILL'); } catch {} }
    vf._subFfPipes.clear();
  }
  if (vf._subCache && vf._subCache.clear) { try { vf._subCache.clear(); } catch {} }
  vf._subTap = null;
  if (typeof vf.close === 'function') { try { vf.close(); } catch {} }
  // Callers delete the mount right after this; check retired pools once it is gone.
  if (retiredPools.size) setImmediate(() => { try { closeIdleRetiredPools(); } catch {} });
}
function beginMountPlayerRead(vf, now = Date.now()) {
  if (!vf) return false;
  const wasActive = mountHasActivePlayback(vf, now);
  vf._touched = now;
  vf._preparedOnly = false;
  vf._playbackTouched = now;
  vf._activeStreamReads = (Number(vf._activeStreamReads) || 0) + 1;
  // Disk add-ins and Debrid HTTP mounts do not use NNTP. Rebalancing them used to steal sockets
  // from a live Usenet Play. Keep them off the connection share entirely.
  if (vf._local) return true;
  if (vf.sourceKind === 'debrid') return true;
  // Every inactive→active transition must join fair-share accounting immediately. The 1s throttle
  // applies only to additional ranges from a mount already represented in the active set.
  if (!wasActive || now - _lastStreamRebalance > 1000) {
    _lastStreamRebalance = now;
    pipeline.rebalancePlaybackWindows(now);
  }
  return true;
}
function endMountPlayerRead(vf, now = Date.now()) {
  if (!vf) return;
  // Reads that were open when Stop parked this mount were already taken off the count by the park.
  // Their late ends must not take a NEW viewer's read off it (Play again on the same file opens its
  // range before the old one closes): the count fell one short and ~120 s later that viewer was no
  // longer counted while watching. Such an end is the old player hanging up: no count, no stamp.
  if ((Number(vf._parkedReads) || 0) > 0) { vf._parkedReads -= 1; return; }
  // Stop with the mount kept (Back to Details) parks it: no playback touch, no viewer share. The
  // old player's last range often closes a moment AFTER that Stop. Stamping it here re-armed the
  // 120 s "still watching" grace with nobody watching, and for those 2 minutes every warm-up ran
  // one at a time on the lowest lane. A new real read un-parks the mount (beginMountPlayerRead).
  const parked = !!vf._preparedOnly && Math.max(0, (Number(vf._activeStreamReads) || 1) - 1) <= 0;
  if (!parked) vf._playbackTouched = now;
  vf._activeStreamReads = Math.max(0, (Number(vf._activeStreamReads) || 1) - 1);
  if (!parked) pipeline.schedulePlaybackExpiryRebalance(now);
}
const USER_MOUNT_CAP = 8;
const SESSION_TTL_MS = 12 * 3600000;
const MOUNT_VIEWERS_MAX = 32;
function rememberMountOwner(vf, uid) {
  if (!vf || !uid) return vf;
  vf._ownerUid = vf._ownerUid || uid;
  if (!vf._viewers) vf._viewers = new Set();
  if (!vf._viewers.has(uid)) {
    // Bounded: the set lives only as long as the mount; the oldest viewer drops first.
    if (vf._viewers.size >= MOUNT_VIEWERS_MAX) vf._viewers.delete(vf._viewers.values().next().value);
    vf._viewers.add(uid);
  }
  vf._touched = Date.now();
  return vf;
}
function sessionProtectedMountIds(now = Date.now()) {
  const protectedIds = new Set();
  for (const s of pipeline.sessions.values()) {
    if (!s || !s.currentMountId || s.released) continue;
    if (now - (s.createdAt || 0) <= SESSION_TTL_MS) protectedIds.add(s.currentMountId);
  }
  return protectedIds;
}
function mountIsPreparedReady(vf, now = Date.now()) {
  if (!vf || !vf.id) return false;
  for (const rec of pipeline.titlePreparedReady.values()) {
    if (rec && rec.vf && rec.vf.id === vf.id && now - (rec.at || 0) < 180000) return true;
  }
  return false;
}
function forgetPreparedMount(vf) {
  if (!vf || !vf.id) return;
  for (const map of [pipeline.titlePreparedReady, pipeline.titlePreparedStandby]) {
    if (!map) continue;
    for (const [key, rec] of map) {
      if (rec && rec.vf && rec.vf.id === vf.id) map.delete(key);
    }
  }
}
// Leave/hop must free the previous title. A 12-hour session used to keep every smash-Play
// mount alive, so the next cold Play ran out of provider connections.
// After an explicit stop, keep the VFS bytes for a same-quality remount but drop the
// 120s "still watching" grace. A parked 4K mount must not keep 4K sockets, or a 1080
// Play right after stop gets 502 too-many-connections and Sources crawls.
function parkMountForPrepare(vf) {
  if (!vf) return;
  vf._preparedOnly = true;
  vf._parkedReads = (Number(vf._parkedReads) || 0) + Math.max(0, Number(vf._activeStreamReads) || 0);
  vf._activeStreamReads = 0;
  vf._playbackTouched = 0;
  try { pipeline.cancelPlaybackWarmups(vf); } catch {}
  try { pipeline.rebalancePreparedWindows(); } catch {}
  try { pipeline.rebalancePlaybackWindows(); } catch {}
}
function evictAbandonedMount(vf, now = Date.now(), opts = {}) {
  if (!vf || !vf.id) return false;
  if (sessionProtectedMountIds(now).has(vf.id)) return false;
  if (opts.keepPrepared) {
    parkMountForPrepare(vf);
    return false;
  }
  // Leave/hop/stop is a released session. The 120s grace is for pause/seek on a LIVE
  // session only. Honoring it after stop left the old 4K window holding the pool.
  if (!opts.fromSessionRelease && mountHasActivePlayback(vf, now)) return false;
  forgetPreparedMount(vf);
  releaseMountResources(vf);
  mounts.delete(vf.id);
  for (const [url, id] of pipeline.mountByUrl) if (id === vf.id) pipeline.mountByUrl.delete(url);
  return true;
}
function releasePlaySession(session, uid, opts = {}) {
  if (!session) return { ok: false };
  if (session.uid && uid && session.uid !== uid) return { ok: false };
  session.released = true;
  const vf = session.currentMountId ? mounts.get(session.currentMountId) : null;
  pipeline.sessions.delete(session.id);
  const evicted = evictAbandonedMount(vf, Date.now(), { ...opts, fromSessionRelease: true });
  if (evicted) pipeline.rebalancePreparedWindows();
  return { ok: true, evicted };
}
// Two overlapping Plays on one account (second TV, verify-live --concurrent) must not
// 404 the first streamUrl. A same-player hop already calls /api/play/stop. This only
// sweeps idle leftovers from a crashed client that never stopped.
const CONCURRENT_PLAY_HOLD_MS = 45000;
function sessionHasIndependentPlayback(session, now = Date.now()) {
  if (!session || session.released) return false;
  const vf = session.currentMountId ? mounts.get(session.currentMountId) : null;
  if (!vf) return false;
  if (mountHasActivePlayback(vf, now)) return true;
  const started = Number(session.createdAt || 0);
  return started > 0 && now - started < CONCURRENT_PLAY_HOLD_MS;
}
function releaseUserPlaySessions(uid, keepId = null) {
  if (!uid) return [];
  const now = Date.now();
  const released = [];
  for (const [id, s] of [...pipeline.sessions]) {
    if (!s || s.uid !== uid || id === keepId) continue;
    if (sessionHasIndependentPlayback(s, now)) continue;
    releasePlaySession(s, uid);
    released.push(id);
  }
  return released;
}
// The client knows the resume second but often not the length yet (a Continue
// Watching card before the file is probed). The catalog runtime fills that gap,
// so the warmup still lands on the resume spot instead of only the start.
function resumeFracFromBody(body = {}) {
  const frac = Number(body.resumeFrac);
  if (frac > 0) return Math.max(0, Math.min(1, frac));
  const sec = Number(body.resumeSeconds);
  const runtimeSec = (Number(body.runtimeMin) || 0) * 60;
  if (sec > 0 && runtimeSec > 0) return Math.max(0, Math.min(1, sec / runtimeSec));
  return 0;
}
// A double-tapped Play sends the same request twice. Both answers must point at one
// session and one mount, or the first stream gets released under the player.
const userPlayInflight = new Map();
// `res` (optional) is the caller's HTTP answer. When every caller sharing one run has closed its
// request before the answer was sent, `run` gets an aborted signal: the indexer second chance
// (brief 148) stops instead of waiting out its budget for nobody. A tap still open keeps it going.
const userPlayCallers = new Map(); // key -> { open, controller }
function sharedUserPlay(uid, params, policy, run, res = null, matLevel = 4) {
  const key = JSON.stringify([uid, matLevel, params, policy]);
  const join = (rec) => {
    if (!res || typeof res.once !== 'function') { rec.open++; return; } // a caller without a socket never cancels
    rec.open++;
    res.once('close', () => {
      if (res.writableEnded) return;
      rec.open--;
      if (rec.open <= 0 && !rec.controller.signal.aborted) rec.controller.abort();
    });
  };
  const existing = userPlayInflight.get(key);
  if (existing) {
    const rec = userPlayCallers.get(key);
    if (rec) join(rec);
    return existing;
  }
  const rec = { open: 0, controller: new AbortController() };
  userPlayCallers.set(key, rec);
  join(rec);
  const p = Promise.resolve().then(() => run(rec.controller.signal)).finally(() => {
    if (userPlayInflight.get(key) === p) userPlayInflight.delete(key);
    if (userPlayCallers.get(key) === rec) userPlayCallers.delete(key);
  });
  userPlayInflight.set(key, p);
  return p;
}
function trimUserMounts(uid, keepId = null, limit = USER_MOUNT_CAP) {
  if (!uid) return [];
  const now = Date.now();
  const protectedIds = sessionProtectedMountIds(now);
  const owned = [...mounts.values()]
    .filter((vf) => vf && vf._ownerUid === uid && vf.id !== keepId);
  const removable = owned
    .filter((vf) => !protectedIds.has(vf.id) && !mountHasActivePlayback(vf, now))
    .sort((a, b) => ((a._touched || a.mountedAt || 0) - (b._touched || b.mountedAt || 0)));
  const evicted = [];
  let existing = owned.length;
  while (existing >= limit) {
    const vf = removable.shift();
    if (!vf) break;
    forgetPreparedMount(vf);
    releaseMountResources(vf);
    mounts.delete(vf.id);
    evicted.push(vf.id);
    existing--;
  }
  for (const [url, id] of pipeline.mountByUrl) if (evicted.includes(id)) pipeline.mountByUrl.delete(url);
  if (evicted.length) pipeline.rebalancePreparedWindows();
  return evicted;
}
// Client capability claims (canPlayType results sent with the play request). Hardware that
// decodes the source natively gets TRUE direct play — no server remux/transcode at all.
// The Windows app plays through libmpv, which decodes every audio codec (TrueHD, DTS-HD, AC3, EAC3).
function nativeDecodesAllAudio(caps) {
  return !!(caps && caps.native && caps.source === 'libmpv');
}
function parseCaps(raw) {
  const caps = {};
  for (const k of ['mkv', 'mp4', 'h264', 'hevc', 'dovi', 'av1', 'vp9', 'mpeg2', 'aac', 'ac3', 'eac3', 'eac3Joc', 'dts', 'dtsHd', 'truehd', 'passthrough', 'native', 'lowPower']) {
    caps[k] = !!(raw && raw[k]);
  }
  if (raw && raw.source) caps.source = String(raw.source).slice(0, 64);
  if (raw && raw.model) caps.model = String(raw.model).slice(0, 64);
  if (raw && raw.manufacturer) caps.manufacturer = String(raw.manufacturer).slice(0, 64);
  if (raw && raw.brand) caps.brand = String(raw.brand).slice(0, 64);
  if (raw && raw.device) caps.device = String(raw.device).slice(0, 64);
  if (raw && raw.deviceClass) caps.deviceClass = String(raw.deviceClass).slice(0, 64);
  if (raw && raw.audioOutput) caps.audioOutput = String(raw.audioOutput).slice(0, 64);
  if (raw && Number.isFinite(Number(raw.ramMb))) caps.ramMb = Math.max(0, Math.min(262144, Math.round(Number(raw.ramMb))));
  return caps;
}
function parseCapsQuery(raw) {
  if (!raw) return {};
  try {
    return JSON.parse(String(raw).slice(0, 4096));
  } catch {
    return {};
  }
}
function budgetAndroidTvCaps(caps = {}) {
  const text = [caps.manufacturer, caps.brand, caps.model, caps.device, caps.deviceClass].filter(Boolean).join(' ').toLowerCase();
  return !!(caps.lowPower || /(^|\s)(onn|walmart)(\s|$|[._-])/i.test(text)
    || /budget-android-tv/i.test(text)
    || (caps.native && caps.ramMb > 0 && caps.ramMb <= 4096 && !/shield|nvidia/i.test(text)));
}
function parseResolutionRank(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 && n <= 4 ? n : null;
}
function parseLanguageCode(raw) {
  const s = String(raw || '').trim().toLowerCase().replace(/[^a-z]/g, '').slice(0, 3);
  return /^[a-z]{2,3}$/.test(s) ? s : null;
}
function parseCatalogYear(raw) {
  const n = parseInt(raw, 10);
  return Number.isInteger(n) && n >= 1900 && n <= 2100 ? n : null;
}

// Play/Sources identity: catalog q stays the verifier. originalTitle/aka names are extra
// indexer queries only — they cannot make Mutiny on the Bounty play for Mutiny 2026.
function releaseEpisodeOf(src) {
  const r = src && Array.isArray(src.releaseEpisodes) ? src.releaseEpisodes : null;
  return r && r.length && Number.isInteger(Number(r[0])) ? Number(r[0]) : undefined;
}
function releaseEpisodeToOf(src) {
  const r = src && Array.isArray(src.releaseEpisodes) ? src.releaseEpisodes : null;
  return r && r.length > 1 && Number.isInteger(Number(r[r.length - 1])) ? Number(r[r.length - 1]) : undefined;
}
// Subtitle sites number episodes like the files, not like TMDB (brief 131): The Office TMDB S07E21
// "Goodbye, Michael" plays the file S07E22, and the subtitles named S07E21 are "Michael's Last
// Dundies". When Play searched another number than the card's (the air-order translation, or the
// release-title hop that sets candidate.releaseEpisode), the mount remembers the number of the file
// that plays, so the subtitle search, ranking and release match use it. Null for every other play,
// which keeps today's subtitle path exactly. The file's own name has the last word: a file numbered
// like the card keeps the card's number.
function subtitleEpisodeFor(src, candidate, fileName) {
  const s = parseInt(src && src.season, 10);
  const tmdbEp = parseInt(src && src.ep, 10);
  if (!Number.isInteger(s) || s < 0 || !Number.isInteger(tmdbEp) || tmdbEp <= 0) return null;
  const found = candidate && candidate.releaseEpisode;
  const ep = found && Number(found.s) === s && Number.isInteger(Number(found.e)) && Number(found.e) > 0
    ? Number(found.e) : releaseEpisodeOf(src);
  if (!Number.isInteger(ep) || ep <= 0 || ep === tmdbEp) return null;
  const covered = new Set();
  const re = /\bs(\d{1,2})[ ._-]?e(\d{1,3})((?:[ ._-]?-?[ ._-]?e\d{1,3})*)/gi;
  let m;
  while ((m = re.exec(String(fileName || '')))) {
    if (Number(m[1]) !== s) continue;
    const nums = [Number(m[2]), ...(m[3].match(/\d{1,3}/g) || []).map(Number)];
    const lo = Math.min(...nums), hi = Math.max(...nums);
    for (let n = lo; n <= hi && n - lo < 10; n++) covered.add(n);
  }
  if (covered.size && !covered.has(ep)) return null;
  return { season: s, tmdbEp, ep };
}
// The subtitle episode number for a request about the card's (TMDB) season/episode on this mount.
function subtitleEpisodeNumber(vf, season, ep) {
  const t = vf && vf._subEpisode;
  return t && t.season === parseInt(season, 10) && t.tmdbEp === parseInt(ep, 10) ? t.ep : ep;
}
function playSearchParams(src = {}) {
  const aliases = [];
  const addAlias = (v) => {
    const s = String(v || '').trim();
    if (!s) return;
    if (aliases.some((a) => a.toLowerCase() === s.toLowerCase())) return;
    aliases.push(s);
  };
  addAlias(src.originalTitle);
  const raw = src.aliases;
  if (Array.isArray(raw)) raw.forEach(addAlias);
  else if (raw != null && String(raw).trim()) String(raw).split('|').forEach(addAlias);
  return {
    q: src.q,
    imdbid: src.imdbid || undefined,
    ...(src.tmdbId ? { tmdbId: src.tmdbId } : {}),
    tvdbid: src.tvdbid || undefined,
    season: src.season,
    // TMDB and release numbering differ for this show (catalogFactsFor): the indexer and the
    // verifier get the release number; a TMDB two-parter spans two (epTo). The card and watch keys
    // keep the TMDB number from the request body; subtitles use the file's (subtitleEpisodeFor).
    ep: releaseEpisodeOf(src) || src.ep,
    epTo: releaseEpisodeToOf(src),
    ...(src.mediaType ? { mediaType: src.mediaType } : {}),
    ...(src.isAnime ? { isAnime: true } : {}),
    aliases: aliases.length ? aliases : undefined,
  };
}
// A detail page restored from a link/reload (and the Continue Watching card) knows the TMDB id
// but not the year yet, so Sources/Play went out as `q=Mayday` with no year and the verifier
// accepted every "Mayday" (2021 film, S26 of the TV show). Fill the year from the proxy-cached
// TMDB title when the client did not send one. Fails open (no year) on any TMDB trouble.
//
// The same lookup also gives the verifier two facts the release NAME cannot: which TMDB
// alternative titles start with the catalog title (Dune: Part One, F1: The Movie, Star Wars:
// Episode IV - A New Hope — real copies the plain title rejected on the structural boundary), and
// which OTHER films share the exact title (Nosferatu 1922/1979/2023 next to 2024) so the ±1-year
// drift tolerance and year-less names cannot pick the wrong film. Movies only; per-process memo
// on top of the 24h proxy cache so Play pays nothing after the detail page warmed it.
const CATALOG_FACT_REGIONS = new Set(['US', 'GB', 'CA', 'AU', 'IE', 'NZ']);
// Scene country tag for a TMDB origin. GB is "UK" in release names (The.Office.UK).
// Only the tags the verifier treats as a different show. A French film stays untagged.
function sceneCountryFromTmdb(codes) {
  const list = Array.isArray(codes) ? codes : (codes ? [codes] : []);
  const found = [];
  for (const raw of list) {
    const c = String((raw && raw.iso_3166_1) || raw || '').toUpperCase();
    if (/^[A-Z]{2}$/.test(c)) found.push(c);
  }
  // A co-production that includes the US (The Italian Job 2003) stays the US cut.
  if (found.includes('US')) return 'us';
  if (found.includes('GB') || found.includes('UK')) return 'uk';
  if (found.includes('AU')) return 'au';
  if (found.includes('NZ')) return 'nz';
  if (found.includes('CA')) return 'ca';
  if (found.length) return 'other';
  return '';
}
const catalogFactsCache = new Map();
const catalogFactsInflight = new Map();
const normFactTitle = (s) => pipelineFoldDiacritics(String(s || '')).toLowerCase().replace(/['’`]/g, '').replace(/&/g, ' and ')
  .replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter((w) => w && !['the', 'a', 'an'].includes(w)).join(' ');
function earliestMovieReleaseDate(d) {
  if (!d || typeof d !== 'object') return '';
  let earliest = '';
  const consider = (raw) => {
    const iso = String(raw || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return;
    if (!earliest || iso < earliest) earliest = iso;
  };
  consider(d.release_date);
  const countries = (d.release_dates && Array.isArray(d.release_dates.results)) ? d.release_dates.results : [];
  for (const country of countries) {
    for (const entry of (country && Array.isArray(country.release_dates)) ? country.release_dates : []) {
      const t = Number(entry && entry.type);
      if (t >= 1 && t <= 6) consider(entry.release_date);
    }
  }
  return earliest;
}
function isMovieUnreleased(facts, mediaType = 'movie', nowMs = Date.now()) {
  if (!facts || typeof facts !== 'object') return false;
  if (mediaType === 'tv' || mediaType === 'episode' || mediaType === 'series') return false;
  const earliest = String(facts.earliestReleaseDate || '').slice(0, 10);
  const status = String(facts.tmdbStatus || '').trim();
  const cutoff = new Date(nowMs + 86400000).toISOString().slice(0, 10); // +1d early timezone margin
  if (/^\d{4}-\d{2}-\d{2}$/.test(earliest) && earliest > cutoff) return true;
  if (/^(Planned|In Production|Post Production|Rumored)$/i.test(status) && (!earliest || earliest > cutoff)) return true;
  return false;
}
function guardUnreleasedPrepare(ctx, body) {
  if (!isMovieUnreleased(body, body.mediaType) || body.pick || body.pickKey) return false;
  send(ctx.res, 200, { ok: true, prepared: false, unreleased: true, releaseDate: body.earliestReleaseDate || '' });
  return true;
}
function normalizeCatalogMediaType(mediaType, season, ep) {
  const m = String(mediaType || '').trim().toLowerCase();
  if (m === 'tv' || m === 'episode' || m === 'series' || m === 'show') return 'tv';
  if (m === 'movie' || m === 'film') return 'movie';
  const s = parseInt(season, 10), e = parseInt(ep, 10);
  if (Number.isInteger(s) && s >= 0 && Number.isInteger(e) && e > 0) return 'tv';
  return 'movie';
}
async function catalogFactsFor(year, tmdbId, mediaType, season, ep) {
  const out = { year: parseCatalogYear(year) ? year : undefined, akaTitles: [], otherYears: [], articleSiblings: [], episodeTitle: '', otherEpisodeTitles: [], runtimeMin: 0, originCountry: '', earliestReleaseDate: '', tmdbStatus: '' };
  const id = parseInt(tmdbId, 10);
  if (!id || !settings.get().tmdbKey) return out;
  const type = normalizeCatalogMediaType(mediaType, season, ep);
  const key = `${type}:${id}`;
  const s = parseInt(season, 10), e = parseInt(ep, 10);
  const wantEpisode = type === 'tv' && Number.isInteger(s) && s >= 0 && Number.isInteger(e) && e > 0;
  const seasonKey = `${key}:season-names:${s}`;
  const orderKey = `${key}:release-order:${s}`;
  const orderMissKey = `${orderKey}:retry-at`;

  const loadBase = async () => {
    let facts = catalogFactsCache.get(key);
    if (facts) return facts;
    let p = catalogFactsInflight.get(key);
    if (!p) {
      p = (async () => {
        const next = { year: null, akaTitles: [], otherYears: [], articleSiblings: [], runtimeMin: 0, originCountry: '', earliestReleaseDate: '', tmdbStatus: '' };
        let ok = false;
        try {
          const d = await tmdb.get(`/${type}/${id}?append_to_response=${type === 'movie' ? 'alternative_titles,release_dates' : 'external_ids'}`);
          if (d) ok = true;
          next.year = parseCatalogYear(String((d && (d.release_date || d.first_air_date)) || '').slice(0, 4));
          if (d) {
            next.originCountry = sceneCountryFromTmdb(type === 'tv' ? d.origin_country : d.production_countries);
            next.isAnime = !!(Array.isArray(d.genres) && d.genres.some((g) => g && Number(g.id) === 16));
            if (type === 'movie') {
              next.tmdbStatus = String(d.status || '').trim();
              next.earliestReleaseDate = earliestMovieReleaseDate(d);
            }
            const imdbRaw = type === 'movie' ? d.imdb_id : (d.external_ids && d.external_ids.imdb_id);
            if (imdbRaw && /^tt\d+$/i.test(String(imdbRaw).trim())) next.imdbid = String(imdbRaw).trim();
            const tvdbRaw = d.external_ids && d.external_ids.tvdb_id;
            if (tvdbRaw && /^\d+$/.test(String(tvdbRaw).trim())) next.tvdbid = String(tvdbRaw).trim();
          }
          // Film runtime feeds the post-probe "is this even the same film" check (runtimeMismatch).
          if (type === 'movie' && d && Number.isFinite(Number(d.runtime)) && Number(d.runtime) > 0) next.runtimeMin = Number(d.runtime);
          if (type === 'tv' && d && next.year) {
            // Same-name SHOWS at the neighbouring first-air year: Utopia (UK, 2013) vs Utopia (AU
            // sitcom, 2014) vs Utopia (US, 2020). The ±1 remake-year slack let the AU show play on
            // the UK page. Plain search plus the two neighbouring years, like films.
            const main = normFactTitle(d.name);
            const queries = [
              `/search/tv?query=${encodeURIComponent(d.name)}`,
              `/search/tv?query=${encodeURIComponent(main || d.name)}&first_air_date_year=${next.year - 1}`,
              `/search/tv?query=${encodeURIComponent(main || d.name)}&first_air_date_year=${next.year + 1}`,
            ];
            const flip = articleFlipQuery(d.name);
            if (flip) queries.push(`/search/tv?query=${encodeURIComponent(flip)}`);
            const pages = await Promise.all(queries.map((q) => tmdb.get(q).catch(() => null)));
            const selfVotes = Number(d.vote_count) || 0;
            let hasDominantSibling = false;
            for (const pg of pages) {
              for (const r of (pg && pg.results) || []) {
                if (!r || Number(r.id) === id) continue;
                const y = parseCatalogYear(String(r.first_air_date || '').slice(0, 4));
                if (!y || y === next.year) continue;
                if (normFactTitle(r.name) === main || normFactTitle(r.original_name) === main) {
                  next.otherYears.push(y);
                  const rCountries = Array.isArray(r.origin_country) ? r.origin_country.map((c) => String(c || '').toUpperCase()) : [];
                  const rVotes = Number(r.vote_count) || 0;
                  if (rCountries.includes('US') || rCountries.includes('GB') || rVotes >= Math.max(50, selfVotes * 0.15)) {
                    hasDominantSibling = true;
                  }
                }
              }
            }
            next.otherYears = [...new Set(next.otherYears)];
            next.hasDominantSibling = next.otherYears.length ? hasDominantSibling : false;
            // "The Runner" the show must not play "Runner" the show when both exist in the same year.
            for (const pg of pages) {
              for (const art of collectArticleSiblings(d.name, next.year, pg && pg.results, id, { dateKey: 'first_air_date', titleKey: 'name', originalKey: 'original_name' })) {
                if (!next.articleSiblings.includes(art)) next.articleSiblings.push(art);
              }
            }
          }
          if (type === 'movie' && d) {
            const main = normFactTitle(d.title);
            const orig = normFactTitle(d.original_title);
            const alts = ((d.alternative_titles && d.alternative_titles.titles) || [])
              .filter((t) => t && t.title && CATALOG_FACT_REGIONS.has(String(t.iso_3166_1 || '').toUpperCase()))
              .map((t) => String(t.title).trim())
              .filter((t) => {
                const n = normFactTitle(t);
                if (!n || n === main || n === orig) return false;
                if (/\b(19|20)\d{2}\b|\b3d\b/i.test(t)) return false;
                return n.startsWith(main + ' ') || (orig && n.startsWith(orig + ' '));
              });
            const seen = new Set();
            for (const t of alts) { const n = normFactTitle(t); if (!seen.has(n)) { seen.add(n); next.akaTitles.push(t); } if (next.akaTitles.length >= 6) break; }
            if (main && next.year) {
              // Plain search plus the two neighbouring years on the CORE title: TMDB's plain
              // "The Odyssey" page never surfaced the 2025 film "Odyssey", which is exactly the
              // ±1-drift neighbour the verifier must know about. Three cached calls per title.
              const queries = [
                `/search/movie?query=${encodeURIComponent(d.title)}`,
                `/search/movie?query=${encodeURIComponent(main)}&year=${next.year - 1}`,
                `/search/movie?query=${encodeURIComponent(main)}&year=${next.year + 1}`,
              ];
              const flip = articleFlipQuery(d.title);
              if (flip) queries.push(`/search/movie?query=${encodeURIComponent(flip)}`);
              const pages = await Promise.all(queries.map((q) => tmdb.get(q).catch(() => null)));
              for (const pg of pages) {
                for (const r of (pg && pg.results) || []) {
                  if (!r || Number(r.id) === id) continue;
                  const y = parseCatalogYear(String(r.release_date || '').slice(0, 4));
                  if (!y || y === next.year) continue;
                  if (normFactTitle(r.title) === main || normFactTitle(r.original_title) === main) next.otherYears.push(y);
                }
              }
              next.otherYears = [...new Set(next.otherYears)];
              // Runner (2026) must not play The.Runner.2026 when that other film exists the same year.
              for (const pg of pages) {
                for (const art of collectArticleSiblings(d.title, next.year, pg && pg.results, id, { dateKey: 'release_date', titleKey: 'title', originalKey: 'original_title' })) {
                  if (!next.articleSiblings.includes(art)) next.articleSiblings.push(art);
                }
              }
            }
          }
        } catch {}
        if (ok) {
          if (catalogFactsCache.size > 5000) catalogFactsCache.clear();
          catalogFactsCache.set(key, next);
        }
        return next;
      })().finally(() => {
        if (catalogFactsInflight.get(key) === p) catalogFactsInflight.delete(key);
      });
      catalogFactsInflight.set(key, p);
    }
    return p;
  };
  const catalogFactsSet = (k, v) => {
    if (catalogFactsCache.size > 5000) catalogFactsCache.clear();
    catalogFactsCache.set(k, v);
  };

  const loadSeason = async () => {
    if (!wantEpisode) return;
    if (catalogFactsCache.has(seasonKey) && (catalogFactsCache.has(orderKey) || (catalogFactsCache.get(orderMissKey) > Date.now()))) return;
    let p = catalogFactsInflight.get(seasonKey);
    if (!p) {
      p = (async () => {
        // The season list and the show's episode groups load side by side (both cached per show), so
        // the release-order check adds no wait in front of Play.
        const [seasonDoc, groupList] = await Promise.all([
          tmdb.get(`/tv/${id}/season/${s}`).catch(() => null),
          tmdb.get(`/tv/${id}/episode_groups`).catch(() => null),
        ]);
        if (seasonDoc) {
          const rows = (seasonDoc.episodes || []).map((row) => ({
            n: Number(row && row.episode_number),
            name: String(row && row.name || '').trim(),
            runtime: Number(row && row.runtime) || 0,
          })).filter((row) => Number.isInteger(row.n) && row.n > 0);
          catalogFactsSet(seasonKey, rows);
        }
        const order = await releaseOrderFor(id, s, seasonDoc, groupList);
        // A TMDB miss is asked again, but not on every Play while TMDB is down (10 minutes).
        if (order !== undefined) catalogFactsSet(orderKey, order);
        else catalogFactsSet(orderMissKey, Date.now() + 10 * 60 * 1000);
      })().finally(() => {
        if (catalogFactsInflight.get(seasonKey) === p) catalogFactsInflight.delete(seasonKey);
      });
      catalogFactsInflight.set(seasonKey, p);
    }
    await p;
  };

  // Run show/movie facts AND season episode-order facts in parallel (saves a full TMDB RTT on cold TV Play).
  const [facts] = await Promise.all([loadBase(), loadSeason()]);
  if (!out.year && facts.year) out.year = facts.year;
  if (facts.imdbid) out.imdbid = facts.imdbid;
  if (facts.tvdbid) out.tvdbid = facts.tvdbid;
  out.akaTitles = facts.akaTitles;
  out.otherYears = facts.otherYears;
  out.originCountry = facts.originCountry || '';
  if (facts.isAnime) out.isAnime = true;
  if (typeof facts.hasDominantSibling === 'boolean') out.hasDominantSibling = facts.hasDominantSibling;
  out.articleSiblings = facts.articleSiblings || [];
  out.runtimeMin = facts.runtimeMin || 0;
  // Episodes: only TMDB's PER-EPISODE runtime is trusted for the probe check (a show-level
  // average would flag every 80-minute pilot). Read names and runtime from /season/S first
  // to avoid an extra serial /episode/E round-trip on cold Play.
  if (wantEpisode) {
    const rows = catalogFactsCache.get(seasonKey) || [];
    const mine = rows.find((row) => row.n === e);
    out.episodeTitle = (mine && mine.name) || '';
    out.otherEpisodeTitles = rows.filter((row) => row.n !== e && row.name).map((row) => row.name).slice(0, 40);
    out.seasonEpisodes = rows.filter((row) => row.name).slice(0, 80);
    const ekey = `${key}:s${s}e${e}`;
    if (mine && mine.runtime > 0) {
      catalogFactsSet(ekey, { runtimeMin: mine.runtime });
      out.runtimeMin = mine.runtime;
    } else {
      if (!catalogFactsCache.has(ekey)) {
        let rt = 0;
        let epOk = false;
        try { const epd = await tmdb.get(`/tv/${id}/season/${s}/episode/${e}`); if (epd) { epOk = true; rt = Number(epd.runtime) || 0; } } catch {}
        if (epOk) catalogFactsSet(ekey, { runtimeMin: rt });
        else return { ...out, runtimeMin: rt };
      }
      out.runtimeMin = (catalogFactsCache.get(ekey) || {}).runtimeMin || 0;
    }
    // TMDB and release numbering differ for this show (brief 127): search the release number(s).
    // A TMDB episode that merges a two-part hour-long maps to two release numbers; its runtime is the
    // whole hour, so a Part 1 file would wrongly fail the runtime check — that check is skipped then.
    const order = catalogFactsCache.get(orderKey);
    const slots = order && order[e];
    if (Array.isArray(slots) && slots.length && (slots.length !== 1 || slots[0] !== e)) {
      out.releaseEpisodes = slots.slice();
      if (slots.length > 1) out.runtimeMin = 0;
    }
  }
  return out;
}
// TMDB S/E → release S/E for one season, from the show's "Original air date" episode group
// (episode-order.js). Returns { [tmdbEpisode]: [releaseEpisode, ...] } or null when the show has no
// such group or it shows no difference (then Play searches TMDB numbers as before). undefined when
// TMDB did not answer: that is not remembered, so the next Play asks again.
async function releaseOrderFor(id, s, seasonDoc, groupList) {
  if (!groupList || !seasonDoc || !Array.isArray(seasonDoc.episodes)) return undefined;
  const groupId = episodeOrder.pickAirOrderGroup(groupList);
  if (!groupId) return null;
  let group;
  try { group = await tmdb.get(`/tv/episode_group/${groupId}`); } catch { return undefined; }
  const map = episodeOrder.releaseNumbering(seasonDoc.episodes, group, s);
  if (!map) return null;
  const out = {};
  for (const [e, slots] of map) out[e] = slots;
  return out;
}

// After the track probe lands: does the file's duration fit the catalog film? Three "The Odyssey"
// films share 2026 and the indexer rows carry no IMDb tag, so the 86-minute knock-off mounted on
// Nolan's (173 min) page and even saved its progress there. Name and year cannot tell them apart;
// the probed runtime can. Movies with a known runtime only; the result is remembered per title
// (pipeline.recordRuntimeMismatch) so Auto never picks that release for this title again, and the
// mount carries it so the player can say so. No mid-playback switch: for a title whose every copy
// is the wrong film, flipping through them would be worse than one clear message.
function noteRuntimeCheck(vf) {
  const rc = vf && vf._runtimeCheck;
  const dur = vf && vf._tracks && Number(vf._tracks.duration);
  if (!rc || rc.done || !Number.isFinite(dur) || dur <= 0) return null;
  rc.done = true;
  const mismatch = pipelineRuntimeMismatch(dur, rc.runtimeMin);
  if (!mismatch) return null;
  vf._runtimeMismatch = { ...mismatch, title: rc.title || '' };
  vf._tracks.runtimeMismatch = vf._runtimeMismatch;
  pipeline.recordRuntimeMismatch(rc.candidate, rc.tmdbId, mismatch);
  console.log(`[play] runtime mismatch: "${String(rc.candidate && rc.candidate.name || vf.name).slice(0, 90)}" runs ${mismatch.fileMin} min, ${rc.title || 'tmdb:' + rc.tmdbId} runs ${mismatch.titleMin} min — remembered as a different film for this title`);
  return vf._runtimeMismatch;
}
function armRuntimeCheck(vf, policy, candidate, body) {
  if (!vf || !policy || !candidate) return;
  const runtimeMin = Number(policy.wantedRuntimeMin) || 0;
  const tmdbId = parseInt(policy.catalogTmdbId, 10);
  // Films use the TMDB film runtime; episodes only run when TMDB knows THIS episode's runtime
  // (catalogFactsFor) — Utopia (AU sitcom, 26 min) played as Utopia (UK thriller, 50 min).
  if (!runtimeMin || !tmdbId || !(policy.mediaType === 'movie' || policy.mediaType === 'tv')) return;
  vf._runtimeCheck = { runtimeMin, tmdbId, title: String((body && body.q) || '').replace(/\s+(19|20)\d{2}$/, ''), candidate: { nzbUrl: candidate.nzbUrl, name: candidate.name }, done: false };
  if (vf._tracks) noteRuntimeCheck(vf); // probe already landed (prepared mount reused)
}
function playbackPolicyFor(user, { maxResolutionRank, preferResolutionRank, originalLanguage, preferredAudioLanguage, year, mediaType, akaTitles, otherYears, originCountry, articleSiblings, episodeTitle, otherEpisodeTitles, runtimeMin, tmdbId, season, ep, seasonEpisodes, releaseEpisodes, caps: rawCaps } = {}) {
  const hasDominantSibling = arguments[1] && arguments[1].hasDominantSibling;
  let policy = { ...user.policy, ...sizeCaps(), ...scoringPrefs() };
  // The admin's cap, kept apart from the per-play and per-device limits that narrow maxResolutionRank.
  // Those can be widened or overridden by a tap. This one cannot.
  policy.adminMaxResolutionRank = Number.isInteger(user.policy && user.policy.maxResolutionRank) ? user.policy.maxResolutionRank : 4;
  if (Array.isArray(akaTitles) && akaTitles.length) policy.akaTitles = akaTitles.slice(0, 6).map(String);
  if (Array.isArray(otherYears) && otherYears.length) policy.otherYears = otherYears.map(Number).filter((y) => Number.isInteger(y));
  if (originCountry === 'us' || originCountry === 'uk' || originCountry === 'au' || originCountry === 'nz' || originCountry === 'ca' || originCountry === 'other') {
    policy.originCountry = originCountry;
  }
  if (typeof hasDominantSibling === 'boolean') policy.hasDominantSibling = hasDominantSibling;
  if (Array.isArray(articleSiblings) && articleSiblings.length) {
    policy.articleSiblings = articleSiblings.map((a) => String(a || '').toLowerCase()).filter((a) => a === 'the' || a === 'a' || a === 'an').slice(0, 3);
  }
  if (episodeTitle) policy.episodeTitle = String(episodeTitle).slice(0, 120);
  if (Array.isArray(otherEpisodeTitles) && otherEpisodeTitles.length) {
    policy.otherEpisodeTitles = otherEpisodeTitles.map((t) => String(t || '')).filter(Boolean).slice(0, 40);
  }
  // The TMDB episode the viewer chose and its season list, so a release that names a different
  // episode is told apart even when TMDB and release numbering differ (brief 127).
  if (mediaType || (season != null && ep != null)) mediaType = normalizeCatalogMediaType(mediaType, season, ep);
  const tmdbS = parseInt(season, 10), tmdbE = parseInt(ep, 10);
  if (mediaType === 'tv' && Number.isInteger(tmdbS) && tmdbS >= 0 && Number.isInteger(tmdbE) && tmdbE > 0) {
    policy.tmdbEpisode = { s: tmdbS, e: tmdbE };
    if (Array.isArray(seasonEpisodes) && seasonEpisodes.length) {
      policy.seasonEpisodes = seasonEpisodes.filter((r) => r && Number.isInteger(Number(r.n)) && r.name).map((r) => ({ n: Number(r.n), name: String(r.name).slice(0, 120) })).slice(0, 80);
    }
    if (Array.isArray(releaseEpisodes) && releaseEpisodes.length) policy.releaseEpisodes = releaseEpisodes.map(Number).filter(Number.isInteger);
  }
  // Catalog identity for title-scoped verdicts (wrong-runtime) and the film runtime for the probe check.
  if (parseInt(tmdbId, 10) > 0) policy.catalogTmdbId = parseInt(tmdbId, 10);
  if (Number(runtimeMin) > 0) policy.wantedRuntimeMin = Number(runtimeMin);
  // Catalog media type lets the title verifier reject SxxEyy releases for a film even when the
  // request carries no year (see catalogYearFor). Anything but the two known values is ignored.
  if (mediaType === 'movie' || mediaType === 'tv') policy.mediaType = mediaType;
  const caps = parseCaps(rawCaps || {});
  const maxRank = parseResolutionRank(maxResolutionRank);
  if (maxRank !== null) {
    policy = { ...policy, maxResolutionRank: Math.min(user.policy.maxResolutionRank ?? 4, maxRank) };
  }
  const preferRank = parseResolutionRank(preferResolutionRank);
  if (preferRank !== null && preferRank <= (policy.maxResolutionRank ?? 4)) {
    policy = { ...policy, preferResolutionRank: preferRank };
    if (preferRank === 4) policy.exactResolutionRank = 4;
  }
  const original = parseLanguageCode(originalLanguage);
  const preferredAudio = parseLanguageCode(preferredAudioLanguage);
  if (original) policy.originalLanguage = original;
  policy.preferredAudioLanguage = preferredAudio || 'en';
  const wantedYear = parseCatalogYear(year);
  if (wantedYear) policy.wantedYear = wantedYear;
  if (caps.native) {
    policy.deviceCaps = caps;
    policy.dolbyVision = !!caps.dovi;
    // Whether the device can HARDWARE-decode AV1 (caps.av1 = nativeDecoderAvailable("video/av01")).
    // A Shield-class TX1 has none, so an AV1 4K source there is a software decode that stutters and
    // "falls back" — exactly the few-titles buffering the owner hit. Scoring de-ranks AV1 hard when
    // this is false so a decodable HEVC source wins, while AV1 stays a last-resort manual pick.
    policy.av1Hardware = caps.av1 !== false;
    policy.audioPassthrough = !!caps.passthrough;
    policy.audioTrueHd = !!caps.truehd;
    policy.audioEac3 = !!caps.eac3;
    policy.audioEac3Joc = !!caps.eac3Joc;
    policy.audioDts = !!caps.dts;
    policy.audioDtsHd = !!caps.dtsHd;
    policy.audioDecodesLossless = nativeDecodesAllAudio(caps);
  } else if (rawCaps && typeof rawCaps === 'object' && rawCaps.hevc === false) {
    // A browser that said it cannot decode HEVC can still get one through a video-copy remux
    // and play sound over a black picture. Scoring de-ranks HEVC for it (a penalty, not a
    // filter: canPlayType can under-report). Read the RAW claim: parseCaps turns a missing key
    // into false, and callers that send no caps (Jellyfin and others) must stay unchanged.
    policy.browserHevc = false;
  }
  if (budgetAndroidTvCaps(caps)) {
    // Onn/low-memory TV boxes can decode 4K, but huge remux + HD audio is where playback
    // becomes fragile. Prefer WEB-sized UHD sources; Sources still exposes larger files.
    policy.lowPowerDevice = true;
    policy.deviceClass = caps.deviceClass || 'budget-android-tv';
    const target = (policy.preferResolutionRank ?? policy.maxResolutionRank ?? 4) >= 4 ? 10 : 6;
    policy.sizePreferenceGB = policy.sizePreferenceGB ? Math.min(policy.sizePreferenceGB, target) : target;
    // No HEVC decode and no GPU encoder → a 4K pick remux-spins or CPU-melts. Auto-play
    // stays at 1080 unless the user explicitly tapped 4K (preferResolutionRank 4).
    if (!caps.hevc && !canTranscode4k() && preferRank !== 4) {
      policy.maxResolutionRank = Math.min(policy.maxResolutionRank ?? 4, 3);
    }
  }
  return policy;
}
function showCamSources() {
  return !camScoringEnabled(scoringPrefs().customScoring);
}
function visibleSourceDrawerCandidates(candidates) {
  return sourceDrawerCandidates(candidates, { hideCam: !showCamSources() });
}
function playEpisodePart(body, playParams, candidate) {
  if (!body || normalizeCatalogMediaType(body.mediaType, body.season, body.ep) !== 'tv' || !candidate) return undefined;
  const e = (candidate.releaseEpisode && candidate.releaseEpisode.e) || Number(playParams && playParams.ep);
  return episodeOrder.episodePartOf(candidate.name, playParams && playParams.season, e) || undefined;
}
function mountPayload(vf, uid, extra = {}) {
  const st = auth.streamToken(uid, vf.id);
  const ownerUser = uid ? auth.getUser(uid) : null;
  const userAllowsTranscode = !(ownerUser && ownerUser.policy && ownerUser.policy.allowTranscode === false);
  const sourceKind = vf.sourceKind || (vf._local ? 'local' : 'usenet');
  const provider = vf.provider || null;
  const sourceLabel = vf._local
    ? 'Local'
    : (sourceKind === 'debrid'
        ? (provider ? `Debrid · ${debridLabel(provider)}` : 'Debrid')
        : 'Usenet');
  return {
    id: vf.id, name: vf.name, size: vf.size, segments: vf.segmentCount,
    container: vf.container, method: vf.method, streamable: vf.streamable, tags: vf.tags,
    sourceKind, provider, sourceLabel,
    streamUrl: `/api/stream/${vf.id}?t=${st}`,
    remuxUrl: detectFfmpeg() ? `/api/remux/${vf.id}?t=${st}` : null,
    // HLS is the iOS-Safari playback path: Safari's <video> refuses the non-rangeable 200 remux/transcode
    // pipe, but plays HLS natively (each fMP4 segment is a rangeable file). The web player uses this only
    // for iOS (iosWebkitVideo()); every other client sticks to direct/remux/transcode.
    hlsUrl: detectFfmpeg() ? `/api/hls/${vf.id}?t=${st}` : null,
    transcodeUrl: (videoTranscodeEnabled() && userAllowsTranscode && detectEncoder() && (!/\b(2160p|4k|uhd)\b/i.test(String(vf.name || '')) || canTranscode4k()))
      ? `/api/transcode/${vf.id}?t=${st}` : null,
    encoder: detectEncoder() ? detectEncoder().kind : null,
    encoderHardware: encoderIsHardware(),
    tracksUrl: `/api/tracks/${vf.id}`,
    subtitleBase: `/api/subtitle/${vf.id}`, // + /<n>?t=<stream token>
    thumbBase: `/api/thumb/${vf.id}`, // + ?t=<stream token>&at=<seconds> — scrub preview JPEGs
    // Multi-file audiobook: the ordered audio tracks (chapters) + the base URL to stream any track by
    // index ( `${audioBase}/<index>?t=<streamToken>` ). Absent for single-file (M4B) mounts.
    audioFiles: Array.isArray(vf.audioFiles) ? vf.audioFiles.map((t) => ({ index: t.index, name: t.name, size: t.size })) : undefined,
    audioBase: Array.isArray(vf.audioFiles) ? `/api/audio/${vf.id}` : undefined,
    streamToken: st,
    playback: decidePlayback(vf.name, vf._caps || {}),
    ...extra,
  };
}
// Event-loop health. The thread that decodes yEnc also writes video bytes to every player, so a
// busy loop shows up as buffering with idle usenet lines. Sampled every 30s; the last window is
// what Status shows, and a slow window during playback is logged once per window.
const { monitorEventLoopDelay, performance: loopPerf } = require('perf_hooks');
const LOOP_WINDOW_MS = 30000;
const LOOP_WARN_P99_MS = 100;
const loopDelay = monitorEventLoopDelay({ resolution: 10 }); // readings include up to ~resolution of timer slack
loopDelay.enable();
let loopEluMark = loopPerf.eventLoopUtilization();
let lastLoopHealth = { p50Ms: 0, p99Ms: 0, maxMs: 0, utilization: 0, windowMs: 0, at: 0 };
function sampleLoopHealth() {
  const elu = loopPerf.eventLoopUtilization(loopEluMark);
  loopEluMark = loopPerf.eventLoopUtilization();
  const ms = (ns) => Math.round((Number(ns) || 0) / 1e5) / 10;
  lastLoopHealth = {
    p50Ms: ms(loopDelay.percentile(50)), p99Ms: ms(loopDelay.percentile(99)), maxMs: ms(loopDelay.max),
    utilization: Math.round((elu.utilization || 0) * 100) / 100, windowMs: LOOP_WINDOW_MS, at: Date.now(),
  };
  loopDelay.reset();
  return lastLoopHealth;
}
const loopHealthTimer = setInterval(() => {
  const h = sampleLoopHealth();
  if (h.p99Ms < LOOP_WARN_P99_MS) return;
  const now = Date.now();
  const watching = [...mounts.values()].filter((m) => mountHasActivePlayback(m, now)).length;
  if (!watching) return;
  debug.fail('buffer', `server busy: event-loop p99 ${h.p99Ms}ms (max ${h.maxMs}ms), CPU ${Math.round(h.utilization * 100)}% while ${watching} stream(s) play — video bytes wait behind decoding`);
  profileBusyLoop();
}, LOOP_WINDOW_MS);
// "Server busy" said THAT the thread was held, never by WHAT (Unraid 2026-10-22: max 4.5 s with one
// stream, cause unknown). On a busy window, sample the main thread for 20 s with the built-in
// inspector (at most once per 15 min) and log the functions that held it, so the next report names
// the culprit. TRIBOON_BUSY_PROFILE=0 turns it off.
const BUSY_PROFILE_MS = 20000;
const BUSY_PROFILE_GAP_MS = 15 * 60000;
let busyProfileAt = 0;
let busyProfiling = false;
function profileBusyLoop() {
  if (process.env.TRIBOON_BUSY_PROFILE === '0' || busyProfiling) return;
  const now = Date.now();
  if (now - busyProfileAt < BUSY_PROFILE_GAP_MS) return;
  busyProfileAt = now;
  let session;
  try {
    const inspector = require('inspector');
    session = new inspector.Session();
    session.connect();
  } catch { return; }
  busyProfiling = true;
  const done = () => { busyProfiling = false; try { session.disconnect(); } catch {} };
  session.post('Profiler.enable', () => session.post('Profiler.setSamplingInterval', { interval: 2000 }, () => {
    session.post('Profiler.start', (err) => {
      if (err) { done(); return; }
      const t = setTimeout(() => {
        session.post('Profiler.stop', (e2, res) => {
          try {
            const top = e2 ? [] : debug.summarizeCpuProfile(res && res.profile);
            if (top.length) debug.fail('buffer', `server busy: busiest code over ${BUSY_PROFILE_MS / 1000}s — ${top.map((t) => `${t.fn} ${t.pct}%`).join(', ')}`);
          } catch {}
          done();
        });
      }, BUSY_PROFILE_MS);
      if (t.unref) t.unref();
    });
  }));
}
if (loopHealthTimer.unref) loopHealthTimer.unref();

function playbackRuntimeStats(now = Date.now()) {
  const active = [...mounts.values()].filter((m) => mountHasActivePlayback(m, now));
  const out = {
    activeMounts: active.length,
    files: 0,
    reads: 0,
    segmentsServed: 0,
    cacheHits: 0,
    segmentWaits: 0,
    segmentWaitMs: 0,
    maxSegmentWaitMs: 0,
    readBytes: 0,
    adaptiveBoosts: 0,
    boostedFiles: 0,
    cacheBytes: 0,
    inflightSegments: 0,
    readAheadBaseMax: 0,
    readAheadCurrentMax: 0,
    readAheadCeilingMax: 0,
  };
  for (const vf of active) {
    for (const v of (vf.vols || [vf])) {
      if (!v || typeof v.playbackSnapshot !== 'function') continue;
      const s = v.playbackSnapshot();
      out.files++;
      out.reads += s.reads || 0;
      out.segmentsServed += s.segmentsServed || 0;
      out.cacheHits += s.cacheHits || 0;
      out.segmentWaits += s.segmentWaits || 0;
      out.segmentWaitMs += s.segmentWaitMs || 0;
      out.maxSegmentWaitMs = Math.max(out.maxSegmentWaitMs, s.maxSegmentWaitMs || 0);
      out.readBytes += s.readBytes || 0;
      out.adaptiveBoosts += s.adaptiveBoosts || 0;
      if ((s.readAhead || 0) > (s.baseReadAhead || 0)) out.boostedFiles++;
      out.cacheBytes += s.cacheBytes || 0;
      out.inflightSegments += s.inflightSegments || 0;
      out.readAheadBaseMax = Math.max(out.readAheadBaseMax, s.baseReadAhead || 0);
      out.readAheadCurrentMax = Math.max(out.readAheadCurrentMax, s.readAhead || 0);
      out.readAheadCeilingMax = Math.max(out.readAheadCeilingMax, s.maxReadAhead || 0);
    }
  }
  out.avgSegmentWaitMs = out.segmentWaits ? Math.round(out.segmentWaitMs / out.segmentWaits) : 0;
  out.loop = lastLoopHealth;
  return out;
}
function subtitleReleaseName(vf) {
  const rel = String((vf && (vf._releaseName || vf._sourceName)) || '').trim();
  const file = String((vf && vf.name) || '').trim();
  const hasEp = (s) => /\b(?:S\d{1,2}[._\s-]*E\d{1,3}|\d{1,2}x\d{1,3})\b/i.test(s);
  const looksSeasonPack = (s) => /\bS\d{1,2}\b/i.test(s) && !hasEp(s);
  if (rel && file && looksSeasonPack(rel) && hasEp(file)) return file;
  return rel || file;
}
function publicReleaseSubs(vf) {
  return (vf && Array.isArray(vf.releaseSubs) ? vf.releaseSubs : []).map((s) => ({
    id: s.id,
    name: s.name,
    ext: s.ext,
    lang: s.lang || '',
    forced: !!s.forced,
    sdh: !!s.sdh,
    size: s.size || 0,
    score: s.score || 0,
    source: 'release',
  }));
}
function assTimeToVtt(ts) {
  const m = /^(\d+):(\d{2}):(\d{2})[.](\d{1,3})$/.exec(String(ts || '').trim());
  if (!m) return null;
  return `${String(+m[1]).padStart(2, '0')}:${m[2]}:${m[3]}.${String(m[4]).slice(0, 3).padEnd(3, '0')}`;
}
function assTextToPlain(text) {
  return String(text || '')
    .replace(/\{[^}]*\}/g, '')
    .replace(/\\N/g, '\n')
    .replace(/\\n/g, '\n')
    .replace(/\\h/g, ' ')
    .trim();
}
function assToVtt(body) {
  const lines = String(body || '').replace(/^\uFEFF/, '').replace(/\r/g, '').split('\n');
  let format = [];
  const cues = [];
  for (const line of lines) {
    if (/^Format:/i.test(line)) {
      format = line.slice(line.indexOf(':') + 1).split(',').map((x) => x.trim().toLowerCase());
      continue;
    }
    if (!/^Dialogue:/i.test(line)) continue;
    const raw = line.slice(line.indexOf(':') + 1);
    const parts = raw.split(',');
    const textIdx = format.indexOf('text');
    const startIdx = format.indexOf('start');
    const endIdx = format.indexOf('end');
    if (startIdx < 0 || endIdx < 0) continue;
    const minParts = Math.max(startIdx, endIdx, textIdx < 0 ? 9 : textIdx) + 1;
    if (parts.length < minParts) continue;
    const start = assTimeToVtt(parts[startIdx]);
    const end = assTimeToVtt(parts[endIdx]);
    const text = assTextToPlain(parts.slice(textIdx < 0 ? 9 : textIdx).join(','));
    if (start && end && text) cues.push(`${start} --> ${end}\n${text}`);
  }
  if (!cues.length) throw new Error('release subtitle has no readable text cues');
  return `WEBVTT\n\n${cues.join('\n\n')}\n`;
}
function releaseSubtitleToVtt(buf, ext, langHint = '') {
  const body = Buffer.isBuffer(buf) ? decodeSubtitleBuffer(buf, langHint) : String(buf || '');
  const kind = String(ext || '').toLowerCase();
  if (kind === 'vtt' || body.replace(/^\uFEFF/, '').startsWith('WEBVTT')) return body.replace(/^\uFEFF/, '');
  if (kind === 'ass' || kind === 'ssa' || /^\s*\[Script Info\]/i.test(body)) return assToVtt(body);
  return srtToVtt(body);
}
function episodeSubtitleQuery(query, season, ep) {
  const base = String(query || '').trim();
  const s = Number(season);
  const e = Number(ep);
  if (!Number.isInteger(s) || !Number.isInteger(e) || s < 0 || e <= 0) return base; // s=0: specials
  if (/\bS\d{1,2}\s*E\d{1,3}\b/i.test(base)) return base;
  return `${base} S${String(s).padStart(2, '0')}E${String(e).padStart(2, '0')}`.trim();
}
function libraryRecord(libId, max) {
  if (libraryDb.available) {
    const rec = libraryDb.readLibrary(libId, max);
    if (rec) return rec;
  }
  return store.read('libitems', {})[libId] || null;
}
function libraryItemByIndex(libId, idx) {
  if (libraryDb.available) {
    const item = libraryDb.item(libId, idx);
    if (item) return item;
  }
  const rec = store.read('libitems', {})[libId];
  return rec && rec.items ? rec.items[parseInt(idx, 10)] : null;
}
// True when a new scan's items equal the stored ones: same count and order, and every field equal
// as stored (JSON drops undefined, so an undefined field equals a missing one).
// The client kinds a page may name (anything else is dropped: it lands in the log).
function playbackClientKind(v) {
  const s = String(v || '').toLowerCase();
  return (s === 'web' || s === 'android' || s === 'windows' || s === 'roku' || s === 'webos' || s === 'tizen' || s === 'apple' || s === 'amazon') ? s : '';
}
function sameLibraryItems(prev, next) {
  if (!Array.isArray(prev) || !Array.isArray(next) || prev.length !== next.length || !next.length) return false;
  const val = (v) => (v !== null && typeof v === 'object' ? JSON.stringify(v) : v);
  for (let i = 0; i < next.length; i++) {
    const a = prev[i] || {};
    const b = next[i] || {};
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const k of keys) {
      if (k === 'relPath') continue; // recomputed each pass, never stored (library-db storedPayload)
      const x = a[k];
      const y = b[k];
      if (x === undefined && y === undefined) continue;
      if (val(x) !== val(y)) return false;
    }
  }
  return true;
}
function touchLibraryScan(libId, scannedAt) {
  if (libraryDb.available && libraryDb.touchLibrary(libId, scannedAt)) return true;
  return false; // the JSON fallback keeps its rows and the time of the last change
}
function saveLibraryScan(libId, scannedAt, items) {
  if (libraryDb.available && libraryDb.replaceLibrary(libId, scannedAt, items)) {
    store.update('libitems', {}, (s) => { delete s[libId]; return s; });
    return true;
  }
  store.update('libitems', {}, (s) => { s[libId] = { scannedAt, items }; return s; });
  return false;
}
// ---- Stable watch keys (brief 99): progress follows the item on disk, not its scan position ----
// The key progress is saved under, from the read-time view (a match that fails the read-time check
// counts as none, as everywhere else).
// The read-time match check parses names, a pass asks for every item, and each pass builds new item
// objects: memoised across passes by every field the check reads (bounded). An item without a
// catalog id needs no check at all.
const watchKeyMemo = new Map();
function libraryWatchKeyOf(item) {
  if (!item || typeof item !== 'object') return watchKeyFor(unboundLibraryItem(item));
  if (!item.tmdbId) return item.key || '';
  const sig = [item.key, item.kind, item.tmdbId, item.matchOverride, item.matchSource, item.matchTitle, item.originalTitle,
    item.title, item.titleSource, item.year, item.file || item.dir, item.s, item.e, item.tmdbShared ? 1 : 0].join('\u0001');
  let k = watchKeyMemo.get(sig);
  if (k === undefined) {
    if (watchKeyMemo.size >= 100000) watchKeyMemo.clear();
    k = watchKeyFor(unboundLibraryItem(item));
    watchKeyMemo.set(sig, k);
  }
  return k;
}
// Copies of stored items with their stable keys. A stored key always wins: it is the key the rows
// were saved under. When the library path changes to a parent or child folder the new pass computes
// other keys, so those items look vanished and appeared, and the name + size pairing carries their
// rows. Items stored before 3.4.16 (no key) get theirs computed here.
function keyedLibraryCopy(lib, items) {
  // Stored items that all have keys already are what this would return (stored keys win).
  if ((items || []).every((it) => !it || it.key)) return items || [];
  const copy = (items || []).map((it) => (it ? { ...it } : it));
  assignStableKeys(lib.id, resolveLibraryPath(lib.path), copy);
  copy.forEach((it, i) => {
    const had = items[i];
    if (!it || !had || !had.key) return;
    it.key = had.key;
    if (had.relPath) it.relPath = had.relPath;
  });
  return copy;
}
// A catalog key that another library item still owns keeps its rows when this item loses the match.
// `liveKeys`: the watch keys of this library's current items, built once per pass by the caller
// (a pass can ask about thousands of keys).
function tmdbWatchKeyClaimed(key, libId, liveKeys) {
  if (liveKeys && liveKeys.has(key)) return true;
  const others = store.read('libraries', { list: [] }).list
    .filter((l) => l && l.path && String(l.id) !== String(libId)).map((l) => String(l.id));
  if (!others.length) return false;
  const show = /^tmdb:tv:(\d+)$/i.exec(key);
  if (libraryDb.available) {
    if (show) return libraryDb.hasShowTmdb(show[1], others);
    const row = libraryDb.lookup([key], others)[key];
    return !!(row && libraryItemMatchesTmdb(row.item));
  }
  const all = store.read('libitems', {});
  return others.some((id) => ((all[id] && all[id].items) || []).some((it) => it && it.tmdbId && libraryWatchKeyOf(it) === key));
}
// One copy of watch.json and watchlist.json before the first move of saved rows (brief 99).
function backupWatchBeforeKeys() {
  const st = store.read('watchKeyState', {});
  if (st.backupDir && fs.existsSync(st.backupDir)) return st.backupDir;
  const dir = path.join(DATA_DIR, 'backups', `watch-keys-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const t of ['watch', 'watchlist']) {
    fs.writeFileSync(path.join(dir, `${t}.json`), JSON.stringify(store.read(t, {})), { mode: 0o600 });
  }
  store.update('watchKeyState', {}, (s) => { s.backupDir = dir; s.backupAt = Date.now(); return s; });
  return dir;
}
// After a library pass: move saved rows of this library onto stable keys (legacy positions, a
// changed match, a rename or move), park what cannot be confirmed. Never throws into the scan.
function reconcileLibraryWatch(lib, prevItems, items, opts = {}) {
  try {
    if (store.readFailed('watch') || store.readFailed('watchlist')) return null;
    const watch = store.read('watch', {});
    const watchlist = store.read('watchlist', {});
    const libRe = String(lib.id).replace(/[^\w-]/g, '');
    const legacy = new RegExp(`:local:${libRe}:\\d{1,5}$`);
    const hasLegacy = Object.keys(watch).some((k) => legacy.test(k)) || Object.keys(watchlist).some((k) => legacy.test(k));
    let liveKeys = null;
    const moves = opts.unchanged ? [] : planMoves({
      prevItems, items, watchKeyOf: libraryWatchKeyOf,
      claimedElsewhere: (key) => {
        if (!liveKeys) liveKeys = new Set(items.filter((it) => it && it.tmdbId).map((it) => libraryWatchKeyOf(it)));
        return tmdbWatchKeyClaimed(key, lib.id, liveKeys);
      },
    });
    const orphans = store.read('watchOrphans', {});
    const parkedHere = Object.values(orphans).some((v) => v && v.key && String(v.libId) === String(lib.id));
    // A pass that lost most of the library is a half-mounted share, not deletions: park nothing.
    const mayPark = !opts.unchanged && (prevItems.length < 20 || items.length * 2 >= prevItems.length);
    const keysNow = mayPark ? new Set(items.map((it) => it && it.key).filter(Boolean)) : null;
    const anyVanished = mayPark && prevItems.some((it) => it && it.key && !keysNow.has(it.key));
    if (!hasLegacy && !moves.length && !anyVanished && !parkedHere) return null;
    // Rows only move after a copy of them is on disk.
    backupWatchBeforeKeys();
    // A catalog row of a user who cannot see this library never follows its library copy.
    const users = store.read('users', { list: [] }).list || [];
    const userSees = (uid) => !(lib.users && lib.users.length) || lib.users.includes(uid)
      || users.some((u) => u && u.id === uid && u.role === 'admin');
    const stats = applyLibraryMoves({
      libId: lib.id, watch, watchlist, orphans, prevItems, items, moves, watchKeyOf: libraryWatchKeyOf, userSees,
    });
    stats.restored = restoreReturned({ libId: lib.id, watch, watchlist, orphans, items, watchKeyOf: libraryWatchKeyOf });
    stats.gone = anyVanished ? parkVanished({
      libId: lib.id, watch, watchlist, orphans, prevItems, items, moves, watchKeyOf: libraryWatchKeyOf,
    }) : 0;
    store.write('watch', watch);
    store.write('watchlist', watchlist);
    store.write('watchOrphans', orphans);
    const log = stats.log;
    delete stats.log;
    store.update('watchKeyState', {}, (s) => {
      s.libs = s.libs || {};
      s.libs[lib.id] = { at: Date.now(), why: opts.why || 'scan', ...stats };
      s.moves = [...(s.moves || []), ...log.map((m) => ({ at: Date.now(), lib: lib.id, ...m }))].slice(-3000);
      return s;
    });
    if (stats.moved || stats.parked || stats.gone || stats.restored) {
      console.log(`[library] "${lib.name || lib.id}": ${stats.moved} saved row(s) moved to their title, `
        + `${stats.parked} kept aside (not confirmed), ${stats.gone} of removed files kept aside, ${stats.restored} back`);
    }
    return stats;
  } catch (e) {
    console.error('[library keys]', e && e.message);
    return null;
  }
}
function libraryItemByKey(libId, key) {
  if (libraryDb.available) {
    const item = libraryDb.itemByKey(libId, key);
    if (item) return item;
  }
  const rec = store.read('libitems', {})[libId];
  return ((rec && rec.items) || []).find((it) => it && it.key === key) || null;
}
// The server's own note of which library item a saved row belongs to (client meta cannot be
// trusted and had neither). `hint` is the page's stable key of the local copy when the row is saved
// under a catalog key; it counts only when that item really saves under this key.
function localWatchStamp(ctx, key, hint) {
  try {
    const own = parseLocalKey(key);
    const viaHint = !(own && !own.legacy);
    const k = viaHint ? hint : key;
    const lk = parseLocalKey(k);
    if (!lk || lk.legacy) return null;
    if (!allowedLocalLibraryIds(ctx).includes(String(lk.libId))) return null;
    const item = libraryItemByKey(lk.libId, k);
    if (!item || !item.key) return null;
    if (viaHint && libraryWatchKeyOf(item) !== key) return null;
    // The relative path is not stored with the item: recompute it from the library folder.
    const lib = store.read('libraries', { list: [] }).list.find((l) => l && String(l.id) === String(lk.libId));
    const rel = item.relPath || (lib ? itemRelPath(resolveLibraryPath(lib.path), item) : null);
    return { localKey: item.key, relPath: rel || undefined };
  } catch { return null; }
}
// A legacy position key -> the stable watch key of the item at that position NOW, when that item has
// one. `trustPosition`: the caller's position is current (a Jellyfin id). Otherwise (a page loaded
// before 3.4.16) only the saved file name may prove the item here; a title could be a twin, which
// only the library pass can rule out, so that row waits for it. Anything else comes back unchanged.
function canonicalLocalWatchKey(key, meta, { trustPosition = false } = {}) {
  try {
    const lk = parseLocalKey(key);
    if (!lk || !lk.legacy) return key;
    const item = libraryItemByIndex(lk.libId, lk.pos);
    if (!item || !item.key) return key;
    if (!trustPosition) {
      const src = meta && meta.source && typeof meta.source.name === 'string' ? meta.source.name : '';
      if (!src || !rowConfirms(item, meta, (ep) => libraryItemByIndex(lk.libId, ep.showIdx))) return key;
    }
    return libraryWatchKeyOf(item) || key;
  } catch { return key; }
}
function clientWatchMeta(meta) {
  const out = { ...(meta && typeof meta === 'object' ? meta : {}) };
  delete out.localKey;
  delete out.relPath;
  return out;
}
// Libraries stored before 3.4.16 have no keys: give them keys and move their saved rows once, from
// the stored items (no disk walk), so the page never waits for the first scan behind playback.
function keyStoredLibraries() {
  const out = [];
  for (const lib of store.read('libraries', { list: [] }).list) {
    if (!lib || !lib.path) continue;
    const st = scanStates.get(lib.id);
    if (st && st.running) continue;
    // Already keyed and no position rows left: nothing to do. Reading and re-keying 20,000 stored
    // items held the server for over a second on every start (real setup, brief 101).
    const legacy = new RegExp(`:local:${String(lib.id).replace(/[^\w-]/g, '')}:\\d{1,5}$`);
    const hasLegacy = Object.keys(store.read('watch', {})).some((k) => legacy.test(k))
      || Object.keys(store.read('watchlist', {})).some((k) => legacy.test(k));
    if (!hasLegacy && libraryDb.available && libraryDb.unkeyedCount(lib.id) === 0) {
      out.push({ lib: lib.id, stats: null, skipped: true });
      continue;
    }
    const rec = libraryRecord(lib.id);
    if (!rec || !Array.isArray(rec.items) || !rec.items.length) continue;
    const keyed = keyedLibraryCopy(lib, rec.items);
    if (!sameLibraryItems(rec.items, keyed)) saveLibraryScan(lib.id, rec.scannedAt || Date.now(), keyed);
    out.push({ lib: lib.id, stats: reconcileLibraryWatch(lib, keyed, keyed, { why: 'boot', unchanged: true }) });
  }
  return out;
}
function allowedLocalLibraryIds(ctx) {
  return store.read('libraries', { list: [] }).list
    .filter((lib) => lib && lib.id && lib.path)
    .filter((lib) => !(lib.users && lib.users.length && ctx.user.role !== 'admin' && !lib.users.includes(ctx.user.id)))
    .map((lib) => String(lib.id));
}
function activityUserName(uid) {
  const user = store.read('users', { list: [] }).list.find((u) => u.id === uid);
  return user ? user.name : 'User';
}
function scrubActivityText(v, max = 160) {
  return String(v || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, max);
}
function scrubActivityQuality(v) {
  const s = String(v || '').trim().toLowerCase();
  if (s === '4k' || s === '2160p' || s === 'uhd') return '4K';
  if (s === '1080p' || s === '720p' || s === '576p' || s === '480p') return s;
  return '';
}
function scrubActivityPoster(v) {
  const s = String(v || '').trim().slice(0, 400);
  if (!s || /^data:/i.test(s) || /^javascript:/i.test(s)) return '';
  if (tokenizedLocalUrl(s)) return '';
  return s;
}
function activityTitleKey(key) {
  const k = String(key || '');
  const ep = /^tmdb:tv:(\d+):s\d+e\d+$/i.exec(k);
  if (ep) return `tmdb:tv:${ep[1]}`;
  if (/:s\d+e\d+$/i.test(k)) return k.replace(/:s\d+e\d+$/i, '');
  return k;
}
function watchPosterIndex() {
  const map = new Map();
  const all = store.read('watch', {});
  for (const [sk, row] of Object.entries(all || {})) {
    const poster = row && row.meta && scrubActivityPoster(row.meta.poster);
    if (!poster) continue;
    const i = String(sk).indexOf(':');
    if (i < 0) continue;
    const userId = String(sk).slice(0, i);
    const rest = String(sk).slice(i + 1);
    const j = rest.indexOf(':');
    if (j < 0) continue;
    const key = rest.slice(j + 1);
    if (!key) continue;
    const uidKey = `${userId}|${key}`;
    if (!map.has(uidKey)) map.set(uidKey, poster);
    const showKey = activityTitleKey(key);
    if (showKey && showKey !== key) {
      const uidShow = `${userId}|${showKey}`;
      if (!map.has(uidShow)) map.set(uidShow, poster);
    }
  }
  return map;
}
// A folder-library row is keyed per item/episode (legacy `local:<lib>:<idx>` or stable 3.4.16
// `local:<lib>:<12hex>` / `local:<lib>:<12hex>:s<N>e<M>`) and its poster is a tokened /api/local/
// URL the heartbeat scrub drops. Fold episodes onto their show and hand the viewing user/admin a
// fresh art URL bound to them, so Activity, History, and Dashboard show covered cards for local
// movies and shows too.
function withLocalActivityArt(ctx, row, foldTitle) {
  const lk = parseLocalKey(row && row.key);
  if (!lk) return row;
  let item = null;
  try {
    if (lk.legacy) {
      item = libraryItemByIndex(lk.libId, lk.pos);
    } else {
      item = libraryItemByKey(lk.libId, String(row.key))
        || (lk.season != null ? libraryItemByKey(lk.libId, `local:${lk.libId}:${lk.id}`) : null);
    }
  } catch { item = null; }
  if (!item) return row;
  let owner = item;
  if (item.kind === 'episode' && item.showIdx != null) {
    try { owner = libraryItemByIndex(lk.libId, item.showIdx) || item; } catch { owner = item; }
  }
  const ownerIdx = owner.idx != null ? owner.idx : (lk.legacy ? lk.pos : null);
  const ownerKey = owner.key || (ownerIdx != null ? `local:${lk.libId}:${ownerIdx}` : String(row.key));
  const out = { ...row, key: ownerKey };
  if (foldTitle && owner !== item && owner.title) out.title = scrubActivityText(owner.title, 180);
  if (!row.poster || tokenizedLocalUrl(row.poster)) {
    const artVer = owner.artFile ? `&v=${idHash(owner.artFile)}` : '';
    out.poster = tmdbImageUrl(owner.poster, 'w342')
      || (ctx && ctx.user && ownerIdx != null
        ? `/api/local/${lk.libId}/art/${ownerIdx}?t=${auth.stableStreamToken(ctx.user.id, `art:${lk.libId}:${ownerIdx}`)}${artVer}`
        : '');
  }
  return out;
}
function tmdbCachedPosterForKey(key, getTmdbCache) {
  const m = /^tmdb:(movie|tv):(\d+)(?::s\d+e\d+)?$/i.exec(String(key || ''));
  if (!m) return '';
  const cache = getTmdbCache();
  if (!cache || typeof cache !== 'object') return '';
  const base = `/${m[1].toLowerCase()}/${m[2]}`;
  const exact = cache[base];
  const exactPath = exact && exact.data && exact.data.poster_path;
  if (exactPath) return tmdbImageUrl(exactPath, 'w342');
  const qPrefix = `${base}?`;
  for (const [k, v] of Object.entries(cache)) {
    if (!k.startsWith(qPrefix)) continue;
    const p = v && v.data && v.data.poster_path;
    if (p) return tmdbImageUrl(p, 'w342');
  }
  return '';
}
function withActivityPosters(rows, ctx, opts = {}) {
  const list = Array.isArray(rows) ? rows : [];
  let idx = opts.posterIdx || null;
  const getIdx = opts.getPosterIdx || (() => (idx || (idx = watchPosterIndex())));
  let tmdbCache = null;
  const getTmdbCache = () => (tmdbCache || (tmdbCache = store.read('tmdb-cache', {})));
  return list.map((row) => {
    if (row && parseLocalKey(row.key)) return withLocalActivityArt(ctx, row, !!opts.foldTitle);
    if (!row) return row;
    const hasUsablePoster = !!row.poster && !tokenizedLocalUrl(row.poster);
    if (hasUsablePoster) return row;
    const map = getIdx();
    const uid = row.userId || opts.userId || '';
    const poster = map.get(`${uid}|${row.key}`)
      || map.get(`${uid}|${activityTitleKey(row.key)}`)
      || tmdbCachedPosterForKey(row.key, getTmdbCache)
      || '';
    return poster ? { ...row, poster } : (tokenizedLocalUrl(row.poster) ? { ...row, poster: '' } : row);
  });
}
function activityLooksLive(row = {}) {
  const text = `${row.type || ''} ${row.streamKind || ''} ${row.streamLabel || ''} ${row.mode || ''}`.toLowerCase();
  return text.includes('live') || String(row.key || '').startsWith('live:');
}
function activityHistoryEligible(row = {}) {
  if (activityLooksLive(row)) return false;
  const type = String(row.type || '').toLowerCase();
  if (['movie', 'tv', 'episode', 'local', 'local-tv', 'local-movie'].includes(type)) return true;
  const key = String(row.key || '').toLowerCase();
  return key.startsWith('tmdb:movie:') || key.startsWith('tmdb:tv:');
}
function activityClientVersion(b = {}, req = {}) {
  const direct = scrubActivityText(b.clientVersion || b.appVersion || b.version || '', 80);
  if (direct) return direct;
  const ua = scrubActivityText(req.headers && req.headers['user-agent'], 140);
  const app = /\b(TriboonTV|TriboonAndroid)\/([^\s]+)/i.exec(ua);
  if (app) return `${app[1] === 'TriboonTV' ? 'Android TV' : 'Android app'} ${app[2]}`;
  return `Web ${APP_VERSION}`;
}
// Friendly hardware label ("NVIDIA SHIELD", "Chrome", "iPhone"). The client computes the precise
// name (it can read Android Build.MODEL via the native bridge) and sends it as `deviceName`; this is
// the server-side fallback for older/non-JS clients, derived from the user-agent.
function activityDeviceName(b = {}, req = {}) {
  const direct = scrubActivityText(b.deviceName || '', 60);
  if (direct) return direct;
  const ua = String((req.headers && req.headers['user-agent']) || '');
  const app = /\b(TriboonTV|TriboonAndroid)\//i.exec(ua);
  if (app) return app[1] === 'TriboonTV' ? 'Android TV' : 'Android phone';
  if (/\bEdg\//.test(ua)) return 'Edge';
  if (/\bOPR\/|\bOpera/.test(ua)) return 'Opera';
  if (/\bSamsungBrowser\//.test(ua)) return 'Samsung Internet';
  if (/\bFirefox\//.test(ua)) return 'Firefox';
  if (/\bEdgiOS\//.test(ua)) return 'Edge';
  if (/iPhone|iPad|iPod/.test(ua) && /Safari/.test(ua)) return ua.includes('iPad') ? 'iPad' : 'iPhone';
  if (/\bChrome\//.test(ua)) return 'Chrome';
  if (/\bSafari\//.test(ua) && /Apple/.test(ua)) return 'Safari';
  return 'Web';
}
// Optional CITY-LEVEL geolocation for the admin "now watching" panel. Private/LAN addresses resolve
// locally. When explicitly enabled, the public IP exists only for the bounded ipwho.is request; rows,
// responses, and cache keys never retain it. The short in-memory cache uses a one-way digest.
const geoCache = new Map(); // sha256(ip) -> { label, at }
const geoInflight = new Map(); // sha256(ip) -> Promise<label>; join heartbeat bursts for one viewer
const GEO_TTL_MS = 7 * 24 * 3600 * 1000;
function normalizeIp(ip) { return String(ip || '').replace(/^::ffff:/, '').trim(); }
function isPrivateIp(ip) {
  const s = String(ip || '').trim();
  if (!s) return true;
  const words = ipv6Words(s);
  if (words) {
    return isPrivateIpv6(s) || (words[0] === 0x2001 && words[1] === 0x0db8);
  }
  return /^0\./.test(s) || /^127\./.test(s) || /^10\./.test(s) || /^192\.168\./.test(s)
    || /^172\.(1[6-9]|2\d|3[01])\./.test(s) || /^169\.254\./.test(s)
    || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(s)
    || /^192\.0\.(0|2)\./.test(s) || /^198\.(1[89]|51\.100)\./.test(s)
    || /^203\.0\.113\./.test(s) || /^(22[4-9]|23\d|24\d|25[0-5])\./.test(s);
}
function envFlag(name) {
  return /^(1|true|yes|on)$/i.test(String(process.env[name] || '').trim());
}
function viewerGeolocationEnabled() {
  return envFlag('TRIBOON_VIEWER_GEO') || settings.peek().viewerGeolocationEnabled === true;
}
function geoCacheKey(ip) {
  return require('crypto').createHash('sha256').update(String(ip)).digest('hex');
}
// The address a Jellyfin direct-play grant is tied to. Through a proxy every viewer has one socket
// address, so a grant would open to all of them: none, unless TRIBOON_TRUST_PROXY says the proxy is
// ours. Then only the LAST forwarded entry counts: that is the one our proxy added, and any entry
// before it is whatever the client sent, so it could name the viewer who holds the grant.
function directGrantAddress(ctx) {
  const h = ctx.req.headers;
  const proxied = h['x-forwarded-for'] || h.forwarded || h['x-real-ip'] || h['cf-connecting-ip'];
  if (!proxied) return (ctx.req.socket && ctx.req.socket.remoteAddress) || '';
  if (!envFlag('TRIBOON_TRUST_PROXY')) return '';
  return String(h['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean).pop() || '';
}
function clientIpForGeo(ctx) {
  const xff = ctx && ctx.req && ctx.req.headers['x-forwarded-for'];
  if (!envFlag('TRIBOON_TRUST_PROXY')) {
    return ctx && ctx.req && ctx.req.socket ? (ctx.req.socket.remoteAddress || '') : '';
  }
  if (xff) {
    // Walk right-to-left for the rightmost public hop so a client-spoofed left-most XFF entry
    // cannot poison geoCache while still skipping internal private proxy hops.
    const hops = String(xff).split(',').map((s) => normalizeIp(s)).filter(Boolean);
    for (let i = hops.length - 1; i >= 0; i--) {
      if (net.isIP(hops[i]) && !isPrivateIp(hops[i])) return hops[i];
    }
    if (hops.length) return hops[hops.length - 1];
  }
  return ctx && ctx.req && ctx.req.socket ? (ctx.req.socket.remoteAddress || '') : '';
}
async function geoLocate(rawIp) {
  const ip = normalizeIp(rawIp);
  if (!net.isIP(ip)) return '';
  if (isPrivateIp(ip)) return 'Local network';
  if (!viewerGeolocationEnabled()) return '';
  const cacheKey = geoCacheKey(ip);
  const hit = geoCache.get(cacheKey);
  if (hit && Date.now() - hit.at < GEO_TTL_MS) return hit.label;
  if (geoInflight.has(cacheKey)) return geoInflight.get(cacheKey);
  const job = (async () => {
    let label = '';
    let timer = null;
    try {
      const ac = new AbortController();
      timer = setTimeout(() => ac.abort(), 4000);
      const r = await fetch(`https://ipwho.is/${encodeURIComponent(ip)}?fields=success,city,country`, { signal: ac.signal });
      if (!r.ok) throw new Error(`geolocation HTTP ${r.status}`);
      const body = await r.text();
      if (Buffer.byteLength(body) > 16384) throw new Error('geolocation response too large');
      const j = JSON.parse(body);
      if (j && j.success) label = [j.city, j.country].filter(Boolean).join(', ').slice(0, 60);
    } catch { /* offline / rate-limited / bad ip → leave unknown */ }
    finally { if (timer) clearTimeout(timer); }
    // An admin may disable the feature while a request is in flight. Do not repopulate its cache or
    // return the late label to the activity row: opt-out takes effect at save time, not after this
    // third-party request happens to finish.
    if (!viewerGeolocationEnabled()) return '';
    geoCache.set(cacheKey, { label, at: Date.now() });
    return label;
  })();
  geoInflight.set(cacheKey, job);
  try { return await job; }
  finally { if (geoInflight.get(cacheKey) === job) geoInflight.delete(cacheKey); }
}
function normalizeActivityRow(ctx, b = {}, id, existing = {}) {
  const duration = Math.max(0, Number(b.duration || 0) || 0);
  const position = Math.max(0, Number(b.position || 0) || 0);
  const percent = duration ? Math.max(0, Math.min(100, Math.round((position / duration) * 100))) : 0;
  const live = activityLooksLive({ ...b, key: b.key || existing.key });
  const title = live ? 'Live TV' : scrubActivityText(b.title || (b.meta && b.meta.title) || existing.title || 'Playing', 180);
  const ip = clientIpForGeo(ctx);
  const row = {
    id,
    sessionId: id,
    userId: ctx.user.id,
    userName: activityUserName(ctx.user.id),
    profile: scrubActivityText(b.profile || existing.profile || '', 40),
    title,
    subline: live ? 'Live stream' : scrubActivityText(b.subline || existing.subline || '', 120),
    key: live ? 'live' : scrubActivityText(b.key || existing.key || '', 140),
    type: live ? 'live' : scrubActivityText(b.type || '', 30),
    player: scrubActivityText(b.player || '', 30),
    mode: scrubActivityText(b.mode || '', 30),
    streamKind: live ? 'live' : scrubActivityText(b.streamKind || '', 30),
    streamLabel: live ? 'Live' : scrubActivityText(b.streamLabel || '', 60),
    quality: live ? '' : scrubActivityQuality(b.quality),
    clientVersion: activityClientVersion(b, ctx.req),
    device: scrubActivityText(b.device || ctx.req.headers['user-agent'] || '', 90),
    deviceName: activityDeviceName(b, ctx.req),
    source: live ? '' : scrubActivityText(b.source || '', 220),
    fileName: live ? '' : scrubActivityText(b.fileName || '', 220),
    poster: live ? '' : (scrubActivityPoster(b.poster) || existing.poster || ''),
    size: Math.max(0, Number(b.size || 0) || 0),
    position,
    duration,
    percent,
    location: scrubActivityText(existing.location || '', 60),
    startedAt: existing.startedAt || Date.now(),
    updatedAt: Date.now(),
  };
  // Resolve city-level location async so the heartbeat never blocks. The raw IP is never stored on
  // the row, returned to the client, or retained as a cache key — only the resulting label is used.
  if (!row.location && ip) geoLocate(ip).then((loc) => { if (loc) row.location = loc; }).catch(() => {});
  return row;
}
function pruneActivityHistoryRows(rows, now = Date.now()) {
  return (Array.isArray(rows) ? rows : [])
    .filter((row) => row && row.updatedAt && now - row.updatedAt <= ACTIVITY_HISTORY_RETENTION_MS && activityHistoryEligible(row))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    .slice(0, ACTIVITY_HISTORY_MAX_ROWS);
}
function recordActivityHistory(row) {
  if (!row || !row.userId) return;
  if (!activityHistoryEligible(row)) return;
  const now = Date.now();
  const histId = 'h' + idHash(`${row.userId}|${row.profile || ''}|${row.sessionId || ''}|${row.key || ''}|${row.startedAt || ''}`);
  store.update('activityHistory', { rows: [] }, (doc) => {
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) doc = { rows: [] };
    const rows = Array.isArray(doc.rows) ? doc.rows.slice() : [];
    const saved = {
      id: histId,
      userId: row.userId,
      userName: row.userName,
      profile: row.profile,
      title: row.title,
      subline: row.subline,
      key: row.key,
      type: row.type,
      player: row.player,
      mode: row.mode,
      streamKind: row.streamKind,
      streamLabel: row.streamLabel,
      quality: row.quality || '',
      clientVersion: row.clientVersion,
      device: row.device,
      deviceName: row.deviceName,
      poster: row.poster || '',
      position: row.position,
      duration: row.duration,
      percent: row.percent,
      startedAt: row.startedAt,
      updatedAt: row.updatedAt,
    };
    const ix = rows.findIndex((x) => x && x.id === histId);
    if (ix >= 0) rows[ix] = { ...rows[ix], ...saved, startedAt: rows[ix].startedAt || saved.startedAt };
    else rows.unshift(saved);
    doc.rows = pruneActivityHistoryRows(rows, now);
    return doc;
  });
}
function activityHistoryRows() {
  const doc = store.read('activityHistory', { rows: [] });
  const rows = pruneActivityHistoryRows(doc && doc.rows);
  if (!doc || !Array.isArray(doc.rows) || rows.length !== doc.rows.length) store.write('activityHistory', { rows });
  return rows;
}
function activeActivityRows() {
  const now = Date.now();
  for (const [id, row] of activitySessions) {
    if (!row || now - (row.updatedAt || 0) > ACTIVITY_TTL_MS) activitySessions.delete(id);
  }
  return [...activitySessions.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}
// Online presence: every connected device (browsing OR watching), not just active playback. Pruned
// by TTL on read, newest first. This is what "currently connected users" means — a superset of the
// "now watching" rows above.
function activeOnlineRows() {
  const now = Date.now();
  for (const [key, row] of presenceSessions) {
    if (!row || now - (row.lastSeen || 0) > PRESENCE_TTL_MS) presenceSessions.delete(key);
  }
  return [...presenceSessions.values()].sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0));
}
// Live usenet connection usage per provider, for the admin Activity screen. Reads the already-built
// shared pool — never forces one open (so it stays null until something has actually streamed) and
// never exposes credentials. Labels duplicate hosts so two accounts on one provider stay distinct.
function activityConnectionStats() {
  if (!pool || typeof pool.stats !== 'function') return null;
  let stats;
  try { stats = pool.stats(); } catch { return null; }
  if (!stats || !Array.isArray(stats.providers) || !stats.providers.length) return null;
  const seen = new Map();
  const providers = stats.providers.map((p, i) => {
    const host = scrubActivityText(p.host || '', 80) || `Provider ${i + 1}`;
    const n = (seen.get(host) || 0) + 1; seen.set(host, n);
    return {
      label: n > 1 ? `${host} (${n})` : host,
      inUse: p.inUse, open: p.open, connecting: p.connecting, size: p.size, queued: p.queued, down: !!p.down,
      authBroken: !!p.authBroken, noLogin: !!p.noLogin, backup: !!p.backup,
    };
  });
  return { providers, inUse: stats.inUse, open: stats.open, size: stats.size, queued: stats.queued };
}
// A slow or failed piece inside the file stream lands in the play story of the mount that
// owns it (multi-volume archives have one story, not one per RAR part).
function bindMountTrouble(vf) {
  if (!vf || !vf.id) return;
  for (const v of (vf.vols || [vf])) {
    if (v && typeof v === 'object') v.onTrouble = (text) => story.noteMount(vf.id, text);
  }
}
// Where a Play's time went, from the pipeline breadcrumb: "search 3010 + nzb 4100 + mount 1900 +
// health 500". A 9s cold start used to be one number. Over 4s it is also written as an issue.
const SLOW_START_MS = 4000;
function noteStartupTime(vf, candidate, totalMs, searchMs, label = '', requestT0 = 0) {
  const su = (vf && vf._su) || {};
  // A joined warm mount carries the PREPARE's stage times, not this Play's. Say "warm" instead.
  if (requestT0 && Number.isFinite(su.t0) && su.t0 < requestT0) {
    return ' (warm mount)';
  }
  const spent = [
    Number.isFinite(searchMs) ? `search ${searchMs}` : null,
    su.gateWaitMs ? `gate-wait ${su.gateWaitMs}` : null,
    Number.isFinite(su.nzbMs) ? `nzb ${su.nzbMs}` : null,
    Number.isFinite(su.mountMs) ? `mount ${su.mountMs}` : null,
    Number.isFinite(su.gateMs) ? `health ${su.gateMs}` : null,
  ].filter(Boolean);
  const where = spent.length ? ` (${spent.join(' + ')})` : '';
  if (totalMs > SLOW_START_MS && vf && !vf._slowStartNoted) {
    vf._slowStartNoted = true;
    const line = `slow start ${totalMs}ms${label ? ` ${label}` : ''} — "${(candidate && candidate.name) || vf.name || 'file'}"${where}`;
    debug.issue(line);
    if (vf.id) story.noteMount(vf.id, line);
  }
  return where;
}
// One short clause per account for the playback log: "eweka 0/40 open, 12 waiting, quiet".
// Host and counts only — the same fields the Activity screen already shows.
function usenetLinesSnapshot() {
  if (!pool || typeof pool.stats !== 'function') return '';
  try { return linesSummary(pool.stats()); } catch { return ''; }
}
// Bound a per-mount result cache to its newest N entries (Maps keep insertion order, so the first
// key is the oldest). Mirrors the _subCache cap so a marathon session that toggles many subtitle
// languages/variants on one long-lived mount can't grow these maps without limit.
function capMap(map, max) {
  while (map && map.size > max) { const k = map.keys().next().value; if (k === undefined) break; map.delete(k); }
}
const episodeImdbCache = new Map(); // `${tmdb}:${s}:${e}` -> { imdb, at }
const EPISODE_IMDB_TTL_MS = 24 * 3600 * 1000;
async function resolveEpisodeImdb(tmdbId, seasonParam, episodeParam) {
  const cacheKey = `${tmdbId}:${seasonParam}:${episodeParam}`;
  const hit = episodeImdbCache.get(cacheKey);
  if (hit && Date.now() - hit.at < EPISODE_IMDB_TTL_MS) return hit.imdb;
  let ext = null; let resolveErr = null;
  for (let attempt = 0; attempt < 2 && !ext; attempt++) {
    if (attempt) await new Promise((r) => { const t = setTimeout(r, 500); if (t.unref) t.unref(); });
    try { ext = await tmdb.get(`/tv/${tmdbId}/season/${seasonParam}/episode/${episodeParam}/external_ids`); }
    catch (e) { resolveErr = e; }
  }
  const epImdb = ext && /^tt\d{5,10}$/i.test(String(ext.imdb_id || '')) ? String(ext.imdb_id).toLowerCase() : '';
  episodeImdbCache.set(cacheKey, { imdb: epImdb, at: Date.now() });
  capMap(episodeImdbCache, 400);
  if (epImdb) {
    try { console.log(`[subs] episode-imdb resolved tmdb=${tmdbId} s${seasonParam}e${episodeParam} -> ${epImdb}`); } catch {}
  } else if (resolveErr) {
    try { console.log(`[subs] episode-imdb resolve FAILED tmdb=${tmdbId} s${seasonParam}e${episodeParam}: ${String((resolveErr && resolveErr.message) || resolveErr).slice(0, 160)} — a no-show-imdb title will dead-end on the tmdb-tv id`); } catch {}
  } else {
    try { console.log(`[subs] episode-imdb NOT resolved tmdb=${tmdbId} s${seasonParam}e${episodeParam}: TMDB returned no imdb_id for this episode — a no-show-imdb title will dead-end on the tmdb-tv id`); } catch {}
  }
  return epImdb;
}
function localLibraryItemFor(ctx, libId, idx, opts = {}) {
  const lib = store.read('libraries', { list: [] }).list.find((l) => l.id === libId);
  if (!lib || !lib.path) return { status: 404, error: 'library not found' };
  // Poster <img> tags cannot send the login header. A library limited to one
  // account still has to serve that picture, or Jellyfin shows a gray box.
  if (!opts.publicArt && lib.users && lib.users.length && (!ctx.user || (ctx.user.role !== 'admin' && !lib.users.includes(ctx.user.id)))) {
    return { status: 404, error: 'library not found' };
  }
  const item = libraryItemByIndex(libId, idx);
  if (!item) return { status: 404, error: 'item not found' };
  const resolved = { ...item };
  if (resolved.file) resolved.file = existingMediaPath(resolved.file);
  if (resolved.artFile) resolved.artFile = existingMediaPath(resolved.artFile);
  if (resolved.dir) resolved.dir = existingMediaPath(resolved.dir);
  return { lib, item: resolved };
}
function localItemFor(ctx, libId, idx) {
  const found = localLibraryItemFor(ctx, libId, idx);
  if (found.error) return found;
  const item = found.item;
  if (!item || !item.file) return { status: 404, error: 'item not found' };
  return found;
}
function localItemPayload(ctx, libId, item) {
  const safe = unboundLibraryItem(item);
  // relPath and fileSize stay server-side (keys and pairing). watchKey is the one key the pages
  // save progress under (library-keys.js); an item scanned before 3.4.16 has none and the page
  // falls back to its position until the boot pass or the next scan keys it.
  const { file, artFile, dir, relPath: _relPath, fileSize: _fileSize, ...rest } = safe;
  if (safe.key) rest.watchKey = watchKeyFor(safe);
  // The direct file address has no age check, so a restricted viewer gets it without its token and
  // plays through playUrl, which has one.
  if (ctx.directFileLevel === undefined) {
    const pf = ctx.url && (ctx.url.searchParams.get('_pf') ?? ctx.url.searchParams.get('profileId'));
    const proof = pf === null || pf === undefined ? auth.verifyToken(ctx.req && ctx.req.headers['x-triboon-profile'], 'profile') : null;
    ctx.directFileLevel = profileLevelFor(ctx.user, pf !== null && pf !== undefined ? pf : (proof && proof.pid), ctx);
  }
  const fileToken = ctx.directFileLevel >= 4 ? `?t=${auth.stableStreamToken(ctx.user.id, `local:${libId}:${rest.idx}`)}` : '';
  // Pictures are cached by the browser for a day or a week under their URL. The URL names the
  // item position, which a rescan can give to another title; `v` names the file, so the browser
  // never shows the old title's picture on the new one.
  const artVer = artFile ? `&v=${idHash(artFile)}` : '';
  const thumbVer = `&v=${idHash(file || dir || '')}`;
  return {
    libId,
    ...rest,
    streamUrl: file ? `/api/local/${libId}/${rest.idx}${fileToken}` : null,
    playUrl: file ? `/api/local/${libId}/${rest.idx}/play` : null,
    artUrl: artFile ? `/api/local/${libId}/art/${rest.idx}?t=${auth.stableStreamToken(ctx.user.id, `art:${libId}:${rest.idx}`)}${artVer}` : null,
    thumbUrl: (file || item.kind === 'show')
      ? `/api/local/${libId}/thumb/${rest.idx}?t=${auth.stableStreamToken(ctx.user.id, `thumb:${libId}:${rest.idx}`)}${thumbVer}`
      : null,
  };
}
function libraryThumbSourceFile(libId, item) {
  if (item && item.file) return existingMediaPath(item.file);
  if (!item || item.kind !== 'show') return null;
  if (libraryDb.available) {
    const file = libraryDb.firstEpisodeFile(libId, item.idx);
    if (file) return existingMediaPath(file);
  }
  const rec = store.read('libitems', {})[libId];
  const ep = ((rec && rec.items) || []).find((x) => x.kind === 'episode' && x.showIdx === item.idx && x.file);
  return ep ? existingMediaPath(ep.file) : null;
}
// The cached frame is named after the SOURCE FILE (path, size, mtime), not the item's position:
// a rescan that adds or removes one folder shifts every position, and an index-named cache then
// served another title's picture (a new film showed a deleted film's frame).
function libraryThumbName(libId, sourceFile) {
  let st = null;
  try { st = fs.statSync(sourceFile); } catch {}
  return `${libId}-f${idHash(`${path.resolve(sourceFile)}|${st ? st.size : 0}|${st ? Math.round(st.mtimeMs) : 0}`)}.jpg`;
}
function queueLibraryThumb(libId, idx, sourceFile) {
  if (!sourceFile || !detectFfmpeg()) return Promise.resolve(null);
  const dir = path.join(DATA_DIR, 'thumbs');
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  const file = path.join(dir, libraryThumbName(libId, sourceFile));
  if (fs.existsSync(file) && fs.statSync(file).size > 0) return Promise.resolve(file);
  if (!thumbJobs.has(file)) {
    thumbJobs.set(file, runThumbSlot(() => makeThumb(sourceFile, file, 120).then((ok) => ok || makeThumb(sourceFile, file, 5)))
      .then((ok) => (ok && fs.existsSync(file) && fs.statSync(file).size > 0) ? file : null)
      .finally(() => thumbJobs.delete(file)));
  }
  return thumbJobs.get(file);
}
function tokenizedLocalUrl(raw) {
  try {
    const u = new URL(String(raw || ''), 'http://triboon.local');
    return u.pathname.startsWith('/api/local/') && u.searchParams.has('t');
  } catch { return false; }
}
function sanitizeStoredMediaMeta(meta = {}) {
  const src = meta && typeof meta === 'object' && !Array.isArray(meta) ? meta : {};
  const out = {};
  let count = 0;
  for (const [k, v] of Object.entries(src)) {
    if (count >= 48) break;
    if (!k || k.length > 64 || k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (v == null) continue;
    if (typeof v === 'string') {
      out[k] = v.slice(0, 1024);
      count++;
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      out[k] = v;
      count++;
    } else if (typeof v === 'boolean') {
      out[k] = v;
      count++;
    } else if (Array.isArray(v)) {
      out[k] = v.slice(0, 32).map((x) => (typeof x === 'string' ? x.slice(0, 128) : (typeof x === 'number' && Number.isFinite(x) ? x : null))).filter((x) => x !== null);
      count++;
    } else if (typeof v === 'object') {
      const sub = {};
      let sc = 0;
      for (const [sk, sv] of Object.entries(v)) {
        if (sc >= 16) break;
        if (!sk || sk.length > 64 || sk === '__proto__' || sk === 'constructor' || sk === 'prototype' || sv == null) continue;
        if (typeof sv === 'string') { sub[sk] = sv.slice(0, 512); sc++; }
        else if (typeof sv === 'number' && Number.isFinite(sv)) { sub[sk] = sv; sc++; }
        else if (typeof sv === 'boolean') { sub[sk] = sv; sc++; }
      }
      if (sc > 0) { out[k] = sub; count++; }
    }
  }
  for (const key of ['poster', 'backdrop']) {
    if (tokenizedLocalUrl(out[key])) delete out[key];
  }
  return out;
}
const MAX_WATCH_ROWS_PER_USER = 15000;
function pruneUserWatchRows(all, uid, max = MAX_WATCH_ROWS_PER_USER) {
  if (!all || !uid) return;
  const prefix = `${uid}:`;
  const mine = [];
  for (const k of Object.keys(all)) {
    if (k.startsWith(prefix)) mine.push([k, Number(all[k] && all[k].updatedAt) || 0]);
  }
  if (mine.length <= max) return;
  mine.sort((a, b) => a[1] - b[1]);
  const drop = mine.length - max;
  for (let i = 0; i < drop; i++) delete all[mine[i][0]];
}
function localItemSorter(sort) {
  if (sort === 'title.asc') return (a, b) => String(a.title || '').localeCompare(String(b.title || ''));
  if (sort === 'year.desc') return (a, b) => (+b.year || 0) - (+a.year || 0);
  if (sort === 'rating.desc') return (a, b) => (+b.rating || 0) - (+a.rating || 0);
  return (a, b) => (b.addedAt || 0) - (a.addedAt || 0);
}
// Local add-ins sit on disk. ffmpeg must read the file path, not loop the bytes
// through localhost /api/stream (64 KB HTTP ranges). That hop is why a 4K
// library movie buffered like Usenet — example: a 60 Mbps MKV on a local share
// got copied through Node 150 times a second instead of a disk seek.
const LOCAL_READ_CHUNK = 4 * 1024 * 1024;
function localMediaInput(vf) {
  const file = vf && vf._local && typeof vf._local.file === 'string' ? vf._local.file : '';
  if (!file) return null;
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || !(st.size > 0)) return null;
  } catch { return null; }
  return path.resolve(file);
}
function openLocalReadStream(file, start, end, opts = {}) {
  return fs.createReadStream(file, {
    start,
    end: Math.max(start, end - 1),
    highWaterMark: LOCAL_READ_CHUNK,
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
}
function localMountFor(ctx, libId, idx, caps = {}, playCtx = {}) {
  const found = localItemFor(ctx, libId, idx);
  if (found.error) return found;
  let stat;
  const mediaFile = existingMediaPath(found.item.file);
  try { stat = fs.statSync(mediaFile); } catch { return { status: 404, error: 'file missing on disk' }; }
  const id = 'l' + idHash(`${libId}:${idx}:${mediaFile}:${stat.size}:${stat.mtimeMs}`);
  const name = path.basename(mediaFile);
  let vf = mounts.get(id);
  if (!vf) {
    vf = {
      id, name, size: stat.size, segmentCount: 1,
      container: 'local', method: null, streamable: true, tags: [], health: { verdict: 'verified' },
      mountedAt: Date.now(), _local: { libId, idx: parseInt(idx, 10), file: mediaFile },
      triage: async () => ({ verdict: 'verified', checked: 1, missing: 0, local: true }),
      read: async function* (start, end, opts = {}) {
        const rs = openLocalReadStream(mediaFile, start, end, opts);
        try {
          for await (const chunk of rs) yield chunk;
        } finally {
          rs.destroy();
        }
      },
    };
    mounts.set(id, vf);
  }
  const q = String(playCtx.q || found.item.q || found.item.title || name).trim();
  const season = playCtx.season ?? found.item.s ?? found.item.season;
  const ep = playCtx.ep ?? playCtx.episode ?? found.item.e ?? found.item.ep;
  vf._q = q || name;
  vf._subQuery = episodeSubtitleQuery(vf._q, season, ep);
  vf._caps = parseCaps(caps);
  rememberMountOwner(vf, ctx.user.id);
  trimUserMounts(ctx.user.id, vf.id);
  return { vf, item: found.item };
}
function parseEpisodeKey(key) {
  const m = /^tmdb:tv:(\d+):s(\d+)e(\d+)$/i.exec(String(key || ''));
  return m ? { showId: m[1], season: +m[2], episode: +m[3] } : null;
}
function localCalendarYmd(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function aired(date) {
  return !!date && String(date).slice(0, 10) <= localCalendarYmd();
}
function watchRowsForProfileFromAll(all, uid, profile = 'default') {
  const active = profile || 'default';
  const rows = new Map();
  const add = (prefix, accept) => {
    for (const [fullKey, value] of Object.entries(all)) {
      if (!fullKey.startsWith(prefix) || !value || value.hidden || !accept(value)) continue;
      const key = fullKey.slice(prefix.length);
      rows.set(key, { key, ...value });
    }
  };
  // Trakt is linked to the account, not a local profile. Imported rows stay in the default
  // bucket and are exposed as a fallback so every selected profile sees Trakt history/progress,
  // while normal local default-profile playback remains isolated.
  if (active !== 'default') add(`${uid}:default:`, (value) => value && value.fromTrakt);
  add(`${uid}:${active}:`, () => true);
  return [...rows.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}
function watchRowForKeyFromAll(all, uid, profile, key) {
  const active = profile || 'default';
  const own = all[`${uid}:${active}:${key}`];
  if (own) return own;
  const fallback = all[`${uid}:default:${key}`];
  return active !== 'default' && fallback && fallback.fromTrakt ? fallback : null;
}

// Jellyfin has no profile picker. A Triboon account's first profile is a random
// id, not "default", so the Android app's Continue Watching lives in that
// bucket. Read every unrestricted profile and keep the newest row per title.
function jellyfinWatchProfileIds(user) {
  const ids = ['default'];
  for (const p of (user && user.profiles) || []) {
    const level = p.level ?? (p.kid ? 0 : 4);
    if (level >= 4 && p.id && !ids.includes(p.id)) ids.push(p.id);
  }
  return ids;
}
function watchRowsForProfilesFromAll(all, uid, profileIds) {
  const rows = new Map();
  const profileSet = new Set(profileIds || []);
  if (!profileSet.size || !all) return [];
  const uidPrefix = `${uid}:`;
  for (const [fullKey, value] of Object.entries(all)) {
    if (!value || !fullKey.startsWith(uidPrefix)) continue;
    const rest = fullKey.slice(uidPrefix.length);
    const sep = rest.indexOf(':');
    if (sep <= 0) continue;
    const profile = rest.slice(0, sep);
    if (!profileSet.has(profile)) continue;
    const key = rest.slice(sep + 1);
    const prev = rows.get(key);
    if (!prev || (value.updatedAt || 0) >= (prev.updatedAt || 0)) {
      rows.set(key, { key, _profile: profile, ...value });
    }
  }
  return [...rows.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}
function watchRowForKeyFromProfiles(all, uid, profileIds, key) {
  let best = null;
  for (const profile of profileIds || []) {
    const row = all && all[`${uid}:${profile}:${key}`];
    if (row && (!best || (row.updatedAt || 0) >= (best.updatedAt || 0))) best = row;
  }
  return best;
}
function jellyfinWatchStoreProfile(user, key) {
  const ids = jellyfinWatchProfileIds(user);
  const all = store.read('watch', {});
  let best = ids.includes('default') ? 'default' : (ids[0] || 'default');
  let bestAt = -1;
  for (const profile of ids) {
    const row = all[`${user.id}:${profile}:${key}`];
    if (row && (row.updatedAt || 0) >= bestAt) {
      bestAt = row.updatedAt || 0;
      best = profile;
    }
  }
  if (bestAt < 0) {
    const named = ids.find((id) => id !== 'default');
    if (named) best = named;
  }
  return best;
}
function deleteWatchKeyForProfile(all, uid, profile, key) {
  const active = profile || 'default';
  delete all[`${uid}:${active}:${key}`];
  const fallbackKey = `${uid}:default:${key}`;
  if (active !== 'default' && all[fallbackKey] && all[fallbackKey].fromTrakt) delete all[fallbackKey];
}
function keyStillWatchedOnAccount(all, uid, key) {
  if (!all || !uid || !key) return false;
  const uidPrefix = `${uid}:`;
  for (const [sk, row] of Object.entries(all)) {
    if (!row || !row.watched || row.hidden || !sk.startsWith(uidPrefix)) continue;
    const rest = sk.slice(uidPrefix.length);
    const sep = rest.indexOf(':');
    if (sep > 0 && rest.slice(sep + 1) === key) return true;
  }
  return false;
}
// Up next for shows saved under local keys (an unmatched show, or a show whose catalog id two of
// its library's folders share): straight from the library, so it needs no TMDB key and no warm page
// (result 85 S-3). A show with an episode in progress gets none, as for catalog shows.
function nextLocalEpisodes(ctx, profile = 'default') {
  const uid = ctx.user.id;
  // A restricted profile cannot play an unmatched library title (owner decision): no card for it.
  const prof = ((ctx.user && ctx.user.profiles) || []).find((p) => p && p.id === profile);
  if (prof && (prof.level ?? (prof.kid ? 0 : 4)) < 4) return [];
  const all = store.read('watch', {});
  const rows = watchRowsForProfileFromAll(all, uid, profile);
  const allowed = new Set(allowedLocalLibraryIds(ctx));
  const byShow = new Map();
  const busy = new Set();
  for (const w of rows) {
    const lk = parseLocalKey(w.key);
    if (!lk || lk.legacy || lk.season === undefined || !allowed.has(String(lk.libId))) continue;
    const showKey = `local:${lk.libId}:${lk.id}`;
    if (!w.watched && (w.position || 0) > 30) { busy.add(showKey); continue; }
    if (!w.watched) continue;
    const cur = byShow.get(showKey);
    if (!cur || lk.season > cur.s || (lk.season === cur.s && lk.episode > cur.e)) {
      byShow.set(showKey, { libId: lk.libId, s: lk.season, e: lk.episode, w });
    }
  }
  const out = [];
  for (const [showKey, top] of [...byShow].slice(0, 20)) {
    if (busy.has(showKey)) continue;
    const show = libraryItemByKey(top.libId, showKey);
    if (!show || show.kind !== 'show') continue;
    let eps = libraryDb.available ? libraryDb.showEpisodes(top.libId, show.idx) : null;
    if (!eps) {
      const rec = store.read('libitems', {})[top.libId];
      eps = ((rec && rec.items) || []).filter((it) => it && it.kind === 'episode' && it.showIdx === show.idx)
        .sort((a, b) => a.s - b.s || a.e - b.e);
    }
    const next = eps.find((ep) => {
      if (!ep || !ep.file || !(ep.s > top.s || (ep.s === top.s && ep.e > top.e))) return false;
      const rec = watchRowForKeyFromAll(all, uid, profile, libraryWatchKeyOf(ep));
      return !(rec && (rec.hidden || rec.watched || (rec.position || 0) > 30));
    });
    if (!next) continue;
    const payload = localItemPayload(ctx, top.libId, next);
    const title = show.title || String(next.title || '').split(' · ')[0];
    const tag = `S${String(next.s).padStart(2, '0')}E${String(next.e).padStart(2, '0')}`;
    out.push({
      key: payload.watchKey || libraryWatchKeyOf(next),
      title, q: `${title} ${tag}`, year: show.year || '', genre: 'Episode', rating: '—',
      overview: next.overview || show.overview || '',
      backdrop: payload.thumbUrl || payload.artUrl || '', poster: payload.artUrl || payload.thumbUrl || undefined,
      type: 'episode', season: next.s, episode: next.e, progress: 0, resume: 0,
      _idx: next.idx, _showIdx: show.idx, _showOpen: show.idx, _kind: 'episode',
      _local: payload.streamUrl ? {
        streamUrl: payload.streamUrl, playUrl: payload.playUrl, name: title,
        libId: top.libId, idx: next.idx, showIdx: show.idx, s: next.s, e: next.e, kind: 'episode',
        tmdbId: next.tmdbId || show.tmdbId || null, key: next.key || '', watchKey: payload.watchKey || '',
      } : null,
      _libId: top.libId, _localNext: true, _nextEp: true, _newEp: (Number(next.addedAt) || 0) > (top.w.updatedAt || 0),
      updatedAt: top.w.updatedAt || 0,
    });
  }
  return out;
}
async function nextWatchEpisodes(uid, profile = 'default', onlyShowId = null) {
  if (!settings.peek().tmdbKey) return [];
  const all = store.read('watch', {});
  const rows = watchRowsForProfileFromAll(all, uid, profile);
  const targetShow = onlyShowId ? String(onlyShowId) : '';
  // A Map, NOT an object: showIds are numeric strings, and JS objects iterate integer-like keys in
  // ASCENDING NUMERIC order regardless of insertion — the .slice(0, 20) below was silently taking
  // the 20 LOWEST TMDB ids instead of the 20 most recently watched shows (rows arrive sorted by
  // updatedAt DESC), so accounts with real history got next-episode cards for arbitrary old shows.
  const byShow = new Map();
  const inProgress = new Set();
  for (const w of rows) {
    const ep = parseEpisodeKey(w.key);
    if (!ep) continue;
    if (targetShow && ep.showId !== targetShow) continue;
    if (!w.watched && ((w.position || 0) > 30 || (w.traktPct || 0) > 2)) { inProgress.add(ep.showId); continue; }
    if (!w.watched) continue;
    const cur = byShow.get(ep.showId);
    if (!cur || ep.season > cur.season || (ep.season === cur.season && ep.episode > cur.episode)) byShow.set(ep.showId, { ...ep, w });
  }
  const entries = [];
  for (const [showId, top] of [...byShow].slice(0, 20)) {
    if (!inProgress.has(showId)) entries.push([showId, top]);
  }
  const tmdbCacheNow = store.read('tmdb-cache', {});
  const NEXT_REFRESH_GUARD_MS = 15 * 60 * 1000;
  const results = await mapLimit(entries, 6, async ([showId, top]) => {
    try {
      const showPath = `/tv/${showId}`;
      let d = await tmdb.get(showPath);
      let seasons = (d.seasons || []).filter((s) => s.season_number > 0 && s.episode_count > 0)
        .sort((a, b) => a.season_number - b.season_number);
      const lastSeason = seasons[seasons.length - 1];
      const ended = /^(ended|canceled|cancelled)$/i.test(String((d && d.status) || ''));
      const showHit = tmdbCacheNow[showPath];
      const showFresh = !!(showHit && Date.now() - (Number(showHit.at) || 0) < NEXT_REFRESH_GUARD_MS);
      if (!ended && !showFresh && lastSeason && lastSeason.season_number === top.season && lastSeason.episode_count <= top.episode) {
        d = await tmdb.get(showPath, { maxAge: 0 });
        seasons = (d.seasons || []).filter((s) => s.season_number > 0 && s.episode_count > 0)
          .sort((a, b) => a.season_number - b.season_number);
      }
      for (const s of seasons.filter((x) => x.season_number >= top.season)) {
        const seasonPath = `/tv/${showId}/season/${s.season_number}`;
        let sd = await tmdb.get(seasonPath);
        const laterEps = (episodes) => (episodes || []).filter((ep) => ep && ep.episode_number > 0 &&
          (s.season_number > top.season || ep.episode_number > top.episode));
        const seasonHit = tmdbCacheNow[seasonPath];
        const seasonFresh = !!(seasonHit && Date.now() - (Number(seasonHit.at) || 0) < NEXT_REFRESH_GUARD_MS);
        if (!ended && !seasonFresh && !laterEps(sd.episodes).length && s.season_number === top.season) {
          sd = await tmdb.get(`/tv/${showId}/season/${s.season_number}`, { maxAge: 0 });
        }
        const eps = laterEps(sd.episodes).filter((ep) => aired(ep.air_date))
          .sort((a, b) => a.episode_number - b.episode_number);
        const next = eps.find((ep) => {
          const rec = watchRowForKeyFromAll(all, uid, profile, `tmdb:tv:${showId}:s${s.season_number}e${ep.episode_number}`);
          return !(rec && (rec.hidden || rec.watched || (rec.position || 0) > 30 || (rec.traktPct || 0) > 2));
        });
        if (!next) continue;
        const title = String((d.name || (top.w.meta && top.w.meta.title) || '')).replace(/\s*—\s*S\d+E\d+.*$/i, '');
        return {
          key: `tmdb:tv:${showId}:s${s.season_number}e${next.episode_number}`,
          title,
          q: `${title} S${String(s.season_number).padStart(2, '0')}E${String(next.episode_number).padStart(2, '0')}`,
          year: (d.first_air_date || '').slice(0, 4) || (top.w.meta && top.w.meta.year) || '',
          genre: 'Episode',
          rating: next.vote_average ? Number(next.vote_average).toFixed(1) : ((top.w.meta && top.w.meta.rating) || '—'),
          overview: next.overview || d.overview || (top.w.meta && top.w.meta.overview) || '',
          backdrop: next.still_path ? `https://image.tmdb.org/t/p/w1280${next.still_path}` :
            (d.backdrop_path ? `https://image.tmdb.org/t/p/w1280${d.backdrop_path}` : ((top.w.meta && top.w.meta.backdrop) || '')),
          poster: d.poster_path ? `https://image.tmdb.org/t/p/w342${d.poster_path}` : undefined,
          tmdbId: +showId, type: 'episode', progress: 0, resume: 0,
          qualityRank: [3, 4].includes(Number(top.w.meta && top.w.meta.qualityRank)) ? Number(top.w.meta.qualityRank) : undefined,
          updatedAt: top.w.updatedAt || 0,
          _nextEp: true, _newEp: new Date(`${next.air_date}T00:00:00Z`).getTime() > (top.w.updatedAt || 0),
          season: s.season_number, episode: next.episode_number, episodeName: next.name || '',
        };
      }
    } catch { /* one bad show must not break the row */ }
    return null;
  });
  return results.filter(Boolean);
}

const MUSIC_CHARTS = [
  { id: 'weekly', title: 'Weekly chart', note: 'Top songs this week', query: 'top songs this week', limit: 12 },
];
const MUSIC_HOME_WEEKLY_FEEDS = [
  { id: 'top-playlists-week', title: 'Editor’s mixes', sub: 'Fresh shared mixes and creator queues', query: 'top playlists this week music', coverFeed: 'top playlists this week music', icon: 'chart', grad: 'mGrad2' },
  { id: 'new-music-mix', title: 'New Music Mix', sub: 'Fresh songs to sample first', query: 'new music mix', coverFeed: 'new music mix', icon: 'spark', grad: 'mGrad1' },
  { id: 'viral-hits', title: 'Viral hits', sub: 'Songs moving fast right now', query: 'viral hits music this week', coverFeed: 'viral hits music this week', icon: 'spark', grad: 'mGrad3' },
  { id: 'fresh-releases', title: 'Fresh releases', sub: 'New songs and album cuts', query: 'new songs this week', coverFeed: 'new songs this week', icon: 'music', grad: 'mGrad4' },
  { id: 'chill-radio', title: 'Chill radio', sub: 'Low-friction background queue', query: 'chill music mix', coverFeed: 'chill music mix', icon: 'smile', grad: 'mGrad2' },
  { id: 'throwback-hits', title: 'Throwback hits', sub: 'Familiar picks that start quickly', query: 'throwback hits music', coverFeed: 'throwback hits music', icon: 'chart', grad: 'mGrad3' },
];
function musicHomeFeedShelves() {
  return [
    { id: 'personal', title: 'Your playlists', kind: 'personal', note: 'Liked Music and linked YouTube Music playlists always render first.' },
    { id: 'weekly-playlists', title: 'Top playlists this week', kind: 'feeds', note: 'Weekly picks only, kept short so Music opens quickly.', refresh: 'weekly', items: MUSIC_HOME_WEEKLY_FEEDS },
  ];
}
// Turn ytmusicapi get_home rows into Triboon shelves — PLAYLIST/ALBUM rows only. get_home's
// video/song rows ("Keep listening", "Listen again", "Your daily discover") are music videos +
// podcast EPISODES (MUSIC_VIDEO_TYPE_PODCAST_EPISODE), which play poorly in an audio-first app, so
// any item carrying a videoId is dropped. Podcast/show browse items (no playable list) fall away
// too. Each kept tile opens a real list via playlistId OR audioPlaylistId (albums). "Top songs
// this week" (search-based songs) still comes from the separate charts shelf.
function normalizeHomeShelves(rows) {
  const out = [];
  let idx = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    const title = String((row && row.title) || '').trim();
    const contents = Array.isArray(row && row.contents) ? row.contents : [];
    if (!title || !contents.length) continue;
    const feeds = contents
      .filter((c) => c && !c.videoId) // drop videos/podcast episodes — audio-first app
      .map((c) => {
        const pid = String(c.playlistId || c.audioPlaylistId || '').replace(/^VL/, '');
        if (!/^[\w-]{2,80}$/.test(pid) || ['LM', 'LL', 'WL'].includes(pid)) return null; // no playable list (e.g. podcast shows)
        const thumbs = Array.isArray(c.thumbnails) ? c.thumbnails : [];
        const cover = thumbs.length ? ytmusic._upgradeThumbUrl(thumbs[thumbs.length - 1].url) : '';
        return { title: c.title || 'Playlist', sub: c.description || '', playlistId: pid, coverUrl: cover || '' };
      })
      .filter(Boolean);
    if (feeds.length >= 2) out.push({ id: `home-${idx++}`, title, kind: 'feeds', items: feeds.slice(0, 14) });
  }
  return out;
}
const musicHomeShelfCache = new Map(); // uid -> { shelves, expiresAt, inflight }
function clearMusicHomeShelfCache(uid) { musicHomeShelfCache.delete(uid); }
// Personalised home shelves, cached per user (they change slowly) with inflight-dedupe so the
// Music page never blocks on a cold fetch twice. Returns [] on any failure — the generic charts
// home still renders, so linking problems degrade gracefully instead of emptying the page.
async function loadPersonalHomeShelves(uid, cookiesPath, { wait = true } = {}) {
  const now = Date.now();
  const hit = musicHomeShelfCache.get(uid);
  if (hit && hit.shelves && now < hit.expiresAt) return hit.shelves;
  if (hit && hit.inflight) return wait ? hit.inflight.catch(() => []) : (hit.shelves || null);
  const inflight = ytmusic.homeRows({ cookiesPath, limit: 8 })
    .then((rows) => {
      const shelves = normalizeHomeShelves(rows);
      musicHomeShelfCache.set(uid, { shelves, expiresAt: Date.now() + 15 * 60 * 1000 });
      return shelves;
    })
    .catch((e) => {
      musicHomeShelfCache.set(uid, { shelves: (hit && hit.shelves) || [], expiresAt: Date.now() + 60 * 1000 });
      if (hit && hit.shelves) return hit.shelves;
      throw e;
    });
  inflight.catch(() => {}); // prevent unhandled rejection when wait === false
  musicHomeShelfCache.set(uid, { ...(hit || {}), inflight });
  return wait ? inflight.catch(() => []) : (hit && hit.shelves) || null;
}
const musicChartCache = new Map(); // id -> { rows, expiresAt, inflight }
const musicSearchCache = new Map(); // key -> { rows, expiresAt, inflight }
const musicPlaylistListCache = new Map(); // user/source -> { playlists, expiresAt, inflight }
const MUSIC_PLAYLIST_LIST_LIMIT = Math.max(12, Math.min(60, parseInt(process.env.TRIBOON_MUSIC_PLAYLIST_LIST_LIMIT || '36', 10) || 36));
function nextMusicChartRefresh(id, now = new Date()) {
  const d = new Date(now);
  if (id === 'weekly') {
    const daysUntilMonday = (8 - d.getDay()) % 7 || 7;
    d.setDate(d.getDate() + daysUntilMonday);
  } else {
    d.setDate(d.getDate() + 1);
  }
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}
function musicSearchCacheKey(q, limit, scope) {
  return `${scope || 'public'}:${limit}:${String(q || '').trim().toLowerCase()}`;
}
async function loadMusicSearch(q, { limit = 20, cookiesPath, scope = 'public', priority = 0 } = {}) {
  const query = String(q || '').trim();
  const n = Math.max(1, Math.min(40, limit));
  const key = musicSearchCacheKey(query, n, scope);
  const now = Date.now();
  const hit = musicSearchCache.get(key);
  if (hit && hit.rows && now < hit.expiresAt) return hit.rows;
  if (hit && hit.inflight) return hit.inflight;
  const inflight = ytmusic.search(query, { limit: n, cookiesPath, priority }).then((rows) => {
    const clean = (rows || []).filter((t) => t && /^[\w-]{11}$/.test(String(t.id || ''))).slice(0, n);
    musicSearchCache.set(key, { rows: clean, expiresAt: now + 12 * 3600 * 1000 });
    while (musicSearchCache.size > 80) musicSearchCache.delete(musicSearchCache.keys().next().value);
    return clean;
  }).catch((e) => {
    const cur = musicSearchCache.get(key);
    if (cur && cur.inflight === inflight) {
      if (cur.rows) musicSearchCache.set(key, { rows: cur.rows, expiresAt: cur.expiresAt || 0 });
      else musicSearchCache.delete(key);
    }
    if (hit && hit.rows) return hit.rows;
    throw e;
  });
  musicSearchCache.set(key, { ...(hit || {}), inflight });
  return inflight;
}
async function loadMusicChart(def) {
  const now = Date.now();
  const hit = musicChartCache.get(def.id);
  if (hit && hit.rows && now < hit.expiresAt) return hit.rows;
  if (hit && hit.inflight) return hit.inflight;
  const inflight = ytmusic.search(def.query, { limit: def.limit }).then((rows) => {
    const clean = (rows || []).filter((t) => t && /^[\w-]{11}$/.test(String(t.id || ''))).slice(0, def.limit);
    musicChartCache.set(def.id, { rows: clean, expiresAt: nextMusicChartRefresh(def.id) });
    return clean;
  }).catch((e) => {
    const cur = musicChartCache.get(def.id);
    if (cur && cur.inflight === inflight) {
      if (cur.rows) musicChartCache.set(def.id, { rows: cur.rows, expiresAt: cur.expiresAt || 0 });
      else musicChartCache.delete(def.id);
    }
    if (hit && hit.rows) return hit.rows;
    throw e;
  });
  musicChartCache.set(def.id, { ...(hit || {}), inflight });
  return inflight;
}
function tokenizedMusicTrack(uid, r) {
  return { ...r, streamUrl: `/api/music/stream/${r.id}?t=${auth.streamToken(uid, `music:${r.id}`)}` };
}
function clearYtmIssue(uid) {
  settings.update((s) => {
    const issues = { ...(s.ytCookieIssues || {}) }; delete issues[uid];
    return { ...s, ytCookieIssues: issues };
  });
}
function musicPlaylistListCacheKey(uid, source) {
  return `${uid || 'anon'}:${source || 'none'}`;
}
function clearMusicPlaylistCaches(uid) {
  for (const key of [...musicPlaylistListCache.keys()]) {
    if (key.startsWith(`${uid}:`)) musicPlaylistListCache.delete(key);
  }
  clearMusicHomeShelfCache(uid); // personalised home follows the same link → re-fetch on next open
}
async function loadUserMusicPlaylists(uid, source, loader) {
  const key = musicPlaylistListCacheKey(uid, source);
  const now = Date.now();
  const hit = musicPlaylistListCache.get(key);
  if (hit && hit.playlists && now < hit.expiresAt) return hit.playlists;
  if (hit && hit.inflight) return hit.inflight;
  const inflight = Promise.resolve()
    .then(loader)
    .then((playlists) => {
      const clean = (playlists || []).filter((p) => p && p.id && p.title).slice(0, MUSIC_PLAYLIST_LIST_LIMIT);
      musicPlaylistListCache.set(key, { playlists: clean, expiresAt: Date.now() + 15 * 60 * 1000 });
      while (musicPlaylistListCache.size > 100) musicPlaylistListCache.delete(musicPlaylistListCache.keys().next().value);
      return clean;
    })
    .catch((e) => {
      const cur = musicPlaylistListCache.get(key);
      if (cur && cur.inflight === inflight) {
        if (cur.playlists) musicPlaylistListCache.set(key, { playlists: cur.playlists, expiresAt: cur.expiresAt || 0 });
        else musicPlaylistListCache.delete(key);
      }
      if (hit && hit.playlists) return hit.playlists;
      throw e;
    });
  musicPlaylistListCache.set(key, { ...(hit || {}), inflight });
  return inflight;
}
async function loadMusicChartResponses(uid, { wait = true } = {}) {
  return (await Promise.all(MUSIC_CHARTS.map(async (def) => {
    try {
      let results;
      if (wait) {
        results = await loadMusicChart(def);
      } else {
        const hit = musicChartCache.get(def.id);
        if (hit && hit.rows && Date.now() < hit.expiresAt) results = hit.rows;
        else { loadMusicChart(def).catch(() => {}); return null; }
      }
      return {
        id: def.id,
        title: def.title,
        note: def.note,
        kind: 'tracks',
        results: results.map((r) => tokenizedMusicTrack(uid, r)),
      };
    } catch (e) {
      return { id: def.id, title: def.title, note: def.note, kind: 'tracks', results: [], error: String(e.message).slice(0, 120) };
    }
  }))).filter((c) => c && c.results.length);
}

// In-app update check: the SERVER fetches GitHub releases/latest once and caches it, so every device
// asks its own server instead of each hammering GitHub's 60/hr unauthenticated API — which silently
// rate-limited the update prompt (the device's check just returned nothing, so no popup appeared).
const GH_LATEST_URL = 'https://api.github.com/repos/d1same/triboon/releases/latest';
let _appLatestCache = { at: 0, data: null };
function fetchLatestRelease() {
  return new Promise((resolve, reject) => {
    const req = https.get(GH_LATEST_URL, { headers: { 'user-agent': 'triboon-server', accept: 'application/vnd.github+json' }, timeout: 8000 }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`github ${res.statusCode}`)); }
      let buf = ''; res.on('data', (d) => (buf += d)); res.on('end', () => { try { resolve(JSON.parse(buf)); } catch (e) { reject(e); } });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('github timeout')));
  });
}
async function appLatestVersion() {
  const now = Date.now();
  if (_appLatestCache.data && now - _appLatestCache.at < 30 * 60000) return _appLatestCache.data; // 30-min cache
  const j = await fetchLatestRelease();
  const apk = (j.assets || []).find((a) => a && a.name === 'triboon.apk');
  const data = {
    latest: j.tag_name || '',
    apkUrl: apk ? apk.browser_download_url : 'https://github.com/d1same/triboon/releases/latest/download/triboon.apk',
    windowsClientUrl: 'https://github.com/d1same/triboon/releases/latest/download/Triboon-Windows-Client.exe',
    windowsServerUrl: 'https://github.com/d1same/triboon/releases/latest/download/Triboon-Windows-Server.exe',
    publishedAt: j.published_at || null,
  };
  _appLatestCache = { at: now, data };
  return data;
}

// ---------- handlers ----------
const H = {
  server: async (ctx) => send(ctx.res, 200, {
    app: 'triboon', version: APP_VERSION, phase: 4, needsSetup: !auth.hasUsers() && !auth.usersUnreadable(),
    hlsTs: true,
    setupTokenRequired: !!String(process.env.TRIBOON_SETUP_TOKEN || '').trim(),
    tmdb: !!settings.get().tmdbKey, ffmpeg: !!detectFfmpeg(),
    // Wyzie only needs the server-side API key; no account login is required.
    opensubs: !!effectiveOpenSubsKey(),
    // alass sidecar present → the player auto-syncs non-matched subtitles in the background.
    subSync: !!detectSubSync(),
    // Brief 137 step 5: on unless the admin turned it off (a kill switch, default on).
    builtInSubtitlesEnabled: settings.get().builtInSubtitlesEnabled !== false,
    debugLogging: debug.enabled(),
    iptv: iptvConfigured(settings.get()),
    music: !!ytmusic.detectYtdlp(), // Music tab shows only when yt-dlp is present
    musicCatalog: !!ytmusic.detectYtMusicApi(),
    audiobookSources: pipeline.hasAudiobookSources(),
    // Cast receiver app-id (Default Media Receiver unless the owner registered a custom one). The
    // web + Android senders read this to launch the right receiver; the default keeps Phase 1/3 as-is.
    castReceiverAppId: effectiveCastReceiverAppId(),
    // First private IPv4 the TV can fetch when the sender is on localhost/127.0.0.1.
    lanOrigin: advertisedLanOrigin(),
    // Changes only when this process starts. The player's VOD watch remounts when it sees a NEW
    // id, never because a poll merely timed out — a slow answer is not a restart.
    boot: BOOT_ID,
  }, String(ctx.req.headers.origin || '') === 'null' ? { 'access-control-allow-origin': 'null' } : undefined),

  // Custom Web Receiver page (Cast Phase 2). PUBLIC by design: the Cast DEVICE (not a signed-in
  // browser) fetches this HTML when the sender launches the registered app-id, so it cannot carry
  // a session token. It contains no secrets — the media token arrives in the LOAD message from the
  // sender, not here. Served with a RELAXED CSP (the main index.html CSP forbids the gstatic CAF
  // SDK and the Cast control channel); it stays dependency-free (one gstatic script, no npm).
  castReceiver: async (ctx) => {
    const file = path.join(WEB_DIR, 'cast-receiver.html');
    let html;
    try { html = fs.readFileSync(file, 'utf8'); }
    catch { return send(ctx.res, 404, { error: 'cast receiver not built' }); }
    send(ctx.res, 200, html, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-cache',
      // The CAF Receiver SDK loads from gstatic and opens a cast control channel; allow exactly that
      // and nothing else. Media is fetched from our own origin (connect/media 'self') plus the
      // plain-HTTP LAN media the receiver may pull, so keep media-src permissive for http/https.
      'content-security-policy': "default-src 'self'; " +
        "script-src 'self' 'unsafe-inline' https://www.gstatic.com; " +
        "style-src 'self' 'unsafe-inline'; img-src 'self' https: http: data:; " +
        "media-src 'self' https: http: blob:; connect-src 'self' https: http: wss: ws:; " +
        "object-src 'none'; base-uri 'self'",
      'x-content-type-options': 'nosniff',
    });
  },

  authArt: async (ctx) => {
    if (!settings.get().tmdbKey) {
      return send(ctx.res, 200, { configured: false, items: [] }, { 'cache-control': 'public, max-age=120' });
    }
    try {
      const data = await loadAuthArt();
      send(ctx.res, 200, { configured: true, items: data.items, cached: data.cached },
        { 'cache-control': 'public, max-age=900' });
    } catch {
      send(ctx.res, 200, { configured: true, items: authArtCache.items || [] },
        { 'cache-control': 'public, max-age=120' });
    }
  },

  setup: async (ctx) => {
    if (auth.usersUnreadable()) return send(ctx.res, 503, { error: 'user data could not be read' });
    if (auth.hasUsers()) return send(ctx.res, 403, { error: 'already set up' });
    const body = await readJson(ctx.req);
    const { name, password } = body || {};
    // Again now the body is in: a request held open across the owner's setup must not make a second admin.
    if (auth.hasUsers()) return send(ctx.res, 403, { error: 'already set up' });
    // Optional cloud/ElfHosted deployment guard: when TRIBOON_SETUP_TOKEN is set, the caller must
    // supply the matching token so scanners cannot claim a newly booted public container first.
    const requiredSetupToken = String(process.env.TRIBOON_SETUP_TOKEN || '').trim();
    if (requiredSetupToken) {
      const provided = String((body && body.setupToken) || (ctx.req.headers && ctx.req.headers['x-triboon-setup-token']) || '').trim();
      const a = Buffer.from(requiredSetupToken);
      const b = Buffer.from(provided);
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        return send(ctx.res, 403, { error: 'setup token required' });
      }
    }
    const cleanName = String(name || '').trim();
    if (!cleanName || !password || String(password).length < 4) return send(ctx.res, 400, { error: 'name and password (4+ chars) required' });
    try { auth.createUser({ name: cleanName, password, role: 'admin' }); }
    catch (e) {
      if (e && e.code === 'NAME_TOO_LONG') return send(ctx.res, 400, { error: e.message });
      throw e;
    }
    const r = auth.login(cleanName, password);
    send(ctx.res, 200, r);
  },

  login: async (ctx) => {
    const { name, password } = await readJson(ctx.req);
    // Account creation refuses names over this cap. A longer name can never sign in, and building
    // throttle keys from it let one address pin ~2 MB per attempt (audit S2-11). Refuse it first;
    // it still counts against the per-address failure budget.
    if (String(name || '').length > LOGIN_NAME_MAX) {
      if (loginIpLocked(ctx)) return;
      noteLoginFailure(ctx);
      return send(ctx.res, 400, { error: 'invalid credentials' });
    }
    const uname = String(name || '').toLowerCase();
    const pass = String(password == null ? '' : password);
    const key = `login:${uname}:${clientIp(ctx)}`;
    const acctKey = `login-acct:${uname}`;
    if (loginIpLocked(ctx)) return;
    // Per-(user,IP) throttle PLUS a generous per-account cap, so rotating-IP guessing against one
    // account is still bounded across IPs. Both clear on a successful login.
    if (throttled(ctx, key, { max: 10, windowMs: 15 * 60000, lockMs: 15 * 60000 })) return;
    if (uname && throttled(ctx, acctKey, { max: 40, windowMs: 15 * 60000, lockMs: 15 * 60000 })) return;
    try {
      let r;
      try { r = auth.login(name, pass); }
      catch (e) {
        const trimmed = pass.trim();
        if (trimmed && trimmed !== pass) r = auth.login(name, trimmed);
        else throw e;
      }
      limiter.clear(key); limiter.clear(acctKey); send(ctx.res, 200, r);
    }
    catch { noteLoginFailure(ctx); send(ctx.res, 401, { error: 'invalid credentials' }); }
  },

  login2fa: async (ctx) => {
    const { challenge, code } = await readJson(ctx.req);
    // Keyed on the account inside the signed challenge, never on the raw text a caller can vary.
    const claims = auth.verifyToken(challenge, 'totp');
    const key = claims ? `login2fa:${claims.uid}` : `login2fa-bad:${clientIp(ctx)}`;
    if (throttled(ctx, key, { max: 10, windowMs: 15 * 60000, lockMs: 15 * 60000 })) return;
    try {
      const r = auth.completeTotpLogin(challenge, code);
      limiter.clear(key);
      send(ctx.res, 200, r);
    } catch (e) { send(ctx.res, 401, { error: e.message }); }
  },

  me: async (ctx) => {
    const s = settings.get();
    const sources = iptvSourcesFromSettings(s);
    const iptvAllowed = ctx.user.role === 'admin' || sources.some((src) => userCanAccessIptvSource(ctx.user, src));
    const me = { ...auth.publicUser(ctx.user), iptvAllowed, audiobooksAllowed: audiobooksAllowedFor(ctx.user, s) };
    me.profiles = (me.profiles || []).map((p) => profileWithAvatarUrl(ctx.user.id, p));
    send(ctx.res, 200, me);
  },

  meSecurity: async (ctx) => {
    send(ctx.res, 200, { twoFactor: auth.twoFactorStatus(ctx.user.id) });
  },

  // Latest published app version (cached server-side) — the client compares against its installed
  // build to decide whether to show the update prompt, without each device hitting GitHub directly.
  appLatest: async (ctx) => {
    try { send(ctx.res, 200, await appLatestVersion()); }
    catch { send(ctx.res, 200, { latest: '', error: 'version check unavailable' }); }
  },

  // In-place Windows Server self-update (admin-only): checks GitHub release checksums and updates
  // pure JS/web files under the already-signed node.exe so Windows Smart App Control never blocks it.
  serverUpdateStatus: async (ctx) => {
    try {
      const fresh = !!(ctx.url && ctx.url.searchParams && ctx.url.searchParams.get('fresh') === '1');
      send(ctx.res, 200, await selfUpdate.checkForServerUpdate({ fresh }));
    } catch (e) {
      send(ctx.res, 500, { error: e.message || 'server update check failed' });
    }
  },

  serverUpdateApply: async (ctx) => {
    try {
      const result = await selfUpdate.applyServerUpdate({});
      send(ctx.res, 200, result);
      if (result && result.ok && result.restarting) {
        setTimeout(async () => {
          try { await shutdown(); } catch {}
          process.exit(75); // non-zero exit triggers WinSW <onfailure action="restart"/> cleanly
        }, 400).unref();
      }
    } catch (e) {
      send(ctx.res, e.statusCode || 500, { error: e.message || 'server update failed' });
    }
  },

  password: async (ctx) => {
    const key = `pinset:${ctx.user.id}`;
    if (throttled(ctx, key, { max: 5, windowMs: 60000, lockMs: 60000 })) return;
    if (ctx.user.role === 'admin' && !profileCanUseAdmin(ctx.user, ctx)) return send(ctx.res, 403, { error: 'admin profile required' });
    const { oldPassword, newPassword } = await readJson(ctx.req);
    try { auth.changePassword(ctx.user.id, oldPassword, newPassword); limiter.clear(key); send(ctx.res, 200, { ok: true }); }
    catch (e) { send(ctx.res, 400, { error: e.message }); }
  },

  totpSetup: async (ctx) => {
    const b = await readJson(ctx.req);
    const key = `totp:${ctx.user.id}`;
    if (throttled(ctx, key, { max: 6, windowMs: 60000, lockMs: 60000 })) return;
    try { const r = auth.startTotpSetup(ctx.user.id, b.password); limiter.clear(key); send(ctx.res, 200, r); }
    catch (e) { send(ctx.res, e.message === 'admin only' ? 403 : 400, { error: e.message }); }
  },

  totpEnable: async (ctx) => {
    const b = await readJson(ctx.req);
    const key = `totp:${ctx.user.id}`;
    if (throttled(ctx, key, { max: 6, windowMs: 60000, lockMs: 60000 })) return;
    try { const r = auth.enableTotp(ctx.user.id, b.password, b.code); limiter.clear(key); send(ctx.res, 200, r); }
    catch (e) { send(ctx.res, e.message === 'admin only' ? 403 : 400, { error: e.message }); }
  },

  totpDisable: async (ctx) => {
    const b = await readJson(ctx.req);
    const key = `totp:${ctx.user.id}`;
    if (throttled(ctx, key, { max: 6, windowMs: 60000, lockMs: 60000 })) return;
    try { const r = auth.disableTotp(ctx.user.id, b.password, b.code); limiter.clear(key); send(ctx.res, 200, r); }
    catch (e) { send(ctx.res, e.message === 'admin only' ? 403 : 400, { error: e.message }); }
  },

  totpRecovery: async (ctx) => {
    const b = await readJson(ctx.req);
    const key = `totp:${ctx.user.id}`;
    if (throttled(ctx, key, { max: 6, windowMs: 60000, lockMs: 60000 })) return;
    try { const r = auth.regenerateTotpRecovery(ctx.user.id, b.password, b.code); limiter.clear(key); send(ctx.res, 200, r); }
    catch (e) { send(ctx.res, e.message === 'admin only' ? 403 : 400, { error: e.message }); }
  },

  profileAdd: async (ctx) => {
    const b = await readJson(ctx.req);
    // The caller's own level, read like localItemPayload: a PIN profile counts only with its proof.
    const proof = auth.verifyToken(ctx.req.headers['x-triboon-profile'], 'profile');
    const callerLevel = profileLevelFor(ctx.user, proof && proof.pid, ctx);
    const callerAllowsLiveTv = iptvAllowedForProfile(ctx.user, proof && proof.pid, ctx);
    // Only the password branch is a brute-force surface; a plain add stays unthrottled.
    const withPassword = b.password !== undefined && b.password !== null && b.password !== '';
    const key = `pinset:${ctx.user.id}`;
    if (withPassword && throttled(ctx, key, { max: 5, windowMs: 60000, lockMs: 60000 })) return;
    try {
      const p = auth.addProfile(ctx.user.id, {
        name: b.name, level: b.level, pin: b.pin, avatar: b.avatar,
        adminAccess: b.adminAccess === true,
        ...(b.allowLiveTv !== undefined ? { allowLiveTv: !!b.allowLiveTv } : {}),
        callerLevel, callerAllowsLiveTv, password: b.password,
      });
      if (withPassword) limiter.clear(key);
      send(ctx.res, 200, p);
    } catch (e) { send(ctx.res, 400, { error: e.message }); }
  },

  // ---- profile avatars ----
  // Built-in avatars are static files (web/avatars/avNN.svg) picked by id. A CUSTOM avatar is an
  // image uploaded from a phone/desktop browser: the client re-encodes to a small JPEG first, but
  // the server trusts nothing — hard size cap + magic-byte sniff (JPEG/PNG/WebP only; user-supplied
  // SVG served back is a script-injection vector), stored OUTSIDE the web root under data/avatars,
  // and served by a token-authed route with a sniffed (never client-declared) content type.
  profileAvatarPick: async (ctx) => {
    const b = await readJson(ctx.req);
    try {
      // Only a built-in id or null (clear) is accepted here — 'custom' is set exclusively by the
      // upload route, so a profile can never claim an image that was never uploaded.
      const av = (b.avatar === null || b.avatar === '' || b.avatar === undefined) ? null : String(b.avatar);
      if (av !== null && !/^av(0[1-9]|1\d|20)$/.test(av)) return send(ctx.res, 400, { error: 'unknown avatar' });
      const p = auth.setProfileAvatar(ctx.user.id, ctx.m[1], av);
      // Leaving custom (or clearing) drops the stored image so ./data never accumulates orphans.
      // Wait for the delete. The next request otherwise still finds the file and serves it.
      await fs.promises.rm(avatarFilePath(ctx.user.id, ctx.m[1]), { force: true }).catch(() => {});
      send(ctx.res, 200, profileWithAvatarUrl(ctx.user.id, p));
    } catch (e) { send(ctx.res, 400, { error: e.message }); }
  },

  profileAvatarUpload: async (ctx) => {
    let buf;
    try { buf = await readBody(ctx.req, 512 * 1024); }
    catch (e) { return send(ctx.res, e.status || 413, { error: 'image too large (512KB max — the app resizes before upload)' }); }
    const mime = sniffAvatarMime(buf);
    if (!mime || buf.length < 100) return send(ctx.res, 400, { error: 'image must be a JPEG, PNG, or WebP file' });
    const prof = (ctx.user.profiles || []).find((p) => p.id === ctx.m[1]);
    if (!prof) return send(ctx.res, 404, { error: 'unknown profile' });
    try {
      await fs.promises.mkdir(AVATARS_DIR, { recursive: true });
      await fs.promises.writeFile(avatarFilePath(ctx.user.id, ctx.m[1]), buf);
      const p = auth.setProfileAvatar(ctx.user.id, ctx.m[1], 'custom');
      send(ctx.res, 200, profileWithAvatarUrl(ctx.user.id, p));
    } catch (e) { send(ctx.res, 400, { error: e.message }); }
  },

  // <img> can't send headers, so this is stream-auth with the token bound to exactly one
  // avatar (same pattern as local library art). A full session token may only read its OWN
  // account's avatars — profile pictures are not cross-user browsable.
  profileAvatarServe: async (ctx) => {
    const uid = ctx.m[1], pid = ctx.m[2];
    if (!streamScopeOk(ctx, `avatar:${uid}:${pid}`)) return send(ctx.res, 401, { error: 'token not valid for this avatar' });
    if (ctx.claims.scope !== 'stream' && (!ctx.user || ctx.user.id !== uid)) return send(ctx.res, 403, { error: 'not your avatar' });
    let buf;
    try { buf = await fs.promises.readFile(avatarFilePath(uid, pid)); } catch { return send(ctx.res, 404, { error: 'no avatar' }); }
    const mime = sniffAvatarMime(buf) || 'application/octet-stream';
    ctx.res.writeHead(200, { 'content-type': mime, 'content-length': buf.length,
      'cache-control': 'private, max-age=86400', 'x-content-type-options': 'nosniff' });
    ctx.res.end(buf);
  },
  // Set/change/remove a profile PIN — gated on the ACCOUNT password (a kid with the session
  // open can't lift the lock), and rate-limited like any password check.
  profileSetPin: async (ctx) => {
    const b = await readJson(ctx.req);
    const key = `pinset:${ctx.user.id}`;
    if (throttled(ctx, key, { max: 5, windowMs: 60000, lockMs: 60000 })) return;
    try {
      const p = auth.setProfilePin(ctx.user.id, ctx.m[1], b.password, b.pin === undefined ? null : b.pin);
      limiter.clear(key);
      send(ctx.res, 200, { ...profileWithAvatarUrl(ctx.user.id, p), proof: auth.profileProof(ctx.user.id, ctx.m[1]) });
    } catch (e) { send(ctx.res, 400, { error: e.message }); }
  },

  // Rename / change level — account-password-gated like PINs (kids can't self-promote).
  profileEdit: async (ctx) => {
    const b = await readJson(ctx.req);
    const key = `pinset:${ctx.user.id}`; // shares the PIN throttle: same brute-force surface
    if (throttled(ctx, key, { max: 5, windowMs: 60000, lockMs: 60000 })) return;
    try {
      const p = auth.editProfile(ctx.user.id, ctx.m[1], b.password, {
        name: b.name, level: b.level,
        ...(b.adminAccess !== undefined ? { adminAccess: !!b.adminAccess } : {}),
        ...(b.allowLiveTv !== undefined ? { allowLiveTv: !!b.allowLiveTv } : {}),
      });
      limiter.clear(key);
      send(ctx.res, 200, profileWithAvatarUrl(ctx.user.id, p));
    } catch (e) { send(ctx.res, 400, { error: e.message }); }
  },

  profileDelete: async (ctx) => {
    const b = await readJson(ctx.req);
    const key = `pinset:${ctx.user.id}`;
    if (throttled(ctx, key, { max: 5, windowMs: 60000, lockMs: 60000 })) return;
    try {
      auth.deleteProfile(ctx.user.id, ctx.m[1], b.password);
      limiter.clear(key);
      // The custom avatar image goes with the profile (data/avatars must not accumulate orphans).
      await fs.promises.rm(avatarFilePath(ctx.user.id, ctx.m[1]), { force: true }).catch(() => {});
      // The profile's watch history goes with it — orphaned entries would resurface if a new
      // profile ever reused the id.
      const prefix = `${ctx.user.id}:${ctx.m[1]}:`;
      store.update('watch', {}, (all) => {
        for (const k of Object.keys(all)) if (k.startsWith(prefix)) delete all[k];
        return all;
      });
      store.update('prefs', {}, (all) => {
        delete all[`${ctx.user.id}:${ctx.m[1]}`];
        return all;
      });
      store.update('watchOrphans', {}, (all) => {
        for (const k of Object.keys(all)) if (k.startsWith(prefix)) delete all[k];
        return all;
      });
      send(ctx.res, 200, { ok: true });
    } catch (e) { send(ctx.res, 400, { error: e.message }); }
  },

  profileVerifyPin: async (ctx) => {
    const b = await readJson(ctx.req);
    // 4-digit PINs are trivially brute-forceable without a throttle: 5 tries/min, 60s lockout.
    const key = `pin:${ctx.user.id}:${ctx.m[1]}`;
    if (throttled(ctx, key, { max: 5, windowMs: 60000, lockMs: 60000 })) return;
    try {
      const ok = auth.verifyProfilePin(ctx.user.id, ctx.m[1], b.pin);
      if (ok) limiter.clear(key);
      send(ctx.res, 200, { ok, proof: ok ? auth.profileProof(ctx.user.id, ctx.m[1]) : undefined });
    }
    catch (e) { send(ctx.res, 400, { error: e.message }); }
  },

  status: async (ctx) => {
    const provs = providerList();
    const os = require('os');
    const isAdmin = profileCanUseAdmin(ctx.user, ctx);
    const body = {
      app: 'triboon', phase: 4, mounts: mounts.size,
      version: require('../package.json').version,
      streaming: streamingRuntimeProfile(),
      pipeline: pipeline.metricsSnapshot(),
      playback: playbackRuntimeStats(),
      indexers: (settings.get().indexers || []).length,
      debrid: normalizeDebridProviders(settings.get().debridProviders || []).filter((p) => p.enabled !== false).length,
      tmdb: !!settings.get().tmdbKey,
    };
    // Provider host/port + host OS/CPU/Node fingerprint are admin-only operational detail (the
    // Engine panel is admin). Regular users get counts + uptime, never the provider address or the
    // server's OS/Node fingerprint.
    if (isAdmin) {
      body.nntp = provs.length ? {
        host: provs[0].host, port: provs[0].port, tls: !!provs[0].tls,
        connections: provs[0].connections || 16, providers: provs.length,
        totalConnections: provs.reduce((n, p) => n + (p.connections || 16), 0),
      } : null;
      body.ffmpeg = detectFfmpeg() ? detectFfmpeg().version : null;
      body.encoder = detectEncoder() ? detectEncoder().kind : null;
      body.encoderHardware = encoderIsHardware();
      body.transcode4kHardwareOnly = transcode4kHardwareOnly();
      body.videoTranscodeEnabled = videoTranscodeEnabled();
      body.videoTranscodeEnvDisabled = videoTranscodeEnvDisabled();
      body.activeVideoTranscodes = activeVideoTranscodes();
      body.maxVideoTranscodes = maxVideoTranscodes();
      body.ffmpegThreads = ffmpegThreads();
      body.hlsMaxSegments = hlsMaxSegments();
      body.ytdlp = ytmusic.detectYtdlp() ? ytmusic.detectYtdlp().version : null;
      body.device = {
        os: `${os.type()} ${os.release()}`, arch: process.arch,
        cpus: os.cpus().length, memGb: +(os.totalmem() / 1e9).toFixed(1),
        node: process.version, uptimeSec: Math.floor(process.uptime()),
      };
    } else {
      body.nntp = provs.length ? { providers: provs.length } : null;
      body.device = { uptimeSec: Math.floor(process.uptime()) };
    }
    send(ctx.res, 200, body);
  },

  mount: async (ctx) => {
    if (throttleUserRoute(ctx, 'mount', { max: 8, windowMs: 60000, lockMs: 60000 })) return;
    const xml = (await readBody(ctx.req)).toString('utf8');
    const t0 = Date.now();
    const vf = await mountNzb(getPool(), xml);
    rememberMountOwner(vf, ctx.user.id);
    mounts.set(vf.id, vf);
    trimUserMounts(ctx.user.id, vf.id);
    vf.triage().catch((e) => console.error('[mount triage]', e.message));
    send(ctx.res, 200, mountPayload(vf, ctx.user.id, { mountMs: Date.now() - t0 }));
  },

  mounts: async (ctx) => send(ctx.res, 200, [...mounts.values()].map((v) => ({
    id: v.id, name: v.name, size: v.size, health: v.health, container: v.container,
    streamable: v.streamable, tags: v.tags,
    streamUrl: `/api/stream/${v.id}?t=${auth.streamToken(ctx.user.id, v.id)}`,
  }))),

  health: async (ctx) => {
    const vf = mounts.get(ctx.m[1]);
    if (!vf) return send(ctx.res, 404, { error: 'mount not found' });
    if (!mountAccessOk(ctx, vf)) return send(ctx.res, 404, { error: 'mount not found' });
    // A stall check only needs the verdict already in memory. triage() STATs usenet and would
    // steal lines while the picture is waiting. The player calls this when the picture has
    // already waited, and switches releases only if a piece was already marked dead.
    if (ctx.url.searchParams.get('cached') === '1' || typeof vf.triage !== 'function') {
      return send(ctx.res, 200, vf.health || { verdict: 'unverified' });
    }
    send(ctx.res, 200, await vf.triage());
  },

  search: async (ctx) => {
    const q = ctx.url.searchParams.get('q');
    if (!q) return send(ctx.res, 400, { error: 'q required' });
    if (throttleUserRoute(ctx, 'search', { max: 40, windowMs: 60000, lockMs: 60000 })) return;
    // Same age gate as play/prepare: a restricted profile cannot list sources for an over-level
    // title, and cannot omit tmdbId to skip the check (Sources always has the title identity).
    if (!(await maturityAllowsPlay(
      profileLevelFor(ctx.user, ctx.url.searchParams.get('profileId'), ctx),
      ctx.url.searchParams.get('tmdbId'),
      ctx.url.searchParams.get('mediaType')
    ))) return maturityBlockedResponse(ctx);
    // Facts first: the search must use the same release numbers Play would (brief 127).
    const facts = await catalogFactsFor(ctx.url.searchParams.get('year'), ctx.url.searchParams.get('tmdbId'), ctx.url.searchParams.get('mediaType'), ctx.url.searchParams.get('season'), ctx.url.searchParams.get('ep'));
    if (isMovieUnreleased(facts, ctx.url.searchParams.get('mediaType'))) return send(ctx.res, 200, { errors: [], camOnly: false, unreleased: true, releaseDate: facts.earliestReleaseDate || '', candidates: [] });
    const { candidates, errors } = await pipeline.search(
      playSearchParams({
        q,
        releaseEpisodes: facts.releaseEpisodes,
        imdbid: ctx.url.searchParams.get('imdbid') || facts.imdbid || undefined,
        tmdbId: ctx.url.searchParams.get('tmdbId') || undefined,
        tvdbid: ctx.url.searchParams.get('tvdbid') || facts.tvdbid || undefined,
        season: ctx.url.searchParams.get('season') || undefined,
        ep: ctx.url.searchParams.get('ep') || undefined,
        mediaType: ctx.url.searchParams.get('mediaType') || undefined,
        isAnime: facts.isAnime || undefined,
        originalTitle: ctx.url.searchParams.get('originalTitle') || undefined,
        aliases: ctx.url.searchParams.get('aliases') || undefined,
      }),
      playbackPolicyFor(ctx.user, {
        maxResolutionRank: ctx.url.searchParams.get('maxResolutionRank'),
        preferResolutionRank: ctx.url.searchParams.get('preferResolutionRank'),
        originalLanguage: ctx.url.searchParams.get('originalLanguage'),
        preferredAudioLanguage: ctx.url.searchParams.get('preferredAudioLanguage'),
        ...facts,
        season: ctx.url.searchParams.get('season'),
        ep: ctx.url.searchParams.get('ep'),
        mediaType: ctx.url.searchParams.get('mediaType'),
        tmdbId: ctx.url.searchParams.get('tmdbId'),
        caps: parseCapsQuery(ctx.url.searchParams.get('caps')),
      }),
      { includeAllSources: true }
    );
    const visible = visibleSourceDrawerCandidates(candidates);
    send(ctx.res, 200, {
      errors,
      // Sources is an override surface, not the auto-pick queue. Keep the best-ranked rows,
      // but also include the largest allowed rows so a 50GB cap really lets the admin choose
      // a 48-50GB release manually. Theater cams are hidden: Play already refuses them.
      camOnly: !showCamSources() && !visible.length && candidates.some(isCamCandidate),
      candidates: visible.map((c) => ({
        name: c.name, pickKey: c.pickKey, sizeBytes: c.sizeBytes, indexer: c.indexer, score: c.score,
        reasons: c.reasons, attributes: c.attributes, streamClass: c.streamClass, health: c.health,
        ...(c.sourceKind ? { sourceKind: c.sourceKind } : {}),
        ...(c.cached ? { cached: true } : {}),
        ...(c.runtimeMismatch ? { runtimeMismatch: c.runtimeMismatch } : {}),
      })),
    });
  },

  play: async (ctx) => {
    const body = await readJson(ctx.req);
    if (!body.q) return send(ctx.res, 400, { error: 'q required' });
    if (throttleUserRoute(ctx, 'play', { max: 20, windowMs: 60000, lockMs: 60000 })) return;
    extendPlayRouteTimeout(ctx);
    // Age restriction: a restricted profile cannot play a title above its maturity level, enforced
    // server-side (unbypassable) using the profile's stored level + the title's TMDB certification.
    // Run the cert lookup CONCURRENTLY with search+mount so its 300-600ms (on a TMDB cache miss)
    // overlaps the pipeline instead of serializing in front of it — the check is awaited before any
    // playable payload is sent, so the security guarantee is unchanged, and a denial discards the
    // speculative mount. Adult profiles resolve instantly (no lookup), so they pay nothing here.
    // .catch→true keeps it fail-open AND non-rejecting, so it can't become an unhandled rejection
    // if pipeline.play() throws first (the 502 path below never awaits it).
    const playMatLevel = profileLevelFor(ctx.user, body.profileId, ctx);
    const maturityAllowed = maturityAllowsPlay(playMatLevel, body.tmdbId, body.mediaType)
      .catch(() => playMatLevel > 2);
    const t0 = Date.now();
    const playWhy = String(body.why || '-').replace(/[^\w-]/g, '').slice(0, 24) || '-';
    const playReason = String(body.reason || '').replace(/[^\w .:-]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
    debug.log('play', `request q=${body.q} tmdb=${body.tmdbId || '-'} s${body.season || '-'}e${body.ep || '-'} why=${playWhy}${playReason ? ` reason="${playReason}"` : ''} client=${playbackClientKind(body.client) || '-'}`);
    // HD/UHD toggle: a per-play resolution preference may tighten the cap DOWNWARD, never
    // above the admin-set cap (Plex semantics — user picks within their ceiling).
    Object.assign(body, await catalogFactsFor(body.year, body.tmdbId, body.mediaType, body.season, body.ep));
    if (isMovieUnreleased(body, body.mediaType) && !body.pick && !body.pickKey) {
      return send(ctx.res, 404, {
        error: body.earliestReleaseDate ? `Coming soon — expected ${body.earliestReleaseDate}` : 'Coming soon — this movie has not been released yet',
        unreleased: true,
        releaseDate: body.earliestReleaseDate || '',
      });
    }
    const policy = playbackPolicyFor(ctx.user, body);
    // Explicit resolution pick (4K toggle): boost matching releases — but only within the cap,
    // so a capped user can't smuggle UHD past their ceiling via the preference.
    try {
      const playParams = {
        ...playSearchParams(body),
        pick: body.pick, pickKey: body.pickKey,
        pinnedResume: !!body.pinnedResume,
        sourceSort: /^(largest|smallest|best)$/i.test(String(body.sourceSort || ''))
          ? String(body.sourceSort).toLowerCase() : undefined,
        resumeFrac: resumeFracFromBody(body),
      };
      const { session, vf, candidate, attempts, relaxedResolution, searchMs } = await sharedUserPlay(
        ctx.user.id, playParams, policy, (signal) => pipeline.play(playParams, policy, {}, { signal }), ctx.res, playMatLevel
      );
      if (!(await maturityAllowed)) { discardDeniedMount(session, vf); return maturityBlockedResponse(ctx); }
      session.uid = ctx.user.id;
      session.lastSeen = Date.now();
      releaseUserPlaySessions(ctx.user.id, session.id);
      vf._q = body.q; // remembered for online subtitle search (release names match poorly)
      vf._subQuery = episodeSubtitleQuery(body.q, body.season, body.ep);
      vf._subEpisode = session.subEpisode = subtitleEpisodeFor(body, candidate, subtitleReleaseName(vf));
      vf._caps = parseCaps(body.caps); session.caps = vf._caps; // hardware claims ride the session
      armRuntimeCheck(vf, policy, candidate, body);
      rememberMountOwner(vf, ctx.user.id);
      trimUserMounts(ctx.user.id, vf.id);
      // Owner-facing read-ahead goal for THIS stream's resolution, so the native player can size
      // its OWN buffer from the Streaming-performance setting (clamped to device RAM) instead of a
      // hard-coded constant. The client already has size+duration to turn seconds into bytes.
      const __prof = streamingRuntimeProfile();
      const bufferGoalSec = (streamIsUhd(vf) ? __prof.buffer4kSec : __prof.buffer1080Sec) || 0;
      const mountMs = Date.now() - t0;
      const others = [];
      for (const m of mounts.values()) {
        if (!m || m === vf) continue;
        const label = m._local
          ? `disk ${m.name || 'file'}`
          : (m._releaseName || m.name || 'usenet file');
        others.push(String(label).replace(/[\r\n]+/g, ' ').slice(0, 80));
        if (others.length >= 3) break;
      }
      const also = others.length ? ` also="${others.join('; ')}"` : '';
      const where = noteStartupTime(vf, candidate, mountMs, searchMs, '', t0);
      debug.log('play', `ok "${candidate.name}" mount=${vf.id} session=${session.id} ms=${mountMs}${where} live=${mounts.size}${also}`);
      bindMountTrouble(vf);
      story.bindMount(vf.id, ctx.user.id, session.id, {
        title: body.q,
        file: candidate.name,
        text: `play why=${playWhy}${playReason ? ` reason="${playReason}"` : ''} file=${candidate.name}`,
      });
      if (vf._lastPlayOkAt && Date.now() - vf._lastPlayOkAt < 20000) {
        const named = others.length ? ` (${others.join('; ')})` : '';
        debug.issue(`started again in ${mountMs}ms — "${candidate.name}" — reason: the same file was opened again while ${mounts.size} files were already open${named}`);
      }
      vf._lastPlayOkAt = Date.now();
      send(ctx.res, 200, mountPayload(vf, ctx.user.id, {
        sessionId: session.id, mountMs,
        candidate: {
          name: candidate.name, pickKey: candidate.pickKey, score: candidate.score, indexer: candidate.indexer,
          reasons: candidate.reasons, attributes: candidate.attributes,
          ...(candidate.sourceKind ? { sourceKind: candidate.sourceKind } : {}),
          ...(vf.provider ? { provider: vf.provider } : {}),
          ...(candidate.cached ? { cached: true } : {}),
        },
        attempts,
        relaxedResolution: relaxedResolution || undefined,
        bufferGoalSec,
        // One file holds this episode and the one(s) before it (S05E14E15 for E15): the player starts
        // at this part (brief 127).
        episodePart: playEpisodePart(body, playParams, candidate),
      }));
    } catch (e) {
      // A maturity denial outranks a pipeline failure: a restricted profile must see "restricted",
      // not a generic playback error, whichever settled first (and it never leaks a source either way).
      if (!(await maturityAllowed)) return maturityBlockedResponse(ctx);
      const failDetail = playFailDetail(e);
      debug.fail('play', `could not start ${body && body.q || '-'} — ${failDetail}`);
      debug.issue(`could not start — "${body && body.q || 'playback'}" — reason: ${failDetail}`);
      debug.log('play', `fail q=${body && body.q || '-'} ${e.message || 'error'}`);
      const failEpTag = (body && body.mediaType === 'tv' && body.season != null && body.ep != null)
        ? ` S${String(body.season).padStart(2, '0')}E${String(body.ep).padStart(2, '0')}` : '';
      const failTitle = `${(body && body.q) || 'Playback'}${failEpTag}`;
      const failClient = playbackClientKind(body && body.client);
      story.note(ctx.user.id, `fail-${Date.now().toString(36)}`, `play failed${failClient ? ` [${failClient}]` : ''} — reason: ${failDetail}`, { title: failTitle });
      if (ctx.res.writableEnded || ctx.res.destroyed) return;
      send(ctx.res, 502, { error: e.message, summary: e.summary, attempts: e.attempts || [] });
    }
  },

  playbackIssue: async (ctx) => {
    const body = await readJson(ctx.req).catch(() => ({}));
    const kind = String(body.kind || '').toLowerCase();
    const allowed = {
      buffer: 'buffered',
      seek: 'skip waited',
      skip: 'skipped',
      subs: 'subtitle',
      source: 'source problem',
      crash: 'player crashed',
      drop: 'connection dropped',
      live: 'live tv stalled',
      hop: 'jumped back',
      trace: 'playback note',
      audio: 'audio',
      ui: 'app error',
      end: 'playback ended',
    };
    if (!Object.hasOwn(allowed, kind)) return send(ctx.res, 400, { error: 'kind required' });
    if (throttleUserRoute(ctx, 'playback-issue', { max: 40, windowMs: 60000 })) return;
    const clip = (v, n) => String(v == null ? '' : v).replace(/[\r\n]+/g, ' ').trim().slice(0, n);
    const sec = Math.max(0, Math.min(3600, Math.round(Number(body.sec) || 0)));
    const title = clip(body.title, 80);
    const file = clip(body.file, 140);
    const at = clip(body.at, 16);
    const reason = clip(body.detail, kind === 'ui' ? 260 : 180) || allowed[kind];
    const sessionId = clip(body.sessionId, 40);
    const where = at ? ` at ${at}` : '';
    const howLong = sec > 0 ? ` ${sec}s` : '';
    const name = file || title || (kind === 'ui' ? clip(body.screen, 40) || 'app' : 'playback');
    const who = title && file ? ` (${title})` : '';
    // Which client wrote it: a Windows and an Android box run the same page, only this tells them apart.
    const client = playbackClientKind(body.client);
    // A stall line without the usenet picture cannot be explained later. Add
    // the per-account line counts (host + numbers only, never credentials).
    const lines = (kind === 'buffer' || kind === 'seek' || kind === 'drop' || kind === 'source') ? usenetLinesSnapshot() : '';
    const baseLine = `${allowed[kind]}${howLong}${where} — "${name}"${who}${client ? ` [${client}]` : ''} — reason: ${reason}`;
    const logLine = `${baseLine}${lines ? ` — lines: ${lines}` : ''}`;
    const storyLine = (lines && profileCanUseAdmin(ctx.user, ctx)) ? logLine : baseLine;
    // A crashed player or a JavaScript error in the app is a failure, not play-by-play:
    // it is written even with debug logging off (deduped a minute at a time).
    if (kind === 'ui' || kind === 'crash') debug.fail(kind === 'ui' ? 'ui' : 'player', `${clip(body.device, 40) || 'client'}: ${logLine}`);
    debug.issue(logLine);
    if (sessionId) story.note(ctx.user.id, sessionId, storyLine, { title, at, file });
    else story.noteOpen(storyLine, ctx.user.id);
    send(ctx.res, 204);
  },

  playbackStory: async (ctx) => {
    send(ctx.res, 200, { text: story.recentText(ctx.user.id) });
  },

  playStop: async (ctx) => {
    const body = await readJson(ctx.req).catch(() => ({}));
    const id = String(body.sessionId || body.id || '').trim();
    if (!id) return send(ctx.res, 400, { error: 'sessionId required' });
    const session = pipeline.sessions.get(id);
    if (!session || (session.uid && session.uid !== ctx.user.id)) {
      debug.log('play', `stop session=${id} missing=true client=${playbackClientKind(body.client) || '-'}`);
      return send(ctx.res, 200, { ok: true, evicted: false });
    }
    const result = releasePlaySession(session, ctx.user.id, { keepPrepared: !!body.keepPrepared });
    story.note(ctx.user.id, id, `stop evicted=${!!result.evicted} keepPrepared=${!!body.keepPrepared}`);
    story.markStopped(ctx.user.id, id);
    console.log('[play] stop evicted=' + !!result.evicted);
    debug.log('play', `stop session=${id} evicted=${!!result.evicted} keepPrepared=${!!body.keepPrepared} live=${mounts.size} client=${playbackClientKind(body.client) || '-'}`);
    send(ctx.res, 200, { ok: true, evicted: !!result.evicted });
  },

  prepare: async (ctx) => {
    const body = await readJson(ctx.req);
    if (!body.q) return send(ctx.res, 400, { error: 'q required' });
    if (throttleUserRoute(ctx, 'prepare', { max: 20, windowMs: 60000, lockMs: 60000 })) return;
    // Same age gate as play() — don't even prewarm a mount for a restricted profile.
    if (!(await maturityAllowsPlay(profileLevelFor(ctx.user, body.profileId, ctx), body.tmdbId, body.mediaType))) {
      return maturityBlockedResponse(ctx);
    }
    const t0 = Date.now();
    const prepAc = new AbortController();
    ctx.res.once('close', () => { if (!ctx.res.writableEnded) prepAc.abort(); });
    Object.assign(body, await catalogFactsFor(body.year, body.tmdbId, body.mediaType, body.season, body.ep));
    if (prepAc.signal.aborted || guardUnreleasedPrepare(ctx, body)) return;
    const policy = playbackPolicyFor(ctx.user, body);
    try {
      const { vf, candidate, attempts, prepared, searchWarmed } = await pipeline.prepare(
        {
          ...playSearchParams(body),
          pick: body.pick, pickKey: body.pickKey,
          pinnedResume: !!body.pinnedResume,
          sourceSort: /^(largest|smallest|best)$/i.test(String(body.sourceSort || ''))
            ? String(body.sourceSort).toLowerCase() : undefined,
          resumeFrac: resumeFracFromBody(body),
          _signal: prepAc.signal,
        },
        policy,
        { nextUp: body.nextUp === true }
      );
      if (ctx.res.writableEnded || ctx.res.destroyed) return;
      if (vf) {
        vf._q = body.q;
        vf._subQuery = episodeSubtitleQuery(body.q, body.season, body.ep);
        vf._subEpisode = subtitleEpisodeFor(body, candidate, subtitleReleaseName(vf));
        vf._caps = parseCaps(body.caps);
        armRuntimeCheck(vf, policy, candidate, body);
        rememberMountOwner(vf, ctx.user.id);
        trimUserMounts(ctx.user.id, vf.id);
        // Warm track metadata in the background once head+tail warmup lands, so Play with Auto-CC
        // or surround audio gets instant /api/tracks (5ms instead of a 1.4s pre-handoff stall).
        // When resuming a title that will need remux (e.g. DTS-HD MA on a non-DTS TV), also
        // pre-warm the resume keyframe so /api/keyframe?before=1 hits in 1ms instead of 1.5-3s.
        const prepResumeSec = Number(body.resumeSeconds) > 0 ? Number(body.resumeSeconds) : 0;
        const warmPrepKeyframe = (uid) => {
          if (!(prepResumeSec > 0) || !vf.streamable || mounts.get(vf.id) !== vf) return;
          if (pipeline._hasActiveForeignPlayback(vf)) return;
          const aud0 = vf._tracks && vf._tracks.audio && vf._tracks.audio[0];
          const needsRemux = decidePlayback(vf.name, vf._caps || {}).method !== 'direct'
            || (aud0 && !audioCopyOk(aud0, vf._caps || {}));
          if (!needsRemux) return;
          vf._kfBefore = vf._kfBefore || new Map();
          const kfKey = Math.round(prepResumeSec * 1000);
          if (vf._kfBefore.has(kfKey)) return;
          const selfUrl = localMediaInput(vf) || `http://127.0.0.1:${server.address().port}/api/stream/${vf.id}?t=${auth.streamToken(uid, vf.id)}&priority=background`;
          const job = ffprobeKeyframeAtOrBefore(selfUrl, prepResumeSec).catch(() => null);
          vf._kfBefore.set(kfKey, job);
          job.then((k) => { if (!(Number.isFinite(k) && k >= 0)) vf._kfBefore.delete(kfKey); });
        };
        if (prepared && detectFfprobe() && !vf._tracks && !vf._tracksProbe && !vf._prepTrackTimer) {
          const uid = ctx.user.id;
          const probeDelayMs = vf.sourceKind === 'debrid' ? 150 : 600;
          vf._prepTrackTimer = setTimeout(() => {
            vf._prepTrackTimer = null;
            if (!vf.streamable || mounts.get(vf.id) !== vf || vf._tracks || vf._tracksProbe) return;
            if (pipeline._hasActiveForeignPlayback(vf)) return;
            probeMountTracks(vf, uid).then(() => warmPrepKeyframe(uid)).catch(() => {});
          }, probeDelayMs);
          if (typeof vf._prepTrackTimer.unref === 'function') vf._prepTrackTimer.unref();
        } else if (prepared && detectFfprobe() && vf._tracks && prepResumeSec > 0) {
          warmPrepKeyframe(ctx.user.id);
        }
      }
      // Native pre-cache: a prepared DIRECT-PLAY mount is offered to the client as a tokened
      // prefetch target (the Android shell caches the opening bytes so press-play starts from
      // disk). Direct play only: remux/transcode output is a fresh ffmpeg pipe per spawn, so its
      // bytes can never be cache-keyed. The budget comes from Streaming performance
      // (devicePreloadMb, 0 = off). The play-time stream URL carries a different token; the
      // client's cache key strips the query so these prefetched bytes still hit.
      let prefetch = null;
      const preloadMb = streamingRuntimeProfile().devicePreloadMb;
      if (vf && prepared && preloadMb > 0 && decidePlayback(vf.name, parseCaps(body.caps)).method === 'direct') {
        // The device pre-cache is not a viewer. As a plain range from byte 0 it was read on the
        // startup lane and counted as a player read, so every warm title on an Android box looked
        // "watched" for 2 minutes and every other warm-up stood aside. read-ahead is one of the
        // three lower priorities the stream route accepts; the shell's cache key drops the query.
        prefetch = { id: vf.id, streamUrl: `/api/stream/${vf.id}?t=${auth.streamToken(ctx.user.id, vf.id)}&priority=read-ahead`, size: vf.size, budgetMb: preloadMb };
      }
      send(ctx.res, 200, {
        prepared: !!prepared,
        ...(searchWarmed ? { searchWarmed: true } : {}),
        mountMs: Date.now() - t0,
        candidate: candidate ? { name: candidate.name, pickKey: candidate.pickKey, score: candidate.score, indexer: candidate.indexer } : null,
        attempts,
        prefetch: prefetch || undefined,
      });
      const missWhy = !prepared && attempts && attempts.length ? ` why=${String(attempts[attempts.length - 1].fail || '').slice(0, 80)}` : '';
      const prepState = prepared ? 'ready' : (searchWarmed ? 'search-warm' : 'miss');
      debug.log('prepare', `${prepState} q=${body.q} ms=${Date.now() - t0} name=${(candidate && candidate.name) || '-'}${missWhy}`);
    } catch (e) {
      if (!e.cachedFail) {
        debug.fail('play', `prepare failed ${body.q || '-'} — ${playFailDetail(e)}`);
        debug.log('prepare', `fail q=${body.q} ${e.message || 'error'}`);
      }
      if (ctx.res.writableEnded || ctx.res.destroyed) return;
      send(ctx.res, 502, { error: e.message, summary: e.summary, attempts: e.attempts || [] });
    }
  },

  advance: async (ctx) => {
    if (throttleUserRoute(ctx, 'advance', { max: 30, windowMs: 60000, lockMs: 60000 })) return;
    extendPlayRouteTimeout(ctx);
    const t0 = Date.now();
    try {
      const existing = pipeline.sessions.get(ctx.m[1]);
      if (!existing) return send(ctx.res, 404, { error: 'unknown play session', attempts: [] });
      if (existing.uid && existing.uid !== ctx.user.id) return send(ctx.res, 404, { error: 'unknown play session', attempts: [] });
      existing.uid = ctx.user.id;
      // The player sends its CURRENT position as a fraction so the replacement mount warms the
      // right byte window (see pipeline.advance). Empty body = old clients → original behavior.
      const b = await readJson(ctx.req).catch(() => ({}));
      // "Other versions" (brief 137 step 6): a deliberate pick of another release of this title,
      // resolved from this session's own ranked list (same rules as a Sources tap). Not a failure.
      const pickKey = b && typeof b.pickKey === 'string' ? b.pickKey.slice(0, 512) : '';
      if (b && b.pickKey !== undefined && !pickKey) return send(ctx.res, 400, { error: 'pickKey must be a string', attempts: [] });
      const { session, vf, candidate, attempts } = pickKey
        ? await pipeline.switchTo(ctx.m[1], pickKey, { resumeFrac: b.resumeFrac })
        : await pipeline.advance(ctx.m[1], {
        resumeFrac: b && b.resumeFrac,
        cause: b && b.cause === 'stall-repeat' ? 'stall-repeat' : undefined,
        // Log-only: what the player saw (e.g. "source health blocked (dead piece)"). Capped and redacted.
        reason: b && typeof b.reason === 'string' ? debug.redact(b.reason).slice(0, 120) : undefined,
      });
      vf._q = session.query && session.query.q;
      vf._subQuery = episodeSubtitleQuery(vf._q, session.query && session.query.season, session.query && session.query.ep);
      // The next copy is the same episode: keep the subtitle number of the file that plays.
      const subEp = session.subEpisode;
      vf._subEpisode = subEp ? subtitleEpisodeFor({ season: subEp.season, ep: subEp.tmdbEp, releaseEpisodes: [subEp.ep] }, null, subtitleReleaseName(vf)) : null;
      vf._caps = session.caps || {}; // same client, same hardware claims
      rememberMountOwner(vf, ctx.user.id);
      trimUserMounts(ctx.user.id, vf.id);
      send(ctx.res, 200, mountPayload(vf, ctx.user.id, {
        sessionId: session.id, mountMs: Date.now() - t0,
        candidate: {
          name: candidate.name, pickKey: candidate.pickKey, score: candidate.score, indexer: candidate.indexer,
          sourceKind: candidate.sourceKind || 'usenet', cached: !!candidate.cached, attributes: candidate.attributes,
          ...(vf.provider ? { provider: vf.provider } : {}),
        },
        attempts,
      }));
    } catch (e) {
      debug.fail('play', `next source failed — ${playFailDetail(e)}`);
      const status = e.message.includes('unknown') || e.message === 'picked source not found' ? 404
        : e.message === 'already playing that source' ? 409 : 502;
      send(ctx.res, status, { error: e.message, summary: e.summary, attempts: e.attempts || [] });
    }
  },

  // Tiny same-origin proxy for SMALL TMDB artwork so the client can canvas-read pixel colors
  // (the ambient per-title glow): image.tmdb.org blocks cross-origin canvas reads, and the server
  // must not learn image decoding (zero-dependency rule) — the CLIENT averages the pixels, this
  // route only relays bytes. Locked to thumb-sized variants of a plain TMDB asset path, so it can
  // never be used as a general fetch proxy. In-memory cache keeps repeat focus walks free.
  artProxy: async (ctx) => {
    const p = String(ctx.url.searchParams.get('path') || '');
    if (!/^\/w(92|154|185)\/[A-Za-z0-9]+\.(jpg|png)$/.test(p)) {
      return send(ctx.res, 400, { error: 'path must be a small TMDB image path (/w92/<id>.jpg)' });
    }
    global.__artCache = global.__artCache || new Map();
    let hit = global.__artCache.get(p);
    if (!hit) {
      try {
        const r = await fetchUrlExt(`https://image.tmdb.org/t/p${p}`, { timeoutMs: 8000, maxBytes: 512 * 1024 });
        if (r.status !== 200) return send(ctx.res, 502, { error: `art upstream ${r.status}` });
        hit = { body: r.body, type: p.endsWith('.png') ? 'image/png' : 'image/jpeg' };
        if (global.__artCache.size > 500) global.__artCache.clear();
        global.__artCache.set(p, hit);
      } catch (e) {
        return send(ctx.res, 502, { error: 'art upstream unreachable' });
      }
    }
    ctx.res.writeHead(200, { 'content-type': hit.type, 'cache-control': 'private, max-age=86400', 'content-length': hit.body.length });
    ctx.res.end(hit.body);
  },

  tmdbProxy: async (ctx) => {
    try {
      // Restricted profiles (G/PG/PG-13/R) get an authoritative catalog filter so over-cap,
      // unrated (for G/PG/PG-13), adult, and explicit-keyword titles never appear at all (no covers).
      const pf = ctx.url.searchParams.get('_pf');
      const level = profileLevelFor(ctx.user, pf !== null ? pf : null, ctx);
      const rawPath = ctx.m[1] || '';
      if (rawPath.startsWith('/') || /\/\//.test(rawPath)) return send(ctx.res, 400, { error: 'bad tmdb path' });
      const normPath = rawPath.replace(/^\/+|\/+$/g, '');
      const cacheHeaders = {
        'cache-control': level < 4 ? 'private, no-store' : 'private, max-age=600',
        vary: 'Authorization, x-triboon-profile',
      };
      // Gate BOTH title details AND all sub-resources (/images, /videos, /credits, /season/1, etc.).
      const detailMatch = /^(movie|tv)\/(\d+)(?:\/|$)/i.exec(normPath);
      if (level < 4 && detailMatch) {
        const ok = await maturityAllowsPlay(level, detailMatch[2], detailMatch[1].toLowerCase());
        if (!ok) return maturityBlockedResponse(ctx);
      }
      const p = new URLSearchParams(ctx.url.search);
      if (pf !== null) p.delete('_pf');
      if (level <= 2 && /^search\//i.test(normPath) && isExplicitTextForLevel(level, p.get('query') || '')) {
        return send(ctx.res, 200, { page: 1, total_pages: 0, total_results: 0, results: [] }, cacheHeaders);
      }
      if (level < 4 && /^(search|discover)\//i.test(normPath)) {
        p.set('include_adult', 'false');
      }
      const qs = p.toString().replace(/\+/g, '%20');
      const search = qs ? '?' + qs : '';
      const data = await tmdbSearchWithCloseHint(normPath, search);
      if (level < 4 && /^person\/\d+(?:\/|$)/i.test(normPath) && data && data.adult === true) {
        return maturityBlockedResponse(ctx);
      }
      // If a full detail response includes ratings+keywords, populate maturityCertCache for free.
      if (detailMatch && /^(movie|tv)\/\d+$/i.test(normPath) && data && (data.release_dates || data.content_ratings)) {
        recordMaturityFromTmdb(detailMatch[1].toLowerCase(), detailMatch[2], data);
      }
      let defaultType = null;
      if (/^search\/person/i.test(normPath)) defaultType = 'person';
      else if (/^search\/collection/i.test(normPath)) defaultType = 'collection';
      else if (/^(search|discover)\/movie/i.test(normPath) || /^movie\//i.test(normPath)) defaultType = 'movie';
      else if (/^(search|discover)\/tv/i.test(normPath) || /^tv\//i.test(normPath)) defaultType = 'tv';
      const out = level < 4
        ? await maturityFilterList(level, data, { defaultType, skipPosterless: /^search\//i.test(normPath) })
        : data;
      send(ctx.res, 200, out, cacheHeaders);
    } catch (e) { send(ctx.res, e.status || 500, { error: e.message }); }
  },

  // Audiobook metadata proxy (Audible catalog search + Audnexus detail/chapters). Admin configures
  // nothing here — it's a free, keyless upstream, so these are plain user-tier proxies like tmdb.
  audibleSearch: async (ctx) => {
    if (!audiobooksAllowedFor(ctx.user)) return send(ctx.res, 403, { error: 'audiobooks are disabled for your account' });
    const q = ctx.url.searchParams.get('q');
    if (!q) return send(ctx.res, 400, { error: 'q required' });
    const pf = ctx.url.searchParams.get('_pf');
    const matLevel = profileLevelFor(ctx.user, pf !== null ? pf : null, ctx);
    if (isExplicitTextForLevel(matLevel, q)) return send(ctx.res, 200, { results: [] }, { 'cache-control': 'private, no-store' });
    if (throttleUserRoute(ctx, 'audible-search', { max: 40, windowMs: 60000, lockMs: 60000 })) return;
    try {
      const raw = await audible.search(q, ctx.url.searchParams.get('region') || undefined);
      const rows = matLevel < 3 ? (raw || []).filter((b) => !isExplicitAudiobookForLevel(matLevel, b)) : raw;
      send(ctx.res, 200, { results: rows }, { 'cache-control': matLevel < 4 ? 'private, no-store' : 'private, max-age=600', vary: 'Authorization, x-triboon-profile' });
    } catch (e) { send(ctx.res, e.status || 500, { error: e.message }); }
  },
  // Discovery rows: browse the catalog with no keyword. sort ∈ {bestsellers,new}; optional genre.
  audibleBrowse: async (ctx) => {
    if (!audiobooksAllowedFor(ctx.user)) return send(ctx.res, 403, { error: 'audiobooks are disabled for your account' });
    const region = ctx.url.searchParams.get('region') || undefined;
    const sortRaw = String(ctx.url.searchParams.get('sort') || '').toLowerCase();
    const pf = ctx.url.searchParams.get('_pf');
    const matLevel = profileLevelFor(ctx.user, pf !== null ? pf : null, ctx);
    const cacheHdrs = { 'cache-control': matLevel < 4 ? 'private, no-store' : 'private, max-age=1800', vary: 'Authorization, x-triboon-profile' };
    try {
      // "charts" = the real Audible best-seller charts (scraped + enriched); fall back to the
      // BestSellers sort if the charts page yields nothing.
      if (sortRaw === 'charts') {
        let rows = await audible.charts(region);
        if (!rows.length) rows = await audible.browse({ sort: 'BestSellers', region });
        if (matLevel < 3) rows = (rows || []).filter((b) => !isExplicitAudiobookForLevel(matLevel, b));
        return send(ctx.res, 200, { results: rows }, cacheHdrs);
      }
      const SORTS = { bestsellers: 'BestSellers', new: '-ReleaseDate', popular: 'BestSellers' };
      const sort = Object.hasOwn(SORTS, sortRaw) ? SORTS[sortRaw] : 'BestSellers';
      const category = (ctx.url.searchParams.get('category') || '').replace(/[^0-9]/g, '') || null;
      const releasedOnly = ctx.url.searchParams.get('released') === '1' || sortRaw === 'new';
      let rows = await audible.browse({ sort, categoryId: category, region, releasedOnly });
      if (matLevel < 3) rows = (rows || []).filter((b) => !isExplicitAudiobookForLevel(matLevel, b));
      send(ctx.res, 200, { results: rows }, cacheHdrs);
    } catch (e) { send(ctx.res, e.status || 500, { error: e.message }); }
  },
  audibleBook: async (ctx) => {
    if (!audiobooksAllowedFor(ctx.user)) return send(ctx.res, 403, { error: 'audiobooks are disabled for your account' });
    const pf = ctx.url.searchParams.get('_pf');
    const matLevel = profileLevelFor(ctx.user, pf !== null ? pf : null, ctx);
    try {
      const book = await audible.book(ctx.m[1], ctx.url.searchParams.get('region') || undefined);
      if (matLevel < 3 && isExplicitAudiobookForLevel(matLevel, book)) return maturityBlockedResponse(ctx);
      send(ctx.res, 200, book, { 'cache-control': matLevel < 4 ? 'private, no-store' : 'private, max-age=3600', vary: 'Authorization, x-triboon-profile' });
    } catch (e) { send(ctx.res, e.status || 500, { error: e.message }); }
  },
  audibleChapters: async (ctx) => {
    if (!audiobooksAllowedFor(ctx.user)) return send(ctx.res, 403, { error: 'audiobooks are disabled for your account' });
    try {
      const chaps = await audible.chapters(ctx.m[1], ctx.url.searchParams.get('region') || undefined);
      if (!chaps) return send(ctx.res, 404, { error: 'no chapter data' });
      send(ctx.res, 200, chaps, { 'cache-control': 'private, max-age=3600' });
    } catch (e) { send(ctx.res, e.status || 500, { error: e.message }); }
  },

  // Public-domain audiobooks (LibriVox + Internet Archive) — free, legal, directly streamable.
  // pubaudio (LibriVox/Internet Archive) has NO client-independent cache and its upstreams are slow
  // (LibriVox ~12s), so the "Free Classics" rows + free search hit them live on EVERY audiobooks
  // open — the main "audiobooks load slowly" cause. Cache results in the store for 24h (public-domain
  // lists are effectively static) so after the first fetch it's an instant disk hit for all users.
  pubaudioSearch: async (ctx) => {
    if (!audiobooksAllowedFor(ctx.user)) return send(ctx.res, 403, { error: 'audiobooks are disabled for your account' });
    const q = ctx.url.searchParams.get('q');
    if (!q) return send(ctx.res, 400, { error: 'q required' });
    const pf = ctx.url.searchParams.get('_pf');
    const matLevel = profileLevelFor(ctx.user, pf !== null ? pf : null, ctx);
    const cacheHdrs = { 'cache-control': matLevel < 4 ? 'private, no-store' : 'private, max-age=1800', vary: 'Authorization, x-triboon-profile' };
    if (isExplicitTextForLevel(matLevel, q)) return send(ctx.res, 200, { results: [] }, { 'cache-control': 'private, no-store', vary: 'Authorization, x-triboon-profile' });
    const cacheKey = 'search:' + q.toLowerCase();
    const hit = store.read('pubaudio-cache', {})[cacheKey];
    if (hit && Date.now() - hit.at < 24 * 3600 * 1000) {
      const rows = matLevel < 3 ? (hit.data || []).filter((b) => !isExplicitAudiobookForLevel(matLevel, b)) : hit.data;
      return send(ctx.res, 200, { results: rows, cached: true }, cacheHdrs);
    }
    if (throttleUserRoute(ctx, 'pubaudio-search', { max: 40, windowMs: 60000, lockMs: 60000 })) return;
    try {
      const results = await pubaudio.search(q);
      if (Array.isArray(results) && results.length) pubaudioCacheSet(cacheKey, results);
      const rows = matLevel < 3 ? (results || []).filter((b) => !isExplicitAudiobookForLevel(matLevel, b)) : results;
      send(ctx.res, 200, { results: rows }, cacheHdrs);
    }
    catch (e) { send(ctx.res, e.status || 502, { error: e.message }); }
  },
  pubaudioBrowse: async (ctx) => {
    if (!audiobooksAllowedFor(ctx.user)) return send(ctx.res, 403, { error: 'audiobooks are disabled for your account' });
    const genre = ctx.url.searchParams.get('genre');
    if (!genre) return send(ctx.res, 400, { error: 'genre required' });
    const pf = ctx.url.searchParams.get('_pf');
    const matLevel = profileLevelFor(ctx.user, pf !== null ? pf : null, ctx);
    const cacheHdrs = { 'cache-control': matLevel < 4 ? 'private, no-store' : 'private, max-age=3600', vary: 'Authorization, x-triboon-profile' };
    if (isExplicitTextForLevel(matLevel, genre)) return send(ctx.res, 200, { results: [] }, { 'cache-control': 'private, no-store', vary: 'Authorization, x-triboon-profile' });
    const cacheKey = 'browse:' + genre.toLowerCase();
    const hit = store.read('pubaudio-cache', {})[cacheKey];
    if (hit && Date.now() - hit.at < 24 * 3600 * 1000) {
      const rows = matLevel < 3 ? (hit.data || []).filter((b) => !isExplicitAudiobookForLevel(matLevel, b)) : hit.data;
      return send(ctx.res, 200, { results: rows, cached: true }, cacheHdrs);
    }
    try {
      const results = await pubaudio.browseLibrivox(genre);
      if (Array.isArray(results) && results.length) pubaudioCacheSet(cacheKey, results);
      const rows = matLevel < 3 ? (results || []).filter((b) => !isExplicitAudiobookForLevel(matLevel, b)) : results;
      send(ctx.res, 200, { results: rows }, cacheHdrs);
    }
    catch (e) { send(ctx.res, e.status || 502, { error: e.message }); }
  },
  // Cheap, 24h-cached "is this book on usenet?" probe so discovery can hide dead-end titles.
  audiobookAvailable: async (ctx) => {
    if (!audiobooksAllowedFor(ctx.user)) return send(ctx.res, 403, { error: 'audiobooks are disabled for your account' });
    const title = ctx.url.searchParams.get('title');
    if (!title) return send(ctx.res, 400, { error: 'title required' });
    if (!pipeline.hasAudiobookSources()) {
      return send(ctx.res, 200, { available: false, noSources: true });
    }
    const author = ctx.url.searchParams.get('author') || '';
    const cacheKey = (title + '|' + author).toLowerCase();
    const cache = store.read('audiobook-avail', {});
    const hit = cache[cacheKey];
    if (hit && Date.now() - hit.at < 24 * 3600 * 1000) return send(ctx.res, 200, { available: hit.available, cached: true });
    if (throttleUserRoute(ctx, 'audiobook-avail', { max: 120, windowMs: 60000, lockMs: 30000 })) return;
    let available = false;
    let transient = false;
    try { available = await pipeline.isAvailable({ title, author }); } catch { transient = true; }
    if (!transient) {
      store.update('audiobook-avail', {}, (c) => {
        c[cacheKey] = { at: Date.now(), available };
        const ks = Object.keys(c);
        if (ks.length > 4000) for (const k of ks.slice(0, ks.length - 3000)) delete c[k];
        return c;
      });
    }
    send(ctx.res, 200, transient ? { available: false, transient: true } : { available });
  },
  pubaudioTracks: async (ctx) => {
    if (!audiobooksAllowedFor(ctx.user)) return send(ctx.res, 403, { error: 'audiobooks are disabled for your account' });
    const source = ctx.url.searchParams.get('source');
    const id = ctx.url.searchParams.get('id');
    if (!source || !id) return send(ctx.res, 400, { error: 'source and id required' });
    try {
      const raw = await pubaudio.tracks(source, id);
      if (!raw.length) return send(ctx.res, 404, { error: 'no audio tracks' });
      // Proxy allowlisted public-domain MP3s same-origin so strict `media-src 'self' blob:` CSP
      // works cleanly on every browser, PWA, and WebView without opening external media origins.
      const tracks = raw.map((t) => {
        const sub = `pubaudio:${require('crypto').createHash('sha256').update(String(t.url)).digest('hex').slice(0, 24)}`;
        const tok = auth.streamToken(ctx.user.id, sub);
        return { ...t, url: `/api/pubaudio/stream?u=${encodeURIComponent(t.url)}&t=${encodeURIComponent(tok)}` };
      });
      send(ctx.res, 200, { tracks }, { 'cache-control': 'private, max-age=1800' });
    } catch (e) { send(ctx.res, e.status || 502, { error: e.message }); }
  },
  pubaudioStream: async (ctx) => {
    if (!audiobooksAllowedFor(ctx.user)) return send(ctx.res, 403, { error: 'audiobooks are disabled for your account' });
    const target = String(ctx.url.searchParams.get('u') || '').trim();
    if (!target || !pubaudio.isAllowedPubUrl(target)) return send(ctx.res, 400, { error: 'invalid audio url' });
    const expectedSub = `pubaudio:${require('crypto').createHash('sha256').update(target).digest('hex').slice(0, 24)}`;
    if (ctx.claims.scope === 'stream' && ctx.claims.sub !== expectedSub) {
      return send(ctx.res, 401, { error: 'token not valid for this audio track' });
    }
    try { ctx.req.setTimeout(0); ctx.res.setTimeout(0); if (ctx.req.socket) ctx.req.socket.setTimeout(0); } catch {}
    const isHead = ctx.req.method === 'HEAD';
    const range = ctx.req.headers.range || null;
    let activeUpstream = null;
    let closed = false;
    ctx.res.once('close', () => {
      if (!ctx.res.writableEnded) {
        closed = true;
        if (activeUpstream) { try { activeUpstream.destroy(); } catch {} activeUpstream = null; }
      }
    });
    const pipeHop = (rawUrl, hops = 0) => {
      if (closed || ctx.res.destroyed) return;
      if (hops > 5 || !pubaudio.isAllowedPubUrl(rawUrl)) {
        if (!ctx.res.headersSent) send(ctx.res, 502, { error: 'blocked audio redirect' });
        return;
      }
      let u;
      try { u = new URL(rawUrl); } catch { if (!ctx.res.headersSent) send(ctx.res, 400, { error: 'bad url' }); return; }
      const headers = { 'user-agent': 'Triboon/1.0' };
      if (range) headers.range = range;
      const client = u.protocol === 'http:' ? http : https;
      const upstream = client.request(u, { method: isHead ? 'HEAD' : 'GET', headers }, (up) => {
        if ([301, 302, 303, 307, 308].includes(up.statusCode) && up.headers.location) {
          up.resume();
          let nextUrl = '';
          try { nextUrl = new URL(up.headers.location, u).toString(); } catch { nextUrl = ''; }
          return pipeHop(nextUrl, hops + 1);
        }
        try { upstream.setTimeout(0); } catch {}
        if (up.statusCode >= 400) {
          up.resume();
          if (!ctx.res.headersSent) send(ctx.res, 502, { error: `upstream ${up.statusCode}` });
          return;
        }
        const h = {
          'content-type': up.headers['content-type'] || 'audio/mpeg',
          'accept-ranges': 'bytes',
          'cache-control': 'private, max-age=3600',
        };
        for (const k of ['content-length', 'content-range']) if (up.headers[k]) h[k] = up.headers[k];
        ctx.res.writeHead(up.statusCode === 206 ? 206 : 200, h);
        if (isHead) { up.resume(); ctx.res.end(); return; }
        up.on('error', () => { try { ctx.res.destroy(); } catch {} });
        up.pipe(ctx.res);
      });
      activeUpstream = upstream;
      upstream.setTimeout(20000, () => { try { upstream.destroy(new Error('upstream timeout')); } catch {} });
      upstream.on('error', () => {
        if (!ctx.res.headersSent && !closed && !ctx.res.destroyed) send(ctx.res, 502, { error: 'audio upstream failed' });
        else { try { ctx.res.destroy(); } catch {} }
      });
      upstream.end();
    };
    pipeHop(target, 0);
  },

  // Audiobook Sources drawer: search usenet for a book by title+author (Audio>Audiobook category),
  // ranked by the audiobook scorer. Same shape as /api/search so the drawer UI is shared.
  audiobookSearch: async (ctx) => {
    if (!audiobooksAllowedFor(ctx.user)) return send(ctx.res, 403, { error: 'audiobooks are disabled for your account' });
    const title = ctx.url.searchParams.get('title');
    if (!title) return send(ctx.res, 400, { error: 'title required' });
    const pf = ctx.url.searchParams.get('_pf');
    const matLevel = profileLevelFor(ctx.user, pf !== null ? pf : null, ctx);
    const author = ctx.url.searchParams.get('author') || '';
    if (matLevel < 3 && isExplicitAudiobookForLevel(matLevel, { title, subtitle: author })) {
      return send(ctx.res, 200, { errors: [], candidates: [] });
    }
    if (throttleUserRoute(ctx, 'audiobook-search', { max: 40, windowMs: 60000, lockMs: 60000 })) return;
    try {
      const { candidates, errors } = await pipeline.searchAudiobook({
        title, author,
      });
      send(ctx.res, 200, {
        errors,
        candidates: candidates.map((c) => ({
          name: c.name, pickKey: c.pickKey, sizeBytes: c.sizeBytes, indexer: c.indexer,
          score: c.score, reasons: c.reasons, attributes: c.attributes, health: c.health,
          ...(c.sourceKind ? { sourceKind: c.sourceKind } : {}),
          ...(c.cached ? { cached: true } : {}),
        })),
      });
    } catch (e) { send(ctx.res, 502, { error: e.message }); }
  },

  // Press-play an audiobook: mount the best (or explicitly picked) release and return a stream URL,
  // exactly like /api/play. Auto-advance uses the shared /api/advance/:id route.
  audiobookPlay: async (ctx) => {
    if (!audiobooksAllowedFor(ctx.user)) return send(ctx.res, 403, { error: 'audiobooks are disabled for your account' });
    const body = await readJson(ctx.req);
    if (!body.title) return send(ctx.res, 400, { error: 'title required' });
    const pf = body.profileId !== undefined ? body.profileId : ctx.url.searchParams.get('_pf');
    const matLevel = profileLevelFor(ctx.user, pf !== null && pf !== undefined ? pf : null, ctx);
    if (matLevel < 3 && isExplicitAudiobookForLevel(matLevel, { title: body.title, subtitle: body.author || '' })) {
      return maturityBlockedResponse(ctx);
    }
    if (throttleUserRoute(ctx, 'audiobook-play', { max: 20, windowMs: 60000, lockMs: 60000 })) return;
    extendPlayRouteTimeout(ctx);
    const t0 = Date.now();
    try {
      const { session, vf, candidate, attempts } = await pipeline.playAudiobook({
        title: body.title, author: body.author || '', pick: body.pick, pickKey: body.pickKey,
        resumeFrac: Math.max(0, Math.min(1, Number(body.resumeFrac) || 0)),
      });
      session.uid = ctx.user.id;
      vf._q = `${body.author || ''} ${body.title}`.trim();
      rememberMountOwner(vf, ctx.user.id);
      trimUserMounts(ctx.user.id, vf.id);
      send(ctx.res, 200, mountPayload(vf, ctx.user.id, {
        sessionId: session.id, mountMs: Date.now() - t0,
        candidate: {
          name: candidate.name, pickKey: candidate.pickKey, score: candidate.score, indexer: candidate.indexer,
          reasons: candidate.reasons, attributes: candidate.attributes,
          ...(candidate.sourceKind ? { sourceKind: candidate.sourceKind } : {}),
          ...(vf.provider ? { provider: vf.provider } : {}),
          ...(candidate.cached ? { cached: true } : {}),
        },
        attempts,
      }));
    } catch (e) {
      if (ctx.res.writableEnded || ctx.res.destroyed) return;
      send(ctx.res, 502, { error: e.message, summary: e.summary, attempts: e.attempts || [] });
    }
  },

  // Custom libraries = admin-curated saved discover queries shown in the rail.
  // Libraries can be restricted to specific users (users[] of ids; empty/missing = everyone).
  // Admins always see every library (they manage them).
  librariesList: async (ctx) => {
    const list = store.read('libraries', { list: [] }).list
      .filter((l) => ctx.user.role === 'admin' || !(l.users && l.users.length) || l.users.includes(ctx.user.id));
    send(ctx.res, 200, list);
  },
  libraryCreate: async (ctx) => {
    const b = await readJson(ctx.req);
    const KINDS = ['movie', 'tv', 'sports', 'music', 'other'];
    const kind = KINDS.includes(b.kind) ? b.kind : (b.mediaType === 'tv' ? 'tv' : 'movie');
    if (!b.name) return send(ctx.res, 400, { error: 'name required' });
    if (b.mediaType !== undefined && !['movie', 'tv'].includes(b.mediaType) && !b.kind) {
      return send(ctx.res, 400, { error: 'name and mediaType (movie|tv) required' });
    }
    const ICONS = ['auto', 'movie', 'tv', 'star', 'heart', 'fire', 'sparkle'];
    const lib = {
      id: require('crypto').randomBytes(5).toString('hex'),
      name: String(b.name).slice(0, 40),
      kind, mediaType: kind === 'tv' ? 'tv' : 'movie', // mediaType keeps smart views working
      genreId: b.genreId ? String(b.genreId) : null,
      sort: typeof b.sort === 'string' ? b.sort : 'popularity.desc',
      path: b.path ? String(b.path).slice(0, 300) : null, // local folder → scannable
      icon: ICONS.includes(b.icon) ? b.icon : 'auto',     // rail icon (auto = derive from kind)
      users: Array.isArray(b.users) ? b.users.map(String).slice(0, 100) : [], // empty = everyone
      tmdbMatch: b.tmdbMatch === 'local' ? 'local' : 'auto', // local folder only; smart views ignore
    };
    store.update('libraries', { list: [] }, (s) => { s.list.push(lib); return s; });
    send(ctx.res, 200, lib);
  },

  // ---- IPTV v2: M3U or Xtream Codes API; EPG now/next; per-user favorites ----
  iptvChannels: async (ctx) => {
    const pf = ctx.url.searchParams.get('_pf');
    if (!iptvAllowedForProfile(ctx.user, pf !== null ? pf : null, ctx)) {
      return send(ctx.res, 200, { configured: false, sources: [], channels: [], disabledForProfile: true });
    }
    const s = settings.get();
    const sources = iptvSourcesForUser(ctx.user, s);
    if (!sources.length) return send(ctx.res, 200, { configured: false, sources: [], channels: [] });
    try {
      const { channels, sourceErrors } = await loadIptvChannelState(sources);
      const favList = (store.read('iptvfavs', {})[ctx.user.id]) || [];
      const favs = new Set(favList);
      const deviceClaim = iptvDeviceClaim(ctx);
      // Admin-enforced hidden categories are stripped server-side for regular users AND for
      // restricted profiles (even on an admin account). For any profile below No limit (G/PG/PG-13/R),
      // Adult/XXX/18+/Sex channels are also stripped automatically so kids/teens never see or search them.
      const matLevel = profileLevelFor(ctx.user, pf !== null ? pf : null, ctx);
      const isAdminUnrestricted = ctx.user.role === 'admin' && matLevel >= 4;
      const globalHiddenList = s.iptvHiddenGroups || [];
      const globalHidden = new Set(globalHiddenList);
      const favOnly = !!ctx.url.searchParams.get('fav');
      // ?limit=N → first N rows after filters. Android WebView cannot JSON.parse a 20k-row
      // playlist; Live TV start/zap only needs a short slice. Cap at 200.
      const rawLimit = parseInt(ctx.url.searchParams.get('limit'), 10);
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, rawLimit) : 0;
      const includeUrls = ctx.url.searchParams.get('lean') !== '1';
      const hiddenGroups = (store.read('iptvgroups', {})[ctx.user.id]) || [];
      const redactedSources = sources.map(redactIptvSource);
      const hasEpg = sources.some((src) => !!(xmltvGuideUrl(src) || src.iptvMode === 'xtream'));

      // Pre-serialized + pre-gzipped bounded cache for lean channel lists (all modern clients use
      // ?lean=1 and hydrate playback URLs per-channel via /api/iptv/play/:idx). On a 10k-channel
      // lineup, re-mapping + JSON.stringify + gzip on every Live TV open costs ~40-490ms and tens
      // of MB of V8 churn per request; serving the cached gzip Buffer drops it to ~1ms / 0 churn.
      if (!includeUrls) {
        const metaSig = idHash(JSON.stringify([
          redactedSources,
          sourceErrors,
          hasEpg,
          favList,
          hiddenGroups,
          globalHiddenList,
        ]));
        const cacheKey = `${iptvChannelsVersion(channels)}:${channels.length}:${ctx.user.id}:${matLevel}:${isAdminUnrestricted ? 1 : 0}:${favOnly ? 1 : 0}:${limit}:${metaSig}`;
        let entry = iptvLeanResponseCache.get(cacheKey);
        if (entry) {
          // Refresh LRU position.
          iptvLeanResponseCache.delete(cacheKey);
          iptvLeanResponseCache.set(cacheKey, entry);
        } else {
          let list = isAdminUnrestricted
            ? channels
            : channels.filter((c) => !(matLevel < 4 && isAdultIptvChannel(c)) && !iptvGroupHiddenGlobally(c, globalHidden));
          if (favOnly) list = list.filter((c) => favs.has(c.id));
          if (limit) list = list.slice(0, limit);
          const payloadObj = {
            configured: true,
            sources: redactedSources,
            sourceErrors,
            epg: hasEpg,
            hiddenGroups,
            globalHidden: isAdminUnrestricted ? [...globalHidden] : undefined,
            channels: list.map((c) => ({
              idx: c.idx,
              id: c.id,
              name: c.name,
              logo: c.logo || '',
              group: c.group || 'Other',
              sourceId: c.sourceId || '',
              sourceName: c.sourceName || '',
              nativeMime: c.nativeMime || iptvNativeMime(c.nativeUrl || c.url),
              nativeFallbackMime: c.nativeFallbackMime || (c.nativeFallbackUrl ? iptvNativeMime(c.nativeFallbackUrl) : ''),
              ...(c.archive ? { archive: true, archiveDays: c.archiveDays || 1 } : {}),
              fav: favs.has(c.id),
            })),
          };
          const rawBuf = Buffer.from(JSON.stringify(payloadObj), 'utf8');
          entry = { rawBuf, rawLen: rawBuf.length, gzBuf: null, gzPromise: null };
          iptvLeanResponseCache.set(cacheKey, entry);
          while (iptvLeanResponseCache.size > IPTV_LEAN_CACHE_MAX) {
            iptvLeanResponseCache.delete(iptvLeanResponseCache.keys().next().value);
          }
        }
        const acceptsGzip = !!ctx.res._acceptsGzip && entry.rawLen >= 512;
        if (acceptsGzip) {
          let gz = entry.gzBuf;
          if (!gz) {
            if (!entry.gzPromise) {
              const srcBuf = entry.rawBuf;
              entry.gzPromise = new Promise((resolve) => {
                if (!srcBuf) return resolve(entry.gzBuf || null);
                zlib.gzip(srcBuf, { level: 1 }, (err, buf) => {
                  entry.gzPromise = null;
                  if (!err && buf) {
                    entry.gzBuf = buf;
                    // Drop multi-MB uncompressed copy once gzipped; only small payloads or non-gzip
                    // callers need rawBuf (and non-gzip can gunzip if ever requested later).
                    if (entry.rawLen >= 65536) entry.rawBuf = null;
                  }
                  resolve(err ? null : buf);
                });
              });
            }
            gz = await entry.gzPromise;
          }
          if (gz) {
            if (ctx.res.writableEnded || ctx.res.destroyed) return;
            ctx.res.writeHead(200, {
              'content-type': 'application/json',
              'x-content-type-options': 'nosniff',
              'content-encoding': 'gzip',
              vary: 'Accept-Encoding',
              'content-length': String(gz.length),
            });
            ctx.res.end(gz);
            return;
          }
        }
        let raw = entry.rawBuf;
        if (!raw && entry.gzBuf) {
          raw = await new Promise((resolve, reject) => zlib.gunzip(entry.gzBuf, (err, buf) => (err ? reject(err) : resolve(buf))));
        }
        if (ctx.res.writableEnded || ctx.res.destroyed) return;
        ctx.res.writeHead(200, {
          'content-type': 'application/json',
          'x-content-type-options': 'nosniff',
          'content-length': String(raw.length),
        });
        ctx.res.end(raw);
        return;
      }

      let list = isAdminUnrestricted
        ? channels
        : channels.filter((c) => !(matLevel < 4 && isAdultIptvChannel(c)) && !iptvGroupHiddenGlobally(c, globalHidden));
      // ?fav=1 → only the user's favorites (the home-row widget; keeps the payload tiny).
      if (favOnly) list = list.filter((c) => favs.has(c.id));
      if (limit) list = list.slice(0, limit);
      // Legacy non-lean path signs a stream token per channel. Yield cooperatively every 500 rows
      // on large lineups so HMAC signing never stalls active VOD/Live Range reads on the event loop.
      const mapped = new Array(list.length);
      for (let i = 0; i < list.length; i++) {
        if (i > 0 && (i % 500) === 0) await new Promise((r) => setImmediate(r));
        const { url: _u, nativeUrl: _nu, nativeFallbackUrl: _nfu, _adult: _ad, ...c } = list[i];
        const nativeMime = c.nativeMime || iptvNativeMime(_nu || _u);
        const nativeFallbackMime = c.nativeFallbackMime || (_nfu ? iptvNativeMime(_nfu) : '');
        const fav = favs.has(c.id);
        const channelScope = `iptv:${c.idx}:${c.id}`;
        const token = auth.streamToken(ctx.user.id, channelScope, deviceClaim);
        const cid = encodeURIComponent(c.id);
        mapped[i] = {
          ...c,
          fav,
          nativeMime,
          nativeFallbackMime,
          streamUrl: `/api/iptv/stream/${c.idx}?cid=${cid}&t=${token}`,
          nativeUrl: `/api/iptv/native/${c.idx}?cid=${cid}&t=${token}`,
          hlsUrl: `/api/iptv/hls/${c.idx}/index.m3u8?cid=${cid}&t=${token}`,
          nativeFallbackUrl: _nfu ? `/api/iptv/native/${c.idx}?alt=1&cid=${cid}&t=${token}` : undefined,
        };
      }
      send(ctx.res, 200, {
        configured: true,
        sources: redactedSources,
        sourceErrors,
        epg: hasEpg,
        hiddenGroups,
        globalHidden: isAdminUnrestricted ? [...globalHidden] : undefined,
        channels: mapped,
      });
    } catch (e) {
      console.error('[iptv]', e.message);
      send(ctx.res, 502, { error: 'live tv source failed — check the playlist/Xtream settings' });
    }
  },

  iptvPlay: async (ctx) => {
    const pf = ctx.url.searchParams.get('_pf');
    if (!iptvAllowedForProfile(ctx.user, pf !== null ? pf : null, ctx)) {
      return send(ctx.res, 403, { error: 'Live TV is disabled for this profile', restricted: true });
    }
    const idx = parseInt(ctx.m[1], 10);
    const s = settings.get();
    const sources = iptvSourcesForUser(ctx.user, s);
    if (!sources.length) return send(ctx.res, 404, { error: 'live tv not configured' });
    try {
      const state = await ensureIptvChannelStateForUser(ctx.user);
      const ch = state && Array.isArray(state.channels) ? state.channels[idx] : null;
      const cidParam = ctx.url.searchParams.get('cid') || '';
      if (!ch) return send(ctx.res, 404, { error: 'channel not found - open Live TV first' });
      if (cidParam && String(ch.id) !== cidParam) return send(ctx.res, 404, { error: 'channel changed - reopen Live TV' });
      const matLevel = profileLevelFor(ctx.user, pf !== null ? pf : null, ctx);
      if (iptvChannelHiddenFor(ctx.user, ch, s, matLevel)) return send(ctx.res, 404, { error: 'channel not found' });
      const channelScope = `iptv:${ch.idx}:${ch.id}`;
      const token = auth.streamToken(ctx.user.id, channelScope, iptvDeviceClaim(ctx));
      const cid = encodeURIComponent(ch.id);
      const nativeMime = ch.nativeMime || iptvNativeMime(ch.nativeUrl || ch.url);
      const nativeFallbackMime = ch.nativeFallbackMime || (ch.nativeFallbackUrl ? iptvNativeMime(ch.nativeFallbackUrl) : '');
      return send(ctx.res, 200, {
        idx: ch.idx,
        id: ch.id,
        name: ch.name,
        group: ch.group || 'Other',
        streamUrl: `/api/iptv/stream/${ch.idx}?cid=${cid}&t=${token}`,
        nativeUrl: `/api/iptv/native/${ch.idx}?cid=${cid}&t=${token}`,
        hlsUrl: `/api/iptv/hls/${ch.idx}/index.m3u8?cid=${cid}&t=${token}`,
        nativeMime,
        nativeFallbackUrl: ch.nativeFallbackUrl ? `/api/iptv/native/${ch.idx}?alt=1&cid=${cid}&t=${token}` : undefined,
        nativeFallbackMime,
        ...(ch.archive ? { archive: true, archiveDays: ch.archiveDays || 1 } : {}),
      });
    } catch (e) {
      console.error('[iptv play]', e.message);
      return send(ctx.res, 502, { error: 'live stream unavailable' });
    }
  },

  iptvCatchup: async (ctx) => {
    const pf = ctx.url.searchParams.get('_pf');
    if (!iptvAllowedForProfile(ctx.user, pf !== null ? pf : null, ctx)) {
      return send(ctx.res, 403, { error: 'Live TV is disabled for this profile', restricted: true });
    }
    const idx = parseInt(ctx.m[1], 10);
    const s = settings.get();
    const sources = iptvSourcesForUser(ctx.user, s);
    if (!sources.length) return send(ctx.res, 404, { error: 'live tv not configured' });
    const startRaw = ctx.url.searchParams.get('start') || '';
    const startMs = /^\d+$/.test(startRaw) ? Number(startRaw) : Date.parse(startRaw);
    const durMin = Math.max(5, Math.min(360, parseInt(ctx.url.searchParams.get('dur') || '60', 10) || 60));
    if (!Number.isFinite(startMs) || startMs <= 0) {
      return send(ctx.res, 400, { error: 'valid catch-up start timestamp is required' });
    }
    const nowMs = Date.now();
    if (startMs > nowMs + 60000) {
      return send(ctx.res, 400, { error: 'cannot play catch-up for a future programme' });
    }
    try {
      const state = await ensureIptvChannelStateForUser(ctx.user);
      const ch = state && Array.isArray(state.channels) ? state.channels[idx] : null;
      const cidParam = ctx.url.searchParams.get('cid') || '';
      if (!ch) return send(ctx.res, 404, { error: 'channel not found' });
      if (cidParam && String(ch.id) !== cidParam) return send(ctx.res, 404, { error: 'channel changed - reopen Live TV' });
      const matLevel = profileLevelFor(ctx.user, pf !== null ? pf : null, ctx);
      if (iptvChannelHiddenFor(ctx.user, ch, s, matLevel)) return send(ctx.res, 404, { error: 'channel not found' });
      const src = sourceForIptvChannel(ch);
      if (!src || src.iptvMode !== 'xtream' || !ch.xtreamId || !ch.archive) {
        return send(ctx.res, 404, { error: 'catch-up archive is not available for this channel' });
      }
      const maxDays = Math.max(1, Math.min(30, Number(ch.archiveDays) || 1));
      if (nowMs - startMs > maxDays * 86400000 + 3600000) {
        return send(ctx.res, 400, { error: `catch-up is only available for the last ${maxDays} day${maxDays === 1 ? '' : 's'}` });
      }
      const startMin = Math.floor(startMs / 60000);
      const scope = `iptv-catchup:${ch.idx}:${ch.id}:${startMin}:${durMin}`;
      const token = auth.streamToken(ctx.user.id, scope, iptvDeviceClaim(ctx));
      const cid = encodeURIComponent(ch.id);
      const qs = `cid=${cid}&start=${startMin * 60000}&dur=${durMin}&t=${token}`;
      return send(ctx.res, 200, {
        idx: ch.idx,
        id: ch.id,
        name: ch.name,
        start: startMin * 60000,
        duration: durMin,
        archiveDays: maxDays,
        streamUrl: `/api/iptv/catchup-stream/${ch.idx}?${qs}`,
        nativeUrl: `/api/iptv/catchup-native/${ch.idx}?${qs}`,
        nativeMime: 'video/mp2t',
      });
    } catch (e) {
      console.error('[iptv catchup]', e.message);
      return send(ctx.res, 502, { error: 'catch-up unavailable' });
    }
  },

  iptvCatchupNative: async (ctx) => {
    const idx = parseInt(ctx.m[1], 10);
    const cid = ctx.url.searchParams.get('cid') || '';
    const startMs = Number(ctx.url.searchParams.get('start') || 0);
    const durMin = Math.max(5, Math.min(360, parseInt(ctx.url.searchParams.get('dur') || '60', 10) || 60));
    const startMin = Math.floor(startMs / 60000);
    if (!Number.isFinite(startMs) || startMs <= 0 || !streamScopeOk(ctx, `iptv-catchup:${idx}:${cid}:${startMin}:${durMin}`)) {
      return send(ctx.res, 401, { error: 'token not valid for this catch-up stream' });
    }
    const user = ctx.user || auth.getUser(ctx.claims.uid);
    if (!user) return send(ctx.res, 401, { error: 'authentication required' });
    let state;
    try { state = await ensureIptvChannelStateForUser(user); } catch { state = { channels: [] }; }
    const ch = state && Array.isArray(state.channels) ? state.channels[idx] : null;
    if (!ch || (cid && String(ch.id) !== cid)) return send(ctx.res, 404, { error: 'channel not found' });
    const src = sourceForIptvChannel(ch);
    if (!src || src.iptvMode !== 'xtream' || !ch.xtreamId || !ch.archive) {
      return send(ctx.res, 404, { error: 'catch-up not available' });
    }
    const urls = xtChannelCatchupUrls(src, ch.xtreamId, startMs, durMin);
    const target = ctx.url.searchParams.get('alt') === '1' ? urls.fallbackUrl : urls.nativeUrl;
    return proxyIptvNative(ctx, target, 0, {
      idx: ch.idx,
      id: ch.id,
      ch,
      name: `${ch.name} (Catch-up)`,
      alt: ctx.url.searchParams.get('alt') === '1',
      sourceId: ch.sourceId,
    });
  },

  iptvCatchupStream: async (ctx) => {
    const idx = parseInt(ctx.m[1], 10);
    const cid = ctx.url.searchParams.get('cid') || '';
    const startMs = Number(ctx.url.searchParams.get('start') || 0);
    const durMin = Math.max(5, Math.min(360, parseInt(ctx.url.searchParams.get('dur') || '60', 10) || 60));
    const startMin = Math.floor(startMs / 60000);
    if (!Number.isFinite(startMs) || startMs <= 0 || !streamScopeOk(ctx, `iptv-catchup:${idx}:${cid}:${startMin}:${durMin}`)) {
      return send(ctx.res, 401, { error: 'token not valid for this catch-up stream' });
    }
    const user = ctx.user || auth.getUser(ctx.claims.uid);
    if (!user) return send(ctx.res, 401, { error: 'authentication required' });
    let state;
    try { state = await ensureIptvChannelStateForUser(user); } catch { state = { channels: [] }; }
    const ch = state && Array.isArray(state.channels) ? state.channels[idx] : null;
    if (!ch || (cid && String(ch.id) !== cid)) return send(ctx.res, 404, { error: 'channel not found' });
    const src = sourceForIptvChannel(ch);
    if (!src || src.iptvMode !== 'xtream' || !ch.xtreamId || !ch.archive) {
      return send(ctx.res, 404, { error: 'catch-up not available' });
    }
    if (!detectFfmpeg()) return send(ctx.res, 503, { error: 'ffmpeg required for Catch-up playback' });
    const urls = xtChannelCatchupUrls(src, ch.xtreamId, startMs, durMin);
    const iptvSrc = iptvSourcesFromSettings(settings.peek()).find((x) => x.id === ch.sourceId);
    const isPersonalIptv = !!(iptvSrc && iptvSrc.ownerUserId);
    try { await validatePublicIptvUrl(urls.nativeUrl, { personal: isPersonalIptv }); }
    catch { return send(ctx.res, 403, { error: 'blocked upstream catch-up address' }); }
    const ff = spawn('ffmpeg', [
      '-hide_banner', '-loglevel', 'error',
      '-user_agent', IPTV_NATIVE_PROXY_UA,
      '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '3',
      '-i', urls.nativeUrl,
      '-c:v', 'copy', '-c:a', 'aac', '-b:a', '128k', '-ac', '2',
      '-f', 'mp4', '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
      'pipe:1',
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    ctx.res.writeHead(200, {
      'content-type': 'video/mp4',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    ff.stdout.pipe(ctx.res);
    const stop = () => { try { ff.kill('SIGKILL'); } catch {} };
    ctx.req.on('close', stop);
    ctx.res.on('close', stop);
    ff.on('error', () => { if (!ctx.res.headersSent) send(ctx.res, 502, { error: 'catch-up remux failed' }); else try { ctx.res.end(); } catch {} });
  },

  iptvSourcesList: async (ctx) => {
    const sources = iptvSourcesFromSettings(settings.get()).map(redactIptvSource);
    send(ctx.res, 200, { sources });
  },

  myIptvSourcesList: async (ctx) => {
    const sources = iptvOwnedSourcesForUser(ctx.user, settings.get()).map(redactIptvSource);
    send(ctx.res, 200, { sources });
  },

  myIptvSourceCreate: async (ctx) => {
    if (!iptvAllowedForProfile(ctx.user, ctx.url.searchParams.get('_pf') || null, ctx)) {
      return send(ctx.res, 403, { error: 'Live TV is disabled for this profile', restricted: true });
    }
    if (throttleUserRoute(ctx, 'iptv-source', { max: 30, windowMs: 60000, lockMs: 60000 })) return;
    const b = await readJson(ctx.req);
    let src;
    try {
      src = makeIptvSourceFromBody({ ...b, users: [ctx.user.id], ownerUserId: ctx.user.id });
    } catch (e) {
      return send(ctx.res, e.status || 400, { error: e.message });
    }
    try { await assertIptvSourceAllowed(src); }
    catch (e) { return send(ctx.res, e.status || 400, { error: e.message }); }
    src.users = [ctx.user.id];
    src.ownerUserId = ctx.user.id;
    if (iptvOwnedSourcesForUser(ctx.user, settings.get()).length >= 10) {
      return send(ctx.res, 400, { error: 'personal playlist limit reached' });
    }
    settings.update((s) => {
      const list = iptvSourcesFromSettings(s).filter((x) => x.id !== src.id);
      list.push(src);
      return {
        ...s,
        iptvSources: list,
        iptvUrl: null, xtHost: null, xtUser: null, xtPass: null, epgUrl: null, iptvUsers: [],
      };
    });
    clearIptvSourceRuntime(src.id);
    scheduleIptvWarmSoon('user-source-added');
    send(ctx.res, 200, { source: redactIptvSource(src) });
  },

  myIptvSourceUpdate: async (ctx) => {
    if (!iptvAllowedForProfile(ctx.user, ctx.url.searchParams.get('_pf') || null, ctx)) {
      return send(ctx.res, 403, { error: 'Live TV is disabled for this profile', restricted: true });
    }
    if (throttleUserRoute(ctx, 'iptv-source', { max: 30, windowMs: 60000, lockMs: 60000 })) return;
    const sourceId = cleanIptvSourceId(ctx.m[1]);
    const b = await readJson(ctx.req);
    let updated = null;
    let previous = null;
    const list = iptvSourcesFromSettings(settings.get());
    const idx = list.findIndex((src) => src.id === sourceId);
    if (idx < 0) return send(ctx.res, 404, { error: 'playlist not found' });
    previous = list[idx];
    if (previous.ownerUserId !== ctx.user.id) return send(ctx.res, 403, { error: 'not your playlist' });
    try {
      updated = makeIptvSourceFromBody(iptvEditBodyForExisting({
        ...b,
        users: [ctx.user.id],
        ownerUserId: ctx.user.id,
      }, previous), previous);
      await assertIptvSourceAllowed(updated);
    } catch (e) {
      return send(ctx.res, e.status || 400, { error: e.message || 'playlist update failed' });
    }
    updated.users = [ctx.user.id];
    updated.ownerUserId = ctx.user.id;
    settings.update((s) => {
      const current = iptvSourcesFromSettings(s);
      const currentIdx = current.findIndex((src) => src.id === sourceId);
      if (currentIdx < 0) return s;
      const nextList = [...current];
      nextList[currentIdx] = updated;
      return {
        ...s,
        iptvSources: nextList,
        iptvUrl: null, xtHost: null, xtUser: null, xtPass: null, epgUrl: null, iptvUsers: [],
      };
    });
    cleanupEditedIptvSource(sourceId, previous, updated);
    scheduleIptvWarmSoon('user-source-updated');
    send(ctx.res, 200, { source: redactIptvSource(updated) });
  },

  myIptvSourceDelete: async (ctx) => {
    if (!iptvAllowedForProfile(ctx.user, ctx.url.searchParams.get('_pf') || null, ctx)) {
      return send(ctx.res, 403, { error: 'Live TV is disabled for this profile', restricted: true });
    }
    const sourceId = cleanIptvSourceId(ctx.m[1]);
    let removed = null;
    let forbidden = false;
    settings.update((s) => {
      const list = iptvSourcesFromSettings(s);
      const target = list.find((src) => src.id === sourceId) || null;
      if (target && target.ownerUserId !== ctx.user.id) {
        forbidden = true;
        return s;
      }
      removed = target;
      const nextList = target ? list.filter((src) => src.id !== sourceId) : list;
      const next = { ...s, iptvSources: nextList };
      if (!nextList.length) {
        next.iptvUrl = null; next.xtHost = null; next.xtUser = null; next.xtPass = null; next.epgUrl = null; next.iptvUsers = [];
      }
      // A personal playlist never edits the admin hide list (S2-2).
      return next;
    });
    if (forbidden) return send(ctx.res, 403, { error: 'not your playlist' });
    if (removed) cleanupDeletedIptvSource(sourceId, removed);
    if (removed) scheduleIptvWarmSoon('user-source-deleted');
    send(ctx.res, 200, { ok: true, removed: !!removed });
  },

  iptvSyncStatus: async (ctx) => {
    send(ctx.res, 200, iptvSyncSnapshot());
  },

  iptvSyncRefresh: async (ctx) => {
    let b = {};
    try { b = await readJson(ctx.req); } catch {}
    clearPendingIptvWarmSoon();
    const result = await warmIptvCaches('manual-refresh', { force: b.force !== false });
    send(ctx.res, 200, { ok: true, result, status: iptvSyncSnapshot() });
  },

  iptvSourceCreate: async (ctx) => {
    const b = await readJson(ctx.req);
    let src;
    try { src = makeIptvSourceFromBody(b); }
    catch (e) { return send(ctx.res, e.status || 400, { error: e.message }); }
    try { await assertIptvSourceAllowed(src); }
    catch (e) { return send(ctx.res, e.status || 400, { error: e.message }); }
    settings.update((s) => {
      const list = iptvSourcesFromSettings(s).filter((x) => x.id !== src.id);
      list.push(src);
      return {
        ...s,
        iptvSources: list,
        iptvUrl: null, xtHost: null, xtUser: null, xtPass: null, epgUrl: null, iptvUsers: [],
      };
    });
    clearIptvSourceRuntime(src.id);
    scheduleIptvWarmSoon('source-added');
    send(ctx.res, 200, { source: redactIptvSource(src) });
  },

  iptvSourceUpdate: async (ctx) => {
    const sourceId = cleanIptvSourceId(ctx.m[1]);
    const b = await readJson(ctx.req);
    let updated = null;
    let previous = null;
    const list = iptvSourcesFromSettings(settings.get());
    const idx = list.findIndex((src) => src.id === sourceId);
    if (idx < 0) return send(ctx.res, 404, { error: 'playlist not found' });
    previous = list[idx];
    try {
      updated = makeIptvSourceFromBody(iptvEditBodyForExisting(b, previous), previous);
      await assertIptvSourceAllowed(updated);
    } catch (e) {
      return send(ctx.res, e.status || 400, { error: e.message || 'playlist update failed' });
    }
    settings.update((s) => {
      const current = iptvSourcesFromSettings(s);
      const currentIdx = current.findIndex((src) => src.id === sourceId);
      if (currentIdx < 0) return s;
      const nextList = [...current];
      nextList[currentIdx] = updated;
      const next = {
        ...s,
        iptvSources: nextList,
        iptvUrl: null, xtHost: null, xtUser: null, xtPass: null, epgUrl: null, iptvUsers: [],
      };
      // An admin rename carries the admin's "<old> · <group>" hides over to the new name (S2-1).
      const oldName = current[currentIdx].name;
      if (oldName && updated.name && oldName !== updated.name && Array.isArray(s.iptvHiddenGroups)) {
        const oldPrefix = `${oldName}${IPTV_GROUP_SEPARATOR}`;
        const newPrefix = `${updated.name}${IPTV_GROUP_SEPARATOR}`;
        next.iptvHiddenGroups = [...new Set(s.iptvHiddenGroups.map((g) => (String(g).startsWith(oldPrefix)
          ? `${newPrefix}${String(g).slice(oldPrefix.length)}`.slice(0, 80) : g)))];
      }
      return next;
    });
    // Only the connection limit changed: the channels and the guide stay as they are (no reload).
    const limitOnly = JSON.stringify({ ...previous, maxConnections: null }) === JSON.stringify({ ...updated, maxConnections: null });
    if (!limitOnly) {
      cleanupEditedIptvSource(sourceId, previous, updated);
      scheduleIptvWarmSoon('source-updated');
    }
    send(ctx.res, 200, { source: redactIptvSource(updated) });
  },

  iptvSourceDelete: async (ctx) => {
    const sourceId = cleanIptvSourceId(ctx.m[1]);
    let removed = null;
    settings.update((s) => {
      const list = iptvSourcesFromSettings(s);
      removed = list.find((src) => src.id === sourceId) || null;
      const nextList = list.filter((src) => src.id !== sourceId);
      const next = { ...s, iptvSources: nextList };
      if (!nextList.length) {
        next.iptvUrl = null; next.xtHost = null; next.xtUser = null; next.xtPass = null; next.epgUrl = null; next.iptvUsers = [];
      }
      if (removed) {
        const prefix = `${removed.name}${IPTV_GROUP_SEPARATOR}`;
        next.iptvHiddenGroups = (next.iptvHiddenGroups || []).filter((g) => !String(g).startsWith(prefix));
      }
      return next;
    });
    cleanupDeletedIptvSource(sourceId, removed);
    scheduleIptvWarmSoon('source-deleted');
    send(ctx.res, 200, { ok: true, removed: !!removed });
  },

  // Per-user category visibility: hide provider groups you never watch (synced across devices).
  iptvGroups: async (ctx) => {
    if (!iptvAllowedForProfile(ctx.user, ctx.url.searchParams.get('_pf') || null, ctx)) {
      return send(ctx.res, 403, { error: 'Live TV is disabled for this profile', restricted: true });
    }
    const b = await readJson(ctx.req);
    if (!Array.isArray(b.hidden)) return send(ctx.res, 400, { error: 'hidden[] required' });
    const hidden = b.hidden.map((g) => String(g).slice(0, 80)).slice(0, 500);
    store.update('iptvgroups', {}, (all) => { all[ctx.user.id] = hidden; return all; });
    send(ctx.res, 200, { ok: true, hidden });
  },

  iptvFav: async (ctx) => {
    if (!iptvAllowedForProfile(ctx.user, ctx.url.searchParams.get('_pf') || null, ctx)) {
      return send(ctx.res, 403, { error: 'Live TV is disabled for this profile', restricted: true });
    }
    const b = await readJson(ctx.req);
    if (!b.id) return send(ctx.res, 400, { error: 'id required' });
    let on;
    store.update('iptvfavs', {}, (all) => {
      const list = new Set(all[ctx.user.id] || []);
      if (b.on === false || (b.on === undefined && list.has(b.id))) { list.delete(b.id); on = false; }
      else { list.add(b.id); on = true; }
      all[ctx.user.id] = [...list];
      return all;
    });
    send(ctx.res, 200, { id: b.id, on });
  },

  // Programme guide for a SET of channels (the timeline view): ?chs=1,2,3 → each channel's
  // programmes inside a ~5h window. XMLTV answers from the cached schedule; Xtream fans out
  // get_short_epg in parallel (bounded to one lazy UI page per request).
  iptvGuide: async (ctx) => {
    if (throttleUserRoute(ctx, 'iptv-guide', { max: 60, windowMs: 60000, lockMs: 60000 })) return;
    const pf = ctx.url.searchParams.get('_pf');
    if (!iptvAllowedForProfile(ctx.user, pf !== null ? pf : null, ctx)) {
      return send(ctx.res, 403, { error: 'Live TV is disabled for this profile', restricted: true });
    }
    const matLevel = profileLevelFor(ctx.user, pf !== null ? pf : null, ctx);
    const idxs = String(ctx.url.searchParams.get('chs') || '')
      .split(',').map((n) => parseInt(n, 10)).filter((n) => Number.isInteger(n) && n >= 0).slice(0, 48);
    const cids = String(ctx.url.searchParams.get('cids') || '')
      .split(',').map((s) => s.trim()).filter(Boolean).slice(0, idxs.length);
    let userChannels = iptvCache.channels || [];
    if (idxs.length) {
      try { userChannels = (await ensureIptvChannelStateForUser(ctx.user)).channels || []; } catch {}
    }
    // Resolve each requested (idx, cid) to a live channel. If the index still maps to the
    // channel the client expects, use it directly. If the cache was rebuilt (source added /
    // removed / reordered) the index may have drifted — recover by resolving the STABLE channel
    // id and echoing programmes back under the REQUESTED idx so the client can still key them to
    // its rows. This self-heals the common transient-rebuild race that used to blank the guide.
    let cidIndex = null;
    const chans = idxs.map((i, n) => {
      const ch = userChannels[i];
      if (ch && (!cids[n] || String(ch.id) === cids[n])) return { ch, reqIdx: i };
      if (cids[n]) {
        if (!cidIndex) {
          cidIndex = new Map();
          for (const c of userChannels) if (c && !cidIndex.has(String(c.id))) cidIndex.set(String(c.id), c);
        }
        const byId = cidIndex.get(cids[n]);
        if (byId) return { ch: byId, reqIdx: i };
      }
      return null;
    }).filter(Boolean);
    // Only surface a hard "reopen Live TV" when NOTHING resolved — a genuine list change. A
    // partial resolve returns what we could find; a blank subset beats a blank whole guide.
    if (cids.length && !chans.length) return send(ctx.res, 409, { error: 'channel list changed - reopen Live TV' });
    // Admin-hidden channels and adult channels get no guide data for restricted profiles, as on the play routes.
    const settingsNow = settings.peek();
    const visible = chans.filter(({ ch }) => !iptvChannelHiddenFor(ctx.user, ch, settingsNow, matLevel));
    if (!visible.length) return send(ctx.res, 200, { channels: [] });
    const from = Date.now() - 90 * 60000, to = Date.now() + 4 * 3600000;
    const channels = await mapLimit(visible, 8, async ({ ch, reqIdx }) => {
      const src = sourceForIptvChannel(ch);
      let progs = [];
      // 1. Check already-warm RAM XMLTV first (instant, zero upstream panel requests).
      const ramEpg = warmXmltvFromRam(src);
      if (ramEpg) {
        progs = xmltvListFor(ramEpg, ch).filter((p) => p.stop > from && p.start < to);
      }
      // 2. Fall back to Xtream per-channel EPG only when warm XMLTV had no programmes for this channel.
      if (!progs.length && src && src.iptvMode === 'xtream' && ch.xtreamId) {
        progs = (await xtreamEpgList(ch, { limit: 24, allowBusy: true })).filter((p) => p.stop > from && p.start < to);
      }
      // 3. Only await a cold XMLTV fetch if we STILL have no programmes (never block on cold XMLTV
      //    when Xtream already answered!).
      if (!progs.length && src && xmltvGuideUrl(src)) {
        let epg = null;
        try { epg = await ensureXmltv(src, (iptvSourceCaches.get(cleanIptvSourceId(src.id)) || {}).channels || []); } catch { epg = null; }
        if (epg && xmltvListFor(epg, ch).length) {
          progs = xmltvListFor(epg, ch).filter((p) => p.stop > from && p.start < to);
        }
      }
      if (!progs.length) {
        const fallback = fallbackProgramme(ch, from, to);
        if (fallback) progs = [fallback];
      }
      // Key by the idx the CLIENT requested so a drifted-index resolve still maps to its row.
      return {
        idx: reqIdx,
        ...(ch.archive ? { archive: true, archiveDays: ch.archiveDays || 1 } : {}),
        programmes: progs.slice(0, 24),
      };
    });
    flushPendingXtreamEpgPersists();
    send(ctx.res, 200, { from, to, channels });
  },

  // EPG now/next for one channel: Xtream short-EPG, or the configured XMLTV guide.
  iptvEpg: async (ctx) => {
    if (throttleUserRoute(ctx, 'iptv-epg', { max: 90, windowMs: 60000, lockMs: 60000 })) return;
    const pf = ctx.url.searchParams.get('_pf');
    if (!iptvAllowedForProfile(ctx.user, pf !== null ? pf : null, ctx)) {
      return send(ctx.res, 403, { error: 'Live TV is disabled for this profile', restricted: true });
    }
    const matLevel = profileLevelFor(ctx.user, pf !== null ? pf : null, ctx);
    let state;
    try { state = await ensureIptvChannelStateForUser(ctx.user); } catch { state = { channels: [] }; }
    const userChans = (state && Array.isArray(state.channels)) ? state.channels : [];
    const idx = parseInt(ctx.m[1], 10);
    const cid = String(ctx.url.searchParams.get('cid') || '').trim().slice(0, 512);
    let ch = userChans[idx];
    if (cid && (!ch || String(ch.id) !== cid)) {
      ch = userChans.find((candidate) => candidate && String(candidate.id) === cid) || null;
      if (!ch) return send(ctx.res, 409, { error: 'channel list changed - reopen Live TV' });
    }
    if (!ch || iptvChannelHiddenFor(ctx.user, ch, settings.peek(), matLevel)) return send(ctx.res, 404, { error: 'channel not found' });
    try {
      const nn = await epgNowNext(ch);
      send(ctx.res, 200, nn || {});
    } catch { send(ctx.res, 200, {}); }
  },

  // Live stream: ffmpeg ingests the channel URL (HLS/TS/whatever) → fMP4 the browser plays.
  iptvNative: async (ctx) => {
    const idx = parseInt(ctx.m[1], 10);
    const cid = ctx.url.searchParams.get('cid') || '';
    if (!streamScopeOk(ctx, cid ? `iptv:${idx}:${cid}` : `iptv:${idx}`)) return send(ctx.res, 401, { error: 'token not valid for this stream' });
    const user = ctx.user || auth.getUser(ctx.claims.uid);
    if (!user) return send(ctx.res, 401, { error: 'authentication required' });
    let state;
    try { state = await ensureIptvChannelStateForUser(user); } catch { state = { channels: [] }; }
    const ch = state && Array.isArray(state.channels) ? state.channels[idx] : null;
    if (!ch) return send(ctx.res, 404, { error: 'channel not found - open Live TV first' });
    if (cid && String(ch.id) !== cid) return send(ctx.res, 404, { error: 'channel changed - reopen Live TV' });
    if (ctx.claims.scope !== 'stream' && !iptvAllowedForProfile(user, ctx.url.searchParams.get('_pf') || null, ctx)) {
      return send(ctx.res, 403, { error: 'Live TV is disabled for this profile', restricted: true });
    }
    const matLevel = ctx.claims.scope === 'stream' ? accountMaturityCapOf(user) : profileLevelFor(user, ctx.url.searchParams.get('_pf') || null, ctx);
    if (iptvChannelHiddenFor(user, ch, settings.peek(), matLevel)) return send(ctx.res, 404, { error: 'channel not found' });
    const alt = ctx.url.searchParams.get('alt') === '1';
    const target = alt && ch.nativeFallbackUrl ? ch.nativeFallbackUrl : (ch.nativeUrl || ch.url);
    // Only a source someone else set up has a login to keep from this viewer. Their own playlist
    // keeps going straight to its provider, so it costs the server nothing. Internal ffmpeg HLS
    // callers pass proxy=1 so every nested HLS URI stays pinned through /api/iptv/media.
    const src = iptvSourcesFromSettings(settings.peek()).find((x) => x.id === ch.sourceId);
    const forceProxy = ctx.url.searchParams.get('proxy') === '1';
    const mediaUri = (!forceProxy && (user.role === 'admin' || (src && src.ownerUserId === user.id))) ? null : iptvMediaUriFor(ctx, user, ch);
    return proxyIptvNative(ctx, target, 0, { idx: ch.idx, id: ch.id, ch, name: ch.name, alt, mediaUri, sourceId: ch.sourceId, personal: !!(src && src.ownerUserId) });
  },

  iptvMedia: async (ctx) => {
    const idx = parseInt(ctx.m[1], 10);
    const cid = ctx.url.searchParams.get('cid') || '';
    if (!streamScopeOk(ctx, cid ? `iptv:${idx}:${cid}` : `iptv:${idx}`)) return send(ctx.res, 401, { error: 'token not valid for this stream' });
    const user = ctx.user || auth.getUser(ctx.claims.uid);
    const ref = iptvMediaRefs.get(ctx.m[2]);
    if (!user || !ref || ref.until <= Date.now() || ref.uid !== user.id || ref.idx !== idx) return send(ctx.res, 404, { error: 'stream item expired' });
    let state;
    try { state = await ensureIptvChannelStateForUser(user); } catch { state = { channels: [] }; }
    const ch = state && Array.isArray(state.channels) ? state.channels[idx] : null;
    if (ctx.claims.scope !== 'stream' && !iptvAllowedForProfile(user, ctx.url.searchParams.get('_pf') || null, ctx)) {
      return send(ctx.res, 403, { error: 'Live TV is disabled for this profile', restricted: true });
    }
    const matLevel = ctx.claims.scope === 'stream' ? accountMaturityCapOf(user) : profileLevelFor(user, ctx.url.searchParams.get('_pf') || null, ctx);
    if (!ch || (cid && String(ch.id) !== cid) || iptvChannelHiddenFor(user, ch, settings.peek(), matLevel)) return send(ctx.res, 404, { error: 'channel not found' });
    const src = iptvSourcesFromSettings(settings.peek()).find((x) => x.id === ch.sourceId);
    return proxyIptvMedia(ctx, ref.url, iptvMediaUriFor(ctx, user, ch), { personal: !!(src && src.ownerUserId) });
  },

  // Rolling Live TV HLS (MPEG-TS segments + stereo AAC) fed from Triboon's local shared IPTV hub.
  // Works universally across Roku, Apple TV AVPlayer, iOS Safari, Samsung Tizen, LG webOS, and web.
  iptvHls: async (ctx) => {
    const idx = parseInt(ctx.m[1], 10);
    const cid = ctx.url.searchParams.get('cid') || '';
    if (!streamScopeOk(ctx, cid ? `iptv:${idx}:${cid}` : `iptv:${idx}`)) return send(ctx.res, 401, { error: 'token not valid for this stream' });
    const user = ctx.user || auth.getUser(ctx.claims.uid);
    if (!user) return send(ctx.res, 401, { error: 'authentication required' });
    let state;
    try { state = await ensureIptvChannelStateForUser(user); } catch { state = { channels: [] }; }
    const ch = state && Array.isArray(state.channels) ? state.channels[idx] : null;
    if (!ch) return send(ctx.res, 404, { error: 'channel not found — open Live TV first' });
    if (cid && String(ch.id) !== cid) return send(ctx.res, 404, { error: 'channel changed - reopen Live TV' });
    if (ctx.claims.scope !== 'stream' && !iptvAllowedForProfile(user, ctx.url.searchParams.get('_pf') || null, ctx)) {
      return send(ctx.res, 403, { error: 'Live TV is disabled for this profile', restricted: true });
    }
    const matLevel = ctx.claims.scope === 'stream' ? accountMaturityCapOf(user) : profileLevelFor(user, ctx.url.searchParams.get('_pf') || null, ctx);
    if (iptvChannelHiddenFor(user, ch, settings.peek(), matLevel)) return send(ctx.res, 404, { error: 'channel not found' });
    if (!detectFfmpeg()) return send(ctx.res, 503, { error: 'ffmpeg required for Live TV' });

    const fileReq = ctx.m[2] ? String(ctx.m[2]) : '';
    const isPlaylist = !fileReq || fileReq === 'index.m3u8';
    if (!isPlaylist && !/^seg\d{1,7}\.ts$/.test(fileReq)) {
      return send(ctx.res, 404, { error: 'not found' });
    }

    const key = String(ch.id || `idx:${idx}`);
    // Scope viewer identity per user+device so two devices on the same account can tune different
    // Live HLS channels concurrently without tearing down each other's ffmpeg process.
    const uaTag = idHash(String((ctx.req.headers && ctx.req.headers['user-agent']) || '')).slice(0, 8);
    const viewerKey = `${user.id}:${ctx.url.searchParams.get('client') || ''}:${uaTag}`;
    if (!isPlaylist) {
      const sess = liveHlsSessions.get(key);
      if (!sess || sess.closed) return send(ctx.res, 404, { error: 'live session expired' });
      sess.lastAccess = Date.now();
      if (sess.viewers) sess.viewers.set(viewerKey, sess.lastAccess);
      const full = path.join(sess.dir, fileReq);
      if (!full.startsWith(sess.dir)) return send(ctx.res, 403, { error: 'forbidden' });
      let stat;
      try { stat = await fs.promises.stat(full); } catch { stat = null; }
      if (!stat || !stat.size) return send(ctx.res, 404, { error: 'segment not found' });
      ctx.res.writeHead(200, {
        'content-type': 'video/mp2t',
        'content-length': String(stat.size),
        'cache-control': 'no-store',
      });
      if (ctx.req.method === 'HEAD') return ctx.res.end();
      const rs = fs.createReadStream(full);
      rs.on('error', () => { try { ctx.res.destroy(); } catch {} });
      ctx.res.once('close', () => { if (!rs.destroyed) rs.destroy(); });
      return rs.pipe(ctx.res);
    }

    let sess = liveHlsSessions.get(key);
    if (!sess || sess.closed) {
      const dir = await fs.promises.mkdtemp(path.join(require('os').tmpdir(), 'triboon-livehls-'));
      const raced = liveHlsSessions.get(key);
      if (raced && !raced.closed) {
        fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
        sess = raced;
      } else {
        // Release this viewer device from any previous live HLS channel; only tear down the shared
        // ffmpeg session if no other active viewer/device is still watching it.
        const nowTs = Date.now();
        for (const prev of [...liveHlsSessions.values()]) {
          if (!prev || prev.key === key) continue;
          if (prev.viewers) {
            prev.viewers.delete(viewerKey);
            for (const [vUid, ts] of prev.viewers) if (nowTs - ts > 25000) prev.viewers.delete(vUid);
            if (prev.viewers.size === 0) closeLiveHlsSession(prev);
          } else if (prev.uid === user.id) {
            closeLiveHlsSession(prev);
          }
        }
        const channelScope = `iptv:${ch.idx}:${ch.id}`;
        const localToken = auth.streamToken(user.id, channelScope);
        const selfUrl = `http://127.0.0.1:${server.address().port}/api/iptv/native/${ch.idx}?cid=${encodeURIComponent(ch.id)}&proxy=1&t=${encodeURIComponent(localToken)}`;
        let ff;
        try { ff = spawnLiveHls(selfUrl, { outDir: dir, segmentTime: 2 }); }
        catch (e) {
          fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
          return send(ctx.res, 503, { error: e.message });
        }
        sess = { key, uid: user.id, viewers: new Map([[viewerKey, Date.now()]]), dir, ff, createdAt: Date.now(), lastAccess: Date.now(), closed: false, exitCode: null };
        let err = '';
        ff.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
        ff.on('error', () => { sess.exitCode = 1; closeLiveHlsSession(sess); });
        ff.on('close', (codeNum) => {
          sess.exitCode = codeNum == null ? 0 : codeNum;
          if (codeNum && !sess.closed) debug.fail('iptv', `live hls "${ch.name}" exited ${codeNum}: ${err.trim().slice(-240)}`);
          closeLiveHlsSession(sess);
        });
        sess.idleTimer = setInterval(() => {
          if (Date.now() - sess.lastAccess > 25000) closeLiveHlsSession(sess);
        }, 10000);
        if (sess.idleTimer.unref) sess.idleTimer.unref();
        liveHlsSessions.set(key, sess);
        while (liveHlsSessions.size > 8) {
          const oldest = [...liveHlsSessions.values()].sort((a, b) => a.lastAccess - b.lastAccess)[0];
          if (!oldest || oldest === sess) break;
          closeLiveHlsSession(oldest);
        }
      }
    }
    sess.lastAccess = Date.now();
    if (sess.viewers) sess.viewers.set(viewerKey, sess.lastAccess);
    const playlistPath = path.join(sess.dir, 'index.m3u8');
    let raw = '';
    for (let i = 0; i < 65; i += 1) {
      if (ctx.req.destroyed || ctx.req.aborted) return;
      if (sess.closed) break;
      try {
        const text = await fs.promises.readFile(playlistPath, 'utf8');
        if (/seg\d+\.ts/.test(text)) { raw = text; break; }
      } catch {}
      await new Promise((r) => setTimeout(r, 150));
    }
    if (!raw) return send(ctx.res, 502, { error: 'live hls stream unavailable' });
    const reqToken = ctx.url.searchParams.get('t') || auth.streamToken(user.id, `iptv:${ch.idx}:${ch.id}`);
    const segQ = `?cid=${encodeURIComponent(ch.id)}&t=${encodeURIComponent(reqToken)}`;
    const body = raw.replace(/^(seg\d+\.ts)$/gm, `$1${segQ}`);
    ctx.res.writeHead(200, {
      'content-type': 'application/vnd.apple.mpegurl',
      'content-length': String(Buffer.byteLength(body)),
      'cache-control': 'no-store',
    });
    return ctx.req.method === 'HEAD' ? ctx.res.end() : ctx.res.end(body);
  },

  iptvStream: async (ctx) => {
    const idx = parseInt(ctx.m[1], 10);
    const cid = ctx.url.searchParams.get('cid') || '';
    if (!streamScopeOk(ctx, cid ? `iptv:${idx}:${cid}` : `iptv:${idx}`)) return send(ctx.res, 401, { error: 'token not valid for this stream' });
    const user = ctx.user || auth.getUser(ctx.claims.uid);
    if (!user) return send(ctx.res, 401, { error: 'authentication required' });
    let state;
    try { state = await ensureIptvChannelStateForUser(user); } catch { state = { channels: [] }; }
    let ch = state && Array.isArray(state.channels) ? state.channels[idx] : null;
    if (!ch) return send(ctx.res, 404, { error: 'channel not found — open Live TV first' });
    const iptvSrc = iptvSourcesFromSettings(settings.peek()).find((x) => x.id === ch.sourceId);
    const isPersonalIptv = !!(iptvSrc && iptvSrc.ownerUserId);
    if (cid && String(ch.id) !== cid) return send(ctx.res, 404, { error: 'channel changed - reopen Live TV' });
    if (ctx.claims.scope !== 'stream' && !iptvAllowedForProfile(user, ctx.url.searchParams.get('_pf') || null, ctx)) {
      return send(ctx.res, 403, { error: 'Live TV is disabled for this profile', restricted: true });
    }
    const matLevel = ctx.claims.scope === 'stream' ? accountMaturityCapOf(user) : profileLevelFor(user, ctx.url.searchParams.get('_pf') || null, ctx);
    if (iptvChannelHiddenFor(user, ch, settings.peek(), matLevel)) return send(ctx.res, 404, { error: 'channel not found' });
    if (!detectFfmpeg()) return send(ctx.res, 503, { error: 'ffmpeg required for Live TV' });
    let remuxTargets = iptvRemuxTargets(ch);
    if (!remuxTargets.length) return send(ctx.res, 502, { error: 'invalid live stream url' });
    let availableTargets = [];
    let cachedFailure = null;
    const rebuildRemuxTargets = () => {
      remuxTargets = iptvRemuxTargets(ch);
      availableTargets = [];
      cachedFailure = null;
      for (const target of remuxTargets) {
        const cached = iptvNativeErrorCache.get(idHash(`remux:${ch.idx}:${target.url}`));
        if (cached && cached.until > Date.now()) {
          if (!cachedFailure) cachedFailure = cached;
        } else {
          availableTargets.push(target);
        }
      }
    };
    rebuildRemuxTargets();
    if (!availableTargets.length && cachedFailure) {
      return sendIptvNativeError(ctx.res, cachedFailure.status, cachedFailure.reason);
    }
    // Decide copy vs transcode ONCE, up front (sequential probe, so it never opens a second concurrent
    // upstream). Browser/WebView2 clients on a non-H.264 channel get an H.264 transcode; native + H.264
    // keep the cheap copy. Cached per channel, so only the first-ever browser play of a channel probes.
    let transcodeVideo = false;
    const liveTranscodeAllowed = videoTranscodeEnabled()
      && !(user && user.policy && user.policy.allowTranscode === false)
      && (maxVideoTranscodes() === 0 || activeVideoTranscodes() < maxVideoTranscodes());
    if (liveTranscodeAllowed && iptvRequestIsBrowser(ctx) && availableTargets.length && !ctx.res.destroyed) {
      try { transcodeVideo = await iptvBrowserNeedsVideoTranscode(ch, availableTargets[0], ctx); } catch {}
      if (transcodeVideo) console.log(`[iptv codec] "${ch.name}" non-H.264 source → transcoding to H.264 for the web player`);
    }
    if (ctx.res.destroyed) return;
    const shareCid = String(ctx.url.searchParams.get('cid') || '');
    const remuxShareKey = iptvShareKey({ idx: ch.idx, id: ch.id, sourceId: ch.sourceId }, shareCid, false);
    const liveSlot = beginIptvLiveSlot(ctx, { idx: ch.idx, name: ch.name, sourceId: ch.sourceId }, remuxShareKey);
    // Overall cap bounds the whole startup; each attempt gets its own fresh first-byte budget
    // (reset via beginAttemptBudget) so a slow high-ranked source can't starve its alternates.
    // startupRemaining is the tighter of the two, so timers/redirect gates respect both.
    const overallDeadline = Date.now() + LIVE_REMUX_TOTAL_STARTUP_BUDGET_MS;
    let attemptDeadline = Date.now() + LIVE_REMUX_ATTEMPT_BUDGET_MS;
    const beginAttemptBudget = () => { attemptDeadline = Date.now() + LIVE_REMUX_ATTEMPT_BUDGET_MS; };
    const overallRemaining = () => overallDeadline - Date.now();
    const startupRemaining = () => Math.min(attemptDeadline - Date.now(), overallRemaining());
    const finishLiveStartupTimeout = (target, reason = 'live stream startup timeout') => {
      liveSlot.done('startup timeout');
      if (target && target.url) {
        iptvNativeErrorCache.set(idHash(`remux:${ch.idx}:${target.url}`), {
          status: 504,
          reason,
          until: Date.now() + IPTV_NATIVE_ERROR_TTL_MS,
        });
      }
      console.error(`[iptv] "${ch.name}" remux startup timeout`);
      if (!ctx.res.headersSent && !ctx.res.destroyed) return sendIptvNativeError(ctx.res, 504, reason);
      try { if (!ctx.res.destroyed) ctx.res.destroy(); } catch {}
      return undefined;
    };
    // Attempt 1 uses HLS-friendly demuxer options; if ffmpeg dies before emitting a single
    // byte (non-HLS channel, or an older ffmpeg without those options) retry once plain.
    let targetIndex = 0;
    const attempt = async (target, hlsFriendly, retriesLeft) => {
      if (liveSlot.closed) return;
      if (overallRemaining() <= 0) return finishLiveStartupTimeout(target);
      beginAttemptBudget(); // each source/retry gets its own first-byte window, bounded by the overall cap
      let pin;
      try {
        pin = isPersonalIptv
          ? await validateAndPinIptvUrl(target.url, 'Live stream URL', { personal: true })
          : await validateAndPinIptvUrl(target.url, 'Live stream URL');
      }
      catch (e) {
        liveSlot.done('blocked upstream');
        console.error(`[iptv] "${ch.name}" blocked remux upstream: ${sanitizeIptvLogError(e)}`);
        if (!ctx.res.headersSent) send(ctx.res, e.status || 400, { error: e.message || 'blocked live stream url' });
        else try { ctx.res.destroy(); } catch {}
        return;
      }
      // The validate/DNS-pin await can take a while on slow providers; if the client gave up in
      // that window, don't spawn ffmpeg + hold an upstream provider connection for nothing.
      if (liveSlot.closed || ctx.res.destroyed) { liveSlot.done('client closed'); return; }
      // ffmpeg opens its own provider connection here: make room under "Max connections" first.
      const room = makeRoomOnIptvSource(ch.sourceId, liveSlot.key);
      if (!room.ok) {
        liveSlot.done('provider limit');
        if (!ctx.res.headersSent && !ctx.res.destroyed) sendIptvNativeError(ctx.res, room.status, room.reason);
        return;
      }
      if (room.closed) {
        await new Promise((r) => setTimeout(r, room.ffmpegClosed ? IPTV_LIVE_RETUNE_GRACE_MS : IPTV_LIVE_RETUNE_GRACE_NATIVE_MS));
        if (liveSlot.closed || ctx.res.destroyed) { liveSlot.done('client closed'); return; }
      }
      let ff;
      let useLiveTranscode = false;
      if (transcodeVideo && videoTranscodeEnabled() && tryAcquireVideoTranscodeSlot()) {
        useLiveTranscode = true;
      }
      try {
        // A playlist decides what ffmpeg opens next. For a viewer who is not an admin, ffmpeg reads it
        // from this server, so an address inside it passes the same check as the channel.
        ff = user.role !== 'admin'
          ? spawnLiveRemux(`http://127.0.0.1:${server.address().port}${iptvMediaUriFor(ctx, user, ch)(target.url)}`, { hlsFriendly, transcodeVideo: useLiveTranscode })
          : spawnLiveRemux(iptvRemuxInputHref(pin, target.url), {
            hlsFriendly,
            headers: pin.hostHeader ? { Host: pin.hostHeader } : undefined,
            transcodeVideo: useLiveTranscode,
          });
      }
      catch (e) {
        if (useLiveTranscode) releaseVideoTranscodeSlot();
        liveSlot.done('spawn failed');
        console.error('[iptv]', sanitizeIptvFfmpegError(e.message));
        if (!ctx.res.headersSent) send(ctx.res, 502, { error: 'live stream unavailable' });
        else try { ctx.res.destroy(); } catch {}
        return;
      }
      if (useLiveTranscode) trackVideoTranscodeProcess(ff);
      // This ffmpeg holds one provider connection of the source until it exits.
      const untrackFfmpeg = trackIptvSourceStream({
        sourceId: ch.sourceId,
        kind: 'ffmpeg-url',
        label: iptvNativeLogLabel({ idx: ch.idx, name: ch.name }),
        isClosed: () => liveSlot.closed,
        viewerCount: () => 1,
        viewerSlots: () => new Set([liveSlot.key].filter(Boolean)),
        close: (reason) => liveSlot.close(reason),
      });
      ff.once('close', untrackFfmpeg);
      ff.once('error', untrackFfmpeg);
      let wrote = false, err = '';
      let idleTimer = null;
      let clientClosed = false;
      const clearIdle = () => { if (idleTimer) clearTimeout(idleTimer); idleTimer = null; };
      const armIdle = (ms) => {
        clearIdle();
        const waitMs = wrote ? ms : Math.min(ms, Math.max(250, startupRemaining()));
        idleTimer = setTimeout(() => {
          console.error(`[iptv] "${ch.name}" remux stalled without output for ${Math.round(waitMs / 1000)}s`);
          try { ff.kill('SIGKILL'); } catch {}
        }, waitMs);
        idleTimer.unref();
      };
      const stopForClientClose = () => {
        if (clientClosed) return;
        clientClosed = true;
        clearIdle();
        try { if (ctx.req.socket && !ctx.req.socket.destroyed) ctx.req.socket.destroy(); } catch {}
        try { ff.kill('SIGKILL'); } catch {}
        try { if (!ctx.res.destroyed) ctx.res.destroy(); } catch {}
        liveSlot.done('client closed');
      };
      liveSlot.setCloser((reason) => {
        if (clientClosed) return;
        clientClosed = true;
        clearIdle();
        try { if (ctx.req.socket && !ctx.req.socket.destroyed) ctx.req.socket.destroy(); } catch {}
        try { ff.kill('SIGKILL'); } catch {}
        try { if (!ctx.res.destroyed) ctx.res.destroy(); } catch {}
      });
      armIdle(LIVE_REMUX_FIRST_BYTE_TIMEOUT_MS);
      ff.stdout.on('data', (chunk) => {
        if (!wrote) {
          wrote = true;
          ctx.res.writeHead(200, {
            'content-type': 'video/mp4',
            'cache-control': 'no-store',
            connection: 'close',
            'x-accel-buffering': 'no',
          });
          if (typeof ctx.res.flushHeaders === 'function') ctx.res.flushHeaders();
        }
        armIdle(LIVE_REMUX_IDLE_TIMEOUT_MS);
        if (!ctx.res.destroyed && !ctx.res.write(chunk)) {
          try { ff.stdout.pause(); } catch {}
          ctx.res.once('drain', () => {
            if (!clientClosed && !ctx.res.destroyed) {
              try { ff.stdout.resume(); } catch {}
            }
          });
        }
      });
      ff.stderr.on('data', (d) => { err = keepFfmpegStderr(err, d); }); // head keeps the HTTP status, tail keeps the death line
      ff.on('error', (e) => {
        clearIdle();
        liveSlot.done('spawn error');
        console.error('[iptv spawn]', sanitizeIptvFfmpegError(e.message));
        if (!ctx.res.headersSent) send(ctx.res, 502, { error: 'live stream unavailable' });
        else try { ctx.res.destroy(); } catch {}
      });
      ff.on('close', async (codeNum) => {
        clearIdle();
        ctx.req.off('close', stopForClientClose);
        ctx.res.off('close', stopForClientClose);
        if (clientClosed) return;
        const status = iptvRemuxStatusFromFfmpeg(err);
        const reason = iptvNativeFailureReason(status || 502, err);
        const providerRejected = [401, 403, 429].includes(status);
        err = sanitizeIptvFfmpegError(err);
        // Only the OVERALL cap ends startup with a 504; a spent per-attempt budget must fall
        // through to redirect-resolve / same-url retry / the next ranked source below.
        if (codeNum && !wrote && overallRemaining() <= 0) return finishLiveStartupTimeout(target);
        if (codeNum && !wrote && !providerRejected && !target.redirectResolved && !target.redirectProbeFailed && shouldResolveIptvRemuxRedirect(err) && !ctx.res.destroyed && startupRemaining() > 1500) {
          try {
            const redirectUrl = await resolveIptvRemuxRedirectFor(target.url, { maxHops: 5, personal: isPersonalIptv });
            if (redirectUrl && redirectUrl !== target.url && !ctx.res.destroyed) {
              const redirected = { ...target, url: redirectUrl, label: target.label ? `${target.label} redirect` : 'redirect', redirectResolved: true };
              const redirectHls = hlsFriendly || iptvRemuxTargetLikelyHls(redirected);
              console.error(`[iptv] "${ch.name}" ${target.label || 'stream'} remux resolved provider redirect - retrying safely`);
              return attempt(redirected, redirectHls, redirectHls ? 1 : 0);
            }
          } catch (e) {
            target.redirectProbeFailed = true;
            console.error(`[iptv] "${ch.name}" redirect probe failed: ${sanitizeIptvLogError(e)}`);
          }
        }
        if (codeNum && !wrote && overallRemaining() <= 0) return finishLiveStartupTimeout(target);
        if (codeNum && !wrote && !providerRejected && pin && typeof pin.onFailure === 'function') {
          try { pin.onFailure(); } catch {}
        }
        if (codeNum && !wrote && retriesLeft > 0 && !providerRejected && !ctx.res.destroyed) {
          // Retry the SAME url once before burning an alternate (TS) provider connection. Keep the
          // HLS options unless ffmpeg actually rejected THEM (old build / non-HLS input) — dropping
          // them on a genuine HLS stream just guarantees the next failure ("URL ... is not in
          // allowed_segment_extensions"), which is what was making channels read as unavailable.
          const retryHls = hlsFriendly && !ffmpegRejectedHlsOptions(err);
          console.error(`[iptv] "${ch.name}" attempt failed (${ffmpegErrorTail(err, 200) || err.slice(0, 120).trim() || `exit ${codeNum}`}) — retrying ${retryHls ? 'HLS' : 'plain'}`);
          return attempt(target, retryHls, retriesLeft - 1);
        }
        if (codeNum && !wrote && targetIndex + 1 < availableTargets.length && !ctx.res.destroyed) {
          const failedLabel = target.label || 'stream';
          targetIndex++;
          const next = availableTargets[targetIndex];
          const nextHls = iptvRemuxTargetLikelyHls(next);
          console.error(`[iptv] "${ch.name}" ${failedLabel} remux failed (${ffmpegErrorTail(err, 200) || err.slice(0, 120).trim() || `exit ${codeNum}`}) - trying ${next.label || 'alternate'} source`);
          return attempt(next, nextHls, nextHls ? 1 : 0);
        }
        if (codeNum && !wrote) {
          liveSlot.done('failed');
          const failureKey = idHash(`remux:${ch.idx}:${target.url}`);
          iptvNativeErrorCache.set(failureKey, {
            status: status || 502,
            reason,
            until: Date.now() + iptvNativeFailureCacheTtl(status || 502, reason),
          });
          if (iptvNativeErrorCache.size > 2000) iptvNativeErrorCache = new Map([...iptvNativeErrorCache].slice(-1000));
          debug.fail('iptv', `"${ch.name}" could not start (exit ${codeNum}, ${reason}) — every source tried — reason: ${ffmpegErrorTail(err, 400) || err.slice(0, 200).trim() || 'ffmpeg wrote no error line'}`);
          if (!ctx.res.headersSent && !ctx.res.destroyed) return sendIptvNativeError(ctx.res, status || 502, reason);
        }
        // Log the channel NAME only (the url embeds the provider account).
        if (codeNum && wrote) {
          const line = `"${ch.name}" live remux died mid-stream (exit ${codeNum}) — reason: ${ffmpegErrorTail(err) || 'ffmpeg wrote no error line'}`;
          debug.fail('iptv', line);
          debug.issue(`live: ${line}`);
        }
        liveSlot.done(codeNum ? 'ended with error' : 'ended');
        try { ctx.res.end(); } catch {}
        try { if (ctx.req.socket && !ctx.req.socket.destroyed) ctx.req.socket.destroy(); } catch {}
      });
      ctx.req.once('close', stopForClientClose);
      ctx.res.once('close', stopForClientClose);
    };
    let startDelayTimer = null;
    const startAttempt = () => {
      if (startDelayTimer) startDelayTimer = null;
      if (liveSlot.closed || ctx.res.destroyed) return;
      liveSlot.kind = 'ffmpeg-url'; // legacy path: ffmpeg owns the provider connection
      const first = availableTargets[targetIndex] || remuxTargets[0];
      const likelyHls = iptvRemuxTargetLikelyHls(first);
      attempt(first, likelyHls, likelyHls ? 1 : 0);
    };
    // PREFERRED browser path: Node opens the single-stream TS (resolving provider redirects, pinning
    // IPv4, sending a browser UA — the robust open the bare-ffmpeg-URL path can't do) and pipes the
    // bytes into a stdin-fed ffmpeg that only remuxes to fMP4. ffmpeg never touches the provider, so
    // the redirect / Cloudflare-IPv6 / HLS-segment failures that made channels read "unavailable" on
    // web are gone — this is the exact TS source the Android native player streams reliably. Any
    // pre-first-byte failure falls back to the legacy URL-opening loop (covers HLS-only providers).
    const tsPipeTarget = [ch.nativeUrl, ch.url].find((u) => u && iptvNativeMime(u) === 'video/mp2t') || '';
    const tsPipeRemux = async (tsTarget, onFail) => {
      liveSlot.kind = 'ts-pipe'; // Node owns the upstream socket; eviction tears it down synchronously
      let settled = false, wrote = false, up = null, ff = null, errBuf = '', idleTimer = null;
      let hub = null, pipeSub = null, openedHub = false, handedOff = false;
      const shareCid = ctx.url && ctx.url.searchParams ? String(ctx.url.searchParams.get('cid') || '') : '';
      const shareKey = iptvShareKey({ idx: ch.idx, id: ch.id, sourceId: ch.sourceId }, shareCid, false);
      const label = iptvNativeLogLabel({ idx: ch.idx, name: ch.name });
      const clearIdle = () => { if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; } };
      const cleanup = () => {
        clearIdle();
        if (!handedOff) {
          try { if (up) { up.removeAllListeners('error'); up.on('error', () => {}); up.destroy(); } } catch {}
        }
        try { if (ff) ff.kill('SIGKILL'); } catch {}
      };
      const leaveHub = (reason) => {
        if (!pipeSub || !hub || !hub.subs.has(pipeSub)) return;
        pipeSub.onClose = null;
        hub.unsubscribe(pipeSub, reason, { keepSlot: reason === 'remux fallback' });
      };
      const giveUp = (reason) => {
        if (settled) return; settled = true;
        leaveHub('remux fallback');
        cleanup();
        if (openedHub && hub && !hub.closed && hub.state === 'starting') {
          hub.failAll((res) => { if (!res.headersSent && !res.destroyed) sendIptvNativeError(res, 503, 'live stream restarting - retry'); });
        }
        console.error(`[iptv ts-pipe] "${ch.name}" ${reason} — falling back to URL remux`);
        onFail();
      };
      const armIdle = (ms) => {
        clearIdle();
        const wait = wrote ? ms : Math.min(ms, Math.max(250, startupRemaining()));
        idleTimer = setTimeout(() => { if (!wrote) giveUp('startup timeout'); else { try { if (ff) ff.kill('SIGKILL'); } catch {} } }, wait);
        if (idleTimer.unref) idleTimer.unref();
      };
      const startFfmpeg = () => {
        if (ff) return true;
        let useStdinTranscode = false;
        if (transcodeVideo && videoTranscodeEnabled() && tryAcquireVideoTranscodeSlot()) {
          useStdinTranscode = true;
        }
        try { ff = spawnLiveRemuxStdin({ transcodeVideo: useStdinTranscode }); }
        catch (e) { if (useStdinTranscode) releaseVideoTranscodeSlot(); giveUp(`spawn failed (${e.message})`); return false; }
        if (useStdinTranscode) trackVideoTranscodeProcess(ff);
        ff.on('error', (e) => giveUp(`ffmpeg error (${e.message})`));
        ff.stdin.on('error', () => {}); // EPIPE when ffmpeg is killed mid-write — expected, swallow
        ff.stderr.on('data', (d) => { errBuf = keepFfmpegStderr(errBuf, d); });
        ff.stdout.on('data', (chunk) => {
          if (settled && !wrote) return;
          if (!wrote) {
            wrote = true;
            ctx.res.writeHead(200, { 'content-type': 'video/mp4', 'cache-control': 'no-store', connection: 'close', 'x-accel-buffering': 'no' });
            if (typeof ctx.res.flushHeaders === 'function') ctx.res.flushHeaders();
          }
          armIdle(LIVE_REMUX_IDLE_TIMEOUT_MS);
          if (!ctx.res.destroyed && !ctx.res.write(chunk)) {
            try { ff.stdout.pause(); } catch {}
            ctx.res.once('drain', () => { try { if (!settled) ff.stdout.resume(); } catch {} });
          }
        });
        ff.on('close', (code) => {
          clearIdle();
          if (settled) return;
          // stdin-fed ffmpeg never sees the provider URL, so its stderr tail is safe to log and is
          // the only way to tell a codec ffmpeg rejects from a TS that simply never carried video.
          if (!wrote) {
            // The last two lines are often only the echo ("[af#0:1] … -22", "Nothing was written"):
            // keep the line that says what failed (a start mid-GOP: "dimensions not set", "Could
            // not write header") in front of them.
            const all = errBuf.replace(/\r/g, '\n').split('\n').map((l) => l.trim()).filter(Boolean);
            const cause = all.filter((l) => /dimensions not set|could not write header|could not find codec parameters|invalid data found/i.test(l)).slice(0, 2);
            const tail = [...new Set([...cause, ...all.slice(-2)])].join(' | ').slice(0, 360);
            return giveUp(`ffmpeg exited before output (code ${code}${tail ? `: ${tail}` : ''})`);
          }
          settled = true;
          if (code) {
            // A shared-hub viewer whose ffmpeg died after it had video: the viewer's picture
            // just stopped. Without this line the log shows a clean "ended".
            const line = `"${ch.name}" live remux (shared) died mid-stream (exit ${code}) — reason: ${ffmpegErrorTail(errBuf) || 'ffmpeg wrote no error line'}`;
            debug.fail('iptv', line);
            debug.issue(`live: ${line}`);
          }
          leaveHub(code ? 'ended with error' : 'ended');
          try { ctx.res.end(); } catch {}
          liveSlot.done(code ? 'ended with error' : 'ended');
        });
        return true;
      };
      const feed = (chunk) => {
        if (!ff && !startFfmpeg()) return false;
        if (!ff || !ff.stdin.writable) return false;
        return ff.stdin.write(chunk);
      };
      const bindHub = (targetHub) => {
        hub = targetHub;
        pipeSub = targetHub.subscribe(ctx, liveSlot, `${label} remux`, {
          mode: 'pipe',
          onLive: () => { startFfmpeg(); },
          onChunk: feed,
          onFail: () => { if (!settled) giveUp('shared upstream failed'); },
          onClose: (reason) => {
            if (settled) { try { if (ff) ff.kill('SIGKILL'); } catch {} return; }
            // Upstream finished: let ffmpeg drain its stdin so the last fMP4 bytes reach the
            // browser. SIGKILL here races a short TS (the Xtream fixture ends in one write).
            if (/upstream ended/i.test(String(reason || ''))) {
              if (ff && ff.stdin && ff.stdin.writable) { try { ff.stdin.end(); } catch {} return; }
              if (!wrote) return giveUp('upstream ended before output');
            }
            settled = true;
            cleanup();
            // The opener left (a zap away) before the provider answered: its upstream request is
            // gone with it, so the hub can never go live. Fail it and take it out of the share map,
            // or every later viewer of this channel joins a hub that never starts (brief 113, P1-3).
            if (openedHub && hub && !hub.closed && hub.state === 'starting') {
              hub.failAll((res) => { if (!res.headersSent && !res.destroyed) sendIptvNativeError(res, 503, 'live stream restarting - retry'); });
            }
            try { if (!ctx.res.destroyed && !ctx.res.writableEnded) ctx.res.destroy(); } catch {}
          },
        });
      };
      const existingHub = iptvSharedHubs.get(shareKey);
      if (existingHub && existingHub.joinable() && !existingHub.finite) {
        bindHub(existingHub);
        console.log(`[iptv share] ${label} remux joined shared upstream (${existingHub.subs.size} viewer(s))`);
        beginAttemptBudget();
        armIdle(LIVE_REMUX_FIRST_BYTE_TIMEOUT_MS);
        return;
      }
      // A new provider stream: make room under the source's "Max connections" first (brief 113).
      const room = makeRoomOnIptvSource(ch.sourceId, liveSlot.key);
      if (!room.ok) {
        settled = true;
        liveSlot.done('provider limit');
        if (!ctx.res.headersSent && !ctx.res.destroyed) sendIptvNativeError(ctx.res, room.status, room.reason);
        return;
      }
      hub = createIptvLiveHub(shareKey, `${label} remux`, { sourceId: ch.sourceId });
      trackIptvHub(hub, liveSlot.key);
      iptvSharedHubs.set(shareKey, hub);
      openedHub = true;
      bindHub(hub);
      // Open the TS stream, following provider redirects per-hop with a fresh IPv4 pin + browser UA
      // (the .ts endpoint 302s to a CDN — the native player follows it, so we must too). The bare
      // ffmpeg URL path is the fallback for HLS-only providers. On success the hub owns the upstream
      // so a later native or browser viewer of this channel joins instead of opening another.
      const openUpstream = (rawUrl, hop) => {
        if (settled || liveSlot.closed || ctx.res.destroyed) return;
        if (hop > 5) return giveUp('too many redirects');
        validateAndPinIptvUrl(rawUrl, 'Live stream URL', { personal: isPersonalIptv }).then((pin) => {
          if (settled || liveSlot.closed || ctx.res.destroyed) return;
          let u;
          try { u = new URL(pin.href); } catch { return giveUp('invalid url'); }
          const lib = u.protocol === 'https:' ? https : http;
          up = lib.request(u, {
            method: 'GET', agent: false,
            headers: { 'user-agent': iptvPlaybackUserAgent(hop), accept: '*/*', connection: 'close' },
            ...(pin && typeof pin.lookup === 'function' ? { lookup: pin.lookup } : {}),
          }, (res) => {
            if (settled) { res.resume(); return; }
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
              res.resume();
              let next; try { next = new URL(res.headers.location, u).href; } catch { return giveUp('bad redirect location'); }
              return openUpstream(next, hop + 1);
            }
            if (res.statusCode !== 200) { res.resume(); return giveUp(`upstream HTTP ${res.statusCode}`); }
            handedOff = true;
            const upstreamReq = up;
            up = null;
            const headers = {
              'content-type': res.headers['content-type'] || 'video/mp2t',
              'cache-control': 'no-store',
              connection: 'close',
              'x-accel-buffering': 'no',
            };
            hub.attach(res, upstreamReq, 200, headers);
          });
          up.on('error', (e) => giveUp(`upstream connect error (${e.code || e.message})`));
          up.setTimeout(Math.max(1500, startupRemaining()), () => giveUp('upstream timeout'));
          up.end();
        }).catch((e) => giveUp(`blocked upstream (${sanitizeIptvLogError(e)})`));
      };
      beginAttemptBudget(); // the TS-pipe open is its own attempt — don't let it eat the URL-remux fallback's budget
      armIdle(LIVE_REMUX_FIRST_BYTE_TIMEOUT_MS);
      if (room.closed) {
        // Same short grace as a retune after a stream was stopped for the limit.
        const t = setTimeout(() => openUpstream(tsTarget, 0), room.ffmpegClosed ? IPTV_LIVE_RETUNE_GRACE_MS : IPTV_LIVE_RETUNE_GRACE_NATIVE_MS);
        if (t.unref) t.unref();
      } else {
        openUpstream(tsTarget, 0);
      }
    };
    const begin = () => {
      if (startDelayTimer) startDelayTimer = null;
      if (liveSlot.closed || ctx.res.destroyed) return;
      // Kill-switch: ?nopipe=1 (per request) or TRIBOON_IPTV_NOPIPE=1 (whole box) reverts to the
      // legacy ffmpeg-opens-the-URL remux without a redeploy, in case a provider misbehaves.
      if (tsPipeTarget && ctx.url.searchParams.get('nopipe') !== '1' && process.env.TRIBOON_IPTV_NOPIPE !== '1') {
        return tsPipeRemux(tsPipeTarget, () => {
          if (!liveSlot.closed && !ctx.res.destroyed && !ctx.res.headersSent) return startAttempt();
          // No fallback can run (the viewer left, or bytes were already sent): end the request
          // instead of leaving it open with nothing behind it.
          liveSlot.done('failed');
          try {
            if (ctx.res.destroyed || ctx.res.writableEnded) return undefined;
            if (!ctx.res.headersSent) sendIptvNativeError(ctx.res, 502, 'live stream unavailable');
            else ctx.res.end();
          } catch {}
          return undefined;
        });
      }
      startAttempt();
    };
    liveSlot.setCloser((reason) => {
      if (startDelayTimer) clearTimeout(startDelayTimer);
      try { if (!ctx.res.destroyed) ctx.res.destroy(); } catch {}
    });
    if (liveSlot.replaced) {
      // Grace by the PREVIOUS stream's teardown: a Node-owned upstream (ts-pipe / native proxy) is
      // already destroyed synchronously by the eviction, so a browser→browser zap on the preferred
      // ts-pipe path only needs the native-sized cushion — the full 650ms (which exists for a killed
      // legacy ffmpeg to release its provider socket) was ~530ms of avoidable dead air per zap.
      // Unknown/legacy stays conservative.
      const prevNodeOwned = liveSlot.replacedKind === 'ts-pipe' || liveSlot.replacedKind === 'native-proxy';
      startDelayTimer = setTimeout(begin, prevNodeOwned ? IPTV_LIVE_RETUNE_GRACE_NATIVE_MS : IPTV_LIVE_RETUNE_GRACE_MS);
      startDelayTimer.unref();
    } else {
      begin();
    }
  },

  // Watchlist (per user): a saved "want to watch" set, separate from watch progress.
  watchlistList: async (ctx) => {
    const all = store.read('watchlist', {});
    const prefix = `${ctx.user.id}:`;
    send(ctx.res, 200, Object.entries(all).filter(([k]) => k.startsWith(prefix))
      .map(([k, v]) => ({ key: k.slice(prefix.length), ...v }))
      .sort((a, b) => b.addedAt - a.addedAt));
  },
  watchlistToggle: async (ctx) => {
    const b = await readJson(ctx.req);
    if (!b.key) return send(ctx.res, 400, { error: 'key required' });
    const rawKey = String(b.key).trim().slice(0, 200);
    if (!rawKey) return send(ctx.res, 400, { error: 'key required' });
    b.key = canonicalLocalWatchKey(rawKey, b.meta);
    const k = `${ctx.user.id}:${b.key}`;
    const prefix = `${ctx.user.id}:`;
    let on;
    store.update('watchlist', {}, (all) => {
      if (b.on === false || (b.on === undefined && all[k])) { delete all[k]; on = false; }
      else {
        const cleanMeta = sanitizeStoredMediaMeta(clientWatchMeta(b.meta));
        all[k] = { meta: cleanMeta, addedAt: nextStamp() };
        on = true;
        const mine = Object.entries(all).filter(([key]) => key.startsWith(prefix));
        if (mine.length > 5000) {
          mine.sort((a, b2) => (Number(a[1] && a[1].addedAt) || 0) - (Number(b2[1] && b2[1].addedAt) || 0));
          for (const [oldK] of mine.slice(0, mine.length - 5000)) delete all[oldK];
        }
      }
      return all;
    });
    if (trakt.status(ctx.user.id).linked) trakt.watchlist(ctx.user.id, b.key, on); // fire-and-forget
    send(ctx.res, 200, { key: b.key, on });
  },
  libraryDelete: async (ctx) => {
    const libId = ctx.m[1];
    store.update('libraries', { list: [] }, (s) => { s.list = s.list.filter((l) => l.id !== libId); return s; });
    store.update('libitems', {}, (s) => { delete s[libId]; return s; });
    libraryDb.deleteLibrary(libId);
    // Its saved progress would point at nothing for ever ("That library file is not available"):
    // keep it aside for 30 days instead (brief 99). Catalog-keyed rows stay with their title.
    try {
      if (!store.readFailed('watch') && !store.readFailed('watchlist')) {
        const watch = store.read('watch', {});
        const watchlist = store.read('watchlist', {});
        const orphans = store.read('watchOrphans', {});
        if (parkLibraryRows({ libId, watch, watchlist, orphans })) {
          store.write('watch', watch);
          store.write('watchlist', watchlist);
          store.write('watchOrphans', orphans);
        }
      }
    } catch (e) { console.error('[library delete] keeping progress aside failed:', e && e.message); }
    // Remove this library's cached cover thumbnails (data/thumbs/<libId>-<idx>.jpg) — otherwise
    // deleting a big library leaks thousands of generated jpgs on disk. The '-' delimiter prevents
    // a shorter libId from matching a longer one's files.
    try {
      const dir = path.join(DATA_DIR, 'thumbs');
      const prefix = `${libId}-`;
      for (const f of fs.readdirSync(dir)) {
        if (f.startsWith(prefix) && f.endsWith('.jpg')) { try { fs.unlinkSync(path.join(dir, f)); } catch {} }
      }
    } catch {}
    send(ctx.res, 200, { ok: true });
  },

  libraryEdit: async (ctx) => {
    const b = await readJson(ctx.req);
    let updated = null;
    store.update('libraries', { list: [] }, (s) => {
      const lib = s.list.find((l) => l.id === ctx.m[1]);
      if (!lib) return s;
      if (b.name) lib.name = String(b.name).slice(0, 40);
      if (b.kind && ['movie', 'tv', 'sports', 'music', 'other'].includes(b.kind)) { lib.kind = b.kind; lib.mediaType = (b.kind === 'tv') ? 'tv' : 'movie'; }
      if (b.genreId !== undefined) lib.genreId = b.genreId ? String(b.genreId) : null;
      if (b.sort) lib.sort = String(b.sort);
      if (b.path !== undefined) lib.path = b.path ? String(b.path).slice(0, 300) : null;
      if (b.icon !== undefined) lib.icon = ['auto', 'movie', 'tv', 'star', 'heart', 'fire', 'sparkle'].includes(b.icon) ? b.icon : 'auto';
      if (b.users !== undefined) lib.users = Array.isArray(b.users) ? b.users.map(String).slice(0, 100) : [];
      if (b.tmdbMatch !== undefined) lib.tmdbMatch = b.tmdbMatch === 'local' ? 'local' : 'auto';
      updated = lib;
      return s;
    });
    if (!updated) return send(ctx.res, 404, { error: 'library not found' });
    send(ctx.res, 200, updated);
  },

  // Folder scan: walk lib.path (2 levels), parse "Title (Year)" from names, TMDB-match for
  // art/info. Items (incl. their absolute file and art paths) live server-side only — the
  // local stream/art routes below serve ONLY paths recorded by a scan, never client input.
  // Understands the common Jellyfin/Kodi layout:
  //   Movies/Title (Year) anything/Title....mkv  + poster.jpg + .nfo
  //   Series/Show (Year)/Season 01/Show - S01E02 - name.mp4  + tvshow.nfo + poster.jpg
  // Scans run in the BACKGROUND (a 2000-title library must not hold an HTTP request open):
  // POST returns 202 immediately; poll GET /scanstatus for progress + the final summary.
  libraryScan: async (ctx) => {
    const lib = store.read('libraries', { list: [] }).list.find((l) => l.id === ctx.m[1]);
    if (!lib) return send(ctx.res, 404, { error: 'library not found' });
    if (!lib.path) return send(ctx.res, 400, { error: 'library has no local path — it is a smart view' });
    const st = scanStates.get(lib.id);
    if (st && st.running) return send(ctx.res, 409, { error: 'scan already running' });
    // mode 'scan' (default): pick up new/removed files, REUSE every cached TMDB match —
    // an unchanged library costs a disk walk and zero network. 'metadata': also re-fetch
    // TMDB for every item (fresh posters/ratings). Plex's "Scan Files" vs "Refresh Metadata".
    const b = await readJson(ctx.req).catch(() => ({}));
    const mode = b && b.mode === 'metadata' ? 'metadata' : 'scan';
    const state = { running: true, startedAt: Date.now(), progress: 0, mode };
    scanStates.set(lib.id, state);
    performScan(lib, state, mode)
      .then((sum) => scanStates.set(lib.id, { running: false, finishedAt: Date.now(), mode, ...sum }))
      .catch((e) => {
        console.error('[library scan]', e.message); // full reason (incl. paths) stays server-side
        scanStates.set(lib.id, { running: false, error: 'scan failed — check the library path exists and is readable' });
      });
    send(ctx.res, 202, { started: true, mode });
  },

  libraryScanStatus: async (ctx) => send(ctx.res, 200, scanStates.get(ctx.m[1]) || { running: false, never: true }),

  // Fix a wrong TMDB match (admin): body { idx, tmdbId } — a TMDB id forces that exact
  // match; null reverts to folder/NFO info. The override is stored ON the item and honored
  // by every future scan, then a quick rescan applies it (all other items just reuse).
  libraryMatch: async (ctx) => {
    const lib = store.read('libraries', { list: [] }).list.find((l) => l.id === ctx.m[1]);
    if (!lib) return send(ctx.res, 404, { error: 'library not found' });
    if (!lib.path) return send(ctx.res, 400, { error: 'smart views have no scanned items' });
    const b = await readJson(ctx.req);
    const idx = parseInt(b.idx, 10);
    const item = libraryItemByIndex(lib.id, idx);
    if (!item) return send(ctx.res, 404, { error: 'item not found — rescan first' });
    if (item.kind === 'episode') return send(ctx.res, 400, { error: 'fix the match on the SHOW — its episodes follow' });
    const ov = b.tmdbId === 'auto' ? 'auto' // clear the override — back to automatic matching
      : (b.tmdbId === null || b.tmdbId === 'none') ? 'none'
      : (Number.isInteger(+b.tmdbId) && +b.tmdbId > 0 ? +b.tmdbId : null);
    if (ov === null) return send(ctx.res, 400, { error: 'tmdbId must be a TMDB id, null for folder info, or "auto"' });
    if (ov === 'auto') {
      delete item.matchOverride; item.tmdbId = null; item.poster = null; item.backdrop = null;
    } else if (ov === 'none') {
      item.matchOverride = 'none'; item.tmdbId = null; item.poster = null; item.backdrop = null;
      queueLibraryThumb(lib.id, idx, libraryThumbSourceFile(lib.id, item));
    } else item.matchOverride = ov;
    if (!(libraryDb.available && libraryDb.updateItem(lib.id, idx, item))) {
      store.update('libitems', {}, (s) => {
        const it = s[lib.id] && s[lib.id].items[idx];
        if (it) {
          if (ov === 'auto') { delete it.matchOverride; it.tmdbId = null; it.poster = null; it.backdrop = null; }
          else if (ov === 'none') { it.matchOverride = 'none'; it.tmdbId = null; it.poster = null; it.backdrop = null; }
          else it.matchOverride = ov;
        }
        return s;
      });
    }
    const st = scanStates.get(lib.id);
    if (st && st.running) return send(ctx.res, 202, { started: false, queued: true }); // next scan applies it
    const state = { running: true, startedAt: Date.now(), progress: 0, mode: 'scan' };
    scanStates.set(lib.id, state);
    performScan(lib, state, 'scan')
      .then((sum) => scanStates.set(lib.id, { running: false, finishedAt: Date.now(), mode: 'scan', ...sum }))
      .catch((e) => {
        console.error('[library match]', e.message);
        scanStates.set(lib.id, { running: false, error: 'rescan failed — check the library path' });
      });
    send(ctx.res, 202, { started: true });
  },
};

async function performScan(lib, state, mode = 'scan') {
    const VIDEO = /\.(mkv|mp4|avi|m4v|ts|webm|mov)$/i;
    const AUDIO = /\.(mp3|flac|m4a|ogg|opus|wav)$/i;
    const wantAudio = lib.kind === 'music';
    const MEDIA = wantAudio ? AUDIO : VIDEO;
    const items = [];
    // Previous scan, keyed by file path (movies/episodes) or folder (shows): known items
    // keep their TMDB match + addedAt, so a rescan only hits TMDB for genuinely NEW files.
    // mode 'metadata' ignores the match cache (fresh lookups) but still preserves addedAt.
    const prevItems = (libraryRecord(lib.id) || { items: [] }).items;
    const prevBy = new Map(prevItems.map((it) => [it.kind === 'show' ? `show:${it.dir || ''}` : it.file, it]));
    const autoTmdb = libraryAutoTmdbMatch(lib) && !wantAudio && lib.kind !== 'other' && lib.kind !== 'sports';
    const reuse = (key) => {
      const p = prevBy.get(key);
      if (mode === 'metadata' || !p || !p.tmdbId) return null;
      if (typeof p.matchOverride === 'number') return p;
      if (!autoTmdb) return null;
      // Stale first-hit TMDB ids (Do Sag → Return of the King) must be looked up again.
      if (!libraryItemMatchesTmdb(p)) return null;
      return p;
    };
    // Admin match override (set via POST /api/libraries/:id/match), carried across scans:
    // 'none' = never TMDB-match this item (folder/NFO info only); a number = ALWAYS match
    // that exact TMDB id (fixes "wrong cover/info" picks for good).
    const ovOf = (key) => (prevBy.get(key) || {}).matchOverride;
    // A renamed or moved folder is a new path, so its admin pick (Fix match / use folder info)
    // used to be lost. Only MANUAL picks follow the file: a movie by the same file name whose old
    // path is gone, a show by its episode file names. Automatic matches are looked up again.
    // "The same file" also means the same modified time (a rename keeps it; addedAt holds it):
    // generic names like video.mp4 or S01E01.mp4 alone must not hand a deleted title's pick to
    // a new one.
    const gone = (p) => { try { return !fs.existsSync(p); } catch { return false; } };
    const baseKey = (f) => path.basename(String(f || '')).toLowerCase();
    const fileTime = (f) => { try { return Math.round(fs.statSync(f).mtimeMs); } catch { return null; } };
    const pickedMovies = new Map();
    const pickedShows = [];
    for (const p of prevItems) {
      if (!p || p.matchOverride === undefined) continue;
      if (p.kind === 'movie' && p.file) {
        if (!pickedMovies.has(baseKey(p.file))) pickedMovies.set(baseKey(p.file), []);
        pickedMovies.get(baseKey(p.file)).push(p);
      } else if (p.kind === 'show' && p.dir) {
        const eps = new Map(prevItems.filter((e) => e && e.kind === 'episode' && e.showIdx === p.idx).map((e) => [baseKey(e.file), e.addedAt]));
        pickedShows.push({ p, eps });
      }
    }
    // File names of every episode of a picked show: only those episodes need a modified time.
    const pickedEpNames = new Set();
    for (const { eps } of pickedShows) for (const b of eps.keys()) pickedEpNames.add(b);
    const adoptMoved = (key, kind, file, epFiles) => {
      if (prevBy.has(key)) return;
      let found = [];
      if (kind === 'movie') {
        // No manual pick has this file name: nothing can follow it, so ask the disk nothing.
        const picks = pickedMovies.get(baseKey(file));
        if (!picks) return;
        const t = fileTime(file);
        found = picks.filter((p) => p.file !== file && t !== null && p.addedAt === t && gone(p.file));
      } else {
        if (!pickedShows.length) return;
        const mine = new Map((epFiles || []).map((e) => {
          const b = baseKey(e.file);
          return [b, pickedEpNames.has(b) ? fileTime(e.file) : null];
        }));
        found = pickedShows.filter(({ p, eps }) => {
          if (!mine.size || !gone(p.dir)) return false;
          let same = 0;
          for (const [b, t] of mine) if (t !== null && eps.get(b) === t) same++;
          return same * 2 >= mine.size;
        }).map(({ p }) => p);
      }
      if (found.length === 1) prevBy.set(key, found[0]);
    };
    // A failed lookup (TMDB down, no key) must never WIPE a previously good match — a
    // metadata refresh degrades to "keep what we had" instead of unmatching the library.
    // Title rule (owner, 2026-11-14): a local item shows its FOLDER name (a loose file: its name
    // without release tags). A match only supplies poster, plot, year, rating and episode data; its
    // own title is kept as matchTitle (the read-time check and "Fix match" use it). A hand-written
    // NFO <title> (no scraper id in it) still wins: it is the owner's own text.
    // An NFO title that is only tags ("[1080p]") cleans to nothing: the folder name is shown then.
    const titleOf = (nfo, label, opts) => (nfo && nfo.title && !nfo.scraped && cleanTitle(nfo.title))
      ? { title: cleanTitle(nfo.title), titleSource: 'nfo' }
      : { title: libraryNameParts(label, opts).display, titleSource: 'folder' };
    // Rows scanned before matchTitle existed carried the TMDB title in `title`.
    const prevMatchTitle = (p) => p.matchTitle || (p.titleSource ? null
      : (p.kind === 'episode' ? String(p.title || '').split(' · ')[0] : p.title)) || null;
    const copyMatch = (item, p) => {
      item.tmdbId = p.tmdbId; item.poster = p.poster; item.backdrop = p.backdrop;
      item.genres = p.genres || [];
      item.matchTitle = prevMatchTitle(p);
      item.originalTitle = p.originalTitle || null;
      item.matchSource = typeof item.matchOverride === 'number' ? 'manual'
        : (item.matchSource === 'nfo' ? 'nfo' : (p.matchSource || 'auto'));
      item.overview = item.overview || p.overview; item.rating = item.rating || p.rating;
      if (!item.year && p.year) item.year = p.year;
    };
    const applyHit = (item, found, nfo) => {
      const hit = found.hit;
      item.tmdbId = hit.id; item.poster = hit.poster_path; item.backdrop = hit.backdrop_path;
      item.genres = genresOf(hit);
      item.matchTitle = hit.title || hit.name || null;
      item.originalTitle = hit.original_title || hit.original_name || null;
      item.matchSource = found.source;
      if (!(nfo && nfo.plot)) item.overview = item.overview || hit.overview || '';
      if (!(nfo && nfo.rating)) item.rating = item.rating || hit.vote_average || null;
      if (!item.year) item.year = String(hit.release_date || hit.first_air_date || '').slice(0, 4) || null;
    };
    const keepPrev = (item, key) => {
      const p = prevBy.get(key);
      if (!p || !p.tmdbId) return;
      if (typeof p.matchOverride !== 'number' && !libraryItemMatchesTmdb(p)) return;
      copyMatch(item, p);
    };
    const mtimeOf = (f) => { try { return Math.round(fs.statSync(f).mtimeMs); } catch { return Date.now(); } };
    // addedAt = when this file FIRST appeared (drives "Recently added" + new-episode bumps):
    // known items keep their original stamp; new files use the file's mtime (≈ download time).
    const addedAtOf = (key, file) => { const p = prevBy.get(key); return (p && p.addedAt) || mtimeOf(file); };
    // TMDB genre ids — search results carry genre_ids, direct /movie/<id> fetches genres[].
    const genresOf = (hit) => hit.genre_ids || (hit.genres || []).map((g) => g.id);
    // Folder/file title+year parse lives in library-match.js (libraryNameParts, libraryTmdbQueries).
    // Each folder is LISTED ONCE per pass and the listing is passed down: the art lookup and the
    // NFO reads use it instead of listing the folder again, and an NFO is opened only when the
    // listing has it. On a user share every listing and every failed open is a slow round trip
    // (result 89: 3 listings per film folder, and 3 of 4 file opens were for NFOs that do not exist).
    const listed = new Map(); // dir -> Dirent[] of this pass
    const lsDir = (dir) => {
      let ents;
      try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { ents = []; }
      listed.set(dir, ents);
      return ents;
    };
    const foldName = process.platform === 'win32' ? (s) => s.toLowerCase() : (s) => s;
    const listedFiles = new Map(); // dir -> Map(folded name -> name as listed), built on demand
    // undefined: the folder was not listed this pass (read blind, as before); null: not there;
    // a string: the name as listed (the file to open).
    const listedName = (file) => {
      const dir = path.dirname(file);
      const ents = listed.get(dir);
      if (!ents) return undefined;
      let names = listedFiles.get(dir);
      if (!names) {
        names = new Map(ents.filter((f) => !f.isDirectory()).map((f) => [foldName(f.name), f.name]));
        listedFiles.set(dir, names);
      }
      return names.get(foldName(path.basename(file))) || null;
    };
    // One read per NFO per pass: the art lookup and readNfo share the text.
    const nfoText = new Map();
    const readText = (file) => {
      if (nfoText.has(file)) return nfoText.get(file);
      let text = null;
      try { text = fs.readFileSync(file, 'utf8').slice(0, 200000); } catch {}
      if (nfoText.size >= 32) nfoText.clear();
      nfoText.set(file, text);
      return text;
    };
    // The walk is sync fs, and on an Unraid user share (shfs) every readdir/stat is slow. Run in one
    // go it froze the whole server for a minute 1 min after boot and every 15 min after that: no
    // stream bytes, no usenet logins, Docker health checks timing out (2026-10-11 10:36). Give the
    // event loop a turn between disk calls so playback keeps flowing while the library scans.
    let scanOps = 0;
    const breathe = () => new Promise((resolve) => setImmediate(resolve));
    // Auto-scan deferral at start isn't enough when playback starts 5 seconds AFTER a 15-minute
    // scan begins: a 20K-file share walk held the main loop at 100% CPU (readFileUtf8 63%,
    // readdir 18%) right through 4K playback. Pause auto-scans gently mid-walk while any stream
    // or Live TV viewer is active (up to AUTO_SCAN_DEFER_CAP_MS); manual "Scan now" never pauses.
    let lastPlayCheckAt = 0;
    let pausedForPlaySince = 0;
    const pauseAutoScanIfPlaying = async () => {
      if (!(state && state.auto && !state.autoNoPause)) return;
      const now = Date.now();
      if (now - lastPlayCheckAt < 250) return;
      lastPlayCheckAt = now;
      while (true) {
        const cur = Date.now();
        const busy = playbackActiveForAutoScan(cur);
        if (!busy.vod && !busy.live) { pausedForPlaySince = 0; return; }
        if (!pausedForPlaySince) pausedForPlaySince = cur;
        if (cur - pausedForPlaySince >= AUTO_SCAN_DEFER_CAP_MS) return;
        await new Promise((resolve) => setTimeout(resolve, 1500));
        lastPlayCheckAt = Date.now();
      }
    };
    const maybeBreathe = async () => {
      if ((++scanOps & 3) === 0) {
        await breathe();
        await pauseAutoScanIfPlaying();
      }
    };
    // Display titles: NFO titles often embed the year ("High Copy (2025)") — strip it.
    // Release and country tags ([1080p], (IR)) and a leading "IR - " / "|IR|" go first (result 88 T1).
    const cleanTitle = (t) => cleanNfoTitle(t).replace(/\s*\(\s*(?:19|20)\d{2}\s*\)\s*$/, '').trim();
    const findArt = (dir) => findLibraryArt(dir, { entries: listed.get(dir), readText });
    // NFO year: Persian digits and a Solar Hijri year (1382 -> 2003) count too.
    const nfoYear = (s) => {
      const m = /(?:^|\D)((?:19|20)\d{2}|1[34]\d{2})(?!\d)/.exec(foldPersian(s || ''));
      return m ? String(solarToGregorian(m[1])) : null;
    };
    // Tiny Kodi-NFO reader — title/year/plot/rating plus the TMDB id when present. `scraped` marks
    // an NFO written by a scraper (it names a TMDB/IMDb id): its <title> is the scraper's catalog
    // title, so it never replaces the folder name.
    const readNfo = (file) => {
      const name = listedName(file);
      if (name === null) return null; // the folder listing has no such NFO: no blind open
      const xml = readText(name ? path.join(path.dirname(file), name) : file);
      if (xml === null) return null;
      try {
        const tag = (t) => { const m = new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`, 'i').exec(xml); return m ? m[1].replace(/<!\[CDATA\[|\]\]>/g, '').trim() : null; };
        const uid = /<uniqueid[^>]*type="tmdb"[^>]*>(\d+)<\/uniqueid>/i.exec(xml);
        const tmdbId = uid ? +uid[1] : (parseInt(tag('tmdbid'), 10) || null);
        const scraped = !!(tmdbId || /<uniqueid[^>]*type="(?:imdb|tvdb)"[^>]*>\s*\w+/i.test(xml) || /<imdbid>\s*tt\d+/i.test(xml));
        return { title: tag('title'), year: nfoYear(tag('year') || tag('premiered') || ''),
          plot: tag('plot'), rating: parseFloat(tag('rating')) || null, tmdbId, scraped };
      } catch { return null; }
    };
    const nfoBeside = (file) => readNfo(file.replace(/\.[a-z0-9]+$/i, '.nfo'));
    // Returns { hit, source } or null. source: 'manual' (admin Fix match), 'nfo' (NFO id), 'auto'.
    // A search hit is taken only when the folder name AGREES with it (library-match.js); a near
    // name (Kaval vs Kavalda) or a same-year Persian title with other words stays unmatched.
    const tmdbLookup = async (kind, name) => {
      try {
        if (name.tmdbId) {
          const d = await tmdb.get(`/${kind}/${name.tmdbId}`);
          if (d && d.id) return { hit: d, source: name.manual ? 'manual' : 'nfo' };
        }
        const opts = { file: !!name.file };
        const queries = libraryTmdbQueries(name.label, opts);
        name = { ...name, title: queries[0] || '' }; // the whole cleaned name
        let hit = null;
        for (const text of queries) {
          const q = `/search/${kind}?query=${encodeURIComponent(text)}${name.year ? `&year=${name.year}` : ''}`;
          hit = pickLibraryTmdbHit((await tmdb.get(q)).results || [], name.label, name.year, kind, opts);
          if (hit) break;
        }
        // Year-in-title fallback: "Blade Runner 2049.mkv" (no separate release year) parses as
        // title "Blade Runner" + year 2049 → zero results. Fold the year back into the query
        // before giving up — misses only, so the common case costs nothing extra.
        if (!hit && name.year) {
          hit = pickLibraryTmdbHit(
            (await tmdb.get(`/search/${kind}?query=${encodeURIComponent(`${name.title} ${name.year}`)}`)).results || [],
            name.label, name.year, kind, opts);
        }
        return hit ? { hit, source: 'auto' } : null;
      } catch { return null; }
    };
    const wantTmdb = autoTmdb;
    // A manual pick (Fix match) is applied in a "Folder & NFO only" library too (owner answer 5):
    // the mode only skips the automatic search.
    const manualTmdb = (ov) => typeof ov === 'number' && !wantAudio && lib.kind !== 'other' && lib.kind !== 'sports';
    const pushItem = (base) => { base.idx = items.length; items.push(base); return base; };
    // TMDB lookups are queued and run in PARALLEL BATCHES after the walk — a 2000-title
    // library scans in seconds of disk walk + lookups at 6-wide instead of one-at-a-time.
    const lookupJobs = [];

    // Bounds are RUNAWAY GUARDS, not product limits: episodes count toward the item total,
    // so the old 1000-item ceiling silently dropped every show after the first ~60 — the
    // owner's "not all my TV shows appear". Sized for real archives with headroom.
    const MAX_ITEMS = 25000, MAX_TOP = 5000, MAX_DIR = 2000, MAX_EPS = 1000;
    // Episodes of one show folder: S01E02 / 1x02 files in the folder; inside a season folder
    // ("Season 01", "فصل ۱") also E001 / EP001 / قسمت ۱ / bare "10.mp4"; and a folder holding
    // several such numbered files with no S01E02 at all is a show too (season 1), instead of one
    // "movie" that kept only its largest file. Persian digits count as digits.
    const showEpisodesIn = async (dir, entries) => {
      const eps = [];
      const weak = [];
      let videos = 0;
      for (const f of entries.slice(0, MAX_DIR)) {
        if (f.isFile() && MEDIA.test(f.name)) {
          videos++;
          const n = libraryEpisodeNumber(f.name);
          if (n && n.strong) eps.push({ file: path.join(dir, f.name), s: n.s, e: n.e });
          else if (n) weak.push({ file: path.join(dir, f.name), s: n.s, e: n.e });
        } else if (f.isDirectory() && isLibrarySeasonDir(f.name)) {
          await breathe(); // one turn per season folder read (sync fs, slow on a user share)
          const season = librarySeasonFromDir(f.name);
          for (const g of lsDir(path.join(dir, f.name)).slice(0, MAX_DIR)) {
            if (!g.isFile() || !MEDIA.test(g.name)) continue;
            const n = libraryEpisodeNumber(g.name, { season: season === null ? 1 : season });
            if (n) eps.push({ file: path.join(dir, f.name, g.name), s: n.s, e: n.e });
          }
        }
      }
      const distinct = new Set(weak.map((w) => w.e)).size;
      if (!eps.length && weak.length >= 2 && distinct >= 2 && weak.length * 5 >= videos * 4) eps.push(...weak);
      return eps;
    };
    const scanMovieDir = async (dir, label, entries = null) => {
      let best = null;
      for (const f of (entries || lsDir(dir)).slice(0, MAX_DIR)) {
        if (!f.isFile() || !MEDIA.test(f.name)) continue;
        await maybeBreathe();
        const st = fs.statSync(path.join(dir, f.name));
        if (!best || st.size > best.size) best = { file: path.join(dir, f.name), size: st.size };
      }
      if (!best) return;
      adoptMoved(best.file, 'movie', best.file);
      const nfo = nfoBeside(best.file) || readNfo(path.join(dir, 'movie.nfo'));
      const named = titleOf(nfo, label);
      const item = pushItem({
        kind: 'movie', file: best.file, fileSize: best.size, artFile: findArt(dir),
        title: named.title, titleSource: named.titleSource, year: (nfo && nfo.year) || libraryNameParts(label).year,
        overview: (nfo && nfo.plot) || '', overviewSource: nfo && nfo.plot ? 'nfo' : undefined,
        rating: (nfo && nfo.rating) || null,
        tmdbId: (nfo && nfo.tmdbId) || null, poster: null, backdrop: null,
        genres: [], addedAt: addedAtOf(best.file, best.file),
      });
      const ov = ovOf(best.file);
      if (ov !== undefined) item.matchOverride = ov;
      if (nfo && nfo.tmdbId && typeof ov !== 'number') item.matchSource = 'nfo';
      const nfoLocal = libraryNfoPrefersLocal(nfo, ov);
      const localMeta = libraryScanUsesLocalMetaOnly(lib, ov, nfoLocal);
      const prev = localMeta ? null : reuse(best.file);
      if (localMeta) { item.tmdbId = null; item.poster = null; item.backdrop = null; delete item.matchSource; }
      else if (prev && (typeof ov !== 'number' || prev.tmdbId === ov)) copyMatch(item, prev);
      else if (wantTmdb || manualTmdb(ov)) lookupJobs.push(async () => {
        // A "tv"-kind library searches TV even for season-less folders (mini-series etc.).
        const kind = lib.kind === 'tv' ? 'tv' : 'movie';
        const found = await tmdbLookup(kind, { label, year: item.year, manual: typeof ov === 'number', tmdbId: typeof ov === 'number' ? ov : item.tmdbId });
        if (found) applyHit(item, found, nfo);
        else keepPrev(item, best.file);
      });
    };

    // Episodes carry their show's match identity, so the read-time check judges an episode by the
    // SHOW folder name and the show's match (and an admin or NFO pick on the show covers them).
    const showMatchFields = (show) => ({
      tmdbId: show.tmdbId, poster: show.poster, backdrop: show.backdrop, genres: show.genres,
      matchTitle: show.tmdbId ? (show.matchTitle || null) : null,
      originalTitle: show.tmdbId ? (show.originalTitle || null) : null,
      matchSource: show.tmdbId ? show.matchSource : undefined,
    });
    const scanShowDir = async (dir, label, epFiles) => {
      adoptMoved(`show:${dir}`, 'show', null, epFiles);
      const nfo = readNfo(path.join(dir, 'tvshow.nfo'));
      const named = titleOf(nfo, label);
      const show = pushItem({
        kind: 'show', file: null, artFile: findArt(dir), dir, // dir = the reuse key across scans
        title: named.title, titleSource: named.titleSource, year: (nfo && nfo.year) || libraryNameParts(label).year,
        overview: (nfo && nfo.plot) || '', overviewSource: nfo && nfo.plot ? 'nfo' : undefined,
        rating: (nfo && nfo.rating) || null,
        tmdbId: (nfo && nfo.tmdbId) || null, poster: null, backdrop: null, genres: [],
      });
      const ovS = ovOf(`show:${dir}`);
      if (ovS !== undefined) show.matchOverride = ovS;
      if (nfo && nfo.tmdbId && typeof ovS !== 'number') show.matchSource = 'nfo';
      const nfoLocalShow = libraryNfoPrefersLocal(nfo, ovS);
      const localMetaShow = libraryScanUsesLocalMetaOnly(lib, ovS, nfoLocalShow);
      const prevShow = localMetaShow ? null : reuse(`show:${dir}`);
      const eps = [];
      if (localMetaShow) { show.tmdbId = null; show.poster = null; show.backdrop = null; delete show.matchSource; }
      else if (prevShow && (typeof ovS !== 'number' || prevShow.tmdbId === ovS)) copyMatch(show, prevShow);
      else if (wantTmdb || manualTmdb(ovS)) lookupJobs.push(async () => {
        const found = await tmdbLookup('tv', { label, year: show.year, manual: typeof ovS === 'number', tmdbId: typeof ovS === 'number' ? ovS : show.tmdbId });
        if (found) applyHit(show, found, nfo);
        else keepPrev(show, `show:${dir}`);
        if (!show.tmdbId) return;
        // Episodes were created before the lookup resolved — sync their show-derived fields in O(eps)
        // rather than scanning the entire library items array per show.
        const fields = showMatchFields(show);
        for (const it of eps) {
          Object.assign(it, fields);
          it.title = `${show.title} · S${String(it.s).padStart(2, '0')}E${String(it.e).padStart(2, '0')}`;
        }
      });
      epFiles.sort((a, b) => a.s - b.s || a.e - b.e);
      for (const ep of epFiles.slice(0, MAX_EPS)) {
        await maybeBreathe();
        const epNfo = nfoBeside(ep.file);
        eps.push(pushItem({
          kind: 'episode', file: ep.file, artFile: show.artFile, showIdx: show.idx,
          title: `${show.title} · S${String(ep.s).padStart(2, '0')}E${String(ep.e).padStart(2, '0')}`,
          titleSource: show.titleSource,
          epTitle: (epNfo && epNfo.title) || null, s: ep.s, e: ep.e,
          year: show.year, overview: (epNfo && epNfo.plot) || '', rating: null,
          ...showMatchFields(show),
          addedAt: addedAtOf(ep.file, ep.file),
        }));
      }
      // A show's addedAt rides its NEWEST episode — a fresh S02E05 floats the whole show to
      // the top of "Recently added" (Plex behavior). (Collected above: filtering every item per
      // show was quadratic on big libraries.)
      show.addedAt = eps.length ? Math.max(...eps.map((e2) => e2.addedAt || 0)) : ((prevBy.get(`show:${dir}`) || {}).addedAt || Date.now());
    };

    try {
      const scanRoot = resolveLibraryPath(lib.path);
      if (!fs.existsSync(scanRoot)) {
        throw new Error(`library path not found: ${lib.path}`);
      }
      let top;
      try {
        top = fs.readdirSync(scanRoot, { withFileTypes: true });
      } catch {
        throw new Error(`library path not readable: ${lib.path}`);
      }
      for (const e of top.slice(0, MAX_TOP)) {
        if (items.length >= MAX_ITEMS) break;
        await breathe();
        await pauseAutoScanIfPlaying();
        const full = path.join(scanRoot, e.name);
        if (e.isFile() && MEDIA.test(e.name)) {
          adoptMoved(full, 'movie', full);
          const looseName = libraryNameParts(e.name, { file: true });
          const item = pushItem({ kind: 'movie', file: full, artFile: null, title: looseName.display, titleSource: 'folder',
            year: looseName.year,
            overview: '', rating: null, tmdbId: null, poster: null, backdrop: null,
            genres: [], addedAt: addedAtOf(full, full) });
          const ov = ovOf(full);
          if (ov !== undefined) item.matchOverride = ov;
          const localMetaLoose = libraryScanUsesLocalMetaOnly(lib, ov, false);
          const prev = localMetaLoose ? null : reuse(full);
          if (localMetaLoose) { item.tmdbId = null; item.poster = null; item.backdrop = null; }
          else if (prev && (typeof ov !== 'number' || prev.tmdbId === ov)) copyMatch(item, prev);
          else if (wantTmdb || manualTmdb(ov)) lookupJobs.push(async () => {
            const found = await tmdbLookup(lib.kind === 'tv' ? 'tv' : 'movie', { label: e.name, file: true, year: item.year, manual: typeof ov === 'number', tmdbId: typeof ov === 'number' ? ov : null });
            if (found) applyHit(item, found, null);
            else keepPrev(item, full);
          });
          continue;
        }
        if (!e.isDirectory()) continue;
        // Collect episode files (season subdirs or numbered files in the folder itself).
        const sub = lsDir(full);
        const epFiles = await showEpisodesIn(full, sub);
        for (const f of sub.slice(0, MAX_DIR)) {
          if (f.isDirectory()) await breathe();
          if (!f.isDirectory() || isLibrarySeasonDir(f.name)) continue; // season folders: collected above
          // Media folders nest one more level (Movies/<title>/file.mkv under a kind root).
          const inner = lsDir(path.join(full, f.name));
          const eps2 = await showEpisodesIn(path.join(full, f.name), inner);
          if (eps2.length) await scanShowDir(path.join(full, f.name), f.name, eps2);
          else if (inner.some((g) => g.isFile() && MEDIA.test(g.name))) {
            await scanMovieDir(path.join(full, f.name), f.name, inner);
          }
        }
        if (epFiles.length) await scanShowDir(full, e.name, epFiles);
        else if (sub.some((f) => f.isFile() && MEDIA.test(f.name))) await scanMovieDir(full, e.name, sub);
      }
    } catch (e) {
      throw e; // surfaces as the generic scan-failed state (path details stay in the log)
    }
    // Run the queued TMDB lookups 6-wide (large libraries: ~6× faster than sequential).
    for (let i = 0; i < lookupJobs.length; i += 6) {
      await Promise.all(lookupJobs.slice(i, i + 6).map((j) => j().catch(() => {})));
      state.progress = Math.min(items.length, state.progress + 6);
    }
    // File sizes pair a renamed or moved file with its saved progress (brief 99). Films got theirs
    // from the walk. A known file keeps its stored size; only files new to this pass are asked, plus
    // up to 2000 unsized ones per pass (rows from before 3.4.16), so a share is not stat-ed whole in
    // one pass, and a 20,000-file library is sized (and its rows rewritten) within a few passes
    // instead of every pass for a day.
    let sizeBudget = 2000;
    for (const it of items) {
      if (!it || !it.file || Number.isFinite(it.fileSize)) continue;
      const p = prevBy.get(it.file);
      if (p && Number.isFinite(p.fileSize)) { it.fileSize = p.fileSize; continue; }
      if (p && sizeBudget-- <= 0) continue;
      // Asynchronous: on a busy network share one stat can take seconds, and a sync stat held the
      // whole server for that long (real setup, brief 101). Nothing else waits on these sizes.
      try { it.fileSize = (await fs.promises.stat(it.file)).size; } catch { /* gone or unreadable: no pairing */ }
    }
    // Stable keys: each item named by its place on disk, not its position (library-keys.js).
    const keyRoot = resolveLibraryPath(lib.path);
    assignStableKeys(lib.id, keyRoot, items);
    // Let waiting requests run before the save: naming 21,000 items is 0.2-0.35 s of sync work and
    // the save below is another second on a changed pass; back to back they were one long stall.
    // Nothing is published yet, so a request in between still sees the previous pass.
    await new Promise((resolve) => setImmediate(resolve));
    // An unchanged pass (the common 15-minute case) rewrote every row in one sync SQLite
    // transaction: 350-450 ms of frozen event loop for 20,000 items (result 89). Same items, same
    // order, same fields (addedAt and art included): keep the rows, refresh only the scan time.
    // No SQLite row to touch (the rows sit in the JSON store, e.g. SQLite could not open when
    // they were written): write them, so the library moves into SQLite as before.
    const unchangedPass = sameLibraryItems(prevItems, items);
    if (!(unchangedPass && touchLibraryScan(lib.id, Date.now()))) saveLibraryScan(lib.id, Date.now(), items);
    // Saved progress follows its title: legacy position rows, a changed match, a rename or move.
    // An unchanged pass has the same items in the same places: the previous pass is this one.
    reconcileLibraryWatch(lib, unchangedPass ? items : keyedLibraryCopy(lib, prevItems), items,
      { why: mode, unchanged: unchangedPass });
    // Frames cached under the old position names (<libId>-<idx>.jpg) are never read again.
    // Sweep once per library per process instead of calling fs.readdirSync on every auto-scan.
    if (!legacyThumbsCleaned.has(lib.id)) {
      legacyThumbsCleaned.add(lib.id);
      try {
        const thumbDir = path.join(DATA_DIR, 'thumbs');
        const legacy = new RegExp(`^${lib.id.replace(/[^\w-]/g, '')}-\\d+\\.jpg$`);
        for (const f of fs.readdirSync(thumbDir)) if (legacy.test(f)) { try { fs.unlinkSync(path.join(thumbDir, f)); } catch {} }
      } catch { /* no thumbs yet */ }
    }
    return { ok: true, count: items.length,
      shows: items.filter((i) => i.kind === 'show').length,
      matched: items.filter((i) => i.tmdbId).length,
      newItems: items.filter((i) => !prevBy.has(i.kind === 'show' ? `show:${i.dir}` : i.file)).length,
      withLocalArt: items.filter((i) => i.artFile).length };
}

// Library AUTO-SCAN: new episodes/movies dropped into a watched folder appear by themselves —
// no manual rescan. Interval polling (not fs.watch: unreliable on SMB/NFS mounts, which is
// exactly where media lives on Unraid). A no-change pass reuses every TMDB match, so it costs
// one disk walk and zero network. setInterval is unref'd: it must never keep a dying process
// (or a test run) alive.
// A pass is sync disk work on the main thread (a user share answers each call slowly), and the
// same thread sends the video. So a due pass WAITS while anything plays — a usenet or local stream,
// or a Live TV viewer — and runs on the first tick after playback stops, or after 2 h anyway so a
// day of watching still finds new files. "Scan now" (the route) never waits.
const AUTO_SCAN_DEFER_CAP_MS = 2 * 3600 * 1000;
let lastAutoScanAt = 0;
let autoScanDueSince = 0;
let autoScanWaitLogged = false;
function playbackActiveForAutoScan(now = Date.now()) {
  let vod = 0;
  for (const m of mounts.values()) if (mountHasActivePlayback(m, now)) vod++;
  let live = activeIptvLiveStreams.size;
  if (!live) for (const hub of iptvSharedHubs.values()) if (hub && hub.subs && hub.subs.size) live++;
  return { vod, live };
}
function autoScanTick(now = Date.now()) {
  const mins = Number(settings.peek().libAutoScanMin ?? 15);
  if (!mins || now - lastAutoScanAt < mins * 60000) return 'not-due';
  if (!autoScanDueSince) autoScanDueSince = now;
  const busy = playbackActiveForAutoScan(now);
  const waited = now - autoScanDueSince;
  if ((busy.vod || busy.live) && waited < AUTO_SCAN_DEFER_CAP_MS) {
    if (!autoScanWaitLogged) {
      autoScanWaitLogged = true;
      debug.log('library', `auto-scan waits: ${busy.vod} stream(s) and ${busy.live} Live TV viewer(s) playing`);
    }
    return 'deferred';
  }
  if (autoScanWaitLogged) {
    debug.log('library', `auto-scan runs after waiting ${Math.round(waited / 60000)} min${busy.vod || busy.live ? ' (2 h cap, still playing)' : ''}`);
  }
  const forcedByCap = !!(busy.vod || busy.live);
  autoScanDueSince = 0;
  autoScanWaitLogged = false;
  lastAutoScanAt = now;
  for (const lib of store.read('libraries', { list: [] }).list) {
    if (!lib.path) continue;
    const st = scanStates.get(lib.id);
    if (st && st.running) continue;
    const state = { running: true, startedAt: Date.now(), progress: 0, mode: 'scan', auto: true, autoNoPause: forcedByCap };
    scanStates.set(lib.id, state);
    performScan(lib, state, 'scan')
      .then((sum) => {
        scanStates.set(lib.id, { running: false, finishedAt: Date.now(), mode: 'scan', auto: true, ...sum });
        if (sum.newItems) console.log(`[library] auto-scan "${lib.name}": ${sum.newItems} new item(s), ${sum.count} total`);
      })
      .catch((e) => {
        console.error('[library auto-scan]', e.message);
        scanStates.set(lib.id, { running: false, error: 'auto-scan failed — check the library path' });
      });
  }
  return 'started';
}
setInterval(() => autoScanTick(), 60000).unref(); // checks the admin-set cadence every minute

function importTraktWatchlist(uid, items) {
  let added = 0;
  store.update('watchlist', {}, (all) => {
    for (const it of items) {
      const k = `${uid}:${it.key}`;
      if (!all[k]) {
        all[k] = { meta: { title: it.title, type: it.type, tmdbId: it.tmdbId, year: it.year }, addedAt: nextStamp() };
        added++;
      }
    }
    return all;
  });
  return added;
}

// Local TMDB-keyed rows this account still owes Trakt: watched ✓ and in-progress (not
// fromTrakt imports, not already stamped, not a bare-show key). Watched wins when two
// profiles disagree. Newest row wins when both are in-progress.
function collectLocalTraktExport(uid) {
  const all = store.read('watch', {});
  const byKey = new Map();
  const prefix = `${uid}:`;
  for (const [fullKey, v] of Object.entries(all)) {
    if (!fullKey.startsWith(prefix) || !v || v.hidden || v.fromTrakt) continue;
    const rest = fullKey.slice(prefix.length);
    const sep = rest.indexOf(':');
    if (sep <= 0) continue;
    const key = rest.slice(sep + 1);
    const item = Trakt.itemFor(key);
    if (!item || (item.show && !item.episode)) continue;
    if (v.traktExportedAt && (v.updatedAt || 0) <= v.traktExportedAt) continue;
    const progress = v.duration > 0 ? ((v.position || 0) / v.duration) * 100 : 0;
    const row = {
      key,
      watched: !!v.watched,
      progress,
      position: v.position || 0,
      updatedAt: v.updatedAt || 0,
    };
    const prev = byKey.get(key);
    if (!prev) { byKey.set(key, row); continue; }
    if (row.watched && !prev.watched) byKey.set(key, row);
    else if (row.watched === prev.watched && row.updatedAt > prev.updatedAt) byKey.set(key, row);
  }
  const rows = [...byKey.values()];
  return {
    watched: rows.filter((r) => r.watched).sort((a, b) => b.updatedAt - a.updatedAt),
    playback: rows.filter((r) => !r.watched && (r.position > 30 || r.progress >= 2))
      .sort((a, b) => b.updatedAt - a.updatedAt),
  };
}

function markTraktExported(uid, keys, at = Date.now()) {
  const want = new Set((keys || []).filter(Boolean));
  if (!want.size) return;
  store.update('watch', {}, (all) => {
    for (const [fullKey, v] of Object.entries(all)) {
      if (!v || !fullKey.startsWith(`${uid}:`)) continue;
      const rest = fullKey.slice(uid.length + 1);
      const sep = rest.indexOf(':');
      if (sep <= 0) continue;
      const key = rest.slice(sep + 1);
      if (!want.has(key) || v.fromTrakt) continue;
      all[fullKey] = { ...v, traktExportedAt: at };
    }
    return all;
  });
}

// Sync-UP leftover local rows Trakt does not already have. Live scrobbles/✓ already stamp
// traktExportedAt; this catches watches made before linking (or any row that never went up).
async function pushLocalWatchToTrakt(uid, watched, playback) {
  const local = collectLocalTraktExport(uid);
  const onTraktWatched = new Set((watched || []).map((w) => w.key));
  const onTraktPlayback = new Map((playback || []).map((p) => [p.key, +p.pct || 0]));
  const historyItems = local.watched.filter((r) => !onTraktWatched.has(r.key))
    .slice(0, 600)
    .map((r) => ({ key: r.key, watchedAt: r.updatedAt }));
  const playbackItems = local.playback.filter((r) => {
    if (onTraktWatched.has(r.key)) return false;
    const pct = onTraktPlayback.get(r.key);
    return pct == null || Math.abs(pct - r.progress) >= 2;
  }).slice(0, 40);
  const hist = historyItems.length ? await trakt.pushHistoryItems(uid, historyItems) : { sent: 0, failed: 0, keys: [] };
  const play = playbackItems.length ? await trakt.pushPlaybackItems(uid, playbackItems) : { sent: 0, failed: 0, keys: [] };
  markTraktExported(uid, [...(hist.keys || []), ...(play.keys || [])]);
  return { watched: hist.sent || 0, playback: play.sent || 0, failed: (hist.failed || 0) + (play.failed || 0) };
}

// ---- Trakt two-way sync: leftover local watched/in-progress UP, then Trakt history +
// playback + watchlist DOWN into local state. Imported rows land in the DEFAULT bucket as
// account-level Trakt fallback data. Profile reads merge only these fromTrakt rows; local
// non-Trakt default-profile playback stays isolated.
// Never downgrades: locally-watched stays watched, a real local position beats an imported %.
// Trakt stores playback progress as a PERCENT — kept as traktPct; the player seeks to it
// once the real duration is known.
const traktSyncInflight = new Map(); // uid -> Promise (prevents overlapping manual + 6h tick syncs)
const traktSyncRetryAfter = new Map(); // uid -> epoch ms (short failure backoff instead of 6h lockout)

async function traktSyncDown(uid) {
  if (traktSyncInflight.has(uid)) return traktSyncInflight.get(uid);
  const work = traktSyncDownRun(uid);
  traktSyncInflight.set(uid, work);
  try { return await work; }
  finally { if (traktSyncInflight.get(uid) === work) traktSyncInflight.delete(uid); }
}

async function traktSyncDownRun(uid) {
  const st = trakt.status(uid);
  if (!st.linked) { const e = new Error('Trakt is not linked'); e.status = 400; throw e; }
  // A broken token would "succeed" with empty pulls + markSynced — a false "sync ✓ — 0 watched".
  if (st.broken) { const e = new Error('Trakt needs re-linking — your authorization was revoked or expired'); e.status = 400; throw e; }
  const pushed = await trakt.flushOutbox(uid).catch((e) => ({ sent: 0, failed: 1, pending: 0, error: e.message }));
  const [watched, playback, watchlist] = await Promise.all([trakt.pullWatched(uid), trakt.pullPlayback(uid), trakt.pullWatchlist(uid)]);
  const exported = await pushLocalWatchToTrakt(uid, watched, playback).catch((e) => ({ watched: 0, playback: 0, failed: 1, error: e.message }));
  // Artwork for the continue-watching imports (they become visible cards) — best effort.
  const art = {};
  for (let i = 0; i < Math.min(playback.length, 30); i += 6) {
    await Promise.all(playback.slice(i, i + 6).map(async (p) => {
      try {
        const d = await tmdb.get(`/${p.type === 'movie' ? 'movie' : 'tv'}/${p.tmdbId}`);
        if (d && (d.backdrop_path || d.poster_path)) {
          art[p.key] = {
            ...(d.backdrop_path ? { backdrop: `https://image.tmdb.org/t/p/w1280${d.backdrop_path}` } : {}),
            ...(d.poster_path ? { poster: `https://image.tmdb.org/t/p/w342${d.poster_path}` } : {}),
          };
        }
      } catch {}
    }));
  }
  const prefix = `${uid}:default:`;
  let nWatched = 0, nPlayback = 0;
  store.update('watch', {}, (all) => {
    // Any profile bucket for this uid already knowing the key = local state wins. Without this,
    // a non-default profile's playback scrobbles up to account-level Trakt and echoes back as a
    // default-bucket fromTrakt card visible on EVERY profile (and hidden rows would resurrect).
    // Precomputed in ONE table pass (pullWatched returns up to 20K keys — a per-key scan would be
    // O(keys×table) on the event loop). Key shape is fixed `${uid}:${profile}:${key}`.
    const localWins = new Set();
    for (const [fullKey, v] of Object.entries(all)) {
      if (!fullKey.startsWith(`${uid}:`) || !v) continue;
      if (!(v.watched || (v.position || 0) > 30 || v.hidden)) continue;
      const rest = fullKey.slice(uid.length + 1);
      const sep = rest.indexOf(':');
      if (sep > 0) localWins.add(rest.slice(sep + 1));
    }
    const anyProfileKnows = (key) => localWins.has(key);
    for (const w of watched) {
      const k = prefix + w.key;
      // Local/in-progress state wins, mirroring the playback import below: a mid-rewatch row
      // (watched:false + live position) must not be clobbered back to watched-at-0:00, and a
      // row the playback import created (position 0, traktPct set) must not flip either.
      if (all[k] && (all[k].watched || (all[k].position || 0) > 30 || (all[k].traktPct || 0) > 2)) continue;
      if (anyProfileKnows(w.key)) continue;
      const meta = (all[k] && all[k].meta) || {};
      all[k] = { position: 0, duration: 0, watched: true, fromTrakt: true,
        meta: { ...meta, title: meta.title || w.title, year: meta.year || w.year, type: meta.type || (w.type === 'movie' ? 'movie' : 'episode'), tmdbId: w.tmdbId },
        updatedAt: (all[k] && all[k].updatedAt) || nextStamp() };
      nWatched++;
    }
    for (const p of playback) {
      const cur = all[prefix + p.key];
      if (cur && (cur.watched || cur.position > 30)) continue; // local progress wins
      if (anyProfileKnows(p.key)) continue;
      all[prefix + p.key] = { position: 0, duration: 0, traktPct: Math.round(p.pct * 10) / 10, watched: false, fromTrakt: true,
        meta: { ...(cur && cur.meta || {}), title: (cur && cur.meta && cur.meta.title) || p.title, year: p.year,
          type: p.type === 'movie' ? 'movie' : 'episode', tmdbId: p.tmdbId, ...(art[p.key] || {}) },
        updatedAt: p.pausedAt || nextStamp() };
      nPlayback++;
    }
    return all;
  });
  const nWatchlist = importTraktWatchlist(uid, watchlist);
  trakt.markSynced(uid);
  return { ok: true, watched: nWatched, playback: nPlayback, watchlist: nWatchlist,
    pushed: (pushed.sent || 0) + (exported.watched || 0) + (exported.playback || 0),
    pushedWatched: exported.watched || 0, pushedPlayback: exported.playback || 0,
    pendingPush: pushed.pending || 0,
    totalWatched: watched.length, totalWatchlist: watchlist.length };
}
// Auto-resync every 6h per linked user — one user per tick keeps the calls gentle.
function traktSyncTick() {
  const now = Date.now();
  const tokens = trakt.linkedTokens();
  for (const [uid, tok] of Object.entries(tokens)) {
    if (!tok || tok.broken) continue; // broken = user must relink; retrying churns for nothing
    if (traktSyncInflight.has(uid)) continue;
    if ((traktSyncRetryAfter.get(uid) || 0) > now) continue;
    if (tok.syncedAt && now - tok.syncedAt < 6 * 3600000) continue;
    // Do NOT pre-stamp markSynced here: traktSyncDown stamps it once on success (eliminates
    // double AES-GCM settings flush and 6h failure lockouts). On failure, back off 10 min.
    traktSyncDown(uid)
      .then((r) => {
        traktSyncRetryAfter.delete(uid);
        if (r.watched || r.playback || r.watchlist || r.pushed) console.log(`[trakt] sync: +${r.watched} watched, +${r.playback} in-progress, +${r.watchlist} watchlist, ${r.pushed} pushed`);
      })
      .catch((e) => {
        traktSyncRetryAfter.set(uid, Date.now() + 10 * 60000);
        console.error('[trakt sync]', e.message);
      });
    break;
  }
}
setInterval(traktSyncTick, 60000).unref();

// ---------- handlers, continued ----------
function searchEditDist(a, b) {
  a = String(a || ''); b = String(b || '');
  const m = a.length, n = b.length;
  if (a === b) return 0;
  if (!m) return n;
  if (!n) return m;
  if (Math.abs(m - n) > 4) return 99;
  const dp = new Array(n + 1);
  for (let j = 0; j <= n; j++) dp[j] = j;
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const cur = dp[j];
      dp[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j], dp[j - 1]);
      prev = cur;
    }
  }
  return dp[n];
}
function searchFuzzLimit(len) {
  if (len <= 2) return 0;
  if (len <= 5) return 1;
  return 2;
}
function searchCloseWord(a, b, singleToken) {
  if (a === b || a + 's' === b || b + 's' === a) return true;
  const d = searchEditDist(a, b);
  if (d <= searchFuzzLimit(a.length) && d <= searchFuzzLimit(b.length)) return true;
  if (singleToken && a.length >= 6 && d <= 3 && Math.abs(a.length - b.length) <= 2) return true;
  return false;
}
function searchWordAffix(a, b) {
  if (!a || !b) return false;
  if (Math.min(a.length, b.length) < 4) return false;
  return a.startsWith(b) || b.startsWith(a);
}
function searchContentWords(words) {
  const stop = new Set(['the', 'a', 'an', 'of']);
  const content = (words || []).filter((w) => !stop.has(w));
  return content.length ? content : (words || []);
}
function searchCloseTitle(query, title) {
  const words = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean);
  const qw = words(query), tw = words(title);
  if (!qw.length || !tw.length) return false;
  const need = searchContentWords(qw);
  const single = need.length === 1;
  return need.every((w) => tw.some((t) => searchCloseWord(w, t, single) || searchWordAffix(w, t)));
}
// Whole-title only. "frankestein" is close to Frankenstein, not to Young Frankenstein —
// that longer hit used to cancel Did you mean and hide I, Frankenstein.
function searchWholeTitleClose(query, title) {
  const raw = String(query || '').toLowerCase().replace(/['’`]/g, '').replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean);
  const qk = searchTitleKey(query);
  if (qk.length < 4) return false;
  const single = searchContentWords(raw).length === 1;
  if (searchCloseWord(qk, searchTitleKey(title), single)) return true;
  const tw = String(title || '').toLowerCase().replace(/['’`]/g, '').replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean);
  const noArt = tw[0] && ['the', 'a', 'an'].includes(tw[0]) ? tw.slice(1) : tw;
  if (noArt.length && searchCloseWord(qk, noArt.join(''), single)) return true;
  if (noArt.length >= 2 && noArt[0].length === 1 && searchCloseWord(qk, noArt.slice(1).join(''), single)) return true;
  return false;
}
function searchTitleKey(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}
function closestTitleInList(query, titles) {
  const qn = searchTitleKey(query);
  if (qn.length < 4) return null;
  let best = null, bestD = 99;
  for (const title of titles || []) {
    if (!title || !searchCloseTitle(query, title)) continue;
    const tw = String(title || '').toLowerCase().replace(/['’`]/g, '').replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean);
    const noArt = tw[0] && ['the', 'a', 'an'].includes(tw[0]) ? tw.slice(1) : tw;
    const d = searchEditDist(qn, (noArt.join('') || searchTitleKey(title)));
    if (d === 0) continue;
    if (d > 0 && d < bestD) { bestD = d; best = title; }
  }
  return best;
}
function tmdbListHasCloseTitle(data, q) {
  return ((data && data.results) || []).some((x) => x && x.media_type !== 'person' && searchWholeTitleClose(q, x.title || x.name || ''));
}
let _tmdbTitleMemo = { at: 0, titles: null };
function cachedTmdbTitles() {
  const now = Date.now();
  if (_tmdbTitleMemo.titles && now - _tmdbTitleMemo.at < 60000) return _tmdbTitleMemo.titles;
  const out = [];
  const seen = new Set();
  const add = (title) => {
    const key = searchTitleKey(title);
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push(title);
  };
  const cache = store.read('tmdb-cache', {});
  for (const entry of Object.values(cache || {})) {
    const data = entry && entry.data;
    if (!data) continue;
    if (data.title || data.name) add(data.title || data.name);
    for (const x of data.results || []) {
      if (!x || x.media_type === 'person') continue;
      add(x.title || x.name);
    }
  }
  const libs = (store.read('libraries', { list: [] }).list || []);
  const libIds = libs.map((lib) => lib && lib.id).filter(Boolean);
  if (libraryDb.available) {
    for (const title of libraryDb.topTitles(libIds, 4000)) add(title);
  }
  const legacyLibs = store.read('libitems', {});
  for (const libId of libIds) {
    if (libraryDb.available && libraryDb.hasLibrary(libId)) continue;
    const rec = legacyLibs[libId];
    for (const item of (rec && rec.items) || []) {
      if (!item || item.kind === 'episode') continue;
      add(item.title);
      add(item.originalTitle);
    }
  }
  _tmdbTitleMemo = { at: now, titles: out };
  return out;
}
const SEARCH_CLOSE_SEEDS = [
  'Frankenstein', 'The Godfather', 'The Matrix', 'The Avengers', 'Avengers: Endgame',
  'Batman', 'The Dark Knight', 'Harry Potter', 'Stranger Things',
  'The Lord of the Rings', 'Star Wars', 'Inception', 'Titanic', 'Jurassic Park',
  'Spider-Man', 'Superman', 'Game of Thrones', 'Breaking Bad', 'The Office',
  'Friends', 'Dune', 'Interstellar', 'The Mandalorian', 'Wednesday',
  'The Odyssey', '2001: A Space Odyssey', 'Odyssey', 'The Longest Yard',
];
let _spellCorpusMemo = { at: 0, words: null };
function searchSpellCorpus() {
  const now = Date.now();
  if (_spellCorpusMemo.words && now - _spellCorpusMemo.at < 60000) return _spellCorpusMemo.words;
  const words = new Set();
  const addTitle = (title) => {
    for (const w of String(title || '').toLowerCase().replace(/['’`]/g, '').replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean)) {
      if (w.length >= 4 && !['the', 'a', 'an', 'of'].includes(w)) words.add(w);
    }
  };
  for (const title of SEARCH_CLOSE_SEEDS) addTitle(title);
  for (const title of cachedTmdbTitles()) addTitle(title);
  _spellCorpusMemo = { at: now, words };
  return words;
}
function spellcheckQuery(q) {
  const raw = String(q || '').toLowerCase().replace(/['’`]/g, '').replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean);
  if (!raw.length) return null;
  const corpus = searchSpellCorpus();
  const single = searchContentWords(raw).length === 1;
  let changed = false;
  const out = raw.map((w) => {
    if (w.length < 4 || ['the', 'a', 'an', 'of'].includes(w) || corpus.has(w)) return w;
    let best = null, bestD = 99;
    for (const c of corpus) {
      if (Math.abs(c.length - w.length) > 2) continue;
      if (!searchCloseWord(w, c, single)) continue;
      const d = searchEditDist(w, c);
      if (d > 0 && d < bestD) { bestD = d; best = c; }
    }
    if (best) { changed = true; return best; }
    return w;
  });
  if (!changed) return null;
  const next = out.join(' ');
  return searchTitleKey(next) === searchTitleKey(q) ? null : next;
}
async function tmdbSearchWithCloseHint(route, search) {
  const firstP = tmdb.get('/' + route + (search || ''));
  if (!/^search\/(multi|movie|tv)$/.test(route)) return firstP;
  const params = new URLSearchParams(String(search || '').replace(/^\?/, ''));
  const q = String(params.get('query') || '').trim();
  const fixed = q.length >= 4 ? spellcheckQuery(q) : null;
  let hintP = null;
  if (fixed) {
    const hp = new URLSearchParams(params);
    hp.set('query', fixed);
    hintP = tmdb.get('/' + route + '?' + hp.toString().replace(/\+/g, '%20')).catch(() => null);
  }
  const data = await firstP;
  if (!hintP || tmdbListHasCloseTitle(data, q)) return data;
  const next = await hintP;
  if (!next) return data;
  const titles = ((next.results || []).map((x) => x && (x.title || x.name)).filter(Boolean));
  const hint = closestTitleInList(q, titles) || closestTitleInList(fixed, titles) || fixed;
  return { ...next, didYouMean: hint, spellQuery: fixed, originalQuery: q };
}
function searchLibraryTitleMatch(query, title) {
  const qw = String(query || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean);
  const tw = String(title || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean);
  const need = searchContentWords(qw);
  if (!need.length || !tw.length) return false;
  if (need.every((w) => tw.some((t) => t === w || t === w + 's' || w === t + 's'))) return true;
  const packed = tw.join('');
  if (need.every((w) => w.length >= 4 && packed.includes(w))) return true;
  return searchWholeTitleClose(query, title);
}
function searchLibraryItemMatch(query, item) {
  if (!item) return false;
  if (searchLibraryTitleMatch(query, item.title) || searchLibraryTitleMatch(query, item.originalTitle)) return true;
  // A local item shows its folder name; the matched catalog title still finds it ("Capital").
  if (searchLibraryTitleMatch(query, item.matchTitle)) return true;
  // Persian text: compare spelling-folded letters (Arabic/Persian Yeh and Kaf, ZWNJ, spaces), so
  // "درباره الی" finds a folder spelled "درباره الي" and a 2-letter word like "سگ" or "فصل" works.
  if (/[؀-ۿ]/.test(String(query || ''))) {
    const squash = (s) => foldPersian(s).replace(/[^\p{L}\p{N}]+/gu, '');
    const q = squash(query);
    if (q.length >= 2) {
      if (Array.isArray(item._persianSquashed)) {
        if (item._persianSquashed.some((s) => s.includes(q))) return true;
      } else {
        const names = [item.title, item.originalTitle, item.matchTitle,
          item.dir ? path.basename(item.dir) : '', item.file ? path.basename(path.dirname(item.file)) : ''];
        if (names.some((t) => t && squash(t).includes(q))) return true;
      }
    }
  }
  const raw = String(query || '').trim().toLowerCase();
  if (raw.length < 4) return false;
  const blob = `${item.file || ''} ${item.dir || ''}`.toLowerCase();
  return blob.includes(raw);
}
function searchLibraryRecords(query, allowedLibIds = [], limit = 24) {
  const raw = String(query || '').trim().toLowerCase();
  const key = String(query || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  if (raw.length < 2 && !key) return [];
  const out = [];
  const seen = new Set();
  const push = (libId, item) => {
    const id = `${libId}:${item && (item.id || item.file || item.title)}`;
    if (seen.has(id)) return;
    seen.add(id);
    out.push({ libId, item });
  };
  for (const libId of allowedLibIds) {
    const rec = libraryRecord(libId);
    for (const item of (rec && rec.items) || []) {
      if (!item || item.kind === 'episode') continue;
      if (searchLibraryItemMatch(query, item)) push(libId, item);
      if (out.length >= limit) return out;
    }
  }
  return out;
}

// New episodes of a show from the stored record (no SQLite): same answer as libraryDb.newEpisodeInfo.
function jsonNewEpisodeInfo(rec, show, { batchMs = 3 * 24 * 60 * 60 * 1000, recentMs = 30 * 24 * 60 * 60 * 1000, now = Date.now() } = {}) {
  const newest = Number(show && show.addedAt) || 0;
  if (!show || show.kind !== 'show' || !newest || now - newest > recentMs) return null;
  const eps = ((rec && rec.items) || [])
    .filter((e) => e && e.kind === 'episode' && e.showIdx === show.idx && (Number(e.addedAt) || 0) >= newest - batchMs)
    .sort((x, y) => (y.addedAt - x.addedAt) || ((+y.s || 0) - (+x.s || 0)) || ((+y.e || 0) - (+x.e || 0)));
  return eps.length ? { newEpisodes: eps.length, latestEpisode: { s: eps[0].s, e: eps[0].e } } : null;
}

Object.assign(H, {
  librarySearch: async (ctx) => {
    const q = String(ctx.url.searchParams.get('q') || '').trim();
    if (q.length < 2) return send(ctx.res, 200, { items: [] });
    const pf = ctx.url.searchParams.get('_pf') ?? ctx.url.searchParams.get('profileId');
    const matLevel = profileLevelFor(ctx.user, pf !== null ? pf : null, ctx);
    ctx.directFileLevel = matLevel;
    if (matLevel <= 2 && isExplicitTextForLevel(matLevel, q)) return send(ctx.res, 200, { items: [] });
    const allowed = allowedLocalLibraryIds(ctx);
    let found = [];
    if (libraryDb.available) {
      const sqlLibs = [];
      const legacyLibs = [];
      for (const id of allowed) {
        if (libraryDb.hasLibrary(id)) sqlLibs.push(id);
        else legacyLibs.push(id);
      }
      if (sqlLibs.length) {
        found = libraryDb.search(q, sqlLibs, 24);
        // Missed fast SQL (e.g. matchTitle, originalTitle, or close Latin typo): walk the cached
        // non-episode index — NEVER readLibrary(100000) with episodes on the event loop.
        if (!found.length) {
          found = libraryDb.searchByMatcher(sqlLibs, (entry) => searchLibraryItemMatch(q, entry), 24);
        }
      }
      if (found.length < 24 && legacyLibs.length) {
        found = found.concat(searchLibraryRecords(q, legacyLibs, 24 - found.length));
      }
    } else {
      found = searchLibraryRecords(q, allowed, 24);
    }
    found = found.filter((row) => searchLibraryItemMatch(q, row && row.item));
    if (matLevel < 4 && found.length) {
      const allowedItems = new Set(await maturityFilterLocalItems(matLevel, found.map((row) => row.item)));
      found = found.filter((row) => allowedItems.has(row.item));
    }
    const libs = new Map(store.read('libraries', { list: [] }).list.map((l) => [String(l.id), l]));
    send(ctx.res, 200, {
      items: found.map((row) => ({
        ...localItemPayload(ctx, row.libId, row.item),
        libraryId: row.libId,
        libraryName: (libs.get(String(row.libId)) || {}).name || '',
      })),
    });
  },
  localLookup: async (ctx) => {
    const raw = [
      ...ctx.url.searchParams.getAll('key'),
      ...String(ctx.url.searchParams.get('keys') || '').split(','),
    ].map((s) => String(s || '').trim()).filter(Boolean).slice(0, 200);
    if (!raw.length) return send(ctx.res, 200, { items: {} });
    const pf = ctx.url.searchParams.get('_pf') ?? ctx.url.searchParams.get('profileId');
    const matLevel = profileLevelFor(ctx.user, pf !== null ? pf : null, ctx);
    ctx.directFileLevel = matLevel;
    const allowed = allowedLocalLibraryIds(ctx);
    const matched = [];
    if (libraryDb.available) {
      const found = libraryDb.lookup(raw, allowed);
      for (const [key, row] of Object.entries(found)) {
        const byLocalKey = /^local:/i.test(key);
        if (!byLocalKey && !libraryItemMatchesTmdb(row.item)) continue;
        matched.push({ key, libId: row.libId, item: row.item });
      }
    } else {
      const wanted = new Set(raw);
      const seen = new Set();
      const all = store.read('libitems', {});
      for (const libId of allowed) {
        const rec = all[libId];
        for (const item of (rec && rec.items) || []) {
          if (!item) continue;
          const localKey = `local:${libId}:${item.idx}`;
          if (wanted.has(localKey) && !seen.has(localKey)) { seen.add(localKey); matched.push({ key: localKey, libId, item }); }
          if (item.key && wanted.has(item.key) && !seen.has(item.key)) { seen.add(item.key); matched.push({ key: item.key, libId, item }); }
          if (!item.tmdbId) continue;
          const key = item.kind === 'movie'
            ? `tmdb:movie:${item.tmdbId}`
            : item.kind === 'episode'
              ? `tmdb:tv:${item.tmdbId}:s${item.s}e${item.e}`
              : '';
          if (key && wanted.has(key) && !seen.has(key) && libraryItemMatchesTmdb(item)) {
            seen.add(key); matched.push({ key, libId, item });
          }
        }
      }
    }
    const out = {};
    if (matLevel < 4 && matched.length) {
      const allowedItems = new Set(await maturityFilterLocalItems(matLevel, matched.map((m) => m.item)));
      for (const m of matched) if (allowedItems.has(m.item)) out[m.key] = localItemPayload(ctx, m.libId, m.item);
    } else {
      for (const m of matched) out[m.key] = localItemPayload(ctx, m.libId, m.item);
    }
    send(ctx.res, 200, { items: out });
  },

  libraryItems: async (ctx) => {
    // Restricted libraries are invisible to excluded users (stream/art tokens are only minted
    // here, so this is the single gate for local playback too).
    const lib = store.read('libraries', { list: [] }).list.find((l) => l.id === ctx.m[1]);
    if (lib && lib.users && lib.users.length && ctx.user.role !== 'admin' && !lib.users.includes(ctx.user.id)) {
      return send(ctx.res, 404, { error: 'library not found' });
    }
    const libId = ctx.m[1];
    const pf = ctx.url.searchParams.get('_pf') ?? ctx.url.searchParams.get('profileId');
    const matLevel = profileLevelFor(ctx.user, pf !== null ? pf : null, ctx);
    ctx.directFileLevel = matLevel;
    const limitRaw = ctx.url.searchParams.get('limit');
    if (limitRaw !== null) {
      const limit = Math.max(1, Math.min(500, parseInt(limitRaw, 10) || 15));
      const offset = Math.max(0, parseInt(ctx.url.searchParams.get('offset') || '0', 10) || 0);
      const sort = ctx.url.searchParams.get('sort') || 'added.desc';
      const genre = parseInt(ctx.url.searchParams.get('genre') || '0', 10) || 0;
      const showIdxRaw = ctx.url.searchParams.get('showIdx');
      const showIdx = showIdxRaw === null ? null : parseInt(showIdxRaw, 10);
      if (libraryDb.available) {
        // Paged path: query straight from SQLite (indexed). Do NOT full-load + JSON.parse every
        // item first — on a 20K-item library that was ~150ms of wasted work on EVERY page request.
        const pageRec = libraryDb.page(libId, { offset, limit, sort, genre, showIdx });
        if (!pageRec) return send(ctx.res, 200, { items: [] }); // library never scanned
        const showTmdbByIdx = (pageRec.show && pageRec.show.tmdbId) ? new Map([[pageRec.show.idx, pageRec.show.tmdbId]]) : null;
        const filteredItems = matLevel < 4 ? await maturityFilterLocalItems(matLevel, pageRec.items, { showTmdbByIdx }) : pageRec.items;
        const showAllowed = (!pageRec.show || matLevel >= 4)
          ? pageRec.show
          : ((await maturityFilterLocalItems(matLevel, [pageRec.show])).length ? pageRec.show : null);
        return send(ctx.res, 200, {
          scannedAt: pageRec.scannedAt,
          offset: pageRec.offset,
          limit: pageRec.limit,
          total: matLevel < 4 ? (pageRec.hasMore ? Math.max(pageRec.offset + filteredItems.length + 1, filteredItems.length) : pageRec.offset + filteredItems.length) : pageRec.total,
          hasMore: pageRec.hasMore,
          genres: pageRec.genres,
          show: showAllowed ? localItemPayload(ctx, libId, showAllowed) : null,
          items: filteredItems.map((item) => localItemPayload(ctx, libId, item)),
        });
      }
      // No SQLite (JSON fallback only): load the stored record and page in JS.
      const rec = libraryRecord(libId);
      if (!rec) return send(ctx.res, 200, { items: [] });
      const top = (rec.items || []).filter((x) => x.kind !== 'episode');
      const genres = [...new Set(top.flatMap((x) => x.genres || []))].sort((a, b) => a - b);
      let items;
      let show = null;
      if (Number.isFinite(showIdx)) {
        show = (rec.items || []).find((x) => x.idx === showIdx) || null;
        items = (rec.items || [])
          .filter((x) => x.kind === 'episode' && x.showIdx === showIdx)
          .sort((a, b) => ((+a.s || 0) - (+b.s || 0)) || ((+a.e || 0) - (+b.e || 0)) || String(a.title || '').localeCompare(String(b.title || '')));
      } else {
        items = top;
        if (genre) items = items.filter((x) => (x.genres || []).includes(genre));
        items = items.slice().sort(localItemSorter(sort));
      }
      let hasMoreFiltered = false;
      if (matLevel < 4) {
        const showTmdbByIdx = (show && show.tmdbId) ? new Map([[show.idx, show.tmdbId]]) : null;
        if (show && !(await maturityFilterLocalItems(matLevel, [show])).length) show = null;
        // Incremental slice filter: only evaluate enough items to fill offset + limit + 1 (so big
        // libraries never trigger thousands of TMDB lookups before slicing to a single page).
        items = await maturityFilterLocalItems(matLevel, items, { showTmdbByIdx, maxKeep: offset + limit + 1 });
        hasMoreFiltered = items.length > offset + limit;
        if (hasMoreFiltered) items = items.slice(0, offset + limit);
      }
      const total = items.length;
      const page = items.slice(offset, offset + limit).map((item) => {
        // Library grid: a show card says which of its episodes are new.
        const info = Number.isFinite(showIdx) ? null : jsonNewEpisodeInfo(rec, item);
        return localItemPayload(ctx, libId, info ? { ...item, ...info } : item);
      });
      return send(ctx.res, 200, {
        scannedAt: rec.scannedAt,
        offset,
        limit,
        total: matLevel < 4 && hasMoreFiltered ? offset + page.length + 1 : total,
        hasMore: matLevel < 4 ? hasMoreFiltered : (offset + page.length < total),
        genres,
        show: show ? localItemPayload(ctx, libId, show) : null,
        items: page,
      });
    }
    // No-limit (legacy full dump): callers SHOULD paginate (limit=) for big libraries; this path
    // returns every item, so it loads the whole record. Never expose absolute paths — items are
    // addressed by index, with tokenized URLs (STABLE tokens: identical URLs within a short cache
    // bucket, while the signature still expires inside the normal 6h stream-token window).
    const rec = libraryRecord(libId);
    if (!rec) return send(ctx.res, 200, { items: [] });
    let showTmdbByIdx = null;
    if (matLevel < 4 && Array.isArray(rec.items)) {
      showTmdbByIdx = new Map();
      for (const it of rec.items) if (it && it.kind === 'show' && it.tmdbId) showTmdbByIdx.set(it.idx, it.tmdbId);
    }
    const rawItems = matLevel < 4 ? await maturityFilterLocalItems(matLevel, rec.items, { showTmdbByIdx }) : rec.items;
    send(ctx.res, 200, {
      scannedAt: rec.scannedAt,
      items: rawItems.map((item) => localItemPayload(ctx, libId, item)),
    });
  },

  // Prepare a scanned local file as a normal player mount. The old /api/local/:lib/:idx
  // URL remains for direct downloads/VLC, but the app uses this richer descriptor so added
  // libraries get the same remux/transcode, track probe, subtitles and native-player flow
  // as movies and TV episodes mounted from Usenet.
  localPlay: async (ctx) => {
    const body = await readJson(ctx.req);
    // Age gate — local libraries must enforce the SAME profile maturity bar as usenet play/prepare.
    // The item's TMDB identity comes from the SERVER-side scan record, never the client. Unmatched
    // items (no tmdbId) fail CLOSED for restricted profiles — omitting identity is how a crafted
    // play used to skip the gate. Unknown certifications on a known id still fail OPEN.
    const level = profileLevelFor(ctx.user, body.profileId, ctx);
    if (level < 4) { // any tier below No limit (4) is age-gated; matches maturityAllowsPlay's fast path
      const found = localItemFor(ctx, ctx.m[1], ctx.m[2]);
      if (found.error) return send(ctx.res, found.status || 404, { error: found.error });
      const item = found.item;
      let tmdbId = item.tmdbId;
      if (!tmdbId && item.kind === 'episode' && Number.isFinite(+item.showIdx)) {
        // Episodes copy the show's tmdbId at scan time, which can predate the TMDB match — read
        // the show record's current id instead of failing open on a stale null.
        const show = localLibraryItemFor(ctx, ctx.m[1], item.showIdx);
        if (!show.error && show.item) tmdbId = show.item.tmdbId;
      }
      const mediaType = item.kind === 'movie' ? 'movie' : 'tv';
      if (!(await maturityAllowsPlay(level, tmdbId, mediaType))) return maturityBlockedResponse(ctx);
    }
    const r = localMountFor(ctx, ctx.m[1], ctx.m[2], body.caps || {}, body || {});
    if (r.error) return send(ctx.res, r.status || 404, { error: r.error });
    const localClient = playbackClientKind(body && body.client);
    const localSid = `local-${r.vf.id}`;
    story.bindMount(r.vf.id, ctx.user.id, localSid, {
      title: r.vf._q || r.vf.name,
      file: r.vf.name,
      text: `play local${localClient ? ` [${localClient}]` : ''} file=${r.vf.name}`,
    });
    send(ctx.res, 200, mountPayload(r.vf, ctx.user.id, { local: true, sessionId: localSid }));
  },

  // Generated video thumbnail (one frame, scaled to 480w) for library items without art.
  // Made lazily on FIRST request, then cached on disk under data/thumbs — so a 2000-item
  // library costs nothing until covers actually scroll into view.
  localThumb: async (ctx) => {
    if (!streamScopeOk(ctx, `thumb:${ctx.m[1]}:${ctx.m[2]}`)) return send(ctx.res, 401, { error: 'token not valid' });
    const found = localLibraryItemFor(ctx, ctx.m[1], ctx.m[2]);
    if (found.error) return send(ctx.res, found.status || 404, { error: found.error });
    const level = ctx.claims.scope === 'stream'
      ? accountMaturityCapOf(ctx.user)
      : profileLevelFor(ctx.user, ctx.url.searchParams.get('_pf') ?? ctx.url.searchParams.get('profileId'), ctx);
    if (level < 4 && !(await localItemMaturityAllowed(level, ctx.m[1], found.item))) return maturityBlockedResponse(ctx);
    const file = await queueLibraryThumb(ctx.m[1], ctx.m[2], libraryThumbSourceFile(ctx.m[1], found.item));
    if (!file) return send(ctx.res, 404, { error: 'no thumbnail' });
    let stat;
    try { stat = await fs.promises.stat(file); } catch { return send(ctx.res, 404, { error: 'thumbnail failed' }); }
    ctx.res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': stat.size,
      'cache-control': 'private, max-age=604800', 'x-content-type-options': 'nosniff' });
    const rs = fs.createReadStream(file);
    rs.on('error', () => { try { ctx.res.destroy(); } catch {} });
    ctx.res.once('close', () => { if (!ctx.res.writableEnded) rs.destroy(); });
    rs.pipe(ctx.res);
  },

  // Local artwork (poster.jpg recorded by the scan) — <img> can't send headers, so this is
  // stream-auth with the token bound to exactly one art file.
  localArt: async (ctx) => {
    if (!streamScopeOk(ctx, `art:${ctx.m[1]}:${ctx.m[2]}`)) return send(ctx.res, 401, { error: 'token not valid for this art' });
    const found = localLibraryItemFor(ctx, ctx.m[1], ctx.m[2]);
    if (found.error) return send(ctx.res, found.status || 404, { error: found.error });
    const item = found.item;
    const level = ctx.claims.scope === 'stream'
      ? accountMaturityCapOf(ctx.user)
      : profileLevelFor(ctx.user, ctx.url.searchParams.get('_pf') ?? ctx.url.searchParams.get('profileId'), ctx);
    if (level < 4 && !(await localItemMaturityAllowed(level, ctx.m[1], item))) return maturityBlockedResponse(ctx);
    if (item && item.artFile) {
      try {
        const stat = await fs.promises.stat(item.artFile);
        ctx.res.writeHead(200, { 'content-type': /\.png$/i.test(item.artFile) ? 'image/png' : 'image/jpeg',
          'content-length': stat.size, 'cache-control': 'private, max-age=86400', 'x-content-type-options': 'nosniff' });
        const rs = fs.createReadStream(item.artFile);
        rs.on('error', () => { try { ctx.res.destroy(); } catch {} });
        ctx.res.once('close', () => { if (!ctx.res.writableEnded) rs.destroy(); });
        return rs.pipe(ctx.res);
      } catch {}
    }
    const file = await queueLibraryThumb(ctx.m[1], ctx.m[2], libraryThumbSourceFile(ctx.m[1], item));
    if (!file) return send(ctx.res, 404, { error: 'no art' });
    let stat;
    try { stat = await fs.promises.stat(file); } catch { return send(ctx.res, 404, { error: 'no art' }); }
    ctx.res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': stat.size,
      'cache-control': 'private, max-age=604800', 'x-content-type-options': 'nosniff' });
    const rs = fs.createReadStream(file);
    rs.on('error', () => { try { ctx.res.destroy(); } catch {} });
    ctx.res.once('close', () => { if (!ctx.res.writableEnded) rs.destroy(); });
    rs.pipe(ctx.res);
  },

  // Stream a scanned local file with full Range support (paths come from the server-side
  // scan record only — the client can only reference an index, never a path).
  localStream: async (ctx) => {
    if (!streamScopeOk(ctx, `local:${ctx.m[1]}:${ctx.m[2]}`)) return send(ctx.res, 401, { error: 'token not valid for this stream' });
    const found = localItemFor(ctx, ctx.m[1], ctx.m[2]);
    if (found.error) return send(ctx.res, found.status || 404, { error: found.error });
    const item = found.item;
    if (!item || !item.file) return send(ctx.res, 404, { error: 'item not found' });
    const level = ctx.claims.scope === 'stream'
      ? accountMaturityCapOf(ctx.user)
      : profileLevelFor(ctx.user, ctx.url.searchParams.get('_pf') ?? ctx.url.searchParams.get('profileId'), ctx);
    if (level < 4 && !(await localItemMaturityAllowed(level, ctx.m[1], item))) return maturityBlockedResponse(ctx);
    let stat;
    try { stat = await fs.promises.stat(item.file); } catch { return send(ctx.res, 404, { error: 'file missing on disk' }); }
    const total = stat.size;
    let start = 0, end = total, code = 200;
    const headers = { 'content-type': videoMime(item.file), 'accept-ranges': 'bytes' };
    const range = ctx.req.headers.range && /bytes=(\d*)-(\d*)/.exec(ctx.req.headers.range);
    if (range) {
      if (range[1] !== '') { start = parseInt(range[1], 10); if (range[2] !== '') end = parseInt(range[2], 10) + 1; }
      else if (range[2] !== '') { start = Math.max(0, total - parseInt(range[2], 10)); }
      if (start >= total || start >= end) return send(ctx.res, 416, '', { 'content-range': `bytes */${total}` });
      end = Math.min(end, total); code = 206;
      headers['content-range'] = `bytes ${start}-${end - 1}/${total}`;
    }
    headers['content-length'] = String(end - start);
    // A paused player stops reading: the 30 s server socket timeout cut this stream during any pause
    // (a held connection got its last buffered bytes, then the end). The other stream routes already
    // turn it off; a gone viewer still ends with its socket.
    try {
      ctx.req.setTimeout(0);
      ctx.res.setTimeout(0);
      if (ctx.req.socket) ctx.req.socket.setTimeout(0);
    } catch {}
    ctx.res.writeHead(code, headers);
    if (ctx.req.method === 'HEAD') return ctx.res.end();
    const rs = openLocalReadStream(item.file, start, end);
    rs.on('error', () => { try { ctx.res.destroy(); } catch {} });
    ctx.res.once('close', () => { if (!ctx.res.writableEnded) rs.destroy(); });
    rs.pipe(ctx.res);
  },

  watchList: async (ctx) => {
    const all = store.read('watch', {});
    const profile = ctx.url.searchParams.get('profile') || 'default';
    send(ctx.res, 200, watchRowsForProfileFromAll(all, ctx.user.id, profile));
  },

  watchNext: async (ctx) => {
    const profile = ctx.url.searchParams.get('profile') || 'default';
    let local = [];
    try { local = nextLocalEpisodes(ctx, profile); } catch (e) { console.error('[watch next local]', e && e.message); }
    send(ctx.res, 200, [...await nextWatchEpisodes(ctx.user.id, profile), ...local]);
  },

  watchStatsGet: async (ctx) => {
    const range = String(ctx.url.searchParams.get('range') || 'month').toLowerCase();
    const tzOffset = watchStats.normalizeTzOffset(ctx.url.searchParams.get('tz'));
    let userId = ctx.user.id;
    const want = String(ctx.url.searchParams.get('user') || '').trim();
    if (want && want !== ctx.user.id) {
      if (!profileCanUseAdmin(ctx.user, ctx)) return send(ctx.res, 403, { error: 'forbidden' });
      if (!/^[a-zA-Z0-9_-]{1,40}$/.test(want)) return send(ctx.res, 400, { error: 'bad user' });
      const found = store.read('users', { list: [] }).list.find((u) => u && u.id === want);
      if (!found) return send(ctx.res, 404, { error: 'user not found' });
      userId = found.id;
    }
    const summary = watchStats.summarize(store, userId, range, Date.now(), tzOffset);
    if (summary && Array.isArray(summary.recent)) {
      summary.recent = withActivityPosters(summary.recent, ctx, { foldTitle: true, userId });
    }
    send(ctx.res, 200, summary);
  },

  watchSet: async (ctx) => {
    const b = await readJson(ctx.req);
    if (!b.key) return send(ctx.res, 400, { error: 'key required' });
    // A page loaded before 3.4.16 still saves under a scan position: the item there, when its title
    // confirms the row, takes it under its stable key (else the next library pass decides).
    b.key = canonicalLocalWatchKey(String(b.key), b.meta);
    const profile = b.profile || 'default';
    const k = `${ctx.user.id}:${profile}:${b.key}`;
    const isUnwatch = b.watched === false && !!b.unwatch;
    let prevWatched = false;
    let prevWasTrakt = false;
    let stillWatchedElsewhere = false;
    // Which library item this row belongs to, by the server (brief 99): never the page's word.
    const stamp = (b.remove || isUnwatch) ? null : localWatchStamp(ctx, b.key, b.localKey);
    const withStamp = (meta, prevMeta) => {
      const out = sanitizeStoredMediaMeta(clientWatchMeta(meta));
      const keep = stamp || (prevMeta && prevMeta.localKey ? { localKey: prevMeta.localKey, relPath: prevMeta.relPath } : null);
      return keep ? { ...out, ...keep } : out;
    };
    store.update('watch', {}, (all) => {
      const prev = all[k];
      if (b.remove || isUnwatch) {
        deleteWatchKeyForProfile(all, ctx.user.id, profile, b.key);
        if (b.unwatch) stillWatchedElsewhere = keyStillWatchedOnAccount(all, ctx.user.id, b.key);
        return all;
      }
      if (b.hidden) {
        all[k] = {
          position: 0, duration: 0, watched: false, hidden: true,
          meta: withStamp(b.meta, prev && prev.meta), updatedAt: nextStamp(),
        };
        return all;
      }
      if (b.artOnly && prev) {
        all[k] = {
          ...prev,
          meta: withStamp({ ...(prev.meta || {}), ...clientWatchMeta(b.meta) }, prev.meta),
          updatedAt: prev.updatedAt || nextStamp(),
        };
        if (Number(prev.traktPct) > 0) all[k].traktPct = Number(prev.traktPct);
        if (prev.fromTrakt) all[k].fromTrakt = true;
        return all;
      }
      prevWatched = !!(prev && prev.watched);
      prevWasTrakt = !!(prev && prev.fromTrakt);
      const hasLocalProgress = (Number(b.position) || 0) > 0 || !!b.watched;
      const traktPct = b.traktPct != null
        ? Number(b.traktPct)
        : (hasLocalProgress ? 0 : (Number(prev && prev.traktPct) || 0));
      all[k] = {
        position: b.position || 0, duration: b.duration || 0, watched: !!b.watched,
        meta: withStamp(b.meta, prev && prev.meta), updatedAt: nextStamp(),
      };
      // A Trakt percent is the website's Continue Watching bar when no minute is saved yet.
      if (traktPct > 0) all[k].traktPct = traktPct;
      if (prev && prev.fromTrakt && !hasLocalProgress) all[k].fromTrakt = true;
      pruneUserWatchRows(all, ctx.user.id);
      return all;
    });
    if (b.remove || isUnwatch) {
      // "Mark unwatched" removes the watch row, clears the Dashboard finish ledger for that title,
      // and removes Trakt history; the plain Continue-Watching ✕ (remove without unwatch) stays a
      // local Continue Watching tidy-up.
      if (b.unwatch) {
        if (!stillWatchedElsewhere) watchStats.removeFinish(store, { userId: ctx.user.id, key: b.key });
        if (trakt.status(ctx.user.id).linked && Trakt.itemFor(b.key)) {
          trakt.history(ctx.user.id, b.key, false);
          markTraktExported(ctx.user.id, [b.key]);
        }
      }
      return send(ctx.res, 200, { ok: true });
    }
    if (b.artOnly) return send(ctx.res, 200, { ok: true });
    const playedSeconds = Math.round(Number(b.playedSeconds) || 0);
    if (playedSeconds > 0) {
      watchStats.recordPlayTime(store, {
        userId: ctx.user.id, key: b.key, meta: b.meta, playedSeconds,
      });
    }
    const shouldRecordFinish = !!b.watched
      && (!prevWatched || playedSeconds > 0 || (prevWasTrakt && !watchStats.hasFinish(store, ctx.user.id, b.key)));
    if (shouldRecordFinish) {
      watchStats.recordFinish(store, {
        userId: ctx.user.id, key: b.key, meta: b.meta, duration: 0,
      });
    }
    // Trakt sync-up (fire-and-forget; only for linked users + tmdb-keyed items):
    // real playback scrobbles; the explicit ✓ button (no playback context) and explicit
    // unwatch (client sends unwatch:true — progress beacons must never erase history) go
    // through /sync/history instead. Stamp traktExportedAt so the next Sync now does not
    // history-add a second play for something the live path already sent.
    if (trakt.status(ctx.user.id).linked && Trakt.itemFor(b.key)) {
      if (b.duration > 0) trakt.scrobble(ctx.user.id, b.key, ((b.position || 0) / b.duration) * 100, !!b.watched);
      else if (b.watched) trakt.history(ctx.user.id, b.key, true);
      if (b.watched === false && b.unwatch) trakt.history(ctx.user.id, b.key, false);
      if (b.duration > 0 || b.watched || b.unwatch) markTraktExported(ctx.user.id, [b.key]);
    }
    send(ctx.res, 200, { ok: true });
  },

  activityList: async (ctx) => {
    const sessions = activeActivityRows();
    const online = activeOnlineRows();
    let sharedPosterIdx = null;
    const getPosterIdx = () => (sharedPosterIdx || (sharedPosterIdx = watchPosterIndex()));
    send(ctx.res, 200, {
      sessions: withActivityPosters(sessions, ctx, { getPosterIdx }),
      online,
      history: withActivityPosters(activityHistoryRows(), ctx, { foldTitle: true, getPosterIdx }),
      activeCount: sessions.length,
      onlineCount: online.length,
      retentionDays: ACTIVITY_HISTORY_DAYS,
      connections: activityConnectionStats(),
    });
  },

  // Online-presence heartbeat: every open app pings this (browsing or watching) so the admin
  // Activity screen can show ALL connected devices, not only those actively playing. Keyed per
  // user+device so one person on TV + phone shows as two connected devices.
  presenceSet: async (ctx) => {
    const b = await readJson(ctx.req).catch(() => ({}));
    const device = scrubActivityText(b.deviceId || '', 80);
    if (!device) return send(ctx.res, 400, { error: 'deviceId required' });
    const key = `${ctx.user.id}:${device}`;
    if (b.state === 'offline' || b.stop) { presenceSessions.delete(key); remoteCommands.delete(key); return send(ctx.res, 200, { ok: true }); }
    const watching = b.state === 'watching';
    const deviceStr = scrubActivityText(b.device || ctx.req.headers['user-agent'] || '', 90);
    const deviceName = activityDeviceName(b, ctx.req);
    presenceSessions.set(key, {
      id: key,
      uid: ctx.user.id,
      deviceId: device,
      userName: activityUserName(ctx.user.id),
      profile: scrubActivityText(b.profile || '', 40),
      state: watching ? 'watching' : 'browsing',
      title: watching ? scrubActivityText(b.title || '', 180) : '',
      view: scrubActivityText(b.view || '', 40),
      clientVersion: activityClientVersion(b, ctx.req),
      device: deviceStr,
      deviceName,
      isTv: !!b.isTv || presenceIsTv({ device: deviceStr, deviceName }),
      lastSeen: Date.now(),
    });
    send(ctx.res, 200, { ok: true });
  },

  // ---- Play on TV (Triboon Connect): per-account device discovery + command handoff ----
  // Strictly scoped to ctx.user.id: one user can never list or control another user's devices.
  remoteTargets: async (ctx) => {
    const now = Date.now();
    const selfId = scrubActivityText(ctx.url.searchParams.get('deviceId') || '', 80);
    const targets = [];
    for (const row of presenceSessions.values()) {
      if (!row || row.uid !== ctx.user.id) continue;
      if (now - (row.lastSeen || 0) > PRESENCE_TTL_MS) continue;
      const devId = row.deviceId || String(row.id || '').slice(String(ctx.user.id).length + 1);
      if (!devId || (selfId && devId === selfId)) continue;
      targets.push({
        deviceId: devId,
        deviceName: row.deviceName || 'Triboon device',
        state: row.state || 'browsing',
        title: row.title || '',
        view: row.view || '',
        profile: row.profile || '',
        isTv: presenceIsTv(row),
        lastSeen: row.lastSeen,
      });
    }
    targets.sort((a, b) => (Number(b.isTv) - Number(a.isTv)) || ((b.lastSeen || 0) - (a.lastSeen || 0)));
    send(ctx.res, 200, { targets });
  },

  remoteSend: async (ctx) => {
    const b = await readJson(ctx.req).catch(() => ({}));
    const targetDeviceId = scrubActivityText(b.targetDeviceId || '', 80);
    const action = scrubActivityText(b.action || '', 30);
    if (!targetDeviceId || !REMOTE_ACTIONS.has(action)) {
      return send(ctx.res, 400, { error: 'valid targetDeviceId and action required' });
    }
    const targetKey = `${ctx.user.id}:${targetDeviceId}`;
    const target = presenceSessions.get(targetKey);
    const now = Date.now();
    if (!target || target.uid !== ctx.user.id || now - (target.lastSeen || 0) > PRESENCE_TTL_MS) {
      return send(ctx.res, 404, { error: 'target device is not online' });
    }
    const cmd = {
      id: require('crypto').randomBytes(6).toString('hex'),
      at: now,
      action,
      fromDeviceId: scrubActivityText(b.fromDeviceId || '', 80),
      fromName: scrubActivityText(b.fromName || 'Another device', 60),
    };
    if (action === 'play_vod') {
      const item = scrubRemoteItem(b.item);
      if (!item || (!item.key && !item.tmdbId && !item.localId)) {
        return send(ctx.res, 400, { error: 'item required for play_vod' });
      }
      cmd.item = item;
    } else if (action === 'play_live') {
      const chid = scrubActivityText(b.chid || '', 120);
      const channel = Number.isInteger(Number(b.channel)) ? Number(b.channel) : null;
      const title = scrubActivityText(b.title || '', 140);
      if (!chid && channel === null) return send(ctx.res, 400, { error: 'chid or channel required for play_live' });
      if (chid) cmd.chid = chid;
      if (channel !== null) cmd.channel = channel;
      if (title) cmd.title = title;
    } else if (action === 'seek') {
      if (Number.isFinite(Number(b.position))) cmd.position = Math.max(0, Number(b.position));
      if (Number.isFinite(Number(b.delta))) cmd.delta = Math.max(-600, Math.min(600, Number(b.delta)));
    }
    const existing = (remoteCommands.get(targetKey) || []).filter((c) => c && now - (c.at || 0) <= REMOTE_CMD_TTL_MS);
    existing.push(cmd);
    remoteCommands.set(targetKey, existing.slice(-10));
    send(ctx.res, 200, { ok: true, id: cmd.id, targetDeviceName: target.deviceName || 'Triboon device' });
  },

  remotePoll: async (ctx) => {
    const deviceId = scrubActivityText(ctx.url.searchParams.get('deviceId') || '', 80);
    if (!deviceId) return send(ctx.res, 400, { error: 'deviceId required' });
    const now = Date.now();
    const key = `${ctx.user.id}:${deviceId}`;
    const row = presenceSessions.get(key);
    if (row && row.uid === ctx.user.id) row.lastSeen = now;
    const queued = remoteCommands.get(key);
    if (queued) remoteCommands.delete(key);
    const commands = (queued || []).filter((c) => c && now - (c.at || 0) <= REMOTE_CMD_TTL_MS);
    send(ctx.res, 200, { commands });
  },

  activitySet: async (ctx) => {
    const b = await readJson(ctx.req).catch(() => ({}));
    const id = scrubActivityText(b.sessionId || b.id || '', 80);
    if (!id) return send(ctx.res, 400, { error: 'sessionId required' });
    const existing = activitySessions.get(id);
    // Bind each now-watching row to its owner: a user may only stop/overwrite their OWN row (admins
    // may manage any). The sessionId is client-chosen, so without this one user could stop or
    // hijack another's row by guessing/reusing its id.
    if (existing && existing.userId && existing.userId !== ctx.user.id && ctx.user.role !== 'admin') {
      return send(ctx.res, 200, { ok: true }); // no cross-user mutation; silent so it leaks nothing
    }
    if (b.state === 'stopped' || b.stop || b.remove) {
      if (existing) {
        existing.updatedAt = Date.now();
        recordActivityHistory(existing);
      }
      activitySessions.delete(id);
      return send(ctx.res, 200, { ok: true });
    }
    const row = normalizeActivityRow(ctx, b, id, existing || {});
    // One TV playing one movie is one row. A second play session (a reconnect,
    // or Play asked again) used to leave the older bar up next to the new one.
    for (const [otherId, other] of activitySessions) {
      if (otherId === id || !other || other.userId !== row.userId) continue;
      const sameDevice = (other.deviceName || other.device || '') === (row.deviceName || row.device || '');
      const sameTitle = (other.key || other.title || '') && (other.key || other.title || '') === (row.key || row.title || '');
      if (!sameDevice || !sameTitle) continue;
      activitySessions.delete(otherId);
      debug.log('activity', `watching now kept one row — "${row.title}" on ${row.deviceName || 'this device'} replaced session ${otherId}`);
    }
    activitySessions.set(id, row);
    // Heartbeats tick every 10s. Rewriting history.json on each tick was extra disk
    // load on Unraid. Keep the live row in RAM; persist history on a new title only.
    const sameWatch = existing && existing.key === row.key && existing.title === row.title
      && existing.userId === row.userId && (existing.subline || '') === (row.subline || '');
    if (!sameWatch) recordActivityHistory(row);
    send(ctx.res, 200, { ok: true });
  },

  // ---- Trakt: per-user device-code link + sync ----
  traktStatus: async (ctx) => send(ctx.res, 200, trakt.status(ctx.user.id)),
  traktLink: async (ctx) => {
    try { send(ctx.res, 200, await trakt.linkStart(ctx.user.id)); }
    catch (e) { send(ctx.res, 400, { error: e.message }); }
  },
  traktExchange: async (ctx) => {
    const b = await readJson(ctx.req);
    if (!b.code) return send(ctx.res, 400, { error: 'code required' });
    try {
      const r = await trakt.exchangeCode(ctx.user.id, b.code);
      if (r.state === 'linked') traktSyncDown(ctx.user.id).catch((e) => console.error('[trakt sync]', e.message));
      send(ctx.res, 200, r);
    } catch (e) { send(ctx.res, 400, { error: e.message }); }
  },
  traktPoll: async (ctx) => {
    try {
      const r = await trakt.linkPoll(ctx.user.id);
      // Fresh link → pull the user's Trakt life in right away (async; UI shows counts later).
      if (r.state === 'linked') traktSyncDown(ctx.user.id).catch((e) => console.error('[trakt sync]', e.message));
      send(ctx.res, 200, r);
    } catch (e) { send(ctx.res, 502, { error: 'trakt unreachable' }); }
  },
  traktUnlink: async (ctx) => { trakt.unlink(ctx.user.id); send(ctx.res, 200, { ok: true }); },
  // Import the user's Trakt watchlist into Triboon's (adds only — nothing is removed).
  traktPull: async (ctx) => {
    // Full watchlist import against api.trakt.tv — a looping client could get the admin's Trakt
    // app rate-banned. 6/min is far above any human button-pressing.
    if (throttleUserRoute(ctx, 'trakt-pull', { max: 6, windowMs: 60000, lockMs: 60000 })) return;
    try {
      const items = await trakt.pullWatchlist(ctx.user.id);
      const added = importTraktWatchlist(ctx.user.id, items);
      send(ctx.res, 200, { ok: true, imported: added, total: items.length });
    } catch (e) { send(ctx.res, 502, { error: 'trakt unreachable' }); }
  },

  // Two-way sync: leftover local watched/in-progress UP, then Trakt history + playback +
  // watchlist DOWN. Manual "Sync now"; also runs automatically right after linking and every 6h.
  traktSync: async (ctx) => {
    // Full history+playback+watchlist sync against api.trakt.tv (up to 20K rows) — same reasoning.
    if (throttleUserRoute(ctx, 'trakt-sync', { max: 6, windowMs: 60000, lockMs: 60000 })) return;
    try { send(ctx.res, 200, await traktSyncDown(ctx.user.id)); }
    catch (e) {
      console.error('[trakt sync]', e.message);
      // Deliberate 400s (not linked / needs re-linking) carry an actionable message — surface
      // it instead of the generic "unreachable" (which read as a false network problem).
      send(ctx.res, e.status || 502, { error: e.status ? e.message : 'trakt unreachable' });
    }
  },

  // Bulk mark — a whole show/season watched or unwatched in one call (the client supplies the
  // episode keys it already knows from TMDB). Unwatch with watched:false removes the entries.
  watchBulk: async (ctx) => {
    const b = await readJson(ctx.req);
    const items = Array.isArray(b.items) ? b.items.slice(0, 1000) : [];
    const profile = b.profile || 'default';
    const prefix = `${ctx.user.id}:${profile}:`;
    const newly = [];
    const dropFinishKeys = [];
    store.update('watch', {}, (all) => {
      for (const it of items) {
        if (!it || !it.key) continue;
        const k = prefix + it.key;
        if (b.watched === false) {
          deleteWatchKeyForProfile(all, ctx.user.id, profile, it.key);
          if (!keyStillWatchedOnAccount(all, ctx.user.id, it.key)) dropFinishKeys.push(it.key);
        } else {
          if (!(all[k] && all[k].watched)) newly.push(it);
          all[k] = { position: 0, duration: it.duration || 0, watched: true, meta: sanitizeStoredMediaMeta(it.meta), updatedAt: nextStamp() };
        }
      }
      pruneUserWatchRows(all, ctx.user.id);
      return all;
    });
    if (b.watched === false) {
      if (dropFinishKeys.length) watchStats.removeFinish(store, { userId: ctx.user.id, keys: dropFinishKeys });
    } else {
      for (const it of newly) {
        watchStats.recordFinish(store, {
          userId: ctx.user.id, key: it.key, meta: it.meta, duration: 0,
        });
      }
    }
    // Trakt: send the EXACT episode keys grouped per show+season — never a bare-show op. Trakt
    // expands a bare show to every season, so a season-level unwatch used to irreversibly delete
    // the user's ENTIRE Trakt history for the show (and season-watch marked the whole show).
    if (trakt.status(ctx.user.id).linked) {
      const byShow = new Map(); // showId -> Map(season -> [episode numbers])
      for (const it of items) {
        const m = /^tmdb:tv:(\d+):s(\d+)e(\d+)$/.exec(it && it.key || '');
        if (!m) continue;
        const seasons = byShow.get(m[1]) || new Map();
        const eps = seasons.get(+m[2]) || [];
        eps.push(+m[3]);
        seasons.set(+m[2], eps);
        byShow.set(m[1], seasons);
      }
      for (const [id, seasons] of byShow) {
        for (const [season, eps] of seasons) trakt.historyEpisodes(ctx.user.id, id, season, eps, b.watched !== false);
      }
      for (const it of items) { // bulk movie marks (rare) go item-level
        if (/^tmdb:movie:\d+$/.test(it && it.key || '')) trakt.history(ctx.user.id, it.key, b.watched !== false);
      }
    }
    send(ctx.res, 200, { ok: true, count: items.length });
  },

  // Per-profile UI/playback preferences (auto-CC, screensaver delay, languages, quality default, …)
  // synced to the account so they survive a reinstall / new device and follow the user across
  // devices. Stored per (user, profile); the client mirrors them into its local storage cache.
  prefsGet: async (ctx) => {
    const profile = String(ctx.url.searchParams.get('profile') || 'default').slice(0, 64);
    const all = store.read('prefs', {}) || {};
    send(ctx.res, 200, { prefs: all[`${ctx.user.id}:${profile}`] || {} });
  },
  prefsSet: async (ctx) => {
    const b = await readJson(ctx.req);
    const profile = String(b.profile || 'default').slice(0, 64);
    const validProfiles = new Set(['default', ...(Array.isArray(ctx.user && ctx.user.profiles) ? ctx.user.profiles.map((p) => String(p && p.id || '')) : [])]);
    if (!validProfiles.has(profile)) return send(ctx.res, 400, { error: 'unknown profile' });
    const incoming = (b.prefs && typeof b.prefs === 'object' && !Array.isArray(b.prefs)) ? b.prefs : {};
    // Bound what a client can store: cap key count + key/value lengths so prefs can't bloat ./data.
    const clean = Object.create(null);
    let n = 0;
    for (const [k, v] of Object.entries(incoming)) {
      if (n++ >= 120 || typeof k !== 'string' || !k || k.length > 64) continue;
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      if (v === null) { clean[k] = null; continue; }
      const s = String(v);
      if (s.length > 8192) continue;
      clean[k] = s;
    }
    store.update('prefs', {}, (all) => {
      const key = `${ctx.user.id}:${profile}`;
      const cur = all[key] && typeof all[key] === 'object' ? { ...all[key] } : {};
      for (const [k, v] of Object.entries(clean)) {
        if (v === null) { delete cur[k]; continue; }
        if (!Object.hasOwn(cur, k) && Object.keys(cur).length >= 120) continue;
        cur[k] = v;
      }
      all[key] = cur;
      return all;
    });
    send(ctx.res, 200, { ok: true });
  },

  jellyfinCoverGet: async (ctx) => {
    const file = jellyfinCoverPath(ctx.m[1]);
    if (!file) return send(ctx.res, 404, { error: 'unknown card' });
    let buf;
    try { buf = await fs.promises.readFile(file); } catch { return send(ctx.res, 404, { error: 'no picture' }); }
    const mime = sniffAvatarMime(buf) || 'application/octet-stream';
    ctx.res.writeHead(200, {
      'content-type': mime, 'content-length': buf.length,
      'cache-control': 'private, no-cache', 'x-content-type-options': 'nosniff',
    });
    ctx.res.end(buf);
  },
  jellyfinCoverSet: async (ctx) => {
    const slot = ctx.m[1];
    if (!JELLYFIN_COVER_FILES[slot]) return send(ctx.res, 404, { error: 'unknown card' });
    let buf;
    try { buf = await readBody(ctx.req, 1536 * 1024); }
    catch (e) { return send(ctx.res, e.status || 413, { error: 'image too large (1.5MB max)' }); }
    const mime = sniffAvatarMime(buf);
    if (!mime || buf.length < 100) return send(ctx.res, 400, { error: 'image must be a JPEG, PNG, or WebP file' });
    await fs.promises.mkdir(JELLYFIN_COVERS_DIR, { recursive: true });
    await fs.promises.writeFile(path.join(JELLYFIN_COVERS_DIR, `${slot}.img`), buf);
    send(ctx.res, 200, { ok: true, slot, custom: true });
  },
  jellyfinCoverClear: async (ctx) => {
    const slot = ctx.m[1];
    if (!JELLYFIN_COVER_FILES[slot]) return send(ctx.res, 404, { error: 'unknown card' });
    await fs.promises.rm(path.join(JELLYFIN_COVERS_DIR, `${slot}.img`), { force: true });
    send(ctx.res, 200, { ok: true, slot, custom: false });
  },

  // Admin hides the notice for the newest kept copy of an unreadable settings.json. The .keep file
  // is never deleted or changed. Refused while settings do not open right now (the notice must stay)
  // and when the named copy is not the newest one (a stale page must not hide a newer notice).
  settingsSideCopyDismiss: async (ctx) => {
    const b = await readJson(ctx.req);
    settings.get(); // refresh the live unreadable mark
    if (settings.unreadable) return send(ctx.res, 409, { error: 'settings do not open right now, so this notice stays until they do' });
    const copy = settings.sideCopyName();
    if (!copy || typeof b.name !== 'string' || b.name !== copy) return send(ctx.res, 409, { error: 'that notice is no longer current; reload settings' });
    settings.dismissSideCopyNotice(copy);
    send(ctx.res, 200, { ok: true, settingsSideCopy: copy, settingsSideCopyDismissed: true });
  },

  settingsGet: async (ctx) => {
    const s = settings.get();
    const iptvSources = iptvSourcesFromSettings(s);
    const primaryIptv = iptvSources[0] || legacyIptvSource(s) || {};
    send(ctx.res, 200, { // secrets redacted — the UI shows presence, not values
      providers: (s.providers || []).map((p) => ({ host: p.host, port: p.port, tls: !!p.tls, user: p.user ? '•••' : '', connections: p.connections || 16, backup: p.backup === true })),
      debridProviders: normalizeDebridProviders(s.debridProviders || []).map((p) => ({
        id: p.id, type: p.type, name: p.name, apiKey: p.apiKey ? '•••' : '',
        enabled: p.enabled !== false, useSearch: p.useSearch === true,
      })),
      builtInDebridSearch: getBuiltInTorrentSettings(s.builtInDebridSearch),
      sourcePriority: ['usenet_first', 'debrid_first', 'usenet_only', 'debrid_only'].includes(s.sourcePriority) ? s.sourcePriority : 'auto',
      indexers: (s.indexers || []).map((i) => ({
        name: i.name, url: i.url, apikey: i.apikey ? '•••' : '',
        type: i.type === 'torznab' ? 'torznab' : 'newznab',
        apiDayLimit: i.apiDayLimit || null, grabDayLimit: i.grabDayLimit || null,
        usage: ixUsageToday().byIndexer[i.name] || { api: 0, grabs: 0 },
        // Brief 148: how this indexer answered the searches of the last 24 hours (since the server
        // started). Counts only; admin-only like the rest of this answer.
        health: pipeline.indexerHealth(i.name),
      })),
      tmdbKey: s.tmdbKey ? '•••' : null,
      // Audit F1-01: settings.json is there but does not open (secret changed/lost, damaged), and
      // the name of the kept copy of the old file. Drives the admin banner. Names only, no content.
      settingsUnreadable: settings.unreadable === true,
      ...(() => { const n = settings.sideCopyNotice(); return { settingsSideCopy: n.copy, settingsSideCopyDismissed: n.dismissed }; })(),
      openSubsKey: effectiveOpenSubsKey(s) ? '•••' : null,
      builtInSubtitlesEnabled: s.builtInSubtitlesEnabled !== false,
      debugLogging: debug.enabled(),
      debugLoggingSaved: s.debugLogging === true,
      debugLoggingEnvForced: debug.envForced(),
      transcode4kHardwareOnly: transcode4kHardwareOnly(s),
      videoTranscodeEnabled: videoTranscodeAllowedSetting(s),
      videoTranscodeSavedEnabled: s.videoTranscodeEnabled !== false,
      videoTranscodeEnvDisabled: videoTranscodeEnvDisabled(),
      maxVideoTranscodes: maxVideoTranscodes(),
      ffmpegThreads: ffmpegThreads(),
      hlsMaxSegments: hlsMaxSegments(),
      encoder: detectEncoder() ? detectEncoder().kind : null,
      encoderHardware: encoderIsHardware(),
      viewerGeolocationEnabled: viewerGeolocationEnabled(),
      viewerGeolocationSavedEnabled: s.viewerGeolocationEnabled === true,
      viewerGeolocationEnvForced: envFlag('TRIBOON_VIEWER_GEO'),
      viewerGeolocationTrustProxy: envFlag('TRIBOON_TRUST_PROXY'),
      openSubsUser: s.openSubsUser || null, // username isn't a secret; the password is
      openSubsPass: s.openSubsPass ? '•••' : null,
      osApiKey: s.osApiKey ? '•••' : null,
      subtitleSource: subtitleSourceMode(s),
      openSubtitlesActive: !!effectiveOpenSubtitles(s), // fully configured (key + login)?
      // M3U/Xtream details often embed credentials — expose only hosts/flags.
      iptvSources: iptvSources.map(redactIptvSource),
      iptvUrl: primaryIptv.iptvUrl ? iptvUrlHost(primaryIptv.iptvUrl) : null,
      iptvMode: primaryIptv.iptvMode || 'm3u',
      xtHost: primaryIptv.xtHost ? iptvUrlHost(primaryIptv.xtHost) : null,
      epgUrl: primaryIptv.epgUrl ? iptvUrlHost(primaryIptv.epgUrl) : null,
      traktClientId: s.traktClientId || null, // public identifier — safe to show
      traktClientSecret: s.traktClientSecret ? '•••' : null,
      ytGoogleClientId: s.ytGoogleClientId || null, // public Google Cloud OAuth client id
      ytGoogleClientSecret: s.ytGoogleClientSecret ? '•••' : null,
      iptvUsers: primaryIptv.users || [], // user ids, not secrets
      audiobooksEnabled: s.audiobooksEnabled !== false, // default ON
      jellyfinApps: s.jellyfinApps === true, // default OFF — Jellyfin apps stay dark until an admin opts in
      jellyfinServerName: jellyfinServerName(s.jellyfinServerName),
      jellyfinQuickConnect: s.jellyfinQuickConnect !== false,
      jellyfinAllow4k: s.jellyfinAllow4k === true, // default OFF — opt-in 4K direct play for native Jellyfin apps
      jellyfinLiveTv: s.jellyfinLiveTv === true, // default OFF — opt-in Live TV & EPG over the Jellyfin door
      jellyfinCovers: Object.fromEntries(Object.keys(JELLYFIN_COVER_FILES).map((slot) => [slot, !!jellyfinCoverCustom(slot)])),
      audiobooksUsers: Array.isArray(s.audiobooksUsers) ? s.audiobooksUsers : [],
      sizeCapMode: s.sizeCapMode || 'auto',
      sizeCap4kGb: s.sizeCap4kGb || null,
      sizeCap1080Gb: s.sizeCap1080Gb || null,
      libAutoScanMin: s.libAutoScanMin ?? 15, // 0 = auto-scan off
      effectiveSizeCaps: sizeCaps(), // what's actually applied right now (auto-computed or manual)
      maxProviderConnections: MAX_PROVIDER_CONNECTIONS,
      streamingPerformance: normalizeStreamingPerformance(s.streamingPerformance || {}),
      segmentCache: getSegmentDisk() ? getSegmentDisk().stats() : { enabled: false, bytes: 0, maxBytes: 0, entries: 0 },
      ...scoringForUi(s),
      // Cast receiver app-id is a PUBLIC identifier (it ships to every sender), not a secret — show
      // the raw value so the owner can confirm/change it. Empty string = using the built-in default.
      castReceiverAppId: (s.castReceiverAppId || '').trim() || '',
      castReceiverAppIdEffective: effectiveCastReceiverAppId(s),
    });
  },

  streamingRecommend: async (ctx) => {
    const b = await readJson(ctx.req);
    send(ctx.res, 200, recommendStreamingPerformance(b, settings.get()));
  },

  // Connection tests for SAVED entries (by index, creds stay server-side) or UNSAVED onboarding/form
  // entries (admin-only pre-save probe). Failures answer 200 {ok:false} — a broken source is a result, not an HTTP error.
  testTmdb: async (ctx) => {
    const b = await readJson(ctx.req).catch(() => ({}));
    const rawKey = (b.tmdbKey !== undefined ? String(b.tmdbKey) : String(settings.get().tmdbKey || '')).trim();
    if (!rawKey) return send(ctx.res, 200, { ok: false, error: 'Enter a TMDB v3 API key first.' });
    if (rawKey.length > 64 && rawKey.includes('.')) {
      return send(ctx.res, 200, {
        ok: false,
        error: 'That looks like a v4 Read Access Token. Paste the shorter 32-character API Key (v3 auth) instead.',
      });
    }
    const t0 = Date.now();
    try {
      const base = process.env.TMDB_BASE || 'https://api.themoviedb.org/3';
      const r = await fetchUrlExt(`${base}/configuration?api_key=${encodeURIComponent(rawKey)}`, { timeoutMs: 8000 });
      const ms = Date.now() - t0;
      if (r.status === 200) return send(ctx.res, 200, { ok: true, ms });
      if (r.status === 401 || r.status === 403) {
        return send(ctx.res, 200, { ok: false, status: r.status, error: 'TMDB rejected that key (401). Double-check your 32-character v3 API key.' });
      }
      return send(ctx.res, 200, { ok: false, status: r.status, error: `TMDB returned HTTP ${r.status}` });
    } catch (e) {
      return send(ctx.res, 200, { ok: false, error: e.message || 'Could not reach TMDB' });
    }
  },

  testProvider: async (ctx) => {
    const b = await readJson(ctx.req).catch(() => ({}));
    let p = null;
    if (b.provider && typeof b.provider === 'object') {
      const host = String(b.provider.host || '').trim();
      const port = parseInt(b.provider.port, 10) || 563;
      if (!host) return send(ctx.res, 200, { ok: false, error: 'Enter a Usenet host first.' });
      if (port < 1 || port > 65535) return send(ctx.res, 200, { ok: false, error: 'Port must be between 1 and 65535.' });
      p = {
        host,
        port,
        tls: b.provider.tls !== false,
        user: String(b.provider.user || ''),
        pass: String(b.provider.pass || ''),
      };
    } else {
      p = providerList()[b.index];
      if (!p) return send(ctx.res, 400, { error: 'no provider at that index' });
    }
    const t0 = Date.now();
    const c = new NntpConnection({ ...p, connectTimeoutMs: 8000, commandTimeoutMs: 8000 });
    try {
      await c.connect();                          // TCP + TLS + greeting + AUTH
      const authedMs = Date.now() - t0;
      await c.stat('triboon-test@invalid');       // any reply proves the command path (430 expected)
      send(ctx.res, 200, { ok: true, ms: authedMs, host: p.host, tls: !!p.tls });
    } catch (e) {
      send(ctx.res, 200, { ok: false, error: e.message, host: p.host });
    } finally { c.close(); }
  },

  // Live speed + connection-cap probe for one saved provider (creds stay server-side). A failure is
  // a 200 {ok:false} result, not an HTTP error — same contract as testProvider.
  testProviderSpeed: async (ctx) => {
    const b = await readJson(ctx.req).catch(() => ({}));
    const p = providerList()[b.index];
    if (!p) return send(ctx.res, 400, { error: 'no provider at that index' });
    // One speed test per provider at a time — two concurrent tests (e.g. two browser tabs) wouldn't
    // see each other's connections and could together overshoot the cap. Serialize them per provider.
    if (speedTestInFlight.has(b.index)) {
      return send(ctx.res, 200, { ok: false, host: p.host, error: 'a speed test is already running for this provider — wait for it to finish' });
    }
    const configured = providerConnections(p.connections);
    // The speed test opens its OWN connections, separate from the live playback pool. To honor the
    // configured cap, the test may only use the FREE headroom (configured − connections playback is
    // already holding), and we FREEZE the live pool at its current size for the test's duration so it
    // can't grow into that headroom. Net guarantee: (live playback + test) ≤ configured, always.
    // A settings save keeps the pool (S3-1), so its idle logged-in lines stay open. When no player
    // is active, log this account's idle lines out first (bounded wait); with a player active, or
    // when this account's pool entry cannot be told apart, behave as before.
    const own = speedTestPoolEntries(p);
    const livePps = own.certain ? own.entries : [pool && pool.providers && pool.providers[b.index]].filter(Boolean);
    speedTestInFlight.add(b.index);
    const frozen = [];
    try {
      const releases = own.certain && livePps.length && !speedTestPlaybackActive()
        ? livePps.map((pp) => pp.releaseIdle()) : [];
      for (const pp of livePps) { frozen.push([pp, pp.size]); pp.size = pp.conns.length + pp.connecting; }
      if (releases.length) await Promise.all(releases);
      const liveOpen = livePps.reduce((n, pp) => n + pp.conns.length + pp.connecting, 0);
      const headroom = Math.max(0, configured - liveOpen);
      const want = Math.min(clampInt(b.maxConns, configured, 1, Math.min(configured, SPEEDTEST_MAX_CONNS)), headroom);
      if (want < 1) {
        return send(ctx.res, 200, { ok: false, host: p.host, reservedByPlayback: liveOpen,
          error: `all ${configured} connections are currently in use by active playback — stop a stream and retry` });
      }
      const r = await speedTestProvider(p, { targetConns: want });
      if (r && r.ok !== false && Number(r.mbpsPerConn) > 0) {
        lastMeasuredProviderSpeed.mbpsPerConn = Math.max(
          lastMeasuredProviderSpeed.mbpsPerConn || 0, Number(r.mbpsPerConn));
        lastMeasuredProviderSpeed.at = Date.now();
        if (r.capHit && Number(r.connCap) > 0) lastMeasuredProviderSpeed.connCap = Number(r.connCap);
      }
      send(ctx.res, 200, { ...r, reservedByPlayback: liveOpen });
    } catch (e) {
      send(ctx.res, 200, { ok: false, host: p.host, error: e.message });
    } finally {
      speedTestInFlight.delete(b.index);
      for (const [pp, size] of frozen) { pp.size = size; try { pp._pump(); } catch {} }
    }
  },

  testIndexer: async (ctx) => {
    const b = await readJson(ctx.req).catch(() => ({}));
    let ix = null;
    let isSaved = false;
    if (b.indexer && typeof b.indexer === 'object') {
      const url = String(b.indexer.url || '').trim();
      const apikey = String(b.indexer.apikey ?? b.indexer.apiKey ?? '').trim();
      const name = String(b.indexer.name || 'Indexer').trim().slice(0, 30) || 'Indexer';
      const type = b.indexer.type === 'torznab' ? 'torznab' : 'newznab';
      if (!url || !/^https?:\/\//i.test(url)) return send(ctx.res, 200, { ok: false, error: 'Enter a valid http:// or https:// indexer URL.' });
      if (!apikey) return send(ctx.res, 200, { ok: false, error: 'Enter the indexer API key first.' });
      ix = { name, url, apikey, type };
    } else {
      ix = (settings.get().indexers || [])[b.index];
      if (!ix) return send(ctx.res, 400, { error: 'no indexer at that index' });
      isSaved = true;
    }
    const t0 = Date.now();
    try {
      if (isSaved) bumpIxUsage(ix.name, 'api'); // a test search is a real API hit — count it honestly
      const items = await searchIndexer(ix, { q: 'test', limit: 5 }, { timeoutMs: 8000 });
      const detectedType = items.some((it) => it && it.sourceKind === 'debrid') ? 'torznab' : (ix.type || 'newznab');
      send(ctx.res, 200, { ok: true, ms: Date.now() - t0, items: items.length, name: ix.name, detectedType });
    } catch (e) {
      send(ctx.res, 200, { ok: false, error: e.message, name: ix.name });
    }
  },

  testDebrid: async (ctx) => {
    const b = await readJson(ctx.req).catch(() => ({}));
    let prov = null;
    if (b.provider && typeof b.provider === 'object') {
      const type = String(b.provider.type || '').trim().toLowerCase();
      const apiKey = String(b.provider.apiKey || '').trim();
      const name = String(b.provider.name || '').trim().slice(0, 40);
      if (!SUPPORTED_DEBRID_TYPES.has(type)) {
        return send(ctx.res, 200, { ok: false, error: 'Choose a supported Debrid provider.' });
      }
      if (!apiKey) return send(ctx.res, 200, { ok: false, error: 'Enter the API key first.' });
      prov = { type, apiKey, name: name || debridLabel(type) };
    } else {
      const list = normalizeDebridProviders(settings.get().debridProviders || []);
      prov = list[b.index];
      if (!prov) return send(ctx.res, 400, { error: 'no debrid provider at that index' });
    }
    const t0 = Date.now();
    try {
      const info = await testDebridProvider(prov);
      send(ctx.res, 200, { ok: true, ms: Date.now() - t0, ...info, name: prov.name });
    } catch (e) {
      send(ctx.res, 200, { ok: false, error: e.message || 'Debrid check failed', name: prov.name });
    }
  },

  testBuiltInTorrent: async (ctx) => {
    const b = await readJson(ctx.req).catch(() => ({}));
    const sourceId = String(b.source || '').trim().toLowerCase();
    if (!BUILTIN_TORRENT_SOURCES.some((s) => s.id === sourceId)) {
      return send(ctx.res, 400, { ok: false, error: 'Choose a valid built-in source.' });
    }
    let url = '';
    if (b.url !== undefined && String(b.url).trim()) {
      try { url = validateSourceUrlOrThrow(b.url); }
      catch (e) { return send(ctx.res, 400, { ok: false, error: e.message || 'Invalid mirror URL' }); }
    } else {
      const saved = normalizeBuiltInTorrentConfig(settings.get().builtInDebridSearch);
      url = (saved.sources[sourceId] && saved.sources[sourceId].url) || '';
    }
    try {
      const res = await testBuiltInSource(sourceId, { url });
      debug.log('builtin', `test ${sourceId} -> ok=${res.ok} hits=${res.hits || 0} ms=${res.ms || 0}${res.error ? ` err=${res.error}` : ''}`);
      send(ctx.res, 200, res);
    } catch (e) {
      debug.log('builtin', `test ${sourceId} -> err=${(e && e.message) || 'failed'}`);
      send(ctx.res, 200, { ok: false, source: sourceId, error: (e && e.message) || 'Source test failed' });
    }
  },

  settingsSet: async (ctx) => {
    const b = await readJson(ctx.req);
    // Validate a NEW TMDB key against TMDB before saving: a wrong key used to save fine and read
    // "connected" everywhere (status only checks presence), so a new host believed setup was done
    // and discovered the typo as an inexplicably empty Home page. Only a definitive 401 blocks the
    // save — TMDB being unreachable must never lock the admin out of their own settings.
    if (b.tmdbKey !== undefined && b.tmdbKey && b.tmdbKey !== settings.get().tmdbKey) {
      try {
        const base = process.env.TMDB_BASE || 'https://api.themoviedb.org/3';
        const r = await fetchUrlExt(`${base}/configuration?api_key=${encodeURIComponent(String(b.tmdbKey))}`, { timeoutMs: 8000 });
        if (r.status === 401) {
          return send(ctx.res, 400, { error: 'TMDB rejected that API key — copy the "API Key" (v3 auth) value from themoviedb.org → Settings → API' });
        }
      } catch { /* network hiccup — save anyway */ }
    }
    if (b.osApiKey !== undefined || b.openSubsUser !== undefined || b.openSubsPass !== undefined) {
      _osTokenCache = null;
    }
    const iptvSourceChanged = ['iptvUrl', 'iptvMode', 'xtHost', 'xtUser', 'xtPass', 'epgUrl']
      .some((k) => b[k] !== undefined);
    const iptvAccessChanged = b.iptvUsers !== undefined;
    let mergedIptvSource = null;
    let clearLegacyIptvSource = false;
    if (iptvSourceChanged || iptvAccessChanged) {
      const cur = settings.get();
      const currentSources = iptvSourcesFromSettings(cur);
      const existing = currentSources[0] || legacyIptvSource(cur) || { id: IPTV_LEGACY_SOURCE_ID, name: 'Default Live TV' };
      clearLegacyIptvSource = b.iptvUrl === null && b.xtHost === null && b.xtUser === null && b.xtPass === null;
      if (!clearLegacyIptvSource) {
        try {
          mergedIptvSource = makeIptvSourceFromBody({ ...b, iptvUsers: b.iptvUsers !== undefined ? b.iptvUsers : (cur.iptvUsers || []) }, existing);
          await assertIptvSourceAllowed(mergedIptvSource);
        } catch (e) {
          return send(ctx.res, e.status || 400, { error: e.message || 'Live TV source is invalid' });
        }
      }
    }
    // Validate any custom mirror URLs for built-in Debrid search before writing settings.
    if (b.builtInDebridSearch !== undefined) {
      const rawBi = b.builtInDebridSearch;
      if (!rawBi || typeof rawBi !== 'object' || Array.isArray(rawBi)) {
        return send(ctx.res, 400, { error: 'builtInDebridSearch must be an object' });
      }
      if (rawBi.sources && typeof rawBi.sources === 'object') {
        for (const [sid, sc] of Object.entries(rawBi.sources)) {
          if (!sc || typeof sc !== 'object') continue;
          if (sc.url !== undefined && String(sc.url).trim()) {
            try { validateSourceUrlOrThrow(sc.url); }
            catch (e) { return send(ctx.res, 400, { error: `${sid}: ${e.message}` }); }
          }
        }
      }
    }
    // Ops merge server-side so the UI never needs the decrypted secrets back:
    //   addProvider / removeProvider (index) · addIndexer / removeIndexer (index)
    // Wholesale replacement (providers:/indexers:) still works for tests/automation.
    settings.update((s) => {
      const next = {
        // Preserve every existing field FIRST — this endpoint rebuilds settings from an explicit
        // allowlist, and anything not re-listed below (per-user YouTube Music cookies, and any
        // future key) was being silently dropped on every admin save. The explicit fields
        // below still override, so admin behavior is unchanged; only the unlisted state survives.
        ...s,
        providers: b.providers !== undefined ? normalizeProviders(b.providers) : normalizeProviders(s.providers || []),
        debridProviders: b.debridProviders !== undefined
          ? normalizeDebridProviders(b.debridProviders)
          : normalizeDebridProviders(s.debridProviders || []),
        builtInDebridSearch: b.builtInDebridSearch !== undefined
          ? (() => {
            const cur = normalizeBuiltInTorrentConfig(s.builtInDebridSearch);
            const inc = b.builtInDebridSearch || {};
            const mergedSources = { ...cur.sources };
            if (inc.sources && typeof inc.sources === 'object') {
              for (const def of BUILTIN_TORRENT_SOURCES) {
                if (inc.sources[def.id] && typeof inc.sources[def.id] === 'object') {
                  mergedSources[def.id] = {
                    ...mergedSources[def.id],
                    ...(inc.sources[def.id].enabled !== undefined ? { enabled: inc.sources[def.id].enabled !== false } : {}),
                    ...(inc.sources[def.id].url !== undefined ? { url: String(inc.sources[def.id].url || '').trim() } : {}),
                  };
                }
              }
            }
            return normalizeBuiltInTorrentConfig({
              enabled: inc.enabled !== undefined ? inc.enabled !== false : cur.enabled,
              sources: mergedSources,
            });
          })()
          : normalizeBuiltInTorrentConfig(s.builtInDebridSearch),
        sourcePriority: b.sourcePriority !== undefined
          ? (['usenet_first', 'debrid_first', 'usenet_only', 'debrid_only'].includes(b.sourcePriority) ? b.sourcePriority : 'auto')
          : (['usenet_first', 'debrid_first', 'usenet_only', 'debrid_only'].includes(s.sourcePriority) ? s.sourcePriority : 'auto'),
        indexers: b.indexers !== undefined ? b.indexers : [...(s.indexers || [])],
        tmdbKey: b.tmdbKey !== undefined ? b.tmdbKey : s.tmdbKey,
        openSubsKey: b.openSubsKey !== undefined ? (b.openSubsKey || null) : (s.openSubsKey ?? null),
        // Only the subtitle setting itself changes it: any other save used to store false here, so
        // a server that never chose turned itself off on its first unrelated save.
        builtInSubtitlesEnabled: b.builtInSubtitlesEnabled !== undefined
          ? b.builtInSubtitlesEnabled === true
          : s.builtInSubtitlesEnabled,
        // A choice saved now is a real one: the one-time 3.5.6 migration never touches it again.
        builtInSubtitlesMigrated: b.builtInSubtitlesEnabled !== undefined
          ? BUILT_IN_SUBTITLE_MIGRATION : s.builtInSubtitlesMigrated,
        debugLogging: b.debugLogging !== undefined
          ? b.debugLogging === true
          : s.debugLogging === true,
        transcode4kHardwareOnly: b.transcode4kHardwareOnly !== undefined
          ? b.transcode4kHardwareOnly === true
          : s.transcode4kHardwareOnly !== false,
        videoTranscodeEnabled: b.videoTranscodeEnabled !== undefined
          ? b.videoTranscodeEnabled !== false
          : s.videoTranscodeEnabled !== false,
        viewerGeolocationEnabled: b.viewerGeolocationEnabled !== undefined
          ? b.viewerGeolocationEnabled === true
          : s.viewerGeolocationEnabled === true,
        // Downloads need the user's opensubtitles.com login (the API key alone only searches).
        openSubsUser: b.openSubsUser !== undefined ? (b.openSubsUser || null) : (s.openSubsUser ?? null),
        openSubsPass: b.openSubsPass !== undefined ? (b.openSubsPass || null) : (s.openSubsPass ?? null),
        // OpenSubtitles API consumer key (required on every OS request; free from the account page).
        osApiKey: b.osApiKey !== undefined ? (b.osApiKey || null) : (s.osApiKey ?? null),
        // Provider policy: which subtitle sources run + which wins ties. Invalid values are
        // dropped to the default rather than persisted.
        subtitleSource: b.subtitleSource !== undefined
          ? (SUBTITLE_SOURCE_MODES.includes(b.subtitleSource) ? b.subtitleSource : null)
          : (s.subtitleSource ?? null),
        iptvUrl: b.iptvUrl !== undefined ? (b.iptvUrl || null) : s.iptvUrl,
        iptvMode: b.iptvMode !== undefined ? (b.iptvMode === 'xtream' ? 'xtream' : 'm3u') : s.iptvMode,
        xtHost: b.xtHost !== undefined ? (b.xtHost || null) : s.xtHost,
        xtUser: b.xtUser !== undefined ? (b.xtUser || null) : s.xtUser,
        xtPass: b.xtPass !== undefined ? (b.xtPass || null) : s.xtPass,
        epgUrl: b.epgUrl !== undefined ? (b.epgUrl || null) : s.epgUrl,
        iptvSources: Array.isArray(s.iptvSources) ? s.iptvSources : [],
        // Admin-enforced hidden IPTV categories — removed from EVERY non-admin user's list.
        iptvHiddenGroups: b.iptvHiddenGroups !== undefined
          ? (Array.isArray(b.iptvHiddenGroups) ? b.iptvHiddenGroups.map((g) => String(g).slice(0, 80)).slice(0, 500) : [])
          : (s.iptvHiddenGroups || []),
        traktClientId: b.traktClientId !== undefined ? (b.traktClientId || null) : s.traktClientId,
        traktClientSecret: b.traktClientSecret !== undefined ? (b.traktClientSecret || null) : s.traktClientSecret,
        ytGoogleClientId: b.ytGoogleClientId !== undefined ? (String(b.ytGoogleClientId || '').trim() || null) : s.ytGoogleClientId,
        ytGoogleClientSecret: b.ytGoogleClientSecret !== undefined ? (String(b.ytGoogleClientSecret || '').trim() || null) : s.ytGoogleClientSecret,
        // Cast custom-receiver app-id (8 hex chars). Empty/invalid clears it → the app falls back to
        // the Default Media Receiver. Not a secret; validated to hex so a typo can't brick casting.
        castReceiverAppId: b.castReceiverAppId !== undefined
          ? (/^[0-9A-Fa-f]{8}$/.test(String(b.castReceiverAppId || '').trim()) ? String(b.castReceiverAppId).trim().toUpperCase() : '')
          : (s.castReceiverAppId || ''),
        // Live TV user allowlist (empty = everyone) — same model as library sharing.
        iptvUsers: b.iptvUsers !== undefined
          ? (Array.isArray(b.iptvUsers) ? b.iptvUsers.map(String).slice(0, 100) : [])
          : (s.iptvUsers || []),
        // Audiobooks: admin on/off (default ON) + optional user allowlist (empty = everyone).
        audiobooksEnabled: b.audiobooksEnabled !== undefined ? b.audiobooksEnabled !== false : (s.audiobooksEnabled !== false),
        jellyfinApps: b.jellyfinApps !== undefined ? b.jellyfinApps === true : s.jellyfinApps === true,
        jellyfinServerName: b.jellyfinServerName !== undefined
          ? jellyfinServerName(b.jellyfinServerName)
          : jellyfinServerName(s.jellyfinServerName),
        jellyfinQuickConnect: b.jellyfinQuickConnect !== undefined
          ? b.jellyfinQuickConnect !== false
          : s.jellyfinQuickConnect !== false,
        jellyfinAllow4k: b.jellyfinAllow4k !== undefined
          ? b.jellyfinAllow4k === true
          : s.jellyfinAllow4k === true,
        jellyfinLiveTv: b.jellyfinLiveTv !== undefined
          ? b.jellyfinLiveTv === true
          : s.jellyfinLiveTv === true,
        audiobooksUsers: b.audiobooksUsers !== undefined
          ? (Array.isArray(b.audiobooksUsers) ? b.audiobooksUsers.map(String).slice(0, 100) : [])
          : (s.audiobooksUsers || []),
        // Max release size: auto (scaled from connections) | manual (GB caps below) | off.
        sizeCapMode: b.sizeCapMode !== undefined
          ? (['auto', 'manual', 'off'].includes(b.sizeCapMode) ? b.sizeCapMode : 'auto')
          : (s.sizeCapMode || 'auto'),
        sizeCap4kGb: b.sizeCap4kGb !== undefined
          ? (Number(b.sizeCap4kGb) > 0 ? Math.min(500, Number(b.sizeCap4kGb)) : null)
          : (s.sizeCap4kGb ?? null),
        sizeCap1080Gb: b.sizeCap1080Gb !== undefined
          ? (Number(b.sizeCap1080Gb) > 0 ? Math.min(500, Number(b.sizeCap1080Gb)) : null)
          : (s.sizeCap1080Gb ?? null),
        // Local-library auto-scan cadence in minutes (0 = off, max daily).
        libAutoScanMin: b.libAutoScanMin !== undefined
          ? (Number.isFinite(+b.libAutoScanMin) && +b.libAutoScanMin >= 0 ? Math.min(1440, Math.round(+b.libAutoScanMin)) : 15)
          : (s.libAutoScanMin ?? 15),
        streamingPerformance: b.streamingPerformance !== undefined
          ? normalizeStreamingPerformance(b.streamingPerformance || {})
          : normalizeStreamingPerformance(s.streamingPerformance || {}),
        // Scoring tweaks: the Settings UI shows all built-in TRaSH defaults so the owner can
        // remove any default group/rule one by one, add custom groups/keywords, filter rules,
        // or reset to factory defaults. Deleting CAM (or toggling the CAM rule off) allows
        // theater rips in Sources.
        ...(() => {
          const cleanGroups = (arr) => {
            if (!Array.isArray(arr)) return [];
            const seen = new Set();
            const out = [];
            for (const raw of arr) {
              const g = String(raw || '').trim().slice(0, 30);
              const k = g.toLowerCase();
              if (!g || seen.has(k)) continue;
              seen.add(k);
              out.push(g);
              if (out.length >= 100) break;
            }
            return out;
          };
          const cleanKw = (arr) => (Array.isArray(arr)
            ? arr.filter((k) => k && String(k.term || '').trim() && Number.isFinite(+k.score))
              .map((k) => {
                const term = String(k.term).trim().slice(0, 40);
                const cap = isCamKeywordTerm(term) ? 8000 : 5000;
                return { term, score: Math.max(-cap, Math.min(cap, Math.round(+k.score))) };
              }).slice(0, 100)
            : []);
          const cleanDisabled = (arr) => (Array.isArray(arr)
            ? [...new Set(arr.map((id) => String(id || '').trim().toLowerCase()).filter((id) => VALID_BUILTIN_RULE_IDS.has(id)))]
            : []);
          const anyScoringField = b.scoringGroupsTrusted !== undefined
            || b.scoringGroupsAvoid !== undefined
            || b.scoringKeywords !== undefined
            || b.scoringDisabledRules !== undefined;
          const legacyClearAll = b.scoringGroupsTrusted !== undefined
            && b.scoringGroupsAvoid !== undefined
            && b.scoringKeywords !== undefined
            && b.scoringDisabledRules === undefined
            && b.scoringCustom !== true
            && !cleanGroups(b.scoringGroupsTrusted).length
            && !cleanGroups(b.scoringGroupsAvoid).length
            && !cleanKw(b.scoringKeywords).length;
          if (b.scoringReset === true || b.scoringCustom === false || legacyClearAll) {
            return {
              scoringCustom: false,
              scoringExactLists: false,
              scoringGroupsTrusted: [],
              scoringGroupsAvoid: [],
              scoringKeywords: [],
              scoringDisabledRules: [],
            };
          }
          if (!anyScoringField) {
            return {
              scoringCustom: s.scoringCustom === true,
              scoringExactLists: s.scoringExactLists === true,
              scoringGroupsTrusted: s.scoringGroupsTrusted || [],
              scoringGroupsAvoid: s.scoringGroupsAvoid || [],
              scoringKeywords: s.scoringKeywords || [],
              scoringDisabledRules: s.scoringDisabledRules || [],
            };
          }
          const prev = scoringIsFactory(s)
            ? {
              trusted: DEFAULT_TRUSTED_GROUPS.slice(),
              avoid: DEFAULT_AVOID_GROUPS.slice(),
              keywords: DEFAULT_SCORING_KEYWORDS.map((k) => ({ ...k })),
              disabledRules: [],
            }
            : effectiveSavedScoringLists(s);
          const t = b.scoringGroupsTrusted !== undefined ? cleanGroups(b.scoringGroupsTrusted) : prev.trusted;
          const av = b.scoringGroupsAvoid !== undefined ? cleanGroups(b.scoringGroupsAvoid) : prev.avoid;
          let kw = b.scoringKeywords !== undefined ? cleanKw(b.scoringKeywords) : prev.keywords;
          let disabled = b.scoringDisabledRules !== undefined ? cleanDisabled(b.scoringDisabledRules) : prev.disabledRules;
          // Sync CAM keyword <-> 'cam' disabled rule cleanly.
          if (b.scoringDisabledRules !== undefined && b.scoringKeywords === undefined) {
            if (disabled.includes('cam')) kw = kw.filter((k) => !isCamKeywordTerm(k.term));
            else if (!kw.some((k) => isCamKeywordTerm(k.term))) kw = [{ term: 'CAM', score: -8000 }, ...kw];
          } else if (b.scoringKeywords !== undefined) {
            const hasCam = kw.some((k) => isCamKeywordTerm(k.term));
            if (!hasCam && !disabled.includes('cam')) disabled = [...disabled, 'cam'];
            if (hasCam && disabled.includes('cam')) disabled = disabled.filter((id) => id !== 'cam');
          }
          const factory = sameScoringGroups(t, DEFAULT_TRUSTED_GROUPS)
            && sameScoringGroups(av, DEFAULT_AVOID_GROUPS)
            && sameScoringKeywords(kw, DEFAULT_SCORING_KEYWORDS)
            && disabled.length === 0;
          if (factory) {
            return {
              scoringCustom: false,
              scoringExactLists: false,
              scoringGroupsTrusted: [],
              scoringGroupsAvoid: [],
              scoringKeywords: [],
              scoringDisabledRules: [],
            };
          }
          return {
            scoringCustom: true,
            scoringExactLists: true,
            scoringGroupsTrusted: t,
            scoringGroupsAvoid: av,
            scoringKeywords: kw,
            scoringDisabledRules: disabled,
          };
        })(),
      };
      if (b.addProvider && b.addProvider.host) {
        next.providers.push({
          host: String(b.addProvider.host), port: parseInt(b.addProvider.port, 10) || 563,
          tls: b.addProvider.tls !== false, user: String(b.addProvider.user || ''),
          pass: String(b.addProvider.pass || ''),
          connections: providerConnections(b.addProvider.connections),
          backup: b.addProvider.backup === true,
        });
      }
      if (Number.isInteger(b.removeProvider)) next.providers.splice(b.removeProvider, 1);
      // In-place edit: blank password keeps the SAVED one (secrets never round-trip to the UI).
      if (b.editProvider && Number.isInteger(b.editProvider.index) && next.providers[b.editProvider.index]) {
        const e = b.editProvider, cur = next.providers[e.index];
        next.providers[e.index] = {
          host: e.host ? String(e.host) : cur.host,
          port: parseInt(e.port, 10) || cur.port,
          tls: e.tls !== undefined ? !!e.tls : cur.tls,
          // The edit form shows the saved name as blank (the GET redacts it), so a blank or
          // missing name keeps the saved one, like the password. clearUser removes it on purpose.
          user: e.clearUser === true ? '' : (e.user !== undefined && String(e.user).trim() ? String(e.user) : cur.user),
          pass: e.pass ? String(e.pass) : cur.pass,
          connections: providerConnections(e.connections, cur.connections || 16),
          backup: e.backup !== undefined ? e.backup === true : cur.backup === true,
        };
      }
      if (b.addDebridProvider && typeof b.addDebridProvider === 'object') {
        const type = String(b.addDebridProvider.type || '').trim().toLowerCase();
        const apiKey = String(b.addDebridProvider.apiKey || '').trim();
        if (SUPPORTED_DEBRID_TYPES.has(type) && apiKey) {
          next.debridProviders.push({
            id: `db_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
            type,
            name: String(b.addDebridProvider.name || debridLabel(type)).trim().slice(0, 40),
            apiKey,
            enabled: b.addDebridProvider.enabled !== false,
            useSearch: b.addDebridProvider.useSearch === true,
          });
        }
      }
      if (Number.isInteger(b.removeDebridProvider)) next.debridProviders.splice(b.removeDebridProvider, 1);
      if (b.editDebridProvider && Number.isInteger(b.editDebridProvider.index) && next.debridProviders[b.editDebridProvider.index]) {
        const e = b.editDebridProvider, cur = next.debridProviders[e.index];
        next.debridProviders[e.index] = {
          ...cur,
          name: e.name !== undefined && String(e.name).trim() ? String(e.name).trim().slice(0, 40) : cur.name,
          apiKey: e.apiKey && String(e.apiKey).trim() ? String(e.apiKey).trim() : cur.apiKey,
          enabled: e.enabled !== undefined ? e.enabled !== false : cur.enabled !== false,
          useSearch: e.useSearch !== undefined ? e.useSearch === true : cur.useSearch === true,
        };
      }
      if (b.addIndexer && b.addIndexer.url) {
        next.indexers.push({
          name: String(b.addIndexer.name || 'indexer').slice(0, 30),
          url: String(b.addIndexer.url), apikey: String(b.addIndexer.apikey || ''),
          type: b.addIndexer.type === 'torznab' ? 'torznab' : 'newznab',
          // Optional daily limits (most indexer tiers cap API hits + NZB grabs per day).
          apiDayLimit: parseInt(b.addIndexer.apiDayLimit, 10) > 0 ? parseInt(b.addIndexer.apiDayLimit, 10) : null,
          grabDayLimit: parseInt(b.addIndexer.grabDayLimit, 10) > 0 ? parseInt(b.addIndexer.grabDayLimit, 10) : null,
        });
      }
      if (Number.isInteger(b.removeIndexer)) next.indexers.splice(b.removeIndexer, 1);
      // In-place edit: blank API key keeps the SAVED one.
      if (b.editIndexer && Number.isInteger(b.editIndexer.index) && next.indexers[b.editIndexer.index]) {
        const e = b.editIndexer, cur = next.indexers[e.index];
        next.indexers[e.index] = {
          name: e.name ? String(e.name).slice(0, 30) : cur.name,
          url: e.url ? String(e.url) : cur.url,
          apikey: e.apikey ? String(e.apikey) : cur.apikey,
          type: e.type !== undefined ? (e.type === 'torznab' ? 'torznab' : 'newznab') : (cur.type === 'torznab' ? 'torznab' : 'newznab'),
          apiDayLimit: e.apiDayLimit !== undefined
            ? (parseInt(e.apiDayLimit, 10) > 0 ? parseInt(e.apiDayLimit, 10) : null) : (cur.apiDayLimit ?? null),
          grabDayLimit: e.grabDayLimit !== undefined
            ? (parseInt(e.grabDayLimit, 10) > 0 ? parseInt(e.grabDayLimit, 10) : null) : (cur.grabDayLimit ?? null),
        };
      }
      if (iptvSourceChanged || iptvAccessChanged) {
        const currentSources = iptvSourcesFromSettings(s);
        if (clearLegacyIptvSource) {
          next.iptvSources = [];
          next.iptvUrl = null; next.xtHost = null; next.xtUser = null; next.xtPass = null; next.epgUrl = null; next.iptvUsers = [];
        } else if (mergedIptvSource) {
          next.iptvSources = [mergedIptvSource, ...currentSources.filter((src) => src.id !== mergedIptvSource.id)];
          next.iptvMode = mergedIptvSource.iptvMode;
          next.iptvUrl = mergedIptvSource.iptvUrl;
          next.xtHost = mergedIptvSource.xtHost;
          next.xtUser = mergedIptvSource.xtUser;
          next.xtPass = mergedIptvSource.xtPass;
          next.epgUrl = mergedIptvSource.epgUrl;
          next.iptvUsers = mergedIptvSource.users;
        }
      }
      return next;
    });
    retirePoolIfProvidersChanged(); // provider change → fresh pool next use; running mounts keep theirs
    // Indexer/provider changes invalidate cached searches — otherwise a freshly added
    // indexer is invisible (and tests of a replaced one read stale results) for 60s.
    pipeline.searchCache.clear();
    clearBuiltInSearchCache();
    clearDebridCloudCache();
    if (!viewerGeolocationEnabled()) {
      geoCache.clear();
      geoInflight.clear();
    }
    applyTranscode4kPolicy();
    debug.log('settings', `saved ops=[${Object.keys(b || {}).join(',')}] indexers=${(settings.peek().indexers || []).length} debrid=${(settings.peek().debridProviders || []).length}`);
    send(ctx.res, 200, {
      ok: true,
      viewerGeolocationEnabled: viewerGeolocationEnabled(),
      viewerGeolocationEnvForced: envFlag('TRIBOON_VIEWER_GEO'),
      debugLogging: debug.enabled(),
      debugLoggingEnvForced: debug.envForced(),
      transcode4kHardwareOnly: transcode4kHardwareOnly(),
      videoTranscodeEnabled: videoTranscodeEnabled(),
      videoTranscodeEnvDisabled: videoTranscodeEnvDisabled(),
      encoder: detectEncoder() ? detectEncoder().kind : null,
      encoderHardware: encoderIsHardware(),
    });
    if (b.debugLogging !== undefined) {
      console.log(`[debug] ${debug.enabled() ? 'ON' : 'off'}${debug.envForced() ? ' (TRIBOON_DEBUG)' : ''}`);
    }
    if (iptvSourceChanged || iptvAccessChanged) {
      clearAllIptvRuntime();
      scheduleIptvWarmSoon('settings');
    }
    applyDurableCaches();
  },

  segmentCacheClear: async (ctx) => {
    const cache = getSegmentDisk();
    if (cache) await cache.clear();
    send(ctx.res, 200, { ok: true, segmentCache: cache ? cache.stats() : { enabled: false, bytes: 0 } });
  },

  backupExport: async (ctx) => {
    if (throttled(ctx, `backup-export:${ctx.user.id}:${clientIp(ctx)}`, { max: 15, windowMs: 600000, lockMs: 600000 })) return;
    const b = await readJson(ctx.req);
    try { auth.verifyAdminPassword(ctx.user.id, b.password); }
    catch (e) { return send(ctx.res, 403, { error: (e && e.message) || 'current password incorrect' }); }
    try {
      const out = createBackup({
        store,
        auth,
        settings,
        appVersion: APP_VERSION,
        scopes: b.scopes,
        passphrase: b.passphrase,
      });
      send(ctx.res, 200, { ok: true, ...out });
    } catch (e) {
      send(ctx.res, e.status || 400, { error: (e && e.message) || 'Backup export failed' });
    }
  },

  backupInspect: async (ctx) => {
    if (throttled(ctx, `backup-inspect:${ctx.user.id}:${clientIp(ctx)}`, { max: 20, windowMs: 600000, lockMs: 600000 })) return;
    const b = await readJson(ctx.req, BACKUP_MAX_BYTES + 65536);
    try {
      const info = inspectBackup(b.backup, b.passphrase);
      send(ctx.res, 200, { ok: true, ...info });
    } catch (e) {
      send(ctx.res, e.status || 400, { error: (e && e.message) || 'Could not inspect backup' });
    }
  },

  backupImport: async (ctx) => {
    if (throttled(ctx, `backup-import:${ctx.user.id}:${clientIp(ctx)}`, { max: 10, windowMs: 600000, lockMs: 600000 })) return;
    const b = await readJson(ctx.req, BACKUP_MAX_BYTES + 65536);
    try { auth.verifyAdminPassword(ctx.user.id, b.password); }
    catch (e) { return send(ctx.res, 403, { error: (e && e.message) || 'current password incorrect' }); }
    try {
      const res = applyBackup({
        store,
        auth,
        settings,
        dataDir: DATA_DIR,
        appVersion: APP_VERSION,
        rawBackup: b.backup,
        passphrase: b.passphrase,
        scopes: b.scopes,
        onApplied: (restored) => {
          if (restored.settings) {
            retirePoolIfProvidersChanged();
            pipeline.searchCache.clear();
            clearBuiltInSearchCache();
            clearDebridCloudCache();
            if (!viewerGeolocationEnabled()) {
              geoCache.clear();
              geoInflight.clear();
            }
            applyTranscode4kPolicy();
            clearAllIptvRuntime();
            scheduleIptvWarmSoon('backup-import');
            applyDurableCaches();
          }
          if (restored.watch) {
            try { debridMemory.reload(); } catch {}
          }
          if (restored.libraries && libraryDb.available) {
            try {
              const keep = new Set((store.read('libraries', { list: [] }).list || []).map((l) => l && l.id).filter(Boolean));
              for (const id of libraryDb.libraryIds()) {
                if (!keep.has(id)) libraryDb.deleteLibrary(id);
              }
            } catch {}
          }
        },
      });
      send(ctx.res, 200, res);
    } catch (e) {
      send(ctx.res, e.status || 400, { error: (e && e.message) || 'Backup import failed' });
    }
  },

  inviteCreate: async (ctx) => {
    const b = await readJson(ctx.req);
    send(ctx.res, 200, auth.createInvite(ctx.user.id, { policy: b.policy || {} }));
  },
  invitesList: async (ctx) => send(ctx.res, 200, auth.listInvites()),
  inviteAccept: async (ctx) => {
    if (throttled(ctx, `invite:${clientIp(ctx)}`, { max: 10, windowMs: 3600000, lockMs: 3600000 })) return;
    if (auth.usersUnreadable()) return send(ctx.res, 503, { error: 'user data could not be read' });
    const { token, name, password } = await readJson(ctx.req);
    try { send(ctx.res, 200, auth.acceptInvite(token, { name, password })); }
    catch (e) { send(ctx.res, 400, { error: e.message }); }
  },

  users: async (ctx) => send(ctx.res, 200, store.read('users', { list: [] }).list.map((u) => auth.publicUser(u))),

  // Admin edits a user's policy after the fact (the invite only set the initial cap).
  // Also takes { password } — the forgot-password reset (admin-only; never on admin accounts).
  userEdit: async (ctx) => {
    const b = await readJson(ctx.req);
    if (b.password !== undefined) {
      try { auth.adminSetPassword(ctx.m[1], b.password); }
      catch (e) { return send(ctx.res, e.message === 'user not found' ? 404 : 400, { error: e.message }); }
    }
    let updated = null;
    store.update('users', { list: [] }, (s) => {
      const u = s.list.find((x) => x.id === ctx.m[1]);
      if (!u) return s;
      if (b.policy && typeof b.policy === 'object') {
        u.policy = u.policy || {};
        if (b.policy.maxResolutionRank !== undefined) {
          u.policy.maxResolutionRank = Math.max(0, Math.min(4, parseInt(b.policy.maxResolutionRank, 10) || 0));
        }
        if (b.policy.allowTranscode !== undefined) u.policy.allowTranscode = !!b.policy.allowTranscode;
        if (b.policy.maxMaturityLevel !== undefined && u.role !== 'admin') {
          const cap = Math.max(0, Math.min(4, parseInt(b.policy.maxMaturityLevel, 10) || 0));
          u.policy.maxMaturityLevel = cap;
          // Immediately clamp all existing profiles on this non-admin account so lowering the cap takes effect right away.
          (u.profiles || []).forEach((p) => {
            const cur = p.level ?? (p.kid ? 0 : 4);
            if (cur > cap) { p.level = cap; p.kid = cap === 0; }
          });
        }
      }
      updated = u;
      return s;
    });
    if (!updated) return send(ctx.res, 404, { error: 'user not found' });
    send(ctx.res, 200, auth.publicUser(updated));
  },

  // Admin removes a user — their watch state, watchlist, and Live TV favorites go with them
  // (orphaned records would resurface if a recreated user ever drew the same id).
  userDelete: async (ctx) => {
    const uid = ctx.m[1];
    if (uid === ctx.user.id) return send(ctx.res, 400, { error: 'you cannot delete your own account' });
    try {
      const targetUser = auth.getUser(uid);
      const targetProfiles = Array.isArray(targetUser && targetUser.profiles) ? targetUser.profiles.map((p) => p && p.id).filter(Boolean) : [];
      const r = auth.deleteUser(uid);
      for (const pid of targetProfiles) {
        await fs.promises.rm(avatarFilePath(uid, pid), { force: true }).catch(() => {});
      }
      const prefix = uid + ':';
      store.update('watch', {}, (all) => {
        for (const k of Object.keys(all)) if (k.startsWith(prefix)) delete all[k];
        return all;
      });
      store.update('watchOrphans', {}, (all) => {
        for (const k of Object.keys(all)) if (k.startsWith(prefix)) delete all[k];
        return all;
      });
      store.update('watchlist', {}, (all) => {
        delete all[uid];
        for (const k of Object.keys(all)) if (k.startsWith(prefix)) delete all[k];
        return all;
      });
      store.update('iptvfavs', {}, (all) => { delete all[uid]; return all; });
      store.update('iptvgroups', {}, (all) => { delete all[uid]; return all; });
      store.update('prefs', {}, (all) => {
        for (const k of Object.keys(all)) if (k.startsWith(prefix)) delete all[k];
        return all;
      });
      store.update('traktOutbox', {}, (all) => { delete all[uid]; return all; });
      store.update('watchStats', { users: {} }, (doc) => {
        if (doc && doc.users) delete doc.users[uid];
        return doc;
      });
      store.update('activityHistory', { rows: [] }, (doc) => {
        if (doc && Array.isArray(doc.rows)) {
          doc.rows = doc.rows.filter((row) => row && String(row.userId || '') !== String(uid));
        }
        return doc;
      });
      try {
        dropCookieFile(uid);
        ytGooglePending.delete(uid);
        const curSet = settings.peek();
        if ((curSet.ytCookies && Object.hasOwn(curSet.ytCookies, uid))
            || (curSet.ytGoogleTokens && Object.hasOwn(curSet.ytGoogleTokens, uid))
            || (curSet.ytCookieIssues && Object.hasOwn(curSet.ytCookieIssues, uid))) {
          const ytCookies = { ...(curSet.ytCookies || {}) };
          const ytGoogleTokens = { ...(curSet.ytGoogleTokens || {}) };
          const ytCookieIssues = { ...(curSet.ytCookieIssues || {}) };
          delete ytCookies[uid];
          delete ytGoogleTokens[uid];
          delete ytCookieIssues[uid];
          settings.set({ ytCookies, ytGoogleTokens, ytCookieIssues });
        }
      } catch {}
      for (const [k, row] of activitySessions) { if (row && row.userId === uid) activitySessions.delete(k); }
      for (const [k, row] of presenceSessions) { if (row && row.userId === uid) presenceSessions.delete(k); }
      for (const [k, row] of remoteCommands) { if (row && row.userId === uid) remoteCommands.delete(k); }
      if (trakt.status(uid).linked) trakt.unlink(uid);
      traktSyncRetryAfter.delete(uid);
      send(ctx.res, 200, r);
    } catch (e) { send(ctx.res, e.message === 'user not found' ? 404 : 400, { error: e.message }); }
  },

  // QC poll limit is generous (a TV legitimately polls ~every 2s) — it exists to stop bots
  // sweeping the 6-digit code space for someone else's freshly-approved token.
  qcCreate: async (ctx) => {
    if (throttled(ctx, `qc:${clientIp(ctx)}`, { max: 30, windowMs: 600000, lockMs: 600000 })) return;
    send(ctx.res, 200, auth.qcCreate((await readJson(ctx.req)).deviceName));
  },
  qcPoll: async (ctx) => {
    if (throttled(ctx, `qcpoll:${clientIp(ctx)}`, { max: 120, windowMs: 60000, lockMs: 60000 })) return;
    send(ctx.res, 200, auth.qcPoll(ctx.m[1]));
  },
  qcApprove: async (ctx) => {
    if (throttled(ctx, `qcapprove:${ctx.user.id}`, { max: 10, windowMs: 60000, lockMs: 60000 })) return;
    try { send(ctx.res, 200, auth.qcApprove(ctx.m[1], ctx.user.id)); }
    catch (e) { send(ctx.res, 400, { error: e.message }); }
  },

  stream: async (ctx) => {
    if (!streamScopeOk(ctx, ctx.m[1])) return send(ctx.res, 401, { error: 'token not valid for this stream' });
    const vf = mounts.get(ctx.m[1]);
    if (!vf) return send(ctx.res, 404, { error: 'mount not found' });
    if (!mountAccessOk(ctx, vf)) return send(ctx.res, 404, { error: 'mount not found' });
    if (!vf.streamable) return send(ctx.res, 409, { error: 'mount is not streamable', tags: vf.tags });
    const _now = Date.now();
    vf._touched = _now;
    // A pause stops the player from reading. The old 2 minute idle kill dropped
    // the pipe, the desktop app treated that as the end, and the movie started
    // again by itself. A gone viewer is still released by the mount sweep.
    try {
      ctx.req.setTimeout(0);
      ctx.res.setTimeout(0);
      if (ctx.req.socket) ctx.req.socket.setTimeout(0);
    } catch {}
    const total = vf.size;
    let start = 0, end = total;
    let code = 200;
    const headers = { 'content-type': videoMime(vf.name), 'accept-ranges': 'bytes', 'cache-control': 'no-store' };
    const range = ctx.req.headers.range && /bytes=(\d*)-(\d*)/.exec(ctx.req.headers.range);
    if (range) {
      if (range[1] !== '') {
        start = parseInt(range[1], 10);
        if (range[2] !== '') end = parseInt(range[2], 10) + 1;
      } else if (range[2] !== '') {
        start = Math.max(0, total - parseInt(range[2], 10)); end = total;
      }
      if (start >= total || start >= end) return send(ctx.res, 416, '', { 'content-range': `bytes */${total}` });
      end = Math.min(end, total);
      code = 206;
      headers['content-range'] = `bytes ${start}-${end - 1}/${total}`;
    }
    headers['content-length'] = String(end - start);
    ctx.res.writeHead(code, headers);
    if (ctx.req.method === 'HEAD') return ctx.res.end();
    const readController = new AbortController();
    const readSignal = readController.signal;
    let completedRead = false;
    let gaveWay = false; // a read-ahead reader that yielded its line to a viewer (expected cut)
    const requestedPriority = String(ctx.url.searchParams.get('priority') || '').toLowerCase();
    const explicitPriority = requestedPriority === 'read-ahead' ? 'readAhead' : requestedPriority;
    const highWaterEnd = Number(vf._streamHighWaterEnd || 0);
    const partSlack = Number(vf.partSize || 0) * Math.max(2, Math.min(8, Number(vf.readAhead || 4)));
    const sequentialSlack = Math.max(2 * 1024 * 1024, partSlack || 0);
    const sequentialRange = start > 0
      && highWaterEnd > 0
      && start >= Math.max(0, highWaterEnd - sequentialSlack)
      && start <= highWaterEnd + sequentialSlack;
    const readPriority = ['background', 'readAhead', 'health'].includes(explicitPriority)
      ? explicitPriority
      : (start === 0 ? 'startup' : (sequentialRange ? 'playback' : 'seek'));
    const playerRead = !['background', 'readAhead', 'health'].includes(readPriority);
    if (playerRead) beginMountPlayerRead(vf, _now);
    const abortRead = () => {
      if (!readSignal.aborted) readController.abort();
      // Only a real player seek/interrupt should cancel the shared mount's read-ahead. A closing
      // read-ahead / warm-ahead / background / health connection must NOT bump the shared
      // readAheadEpoch — that strands a paused→resumed player (whose live read captured the old
      // epoch) with no prefetch until it seeks. This was the "pause a few seconds → stuck on
      // resume unless I rewind" bug.
      if (!['readAhead', 'background', 'health'].includes(readPriority)
          && vf && typeof vf.cancelReadAhead === 'function') {
        vf.cancelReadAhead();
      }
    };
    const stopReqRead = () => {
      if (!ctx.req.complete) abortRead();
    };
    const stopResRead = () => {
      if (!completedRead && !ctx.res.writableEnded) abortRead();
    };
    ctx.req.once('close', stopReqRead);
    ctx.res.once('close', stopResRead);
    const suReadT0 = STARTUP_TRACE ? Date.now() : 0;
    let suFirstChunk = STARTUP_TRACE;
    let sentBytes = 0;
    try {
      const subTap = mountSubtitleTap(vf);
      for await (const chunk of vf.read(start, end, { priority: readPriority, signal: readSignal })) {
        if (subTap) subTap.feed(start + sentBytes, chunk);
        sentBytes += chunk.length;
        if (playerRead) vf._lastServedEnd = start + sentBytes; // where a byte check should look
        if (suFirstChunk) {
          suFirstChunk = false;
          if (vf._su && (readPriority === 'startup' || readPriority === 'seek')) {
            const tail = start > (Number(vf._su.size) || 0) * 0.5;
            const key = tail ? '_suTailLogged' : '_suHeadLogged';
            if (!vf._su[key]) { vf._su[key] = true; logStartupTrace(vf, 'stream', { ttfbMs: Date.now() - suReadT0, offset: start }); }
          }
        }
        if (readSignal.aborted || ctx.res.destroyed) break;
        if (!ctx.res.write(chunk)) await new Promise((resolve) => {
          const done = () => {
            ctx.res.off('drain', done);
            ctx.res.off('close', done);
            resolve();
          };
          ctx.res.once('drain', done);
          ctx.res.once('close', done);
        });
        if (readSignal.aborted || ctx.res.destroyed) break;
      }
      completedRead = !readSignal.aborted && !ctx.res.destroyed && sentBytes >= end - start;
      // Ignore small startup tail-index peeks (Cues/moov at >85% of file) so _streamHighWaterEnd
      // does not permanently latch to vf.size and misclassify every later sequential Range as 'seek'.
      const isTailPeek = vf.size > 32 * 1024 * 1024 && start > vf.size * 0.85 && (end - start) < 16 * 1024 * 1024;
      if (completedRead && !isTailPeek) vf._streamHighWaterEnd = Math.max(Number(vf._streamHighWaterEnd || 0), end);
    } catch (e) {
      if (!readSignal.aborted) {
        // A read-ahead reader (the device pre-cache) gives way when a viewer of the same file needs
        // the line (VFS _yieldReadAhead), so its body ends short. That cut is expected: no error
        // line, no playback note.
        if (readPriority === 'readAhead' && e && e.code === 'ABORT_ERR') {
          gaveWay = true;
          debug.log('stream', `read-ahead reader of ${vf.id} gave way to a viewer after ${sentBytes} bytes`);
        } else {
          console.error(`[stream ${vf.id}]`, e.message);
          story.noteMount(vf.id, e.message);
        }
      }
    } finally {
      ctx.req.off('close', stopReqRead);
      ctx.res.off('close', stopResRead);
      if (playerRead) endMountPlayerRead(vf);
    }
    if (readSignal.aborted) {
      try { if (!ctx.res.destroyed) ctx.res.destroy(); } catch {}
      return;
    }
    // Ending a body short of its Content-Length leaves the socket open and ExoPlayer waits out its
    // 30s read timeout for bytes that will never come. Drop the connection so it reopens at once.
    if (sentBytes < end - start) {
      if (!gaveWay) console.error(`[stream ${vf.id}] sent ${sentBytes} of ${end - start} bytes; closing so the player reopens`);
      try { if (!ctx.res.destroyed) ctx.res.destroy(); } catch {}
      return;
    }
    if (!ctx.res.destroyed && !ctx.res.writableEnded) ctx.res.end();
  },

  // RECONNECT-resume forward-skip helper: return the next video keyframe AT-OR-AFTER `at` so the client
  // can re-mount there — resuming slightly FORWARD instead of rewinding to the keyframe before the drop
  // (the ~1s+ backward jump). The fragmented remux/transcode output is unseekable, so forward is the
  // only reliable way to avoid a backward replay. Stream-tier auth, same scope as /api/remux. ONLY the
  // reconnect path calls it, so the ~1-2s probe never touches a user seek. Fails safe: returns `at`.
  keyframe: async (ctx) => {
    if (!streamScopeOk(ctx, ctx.m[1])) return send(ctx.res, 401, { error: 'token not valid for this stream' });
    const vf = mounts.get(ctx.m[1]);
    if (!vf) return send(ctx.res, 404, { error: 'mount not found' });
    if (!mountAccessOk(ctx, vf)) return send(ctx.res, 404, { error: 'mount not found' });
    const at = parseFloat(ctx.url.searchParams.get('at') || '0') || 0;
    if (!(at > 0) || !detectFfprobe()) return send(ctx.res, 200, { k: Math.max(0, at) });
    // `before=1`: where a copy-remux asked to start at `at` REALLY starts — the keyframe at-or-before
    // it. The player then requests the remux from THAT second and its clock, progress, and captions
    // agree with the picture (a 0:00 == `at` assumption showed every caption up to one GOP early).
    // One demuxer seek + one packet, so a user seek can afford it; keyframes never move for a mount,
    // so each answer is kept per (mount, second) and a repeat ask or a stacked ask shares one probe.
    if (ctx.url.searchParams.get('before') === '1') {
      vf._kfBefore = vf._kfBefore || new Map();
      const key = Math.round(at * 1000);
      let job = vf._kfBefore.get(key);
      if (!job) {
        const selfUrl = localMediaInput(vf) || `http://127.0.0.1:${server.address().port}/api/stream/${vf.id}?t=${auth.streamToken(ctx.claims.uid, vf.id)}`;
        job = ffprobeKeyframeAtOrBefore(selfUrl, at).catch(() => null);
        vf._kfBefore.set(key, job);
        job.then((k) => { if (!(Number.isFinite(k) && k >= 0)) vf._kfBefore.delete(key); }); // a miss may retry
        if (vf._kfBefore.size > 400) vf._kfBefore.delete(vf._kfBefore.keys().next().value);
      }
      const k = await job;
      return send(ctx.res, 200, { k: Number.isFinite(k) && k >= 0 && k <= at + 0.01 ? Math.min(at, k) : at, exact: Number.isFinite(k) && k >= 0 });
    }
    // One ffprobe at a time per mount. A stacked reconnect probe is a second /api/stream
    // reader on top of the remux that just dropped — that is what froze the house.
    // A second stall must wait for the probe already running. Answering with the
    // raw clock made ffmpeg start at the piece just before the drop (~1s hop).
    if (vf._keyframeInflight) {
      const shared = await vf._keyframeInflight.catch(() => at);
      return send(ctx.res, 200, { k: Math.max(at, Number(shared) || at) });
    }
    const selfUrl = localMediaInput(vf) || `http://127.0.0.1:${server.address().port}/api/stream/${vf.id}?t=${auth.streamToken(ctx.claims.uid, vf.id)}`;
    let k = at;
    const job = ffprobeKeyframeAtOrAfter(selfUrl, at).catch(() => at);
    vf._keyframeInflight = job;
    try { k = await job; }
    finally { if (vf._keyframeInflight === job) vf._keyframeInflight = null; }
    send(ctx.res, 200, { k: Math.max(at, Number(k) || at) });
  },

  remux: async (ctx) => {
    if (!streamScopeOk(ctx, ctx.m[1])) return send(ctx.res, 401, { error: 'token not valid for this stream' });
    const vf = mounts.get(ctx.m[1]);
    if (!vf) return send(ctx.res, 404, { error: 'mount not found' });
    if (!mountAccessOk(ctx, vf)) return send(ctx.res, 404, { error: 'mount not found' });
    if (!vf.streamable) return send(ctx.res, 409, { error: 'mount is not streamable', tags: vf.tags });
    if (!detectFfmpeg()) return send(ctx.res, 503, { error: 'ffmpeg not available on this server' });
    vf._touched = Date.now();
    // Streaming pipe: the output is client-PACED (ExoPlayer stops reading when its buffer fills, for
    // up to the buffer duration), so ffmpeg blocks on stdout and this response socket goes idle. The
    // default 30s socket idle timeout (server.timeout, index.js) then destroyed it mid-playback,
    // forcing a re-mount — one driver of the periodic ~1s backward jump. Disable the idle timer here
    // (/api/stream does the same with a 120s bump); ctx.req 'close' below still reaps ffmpeg on a
    // real disconnect, and the mount sweep reaps a zombie.
    try { ctx.res.setTimeout(0); if (ctx.res.socket) ctx.res.socket.setTimeout(0); } catch {}
    const startSeconds = parseFloat(ctx.url.searchParams.get('start') || '0') || 0;
    const audioTrack = requestedAudioTrack(ctx, vf);
    const selfUrl = localMediaInput(vf) || `http://127.0.0.1:${server.address().port}/api/stream/${vf.id}?t=${auth.streamToken(ctx.claims.uid, vf.id)}`;
    // Audio decides itself: most browsers can't decode DDP/AC3/DTS, so a pure copy-remux of
    // most releases error'd the <video> and fell to a FULL transcode ("codec not supported"
    // on every movie). The codec (cached probe) is weighed against the CLIENT's declared
    // hardware: a device that decodes it natively gets a bit-exact copy (true direct audio);
    // anything else gets a cheap AAC pass — video is always copied either way. A background
    // probe upgrades the unknown-codec guess for seek-restarts.
    const aud = (vf._tracks && vf._tracks.audio && vf._tracks.audio[audioTrack]) || (audioTrack === 0 ? audioHintFromName(vf._releaseName || vf.name) : undefined);
    const forceAudioSafe = ctx.url.searchParams.get('audioSafe') === '1';
    // A native player that could not play the copied audio asks for AAC outright. It stays 5.1.
    const forceAudioAac = ctx.url.searchParams.get('audioAac') === '1';
    const transcodeAudio = forceAudioSafe || forceAudioAac || !audioCopyOk(aud, vf._caps);
    if (!vf._tracks && !vf._tracksProbe && detectFfprobe() && !vf._probing && !probeFailedRecently(vf)) {
      let doneProbe;
      vf._tracksProbe = new Promise((res, rej) => { doneProbe = { res, rej }; });
      vf._tracksProbe.catch(() => {});
      if (!vf._tracks && detectFfprobe() && !vf._probing && !probeFailedRecently(vf)) {
        vf._probing = true;
        probeTracks(selfUrl).then((t) => {
          rememberProbe(probeCacheKey(vf.name, vf.size), t);
          vf._tracks = { available: true, ...t, releaseSubs: publicReleaseSubs(vf) }; noteRuntimeCheck(vf);
        }).catch(() => { vf._probeFailedAt = Date.now(); }).finally(() => {
          vf._probing = false;
          vf._tracksProbe = null;
          if (vf._tracks) doneProbe.res(vf._tracks);
          else doneProbe.rej(new Error('track probe failed'));
        });
      }
    }
    const ff = spawnRemux(selfUrl, { startSeconds, audioTrack, transcodeAudio, safeStereo: forceAudioSafe });
    attachMountFfmpegPipe(vf, ff, ctx.claims && ctx.claims.uid);
    if (STARTUP_TRACE) {
      // Measure the ffmpeg restart cost for BOTH the initial play (startSeconds 0, once) and every
      // seek/resume (startSeconds > 0 re-spawns ffmpeg at -ss): spawn → first output byte, which
      // includes fetching the seek-target region from usenet. This is what makes skipping/resuming
      // in 4K slow, the same way the mount made the first start slow.
      const suSpawnT0 = Date.now();
      const isSeek = startSeconds > 0;
      const audio = transcodeAudio ? 'reencode' : 'copy';
      ff.stdout.once('data', () => {
        const probeMs = Date.now() - suSpawnT0;
        if (isSeek) logStartupTrace(vf, 'seek', { remuxProbeMs: probeMs, audio, seekSec: startSeconds });
        else if (vf._su && !vf._su._suRemuxLogged) {
          vf._su._suRemuxLogged = true;
          logStartupTrace(vf, 'remux', { remuxProbeMs: probeMs, audio });
        }
      });
    }
    const audioMode = forceAudioSafe ? 'stereo-aac' : (transcodeAudio ? 'aac' : 'copy');
    debug.log('play', `remux mount=${vf.id} start=${Math.round(startSeconds)}s track=${audioTrack} codec=${(aud && aud.codec) || '?'} ch=${(aud && aud.channels) || '?'} audio=${audioMode}`);
    ctx.res.writeHead(200, { 'content-type': 'video/mp4', 'cache-control': 'no-store' });
    // A spawn-level error ('error' event) is FATAL to the process if unhandled — never omit this.
    ff.on('error', (e) => { debug.fail('remux', `${vf.id} could not start ffmpeg: ${e.message}`); try { ctx.res.destroy(); } catch {} });
    ff.stdout.pipe(ctx.res);
    let err = '';
    ff.stderr.on('data', (d) => { err = (err + d).slice(-4000); }); // keep the TAIL: the reason is the last line
    // A response that closes while ffmpeg still runs: the viewer left (Back, a seek) or the link was
    // cut (a proxy that drops an idle connection during a long pause). The kill below gives no exit
    // code, so nothing else would say it. Idle = seconds since the viewer last took bytes.
    let sentBytes = 0;
    let lastSentAt = Date.now();
    let ffDone = false;
    ff.stdout.on('data', (c) => { sentBytes += c.length; lastSentAt = Date.now(); });
    ff.on('close', (codeNum) => {
      ffDone = true;
      if (codeNum && !ctx.res.writableEnded) {
        noteFfmpegDeath('remux', vf, codeNum, err, { startSeconds, audio: audioMode });
        try { ctx.res.destroy(); } catch {}
        return;
      }
      ctx.res.end();
    });
    ctx.res.once('close', () => {
      if (ffDone) return;
      const dur = vf._tracks && Number(vf._tracks.duration) > 0 ? Number(vf._tracks.duration) : 0;
      const perSec = dur && vf.size ? vf.size / dur : 0;
      const at = perSec ? `~${Math.round(startSeconds + sentBytes / perSec)}s` : `${Math.round(startSeconds)}s+`;
      const line = `remux viewer left at ${at} after ${Math.round((Date.now() - lastSentAt) / 1000)}s idle (${(sentBytes / 1048576).toFixed(1)} MB sent from ${Math.round(startSeconds)}s) — "${String(vf.name || '').slice(0, 80)}"`;
      debug.log('remux', `${vf.id} ${line}`);
      story.noteMount(vf.id, line);
    });
    ctx.req.on('close', () => ff.kill('SIGKILL'));
  },

  // Full transcode (the codec wall): H.264+AAC ladder for clients that can't decode the
  // source. HDR sources are tone-mapped. Heaviest path — used only when remux can't play.
  transcode: async (ctx) => {
    if (!streamScopeOk(ctx, ctx.m[1])) return send(ctx.res, 401, { error: 'token not valid for this stream' });
    const vf = mounts.get(ctx.m[1]);
    if (!vf) return send(ctx.res, 404, { error: 'mount not found' });
    if (!mountAccessOk(ctx, vf)) return send(ctx.res, 404, { error: 'mount not found' });
    if (!videoTranscodeEnabled()) {
      return send(ctx.res, 403, { error: 'video transcoding is disabled on this server; Direct Play and audio remux remain available' });
    }
    // Per-user cap, transcoder half (CLAUDE.md: caps enforced at source first, transcoder second).
    // Default policy allows transcoding; only an explicit admin opt-out blocks it.
    if (ctx.user && ctx.user.policy && ctx.user.policy.allowTranscode === false) {
      return send(ctx.res, 403, { error: 'transcoding is disabled for this account' });
    }
    if (!vf.streamable) return send(ctx.res, 409, { error: 'mount is not streamable', tags: vf.tags });
    if (!detectEncoder()) return send(ctx.res, 503, { error: 'no H.264 encoder available on this server' });
    const is4kMount = /\b(2160p|4k|uhd)\b/i.test(`${vf.name || ''} ${vf._releaseName || ''}`)
      || ((vf._tracks && vf._tracks.video && vf._tracks.video[0])
        && ((vf._tracks.video[0].height || 0) >= 1600 || (vf._tracks.video[0].width || 0) >= 3200));
    if (is4kMount && !canTranscode4k()) {
      return send(ctx.res, 403, { error: '4K transcode needs a GPU encoder on this server' });
    }
    if (!tryAcquireVideoTranscodeSlot()) {
      return send(ctx.res, 503, { error: 'Server transcode limit reached; try Direct Play or lower quality' });
    }
    vf._touched = Date.now();
    // Same idle-timeout disable as /api/remux — a client-paced transcode pipe must not inherit the
    // default 30s socket idle timeout, which killed it mid-buffer and forced a re-mount.
    try { ctx.res.setTimeout(0); if (ctx.res.socket) ctx.res.socket.setTimeout(0); } catch {}
    const startSeconds = parseFloat(ctx.url.searchParams.get('start') || '0') || 0;
    const audioTrack = requestedAudioTrack(ctx, vf);
    // Same as /api/remux: a plain browser <video> sends audioSafe=1 → downmix to stereo AAC so a 5.1
    // source isn't played silent. Native ExoPlayer omits it and keeps 5.1.
    const forceAudioSafe = ctx.url.searchParams.get('audioSafe') === '1';
    const height = parseInt(ctx.url.searchParams.get('height') || '1080', 10);
    const hdr = (vf._tracks && vf._tracks.video && vf._tracks.video[0] && vf._tracks.video[0].hdr) || false;
    const selfUrl = localMediaInput(vf) || `http://127.0.0.1:${server.address().port}/api/stream/${vf.id}?t=${auth.streamToken(ctx.claims.uid, vf.id)}`;
    let ff;
    try {
      ff = spawnTranscode(selfUrl, { startSeconds, audioTrack, height: LADDER[height] ? height : 1080, hdr, safeStereo: forceAudioSafe });
    } catch (e) {
      releaseVideoTranscodeSlot();
      return send(ctx.res, 503, { error: e.message || 'failed to start transcoder' });
    }
    trackVideoTranscodeProcess(ff);
    attachMountFfmpegPipe(vf, ff, ctx.claims && ctx.claims.uid);
    const audioMode = forceAudioSafe ? 'stereo-aac' : 'aac';
    debug.log('play', `transcode mount=${vf.id} start=${Math.round(startSeconds)}s track=${audioTrack} height=${LADDER[height] ? height : 1080} hdr=${!!hdr} audio=${audioMode}`);
    ctx.res.writeHead(200, { 'content-type': 'video/mp4', 'cache-control': 'no-store' });
    ff.on('error', (e) => { debug.fail('transcode', `${vf.id} could not start ffmpeg: ${e.message}`); try { ctx.res.destroy(); } catch {} });
    ff.stdout.pipe(ctx.res);
    let err = '';
    ff.stderr.on('data', (d) => { err = (err + d).slice(-4000); }); // keep the TAIL: the reason is the last line
    ff.on('close', (codeNum) => {
      if (codeNum && !ctx.res.writableEnded) noteFfmpegDeath('transcode', vf, codeNum, err, { startSeconds, audio: audioMode });
      ctx.res.end();
    });
    ctx.req.on('close', () => ff.kill('SIGKILL'));
  },

  // HLS output variant (Cast Phase 2, feature-flagged). AirPlay prefers m3u8 and a Custom Web
  // Receiver's Shaka/MPL player can pull it adaptively. Same source-fit copy-remux as /api/remux,
  // but packaged as a VOD HLS playlist (fMP4 segments) written to a temp dir and served over HTTP:
  //   GET /api/hls/<mount>            → the media playlist (segment URIs rewritten to tokened routes)
  //   GET /api/hls/<mount>/<file>     → an init.mp4 / seg*.m4s segment from that session's dir
  // Gated behind hlsEnabled(); when off it 404s so the default ladder is untouched. Stream-tier auth
  // + scope + CORS are identical to the other media routes.
  hls: async (ctx) => {
    // HLS is now a first-class, stream-tier-authed output (not just the opt-in Cast/AirPlay experiment):
    // it is the ONLY way iOS Safari can play a server-processed source, since Safari's <video> refuses the
    // non-rangeable 200 remux/transcode pipe. Only iOS clients request it (via hlsUrl), it needs a valid
    // per-mount stream token, is capped at 4 concurrent windows/mount, and its temp dir is cleaned — so
    // serving it on demand is safe and the locked direct→remux→transcode ladder stays untouched for
    // everyone else. (hlsEnabled() remains the admin/Cast toggle but no longer gates this playback path.)
    if (!streamScopeOk(ctx, ctx.m[1])) return send(ctx.res, 401, { error: 'token not valid for this stream' });
    const vf = mounts.get(ctx.m[1]);
    if (!vf) return send(ctx.res, 404, { error: 'mount not found' });
    if (!mountAccessOk(ctx, vf)) return send(ctx.res, 404, { error: 'mount not found' });
    if (!vf.streamable) return send(ctx.res, 409, { error: 'mount is not streamable', tags: vf.tags });
    if (!detectFfmpeg()) return send(ctx.res, 503, { error: 'ffmpeg not available on this server' });
    vf._touched = Date.now();
    const fsp = fs.promises;
    const os2 = require('os');
    const startSeconds = parseFloat(ctx.url.searchParams.get('start') || '0') || 0;
    const audioTrack = requestedAudioTrack(ctx, vf);
    let fileReq = ctx.m[3] ? String(ctx.m[3]) : '';
    // master.m3u8 is the Jellyfin play link. Keep every piece from the resume
    // point. A short rolling list that then ends was only the last few seconds
    // of the file, so the phone sat on a black picture at 0:00.
    const jellyfinPlaylist = fileReq === 'master.m3u8' || ctx.url.searchParams.get('vod') === '1';
    if (fileReq === 'master.m3u8') fileReq = '';
    // Roku's native HLS player drops muxed audio inside fMP4 segments (audio="none"),
    // so Roku requests fmt=ts to get MPEG-TS HLS segments with stereo AAC-LC audio.
    const tsSegments = ctx.url.searchParams.get('fmt') === 'ts';
    const segExt = tsSegments ? 'ts' : 'm4s';
    const segMatchRe = tsSegments ? /seg\d+\.ts/g : /seg\d+\.m4s/g;
    const segTestRe = tsSegments ? /seg\d+\.ts/ : /seg\d+\.m4s/;
    const explicitTranscode = (!jellyfinPlaylist || tsSegments) && ctx.url.searchParams.get('transcode') === '1';
    // Native Apple AVPlayer (iOS / tvOS) requests vcopy=1 to keep full 4K HEVC/HDR/DV video copy
    // inside an event HLS playlist (segments kept for backward seeking) without Jellyfin's 720p re-encode.
    const appleCopyVod = !tsSegments && !jellyfinPlaylist && !explicitTranscode && ctx.url.searchParams.get('vcopy') === '1';
    const reqHeight = parseInt(ctx.url.searchParams.get('height') || '1080', 10) || 1080;
    const height = LADDER[reqHeight] ? reqHeight : 1080;
    const sessionStart = startSeconds;
    const askedDur = Math.min(10 * 3600, Math.max(0, parseFloat(ctx.url.searchParams.get('dur') || '') || 0));
    const probedDur = vf._tracks && Number(vf._tracks.duration) > 0 ? Math.min(10 * 3600, Number(vf._tracks.duration)) : 0;
    const knownDur = Math.max(askedDur, probedDur);
    // One millisecond value for the session key AND the rewritten segment query, so a list and its
    // segments meet the same session. A floored key let two starts inside one second share a window
    // that began up to a second early (SUBG-1). sessionStart itself still goes to ffmpeg unchanged.
    const startKey = Math.round(sessionStart * 1000) / 1000;
    const is4kHls = /\b(2160p|4k|uhd)\b/i.test(`${vf.name || ''} ${vf._releaseName || ''}`)
      || ((vf._tracks && vf._tracks.video && vf._tracks.video[0])
        && ((vf._tracks.video[0].height || 0) >= 1600 || (vf._tracks.video[0].width || 0) >= 3200));
    const userAllowsTranscode = !(ctx.user && ctx.user.policy && ctx.user.policy.allowTranscode === false);
    const copyKey = `${startKey}:${audioTrack}:${jellyfinPlaylist ? 'vod' : 'roll'}${tsSegments ? ':ts' : ''}`;
    // Auto-transcode video on MPEG-TS HLS when the source codec (e.g. XviD/MPEG-4, VC-1, VP9, AV1,
    // MPEG-2, Hi10P 10-bit H.264, or HEVC on an H.264-only device) cannot be stream-copied into Roku
    // MPEG-TS — avoiding a 20s stall on Candidate 0 before falling back. Never bifurcate an already-open
    // copy session mid-stream.
    const autoPromotedTs = !explicitTranscode && tsSegments && !fileReq
      && !(vf._hls && vf._hls.has(copyKey))
      && tsVideoCopyUnsafe(vf._tracks && vf._tracks.video && vf._tracks.video[0], `${vf._releaseName || ''} ${vf.name || ''}`, vf._caps || {})
      && videoTranscodeEnabled() && userAllowsTranscode && (!is4kHls || canTranscode4k()) && !!detectEncoder();
    const transcodeVideo = explicitTranscode || autoPromotedTs;
    if (transcodeVideo) {
      if (!videoTranscodeEnabled()) {
        story.noteMount(vf.id, 'hls refused — video transcoding is disabled on this server');
        return send(ctx.res, 403, { error: 'video transcoding is disabled on this server; Direct Play and audio remux remain available' });
      }
      if (!userAllowsTranscode) {
        story.noteMount(vf.id, 'hls refused — transcoding is disabled for this account');
        return send(ctx.res, 403, { error: 'transcoding is disabled for this account' });
      }
      if (is4kHls && !canTranscode4k()) {
        story.noteMount(vf.id, 'hls refused — 4K transcode needs a GPU encoder on this server');
        return send(ctx.res, 403, { error: '4K transcode needs a GPU encoder on this server' });
      }
      if (!detectEncoder()) {
        story.noteMount(vf.id, 'hls refused — no H.264 encoder available');
        return send(ctx.res, 503, { error: 'no H.264 encoder available' });
      }
    }

    // Per-mount HLS sessions, keyed by (start,audio,variant) so a seek or quality change spins up its own window.
    vf._hls = vf._hls || new Map();
    const variantKey = jellyfinPlaylist ? (transcodeVideo ? `vod-tc${height}` : 'vod') : (transcodeVideo ? `tc${height}` : 'roll');
    const key = `${startKey}:${audioTrack}:${variantKey}${tsSegments ? ':ts' : ''}${appleCopyVod ? ':vcopy' : ''}`;

    // --- segment / init request: serve the file from the session dir with Range + CORS.
    if (fileReq) {
      // Only ever serve the playlist/init/segment filenames this route produces — never traverse.
      if (!/^(init\.mp4|padinit\.mp4|pad\.m4s|seg\d{1,6}\.(?:m4s|ts)|index\.m3u8)$/.test(fileReq)) {
        return send(ctx.res, 404, { error: 'not found' });
      }
      const sess = vf._hls.get(key);
      if (!sess) return send(ctx.res, 404, { error: 'no active HLS session' });
      sess.lastAccess = Date.now();
      let full = path.join(sess.dir, fileReq);
      if ((fileReq === 'pad.m4s' || fileReq === 'padinit.mp4') && !fs.existsSync(full)) {
        full = path.join(require('os').tmpdir(), 'triboon-hls-pad', fileReq);
      }
      if (!full.startsWith(sess.dir) && !full.includes(`${path.sep}triboon-hls-pad${path.sep}`)) {
        return send(ctx.res, 403, { error: 'forbidden' });
      }
      let stat;
      try { stat = await fsp.stat(full); } catch { stat = null; }
      if ((!stat || !stat.size) && sess.hold && /^seg(\d+)\.(?:m4s|ts)$/.test(fileReq)) {
        stat = await ensureHlsSegment(sess, parseInt(fileReq.slice(3), 10), ctx.req);
        if (ctx.req.destroyed || ctx.req.aborted) return;
      }
      if (!stat || !stat.size) {
        if (/^seg\d+\.(?:m4s|ts)$/.test(fileReq)) {
          debug.fail('hls', `${vf.id} segment 404 ${fileReq} (exited=${sess.exited} code=${sess.exitCode})`);
          story.noteMount(vf.id, `hls segment 404 ${fileReq}${sess.exited ? ` (ffmpeg exit ${sess.exitCode})` : ''}`);
        }
        return send(ctx.res, 404, { error: 'segment not found' });
      }
      const type = fileReq.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl'
        : (fileReq.endsWith('.ts') ? 'video/mp2t' : (fileReq.endsWith('.mp4') ? 'video/mp4' : 'video/iso.segment'));
      const total = stat.size;
      let start = 0, end = total, code = 200;
      const headers = { 'content-type': type, 'accept-ranges': 'bytes', 'cache-control': 'no-store' };
      const range = ctx.req.headers.range && /bytes=(\d*)-(\d*)/.exec(ctx.req.headers.range);
      if (range) {
        if (range[1] !== '') { start = parseInt(range[1], 10); if (range[2] !== '') end = parseInt(range[2], 10) + 1; }
        else if (range[2] !== '') { start = Math.max(0, total - parseInt(range[2], 10)); }
        if (start >= total || start >= end) return send(ctx.res, 416, '', { 'content-range': `bytes */${total}` });
        end = Math.min(end, total); code = 206;
        headers['content-range'] = `bytes ${start}-${end - 1}/${total}`;
      }
      headers['content-length'] = String(end - start);
      ctx.res.writeHead(code, headers);
      if (ctx.req.method === 'HEAD') return ctx.res.end();
      const rs = fs.createReadStream(full, { start, end: end - 1 });
      rs.on('error', () => { try { ctx.res.destroy(); } catch {} });
      ctx.res.once('close', () => { if (!rs.destroyed) rs.destroy(); });
      return rs.pipe(ctx.res);
    }

    // --- playlist request: (re)start ffmpeg for this window, wait for the playlist, serve it.
    let sess = vf._hls.get(key);
    if (!sess) {
      const dir = await fsp.mkdtemp(path.join(os2.tmpdir(), 'triboon-hls-'));
      // Re-check after awaiting mkdtemp: concurrent startup requests must reuse the first HLS
      // session instead of spawning an orphaned ffmpeg process and leaking temp dirs.
      const raced = vf._hls.get(key);
      if (raced) {
        fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
        sess = raced;
      } else {
        const aud = (vf._tracks && vf._tracks.audio && vf._tracks.audio[audioTrack]) || (audioTrack === 0 ? audioHintFromName(vf._releaseName || vf.name) : undefined);
        // Same as /api/remux: iOS sends audioSafe=1 to FORCE stereo-AAC (Safari can't decode AC3/EAC3 in a
        // local <video>, even inside HLS — its canPlayType over-reports Dolby for AirPlay/passthrough only).
        const forceAudioSafe = ctx.url.searchParams.get('audioSafe') === '1';
        const transcodeAudio = forceAudioSafe || !audioCopyOk(aud, vf._caps);
        const selfUrl = localMediaInput(vf) || `http://127.0.0.1:${server.address().port}/api/stream/${vf.id}?t=${auth.streamToken(ctx.claims.uid, vf.id)}`;
        const vid = vf._tracks && vf._tracks.video && vf._tracks.video[0];
        const hdr = !!(transcodeVideo && (
          /\b(hdr|hdr10|dv|dovi|dolby\.?vision|hlg|bt2020|10bit)\b/i.test(String(vf._releaseName || vf.name || ''))
          || (vid && (vid.hdr || (vid.rangeType && vid.rangeType !== 'SDR') || /smpte2084|arib-std-b67|bt2020/i.test(String(vid.colorTransfer || vid.colorPrimaries || ''))))
        ));
        const allowVideoEncode = !appleCopyVod && videoTranscodeEnabled() && !(ctx.user && ctx.user.policy && ctx.user.policy.allowTranscode === false);
        const holdSegs = jellyfinPlaylist || appleCopyVod;
        const hlsWillEncodeVideo = transcodeVideo || (jellyfinPlaylist && !tsSegments && allowVideoEncode);
        let acquiredHlsSlot = false;
        if (hlsWillEncodeVideo) {
          if (!tryAcquireVideoTranscodeSlot()) {
            fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
            story.noteMount(vf.id, 'hls refused — server transcode limit reached');
            return send(ctx.res, 503, { error: 'Server transcode limit reached; try Direct Play or lower quality' });
          }
          acquiredHlsSlot = true;
        }
        let ff;
        // 2 s segments keep time-to-first-frame down (Safari can start after the first segment).
        // Jellyfin keeps the pieces (holdSegments) so a resume seek still has the start of the list.
        // Apple native AVPlayer (vcopy=1) also keeps event segments with -c:v copy and 5.1 surround unless audioSafe=1.
        try { ff = spawnHls(selfUrl, { startSeconds: sessionStart, audioTrack, transcodeAudio, transcodeVideo, height, hdr, safeStereo: forceAudioSafe, outDir: dir, segmentTime: 2, holdSegments: holdSegs, allowVideoEncode, segmentType: tsSegments ? 'mpegts' : 'fmp4' }); }
        catch (e) { if (acquiredHlsSlot) releaseVideoTranscodeSlot(); fsp.rm(dir, { recursive: true, force: true }).catch(() => {}); story.noteMount(vf.id, `hls spawn failed — ${e.message}`); return send(ctx.res, 503, { error: e.message }); }
        const releaseHlsSlot = acquiredHlsSlot ? trackVideoTranscodeProcess(ff) : null;
        story.noteMount(vf.id, `hls start fmt=${tsSegments ? 'ts' : 'fmp4'} mode=${transcodeVideo ? `transcode(${height}p${autoPromotedTs ? ',auto' : ''})` : (appleCopyVod ? 'vcopy' : 'copy')} audio=${transcodeAudio ? (forceAudioSafe ? 'stereo-aac' : '5.1-aac') : 'copy'} start=${Math.round(sessionStart)}s`);
        sess = {
          dir, ff, vf, uid: ctx.claims && ctx.claims.uid, createdAt: Date.now(), hold: jellyfinPlaylist, tsSegments, input: selfUrl,
          audioTrack, transcodeAudio, transcodeVideo, height, hdr, allowVideoEncode, segmentTime: 2, sessionStart, encodeAt: 0,
          duration: knownDur, exited: false, exitCode: null, closed: false, releaseSlot: releaseHlsSlot,
        };
        let err = '';
        ff.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
        ff.on('error', (e) => {
          sess.exited = true;
          sess.exitCode = 1;
          debug.fail('hls', `${vf.id} could not start ffmpeg: ${e.message}`);
          if (!sess.list && vf._hls && vf._hls.get(key) === sess) {
            vf._hls.delete(key);
            fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
          }
        });
        ff.on('close', (codeNum) => {
          sess.exited = true;
          sess.exitCode = codeNum == null ? 0 : codeNum;
          if (codeNum) noteFfmpegDeath('hls', vf, codeNum, err, { startSeconds: sessionStart, audio: transcodeAudio ? 'stereo-aac' : 'copy' });
          if (codeNum && !sess.list && vf._hls && vf._hls.get(key) === sess) {
            vf._hls.delete(key);
            fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
          }
        });
        vf._hls.set(key, sess);
        // Cap concurrent HLS windows per mount. Drop the one nobody has pulled from the
        // longest; the oldest by birth may be the one still playing.
        if (vf._hls.size > 4) {
          const idle = [...vf._hls.entries()]
            .filter(([k]) => k !== key)
            .sort((a, b) => (a[1].lastAccess || a[1].createdAt) - (b[1].lastAccess || b[1].createdAt))[0];
          if (idle) { closeHlsSession(idle[1]); vf._hls.delete(idle[0]); }
        }
      }
    }
    sess.lastAccess = Date.now();
    if (knownDur > (sess.duration || 0)) sess.duration = knownDur;
    const playlistPath = path.join(sess.dir, 'index.m3u8');
    let raw;
    // The first full list is the bar the phone keeps. A later encode file only
    // has the pieces made so far, and reloading that would shrink the movie.
    if (jellyfinPlaylist && sess.timeline) {
      raw = sess.timeline;
    } else {
    // The phone pulls the next piece only when it has caught the end of the
    // list, which shows up as a spinner every two seconds. Hand it several
    // pieces before the first list so it can load ahead. Other players still
    // start on the first piece.
    const minPieces = jellyfinPlaylist ? (tsSegments ? 3 : 5) : 1;
    // Resume must answer before the phone gives up (about eight seconds), and the
    // first list needs several real pieces so playback is not stuck on the newest one.
    // A later reload uses the last good list. A missing read must not answer 504
    // and kill a play that already started.
    const resume = jellyfinPlaylist && sessionStart >= 1;
    const skipLoadingPad = tsSegments || ctx.url.searchParams.get('noPad') === '1';
    const already = sess.list && /#EXTINF:/.test(sess.list);
    const waitTicks = resume ? (already ? 1 : 70) : (jellyfinPlaylist ? 200 : 100);
    raw = sess.list || null;
    for (let i = 0; i < waitTicks; i++) {
      try {
        const next = await fsp.readFile(playlistPath, 'utf8');
        if (/#EXTINF:/.test(next)) { raw = next; sess.list = next; }
        const pieces = raw ? (raw.match(/#EXTINF:/g) || []).length : 0;
        const realPieces = raw ? (raw.match(segMatchRe) || []).length : 0;
        if (pieces >= minPieces || (raw && /#EXT-X-ENDLIST/.test(raw))) break;
        // No picture yet. Answer with the Loading card instead of holding the
        // phone on a frozen poster until the movie opens. A resume waits for
        // one real piece: a card that ends at the saved minute makes the phone
        // jump off the end and quit.
        if (!tsSegments && !skipLoadingPad && jellyfinPlaylist && !resume && realPieces === 0 && (sess.loadHold || i >= 8)) break;
        // The desktop gives up if this list takes about ten seconds. Answer
        // with the card, or with the pieces already made.
        if (!tsSegments && jellyfinPlaylist && sessionStart < 1 && i >= 8 && realPieces < minPieces) break;
        if (!tsSegments && jellyfinPlaylist && sessionStart < 1 && sess.loadHold && realPieces < minPieces) break;
        // Roku MPEG-TS HLS: copy-remux cuts on source GOP keyframes (often 5-10s), so waiting for 3
        // GOPs or 2.5s extra stalled startup. Return immediately once >= 4s of real TS media is ready
        // (1 GOP on typical TV/movie MKVs) or after 800ms once the first segment has closed.
        if (tsSegments && realPieces >= 1) {
          const realSec = [...(raw.matchAll(/^#EXTINF:([0-9.]+),/gm))].reduce((s, m) => s + (Number(m[1]) || 0), 0);
          if (realSec >= 4 || i >= 8) break;
        }
      } catch {}
      if (sess.exited && (!raw || !/#EXTINF:/.test(raw))) break;
      if (i + 1 < waitTicks) await new Promise((r) => setTimeout(r, 100));
    }
    const realPieces = raw ? (raw.match(segMatchRe) || []).length : 0;
    // Once any movie piece exists, keep it. Replacing it with a longer card
    // and later swapping the card for the movie is what the desktop calls
    // "loading failed".
    if (!tsSegments && jellyfinPlaylist && sessionStart < 1 && realPieces === 0) {
      if (await ensureResumePad()) {
        sess.loadHold = Math.min(40, (sess.loadHold || 0) + 2);
        raw = loadingHoldPlaylist(sess.loadHold);
      } else if (!raw || !/#EXTINF:/.test(raw)) {
        const hlsReason = sess.exited ? `ffmpeg exited ${sess.exitCode} before first segment` : `timed out waiting for first segment (${Math.round((Date.now() - sess.createdAt) / 1000)}s)`;
        debug.fail('hls', `${vf.id} playlist 504 (${tsSegments ? 'ts' : 'fmp4'} ${transcodeVideo ? 'transcode' : 'copy'}): ${hlsReason}`);
        story.noteMount(vf.id, `hls playlist 504 (${tsSegments ? 'ts' : 'fmp4'} ${transcodeVideo ? 'transcode' : 'copy'}) — ${hlsReason}`);
        return send(ctx.res, 504, { error: 'HLS playlist not ready' });
      }
    } else if (!raw || !/#EXTINF:/.test(raw)) {
      // No picture piece yet. Still answer, with the clock filled, so the phone
      // does not get "not ready" and give up. The picture joins the next list.
      if (!resume || tsSegments) {
        const hlsReason = sess.exited ? `ffmpeg exited ${sess.exitCode} before first segment` : `timed out waiting for first segment (${Math.round((Date.now() - sess.createdAt) / 1000)}s)`;
        debug.fail('hls', `${vf.id} playlist 504 (${tsSegments ? 'ts' : 'fmp4'} ${transcodeVideo ? 'transcode' : 'copy'}): ${hlsReason}`);
        story.noteMount(vf.id, `hls playlist 504 (${tsSegments ? 'ts' : 'fmp4'} ${transcodeVideo ? 'transcode' : 'copy'}) — ${hlsReason}`);
        return send(ctx.res, 504, { error: 'HLS playlist not ready' });
      }
      raw = '#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:EVENT\n#EXT-X-INDEPENDENT-SEGMENTS\n';
    }
    // Resume: the picture already starts at the saved minute. Fill the clock
    // so that minute sits in the middle of a real piece. Landing on a cut,
    // even a few milliseconds before one, makes the phone restart that same
    // second. The Jellyfin
    // list re-encodes from the saved second (measured 12.42s for a 12.5s ask).
    // Do not move the encode to the keyframe before it.
    if (!tsSegments && jellyfinPlaylist && sessionStart >= 1 && realPieces === 0 && await ensureResumePad()) {
      sess.loadHold = Math.min(40, (sess.loadHold || 0) + 2);
      raw = loadingHoldPlaylist(sess.loadHold);
    }
    if (!tsSegments && jellyfinPlaylist && sessionStart >= 1 && await ensureResumePad()) raw = resumeClockPlaylist(raw, sessionStart);
    // Name every piece through the real runtime. The bar is then the whole
    // movie, and a drag asks for that minute instead of stopping early.
    // iOS keeps the short rolling list and must not get this.
    if (jellyfinPlaylist && (sess.duration || knownDur) >= 1 && /seg\d+\.m4s/.test(raw)) raw = fullTimelinePlaylist(raw, sess.duration || knownDur, 2);
    // Only synthesize fixed-2s fullTimelinePlaylist for MPEG-TS when video is transcoded (forced 2s
    // keyframes). Copy-remux TS cuts on source GOP keyframes (often 5-10s); synthesizing fake 2s
    // segments causes Roku PTS/EXTINF mismatches, target-duration violations, and 404s near EOF.
    if (tsSegments && jellyfinPlaylist && sess.transcodeVideo && /seg\d+\.ts/.test(raw)) {
      const tsDur = sessionStart >= 1 ? Math.max(0, (sess.duration || knownDur) - sessionStart) : (sess.duration || knownDur);
      if (tsDur >= 1) raw = fullTimelinePlaylist(raw, tsDur, 2, segExt);
    }
    if (tsSegments && jellyfinPlaylist && !sess.transcodeVideo && !/#EXT-X-ENDLIST/.test(raw) && !/#EXT-X-PLAYLIST-TYPE:/.test(raw) && /#EXT-X-MEDIA-SEQUENCE:0\b/.test(raw)) {
      raw = raw.replace(/(#EXTM3U\r?\n)/, '$1#EXT-X-PLAYLIST-TYPE:EVENT\n');
    }
    // The first answer was the Loading card. Keep those same pieces, then the
    // movie. Swapping piece 0 for the movie is the desktop "loading failed" dialog.
    // Android TV opens a black picture while the first movie piece buffers.
    // Put the Loading card in front even when those pieces are already named.
    if (!tsSegments && jellyfinPlaylist && !skipLoadingPad && sessionStart < 1 && !sess.loadHold && realPieces > 0 && await ensureResumePad()) {
      sess.loadHold = 2;
    }
    if (!tsSegments && jellyfinPlaylist && !skipLoadingPad && sessionStart < 1 && sess.loadHold && segTestRe.test(raw)) raw = pictureAfterLoadingCard(sess.loadHold, raw);
    // A growing list with no end is a live channel to the phone. It then sits
    // a few seconds from the newest piece and spins whenever that piece is
    // late. TIME-OFFSET=0 starts at the beginning, so the phone can keep a
    // pile of pieces ahead. A resume starts at the saved minute. iOS keeps the
    // rolling list and must not get this.
    if (jellyfinPlaylist && !/#EXT-X-START:/.test(raw)) {
      const startAt = (!tsSegments && sessionStart >= 1) ? String(Math.round(sessionStart * 1000) / 1000) : '0';
      const tag = startAt === '0'
        ? '#EXT-X-START:TIME-OFFSET=0,PRECISE=YES'
        : `#EXT-X-START:TIME-OFFSET=${startAt},PRECISE=YES`;
      raw = raw.replace(/(#EXTM3U\r?\n)/, `$1${tag}\n`);
    } else if (appleCopyVod && !/#EXT-X-START:/.test(raw)) {
      raw = raw.replace(/(#EXTM3U\r?\n)/, '$1#EXT-X-START:TIME-OFFSET=0,PRECISE=YES\n');
    }
    if (jellyfinPlaylist && /#EXT-X-ENDLIST/.test(raw) && segTestRe.test(raw)) {
      sess.timeline = raw;
      sess.clockShift = playlistClockShift(raw, sessionStart) || 0;
      if (tsSegments) sess.clockShift = 0;
    }
    }
    // Rewrite bare segment/init filenames to tokened, same-scope route URLs the receiver can pull.
    const token = ctx.url.searchParams.get('t') || auth.streamToken(ctx.claims.uid, vf.id);
    const vod = jellyfinPlaylist ? '&vod=1' : '';
    const tc = transcodeVideo ? `&transcode=1&height=${height}` : '';
    const fmtQ = tsSegments ? '&fmt=ts' : '';
    const vcopyQ = appleCopyVod ? '&vcopy=1' : '';
    const q = `?t=${encodeURIComponent(token)}&start=${startKey}&audio=${audioTrack}${vod}${tc}${fmtQ}${vcopyQ}`;
    // Keep the movie id on every piece. The phone reads it from the address,
    // and a piece without one makes play say "source error".
    const movie = ctx.m[2] ? `/${ctx.m[2]}` : '';
    // The phone playlist names the house it already opened. A bare /api/hls
    // path is read as a file on the TV, so the picture never starts.
    const origin = jellyfinPlaylist ? clientAddress(ctx) : '';
    const rewritten = raw.replace(/^(init\.mp4|padinit\.mp4|pad\.m4s|seg\d+\.(?:m4s|ts))$/gm, (m) => `${origin}/api/hls/${vf.id}${movie}/${m}${q}`)
      .replace(/URI="(init\.mp4|padinit\.mp4)"/g, (m, f) => `URI="${origin}/api/hls/${vf.id}${movie}/${f}${q}"`);
    send(ctx.res, 200, rewritten, { 'content-type': 'application/vnd.apple.mpegurl', 'cache-control': 'no-store' });
  },

  // Track listing (audio + subtitles + duration) via ffprobe — powers CC/audio menus and
  // the "ends at" clock. Cached per mount (probe reads only the stream head).
  tracks: async (ctx) => {
    const vf = mounts.get(ctx.m[1]);
    if (!vf) return send(ctx.res, 404, { error: 'mount not found' });
    if (!mountAccessOk(ctx, vf)) return send(ctx.res, 404, { error: 'mount not found' });
    if (!vf.streamable) return send(ctx.res, 409, { error: 'mount is not streamable', tags: vf.tags });
    vf._touched = Date.now();
    const releaseSubs = publicReleaseSubs(vf);
    if (!detectFfprobe()) return send(ctx.res, 200, { available: false, audio: [], subs: [], releaseSubs, duration: null });
    try {
      send(ctx.res, 200, await probeMountTracks(vf, ctx.user.id));
      // The TV player is Wyzie-only for subtitles. Embedded subtitle extraction can require
      // scanning the whole media stream, so probing tracks must not quietly kick that off.
    } catch (e) { send(ctx.res, 200, { available: false, audio: [], subs: [], releaseSubs, duration: null, error: e.message }); }
  },

  // Multi-file audiobook: stream one audio TRACK (by index) of a mount as a Range-able response. All
  // tracks share the mount id + its stream token; the client plays them as one chaptered playlist.
  audioTrack: async (ctx) => {
    if (!streamScopeOk(ctx, ctx.m[1])) return send(ctx.res, 401, { error: 'token not valid for this stream' });
    const vf = mounts.get(ctx.m[1]);
    if (!vf) return send(ctx.res, 404, { error: 'mount not found' });
    if (!mountAccessOk(ctx, vf)) return send(ctx.res, 404, { error: 'mount not found' });
    if (typeof vf.audioStreamAt !== 'function') return send(ctx.res, 409, { error: 'mount has no audio tracks' });
    vf._touched = Date.now();
    let s;
    try { s = await vf.audioStreamAt(parseInt(ctx.m[2], 10)); }
    catch (e) { return send(ctx.res, e.status || 500, { error: e.message }); }
    const AMIME = { mp3: 'audio/mpeg', m4a: 'audio/mp4', m4b: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', flac: 'audio/flac', wav: 'audio/wav' };
    const ext = String(s.name || '').toLowerCase().replace(/^.*\./, '');
    const total = Number(s.size) || 0;
    let start = 0, end = total, code = 200;
    const headers = { 'content-type': AMIME[ext] || 'audio/mpeg', 'accept-ranges': 'bytes', 'cache-control': 'no-store' };
    const range = ctx.req.headers.range && /bytes=(\d*)-(\d*)/.exec(ctx.req.headers.range);
    if (range) {
      if (range[1] !== '') { start = parseInt(range[1], 10); if (range[2] !== '') end = parseInt(range[2], 10) + 1; }
      else if (range[2] !== '') { start = Math.max(0, total - parseInt(range[2], 10)); end = total; }
      if (start >= total || start >= end) return send(ctx.res, 416, '', { 'content-range': `bytes */${total}` });
      end = Math.min(end, total); code = 206;
      headers['content-range'] = `bytes ${start}-${end - 1}/${total}`;
    }
    headers['content-length'] = String(end - start);
    ctx.res.writeHead(code, headers);
    if (ctx.req.method === 'HEAD') return ctx.res.end();
    // A paused audiobook stops reading for minutes. Same idle-timeout disable as /api/stream.
    try {
      ctx.req.setTimeout(0);
      ctx.res.setTimeout(0);
      if (ctx.req.socket) ctx.req.socket.setTimeout(0);
    } catch {}
    beginMountPlayerRead(vf);
    const ac = new AbortController();
    ctx.req.once('close', () => { if (!ctx.req.complete) ac.abort(); });
    ctx.res.once('close', () => { if (!ctx.res.writableEnded) ac.abort(); });
    const drained = () => new Promise((r) => {
      const done = () => { ctx.res.off('drain', done); ac.signal.removeEventListener('abort', done); r(); };
      ctx.res.once('drain', done);
      ac.signal.addEventListener('abort', done, { once: true });
    });
    try {
      for await (const chunk of s.read(start, end, { priority: start === 0 ? 'startup' : 'playback', signal: ac.signal })) {
        if (ac.signal.aborted || ctx.res.destroyed) break;
        if (!ctx.res.write(chunk)) await drained();
      }
    } catch {} finally { endMountPlayerRead(vf); }
    if (!ctx.res.writableEnded) ctx.res.end();
  },

  // Embedded audiobook chapters from a live mount (M4B/M4A carry them). The client prefers Audnexus
  // chapters (richer, by ASIN) and calls this only as a fallback when the book has no Audnexus data.
  audiobookChapters: async (ctx) => {
    if (!audiobooksAllowedFor(ctx.user)) return send(ctx.res, 403, { error: 'audiobooks are disabled for your account' });
    const vf = mounts.get(ctx.m[1]);
    if (!vf) return send(ctx.res, 404, { error: 'mount not found' });
    if (!mountAccessOk(ctx, vf)) return send(ctx.res, 404, { error: 'mount not found' });
    if (!vf.streamable) return send(ctx.res, 409, { error: 'mount is not streamable', tags: vf.tags });
    vf._touched = Date.now();
    if (!detectFfprobe()) return send(ctx.res, 404, { error: 'ffprobe not available' });
    if (vf._chapters !== undefined) {
      return vf._chapters ? send(ctx.res, 200, vf._chapters) : send(ctx.res, 404, { error: 'no chapter data' });
    }
    try {
      const selfUrl = localMediaInput(vf) || `http://127.0.0.1:${server.address().port}/api/stream/${vf.id}?t=${auth.streamToken(ctx.user.id, vf.id)}&priority=background`;
      const chaps = await probeChapters(selfUrl);
      vf._chapters = chaps; // cache (null included) so a chapterless book isn't re-probed every open
      if (!chaps) return send(ctx.res, 404, { error: 'no chapter data' });
      send(ctx.res, 200, chaps);
    } catch (e) { send(ctx.res, 404, { error: e.message }); }
  },

  // Same-release sidecar subtitles from the NZB/archive. These are read only when selected,
  // so playback startup and source health checks do not wait on subtitle extraction.
  releasesub: async (ctx) => {
    if (!streamScopeOk(ctx, ctx.m[1])) return send(ctx.res, 401, { error: 'token not valid for this stream' });
    const vf = mounts.get(ctx.m[1]);
    if (!vf) return send(ctx.res, 404, { error: 'mount not found' });
    if (!mountAccessOk(ctx, vf)) return send(ctx.res, 404, { error: 'mount not found' });
    if (!vf.streamable) return send(ctx.res, 409, { error: 'mount is not streamable' });
    if (typeof vf.readReleaseSub !== 'function') return send(ctx.res, 404, { error: 'release subtitle not found' });
    vf._touched = Date.now();
    const id = String(ctx.m[2] || '').replace(/[^a-z0-9_-]/gi, '').slice(0, 32);
    const sub = (vf.releaseSubs || []).find((s) => String(s.id) === id);
    if (!sub) return send(ctx.res, 404, { error: 'release subtitle not found' });
    const shift = Math.max(-120, Math.min(120, Number(ctx.url.searchParams.get('shift') || 0) || 0));
    vf._releaseSubCache = vf._releaseSubCache || new Map();
    vf._releaseSubJobs = vf._releaseSubJobs || new Map();
    if (!vf._releaseSubCache.has(id)) {
      if (!vf._releaseSubJobs.has(id)) {
        const work = vf.readReleaseSub(id)
          .then((buf) => releaseSubtitleToVtt(buf, sub.ext, sub.lang || ''))
          .then((vtt) => {
            vf._releaseSubCache.set(id, vtt);
            return vtt;
          })
          .finally(() => vf._releaseSubJobs.delete(id));
        vf._releaseSubJobs.set(id, work);
      }
      try { await vf._releaseSubJobs.get(id); } catch (e) {
        return send(ctx.res, 502, { error: 'release subtitle failed', detail: String(e.message || e).slice(0, 200) });
      }
    }
    const vtt = vf._releaseSubCache.get(id);
    sendSubtitleText(ctx, vtt, shift);
  },

  // Online subtitles (Wyzie) -> WebVTT. The practical CC path: BluRay releases carry
  // only bitmap PGS subs which can never become text tracks. Cached per mount + language.
  ossubs: async (ctx) => {
    if (!streamScopeOk(ctx, ctx.m[1])) return send(ctx.res, 401, { error: 'token not valid for this stream' });
    const vf = mounts.get(ctx.m[1]);
    if (!vf) return send(ctx.res, 404, { error: 'mount not found' });
    if (!mountAccessOk(ctx, vf)) return send(ctx.res, 404, { error: 'mount not found' });
    const key = effectiveOpenSubsKey();
    // Provider policy: the admin picks which providers run and which wins ties. A provider is
    // active only when the mode allows it AND it is configured — so 'opensubtitles-first'
    // without OS credentials degrades to Wyzie instead of dead-ending.
    const subMode = subtitleSourceMode();
    const wyzieActive = subMode !== 'opensubtitles-only' && !!key;
    const osActive = subMode !== 'wyzie-only' && !!effectiveOpenSubtitles();
    if (!wyzieActive && !osActive) {
      // No subtitle provider is configured. That is a normal, handled state — NOT a service
      // outage — so mirror the handler's OWN "found nothing" contract (404 + code:no_subtitles,
      // same as an empty provider result at getVariants) instead of a 503. A 503 broke the
      // client's 200/404 contract: subtitleResponseNoResults() only treats 404/no_subtitles as a
      // clean miss, so a 503 surfaced as a hard error toast instead of "no subtitles available".
      // The admin-facing hint stays in `error` (logs); the client keys off `code`.
      return send(ctx.res, 404, {
        error: subMode === 'opensubtitles-only'
          ? 'OpenSubtitles is set as the only subtitle source but is not configured (Settings -> Subtitles: API key + username + password)'
          : 'No subtitle provider configured (Settings -> Subtitles)',
        code: 'no_subtitles',
      });
    }
    const subT0 = Date.now(); // the 'subtitle ready in N ms' line (brief 134 S6)
    const preferProvider = subMode.startsWith('opensubtitles') ? 'opensubtitles' : 'wyzie';
    vf._touched = Date.now();
    const lang = String(ctx.url.searchParams.get('lang') || 'en').slice(0, 5).replace(/[^a-z-]/gi, '');
    const tmdbId = String(ctx.url.searchParams.get('tmdb') || '').replace(/\D/g, '');
    const imdbRaw = String(ctx.url.searchParams.get('imdb') || ctx.url.searchParams.get('imdbid') || '').trim();
    const imdbId = /^tt\d{5,10}$/i.test(imdbRaw) ? imdbRaw.toLowerCase() : '';
    const wantsList = ctx.url.searchParams.get('list') === '1';
    const variant = String(ctx.url.searchParams.get('variant') || '').replace(/[^a-z0-9_.:-]/gi, '').slice(0, 80);
    const shift = Math.max(-120, Math.min(120, Number(ctx.url.searchParams.get('shift') || 0) || 0));
    // The player tells us exactly which episode it is playing. Forwarding it makes the episode the
    // authoritative subtitle filter instead of relying on SxxExx surviving inside the remembered
    // query string (vf._subQuery) — a play route that dropped it used to search the whole show,
    // which read as wrong-episode dialogue + a wall of mixed-episode rows.
    const seasonParam = parseInt(ctx.url.searchParams.get('season'), 10);
    const epRaw = ctx.url.searchParams.get('episode');
    const episodeParam = parseInt(epRaw != null ? epRaw : ctx.url.searchParams.get('ep'), 10);
    // season >= 0: Season 0 = SPECIALS (anime OVAs, holiday episodes) — requiring season > 0 turned
    // the episode filter OFF for exactly the plays where mixed-episode results hurt most, so
    // specials searched the whole show and dead-ended in "No subtitles found".
    const hasEpisode = Number.isInteger(seasonParam) && seasonParam >= 0 && Number.isInteger(episodeParam) && episodeParam > 0;
    // Caption style preference: 'avoid' (default) prefers clean dialogue-only; 'prefer' favors SDH
    // (sound descriptions for the hard of hearing); 'either' is neutral. Only nudges the auto-pick
    // and list order between otherwise-comparable subtitles.
    const sdhRaw = String(ctx.url.searchParams.get('sdh') || '').toLowerCase();
    const sdhPref = sdhRaw === 'prefer' || sdhRaw === 'avoid' || sdhRaw === 'either' ? sdhRaw : 'avoid';
    const base = process.env.WYZIE_BASE || undefined;
    const releaseName = subtitleReleaseName(vf) || vf.name;
    // TV episode whose SHOW has no imdb id (only tmdb): resolve the EPISODE-level imdb id from TMDB.
    // Wyzie/OpenSubtitles episode lookups key on an imdb id, and Wyzie resolves a tmdb-tv id to the
    // SHOW imdb -- which is null for shows like "Goosebumps: The Vanishing" (tmdb 281666, imdb null),
    // so a tmdb search 400s ("invalid id") and dead-ends in "no subtitles". The EPISODE almost always
    // still has its OWN imdb id (S1E1 = tt31241619) that Wyzie DOES find. The episode imdb fully
    // identifies the episode, so we search by it WITHOUT season/episode (Wyzie returns "no subtitles"
    // if s/e ride along an episode-level imdb) and strip SxxExx from the query so wyzieSearchUrl can't
    // re-derive them. Only fires when there is NO show imdb (the id path is unchanged for the common
    // case); tmdb.get is cached, so it is one bounded lookup per episode.
    let searchImdbId = imdbId;
    let searchSeason = hasEpisode ? seasonParam : null;
    // Play translated the card's number (brief 131): search, rank and match the file that plays.
    const subEpisode = hasEpisode ? subtitleEpisodeNumber(vf, seasonParam, episodeParam) : null;
    const translatedEpisode = hasEpisode && subEpisode !== episodeParam;
    let searchEpisode = hasEpisode ? subEpisode : null;
    // Ranking keeps the episode the player is watching. The search below may
    // drop season/episode once an episode-level IMDb id is known (Wyzie returns
    // nothing if those ride along). Dropping them from the rank too let a
    // popular other-episode file win.
    const rankSeason = searchSeason;
    const rankEpisode = searchEpisode;
    let subQuery = vf._subQuery || vf._q || releaseName || vf.name;
    if (translatedEpisode) {
      // The card's q carries its own number ("The Office S07E21"): give the query the file's number.
      const tok = `S${String(seasonParam).padStart(2, '0')}E${String(subEpisode).padStart(2, '0')}`;
      subQuery = /\bs\d{1,2}\s?e\d{1,3}\b/i.test(String(subQuery))
        ? String(subQuery).replace(/\bs\d{1,2}\s?e\d{1,3}\b/i, tok) : `${subQuery} ${tok}`.trim();
    }
    let clientGone = false;
    ctx.req.once('close', () => { if (!ctx.req.complete) clientGone = true; });
    // A translated episode (brief 131) is asked for by the show and the file's number. The episode
    // IMDb id TMDB links to its own (merged) numbering can sit at another number on the subtitle
    // sites, and that search carries no number the list could be checked against.
    if (hasEpisode && !translatedEpisode && !imdbId && /^\d+$/.test(String(tmdbId || '')) && settings.get().tmdbKey) {
      // This resolution is the ONLY way a no-show-imdb TV show gets subtitles from Wyzie (which is
      // id-only — no title search — and dead-ends on the tmdb-tv id), so it is a single point of
      // failure. Cached per episode so pause/seek remounts do not re-log or re-hit TMDB.
      const epImdb = await resolveEpisodeImdb(tmdbId, seasonParam, episodeParam);
      if (clientGone) return;
      if (epImdb) {
        searchImdbId = epImdb;
        searchSeason = null;
        searchEpisode = null;
        subQuery = String(subQuery).replace(/\bs\d{1,2}\s?e\d{1,3}\b/i, '').replace(/\s+/g, ' ').trim();
      }
    }
    const hasSearchEpisode = Number.isInteger(searchSeason) && searchSeason >= 0 && Number.isInteger(searchEpisode) && searchEpisode > 0;
    const subOpts = {
      key, tmdbId, imdbId: searchImdbId, query: subQuery, lang, releaseName,
      durationSeconds: vf._tracks && vf._tracks.duration,
      ...(hasSearchEpisode ? { season: searchSeason, episode: searchEpisode } : {}),
      attempts: 3, retryDelayMs: 900,
      ...(base ? { base } : {}),
    };
    vf._osCache = vf._osCache || new Map();
    vf._osInflight = vf._osInflight || new Map();
    vf._osSearchCache = vf._osSearchCache || new Map();
    vf._osSearchInflight = vf._osSearchInflight || new Map();
    vf._subSyncState = vf._subSyncState || new Map(); // cacheKey -> looksSynced (skip alass when true)
    vf._subSyncFail = vf._subSyncFail || new Map();   // syncKey -> {tries,timedOut,at,atSec} (stop doomed re-syncs)
    vf._subSyncAt = vf._subSyncAt || new Map();       // syncKey -> second the correction was measured at
    vf._subSyncShift = vf._subSyncShift || new Map(); // syncKey -> ms the words were moved (+ later, - earlier)
    const catalogId = searchImdbId || tmdbId;
    // subMode is part of the cache key: an admin flipping the provider policy mid-mount must not
    // be served the previous mix from the per-mount variants cache. catalogId already carries the
    // resolved episode imdb (unique per episode), so drop the s/e suffix when we searched by it.
    const searchBase = `${subMode}:${lang}:${catalogId}${hasSearchEpisode ? `:s${searchSeason}e${searchEpisode}` : ''}:${sdhPref}`; // style ranks the list (brief 134 S8)
    const subtitleFailure = (e) => {
      const noSubs = isNoSubtitleError(e);
      return {
        status: noSubs ? 404 : (isTransientSubError(e) ? 504 : 502),
        body: {
          error: noSubs ? 'No subtitles found for this title' : (e.message || 'online subtitles failed'),
          ...(noSubs ? { code: 'no_subtitles' } : {}),
        },
      };
    };
    const getVariants = async ({ hashWaitMs = 2500 } = {}) => {
      const searchKey = `${searchBase}:${vf._moviehash || 'nohash'}`;
      if (!vf._osSearchCache.has(searchKey)) {
        if (!vf._osSearchInflight.has(searchKey)) {
          // Query the ACTIVE providers in parallel (per the admin's subtitleSource policy), then
          // rank the COMBINED set in one pass — moviehash-matched hits still get their decisive
          // boost regardless of which provider is primary; the primary only wins ties.
          const work = (async () => {
            // Truly concurrent (this used to await Wyzie to completion BEFORE starting the
            // OpenSubtitles search, doubling cold CC latency). Wyzie's error is captured and only
            // rethrown when the combined set is empty; openSubtitlesVariantsForMount never throws.
            const [wySettled, osData] = await Promise.all([
              wyzieActive ? searchOnlineSubs(subOpts).then((d) => ({ d }), (e) => ({ e })) : Promise.resolve({ d: [] }),
              osActive ? openSubtitlesVariantsForMount(vf, { imdbId: searchImdbId, tmdbId, lang, query: subQuery, hashWaitMs,
                ...(hasSearchEpisode ? { season: searchSeason, episode: searchEpisode } : {}) }) : Promise.resolve([]),
            ]);
            const wyData = Array.isArray(wySettled.d) ? wySettled.d : [];
            const wyErr = wySettled.e || null;
            let combined = [...wyData, ...osData];
            // A translated episode of a show with no IMDb id (brief 131): the show-and-number search
            // can dead-end like the tmdb-tv id does. Then ask by the episode's own IMDb id, as before;
            // the list is still ranked by the file's number.
            if (!combined.length && translatedEpisode && !imdbId && /^\d+$/.test(String(tmdbId || '')) && settings.get().tmdbKey) {
              const epImdb = await resolveEpisodeImdb(tmdbId, seasonParam, episodeParam);
              if (epImdb) {
                const altQuery = String(subQuery).replace(/\bs\d{1,2}\s?e\d{1,3}\b/i, '').replace(/\s+/g, ' ').trim();
                const { season: _s, episode: _e, ...altOpts } = subOpts;
                const [w2, o2] = await Promise.all([
                  wyzieActive ? searchOnlineSubs({ ...altOpts, imdbId: epImdb, query: altQuery }).catch(() => []) : Promise.resolve([]),
                  osActive ? openSubtitlesVariantsForMount(vf, { imdbId: epImdb, tmdbId, lang, query: altQuery, hashWaitMs }) : Promise.resolve([]),
                ]);
                combined = [...(Array.isArray(w2) ? w2 : []), ...(Array.isArray(o2) ? o2 : [])];
              }
            }
            // OpenSubtitles-only can still hand back another show (Mario got Forensic Files
            // S13E10). A configured Wyzie key is the rescue when nothing left is this title.
            const rankOpts = {
              durationSeconds: vf._tracks && vf._tracks.duration, sdhPref, preferProvider,
              season: rankSeason, episode: rankEpisode,
            };
            const usableOf = (rows) => usableVariants(rankSubs(rows, releaseName, rankOpts), { releaseName, season: rankSeason, episode: rankEpisode });
            if (key && !wyzieActive && !hasConfidentAutoPick(usableOf(combined), { releaseName, season: rankSeason, episode: rankEpisode })) {
              try {
                const wy = await searchOnlineSubs(subOpts);
                if (Array.isArray(wy) && wy.length) combined = [...wy, ...osData];
              } catch {}
            }
            // With Wyzie disabled there is no wyErr to relay — an empty OpenSubtitles result is a
            // clean title-level miss, not a provider failure.
            if (!combined.length) throw (wyErr || Object.assign(new Error('No subtitles found for this title'), { noSubtitles: true }));
            // Trim wrong-episode / non-text rows so the menu only advertises subtitles that can
            // actually play for this file (the "House shows many options but most don't work" fix).
            const ranked = rankSubs(combined, releaseName, {
              durationSeconds: vf._tracks && vf._tracks.duration, sdhPref, preferProvider,
              season: rankSeason, episode: rankEpisode,
            });
            const variants = usableVariants(ranked, { releaseName, season: rankSeason, episode: rankEpisode }).slice(0, 12);
            // Store under the fingerprint this search actually used. A list built before the
            // hash existed must not answer a later search that has the hash.
            const usedHash = (osData && osData.usedHash) || '';
            const storeKey = `${searchBase}:${usedHash || 'nohash'}`;
            vf._osSearchCache.set(storeKey, variants); capMap(vf._osSearchCache, 8);
            return variants;
          })().finally(() => vf._osSearchInflight.delete(searchKey));
          vf._osSearchInflight.set(searchKey, work);
        }
        return await vf._osSearchInflight.get(searchKey);
      }
      return vf._osSearchCache.get(searchKey) || [];
    };
    if (wantsList) {
      try {
        if (clientGone) return;
        const variants = await getVariants();
        if (clientGone) return;
        // Collapse interchangeable duplicates for DISPLAY (Wyzie mirrors return dozens of identical
        // English SRTs). The full `variants` set is still cached for download fallback below.
        const menu = distinctVariants(variants);
        return send(ctx.res, 200, {
          lang,
          // Brief 134 S1: the same rule the automatic pick obeys. False when every row names another
          // episode; the page then starts nothing on its own and does not call the top row recommended.
          confident: hasConfidentAutoPick(variants, { releaseName, season: rankSeason, episode: rankEpisode, convertsAss: true }),
          selectedId: (menu.find((v) => v.selected) || menu[0] || {}).id || null,
          variants: menu.map((v) => ({
            id: v.id, label: v.label, display: v.display, language: v.language,
            format: v.format, hearingImpaired: v.hearingImpaired, forced: !!v.forced, score: v.score, selected: !!v.selected,
          })),
        });
      } catch (e) {
        const failure = subtitleFailure(e);
        return send(ctx.res, failure.status, failure.body);
      }
    }
    if (clientGone) return;
    // Play waits for this file's fingerprint so the first subtitle can be the exact match.
    // The CC menu stays on the short cap inside getVariants. Eight seconds is the ceiling;
    // a slow mount still gets the closest name, then audio sync.
    if (!variant && osActive && vf._moviehash === undefined) {
      await Promise.race([
        moviehashForMount(vf).catch(() => null),
        new Promise((r) => { const t = setTimeout(() => r(null), 8000); if (t.unref) t.unref(); }),
      ]);
      if (clientGone) return;
    }
    const cacheKey = variant ? `${lang}:${catalogId}:${variant}` : `${lang}:${catalogId}:auto:${sdhPref}:${vf._moviehash || 'nohash'}`;
    if (!vf._osCache.has(cacheKey)) {
      if (!vf._osInflight.has(cacheKey)) {
        const work = (async () => {
          const osCfg = effectiveOpenSubtitles();
          // Download a chosen OpenSubtitles variant via its /download flow (JWT + quota). One
          // re-login retry covers an expired token. (Key-only downloads were live-tested and
          // 401 — the user login is genuinely required by the API, hence the trio activation.)
          // A persistent disk cache fronts the quota: the per-mount cache dies with the mount, so
          // every replay of the same title was re-downloading the SAME file from OpenSubtitles —
          // needless quota burn (free tier ≈ 20/day; exhaustion reads as "found but won't load")
          // and a needless round-trip. Subtitle files are immutable per file_id → cache forever.
          const downloadOpenSubtitles = async (fileId) => {
            const cached = await readOsSubCache(fileId, lang);
            if (cached) return cached;
            // ASS/SSA must go through the real converter; srtToVtt would emit `Dialogue:`/`{\an8}`
            // codes verbatim. Everything else keeps the SRT->VTT path. langHint fixes encoding.
            const toVtt = (r) => (/^(ass|ssa)$/i.test(String(r.ext || '')) ? releaseSubtitleToVtt(r.raw, r.ext, lang) : r.vtt);
            const tok = await osBearer(osCfg);
            let vtt;
            try {
              vtt = toVtt(await osDownloadVtt(fileId, { apiKey: osCfg.apiKey, token: tok.token, base: tok.baseUrl, langHint: lang }));
            } catch (e) {
              if (!/HTTP 401|HTTP 403/.test(String(e && e.message))) throw e;
              const fresh = await osBearer(osCfg, { force: true });
              vtt = toVtt(await osDownloadVtt(fileId, { apiKey: osCfg.apiKey, token: fresh.token, base: fresh.baseUrl, langHint: lang }));
            }
            writeOsSubCache(fileId, lang, vtt); // fire-and-forget — a cache write must never fail the pick
            return vtt;
          };
          // Both auto-pick and explicit-variant go through the ranked list so we always know the
          // chosen subtitle's metadata — that's what tells us whether it's ALREADY in sync
          // (release/hash match) and lets the auto-sync step skip alass when no sync is needed.
          // A menu pick must keep the row the user tapped, even if that list was built
          // before the file hash arrived. Auto-pick already waited, so it searches with
          // the hash (or accepts nohash after the 8s ceiling).
          const pickedList = variant && vf._osSearchCache
            ? [...vf._osSearchCache.values()].find((list) => (list || []).some((v) => v.id === variant))
            : null;
          const variants = pickedList || await getVariants({ hashWaitMs: variant ? 2500 : 0 });
          // Auto-select safety: never silently serve a confirmed wrong-episode sub. If the user
          // did NOT pick a specific version and nothing in the list is a confident match for this
          // file (right episode or generic), treat it as a clean no-subtitles miss instead of
          // feeding the wrong episode's dialogue. Explicit picks bypass this.
          if (!variant && !hasConfidentAutoPick(variants, { releaseName, season: rankSeason, episode: rankEpisode })) {
            const e = new Error('No subtitles found for this title'); e.noSubtitles = true; e.permanent = true; throw e;
          }
          const chosen = variant ? variants.find((v) => v.id === variant) : variants[0];
          if (!chosen || !chosen.raw) throw new Error(variant ? 'that subtitle version is no longer available' : 'online subtitles failed');
          try {
            const lab = String(chosen.label || chosen.display || '').replace(/\s+/g, ' ').slice(0, 90);
            const synced = subtitleLooksSynced(chosen.raw, releaseName);
            const why = synced ? 'release match, so audio sync is skipped' : 'name did not match this file, so audio sync will try';
            const card = translatedEpisode ? ` (card e${episodeParam})` : '';
            console.log(`[subs] pick ${variant ? 'menu' : 'auto'} s${rankSeason == null ? '-' : rankSeason}e${rankEpisode == null ? '-' : rankEpisode}${card} ${lab} — ${why}`);
            story.noteMount(vf.id, `subtitle pick ${variant ? 'menu' : 'auto'} s${rankSeason == null ? '-' : rankSeason}e${rankEpisode == null ? '-' : rankEpisode}${card} ${lab} — ${why}`);
          } catch {}
          if (chosen.raw._provider === 'opensubtitles') {
            try {
              const vtt = await downloadOpenSubtitles(chosen.raw._osFileId);
              vf._subSyncState.set(cacheKey, subtitleLooksSynced(chosen.raw, releaseName)); capMap(vf._subSyncState, 24);
              return vtt;
            } catch (e) {
              // FOUND-BUT-WON'T-LOAD fix: an OpenSubtitles download can fail for reasons the
              // SEARCH never surfaces (login rejected, daily quota exhausted, dead file) — this
              // branch used to throw straight to the player ("Subtitles could not load" after a
              // successful search). Fall back to the Wyzie ladder below when Wyzie rows exist;
              // when they don't (opensubtitles-only), rethrow with the ACTIONABLE reason.
              const reason = String(e && e.message || e);
              console.error(`[subs] OpenSubtitles download failed (${reason.slice(0, 140)}) — trying Wyzie fallback`);
              const wyzieLeft = variants.some((v) => v.raw && !v.raw._provider);
              if (!wyzieLeft) {
                // The SEARCH was OpenSubtitles-only (Wyzie disabled by the provider mode, or it
                // returned nothing for this id in the combined search) — so the cross-ROW fallback
                // above had no Wyzie row to use. But if a Wyzie key IS configured, a free working
                // subtitle still beats none: run a standalone Wyzie search on the SAME id/query and
                // serve from it. This is the Goosebumps case (OpenSubtitles-only mode + a present
                // Wyzie key) and any "found on OpenSubtitles but the download failed" title.
                if (key) {
                  try {
                    const wy = await searchOnlineSubs(subOpts);
                    if (Array.isArray(wy) && wy.length) {
                      const wRanked = usableVariants(rankSubs(wy, releaseName, { durationSeconds: vf._tracks && vf._tracks.duration, sdhPref, preferProvider: 'wyzie', season: rankSeason, episode: rankEpisode }), { releaseName, season: rankSeason, episode: rankEpisode });
                      if (wRanked.length) {
                        const { vtt: wVtt, served: wServed } = await downloadBestSubtitle(wRanked.map((v) => v.raw).filter((d) => d && !d._provider), {
                          key, releaseName, durationSeconds: vf._tracks && vf._tracks.duration, season: rankSeason, episode: rankEpisode, ...(base ? { base } : {}), attempts: 3, retryDelayMs: 900,
                        });
                        console.log('[subs] OpenSubtitles download failed — served a free Wyzie subtitle as a last-resort fallback');
                        vf._subSyncState.set(cacheKey, subtitleLooksSynced(wServed, releaseName)); capMap(vf._subSyncState, 24);
                        return wVtt;
                      }
                    }
                  } catch (wErr) { console.error(`[subs] Wyzie last-resort fallback failed too: ${String((wErr && wErr.message) || wErr).slice(0, 120)}`); }
                }
                if (e && e.quota) throw Object.assign(new Error('OpenSubtitles daily download quota reached — downloads resume tomorrow (or raise the account tier)'), { permanent: true });
                if (/login|HTTP 401|HTTP 403/i.test(reason)) throw Object.assign(new Error('OpenSubtitles login failed — check the username/password in Settings → Subtitles'), { permanent: true });
                throw Object.assign(new Error(`Found a subtitle on OpenSubtitles but the download failed (${reason.slice(0, 80)}). Add a Wyzie key in Settings → Subtitles for a free fallback, or check your OpenSubtitles account.`), { permanent: true });
              }
            }
          }
          // Wyzie ladder: a stale top-pick link silently falls back to the NEXT ranked sub, so the
          // looksSynced judgment must come from the sub actually SERVED — stamping from `chosen`
          // before the download marked fallback subs 'synced' forever (drifting CC + a dead
          // Fix-sync button, since ?sync=1 skips alass for 'synced' tracks). Also the landing spot
          // when an OpenSubtitles download failed above (quota/login/dead file).
          const { vtt: dlVtt, served } = await downloadBestSubtitle(variants.map((v) => v.raw).filter((d) => d && !d._provider), {
            key,
            releaseName,
            durationSeconds: vf._tracks && vf._tracks.duration,
            season: rankSeason,
            episode: rankEpisode,
            preferredId: chosen.raw._provider ? undefined : chosen.id,
            ...(base ? { base } : {}),
            attempts: 3,
            retryDelayMs: 900,
          });
          vf._subSyncState.set(cacheKey, subtitleLooksSynced(served, releaseName)); capMap(vf._subSyncState, 24);
          return dlVtt;
        })().then((vtt) => {
          vf._osCache.set(cacheKey, vtt); capMap(vf._osCache, 12);
          return vtt;
        }).finally(() => vf._osInflight.delete(cacheKey));
        vf._osInflight.set(cacheKey, work);
      }
      try { await vf._osInflight.get(cacheKey); } catch (e) {
        if (clientGone) return;
        const failure = subtitleFailure(e);
        return send(ctx.res, failure.status, failure.body);
      }
    }
    const vtt = vf._osCache.get(cacheKey);
    const looksSynced = vf._subSyncState.get(cacheKey) === true;
    // Sync correction (alass). Two entry points share this:
    //   - automatic: the player re-requests with ?sync=1 in the background when the header below
    //     says 'pending', then hot-swaps the corrected track in.
    //   - manual: the "Fix sync" action also hits ?sync=1.
    // We SKIP alass entirely when the subtitle already looks in sync (release/hash match) — that's
    // the "don't pull the audio when you don't need to" rule. alass reads the audio, so it only
    // runs for subs that aren't already matched, and any failure falls back to the unsynced track.
    if (ctx.url.searchParams.get('sync') === '1' && vtt) {
      if (looksSynced || !subSyncEngine.detect()) {
        // Already in sync (or no engine): serve as-is; nothing to correct.
        return send(ctx.res, 200, shift ? shiftVtt(vtt, shift) : vtt,
          { 'content-type': 'text/vtt; charset=utf-8', 'x-triboon-subsync': looksSynced ? 'synced' : 'unavailable' });
      }
      // A slow measurement (a tie slice, the padded retry) passes the server's 30 s idle cut; the
      // answer was lost and the player asked again with a new job (brief 134 S3, proven in 133).
      // Same helper and 180 s cap as the embedded-subtitle route.
      extendSubtitleResponseTimeout(ctx, 180000);
      const atSec = Math.max(0, parseFloat(ctx.url.searchParams.get('at') || '0') || 0);
      const audioIndex = Math.max(0, Math.min(15, parseInt(ctx.url.searchParams.get('audio') || '0', 10) || 0));
      // Italian is often track 0. A correction measured on that track must not be
      // reused when the viewer is hearing English. The opening logos are a different
      // clock from minute 40, so a sample taken while Continue Watching was still
      // buffering must not answer the real minute.
      const syncKey = `${cacheKey}:synced:a${audioIndex}`;
      const sampledAt = vf._subSyncAt.get(syncKey);
      // Brief 135 Step 2b: a rebuilt native player (a remux skip, a reconnect) reloads the synced link
      // it was handed, often for a minute the viewer has left (&hold=1). It gets the newest correction
      // for this subtitle and track at once, and never moves, stops or starts a measurement: that
      // reload used to stop the new minute's job and wait on a fresh one at the old minute, past
      // Android's 20 s subtitle read timeout.
      if (ctx.url.searchParams.get('hold') === '1') {
        const last = (vf._subSyncLast && vf._subSyncLast.get(syncKey)) || subSyncByFile.get(subSyncFileKey(vf, syncKey));
        if (last) return send(ctx.res, 200, shift ? shiftVtt(last.vtt, shift) : last.vtt,
          { 'content-type': 'text/vtt; charset=utf-8', 'x-triboon-subsync': 'corrected', 'x-triboon-subsync-shift': String(last.shiftMs) });
        return send(ctx.res, 200, shift ? shiftVtt(vtt, shift) : vtt, { 'content-type': 'text/vtt; charset=utf-8', 'x-triboon-subsync': 'pending' });
      }
      // A correction belongs to the minute it was heard. The opening can match
      // while a later minute does not, and a skip must not keep the other minute's words.
      vf._subSyncWant = vf._subSyncWant || new Map();
      vf._subSyncWant.set(syncKey, atSec);
      if (vf._osCache.has(syncKey) && sampledAt != null && Math.abs(atSec - sampledAt) > 45) {
        vf._osCache.delete(syncKey);
        vf._subSyncAt.delete(syncKey);
        vf._subSyncShift.delete(syncKey);
        vf._subSyncFail.delete(syncKey);
      }
      if (!vf._osCache.has(syncKey)) {
        const carried = subSyncByFile.get(subSyncFileKey(vf, syncKey));
        if (carried && Math.abs(carried.atSec - atSec) <= 45) {
          vf._osCache.set(syncKey, carried.vtt); capMap(vf._osCache, 12);
          vf._subSyncAt.set(syncKey, carried.atSec);
          vf._subSyncShift.set(syncKey, carried.shiftMs); capMap(vf._subSyncShift, 24);
        }
      }
      // A new minute earns fresh tries, but a timeout and the per-mount total do not reset: each
      // try takes long enough for playback to move 45s, so resetting on move retried forever
      // (Unraid pulled a 30s audio sample every 30s for 15 minutes beside four viewers).
      const moved = vf._subSyncFail.get(syncKey);
      if (moved && !moved.timedOut && Math.abs((moved.atSec || 0) - atSec) > 45) vf._subSyncFail.set(syncKey, { ...moved, tries: 0, atSec });
      // Three failures stop it. Each try reads thirty seconds of audio again, so a subtitle that
      // cannot be aligned must not stay 'pending' and let the TV ask forever.
      // Slices that disagree at two different minutes mean this subtitle does not fit this cut; more
      // tries only pull more audio beside the viewers (Kill Jackie S01E08 measured 6 times in 6 min).
      const syncTerminal = () => { const f = vf._subSyncFail.get(syncKey); return !!(f && (f.timedOut || f.tries >= 3 || (f.total || 0) >= 6 || (f.disagree || 0) >= 2)); };
      // Brief 131: two minutes whose slices disagree: the words could not be lined up with this sound.
      // The player says so in plain words. It is not proof of another episode (real check, result 131).
      const failedHeaders = () => {
        const f = vf._subSyncFail.get(syncKey);
        return { 'content-type': 'text/vtt; charset=utf-8', 'x-triboon-subsync': 'failed',
          ...(f && (f.disagree || 0) >= 2 ? { 'x-triboon-subsync-reason': 'misfit' } : {}) };
      };
      if (syncTerminal()) {
        return send(ctx.res, 200, shift ? shiftVtt(vtt, shift) : vtt, failedHeaders());
      }
      if (!vf._osCache.has(syncKey)) {
        vf._subSyncInflightAt = vf._subSyncInflightAt || new Map();
        const inflightAt = vf._subSyncInflightAt.get(syncKey);
        if (vf._osInflight.has(syncKey) && inflightAt != null && Math.abs(inflightAt - atSec) > 20) {
          // The older minute's job is replaced: stop it, so it stops pulling audio (brief 134 S3).
          const old = vf._osInflight.get(syncKey);
          if (old && old.stop) old.stop();
          vf._osInflight.delete(syncKey);
        }
        if (!vf._osInflight.has(syncKey)) {
          const mmss = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
          console.log(`[subsync ${vf.id}] measuring at ${mmss(atSec)} on audio track ${audioIndex}`);
          vf._subSyncInflightAt.set(syncKey, atSec);
          const stopper = new AbortController();
          const jobInfo = { signal: stopper.signal, slices: 0, audioSec: 0, t0: Date.now() };
          // Brief 134 S6: what each measurement cost, for the owner's own plays.
          const costLine = () => `${jobInfo.slices} slice${jobInfo.slices === 1 ? '' : 's'}, ${Math.round(jobInfo.audioSec)}s of audio, ${((Date.now() - jobInfo.t0) / 1000).toFixed(1)}s`;
          const work = subSyncStop.run(jobInfo, () => subSyncEngine.run(vf, vtt, ctx.claims.uid, atSec, audioIndex, stopper.signal))
            .then((res) => {
              if (Math.abs((vf._subSyncWant.get(syncKey) ?? atSec) - atSec) > 20) return null;
              const synced = res.vtt;
              const secs = (Math.abs(res.shiftMs) / 1000).toFixed(2);
              const dir = res.shiftMs >= 0 ? 'later' : 'earlier';
              vf._osCache.set(syncKey, synced); capMap(vf._osCache, 12);
              vf._subSyncAt.set(syncKey, atSec);
              vf._subSyncShift.set(syncKey, res.shiftMs); capMap(vf._subSyncShift, 24);
              // The newest correction outlives a move to another minute, for a rebuilt player's reload.
              vf._subSyncLast = vf._subSyncLast || new Map();
              vf._subSyncLast.set(syncKey, { vtt: synced, shiftMs: res.shiftMs }); capMap(vf._subSyncLast, 12);
              subSyncByFile.set(subSyncFileKey(vf, syncKey), { vtt: synced, shiftMs: res.shiftMs, atSec }); capMap(subSyncByFile, 64);
              vf._subSyncFail.delete(syncKey);
              console.log(`[subsync ${vf.id}] moved the words ${secs}s ${dir} (heard ${mmss(res.originSec)} to ${mmss(res.originSec + 30)}, ${res.cues} lines, ${res.agreed === 2 ? 'two slices agree' : 'one slice'}; ${costLine()})`);
              story.noteMount(vf.id, `subtitle sync moved the words ${secs}s ${dir} (${costLine()})`);
              if (res.driftMsPer30s) {
                const line = `subtitle drifts ${Math.abs(res.driftMsPer30s)}ms every 30s (framerate mismatch) — stretched the whole file to match, anchored at ${mmss(atSec)}`;
                console.log(`[subsync ${vf.id}] ${line}`);
                story.noteMount(vf.id, line);
              }
              return synced;
            })
            // Only this job's own entry: a replaced job finishing late must not drop its successor.
            .catch((e) => {
              if (e && !e.stopped) story.noteMount(vf.id, `subtitle sync verdict: gave up (${costLine()})`);
              else if (e && e.stopped) story.noteMount(vf.id, `subtitle sync stopped (${costLine()})`);
              // A job stopped because nobody came back within the grace counts as a try toward the
              // per-mount stop, so cut asks cannot pull audio again and again (gate fault 6).
              if (e && e.stopped && work.cutStopped) {
                const prev = vf._subSyncFail.get(syncKey) || { tries: 0, total: 0, timedOut: false, atSec };
                if (prev.failedWork !== work) {
                  vf._subSyncFail.set(syncKey, { ...prev, tries: (prev.tries || 0) + 1, total: (prev.total || 0) + 1,
                    failedWork: work, at: Date.now(), atSec });
                  capMap(vf._subSyncFail, 24);
                }
              }
              throw e;
            })
            .finally(() => {
              clearTimeout(work.cutTimer);
              if (vf._osInflight.get(syncKey) === work) vf._osInflight.delete(syncKey);
            });
          work.waiters = 0;
          work.stop = () => stopper.abort();
          // A cut ask stops the job only after a grace, so the asker's retry can rejoin it.
          work.stopAfterGrace = () => {
            clearTimeout(work.cutTimer);
            work.cutTimer = setTimeout(() => {
              if (work.waiters > 0) return;
              work.cutStopped = true;
              stopper.abort();
            }, Math.max(0, Number(subSyncEngine.cutGraceMs) || 0));
            if (work.cutTimer.unref) work.cutTimer.unref();
          };
          vf._osInflight.set(syncKey, work);
        }
        const attempt = vf._osInflight.get(syncKey);
        // A cut ask: when the last client waiting on this job leaves, the job stops after a grace,
        // unless an ask comes back in time and rejoins it (gate fault 6).
        attempt.waiters = (attempt.waiters || 0) + 1;
        clearTimeout(attempt.cutTimer);
        let waiting = true;
        const leave = () => {
          if (!waiting) return;
          waiting = false;
          attempt.waiters -= 1;
          if (attempt.waiters <= 0 && !ctx.res.writableEnded) {
            if (attempt.stopAfterGrace) attempt.stopAfterGrace();
            else if (attempt.stop) attempt.stop();
          }
        };
        ctx.res.once('close', leave);
        try { await attempt; } catch (e) {
          if (e && e.stopped) { waiting = false; attempt.waiters -= 1; ctx.res.off('close', leave); return send(ctx.res, 200, shift ? shiftVtt(vtt, shift) : vtt, { 'content-type': 'text/vtt; charset=utf-8', 'x-triboon-subsync': 'pending' }); }
          const msg = String(e && e.message || e);
          const prev = vf._subSyncFail.get(syncKey) || { tries: 0, total: 0, timedOut: false, atSec };
          // Every waiter on one shared attempt lands here; count the attempt once.
          if (prev.failedWork !== attempt) {
            vf._subSyncFail.set(syncKey, { tries: prev.tries + 1, total: (prev.total || 0) + 1, failedWork: attempt,
              disagree: (prev.disagree || 0) + (/witnesses disagree/i.test(msg) ? 1 : 0),
              timedOut: prev.timedOut || /timed out|took too long/i.test(msg), at: Date.now(), atSec });
            capMap(vf._subSyncFail, 24);
            console.error(`[subsync ${vf.id}] ${msg.slice(0, 160)}`);
            story.noteMount(vf.id, `subtitle sync failed — ${msg.slice(0, 160)}`);
            if ((vf._subSyncFail.get(syncKey).disagree || 0) === 2) {
              console.log(`[subsync ${vf.id}] two minutes disagree: the words could not be lined up with the sound, so they are left as they were`);
            }
          }
        }
      }
      const synced = vf._osCache.get(syncKey);
      if (synced) return send(ctx.res, 200, shift ? shiftVtt(synced, shift) : synced,
        { 'content-type': 'text/vtt; charset=utf-8', 'x-triboon-subsync': 'corrected',
          'x-triboon-subsync-shift': String(vf._subSyncShift.get(syncKey) ?? 0) });
      if (syncTerminal()) {
        return send(ctx.res, 200, shift ? shiftVtt(vtt, shift) : vtt, failedHeaders());
      }
    }
    // Tell the player whether an automatic background sync is worth requesting: 'pending' = not a
    // confident match and alass is available; 'failed' = sync definitively failed (stop asking);
    // 'synced' = already matched (skip); else 'unavailable'.
    const _sfAudio = Math.max(0, Math.min(15, parseInt(ctx.url.searchParams.get('audio') || '0', 10) || 0));
    const _sf = vf._subSyncFail.get(`${cacheKey}:synced:a${_sfAudio}`);
    const syncHdr = looksSynced ? 'synced'
      : (_sf && (_sf.timedOut || _sf.tries >= 3 || (_sf.total || 0) >= 6 || (_sf.disagree || 0) >= 2)) ? 'failed'
      : (subSyncEngine.detect() && vf._subSyncState.has(cacheKey) ? 'pending' : 'unavailable');
    vf._subReadyNoted = vf._subReadyNoted || new Set();
    if (!vf._subReadyNoted.has(cacheKey)) {
      vf._subReadyNoted.add(cacheKey);
      const line = `subtitle ready ${lang} ${variant ? 'menu' : 'auto'} in ${Date.now() - subT0} ms, sync ${syncHdr}`;
      console.log(`[subs] ${line}`);
      story.noteMount(vf.id, line);
    }
    sendSubtitleText(ctx, vtt, shift, {
      'x-triboon-subsync': syncHdr,
      ...(syncHdr === 'failed' && (_sf.disagree || 0) >= 2 ? { 'x-triboon-subsync-reason': 'misfit' } : {}),
    });
  },

  // Embedded subtitle track → WebVTT. ffmpeg must read the whole stream (subs are interleaved),
  // so this can take a while the first time on a big release; the result is cached per track.
  // Trickplay: one small JPEG near the requested second, from an in-memory LRU. Generation reads
  // the mount through the local stream route at BACKGROUND priority, so scrub thumbnails can never
  // outrank player bytes (the lane contract). Bucketed to 10s so a drag across a scene reuses
  // frames instead of spawning ffmpeg per pixel; concurrent requests for one bucket share one job.
  thumbAt: async (ctx) => {
    if (!streamScopeOk(ctx, ctx.m[1])) return send(ctx.res, 401, { error: 'token not valid for this stream' });
    const vf = mounts.get(ctx.m[1]);
    if (!vf) return send(ctx.res, 404, { error: 'mount not found' });
    if (!mountAccessOk(ctx, vf)) return send(ctx.res, 404, { error: 'mount not found' });
    if (!detectFfmpeg()) return send(ctx.res, 404, { error: 'ffmpeg not available' });
    const at = Math.max(0, parseFloat(ctx.url.searchParams.get('at') || '0') || 0);
    const bucket = Math.floor(at / 10) * 10;
    const key = `${vf.id}:${bucket}`;
    global.__thumbCache = global.__thumbCache || new Map();
    global.__thumbJobs = global.__thumbJobs || new Map();
    const cache = global.__thumbCache;
    let buf = cache.get(key);
    if (buf) { cache.delete(key); cache.set(key, buf); } // LRU refresh
    else {
      let job = global.__thumbJobs.get(key);
      if (!job) {
        if (global.__thumbJobs.size >= 4) return send(ctx.res, 404, { error: 'thumbnail busy' });
        job = (async () => {
          const out = path.join(require('os').tmpdir(), `triboon-thumb-${key.replace(/[^a-z0-9]/gi, '_')}-${process.pid}.jpg`);
          try {
            const selfUrl = localMediaInput(vf) || `http://127.0.0.1:${server.address().port}/api/stream/${vf.id}?t=${auth.streamToken(ctx.claims.uid, vf.id)}&priority=background`;
            const ok = await makeThumb(selfUrl, out, bucket);
            if (!ok) return null;
            const b = fs.readFileSync(out);
            while (cache.size >= 200) cache.delete(cache.keys().next().value); // ~200 thumbs ≈ a few MB
            cache.set(key, b);
            return b;
          } catch { return null; }
          finally { try { fs.unlinkSync(out); } catch {} }
        })().finally(() => global.__thumbJobs.delete(key));
        global.__thumbJobs.set(key, job);
      }
      buf = await job;
    }
    if (!buf) return send(ctx.res, 404, { error: 'thumbnail unavailable' });
    ctx.res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'private, max-age=3600', 'content-length': buf.length });
    ctx.res.end(buf);
  },

  subtitle: async (ctx) => {
    if (!streamScopeOk(ctx, ctx.m[1])) return send(ctx.res, 401, { error: 'token not valid for this stream' });
    const vf = mounts.get(ctx.m[1]);
    if (!vf) return send(ctx.res, 404, { error: 'mount not found' });
    if (!mountAccessOk(ctx, vf)) return send(ctx.res, 404, { error: 'mount not found' });
    if (!vf.streamable) return send(ctx.res, 409, { error: 'mount is not streamable' });
    if (!detectFfmpeg()) return send(ctx.res, 503, { error: 'ffmpeg not available' });
    vf._touched = Date.now();
    const track = parseInt(ctx.m[2], 10) || 0;
    try {
      const mode = String(ctx.url.searchParams.get('mode') || '').toLowerCase();
      if (mode === 'prewarm') {
        ensureSubtitleVtt(vf, track, ctx.claims.uid, { mode }).catch((e) => {
          console.error(`[subtitle ${vf.id}:${track}] prewarm failed: ${String(e && e.message || e).slice(0, 200)}`);
        });
        return send(ctx.res, 202, { ok: true, status: 'prewarming' });
      }
      // No vf here on purpose: this is the per-REQUEST wait (flat ~120s floor for a manual pick,
      // ~8s at startup). The extraction JOB has its own stall watchdog (ensureSubtitleVtt) and
      // survives disconnects. Both modes answer 504 "still preparing" when the wait runs out while
      // the job keeps running — a manual pick used to `await job` past its own socket budget, so a
      // slow (not dead) extraction surfaced as a dropped connection instead of a pollable "not yet".
      const waitMs = mode === 'startup' ? embeddedSubtitleStartupWaitMs() : embeddedSubtitleTimeoutMs(mode);
      extendSubtitleResponseTimeout(ctx, waitMs + 15000);
      const job = ensureSubtitleVtt(vf, track, ctx.claims.uid, { mode });
      const vtt = await waitForSubtitleStartup(job, waitMs);
      if (!ctx.res.writableEnded) sendSubtitleText(ctx, vtt, 0);
    } catch (e) {
      if (e && e.code === 'SUBTITLE_PREPARING') {
        if (!ctx.res.writableEnded) send(ctx.res, 504, { error: 'subtitle still preparing', detail: 'built-in subtitles are still preparing' });
      } else if (!ctx.res.writableEnded) {
        send(ctx.res, 502, { error: 'subtitle extraction failed', detail: String(e.message).slice(0, 200) });
      }
    }
  },

  // The file's own subtitle track (brief 143): the lines read so far out of the file's Matroska
  // bytes, as WebVTT on the movie's own clock. The list grows while the picture plays: a client reads
  // again. `at` (seconds) lets a local file be read ahead of the picture. NO_SIDE: this file is not
  // Matroska (or its track is not text), so the client goes online.
  filesub: async (ctx) => {
    if (!streamScopeOk(ctx, ctx.m[1])) return send(ctx.res, 401, { error: 'token not valid for this stream' });
    const vf = mounts.get(ctx.m[1]);
    if (!vf) return send(ctx.res, 404, { error: 'mount not found' });
    if (!mountAccessOk(ctx, vf)) return send(ctx.res, 404, { error: 'mount not found' });
    const tap = mountSubtitleTap(vf);
    if (!tap) return send(ctx.res, 404, { error: 'no file subtitles for this play', code: 'NO_SIDE' });
    vf._touched = Date.now();
    await ensureSubtitleTapHeader(vf, tap);
    if (tap.notMkv) return send(ctx.res, 404, { error: 'no file subtitles for this play', code: 'NO_SIDE' });
    const rel = parseInt(ctx.m[2], 10);
    const track = tap.header && tap.header.subs[rel];
    if (tap.header && !(track && track.text)) return send(ctx.res, 404, { error: 'track not carried', code: 'NO_TRACK' });
    const at = parseFloat(ctx.url.searchParams.get('at'));
    if (Number.isFinite(at)) {
      const job = readLocalSubtitlesAhead(vf, tap, at);
      // The first ask after a seek waits a moment for the lines at the picture.
      if (job) await Promise.race([job, new Promise((r) => setTimeout(r, 1500))]);
    }
    send(ctx.res, 200, tap.header ? tap.vtt(rel) : 'WEBVTT\n\n', {
      'content-type': 'text/vtt; charset=utf-8',
      'cache-control': 'no-store',
    });
  },

  // ---- Music (YouTube Music via yt-dlp) ----
  musicHome: async (ctx) => {
    if (throttleUserRoute(ctx, 'music-home', { max: 40, windowMs: 60000, lockMs: 15000 })) return;
    if (!ytmusic.detectYtdlp()) return send(ctx.res, 503, { error: 'yt-dlp is not installed on the server' });
    const catalog = !!ytmusic.detectYtMusicApi();
    const chartShelves = await loadMusicChartResponses(ctx.user.id, { wait: false });
    const chartHomeShelves = chartShelves.map((s) => ({
      ...s,
      id: 'top-songs-week',
      title: 'Top songs this week',
    }));
    // Personalised "For you" rows from the user's own YouTube Music home — only when linked and
    // ytmusicapi is present. Non-blocking after the first warm-up: cold loads return [] now and
    // the client backfills via personalPending. Degrades to generic charts if it ever fails.
    const cookies = catalog ? cookiesFor(ctx.user.id) : null;
    let personalShelves = [];
    let personalPending = false;
    if (cookies) {
      personalShelves = await loadPersonalHomeShelves(ctx.user.id, cookies, { wait: false }) || [];
      personalPending = !personalShelves.length; // cold cache → warming in the background
    }
    const feed = musicHomeFeedShelves();
    const personalSlot = feed.filter((s) => s.kind === 'personal');
    const genericFeed = feed.filter((s) => s.kind !== 'personal');
    const shelves = [
      ...personalSlot,      // "Your playlists" (liked + playlists) always first
      ...personalShelves,   // taste-based rows from get_home
      ...genericFeed,       // weekly picks
      ...chartHomeShelves,  // top songs this week
    ];
    send(ctx.res, 200, {
      version: 2,
      generatedAt: new Date().toISOString(),
      catalog,
      mode: catalog ? 'catalog' : 'basic',
      chartsPending: chartHomeShelves.length < MUSIC_CHARTS.length,
      personalPending,
      order: shelves.map((s) => s.id),
      shelves,
    });
  },
  musicCharts: async (ctx) => {
    if (throttleUserRoute(ctx, 'music-charts', { max: 40, windowMs: 60000, lockMs: 15000 })) return;
    if (!ytmusic.detectYtdlp()) return send(ctx.res, 503, { error: 'yt-dlp is not installed on the server' });
    const charts = await loadMusicChartResponses(ctx.user.id);
    send(ctx.res, 200, { charts });
  },
  musicSearch: async (ctx) => {
    if (throttleUserRoute(ctx, 'music-search', { max: 40, windowMs: 60000, lockMs: 15000 })) return;
    if (!ytmusic.detectYtdlp()) return send(ctx.res, 503, { error: 'yt-dlp is not installed on the server' });
    const q = ctx.url.searchParams.get('q') || '';
    const limit = Math.max(1, Math.min(40, parseInt(ctx.url.searchParams.get('limit') || '40', 10) || 40));
    if (!q.trim()) return send(ctx.res, 200, { results: [] });
    const pf = ctx.url.searchParams.get('_pf');
    const matLevel = profileLevelFor(ctx.user, pf !== null ? pf : null, ctx);
    if (isExplicitTextForLevel(matLevel, q)) return send(ctx.res, 200, { results: [] });
    try {
      const cookies = cookiesFor(ctx.user.id);
      const raw = await loadMusicSearch(q, {
        limit,
        cookiesPath: cookies,
        scope: cookies ? `user:${ctx.user.id}` : 'public',
      });
      const results = matLevel <= 2
        ? (raw || []).filter((r) => !isExplicitTextForLevel(matLevel, `${(r && r.title) || ''} ${(r && r.artist) || ''} ${(r && r.album) || ''}`))
        : raw;
      // Mint a per-track stream token so the client can build playable URLs without a round-trip.
      send(ctx.res, 200, {
        results: results.map((r) => tokenizedMusicTrack(ctx.user.id, r)),
      });
    } catch (e) { send(ctx.res, 502, { error: 'music search failed', detail: String(e.message).slice(0, 160) }); }
  },
  musicRadio: async (ctx) => {
    if (throttleUserRoute(ctx, 'music-radio', { max: 40, windowMs: 60000, lockMs: 15000 })) return;
    if (!ytmusic.detectYtdlp()) return send(ctx.res, 503, { error: 'yt-dlp is not installed on the server' });
    if (!ytmusic.detectYtMusicApi()) return send(ctx.res, 503, { error: 'ytmusicapi is not installed on the server' });
    try {
      const limit = Math.max(1, Math.min(40, parseInt(ctx.url.searchParams.get('limit') || '24', 10) || 24));
      const r = await ytmusic.watchQueue(ctx.m[1], { limit });
      send(ctx.res, 200, {
        playlistId: r.playlistId || null,
        results: (r.tracks || []).map((t) => tokenizedMusicTrack(ctx.user.id, t)),
      });
    } catch (e) { send(ctx.res, 502, { error: 'music radio failed', detail: String(e.message).slice(0, 160) }); }
  },
  musicLyrics: async (ctx) => {
    if (throttleUserRoute(ctx, 'music-lyrics', { max: 40, windowMs: 60000, lockMs: 15000 })) return;
    if (!ytmusic.detectYtMusicApi()) return send(ctx.res, 503, { error: 'ytmusicapi is not installed on the server' });
    try {
      const r = await ytmusic.trackLyrics(ctx.m[1], { cookiesPath: cookiesFor(ctx.user.id) });
      send(ctx.res, 200, {
        lyrics: r.lyrics || '',
        timed: r.timed || null,
        source: r.source || null,
        liked: !!r.liked,
      });
    } catch (e) { send(ctx.res, 502, { error: 'lyrics failed to load', detail: String(e.message).slice(0, 160) }); }
  },
  musicLike: async (ctx) => {
    if (throttleUserRoute(ctx, 'music-like', { max: 40, windowMs: 60000, lockMs: 15000 })) return;
    const body = await readJson(ctx.req);
    const id = String((body && body.id) || '');
    if (!/^[\w-]{11}$/.test(id)) return send(ctx.res, 400, { error: 'id required' });
    const cookies = cookiesFor(ctx.user.id);
    const hasGoogle = hasGoogleMusicToken(ctx.user.id);
    if (!cookies && !hasGoogle) return send(ctx.res, 403, { error: 'Link YouTube Music in Preferences to like songs.' });
    if (cookies && ytmusic.detectYtMusicApi()) {
      try {
        const r = await ytmusic.rateSong(id, body.liked !== false, { cookiesPath: cookies });
        return send(ctx.res, 200, { liked: !!r.liked });
      } catch (e) {
        if (!hasGoogle) {
          if (e && e.code === 'NOT_LINKED') return send(ctx.res, 403, { error: 'Link YouTube Music in Preferences to like songs.' });
          return send(ctx.res, 502, { error: 'could not like that track', detail: String(e.message).slice(0, 160) });
        }
      }
    }
    if (hasGoogle) {
      try {
        const accessToken = await getValidGoogleMusicAccessToken(ctx.user.id);
        const r = await ytmusic.googleRateSong(accessToken, id, body.liked !== false);
        return send(ctx.res, 200, { liked: !!r.liked });
      } catch (e) {
        return send(ctx.res, 502, { error: 'could not like that track', detail: String(e.message).slice(0, 160) });
      }
    }
    if (!ytmusic.detectYtMusicApi()) return send(ctx.res, 503, { error: 'ytmusicapi is not installed on the server' });
    send(ctx.res, 403, { error: 'Link YouTube Music in Preferences to like songs.' });
  },

  // Range-proxy Music audio or a TMDB trailer: resolve (cached) the googlevideo URL, then pipe
  // its bytes with the client's Range header. googlevideo URLs are IP-locked + expire, so a
  // 403/410 means "stale" — we re-resolve and retry rather than failing the scrub.
  proxyResolvedYoutube(ctx, id, resolveFn, failLabel, { rejectHls = false } = {}) {
    // Disable HTTP idle timeout so pausing Music/trailers >30s never severs the socket.
    try { ctx.req.setTimeout(0); ctx.res.setTimeout(0); if (ctx.req.socket) ctx.req.socket.setTimeout(0); } catch {}
    const isHead = ctx.req.method === 'HEAD';
    const range = ctx.req.headers.range || null;
    const MAX_STREAM_ATTEMPTS = 3;
    let activeUpstream = null;
    let closed = false;
    ctx.res.once('close', () => {
      if (!ctx.res.writableEnded) {
        closed = true;
        if (activeUpstream) { try { activeUpstream.destroy(); } catch {} activeUpstream = null; }
      }
    });
    const retryLater = (attempt) => setTimeout(() => { if (!closed && !ctx.res.destroyed) pipeFrom(attempt + 1); }, 400 * (attempt + 1));
    const pipeFrom = async (attempt = 0) => {
      if (closed || ctx.res.destroyed) return;
      const force = attempt > 0;
      const lastResort = attempt + 1 >= MAX_STREAM_ATTEMPTS;
      const cookiesPath = lastResort ? null : cookiesFor(ctx.claims.uid); // public re-resolve as the last try
      let rec;
      try { rec = await resolveFn(id, { cookiesPath, force }); }
      catch (e) {
        if (attempt + 1 < MAX_STREAM_ATTEMPTS && !ctx.res.headersSent && !closed && !ctx.res.destroyed) return void retryLater(attempt);
        if (!ctx.res.headersSent && !closed && !ctx.res.destroyed) send(ctx.res, 502, { error: `could not resolve ${failLabel}`, detail: String(e.message).slice(0, 160) });
        return;
      }
      if (closed || ctx.res.destroyed) return;
      // Local faststart-remuxed trailer MP4 (lossless 720p/1080p H.264+AAC): serve directly with
      // full HTTP 206 Partial Content Range support so Apple AVPlayer, Safari, Roku, Android TV,
      // and web browsers all play and seek cleanly without YouTube PO-Token 403s.
      if (rec && rec.localFile) {
        let st;
        try { st = fs.statSync(rec.localFile); } catch { st = null; }
        if (!st || !st.isFile() || st.size <= 0) {
          if (attempt + 1 < MAX_STREAM_ATTEMPTS && !ctx.res.headersSent) return void retryLater(attempt);
          if (!ctx.res.headersSent) send(ctx.res, 502, { error: `${failLabel} cache expired` });
          return;
        }
        const total = st.size;
        let start = 0, end = total - 1, status = 200;
        if (range) {
          const m = /^bytes=(\d*)-(\d*)$/i.exec(String(range).trim());
          if (!m) {
            ctx.res.writeHead(416, { 'content-range': `bytes */${total}` });
            ctx.res.end();
            return;
          }
          if (m[1] === '' && m[2] !== '') {
            const suffix = Math.min(total, parseInt(m[2], 10) || 0);
            start = Math.max(0, total - suffix);
            end = total - 1;
          } else {
            start = parseInt(m[1], 10) || 0;
            end = m[2] !== '' ? Math.min(total - 1, parseInt(m[2], 10)) : total - 1;
          }
          if (start >= total || start > end) {
            ctx.res.writeHead(416, { 'content-range': `bytes */${total}` });
            ctx.res.end();
            return;
          }
          status = 206;
        }
        const headers = {
          'content-type': rec.mime || 'video/mp4',
          'accept-ranges': 'bytes',
          'content-length': String(end - start + 1),
          'cache-control': 'private, no-store',
        };
        if (status === 206) headers['content-range'] = `bytes ${start}-${end}/${total}`;
        ctx.res.writeHead(status, headers);
        if (isHead) { ctx.res.end(); return; }
        const rs = fs.createReadStream(rec.localFile, { start, end });
        activeUpstream = rs;
        rs.on('error', () => { try { ctx.res.destroy(); } catch {} });
        rs.pipe(ctx.res);
        return;
      }
      // Never serve raw .m3u8 text to an <audio> element (Chrome/Edge/Firefox/Android WebView
      // reject application/vnd.apple.mpegurl and cascade-skip the entire music queue).
      if (rejectHls && rec.mime === 'application/vnd.apple.mpegurl') {
        if (attempt + 1 < MAX_STREAM_ATTEMPTS && !ctx.res.headersSent) return void retryLater(attempt);
        if (!ctx.res.headersSent) send(ctx.res, 502, { error: 'no progressive audio stream available' });
        return;
      }
      const baseHeaders = {};
      for (const [k, v] of Object.entries(rec.headers || {})) {
        if (v !== undefined && v !== null && !/^host$/i.test(k)) baseHeaders[k] = String(v);
      }
      if (range) baseHeaders.range = range;
      let initialPrivate = false;
      try { initialPrivate = isPrivateIptvHost(cleanUrlHostForPolicy(new URL(rec.url).hostname)); } catch {}
      const requestHop = (rawUrl, hops = 0, prevOrigin = null) => {
        if (closed || ctx.res.destroyed) return;
        if (hops > 5) {
          if (!ctx.res.headersSent) send(ctx.res, 502, { error: 'too many upstream redirects' });
          return;
        }
        let u;
        try {
          u = new URL(rawUrl);
          if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('bad protocol');
          if (!initialPrivate && isPrivateIptvHost(cleanUrlHostForPolicy(u.hostname))) throw new Error('private host');
        } catch {
          if (!ctx.res.headersSent) send(ctx.res, 502, { error: `invalid ${failLabel} url` });
          return;
        }
        const hopHeaders = { ...baseHeaders };
        if (prevOrigin && u.origin !== prevOrigin) {
          delete hopHeaders.cookie;
          delete hopHeaders.authorization;
        }
        const client = u.protocol === 'http:' ? http : https;
        // Pin IPv4 to match yt-dlp --force-ipv4 so IP-locked googlevideo URLs never 403 on dual-stack hosts.
        const reqOpts = { method: isHead ? 'HEAD' : 'GET', headers: hopHeaders, family: 4 };
        const upstream = client.request(u, reqOpts, (up) => {
          // Follow 301/302/303/307/308 redirects (googlevideo load-balances via 302) instead of
          // serving a 0-byte 200 OK that makes <audio> fire ended and skip the whole queue.
          if ([301, 302, 303, 307, 308].includes(up.statusCode) && up.headers.location) {
            up.resume();
            let nextUrl = '';
            try { nextUrl = new URL(up.headers.location, u).toString(); } catch { nextUrl = ''; }
            return requestHop(nextUrl, hops + 1, u.origin);
          }
          // Disable idle timeout once headers arrive so pausing a song >25s never tears down the stream.
          try { upstream.setTimeout(0); } catch {}
          if ((up.statusCode === 403 || up.statusCode === 410) && attempt + 1 < MAX_STREAM_ATTEMPTS && !ctx.res.headersSent) {
            up.resume(); return void retryLater(attempt);
          }
          if (up.statusCode >= 400) { up.resume(); if (!ctx.res.headersSent) send(ctx.res, 502, { error: `upstream ${up.statusCode}` }); return; }
          const h = { 'content-type': rec.mime, 'accept-ranges': 'bytes', 'cache-control': 'private, no-store' };
          for (const k of ['content-length', 'content-range']) if (up.headers[k]) h[k] = up.headers[k];
          ctx.res.writeHead(up.statusCode === 206 ? 206 : 200, h);
          if (isHead) { up.resume(); ctx.res.end(); return; }
          up.on('error', () => { try { ctx.res.destroy(); } catch {} });
          up.pipe(ctx.res);
        });
        activeUpstream = upstream;
        upstream.setTimeout(20000, () => { try { upstream.destroy(new Error('upstream timeout')); } catch {} });
        upstream.on('error', () => {
          if (closed || ctx.res.destroyed) return;
          if (!ctx.res.headersSent && attempt + 1 < MAX_STREAM_ATTEMPTS) return void retryLater(attempt);
          if (!ctx.res.headersSent) send(ctx.res, 502, { error: `upstream ${failLabel} error` });
          else { try { ctx.res.destroy(); } catch {} }
        });
        upstream.end();
      };
      requestHop(rec.url, 0);
    };
    pipeFrom(0);
  },
  musicToken: async (ctx) => {
    const id = ctx.m[1];
    send(ctx.res, 200, { streamUrl: `/api/music/stream/${id}?t=${auth.streamToken(ctx.user.id, `music:${id}`)}` });
  },
  musicStream: async (ctx) => {
    const id = ctx.m[1];
    if (ctx.claims.scope !== 'stream' || ctx.claims.sub !== `music:${id}`) return send(ctx.res, 401, { error: 'token not valid for this track' });
    if (!ytmusic.detectYtdlp()) return send(ctx.res, 503, { error: 'yt-dlp not available' });
    H.proxyResolvedYoutube(ctx, id, (trackId, opts) => ytmusic.resolveStream(trackId, opts), 'track', { rejectHls: true });
  },
  // Mint the URL immediately and start yt-dlp in the background so Trailer is already warm
  // by the time the <video> hits /stream. That is the "Loading trailer" wait.
  trailerResolve: async (ctx) => {
    if (throttleUserRoute(ctx, 'trailer-resolve', { max: 40, windowMs: 60000, lockMs: 8000 })) return;
    if (!ytmusic.detectYtdlp()) return send(ctx.res, 503, { error: 'yt-dlp is not installed on the server' });
    const id = ctx.m[1];
    ytmusic.resolveVideoStream(id, { cookiesPath: cookiesFor(ctx.user.id) }).catch(() => {});
    send(ctx.res, 200, { streamUrl: `/api/trailer/stream/${id}?t=${auth.streamToken(ctx.user.id, `trailer:${id}`)}` });
  },
  trailerStream: async (ctx) => {
    const id = ctx.m[1];
    if (ctx.claims.scope !== 'stream' || ctx.claims.sub !== `trailer:${id}`) return send(ctx.res, 401, { error: 'token not valid for this trailer' });
    if (!ytmusic.detectYtdlp()) return send(ctx.res, 503, { error: 'yt-dlp not available' });
    H.proxyResolvedYoutube(ctx, id, (videoId, opts) => ytmusic.resolveVideoStream(videoId, opts), 'trailer');
  },
  trailerResolveVimeo: async (ctx) => {
    if (throttleUserRoute(ctx, 'trailer-resolve', { max: 40, windowMs: 60000, lockMs: 8000 })) return;
    if (!ytmusic.detectYtdlp()) return send(ctx.res, 503, { error: 'yt-dlp is not installed on the server' });
    const id = ctx.m[1];
    ytmusic.resolveVideoStream(id, { site: 'vimeo' }).catch(() => {});
    send(ctx.res, 200, { streamUrl: `/api/trailer/stream/vimeo/${id}?t=${auth.streamToken(ctx.user.id, `trailer:vimeo:${id}`)}` });
  },
  trailerStreamVimeo: async (ctx) => {
    const id = ctx.m[1];
    if (ctx.claims.scope !== 'stream' || ctx.claims.sub !== `trailer:vimeo:${id}`) return send(ctx.res, 401, { error: 'token not valid for this trailer' });
    if (!ytmusic.detectYtdlp()) return send(ctx.res, 503, { error: 'yt-dlp not available' });
    H.proxyResolvedYoutube(ctx, id, (videoId, opts) => ytmusic.resolveVideoStream(videoId, { ...opts, site: 'vimeo' }), 'trailer');
  },

  // Link state only — tokens and cookie text NEVER return to a client. Supports BOTH official
  // Google Cloud OAuth (TV-Device flow → YouTube Data API v3, auto-refreshing) AND long-lived
  // browser session imports (Netscape cookies.txt, raw headers, cURL, or browser.json).
  musicStatus: async (ctx) => {
    const s = settings.get();
    const cookieLinked = !!((s.ytCookies || {})[ctx.user.id]);
    const googleTok = (s.ytGoogleTokens || {})[ctx.user.id] || null;
    const googleConfigured = !!(s.ytGoogleClientId && s.ytGoogleClientSecret);
    const googleLinked = !!(googleTok && (googleTok.refresh_token || googleTok.access_token) && googleConfigured);
    const accountLinked = cookieLinked || googleLinked;
    const serverLinked = !accountLinked && !!cookiesFor(null);
    const issue = (s.ytCookieIssues || {})[ctx.user.id] || null;
    const ytdlp = ytmusic.detectYtdlp();
    const catalog = ytmusic.detectYtMusicApi();
    const authMethod = googleLinked && cookieLinked ? 'both'
      : (googleLinked ? 'google' : (cookieLinked ? 'cookies' : 'none'));
    send(ctx.res, 200, {
      ytdlp: !!ytdlp,
      ytdlpVersion: ytdlp ? ytdlp.version || null : null,
      catalog: !!catalog,
      catalogVersion: catalog ? catalog.version || null : null,
      linked: accountLinked || serverLinked,
      linkSource: accountLinked ? 'account' : (serverLinked ? 'server' : 'none'),
      authMethod,
      googleConfigured,
      googleLinked,
      cookieLinked,
      googleAccount: googleLinked && googleTok.accountName ? String(googleTok.accountName) : null,
      needsRelink: !!(cookieLinked && !googleLinked && issue),
      linkIssue: cookieLinked && issue ? { at: issue.at || 0, message: String(issue.message || '').slice(0, 160) } : null,
    });
  },

  // Start Google Cloud OAuth TV-Device sign-in (google.com/device + short code).
  musicGoogleStart: async (ctx) => {
    if (throttleUserRoute(ctx, 'music-google-start', { max: 15, windowMs: 60000, lockMs: 30000 })) return;
    const s = settings.get();
    if (!s.ytGoogleClientId || !s.ytGoogleClientSecret) {
      return send(ctx.res, 400, { error: 'Google OAuth is not configured on this server yet — ask your admin to add a Google Cloud Client ID & Secret in Settings → Integrations.' });
    }
    try {
      const code = await ytmusic.startGoogleDeviceAuth({ clientId: s.ytGoogleClientId });
      ytGooglePending.set(ctx.user.id, {
        deviceCode: code.deviceCode,
        expiresAt: Date.now() + code.expiresIn * 1000,
        interval: code.interval,
      });
      send(ctx.res, 200, {
        userCode: code.userCode,
        url: code.verificationUrl,
        expiresIn: code.expiresIn,
        interval: code.interval,
      });
    } catch (e) {
      send(ctx.res, 502, { error: String(e.message || 'could not start Google sign-in').slice(0, 220) });
    }
  },
  // Poll the pending Google TV-Device sign-in and store encrypted auto-refreshing tokens.
  musicGooglePoll: async (ctx) => {
    if (throttleUserRoute(ctx, 'music-google-poll', { max: 90, windowMs: 60000, lockMs: 10000 })) return;
    const pend = ytGooglePending.get(ctx.user.id);
    if (!pend || Date.now() > pend.expiresAt) {
      ytGooglePending.delete(ctx.user.id);
      return send(ctx.res, 200, { state: 'expired' });
    }
    const s = settings.get();
    if (!s.ytGoogleClientId || !s.ytGoogleClientSecret) return send(ctx.res, 400, { error: 'Google OAuth not configured' });
    try {
      const res = await ytmusic.pollGoogleDeviceAuth({
        clientId: s.ytGoogleClientId,
        clientSecret: s.ytGoogleClientSecret,
        deviceCode: pend.deviceCode,
      });
      if (res.state === 'pending') return send(ctx.res, 200, { state: 'pending', slowDown: !!res.slowDown });
      ytGooglePending.delete(ctx.user.id);
      if (res.state !== 'linked' || !res.token) return send(ctx.res, 200, { state: res.state || 'expired' });
      const accountName = await ytmusic.googleChannelInfo(res.token.access_token).catch(() => null);
      settings.update((cur) => ({
        ...cur,
        ytGoogleTokens: {
          ...(cur.ytGoogleTokens || {}),
          [ctx.user.id]: { ...res.token, accountName, linkedAt: Date.now() },
        },
      }));
      clearMusicPlaylistCaches(ctx.user.id);
      send(ctx.res, 200, { state: 'linked', account: accountName });
    } catch (e) {
      send(ctx.res, 502, { error: String(e.message || 'Google sign-in check failed').slice(0, 200) });
    }
  },

  // Import a browser session — accepts Netscape cookies.txt, raw Cookie/Request headers,
  // Copy as cURL, OR ytmusicapi browser.json, and normalizes to Netscape cookies.txt.
  musicLink: async (ctx) => {
    const b = await readJson(ctx.req);
    const raw = String(b.cookies || '').slice(0, 256 * 1024);
    const parsed = ytmusic.normalizeSessionInput(raw);
    if (!parsed.ok) return send(ctx.res, 400, { error: parsed.error });
    settings.update((s) => {
      const issues = { ...(s.ytCookieIssues || {}) }; delete issues[ctx.user.id];
      return { ...s, ytCookies: { ...(s.ytCookies || {}), [ctx.user.id]: parsed.cookies }, ytCookieIssues: issues };
    });
    clearMusicPlaylistCaches(ctx.user.id);
    dropCookieFile(ctx.user.id); // re-materialize with the fresh text on next use
    send(ctx.res, 200, { linked: true, format: parsed.format, hasAuth: !!parsed.hasAuth });
  },
  musicUnlink: async (ctx) => {
    const b = await readJson(ctx.req).catch(() => ({}));
    const target = String((b && b.method) || 'all');
    settings.update((s) => {
      const cookies = { ...(s.ytCookies || {}) };
      const issues = { ...(s.ytCookieIssues || {}) };
      const gtoks = { ...(s.ytGoogleTokens || {}) };
      if (target === 'all' || target === 'cookies') { delete cookies[ctx.user.id]; delete issues[ctx.user.id]; }
      if (target === 'all' || target === 'google') { delete gtoks[ctx.user.id]; }
      return { ...s, ytCookies: cookies, ytCookieIssues: issues, ytGoogleTokens: gtoks };
    });
    if (target === 'all' || target === 'google') ytGooglePending.delete(ctx.user.id);
    clearMusicPlaylistCaches(ctx.user.id);
    if (target === 'all' || target === 'cookies') dropCookieFile(ctx.user.id);
    const after = settings.get();
    const stillLinked = !!((after.ytCookies || {})[ctx.user.id]) || hasGoogleMusicToken(ctx.user.id);
    send(ctx.res, 200, { linked: stillLinked });
  },
  // Live test for the user's connected YouTube Music account (Google OAuth and/or Browser Session).
  musicTest: async (ctx) => {
    if (throttleUserRoute(ctx, 'music-test', { max: 20, windowMs: 60000, lockMs: 15000 })) return;
    const cookies = cookiesFor(ctx.user.id);
    const hasGoogle = hasGoogleMusicToken(ctx.user.id);
    if (!cookies && !hasGoogle) return send(ctx.res, 400, { ok: false, error: 'YouTube Music is not connected yet.' });
    const results = { ok: false, google: null, cookies: null };
    if (hasGoogle) {
      try {
        const accessToken = await getValidGoogleMusicAccessToken(ctx.user.id);
        const pls = await ytmusic.googleListPlaylists(accessToken, { limit: 12 });
        results.google = { ok: true, playlists: pls.length };
        results.ok = true;
      } catch (e) {
        results.google = { ok: false, error: String(e.message || e).slice(0, 160) };
      }
    }
    if (cookies) {
      try {
        const pls = await ytmusic.listPlaylists({ cookiesPath: cookies, limit: 12 });
        clearYtmIssue(ctx.user.id);
        results.cookies = { ok: true, playlists: pls.length };
        results.ok = true;
      } catch (e) {
        results.cookies = { ok: false, error: String(e.message || e).slice(0, 160) };
      }
    }
    send(ctx.res, results.ok ? 200 : 502, results);
  },

  // The user's own playlists (chips on the Music page). Prefers Browser Session when present
  // (full YTM library), and seamlessly uses Google Cloud OAuth (YouTube Data API v3) either as
  // primary when only Google is linked or as an automatic zero-expiry fallback if cookies expire.
  musicPlaylists: async (ctx) => {
    if (throttleUserRoute(ctx, 'music-playlists', { max: 40, windowMs: 60000, lockMs: 15000 })) return;
    if (!ytmusic.detectYtdlp()) return send(ctx.res, 503, { error: 'yt-dlp is not installed on the server' });
    const cookies = cookiesFor(ctx.user.id);
    const hasGoogle = hasGoogleMusicToken(ctx.user.id);
    if (!cookies && !hasGoogle) return send(ctx.res, 200, { linked: false, playlists: [] });
    let cookieErr = null;
    if (cookies) {
      try {
        const playlists = await loadUserMusicPlaylists(ctx.user.id, 'account', () => ytmusic.listPlaylists({
          cookiesPath: cookies,
          limit: MUSIC_PLAYLIST_LIST_LIMIT,
        }));
        clearYtmIssue(ctx.user.id);
        return send(ctx.res, 200, { linked: true, linkSource: 'account', authMethod: 'cookies', playlists });
      } catch (e) {
        cookieErr = e;
        if ((settings.get().ytCookies || {})[ctx.user.id]) {
          settings.update((s) => ({
            ...s,
            ytCookieIssues: { ...(s.ytCookieIssues || {}), [ctx.user.id]: { at: Date.now(), message: String(e.message || e).slice(0, 160) } },
          }));
        }
      }
    }
    if (hasGoogle) {
      try {
        const playlists = await loadUserMusicPlaylists(ctx.user.id, 'google', async () => {
          const accessToken = await getValidGoogleMusicAccessToken(ctx.user.id);
          return ytmusic.googleListPlaylists(accessToken, { limit: MUSIC_PLAYLIST_LIST_LIMIT });
        });
        return send(ctx.res, 200, { linked: true, linkSource: 'account', authMethod: 'google', playlists });
      } catch (e) {
        return send(ctx.res, 502, { error: 'could not load your playlists from Google — try reconnecting in Preferences', detail: String(e.message).slice(0, 160) });
      }
    }
    send(ctx.res, 502, { error: 'could not load your playlists — the link may have expired (re-export cookies in Preferences)', detail: String((cookieErr && cookieErr.message) || 'failed').slice(0, 160) });
  },
  musicPlaylist: async (ctx) => {
    if (throttleUserRoute(ctx, 'music-playlist', { max: 40, windowMs: 60000, lockMs: 15000 })) return;
    if (!ytmusic.detectYtdlp()) return send(ctx.res, 503, { error: 'yt-dlp is not installed on the server' });
    const limit = Math.max(1, Math.min(100, parseInt(ctx.url.searchParams.get('limit') || '50', 10) || 50));
    const offset = Math.max(0, parseInt(ctx.url.searchParams.get('offset') || '0', 10) || 0);
    const cookies = cookiesFor(ctx.user.id);
    const hasGoogle = hasGoogleMusicToken(ctx.user.id);
    const finish = (r) => {
      const tracks = (r.tracks || []).slice(0, limit);
      const hasMore = (r.tracks || []).length > limit;
      send(ctx.res, 200, {
        title: r.title,
        offset,
        limit,
        hasMore,
        nextOffset: hasMore ? offset + tracks.length : null,
        results: tracks.map((t) => tokenizedMusicTrack(ctx.user.id, t)),
      });
    };
    let lastErr = null;
    if (cookies) {
      try {
        const r = await ytmusic.playlistTracks(ctx.m[1], {
          cookiesPath: cookies,
          limit: limit + 1,
          offset,
        });
        return finish(r);
      } catch (e) { lastErr = e; }
    }
    if (hasGoogle) {
      try {
        const accessToken = await getValidGoogleMusicAccessToken(ctx.user.id);
        const r = await ytmusic.googlePlaylistTracks(accessToken, ctx.m[1], { limit: limit + 1, offset });
        return finish(r);
      } catch (e) { lastErr = e; }
    }
    if (!cookies) {
      try {
        const r = await ytmusic.playlistTracks(ctx.m[1], {
          cookiesPath: null,
          limit: limit + 1,
          offset,
        });
        return finish(r);
      } catch (e) { lastErr = e; }
    }
    send(ctx.res, 502, { error: 'playlist failed to load', detail: String((lastErr && lastErr.message) || 'failed').slice(0, 160) });
  },
});

// ---- YouTube Music account linking (per user, via an exported cookies.txt) ----
// The cookie text is a CREDENTIAL: it lives ENCRYPTED in SecureSettings (s.ytCookies[uid]),
// never round-trips to the UI, and is only materialized into a private temp file while the
// process runs (yt-dlp needs a file path). A hand-placed data/yt-cookies.txt still works as
// a server-wide fallback for headless setups.
function unlinkYtCookieMap(map) {
  for (const [, f] of map) {
    try { fs.unlinkSync(f.path); } catch {}
  }
  map.clear();
}
const YT_COOKIE_CLEANUP_KEY = Symbol.for('triboon.ytCookieCleanup');
const ytCookieCleanupState = globalThis[YT_COOKIE_CLEANUP_KEY] || (() => {
  const state = { maps: new Set() };
  process.on('exit', () => {
    for (const map of Array.from(state.maps)) unlinkYtCookieMap(map);
    state.maps.clear();
  });
  globalThis[YT_COOKIE_CLEANUP_KEY] = state;
  return state;
})();
const ytCookieFiles = new Map(); // uid -> { path, hash }
const ytGooglePending = new Map(); // uid -> { deviceCode, expiresAt, interval }
const ytGoogleRefreshInflight = new Map(); // uid -> Promise<string>
ytCookieCleanupState.maps.add(ytCookieFiles);
function hasGoogleMusicToken(uid) {
  if (!uid) return false;
  const s = settings.get();
  if (!s.ytGoogleClientId || !s.ytGoogleClientSecret) return false;
  const t = (s.ytGoogleTokens || {})[uid];
  return !!(t && (t.refresh_token || t.access_token));
}
async function getValidGoogleMusicAccessToken(uid) {
  const s = settings.get();
  const tok = (s.ytGoogleTokens || {})[uid];
  if (!tok || (!tok.access_token && !tok.refresh_token)) throw new Error('Google account is not linked');
  if (tok.access_token && tok.expires_at && Date.now() < tok.expires_at - 60000) return tok.access_token;
  if (!tok.refresh_token) return tok.access_token;
  if (!s.ytGoogleClientId || !s.ytGoogleClientSecret) throw new Error('Google OAuth client credentials missing');
  if (ytGoogleRefreshInflight.has(uid)) return ytGoogleRefreshInflight.get(uid);
  const job = (async () => {
    const fresh = await ytmusic.refreshGoogleOAuthToken({
      clientId: s.ytGoogleClientId,
      clientSecret: s.ytGoogleClientSecret,
      refreshToken: tok.refresh_token,
    });
    settings.update((cur) => ({
      ...cur,
      ytGoogleTokens: {
        ...(cur.ytGoogleTokens || {}),
        [uid]: { ...((cur.ytGoogleTokens || {})[uid] || {}), ...fresh },
      },
    }));
    return fresh.access_token;
  })().finally(() => {
    if (ytGoogleRefreshInflight.get(uid) === job) ytGoogleRefreshInflight.delete(uid);
  });
  ytGoogleRefreshInflight.set(uid, job);
  return job;
}
function cookiesFor(uid) {
  const all = settings.get().ytCookies || {};
  const text = uid && all[uid];
  if (!text) { // legacy/global fallback
    const p = path.join(DATA_DIR, 'yt-cookies.txt');
    try { return fs.statSync(p).size > 0 ? p : null; } catch { return null; }
  }
  const hash = require('crypto').createHash('sha1').update(text).digest('hex');
  const cur = ytCookieFiles.get(uid);
  if (cur && cur.hash === hash && fs.existsSync(cur.path)) return cur.path;
  const file = path.join(require('os').tmpdir(), `triboon-ytc-${require('crypto').randomBytes(6).toString('hex')}.txt`);
  fs.writeFileSync(file, text, { mode: 0o600 });
  if (cur) { try { fs.unlinkSync(cur.path); } catch {} }
  ytCookieFiles.set(uid, { path: file, hash });
  return file;
}
function dropCookieFile(uid) {
  const cur = ytCookieFiles.get(uid);
  if (cur) { try { fs.unlinkSync(cur.path); } catch {} ytCookieFiles.delete(uid); }
}
function cleanupYtCookieFiles() {
  unlinkYtCookieMap(ytCookieFiles);
  ytCookieCleanupState.maps.delete(ytCookieFiles);
}

// One extraction per (mount, track), shared by every requester and IMMUNE to client
// disconnects. The old per-request spawn was killed when the CC toggle closed the fetch —
// so the whole-file read restarted from zero on every retry and the cache never filled
// ("subtitles don't load until I turn them off and on"). Now the first request (or the
// play-time prefetch) starts ONE ffmpeg run; everyone else awaits the same promise.
function embeddedSubtitleTimeoutMs(mode = '', vf = null) {
  const configured = parseInt(process.env.TRIBOON_EMBEDDED_SUB_TIMEOUT_MS || '', 10);
  // The env override is a deliberate admin decision — honor it above the default cap (it used to
  // be clamped DOWN to 120s, making it impossible to extract embedded subs from big releases).
  // Only a sanity ceiling applies.
  if (Number.isFinite(configured) && configured > 0) return Math.max(15000, Math.min(30 * 60000, configured));
  // Text subs are interleaved through the WHOLE file, so ffmpeg must read the entire stream at
  // background priority. A flat 120s tops out around ~12GB — 4K remuxes (20-60GB) deterministically
  // timed out, wasting every byte pulled. Scale with the mount size at an assumed ~25MB/s
  // background throughput: floor 120s, cap 20min.
  const size = vf && Number(vf.size) || 0;
  return Math.max(120000, Math.min(20 * 60000, Math.round(size / (25 * 1024 * 1024) * 1000)));
}
// How long the extraction may go without a single ffmpeg progress tick or cue before it is
// declared dead. Background-priority reads behind a busy player are slow but never silent.
const EMBEDDED_SUB_STALL_MS = 90000;
function embeddedSubtitleStartupWaitMs() {
  const configured = parseInt(process.env.TRIBOON_EMBEDDED_SUB_STARTUP_WAIT_MS || '', 10);
  if (Number.isFinite(configured) && configured > 0) return Math.max(2000, Math.min(30000, configured));
  return 8000;
}
function extendSubtitleResponseTimeout(ctx, ms) {
  const timeoutMs = Math.max(30000, Math.min(180000, parseInt(ms, 10) || 30000));
  const socket = ctx.req && ctx.req.socket;
  let restored = false;
  const restore = () => {
    if (restored) return;
    restored = true;
    try { if (socket && !socket.destroyed) socket.setTimeout(30000); } catch {}
  };
  try { if (ctx.req && typeof ctx.req.setTimeout === 'function') ctx.req.setTimeout(timeoutMs); } catch {}
  try { if (ctx.res && typeof ctx.res.setTimeout === 'function') ctx.res.setTimeout(timeoutMs); } catch {}
  try { if (socket && typeof socket.setTimeout === 'function') socket.setTimeout(timeoutMs); } catch {}
  try { ctx.res.once('finish', restore); ctx.res.once('close', restore); } catch {}
}
function subtitleVttHasCues(vtt) {
  return /(?:^|\n)\s*(?:\d{1,2}:)?\d{2}:\d{2}\.\d{3}\s+-->\s+(?:\d{1,2}:)?\d{2}:\d{2}\.\d{3}/.test(String(vtt || ''));
}
const SUBTITLE_FAILURE_TTL_MS = 10 * 60000;
function recentSubtitleFailure(vf, track) {
  const hit = vf && vf._subFailures && vf._subFailures.get(track);
  if (!hit) return null;
  if (Date.now() - (hit.at || 0) > SUBTITLE_FAILURE_TTL_MS) {
    try { vf._subFailures.delete(track); } catch {}
    return null;
  }
  return hit;
}
function waitForSubtitleStartup(job, ms) {
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      const e = new Error('embedded subtitle still preparing');
      e.code = 'SUBTITLE_PREPARING';
      finish(reject, e);
    }, ms);
    job.then((v) => finish(resolve, v), (e) => finish(reject, e));
  });
}
function ensureSubtitleVtt(vf, track, uid, opts = {}) {
  vf._subCache = vf._subCache || new Map();
  if (vf._subCache.has(track)) return Promise.resolve(vf._subCache.get(track));
  vf._subFailures = vf._subFailures || new Map();
  if (opts.mode === 'manual') vf._subFailures.delete(track);
  const recentFailure = opts.mode === 'startup' ? recentSubtitleFailure(vf, track) : null;
  if (recentFailure) return Promise.reject(new Error(recentFailure.message || 'embedded subtitle extraction recently failed'));
  vf._subJobs = vf._subJobs || new Map();
  if (vf._subJobs.has(track)) return vf._subJobs.get(track);
  const selfUrl = localMediaInput(vf) || `http://127.0.0.1:${server.address().port}/api/stream/${vf.id}?t=${auth.streamToken(uid, vf.id)}&priority=background`;
  const timeoutMs = embeddedSubtitleTimeoutMs(opts.mode, vf);
  // The extraction reads the whole file at BACKGROUND NNTP priority — behind the active player's
  // read-ahead it can legitimately take several minutes for a 2 GB episode, and a flat 120 s clock
  // killed every such job (live find 2026-09-20: The Bear S03E04 NTb, 34 min, two English tracks,
  // 100% timeouts while playing). So the clock now measures STALL, not wall time: ffmpeg's
  // -progress heartbeat (or a cue) must arrive at least every EMBEDDED_SUB_STALL_MS, and the
  // size-scaled budget only becomes a hard cap when it is genuinely large. An env-forced timeout
  // is still honored as an absolute cap (the admin asked for exactly that).
  const envForced = Number.isFinite(parseInt(process.env.TRIBOON_EMBEDDED_SUB_TIMEOUT_MS || '', 10));
  const hardCapMs = envForced ? timeoutMs : Math.min(20 * 60000, Math.max(timeoutMs, 10 * 60000));
  const job = new Promise((resolve, reject) => {
    let ff; let done = false; let watchdog = null;
    const startedAt = Date.now();
    let lastActivity = startedAt;
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      if (watchdog) clearInterval(watchdog);
      fn(value);
    };
    const fail = (value) => {
      const e = value instanceof Error ? value : new Error(String(value || 'embedded subtitle extraction failed'));
      vf._subFailures.set(track, { at: Date.now(), message: String(e.message || e).slice(0, 200) });
      finish(reject, e);
    };
    try { ff = spawnSubtitleExtract(selfUrl, track); } catch (e) { return fail(e); }
    if (!vf._subFfPipes) vf._subFfPipes = new Set();
    vf._subFfPipes.add(ff);
    const untrackFf = () => { try { if (vf._subFfPipes) vf._subFfPipes.delete(ff); } catch {} };
    ff.once('close', untrackFf);
    ff.once('error', untrackFf);
    const chunks = []; let err = '';
    watchdog = setInterval(() => {
      const now = Date.now();
      let reason = '';
      if (now - lastActivity > EMBEDDED_SUB_STALL_MS) reason = `embedded subtitle extraction stalled (no progress for ${Math.round(EMBEDDED_SUB_STALL_MS / 1000)}s)`;
      else if (now - startedAt > hardCapMs) reason = `embedded subtitle extraction timed out after ${Math.round(hardCapMs / 1000)}s`;
      if (!reason) return;
      try { ff.kill('SIGKILL'); } catch {}
      fail(new Error(reason));
    }, 5000);
    ff.on('error', (e) => fail(e));
    ff.stdout.on('data', (d) => { lastActivity = Date.now(); chunks.push(d); });
    // stderr carries the -progress heartbeat plus any real error; keep the TAIL so a late error
    // message is not pushed out by hundreds of progress lines.
    ff.stderr.on('data', (d) => { lastActivity = Date.now(); err = (err + d).slice(-4000); });
    ff.on('close', (codeNum, signal) => {
      // A killed extraction (our own timeout SIGKILL, or an external kill) closes with code null
      // and a signal. That used to read as "exit 0" and CACHED the partial VTT collected so far,
      // so after one timeout the rest of the mount served captions that stopped mid-episode.
      if (done || signal) return fail(new Error(signal ? `ffmpeg killed (${signal})` : 'embedded subtitle extraction aborted'));
      const vtt = Buffer.concat(chunks).toString('utf8');
      // Real ffmpeg errors sit among -progress key=value lines; surface only the error text.
      // ffmpeg echoes this mount's own stream URL: mask its token before the cut (second check 3.5.5).
      const errText = redactSyncError(err.split(/\r?\n/).filter((l) => l && !/^[a-z_]+=/.test(l)).join(' ')).slice(0, 200);
      if (codeNum || !vtt.startsWith('WEBVTT')) return fail(new Error(errText || `ffmpeg exit ${codeNum}`));
      if (!subtitleVttHasCues(vtt)) return fail(new Error('embedded subtitle extraction returned no text cues'));
      vf._subFailures.delete(track);
      if (vf._subCache.size < 8) vf._subCache.set(track, vtt);
      finish(resolve, vtt);
    });
  }).finally(() => vf._subJobs.delete(track));
  vf._subJobs.set(track, job);
  job.catch(() => {}); // prefetch callers may not attach a handler — never an unhandled rejection
  return job;
}

// ---------- route table (deny by default; every route DECLARES auth) ----------
const ROUTES = [
  { m: 'GET', re: /^\/api\/server$/, auth: 'public', h: H.server },
  // Cast custom Web Receiver page — PUBLIC (the Cast device fetches it, no token). Lives outside the
  // /api/ namespace because it's the URL the owner registers in the Cast Developer Console; the
  // dispatcher consults ROUTES for it explicitly, and the security suite still checks its auth level.
  { m: 'GET', re: /^\/cast\/receiver$/, auth: 'public', h: H.castReceiver },
  { m: 'GET', re: /^\/api\/auth-art$/, auth: 'public', h: H.authArt },
  { m: 'POST', re: /^\/api\/setup$/, auth: 'public', h: H.setup },
  { m: 'POST', re: /^\/api\/login$/, auth: 'public', h: H.login },
  { m: 'POST', re: /^\/api\/login\/2fa$/, auth: 'public', h: H.login2fa },
  { m: 'POST', re: /^\/api\/invite\/accept$/, auth: 'public', h: H.inviteAccept },
  { m: 'POST', re: /^\/api\/quickconnect$/, auth: 'public', h: H.qcCreate },
  { m: 'GET', re: /^\/api\/quickconnect\/(\d{6})$/, auth: 'public', h: H.qcPoll },
  { m: 'POST', re: /^\/api\/quickconnect\/(\d{6})\/approve$/, auth: 'user', h: H.qcApprove },
  { m: 'GET', re: /^\/api\/me$/, auth: 'user', h: H.me },
  { m: 'GET', re: /^\/api\/me\/security$/, auth: 'user', h: H.meSecurity },
  { m: 'GET', re: /^\/api\/app\/latest$/, auth: 'user', h: H.appLatest },
  { m: 'GET', re: /^\/api\/server\/update$/, auth: 'admin', h: H.serverUpdateStatus },
  { m: 'POST', re: /^\/api\/server\/update$/, auth: 'admin', h: H.serverUpdateApply },
  { m: 'POST', re: /^\/api\/me\/password$/, auth: 'user', h: H.password },
  { m: 'POST', re: /^\/api\/me\/totp\/setup$/, auth: 'admin', h: H.totpSetup },
  { m: 'POST', re: /^\/api\/me\/totp\/enable$/, auth: 'admin', h: H.totpEnable },
  { m: 'POST', re: /^\/api\/me\/totp\/disable$/, auth: 'admin', h: H.totpDisable },
  { m: 'POST', re: /^\/api\/me\/totp\/recovery$/, auth: 'admin', h: H.totpRecovery },
  { m: 'POST', re: /^\/api\/me\/profiles$/, auth: 'user', h: H.profileAdd },
  { m: 'PATCH', re: /^\/api\/me\/profiles\/(\w+)$/, auth: 'user', h: H.profileEdit },
  { m: 'POST', re: /^\/api\/me\/profiles\/(\w+)\/delete$/, auth: 'user', h: H.profileDelete },
  { m: 'POST', re: /^\/api\/me\/profiles\/(\w+)\/verify$/, auth: 'user', h: H.profileVerifyPin },
  { m: 'POST', re: /^\/api\/me\/profiles\/(\w+)\/pin$/, auth: 'user', h: H.profileSetPin },
  { m: 'POST', re: /^\/api\/me\/profiles\/(\w+)\/avatar$/, auth: 'user', h: H.profileAvatarPick },
  { m: 'POST', re: /^\/api\/me\/profiles\/(\w+)\/avatar-image$/, auth: 'user', h: H.profileAvatarUpload },
  { m: 'GET', re: /^\/api\/avatar\/(\w+)\/(\w+)$/, auth: 'stream', h: H.profileAvatarServe },
  { m: 'GET', re: /^\/api\/me\/iptv\/sources$/, auth: 'user', h: H.myIptvSourcesList },
  { m: 'POST', re: /^\/api\/me\/iptv\/sources$/, auth: 'user', h: H.myIptvSourceCreate },
  { m: 'PATCH', re: /^\/api\/me\/iptv\/sources\/([\w-]+)$/, auth: 'user', h: H.myIptvSourceUpdate },
  { m: 'DELETE', re: /^\/api\/me\/iptv\/sources\/([\w-]+)$/, auth: 'user', h: H.myIptvSourceDelete },
  { m: 'POST', re: /^\/api\/watch\/bulk$/, auth: 'user', h: H.watchBulk },
  { m: 'GET', re: /^\/api\/me\/prefs$/, auth: 'user', h: H.prefsGet },
  { m: 'POST', re: /^\/api\/me\/prefs$/, auth: 'user', h: H.prefsSet },
  { m: 'GET', re: /^\/api\/status$/, auth: 'user', h: H.status },
  { m: 'GET', re: /^\/api\/search$/, auth: 'user', h: H.search },
  { m: 'POST', re: /^\/api\/play$/, auth: 'user', h: H.play },
  { m: 'POST', re: /^\/api\/play\/stop$/, auth: 'user', h: H.playStop },
  { m: 'POST', re: /^\/api\/playback-issue$/, auth: 'user', h: H.playbackIssue },
  { m: 'GET', re: /^\/api\/playback-story$/, auth: 'user', h: H.playbackStory },
  { m: 'POST', re: /^\/api\/prepare$/, auth: 'user', h: H.prepare },
  { m: 'POST', re: /^\/api\/advance\/(\w+)$/, auth: 'user', h: H.advance },
  { m: 'GET', re: /^\/api\/art$/, auth: 'user', h: H.artProxy },
  { m: 'GET', re: /^\/api\/tmdb\/(.+)$/, auth: 'user', h: H.tmdbProxy },
  { m: 'GET', re: /^\/api\/audible\/search$/, auth: 'user', h: H.audibleSearch },
  { m: 'GET', re: /^\/api\/audible\/browse$/, auth: 'user', h: H.audibleBrowse },
  { m: 'GET', re: /^\/api\/audible\/book\/([A-Za-z0-9]{10})$/, auth: 'user', h: H.audibleBook },
  { m: 'GET', re: /^\/api\/audible\/chapters\/([A-Za-z0-9]{10})$/, auth: 'user', h: H.audibleChapters },
  { m: 'GET', re: /^\/api\/pubaudio\/search$/, auth: 'user', h: H.pubaudioSearch },
  { m: 'GET', re: /^\/api\/pubaudio\/browse$/, auth: 'user', h: H.pubaudioBrowse },
  { m: 'GET', re: /^\/api\/pubaudio\/tracks$/, auth: 'user', h: H.pubaudioTracks },
  { m: 'GET', re: /^\/api\/pubaudio\/stream$/, auth: 'stream', h: H.pubaudioStream },
  { m: 'GET', re: /^\/api\/audiobook\/available$/, auth: 'user', h: H.audiobookAvailable },
  { m: 'GET', re: /^\/api\/audiobook\/search$/, auth: 'user', h: H.audiobookSearch },
  { m: 'POST', re: /^\/api\/audiobook\/play$/, auth: 'user', h: H.audiobookPlay },
  { m: 'GET', re: /^\/api\/libraries$/, auth: 'user', h: H.librariesList },
  { m: 'GET', re: /^\/api\/libraries\/search$/, auth: 'user', h: H.librarySearch },
  { m: 'GET', re: /^\/api\/libraries\/local-lookup$/, auth: 'user', h: H.localLookup },
  { m: 'POST', re: /^\/api\/libraries$/, auth: 'admin', h: H.libraryCreate },
  { m: 'DELETE', re: /^\/api\/libraries\/(\w+)$/, auth: 'admin', h: H.libraryDelete },
  { m: 'PATCH', re: /^\/api\/libraries\/(\w+)$/, auth: 'admin', h: H.libraryEdit },
  { m: 'POST', re: /^\/api\/libraries\/(\w+)\/scan$/, auth: 'admin', h: H.libraryScan },
  { m: 'POST', re: /^\/api\/libraries\/(\w+)\/match$/, auth: 'admin', h: H.libraryMatch },
  { m: 'GET', re: /^\/api\/libraries\/(\w+)\/items$/, auth: 'user', h: H.libraryItems },
  { m: 'POST', re: /^\/api\/local\/(\w+)\/(\d+)\/play$/, auth: 'user', h: H.localPlay },
  { m: 'GET', re: /^\/api\/local\/(\w+)\/art\/(\d+)$/, auth: 'stream', h: H.localArt },
  { m: 'GET', re: /^\/api\/local\/(\w+)\/thumb\/(\d+)$/, auth: 'stream', h: H.localThumb },
  { m: 'GET', re: /^\/api\/libraries\/(\w+)\/scanstatus$/, auth: 'admin', h: H.libraryScanStatus },
  { m: 'GET', re: /^\/api\/local\/(\w+)\/(\d+)$/, auth: 'stream', h: H.localStream },
  { m: 'GET', re: /^\/api\/iptv\/sources$/, auth: 'admin', h: H.iptvSourcesList },
  { m: 'POST', re: /^\/api\/iptv\/sources$/, auth: 'admin', h: H.iptvSourceCreate },
  { m: 'PATCH', re: /^\/api\/iptv\/sources\/([\w-]+)$/, auth: 'admin', h: H.iptvSourceUpdate },
  { m: 'DELETE', re: /^\/api\/iptv\/sources\/([\w-]+)$/, auth: 'admin', h: H.iptvSourceDelete },
  { m: 'GET', re: /^\/api\/iptv\/status$/, auth: 'admin', h: H.iptvSyncStatus },
  { m: 'POST', re: /^\/api\/iptv\/refresh$/, auth: 'admin', h: H.iptvSyncRefresh },
  { m: 'GET', re: /^\/api\/iptv\/channels$/, auth: 'user', h: H.iptvChannels },
  { m: 'GET', re: /^\/api\/iptv\/play\/(\d+)$/, auth: 'user', h: H.iptvPlay },
  { m: 'GET', re: /^\/api\/iptv\/catchup\/(\d+)$/, auth: 'user', h: H.iptvCatchup },
  { m: 'GET', re: /^\/api\/iptv\/catchup-native\/(\d+)$/, auth: 'stream', h: H.iptvCatchupNative },
  { m: 'GET', re: /^\/api\/iptv\/catchup-stream\/(\d+)$/, auth: 'stream', h: H.iptvCatchupStream },
  { m: 'POST', re: /^\/api\/iptv\/fav$/, auth: 'user', h: H.iptvFav },
  { m: 'GET', re: /^\/api\/iptv\/epg\/(\d+)$/, auth: 'user', h: H.iptvEpg },
  { m: 'GET', re: /^\/api\/iptv\/guide$/, auth: 'user', h: H.iptvGuide },
  { m: 'POST', re: /^\/api\/iptv\/groups$/, auth: 'user', h: H.iptvGroups },
  { m: 'GET', re: /^\/api\/iptv\/native\/(\d+)$/, auth: 'stream', h: H.iptvNative },
  { m: 'GET', re: /^\/api\/iptv\/stream\/(\d+)$/, auth: 'stream', h: H.iptvStream },
  { m: 'GET', re: /^\/api\/iptv\/hls\/(\d+)(?:\/([\w.-]+))?$/, auth: 'stream', h: H.iptvHls },
  { m: 'GET', re: /^\/api\/iptv\/media\/(\d+)\/([a-f0-9]{32})(?:\.[a-z0-9]{1,5})?$/, auth: 'stream', h: H.iptvMedia },
  { m: 'GET', re: /^\/api\/watchlist$/, auth: 'user', h: H.watchlistList },
  { m: 'POST', re: /^\/api\/watchlist$/, auth: 'user', h: H.watchlistToggle },
  { m: 'GET', re: /^\/api\/watch\/next$/, auth: 'user', h: H.watchNext },
  { m: 'GET', re: /^\/api\/watch$/, auth: 'user', h: H.watchList },
  { m: 'GET', re: /^\/api\/watch-stats$/, auth: 'user', h: H.watchStatsGet },
  { m: 'POST', re: /^\/api\/watch$/, auth: 'user', h: H.watchSet },
  { m: 'GET', re: /^\/api\/activity$/, auth: 'admin', h: H.activityList },
  { m: 'POST', re: /^\/api\/activity$/, auth: 'user', h: H.activitySet },
  { m: 'POST', re: /^\/api\/presence$/, auth: 'user', h: H.presenceSet },
  { m: 'GET', re: /^\/api\/remote\/targets$/, auth: 'user', h: H.remoteTargets },
  { m: 'POST', re: /^\/api\/remote\/send$/, auth: 'user', h: H.remoteSend },
  { m: 'GET', re: /^\/api\/remote\/poll$/, auth: 'user', h: H.remotePoll },
  { m: 'GET', re: /^\/api\/trakt\/status$/, auth: 'user', h: H.traktStatus },
  { m: 'POST', re: /^\/api\/trakt\/link$/, auth: 'user', h: H.traktLink },
  { m: 'POST', re: /^\/api\/trakt\/poll$/, auth: 'user', h: H.traktPoll },
  { m: 'POST', re: /^\/api\/trakt\/exchange$/, auth: 'user', h: H.traktExchange },
  { m: 'POST', re: /^\/api\/trakt\/unlink$/, auth: 'user', h: H.traktUnlink },
  { m: 'POST', re: /^\/api\/trakt\/pull$/, auth: 'user', h: H.traktPull },
  { m: 'POST', re: /^\/api\/trakt\/sync$/, auth: 'user', h: H.traktSync },
  { m: 'GET', re: /^\/api\/music\/home$/, auth: 'user', h: H.musicHome },
  { m: 'GET', re: /^\/api\/music\/charts$/, auth: 'user', h: H.musicCharts },
  { m: 'GET', re: /^\/api\/music\/search$/, auth: 'user', h: H.musicSearch },
  { m: 'GET', re: /^\/api\/music\/radio\/([\w-]{11})$/, auth: 'user', h: H.musicRadio },
  { m: 'GET', re: /^\/api\/music\/lyrics\/([\w-]{11})$/, auth: 'user', h: H.musicLyrics },
  { m: 'POST', re: /^\/api\/music\/like$/, auth: 'user', h: H.musicLike },
  { m: 'GET', re: /^\/api\/music\/token\/([\w-]{11})$/, auth: 'user', h: H.musicToken },
  { m: 'GET', re: /^\/api\/music\/stream\/([\w-]{11})$/, auth: 'stream', h: H.musicStream },
  { m: 'GET', re: /^\/api\/trailer\/stream\/vimeo\/(\d{6,12})$/, auth: 'stream', h: H.trailerStreamVimeo },
  { m: 'GET', re: /^\/api\/trailer\/vimeo\/(\d{6,12})$/, auth: 'user', h: H.trailerResolveVimeo },
  { m: 'GET', re: /^\/api\/trailer\/stream\/([\w-]{11})$/, auth: 'stream', h: H.trailerStream },
  { m: 'GET', re: /^\/api\/trailer\/([\w-]{11})$/, auth: 'user', h: H.trailerResolve },
  { m: 'GET', re: /^\/api\/music\/status$/, auth: 'user', h: H.musicStatus },
  { m: 'POST', re: /^\/api\/music\/link$/, auth: 'user', h: H.musicLink },
  { m: 'POST', re: /^\/api\/music\/unlink$/, auth: 'user', h: H.musicUnlink },
  { m: 'POST', re: /^\/api\/music\/google\/start$/, auth: 'user', h: H.musicGoogleStart },
  { m: 'POST', re: /^\/api\/music\/google\/poll$/, auth: 'user', h: H.musicGooglePoll },
  { m: 'POST', re: /^\/api\/music\/test$/, auth: 'user', h: H.musicTest },
  { m: 'GET', re: /^\/api\/music\/playlists$/, auth: 'user', h: H.musicPlaylists },
  { m: 'GET', re: /^\/api\/music\/playlist\/([\w-]{2,64})$/, auth: 'user', h: H.musicPlaylist },
  { m: 'GET', re: /^\/api\/mounts$/, auth: 'admin', h: H.mounts },
  { m: 'GET', re: /^\/api\/health\/(\w+)$/, auth: 'user', h: H.health },
  { m: 'POST', re: /^\/api\/mount$/, auth: 'admin', h: H.mount },
  { m: 'GET', re: /^\/api\/settings$/, auth: 'admin', h: H.settingsGet },
  { m: 'POST', re: /^\/api\/settings$/, auth: 'admin', h: H.settingsSet },
  { m: 'POST', re: /^\/api\/settings\/side-copy\/dismiss$/, auth: 'admin', h: H.settingsSideCopyDismiss },
  { m: 'GET', re: /^\/api\/settings\/jellyfin-cover\/([a-z-]+)$/, auth: 'admin', h: H.jellyfinCoverGet },
  { m: 'POST', re: /^\/api\/settings\/jellyfin-cover\/([a-z-]+)$/, auth: 'admin', h: H.jellyfinCoverSet },
  { m: 'DELETE', re: /^\/api\/settings\/jellyfin-cover\/([a-z-]+)$/, auth: 'admin', h: H.jellyfinCoverClear },
  { m: 'POST', re: /^\/api\/segment-cache\/clear$/, auth: 'admin', h: H.segmentCacheClear },
  { m: 'POST', re: /^\/api\/backup\/export$/, auth: 'admin', h: H.backupExport },
  { m: 'POST', re: /^\/api\/backup\/inspect$/, auth: 'admin', h: H.backupInspect },
  { m: 'POST', re: /^\/api\/backup\/import$/, auth: 'admin', h: H.backupImport },
  { m: 'POST', re: /^\/api\/streaming\/recommend$/, auth: 'admin', h: H.streamingRecommend },
  { m: 'POST', re: /^\/api\/test\/tmdb$/, auth: 'admin', h: H.testTmdb },
  { m: 'POST', re: /^\/api\/test\/provider$/, auth: 'admin', h: H.testProvider },
  { m: 'POST', re: /^\/api\/test\/provider-speed$/, auth: 'admin', h: H.testProviderSpeed },
  { m: 'POST', re: /^\/api\/test\/indexer$/, auth: 'admin', h: H.testIndexer },
  { m: 'POST', re: /^\/api\/test\/debrid$/, auth: 'admin', h: H.testDebrid },
  { m: 'POST', re: /^\/api\/test\/builtin-torrent$/, auth: 'admin', h: H.testBuiltInTorrent },
  { m: 'POST', re: /^\/api\/invites$/, auth: 'admin', h: H.inviteCreate },
  { m: 'GET', re: /^\/api\/invites$/, auth: 'admin', h: H.invitesList },
  { m: 'GET', re: /^\/api\/users$/, auth: 'admin', h: H.users },
  { m: 'PATCH', re: /^\/api\/users\/(\w+)$/, auth: 'admin', h: H.userEdit },
  { m: 'DELETE', re: /^\/api\/users\/(\w+)$/, auth: 'admin', h: H.userDelete },
  { m: 'GET', re: /^\/api\/stream\/(\w+)$/, auth: 'stream', h: H.stream },
  { m: 'GET', re: /^\/api\/keyframe\/(\w+)$/, auth: 'stream', h: H.keyframe },
  { m: 'GET', re: /^\/api\/remux\/(\w+)$/, auth: 'stream', h: H.remux },
  { m: 'GET', re: /^\/api\/transcode\/(\w+)$/, auth: 'stream', h: H.transcode },
  // HLS output variant (Cast Phase 2, feature-flagged). Group 1 = mount id; group 2 = optional
  // playlist/init/segment filename. Stream-tier auth + scope, same as remux/transcode.
  // Group 1 = mount id. Group 2 = optional movie id (the phone reads this).
  // Group 3 = optional playlist or segment name. The address still ends in .m3u8.
  { m: 'GET', re: /^\/api\/hls\/(\w+)(?:\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}))?(?:\/([\w.-]+))?$/, auth: 'stream', h: H.hls },
  { m: 'GET', re: /^\/api\/tracks\/(\w+)$/, auth: 'user', h: H.tracks },
  { m: 'GET', re: /^\/api\/audiobook\/chapters\/(\w+)$/, auth: 'user', h: H.audiobookChapters },
  { m: 'GET', re: /^\/api\/audio\/(\w+)\/(\d+)$/, auth: 'stream', h: H.audioTrack },
  { m: 'GET', re: /^\/api\/subtitle\/(\w+)\/(\d+)$/, auth: 'stream', h: H.subtitle },
  { m: 'GET', re: /^\/api\/filesub\/(\w+)\/(\d+)$/, auth: 'stream', h: H.filesub },
  { m: 'GET', re: /^\/api\/thumb\/(\w+)$/, auth: 'stream', h: H.thumbAt },
  { m: 'GET', re: /^\/api\/releasesub\/(\w+)\/([a-z0-9_-]+)$/, auth: 'stream', h: H.releasesub },
  { m: 'GET', re: /^\/api\/ossubs\/(\w+)$/, auth: 'stream', h: H.ossubs },
];

// Jellyfin apps press play through this. It is the same mount as /api/play.
// Browsing the shelf never calls it. The link we hand back is the remux pipe
// (video copied, audio as AAC), which starts at the beginning and is not a
// raw file a player can probe at the end.
async function jellyfinPlay(ctx, body) {
  if (!body || !body.q) return { status: 400, body: { error: 'q required' } };
  if (throttleUserRoute(ctx, 'play', { max: 20, windowMs: 60000, lockMs: 60000 })) return { sent: true };
  extendPlayRouteTimeout(ctx);
  const jfMatLevel = profileLevelFor(ctx.user, body.profileId, ctx);
  const maturityAllowed = maturityAllowsPlay(jfMatLevel, body.tmdbId, body.mediaType)
    .catch(() => jfMatLevel > 2);
  const t0 = Date.now();
  try {
    Object.assign(body, await catalogFactsFor(body.year, body.tmdbId, body.mediaType, body.season, body.ep));
    // Jellyfin apps default to 1080p unless the admin enables jellyfinAllow4k and the client
    // can direct play 4K. Even when 4K is enabled, the user's own Triboon quality cap still wins.
    const allow4k = settings.peek().jellyfinAllow4k === true && body.allow4k === true;
    const policy = allow4k
      ? playbackPolicyFor(ctx.user, body)
      : playbackPolicyFor(ctx.user, { ...body, maxResolutionRank: JELLYFIN_MAX_RANK });
    if (!allow4k) policy.noResolutionWiden = true;
    const { session, vf, candidate, attempts, searchMs } = await pipeline.play(
      { ...playSearchParams(body), resumeFrac: Math.max(0, Math.min(0.98, Number(body.resumeFrac) || 0)) },
      policy
    );
    if (!(await maturityAllowed)) { discardDeniedMount(session, vf); return { status: 403, body: { error: 'restricted' } }; }
    {
      const totalMs = Date.now() - t0;
      const where = noteStartupTime(vf, candidate, totalMs, searchMs, '(jellyfin)', t0);
      debug.log('play', `ok (jellyfin) "${candidate.name}" mount=${vf.id} session=${session.id} ms=${totalMs}${where} live=${mounts.size}`);
    }
    session.uid = ctx.user.id;
    session.lastSeen = Date.now();
    releaseUserPlaySessions(ctx.user.id, session.id);
    vf._q = body.q;
    vf._subQuery = episodeSubtitleQuery(body.q, body.season, body.ep);
    vf._subEpisode = session.subEpisode = subtitleEpisodeFor(body, candidate, subtitleReleaseName(vf));
    vf._jellyfinSubAt = Math.round((Number(body.resumeFrac) || 0) * (Number(body.runtime) || 0) * 60);
    vf._caps = parseCaps(body.caps);
    session.caps = vf._caps;
    armRuntimeCheck(vf, policy, candidate, body);
    rememberMountOwner(vf, ctx.user.id);
    trimUserMounts(ctx.user.id, vf.id);
    bindMountTrouble(vf);
    story.bindMount(vf.id, ctx.user.id, session.id, {
      title: body.q,
      file: candidate.name,
      text: `jellyfin play file=${candidate.name}`,
    });
    return {
      status: 200,
      body: mountPayload(vf, ctx.user.id, {
        sessionId: session.id,
        mountMs: Date.now() - t0,
        candidate: { name: candidate.name },
        attempts,
      }),
    };
  } catch (e) {
    if (!(await maturityAllowed)) return { status: 403, body: { error: 'restricted' } };
    // If Usenet had no playable releases, fall back to a matching local file in the user's allowed libraries
    // (e.g. a Persian/local show clicked via a TMDB Continue Watching or search card).
    if (body.tmdbId && libraryDb.available) {
      const allowedLibIds = jellyfinLocalLibraries(ctx).map((lib) => lib.id);
      const localHit = libraryDb.findByTmdb(body.tmdbId, body.mediaType, allowedLibIds, body.season, body.ep);
      if (localHit) {
        const localPlayed = await jellyfinLocalPlay(ctx, localHit.libId, localHit.idx);
        if (localPlayed && localPlayed.status === 200) return localPlayed;
      }
    }
    return { status: 502, body: { error: e.message || 'play failed' } };
  }
}

function jellyfinPrepare(ctx, body) {
  if (process.env.TRIBOON_SKIP_USENET === '1') return;
  if (!body || !body.q || !ctx || !ctx.user) return;
  return (async () => {
    const jfMatLevel = profileLevelFor(ctx.user, body.profileId, ctx);
    if (jfMatLevel < 4 && !(await maturityAllowsPlay(jfMatLevel, body.tmdbId, body.mediaType).catch(() => jfMatLevel > 2))) return;
    const spec = { ...body };
    Object.assign(spec, await catalogFactsFor(spec.year, spec.tmdbId, spec.mediaType, spec.season, spec.ep));
    const allow4k = settings.peek().jellyfinAllow4k === true && spec.allow4k === true;
    const policy = allow4k
      ? playbackPolicyFor(ctx.user, spec)
      : playbackPolicyFor(ctx.user, { ...spec, maxResolutionRank: JELLYFIN_MAX_RANK });
    if (!allow4k) policy.noResolutionWiden = true;
    const prepared = await pipeline.prepare(
      { ...playSearchParams(spec), resumeFrac: Math.max(0, Math.min(0.98, Number(spec.resumeFrac) || 0)) },
      policy
    );
    const vf = prepared && prepared.vf;
    if (!vf) return;
    vf._q = spec.q;
    vf._subQuery = episodeSubtitleQuery(spec.q, spec.season, spec.ep);
    vf._subEpisode = subtitleEpisodeFor(spec, prepared.candidate, subtitleReleaseName(vf));
    vf._jellyfinSubAt = Math.round((Number(spec.resumeFrac) || 0) * (Number(spec.runtime) || 0) * 60);
    rememberMountOwner(vf, ctx.user.id);
    trimUserMounts(ctx.user.id, vf.id);
    if (prepared.candidate) armRuntimeCheck(vf, policy, prepared.candidate, spec);
  })().catch(() => {});
}

function jellyfinMountViewerOk(vf, uid) {
  if (!vf || !uid) return false;
  if (!vf._ownerUid) return true;
  if (mountViewerOk(vf, uid)) return true;
  const u = auth.getUser(uid);
  return !!(u && u.role === 'admin');
}

function jellyfinStream(mountId, uid) {
  const vf = mounts.get(String(mountId || ''));
  if (!vf || !uid || !jellyfinMountViewerOk(vf, uid)) return null;
  const payload = mountPayload(vf, uid);
  return {
    remuxUrl: payload.remuxUrl || '',
    hlsUrl: payload.hlsUrl || '',
    streamUrl: vf.streamable ? payload.streamUrl : '',
    name: vf.name || '',
    size: vf.size || 0,
  };
}

function jellyfinMarkDirect(mountId, on, uid = null) {
  const vf = mounts.get(String(mountId || ''));
  if (!vf) return;
  if (uid && !jellyfinMountViewerOk(vf, uid)) return;
  vf._jellyfinDirect = !!on;
}

function jellyfinLocalSearch(ctx, query, limit) {
  const libs = jellyfinLocalLibraries(ctx);
  return searchLibraryRecords(query, libs.map((lib) => lib.id), limit);
}

const jellyfinNextCatalogCache = new Map();
const jellyfinNextCatalogInflight = new Map();
const JELLYFIN_NEXT_TTL_MS = 10000;
function invalidateJellyfinNextCatalog(uid) {
  if (!uid) return;
  jellyfinNextCatalogCache.delete(String(uid));
}

async function jellyfinNextCatalog(ctx, onlyShowId = null) {
  if (!ctx || !ctx.user) return [];
  const uid = String(ctx.user.id);
  const profiles = jellyfinWatchProfileIds(ctx.user);
  const load = async () => {
    const lists = await Promise.all(profiles.map((profile) => nextWatchEpisodes(ctx.user.id, profile, onlyShowId)));
    const seen = new Set();
    const out = [];
    for (const rows of lists) {
      for (const row of rows || []) {
        const id = String(row && row.tmdbId || '');
        if (!id || seen.has(id)) continue;
        seen.add(id);
        out.push(row);
      }
    }
    return out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  };
  if (onlyShowId) return load();
  const hit = jellyfinNextCatalogCache.get(uid);
  if (hit && hit.exp > Date.now()) return hit.rows;
  let job = jellyfinNextCatalogInflight.get(uid);
  if (!job) {
    job = load().then((rows) => {
      jellyfinNextCatalogCache.set(uid, { rows, exp: Date.now() + JELLYFIN_NEXT_TTL_MS });
      while (jellyfinNextCatalogCache.size > 100) {
        jellyfinNextCatalogCache.delete(jellyfinNextCatalogCache.keys().next().value);
      }
      return rows;
    }).finally(() => {
      if (jellyfinNextCatalogInflight.get(uid) === job) jellyfinNextCatalogInflight.delete(uid);
    });
    jellyfinNextCatalogInflight.set(uid, job);
  }
  return await job;
}

const JELLYFIN_TEXT_SUB = new Set(['srt', 'vtt', 'ass', 'ssa']);
const JELLYFIN_SUB_WAIT_MS = 1500;

function kickJellyfinOnlineSub(vf, spec) {
  if (vf._jellyfinOnlineSub !== undefined && vf._jellyfinOnlineSub !== null) return;
  vf._jellyfinOnlineSubAt = Date.now();
  vf._jellyfinOnlineSub = Promise.race([
    fetchOnlineSub({
      key: effectiveOpenSubsKey(),
      tmdbId: spec.tmdbId,
      query: spec.q || vf._subQuery || vf._q || '',
      lang: 'en',
      season: spec.season,
      // The number of the file that plays when Play translated the card's (brief 131).
      episode: subtitleEpisodeNumber(vf, spec.season, spec.ep),
      attempts: 1,
      retryDelayMs: 200,
    }).then((vtt) => (vtt && String(vtt).includes('WEBVTT') ? vtt : '')).catch(() => ''),
    new Promise((resolve) => setTimeout(() => resolve(''), 2500)),
  ]).then((vtt) => {
    vf._jellyfinOnlineSub = vtt || '';
    return vf._jellyfinOnlineSub;
  });
}

function jellyfinSubtitleWarm(ctx, mountId, spec) {
  const vf = mounts.get(String(mountId || ''));
  if (!vf || !ctx || !ctx.user || !spec || !spec.tmdbId || !effectiveOpenSubsKey()) return;
  if (vf._ownerUid && !mountViewerOk(vf, ctx.user.id) && ctx.user.role !== 'admin') return;
  const hasText = (vf.releaseSubs || []).some((sub) => sub && JELLYFIN_TEXT_SUB.has(String(sub.ext || '').toLowerCase()));
  if (!hasText) kickJellyfinOnlineSub(vf, spec);
}

// A probe that failed (since brief 137 an unfinished one fails instead of caching an empty file)
// waits a minute before the next try: every seek restarts the remux, and a slow 4K source whose
// probe cannot finish in 30 s started another startup-lane probe beside each seek (second check 3.5.6).
const PROBE_RETRY_MS = 60000;
function probeFailedRecently(vf, now = Date.now()) {
  return !!(vf && vf._probeFailedAt && now - vf._probeFailedAt < PROBE_RETRY_MS);
}
// One shared track probe per mount: the web CC/audio menus and the Jellyfin
// track list ask at the same moment on a fresh Play.
function probeMountTracks(vf, uid) {
  if (vf._tracks) return Promise.resolve(vf._tracks);
  const remembered = recallProbe(probeCacheKey(vf.name, vf.size));
  if (remembered) {
    vf._tracks = { available: true, ...remembered, releaseSubs: publicReleaseSubs(vf) };
    return Promise.resolve(vf._tracks);
  }
  if (probeFailedRecently(vf)) return Promise.reject(new Error('track probe failed a moment ago'));
  if (!vf._tracksProbe) {
    const selfUrl = localMediaInput(vf) || `http://127.0.0.1:${server.address().port}/api/stream/${vf.id}?t=${auth.streamToken(uid, vf.id)}&priority=background`;
    vf._tracksProbe = probeTracks(selfUrl).then((t) => {
      rememberProbe(probeCacheKey(vf.name, vf.size), t);
      vf._tracks = { available: true, ...t, releaseSubs: publicReleaseSubs(vf) };
      noteRuntimeCheck(vf);
      return vf._tracks;
    }).catch((e) => { vf._probeFailedAt = Date.now(); throw e; }).finally(() => { vf._tracksProbe = null; });
  }
  return vf._tracksProbe;
}

function jellyfinTracks(mountId, uid) {
  const vf = mounts.get(String(mountId || ''));
  if (!vf || !uid || !vf.streamable || !detectFfprobe()) return null;
  if (vf._ownerUid && !mountViewerOk(vf, uid)) return null;
  return probeMountTracks(vf, uid).catch(() => null);
}

async function jellyfinSubtitleStreams(ctx, mountId, startIndex, spec) {
  const vf = mounts.get(String(mountId || ''));
  if (!vf || !ctx || !ctx.user || !jellyfinMountViewerOk(vf, ctx.user.id)) return [];
  const text = (vf.releaseSubs || []).filter((sub) => sub && JELLYFIN_TEXT_SUB.has(String(sub.ext || '').toLowerCase())).slice(0, 12);
  const streams = [];
  let index = startIndex;
  const map = [];
  for (const sub of text) {
    const lang = String(sub.lang || '').toLowerCase();
    streams.push({
      Index: index,
      Type: 'Subtitle',
      Codec: 'webvtt',
      Language: lang,
      DisplayTitle: sub.name || lang || 'Subtitles',
      IsExternal: true,
      DeliveryMethod: 'External',
      IsForced: !!sub.forced,
    });
    map.push({ index, releaseId: sub.id });
    index += 1;
  }
  if (!streams.length && spec && spec.tmdbId && effectiveOpenSubsKey()) {
    kickJellyfinOnlineSub(vf, spec);
    // The lookup started with PlaybackInfo, alongside the track probe. Give it the
    // rest of that window; the apps never ask for the caption list again later.
    const waited = Date.now() - (vf._jellyfinOnlineSubAt || Date.now());
    const vtt = await Promise.race([
      vf._jellyfinOnlineSub,
      new Promise((resolve) => setTimeout(() => resolve(null), Math.max(200, JELLYFIN_SUB_WAIT_MS - waited))),
    ]);
    if (vtt === '') {
      vf._jellyfinSubMap = map;
      return streams;
    }
    streams.push({
      Index: index,
      Type: 'Subtitle',
      Codec: 'webvtt',
      Language: 'en',
      DisplayTitle: 'English',
      IsExternal: true,
      DeliveryMethod: 'External',
      IsForced: false,
    });
    map.push({ index, online: true });
  }
  vf._jellyfinSubMap = map;
  return streams;
}

// The phone asks for captions while the Loading card may still be growing.
// Wait for the newest Jellyfin list to settle, then use its clock shift.
// A player that never opens a Jellyfin list (direct file) has no shift.
async function jellyfinClockShift(vf) {
  const began = Date.now();
  for (;;) {
    const lists = vf._hls ? [...vf._hls.values()].filter((sess) => sess && sess.hold) : [];
    const newest = lists.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))[0];
    if (newest && Number.isFinite(newest.clockShift)) return newest.clockShift;
    // The app plays the original file, so its clock is already the movie's clock.
    if (!newest && vf._jellyfinDirect) return 0;
    const waited = Date.now() - began;
    if ((!newest && waited >= JELLYFIN_CLOCK_LIST_WAIT_MS) || waited >= JELLYFIN_CLOCK_SETTLE_WAIT_MS) return 0;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}
const JELLYFIN_CLOCK_LIST_WAIT_MS = 3000;
const JELLYFIN_CLOCK_SETTLE_WAIT_MS = 15000;

async function jellyfinSubtitleOnPlayerClock(mountId, vtt) {
  const vf = mounts.get(String(mountId || ''));
  if (!vf || !vtt) return vtt;
  const shift = await jellyfinClockShift(vf);
  return Math.abs(shift) >= 0.01 ? shiftVtt(vtt, shift) : vtt;
}

async function jellyfinSubtitleBody(ctx, mountId, streamIndex) {
  const vf = mounts.get(String(mountId || ''));
  if (!vf || !ctx || !ctx.user || !jellyfinMountViewerOk(vf, ctx.user.id)) return null;
  const hit = (vf._jellyfinSubMap || []).find((row) => row.index === Number(streamIndex));
  if (!hit) return null;
  if (hit.online) {
    let vtt = vf._jellyfinOnlineSub;
    if (vtt && typeof vtt.then === 'function') vtt = await vtt;
    if (!vtt || !String(vtt).includes('WEBVTT')) return null;
    // Words line up with the voices after play has started. A release subtitle
    // that already matches the file is not sent through this.
    if (process.env.TRIBOON_SKIP_USENET !== '1' && detectSubSync()) {
      try {
        const synced = await Promise.race([
          onDemandSubSync(vf, vtt, ctx.user.id, Math.max(0, Number(vf._jellyfinSubAt) || 0), 0),
          new Promise((resolve) => setTimeout(() => resolve(null), 12000)),
        ]);
        if (synced && synced.vtt) return synced.vtt;
      } catch {}
    }
    return vtt;
  }
  if (!hit.releaseId || typeof vf.readReleaseSub !== 'function') return null;
  const sub = (vf.releaseSubs || []).find((row) => String(row.id) === String(hit.releaseId));
  if (!sub) return null;
  vf._releaseSubCache = vf._releaseSubCache || new Map();
  const id = String(hit.releaseId);
  if (!vf._releaseSubCache.has(id)) {
    const buf = await vf.readReleaseSub(id);
    vf._releaseSubCache.set(id, releaseSubtitleToVtt(buf, sub.ext, sub.lang || ''));
  }
  return vf._releaseSubCache.get(id);
}

function jellyfinLocalLibraries(ctx) {
  return store.read('libraries', { list: [] }).list
    .filter((lib) => lib && lib.id && lib.path)
    .filter((lib) => !(lib.users && lib.users.length && ctx && ctx.user && ctx.user.role !== 'admin' && !lib.users.includes(ctx.user.id)))
    .map((lib) => ({ id: String(lib.id), name: String(lib.name || 'Library').slice(0, 40), kind: lib.kind || 'movie' }));
}

function jellyfinLocalAllowed(ctx, libId) {
  return jellyfinLocalLibraries(ctx).some((lib) => lib.id === String(libId));
}

function jellyfinUnboundItem(item) {
  const out = unboundLibraryItem(item);
  if (out && item) {
    Object.defineProperty(out, '_watchKey', { value: libraryWatchKeyOf(item), enumerable: false });
  }
  return out;
}

function jellyfinLocalPage(ctx, libId, start, limit, showIdx, view) {
  if (!jellyfinLocalAllowed(ctx, libId)) return null;
  const offset = Math.max(0, start || 0);
  const size = Math.max(1, Math.min(view && view.scan ? 8000 : 100, limit || 40));
  if (libraryDb.available) {
    const page = libraryDb.page(libId, {
      offset, limit: size, sort: (view && view.sort) || 'title.asc',
      genreIds: view && view.genreIds,
      years: view && view.years,
      q: view && view.q,
      starts: view && view.starts,
      before: view && view.before,
      showIdx: Number.isFinite(showIdx) ? showIdx : null,
    });
    if (!page) return { items: [], total: 0 };
    return {
      items: page.items.map((item) => jellyfinUnboundItem(item)).filter(Boolean),
      total: page.total,
    };
  }
  const rec = libraryRecord(libId);
  const all = ((rec && rec.items) || [])
    .filter((item) => item && (Number.isFinite(showIdx) ? item.kind === 'episode' && item.showIdx === showIdx : item.kind !== 'episode'))
    .map((item) => jellyfinUnboundItem(item));
  return { items: all.slice(offset, offset + size), total: all.length };
}

function jellyfinLocalOne(ctx, libId, idx) {
  if (!jellyfinLocalAllowed(ctx, libId)) return null;
  const item = libraryItemByIndex(libId, idx);
  if (!item) return null;
  return jellyfinUnboundItem(item);
}

async function jellyfinLocalPlay(ctx, libId, idx) {
  const found = localLibraryItemFor(ctx, libId, idx);
  if (found.error) return { status: found.status || 404, body: { error: found.error } };
  const jfMatLevel = profileLevelFor(ctx.user, null, ctx);
  if (jfMatLevel < 4 && !(await localItemMaturityAllowed(jfMatLevel, libId, found.item))) {
    return { status: 403, body: { error: 'restricted' } };
  }
  const mounted = localMountFor(ctx, libId, idx, {}, {});
  if (mounted.error) return { status: mounted.status || 404, body: { error: mounted.error } };
  return {
    status: 200,
    body: mountPayload(mounted.vf, ctx.user.id, {
      sessionId: mounted.vf.id,
      candidate: { name: mounted.vf.name },
      runtime: Number(found.item && found.item.runtime) || 0,
    }),
  };
}

function jellyfinWatchGet(ctx, key, canonKey) {
  if (!ctx || !ctx.user || !key) return null;
  const all = store.read('watch', {});
  const ids = jellyfinWatchProfileIds(ctx.user);
  const canon = (typeof canonKey === 'string' && canonKey) ? canonKey : canonicalLocalWatchKey(key, null, { trustPosition: true });
  const own = watchRowForKeyFromProfiles(all, ctx.user.id, ids, canon);
  if (canon === key) return own;
  // A row an older page or app wrote under the position before the next pass moved it.
  const old = watchRowForKeyFromProfiles(all, ctx.user.id, ids, key);
  return old && (!own || (old.updatedAt || 0) > (own.updatedAt || 0)) ? old : own;
}

function jellyfinLocalByKey(ctx, key) {
  const lk = parseLocalKey(key);
  if (!lk || lk.legacy || !jellyfinLocalAllowed(ctx, lk.libId)) return null;
  const item = libraryItemByKey(lk.libId, key);
  return item ? { libId: lk.libId, item: unboundLibraryItem(item) } : null;
}

function jellyfinWatchSave(ctx, key, patch) {
  if (!ctx || !ctx.user || !key) return;
  // Jellyfin ids name the item at a scan position NOW: save under that item's stable key, so the
  // app and Triboon share one row (brief 99).
  key = canonicalLocalWatchKey(key, null, { trustPosition: true });
  const position = Math.max(0, Math.round(Number(patch.position) || 0));
  const duration = Math.max(0, Math.round(Number(patch.duration) || 0));
  const storeKey = `${ctx.user.id}:${jellyfinWatchStoreProfile(ctx.user, key)}:${key}`;
  // The server's note of the library item, as for page saves (a stable key only: the app's catalog
  // items are not a library copy).
  const stamp = localWatchStamp(ctx, key, null);
  let becameWatched = false;
  let becameUnwatched = false;
  let stillWatchedElsewhere = false;
  let watchedNow = false;
  let prevWasTrakt = false;
  let savedMeta = null;
  store.update('watch', {}, (all) => {
    const prev = all[storeKey] || {};
    const keptDuration = duration || prev.duration || 0;
    const watched = typeof patch.watched === 'boolean' ? patch.watched : (keptDuration > 0 && position / keptDuration > 0.92);
    watchedNow = watched;
    prevWasTrakt = !!prev.fromTrakt;
    becameWatched = watched && !prev.watched;
    becameUnwatched = patch.watched === false && !!prev.watched;
    savedMeta = {
      ...sanitizeStoredMediaMeta(clientWatchMeta({ ...(prev.meta || {}), ...(patch.meta || {}) })),
      ...(stamp || (prev.meta && prev.meta.localKey ? { localKey: prev.meta.localKey, relPath: prev.meta.relPath } : {})),
    };
    all[storeKey] = {
      position,
      duration: keptDuration,
      watched,
      favorite: typeof patch.favorite === 'boolean' ? patch.favorite : !!prev.favorite,
      meta: savedMeta,
      updatedAt: nextStamp(),
    };
    if (Number(prev.traktPct) > 0) all[storeKey].traktPct = Number(prev.traktPct);
    if (prev.fromTrakt) all[storeKey].fromTrakt = true;
    if (becameUnwatched) stillWatchedElsewhere = keyStillWatchedOnAccount(all, ctx.user.id, key);
    return all;
  });
  if (becameWatched || (watchedNow && prevWasTrakt && !watchStats.hasFinish(store, ctx.user.id, key))) {
    watchStats.recordFinish(store, {
      userId: ctx.user.id, key, meta: savedMeta || patch.meta, duration: 0,
    });
  } else if (becameUnwatched && !stillWatchedElsewhere) {
    watchStats.removeFinish(store, { userId: ctx.user.id, key });
  }
  invalidateJellyfinNextCatalog(ctx.user.id);
}

function jellyfinWatchRows(ctx) {
  if (!ctx || !ctx.user) return [];
  return watchRowsForProfilesFromAll(store.read('watch', {}), ctx.user.id, jellyfinWatchProfileIds(ctx.user))
    .filter((row) => row && !row.hidden && !String(row.key).startsWith('live:') && !String(row.key).startsWith('audiobook:'));
}

function jellyfinCleanTitle(s) {
  return String(s || '').toLowerCase()
    .replace(/\s*(?:-|\u2013|\u2014)\s*s\d{1,2}\s*e\d{1,3}.*$/i, '')
    .replace(/\b(2160p|1080p|720p|576p|480p|4k|uhd|hdr10?|dv|dolby\s*vision|web[-.\s]?dl|webrip|bluray|brrip|remux|x26[45]|h\.?26[45]|hevc|avc)\b/gi, ' ')
    .replace(/[._()[\]{}]+/g, ' ')
    .replace(/\bs\d{1,2}\s*e\d{1,3}\b.*$/i, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function jellyfinResumeIdentity(row) {
  const key = String(row && row.key || '');
  // A file in your own folder is that file. It must not merge with another
  // folder, or with a catalog show that happens to share the title.
  // A stable episode key names its show: two paused episodes of one show are one card.
  const stable = parseLocalKey(key);
  if (stable && !stable.legacy) return stable.season !== undefined ? `localshow:${stable.libId}:${stable.id}` : key;
  const local = /^local:([^:]+):(\d+)$/i.exec(key);
  if (local) return `local:${local[1]}:${local[2]}`;
  const show = /^tmdb:tv:(\d+)/i.exec(key);
  if (show) return `tv:${show[1]}`;
  const movie = /^tmdb:movie:(\d+)/i.exec(key);
  if (movie) return `movie:${movie[1]}`;
  const meta = (row && row.meta) || {};
  const raw = String(meta.title || '');
  const title = jellyfinCleanTitle(raw);
  const kind = meta.type;
  const looksEpisode = kind === 'episode' || kind === 'tv' || /\bs\d{1,2}\s*e\d{1,3}\b/i.test(raw);
  const year = parseInt(meta.year, 10);
  const yearBit = !looksEpisode && year >= 1900 && year <= 2100 ? `:${year}` : '';
  if (title && looksEpisode) return `tv:${title}`;
  if (title && kind === 'movie') return `movie:${title}${yearBit}`;
  return key;
}

function jellyfinWatchResume(ctx) {
  if (!ctx || !ctx.user) return [];
  const rows = watchRowsForProfilesFromAll(store.read('watch', {}), ctx.user.id, jellyfinWatchProfileIds(ctx.user))
    .filter((row) => row && !row.watched && !row.hidden
      && ((row.position || 0) > 30 || (row.traktPct || 0) > 2)
      && !/^tmdb:tv:\d+$/.test(String(row.key || ''))
      && !String(row.key).startsWith('live:') && !String(row.key).startsWith('audiobook:'));
  // The website shows one card per show. Two paused episodes of the same show
  // would otherwise be two Jellyfin cards.
  const seen = new Set();
  const out = [];
  for (const row of rows) {
    const id = jellyfinResumeIdentity(row);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(row);
  }
  return out;
}

const jellyfinLocalImageCache = new Map();
const JELLYFIN_LOCAL_IMG_CAP = 2000;
function jellyfinLocalImage(ctx, libId, idx, wide) {
  const lib = store.read('libraries', { list: [] }).list.find((l) => l.id === libId);
  if (!lib || !lib.path) return null;
  const raw = libraryItemByIndex(libId, idx);
  if (!raw) return null;
  // Fast path: check TMDB art directly from SQLite/RAM before touching the filesystem
  // or SMB/registry drive-letter resolution (which otherwise blocks the event loop).
  const item = unboundLibraryItem(raw);
  const tmdb = wide ? item.backdrop : item.poster;
  if (typeof tmdb === 'string' && tmdb.startsWith('/')) return { tmdb };
  const cacheKey = `${libId}:${idx}:${wide ? 'w' : 'p'}:${raw.artFile || ''}:${raw.file || ''}`;
  const now = Date.now();
  const cached = jellyfinLocalImageCache.get(cacheKey);
  if (cached && cached.exp > now) {
    jellyfinLocalImageCache.delete(cacheKey);
    jellyfinLocalImageCache.set(cacheKey, cached);
    return cached.val;
  }
  const cacheSet = (val) => {
    jellyfinLocalImageCache.delete(cacheKey);
    jellyfinLocalImageCache.set(cacheKey, { val, exp: now + (val ? 300000 : 120000) });
    while (jellyfinLocalImageCache.size > JELLYFIN_LOCAL_IMG_CAP) {
      jellyfinLocalImageCache.delete(jellyfinLocalImageCache.keys().next().value);
    }
    return val;
  };
  const stored = raw.artFile && existingMediaPath(raw.artFile);
  if (stored && fs.existsSync(stored)) return cacheSet({ file: stored });
  const filePath = raw.file ? existingMediaPath(raw.file) : '';
  const dirPath = raw.dir ? existingMediaPath(raw.dir) : '';
  const videoBase = filePath ? path.parse(filePath).name : '';
  const dirs = [];
  if (dirPath) dirs.push(dirPath);
  if (filePath) {
    const folder = path.dirname(filePath);
    dirs.push(folder, path.dirname(folder));
  }
  for (const dir of dirs) {
    const beside = dir && findLibraryArt(dir, { videoBase, wide });
    if (beside && fs.existsSync(beside)) return cacheSet({ file: beside });
  }
  return cacheSet(null);
}

const localProbeCache = new Map();
const SUB_FILE = new Set(['.srt', '.vtt', '.ass', '.ssa']);
function jellyfinSidecarSubtitles(dir, videoBase) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const base = String(videoBase || '').toLowerCase();
  const rows = [];
  for (const name of names) {
    const ext = path.extname(name).toLowerCase();
    if (!SUB_FILE.has(ext)) continue;
    const parts = path.parse(name).name.toLowerCase().split(/[._\s-]+/).filter(Boolean);
    const forced = parts.includes('forced');
    const lang = [...parts].reverse().find((part) => /^[a-z]{2,3}$/.test(part) && !['forced', 'sdh', 'hi', 'cc'].includes(part)) || '';
    rows.push({
      file: path.join(dir, name),
      ext: ext.slice(1),
      lang,
      title: name,
      forced,
      preferred: base && path.parse(name).name.toLowerCase().startsWith(base) ? 0 : 1,
    });
  }
  rows.sort((a, b) => a.preferred - b.preferred || a.title.localeCompare(b.title));
  return rows.slice(0, 12).map(({ preferred, ...row }) => row);
}

function jellyfinLocalSubtitles(ctx, libId, idx) {
  const found = localLibraryItemFor(ctx, libId, idx);
  if (found.error || !found.item || !found.item.file) return [];
  const file = existingMediaPath(found.item.file);
  return jellyfinSidecarSubtitles(path.dirname(file), path.parse(found.item.file).name);
}

const embeddedSubtitleCache = new Map();
function jellyfinEmbeddedSubtitle(file, rel) {
  const key = `${file}:${rel}`;
  if (!embeddedSubtitleCache.has(key)) {
    const job = new Promise((resolve) => {
      let ff;
      try { ff = spawnSubtitleExtract(file, rel); } catch { return resolve(''); }
      const chunks = [];
      let settled = false;
      const done = (v) => { if (settled) return; settled = true; clearTimeout(timer); resolve(v); };
      ff.stdout.on('data', (d) => chunks.push(d));
      // Drain stderr (-progress pipe:2) so ffmpeg never deadlocks on a full 64 KB pipe buffer.
      if (ff.stderr) ff.stderr.resume();
      const timer = setTimeout(() => { try { ff.kill('SIGKILL'); } catch {} done(''); }, 20000);
      ff.on('close', () => done(Buffer.concat(chunks).toString('utf8')));
      ff.on('error', () => done(''));
    }).then((vtt) => {
      if (!vtt || !vtt.includes('WEBVTT')) {
        if (embeddedSubtitleCache.get(key) === job) embeddedSubtitleCache.delete(key);
      }
      return vtt;
    });
    embeddedSubtitleCache.set(key, job);
    while (embeddedSubtitleCache.size > 120) embeddedSubtitleCache.delete(embeddedSubtitleCache.keys().next().value);
  }
  return embeddedSubtitleCache.get(key);
}

async function jellyfinLocalSubtitleBody(ctx, libId, idx, streamIndex) {
  const found = localLibraryItemFor(ctx, libId, idx);
  if (found.error || !found.item || !found.item.file) return null;
  const file = existingMediaPath(found.item.file);
  const info = await jellyfinLocalMedia(ctx, libId, idx);
  const sidecars = jellyfinSidecarSubtitles(path.dirname(file), path.parse(found.item.file).name);
  const src = streamsWithSubtitles(info && info.probe, sidecars).byIndex.get(streamIndex);
  if (!src) return null;
  if (src.file) {
    try { return releaseSubtitleToVtt(await fs.promises.readFile(src.file), src.ext, src.lang || ''); } catch { return null; }
  }
  if (Number.isInteger(src.embedded)) {
    const vtt = await jellyfinEmbeddedSubtitle(file, src.embedded);
    return vtt && vtt.includes('WEBVTT') ? vtt : null;
  }
  return null;
}

async function jellyfinLocalMedia(ctx, libId, idx) {
  const row = jellyfinLocalOne(ctx, libId, idx);
  if (!row) return null;
  const minutes = Number(row.runtime) || 0;
  const file = row.file ? existingMediaPath(row.file) : '';
  if (!file) return { seconds: minutes > 0 ? minutes * 60 : 0, probe: null };
  let stat;
  try { stat = await fs.promises.stat(file); } catch { return { seconds: minutes > 0 ? minutes * 60 : 0, probe: null }; }
  const key = `${file}:${stat.size}:${Math.round(stat.mtimeMs)}`;
  if (!localProbeCache.has(key)) {
    const job = probeTracks(file).then((probe) => {
      if (!probe && localProbeCache.get(key) === job) localProbeCache.delete(key);
      return { seconds: (probe && probe.duration) || (minutes > 0 ? minutes * 60 : 0), probe };
    }).catch(() => {
      if (localProbeCache.get(key) === job) localProbeCache.delete(key);
      return { seconds: minutes > 0 ? minutes * 60 : 0, probe: null };
    });
    localProbeCache.set(key, job);
    while (localProbeCache.size > 400) localProbeCache.delete(localProbeCache.keys().next().value);
  }
  return await localProbeCache.get(key);
}

function jellyfinLocalFacets(ctx, libId) {
  if (!jellyfinLocalAllowed(ctx, libId) || !libraryDb.available) return { genres: [], years: [] };
  return libraryDb.facets(libId);
}

// Tear down active HLS ffmpeg sessions owned by this viewer when a Jellyfin client sends
// DELETE /Videos/ActiveEncodings or POST /Sessions/Playing/Stopped, so software libx264
// doesn't burn CPU + /tmp disk + NNTP bandwidth for 45+ minutes after playback stops.
function jellyfinStopPlayback(ctx, mountId) {
  const uid = ctx && ctx.user && ctx.user.id;
  if (!uid) return;
  let targets;
  if (mountId) {
    const found = mounts.get(String(mountId));
    if (!found) return; // unknown/item-UUID id must never tear down other devices' active HLS streams
    targets = [found];
  } else {
    targets = [...mounts.values()];
  }
  for (const vf of targets) {
    if (!vf || !vf._hls || !vf._hls.size) continue;
    for (const [k, sess] of [...vf._hls.entries()]) {
      if (sess && (!sess.uid || sess.uid === uid)) {
        closeHlsSession(sess);
        vf._hls.delete(k);
      }
    }
  }
}

function jellyfinLiveTvEnabled(user) {
  const s = settings.peek();
  if (s.jellyfinLiveTv !== true || !user) return false;
  return iptvSourcesForUser(user, s).length > 0;
}

async function jellyfinLiveChannels(ctx) {
  if (!ctx || !ctx.user || !jellyfinLiveTvEnabled(ctx.user)) return [];
  const s = settings.peek();
  let state;
  try { state = await ensureIptvChannelStateForUser(ctx.user); } catch { return []; }
  const favs = new Set((store.read('iptvfavs', {})[ctx.user.id]) || []);
  const hiddenGroups = ctx.user.role === 'admin' ? null : new Set(s.iptvHiddenGroups || []);
  const hideAdult = accountMaturityCapOf(ctx.user) < 4;
  const out = [];
  for (const ch of (state && state.channels) || []) {
    if (!ch || (hiddenGroups && hiddenGroups.size && iptvGroupHiddenGlobally(ch, hiddenGroups))) continue;
    if (hideAdult && isAdultIptvChannel(ch)) continue;
    const nativeMime = ch.nativeMime || iptvNativeMime(ch.nativeUrl || ch.url);
    out.push({
      idx: ch.idx,
      id: ch.id,
      name: ch.name || `Channel ${ch.idx + 1}`,
      group: ch.group || 'Other',
      logo: ch.logo || '',
      number: String(out.length + 1),
      fav: favs.has(ch.id),
      nativeMime,
      sourceId: ch.sourceId || '',
      tvgId: ch.tvgId || '',
      tvgName: ch.tvgName || '',
      xtreamId: ch.xtreamId || '',
    });
  }
  return out;
}

function jellyfinLivePrograms(ctx, channels, { from, to } = {}) {
  const byId = new Map();
  if (!ctx || !ctx.user || !Array.isArray(channels) || !channels.length) return byId;
  const startMs = Number(from) || (Date.now() - 60 * 60000);
  const endMs = Number(to) || (Date.now() + 6 * 3600000);
  const srcById = new Map();
  for (const src of iptvSourcesFromSettings(settings.peek())) {
    srcById.set(src.id, { src, ramEpg: warmXmltvFromRam(src) });
  }
  const warmedSources = new Set();
  for (const ch of channels) {
    const sid = ch && ch.sourceId ? cleanIptvSourceId(ch.sourceId) : IPTV_LEGACY_SOURCE_ID;
    const entry = srcById.get(sid) || null;
    const src = entry ? entry.src : null;
    const ramEpg = entry ? entry.ramEpg : null;
    let progs = [];
    if (ramEpg) {
      progs = xmltvListFor(ramEpg, ch).filter((p) => p.stop > startMs && p.start < endMs);
    } else if (src && xmltvGuideUrl(src) && !warmedSources.has(src.id)) {
      warmedSources.add(src.id);
      const srcChans = (iptvSourceCaches.get(cleanIptvSourceId(src.id)) || {}).channels || [];
      ensureXmltv(src, srcChans).catch(() => {});
    }
    if (!progs.length) {
      const fb = fallbackProgramme(ch, startMs, endMs);
      if (fb) progs = [fb];
    }
    if (progs.length) byId.set(ch.id, progs.slice(0, 24));
  }
  return byId;
}

function jellyfinLivePlayUrls(ctx, ch) {
  if (!ctx || !ctx.user || !ch) return null;
  const channelScope = `iptv:${ch.idx}:${ch.id}`;
  const token = auth.streamToken(ctx.user.id, channelScope);
  const cid = encodeURIComponent(ch.id);
  const t = encodeURIComponent(token);
  const nativeUrl = `/api/iptv/native/${ch.idx}?cid=${cid}&t=${t}`;
  const hlsUrl = `/api/iptv/hls/${ch.idx}/index.m3u8?cid=${cid}&t=${t}`;
  return {
    nativeUrl,
    nativeMime: ch.nativeMime || 'video/mp2t',
    hlsUrl,
    hasFfmpeg: !!detectFfmpeg(),
  };
}

function jellyfinLiveFavorite(ctx, ch, wantFav) {
  if (!ctx || !ctx.user || !ch || !ch.id) return false;
  let on = false;
  store.update('iptvfavs', {}, (all) => {
    const list = new Set(all[ctx.user.id] || []);
    if (wantFav) { list.add(ch.id); on = true; }
    else { list.delete(ch.id); on = false; }
    all[ctx.user.id] = [...list];
    return all;
  });
  return on;
}

const jellyfinLiveLogoCache = new Map();
const jellyfinLiveLogoInflight = new Map();
const jellyfinLiveLogoIndex = new WeakMap();
const liveLogoHttpAgent = new http.Agent({ keepAlive: true, maxSockets: 16 });
const liveLogoHttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 16 });
const JELLYFIN_LOGO_CAP = 500;
const JELLYFIN_LOGO_BYTES_MAX = 16 * 1024 * 1024;
let jellyfinLiveLogoBytes = 0;

function jellyfinLiveLogoChannelByUuid(chans, target, idForChannel) {
  if (!Array.isArray(chans) || !chans.length) return null;
  let idx = jellyfinLiveLogoIndex.get(chans);
  if (!idx) {
    idx = new Map();
    for (const c of chans) {
      if (c && c.logo) idx.set(String(idForChannel(c.id)).toLowerCase(), c);
    }
    jellyfinLiveLogoIndex.set(chans, idx);
  }
  return idx.get(target) || null;
}

function jellyfinLiveLogoCacheSet(url, val, ttlMs) {
  const prev = jellyfinLiveLogoCache.get(url);
  if (prev && prev.val && prev.val.buf) {
    jellyfinLiveLogoBytes = Math.max(0, jellyfinLiveLogoBytes - prev.val.buf.length);
  }
  jellyfinLiveLogoCache.delete(url);
  jellyfinLiveLogoCache.set(url, { val, exp: Date.now() + ttlMs });
  if (val && val.buf) jellyfinLiveLogoBytes += val.buf.length;
  while (jellyfinLiveLogoCache.size > JELLYFIN_LOGO_CAP || jellyfinLiveLogoBytes > JELLYFIN_LOGO_BYTES_MAX) {
    const oldestKey = jellyfinLiveLogoCache.keys().next().value;
    if (oldestKey === undefined) break;
    const old = jellyfinLiveLogoCache.get(oldestKey);
    jellyfinLiveLogoCache.delete(oldestKey);
    if (old && old.val && old.val.buf) {
      jellyfinLiveLogoBytes = Math.max(0, jellyfinLiveLogoBytes - old.val.buf.length);
    }
  }
}

function sniffRasterLogoMime(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (buf.length >= 6 && (buf.subarray(0, 6).toString('ascii') === 'GIF87a' || buf.subarray(0, 6).toString('ascii') === 'GIF89a')) return 'image/gif';
  return null;
}

async function jellyfinLiveLogo(uuid, idForChannel) {
  const s = settings.peek();
  if (s.jellyfinApps !== true || s.jellyfinLiveTv !== true) return null;
  let target = String(uuid || '').trim().toLowerCase();
  if (/^[0-9a-f]{32}$/.test(target)) {
    target = `${target.slice(0, 8)}-${target.slice(8, 12)}-${target.slice(12, 16)}-${target.slice(16, 20)}-${target.slice(20, 32)}`;
  }
  const sources = iptvSourcesFromSettings(s);
  const srcById = new Map(sources.map((x) => [cleanIptvSourceId(x.id), x]));
  let ch = jellyfinLiveLogoChannelByUuid((iptvCache && iptvCache.channels) || [], target, idForChannel);
  if (!ch) {
    // Also search shared (non-personal) source caches so logos still resolve when
    // iptvCache holds another user's slice or hasn't been rebuilt yet.
    for (const src of sources) {
      if (src && src.ownerUserId) continue;
      const list = (iptvSourceCaches.get(cleanIptvSourceId(src.id)) || {}).channels || [];
      const hit = jellyfinLiveLogoChannelByUuid(list, target, idForChannel);
      if (hit) { ch = hit; break; }
    }
  }
  if (!ch || !ch.logo) return null;
  // Unauthenticated Jellyfin image endpoint must never expose channels from personal user playlists.
  const src = srcById.get(cleanIptvSourceId(ch.sourceId || ''));
  if (src && src.ownerUserId) return null;
  const logoUrl = String(ch.logo);
  const now = Date.now();
  const cached = jellyfinLiveLogoCache.get(logoUrl);
  if (cached && cached.exp > now) {
    jellyfinLiveLogoCache.delete(logoUrl);
    jellyfinLiveLogoCache.set(logoUrl, cached);
    return cached.val;
  }
  let job = jellyfinLiveLogoInflight.get(logoUrl);
  if (!job) {
    const fetchLogo = async (currentUrl, hops = 0) => {
      if (hops > 3) return null;
      let pin;
      try { pin = await validateAndPinIptvUrl(currentUrl, 'Live TV logo'); }
      catch { return null; }
      const result = await new Promise((resolve) => {
        const u = new URL(pin.href);
        const mod = u.protocol === 'https:' ? https : http;
        const req = mod.get({
          hostname: u.hostname,
          port: u.port || undefined,
          path: `${u.pathname}${u.search}`,
          agent: u.protocol === 'https:' ? liveLogoHttpsAgent : liveLogoHttpAgent,
          headers: { 'user-agent': 'Triboon/1.0' },
          lookup: pin.lookup,
          timeout: 4000,
        }, (res) => {
          if ([301, 302, 307, 308].includes(res.statusCode) && res.headers.location) {
            const loc = String(res.headers.location);
            res.resume();
            try { return resolve({ redirect: new URL(loc, pin.href).href }); }
            catch { return resolve(null); }
          }
          if (res.statusCode !== 200) { res.resume(); return resolve(null); }
          const type = String(res.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
          if (!type.startsWith('image/') || type.includes('svg')) { res.resume(); return resolve(null); }
          const chunks = [];
          let bytes = 0;
          res.on('data', (chunk) => {
            bytes += chunk.length;
            if (bytes > 2 * 1024 * 1024) { req.destroy(); return resolve(null); }
            chunks.push(chunk);
          });
          res.on('end', () => {
            const buf = Buffer.concat(chunks);
            const sniffed = sniffRasterLogoMime(buf);
            if (!sniffed) return resolve(null);
            resolve({ type: sniffed, buf });
          });
          res.on('error', () => resolve(null));
        });
        req.on('timeout', () => { req.destroy(); resolve(null); });
        req.on('error', () => resolve(null));
      });
      if (result && result.redirect) return fetchLogo(result.redirect, hops + 1);
      return result;
    };
    job = fetchLogo(logoUrl, 0).then((val) => {
      jellyfinLiveLogoCacheSet(logoUrl, val, val ? 30 * 60000 : 2 * 60000);
      return val;
    }).finally(() => {
      jellyfinLiveLogoInflight.delete(logoUrl);
    });
    jellyfinLiveLogoInflight.set(logoUrl, job);
  }
  return await job;
}

const mediaAppDeps = {
  auth, settings, send, readJson, throttled, clientIp, tmdb, loginIpLocked, noteLoginFailure, directGrantAddress,
  jellyfinPlay, jellyfinPrepare, jellyfinStream, jellyfinLocalPlay, jellyfinNextCatalog, jellyfinCoverFile: jellyfinCoverCustom,
  jellyfinSubtitleStreams, jellyfinSubtitleBody, jellyfinSubtitleWarm, jellyfinTracks, jellyfinStopPlayback,
  jellyfinLiveTvEnabled, jellyfinLiveChannels, jellyfinLivePrograms, jellyfinLivePlayUrls, jellyfinLiveFavorite, jellyfinLiveLogo,
  localLibraries: jellyfinLocalLibraries,
  localPage: jellyfinLocalPage,
  localOne: jellyfinLocalOne,
  localByKey: jellyfinLocalByKey,
  localImage: jellyfinLocalImage,
  localMediaInfo: jellyfinLocalMedia,
  localSubtitles: jellyfinLocalSubtitles,
  localSubtitleBody: jellyfinLocalSubtitleBody,
  subtitleOnPlayerClock: jellyfinSubtitleOnPlayerClock,
  jellyfinMarkDirect,
  localFacets: jellyfinLocalFacets,
  localSearch: jellyfinLocalSearch,
  jellyfinWatchGet, jellyfinWatchSave, jellyfinWatchResume, jellyfinWatchRows,
  clearLoginThrottle: (key) => limiter.clear(key),
};
bindJellyfin(mediaAppDeps);

const MIME = { '.html': 'text/html; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.js': 'text/javascript', '.css': 'text/css', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
  '.json': 'application/json', '.map': 'application/json', '.woff': 'font/woff', '.wasm': 'application/wasm',
  '.webmanifest': 'application/manifest+json', '.gif': 'image/gif', '.webp': 'image/webp', '.ttf': 'font/ttf' };

function jellyfinQueryHint(url) {
  const q = url && url.searchParams;
  if (!q) return '';
  const keys = ['ParentId', 'IncludeItemTypes', 'MediaTypes', 'Filters', 'SortBy', 'Limit', 'StartIndex', 'SeriesId', 'SeasonId'];
  const bits = [];
  for (const key of keys) {
    const value = q.get(key) || q.get(key.charAt(0).toLowerCase() + key.slice(1));
    if (value) bits.push(`${key}=${String(value).slice(0, 48)}`);
  }
  // Names only: a token or session value never reaches the log.
  const shown = new Set(keys.map((k) => k.toLowerCase()));
  const others = [...new Set([...q.keys()].map((k) => k.slice(0, 32)))].filter((k) => !shown.has(k.toLowerCase()));
  if (others.length) bits.push(`also=${others.slice(0, 12).join(',')}`);
  return bits.length ? ` ${bits.join(' ')}` : '';
}

function jellyfinClientLabel(req) {
  const hdr = (req && req.headers) || {};
  const authz = String(hdr.authorization || hdr['x-emby-authorization'] || '');
  const client = (authz.match(/Client="([^"]{1,40})"/i) || [])[1] || '';
  const device = (authz.match(/Device="([^"]{1,40})"/i) || [])[1] || '';
  const version = (authz.match(/Version="([^"]{1,24})"/i) || [])[1] || '';
  const named = [client, device, version].filter(Boolean).join(' ');
  if (named) return named;
  const ua = String(hdr['user-agent'] || '').replace(/\s+/g, ' ').slice(0, 80);
  return ua || 'unknown app';
}

function jellyfinClientShell(req) {
  const ua = String(req.headers['user-agent'] || '');
  if (/Triboon/i.test(ua)) return false;
  if (/Jellyfin/i.test(ua)) return true;
  return /;\s*wv\)/.test(ua);
}

function jellyfinWebDir() {
  const dir = process.env.TRIBOON_JELLYFIN_WEB || path.join(DATA_DIR, 'jellyfin-web');
  try { if (fs.existsSync(path.join(dir, 'index.html'))) return dir; } catch {}
  return null;
}

const server = http.createServer(async (req, res) => {
  const rawPathname = String(req.url || '').split('?')[0];
  if (isStreamingSocketPath(rawPathname)) res.shouldKeepAlive = false;
  // Nothing under /api/ is a page to run, so even a reply that slips through as HTML gets no script,
  // no storage and no same-origin rights. The Cast receiver page sets its own policy.
  if (String(req.url || '').startsWith('/api/')) res.setHeader('content-security-policy', "sandbox allow-downloads; default-src 'none'");
  let abortedClosed = false;
  const closeAbortedRequest = () => {
    if (abortedClosed) return;
    abortedClosed = true;
    try { if (req.socket && !req.socket.destroyed) req.socket.destroy(); } catch {}
    try { req.destroy(); } catch {}
    try { if (!res.destroyed) res.destroy(); } catch {}
  };
  req.on('aborted', closeAbortedRequest);
  req.on('close', () => {
    if (!req.complete && !res.writableEnded) closeAbortedRequest();
  });
  res.on('close', () => {
    if (!res.writableEnded) {
      try { if (req.socket && !req.socket.destroyed) req.socket.destroy(); } catch {}
    }
  });
  res.on('error', () => {});
  const aeHdr = String(req.headers['accept-encoding'] || '');
  res._acceptsGzip = /\bgzip\b/i.test(aeHdr);
  res._acceptsBr = /\bbr\b/i.test(aeHdr);
  let url;
  try { url = new URL(req.url, `http://${req.headers.host || 'x'}`); }
  catch { return send(res, 400, { error: 'bad request' }); }
  const p = url.pathname;
  try {
    // The receiver page is a public, non-/api route the owner registers in the Cast console; route
    // it through the same deny-by-default table (it declares auth:'public') instead of the static
    // handler, so it gets the relaxed CSP the CAF SDK needs.
    if (p === '/cast/receiver') {
      const route = ROUTES.find((r) => r.m === (req.method === 'HEAD' ? 'GET' : req.method) && r.re.test(p));
      if (route) return await route.h({ req, res, url, m: route.re.exec(p) });
      return send(res, 404, { error: 'not found' });
    }
    if (p.startsWith('/api/')) {
      // CORS preflight (OPTIONS) for the media routes ONLY. A Custom Web Receiver on a different
      // origin sends this before a Range/adaptive fetch. Answer 204 with the media CORS headers and
      // do not touch auth (a preflight carries no token). Non-media OPTIONS falls through to 404.
      if (req.method === 'OPTIONS' && isMediaCorsPath(p)) {
        return send(res, 204, '', mediaCorsHeaders(req));
      }
      const method = req.method === 'HEAD' ? 'GET' : req.method;
      const route = ROUTES.find((r) => r.m === method && r.re.test(p));
      if (!route) return send(res, 404, { error: 'not found' }); // deny by default
      // Reflect CORS onto media responses. The handlers below call res.writeHead(code, {...}) with
      // their own header map; setHeader here pre-seeds the CORS keys, and Node merges them (the
      // handler's writeHead map wins on any key collision — none of the media handlers set CORS
      // keys, so this is purely additive). Applied by PATH, so it also covers 401/404/416 media
      // errors, which a receiver still needs to read cross-origin.
      if (isMediaCorsPath(p)) {
        const cors = mediaCorsHeaders(req);
        for (const [k, v] of Object.entries(cors)) { try { res.setHeader(k, v); } catch {} }
      }
      const ctx = { req, res, url, m: route.re.exec(p) };

      if (route.auth !== 'public') {
        // Drain any inbound body and ignore its socket errors before rejecting, so a
        // request still uploading when we say 401/403 doesn't surface as ECONNRESET.
        const reject = (code, body) => { req.on('error', () => {}); req.resume(); return send(res, code, body); };
        const token = bearer(req, url, route.auth === 'stream');
        const claims = auth.verifyToken(token, route.auth === 'stream' ? 'stream' : 'session')
          || (route.auth === 'stream' ? auth.verifyToken(token, 'session') : null);
        if (!claims) return reject(401, { error: 'authentication required' });
        ctx.claims = claims;
        ctx.user = auth.getUser(claims.uid);
        if (!ctx.user) return reject(401, { error: 'unknown user' });
        if (!auth.claimsValidForUser(claims, ctx.user)) return reject(401, { error: 'session expired' });
        if (route.auth === 'admin' && !profileCanUseAdmin(ctx.user, ctx)) return reject(403, { error: 'admin only' });
      }
      return await route.h(ctx);
    }

    // Jellyfin apps speak their own addresses (/System, /Users, ...), not /api.
    // The door is a 404 until an admin turns jellyfinApps on. Signed-in calls
    // use the same session token as the Triboon app, read from the Jellyfin header.
    if (isJellyfinPath(p)) {
      if (!jellyfinEnabled(settings.peek())) {
        req.on('error', () => {});
        req.resume();
        return send(res, 404, { error: 'not found' });
      }
      const cors = jellyfinCors(req);
      for (const [k, v] of Object.entries(cors)) { try { res.setHeader(k, v); } catch {} }
      if (req.method === 'OPTIONS') return send(res, 204, '', cors);
      const method = req.method === 'HEAD' ? 'GET' : req.method;
      const pathLower = normalizeJellyfinPath(p);
      res._failScope = 'jellyfin';
      res._failWhat = `${method} ${p}${jellyfinQueryHint(url)} ${jellyfinClientLabel(req)}`;
      // With Debug logging on, every door call is written with its answer, so
      // the last line before a TV app closes names the call that broke it.
      if (debug.enabled()) {
        const began = Date.now();
        res.once('close', () => debug.log('jellyfin', `${res._failWhat} -> ${res.statusCode} ${Date.now() - began}ms`));
      }
      const route = JELLYFIN_ROUTES.find((r) => r.m === method && r.re.test(pathLower));
      if (!route) { req.on('error', () => {}); req.resume(); return send(res, 404, { error: 'not found' }); }
      const ctx = { req, res, url, m: route.re.exec(pathLower), kind: route.kind };
      if (route.auth !== 'public') {
        const reject = (code, body) => { req.on('error', () => {}); req.resume(); return send(res, code, body, cors); };
        const token = jellyfinToken(req);
        const claims = auth.verifyToken(token, 'session');
        const grant = !claims && route.kind === 'video' ? directGrantUser(directGrantAddress(ctx), url, ctx.m[1]) : null;
        if (grant) {
          ctx.user = auth.getUser(grant.uid);
          if (!ctx.user) return reject(401, { error: 'unknown user' });
          if ((ctx.user.sessionEpoch || 0) !== grant.epoch) return reject(401, { error: 'session expired' });
          ctx.directGrant = true;
          ctx.directGrantMountId = grant.mountId || '';
          return await route.h(ctx);
        }
        // A caption address carries a stream token bound to its one mount (F2-1). It is
        // accepted only on the caption route and only for the mount in the path.
        if (!claims && route.kind === 'subtitle' && token) {
          const streamClaims = auth.verifyToken(token, 'stream');
          const sub = streamClaims ? String(streamClaims.sub || '').toLowerCase() : '';
          const streamUser = streamClaims ? auth.getUser(streamClaims.uid) : null;
          if (sub && ctx.m && sub === String(ctx.m[2] || '') && streamUser && auth.claimsValidForUser(streamClaims, streamUser)) {
            ctx.user = streamUser;
            ctx.claims = streamClaims;
            return await route.h(ctx);
          }
        }
        if (!claims) return reject(401, { error: 'authentication required' });
        ctx.claims = claims;
        ctx.user = auth.getUser(claims.uid);
        if (!ctx.user) return reject(401, { error: 'unknown user' });
        if (!auth.claimsValidForUser(claims, ctx.user)) return reject(401, { error: 'session expired' });
      }
      return await route.h(ctx);
    }

    // The phone app is a window onto the server website. Give that window
    // Jellyfin's page. Never hand it Triboon's page: Triboon's script name
    // looks like Jellyfin's, so the phone would stay on the wrong site.
    // The browser and the Triboon app keep Triboon's page.
    const jfEnabled = jellyfinEnabled(settings.peek());
    const jellyfinPath = p === '/web' || p === '/web/' || p.startsWith('/web/');
    const jellyfinShell = jfEnabled && (jellyfinClientShell(req) || jellyfinPath);
    const jfDir = jellyfinShell ? jellyfinWebDir() : null;
    if (jellyfinShell && !jfDir && (p === '/' || p === '/web' || p.startsWith('/web/'))) {
      res.writeHead(503, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-cache',
        'x-content-type-options': 'nosniff',
      });
      return res.end('<!doctype html><title>Jellyfin</title><p>The Jellyfin page is not on this server yet.</p>');
    }
    if (jfDir && (p === '/' || p === '/web')) {
      res.writeHead(302, { location: '/web/', 'cache-control': 'no-cache' });
      return res.end();
    }
    const webRoot = (jfDir && (p === '/web/' || p.startsWith('/web/'))) ? jfDir : WEB_DIR;

    // ---- static UI (public shell; the app gates itself on /api/me) ----
    let file = (p === '/' || p === '/web' || p === '/web/' || p === '/web/index.html') ? '/index.html' : p;
    if (webRoot !== WEB_DIR) {
      file = (p === '/web/' || p === '/web/index.html') ? '/index.html' : p.slice(4);
      // Jellyfin names files with a real @. The request still says %40, and the
      // URL parser leaves that encoded, so the lookup missed and the script
      // came back as plain text.
      try { file = decodeURIComponent(file); } catch { return send(res, 400, 'bad path'); }
    }
    if (file.includes('\0') || file.includes('\\') || /(?:^|\/)\.\.(?:\/|$)/.test(file)) {
      return send(res, 403, 'forbidden');
    }
    const rootResolved = path.resolve(webRoot);
    const full = path.resolve(rootResolved, '.' + (file.startsWith('/') ? file : '/' + file));
    const rel = path.relative(rootResolved, full);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return send(res, 403, 'forbidden');
    let sst = null;
    try { const s = fs.statSync(full); if (s.isFile()) sst = s; } catch {}
    if (sst) {
      const etag = `W/"${sst.size}-${Math.round(sst.mtimeMs)}"`;
      const extLower = path.extname(full).toLowerCase();
      const isHtml = extLower === '.html';
      const headers = { 'content-type': MIME[extLower] || 'application/octet-stream',
        'x-content-type-options': 'nosniff', etag };
      // Without an explicit policy, Chrome/WebView HEURISTICALLY caches index.html — the TV
      // app then runs a stale UI for days after a deploy. Revalidate on every load (cheap on
      // LAN; the page is one file) so every client always runs the UI the server ships.
      headers['cache-control'] = isHtml ? 'no-cache' : 'private, max-age=3600';
      if (isHtml) {
        // Jellyfin's page loads its own bundles and posters from the catalog host.
        // Triboon's page stays locked down.
        headers['content-security-policy'] = webRoot !== WEB_DIR
          ? "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; " +
            "style-src 'self' 'unsafe-inline'; img-src 'self' https: http: data: blob:; " +
            "media-src 'self' blob: https: http:; connect-src 'self' ws: wss: https: http:; " +
            "font-src 'self' data:; worker-src 'self' blob:; frame-src 'self'; " +
            "object-src 'none'; base-uri 'self'; frame-ancestors 'self'"
          : "default-src 'self'; script-src 'self' 'unsafe-inline'; " +
          "style-src 'self' 'unsafe-inline'; img-src 'self' https: http: data:; media-src 'self' blob:; " +
          "connect-src 'self'; frame-src 'none'; " +
          "object-src 'none'; base-uri 'self'; frame-ancestors 'self'";
        headers['x-frame-options'] = 'SAMEORIGIN';
        // NOT no-referrer: YouTube refuses to authorize many embeds without an origin referrer.
        headers['referrer-policy'] = 'strict-origin-when-cross-origin';
      }
      // Revalidation: an unchanged asset (same size+mtime) → 304 with no body, so the ~1.2MB UI costs
      // ~0 bytes on every reload after the first (on top of gzip). no-cache keeps it always-fresh.
      if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers); return res.end(); }
      // Compress text assets (html/css/js/svg/json): Brotli (~515 KB) or Gzip (~675 KB) for the UI.
      // Cache per file (bounded LRU of 64 entries, keyed by size+mtime → auto-refreshes on edit).
      if ((res._acceptsBr || res._acceptsGzip) && /\.(html?|css|m?js|svg|json|xml|txt|map)$/i.test(full)) {
        let entry = _staticGzipCache.get(full);
        let rawBuf = null;
        if (!entry || entry.size !== sst.size || entry.mtimeMs !== sst.mtimeMs) {
          try {
            rawBuf = fs.readFileSync(full);
            entry = { gz: null, br: null, size: sst.size, mtimeMs: sst.mtimeMs };
            if (_staticGzipCache.has(full)) _staticGzipCache.delete(full);
            _staticGzipCache.set(full, entry);
            while (_staticGzipCache.size > 64) {
              const oldestKey = _staticGzipCache.keys().next().value;
              if (oldestKey === undefined) break;
              _staticGzipCache.delete(oldestKey);
            }
          } catch { entry = null; }
        }
        if (entry && res._acceptsBr && !entry.br) {
          try {
            entry.br = zlib.brotliCompressSync(rawBuf || fs.readFileSync(full), {
              params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 },
            });
          } catch { entry.br = null; }
        } else if (entry && !res._acceptsBr && res._acceptsGzip && !entry.gz) {
          try { entry.gz = zlib.gzipSync(rawBuf || fs.readFileSync(full)); }
          catch { entry.gz = null; }
        }
        if (entry && ((res._acceptsBr && entry.br) || entry.gz)) {
          const useBr = !!(res._acceptsBr && entry.br);
          const payload = useBr ? entry.br : entry.gz;
          headers['content-encoding'] = useBr ? 'br' : 'gzip';
          headers.vary = headers.vary ? `${headers.vary}, Accept-Encoding` : 'Accept-Encoding';
          headers['content-length'] = String(payload.length);
          res.writeHead(200, headers);
          return res.end(req.method === 'HEAD' ? undefined : payload);
        }
      }
      res.writeHead(200, headers);
      if (req.method === 'HEAD') return res.end();
      const rs = fs.createReadStream(full);
      rs.on('error', () => { try { res.destroy(); } catch {} }); // file vanished mid-read → don't crash
      res.once('close', () => { if (!rs.destroyed) rs.destroy(); });
      return rs.pipe(res);
    }
    return send(res, 404, 'not found');
  } catch (e) {
    if (e && e.status === 499) {
      try { if (req.socket && !req.socket.destroyed) req.socket.destroy(); } catch {}
      try { req.destroy(); } catch {}
      try { if (!res.destroyed) res.destroy(); } catch {}
      return;
    }
    // Errors that carry an explicit status are intentional client-facing messages; anything
    // else is internal — log it fully here, return a generic line (no paths/URLs/creds).
    // A 5xx with a status is still a failure the owner needs to see (a 502 "provider
    // unreachable" on /api/stream is a broken movie); 4xx stays quiet — that is the
    // caller's mistake, and the route already said so in its reply.
    const status = Number(e && e.status) || 0;
    const route = `${req.method} ${p}`;
    if (!status) {
      const top = String((e && e.stack) || '').split('\n').slice(1, 3).map((l) => l.trim()).join(' <- ');
      debug.fail('http', `${route} crashed: ${(e && e.message) || e}${top ? ` @ ${top}` : ''}`);
    } else if (status >= 500) {
      debug.fail('http', `${route} ${status}: ${e.message}`);
    }
    if (!res.headersSent) {
      return send(res, status || 500, { error: status ? e.message : 'internal error' });
    }
    // Headers already went out: the client sees a cut stream, not a status. Say so here,
    // or a movie that stops at 41:00 leaves nothing in the log at all.
    if (status < 500 && status) debug.fail('http', `${route} failed after the reply started (${status}): ${e.message}`);
    try { res.end(); } catch {}
  }
});
server.requestTimeout = 30000;
server.headersTimeout = 20000;
server.keepAliveTimeout = 15000;
server.timeout = 30000;
server.maxRequestsPerSocket = 100;
server.on('clientError', (err, socket) => {
  try { socket.destroy(); } catch {}
});
attachJellyfinSocket(server);

// ---------- housekeeping sweep ----------
// Mounts hold a segment map (can be tens of MB for a big release) and were historically kept
// until restart — a household browsing for weeks would leak serious memory. Evict mounts idle
// past the TTL (or oldest-idle beyond the cap), drop their live-mount reuse entries, expire
// old play sessions, and purge expired Quick Connect codes.
const MOUNT_IDLE_MS = 45 * 60000;   // idle = no stream/remux/tracks/subtitle touch
const HLS_IDLE_MS = 3 * 60000;      // kill abandoned HLS encoders whose client stopped pulling segments
const MOUNT_CAP = 16;
function sweep(now = Date.now()) {
  for (const vf of mounts.values()) {
    if (!vf || !vf._hls || !vf._hls.size) continue;
    for (const [k, sess] of [...vf._hls.entries()]) {
      if (sess && now - (sess.lastAccess || sess.createdAt || 0) > HLS_IDLE_MS) {
        closeHlsSession(sess);
        vf._hls.delete(k);
      }
    }
  }
  const evicted = [];
  const protectedIds = sessionProtectedMountIds(now);
  const idle = [...mounts.values()].filter((vf) =>
    !protectedIds.has(vf.id) && !mountHasActivePlayback(vf, now)
      && now - (vf._touched || vf.mountedAt || 0) > MOUNT_IDLE_MS);
  for (const vf of idle) {
    debug.log('sweep', `idle ${vf.id} "${String(vf.name || '').slice(0, 80)}" idleMs=${now - (vf._touched || vf.mountedAt || 0)}`);
    releaseMountResources(vf); mounts.delete(vf.id); evicted.push(vf.id);
  }
  if (mounts.size > MOUNT_CAP) {
    const removable = [...mounts.values()]
      .filter((vf) => !protectedIds.has(vf.id) && !mountHasActivePlayback(vf, now))
      .sort((a, b) => ((a._touched || a.mountedAt || 0) - (b._touched || b.mountedAt || 0)));
    let overflow = mounts.size - MOUNT_CAP;
    for (const vf of removable) {
      if (overflow <= 0) break;
      debug.log('sweep', `cap ${vf.id} "${String(vf.name || '').slice(0, 80)}" live=${mounts.size} cap=${MOUNT_CAP}`);
      releaseMountResources(vf);
      mounts.delete(vf.id);
      evicted.push(vf.id);
      overflow--;
    }
  }
  for (const [url, id] of pipeline.mountByUrl) if (!mounts.has(id)) pipeline.mountByUrl.delete(url);
  if (typeof pipeline.prunePreparedMaps === 'function') pipeline.prunePreparedMaps();
  if (retiredPools.size) closeIdleRetiredPools(now);
  for (const [id, s] of pipeline.sessions) if (now - (s.createdAt || 0) > SESSION_TTL_MS) pipeline.sessions.delete(id);
  // Activity/presence are otherwise pruned only when an admin polls /api/activity — collect stale
  // rows here too so the maps can't accumulate on a server whose admin never opens the screen.
  for (const [id, row] of activitySessions) if (now - ((row && row.updatedAt) || 0) > ACTIVITY_TTL_MS) activitySessions.delete(id);
  for (const [key, row] of presenceSessions) if (now - ((row && row.lastSeen) || 0) > PRESENCE_TTL_MS) presenceSessions.delete(key);
  pruneRemoteCommands(now);
  // Prune expired digest-keyed location labels and cap the in-memory cache as a backstop.
  for (const [key, hit] of geoCache) if (now - ((hit && hit.at) || 0) > GEO_TTL_MS) geoCache.delete(key);
  if (geoCache.size > 500) {
    const oldest = [...geoCache.entries()].sort((a, b) => ((a[1] && a[1].at) || 0) - ((b[1] && b[1].at) || 0));
    for (const [key] of oldest.slice(0, geoCache.size - 500)) geoCache.delete(key);
  }
  if (evicted.length) {
    pipeline.rebalancePlaybackWindows(now);
  }
  auth.sweepQuickConnect();
  if (evicted.length) console.log(`[sweep] evicted ${evicted.length} idle mount(s), ${mounts.size} live`);
  return evicted;
}
// A throw inside setInterval is an uncaughtException — it would take down every live stream.
const sweepTimer = setInterval(() => { try { sweep(); } catch (e) { console.error('[sweep]', e.message); } }, 5 * 60000);
sweepTimer.unref();

if (require.main === module) {
  // The log pipe is not sacred. When stdout/stderr disappear (service wrapper rotates or drops the
  // pipe, `docker logs` detaches with a full buffer, the launching terminal closes) every console.*
  // write throws EPIPE. Without these listeners that EPIPE is an 'error' event on process.stderr →
  // an uncaughtException → the guard below logs it with console.error → EPIPE again → a hot loop at
  // 100% CPU in which GETs still crawl through but every POST body starves and dies at the 10s body
  // timer. Seen live: a 15h-old server took Continue Watching down with "Failed to fetch" while
  // /api/server still answered. Swallow the pipe error; the app must never depend on its logger.
  for (const stream of [process.stdout, process.stderr]) {
    if (stream && typeof stream.on === 'function') stream.on('error', () => {});
  }
  // Last-resort blast-radius guard (production only — tests import the module and must still surface
  // real errors). A single stray stream/socket 'error' event or rejected probe must NEVER crash the
  // whole process and 502 every other user's playback. Real fixes live at the source; this keeps the
  // box serving and logs the full stack so genuine bugs stay visible. The logging itself is
  // re-entrancy-safe and flood-limited so a broken logger or an error storm can never become the
  // outage: at most 20 lines per 10s, and a failing console.error is ignored.
  const guardLog = (() => {
    let windowStart = 0, count = 0, inLog = false;
    return (tag, e) => {
      if (inLog) return; // console.error threw while we were logging — never recurse
      const now = Date.now();
      if (now - windowStart > 10000) { windowStart = now; count = 0; }
      if (++count > 20) return;
      inLog = true;
      try { console.error(tag, (e && e.stack) || e); } catch {} finally { inLog = false; }
    };
  })();
  process.on('uncaughtException', (e) => guardLog('[uncaught]', e));
  process.on('unhandledRejection', (e) => guardLog('[unhandledRejection]', e));
  // A failed listen (almost always EADDRINUSE — another program or a second Triboon instance already
  // on this port) otherwise bubbles up as an *uncaught* error, drains the event loop, and exits
  // silently — which the Windows service wrapper reports as the cryptic "Error 1067: the process
  // terminated unexpectedly". Turn it into a clear, actionable log so the cause is obvious.
  server.on('error', (e) => {
    if (e && e.code === 'EADDRINUSE') {
      console.error(`[triboon] Port ${PORT} is already in use — another program (or a second Triboon `
        + `instance) is listening on it. Stop that program, or set a different PORT, then start Triboon again.`);
    } else {
      console.error('[triboon] server failed to start:', (e && e.stack) || e);
    }
    process.exit(1); // exit non-zero so the service wrapper restarts (and retries once the port frees)
  });
  try { applyDurableCaches(); } catch (e) { console.error('[boot] durable cache setup failed:', e && e.message); }
  server.listen(PORT, () => {
    console.log(`Triboon → http://localhost:${PORT}`);
    console.log(`[triboon] data dir: ${DATA_DIR}`); // where settings/users/secret live — verify it's persistent (e.g. C:\\ProgramData\\Triboon\\data on Windows), NOT inside the install folder
    try {
      const orphanTemps = scrubOrphanTempDirs();
      if (orphanTemps) console.log(`[boot] removed ${orphanTemps} leftover temp path(s)`);
    } catch (e) { console.error('[boot] temp scrub failed:', e && e.message); }
    if (debug.enabled()) console.log(`[debug] server debug logging ON${debug.envForced() ? ' (TRIBOON_DEBUG)' : ' (Settings)'}`);
    try { getPool(); } catch { /* no provider configured yet — fine */ }
    // Probe GPU encoders in the background now. Doing it on the first Play froze the whole server
    // for up to ~75 s after every restart (spawnSync probes waiting out their timeouts).
    warmEncoder().then((enc) => { if (enc) console.log(`[boot] transcode encoder: ${enc.kind}`); }).catch(() => {});
    // Startup should stay responsive first. Stale Live TV caches are served instantly on demand;
    // the heavy network refresh can begin after login/playback/TV navigation have settled.
    scheduleIptvWarmSoon('startup', IPTV_STARTUP_WARM_DELAY_MS, { skipGuide: true });
    scheduleNextIptvWarm();
    if (process.env.TRIBOON_STORE_DEMO === '1') {
      require('./demo-seed').seedStoreDemo({ dataDir: DATA_DIR, auth, store, settings, performScan, scanStates })
        .catch((e) => console.error('[demo-seed] failed:', e && e.message));
    }
    // Stable resume keys (3.4.16): libraries stored by an older version get their keys, and saved
    // progress moves to its title once (with a backup first), from the stored items, with no disk
    // walk, so the pages never wait for the first scan, which can wait 2 h behind playback.
    const keyTimer = setTimeout(() => {
      try {
        const done = keyStoredLibraries().filter((r) => r.stats && (r.stats.moved || r.stats.parked));
        if (done.length) console.log(`[boot] saved progress keyed to its title in ${done.length} librar${done.length === 1 ? 'y' : 'ies'}`);
      } catch (e) { console.error('[boot] library keys failed:', e && e.message); }
    }, 4000);
    if (keyTimer.unref) keyTimer.unref();
  });
  // Docker sends SIGTERM on `docker stop` — flush the store and close cleanly instead of
  // being SIGKILLed 10s later with dirty state.
  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, () => { console.log(`[${sig}] shutting down`); shutdown().then(() => process.exit(0)); });
  }
  // Allow out-of-band password recovery scripts (e.g. Appbox /moduser.sh) to refresh users.json in-place.
  if (process.platform !== 'win32') {
    try { process.on('SIGHUP', () => { store.dirty.delete('users'); store.cache.delete('users'); console.log('[SIGHUP] reloaded users cache'); }); } catch {}
  }
}

async function shutdown() {
  clearInterval(sweepTimer);
  try { clearInterval(loopHealthTimer); } catch {}
  try { liveLogoHttpAgent.destroy(); } catch {}
  try { liveLogoHttpsAgent.destroy(); } catch {}
  pipeline.disposePlaybackRuntime();
  clearPendingIptvWarmSoon();
  if (iptvWarmTimer) clearTimeout(iptvWarmTimer);
  iptvWarmTimer = null;
  iptvWarmNextAt = 0;
  closeAllIptvLiveStreams('shutdown');
  flushPendingXtreamEpgPersists();
  await shutdownXmltvGuideJobs();
  await closeJellyfinSockets();
  cleanupYtCookieFiles();
  try { ytmusic.killAllChildren(); } catch {}
  try { trakt.destroyAgents(); } catch {}
  for (const vf of mounts.values()) releaseMountResources(vf); // cancel warm jobs + HLS ffmpeg/temp dirs
  if (pool) { pool.close(); pool = null; }
  for (const old of retiredPools.keys()) { try { old.close(); } catch {} }
  retiredPools.clear();
  try {
    const segDisk = getSegmentDisk();
    if (segDisk && segDisk.enabled) await segDisk.flush({ saveIndex: true });
  } catch {}
  libraryDb.close();
  await store.settled();
  store.close();
  return new Promise((r) => {
    server.close(r);
    // Drop idle keep-alive sockets immediately so graceful shutdown / restarts never stall for keepAliveTimeout.
    if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
  });
}

module.exports = {
  server, mounts, pipeline, getPool, shutdown, sweep, releasePlaySession, releaseUserPlaySessions, sharedUserPlay, resumeFracFromBody,
  beginMountPlayerRead, endMountPlayerRead,
  playbackPolicyFor,
  ROUTES: ROUTES.concat(JELLYFIN_ROUTES), auth, settings, store,
  warmIptvCaches, msUntilNextIptvWarm, rewriteIptvHlsPlaylist,
  normalizeIp, isPrivateIp, clientIpForGeo, geoLocate, geoCacheKey, viewerGeolocationEnabled,
  autoScanTick, playbackActiveForAutoScan, liveStreamsForTest: () => activeIptvLiveStreams,
  subSyncForTest: (engine) => {
    const was = { ...subSyncEngine };
    if (engine) Object.assign(subSyncEngine, engine);
    return () => Object.assign(subSyncEngine, was);
  },
  keyStoredLibraries, migrateBuiltInSubtitleSetting,
};
