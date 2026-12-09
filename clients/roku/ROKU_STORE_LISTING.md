# Roku Channel Store Submission Guide — Triboon

Triboon for Roku (`clients/roku/`) is a **100% native BrightScript + SceneGraph** channel (zero WebViews) designed for instant 60 fps responsiveness even on entry-level Roku Express devices.

## Performance & Roku Certification Built In
- **Non-blocking network architecture:** All HTTP/JSON calls run inside background `TriboonApiTask` threads (`roUrlTransfer` + `common:/certs/ca-bundle.crt`), keeping the SceneGraph render thread smooth at 60 fps.
- **Virtualized `RowList` browsing:** Continue Watching, Trending, Movies, TV Shows, Local Libraries, Live TV, and Search reuse native `PosterItem` nodes with low memory footprint.
- **Roku-native playback (`Video` node):** Sends accurate Roku `caps` (`mkv: false, mp4: true, h264: true, hevc: true, aac: true, ac3: true, eac3: true, dts: false, hls: true`) so Triboon serves direct MP4 or hardware-friendly HLS automatically, with 15-second watch-progress sync and Live TV fallback switching.
- **Certification beacon:** Emits `AppLaunchComplete` immediately when the first view renders.
- **Persistent auth:** Saves server URL, Bearer token, and active profile in `roRegistrySection("TriboonAuth")`.

---

## Roku Developer Dashboard Listing Copy (Free Developer Account)

- **Channel Name**: `Triboon`
- **Category**: `Movies & TV` (or `Personal Media`)
- **Short Description**:
  `Connect to your self-hosted Triboon media server on Roku TV and streaming players.`
- **Full Description**:
  ```text
  Triboon is the official Roku channel for connecting to your own self-hosted Triboon media server.

  IMPORTANT: Triboon is a player/client for your own self-hosted Triboon server. It does not host, provide, or include any media, movies, shows, or live channels. You must run your own Triboon server and connect using your server address.

  Key Features:
  • 100% native Roku interface with fast 6-digit Quick Connect sign-in
  • Continue Watching, Movies, TV Shows, Local Libraries, Live TV, and Search
  • Adaptive direct MP4 and HLS playback matched to your Roku hardware
  • Multi-profile support with automatic watch history and resume sync
  • Zero ads and zero tracking — connects directly to your own server
  ```
- **Privacy Policy URL**: `https://triboon.tv/privacy`
- **Support URL**: `https://triboon.tv/support`
- **Store-Safe "What's New" Template**:
  ```text
  • Faster Direct Play and HLS startup across Roku TVs and streaming players
  • Improved inline live search, remote D-pad navigation, and Subtitles / CC display
  • Faster Resume, Continue Watching, and Next Episode transitions
  • General stability and performance improvements
  ```
- **Included Channel Artwork** (`clients/roku/images/`):
  - Store Poster HD (540×405 PNG): `clients/roku/images/icon-store-540x405.png`
  - Channel Focus Icon HD (290×218 PNG): `clients/roku/images/icon-focus-hd.png`
  - Channel Focus Icon SD (246×140 PNG): `clients/roku/images/icon-focus-sd.png`
  - Splash Screen FHD (1920×1080 PNG): `clients/roku/images/splash-fhd.png`
  - Splash Screen HD (1280×720 PNG): `clients/roku/images/splash-hd.png`
  - Splash Screen SD (720×480 PNG): `clients/roku/images/splash-sd.png`

---

## Published Channel Identity & Signing Contract (CRITICAL)

- **Public Channel Name:** `Triboon`
- **Public Channel ID:** `896950`
- **Overview & Publishing URL:** `https://developer.roku.com/apps/public/896950/overview`
- **Package Upload URL:** `https://developer.roku.com/apps/public/896950/package`
- **Static Analysis URL:** `https://developer.roku.com/apps/public/896950/staticAnalysis`
- **Pinned Signing Dev ID:** `862b63973d1bca2bd11401e0c62b9b24770778bc`

