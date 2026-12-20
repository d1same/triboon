'use strict';
// Featherweight, zero-dependency in-house Debrid torrent discovery engine + tiny
// season-pack/cached-hash memory. Strictly on-demand (zero background crawling),
// media-type-scoped, with in-memory search caching and automatic Cloudflare / rate-limit
// exponential backoff so a slow or blocked source never delays Play.

const http = require('http');
const https = require('https');
const { extractInfoHash, buildMagnet } = require('./debrid');
const { stripSubjectWrapper } = require('./newznab');

const USER_AGENT = 'Triboon/1.0';
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MB cap per API response
const DEFAULT_SOURCE_TIMEOUT_MS = 2000;
const FAST_QUORUM_GRACE_MS = 350; // Once fast sources deliver healthy hits, give stragglers 350ms then return
const SEARCH_CACHE_TTL_MS = 20 * 60 * 1000; // 20 min in-memory search cache
const SEARCH_CACHE_MAX = 300;
const BACKOFF_STEPS_MS = [2 * 60 * 1000, 10 * 60 * 1000, 30 * 60 * 1000]; // 2m -> 10m -> 30m
const MEMORY_MAX_ENTRIES = 500; // ~40-50 KB JSON cap in ./data

const torrentHttpsAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 15000,
  maxSockets: 16,
  maxFreeSockets: 4,
});
torrentHttpsAgent.on('free', (sock) => {
  if (sock && typeof sock.unref === 'function') sock.unref();
});

const BUILTIN_TORRENT_SOURCES = [
  {
    id: 'torrentio',
    name: 'Torrentio',
    scopeLabel: 'Movies, TV & Anime',
    mediaTypes: ['movie', 'tv', 'anime'],
    defaultUrl: 'https://torrentio.strem.fun/providers=yts,eztv,rarbg,1337x,thepiratebay,torrentgalaxy,magnetdl,nyaasi',
  },
  {
    id: 'knaben',
    name: 'Knaben',
    scopeLabel: 'Movies, TV & Books',
    mediaTypes: ['movie', 'tv', 'audiobook'],
    defaultUrl: 'https://api.knaben.org/v1',
  },
  {
    id: 'torrentscsv',
    name: 'Torrents-CSV',
    scopeLabel: 'Movies, TV & Books',
    mediaTypes: ['movie', 'tv', 'audiobook'],
    defaultUrl: 'https://torrents-csv.com/service/search',
  },
  {
    id: 'apibay',
    name: 'APIBay',
    scopeLabel: 'Movies & TV',
    mediaTypes: ['movie', 'tv'],
    defaultUrl: 'https://apibay.org/q.php',
  },
  {
    id: 'yts',
    name: 'YTS',
    scopeLabel: 'Movies',
    mediaTypes: ['movie'],
    defaultUrl: 'https://movies-api.accel.li/api/v2/list_movies.json',
  },
  {
    id: 'eztv',
    name: 'EZTV',
    scopeLabel: 'TV',
    mediaTypes: ['tv'],
    defaultUrl: 'https://eztvx.to/api/get-torrents',
  },
  {
    id: 'nyaa',
    name: 'Nyaa',
    scopeLabel: 'Anime',
    mediaTypes: ['anime'],
    defaultUrl: 'https://nyaa.si/?page=rss',
  },
];

const SOURCE_BY_ID = new Map(BUILTIN_TORRENT_SOURCES.map((s) => [s.id, s]));

// Per-source runtime health + exponential backoff state
const sourceHealth = new Map();
// In-memory search cache: key -> { at, results }
const searchCache = new Map();
// Single-flight in-progress searches: key -> Promise
const searchInflight = new Map();

function getOrCreateHealth(id) {
  let h = sourceHealth.get(id);
  if (!h) {
    h = {
      strikes: 0,
      cooldownUntil: 0,
      lastOkAt: 0,
      lastErrAt: 0,
      lastError: '',
      lastMs: 0,
      lastHits: 0,
      blockedReason: '',
    };
    sourceHealth.set(id, h);
  }
  return h;
}

function resetBuiltInHealth(id = null) {
  if (id) sourceHealth.delete(id);
  else sourceHealth.clear();
}

function clearBuiltInSearchCache() {
  searchCache.clear();
  searchInflight.clear();
}

function sanitizeSourceUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.length > 256 || /[\u0000-\u001f\u007f\s]/.test(s)) return '';
  let u;
  try { u = new URL(s); } catch { return ''; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
  if (u.username || u.password) return '';
  // Preserve query string for RSS endpoints like nyaa.si/?page=rss, strip trailing bare slash on path-only bases
  return u.href;
}

function validateSourceUrlOrThrow(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const clean = sanitizeSourceUrl(s);
  if (!clean) throw new Error('Mirror URL must be a valid http:// or https:// URL without embedded credentials');
  return clean;
}

function normalizeBuiltInTorrentConfig(raw = null) {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const enabled = obj.enabled !== false;
  const rawSources = obj.sources && typeof obj.sources === 'object' ? obj.sources : {};
  const sources = {};
  for (const def of BUILTIN_TORRENT_SOURCES) {
    const cur = rawSources[def.id] && typeof rawSources[def.id] === 'object' ? rawSources[def.id] : {};
    sources[def.id] = {
      enabled: cur.enabled !== false,
      url: sanitizeSourceUrl(cur.url),
    };
  }
  return { enabled, sources };
}

function builtInSourceStatusSnapshot(id, now = Date.now()) {
  const h = sourceHealth.get(id);
  if (!h) {
    return { state: 'ready', strikes: 0, cooldownRemainingSec: 0, lastMs: 0, lastError: '', lastHits: 0 };
  }
  const remMs = Math.max(0, (h.cooldownUntil || 0) - now);
  const state = remMs > 0 ? (h.strikes >= 2 ? 'blocked' : 'cooling') : 'ready';
  return {
    state,
    strikes: h.strikes || 0,
    cooldownRemainingSec: Math.ceil(remMs / 1000),
    lastMs: h.lastMs || 0,
    lastError: h.lastError || '',
    lastHits: h.lastHits || 0,
    lastOkAt: h.lastOkAt || 0,
  };
}

