'use strict';
// Newznab/Prowlarr/NZBHydra client + parallel fan-out. Plain stdlib http(s); every indexer
// gets a hard timeout budget (speed rule: a slow indexer never delays the pipeline), results
// are normalized and deduped by normalized-title + size window.

const http = require('http');
const https = require('https');

const INDEXER_LIMIT_COOLDOWN_MS = 60000;
const indexerCooldownUntil = new Map();

function clearIndexerCooldowns() {
  indexerCooldownUntil.clear();
}

function indexerIsCooling(name) {
  const key = String(name || '');
  const until = indexerCooldownUntil.get(key) || 0;
  if (until <= Date.now()) {
    if (until) indexerCooldownUntil.delete(key);
    return false;
  }
  return true;
}

function markIndexerLimited(name) {
  indexerCooldownUntil.set(String(name || ''), Date.now() + INDEXER_LIMIT_COOLDOWN_MS);
}

function isIndexerRateLimitedMessage(text) {
  return /\b429\b|too many request|rate.?limit|code 50[01]\b/i.test(String(text || ''));
}

// Error texts name only the host (with its port). Newznab NZB links often carry the user id and
// API key in the PATH (`.../getnzb/<id>.nzb&i=<uid>&r=<key>`, no "?"), so `split('?')[0]` kept the
// key, and these texts reach attempts[].fail in answers to signed-in users (14-P1).
function urlHost(url) {
  try { return new URL(url).host || 'indexer'; } catch { return 'indexer'; }
}

// timeoutMs = idle timeout; deadlineMs = HARD total budget (a steadily-trickling download
// never idles, so without a deadline a 30MB NZB can stall the pipeline for half a minute).
// The deadline and hop budget are SHARED across redirects so a redirect chain can't reset the
// clock or loop forever — both directly protect the press-play speed guarantee.
// Shared short-lived keep-alive HTTPS agent for real indexers (reuses TCP+TLS across fan-out
// waves while unref'ing idle sockets so test suites and clean shutdowns never hang).
const httpsKeepAliveAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 10000,
  maxSockets: 8,
  maxFreeSockets: 4,
});
httpsKeepAliveAgent.on('free', (sock) => {
  if (sock && typeof sock.unref === 'function') sock.unref();
});

