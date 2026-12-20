'use strict';
// YouTube Music backend via yt-dlp — search + audio-stream resolution, stdlib only (we shell
// out to yt-dlp exactly like the rest of the server shells out to ffmpeg). The player UI is
// native Triboon; yt-dlp carries the YouTube cat-and-mouse so we don't have to.
//
// Why a server proxy for audio (not a direct browser → googlevideo link):
//   - resolved googlevideo URLs are IP-LOCKED to the host that asked yt-dlp (our server),
//   - they EXPIRE after a few hours,
//   - same-origin keeps our stream-token auth working and dodges CORS.
// So the browser plays /api/music/stream/<id>?t=… and we Range-proxy the bytes.

const { spawn, spawnSync, execFile } = require('child_process');

function execProbeAsync(cmd, args, timeout) {
  return new Promise((resolve) => {
    try {
      execFile(cmd, args, { timeout, windowsHide: true }, (err, stdout) => {
        resolve({ status: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout || '') });
      });
    } catch {
      resolve({ status: 1, stdout: '' });
    }
  });
}
const fs = require('fs');
const https = require('https');
const os = require('os');
const path = require('path');
const YTDLP_CONCURRENCY = Math.max(1, Math.min(4, parseInt(process.env.TRIBOON_YTDLP_CONCURRENCY || '2', 10) || 2));
const YTMUSICAPI_CONCURRENCY = Math.max(1, Math.min(3, parseInt(process.env.TRIBOON_YTMUSICAPI_CONCURRENCY || '2', 10) || 2));
const PLAYLIST_LIST_LIMIT = Math.max(12, Math.min(60, parseInt(process.env.TRIBOON_MUSIC_PLAYLIST_LIST_LIMIT || '36', 10) || 36));
const YTMUSIC_BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
let ytdlpActive = 0;
const ytdlpQueue = [];
let ytdlpSeq = 0;
let ytmApiActive = 0;
const ytmApiQueue = [];
let ytmApiSeq = 0;

function pumpYtdlpQueue() {
  while (ytdlpActive < YTDLP_CONCURRENCY && ytdlpQueue.length) {
    const job = ytdlpQueue.shift();
    ytdlpActive++;
    Promise.resolve()
      .then(job.fn)
      .then(job.resolve, job.reject)
      .finally(() => {
        ytdlpActive--;
        pumpYtdlpQueue();
      });
  }
}
function withYtdlpSlot(fn, { priority = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const job = { fn, resolve, reject, priority: Number(priority) || 0, seq: ++ytdlpSeq };
    const idx = ytdlpQueue.findIndex((j) => job.priority > j.priority);
    if (idx >= 0) ytdlpQueue.splice(idx, 0, job);
    else ytdlpQueue.push(job);
    pumpYtdlpQueue();
  });
}
function pumpYtmApiQueue() {
  while (ytmApiActive < YTMUSICAPI_CONCURRENCY && ytmApiQueue.length) {
    const job = ytmApiQueue.shift();
    ytmApiActive++;
    Promise.resolve()
      .then(job.fn)
      .then(job.resolve, job.reject)
      .finally(() => {
        ytmApiActive--;
        pumpYtmApiQueue();
      });
  }
}
function withYtmApiSlot(fn, { priority = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const job = { fn, resolve, reject, priority: Number(priority) || 0, seq: ++ytmApiSeq };
    const idx = ytmApiQueue.findIndex((j) => job.priority > j.priority);
    if (idx >= 0) ytmApiQueue.splice(idx, 0, job);
    else ytmApiQueue.push(job);
    pumpYtmApiQueue();
  });
}

// Detection mirrors detectFfmpeg: env override → a `yt-dlp` binary on PATH → the pip module
// (`python -m yt_dlp`), so it works whether yt-dlp is a standalone exe or a pip install.
let _ytdlp; // { cmd:[...argv prefix], version } | null
let _ytdlpPromise = null;
function detectYtdlp() {
  if (_ytdlp !== undefined) return _ytdlp;
  if (process.env.TRIBOON_MUSIC === '0' || process.env.TRIBOON_STORE_DEMO === '1') { _ytdlp = null; return null; }
  const cands = [];
  if (process.env.YTDLP_PATH) cands.push([process.env.YTDLP_PATH]);
  cands.push(['yt-dlp'], ['yt-dlp.exe']);
  for (const py of [process.env.PYTHON_PATH, 'python3', 'python'].filter(Boolean)) cands.push([py, '-m', 'yt_dlp']);
  for (const cmd of cands) {
    try {
      const r = spawnSync(cmd[0], [...cmd.slice(1), '--version'], { timeout: 8000, windowsHide: true });
      if (r.status === 0) { _ytdlp = { cmd, version: String(r.stdout).trim().split('\n')[0] }; return _ytdlp; }
    } catch { /* try next */ }
  }
  _ytdlp = null;
  return null;
}
function detectYtdlpAsync() {
  if (module.exports.detectYtdlp !== detectYtdlp) return Promise.resolve(module.exports.detectYtdlp());
  if (_ytdlp !== undefined) return Promise.resolve(_ytdlp);
  if (process.env.TRIBOON_MUSIC === '0' || process.env.TRIBOON_STORE_DEMO === '1') { _ytdlp = null; return Promise.resolve(null); }
  if (_ytdlpPromise) return _ytdlpPromise;
  _ytdlpPromise = (async () => {
    const cands = [];
    if (process.env.YTDLP_PATH) cands.push([process.env.YTDLP_PATH]);
    cands.push(['yt-dlp'], ['yt-dlp.exe']);
    for (const py of [process.env.PYTHON_PATH, 'python3', 'python'].filter(Boolean)) cands.push([py, '-m', 'yt_dlp']);
    for (const cmd of cands) {
      const r = await execProbeAsync(cmd[0], [...cmd.slice(1), '--version'], 8000);
      if (r.status === 0) { _ytdlp = { cmd, version: r.stdout.trim().split('\n')[0] }; return _ytdlp; }
    }
    _ytdlp = null;
    return null;
  })().finally(() => { _ytdlpPromise = null; });
  return _ytdlpPromise;
}
function _resetDetection() { _ytdlp = undefined; _ytdlpPromise = null; } // tests

// Optional fast catalog helper. ytmusicapi is excellent for search/radio metadata, but it is
// not a playback resolver; yt-dlp remains the only thing that turns a track id into a direct
// audio stream. Docker installs it, while bare installs can skip it and keep the old path.
let _ytmApi; // { cmd:[python], version } | null
let _ytmApiPromise = null;
let _ytmApiRunnerForTest = null;
function detectYtMusicApi() {
  if (_ytmApiRunnerForTest) return { cmd: ['test-python'], version: 'test' };
  if (_ytmApi !== undefined) return _ytmApi;
  if (process.env.TRIBOON_YTMUSICAPI === '0' || process.env.TRIBOON_STORE_DEMO === '1') { _ytmApi = null; return null; }
  const script = "import ytmusicapi; print(getattr(ytmusicapi, '__version__', 'unknown'))";
  for (const py of [process.env.PYTHON_PATH, 'python3', 'python'].filter(Boolean)) {
    try {
      const r = spawnSync(py, ['-c', script], { timeout: 8000, windowsHide: true });
      if (r.status === 0) {
        _ytmApi = { cmd: [py], version: String(r.stdout).trim().split('\n')[0] || 'unknown' };
        return _ytmApi;
      }
    } catch { /* try next */ }
  }
  _ytmApi = null;
  return null;
}
function detectYtMusicApiAsync() {
  if (module.exports.detectYtMusicApi !== detectYtMusicApi) return Promise.resolve(module.exports.detectYtMusicApi());
  if (_ytmApiRunnerForTest) return Promise.resolve({ cmd: ['test-python'], version: 'test' });
  if (_ytmApi !== undefined) return Promise.resolve(_ytmApi);
  if (process.env.TRIBOON_YTMUSICAPI === '0' || process.env.TRIBOON_STORE_DEMO === '1') { _ytmApi = null; return Promise.resolve(null); }
  if (_ytmApiPromise) return _ytmApiPromise;
  _ytmApiPromise = (async () => {
    const script = "import ytmusicapi; print(getattr(ytmusicapi, '__version__', 'unknown'))";
    for (const py of [process.env.PYTHON_PATH, 'python3', 'python'].filter(Boolean)) {
      const r = await execProbeAsync(py, ['-c', script], 8000);
      if (r.status === 0) {
        _ytmApi = { cmd: [py], version: r.stdout.trim().split('\n')[0] || 'unknown' };
        return _ytmApi;
      }
    }
    _ytmApi = null;
    return null;
  })().finally(() => { _ytmApiPromise = null; });
  return _ytmApiPromise;
}
function _resetYtMusicApiDetection() { _ytmApi = undefined; _ytmApiPromise = null; _ytmApiRunnerForTest = null; }
function _setYtMusicApiRunnerForTest(fn) {
  _ytmApiRunnerForTest = typeof fn === 'function' ? fn : null;
  _ytmApi = _ytmApiRunnerForTest ? { cmd: ['test-python'], version: 'test' } : undefined;
}

function ytdlpSupportsJsRuntimes(version) {
  const m = String(version || '').match(/^(\d{4})\.(\d{2})\.(\d{2})/);
  if (!m) return false;
  const stamp = Number(m[1]) * 10000 + Number(m[2]) * 100 + Number(m[3]);
  return stamp >= 20251112;
}
function ytCacheDir() {
  const candidates = [];
  if (process.env.TRIBOON_DATA) candidates.push(path.join(process.env.TRIBOON_DATA, 'yt-dlp-cache'));
  candidates.push(path.join(os.tmpdir(), 'triboon-yt-dlp-cache'));
  for (const dir of candidates) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.accessSync(dir, fs.constants.W_OK);
      return dir;
    } catch {}
  }
  return '';
}

