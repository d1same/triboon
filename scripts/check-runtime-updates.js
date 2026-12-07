#!/usr/bin/env node
'use strict';

// Checks pinned non-Dependabot runtime/security artifacts (Node 24 LTS, node:24-alpine
// multi-arch digest, yt-dlp, and ytmusicapi 1.x) against official upstream releases and
// cryptographically verifies SHA-256 hashes by streaming each download.
//
// Usage:
//   node scripts/check-runtime-updates.js                    # check only (exits 0; prints JSON summary)
//   node scripts/check-runtime-updates.js --apply            # download, SHA-256 verify, and update files
//   node scripts/check-runtime-updates.js --apply --root DIR # target a separate git worktree

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.resolve(__dirname, '..');

function isSameMajor(curVer, nextVer) {
  const c = String(curVer || '').replace(/^v/i, '').split('.')[0];
  const n = String(nextVer || '').replace(/^v/i, '').split('.')[0];
  return /^\d+$/.test(c) && c === n;
}

function replaceOrThrow(text, regex, replacement, label) {
  if (!regex.test(text)) throw new Error(`Expected pattern not found for ${label}`);
  return text.replace(regex, replacement);
}

async function fetchJson(url, headers = {}) {
  const r = await fetch(url, { headers: { 'user-agent': 'triboon-runtime-check', ...headers } });
  if (!r.ok) throw new Error(`HTTP ${r.status} fetching ${url}`);
  return r.json();
}

async function fetchText(url, headers = {}) {
  const r = await fetch(url, { headers: { 'user-agent': 'triboon-runtime-check', ...headers } });
  if (!r.ok) throw new Error(`HTTP ${r.status} fetching ${url}`);
  return r.text();
}

async function verifyDownloadSha256(url, expectedSha) {
  const r = await fetch(url, { redirect: 'follow', headers: { 'user-agent': 'triboon-runtime-check' } });
  if (!r.ok) throw new Error(`HTTP ${r.status} downloading ${url}`);
  const h = crypto.createHash('sha256');
  let bytes = 0;
  for await (const chunk of r.body) {
    h.update(chunk);
    bytes += chunk.length;
  }
  const actual = h.digest('hex');
  if (actual !== expectedSha) {
    throw new Error(`SHA-256 mismatch for ${url}: expected ${expectedSha}, got ${actual}`);
  }
  return { bytes, sha256: actual };
}

function readCurrentPins(rootDir = ROOT) {
  const dockerfile = fs.readFileSync(path.join(rootDir, 'Dockerfile'), 'utf8');
  const lock = JSON.parse(fs.readFileSync(path.join(rootDir, 'installer', 'windows', 'dependencies.lock.json'), 'utf8'));
  const digestM = /^FROM node:24-alpine@(sha256:[0-9a-f]{64})$/m.exec(dockerfile);
  const ytdlpM = /^ARG YTDLP_VERSION=(\S+)$/m.exec(dockerfile);
  const ytdlpShaM = /^ARG YTDLP_SHA256=([0-9a-f]{64})$/m.exec(dockerfile);
  const ytmusicM = /ytmusicapi==([0-9.]+)/.exec(dockerfile);
  return {
    dockerNodeDigest: digestM ? digestM[1] : null,
    dockerYtdlpVersion: ytdlpM ? ytdlpM[1] : null,
    dockerYtdlpSha: ytdlpShaM ? ytdlpShaM[1] : null,
    dockerYtmusicVersion: ytmusicM ? ytmusicM[1] : null,
    winNodeVersion: lock.artifacts.node.version,
    winNodeSha: lock.artifacts.node.sha256,
    winYtdlpVersion: lock.artifacts.ytDlp.version,
    winYtdlpSha: lock.artifacts.ytDlp.sha256,
  };
}

