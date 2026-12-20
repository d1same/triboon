'use strict';

// Zero-dependency in-place app updater for packaged Windows Triboon Server installs.
//
// Why this exists: Windows 11 Smart App Control blocks unsigned Inno Setup .exe wrappers even when
// SHA-256 checksums match. An installed Triboon Windows service already runs under the OpenJS
// Foundation Authenticode-signed node.exe as LocalSystem, so normal JS/HTML/CSS updates can be
// fetched as a checksum-verified tar.gz bundle (zero executables), syntax-checked with the running
// node.exe, swapped atomically with automatic rollback, and activated via a clean service restart.

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const https = require('node:https');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const REPO = 'd1same/triboon';
const LATEST_PAGE_URL = `https://github.com/${REPO}/releases/latest`;
const LATEST_API_URL = `https://api.github.com/repos/${REPO}/releases/latest`;
const ALLOWED_HOSTS = new Set([
  'github.com',
  'api.github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
]);

const MAX_ARCHIVE_BYTES = 25 * 1024 * 1024; // 25 MiB compressed cap (typical bundle is ~1.5 MiB)
const MAX_TAR_BYTES = 64 * 1024 * 1024; // 64 MiB uncompressed cap (gzip-bomb guard)
const MAX_SUMS_BYTES = 256 * 1024; // 256 KiB SHA256SUMS.txt cap
const CHECK_CACHE_MS = 5 * 60 * 1000;

const ALLOWED_WEB_EXTS = new Set([
  '.html', '.css', '.js', '.svg', '.png', '.ico', '.webp', '.jpg', '.jpeg', '.woff2', '.json', '.txt', '.webmanifest',
]);
const RUNTIME_LOCK_KEYS = ['node', 'winsw', 'ffmpeg', 'ytDlp', 'alass'];

let _checkCache = { at: 0, key: '', data: null };
let _state = { inProgress: false, stage: 'idle', lastError: null, lastUpdatedTo: null };

function compareSemver(a, b) {
  const pa = String(a || '').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) < (pb[i] || 0) ? -1 : 1;
  }
  return 0;
}

function normalizeTag(raw) {
  const s = String(raw || '').trim();
  const m = /^(v?\d+\.\d+\.\d+)$/.exec(s);
  if (!m) return '';
  return m[1].startsWith('v') ? m[1] : `v${m[1]}`;
}

function isAllowedBundlePath(relPath) {
  if (typeof relPath !== 'string' || !relPath || relPath.length > 240) return false;
  if (relPath.includes('\0') || relPath.includes('\\') || relPath.includes(':')) return false;
  if (relPath.startsWith('/') || relPath.endsWith('/')) return false;
  const parts = relPath.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) return false;

  if (relPath === 'package.json' || relPath === 'LICENSE' || relPath === 'THIRD-PARTY-NOTICES.md') {
    return true;
  }
  if (relPath === 'licenses/THIRD-PARTY-NOTICES.md' || relPath === 'licenses/windows-dependencies.lock.json') {
    return true;
  }
  if (parts[0] === 'server' && parts.length === 2 && /^[a-zA-Z0-9._-]+\.js$/.test(parts[1])) {
    return true;
  }
  if (parts[0] === 'web' && parts.length >= 2) {
    const ext = path.posix.extname(parts[parts.length - 1]).toLowerCase();
    if (!ALLOWED_WEB_EXTS.has(ext)) return false;
    return parts.slice(1).every((seg) => /^[a-zA-Z0-9._-]+$/.test(seg));
  }
  return false;
}

function writeOctal(buf, offset, length, value) {
  const s = Math.max(0, Math.floor(value)).toString(8).padStart(length - 1, '0');
  buf.write(s.slice(-(length - 1)), offset, length - 1, 'ascii');
  buf[offset + length - 1] = 0;
}

function parseOctal(buf, offset, length) {
  const raw = buf.toString('ascii', offset, offset + length).replace(/\0.*$/, '').trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/.test(raw)) throw new Error(`Invalid tar octal field: ${raw}`);
  return parseInt(raw, 8);
}