> **CRITICAL SIGNING RULE — NEVER RUN `genkey` ON A PUBLISHED CHANNEL:**
> Channel `896950` is permanently bound to Dev ID `862b63973d1bca2bd11401e0c62b9b24770778bc`.
> Running `genkey` generates a brand-new Dev ID and causes the Roku Channel Store to **reject all future package updates**.
> Keep the signing password and a previously signed `.pkg` backup in a safe location outside git (password manager + local `dist/roku/` or `store-assets/roku-store-upload/`). Never commit, log, or write `ROKU_DEV_PASSWORD` or `ROKU_SIGNING_PASSWORD` into repository files or docs.

---

## Local Environment Setup (One-Time Per Dev Machine)

Roku does **not** provide a public Store Publishing REST API and requires `.pkg` signing on a physical Roku device in Developer Mode. GitHub Actions (`.github/workflows/roku.yml`) validates BrightScript syntax and builds the unsigned `.zip` on every `v*` tag, while signed `.pkg` generation runs locally via `npm run release:roku`.

Store the three local environment variables once in Windows User Environment Variables (outside git) so any future terminal or agent session can package without prompting:

```powershell
setx ROKU_HOST "<roku-lan-ip>"
setx ROKU_DEV_PASSWORD "<roku-dev-mode-password>"
setx ROKU_SIGNING_PASSWORD "<permanent-signing-password>"
```

Optional overrides:
- `ROKU_DEV_USER` (defaults to `rokudev`)
- `ROKU_CHANNEL_ID` (defaults to `896950`)

Open a new shell after running `setx` so the process inherits the values.

---

## Release & Roku Channel Store Submission Runbook (For Agents & Maintainers)

Follow these exact steps whenever shipping a new Triboon version (`vX.Y.Z`) to the Roku Channel Store:

1. **Align manifest version with `package.json`:**
   - Update `major_version`, `minor_version`, and `build_version` in `clients/roku/manifest` to match `X.Y.Z` in `package.json`.
   - `package-roku.js` refuses to build if `clients/roku/manifest` and `package.json` disagree.

2. **Run Roku contract tests & BrightScript syntax check:**
   ```powershell
   node --test test/roku-client.test.js
   ```

3. **Build and sign `dist/roku/Triboon-Roku-vX.Y.Z.pkg`:**
   - Interactive (opens Explorer highlighting `.pkg` and opens `https://developer.roku.com/apps/public/896950/package`):
     ```powershell
     npm run release:roku
     ```
   - Headless / agent-driven (skips launching Explorer & browser):
     ```powershell
     node clients/roku/scripts/package-roku.js --no-open
     ```
   - What `clients/roku/scripts/package-roku.js` handles automatically:
     - Builds a POSIX forward-slash zip (`dist/roku/Triboon-Roku-vX.Y.Z.zip`), excluding store-only `images/icon-store-540x405.png`.
     - Sends ECP `POST :8060/keypress/Home` so an active dev channel does not block replacement.
     - Sideloads via HTTP Digest Auth (`POST /plugin_install` with `mysubmit=Install`, `Connection: close`, and `agent: false` — required on Roku OS 11.5 to prevent `socket hang up`).
     - Signs via `POST /plugin_package` (`app_name=Triboon/X.Y.Z`), with a follow-up `GET /plugin_package` fallback when Roku OS 11.5 returns `Success.` without an inline `pkgs/*.pkg` link.
     - Downloads `dist/roku/Triboon-Roku-vX.Y.Z.pkg` and writes `.sha256`.

