#!/usr/bin/env node
'use strict';

// One-command local Roku channel packager & signer (zero runtime npm dependencies).
//
// Why local? Roku has no public Store Publishing REST API and requires signing `.pkg`
// files on a physical Roku device in Developer Mode (or Roku Cloud Emulator). This script:
//   1. Builds a clean POSIX forward-slash zip (`dist/roku/Triboon-Roku-vX.Y.Z.zip`).
//   2. Presses Home via ECP (:8060) so an active dev channel doesn't block replacement.
//   3. Sideloads the zip to your Roku (`POST /plugin_install` with HTTP Digest Auth).
//   4. Triggers Roku's Application Packager (`POST /plugin_package`) with your signing password.
//   5. Downloads the signed `dist/roku/Triboon-Roku-vX.Y.Z.pkg` (+ `.sha256`).
//   6. Opens the Roku Developer Dashboard and reveals the `.pkg` for 1-drop upload.
//
// Usage:
//   $env:ROKU_HOST = "192.168.1.50"
//   $env:ROKU_DEV_PASSWORD = "<dev-mode-password>"
//   $env:ROKU_SIGNING_PASSWORD = "<genkey-signing-password>"
//   npm run release:roku
//
// Flags:
//   --host <ip>            Roku LAN IP/hostname (or ROKU_HOST / ROKU_IP)
//   --dev-pass <pw>        Roku Developer Mode password (or ROKU_DEV_PASSWORD)
//   --signing-pass <pw>    Roku signing key password (or ROKU_SIGNING_PASSWORD)
//   --user <name>          Roku dev username (default: rokudev / ROKU_DEV_USER)
//   --out-dir <dir>        Output directory (default: dist/roku)
//   --zip-only             Only build the POSIX zip (no Roku device required)
//   --sideload-only        Build zip and sideload to Roku without signing a .pkg
//   --no-open              Do not open the browser / file explorer after packaging

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawn } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const ROKU_DIR = path.join(REPO_ROOT, 'clients', 'roku');
const RAW_ROKU_CHANNEL_ID = String(process.env.ROKU_CHANNEL_ID || '896950').trim() || '896950';
const ROKU_CHANNEL_ID = /^\d+$/.test(RAW_ROKU_CHANNEL_ID) ? RAW_ROKU_CHANNEL_ID : '896950';
const ROKU_DASHBOARD_URL = `https://developer.roku.com/apps/public/${ROKU_CHANNEL_ID}/package`;
const ROKU_INCLUDE = ['manifest', 'source', 'components', 'images', 'fonts'];
const ROKU_EXCLUDED_REL = new Set(['images/icon-store-540x405.png']);

// --- CRC32 + pure Node POSIX ZIP builder (always '/' separators so Roku accepts it on Windows) ---

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function collectRokuFiles(rokuDir = ROKU_DIR) {
  const entries = [];
  function walk(absPath, relPosix) {
    const st = fs.statSync(absPath);
    if (st.isDirectory()) {
      for (const name of fs.readdirSync(absPath).sort()) {
        walk(path.join(absPath, name), relPosix ? `${relPosix}/${name}` : name);
      }
      return;
    }
    if (ROKU_EXCLUDED_REL.has(relPosix)) return;
    entries.push({ rel: relPosix, abs: absPath, data: fs.readFileSync(absPath), mtime: st.mtime });
  }
  for (const item of ROKU_INCLUDE) {
    const abs = path.join(rokuDir, item);
    if (!fs.existsSync(abs)) throw new Error(`Missing required Roku channel entry: ${item}`);
    walk(abs, item);
  }
  return entries;
}

function dosTimeDate(date) {
  const d = date instanceof Date ? date : new Date();
  const year = Math.max(1980, Math.min(2107, d.getFullYear()));
  const dosTime = ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((d.getSeconds() >> 1) & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0x0f) << 5) | (d.getDate() & 0x1f);
  return { dosTime, dosDate };
}

function buildZipBuffer(entries) {
  const localChunks = [];
  const centralChunks = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.rel.replace(/\\/g, '/'), 'utf8');
    const raw = entry.data;
    const compressed = zlib.deflateRawSync(raw, { level: 6 });
    const useDeflate = compressed.length < raw.length;
    const body = useDeflate ? compressed : raw;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(raw);
    const { dosTime, dosDate } = dosTimeDate(entry.mtime);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);

    localChunks.push(local, nameBuf, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);

    centralChunks.push(central, nameBuf);
    offset += local.length + nameBuf.length + body.length;
  }

  const centralDir = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, centralDir, eocd]);
}