async function fetchUpstreamLatest() {
  // 1. Node 24 Active LTS (never jump to odd-numbered major Node 25+)
  const nodeIndex = await fetchJson('https://nodejs.org/dist/index.json');
  const node24 = nodeIndex.find((x) => typeof x.version === 'string' && x.version.startsWith('v24.'));
  if (!node24) throw new Error('No Node 24 LTS release found in nodejs.org index.json');
  const nodeShas = await fetchText(`https://nodejs.org/dist/${node24.version}/SHASUMS256.txt`);
  const nodeWinFile = `node-${node24.version}-win-x64.zip`;
  const nodeWinLine = nodeShas.split(/\r?\n/).find((l) => l.trim().endsWith(` ${nodeWinFile}`));
  const nodeWinSha = nodeWinLine ? nodeWinLine.trim().split(/\s+/)[0] : null;
  if (!nodeWinSha || !/^[0-9a-f]{64}$/.test(nodeWinSha)) {
    throw new Error(`Could not resolve SHA-256 for ${nodeWinFile}`);
  }

  // 2. Docker Hub node:24-alpine multi-arch manifest digest
  const dTok = (await fetchJson('https://auth.docker.io/token?service=registry.docker.io&scope=repository:library/node:pull')).token;
  const manRes = await fetch('https://registry-1.docker.io/v2/library/node/manifests/24-alpine', {
    headers: {
      Authorization: `Bearer ${dTok}`,
      Accept: 'application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json',
    },
  });
  if (!manRes.ok) throw new Error(`Docker Hub manifest HTTP ${manRes.status}`);
  const dockerDigest = manRes.headers.get('docker-content-digest');
  const manJson = await manRes.json();
  const arches = new Set((manJson.manifests || []).map((m) => m.platform && `${m.platform.os}/${m.platform.architecture}`));
  if (!arches.has('linux/amd64') || !arches.has('linux/arm64')) {
    throw new Error(`node:24-alpine digest ${dockerDigest} missing amd64/arm64 (${[...arches].join(', ')})`);
  }

  // 3. yt-dlp latest release + SHA2-256SUMS
  const ghToken = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
  const ghHeaders = ghToken ? { Authorization: `Bearer ${ghToken}` } : {};
  const ytRel = await fetchJson('https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest', ghHeaders);
  const ytTag = String(ytRel.tag_name || '').trim();
  const sumsAsset = (ytRel.assets || []).find((a) => a.name === 'SHA2-256SUMS');
  if (!ytTag || !sumsAsset) throw new Error('yt-dlp latest release missing tag or SHA2-256SUMS');
  const ytSums = await fetchText(sumsAsset.browser_download_url);
  const ytLinLine = ytSums.split(/\r?\n/).find((l) => /\s+yt-dlp$/.test(l));
  const ytWinLine = ytSums.split(/\r?\n/).find((l) => /\s+yt-dlp\.exe$/.test(l));
  const ytLinSha = ytLinLine ? ytLinLine.trim().split(/\s+/)[0] : null;
  const ytWinSha = ytWinLine ? ytWinLine.trim().split(/\s+/)[0] : null;
  if (!/^[0-9a-f]{64}$/.test(ytLinSha || '') || !/^[0-9a-f]{64}$/.test(ytWinSha || '')) {
    throw new Error(`Could not resolve SHA-256 hashes for yt-dlp ${ytTag}`);
  }

  // 4. ytmusicapi latest 1.x release
  const ytm = await fetchJson('https://pypi.org/pypi/ytmusicapi/json');
  const ytmVer = String((ytm.info && ytm.info.version) || '').trim();

  return {
    node24: {
      version: node24.version,
      date: node24.date,
      security: Boolean(node24.security),
      winFile: nodeWinFile,
      winUrl: `https://nodejs.org/dist/${node24.version}/${nodeWinFile}`,
      winSha: nodeWinSha,
      checksumSource: `https://nodejs.org/dist/${node24.version}/SHASUMS256.txt`,
    },
    dockerNodeDigest: dockerDigest,
    ytdlp: {
      version: ytTag,
      linuxUrl: `https://github.com/yt-dlp/yt-dlp/releases/download/${ytTag}/yt-dlp`,
      linuxSha: ytLinSha,
      winUrl: `https://github.com/yt-dlp/yt-dlp/releases/download/${ytTag}/yt-dlp.exe`,
      winSha: ytWinSha,
      checksumSource: `https://github.com/yt-dlp/yt-dlp/releases/download/${ytTag}/SHA2-256SUMS`,
    },
    ytmusicapi: { version: ytmVer },
  };
}

function planUpdates(cur, up) {
  const updates = [];
  if (up.dockerNodeDigest && up.dockerNodeDigest !== cur.dockerNodeDigest) {
    updates.push({ id: 'docker-node-24', from: cur.dockerNodeDigest, to: up.dockerNodeDigest, security: up.node24.security });
  }
  if (isSameMajor(cur.winNodeVersion, up.node24.version) && up.node24.version !== cur.winNodeVersion) {
    updates.push({ id: 'win-node-24', from: cur.winNodeVersion, to: up.node24.version, security: up.node24.security });
  }
  if (up.ytdlp.version && (up.ytdlp.version !== cur.dockerYtdlpVersion || up.ytdlp.version !== cur.winYtdlpVersion)) {
    updates.push({ id: 'yt-dlp', from: cur.dockerYtdlpVersion, to: up.ytdlp.version });
  }
  if (isSameMajor(cur.dockerYtmusicVersion, up.ytmusicapi.version) && up.ytmusicapi.version !== cur.dockerYtmusicVersion) {
    updates.push({ id: 'ytmusicapi', from: cur.dockerYtmusicVersion, to: up.ytmusicapi.version });
  }
  return updates;
}

