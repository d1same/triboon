# Triboon TestFlight & App Store Setup (iPhone, iPad & Apple TV — Zero Mac Needed)

The [Apple workflow](../../.github/workflows/apple.yml) uses `macos-26` for builds and Apple Cloud Signing. Steps 1–4 describe first-time setup. For updates to the existing apps, start at Step 5.

## Step 1 — Enroll in the Apple Developer Program ($99/year)
1. **Fastest approval method**: Download the official **Apple Developer** app on your iPhone, sign in with your Apple ID (with 2FA enabled), and enroll there — Apple often approves iPhone-app enrollments in minutes to 24 hours.
2. Or enroll on the web at https://developer.apple.com/programs/.
3. Note your 10-character **Team ID** from https://developer.apple.com/account → **Membership details**.

## Step 2 — Register Bundle IDs & Create App Records in App Store Connect
1. In **Apple Developer → Certificates, Identifiers & Profiles → Identifiers**, register:
   - `app.triboon.ios` (App ID for iPhone & iPad)
   - `app.triboon.appletv` (App ID for Apple TV)
   - `app.triboon.appletv.topshelf` (App ID for the Apple TV Top Shelf extension)
   - App Group `group.app.triboon.appletv` (enabled on both `app.triboon.appletv` and `app.triboon.appletv.topshelf`)
2. In **App Store Connect** (https://appstoreconnect.apple.com) → **Apps → + New App**:
   - Create **Triboon** (iOS) with Bundle ID `app.triboon.ios`
   - Create **Triboon TV** (tvOS) with Bundle ID `app.triboon.appletv`
   Keep the registered iOS, tvOS and Top Shelf identifiers distinct on updates.

## Step 3 — Create One App Store Connect API Key (No `.p12` Cert Needed!)
1. In **App Store Connect → Users and Access → Integrations → App Store Connect API → Team Keys**, click **Generate API Key**.
2. Name: `Triboon GitHub CI`, Access: **App Manager** (or **Admin** so Xcode cloud-signing can auto-create distribution certificates the very first time).
3. Copy the **Issuer ID** (UUID at top of page) and the **Key ID** (10 chars), and download the one-time `AuthKey_XXXXXXXXXX.p8` file.
4. Base64-encode the `.p8` file in PowerShell (never commit it!):
   ```powershell
   [Convert]::ToBase64String([IO.File]::ReadAllBytes("C:\path\to\AuthKey_XXXXXXXXXX.p8")) | Set-Clipboard
   ```

## Step 4 — Add 4 Secrets to GitHub (`Settings → Environments → release`)
Add these 4 secrets to the existing **`release`** GitHub environment:
- `APPLE_TEAM_ID` — your 10-character Apple Team ID
- `ASC_KEY_ID` — the 10-character API Key ID
- `ASC_ISSUER_ID` — the Issuer ID UUID
- `ASC_API_KEY_P8_B64` — the base64-encoded `.p8` key from Step 3

## Step 5 — TestFlight and App Store Review

Release tags trigger builds for iOS and tvOS. With signing configured, CI uploads
both to TestFlight. The [submission script](scripts/submit-app-store.js) waits
for each build and attempts review submission. Check the final per-platform
result. Existing reviews can cause a successful job to skip a submission.

- If a build was already uploaded, verify its marketing version and build number
  in App Store Connect. After the prior review clears, check that the update is
  still needed and authorized. In **Actions → apple client → Run workflow**, select
  the matching tag, leave `upload_testflight` off, set `submit_app_store` on
  and select `platform` as `ios`, `tvos` or `both`. This reuses the existing build.
- For a new TestFlight-only upload, enable `upload_testflight` and leave
  `submit_app_store` off. Enable both only for a new upload and review attempt.
- Check review state and tester access separately for each platform. Preserve
  pending reviews. Check the SDK warnings from Xcode before the next release.

## App Store / Beta Review Tips (Same Clean Rules as Google Play)
- Position Triboon strictly as a **self-hosted personal media client** (see `clients/apple/APP_STORE_LISTING.md`) — no off-store download links and no third-party media claims.
- **Privacy Policy URL**: `https://triboon.tv/privacy`
- **Support URL**: `https://triboon.tv/support`
- For External TestFlight / App Store review, provide the non-admin `reviewer@triboon.tv` login on the copyright-free store demo server (`TRIBOON_STORE_DEMO=1`, featuring *Big Buck Bunny*, *Elephants Dream*, *Sintel*, *Tears of Steel*, and *Sherlock Holmes 1954*).
