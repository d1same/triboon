# Triboon App Update Contract

Triboon ships one universal APK for Android TV, phones, and tablets - the same
binary adapts at runtime. Stable GitHub release asset names let every device
update from the same URL every time.

## Stable Download Link

The four stable links point to the latest Android APK, in-place server update
archive, Windows server installer and Windows desktop client.

```text
https://github.com/d1same/triboon/releases/latest/download/triboon.apk
https://github.com/d1same/triboon/releases/latest/download/triboon-app.tar.gz
https://github.com/d1same/triboon/releases/latest/download/Triboon-Windows-Server.exe
https://github.com/d1same/triboon/releases/latest/download/Triboon-Windows-Client.exe
```

Use the APK link in the Android in-app update button and Downloader shortcuts.
The `triboon-app.tar.gz` bundle carries only the executable-free Node/web app
payload (`package.json`, `server/*.js`, `web/`, notices, and the Windows
dependency lock) so packaged Windows Server installs can self-update in place
from **Settings → Status → Server update** under the already-signed `node.exe`
runtime without running an unsigned `.exe` installer (avoiding Windows 11 Smart
App Control blocks). The two Windows `.exe` links distinguish the self-hosted
server from the desktop viewing client; both direct `.exe` installers are
currently unsigned (use the Microsoft Store listing for a store-signed Windows
desktop client).

The in-place server updater checks for active viewing before downloading and
again before replacing the installed files. While a stream or recent player
heartbeat is active, the apply request returns HTTP 409 with `PLAYBACK_ACTIVE`
and a 60-second retry hint. Wait until viewing ends, then choose Update again.
No restart is queued. Update checks remain available. For manual Windows
service restarts and Docker replacements, check active sessions separately.
A fully buffered player without a heartbeat or an open stream can be invisible.

The Amazon Appstore client advertises audiobook playback from 3.8.0. Update
both the server and the client to display Audiobooks. The server administrator's
access rules and each profile's menu visibility still apply. An older Amazon
client keeps the section hidden when it loads newer server HTML.

Apple tag builds leave an existing draft or pending review in place. Check the
submission step for each platform after upload. A successful TestFlight upload
does not establish App Store approval. Replacing a waiting review or reusing
an editable version requires its exact identifier and an explicit operator
choice in the submission script.

## Release Asset Names

Every GitHub release must include this exact asset set plus its checksum
manifest:

```text
triboon-vX.Y.Z.apk
triboon.apk
triboon-app-vX.Y.Z.tar.gz
triboon-app.tar.gz
Triboon-Windows-Server-vX.Y.Z.exe
Triboon-Windows-Server.exe
Triboon-Windows-Client-vX.Y.Z.exe
Triboon-Windows-Client.exe
SHA256SUMS.txt
```

Versioned files preserve history. Stable aliases power fixed download links.
Each stable/versioned pair must be byte-identical. The final publisher rejects
missing, extra, or mismatched binary assets before it creates the checksum and
publishes the release.

(The legacy `triboon-tv.apk` / `triboon-mobile.apk` names were retired in the
v1.7.67 -> v1.7.68 migration once every installed device ran a build whose
in-app updater accepts `triboon.apk`.)

## Immutable Publishing Pipeline

GitHub Actions is the normal publisher. A `vX.Y.Z` tag release proceeds only
when all of these conditions hold:

- the tag exactly matches `package.json` and Android `versionName`;
- the tag commit is the current `origin/main` commit;
- the Node suite and Android `lintDebug testDebugUnitTest assembleDebug` pass;
- the release APK embeds the expected version and matches the pinned release
  signing-certificate SHA-256 digest;
- the Windows server installer uses the content-locked dependency manifest and
  verified Inno Setup compiler;
- the Windows client compiles with the MSVC Rust target against the
  checksum-locked LGPL libmpv bundle, passes its native/static contracts, and
  packages `libmpv-2.dll`, Triboon's license, notices, the verbatim LGPL
  license, source/rebuild instructions, and a generated inventory of the locked
  Rust dependency licenses;
