'use strict';
// TMDB server-side proxy + cache. The admin's key lives in encrypted settings; clients call
// /api/tmdb/* and never see it. GET responses cached in the store with a TTL so browsing is
// instant and TMDB rate limits never stall the TV.

const { fetchUrl } = require('./newznab');

const DEFAULT_TTL_MS = 24 * 3600 * 1000;
const SHORT_TTL_MS = 3 * 3600 * 1000; // trending/search churn faster

class TmdbProxy {
  constructor(store, getKey, baseUrl = 'https://api.themoviedb.org/3') {
    this.store = store;
    this.getKey = getKey;       // () => api key | null
    this.baseUrl = baseUrl;     // injectable for tests
    this._inFlight = new Map(); // single-flight dedup for concurrent identical TMDB requests
  }

  _ttlFor(path) {
    if (/discover|trending|search|popular|now_playing|on_the_air/.test(path)) return SHORT_TTL_MS;
    // Weekly episodes land on /tv/{id} and /tv/{id}/season/{n}. A 24h cache hid tonight's
    // episode until the next day. Two hours is enough for Home next-up without hammering TMDB.
    if (/^\/tv\/\d+(\?|$)/.test(path) || /^\/tv\/\d+\/season\/\d+(\?|$)/.test(path)) return 2 * 3600 * 1000;
    return DEFAULT_TTL_MS;
  }

  // TMDB serves a 200 external_ids body even for an episode/title whose imdb_id isn't populated yet
  // (common right after a show is added, e.g. a just-released season). Caching that empty for the
  // 24h DEFAULT_TTL_MS pins a no-show-imdb title into "no subtitles": the /api/ossubs episode-imdb
  // resolution reads the cached empty imdb_id and dead-ends on the tmdb-tv id. So treat an
  // external_ids response with no usable imdb_id as NON-cacheable — ignore it on read and never
  // write it — so the next lookup re-fetches live and self-heals the moment TMDB populates the id.
  _externalIdsEmpty(path, data) {
    return /\/external_ids(\?|$)/.test(path)
      && !(data && /^tt\d{5,10}$/i.test(String(data.imdb_id || '')));
  }

  // path: "/trending/all/week?page=1" (no api_key — we add it server-side)
  // opts.maxAge: override TTL for this call. 0 bypasses cache (weekly next-up refetch).
  // opts.noCache: skip writing into shared tmdb-cache.json (used by compact maturity lookups).
  // opts.timeoutMs: per-request upstream timeout override (default 8000ms).
  async get(path, opts = {}) {
    const key = this.getKey();
    if (!key) { const e = new Error('TMDB not configured'); e.status = 503; throw e; }
    if (!/^\/[a-z0-9_/-]+(\?[a-zA-Z0-9_=&%.,+*:-]*)?$/i.test(path) || /\/\//.test(path.split('?')[0])) {
      const e = new Error('bad tmdb path'); e.status = 400; throw e;
    }
    const cacheKey = path;
    const noCache = !!(opts && opts.noCache);
    const cache = noCache ? null : this.store.read('tmdb-cache', {});
    const hit = cache && cache[cacheKey];
    const ttl = opts && Object.prototype.hasOwnProperty.call(opts, 'maxAge')
      ? Math.max(0, Number(opts.maxAge) || 0)
      : this._ttlFor(path);
    // A stale empty external_ids must never be served (it would keep a no-show-imdb title dead-ended
    // for the full TTL even after TMDB populates the id) — fall through to a live re-fetch instead.
    if (hit && ttl > 0 && Date.now() - hit.at < ttl && !this._externalIdsEmpty(path, hit.data)) return hit.data;

    if (ttl > 0 && this._inFlight.has(cacheKey)) return this._inFlight.get(cacheKey);
    const sep = path.includes('?') ? '&' : '?';
    const reqTimeoutMs = (opts && Number.isFinite(Number(opts.timeoutMs)) && Number(opts.timeoutMs) > 0)
      ? Math.min(15000, Math.max(500, Number(opts.timeoutMs)))
      : 8000;
    const work = (async () => {
      // ONE retry on transient upstream failure (timeout / 5xx / 429 / reset). A single TMDB hiccup
      // used to 500 straight through to the client, and the detail page renders its whole body
      // (cast, crew, seasons, related) from one big append_to_response call — so the owner saw
      // "cast and rest don't load, go back and try again" (2026-08-08). Real 4xx (bad key, missing
      // title) still fails fast. 429 is transient — fail-fast used to turn a brief cap into a blank
      // detail page and a Play that died with "q required" because the title never arrived.
      let r;
      for (let attempt = 0; ; attempt++) {
        try {
          r = await fetchUrl(`${this.baseUrl}${path}${sep}api_key=${key}`, { timeoutMs: reqTimeoutMs });
          if (r.status === 200) break;
          if (r.status >= 400 && r.status < 500 && r.status !== 429) break;
          throw new Error(`tmdb upstream ${r.status}`);
        } catch (e) {
          if (attempt >= 1) { const err = new Error(e.message || 'tmdb upstream failed'); err.status = 502; throw err; }
          await new Promise((res) => setTimeout(res, 350));
        }
      }
      if (r.status !== 200) { const e = new Error(`tmdb upstream ${r.status}`); e.status = 502; throw e; }
      let data;
      try { data = JSON.parse(r.body.toString('utf8')); }
      catch { const e = new Error('tmdb upstream returned non-JSON'); e.status = 502; throw e; }
      if (!noCache && !this._externalIdsEmpty(path, data)) {
        this.store.update('tmdb-cache', {}, (c) => {
          // Delete + re-insert keeps keys ordered by recency, and 4000-entry headroom prevents
          // Discover/Calendar/Kids from evicting hot Home/Detail entries.
          delete c[cacheKey];
          c[cacheKey] = { at: Date.now(), data };
          const keys = Object.keys(c);
          if (keys.length > 4000) for (const k of keys.slice(0, keys.length - 3200)) delete c[k];
          return c;
        });
      }
      return data;
    })();
    if (ttl > 0) this._inFlight.set(cacheKey, work);
    try { return await work; }
    finally { if (this._inFlight.get(cacheKey) === work) this._inFlight.delete(cacheKey); }
  }
}

module.exports = { TmdbProxy };