function getBuiltInTorrentSettings(rawConfig = null, now = Date.now()) {
  const cfg = normalizeBuiltInTorrentConfig(rawConfig);
  return {
    enabled: cfg.enabled,
    sources: BUILTIN_TORRENT_SOURCES.map((def) => {
      const sc = cfg.sources[def.id] || { enabled: true, url: '' };
      return {
        id: def.id,
        name: def.name,
        scopeLabel: def.scopeLabel,
        mediaTypes: [...def.mediaTypes],
        defaultUrl: def.defaultUrl,
        url: sc.url,
        enabled: sc.enabled !== false,
        health: builtInSourceStatusSnapshot(def.id, now),
      };
    }),
  };
}

function hasEnabledBuiltInSource(rawConfig = null) {
  const cfg = normalizeBuiltInTorrentConfig(rawConfig);
  if (!cfg.enabled) return false;
  return BUILTIN_TORRENT_SOURCES.some((def) => cfg.sources[def.id] && cfg.sources[def.id].enabled !== false);
}

// ---- Cloudflare / rate-limit detection & exponential backoff ----
const CHALLENGE_BODY_RE = /(?:just a moment|cf-chl|cf-browser-verification|attention required!?\s*\|\s*cloudflare|ddos-guard|enable javascript and cookies to continue|checking your browser|access denied|ray id)/i;

function detectBlockOrRateLimit(status, bodyText = '', contentType = '', expect = 'json') {
  const code = Number(status) || 0;
  if (code === 429) return 'rate limited (HTTP 429)';
  if (code === 403) return 'blocked (HTTP 403)';
  if (code === 503 || (code >= 520 && code <= 526)) return `upstream challenge/overload (HTTP ${code})`;
  const sample = String(bodyText || '').slice(0, 2048);
  if (CHALLENGE_BODY_RE.test(sample)) return 'Cloudflare/challenge page detected';
  const ct = String(contentType || '').toLowerCase();
  const trimmed = sample.trimStart().toLowerCase();
  if (expect === 'json' && (ct.includes('text/html') || trimmed.startsWith('<!doctype html') || trimmed.startsWith('<html'))) {
    return 'HTML challenge or error page instead of JSON';
  }
  if (expect === 'xml' && (ct.includes('text/html') || trimmed.startsWith('<!doctype html') || trimmed.startsWith('<html'))) {
    return 'HTML challenge or error page instead of RSS';
  }
  return '';
}

function recordSourceSuccess(id, ms, hits, now = Date.now()) {
  const h = getOrCreateHealth(id);
  h.strikes = 0;
  h.cooldownUntil = 0;
  h.lastOkAt = now;
  h.lastError = '';
  h.blockedReason = '';
  h.lastMs = ms;
  h.lastHits = hits;
}

function recordSourceFailure(id, errMsg, { backoff = false, now = Date.now() } = {}) {
  const h = getOrCreateHealth(id);
  h.lastErrAt = now;
  h.lastError = String(errMsg || 'request failed').slice(0, 160);
  if (backoff) {
    h.strikes = Math.min(BACKOFF_STEPS_MS.length, (h.strikes || 0) + 1);
    const delay = BACKOFF_STEPS_MS[Math.min(h.strikes - 1, BACKOFF_STEPS_MS.length - 1)];
    h.cooldownUntil = now + delay;
    h.blockedReason = h.lastError;
  }
}

// ---- Zero-dependency HTTP helper ----
function httpRequest(url, { method = 'GET', headers = {}, body = null, timeoutMs = DEFAULT_SOURCE_TIMEOUT_MS, signal = null, _hops = 0 } = {}) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      const e = new Error('request aborted');
      e.code = 'ABORT_ERR';
      return reject(e);
    }
    if (_hops > 2) return reject(new Error('too many redirects'));
    let u;
    try { u = new URL(url); } catch { return reject(new Error('invalid url')); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return reject(new Error('unsupported protocol'));

    const mod = u.protocol === 'https:' ? https : http;
    let payload = null;
    const reqHeaders = {
      'user-agent': USER_AGENT,
      accept: 'application/json, application/xml, text/xml;q=0.9, */*;q=0.5',
      ...headers,
    };
    if (body != null) {
      payload = typeof body === 'string' ? Buffer.from(body, 'utf8') : Buffer.from(JSON.stringify(body), 'utf8');
      if (!reqHeaders['content-type']) reqHeaders['content-type'] = 'application/json';
      reqHeaders['content-length'] = String(payload.length);
    }

    let settled = false;
    let req = null;
    let timer = null;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(val);
    };
    const onAbort = () => {
      try { if (req) req.destroy(); } catch {}
      const e = new Error('request aborted');
      e.code = 'ABORT_ERR';
      finish(e);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    timer = setTimeout(() => {
      try { if (req) req.destroy(); } catch {}
      const e = new Error(`timeout after ${timeoutMs}ms`);
      e.code = 'ETIMEDOUT';
      finish(e);
    }, Math.max(200, Number(timeoutMs) || DEFAULT_SOURCE_TIMEOUT_MS));
    if (timer.unref) timer.unref();

    req = mod.request(u, {
      method,
      headers: reqHeaders,
      agent: u.protocol === 'https:' ? torrentHttpsAgent : undefined,
    }, (res) => {
      const status = res.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(status) && res.headers.location && method === 'GET') {
        res.resume();
        let nextUrl = '';
        try { nextUrl = new URL(res.headers.location, u).href; } catch { nextUrl = ''; }
        if (!nextUrl || !/^https?:\/\//i.test(nextUrl)) return finish(new Error('invalid redirect'));
        if (timer) clearTimeout(timer);
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
        settled = true;
        httpRequest(nextUrl, { method, headers, timeoutMs, signal, _hops: _hops + 1 }).then(resolve, reject);
        return;
      }
      const chunks = [];
      let total = 0;
      res.on('data', (c) => {
        total += c.length;
        if (total > MAX_RESPONSE_BYTES) {
          res.destroy();
          finish(new Error('response too large'));
          return;
        }
        chunks.push(c);
      });
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        if (text && (text.trimStart().startsWith('{') || text.trimStart().startsWith('['))) {
          try { json = JSON.parse(text); } catch {}
        }
        finish(null, {
          status,
          headers: res.headers || {},
          contentType: String((res.headers && res.headers['content-type']) || ''),
          text,
          json,
        });
      });
      res.on('error', (err) => finish(err));
    });
    req.on('error', (err) => finish(err));
    if (payload) req.write(payload);
    req.end();
  });
}

