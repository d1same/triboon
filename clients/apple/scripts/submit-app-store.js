#!/usr/bin/env node
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const ASC_API_BASE = 'https://api.appstoreconnect.apple.com/v1';

const DEFAULT_TARGETS = {
  ios: {
    key: 'ios',
    label: 'iPhone & iPad (iOS)',
    bundleId: 'app.triboon.ios',
    platform: 'IOS',
  },
  tvos: {
    key: 'tvos',
    label: 'Apple TV (tvOS)',
    bundleId: 'app.triboon.appletv',
    platform: 'TV_OS',
  },
};

const EDITABLE_STATES = new Set([
  'PREPARE_FOR_SUBMISSION',
  'DEVELOPER_REJECTED',
  'REJECTED',
  'METADATA_REJECTED',
  'INVALID_BINARY',
]);

const WAITING_STATES = new Set([
  'WAITING_FOR_REVIEW',
  'WAITING_FOR_EXPORT_COMPLIANCE',
]);

const LOCKED_REVIEW_STATES = new Set([
  'IN_REVIEW',
  'PENDING_DEVELOPER_RELEASE',
  'PENDING_APPLE_RELEASE',
  'PROCESSING_FOR_APP_STORE',
  'PROCESSING_FOR_DISTRIBUTION',
]);

const LIVE_STATES = new Set([
  'READY_FOR_SALE',
  'READY_FOR_DISTRIBUTION',
]);

const DEFAULT_WHATS_NEW = [
  '• Improved hardware Direct Play startup and smooth seeking across iPhone, iPad, and Apple TV',
  '• Enhanced Subtitles / CC sizing and audio track selection inside the player',
  '• Improved Apple TV Siri Remote navigation, focus restoration, and Top Shelf integration',
  '• Faster Resume, Continue Watching, and Next Episode playback transitions',
  '• General performance and stability improvements',
].join('\n');

function base64UrlEncode(buf) {
  return Buffer.from(buf)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function createAscJwt({ keyId, issuerId, privateKeyPem, nowSec = Math.floor(Date.now() / 1000), ttlSec = 1100 }) {
  if (!keyId || !issuerId || !privateKeyPem) {
    throw new Error('ASC_KEY_ID, ASC_ISSUER_ID, and private key PEM are required');
  }
  const header = base64UrlEncode(JSON.stringify({ alg: 'ES256', kid: keyId, typ: 'JWT' }));
  const payload = base64UrlEncode(JSON.stringify({
    iss: issuerId,
    iat: nowSec,
    exp: nowSec + Math.min(Math.max(60, ttlSec), 1140),
    aud: 'appstoreconnect-v1',
  }));
  const signingInput = `${header}.${payload}`;
  const sig = crypto.sign('sha256', Buffer.from(signingInput, 'utf8'), {
    key: privateKeyPem,
    dsaEncoding: 'ieee-p1363',
  });
  return `${signingInput}.${base64UrlEncode(sig)}`;
}

function readAppleProjectVersion(projectYmlPath = path.join(__dirname, '..', 'project.yml')) {
  const text = fs.readFileSync(projectYmlPath, 'utf8');
  const marketing = /MARKETING_VERSION:\s*"?([0-9]+\.[0-9]+\.[0-9]+)"?/.exec(text);
  const build = /CURRENT_PROJECT_VERSION:\s*"?([0-9]+)"?/.exec(text);
  return {
    version: marketing ? marketing[1] : '',
    build: build ? build[1] : '',
  };
}

function parseArgs(argv) {
  const out = {
    platform: 'both',
    version: '',
    build: '',
    keyId: process.env.ASC_KEY_ID || '',
    issuerId: process.env.ASC_ISSUER_ID || '',
    keyPath: process.env.ASC_KEY_PATH || '',
    keyB64: process.env.ASC_API_KEY_P8_B64 || '',
    whatsNew: process.env.ASC_WHATS_NEW || DEFAULT_WHATS_NEW,
    pollIntervalMs: Number(process.env.ASC_POLL_INTERVAL_MS || 20000),
    pollTimeoutMs: Number(process.env.ASC_POLL_TIMEOUT_MS || 15 * 60 * 1000),
    submit: true,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i] || '';
    if (a === '--platform') out.platform = next().toLowerCase();
    else if (a === '--version') out.version = next();
    else if (a === '--build') out.build = next();
    else if (a === '--key-id') out.keyId = next();
    else if (a === '--issuer-id') out.issuerId = next();
    else if (a === '--key-path') out.keyPath = next();
    else if (a === '--whats-new') out.whatsNew = next();
    else if (a === '--poll-interval-ms') out.pollIntervalMs = Number(next()) || out.pollIntervalMs;
    else if (a === '--poll-timeout-ms') out.pollTimeoutMs = Number(next()) || out.pollTimeoutMs;
    else if (a === '--prepare-only') out.submit = false;
    else if (a === '--replace-review-id') out.replaceReviewId = next();
    else if (a === '--reuse-version-id') out.reuseVersionId = next();
    else if (a === '--overwrite-whats-new') out.overwriteWhatsNew = true;
  }
  return out;
}