function fetchUrl(url, opts = {}) {
  const { timeoutMs = 5000, deadlineMs = 30000, headers = {}, maxBytes = 64 * 1024 * 1024, signal = null } = opts;
  const abortError = () => signal && signal.reason instanceof Error
    ? signal.reason
    : Object.assign(new Error('request aborted'), { code: 'ABORT_ERR' });
  if (signal && signal.aborted) {
    return Promise.reject(abortError());
  }
  const deadlineAt = opts._deadlineAt || (Date.now() + deadlineMs);
  const hops = opts._hops || 0;
  let validated = null;
  return Promise.resolve()
    .then(() => (typeof opts.validateUrl === 'function' ? opts.validateUrl(url) : null))
    .then((v) => { validated = v; })
    .then(() => new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(abortError());
    if (hops > 5) return reject(new Error(`too many redirects: ${urlHost(url)}`));
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) return reject(new Error(`deadline exceeded: ${urlHost(url)}`));
    const lib = url.startsWith('https') ? https : http;
    // Reuse TLS sessions on HTTPS indexer fan-outs (without custom DNS pinning); keep agent:false
    // on plain HTTP and pinned lookups so local test mocks and SSRF-pinned sockets close immediately.
    const useKeepAlive = url.startsWith('https') && !(validated && typeof validated.lookup === 'function');
    const requestOptions = {
      agent: useKeepAlive ? httpsKeepAliveAgent : false,
      headers: { 'User-Agent': 'Triboon/1.0', ...headers },
      ...(validated && typeof validated.lookup === 'function' ? { lookup: validated.lookup } : {}),
    };
    let onAbort = null;
    // One exit for every failure (G2-19): a remote that sends headers and then closes the
    // connection used to leave this promise unsettled forever, past its own deadline. The size
    // cap, deadline, idle timeout and abort RECORD their reason before req.destroy, so that
    // specific text (and the XMLTV cancel reason) wins over a generic "closed early"; `settled`
    // makes any later exit harmless and keeps onFailure (address-health) to one call.
    let settled = false;
    let failReason = null;
    const cleanup = () => {
      clearTimeout(deadline);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      const aborted = !!(signal && signal.aborted);
      const e = aborted ? abortError() : (failReason || err);
      if (!aborted && validated && typeof validated.onFailure === 'function') {
        try { validated.onFailure(e); } catch {}
      }
      reject(e);
    };
    const stop = (reason) => {
      if (!failReason) failReason = reason;
      req.destroy(failReason);
      fail(failReason);
    };
    const closedEarly = () => new Error(`connection closed before the response was complete: ${urlHost(url)}`);
    const req = lib.get(url, requestOptions, (res) => {
      if (settled) { res.resume(); return; }
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        settled = true;
        res.resume(); cleanup();
        let nextUrl;
        try {
          nextUrl = new URL(res.headers.location, url);
          if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') throw new Error('bad redirect protocol');
        } catch (e) { return reject(new Error(`invalid redirect: ${e.message}`)); }
        const sameOrigin = nextUrl.origin === new URL(url).origin;
        return fetchUrl(nextUrl.href, {
          timeoutMs, deadlineMs, headers: sameOrigin ? headers : {}, maxBytes, signal,
          validateUrl: opts.validateUrl, _deadlineAt: deadlineAt, _hops: hops + 1,
        }).then(resolve, reject);
      }
      // Response-size cap: a hostile/broken upstream must not be able to balloon memory.
      const chunks = []; let len = 0;
      res.on('data', (c) => {
        if (settled) return;
        len += c.length;
        if (len > maxBytes) stop(new Error(`response too large (>${maxBytes} bytes): ${urlHost(url)}`));
        else chunks.push(c);
      });
      res.on('end', () => {
        if (settled) return;
        if (!res.complete) return fail(closedEarly());
        settled = true;
        cleanup();
        resolve({ status: res.statusCode, body: Buffer.concat(chunks) });
      });
      res.on('error', (e) => fail(e || closedEarly()));
      res.on('aborted', () => fail(closedEarly()));
      // `close` also fires after a normal `end`; only an incomplete body is a failure, and a
      // settled request ignores it.
      res.on('close', () => { if (!res.complete) fail(closedEarly()); });
    });
    const deadline = setTimeout(() => stop(new Error(`deadline after ${deadlineMs}ms: ${urlHost(url)}`)), remaining);
    req.on('error', (e) => fail(e));
    if (signal) {
      onAbort = () => {
        req.destroy(abortError());
        fail(abortError());
      };
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    }
    req.setTimeout(timeoutMs, () => {
      stop(new Error(`timeout after ${timeoutMs}ms: ${urlHost(url)}`));
    });
  }));
}

function attr(block, name) {
  const esc = String(name || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const tagRe = /<(?:newznab|torznab):attr\b([^>]*)\/?>/gi;
  const nameRe = new RegExp(`\\bname=["']${esc}["']`, 'i');
  const valRe = /\bvalue=["']([^"']*)["']/i;
  let m;
  while ((m = tagRe.exec(block))) {
    if (nameRe.test(m[1])) {
      const v = valRe.exec(m[1]);
      if (v) return v[1];
    }
  }
  return null;
}

function extractTorznabHash(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^[a-f0-9]{40}$/i.test(s)) return s.toLowerCase();
  const btih = /btih:([a-f0-9]{40}|[a-z2-7]{32})/i.exec(s);
  if (btih) return btih[1].toLowerCase();
  return '';
}

function decodeEntities(s) {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, d) => String.fromCharCode(+d)).replace(/&amp;/g, '&');
}

