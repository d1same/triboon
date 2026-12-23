'use strict';
// Debrid provider adapters (Real-Debrid + TorBox) — zero runtime npm dependencies.
// All API calls stay strictly server-side; API keys are encrypted in SecureSettings and
// never returned to clients. Streams are always proxied through HttpRangeVfs so Real-Debrid
// sees one server IP across the entire household.

const http = require('http');
const https = require('https');
const { stripSubjectWrapper } = require('./newznab');
const { episodeInName, episodeLikeName, episodeSidecarMatches } = require('./nzb');
const { openUpstreamRequest } = require('./http-vfs');

const debridHttpsAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 15000,
  maxSockets: 16,
  maxFreeSockets: 4,
});
debridHttpsAgent.on('free', (sock) => {
  if (sock && typeof sock.unref === 'function') sock.unref();
});

const SUPPORTED_DEBRID_TYPES = new Set([
  'realdebrid',
  'torbox',
  'alldebrid',
  'premiumize',
  'debridlink',
  'easydebrid',
]);
const DEBRID_LABELS = {
  realdebrid: 'Real-Debrid',
  torbox: 'TorBox',
  alldebrid: 'AllDebrid',
  premiumize: 'Premiumize',
  debridlink: 'Debrid-Link',
  easydebrid: 'EasyDebrid',
};
const USER_AGENT = 'Triboon/1.0';
const VIDEO_EXT_RE = /\.(mkv|mp4|m4v|webm|mov|avi|ts|m2ts)$/i;
const AUDIO_EXT_RE = /\.(m4b|m4a|mp3|aac|flac|ogg|opus|wma)$/i;
const SUB_EXT_RE = /\.(srt|vtt|ass|ssa)$/i;
const SAMPLE_OR_EXTRA_RE = /\b(sample|trailers?|teasers?|promo|featurettes?|extras?|bonus|behind[\s._-]*the[\s._-]*scenes|deleted[\s._-]*scenes|making[\s._-]*of|bloopers|gag[\s._-]*reel|interviews?|sneak[\s._-]*peek)\b/i;

const DEFAULT_ENDPOINTS = {
  realdebrid: 'https://api.real-debrid.com/rest/1.0',
  torbox: 'https://api.torbox.app/v1/api',
  torboxSearch: 'https://search-api.torbox.app',
  alldebrid: 'https://api.alldebrid.com',
  premiumize: 'https://www.premiumize.me/api',
  debridlink: 'https://debrid-link.com/api/v2',
  easydebrid: 'https://easydebrid.com/api/v1',
};

function debridLabel(type) {
  return DEBRID_LABELS[String(type || '').toLowerCase()] || 'Debrid';
}

function sleep(ms, signal = null) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      const e = new Error('request aborted');
      e.code = 'ABORT_ERR';
      return reject(e);
    }
    let onAbort = null;
    const t = setTimeout(() => {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal) {
      onAbort = () => {
        clearTimeout(t);
        const e = new Error('request aborted');
        e.code = 'ABORT_ERR';
        reject(e);
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function base32ToHex(str) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = String(str || '').toUpperCase().replace(/=+$/, '');
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (let i = 0; i < clean.length; i++) {
    const idx = alphabet.indexOf(clean[i]);
    if (idx < 0) return '';
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 0xff);
    }
  }
  return bytes.length === 20 ? Buffer.from(bytes).toString('hex') : '';
}

function extractInfoHash(str) {
  const s = String(str || '').trim();
  const mag = /xt=urn:btih:([a-f0-9]{40}|[a-z2-7]{32})/i.exec(s);
  if (mag) {
    const raw = mag[1];
    return raw.length === 32 ? base32ToHex(raw) : raw.toLowerCase();
  }
  if (/^[a-f0-9]{40}$/i.test(s)) return s.toLowerCase();
  if (/^[a-z2-7]{32}$/i.test(s)) return base32ToHex(s);
  return '';
}

function buildMagnet(infoHash, name = '') {
  const h = extractInfoHash(infoHash);
  if (!h) return '';
  const dn = name ? `&dn=${encodeURIComponent(String(name).slice(0, 160))}` : '';
  return `magnet:?xt=urn:btih:${h}${dn}`;
}

function isVideoFile(name) {
  const n = String(name || '');
  return VIDEO_EXT_RE.test(n) && !SAMPLE_OR_EXTRA_RE.test(n);
}

const MOVIE_PACK_STRUCTURAL_RE = /^(?:(?:19|20)\d{2}|(?:2160|1080|720|576|480)[pi]|4k|uhd|hdr\d*|10bit|dv|dovi|sdr|x26[45]|h26[45]|hevc|avc|av1|xvid|divx|web|webrip|webdl|bluray|blu|ray|bd|bdrip|brrip|bdremux|remux|dvdrip|dvd|hdtv|amzn|nf|dsnp|atvp|hmax|imax|extended|directors|unrated|uncut|remastered|theatrical|edition|cut|dc|ee|special|ultimate|final|open|matte|proper|repack|complete|multi|dual|eng|en|ita|fre|ger|spa|rus|mkv|mp4|m4v|avi|mov|ts)$/;

