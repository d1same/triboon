# Google Play Store Submission Guide — Triboon (Phone, Tablet & Android TV)

Triboon builds a **single universal Android App Bundle (`.aab`)** (`app.triboon.tv`) using the `playRelease` build type. It adapts automatically at runtime across **Phones, Tablets, and Android TV / Google TV**, while keeping the GitHub Releases sideload APK (`release` build type) completely untouched.

## What `playRelease` Changes Automatically for Google Play Compliance
- Strips `android.permission.REQUEST_INSTALL_PACKAGES` and `FileProvider` (`.updateprovider`) from the merged manifest (`android/app/src/playRelease/AndroidManifest.xml`).
- Sets `BuildConfig.PLAY_DISTRIBUTION = true`, exposing `"distribution": "play"` to the web UI.
- Suppresses the GitHub `.apk` in-app update modal and hides direct `.apk` download buttons in Settings, directing updates through Google Play.
- Declares `android.software.leanback` (`required="false"`), `android.hardware.touchscreen` (`required="false"`), `LAUNCHER`, `LEANBACK_LAUNCHER`, `resizeableActivity="true"`, `supportsPictureInPicture="true"`, and `targetSdk = 36`.

---

## Play Store Listing Copy (Ready to Paste)

- **App name**: `Triboon`
- **Short description** (max 80 chars — 74 chars):
  `Connect to your self-hosted Triboon media server on Phone, Tablet, and TV.`
- **Full description**:
  ```text
  Triboon is the official client app for connecting to your own self-hosted Triboon media server across Android Phones, Tablets, and Android TV / Google TV.

  IMPORTANT: Triboon is a player/client for your own self-hosted Triboon server. It does not host, provide, or include any media, movies, shows, or live channels. You must run your own Triboon server and connect using your server address.

  Key Features:
  • Universal experience across Android Phone, Tablet, and Android TV with native D-pad remote support and touch navigation
  • Hardware-accelerated native Media3 / ExoPlayer playback for your personal movie, show, and live media libraries
  • Adaptive direct play, remux, and transcoding tailored to your device capabilities
  • Multi-profile support with watch history and resume sync across devices
  • Google Cast sender support for casting from phone or tablet to TVs
  • Subtitles, audio track selection, Picture-in-Picture, and background audio playback
  • Zero ads, zero tracking, and zero third-party analytics — connects directly to your server
  ```
- **Category**: `Video Players & Editors` (or `Entertainment`)
- **Privacy Policy URL**: `https://triboon.tv/privacy`
- **Support URL**: `https://triboon.tv/support`
- **Store-Safe "What's New" Template**:
  ```text
  • Faster hardware Direct Play startup and smoother seeking on Phone, Tablet, and Android TV
  • Improved Subtitles / CC sizing, audio track selection, and Next Episode transitions
  • Refined remote D-pad navigation, Resume, and Continue Watching sync
  • General stability and performance improvements
  ```
- **Included Graphic Assets** (`android/play-store/`):
  - App icon (512×512 PNG): `android/play-store/icon-512.png`
  - Feature graphic (1024×500 PNG): `android/play-store/feature-graphic-1024x500.png`
  - Android TV banner (1280×720 PNG): `android/play-store/tv-banner-1280x720.png`

---

## Play Console Form-Factor & Policy Checklist

1. **Opt in to ALL 3 Form Factors** (Play Console → **Release → Setup → Advanced settings → Form factors**):
   - Default (Phones & Tablets — enabled automatically)
   - Click **+ Add form factor → Android TV** (upload `tv-banner-1280x720.png` + at least 2 Android TV 16:9 screenshots!)
   - Upload Phone screenshots (16:9 or 9:16), 7-inch & 10-inch Tablet screenshots, and Android TV 16:9 screenshots.
   - **Important for screenshots**: Use clean personal/open-source media (e.g. Blender Open Movies like *Big Buck Bunny*, *Sintel*, *Tears of Steel*) — avoid copyrighted commercial movie posters or live TV logos in store screenshots.