// Some indexers hand back the raw usenet SUBJECT instead of a release name: a posting counter
// and quotes in front (`[1 10] 'Slow.Horses.S04E01…-FLUX.mkv'`, `[01/26] "…"`), or a site tag
// (`www.UIndex.org.-.Alien.Earth.S01E01…-Kitsune`, `[www.site.tld] …`). The anchored title
// verifier then saw junk where the title must start and dropped perfectly good FLUX/Kitsune
// copies; dedupe/verdict keys and the Sources drawer saw a different "name" for the same post.
// Strip only that leading wrapper, once, at the indexer boundary. Bare title words that happen
// to look like a domain (Dot.Com.2024) are left alone.
function stripSubjectWrapper(name) {
  let s = String(name || '').trim();
  for (let i = 0; i < 4; i++) {
    const before = s;
    s = s.replace(/^(?:\[\s*\d{1,4}\s*[/ ]\s*\d{1,4}\s*\]\s*)+/, '');
    s = s.replace(/^\[?\s*(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:org|com|net|info|to|cc|xyz|eu|me|tv)\s*\]?[\s.\-_]*(?=\S)/i,
      (m) => (/^\[|www\./i.test(m) ? '' : m));
    // Anime/fansub group prefix: "[SubsPlease] Title - 01" or "[Erai-raws] Title S01E01".
    // Only strip a leading [Group] when followed by whitespace/separator and a real title.
    s = s.replace(/^\[[A-Za-z0-9][A-Za-z0-9._\-\s]{1,24}\][\s._-]+(?=[A-Za-z0-9])/, (m) => (
      /^\[(?:2160|1080|720|480)[pi]|4k|uhd|hdr/i.test(m) ? m : ''
    ));
    s = s.replace(/^['"“”‘’]+/, '').replace(/['"“”‘’]+$/, '').trim();
    if (s === before) break;
  }
  return s || String(name || '').trim();
}

function parseNewznabRss(xml, indexerName, opts = {}) {
  const isTorznab = String(opts.type || '').toLowerCase() === 'torznab'
    || /<torznab:attr\b|type=["']application\/x-bittorrent["']/i.test(String(xml || ''));
  const items = [];
  const re = /<item>([\s\S]*?)<\/item>/g;
  let m;
  while ((m = re.exec(xml))) {
    const b = m[1];
    const title = stripSubjectWrapper(decodeEntities(((/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/.exec(b) || [])[1] || '').trim()));
    // url= and length= regexes both allow attributes in any order via [^>]*, so enclosure
    // attribute ordering doesn't matter.
    let url = (/<enclosure[^>]*url="([^"]+)"/.exec(b) || [])[1] || (/<link>([^<]+)<\/link>/.exec(b) || [])[1];
    const size = +((/<enclosure[^>]*length="(\d+)"/.exec(b) || [])[1] || attr(b, 'size') || 0);
    const pubDate = (/<pubDate>([^<]+)<\/pubDate>/.exec(b) || [])[1] || null;
    if (url) url = decodeEntities(url);

    if (isTorznab) {
      const guid = decodeEntities(((/<guid[^>]*>([^<]+)<\/guid>/.exec(b) || [])[1] || '').trim());
      const magnetAttr = attr(b, 'magneturl');
      let magnetUrl = magnetAttr ? decodeEntities(magnetAttr) : '';
      if (!magnetUrl && url && /^magnet:/i.test(url)) magnetUrl = url;
      if (!magnetUrl && guid && /^magnet:/i.test(guid)) magnetUrl = guid;
      const infoHash = extractTorznabHash(attr(b, 'infohash'))
        || extractTorznabHash(magnetUrl)
        || extractTorznabHash(url)
        || extractTorznabHash(guid);
      const torrentUrl = (url && /^https?:/i.test(url)) ? url : '';
      if (!title || (!infoHash && !magnetUrl && !torrentUrl)) continue;
      const seeders = Math.max(0, parseInt(attr(b, 'seeders') || '0', 10) || 0);
      const peers = Math.max(0, parseInt(attr(b, 'peers') || '0', 10) || 0);
      if (!magnetUrl && infoHash) {
        magnetUrl = `magnet:?xt=urn:btih:${infoHash}&dn=${encodeURIComponent(title)}`;
      }
      items.push({
        name: title,
        sizeBytes: size,
        nzbUrl: infoHash ? `debrid://torznab/${infoHash}` : (magnetUrl || torrentUrl),
        indexer: indexerName,
        sourceKind: 'debrid',
        infoHash,
        magnetUrl,
        torrentUrl,
        seeders,
        peers,
        pubDate,
        poster: '',
        usenetDate: '',
        imdb: attr(b, 'imdbid') || attr(b, 'imdb'),
        tvdbid: attr(b, 'tvdbid'),
      });
      continue;
    }

    if (!title || !url) continue;
    items.push({
      name: title, sizeBytes: size, nzbUrl: url, indexer: indexerName,
      pubDate, poster: attr(b, 'poster') || '',
      usenetDate: attr(b, 'usenetdate') || attr(b, 'usenetDate') || '',
      imdb: attr(b, 'imdbid') || attr(b, 'imdb'), tvdbid: attr(b, 'tvdbid'),
    });
  }
  return items;
}

// One indexer search. params: { q, imdbid, tvdbid, season, ep, cat, limit }
async function searchIndexer(indexer, params, { timeoutMs = 2000, signal = null } = {}) {
  if (indexerIsCooling(indexer.name)) {
    throw new Error(`${indexer.name}: cooling down after a rate limit`);
  }
  const base = indexer.url.replace(/\/+$/, '');
  const u = new URL(base.endsWith('/api') ? base : `${base}/api`);
  u.searchParams.set('apikey', indexer.apikey || '');
  const tvSearch = params.tvdbid || (params.season != null && params.ep != null);
  u.searchParams.set('t', tvSearch ? 'tvsearch' : params.imdbid ? 'movie' : 'search');
  if (params.q) u.searchParams.set('q', params.q);
  if (params.tvdbid) u.searchParams.set('tvdbid', params.tvdbid);
  // IMDb is a hint on both movie and tvsearch. Never let it flip an episode to t=movie —
  // that was grabbing the 2024 remake (or a same-name film) instead of the catalog show.
  if (params.imdbid) u.searchParams.set('imdbid', String(params.imdbid).replace(/^tt/, ''));
  if (params.season != null) u.searchParams.set('season', params.season);
  if (params.ep != null) u.searchParams.set('ep', params.ep);
  if (params.cat) u.searchParams.set('cat', params.cat);
  // Recency is the Newznab default, so page 1 of an old title is often today's
  // small WEB encodes. A parallel size-desc search surfaces the remux/BluRay.
  // Newznab's sort direction is `order`, not `dir`. Sending `dir` made NZBPlanet /
  // Althub / NinjaCentral return code 201 and drop that extra page.
  if (params.sort) u.searchParams.set('sort', params.sort);
  const order = params.order || params.dir;
  if (order) u.searchParams.set('order', order);
  if (params.offset) u.searchParams.set('offset', String(params.offset));
  if (params.minsize) u.searchParams.set('minsize', String(Math.floor(Number(params.minsize) || 0)));
  // 100 (most indexers' max): the default sort is recency, so a tight limit silently
  // drops older releases — every big BluRay remux of a 15-year-old film, for instance.
  u.searchParams.set('limit', params.limit || 100);
  const r = await fetchUrl(u.href, { timeoutMs, deadlineMs: timeoutMs, signal }); // hard per-indexer budget
  if (r.status === 429 || r.status === 503) {
    markIndexerLimited(indexer.name);
    throw new Error(`${indexer.name}: HTTP ${r.status}`);
  }
  if (r.status !== 200) throw new Error(`${indexer.name}: HTTP ${r.status}`);
  const body = r.body.toString('utf8');
  // Newznab reports auth/limit problems as HTTP 200 + an <error> document (code 100 = wrong API
  // key, 101 suspended, 500/501 limits). Parsing that as "0 items" made the admin connection test
  // show a green checkmark on a WRONG KEY — the host thought they were done and hit an unexplained
  // wall at first play — and let a mis-keyed indexer silently contribute nothing to every fan-out.
  if (/<error\b/i.test(body) && !/<item>/i.test(body)) {
    const code = (/<error\b[^>]*\bcode="(\d+)"/i.exec(body) || [])[1] || '';
    const desc = decodeEntities(((/<error\b[^>]*\bdescription="([^"]*)"/i.exec(body) || [])[1] || 'indexer returned an error'));
    const msg = `${indexer.name}: ${desc}${code ? ` (code ${code})` : ''}`;
    if (code === '500' || code === '501' || isIndexerRateLimitedMessage(msg)) markIndexerLimited(indexer.name);
    throw new Error(msg);
  }
  return parseNewznabRss(body, indexer.name, { type: indexer.type || 'newznab' });
}

function normTitle(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '.').replace(/^\.+|\.+$/g, '');
}

// Dedupe: same sourceKind + normalized title AND size within 2% window → one row (indexer order).
// Debrid items with the same infoHash also collapse into one row, keeping cached/seeders metadata.
// Usenet twins ride along as mirrors so a dead NZB link falls back to the second indexer.
function dedupe(results) {
  const out = [];
  const buckets = new Map();
  const hashMap = new Map();
  for (const r of results) {
    const kind = r.sourceKind || 'usenet';
    if (kind === 'debrid' && r.infoHash) {
      const hKey = String(r.infoHash).toLowerCase();
      const existing = hashMap.get(hKey);
      if (existing) {
        if (r.cached) existing.cached = true;
        if ((r.seeders || 0) > (existing.seeders || 0)) existing.seeders = r.seeders;
        if (!existing.magnetUrl && r.magnetUrl) existing.magnetUrl = r.magnetUrl;
        if (!existing.sizeBytes && r.sizeBytes) existing.sizeBytes = r.sizeBytes;
        continue;
      }
    }
    const key = `${kind}:${normTitle(r.name)}`;
    const bucket = buckets.get(key) || [];
    const dup = bucket.find((o) =>
      (!r.sizeBytes || !o.sizeBytes || Math.abs(o.sizeBytes - r.sizeBytes) <= Math.max(o.sizeBytes, r.sizeBytes) * 0.02));
    if (!dup) {
      out.push(r);
      bucket.push(r);
      buckets.set(key, bucket);
      if (kind === 'debrid' && r.infoHash) hashMap.set(String(r.infoHash).toLowerCase(), r);
    } else if (kind === 'debrid') {
      if (r.cached) dup.cached = true;
      if ((r.seeders || 0) > (dup.seeders || 0)) dup.seeders = r.seeders;
      if (!dup.infoHash && r.infoHash) dup.infoHash = r.infoHash;
      if (!dup.magnetUrl && r.magnetUrl) dup.magnetUrl = r.magnetUrl;
    } else if (r.nzbUrl && r.nzbUrl !== dup.nzbUrl) {
      dup.mirrors = dup.mirrors || [];
      if (dup.mirrors.length < 3 && !dup.mirrors.some((m) => m.url === r.nzbUrl)) {
        dup.mirrors.push({ url: r.nzbUrl, indexer: r.indexer });
      }
    }
  }
  return out;
}

// Parallel fan-out with per-indexer budget; indexer failures never fail the search.
// `concurrency` caps how many indexers one search hits at once. A single Play still
// uses all indexers together. Two or three overlapping Plays pass a smaller number so
// they share indexer sockets instead of one title occupying every HTTP slot.
async function fanout(indexers, params, { timeoutMs = 2000, concurrency, signal = null } = {}) {
  const n = indexers.length;
  const limit = Math.max(1, Math.min(n, concurrency == null ? n : concurrency));
  const settled = new Array(n);
  let next = 0;
  const worker = async () => {
    while (true) {
      const i = next++;
      if (i >= n) return;
      try {
        settled[i] = { status: 'fulfilled', value: await searchIndexer(indexers[i], params, { timeoutMs, signal }) };
      } catch (reason) {
        settled[i] = { status: 'rejected', reason };
      }
    }
  };
  await Promise.all(Array.from({ length: limit }, () => worker()));
  const errors = [];
  const merged = [];
  settled.forEach((s, i) => {
    if (!s) return;
    if (s.status === 'fulfilled') merged.push(...s.value);
    else errors.push({ indexer: indexers[i].name, error: s.reason.message });
  });
  return { results: dedupe(merged), errors };
}

module.exports = {
  searchIndexer, fanout, dedupe, parseNewznabRss, fetchUrl, normTitle, stripSubjectWrapper,
  clearIndexerCooldowns, indexerIsCooling, INDEXER_LIMIT_COOLDOWN_MS,
};
