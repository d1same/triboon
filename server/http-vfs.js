'use strict';
// HTTP Range-backed VirtualFile for proxied Debrid / remote HTTPS streams.
// Implements the same vf contract as NNTP/archive VirtualFiles so /api/stream/:id,
// ffprobe, ffmpeg remux/transcode, alass subtitle sync, and all clients work identically
// while keeping raw upstream URLs and API keys strictly on the Triboon server (single IP).

const http = require('http');
const https = require('https');
const crypto = require('crypto');

const MAX_REDIRECTS = 5;
const DEFAULT_CONNECT_TIMEOUT_MS = 12000;
const DEFAULT_IDLE_TIMEOUT_MS = 20000;
const REFRESH_COOLDOWN_MS = 30000;
const MAX_RETRY_ATTEMPTS = 2;
const DEFAULT_HEAD_CACHE_BYTES = 256 * 1024;
const DEFAULT_TAIL_CACHE_BYTES = 256 * 1024;
const MIN_CACHE_FILE_SIZE = 2 * 1024 * 1024;

const httpsAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 15000,
  maxSockets: 24,
  maxFreeSockets: 6,
});
httpsAgent.on('free', (sock) => {
  if (sock && typeof sock.unref === 'function') sock.unref();
});

function abortErr(signal) {
  if (signal && signal.reason instanceof Error) return signal.reason;
  const e = new Error('request aborted');
  e.code = 'ABORT_ERR';
  return e;
}

function urlHost(raw) {
  try { return new URL(raw).host || 'upstream'; } catch { return 'upstream'; }
}

function parseContentRangeTotal(header) {
  const m = /bytes\s+\d+-\d+\/(\d+)/i.exec(String(header || ''));
  return m ? parseInt(m[1], 10) : 0;
}

async function openUpstreamRequest(rawUrl, { method = 'GET', headers = {}, timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS, signal = null, validateUrl = null, _hops = 0 } = {}) {
  if (signal && signal.aborted) throw abortErr(signal);
  if (_hops > MAX_REDIRECTS) throw new Error(`too many redirects: ${urlHost(rawUrl)}`);
  let parsed;
  try { parsed = new URL(rawUrl); } catch { throw new Error('invalid upstream stream URL'); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('unsupported upstream stream protocol');
  }
  const validated = typeof validateUrl === 'function' ? await validateUrl(rawUrl) : null;
  if (signal && signal.aborted) throw abortErr(signal);

  return new Promise((resolve, reject) => {
    const lib = parsed.protocol === 'https:' ? https : http;
    const reqOpts = {
      method,
      agent: parsed.protocol === 'https:' ? httpsAgent : false,
      headers: { 'User-Agent': 'Triboon/1.0', ...headers },
      ...(validated && typeof validated.lookup === 'function' ? { lookup: validated.lookup } : {}),
    };
    let settled = false;
    let onAbort = null;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(val);
    };
    const req = lib.request(parsed, reqOpts, (res) => {
      if (settled) { res.resume(); return; }
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        clearTimeout(timer);
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
        onAbort = null;
        res.resume();
        let nextUrl;
        try { nextUrl = new URL(res.headers.location, parsed).href; }
        catch { return finish(new Error(`invalid redirect: ${urlHost(rawUrl)}`)); }
        const sameOrigin = new URL(nextUrl).origin === parsed.origin;
        const nextHeaders = { ...headers };
        if (!sameOrigin) {
          for (const k of Object.keys(nextHeaders)) {
            const kl = k.toLowerCase();
            if (kl === 'authorization' || kl === 'cookie' || kl === 'proxy-authorization') delete nextHeaders[k];
          }
        }
        openUpstreamRequest(nextUrl, {
          method, headers: nextHeaders, timeoutMs, signal, validateUrl, _hops: _hops + 1,
        }).then((v) => finish(null, v), (e) => finish(e));
        return;
      }
      finish(null, { req, res, finalUrl: parsed.href });
    });
    const timer = setTimeout(() => {
      const e = new Error(`upstream stream timeout (${timeoutMs}ms): ${urlHost(rawUrl)}`);
      e.code = 'ETIMEDOUT';
      req.destroy(e);
      finish(e);
    }, timeoutMs);
    req.on('error', (e) => finish(e));
    if (signal) {
      onAbort = () => {
        const e = abortErr(signal);
        req.destroy(e);
        finish(e);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    }
    req.end();
  });
}