function splitTarPath(relPath) {
  if (Buffer.byteLength(relPath, 'utf8') <= 100) return { prefix: '', name: relPath };
  const idx = relPath.lastIndexOf('/');
  if (idx > 0) {
    const prefix = relPath.slice(0, idx);
    const name = relPath.slice(idx + 1);
    if (Buffer.byteLength(prefix, 'utf8') <= 155 && Buffer.byteLength(name, 'utf8') <= 100) {
      return { prefix, name };
    }
  }
  throw new Error(`Tar path exceeds POSIX ustar limits: ${relPath}`);
}

function packUstarTarGz(entries) {
  const sorted = [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const chunks = [];
  const fixedMtime = 1577836800; // 2020-01-01T00:00:00Z for deterministic archives

  for (const entry of sorted) {
    if (!isAllowedBundlePath(entry.path)) {
      throw new Error(`Disallowed bundle path: ${entry.path}`);
    }
    const content = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content);
    const { prefix, name } = splitTarPath(entry.path);
    const header = Buffer.alloc(512, 0);
    header.write(name, 0, 100, 'utf8');
    writeOctal(header, 100, 8, 0o644);
    writeOctal(header, 108, 8, 0);
    writeOctal(header, 116, 8, 0);
    writeOctal(header, 124, 12, content.length);
    writeOctal(header, 136, 12, fixedMtime);
    header.fill(0x20, 148, 156); // checksum placeholder
    header[156] = 0x30; // '0' regular file
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    if (prefix) header.write(prefix, 345, 155, 'utf8');

    let sum = 0;
    for (let i = 0; i < 512; i++) sum += header[i];
    const chk = sum.toString(8).padStart(6, '0');
    header.write(chk, 148, 6, 'ascii');
    header[154] = 0;
    header[155] = 0x20;

    chunks.push(header);
    if (content.length > 0) {
      chunks.push(content);
      const pad = (512 - (content.length % 512)) % 512;
      if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
    }
  }
  chunks.push(Buffer.alloc(1024, 0)); // two zero blocks end-of-archive marker
  const tarBuf = Buffer.concat(chunks);
  return zlib.gzipSync(tarBuf, { level: 9, mtime: 0 });
}

function unpackUstarTarGz(gzBuf, opts = {}) {
  const maxBytes = opts.maxTarBytes || MAX_TAR_BYTES;
  let tarBuf;
  try {
    tarBuf = zlib.gunzipSync(gzBuf, { maxOutputLength: maxBytes });
  } catch (err) {
    throw new Error(`Bundle decompression failed: ${err.message}`);
  }
  if (tarBuf.length < 512 || tarBuf.length % 512 !== 0) {
    throw new Error('Invalid tar archive block alignment');
  }

  const files = new Map();
  let offset = 0;
  let zeroBlocks = 0;

  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512);
    offset += 512;

    let allZero = true;
    for (let i = 0; i < 512; i++) {
      if (header[i] !== 0) { allZero = false; break; }
    }
    if (allZero) {
      zeroBlocks++;
      if (zeroBlocks >= 2) break;
      continue;
    }
    zeroBlocks = 0;

    const storedSum = parseOctal(header, 148, 8);
    let calcSum = 0;
    for (let i = 0; i < 512; i++) {
      calcSum += (i >= 148 && i < 156) ? 0x20 : header[i];
    }
    if (storedSum !== calcSum) {
      throw new Error('Tar header checksum mismatch');
    }

    const typeByte = header[156];
    const typeFlag = typeByte === 0 ? '0' : String.fromCharCode(typeByte);
    const nameRaw = header.toString('utf8', 0, 100).replace(/\0.*$/, '');
    const prefixRaw = header.toString('utf8', 345, 500).replace(/\0.*$/, '');
    const fullName = (prefixRaw ? `${prefixRaw}/${nameRaw}` : nameRaw).replace(/^\.\//, '');
    const size = parseOctal(header, 124, 12);

    if (size < 0 || offset + size > tarBuf.length) {
      throw new Error(`Tar entry size out of bounds: ${fullName}`);
    }

    const data = Buffer.from(tarBuf.subarray(offset, offset + size));
    const padded = Math.ceil(size / 512) * 512;
    offset += padded;

    if (typeFlag === '5') continue; // directories are created from validated file paths
    if (typeFlag !== '0') {
      throw new Error(`Disallowed tar entry type '${typeFlag}' for ${fullName}`);
    }
    if (!isAllowedBundlePath(fullName)) {
      throw new Error(`Disallowed path in update bundle: ${fullName}`);
    }
    if (files.has(fullName)) {
      throw new Error(`Duplicate entry in update bundle: ${fullName}`);
    }
    files.set(fullName, data);
  }

  for (const required of ['package.json', 'server/index.js', 'web/index.html']) {
    if (!files.has(required)) {
      throw new Error(`Update bundle is missing required file: ${required}`);
    }
  }
  return files;
}