// ---- Parsing helpers ----
function parseSizeText(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return Math.round(raw);
  const s = String(raw || '').trim();
  if (!s) return 0;
  if (/^\d+$/.test(s)) return Number(s) || 0;
  const m = /^([\d.,]+)\s*(b|kb|kib|mb|mib|gb|gib|tb|tib)\b/i.exec(s);
  if (!m) return 0;
  const val = parseFloat(m[1].replace(/,/g, ''));
  if (!Number.isFinite(val) || val < 0) return 0;
  const unit = m[2].toLowerCase();
  const mult = unit === 'tb' ? 1e12
    : unit === 'tib' ? 1024 ** 4
      : unit === 'gb' ? 1e9
        : unit === 'gib' ? 1024 ** 3
          : unit === 'mb' ? 1e6
            : unit === 'mib' ? 1024 ** 2
              : unit === 'kb' ? 1e3
                : unit === 'kib' ? 1024
                  : 1;
  return Math.round(val * mult);
}

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => {
      const cp = parseInt(n, 10);
      return cp > 0 && cp < 0x10ffff ? String.fromCodePoint(cp) : '';
    });
}

function xmlTag(block, tagName) {
  const re = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tagName}>`, 'i');
  const m = re.exec(block);
  return m ? decodeXmlEntities(m[1]).trim() : '';
}

function normImdbId(raw) {
  const m = /(?:tt)?(\d{5,9})/i.exec(String(raw || '').trim());
  return m ? `tt${m[1]}` : '';
}

function numericImdbId(raw) {
  const m = /(?:tt)?(\d{5,9})/i.exec(String(raw || '').trim());
  return m ? m[1] : '';
}

function makeCandidate({ name, hash, sizeBytes = 0, seeders = 0, peers = 0, sourceId, sourceName, imdb = '', pubDate = '', fileHint = '', fileIdx = null }) {
  const h = extractInfoHash(hash);
  if (!h) return null;
  const cleanName = stripSubjectWrapper(String(name || '').trim());
  if (!cleanName) return null;
  const magnet = buildMagnet(h, cleanName);
  const seedVal = seeders === null ? null : Math.max(0, Number(seeders) || 0);
  return {
    name: cleanName,
    guid: `builtin:${sourceId}:${h}`,
    nzbUrl: magnet,
    magnet,
    infoHash: h,
    sizeBytes: Math.max(0, Number(sizeBytes) || 0),
    seeders: seedVal,
    peers: Math.max(0, Number(peers) || 0),
    pubDate: pubDate || '',
    imdb: normImdbId(imdb) || undefined,
    ...(fileHint ? { fileHint } : {}),
    ...(Number.isInteger(fileIdx) && fileIdx >= 0 ? { fileIdx } : {}),
    indexer: sourceName,
    sourceKind: 'debrid',
    builtInSource: sourceId,
    sources: [sourceId],
    sourceCount: 1,
    cached: false,
  };
}

// ---- 7 Source Parsers ----
function stripSitePrefix(raw) {
  return String(raw || '')
    .trim()
    .replace(/^(?:\[?\s*(?:www\.)?[a-z0-9-]+\.(?:org|com|net|to|cc|me|io|li|pw)\s*\]?\s*[-–—|:]\s*)+/i, '')
    .trim();
}

function parseTorrentioResponse(json, { imdb = '' } = {}) {
  const streams = Array.isArray(json && json.streams) ? json.streams : [];
  const out = [];
  const limit = Math.min(streams.length, 120);
  for (let i = 0; i < limit; i++) {
    const row = streams[i];
    if (!row || typeof row !== 'object') continue;
    const hash = extractInfoHash(row.infoHash || row.hash);
    if (!hash) continue;
    const rawDesc = String(row.title || row.description || '').trim();
    const lines = rawDesc.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const firstLine = stripSitePrefix(lines[0] || '');
    const metaLine = lines.find((l) => /💾|👤/.test(l)) || rawDesc;
    const seedMatch = /👤\s*(\d+)/.exec(metaLine);
    const sizeMatch = /💾\s*([\d.,]+\s*(?:[kmgt]i?b|b))/i.exec(metaLine);
    const fileHintRaw = row.behaviorHints && row.behaviorHints.filename ? String(row.behaviorHints.filename).trim() : '';
    const fileHint = stripSitePrefix(fileHintRaw.replace(/\.(?:mkv|mp4|avi|mov|m4v|webm|ts)$/i, ''));
    let pickedName = firstLine || fileHint;
    if (fileHint && firstLine) {
      const firstIsPack = /^\s*\[?\s*pack\s*\]?/i.test(firstLine);
      const hintRich = titleRichness(fileHint);
      const firstRich = titleRichness(firstLine);
      if ((firstIsPack && /\b(?:2160p|1080p|720p|4k)\b/i.test(fileHint)) || hintRich > firstRich + 20) {
        pickedName = fileHint;
      }
    }
    const item = makeCandidate({
      name: pickedName,
      hash,
      sizeBytes: sizeMatch ? parseSizeText(sizeMatch[1]) : 0,
      seeders: seedMatch ? (Number(seedMatch[1]) || 0) : null,
      sourceId: 'torrentio',
      sourceName: 'Torrentio',
      imdb,
      fileHint: fileHintRaw || '',
      fileIdx: Number.isInteger(row.fileIdx) ? row.fileIdx : null,
    });
    if (item) out.push(item);
  }
  return out;
}

function parseTorrentsCsvResponse(json) {
  const rows = Array.isArray(json && json.torrents) ? json.torrents : [];
  const out = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const hash = extractInfoHash(row.infohash || row.infoHash || row.hash);
    if (!hash) continue;
    const created = Number(row.created_unix) || 0;
    const item = makeCandidate({
      name: stripSitePrefix(row.name || row.title || ''),
      hash,
      sizeBytes: parseSizeText(row.size_bytes ?? row.size),
      seeders: Number(row.seeders) || 0,
      peers: Number(row.leechers ?? row.peers) || 0,
      sourceId: 'torrentscsv',
      sourceName: 'Torrents-CSV',
      pubDate: created > 0 ? new Date(created * 1000).toISOString() : '',
    });
    if (item) out.push(item);
  }
  return out;
}

function parseKnabenResponse(json) {
  const hits = Array.isArray(json && json.hits) ? json.hits
    : Array.isArray(json && json.results) ? json.results
      : Array.isArray(json) ? json : [];
  const out = [];
  for (const row of hits) {
    if (!row || typeof row !== 'object') continue;
    const hash = extractInfoHash(row.hash || row.infoHash || row.info_hash || row.magnetUrl || row.magnet);
    if (!hash) continue;
    const item = makeCandidate({
      name: row.title || row.name,
      hash,
      sizeBytes: parseSizeText(row.bytes ?? row.size),
      seeders: Number(row.seeders ?? row.seeds) || 0,
      peers: Number(row.peers ?? row.leechers) || 0,
      sourceId: 'knaben',
      sourceName: 'Knaben',
      pubDate: row.date || row.pubDate || '',
    });
    if (item) out.push(item);
  }
  return out;
}

function parseApibayResponse(json) {
  if (!Array.isArray(json)) return [];
  const out = [];
  for (const row of json) {
    if (!row || typeof row !== 'object') continue;
    if (String(row.id) === '0' || /^0{40}$/.test(String(row.info_hash || ''))) continue;
    const hash = extractInfoHash(row.info_hash || row.hash);
    if (!hash) continue;
    const added = Number(row.added) || 0;
    const item = makeCandidate({
      name: row.name || row.title,
      hash,
      sizeBytes: parseSizeText(row.size),
      seeders: Number(row.seeders) || 0,
      peers: Number(row.leechers) || 0,
      sourceId: 'apibay',
      sourceName: 'APIBay',
      imdb: row.imdb || '',
      pubDate: added > 0 ? new Date(added * 1000).toISOString() : '',
    });
    if (item) out.push(item);
  }
  return out;
}

function parseYtsResponse(json) {
  const movies = (json && json.data && Array.isArray(json.data.movies)) ? json.data.movies : [];
  const out = [];
  for (const mv of movies) {
    if (!mv || !Array.isArray(mv.torrents)) continue;
    const title = String(mv.title_english || mv.title || '').trim();
    const year = Number(mv.year) || '';
    const imdb = normImdbId(mv.imdb_code || '');
    for (const t of mv.torrents) {
      if (!t || !t.hash) continue;
      const qual = String(t.quality || '').trim();
      const typeTag = String(t.type || 'bluray').toLowerCase() === 'web' ? 'WEB-DL' : 'BluRay';
      const codec = String(t.video_codec || 'x264').trim();
      const bit = Number(t.bit_depth) >= 10 ? ' 10bit' : '';
      const audio = String(t.audio_channels || '').trim();
      const synthName = `${title}${year ? ` ${year}` : ''} ${qual} ${typeTag} ${codec}${bit}${audio ? ` ${audio}` : ''}-YTS`
        .replace(/\s+/g, ' ').trim();
      const item = makeCandidate({
        name: synthName,
        hash: t.hash,
        sizeBytes: parseSizeText(t.size_bytes ?? t.size),
        seeders: Number(t.seeds ?? t.seeders) || 0,
        peers: Number(t.peers) || 0,
        sourceId: 'yts',
        sourceName: 'YTS',
        imdb,
        pubDate: t.date_uploaded || '',
      });
      if (item) out.push(item);
    }
  }
  return out;
}

function parseEztvResponse(json, { season = null } = {}) {
  const list = Array.isArray(json && json.torrents) ? json.torrents : [];
  const out = [];
  for (const row of list) {
    if (!row || typeof row !== 'object') continue;
    if (season != null && row.season != null && Number(row.season) > 0 && Number(row.season) !== Number(season)) {
      continue;
    }
    const hash = extractInfoHash(row.hash || row.magnet_url);
    if (!hash) continue;
    const released = Number(row.date_released_unix) || 0;
    const item = makeCandidate({
      name: row.title || row.filename,
      hash,
      sizeBytes: parseSizeText(row.size_bytes),
      seeders: Number(row.seeds) || 0,
      peers: Number(row.peers) || 0,
      sourceId: 'eztv',
      sourceName: 'EZTV',
      imdb: row.imdb_id ? `tt${row.imdb_id}` : '',
      pubDate: released > 0 ? new Date(released * 1000).toISOString() : '',
    });
    if (item) out.push(item);
  }
  return out;
}

function parseNyaaRss(xml) {
  const text = String(xml || '');
  if (!text) return [];
  const items = text.match(/<item\b[\s\S]*?<\/item>/gi) || [];
  const out = [];
  for (const block of items) {
    const title = xmlTag(block, 'title');
    const hash = extractInfoHash(xmlTag(block, 'nyaa:infoHash') || xmlTag(block, 'link'));
    if (!title || !hash) continue;
    const sizeBytes = parseSizeText(xmlTag(block, 'nyaa:size'));
    const seeders = Number(xmlTag(block, 'nyaa:seeders')) || 0;
    const peers = Number(xmlTag(block, 'nyaa:leechers')) || 0;
    const pubDate = xmlTag(block, 'pubDate');
    const item = makeCandidate({
      name: title,
      hash,
      sizeBytes,
      seeders,
      peers,
      sourceId: 'nyaa',
      sourceName: 'Nyaa',
      pubDate,
    });
    if (item) out.push(item);
  }
  return out;
}

// ---- Query planning & execution ----
function inferMediaType(params = {}) {
  const explicit = String(params.mediaType || params.type || '').toLowerCase();
  if (explicit === 'audiobook' || explicit === 'audio') return 'audiobook';
  if (explicit === 'anime') return 'anime';
  if (explicit === 'tv' || explicit === 'episode' || explicit === 'series') return 'tv';
  if (explicit === 'movie') return 'movie';
  const s = Number(params.season);
  const e = Number(params.ep);
  if (Number.isInteger(s) && s >= 0 && Number.isInteger(e) && e > 0) return 'tv';
  if (/\bS\d{1,2}E\d{1,3}\b/i.test(String(params.q || ''))) return 'tv';
  return 'movie';
}

function isBareEpisodeQuery(q) {
  const s = String(q || '').trim();
  if (!s) return true;
  return /^(?:s\d{1,2}(?:\s*[._-]?\s*e\d{1,3})?|\d{1,2}x\d{1,3})$/i.test(s);
}

function shouldQuerySource(def, { mediaType, isAnime, imdbId, q, season = null, ep = null }) {
  const bare = isBareEpisodeQuery(q);
  if (mediaType === 'audiobook') return (def.id === 'knaben' || def.id === 'torrentscsv' || def.id === 'apibay') && !bare;
  if (def.id === 'torrentio') {
    if (!imdbId) return false;
    if (mediaType === 'movie') return true;
    return (mediaType === 'tv' || mediaType === 'anime') && Number.isInteger(season) && season > 0 && Number.isInteger(ep) && ep > 0;
  }
  if (def.id === 'yts') return mediaType === 'movie' && (!!imdbId || !bare);
  if (def.id === 'eztv') return (mediaType === 'tv' || mediaType === 'anime') && !!numericImdbId(imdbId);
  if (def.id === 'nyaa') return (mediaType === 'anime' || !!isAnime) && !bare;
  if (def.id === 'knaben' || def.id === 'torrentscsv') return !bare;
  if (def.id === 'apibay') return (mediaType === 'movie' && !!imdbId) || !bare;
  return true;
}

function appendQuery(baseUrl, qs) {
  const sep = baseUrl.includes('?') ? '&' : '?';
  return `${baseUrl}${sep}${qs}`;
}

async function queryOneSource(def, urlOverride, params, { timeoutMs = DEFAULT_SOURCE_TIMEOUT_MS, signal = null, httpFn = null, bypassCooldown = false, now = Date.now() } = {}) {
  const h = sourceHealth.get(def.id);
  if (!bypassCooldown && h && h.cooldownUntil > now) {
    return {
      source: def.id,
      results: [],
      skipped: 'cooling',
      ms: 0,
      error: '',
    };
  }
  const doHttp = httpFn || httpRequest;
  const baseUrl = sanitizeSourceUrl(urlOverride) || def.defaultUrl;
  const q = String(params.q || '').trim();
  const imdb = normImdbId(params.imdbid || params.imdbId || '');
  const imdbNum = numericImdbId(imdb);
  const season = params.season != null && params.season !== '' && Number.isInteger(Number(params.season)) ? Number(params.season) : null;
  const ep = params.ep != null && params.ep !== '' && Number.isInteger(Number(params.ep)) ? Number(params.ep) : null;
  const mediaType = inferMediaType(params);
  const t0 = Date.now();

  try {
    let resp;
    let expect = 'json';
    if (def.id === 'torrentio') {
      const cleanBase = baseUrl.replace(/\/+$/, '');
      const url = mediaType === 'movie'
        ? `${cleanBase}/stream/movie/${encodeURIComponent(imdb)}.json`
        : `${cleanBase}/stream/series/${encodeURIComponent(`${imdb}:${season}:${ep}`)}.json`;
      resp = await doHttp(url, { method: 'GET', headers: { accept: 'application/json' }, timeoutMs, signal });
    } else if (def.id === 'torrentscsv') {
      const size = mediaType === 'audiobook' ? 25 : 40;
      const url = appendQuery(baseUrl, `q=${encodeURIComponent(q)}&size=${size}`);
      resp = await doHttp(url, { method: 'GET', headers: { accept: 'application/json' }, timeoutMs, signal });
    } else if (def.id === 'knaben') {
      const kBody = {
        search_type: '100%',
        search_field: 'title',
        query: q,
        order_by: 'seeders',
        order_direction: 'desc',
        from: 0,
        size: mediaType === 'audiobook' ? 30 : 60,
        hide_unsafe: true,
        hide_xxx: true,
      };
      if (mediaType === 'audiobook') kBody.categories = [1003000];
      else kBody.categories = [2000000, 3000000, 6000000];
      resp = await doHttp(baseUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: kBody,
        timeoutMs,
        signal,
      });
    } else if (def.id === 'apibay') {
      // Movies: IMDb ID is exact on APIBay; TV episodes: text query; Audiobooks: cat=102 (Audio Books)
      const term = (mediaType === 'movie' && imdb) ? imdb : q;
      const cat = mediaType === 'audiobook' ? '102' : '200';
      const url = appendQuery(baseUrl, `q=${encodeURIComponent(term)}&cat=${cat}`);
      resp = await doHttp(url, { method: 'GET', timeoutMs, signal });
    } else if (def.id === 'yts') {
      const term = imdb || q;
      const url = appendQuery(baseUrl, `query_term=${encodeURIComponent(term)}&limit=10`);
      resp = await doHttp(url, { method: 'GET', timeoutMs, signal });
    } else if (def.id === 'eztv') {
      const url = appendQuery(baseUrl, `imdb_id=${encodeURIComponent(imdbNum)}&limit=100`);
      resp = await doHttp(url, { method: 'GET', timeoutMs, signal });
    } else if (def.id === 'nyaa') {
      expect = 'xml';
      const url = appendQuery(baseUrl, `q=${encodeURIComponent(q)}&c=1_2&f=0`);
      resp = await doHttp(url, { method: 'GET', headers: { accept: 'application/rss+xml, application/xml, text/xml' }, timeoutMs, signal });
    } else {
      return { source: def.id, results: [], ms: 0, error: 'unknown source' };
    }

    const ms = Date.now() - t0;
    const status = Number(resp && resp.status) || 0;
    const bodyText = String((resp && resp.text) || '');
    const contentType = String((resp && resp.contentType) || (resp && resp.headers && resp.headers['content-type']) || '');
    const blockReason = detectBlockOrRateLimit(status, bodyText, contentType, expect);
    if (blockReason) {
      recordSourceFailure(def.id, blockReason, { backoff: true, now: Date.now() });
      return { source: def.id, results: [], ms, error: blockReason, blocked: true };
    }
    if (status < 200 || status >= 300) {
      const errMsg = `HTTP ${status}`;
      recordSourceFailure(def.id, errMsg, { backoff: status >= 500, now: Date.now() });
      return { source: def.id, results: [], ms, error: errMsg };
    }

    let parsed = [];
    if (expect === 'xml') {
      parsed = parseNyaaRss(bodyText);
    } else {
      let json = resp && resp.json;
      if (json == null && bodyText) {
        try { json = JSON.parse(bodyText); } catch { json = null; }
      }
      if (json == null) {
        recordSourceFailure(def.id, 'invalid JSON response', { backoff: true, now: Date.now() });
        return { source: def.id, results: [], ms, error: 'invalid JSON response', blocked: true };
      }
      if (def.id === 'torrentio') parsed = parseTorrentioResponse(json, { imdb });
      else if (def.id === 'torrentscsv') parsed = parseTorrentsCsvResponse(json);
      else if (def.id === 'knaben') parsed = parseKnabenResponse(json);
      else if (def.id === 'apibay') parsed = parseApibayResponse(json);
      else if (def.id === 'yts') parsed = parseYtsResponse(json);
      else if (def.id === 'eztv') parsed = parseEztvResponse(json, { season });
    }
    recordSourceSuccess(def.id, ms, parsed.length, Date.now());
    return { source: def.id, results: parsed, ms, error: '' };
  } catch (e) {
    const ms = Date.now() - t0;
    if ((e && e.code === 'ABORT_ERR') || (signal && signal.aborted)) {
      return { source: def.id, results: [], ms, aborted: true, error: '' };
    }
    const rawMsg = String((e && e.message) || 'request failed');
    const isNetFailure = /ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|timeout after/i.test(rawMsg);
    const msg = /ENOTFOUND/i.test(rawMsg)
      ? 'host unreachable (DNS — try setting a custom mirror URL)'
      : /ECONNREFUSED|ECONNRESET|ETIMEDOUT|timeout after/i.test(rawMsg)
        ? 'source timed out or refused connection'
        : rawMsg;
    // Apply backoff on real network/timeout failures too so a hanging/dead host cools down
    // instead of stalling every subsequent Play click.
    recordSourceFailure(def.id, msg, { backoff: isNetFailure, now: Date.now() });
    return { source: def.id, results: [], ms, error: msg };
  }
}

// ---- Cross-source infoHash deduplication ----
const QUALITY_HINT_RE = /\b(2160p|1080p|720p|4k|uhd|remux|bluray|web-?dl|webrip|hdr|dv|dovi|atmos|truehd|dts|hevc|x265|x264)\b/ig;

function titleRichness(name) {
  const s = String(name || '');
  const tags = (s.match(QUALITY_HINT_RE) || []).length;
  return tags * 25 + Math.min(80, s.length);
}

function dedupeTorrentResults(lists = []) {
  const byHash = new Map();
  for (const list of lists) {
    for (const row of list || []) {
      if (!row || !row.infoHash) continue;
      const h = String(row.infoHash).toLowerCase();
      const prev = byHash.get(h);
      if (!prev) {
        const srcs = Array.isArray(row.sources) ? [...new Set(row.sources)] : (row.builtInSource ? [row.builtInSource] : [row.indexer || 'torrent']);
        byHash.set(h, { ...row, infoHash: h, sources: srcs, sourceCount: Math.max(Number(row.sourceCount) || 1, srcs.length) });
        continue;
      }
      const nextSrcs = new Set(prev.sources || []);
      for (const s of (Array.isArray(row.sources) ? row.sources : (row.builtInSource ? [row.builtInSource] : [row.indexer || 'torrent']))) {
        if (s) nextSrcs.add(s);
      }
      const betterName = titleRichness(row.name) > titleRichness(prev.name) ? row.name : prev.name;
      const bestSize = Math.max(Number(prev.sizeBytes) || 0, Number(row.sizeBytes) || 0);
      const bestSeeders = (prev.seeders == null && row.seeders == null)
        ? null
        : Math.max(Number(prev.seeders) || 0, Number(row.seeders) || 0);
      const bestPeers = Math.max(Number(prev.peers) || 0, Number(row.peers) || 0);
      const cached = !!(prev.cached || row.cached);
      const fromMemory = !!(prev.fromMemory || row.fromMemory);
      const fromCloud = !!(prev.fromCloud || row.fromCloud);
      const sourcesArr = [...nextSrcs];
      byHash.set(h, {
        ...prev,
        name: betterName,
        sizeBytes: bestSize,
        seeders: bestSeeders,
        peers: bestPeers,
        imdb: prev.imdb || row.imdb,
        ...(prev.fileHint || row.fileHint ? { fileHint: prev.fileHint || row.fileHint } : {}),
        ...(Number.isInteger(prev.fileIdx) ? { fileIdx: prev.fileIdx } : (Number.isInteger(row.fileIdx) ? { fileIdx: row.fileIdx } : {})),
        cached,
        fromMemory,
        fromCloud,
        sources: sourcesArr,
        sourceCount: Math.max(prev.sourceCount || 1, row.sourceCount || 1, sourcesArr.length),
      });
    }
  }
  return [...byHash.values()];
}

function makeSearchCacheKey(params = {}) {
  const mediaType = inferMediaType(params);
  const imdb = normImdbId(params.imdbid || params.imdbId || '');
  const qNorm = String(params.q || '').trim().toLowerCase().replace(/\s+/g, ' ');
  const yr = !imdb && params.year != null && params.year !== '' && Number.isInteger(Number(params.year)) ? String(Number(params.year)) : '';
  const s = params.season != null && params.season !== '' && Number.isInteger(Number(params.season)) ? Number(params.season) : '';
  const e = params.ep != null && params.ep !== '' && Number.isInteger(Number(params.ep)) ? Number(params.ep) : '';
  const animeFlag = params.isAnime || mediaType === 'anime' ? '1' : '0';
  const mode = isBareEpisodeQuery(params.q) ? 'imdbonly' : 'full';
  return `${mediaType}|${imdb || (yr ? `${qNorm}:${yr}` : qNorm)}|${s}|${e}|${animeFlag}|${mode}`;
}

async function searchBuiltInTorrents(rawConfig, params = {}, { timeoutMs = DEFAULT_SOURCE_TIMEOUT_MS, quorumGraceMs = FAST_QUORUM_GRACE_MS, signal = null, httpFn = null, bypassCache = false, now = Date.now() } = {}) {
  const cfg = normalizeBuiltInTorrentConfig(rawConfig);
  if (!cfg.enabled) return { results: [], errors: [], cached: false, sourcesQueried: [] };

  const cacheKey = makeSearchCacheKey(params);
  if (!bypassCache) {
    const hit = searchCache.get(cacheKey);
    if (hit && (now - hit.at) < SEARCH_CACHE_TTL_MS) {
      return { results: hit.results.map((r) => ({ ...r, sources: [...(r.sources || [])] })), errors: [], cached: true, sourcesQueried: [] };
    }
    const pending = searchInflight.get(cacheKey);
    if (pending && !signal) {
      const joined = await pending;
      return {
        results: joined.results.map((r) => ({ ...r, sources: [...(r.sources || [])] })),
        errors: [...(joined.errors || [])],
        cached: true,
        sourcesQueried: [],
      };
    }
  }

  const mediaType = inferMediaType(params);
  const isAnime = !!params.isAnime || mediaType === 'anime';
  const imdbId = normImdbId(params.imdbid || params.imdbId || '');
  const season = params.season != null && params.season !== '' && Number.isInteger(Number(params.season)) ? Number(params.season) : null;
  const ep = params.ep != null && params.ep !== '' && Number.isInteger(Number(params.ep)) ? Number(params.ep) : null;
  const selected = BUILTIN_TORRENT_SOURCES.filter((def) => {
    const sc = cfg.sources[def.id];
    if (!sc || sc.enabled === false) return false;
    return shouldQuerySource(def, { mediaType, isAnime, imdbId, q: params.q, season, ep });
  });
  if (!selected.length) return { results: [], errors: [], cached: false, sourcesQueried: [] };

  const perSourceBudget = Math.max(400, Math.min(2200, Number(timeoutMs) || DEFAULT_SOURCE_TIMEOUT_MS));
  const graceMs = Math.max(0, Number(quorumGraceMs) || 0);
  const run = (async () => {
    const fanoutCtrl = new AbortController();
    let callerAborted = !!(signal && signal.aborted);
    const onCallerAbort = () => { callerAborted = true; fanoutCtrl.abort(); };
    if (signal) {
      if (signal.aborted) fanoutCtrl.abort();
      else signal.addEventListener('abort', onCallerAbort, { once: true });
    }

    let graceTimer = null;
    let quorumCut = false;
    let goodSources = 0;
    let totalRawHits = 0;
    let remaining = selected.length;
    const armGraceIfReady = () => {
      if (!graceMs || graceTimer || remaining <= 0 || fanoutCtrl.signal.aborted) return;
      if (totalRawHits >= 10 || goodSources >= 2) {
        graceTimer = setTimeout(() => {
          graceTimer = null;
          if (remaining > 0 && !fanoutCtrl.signal.aborted) {
            quorumCut = true;
            fanoutCtrl.abort();
          }
        }, graceMs);
        if (graceTimer.unref) graceTimer.unref();
      }
    };

    let settled;
    try {
      settled = await Promise.all(selected.map((def) => {
        const sc = cfg.sources[def.id];
        return queryOneSource(def, sc && sc.url, params, { timeoutMs: perSourceBudget, signal: fanoutCtrl.signal, httpFn, now })
          .then((res) => {
            remaining--;
            const count = (res && res.results && res.results.length) || 0;
            if (count > 0) {
              goodSources++;
              totalRawHits += count;
              armGraceIfReady();
            }
            if (remaining <= 0 && graceTimer) { clearTimeout(graceTimer); graceTimer = null; }
            return res;
          });
      }));
    } finally {
      if (graceTimer) { clearTimeout(graceTimer); graceTimer = null; }
      if (signal) signal.removeEventListener('abort', onCallerAbort);
    }

    const lists = [];
    const errors = [];
    const sourcesQueried = [];
    let anyCallerAbort = callerAborted;
    for (const r of settled) {
      if (!r.skipped) sourcesQueried.push(r.source);
      if (r.aborted && !quorumCut) anyCallerAbort = true;
      if (r.results && r.results.length) lists.push(r.results);
      if (r.error) errors.push({ indexer: SOURCE_BY_ID.get(r.source)?.name || r.source, error: r.error });
    }
    const merged = dedupeTorrentResults(lists);

    // Never cache a caller-aborted search or an all-error empty search; fast-quorum cuts ARE cached cleanly.
    const allFailed = settled.length > 0 && settled.every((r) => !!r.error || !!r.aborted || !!r.skipped);
    if (!anyCallerAbort && !allFailed && !bypassCache) {
      searchCache.delete(cacheKey);
      while (searchCache.size >= SEARCH_CACHE_MAX) searchCache.delete(searchCache.keys().next().value);
      searchCache.set(cacheKey, { at: Date.now(), results: merged });
    }

    return {
      results: merged.map((r) => ({ ...r, sources: [...(r.sources || [])] })),
      errors,
      cached: false,
      sourcesQueried,
    };
  })();

  if (!bypassCache && !signal) {
    searchInflight.set(cacheKey, run);
    run.finally(() => { if (searchInflight.get(cacheKey) === run) searchInflight.delete(cacheKey); });
  }
  return run;
}

async function testBuiltInSource(sourceId, { url = '', httpFn = null, timeoutMs = 4000 } = {}) {
  const def = SOURCE_BY_ID.get(String(sourceId || '').toLowerCase());
  if (!def) throw new Error('unknown built-in torrent source');
  const cleanUrl = url ? validateSourceUrlOrThrow(url) : '';
  // Lightweight, media-appropriate probe query (strictly on admin button click)
  const probeParams = def.id === 'yts'
    ? { q: 'Inception 2010', imdbid: 'tt1375666', mediaType: 'movie' }
    : def.id === 'eztv'
      ? { q: 'Breaking Bad S01E01', imdbid: 'tt0903747', mediaType: 'tv', season: 1, ep: 1 }
      : def.id === 'nyaa'
        ? { q: 'Frieren', mediaType: 'anime', isAnime: true }
        : { q: 'Inception 2010', imdbid: 'tt1375666', mediaType: 'movie' };

  const res = await queryOneSource(def, cleanUrl, probeParams, {
    timeoutMs,
    httpFn,
    bypassCooldown: true,
    now: Date.now(),
  });
  const health = builtInSourceStatusSnapshot(def.id, Date.now());
  return {
    ok: !res.error,
    source: def.id,
    name: def.name,
    ms: res.ms,
    hits: (res.results || []).length,
    error: res.error || '',
    health,
  };
}

// ---- Tiny Season-Pack & Confirmed-Cached Debrid Hash Memory (~50 KB JSON, no SQLite) ----
function looksLikeSeasonPackName(name, season = null) {
  const s = String(name || '');
  if (!s) return false;
  const hasSeason = season != null
    ? new RegExp(`\\b(s0?${Number(season)}|season[ ._-]?0?${Number(season)})\\b`, 'i').test(s)
    : /\b(s\d{1,2}|season[ ._-]?\d{1,2}|complete[ ._-]?series)\b/i.test(s);
  if (!hasSeason) return false;
  const hasSingleEp = /\b(s\d{1,2}[ ._-]?e\d{1,3}|\d{1,2}x\d{1,3}|(?:episode|ep)[ ._-]?\d{1,3})\b/i.test(s);
  const hasRange = /\bs\d{1,2}[ ._-]?e\d{1,3}\s*[-–]\s*e?\d{1,3}\b/i.test(s);
  return !hasSingleEp || hasRange;
}

class DebridMemory {
  constructor(store, { key = 'debrid-memory', maxEntries = MEMORY_MAX_ENTRIES } = {}) {
    this.store = store || null;
    this.key = key;
    this.maxEntries = maxEntries;
    this._entries = new Map();
    this.reload();
  }

  reload() {
    this._entries.clear();
    if (this.store) {
      const saved = this.store.read(this.key, null);
      if (saved && Array.isArray(saved.entries)) {
        for (const row of saved.entries) {
          if (row && row.hash) this._entries.set(this._rowKey(row), row);
        }
      }
    }
  }

  _rowKey(row) {
    return `${row.imdbId || ''}|${row.season ?? ''}|${row.hash}`;
  }

  _persist() {
    if (!this.store) return;
    const entries = [...this._entries.values()];
    this.store.write(this.key, { v: 1, entries });
  }

  record({ hash, name, size = 0, provider = '', imdbId = '', season = null, ep = null, isPack = null, now = Date.now() } = {}) {
    const h = extractInfoHash(hash);
    if (!h) return false;
    const cleanImdb = normImdbId(imdbId);
    const sNum = Number.isInteger(Number(season)) && season !== null && season !== '' ? Number(season) : null;
    const eNum = Number.isInteger(Number(ep)) && ep !== null && ep !== '' ? Number(ep) : null;
    const cleanName = stripSubjectWrapper(String(name || '').trim()).slice(0, 220);
    if (!cleanName) return false;
    const pack = isPack !== null && isPack !== undefined ? !!isPack : (sNum !== null && looksLikeSeasonPackName(cleanName, sNum));
    // Only remember entries that have an imdbId (prevents false cross-title collisions)
    if (!cleanImdb) return false;
    const row = {
      hash: h,
      name: cleanName,
      size: Math.max(0, Number(size) || 0),
      provider: String(provider || '').slice(0, 24),
      imdbId: cleanImdb,
      season: sNum,
      ep: pack ? null : eNum,
      isPack: pack,
      updatedAt: now,
    };
    const k = this._rowKey(row);
    this._entries.delete(k);
    this._entries.set(k, row);
    if (this._entries.size > this.maxEntries) {
      const sorted = [...this._entries.entries()].sort((a, b) => (a[1].updatedAt || 0) - (b[1].updatedAt || 0));
      const drop = this._entries.size - this.maxEntries;
      for (let i = 0; i < drop; i++) this._entries.delete(sorted[i][0]);
    }
    this._persist();
    return true;
  }

  lookup({ imdbId = '', season = null, ep = null } = {}) {
    const cleanImdb = normImdbId(imdbId);
    if (!cleanImdb) return [];
    const sNum = Number.isInteger(Number(season)) && season !== null && season !== '' ? Number(season) : null;
    const eNum = Number.isInteger(Number(ep)) && ep !== null && ep !== '' ? Number(ep) : null;
    const out = [];
    for (const row of this._entries.values()) {
      if (row.imdbId !== cleanImdb) continue;
      if (sNum !== null) {
        if (row.season !== sNum) continue;
        if (!row.isPack && eNum !== null && row.ep !== eNum) continue;
      } else if (row.season !== null) {
        continue;
      }
      const magnet = buildMagnet(row.hash, row.name);
      out.push({
        name: row.name,
        guid: `memory:${row.hash}`,
        nzbUrl: magnet,
        magnet,
        infoHash: row.hash,
        sizeBytes: row.size || 0,
        seeders: 100, // confirmed cached previously
        peers: 0,
        imdb: row.imdbId,
        indexer: row.isPack ? 'Cached Pack' : 'Debrid Memory',
        sourceKind: 'debrid',
        builtInSource: 'memory',
        sources: ['memory'],
        sourceCount: 1,
        cached: true,
        fromMemory: true,
        rememberedPack: !!row.isPack,
        rememberedProvider: row.provider || undefined,
      });
    }
    return out;
  }

  size() {
    return this._entries.size;
  }
}

module.exports = {
  BUILTIN_TORRENT_SOURCES,
  DEFAULT_SOURCE_TIMEOUT_MS,
  SEARCH_CACHE_TTL_MS,
  BACKOFF_STEPS_MS,
  MEMORY_MAX_ENTRIES,
  normalizeBuiltInTorrentConfig,
  getBuiltInTorrentSettings,
  hasEnabledBuiltInSource,
  builtInSourceStatusSnapshot,
  sanitizeSourceUrl,
  validateSourceUrlOrThrow,
  detectBlockOrRateLimit,
  parseTorrentioResponse,
  parseTorrentsCsvResponse,
  parseKnabenResponse,
  parseApibayResponse,
  parseYtsResponse,
  parseEztvResponse,
  parseNyaaRss,
  parseSizeText,
  dedupeTorrentResults,
  searchBuiltInTorrents,
  testBuiltInSource,
  clearBuiltInSearchCache,
  resetBuiltInHealth,
  looksLikeSeasonPackName,
  DebridMemory,
};