function buildRokuZipBuffer(rokuDir = ROKU_DIR) {
  const entries = collectRokuFiles(rokuDir);
  const rels = new Set(entries.map((e) => e.rel));
  for (const required of ['manifest', 'source/main.brs', 'components/MainScene.xml', 'fonts/Vazirmatn-Regular.ttf']) {
    if (!rels.has(required)) throw new Error(`Roku zip is missing required file: ${required}`);
  }
  return { buffer: buildZipBuffer(entries), entries };
}

function readRokuManifestVersion(rokuDir = ROKU_DIR) {
  const text = fs.readFileSync(path.join(rokuDir, 'manifest'), 'utf8');
  const get = (k) => {
    const m = new RegExp(`^${k}\\s*=\\s*(\\d+)\\s*$`, 'm').exec(text);
    return m ? m[1] : null;
  };
  const maj = get('major_version');
  const min = get('minor_version');
  const bld = get('build_version');
  if (maj == null || min == null || bld == null) {
    throw new Error('Could not parse major_version / minor_version / build_version from clients/roku/manifest');
  }
  return `${maj}.${min}.${bld}`;
}

// --- HTTP Digest Auth (RFC 7616 / RFC 2617, MD5 + SHA-256) ---

function parseDigestChallenge(header) {
  const raw = String(header || '').trim();
  if (!/^Digest\s+/i.test(raw)) return null;
  const body = raw.replace(/^Digest\s+/i, '');
  const out = {};
  const re = /([a-zA-Z0-9_-]+)=(?:"([^"]*)"|([^,\s]+))/g;
  let m;
  while ((m = re.exec(body)) !== null) {
    out[m[1].toLowerCase()] = m[2] !== undefined ? m[2] : m[3];
  }
  return out.realm !== undefined && out.nonce ? out : null;
}

function digestHash(alg, value) {
  const nodeAlg = /^sha-?256$/i.test(alg || '') ? 'sha256' : 'md5';
  return crypto.createHash(nodeAlg).update(value, 'utf8').digest('hex');
}

function buildDigestAuthHeader({ challenge, username, password, method, uri, nc = '00000001', cnonce }) {
  const algRaw = String(challenge.algorithm || 'MD5').toUpperCase();
  const baseAlg = algRaw.replace(/-SESS$/i, '');
  const clientNonce = cnonce || crypto.randomBytes(8).toString('hex');
  const ha1Base = digestHash(baseAlg, `${username}:${challenge.realm}:${password}`);
  const ha1 = /-SESS$/i.test(algRaw)
    ? digestHash(baseAlg, `${ha1Base}:${challenge.nonce}:${clientNonce}`)
    : ha1Base;
  const ha2 = digestHash(baseAlg, `${String(method || 'GET').toUpperCase()}:${uri}`);
  const qopList = String(challenge.qop || '').split(',').map((s) => s.trim()).filter(Boolean);
  const qop = qopList.includes('auth') ? 'auth' : (qopList[0] || '');
  const response = qop
    ? digestHash(baseAlg, `${ha1}:${challenge.nonce}:${nc}:${clientNonce}:${qop}:${ha2}`)
    : digestHash(baseAlg, `${ha1}:${challenge.nonce}:${ha2}`);

  const parts = [
    `username="${username}"`,
    `realm="${challenge.realm}"`,
    `nonce="${challenge.nonce}"`,
    `uri="${uri}"`,
    `response="${response}"`,
  ];
  if (challenge.algorithm) parts.push(`algorithm=${challenge.algorithm}`);
  if (challenge.opaque) parts.push(`opaque="${challenge.opaque}"`);
  if (qop) parts.push(`qop=${qop}`, `nc=${nc}`, `cnonce="${clientNonce}"`);
  return `Digest ${parts.join(', ')}`;
}

// --- Multipart form builder + HTTP helpers ---