function collectAppBundleEntries(repoRoot) {
  const entries = [];
  const addFile = (srcRel, destRel = srcRel) => {
    const abs = path.join(repoRoot, srcRel);
    if (!fs.existsSync(abs)) return;
    entries.push({ path: destRel, content: fs.readFileSync(abs) });
  };

  addFile('package.json');
  addFile('LICENSE');
  addFile('THIRD-PARTY-NOTICES.md');
  addFile('THIRD-PARTY-NOTICES.md', 'licenses/THIRD-PARTY-NOTICES.md');
  addFile('installer/windows/dependencies.lock.json', 'licenses/windows-dependencies.lock.json');

  const serverDir = path.join(repoRoot, 'server');
  for (const name of fs.readdirSync(serverDir).sort()) {
    const abs = path.join(serverDir, name);
    if (fs.statSync(abs).isFile() && name.endsWith('.js')) {
      entries.push({ path: `server/${name}`, content: fs.readFileSync(abs) });
    }
  }

  const walkWeb = (dir, relBase) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const abs = path.join(dir, name);
      const rel = `${relBase}/${name}`;
      const st = fs.statSync(abs);
      if (st.isDirectory()) {
        walkWeb(abs, rel);
      } else if (st.isFile() && isAllowedBundlePath(rel)) {
        entries.push({ path: rel, content: fs.readFileSync(abs) });
      }
    }
  };
  walkWeb(path.join(repoRoot, 'web'), 'web');
  return entries;
}

function buildAppBundle(repoRoot) {
  const entries = collectAppBundleEntries(repoRoot);
  return packUstarTarGz(entries);
}

function parseSha256Sums(text, filename) {
  const target = String(filename || '').toLowerCase();
  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const m = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(trimmed);
    if (m && m[2].trim().toLowerCase() === target) {
      return m[1].toLowerCase();
    }
  }
  return null;
}

function isRunningInContainer(opts = {}) {
  if (typeof opts.inContainer === 'boolean') return opts.inContainer;
  if (process.env.TRIBOON_CONTAINER === '1' || process.env.TRIBOON_CONTAINER === 'true') return true;
  try {
    if (fs.existsSync('/.dockerenv')) return true;
  } catch {}
  return false;
}

function detectSelfUpdateSupport(opts = {}) {
  const appRoot = path.resolve(opts.appRoot || path.join(__dirname, '..'));
  const platform = opts.platform || process.platform;

  if (isRunningInContainer(opts)) {
    return { supported: false, reason: 'container', appRoot };
  }
  if (!opts.allowGitCheckout && fs.existsSync(path.join(appRoot, '.git'))) {
    return { supported: false, reason: 'git-checkout', appRoot };
  }
  if (platform !== 'win32' && !opts.allowNonWindows) {
    return { supported: false, reason: 'unsupported-platform', appRoot };
  }
  if (!opts.skipServiceFilesCheck) {
    const hasExe = fs.existsSync(path.join(appRoot, 'triboon-service.exe'));
    const hasXml = fs.existsSync(path.join(appRoot, 'triboon-service.xml'));
    if (!hasExe || !hasXml) {
      return { supported: false, reason: 'not-packaged-service', appRoot };
    }
  }
  // Probe writeability inside appRoot so a non-elevated user launch gets a clean status.
  const probePath = path.join(appRoot, `.triboon-write-probe-${process.pid}-${Date.now()}`);
  try {
    fs.writeFileSync(probePath, '');
    fs.unlinkSync(probePath);
  } catch {
    return { supported: false, reason: 'read-only-install', appRoot };
  }
  return { supported: true, reason: 'windows-service', appRoot };
}

