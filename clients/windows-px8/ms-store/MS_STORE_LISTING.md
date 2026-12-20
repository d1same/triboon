# Microsoft Store Submission Guide — Triboon Windows Client

Triboon Windows Client packages as a native x64 **MSIX** signed by Microsoft upon Partner Center submission — giving Windows 10 & Windows 11 users **zero SmartScreen warnings** and **automatic Store updates** for **\$0**.

## Reserved Product Identity (Partner Center)
- **Store ID**: `9N12LTV21B88`
- **Package/Identity/Name**: `Disame.Triboon`
- **Package/Identity/Publisher**: `CN=CC350014-1964-4C3C-BCF7-6D4262F0EC93`
- **PublisherDisplayName**: `Disame`
- **Package Family Name**: `Disame.Triboon_p0pp5m3mtarer`

## Microsoft Store Compliance Built In
- Runtime MSIX detection (`GetCurrentPackageFullName` in `clients/windows-px8/src-tauri/src/main.rs`) tags Store installs with `"distribution": "msstore"` while leaving GitHub `.exe` builds untouched.
- Suppresses off-Store `.exe` update popups/buttons in `web/index.html` and routes updates to `ms-windows-store://pdp/?ProductId=9N12LTV21B88` (Microsoft Store Policy 10.2.5).
- Packages `triboon-px8.exe`, checksum-verified LGPL `libmpv-2.dll`, `LICENSE`, `LIBMPV-LICENSE.LGPL`, `LIBMPV-SOURCE.md`, `THIRD-PARTY-NOTICES.md`, and `RUST-DEPENDENCIES.md`.

## Partner Center Submission Checklist
1. **Pricing and availability**:
   - Price: **Free**
   - Visibility: Choose **Private audience / Direct link only** (hidden from public search — ideal for friends & family) OR **Public**.
2. **Properties**:
   - Category: **Entertainment** (or **Multimedia design / Video**)
   - **Privacy Policy URL**: `https://triboon.tv/privacy`
   - **Support URL**: `https://triboon.tv/support`
   - **System requirements**: Windows 10 version 2004 (19041) or higher, x64
   - **Restricted capability justification** (`runFullTrust`): *"Triboon is a desktop media client built with Tauri/WebView2 and native LGPL libmpv hardware video playback, packaged via Desktop Bridge (MSIX)."*
3. **Age ratings**:
   - Complete the 2-minute IARC questionnaire (Utility / Personal Media Player, no violence/gambling/ads/user-generated content → Everyone).
4. **Packages**:
   - Upload `Triboon-Windows-Store-vX.Y.Z.msix` (Microsoft signs it automatically — no local certificate needed!).
5. **Store listings (`English (United States)`)**:
   - **Description**:
     ```text
     Triboon is the official desktop player for connecting to your own self-hosted Triboon personal media server on Windows 10 and Windows 11.

     IMPORTANT: Triboon is a player/client for your own self-hosted Triboon server. It does not host, provide, or include any media, movies, shows, or live channels. You must run your own Triboon server and connect using your server address.

     Key Features:
     • Hardware GPU-accelerated Direct Play with HDR support and crisp scalable Subtitles / CC
     • Multi-profile household support with Continue Watching, Resume, and Watchlist sync
     • Personal movies, TV shows, music, and audiobooks with keyboard, mouse, and remote/controller navigation
     • Zero ads, zero tracking, and zero third-party analytics — connects directly to your own server
     ```
   - **Store-Safe "What's New" Template**:
     ```text
     • Faster hardware-accelerated Direct Play startup and smoother seeking on Windows 10/11
     • Improved Subtitles / CC sizing, audio track selection, and Next Episode transitions
     • Refined keyboard/mouse/remote navigation, Resume, and Continue Watching sync
     • General stability and performance improvements
     ```
   - **Screenshots**: Upload 1–4 clean 16:9 desktop screenshots (1920×1080) showing ONLY copyright-free / Public Domain titles (*Big Buck Bunny*, *Elephants Dream*, *Sintel*, *Tears of Steel*, *Sherlock Holmes 1954*).
6. **Submission options → Notes for certification**:
   - Provide a temporary read-only HTTPS demo Triboon server URL + test login with 2–3 open-source videos (*Big Buck Bunny*, *Sintel*) so Microsoft certification reviewers can verify sign-in and video playback.

## Automatic Tag-Triggered CI Submissions
Every `vX.Y.Z` release tag automatically builds and validates `Triboon-Windows-Store-vX.Y.Z.msix` in `.github/workflows/ms-store.yml`. To enable hands-free Partner Center submissions via `clients/windows-px8/scripts/upload-ms-store.js`:
1. In **Partner Center → Account settings → Tenants → Developer**, click **Create Microsoft Entra ID** (or **Associate Microsoft Entra ID**).
2. Register an Entra ID App Registration (copy **Directory (tenant) ID**, **Application (client) ID**, and a **Client secret**) and add that Entra app under **Partner Center → User management → Microsoft Entra ID applications** with **Manager** role.
3. Add `MS_STORE_TENANT_ID`, `MS_STORE_CLIENT_ID`, and `MS_STORE_CLIENT_SECRET` (plus optional `MS_STORE_APP_ID=9N12LTV21B88`) to GitHub **Settings → Environments → `release` → Secrets**.
4. Check the submission log. A pending certification or existing draft can produce a successful job with no new submission. A committed submission still needs a certification decision in Partner Center. For an authorized retry after a skip, confirm the version is still needed and select its tag in the [MSIX workflow](../../../.github/workflows/ms-store.yml). Enable `publish_to_ms_store` and leave `replace_draft` off.
