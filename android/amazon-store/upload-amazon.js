'use strict';

/**
 * Zero-dependency Amazon Appstore Submission API v1 uploader.
 *
 * Usage:
 *   node android/amazon-store/upload-amazon.js --app-id <AMAZON_APP_ID> --apk <path/to/app.apk> [--commit]
 *
 * Required environment variables:
 *   AMAZON_CLIENT_ID      - Login with Amazon (LWA) Security Profile Client ID
 *   AMAZON_CLIENT_SECRET  - Login with Amazon (LWA) Security Profile Client Secret
 *
 * Optional:
 *   AMAZON_APP_ID         - Fallback if --app-id is not passed
 */

const fs = require('node:fs');
const path = require('node:path');

const LWA_TOKEN_URL = 'https://api.amazon.com/auth/o2/token';
const SUBMISSION_BASE = 'https://developer.amazon.com/api/appstore/v1';

function buildLwaTokenParams(clientId, clientSecret) {
  return new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: String(clientId || '').trim(),
    client_secret: String(clientSecret || '').trim(),
    scope: 'appstore::apps:readwrite',
  });
}

function parseArgs(argv) {
  const out = { appId: process.env.AMAZON_APP_ID || '', apk: '', commit: true, releaseNotes: '' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--app-id' && argv[i + 1]) out.appId = argv[++i];
    else if (a === '--apk' && argv[i + 1]) out.apk = argv[++i];
    else if (a === '--release-notes' && argv[i + 1]) out.releaseNotes = argv[++i];
    else if (a === '--no-commit' || a === '--draft') out.commit = false;
    else if (a === '--commit') out.commit = true;
  }
  return out;
}

function isEditableStatus(editStatus) {
  const s = String(editStatus || '').toUpperCase();
  return s === 'IN_PROGRESS' || s === 'DRAFT';
}

function isInReviewError(status, bodyText) {
  if (status !== 400 && status !== 409) return false;
  return /already\s+(in\s+review|pending|submitted)|cannot\s+create\s+edit|active\s+upcoming/i.test(String(bodyText || ''));
}

async function fetchJson(url, opts = {}) {
  const res = await fetch(url, opts);
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  return { ok: res.ok, status: res.status, etag: res.headers.get('etag') || '', text, json };
}

async function getAccessToken(clientId, clientSecret) {
  const res = await fetchJson(LWA_TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: buildLwaTokenParams(clientId, clientSecret).toString(),
  });
  if (!res.ok || !res.json || !res.json.access_token) {
    throw new Error(`Amazon LWA token error (HTTP ${res.status}): ${res.text.slice(0, 400)}`);
  }
  return res.json.access_token;
}

