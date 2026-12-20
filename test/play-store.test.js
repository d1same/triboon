'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

function pngSize(rel) {
  const buf = fs.readFileSync(path.join(root, rel));
  assert.strictEqual(buf.slice(1, 4).toString('ascii'), 'PNG', `${rel} should be a valid PNG`);
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

test('Google Play Android build: playRelease strips REQUEST_INSTALL_PACKAGES without altering direct release APK', () => {
  const gradle = read('android/app/build.gradle');
  assert.match(gradle, /buildConfigField "boolean", "PLAY_DISTRIBUTION", "false"/);
  assert.match(gradle, /playRelease\s*\{[\s\S]*initWith release[\s\S]*buildConfigField "boolean", "PLAY_DISTRIBUTION", "true"/);
  assert.match(gradle, /bundlePlayRelease/);

  const playManifest = read('android/app/src/playRelease/AndroidManifest.xml');
  assert.match(playManifest, /android\.permission\.REQUEST_INSTALL_PACKAGES[\s\S]*tools:node="remove"/);
  assert.match(playManifest, /androidx\.core\.content\.FileProvider[\s\S]*tools:node="remove"/);

  const mainManifest = read('android/app/src/main/AndroidManifest.xml');
  assert.match(mainManifest, /android\.software\.leanback" android:required="false"/);
  assert.match(mainManifest, /android\.hardware\.touchscreen" android:required="false"/);
  assert.match(mainManifest, /android\.intent\.category\.LEANBACK_LAUNCHER/);
  assert.match(mainManifest, /android\.intent\.category\.LAUNCHER/);
  assert.match(mainManifest, /android:resizeableActivity="true"/);
});

test('Google Play Android shell: MainActivity and web UI route Play builds through Google Play updates', () => {
  const java = read('android/app/src/main/java/app/triboon/tv/MainActivity.java');
  assert.match(java, /BuildConfig\.PLAY_DISTRIBUTION \? "play" : "direct"/);
  assert.match(java, /private void openPlayStoreListing\(\)/);
  assert.match(java, /if \(BuildConfig\.PLAY_DISTRIBUTION\)\s*\{\s*openPlayStoreListing\(\);\s*return;\s*\}/);

  const html = read('web/index.html');
  assert.match(html, /function isPlayStoreAndroidShell\(\)/);
  assert.match(html, /ver\.distribution === 'play'/);
  assert.match(html, /Triboon updates automatically through Google Play\./);
});

test('Google Play listing assets and privacy policy match Play Console dimensions', () => {
  assert.deepStrictEqual(pngSize('android/play-store/icon-512.png'), { width: 512, height: 512 });
  assert.deepStrictEqual(pngSize('android/play-store/feature-graphic-1024x500.png'), { width: 1024, height: 500 });
  assert.deepStrictEqual(pngSize('android/play-store/tv-banner-1280x720.png'), { width: 1280, height: 720 });
  assert.ok(fs.existsSync(path.join(root, 'PRIVACY.md')), 'PRIVACY.md exists');
  assert.ok(fs.existsSync(path.join(root, 'android/play-store/PLAY_STORE_LISTING.md')), 'Play Console listing guide exists');
  assert.ok(fs.existsSync(path.join(root, '.github/workflows/play.yml')), 'Play Store AAB workflow exists');
  assert.ok(fs.existsSync(path.join(root, 'android/play-store/upload-play.js')), 'Google Play auto-upload script exists');
});

test('Google Play CI auto-publish: play.yml runs signed AAB + Play upload on v* tags and workflow_dispatch', () => {
  const wf = read('.github/workflows/play.yml');
  assert.match(wf, /tags:\s*\['v\*'\]/);
  assert.match(wf, /startsWith\(github\.ref,\s*'refs\/tags\/v'\)/);
  assert.match(wf, /GOOGLE_PLAY_SERVICE_ACCOUNT_JSON/);
  assert.match(wf, /node android\/play-store\/upload-play\.js/);
  assert.match(wf, /PLAY_TRACK:\s*\$\{\{\s*inputs\.track \|\| 'alpha'\s*\}\}/);
});

test('Play promotion requires manual dispatch, the current release tag and matching Gradle code, without a rebuild', () => {
  const wf = read('.github/workflows/play.yml');
  assert.match(wf, /play-promote:[\s\S]*?github.event_name == 'workflow_dispatch' && inputs.promote_version_code != ''/);
  assert.match(wf, /test "\$TRACK" = production && test "\$REBUILD" = false/);
  assert.match(wf, /git rev-parse origin\/main[\s\S]*?GITHUB_REF\^\{commit\}[\s\S]*?upload-play\.js --promote-alpha/);
  assert.match(wf, /inputs\.build_signed && inputs\.promote_version_code == ''/);
  const { verifyPromotionCode } = require('../android/play-store/upload-play');
  const gradle = 'versionCode = 518\nversionName = "3.8.1"';
  verifyPromotionCode('518', 'v3.8.1', '3.8.1', gradle);
  for (const [code, tag, version] of [['517', 'v3.8.1', '3.8.1'], ['518', 'main', '3.8.1'], ['518', 'v3.8.0', '3.8.0']]) {
    assert.throws(() => verifyPromotionCode(code, tag, version, gradle), /exact tag/);
  }
});

function playEdit(targets, failAt) {
  const calls = [];
  const source = { name: '3.8.1 (518)', versionCodes: ['518'], status: 'completed', inAppUpdatePriority: 2,
    releaseNotes: [{ language: 'en-US', text: 'Triboon' }] };
  const tracks = [{ track: 'alpha', releases: [source] }, ...targets];
  const request = async (url, opts) => {
    const endpoint = url.split('/app.triboon.tv/edits')[1];
    calls.push({ action: opts.method + ' ' + endpoint, body: opts.body && JSON.parse(opts.body) });
    if (endpoint === failAt) return { ok: false, status: 409 };
    return { ok: true, json: endpoint === '' ? { id: 'edit' } : { tracks } };
  };
  const { promoteAlpha } = require('../android/play-store/upload-play');
  return { run: (code = '518') => promoteAlpha(code, 'mock', request),
    testers: (code = '518') => promoteAlpha(code, 'mock', request, { testersOnly: true }), calls, source };
}

test('Play promotion reuses alpha without upload and commits only listed production tracks in one edit', async () => {
  for (const tv of [false, true]) {
    const names = tv ? ['production', 'tv:production'] : ['production'];
    const fixture = playEdit([...names.map((track) => ({ track, releases: [{ status: 'completed', versionCodes: ['517'] }] })),
      { track: 'tv:alpha' }, { track: 'wear:production' }]);
    assert.deepStrictEqual(await fixture.run(), names);
    assert.deepStrictEqual(fixture.calls.map((c) => c.action), ['POST ', 'GET /edit/tracks',
      ...names.map((name) => 'PUT /edit/tracks/' + encodeURIComponent(name)), 'POST /edit:validate', 'POST /edit:commit']);
    assert.deepStrictEqual(fixture.calls.slice(2, -2).map((c) => c.body), names.map((track) => ({ track, releases: [fixture.source] })));
  }
});

test('Play promotion preserves drafts, staged releases, multi-APK targeting, newer versions and partial failures', async () => {
  const production = { track: 'production' };
  for (const release of [
    ...['draft', 'inProgress', 'halted', 'unknown'].map((status) => ({ status, versionCodes: ['517'] })),
    { status: 'completed', versionCodes: ['519'] }, { status: 'completed', versionCodes: ['516', '517'] },
    { status: 'completed', versionCodes: ['517'], countryTargeting: { countries: ['CA'] } },
  ]) {
    const fixture = playEdit([production, { track: 'tv:production', releases: [release] }]);
    await assert.rejects(fixture.run(), /Preserving|downgrade/);
    assert.deepStrictEqual(fixture.calls.map((c) => c.action), ['POST ', 'GET /edit/tracks', 'DELETE /edit']);
  }
  const same = playEdit([{ ...production, releases: [{ status: 'completed', versionCodes: ['518'] }] }]);
  assert.deepStrictEqual(await same.run(), []);
  assert.deepStrictEqual(same.calls.map((c) => c.action), ['POST ', 'GET /edit/tracks', 'DELETE /edit']);
  await assert.rejects(playEdit([production]).run('517'), /completed alpha/);
  const failure = playEdit([production, { track: 'tv:production' }], '/edit/tracks/tv%3Aproduction');
  await assert.rejects(failure.run(), /409/);
  assert.strictEqual(failure.calls.at(-1).action, 'DELETE /edit');
  assert.ok(!failure.calls.some((c) => c.action.includes(':commit')));
});

test('Google Play auto-upload helper: parses raw/base64 service account, signs RS256 JWT, and detects draft app fallback', () => {
  const crypto = require('node:crypto');
  const uploader = require('../android/play-store/upload-play.js');
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const sample = { client_email: 'ci@example.iam.gserviceaccount.com', private_key: privateKey };
  const raw = JSON.stringify(sample);
  const b64 = Buffer.from(raw, 'utf8').toString('base64');

  assert.strictEqual(uploader.parseServiceAccountJson(raw).client_email, sample.client_email);
  assert.strictEqual(uploader.parseServiceAccountJson(b64).client_email, sample.client_email);

  const jwt = uploader.buildJwtAssertion(sample, 1700000000);
  const parts = jwt.split('.');
  assert.strictEqual(parts.length, 3);
  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(`${parts[0]}.${parts[1]}`);
  verifier.end();
  const sigBuf = Buffer.from(parts[2].replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  assert.strictEqual(verifier.verify(publicKey, sigBuf), true, 'JWT RS256 signature must verify');

  const payload = JSON.parse(Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
  assert.strictEqual(payload.iss, sample.client_email);
  assert.strictEqual(payload.scope, 'https://www.googleapis.com/auth/androidpublisher');
  assert.strictEqual(payload.iat, 1700000000);
  assert.strictEqual(payload.exp, 1700003600);

  assert.strictEqual(uploader.isDraftAppError(400, 'Only releases with status draft may be created on draft app.'), true);
  assert.strictEqual(uploader.isDraftAppError(403, 'Version code 461 has already been used.'), false);

  const body = uploader.buildTrackReleaseBody({
    track: 'internal',
    versionCode: 461,
    status: 'completed',
    releaseName: '3.6.1 (461)',
    notes: 'Triboon v3.6.1',
  });
  assert.deepStrictEqual(body, {
    track: 'internal',
    releases: [{
      name: '3.6.1 (461)',
      versionCodes: ['461'],
      status: 'completed',
      releaseNotes: [{ language: 'en-US', text: 'Triboon v3.6.1' }],
    }],
  });
});

test('Play test promotion is explicit, reuses the signed alpha bundle and never edits production or tester lists', async () => {
  const wf = read('.github/workflows/play.yml');
  assert.match(wf, /promote_testers_only:\s*\n\s+description:[^\n]+\n\s+type: boolean\s+default: false/);
  assert.match(wf, /test "\$TRACK" = alpha && test "\$REBUILD" = false/);
  assert.match(wf, /PROMOTE_TESTERS_ONLY: \$\{\{ inputs\.promote_testers_only \}\}/);
  const names = ['qa', 'beta', 'Group A', 'tv:qa', 'tv:beta', 'tv:alpha', 'tv:Screeners'];
  const completed = { status: 'completed', versionCodes: ['517'] };
  const fixture = playEdit([...names, 'production', 'tv:production', 'wear:beta', 'automotive:qa', 'pc:qa']
    .map((track) => ({ track, releases: [completed] })));
  assert.deepStrictEqual(await fixture.testers(), names);
  assert.deepStrictEqual(fixture.calls.map((c) => c.action), ['POST ', 'GET /edit/tracks',
    ...names.map((name) => 'PUT /edit/tracks/' + encodeURIComponent(name)), 'POST /edit:validate', 'POST /edit:commit']);
  assert.deepStrictEqual(fixture.calls.slice(2, -2).map((c) => c.body), names.map((track) => ({ track, releases: [fixture.source] })));
});

test('Play test promotion skips unused, ambiguous, targeted, pending and newer tracks and rolls back failed edits', async () => {
  const completed = { status: 'completed', versionCodes: ['517'] };
  const fixture = playEdit([
    { track: 'qa', releases: [] }, { track: 'beta' }, { track: 'tv:qa', releases: [{ ...completed, status: 'draft' }] },
    { track: 'tv:beta', releases: [{ ...completed, status: 'inProgress', userFraction: 0.3 }] },
    { track: 'tablet', releases: [{ ...completed, countryTargeting: { countries: ['US'] } }] },
    { track: 'group', releases: [completed, completed] }, { track: 'group2', releases: [{ ...completed, versionCodes: ['518'] }] },
    { track: 'group3', releases: [{ ...completed, versionCodes: ['519'] }] }, { track: 'tv:production', releases: [completed] },
    { track: 'group4', releases: [{ ...completed, versionCodes: ['516','517'] }] }
  ]);
  assert.deepStrictEqual(await fixture.testers(), []);
  assert.deepStrictEqual(fixture.calls.map((c) => c.action), ['POST ', 'GET /edit/tracks', 'DELETE /edit']);
  await assert.rejects(playEdit([]).testers('517'), /completed alpha/);
  const failed = playEdit([{ track: 'qa', releases: [completed] }], '/edit/tracks/qa');
  await assert.rejects(failed.testers(), /409/);
  assert.equal(failed.calls.at(-1).action, 'DELETE /edit');
  assert.ok(!failed.calls.some((c) => c.action.includes(':commit')));
});