function getVersionState(ver) {
  const attrs = (ver && ver.attributes) || {};
  return String(attrs.appStoreState || attrs.appVersionState || '').trim().toUpperCase();
}

function classifyVersions(versions, targetVersion) {
  const list = Array.isArray(versions) ? versions : [];
  let hasPriorLive = false;
  let editable = null;
  let sameVersionAlreadySubmitted = null;
  let waitingOlder = null;
  let lockedOlder = null;

  for (const v of list) {
    const state = getVersionState(v);
    const verStr = String((v && v.attributes && v.attributes.versionString) || '').trim();
    if (LIVE_STATES.has(state)) {
      hasPriorLive = true;
      if (verStr === targetVersion) sameVersionAlreadySubmitted = v;
      continue;
    }
    if (EDITABLE_STATES.has(state)) {
      if (!editable || verStr === targetVersion) editable = v;
      continue;
    }
    if (WAITING_STATES.has(state)) {
      if (verStr === targetVersion) sameVersionAlreadySubmitted = v;
      else if (!waitingOlder) waitingOlder = v;
      continue;
    }
    if (LOCKED_REVIEW_STATES.has(state)) {
      if (verStr === targetVersion) sameVersionAlreadySubmitted = v;
      else if (!lockedOlder) lockedOlder = v;
    }
  }

  return {
    hasPriorLive,
    editable,
    sameVersionAlreadySubmitted,
    waitingOlder,
    lockedOlder,
  };
}

function formatAscError(res) {
  const errs = res && res.json && Array.isArray(res.json.errors) ? res.json.errors : [];
  if (errs.length) {
    return errs
      .map((e) => {
        const ptr = e && e.source && e.source.pointer ? ` [${e.source.pointer}]` : '';
        return `${e.code || 'ASC_ERROR'}: ${e.title || ''}${e.detail ? ` — ${e.detail}` : ''}${ptr}`.trim();
      })
      .join(' | ');
  }
  return (res && res.text) ? String(res.text).slice(0, 600) : `HTTP ${res && res.status}`;
}