- the semver Docker image waits for all four release artifact jobs (Android APK,
  Windows server installer, executable-free app update bundle, and Windows client
  installer);
- one final job downloads the immutable artifacts, checks the exact whitelist
  and byte-identical aliases, writes `SHA256SUMS.txt`, creates a draft, and
  publishes it once. Release jobs never use `--clobber` and never expose a
  partial release.

Main-branch pushes publish container `latest` and commit-SHA tags after Node,
Android, and Windows-client compile gates. Pull requests also compile the native
Windows client. Release tags publish the semver (and matching `latest`) container only after APK,
Windows server, app update bundle, and Windows client artifacts pass.

At the instant a release is published, `latest`, the immutable semver image,
the native assets, and the Git tag all resolve to that release commit. Later
tested pushes to `main` intentionally advance `latest` and its SHA tag without
moving the immutable semver image or existing APK/Windows release assets. Pin
`X.Y.Z` when byte-for-byte release immutability matters.

## Container And Unraid Publication Contract

The public package is
`https://github.com/d1same/triboon/pkgs/container/triboon`, and users pull it as
`ghcr.io/d1same/triboon:<tag>`. Main owns `latest` plus `sha-<commit>`; a release
tag owns immutable `X.Y.Z`.

A successful Docker publishing job is necessary but is not proof that Unraid
can install the image. Before calling a release complete:

- verify `latest` and `X.Y.Z` from an anonymous registry session with no stored
  GHCR credentials;
- confirm both manifest indexes contain `linux/amd64` and `linux/arm64` images
  (extra BuildKit provenance/attestation manifests are allowed);
- run the public `X.Y.Z` image in isolation with a fresh empty data volume and a
  loopback-only host port, wait for its health check, and confirm
  `GET /api/server` reports `X.Y.Z`;
- for a release cut, confirm `latest` is anonymously pullable and still
  represents the tagged commit at publication time; after later main pushes,
  confirm it represents the tested current main commit instead.

The published image is an application artifact, never a backup. Its layers and
metadata must not contain `data/`, `.env` files, provider credentials, imported
Music cookies, Android signing material, local logs/databases, or CI secrets.
Those values enter only at runtime through the mounted data folder, the
dashboard, or explicitly configured runtime environment variables. The
isolated public-image smoke must use disposable data and must not copy a real
owner's state into the container.

## Android Update Rules

The APK filename does not decide whether Android accepts an update. Android
updates only when all of these are true:

- The package id is the same.
- The APK is signed with the same signing key.
- The new Android `versionCode` is higher than the installed one.

The signing certificate is part of the update chain. Before publishing the APK,
compare the new APK certificate against the current stable APK certificate from
`/releases/latest/download/triboon.apk`. If the certificate changes, Android
will treat the APK as a different signing lineage and the normal update will
fail. Do not publish a replacement stable APK alias until the certificate match
and higher `versionCode` are confirmed.

## Version files

Keep the following files in sync before verification and tagging.

- Set `X.Y.Z` in `package.json` and Android `versionName` in
  `android/app/build.gradle`. Increase Android `versionCode`.
- In `clients/windows-px8/`, update `package.json`, `package-lock.json` and the
  app version in `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock` and
  `src-tauri/tauri.conf.json`. Leave dependency versions alone.
- Set `MARKETING_VERSION` and increment `CURRENT_PROJECT_VERSION` in
  `clients/apple/project.yml`. Update the major, minor and build components in
  `clients/roku/manifest` and the app versions in `clients/tizen/config.xml` and
  `clients/webos/appinfo.json`.
- Tag the verified commit on `main` as `vX.Y.Z` after the branch checks pass.

## GitHub and container publication checks

- GitHub `main` has the version bump and release fixes.
- Git tag `vX.Y.Z` points at the same commit.
- At publication time, GitHub Actions has published the Unraid/container image
  for `latest` and the semver tag, and both pass the anonymous multi-platform
  checks above. Later tested main pushes may advance only `latest` as described
  in the channel contract.