function normalizeMovieTokens(str) {
  return String(str || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/['’`]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

function isStrictTrue(v) {
  return v === true || v === 1;
}

// TorBox, AllDebrid and Debrid-Link can answer an add with a torrent the account already had.
// A failed Play cleans up its own add, never someone's saved download. The margin absorbs clock
// drift between this server and the provider.
const DEBRID_PREOWNED_MARGIN_MS = 10 * 60 * 1000;
function debridAddedAtMs(raw) {
  if (raw == null || raw === '') return 0;
  const n = Number(raw);
  if (Number.isFinite(n)) return n > 1e12 ? n : (n > 1e9 ? n * 1000 : 0);
  const text = String(raw).trim();
  const ms = Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(text) ? text : `${text.replace(' ', 'T')}Z`);
  return Number.isFinite(ms) ? ms : 0;
}
function debridWasPreowned(addedAt, startedAt) {
  const at = debridAddedAtMs(addedAt);
  return at > 0 && at < startedAt - DEBRID_PREOWNED_MARGIN_MS;
}

function matchMovieFileTitle(filePath, wantedTitle, wantedYear = null) {
  const base = String(filePath || '').split(/[\\/]/).pop().replace(VIDEO_EXT_RE, '');
  const fToks = normalizeMovieTokens(base);
  const qToksRaw = normalizeMovieTokens(wantedTitle);
  if (!fToks.length || !qToksRaw.length) return null;
  const maxReleaseYear = new Date().getFullYear() + 2;
  const y = Number(wantedYear) || null;
  const articles = new Set(['the', 'a', 'an', 'and']);

  const tryMatch = (qToks, yearToCheck) => {
    let fi = 0;
    if (articles.has(fToks[fi]) && qToks[0] !== fToks[fi]) fi++;
    for (let qi = 0; qi < qToks.length; qi++) {
      const qw = qToks[qi];
      const fw = fToks[fi];
      if (fw === qw) { fi++; continue; }
      if (articles.has(qw) && qToks[qi + 1] && fToks[fi] === qToks[qi + 1]) continue;
      return null;
    }
    const after = fToks[fi];
    if (after !== undefined) {
      if (!MOVIE_PACK_STRUCTURAL_RE.test(after)) return null;
      // A future 4-digit token immediately following a title (e.g. "2049" after "Blade Runner")
      // is part of a sequel's title, never a release year.
      if (/^(19|20)\d{2}$/.test(after) && Number(after) > maxReleaseYear) return null;
    }
    // Only inspect 4-digit year tokens AFTER the true matched title index `fi` so both title-internal
    // numbers (Blade Runner 2049, Wonder Woman 1984) and appended release years ("Dune 1984" with
    // wantedYear=1984, or omitted leading articles like "The Matrix") score consistently (7th Audit #13).
    const suffixYears = fToks.slice(fi).filter((t) => /^(19|20)\d{2}$/.test(t)).map(Number);
    if (yearToCheck) {
      if (suffixYears.length && !suffixYears.some((fy) => Math.abs(fy - yearToCheck) <= 1)) return null;
      const yearMatch = suffixYears.some((fy) => fy === yearToCheck) ? 2 : (suffixYears.length ? 1 : 0);
      return { matched: true, yearMatch };
    }
    return { matched: true, yearMatch: 0 };
  };

  // Only strip a trailing 4-digit token from wantedTitle when it actually matches wantedYear
  // (appended release year like "Dune 1984" with wantedYear=1984), NEVER when it is a distinct
  // numeric title suffix like "Blade Runner 2049" (2017) or "Wonder Woman 1984" (2020) (6th Audit #3).
  if (y) {
    if (qToksRaw.length > 1 && /^(19|20)\d{2}$/.test(qToksRaw[qToksRaw.length - 1])) {
      const trailingY = Number(qToksRaw[qToksRaw.length - 1]);
      if (Math.abs(trailingY - y) <= 1) {
        return tryMatch(qToksRaw.slice(0, -1), y);
      }
    }
    return tryMatch(qToksRaw, y);
  }
  const direct = tryMatch(qToksRaw, null);
  if (direct) {
    const lastTok = qToksRaw[qToksRaw.length - 1];
    if (qToksRaw.length > 1 && /^(19|20)\d{2}$/.test(lastTok) && Number(lastTok) <= maxReleaseYear) {
      return { matched: true, yearMatch: 2 };
    }
    return direct;
  }
  if (qToksRaw.length > 1 && /^(19|20)\d{2}$/.test(qToksRaw[qToksRaw.length - 1])) {
    const trailingY = Number(qToksRaw[qToksRaw.length - 1]);
    if (trailingY <= maxReleaseYear) {
      return tryMatch(qToksRaw.slice(0, -1), trailingY);
    }
  }
  return null;
}

function movieFileMatchesTitle(filePath, wantedTitle, wantedYear = null) {
  return Boolean(matchMovieFileTitle(filePath, wantedTitle, wantedYear));
}

// Pick the right video (or single-file audiobook) file from a Debrid multi-file torrent.
// files: [{ id, path/name, bytes/size }]
function pickDebridFile(files, wantedEpisode = null, { audiobook = false, wantedFileName = '', wantedFileIdx = null, wantedTitle = '', wantedYear = null } = {}) {
  const list = (Array.isArray(files) ? files : []).map((f, idx) => ({
    raw: f,
    idx,
    id: f.id != null ? f.id : idx + 1,
    name: String(f.path || f.name || f.short_name || ''),
    size: Number(f.bytes != null ? f.bytes : (f.size || 0)) || 0,
  }));
  if (audiobook) {
    const audios = list.filter((f) => AUDIO_EXT_RE.test(f.name) && !SAMPLE_OR_EXTRA_RE.test(f.name));
    if (!audios.length) return null;
    const totalAudioBytes = audios.reduce((sum, f) => sum + (f.size || 0), 0);
    const m4bs = audios.filter((f) => /\.m4b$/i.test(f.name)).sort((a, b) => b.size - a.size);
    if (m4bs.length === 1) return m4bs[0];
    if (m4bs.length > 1 && totalAudioBytes > 0 && (m4bs[0].size / totalAudioBytes) >= 0.75) return m4bs[0];
    const sorted = [...audios].sort((a, b) => b.size - a.size);
    if (sorted.length === 1) return sorted[0];
    // Multi-file MP3 chapter folder: only pick if one dominant audio file holds >=75% of audio bytes,
    // otherwise return null so auto-advance skips to a single-file M4B instead of stopping at Track 1.
    if (totalAudioBytes > 0 && (sorted[0].size / totalAudioBytes) >= 0.75) return sorted[0];
    return null;
  }
  const videos = list.filter((f) => isVideoFile(f.name));
  const pool = videos.length ? videos : list.filter((f) => VIDEO_EXT_RE.test(f.name));
  if (!pool.length) return null;

  if (wantedEpisode && Number.isInteger(wantedEpisode.s) && Number.isInteger(wantedEpisode.e)) {
    const s = wantedEpisode.s;
    const e = wantedEpisode.e;
    const matched = pool.filter((f) => episodeInName(f.name, s, e));
    if (matched.length) {
      return matched.sort((a, b) => b.size - a.size)[0];
    }
    // "S01E05.The.Interview" is an episode whose title reads like an extra. Accept it only when
    // it carries the exact episode number and is about as big as the other episodes, so a real
    // sample or trailer still loses.
    if (videos.length) {
      const sizes = videos.map((f) => f.size).sort((a, b) => a - b);
      const typical = sizes[Math.floor(sizes.length / 2)];
      const titled = list.filter((f) => VIDEO_EXT_RE.test(f.name) && !isVideoFile(f.name)
        && episodeInName(f.name, s, e) && typical > 0 && f.size >= typical * 0.4);
      if (titled.length) return titled.sort((a, b) => b.size - a.size)[0];
    }
    // Single-file episode torrent whose inner filename omits SxxEyy — never accept an explicitly wrong episode!
    if (pool.length === 1 && !episodeLikeName(pool[0].name, s)) return pool[0];
    return null;
  }

  // Movie mode: honor exact filename / fileIdx hint (e.g. Torrentio multi-movie pack selection),
  // and guard multi-movie collection packs so Trilogy/Remake packs never blindly play the wrong movie.
  const bySize = [...pool].sort((a, b) => b.size - a.size);
  const topSize = bySize[0] ? (bySize[0].size || 0) : 0;
  const features = bySize.length >= 2
    ? bySize.filter((f) => f.size >= 300e6 || (topSize > 0 && f.size >= topSize * 0.35))
    : [];
  const isMultiFeaturePack = features.length >= 2;
  const wantBase = String(wantedFileName || '').trim().split(/[\\/]/).pop().toLowerCase();
  const hasExplicitIdx = wantedFileIdx !== null && wantedFileIdx !== '' && Number.isInteger(Number(wantedFileIdx)) && Number(wantedFileIdx) >= 0;
  const parsedIdx = hasExplicitIdx ? Number(wantedFileIdx) : -1;
  if (wantBase) {
    const byName = pool.find((f) => f.name.split(/[\\/]/).pop().toLowerCase() === wantBase);
    // Validate stale filename hints on multi-feature packs against wantedTitle/wantedYear just like byIdx (6th Audit #3).
    if (byName && (!isMultiFeaturePack || !wantedTitle || movieFileMatchesTitle(byName.name, wantedTitle, wantedYear))) {
      return byName;
    }
  }
  if (hasExplicitIdx) {
    const byIdx = pool.find((f) => f.idx === parsedIdx);
    // On multi-feature packs where providers flatten file lists in a different order than
    // BitTorrent indices, verify byIdx against wantedTitle/wantedYear before trusting it.
    if (byIdx && (!isMultiFeaturePack || !wantedTitle || movieFileMatchesTitle(byIdx.name, wantedTitle, wantedYear))) {
      return byIdx;
    }
  }
  if (isMultiFeaturePack) {
    if (wantedTitle) {
      const matched = [];
      for (const f of features) {
        const m = matchMovieFileTitle(f.name, wantedTitle, wantedYear);
        if (m) matched.push({ f, yearMatch: m.yearMatch });
      }
      if (matched.length) {
        const bestYearMatch = matched.reduce((mx, x) => Math.max(mx, x.yearMatch), 0);
        if (bestYearMatch > 0) {
          const dated = matched.find((x) => x.yearMatch === bestYearMatch);
          if (dated) return dated.f;
        }
        return matched[0].f;
      }
      return null;
    }
    // Fail closed if an explicit filename/index hint missed on a multi-feature pack without title context.
    if (wantBase || hasExplicitIdx) return null;
  }
  return bySize[0];
}

function pickDebridSubtitles(files, videoName = '', wantedEpisode = null) {
  const list = (files || [])
    .map((f, idx) => ({
      fileId: f.id ?? idx + 1,
      path: String(f.path || f.name || f.short_name || ''),
      size: Number(f.bytes ?? f.size ?? 0),
    }))
    .filter((f) => SUB_EXT_RE.test(f.path) && f.size > 0 && f.size <= 5 * 1024 * 1024);
  if (!list.length) return [];
  const filtered = list.filter((f) => episodeSidecarMatches(f.path, wantedEpisode));
  const D = '(?:^|[.\\s_\\-/\\\\()\\[\\]])';
  const E = '(?:[.\\s_\\-/\\\\()\\[\\]]|$)';
  const langOf = (name) => {
    const n = name.toLowerCase();
    const tok = (pat, code) => (new RegExp(`${D}(?:${pat})${E}`).test(n) ? code : '');
    return tok('en|eng|english', 'eng')
      || tok('es|spa|spanish|espanol|castellano', 'spa')
      || tok('fr|fre|fra|french|francais', 'fra')
      || tok('de|ger|deu|german|deutsch', 'deu')
      || tok('it|ita|italian|italiano', 'ita')
      || tok('pt|por|portuguese|portugues|pt-br|ptbr', 'por')
      || tok('fa|per|fas|persian|farsi', 'fas')
      || tok('ar|ara|arabic', 'ara')
      || tok('ru|rus|russian', 'rus')
      || tok('tr|tur|turkish', 'tur')
      || tok('he|heb|iw|hebrew', 'heb')
      || tok('el|gre|ell|greek', 'ell')
      || tok('pl|pol|polish', 'pol')
      || tok('cs|cze|ces|czech', 'ces')
      || tok('hu|hun|hungarian', 'hun')
      || tok('ro|rum|ron|romanian', 'ron')
      || tok('nl|dut|nld|dutch', 'nld')
      || tok('sv|swe|swedish', 'swe')
      || tok('no|nor|nob|norwegian', 'nor')
      || tok('da|dan|danish', 'dan')
      || tok('fi|fin|finnish', 'fin')
      || tok('ja|jpn|japanese', 'jpn')
      || tok('ko|kor|korean', 'kor')
      || tok('zh|chi|zho|chs|cht|chinese', 'zho')
      || tok('hi|hin|hindi', 'hin')
      || tok('th|tha|thai', 'tha')
      || tok('vi|vie|vietnamese', 'vie')
      || tok('id|ind|indonesian', 'ind')
      || tok('uk|ukr|ukrainian', 'ukr')
      || tok('bg|bul|bulgarian', 'bul')
      || tok('hr|hrv|croatian', 'hrv')
      || tok('sr|srp|serbian', 'srp')
      || '';
  };
  const vBase = String(videoName || '').split(/[/\\]/).pop().replace(/\.[^.]+$/, '').toLowerCase();
  return filtered.map((f, idx) => {
    const baseName = f.path.split(/[/\\]/).pop() || f.path;
    const ext = (SUB_EXT_RE.exec(baseName) || ['', 'srt'])[1].toLowerCase();
    const lower = f.path.toLowerCase();
    const forced = /(?:^|[.\s_/-])forced(?:[.\s_/-]|$)/.test(lower);
    const sdh = /(?:^|[.\s_/-])(sdh|hi|hearing[.\s_-]?impaired)(?:[.\s_/-]|$)/.test(lower);
    const lang = langOf(f.path);
    let score = ext === 'srt' ? 60 : ext === 'vtt' ? 55 : 40;
    if (forced) score -= 8;
    if (sdh) score -= 4;
    if (f.size < 6000 && !forced) score -= 35; // avoid tiny promo/stub .srt outranking a full 50KB+ subtitle
    if (vBase && baseName.toLowerCase().includes(vBase)) score += 40;
    if (lang === 'eng') score += 15;
    return {
      id: `d${idx}`,
      fileId: f.fileId,
      name: baseName,
      ext,
      lang,
      forced,
      sdh,
      size: f.size,
      score,
      source: 'release',
    };
  }).sort((a, b) => b.score - a.score).slice(0, 16);
}

// Low-level JSON/form HTTP helper with hard timeout and abort support.
function httpJson(rawUrl, { method = 'GET', headers = {}, body = null, timeoutMs = 10000, signal = null } = {}) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      const e = new Error('request aborted');
      e.code = 'ABORT_ERR';
      return reject(e);
    }
    let u;
    try { u = new URL(rawUrl); } catch { return reject(new Error('invalid URL')); }
    const lib = u.protocol === 'https:' ? https : http;
    let payload = null;
    const reqHeaders = { 'User-Agent': 'Triboon/1.0', Accept: 'application/json', ...headers };
    if (body != null) {
      if (typeof body === 'string' || Buffer.isBuffer(body)) {
        payload = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
      } else {
        payload = Buffer.from(JSON.stringify(body), 'utf8');
        if (!reqHeaders['Content-Type']) reqHeaders['Content-Type'] = 'application/json';
      }
      reqHeaders['Content-Length'] = String(payload.length);
    }
    let settled = false;
    let onAbort = null;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(val);
    };
    const req = lib.request(u, {
      method,
      agent: u.protocol === 'https:' ? debridHttpsAgent : undefined,
      headers: reqHeaders,
    }, (res) => {
      const chunks = [];
      let len = 0;
      res.on('data', (c) => {
        len += c.length;
        if (len <= 4 * 1024 * 1024) chunks.push(c);
      });
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        const text = buf.toString('utf8');
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch {}
        done(null, { status: res.statusCode, json, text, buffer: buf });
      });
      res.on('close', () => {
        if (!res.complete) done(new Error('debrid API connection closed prematurely'));
      });
      res.on('error', (e) => done(e));
    });
    const timer = setTimeout(() => {
      const e = new Error(`debrid API timeout after ${timeoutMs}ms`);
      e.code = 'ETIMEDOUT';
      req.destroy(e);
      done(e);
    }, timeoutMs);
    req.on('error', (e) => done(e));
    if (signal) {
      onAbort = () => {
        const e = new Error('request aborted');
        e.code = 'ABORT_ERR';
        req.destroy(e);
        done(e);
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }
    if (payload) req.write(payload);
    req.end();
  });
}

// Binary fetch helper for sidecar subtitles: preserves raw bytes (Windows-1256/1252/UTF-16/UTF-8),
// follows 3xx redirects, enforces SSRF validateUrl, bounds idle & total read time, and aborts past maxBytes.
async function fetchDebridBuffer(rawUrl, { maxBytes = 5 * 1024 * 1024, timeoutMs = 10000, bodyTimeoutMs = 15000, signal = null, validateUrl = null, headers = {} } = {}) {
  const { req, res } = await openUpstreamRequest(rawUrl, {
    method: 'GET',
    headers,
    timeoutMs,
    signal,
    validateUrl,
  });
  let idleTimer = null;
  let totalTimer = null;
  const killWith = (msg, code = 'ETIMEDOUT') => {
    const e = new Error(msg);
    e.code = code;
    try { res.destroy(e); } catch {}
    try { req.destroy(e); } catch {}
  };
  const resetIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => killWith('subtitle body read idle timeout'), timeoutMs);
  };
  const onAbort = () => killWith('subtitle download aborted', 'ABORT_ERR');
  if (signal) {
    if (signal.aborted) { onAbort(); throw Object.assign(new Error('subtitle download aborted'), { code: 'ABORT_ERR' }); }
    signal.addEventListener('abort', onAbort, { once: true });
  }
  totalTimer = setTimeout(() => killWith('subtitle body read deadline exceeded'), Math.max(timeoutMs, bodyTimeoutMs));
  try {
    if (res.statusCode < 200 || res.statusCode >= 300) {
      res.resume();
      throw new Error(`subtitle download HTTP ${res.statusCode}`);
    }
    const chunks = [];
    let total = 0;
    resetIdle();
    for await (const c of res) {
      resetIdle();
      const b = Buffer.isBuffer(c) ? c : Buffer.from(c);
      total += b.length;
      if (total > maxBytes) {
        try { res.destroy(); } catch {}
        try { req.destroy(); } catch {}
        throw new Error('subtitle file too large');
      }
      chunks.push(b);
    }
    return Buffer.concat(chunks);
  } finally {
    clearTimeout(idleTimer);
    clearTimeout(totalTimer);
    if (signal) signal.removeEventListener('abort', onAbort);
    if (!res.complete) {
      try { res.destroy(); } catch {}
      try { req.destroy(); } catch {}
    }
  }
}

function normalizeDebridProviders(list, { allowCustomBase = false } = {}) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const type = String(raw.type || '').trim().toLowerCase();
    const apiKey = String(raw.apiKey || '').trim();
    if (!SUPPORTED_DEBRID_TYPES.has(type) || !apiKey) continue;
    out.push({
      id: String(raw.id || `${type}-${out.length + 1}`).slice(0, 40),
      type,
      name: String(raw.name || debridLabel(type)).trim().slice(0, 40),
      apiKey,
      enabled: raw.enabled !== false,
      // TorBox retired public search-api.torbox.app (NXDOMAIN); keep opt-in only when explicitly
      // enabled with a custom searchBase or test stub.
      useSearch: type === 'torbox' ? raw.useSearch === true : false,
      ...(allowCustomBase && raw.apiBase ? { apiBase: String(raw.apiBase).trim() } : {}),
      ...(allowCustomBase && raw.searchBase ? { searchBase: String(raw.searchBase).trim() } : {}),
    });
    if (out.length >= 10) break;
  }
  return out;
}