// Cookies (a Netscape cookies.txt the admin exports from their browser) unlock the user's
// OWN library/playlists. Optional — public search + play needs none. The caller passes a
// path; we just append --cookies when present.
function ytArgs(extra, cookiesPath, { noPlaylist = true } = {}) {
  const yt = detectYtdlp() || { cmd: ['yt-dlp'], version: '' };
  const cmd = yt.cmd || ['yt-dlp'];
  const base = ['--no-warnings', '--no-progress', '--force-ipv4'];
  const cacheDir = ytCacheDir();
  if (cacheDir) base.push('--cache-dir', cacheDir);
  else base.push('--no-cache-dir');
  // yt-dlp 2025.11+ disables Node by default (only Deno is auto-enabled) and needs EJS challenge
  // solving for YouTube audio extraction; pass --js-runtimes node when running modern yt-dlp.
  if (ytdlpSupportsJsRuntimes(yt.version)) {
    base.push('--js-runtimes', 'node', '--remote-components', 'ejs:github');
  }
  if (noPlaylist) base.push('--no-playlist');
  if (cookiesPath) base.push('--cookies', cookiesPath);
  return { bin: cmd[0], argv: [...cmd.slice(1), ...base, ...extra] };
}

function friendlyYtdlpError(stderr, fallback) {
  const msg = String(stderr || '');
  const line = msg.split('\n').find((l) => /error|warning|429|403|forbidden|sign in|bot|captcha|rate/i.test(l)) || fallback || 'yt-dlp failed';
  if (/429|too many requests|rate.?limit/i.test(msg)) return new Error('yt-dlp provider rate-limited this request');
  if (/sign in to confirm your age|age.?restrict/i.test(msg)) {
    return new Error('this trailer is age-restricted — link YouTube Music in Preferences to play it');
  }
  if (/sign in to confirm|confirm you.?re not a bot|bot|captcha/i.test(msg)) return new Error('yt-dlp provider bot-protection blocked this request');
  if (/403|forbidden/i.test(msg)) return new Error('yt-dlp provider rejected this request');
  return new Error(String(line || fallback || 'yt-dlp failed').trim());
}

// Track active yt-dlp / python3 child processes so server shutdown never leaves orphans.
const _activeChildren = new Set();
function trackChild(p) {
  _activeChildren.add(p);
  const done = () => _activeChildren.delete(p);
  p.once('close', done);
  p.once('error', done);
  return p;
}
function killAllChildren() {
  for (const p of [..._activeChildren]) {
    try { p.kill('SIGKILL'); } catch {}
    _activeChildren.delete(p);
  }
  cleanupTrailerMuxFiles();
}

// Run yt-dlp and collect stdout JSON (single object or NDJSON), with a hard timeout.
function runJson(extra, { timeoutMs = 25000, cookiesPath, priority = 0, maxStdoutBytes = 16e6 } = {}) {
  return withYtdlpSlot(() => runJsonNow(extra, { timeoutMs, cookiesPath, maxStdoutBytes }), { priority });
}
function runJsonNow(extra, { timeoutMs = 25000, cookiesPath, maxStdoutBytes = 16e6 } = {}) {
  return new Promise((resolve, reject) => {
    const yt = detectYtdlp();
    if (!yt) return reject(new Error('yt-dlp not installed on the server'));
    const { bin, argv } = ytArgs(extra, cookiesPath, { noPlaylist: optsNoPlaylist(extra) });
    const p = trackChild(spawn(bin, argv, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }));
    let out = '', err = '';
    let timedOut = false, tooLarge = false, outBytes = 0;
    const killer = setTimeout(() => { timedOut = true; try { p.kill('SIGKILL'); } catch {} }, timeoutMs);
    p.stdout.on('data', (d) => {
      outBytes += d.length || 0;
      if (outBytes > maxStdoutBytes) {
        tooLarge = true;
        try { p.kill('SIGKILL'); } catch {}
        return;
      }
      out += d;
    });
    p.stderr.on('data', (d) => { if (err.length < 64e3) err += d; });
    p.on('error', (e) => { clearTimeout(killer); reject(timedOut ? new Error('yt-dlp timed out') : e); });
    p.on('close', (code) => {
      clearTimeout(killer);
      if (timedOut) return reject(new Error('yt-dlp timed out'));
      if (tooLarge) return reject(new Error('yt-dlp output too large'));
      if (code !== 0 && !out) return reject(friendlyYtdlpError(err, `yt-dlp exit ${code}`));
      resolve(out);
    });
  });
}

function optsNoPlaylist(extra) {
  return !(extra || []).some((x) => /^https:\/\/(music\.youtube\.com\/(search\?|library\/playlists|playlist\?list=)|www\.youtube\.com\/feed\/playlists)/.test(String(x)));
}
function searchUrl(query) {
  return `https://music.youtube.com/search?q=${encodeURIComponent(query)}`;
}
function playlistItemsRange(offset = 0, limit = 200) {
  const start = Math.max(0, parseInt(offset, 10) || 0) + 1;
  const count = Math.max(1, Math.min(501, parseInt(limit, 10) || 200));
  return `${start}:${start + count - 1}`;
}