class HttpRangeVfs {
  constructor({
    id,
    name,
    size = 0,
    url,
    headers = {},
    provider = 'debrid',
    refreshUrl = null,
    validateUrl = null,
    releaseSubs = [],
    readReleaseSub = null,
    idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
    refreshCooldownMs = REFRESH_COOLDOWN_MS,
    cacheHeadBytes = null,
    cacheTailBytes = null,
  }) {
    this.id = id || crypto.randomBytes(6).toString('hex');
    this.name = String(name || 'stream.mkv');
    this.size = Math.max(0, Number(size) || 0);
    this._url = String(url || '');
    this._headers = headers && typeof headers === 'object' ? { ...headers } : {};
    this._refreshUrl = typeof refreshUrl === 'function' ? refreshUrl : null;
    this._validateUrl = typeof validateUrl === 'function' ? validateUrl : null;
    this._idleTimeoutMs = Math.max(50, Number(idleTimeoutMs) || DEFAULT_IDLE_TIMEOUT_MS);
    this._refreshCooldownMs = Math.max(0, Number(refreshCooldownMs ?? REFRESH_COOLDOWN_MS));
    this._cacheHeadBytesOpt = cacheHeadBytes === null || cacheHeadBytes === undefined ? null : Math.max(0, Number(cacheHeadBytes) || 0);
    this._cacheTailBytesOpt = cacheTailBytes === null || cacheTailBytes === undefined ? null : Math.max(0, Number(cacheTailBytes) || 0);
    this._headBuf = null;
    this._tailBuf = null;
    this._tailStart = 0;
    this._tailWarmPromise = null;
    this._tailWarmCtrl = null;
    this.provider = provider;
    this.sourceKind = 'debrid';
    this.container = 'flat';
    this.method = 'http-range';
    this.streamable = true;
    this.tags = [];
    this.releaseSubs = Array.isArray(releaseSubs) ? releaseSubs : [];
    if (typeof readReleaseSub === 'function') this.readReleaseSub = readReleaseSub;
    this.partSize = 1024 * 1024;
    this.readAhead = 2;
    this.health = { verdict: 'verified', state: 'ok', probed: true, checked: 1, failed: 0 };
    this._closed = false;
    this._activeReqs = new Set();
    this._lastRefreshAt = 0;
    this._refreshPromise = null;
  }

  _headCacheLen() {
    const raw = this._cacheHeadBytesOpt !== null
      ? this._cacheHeadBytesOpt
      : (this.size >= MIN_CACHE_FILE_SIZE ? DEFAULT_HEAD_CACHE_BYTES : 0);
    if (!(raw > 0)) return 0;
    return this.size > 0 ? Math.min(raw, this.size) : raw;
  }

  _tailCacheLen() {
    const raw = this._cacheTailBytesOpt !== null
      ? this._cacheTailBytesOpt
      : (this.size >= MIN_CACHE_FILE_SIZE ? DEFAULT_TAIL_CACHE_BYTES : 0);
    if (!(raw > 0) || !(this.size > 0)) return 0;
    return Math.min(raw, this.size);
  }