async function runUpload({ appId, apk, commit = true, releaseNotes = '' }) {
  const clientId = (process.env.AMAZON_CLIENT_ID || '').trim();
  const clientSecret = (process.env.AMAZON_CLIENT_SECRET || '').trim();
  if (!clientId || !clientSecret) throw new Error('Missing AMAZON_CLIENT_ID or AMAZON_CLIENT_SECRET');
  if (!appId) throw new Error('Missing --app-id / AMAZON_APP_ID');
  if (!apk || !fs.existsSync(apk)) throw new Error(`APK not found: ${apk}`);

  const apkBuf = fs.readFileSync(apk);
  const apkName = path.basename(apk);
  const token = await getAccessToken(clientId, clientSecret);
  const auth = { authorization: `Bearer ${token}` };

  // 1. Check active edit or create a new upcoming edit
  let editRes = await fetchJson(`${SUBMISSION_BASE}/applications/${encodeURIComponent(appId)}/edits`, {
    method: 'GET',
    headers: auth,
  });
  let editId = editRes.ok && editRes.json && editRes.json.id ? editRes.json.id : '';
  let editEtag = editRes.etag;

  if (!editId) {
    const created = await fetchJson(`${SUBMISSION_BASE}/applications/${encodeURIComponent(appId)}/edits`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: '{}',
    });
    if (!created.ok) {
      if (isInReviewError(created.status, created.text)) {
        console.log(`::notice::Amazon Appstore already has a submission in review for ${appId}; skipping upload until review completes.`);
        return { skipped: true, reason: 'in_review' };
      }
      throw new Error(`Failed to create Amazon Appstore edit (HTTP ${created.status}): ${created.text.slice(0, 400)}`);
    }
    editId = created.json && created.json.id;
    editEtag = created.etag;
  } else if (editRes.json && editRes.json.status && !isEditableStatus(editRes.json.status)) {
    console.log(`::notice::Amazon Appstore edit ${editId} is in status ${editRes.json.status}; skipping upload until review completes.`);
    return { skipped: true, reason: editRes.json.status };
  }

  if (!editId) throw new Error('Could not obtain Amazon Appstore edit ID');
  console.log(`Using Amazon Appstore edit ${editId} for app ${appId}`);

  // 2. List existing APKs and replace the first APK (or upload a fresh APK if none exists)
  const apksRes = await fetchJson(`${SUBMISSION_BASE}/applications/${encodeURIComponent(appId)}/edits/${encodeURIComponent(editId)}/apks`, {
    method: 'GET',
    headers: auth,
  });
  if (!apksRes.ok) {
    throw new Error(`Failed to list APKs in edit ${editId} (HTTP ${apksRes.status}): ${apksRes.text.slice(0, 400)}`);
  }
  const existingApks = Array.isArray(apksRes.json) ? apksRes.json : [];

  if (existingApks.length > 0 && existingApks[0].id) {
    const oldApkId = existingApks[0].id;
    const oldDetail = await fetchJson(
      `${SUBMISSION_BASE}/applications/${encodeURIComponent(appId)}/edits/${encodeURIComponent(editId)}/apks/${encodeURIComponent(oldApkId)}`,
      { method: 'GET', headers: auth }
    );
    const replaceHeaders = {
      ...auth,
      'content-type': 'application/vnd.android.package-archive',
      'fileName': apkName,
    };
    if (oldDetail.etag) replaceHeaders['if-match'] = oldDetail.etag;
    const replaced = await fetchJson(
      `${SUBMISSION_BASE}/applications/${encodeURIComponent(appId)}/edits/${encodeURIComponent(editId)}/apks/${encodeURIComponent(oldApkId)}/replace`,
      { method: 'PUT', headers: replaceHeaders, body: apkBuf }
    );
    if (!replaced.ok) {
      throw new Error(`Failed to replace APK ${oldApkId} (HTTP ${replaced.status}): ${replaced.text.slice(0, 400)}`);
    }
    console.log(`Replaced Amazon APK ${oldApkId} with ${apkName} (${(apkBuf.length / 1048576).toFixed(2)} MB)`);
  } else {
    const uploaded = await fetchJson(
      `${SUBMISSION_BASE}/applications/${encodeURIComponent(appId)}/edits/${encodeURIComponent(editId)}/apks/upload`,
      {
        method: 'POST',
        headers: {
          ...auth,
          'content-type': 'application/vnd.android.package-archive',
          'fileName': apkName,
        },
        body: apkBuf,
      }
    );
    if (!uploaded.ok) {
      throw new Error(`Failed to upload APK ${apkName} (HTTP ${uploaded.status}): ${uploaded.text.slice(0, 400)}`);
    }
    console.log(`Uploaded new Amazon APK ${apkName} (${(apkBuf.length / 1048576).toFixed(2)} MB)`);
  }

  // 3. Optionally update en-US recentChanges
  if (releaseNotes) {
    const listUrl = `${SUBMISSION_BASE}/applications/${encodeURIComponent(appId)}/edits/${encodeURIComponent(editId)}/listings/en-US`;
    const curListing = await fetchJson(listUrl, { method: 'GET', headers: auth });
    if (curListing.ok && curListing.json) {
      const updatedBody = { ...curListing.json, recentChanges: String(releaseNotes).slice(0, 4000) };
      const putHeaders = { ...auth, 'content-type': 'application/json' };
      if (curListing.etag) putHeaders['if-match'] = curListing.etag;
      await fetchJson(listUrl, { method: 'PUT', headers: putHeaders, body: JSON.stringify(updatedBody) });
    }
  }

  // 4. Validate and commit edit
  if (commit) {
    const latestEdit = await fetchJson(`${SUBMISSION_BASE}/applications/${encodeURIComponent(appId)}/edits/${encodeURIComponent(editId)}`, {
      method: 'GET',
      headers: auth,
    });
    const commitHeaders = { ...auth };
    if (latestEdit.etag || editEtag) commitHeaders['if-match'] = latestEdit.etag || editEtag;
    const committed = await fetchJson(
      `${SUBMISSION_BASE}/applications/${encodeURIComponent(appId)}/edits/${encodeURIComponent(editId)}/commit`,
      { method: 'POST', headers: commitHeaders }
    );
    if (!committed.ok) {
      throw new Error(`Failed to commit Amazon Appstore edit ${editId} (HTTP ${committed.status}): ${committed.text.slice(0, 400)}`);
    }
    console.log(`Committed Amazon Appstore edit ${editId} for review.`);
  }

  return { editId, committed: !!commit };
}

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  runUpload(args).catch((err) => {
    console.error(err && err.message ? err.message : err);
    process.exit(1);
  });
}

module.exports = {
  LWA_TOKEN_URL,
  SUBMISSION_BASE,
  buildLwaTokenParams,
  parseArgs,
  isEditableStatus,
  isInReviewError,
  runUpload,
};