const num = (n) => (typeof n === 'number' && isFinite(n) ? n : null);
// id → deterministic YouTube thumbnail (no extra resolve). hqdefault always exists.
function upgradeThumbUrl(url, { size = 640 } = {}) {
  const raw = String(url || '').trim();
  if (!raw) return null;
  let u;
  try { u = new URL(raw); } catch { return raw; }
  const host = u.hostname.toLowerCase();
  if (host.endsWith('googleusercontent.com')) {
    const target = Math.max(320, Math.min(1024, parseInt(size, 10) || 640));
    const keep = raw.match(/=w\d+-h\d+((?:-[a-z0-9]+)*)$/i);
    if (keep) return raw.replace(/=w\d+-h\d+((?:-[a-z0-9]+)*)$/i, `=w${target}-h${target}${keep[1] || ''}`);
    if (/=s\d+((?:-[a-z0-9]+)+)?$/i.test(raw)) return raw.replace(/=s\d+((?:-[a-z0-9]+)+)?$/i, `=w${target}-h${target}$1`);
    if (!/[?=]$/.test(raw)) return `${raw}=w${target}-h${target}-l90-rj`;
  }
  if (host.endsWith('ytimg.com')) {
    return raw.replace(/\/(?:default|mqdefault)\.(jpg|webp)(\?.*)?$/i, '/hqdefault.$1$2');
  }
  return raw;
}
const thumbFor = (id) => (id ? upgradeThumbUrl(`https://i.ytimg.com/vi/${id}/hqdefault.jpg`) : null);
// Trim the noise scene-uploaders bake into titles so "Artist — Title" reads cleanly.
function cleanTitle(t) {
  return String(t || '').replace(/\s*[([](official\s*)?(music\s*)?(video|audio|lyrics?|visualizer|hd|4k)[)\]].*$/i, '')
    .replace(/\s*\|\s*official.*$/i, '').trim();
}
function normSearchText(s) {
  return String(s || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
}
function titleCaseQuery(s) {
  return String(s || '').trim().replace(/\s+/g, ' ').split(' ')
    .map((p) => p ? p[0].toUpperCase() + p.slice(1) : p).join(' ');
}
function looksLikeArtistSearchQuery(query) {
  const q = normSearchText(query);
  const generic = /\b(music|song|songs|album|albums|playlist|playlists|hits|top|new|release|releases|chart|charts|viral|fresh|chill|radio|mix|live|cover|karaoke|instrumental|genre|genres|workout)\b/;
  const words = q.split(/\s+/).filter(Boolean);
  return q.length >= 5 && words.length >= 2 && words.length <= 4 && !generic.test(q);
}
function inferArtistFromTitle(title) {
  const raw = cleanTitle(title);
  const m = /^(.{2,80}?)\s+[-–—]\s+(.{2,180})$/.exec(raw);
  if (!m) return null;
  const artist = m[1].replace(/\s*\b(topic|official)\b\s*$/i, '').trim();
  const track = cleanTitle(m[2]);
  if (!artist || !track) return null;
  if (artist.includes(':')) return null;
  if (/\b(official|audio|video|lyrics?|remaster|album|playlist|mix)\b/i.test(artist)) return null;
  return { artist, title: track };
}
function noisySearchPenalty(row, query) {
  const q = normSearchText(query);
  const title = normSearchText(row && row.title);
  const haystack = `${title} ${normSearchText(row && row.artist)}`.trim();
  if (!haystack) return 200;
  let penalty = 0;
  const wants = (word) => new RegExp(`\\b${word}\\b`, 'i').test(q);
  if (!wants('cover') && /\b(cover|karaoke|instrumental)\b/.test(haystack)) penalty += 28;
  if (!wants('live') && /\b(live|concert|performance)\b/.test(haystack)) penalty += 10;
  if (/\b(reaction|review|interview|tutorial|how to|explained|podcast|game|challenge|shorts?)\b/.test(haystack)) penalty += 55;
  if (/\b(connect the songs|i played on|what makes this song|does it hold up|behind the song)\b/.test(haystack)) penalty += 65;
  return penalty;
}
function searchDedupeKey(row) {
  const title = normSearchText(row && row.title)
    .replace(/\b(radio edit|single version|album version|remaster(ed)?|official|audio|video|lyrics?)\b/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const artist = normSearchText(row && row.artist);
  return `${title}|${artist}`;
}
function cleanSearchRows(rows, query, limit) {
  const prepared = (Array.isArray(rows) ? rows : [])
    .map((row, idx) => {
      if (!row || !/^[\w-]{11}$/.test(String(row.id || ''))) return null;
      const split = row.artist ? null : inferArtistFromTitle(row.title);
      const title = cleanTitle(split ? split.title : row.title) || row.title || 'Unknown';
      const inferredQueryArtist = looksLikeArtistSearchQuery(query) ? titleCaseQuery(query) : '';
      const artist = String(row.artist || (split && split.artist) || inferredQueryArtist || '').trim();
      return {
        ...row,
        title,
        artist,
        _idx: idx,
        _penalty: noisySearchPenalty({ ...row, title, artist }, query),
      };
    })
    .filter(Boolean)
    .sort((a, b) => a._penalty - b._penalty || a._idx - b._idx);
  const lowPenalty = prepared.filter((row) => row._penalty < 55);
  const candidates = lowPenalty.length >= Math.min(5, limit) ? lowPenalty : prepared;
  const seen = new Set();
  const out = [];
  for (const row of candidates) {
    const key = searchDedupeKey(row);
    if (key && seen.has(key)) continue;
    seen.add(key);
    const { _idx, _penalty, ...clean } = row;
    out.push(clean);
    if (out.length >= limit) break;
  }
  return out;
}

function parseJsonObject(out, message) {
  let data;
  try { data = JSON.parse(out); } catch { throw new Error(message); }
  if (!data || typeof data !== 'object') throw new Error(message);
  return data;
}

const YTMUSICAPI_SCRIPT = String.raw`
import json
import sys
from ytmusicapi import YTMusic

payload = json.loads(sys.stdin.read() or "{}")
action = payload.get("action")

def make_client():
    # Browser (cookie) auth: ytmusicapi recognises BROWSER auth when an "authorization" header
    # containing SAPISIDHASH plus a "cookie" (with __Secure-3PAPISID) is supplied, then recomputes
    # the real per-request SAPISIDHASH itself. This is the path that reads a user's OWN library +
    # personalised home. (Google broke the OAuth path for library reads, so it was removed.)
    auth = payload.get("browserAuth")
    if auth:
        return YTMusic(auth)
    return YTMusic()

yt = make_client()

if action == "search":
    rows = yt.search(str(payload.get("query") or "")[:200], filter="songs", limit=max(1, min(40, int(payload.get("limit") or 20))))
    print(json.dumps({"rows": rows}))
elif action == "watch":
    video_id = str(payload.get("id") or "")
    limit = max(1, min(50, int(payload.get("limit") or 25)))
    data = yt.get_watch_playlist(videoId=video_id, limit=limit)
    print(json.dumps({"rows": data.get("tracks") or [], "playlistId": data.get("playlistId")}))
elif action == "home":
    # Personalised home rows ("Mixed for you", "Listen again", recommended mixes) when authed;
    # generic home when not. Each row = {title, contents:[song|playlist|album ...]}.
    limit = max(1, min(20, int(payload.get("limit") or 8)))
    rows = yt.get_home(limit=limit)
    print(json.dumps({"rows": rows}))
elif action == "library_playlists":
    limit = max(1, min(100, int(payload.get("limit") or 50)))
    rows = yt.get_library_playlists(limit=limit)
    print(json.dumps({"rows": rows}))
elif action == "playlist":
    playlist_id = str(payload.get("id") or "")
    limit = max(1, min(501, int(payload.get("limit") or 100)))
    if playlist_id == "LM":
        data = yt.get_liked_songs(limit=limit)
        data["title"] = data.get("title") or "Liked Music"
    else:
        data = yt.get_playlist(playlist_id, limit=limit)
    print(json.dumps({"title": data.get("title") or "Playlist", "rows": data.get("tracks") or []}))
elif action == "lyrics":
    video_id = str(payload.get("id") or "")
    watch = yt.get_watch_playlist(videoId=video_id, limit=1)
    liked = None
    tracks = watch.get("tracks") or []
    if tracks:
        liked = tracks[0].get("likeStatus")
    lyrics_id = watch.get("lyrics")
    text = None
    source = None
    timed = None
    if lyrics_id:
        data = None
        try:
            data = yt.get_lyrics(lyrics_id, timestamps=True)
        except Exception:
            try:
                data = yt.get_lyrics(lyrics_id)
            except Exception:
                data = None
        if data:
            source = data.get("source")
            raw = data.get("lyrics")
            if isinstance(raw, list):
                timed = []
                lines = []
                for item in raw:
                    if isinstance(item, dict):
                        line = str(item.get("text") or "")
                        start = item.get("start_time")
                        if start is None:
                            start = item.get("startTime")
                    else:
                        line = str(item)
                        start = getattr(item, "start_time", None)
                    timed.append({"text": line, "start": float(start or 0)})
                    if line:
                        lines.append(line)
                text = "\n".join(lines)
            elif raw:
                text = str(raw)
    print(json.dumps({"lyrics": text, "timed": timed, "source": source, "liked": liked}))
elif action == "rate":
    video_id = str(payload.get("id") or "")
    rating = str(payload.get("rating") or "INDIFFERENT")
    if rating not in ("LIKE", "DISLIKE", "INDIFFERENT"):
        raise SystemExit("bad rating")
    yt.rate_song(video_id, rating)
    print(json.dumps({"ok": True, "rating": rating}))
else:
    raise SystemExit("unknown ytmusicapi action")
`;

// Build ytmusicapi BROWSER-auth headers from a Netscape cookies.txt (the same file yt-dlp uses).
// ytmusicapi recognises browser auth when it sees a `cookie` (carrying __Secure-3PAPISID) plus an
// `authorization` header containing "SAPISIDHASH"; it then recomputes the real per-request hash
// from the cookie itself (ytmusic.py). Returns null when the file has no usable YouTube session.
function browserAuthFromCookies(cookiesPath) {
  if (!cookiesPath) return null;
  let text;
  try { text = require('fs').readFileSync(cookiesPath, 'utf8'); } catch { return null; }
  const jar = [];
  let hasApiSid = false;
  for (const line of text.split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue;
    const parts = line.split('\t');
    if (parts.length < 7) continue;
    const domain = String(parts[0] || '').trim().toLowerCase().replace(/^\./, '');
    if (!/(?:^|\.)(?:youtube|google)\.com$/.test(domain)) continue;
    const name = parts[5];
    const value = parts[6];
    if (!name) continue;
    jar.push(`${name}=${value}`);
    if (name === '__Secure-3PAPISID') hasApiSid = true;
  }
  if (!hasApiSid || !jar.length) return null; // ytmusicapi needs __Secure-3PAPISID to sign requests
  return {
    cookie: jar.join('; '),
    authorization: 'SAPISIDHASH init', // marker → BROWSER auth; ytmusicapi recomputes the live hash
    origin: 'https://music.youtube.com',
    'x-goog-authuser': '0',
    'user-agent': YTMUSIC_BROWSER_UA,
  };
}

function runYtMusicApiRaw(action, body, { timeoutMs = 12000, priority = 0 } = {}) {
  return withYtmApiSlot(() => runYtMusicApiRawNow(action, body, { timeoutMs }), { priority });
}
function runYtMusicApiRawNow(action, body, { timeoutMs = 12000 } = {}) {
  if (_ytmApiRunnerForTest) return Promise.resolve(_ytmApiRunnerForTest(action, body));
  return new Promise((resolve, reject) => {
    const py = detectYtMusicApi();
    if (!py) return reject(new Error('ytmusicapi is not installed'));
    const p = trackChild(spawn(py.cmd[0], ['-c', YTMUSICAPI_SCRIPT], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }));
    let out = '', err = '';
    let timedOut = false;
    const killer = setTimeout(() => { timedOut = true; try { p.kill('SIGKILL'); } catch {} }, timeoutMs);
    p.stdout.on('data', (d) => { if (out.length < 8e6) out += d; });
    p.stderr.on('data', (d) => { if (err.length < 64e3) err += d; });
    p.on('error', (e) => { clearTimeout(killer); reject(timedOut ? new Error('ytmusicapi timed out') : e); });
    p.on('close', (code) => {
      clearTimeout(killer);
      if (timedOut) return reject(new Error('ytmusicapi timed out'));
      if (code !== 0) return reject(new Error(require('./debug').redact(String(err || `ytmusicapi exit ${code}`)).trim()));
      try { resolve(JSON.parse(out)); } catch { reject(new Error('ytmusicapi returned invalid JSON')); }
    });
    p.stdin.on('error', () => {});
    p.stdin.end(JSON.stringify({ action, ...body }));
  });
}

function parseDurationText(v) {
  if (typeof v === 'number' && isFinite(v)) return v;
  const s = String(v || '').trim();
  if (!/^\d+(?::\d{1,2}){1,2}$/.test(s)) return null;
  const parts = s.split(':').map((x) => parseInt(x, 10));
  if (parts.some((x) => !isFinite(x))) return null;
  return parts.reduce((acc, x) => acc * 60 + x, 0);
}
function bestThumb(thumbnails, fallbackId) {
  const rows = Array.isArray(thumbnails) ? thumbnails : [];
  const best = rows
    .filter((t) => t && typeof t.url === 'string')
    .sort((a, b) => ((b.width || 0) * (b.height || 0)) - ((a.width || 0) * (a.height || 0)))[0];
  return upgradeThumbUrl((best && best.url) || thumbFor(fallbackId));
}
function artistNames(item) {
  if (Array.isArray(item && item.artists)) {
    const names = item.artists.map((a) => a && a.name).filter(Boolean);
    if (names.length) return names.join(', ');
  }
  return (item && (item.artist || item.uploader || item.channel || item.author)) || '';
}
function normalizeYtMusicApiTrack(item) {
  if (!item || typeof item !== 'object') return null;
  const id = String(item.videoId || item.id || '');
  if (!/^[\w-]{11}$/.test(id)) return null;
  return {
    id,
    title: cleanTitle(item.title) || item.title || 'Unknown',
    artist: artistNames(item),
    duration: num(item.duration_seconds) || num(item.duration) || parseDurationText(item.duration),
    thumb: bestThumb(item.thumbnails, id),
    album: item.album && item.album.name ? item.album.name : undefined,
    source: 'ytmusicapi',
  };
}

function normalizeYtMusicApiPlaylist(item) {
  if (!item || typeof item !== 'object') return null;
  const id = String(item.playlistId || item.id || '').replace(/^VL/, '');
  if (!/^[\w-]{2,80}$/.test(id) || ['LM', 'LL', 'WL'].includes(id)) return null;
  return {
    id,
    title: item.title || 'Playlist',
    count: num(item.count) || num(item.trackCount),
    cover: bestThumb(item.thumbnails, null),
    source: 'ytmusicapi',
  };
}

async function searchWithYtMusicApi(query, limit, { priority = 0 } = {}) {
  const data = await runYtMusicApiRaw('search', { query, limit }, { priority, timeoutMs: 12000 });
  return (Array.isArray(data.rows) ? data.rows : [])
    .map(normalizeYtMusicApiTrack)
    .filter(Boolean)
    .slice(0, limit);
}
async function watchQueue(id, { limit = 25, priority = 0 } = {}) {
  if (!/^[\w-]{11}$/.test(String(id || ''))) throw new Error('bad track id');
  const n = Math.max(1, Math.min(50, parseInt(limit, 10) || 25));
  const data = await runYtMusicApiRaw('watch', { id, limit: n }, { priority, timeoutMs: 14000 });
  return {
    playlistId: data.playlistId || null,
    tracks: (Array.isArray(data.rows) ? data.rows : []).map(normalizeYtMusicApiTrack).filter(Boolean).slice(0, n),
  };
}

const _lyricsCache = new Map();
const LYRICS_TTL_MS = 30 * 60 * 1000;
function lyricsCacheKey(id, cookiesPath) {
  return streamCacheKey(id, cookiesPath);
}
async function trackLyrics(id, { cookiesPath, priority = 0 } = {}) {
  if (!/^[\w-]{11}$/.test(String(id || ''))) throw new Error('bad track id');
  const key = lyricsCacheKey(id, cookiesPath);
  const hit = _lyricsCache.get(key);
  if (hit && Date.now() < hit.expiresAt) return hit.value;
  const browserAuth = detectYtMusicApi() ? browserAuthFromCookies(cookiesPath) : null;
  const data = await runYtMusicApiRaw('lyrics', {
    id,
    ...(browserAuth ? { browserAuth } : {}),
  }, { priority, timeoutMs: 14000 });
  const timed = Array.isArray(data.timed)
    ? data.timed.map((row) => ({
      text: String((row && row.text) || ''),
      start: Math.max(0, Number(row && row.start) || 0),
    })).filter((row) => row.text)
    : null;
  const value = {
    lyrics: String(data.lyrics || ''),
    timed: timed && timed.length ? timed : null,
    source: data.source || null,
    liked: data.liked === 'LIKE',
    likeStatus: data.liked || null,
  };
  _lyricsCache.delete(key);
  _lyricsCache.set(key, { value, expiresAt: Date.now() + LYRICS_TTL_MS });
  while (_lyricsCache.size > 200) _lyricsCache.delete(_lyricsCache.keys().next().value);
  return value;
}
async function rateSong(id, liked, { cookiesPath } = {}) {
  if (!/^[\w-]{11}$/.test(String(id || ''))) throw new Error('bad track id');
  if (!cookiesPath) throw Object.assign(new Error('YouTube Music is not linked'), { code: 'NOT_LINKED' });
  const browserAuth = browserAuthFromCookies(cookiesPath);
  if (!browserAuth) throw Object.assign(new Error('YouTube Music is not linked'), { code: 'NOT_LINKED' });
  const rating = liked ? 'LIKE' : 'INDIFFERENT';
  await runYtMusicApiRaw('rate', { id, rating, browserAuth }, { timeoutMs: 12000 });
  for (const [key, rec] of _lyricsCache) {
    if (key.startsWith(id + ':') && rec && rec.value) rec.value.liked = !!liked;
  }
  return { liked: !!liked };
}

// A flat YouTube Music search (one fast call). Do not use generic `ytsearch`: Triboon Music
// must only discover tracks through music.youtube.com, not the whole of YouTube.
async function search(query, { limit = 20, cookiesPath, priority = 0 } = {}) {
  const q = String(query || '').trim().slice(0, 200);
  if (!q) return [];
  const n = Math.max(1, Math.min(40, limit));
  // Prefer ytmusicapi song search for EVERYONE (was gated to unlinked users) — it returns a full,
  // clean song list up to the limit, whereas the yt-dlp search-page scrape tops out around a dozen
  // watch?v= rows. yt-dlp stays the fallback when ytmusicapi is absent or errors.
  if (detectYtMusicApi()) {
    try {
      const fast = await searchWithYtMusicApi(q, n, { priority });
      if (fast.length) return cleanSearchRows(fast, q, n);
    } catch { /* fall back to yt-dlp */ }
  }
  const out = await runJson(['--flat-playlist', '--playlist-items', `1:${n}`, '--dump-single-json', searchUrl(q)], { cookiesPath, priority });
  let data; try { data = JSON.parse(out); } catch { return []; }
  const rows = (data.entries || [])
    .filter((e) => e && e.id && e.id.length === 11 && /^https:\/\/music\.youtube\.com\/watch\?v=/.test(String(e.url || '')))
    .map((e) => ({
      id: e.id, title: cleanTitle(e.title) || e.title || 'Unknown',
      artist: e.uploader || e.channel || e.uploader_id || '',
      duration: num(e.duration), thumb: thumbFor(e.id),
    }));
  return cleanSearchRows(rows, q, n);
}

// Resolve the best audio stream URL for a track. Cached: the googlevideo URL is valid for a
// few hours, and re-running yt-dlp per play (≈1–3s) would gut the press-play feel. m4a is
// preferred for the broadest <audio> support, opus/webm as the fallback.
const _streamCache = new Map(); // cacheKey -> { url, at, expiresAt, title, artist, thumb, duration }
const _streamInflight = new Map(); // cacheKey -> Promise<rec>; dedupes concurrent resolves of the same track
const STREAM_TTL_MS = 3 * 3600 * 1000;
// Re-resolve a cache hit that's within this margin of expiry so a long session doesn't hand a
// player a googlevideo URL that dies mid-stream — front-load the yt-dlp work before playback.
const STREAM_REFRESH_MARGIN_MS = 30 * 60 * 1000;
// Scope the cache by the cookies in play. A track resolved with one user's cookies (a premium /
// age-gated / region-specific variant, or one their account can play and another can't) must NOT
// be served to another user from cache. No cookies → shared 'public' scope.
function streamCacheKey(id, cookiesPath) {
  const scope = cookiesPath
    ? require('crypto').createHash('sha1').update(String(cookiesPath)).digest('hex').slice(0, 12)
    : 'public';
  return id + '|' + scope;
}
function setStreamCache(key, rec) {
  while (_streamCache.size >= 200) {
    const oldest = _streamCache.keys().next().value;
    if (oldest === undefined) break;
    _streamCache.delete(oldest);
  }
  _streamCache.set(key, rec);
}
async function resolveStream(id, { cookiesPath, force = false } = {}) {
  if (!/^[\w-]{11}$/.test(String(id || ''))) throw new Error('bad track id');
  const cacheKey = streamCacheKey(id, cookiesPath);
  const hit = _streamCache.get(cacheKey);
  // Serve a cache hit only while it's comfortably fresh; re-resolve once it's within the expiry
  // margin so we never hand a player a URL about to 403 mid-stream.
  if (!force && hit && Date.now() < hit.expiresAt - STREAM_REFRESH_MARGIN_MS) return hit;
  // Coalesce concurrent resolves of the same track (popular trending tracks get prefetched by
  // several clients at once): the first spawns yt-dlp, the rest await its result instead of each
  // spawning their own process. `force` bypasses coalescing so a 403-recovery re-resolve is real.
  if (!force) {
    const pending = _streamInflight.get(cacheKey);
    if (pending) return pending;
  }
  const work = (async () => {
  const AUDIO_FORMAT = 'bestaudio[ext=m4a][protocol^=http][protocol!*=m3u8]/bestaudio[protocol^=http][protocol!*=m3u8]/best[ext=mp4][acodec!=none][protocol^=http][protocol!*=m3u8]/bestaudio[ext=m4a]/bestaudio/best';
  const pickFromJson = (j) => {
    if (!j || typeof j !== 'object') return null;
    const reqDl = j.requested_downloads && j.requested_downloads[0];
    if (reqDl && reqDl.url) return { url: reqDl.url, src: reqDl };
    if (j.url) return { url: j.url, src: j };
    const formats = Array.isArray(j.formats) ? j.formats : [];
    const directAudio = [...formats].reverse().find((f) => f && f.url && f.acodec && f.acodec !== 'none'
      && /^https?$/i.test(String(f.protocol || '')) && !/\.m3u8(?:$|\?)/i.test(String(f.url)));
    const anyAudio = directAudio
      || [...formats].reverse().find((f) => f && f.url && f.acodec && f.acodec !== 'none');
    return anyAudio ? { url: anyAudio.url, src: anyAudio } : null;
  };
  const isHlsChoice = (choice, j) => {
    if (!choice || !choice.url) return true;
    return /\.m3u8(?:$|\?)/i.test(choice.url) || String((choice.src && choice.src.protocol) || (j && j.protocol) || '').includes('m3u8');
  };
  // -J gives the picked format URL + metadata in one shot (title/artist/duration for the bar).
  const load = async (cookieFile, extractorArgs = null) => {
    const args = ['-f', AUDIO_FORMAT];
    if (extractorArgs) args.push('--extractor-args', extractorArgs);
    args.push('-J', `https://music.youtube.com/watch?v=${id}`);
    const out = await runJson(args, { cookiesPath: cookieFile, timeoutMs: 30000, priority: 10 });
    try { return JSON.parse(out); } catch { throw new Error('yt-dlp returned no JSON'); }
  };
  let j = null;
  try {
    j = await load(cookiesPath);
  } catch (e) {
    // If expired/rate-limited cookies threw, fall back immediately to public extraction instead of
    // wasting two retry rounds with the same broken cookies (unless genuinely age-gated).
    if (cookiesPath && !/age|confirm your age/i.test(String(e && e.message || ''))) {
      j = await load(null);
    } else {
      throw e;
    }
  }
  if ((!j || typeof j !== 'object') && cookiesPath) j = await load(null);
  let choice = pickFromJson(j);
  // If default extraction fell back to HLS (.m3u8) or returned no progressive audio, retry once with
  // mobile/VR YouTube clients that expose direct HTTPS m4a/mp4 streams without SABR HLS-only gating.
  if (!choice || isHlsChoice(choice, j)) {
    try {
      const alt = await load(null, 'youtube:player_client=android_vr,ios,web');
      const altChoice = pickFromJson(alt);
      if (altChoice && !isHlsChoice(altChoice, alt)) { j = alt; choice = altChoice; }
      else if (!choice && altChoice) { j = alt; choice = altChoice; }
    } catch {}
  }
  if (!j || typeof j !== 'object') throw new Error('yt-dlp returned no track data');
  const url = choice && choice.url;
  if (!url) throw new Error('no audio stream found');
  const picked = choice.src || j;
  const headers = { ...(j.http_headers || {}), ...(picked.http_headers || {}) };
  const ext = String(picked.ext || j.ext || '').toLowerCase();
  const isHls = isHlsChoice(choice, j);
  const mime = isHls
    ? 'application/vnd.apple.mpegurl'
    : (/mime=audio%2Fmp4|\.m4a|ext=m4a/i.test(url) || ext === 'm4a' || ext === 'mp4'
      ? 'audio/mp4'
      : (ext === 'webm' || ext === 'opus' ? 'audio/webm' : 'audio/mp4'));
  const rec = {
    url, at: Date.now(), expiresAt: Date.now() + STREAM_TTL_MS,
    headers,
    mime,
    title: cleanTitle(j.title) || j.title || 'Unknown', artist: j.artist || j.uploader || j.channel || '',
    duration: num(j.duration), thumb: thumbFor(id),
  };
  setStreamCache(cacheKey, rec);
  return rec;
  })();
  // Share this resolve with any concurrent callers; drop the entry once it settles. If a
  // near-expiry re-resolve fails but the cached URL is still live, serve it rather than erroring.
  if (!force) _streamInflight.set(cacheKey, work);
  try {
    return await work;
  } catch (e) {
    if (!force && hit && Date.now() < hit.expiresAt) return hit;
    throw e;
  } finally {
    if (_streamInflight.get(cacheKey) === work) _streamInflight.delete(cacheKey);
  }
}
function _peekCached(id, cookiesPath) { return _streamCache.get(streamCacheKey(id, cookiesPath)) || null; }

// Trailers: YouTube's legacy `android` client is SABR-only (returns only storyboard images)
// and progressive `https` itag 18 frequently returns 403 without a PO Token. Default yt-dlp
// extraction exposes 720p/1080p `m3u8_native` H.264 + AAC streams that return 200 reliably;
// remuxing them with `ffmpeg -c copy -bsf:a aac_adtstoasc -movflags +faststart` (~1.5-2.2s,
// zero transcode CPU) yields a real seekable 1080p MP4 compatible with Web, Android TV,
// Apple TV/iOS AVPlayer, Roku, Windows, Tizen, and webOS. Vimeo stays direct progressive MP4.
const VIDEO_FORMAT = '22/18/best[ext=mp4][acodec!=none][vcodec!=none][protocol^=http][protocol!*=m3u8]/best[acodec!=none][vcodec!=none][protocol^=http][protocol!*=m3u8]/best[ext=mp4][acodec!=none][vcodec!=none]/best[acodec!=none][vcodec!=none]/best';
const VIMEO_FORMAT = 'best[ext=mp4][height<=1080][acodec!=none]/best[height<=1080][acodec!=none]/best[acodec!=none]';
const VIDEO_FALLBACK_EXTRACTOR_ARGS = 'youtube:player_client=android_vr';
const TRAILER_MUX_MAX_FILES = 4;
const TRAILER_MUX_MAX_DURATION_SEC = 420;
const TRAILER_MUX_TTL_MS = 15 * 60 * 1000;
const TRAILER_MUX_MAX_HEIGHT = Math.max(360, Math.min(1080, parseInt(process.env.TRIBOON_TRAILER_MAX_HEIGHT || '720', 10) || 720));
const _videoStreamCache = new Map();
const _videoStreamInflight = new Map();
const _trailerMuxFiles = new Map(); // cacheKey -> { file, at, bytes }
const { detectFfmpeg, detectFfmpegAsync } = require('./transcode');
let _ffmpegBin;

function detectFfmpegForTrailers() {
  if (_ffmpegBin !== undefined) return _ffmpegBin;
  const shared = detectFfmpeg();
  _ffmpegBin = shared && shared.path ? shared.path : null;
  return _ffmpegBin;
}
async function detectFfmpegForTrailersAsync() {
  if (_ffmpegBin !== undefined) return _ffmpegBin;
  const shared = await detectFfmpegAsync();
  _ffmpegBin = shared && shared.path ? shared.path : null;
  return _ffmpegBin;
}
function trailerMuxDir() {
  const dir = path.join(os.tmpdir(), 'triboon-trailers');
  try { fs.mkdirSync(dir, { recursive: true }); return dir; } catch { return ''; }
}
function unlinkSafe(p) {
  if (!p) return;
  try { fs.unlinkSync(p); } catch {}
}
function cleanupTrailerMuxFiles() {
  for (const [, entry] of _trailerMuxFiles) unlinkSafe(entry && entry.file);
  _trailerMuxFiles.clear();
}
function pruneTrailerMuxFiles() {
  const now = Date.now();
  for (const [k, entry] of [..._trailerMuxFiles]) {
    if (!entry || !entry.file || now - entry.at > TRAILER_MUX_TTL_MS || !fs.existsSync(entry.file)) {
      unlinkSafe(entry && entry.file);
      _trailerMuxFiles.delete(k);
    }
  }
  while (_trailerMuxFiles.size > TRAILER_MUX_MAX_FILES) {
    const oldest = _trailerMuxFiles.keys().next().value;
    if (oldest === undefined) break;
    const entry = _trailerMuxFiles.get(oldest);
    unlinkSafe(entry && entry.file);
    _trailerMuxFiles.delete(oldest);
  }
}
function trailerWatch(id, site) {
  if (site === 'vimeo') {
    const key = String(id || '');
    if (!/^\d{6,12}$/.test(key)) throw new Error('bad trailer id');
    return { id: key, site: 'vimeo', url: `https://vimeo.com/${key}`, format: VIMEO_FORMAT, extractor: null };
  }
  if (!/^[\w-]{11}$/.test(String(id || ''))) throw new Error('bad trailer id');
  return { id: String(id), site: 'youtube', url: `https://www.youtube.com/watch?v=${id}`, format: VIDEO_FORMAT, extractor: null };
}
function videoCacheKey(id, cookiesPath, site) { return 'vid:' + (site || 'youtube') + ':' + streamCacheKey(id, cookiesPath); }
function setVideoStreamCache(key, rec) {
  while (_videoStreamCache.size >= 80) {
    const oldest = _videoStreamCache.keys().next().value;
    if (oldest === undefined) break;
    _videoStreamCache.delete(oldest);
  }
  _videoStreamCache.set(key, rec);
}
function videoMimeFor(url, json, picked) {
  const blob = `${url || ''} ${json && json.ext || ''} ${picked && picked.ext || ''}`;
  if (/webm/i.test(blob)) return 'video/webm';
  return 'video/mp4';
}
function isDirectMuxedTrailerFormat(f) {
  if (!f || !f.url) return false;
  if (!f.vcodec || f.vcodec === 'none' || !f.acodec || f.acodec === 'none') return false;
  const proto = String(f.protocol || '').toLowerCase();
  if (proto.includes('m3u8') || proto.includes('dash') || /\.m3u8(\?|$)/i.test(String(f.url))) return false;
  return true;
}
function pickBestMuxedTrailerFormat(json) {
  const list = Array.isArray(json && json.formats) ? json.formats.filter(isDirectMuxedTrailerFormat) : [];
  if (!list.length) return (json && json.requested_downloads && json.requested_downloads[0]) || null;
  // Prefer direct progressive muxed MP4/H.264 up to 1080p so trailers play in crisp HD
  // instead of settling for 360p itag 18 whenever a 720p/1080p muxed stream is available.
  const score = (f) => {
    const h = Math.min(1080, num(f.height) || 0);
    const mp4 = String(f.ext || '').toLowerCase() === 'mp4' ? 1 : 0;
    const h264 = /^(?:avc1|h264)/i.test(String(f.vcodec || '')) ? 1 : 0;
    const tbr = Math.min(8000, num(f.tbr) || 0);
    return h * 100000 + mp4 * 20000 + h264 * 10000 + tbr;
  };
  list.sort((a, b) => score(b) - score(a));
  return list[0];
}
function pickBestHlsTrailerPair(json, { maxHeight = TRAILER_MUX_MAX_HEIGHT } = {}) {
  const formats = Array.isArray(json && json.formats) ? json.formats : [];
  const hls = formats.filter((f) => f && f.url && String(f.protocol || '').toLowerCase().includes('m3u8'));
  if (!hls.length) return null;
  // Strictly pick H.264 (avc1) so Apple TV, iOS, Roku, Android TV, Web, and Windows all
  // hardware-decode the remuxed MP4 without VP9/AV1 incompatibilities. Default 720p cap keeps
  // cold startup ~4s and /tmp cache lightweight (~40MB max across 4 files).
  const allAvc = hls.filter((f) => f.vcodec && /^(?:avc1|h264)/i.test(String(f.vcodec)) && (num(f.height) || 0) > 0 && (num(f.height) || 0) <= 1080);
  if (!allAvc.length) return null;
  const underCap = allAvc.filter((f) => (num(f.height) || 0) <= maxHeight);
  const vids = underCap.length ? underCap : allAvc;
  vids.sort((a, b) => ((num(b.height) || 0) - (num(a.height) || 0)) || ((num(b.tbr) || 0) - (num(a.tbr) || 0)));
  const video = vids[0];
  const auds = hls.filter((f) => f.vcodec === 'none' && f.acodec !== 'none');
  if (!auds.length) return null;
  const audioScore = (f) => {
    const note = String(f.format_note || '').toLowerCase();
    const lang = String(f.language || '').toLowerCase();
    const langPref = num(f.language_preference) || 0;
    const orig = /\boriginal\b|\bdefault\b/.test(note) ? 10000 : 0;
    const en = /^en(?:[-_]|$)/.test(lang) ? 500 : 0;
    const hiAac = String(f.format_id || '').startsWith('234') ? 200 : 0;
    const tbr = Math.min(512, num(f.tbr || f.abr) || 0);
    return orig + langPref * 1000 + en + hiAac + tbr;
  };
  auds.sort((a, b) => audioScore(b) - audioScore(a) || String(b.format_id || '').localeCompare(String(a.format_id || '')));
  return { video, audio: auds[0] };
}
function muxHlsTrailerToFile(cacheKey, videoId, pair) {
  return new Promise((resolve, reject) => {
    const ffmpeg = detectFfmpegForTrailers();
    const dir = trailerMuxDir();
    if (!ffmpeg || !dir) return reject(new Error('ffmpeg unavailable for trailer mux'));
    pruneTrailerMuxFiles();
    const safeId = String(videoId || 'tr').replace(/[^a-zA-Z0-9_-]/g, '');
    const stamp = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
    const tmpFile = path.join(dir, `${safeId}-${stamp}.tmp.mp4`);
    const outFile = path.join(dir, `${safeId}-${stamp}.mp4`);
    const argv = [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-protocol_whitelist', 'file,http,https,tcp,tls,crypto',
      '-i', pair.video.url,
      '-i', pair.audio.url,
      '-map', '0:v:0', '-map', '1:a:0',
      '-c', 'copy',
      '-bsf:a', 'aac_adtstoasc',
      '-movflags', '+faststart',
      '-t', String(TRAILER_MUX_MAX_DURATION_SEC),
      '-fs', '50M',
      tmpFile,
    ];
    const ff = trackChild(spawn(ffmpeg, argv, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true }));
    let err = '';
    let timedOut = false;
    const killer = setTimeout(() => { timedOut = true; try { ff.kill('SIGKILL'); } catch {} }, 25000);
    ff.stderr.on('data', (d) => { if (err.length < 4096) err += d; });
    ff.on('error', (e) => { clearTimeout(killer); unlinkSafe(tmpFile); reject(e); });
    ff.on('close', (code) => {
      clearTimeout(killer);
      if (timedOut || code !== 0) {
        unlinkSafe(tmpFile);
        return reject(new Error(timedOut ? 'trailer mux timed out' : (err.trim() || `ffmpeg exit ${code}`)));
      }
      try {
        const st = fs.statSync(tmpFile);
        if (!st || st.size < 4096) {
          unlinkSafe(tmpFile);
          return reject(new Error('trailer mux produced empty file'));
        }
        fs.renameSync(tmpFile, outFile);
        const prev = _trailerMuxFiles.get(cacheKey);
        if (prev && prev.file !== outFile) unlinkSafe(prev.file);
        _trailerMuxFiles.set(cacheKey, { file: outFile, at: Date.now(), bytes: st.size });
        pruneTrailerMuxFiles();
        resolve({ file: outFile, bytes: st.size });
      } catch (e) {
        unlinkSafe(tmpFile);
        reject(e);
      }
    });
  });
}
async function resolveVideoStream(id, { cookiesPath, force = false, site } = {}) {
  const spec = trailerWatch(id, site);
  const cookieFile = spec.site === 'vimeo' ? null : cookiesPath;
  const cacheKey = videoCacheKey(spec.id, cookieFile, spec.site);
  const hit = _videoStreamCache.get(cacheKey);
  const hitValid = hit && Date.now() < hit.expiresAt - STREAM_REFRESH_MARGIN_MS
    && (!hit.localFile || fs.existsSync(hit.localFile));
  if (!force && hitValid) return hit;
  if (!force) {
    const pending = _videoStreamInflight.get(cacheKey);
    if (pending) return pending;
  }
  const work = (async () => {
    const load = async (cookies, extractorArgs = spec.extractor) => {
      const args = [];
      if (extractorArgs) args.push('--extractor-args', extractorArgs);
      args.push('-f', spec.format, '-J', spec.url);
      const out = await runJson(args, { cookiesPath: cookies, timeoutMs: 20000, priority: 12 });
      try { return JSON.parse(out); } catch { throw new Error('yt-dlp returned no JSON'); }
    };
    let j = null;
    let primaryErr = null;
    try {
      try { j = await load(cookieFile); } catch (e) {
        if (!cookieFile) throw e;
        j = await load(null);
      }
    } catch (e) {
      primaryErr = e;
    }
    if ((!j || typeof j !== 'object') && cookieFile) {
      try { j = await load(null); } catch (e) { primaryErr = primaryErr || e; }
    }
    // If default YouTube extraction failed or yielded neither a 720p/1080p HLS pair nor a
    // direct progressive muxed stream, retry once with android_vr.
    if (spec.site === 'youtube' && (!j || (!pickBestHlsTrailerPair(j) && !pickBestMuxedTrailerFormat(j)))) {
      try {
        const alt = await load(null, VIDEO_FALLBACK_EXTRACTOR_ARGS);
        if (alt && typeof alt === 'object') { j = alt; primaryErr = null; }
      } catch (e) {
        if (!j) primaryErr = primaryErr || e;
      }
    }
    if (!j || typeof j !== 'object') throw primaryErr || new Error('yt-dlp returned no trailer data');

    // For YouTube trailers (<= 7 min), prefer lossless 720p/1080p H.264+AAC HLS faststart remux
    // when ffmpeg is available: dodges YouTube's PO-Token 403s on progressive itag 18 AND delivers
    // crisp HD seekable MP4 across every client (Web, Android, Apple TV/iOS AVPlayer, Roku).
    const dur = num(j.duration);
    const hlsPair = spec.site === 'youtube' && (!dur || dur <= TRAILER_MUX_MAX_DURATION_SEC)
      ? pickBestHlsTrailerPair(j)
      : null;
    if (hlsPair && detectFfmpegForTrailers()) {
      try {
        const muxed = await muxHlsTrailerToFile(cacheKey, spec.id, hlsPair);
        const rec = {
          localFile: muxed.file,
          size: muxed.bytes,
          url: hlsPair.video.url,
          at: Date.now(),
          expiresAt: Date.now() + TRAILER_MUX_TTL_MS,
          headers: {},
          mime: 'video/mp4',
          width: num(hlsPair.video.width),
          height: num(hlsPair.video.height),
          title: cleanTitle(j.title) || j.title || 'Trailer',
          duration: dur,
        };
        setVideoStreamCache(cacheKey, rec);
        return rec;
      } catch {
        // Fall back cleanly to direct progressive stream below if ffmpeg mux fails.
      }
    }

    const picked = pickBestMuxedTrailerFormat(j)
      || (j.requested_downloads && j.requested_downloads[0])
      || null;
    const url = (picked && picked.url) || j.url;
    if (!url) throw new Error('no trailer stream found');
    const headers = { ...(j.http_headers || {}), ...((picked && picked.http_headers) || {}) };
    const rec = {
      url, at: Date.now(), expiresAt: Date.now() + STREAM_TTL_MS,
      headers,
      mime: videoMimeFor(url, j, picked),
      width: num((picked && picked.width) || j.width),
      height: num((picked && picked.height) || j.height),
      title: cleanTitle(j.title) || j.title || 'Trailer',
      duration: dur,
    };
    setVideoStreamCache(cacheKey, rec);
    return rec;
  })();
  if (!force) _videoStreamInflight.set(cacheKey, work);
  try {
    return await work;
  } catch (e) {
    if (!force && hit && Date.now() < hit.expiresAt) return hit;
    throw e;
  } finally {
    if (_videoStreamInflight.get(cacheKey) === work) _videoStreamInflight.delete(cacheKey);
  }
}

