'use strict';
// Opt-in server debug lines. Off by default so Unraid / Windows service logs stay quiet.
// Enable with TRIBOON_DEBUG=1 or Settings → Engine → Debug logging.
// Never log tokens, passwords, or API keys — redact() strips the usual query/assignment forms.

let settingsProbe = null;

function bindSettings(fn) { settingsProbe = typeof fn === 'function' ? fn : null; }

function envForced() {
  return /^(1|true|yes|on)$/i.test(String(process.env.TRIBOON_DEBUG || '').trim());
}

function enabled() {
  if (envForced()) return true;
  try { return !!(settingsProbe && settingsProbe().debugLogging); } catch { return false; }
}

function redact(msg) {
  return String(msg == null ? '' : msg)
    .replace(/([?&](?:t|token|access_token|api_?key|key|sig|signature)=)[^&\s]+/gi, '$1***')
    .replace(/(Token=")[^"]+/gi, '$1***')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, '$1***')
    .replace(/((?:https?|nntps?):\/\/)([^/\s:@]+):([^/\s@]+)@/gi, '$1$2:***@')
    .replace(/((?:pass|password|apikey|api[_-]?key|secret|osApiKey)\s*[:=]\s*)[^\s,]+/gi, '$1***')
    // Path-style Newznab NZB links: `.../getnzb/<id>.nzb&i=<uid>&r=<key>` (no "?") (14-P1).
    .replace(/([?&/](?:r|i)=)[^&\s/?#]+/gi, '$1***');
}

function tagOf(scope) {
  return String(scope || 'server').replace(/[^\w:-]/g, '').slice(0, 24) || 'server';
}

// Wall clock on the box, so a buffer at 42:04 of the movie can be matched
// to 1:46:02 PM in the log.
function clock() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function log(scope, msg) {
  if (!enabled()) return;
  console.log(`[debug:${tagOf(scope)}] ${clock()} ${redact(msg).replace(/[\r\n]+/g, ' ')}`);
}

// Playback problems the owner can read next to the play lines: a pause, a skip
// that waited, a file that died, a player error. Only when debug logging is on.
function issue(msg) {
  log('issue', msg);
}

// Failures are always written. Debug stays off so a quiet box does not fill
// Unraid with play-by-play lines. The same failure is written once a minute.
const failSeen = new Map();
const FAIL_REPEAT_MS = 60000;

function fail(scope, msg) {
  const text = redact(msg).replace(/\s+/g, ' ').trim().slice(0, 400);
  if (!text) return;
  const tag = tagOf(scope);
  const key = `${tag}|${text}`;
  const now = Date.now();
  const prev = failSeen.get(key);
  if (prev && now - prev.at < FAIL_REPEAT_MS) {
    prev.n += 1;
    return;
  }
  if (failSeen.size > 200) {
    const oldest = failSeen.keys().next().value;
    if (oldest !== undefined) failSeen.delete(oldest);
  }
  const extra = prev && prev.n > 1 ? ` (same failure ${prev.n - 1} more times)` : '';
  failSeen.set(key, { at: now, n: 1 });
  try { console.error(`[fail:${tag}] ${clock()} ${text}${extra}`); } catch {}
}

// A V8 CPU profile (inspector Profiler.stop) reduced to the few functions that held the thread,
// by self time: "fn file:line pct". (idle), (program) and (root) are not code and are skipped.
function summarizeCpuProfile(profile, top = 4) {
  const nodes = (profile && Array.isArray(profile.nodes)) ? profile.nodes : [];
  const samples = (profile && Array.isArray(profile.samples)) ? profile.samples.length : 0;
  if (!nodes.length || !samples) return [];
  const byFn = new Map();
  let total = 0;
  for (const n of nodes) {
    const hits = Number(n.hitCount) || 0;
    total += hits;
    const cf = n.callFrame || {};
    const fn = cf.functionName || '(anonymous)';
    if (fn === '(idle)' || fn === '(program)' || fn === '(root)') continue;
    const file = String(cf.url || '').replace(/^file:\/\//, '').split(/[\\/]/).slice(-2).join('/');
    const key = file ? `${fn} ${file}:${(Number(cf.lineNumber) || 0) + 1}` : fn;
    byFn.set(key, (byFn.get(key) || 0) + hits);
  }
  if (!total) return [];
  return [...byFn.entries()].sort((a, b) => b[1] - a[1]).slice(0, top)
    .map(([key, hits]) => ({ fn: key, pct: Math.round((hits / total) * 100) }))
    .filter((t) => t.pct > 0);
}

module.exports = { bindSettings, envForced, enabled, log, issue, fail, redact, summarizeCpuProfile };