  // Background tail warm (last 256KB — MKV Cues / MP4 tail moov). Coalesced so ffprobe,
  // ExoPlayer, and ffmpeg remux never pay duplicate CDN round-trips for container indexes.
  warmTail() {
    const tailLen = this._tailCacheLen();
    if (this._closed || !(tailLen > 0) || !(this.size > tailLen) || this._tailBuf) {
      return Promise.resolve(this._tailBuf);
    }
    if (this._tailWarmPromise) return this._tailWarmPromise;
    const tailStart = this.size - tailLen;
    const ctrl = new AbortController();
    this._tailWarmCtrl = ctrl;
    this._tailWarmPromise = (async () => {
      let opened;
      try {
        opened = await openUpstreamRequest(this._url, {
          method: 'GET',
          headers: { ...this._headers, Range: `bytes=${tailStart}-${this.size - 1}` },
          timeoutMs: 8000,
          signal: ctrl.signal,
          validateUrl: this._validateUrl,
        });
      } catch {
        return null;
      }
      const { req, res } = opened;
      this._activeReqs.add(req);
      let reusable = false;
      const bodyTimer = setTimeout(() => { try { req.destroy(new Error('warmTail body timeout')); } catch {} }, 15000);
      if (bodyTimer.unref) bodyTimer.unref();
      try {
        if (this._closed || ctrl.signal.aborted || res.statusCode !== 206) return null;
        const parts = [];
        let got = 0;
        for await (const rawChunk of res) {
          if (this._closed || ctrl.signal.aborted) return null;
          const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
          const remain = tailLen - got;
          if (remain <= 0) break;
          const slice = chunk.length > remain ? chunk.subarray(0, remain) : chunk;
          parts.push(slice);
          got += slice.length;
          if (got >= tailLen) break;
        }
        if (got > 0 && !this._closed) {
          this._tailBuf = parts.length === 1 ? parts[0] : Buffer.concat(parts, got);
          this._tailStart = tailStart;
        }
        reusable = res.complete && !this._closed;
        return this._tailBuf;
      } catch {
        return null;
      } finally {
        clearTimeout(bodyTimer);
        this._activeReqs.delete(req);
        if (this._tailWarmCtrl === ctrl) this._tailWarmCtrl = null;
        if (reusable) {
          try { res.resume(); } catch {}
        } else {
          try { res.destroy(); } catch {}
          try { req.destroy(); } catch {}
        }
      }
    })().finally(() => {
      if (this._tailWarmCtrl === ctrl) this._tailWarmCtrl = null;
      this._tailWarmPromise = null;
    });
    return this._tailWarmPromise;
  }

  async _tryRefreshUrl() {
    if (!this._refreshUrl || this._closed) return '';
    if (this._refreshPromise) return this._refreshPromise;
    if (this._lastRefreshAt && Date.now() - this._lastRefreshAt < this._refreshCooldownMs) return '';
    this._lastRefreshAt = Date.now();
    this._refreshPromise = (async () => {
      try {
        const next = await this._refreshUrl();
        if (next) {
          this._url = String(next);
          return this._url;
        }
        return '';
      } catch {
        return '';
      } finally {
        this._refreshPromise = null;
      }
    })();
    return this._refreshPromise;
  }

  async triage() {
    if (!this.size) {
      try { await this.probe({ timeoutMs: 6000 }); } catch {
        this.health = { verdict: 'degraded', state: 'degraded', probed: false, checked: 1, failed: 1 };
      }
    }
    return this.health;
  }