2. **App Access (Reviewer Login)**:
   - Play Console → **App content → App access** → select **"All or some functionality is restricted"**.
   - Provide Google reviewers with a temporary read-only demo server URL (HTTPS) + test username/password containing 2–3 public-domain/Creative Commons sample videos so both Mobile and Android TV reviewers can sign in, browse with D-pad/touch, and verify playback.
3. **Data Safety**:
   - Does your app collect or share any of the required user data types? → **No** (connects solely to the user's own self-hosted server; zero developer telemetry/ads).
4. **Permissions Declaration**:
   - `REQUEST_INSTALL_PACKAGES` is **NOT** in the `playRelease` `.aab` (verified automatically in CI).
   - `RECORD_AUDIO` is optional runtime-only for voice search.
   - `FOREGROUND_SERVICE_MEDIA_PLAYBACK` is declared for background Music playback with MediaSession notification controls.
5. **Release Rollout Order**:
   - **Step 1 — Internal Testing (Instant, up to 100 testers)**:
     Upload `triboon-play-vX.Y.Z.aab` under **Testing → Internal testing**, add your testers' Gmail addresses, and share the opt-in link. Available in minutes on Phone, Tablet, and Android TV!
   - **Step 2 — Closed Testing (Personal accounts only)**:
     If your Play Console account is a Personal account created after Nov 2023, opt in at least **12 testers for 14 continuous days** in Closed Testing before applying for Production. (Organization accounts skip this wait.)
   - **Step 3 — Production**:
     Promote the verified `.aab` to Production (Google reviews Phone/Tablet + Android TV separately; TV review typically takes 2–5 days).

---

## Building the Signed Play `.aab`

### Via GitHub Actions (Recommended — Automatic on Every `v*` Release Tag)
Every `vX.Y.Z` tag push builds `dist/triboon-play-vX.Y.Z.aab`, verifies that `REQUEST_INSTALL_PACKAGES` is absent and uploads the signed bundle to the `alpha` track. The upload requires `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON` in the GitHub `release` environment.

To promote a verified alpha bundle, first confirm the release checks passed and Google Play shows the matching alpha version code as completed. In **Actions → play store aab → Run workflow**, choose its release tag, set **track** to `production` and enter the exact **promote_version_code**. Leave both build and upload unchecked. The tag must still match the tip of `main`.

To update existing phone and TV test tracks, run a separate promotion from the same tag and version code with **track** set to `alpha` and **promote_testers_only** checked. Leave build and upload unchecked. Only older, completed, single-version internal, open and closed test releases qualify. This leaves empty tracks, staged or targeted releases, tester lists and other form factors untouched. Check the reported outcomes before the production run. Uncheck **promote_testers_only** for production.

The production promotion reuses that bundle and includes `tv:production` only when Google lists a separate TV production track. A draft, partial rollout or ambiguous release stops the promotion. Check Play Console for pending review or managed publishing after the edit is committed.

One-time setup for hands-free Google Play publishing:
1. In **Google Cloud Console**, enable **Google Play Android Developer API** (`androidpublisher.googleapis.com`) and create a Service Account (e.g. `github-play-upload@<project>.iam.gserviceaccount.com`) with a JSON key.
2. In **Google Play Console → Users and permissions → Invite new users**, invite that service account email and grant **App permissions → Triboon → Releases** (*View app information* + *Manage testing track releases*, plus *Manage production releases* if publishing to production).
3. Add the downloaded JSON key as the GitHub `release` environment secret `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON` (never commit the key file).
4. For a Draft app the upload can fall back to `status=draft`. Check the actual track and release status in the upload log. With a published app, a tag targets alpha only. Verify each additional tester track and production separately using the promotions above. A committed edit does not confirm availability on a device.

### Locally
```powershell
$env:TRIBOON_RELEASE_STORE_FILE="C:\path\to\triboon-release.jks"
$env:TRIBOON_RELEASE_STORE_PASSWORD="..."
$env:TRIBOON_RELEASE_KEY_ALIAS="..."
$env:TRIBOON_RELEASE_KEY_PASSWORD="..."
.\android\gradlew.bat -p android bundlePlayRelease --console=plain
# Output: android\app\build\outputs\bundle\playRelease\app-playRelease.aab
```