function assertAllowedHttpsUrl(rawUrl) {
  const u = new URL(rawUrl);
  if (u.protocol !== 'https:') throw new Error(`Refusing non-HTTPS URL: ${rawUrl}`);
  if (!ALLOWED_HOSTS.has(u.hostname.toLowerCase())) {
    throw new Error(`Refusing untrusted update host: ${u.hostname}`);
  }
  return u;
}

function httpsFetchBuffer(rawUrl, opts = {}) {
  const maxBytes = opts.maxBytes || MAX_ARCHIVE_BYTES;
  const maxRedirects = opts.maxRedirects ?? 6;
  const timeoutMs = opts.timeoutMs || 25000;
  const headers = { 'user-agent': 'triboon-server', ...(opts.headers || {}) };

  return new Promise((resolve, reject) => {
    const go = (currentUrl, redirectsLeft) => {
      let parsed;
      try {
        parsed = assertAllowedHttpsUrl(currentUrl);
      } catch (e) {
        return reject(e);
      }
      const req = https.get(parsed, { headers, timeout: timeoutMs }, (res) => {
        const sc = res.statusCode || 0;
        if (sc >= 300 && sc < 400 && res.headers.location) {
          res.resume();
          if (redirectsLeft <= 0) return reject(new Error('Too many redirects'));
          const next = new URL(res.headers.location, parsed).toString();
          if (opts.stopAtReleaseTag && /^https:\/\/github\.com\/d1same\/triboon\/releases\/tag\/v\d+\.\d+\.\d+$/.test(next)) {
            return resolve({ statusCode: sc, finalUrl: next, body: Buffer.alloc(0) });
          }
          return go(next, redirectsLeft - 1);
        }
        const chunks = [];
        let total = 0;
        let settled = false;
        const failRes = (err) => {
          if (settled) return;
          settled = true;
          reject(err);
        };
        res.on('data', (chunk) => {
          if (settled) return;
          total += chunk.length;
          if (total > maxBytes) {
            const limitErr = new Error(`Update download exceeded ${maxBytes} bytes limit`);
            req.destroy(limitErr);
            failRes(limitErr);
            return;
          }
          chunks.push(chunk);
        });
        res.on('error', (err) => failRes(err || new Error('Update download stream error')));
        res.on('aborted', () => failRes(new Error('Update download aborted before completion')));
        res.on('close', () => {
          if (!settled && !res.complete) failRes(new Error('Update download closed before completion'));
        });
        res.on('end', () => {
          if (settled) return;
          if (!res.complete) return failRes(new Error('Update download ended incomplete'));
          settled = true;
          if (sc !== 200) {
            return reject(new Error(`HTTP ${sc} from ${parsed.hostname}`));
          }
          resolve({ statusCode: sc, finalUrl: currentUrl, body: Buffer.concat(chunks) });
        });
      });
      req.on('timeout', () => req.destroy(new Error('Update download timed out')));
      req.on('error', reject);
    };
    go(rawUrl, maxRedirects);
  });
}

async function resolveLatestTag(opts = {}) {
  const fetcher = opts.fetchBuffer || httpsFetchBuffer;
  // Primary: follow /releases/latest redirect (no GitHub API rate-limit consumption).
  try {
    const res = await fetcher(LATEST_PAGE_URL, { maxBytes: MAX_SUMS_BYTES, stopAtReleaseTag: true });
    const m = /\/releases\/tag\/(v\d+\.\d+\.\d+)$/.exec(res.finalUrl || '');
    if (m) return m[1];
  } catch {}
  // Fallback: GitHub Releases API.
  const apiRes = await fetcher(LATEST_API_URL, {
    maxBytes: MAX_SUMS_BYTES,
    headers: { accept: 'application/vnd.github+json' },
  });
  const parsed = JSON.parse(apiRes.body.toString('utf8'));
  const tag = normalizeTag(parsed && parsed.tag_name);
  if (!tag) throw new Error('Could not resolve latest Triboon release tag');
  return tag;
}