// ---- Real-Debrid Adapter ----
async function testRealDebrid(provider, { httpFn = httpJson, signal = null } = {}) {
  const base = (provider.apiBase || DEFAULT_ENDPOINTS.realdebrid).replace(/\/+$/, '');
  const r = await httpFn(`${base}/user`, {
    headers: { Authorization: `Bearer ${provider.apiKey}` },
    timeoutMs: 8000,
    signal,
  });
  if (r.status === 401 || r.status === 403) throw new Error('Real-Debrid rejected this API key');
  if (r.status < 200 || r.status >= 300 || !r.json) {
    throw new Error((r.json && r.json.error) || `Real-Debrid HTTP ${r.status}`);
  }
  const u = r.json;
  const days = Number(u.premium) > 0 ? Math.max(0, Math.floor(Number(u.premium) / 86400)) : 0;
  return {
    ok: true,
    provider: 'realdebrid',
    username: String(u.username || ''),
    plan: u.type === 'premium' ? `Premium (${days}d left)` : String(u.type || 'free'),
    premium: u.type === 'premium',
    daysLeft: days,
  };
}

async function resolveRealDebrid(provider, { infoHash, magnet, name = '', wantedEpisode = null, waitMs = 4500, audiobook = false, wantedFileName = '', wantedFileIdx = null, wantedTitle = '', wantedYear = null }, { httpFn = httpJson, signal = null } = {}) {
  const base = (provider.apiBase || DEFAULT_ENDPOINTS.realdebrid).replace(/\/+$/, '');
  const authHdr = { Authorization: `Bearer ${provider.apiKey}` };
  const mag = magnet || buildMagnet(infoHash, name);
  if (!mag) throw new Error('missing magnet or infohash');

  const form = (obj) => new URLSearchParams(obj).toString();
  const unrestrictHostLink = async (hostLink, sig = null) => {
    const u = await httpFn(`${base}/unrestrict/link`, {
      method: 'POST',
      headers: { ...authHdr, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form({ link: hostLink }),
      timeoutMs: 8000,
      signal: sig,
    });
    if (u.status < 200 || u.status >= 300 || !u.json || !u.json.download) {
      const msg = String((u.json && u.json.error) || `Real-Debrid unrestrict HTTP ${u.status}`);
      const err = new Error(msg);
      if (/infringing_file/i.test(msg) || u.status === 451) err.uncached = true;
      throw err;
    }
    return u.json;
  };

  // Zero-clutter fast path: if this hash is already downloaded in the user's RD cloud list,
  // reuse that existing torrent id directly (skips addMagnet + selectFiles and avoids duplicates).
  const cloudId = infoHash ? lookupRealDebridCloudId(provider, infoHash) : '';
  if (cloudId) {
    try {
      const r = await httpFn(`${base}/torrents/info/${encodeURIComponent(cloudId)}`, {
        headers: authHdr,
        timeoutMs: 6000,
        signal,
      });
      if (r.status >= 200 && r.status < 300 && r.json && r.json.status === 'downloaded' && Array.isArray(r.json.links) && r.json.links.length) {
        const allFiles = (Array.isArray(r.json.files) ? r.json.files : []).map((f, idx) => ({ ...f, _torrentIdx: idx }));
        const selectedFiles = allFiles.filter((f) => Number(f.selected) === 1);
        const selectedIdSet = new Set(selectedFiles.map((f) => String(f.id)));
        // Run file picking against ALL torrent files when a partial cloud subset was selected
        // previously (NEW-4K), so a 1-file cloud subset of a trilogy pack never bypasses the
        // multi-movie guard and returns Movie 2 for Movie 1.
        const pickedAll = pickDebridFile(allFiles, wantedEpisode, {
          audiobook, wantedFileName,
          wantedFileIdx,
          wantedTitle, wantedYear,
        });
        const picked = pickedAll && (!selectedFiles.length || selectedIdSet.has(String(pickedAll.id))) ? pickedAll : null;
        if (picked) {
          const linkIdx = selectedFiles.length === r.json.links.length
            ? selectedFiles.findIndex((f) => String(f.id) === String(picked.id))
            : (r.json.links.length === 1 ? 0 : -1);
          if (linkIdx >= 0 && r.json.links[linkIdx]) {
            const hostLink = r.json.links[linkIdx];
            const dl = await unrestrictHostLink(hostLink, signal);
            return {
              url: String(dl.download),
              name: String(dl.filename || picked.name.split('/').pop() || name || 'video.mkv'),
              size: Number(dl.filesize || picked.size || 0),
              provider: 'realdebrid',
              refreshUrl: async () => {
                const fresh = await unrestrictHostLink(hostLink, null);
                return fresh && fresh.download ? String(fresh.download) : '';
              },
            };
          }
        }
      }
    } catch (e) {
      if (e && e.code === 'ABORT_ERR') throw e;
      evictDebridCloudMemo(provider, infoHash);
    }
  }

  const add = await httpFn(`${base}/torrents/addMagnet`, {
    method: 'POST',
    headers: { ...authHdr, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form({ magnet: mag }),
    timeoutMs: 8000,
    signal,
  });
  if (add.status < 200 || add.status >= 300 || !add.json || !add.json.id) {
    const msg = String((add.json && add.json.error) || `Real-Debrid addMagnet HTTP ${add.status}`);
    const err = new Error(msg);
    if (/infringing_file/i.test(msg) || add.status === 451) err.uncached = true;
    throw err;
  }
  const tid = String(add.json.id);
  const cleanupTorrent = () => httpFn(`${base}/torrents/delete/${encodeURIComponent(tid)}`, {
    method: 'DELETE',
    headers: authHdr,
    timeoutMs: 5000,
  }).catch(() => {});

  try {
    // Poll briefly until magnet metadata populates files.
    const deadline = Date.now() + Math.max(1500, waitMs);
    let info = null;
    while (Date.now() < deadline) {
      const r = await httpFn(`${base}/torrents/info/${encodeURIComponent(tid)}`, {
        headers: authHdr,
        timeoutMs: 6000,
        signal,
      });
      if (r.status === 401 || r.status === 403 || r.status === 429) {
        throw new Error((r.json && r.json.error) || `Real-Debrid HTTP ${r.status}`);
      }
      if (r.status >= 200 && r.status < 300 && r.json) {
        info = r.json;
        if (info.status === 'waiting_files_selection' || info.status === 'downloaded') break;
        if (/error|dead|virus|magnet_error/i.test(String(info.status || ''))) {
          throw new Error(`Real-Debrid torrent ${info.status}`);
        }
      }
      await sleep(300, signal);
    }
    if (!info) throw new Error('Real-Debrid torrent metadata timed out');
    if (info.status === 'magnet_conversion' && !(Array.isArray(info.files) && info.files.length)) {
      const e = new Error('uncached on Real-Debrid');
      e.uncached = true;
      throw e;
    }

    const picked = pickDebridFile(info.files || [], wantedEpisode, { audiobook, wantedFileName, wantedFileIdx, wantedTitle, wantedYear });
    if (!picked) throw new Error(wantedEpisode ? 'episode file not found in torrent' : 'no playable video file in torrent');

    if (info.status === 'waiting_files_selection') {
      const sel = await httpFn(`${base}/torrents/selectFiles/${encodeURIComponent(tid)}`, {
        method: 'POST',
        headers: { ...authHdr, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form({ files: String(picked.id) }),
        timeoutMs: 6000,
        signal,
      });
      if (sel.status < 200 || sel.status >= 300) {
        throw new Error((sel.json && sel.json.error) || `Real-Debrid selectFiles HTTP ${sel.status}`);
      }
    }

    // Wait briefly for instant cache hit; if still downloading/queued, delete & skip so Play never stalls.
    const pollStart = Date.now();
    const pollDeadline = pollStart + Math.max(800, waitMs);
    let finalInfo = info;
    while (!(finalInfo.status === 'downloaded' && Array.isArray(finalInfo.links) && finalInfo.links.length) && Date.now() < pollDeadline) {
      const r = await httpFn(`${base}/torrents/info/${encodeURIComponent(tid)}`, {
        headers: authHdr,
        timeoutMs: 6000,
        signal,
      });
      if (r.status === 401 || r.status === 403 || r.status === 429) {
        throw new Error((r.json && r.json.error) || `Real-Debrid HTTP ${r.status}`);
      }
      if (r.status >= 200 && r.status < 300 && r.json) {
        finalInfo = r.json;
        if (finalInfo.status === 'downloaded' && Array.isArray(finalInfo.links) && finalInfo.links.length) break;
        if (/error|dead|virus/i.test(String(finalInfo.status || ''))) {
          throw new Error(`Real-Debrid torrent ${finalInfo.status}`);
        }
        // Cached RD torrents flip to 'downloaded' immediately after selectFiles;
        // 'downloading' / 'queued' with 0% progress after 1.2s is definitively uncached.
        if ((finalInfo.status === 'downloading' || finalInfo.status === 'queued') && Number(finalInfo.progress || 0) === 0 && Date.now() - pollStart >= 1200) {
          break;
        }
      }
      await sleep(250, signal);
    }

    if (finalInfo.status !== 'downloaded' || !Array.isArray(finalInfo.links) || !finalInfo.links.length) {
      const e = new Error('uncached on Real-Debrid');
      e.uncached = true;
      throw e;
    }

    const selectedFiles = (Array.isArray(finalInfo.files) ? finalInfo.files : []).filter((f) => Number(f.selected) === 1);
    const linkIdx = selectedFiles.length === finalInfo.links.length
      ? selectedFiles.findIndex((f) => String(f.id) === String(picked.id))
      : -1;
    const hostLink = (linkIdx >= 0 && finalInfo.links[linkIdx]) ? finalInfo.links[linkIdx] : finalInfo.links[0];
    const unrestrict = async (sig = null) => {
      const u = await httpFn(`${base}/unrestrict/link`, {
        method: 'POST',
        headers: { ...authHdr, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form({ link: hostLink }),
        timeoutMs: 8000,
        signal: sig,
      });
      if (u.status < 200 || u.status >= 300 || !u.json || !u.json.download) {
        const msg = String((u.json && u.json.error) || `Real-Debrid unrestrict HTTP ${u.status}`);
        const err = new Error(msg);
        if (/infringing_file/i.test(msg) || u.status === 451) err.uncached = true;
        throw err;
      }
      return u.json;
    };
    const dl = await unrestrict(signal);
    if (infoHash) rememberRealDebridCloudId(provider, infoHash, tid);
    return {
      url: String(dl.download),
      name: String(dl.filename || picked.name.split('/').pop() || name || 'video.mkv'),
      size: Number(dl.filesize || picked.size || 0),
      provider: 'realdebrid',
      refreshUrl: async () => {
        const fresh = await unrestrict(null);
        return fresh && fresh.download ? String(fresh.download) : '';
      },
    };
  } catch (e) {
    // Always remove uncached/failed temporary torrents so we never clutter the user's RD list.
    await cleanupTorrent();
    throw e;
  }
}

// ---- TorBox Adapter ----
async function testTorBox(provider, { httpFn = httpJson, signal = null } = {}) {
  const base = (provider.apiBase || DEFAULT_ENDPOINTS.torbox).replace(/\/+$/, '');
  const r = await httpFn(`${base}/user/me`, {
    headers: { Authorization: `Bearer ${provider.apiKey}` },
    timeoutMs: 8000,
    signal,
  });
  if (r.status === 401 || r.status === 403) throw new Error('TorBox rejected this API key');
  if (r.status < 200 || r.status >= 300 || !r.json || r.json.success === false) {
    throw new Error((r.json && r.json.detail) || `TorBox HTTP ${r.status}`);
  }
  const u = r.json.data || {};
  const planNames = { 0: 'Free', 1: 'Essential', 2: 'Pro', 3: 'Standard' };
  return {
    ok: true,
    provider: 'torbox',
    username: String(u.email || u.customer || 'TorBox'),
    plan: planNames[u.plan] || `Plan ${u.plan ?? ''}`.trim(),
    premium: Number(u.plan) > 0 || isStrictTrue(u.is_subscribed),
  };
}

// Strict classifier for a single TorBox checkcached object entry (7th Audit #11).
// Returns 'hit', 'miss', or 'malformed' so `cached: null`, `cached: "unknown"`, `cached: 0`,
// and `size: null` can never produce false cache hits or negative-cache a malformed batch.
function classifyTorBoxCacheEntry(v, expectedHash, { inArray = false } = {}) {
  if (!v || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).length === 0) return 'malformed';
  if (Object.hasOwn(v, 'error') && v.error) return 'malformed';
  if (Object.hasOwn(v, 'cached') && v.cached !== undefined) {
    if (v.cached === true) return 'hit';
    if (v.cached === false) return 'miss';
    return 'malformed';
  }
  if (Object.hasOwn(v, 'size') && v.size !== undefined) {
    if (typeof v.size !== 'number' || !Number.isFinite(v.size) || v.size < 0) return 'malformed';
  }
  if (Object.hasOwn(v, 'files') && v.files !== undefined && !Array.isArray(v.files)) return 'malformed';
  let hasMatchingHash = false;
  if (Object.hasOwn(v, 'hash') && v.hash !== undefined) {
    const parsedHash = typeof v.hash === 'string' ? extractInfoHash(v.hash) : '';
    if (!parsedHash || (expectedHash && parsedHash !== expectedHash)) return 'malformed';
    hasMatchingHash = true;
  }
  const hasName = typeof v.name === 'string' && v.name.trim().length > 0;
  const hasSize = typeof v.size === 'number' && Number.isFinite(v.size) && v.size > 0;
  const hasFiles = Array.isArray(v.files) && v.files.length > 0;
  if (hasName || hasSize || hasFiles) return 'hit';
  // In TorBox's array format (`format=list`), only cached entries appear in `data[]` and may carry
  // `{ hash }` without extra metadata (as long as `size` wasn't explicitly 0 or `files` empty).
  if (inArray && hasMatchingHash && !Object.hasOwn(v, 'size') && !Object.hasOwn(v, 'files')) return 'hit';
  // In `format=object` maps (or zero-size/empty-file entries), require positive payload metadata.
  return 'malformed';
}

async function checkTorBoxCached(provider, hashes, { httpFn = httpJson, signal = null, timeoutMs = 1800 } = {}) {
  const clean = [...new Set((hashes || []).map(extractInfoHash).filter(Boolean))].slice(0, 120);
  const cached = new Set();
  const checkedHashes = new Set();
  if (!clean.length) { cached._checkedHashes = checkedHashes; return cached; }
  const base = (provider.apiBase || DEFAULT_ENDPOINTS.torbox).replace(/\/+$/, '');
  const batches = [];
  for (let i = 0; i < clean.length; i += 60) batches.push(clean.slice(i, i + 60));
  await Promise.all(batches.map(async (batch) => {
    try {
      const r = await httpFn(`${base}/torrents/checkcached?hash=${encodeURIComponent(batch.join(','))}&format=object`, {
        headers: { Authorization: `Bearer ${provider.apiKey}` },
        timeoutMs,
        signal,
      });
      if (r.status >= 200 && r.status < 300 && r.json && r.json.success === true && r.json.data != null) {
        const data = r.json.data;
        const batchSet = new Set(batch);
        if (Array.isArray(data)) {
          let validArray = true;
          const arrayHits = [];
          for (const item of data) {
            if (typeof item === 'string') {
              const h = extractInfoHash(item);
              if (!h || !batchSet.has(h)) { validArray = false; break; }
              arrayHits.push(h);
            } else if (item && typeof item === 'object' && !Array.isArray(item)) {
              const h = extractInfoHash(item.hash);
              if (!h || !batchSet.has(h)) { validArray = false; break; }
              const verdict = classifyTorBoxCacheEntry(item, h, { inArray: true });
              if (verdict === 'malformed') { validArray = false; break; }
              if (verdict === 'hit') arrayHits.push(h);
            } else {
              validArray = false;
              break;
            }
          }
          if (validArray) {
            for (const h of batch) checkedHashes.add(h);
            for (const h of arrayHits) cached.add(h);
          }
        } else if (typeof data === 'object') {
          const entries = Object.entries(data);
          // Reject malformed error objects like `{ error: "bad" }` whose keys are not requested infohashes
          // and malformed values like `"false"`, `null`, `0`, `"unknown"`, `{ size: null }`, or `{}` (6th Audit #18 + 7th Audit #11).
          const keysValid = entries.every(([k]) => batchSet.has(String(k).toLowerCase()));
          if (keysValid) {
            let malformed = false;
            const objHits = [];
            for (const [k, v] of entries) {
              const h = String(k).toLowerCase();
              if (v === true) {
                objHits.push(h);
              } else if (v === false) {
                // explicit miss
              } else {
                const verdict = classifyTorBoxCacheEntry(v, h);
                if (verdict === 'hit') objHits.push(h);
                else if (verdict === 'malformed') { malformed = true; break; }
              }
            }
            if (!malformed) {
              // TorBox `format=object` returns a sparse map of cached hashes; absent hashes in a
              // valid response are confirmed misses across the batch.
              for (const h of batch) checkedHashes.add(h);
              for (const h of objHits) cached.add(h);
            }
          }
        }
      }
    } catch {}
  }));
  cached._checkedHashes = checkedHashes;
  return cached;
}

// Legacy TorBox Search API adapter (public search-api.torbox.app was retired by TorBox).
// Only runs when explicitly enabled with a custom searchBase or an injected test httpFn.
async function searchTorBox(provider, params = {}, { httpFn = httpJson, signal = null, timeoutMs = 5500 } = {}) {
  if (!provider || provider.type !== 'torbox' || provider.useSearch === false) return [];
  if (httpFn === httpJson && !provider.searchBase) return [];
  const searchBase = (provider.searchBase || DEFAULT_ENDPOINTS.torboxSearch).replace(/\/+$/, '');
  const imdb = params.imdbid ? (String(params.imdbid).startsWith('tt') ? String(params.imdbid) : `tt${params.imdbid}`) : '';
  const tmdb = params.tmdbId ? String(params.tmdbId).replace(/[^\d]/g, '') : '';
  let url = '';
  if (imdb) {
    const u = new URL(`${searchBase}/torrents/imdb:${encodeURIComponent(imdb)}`);
    u.searchParams.set('check_cache', 'true');
    u.searchParams.set('check_owned', 'true');
    if (params.season != null) u.searchParams.set('season', String(params.season));
    if (params.ep != null) u.searchParams.set('episode', String(params.ep));
    url = u.href;
  } else if (tmdb) {
    const u = new URL(`${searchBase}/torrents/tmdb:${encodeURIComponent(tmdb)}`);
    u.searchParams.set('check_cache', 'true');
    u.searchParams.set('check_owned', 'true');
    if (params.season != null) u.searchParams.set('season', String(params.season));
    if (params.ep != null) u.searchParams.set('episode', String(params.ep));
    url = u.href;
  } else if (params.q) {
    const u = new URL(`${searchBase}/torrents/search/${encodeURIComponent(String(params.q).trim())}`);
    u.searchParams.set('check_cache', 'true');
    url = u.href;
  } else {
    return [];
  }
  const r = await httpFn(url, {
    headers: { Authorization: `Bearer ${provider.apiKey}` },
    timeoutMs,
    signal,
  });
  if (r.status < 200 || r.status >= 300 || !r.json || r.json.success === false) {
    const detail = (r.json && (r.json.detail || r.json.error)) || (r.text ? r.text.slice(0, 120) : '');
    throw new Error(`TorBox search HTTP ${r.status}${detail ? `: ${detail}` : ''}`);
  }
  const rows = Array.isArray(r.json.data)
    ? r.json.data
    : ((r.json.data && Array.isArray(r.json.data.torrents)) ? r.json.data.torrents : []);
  const out = [];
  for (const row of rows) {
    const title = stripSubjectWrapper(row.raw_title || row.title || row.name || '');
    const hash = extractInfoHash(row.hash || row.magnet || '');
    if (!title || !hash) continue;
    out.push({
      name: title,
      sizeBytes: Number(row.size) || 0,
      nzbUrl: `debrid://torbox/${hash}`,
      indexer: provider.name || 'TorBox',
      sourceKind: 'debrid',
      debridHint: 'torbox',
      infoHash: hash,
      magnetUrl: row.magnet || buildMagnet(hash, title),
      cached: isStrictTrue(row.cached) || isStrictTrue(row.owned),
      seeders: Number(row.last_known_seeders || row.seeders || 0) || 0,
    });
  }
  return out;
}

async function resolveTorBox(provider, { infoHash, magnet, name = '', wantedEpisode = null, waitMs = 4500, audiobook = false, wantedFileName = '', wantedFileIdx = null, wantedTitle = '', wantedYear = null }, { httpFn = httpJson, signal = null, validateUrl = null } = {}) {
  const base = (provider.apiBase || DEFAULT_ENDPOINTS.torbox).replace(/\/+$/, '');
  const authHdr = { Authorization: `Bearer ${provider.apiKey}` };
  const mag = magnet || buildMagnet(infoHash, name);
  if (!mag) throw new Error('missing magnet or infohash');

  const requestDlFor = async (torrentId, fileId, sig = null) => {
    const u = `${base}/torrents/requestdl?token=${encodeURIComponent(provider.apiKey)}&torrent_id=${encodeURIComponent(String(torrentId))}&file_id=${encodeURIComponent(String(fileId))}&zip_link=false`;
    const dl = await httpFn(u, { timeoutMs: 8000, signal: sig });
    if (dl.status < 200 || dl.status >= 300 || !dl.json || !dl.json.data) {
      throw new Error((dl.json && dl.json.detail) || `TorBox requestdl HTTP ${dl.status}`);
    }
    return String(dl.json.data);
  };
  const buildTorBoxResult = (torrentId, files, picked, dlUrl) => {
    const pickedName = String(picked.name.split('/').pop() || name || 'video.mkv');
    const releaseSubs = pickDebridSubtitles(files || [], pickedName, wantedEpisode);
    const readReleaseSub = makeDirectSubReader(releaseSubs, async (sub) => {
      return requestDlFor(torrentId, sub.fileId, null);
    }, { httpFn, validateUrl });
    return {
      url: dlUrl,
      name: pickedName,
      size: Number(picked.size || 0),
      provider: 'torbox',
      refreshUrl: () => requestDlFor(torrentId, picked.id, null),
      releaseSubs,
      readReleaseSub,
    };
  };

  // Zero-clutter fast path: if this hash is already ready in the user's TorBox cloud list
  // (e.g. Continue Watching resume or previously played movie/season pack), call requestdl
  // directly — 1 API call instead of 3 (skips createtorrent + mylist, saving ~500-700ms).
  const cachedCloud = infoHash ? lookupTorBoxCloud(provider, infoHash) : null;
  if (cachedCloud && cachedCloud.id && Array.isArray(cachedCloud.files) && cachedCloud.files.length) {
    const pickedCloud = pickDebridFile(cachedCloud.files, wantedEpisode, { audiobook, wantedFileName, wantedFileIdx, wantedTitle, wantedYear });
    if (pickedCloud) {
      try {
        const dlUrl = await requestDlFor(cachedCloud.id, pickedCloud.id, signal);
        return buildTorBoxResult(cachedCloud.id, cachedCloud.files, pickedCloud, dlUrl);
      } catch (e) {
        if (e && e.code === 'ABORT_ERR') throw e;
        evictDebridCloudMemo(provider, infoHash);
      }
    }
  }

  const startedAt = Date.now();
  let item = null;
  const form = new URLSearchParams({ magnet: mag, seed: '1', allow_zip: 'false' }).toString();
  const add = await httpFn(`${base}/torrents/createtorrent`, {
    method: 'POST',
    headers: { ...authHdr, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form,
    timeoutMs: 8000,
    signal,
  });
  if (add.status < 200 || add.status >= 300 || !add.json || add.json.success === false) {
    throw new Error((add.json && add.json.detail) || `TorBox createtorrent HTTP ${add.status}`);
  }
  const tid = add.json.data && (add.json.data.torrent_id || add.json.data.id);
  if (!tid) throw new Error('TorBox did not return a torrent id');

  const cleanupTorrent = () => httpFn(`${base}/torrents/controltorrent`, {
    method: 'POST',
    headers: { ...authHdr, 'Content-Type': 'application/json' },
    body: { torrent_id: tid, operation: 'delete' },
    timeoutMs: 5000,
  }).catch(() => {});

  try {
    const deadline = Date.now() + Math.max(800, waitMs);
    while (Date.now() < deadline) {
      const r = await httpFn(`${base}/torrents/mylist?id=${encodeURIComponent(String(tid))}&bypass_cache=true`, {
        headers: authHdr,
        timeoutMs: 6000,
        signal,
      });
      if (r.status === 401 || r.status === 403 || r.status === 429) {
        throw new Error((r.json && r.json.detail) || `TorBox HTTP ${r.status}`);
      }
      if (r.status >= 200 && r.status < 300 && r.json && r.json.success !== false && r.json.data != null) {
        const d = Array.isArray(r.json.data) ? r.json.data[0] : r.json.data;
        if (d) {
          item = d;
          if (isStrictTrue(d.download_present) || isStrictTrue(d.download_finished) || /cached|completed|seeding/i.test(String(d.download_state || ''))) {
            break;
          }
        }
      }
      await sleep(250, signal);
    }

    const ready = item && (isStrictTrue(item.download_present) || isStrictTrue(item.download_finished) || /cached|completed|seeding/i.test(String(item.download_state || '')));
    if (!ready) {
      const e = new Error('uncached on TorBox');
      e.uncached = true;
      throw e;
    }

    const picked = pickDebridFile(item.files || [], wantedEpisode, { audiobook, wantedFileName, wantedFileIdx, wantedTitle, wantedYear });
    if (!picked) throw new Error(wantedEpisode ? 'episode file not found in torrent' : 'no playable video file in torrent');

    const dlUrl = await requestDlFor(tid, picked.id, signal);
    if (infoHash && Array.isArray(item.files) && item.files.length) {
      rememberTorBoxCloud(provider, infoHash, tid, item.files);
    }
    return buildTorBoxResult(tid, item.files || [], picked, dlUrl);
  } catch (e) {
    const known = cachedCloud && String(cachedCloud.id) === String(tid);
    if (!item && !known) {
      // Play was stopped before the first status came back: ask once more, so a torrent the
      // account already had is never deleted.
      const r = await httpFn(`${base}/torrents/mylist?id=${encodeURIComponent(String(tid))}&bypass_cache=true`, {
        headers: authHdr,
        timeoutMs: 5000,
      }).catch(() => null);
      const d = r && r.json && r.json.data;
      item = (Array.isArray(d) ? d[0] : d) || null;
    }
    const preowned = known
      || debridWasPreowned(item && item.created_at, startedAt);
    if (!preowned) await cleanupTorrent();
    throw e;
  }
}

// Helper for direct-URL sidecar subtitle fetch (TorBox, Premiumize, Debrid-Link, EasyDebrid, AllDebrid).
// Uses binary fetchDebridBuffer (redirects + SSRF validateUrl + raw non-UTF-8 bytes) for production traffic.
function makeDirectSubReader(releaseSubs, urlById, { httpFn = httpJson, headers = {}, validateUrl = null } = {}) {
  if (!releaseSubs || !releaseSubs.length) return null;
  return async (subId, maxBytes = 5 * 1024 * 1024, { signal = null } = {}) => {
    const sub = releaseSubs.find((s) => String(s.id) === String(subId));
    if (!sub) throw new Error('release subtitle not found');
    const url = typeof urlById === 'function' ? await urlById(sub) : urlById.get(String(sub.fileId));
    if (!url) throw new Error('subtitle URL unavailable');
    if (httpFn === httpJson) {
      return fetchDebridBuffer(String(url), { maxBytes, timeoutMs: 10000, bodyTimeoutMs: 15000, signal, validateUrl, headers });
    }
    const raw = await httpFn(String(url), { headers, timeoutMs: 10000, signal });
    if (raw.status < 200 || raw.status >= 300) throw new Error(`subtitle download HTTP ${raw.status}`);
    const buf = Buffer.isBuffer(raw.buffer) ? raw.buffer : Buffer.from(raw.text || '', 'utf8');
    if (buf.length > maxBytes) throw new Error('subtitle file too large');
    return buf;
  };
}

// ---- AllDebrid Adapter (API v4 / v4.1) ----
function flattenAllDebridFiles(entries, prefix = '', out = []) {
  for (const node of entries || []) {
    if (!node) continue;
    const name = String(node.n || node.filename || '');
    const full = prefix ? `${prefix}/${name}` : name;
    if (Array.isArray(node.e) && node.e.length) {
      flattenAllDebridFiles(node.e, full, out);
    } else if (node.l || node.link) {
      out.push({
        id: out.length + 1,
        path: full,
        bytes: Number(node.s ?? node.size ?? 0),
        link: String(node.l || node.link),
      });
    }
  }
  return out;
}

async function testAllDebrid(provider, { httpFn = httpJson, signal = null } = {}) {
  const base = (provider.apiBase || DEFAULT_ENDPOINTS.alldebrid).replace(/\/+$/, '');
  const r = await httpFn(`${base}/v4/user?agent=triboon`, {
    headers: { Authorization: `Bearer ${provider.apiKey}` },
    timeoutMs: 8000,
    signal,
  });
  if (r.status === 401 || r.status === 403 || (r.json && r.json.status === 'error' && /AUTH/i.test(String(r.json.error && r.json.error.code || '')))) {
    throw new Error('AllDebrid rejected this API key');
  }
  if (r.status < 200 || r.status >= 300 || !r.json || r.json.status !== 'success') {
    throw new Error((r.json && r.json.error && r.json.error.message) || `AllDebrid HTTP ${r.status}`);
  }
  const u = (r.json.data && r.json.data.user) || {};
  return {
    ok: true,
    provider: 'alldebrid',
    username: String(u.username || 'AllDebrid'),
    plan: u.isPremium ? 'Premium' : (u.isTrial ? 'Trial' : 'Free'),
    premium: !!(u.isPremium || u.isTrial),
  };
}

async function resolveAllDebrid(provider, { infoHash, magnet, name = '', wantedEpisode = null, waitMs = 4500, audiobook = false, wantedFileName = '', wantedFileIdx = null, wantedTitle = '', wantedYear = null }, { httpFn = httpJson, signal = null, validateUrl = null } = {}) {
  const base = (provider.apiBase || DEFAULT_ENDPOINTS.alldebrid).replace(/\/+$/, '');
  const authHdr = { Authorization: `Bearer ${provider.apiKey}` };
  const mag = magnet || buildMagnet(infoHash, name);
  if (!mag) throw new Error('missing magnet or infohash');
  const form = (obj) => new URLSearchParams(obj).toString();

  const startedAt = Date.now();
  const up = await httpFn(`${base}/v4/magnet/upload?agent=triboon`, {
    method: 'POST',
    headers: { ...authHdr, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form({ 'magnets[]': mag }),
    timeoutMs: 8000,
    signal,
  });
  const mEntry = up.json && up.json.data && Array.isArray(up.json.data.magnets) ? up.json.data.magnets[0] : null;
  if (up.status < 200 || up.status >= 300 || !up.json || up.json.status !== 'success' || !mEntry || mEntry.error) {
    throw new Error((mEntry && mEntry.error && mEntry.error.message) || (up.json && up.json.error && up.json.error.message) || `AllDebrid upload HTTP ${up.status}`);
  }
  const mid = mEntry.id;
  if (!mid) throw new Error('AllDebrid did not return a magnet id');

  const cleanupMagnet = () => httpFn(`${base}/v4/magnet/delete?agent=triboon`, {
    method: 'POST',
    headers: { ...authHdr, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form({ id: String(mid) }),
    timeoutMs: 5000,
  }).catch(() => {});
  let magnetInfo = null;
  const magnetStatus = (sig) => httpFn(`${base}/v4.1/magnet/status?agent=triboon`, {
    method: 'POST',
    headers: { ...authHdr, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form({ id: String(mid) }),
    timeoutMs: 6000,
    signal: sig,
  });
  const magnetOf = (r) => {
    const m = r && r.json && r.json.data && r.json.data.magnets;
    return (Array.isArray(m) ? m[0] : m) || null;
  };

  try {
    const deadline = Date.now() + Math.max(1500, waitMs);
    let ready = isStrictTrue(mEntry.ready);
    while (!ready && Date.now() < deadline) {
      const st = await magnetStatus(signal);
      if (st.status === 401 || st.status === 403 || st.status === 429) {
        throw new Error((st.json && st.json.error && st.json.error.message) || `AllDebrid HTTP ${st.status}`);
      }
      const item = magnetOf(st);
      if (item) magnetInfo = item;
      if (item && Number(item.statusCode) === 4) { ready = true; break; }
      if (item && Number(item.statusCode) >= 5) throw new Error(`AllDebrid magnet ${item.status || 'failed'}`);
      await sleep(350, signal);
    }
    if (!ready) {
      const e = new Error('uncached on AllDebrid');
      e.uncached = true;
      throw e;
    }

    const fr = await httpFn(`${base}/v4/magnet/files?agent=triboon`, {
      method: 'POST',
      headers: { ...authHdr, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form({ 'id[]': String(mid) }),
      timeoutMs: 8000,
      signal,
    });
    const mFiles = fr.json && fr.json.data && Array.isArray(fr.json.data.magnets) ? fr.json.data.magnets[0] : null;
    const flat = flattenAllDebridFiles(mFiles && mFiles.files ? mFiles.files : []);
    const picked = pickDebridFile(flat, wantedEpisode, { audiobook, wantedFileName, wantedFileIdx, wantedTitle, wantedYear });
    if (!picked || !picked.raw || !picked.raw.link) {
      throw new Error(wantedEpisode ? 'episode file not found in torrent' : 'no playable video file in torrent');
    }

    const unlockLink = async (hostLink, sig = null) => {
      const u = await httpFn(`${base}/v4/link/unlock?agent=triboon`, {
        method: 'POST',
        headers: { ...authHdr, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form({ link: hostLink }),
        timeoutMs: 8000,
        signal: sig,
      });
      if (u.status < 200 || u.status >= 300 || !u.json || u.json.status !== 'success' || !u.json.data || !u.json.data.link) {
        throw new Error((u.json && u.json.error && u.json.error.message) || `AllDebrid unlock HTTP ${u.status}`);
      }
      return u.json.data;
    };
    const unlocked = await unlockLink(picked.raw.link, signal);
    const pickedName = String(unlocked.filename || picked.name.split('/').pop() || name || 'video.mkv');
    const releaseSubs = pickDebridSubtitles(flat, pickedName, wantedEpisode);
    const linkById = new Map(flat.map((f) => [String(f.id), f.link]));
    const readReleaseSub = makeDirectSubReader(releaseSubs, async (sub) => {
      const hl = linkById.get(String(sub.fileId));
      if (!hl) return '';
      const un = await unlockLink(hl, null);
      return un && un.link ? String(un.link) : '';
    }, { httpFn, validateUrl });

    return {
      url: String(unlocked.link),
      name: pickedName,
      size: Number(unlocked.filesize || picked.size || 0),
      provider: 'alldebrid',
      refreshUrl: async () => {
        const fresh = await unlockLink(picked.raw.link, null);
        return fresh && fresh.link ? String(fresh.link) : '';
      },
      releaseSubs,
      readReleaseSub,
    };
  } catch (e) {
    // An already-ready magnet skipped the status poll, so its upload date is read here.
    if (!magnetInfo) magnetInfo = magnetOf(await magnetStatus(null).catch(() => null));
    if (!debridWasPreowned(magnetInfo && magnetInfo.uploadDate, startedAt)) await cleanupMagnet();
    throw e;
  }
}

// ---- Premiumize Adapter (instant cache check + 1-call DirectDL) ----
async function testPremiumize(provider, { httpFn = httpJson, signal = null } = {}) {
  const base = (provider.apiBase || DEFAULT_ENDPOINTS.premiumize).replace(/\/+$/, '');
  const r = await httpFn(`${base}/account/info`, {
    headers: { Authorization: `Bearer ${provider.apiKey}` },
    timeoutMs: 8000,
    signal,
  });
  if (r.status === 401 || r.status === 403 || (r.json && r.json.status === 'error' && /auth|key/i.test(String(r.json.message || '')))) {
    throw new Error('Premiumize rejected this API key');
  }
  if (r.status < 200 || r.status >= 300 || !r.json || r.json.status !== 'success') {
    throw new Error((r.json && r.json.message) || `Premiumize HTTP ${r.status}`);
  }
  const until = Number(r.json.premium_until || 0);
  const days = until > Date.now() / 1000 ? Math.floor((until - Date.now() / 1000) / 86400) : 0;
  return {
    ok: true,
    provider: 'premiumize',
    username: String(r.json.customer_id || 'Premiumize'),
    plan: days > 0 ? `Premium (${days}d left)` : 'Free',
    premium: days > 0,
  };
}

async function checkPremiumizeCached(provider, hashes, { httpFn = httpJson, signal = null, timeoutMs = 1500 } = {}) {
  const clean = [...new Set((hashes || []).map(extractInfoHash).filter(Boolean))];
  const cached = new Set();
  const checkedHashes = new Set();
  if (!clean.length) { cached._checkedHashes = checkedHashes; return cached; }
  const base = (provider.apiBase || DEFAULT_ENDPOINTS.premiumize).replace(/\/+$/, '');
  const batches = [];
  for (let i = 0; i < clean.length; i += 60) batches.push(clean.slice(i, i + 60));
  await Promise.all(batches.map(async (batch) => {
    try {
      const qs = batch.map((h) => `items[]=${encodeURIComponent(h)}`).join('&');
      const r = await httpFn(`${base}/cache/check?${qs}`, {
        headers: { Authorization: `Bearer ${provider.apiKey}` },
        timeoutMs,
        signal,
      });
      if (r.status >= 200 && r.status < 300 && r.json && r.json.status === 'success'
          && Array.isArray(r.json.response) && r.json.response.length === batch.length) {
        r.json.response.forEach((ok, idx) => {
          if (typeof ok !== 'boolean' || !batch[idx]) return;
          checkedHashes.add(batch[idx]);
          if (ok === true) cached.add(batch[idx]);
        });
      }
    } catch {}
  }));
  cached._checkedHashes = checkedHashes;
  return cached;
}

async function resolvePremiumize(provider, { infoHash, magnet, name = '', wantedEpisode = null, audiobook = false, wantedFileName = '', wantedFileIdx = null, wantedTitle = '', wantedYear = null }, { httpFn = httpJson, signal = null, validateUrl = null } = {}) {
  const base = (provider.apiBase || DEFAULT_ENDPOINTS.premiumize).replace(/\/+$/, '');
  const authHdr = { Authorization: `Bearer ${provider.apiKey}` };
  const mag = magnet || buildMagnet(infoHash, name);
  if (!mag) throw new Error('missing magnet or infohash');
  const form = new URLSearchParams({ src: mag }).toString();

  const callDirectDl = async (sig = null) => {
    const r = await httpFn(`${base}/transfer/directdl`, {
      method: 'POST',
      headers: { ...authHdr, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form,
      timeoutMs: 10000,
      signal: sig,
    });
    if (r.status < 200 || r.status >= 300 || !r.json || r.json.status !== 'success') {
      const msg = String((r.json && r.json.message) || `Premiumize HTTP ${r.status}`);
      const e = new Error(msg);
      if (/not cached|cache|torrent|queue|download/i.test(msg)) e.uncached = true;
      throw e;
    }
    return r.json;
  };

  const data = await callDirectDl(signal);
  const content = Array.isArray(data.content) ? data.content : [];
  if (!content.length && data.location) {
    return {
      url: String(data.location),
      name: String(data.filename || name || 'video.mkv'),
      size: Number(data.filesize || 0),
      provider: 'premiumize',
      refreshUrl: async () => {
        const fresh = await callDirectDl(null);
        return fresh && fresh.location ? String(fresh.location) : '';
      },
      releaseSubs: [],
      readReleaseSub: null,
    };
  }
  const files = content.map((f, idx) => ({
    id: idx + 1,
    path: String(f.path || f.name || ''),
    bytes: Number(f.size || 0),
    link: String(f.link || f.stream_link || ''),
  }));
  const picked = pickDebridFile(files, wantedEpisode, { audiobook, wantedFileName, wantedFileIdx, wantedTitle, wantedYear });
  if (!picked || !picked.raw || !picked.raw.link) {
    const e = new Error(files.length ? (wantedEpisode ? 'episode file not found in torrent' : 'no playable video file in torrent') : 'uncached on Premiumize');
    if (!files.length) e.uncached = true;
    throw e;
  }
  const pickedName = String(picked.name.split('/').pop() || name || 'video.mkv');
  const releaseSubs = pickDebridSubtitles(files, pickedName, wantedEpisode);
  const urlMap = new Map(files.map((f) => [String(f.id), f.link]));
  const readReleaseSub = makeDirectSubReader(releaseSubs, urlMap, { httpFn, validateUrl });
  return {
    url: picked.raw.link,
    name: pickedName,
    size: Number(picked.size || 0),
    provider: 'premiumize',
    refreshUrl: async () => {
      const fresh = await callDirectDl(null);
      const freshFiles = (Array.isArray(fresh.content) ? fresh.content : []).map((f, idx) => ({
        id: idx + 1, path: String(f.path || f.name || ''), bytes: Number(f.size || 0), link: String(f.link || f.stream_link || ''),
      }));
      const re = pickDebridFile(freshFiles, wantedEpisode, { audiobook, wantedFileName, wantedFileIdx, wantedTitle, wantedYear });
      return re && re.raw && re.raw.link ? String(re.raw.link) : '';
    },
    releaseSubs,
    readReleaseSub,
  };
}

// ---- Debrid-Link Adapter (API v2) ----
async function testDebridLink(provider, { httpFn = httpJson, signal = null } = {}) {
  const base = (provider.apiBase || DEFAULT_ENDPOINTS.debridlink).replace(/\/+$/, '');
  const r = await httpFn(`${base}/account/infos`, {
    headers: { Authorization: `Bearer ${provider.apiKey}` },
    timeoutMs: 8000,
    signal,
  });
  if (r.status === 401 || r.status === 403) throw new Error('Debrid-Link rejected this API key');
  if (r.status < 200 || r.status >= 300 || !r.json || r.json.success === false) {
    throw new Error((r.json && r.json.error) || `Debrid-Link HTTP ${r.status}`);
  }
  const u = r.json.value || {};
  const days = Number(u.premiumLeft) > 0 ? Math.floor(Number(u.premiumLeft) / 86400) : 0;
  return {
    ok: true,
    provider: 'debridlink',
    username: String(u.username || u.email || 'Debrid-Link'),
    plan: days > 0 ? `Premium (${days}d left)` : (Number(u.accountType) > 0 ? 'Premium' : 'Free'),
    premium: days > 0 || Number(u.accountType) > 0,
  };
}

async function resolveDebridLink(provider, { infoHash, magnet, name = '', wantedEpisode = null, waitMs = 4500, audiobook = false, wantedFileName = '', wantedFileIdx = null, wantedTitle = '', wantedYear = null }, { httpFn = httpJson, signal = null, validateUrl = null } = {}) {
  const base = (provider.apiBase || DEFAULT_ENDPOINTS.debridlink).replace(/\/+$/, '');
  const authHdr = { Authorization: `Bearer ${provider.apiKey}` };
  const mag = magnet || buildMagnet(infoHash, name);
  if (!mag) throw new Error('missing magnet or infohash');

  const startedAt = Date.now();
  const add = await httpFn(`${base}/seedbox/add`, {
    method: 'POST',
    headers: authHdr,
    body: { url: mag, async: true },
    timeoutMs: 8000,
    signal,
  });
  if (add.status < 200 || add.status >= 300 || !add.json || add.json.success === false || String(add.json.success || '').toLowerCase() === 'false' || !add.json.value) {
    throw new Error((add.json && add.json.error) || `Debrid-Link add HTTP ${add.status}`);
  }
  let item = add.json.value;
  const tid = item.id;
  if (!tid) throw new Error('Debrid-Link did not return a torrent id');

  const cleanupTorrent = () => httpFn(`${base}/seedbox/${encodeURIComponent(String(tid))}/remove`, {
    method: 'DELETE',
    headers: authHdr,
    timeoutMs: 5000,
  }).catch(() => {});

  try {
    const deadline = Date.now() + Math.max(1500, waitMs);
    while (!(Number(item.downloadPercent) >= 100 || item.files && item.files.some((f) => Number(f.downloadPercent) >= 100 && f.downloadUrl)) && Date.now() < deadline) {
      const r = await httpFn(`${base}/seedbox/list?ids=${encodeURIComponent(String(tid))}`, {
        headers: authHdr,
        timeoutMs: 6000,
        signal,
      });
      if (r.status === 401 || r.status === 403 || r.status === 429) {
        throw new Error((r.json && r.json.error) || `Debrid-Link HTTP ${r.status}`);
      }
      const val = r.json && r.json.value;
      const found = Array.isArray(val) ? val[0] : val;
      if (found) item = found;
      if (Number(item.downloadPercent) >= 100) break;
      await sleep(350, signal);
    }
    const files = (Array.isArray(item.files) ? item.files : []).map((f, idx) => ({
      id: f.id != null ? f.id : idx + 1,
      path: String(f.name || f.path || ''),
      bytes: Number(f.size || 0),
      link: String(f.downloadUrl || ''),
      ready: Number(item.downloadPercent) >= 100 || Number(f.downloadPercent) >= 100,
    }));
    const picked = pickDebridFile(files, wantedEpisode, { audiobook, wantedFileName, wantedFileIdx, wantedTitle, wantedYear });
    if (!picked || !picked.raw || !picked.raw.link || !picked.raw.ready) {
      const e = new Error('uncached on Debrid-Link');
      e.uncached = true;
      throw e;
    }
    const pickedName = String(picked.name.split('/').pop() || name || 'video.mkv');
    const releaseSubs = pickDebridSubtitles(files, pickedName, wantedEpisode);
    const urlMap = new Map(files.map((f) => [String(f.id), f.link]));
    const readReleaseSub = makeDirectSubReader(releaseSubs, urlMap, { httpFn, validateUrl });
    return {
      url: picked.raw.link,
      name: pickedName,
      size: Number(picked.size || 0),
      provider: 'debridlink',
      refreshUrl: async () => {
        const r = await httpFn(`${base}/seedbox/list?ids=${encodeURIComponent(String(tid))}`, { headers: authHdr, timeoutMs: 8000 });
        const val = r.json && r.json.value;
        const found = Array.isArray(val) ? val[0] : val;
        const match = found && Array.isArray(found.files) ? found.files.find((f) => String(f.id) === String(picked.id)) : null;
        return match && match.downloadUrl ? String(match.downloadUrl) : '';
      },
      releaseSubs,
      readReleaseSub,
    };
  } catch (e) {
    if (!debridWasPreowned(item && item.created, startedAt)) await cleanupTorrent();
    throw e;
  }
}

// ---- EasyDebrid Adapter (API v1) ----
async function testEasyDebrid(provider, { httpFn = httpJson, signal = null } = {}) {
  const base = (provider.apiBase || DEFAULT_ENDPOINTS.easydebrid).replace(/\/+$/, '');
  const r = await httpFn(`${base}/user/details`, {
    headers: { Authorization: `Bearer ${provider.apiKey}` },
    timeoutMs: 8000,
    signal,
  });
  if (r.status === 401 || r.status === 403) throw new Error('EasyDebrid rejected this API key');
  if (r.status < 200 || r.status >= 300 || !r.json) {
    throw new Error((r.json && r.json.error) || `EasyDebrid HTTP ${r.status}`);
  }
  const u = r.json;
  const until = Number(u.paid_until || 0);
  const days = until > Date.now() / 1000 ? Math.floor((until - Date.now() / 1000) / 86400) : 0;
  return {
    ok: true,
    provider: 'easydebrid',
    username: String(u.id || u.username || 'EasyDebrid'),
    plan: days > 0 ? `Premium (${days}d left)` : 'Active',
    premium: days > 0 || !u.paid_until,
  };
}

async function checkEasyDebridCached(provider, hashes, { httpFn = httpJson, signal = null, timeoutMs = 1500 } = {}) {
  const clean = [...new Set((hashes || []).map(extractInfoHash).filter(Boolean))];
  const cached = new Set();
  const checkedHashes = new Set();
  if (!clean.length) { cached._checkedHashes = checkedHashes; return cached; }
  const base = (provider.apiBase || DEFAULT_ENDPOINTS.easydebrid).replace(/\/+$/, '');
  const batches = [];
  for (let i = 0; i < clean.length; i += 60) batches.push(clean.slice(i, i + 60));
  await Promise.all(batches.map(async (batch) => {
    try {
      const r = await httpFn(`${base}/link/lookup`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${provider.apiKey}` },
        body: { urls: batch.map((h) => `magnet:?xt=urn:btih:${h}`) },
        timeoutMs,
        signal,
      });
      if (r.status >= 200 && r.status < 300 && r.json && !r.json.error && Array.isArray(r.json.cached) && r.json.cached.length === batch.length) {
        r.json.cached.forEach((ok, idx) => {
          if (typeof ok !== 'boolean' || !batch[idx]) return;
          checkedHashes.add(batch[idx]);
          if (ok === true) cached.add(batch[idx]);
        });
      }
    } catch {}
  }));
  cached._checkedHashes = checkedHashes;
  return cached;
}

async function resolveEasyDebrid(provider, { infoHash, magnet, name = '', wantedEpisode = null, audiobook = false, wantedFileName = '', wantedFileIdx = null, wantedTitle = '', wantedYear = null }, { httpFn = httpJson, signal = null, validateUrl = null } = {}) {
  const base = (provider.apiBase || DEFAULT_ENDPOINTS.easydebrid).replace(/\/+$/, '');
  const authHdr = { Authorization: `Bearer ${provider.apiKey}` };
  const mag = magnet || buildMagnet(infoHash, name);
  if (!mag) throw new Error('missing magnet or infohash');

  const generate = async (sig = null) => {
    const r = await httpFn(`${base}/link/generate`, {
      method: 'POST',
      headers: authHdr,
      body: { url: mag },
      timeoutMs: 10000,
      signal: sig,
    });
    if (r.status < 200 || r.status >= 300 || !r.json) {
      const msg = String((r.json && r.json.error) || `EasyDebrid HTTP ${r.status}`);
      const e = new Error(msg);
      if (/not cached|unavailable|404/i.test(msg) || r.status === 404) e.uncached = true;
      throw e;
    }
    return r.json;
  };
  const data = await generate(signal);
  const rawFiles = Array.isArray(data.files) ? data.files : [];
  const files = rawFiles.map((f, idx) => ({
    id: idx + 1,
    path: String((Array.isArray(f.directory) && f.directory.length ? `${f.directory.join('/')}/` : '') + (f.filename || f.name || '')),
    bytes: Number(f.size || 0),
    link: String(f.url || ''),
  }));
  const picked = pickDebridFile(files, wantedEpisode, { audiobook, wantedFileName, wantedFileIdx, wantedTitle, wantedYear });
  if (!picked || !picked.raw || !picked.raw.link) {
    const e = new Error(files.length ? (wantedEpisode ? 'episode file not found in torrent' : 'no playable video file in torrent') : 'uncached on EasyDebrid');
    if (!files.length) e.uncached = true;
    throw e;
  }
  const pickedName = String(picked.name.split('/').pop() || name || 'video.mkv');
  const releaseSubs = pickDebridSubtitles(files, pickedName, wantedEpisode);
  const urlMap = new Map(files.map((f) => [String(f.id), f.link]));
  const readReleaseSub = makeDirectSubReader(releaseSubs, urlMap, { httpFn, validateUrl });
  return {
    url: picked.raw.link,
    name: pickedName,
    size: Number(picked.size || 0),
    provider: 'easydebrid',
    refreshUrl: async () => {
      const fresh = await generate(null);
      const ff = (Array.isArray(fresh.files) ? fresh.files : []).map((f, idx) => ({
        id: idx + 1,
        path: String((Array.isArray(f.directory) && f.directory.length ? `${f.directory.join('/')}/` : '') + (f.filename || f.name || '')),
        bytes: Number(f.size || 0),
        link: String(f.url || ''),
      }));
      const re = pickDebridFile(ff, wantedEpisode, { audiobook, wantedFileName, wantedFileIdx, wantedTitle, wantedYear });
      return re && re.raw && re.raw.link ? String(re.raw.link) : '';
    },
    releaseSubs,
    readReleaseSub,
  };
}

// Unified fast instant-cache check across all enabled providers that support cache lookup
// (TorBox, Premiumize, EasyDebrid). Runs in parallel and returns a Set of cached hashes.
async function checkProviderCachedMemoized(p, rawHashes, opts = {}) {
  const fetcher = p.type === 'torbox' ? checkTorBoxCached
    : p.type === 'premiumize' ? checkPremiumizeCached
    : p.type === 'easydebrid' ? checkEasyDebridCached
    : null;
  if (!fetcher) return new Set();
  const norm = [...new Set((rawHashes || []).map(extractInfoHash).filter(Boolean))];
  if (!norm.length) return new Set();
  const provKey = cloudCacheKey(p);
  const now = Date.now();
  const hits = new Set();
  const missing = [];
  const verifiedChecked = new Set();
  if (!opts.noCache) {
    for (const h of norm) {
      const m = cacheCheckMemo.get(`${provKey}|${h}`);
      const ttl = m && m.cached ? CACHE_CHECK_TTL_MS : CACHE_CHECK_MISS_TTL_MS;
      if (m && now - m.at < ttl) {
        verifiedChecked.add(h);
        if (m.cached) hits.add(h);
      } else {
        missing.push(h);
      }
    }
  } else {
    missing.push(...norm);
  }
  if (!missing.length) { hits._checkedHashes = verifiedChecked; return hits; }
  const checkedBatch = missing.slice(0, 120);
  const flightKey = `${provKey}|${checkedBatch.slice().sort().join(',')}`;
  const shareable = !opts.noCache;
  let inflight = shareable ? cacheCheckInflight.get(flightKey) : null;
  if (!inflight) {
    const fetchOpts = shareable ? { ...opts, signal: null } : opts;
    inflight = Promise.resolve().then(() => fetcher(p, checkedBatch, fetchOpts)).then((found) => {
      const doneAt = Date.now();
      const fset = found instanceof Set ? found : new Set();
      // Only memoize negative misses for hashes whose provider batch genuinely returned 2xx + valid
      // payload — never poison cacheCheckMemo on transient timeouts / 429 / 5xx!
      const okChecked = fset._checkedHashes instanceof Set ? fset._checkedHashes : new Set();
      if (shareable) {
        for (const h of okChecked) {
          cacheCheckMemo.set(`${provKey}|${h}`, { cached: fset.has(h), at: doneAt });
        }
        while (cacheCheckMemo.size > CACHE_CHECK_MAX_ENTRIES) {
          const oldest = cacheCheckMemo.keys().next().value;
          if (oldest === undefined) break;
          cacheCheckMemo.delete(oldest);
        }
      }
      fset._checkedHashes = okChecked;
      return fset;
    }).finally(() => {
      if (cacheCheckInflight.get(flightKey) === inflight) cacheCheckInflight.delete(flightKey);
    });
    if (shareable) cacheCheckInflight.set(flightKey, inflight);
  }
  const found = await inflight;
  for (const h of found) hits.add(h);
  if (found && found._checkedHashes instanceof Set) {
    for (const h of found._checkedHashes) verifiedChecked.add(h);
  }
  hits._checkedHashes = verifiedChecked;
  return hits;
}

async function checkDebridCachedDetailed(providers, hashes, opts = {}) {
  const enabled = normalizeDebridProviders(providers).filter((p) => p.enabled !== false);
  const cached = new Set();
  const byProvider = new Map();
  const checkedByProvider = new Map();
  const checkedTypes = new Set();
  if (!enabled.length || !hashes || !hashes.length) return { cached, byProvider, checkedByProvider, checkedTypes };
  const tasks = [];
  for (const p of enabled) {
    if (p.type === 'torbox' || p.type === 'premiumize' || p.type === 'easydebrid') {
      tasks.push(checkProviderCachedMemoized(p, hashes, opts).then((s) => [p.type, s]));
    }
  }
  if (!tasks.length) return { cached, byProvider, checkedByProvider, checkedTypes };
  const results = await Promise.all(tasks);
  for (const [type, set] of results) {
    const prev = byProvider.get(type) || new Set();
    for (const h of set) { prev.add(h); cached.add(h); }
    byProvider.set(type, prev);
    const checked = set && set._checkedHashes instanceof Set ? set._checkedHashes : new Set();
    if (!checkedByProvider.has(type)) {
      checkedByProvider.set(type, new Set(checked));
    } else {
      // Multiple accounts of the same provider type: a hash is only confirmed checked for this type
      // if EVERY enabled account of this type successfully returned a verdict for it.
      const prevChecked = checkedByProvider.get(type);
      for (const h of [...prevChecked]) {
        if (!checked.has(h)) prevChecked.delete(h);
      }
    }
  }
  for (const [type, set] of checkedByProvider.entries()) {
    if (set.size > 0) checkedTypes.add(type);
    else checkedByProvider.delete(type);
  }
  return { cached, byProvider, checkedByProvider, checkedTypes };
}

async function checkDebridCached(providers, hashes, opts = {}) {
  return (await checkDebridCachedDetailed(providers, hashes, opts)).cached;
}

async function testDebridProvider(provider, opts = {}) {
  const type = String(provider && provider.type || '').toLowerCase();
  if (!provider || !provider.apiKey) throw new Error('API key required');
  if (type === 'realdebrid') return testRealDebrid(provider, opts);
  if (type === 'torbox') return testTorBox(provider, opts);
  if (type === 'alldebrid') return testAllDebrid(provider, opts);
  if (type === 'premiumize') return testPremiumize(provider, opts);
  if (type === 'debridlink') return testDebridLink(provider, opts);
  if (type === 'easydebrid') return testEasyDebrid(provider, opts);
  throw new Error(`unsupported debrid provider: ${type || 'unknown'}`);
}

async function resolveTorrentRedirect(torrentUrl, { timeoutMs = 4000, signal = null, validateUrl = null } = {}) {
  if (!torrentUrl || !/^https?:/i.test(torrentUrl)) return '';
  let parsed;
  try { parsed = new URL(torrentUrl); } catch { return ''; }
  let validated = null;
  if (typeof validateUrl === 'function') {
    try { validated = await validateUrl(torrentUrl); } catch { return ''; }
  }
  if (signal && signal.aborted) return '';
  const mod = parsed.protocol === 'https:' ? https : http;
  return new Promise((resolve) => {
    let done = false;
    let onAbort = null;
    const finish = (v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      resolve(v || '');
    };
    const req = mod.request(parsed, {
      method: 'GET',
      headers: { 'User-Agent': USER_AGENT },
      ...(validated && typeof validated.lookup === 'function' ? { lookup: validated.lookup } : {}),
    }, (res) => {
      const loc = res.headers.location ? String(res.headers.location) : '';
      res.resume();
      if (loc && /^magnet:/i.test(loc)) return finish(loc);
      finish('');
    });
    const timer = setTimeout(() => { try { req.destroy(); } catch {} finish(''); }, timeoutMs);
    req.on('error', () => finish(''));
    if (signal) {
      onAbort = () => { try { req.destroy(); } catch {} finish(''); };
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    req.end();
  });
}

async function resolveDebridCandidate(providers, candidate, { wantedEpisode = null, waitMs = 4500, audiobook = false, wantedFileName = '', wantedFileIdx = null, wantedTitle = '', wantedYear = null } = {}, opts = {}) {
  const allowCustomBase = !!(opts && opts.httpFn) || process.env.TRIBOON_ALLOW_LOCAL_DEBRID === '1';
  const enabled = normalizeDebridProviders(providers, { allowCustomBase }).filter((p) => p.enabled !== false);
  if (!enabled.length) throw new Error('no debrid providers configured');
  let hash = extractInfoHash(candidate.infoHash || candidate.magnetUrl || candidate.nzbUrl || '');
  let magnet = candidate.magnetUrl || buildMagnet(hash, candidate.name);
  if (!hash && !magnet && candidate.torrentUrl) {
    const redirected = await resolveTorrentRedirect(candidate.torrentUrl, { signal: opts.signal, validateUrl: opts.validateUrl });
    if (redirected) {
      magnet = redirected;
      hash = extractInfoHash(redirected);
    }
  }
  if (!hash && !magnet) throw new Error('candidate has no magnet or infohash');

  // Order providers smartly:
  // 1. Confirmed-cached providers first (so TorBox runs first when TorBox confirmed a cache hit)
  // 2. Skip providers whose checkcached API ALREADY proved this hash is NOT cached (0ms vs 5s!)
  const checkedSet = candidate._cacheChecked instanceof Set ? candidate._cacheChecked : null;
  const cachedOn = candidate._cachedOn instanceof Set ? candidate._cachedOn : null;
  const eligible = checkedSet
    ? enabled.filter((p) => !checkedSet.has(p.type) || (cachedOn && cachedOn.has(p.type)))
    : enabled;
  if (!eligible.length) {
    const e = new Error('uncached on configured debrid providers');
    e.uncached = true;
    throw e;
  }
  const ordered = [
    ...eligible.filter((p) => (cachedOn && cachedOn.has(p.type)) || (candidate.debridHint && p.type === candidate.debridHint) || (candidate.rememberedProvider && p.type === candidate.rememberedProvider)),
    ...eligible.filter((p) => !((cachedOn && cachedOn.has(p.type)) || (candidate.debridHint && p.type === candidate.debridHint) || (candidate.rememberedProvider && p.type === candidate.rememberedProvider))),
  ];

  const pickHints = {
    wantedEpisode,
    waitMs,
    audiobook,
    wantedFileName: wantedFileName || candidate.fileHint || '',
    wantedFileIdx: Number.isInteger(wantedFileIdx) ? wantedFileIdx : (Number.isInteger(candidate.fileIdx) ? candidate.fileIdx : null),
    wantedTitle: wantedTitle || '',
    wantedYear: wantedYear || null,
  };
  let lastErr = null;
  for (const prov of ordered) {
    try {
      if (prov.type === 'realdebrid') {
        return await resolveRealDebrid(prov, { infoHash: hash, magnet, name: candidate.name, ...pickHints }, opts);
      }
      if (prov.type === 'torbox') {
        return await resolveTorBox(prov, { infoHash: hash, magnet, name: candidate.name, ...pickHints }, opts);
      }
      if (prov.type === 'alldebrid') {
        return await resolveAllDebrid(prov, { infoHash: hash, magnet, name: candidate.name, ...pickHints }, opts);
      }
      if (prov.type === 'premiumize') {
        return await resolvePremiumize(prov, { infoHash: hash, magnet, name: candidate.name, ...pickHints }, opts);
      }
      if (prov.type === 'debridlink') {
        return await resolveDebridLink(prov, { infoHash: hash, magnet, name: candidate.name, ...pickHints }, opts);
      }
      if (prov.type === 'easydebrid') {
        return await resolveEasyDebrid(prov, { infoHash: hash, magnet, name: candidate.name, ...pickHints }, opts);
      }
    } catch (e) {
      if (e && e.code === 'ABORT_ERR') throw e;
      lastErr = e;
    }
  }
  throw lastErr || new Error('debrid resolve failed');
}

// ---- Lightweight, bounded Debrid cloud lookup (user's own already-ready cloud torrents) ----
const CLOUD_CACHE_TTL_MS = 60 * 1000;
const CLOUD_MEMO_TTL_MS = 5 * 60 * 1000;
const CLOUD_MEMO_MAX_ENTRIES = 200;
const cloudListCache = new Map();
const torboxReadyCache = new Map();   // `${provKey}|${hash}` -> { id, files, at }
const rdCloudIdCache = new Map();     // `${provKey}|${hash}` -> { id, at }
const CACHE_CHECK_TTL_MS = 120 * 1000;
const CACHE_CHECK_MISS_TTL_MS = 15 * 1000;
const CACHE_CHECK_MAX_ENTRIES = 6000;
const cacheCheckMemo = new Map();     // `${provKey}|${hash}` -> { cached: bool, at: number }
const cacheCheckInflight = new Map(); // `${provKey}|${sortedHashes}` -> Promise<Set<string>>

function clearDebridCloudCache() {
  cloudListCache.clear();
  torboxReadyCache.clear();
  rdCloudIdCache.clear();
  cacheCheckMemo.clear();
  cacheCheckInflight.clear();
}

function cloudCacheKey(prov) {
  const crypto = require('crypto');
  const kh = crypto.createHash('sha256').update(String(prov.apiKey || '')).digest('hex').slice(0, 12);
  return `${prov.type}|${prov.apiBase || ''}|${kh}`;
}

function rememberTorBoxCloud(prov, hash, id, files) {
  const h = extractInfoHash(hash);
  if (!prov || !h || !id || !Array.isArray(files) || !files.length) return;
  const k = `${cloudCacheKey(prov)}|${h}`;
  torboxReadyCache.delete(k);
  while (torboxReadyCache.size >= CLOUD_MEMO_MAX_ENTRIES) torboxReadyCache.delete(torboxReadyCache.keys().next().value);
  torboxReadyCache.set(k, { id, files, at: Date.now() });
}

function lookupTorBoxCloud(prov, hash) {
  const h = extractInfoHash(hash);
  if (!prov || !h) return null;
  const pk = cloudCacheKey(prov);
  const now = Date.now();
  const memo = torboxReadyCache.get(`${pk}|${h}`);
  if (memo && (now - memo.at) < CLOUD_MEMO_TTL_MS && memo.id && Array.isArray(memo.files) && memo.files.length) {
    return memo;
  }
  const listHit = cloudListCache.get(pk);
  if (listHit && (now - listHit.at) < CLOUD_CACHE_TTL_MS) {
    const row = listHit.rows.find((r) => r.hash === h && r.ready && r.cloudId && Array.isArray(r.files) && r.files.length);
    if (row) return { id: row.cloudId, files: row.files, at: listHit.at };
  }
  return null;
}

function rememberRealDebridCloudId(prov, hash, id) {
  const h = extractInfoHash(hash);
  if (!prov || !h || !id) return;
  const k = `${cloudCacheKey(prov)}|${h}`;
  rdCloudIdCache.delete(k);
  while (rdCloudIdCache.size >= CLOUD_MEMO_MAX_ENTRIES) rdCloudIdCache.delete(rdCloudIdCache.keys().next().value);
  rdCloudIdCache.set(k, { id: String(id), at: Date.now() });
}

function lookupRealDebridCloudId(prov, hash) {
  const h = extractInfoHash(hash);
  if (!prov || !h) return '';
  const pk = cloudCacheKey(prov);
  const now = Date.now();
  const memo = rdCloudIdCache.get(`${pk}|${h}`);
  if (memo && (now - memo.at) < CLOUD_MEMO_TTL_MS && memo.id) return memo.id;
  const listHit = cloudListCache.get(pk);
  if (listHit && (now - listHit.at) < CLOUD_CACHE_TTL_MS) {
    const row = listHit.rows.find((r) => r.hash === h && r.cloudId);
    if (row) return String(row.cloudId);
  }
  return '';
}

function evictDebridCloudMemo(prov, hash) {
  const h = extractInfoHash(hash);
  if (!prov || !h) return;
  const pk = cloudCacheKey(prov);
  torboxReadyCache.delete(`${pk}|${h}`);
  rdCloudIdCache.delete(`${pk}|${h}`);
}

// True when pre-mounting this Debrid candidate during /api/prepare will NOT add a new
// speculative torrent to the user's Debrid cloud list (already owned in cloud, or resolved
// via a stateless direct-dl provider like Premiumize / EasyDebrid).
function canWarmDebridWithoutCloudClutter(providers, candidate) {
  if (!candidate || candidate.sourceKind !== 'debrid') return false;
  const enabled = (Array.isArray(providers) ? providers : []).filter((p) => p && p.enabled !== false && p.apiKey);
  if (!enabled.length) return false;
  const h = extractInfoHash(candidate.infoHash || candidate.magnetUrl || candidate.nzbUrl || '');
  if (!h) return false;
  const cachedOn = candidate._cachedOn instanceof Set ? candidate._cachedOn : null;
  for (const prov of enabled) {
    const type = String(prov.type || '').toLowerCase();
    if (type === 'torbox' && lookupTorBoxCloud(prov, h)) return true;
    if (type === 'realdebrid' && lookupRealDebridCloudId(prov, h)) return true;
    if ((type === 'premiumize' || type === 'easydebrid') && (candidate.cached || (cachedOn && cachedOn.has(type)))) {
      return true;
    }
  }
  return false;
}

async function listProviderCloudTorrents(prov, { timeoutMs = 1200, signal = null, httpFn = null } = {}) {
  if (!prov || prov.enabled === false || !prov.apiKey) return [];
  const type = String(prov.type || '').toLowerCase();
  if (!['realdebrid', 'torbox', 'alldebrid', 'debridlink'].includes(type)) return [];
  const key = cloudCacheKey(prov);
  const now = Date.now();
  const hit = cloudListCache.get(key);
  if (hit && (now - hit.at) < CLOUD_CACHE_TTL_MS) return hit.rows;

  const doHttp = httpFn || httpJson;
  const rows = [];
  const label = `${prov.name || debridLabel(type)} Cloud`;
  try {
    if (type === 'realdebrid') {
      const base = (prov.apiBase || DEFAULT_ENDPOINTS.realdebrid).replace(/\/+$/, '');
      const r = await doHttp(`${base}/torrents?limit=100`, {
        headers: { Authorization: `Bearer ${prov.apiKey}` },
        timeoutMs,
        signal,
      });
      if (r.status === 200 && Array.isArray(r.json)) {
        for (const item of r.json) {
          if (!item || String(item.status || '').toLowerCase() !== 'downloaded') continue;
          const h = extractInfoHash(item.hash);
          const name = stripSubjectWrapper(String(item.filename || '').trim());
          if (!h || !name) continue;
          rows.push({ hash: h, name, sizeBytes: Number(item.bytes) || 0, type, label, cloudId: item.id ? String(item.id) : '' });
        }
      }
    } else if (type === 'torbox') {
      const base = (prov.apiBase || DEFAULT_ENDPOINTS.torbox).replace(/\/+$/, '');
      const r = await doHttp(`${base}/torrents/mylist?bypass_cache=false`, {
        headers: { Authorization: `Bearer ${prov.apiKey}` },
        timeoutMs,
        signal,
      });
      const list = (r.json && Array.isArray(r.json.data)) ? r.json.data : [];
      for (const item of list) {
        if (!item || (!isStrictTrue(item.download_present) && !isStrictTrue(item.cached) && !/cached|completed|seeding/i.test(String(item.download_state || '')))) continue;
        const h = extractInfoHash(item.hash);
        const name = stripSubjectWrapper(String(item.name || '').trim());
        if (!h || !name) continue;
        const ready = isStrictTrue(item.download_present) || isStrictTrue(item.download_finished) || /cached|completed|seeding/i.test(String(item.download_state || ''));
        const files = Array.isArray(item.files) && item.files.length ? item.files : null;
        rows.push({ hash: h, name, sizeBytes: Number(item.size) || 0, type, label, cloudId: item.id || null, ready, files });
      }
    } else if (type === 'alldebrid') {
      const base = (prov.apiBase || DEFAULT_ENDPOINTS.alldebrid).replace(/\/+$/, '');
      const r = await doHttp(`${base}/v4/magnet/status?agent=Triboon`, {
        headers: { Authorization: `Bearer ${prov.apiKey}` },
        timeoutMs,
        signal,
      });
      const mags = (r.json && r.json.data && r.json.data.magnets) || [];
      const list = Array.isArray(mags) ? mags : (mags && typeof mags === 'object' ? Object.values(mags) : []);
      for (const item of list) {
        if (!item || (Number(item.statusCode) !== 4 && String(item.status || '').toLowerCase() !== 'ready')) continue;
        const h = extractInfoHash(item.hash);
        const name = stripSubjectWrapper(String(item.filename || '').trim());
        if (!h || !name) continue;
        rows.push({ hash: h, name, sizeBytes: Number(item.size) || 0, type, label });
      }
    } else if (type === 'debridlink') {
      const base = (prov.apiBase || DEFAULT_ENDPOINTS.debridlink).replace(/\/+$/, '');
      const r = await doHttp(`${base}/seedbox/list?perPage=100`, {
        headers: { Authorization: `Bearer ${prov.apiKey}` },
        timeoutMs,
        signal,
      });
      const list = (r.json && Array.isArray(r.json.value)) ? r.json.value : [];
      for (const item of list) {
        if (!item || Number(item.downloadPercent) < 100) continue;
        const h = extractInfoHash(item.hashString || item.hash);
        const name = stripSubjectWrapper(String(item.name || '').trim());
        if (!h || !name) continue;
        rows.push({ hash: h, name, sizeBytes: Number(item.totalSize) || 0, type, label });
      }
    }
  } catch {
    return [];
  }

  cloudListCache.delete(key);
  while (cloudListCache.size >= 32) cloudListCache.delete(cloudListCache.keys().next().value);
  cloudListCache.set(key, { at: Date.now(), rows });
  return rows;
}

async function searchDebridCloud(providers = [], { timeoutMs = 1200, signal = null, httpFn = null } = {}) {
  const list = (Array.isArray(providers) ? providers : []).filter((p) => p && p.enabled !== false && p.apiKey);
  if (!list.length) return [];
  const all = await Promise.all(list.map((p) => listProviderCloudTorrents(p, { timeoutMs, signal, httpFn }).catch(() => [])));
  const out = [];
  const seen = new Set();
  for (const rows of all) {
    for (const row of rows) {
      const k = `${row.type}|${row.hash}`;
      if (seen.has(k)) continue;
      seen.add(k);
      const magnet = buildMagnet(row.hash, row.name);
      out.push({
        name: row.name,
        guid: `cloud:${row.type}:${row.hash}`,
        nzbUrl: magnet,
        magnet,
        infoHash: row.hash,
        sizeBytes: row.sizeBytes || 0,
        seeders: 100,
        peers: 0,
        indexer: row.label,
        sourceKind: 'debrid',
        builtInSource: 'cloud',
        sources: ['cloud'],
        sourceCount: 1,
        cached: true,
        fromCloud: true,
        debridHint: row.type,
        _cachedOn: new Set([row.type]),
      });
    }
  }
  return out;
}

module.exports = {
  SUPPORTED_DEBRID_TYPES,
  DEBRID_LABELS,
  debridLabel,
  normalizeDebridProviders,
  extractInfoHash,
  buildMagnet,
  pickDebridFile,
  pickDebridSubtitles,
  testDebridProvider,
  checkTorBoxCached,
  checkPremiumizeCached,
  checkEasyDebridCached,
  checkDebridCached,
  checkDebridCachedDetailed,
  searchTorBox,
  searchDebridCloud,
  clearDebridCloudCache,
  canWarmDebridWithoutCloudClutter,
  resolveDebridCandidate,
  httpJson,
  fetchDebridBuffer,
};
