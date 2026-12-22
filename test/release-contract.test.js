'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const publicMarkdown = [
  'CLAUDE.md',
  'README.md',
  'SECURITY.md',
  'THIRD-PARTY-NOTICES.md',
  'VERIFY.md',
  'clients/windows-px8/LIBMPV-SOURCE.md',
  'clients/windows-px8/README.md',
  'docs-android-tv-testing.md',
  'docs-app-updates.md',
  'docs-architecture.md',
  'docs-continue-watching.md',
  'docs-phase1-brief.md',
  'docs-playback-and-iptv.md',
  'docs-playback-remount.md',
  'docs-player-regression-map.md',
  'docs-setup.md',
  'docs-streaming-performance.md',
  'installer/windows/README.md',
  'test/fixtures/README.md',
];

test('release contract: package, Android, and CI tag versions agree', () => {
  const pkg = JSON.parse(read('package.json'));
  const gradle = read('android/app/build.gradle');
  const versionName = /versionName\s*=\s*"([^"]+)"/.exec(gradle);
  const versionCode = /versionCode\s*=\s*(\d+)/.exec(gradle);
  const clientPkg = JSON.parse(read('clients/windows-px8/package.json'));
  const tauri = JSON.parse(read('clients/windows-px8/src-tauri/tauri.conf.json'));
  const cargoVersion = /^version\s*=\s*"([^"]+)"/m.exec(read('clients/windows-px8/src-tauri/Cargo.toml'));
  assert.ok(/^\d+\.\d+\.\d+$/.test(pkg.version), `package version is semver: ${pkg.version}`);
  assert.strictEqual(versionName && versionName[1], pkg.version, 'Android versionName matches package.json');
  assert.ok(versionCode && Number(versionCode[1]) > 0, 'Android versionCode is a positive integer');
  assert.strictEqual(clientPkg.version, pkg.version, 'Windows client package version matches package.json');
  assert.strictEqual(tauri.version, pkg.version, 'Windows installer version matches package.json');
  assert.strictEqual(cargoVersion && cargoVersion[1], pkg.version, 'Windows Rust version matches package.json');
  const ref = process.env.GITHUB_REF_NAME || '';
  const tagEvent = process.env.GITHUB_REF_TYPE === 'tag' || String(process.env.GITHUB_REF || '').startsWith('refs/tags/');
  if (tagEvent) {
    assert.match(ref, /^v\d+\.\d+\.\d+$/, 'release events require a strict semver tag');
    assert.strictEqual(ref, `v${pkg.version}`, 'tag matches the app version');
  }
});