// The user's OWN playlists (needs cookies). Prefers ytmusicapi BROWSER auth (clean structured
// data + covers); falls back to yt-dlp's youtube:tab extractor on the YTM library page (entries
// are playlist links, ids often prefixed 'VL') when ytmusicapi is absent or errors.
async function listPlaylists({ cookiesPath, limit = PLAYLIST_LIST_LIMIT }) {
  const n = Math.max(1, Math.min(PLAYLIST_LIST_LIMIT, parseInt(limit, 10) || PLAYLIST_LIST_LIMIT));
  if (!cookiesPath) throw new Error('YouTube Music is not linked');
  const browserAuth = detectYtMusicApi() ? browserAuthFromCookies(cookiesPath) : null;
  if (browserAuth) {
    try {
      const data = await runYtMusicApiRaw('library_playlists', { browserAuth, limit: n }, { timeoutMs: 14000 });
      return (Array.isArray(data.rows) ? data.rows : []).map(normalizeYtMusicApiPlaylist).filter(Boolean).slice(0, n);
    } catch { /* ytmusicapi failed → fall back to the yt-dlp library scrape below */ }
  }
  const sources = [
    'https://music.youtube.com/library/playlists',
    // yt-dlp's YTM library extractor sometimes returns `null` even when the cookies still
    // work for playlist/LM. The regular YouTube feed lists the same user playlists.
    'https://www.youtube.com/feed/playlists',
  ];
  let lastErr;
  for (const url of sources) {
    try {
      const out = await runJson(['--flat-playlist', '--playlist-items', `1:${n}`, '--dump-single-json', url], {
        cookiesPath,
        timeoutMs: url.includes('music.youtube.com') ? 12000 : 10000,
        maxStdoutBytes: 2e6,
      });
      return parseListPlaylists(out).slice(0, n);
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('YouTube Music returned no playlist data — re-export cookies in Preferences');
}
function parseListPlaylists(out) {
  const data = parseJsonObject(out, 'YouTube Music returned no playlist data — re-export cookies in Preferences');
  return (Array.isArray(data.entries) ? data.entries : [])
    .map((e) => {
      let id = String(e.id || '').replace(/^VL/, '');
      if (!/^[\w-]{2,64}$/.test(id) && e.url) {
        try { id = new URL(e.url).searchParams.get('list') || id; } catch {}
      }
      return { id, title: e.title || 'Playlist', count: num(e.playlist_count) };
    })
    .filter((p) => /^[\w-]{2,64}$/.test(p.id) && !['LM', 'LL', 'WL'].includes(p.id)); // Liked Songs gets its own pinned chip
}

// Tracks of one playlist ('LM' = the user's Liked Songs; public lists work without cookies).
// Liked Music is private, so it needs ytmusicapi BROWSER auth; regular playlists prefer it when
// linked (clean metadata) but fall back to yt-dlp (which resolves public lists with no auth).
async function playlistTracks(id, { cookiesPath, limit = 200, offset = 0 } = {}) {
  if (!/^[\w-]{2,64}$/.test(String(id || ''))) throw new Error('bad playlist id');
  const browserAuth = detectYtMusicApi() ? browserAuthFromCookies(cookiesPath) : null;
  if (id === 'LM' || browserAuth) {
    if (!browserAuth) throw new Error('YouTube Music is not linked');
    const n = Math.max(1, Math.min(500, parseInt(limit, 10) || 100));
    const off = Math.max(0, parseInt(offset, 10) || 0);
    try {
      const data = await runYtMusicApiRaw('playlist', { browserAuth, id, limit: off + n }, { timeoutMs: 24000 });
      const rows = (Array.isArray(data.rows) ? data.rows : []).map(normalizeYtMusicApiTrack).filter(Boolean);
      return { title: data.title || (id === 'LM' ? 'Liked Music' : 'Playlist'), tracks: rows.slice(off, off + n) };
    } catch (e) {
      if (id === 'LM') throw e; // no yt-dlp fallback for the private Liked list
      // public playlist → fall through to the yt-dlp path below
    }
  }
  const out = await runJson(['--flat-playlist', '--dump-single-json', '--playlist-items', playlistItemsRange(offset, limit),
    `https://music.youtube.com/playlist?list=${id}`], { cookiesPath, timeoutMs: 45000 });
  return parsePlaylistTracks(out);
}

// Personalised home rows via ytmusicapi BROWSER auth: "Mixed for you", "Listen again",
// recommended mixes — tuned to the user's own listening. Returns ytmusicapi's raw home rows
// ([{ title, contents:[...] }]); the caller normalises them into Triboon shelves. Needs cookies +
// ytmusicapi; throws otherwise so the caller can fall back to the generic (charts) home.
async function homeRows({ cookiesPath, limit = 8 } = {}) {
  if (!detectYtMusicApi()) throw new Error('ytmusicapi is not installed');
  const browserAuth = browserAuthFromCookies(cookiesPath);
  if (!browserAuth) throw new Error('YouTube Music is not linked');
  const n = Math.max(1, Math.min(20, parseInt(limit, 10) || 8));
  const data = await runYtMusicApiRaw('home', { browserAuth, limit: n }, { timeoutMs: 16000 });
  return Array.isArray(data.rows) ? data.rows : [];
}
function parsePlaylistTracks(out) {
  const data = parseJsonObject(out, 'playlist returned no data — re-export cookies in Preferences');
  return {
    title: data.title || 'Playlist',
    tracks: (Array.isArray(data.entries) ? data.entries : []).filter((e) => e && e.id && e.id.length === 11)
      .map((e) => ({
        id: e.id, title: cleanTitle(e.title) || e.title || 'Unknown',
        artist: e.uploader || e.channel || '', duration: num(e.duration), thumb: thumbFor(e.id),
      })),
  };
}

function _queueStats() { return { active: ytdlpActive, queued: ytdlpQueue.length, concurrency: YTDLP_CONCURRENCY }; }
function _ytmApiQueueStats() { return { active: ytmApiActive, queued: ytmApiQueue.length, concurrency: YTMUSICAPI_CONCURRENCY }; }

// ---- Multi-format YouTube Music browser session normalizer ----
// Accepts:
//   1. Netscape cookies.txt (standard export from cookies.txt extensions)
//   2. ytmusicapi browser.json ({ "cookie": "SAPISID=...; ..." })
//   3. Copy-as-cURL command (-H 'cookie: ...' or -b '...')
//   4. Raw HTTP Request Headers or bare Cookie header ("Cookie: SAPISID=...; __Secure-3PAPISID=...")
// Converts any of those cleanly into Netscape cookies.txt format so both yt-dlp and ytmusicapi work.
const YT_AUTH_COOKIE_NAMES = new Set([
  '__Secure-3PAPISID', '__Secure-1PAPISID', 'SAPISID', 'APISID', 'HSID', 'SSID', 'SID', 'LOGIN_INFO',
]);
function cookieHeaderToNetscape(headerStr) {
  const clean = String(headerStr || '').replace(/^cookie\s*:\s*/i, '').trim();
  if (!clean) return null;
  const pairs = [];
  for (const part of clean.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (!name || /[\r\n\t\s]/.test(name) || /[\r\n\t]/.test(val)) continue;
    pairs.push([name, val]);
  }
  if (!pairs.length) return null;
  const hasAuth = pairs.some(([n]) => YT_AUTH_COOKIE_NAMES.has(n));
  if (!hasAuth) return null;
  const exp = Math.floor(Date.now() / 1000) + 365 * 24 * 3600;
  const lines = ['# Netscape HTTP Cookie File'];
  for (const [name, val] of pairs) {
    const secure = /^__(?:Secure|Host)-/i.test(name) ? 'TRUE' : 'FALSE';
    lines.push(`.youtube.com\tTRUE\t/\t${secure}\t${exp}\t${name}\t${val}`);
  }
  return lines.join('\n') + '\n';
}
function normalizeSessionInput(raw) {
  const text = String(raw || '').replace(/\r/g, '').trim();
  if (!text) return { ok: false, error: 'Paste a session export, Cookie header, cURL command, or browser.json.' };
  // 1. JSON (ytmusicapi browser.json or headers JSON)
  if (text.startsWith('{') && text.endsWith('}')) {
    try {
      const obj = JSON.parse(text);
      const cookieVal = obj && (obj.cookie || obj.Cookie || (obj.headers && (obj.headers.cookie || obj.headers.Cookie)));
      if (typeof cookieVal === 'string') {
        const netscape = cookieHeaderToNetscape(cookieVal);
        if (netscape) return { ok: true, format: 'json', cookies: netscape, hasAuth: true };
      }
    } catch {}
  }
  // 2. Copy as cURL (extract -H 'cookie: ...' or -b '...')
  if (/^\s*curl\b/i.test(text)) {
    const mHeader = text.match(/(?:-H|--header)\s+['"]cookie\s*:\s*([^'"]+)['"]/i)
      || text.match(/(?:-b|--cookie)\s+['"]([^'"]+)['"]/i);
    if (mHeader && mHeader[1]) {
      const netscape = cookieHeaderToNetscape(mHeader[1]);
      if (netscape) return { ok: true, format: 'curl', cookies: netscape, hasAuth: true };
    }
  }
  // 3. Already Netscape cookies.txt (tab-delimited rows containing youtube.com)
  if (/(^|\n)\S*\.?youtube\.com\t/i.test(text)) {
    const hasAuth = /(?:^|\t)(?:__Secure-3PAPISID|__Secure-1PAPISID|SAPISID|LOGIN_INFO|SID)\t/.test(text);
    return { ok: true, format: 'netscape', cookies: text, hasAuth };
  }
  // 4. Raw Request Headers block (contains a "cookie: ..." line) or bare "NAME=VAL; NAME2=VAL2"
  const headerLine = text.split('\n').find((l) => /^\s*cookie\s*:/i.test(l));
  const candidate = headerLine || text;
  const netscape = cookieHeaderToNetscape(candidate);
  if (netscape) return { ok: true, format: headerLine ? 'headers' : 'cookie-string', cookies: netscape, hasAuth: true };
  return {
    ok: false,
    error: 'that does not look like a YouTube session — import cookies.txt, a Cookie header, Copy as cURL, or browser.json from music.youtube.com while signed in',
  };
}

// ---- Official Google Cloud OAuth (TV & Limited Input Device) + YouTube Data API v3 ----
// Works cleanly on TV remotes, phones, and desktop via google.com/device with auto-refreshing
// tokens. Uses Google's official YouTube Data API v3 for playlists, Liked Music, and Like/Unlike.
let _googleFetchForTest = null;
function _setGoogleFetchForTest(fn) { _googleFetchForTest = typeof fn === 'function' ? fn : null; }
async function googleHttpJson(url, { method = 'GET', headers = {}, body = null, timeoutMs = 12000 } = {}) {
  if (_googleFetchForTest) return _googleFetchForTest(url, { method, headers, body });
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method, headers, body, signal: ac.signal });
    const raw = await res.text();
    let json = null;
    try { json = raw ? JSON.parse(raw) : {}; } catch { json = null; }
    return { status: res.status, json, raw };
  } finally { clearTimeout(timer); }
}
function parseIsoDurationSec(iso) {
  const m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/i.exec(String(iso || ''));
  if (!m) return null;
  return (parseInt(m[1] || '0', 10) * 3600) + (parseInt(m[2] || '0', 10) * 60) + parseInt(m[3] || '0', 10);
}
async function startGoogleDeviceAuth({ clientId, scope = 'https://www.googleapis.com/auth/youtube' }) {
  const cid = String(clientId || '').trim();
  if (!cid) throw new Error('Google OAuth Client ID is not configured');
  const form = new URLSearchParams({ client_id: cid, scope }).toString();
  const r = await googleHttpJson('https://oauth2.googleapis.com/device/code', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form,
  });
  if (r.status !== 200 || !r.json || !r.json.device_code || !r.json.user_code) {
    const detail = (r.json && (r.json.error_description || r.json.error)) || `HTTP ${r.status}`;
    throw new Error(`Google device sign-in failed: ${detail}`);
  }
  return {
    deviceCode: String(r.json.device_code),
    userCode: String(r.json.user_code),
    verificationUrl: String(r.json.verification_url || 'https://www.google.com/device'),
    expiresIn: Math.max(60, parseInt(r.json.expires_in, 10) || 1800),
    interval: Math.max(3, parseInt(r.json.interval, 10) || 5),
  };
}
async function pollGoogleDeviceAuth({ clientId, clientSecret, deviceCode }) {
  const form = new URLSearchParams({
    client_id: String(clientId || '').trim(),
    client_secret: String(clientSecret || '').trim(),
    device_code: String(deviceCode || '').trim(),
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
  }).toString();
  const r = await googleHttpJson('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form,
  });
  if (r.status === 200 && r.json && r.json.access_token) {
    const expiresIn = Math.max(60, parseInt(r.json.expires_in, 10) || 3600);
    return {
      state: 'linked',
      token: {
        access_token: String(r.json.access_token),
        refresh_token: r.json.refresh_token ? String(r.json.refresh_token) : null,
        expires_at: Date.now() + expiresIn * 1000,
        token_type: String(r.json.token_type || 'Bearer'),
        scope: String(r.json.scope || ''),
      },
    };
  }
  const err = String((r.json && r.json.error) || '').toLowerCase();
  if (err === 'authorization_pending' || err === 'slow_down') return { state: 'pending', slowDown: err === 'slow_down' };
  if (err === 'access_denied') return { state: 'denied' };
  if (err === 'expired_token') return { state: 'expired' };
  throw new Error((r.json && (r.json.error_description || r.json.error)) || `Google token error HTTP ${r.status}`);
}
async function refreshGoogleOAuthToken({ clientId, clientSecret, refreshToken }) {
  if (!refreshToken) throw new Error('missing Google refresh token');
  const form = new URLSearchParams({
    client_id: String(clientId || '').trim(),
    client_secret: String(clientSecret || '').trim(),
    refresh_token: String(refreshToken || '').trim(),
    grant_type: 'refresh_token',
  }).toString();
  const r = await googleHttpJson('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form,
  });
  if (r.status !== 200 || !r.json || !r.json.access_token) {
    const err = String((r.json && (r.json.error_description || r.json.error)) || `HTTP ${r.status}`);
    const e = new Error(`Google token refresh failed: ${err}`);
    if (/invalid_grant/i.test(err)) e.code = 'REVOKED';
    throw e;
  }
  const expiresIn = Math.max(60, parseInt(r.json.expires_in, 10) || 3600);
  return {
    access_token: String(r.json.access_token),
    refresh_token: r.json.refresh_token ? String(r.json.refresh_token) : refreshToken,
    expires_at: Date.now() + expiresIn * 1000,
    token_type: String(r.json.token_type || 'Bearer'),
  };
}
async function googleApiGet(accessToken, url) {
  const r = await googleHttpJson(url, {
    method: 'GET',
    headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
  });
  if (r.status === 401 || r.status === 403) {
    const detail = (r.json && r.json.error && r.json.error.message) || `HTTP ${r.status}`;
    const e = new Error(detail);
    e.code = r.status === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN';
    throw e;
  }
  if (r.status !== 200 || !r.json) {
    const detail = (r.json && r.json.error && r.json.error.message) || `YouTube API HTTP ${r.status}`;
    throw new Error(detail);
  }
  return r.json;
}
async function googleChannelInfo(accessToken) {
  try {
    const data = await googleApiGet(accessToken, 'https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true');
    const item = Array.isArray(data.items) && data.items[0];
    return (item && item.snippet && item.snippet.title) ? String(item.snippet.title) : null;
  } catch { return null; }
}
async function googleListPlaylists(accessToken, { limit = PLAYLIST_LIST_LIMIT } = {}) {
  const n = Math.max(1, Math.min(50, parseInt(limit, 10) || PLAYLIST_LIST_LIMIT));
  const data = await googleApiGet(accessToken,
    `https://www.googleapis.com/youtube/v3/playlists?part=snippet,contentDetails&mine=true&maxResults=${n}`);
  return (Array.isArray(data.items) ? data.items : [])
    .map((p) => ({
      id: String(p.id || ''),
      title: (p.snippet && p.snippet.title) ? String(p.snippet.title) : 'Playlist',
      count: p.contentDetails && Number.isFinite(p.contentDetails.itemCount) ? p.contentDetails.itemCount : null,
    }))
    .filter((p) => /^[\w-]{2,64}$/.test(p.id) && !['LM', 'LL', 'WL'].includes(p.id));
}
async function googlePlaylistTracks(accessToken, id, { limit = 50, offset = 0 } = {}) {
  if (!/^[\w-]{2,64}$/.test(String(id || ''))) throw new Error('bad playlist id');
  const want = Math.max(1, Math.min(200, (parseInt(offset, 10) || 0) + (parseInt(limit, 10) || 50)));
  const off = Math.max(0, parseInt(offset, 10) || 0);
  const lim = Math.max(1, Math.min(200, parseInt(limit, 10) || 50));
  const rows = [];
  let pageToken = '';
  let title = id === 'LM' ? 'Liked Music' : 'Playlist';
  if (id !== 'LM') {
    try {
      const meta = await googleApiGet(accessToken,
        `https://www.googleapis.com/youtube/v3/playlists?part=snippet&id=${encodeURIComponent(id)}`);
      const first = Array.isArray(meta.items) && meta.items[0];
      if (first && first.snippet && first.snippet.title) title = String(first.snippet.title);
    } catch {}
  }
  for (let page = 0; page < 4 && rows.length < want; page++) {
    const batch = Math.min(50, want - rows.length);
    const url = id === 'LM'
      ? `https://www.googleapis.com/youtube/v3/videos?part=snippet,contentDetails&myRating=like&maxResults=${batch}${pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : ''}`
      : `https://www.googleapis.com/youtube/v3/playlistItems?part=snippet,contentDetails&playlistId=${encodeURIComponent(id)}&maxResults=${batch}${pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : ''}`;
    const data = await googleApiGet(accessToken, url);
    const items = Array.isArray(data.items) ? data.items : [];
    for (const it of items) {
      const sn = it.snippet || {};
      const vid = id === 'LM'
        ? String(it.id || '')
        : String((it.contentDetails && it.contentDetails.videoId) || (sn.resourceId && sn.resourceId.videoId) || '');
      if (!/^[\w-]{11}$/.test(vid)) continue;
      const rawTitle = String(sn.title || '');
      if (/^(private|deleted) video$/i.test(rawTitle.trim())) continue;
      const split = inferArtistFromTitle(rawTitle);
      const rawChannel = String(sn.videoOwnerChannelTitle || sn.channelTitle || '').replace(/\s*-\s*Topic$/i, '').trim();
      const thumb = (sn.thumbnails && ((sn.thumbnails.high && sn.thumbnails.high.url) || (sn.thumbnails.medium && sn.thumbnails.medium.url)))
        ? upgradeThumbUrl((sn.thumbnails.high && sn.thumbnails.high.url) || sn.thumbnails.medium.url)
        : thumbFor(vid);
      rows.push({
        id: vid,
        title: cleanTitle(split ? split.title : rawTitle) || rawTitle || 'Unknown',
        artist: (split && split.artist) || rawChannel || '',
        duration: id === 'LM' ? parseIsoDurationSec(it.contentDetails && it.contentDetails.duration) : null,
        thumb,
      });
    }
    pageToken = data.nextPageToken || '';
    if (!pageToken || !items.length) break;
  }
  return { title, tracks: rows.slice(off, off + lim) };
}
async function googleRateSong(accessToken, videoId, liked = true) {
  if (!/^[\w-]{11}$/.test(String(videoId || ''))) throw new Error('bad track id');
  const rating = liked ? 'like' : 'none';
  const r = await googleHttpJson(
    `https://www.googleapis.com/youtube/v3/videos/rate?id=${encodeURIComponent(videoId)}&rating=${rating}`,
    { method: 'POST', headers: { authorization: `Bearer ${accessToken}` } },
  );
  if (r.status !== 204 && r.status !== 200) {
    const detail = (r.json && r.json.error && r.json.error.message) || `YouTube rate HTTP ${r.status}`;
    throw new Error(detail);
  }
  for (const [k, v] of _lyricsCache) {
    if (k.startsWith(videoId + '|') && v && v.value) v.value.liked = !!liked;
  }
  return { ok: true, liked: !!liked };
}