4. **Upload the signed `.pkg` in Roku Developer Portal:**
   - Open `https://developer.roku.com/apps/public/896950/package` (requires the owner's logged-in Roku Developer session).
   - Upload `dist/roku/Triboon-Roku-vX.Y.Z.pkg` and save.
   - *(Browser-agent note: if an agent uploads via a sandboxed browser, wait until any Roku SSO login redirect completes on `developer.roku.com` before staging the `.pkg` into the upload directory, since cross-domain navigations clear temporary upload staging.)*

5. **Confirm Static Analysis passes with `0 Errors`:**
   - Open `https://developer.roku.com/apps/public/896950/staticAnalysis` and wait for analysis to finish.
   - Require **`0 Errors`**. Standard warnings (such as Payouts Program or optional memory-monitoring APIs) are expected and do not block publishing.

6. **Schedule publishing:**
   - Open `https://developer.roku.com/apps/public/896950/overview`.
   - Click **Schedule publishing** / **Submit for publishing**.
   - Confirm the status badge reads **`PUBLISHING`** (`Cancel publish` visible) and note the scheduled publish timestamp and pending access code.
   - **IMPORTANT:** Do **not** edit anything on Public App `896950` while status is `PUBLISHING` — Roku automatically cancels a scheduled release on any edit.

---

## Rekeying a Replacement Roku Device

If the Roku device used for signing is ever replaced or factory-reset, restore the exact same Dev ID (`862b63973d1bca2bd11401e0c62b9b24770778bc`) instead of running `genkey`:

1. Enable Developer Mode on the replacement Roku (`Home ×3, Up ×2, Right, Left, Right, Left, Right`) and note its LAN IP (`ROKU_HOST`) and dev password (`ROKU_DEV_PASSWORD`).
2. Open `http://<ROKU_HOST>/plugin_inspect` (**Utilities → Rekey**) in a browser and log in as `rokudev`.
3. Upload any previously signed Triboon `.pkg` backup (e.g., `Triboon-Roku-v3.6.22.pkg`) and enter `ROKU_SIGNING_PASSWORD`.
4. Confirm the resulting **Dev ID** matches `862b63973d1bca2bd11401e0c62b9b24770778bc` before building any store package.

---

## Live Hardware Sideload & Debugging Cheat Sheet

- **Sideload only (no `.pkg` signing):**
  ```powershell
  node clients/roku/scripts/package-roku.js --sideload-only --no-open
  ```
- **Manual sideload (10 seconds):** Enable Developer Mode, download `Triboon-Roku-vX.Y.Z.zip` from the `roku channel package` GitHub Actions artifact (or build via `node clients/roku/scripts/package-roku.js --zip-only`), open `http://<ROKU_HOST>`, log in as `rokudev`, and upload the `.zip`.
- **BrightScript runtime debug console:** Connect TCP to `<ROKU_HOST>:8085` (e.g., `telnet <ROKU_HOST> 8085` or a Node `net.connect(8085, host)` helper) to inspect live logs, `AppLaunchComplete` beacons, and runtime errors.
- **ECP remote control automation:** `POST http://<ROKU_HOST>:8060/keypress/<Key>` (`Home`, `Up`, `Down`, `Left`, `Right`, `Select`, `Back`, `Info`, `Play`, `Rev`, `Fwd`, `InstantReplay`).
- **Live TV screenshot capture (while dev channel is running):** Send HTTP Digest Auth `POST http://<ROKU_HOST>/plugin_inspect` with multipart field `mysubmit=Screenshot`, then `GET http://<ROKU_HOST>/pkgs/dev.jpg`.
- **Roku OS 11.5 engineering notes:**
  - Always use `Connection: close` and `agent: false` on HTTP calls to the Roku developer web server (`:80`) to avoid premature `socket hang up`.
  - Keep `vertFocusAnimationStyle="fixedFocus"` on `browseRows`, `browseGrid`, `episodeRows`, and `detailExtraRows` so bottom rows and titles stay unclipped at 1080p.
  - Keep `heroBackdropTimer` (140 ms debounce) and explicit poster decode sizing so fast vertical scrolling stays ~220 ms/row on older hardware (Roku 4).