function compareRuntimeLocks(installedLockPath, stagedLockBuf) {
  if (!stagedLockBuf) return { runtimeUpdateAvailable: false, changedRuntimes: [] };
  try {
    if (!fs.existsSync(installedLockPath)) return { runtimeUpdateAvailable: false, changedRuntimes: [] };
    const installed = JSON.parse(fs.readFileSync(installedLockPath, 'utf8'));
    const staged = JSON.parse(stagedLockBuf.toString('utf8'));
    const changed = [];
    for (const key of RUNTIME_LOCK_KEYS) {
      const a = installed && installed.artifacts && installed.artifacts[key] && installed.artifacts[key].sha256;
      const b = staged && staged.artifacts && staged.artifacts[key] && staged.artifacts[key].sha256;
      if (a && b && String(a).toLowerCase() !== String(b).toLowerCase()) changed.push(key);
    }
    return { runtimeUpdateAvailable: changed.length > 0, changedRuntimes: changed };
  } catch {
    return { runtimeUpdateAvailable: false, changedRuntimes: [] };
  }
}

function checkNodeEngineCompatible(stagedPkg, runningNodeVersion = process.versions.node) {
  const req = stagedPkg && stagedPkg.engines && stagedPkg.engines.node;
  if (!req) return true;
  const m = />=\s*(\d+)/.exec(String(req));
  if (!m) return true;
  const minMajor = parseInt(m[1], 10);
  const curMajor = parseInt(String(runningNodeVersion || '0').split('.')[0], 10) || 0;
  return curMajor >= minMajor;
}

function retryFsOp(fn, attempts = 6, delayMs = 60) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return fn();
    } catch (err) {
      lastErr = err;
      if (!err || (err.code !== 'EPERM' && err.code !== 'EBUSY' && err.code !== 'EACCES') || i === attempts - 1) {
        throw err;
      }
      const waitMs = delayMs * (i + 1);
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs); }
      catch {
        const until = Date.now() + waitMs;
        while (Date.now() < until) { /* fallback if SharedArrayBuffer unavailable */ }
      }
    }
  }
  throw lastErr;
}

function copyTreeSync(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const s = path.join(srcDir, entry.name);
    const d = path.join(dstDir, entry.name);
    if (entry.isDirectory()) copyTreeSync(s, d);
    else if (entry.isFile()) retryFsOp(() => fs.copyFileSync(s, d));
  }
}

function getCurrentVersion(appRoot) {
  try {
    return JSON.parse(fs.readFileSync(path.join(appRoot, 'package.json'), 'utf8')).version || '';
  } catch {
    return '';
  }
}

async function checkForServerUpdate(opts = {}) {
  const support = detectSelfUpdateSupport(opts);
  const currentVersion = opts.currentVersion || getCurrentVersion(support.appRoot);
  const cacheKey = `${support.appRoot}:${currentVersion}:${support.supported}:${support.reason}`;
  const now = Date.now();
  if (!opts.fresh && !opts.fetchBuffer && _checkCache.data && _checkCache.key === cacheKey && now - _checkCache.at < CHECK_CACHE_MS) {
    return { ..._checkCache.data, inProgress: _state.inProgress, stage: _state.stage, lastError: _state.lastError };
  }

  const base = {
    supported: support.supported,
    reason: support.reason,
    currentVersion,
    latestVersion: '',
    latestTag: '',
    updateAvailable: false,
    bundleAvailable: false,
    inProgress: _state.inProgress,
    stage: _state.stage,
    lastError: _state.lastError,
    releaseUrl: `https://github.com/${REPO}/releases/latest`,
    fallbackInstallerUrl: `https://github.com/${REPO}/releases/latest/download/Triboon-Windows-Server.exe`,
  };

  try {
    const fetcher = opts.fetchBuffer || httpsFetchBuffer;
    const tag = await resolveLatestTag({ fetchBuffer: fetcher });
    const latestVersion = tag.replace(/^v/i, '');
    const sumsUrl = `https://github.com/${REPO}/releases/download/${tag}/SHA256SUMS.txt`;
    let bundleAvailable = false;
    try {
      const sumsRes = await fetcher(sumsUrl, { maxBytes: MAX_SUMS_BYTES });
      bundleAvailable = !!parseSha256Sums(sumsRes.body.toString('utf8'), `triboon-app-${tag}.tar.gz`);
    } catch {}
    const result = {
      ...base,
      latestTag: tag,
      latestVersion,
      updateAvailable: !!(currentVersion && latestVersion && compareSemver(currentVersion, latestVersion) < 0),
      bundleAvailable,
      releaseUrl: `https://github.com/${REPO}/releases/tag/${tag}`,
    };
    if (!opts.fetchBuffer) _checkCache = { at: now, key: cacheKey, data: result };
    return result;
  } catch (err) {
    return { ...base, checkError: err.message };
  }
}