module.exports = {
  detectYtdlp, detectYtdlpAsync, detectYtMusicApi, detectYtMusicApiAsync, killAllChildren,
  search, resolveStream, resolveVideoStream, listPlaylists, playlistTracks, watchQueue, trackLyrics, rateSong, homeRows,
  browserAuthFromCookies, normalizeSessionInput,
  startGoogleDeviceAuth, pollGoogleDeviceAuth, refreshGoogleOAuthToken,
  googleChannelInfo, googleListPlaylists, googlePlaylistTracks, googleRateSong,
  thumbFor, cleanTitle, _upgradeThumbUrl: upgradeThumbUrl,
  _resetDetection, _resetYtMusicApiDetection, _setYtMusicApiRunnerForTest, _setGoogleFetchForTest,
  _peekCached, _queueStats, _ytmApiQueueStats,
  _withYtdlpSlot: withYtdlpSlot,
  _friendlyYtdlpError: friendlyYtdlpError,
  _cleanSearchRows: cleanSearchRows,
  _ytArgs: ytArgs,
  _optsNoPlaylist: optsNoPlaylist,
  _searchUrl: searchUrl,
  _playlistItemsRange: playlistItemsRange,
  _parseListPlaylists: parseListPlaylists,
  _parsePlaylistTracks: parsePlaylistTracks,
  _normalizeYtMusicApiTrack: normalizeYtMusicApiTrack,
  _normalizeYtMusicApiPlaylist: normalizeYtMusicApiPlaylist,
  _pickBestMuxedTrailerFormat: pickBestMuxedTrailerFormat,
  _pickBestHlsTrailerPair: pickBestHlsTrailerPair,
};