- The public release contains the four pairs and checksum manifest listed
  [above](#release-asset-names). Store binaries stay in their own workflows.

## Store follow-up

Tag workflows run independently of the final GitHub release. Inspect the
submission logs for each platform. A successful workflow may have built an
artifact, uploaded a build or preserved a pending review. Record which happened
and check the store before describing an update as available.

- [Google Play](android/play-store/PLAY_STORE_LISTING.md) uploads to alpha.
  When authorized, promote that same completed bundle to active testing tracks
  first and production separately. Both promotions require the tag to match
  the tip of `origin/main`. Finish them before advancing `main`, even for a
  documentation commit. Never move a published tag to satisfy that check.
- [Apple](clients/apple/TESTFLIGHT_SETUP.md), [Amazon](android/amazon-store/AMAZON_STORE_LISTING.md)
  and [Microsoft](clients/windows-px8/ms-store/MS_STORE_LISTING.md) have separate
  upload and review states. Check for an existing review or draft before a retry.
- [Roku](clients/roku/ROKU_STORE_LISTING.md), [LG](clients/webos/WEBOS_STORE_LISTING.md)
  and [Samsung](clients/tizen/TIZEN_STORE_LISTING.md) workflows produce packages.
  Their store steps are separate.

## In-App Update Behavior

Open **Preferences → Profiles → App updates** in the shared UI. Store-managed
clients show their platform's update instructions and hide direct APK and EXE
downloads. For direct installs, use the stable download link for the device.
Never hardcode a versioned filename in the update button.

- Direct Android installs show the APK update.
- The direct Windows client and Windows browsers show the desktop client update.
- Mac and Linux browsers offer the APK download.

**Server settings → Status → Server update** (`#serverUpdatePanel`) is
admin-only. Packaged Windows Server installs update in place with
`triboon-app.tar.gz` under the signed Node runtime, with
`Triboon-Windows-Server.exe` as a fallback. Docker shows the GHCR pull command
and source checkouts show `git pull`.

The direct Windows desktop client downloads the official installer, checks it
against `SHA256SUMS.txt`, then opens the normal NSIS installer UI.

The direct-install Android shell pins that link to the official `d1same/triboon` repository.
Before it opens Package Installer, it parses the downloaded APK and requires
package `app.triboon.tv`, the pinned production signing-certificate SHA-256,
and a `versionCode` higher than the installed app. A failed download or any
identity/signature/version mismatch is deleted and never handed to the system
installer.

Android will still show the normal install/update confirmation screen. Triboon
must not attempt silent installs.

## Local Release Fallback

`npm run release:apk` always requires the dedicated release keystore and stages
the two APK names by default. It never creates a debug-signed release, and it
uses the installed Android SDK `apksigner` and `aapt` to reject an APK whose
embedded `versionName` differs from `package.json` or whose certificate differs
from the production SHA-256 fingerprint pinned in CI. These checks run before
anything is copied into `dist`. Optional `-Publish` may create a new draft for
an already-pushed, verified tag, but that APK-only draft is not a complete
Triboon release: it must remain a draft until the locked Windows server
artifacts, checksum, and container publication have also passed. The fallback
refuses dirty worktrees, non-main tag commits, a missing successful `main` push
workflow for the exact commit, existing releases, and asset overwrites.

## Roku Channel Store Contract

Triboon's native BrightScript/SceneGraph Roku client (`clients/roku/`) is
published on the Roku Channel Store under Public Channel ID **`896950`** and
permanently bound to signing Dev ID
`862b63973d1bca2bd11401e0c62b9b24770778bc`.

- **Version lockstep:** `clients/roku/manifest` (`major_version`,
  `minor_version`, `build_version`) must match `package.json` (`X.Y.Z`) on every
  release.
- **Signing Hard Rule:** Never run `genkey` on a Roku device used to package
  Channel `896950`. Changing the signing key changes the Dev ID and causes the
  Roku Channel Store to reject updates. If replacing the signing Roku device,
  use **Utilities → Rekey** with a previously signed `.pkg` backup and
  `ROKU_SIGNING_PASSWORD`, then verify the Dev ID matches
  `862b63973d1bca2bd11401e0c62b9b24770778bc`.
- **Why local packaging + portal upload:** Roku does not expose a public Store
  Publishing REST API and requires `.pkg` signing on a physical Developer Mode
  Roku. GitHub Actions (`.github/workflows/roku.yml`) validates BrightScript
  syntax and archives the unsigned `.zip` on every `v*` tag; local signing runs
  via `npm run release:roku` (`clients/roku/scripts/package-roku.js`) using
  `ROKU_HOST`, `ROKU_DEV_PASSWORD`, and `ROKU_SIGNING_PASSWORD` kept strictly in
  local environment variables / password manager outside git.
- **Full step-by-step runbook** (including Roku Developer Portal upload, Static
  Analysis `0 Errors` check, scheduled publishing, rekeying, and hardware
  debugging): [clients/roku/ROKU_STORE_LISTING.md](clients/roku/ROKU_STORE_LISTING.md).

## Release Checklist

Before calling a release done:

- Run the full test suite and the focused smoke checks needed for the changed
  area.
- Run `node --test test/release-contract.test.js` and confirm `npm.cmd test`'s
  explicit suite list exactly matches every checked-in `test/*.test.js` file
  while excluding fixture generators.
- Pass Android lint, native JVM unit tests, debug build, and the required
  emulator/device stress smoke before the release build.
- Build or let GitHub Actions publish the Unraid/container image. Its
  credential-free verification job must confirm the applicable tag is
  anonymously pullable, exposes both `linux/amd64` and `linux/arm64`, carries
  the expected source revision label, reaches healthy, and reports the expected
  version from `/api/server`.
- Build the universal Android APK from the same version and same commit as the
  server/container release.
- Build the Windows server installer from `dependencies.lock.json` with the
  verified Inno compiler from the same tag commit.
- Build the Windows client with the normal MSVC/libmpv CI job from the same tag
  commit. Run the shared `clients/windows-px8/scripts/build-package.ps1` recipe
  and confirm its extracted-payload check finds `libmpv-2.dll`, `LICENSE`, the
  third-party notice, `LIBMPV-LICENSE.LGPL`, `LIBMPV-SOURCE.md`, and
  `RUST-DEPENDENCIES.md`; run the local hardware/live matrix in `VERIFY.md`.
- Confirm the APK `versionName` matches `X.Y.Z` and `versionCode` is higher
  than the prior release.
- Confirm the APK signing certificate matches the current stable APK signing
  certificate.
- Compare the four stable/versioned pairs byte for byte. Verify the exact nine
  asset names and all eight payloads against `SHA256SUMS.txt`.
- Check all four stable downloads, including the executable-free server archive.
  Verify the APK version and certificate.
- Confirm Android accepts the update over the prior installed build when a
  device/emulator is available.
- Require the public semver verification job to start that anonymously pulled
  image against fresh disposable data on a loopback-only port, wait for
  healthy, and confirm `/api/server` reports the release version before the
  final publisher marks the release latest.
- Confirm the public image contains no runtime data, credentials, signing
  material, or CI secrets.
- When Roku client changes ship, confirm `clients/roku/manifest` matches
  `X.Y.Z`, run `node --test test/roku-client.test.js`, sign the `.pkg` via
  `npm run release:roku` with the permanent Channel `896950` signing key, verify
  Roku Static Analysis reports `0 Errors`, and schedule publishing in the Roku
  Developer Portal (without editing the listing again while status is
  `PUBLISHING`).
- Keep secrets, local `data/`, logs, databases, old scratch APKs, and signed
  `.pkg` files out of git.

The verified tag triggers the build. Before publication, check that the public
multi-platform container tags, isolated public-image smoke, APK pair, server
archive pair, both Windows installer pairs and checksum manifest all match the
tagged commit. Later tested pushes to `main` may advance the container's
`latest` channel. Keep the semver tag and all published assets immutable.