async function applyUpdates(cur, up, updates, rootDir = ROOT) {
  const ids = new Set(updates.map((u) => u.id));
  if (ids.has('win-node-24')) {
    await verifyDownloadSha256(up.node24.winUrl, up.node24.winSha);
  }
  if (ids.has('yt-dlp')) {
    await verifyDownloadSha256(up.ytdlp.linuxUrl, up.ytdlp.linuxSha);
    await verifyDownloadSha256(up.ytdlp.winUrl, up.ytdlp.winSha);
  }

  const dfPath = path.join(rootDir, 'Dockerfile');
  let df = fs.readFileSync(dfPath, 'utf8');
  if (ids.has('docker-node-24')) {
    df = replaceOrThrow(df, /^FROM node:24-alpine@sha256:[0-9a-f]{64}$/m, `FROM node:24-alpine@${up.dockerNodeDigest}`, 'Dockerfile node:24-alpine digest');
  }
  if (ids.has('yt-dlp')) {
    df = replaceOrThrow(df, /^ARG YTDLP_VERSION=\S+$/m, `ARG YTDLP_VERSION=${up.ytdlp.version}`, 'Dockerfile YTDLP_VERSION');
    df = replaceOrThrow(df, /^ARG YTDLP_SHA256=[0-9a-f]{64}$/m, `ARG YTDLP_SHA256=${up.ytdlp.linuxSha}`, 'Dockerfile YTDLP_SHA256');
  }
  if (ids.has('ytmusicapi')) {
    df = replaceOrThrow(df, /ytmusicapi==[0-9.]+/, `ytmusicapi==${up.ytmusicapi.version}`, 'Dockerfile ytmusicapi');
  }
  fs.writeFileSync(dfPath, df);

  if (ids.has('win-node-24') || ids.has('yt-dlp')) {
    const lockPath = path.join(rootDir, 'installer', 'windows', 'dependencies.lock.json');
    const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    lock.resolvedAt = new Date().toISOString().slice(0, 10);
    if (ids.has('win-node-24')) {
      lock.artifacts.node = {
        version: up.node24.version,
        fileName: up.node24.winFile,
        url: up.node24.winUrl,
        sha256: up.node24.winSha,
        checksumSource: up.node24.checksumSource,
      };
    }
    if (ids.has('yt-dlp')) {
      lock.artifacts.ytDlp = {
        version: up.ytdlp.version,
        fileName: `yt-dlp-${up.ytdlp.version}.exe`,
        url: up.ytdlp.winUrl,
        sha256: up.ytdlp.winSha,
        checksumSource: up.ytdlp.checksumSource,
      };
    }
    fs.writeFileSync(lockPath, JSON.stringify(lock, null, 2) + '\n');
  }

  if (ids.has('yt-dlp') || ids.has('ytmusicapi')) {
    const noticesPath = path.join(rootDir, 'THIRD-PARTY-NOTICES.md');
    let notices = fs.readFileSync(noticesPath, 'utf8');
    if (ids.has('ytmusicapi')) {
      notices = replaceOrThrow(
        notices,
        /\| ytmusicapi \| [0-9.]+ \| \[MIT source\]\(https:\/\/github\.com\/sigma67\/ytmusicapi\/tree\/[0-9.]+\) \|/,
        `| ytmusicapi | ${up.ytmusicapi.version} | [MIT source](https://github.com/sigma67/ytmusicapi/tree/${up.ytmusicapi.version}) |`,
        'THIRD-PARTY-NOTICES.md ytmusicapi row',
      );
    }
    if (ids.has('yt-dlp')) {
      notices = replaceOrThrow(
        notices,
        /\| yt-dlp \| \S+ \| \[Unlicense source\]\(https:\/\/github\.com\/yt-dlp\/yt-dlp\/tree\/\S+\) \|/,
        `| yt-dlp | ${up.ytdlp.version} | [Unlicense source](https://github.com/yt-dlp/yt-dlp/tree/${up.ytdlp.version}) |`,
        'THIRD-PARTY-NOTICES.md yt-dlp row',
      );
    }
    fs.writeFileSync(noticesPath, notices);
  }
}

async function main() {
  const apply = process.argv.includes('--apply');
  const rootIdx = process.argv.indexOf('--root');
  const rootDir = rootIdx >= 0 && process.argv[rootIdx + 1]
    ? path.resolve(process.argv[rootIdx + 1])
    : ROOT;
  const cur = readCurrentPins(rootDir);
  const up = await fetchUpstreamLatest();
  const updates = planUpdates(cur, up);
  if (apply && updates.length > 0) {
    await applyUpdates(cur, up, updates, rootDir);
  }
  console.log(JSON.stringify({ apply, rootDir, upToDate: updates.length === 0, updates }, null, 2));
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`[check-runtime-updates] ${err.message || err}`);
    process.exit(1);
  });
}

module.exports = { isSameMajor, readCurrentPins, planUpdates };