function buildMultipartForm(fields, file) {
  const boundary = `----TriboonRoku${crypto.randomBytes(12).toString('hex')}`;
  const chunks = [];
  for (const [name, value] of Object.entries(fields || {})) {
    chunks.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${String(value)}\r\n`,
      'utf8',
    ));
  }
  if (file) {
    chunks.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${file.field}"; filename="${file.filename}"\r\nContent-Type: ${file.contentType || 'application/octet-stream'}\r\n\r\n`,
      'utf8',
    ));
    chunks.push(file.data);
    chunks.push(Buffer.from('\r\n', 'utf8'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat(chunks),
  };
}

function httpRequest({ host, port = 80, method = 'GET', path: reqPath = '/', headers = {}, body = null, timeoutMs = 60000 }) {
  return new Promise((resolve, reject) => {
    const reqHeaders = { Connection: 'close', ...headers };
    if (body && reqHeaders['Content-Length'] === undefined) {
      reqHeaders['Content-Length'] = Buffer.byteLength(body);
    }
    const req = http.request({ host, port, method, path: reqPath, headers: reqHeaders, agent: false, timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode || 0,
        headers: res.headers || {},
        body: Buffer.concat(chunks),
      }));
    });
    req.on('timeout', () => req.destroy(new Error(`Roku request timed out (${method} http://${host}:${port}${reqPath})`)));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function digestRequest({ host, port = 80, username, password, method, path: reqPath, headers = {}, body = null, timeoutMs = 60000 }) {
  // Always probe with lightweight GET first when sending a body so we obtain the Digest nonce
  // without uploading the archive twice.
  const probe = body
    ? await httpRequest({ host, port, method: 'GET', path: reqPath, timeoutMs: 15000 })
    : await httpRequest({ host, port, method, path: reqPath, headers, timeoutMs });

  if (probe.status !== 401 && !body) return probe;
  const challenge = parseDigestChallenge(probe.headers['www-authenticate']);
  if (!challenge) {
    if (!body) return probe;
    // Unauthenticated dev server (rare): send body directly.
    return httpRequest({ host, port, method, path: reqPath, headers, body, timeoutMs });
  }
  const auth = buildDigestAuthHeader({ challenge, username, password, method, uri: reqPath });
  const res = await httpRequest({
    host,
    port,
    method,
    path: reqPath,
    headers: { ...headers, Authorization: auth },
    body,
    timeoutMs,
  });
  if (res.status === 401) {
    throw new Error('Roku rejected Developer Mode credentials (HTTP 401). Check ROKU_DEV_PASSWORD / --dev-pass.');
  }
  return res;
}

function extractRokuMessage(html) {
  const s = String(html || '');
  const m = /<font[^>]*color=["']?red["']?[^>]*>([\s\S]*?)<\/font>/i.exec(s)
    || /Roku\.Message\.set\([^,]+,\s*'([^']+)'/i.exec(s)
    || /"message"\s*:\s*"([^"]+)"/i.exec(s);
  return m ? m[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim() : '';
}

function extractPkgPath(html) {
  const s = String(html || '');
  const m = /href=["']?(\/?pkgs\/[^"'\s>]+\.pkg)["']?/i.exec(s)
    || /(\/?pkgs\/[A-Za-z0-9._-]+\.pkg)/i.exec(s);
  if (!m) return null;
  const rel = m[1].startsWith('/') ? m[1] : `/${m[1]}`;
  if (rel.includes('..') || /[\r\n\\]/.test(rel)) return null;
  return rel;
}