function assertPlaybackIdle(isPlaybackActive) {
  if (!isPlaybackActive?.()) return;
  const err = new Error('Someone is watching. Try updating again after playback stops.');
  err.statusCode = 409;
  err.code = 'PLAYBACK_ACTIVE';
  throw err;
}

async function applyServerUpdate(opts = {}) {
  assertPlaybackIdle(opts.isPlaybackActive);
  const support = detectSelfUpdateSupport(opts);
  if (!support.supported) {
    const err = new Error(`In-place server update is not supported on this install (${support.reason})`);
    err.statusCode = 400;
    throw err;
  }
  if (_state.inProgress || _state.stage === 'restarting') {
    const err = new Error('A server update is already in progress');
    err.statusCode = 409;
    throw err;
  }

  const appRoot = support.appRoot;
  const currentVersion = opts.currentVersion || getCurrentVersion(appRoot);
  const fetcher = opts.fetchBuffer || httpsFetchBuffer;
  const nodeExe = opts.nodePath || process.execPath;
  const stagingDir = path.join(appRoot, `.update-staging-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
  const backupDir = path.join(appRoot, '.update-backup');

  _state = { inProgress: true, stage: 'resolving', lastError: null, lastUpdatedTo: null };
  let swapped = false;
  const oldDirs = [];

  try {
    const tag = opts.tag ? normalizeTag(opts.tag) : await resolveLatestTag({ fetchBuffer: fetcher });
    if (!tag) throw new Error('Invalid target release tag');
    const targetVersion = tag.replace(/^v/i, '');

    if (!opts.allowSameOrOlder && currentVersion && compareSemver(targetVersion, currentVersion) <= 0) {
      const err = new Error(`Server is already up to date (current v${currentVersion}, latest ${tag})`);
      err.statusCode = 400;
      throw err;
    }

    _state.stage = 'verifying-checksum';
    const bundleName = `triboon-app-${tag}.tar.gz`;
    const sumsUrl = `https://github.com/${REPO}/releases/download/${tag}/SHA256SUMS.txt`;
    const bundleUrl = `https://github.com/${REPO}/releases/download/${tag}/${bundleName}`;

    const sumsRes = await fetcher(sumsUrl, { maxBytes: MAX_SUMS_BYTES });
    const expectedSha = parseSha256Sums(sumsRes.body.toString('utf8'), bundleName);
    if (!expectedSha) {
      throw new Error(`Release ${tag} does not include an in-place app bundle (${bundleName}) in SHA256SUMS.txt`);
    }

    _state.stage = 'downloading';
    const bundleRes = await fetcher(bundleUrl, { maxBytes: MAX_ARCHIVE_BYTES });
    const actualSha = crypto.createHash('sha256').update(bundleRes.body).digest('hex');
    if (actualSha !== expectedSha) {
      throw new Error(`SHA-256 mismatch for ${bundleName} (expected ${expectedSha.slice(0, 12)}…, got ${actualSha.slice(0, 12)}…)`);
    }

    _state.stage = 'extracting';
    const files = unpackUstarTarGz(bundleRes.body, { maxTarBytes: opts.maxTarBytes });
    const stagedPkg = JSON.parse(files.get('package.json').toString('utf8'));
    if (String(stagedPkg.version || '') !== targetVersion) {
      throw new Error(`Bundle package.json version (${stagedPkg.version}) does not match release tag (${tag})`);
    }
    if (!checkNodeEngineCompatible(stagedPkg, opts.nodeVersion || process.versions.node)) {
      throw new Error(`Release ${tag} requires Node ${stagedPkg.engines.node}; please run the Windows Server installer to upgrade the bundled Node runtime.`);
    }

    const runtimeCheck = compareRuntimeLocks(
      path.join(appRoot, 'licenses', 'windows-dependencies.lock.json'),
      files.get('licenses/windows-dependencies.lock.json')
    );

    fs.mkdirSync(stagingDir, { recursive: true });
    for (const [rel, buf] of files.entries()) {
      const dest = path.join(stagingDir, ...rel.split('/'));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, buf);
    }

    // Preflight: syntax-check every staged server/*.js using the running signed node.exe.
    if (!opts.skipSyntaxCheck) {
      _state.stage = 'preflight-check';
      for (const rel of files.keys()) {
        if (rel.startsWith('server/') && rel.endsWith('.js')) {
          const filePath = path.join(stagingDir, ...rel.split('/'));
          execFileSync(nodeExe, ['--check', filePath], { stdio: 'pipe', timeout: 15000 });
        }
      }
    }

    // A viewer may have started during the download or synchronous syntax checks. Let
    // pending heartbeats run before the final check. No awaits between here and the swap.
    if (opts.isPlaybackActive) {
      await new Promise((resolve) => setImmediate(resolve));
      assertPlaybackIdle(opts.isPlaybackActive);
    }

    // Snapshot current app code for instant automatic rollback if anything fails mid-swap.
    _state.stage = 'backing-up';
    retryFsOp(() => fs.rmSync(backupDir, { recursive: true, force: true }));
    fs.mkdirSync(backupDir, { recursive: true });
    for (const dirName of ['server', 'web']) {
      const src = path.join(appRoot, dirName);
      if (fs.existsSync(src)) copyTreeSync(src, path.join(backupDir, dirName));
    }
    for (const rel of ['package.json', 'LICENSE', 'THIRD-PARTY-NOTICES.md', 'licenses/THIRD-PARTY-NOTICES.md', 'licenses/windows-dependencies.lock.json']) {
      const src = path.join(appRoot, ...rel.split('/'));
      if (fs.existsSync(src)) {
        const dst = path.join(backupDir, ...rel.split('/'));
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        retryFsOp(() => fs.copyFileSync(src, dst));
      }
    }

    // Swap staged server/, web/, and metadata files into appRoot (never touching data/, node.exe, bin/, or xml).
    _state.stage = 'applying';
    swapped = true;
    for (const dirName of ['server', 'web']) {
      const liveDir = path.join(appRoot, dirName);
      const stagedSub = path.join(stagingDir, dirName);
      const oldTmp = path.join(appRoot, `.update-old-${dirName}-${Date.now()}`);
      if (fs.existsSync(liveDir)) {
        retryFsOp(() => fs.renameSync(liveDir, oldTmp));
        oldDirs.push({ dirName, oldTmp });
      }
      retryFsOp(() => fs.renameSync(stagedSub, liveDir));
    }

    for (const rel of ['package.json', 'LICENSE', 'THIRD-PARTY-NOTICES.md', 'licenses/THIRD-PARTY-NOTICES.md', 'licenses/windows-dependencies.lock.json']) {
      const stagedFile = path.join(stagingDir, ...rel.split('/'));
      if (!fs.existsSync(stagedFile)) continue;
      const liveFile = path.join(appRoot, ...rel.split('/'));
      fs.mkdirSync(path.dirname(liveFile), { recursive: true });
      retryFsOp(() => fs.copyFileSync(stagedFile, liveFile));
    }

    for (const { oldTmp } of oldDirs) {
      try { retryFsOp(() => fs.rmSync(oldTmp, { recursive: true, force: true })); } catch {}
    }

    _checkCache = { at: 0, key: '', data: null };
    _state = { inProgress: false, stage: 'restarting', lastError: null, lastUpdatedTo: targetVersion };

    return {
      ok: true,
      from: currentVersion,
      to: targetVersion,
      tag,
      sha256: actualSha,
      restarting: true,
      runtimeUpdateAvailable: runtimeCheck.runtimeUpdateAvailable,
      changedRuntimes: runtimeCheck.changedRuntimes,
    };
  } catch (err) {
    const rollbackErrors = [];
    if (swapped) {
      const restoredDirs = new Set();
      // First restore any already-moved original directories atomically via renameSync.
      for (const { dirName, oldTmp } of [...oldDirs].reverse()) {
        if (!fs.existsSync(oldTmp)) continue;
        const live = path.join(appRoot, dirName);
        try {
          if (fs.existsSync(live)) retryFsOp(() => fs.rmSync(live, { recursive: true, force: true }));
          retryFsOp(() => fs.renameSync(oldTmp, live));
          restoredDirs.add(dirName);
        } catch (rbErr) {
          rollbackErrors.push(`${dirName} rename rollback failed: ${rbErr && rbErr.message ? rbErr.message : rbErr}`);
        }
      }
      if (fs.existsSync(backupDir)) {
        for (const dirName of ['server', 'web']) {
          if (restoredDirs.has(dirName)) continue;
          const bk = path.join(backupDir, dirName);
          const live = path.join(appRoot, dirName);
          if (!fs.existsSync(bk)) continue;
          try {
            if (fs.existsSync(live)) retryFsOp(() => fs.rmSync(live, { recursive: true, force: true }));
            copyTreeSync(bk, live);
          } catch (rbErr) {
            rollbackErrors.push(`${dirName} copy rollback failed: ${rbErr && rbErr.message ? rbErr.message : rbErr}`);
          }
        }
        for (const rel of ['package.json', 'LICENSE', 'THIRD-PARTY-NOTICES.md', 'licenses/THIRD-PARTY-NOTICES.md', 'licenses/windows-dependencies.lock.json']) {
          const bk = path.join(backupDir, ...rel.split('/'));
          if (!fs.existsSync(bk)) continue;
          try {
            const live = path.join(appRoot, ...rel.split('/'));
            fs.mkdirSync(path.dirname(live), { recursive: true });
            retryFsOp(() => fs.copyFileSync(bk, live));
          } catch (rbErr) {
            rollbackErrors.push(`${rel} rollback failed: ${rbErr && rbErr.message ? rbErr.message : rbErr}`);
          }
        }
      }
    }
    if (rollbackErrors.length) {
      const rbSummary = rollbackErrors.join('; ');
      err.rollbackError = rbSummary;
      err.message = `${err.message} (rollback incomplete: ${rbSummary})`;
    }
    _state = err.code === 'PLAYBACK_ACTIVE' && !swapped
      ? { inProgress: false, stage: 'idle', lastError: null, lastUpdatedTo: null }
      : { inProgress: false, stage: 'error', lastError: err.message, lastUpdatedTo: null };
    throw err;
  } finally {
    try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch {}
  }
}

function resetSelfUpdateStateForTest() {
  _checkCache = { at: 0, key: '', data: null };
  _state = { inProgress: false, stage: 'idle', lastError: null, lastUpdatedTo: null };
}

module.exports = {
  REPO,
  ALLOWED_HOSTS,
  MAX_ARCHIVE_BYTES,
  MAX_TAR_BYTES,
  compareSemver,
  normalizeTag,
  isAllowedBundlePath,
  packUstarTarGz,
  unpackUstarTarGz,
  collectAppBundleEntries,
  buildAppBundle,
  parseSha256Sums,
  detectSelfUpdateSupport,
  compareRuntimeLocks,
  checkNodeEngineCompatible,
  resolveLatestTag,
  checkForServerUpdate,
  applyServerUpdate,
  resetSelfUpdateStateForTest,
};