function createAscClient({ keyId, issuerId, privateKeyPem, fetchImpl = fetch, apiBase = ASC_API_BASE }) {
  let cachedToken = '';
  let cachedAtSec = 0;

  function token() {
    const now = Math.floor(Date.now() / 1000);
    if (!cachedToken || now - cachedAtSec > 720) {
      cachedToken = createAscJwt({ keyId, issuerId, privateKeyPem, nowSec: now });
      cachedAtSec = now;
    }
    return cachedToken;
  }

  async function request(method, relPath, body) {
    const url = relPath.startsWith('http') ? relPath : `${apiBase}${relPath}`;
    const headers = {
      Authorization: `Bearer ${token()}`,
      Accept: 'application/json',
    };
    const opts = { method, headers };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    const res = await fetchImpl(url, opts);
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch {}
    return { ok: res.ok, status: res.status, text, json };
  }

  return { request };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForValidBuild(client, { appId, version, build, label, pollIntervalMs, pollTimeoutMs, sleepImpl = sleep }) {
  const deadline = Date.now() + pollTimeoutMs;
  const query = `/builds?filter[app]=${encodeURIComponent(appId)}`
    + `&filter[preReleaseVersion.version]=${encodeURIComponent(version)}`
    + `&filter[version]=${encodeURIComponent(build)}`
    + `&limit=5`;

  let lastState = 'NOT_FOUND';
  while (Date.now() <= deadline) {
    const res = await client.request('GET', query);
    if (!res.ok) {
      throw new Error(`[${label}] Failed polling builds (${res.status}): ${formatAscError(res)}`);
    }
    const builds = (res.json && Array.isArray(res.json.data)) ? res.json.data : [];
    const hit = builds.find((b) => String((b && b.attributes && b.attributes.version) || '') === String(build)) || builds[0];
    if (hit) {
      const state = String((hit.attributes && hit.attributes.processingState) || '').toUpperCase();
      if (state !== lastState) {
        console.log(`[${label}] Build ${version} (${build}) id=${hit.id} processingState=${state}`);
        lastState = state;
      }
      if (state === 'VALID') {
        if (hit.attributes && hit.attributes.usesNonExemptEncryption === null) {
          const encRes = await client.request('PATCH', `/builds/${encodeURIComponent(hit.id)}`, {
            data: {
              type: 'builds',
              id: hit.id,
              attributes: { usesNonExemptEncryption: false },
            },
          });
          if (!encRes.ok) {
            throw new Error(`[${label}] Failed updating export compliance on build ${hit.id} (${encRes.status}): ${formatAscError(encRes)}`);
          }
        }
        return hit;
      }
      if (state === 'FAILED' || state === 'INVALID') {
        throw new Error(`[${label}] Build ${version} (${build}) failed App Store Connect processing (${state})`);
      }
    } else if (lastState === 'NOT_FOUND') {
      console.log(`[${label}] Waiting for uploaded build ${version} (${build}) to appear in App Store Connect...`);
      lastState = 'WAITING';
    }
    if (Date.now() + pollIntervalMs > deadline) break;
    await sleepImpl(pollIntervalMs);
  }
  throw new Error(`[${label}] Timed out waiting for build ${version} (${build}) to reach VALID (last state: ${lastState})`);
}

async function openReviews(client, { appId, platform, label }) {
  const res = await client.request(
    'GET',
    `/apps/${encodeURIComponent(appId)}/reviewSubmissions?filter[platform]=${encodeURIComponent(platform)}&filter[state]=WAITING_FOR_REVIEW,IN_REVIEW,UNRESOLVED_ISSUES,READY_FOR_REVIEW&limit=10`
  );
  if (!res.ok || !Array.isArray(res.json?.data)) {
    throw new Error(`[${label}] Failed listing review submissions (${res.status}): ${formatAscError(res)}`);
  }
  return res.json.data;
}

async function cancelPendingReviewSubmissions(client, opts) {
  // A platform-wide listing may include unrelated review items. An operator must name
  // the single waiting review to replace. Normal tag builds never supply this option.
  if (!opts.replaceReviewId) return 0;
  const subs = await openReviews(client, opts);
  if (subs.length !== 1 || subs[0]?.id !== opts.replaceReviewId
      || subs[0]?.attributes?.state !== 'WAITING_FOR_REVIEW') return 0;
  const id = opts.replaceReviewId;
  const res = await client.request('PATCH', `/reviewSubmissions/${encodeURIComponent(id)}`, {
    data: { type: 'reviewSubmissions', id, attributes: { canceled: true } },
  });
  if (!res.ok) throw new Error(`[${opts.label}] Could not cancel review ${id} (${res.status}): ${formatAscError(res)}`);
  return 1;
}

async function ensureAppStoreVersion(client, { appId, platform, version, label, sleepImpl = sleep, replaceReviewId, reuseVersionId }) {
  async function loadVersions() {
    const res = await client.request(
      'GET',
      `/apps/${encodeURIComponent(appId)}/appStoreVersions?filter[platform]=${encodeURIComponent(platform)}&limit=20`
    );
    if (!res.ok || !Array.isArray(res.json?.data)) {
      throw new Error(`[${label}] Failed listing appStoreVersions (${res.status}): ${formatAscError(res)}`);
    }
    return res.json.data;
  }

  let versions = await loadVersions();
  let cls = classifyVersions(versions, version);

  if (cls.sameVersionAlreadySubmitted) {
    const st = getVersionState(cls.sameVersionAlreadySubmitted);
    return {
      skipped: true,
      reason: `Version ${version} is already in state ${st}`,
      versionObj: cls.sameVersionAlreadySubmitted,
      hasPriorLive: cls.hasPriorLive,
    };
  }

  if (cls.lockedOlder || (cls.waitingOlder && cls.editable)) {
    return { skipped: true, reason: 'An existing review is still active. Leaving the version and draft untouched.' };
  }
  if (cls.waitingOlder) {
    const waitingState = getVersionState(cls.waitingOlder);
    if (waitingState === 'WAITING_FOR_EXPORT_COMPLIANCE') {
      const olderVer = (cls.waitingOlder.attributes && cls.waitingOlder.attributes.versionString) || 'previous';
      return {
        skipped: true,
        reason: `Older version ${olderVer} is in ${waitingState}; resolve export compliance in App Store Connect before replacing (build ${version} is uploaded to TestFlight)`,
        versionObj: cls.waitingOlder,
        hasPriorLive: cls.hasPriorLive,
      };
    }
    if (!replaceReviewId) {
      return { skipped: true, reason: `Existing ${waitingState} review preserved. Replacement requires --replace-review-id.` };
    }
    const previousId = cls.waitingOlder.id;
    const canceled = await cancelPendingReviewSubmissions(client, { appId, platform, label, replaceReviewId });
    if (canceled > 0) {
      // Apple transitions canceled reviewSubmissions asynchronously (WAITING_FOR_REVIEW -> DEVELOPER_REJECTED);
      // poll up to ~90s until the version becomes editable before attempting PATCH/POST.
      for (let attempt = 1; attempt <= 30; attempt++) {
        await sleepImpl(3000);
        versions = await loadVersions();
        cls = classifyVersions(versions, version);
        if (cls.editable?.id === previousId && !cls.waitingOlder && !cls.lockedOlder && !cls.sameVersionAlreadySubmitted) {
          console.log(`[${label}] Canceled version transitioned to ${getVersionState(cls.editable)} after ${attempt} poll(s).`);
          break;
        }
      }
      if (!cls.editable || cls.editable.id !== previousId || cls.waitingOlder || cls.lockedOlder || cls.sameVersionAlreadySubmitted) {
        throw new Error(`[${label}] Timed out waiting for the specified canceled version to become editable`);
      }
      reuseVersionId = previousId;
    } else {
      const olderVer = (cls.waitingOlder.attributes && cls.waitingOlder.attributes.versionString) || 'previous';
      return {
        skipped: true,
        reason: `Older version ${olderVer} is in ${waitingState} with no cancelable reviewSubmission; leaving existing submission undisturbed (build ${version} is uploaded to TestFlight)`,
        versionObj: cls.waitingOlder,
        hasPriorLive: cls.hasPriorLive,
      };
    }
  }

  if (cls.editable && (!reuseVersionId || cls.editable.id !== reuseVersionId)) {
    return { skipped: true, reason: 'Existing editable version preserved. Reuse requires --reuse-version-id.' };
  }
  if ((await openReviews(client, { appId, platform, label })).length) {
    return { skipped: true, reason: 'An existing review or draft was left untouched.' };
  }

  if (cls.editable) {
    const existingVer = String((cls.editable.attributes && cls.editable.attributes.versionString) || '');
    if (existingVer !== version) {
      const existingReleaseType = cls.editable.attributes && cls.editable.attributes.releaseType;
      const attrs = { versionString: version };
      if (!existingReleaseType) attrs.releaseType = 'AFTER_APPROVAL';
      const patchRes = await client.request('PATCH', `/appStoreVersions/${encodeURIComponent(cls.editable.id)}`, {
        data: {
          type: 'appStoreVersions',
          id: cls.editable.id,
          attributes: attrs,
        },
      });
      if (!patchRes.ok) {
        throw new Error(`[${label}] Failed updating editable version ${cls.editable.id} from ${existingVer} to ${version} (${patchRes.status}): ${formatAscError(patchRes)}`);
      }
      console.log(`[${label}] Updated editable App Store version ${cls.editable.id} from ${existingVer} -> ${version}`);
      return { skipped: false, versionObj: patchRes.json.data, hasPriorLive: cls.hasPriorLive };
    }
    console.log(`[${label}] Reusing editable App Store version ${version} (${cls.editable.id})`);
    return { skipped: false, versionObj: cls.editable, hasPriorLive: cls.hasPriorLive };
  }

  const createRes = await client.request('POST', '/appStoreVersions', {
    data: {
      type: 'appStoreVersions',
      attributes: {
        platform,
        versionString: version,
        releaseType: 'AFTER_APPROVAL',
      },
      relationships: {
        app: {
          data: { type: 'apps', id: appId },
        },
      },
    },
  });
  if (!createRes.ok || !createRes.json || !createRes.json.data) {
    throw new Error(`[${label}] Failed creating App Store version ${version} (${createRes.status}): ${formatAscError(createRes)}`);
  }
  console.log(`[${label}] Created App Store version ${version} (${createRes.json.data.id})`);
  return { skipped: false, versionObj: createRes.json.data, hasPriorLive: cls.hasPriorLive };
}

async function updateWhatsNewIfUpdate(client, { versionId, hasPriorLive, whatsNew, overwriteWhatsNew = false, label }) {
  if (!hasPriorLive || !whatsNew) return;
  const locRes = await client.request('GET', `/appStoreVersions/${encodeURIComponent(versionId)}/appStoreVersionLocalizations?limit=10`);
  if (!locRes.ok) return;
  const locs = (locRes.json && Array.isArray(locRes.json.data)) ? locRes.json.data : [];
  for (const loc of locs) {
    const curNotes = String((loc && loc.attributes && loc.attributes.whatsNew) || '').trim();
    if (curNotes && !overwriteWhatsNew) {
      console.log(`[${label}] Preserving existing non-empty whatsNew on localization ${loc.id} (pass --overwrite-whats-new to replace).`);
      continue;
    }
    const patchRes = await client.request('PATCH', `/appStoreVersionLocalizations/${encodeURIComponent(loc.id)}`, {
      data: {
        type: 'appStoreVersionLocalizations',
        id: loc.id,
        attributes: { whatsNew },
      },
    });
    if (!patchRes.ok) {
      console.warn(`[${label}] Warning: could not set whatsNew on localization ${loc.id} (${patchRes.status}): ${formatAscError(patchRes)}`);
    }
  }
}

async function submitVersionForReview(client, { appId, platform, versionId, label }) {
  // Recheck after build attachment. Never submit a draft another operator just opened.
  if ((await openReviews(client, { appId, platform, label })).length) return null;
  const createSub = await client.request('POST', '/reviewSubmissions', {
    data: {
      type: 'reviewSubmissions',
      attributes: { platform },
      relationships: {
        app: {
          data: { type: 'apps', id: appId },
        },
      },
    },
  });
  if (!createSub.ok || !createSub.json?.data?.id) {
    throw new Error(`[${label}] Failed creating reviewSubmission (${createSub.status}): ${formatAscError(createSub)}`);
  }
  const submissionId = createSub.json.data.id;

  const addItem = await client.request('POST', '/reviewSubmissionItems', {
    data: {
      type: 'reviewSubmissionItems',
      relationships: {
        reviewSubmission: {
          data: { type: 'reviewSubmissions', id: submissionId },
        },
        appStoreVersion: {
          data: { type: 'appStoreVersions', id: versionId },
        },
      },
    },
  });
  if (!addItem.ok) {
    throw new Error(`[${label}] Failed adding version ${versionId} to reviewSubmission ${submissionId} (${addItem.status}): ${formatAscError(addItem)}`);
  }

  const submitRes = await client.request('PATCH', `/reviewSubmissions/${encodeURIComponent(submissionId)}`, {
    data: {
      type: 'reviewSubmissions',
      id: submissionId,
      attributes: { submitted: true },
    },
  });
  if (!submitRes.ok) {
    throw new Error(`[${label}] Failed submitting reviewSubmission ${submissionId} (${submitRes.status}): ${formatAscError(submitRes)}`);
  }
  console.log(`[${label}] Submitted reviewSubmission ${submissionId} for App Store Review!`);
  return submissionId;
}

async function submitPlatform(client, target, opts) {
  const { version, build, whatsNew, overwriteWhatsNew = false, pollIntervalMs, pollTimeoutMs, submit = true, sleepImpl = sleep } = opts;
  const appRes = await client.request('GET', `/apps?filter[bundleId]=${encodeURIComponent(target.bundleId)}&limit=1`);
  if (!appRes.ok || !appRes.json || !Array.isArray(appRes.json.data) || !appRes.json.data.length) {
    throw new Error(`[${target.label}] App record not found in App Store Connect for bundleId=${target.bundleId} (${appRes.status}): ${formatAscError(appRes)}`);
  }
  const appId = appRes.json.data[0].id;
  console.log(`[${target.label}] Found App Store Connect app id=${appId} (${target.bundleId})`);

  const buildObj = await waitForValidBuild(client, {
    appId,
    version,
    build,
    label: target.label,
    pollIntervalMs,
    pollTimeoutMs,
    sleepImpl,
  });

  const ensured = await ensureAppStoreVersion(client, {
    appId,
    platform: target.platform,
    version,
    label: target.label,
    sleepImpl,
    replaceReviewId: opts.replaceReviewId,
    reuseVersionId: opts.reuseVersionId,
  });
  if (ensured.skipped) {
    console.log(`::notice::[${target.label}] ${ensured.reason}`);
    return { platform: target.key, status: 'skipped', reason: ensured.reason, appId, buildId: buildObj.id };
  }

  const versionId = ensured.versionObj.id;

  const attachRes = await client.request('PATCH', `/appStoreVersions/${encodeURIComponent(versionId)}/relationships/build`, {
    data: { type: 'builds', id: buildObj.id },
  });
  if (!attachRes.ok) {
    throw new Error(`[${target.label}] Failed attaching build ${buildObj.id} to version ${versionId} (${attachRes.status}): ${formatAscError(attachRes)}`);
  }
  console.log(`[${target.label}] Attached build ${version} (${build}) id=${buildObj.id} to App Store version ${versionId}`);

  await updateWhatsNewIfUpdate(client, {
    versionId,
    hasPriorLive: ensured.hasPriorLive,
    whatsNew,
    overwriteWhatsNew,
    label: target.label,
  });

  if (!submit) {
    console.log(`[${target.label}] --prepare-only enabled; version ${version} ready in App Store Connect.`);
    return { platform: target.key, status: 'prepared', appId, versionId, buildId: buildObj.id };
  }

  const submissionId = await submitVersionForReview(client, {
    appId,
    platform: target.platform,
    versionId,
    label: target.label,
  });
  if (!submissionId) return { platform: target.key, status: 'skipped', reason: 'A review or draft appeared during preparation.', appId, versionId, buildId: buildObj.id };
  return { platform: target.key, status: 'submitted', appId, versionId, buildId: buildObj.id, submissionId };
}

function resolveTargets(platformArg) {
  const p = String(platformArg || 'both').toLowerCase();
  if (p === 'ios') return [DEFAULT_TARGETS.ios];
  if (p === 'tvos') return [DEFAULT_TARGETS.tvos];
  if (p === 'both') return [DEFAULT_TARGETS.ios, DEFAULT_TARGETS.tvos];
  throw new Error(`Unsupported --platform "${platformArg}" (expected ios, tvos, or both)`);
}

function loadPrivateKeyPem({ keyPath, keyB64 }) {
  if (keyPath && fs.existsSync(keyPath)) {
    return fs.readFileSync(keyPath, 'utf8');
  }
  if (keyB64) {
    return Buffer.from(String(keyB64).replace(/\s+/g, ''), 'base64').toString('utf8');
  }
  throw new Error('Either --key-path or ASC_API_KEY_P8_B64 is required');
}

async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const proj = readAppleProjectVersion();
  const version = args.version || proj.version;
  const build = args.build || proj.build;
  if (!version || !build) {
    throw new Error(`Unable to determine version/build (version="${version}", build="${build}")`);
  }
  const privateKeyPem = loadPrivateKeyPem({ keyPath: args.keyPath, keyB64: args.keyB64 });
  const client = createAscClient({
    keyId: args.keyId,
    issuerId: args.issuerId,
    privateKeyPem,
  });
  const targets = resolveTargets(args.platform);
  const settled = await Promise.allSettled(
    targets.map((target) => submitPlatform(client, target, {
      version,
      build,
      whatsNew: args.whatsNew,
      overwriteWhatsNew: !!args.overwriteWhatsNew,
      pollIntervalMs: args.pollIntervalMs,
      pollTimeoutMs: args.pollTimeoutMs,
      submit: args.submit,
      replaceReviewId: args.replaceReviewId,
      reuseVersionId: args.reuseVersionId,
    }))
  );
  const results = [];
  const failures = [];
  for (let i = 0; i < settled.length; i++) {
    const s = settled[i];
    if (s.status === 'fulfilled') {
      results.push(s.value);
    } else {
      const msg = s.reason && s.reason.message ? s.reason.message : String(s.reason);
      failures.push(`[${targets[i].label}] ${msg}`);
    }
  }
  console.log('App Store submission summary:', JSON.stringify({ results, failures }));
  if (failures.length) {
    throw new Error(`App Store submission failed for ${failures.length} target(s):\n${failures.join('\n')}`);
  }
  return results;
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err && err.stack ? err.stack : String(err));
    process.exit(1);
  });
}

module.exports = {
  ASC_API_BASE,
  DEFAULT_TARGETS,
  DEFAULT_WHATS_NEW,
  base64UrlEncode,
  createAscJwt,
  readAppleProjectVersion,
  parseArgs,
  getVersionState,
  classifyVersions,
  formatAscError,
  createAscClient,
  waitForValidBuild,
  cancelPendingReviewSubmissions,
  ensureAppStoreVersion,
  updateWhatsNewIfUpdate,
  submitVersionForReview,
  submitPlatform,
  resolveTargets,
  loadPrivateKeyPem,
  main,
};