  // Probe content length and Range capability before committing mount.
  async probe({ signal = null, timeoutMs = 10000 } = {}) {
    if (this._closed) throw new Error('mount closed');
    if (!this._url) throw new Error('missing upstream stream URL');
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (this._closed || (signal && signal.aborted)) throw abortErr(signal);
      if (attempt > 0) {
        await new Promise((resolve) => {
          const t = setTimeout(() => { cleanup(); resolve(); }, 250);
          const onAb = () => { clearTimeout(t); cleanup(); resolve(); };
          const cleanup = () => { if (signal) signal.removeEventListener('abort', onAb); };
          if (signal) signal.addEventListener('abort', onAb, { once: true });
        });
        if (this._closed || (signal && signal.aborted)) throw abortErr(signal);
        if (lastErr && [400, 403, 404, 410].includes(lastErr.status) && this._refreshUrl) {
          try {
            const fresh = await this._refreshUrl();
            if (fresh) this._url = String(fresh);
          } catch {}
        }
      }
      // Request bytes=0-1 on small/unsized probes, or bytes=0-(headWant-1) on real video mounts
      // so the same probe round-trip populates the head RAM cache (MKV EBML/Tracks, MP4 moov)
      // for ffprobe, ExoPlayer, and ffmpeg remux at zero extra round-trip cost.
      const headWant = this._headCacheLen();
      const probeEnd = headWant > 1 ? headWant - 1 : 1;
      const { req, res, finalUrl } = await openUpstreamRequest(this._url, {
        method: 'GET',
        headers: { ...this._headers, Range: `bytes=0-${probeEnd}` },
        timeoutMs,
        signal,
        validateUrl: this._validateUrl,
      });
      this._activeReqs.add(req);
      let reusable = false;
      try {
        if (this._closed || (signal && signal.aborted)) throw abortErr(signal);
        if (res.statusCode !== 206 && res.statusCode !== 200) {
          const e = new Error(`upstream HTTP ${res.statusCode}: ${urlHost(finalUrl)}`);
          e.status = res.statusCode;
          lastErr = e;
          if (attempt === 0 && [400, 403, 404, 410, 502, 503, 504].includes(res.statusCode)) {
            continue;
          }
          throw e;
        }
        const total = parseContentRangeTotal(res.headers['content-range'])
          || (res.statusCode === 200 ? parseInt(res.headers['content-length'] || '0', 10) : 0);
        if (total > 0) this.size = total;
        if (!this.size) throw new Error('upstream did not report file size');
        // Capture better filename from Content-Disposition if caller only had a generic name.
        const disp = String(res.headers['content-disposition'] || '');
        const fnM = /filename\*=UTF-8''([^;]+)|filename="([^"]+)"/i.exec(disp);
        if (fnM && (!this.name || this.name === 'stream.mkv')) {
          try { this.name = decodeURIComponent(fnM[1] || fnM[2]); } catch { this.name = fnM[1] || fnM[2]; }
        }
        const cl = parseInt(res.headers['content-length'] || '', 10);
        if (headWant > 1 && !this._headBuf) {
          const cap = Math.min(headWant, this.size);
          const parts = [];
          let got = 0;
          const bodyTimer = setTimeout(() => { try { req.destroy(new Error('probe body timeout')); } catch {} }, 15000);
          if (bodyTimer.unref) bodyTimer.unref();
          try {
            for await (const rawChunk of res) {
              if (this._closed || (signal && signal.aborted)) throw abortErr(signal);
              const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
              const remain = cap - got;
              if (remain <= 0) break;
              const slice = chunk.length > remain ? chunk.subarray(0, remain) : chunk;
              parts.push(slice);
              got += slice.length;
              if (got >= cap) break;
            }
          } finally {
            clearTimeout(bodyTimer);
          }
          if (got > 0 && !this._closed) {
            this._headBuf = parts.length === 1 ? parts[0] : Buffer.concat(parts, got);
          }
          reusable = res.statusCode === 206 && res.complete && Number.isFinite(cl) && cl >= 0 && cl <= cap + 1024;
        } else {
          reusable = res.statusCode === 206 && Number.isFinite(cl) && cl >= 0 && cl <= 1024;
        }
        const out = { size: this.size, name: this.name, acceptRanges: res.statusCode === 206 || /bytes/i.test(String(res.headers['accept-ranges'] || '')) };
        if (!this._closed && this._tailCacheLen() > 0 && this.size > this._tailCacheLen()) {
          this.warmTail().catch(() => {});
        }
        return out;
      } finally {
        this._activeReqs.delete(req);
        if (reusable && !this._closed) {
          try { res.resume(); } catch {}
        } else {
          try { res.destroy(); } catch {}
          try { req.destroy(); } catch {}
        }
      }
    }
    throw lastErr || new Error('upstream probe failed');
  }

  async *read(start, end, { signal = null } = {}) {
    if (this._closed) throw new Error('mount closed');
    const total = this.size;
    let pos = Math.max(0, Number(start) || 0);
    const stopAt = Math.min(total > 0 ? total : Number(end) || 0, Math.max(pos, Number(end) || total));
    if (stopAt <= pos) return;

    // Fast path 1: serve opening container header bytes from RAM cache (0ms, zero CDN hops).
    if (this._headBuf && pos < this._headBuf.length) {
      if (this._closed || (signal && signal.aborted)) throw abortErr(signal);
      const takeEnd = Math.min(stopAt, this._headBuf.length);
      yield this._headBuf.subarray(pos, takeEnd);
      pos = takeEnd;
      if (pos >= stopAt) return;
    }

    // Fast path 2: serve tail container index bytes (MKV Cues / MP4 moov) from RAM cache,
    // coalescing onto an already-in-flight warmTail() instead of opening a duplicate connection.
    const tailLen = this._tailCacheLen();
    if (tailLen > 0 && total > tailLen && pos >= total - tailLen) {
      if (!this._tailBuf && this._tailWarmPromise) {
        if (signal) {
          let onAb = null;
          const aborted = new Promise((_, rej) => {
            onAb = () => rej(abortErr(signal));
            if (signal.aborted) onAb();
            else signal.addEventListener('abort', onAb, { once: true });
          });
          try {
            await Promise.race([this._tailWarmPromise, aborted]);
          } finally {
            if (onAb) signal.removeEventListener('abort', onAb);
          }
        } else {
          await this._tailWarmPromise;
        }
      }
      if (this._closed || (signal && signal.aborted)) throw abortErr(signal);
      if (this._tailBuf && pos >= this._tailStart && pos < this._tailStart + this._tailBuf.length) {
        const rel = pos - this._tailStart;
        const takeEnd = Math.min(stopAt, this._tailStart + this._tailBuf.length);
        yield this._tailBuf.subarray(rel, takeEnd - this._tailStart);
        pos = takeEnd;
        if (pos >= stopAt) return;
      }
    }

    const headCap = this._headCacheLen();
    let capHeadParts = (!this._headBuf && headCap > 0 && pos === 0) ? [] : null;
    let capHeadGot = 0;

    let attempts = 0;
    const markBlocked = (err) => {
      this.health = {
        verdict: 'blocked',
        state: 'blocked',
        probed: true,
        checked: 1,
        failed: 1,
        reason: String((err && err.message) || 'upstream stream failed').slice(0, 120),
      };
    };

    while (pos < stopAt) {
      if (this._closed || (signal && signal.aborted)) throw abortErr(signal);
      let opened;
      try {
        opened = await openUpstreamRequest(this._url, {
          method: 'GET',
          headers: { ...this._headers, Range: `bytes=${pos}-${stopAt - 1}` },
          timeoutMs: DEFAULT_CONNECT_TIMEOUT_MS,
          signal,
          validateUrl: this._validateUrl,
        });
      } catch (e) {
        if (this._closed || (signal && signal.aborted)) throw abortErr(signal);
        const next = await this._tryRefreshUrl();
        if (next) continue;
        attempts++;
        if (attempts <= MAX_RETRY_ATTEMPTS) continue;
        markBlocked(e);
        throw e;
      }

      const { req, res } = opened;
      this._activeReqs.add(req);
      let idleTimer = null;
      const pauseIdle = () => {
        if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
      };
      const resetIdle = () => {
        pauseIdle();
        idleTimer = setTimeout(() => {
          const e = new Error(`upstream stream stalled: ${urlHost(this._url)}`);
          e.code = 'ETIMEDOUT';
          try { res.destroy(e); } catch {}
          try { req.destroy(e); } catch {}
        }, this._idleTimeoutMs);
      };
      const onAbort = () => {
        try { res.destroy(abortErr(signal)); } catch {}
        try { req.destroy(abortErr(signal)); } catch {}
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      let bytesThisReq = 0;
      try {
        // Expired Debrid download link (403/404/410) after long pause → single-flight refresh on cooldown.
        if (res.statusCode === 403 || res.statusCode === 404 || res.statusCode === 410) {
          res.resume();
          const next = await this._tryRefreshUrl();
          if (next) continue;
        }
        if (res.statusCode !== 206 && res.statusCode !== 200) {
          res.resume();
          const e = new Error(`upstream HTTP ${res.statusCode}: ${urlHost(this._url)}`);
          e.status = res.statusCode;
          throw e;
        }
        // If upstream ignored Range and returned 200 from byte 0, discard leading bytes cleanly.
        let skip = res.statusCode === 200 ? pos : 0;
        resetIdle();
        for await (const rawChunk of res) {
          pauseIdle();
          if (this._closed || (signal && signal.aborted)) throw abortErr(signal);
          let chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
          if (skip > 0) {
            if (chunk.length <= skip) { skip -= chunk.length; resetIdle(); continue; }
            chunk = chunk.subarray(skip);
            skip = 0;
          }
          const remain = stopAt - pos;
          if (chunk.length > remain) chunk = chunk.subarray(0, remain);
          if (chunk.length > 0) {
            if (capHeadParts) {
              const need = headCap - capHeadGot;
              if (need > 0) {
                const take = chunk.length > need ? chunk.subarray(0, need) : chunk;
                capHeadParts.push(Buffer.from(take));
                capHeadGot += take.length;
              }
              if (capHeadGot >= headCap || pos + chunk.length >= total) {
                this._headBuf = capHeadParts.length === 1 ? capHeadParts[0] : Buffer.concat(capHeadParts, capHeadGot);
                capHeadParts = null;
              }
            }
            pos += chunk.length;
            bytesThisReq += chunk.length;
            attempts = 0;
            yield chunk;
          }
          if (pos >= stopAt) break;
          resetIdle();
        }
        // Guard against infinite loop when an upstream returns 206/200 and closes cleanly with 0 usable bytes.
        if (pos < stopAt && bytesThisReq === 0) {
          const e = new Error(`upstream closed early with 0 bytes: ${urlHost(this._url)}`);
          e.code = 'ECONNRESET';
          throw e;
        }
      } catch (e) {
        if (this._closed || (signal && signal.aborted)) throw abortErr(signal);
        if (pos > 0) capHeadParts = null;
        attempts++;
        if (attempts <= MAX_RETRY_ATTEMPTS && pos < stopAt) continue;
        markBlocked(e);
        throw e;
      } finally {
        pauseIdle();
        if (signal) signal.removeEventListener('abort', onAbort);
        this._activeReqs.delete(req);
        if (res.complete && !this._closed) {
          try { res.resume(); } catch {}
        } else {
          try { res.destroy(); } catch {}
          try { req.destroy(); } catch {}
        }
      }
    }
  }

  cancelReadAhead() {
    // No shared NNTP read-ahead pool; per-request AbortSignals clean up immediately.
  }

  close() {
    this._closed = true;
    if (this._tailWarmCtrl) {
      try { this._tailWarmCtrl.abort(); } catch {}
      this._tailWarmCtrl = null;
    }
    this._tailWarmPromise = null;
    this._headBuf = null;
    this._tailBuf = null;
    for (const req of this._activeReqs) {
      try { req.destroy(); } catch {}
    }
    this._activeReqs.clear();
  }
}

module.exports = { HttpRangeVfs, openUpstreamRequest, parseContentRangeTotal };