function sanitizeHost(raw) {
  const h = String(raw || '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
  if (!h || /[\s@?#]/.test(h)) return null;
  const parts = h.split(':');
  const host = parts[0];
  const port = parts[1] ? Number(parts[1]) : 80;
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port };
}

function parseArgs(argv) {
  const out = {
    host: process.env.ROKU_HOST || process.env.ROKU_IP || '',
    user: process.env.ROKU_DEV_USER || 'rokudev',
    devPass: process.env.ROKU_DEV_PASSWORD || '',
    signingPass: process.env.ROKU_SIGNING_PASSWORD || '',
    outDir: path.join(REPO_ROOT, 'dist', 'roku'),
    zipOnly: false,
    sideloadOnly: false,
    open: true,
    ecpPort: 8060,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--host' && argv[i + 1]) out.host = argv[++i];
    else if (a === '--user' && argv[i + 1]) out.user = argv[++i];
    else if (a === '--dev-pass' && argv[i + 1]) out.devPass = argv[++i];
    else if (a === '--signing-pass' && argv[i + 1]) out.signingPass = argv[++i];
    else if (a === '--out-dir' && argv[i + 1]) out.outDir = path.resolve(argv[++i]);
    else if (a === '--ecp-port' && argv[i + 1]) out.ecpPort = Number(argv[++i]) || 8060;
    else if (a === '--zip-only') out.zipOnly = true;
    else if (a === '--sideload-only') out.sideloadOnly = true;
    else if (a === '--no-open') out.open = false;
    else if (a === '--help' || a === '-h') out.help = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return out;
}

function openExternalTarget(pkgPath) {
  try {
    if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', ROKU_DASHBOARD_URL], { detached: true, stdio: 'ignore' }).unref();
      if (pkgPath) spawn('explorer.exe', [`/select,${pkgPath}`], { detached: true, stdio: 'ignore' }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [ROKU_DASHBOARD_URL], { detached: true, stdio: 'ignore' }).unref();
      if (pkgPath) spawn('open', ['-R', pkgPath], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [ROKU_DASHBOARD_URL], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch { /* non-fatal */ }
}

async function packageRoku(opts) {
  const pkgVersion = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).version;
  const manifestVersion = readRokuManifestVersion(opts.rokuDir || ROKU_DIR);
  if (manifestVersion !== pkgVersion) {
    throw new Error(`clients/roku/manifest version (${manifestVersion}) does not match package.json (${pkgVersion}).`);
  }

  fs.mkdirSync(opts.outDir, { recursive: true });
  const { buffer: zipBuf, entries } = buildRokuZipBuffer(opts.rokuDir || ROKU_DIR);
  const zipPath = path.join(opts.outDir, `Triboon-Roku-v${pkgVersion}.zip`);
  fs.writeFileSync(zipPath, zipBuf);
  const zipSha = crypto.createHash('sha256').update(zipBuf).digest('hex');
  fs.writeFileSync(`${zipPath}.sha256`, `${zipSha}  ${path.basename(zipPath)}\n`, 'utf8');

  if (opts.zipOnly) {
    return { version: pkgVersion, entryCount: entries.length, zipPath, zipSha, pkgPath: null, pkgSha: null };
  }

  const target = sanitizeHost(opts.host);
  if (!target) {
    throw new Error('Roku IP/host required. Set ROKU_HOST (e.g. 192.168.1.50) or pass --host <ip>.');
  }
  if (!opts.devPass) {
    throw new Error('Roku Developer Mode password required. Set ROKU_DEV_PASSWORD or pass --dev-pass.');
  }
  if (!opts.sideloadOnly && !opts.signingPass) {
    throw new Error('Roku signing password required to produce a .pkg. Set ROKU_SIGNING_PASSWORD, pass --signing-pass, or use --sideload-only.');
  }

  // Best-effort ECP Home keypress so Roku closes any running dev channel before replacing it.
  if (opts.ecpPort > 0) {
    await httpRequest({ host: target.host, port: opts.ecpPort, method: 'POST', path: '/keypress/Home', timeoutMs: 3000 }).catch(() => {});
  }

  // Step 1: Sideload zip via /plugin_install
  const installForm = buildMultipartForm(
    { mysubmit: 'Install' },
    { field: 'archive', filename: path.basename(zipPath), contentType: 'application/zip', data: zipBuf },
  );
  const installRes = await digestRequest({
    host: target.host,
    port: target.port,
    username: opts.user,
    password: opts.devPass,
    method: 'POST',
    path: '/plugin_install',
    headers: { 'Content-Type': installForm.contentType },
    body: installForm.body,
  });
  const installHtml = installRes.body.toString('utf8');
  if (installRes.status < 200 || installRes.status >= 300 || /Install Failure/i.test(installHtml)) {
    const detail = extractRokuMessage(installHtml) || `HTTP ${installRes.status}`;
    throw new Error(`Roku sideload failed: ${detail}`);
  }

  if (opts.sideloadOnly) {
    return { version: pkgVersion, entryCount: entries.length, zipPath, zipSha, pkgPath: null, pkgSha: null };
  }

  // Step 2: Package & sign via /plugin_package
  const pkgForm = buildMultipartForm({
    mysubmit: 'Package',
    app_name: `Triboon/${pkgVersion}`,
    passwd: opts.signingPass,
    pkg_time: String(Date.now()),
  });
  const pkgRes = await digestRequest({
    host: target.host,
    port: target.port,
    username: opts.user,
    password: opts.devPass,
    method: 'POST',
    path: '/plugin_package',
    headers: { 'Content-Type': pkgForm.contentType },
    body: pkgForm.body,
  });
  let pkgHtml = pkgRes.body.toString('utf8');
  let remotePkgPath = extractPkgPath(pkgHtml);
  // Roku OS 11.5+ often responds with "Success." on POST and only renders the pkgs/*.pkg link on a follow-up GET.
  if (pkgRes.status >= 200 && pkgRes.status < 300 && !remotePkgPath && !/Failure|Invalid/i.test(pkgHtml)) {
    const followRes = await digestRequest({
      host: target.host,
      port: target.port,
      username: opts.user,
      password: opts.devPass,
      method: 'GET',
      path: '/plugin_package',
    });
    if (followRes.status >= 200 && followRes.status < 300) {
      const followHtml = followRes.body.toString('utf8');
      remotePkgPath = extractPkgPath(followHtml);
      if (remotePkgPath) pkgHtml = followHtml;
    }
  }
  if (pkgRes.status < 200 || pkgRes.status >= 300 || !remotePkgPath) {
    const detail = extractRokuMessage(pkgHtml) || `HTTP ${pkgRes.status} (no pkgs/*.pkg link returned)`;
    throw new Error(`Roku packaging/signing failed: ${detail}`);
  }

  // Step 3: Download signed .pkg
  const dlRes = await digestRequest({
    host: target.host,
    port: target.port,
    username: opts.user,
    password: opts.devPass,
    method: 'GET',
    path: remotePkgPath,
  });
  if (dlRes.status < 200 || dlRes.status >= 300 || dlRes.body.length < 16) {
    throw new Error(`Failed to download signed Roku package (${remotePkgPath}, HTTP ${dlRes.status})`);
  }

  const pkgPath = path.join(opts.outDir, `Triboon-Roku-v${pkgVersion}.pkg`);
  fs.writeFileSync(pkgPath, dlRes.body);
  const pkgSha = crypto.createHash('sha256').update(dlRes.body).digest('hex');
  fs.writeFileSync(`${pkgPath}.sha256`, `${pkgSha}  ${path.basename(pkgPath)}\n`, 'utf8');

  if (opts.open) openExternalTarget(pkgPath);

  return {
    version: pkgVersion,
    entryCount: entries.length,
    zipPath,
    zipSha,
    pkgPath,
    pkgSha,
    pkgBytes: dlRes.body.length,
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log([
      'Triboon Roku Packager & Signer (zero dependencies)',
      '',
      'Env vars:',
      '  ROKU_HOST (or ROKU_IP)     Your Roku LAN IP (Developer Mode enabled)',
      '  ROKU_DEV_PASSWORD          Roku Developer Mode web password',
      '  ROKU_SIGNING_PASSWORD      Roku signing key (genkey) password',
      '',
      'Usage:',
      '  npm run release:roku',
      '  node clients/roku/scripts/package-roku.js --zip-only',
      '  node clients/roku/scripts/package-roku.js --sideload-only --host 192.168.1.50',
    ].join('\n'));
    return;
  }

  const res = await packageRoku(opts);
  console.log(`Built POSIX zip: ${res.zipPath} (${res.entryCount} files, sha256=${res.zipSha.slice(0, 12)}…)`);
  if (res.pkgPath) {
    console.log(`Signed Roku .pkg: ${res.pkgPath} (${(res.pkgBytes / 1024).toFixed(1)} KB, sha256=${res.pkgSha.slice(0, 12)}…)`);
    console.log(`Upload at: ${ROKU_DASHBOARD_URL}`);
  } else if (!opts.zipOnly) {
    console.log('Sideloaded onto your Roku device.');
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`[roku-package] ${err && err.message ? err.message : err}`);
    process.exit(1);
  });
}

module.exports = {
  buildZipBuffer,
  buildRokuZipBuffer,
  readRokuManifestVersion,
  parseDigestChallenge,
  buildDigestAuthHeader,
  buildMultipartForm,
  extractPkgPath,
  extractRokuMessage,
  sanitizeHost,
  parseArgs,
  packageRoku,
};