test('release contract: every package verification/release entrypoint exists in the clone', () => {
  const pkg = JSON.parse(read('package.json'));
  const required = [
    ['verify:full', 'bench/verify-before-update.ps1'],
    ['verify:live', 'bench/verify-live.js'],
    ['live channel pick', 'bench/live-channel-pick.js'],
    ['release:apk', 'bench/cut-apk-release.ps1'],
    ['Android stress', 'bench/android-tv-stress.ps1'],
    ['Android smoke', 'bench/android-tv-smoke.ps1'],
    ['Android remount', 'bench/android-tv-remount.ps1'],
    ['Android testing guide', 'docs-android-tv-testing.md'],
    ['release contract', 'test/release-contract.test.js'],
    ['license', 'LICENSE'],
    ['third-party notices', 'THIRD-PARTY-NOTICES.md'],
    ['Windows dependency lock', 'installer/windows/dependencies.lock.json'],
    ['Windows compiler bootstrap', 'installer/windows/install-inno.ps1'],
    ['libmpv mirror publisher', 'clients/windows-px8/scripts/mirror-libmpv.ps1'],
  ];
  for (const [name, rel] of required) {
    assert.ok(fs.existsSync(path.join(root, rel)), `${name} entrypoint is tracked: ${rel}`);
    if (fs.existsSync(path.join(root, '.git'))) {
      assert.doesNotThrow(() => execFileSync('git', ['ls-files', '--error-unmatch', rel], { cwd: root, stdio: 'ignore' }),
        `${name} must be in the git index, not merely present locally: ${rel}`);
    }
  }
  assert.match(pkg.scripts.test, /^node --test --test-force-exit /,
    'npm test runs the Node test runner with forced process cleanup');
  assert.match(pkg.scripts.test, /--test-concurrency=1/,
    'top-level suites run sequentially because several integration suites own process-wide fetch/env state');
  assert.match(pkg.scripts.test, / --require \.\/test\/support\/blocking-stdio\.js /,
    'every test child writes its results with blocking stdio, so --test-force-exit cannot drop queued results on Linux');
  assert.match(pkg.scripts.test,
    / --test-reporter=spec --test-reporter-destination=stdout --test-reporter=\.\/test\/support\/complete-run-reporter\.js --test-reporter-destination=stderr /,
    'npm test keeps the readable report and fails a run whose results from any file did not fully arrive');
  const listedTests = [...pkg.scripts.test.matchAll(/test\/[^\s]+\.test\.js/g)].map((match) => match[0]).sort();
  const expectedTests = fs.readdirSync(path.join(root, 'test'))
    .filter((name) => name.endsWith('.test.js'))
    .map((name) => `test/${name}`)
    .sort();
  assert.deepStrictEqual(listedTests, expectedTests,
    'npm test explicitly lists every top-level test suite and cannot auto-run fixture generators');
  assert.doesNotMatch(pkg.scripts.test, /gen-fixtures|test\/fixtures/,
    'npm test never mutates the checkout by executing fixture helpers');
  // 6th Audit #8: required Android helper & audit-invariants suite must exist in every checkout
  // and be tracked in git for CI / release cuts (enforced in CI or TRIBOON_STRICT_TRACKED=1).
  const requiredNewReleaseFiles = [
    'android/app/src/main/java/app/triboon/tv/NativeDuration.java',
    'android/app/src/test/java/app/triboon/tv/NativeDurationTest.java',
    'test/audit-invariants.test.js',
  ];
  for (const rel of requiredNewReleaseFiles) {
    assert.ok(fs.existsSync(path.join(root, rel)), `required release file exists: ${rel}`);
  }
  if (fs.existsSync(path.join(root, '.git')) && (process.env.CI || process.env.GITHUB_ACTIONS || process.env.TRIBOON_STRICT_TRACKED === '1')) {
    for (const rel of [...listedTests, ...requiredNewReleaseFiles]) {
      assert.doesNotThrow(() => execFileSync('git', ['ls-files', '--error-unmatch', rel], { cwd: root, stdio: 'ignore' }),
        `required release/test file must be tracked in git: ${rel}`);
    }
  }
  const gitignoreLines = read('.gitignore').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  assert.ok(gitignoreLines.includes('AGENTS.md'), 'AGENTS.md is local-only via .gitignore');
  for (const rel of listedTests) {
    if (rel === 'test/release-contract.test.js') continue;
    const src = read(rel);
    assert.doesNotMatch(
      src,
      /\b(?:read|readFileSync|existsSync|join)\s*\([^)]*['"`]AGENTS\.md['"`]/,
      `${rel} must not read gitignored local file AGENTS.md (breaks clean CI checkouts)`
    );
  }
  assert.match(read('bench/verify-before-update.ps1'),
    /android-tv-stress\.ps1[\s\S]+-Device \$AndroidDevice[\s\S]+-InstallApk/,
    'the full gate installs the APK it just built before emulator stress');
});

test('release contract: public install and security docs stay current', () => {
  const readme = read('README.md');
  const setup = read('docs-setup.md');
  const updates = read('docs-app-updates.md');
  const unraid = read('unraid/triboon.xml');
  const security = read('SECURITY.md');
  const issueForm = read('.github/ISSUE_TEMPLATE/bug_report.yml');
  const issueConfig = read('.github/ISSUE_TEMPLATE/config.yml');
  const web = read('web/index.html');

  assert.match(readme, /https:\/\/github\.com\/d1same\/triboon\/pkgs\/container\/triboon/,
    'README links the human-facing public container package');
  assert.match(readme, /docker run[^\n]+ghcr\.io\/d1same\/triboon:latest/,
    'README quick start runs the published image without requiring a source build');
  assert.match(readme, /trusted LAN[\s\S]+(?:VPN|HTTPS reverse proxy)/i,
    'README warns about first-run setup and safe remote access');

  assert.match(setup, /https:\/\/docs\.wyzie\.io\/subs\/usage\/api-keys/);
  assert.match(setup, /https:\/\/store\.wyzie\.io\/redeem/);
  assert.match(setup, /1,000 requests per (?:UTC )?day/i);
  assert.doesNotMatch(setup, /free and unlimited|needs \*\*no\s+key/i,
    'setup never claims the current Wyzie service works without a key or limit');
  assert.match(setup, /https:\/\/docs\.trakt\.tv\/docs\/create-an-app/);
  assert.doesNotMatch(setup, /https:\/\/trakt\.tv\/oauth\/applications/,
    'setup never points at the retired Trakt app URL');
  assert.match(web, /https:\/\/docs\.trakt\.tv\/docs\/create-an-app/);
  assert.doesNotMatch(web, /https:\/\/trakt\.tv\/oauth\/applications/,
    'the live Settings UI never points at the retired Trakt app URL');
  assert.match(setup, /cookies\.txt/i);
  assert.match(setup, /YouTube Data API v3[\s\S]+google\.com\/device[\s\S]+Incognito/i,
    'Music setup documents both official Google Cloud TV-device OAuth and long-lived Incognito session import');

  assert.match(updates, /https:\/\/github\.com\/d1same\/triboon\/pkgs\/container\/triboon/);
  assert.match(updates, /anonymous|unauthenticated/i);
  assert.match(updates, /linux\/amd64/);
  assert.match(updates, /linux\/arm64/);
  assert.match(updates, /\/api\/server/);
  assert.match(updates, /releases\/latest\/download\/Triboon-Windows-Client\.exe/,
    'update docs publish a stable Windows client link distinct from the server installer');
  assert.match(unraid, /<Registry>https:\/\/github\.com\/d1same\/triboon\/pkgs\/container\/triboon<\/Registry>/);

  assert.match(security, /security\/advisories\/new/);
  assert.match(security, /Do \*\*not\*\* open a public issue/);
  assert.doesNotMatch(security, /SignPath Foundation/i,
    'SECURITY.md must not claim unapproved SignPath Foundation signing');
  assert.match(updates, /triboon-app\.tar\.gz/,
    'update docs publish the executable-free in-place Windows server app bundle link');
  assert.match(issueForm, /Do not paste API keys, passwords/);
  assert.match(issueConfig, /blank_issues_enabled:\s*false/,
    'public blank issues cannot bypass the private-reporting and redaction guidance');
  assert.match(web, /current free tier includes 1,000 requests per day/);
  assert.doesNotMatch(web, /unlimited free subtitle search/);
});

test('release contract: tracked public Markdown links resolve inside the clone', () => {
  const links = [];
  for (const rel of publicMarkdown) {
    const source = read(rel);
    for (const match of source.matchAll(/!?\[[^\]]*\]\(([^)]+)\)/g)) links.push([rel, match[1]]);
    for (const match of source.matchAll(/<(?:a|img)\b[^>]*(?:href|src)="([^"]+)"[^>]*>/gi)) links.push([rel, match[1]]);
  }

  for (const [from, raw] of links) {
    const target = String(raw).trim().replace(/^<|>$/g, '').split(/\s+["']/)[0];
    if (!target || target.startsWith('#') || /^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
    const filePart = target.split('#', 1)[0].split('?', 1)[0];
    if (!filePart) continue;
    const resolved = path.resolve(path.dirname(path.join(root, from)), decodeURIComponent(filePart));
    assert.ok(fs.existsSync(resolved), `${from} link resolves: ${target}`);
  }
});

test('release contract: Android verification fails fast on device and app preconditions', () => {
  const verify = read('bench/verify-before-update.ps1');
  const stress = read('bench/android-tv-stress.ps1');
  const verifyReadyCall = verify.indexOf('$AndroidDevice = Resolve-ReadyAndroidDevice');
  const firstRepositoryGate = verify.indexOf('Invoke-Gate "git diff whitespace"');
  assert.ok(verifyReadyCall >= 0 && verifyReadyCall < firstRepositoryGate,
    'verify:full checks the Android device before running expensive repository gates');
  assert.match(verify, /sys\.boot_completed/,
    'verify:full requires Android to finish booting');

  const stressReadyCall = stress.indexOf('$Device = Resolve-ReadyAndroidDevice');
  const apkInstall = stress.indexOf('if ($InstallApk)');
  assert.ok(stressReadyCall >= 0 && stressReadyCall < apkInstall,
    'standalone stress checks the exact ADB device before installing or launching');
  assert.match(stress, /INSTALL_FAILED_UPDATE_INCOMPATIBLE[\s\S]+keeping the signed install and continuing/,
    'stress must not fail the Shield gate by overwriting a release-signed install with a debug APK');
  assert.match(stress, /reason: 'server-unreachable'[\s\S]+reason: 'app-gate'/,
    'stress distinguishes an unreachable server from an unfinished authentication gate');
  assert.match(stress, /gateLogin[\s\S]+gateSetup[\s\S]+gateProfiles[\s\S]+gatePin/,
    'stress reports actionable login, setup, profile, and PIN preconditions');
  assert.match(stress, /function Ensure-EmulatorServerRoute[\s\S]+127\.0\.0\.1[\s\S]+10\.0\.2\.2[\s\S]+Invoke-RestMethod[\s\S]+Invoke-Adb reverse "tcp:\$devicePort" "tcp:\$HostServerPort"/,
    'stress verifies the host Triboon server before bridging a loopback-configured emulator, including 10.0.2.2');
  assert.match(stress, /hostname === '10\.0\.2\.2'[\s\S]+location\.replace\('http:\/\/127\.0\.0\.1:'[\s\S]+serverVersion[\s\S]+hostVersion/,
    'stress moves 10.0.2.2 onto 127.0.0.1 so adb reverse reaches the verify server, and refuses a version mismatch');
  assert.match(verify, /AndroidHostServerPort[\s\S]+android-tv-stress\.ps1[\s\S]+-HostServerPort \$AndroidHostServerPort/,
    'verify:full forwards the emulator host-port route into the Android stress gate');
  assert.match(verify, /household IPTV first-byte \+ retune[\s\S]+verify-live\.js --base \$LiveBase --iptv/,
    'verify:full runs household IPTV first-byte retune against the live server');
  assert.match(verify, /Local library next episode[\s\S]+test\/local-next-episode\.test\.js/,
    'verify:full runs the local TV library next-episode smoke before the full Node suite');
  assert.match(stress, /api\('\/api\/watchlist'\)[\s\S]+api\('\/api\/watch' \+ profileQ\(\)\)[\s\S]+exact -VodKey was not found/,
    'stress resolves and requires the exact requested VOD fixture instead of silently testing an unrelated home card');
  assert.match(stress, /const candidate = document\.getElementById\('chMultiBtn'\);[\s\S]+candidate && candidate\.offsetParent !== null/,
    'stress waits for the Live TV Multiview launcher to become visible, not merely exist in the static shell');
  assert.match(stress, /multiLiveRetryReady[\s\S]+focus -eq 'chMultiBtn'[\s\S]+retriedAfterFocusedHandoff/,
    'stress permits only one evidence-preserving Multiview retry after confirming the launcher still owns focus');
  const bootStop = stress.indexOf("if (!$boot.ok)");
  const pageChurn = stress.indexOf('$page = Invoke-CdpJson');
  assert.ok(bootStop >= 0 && bootStop < pageChurn,
    'failed app preconditions stop stress before page, IPTV, and VOD checks can cascade');
});

test('release contract: Android in-app updates verify repository, identity, signer, and version', () => {
  const activity = read('android/app/src/main/java/app/triboon/tv/MainActivity.java');
  const policy = read('android/app/src/main/java/app/triboon/tv/UpdateVerifier.java');
  assert.match(policy, /\/d1same\/triboon\/releases\/latest\/download\/triboon/,
    'the native updater accepts stable assets only from the official repository');
  assert.doesNotMatch(policy, /\[\^\/\]\+\/\[\^\/\]\+\/releases/,
    'an arbitrary GitHub owner/repository cannot supply an app update');
  assert.match(policy, /PACKAGE_NAME\s*=\s*"app\.triboon\.tv"/);
  assert.match(policy, /RELEASE_CERT_SHA256\s*=[\s\S]+c0b1e2d90b443b07fe4ec4001496539aeb810d2bb9bba9a5f1d8781aa7e28d42/);
  assert.match(policy, /candidateVersionCode > installedVersionCode/);
  assert.match(activity, /GET_SIGNING_CERTIFICATES[\s\S]+getApkContentsSigners\(\)/,
    'the downloaded archive signer is read through PackageManager');
  assert.match(activity, /verifyDownloadedUpdate\(out\)[\s\S]+launchApkInstall\(out\)/,
    'verification happens before Package Installer is opened');
  assert.match(activity, /APP_UPDATE_MAX_BYTES[\s\S]+total > APP_UPDATE_MAX_BYTES/,
    'the updater bounds a malicious or corrupt download');
});

test('release contract: B15A-01 A1-1 Android 9 and 10 read the update signer through the old flag when signingInfo is empty', () => {
  const activity = read('android/app/src/main/java/app/triboon/tv/MainActivity.java');
  const policy = read('android/app/src/main/java/app/triboon/tv/UpdateVerifier.java');
  const start = activity.indexOf('private boolean verifyDownloadedUpdate(');
  const end = activity.indexOf('private String sha256Hex(', start);
  assert.ok(start > 0 && end > start, 'verifyDownloadedUpdate is present');
  const verify = activity.slice(start, end);
  assert.match(verify, /PackageManager\.GET_SIGNING_CERTIFICATES\s*\|\s*android\.content\.pm\.PackageManager\.GET_SIGNATURES/,
    'on API 28+ the archive is read with both the new and the old signer flag');
  assert.doesNotMatch(verify, /candidate\.signingInfo == null\) return false/,
    'an empty signingInfo (Android 9/10 archives) no longer refuses the update by itself');
  assert.match(verify, /candidate\.signingInfo != null[\s\S]+getApkContentsSigners\(\)[\s\S]+candidate\.signatures[\s\S]+UpdateVerifier\.pickSingleSigner\(/,
    'the new signer list is read first and the old candidate.signatures only as a fallback');
  assert.match(verify, /if \(signerCert == null\) return false;[\s\S]+sha256Hex\(signerCert\)[\s\S]+UpdateVerifier\.metadataAllowed\(/,
    'no readable single signer still refuses; the pinned release fingerprint check is unchanged');
  assert.match(policy, /static byte\[\] pickSingleSigner\(byte\[\]\[\] signingInfoSigners, byte\[\]\[\] legacySigners\)/,
    'the signer choice is a pure helper the JVM tests cover');
});

test('release contract: local APK publishing cannot ship a debug build or overwrite assets', () => {
  const release = read('bench/cut-apk-release.ps1');
  const workflow = read('.github/workflows/docker.yml');
  assert.match(release, /assembleRelease/);
  assert.doesNotMatch(release, /assembleDebug|debug\.keystore|--clobber/);
  assert.match(release, /already exists; refusing to overwrite immutable assets/);
  assert.match(release, /Publishing requires a completely clean worktree/);
  assert.match(release, /Remote tag \$tag does not point at HEAD/);
  assert.match(release, /No successful main push workflow exists/);
  assert.match(release, /gh run list --branch main --commit \$head --workflow docker\.yml --event push/,
    'the fallback accepts CI only from a push on main for the exact release commit');

  const ciCert = /EXPECTED_CERT_SHA256:\s*([0-9a-f]{64})/.exec(workflow);
  const localCert = /expectedReleaseCertSha256\s*=\s*'([0-9a-f]{64})'/.exec(release);
  assert.ok(ciCert && localCert, 'CI and the local fallback both pin a release certificate');
  assert.strictEqual(localCert[1], ciCert[1], 'the local fallback pins the same production signer as CI');
  assert.match(release, /Get-LatestAndroidBuildTool[\s\S]+ANDROID_HOME[\s\S]+build-tools/,
    'APK inspection uses the Android SDK build-tools, not a PATH shadow');
  assert.match(release, /@\('verify', '--verbose', '--print-certs', \$apk\)/,
    'the fallback requires apksigner verification and certificate output');
  assert.match(release, /certificate SHA-256 digest:[\s\S]+pinned Triboon production signer/,
    'the built APK certificate must match the production fingerprint');
  assert.match(release, /@\('dump', 'badging', \$apk\)[\s\S]+versionName[\s\S]+-cne \$ver/,
    'the APK embedded versionName must match package.json');
  assert.match(release, /releases\/latest\/download\/triboon\.apk[\s\S]+Stable APK signature verification[\s\S]+versionCode[\s\S]+must be greater than current stable/,
    'the fallback requires a production-signed APK with a versionCode above the public stable APK');
  assert.ok(release.indexOf('$certOutput =') < release.indexOf('# --- stage the two published APK names'),
    'APK identity is verified before release aliases are staged');
  assert.match(release, /gh release create \$tag @files --verify-tag/);
});

test('release contract: tag artifacts publish only after provenance and native gates', () => {
  const workflow = read('.github/workflows/docker.yml');
  assert.match(workflow, /sdkmanager "platforms;android-36\.1" "build-tools;36\.1\.0"/,
    'Android CI installs the exact minor platform and build-tools used by compileSdk');
  assert.match(workflow, /test -d "\$ANDROID_HOME\/platforms\/android-36\.1"[\s\S]+test -x "\$ANDROID_HOME\/build-tools\/36\.1\.0\/aapt"/,
    'Android CI validates both locked SDK inputs before Gradle runs');
  assert.match(workflow, /concurrency:[\s\S]+group: triboon-\$\{\{ github\.workflow \}\}-\$\{\{ github\.ref \}\}[\s\S]+cancel-in-progress: \$\{\{ github\.ref == 'refs\/heads\/main' \}\}/,
    'same-ref runs serialize while a newer main push supersedes stale latest-image work');
  assert.match(workflow, /release-preflight:[\s\S]+test "\$TAG" = "v\$version"[\s\S]+git rev-parse origin\/main/,
    'tag preflight binds the exact package version to current main');
  assert.match(workflow, /docker-main:[\s\S]+github\.ref == 'refs\/heads\/main'[\s\S]+type=raw,value=latest/,
    'main publishes only latest/sha images');
  assert.match(workflow, /docker-main:[\s\S]+needs: \[test, android, windows-client\]/,
    'main cannot publish a container from a commit whose native Windows client does not compile');
  assert.match(workflow, /docker-release:[\s\S]+needs: \[release-preflight, release-apk, release-windows-server, release-app-bundle, windows-client\][\s\S]+type=semver/,
    'the semver image waits for every native release artifact including the app update bundle');
  assert.match(workflow, /docker-release:[\s\S]+Revalidate current main before publishing the immutable image[\s\S]+git rev-parse origin\/main[\s\S]+GITHUB_SHA[\s\S]+type=semver/,
    'the semver image revalidates main immediately before its publish job');
  assert.match(workflow, /verify-public-container-main:[\s\S]+needs: docker-main[\s\S]+Verify anonymous latest manifest, revision, health, and API version[\s\S]+imagetools inspect --raw[\s\S]+linux\/amd64[\s\S]+linux\/arm64[\s\S]+org\.opencontainers\.image\.revision[\s\S]+\/api\/server/,
    'main verifies the published latest image without registry credentials');
  assert.match(workflow, /verify-public-container-release:[\s\S]+needs: docker-release[\s\S]+Verify anonymous semver and latest manifests, revision, health, and API version[\s\S]+manifest-semver\.json[\s\S]+manifest-latest\.json[\s\S]+docker pull "\$image"[\s\S]+docker pull "\$latest"[\s\S]+latest_revision[\s\S]+\/api\/server/,
    'release publication verifies semver end to end and rechecks anonymous latest against the tagged commit');
  assert.match(workflow, /publish-release:[\s\S]+needs: \[[^\]]*verify-public-container-release[^\]]*\]/,
    'native release assets cannot become public before the semver container passes its public smoke');
  assert.match(workflow, /test -x "\$apksigner" \|\|/,
    'APK verification cannot skip apksigner');
  assert.match(workflow, /EXPECTED_CERT_SHA256:\s*c0b1e2d90b443b07fe4ec4001496539aeb810d2bb9bba9a5f1d8781aa7e28d42[\s\S]+certificate SHA-256 digest: \$EXPECTED_CERT_SHA256/,
    'APK verification pins the established release signer');
  assert.match(workflow, /STABLE_APK_URL:\s*https:\/\/github\.com\/d1same\/triboon\/releases\/latest\/download\/triboon\.apk[\s\S]+current_certs[\s\S]+current_code[\s\S]+new_code[\s\S]+-gt "\$current_code"/,
    'release CI compares signer, package, and monotonic versionCode with the current public APK');
  assert.match(workflow, /cmp -s "release-assets\/triboon-\$\{TAG\}\.apk" release-assets\/triboon\.apk[\s\S]+cmp -s "release-assets\/Triboon-Windows-Client-\$\{TAG\}\.exe" release-assets\/Triboon-Windows-Client\.exe[\s\S]+mapfile -t actual/,
    'stable/versioned aliases must be identical and the publisher whitelists assets');
  assert.match(workflow, /gh release create "\$TAG" release-assets\/\* --verify-tag[\s\S]+--draft/,
    'the publisher verifies the existing tag and uploads a complete draft before publication');
  assert.match(workflow, /git fetch --force --no-tags origin "refs\/tags\/\$TAG:refs\/tags\/\$TAG"[\s\S]+git fetch --no-tags origin \+refs\/heads\/main:refs\/remotes\/origin\/main[\s\S]+git rev-parse "\$TAG\^\{commit\}"[\s\S]+git rev-parse origin\/main[\s\S]+GITHUB_RUN_ID/,
    'the publisher revalidates the remote tag and current main, then only recovers a draft owned by the same workflow run');
  const usesRefs = [...workflow.matchAll(/^\s*-\s+uses:\s+([^\s#]+)/gm)].map((match) => match[1]);
  assert.ok(usesRefs.length > 0, 'workflow declares external actions');
  for (const ref of usesRefs) {
    assert.ok(ref.startsWith('./') || /@[0-9a-f]{40}$/.test(ref), `workflow action is pinned by full commit SHA: ${ref}`);
  }
  const nativeClient = workflow.slice(workflow.indexOf('windows-client:'));
  const windowsPackage = read('clients/windows-px8/scripts/build-package.ps1');
  assert.match(nativeClient, /\$buildParams = @\{[\s\S]+CacheDirectory = Join-Path \$env:RUNNER_TEMP 'triboon-libmpv'[\s\S]+ArtifactDirectory = 'dist'[\s\S]+\$buildParams\.Tag = \$env:TAG[\s\S]+\.\\clients\\windows-px8\\scripts\\build-package\.ps1 @buildParams/,
    'CI calls the same checked-in Windows package recipe with named parameters used locally');
  const setupAndroidUses = [...workflow.matchAll(/android-actions\/setup-android@[0-9a-f]{40}[^\n]*\s+with:\s+packages:\s*([^\s#]+)/g)];
  assert.equal(setupAndroidUses.length, 2, 'android and release-apk both pin setup-android packages');
  for (const match of setupAndroidUses) {
    assert.equal(match[1].replace(/['"]/g, ''), 'platform-tools',
      'Android SDK setup must not install the removed legacy tools package');
  }
  const archiveName = /\$libMpvArchiveName = '(mpv-dev-lgpl-x86_64-[^']+\.7z)'/.exec(windowsPackage);
  assert.ok(archiveName, 'the production libmpv bundle pins one LGPL archive name');
  const urlList = /\$libMpvArchiveUrls = @\(([^)]*)\)/.exec(windowsPackage);
  assert.ok(urlList, 'the libmpv archive has an ordered list of immutable source URLs');
  const libMpvUrls = [...urlList[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.equal(libMpvUrls.length, 2, 'libmpv sources are exactly the Triboon mirror and the upstream release');
  const mirror = /^https:\/\/github\.com\/d1same\/triboon\/releases\/download\/libmpv-([^/]+)\/([^/]+)$/.exec(libMpvUrls[0]);
  const upstream = /^https:\/\/github\.com\/zhongfly\/mpv-winbuild\/releases\/download\/([^/]+)\/([^/]+)$/.exec(libMpvUrls[1]);
  assert.ok(mirror, 'the first libmpv source is the Triboon libmpv-<tag> mirror, which survives upstream deletion');
  assert.ok(upstream, 'the fallback libmpv source is the immutable zhongfly LGPL release');
  assert.equal(mirror[1], upstream[1], 'the mirror tag is libmpv-<upstream release tag>');
  assert.equal(mirror[2], archiveName[1], 'the mirror serves the pinned archive name');
  assert.equal(upstream[2], archiveName[1], 'the upstream URL serves the pinned archive name');
  assert.match(windowsPackage, /foreach \(\$url in \$libMpvArchiveUrls\) \{\s+Write-Host "Downloading[^\n]+\s+try \{\s+Invoke-WebRequest -UseBasicParsing -Uri \$url -OutFile \$partialPath[\s\S]+?if \(Test-Sha256 -Path \$partialPath -Expected \$libMpvArchiveSha256\) \{\s+Move-Item -LiteralPath \$partialPath -Destination \$archivePath/,
    'each libmpv source is downloaded to a partial file and kept only when it matches the pinned SHA-256');
  assert.match(windowsPackage, /if \(\$CheckLibMpvSources\) \{[\s\S]+?-Method Head -Uri \$url[\s\S]+?\$reachable -notcontains \$libMpvArchiveUrls\[0\][\s\S]+?throw "The Triboon libmpv mirror is missing[^"]+mirror-libmpv\.ps1[^"]+"\s+\}\s+return\s+\}/,
    'the libmpv preflight fails clearly when the mirror is gone and names the publish script');
  assert.ok(windowsPackage.indexOf('if ($CheckLibMpvSources)') < windowsPackage.indexOf('$clientRoot ='),
    'the preflight runs before any Windows-only path setup, so it works on the Linux test runner');
  const testJob = workflow.slice(workflow.indexOf('\n  test:'), workflow.indexOf('\n  android:'));
  assert.match(testJob, /shell: pwsh\s+run: \.\/clients\/windows-px8\/scripts\/build-package\.ps1 -CheckLibMpvSources[\s\S]+run: npm test/,
    'CI checks the libmpv mirror in seconds, before the Node suite and every release job');
  assert.match(read('bench/verify-before-update.ps1'), /Invoke-Gate "Windows libmpv pin sources resolve" \{\s+& powershell[^\n]+build-package\.ps1 -CheckLibMpvSources\s+Assert-ExitCode/,
    'verify:full catches a deleted libmpv mirror before anyone tags');
  const mirrorScript = read('clients/windows-px8/scripts/mirror-libmpv.ps1');
  assert.match(mirrorScript, /Join-Path \$PSScriptRoot 'build-package\.ps1'/,
    'the mirror publisher reads the pins from the build recipe instead of keeping a second copy');
  assert.match(mirrorScript, /& \$gh release create \$mirrorTag \$archivePath --repo \$Repository --prerelease --latest=false/,
    'the mirror is a prerelease that never becomes /releases/latest for the app updaters');
  assert.match(mirrorScript, /\$mirrorTag -cne "libmpv-/,
    'mirror tags start with libmpv-, so they never match the v* release trigger');
  assert.ok(mirrorScript.indexOf('if (-not (Test-Archive $archivePath))') < mirrorScript.indexOf('release create'),
    'the mirror publisher checks the pinned SHA-256 before uploading');
  assert.match(mirrorScript, /Invoke-WebRequest -UseBasicParsing -Uri \$urls\[0\] -OutFile \$verifyPath\s+if \(-not \(Test-Archive \$verifyPath\)\)/,
    'the mirror publisher re-downloads and hash-checks the published asset');
  assert.doesNotMatch(mirrorScript, /--clobber|release delete|releases\/latest/,
    'the mirror publisher never replaces or deletes an existing mirror');
  assert.match(windowsPackage, /\$libMpvArchiveSha256 = '[0-9a-f]{64}'/,
    'the production libmpv bundle pins a reviewed SHA-256');
  assert.match(windowsPackage, /\$libMpvDllSha256 = '[0-9a-f]{64}'/,
    'the extracted runtime DLL has its own immutable content lock');
  assert.ok(windowsPackage.indexOf("Assert-Sha256 -Path $archivePath") < windowsPackage.indexOf('Invoke-Checked -Command $SevenZip'),
    'libmpv is checksum-verified before extraction');
  assert.doesNotMatch(windowsPackage, /releases\/latest|gh release download/,
    'the production native client never resolves a mutable latest release');
  assert.match(windowsPackage, /'test', '--locked'[\s\S]+'--features', 'player'[\s\S]+'run', 'tauri'[\s\S]+'build', '--features', 'player'/,
    'the shared recipe tests and builds the libmpv feature with MSVC');
  assert.match(nativeClient, /toolchain: stable-x86_64-pc-windows-msvc/,
    'the native client never falls back to the GNU Rust target or a PATH-shadowed linker');
  for (const resource of ['libmpv-2.dll', 'LICENSE', 'THIRD-PARTY-NOTICES.md', 'LIBMPV-SOURCE.md',
    'LIBMPV-LICENSE.LGPL', 'RUST-DEPENDENCIES.md']) {
    assert.ok(windowsPackage.includes(`'${resource}'`), `Windows package recipe requires ${resource}`);
  }
  assert.match(windowsPackage, /Test-InstallerPayload[\s\S]+Find-HashMatch[\s\S]+Get-FileHash -Algorithm SHA256/,
    'the build extracts NSIS, validates the x64/versioned executable, and byte-checks every runtime/legal resource');
  assert.match(windowsPackage, /cargo metadata --locked[\s\S]+--filter-platform \$rustTarget/,
    'the installer carries a generated license inventory for the locked Windows Cargo graph');
  assert.match(nativeClient, /name: release-windows-client[\s\S]+Triboon-Windows-Client\*\.exe/,
    'tag builds stage the immutable Windows client pair for the final publisher');
  assert.match(workflow, /publish-release:[\s\S]+needs: \[[^\]]*windows-client[^\]]*\]/,
    'the final release cannot publish before the native Windows client passes');
  assert.match(workflow, /expected=\("Triboon-Windows-Client-\$\{TAG\}\.exe" "Triboon-Windows-Client\.exe"[\s\S]+Triboon-Windows-Server[\s\S]+triboon-[\s\S]+triboon-app-\$\{TAG\}\.tar\.gz" "triboon-app\.tar\.gz"/,
    'the exact release whitelist includes client, server, Android, and in-place app bundle pairs');
  assert.match(workflow, /release-app-bundle:[\s\S]+node scripts\/build-app-bundle\.js --tag "\$TAG" --out-dir dist/,
    'CI builds the deterministic executable-free app update bundle for tag releases');
  assert.doesNotMatch(workflow, /SignPath/i,
    'CI does not reference unapproved SignPath signing steps');
  assert.doesNotMatch(workflow, /--clobber/);
});

test('release contract: Docker downloads are pinned, verified, and carry license notices', () => {
  const dockerfile = read('Dockerfile');
  const dockerignore = read('.dockerignore');
  assert.match(dockerfile, /^FROM node:24-alpine@sha256:[0-9a-f]{64}$/m, 'base image is pinned by digest');
  assert.match(dockerfile, /^RUN apk upgrade --no-cache/m);
  assert.ok(dockerfile.includes('rm -rf /usr/local/lib/node_modules/npm'));
  assert.ok(dockerfile.includes('rm -f /usr/local/bin/npm /usr/local/bin/npx'));
  assert.ok(dockerfile.includes('CMD ["node", "server/index.js"]'));
  assert.match(dockerfile, /^ARG YTDLP_VERSION=\S+$/m);
  assert.match(dockerfile, /^ARG YTDLP_SHA256=[0-9a-f]{64}$/m);
  assert.match(dockerfile, /^ARG ALASS_VERSION=\S+$/m);
  assert.match(dockerfile, /^ARG ALASS_SHA256=[0-9a-f]{64}$/m);
  assert.match(dockerfile, /^ARG JELLYFIN_WEB_SHA256=[0-9a-f]{64}$/m);
  assert.strictEqual((dockerfile.match(/sha256sum -c -/g) || []).length, 3, 'yt-dlp, alass, and jellyfin-web are hash-checked');
  assert.match(read('THIRD-PARTY-NOTICES.md'), /jellyfin-web \| 10\.11\.11/);
  assert.doesNotMatch(dockerfile, /releases\/latest/, 'container build does not consume mutable release URLs');
  assert.match(dockerfile, /COPY LICENSE THIRD-PARTY-NOTICES\.md/);
  assert.match(dockerignore, /^!THIRD-PARTY-NOTICES\.md$/m,
    'third-party notice is present in the Docker build context');
  assert.match(dockerignore, /^\*$/m,
    'the public container uses a build-context allowlist');
  for (const allowed of ['package.json', 'LICENSE', 'server/', 'web/', 'docker/entrypoint.sh']) {
    assert.ok(dockerignore.split(/\r?\n/).includes(`!${allowed}`), `Docker context explicitly allows ${allowed}`);
  }
  assert.doesNotMatch(dockerfile, /^\s*COPY\s+\.\s/m,
    'the public image never copies the whole workspace');
  assert.match(read('LICENSE'), /^MIT License$/m);
  const notices = read('THIRD-PARTY-NOTICES.md');
  const ytdlpVer = dockerfile.match(/^ARG YTDLP_VERSION=(\S+)$/m)[1];
  const ytmusicVer = dockerfile.match(/ytmusicapi==([0-9.]+)/)[1];
  assert.ok(notices.includes(`| yt-dlp | ${ytdlpVer} |`), `THIRD-PARTY-NOTICES.md matches Dockerfile yt-dlp ${ytdlpVer}`);
  assert.ok(notices.includes(`| ytmusicapi | ${ytmusicVer} |`), `THIRD-PARTY-NOTICES.md matches Dockerfile ytmusicapi ${ytmusicVer}`);
  const winLock = JSON.parse(read('installer/windows/dependencies.lock.json'));
  assert.strictEqual(winLock.artifacts.ytDlp.version, ytdlpVer, 'Windows dependencies.lock.json yt-dlp matches Dockerfile');
  const dependabot = read('.github/dependabot.yml');
  assert.match(dependabot, /dependency-name:\s*"node"[\s\S]{0,120}version-update:semver-major/,
    'Dependabot ignores major Node bumps so node:24-alpine LTS security digests still update cleanly');
  const checker = require('../scripts/check-runtime-updates.js');
  assert.strictEqual(checker.isSameMajor('v24.22.1', 'v24.23.0'), true);
  assert.strictEqual(checker.isSameMajor('v24.23.0', 'v25.0.0'), false);
  const pins = checker.readCurrentPins();
  assert.strictEqual(pins.dockerYtdlpVersion, ytdlpVer);
  assert.strictEqual(pins.winYtdlpVersion, ytdlpVer);
  const planned = checker.planUpdates(pins, {
    node24: { version: 'v25.0.0', security: false },
    dockerNodeDigest: pins.dockerNodeDigest,
    ytdlp: { version: pins.dockerYtdlpVersion },
    ytmusicapi: { version: '2.0.0' },
  });
  assert.deepStrictEqual(planned, [], 'runtime checker refuses major bumps automatically');

  const windowsInstaller = read('installer/windows/build-installer.ps1');
  assert.match(windowsInstaller, /THIRD-PARTY-NOTICES\.md/,
    'Windows installer carries the repository third-party notice');
});

test('release contract: Windows server artifacts are locked before the tag publisher can run', () => {
  const lock = JSON.parse(read('installer/windows/dependencies.lock.json'));
  const workflow = read('.github/workflows/docker.yml');
  const builder = read('installer/windows/build-installer.ps1');
  const bootstrap = read('installer/windows/install-inno.ps1');

  for (const name of ['node', 'winsw', 'ffmpeg', 'ytDlp', 'alass', 'innoSetup']) {
    assert.match(lock.artifacts[name].sha256, /^[0-9a-f]{64}$/, `${name} is content locked`);
    assert.doesNotMatch(lock.artifacts[name].url, /\/latest(?:\/|$)/i, `${name} URL is immutable`);
  }
  assert.match(builder, /Get-LockedArtifact 'node'/);
  assert.match(builder, /Copy-Item \$lockPath .*windows-dependencies\.lock\.json/);
  assert.match(bootstrap, /Get-AuthenticodeSignature -LiteralPath \$installer/);
  assert.match(bootstrap, /Assert-Sha256 \$compiler \$inno\.compilerSha256/);
  assert.match(workflow, /release-windows-server:[\s\S]+install-inno\.ps1[\s\S]+build-installer\.ps1/);
  assert.doesNotMatch(workflow, /choco install innosetup/i);
});
