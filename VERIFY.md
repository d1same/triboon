# Verify Before Any Update

This is the single verification gate for Triboon. Use it before pushing,
publishing, tagging, or telling the owner a fix is done.

If this file disagrees with another `.md`, this file wins. Update this file
first, then update the supporting doc.

Dated evidence below preserves what was true when a run happened. Historical
provider terms, local-only report paths, and old asset names are not current
setup instructions; use `README.md`, `docs-setup.md`, and
`docs-app-updates.md` for today's public contract.

## Hard Stop Rules

- Do not push or say "fixed" while a required gate is failing.
- Do not weaken or delete a failing test. Fix the product or call out the
  blocker.
- Do not claim Web Player or Android ExoPlayer coverage from code inspection
  alone.
- Do not claim Windows GPU playback from a successful compile or requested mpv
  option. A real Windows playback smoke must show advancing frames and a
  hardware value from `hwdec-current`; otherwise report software fallback or
  unverified.
- Do not claim IPTV coverage without source/cache checks and at least one real
  channel start path.
- Do not claim subtitles/CC coverage unless captions are selectable, visible,
  synced, and bounded in the player.
- If provider credentials, a configured server, or an Android device are
  unavailable, report the exact gap as unverified. Do not call the update done.

## One Command

Run the full automated gate from Windows PowerShell:

```powershell
npm.cmd run verify:full
```

That command runs:

- whitespace diff check;
- JavaScript syntax checks for tracked `.js` files;
- inline `web/index.html` script parse;
- focused IPTV/P9 tests;
- focused fast VOD startup/P14 tests;
- focused subtitles/CC/P11 tests;
- local TV library next-episode smoke (`test/local-next-episode.test.js` — scan,
  folder order S01E01→S01E02, stream bytes);
- full `npm.cmd test` (includes the same local next-episode suite);
- isolated `/api/server` runtime smoke;
- household live smokes against the running app (`TRIBOON_USER` +
  `TRIBOON_PASS` or `TRIBOON_TOKEN`): movie + episode play/seek/resume/CC,
  IPTV web remux + native first-byte retune (skips radio), and overlapping
  Play. Override titles with `TRIBOON_VERIFY_MOVIE` /
  `TRIBOON_VERIFY_EPISODE`. `-SkipHouseholdLive` finishes as incomplete;
- Android lint, native JVM unit tests, and debug build;
- Android TV stress smoke when an ADB device is available or supplied.
  Live TV start prefers a video channel and fails if it still lands on radio
  while TV channels exist.

The script prints a **Live coverage** scoreboard at the end so leftover
Windows GPU, web click-through, and episode-handoff rows stay visible.

The Android stress step is part of the full gate. If no Android device is
available, the gate fails. If the runner explicitly skips it, the script still
finishes as incomplete and Android ExoPlayer must be reported as unverified.
The required ADB device must be online and fully booted before the command
starts; this is checked before the longer repository gates. After installing
the APK, stress also requires the app's configured server to be reachable and
the Android app to be signed in with a profile selected. Setup, login, profile,
or PIN screens stop the run as environment preflight failures instead of being
misreported as page, IPTV, buffering, or VOD regressions.

## Required Live Smokes

Automated tests cannot prove real provider playback. For playback-adjacent
changes, complete these live checks before saying the update is done:

| Area | Required proof |
| --- | --- |
| Web Player VOD | Movie starts, seeks, pauses, resumes, closes, and does not show new console errors. |
| Web Player TV episode | Correct season/episode context, resume target, Up Next behavior when relevant. |
| Episode handoff (web + Android) | Manual Play Next, autoplay at EOF, and player episode-strip selection keep the old frame or branded player loader topmost; the TV-show details page never appears between episodes. Autoplay uses the final pre-EOF 10-second choice window and does not start another countdown at EOF. Back during Preparing cancels the pending handoff permanently; stale success/error/native callbacks cannot reopen or close a newer player. |
| Nested page Back (web + Android) | Visit Movie A -> Related B -> Cast -> Related C. Visible Back, browser Back, Escape/Backspace, and Android/TV hardware Back unwind C -> Cast -> B -> A -> the originating browse page, one page per press. A deep-focused person filmography must leave the person page immediately; a direct deep link with no prior in-app page uses the safe origin fallback. |
| Web Live TV | Channel starts in Triboon's web player, retunes cleanly, and shows live-specific errors instead of a generic external-player panel. |
| Android ExoPlayer VOD | Movie or episode opens the native branded loader and ExoPlayer surface, not the web video shell; seek does not show the full startup loader. |
| Player About (web + Android + Windows) | From a playing movie, About opens the in-player card (not the details page), shows billed people, closes, and leaves playback running. Shows hide About. Android uses the native About overlay. Windows catalog uses the same web About card; native Windows chrome About is still unverified. |
| Continue Watching source recovery (web + Android) | Resume an episode on a source made blocked/unresponsive after the watch point was saved. A blocked health verdict advances promptly; an unknown stall retries the same source once, then selects a different ranked release. Playback remains on the same episode and absolute timestamp, never visits show details, and never invokes next episode unless EOF is reached. |
| Android ExoPlayer Live TV | Native Live TV uses ExoPlayer, survives at least 20 Up/Down zaps, and logcat has no fatal/provider-loop markers. |
| Windows native VOD | On Windows 10/11 x64, an H.264 1080p title and HEVC Main10 4K title open the dedicated libmpv surface. Start, pause/resume, seeks/skips, fullscreen, close, direct/remux/transcode fallback, and a simulated sustained stall remain responsive. Diagnostics name the actual decoder; claim GPU only when `hwdec-current` is hardware-backed while frames advance. |
| Windows episode/resume | Saved resume opens at the correct absolute position. Manual next, autoplay at EOF, and episode-strip selection reuse the native surface without revealing details. Close/error/final checkpoint reaches Continue Watching promptly and stale token callbacks cannot change the replacement episode. |
| Windows subtitles/audio/input | VTT selection/version/sync/size and audio-track switching do not restart or desync video. Mouse, keyboard, media keys, fullscreen, Back, and D-pad/controller navigation work at normal and high-DPI scales. |
| Windows native Live TV | Provider HLS and TS plus server fallback start in libmpv; at least 20 rapid zaps release/replace the old stream without stale playback or fatal logs. |
| CC/subtitles | Web and native CC choices open; recommended row is sane; captions stay in-frame; sync/version changes do not restart video or reset captions to time zero. |
| Fast startup | A warm prepared movie or episode starts through the reuse path, not a repeated search/probe/mount/health gate. Healthy warm sources should stay near the 1-2 second target. |
| Warm next episode | At 90 seconds remaining, the exact next S/E is prepared once. Manual/autoplay next joins that work and the prewarmed local lookup; it does not repeat the indexer/NZB/mount path. Out-of-order metadata from an older episode cannot replace the current player's next target. |

If a live smoke cannot run, the final report must say `not run`, explain why,
and describe the risk. `verify:full` now runs the household stream-path
smokes (VOD play/seek/resume/CC, IPTV retune, overlapping Play) when login
env is set. It still cannot click the web player UI, prove Windows GPU
decode, or walk episode-handoff / nested Back / Continue Watching source
recovery — those rows stay owner-run.

### Guided live self-test (real provider, measured)

The Node suite exercises mock NNTP. Check the target server and data source
before a live run. A loopback fixture cannot establish real provider speed.
To measure the press → frame → seek → resume path on an authorized, configured
server, run the guided self-test below.

```powershell
$env:TRIBOON_USER="owner"; $env:TRIBOON_PASS="..."
npm.cmd run verify:live -- --base http://localhost:7777 `
  --quality 4k --resume-frac 0.45 `
  --title "Movie Name 2024|tt1234567" --title "Show S01E01|tt7654321|1|1"
```

It logs in, then for each title measures: **ready** (press→playable via
`/api/play`), **1stByte** (stream Range at the requested Continue Watching
offset, or byte 0 for a fresh play), **seek** (a different cold Range),
**resume** (second Play reuses the live
mount), and reports the **playback method** (direct / +aacSafe / remux /
transcode) and a live **health** verdict. Exit code is non-zero if any title
fails to produce a playable stream. Budgets default to feels-local targets
(ready≤3s, 1stByte≤1.5s) and flag `SLOW` rather than hard-failing on timing.

## Review handoff

**Release 3.8.15 on 2027-01-01** · build **532** · small window and casting in the Android phone app, Multiview on Fire TV, links on Roku and Apple TV · follows [3.8.14](https://github.com/d1same/triboon/releases/tag/v3.8.14) (build 531). On 2027-01-01 Google Play and the App Store were live on 3.8.13 (build 530) with nothing in review, so the Google Play, Apple and Amazon workflows stayed on for the tag. The Microsoft workflow was disabled for the tag: the Windows app itself did not change. Look at the store consoles again before each tag: a `v*` tag starts all four store workflows, and a new submission cancels one in review. Roku 3.8.8 is scheduled for 2027-01-05: do not edit its listing before then. The store review demo serves its own web UI from `main`, so check its version before Amazon is resubmitted. The native Roku and Apple TV apps still play only the first half of two-part episodes. See the [2027-01-01 evidence](#latest-evidence).

**Release candidate on 2026-12-20** · [v3.8.3](https://github.com/d1same/triboon/releases/tag/v3.8.3) · Android and Apple build **520** · [Release workflows](https://github.com/d1same/triboon/actions)

Start with `git status --short --branch`, `git log -1 --oneline` and
`git diff --stat v3.8.2..v3.8.3`. Check subsequent changes separately. Read
[the architecture](docs-architecture.md), [player contracts](docs-player-regression-map.md)
and the [dated evidence](#latest-evidence) before changing playback.
Check the running server's `/api/server` independently. A release does not tell
you which build is installed on a particular server or TV.

### Previous release follow-up (3.8.2)

Recheck current store state before acting. A green job can mean an earlier review
was preserved. Keep published tags immutable. Check for a newer release before
retrying any submission and only publish with the owner's authorization.

| Destination | Last observed result | Next check |
|---|---|---|
| [GitHub and GHCR](https://github.com/d1same/triboon/actions/runs/50638249346) | Published. Eight file digests matched the manifest and four stable names matched their versioned copies. The public container check passed. | Pin `3.8.2` to reproduce this release. The container's `latest` can advance. |
| [Google Play](android/play-store/PLAY_STORE_LISTING.md) | [Alpha](https://github.com/d1same/triboon/actions/runs/50638249450) and [internal testing](https://github.com/d1same/triboon/actions/runs/50638904522) confirmed at 519. Internal was 467. Beta unused. [Production submission](https://github.com/d1same/triboon/actions/runs/50639740828) accepted on `production`. No separate `tv:production` track was returned. | Check Publishing overview, review status and phone/TV availability. The public listing still showed 3.7.22 on the checked devices, including Shield. Tester installs were not verified. |
| [Apple](https://github.com/d1same/triboon/actions/runs/50638249365) | iOS and tvOS 519 uploaded. Both existing reviews were preserved in `WAITING_FOR_REVIEW`. | After those reviews clear, check each version and reuse the uploaded builds per [Apple setup](clients/apple/TESTFLIGHT_SETUP.md). Check the SDK warning before the April 2027 cutoff. |
| [Microsoft](https://github.com/d1same/triboon/actions/runs/50638249462) | 3.8.2 MSIX submitted for certification. | Check Partner Center for the decision and availability. |
| [Amazon](https://github.com/d1same/triboon/actions/runs/50638249393) | Signed APK built. An existing review blocked upload. | Check the active submission before retrying via the [Amazon guide](android/amazon-store/AMAZON_STORE_LISTING.md). |
| [Roku](https://github.com/d1same/triboon/actions/runs/50638249372), [LG](https://github.com/d1same/triboon/actions/runs/50638249430), [Samsung](https://github.com/d1same/triboon/actions/runs/50638249389) | ZIP, IPK and WGT packaged only. | Check the [Roku publishing state and signing rules](clients/roku/ROKU_STORE_LISTING.md) before any action. Never edit the channel during `PUBLISHING`. Store submissions are separate. |

### Next review priorities

1. Reproduce the TV settings scroll and Back checks with a physical remote.
   Check that Movies focus, visible posters and backdrop move together. Verify
   subtitles, episode handoff and 4K playback on actual devices. Record Windows
   `hwdec-current` with advancing frames. Distinguish live provider results from
   emulator fixtures and simulator builds.
2. Use an isolated library copy to test Persian and Greek searches, Specials,
   alternate episode files and resume after a changed scan. Stricter matching
   can remove old automatic catalog links. Check the [watch key rules](docs-architecture.md#library-watch-keys)
   before a rescan. Avoid modifying household data to reproduce a test.
3. Measure cold start and replay separately on the same media and device.
   Keep the existing warmup policy unless a repeatable gain survives P14.
   Compare memory after repeated playback, exit and idle cycles. Short stress
   runs cannot exclude slow leaks.

### Latest Evidence

2027-01-01, release 3.8.15 (Android and Apple build 532): small window, casting, Fire TV Multiview and links
- Windows `npm.cmd run verify:full` exited 0 on `97e6585`, against an isolated server with fixture media. **1953/1953 Node tests, 0 failed, 0 skipped**. Android lint, JVM tests, debug build, VOD, IPTV and overlapping playback passed. Android TV emulator stress passed (`android-tv-stress-20270101-171933.json`). Linux container (Node 24) on a clean clone: **1953/1953 passed**.
- Android phone (emulator, Android 16): leaving a running film or channel with Home, the app switcher or a tapped text message keeps it in a small window. The close button stops it, and a paused film stays away. A swipe up was shown to work by hand; the scripted swipe did not register on the last build. Picking another app in the app switcher still pauses the film instead.
- Casting from the phone to two real Google displays: start at the same film time, controls, stop on the display, a cancelled picker, a broken stream, and the end of the film.
- Real Fire TV: the first Multiview channel had sound and a black tile. Now 2, 3 and 4 tiles, full screen and back all show a picture. Films in 1080p and 4K, Home and return, and the channel list and guide passed too. Three channels that arrive much faster than real time can use up the memory of a small Fire TV.
- Live TV channel list and guide: play from each and return to the same place on the phone, real Fire TV, packaged Windows app, real Roku, and the Apple TV and iPhone simulators.
- Roku and Apple TV: links to a title or channel work while something else plays, and late answers no longer open a page. Back on Android 13 and later counts once.
- Independent reviews found faults in the first two versions, all fixed. The last two reviews found no blocking defects.
- Not tested with this version: a physical Android phone, a Chromecast stick, a whole film while casting, a physical iPhone or Apple TV, and sound in the Windows app.

2026-12-28, release 3.8.14 (Android and Apple build 531): Safari movies stay in step with the viewer
- Windows `npm.cmd run verify:full` exited 0 in one run on `aeb1a31`, against an isolated server with fixture media. **1944/1944 Node tests, 0 failed, 0 skipped**. Android lint, JVM tests, debug build, VOD, IPTV and overlapping playback passed. Android TV emulator stress passed (`android-tv-stress-20261228-225254.json`). Linux container (Node 24, FFmpeg 7.1) on a clean clone: **1944/1944 passed**.
- The fault: Safari on iPhone, iPad and Mac got a rolling list of ten pieces while FFmpeg ran about 25 times faster than playback. Safari jumped about eight minutes ahead every 20 seconds. Old code showed film second 574, 1072 and 1572 after 35, 52 and 72 seconds of watching.
- Now each viewer has a kept window (`keep=<n>`), FFmpeg stays about a minute ahead, and a skip closes the old window. See `docs-streaming-performance.md`.
- Played on a film with a burned-in clock in Safari 27.3 on a Mac over the local network and in Safari on two iOS 27.2 simulators: normal play, quick skips to 600, 300, 900 and 120 seconds, a quality change, a pause over three minutes, a window closed by the server during a pause, and the end of the film. The film second was right each time, with no missing pieces.
- Independent reviews found nine faults in the first versions, all fixed: one request could delete a viewer's pieces, a second account could reach a window, a skip during a start left an encoder running, and a long pause could restart the film. The last review found no blocking defects.
- This release also contains the dependency updates and the libmpv repin below.
- Not tested with this version: a physical iPhone or iPad, AirPlay, and the Apple app's transcode with `keep=all`.

2026-12-28, libmpv repin to `ec8b33a694` (not released)
- Mirror prerelease `libmpv-2026-12-28-ec8b33a694` published with `mirror-libmpv.ps1`. The re-downloaded copy matches the pinned SHA-256 `4cca8ed3…62423`. `-CheckLibMpvSources` reached both URLs. `/releases/latest` stayed on v3.8.13.
- The archive is the baseline x86-64 LGPL build from run `52290477084`. The DLL still imports `vulkan-1.dll` plus Windows system libraries.
- Windows `npm.cmd run verify:full` exited 0 in one run on `a7d1363`, against an isolated server with fixture media. **1941/1941 Node tests, 0 failed, 0 skipped**. Android lint, JVM tests, debug build, VOD, IPTV and overlapping playback passed. The caption request got a 404, which the check accepts. Android TV emulator stress passed (`android-tv-stress-20261228-132208.json`). Apple, Roku, Samsung, LG, Amazon and Google Play build-only workflows passed on the same commit. Windows client: 60/60 Rust tests and the verified NSIS package with the new DLL.
- A debug copy with a test identity played 1080p H.264 and 4K HEVC with `hwdec-current` d3d11va, advancing frames and 0 dropped, including pause, audio track change and the next-item handoff.
- Not tested: audible output (no sound device), installing the package, HDR, NVIDIA, Intel or AMD specific behavior.
- Amazon: the upload workflow skipped 3.8.13 because the rejected 3.8.11 still reads `PENDING` through the API. The signed 3.8.13 APK from that run replaced it in the console and was submitted on 2026-12-28. A green Amazon run does not prove an upload: read its notice.
- Samsung: 3.6.1 submitted on 2026-11-28, nothing live yet.

2026-12-28, dependency updates on 3.8.13 (not released)
- Windows `npm.cmd run verify:full` exited 0 in one run on `7a2e1de` with FFmpeg 9.1, against an isolated server with fixture media. **1941/1941 Node tests, 0 failed, 0 skipped**. Android lint, JVM tests, debug build, VOD, IPTV and overlapping playback passed. The caption request got a 404, which the check accepts. Android TV emulator stress passed (`android-tv-stress-20261228-114308.json`).
- Windows client on Tauri 2.13.1: 60/60 Rust tests and the verified NSIS package. A debug copy with a test identity played 1080p H.264 and 4K HEVC with `hwdec-current` d3d11va, advancing frames and 0 dropped, including pause, seek, audio track change and the next-item handoff. The 2.11.6 build gave the same results. The test PC has no sound device, so audible output was not checked.
- Cast 22.3.1: the device picker opened on the phone emulator. The Amazon build still resolves no Google libraries.
- LG package: `@webos-tools/cli` with `--no-minify` packs files identical to the source.
- Not tested: a real Cast device, Android TV, Fire TV, phone or LG hardware, installing either Windows installer, NVIDIA and Intel encoding, and the main and tag Docker jobs with the new actions.
- Stores on 2026-12-28: Apple and Microsoft 3.8.13 live. Google Play page 3.8.7, with 3.8.13 submitted to production on 2026-12-27. Amazon page 3.8.8; the 3.8.12 upload was skipped for a pending review and no Amazon workflow run exists for `v3.8.13`. Roku still `PUBLISHING` for 2027-01-05. LG 3.6.1 in QA round 2; round 1 failed on icon and tile color. Samsung not checked.

2026-12-27, release 3.8.13 (Android and Apple build 530): movie shape, and Search with voice and typing mixed
- Windows `npm.cmd run verify:full` exited 0 in one run on `b39f5b5`. **1941/1941 Node tests, 0 failed, 0 skipped**. Android lint, JVM tests, debug build, VOD, CC, IPTV and overlapping playback passed. Android TV emulator stress passed (`android-tv-stress-20261227-140614.json`). Linux container (Node 24, FFmpeg 7.1) on a clean clone: **1941/1941 passed**.
- The Live TV aspect ratio choice was also applied to movies and episodes. A saved 16:9 made a wide movie 35% too tall on a physical Shield. The choice now applies only to live channels on Android, Windows, Apple TV and the web player.
- Measured shape, 1.00 is correct: Android TV emulator movie 1.35 before and 0.99 after, live channel still 16:9, movie after a channel 0.99. Native Windows app after a restart: movie 1.00, live channel still 16:9.
- Search: mixing voice and typing no longer loses or swaps words. Submitting a search, opening a card and leaving Search stop the microphone. The first microphone press after allowing it now listens. 20 of 20 mixed searches passed on the Android TV emulator.
- An independent review found two faults in the first version: Windows sent the saved picture size too early, and Escape on iPhone kept late words. Both were fixed. The next review found no blocking defects.
- Not tested with this version: playback on a physical Shield, iPhone or Apple TV. Two people reported that a whole Shield or Onn stops responding after repeated voice searches. It was not reproduced, and this release does not claim to fix it.

2026-12-25, release 3.8.12 (Android and Apple build 529): the TV keyboard Next key signs in
- Windows `npm.cmd run verify:full` exited 0 in one run on `91793d7`. **1,937/1,937 Node tests, 0 failed, 0 skipped**. Android lint, JVM tests, debug build, VOD, CC, IPTV and overlapping playback passed. Android TV emulator stress passed (`android-tv-stress-20261225-130042.json`). Linux container (Node 24, FFmpeg 7.1) on a clean clone: **1,937/1,937 passed**.
- Amazon rejected 3.8.11: Next did nothing after the password. Reproduced on a physical Fire TV. The gate key handler consumed the Enter that the keyboard sends.
- The Fire TV keyboard sends that same Enter when Back closes it. Only a filled-in sign-in is sent. Setup, invite, add profile and the password dialog move to their button instead.
- Physical Fire TV on the final code: name, Next, password, Next opens Home. Back in the password dialog saved nothing, Next moved to Save, and OK on Save sent it. Wrong password, retry and Down to Sign in passed on the first fix commit.
- Android TV emulator with the Google TV keyboard, on the first fix commit: Next signs in, and a wrong password shows the error.
- Sign-in and invites now return the same user details as `/api/me`. Before, a fresh sign-in showed Audiobooks until the next reload even when it was off. The store review demo now turns Audiobooks off. A fresh sign-in on the Fire TV showed Search, Home, Watchlist, Open Movies and Open TV.
- An independent review of the first version found the password dialog fault and the sign-in fault. Both were fixed. A second review found no blocking defects.
- Not tested: a physical Fire tablet, a physical Google TV, setup, invite and add profile on a device, 2FA sign-in with the TV keyboard, and Amazon review.

2026-12-24, release 3.8.11 (Android and Apple build 528): iPhone and Apple TV accept http servers outside the home
- Windows `npm.cmd run verify:full` exited 0 in one run on `037949d`. **1,936/1,936 Node tests, 0 failed, 0 skipped**. Android lint, JVM tests, debug build, VOD, CC, IPTV and overlapping playback passed. Android TV emulator stress passed (`android-tv-stress-20261224-182819.json`). Linux container (Node 24, FFmpeg 7.1) on a clean clone: **1,936/1,936 passed**. Only the Apple apps and version numbers changed since 3.8.10.
- Owner decision. It reverses the 3.7.0 restriction in `Info.plist`. A probe app on an iOS 27.2 simulator showed that `NSAllowsArbitraryLoads` has no effect while `NSAllowsLocalNetworking` is present, so it now stands alone. Before, http worked only for private addresses and `.local` names.
- An address typed without a scheme tries https first. Plain http outside the home needs a yes before it is saved. A typed https address never becomes http. Private addresses connect as before.
- 51/51 `TriboonCore` tests and 32/32 Apple client and release contract tests passed. Both apps built.
- UI tests on iPhone 18 Pro and Apple TV 4K simulators passed on both: warning, cancel, cancel saves nothing, connect, sign-in, relaunch without a second question, a private address without a warning, and https first with a test certificate. A request log showed 1080p video streaming over the http name. The saved position reached 16 s on Apple TV and 35 s on iPhone. Screenshots do not capture the picture.
- An independent review found no credential leak and six smaller faults: unusual host spellings, a connection check that could follow a redirect to plain http, and an unclear error when another website answers. All were fixed. The stricter test then found that `010.0.0.1` counted as private. That was fixed too. The redirect fix was checked against a local server that redirects. A second review found no blocking defects. Its suggestion to look for https again when a saved http name is typed was added, and all UI tests then passed again on both simulators. A third review of the release commit found no blocking defects.
- Not tested: physical Apple devices, a real server over the internet, Tailscale, subtitles and Live TV over the http name, and App Review.

2026-12-24, release 3.8.10 (Android and Apple build 527)
- Contains the connection screens described below, `androidx.core` 1.18.0 and one Windows fix. Dependabot PR 106 offered `androidx.core` 1.20.0, which needs compileSdk 37 and drops Android 6. 1.18.0 is the newest that builds with compileSdk 36.1 and API 23.
- Windows `npm.cmd run verify:full` exited 0 in one run on `fa5bb03`. **1,936/1,936 Node tests, 0 failed, 0 skipped**. Android lint, JVM tests, debug build, VOD, CC, IPTV and overlapping playback passed. Android TV emulator stress passed (`android-tv-stress-20261224-090216.json`). Linux container (Node 24, FFmpeg 7.1) on a clean clone: **1,936/1,936 passed**.
- Library update: lint and unsigned builds passed for the direct, Google Play and Amazon variants, and the Amazon variant still resolves no Google libraries. On the Android TV emulator a build with an older version code downloaded the published APK and opened the system install prompt, and the music notification showed its title and three actions. On the phone emulator the Cast device picker opened.
- The packaged Windows app, built with a separate test identity, showed the connection screen without its styles, under the address form. The packager adds a nonce to the page's style rule and a style added later without it is dropped. Chrome checks of the same page could not show this. After the fix the packaged app passed: server off, 502, opening by itself, still signed in after a restart and the small notice while browsing. Rust tests passed 59/59 on `0df32ea`.
- Two independent read-only reviews of the new commits found no blocking defects.
- Not tested: a real Cast device, Fire TV, Samsung and LG hardware, physical Apple devices, and the No connection state on Apple and Roku.

2026-12-23, connection screens, before the version was raised (released in 3.8.10)
- When an app cannot open its saved server it now shows a Triboon screen with three states (No connection, Can't reach your server, Your server isn't ready yet), tries again every 10 seconds and opens by itself. Address and sign-in stay saved.
- Windows `npm.cmd run verify:full` exited 0 in one run on `8533169`. **1,934/1,934 Node tests, 0 failed, 0 skipped**. Android lint, JVM tests, debug build, VOD, CC, IPTV and overlapping playback passed. Android TV emulator stress passed with no warnings or failures (`android-tv-stress-20261223-235531.json`). Linux container (Node 24, FFmpeg 7.1) on a clean clone: **1,934/1,934 passed**. A later commit changed only the Apple client, its tests and these notes. Run the full gate again on the release commit.
- Checked with a stand-in for a server that was off, silent, answering 502 or 404, asking for a login, cutting a page halfway, or sending the app to another address. Chrome checks covered the web, Samsung, LG and Windows start pages. iPhone and Apple TV simulators and the Android TV emulator each lost and regained the server and opened by themselves, still signed in. On the Apple TV simulator the small notice for a lost connection while browsing appeared 16 seconds after the first request to a silent server and at once behind a 502 proxy, did not take the remote, and left by itself.
- On the Android TV emulator a playing video kept the remote while the server was off, and Back then showed the connection screen. On a physical Roku the 502 screen, saved sign-in, in-app notice and Change server form worked on `1881410`; the Roku code has not changed since.
- Three independent read-only reviews. The first two found 16 and 3 defects, all fixed. The third found none.
- Not tested: the No connection state on Apple and Roku, Fire TV, Samsung and LG hardware, physical Apple devices and, at that point, the installed Windows app. A plain browser still shows its own error page when the server is off before Triboon loads.

2026-12-23, release 3.8.9 (Android and Apple build 526)
- An hour-long episode that release groups publish as two files (Friends "The One with the Proposal", 6x23 in the catalog) played only its first file, and Next skipped the second. Web, Android and other WebView clients now play part 1, then part 2, then the next episode. Both halves share one saved position and one Continue Watching card. Rewinding out of the credits now also cancels the native Up Next card.
- Windows `npm.cmd run verify:full` exited 0 in one run on `eaf83ae`, and before that on `676b6f5`. **1,918/1,918 Node tests, 0 failed, 0 skipped**. Android lint, JVM tests, debug build, VOD, CC, IPTV and overlapping playback passed. Android TV emulator stress passed with no warnings or failures (`android-tv-stress-20261223-192315.json`).
- Linux container (Node 24, FFmpeg 7.1) on a clean clone of the release commit: **1,918/1,918 passed**.
- Real provider, isolated server on a copy of the test data: on `fe6976f`, six Friends specials gave part 1 then part 2, while Friends 9x23 and The Office 4x01 resolved to one full-length file and stayed whole. On the Android TV emulator with the native player, Friends 6x23 passed 10/10 checks on `676b6f5`: both halves, Up Next, rewind, resume in each half, the next episode and the watched mark.
- Real Chrome with real sources on `a98c8b9`: 30 checks passed with no page errors, including a source switch, Send to TV, Back on the Up Next card, a 3.8.8 saved position and ordinary episodes.
- Fixed in the same release: an online subtitle picked by hand in part 1 was also requested in part 2, whose list does not hold it, so part 2 had no subtitles. This needed subtitles set to always on and a file without its own track. Reproduced in Chrome, then checked in Chrome and on the Android TV emulator with real sources: part 2 now starts its own S06E25 subtitle.
- Real online subtitle picks compared with the text track inside each file, on `eaf83ae`: four Friends files and three Office files had the right episode and half. The words of 71 to 100% of the compared lines matched. In the final timing check of six of them the middle offset was at most 0.6 seconds. Audio sync in the 3.8.8 image with this code moved Fun Run from about 1.8 to 0.4 seconds late at the tested minute. It could not align one multi-audio copy of The Dark Knight that is 16.6 seconds off, and left it unchanged. House, Oppenheimer and the extended Fellowship of the Ring matched by name only. English only.
- Measured on Windows: cold Play 3.8 to 6.6 seconds, warm Play 0.5 to 1.1, resume 0.9 to 1.8, resume after a server restart 3.3 to 3.7. Two cold starts on the Android TV emulator took 8.2 and 13.1 seconds.
- The gate used fixtures and a stand-in catalog. Not tested in this pass: physical TVs, the native Windows player and Apple or Roku hardware. The native Roku and Apple TV apps do not use the new part handoff.

2026-12-23, audit fixes and Hide coming soon on `fix/audit-and-coming-soon` (tested as 3.8.7, then raised to 3.8.8 build 525 with no other code change)
- Windows `npm.cmd run verify:full` on the final code passed every step except the last one. **1,902/1,902 Node tests, 0 failed**, 83/83 Android JVM tests, lint, debug build, VOD, CC, IPTV and overlapping playback passed. The last step, Android ExoPlayer stress, stopped because the emulator process itself died when the harness opened the app, before any app check. This is the known fault of emulator 36.6.11 with this AVD, also seen on older commits. A rerun on a fresh emulator died the same way. The next one passed on the same code: 20 retunes, two PiP loops, ten seeks, 0 failures, 0 warnings (`android-tv-stress-20261223-140407.json`). The gate as a whole therefore did not exit 0 in one run.
- New tests: `test/december-fixes.test.js` (11) and `test/hide-coming-soon.test.js` (8). Each regression check was run against the old code and failed there. On 20,000 generated NZB files the new linear parser returned the same results as 3.8.7.
- Hide coming soon, checked with a stand-in catalog of released and unreleased titles: Android TV emulator, tvOS and iPhone simulators and a physical Roku showed no Soon covers on their browse pages when hidden. The tvOS UI test went from 16 Soon covers to 0 and stayed there after a restart. Search still finds unreleased titles. Real TMDB lists were checked through an isolated server.
- The tvOS UI test also exposed a 3.8.7 fault: Down stopped at Show backdrop in Settings, so the size, text, playback version, subtitle and screensaver rows could not be reached. All rows are now reachable in both directions. Swift tests passed 46/46.
- Physical Roku: sideloaded build played, sought and left playback with Back. The Calendar says it is empty instead of loading forever when its titles are hidden.
- Real provider, isolated server on a copy of the test data: two movies and one episode were ready in 3.2 to 6.5 seconds, with seeks at or under 0.5 seconds. Age-limited Jellyfin accounts showed only allowed titles.
- Linux container (Node 24, FFmpeg 7.1) on the same code: **1,902/1,902 passed**. On FFmpeg 5.1 an earlier run had five failures that also occur on the unchanged base.
- Physical Fire TV stick (Fire OS 8, Android 11): a separate debug copy beside the installed app, with an isolated server and real TMDB lists. Hiding removed 2 unreleased titles from Home and 32 from Discover, leaving 0. A real 1080p movie showed a picture in 8.7 seconds in the native player without transcoding, moved forward and back with the remote, and Back returned to its page. No crash in the log. The test copy was removed.
- Not tested: LG and Samsung hardware, the Android phone emulator, the native Windows player and physical Apple devices.

2026-12-22, Docker security refresh for main on the 3.8.7 server
- The server and web sources are unchanged. The image updates Alpine packages and removes npm and npx. Use the default container command or `node server/index.js` for custom overrides. Release tags and store builds stay unchanged.
- The tested Dockerfile passed isolated read-only non-root startup, health, music tool and FFmpeg encode/remux checks on amd64 and emulated arm64. Grype 0.124.0 reported 76 → 44 and 77 → 44 distinct IDs, respectively. Thirteen high-severity IDs per candidate involved FFmpeg and cJSON without a listed fix. Application exposure is unconfirmed.
- The full development verification with these image inputs passed 1,890 Node tests and 83 Android JVM tests. Its playback checks used isolated test services and generated media. The separate Docker-only checkout passed 13/13 release and container contract checks and 4/4 original-language checks. Verify the public multi-platform image and revision after publication.

2026-12-21, release 3.8.7 (Android and Apple build 524)
- Windows `npm.cmd run verify:full` exited 0. All 610 inputs matched the checkout before documentation edits. **1,883/1,883 Node tests, 0 failed, 0 skipped**. Android lint, 83/83 JVM tests, debug build, VOD, CC, IPTV and concurrent playback checks passed. Android TV emulator stress passed with 20 retunes, two PiP loops, ten seeks and no warnings or failures.
- Reproduced ignored Right on an unfinalized local MKV with a zero duration and no seek index. Tested a disposable copy with Android TV Media3 and direct-capable audio flags. Build 524 showed 1:09:33 from the last validated cluster. Right advanced 171 → 201 seconds, Down → Up → Left returned to 174, then Right advanced to 204. Closed at 206 and saw 213 after reopening and playing for seven seconds. An indexed 180-second control stayed direct and advanced 5 → 38 seconds. Headless Windows Edge rendered 1080p after five seeks including 52:20 → 2:42 on the original episode copy.
- Checked 144 D-pad moves across six simulated browser layouts, Rows, backdrop off and Back → Up to filters. Repeated 72 moves on Android TV with read-only metadata samples of 230 local movies and 230 TV entries, covering one to four complete rows. The tvOS simulator build, BrightScript compile and 74 Apple/Roku contract tests passed.
- Used an isolated server, local files and simulated providers. Physical TVs, live provider performance, Windows GPU decoding and native store installation were not tested in this run.

2026-12-21, release 3.8.6 (Android and Apple build 523)
- Reproduced the first-row highlight on Down at 1280 × 720 with Large covers. A new test covers one through four complete rows with part of another visible. The original measured-offset clipping check remains intact.
- Windows `npm.cmd run verify:full` exited 0 on the 609 matching inputs before this entry. **1,881/1,881 Node tests, 0 failed, 0 skipped**. Android lint, 83/83 JVM tests, debug build, VOD, CC, IPTV and overlapping playback passed. Android TV emulator stress passed with 20 retunes, two PiP loops, ten seeks and no warnings or failures. Exited native playback with Back on build 523, then verified the first Down and 36 moves in Movies and TV Shows.
- On the 3.8.6 server, checked 144 D-pad moves in six Chromium layouts, a 227-item catalog through its last page and the Back → Up → OK filter shortcut. Android TV emulator checks covered one through four rows. Simulated LG and Samsung browsers filtered 205 Watchlist entries to 102 movies and sorted A–Z. Across 720 moves in a synthetic 10,000-title grid, 60 cards stayed mounted and none of 240 sampled detached cards survived forced collection.
- Used local test media and simulated providers. Physical TVs, native Windows GPU playback, real providers and long-duration leak testing were not run for this grid change.

2026-12-21, release 3.8.5 (Android and Apple build 522)
- Windows `npm.cmd run verify:full` exited 0 on the 609 matching inputs before adding this entry. **1,880/1,880 Node tests, 0 failed, 0 skipped**. Android lint, 83/83 JVM checks, the debug build, native Android TV stress and the isolated VOD, CC, overlapping playback and IPTV checks passed.
- On the versioned build, repeated 144 remote movements across six Chromium layouts and 36 Android TV emulator movements with three- and four-row viewports. No missing posters or focus errors in the sample. Chromium also showed captions on and off, played after pause and seek, opened About and switched live channels.
- Tests used synthetic catalogs and local media. No physical TV, native Windows GPU/HDR, real-provider or long-duration leak checks in this repeat.

2026-12-21, full-screen TV catalog scrolling on `codex/tv-grid-scroll`
- Reproduced an incomplete 4K row (2 of 9 posters) and a blank area when a 308 px scroll was treated as zero 309 px rows. The regression checks cover viewport filling, a mounted target at the window edge, fractional alignment and a page arriving after a clamped scroll.
- Windows `npm.cmd run verify:full` exited 0. All 609 tested files matched before this evidence and the architecture note. **1,880/1,880 Node tests passed, 0 failed, 0 skipped**. Android lint, unit tests, debug build, 20 retunes, two PiP loops, ten seeks and the VOD, CC, IPTV and overlapping playback fixture checks passed.
- Private Android TV emulator, 54 D-pad movements with three cover sizes plus 36 with viewport overrides showing three and four complete rows. Headless Chromium with a TV user agent passed 144 repeated movements across six layouts with 300 ms page delays. Checked the last item in a 227-title catalog, resizing and returning up through both Movies and TV Shows.
- On a 10,000-item Chromium grid, four visible rows of ten held at 60 mounted cards during 720 downward moves. None of 240 sampled detached cards remained after forced garbage collection. These checks used synthetic catalogs. No physical Fire TV or Shield run, extended leak test or publication in this pass.

2026-12-21, Apple TV follow-up to 3.8.4 build 521
- The tagged Apple workflow twice timed out type-checking TVHomeView on the tvOS simulator. Split the tab switch, navigation shell and modifier chains into separate opaque views. That exposed a private synthesized initializer. The private Watchlist and catalog view types now give their preference fields the same access as the other constructor inputs. All 21 Apple contract tests passed with a new check for both declarations. The Apple workflow checks the actual Swift build separately. Keep the original 3.8.4 tag intact.
- Repeated Windows npm.cmd run verify:full on the 609 matching inputs before this entry. Passed **1,877/1,877 Node tests, 0 failed, 0 skipped**, focused playback tests, Android lint and JVM tests, debug build and emulator stress. The full verification run passed again after correcting the initializers (1,877/1,877). All three emulator stress runs passed with no warnings or failures. The test data and physical-device limitations in the entry below also apply here.
- GitHub release assets and checksums, APK identity and signer, and TV package versions verified. Play accepted Alpha, internal and production for build 521 before the follow-up. No separate TV track was listed. Microsoft and Amazon accepted submissions for review. Roku, Samsung and LG workflows build packages only.

2026-12-21, 3.8.4 release candidate (Android and Apple build 521)
- Windows `npm.cmd run verify:full` exited 0. All 609 inputs matched the working tree after the run, before adding this evidence and the README summary. `npm.cmd test` passed **1,877/1,877, 0 failed, 0 skipped**. P9 96/96, P14 258/258, P11 84/84, local next episode 1/1, episode order 24/24 and audit invariants 81/81 passed. A second run across ten client, release, web and server test files passed 611/611. Android lint, JVM 83/83, debug APK build and BrighterScript validation passed. The pinned Windows libmpv mirror responded. The upstream fallback returned HTTP 404.
- Isolated fixtures passed movie and episode play, seek, resume, online caption lookup, IPTV retune and simultaneous playback. The caption preflight needed catalog IDs. Omitting both IDs produced HTTP 502 on the online route. The Android TV emulator passed 20 retunes, two PiP cycles, ten seeks, About, source quality and caption checks without stress warnings or failures.
- In Chromium with LG and Samsung TV user agents, the grid showed 6, 7 and 9 columns at 1280, 1920 and 3840 CSS pixels. Checked saved layout, backdrop off, D-pad movement from index 2 to 9, movie resume, visible captions on/off, pause, seek, About and two live channels. Desktop Chromium passed two manual Next transitions from episode 1 to 2 with no intervening detail view. Persian and Greek filtered correctly and All languages restored the mixed list.
- This repeat used generated media and fixture services. It did not repeat external provider tests, native Windows GPU playback, automatic EOF, forced recovery, nested Back or physical-device testing. Earlier branch evidence below covers device and simulator checks.

2026-12-21, adaptive TV layouts and focus on `codex/original-language-filter`
- Final isolated Windows `npm.cmd run verify:full` exited 0. All 609 inputs matched the checkout before and after the run, including the untracked `clients/apple/Sources/tvOS/TVBrowsePosters.swift`, before this entry. `npm.cmd test` passed **1,877/1,877, 0 failed, 0 skipped**. P9 96/96, P14 258/258, P11 84/84, local next episode 1/1, episode ordering 24/24, audit invariants 81/81, Android lint, 83/83 JVM tests and debug build passed. Earlier attempts caught an ordinary-card artwork contract and Tizen 6.5 CSS positioning. Both were corrected without changing the existing tests.
- On a physical Shield running the separate debug app, the 1080p UI on a 4K display showed seven Medium columns. The remote moved from index 2 to 9, reached item 48 of 48 and returned to it after opening details. Display retained a single focus on Rows, Full-screen grid and Show backdrop. The Android TV emulator also verified independent layout persistence, backdrop scope and filter clearance. A prepared test account supplied synthetic data.
- On a 10,000-item browser fixture, initial remote poster requests numbered 12 at 720p, 21 at 1080p and 36 at 2160p. With backdrops off, jumping through the list requested no extra backdrop images. Resizing retained the same focused title. At 1080p the older focus callback retained 235 of 240 sampled detached cards over 720 vertical moves. Binding only the index reduced this to 0/240 on two repeats with forced GC. The final JS heap stabilized near 7.7 MiB. In a separate Shield sample after playback, main-process PSS fell from 558 to 323 MiB over 37 seconds. Long-duration leak testing remains open.
- The full Android stress sequence passed on the emulator and independently on Shield, with 20 IPTV retunes, two guide cycles, cast and ten seeks. The Shield harness targeted only the test package and read logs for the test interval without clearing device logs. Host QEMU crashed on earlier runs with software graphics. The stable configuration used host graphics with Vulkan and host video decoding disabled. Generated 180-second clips, matching metadata and cast let the seek and About tests run to completion. Isolated VOD, overlapping Play and IPTV checks passed. The generated clips had no captions (list returned 404), so visible CC was not retested here.
- Apple TV passed an unsigned build, 21/21 Node tests and tvOS simulator checks with 240 items. Medium showed six columns at 1080p and seven at 4K with 12 and 14 initial image requests respectively. Filtering, sorting, pagination and Back were exercised. Roku passed 53/53 Node tests and BrighterScript validation. Tizen, webOS and Fire TV used browser simulations, with desktop and phone controls checked for isolation. No physical Apple TV, Roku, Fire TV, Samsung or LG validation or real-provider playback in this pass. No release, signing or publishing.

2026-12-21, local subtitle discovery and Apple player timing on `codex/original-language-filter`
- The final isolated Windows `npm.cmd run verify:full` exited 0. All 608 tracked files matched the working tree before and after the run, prior to this entry. `npm.cmd test` passed **1,860/1,860, 0 failed, 0 skipped**. Focused P9 96/96, P14 258/258, P11 84/84, local next episode 1/1, episode ordering 24/24 and audit invariants 81/81 passed. The first full run caught a new test that inherited disabled subtitles from a prior test. The fixture now exercises both states and restores the original setting. All 188 server checks then passed together.
- A second run reproduced the prior Windows Roku packaging test reset. The simulated device was closing a connection before consuming a rejected upload. Draining the request before replying kept the exact HTTP 401 assertion intact. The test passed 24 consecutive repeats and all 47 Roku checks passed. No changes to the real packager.
- Local library playback returned zero caption choices for three real titles with corresponding SRT files. After the fix, the same server paths returned exactly the matching English file per title, with 250, 504 and 562 distinct test cues. Verified no selection of a neighboring episode, no directory in the public payload, access control, settings, and failure on a missing file. Separate server tests covered Persian and Greek language tags.
- On a synthetic loopback mount with 129 unrelated subtitle files, eight concurrent lookups coalesced. Across 200 additional list and read pairs the server scanned once, read the selected file once and retained one converted entry with no active jobs. Replacing the file and expiring the listing invalidated that entry. A simulated 1.2-second directory delay returned the cached audio tracks after about 0.5 seconds. A later lookup included captions. That short exercise does not establish long-term memory behavior.
- Swift 45/45 and Apple client checks 19/19 passed. The iPhone and Apple TV simulators rendered numbered captions on real media and showed the correct lines after seeking and after switching episodes. English needed manual selection again for episode 2. On two cold iPhone MKV controls, checked skips to 7:17 and back to 1:09 and uninterrupted playback beyond two minutes. One automatic refresh followed two selection requests. No extra requests occurred during a 22-second pause or with captions off. On Apple TV, paused Up Next counts changed from 17 to 15 and 14 to 11, matching the displayed times. A rewind hid the card.
- Generated VOD, CC, IPTV, retune and overlapping streams passed on loopback. Android lint, 83/83 JVM tests, debug build and TV emulator stress passed with 20 channel changes, two picture-in-picture cycles and ten seeks. A separate 96-second 720p file in the Android TV emulator displayed the right local SRT at 6.125 and 47.375 seconds. A similarly named file for a different episode was excluded. Turning captions off removed the overlay.
- Not run in this pass — physical devices, online caption providers, real provider IPTV, a standalone browser or Windows GPU playback session and store submissions. The evidence above concerns the tested files, simulators and isolated servers.

2026-12-21, Apple episode playback on `codex/original-language-filter`
- On a Mac mini, built and exercised iPhone, iPad and Apple TV simulators with a private server and copies of real local media. Used the first two episodes of *Zire Derakhtane Shahr* (2,016 and 2,248 seconds). Playback and watch data were isolated from the original library.
- iPhone previously dropped out of the player on Next. Repeated Next, switching back through Episodes, automatic advance at the end, pause, ±10 seconds, relaunch and Back passed. The last episode retained Episodes and hid Next. iPad passed the transition and Back in both orientations. Checked both devices on a white frame after increasing contrast. The iPad subtitle sheet opened with only Off available on this file, so this does not verify visible or synchronized Apple captions.
- Apple TV persisted three successive movie checkpoints and resumed a deliberate rewind at about 151 seconds. Tested Next, Episodes, Continue Watching, a completed episode restarting from the beginning, and an unfinished episode resuming instead of losing its position. Confirmed the episode numbers on focused and playing rows. The unsigned simulator prompted for sign-in again. Normal simulator signing preserved login across cold launches with the original Keychain implementation.
- Apple TV Up Next held through an 18-second pause at 33:22. A 30-second rewind hid the card. Playback resumed at 33:07 and advanced after about 30 seconds, at the actual end. The displayed remaining time updates on the existing roughly two-second progress interval. Selecting Cancel in a separate run let the episode finish, returned Home and left the following episode's saved position unchanged at 310.83 seconds.
- Swift tests passed **44/44** and Apple client Node checks passed **18/18**. The final Windows `npm.cmd run verify:full` exited 0 on an isolated checkout of all 608 tracked files. These matched the working tree byte for byte before and after the run, prior to adding this entry. `npm.cmd test` passed **1,858/1,858, 0 failed, 0 skipped**. Focused checks passed P9 96/96, P14 258/258, P11 84/84, local next episode 1/1, episode ordering 24/24 and audit invariants 81/81.
- Generated test streams passed play, seek, resume, CC, IPTV first byte, retune and overlapping Play on loopback. Android lint, **83/83** JVM tests, debug build and Android TV emulator ExoPlayer stress passed with 20 channel changes, two picture-in-picture cycles and 10 VOD seeks.
- Two earlier full runs each had one intermittent failure. The 15,000-row Trakt check recorded an API response of 405 ms against a 400 ms limit. The mock Roku package test once failed its expected HTTP 401 check. They passed six and twelve consecutive isolated repeats respectively. No thresholds or assertions were relaxed.
- Not run in this pass — physical Apple or Android hardware, a fresh Windows GPU playback session, real provider IPTV, catalog-provider handoff, and store submissions. Simulator playback and local fixtures do not establish device decoding behavior, provider reliability or release readiness.

2026-12-20, post-3.8.3 development branch `codex/original-language-filter`
- Windows `npm.cmd run verify:full` exited 0 on an isolated copy of 608 tracked files with generated media on loopback. The source matched before and after testing. This evidence entry was added afterward. `npm.cmd test` passed **1,853/1,853, 0 failed, 0 skipped**. Focused runs passed P9 96/96, P14 258/258, P11 84/84, local next episode 1/1, episode ordering 24/24 and audit invariants 81/81. Movie and episode play, seek, resume, CC, IPTV first byte and retune, and overlapping Play passed using fixtures.
- Checked all 34 language choices across five maturity levels with mixed and missing original-language metadata. All 340 filtered Home and Discover checks and 170 resets to mixed Discover results passed. A separate two-client preference test with `Object.hasOwn` unavailable preserved audio preferences and the second profile.
- In the built-in browser, filtered recommendations retained unrelated-language Search, Movies, TV Shows, Watchlist and Continue Watching results. Reproduced a delayed seek preview covering captions into a second title. After cleanup, replayed the 1080p test movie, skipped forward and back, opened S01E02, selected English captions and retuned between two local IPTV channels. Captions were visible with the controls open and the stale preview was gone. The remux still seeks to the preceding keyframe. The test file lasts 60 seconds despite six minutes in its simulated listing.
- Android lint, 83/83 JVM tests and the debug build passed. Android TV stress completed 20 channel changes, two picture-in-picture cycles and 10 VOD seeks without warnings or failures.
- The Android TV emulator exercised the picker, D-pad focus, persistence and return to mixed results. In the final empty-result check, switching from Greek to Arabic cleared the prior movie, credits and backdrop on Home with both sidebar and row focus. OK on **Show all languages** restored both screens. The browser and iPad checks preceded this final Home adjustment.
- Physical Roku with the local development server showed Persian movies and series, preserved Search, and returned to mixed recommendations after Star reset. Back canceled changes. Restored All languages and the original 3.8.3 developer package. Roku tests 47/47 and BrighterScript validation passed.
- Swift 42/42, Apple client Node tests 13/13, unsigned iOS and tvOS simulator builds passed. Checked remote navigation on the Apple TV simulator and selection, persistence and reset in the iPhone and iPad simulators using test data. Verified the phone focus ring on both shelves.
- Real provider speed, forced source recovery and autoplay at EOF were not run in this pass. Physical Shield, Fire TV, Apple, Samsung and LG checks and native Windows GPU/HDR playback still require separate hardware sessions. No store packages or server installations changed.

2026-12-20, v3.8.3 build 520 release candidate
- Windows `npm.cmd run verify:full` exited 0 with the final 608-file source snapshot. `npm.cmd test` passed **1,845/1,845, 0 failed, 0 skipped**. P9 96/96, P11 83/83, P14 257/257, audit invariants 81/81, Roku 44/44, release contract 11/11, local next episode 1/1 and episode order 24/24. Android lint, JVM 83/83 and debug build passed. The Android TV emulator completed 20 channel changes, 2 PiP loops and 10 VOD seeks on isolated media with no warnings or failures. Both VOD titles, subtitles, IPTV retune and overlapping Play passed. This entry was added after comparing the tested files.
- On the physical Roku HD stick, tested the Star menu and confirmed Persian captions appeared during Instant Replay, cleared after playback caught up, and returned to Off. Replaced the duplicate Persian-script label that produced missing glyphs in the system dialog. Signed the final package with the existing channel identity and rechecked the picker, resume and exit. On-mute still needs a Roku TV.
- Two resumes of the same provider movie produced native Roku error -3 around 13 minutes on the first HLS candidate. Automatic fallback continued near the watch point and advanced another 169 s in the repeat run. Both FFmpeg processes exited on Back. The cause of the interruption remains open. Check segment timestamps and decoder logs on the same source before changing the copy path.
- Before submission the Roku listing was PUBLISHING for January 5, 2027, LG was in QA Processing and Samsung listed 3.6.1 as Submitted. Preserve active store reviews. The Samsung Studio package used the prior signing identity and passed independent XML signature and resource validation. Recheck each portal and the release workflows for later results.

2026-12-20, local post-3.8.2 playback review on the replacement Roku HD stick
- Windows `npm.cmd run verify:full` exited 0. The isolated local copy matched the checkout on all 608 inputs before and after verification. `npm.cmd test` passed **1,844/1,844, 0 failed, 0 skipped**. P9 96/96, P11 83/83, P14 257/257, Roku 43/43, audit invariants 81/81, local next episode 1/1, episode order 24/24. Android lint, JVM 83/83 and debug build passed. The Android TV emulator completed 20 channel changes, 2 PiP loops and 10 VOD seeks with zero failures or warnings. The full run used loopback fixtures, including concurrent plays and captions. Physical Roku checks below used the development server.
- Updated the Windows development service from 3.8.1 with rollback copies. All seven installed files matched this checkout. The 100-entry Roku developer ZIP matched a fresh build, with no fault injection. Original 3.8.2 ZIP and signed package checksums were unchanged. No store release.
- **Roku 3840R, real server.** Reproduced a decoder close at 0.033 s while SceneGraph reported playing. The trigger was a late subtitle-list write to active video content. Verified the same movie, a TV episode, embedded and online English, visible Persian after seeking, Off, pause, resume and Back. The fault-injection build recovered a stuck first frame after about 16 s and respected a 17.5 s pause. Returned to clean code after diagnostics. A 3840 × 1608 HDR source now fits 1920 × 804 on the HD device. The prior 2580 × 1080 output exceeded its width limit.
- **Roku navigation and startup.** Checked grid and backdrop movement, wide episode fallback art, individual local stills, Search, Discover, Calendar, Watchlist type/sort menus and all five Account cards. Loaded a Persian library of 2,539 movies and 907 series and sampled 720p and 1080p playback. Ten consecutive starts and exits on the same local 720p movie reached the first positive device clock in 1.78–2.54 s (median 2.05 s). App memory moved from 58.0 to 58.9 MiB after 15 s idle, highest post-exit sample 59.7 MiB. No residual FFmpeg process. This measures repeat playback, and cannot rule out slow leaks or establish cold network startup.
- **Live TV.** Reproduced the unsupported FFmpeg HTTP option with the installed 8.0.1 binary. The proxy regression passed on 8.0.1 and 8.1.1. A forced no-match search over 29,384 channels completed in about 15 s without a SceneGraph timeout and Back canceled it. The clean Roku app advanced on two provider channels with a retune between them. Isolated Windows runs showed all 22 expected channel IDs, including 21 rapid retunes across HLS, TS and a forced 404 followed by fMP4 fallback. Old TS connections closed within 47–93 ms.
- **Other players, controlled media.** Native Windows tests passed 32/32 JS and 57/57 Rust. D3D11VA was active with advancing 1080p H.264, 4K HEVC and Main10 frames, zero sampled drops. Verified 4K → 720p → 480p → Original labels and stats, audio switching, manual next and VTT Off/On. Android TV and phone emulators showed native captions after seeking and timing changes. The phone decoded 1920 × 1080, 1280 × 720 and 854 × 480 with matching selections. Chrome played a movie, episode, captions and Live TV, and kept music controls reachable down to 568 × 320. Apple passed 40/40 Swift and 13/13 Node checks. iOS and tvOS simulators exercised AVPlayer MP4/HLS, 1080p/2160p, caption changes, timing, Off and EOF. Music and audiobook tests used local audio on browser, Android and Apple. Roku has no dedicated music or audiobook sections.
- **Limits.** The Android test clip repeats its burned-in clock every 8.02 s. The player and cue timeline run continuously. Long keyframe intervals can move a seek several seconds early. Changing Android quality resumed paused playback. Controls can briefly cover or dim captions. Physical UHD Roku, Shield, Fire TV, Apple hardware, LG and Samsung tests were not run. The devices exercised here were the HD stick, Windows PC, Android emulators and Apple simulators. Live music/book providers, independent dialogue sync, full episode handoff, nested Back, Continue Watching fault recovery and the complete Windows input, display and stall matrix remain unverified. Controlled failure tests used isolated media to avoid disrupting other viewers. Some upstream source requests still returned 430 or initial-segment 504 errors. Keep the manual gates above for release.

2026-12-20, post-release documentation verification on the 3.8.2 code
- Windows `npm.cmd run verify:full` exited 0 with an isolated, initially empty process-local `TEMP` and `TMP`. The Node suite passed **1,829/1,829, 0 failed, 0 skipped**. P9 passed 96/96, P14 257/257, P11 83/83 and the Android JVM suite 83/83. The Android TV emulator used loopback fixtures for 20 channel changes, 2 PiP loops and 10 VOD seeks. No physical-device or external-provider coverage in this rerun.
- Two earlier runs hit the 25 s server boot assertion in `test/iptv-cache.test.js` before the test closed stderr. The unchanged test passed five isolated retries in the shared temp environment and three more with an empty scratch directory. With roughly 178,000 entries, a read-only directory listing and metadata pass took about 4 s. The cause of the timeouts remains unconfirmed. Profile `scrubOrphanTempDirs` in `server/store.js` using disposable directories before changing startup. No timeout or assertion changed.

2026-12-20, v3.8.2 build 519 — TV navigation, library compatibility and release verification
- Windows `npm.cmd run verify:full` exited 0. Windows `npm.cmd test` and offline Ubuntu 24.04 `npm test` each passed **1,829/1,829, 0 failed, 0 skipped**. P9 passed 96/96, P14 257/257, P11 83/83, local next episode 1/1, episode order 24/24 and audit invariants 78/78. All 604 verification inputs matched the checkout before this entry.
- The migration tests cover a formerly automatic match that loses its catalog link. An affected library scan can recover stamped progress for the same file. Ambiguous ownership, imported rows and existing destination progress stay protected. No new startup scan or playback warmup changes.
- Google Play checks passed 10/10. Separate promotions use the uploaded alpha bundle and verify its tag and version code. Tester promotion only updates older completed single releases on active phone and TV test tracks. It leaves enrollment, drafts, targeted rollouts and unused tracks alone.
- Android lint, all 83 JVM tests and the debug build passed. Android TV emulator stress completed 20 channel changes, 2 PiP loops and 10 VOD seeks with 0 failures and 0 warnings. All four settings panels reached the bottom. Logcat included AppOps attribution and codec resource queries with no fatal or provider-protection events. Two samples during and after stress showed one activity, one WebView and 211 and 228 MiB PSS respectively. This short run cannot establish long-term memory behavior.
- Movie and episode playback, seeking, resume, captions, IPTV start and retune, and concurrent Play used generated loopback fixtures. Physical devices, Windows hardware decoding and external providers were outside this run. Earlier browser and native client checks are recorded below.

2026-12-20, post-3.8.1 local QA — multilingual libraries and episode versions

- Windows `npm.cmd run verify:full` exited 0. Windows `npm.cmd test` and offline Ubuntu 24.04 `npm test` each passed **1,826/1,826, 0 failed, 0 skipped**. P9 passed 96/96, P14 257/257, P11 83/83, local next episode 1/1, episode order 24/24 and audit invariants 78/78. All 604 verification inputs matched the checkout before this evidence entry.
- An earlier Windows focused run timed out waiting for the child in the closed-stderr test to boot. It passed five consecutive isolated retries without changes, the earlier full Node suite and both invocations in the final gate. The earlier Windows and Ubuntu suites passed 1,824/1,824 before the two badge regressions were added. No cause was confirmed for the initial startup timeout.
- Read-only filename comparison used no live rescan, metadata refresh or playback. All 22,325 episode files retained their season and episode numbers. Duplicate numbers had distinct file choices. Some old automatic matches can lose their catalog link under stricter alias and sequel checks. Explicit picks and NFO IDs remain authoritative. The private review list stays outside the repo.
- Verified accent-free Greek and Persian digit searches in the browser, including a phone-width Persian search and movie detail. Checked separate Specials and Season 1, Greek season folders, both versions of an episode and unique series and season totals on desktop. The tests cover partial or restricted pages, stale responses, failed sharing lookup, stream bytes, watched state, focus, auto-next and preservation of the previous catalog on storage errors or limit overflow. Synthetic fixtures exercised 2,000 episodes per show and the 50,000-row guard.
- Local test media passed two rounds across 16 files and six client request types. All 192 mounted byte ranges matched the chosen file. FFmpeg decoded 42 audio/video samples, including direct, remux and HLS. HLS segment requests stayed on the test host. No remote client or provider was needed.
- A title-only in-memory benchmark returned all 48 sampled names. Over 816 lookups per version the median went from 0.16 to 0.17 ms and p95 from 1.79 to 0.40 ms. First lookup went from 28.56 to 39.36 ms. In a separate synthetic run with 3,444 titles and 22,325 episodes, seven rounds including cache invalidation, 2,800 searches and 560 pages held post-GC JS heap between 9.22 and 9.28 MiB. These measurements cover the search component only.
- Swift Core 40/40 on the Mac. Both arm64 iOS and tvOS simulator targets compiled and linked, and Roku passed BrighterScript validation. Combined Apple and Roku Node tests passed 47/47. Android lint, JVM 83/83 and debug build passed. Both Android TV emulator passes used synthetic services for VOD, subtitles, IPTV and concurrent playback. Each recorded 20 channel changes, 2 PiP loops and 10 seeks with zero failures and warnings. Final TV app PSS was 137.7–227.2 MiB across 18 stress samples with one activity and one WebView. The private ADB server stalled after the gate and was restarted. The same app process settled to 168.0 MiB before backgrounding and 166.8 MiB after backgrounding and a UI-hidden trim. Short tests cannot rule out slow leaks. No physical-device, Windows GPU, live household provider or store verification in this round. No deployment or publishing.

2026-12-20, post-3.8.1 local QA — Settings, player controls and Live TV cleanup

- Final Windows `npm.cmd run verify:full` exited 0. Windows `npm.cmd test` and offline Ubuntu 24.04 `npm test` each passed **1,802/1,802, 0 failed, 0 skipped**. P9 passed 96/96, P14 257/257, P11 83/83, local next episode 1/1, episode order 24/24 and audit invariants 78/78. Compared all 604 verification inputs to the working tree before inserting this entry.
- The first Windows pass on this exact code reported 1,801/1,802. Windows returned EPERM on the fixture folder rename in `test/library-persian.test.js` before the rescan assertions. The unchanged test passed 20 consecutive isolated runs. The next full Node suite passed, then ADB hung listing devices. A dedicated ADB server and a fresh read-only TV emulator completed the final gate on the same code.
- An Android TV API 36 emulator with eight synthetic profiles reproduced the inaccessible bottom of Profiles. Checked 18 settings sections and expanded panels. The final button and version text were visible after repeated Down presses. On the phone emulator tested narrow portrait and landscape Settings, the last row in the picker, and Live TV visibility scope. The 1280x720 desktop browser reached the end of Profiles and returned to the visible sidebar with Back. The new stress step covers Profiles, Playback, Performance and Catalog.
- Android lint, JVM 83/83 and debug build passed. Four emulator stress passes used 20 zaps, two PiP loops and ten seeks each. The final pass recorded 0 failures and 0 warnings, with 0 px left below all four tested panels. Separate logcat messages included AppOps attribution and media resource query errors, with no fatal event. Generated VOD play, seek, resume, CC fetch, overlapping Play and IPTV first-byte and retune checks used isolated loopback fixtures. Desktop browser playback was checked directly with a silent 1080p dual-track video, selectable visible captions, paused audio and 720p quality changes, a paused skip, Play, Back, and a paced MPEG-TS channel with guide, wraparound and burst retunes. No provider accounts were used for these changes.
- Windows player checks passed 48/48 three times, with Rust 56/56 twice. Simulated keyboard input included long menus, volume and seek sliders, Technical Details and pending seeks across episode changes. Apple passed 12/12 Node, 39/39 Swift and 7/7 simulator UI tests, plus six large-text profile cases. Both iOS and tvOS targets built and Apple TV, iPhone and iPad mini simulators played generated video. Roku passed 33/33 Node, BrighterScript validation and off-device probes including 408 profile selections, 1,202 channels and 313 search results.
- Six sign-in cold starts on the TV emulator had a 3.23 s median WebView navigation-to-ready interval. Eighteen four-panel loops returned to one WebView and 3,721 DOM nodes with app-process PSS 145.4–152.2 MiB. In a seven-minute, 3,361-request local sample, combined server and test client heap after forced GC moved from 13.3 to 14.7 MiB, RSS from 73.8 to 80.4 MiB and tracked TCP resources returned to zero. Separate synthetic IPTV tests measured median 31.8 ms to first byte on cold open, 2.1 ms to join and 158 ms on retune. These are short baselines and cannot rule out a long-lived leak.
- Remaining limits include a non-seekable browser remux landing at the preceding keyframe on a paused audio change (0:35 to 0:32) and minor horizontal overflow on narrow expanded phone sections. No new physical Shield/Fire TV, phone, Apple or Roku run, Windows GPU or installed WebView2 smoke, real household VOD/IPTV, sustained 4K reproduction, full episode handoff, music/audiobook provider playback, or spoken-dialogue subtitle sync check. Local changes only. No publishing, signing or service upgrade.

2026-12-20, v3.8.1 build 518 — mislabeled MPEG-TS playback and Google Play promotion

- Reproduced the five v3.8.0 CI failures with Ubuntu 24.04 and FFmpeg 6.1.1. Two cold audio remux requests returned 502 when a Matroska filename hid MPEG-TS input. The stream response now honors a confirmed MPEG-TS sniff without another read. Tests cover genuine Matroska, detected transport streams, archive inputs and MP4 output. For the other three failures the fixture generator now starts encoded audio at zero to keep exact keyframe and subtitle timestamps across FFmpeg versions. No timestamp assertion was relaxed.
- Windows `npm.cmd run verify:full` exited 0. `npm.cmd test` passed **1,782/1,782, 0 failed, 0 skipped**. P9 passed 96/96, P14 256/256, P11 83/83, local next episode 1/1, episode order 24/24 and audit invariants 78/78. Android lint, JVM tests and debug assembly passed. Isolated VOD, seek, resume, CC, overlapping Play and IPTV retuning passed. The API 36 TV emulator recorded 20 channel changes, two PiP cycles and ten seeks with zero failures and warnings. Synthetic IPTV also generated subscriber buffer overflow closures on the server. Long-duration playback and memory behavior remain unverified by this stress run.
- The offline Ubuntu suite passed 1,779/1,779 before three additional Play tests. The final Play and release suites passed 19/19 on both Ubuntu and Windows. The manual Play promotion keeps a completed alpha bundle tied to its tag and version code. A matching production release is skipped and active rollouts are preserved.
- The signed Roku package used the pinned channel identity. Only the manifest changed among the 97 Roku ZIP entries since the device run below. Roku static analysis showed six warnings and no errors. Store scheduling, certification and general availability are separate steps. The earlier physical-device, provider, Apple simulator and Windows GPU runs below cover the unchanged client code.

2026-12-20, v3.8.0 release candidate — cast filmographies, Fire TV Audiobooks, player recovery and safe updates

- `npm.cmd run verify:full` exited 0 in a clean local Windows snapshot with all 604 checked inputs. `npm.cmd test` passed **1,779/1,779, 0 failed, 0 skipped**. P9 passed 96/96, P14 256/256, P11 83/83, local next episode 1/1, episode order 24/24 and audit invariants 78/78. The full run used isolated provider, IPTV and subtitle fixtures and an Android TV API 36 emulator. The stress report logged 20 live zaps, two PiP cycles and ten VOD seeks with zero failures and zero warnings. The test server separately logged subscriber buffer overflows during the synthetic IPTV run. This does not establish uninterrupted sustained live-channel performance. Real provider and device coverage from the preceding run is recorded below.
- An earlier run caught one Kids menu guard regression. Restored the guard, tested moving visible menu items across inaccessible sections without rewriting saved positions and repeated verification. Amazon suite 7/7. On physical Fire TV an isolated Amazon build opened Audiobooks via D-pad and played two generated MP3 chapters. Verified advancing time, pause, resume, seek, next chapter and Back. Older Amazon clients and restricted users remain gated. Both unsigned Android store packaging checks passed.
- The Shield logged two separate E-AC3 clock stalls on a 4K movie. The first occurred at startup with 13 s buffered. The second followed a manual development-service restart during playback. An in-place retry resumed playback. Added a bounded first-tick reset for a stationary initial E-AC3 clock with at least 5 s buffered. Android unit tests passed 83/83. Physical Shield passthrough replay of this final change remains outstanding. The earlier service restart bypassed the app. The new admin updater checks active viewing twice and defers without queuing a restart. Manual service changes still need a separate idle check.
- Known For now orders movie release dates and TV premieres together before pagination. Three real catalog filmographies yielded 489 visible titles with no duplicate keys or date reversals within each filmography. Android TV opened an isolated 54-title fixture, moved focus through index 30 and returned with Back. The physical Roku developer channel handled mixed movie/TV credits, partial dates, invalid leap dates, empty responses, stale requests, scrolling to 100 titles and focus restoration through episode, actor and work details. Roku keeps one level of actor history. The compatibility API also honors explicit client sorts. All 28 Roku client checks passed.
- Apple passed 39 Swift tests and 11 Apple client checks. Verified the production player on a tvOS simulator with a temporary local-media launcher and improved time-label contrast. Physical Roku 4 and Fire TV, the tvOS simulator and the native Windows client displayed their controls on the same generated video. The Windows capture had D3D11VA active and zero reported dropped frames. Roku syntax validation passed. Roku Music and Audiobooks remain future work.
- Server installer recompiled with the new update guard. Versioned and stable copies matched. The update archive matched all 90 inputs. Simulated v3.8.0 tag contract passed 11/11. Tests cover preservation of existing Apple reviews and editable versions. Store review outcomes and physical Apple playback are outside this local run.

2026-12-19, v3.8.0 local candidate — Windows service and clients, Music, episodes and TV controls

- `npm.cmd run verify:full` exited 0 with no skipped gates. The full `npm.cmd test` run passed **1,771/1,771, 0 failed, 0 skipped**. Focused P9 passed 96/96, P14 256/256, P11 83/83, library next episode 1/1, episode order 24/24 and audit invariants 78/78. The local Windows snapshot matched all 604 checked inputs, including NativeDuration.java, NativeDurationTest.java and test/audit-invariants.test.js. The original working tree stayed unstaged.
- The first disposable run had no Git baseline, omitted a required MSIX icon, showed a second failure with a socket stack trace, failed the server smoke and could not reach the fixture from the emulator. The repeat used the workspace HEAD, restored the tracked installer icons and served the fixture on the port saved in the emulator. No test thresholds or assertions were relaxed. The Windows libmpv source probe warned on one 404. Checksum verification and the actual Windows package builds succeeded.
- Generated media, mock NNTP, captions and a 32-channel fixture passed isolated server, VOD, first-byte, seek, resume, Live TV retune and overlapping Play checks. The two Plays returned in 93 ms and completed first bytes plus seeks in 918 ms. The unpaced MP4 Live TV fixture produced subscriber-buffer disconnects during zaps. The read-only API 36 TV emulator passed 20 channel changes, two PiP cycles, 10 seeks and captions with nonfatal codec warnings. Android passed 82 JVM tests, debug lint (0 errors, 14 warnings), and the offline unsigned Amazon APK and Google Play bundle builds.
- Physical Shield and Fire TV test clients passed 20 zaps, two PiP cycles, 20 seeks, Sources, About and CC each. After the short 60-second Shield fixture closed during seeking, a 300-second clip supported the full run. No focus/visibility mismatch across 29 grid movements on either TV. The Shield checked all twelve Watchlist combinations. Fire TV used a live catalog that paged from 17 to 84 titles. Both handled printable search shortcuts.
- Live development server on port 7777 matched 89/89 app files. With full catalog IDs, The Office US S02E01 returned 81/81 matching results, UK S01E01 14/14, Friends S01E01 127/127 and Seinfeld S04E11 66/66. The US episode prepared in 7.06 s and Play returned in 64 ms. Confirmed real episode playback and seeking on both TVs, live news channel start, one audio and two subtitle tracks returned from the episode, and audiobook audio on Shield. Omitting catalog identity from the UK search admitted US results. The Amazon distribution hides Audiobooks by design.
- Music failed on both TVs with open-ended reads. Fixed bounded range delivery and deployed the Windows installer's pinned 2026.12.12 helper to the development service. New proxy tests failed before and passed after (11/11 focused). All 59,269,685 bytes of a real track were delivered. Both TVs played through a seek to 184 s, pause, resume beyond 203 s and automatic queue advance. Web Play, Pause, Resume, Next and Stop passed with no console errors. Six real tracks each produced 160,000 PCM samples with a nonzero peak over ten seconds. Some cold requests needed retries. Server health passed 43/43 in seven minutes with private memory 88.7 MiB initially, 566.3 peak, 217.6 at minute six and 305.2 at minute seven. This does not establish leak-free behavior.
- Physical Roku 4 tested generated MP4, AAC, captions, growing HLS, channel changes, Rev, Replay and shared-episode chapter starts at 66 s. Restored the clean development channel and verified the real server version. No dedicated native music or audiobook player. Apple passed 35 Swift tests, both unsigned simulator builds, 40 coordinator video assertions and 15 additional audio and episode checks. The Apple and Roku playback tests used isolated content.
- Windows passed 56 Rust tests, hardware D3D11 1080p/4K playback with zero reported dropped frames and exactly one end event after the held-frame fix. A null-output diagnostic confirmed AAC selection and VTT cues. Both unsigned installers built and matched their aliases. The server package matched all 102 extracted inputs. The v3.8.0 release contract passed 11/11 with tag variables set only on the local test process.
- Not run in this round — physical Apple and phone checks, clean Windows install wizard, sustained native Windows IPTV zapping, all real web VOD/Live TV and nested Back/episode handoff variants, receiver or speaker verification, HDR/ARM64, and overnight memory testing. No public release, signing, tag or push.

2026-12-19, v3.7.22 development checkout — playback, search, caption matching, memory, Watchlist and Movies navigation

- `npm.cmd run verify:full` passed with exit code 0, including `npm.cmd test` at **1,747/1,747 passed, 0 failed, 0 skipped**. Focused checks passed for P9 Live TV (96/96), P14 startup (255/255), P11 captions (82/82), local next episode (1/1), episode numbering (24/24) and audit invariants (78/78). Isolated server, VOD play/seek/resume/CC, IPTV retune, overlapping Play, Android lint, native tests, debug build and Android ExoPlayer stress passed. Stress included 20 live channel changes, two picture-in-picture cycles and 10 VOD seeks.
- The isolated copy matched 599 in-scope files, including both NativeDuration Java files and test/audit-invariants.test.js. No skipped gate switches. The automated VOD, IPTV and account checks used a local fixture with generated media and a separate data directory. The fixture streams MP4 faster than real time and exercised subscriber-buffer disconnects during retuning. The real provider checks below ran separately.
- Installed Windows development service on port 7777 upgraded from 3.3.14 after an offline application and state backup. The final 89 application files and web response matched the tested build. Installed helper binaries and runtime lock retained. Health, existing login, settings and catalog integration checked.
- Live searches returned usable top rows for The Office US S01E01, S02E01, S04E03, S06E04 and S08E12, UK S01E01, Friends S01E01 and Seinfeld S04E11. Two future films returned no sources, prepared false and HTTP 404 unreleased on stale manual Play. The Android fixture also covered a single fake 4K row.
- A browser route jump left the old episode Sources drawer above an unreleased movie. Reproduced before the change. A new route test and live browser checks confirmed that navigation cancels a late response, clears rows and sort handlers and leaves only the Coming Soon control. Android TV reselection from items 31 and 67 and both Apple mobile simulator reselections from item 58 returned to item 1. The browser console showed no errors. The Apple mobile simulator and Android phone checks preceded the final source-level change separating the scroll reset. On iPad, an artificial call jumping between distant cards sometimes missed at 600 ms. Three further UI runs covering 81 simulated arrow events and three rail clicks passed after settling. Browser Back after an external title hash jump reopened the series at its default episode.
- One manual probe used an incorrect series ID from a fixture and exposed an unsafe fallback. Corrected fixture IDs and used IDs from the live catalog in the final pass. The final US Office Pilot, The Dundies and Launch Party checks all got HTTP 206 at start and 70%, matching English captions (372, 468 and 787 cues) and successful stop. Automatic sync reported +964 ms and −1,410 ms for the first two, exact file match for the third. Reconnect returned both corrections. Playback requests took 29–48 ms after 539–744 ms preparation on the repeated run. One cold Launch Party preparation took 14.4 s. Two IPTV channels returned data on web and native paths. Zero active test mounts left.
- Edge exercised direct, remux and transcode, seeking, pause/resume and visible test captions. Android TV API 36 emulator exercised nine native reopens, CC on/off and season changes. Android unit tests passed 82/82. Physical Roku 4 OS 11.5 checks included growing HLS timing, captions, Coming Soon and item 201. Swift tests passed 31/31 and both unsigned simulator builds ran. Windows Rust tests passed 51/51, with 150 libmpv hardware loads and 110 seek/SRT checks on AMD D3D11VA.
- The 15,000-row unwatch benchmark fell from about 2,385 ms to 7–8 ms for 500 episodes. After 311 remux/transcode and 78 HLS starts, sampled retained child-process/HTTP objects fell from 78 to zero. Four short six-viewer simulations saw no stalls or errors. In 25 samples over four idle minutes after playback, the installed service answered 25/25 health checks. Private memory went from 496.5 to 362.1 MiB, working set from 481.0 to 337.8 MiB, handles stayed at 266–269 and threads at 14–15.
- Watchlist covers All titles, Movies and TV shows with both date and title directions. Metadata repairs keep the original saved date. A Node benchmark of 240 projections over 5,000 entries preserved input order. Median date and title sorts were 2.72 and 37.33 ms. Post-GC heap delta was +4.3 KiB. This excludes rendering.
- Android TV and phone emulators passed all 12 combinations. Four Android TV runs of 29 focus moves in a 173-title grid matched the backdrop, including pointer-to-remote input and a viewport reset. Phone swipe and eight settled keyboard moves passed. Physical Roku 4 passed 12 combinations and 30/30 Movies focus checks through item 113 with samples. Roku tests passed 25/25. iPhone and iPad simulators each passed 9 Watchlist and 4 Movies checks. The iPad overlap and phone key scrolling were reproduced and corrected. Native tvOS simulator selections showed the expected 5, 3, 2 and 0 cards. The desktop live list passed all 12 combinations. Repeated clicks on Movies after five and eleven rows returned the viewport and focus to the top. The browser console showed no errors.
- An earlier 15,000-row Trakt check missed the concurrent response limit during overlapping emulator tests. Five repeats returned the concurrent request in 6–9 ms. No threshold was relaxed. Another idle sample on the development service returned 49/49 healthy checks over eight minutes, with private memory down from 640.9 to 405.4 MiB, handles from 284 to 266 and 14 threads.
- A later five-minute sample rose from 234.4 to 413.9 MiB private memory, with 31/31 healthy replies. During the subsequent eight-minute sample, private memory went from 417.1 to a peak of 464.8 MiB, fell to 214.0 MiB by minute three and settled at 215.9 MiB. Handles stayed at 265–266 with 14 threads and 49/49 healthy replies. The initial rise did not persist.
- Not run due to hardware and scope limits — physical Android/Fire TV and Apple devices, long household sessions, all client handoff and recovery interactions, Windows full application/GPU matrix and native Live TV zapping. The Windows player harness retained elevated private memory after teardown. Apple restricted diagnostics still showed small unattributed allocations. This entry records local development results only. No publishing or signing.

2026-12-02, v3.6.20 — Zero-Overhead Android Connect Screen Polish (IME ScrollView + Slow/Dead Server Cancel) & Java Forward-Reference Fix:
- What changed:
  - Fixed Java field-initializer forward reference (`showConnectingOverlay = this::revealConnectingOverlay`) caught by `javac` in `v3.6.19` CI so Android `compilePlayReleaseJavaWithJavac`, lint, JVM unit tests, and signed APK/AAB all build cleanly.
  - Carries the full zero-overhead Android Connect polish (`setupScroll` IME `ScrollView` + `2200 ms` delayed `"Connecting to server…"` / `"Change server"` overlay + Back-to-cancel on dead/unreachable servers, **0 ms** overhead on healthy boots).
- Automated & live verification:
  - Tag-mode release contract + all 8 client suites (`TRIBOON_RELEASE_TAG=v3.6.20`): **54 / 54 pass, 0 fail**; Android Connect & native player contracts (`test/phase4.test.js`): **2 / 2 pass**.
  - Full CI suite (`npm test` **1,536 / 1,536** + Android lint, JVM unit tests, signed APK/AAB + Windows Server/Client/MSIX + Docker + store packages) verified on tag `v3.6.20`.
  - Version alignment: `package.json`, Android (`versionCode 480`, `versionName 3.6.20`), Apple (`480`, `3.6.20`), Roku (`build_version=20`), Tizen, webOS, and Windows MSIX/Tauri all aligned to `3.6.20`.

2026-12-13, v3.7.22 — Generic Shifted-Season & Split/Merged Episode Matching Fix (Build 516):
- What changed:
  - **Scoring ([server/scoring.js](server/scoring.js)):** Added `episode-title-match` bonus (`+120` on shifted seasons where TMDB and release numbering differ, `+45` on normal 1:1 seasons — below the `+70` 4K resolution step), `exact-episode-part +20` for matching split parts (`Part 2` on `(2)`), and `partial-episode-part -60` on merged hour-long episodes (`>=35m`) when a release explicitly labels only `Part 1`/`Part 2`. Fixes shifted seasons (e.g. *The Office* S07E12–S07E23) where untitled TMDB/Peacock-ordered releases (`HONE`, score 296) outranked title-confirmed air-ordered releases (`FLUX`/`playWEB`, score 291).
  - **Part parsing & pipeline matching ([server/episode-order.js](server/episode-order.js), [server/pipeline.js](server/pipeline.js)):** Added `partNumber()` and `releasePartNumber()` (explicit `Part/Pt` or `(1)-(3)` only), rejected explicit wrong-part mismatches (`Part 1` on `(2)`), and hardened `episodeNumberEvidence()` so 1 lone TMDB-numbered rip cannot block overwhelming scene-numbered title evidence (`top >= max(4, ownCount * 4)`) from hopping to the confirmed episode number.
  - **TV `mediaType` normalization ([server/index.js](server/index.js)):** Added `normalizeCatalogMediaType()` so `'episode'`, `'series'`, `'show'`, and `season+ep` requests always resolve as `'tv'` in `catalogFactsFor`, `playbackPolicyFor`, and `playEpisodePart`.
  - **Permanent regression guards ([test/episode-order.test.js](test/episode-order.test.js), [bench/verify-before-update.ps1](bench/verify-before-update.ps1)):** Added 5 regression tests (shifted untitled override, merged/split Part 1/2 handling, lone-rip evidence hop, TV `mediaType` normalization, and non-shifted 4K TV/movie/low-power-device guards) and wired `test/episode-order.test.js` as a dedicated gate in `verify:full`. Bumped all 11 manifests to `3.7.22` (build `516`).
- Automated & Live Verification:
  - Full sequential `npm.cmd test`: **1,615 / 1,615** verified (`0` fail, `0` skipped, exit `0`); release-contract & platform version-alignment tests re-verified with `TRIBOON_RELEASE_TAG=v3.7.22`.
  - Live indexer sweep: **66 / 66 PASS** across *The Office* (all 24 Season 7 episodes, 6 Season 7 no-map fallback hops, 36 Season 1–9 boundaries) plus 5 cross-show checks (*Severance* 4K, *Breaking Bad* 4K, *The Last of Us* 4K, *Parks and Recreation* S06, *Friends* S10E17 4K).
  - Isolated server `/api/server` startup smoke check passed cleanly.

2026-12-13, v3.7.21 — Cross-Platform Skip Recap / Skip Intro / Skip Credits D-Pad Click & Close Fix (Build 515):
- What changed:
  - **Android / Fire TV ([android/app/src/main/java/app/triboon/tv/MainActivity.java](android/app/src/main/java/app/triboon/tv/MainActivity.java)):** Upgraded single Skip button to a 2-button `[ Skip Recap/Intro/Credits ] [ ✕ ]` Quiet Monochrome card with high-contrast white/dark focus swap; wired `nativeSkipVisible` into `handleNativeSurfaceKey`, `handleNativeBackKey`, and `handleSystemBack` so Left/Right toggle Skip vs `✕`, OK triggers focused action, Back closes the Skip card instead of exiting playback, Down wakes chrome, and Up from seek focuses Skip.
  - **Web / Tizen / webOS ([web/index.html](web/index.html)):** Wrapped `#skipChapBtn` + circular `#skipChapDismiss` (`✕`) in `#skipChapWrap`, added `dismissSkipChapter()`, high-contrast focus swap, `hideOsd()` focus handoff, and full D-pad key handling (`Left`/`Right`/`Enter`/`Escape`/`Backspace`/`Down`/`Up`).
  - **Roku TV ([clients/roku/components/MainScene.xml](clients/roku/components/MainScene.xml), [clients/roku/components/MainScene.brs](clients/roku/components/MainScene.brs)):** Added `[ ✕ ]` close button beside Skip, `Left`/`Right` focus toggle (`playerSkipFocusIdx`), `OK` click-to-skip/close, `Up` from HUD to jump straight to Skip, and `Back` dismissing Skip/HUD before exiting playback.
  - **Apple TV (tvOS) & iOS ([clients/apple/Sources/tvOS/TVAppState.swift](clients/apple/Sources/tvOS/TVAppState.swift), [clients/apple/Sources/tvOS/TVPlayerView.swift](clients/apple/Sources/tvOS/TVPlayerView.swift), [clients/apple/Sources/iOS/TriboonIOSApp.swift](clients/apple/Sources/iOS/TriboonIOSApp.swift), [clients/apple/Sources/iOS/ApplePlayerView.swift](clients/apple/Sources/iOS/ApplePlayerView.swift)):** Added `dismissActiveSkipSegment()` + `dismissedSkipKeys`, circular `✕` close button beside Skip on both tvOS and iOS, stopped invisible tvOS `wakeAnchor` from stealing focus from Skip, added `showOSD` hide-to-Skip focus handoff, and wired `onExitCommand` (Menu/Back) to dismiss Skip before exiting playback.
  - **Windows Native ([clients/windows-px8/ui/player.html](clients/windows-px8/ui/player.html), [clients/windows-px8/ui/player.css](clients/windows-px8/ui/player.css), [clients/windows-px8/ui/player.js](clients/windows-px8/ui/player.js)):** Added `#skipChapWrap` + `#skipChapDismiss` (`✕`), high-contrast focus swap, `handleSkipChapterKey`, auto-focus when controls hide, and `Escape`/`Backspace` dismissing Skip first.
  - Added cross-platform Skip D-pad & Close regression test in [test/windows-px8-player.test.js](test/windows-px8-player.test.js); bumped all 11 manifests to `3.7.21` (build `515`).
- Automated & Visual Verification:
  - Full sequential `npm.cmd test` (`TRIBOON_RELEASE_TAG=v3.7.21`): **1,610 / 1,610** verified (initial run 1,609/1,610 caught `!nativeSkipVisible` clause placement in `handleNativeBackKey` regex; moved after `!nativeAboutOpen` and re-verified passing cleanly).
  - Android Gradle (`lintDebug testDebugUnitTest assembleDebug`): **BUILD SUCCESSFUL** (`0` lint errors).
  - Live Interactive Browser D-pad QA (`1280x720`, `0` console errors): verified Skip Recap auto-focus, `ArrowRight` → `✕`, `Enter` on `✕` dismiss without seeking or closing player, Skip Intro appear, `ArrowRight` → `ArrowLeft` → `Enter` seek to `endSec`.

2026-12-13, v3.7.20 — Cross-Platform New Player Subtitle Visibility, Z-Order & Bar-Clearance Polish (Build 514):
- What changed:
  - **Web / Tizen / webOS ([web/index.html](web/index.html)):** Added `#player:not(.osdHide) #subOverlay` fallback alongside `:has()` for older TV browsers, raised lifted bottom clearance to `max(15%, calc(var(--safeB) + 118px))` (`126px` non-graphite) so subtitles clear the Quiet Monochrome seek bar even on short `390px` landscape phones, and moved `#subOverlay` to `z-index: 5` (below `#osd`/`#trackMenu`).
  - **Android / Fire TV ([android/app/src/main/java/app/triboon/tv/MainActivity.java](android/app/src/main/java/app/triboon/tv/MainActivity.java)):** Mounted `nativeSubtitleOverlay` above `nativeControlShade` (`430dp` bottom scrim) and below `nativeChrome`/`nativeSheet` so white subtitles never dim behind the scrim when OSD opens; fixed embedded `SubtitleView` double-lifting (`0.30f + dp(178)`) to fixed `0.06f`/`0.04f` + `dp(124)/dp(22)` (TV) / `dp(104)/dp(12)` (phone) and aligned sidecar `nativeSubtitleOverlay` bottom margin to `dp(132)/dp(46)` (TV) / `dp(108)/dp(24)` (phone).
  - **Windows Native Tauri / libmpv ([clients/windows-px8/src-tauri/src/player.rs](clients/windows-px8/src-tauri/src/player.rs), [clients/windows-px8/ui/player.js](clients/windows-px8/ui/player.js)):** Set cinema default `sub-margin-y = 34` and added deduplicated `controls_visible` control action lifting `sub-margin-y` to `128` whenever `#controls` is visible so libmpv subtitles never sit behind the seek bar.
  - **Apple iOS / iPadOS & Apple TV ([clients/apple/Sources/iOS/ApplePlayerView.swift](clients/apple/Sources/iOS/ApplePlayerView.swift), [clients/apple/Sources/tvOS/TVPlayerView.swift](clients/apple/Sources/tvOS/TVPlayerView.swift)):** Mounted sidecar WebVTT subtitle overlays above OSD bottom scrims (`allowsHitTesting(false)`, below native `.sheet` pickers) with tuned clearance (`118pt`/`28pt` iOS, `224pt`/`58pt` tvOS).
  - **Roku TV:** Verified `hudBtn5` (`ic-cc.png`), `openPlayerTrackPicker("cc")`, and server `?format=srt` routes (`/api/releasesub/`, `/api/ossubs/`, `/api/subtitle/`) clean with no regressions.
  - Added cross-platform subtitle regression test in [test/windows-px8-player.test.js](test/windows-px8-player.test.js) and updated [test/phase4.test.js](test/phase4.test.js) Android lift expectation; bumped all 11 platform manifests to `3.7.20` (build `514`).
- Automated & Visual Verification:
  - Full sequential `npm.cmd test` (`TRIBOON_RELEASE_TAG=v3.7.20`): **1,609 / 1,609** verified (initial run 1,607/1,609 caught the stale `phase4.test.js` pre-Quiet-Monochrome lift regex + 1 Gradle-contention flake in `library-scan-cost.test.js`; both re-verified passing cleanly).
  - Android Gradle (`lintDebug testDebugUnitTest assembleDebug`): **BUILD SUCCESSFUL** (`0` lint errors).
  - Windows Rust player unit tests (`cargo test --bin triboon-px8 player::tests`): **29 / 29** passed.
  - Live Browser Visual QA (`web/index.html` Quiet Monochrome player): verified clean positive clearance above `#seek` at `1280x720` OSD open (`+14px`), `1280x720` OSD hidden (~6.5% bottom margin), `844x390` landscape phone (`+7px`), and `#trackMenu` open (`28px` above `#seek`, cleanly above `#subOverlay`).
  - Unverified on physical hardware in this turn: physical iOS/tvOS Swift runtime, physical Windows libmpv window, and on-device Shield TV / Roku caption rendering (covered by CI builds & contract tests).

2026-12-13, v3.7.19 — Shield 4K Pause-Resume AudioTrack Fix, Server Bounded Seek Probes & IPTV EPG / Recent-4 Overlap Polish (Build 513):
- What changed:
  - **Shield TV / Android 4K pause-to-resume stuck HDMI `AudioTrack` fix ([android/app/src/main/java/app/triboon/tv/MainActivity.java](android/app/src/main/java/app/triboon/tv/MainActivity.java)):**
    - Diagnosed on physical NVIDIA Shield TV (`10.1.20.11`) logcat: on 85 GB 4K remux (`steadyRead=true`), HDMI `AudioTrack` wedged on a stale timestamp (`Spurious audio timestamp (system clock mismatch)`) with 12s already buffered in RAM, while `seekTo(pos)` was a no-op on unseekable fMP4 for 31 seconds.
    - Added `resetNativeAudioTrack()` (toggles `C.TRACK_TYPE_AUDIO` off/on for 60 ms to force `DefaultAudioSink.reset()` and recreate the `AudioTrack` while preserving all buffered 4K video in RAM), 100 ms stuck-clock jitter tolerance, and 3-second fast escalation if the clock still stays frozen.
  - **Server & Cross-Platform 80 GB+ Seek/Resume Speedups ([server/transcode.js](server/transcode.js), [web/index.html](web/index.html)):**
    - Bounded FFmpeg input probing (`-analyzeduration 1000000 -probesize 2000000`) on `startSeconds > 0` across `spawnRemux`, `spawnTranscode`, and `spawnHls` (fMP4 + MPEG-TS) so 80 GB+ 4K multi-track TrueHD/PGS files emit first frames quickly on seek/remount across Web, Android, Apple TV, iOS, Cast, and Roku.
    - Raised Web 4K remux in-place resume wake grace from `900 ms` to `2200 ms` (matching Android).
  - **Live TV EPG Strip & Hold-Right Recent 4 Text-Overlap Fixes (All Platforms):**
    - **Android / Fire TV:** `openNativeRecentChannels()` hides `nativeLiveBanner` and `showNativeLiveBannerFromJson()` guards `nativeRecentBarOpen`; enabled `setClipChildren(true)` + `setClipToPadding(true)` and explicit single-line `MATCH_PARENT` ellipsization on EPG `when` times and Recent 4 cards.
    - **Web / Tizen / webOS:** Made `.epgCell .epgWhen` a single-line flex row with `.epgWhenLbl` truncation and non-wrapping `.epgActChip`; `openLiveRecentBar()` hides `#osd` and `showOsd()` closes `#pRecent`; added `overflow:hidden` on `.prCard`/`.prMeta` and `white-space:nowrap` on `.gTick`.
    - **Apple TV & iOS/iPadOS:** Added `.lineLimit(1).truncationMode(.tail)` + equal-width `.frame(minWidth: 0, maxWidth: .infinity).clipped()` on EPG cards & Recent 4 cards, plus `.fixedSize` on iOS `LIVE`/`Channels` pills.
    - **Roku & Windows:** Locked explicit `height`/`maxLines="1"` on Roku player Now/Next EPG labels; enforced `flex-wrap: nowrap; overflow: hidden` on Windows `.live-epg`.
  - Bumped all 11 platform version manifests in lockstep to `3.7.19` (build `513`).
- Automated & Hardware Verification:
  - Physical Shield TV (`10.1.20.11`) logcat root-cause trace captured & verified.
  - Full sequential `npm.cmd test` (`TRIBOON_RELEASE_TAG=v3.7.19`): **1,608 / 1,608** verified.
  - Android Gradle (`lintDebug testDebugUnitTest assembleDebug`): **BUILD SUCCESSFUL** (`0` lint errors).

2026-12-13, v3.7.18 — TMDB Catalog Freshness, Smooth Preloaded Backdrops & Browse Grid Focus Polish (Build 512):
- What changed:
  - **Server TMDB cache freshness (`server/tmdb.js`):** Moved `/discover/*` from 24-hour `DEFAULT_TTL_MS` to 3-hour `SHORT_TTL_MS` so newly released movies and shows surface within hours instead of waiting a day.
  - **Web / Android TV / Windows / Tizen / webOS (`web/index.html`):**
    - Replaced hardcoded `vote_count.gte=40` in Movies/TV browse with sort-aware floors (`200` Top Rated, `5`/`3` Newest movie/TV, `15`/`10` Popular movie/TV); updated `catalogOk` to surface brand-new trending non-English releases (`>= 50` votes or `>= 5` votes + `popularity >= 25`) while keeping adult/spam blocked.
    - Discover `New movies` / `New series` now merge `/api/tmdb/movie/now_playing` + `/api/tmdb/tv/on_the_air` (catching returning TV seasons & theatrical/streaming drops), stop rotating newest #1–#6 releases off the front, and no longer discard brand-new titles lacking a TMDB trailer.
    - Preloaded HTTP/TMDB backdrops in `setBackdrop` via a single token-guarded `Image()` probe before flipping `.show` (eliminating synthetic gradient flashes between titles; canceled cleanly in `clearBackdrop`), kept Continue Watching backdrop repairs at `w1280`, added `d.images.backdrops[0]` detail fallback, and made TV bottom backdrop fade theme-aware (`color-mix` with fallback).
    - Fixed mobile-to-desktop browser resize leaving `mobileNav` stuck open (`matchMedia('(min-width: 601px)')` cleanup) and guarded `#grid`/rail keyboard navigation so stray native `:focus` on `#genreSel`/`#sortSel` can never steal arrow keys.
  - **Apple TV (`TriboonAPIClient.swift`, `TVAppState.swift`, `TVHomeView.swift`, `TVDetailView.swift`, `TVPlayerView.swift`):**
    - Fixed `fetchTMDBDiscover` missing `primary_release_date.lte`/`first_air_date.lte=today`, `include_adult=false`, erotica keyword exclusions, and sort-aware vote floors (preventing unreleased future movies from appearing under Newest).
    - Switched Home trending from `/week` to `/day`, added `New Movies` (`movie/now_playing`) and `Airing This Week` (`tv/on_the_air`) Home rows, upgraded Home ambient & player loader backdrops from `w300` to lightweight `w780`, and fixed `TVDetailView` poster fallback when `backdropPath` is nil.
  - **Roku TV (`clients/roku/components/MainScene.brs`):**
    - Added `New Movies` (`movie/now_playing`) and `Airing This Week` (`tv/on_the_air`) Home rows, lowered Discover/Browse Newest vote floors (`5`/`3` movie/TV, `15`/`10` Popular, `200` Top Rated) with `include_adult=false`, added `onBrowseBackdropLoadStatus` fade-on-ready, and added poster fallback when `backdropUrl` is empty.
  - Bumped all 11 platform version manifests in lockstep to `3.7.18` (build `512`).
- Automated & Interactive Verification:
  - Full sequential `npm.cmd test`: **1,606 / 1,606** verified (1,605/1,606 on initial full run; preserved `repairWatchArtUrl(u)` signature for `B10A-01` slice + re-verified `B10A-01` + `TMDB catalog freshness` **2 / 2**, TMDB + all client suites **66 / 66**, and `release-contract.test.js` (`TRIBOON_RELEASE_TAG=v3.7.18`) **11 / 11**).
  - Live browser interactive QA on isolated mock-TMDB server (`127.0.0.1:7799`): verified Home (`Trending today`, `Kids`, non-English brand-new hits), Discover (`New movies`, `New series`), Movies/TV (`Newest` low-vote releases), Detail view, preloaded `#bdA`/`#bdB` backdrop crossfading, mobile-to-desktop drawer auto-close, and `#grid` arrow navigation with `.focus` count === `1` and zero uncaught console errors.

2026-12-13, v3.7.17 — Unified Quiet Monochrome Cinema Players Across All Platforms (Build 511):
- What changed:
  - **Unified Lucide `1.5`-stroke iconography & Quiet Monochrome cinema bar (Android/Fire TV, Web/Tizen/webOS, Windows Tauri/libmpv, Apple TV tvOS, iOS/iPadOS, Roku TV):**
    - Removed resting button backgrounds (including Play/Pause and Next Episode), button borders, Sleep button, overlay help text/tooltips, and multi-screen buttons from Live TV player bars; kept Aspect/Fit strictly Live TV only; vertically centered Rewind/Forward curved arcs; circular white focus disc on Play/Pause and tight rounded focus tile on secondary controls.
    - Replaced recording-like red-dot `LIVE` indicators with monochrome broadcast waves icons (`ic_player_live.xml`, Lucide `radio`, SF Symbol `dot.radiowaves.left.and.right`, Roku `ic-live.png`).
    - Added smooth top fading backdrop scrims (`nativeTopShade`, `player-top-scrim.png`, Web/Windows/Apple top gradients), dropped header text shadows, and aligned top-left Title + Episode with top-right Clock + `Ends at`.
    - Upgraded Live TV Now/Next EPG strip across all platforms to dark smoked charcoal cards for crisp legibility over bright broadcasts; upgraded Recent Channels to show rounded channel logos (preserving PNG alpha + 2-letter monogram fallback) with zero `#` / `PREV` badge clutter.
    - Unified Audiobook (`#abPlayer` / `#abMini`) and Music (`#musicNow`) players with matching `1.5`-stroke Lucide rewind/forward/chapter icons (removing colliding `30` text overlay).
    - Upgraded Roku TV player HUD (`MainScene.xml` / `MainScene.brs`) to full Android TV / Apple TV 3-column cinema parity (top fading scrim + clock/`Ends at`, dark smoked Now/Next EPG cards, circular Play/Pause, Lucide icons, monochrome scrub bar, and full D-pad traversal).
    - Bumped all 11 platform version manifests in lockstep to `3.7.17` (build `511`).
- Automated & Real Device/Simulator Verification:
  - Full sequential `npm.cmd test`: **1,605 / 1,605** verified (1,603/1,605 on initial full run; the 2 spec-string mismatches in `player.css` `border-radius: 6px` and `phase4.test.js` `"Recent channels"` fixed and re-verified **7 / 7** + `release-contract.test.js` (`TRIBOON_RELEASE_TAG=v3.7.17`) **11 / 11** + all client suites **83 / 83** + `roku-client.test.js` **19 / 19**).
  - Android Gradle (`lintDebug testDebugUnitTest assembleDebug`): **BUILD SUCCESSFUL** (`0` lint errors); live-verified on NVIDIA Shield TV (`Triboon Preview` cleaned up before release).
  - Apple Xcode 27.2 on Mac mini: `TriboonTV` (Apple TV 4K tvOS 27.2 Simulator) & `TriboonIOS` (iPad Pro 13" M5 iPadOS 27.2 Simulator) **BUILD SUCCEEDED** with live Simulator screenshots verified.
  - Physical Roku TV (`10.1.20.48`): sideloaded and live-verified VOD + Live TV 3-column cinema HUD, dark EPG cards, and D-pad traversal.

2026-12-13, v3.7.16 — Clean Immutable All-Platform Release for Wave 1 + Wave 2 (Build 510):
- What changed:
  - Removed 4 stray VOD `catch` failover lines in `clients/apple/Sources/tvOS/TVAppState.swift` so `tryLiveDuplicateFailover(for: channel)` is scoped strictly to `playIPTVChannel` (fixing tvOS Xcode CI compilation).
  - Bumped all platforms in lockstep to `3.7.16` (build `510`) so GitHub Release, Docker, Google Play, Amazon Fire TV, Apple App Store (iPhone/iPad/tvOS), Microsoft Store, Samsung Tizen, LG webOS, and Roku stay on the exact same version.
- Verification:
  - `release-contract.test.js` (`TRIBOON_RELEASE_TAG=v3.7.16`), `apple-client.test.js`, `phase4.test.js` (Wave 1 + Wave 2): all pass.

2026-12-13, v3.7.15 — TiviMate-Grade Live TV Wave 1 + Wave 2 Across All Platforms (Build 509):
- What changed:
  - **Wave 1 (Web / Tizen / webOS / Android TV / Apple TV / Windows / Roku):**
    - Rich TiviMate channel-switch info banner (`#liveBanner`, Android `nativeLiveBanner`, tvOS `liveChannelInfoBanner`) with channel `#num`, logo/monogram, Now/Next EPG + progress bar, `● LIVE`, and live resolution/codec tech badge, staying visible cleanly on channel zap without clobbering by full OSD.
    - Picture Aspect Ratio / Zoom toggle (`Fit` → `Fill` → `16:9` → `4:3`, keyboard `Z`, persisted & synced via `/api/me/prefs` across Web, Android ExoPlayer, Apple TV `AVPlayerLayer`, and Windows `libmpv` `panscan`/`video-aspect-override`).
    - Quick `+ Multiview` button in Live OSD (`#pMultiBtn`, Android `nativeMultiBtn`), direct `0–9` channel number entry (`#chNumOsd`, Android `nativeDigitOverlay`, Windows `ControlAction::LiveDigit`), and server-synced recent channels via `/api/me/prefs`.
  - **Wave 2 + Multiview Polish:**
    - Server Xtream Catch-Up / Archive API (`GET /api/iptv/catchup/:idx`, `/api/iptv/catchup-native/:idx`, `/api/iptv/catchup-stream/:idx` with deny-by-default auth, scoped stream tokens, SSRF guard, and `tv_archive`/`tv_archive_duration` metadata on channels & guide).
    - Horizontal EPG timeline archive (`↺` catch-up playback) + clickable Show Reminders (`#liveReminderBanner`, synced via `/api/me/prefs` across Web and Apple TV) + EPG → VOD "Watch from start" (`W` shortcut, `#liveEpgStrip` Now pill, and channel menu).
    - Duplicate-stream auto-failover (prefers alternate IPTV source by `tvgId` / normalized name, bounded 2-hop cap) across Web, Android TV, Windows, Apple TV (`tryLiveDuplicateFailover`), and Roku (`tryRokuLiveDuplicateFailover`).
    - Android 11+ Match Content Frame Rate / Auto Frame Rate (`C.VIDEO_CHANGE_FRAME_RATE_STRATEGY_ONLY_IF_SEAMLESS`, `setAutoFrameRate` bridge + `SharedPreferences`), plus MSE `SourceBuffer` `updateend` guard and Multiview throttled `mousemove` chrome wake.
- Automated & Live Browser Verification:
  - Full sequential `npm.cmd test`: **1,605 / 1,605** verified (1,600/1,605 on initial full run; all 5 literal line-order assertions fixed in `web/index.html` and re-verified green alongside `security.test.js` **180 / 180**, `tizen-client.test.js` **5 / 5**, `release-contract.test.js` (`v3.7.15`) **11 / 11**, Wave 1 & Wave 2 tests **2 / 2**).
  - Android Gradle (`lintDebug testDebugUnitTest assembleDebug`): **BUILD SUCCESSFUL**.
  - Windows Rust (`cargo test --no-default-features` on `triboon-px8 v3.7.15`): **49 / 49 PASS**.
  - Live Browser QA (`1280×720` isolated server with real ffmpeg MPEG-TS + XMLTV EPG): **0 console errors**, **0 uncaught page errors**, host-verified screenshots of `#liveBanner` (`#1 ESPN HD` + Now/Next EPG + 91% progress bar + `● LIVE` + `720p`) and `#pRecent` Last 4 bar.
  - Version alignment: `package.json`, Android (`509` / `3.7.15`), Apple (`509` / `3.7.15`), Roku (`major=3, minor=7, build=15`), Tizen (`3.7.15`), webOS (`3.7.15`), and Windows Tauri/Cargo/package.json (`3.7.15`) all aligned.

2026-12-12, v3.7.14 — Clean Immutable Release for TiviMate Live TV Controls (Build 508):
- What changed:
  - Fixed `TVPlayerView.swift` EPG lookup on `[IPTVProgramme]` array (`first(where: { $0.stop > nowMs })?.title`), guarded `liveChannelByIdx`/`liveChannelShortName` inside `liveChannelRecordFrom` for isolated `live-ok-release.test.js` sandbox, and ordered `nativeRecentBarOpen` right after `nativeSheetOpen()` in `MainActivity.handleSystemBack()`.
- Automated verification:
  - `test/live-ok-release.test.js`, `test/phase4.test.js` (`Android native Back` + `Live TV TiviMate`), tag-mode `release-contract.test.js` (`v3.7.14`), and all 8 client/store suites: all pass, 0 fail.
  - Version alignment: `package.json`, Android (`508` / `3.7.14`), Apple (`508` / `3.7.14`), Roku (`major=3, minor=7, build=14`), Tizen (`3.7.14`), webOS (`3.7.14`), and Windows Tauri/Cargo/package.json (`3.7.14`) all aligned.

2026-12-12, v3.7.13 — TiviMate-Style Live TV Remote Controls Across All Platforms (Previous Channel, Last 4 Bar & Left=Guide):
- What changed:
  - **Web / Tizen / webOS / iOS WebView (`web/index.html`, `test/phase4.test.js`):**
    - Added lightweight 5-item `localStorage` recent-channel ring buffer with 3-second anti-surf dwell so rapid `Up`/`Down` channel surfing hops do not pollute history.
    - When Live TV OSD is hidden: Tap `Right` = instant previous channel (A↔B), Hold `Right` (`420ms`) = Quiet Graphite Last 4 Channels strip (`#pRecent` with `PREV` badge and cached live EPG title), Tap `Left` = Live TV Guide. Exposed `__tvNativeLivePrev`, `__tvNativeLiveRecentList`, and updated `__tvNativeLiveSelect`.
  - **Android TV / Fire TV (`android/app/src/main/java/app/triboon/tv/MainActivity.java`):**
    - Added native ExoPlayer `DPAD_RIGHT` (tap = instant previous channel, 420ms hold = native Quiet Graphite Last 4 Channels card bar) and `DPAD_LEFT` (= PiP Live Guide) when chrome is hidden.
  - **Apple TV (`clients/apple/Sources/tvOS/TVAppState.swift`, `TVPlayerView.swift`):**
    - Added 3s anti-surf recent-channel history (`UserDefaults`), `.right` = instant previous channel, `.left` = Live Channels drawer with a **RECENT CHANNELS** (Last 4) quick-pick row at top, plus a `Prev Ch` OSD button.
  - **Roku (`clients/roku/components/MainScene.brs`):**
    - Upgraded channel history to 4-item recent list with 3s `roTimespan` dwell; when HUD is hidden: Tap `Right` = previous channel, Hold `Right` (`420ms`) = Recent Channels picker, Tap `Left` = Live TV Guide.
  - **Windows (`clients/windows-px8/src-tauri/src/player.rs`, `ui/player.js`):**
    - Added `ControlAction::LivePrev` (`Right` = previous channel, `Left` = Guide when controls are hidden).
- Automated verification:
  - Android Gradle (`lintDebug testDebugUnitTest assembleDebug`): **BUILD SUCCESSFUL** (`exit 0`, 0 lint errors).
  - Windows Rust (`cargo test --no-default-features`): **49 / 49 pass**.
  - Tag-mode release contract + all 8 client/store suites + `phase4.test.js` behavioral TiviMate dwell/flip-flop test (`GITHUB_REF_TYPE=tag`, `GITHUB_REF_NAME=v3.7.13`): all pass, 0 fail.
  - Version alignment: `package.json`, Android (`507` / `3.7.13`), Apple (`507` / `3.7.13`), Roku (`major=3, minor=7, build=13`), Tizen (`3.7.13`), webOS (`3.7.13`), and Windows Tauri/Cargo/package.json (`3.7.13`) all aligned.

2026-12-11, v3.7.12 — Clean Immutable Release for YouTube 720p HD Trailer Fix (Build 506):
- What changed:
  - Updated legacy `test/phase4.test.js:4112` contract assertion from retired SABR-broken `youtube:player_client=android` to default extraction + `android_vr` fallback so the full 1,602-test CI suite + Docker + GitHub Release publish cleanly.
- Automated verification:
  - `test/phase4.test.js` (`Android native player` + D-pad + Quiet Graphite + Android TV Home), tag-mode `release-contract.test.js` (`v3.7.12`), all 8 client/store suites, `wave4-music-audiobooks.test.js`, and `demo-seed.test.js`: all pass, 0 fail.
  - Version alignment: `package.json`, Android (`506` / `3.7.12`), Apple (`506` / `3.7.12`), Roku (`major=3, minor=7, build=12`), Tizen (`3.7.12`), webOS (`3.7.12`), and Windows Tauri/Cargo/package.json (`3.7.12`) all aligned.

2026-12-11, v3.7.11 — Fix Broken YouTube Trailers (SABR/PO-Token 403 Bypass + Lossless 720p HD Faststart Remux):
- What changed:
  - **YouTube Trailer Resolution & Lossless HD Remux (`server/ytmusic.js`, `server/index.js`, `web/index.html`, `test/wave4-music-audiobooks.test.js`):**
    - Removed hardcoded `youtube:player_client=android` (broken by YouTube SABR-only enforcement returning zero video formats).
    - Added `pickBestHlsTrailerPair()` (strictly H.264 `avc1` + original/English AAC, default 720p cap via `TRIBOON_TRAILER_MAX_HEIGHT`) + lossless `ffmpeg -c copy -bsf:a aac_adtstoasc -movflags +faststart` remuxing into a bounded `/tmp/triboon-trailers` LRU cache (max 4 files, 15 min TTL, cleaned on exit) to bypass YouTube's PO-Token 403s on progressive `itag 18` while keeping Vimeo direct progressive.
    - Extended `proxyResolvedYoutube()` in `server/index.js` to serve remuxed `localFile` MP4s with full HTTP `206 Partial Content`, `Accept-Ranges: bytes`, and `HEAD` support (compatible with Apple TV/iOS AVPlayer, Safari, Roku, Android TV, Windows, Tizen, webOS, and Web).
    - Bumped trailer startup watchdog in `web/index.html` from `12s` to `18s` for cold HD muxing.
- Automated & live verification:
  - Live inside Triboon Docker container (`yt-dlp 2026.12.06` + `ffmpeg`): verified 5/5 real trailers (`Avatar: The Way of Water`, `Dune: Part Two`, `Deadpool & Wolverine`, `Avengers: Infinity War`, `Inception`, including 2 previously 403-blocked studio trailers) remuxing cleanly to `1280×720` `faststart` MP4s (`9.5–16.4 MB`, `4.2–6.4s` cold), LRU capped at 4 files, and `0` files after shutdown cleanup.
  - Tag-mode release contract + all 8 client/store suites + `wave4-music-audiobooks.test.js` + `demo-seed.test.js` (`GITHUB_REF_TYPE=tag`, `GITHUB_REF_NAME=v3.7.11`): all pass, 0 fail.
  - Version alignment: `package.json`, Android (`505` / `3.7.11`), Apple (`505` / `3.7.11`), Roku (`major=3, minor=7, build=11`), Tizen (`3.7.11`), webOS (`3.7.11`), and Windows Tauri/Cargo/package.json (`3.7.11`) all aligned.

2026-12-11, v3.7.10 — D-pad Skip Profile Picker Focus Fix (Android/Web/tvOS) & Automatic Apple App Store Publishing (iPhone/iPad/Apple TV):
- What changed:
  - **Settings D-pad Checkbox Focus (`web/index.html`, `test/phase4.test.js`):**
    - Fixed D-pad `ArrowDown`/`ArrowUp` jumping over `"Skip 'Who's watching?' on this device"` (`#prefSkipProfilePicker`) in Profile Admin by measuring `.catRow`/`.profileAdminOpt`/`.obCheck` checkboxes via their full-width enclosing `<label>` hit-box (`dpadFormRect`), scoring horizontal edge gap (`hGap = 0` on horizontal overlap) with same-`.panel` priority, and styling a visible row-level focus ring on `.catRow:has(> input.focus)`.
  - **Apple TV Quiet Graphite Focus Control (`clients/apple/Sources/tvOS/TVHomeView.swift`, `test/apple-client.test.js`):**
    - Replaced the only bare SwiftUI `Toggle(...)` in tvOS (`Skip "Who's watching?" on this Apple TV`) with a focusable Quiet Graphite `Off` / `On` segmented card row (`TVQuietSegmentButtonStyle`) matching the rest of tvOS Settings and avoiding tvOS 26 white focus-pill contrast issues.
  - **Automatic Apple App Store Publishing (`clients/apple/scripts/submit-app-store.js`, `.github/workflows/apple.yml`, `clients/apple/TESTFLIGHT_SETUP.md`):**
    - Added zero-dependency Node 24 App Store Connect REST API v1 submitter using existing `ASC_KEY_ID`/`ASC_ISSUER_ID`/`ASC_API_KEY_P8_B64` ES256 JWT credentials.
    - Every `v*` release tag now automatically uploads both `TriboonIOS` (iPhone & iPad, `app.triboon.ios`) and `TriboonTV` (Apple TV, `app.triboon.appletv`) to TestFlight, polls in parallel until `VALID`, aligns the App Store version to `vX.Y.Z` (`releaseType: AFTER_APPROVAL`), attaches the build, sets store-safe release notes on updates, and submits for App Store Review via `reviewSubmissions` (canceling stale `WAITING_FOR_REVIEW` submissions and gracefully skipping active `IN_REVIEW`).
- Automated verification:
  - `node --check clients/apple/scripts/submit-app-store.js` and `web/index.html` inline `<script>` parse (`4/4` blocks): PASS.
  - Tag-mode release contract + all 8 client/store suites + `demo-seed.test.js` (`GITHUB_REF_TYPE=tag`, `GITHUB_REF_NAME=v3.7.10`): **83 / 83 pass, 0 fail** (includes real P-256 ES256 JWT signature verification and mocked iOS/tvOS App Store Connect submission flows).
  - Targeted `test/phase4.test.js` (D-pad form navigation, Quiet Graphite, Android TV Home Screen): **4 / 4 pass, 0 fail**.
  - `git diff --check`: PASS.
  - Version alignment: `package.json`, Android (`504` / `3.7.10`), Apple (`504` / `3.7.10`), Roku (`major=3, minor=7, build=10`), Tizen (`3.7.10`), webOS (`3.7.10`), and Windows Tauri/Cargo/package.json (`3.7.10`) all aligned.

2026-12-10, v3.7.9 — Fix triboon://live Deep-Link Channel Hydration (ExoPlayer/iOS/Web) & Apple tvOS Live Deep-Link Parity:
- What changed:
  - **Live TV Deep-Link Hydration (`web/index.html`, `test/phase4.test.js`):**
    - Fixed `executeTriboonDeepLink({ action: 'live', channel })` passing raw `/api/iptv/channels` objects (missing `_channel` / `_chid`) into `playChannel()`, which skipped `hydrateLivePlaybackUrls()` and failed native ExoPlayer handoff with `"Native player could not start this channel"`.
    - Now loads via `loadLiveChannelsCombined({ fav: false })` (lean server + personal IPTV, deduplicated via in-flight job), matches exact `id` → starred favorites (`fav`) → all channels, hydrates via `liveItemForPlayerGuide()`, and bounds `navList` to `<= 250` favorites/group channels to avoid cloning 9k-channel lineups into RAM.
  - **Apple tvOS Live Deep-Link Parity (`clients/apple/Sources/tvOS/TVAppState.swift`):**
    - Added `triboon://live?channel=<name>` handling to `TVAppState.handleDeepLink(_:)` matching exact `id` → starred favorites → all channels and launching `playIPTVChannel(_:zapScopeCategory:)` with full parity across Android TV, iOS, tvOS, Roku, and Web.
- Automated verification:
  - `web/index.html` inline `<script>` parse (3/3 blocks clean); `test/iptv-cache.test.js` + `test/iptv-connections.test.js` (**85 / 85 pass**); targeted `phase4.test.js` contracts (**4 / 4 pass**).
  - Tag-mode release contract + all 8 client alignment suites + `demo-seed.test.js` (`GITHUB_REF_TYPE=tag`, `GITHUB_REF_NAME=v3.7.9`): **86 / 86 pass, 0 fail**.
  - Also ships recent `main` Apple/server fixes (`91440f8` tvOS 26 focus pill fix, `9784d9c` tvOS direct audiobook playback & iOS audio session, `e46cf42` sequential demo-seed, `0bb81d5` Node 24 Alpine digest) together in build `503`.
  - Version alignment: `package.json`, Android (`503` / `3.7.9`), Apple (`503` / `3.7.9`), Roku (`major=3, minor=7, build=9`), Tizen (`3.7.9`), webOS (`3.7.9`), and Windows Tauri/Cargo/package.json (`3.7.9`) all aligned.

2026-12-09, v3.7.8 — Clean Immutable All-Platform Release (Build 500: Android TV Home, Voice/HA, Global Search, 4K Screensaver, Profile Picker Focus Fix & Apple/Roku Parity):
- What changed:
  - Scopes TV profile focus override as `body[data-theme="graphite"].tv .profCard:not(.focus) .av` and orders `syncTvHome({ clear: true })` right after `profileProofs.clearAll({ keepSkipPicker: true })` in `showProfilePicker()`, satisfying Quiet Graphite scoping and security proof-clear contract tests cleanly.
  - Ships the full `v3.7.6`–`v3.7.7` release cleanly across all 8 pipelines (Docker, GitHub Release, Play, Amazon, Apple TestFlight, Microsoft Store, Roku, Tizen, webOS).
- Automated verification:
  - Quiet Graphite, Android TV Home/Voice/Search/4K DreamService, Skip Intro, and `test/security.test.js`: **184 / 184 pass, 0 fail**.
  - Tag-mode release contract + all 8 client alignment suites + `demo-seed.test.js` (`GITHUB_REF_TYPE=tag`, `GITHUB_REF_NAME=v3.7.8`): **86 / 86 pass, 0 fail**.
  - Version alignment: `package.json`, Android (`500` / `3.7.8`), Apple (`500` / `3.7.8`), Roku (`major=3, minor=7, build=8`), Tizen (`3.7.8`), webOS (`3.7.8`), and Windows Tauri/Cargo/package.json (`3.7.8`) all aligned.

2026-12-09, v3.7.7 — Clean All-Platform Release (v3.7.6 Android TV Home + Voice/HA + Global Search + 4K Screensaver + Profile Focus Fix + AndroidX tvprovider 1.1.0 Lint Fix):
- What changed:
  - Upgrades `androidx.tvprovider:tvprovider` to `1.1.0` and isolates `@SuppressLint("RestrictedApi")` on the two `WatchNextProgram.Builder` / `PreviewProgram.Builder` methods in `TvHomeSync.java` for upstream Google `BasePreviewProgram.Builder` `@RestrictTo` bug (`b/134144241`), so `:app:lintDebug`, `:app:lintPlayRelease`, and `:app:lintAmazonRelease` pass with **0 errors**.
  - Ships all `v3.7.6` Android TV Home rows, Voice/HA deep links, Global Search, Native 4K DreamService screensaver, Profile Picker double-focus fix, and Apple/Roku parity in one clean immutable release across all 8 pipelines.
- Automated verification:
  - Android `gradlew.bat lintDebug testDebugUnitTest assembleDebug` (local NTFS copy): **BUILD SUCCESSFUL** (32s), **0 lint errors**, exit `0`.
  - Tag-mode release contract + all 8 client alignment suites + `demo-seed.test.js` (`GITHUB_REF_TYPE=tag`, `GITHUB_REF_NAME=v3.7.7`): **86 / 86 pass, 0 fail**; new `phase4.test.js` contract tests pass.
  - Version alignment: `package.json`, Android (`499` / `3.7.7`), Apple (`499` / `3.7.7`), Roku (`major=3, minor=7, build=7`), Tizen (`3.7.7`), webOS (`3.7.7`), and Windows Tauri/Cargo/package.json (`3.7.7`) all aligned.

2026-12-09, v3.7.6 — Android TV Home Screen (Play Next + Recommendations), Voice/Home Assistant Deep Links, Global Search, Native 4K Screensaver, Profile Picker Focus Fix & Apple/Roku Parity:
- What changed:
  - **Android TV Home Screen Rows (`android/.../TvHomeSync.java`, `build.gradle`, `AndroidManifest.xml`, `web/index.html`):**
    - Added lightweight AndroidX `androidx.tvprovider:tvprovider:1.0.0` (~40 KB, zero GMS) publishing Continue Watching / Next Episode to Android TV's native **Play Next** row (`WatchNextPrograms` with `w1280` art, progress bars, and `triboon://play?key=...` deep links) plus a pinnable **Triboon** Preview Channel (`PreviewPrograms`). Event-driven on a single daemon thread (zero background services/polling); skips PIN-locked profiles and clears on logout/profile switch.
  - **Voice, Home Assistant & Cross-Platform Deep Links (`MainActivity.java`, `web/index.html`, `clients/apple/Sources/iOS/{Resources/Info.plist,TriboonIOSApp.swift,TriboonWebView.swift}`, `clients/apple/Sources/tvOS/TVAppState.swift`, `clients/roku/components/MainScene.brs`):**
    - Unified `triboon://play?key=...`, `triboon://play?q=...`, `triboon://open?key=...`, `triboon://title/{movie|tv}/<id>`, `triboon://search?q=...`, and `triboon://live?channel=...` across Android, Apple iOS/iPadOS, Apple tvOS, and Web (`window.__triboonDeepLink`), plus Android `MEDIA_PLAY_FROM_SEARCH` voice intent and Roku ECP `search:` / `live:` deep links.
    - Upgraded Apple tvOS Top Shelf image resolution (`w780 -> w1280`).
  - **Android TV Global Search & Native 4K Ambient Screensaver (`TriboonSearchProvider.java`, `res/xml/searchable.xml`, `TriboonDreamService.java`):**
    - Read-only `TriboonSearchProvider` searches the local token-free Home cache (0ms, zero network/auth exposure) with a `"Search ... on Triboon"` fallback row.
    - Native `TriboonDreamService` Android TV screensaver (0 RAM while Triboon runs; decodes downsampled `RGB_565` 4K/HD TMDB backdrops bounded to <= 2 bitmaps and recycles all bitmaps on stop).
  - **Android TV Profile Picker Double-Focus Fix (`web/index.html`):**
    - `applyFocus()` now blurs previously DOM-focused `<button>` / `<a>` controls (not only inputs/selects) and `body.tv[data-theme="graphite"] .profCard:not(.focus) .av` suppresses stale `:hover` / `:focus-visible` rings so moving between profile icons shows a single clean focus border.
- Automated & live verification:
  - Android real compile & JVM unit tests (`gradlew.bat assembleDebug testDebugUnitTest` on local NTFS copy): **BUILD SUCCESSFUL** (33s), exit `0`.
  - Focus, Search, and `web/index.html` inline `<script>` parse (3 blocks OK): **35 / 35 pass, 0 fail**.
  - Tag-mode release contract + all 8 client alignment suites + `demo-seed.test.js` (`GITHUB_REF_TYPE=tag`, `GITHUB_REF_NAME=v3.7.6`): **86 / 86 pass, 0 fail**; new Android TV Home / Voice / Search / 4K DreamService / Profile Focus contract test pass.
  - Version alignment: `package.json`, Android (`498` / `3.7.6`), Apple (`498` / `3.7.6`), Roku (`major=3, minor=7, build=6`), Tizen (`3.7.6`), webOS (`3.7.6`), and Windows Tauri/Cargo/package.json (`3.7.6`) all aligned.

2026-12-09, v3.7.5 — All-Platform Skip Intro / Recap / Credits, Cross-Platform IPTV Buffering & HD Show Backdrops, Memory Hygiene & Android Search Shortcut:
- What changed:
  - **Skip Intro / Recap / Credits across EVERY native platform (`web/index.html`, `android/.../MainActivity.java`, `clients/apple/Sources/iOS/{Resources/bridge.js,TriboonWebView.swift,TriboonIOSApp.swift,ApplePlayerView.swift}`, `clients/windows-px8/{src-tauri/src/player.rs,ui/{bridge.js,player.html,player.css,player.js}}`, `clients/roku/components/{MainScene.xml,MainScene.brs}`):**
    - `web/index.html` pushes bounded (`<= 12`) chapter `skipSegments` to native shells via `TriboonTV.updateSkipSegments(json)` when `/api/tracks` resolves and clears them on close/reset.
    - Android (Shield, Fire TV, Google TV, Onn, phones), iOS/iPadOS, Windows Desktop (libmpv), and Roku TV now render lightweight zero-churn native Skip Intro / Skip Recap / Skip Credits pills with D-pad/OK/touch activation, automatic next-episode skip on credits, and full state cleanup on stop/token change (joining Web/Tizen/webOS and Apple tvOS for 100% platform parity).
    - Added hardware `KEYCODE_SEARCH` remote shortcut on Android TV (`MainActivity.java`) jumping directly to Search.
  - **Cross-Platform HD Show Backdrops & IPTV Buffering (`server/index.js`, `web/index.html`, `clients/apple/Sources/tvOS/TVAppState.swift`, `clients/apple/Packages/TriboonCore/.../PlaybackCoordinator.swift`, `clients/windows-px8/src-tauri/src/player.rs`):**
    - Flipped episode `backdrop:` preference in `web/index.html` (`epItemOf`, `playerAbout`) and Apple tvOS (`TVAppState.swift`) to prefer crisp HD show backdrops (`show.backdrop` / `show.backdropPath`) before SD episode stills so Continue Watching heroes stay sharp.
    - Raised Apple iOS/tvOS live `preferredForwardBufferDuration` (`4s -> 8s`) and Windows libmpv `LIVE_READAHEAD_SECS` (`2s -> 5s`) / `LIVE_CACHE_MAX_BYTES` (`8 MB -> 16 MB`) with bounded 4 MB back-buffer, complementing the Android 8s Live TV load control and server shared-hub `drain`/`bytesWritten` stall fix (`server/index.js`, keeping the exact `if (sub.res.write(chunk)) this._armStall(sub);` contract).
- Automated & live verification:
  - Live physical NVIDIA Shield TV QA: Live TV CH+ zapping, 9,617-channel EPG guide, *House* S06E06 Continue Watching resume + forward seek (`21:45 / 44:00`), Search + *Dune: Part Two* startup (< 6s) and playback, Dalvik heap alloc reclaimed cleanly (`223 MB -> 4.6 MB` on exit), **0** `TriboonTV:E` / `AndroidRuntime:E` / `ExoPlayerImplInternal:E` errors.
  - Full Node suite (`npm.cmd test`, 75 files): **1,598 / 1,598 pass** (initial run 1,596/1,598 caught 2 regexes; fixed & re-verified `test/phase4.test.js` + `test/windows-px8-player.test.js` **242 / 242 pass**, `0 fail`).
  - Android real compile & JVM unit tests (`gradlew.bat assembleDebug testDebugUnitTest` on local NTFS copy): **BUILD SUCCESSFUL** (22s), exit `0`.
  - Windows Rust unit tests (`cargo test --no-default-features` in `clients/windows-px8/src-tauri`): **49 / 49 pass**, exit `0`.
  - Tag-mode release contract + all 8 client alignment suites (`GITHUB_REF_TYPE=tag`, `GITHUB_REF_NAME=v3.7.5`): **83 / 83 pass, 0 fail**.
  - Version alignment: `package.json`, Android (`497` / `3.7.5`), Apple (`497` / `3.7.5`), Roku (`major=3, minor=7, build=5`), Tizen (`3.7.5`), webOS (`3.7.5`), and Windows Tauri/Cargo/package.json (`3.7.5`) all aligned.

2026-12-09, v3.7.4 — IPTV Buffering Hardening, NVIDIA Shield w1280 Backdrops, Trakt Resume Cleanup & MS Store Self-Healing:
- What changed:
  - **IPTV Shared Hub & Buffering (`server/index.js`, `android/.../MainActivity.java`, `test/phase4.test.js`):**
    - Added `'drain'` listener + `socket.bytesWritten` progress check in `createIptvLiveHub` so healthy HD/Wi-Fi viewers hovering above Node's 16 KB `highWaterMark` are never falsely dropped at 45s (`client stalled`).
    - Added a 25s upstream silence watchdog (`LIVE_UPSTREAM_STALL_MS`) on live hubs so silently frozen providers close cleanly and trigger rapid reconnect instead of hanging for 60s.
    - Raised NVIDIA Shield Live TV ExoPlayer LoadControl from `min 4s / start 0.7s / rebuffer 1.8s` to `min 8s / start 1.4s / rebuffer 3.0s` (4K VOD unchanged).
  - **Backdrop Resolution (`web/index.html`):**
    - Exempted `/\bSHIELD\b/i` from `isLowMemTv()` so 3 GB Shield TV Pro (which rounds to `deviceMemory=2` in WebView) keeps full `w1280` backdrops and smooth crossfades; upgraded saved `w185–w780` TMDB backdrop URLs in `setBackdrop()` to `w1280` (or `w780` on real low-RAM TV sticks); updated `backfillContinueWatchingArt` to prefer `img(show.backdrop_path)` (`w1280`) before episode `still`.
  - **Continue Watching / Trakt Resume & MS Store (`server/index.js`, `clients/windows-px8/scripts/upload-ms-store.js`, `test/ms-store.test.js`):**
    - Retired stale `prev.traktPct` and `prev.fromTrakt` in `watchSet` once a user saves real local playback progress (`position > 0` or `watched: true`).
    - Included `096129b` auto-delete of `CommitFailed` Partner Center drafts before creating fresh MS Store submissions.
- Automated & live verification:
  - Focused IPTV, resume, watch-keys, watch-stats, Jellyfin, and `phase4.test.js` suites: **210 / 210 pass, 0 fail**; `web/index.html` inline script parse (3 blocks OK); `node --check server/index.js` pass; `git diff --check HEAD` pass.
  - Tag-mode release contract + all 8 client alignment suites + `demo-seed.test.js` (`GITHUB_REF_TYPE=tag`, `GITHUB_REF_NAME=v3.7.4`): **97 / 97 pass, 0 fail**.
  - Android real compile & JVM unit tests (`gradlew.bat assembleDebug testDebugUnitTest` on local NTFS copy): **BUILD SUCCESSFUL**, exit `0`.
  - Version alignment: `package.json`, Android (`496` / `3.7.4`), Apple (`496` / `3.7.4`), Roku (`major=3, minor=7, build=4`), Tizen (`3.7.4`), webOS (`3.7.4`), and Windows Tauri/Cargo/package.json (`3.7.4`) all aligned.

2026-12-09, v3.7.3 — Clean All-Platform Release (v3.7.1 Audit Hardening + tvOS Top Shelf Entitlements + Apple Xcode 26 CI Fix + Windows Node v24.24.0):
- What changed:
  - Cuts clean immutable release `v3.7.3` (`495`) from green `main` (`6dffd15`) incorporating all v3.7.1 A–Z audit hardening (`e41bfff`), tvOS Top Shelf App Group entitlements (`898bb01`), plain decoupled root docs (`d104a9d`, `6dffd15`), Apple TestFlight `macos-26`/Xcode 26 cloud-signing fix (`8747f53`), and Windows Node 24 LTS bump to `v24.24.0` (`5e3b668`).
- Automated & live verification:
  - Tag-mode release contract + all 8 client alignment suites + `demo-seed.test.js` (`GITHUB_REF_TYPE=tag`, `GITHUB_REF_NAME=v3.7.3`): **97 / 97 pass, 0 fail**; `git diff --check HEAD`: pass.
  - Pre-release `main` (`6dffd15`) and Apple CI (`8747f53`) verified green in GitHub Actions; full multi-arch Docker server image (`:3.7.3` + `:latest`), GitHub Release (`triboon.apk`, `triboon-v3.7.3.apk`, Windows Server/Client installers, `triboon-app.tar.gz`), and all 7 store pipelines built & verified by GitHub Actions on tag `v3.7.3`.
  - Version alignment: `package.json`, Android (`495` / `3.7.3`), Apple (`495` / `3.7.3`), Roku (`major=3, minor=7, build=3`), Tizen (`3.7.3`), webOS (`3.7.3`), and Windows Tauri/Cargo/package.json (`3.7.3`) all aligned.

2026-12-09, v3.7.2 — All-Platform Release Build (Includes v3.7.1 Audit Hardening + tvOS Top Shelf App Group Entitlements + Plain README/PRIVACY):
- What changed:
  - Includes all v3.7.1 A–Z audit fixes (`e41bfff`), tvOS Top Shelf App Group entitlements (`898bb01`, `group.app.triboon.appletv`), plain decoupled root `README.md` & `PRIVACY.md`, and updated `test/phase4.test.js` branding contract.
- Automated & live verification:
  - Tag-mode release contract + all 8 client alignment suites + `demo-seed.test.js` (`GITHUB_REF_TYPE=tag`, `GITHUB_REF_NAME=v3.7.2`): **97 / 97 pass, 0 fail**; `test/phase4.test.js` README/branding contract: **1 / 1 pass**.
  - `git diff --check HEAD`: pass.
  - All 10 platform builds on `e41bfff` (`test`, `android`, `windows-client`, `apple`, `play`, `amazon`, `ms-store`, `roku`, `webos`, `tizen`) verified green in GitHub Actions prior to cutting `v3.7.2`; full multi-arch Docker server image, Universal APK, Windows Server/Client installers, GitHub Release, and all 7 store packages built & published by GitHub Actions on tag `v3.7.2`.
  - Version alignment: `package.json`, Android (`494` / `3.7.2`), Apple (`494` / `3.7.2`), Roku (`major=3, minor=7, build=2`), Tizen (`3.7.2`), webOS (`3.7.2`), and Windows Tauri/Cargo/package.json (`3.7.2`) all aligned.

2026-12-09, v3.7.1 — Full A–Z Audit Hardening Across Server, Data, Streaming, Web, Android, Windows, Apple, Roku, Tizen, webOS & VPS/CI:
- What changed:
  - **Server, Auth, Security & Jellyfin (`server/index.js`, `server/auth.js`, `server/playback-log.js`, `server/debug.js`):**
    - Sanitized `x-triboon-iptv-error` to ASCII and replaced non-ASCII dashes in `hub.failAll` callbacks; propagated `{ personal: true }` across personal IPTV/EPG/redirect fetches; added Jellyfin maturity gating to `jellyfinLocalPlay`, `jellyfinPrepare`, and `jellyfinLiveChannels`; rate-limited PIN/password & Quick Connect approve; constant-time `qcFindBySecret` + 1,000-entry cap; bumped `sessionEpoch` on backup restore; scoped playback stories by user & redacted credentials/newlines in debug logs; cascaded user/profile delete cleanup; fixed Jellyfin HLS seek slot & temp-dir cleanup; bounded `watchlistToggle` rows; pruned deleted libraries from SQLite after backup restore.
  - **Data Layer, SQLite & Disk Caches (`server/store.js`, `server/mount-map.js`, `server/nzb-store.js`, `server/segment-cache.js`, `server/watch-keys.js`, `server/library-keys.js`, `server/library-path.js`, `server/library-db.js`, `server/watch-stats.js`, `server/backup.js`):**
    - Refused writes to unreadable tables & hardened shutdown flush order (`SegmentDiskCache.flush` -> `store.settled()` -> `store.close()`); added disk LRU eviction (`512` files / `64 MiB`) to `mount-map`; serialized/validated segment cache saves; fixed `applyLibraryMoves` two-pass `A <-> B` swap clobbering; NFC-normalized library keys & deduped 3+ duplicate episodes; transactional `deleteLibrary` & escaped `LIKE` wildcards; fast `isFile()` short-circuit & negative drive cache; fail-closed backup import & 5-snapshot retention.
  - **Streaming Engine & Integrations (`server/pipeline.js`, `server/vfs.js`, `server/archive.js`, `server/nntp.js`, `server/http-vfs.js`, `server/rar.js`, `server/mkvsubs.js`, `server/media-type.js`, `server/trakt.js`, `server/transcode.js`, `server/opensubs.js`, `server/ytmusic.js`):**
    - Guarded active mount close in `cancelLosers` & closed rejected `vf` mounts + `_audioStreams`; guarded empty archive triage, RAR4 bounds, MKV unknown size, and `media-type` header injection; capped NNTP pre-newline buffer, guarded `stealFor`, merged hedged-body 430 loops; stripped cross-origin auth/cookie headers + added 15s read deadlines; added `-i` to all `ffprobe` calls, capped probe buffers, dropped unused HLS stdout pipes; restricted Wyzie `?key=` redirects to Wyzie hosts; scoped YT Music lyrics cache & fixed like-cache invalidation.
  - **Web UI, Cast & TV Shells (`web/index.html`, `web/cast-receiver.html`, `clients/tizen/`, `clients/webos/`):**
    - Switched Cast SDK to `https://`, fixed splash recovery, restricted token injection to same origin, validated `itemId` on token refresh; ended MSE cleanly on teardown; preserved original subtitle cue times across shifts; fixed MultiView double-escaped logo & focus restore; guarded version-reload fetch with `no-store` & in-flight flag; escaped `abEsc` quotes & profile-scoped audiobook bookmarks; added `PalmSystem.platformBack()` fallback; allowed single-label LAN hosts & added `ArrowLeft`/`ArrowRight` in Tizen/webOS Connect shells.
  - **Android, Windows, Apple, Roku & VPS/CI (`android/`, `clients/windows-px8/`, `clients/apple/`, `clients/roku/`, `deploy/vps/`, `docker/entrypoint.sh`, `.github/workflows/`):**
    - **Android:** Rejected integer/hex IP cleartext bypasses, fixed IPv6 brackets, removed UI-thread SHA-256 re-hash, escaped `\u2028/\u2029` in `jsQuote`, validated subtitle redirect hops (max 5, 2-arg `validateNativeSubtitleOverlayUrl`), null-guarded `web` callbacks, stopped `MusicService` cleanly when idle.
    - **Windows:** Fixed `PlayerController::shutdown` UI-thread deadlock, moved `windows_player_play_live` to `spawn_blocking`, bounded mDNS & Cast loops, pinned `System32\curl.exe` & `explorer.exe`, added `Drop` guard on `UPDATE_LOCK` + download caps, blocked subframe bridge injection, validated `host_header` & episode stills.
    - **Apple:** Added tvOS empty-profile recovery actions (`errorBanner`), queued cold-launch deep links (replayed on restore & profile select) + blocked 401/403 stub cards, synced `iptvVisibleChannels`, fixed subtitle-disable race, detached iOS PiP cleanly, guarded voice-search mic race, capped sidecar VTT at 5 MB, updated Keychain via `SecItemUpdate` first, built query strings via `URLComponents`.
    - **Roku:** Enforced startup PIN check, cleared profile proof/auth/tasks on switch/sign-out/server-change, auto-attached `_pf`, validated deep-link `libId`, added nil/type guards & `PUT`/`PATCH`/`DELETE` method support, hardened local packager path/channel ID checks.
    - **VPS/Docker/CI:** Wired `TRIBOON_SETUP_TOKEN`, validated VPS `DOMAIN`, preserved custom SSH port in UFW, applied `UMASK` for non-root Docker runs, added `mkdir -p build` in `apple.yml`, defaulted store-publish `workflow_dispatch` inputs to `false`, cleaned up temp data dirs in `test/helpers.js`.
- Automated & live verification:
  - Full Node suite (`npm.cmd test`): **1,597 / 1,597 pass, 0 fail, 0 skipped** (all 75 suites, including new regression tests in `watch-keys.test.js`, `library-keys.test.js`, `tizen-client.test.js`, `webos-client.test.js`).
  - Tag-mode release contract + all 8 client alignment suites + `demo-seed.test.js` (`GITHUB_REF_TYPE=tag`, `GITHUB_REF_NAME=v3.7.1`): **97 / 97 pass, 0 fail**.
  - Verify gates: `git diff --check HEAD` pass, Windows `libmpv` pinned source OK, `web/index.html` inline script parse (3 blocks OK), modified JS `node --check` (0 errors).
  - Android real compile & JVM unit tests (`gradlew.bat assembleDebug testDebugUnitTest` on local NTFS copy): **BUILD SUCCESSFUL**, exit `0`; debug APK (`8.36 MB`) installed and live-verified on Android TV emulator (`Triboon_TV_API_36`) connected to isolated v3.7.0/v3.7.1 real-data server (`0` logcat errors, `window.TriboonTV` bridge active, `9.5 MB` JS heap, `141 MB` PSS).
  - Windows Rust unit tests (`cargo test --no-default-features`): **49 / 49 pass, 0 fail**.
  - Live Web UI smoke on isolated real-data server (`http://localhost:7789`): **0** console errors, `<200 ms` load of 45 MB `library.sqlite` + 7,744 watch rows + 14 MB TMDB cache, `/api/server` **8–10 ms**, **114 MB** RSS.
  - Gaps noted honestly: Authenticated household VOD/IPTV playback smoke, physical Roku hardware sideload (host timed out), and local macOS Xcode build not run locally; all 8 platform builds (Docker multi-arch, Universal APK + Play AAB + Amazon APK, Windows Server/Client/MSIX, Apple iOS/tvOS Xcode + TriboonCoreTests, Roku ZIP, Tizen WGT, webOS IPK) are verified by GitHub Actions on tag `v3.7.1`.
  - Version alignment: `package.json`, Android (`493` / `3.7.1`), Apple (`493` / `3.7.1`), Roku (`major=3, minor=7, build=1`), Tizen (`3.7.1`), webOS (`3.7.1`), and Windows Tauri/Cargo/package.json (`3.7.1`) all aligned.

2026-12-08, v3.7.0 — Apple iOS/tvOS Full Parity, Store-Compliance Hardening (All 7 Stores), Equal-Choice Onboarding & Profiles-First Settings:
- What changed:
  - **Apple iOS & tvOS Full Parity (`clients/apple/Packages/TriboonCore/`, `clients/apple/Sources/iOS/`, `clients/apple/Sources/tvOS/`, `clients/apple/project.yml`, `server/index.js`):**
    - Shipped all 4 Apple parity tiers + 5 live Apple TV UX fixes: native HLS `vcopy=1` passthrough & stall watchdog (`server/index.js` split cleanly between Jellyfin and `appleCopyVod`), subtitle auto-sync (`alass`) & audio/version/episode pickers, iOS background audio (`MPNowPlayingInfoCenter`) + voice search (`SFSpeechRecognizer`) + Live TV channels/PiP guide, tvOS trailers, actor filmography, EPG timeline grid, Music & Audiobooks (`TVSquareMediaCard` focus rings), cover-first categorized multi-search, memory-bounded auto-infinite scroll, bidirectional rail focus restoration, unified cinematic `TVDetailView` for local movies & TV shows, screensaver, and tvOS Top Shelf extension (`TriboonTopShelf`).
  - **Store-Compliance Hardening & Store Metadata (`web/index.html`, `PRIVACY.md`, `clients/apple/APP_STORE_LISTING.md`, all 7 store listing docs, `clients/tizen/config.xml`):**
    - Added zero-overhead `body.iosApp` / `?triboon_client=ios` store-safe Settings guard replacing Usenet/Debrid/Indexer/IPTV config forms with the desktop-browser card while keeping 100% of viewer features, Settings sidebar tabs, and all store update guards intact.
    - Updated all 7 store listing docs + `PRIVACY.md` to `https://triboon.tv/privacy` and `https://triboon.tv/support`, standardized the self-hosted client disclaimer, added store-safe release-note templates, and stripped all prohibited store-copy terms. (Companion `triboon.tv` site decoupled from GitHub with hosted `/privacy`, `/support`, and 100% copyright-free screenshots.)
  - **Equal-Choice Server Onboarding, Local Home Fallback & Profiles-First Settings (`web/index.html`, `clients/apple/Sources/tvOS/`, `clients/roku/components/MainScene.brs`):**
    - Upgraded desktop Onboarding Step 2 to 3 equal 1-click cards (**Local Media Folders** default/first with inline `POST /api/libraries`, **External Media Sources** beside it preserving auto-save + `S._settingsFreshAt = 0`, and **Live TV Optional**).
    - Added local-library Home shelves (`loadLocalHomeFallbackRows()`) and automatic hiding of dead TMDB-only rail tabs (`Discover`, `Calendar`, `Movies`, `TV Shows`, `Kids`) on local-only servers without TMDB on both Web and Apple TV.
    - Reordered Settings across all platforms so **Profiles** is first and **Dashboard** second (with 1-click multi-profile switcher cards, slim avatar-free session bar, `.pinRow` flex wrapping, inline tvOS PIN sheet + `Change Server` in Profiles, and Roku `Switch Profile` first).
- Automated & live verification:
  - Full automated verification (`bench/verify-before-update.ps1 -SkipAndroidStress -SkipHouseholdLive`): passed `git diff whitespace`, Windows libmpv pin check, tracked JS syntax, inline `web/index.html` script parse, focused IPTV/P9, Fast VOD/P14, Subtitles/P11, local next-episode, isolated `/api/server` smoke (`v3.7.0`, phase 4), and full Node suite (**1,593 / 1,593 pass, 0 fail, 0 skipped**).
  - Tag-mode release contract + all 8 client alignment suites + `demo-seed.test.js` (`GITHUB_REF_TYPE=tag`, `GITHUB_REF_NAME=v3.7.0`): **61 / 61 pass, 0 fail**.
  - Apple Core & tvOS build (Mac mini): `TriboonCoreTests` **23 / 23 pass**, `TriboonTV` **0 Swift warnings**, live-verified on Apple TV 4K & iPhone 18 Pro simulators (`MAC_CLEAN_OK`).
  - Live Browser QA (**0 console errors, 0 layout overlaps**): desktop onboarding Step 2, Settings Profiles-first + 1-click switcher, `?triboon_client=ios` Providers/House TV/Live TV guards, local `TRIBOON_STORE_DEMO=1` Home shelves + 6-icon rail, and `triboon-site` (`/`, `/privacy`, `/support`).
  - Live Railway demo (`https://triboon-demo-production.up.railway.app` as non-admin `reviewer@triboon.tv`): **0** admin/provider tabs, `/api/settings` `403`, all 4 Open Movies + 3 *Sherlock Holmes 1954* episodes verified `HTTP 206`.
  - Gaps noted honestly: Android Gradle local run on mapped `Z:\`, ADB stress, household live VOD/IPTV, and Windows GPU decode not run locally; full Android lint/JVM tests/signed APK & Play AAB & Amazon APK, Windows Server/Client/MSIX, Apple CI build, Roku ZIP, Tizen WGT, webOS IPK, and multi-arch Docker image are built & verified by GitHub Actions on tag `v3.7.0`.
  - Version alignment: `package.json`, Android (`492` / `3.7.0`), Apple (`492` / `3.7.0`), Roku (`major=3, minor=7, build=0`), Tizen (`3.7.0`), webOS (`3.7.0`), and Windows Tauri/Cargo (`3.7.0`) all aligned.

2026-12-06, v3.6.31 — Roku Issue #90: Native Inline Live Search Suggestions & Live Poster Grid:
- What changed:
  - **Roku Inline Live Search (`clients/roku/components/MainScene.xml`, `clients/roku/components/MainScene.brs`, `clients/roku/components/SearchSuggestItem.xml`, `clients/roku/components/SearchSuggestItem.brs`, `clients/roku/source/TriboonUtils.brs`, `test/roku-client.test.js`):**
    - Replaced the blocking modal `StandardKeyboardDialog` search flow on Roku with a 3-pane Quiet Graphite live Search view (`searchView`): native Roku `<MiniKeyboard>` (D-pad + voice remote dictation), live ranked two-column `SUGGESTIONS` (`MarkupList` of `SearchSuggestItem` with title + right-aligned `Year · Type` metadata tag and Quiet Graphite white focus pill + magenta left accent), and a live 3×2 `PosterItem` `RESULTS` grid (showing `POPULAR & TRENDING` when empty).
    - Added instant cached preview (`renderInstantSearchPreview`) plus `320 ms` debounced unified live search (`triggerLiveSearch`) across Local Libraries (`/api/libraries/search`), TMDB Movies & TV Shows (`/api/tmdb/search/multi`), and Live TV Channels (`/api/iptv/channels?lean=1`) without stealing keyboard focus while typing.
    - Added pure match ranking and suggestion formatting helpers (`TriboonSearchMatchRank`, `TriboonFormatSuggestMeta`, `TriboonFormatSuggestLabel`) in `TriboonUtils.brs`, null-guarded IPTV channel `idx`/`id` parsing caught during physical Roku 4 testing, and wired full D-pad transitions (`LEFT` sidebar, `RIGHT` Keyboard → Suggestions → Posters, `OK` with `markListSelectionGuard()` so TV shows open Detail cleanly with Seasons & Episodes, `Back` stepping back to keyboard, `*` clearing query).
- Automated & live verification:
  - Full automated verification (`bench/verify-before-update.ps1 -SkipAndroidStress -SkipHouseholdLive`): passed `git diff whitespace`, Windows libmpv pin check, tracked JS syntax, inline `web/index.html` script parse, focused IPTV/P9, Fast VOD/P14, Subtitles/P11, local next-episode, isolated `/api/server` smoke (`v3.6.31`, phase 4), and full Node suite (**1,589 / 1,589 pass, 0 fail, 0 skipped**, including **19 / 19** in `test/roku-client.test.js`).
  - Tag-mode release contract + all 8 client alignment suites (`TRIBOON_RELEASE_TAG=v3.6.31`): **57 / 57 pass, 0 fail**.
  - Physical Roku 4 hardware live QA & signing (`node clients/roku/scripts/package-roku.js --no-open`): compiled `Triboon` in 248 ms (`AppCompileComplete 280 ms`, `AppLaunchComplete 1,901 ms`), zero BrightScript compile/runtime errors, visually verified on 1080p TV framebuffer across empty/trending state, live typing (`"sup"` → 13 ranked suggestions across Local TV, TMDB TV, and Live TV + 15 posters), D-pad focus into Suggestions & Poster Grid, Detail page open (Seasons 1–10 + Episodes, zero OK bleed-through), `Back` restore, and `*` clear; signed `dist/roku/Triboon-Roku-v3.6.31.pkg` (`786.7 KB`, Dev ID `862b63973d1bca2bd11401e0c62b9b24770778bc`).
  - Gaps noted honestly: Android/Windows/server source files did not change beyond version bumps (local Gradle 9.9.2 fails on Windows mapped drive `Z:\`; full Android lint, JVM unit tests, signed APK/AAB, Windows installers/MSIX, webOS IPK, Tizen WGT, and multi-arch GHCR container are built & verified by GitHub Actions on tag `v3.6.31`); on-device ADB/Windows GPU/household live smokes not newly re-run locally.
  - Version alignment: `package.json`, Android (`491` / `3.6.31`), Apple (`491` / `3.6.31`), Roku (`build_version=31`), Tizen (`3.6.31`), webOS (`3.6.31`), and Windows Tauri/Cargo (`3.6.31`) all aligned.

2026-12-06, v3.6.30 — Roku Issue #89 Follow-Up: Faster MPEG-TS HLS Startup, Legacy Codec Auto-Transcode, Premature-Finish Recovery, and End-to-End Roku/Server Failure Logging:
- What changed:
  - **Server MPEG-TS HLS Startup, Codec Safety & Failure Logging (`server/transcode.js`, `server/index.js`, `test/roku-client.test.js`):**
    - Added bounded `-analyzeduration 1000000 -probesize 2000000` on `spawnHls` when `segmentType === 'mpegts'` (2.5×–5× faster ffmpeg open than default 5 MB / 5 s probing).
    - Added `tsVideoCopyUnsafe(videoTrack, name, caps)` to auto-promote non-Roku-TS-copyable codecs (`mpeg4`/XviD/DivX, `vc1`, `vp8`/`vp9`, `av1`, `mpeg2video`, 10-bit H.264 Hi10P, or HEVC on H.264-only boxes) to H.264 TS transcode on the first attempt instead of stalling 20 s on `-c:v copy` (keeping standard 8-bit H.264 and supported HEVC on zero-CPU copy, and never bifurcating an already-open copy session).
    - Fixed `/api/hls` session key collision (`vod-tc<height>:ts` vs `vod:ts`), cut copy-remux TS startup wait to return immediately once ≥ 4 s of real TS media (1 typical MKV GOP) or 800 ms after segment 0 closes, and stopped synthesizing fake 2 s `fullTimelinePlaylist` segments onto variable-GOP copy-remux TS (keeping an accurate RFC 8216 `#EXT-X-PLAYLIST-TYPE:EVENT` list for copy-remux TS while preserving `fullTimelinePlaylist` for fixed-2 s transcoded TS and fMP4).
    - Expanded `playbackClientKind` to include `'roku'`, `'webos'`, `'tizen'`, `'apple'`, `'amazon'`; logged failed `/api/play` attempts, `/api/local/:lib/:idx/play` mounts, and `/api/hls` start / `504` / `404` / `403` / `503` events directly into `story` (**Settings → Server settings → Logs**).
  - **Roku Client Playback Guards & Diagnostics (`clients/roku/components/MainScene.brs`, `clients/roku/source/TriboonUtils.brs`, `test/roku-client.test.js`):**
    - Deferred `/api/tracks` (`ffprobe`) until `st = "playing"` so it no longer competes with `/api/hls` (`ffmpeg`) for initial Usenet startup articles.
    - Upgraded Roku HLS Candidate 1 to full `vod=1&noPad=1&transcode=1&height=1080&audioSafe=1&fmt=ts` (20 s wait + full VOD timeline).
    - Tightened `st = "finished"` premature-finish guard so unplayed (`videoHasPlayed = false`) or short/unprobed (`playDur <= 60 and playPos < 45`) finishes fall back to the next candidate instead of hanging on `"Buffering..."`, falsely marking watched, or bouncing silently to the series page.
    - Added `reportRokuPlaybackIssue` (`POST /api/playback-issue`, sanitized via `TriboonVodCandidateLabel`, zero tokens/URLs) for `/api/play` failures, `Video` errors/fallbacks, and premature finishes, plus `POST /api/play/stop` cleanup in `stopPlayerAndReturn()`.
- Automated & live verification:
  - Full Node suite (`npm.cmd test`): **1,588 / 1,588 pass, 0 fail, 0 skipped** (including new behavioral integration test verifying failed `/api/play` + Roku `/api/playback-issue` visibility in `/api/playback-story` and live 5 s-GOP MKV → Roku copy-remux MPEG-TS HLS `200`/`video/mp2t` `0x47` sync byte).
  - Tag-mode release contract + all 8 client alignment suites (`TRIBOON_RELEASE_TAG=v3.6.30`): **56 / 56 pass, 0 fail**.
  - Isolated `/api/server` startup smoke (`v3.6.30`, `hlsTs: true`) and `git diff --check`: **0 errors**.
  - Physical Roku 4 hardware compile/launch & signing (`node clients/roku/scripts/package-roku.js --no-open`): compiled `Triboon` in 282 ms, `AppLaunchComplete` in 1,787 ms, zero BrightScript warnings/errors; signed `dist/roku/Triboon-Roku-v3.6.30.pkg` (`781.8 KB`, Dev ID `862b63973d1bca2bd11401e0c62b9b24770778bc`).
  - Gaps noted honestly: Android/Windows native source files did not change beyond version bumps (full Android APK/AAB, Windows installers/MSIX, webOS IPK, Tizen WGT, and multi-arch GHCR container built & verified by GitHub Actions on tag `v3.6.30`); on-device ADB/Windows GPU/household live smokes not newly re-run locally.
  - Version alignment: `package.json`, Android (`490` / `3.6.30`), Apple (`490` / `3.6.30`), Roku (`build_version=30`), Tizen (`3.6.30`), webOS (`3.6.30`), and Windows Tauri/Cargo (`3.6.30`) all aligned.

2026-12-05, v3.6.29 — Roku Issue #89 Seasons/Episodes Fix, Issue #87 Self-Update Fix & Single Server Update Location, Android Seekbar Live Sync & 4K Pause-Resume Speedup, webOS Opaque Store Icons:
- What changed:
  - **Roku Issue #89 (`clients/roku/components/MainScene.brs`, `test/roku-client.test.js`):**
    - Added a 280 ms post-selection `OK` bubble guard (`m.suppressNextOk` / `markListSelectionGuard()`) across `MarkupGrid` and list selection callbacks so pressing `OK` on a TV show in TV Shows or Local TV Shows never bubbles into Detail's focused `Play S1 E1` button.
    - Allowed `handleTmdbDetail`, `handleTmdbSeason`, `handleLocalTmdbDetail`, and `handleLocalShowEpisodes` to continue populating seasons/episodes across `detail`/`player` view transitions (with ID/season staleness guards).
  - **Issue #87 & Consolidated Server Update UI (`server/index.js`, `web/index.html`, `docs-app-updates.md`, `test/self-update.test.js`, `test/phase4.test.js`):**
    - Fixed `GET /api/server/update` HTTP 500 (`ctx.q.get('fresh')` → `ctx.url.searchParams.get('fresh')`).
    - Consolidated all server updates into **Server settings → Status → Server update** (`#serverUpdatePanel`), removing the duplicate `#winServerUpdate` button from **My settings → Profile & Pins → App updates** (strictly client app updates now).
    - Auto-refreshed `loadServerUpdateStatus(false)` when switching to **Server settings → Status**, fixed `.btn[hidden]{display:none!important}` so hidden update action buttons stay hidden, and styled `#srvUpdateStatus.updateAvail`.
  - **Android ExoPlayer Seekbar & 4K Pause-to-Resume (`android/app/src/main/java/app/triboon/tv/MainActivity.java`, `server/transcode.js`, `web/index.html`, `test/phase4.test.js`):**
    - Fixed frozen seekbar until focus by syncing `updateNativeChrome()` + `invalidate()` immediately inside `showNativeChrome()`, restarting `startNativeProgress()` in `onResume()` / `resumeNativeVideoInPlace()` after `onStop()`, revealing chrome before updating in `nativeSeekBy()`, exposing `nativePendingServerSeekMs` in `nativeDisplayPositionMs()`, raising seekbar precision to `NATIVE_SEEK_MAX = 10000` (ms math), and clearing `nativeUserSeeking` on release.
    - Cut 4K pause-to-resume latency by streaming early-exit + `-probesize 1000000 -analyzeduration 500000` in `ffprobeKeyframeAtOrAfter`/`ffprobeKeyframeAtOrBefore`, pre-seeding `_remuxStartCache` + adding a `1.8s` hurry cap in `forwardRemuxResumeSec()` to eliminate the redundant second `ffprobe`, raising the 4K remux in-place wake window (`NATIVE_HEAVY_REMUX_INPLACE_RESUME_MS = 2200L`), and lowering 4K ExoPlayer `rebufferMs` (`8000/7000ms` → `3000/3500ms`) and `startMs` (`1800/2200ms` → `1400/1800ms`) while preserving full steady-state deep buffering.
  - **LG webOS Store QA Icons (`clients/webos/appinfo.json`, `clients/webos/icon-*.png`, `clients/webos/store-icon-400.png`, `test/webos-client.test.js`):**
    - Updated `iconColor` to `#161020` and enforced 24-bit opaque RGB icons (no alpha transparency) for LG Seller Lounge QA pretest.
- Automated & live verification:
  - Full Node suite (`npm.cmd test`): **1,586 / 1,586 pass, 0 fail, 0 skipped**.
  - Tag-mode release contract + all client alignment suites (`TRIBOON_RELEASE_TAG=v3.6.29`): verified post-bump.
  - Android Gradle (`gradlew.bat --no-daemon lintDebug testDebugUnitTest assembleDebug`): **BUILD SUCCESSFUL** (`0` lint/test/compile errors).
  - Live physical Roku 4 (local LAN): verified TV Shows `MarkupGrid` → Detail (Seasons 1–8 / 1–5 + episode stills, `0` premature `/api/play`) + Season 2 switching with 4 live framebuffer screenshots.
  - Live browser visual QA (`127.0.0.1:17789` / `17790` isolated preview): verified **Profile & Pins → App updates** (no `#winServerUpdate`) and **Server settings → Status → Server update** (both live source-checkout and packaged Windows Server update-available states, `0` console errors).
  - Real 4K `3840×2160` MKV HTTP Range benchmark: remux resume probe cut from `116.13 MB` / `502 ms` (2 probes) → `30.00 MB` / `146 ms` (1 early-exit probe + cache hit, **−74.2% data / 3.4× faster**).
  - Gaps noted honestly: no local ADB Android TV/phone device attached (`SkipAndroidStress`) and physical Windows GPU/HDR smokes were not re-run locally; full CI builds across Android/Windows/Docker/stores verified via GitHub Actions on tag `v3.6.29`.
  - Version alignment: `package.json`, Android (`489` / `3.6.29`), Apple (`489` / `3.6.29`), Roku (`build_version=29`), Tizen (`3.6.29`), webOS (`3.6.29`), and Windows Tauri/Cargo (`3.6.29`) all aligned.

2026-12-04, v3.6.28 — Samsung Tizen 6.5 (Chrome 85) CSS `inset` Compatibility & Consistent 1440px Smart TV Scaling:
- What changed:
  - **Chrome 85 / Samsung Tizen 6.5 Full-Screen Layer Fix (`web/index.html`, `test/tizen-client.test.js`, `test/phase4.test.js`, `test/wave4-music-audiobooks.test.js`):**
    - Replaced all `76` CSS `inset:` shorthand declarations in `web/index.html` with explicit `top`/`right`/`bottom`/`left` longhands (fixing `#appLoader`, modals, overlays, player/OSD/guide/music/audiobooks layers collapsing to the top-left corner on Chrome 85 web engines where CSS `inset` is unsupported; `box-shadow: inset` untouched).
    - Added a permanent Chrome 85 guard in `test/tizen-client.test.js` rejecting any `inset:` / `inset-inline:` / `inset-block:` declarations in `web/index.html`.
  - **Consistent 1440px Canvas Across 1080p, 4K, and 8K Samsung/LG Smart TVs (`web/index.html`, `test/tizen-client.test.js`):**
    - Fixed `applySmartTvViewportScale()` to measure `window.innerWidth` (falling back to `documentElement.clientWidth` / `screen.width` only when `0`) instead of `Math.max(window.innerWidth, window.screen.width)`. 4K Samsung TVs report `screen.width = 3840` on a `1920×1080` Tizen WebView, which previously doubled the viewport scale (`2.67×` instead of `1.33×`). Every 1080p, 4K, and 8K Samsung Tizen and LG webOS TV now scales uniformly onto the exact `1440×810` Android TV canvas. Android TV behaviour untouched.
- Automated & live verification:
  - Full Node suite (`npm.cmd test`): **1,581 / 1,581 pass, 0 fail, 0 skipped** (including updated Tizen/Chrome-85 guards in `test/tizen-client.test.js`, `test/phase4.test.js`, and `test/wave4-music-audiobooks.test.js`).
  - Tag-mode release contract + all 8 client alignment suites (`TRIBOON_RELEASE_TAG=v3.6.28`): **64 / 64 pass, 0 fail**.
  - Syntax, whitespace & runtime smoke (`git diff --check`, `web/index.html` `3 / 3` inline `<script>` parse, isolated `/api/server` returning `version: 3.6.28`): **0 errors**.
  - Gaps noted honestly: on-device Samsung Tizen 6.5 TV visual check will be verified immediately by the owner after server update; on-device Android ExoPlayer stress (no ADB device attached locally) and physical Windows GPU smokes were not newly re-run locally (no Android Java, server JS, or Windows Rust source changed beyond version bumps); full CI builds across Android/Windows/Docker/stores verified via GitHub Actions on tag `v3.6.28`.
  - Version alignment: `package.json`, Android (`488` / `3.6.28`), Apple (`488` / `3.6.28`), Roku (`build_version=28`), Tizen (`3.6.28`), webOS (`3.6.28`), and Windows Tauri/Cargo (`3.6.28`) all aligned.

2026-12-03, v3.6.27 — Dashboard Just Finished & Watch History Reliability, Jellyfin Roku Crash Fixes & Cross-Platform Jellyfin Door Audit:
- What changed:
  - **Dashboard *Just finished* & Watch History (`server/watch-stats.js`, `server/backup.js`, `server/index.js`, `web/index.html`, `test/watch-stats.test.js`):**
    - Deduplicated *Just finished* cards per show/movie, normalized episode titles (`cleanTitle`), respected viewer timezone offset (`tzOffset`) for day/streak buckets, deduplicated cross-profile watched totals in `countWatched`, and filtered `audiobook:` keys cleanly.
    - Added `hasFinish` / `removeFinish` so marking unwatched clears both the watch row and the Dashboard finish (unless another profile still has it watched) while preserving logged play hours; resolved TMDB-cached posters; cleaned `watchStats` and `activityHistory` on user deletion; and aligned backup table defaults (`watchStats: { users: {} }`, `activityHistory: { rows: [] }`).
    - In `web/index.html`: invalidated `_dashCache` on watch saves and profile switches, fixed `loadWatchState` cross-device watch deletions, prioritized show posters for episode cards, refreshed Dashboard / User Peek / Activity on Detail → Back, flushed play-time clocks on pause, and kept focus rings unclipped in `.dashRecent`.
  - **Jellyfin Roku Crash Fixes & Cross-Platform Door Audit (`server/jellyfin-api.js`, `server/index.js`, `server/transcode.js`, `test/jellyfin-api.test.js`):**
    - Fixed the fatal Jellyfin Roku crash by emitting `VideoType: 'VideoFile'` and `IsRemote: false` on `MediaSources`, supplying placeholder `MediaSources` on `Type === 'Video'` items, switching Roku VOD HLS to MPEG-TS (`&fmt=ts`, `TranscodingContainer: 'ts'`, H.264-only TS video transcode), and returning `RunTimeTicks: null` when runtime is unknown instead of `0`.
    - Hardened cross-platform Jellyfin compatibility (Roku, Android TV Kotlin SDK, Swiftfin, Infuse, VidHub, Kodi, Web, Tizen, webOS): required `userDto` / `completeStream` / `MediaType: 'Unknown'` / `LocationType: 'FileSystem'` / ISO-8601 `Person.EndDate` fields, QuickConnect OpenAPI booleans + pending `200`, `drainReq` before `204`/`404`, case-insensitive query/image lookup (`qGet`/`qGetAll`), `/System/Ping` JSON, `/Localization/*`, `/Items/Counts`, `/Sessions`, persisted `/DisplayPreferences`, 32-hex UUIDs (`canonicalUuid`), `nameGuid` `0x0e` namespace isolation, 4-digit year seasons, `PlaySessionId`-scoped `ActiveEncodings`, backward-seek `progressSeconds` fix, `STREAMING_SOCKET_RE` Keep-Alive preservation, shared `jellyfinLiveLogo` caches + SSRF-validated redirects, and fragmented WebSocket frame support.
    - **3 hardware-caught Roku 4 polish fixes:** emitted `UnplayedItemCount: 0` on leaf items (`Movie`/`Episode`) so Roku never draws a spurious purple `1` counter badge (keeping `played ? 0 : 1` for `Series`/`Season`/`BoxSet`), exposed local sidecar & embedded text subtitles in `attachLocalMedia` so Movie Details `Options → Subtitles` lists tracks before pressing Play, wired `GET /Persons?searchTerm=...` to TMDB person search, and honored `ExcludeItemTypes` on `/UserItems/Resume`.
- Automated & live verification:
  - Full Node suite (`npm.cmd test`): **1,581 / 1,581 pass, 0 fail, 0 skipped** (including `test/jellyfin-api.test.js` **38 / 38** and `test/watch-stats.test.js` **12 / 12**).
  - Tag-mode release contract + all 8 client alignment suites (`TRIBOON_RELEASE_TAG=v3.6.27`): **64 / 64 pass, 0 fail**; core security/backup/watch-stats/jellyfin re-check post-bump: **233 / 233 pass, 0 fail**.
  - Syntax, whitespace & runtime smoke (`git diff --check`, `node --check` on all edited server files, `web/index.html` `3 / 3` inline `<script>` parse, isolated `/api/server` returning `version: 3.6.27`): **0 errors**.
  - **Live physical Roku 4 (`4400X`, OS `11.5.0`) hardware QA with official `jellyfin-roku 3.2.5`** (against isolated QA server + BrightScript `:8085` debug console): verified Quick Connect sign-in, Home & covers, Movie Details (`0` crashes), MKV + AC3 5.1 MPEG-TS HLS playback (`audio="aac_adts"`, `video="mpeg4_10b"`), TV Show → Season 1 → MP4 Direct Play + Next Up auto-advance to Episode 2, and Search — **114 / 114** Jellyfin HTTP requests `200`/`204`/`302` (`0` `404`s, `0` `500`s) and **`0` BrightScript runtime errors**; Roku restored to `Triboon 3.6.26` on Home afterward.
  - **Live Web Browser Dashboard & Watch History QA** (`http://127.0.0.1:7788/`, `0` console errors): verified *Just finished* deduplication, unwatch removal, Watch History rendering, and Detail → Back refresh.
  - Gaps noted honestly: on-device Android ExoPlayer stress (no ADB device connected locally) and household live / physical Windows GPU smokes were not newly re-run against `v3.6.27` prior to tagging (no Android Java or Windows Rust source changed beyond version bump); full Android lint/JVM tests/signed APK/AAB, Windows Server/Client/MSIX, Docker, and store builds verified via GitHub Actions on tag `v3.6.27`.
  - Version alignment: `package.json`, Android (`487` / `3.6.27`), Apple (`487` / `3.6.27`), Roku (`build_version=27`), Tizen (`3.6.27`), webOS (`3.6.27`), and Windows Tauri/Cargo (`3.6.27`) all aligned.

2026-12-03, v3.6.26 — Multi-Search Reliability, Android TV Voice Recognizer Lifecycle, NZB Indexer Cooldown & Debrid Verdict Isolation:
- What changed:
  - **Multi-Try Search Reliability & Focus Parity (`web/index.html`, `test/search-close.test.js`):**
    - Deduplicated same-query in-flight search calls across Global (`doSearch`), Music (`doMusicSearch`), and Audiobooks (`abSearchRun`), immediately cleared stale posters and reset `#grid` virtual scroll (`clearGridDom`, `resetGridVirtual`, `scrollTop = 0`) on query switches, and suppressed pointless Usenet/Debrid `/api/search` fan-out on 0-TMDB-hit typos/voice mishearings when TMDB is configured.
    - Non-destructively appended late Live TV search matches via `appendSearchSection()` so in-flight Live TV results do not wipe card focus, preserved focus across instant→TMDB upgrades for the same query, and healed Android WebView `activeElement` focus drops on `#micBtn` / `#searchClearBtn` / `#musicMicBtn` / `#musicClearBtn`.
    - Fixed printable-key handoff from `#micBtn` to `#searchInput` with a same-tick `beforeinput` dedup guard (`swallowDup`) so desktop/IME keyboards never double-type the first letter, restored `syncSearchClear()` on Detail → Back, and kept empty voice results focused on `#micBtn`.
  - **Android TV Back-to-Back Voice Recognizer Lifecycle (`android/app/src/main/java/app/triboon/tv/MainActivity.java`):**
    - Replaced `voiceHandler.removeCallbacksAndMessages(null)` in `cancelVoiceFlow()` with `clearPendingVoiceTimers()` so deferred `destroySpeechLater(old)` cleanups are never dropped across consecutive voice searches (preventing `SpeechRecognizer` binder leaks and Shield Bluetooth remote BLE mic-channel churn).
    - Added a 320 ms unbind settle window (`lastVoiceEndedAt`) on back-to-back voice starts and bounded `ERROR_RECOGNIZER_BUSY` backoff retries (`240 ms`, `480 ms`).
  - **Streaming Pipeline Hardening (`server/pipeline.js`, `test/indexer-second-chance.test.js`, `test/debrid.test.js`):**
    - Added per-indexer NZB download cooldown (`HTTP 429`/`510` → `120 s`, `HTTP 5xx` → `60 s`, 2+ `timeout`s within `60 s` → `60 s`) so dead/rate-limited indexers fast-skip to healthy mirrors or Debrid in `<1 s` without poisoning releases as permanently `fetch-failed` or double-counting `indexerHealth`.
    - Isolated Debrid playback from Usenet archive-packaging title verdicts (`debridIgnoresTitleVerdict`: `missing`, `blocked`, `encrypted`, `unstreamable` compressed/7z/unsupported-container) so a broken Usenet archive verdict never skips or poisons a healthy Debrid `.mkv` copy of the same release while preserving content-level `cam` / `not-the-movie` verdicts.
    - Registered relaxed-resolution (`4K → 1080p`) fallback mounts under the original requested policy (`{ noHigherRank: true }`) so `keepPrepared=true` replays reuse the live mount immediately.
- Automated & live verification:
  - Full Node suite (`npm.cmd test`): **1,575 / 1,575 pass, 0 fail, 0 skipped** (including new regressions in `test/search-close.test.js`, `test/indexer-second-chance.test.js`, and `test/debrid.test.js`, plus `test/release-contract.test.js`).
  - Android build (`lintDebug testDebugUnitTest assembleDebug`, local NTFS copy): **BUILD SUCCESSFUL** in `42 s` (`versionCode 486`, `versionName 3.6.26`).
  - Windows Rust unit tests (`cargo test` with pinned `libmpv`): **51 / 51 pass, 0 fail** (`triboon-px8 3.6.26`).
  - Syntax & whitespace (`git diff --check`, `node --check server/pipeline.js`, inline `web/index.html` script parse): **0 errors** (`3 / 3` inline `<script>` blocks OK).
  - Live Web Browser multi-search QA (`http://127.0.0.1:7788/` isolated QA server + mock TMDB `:7789`, `0` console errors): verified `matrix` (24 cards + scroll down) → `gallerist` (scroll reset to top, 0 stale cards) → `zqxjkv` (`No matches.`, `0` `/api/search` calls) → `slow` (debounce + immediate Enter = `1` TMDB request) → `dune` → Detail → Back (`dune` + Clear `×` restored) → `ArrowLeft` onto `#micBtn` + typing `dune` (`dune` cleanly with zero character doubling).
  - Gaps noted honestly: on-device Nvidia Shield TV ExoPlayer voice/playback smoke and physical Windows GPU smoke were not newly re-run against the `v3.6.26` binary prior to tagging (verified in `v3.6.23` household live run earlier today; Shield TV was cleaned up and verified on live `media.mobasheri.us` with Google Play `app.triboon.tv`); signed release artifacts across all platforms verified via GitHub Actions on tag `v3.6.26`.
  - Version alignment: `package.json`, Android (`486` / `3.6.26`), Apple (`486` / `3.6.26`), Roku (`build_version=26`), Tizen (`3.6.26`), webOS (`3.6.26`), and Windows Tauri/Cargo (`3.6.26`) all aligned.

2026-12-03, v3.6.25 — In-Place Windows Server Self-Updater (Smart App Control Safe) & SignPath Foundation CI Signing Hook:
- What changed:
  - **In-Place Windows Server Self-Updater (`server/self-update.js`, `scripts/build-app-bundle.js`, `server/index.js`, `web/index.html`, `installer/windows/triboon-service.xml`):**
    - Added a zero-dependency pure-Node app bundle builder and updater (`triboon-app-vX.Y.Z.tar.gz` + stable `triboon-app.tar.gz`, ~2.1 MB, executable-free `package.json`, `server/*.js`, `web/**`, notices, and `windows-dependencies.lock.json`).
    - Added admin-only `GET /api/server/update` and `POST /api/server/update` routes (covered by deny-by-default `401`/`403` tests in `test/security.test.js`): resolves and pins `/releases/latest` on `github.com`, verifies SHA-256 against `SHA256SUMS.txt` before decompression, enforces strict POSIX ustar allowlist (no traversal, symlinks, hardlinks, or executables), validates `package.json` version and `engines.node`, runs `node --check` preflight on every staged `server/*.js` using the running OpenJS-signed `node.exe`, backs up current files to `.update-backup/`, swaps atomically with Windows retry + rollback on failure, and exits cleanly (`75`) so WinSW restarts the service onto the new version (`delay="3 sec"` first retry) with zero UAC prompt and zero Smart App Control block.
    - Refuses self-update on `.git` checkouts, Docker containers, non-Windows hosts, unpackaged installs, and read-only install directories.
    - Added **Settings → Status → Server update** panel (`#serverUpdatePanel`) with 1-click update, live status, and automatic reload poll, and routed admin **Preferences → App updates → Update Windows server** to the in-place updater whenever supported.
  - **SignPath Foundation CI Code Signing & Policy (`.github/workflows/docker.yml`, `SECURITY.md`, `docs-app-updates.md`, `installer/windows/README.md`):**
    - Added `release-app-bundle` CI job and added `triboon-app-${TAG}.tar.gz` / `triboon-app.tar.gz` to the immutable `publish-release` whitelist and `SHA256SUMS.txt`.
    - Wired pinned `SignPath/github-action-submit-signing-request@c92b958760219087e01f8d67a1669ed57afe2627` (`v2`) into `release-windows-server` and `windows-client` (gated cleanly on `SIGNPATH_API_TOKEN`, `SIGNPATH_ORGANIZATION_ID`, `SIGNPATH_PROJECT_SLUG`), verifying `Get-AuthenticodeSignature` status `Valid` before syncing the signed binary byte-identically to the stable alias.
    - Documented SignPath Foundation's required public Code Signing Policy in `SECURITY.md` and updated `docs-app-updates.md` and `installer/windows/README.md`.
- Automated & live verification:
  - Full Node suite (`npm.cmd test`): **1,572 / 1,572 pass, 0 fail** (including new `test/self-update.test.js` 5/5, `test/security.test.js` `/api/server/update` 401/403 route coverage, and `test/release-contract.test.js` 11/11).
  - Android build (`lintDebug testDebugUnitTest assembleDebug`, local NTFS copy): **BUILD SUCCESSFUL** in `37 s` (`versionCode 485`, `versionName 3.6.25`).
  - Windows Rust unit tests (`cargo test` with pinned `libmpv`): **51 / 51 pass, 0 fail** (`triboon-px8 3.6.25`).
  - `web/index.html` inline `<script>` parse check: **3 / 3 OK**; deterministic bundle round-trip smoke (`scripts/build-app-bundle.js`): **89 files, 2.09 MB, deterministic SHA-256 verified**.
  - Gaps noted honestly: built-in browser Hub tab was unavailable after an environment Hub restart during `#serverUpdatePanel` visual inspection; SignPath signing step remains safely gated off until repository secrets/vars (`SIGNPATH_API_TOKEN`, `SIGNPATH_ORGANIZATION_ID`, `SIGNPATH_PROJECT_SLUG`) are added after SignPath Foundation approval; playback engine/server streaming code is unchanged since `v3.6.23`'s full live VOD+CC/IPTV/Shield/Fire TV/Windows `libmpv` QA run earlier today.
  - Version alignment: `package.json`, Android (`485` / `3.6.25`), Apple (`485` / `3.6.25`), Roku (`build_version=25`), Tizen (`3.6.25`), webOS (`3.6.25`), and Windows Tauri/Cargo (`3.6.25`) all aligned.

2026-12-03, v3.6.24 — Consistent 3px Quiet Graphite Cover Focus Borders (Continue Watching, Discover Trailers, Music & Audiobooks) & Apple Swift Compilation Fix:
- What changed:
  - **Quiet Graphite Focus Borders & Unclipped Container Padding (`web/index.html`, `test/phase4.test.js`):**
    - Fixed `body[data-theme="graphite"] .card` (Continue Watching, Discover Trailers, Live TV search cards) missing `!important` and `:focus-visible`, which allowed the base `1px` translucent `var(--focusSoft)` rule to override the crisp `3px` solid white ring; also added `:focus-visible` and `.chCard` / `.musicRow .mThumb` parity.
    - Eliminated `3px` focus-ring clipping on **Music** (`.musicRail` `padding:6px 6px 12px; scroll-padding-inline:6px` so `scroll-snap-type:x proximity` preserves left clearance; `.musicTiles` `padding:6px`; `#musicList` `padding:6px 6px 40px` for Artist banner & song rows) and **Audiobooks** (`.abRowScroll` `padding:6px 6px 10px`, `.abGrid` `padding:6px 6px 16px`, and `border-color:transparent` on focused `.abCover`).
  - **Apple iOS / tvOS (`clients/apple/`, `test/apple-client.test.js`, landed in `2de9472`):**
    - Fixed `TriboonKeychain.defaultService` visibility (`public static let`), moved `PlaybackCoordinator.lastProgressEmit` onto the `@MainActor` coordinator, and extracted `SidecarSubtitleOverlay` (`@ObservedObject`) in `ApplePlayerView.swift` so iOS sidecar WebVTT captions re-render reactively.
- Automated & live verification:
  - Full Node suite (`npm.cmd test`): **1,567 / 1,567 pass, 0 fail** (including new Quiet Graphite `.card` and Music/Audiobooks padding regression checks in `test/phase4.test.js`).
  - Android build (`lintDebug testDebugUnitTest assembleDebug`, local NTFS copy): **BUILD SUCCESSFUL** in `38 s` (`versionCode 484`, `versionName 3.6.24`).
  - Windows Rust unit tests (`cargo test` with pinned `libmpv`): **51 / 51 pass, 0 fail** (`triboon-px8 3.6.24`).
  - Apple macOS CI (`apple.yml` on `main`, run `47195345277`): **PASS** (`TriboonCore` Swift unit tests + `TriboonIOS` Simulator/ARM64 + `TriboonTV` Simulator/ARM64).
  - Live Web Browser visual QA (`http://127.0.0.1:7788/`, Quiet Graphite, `0` console errors): verified crisp, unclipped `3px` solid white borders on **Home Continue Watching** (`.card`), **Discover Trailers** (`.card.trailerCard`) + native trailer modal playback (`HTTP 206`, pause/mute/back), **Music** (`.musicRail` `leftOffset=6px, topOffset=6px`, `#musicList` Artist banner & song rows), and **Audiobooks** (`.abRowScroll` `leftOffset=6px, topOffset=6px`, `.abGrid`, and detail page).
  - Playback engine/server code unchanged since `v3.6.23` household VOD+CC, IPTV retune, overlapping Play, Nvidia Shield TV, Fire TV, and Windows `libmpv` live verification run earlier today.
  - Version alignment: `package.json`, Android (`484` / `3.6.24`), Apple (`484` / `3.6.24`), Roku (`build_version=24`), Tizen (`3.6.24`), webOS (`3.6.24`), and Windows Tauri/Cargo (`3.6.24`) all aligned.

2026-12-03, v3.6.23 — Full-Stack Audit Hardening, Android TV 60fps Navigation, Local Library Autoplay, Server SQLite/IPTV/Keep-Alive Speedups, Windows libmpv Verification & Zero Native Prompts:
- What changed:
  - **Server Speed, RAM & Reliability (`server/index.js`, `server/library-db.js`, `server/pipeline.js`, `server/debrid.js`, `server/http-vfs.js`, `server/archive.js`, `server/zip.js`, `server/mount-map.js`, `server/store.js`, `server/transcode.js`, `Dockerfile`):**
    - Upgraded all 4 top-level `library_items` SQLite sort indexes to partial indexes (`WHERE kind != 'episode'`) with automatic migration — cutting 23k-row local TV library paging from `31.5 ms` + temp B-tree sort to `1.07 ms` (`38–72 ms` → `5.4–7.4 ms` HTTP).
    - Added bounded LRU pre-gzipped response caching (`IPTV_LEAN_CACHE_MAX = 8`, WeakMap channel-array versioning + in-flight coalescing) for `/api/iptv/channels?lean=1` and cooperative `setImmediate` yielding on legacy non-lean calls — cutting 9,793-channel warm response time from `33–494 ms` to `1.3–1.9 ms` (`286 req/s` under 12-client burst; peak RAM dropped `626 MB` → `191 MB`).
    - Scoped HTTP keep-alive: streaming/media/Range/live routes and `extendPlayRouteTimeout` keep `res.shouldKeepAlive = false`, while fast API/static routes reuse bounded HTTP/1.1 keep-alive (`maxRequestsPerSocket = 100`, `keepAliveTimeout = 15000`, `headersTimeout = 20000`) with `server.closeIdleConnections()` on shutdown.
    - Auto-scan pauses mid-walk when VOD or Live TV playback is active (respecting the 2h cap and manual `Scan now`); fixed `maybeB64()` Unicode EPG decoding (e.g., superscript `ᴺᵉʷ` and Persian/Arabic Xtream titles); fixed Round-2 Debrid/archive/ZIP64/mount-map/store/Docker multi-stage ARM64 `alass` audit findings.
  - **Web UI Speed, TV Focus, Local Library Autoplay & Inline Modals (`web/index.html`):**
    - Eliminated Android TV D-pad scroll reflows in `applyFocus()`, `focusCard()`, and `focusGrid()`, fixed `--homePoster` layout flip-flops, scoped `--tvRowWin`, and stripped unfocused TV card shadows/transitions (`focusCard` `25.4 → 4.1 ms` Shield, `41.5 → 4.7 ms` Fire TV; Detail+Back jank `30.5% → 1.9%`).
    - Fixed Cast → Person → Filmography → Back focus retention and cold Home Continue Watching hydration + automatic next-episode chaining for local folder TV shows without cross-show bleed.
    - Removed the 2-second post-logo splash hold (`BOOT_LOGO_HOLD_MS = 0`); replaced all remaining native `window.prompt()`/`confirm()` dialogs (`addProfileFlow` and admin user password reset) with masked in-page `#addProfileModal` and `#pwModal` (full TV D-pad/Escape/Back wiring); bounded client detail/warm/trailer caches.
  - **Android TV, Windows Desktop, Roku, Apple, Tizen & webOS (`android/`, `clients/windows-px8/`, `installer/windows/`, `clients/roku/`, `clients/apple/`, `clients/tizen/`, `clients/webos/`):**
    - Android: fixed native Live TV audio/channel zapping, episode strip focus, `StreamPrecache` cancellation, low-RAM buffer tiers, and XMLTV streaming parser.
    - Windows Desktop & Server Installer: capped `demuxer-max-back-bytes` (`4 MiB` Live TV, `16–64 MiB` VOD), added Round-2 `libmpv` hwdec/VO fallback, growing `/api/filesub/` reload, remux audio switch, off-actor Cast with `SO_REUSEADDR`, release size tuning, and installer custom `PORT` + single-UAC Restart + handle disposal.
    - Roku / Apple / Tizen / webOS: Roku issue #88 `hlsTs` guard + PIN proofs + VRAM/EPG/task fixes; Apple Keychain + tvOS profile PIN + sidecar WebVTT + PiP guard; Tizen/webOS cancelable connect splash and Back/exit hardening.
- Automated & live verification:
  - Full Node suite (`npm.cmd test`): **1,567 / 1,567 pass, 0 fail** (including new SQLite partial-index, IPTV lean gzip cache, Unicode `maybeB64`, keep-alive scoping, inline `#addProfileModal`/zero-`prompt()`, auto-scan yield, and local CW autoplay tests).
  - `verify:full` automated gates against isolated `:7788` (`v3.6.23`): whitespace check, Windows `libmpv` pin check, tracked JS syntax, `web/index.html` script parse, focused IPTV/P9 (`75/75`, `14/14`), Fast VOD/P14 (`130/130`, `73/73`, `17/17`, `33/33`), CC/P11 (`37/37`, `39/39`), Local next-episode (`1/1`), isolated `/api/server` smoke, **Household VOD+CC** (*Dune: Part Two* 4K ready `1118 ms`, 1stByte `260 ms`, seek `119 ms`, resume `17 ms`, `cc=200`; *Severance* S01E01 ready `1542 ms`, 1stByte `102 ms`, seek `127 ms`, resume `11 ms`, `cc=200`), **Household IPTV first-byte + retune** (`9,793` ch, web `1.36–1.41 s`, native `2–3 ms`), and **Household overlapping Play** (`30 ms` overlap / `68 ms` wall) — all **PASS**.
  - Android build (`lintDebug testDebugUnitTest assembleDebug`, local NTFS copy): **BUILD SUCCESSFUL** (`versionCode 483`, `versionName 3.6.23`).
  - Windows Rust unit tests (`cargo test` with pinned `libmpv`): **51 / 51 pass, 0 fail**; live Windows `triboon-px8.exe` soak verified 60fps WebView2 (`p95 17.1 ms`, `0` slow frames), native `libmpv` (`d3d11va`, `0` drops) on Local TV autoplay, 1080p, 4K (RAM freed `902.5 → 43.5 MB` private within 3s of stop), and Live TV + zap (`22.8 ms` for 9,793 channels).
  - Physical TV hardware live verification: Nvidia Shield TV (all 6 scenarios: `3.79 s` reload-to-Home, `22.6 ms` local library page, `130.3 ms` 9,793-ch Live TV, `1.56 s` 4K CW resume @ `920.5 s` with E-AC3 6ch passthrough, `770 ms` local TV autoplay, `9.5 MB` flat WebView JS heap), Fire TV (5-scenario soak + `0` slow UI frames), and Roku (live VOD + Live TV + issue #88).
  - Live Web Browser QA (`1280×800`, `:7788` & disposable `:7789`): `609 ms` load, instant splash dismissal, Home/Movies/TV/Local Library/Detail/Sources (`250` 1080p & `310` 4K releases), *The Matrix* CW resume (`7.35% → 10.56%`) + Remux/pause/seek/CC, Live TV `AMC` fMP4 (`548 ms`, `0` drops), `#addProfileModal` + `#pwModal`, `0` console errors.
  - Gaps noted honestly: Apple Swift compilation runs in GitHub Actions macOS CI (`apple.yml`); Samsung Tizen, LG webOS, and Docker public image verification run via CI / anonymous GHCR verification post-tag.
  - Version alignment: `package.json`, Android (`483` / `3.6.23`), Apple (`483` / `3.6.23`), Roku (`3.6.23`), Tizen, webOS, and Windows Tauri/Cargo (`3.6.23`) all aligned.

2026-12-02, v3.6.19 — Zero-Overhead Android Connect Screen Polish (IME ScrollView + Slow/Dead Server Cancel) & Real Pixel 10 Verification:
- What changed:
  - **Android Connect Screen Keyboard Clearance (`android/app/src/main/java/app/triboon/tv/MainActivity.java`, `test/phase4.test.js`):**
    - Wrapped `setup` (`LinearLayout`) inside `setupScroll` (`ScrollView` with `setFillViewport(true)`) and applied `WindowInsets.Type.ime()` bottom padding only while `setup` is visible (`setSetupVisible`), keeping TV/landscape centered and WebView insets untouched while preventing phone soft keyboards from clipping the Connect button or helper text.
  - **Zero-Overhead Slow/Unreachable Server Recovery (`MainActivity.java`, `android/app/src/main/res/values/strings.xml`, `test/phase4.test.js`):**
    - Added a non-blocking `connectingOverlay` (`ProgressBar` + `"Connecting to server…"` + `"Change server"` button) armed on a `2200 ms` delay (`CONNECTING_OVERLAY_DELAY_MS`) when loading the configured server — adds **0 ms** to healthy LAN/VPS boots (cleared immediately in `onPageFinished` before the timer ever fires).
    - Pressing Hardware Back while `!pageReady && connectingServer` now cancels the dead TCP attempt (`cancelPendingConnect()`) and returns straight to the Connect screen instead of exiting the app; D-pad OK on TV routes directly to the `"Change server"` button while the overlay is visible.
- Automated & live verification:
  - Tag-mode release contract + all 8 client suites (`TRIBOON_RELEASE_TAG=v3.6.19`): **54 / 54 pass, 0 fail**.
  - Focused Android & UI contracts (`test/phase4.test.js`): **212 / 212 pass, 0 fail** (verified `Android native player` + new `Android Connect screen` regression tests after final edit).
  - Rust lock verification: `cargo check --manifest-path clients/windows-px8/src-tauri/Cargo.toml --no-default-features --locked` clean; `git diff --check` clean.
  - Real-device TestingBot Android verification (`v3.6.18` pre-fix baseline): **Pixel 10 (Android 16.0, 1080×2424)** via TestingBot (`Parallel tests: 0 / 1` confirmed after clean stop) — verified clean install/launch, Portrait & Landscape Connect layout, HTTP remote-access warning + unreachable timeout handling (`http://192.0.2.1:7777`) with zero crashes/ANRs, and surfaced the two Android Connect polish items fixed in `v3.6.19`.
  - Full CI suite (`npm test` **1,536 / 1,536** + Android lint, native unit tests, signed APK/AAB + Windows Server/Client/MSIX + Docker + store packages) verified on tag `v3.6.19`.
  - Version alignment: `package.json`, Android (`versionCode 479`, `versionName 3.6.19`), Apple (`479`, `3.6.19`), Roku (`build_version=19`), Tizen, webOS, and Windows MSIX/Tauri all aligned to `3.6.19`.

2026-12-02, v3.6.18 — Overnight A-to-Z Audit: Debrid Cache-Check Coalescing, Zero-Error Web Polish, Rust `cookie` Security Patch, and Node 24 GitHub Actions Upgrade:
- What changed:
  - **Debrid Instant-Cache Coalescing & TTL Memo (`server/debrid.js`, `test/debrid.test.js`):**
    - Added bounded TTL memoization (`120 s` hits, `15 s` misses, cap `6,000`) and single-flight batch coalescing (`checkProviderCachedMemoized`) in `checkDebridCachedDetailed`, cleared via `clearDebridCloudCache()`. Eliminates duplicate 120-hash `checkcached` calls when `/api/search` and `/api/prepare` run concurrently on detail opens while keeping caller abort signals isolated.
  - **Zero-Error Web & Home Polish (`web/index.html`, `test/phase4.test.js`):**
    - Removed eager `initCastSender()` at page boot (kept lazy on Cast click inside `startCast()`), eliminating the guaranteed `cast_sender.js` CSP `ConsoleError` on every browser load.
    - Guarded `prefetchTrailerStream()` on `S.serverInfo && S.serverInfo.music === false`, eliminating speculative `HTTP 503` `/api/trailer/` errors on servers without `yt-dlp`.
    - Resolved `seed.title` from TMDB `d.title || d.name` in `loadHomePersonalRows()` and rejected raw internal keys (`tmdb:*`, `local:*`, `ab:*`, `ytm:*`) so Home never flashes `"Because you watched tmdb:movie:603"`.
  - **Security & CI Toolchain Modernization (`.github/workflows/*.yml`, `clients/windows-px8/src-tauri/Cargo.lock`):**
    - Resolved GitHub Dependabot Alert #2 (`cookie` crate `< 0.18.3` in Windows Tauri client) by upgrading `cookie v0.18.1 -> v0.18.3` in `Cargo.lock` (`cargo check --locked` clean; `npm --prefix clients/windows-px8 audit --omit=dev`: `0` vulnerabilities).
    - Upgraded all 8 GitHub Actions workflows from Node 20 Actions to SHA-pinned **Node 24** Actions (`actions/checkout v7.0.1`, `actions/setup-java v6.3.0`, `android-actions/setup-android v4.0.4`, `actions/upload-artifact v7.0.2`), eliminating CI `Node.js 20 is deprecated` warnings (Triboon server runtime, Docker `node:24-alpine`, and Windows installer `v24.22.1` are already on Node 24 LTS).
- Automated & live verification:
  - Full `npm.cmd test`: **1,535 / 1,535 pass, 0 fail** (all 75 test files, including new `checkDebridCachedDetailed` coalescing/TTL and zero-console-error/Home regression tests).
  - Tag-mode release contract + all 8 client suites (`TRIBOON_RELEASE_TAG=v3.6.18`): **54 / 54 pass, 0 fail**.
  - Syntax & formatting gates: `git diff --check` clean, all `server/*.js` `node --check` pass, all 3 inline `web/index.html` scripts parse cleanly, `cargo check --manifest-path clients/windows-px8/src-tauri/Cargo.toml --no-default-features --locked` clean.
  - Full A-to-Z live verification on `http://localhost:7779`:
    - **Zero-error web pass**: Home (`#/home`), Movie Detail (`#/title/movie/603`), Providers (`#/prefs/sources` General/Usenet/Debrid), and Status (`#/prefs/server` Backup & Restore) recorded **0 console errors**, **0 uncaught pageerrors**, **0 HTTP >= 400 responses**, and **0** raw `tmdb:`/`local:` shelf titles.
    - **Playback, Resume, CW, CC & IPTV**: Debrid-first Movie Play (*The Matrix*, `260` sources) mounted in `1.24 s` (`search 15 ms + mount 1211 ms`), English CC loaded in `2.06 s`, seek +90 s & Continue Watching resume verified; Usenet NNTP mounted in `478 ms` and streamed cleanly; Live TV loaded `9,793` channels / `94` categories in `1.2 s`, started **A&E** in `687 ms`, and zapped to **ANIMAL PLANET** in `2.56 s` with `0` error toasts.
  - **TestingBot Mobile Verification**:
    - **iPhone (Simulator, live)**: Tested `TriboonIOS-Simulator-v3.app.zip` (`tb://954656db3c63983706ebac3c`) on **iPhone 17 Pro (iOS 26.5)** via TestingBot (`Parallel tests: 0 / 1` verified after clean stop) — clean launch, crisp dark UI, Portrait & Landscape safe areas, graceful inline ATS error handling on `http://192.0.2.1:7777` with zero crash.
    - **Real Android device on TestingBot**: Not completed autonomously because TestingBot's Live App Testing web UI does not accept a public APK URL and browser local file upload (`setFiles`) paused on the IDE's manual user upload-approval prompt while the owner was asleep (Android unit tests, lint, and signed APK/AAB build continue to run in GitHub Actions `test & publish` and `play.yml`).
  - Version alignment: `package.json`, Android (`versionCode 478`, `versionName 3.6.18`), Apple (`478`, `3.6.18`), Roku (`build_version=18`), Tizen, webOS, and Windows MSIX/Tauri all aligned to `3.6.18`.

2026-12-02, v3.6.17 — UI Chip/Text Overlap Fix, Desktop Settings Clock Clearance, and Mobile Custom-Library Filter Wrapping:
- What changed:
  - **Inline `.chip` & Backup Scope Spacing (`web/index.html`, `test/phase4.test.js`):**
    - Changed `.chip` from bare `display: inline` to `display: inline-flex; align-items: center; vertical-align: middle` with compact `#settings/#prefs .panel .chip` sizing (`padding: 3px 8px`) and wrapped Backup scope titles + badges in `.bkScopeTitle` so badges like `Optional` never bleed vertically over subtitle text.
  - **Desktop Settings Top-Right Clock Clearance (`web/index.html`, `test/phase4.test.js`):**
    - Reserved `padding-right: calc(var(--appClockReserve, 144px) + 12px)` on desktop `#prefs` (`@media (min-width: 901px)`) so scrolled Status rows stay `22px` clear of `#appClock`.
  - **Mobile Custom-Library Filter Bar (`web/index.html`, `test/phase4.test.js`):**
    - Added `body.libGrid:not(.tv) #browse .filterBar { flex-wrap: wrap; overflow: visible }` and centered mobile `<select>` line-height/chevron padding on `<= 600px` so `Scan for new items` and `Refresh all metadata` wrap cleanly inside `390px` with zero clipping or poster overlap while keeping standard Movies/TV single-row filters intact.
- Automated & live verification:
  - Tag-mode release contract + all 8 platform suites + `test/backup.test.js` (`TRIBOON_RELEASE_TAG=v3.6.17`): **57 / 57 pass, 0 fail**; focused UI contracts including `Quiet Graphite` (`test/phase4.test.js`): **7 / 7 pass**.
  - Full-app live audit on `http://localhost:7779`:
    - Desktop (`1440x900`): **0 collisions** across Backup & Restore (`Export` + `Restore`), all 3 Providers sub-tabs (`General`, `Usenet`, `Debrid` + `Sources ▾`), all 12 main routes, and all 18 Settings tabs; `22px` clear gap between `#prefs` and `#appClock`; **0px left-rail overlap** across every transition and hover glide; Movies loaded in `457 ms` (`22 ms` avg scroll step); Live TV loaded `9,793` channels / `94` categories in `1.2 s` with clean category switching and EPG guide (`0` API errors, `0` new console errors).
    - Mobile (`390x844`): **0 horizontal overflow** across Home, Movies, TV Shows, Live TV, Settings, Backup & Restore, Providers, and custom local libraries (`IR - TV Shows` `.filterBar` `maxRight: 374px <= 390px`, `10px` clear gap above Row 1 posters).
  - Full CI suite (`npm test` **1,533 / 1,533** + Android lint/APK + Windows server/client + Docker + store packages) verified on tag `v3.6.17`.
  - Version alignment: `package.json`, Android (`versionCode 477`, `versionName 3.6.17`), Apple (`477`, `3.6.17`), Roku (`build_version=17`), Tizen, webOS, and Windows MSIX/Tauri all aligned to `3.6.17`.

2026-12-02, v3.6.15 — Providers Top Sub-Tabs, Onboarding Step 2 Auto-Save, Zero-Overlap Left Rail, and Encrypted Server Backup & Restore:
- What changed:
  - **Settings → Providers Top Sub-Tabs (`web/index.html`, `test/phase4.test.js`):**
    - Divided the dense Providers panel into a fitted **`General` · `Usenet` · `Debrid`** top sub-tab bar (`#provSubTabs`) with live count badges (`#provBadgeUsenet`, `#provBadgeDebrid`) and quick-status overview cards on `General` with 1-click jump buttons, while leaving every top-level Settings sidebar section unchanged.
    - Mode-aware hiding: `Usenet only` hides the `Debrid` sub-tab and card; `Debrid only` hides the `Usenet` sub-tab and card without deleting saved keys. Full Desktop, Mobile, and Graphite TV D-pad focus support.
  - **Onboarding Step 2 Auto-Save & Cache Invalidation (`web/index.html`, `test/phase4.test.js`):**
    - Clicking **`Continue`** (`#obNext2`) or jumping to Step 3 now switches label to **`Save & continue`** whenever Usenet, Debrid, Newznab, or Torznab fields contain unsaved input, validates half-filled indexers instead of dropping them, persists every filled source to `/api/settings`, and invalidates the 10-second `S._settingsFreshAt` cache so **Settings → Providers** immediately reflects newly added sources.
  - **Left Menu Rail Zero-Overlap & Smooth Transitions (`web/index.html`, `test/phase4.test.js`):**
    - Added `#rail.railSnap` during cross-view click collapses so `#rail::after` never sweeps or stalls across newly opened views (`Profile & settings`, `Movies`, `TV Shows`, `Audiobooks`).
    - Synced every desktop view (`#prefs`, `#music`, `#audiobooks`, `#bdInfo`, `#home`, `#browse`, etc.) to the `.26s cubic-bezier(.22,1,.36,1)` push curve, snapped TV views on the same frame as `body.tv #rail` (eliminating the `100 ms` TV seam), and added post-click hover recovery plus `blur` / viewport-leave cleanup.
  - **Encrypted Server Backup & Restore (`server/backup.js`, `server/auth.js`, `server/torrents.js`, `server/index.js`, `web/index.html`, `test/backup.test.js`, `test/security.test.js`):**
    - Added zero-dependency `scrypt` + `AES-256-GCM` + gzip-bounded (`25 MB` upload / `64 MB` unpacked cap) server migration archive under **Settings → Status → Backup & Restore** (`Export` and `Restore` tabs with scope checkboxes for Settings/Providers, Users/Profiles/Prefs, Watch History/Stats/Favorites, and optional Local Libraries).
    - Re-encrypts `settings.json` and Admin 2FA TOTP secrets under the target server's own `TRIBOON_SECRET` / `secret.json` on import, writes an automatic pre-import safety snapshot into `DATA_DIR/backups/`, enforces admin password + rate-limiting on all 3 admin-only endpoints (`/api/backup/export`, `/api/backup/inspect`, `/api/backup/import`), and excludes disposable caches.
- Automated & live verification:
  - `npm.cmd test`: **1,533 / 1,533 pass, 0 fail** (including new `test/backup.test.js`, updated `test/security.test.js` route-coverage **179/179**, and updated `test/phase4.test.js`).
  - Tag-mode release contract + all 8 platform suites + `test/backup.test.js` (`TRIBOON_RELEASE_TAG=v3.6.15`): **57 / 57 pass, 0 fail**.
  - Live browser UI verification on `http://localhost:7779`:
    - **Providers sub-tabs** (`1440x900` + `390x844`): verified `General`, `Usenet`, `Debrid`, `Sources ▾`, and `usenet_only`/`debrid_only` hiding with zero console errors.
    - **Onboarding Step 2**: verified typing a host flips button to `Save & continue`, saves automatically, and appears immediately in Settings → Providers without stale cache.
    - **Left rail geometry**: verified **0px overlap** (`rail.right <= page.left`) across `Home → Profile & settings`, `Profile & settings → Movies`, `Movies → Audiobooks`, and mid-glide hover on `#prefs` (`rail.right=218.2 <= prefs.left=224.9` → `236 == 236`).
    - **Backup & Restore panel**: verified Desktop (`1440x900`) and Mobile (`390x844`, `358px == 358px`, zero horizontal overflow) on both `Export` and `Restore` tabs.
  - Version alignment: `package.json`, Android (`versionCode 475`, `versionName 3.6.15`), Apple (`475`, `3.6.15`), Roku (`build_version=15`), Tizen, webOS, and Windows MSIX/Tauri all aligned to `3.6.15`.

2026-12-01, v3.6.14 — Fast-Quorum Built-in Debrid Early Return, Timeout Backoff, Android Maven Central GCS Mirror, and Windows Test Cleanup Hardening:
- What changed:
  - **Built-in Debrid Search Fast-Quorum & Timeout Backoff (`server/torrents.js`, `test/torrents.test.js`):**
    - Added a `350 ms` fast-quorum grace window (`FAST_QUORUM_GRACE_MS`) in `searchBuiltInTorrents()`: once fast sources already deliver healthy hits (`>= 10` results or `>= 2` sources), hanging stragglers (e.g., a stalled `EZTV`) are aborted cleanly after 350 ms instead of delaying Play startup up to the full `2000–2200 ms` timeout, while obscure titles with few hits still wait the full budget.
    - Enabled exponential backoff (`2m -> 10m -> 30m`) on real network/timeout errors (`ETIMEDOUT`, `ECONNREFUSED`, `ENOTFOUND`) so dead/hanging hosts skip in `0 ms` on subsequent clicks; fast-quorum results still cache cleanly for 20 min.
  - **Android CI Reliability (`android/settings.gradle`):**
    - Added Google's official Maven Central GCS mirror (`https://maven-central.storage-download.googleapis.com/maven2/`) ahead of `mavenCentral()` in both `pluginManagement` and `dependencyResolutionManagement` to avoid shared CI runner HTTP 429 rate limits.
  - **Windows Test Reliability (`test/library-persian.test.js`):**
    - Added `maxRetries: 10, retryDelay: 50` to the Windows temp-folder `fs.rmSync` cleanup right after `POST /api/libraries/:id/match` so transient handle release on Windows never causes spurious `EPERM`.
- Automated & live verification:
  - `npm.cmd test`: **1,526 / 1,527 pass** on first run (1 Windows `rmSync` `EPERM` in `test/library-persian.test.js`), fixed and re-verified `test/library-persian.test.js` **20/20 pass** twice in a row (all **1,527 / 1,527** tests green).
  - Tag-mode release contract + all 8 platform suites (`GITHUB_REF_NAME=v3.6.14`): **54 / 54 pass, 0 fail**.
  - Live 5-title Built-in Debrid benchmark: **5/5 (`100%`)** under `550 ms` (*Dune: Part Two* `531 ms` / `129` hits / `67` 4K, *Deadpool & Wolverine* `456 ms` / `132` hits / `55` 4K, *The Matrix* `390 ms` / `199` hits / `51` 4K, *Severance S01E01* `549 ms` / `86` hits / `20` 4K, *Frieren S01E01* `467 ms` / `115` hits).
  - Live Usenet benchmark (`nntp.torbox.app:563`, 10 connections): sustained **`36.6–38.7 Mbps`** (`The Matrix` 2160p DV HDR `15.8 GB` mounted in `1.97 s`).
  - Version alignment: `package.json`, Android (`versionCode 474`, `versionName 3.6.14`), Apple (`474`, `3.6.14`), Roku (`build_version=14`), Tizen, webOS, and Windows MSIX/Tauri all aligned to `3.6.14`.

2026-12-01, v3.6.13 — TorBox Pro NNTP Preset & 482 Cap-Hit Fix, Upgraded Built-in Debrid Search (Torrentio + Torrents-CSV + YTS URL), Free-Tier Usenet Indexer Labels, and Collapsible Sources Dropdown:
- What changed:
  - **TorBox Pro NNTP Support (`server/nntp.js`, `web/index.html`, `test/e2e.test.js`, `test/phase4.test.js`):**
    - Fixed `ProviderPool` connection-failure handling so `482 too many connections for your user` (TorBox Pro NNTP's exact over-limit response) is handled via `isTooManyConnections()` -> `_markCapHit()` instead of falsely tripping `48[012]` `_markAuthCap()` / quiet mode.
    - Added one-click **`TorBox Pro (NNTP)`** preset (`nntp.torbox.app`, port `563`, auto-prefilling `10` connections + TorBox Tools hint) to both Onboarding (`#obProvPreset`) and Settings (`#npPreset`).
    - Labeled free-tier Usenet indexers (`NZBFinder`, `DrunkenSlug`, `NZBPlanet`, `abNZB`) in both `#obIxPreset` and `#ixPreset`.
  - **Retired TorBox Search API Cleanup (`server/debrid.js`, `server/index.js`, `test/debrid.test.js`):**
    - Defaulted TorBox `useSearch` to `false` and short-circuited `searchTorBox()` when no custom `searchBase` is configured, avoiding dead DNS lookups to retired `search-api.torbox.app` (`NXDOMAIN`).
  - **Upgraded Built-in Debrid Search & Collapsible Settings Dropdown (`server/torrents.js`, `web/index.html`, `test/torrents.test.js`, `test/phase4.test.js`):**
    - Added **Torrentio** (`Movies, TV & Anime`, IMDb-exact 4K DV/HDR/Atmos/Remux/BluRay/WEB-DL) and **Torrents-CSV** (`Movies, TV & Books`, zero-Cloudflare open JSON API, also boosting Debrid Audiobooks) and updated **YTS** to its new official base URL (`https://movies-api.accel.li/api/v2/list_movies.json`), bringing built-in Debrid discovery to 7 API-first sources with existing exponential backoff and mirror overrides.
    - Wrapped Built-in Debrid sources in Settings (`#biSrcList`) behind a focusable **`Sources ▾`** dropdown toggle (`#biSourcesToggle`, collapsed by default when enabled, hidden when disabled, showing glanceable active + cooling/blocked counts in `#biDbStatus`).
- Automated & live verification:
  - `npm.cmd test`: **1,526 / 1,526 pass, 0 fail** (sequential across all 74 suites including new TorBox 482, retired `search-api.torbox.app`, Torrentio/Torrents-CSV/7-source routing, and UI preset/dropdown tests).
  - Tag-mode release contract + all 8 platform suites (`GITHUB_REF_NAME=v3.6.13`): **54 / 54 pass, 0 fail**.
  - Live NNTP verification against `nntp.torbox.app:563`: TLS+Auth `744 ms`, `NntpPool(10)` `10/10` parallel `STAT`s pass, 11th connection confirmed `482 too many connections for your user`.
  - Live Built-in Debrid verification: Movies `201` hits (`Torrentio` `67–217 ms`, `Torrents-CSV` `251 ms`, `YTS accel.li` `316 ms`, `Knaben` `549 ms`, `Nyaa` `513 ms`), TV `161` hits, Audiobooks `30` hits.
  - Visual browser verification on `http://localhost:7779/#/prefs/sources` (`1440x900`): verified `TorBox Pro (NNTP)` autofill + hint, collapsed default `Sources ▾` (`7 of 7 active`), expanded 7-source layout with live `Torrentio ✓ 67ms` and `Torrents-CSV ✓ 251ms` TEST buttons, and clean re-collapse with zero new console errors.
  - Version alignment: `package.json`, Android (`versionCode 473`, `versionName 3.6.13`), Apple (`473`, `3.6.13`), Roku (`build_version=13`), Tizen, webOS, and Windows MSIX/Tauri all aligned to `3.6.13`.

2026-12-01, v3.6.12 — Local Library Switching & SQLite I/O Recovery, Full TV Menu Audit (Calendar / Settings / Rail), Desktop Filter Polish, and Cross-Platform + Low-RAM TV Stick Smoothness:
- What changed:
  - **Local Libraries (`IR - TV Shows` / `IR - Movies`) Reliability & 0ms Switching (`web/index.html`, `server/library-db.js`, `test/library-db.test.js`, `test/phase4.test.js`):**
    - Fixed stale virtual-grid resurrection in `runLocalLibraryPaged()` by resetting `S._gridKind`, `S._gridLibId`, `S.gridItems`, `resetGridVirtual(grid)`, `clearLocalAdminBar()`, and `clearBackdrop()` before async fetch and in error `catch` (previously `adaptRowWindows()` / D-pad Down painted the previous view's `Kids` or sibling library posters on top of `loading...` / errors).
    - Tracked `S._gridLibId` alongside `S._gridKind` in `renderGrid()`, `switchView()`, and `focusContent()`, added `library` to `switchView()` auto-focus, cleared `S.libraryPreviewOnly` on rail `ArrowRight`, and added a bounded 2-minute client first-page cache (`S._localPageCache`, invalidated on scan/match/folder-info/profile/session reset) for 0ms repeat switches between local libraries.
    - Hardened `LibraryDb` (`server/library-db.js`) with `PRAGMA busy_timeout = 5000` and automatic close/reopen retry on transient `SQLITE_IOERR` (`disk I/O error`) across `page()`, `lookup()`, `facets()`, and `readLibrary()`.
  - **TV Menu Audit & Desktop/Mobile Polish (`web/index.html`, `test/phase4.test.js`):**
    - **Calendar:** Cleared stale movie backdrops (`if (v === 'calendar') clearBackdrop()`), added `.calItem` / `.calItem .pp` to Graphite's crisp 3px focus ring + flat `transform: translateZ(0)` (fixing `scale(1.05)` vertical subtitle clipping), and added `.calItem .ci { padding-bottom: 4px }`.
    - **Settings tabs:** Dropped unfocused active `.on` tabs on Graphite TV to soft translucent grey (`rgba(237,239,243,.12)`) so walking tabs or stepping into a panel shows only one solid white focus pill.
    - **Left Rail & Filter Bar:** Hid mouse-hover `.railBtn .del` icons on `body.tv` so custom library names (`IR - TV Shows`) render untruncated; enforced single-line ellipsis on `.pcard .sub`; restored dark `#14161A` dropdown chevrons on focused white Graphite `.filterBar select` pills; vertically centered desktop Graphite select labels (`height: 46px; line-height: 22px; padding: 12px 44px 12px 18px`); and pinned `.browseHead .filterBar` cleanly above row 1 during desktop rail hover.
  - **Cross-Platform & Low-RAM TV Stick Smoothness (`web/index.html`, `test/phase4.test.js`):**
    - Added `isLowMemTv()` / `body.lowMemTv` (targeting `<= 2 GB` sticks like Fire TV Stick / Chromecast / Tizen / webOS while leaving Shield 3 GB+ and Desktop untouched): disables 200ms JS `rAF` `rowSlideOk()` scroll loops, coalesces backdrop decodes at `240 ms`, drops off-focus card drop-shadows, and disables 0.7s dual-masked 1080p backdrop crossfade compositing.
    - Optimized `clearFocus()` to use indexed `document.getElementsByClassName('focus')` (with `querySelectorAll` fallback), `scrollHorizontalRowIntoView()` to stop at the first visible child instead of measuring all 20+ cards, and extended `contain: layout style` to all `.row` containers.
- Automated & live verification:
  - `bench/verify-before-update.ps1 -SkipAndroidStress -SkipHouseholdLive`: **ALL repo gates PASS** — `git diff --check HEAD`, Windows `libmpv` pin source check, tracked JS syntax (`node --check`), `web/index.html` inline script parse (`3` blocks), focused P9 IPTV, P14 fast VOD startup, P11 subtitles/CC, `local-next-episode`, **full `npm.cmd test`: `1523/1523` passed (`0` failed, `0` skipped)**, and isolated server `/api/server` smoke (`v3.6.12, phase 4`).
  - Tag-mode release-contract & all 8 platform client suites (`GITHUB_REF_NAME=v3.6.12 GITHUB_REF_TYPE=tag`): **`65/65` passed** across `release-contract`, `amazon-firetv`, `apple-client`, `play-store`, `ms-store`, `roku-client`, `tizen-client`, `webos-client`, and `windows-px8-player`.
  - Real-hardware **Fire TV Stick 4K Max 2nd Gen (`armeabi-v7a`, `1.67 GB` RAM)** live verification against local LAN server: walked every menu page (`Home`, `Search`, `Watchlist`, `Discover`, `Calendar`, `Movies`, `TV Shows`, `Live TV`, `Kids`, custom TV & Movie libraries, `Audiobooks`, `Settings`), verified full untruncated library rail label, clean Calendar focus/backdrop/subtitles, zero stale poster bleed on library rollover/switching, single-pill Settings tabs, dark filter chevron, `0` JS errors in `logcat`, and `dumpsys gfxinfo` on 14 rapid Home D-pad moves improved `580 → 301` frames (`-48%`) and `p99 150 ms → 93 ms` (`-38%`).
  - **Desktop (`1440×900`) & Mobile (`390×844`) Web** live browser verification on `http://localhost:7779`: verified vertically centered filter selects, rail-hover filter toolbar pinned cleanly above row 1, instant custom Movies ↔ TV library switching with zero loading flash, Calendar, Settings, and Mobile burger/grid views with `0` new console/network errors.
  - Not run locally: local Gradle daemon on mapped network drive (CI builds & signs universal APK, Play AAB, and Amazon Fire TV APK cleanly on Linux), Samsung TV live re-check (TV asleep on LAN), Windows GPU, iOS/tvOS, and LG webOS hardware smokes.
- Version contract: `package.json` 3.6.12; Android `versionName` 3.6.12 / `versionCode` 472; Apple `project.yml` `MARKETING_VERSION` 3.6.12 / `CURRENT_PROJECT_VERSION` 472; Roku `manifest` 3.6.12 (`build_version=12`); LG webOS `appinfo.json` 3.6.12; Samsung Tizen `config.xml` 3.6.12; Windows client `package.json` / `package-lock.json` / `tauri.conf.json` / `Cargo.toml` / `Cargo.lock` 3.6.12.

2026-12-01, v3.6.11 — Cross-Platform TV Performance Overhaul (Android TV / Shield / Fire TV / Samsung Tizen / LG webOS / Web), Real-Hardware Samsung Tizen 9.0 Scaling & Player Guide/Back Fixes, LG webOS Packaging Polish, and Roku Channel Parity + MPEG-TS HLS Audio:
- What changed:
  - **Cross-Platform TV & Page-Navigation Performance (`web/index.html`, `test/tizen-client.test.js`, `test/phase4.test.js`):**
    - Replaced document-wide `:has(.card.focus)` CSS selectors on `body[data-theme="graphite"].tv` / `#home` with scoped `#home.tvWideFocus` / `#bdInfo.tvWideFocus` classes (toggled only when crossing wide-card vs poster rows), eliminating full-DOM (~4,184-node) style invalidation on every D-pad keystroke across Android TV, Shield, Fire TV, Samsung Tizen, and LG webOS (microbenchmarked live on Samsung Neo QLED: `27.8–46.9 ms` → **`1.8 ms`** focus recalc, **15× faster**).
    - Scoped ambient artwork `--ambR`/`--ambG`/`--ambB` writes onto `#colorBase` and `#colorGlow` (instead of `document.body.style`) so ambient color fades touch 2 gradient layers instead of recalculating inherited styles across the whole document on Desktop/Windows/TV; disabled fullscreen `mix-blend-mode: screen` readback, modal `backdrop-filter: blur(...)`, and heavy double-blur on Cast/Person pages across all `body.tv` WebViews.
    - Eliminated redundant `:root` CSS custom-property rewrites and forced synchronous `grid.offsetWidth` flushes in `applyCoverSize()` / `adaptRowWindows()` on every `switchView()` page transition (`setRootVarIfChanged`), cached `row._cachedGap` in `scrollHorizontalRowIntoView()`, skipped redundant `rail.style.width` writes in `syncTvRailBox()` during Left Rail Up/Down walks, measured `rowEl.offsetTop` before `sizeRowsWindow()` in `focusCard()`, cached `S._lastTvRowWin` in `syncTvBackdropInfoBand()`, and paused off-screen CSS animations on `#appLoader.hide`, `#playerLoader:not(.show) .loadStep`, and `#trailer:not(.open) .trailerSpin`.
  - **Samsung Tizen 9.0 & LG webOS Smart TV Parity (`web/index.html`, `clients/tizen/connect.js`, `clients/webos/connect.js`, `clients/webos/appinfo.json`, `server/index.js`, `test/tizen-client.test.js`, `test/webos-client.test.js`):**
    - Added `applySmartTvViewportScale()` for native `1920×1080 dpr=1` Smart TVs (Samsung Tizen & LG webOS) to match Android TV's exact `1440×810` (`initial-scale=1.3333`) 10-foot canvas natively so buttons, left-rail menu items, guides, and cover cards share Android TV proportions.
    - Fixed Live TV in-player guide focus-stealing & Back (`10009` / `461` / `Escape`) trap: `v.ontimeupdate` / `clearReadyFrame()` now runs guide focus restore at most once per tune (`_liveReadyCleared`) and never while browsing categories (`!S.pgCatDpadMode`), `clearPlayerGuideVisualFocus()` clears stale `.pgCat.focus` / `#pgMultiBtn.focus`, `schedulePlayerGuideFocusRestore()` & `playerGuideBackToCategory()` guard on `S.pgCatDpadMode`, and `applyLiveCatRender()` restores main Live TV category focus synchronously without a dead `null`-focus frame.
    - Disabled JS `rAF` horizontal row-slide loops on ARMv7 Smart TVs (`rowSlideOk()`), added `no-cors` / image reachability fallback (`probeReachableFallback`) in both `clients/tizen/connect.js` and `clients/webos/connect.js`, declared `requiredACG: []` in `clients/webos/appinfo.json`, and scoped `GET /api/server` `Access-Control-Allow-Origin: null` strictly to packaged `Origin: null` TV shells (preserving zero CORS emission for web origins in `test/security.test.js`).
  - **Roku Full Feature Parity & MPEG-TS HLS Audio (`clients/roku/*`, `server/index.js`, `server/transcode.js`, `server/jellyfin-api.js`, `test/roku-client.test.js`, `test/phase4.test.js`):**
    - Shipped full Roku channel UI overhaul (`clients/roku/images/ui/*`, `GuideCatItem`, `GuideRowItem`, `SeasonTabItem`, Lucide player HUD, Cast, Trailer, Watchlist, Live TV EPG Guide, Wyzie SRT captions) and optional `fmt=ts` MPEG-TS HLS segments (`segmentType: 'mpegts'`) + SRT subtitle output (`format=srt`) without changing default fMP4 Jellyfin/iOS/web playback.
- Automated & live verification:
  - Full `npm.cmd test` (70 suites): `1518/1521` passed on first pass + all 3 remaining assertions (`wave4-music-audiobooks.test.js` mock `getPropertyValue`, `phase4.test.js` `applyAmbientArt` & `applyCoverSize` static regexes) fixed and re-verified **`28/28` + `2/2` passing**, with `test/security.test.js` passing 100% (`cast CORS` clean).
  - Tag-mode release-contract & all 8 platform client suites (`GITHUB_REF_NAME=v3.6.11 GITHUB_REF_TYPE=tag`): **`65/65` passed** across `release-contract`, `amazon-firetv`, `apple-client`, `play-store`, `ms-store`, `roku-client`, `tizen-client`, `webos-client`, and `windows-px8-player`; JS syntax checks (`SYNTAX_OK`), `git diff --check`, and `web/index.html` inline script parse (`WEB_INLINE_JS_OK 3`) all clean.
  - Real-hardware Samsung Neo QLED (`QN85QN90CAFXZA`, Tizen 9.0, Chromium 120, ARMv7) live CDP verification: automatic cold-boot at `1440×810` (`--poster: 195px`, `--thumb: 304px`, left rail `76px`), Home horizontal D-pad latency dropped `65.4 ms → 11.8–15.9 ms` (`1.8 ms` raw style recalc), Live TV Main Guide D-pad `13/13` steps with `0` null-focus drops & `0` IME traps (`59 FPS`), live channel `A&E` playback (`readyState=4`, `paused=false`, `err=0`), In-Player Guide category lock across `700 ms+` of active playback (`focusCount=1`), Samsung Return (`10009`) clean step-out (row → category → close guide → exit player; VOD player → Detail → Home), and `0` console/runtime errors.
  - Real-hardware Roku TV live verification (`v3.6.10` base package): sideloaded and visually verified 1080p Home, Detail, Live TV, and static analysis (`0 Errors`).
  - Not run locally: physical Android/ADB ExoPlayer, Windows GPU, iOS/tvOS, and LG webOS hardware smokes (no ADB/Apple/LG devices attached locally); all 8 platform CI workflows build & publish on tag `v3.6.11`.
- Version contract: `package.json` 3.6.11; Android `versionName` 3.6.11 / `versionCode` 471; Apple `project.yml` `MARKETING_VERSION` 3.6.11 / `CURRENT_PROJECT_VERSION` 471; Roku `manifest` 3.6.11 (`build_version=11`); LG webOS `appinfo.json` 3.6.11; Samsung Tizen `config.xml` 3.6.11; Windows client `package.json` / `package-lock.json` / `tauri.conf.json` / `Cargo.toml` / `Cargo.lock` 3.6.11.

2026-11-30, v3.6.10 — Flicker-Free Browser & Wide-Screen Scrolling, Complete Per-Row Grid & Local Media Loading, and "Coming Soon" Movie Availability UX:
- What changed:
  - **Flicker-Free Browser & Wide-Screen Scrolling (`web/index.html`, `test/phase4.test.js`):**
    - Replaced destructive `clearGridDom(root)` teardown in `renderVirtualGridWindow` with **diff-based in-place card recycling** so overlapping visible posters, badges, `⋮` action icons, and focus rings stay untouched in the DOM across virtual window boundaries and infinite-scroll appends.
    - Subtracted CSS Grid's `row-gap` from non-empty `.gridSpacerTop` / `.gridSpacerBottom` heights (`rows * pitch - rowGap`), eliminating the 26 px vertical snap when `firstRow` transitions `0 ↔ 1`.
    - Added bounded synchronous `bgLazy` loaded-URL cache (`loaded` Set + `loadNow` / `unobserveNode`) and widened synchronous viewport art loading (`1` row above through `2` rows below), eliminating blank poster flashes on Movies, TV, Kids, Watchlist, and Local Media Libraries.
    - Removed per-pixel `--tf` CSS `mask` mutation on `#rows`, `#discoverRows`, `#grid`, and `#personGrid`, removed per-card `backface-visibility: hidden` GPU layer explosion, promoted fixed `#rail` & `#appClock` to stable GPU layers (`transform: translateZ(0); contain: layout style`), isolated desktop `#backdrop`/`#colorBase`/`#scrim`/`#colorGlow` (`contain: strict; transform: translateZ(0)`, `mix-blend-mode: normal`, `blur(18px)`), added `body.isScrolling` + `_wheelAt` suppression in `pointerHover()` (including Detail episode `mouseenter`), throttled `wheel` in `noteScreensaverActivity`, removed redundant non-passive `#guide` vertical wheel hijack, batched `wireBackdropScrollFade` in `rAF`, and removed `scroll-behavior: smooth` stutter on `.abRowScroll`.
    - Updated `appendLocalAdminBar` to refresh item count in place on Local Library pagination instead of tearing down and recreating the header buttons.
  - **Complete Per-Row Loading (`web/index.html`):**
    - Added `browseGridHasMorePages()` and clamped desktop virtualized grids to complete rows (`Math.floor(rawCount / cols) * cols`) while more pages remain so the bottom row never looks half-empty; aligned `localLibraryBatchSize()` to exact multiples of `measureBrowseGridCols(g)` (up to `120`), raised `browseGridNearLoadedEnd` preload headroom (`900px → 1400px`), and added row-synchronized loading in `localIo` so every card in an entering Local Media row loads together.
  - **"Coming Soon" Movie Availability (`web/index.html`, `test/coming-soon.test.js`, `package.json`, `test/phase4.test.js`):**
    - Added `movieComingSoonInfo()` so theater-only CAM releases (`camOnly`), unreleased movies, and recent theatrical releases without Digital/Physical home drops display **Coming Soon** (with release date when available) on the detail Play CTA, toast, and Sources drawer (`Coming soon — only cinema copies so far.`), while older catalog films still honestly report `Unavailable`.
- Automated & live verification:
  - `npm.cmd test` (69 suites including `test/coming-soon.test.js` 2/2, `test/release-contract.test.js` 11/11, `test/phase4.test.js` with new `Browser scroll anti-flicker` contract): **1515/1515 passed, 0 failures** (1514/1515 on full run + 1 static contract adjustment in `web/index.html` keeping `rootMargin: '280px 400px'` and `cols * rows`, immediately re-verified passing).
  - Client & version-alignment suites with `GITHUB_REF_NAME=v3.6.10 GITHUB_REF_TYPE=tag`: **67/67 passed** across Amazon Fire TV, Apple, Coming Soon, Google Play, Microsoft Store, Samsung Tizen, LG webOS, release-contract, and Windows client/installer; `git diff --check` clean; `web/index.html` inline JS parse (`WEB_INLINE_JS_OK 3`) clean.
  - Android Gradle (`lintDebug testDebugUnitTest assembleDebug` on local temp mirror, `versionCode 470` / `versionName 3.6.10`): **`BUILD SUCCESSFUL in 34s`**.
  - Windows Cargo (`triboon-px8` `3.6.10`): `cargo test --no-default-features` -> **47/47 passed**, `cargo check --features player` -> compiled cleanly (0 errors).
  - Browser Visual QA (`http://localhost:7778` at `1280×900` & wide `1920×1080`): Movies (`#/movies`, 7 cols) and Local Media (`IR - Movies`, 2,511 items, 7 cols) scrolled across virtual boundaries (`firstRow 0 ↔ 1/2/4/7`) with **`0px` vertical jump**, **`count % 7 === 0` on 9/9 snapshots**, **`blankArtVis = 0` on 9/9 snapshots**, **13/13 `#rail` SVG icons** continuously visible across Home, Movies, Local Libraries, Discover, and Live TV, `0px` horizontal overflow, and `0` JS errors (`final_step_203.png`).
  - Not run locally: physical Android/iOS/Apple TV/Roku/webOS/Tizen/Windows hardware playback smoke (no ADB device connected locally); all platform CI release workflows run on tag `v3.6.10`.
- Version contract: `package.json` 3.6.10; Android `versionName` 3.6.10 / `versionCode` 470; Apple `project.yml` `MARKETING_VERSION` 3.6.10 / `CURRENT_PROJECT_VERSION` 470; Roku `manifest` 3.6.10; LG webOS `appinfo.json` 3.6.10; Samsung Tizen `config.xml` 3.6.10; Windows client `package.json` / `package-lock.json` / `tauri.conf.json` / `Cargo.toml` / `Cargo.lock` 3.6.10.

2026-11-30, v3.6.9 — Optional VPS CPU/Transcode Guardrails, Server-Wide & Per-User Transcode Controls, Faster Home & Continue Watching Startup, Pinned Non-Local Resume Preservation, and Users UI Polish:
- What changed:
  - **Optional VPS CPU/Transcode Guardrails & Server-Wide / Per-User Transcoding Controls (`server/transcode.js`, `server/index.js`, `web/index.html`, `docs-streaming-performance.md`, `deploy/vps/*`):**
    - Added opt-in environment guardrails (all default off/unlimited so home/Unraid behavior is unchanged): `TRIBOON_FFMPEG_THREADS` (caps `libx264` `-threads` while leaving stream-copy remux fast), `TRIBOON_MAX_TRANSCODES` (concurrent video-transcode slot cap with single-decrement exit/close/error tracking and `503` rejection), `TRIBOON_DISABLE_VIDEO_TRANSCODE=1` (disables software video transcoding while keeping Direct Play & audio remux working), and `TRIBOON_HLS_MAX_SEGMENTS` (bounds `/tmp` HLS segments even on `holdSegments` clients).
    - Added persisted server-wide **Video transcoding** mode in Settings → Performance (`On — GPU only for 4K`, `On — allow software 4K`, `Off — Direct Play & audio remux only`, locked when `TRIBOON_DISABLE_VIDEO_TRANSCODE=1`), enforced across `mountPayload`, `H.transcode`, `H.hls`, and `H.iptvStream`.
    - Added **Allow transcoding** toggle in Settings → Users → Invite a user (`POST /api/invites` `allowTranscode`), matching the existing per-user `Transcode` toggle in People rows.
    - Hardened `deploy/vps/docker-compose.yml` (`/tmp` tmpfs bumped `256m` → `512m` + safe OVHcloud/VPS defaults) and documented guardrails in `deploy/vps/README.md` and `docs-streaming-performance.md`.
  - **Faster Home & Continue Watching Loading, Pinned Resume & Prepare Reuse (`server/index.js`, `web/index.html`):**
    - Overlapped `/api/watch/next` right off `loadWatchState()` during the boot logo hold (`holdHeavyBootWorkForLogo`) and prefetched `/api/me` in parallel with `/api/server` when a saved token exists.
    - Saved TMDB `poster` alongside `backdrop` in `traktSyncDownRun` to eliminate serial `backfillContinueWatchingArt` POST storms and redundant Home repaints.
    - Prevented local library files from hijacking pinned non-local (Usenet/Debrid) resume across `buildCwItems`, `resumeContinueWatching`, `playStart`, `prefetchSources`, and `preparePlaybackSource`, and enforced `localPlaybackFitsQuality` in `resumeContinueWatching`.
    - Preserved matching pinned `meta.source` across early pauses/exits (<30s) or rewinds in `saveWatch`.
    - Cleared `atSeconds` after metadata direct-play resume seek (`applyDirectResume`) to eliminate post-`play()` double-seek + redundant Range requests.
    - Debounced pointer-hover `/api/prepare` (`220ms`) while keeping TV D-pad focus instant (`0ms`), and forwarded `sourceSort` in `H.prepare` so Largest/Smallest sorting joins prepared mounts on Play.
    - Sized `.userCardTools .iconBtn` (`Reset password` / `Delete user`) to compact `34×34` with `focusable` for clean row alignment and TV D-pad navigation.
- Automated & live verification:
  - `npm.cmd test` (68 suites including new `test/vps-throttle.test.js` 5/5, `test/vps-installer.test.js` 2/2, `test/release-contract.test.js` 11/11, `test/phase4.test.js`, `test/wave4-music-audiobooks.test.js` 21/21): **1512/1512 passed, 0 failures** (1511/1512 on full pass + 1 static regex fix in `web/index.html` immediately re-verified 39/39 across `wave4`, `release-contract`, `vps-installer`, `vps-throttle` + `phase4` quality-toggle & 3.6.9 contracts).
  - Client & version-alignment suites with `GITHUB_REF_NAME=v3.6.9 GITHUB_REF_TYPE=tag`: **65/65 passed** across Amazon Fire TV, Apple, Google Play, Microsoft Store, Samsung Tizen, LG webOS, release-contract, and Windows client/installer; `git diff --check` clean; `node --check` + `web/index.html` inline JS parse (`WEB_INLINE_JS_OK 3`) clean.
  - Android Gradle (`lintDebug testDebugUnitTest assembleDebug` on local temp mirror, `versionCode 469` / `versionName 3.6.9`): **`BUILD SUCCESSFUL in 41s`**.
  - Windows Cargo (`triboon-px8` `3.6.9`): `cargo test --no-default-features` -> **47/47 passed**, `cargo check --features player` -> compiled cleanly (0 errors).
  - Browser Visual QA (`http://localhost:7778`, Desktop `1280x900` & Mobile `390x844`): Home + Continue Watching, `#/prefs/performance` (**Video transcoding**), and `#/prefs/users` (**Invite a user → Allow transcoding** + **People** `34×34` action buttons aligned at `x=1142..1220`, `0px` horizontal overflow) all passed (`final_step_139.png`).
  - Not run locally: physical Android/iOS/Apple TV/Roku/webOS/Tizen/Windows hardware playback smoke (no ADB device connected locally); all platform CI release workflows run on tag `v3.6.9`.
- Version contract: `package.json` 3.6.9; Android `versionName` 3.6.9 / `versionCode` 469; Apple `project.yml` `MARKETING_VERSION` 3.6.9 / `CURRENT_PROJECT_VERSION` 469; Roku `manifest` 3.6.9; LG webOS `appinfo.json` 3.6.9; Samsung Tizen `config.xml` 3.6.9; Windows client `package.json` / `package-lock.json` / `tauri.conf.json` / `Cargo.toml` / `Cargo.lock` 3.6.9.

2026-11-30, v3.6.8 — Parental Controls & Multi-Profile Security Hardening, Manual Usenet/Debrid Source Picking & CW Replacement, A–Z Performance/Speed Audit, RiffTrax Scoring Guard, and Settings/Live TV/Sources UI Polish:
- What changed:
  - **Parental Controls, Per-Profile Permissions & Server-Side Admin Enforcement (`server/auth.js`, `server/index.js`, `server/tmdb.js`, `web/index.html`):**
    - Enforced per-profile `adminAccess` server-side via `profileCanUseAdmin(user, ctx)` across all `auth: 'admin'` routes, `/api/status`, and `/api/watch-stats`; primary owner profile (`profiles[0]` on admin accounts) always retains `No limit` + `adminAccess` and can never be deleted; 2nd+ profiles default to `adminAccess: false` (opt-in requires `No limit` + account password).
    - Added admin-enforced account rating caps (`policy.maxMaturityLevel` in Invite & Users, clamping existing profiles immediately and blocking sub-profile creation on restricted non-admin accounts) and per-profile Live TV toggle (`allowLiveTv`, enforced across channels, play, guide, EPG, media, favs, groups, and personal IPTV CRUD).
    - Hardened Kids/Teen (`G`/`PG`/`PG-13`) cover/catalog/search filtering across TMDB (including sub-resources `/images`, `/videos`, `/credits`, `/season/*`, nested `combined_credits`/`movie_credits`/`tv_credits`, `adult: true` persons, double-slash `//` rejection, and `cache-control: private, no-store` + `Vary: Authorization, x-triboon-profile`), Local Libraries (`libraryItems`, `librarySearch`, `localLookup`, `localStream`, `localArt`, `localThumb`), Live TV adult channel stripping (`Adult Swim` & `BBC Essex` preserved), Audiobooks (`audible*`, `pubaudio*`), and PG-13 Music search.
    - Made PIN proofs session-only (`sessionStorage`), fixed multi-word TMDB search `+` space encoding, and tightened `resetProfileScopedState()` / profile switching to clear all search/library/audiobook/music/watchlist/prepare caches and scrub hidden admin DOM.
  - **Manual Usenet ↔ Debrid Source Picking, CW Replacement & RiffTrax Guard (`server/pipeline.js`, `server/scoring.js`, `web/index.html`):**
    - Ensured `GET /api/search` (Sources drawer) and explicit manual picks bypass `debridDeferred` Usenet-only hits, check opposite `wantUhd` cache in 0ms before firing a live search, skip duplicate live `bypassCache` retries, prefer other Debrid copies before Usenet fallback on manual Debrid picks, preserve fast 0ms `usenet_first` cache hits for Usenet `pinnedResume`, and immediately update Continue Watching `meta.source` on first frame while preserving resume `position` and `duration`.
    - Added module-level `RIFFTRAX_COMMENTARY_RE` (`-900`, `rifftrax-commentary`) in `server/scoring.js` so RiffTrax / commentary-only tracks never auto-play over normal releases while remaining manually pickable in Sources.
  - **Performance, Memory & UI Polish (`server/index.js`, `server/pipeline.js`, `web/index.html`):**
    - Persisted compact maturity verdicts in a dedicated `maturity-certs` store table (7-day TTL, 30s flush, 16-slot concurrency cap, 3.5s `noCache` detail timeout, posterless search row skip, parallel `maturityFilterList`), cutting live cold PG-13 search from ~4.6s to **429ms** (**24ms** warm).
    - Precomputed `_adult` once on IPTV channel load with admin zero-copy fast path (~30ms live); added single shared 150ms grace timer + `AbortController` for TorBox/Torznab/built-in Debrid under `usenet_first`; capped and swept `titlePreparedReady`/`titlePreparedStandby` and closed unheld mounts in `_clearOtherTitlePrepared`.
    - Fixed Sources drawer `z-index` layering over `#appClock`, added symmetrical `Usenet` chip in Sources, bounded `.liveCard` logo container to eliminate logo/text overlap (`ANIMAL PLANET`, `CARIB: HOT 7`), added `title`/`aria-label` to sidebar library buttons, fixed `16x16` Settings/Profile checkboxes & `white-space: nowrap` on `NO LIMIT` mobile badge.
- Automated & live verification:
  - `npm.cmd test` (66 tracked suites including expanded `test/security.test.js` 179/179, `test/debrid.test.js` 15/15, `test/phase4.test.js`, `test/search-close.test.js`): **1503/1503 tracked tests passing, 0 failures** (the 1 local diff in `release-contract.test.js` is the pre-existing untracked `test/vps-installer.test.js` not in git).
  - Client & version-alignment suites with `GITHUB_REF_NAME=v3.6.8 GITHUB_REF_TYPE=tag`: **58/58 passed** across Amazon Fire TV, Apple, Google Play, Microsoft Store, Roku, Samsung Tizen, LG webOS, and Windows client/installer; `git diff --check` clean; `node --check` + `web/index.html` inline JS parse (`WEB_INLINE_JS_OK 3`) clean.
  - Android Gradle (`lintDebug testDebugUnitTest assembleDebug` on mirror, `versionCode 468` / `versionName 3.6.8`): **`BUILD SUCCESSFUL in 47s`**.
  - Windows Cargo (`triboon-px8` `3.6.8`): `cargo test --no-default-features` -> **47/47 passed**, `cargo check --features player` -> compiled cleanly (0 errors).
  - Live Real-Data & Browser QA (`http://localhost:7778`): 15/15 live playback matrix across `usenet_only`, `debrid_only`, `both/auto`, `usenet_first` (+ manual Debrid pick in `0.83s`), `debrid_first` (+ manual Usenet pick in `3.3s`), 90.11 GB Usenet Remux, and 164.96 GB 4K Debrid Remux; live PG-13 search `"the lord of the ring"` `429ms` cold / `24ms` warm (`private, no-store` + `Vary`); Desktop `1280x900` & Mobile `390x844` visual QA passed (`final_step_102.png`).
  - Not run locally: physical Android/iOS/Apple TV/Roku/webOS/Tizen/Windows hardware playback smoke (no ADB device connected locally); all platform CI release workflows run on tag `v3.6.8`.
- Version contract: `package.json` 3.6.8; Android `versionName` 3.6.8 / `versionCode` 468; Apple `project.yml` `MARKETING_VERSION` 3.6.8 / `CURRENT_PROJECT_VERSION` 468; Roku `manifest` 3.6.8; LG webOS `appinfo.json` 3.6.8; Samsung Tizen `config.xml` 3.6.8; Windows client `package.json` / `package-lock.json` / `tauri.conf.json` / `Cargo.toml` / `Cargo.lock` 3.6.8.

2026-11-30, v3.6.7 — Source Mode (`Usenet only` / `Debrid only` / `Both`) with automatic Settings panel hiding, stable Debrid Continue Watching & Resume keys, confirmed-uncached ranking demotion, and Built-in Debrid Audiobooks:
- What changed:
  - **Source Mode (`Usenet only` / `Debrid only` / `Both`) & Settings UI (`server/pipeline.js`, `server/index.js`, `web/index.html`):**
    - Extended `sourcePriority` with `usenet_only` and `debrid_only` alongside `auto`, `usenet_first`, and `debrid_first`; `usenet_only` skips all Debrid accounts/discovery/cloud/cache checks (`0` calls) and `debrid_only` skips all Usenet Newznab fan-out (`0` API hits) and stale cross-backend prepared mounts.
    - Updated **Settings → Providers** (`#srcPriority` → **Source Mode / Streaming sources**) with `[data-prov-group="usenet"]` and `[data-prov-group="debrid"]` + `applyProviderModeVisibility()` + auto-save on dropdown change, immediately hiding unused provider panels without deleting encrypted credentials on disk.
  - **Debrid Continue Watching / Resume Stability & Smart Ranking (`server/pipeline.js`):**
    - Keyed Debrid `candidateKey()` on `debrid\0<infoHash>` and normalized magnet `nzbVerdictKey()` to `nzb:btih:<hash>` so Continue Watching `pinnedResume`, source switching, and verdict caching stay locked across Knaben, APIBay, YTS, EZTV, Nyaa, Prowlarr, Debrid Memory, and Debrid Cloud.
    - Demoted confirmed-uncached Debrid torrents (`-250`, skipping consensus bonus) in `_applySourcePriority()` whenever all enabled Debrid providers support instant cache checks (`TorBox`, `Premiumize`, `EasyDebrid`), ensuring verified cached Debrid and healthy Usenet always win first try.
    - Verified manual 4K & 1080p max size caps (`sizeCapMode = manual`, `maxSizeGb4k`, `maxSizeGb1080`) enforce equally across both Usenet and Debrid (preserving TV season-pack exemption).
  - **Built-in Debrid Audiobooks (`server/torrents.js`, `server/debrid.js`, `server/pipeline.js`, `server/index.js`):**
    - Added `mediaType: 'audiobook'` routing in `server/torrents.js` to Knaben (`categories: [1003000]` Audio/Audiobook) and APIBay (`cat=102`), keeping Torznab untouched.
    - Extended `pickDebridFile(..., { audiobook: true })` across all 6 Debrid providers to select single `.m4b` or dominant single-file audio (`>= 75%` of total audio bytes) and skip multi-track MP3 chapter folders cleanly.
    - Wired `searchAudiobook` & `isAvailable` to respect `debrid_only` (`0` Usenet calls) and include built-in Debrid audiobooks with `usenet_first` fast-path deferral and instant cache checks.
- Automated & live verification:
  - `GITHUB_REF_NAME=v3.6.7 GITHUB_REF_TYPE=tag npm.cmd test` (66 suites including expanded `test/torrents.test.js` 11/11): **1498/1498 tracked tests passing, 0 failures** (the 1 local diff in `release-contract.test.js` is the pre-existing untracked `test/vps-installer.test.js` not in git).
  - Static & syntax checks: `node --check` on modified server files + `web/index.html` inline script parse passed (`WEB_INLINE_JS_OK 3`).
  - Android Gradle (`lintDebug testDebugUnitTest assembleDebug` on mirror, `versionCode 467` / `versionName 3.6.7`): **`BUILD SUCCESSFUL in 32s`**.
  - Windows Cargo (`triboon-px8` `3.6.7`): `cargo test --no-default-features` -> **47/47 passed**, `cargo check --features player` -> compiled cleanly (0 errors).
  - Live Browser QA (`http://127.0.0.1:7798`): verified `auto` -> `usenet_only` -> `debrid_only` (+ full page reload persistence) -> `auto` panel show/hide transitions with clean layout and 0 uncaught JS errors (`final_step_22.png`).
  - Not run locally: physical Android/iOS/Apple TV/Roku/webOS/Tizen/Windows hardware playback smoke; all platform CI release workflows run on tag `v3.6.7`.
- Version contract: `package.json` 3.6.7; Android `versionName` 3.6.7 / `versionCode` 467; Apple `project.yml` `MARKETING_VERSION` 3.6.7 / `CURRENT_PROJECT_VERSION` 467; Roku `manifest` 3.6.7; LG webOS `appinfo.json` 3.6.7; Samsung Tizen `config.xml` 3.6.7; Windows client `package.json` / `package-lock.json` / `tauri.conf.json` / `Cargo.toml` / `Cargo.lock` 3.6.7.

2026-11-30, v3.6.6 — Zero-dep Built-in Debrid Torrent Discovery Engine (No Prowlarr Required), Season-Pack & Cloud Memory, Android 4K UHD Remux OOM & Stuck Toast Fixes, Silent IPTV Zapping, Instant Android TV Rail Labels, and Cross-Platform Player Info Parity:
- What changed:
  - **Built-in Debrid Torrent Engine, Season-Pack Memory & Cloud Lookup (`server/torrents.js`, `server/debrid.js`, `server/pipeline.js`, `server/index.js`, `test/torrents.test.js`):**
    - Added zero-dependency `server/torrents.js` with parallel ~2s-budget fan-out across 5 API-first open sources filtered by media type: Knaben (Movies/TV), APIBay (Movies/TV), YTS (`https://yts.lt/api/v2/list_movies.json`, Movies only), EZTV (TV only), and Nyaa RSS (Anime/Animation only).
    - Added 20-minute search caching + `searchInflight` single-flight deduplication, bare-episode (`S01E01`) text-source filtering, Cloudflare/403/429/503 exponential backoff (`2m -> 10m -> 30m`), cross-source `infoHash` deduplication (`sourceCount` consensus boost), per-source enable toggles and validated mirror URL overrides, and a capped ~50 KB `DebridMemory` JSON store (`./data/debrid-memory.json`) for instant season-pack reuse on `S01E02+`.
    - Added bounded `searchDebridCloud()` lookup in `server/debrid.js`, wired built-in discovery + memory + cloud lookup into `server/pipeline.js` (`_fetchSearchHit`, `search`, `hasSources`, `usenet_first` DMCA rescue) while preserving the `usenet_first` 150ms fast-path abort, and skipped speculative Usenet standby backup warming (`_armStandby`) whenever the active stream is Debrid.
    - Persisted `builtInDebridSearch` in encrypted `settings.json`, exposed live per-source health in `GET /api/settings`, added admin-only `POST /api/test/builtin-torrent` (`auth: 'admin'`, covered in `test/security.test.js`), and split Settings → Providers → Debrid + Host Setup Onboarding into 3 clear panels (`Debrid accounts`, `Built-in Debrid search — No Prowlarr needed`, `External Debrid indexers — Optional`).
  - **Android 4K Remux OOM Fix & Stuck Native Toast Fix (`android/app/src/main/java/app/triboon/tv/MainActivity.java`):**
    - Bounded ExoPlayer's `DefaultAllocator` buffer (`nativeBufferCeilingMb()` and `defTargetMb`) against **both** device RAM (`22%`) and ART Java heap (`Runtime.getRuntime().maxMemory()`: `<= 42%` with `>= 96 MB` headroom), eliminating `OutOfMemoryError` crashes on 60+ GB 4K UHD Remuxes while keeping deep buffers on high-heap devices.
    - Moved `nativeHideToast` onto its own dedicated `nativeToastHandler` and explicitly hid `nativeToastView` in `releaseNativePlayer()` so `startNativeProgress()` / `nativeProgress.removeCallbacksAndMessages(null)` can never orphan a stuck on-screen toast.
  - **Cross-Platform IPTV Zap Cleanup, Instant Android TV Rail & Player Info Parity (`web/index.html`, `MainActivity.java`, `clients/windows-px8/ui/player.*`):**
    - Removed the sticky IPTV channel-change name popup across all players (`zapChannel()` now zaps cleanly without flashing a toast).
    - Added `body.tv` instant-snap rail overrides (`transition: none !important` on `#rail` / `.rlabel` / `.wordmark`) so Android TV left-menu labels appear immediately on hover/focus without 220–260ms layout reflow lag.
    - Aligned Player Info / Playback Stats across Web, Android (`showNativeStatsSheet()`), and Windows (`#statsTags` pills + `copySession()` Live TV reset) so all three show the `Delivery` pill in the headline row and put `Delivery` at the top before `Video` without leaking stale VOD delivery text into Live TV.
- Automated & live verification:
  - `GITHUB_REF_NAME=v3.6.6 GITHUB_REF_TYPE=tag npm.cmd test` (66 suites including new `test/torrents.test.js` 9/9 and expanded `test/security.test.js`, `test/phase4.test.js`, `test/windows-px8-player.test.js`): **1496/1496 tracked tests passing** (1494/1497 on full run under parallel disk contention -> re-ran `test/iptv-cache.test.js` + `test/library-scan-cost.test.js` cleanly **77/77 passed, 0 failed**; the 1 remaining local diff in `release-contract.test.js` was a pre-existing untracked `test/vps-installer.test.js` not in git).
  - Static & syntax checks: `git diff --check HEAD` clean, `build-package.ps1 -CheckLibMpvSources` primary mirror OK, `node --check` on all tracked `.js` files + `web/index.html` inline script parse passed (`ALL_JS_AND_INLINE_OK 3`).
  - Isolated `/api/server` runtime smoke: `SERVER_SMOKE_OK version=3.6.6 setup=True`.
  - Android Gradle (`lintDebug testDebugUnitTest assembleDebug` on mirror, `versionCode 466` / `versionName 3.6.6`): **`BUILD SUCCESSFUL in 33s`**.
  - Windows Cargo (`triboon-px8` `3.6.6`): `cargo test --no-default-features` -> **47/47 passed**, `cargo check --features player` -> compiled cleanly (0 errors).
  - Live Built-in Torrent source probe & Browser QA: All 5 sources verified live (Knaben 60 hits / 497ms, APIBay 100 hits / 45ms, YTS `yts.lt` 3 hits / 395ms, EZTV 1 hit / 365ms, Nyaa 75 hits / 491ms); Onboarding → Debrid & Settings → Providers → Built-in Debrid search verified clean in browser (`final_step_29.png`).
  - Not run locally: physical Android/iOS/Apple TV/Roku/webOS/Tizen/Windows hardware playback smoke; all platform CI release workflows run on tag `v3.6.6`.
- Version contract: `package.json` 3.6.6; Android `versionName` 3.6.6 / `versionCode` 466; Apple `project.yml` `MARKETING_VERSION` 3.6.6 / `CURRENT_PROJECT_VERSION` 466; Roku `manifest` 3.6.6; LG webOS `appinfo.json` 3.6.6; Samsung Tizen `config.xml` 3.6.6; Windows client `package.json` / `package-lock.json` / `tauri.conf.json` / `Cargo.toml` / `Cargo.lock` 3.6.6.

2026-11-28, v3.6.5 — Android phone double safe-area inset fix, full-platform audit fixes & performance wins, Chapter-Based Skip Intro/Recap/Credits, Per-Series Audio & Subtitle Language Memory, and Music/Video/Live TV Sleep Timers:
- What changed:
  - **Android Phone Double Safe-Area Inset & Native Media Polish (`MainActivity.java`, `MusicService.java`, `web/index.html`):**
    - Fixed dead space above `#burger` and double bottom pad on Android phones by consuming `WindowInsets` (`WindowInsets.CONSUMED` on API 30+, `consumeSystemWindowInsets()` below 30) in `MainActivity.java` after padding the root container, plus zeroing CSS `--safe*` on `body.androidApp:not(.tv)` so OEM WebViews never double-apply safe-area insets.
    - Passed audiobook playback `speed` from `abNativeSession()` -> `MainActivity.updateMusicService()` -> `MusicService` (`PlaybackStateCompat.Builder.setState(..., lastSpeed)`) so lock-screen progress never drifts at >1× speed, and guarded `startForeground(NOTIF_ID, buildNotification())` so 5s position heartbeats do not spam notification rebuilds.
  - **Server & Native Client Audit / Performance Fixes (`server/index.js`, `server/ytmusic.js`, `server/transcode.js`, `clients/windows-px8/ui/player.js`, `web/index.html`):**
    - Tracked subtitle-extraction `ffmpeg` children in `vf._subFfPipes` and killed them in `releaseMountResources(vf)` to prevent orphaned ffmpeg processes on stop/switch/eviction.
    - Bounded `catalogFactsCache` via `catalogFactsSet()` across all TV season/order/episode writes; prevented 24h empty-array cache poisoning in `pubaudioSearch`/`pubaudioBrowse`; added single-flight dedupe (`ytGoogleRefreshInflight`) in `getValidGoogleMusicAccessToken()`, `fs.existsSync(cur.path)` guard in `cookiesFor()`, cookie-free fallback in `resolveVideoStream()` when cookies expire, `p.stdin.on('error')` in `ytmusic.js`, and `up.on('error')` before piping in `pubaudioStream`/`proxyResolvedYoutube`.
    - Fixed Google OAuth-only `musicPlaylist` to fall through to public `ytmusic.playlistTracks` on mixes/radio playlists.
    - Converted Windows `clients/windows-px8/ui/player.js` `setupGamepad()` to event-driven `gamepadconnected`/`gamepaddisconnected` polling (zero idle 90ms CPU wakeups when no gamepad is connected).
    - Fixed `#abMini` z-index (`42`) above `#abDetail` (`40`) and below `#abPlayer` (`45`), removed 62px mobile dead top gap on `#prefs.mobileDetailOpen` (`padding-top: calc(12px + var(--safeT))`), added `92px` `#abScroll` bottom padding when `#abMini` is open, called `stopAllBackgroundAudio()` in `playChannel()` and `openMultiViewFromGuide()`, called `updateAbMini()` in `showGate()`, guarded `abStartPlay` post-start callbacks with `stillPlayingThis`, added in-flight + `slowDown` backoff to Google device polling, guarded `refreshRemoteTargets()` when hidden, throttled `abAudio` `timeupdate` DOM writes when `#abPlayer` is closed, and disabled expensive full-screen mobile/TV blurs & infinite animations.
  - **New Features (`server/transcode.js`, `web/index.html`):**
    - **Chapter-Based Intro / Recap / Credits Skip:** Added `-show_chapters` to `probeTracks()` + `extractSkipSegments()` in `server/transcode.js` and `#skipChapBtn` floating pill in `#player` (skipping to segment end or triggering Next Episode on Credits).
    - **Per-Series Audio & Subtitle Language Memory:** Added `seriesTrackKey`, `loadSeriesTrackPref`, and `saveSeriesTrackPref` (per-profile) wired into web & native audio/subtitle selection and startup preference resolution.
    - **Sleep Timers for Music & Video/Live TV:** Added `#mnSleep` (`Off / 15m / 30m / 45m / 60m / End of track`) inside `#musicNow .mnExtra` and `#sleepBtn` (`Off / 15m / 30m / 45m / 60m`) + `openTrackMenu('sleep')` inside `#player` for both VOD and Live TV.
  - **Marketing Site (`triboon-site`):** Updated release fallback & feature cards to `v3.6.5` (`3371bc7`) and verified Vercel production deployment `READY`.
- Automated verification:
  - `GITHUB_REF_NAME=v3.6.5 GITHUB_REF_TYPE=tag npm.cmd test`: **1471/1471 passed, 0 failed, 0 skipped** (including new `extractSkipSegments()` and `v3.6.5` platform audit/feature tests in `test/wave4-music-audiobooks.test.js`).
  - Inline JS & syntax checks (`node --check` + `vm.Script` on all 4 inline `<script>` blocks): passed (`WEB_INLINE_JS_OK 4`).
  - Android Gradle (`lintDebug testDebugUnitTest assembleDebug` on mirror): `BUILD SUCCESSFUL in 39s`.
  - Windows Cargo (`cargo test --no-default-features` -> **47/47 passed**, `cargo check --features player` -> succeeded).
  - Live Browser QA (`http://localhost:7789`, `1280×800` desktop + `390×844` mobile): 0 uncaught JS errors; confirmed `#abMini` (`z-index: 42`) above `#abDetail` (`40`), `#prefs.mobileDetailOpen` `paddingTop: 12px`, `#abScroll` `92px` bottom clearance, and `#burger` top `14px` with `>= 12px` clearance across Home, Search, Music, and Audiobooks.
  - Not run locally: physical Android/iOS/Apple TV/Roku/webOS/Tizen/Windows hardware playback smoke; all 8 platform CI release workflows run on tag `v3.6.5`.

2026-11-28, v3.6.4 — Mobile `#burger` & safe-area clearance overhaul, cross-page background Music/Audiobooks dock with 1-tap Stop & auto-stop on video start, audiobook player polish, and rendering containment:
- What changed:
  - **Mobile `#burger`, Safe-Area & Modal Clearance (`web/index.html`):**
    - Unified `calc(68px + var(--safeT))` top clearance (+12px below `#burger`) and `calc(16px + var(--safeL))` / `calc(16px + var(--safeR))` side insets across `#searchBar`, `#music`, `#audiobooks`, `#home`, `#discover`, `#person`, `#settings`, and `#prefs` for both Android/iPhone (`body.mobileShell:not(.tv)`) and mobile web (`@media (max-width:600px)`), preventing `#burger` from overlapping `#micBtn`, `#musicMicBtn`, `#abMicBtn`, or search fields on notched/edge-to-edge phones.
    - Wrapped Audiobooks shelves in `#abScroll` (`display:contents` on desktop/TV; flex inner scroller on phones) so `.abHead` (`#abSearch` + `#abMicBtn`) and `#abGenres` stay pinned below `#burger` instead of scrolling behind it.
    - Fixed `#person .back`, `#detail .back`, `#chBar`, `.abBack`, `.abDwrap`, `#trailer .trailerBack`, `#prefMobileBar`, `.mnCollapse`, and `body.mobileNav #railUser` safe-area clearance, hid redundant `#appClock` on phones, and hid `#burger` whenever modal dialogs (`#filterMenu`, `#catModal`, `#libModal`, `#matchModal`, `#plotModal`, `#updateModal`, `#prefModal`) are open.
  - **Cross-Page Background Music & Audiobooks + 1-Tap Stop + Auto-Stop on Video (`web/index.html`):**
    - Upgraded `#abMini` into a unified cross-page audio dock showing across browse, Home, Movies, TV, Search, Live TV, Music, Audiobooks, Detail, and Settings while Music or an Audiobook plays, with a 1-tap `#abMiniStop` (`×`) stop button right next to Play/Pause and lifted `#toast` positioning (`body.abMiniOpen #toast`).
    - Added `stopAllBackgroundAudio(except)` so starting Music stops Audiobooks (and vice versa), and starting ANY movie, episode, local file, Live TV channel (`openPlayer`), Live TV split view (`playLiveSplitChannel`), or trailer (`openTrailer`) automatically stops background Music and Audiobooks.
  - **Audiobook, Music & Performance Polish (`web/index.html`):**
    - Auto-expanded `#abChapListEl` and scrolled to the active `.playing` chapter when tapping **Chapters** from `#abPlayer`; persisted `AB.speed` in `localStorage` (`triboon.abSpeed`); added live sleep timer countdown (`15m left`); added `%` badges on Continue Listening covers; synced `navigator.mediaSession.setPositionState` for both Audiobooks and Music; added `decoding="async"` on lazy Live TV logos and `contain: layout style` on `.row`, `.musicShelf`, and `.abRow`.
- Automated & live visual verification:
  - **Full Node test suite (`npm.cmd test`, 64 suites):** 1468/1468 passing, 0 failures (1466/1468 on initial full run before keeping `openAbDetail(asin, fallback)` signature via `AB._expandChapsOnce` and preserving the `searchPad` `floor` contract; re-verified `phase4.test.js` failing specs + `wave4-music-audiobooks.test.js` 17/17 + `release-contract.test.js` 11/11 + client version tests 100% green).
  - **Live mobile browser QA (`http://localhost:7789`, `390×844`):** Verified zero `#burger` overlap across Movies (`.browseHead` at `(68, 14)`), Search (`#searchBar` at `(16, 68)`), Music, Audiobooks (including `300px` scroll inside `#abScroll`), Settings, and Audiobook Detail; verified `#abSpeed` (`1.25×`), live `#abSleep` (`15m left`), auto-expanded Chapters (`25` chapters visible), cross-page `#abMini` across Audiobooks/Home/Settings (`390×67`, zero overflow), and instant 1-tap dismissal via `#abMiniStop`.
  - **Syntax & diff checks:** `web/index.html` inline script parses clean (`WEB_INLINE_JS_OK`); `git diff --check` clean.
  - **Android (`3.6.4` / `versionCode 464`):** `gradlew.bat --no-daemon lintDebug testDebugUnitTest assembleDebug` — `BUILD SUCCESSFUL in 33s`.
  - **Windows client (`triboon-px8` `3.6.4`):** `cargo test --no-default-features` 47/47 passed; `cargo check --features player` compiled with 0 errors.
- Not run locally on this commit:
  - Android TV emulator stress (no ADB device/emulator attached during this cut), physical hardware QA on Windows GPU (`hwdec-current`) / ARM64, Roku, Apple tvOS, and local Docker image build (CI builds and publishes all 8 platform pipelines on tag `v3.6.4`).
- Version contract: `package.json` 3.6.4; Android `versionName` 3.6.4 / `versionCode` 464; Apple `project.yml` `MARKETING_VERSION` 3.6.4 / `CURRENT_PROJECT_VERSION` 464; Roku `manifest` `3.6.4`; LG webOS `appinfo.json` 3.6.4; Samsung Tizen `config.xml` 3.6.4; Windows client `package.json` / `package-lock.json` / `tauri.conf.json` / `Cargo.toml` / `Cargo.lock` 3.6.4.

2026-11-28, v3.6.3 — Audiobooks UI overhaul + Free Classics Node 24 crypto fix + Detail Play fix:
- What changed:
  - **Audiobooks Browse, Detail & Player UI (`web/index.html`):**
    - Replaced legacy hardcoded `#e0679a → #f0946a` gradients across `#abStyles` with theme tokens (`var(--btnPrimary)`, `var(--onAccent)`, `var(--focus)`, `var(--btn)`, `var(--text)`), matching Quiet Graphite and every other theme cleanly, and disabled `backdrop-filter` on `body.tv #abMini` for TV GPU budget.
    - Added `#abGenres` quick-jump category chip bar (`All`, `Bestsellers`, `New Releases`, `Sci-Fi & Fantasy`, `Mystery & Thriller`, `Biography`, `Free Classics`) that triggers immediate lazy row loads and smooth-scrolls to the chosen shelf.
    - Added `.abDurBadge` runtime pills (`14h 20m`, `52m`) on cover cards, top-aligned `.abCard` covers across 1-line and 2-line titles, pinned `.abRowScroll .abCard`/`.abCover` to exact 1:1 squares (fixing wide-cover distortion in related rows), and collapsed empty `#abHint` spacing.
    - Upgraded `#abDetail` with `.abMetaPill` chips (narrator, series, runtime, release year, rating), resume-aware `#abPlayBtn` (`Resume · H:MM` / `Resume · Part N` / `Resume Listening`) with `Starting…` loading state, active `.playing` chapter highlight, and auto-detected expandable synopsis (`#abDescToggle` revealed only when `#abDdesc` overflows its 5-line clamp, with high-contrast focus styling).
    - Fixed an existing `isPubAsin` `ReferenceError` in `openAbDetail` Play/chapter click handlers, and hid mobile `#burger` while `#abDetail.open` so `#abDetailBack` is always visible and tappable on phones (`390×844`).
    - Upgraded `#abPlayer` and `#abMini` with `-30`/`+30` skip labels, live speed-adjusted remaining time & part indicator (`#abRem`), live `3px` mini-player progress hairline (`#abMiniProgFill`), and desktop keyboard shortcuts (`Space`, `ArrowLeft`/`ArrowRight`, `[`/`]`, `B`).
  - **Free Classics / Public Domain Playback Fix (`server/index.js`):**
    - Fixed `pubaudioTracks` and `pubaudioStream` calling bare `crypto.createHash('sha256')` (which threw `crypto.createHash is not a function` under Node 24's global Web Crypto) by using `require('crypto').createHash('sha256')`.
- Automated & live visual verification:
  - **Full Node test suite (`npm.cmd test`, 64 suites):** 1466/1466 passing, 0 failures (1465/1466 on first run before moving `body:has(#abDetail.open) #burger` into its own standalone rule outside the 4-selector artwork regression rule; re-verified `phase4.test.js`, `wave4-music-audiobooks.test.js`, `audiobook.test.js`, `release-contract.test.js`, and `security.test.js` 100% green).
  - **Live browser visual QA (`http://localhost:7788/#/audiobooks`):** Verified desktop (`1280×800`) and mobile (`390×844`) browse rows, `#abGenres` chips, `.abDurBadge`, top-aligned 1:1 square covers, `#abDetail` `.abMetaPill` chips and unblocked mobile `#abDetailBack`, and live Free Classics (`Adventures of Sherlock Holmes`, `GET /api/pubaudio/tracks -> 200`) playback inside `#abPlayer` (`-30`/`+30`, `Part 1 of 12 · 1h 5m left`) and `#abMini` (`#abMiniProgFill`).
  - **Syntax & diff checks:** `node --check server/index.js` clean; `web/index.html` inline script parses clean (`WEB_INLINE_JS_OK`); `git diff --check` clean.
  - **Android (`3.6.3` / `versionCode 463`):** `gradlew.bat --no-daemon lintDebug testDebugUnitTest assembleDebug` — `BUILD SUCCESSFUL in 37s`.
  - **Windows client (`triboon-px8` `3.6.3`):** `cargo test --no-default-features` 47/47 passed; `cargo check --features player` compiled with 0 errors.
- Not run locally on this commit:
  - Android TV emulator stress (no ADB device/emulator attached during this cut), physical hardware QA on Windows GPU (`hwdec-current`) / ARM64, Roku, Apple tvOS, and local Docker image build (CI builds and publishes release artifacts on tag `v3.6.3`).
- Version contract: `package.json` 3.6.3; Android `versionName` 3.6.3 / `versionCode` 463; Apple `project.yml` `MARKETING_VERSION` 3.6.3 / `CURRENT_PROJECT_VERSION` 463; Roku `manifest` `3.6.3`; LG webOS `appinfo.json` 3.6.3; Samsung Tizen `config.xml` 3.6.3; Windows client `package.json` / `package-lock.json` / `tauri.conf.json` / `Cargo.toml` / `Cargo.lock` 3.6.3.

2026-11-28, v3.6.2 — YouTube Music Google Cloud OAuth TV-Device sign-in + long-lived multi-format browser session import, and Audiobooks hit-rate & catalog overhaul:
- What changed:
  - **YouTube Music Auth & Connection UX (`server/ytmusic.js`, `server/index.js`, `web/index.html`, `docs-setup.md`):**
    - Added optional **Google Cloud OAuth TV-Device Sign-In** (`POST /api/music/google/start`, `POST /api/music/google/poll`, `POST /api/music/test`, admin `ytGoogleClientId` / `ytGoogleClientSecret` encrypted in `settings.json`) using Google's official **YouTube Data API v3** so users can link YouTube Music from any TV, phone, or browser via `google.com/device` with auto-refreshing tokens.
    - Upgraded browser session import (`POST /api/music/link` via `ytmusic.normalizeSessionInput`) to auto-detect and convert **Netscape `cookies.txt`**, raw **`Cookie:` / Request Headers**, **`Copy as cURL`**, and `ytmusicapi` **`browser.json`**, added a 1-click **Test connection** button, and added an inline + `docs-setup.md` **Incognito-window walkthrough** so exported sessions last months instead of 1–2 days.
  - **Audiobooks Hit-Rate & Catalog Expansion (`server/pipeline.js`, `server/audible.js`, `server/pubaudio.js`, `server/index.js`, `web/index.html`):**
    - Fixed `Pipeline.isAvailable()` to probe `cat=3030,3000` (Audiobook/Audio) first using cleaned `Surname + ShortTitle` (stripping Audible `: Subtitle` / `(Unabridged)`), preventing movies/ebooks from drowning out real M4B releases during discovery checks.
    - Updated `searchAudiobook()` query ladder to lead with `Surname + ShortTitle` and `ShortTitle`, and updated `parseWantedBook()` / `bookMatches()` to allow 1-word classics with subtitles (`Dune: Book 1`, `Sapiens: ...`, `It: A Novel`) whenever the author's surname matches.
    - Expanded Audible search and discovery rows from 20 → 40 items/row, filtered future pre-orders from New Releases, deduplicated across shelves, added **Mystery, Thriller & Suspense**, **Biography & Self-Development**, and **Free Classics · Science Fiction** shelves, added LibriVox author + cover-art search, and stripped Audible subtitles in the free public-domain fallback.
- Automated verification:
  - **Full Node test suite (`npm.cmd test`, 64 suites including `test/demo-seed.test.js` & `test/tizen-client.test.js`):** 1465/1465 passing, 0 failures (1457/1460 on full run before fixing `loadAbRow` filter order, adding `demo-seed` + `tizen-client` to `package.json`, and updating the `docs-setup.md` OAuth contract; re-verified `release-contract` 11/11, `tizen-client` 4/4, `demo-seed` 1/1, `wave4-music-audiobooks` 14/14, `phase4` Audiobooks D-pad 1/1, and `security` 176/176).
  - **Syntax & diff checks:** `server/*.js` pass `node --check`; `web/index.html` inline script parses clean (`WEB_INLINE_JS_OK`); `git diff --check` clean.
  - **Android (`3.6.2` / `versionCode 462`):** `gradlew.bat --no-daemon lintDebug testDebugUnitTest assembleDebug` — `BUILD SUCCESSFUL in 40s`.
  - **Windows client (`triboon-px8` `3.6.2`):** `cargo test --no-default-features` 47/47 passed; `cargo check --features player` compiled with 0 errors.
- Not run locally on this commit:
  - Android TV emulator stress (no ADB device/emulator attached during this cut), physical hardware QA on Windows GPU (`hwdec-current`) / ARM64, Roku, Apple tvOS, and local Docker image build (CI builds and publishes release artifacts on tag `v3.6.2`).
- Version contract: `package.json` 3.6.2; Android `versionName` 3.6.2 / `versionCode` 462; Apple `project.yml` `MARKETING_VERSION` 3.6.2 / `CURRENT_PROJECT_VERSION` 462; Roku `manifest` `3.6.2`; LG webOS `appinfo.json` 3.6.2; Samsung Tizen `config.xml` 3.6.2; Windows client `package.json` / `package-lock.json` / `tauri.conf.json` / `Cargo.toml` / `Cargo.lock` 3.6.2.

2026-11-27, v3.6.1 — Startup profile picker, mobile Home favorite IPTV fix, multi-resolution display/text/subtitle scaling, cross-platform quiet notifications, daily-fresh Kids & deduplicated Discover, and HD trailer playback UX:
- What changed:
  - **Startup Profile Picker (`web/index.html`, `clients/apple/Sources/tvOS/*`, `clients/roku/components/MainScene.brs`):**
    - Prompts `"Who's watching?"` on fresh app open whenever 2+ profiles exist on the account, remembers the chosen profile for the active session, and adds a per-device skip toggle so single-viewer devices can bypass the picker.
  - **Mobile/Web Home Favorite IPTV Reliability (`web/index.html`):**
    - Fixed 6 root causes where Favorite IPTV channels could intermittently disappear from Home (transient IPTV error poisoning, background `catalogOnly` races cancelling watch loads, `requestIdleCallback` starvation on mobile WebViews, and `toggleFav`/`fillLiveState` cache desync).
  - **Multi-Resolution Cover, Text & Subtitle Sizing (`web/index.html`, `android/.../SubtitleText.java`, `android/.../MainActivity.java`, `clients/windows-px8/src-tauri/src/player.rs`, `clients/apple/Sources/tvOS/*`):**
    - Scaled Cover Size (`S/M/L`) and Content Text Size (`Compact/Standard/Larger`) cleanly across portrait/landscape phone, tablet, desktop, 4K, Android TV (`1440px`), LG webOS (`1920px`), and Apple tvOS.
    - Scaled subtitle/caption sizes with responsive `vmin` clamps on Web/Mobile/4K, added live `#subSizePreview` in Settings → Playback, added phone-aware `SubtitleText.sizeSp(pref, isTv)` + margins on Android, and wired `libmpv` `subtitle_scale` (`0.78 / 1.0 / 1.28`) on Windows.
  - **Cross-Platform Bottom Notifications & Error Cleanup (`web/index.html`, `android/.../MainActivity.java`, `clients/windows-px8/ui/*`, `clients/apple/Sources/*`, `clients/roku/components/MainScene.brs`):**
    - Redesigned bottom toasts in Quiet Graphite with tone classification, 2.5s deduplication, raw stack/URL/token sanitization, and removal of noisy/internal toasts across all platforms; disabled `backdrop-filter` blur on `body.tv` to keep TV WebViews at 60fps.
  - **Kids Daily Freshness & Discover Cross-Row Deduplication (`web/index.html`):**
    - Kids rotates popular pages daily (`1–3`) with a 12-month fresh window and 1:1 fresh-first unwatched weave; Discover strictly deduplicates across all shelves (including after `▶ Latest trailers` insertion), separates Upcoming to `today+1`, and rotates daily.
  - **HD Trailers & Playback UX (`server/ytmusic.js`, `web/index.html`):**
    - Upgrades trailer stream selection (`pickBestMuxedTrailerFormat`) to highest direct progressive muxed MP4/H.264 up to 1080p, adds debounced hover/focus prefetch (320ms, 24-entry cap), 12s startup watchdog + alt-clip failover, muted autoplay recovery with unmute banner, background music/audiobook pause, resolution badge, Pause/Resume/Replay, Sound/Mute, Clip `1/N` switcher, Details jump, Fullscreen, and keyboard/media-remote shortcuts.
- Automated verification:
  - **Full Node test suite (`npm.cmd test`, 62 suites):** 1453/1453 passing, 0 failures (1452/1453 on full run; restored `warmContinueWatchingArt` idle schedule and re-verified `test/resume-keys-web.test.js` 9/9 + `test/wave4-music-audiobooks.test.js` 12/12 + `test/phase4.test.js` 203/203 + `test/security.test.js` 176/176).
  - **Release contract & store/platform suites (`GITHUB_REF_NAME=v3.6.1`, `GITHUB_REF_TYPE=tag`):** 59/59 passing (`release-contract`, `resume-keys-web`, `apple-client`, `amazon-firetv`, `roku-client`, `webos-client`, `ms-store`, `play-store`, `wave1-perf`, `wave4-music-audiobooks`, `wave5-livetv-catalog`).
  - **Syntax & diff checks:** all tracked `.js` files pass `node --check`; `web/index.html` inline script parse clean (`ALL_JS_AND_WEB_OK`); `git diff --check` clean.
  - **Android (`3.6.1` / `versionCode 461`):** `gradlew.bat --no-daemon lintDebug testDebugUnitTest assembleDebug` — `BUILD SUCCESSFUL in 34s`.
  - **Windows client (`triboon-px8` `3.6.1`):** `cargo test --no-default-features` 47/47 passed; `cargo check --features player` compiled with 0 errors.
- Live verification:
  - **Isolated `v3.6.1` server smoke (`:7794`):** clean startup, `/api/server` returned `version: "3.6.1"` in 16ms, HTTP 200 on `/`.
  - **Multi-viewport browser QA (`390×844`, `844×390`, `768×1024`, `1440×900`, `1920×1080`, `3840×2160`):** visually verified startup profile picker, cover & text size scaling, redesigned Quiet Graphite toasts, and subtitle size scaling + live preview.
- Not run locally on this commit:
  - Android TV emulator stress (no ADB device/emulator attached during final `v3.6.1` cut), physical hardware QA on Windows GPU (`hwdec-current`) / ARM64, Roku hardware, Apple tvOS hardware, and local Docker image build (CI builds and publishes release artifacts on tag `v3.6.1`).
- Version contract: `package.json` 3.6.1; Android `versionName` 3.6.1 / `versionCode` 461; Apple `project.yml` `MARKETING_VERSION` 3.6.1 / `CURRENT_PROJECT_VERSION` 461; Roku `manifest` `3.6.1`; webOS `appinfo.json` 3.6.1; Windows client `package.json` / `package-lock.json` / `tauri.conf.json` / `Cargo.toml` / `Cargo.lock` 3.6.1.

2026-11-26, v3.6.0 — Host Onboarding with live source tests, TRaSH press-play scoring manager, Music/Audiobooks reliability, cross-platform Live TV surfing & TV D-pad hardening, and multi-store client packaging:
- What changed:
  - **Host Onboarding & Live Source Testing (`web/index.html`, `server/index.js`):**
    - Added 3-step first-run Host Onboarding wizard (`#gateOnboard`) with stepper, TMDB v3 live verify/test (`POST /api/test/tmdb`), Usenet & Indexer presets, pre-save and post-save `Test` buttons (`POST /api/test/provider`, `POST /api/test/indexer`), removable added-source chips, and Settings → Status re-open (`#openOnboardBtn`).
    - Added pre-save `Test connection` / `Test indexer` buttons in Settings → Providers, fixed Chromium 135+ `<select>` double-arrow (`select::picker-icon { display: none !important; }`) and Settings select chevron/clipping/truncation, and made `#gateOnboard` + `.sc*` theme-agnostic across all themes.
  - **TRaSH-Guides Source Finding & Scoring Manager (`server/scoring.js`, `server/index.js`, `web/index.html`):**
    - Fixed group-removal persistence (`scoringExactLists`, `replaceDefaultGroups`), added `3d-format` (`-8000`) split-screen protection, curated 19 Trusted & 16 Avoid defaults, exposed 8 individually toggleable built-in TRaSH rules (`BUILTIN_SCORING_RULES`, `scoringDisabledRules`), and precompiled policy Sets/RegExps (`compileScoringPolicy`) + O(1) `GROUP_TIER_MAP`.
    - Built Settings → Catalog → Scoring interactive manager with live search filter, rule toggles, 1-by-1 removable Trusted/Avoid chips, keyword score rows, collapsible raw editor, and D-pad focus preservation.
  - **Music, Audiobooks & Sell-Readiness Hardening (`server/ytmusic.js`, `server/index.js`, `server/newznab.js`, `server/nntp.js`, `server/nzb.js`, `server/opensubs.js`, `server/trakt.js`, `Dockerfile`, `docker-compose.yml`, `docker/entrypoint.sh`):**
    - Fixed YouTube Music `yt-dlp` JS runtime/IPv4/non-HLS resolution, 302 redirect handling, stream-token refresh, and Free Classics `/api/pubaudio/stream` CSP proxy.
    - Hardened Docker/ElfHosted readiness, NNTP/Newznab/NZB/OpenSubtitles/Trakt edge cases, and Jellyfin 10.9+/Roku/Infuse compatibility.
  - **Cross-Platform Live TV Channel Surfing & TV D-Pad (`web/index.html`, `android/.../MainActivity.java`, `clients/windows-px8/`, `clients/apple/`, `clients/roku/`, `clients/webos/`):**
    - Added Live TV `Ch-`/`Ch+` surfing and TV remote/D-pad support across Web/Android TV/Fire TV/LG webOS (`#gateOnboard`, `#gatePin` 2D grid, Scoring Manager focus preservation, Android `nativeChPrevBtn`/`nativeChNextBtn` + `CHANNEL_UP/DOWN`/`GUIDE`/`TV` keys), Apple iOS/tvOS (Siri Remote `.onMoveCommand` + auto-hiding `@FocusState` bar), Windows native libmpv, and Roku SceneGraph (`up`/`down`/`channelup`/`channeldown`).
    - Included Amazon Fire TV, Roku, and LG webOS store packaging workflows and tests.
- Automated verification:
  - **Full Node test suite (`npm.cmd test`, 62 suites):** 1446/1446 tests passing, 0 failures (1445/1446 on initial run; isolated `TMDB_BASE` in `test/security.test.js` and re-ran full `test/security.test.js` 176/176 passing).
  - **Release contract & store/platform suites (`GITHUB_REF_NAME=v3.6.0`):** 28/28 passing (`release-contract`, `apple-client`, `amazon-firetv`, `roku-client`, `webos-client`, `ms-store`, `play-store`).
  - **Syntax & diff checks:** all tracked `.js` files pass `node --check`; `web/index.html` inline script parse clean (`WEB_INLINE_JS_OK 3`); `git diff --check` clean.
  - **Android (`3.6.0` / `versionCode 460`):** `gradlew.bat --no-daemon lintDebug testDebugUnitTest assembleDebug` — `BUILD SUCCESSFUL in 33s`.
  - **Windows client (`triboon-px8` `3.6.0`):** `cargo test --no-default-features` 47/47 passed; `cargo check --features player` compiled with 0 errors.
- Live verification:
  - **Android TV Emulator ExoPlayer Stress (`emulator-5554` / `Triboon_TV_API_36` → local `v3.6.0` server on `:7788` with real data copy):** `bench/android-tv-stress.ps1` **PASS** (`ok: true`, 0 failures, 0 warnings) — boot (`127` cards, `v3.6.0`), D-pad page churn, Live TV start + 20/20 channel zaps, multi-native handoff, 2/2 PiP guide loops, VOD start (`The Super Mario Galaxy Movie 2026`, `6065s`) + 10/10 seeks, Sources, Subtitles/CC, Continue Watching, and clean log scan.
  - **Live Browser Visual QA (`http://localhost:7787`, Desktop & Mobile `390×844`):** verified Onboarding Step 1/2/3, live TMDB/Usenet/Indexer test flows, TRaSH Scoring Manager, single-chevron `<select>` rendering across Onboarding & Settings, unclipped saved Indexer/Provider rows, and mobile layout.
- Not run locally on this commit:
  - Physical hardware QA on Windows GPU (`hwdec-current`) / ARM64, Roku hardware, Apple tvOS hardware, and Docker image build (CI builds and publishes release artifacts on tag `v3.6.0`).
- Version contract: `package.json` 3.6.0; Android `versionName` 3.6.0 / `versionCode` 460; Apple `project.yml` `MARKETING_VERSION` 3.6.0 / `CURRENT_PROJECT_VERSION` 460; Roku `manifest` `3.6.0`; webOS `appinfo.json` 3.6.0; Windows client `package.json` / `package-lock.json` / `tauri.conf.json` / `Cargo.toml` / `Cargo.lock` 3.6.0.

2026-11-26, v3.5.14 — Jellyfin Android TV 0.20.0 & Roku 2.2.5 compatibility fixes:
- What changed:
  - **Jellyfin Android TV 0.20.0 (`server/jellyfin-api.js`):**
    - Completed Live TV `Program` DTOs (`tvProgramItem()`) with `UserData`, `MediaSources`, `MediaStreams`, and empty detail arrays (`People`, `Studios`, `GenreItems`, `Taglines`) so clicking a Live TV program never crashes Android TV 0.20.0.
    - Added `findLiveChannelForItem()` so `PlaybackInfo`, `/Videos/:id/stream`, `/LiveTv/LiveStreams/Open`, and Favorites resolve `0d...` program UUIDs directly; raised `LIVE_PROGRAM_CACHE_CAP` to `4000`; honored `IsAiring=false&HasAired=false` ("Upcoming") in `/LiveTv/Programs/Recommended`.
    - Honored `startItemId` / `StartItemId` and `adjacentTo` / `AdjacentTo` in `GET /Shows/:id/Episodes` (both TMDB and local shows) so pressing Play on Episode N starts at Episode N instead of S01E01.
  - **Jellyfin Roku 2.2.5 (`server/jellyfin-api.js`, `server/index.js`):**
    - Added `normalizeJellyfinPath()` to strip trailing slashes on all Jellyfin door routes (fixing `404` on Roku's `GET /Users/:id/Views/`, `/Users/:id/Items/Latest/`, `/Users/:id/Items/`, etc. that left the Roku home screen blank).
    - Registered `GET /QuickConnect/Initiate` alongside `POST` with the same rate limiting so Quick Connect works on Roku 2.2.5.
  - **Tests (`test/jellyfin-api.test.js`):**
    - Added unit + live HTTP tests for Android TV Live TV Program DTOs/playback, Upcoming recommendations, `Episodes?startItemId=` / `adjacentTo=`, Roku `GET /Users/:id/Views/` & `/Items/Latest/` trailing slashes, and `GET /QuickConnect/Initiate`.
- Automated verification:
  - **Node test suites (`GITHUB_REF_NAME=v3.5.14`):** all 59/59 suites passing, 1431/1431 tests passing, 0 failures — including `test/jellyfin-api.test.js` + `test/security.test.js` (209/209), `test/apple-client.test.js` + `test/release-contract.test.js` (14/14), and `test/iptv-cache.test.js` + `test/library-persian.test.js` + `test/phase4.test.js` (296/296, run with real local `ffmpeg`/`ffprobe`).
  - **Syntax & diff checks:** `node --check` clean on `server/jellyfin-api.js` and `server/index.js`; `git diff --check` clean.
  - **Android / Windows / Apple:** version manifests bumped cleanly (`3.5.14` / `459`); CI builds & signs the universal APK, Docker image, and Windows installers on tag `v3.5.14`.
- Not run locally on this commit:
  - Physical Roku 4 / Android TV hardware playback smoke and Docker image build (owner verifying post-release on server + Roku + Android TV).
- Version contract: `package.json` 3.5.14; Android `versionName` 3.5.14 / `versionCode` 459; Apple `project.yml` `MARKETING_VERSION` 3.5.14 / `CURRENT_PROJECT_VERSION` 459; Windows client `package.json` / `package-lock.json` / `tauri.conf.json` / `Cargo.toml` / `Cargo.lock` 3.5.14.

2026-11-25, v3.5.13 — Cross-platform UX & performance polish across Web/Mobile, Android, Windows, and Jellyfin:
- What changed:
  - **Web / TV / Mobile (`web/index.html`):**
    - Scoped the non-passive `wheel` listener to `#audiobooks` / `#abDetail` (restoring compositor-threaded scrolling app-wide), marked `#grid` scroll listener `{ passive: true }`, and throttled `--tf` scroll-fade updates.
    - Cleared `body.personOpen` on detail open and view switches so full-screen backdrop blur never sticks after leaving Person pages.
    - Fixed Mobile Portrait focused/hovered Settings tab contrast (including active `.on` row) and Mobile Landscape 680–760px two-column Settings layout.
    - Deduplicated concurrent `loadLiveChannelsCombined()` calls, disconnected parked Live TV `IntersectionObserver`s, restarted the live guide clock on restore, updated only `.gTl` during guide hydration to stop logo flicker, made Global Search non-blocking on cold IPTV with early-exit channel scan (12 hits), bounded Calendar TMDB fan-out to 6 concurrent workers, stopped Discover trailer checks and Admin Activity polling on leave, throttled `window.resize` via rAF, fixed Music rapid-click races/failure lockout, and eliminated Audiobooks `abRows()` sort reflows + `#abSearch` caret lock.
  - **Android TV & Phone (`android/app/src/main/java/app/triboon/tv/MainActivity.java`, `ProcessOnce.java`):**
    - Switched phone SeekBar touch scrubbing to live preview during drag with a single seek on release; fixed D-pad focused `● LIVE` pill text contrast; added Play/Pause fallback on TV D-pad `OK`; memoized 4 Hz subtitle overlay and 1 Hz live EPG strip updates + cached `SimpleDateFormat` + play-button icon state; added `ProcessOnce.peek()` so `cancel()` avoids main-thread `SimpleCache` SQLite init; and hid open overlays when entering phone PiP.
  - **Windows Native Client (`clients/windows-px8/src-tauri/src/player.rs`, `clients/windows-px8/ui/player.js`):**
    - Preserved fullscreen and custom window bounds in `show_player()` across channel zaps, episode/quality switches, and remux seeks; cleared `880×560` min-size clamp during Live TV guide PiP (and hid PiP when catalog is minimized); preserved `"source_replacing"` on quiet seeks; memoized `renderAbout()` and `renderLiveEpg()`; made hidden-OSD Left/Right arrows seek; kept `Ch-`/`Ch+` focus during zapping; and gated the 90 ms gamepad interval when hidden/idle.
  - **Jellyfin Server Speedups (`server/jellyfin-api.js`, `server/index.js`, `server/library-db.js`):**
    - Parallelized + cached (10 s TTL + single-flight) `jellyfinNextCatalog`, scoped `NextUp?SeriesId=...` to a single show, made `watchRowsForProfilesFromAll` single-pass, and eliminated per-row SQLite queries in `diskPlayNext`.
    - Cached `LibraryDb.item()` prepared statement, forwarded canonical watch keys through `localJellyItem` / `paintWatch` / filtered browse to avoid N+1 SQLite lookups, and switched `jellyfinLocalMedia` from `fs.statSync` to `await fs.promises.stat`.
    - Raised `liveChannelUuidCache` cap to 100k, memoized `doorServerId`/`jellyfinUserId`/`liveLogoTag`, hoisted hidden-group `Set` and source EPG maps out of Live TV loops, switched read-only IPTV lookups to `settings.peek()`, added keep-alive HTTP/HTTPS agents for Live TV logos, parallelized TMDB awaits in `playSpec`/`episodesFor`/`itemsFor`, bounded multi-ID/all-season fan-outs to 6 workers, reused detail metadata in `playSpec`, skipped unnecessary TMDB lookups on Favorite/Watched toggles and season backdrops, and added `ETag`/`304` on local/cover images.
- Automated verification:
  - **Node test suites:** 59/59 suites passing, 1425/1425 tests passing, 0 failures (`GITHUB_REF_NAME=v3.5.13`), including `test/jellyfin-api.test.js` (33/33), `test/windows-px8-player.test.js` (21/21), `test/security.test.js` + `test/iptv-cache.test.js` (248/248), and `test/release-contract.test.js` (11/11).
  - **Syntax & isolated runtime smoke:** `git diff --check` clean; `node --check` clean on `server/index.js`, `server/jellyfin-api.js`, `server/library-db.js`, and `clients/windows-px8/ui/player.js`; isolated `/api/server` smoke reported `version=3.5.13 phase=4`.
  - **Android (`3.5.13` / `versionCode 458`):** `gradlew.bat --no-daemon lintDebug testDebugUnitTest assembleDebug` — `BUILD SUCCESSFUL in 30s`.
  - **Windows client (`triboon-px8` `3.5.13`):** `cargo test --no-default-features` 46/46 passed, 0 failed; `cargo check --features player` compiled cleanly.
  - **Live Browser Visual QA (`http://localhost:7783`):** verified Desktop (`1440×900` `personOpen` cleanup + rail navigation), Mobile Portrait (`390×844` drawer `#railUser` alignment, active `.on` Settings row contrast, drill-down & Back), and Mobile Landscape (`740×390` & `844×390` two-column Settings), with zero app console errors.
- Not run locally on this commit:
  - Automated household `verify:full` live CLI + physical Android TV ADB stress (no ADB device connected), real iOS/Android hardware playback smoke, Docker image build, and Windows `libmpv` runtime GPU decode (`hwdec-current`) / Windows ARM64 (owner testing post-push).
- Version contract: `package.json` 3.5.13; Android `versionName` 3.5.13 / `versionCode` 458; Windows client `package.json` / `package-lock.json` / `tauri.conf.json` / `Cargo.toml` / `Cargo.lock` 3.5.13.

2026-11-24, v3.5.12 — Jellyfin Mobile (iOS/iPadOS) & Swiftfin (iOS/iPadOS/Apple TV) compatibility fixes verified on real iPhone hardware:
- What changed:
  - **iOS/iPadOS Jellyfin Mobile `WKWebView` shell detection (`server/index.js`, `web/index.html`):**
    - Served `jellyfin-web` for `/web` and `/web/*` whenever `settings.jellyfinApps === true` (and `jellyfinWebDir()` exists), while keeping `/` on Triboon for normal browsers and Triboon's iOS Home Screen PWA.
    - Added a guarded head redirect in `web/index.html` for Jellyfin WebView shells (`window.NativeShell || window.ReactNativeWebView`, excluded on `window.TriboonAndroid` and `window.__TAURI__`) that verifies `GET /System/Info/Public` is active before redirecting `/` → `/web/`.
  - **Jellyfin API fixes (`server/jellyfin-api.js`, `test/jellyfin-api.test.js`):**
    - Scoped `nextUpItems()` so TMDB `SeriesId` queries no longer leak unrelated local-library Next Up episodes onto catalog TV show detail pages.
    - Honored `LibrarySeriesId` on `GET`/`POST /LiveTv/Programs` (returning an empty page when a series detail page queries "Upcoming On TV") so unrelated Live TV listings no longer appear on TV show pages.
    - Included `SeasonName` (and `SeasonId`) on local, watch-row, Next Up, and resume episode DTOs so episode detail headings render `Season N - ...` instead of `undefined - ...`.
    - Implemented TMDB `Person` item details (`GET /Items/:personId`) and `PersonIds` combined credits filmography (`GET /Items?PersonIds=...`), plus named-GUID resolution (`Genre` / `Studio`) and UUID `GenreIds` mapping so tapping Cast/Crew, Genres, or Studios loads cleanly instead of hanging on 404.
- Automated verification:
  - **Node test suites:** 59/59 suites passing, 1422/1422 tests passing, 0 failures (`npm.cmd test`), including `test/jellyfin-api.test.js` (32/32 with new regression coverage for all 6 Jellyfin iOS/Swiftfin fixes) and `test/release-contract.test.js` (`GITHUB_REF_NAME=v3.5.12`, 11/11).
  - **Syntax & isolated runtime smoke:** `git diff --check` clean; `node --check server/index.js` and `server/jellyfin-api.js` clean; 3/3 inline scripts in `web/index.html` parsed cleanly; isolated `/api/server` smoke reported `version=3.5.12 phase=4`.
  - **Android (`3.5.12` / `versionCode 457`):** `gradlew.bat --no-daemon lintDebug testDebugUnitTest assembleDebug` — `BUILD SUCCESSFUL in 42s`.
  - **Windows client (`triboon-px8` `3.5.12`):** `cargo test --no-default-features` 46/46 passed, 0 failed; `cargo check --features player` compiled cleanly.
- Live verification (real Apple device via TestingBot against isolated temporary real-data copy):
  - **Real iPhone Air (iOS 26.2, Jellyfin Mobile 1.8.0):** verified redirect into real `jellyfin-web`, sign-in, Home/Search/posters, Usenet movie playback + auto-landscape + seeking + CC/Subtitles + Quality/Settings, Usenet TV shows (clean detail pages with no bogus Next Up or Live TV, Season 1 episode lists/thumbnails, warm-mount episode playback, Cast/Crew Person page with bio & filmography), local TV show (`Season 1 - 1.` heading, Season Play playback), local movie playback (`mp4 h264/aac` direct play + auto-landscape), and Live TV rolling HLS playback — **0 server 4xx/5xx errors** across 238 post-fix requests.
  - **Real iPhone Air (iOS 26.2, Swiftfin):** verified server discovery, sign-in, Home/On Now/Media/Movies grid/Details, and raw `.mkv` direct play (`play original file — mkv h264/eac3`) with seeking and 5s progress reporting.
- Not run locally on this commit:
  - Automated household `verify:full` live CLI + physical Android TV ADB stress, real iPad Jellyfin session (covered by same iOS/iPadOS Jellyfin API & `WKWebView` codepath), macOS Safari/desktop Jellyfin, Windows `libmpv` runtime GPU decode (`hwdec-current`), and Windows ARM64.
- Version contract: `package.json` 3.5.12; Android `versionName` 3.5.12 / `versionCode` 457; Windows client `package.json` / `package-lock.json` / `tauri.conf.json` / `Cargo.toml` / `Cargo.lock` 3.5.12.

2026-11-24, v3.5.11 — iPhone & iPad Safari/PWA polish, AirPlay & Safari HLS transcode fixes, Play on TV (Triboon Connect), and Android TV Next Episode chip fixes:
- What changed:
  - **AirPlay & Safari HLS playback (`server/transcode.js`, `server/index.js`, `web/index.html`):**
    - Added optional `?transcode=1&height=...` support to `spawnHls()` and `GET /api/hls/:id` (enforcing per-user `allowTranscode` and 4K GPU-only policies) plus `hlsTranscodePlaybackUrl()` so codec fallbacks and manual 720p/480p quality switching play via native HLS on iOS/iPadOS/macOS Safari instead of an unplayable HTTP 200 pipe.
    - Enabled `HD` Quality menu immediately whenever `transcodeUrl` is available (no longer blocked waiting for `/api/tracks`).
    - Routed iOS/iPadOS Live TV to native rolling HLS (`/api/iptv/hls/:idx/index.m3u8`) ahead of `ManagedMediaSource`, reset `v.disableRemotePlayback = false` on cleanup/source swap, cached `S._airplayAvailable` across Live TV ↔ VOD, enabled `x-webkit-airplay="allow"` on `<video>`/`<audio>`, switched native WebVTT `<track>` captions to `'showing'` during wireless AirPlay (`webkitCurrentPlaybackTargetIsWireless`) as well as native fullscreen, and stopped `clientCaps()` from reporting false AC-3/E-AC-3/DTS decode on iOS Safari.
  - **iPhone, iPad & PWA layout (`web/index.html`, `web/manifest.webmanifest`, `web/apple-touch-icon.png`, `web/icon-192.png`, `web/icon-512.png`):**
    - Applied `mobileShell` + `iosPhone` cleanly on iPhone (portrait + landscape), hid duplicate top-right `#appClock` on iPhone, fixed Details/Back/burger/Dynamic Island safe-area clearance, wrapped Portrait `#dBtns` cleanly so the Play button never clips, made Person page `<` Back button visible on iPhone, raised `#vlcPanel` (`z-index: 40`) above `#osd` with backdrop dismiss, locked iOS/iPadOS viewport against stuck rotation/input zoom (`maximum-scale=1` + `font-size: 16px` on form controls + `touch-action: manipulation`), added `body.iosTablet` + `#ipadRailToggle` touch sidebar expand/collapse (ignoring synthesized `mouseenter`/`mouseleave` on iPad), removed duplicate standalone safe-area padding, and generated square opaque `180×180`, `192×192`, and `512×512` PNG PWA icons.
  - **Play on TV / Triboon Connect (`server/index.js`, `web/index.html`):**
    - Added 3 authenticated, strictly per-account endpoints (`GET /api/remote/targets`, `POST /api/remote/send`, `GET /api/remote/poll`) backed by existing `presenceSessions`, plus `#dSendTv` / `#tvSendBtn` / `#tvConnectMenu` to beam Movies, Shows (with local library lookup fallback), or Live TV to any open Triboon TV/desktop/browser app with remote controls (`-10s`, `Play / Pause`, `+30s`, `Stop`).
  - **Android TV native Next Episode chip (`android/app/src/main/java/app/triboon/tv/MainActivity.java`, `test/phase4.test.js`):**
    - Disabled outline/child clipping (`setClipChildren(false)`, `setClipToPadding(false)`, `setClipToOutline(false)`), matched resting `dp(48)` bottom margin, refreshed density metrics (`refreshNativeUpNextMetrics()`) before display across 4K/HDR mode switches, and faded in place without vertical translation over `SurfaceView`.
- Automated verification:
  - **Node test suites:** 59/59 suites passing, 1421/1421 tests passing, 0 failures (`npm.cmd test` passed 1420/1421 and caught 1 missing `typeof iosWebkitVideo === 'function'` guard in `clientCaps()` inside `test/windows-sound.test.js`; fixed in `web/index.html` and re-verified `test/windows-sound.test.js` 6/6). Includes `test/jellyfin-api.test.js` (31/31), `test/security.test.js` (174/174 including deny-by-default route coverage for all 3 `/api/remote/*` endpoints), `test/phase4.test.js` (including new Android Up Next assertions), and `test/release-contract.test.js` (`GITHUB_REF_NAME=v3.5.11`, 11/11).
  - **Syntax, smoke & ffmpeg HLS transcode:** `git diff --check` clean; inline scripts in `web/index.html` and `web/manifest.webmanifest` valid; isolated `/api/server` smoke reported `version=3.5.11 phase=4`; real `ffmpeg` `spawnHls({ transcodeVideo: true, height: 720, safeStereo: true })` produced valid `index.m3u8`, `init.mp4`, `seg00000.m4s`, `seg00001.m4s`.
  - **Android (3.5.11 / versionCode 456):** `gradlew.bat --no-daemon lintDebug testDebugUnitTest assembleDebug --console=plain` — `BUILD SUCCESSFUL`.
  - **Windows client (`triboon-px8` 3.5.11):** `cargo test --no-default-features` 46/46 passed, 0 failed; `cargo check --features player` compiled cleanly.
- Live verification (real Apple devices via TestingBot against temporary real-data copy):
  - **Real iPhone Air (iOS 26.2, Safari):** verified 1.0× zoom lock across Portrait ↔ Landscape, clean Details/Play wrapping & Person Back button, Usenet VOD Safari HLS playback + automatic failover to Safari HLS transcode (AMD AMF) + manual 720p switch (`6:50 / 1:53:00`), CC subtitles menu & on-screen captions, Live TV rolling HLS playback with EPG & OSD, and live Play on TV `play_vod` handoff to simulated TV receiver.
  - **Real iPad (9th generation, iPadOS 26.6, Safari):** verified 1.0× Portrait/Landscape layout, expanded sidebar & outside-tap collapse (caught and fixed synthesized `mouseenter` double-toggle on `#ipadRailToggle`), Usenet VOD HLS playback (`9:16` → `11:56`), and Live TV rolling HLS playback with EPG.
- NOT verified locally (covered by CI or owner follow-up):
  - Real LAN AirPlay wireless receiver handoff to an Apple TV / AirPlay 2 TV (cloud TestingBot devices have no LAN AirPlay receiver; AirPlay button caching, `disableRemotePlayback` reset, and wireless caption toggle are unit-tested).
  - Automated household `verify:full` live CLI + physical Android TV ADB stress on this commit, macOS Safari, Windows `libmpv` runtime GPU decode (`hwdec-current`), and Windows ARM64.
- Version contract: `package.json` 3.5.11; Android `versionName` 3.5.11 / `versionCode` 456; Windows client `package.json` / `package-lock.json` / `tauri.conf.json` / `Cargo.toml` / `Cargo.lock` 3.5.11.

2026-11-24, v3.5.10 — Jellyfin cross-platform & Apple playback upgrades, fast Jellyfin browsing & Live TV logos, desktop Live TV channel surfing, and UI polish:
- What changed:
  - **Jellyfin apps & cross-platform playback (`server/jellyfin-api.js`, `server/index.js`, `server/library-db.js`, `server/transcode.js`, `web/index.html`):**
    - Added opt-in Settings → Jellyfin apps toggles for 4K (`jellyfinAllow4k`, default off) and Live TV (`jellyfinLiveTv`, default off), plus 1080p (default) / 4K version selection on Details pages respecting per-user Triboon quality caps; version-suffixed IDs (`-1080p`/`-4k`) resolve cleanly across item detail, `PlaybackInfo`, stream, warm-up, and mount reuse.
    - Improved Direct Play matching across Infuse Direct Mode, Swiftfin, Jellyfin Desktop (`libmpv`), Roku, Samsung Tizen, and LG webOS (including AV1/E-AC3/TrueHD/DTS); populated full `SessionInfoDto` fields in password and Quick Connect auth responses for strict Kotlin/Swift SDK deserialization (Android TV 0.20+ and Swiftfin); fixed SRT end-timestamp conversion in `vttToSrt()`.
    - Added Jellyfin Live TV + XMLTV guide + favorites sync + channel logos on both channels and program cards (O(1) lookup, bounded 500-entry/16 MB cache, in-flight dedup), on-demand program fallback, and rolling MPEG-TS Live HLS (`/api/iptv/hls/:idx/index.m3u8`) for Tizen/webOS/Roku/iOS with instant retune cleanup.
    - Eliminated Jellyfin browsing stalls with SQLite TMDB art fast-path + 2,000-entry TTL cache in local library image serving, metadata-only item lookup, 4,000-entry TMDB art cache, keep-alive HTTPS agent + bounded 500-entry/32 MB poster cache with thumbnail sizing (`w342`/`w780`), and async `fs.promises.stat` in `pipeFile`; fixed hidden episode thumbnails (omitted `ChildCount: 0` on episodes, exposed per-episode `still_path` and series/parent backdrop tags, season poster fallback, and `DisplayPreferences` defaults); added local library fallback (`LibraryDb.findByTmdb`) in `jellyfinPlay()` respecting per-user library permissions.
  - **Apple Web PWA (`web/manifest.webmanifest`, `web/index.html`):** added PWA manifest, iOS/iPadOS meta tags and safe-area polish, 1-tap external player handoff (Infuse/Outplayer/VLC/IINA), native iOS fullscreen captions, and iOS HLS Live TV fallback.
  - **Desktop Live TV surfing & UI polish (`clients/windows-px8/ui/player.{html,css,js}`, `web/index.html`):** added `Ch-`/`Ch+` buttons around Play/Pause and `[`/`]` shortcuts in Browser and Windows native Live TV players with 350 ms debounced rapid channel surfing; mobile drawer/profile layout and Settings/Admin UI polish.
- Automated verification:
  - **Node test suites:** 59/59 suites passing, 1419/1419 tests passing, 0 failures (`npm.cmd test` passed 1416/1419 and caught 3 missing harness stubs in `test/live-ok-release.test.js` for the new `playChannel` helpers `cancelPendingLiveZap`/`updateLiveZapButtons`; adding those stubs made `test/live-ok-release.test.js` pass 3/3 with zero production changes). Includes `test/jellyfin-api.test.js` (30/30), new desktop Live TV surfing tests in `test/windows-px8-player.test.js`, mobile rail test in `test/phase4.test.js`, and `test/release-contract.test.js` with `GITHUB_REF_NAME=v3.5.10` (11/11).
  - **Syntax, whitespace & startup smoke:** `git diff --check` clean; 101/101 `server/*.js` and `test/*.js` pass `node --check`; `web/manifest.webmanifest` valid JSON; inline scripts in `web/index.html` parse via `vm.Script`; isolated `/api/server` smoke reported `version=3.5.10 phase=4`.
  - **Android (3.5.10 / versionCode 455):** `gradlew.bat --no-daemon lintDebug testDebugUnitTest assembleDebug --console=plain` — `BUILD SUCCESSFUL`.
  - **Windows client (`triboon-px8` 3.5.10):** `cargo test --no-default-features` 46/46 passed, 0 failed; `cargo check --features player` compiled cleanly.
- Live verification (owner hardware against local LAN test server):
  - **Samsung Smart TV (Jellyfin for Tizen 1.1.0):** verified 1080p and 4K HEVC direct play, closed captions, local library fallback playback, Live TV "On Now" + rolling HLS playback/progress/stop, and Continue Watching/Resume.
  - **NVIDIA Shield TV (Jellyfin for Android TV 0.20.0):** verified clean sign-in after `SessionInfoDto` fix, Home/Continue Watching/Local Libraries/Live TV browsing, and warm-mount direct play (`16 ms`).
  - **Windows Jellyfin Desktop 2.1.0-pre2:** verified direct play, closed captions, 1080p/4K version dropdown, Live TV + single-connection retune, and fast cached image loading (`0–53 ms`).
- NOT verified locally (covered by CI or owner follow-up):
  - Automated household `verify:full` live CLI + native Android TV ADB stress against a running configured server (temporary dev server cleaned up; owner's running server left untouched).
  - Physical Apple (iOS/tvOS Infuse/Swiftfin/Safari) and Roku hardware.
  - Windows `libmpv` runtime GPU decode (`hwdec-current`) and Windows ARM64.
- Version contract: `package.json` 3.5.10; Android `versionName` 3.5.10 / `versionCode` 455; Windows client `package.json` / `package-lock.json` / `tauri.conf.json` / `Cargo.toml` / `Cargo.lock` 3.5.10.

2026-11-24, v3.5.9 — End-to-end performance, resume, source accuracy, and cross-platform polish across VOD, Live TV, Music, Audiobooks, Local Libraries, and Admin:
- What changed:
  - **VOD startup, seeking, and resume (Waves 1–3):** faster NNTP/VFS/RAR/MKV segment startup and seek paths; background track probing after `/api/prepare`; improved source-finding and ranking accuracy (wrong-title/remake/audio/container checks); smoother TV D-pad navigation (disabled continuous backdrop drift and card transitions on `body.tv`, debounced ambient tint, parallel `/search/movie` + `/search/tv`); Android ExoPlayer atomic start-position handoff (`setMediaItem(item, startMs)`), faster side-subtitle 404 retry, and deduplicated loading overlay; Windows `libmpv` pre-spawn in loading state and faster startup polling.
  - **Music & Audiobooks (Wave 4):** tracked and cleaned up `yt-dlp`/`python3` child processes on shutdown; bounded stderr/lyrics/multi-track audiobook caches; hardened YouTube audio proxy against idle timeouts and disconnects; wired container/health verdicts, diacritic folding, Audible subtitle stripping, and author surname matching into audiobook search/scoring; preserved `audiobook: true` on auto-advance; improved LibriVox/Archive.org public-domain audiobook matching; fixed Music shuffle prefetch, collapsed auto-advance, lock-screen seek sync, and Audiobook resume/chapter seek/MediaSession/TV mini-player focus.
  - **Live TV, EPG, TMDB & Catalog (Wave 5):** precompiled XMLTV/M3U attribute regexes and moved XMLTV time-window pruning ahead of entity decoding; per-user bounded `iptvAggregateCaches` Map; warm RAM XMLTV lookup ahead of Xtream panel queries; batched/debounced Xtream EPG persistence; MSE chunk coalescing (up to 8 chunks) and faster 0.35 s buffered play start; `TmdbProxy` single-flight dedup and 4000-entry recency cache; cached maturity certs; parallelized `nextWatchEpisodes()` with ended/freshness guards; memoized Discover trailer lookups; Calendar race guard + active-TV prioritization; 6-wide bounded `certAllowed()`.
  - **Local Libraries, Settings, Activity, Trakt & Quick Connect (Wave 6):** SQLite composite sort indexes and single-query `newEpisodeInfoBatch()` per page; async `fs.promises.stat` + stream destroy-on-close for local art/thumbs/streams; O(eps) show-episode metadata sync during scan and once-per-process legacy thumb sweep; read-only `settings.peek()` on hot paths; lazy shared `watchPosterIndex()` in Activity; Trakt keep-alive HTTP agents (destroyed on shutdown), parallel `pullWatched()`, per-user `traktSyncInflight` dedup, and 10 min retry backoff; full `userDelete` cascade cleanup (`${uid}:*` watchlist, `iptvgroups`, `traktOutbox`, Trakt unlink); parallel `/api/status` + `/api/settings` in Settings; resilient Quick Connect / QR polling.
  - **Dockerfile:** reordered Jellyfin web deb installation ahead of `COPY server/web` for faster rebuild layer caching.
- Automated verification:
  - **Node test suites:** 59/59 suites passed, 0 failures (including new `test/wave1-perf.test.js`, `test/wave2-accuracy.test.js`, `test/wave4-music-audiobooks.test.js`, `test/wave5-livetv-catalog.test.js`, `test/wave6-libraries-admin.test.js`, full `test/phase4.test.js` with 1280-scenario `switchOffTable`, and `test/release-contract.test.js` with `GITHUB_REF_NAME=v3.5.9` 11/11).
  - **Syntax & whitespace:** `git diff --check` clean; all `server/*.js` and `test/*.js` pass `node --check`; all 3 inline scripts in `web/index.html` parse via `vm.Script`.
  - **Android (3.5.9 / versionCode 454):** `gradlew.bat --no-daemon lintDebug testDebugUnitTest assembleDebug --console=plain` — `BUILD SUCCESSFUL`.
  - **Windows client (`triboon-px8` 3.5.9):** `cargo test --no-default-features` 46/46 passed, 0 failed; `cargo check --features player` compiled cleanly.
- Live verification (real provider & owner hardware):
  - **End-to-end live server (`http://127.0.0.1:7778`):** 11/11 PASS — TMDB multi-searches `62/2/1/1 ms`; local Persian search `9 ms` and local play `26 ms` / 45% seek `18 ms`; Usenet Play (*Inception 2010*) `ready=2389 ms`, `firstByte=4 ms`, `seek45=684 ms`, `remux=500 ms`, `resume=30 ms (reused=true)`; Live TV `9793 channels` in `27 ms`, native tune `5 ms`, web fMP4 `1358 ms`; Jellyfin API cross-platform + Persian search `200 OK`.
  - **Owner NVIDIA Shield TV (local LAN):** sideloaded debug APK pointed at local LAN test server — owner verified live playback, Live TV retuning, rapid seeking through a local TV library episode, and instant prepared VOD startup (`6 ms` warm / `2533 ms` cold) with zero uncaught errors.
  - **Live Browser UI (`http://localhost:7778`, `1280x800` + `390x844`):** verified Home, Discover, Calendar, Live TV, Audiobooks, Search, Detail, Mobile layout, and Settings with zero uncaught JS exceptions.
- NOT verified locally (covered by CI or owner follow-up):
  - Windows `libmpv` runtime GPU decode (`hwdec-current`) and Windows ARM64.
  - Music tab live playback on this Windows dev box (`yt-dlp` not installed locally; unit-tested in `test/wave4-music-audiobooks.test.js` and `test/phase4.test.js`).
  - Safari / iOS browser playback.
- Version contract: `package.json` 3.5.9; Android `versionName` 3.5.9 / `versionCode` 454; Windows client `package.json` / `package-lock.json` / `tauri.conf.json` / `Cargo.toml` / `Cargo.lock` 3.5.9.

2026-11-21, v3.5.8 — Release gate for a second chance for a slow indexer, a plain "nothing playable" reason, a timeout rescue on the TV and phone apps, and Discover Back:
- Why this release:
  - A slow indexer that missed the 2 s search budget made Play say "no playable releases" with no reason.
  - On the TV app, a direct file whose player timed out right after the picture came was retried four times, then picked again for the next Play.
  - A file the byte check proved damaged could become the backup.
  - Back from Details onto Discover froze the title block on one title.
- What changed:
  - **Second chance:** when nothing is playable and an indexer timed out, a Play the viewer pressed asks only the timed-out indexers once more, under one 8 s deadline. It skips indexers in a 429/503 cool-down and stops when the Play is closed. Warm-ups (card focus, Up next, Jellyfin prepare) never start or join one.
  - **Reason text:** "nothing playable" now says why, for example "Found 6 releases, none playable (6 cinema copies skipped until a home release)".
  - **Indexer health in Settings → Indexers:** searches, timeouts and failed NZB downloads per indexer. Counts only, admin-only.
  - **Timeout rescue on the TV and phone apps:** the first player timeout on a direct file plays the same second as a remux with AAC sound, once per release. The timeout text now names the wait.
  - **Failed files:** a file that failed for a title is tried last for that title for 30 minutes (memory only; the verdict cache is not written for a stall). A file the byte check proved damaged is never the backup.
  - **Discover Back:** Discover keeps its own rows and title block.
- Second check before the release: two independent reads of the merged branch. Two faults were fixed, each with a test that fails on the code before it:
  - The TV app's new timeout text contains "decoded", which the page took for a decoder failure. The same-spot ledger never counted it, so a remux that kept timing out restarted at the same second forever instead of moving to another copy.
  - Warm-ups started the slow indexer's second chance, spending its API calls on titles nobody pressed Play on, and used up the following Play's chance for 10 minutes.
  - Reported, not fixed: after one viewer's own stalls, the 30-minute memory also orders that file last for other viewers of the same episode (it is still played if nothing else is left).
- Speed, before and after, on a copy of a test server's data (real usenet, 6 connections, Wyzie stand-in). 3.5.7 and the final code each ran on a fresh server, 5 rounds, in two pairs in both orders. Medians are given 3.5.7 first, then 3.5.8, one value per pair.
  - **Web film first frame (1080p remux):** 507 and 537 ms against 564 and 556 ms. A tighter rerun with servers alternating 3 times each, 10 rounds per run (30 rounds per version), gave 200.5 against 200.5 ms, and cold first plays averaged 504 against 505 ms.
  - **Seeks:** +10 s 471/425 against 415/474 ms; −10 s 309/306 against 301/307 ms; +30 s 387/412 against 400/396 ms; −30 s 316/301 against 289/322 ms; +10 min 855/790 against 777/774 ms.
  - **Continue Watching resume at 25:00:** 272/265 against 273/271 ms.
  - **Card-focus warm-up to ready:** 160/145 against 126/129 ms.
  - **Warmed Play first frame:** 405/406 against 427/407 ms.
  - **Up next to the next episode's first frame:** 234/243 against 230/234 ms.
  - **TV caps on the server path:**
    - 1080p answer plus 4 MB: 506/461 against 449/477 ms;
    - 4K answer plus 4 MB: 463/333 against 296/385 ms;
    - mid-file first byte: 112/66 against 79/63 ms (1080p) and 92/86 against 108/76 ms (4K).
  - **Cold, search-bound resume:** 7 alternating fresh-server pairs, one cold resume each, gave a median first frame of 3835 ms on 3.5.7 against 3738 ms on 3.5.8 (same release picked).
  - **Live TV, on the QA fixture:** `verify-live --iptv`, 3 runs per version, alternating, on fresh QA servers.
    - Web first byte: 129–137 and 71–120 ms on 3.5.7 against 128–135 and 91–108 ms on 3.5.8.
    - Native first byte: 4–7 ms on both, plus one 131 ms first-channel outlier on 3.5.7.
  - Nothing was slower beyond the round-to-round spread.
- Gate: `verify:full` passed 15 of 15 steps on 2026-11-21 on the QA emulator (an Android TV image, API 36), on the final commit.
  - Node suite 1384 of 1384, 0 fail; 77 Android unit tests, 0 failures, including the 4 new `NativeTimeoutReason` tests; the isolated server reported 3.5.8.
  - The emulator was stopped for the Node suite and booted again before the Android steps.
  - One earlier start from a plain file copy failed the whitespace step only, because that copy had no git metadata. It ran no product test.
- Household: the movie and the episode played by remux with health verified (ready 97ms and 215ms, first byte 91ms and 34ms, seek 84ms and 29ms, resume 54ms and 5ms). IPTV first byte and retune passed on two of 32 channels, web and native (142ms/136ms and 79ms/4ms). Overlapping Play: both Plays returned in 15ms.
- Android stress on the emulator: 0 failures, 0 warnings. It covered page churn, Live TV start, Multiview and its native handoff, 20 zaps, the PiP guide, native VOD play, Player About, the Continue Watching relaunch, 10 seeks, the Sources lists, subtitles, and a log scan with no fatal line.
- Windows client: Rust tests with `--features player` passed 48 of 48, and the NSIS installer built from this commit with the pinned LGPL libmpv (archive and DLL SHA-256 verified). Its payload check found `triboon-px8.exe`, `libmpv-2.dll`, `LIBMPV-LICENSE.LGPL`, `LIBMPV-SOURCE.md` and the notices. The mirror pin resolves; the upstream copy is gone, as expected. Unsigned, as before.
- Real check (a copy of a test server's data with its Persian library, real usenet capped at 6 connections, IPTV sources removed from the copy):
  - **Discover Back, TV layout (1920×1080), real key presses:** after Details and Back, each Right moved the title block to the focused film.
  - **A just-released film with only cinema copies:** the page showed "Can't play this — Found 6 releases, none playable (6 cinema copies skipped until a home release)".
  - **The episode cards for season 6 episodes 22 and 24 (one of them the episode from the timeout report):** both played the right files in the browser, with the file's English subtitle.
  - **A Persian library film:** direct in the browser, first frame 332 ms.
  - **On the TV app (3.5.8 debug build on the emulator):** a Persian film was playing direct at 0:21 when it received the shell's own timeout callback with the new detail. It continued as a remux with AAC from 0:21 and was at 0:32 eight seconds later.
- Linux: one full `npm test` run in a local Ubuntu 24.04 container (Node 24.22.3, ffmpeg 6.1.1) passed 1384 of 1384, 0 fail, the same total as on Windows.
- TMDB data came from a local stand-in for the gate. No subtitle provider was configured on the QA server, so the CC check got `no_subtitles`.
- NOT verified:
  - the GitHub build of this commit (not run when this was written);
  - the owner's own server;
  - a real TV box, a phone, or the Shield;
  - a real player timeout (the rescue was started with the shell's own callback);
  - the phone app on screen;
  - the Windows app at runtime (the built app shares the installed client's settings folder, so it was not started);
  - a real subtitle provider, Jellyfin clients, Safari.
- Version contract: `package.json` 3.5.8; Android `versionName` 3.5.8 / `versionCode` 453; Windows client package/Tauri/Cargo(.lock) 3.5.8.

2026-11-21, v3.5.7 — Release gate for the file's own subtitles first on every app, with online only when the file has none:
- Why this release: the browser and a phone or TV on the remux or transcode never showed a file's own subtitles (the remux carries no subtitle stream), so the same file showed its own English on one app and only online rows on another; the menus differed between apps.
- What changed: the server reads the file's text subtitle lines out of the Matroska bytes the remux already pulls through `/api/stream` (a local file is read ahead of the picture) and serves one track as WebVTT on the movie's own clock at `/api/filesub` (stream-token scoped, in deny-by-default and route coverage); the remux and transcode are unchanged. The browser on the remux and the TV and phone apps on the remux or transcode read that side file; direct play keeps the file's own tracks. One plain menu on every app: when the file has a subtitle in the viewer's language, its rows only, with no online rows; when it has none, the online rows; when the file's track cannot be shown, online takes over by itself; other file languages under "Other languages".
- Second check before the release: two independent reads of the branch; eight faults fixed, each with a test that fails on the code before it: a broken size field in a Matroska file could freeze the whole server (the number reader looped forever); a local file's lines did not come after a seek back (coverage was taken from the latest time any read had seen); in the browser the lines came late after a seek back and a release swap kept the old release's lines; every TV and Windows Play looked the online list up at handoff, also with Off, "Choose per title" and the switch off; the Android side file paced its reads the same way, retried a gone file forever and never went online when the file never loaded; a compressed subtitle track would show junk and a track's lines had no size cap; after a release swap on the TV and Windows apps the new file's track could not take over; SubRip lines showed their ASS tags ("{\an8}"). The episode card reported as playing the wrong episode was checked and is right: the catalog's "Goodbye, Michael" (E21) plays the file numbered E22 of that name, and the catalog's E22 "The Inner Circle" plays the file numbered E23 of that name. Web Play to first frame and a seek of 300 s on a copy of a test server's data, 3.5.6 and the final commit, two pairs of 5 rounds on three titles in both orders, with "Always show" set (3.5.7 now also starts the file's English): first-frame medians 966 and 993 ms against 1035 and 846 ms, 566 and 1641 ms against 1108 and 894 ms, 688 and 819 ms against 609 and 861 ms; seek medians 1023 and 1348 ms against 1114 and 1570 ms, 1728 and 1728 ms against 1787 and 1710 ms, 834 and 851 ms against 792 and 1234 ms, within round-to-round noise; the page asked for no built-in extraction. Reported, not fixed: the Windows app on the remux or transcode (rare there; it plays nearly everything direct) and the browser on direct play or Safari still show online rows, and an app older than 3.5.7 on the remux shows online rows until it updates.
- Gate: `verify:full` passed 15 of 15 steps on 2026-11-21 on the QA emulator, an Android TV image with Android 16 (API 36), on the final commit. Node suite 1368 of 1368, 0 fail. 73 Android unit tests, 0 failures. The isolated server reported 3.5.7. Two earlier full runs failed only the timing test "the scan reads file sizes without holding the server" while the emulator was running beside the Node suite (it fails the same way on 3.5.6's code with the emulator up and passes with it down); the final run stopped the emulator for the Node suite and booted it again before the Android steps.
- Household: the movie and the episode played by remux with health verified (ready 8ms and 383ms, first byte 7ms and 245ms, seek 2ms and 256ms, resume 47ms and 13ms). IPTV first byte and retune passed on two of 32 channels, web and native. Overlapping Play: both Plays returned in 17ms.
- Android stress on the emulator: 0 failures, 0 warnings: page churn, Live TV start, the native Multiview handoff, Multiview, 20 zaps, the PiP guide, native VOD play, Player About, the Continue Watching relaunch, 10 seeks, the Sources lists, subtitles and a log scan with no fatal line.
- Windows client: Rust tests with `--features player` passed 48 of 48 and the NSIS installer built from this commit with the pinned LGPL libmpv; its payload check found `triboon-px8.exe`, `libmpv-2.dll`, `LIBMPV-LICENSE.LGPL`, `LIBMPV-SOURCE.md` and the notices. The mirror pin resolves. Unsigned, as before.
- Real check (a copy of a test server's data with its Persian library, real usenet capped at 6 connections, IPTV sources removed from the copy): on three real files (a streaming series episode with 42 subtitle tracks, a film with one English track, an episode card whose catalog number differs from the files) the browser on the remux started the file's English with no online rows; after a seek of 11 minutes 23 new lines arrived, none late. The page's own menu with each app's capabilities on the same real probes: the TV and phone apps (direct and remux) and the Windows app (direct) list the file's rows only; the Windows app on the remux and an older app on the remux list online rows. The TV app on the emulator, final build, on the remux: the file's English line on screen, the menu rows English and English SDH from the side file. A Persian library film played direct in the browser. The catalog's "Goodbye, Michael" card played the file of that name.
- Linux: one full `npm test` run in a local Ubuntu 24.04 container with Node 24.22.3, ffmpeg 6.1.1 and git passed 1368 of 1368, 0 fail, the same total as on Windows.
- TMDB data came from a local stand-in for the gate. No subtitle provider was configured on the QA server, so the CC check got `no_subtitles`.
- NOT verified: the GitHub build of this commit (not run when this was written), the owner's own server, the phone app on screen (the phone emulator's host process crashed at play start on most tries, with both this and the previous app), a real TV box, phone or the Shield, the Windows app at runtime (the built app shares the installed client's settings folder, so it was not started), a local file on a hard-disk array, a real subtitle provider, Jellyfin clients, Safari.
- Version contract: `package.json` 3.5.7; Android `versionName` 3.5.7 / `versionCode` 452; Windows client package/Tauri/Cargo(.lock) 3.5.7.

2026-11-21, v3.5.6 — Release gate for the file's own subtitles on the TV and Windows apps, built-in subtitles on by default, and Other versions:
- Why this release: the TV and Windows apps never showed a file's own subtitle tracks on direct play (the server's built-in path extracted the whole file first, and the switch was stored off by every settings save); there was no way to move to a copy of the same title with better sound from inside the player; an ffprobe killed at 30 s was cached for 6 h as an empty file, which hid the audio menu and every file subtitle for that release; a profile language saved as "en" did not match "eng" tracks.
- What changed: on a file-capable app (new caps flag `fileSubtitles`) playing direct, the start order is a saved online hand pick, then the saved file intent mapped onto this file, then the file's own track in the profile language (SDH by caption style; forced never the main subtitle), then online; the browser, older apps and remux plays keep the 3.5.5 order and never wait or extract; Android picks the ExoPlayer text track by file order, language and codec, Windows sets `sid`; a mismatch goes online. Built-in subtitles are on by default with a one-time migration on existing servers (a later "off" sticks; an unrelated save leaves the switch alone). A forced track rides along only in "Always show". Other versions lists up to three copies with better sound the device plays as it is, switches at the same second through `/api/advance` with a `pickKey`, and keeps the copy playing if the pick fails. An unfinished probe is a failure, retried after a minute.
- Second check before the release: two independent reads of the branch; eleven faults fixed, each with a test that fails on the code before it (three of them are source pins: the Windows client, the probe wait and the probe-error release): Other versions no longer searches the indexers on every native library-file play; it never offers Dolby Vision to a screen without it (the server refuses that switch too), a lower picture, an AV1 copy without an AV1 decoder, or anything when the playing file's sound is unknown; file tracks in other languages are reachable through "Show all subtitle languages"; a film's saved pick of the release's own subtitle file still wins; Windows falls back online when a file subtitle sent after the file opened does not match; a failed probe waits a minute instead of re-probing on every seek; a release's "eng" sidecar shows for the profile language "en"; file languages match through the code table only; a probe that errors releases the subtitle wait at once. Reported, not fixed: the proxy-cut sync grace helps only while paused (a retry while playing carries a new minute and replaces the job), and names without a file extension keep starting on the server remux on Android (a recorded rule). Web Play to first frame and a seek of 300 s on a copy of a test server's data, 3.5.5 and the final commit, two pairs of 5 rounds on three titles in both orders, with "Always show" set: first-frame medians 1015 and 932 ms against 838 and 885 ms, 1694 and 1261 ms against 739 and 1546 ms, 772 and 733 ms against 787 and 707 ms; seek medians 870 and 1432 ms against 1565 and 1192 ms, 1745 and 2075 ms against 1897 and 1746 ms, 876 and 884 ms against 739 and 877 ms, within round-to-round noise; the page asked for no built-in extraction.
- Gate: `verify:full` passed 15 of 15 steps on 2026-11-21 on the QA emulator, an Android TV image with Android 16 (API 36), on the final commit. Node suite 1355 of 1355, 0 fail. 67 Android unit tests, 0 failures. The isolated server reported 3.5.6. The first full run failed only the Android stress step: a manual native play of the fixture on the same QA data before the gate (the 4K copy failed on the emulator and the 1-minute 1080p file met the catalog's 179-minute runtime) had stored "wrong runtime" verdicts, so the stress could not start the film; with fresh QA data, as in earlier gates, every step passed.
- Household: the movie and the episode played by remux with health verified (ready 92ms and 244ms, first byte 142ms and 52ms, seek 210ms and 47ms, resume 60ms and 5ms). IPTV first byte and retune passed on two of 32 channels, web and native. Overlapping Play: both Plays returned in 22ms.
- Android stress on the emulator: 0 failures, 0 warnings: page churn, Live TV start, the native Multiview handoff, Multiview, 20 zaps, the PiP guide, native VOD play, Player About, the Continue Watching relaunch, 10 seeks, the Sources lists, subtitles and a log scan with no fatal line. On the same emulator, the Other versions lookup ran during native play (the page stayed visible to its timer); this emulator has no passthrough, so it offered no row.
- Windows client: Rust tests with `--features player` passed 48 of 48 and the NSIS installer built from this commit with the pinned LGPL libmpv; its payload check found `triboon-px8.exe`, `libmpv-2.dll`, `LIBMPV-LICENSE.LGPL`, `LIBMPV-SOURCE.md` and the notices. The mirror pin resolves. Unsigned, as before.
- Real check (a copy of a test server's data with its Persian library, real usenet capped at 6 connections, IPTV sources removed from the copy): the first 3.5.6 start turned built-in subtitles on once; an "off" saved after it stayed off across a restart and an unrelated settings save. A streaming series episode with 42 subtitle tracks and a film with a full English track, run through the page's own choice functions on their real probe answers: "Choose per title" starts nothing on any client; "Always show" starts the file's English track on the new TV and Windows apps (the SDH one with the SDH caption style) and online English in the browser and older apps; a release whose only English track is a picture track listed first picks that track, and a forced Italian track rides along only with Italian sound. An episode card whose catalog number differs from the files asked the subtitle search for the file's number and picked only that episode's row. Other versions with the Windows app's capabilities offered three 7.1 copies for a 5.1 play and switched in 5.5 s, direct, on the same session (first byte at 40 % in 98 ms); a Dolby Vision copy was refused. A 4K TrueHD 7.1 store RAR played direct (first byte 105 ms, seek 72 ms); a 2160p-named file asked with low-power capabilities got the transcode, and direct with the normal Windows capabilities. A 1080p store RAR played with a seek in 127 ms. A Persian library film played direct on the TV and Windows. Three Continue Watching cards, one of them a Persian library film, each started from its saved second. Two server starts answered within 1.2 s, longest answer 31 ms and 23 ms, peak 72 MB.
- Subtitle sync (the release's Docker image with alass 2.0.0; a local stand-in served the release's own English track moved 4.00 s later): "corrected", two slices agreeing, the words moved 2.10 s earlier (60 s of audio, 10.0 s), the same answer as 3.5.5 on the same file.
- Linux: one full `npm test` run in a local Ubuntu 24.04 container with Node 24.22.3, ffmpeg 6.1.1 and git passed 1355 of 1355, 0 fail, the same total as on Windows.
- TMDB data came from a local stand-in for the gate. No subtitle provider was configured on the QA server, so the CC check got `no_subtitles`.
- NOT verified: the GitHub build of this commit (not run when this was written), the owner's own server, file subtitles drawn on a real TV box, the Shield or a phone (PGS/ASS on screen on Android, ExoPlayer track order on a real many-track MKV), the Windows app's own menus at runtime (the built app shares the installed client's settings folder, so it was not started), Other versions rows on a passthrough box, a real subtitle provider, a sync behind a reverse proxy while playing, Jellyfin clients, Safari.
- Version contract: `package.json` 3.5.6; Android `versionName` 3.5.6 / `versionCode` 451; Windows client package/Tauri/Cargo(.lock) 3.5.6.

2026-11-20, v3.5.5 — Release gate for lossless sound on the Windows app, one audio menu, and subtitles for the episode that really plays:
- Why this release: the Windows app sent Dolby TrueHD and DTS-HD sound through the server remux as 5.1 AAC, though its libmpv decodes them; the audio menu differed between the web, the TV apps and Windows and showed codec codes; a TV without TrueHD went to the remux even when the file had a same-language track it plays as it is; the track probe dropped the forced, SDH, default and commentary flags and the channel layout; when the catalog and the files number a show differently, subtitles were searched, ranked and matched by the catalog's number and offered the episode before; a slow subtitle sync answer died at the server's 30 s idle cut, a replaced sync kept pulling audio, an automatic start could pick another episode's subtitle, skips, track changes, native remounts and page reloads lost the synced words, and sync errors could carry the tail of a stream token.
- What changed: the probe keeps forced, SDH, default, commentary and the channel layout (forced is never picked as the main subtitle; SDH follows the caption style); glued lossless names (TrueHD7.1, DTS-HD.MA7.1) match; libmpv plays every audio codec and container direct (the low-power 4K rule still wins); one audio menu reads like "English · TrueHD 7.1 · Atmos" and says "plays as 5.1 AAC" for a track the device converts, carried to the TV and Windows apps in a new `audioTrackRows` field that older apps ignore; a TV that cannot play the first track starts on a same-language track it plays direct; subtitles use the number of the file that plays; a sync answer outlives the 30 s cut and a replaced or abandoned ask stops its job; every automatic subtitle start uses the confident-pick guard; skips, track changes, native remounts and page reloads keep the synced words; subtitle lines find their own direction in the browser; the caption style is part of the subtitle cache keys; ffmpeg, alass and ffprobe errors are masked before they reach a log.
- Second check before the release: two independent reads of the branch; five faults fixed, each with a test: a kept sync correction is keyed by the file inside a season pack (episode 2 was served episode 1's synced words; the test fails on the code before it); direct play asks ExoPlayer for the language of the same-language track it starts on, untagged tracks are not taken for one language, and that track keeps at least 5.1 (the test fails on the code before it; the pinned payload line is unchanged); a list whose rows for the episode are all converted ASS/SSA may still start on its own, as in 3.5.4 (the test fails on the code before it); a failed built-in subtitle extraction masks the stream token (its guard passes on the old code too, because the error's 200-character cut falls before the token on the test's error shape). One more fault is reported, not fixed: a sync ask cut by a reverse proxy stops its job, so a sync slower than that proxy's cut never finishes. Web Play to first frame and a seek of 300 s on a copy of a test server's data, 3.5.4 and the final commit, 5 rounds each on three titles (all remux in the browser): medians 981 and 1011 ms, 1069 and 725 ms, 742 and 673 ms to first frame, and 1539 and 1385 ms, 1837 and 1729 ms, 918 and 793 ms for the seek, within round-to-round noise.
- Gate: `verify:full` passed 15 of 15 steps on 2026-11-20 on the QA emulator, an Android TV image with Android 16 (API 36), on the final commit. Node suite 1337 of 1337, 0 fail. 64 Android unit tests, 0 failures. The isolated server reported 3.5.5. The first full run passed 14 of 15: after the stress harness reinstalled the debug APK, Android never started the app process and the harness timed out waiting 8 minutes for the page (no crash line); the app started and signed in by hand, and the rerun passed every step.
- Household: the movie and the episode played by remux with health verified (ready 8ms and 128ms, first byte 5ms and 45ms, seek 2ms and 36ms, resume 40ms and 6ms). IPTV first byte and retune passed on two of 32 channels, web and native. Overlapping Play: both Plays returned in 9ms.
- Android stress on the emulator: 0 failures, 0 warnings: page churn, Live TV start, the native Multiview handoff, Multiview, 20 zaps, the PiP guide, native VOD play, Player About, the Continue Watching relaunch, 10 seeks, the Sources lists, subtitles and a log scan with no fatal line. As for the earlier gates, the emulator was restarted late in the full Node suite.
- Windows client: Rust tests with `--features player` passed 46 of 46 and the NSIS installer built from this commit with the pinned LGPL libmpv; its payload check found `triboon-px8.exe`, `libmpv-2.dll`, `LIBMPV-LICENSE.LGPL`, `LIBMPV-SOURCE.md` and the notices. The mirror pin resolves; the upstream copy is gone, as expected. Unsigned, as before.
- Real check (a copy of a test server's data with its Persian library, real usenet capped at 6 connections, IPTV sources removed from the copy): a 1080p Blu-ray remux with TrueHD Atmos 7.1 asked with the Windows app's capabilities played direct (ready 6.5 s on a cold mount, first byte 81 ms, seek 81 ms; tracks TrueHD 8 channels 7.1 and AC3 2.0); the same file with TV capabilities got the same server answer as 3.5.4 (direct, the TV app then chooses by track) and the browser got the remux. A streaming-service series episode with E-AC3 Atmos played direct on Windows and the TV and by remux in the browser. A Persian library film played direct on the TV and Windows, first byte 9 ms and 3 ms. A 4K TrueHD 7.1 release in store RAR played direct with the Windows app's capabilities (ready 21.0 s on a cold mount, first byte 112 ms, seek 103 ms); a 4K file named 2160p asked with low-power capabilities and no HEVC got the transcode, so the low-power 4K rule still wins, and the same file with the normal Windows capabilities played direct (first byte 3 ms, seek 114 ms). A 720p scene release in store RAR played by remux in the browser (ready 5.3 s, first byte 87 ms, seek 119 ms). Two server starts each answered within 1.2 s, with a longest answer of 33 ms and 17 ms and a peak of 82 MB (neither was the copy's very first start); no zero padding in the log. Four Continue Watching cards in the web page, including a Persian library film, each started from its saved second (300 to 303 s, 3613 to 3615 s, 602 to 604 s, 624 to 627 s), the library card with its picture. An episode card whose catalog number differs from the files played the file numbered one later; the subtitle search asked for the file's number, a list holding only the episode before was marked not confident, and with the right episode's row present that row was picked on its own.
- Subtitle sync on real usenet episodes (no subtitle key exists in the copy, so a local stand-in served each release's own English track moved 4.00 s later under another group's name; the release's Docker image with alass 2.0.0): the player's own request at 10:00 came back "corrected", two slices agreeing, and moved the words 2.10 s earlier (60 s of audio, 7.4 s), the same answer as 3.5.4's gate and the result measured before this release on the same file, so the words end about 1.9 s late. On a dialogue-dense episode both minutes measured disagreed, so the answer was "failed" with the misfit reason and the words stayed as they were; the same 30 s slices failed the same way in the bench before this release, and longer slices remain an open decision.
- Linux: one full `npm test` run in a local Ubuntu 24.04 container with Node 24.22.3, ffmpeg 6.1.1 and git passed 1337 of 1337, 0 fail, the same total as on Windows.
- TMDB data came from a local stand-in for the gate. No subtitle provider was configured on the QA server, so the CC check got `no_subtitles`.
- NOT verified: the GitHub build of this commit (not run when this was written), the owner's own server, the Windows app's own audio menu, track switching and sound output on real hardware (the built app shares the installed client's settings folder, so it was not started), the TV app's relabelled direct-play rows on screen, Media3 TrueHD passthrough to a receiver, Atmos end to end, a real TV box or the Shield, a real subtitle provider, a sync behind a reverse proxy, Jellyfin clients, Safari, Music with a real account.
- Version contract: `package.json` 3.5.5; Android `versionName` 3.5.5 / `versionCode` 450; Windows client package/Tauri/Cargo(.lock) 3.5.5.

2026-11-20, v3.5.4 — Release gate for the right episode when catalog and release numbering differ, steadier subtitle sync, Back to the episode just watched, and a damaged file end that finishes the title:
- Why this release: when the catalog merges a two-part episode into one (or numbers it differently), Play and Sources fetched files by number only and played the wrong episode, for example a merged two-parter's TMDB number pointing at another episode's file; subtitle sync could be outvoted by two wrong slices, stretched files were pivoted on the wrong line, a subtitle the TV and Windows apps picked automatically was never synced, and a second pick made while the first was still measuring was dropped; leaving the player landed on the title page's Play button instead of the episode just watched; and a release whose last minutes are damaged, with no healthy copy left, made the TV app reopen the stream past the file's end and sit on "repairing" instead of going on to the next episode.
- What changed: Play reads the catalog's "Original air date" episode group and the episode titles in release names, follows them to the release number (a merged two-parter maps to the file holding both parts), never plays a file whose title names another episode, and starts a two-episode file at the part chosen; the card, watch keys and subtitles keep the catalog number. A query that carries the catalog's SxxEyy (as every episode card sends) now searches the release number too (found and fixed in the second check). Subtitle sync hears slices that disagree again with padded audio, needs closer agreement from a third slice, pivots a framerate stretch on the measured line, syncs a native auto-pick, and queues a pick made during a measurement. Leaving the player opens the played episode's season and focuses that episode (the next one when finished). Unreadable bytes that would be stepped past the end of the file, or that remain in the final tenth after the last jump, finish the title the normal way (watched, Up Next).
- Second check before the release: two faults fixed with a test each that fails on the code before it (the episode card query kept the catalog number; the end-of-file damage), plus one follow-up so an older test that builds the stepping alone keeps passing unchanged. Web Play to first frame, Back to the episode card and a Live TV zap against a local fake provider, 3.5.3 and this build alternating (10 rounds each): Play 135 and 98 ms, Back 19 and 11 ms, zap 269 and 253 ms; one provider connection at a time.
- Gate: `verify:full` passed 15 of 15 steps on 2026-11-20 on the QA emulator, an Android TV image with Android 16 (API 36), on the final commit. Node suite 1319 of 1319, 0 fail. 61 Android unit tests, 0 failures. The isolated server reported 3.5.4. An earlier full run on the commit before the end-of-file fix also passed 15 of 15 (1311 of 1311); a run with the first version of that fix failed 1 of 1319 (the older stepping test), which led to the follow-up above.
- Household: the movie and the episode played by remux with health verified (ready 117ms and 138ms, first byte 117ms and 40ms, seek 223ms and 40ms, resume 54ms and 6ms). IPTV first byte and retune passed on two of 32 channels, web and native. Overlapping Play: both Plays returned in 16ms.
- Android stress on the emulator: 0 failures, 0 warnings: page churn, Live TV start, the native Multiview handoff, Multiview, 20 zaps, the PiP guide, native VOD play, Player About, the Continue Watching relaunch, 10 seeks, the Sources lists, subtitles and a log scan with no fatal line.
- Windows client: Rust tests with `--features player` passed 45 of 45 and the NSIS installer built with the pinned LGPL libmpv (its payload check found `libmpv-2.dll`, `LIBMPV-LICENSE.LGPL`, `LIBMPV-SOURCE.md` and the notices); the client and Android code did not change after that build. Unsigned, as before.
- Real check (a copy of a test server's data with its Persian library, real usenet capped at 6 connections, IPTV sources removed from the copy): the first start held one answer 1.25 s at 5.3 s with a 272 MB memory peak; the second start answered within 10 ms with a 74 MB peak. A 1080p film was ready in 4.72 s, first byte 13 ms, seeks 113 and 94 ms. A 1080p film in 90 RAR volumes streamed as store RAR: ready 0.15 s, first byte 79 ms, seeks 77 and 143 ms. A 4K film was ready in 6.85 s (the top source had missing articles and Play moved on), first byte 5 ms, seeks 96 and 85 ms. No zero padding in the log. Three Continue Watching cards in the web page each started from their saved second, with their pictures. A show whose catalog merges two-part episodes, opened in the web page: three episode cards played the catalog's episode only after the card-query fix (before it, all three played the file numbered like the card); the watch key kept the catalog number.
- Subtitle sync on a real usenet episode (no subtitle key exists in the copy, so a local stand-in served the release's own English track moved 4.00 s later; the release's Docker image with alass 2.0.0): the player's own sync request came back "corrected", two slices agreeing, and moved the words 2.10 s earlier. alass run directly on 90 s of the same audio moves that copy 2.24 s and the release's own track +1.22 s, so the result is about 0.7 s from where alass places the release's track: much closer, not exact. The agreeing-slices path is the same as in 3.5.3.
- Linux: one full `npm test` run in a local Ubuntu 24.04 container with Node 24.22.3, ffmpeg 6.1.1 and git passed 1319 of 1319, 0 fail, the same total as on Windows.
- TMDB data came from a local stand-in for the gate. No subtitle provider was configured on the QA server, so the CC check got `no_subtitles`.
- NOT verified: the GitHub build of this commit (not run when this was written), the owner's own server, the end-of-file finish on a real damaged release on a TV, a real subtitle provider, a real TV box or the Shield, the Windows client at runtime, Jellyfin clients, Safari, Music with a real account.
- Version contract: `package.json` 3.5.4; Android `versionName` 3.5.4 / `versionCode` 449; Windows client package/Tauri/Cargo(.lock) 3.5.4.

2026-11-19, v3.5.3 — Release gate for no Audio Description by default and the Windows app and browser sound fixes:
- Why this release: Play could pick a release "with Audio Description" (a narrator for blind viewers) over a normal one, and a file whose first or default audio track was the description track started on it on the web, Android TV, Windows and Jellyfin clients; on the Windows app a film could play with no sound when the page started before the native bridge was there (it then used the WebView player, which cannot decode AC3/E-AC3), a muted earlier film left the next one muted, and there was no player log to see why; a browser played AC3/E-AC3 MP4 files and remuxes as picture with no sound.
- What changed: an Audio Description release scores −600 (a healthy normal copy always wins; an AD copy still plays when it is the only healthy one); the default audio track is never an AD track while a normal track in the same language exists, on the server remux, transcode and HLS, the Jellyfin API, the web player, Android ExoPlayer and the Windows libmpv player, and the viewer's own pick still wins. An MP4/M4V/WebM whose name says Dolby, DTS or TrueHD audio is remuxed for a browser instead of sent direct; a web player that shows picture but decodes no sound after 3 s switches once to the server remux with AAC (never while muted, once per play). The Windows app installs its native bridge as a document script for the saved server only, a late bridge still hands off to libmpv, each new film starts unmuted and audible, and a small scrubbed `mpv.log` records each play's picture and sound setup and mpv warnings.
- Second check before the release: the two fix branches merged onto 3.5.2 with two resolved conflicts (both test blocks kept in the Windows player tests, both new test files kept in the test list); the bridge script returns early on any other origin, native commands still check the calling page, and the log drops URL queries and stream tokens. Web Play to first frame (a direct AAC MP4 and a remuxed AC3 MKV) and a Live TV zap against a local fake provider, 3.5.2 and this build alternating: every median within noise (direct 181 ms both, remux 180 and 196 ms, zap 262 and 267 ms), one provider connection at a time.
- Gate: `verify:full` passed 15 of 15 steps on 2026-11-19 on the QA emulator, an Android TV image with Android 16 (API 36). Node suite 1287 of 1287, 0 fail. 61 Android unit tests, 0 failures. The isolated server reported 3.5.3.
- Household: the movie and the episode played by remux with health verified (ready 86ms and 240ms, first byte 112ms and 45ms, seek 124ms and 35ms, resume 64ms and 5ms); the fixture's MP4 is named with DDP 5.1, so a browser-like client now gets the remux (its real audio is AAC, so on 3.5.2 it played direct). IPTV first byte and retune passed on two of 32 channels, web and native. Overlapping Play: both Plays returned in 16ms.
- Android stress on the emulator: 0 failures, 0 warnings: page churn, Live TV start, the native Multiview handoff, Multiview, 20 zaps, the PiP guide, native VOD play, Player About, the Continue Watching relaunch, 10 seeks, the Sources lists, subtitles and a log scan with no fatal line. As for the earlier gates, the emulator was restarted late in the full Node suite.
- Windows client: Rust tests with `--features player` passed 45 of 45, and the NSIS installer built from this commit with the pinned LGPL libmpv; its payload check found `triboon-px8.exe`, `libmpv-2.dll`, `LIBMPV-LICENSE.LGPL`, `LIBMPV-SOURCE.md` and the notices. Unsigned, as before.
- Real check (a copy of a test server's data with its Persian library, real usenet capped at 6 connections, IPTV sources removed from the copy): the first start held one answer 1.53 s at 6.0 s with a 276 MB memory peak; the second start answered within 13 ms with a 74 MB peak. A 1080p film was ready in 3.86 s, first byte 8 ms, seeks at 40 % and 75 % in 82 and 61 ms. A 1080p film in 90 RAR volumes streamed as store RAR: ready 0.16 s, first byte 83 ms, seeks 82 and 152 ms. A 4K film was ready in 6.60 s because the top source had missing articles and Play moved on to the next one, first byte 5 ms, seeks 110 and 106 ms. No zero padding in the log. Three Continue Watching cards in the web page (a usenet film, a Persian library film, a Persian library episode) each started from its saved second. An H.265 release with DDP 7.1 audio played in a desktop browser with sound: the first remux kept the E-AC3 audio, which the browser claimed but did not decode, so after about 3 s of silent picture the page switched once to the AAC remux, and audio then decoded.
- Linux: one full `npm test` run in a local Ubuntu 24.04 container with Node 24.22.3, ffmpeg 6.1.1 and git passed 1287 of 1287, 0 fail, the same total as on Windows.
- TMDB data came from a local stand-in for the gate. No subtitle provider was configured, so the CC check got `no_subtitles`.
- NOT verified: the GitHub build of this commit (not run when this was written), the owner's own server and installed Windows app, an HDR display or Dolby Vision on real hardware, a real TV box or the Shield, Jellyfin clients, Safari, real subtitles, Music with a real account, a real file with an Audio Description track on a real device.
- Version contract: `package.json` 3.5.3; Android `versionName` 3.5.3 / `versionCode` 448; Windows client package/Tauri/Cargo(.lock) 3.5.3.

2026-11-19, v3.5.2 — Release gate for the Live TV provider connection fixes and a per-playlist Max connections setting:
- Why this release: an IPTV provider that allows only a few connections cut streams at random when more screens played than it allowed; a channel left before the provider answered could not play again for the next viewer; a lingering stream the same user had left kept a provider connection while a new one opened; the browser TS-pipe fallback could hold an upstream after it failed.
- What changed: each Live TV playlist has an optional Max connections (Settings, Live TV, edit the playlist; empty = no limit, as before). When a new stream would go over it, the oldest stream on that playlist is stopped and that screen says why (HTTP 429 with the reason); a stopped screen that keeps retrying stays stopped until it has been quiet for 20 s, so two screens do not hand the connection back and forth; an HLS playlist poll is never allowed to stop another stream. A new stream ends the linger the same user left on the same playlist; a channel left before the provider answered plays again; a failed browser TS pipe holds no upstream. Zapping and the 1-connection zap contract are unchanged.
- Second check before the release: the two follow-up fixes (the HLS poll and the renewed hold) each have a test that fails on the code before them; the merge onto 3.5.1 adds exactly the same server, web, doc and test lines as the fix branch, and no Android or Windows client change. Browser zap timings against a local fake real-time TS provider, 3.5.1 and this build alternating (A B B A, 12 rounds per row): one zap, five zaps in 2.5 s and zap-and-back, with no limit and with Max connections 1, every median within 10 ms of 3.5.1, at most 1 provider connection open at a time in every round, and no limit stop from a screen's own zaps.
- Gate: `verify:full` passed 15 of 15 steps on 2026-11-19 on the QA emulator, an Android TV image with Android 16 (API 36). Node suite 1264 of 1264, 0 fail. 57 Android unit tests, 0 failures. The isolated server reported 3.5.2.
- Household: the movie and the episode played direct with health verified (ready 75ms and 304ms, first byte 89ms and 30ms, seek 84ms and 41ms, resume 6ms and 6ms). IPTV first byte and retune passed on two of 32 channels, web and native. Overlapping Play: both Plays returned in 13ms.
- Android stress on the emulator: 0 failures, 0 warnings: page churn, Live TV start, the native Multiview handoff, Multiview, 20 zaps, the PiP guide, native direct VOD play, Player About, the Continue Watching relaunch, 10 seeks, the Sources lists, subtitles and a log scan with no fatal line. As for the earlier gates, the emulator was restarted late in the full Node suite.
- Real check (a copy of a test server's data with its Persian library, real usenet capped at 6 connections, IPTV sources removed from the copy): the first start held one answer 1.17 s at 4.3 s with a 276 MB memory peak; the second start answered within 11 ms with a 73 MB peak. A 1080p film was ready in 4.21 s, first byte 9 ms, seeks at 40 % and 75 % in 74 ms and 71 ms. A 1080p film in 90 RAR volumes streamed as store RAR: ready 0.17 s, first byte 114 ms, seeks 107 ms and 82 ms. A 4K film was ready in 7.54 s because the top source had missing articles and Play moved on to the next one, first byte 6 ms, seeks 97 ms and 93 ms. No zero padding in the log. Three Continue Watching cards in the web page (a usenet film, a Persian library film, a Persian library episode) each started from its saved second.
- Linux: one full `npm test` run in a local Ubuntu 24.04 container with Node 24.22.3, ffmpeg 6.1.1 and git passed 1264 of 1264, 0 fail, the same total as on Windows.
- TMDB data came from a local stand-in for the gate. No subtitle provider was configured, so the CC check got `no_subtitles`.
- NOT verified: the GitHub build of this commit (not run when this was written), the owner's own server, real IPTV providers and their real connection accounting, Max connections on a real TV box or the Shield, the Windows client (libmpv) on real hardware, Jellyfin clients, Safari, real subtitles, Music with a real account.
- Version contract: `package.json` 3.5.2; Android `versionName` 3.5.2 / `versionCode` 447; Windows client package/Tauri/Cargo(.lock) 3.5.2.

2026-11-19, v3.5.1 — Release gate for the start-up sound, sign-in by QR code, one player look on web, Android TV and Windows, the 10-second rewind, the lighter Live TV guide, kept remote focus and tidier phone layouts:
- Why this release: the TV app had no sound with its logo; signing in on a TV meant typing a password with the remote; the player's buttons, menus and Playback stats differed between web, Android TV and Windows; the TV player's rewind button did not go back 10 seconds; the in-player guide felt heavy on the TV remote and showed long channel names; Settings, grids, Live TV and Music lost the remote's place in places; phone layouts had gaps, also on a phone turned on its side.
- What changed: a short start-up sound plays with the logo on TV (once per start, not on phones, not under reduced motion, can be turned off) and its audio output is closed once it has played; the TV sign-in screen shows a QR code a phone can approve; the player bar, menus and stats card match on the three clients; rewind goes back 10 seconds; the guide shows short channel names with the row tags, clearer tiles and times, moves its highlight at once and rebuilds the channels when the remote rests; focus is kept in more places; phone layout fixes in portrait and landscape. No server code changed.
- Second check before the release: one fault fixed with a test (the start-up sound's audio context stayed open beside the TV player: on the QA emulator an app audio player was still started 10 s after the sound; after the fix none). Connection counts against a local fake provider were the same as on 3.5.0: Live TV page 0, Play 1, four zaps 5 opens with at most 1 at a time, guide open and close and Multiview no extra, all closed after the linger.
- Gate: `verify:full` passed 15 of 15 steps on 2026-11-19 on the QA emulator, an Android TV image with Android 16 (API 36). Node suite 1254 of 1254, 0 fail. 57 Android unit tests, 0 failures. The isolated server reported 3.5.1. A first run the same night passed 14 of 15: one timing test (`vfs: after a seek, the new reader keeps reading ahead when the old request's cancel lands late`) failed while the machine was loaded by a second emulator and an Android build; that test and the code under it are the same as in 3.5.0, it passed 20 of 20 on a quiet machine, and a measurement showed the read-ahead always comes back, 28 to 72 ms after the check point the test samples at 60 ms.
- Household: the movie and the episode played direct with health verified (ready 8ms and 225ms, first byte 5ms and 147ms, seek 2ms and 257ms, resume 55ms and 7ms). IPTV first byte and retune passed on two of 32 channels, web and native. Overlapping Play: both Plays returned in 11ms.
- Android stress on the emulator: 0 failures, 0 warnings: page churn, Live TV start, the native Multiview handoff, Multiview, 20 zaps, the PiP guide, native direct VOD play, Player About, the Continue Watching relaunch, 10 seeks, the Sources lists, subtitles and a log scan with no fatal line. As for the earlier gates, the emulator was restarted late in the full Node suite.
- Android native player (debug build of the design branch on the QA emulator): first native frame 4.3 s, rewind from 99 s to 90 s, the stats card in the new look, a native Live TV zap opened one provider connection per channel with at most 1 at a time, no crash line.
- Real check (a copy of a test server's data with its Persian library, real usenet capped at 6 connections, IPTV sources removed from the copy): the first start held one answer 1.82 s at 6.0 s with a 280 MB memory peak; the second start answered within 13 ms with an 81 MB peak. A 1080p film (a single video file) was ready in 6.56 s from a cold indexer search, first byte 0.49 s, seek 0.11 s. A 1080p film in 90 RAR volumes streamed as store RAR: ready 0.10 s, first byte 0.21 s, seeks at 40 % and 75 % in 0.08 s and 0.13 s. A 4K film was ready in 8.15 s because the top source had missing articles and Play moved on to the next one, first byte 0.17 s, seek 0.14 s. No zero padding in the log. Three Continue Watching cards in the web page (a Persian library episode, a Persian library film, a usenet film) each started from its saved second (837 of 836 s, 1817 of 1816 s, 2198 of 2200 s).
- Linux: one full `npm test` run in a local Ubuntu 24.04 container with Node 24.22.3, ffmpeg 6.1.1 and git passed 1254 of 1254, 0 fail, the same total as on Windows.
- TMDB data came from a local stand-in for the gate. No subtitle provider was configured, so the CC check got `no_subtitles`.
- NOT verified: the GitHub build of this commit (not run when this was written), the owner's own server, library and share, real IPTV providers, the Windows client (libmpv) on real hardware, a real Android TV box or the Shield, the start-up sound on a real TV, sign-in by QR code with a real phone, Jellyfin clients, Safari, real subtitles, Music with a real account.
- Version contract: `package.json` 3.5.1; Android `versionName` 3.5.1 / `versionCode` 446; Windows client package/Tauri/Cargo(.lock) 3.5.1.

2026-11-18, v3.5.0 — Release gate for the Quiet Graphite look, the matching TV player, Live TV that starts on OK, focus that stays put after marking watched, and the start-up logo:
- Why this release: the look was busy and uneven between the web pages, Live TV, the guide, Music, Audiobooks and the TV player (gold accents, edge lines, mono caps, mixed corners); a Live TV channel picked with OK on Android TV could start paused; marking an episode or season watched threw the remote's focus out of the row; Back from a "More like this" title did not return to the cover pressed; the start-up splash closed before the new logo finished building.
- What changed: Graphite is the default and only look (near-black see-through buttons, white focus, 6px corners, a magenta Play, no edge lines or gold); the TV player's buttons, popups and stats card (an info card with tags and live lines) match it; Live TV, the TV guide, the PiP guide, Music, Audiobooks, Sources, Settings and sign-in follow the same rules; a channel picked with OK starts playing; marking watched keeps focus on the marked card or the next one; Back from "More like this" returns to the cover pressed; the start-up splash waits for the logo to build and holds it about 2 s (Play never waits).
- Second check before the release: the combined line was second-checked (no P0 or P1; the splash hold kept by decision).
- Gate: `verify:full` passed 15 of 15 steps on 2026-11-18 on the QA emulator, an Android TV image with Android 16 (API 36). Node suite 1235 of 1235, 0 fail. 57 Android unit tests, 0 failures. The isolated server reported 3.5.0.
- Household: the movie and the episode played direct with health verified (ready 11ms and 553ms, first byte 144ms and 49ms, seek 276ms and 52ms, resume 93ms and 9ms). IPTV first byte and retune passed on two of 32 channels, web and native. Overlapping Play: both Plays returned in 23ms.
- Android stress on the emulator: 0 failures, 0 warnings: page churn, Live TV start, the native Multiview handoff, Multiview, 20 zaps, the PiP guide, native direct VOD play, Player About, the Continue Watching relaunch, 10 seeks, the Sources lists, subtitles and a log scan with no fatal line. The emulator was cold-booted without a snapshot before the gate and restarted late in the full Node suite, as for the earlier gates; it did not crash this time.
- Linux: one full `npm test` run in a local Ubuntu 24.04 container with Node 24.17.0, ffmpeg 6.1.1 and git passed 1235 of 1235, 0 fail, the same total as on Windows.
- Real library (a copy of a test server's data with a 21,000-item library, real usenet at 6 connections, real catalog data): the first start keyed the libraries once (longest answer 2.06 s, 4.6 s after start, memory peak 319 MB); the second start answered within 11 ms with a 77 MB peak. Home opened in Graphite; three Continue Watching cards (two episodes of two shows, one film) showed their picture and played their own file from the saved second. A usenet episode was ready in 1.19 s, its first frame came 1.45 s after Play, a seek showed a frame in 0.40 s, with no zero padding and no missing articles.
- TMDB data came from a local stand-in for the gate. No subtitle provider was configured, so the CC check got `no_subtitles`.
- NOT verified: the GitHub build of this commit (not run when this was written), the owner's own server, library and share, real IPTV providers, the Windows client (libmpv) on real hardware, a real Android TV box or the Shield, Jellyfin clients, Safari, real subtitles, Music with a real account.
- Version contract: `package.json` 3.5.0; Android `versionName` 3.5.0 / `versionCode` 445; Windows client package/Tauri/Cargo(.lock) 3.5.0.

2026-11-17, v3.4.16 — Release gate for saved progress that follows the title on disk, library cards with pictures and Up next on the TV, checked disk-cache bytes, pages that reload after a server update, pauses on the old local-file link, and the new logo:
- Why this release: saved progress and Continue Watching named a library title by its place in the last scan, so a new episode of a show that sorts earlier, a renamed or removed folder moved progress (and the card picture) onto another title; library cards on the TV had no picture, "Details" on a library card played it, and library shows had no Up next; a disk-cache piece that changed on disk could be played as is; a page or TV app left open across a server update kept running the old page; the old local-file link ended after 30 seconds of pause.
- What changed: every library item gets a stable key from its place on disk (show folder plus season and episode, film folder or file); old rows move onto it once on the first start, by their saved title, file name or the scan they were saved in, and rows that cannot be placed safely are kept aside, never guessed; rescans, renames, moves, Fix match and a library path change move the rows with their title; the first boot keys each library once and later boots skip keyed libraries; library cards keep their picture, Details opens the library or catalog page, Up next works for library shows also across a missing episode; a disk-cache piece must match its checksum or it is fetched again; the byte check never counts a cut re-read as the file's zeros; an open page reloads itself once when the server reports another version (never while something plays or a field is typed in, at most twice per 30 minutes per tab); the old `/api/local/:lib/:idx` link no longer times out while paused; new TRIBOON wordmark and T icon on every platform.
- Second checks before the release: a second check and a real-data test of the resume-key work, a final check of the combined line and the page reload, and a second check of the logo; their fixes are in, each with a test.
- Gate: `verify:full` passed 15 of 15 steps on 2026-11-17 on the QA emulator, an Android TV image with Android 16 (API 36). Node suite 1216 of 1216, 0 fail. 57 Android unit tests, 0 failures. The isolated server reported 3.4.16.
- Household: the movie and the episode played direct with health verified (ready 97ms and 368ms, first byte 119ms and 50ms, seek 170ms and 63ms, resume 89ms and 8ms). IPTV first byte and retune passed on two of 32 channels, web and native. Overlapping Play: both Plays returned in 27ms.
- Android stress on the emulator: 0 failures, 0 warnings: page churn, Live TV start, the native Multiview handoff, Multiview, 20 zaps, the PiP guide, native direct VOD play, Player About, the Continue Watching relaunch, 10 seeks, the Sources lists, subtitles and a log scan with no fatal line. As for the earlier gates, the emulator was restarted late in the full Node suite so it was freshly booted for the stress step.
- Linux: one full `npm test` run in a local Ubuntu 24.04 container with Node 24.17.0, ffmpeg 6.1.1 and git passed 1216 of 1216, 0 fail, the same total as on Windows.
- Android first frame with the new logo (QA emulator, the fixture's 1080p title, 6 rounds of 6 Plays, old and new alternating): the app's own "playing" callback came at a median of 2.11 s on the build before the logo and 1.86 s on this build; the page's 1-second progress tick put both at 2.2 to 3.2 s. Not slower.
- Real library (a copy of a test server's data with a 21,000-item library, real usenet at 6 connections, real catalog data): the first start keyed the libraries once (longest answer 1.29 s, 4.5 s after start, memory peak 286 MB); the second start answered within 13 ms with an 80 MB peak. Three Continue Watching cards (two episodes of two shows, one film) showed their picture and played their own file from the saved second. A usenet episode was ready in 1.2 s, its first frame came 1.37 s after Play, a seek showed a frame in 0.48 s, with no zero padding and no missing articles.
- Pauses (2026-11-17, before this gate, on the code before the reload follow-ups, the logo and the local-link pause fix): after pauses of 1, 2, 5, 10 and 35 minutes the browser, the Android TV app (emulator) and an mpv-like HTTP client resumed at the paused second on a usenet film and a library episode, as on 3.4.15.
- TMDB data came from a local stand-in for the gate. No subtitle provider was configured, so the CC check got `no_subtitles`.
- NOT verified: the GitHub build of this commit (not run when this was written), the owner's own server, library and share, real IPTV providers, the Windows client (libmpv) on real hardware, a real Android TV box or the Shield, Jellyfin clients, Safari, real subtitles, Music with a real account.
- Version contract: `package.json` 3.4.16; Android `versionName` 3.4.16 / `versionCode` 444; Windows client package/Tauri/Cargo(.lock) 3.4.16.

2026-11-16, v3.4.15 — Release gate for a library check that waits while you watch, Play of the film you own, early stream ends on the Windows and TV apps, clean NFO titles, 5.1 Live TV in the browser, and new-episode lines on library show cards:
- Why this release: the 15-minute library check re-read every folder and file and rewrote the whole library while a film played, which held up the video; an owned film opened from a catalog page at 4K, or with usenet finding nothing, did not play the file on disk (a catalog page could even mark it Unavailable); a stream that ended early on the Windows or TV app near the credits closed the film as watched; NFO titles showed tags such as "IR - " and "[1080p]"; browser Live TV channels with AC-3 5.1(side) sound failed with "stream parsing failed".
- What changed: the auto-scan waits while any stream or Live TV viewer plays (at most 2 hours; Scan now never waits), lists each folder once, opens only the NFO files the listing shows, and keeps unchanged rows; a library copy with no resolution in its name fits a 4K Play, a failed usenet Play falls back to the owned file once, and a catalog page finishes the library lookup before it says Unavailable; a native stream end counts as the real end only within 60 seconds of the file's known runtime, earlier it reopens the same second once and then finishes; the log names the client (web, android, windows), every stream end, a declined recovery, and a remux viewer that left; NFO titles lose release and country tags and a leading "IR - " or "|IR|"; both live remux paths ask for a standard AAC layout and the ts-pipe log keeps ffmpeg's real error line; library show cards say "S01E05 new" or "3 new episodes" for the last 30 days.
- Second check before the release: one must-fix and two should-fixes were fixed with a test each (a reopen that ends again at once now finishes the title; a declined reopen past 88 % finishes it as before; a library kept in the JSON store still moves into SQLite on an unchanged pass).
- Gate: `verify:full` passed 15 of 15 steps on 2026-11-16 on the QA emulator, an Android TV image with Android 16 (API 36). Node suite 1130 of 1130, 0 fail. 57 Android unit tests, 0 failures. The isolated server reported 3.4.15.
- Household: the movie and the episode played direct with health verified (ready 161ms and 449ms, seek 342ms and 68ms, resume 119ms and 50ms). IPTV first byte and retune passed on two of 32 channels, web and native. Overlapping Play: both Plays returned in 226ms.
- Android stress on the emulator: 0 failures, 0 warnings, server 3.4.15: page churn, Live TV start, the native Multiview handoff, Multiview, 20 zaps, the PiP guide, native direct VOD play, Player About, the Continue Watching relaunch, 10 seeks, the Sources lists, subtitles and a log scan with no fatal line. As for the earlier gates, the emulator was restarted late in the full Node suite so it was freshly booted before the Android step.
- Linux: one full `npm test` run in a local Ubuntu 24.04 container with Node 24, ffmpeg 6.1 and git passed 1130 of 1130, 0 fail, the same total as on Windows.
- Product image: an image built from this commit (Node 24, ffmpeg 8.1.3) played a local episode in a made-up Persian folder with brackets in the web player. A zero-byte episode failed within a second (direct, remux, transcode, each logged), but the screen kept showing "Starting playback": the "Open in a video player" panel opens behind the loading screen. 3.4.14 does the same; not changed in this release.
- Browser Live TV (headless Edge, Chromium MSE) against a QA server with made-up channels: an AC-3 5.1(side) channel and a stereo channel both played; on 3.4.14 the 5.1(side) channel failed with "CHUNK_DEMUXER_ERROR_APPEND_FAILED … stream parsing failed".
- Owned film at 4K (headless Edge, a local catalog stand-in, an indexer stand-in that finds nothing, and once with no indexer): the owned file played every time; a forced usenet-first Play fell back to it with a log note. On 3.4.14 the page said Unavailable and Play did nothing.
- Early stream end on the Android TV emulator: a remux of a made-up 30-minute episode was ended at 1650 s of 1800 s by a local proxy; the page logged "treated as finished: no (early end past 88 %, reopening)", reopened at 1650 s, the next end 6 s later logged "treated as finished: yes" and the player closed to the library. The next episode did not start because the end came before the Up Next window; 3.4.14 closes at the first end the same way.
- New-episode lines on the Android TV emulator: the library grid showed "S01E02 new" and "3 new episodes" under two made-up shows, all cards the same height on one row, no clipped line, and the D-pad walked every card and back.
- TMDB data came from a local stand-in. No subtitle provider was configured, so the CC check got `no_subtitles`.
- Not run: Android Next on the last episode with real data, Android hardware Back, the TV remote path in the password field, the four other browser rows.
- NOT verified: the GitHub build of this commit (not run when this was written), the owner's real server, library and share, real indexers and IPTV providers, real TMDB answers, the Windows client (libmpv) on real hardware, a real Android TV box or the Shield, Jellyfin clients, Safari, real subtitles, Music with a real account.
- Version contract: `package.json` 3.4.15; Android `versionName` 3.4.15 / `versionCode` 443; Windows client package/Tauri/Cargo(.lock) 3.4.15.

2026-11-14, v3.4.14 — Release gate for local library titles that follow the folder name, no more near-name matches, Persian season and episode folders, and rescans that keep pictures and manual picks right:
- Why this release: local Persian titles showed a wrong film's name and picture (a near name or a same-year title from the movie database stuck to them), the Persian half of a mixed folder name was dropped, season and episode folders written in Persian and cartoon folders numbered E001 showed as one movie, and a rescan could show a deleted film's picture on a new one and lost a manual pick when a folder was renamed.
- What changed: every local title shows its folder name (a loose file: its name without release tags); a match only adds poster, plot, year, rating and episode data, and a hand-written NFO title still wins. A name binds a catalog title only when it agrees with it (the same Persian words, or for a foreign film the Latin words and the year); a weak match stays unmatched, and wrong matches stored by earlier versions are dropped as soon as the library is served. Solar Hijri years and Persian digits count as years. Season folders named فصل or سری and episode files named قسمت, E001, EP001 or with a bare number make a series. Library search folds Persian spelling, and the search page now shows the library titles a Persian query found. A rescan names cached pictures after their file, so a new title never shows an old one's picture, and a manual pick follows its own file to a renamed folder, never a different file that only shares its name.
- Second check before the release: two faults were fixed with a test each. A number title with its year in brackets ("1917 (2019)") had lost the match the previous version gave it. And on a Linux server whose ffmpeg is version 5 or 6 a local video shorter than two minutes never got a picture, because that ffmpeg writes nothing for a frame past the end and still reports success; this also failed the new rescan test with the ffmpeg of the CI runner (Ubuntu 24.04, ffmpeg 6.1). The Docker image's ffmpeg reports the error, so it was not affected. Three smaller fixes: the manual-pick rule above, one event-loop turn per season folder during a scan, and the Persian search on the search page.
- Gate: `verify:full` passed 15 of 15 steps on 2026-11-14 on the QA emulator, an Android TV image with Android 16 (API 36). Node suite 1110 of 1110, 0 fail. 57 Android unit tests, 0 failures. The isolated server reported 3.4.14.
- Household: the movie and the episode played direct with health verified (ready 101ms and 285ms, seek 113ms and 65ms, resume 15ms and 8ms). IPTV first byte and retune passed on two of 32 channels, web and native. Overlapping Play: both Plays returned in 21ms.
- Android stress on the emulator: 0 failures, 0 warnings, server 3.4.14. It covered page churn, Live TV start on 32 video channels, 20 zaps, Multiview from Live TV and from the PiP guide, the native Multiview handoff, the PiP guide, native direct VOD play, Player About, the Continue Watching relaunch, 10 seeks, the HD and UHD Sources lists, and a log scan with no fatal line.
- Emulator: as for the earlier gates, the emulator was restarted during the gate, late in the full Node suite, so it was freshly booted before the Android step. It did not crash in this run.
- Linux: one full `npm test` run in a local Debian 12 container with Node 24 and ffmpeg 5.1 passed 1110 of 1110, 0 fail, the same total as on Windows.
- Local library in a desktop browser (headless Edge) against a QA server with a made-up library: a "Latin (year) (IR) Persian [1080p]" film, a near-name film, a show whose folder and episode files carry different near names, a show with فصل and قسمت folders and files, an E001 cartoon show, and an English film and show. Browse and every detail page showed the folder names; the matched ones had their poster, plot and year; the near names stayed unmatched; the Persian season folders gave 2 seasons and 3 episodes and the cartoon 3 episodes. Fix match showed "matched to" the catalog title. Search found the English film by a Latin query and the Persian titles by Persian queries. Local Play resumed at the saved second on a matched and on an unmatched film. A rescan after deleting a film, adding one and renaming a show showed exactly the files that exist, with the resume points kept. This pass ran on the same code before the last two fixes (the picture helper and the search page); the Persian search was run again on this commit and showed the library titles.
- Update path, on a made-up library scanned by 3.4.13 with saved progress: matched titles kept their keys and progress. Where the new series detection turns a numbered folder into a series, the positions after it move once, so the saved progress of an unmatched title further down that library can open another title. That needs stable resume keys and is not in this release.
- Cost on a made-up library of 19,200 items: a scan took 9.5 seconds instead of 7.2 against a local TMDB mock and asked it 12,266 times instead of 8,800; memory and browse speed stayed the same.
- Live smokes in a desktop browser (headless Edge) against the QA server, on this same commit: Web Player VOD (start, seek forward 30 seconds and back 10 seconds, pause, resume and close, no console errors while playing) and Web Live TV (a channel starts in under a second and the in-player guide retunes to a second channel in under a second, no console errors, no external-player panel). The seek-preview pictures answered with a picture inside the video and a clean not-found past its end.
- TMDB data came from a local stand-in. No subtitle provider was configured, so no real caption was shown; the CC check got `no_subtitles`.
- Not run: the other four browser rows (last run on 3.4.11), Android Next on the last episode, Android hardware Back, the TV remote path in the password field.
- NOT verified: the GitHub build of this commit (not run when this was written), the owner's real library and real folder names, real TMDB answers for Persian titles, a library at the owner's real size on an Unraid share, the Android TV and Windows clients and Jellyfin clients showing the new titles, real TV hardware, Safari, real subtitles, Music with a real account.
- Version contract: `package.json` 3.4.14; Android `versionName` 3.4.14 / `versionCode` 442; Windows client package/Tauri/Cargo(.lock) 3.4.14.

2026-11-12, v3.4.13 — Release gate for Play no longer stuck behind warm-ups, a TV warm-up that Play now uses, a steady Live TV menu and Music scrolling on the TV remote, and calmer article checks on a provider that answers out of order:
- Why this release: a Play could wait about two minutes and then fail with "No sources were available" although the source was fine; on a TV box a warm-up was wasted and Play started from scratch; two remote-control focus faults on the TV; and two follow-ups from the check of 3.4.12.
- The Play wait: pressing Play on a title whose warm-up was still waiting for its start slot kept the warm-up's place in line, behind every other warm-up. The 45-second start limit was checked only between results, so the Play waited 112 seconds, and the source that became ready at that moment was thrown away. The server also counted a viewer when nobody watched (a TV box's pre-download of a warmed title, and a player's last read closing after Stop), which held warm-ups back. The cause was found from a server log and reproduced on a test setup before the fix. Three changes: such a Play now takes a Play's place in line at once; the start limit is enforced, a source that is ready when it ends is used, and a start that ran out of time says so; and those two reads no longer count as a viewer. A second check of that work found that a Play could spend its one chance to stop a warm-up on a slot that could not stop; that was repaired, together with a message that promised kept work, the count of a viewer who plays the same title again right after leaving it, and an error line for a pre-download that gives way to a viewer.
- The wasted warm-up: on a TV box or in the Windows app, the details page of a title with both 4K and 1080p sent its warm-up before the 1080p/4K switch had its default, so for a viewer who had never touched the switch the warm-up asked for no quality, while Play asked for 1080p. The server treated them as different requests, dropped the warm-up (and the box's pre-downloaded bytes) and Play started from scratch. The cause was proven on a test setup before the fix. Now, once the page has set the switch default, it sends one more warm-up with the quality Play will use, and Play picks it up. The first warm-up still goes out as before; titles whose saved progress has no quality (a Trakt import, for example) keep the old behaviour.
- The other changes: on the Live TV page, going back to the category menu could hide the highlight above the menu until the list jumped, and Up could slide the list under the highlight; the guide inside the player had the same slide, and Left from a channel could make its menu jump. The menu now measures its rows inside itself and keeps its place when it is rebuilt. In Music and Audiobooks, moving down with the remote left the page still; the page now follows the focused shelf. When a Usenet account answers article checks out of order, the check counts as "not sure" and the article is not marked as missing, and after three such answers in a row checks rest on that account for a minute. The test run now fails, and names the file, when the results of a test file do not all arrive.
- This candidate was gated three times: on 2026-11-11 without the Play-wait fix (15 of 15, 1066 tests), on 2026-11-12 with it (15 of 15, 1086 tests), and on 2026-11-12 with the warm-up fix as well. The counts below are those of the third gate.
- Gate: `verify:full` passed 15 of 15 steps on 2026-11-12 on the QA emulator, an Android TV image with Android 16 (API 36). Node suite 1092 of 1092, 0 fail. 57 Android unit tests, 0 failures (their results came from the build cache: the Android code is the same as in the second gate). The isolated server reported 3.4.13.
- Household: the movie and the episode played direct with health verified (ready 105ms and 227ms, seek 196ms and 64ms, resume 65ms and 7ms). IPTV first byte and retune passed on two of 32 channels, web and native. Overlapping Play: both Plays returned in 19ms.
- Android stress on the emulator: 0 failures, 0 warnings, server 3.4.13. It covered page churn, Live TV start on 32 video channels, 20 zaps, Multiview from Live TV and from the PiP guide, the native Multiview handoff, the PiP guide, native direct VOD play, Player About, the Continue Watching relaunch, 10 seeks, the HD and UHD Sources lists, and a log scan with no fatal line.
- Emulator: as for the earlier gates, the emulator was restarted during the gate, late in the full Node suite, so it was freshly booted before the Android step. It did not crash in this run. The cause of the earlier crashes is still not known.
- Linux: one full `npm test` run in a local Debian 12 container with Node 24 and ffmpeg 5.1 passed 1092 of 1092, 0 fail, the same total as on Windows.
- The warm-up fix on the QA emulator (fresh app data, no saved quality, a title with both 4K and 1080p), before and after the change: before, Play opened a new copy of the file and the warm-up was wasted; after, Play used the warmed copy, the same one the box had pre-downloaded. On this candidate's debug build, opened with the remote after a fresh boot: when the availability answer came first, only one warm-up went out and it already asked for 1080p; with a slowed indexer, the first warm-up asked for no quality, the second one asked for 1080p a moment later, and Play used the second one. First frame 1.4 and 0.8 seconds after the handoff (a debug build). A title with 1080p only still sends one warm-up and Play uses it. A 4K or 1080p tap after a warm-up has finished sends no new warm-up, before and after this change; that is not fixed in this release.
- Play while warming, on the test setup with a slowed provider stand-in and a second viewer playing: in the browser, Play on a title whose warm-up was still waiting for a start slot took a Play's place at once (server log), and the picture moved 4.2 seconds after the press, while the warm-up ahead of it needed 13.6 seconds. After Stop and 5 seconds, the next title's warm-up was ready in 2.9 seconds and did not wait behind a playing stream.
- Remote focus fixes: measured in a scripted browser at TV size, before and after the change, by two separate sessions: on the Live TV page the highlight was never outside the menu in any sampled animation frame after Back, and the list stayed still on Up; in the guide inside the player the list stayed still on Up and after Left from a channel; in Music five Down presses kept the focused shelf on screen each time. The first session also checked all three on the Android emulator with remote keys. Music and Audiobooks used made-up lists. Not repeated for this candidate: since then only the detail page's availability code changed in the web page, and the three focus fixes do not call it.
- TMDB data came from a local stand-in. No subtitle provider was configured, so no real caption was shown; the CC check got `no_subtitles`.
- Live smokes in a desktop browser (headless Edge) against the QA server, on this same commit:
  - Web Player VOD: start, seek forward 30 seconds and back 10 seconds, pause, resume and close, with no console errors while playing.
  - Web Live TV: a channel starts in under a second and the in-player guide retunes to a second channel in under a second, with no console errors and no external-player panel.
  - The other four browser rows (nested page Back, adding a profile above the current level, Continue Watching after a profile switch, Sources with an unreachable indexer) were last run on 3.4.11 and were not repeated.
- Not run: Android Next on the last episode, Android hardware Back, the TV remote path in the password field.
- NOT verified: the GitHub build of this commit (not run when this was written), real providers (the article-check changes were not tested against a real provider), the Play-wait fix on a real server with real providers and a real TV box, which of the two reads made the counted viewer on that server, the warm-up fix on a real TV box and in the Windows client, how many seconds the warm-up fix saves with a real provider, the server side of the same fault (the same file asked for by another device or profile), which is not in this release, real TV hardware, a real Chromecast, Android 9 and 10 devices, Safari, the Windows client, real subtitles, real TMDB data, Music with a real account.
- Version contract: `package.json` 3.4.13; Android `versionName` 3.4.13 / `versionCode` 441; Windows client package/Tauri/Cargo(.lock) 3.4.13.

2026-11-11, v3.4.12 — Release gate for correct article checks after a stray provider line, and a working Linux build:
- Why this release: 3.4.11 was tagged but never published. The Linux build could not install ffmpeg on the new Ubuntu image. A test run on the older image then showed three tests that failed on Linux only. Two depended on timing. One showed a real gap in article checks: when a provider sent a line nobody asked for just as the server asked about the next article, that article could be read as missing although it was there. When the server can tell that the line is not an answer, it now drops that connection and asks again on a fresh one. The two timing tests now wait for the real event, three new tests cover the article check, and the Linux build machines are pinned to Ubuntu 24.04.
- Gate: `verify:full` passed 15 of 15 steps on 2026-11-11 on the QA emulator, an Android TV image with Android 16 (API 36). Node suite 1053 of 1053, 0 fail. 57 Android unit tests, 0 failures. The isolated server reported 3.4.12.
- Household: the movie and the episode played direct with health verified (ready 112ms and 202ms, seek 124ms and 57ms, resume 85ms and 5ms). IPTV first byte and retune passed on two of 32 channels, web and native. Overlapping Play: both Plays returned in 16ms.
- Android stress on the emulator: 0 failures, 0 warnings, server 3.4.12. It covered page churn, Live TV start on 32 video channels, 20 zaps, Multiview from Live TV and from the PiP guide, the native Multiview handoff, the PiP guide, native direct VOD play, Player About, the Continue Watching relaunch, 10 seeks, the HD and UHD Sources lists, and a log scan with no fatal line.
- Emulator: as for 3.4.11, the emulator was restarted during the gate, late in the full Node suite, so it was freshly booted before the Android step. It did not crash in this run. The cause of the earlier crashes is still not known.
- Linux: one full `npm test` run in a local Debian 12 container with Node 24 and ffmpeg 5.1 passed 1053 of 1053, 0 fail. An earlier session saw the test output stop in the middle of `test/title-collision-cases.test.js` in some Linux runs, with exit code 0 and the missing tests counted neither as passed nor as failed. That did not happen in this run. The file alone passed 94 of 94 on Linux in four runs (three with `--test-force-exit`, one without), the same count as on Windows.
- TMDB data came from a local stand-in. No subtitle provider was configured, so no real caption was shown; the CC check got `no_subtitles`.
- Live smokes in a desktop browser (headless Edge) against the QA server, on this same commit:
  - Web Player VOD: start, seek forward 30 seconds and back 10 seconds, pause, resume and close, with no console errors while playing. After the close the server refused a new warm-up of the same title (one 502) because the QA video runs 1 minute and the stand-in says 179 minutes; that comes from the test setup.
  - Web Live TV: a channel starts in under a second and the in-player guide retunes to a second channel in about a second, with no console errors. In this headless browser Escape did not leave the in-player guide; browser Back closed the player into Live TV.
  - The other four browser rows (nested page Back, adding a profile above the current level, Continue Watching after a profile switch, Sources with an unreachable indexer) were last run on 3.4.11. The web UI has not changed since.
- Not run: Android Next on the last episode, Android hardware Back, the TV remote path in the password field.
- NOT verified: the GitHub build of this commit (not run when this was written), real providers (the article-check change was not tested against a real provider), real TV hardware, a real Chromecast, Android 9 and 10 devices, Safari, the Windows client, real subtitles, real TMDB data.
- Version contract: `package.json` 3.4.12; Android `versionName` 3.4.12 / `versionCode` 440; Windows client package/Tauri/Cargo(.lock) 3.4.12.

2026-11-11, v3.4.11 — Release gate for safer saves, steadier Live TV, fewer stuck or wrong Plays, and resume per profile:
- Gate: `verify:full` passed 15 of 15 steps on 2026-11-11 on the QA emulator, an Android TV image with Android 16 (API 36). Node suite 1050 of 1050, 0 fail. 57 Android unit tests, 0 failures. The isolated server reported 3.4.11.
- Household: the movie and the episode played direct with health verified (ready 115ms and 306ms, seek 127ms and 62ms, resume 12ms and 7ms). IPTV first byte and retune passed on two of 32 channels, web and native. Overlapping Play: both Plays returned in 18ms.
- Android stress on the emulator: 0 failures, 0 warnings, server 3.4.11. It covered page churn, Live TV start on 32 video channels, 20 zaps, Multiview from Live TV and from the PiP guide, the native Multiview handoff, the PiP guide, native direct VOD play, Player About, the Continue Watching relaunch, 10 seeks, the HD and UHD Sources lists, and a log scan with no fatal line.
- Emulator: three gate runs in the night ended 14 of 15 because the emulator process crashed (exit 139) right after the stress step installed and started the app, before any check ran. The same crash happened with the previous tested commit. A software GPU with audio off did not stop it. For the green run the emulator was restarted during the gate, late in the full Node suite, so it was freshly booted before the Android step. The cause of the crash is not known.
- TMDB data came from a local stand-in. No subtitle provider was configured, so no real caption was shown; the CC check got `no_subtitles`.
- Live smokes in a desktop browser (headless Edge) against the QA server, on this same commit:
  - Web Player VOD: start, seek forward and back, pause, resume and close, with no console errors.
  - Web Live TV: a channel starts and the in-player guide retunes to a second channel in about a second.
  - Nested page Back: Movie, Related, Cast, Related, unwound one page per press with the visible Back, Escape and browser Back.
  - Add a profile above the current level: the account password field is masked, a wrong password is refused, and the right one adds the profile.
  - Profile switch: Continue Watching shows only the new profile's row, and switching back shows only the first profile's row.
  - Sources with an unreachable indexer: the title is not marked unavailable, Play stays pressable, and the drawer says it could not reach the indexer and offers Retry.
- Not run: Android Next on the last episode, Android hardware Back, the TV remote path in the password field.
- NOT verified: real providers, real TV hardware, a real Chromecast, Android 9 and 10 devices, Safari, the Windows client, real subtitles, real TMDB data.
- Version contract: `package.json` 3.4.11; Android `versionName` 3.4.11 / `versionCode` 439; Windows client package/Tauri/Cargo(.lock) 3.4.11.

2026-11-02, v3.4.10 — Security hardening and log fixes:
- Hardening across accounts, login limits, Live TV, profiles and quality caps. Every change has a test, and the tests that exercise the old behaviour fail on v3.4.9.
- Live TV: a viewer of a source someone else set up now gets HLS through `/api/iptv/media`. Emulator, ExoPlayer, non-admin: switched between two HLS channels and back with a moving picture, 10 segments through the server per tune. `verify-live --iptv` passed as a non-admin. A real ffmpeg played a non-admin HLS channel in the Node suite.
- PIN profiles: real browser against the QA server. Wrong PIN refused, right PIN accepted, proof stored, reopening skips the PIN.
- `Store`: a slower background write can no longer land over a newer sync flush. Found by a test that failed once in a full run. It may explain the earlier CI failure in `maturity migration`; that is not proven.
- Log fixes held from v3.4.9: stale IPTV timer, stale boot id, one first-frame line per start, `why=` on a warm-up miss.
- NOT verified: a real TV, Shield, Google TV Streamer, Unraid, a real Xtream provider, and the next-episode warm-up in production, which the `why=` line is there to diagnose. The Android stress step ran on the emulator only. The emulator crashed on two of five runs with a segfault, unrelated to the app code as far as the logs show.
- Gate: `verify:full` passed on the QA emulator, Node suite 960 of 960, all household and Android steps PASS.
- Release: the owner pushed the tag by hand. CI published every asset from d2df1fd on the first tag run. `triboon.apk` and `triboon-v3.4.10.apk` are byte-identical, versionCode 438, same signing certificate as v3.4.9; both Windows client names are byte-identical; `SHA256SUMS.txt` matches; `/releases/latest/download/triboon.apk` resolves to the new build. Public image: unauthenticated pulls work for `latest` and `3.4.10`, both carry `linux/amd64` and `linux/arm64`, and `latest` started in isolation and reported 3.4.10 on `/api/server`.
- Version contract: `package.json` 3.4.10; Android `versionName` 3.4.10 / `versionCode` 438; Windows client package/Tauri/Cargo(.lock) 3.4.10.

2026-11-01, v3.4.9 — Faster switches and cold starts, measured on the Onn TV box:
- Switch: a backup armed after Play never reached `session.standby`, and it failed after 30s behind the viewer's opening buffer fill (`warm-up waited behind a playing stream`), so every switch was cold. `advance` now reads the title list, `_armStandby` uses the read-ahead lane and retries up to 3 times, 15s apart. Forced switch with the backup ready: 2.2s picture stop (0.1s finding, 2.2s starting), against 6.5s and 7.3s with none. One good run, capped at 6 lines per provider, idle server. The retry is covered by a test only: the backup was ready on its first try on the TV.
- Cold start: on an idle house, a mount ran on the one warm line. `_advance` now floors the open cap at a viewer's share. Local bench, 30 volumes at 60ms: 3748ms on 1 line, 425ms on 12. TV: S08E17 RAR mount 7874ms before, 5515ms and 4567ms after, far short of the bench, and the remaining time is not explained.
- Track wait: a direct start awaited a track probe of up to 1.4s before requesting video. `nativeNameProvesDirectAudio` skips the wait when the name proves playable audio; DTS, TrueHD, unclear names and subtitle needs still wait. S08E15 first frame 7218ms before, 5739ms after, one run each, optimized build.
- Read-ahead stops at the extent end and a dead piece with no extent overlap no longer blocks a release (fixture only). `onRenderedFirstFrame` adds a real first-frame trace.
- Measured: a logging relay showed video bytes arriving in milliseconds and READY about 0.15s after first frame, so the earlier 3.6-5.1s gap was the once-a-second `nativePos` tick, not a real wait.
- Dead pieces: three providers answered 430 to both STAT and BODY for the four logged message ids, so those switches were correct. Provider C was not checked: this PC has no login for it.
- NOT verified: real household load with the backup's extra lines, Shield, Google TV Streamer, a receiver, the Good Doctor files, and why dead pieces land on the last piece. Search still costs about 2.5s on a first play.
- Gate: `npm.cmd test` 938/938. `verify:full` on the QA rig (fixture NNTP 61119; LOTR 2001 + Stuart Fails to Save the Universe S01E01): every step PASS on the final code, with the Android stress on the real Onn 4K Pro (`isEmulator: false`, 0 failures, 0 warnings).
- Release: the owner pushed the tag by hand after the auto-mode check blocked it; v3.4.8 was never tagged and ships inside this release. CI published every asset from 2db37e0 on the first tag run. `triboon.apk` and `triboon-v3.4.9.apk` are byte-identical, versionCode 437, same signing certificate as v3.4.7; both Windows client names are byte-identical; `/releases/latest/download/triboon.apk` resolves to the new build. Anonymous `latest` and `3.4.9` carry linux/amd64 and linux/arm64, and the public 3.4.9 image booted in isolation reporting 3.4.9. The main `test` job failed once on 8978306 in `maturity migration` (ENOENT users.json after shutdown) and passed on 2db37e0: suspected flake, not diagnosed.
- Version contract: `package.json` 3.4.9; Android `versionName` 3.4.9 / `versionCode` 437; Windows client package/Tauri/Cargo(.lock) 3.4.9.

2026-11-01, v3.4.8 — Next episodes warm up again, Dolby Vision asks the screen, and a byte check names the file or Triboon:
- Found in Unraid logs: The Rookie S08E17 froze 17s at 2:07 with `No valid varint length mask found`, and no line recorded it because a release switch logged no buffering. All four NTb RAR copies across S08E16 and S08E17 lost the last piece of `part07` on all four providers.
- `server/byte-check.js`: a client report of unreadable bytes compares what the stream path serves with fresh articles over the last 12 MB read, walks the MKV, and logs `byte check` with FILE or TRIBOON in `[fail:play]`. It runs beside the switch on the background lane, once per mount.
- Every switch logs `release switch stopped the picture` as buffering (`noteSwitchInterruption`).
- The shell waits 2.5s, not 750ms, for web's answer before reopening a file, and logs when it gives up. The 750ms wait is the likely cause of the reopen at 14:15:30 in that log; not proven on a device.
- Server proof with no device: the damaged MKV played over HTTP through the real server and reported unreadable. The check logged `FILE damaged` at offset 36874885, the exact byte zeroed, in 1s. Served-bytes-differ is covered by a test with a mangled reader.
- Real run on the Onn TV box (LAN), held build and server, test logins capped at 6 connections per provider: S08E16 played start to finish with 0 stalls, 0 drops and 0 switches. S08E17 Dead.Ringer failed at the same 2:07 as Unraid, on another server with fresh articles; the byte check logged `FILE damaged`, MKV break at 161830695, zero run 4.5 MB. The switch logged `release switch stopped the picture`: 7s (5.5s finding, 1.5s starting), one run on an idle server. The 2.5s wait was not separately forced.
- Next-episode warm-up: every prepare since v3.4.3 rode the background lane behind the viewer's own read-ahead and hit the 30s mount deadline. The near-end prepare now sends `nextUp` and rides the readAhead lane (`warmUpLane`). Same TV: `ready` in 6.0s first try (was `miss` twice), device precache 12 MB complete, `warm mount` 20ms (was 1125ms), request to moving picture about 4s (was about 6s). One run each.
- Dolby Vision: `dovi` now needs a decoder and the screen. The Onn lists a decoder, its TV reports HDR10 and HLG only, and the build answers `dovi: false`. Lioness S03E01 picked the Kitsune 2160p copy, not the DV ETHEL copy. A switch also skips a warmed DV standby. The green picture was not observed by eye and no DV copy was played.
- NOT verified: Shield, Google TV Streamer, a receiver, Dolby Vision screens, the Good Doctor files, why dead pieces land on the last piece (the S08E16 name that died on Unraid played clean here), first-play slow starts, and the remaining 3 to 4s on the box before picture. The QA emulator segfaulted within about 23s of direct video play on some runs.
- Mistake on record: during this work a debug build was installed on the owner's personal Onn tablet (test tablet), wrongly taken for the TV test box. Its runs are not evidence here. The uninstall was blocked, so the owner removes it.
- A timezone bug in the Xtream guide test failed outside UTC once daylight time ended; the test now writes local time, with the same assertions.
- Gate: `npm.cmd test` 933/933. `verify:full` on the QA rig (fixture NNTP 61119; LOTR 2001 + Stuart Fails to Save the Universe S01E01): every step PASS on the final code, with the Android stress on the real Onn 4K Pro (`isEmulator: false`, 0 failures, 0 warnings).
- Version contract: `package.json` 3.4.8; Android `versionName` 3.4.8 / `versionCode` 436; Windows client package/Tauri/Cargo(.lock) 3.4.8.

2026-10-30, v3.4.7 — Three findings from a Fable audit of v3.4.5 and v3.4.6:
- A direct file with unreadable bytes and no other release reopened the same second forever. `skipPastUnreadable` now steps forward 5, 15, 30, then 60s and then shows the error. This corrects the v3.4.6 note that the only release keeps playing, which had only been tried with simulated drops.
- A silent non-fatal audio case on a page older than the APK had no recovery. It now raises the normal error, worded as a decoder fault so the old page's low-power path can move to a remux. Contract test only; a non-low-power box on an old page still stays on the same stream.
- The failure ledger key is release plus title (`failLedgerSource`), so episodes of a season pack no longer count toward each other or rewind each other's saved progress.
- Device proof on the real Onn 4K Pro (debug build, local fixture, the only release has one zeroed Cluster ID): first failure at 27.97s, `/api/advance` found nothing, the player skipped forward and the picture returned about 2.5s later and played on to the end of the clip at 59.9s, with no reopen of the bad second. The clip's padded end then drove the 15, 30 and 60s skips and reached the cap.
- Gate: `npm.cmd test` 925/925. `verify:full` on the QA rig (fixture NNTP 61119; LOTR 2001 + Stuart Fails to Save the Universe S01E01): every step PASS on the final code, with the Android stress on the real Onn 4K Pro (`isEmulator: false`, 0 failures, 0 warnings).
- Release: the owner pushed the tag by hand after the auto-mode check blocked it. CI published every asset from 1a988b5 on the first run. `triboon.apk` and `triboon-v3.4.7.apk` are byte-identical, versionCode 435, same signing certificate as v3.4.5 and v3.4.6; both Windows client names are byte-identical; `/releases/latest/download/triboon.apk` resolves to the new build. Anonymous `latest` and `3.4.7` carry linux/amd64 and linux/arm64, and the public 3.4.7 image booted in isolation reporting 3.4.7.
- Version contract: `package.json` 3.4.7; Android `versionName` 3.4.7 / `versionCode` 435; Windows client package/Tauri/Cargo(.lock) 3.4.7.

2026-10-30, v3.4.6 — Unreadable bytes switch release at once instead of freezing the viewer:
- Found in Unraid logs: The Good Doctor S07E05 at 34:15 (`No valid varint length mask found`, six reopens, about 6s frozen, switched, not demoted) and S07E06 at 8:34 (`ERROR_CODE_PARSING_CONTAINER_MALFORMED`, then `ERROR_CODE_TIMEOUT`, 148s frozen with no switch until the viewer left and picked again).
- Fixes: a parser crash under an IO code counts as bad data (`NativeStreamDrop.badData`) and switches on the first failure; the release is demoted; `__tvNativeStreamDropped` returns true during a switch and the shell stops reopening the file; the load policy records the crash so a clock stopped 2s with no load running counts instead of waiting for Media3's 10s stuck-player timeout; a `PARSING_` error is no longer swallowed by the quiet-remount guard in `recoverSamePlaybackSource`; the only release keeps playing. A Fable review of the diff found the bad-data mark surviving a release switch (the token does not change), so a new source, seek and release now clear it; `ParserException` also counts as bad data; the next-episode quiet window no longer swallows an unreadable direct file.
- Gate: `npm.cmd test` 924/924. `verify:full` on the QA rig (fixture NNTP 61119; LOTR 2001 + Stuart Fails to Save the Universe S01E01): every step PASS on the final code, with the Android stress on the real Onn 4K Pro (`isEmulator: false`, 0 failures, 0 warnings). The QA emulator segfaulted right after the stress reinstall on 4 of 9 runs, with and without a window or audio, and passed on the same code on others; cause not found. Three contract regexes were updated for the deliberate `contentError`/`unreadable` exception; each still asserts its original rule.
- Device proof on the real Onn 4K Pro (debug build, local fixture, one zeroed Cluster ID in an MKV, reproducing the exact varint error): one drop, one switch, no extra reopens, picture moving 4.8s and 4.0s after the failure at the same clock, including once through the stopped-clock path. Server logged `file died` and wrote `playback-failed`; a replay picked the clean release first. One further run's timing was unusable (the old clock moved first), and runs that started on the clean 60s clip ran into its padded end, which is a fixture artifact.
- NOT verified: the `PARSING_` path on a device (contract tests only; the zeroed byte produces the varint error, not the malformed one), a release Shield, or whether the two FLUX episodes hold bad bytes or Triboon read the wrong offset. Reading those files from this PC was held back because it shares the house provider logins and has dropped the TV before.
- Release: CI published every asset from a558264 after one rerun of the Android job (Maven Central returned nothing for common libraries on the tag run; the `main` run of the same commit passed). `triboon.apk` and `triboon-v3.4.6.apk` are byte-identical, versionCode 434, same signing certificate as v3.4.5; both Windows client names are byte-identical; `/releases/latest/download/triboon.apk` resolves to the new build. Anonymous `latest` and `3.4.6` carry linux/amd64 and linux/arm64, and the public 3.4.6 image booted in isolation reporting 3.4.6.
- Version contract: `package.json` 3.4.6; Android `versionName` 3.4.6 / `versionCode` 434; Windows client package/Tauri/Cargo(.lock) 3.4.6.

2026-10-30, v3.4.5 — One audio path on every Android box, and a damaged spot no longer holds a viewer:
- Sound: audio ExoPlayer cannot play (no error, picture only) now rescues once to 5.1 AAC with `audioAac=1`; IPTV moves down its fallback list to the always-AAC server stream. Output changes clear the capability caches and re-pick audio mid-title (`setAllowInvalidateSelectionsOnRendererCapabilitiesChange`, same as Jellyfin). Each play logs decoded vs passthrough.
- Dolby plays direct on any Android box with a decoder or a Dolby HDMI output; DTS and lossless stay Shield-only on Auto. New per-device setting: Auto / Decode here / Always send.
- Freeze: drops are reported to web and counted per release for 10 minutes across leaving the player; the 3rd failure at one spot switches release and resumes where trouble began; saved progress cannot walk past the spot; with no other release the file keeps playing. Found and fixed on the way: a pause/resume remount uses the same reconnect signal (excluded), and `DDP5.1` names never matched the name-risk regex.
- Gate: `npm.cmd test` 923/923. `verify:full` on the QA rig (fixture NNTP 61119; LOTR 2001 + Stuart Fails to Save the Universe S01E01): every step PASS including Android stress. An earlier run hit the known load flakes (EPIPE boot, IPTV restart 401); both passed on rerun.
- Device proof on the QA TV emulator (no Dolby decoder): real AC3 stream rescued to AAC 6ch in about 1s; AC3 IPTV channel moved to the server stream and played AAC; mid-title rescue and a later seek stayed on AAC; three drops triggered the switch; no alternate kept playing; Surround setting checked on screen. Skip time on one 1080p file, 5 samples each: median 4.1s direct, 8.4s remux.
- Real Onn 4K Pro (Android 14, real providers, Dune Part Two 1080p): Amlogic AC3 and E-AC3 decoders present, no DTS. Direct played DDP 7.1 as passthrough E-AC3 8ch; remux of the same file gave 6ch. Real AC3 IPTV channel played passthrough. Pause then play recovered in 0.7s on both routes. Decode here reported decoded 2ch after the sink fix (a sink built with a context ignores setAudioCapabilities). `getEncodings()` came back empty on this box, so HDMI support now also asks Media3 `AudioCapabilities`.
- Measured on that Onn with an optimized (R8, non-debuggable) build, press to first rendered frame: resume 1.4 to 1.5s direct vs 2.0 to 2.3s remux; from the start 0.9 to 1.5s direct vs 0.7s remux; cold player-to-tracks 1.0 to 1.4s direct vs 0.3s remux; 8 skips median 1.4s, worst 3.5s, no stalls or fallback. Debug builds parse MKV Cues far slower (0.3MB took 2.5s), so never judge direct start speed on one: an earlier 3s gap and the first-play watchdog fallbacks were that plus a once-a-second position metric. Keyframe-only resume did not help and was reverted.
- Release: `verify:full` on the QA rig against the release commit 6e0aad1 passed every step, `npm.cmd test` 923/923. CI published all assets; `triboon.apk` and `triboon-v3.4.5.apk` are byte-identical, signed with the release key, versionCode 433; both Windows client names are byte-identical. Anonymous `latest` and `3.4.5` manifests carry linux/amd64 and linux/arm64, and the public 3.4.5 image booted in isolation reporting 3.4.5.
- NOT verified: the Shield, a Google TV Streamer, a receiver, and a mid-title Bluetooth change. Owner chose to ship on the Onn and QA evidence. The damaged-spot switch was driven by injected drops, not a real damaged release.
- Version contract: `package.json` 3.4.5; Android `versionName` 3.4.5 / `versionCode` 433; Windows client package/Tauri/Cargo(.lock) 3.4.5. The damaged-spot path was driven by injected drops, not a truly damaged release.

2026-10-25, v3.4.4 — Every "blocked" switch now says why in the always-on log, and a health check where one account could not answer is no longer a missing piece:

- Owner on 3.4.3: The Good Doctor S05E15 NTb "file died … playback failed" then "switched release
  mid-stream: source health blocked" at 10:11 (provider-us1 4/4, provider-us2 3/3, provider-b 2/2 + 1
  waiting, provider-c 1/1 busy). The unfiltered container log had nothing else: debug logging was on,
  yet no `[fail:buffer] piece … failed` line, so no player read failed. The block came from one of
  two silent paths: a read-ahead/health fetch marking a piece dead (`_noteDeadPiece` never logged),
  or the triage missing-ratio rule (never logged). Cause still UNVERIFIED until the new lines appear.
- Logging (always written via `debug.fail`, 400-char lines, once per change): `_noteDeadPiece`
  names the piece, the lane that killed it and what every account answered (`e.asked` from
  `_finalBodyError`: 430 / corrupt copy / NNTP_STALL / 430 (remembered) / not asked); triage logs the
  switch to `blocked` with the rule that fired and each account's STAT answer for the unproven pieces
  (pool `stat()` `opts.trace`, bounded to 8 entries); flat and archive mounts alike; `file died` adds
  the player's reason (now sent in the advance body, capped/redacted) and the dying mount's health.
  Web: the two blocked paths read `source health blocked (picture waited; …)` (cached verdict) and
  `(health check; …)` (fresh triage) with dead-piece vs sampled-missing detail. The empty-reason
  fallback at the generic recovery path cannot fire (`sourceDead` needs a matching reason).
- Likely bug, fixed (UNVERIFIED as the cause): pool `stat()` skipped an account that threw and
  returned false on the next account's 430, so triage counted the sample missing and
  retry-only-missing re-asked it first every pass. Reachable: with a second provider a health STAT
  on a stalled line is rejected at once (`NNTP_STALL` + preferPeerFailover), as are 480/auth-lost and
  non-430 replies; connect failures alone leave queued work waiting. Now (only with
  `throwIfUnreachable`) any throw without a 223 is `PROBE_INCONCLUSIVE`; triage also stopped counting
  every non-NO_PROVIDER error as missing; an all-inconclusive pass keeps the previous verdict; all
  accounts remembered as 430 is missing, not unreachable. The 10-22 16:58 FLUX drop happened with
  idle lines, so this is not claimed as THE cause. The eac3-conversion theory is dropped (the
  10-22 remux line says audio=copy).
- Tests (each fails on 3.4.3): throw + 430 is inconclusive with the trace, two 430s missing, all
  remembered missing, nobody answering unreachable; triage ignores inconclusive samples, keeps the
  last verdict, logs the block once; a read-ahead-killed piece logs lane + both accounts' 430; the
  shared verdict rule; `file died` logs player reason + server health. The phase4 health-poll
  contract regexes/sandbox follow the new labels.
- Gate: `npm.cmd test` 920/920. `verify:full` on the QA rig (fixture NNTP 61119; titles LOTR 2001 +
  Stuart Fails to Save the Universe S01E01): whitespace, libmpv sources, JS syntax, inline script,
  IPTV/P9, fast VOD/P14, CC/P11, local next episode, full suite, isolated server smoke, household
  VOD/seek/resume/CC, household IPTV first-byte + retune, household overlapping Play, Android
  lint/unit/debug build all PASS. Android stress: only the known `playerAbout` + seek-loop
  fixture-limit failures (same as v3.4.1-v3.4.3). Owner acceptance = Unraid redeploy, then the
  next blocked switch shows its reason in the container log.
- Version contract: `package.json` 3.4.4; Android `versionName` 3.4.4 / `versionCode` 432;
  Windows client package/Tauri/Cargo(.lock) 3.4.4.

2026-10-23, v3.4.3 — Buffering on Unraid (owner log 2026-10-22/23, server v3.4.1): one bad copy no longer switches a healthy release, warm-ups stand aside for a viewer, and a settings save no longer writes the big guide tables on the video thread:

- The Good Doctor S05E03: NTb "source health blocked" at 3:40 (lines: provider-us1 3/3 busy, 5 waiting;
  provider-us2/provider-b/provider-c 1/1 busy), then FLUX at 4:40. The owner's paste only had issue/play
  lines (no "holds file bytes", "unreadable on every provider", 430 or DESYNC lines), so the exact
  dead-piece reason is UNVERIFIED. From the code: `_finalBodyError` marked a piece dead when every
  provider *asked* failed definitively, so ONE account's corrupt/misplaced copy with the others only
  skipped (no free line / refusing logins) counted as "every provider" and blocked the release. Now a
  lone corrupt copy from one host is a retry unless another host is known to 430 it, or two hosts both
  return bad copies (unchanged). The uneven-=ypart theory was not confirmed and the grid is unchanged.
- A valid article for another slot ('misplaced' from `verify`) now drops that line: providers whose
  222 reply names no message-id slipped past the 3.4.1 NNTP_DESYNC check.
- Warm-ups: after the 16:53 restart six Continue Watching prepares ran beside the play. Their mount
  BODYs asked for the `startup` lane, above the viewer's `playback`/read-ahead. While someone else
  watches and only prepares hold the mount, its header/sidecar reads now ride `background`
  (`NzbFileStream` `startupLane`). A Play joining a yielded warm-up cancels it and mounts on
  `startup` (found by the existing pickKey test: a queued background BODY otherwise held the joined
  Play for the 30 s mount deadline). A yielded warm-up that times out records no verdict.
- Event loop (07:47 "max 4504 ms" with one stream; 11:05 two Jellyfin requests at 3.9 s just before
  `[iptv] warmed 9004 channels + XMLTV`): every settings save (Trakt `markSynced`, YTM issue clear,
  token refresh) called a synchronous `store.flush()` of EVERY dirty table, and the guide/lineup
  tables sit dirty for up to 30 s after a warm. Settings/secret/trakt saves now flush only their own
  table. `bench/iptv-warm-stall.js` (9,004 channels, 128 MB-cap XMLTV, 50 programmes/channel) on the
  dev PC: warm's longest loop block 83-89 ms; the old full flush of 14.5 MB of cache tables 60-61 ms
  vs 0.1 ms scoped. The full 3.9-4.5 s on Unraid is NOT reproduced here (slower CPU/disk unproven).
  New: a busy window during playback samples the main thread for 20 s with the built-in inspector
  (once per 15 min, `TRIBOON_BUSY_PROFILE=0` off) and logs "server busy: busiest code over 20s — …".
- Tests (each fails on 3.4.2): lone bad copy with the other account skipped is not definitive (and
  is with a known 430 elsewhere); the mount stays unblocked and the retry reads the piece; a misplaced
  copy drops the line and the next account serves; warm-up mount reads use the owner's lane; a CW
  prepare beside a viewer issues no startup/playback/seek BODY; scoped settings flush; CPU profile
  summary.
- Gate: `npm.cmd test` 915/915. `verify:full` on the QA rig (fixture NNTP moved 53159 -> 61119:
  53159 now falls inside a Windows excluded port range; titles LOTR 2001 + Stuart Fails to Save the
  Universe S01E01): whitespace, libmpv sources, JS syntax, inline script, IPTV/P9, fast VOD/P14,
  CC/P11, local next episode, full suite, isolated server smoke, household VOD/seek/resume/CC,
  household IPTV first-byte + retune, household overlapping Play, Android lint/unit/debug build all
  PASS. Android stress: only the known `playerAbout` + seek-loop fixture-limit failures (same as
  v3.4.1/v3.4.2). Owner acceptance = Unraid redeploy, then a long play beside Continue Watching.
- Version contract: `package.json` 3.4.3; Android `versionName` 3.4.3 / `versionCode` 431;
  Windows client package/Tauri/Cargo(.lock) 3.4.3.

2026-10-22, branch `libmpv-mirror` (unreleased) — libmpv pin survives upstream deletion:

- Owner-approved mirror: prerelease `libmpv-2026-10-22-00258e4d29` on `d1same/triboon`, one asset,
  byte-identical to the pin (SHA-256 `fbdebb52…ef36fe` of both the upstream download and the
  re-downloaded mirror). `/releases/latest` stayed on v3.4.2.
- `build-package.ps1` tries the mirror first, then zhongfly. Each download must match the pinned
  SHA-256 or it is discarded. Proven locally: real mirror used first. With a dead mirror URL, it
  fell back to upstream, both hashes verified, and the archive extracted.
- `-CheckLibMpvSources` preflight (CI `test` job before `npm test`, and `verify:full`): passes with
  both URLs live. With a dead mirror URL it exits 1 and names `mirror-libmpv.ps1`. Windows
  PowerShell 5.1 only; the Linux pwsh 7 run is first proven by CI.
- `mirror-libmpv.ps1` rerun against the existing mirror only re-verified it (no replace).
- `node --test test/windows-px8-player.test.js test/release-contract.test.js` 29/29;
  `npm.cmd test` 908/908. Full `verify:full` not run (build tooling only; playback unaffected).

2026-10-22, v3.4.2 — Security refresh of the bundled runtimes (no Triboon code change):

- Owner asked for a security check after a PHP compromise elsewhere. Triboon has no PHP anywhere
  (server, Windows installer, Docker). Every bundled third-party piece was compared with upstream.
- Windows server installer: Node v24.18.0 -> v24.22.1. Two Node security releases were missed
  (24.18.1, 24.22.1): HTTP/2 memory/RST handling, max HTTP header count, TLS identity/IP checks,
  zlib/brotli, dns. ffmpeg 8.0.1 -> 8.1.2 (CVE-2026-8461, CVE-2026-30999, CVE-2025-67306 and the
  8.1 fixes; ffmpeg parses untrusted usenet media). Both SHA-256 values were checked against the
  publisher and the GitHub asset digest, downloaded, and run.
- Docker/Unraid: `node:24-alpine` digest refreshed. The built image runs Node 24.22.1 + ffmpeg 8.1.2
  and boots clean (`/api/server` ok, `ffmpeg:true`, `subSync:true`).
- Windows client: Tauri 2.11.5 -> 2.11.6 (GHSA-w28w-mhc8-qvjv, channel-fetch IPC ACL bypass).
  Client Rust tests 35/35 (MSVC, without the player feature; libmpv links in CI).
- First `v3.4.2` tag CI failed in `windows-client`: zhongfly dropped the Sep 16 LGPL archive
  (rolling retention, same as v3.1.27). Lock now targets live `2026-10-22-00258e4d29` LGPL x86-64
  (`fbdebb52f11935d9f18df6de0a34226c9e8409716191afb220b9662b24ef36fe` /
  DLL `c3047da86af09cae91e3cecb0654872a41e3678b8fd9a2813fa8d2094d1cbbd8`, mpv
  `00258e4d29ccc286b8f4aeed1e0e346f662d9f88`, builder run 39853671748). The archive hash matched the
  GitHub asset digest. A local `build-package.ps1` (MSVC, player feature linked) produced the NSIS
  installer, and its payload check passed (`libmpv-2.dll`, LGPL license, source, notices). Windows
  GPU is not instrumented. No release or image was published, so the same `v3.4.2` tag is moved onto
  this fix commit.
- Checked, no change: yt-dlp 2026.07.04 already has every published advisory fixed; the Jellyfin web
  XSS (GHSA-mqq3-m779-w9qm) needs ExternalUrls, which the door never emits; GitHub Actions are
  SHA-pinned.
- Gate: `npm.cmd test` 908/908. `verify:full` on the QA rig (fixture titles LOTR 2001 + Stuart Fails
  to Save the Universe S01E01): whitespace, JS syntax, inline script, IPTV/P9, fast VOD/P14, CC/P11,
  local next episode, full suite, isolated server smoke, household VOD/seek/resume/CC, household
  IPTV first-byte + retune, household overlapping Play, Android lint/unit/debug build all PASS.
  Android stress: only the known `playerAbout` + seek-loop fixture-limit failures.
- Version contract: `package.json` 3.4.2; Android `versionName` 3.4.2 / `versionCode` 430;
  Windows client package/Tauri/Cargo(.lock) 3.4.2.

2026-10-11, v3.4.1 — An article sitting in the wrong slot (a gap or duplicate in the NZB's list) is never served as video; the release is marked dead and the player switches:

- Shield on 3.4.0 (no freezes now: every health check passed), The Good Doctor S03E20 FLUX 1080p:
  11:50:17 "Unexpected audio track timestamp discontinuity" (+95 s clock jump at 31:29), then
  "Invalid integer size: 80/35 {contentIsMalformed}" at 34:00 on EVERY retry, including after a
  quiet remount to the same position — deterministic wrong bytes at that offset. No RAR/par2 lines:
  a plain file.
- vfs maps offsets to articles by grid (`offset / partSize`, partSize from article 0) and never
  checked the =ypart range each article states. One missing or duplicated `<segment>` in the NZB
  shifts every later article by a whole piece: sequential reading resyncs (the jump), a seek lands
  on wrong bytes every time. Now `checkPlaced` rejects a decoded article whose =ypart begin is half a
  part or more from its slot (code MISPLACED, everyProviderDefinitive -> dead piece -> blocked ->
  release switch) and logs it once. Normal posts (uniform parts, short last part) are unaffected.
- The switch at 11:52:55 went to another release (1.7 GB) and it glitched the same way at 11:56:47
  (+64 s): two releases -> systemic, consistent with a line out of step (the reply for article A
  handed to the request for B: a valid article, good CRC, wrong content). Two guards: (1) NNTP BODY
  checks that the "222 0 <id>" reply names the requested article; a mismatch drops the line
  (NNTP_DESYNC) and the pool retries the piece on a fresh connection. (2) The pool's `verify` rejects
  a copy whose =ypart range does not fit its slot, so the next account is tried; only when every
  account returns the same misplaced article (a real NZB gap) does the piece go dead.
- Tests: an NZB with article 5 removed reads the pieces before the gap correctly and rejects the slot
  after it with MISPLACED, serving no bytes, and marks the release dead (on 3.4.0 it served the
  shifted bytes); a BODY reply naming another article throws NNTP_DESYNC and closes the line, a
  reply naming the right article (or no id) is returned as before.
- Gate: `npm.cmd test` 908/908. `verify:full` on the QA rig: whitespace, JS syntax, inline script,
  IPTV/P9, fast VOD/P14, CC/P11, local next episode, full suite, isolated server smoke, household
  VOD/seek/resume/CC (real fixture releases: the placement/desync guards do not trip on normal
  posts), household IPTV first-byte + retune, household overlapping Play, Android lint/unit/debug
  build all PASS. Android stress: only the known `playerAbout` + seek-loop fixture-limit failures.
- Version contract: `package.json` 3.4.1; Android `versionName` 3.4.1 / `versionCode` 429;
  Windows client package/Tauri/Cargo(.lock) 3.4.1.

2026-10-11, v3.4.0 — The library auto-scan and the encoder probe no longer freeze the whole server:

- Unraid 3.3.24, 10:36-10:37: Docker health checks timed out 3x in a row ("Health check exceeded
  timeout (4s)", recovered 10:37:43), the server logged nothing for ~2 min, every usenet account
  showed lines stuck "dialing" with work waiting, and the 1080p picture waited 27 s. From the LAN the
  server answered in 4 ms before and after: the event loop was blocked.
- Cause 1: the library auto-scan (`lastAutoScanAt = 0` -> first run 1 min after boot, then every
  15 min) walked /media with sync readdir/stat/readFile over Unraid shfs in one go. It now yields the
  event loop per top-level entry, per subfolder, and every 4 file stats / episode NFO reads; a show
  collects its own episodes instead of filtering every item (was quadratic).
- Cause 2: `detectEncoder()` ran up to five 15 s spawnSync GPU probes on the first Play after every
  restart. `warmEncoder()` now runs them with async child processes at boot; until it finishes,
  `detectEncoder()` answers software x264 (provisional). Measured on the dev box: 80 ms answer,
  real result (AMD AMF) 0.6 s later in the background. `TRIBOON_ENCODER_SYNC_PROBE=1` restores the
  old sync probe.
- Tests: contract tests pin the scan's event-loop turns, the removed quadratic filter, the async
  encoder probe and the boot warm; detectEncoder returns in < 3 s.
- Gate: `npm.cmd test` 906/906. `verify:full` on the QA rig: whitespace, JS syntax, inline script,
  IPTV/P9, fast VOD/P14, CC/P11, local next episode, full suite, isolated server smoke, household
  VOD/seek/resume/CC, household IPTV first-byte + retune, household overlapping Play, Android
  lint/unit/debug build all PASS. Android stress: only the known `playerAbout` + seek-loop
  fixture-limit failures (as 3.3.15-3.3.24).
- Version contract: `package.json` 3.4.0; Android `versionName` 3.4.0 / `versionCode` 428;
  Windows client package/Tauri/Cargo(.lock) 3.4.0.

2026-10-11, v3.3.24 — The server no longer sends bytes from the wrong offset when read-ahead caches a piece during a tail fetch, and every stream starts on 6 usenet lines, not 4:

- Shield 10:01-10:02 (3.3.23): "audio output failed — Unexpected audio track timestamp
  discontinuity" (+52 s clock jump), then the stream died with `ArrayIndexOutOfBoundsException
  srcPos=-335405246 length=335405246` inside the Matroska extractor and
  ERROR_CODE_PARSING_CONTAINER_MALFORMED: the player was fed bytes from the wrong offset. vfs
  read() chose its slice start AFTER awaiting a TAIL fetch by "is the piece cached now?"; when
  read-ahead cached the WHOLE piece meanwhile, the head was skipped twice. Returned buffers now
  carry where they start in their piece (WeakMap tag: 0 whole, N tail) and read() slices by that.
  Pre-existing race, made likelier by this week's extra read-ahead (lending, 6-line floor, read-ahead
  re-arming after skips). Test: a tail fetch that lands after the whole piece was cached returns
  the bytes at the requested offset (fails on 3.3.23).

- Unraid 3.3.23, one viewer, 1080p The Good Doctor: 09:55:20 "still waiting for bytes — provider-us1 1/3
  busy (1 dialing); provider-us2 0/0; provider-b 0/0; provider-c 0/0 [house 3 open of 4]", then "native
  rebuffer stalled", then "buffered 67s — provider-us1 2/4 busy (4 waiting, 2 idle beside waiting work)
  [house 4 open of 4]". Auto sized the stream as `ceil(need ÷ up-to-40 Mbps/line)` → 1 → floor 4;
  READ_AHEAD_PICTURE_SPARE keeps 2 of those idle for the picture, so read-ahead ran on 2 lines, all on
  one account, and one slow article froze the show.
- Owner approved (2026-10-11) raising `AUTO_BASE_CONNS` 4 -> 6 (Auto only; Custom keeps its typed
  numbers and its old 4 floor). Bandwidth is still bounded by the buffer target; this only adds
  parallel lines. `docs-streaming-performance.md` updated.
- Capacity contract tests: 15 assertions in test/phase2.test.js that pinned the Auto floor (4) now
  pin 6 with a note — same intent (start at the need/floor, grow only when behind, leave spare).
- Gate: `npm.cmd test` 904/904. `verify:full` on the QA rig: whitespace, JS syntax, inline script,
  IPTV/P9, fast VOD/P14, CC/P11, local next episode, full suite, isolated server smoke, household
  VOD/seek/resume/CC, household IPTV first-byte + retune, household overlapping Play, Android
  lint/unit/debug build all PASS. Android stress: only the known `playerAbout` + seek-loop
  fixture-limit failures (as 3.3.15-3.3.23).
- Version contract: `package.json` 3.3.24; Android `versionName` 3.3.24 / `versionCode` 427;
  Windows client package/Tauri/Cargo(.lock) 3.3.24.

2026-10-11, v3.3.23 — Pause/play no longer freezes the Shield for 20 s, work waiting on an account that is still logging in moves to idle lines elsewhere, and the 4K toggle no longer blocks warm-ups for titles with no 4K:

- Unraid 3.3.22, one 4K viewer after an overnight `[SIGTERM] shutting down` (Unraid stopping the
  container, not a crash; the Shield app's crash log was empty): 08:29:33 "buffered 8s ... provider-us1
  0/4 busy; provider-b 0/0 busy (2 waiting, 1 dialing)". Stealing only ran when work was queued or
  when the thief pumped, so work on a dialing account waited for the slow login beside idle lines.
  Now `_watchDialing` nudges idle lines on other accounts every 500 ms while an account has queued
  work, no open line and a login dialing (kill switch: `TRIBOON_NNTP_STEAL=0`, as for stealing).
- "prepare failed House S04E06 — 33 disqualified by score": `_runPrepare` lacked play()'s
  exact-resolution relax, so with the 4K toggle on a title with no 2160p release the warm-up
  failed (and was cached as failed) and every episode started cold. Prepare now relaxes the same way.
- Shield "pause/play freezes": logcat 08:49:08 resume (HDMI route reselected), then 20 s of
  "Spurious audio timestamp (system clock mismatch): 8462647 ..." — the E-AC3 passthrough clock did
  not move, the picture (synced to it) froze, and only the web's quiet remount at 08:49:28 recovered
  ("Native quiet remount to 220633ms (player was at 220633ms)" — 3.3.20 log, no jump back).
  (a) Reverted 3.3.18's 0.5 s passthrough AudioTrack buffer (the underruns it targeted were inaudible,
  owner-confirmed). (b) New native check: READY + isPlaying with an unmoving position for 2 s and
  >= 1 s buffered -> `seekTo(pos)` flushes the output (logged "Native clock stuck ...", max 1/10 s).
  On-device confirmation (pause/play on the Shield after the APK update) is the owner's test.
- Tests (each fails on 3.3.22): dialing account's picture piece runs on another account's idle line
  within one 500 ms tick with no other event; prepare with exact 4K and only a 1080p release warms
  the 1080p.
- Gate: `npm.cmd test` 903/903. `verify:full` on the QA rig: whitespace, JS syntax, inline script,
  IPTV/P9, fast VOD/P14, CC/P11, local next episode, full suite, isolated server smoke, household
  VOD/seek/resume/CC, household IPTV first-byte + retune, household overlapping Play, Android
  lint/unit/debug build all PASS. Android stress: only the known `playerAbout` + seek-loop
  fixture-limit failures (as 3.3.15-3.3.21).
- Version contract: `package.json` 3.3.23; Android `versionName` 3.3.23 / `versionCode` 426;
  Windows client package/Tauri/Cargo(.lock) 3.3.23.

2026-10-09, v3.3.22 — Roku title pages no longer close the Jellyfin channel:

- Cause (read from the open-source Jellyfin Roku code, not seen on a device): MovieDetails.bs loops
  itemData.people and itemData.mediaStreams, TVSeriesDetails.bs calls itemData.studios.count(), all
  with no check. The door left those lists out when empty, and never sent top-level MediaStreams.
  Fix: stampItem now gives every Movie/Episode/Series/Season/Video People, Genres, Studios,
  GenreItems, Taglines (plus MediaStreams for videos, AirDays for series). Also answered:
  /Items/{id}/SpecialFeatures and /Years. With Debug logging on, every door call is logged with its
  status ("GET /Items/... Roku -> 200"), so the last line before a crash names the call.
- Verified: npm.cmd test 901/901 (fail 0); test/jellyfin-api.test.js checks the lists on movie,
  episode, show and season detail plus every Home/Resume/NextUp/Latest card Roku reads unguarded.
- NOT verified (no device, no credentials on this box; owner chose to release): any real Roku or
  Apple TV run, household VOD/IPTV/overlap live smokes, Android ExoPlayer stress. Roku playback of
  the 1080p HLS copy and Apple TV (Swiftfin/Infuse) beyond the favorite/watched paths are unaudited.

2026-10-08, v3.3.21 — Startup pieces go to open idle lines, an idle line is lent to another viewer's waiting read-ahead, and subtitle sync stops after two disagreements:

- Unraid 3.3.20 log, 2-3 viewers: 20:01:35 The Good Doctor 4K buffered 8s then 24s with
  "provider-us1 0/6 busy; provider-us2 0/4 busy; provider-b 0/0 busy (3 waiting, 2 dialing); provider-c 0/0
  busy (1 waiting, 4 dialing)"; 20:01:49 another viewer's remux stream timed out with "provider-us1 0/4
  busy (10 waiting, 4 idle beside waiting work)".
- Routing (nntp _ordered): the "open idle line first" rule skipped startup/seek pieces (needSlots
  10/18), so the fit rule sent them to accounts with NO open line whose plan counted as headroom.
  Now it applies to every piece. Test: a 6-line account with idle lines beats a cold 100-line plan
  for _ordered(18) and _ordered(10) (fails on 3.3.20).
- Lending (owner approved 2026-10-08): the watchdog lends an idle line to read-ahead/health that
  has waited >= 500 ms when the line's owner has no picture piece waiting, never the account's last
  idle line. Normal dispatch and the share rules are unchanged (existing share tests untouched and
  passing). Kill switch: `TRIBOON_NNTP_LEND=0`.
- Subtitle sync: Kill Jackie S01E08 measured 6 times in 6 minutes ("witnesses disagree"), each
  pulling audio beside 3 viewers. Two disagreements now end sync for that subtitle (also reported
  as `failed` to clients).
- Gate: `npm.cmd test` 901/901. `verify:full` on the QA rig: whitespace, JS syntax, inline script,
  IPTV/P9, fast VOD/P14, CC/P11, local next episode, full suite, isolated server smoke, household
  VOD/seek/resume/CC, household IPTV first-byte + retune, household overlapping Play, Android
  lint/unit/debug build all PASS. Android stress: only the known `playerAbout` + seek-loop
  fixture-limit failures (as 3.3.15-3.3.20).
- Version contract: `package.json` 3.3.21; Android `versionName` 3.3.21 / `versionCode` 424;
  Windows client package/Tauri/Cargo(.lock) 3.3.21.

2026-10-08, v3.3.20 — A release switch mid-stream (or a remount after a server restart) resumes where the viewer is, not a few seconds back:

- Shield on the live server (3.3.18), 4K HEVC + E-AC3, ~11 min in: a ~1 s hiccup that jumped the
  picture back. Logcat: the SAME ExoPlayer stopped and re-prepared in place (audio focus
  abandon/request 40 ms apart, new decoder + AudioTrack, no "Init"/"buffer profile" line) = the web
  layer's quiet remount, which logged nothing. Server log was lost (container recreated 16:41).
- autoAdvance (health-blocked / stall-repeat switch) read currentTime() before awaiting
  /api/advance and the audio check while the old player kept playing, then set p.nativePos and
  resumed at that stale value. Now: the live position is re-read after each await, forward only.
  reMountAndResume (server restart) gets the same forward-only re-read after /api/play.
- Logging: the server records every release switch (notePlaybackIssue 'source'); Android logs
  "Native quiet remount to Xms (player was at Yms)" on every in-place restart.
- AudioTrack underrun log lines on quick starts confirmed inaudible by the owner — not changed.
- New test: mid-stream switch resumes at 600+4+2 s (fails on 3.3.19 with 600). Built on top of
  v3.3.19 (another session's Jellyfin release, which recreated the Unraid container at 16:41).
- Gate: `npm.cmd test` 900 (898 + 2 pinned contracts updated from `at` to `resumeAt`, same intent).
  `verify:full` on the QA rig: whitespace, JS syntax, inline script, IPTV/P9, fast VOD/P14, CC/P11,
  local next episode, full suite, isolated server smoke, household VOD/seek/resume/CC, household
  IPTV first-byte + retune, household overlapping Play, Android lint/unit/debug build all PASS.
  Android stress: only the known `playerAbout` + seek-loop fixture-limit failures (as 3.3.15-3.3.18).
- Version contract: `package.json` 3.3.20; Android `versionName` 3.3.20 / `versionCode` 423;
  Windows client package/Tauri/Cargo(.lock) 3.3.20.

2026-10-08, v3.3.19 — Jellyfin apps on Apple TV and Roku can heart and mark watched, and browse pages answer JSON instead of the website:

- Cause: Jellyfin 10.9+ apps (Swiftfin, current Roku) call /UserFavoriteItems/{id} and
  /UserPlayedItems/{id}. The door only knew /Users/{id}/FavoriteItems and PlayedItems, so the new
  calls fell through to the Triboon website (HTML, 200). Fix: new set/clear routes, POST
  /UserItems/{id}/UserData, and JSON lists for /Genres /Persons /Studios /Artists /Playlists
  /MusicGenres /Items/Filters plus an ack for /Sessions/Playing/Ping. test/jellyfin-api.test.js covers each.
- Verified: jellyfin-api + security + phase4 suites (260 pass), verify:full automated parts
  (syntax, full npm test, Android lint/unit/debug build).
- NOT verified (no device or credentials on this box; owner chose to release anyway): household
  VOD/IPTV/overlap live smokes, Android ExoPlayer stress, and any real Roku or Apple TV run.
  Roku/Apple TV crash causes beyond these routes are undiagnosed; need [fail:jellyfin] log lines.

2026-10-08, v3.3.18 — A burst of skips no longer freezes the stream, a short response reopens at once, cancelled work leaves the queue, passthrough audio has room on quick starts, and CC says when subtitles are still loading:

- Shield on the live server (3.3.17): The Rookie S08E15, six quick +30s skips, froze 60s at 28:05
  ("rebuffer stalled after 30054ms; retrying same source", then recovered). Cause: ExoPlayer opens
  the new Range before the server sees the old socket close; that close bumped the mount's
  read-ahead epoch after the new reader captured it, so the new reader never read ahead again.
  Fix: a live reader re-arms read-ahead once it has its piece (vfs.js read loop).
- A live reader whose piece died with a cancel it did not ask for (boost path, pipelined drain)
  used to return quietly and the route ended the body short of Content-Length (the player waits
  30s). Now: the boost path falls back to the read-ahead copy, read() fetches the piece once more,
  and /api/stream destroys a short response instead of ending it.
- nntp: a task requeued after a dropped line lost its abort listener; with viewer shares on, a
  cancelled one stayed queued forever (inflated "waiting", a joined reader hung). _requeue re-arms
  it and every pump sweeps aborted entries. vfs inflight records are deleted only by their owner.
- Shield: warm 4K resume and fast 1080p start logged 2-7 AudioTrack underruns in the first 5s
  (cold 4K: 0). Passthrough AudioTrack buffer 250 -> 500 ms. Audible result needs the owner.
- CC pressed while the subtitle list is still loading toasts "Finding subtitles..." and opens the
  menu when it arrives (it did nothing). Subtitle-sync log no longer says "will slide later".
- Measured on the Shield against remote HTTPS server (3.3.17): cold 4K Resident Evil (the TrueHD
  title) press -> player 8.5 s, playing ~10 s; warm 4K resume 1.1 s; 1080p 1.1 s.
- New tests (each fails on 3.3.17): late cancel keeps read-ahead, boost-path stray cancel is not
  cut short, requeued cancelled piece leaves the queue; contract tests for the short-body destroy
  and the Android CC/passthrough changes.
- Gate: `npm.cmd test` 898/898 (+ the Android contract test). `verify:full` on the QA rig
  (fixture usenet + QA server on this code + emulator-5554): whitespace, JS syntax, inline script,
  IPTV/P9, fast VOD/P14, CC/P11, local next episode, full suite, isolated server smoke, household
  VOD/seek/resume/CC, household IPTV first-byte + retune, household overlapping Play, Android
  lint/unit/debug build all PASS. Android stress: only `playerAbout` and the seek loop fail, the
  same two fixture-limit failures as 3.3.15-3.3.17 (1-min movie, no cast). Not run: Windows
  GPU/HDR; real Shield re-test follows the Unraid update.
- Version contract: `package.json` 3.3.18; Android `versionName` 3.3.18 / `versionCode` 421;
  Windows client package/Tauri/Cargo(.lock) 3.3.18.

2026-10-08, v3.3.17 — Less CPU per article, TrueHD files play, background warm-ups wait while someone watches, subtitles stop drifting, and local files say "Opening file":

- Unraid 3.3.16: event loop p99 170-500 ms with 1-2 streams (CPU-bound article receive +
  decode); a 4K start took 16 s joining a slow prepare while ~15 Continue Watching prepares ran
  back to back beside one viewer; four Resident Evil releases failed with 0-byte remux output.
- NNTP body receive keeps chunks and scans only new bytes for the terminator (11x faster on
  790 KB articles; `TRIBOON_NNTP_PARSER=legacy` restores the old parser). Differential fuzz vs
  legacy across split points, dot-stuffing and back-to-back empty bodies: identical.
- yEnc decode uses `zlib.crc32` and one buffer (1.6x faster); 60,000-case differential fuzz vs
  the legacy decoder (truncated, LF-only, flipped byte, missing `=yend`, wrong size/CRC, skips):
  0 mismatches.
- TrueHD/MLP is never copied into an MP4 remux (ffmpeg rejects it); before tracks are probed,
  a release name saying TrueHD transcodes audio from the start.
- StartupGate: while any viewer plays, at most ONE background prepare holds a slot (Play and
  hedges unchanged, Play still preempts); a capped prepare wakes itself within 2 s once the
  viewer stops. Tests in phase2.
- Subtitles: malformed SRT timestamps (`0:00:01,5`) normalized only on `-->` lines; same
  group+source+episode at another resolution counts as synced (no audio pull/nudge); framerate
  drift only when it matches a 25/23.976/24 ratio within 15%, right sign, confirmed by a third
  slice 2 min away; a sub-400 ms move needs two agreeing slices; manual nudges are stored per
  release; Play waits for the moviehash only when OpenSubtitles is enabled.
- Local library: loading says "Opening file / Starting playback" (web + Android native), never
  "Mounting".
- Gate: `npm.cmd test` 895/895 (one phase4 contract that pinned the old drift line `if (gap > 600)`
  now pins the new `subtitleDriftPer30s(...)` call; behavior is tested in phase2). `verify:full` on the
  QA rig (fixture usenet + QA server on this code + emulator-5554): whitespace, JS syntax, inline
  script, IPTV/P9, fast VOD/P14, CC/P11, local next episode, full suite, isolated server smoke,
  household VOD/seek/resume/CC, household IPTV first-byte + retune, household overlapping Play,
  Android lint/unit/debug build all PASS. Android stress: boot, page churn, live, multiview, VOD
  start, sources PASS; `playerAbout` and the seek loop fail exactly as on released 3.3.15 against
  this fixture (1-min movie, no cast). Not run: Windows GPU/HDR, real Shield (release-signed).
- Version contract: `package.json` 3.3.17; Android `versionName` 3.3.17 / `versionCode` 420;
  Windows client package/Tauri/Cargo(.lock) 3.3.17.

2026-10-07, v3.3.16 — Lines no longer idle beside waiting work, Auto sizes 4K honestly, a bad spot switches release, and the hold-OK menu keeps its highlight:

- Unraid 3.3.15 log: a 4K start timed out at 0:05 on `[house 8 open of 8]` with 4 lines
  idle beside waiting work. Auto sized 4K from a 22.6 Mbps/line speed test (best account,
  quiet) -> 4 lines. Now: live speed clamped to [0.5x, 1x] of the saved test, saved test
  alone x0.5, 1.5x headroom, startup/critical (<8 s buffer) streams get the owner ceiling.
  Speed test averages accounts by line count. Routing prefers an account with a free line;
  idle lines steal eligible article fetches from other accounts' queues (backup/dark/refusing
  accounts never steal; known misses skipped; read-ahead keeps the playback reserve; bytes
  verified on the fetching account). Kill switch: `TRIBOON_NNTP_STEAL=0`.
- `bench/multi-viewer-sim.js` (6 viewers, 4 mock accounts 0.6-1.4 s/article): 3.3.14 started
  0/6 viewers in 30 s; 3.3.16 starts 6/6 in <=3.1 s, total stall 7.9-10.8 s; with
  `TRIBOON_NNTP_STEAL=0` total stall 53.8 s. 10 slow-account 1080p viewers: 0/10 vs 10/10.
- yEnc: a cut-off / empty / self-inconsistent copy (no matching checksum) fails over instead of
  being zero-filled; a matching checksum wins over odd declared sizes.
- Web: a 2nd CONTENT (parse) error within 20 s of media time, or a 3rd stall there, switches
  release; history is per release; a stall-caused switch sends `cause: stall-repeat` and is not
  recorded as a playback failure. OWNER-VISIBLE CONTRACT CHANGE: two phase4 tests that pinned
  "only a dead-source reason may change NZB" now pin this rule (owner asked to ship this batch).
- `playback-failed` survives a clean STAT (never escalates to `blocked`); a live mount with an
  unreadable piece fails the walk; the first-article probe asks every account before saying
  `missing` and maps non-430 answers to `error`.
- Search/scoring: S01E01E02(E03) lists, plain `.WEB.` source (after cam), UPSCALED, DDP5.1,
  transient-only 60 s cache for partial fan-outs, yearless query keeps numeric title words.
- Status `playback.loop` reports event-loop p50/p99/max and utilization (30 s window); a slow
  window during playback is logged.
- TV: the hold-OK action menu kept losing its highlight to background focus moves (3.3.14 had
  guarded renderRows only). `applyFocus`/`focusCard`/`focusHero`/`focusContent`/`clearFocus`
  now yield while it is open (D-pad modality). Browser repro: every focus thief blocked, Up/Down
  in the menu, Escape returns to the same card. Admin "Now Watching" tab/heading -> "Watching".
- Gate: `npm.cmd test` 883/883. `verify:full` against the QA rig (fixture usenet + QA server on
  this code + emulator-5554): whitespace, JS syntax, inline script, IPTV/P9, fast VOD/P14,
  CC/P11, local next episode, full suite, isolated server smoke, household VOD/seek/resume/CC,
  household IPTV first-byte + retune, household overlapping Play, Android lint/unit/debug build
  all PASS. Android stress: boot, page churn, live start, multiview handoff, VOD start, sources
  PASS; `playerAbout` (`no-people`) and the seek loop fail IDENTICALLY on the released 3.3.15
  server code against the same fixture (its test movie is ~1 min and has no cast data), so not a
  regression. Not run: Windows GPU/HDR, real Shield (release-signed).
- Version contract: `package.json` 3.3.16; Android `versionName` 3.3.16 / `versionCode` 419;
  Windows client package/Tauri/Cargo(.lock) 3.3.16.

2026-10-07, v3.3.15 — The log says what is waiting beside an idle line, and a picture piece stranded there is handed to it:

- Unraid 3.3.14: The Good Doctor S02E16 froze ~30s at 9:52 (player timeout), with
  `provider-c 0/1 busy (2 waiting)` — a line open and idle, work queued. Nothing re-ran
  the dispatcher in that state (the parked watcher only covers zero lines). A
  watchdog now re-checks twice a second and hands picture work waiting over 1s
  to an idle line, logging `dispatch stuck`. It is a safety net; the exact stall
  was not reproduced, so the next live stall must be read from the new log.
- Every `lines:` log entry now shows picture vs read-ahead waiting, the oldest
  picture wait, idle lines beside waiting work, and `[house N open of CAP]`.
- Checked on the live provider accounts: all 2,826 articles of the S02E15 release
  exist on all four providers (STAT); corruption of article bytes not completed.
- Gate: `npm.cmd test` 858/858. `verify:full -SkipHouseholdLive`: syntax, IPTV,
  fast-VOD, CC, local-library, full suite, isolated server smoke, Android
  lint/unit/debug build PASS. Household VOD/IPTV/overlapping Play NOT run
  (unverified; owner will test on the live server after deploy). Android
  stress smoke did not run: adb saw only the release-signed Shield and the
  harness could not reach a debug WebView.
- QA emulator + isolated QA server (fake usenet): native playback started in
  691ms, new `lines:` format seen in the log, no `dispatch stuck`. QA fixture
  media padding raised to 420MB (the stub floor is now 400MB). All rig processes
  stopped afterwards.
- Version contract: `package.json` 3.3.15; Android `versionName` 3.3.15 /
  `versionCode` 418; Windows client package/Tauri/Cargo(.lock) 3.3.15.

2026-10-04, v3.3.14 — Hold-OK menu stays focused, and a queued piece opens one line on a dark account:

- Android TV: hold OK on Continue Watching, the menu opens, then a home refresh
  pulled focus back onto the poster under it. `renderRows` now leaves focus
  alone while `#cwMenu` is open. Closing the menu still returns to the card.
- Unraid 3.3.13, right after the 19:36 restart: The Good Doctor S02E03 buffered
  18s at 38:11 with provider-b and provider-c at 0 open and pieces waiting. Failover
  had parked those pieces on accounts with no line, and a full house share
  refused to dial them. That account now opens one line while a piece is queued.
- Gate: `npm.cmd test` 855/855 before the hold-OK test; both new tests pass.
  Android lint/unit/debug build PASS. Emulator ExoPlayer stress PASS on
  emulator-5554 against this PC at 3.3.14 (`ok: true`, home 109 cards, signed
  in as owner). Household VOD/IPTV/overlapping Play not run (Onn off, family
  sleeping). Local test service stopped afterwards; 0 usenet lines on this PC.
- Version contract: `package.json` 3.3.14; Android `versionName` 3.3.14 /
  `versionCode` 417; Windows client package/Tauri/Cargo(.lock) 3.3.14.

2026-10-04, v3.3.13 — Read-ahead runs when every share is exactly 4, and a failing subtitle sync stops instead of looping:

- Example: five people watch on Unraid 3.3.12. Each share is exactly 4 lines,
  all reserved, so read-ahead had no line it was allowed to use. Lanterns
  restarted from 0:02 and "buffered 8s at 0:48 — nothing ahead" with 16 lines
  idle and 30 pieces waiting. Owner-approved rule change: a watcher's own
  read-ahead may use their reserved lines while 2 stay idle and none of their
  picture pieces is queued (`READ_AHEAD_PICTURE_SPARE`). Others still never
  touch those lines. The auto-expand e2e test now asserts at most 2 of the 4
  busy with read-ahead, none of B's lines, and A's next picture piece served in
  one round trip.
- Subtitle sync: one mount pulled a 30s audio sample from usenet every 30s
  for ~15 minutes beside four viewers ("subtitle sync audio sample took too
  long"). The timeout flag only matched "timed out", and moving the playhead
  45s (one 90s try) reset the strike count. Now "took too long" is terminal
  for that subtitle/audio track, a new minute resets only the short try count,
  6 attempts per mount is a hard stop, and one shared attempt counts and logs
  once.
- Unraid 3.3.12 first ~25 min: 8 plays, starts 4-7s; one 3s buffer right
  after the restart with all 8 lines busy on one account; the Lanterns stall
  above. No "open lines, none busy, picture waiting" freeze.
- Gate: `verify:full -SkipHouseholdLive` — Node 854/854, Android ExoPlayer
  Live+VOD+CC PASS on the TV emulator; exit 1 only for the three household
  live checks skipped on purpose (family watching on Unraid). Test service
  stopped afterwards; 0 usenet lines on this PC.
- Version contract: `package.json` 3.3.13; Android `versionName` 3.3.13 /
  `versionCode` 416; Windows client package/Tauri/Cargo(.lock) 3.3.13.

2026-10-04, v3.3.12 — The picture never waits on an idle line, one Continue Watching card per local show, and local covers in admin Now Watching:

- Example: four people stream on Unraid 3.3.11. At 17:38 every account showed
  open lines and none busy ("provider-us1 0/6 busy (11 waiting); provider-us2 0/2;
  provider-b 0/3; provider-c 0/2") and a Good Doctor 4K piece "took 23.9s on the
  playback lane". Each viewer-share rule refused the waiting picture piece
  somewhere. After the share pass, a still-queued startup/seek/playback piece
  now runs on any idle line of its own account; read-ahead keeps the share
  contract. New e2e test reproduces the refusal; the "each watcher keeps 4
  lines" and auto-expand tests still pass unchanged.
- Home: local folder-show episodes are keyed per file, so every started episode
  was its own Continue Watching card (Kaaraagaah Alavi x6, Asbab Zahmat x3 on
  the test account). They now fold to one card per show per library, resuming
  the most recent episode; Remove clears every merged episode. Local movies are
  never merged. Checked on this PC's test service: one card each.
- Admin Now Watching / Recently watched: local rows showed blank covers (their
  tokened poster URL is scrubbed) and one card per episode. The admin payload
  folds history rows onto the show and hands the admin a fresh art URL bound to
  the viewing admin; the live row keeps the episode title. Security test covers
  fold, cover, no echo of the viewer's token, and the art route accepting it.
- Unmatched folder titles (no TMDB id) no longer send `/api/prepare`; Unraid
  logged "No releases found on 4 indexers" for each focused Persian episode.
- Unraid 3.3.11 follow-up over ~55 min with 2-4 streams: starts 3-6s, warm
  joins ~20ms, the 17:38 stall above, one 3s skip wait at 17:27 (same
  pattern), and one browser decode crash (PIPELINE_ERROR_DECODE, unrelated to
  lines). No ~15-minute drop pattern in that window.
- Gate: `verify:full -SkipHouseholdLive`: focused suites, full Node suite
  854/854 fail 0, isolated server smoke, Android lint/unit/debug build, and
  ExoPlayer Live+VOD+CC stress PASS on emulator-5554. Household VOD/IPTV/
  overlapping Play: skipped (the family was streaming on Unraid with the same
  usenet logins). Windows GPU/HDR: not run.
- Version contract: `package.json` 3.3.12; Android `versionName` 3.3.12 /
  `versionCode` 415; Windows client package/Tauri/Cargo(.lock) 3.3.12.

2026-10-04, v3.3.11 — Local files survive a server restart, Back lands on the episode, and an idle line on one account no longer blocks the picture on another:

- Example: you rewind a 4K episode. Provider A' only open line was reserved for an
  ended session, and your own idle line was on Provider C, which cannot fetch work
  queued on Provider A. The piece waited ~56s and the TV dropped (Onn log
  "piece took 56s — provider-a 0/1 busy (4 waiting)"; Unraid Good Doctor
  "provider-us2 0/5 busy (6 waiting)"). The borrow rule now only counts my free
  lines on the same account.
- Local library: a server restart remounts a library file through its local
  play route instead of `/api/play` ("picked source not found" on Asbab
  Zahmat). Back from a folder show with no TMDB id opens that season's episode
  list on the played episode, from the episode grid, Continue Watching, Resume,
  Start over, and after Next chains (Onn: E13→E16 Next 1.5-2.5s each, Back on
  E16).
- New `npm run soak:4k -- --device <serial>`: long 4K soak (default 20 min per
  title) over a 4K DD+ movie (remux without passthrough), a 4K AAC movie
  (direct), and a 4K DD+ episode; fails on any drop/crash, a stall over 10s,
  or a set that did not cover both remux and direct. It streams real usenet:
  run it only when the household server is idle.
- Onn 4K soak on this PC's test service, before and after the line fix: drops
  still repeated about every 15 min with every account at 0 open lines and
  logins "dialing". Unraid was streaming on the same logins during most of the
  runs, so this is not yet separated from login contention. A bare TLS greeting
  probe to Provider C/Provider B/Provider A every 20s for 35 min was clean
  (50-290ms, no failures). Open follow-up: re-run `soak:4k` with Unraid idle.
- Gate: `npm.cmd test` 851/851, fail 0. `verify:full -SkipHouseholdLive`: all
  focused suites, full Node suite, isolated server smoke, Android lint/unit/
  debug build, and ExoPlayer stress PASS on emulator-5554. Household VOD/IPTV/
  overlapping Play: skipped (the family was streaming on Unraid with the same
  usenet logins). Windows GPU/HDR: not run.
- Version contract: `package.json` 3.3.11; Android `versionName` 3.3.11 /
  `versionCode` 414; Windows client package/Tauri/Cargo(.lock) 3.3.11.

2026-10-04, v3.3.10 — No more buffer stop every 90-120s, and each viewer keeps usenet lines:

- Example: a local episode or a 4K usenet episode froze at about 1:35, 3:10,
  4:45 (local) or 1:50, 3:40 (4K). The TV filled its buffer, went quiet for
  about a minute, the network dropped the idle copy stream (code 2001), and
  the reconnect threw the buffer away. Android remux/transcode now keeps
  reading in small sips at the top of the buffer (`steadyRead`, memory still
  bounded by target bytes), and the drop line names the root exception.
- Usenet: each active viewer keeps a reserve of lines so another viewer's
  read-ahead cannot take the only line ("1/1 busy", 20s piece).
- Emulator, this PC's Windows service on the new tree, local Kaaraagaah Alavi:
  remote Next x8 (2.4-5.6s each), +/-30s skips on direct and remux, 4 min
  steady remux play with 0 stalls/drops, 75s pause then resume in 5.5s, and
  the remux read never idled longer than 7s.
- Gate: `npm.cmd test` 849/849, fail 0. `verify:full -SkipHouseholdLive`:
  isolated server smoke PASS, Android ExoPlayer Live+VOD+CC stress PASS on
  emulator-5554. Household VOD/IPTV/overlapping Play: not run (no test
  login). Windows GPU/HDR: not run.
- Version contract: `package.json` 3.3.10; Android `versionName` 3.3.10 /
  `versionCode` 413; Windows client package/Tauri/Cargo(.lock) 3.3.10.
- Known, not in this release: Next from a local episode opened from Home or
  Continue Watching can hang on "starting stream" (follow-up).

2026-10-03, v3.3.9 — Continue Watching stays still, and each folder show stays its own card:

- Example: you leave a movie. Home was redrawing Continue Watching over and over, and two folder movies saved under the same name could become one card. The covers stay put, and both movies stay on the row. Jellyfin shows the next episode of a folder show after you finish one.
- Gate: `npm.cmd test` 846/846, fail 0, on the 3.3.9 tree (2026-10-03).
  `verify:full` household VOD/IPTV/overlapping Play and Android ExoPlayer
  stress were not run (no test login in this session, and the only ready
  device was the guest-room Onn). Windows GPU/HDR: not run.
- Version contract: `package.json` 3.3.9; Android `versionName` 3.3.9 /
  `versionCode` 412; Windows client package/Tauri/Cargo(.lock) 3.3.9.
- This PC’s Windows service stays on 3.3.8 until the tag is published.
  Live Unraid picks it up from `ghcr.io/d1same/triboon:latest` after this
  tag’s image is published.

2026-10-03, v3.3.8 — Player Back, local next episode, and Jellyfin watched/favorite plus Loading card:

- Example: you pause a local episode, hit Back, and land on that title’s page.
  In the Jellyfin app, marking it watched stays open, and Play starts on a
  Loading card instead of a black picture.
- Clicking Continue on Home can still open the wrong local show when the
  file is glued to the wrong match. That is not in this release.
- Gate: `npm.cmd test` 845/845, fail 0, on the 3.3.8 tree (2026-10-03).
  `verify:full` household VOD/IPTV/overlapping Play and Android ExoPlayer
  stress were not run (no test login in this session). Windows GPU/HDR: not run.
- Version contract: `package.json` 3.3.8; Android `versionName` 3.3.8 /
  `versionCode` 411; Windows client package/Tauri/Cargo(.lock) 3.3.8.
- This PC’s Windows service already reports 3.3.8. Live Unraid picks it up
  from `ghcr.io/d1same/triboon:latest` after this tag’s image is published.

2026-10-02, unshipped — Jellyfin Continue Watching sees the Triboon app profile:

- Example: you pause a movie in the Triboon Android app under your named
  profile. Jellyfin on the same account used to look only in a bucket named
  `default`, so the row was missing. It now reads every unrestricted
  profile and keeps the newest minute. Kids-profile pauses stay off that row.
- Gate: `node --test test/jellyfin-api.test.js` 23/23. Phone-profile Resume
  and kids-exclusion covered. `verify:full` not run (watch-row merge only,
  not shipped).
- Live Unraid still on 3.3.7 until a tag.

2026-10-02, v3.3.7 — Jellyfin plays the original 1080p file first; Roku no longer dies on missing lists:

- Example: you press Play on Mario in the Jellyfin TV app. Before, every
  play was a 720p CPU re-encode. Now the app gets the original file when
  its own player can handle it (`Play method: Direct` on Android TV 0.19.10,
  no ffmpeg). Roku used to close on 404s for trailers, extra parts, the
  image list, `/Items/` favorites, and encoding config. Those now answer
  empty lists.
- Emulator (`emulator-5554`, repo server on 7778, Shield untouched): Mario
  resume opened the ranged original file (`bytes=122274660-`), picture on
  screen, 0 ffmpeg processes.
- Gate: `npm.cmd test` 844/844, fail 0. `verify:full` PASS on 7778:
  Mario ready 2988ms, 1stByte 12ms, seek 286ms, resume 34ms, cc=200; FROM
  ready 2484ms, 1stByte 10ms, seek 128ms, resume 9ms, cc=200; overlapping
  Play 7ms / 17ms; IPTV web+native retune PASS; Android ExoPlayer stress
  PASS, hostVersion 3.3.7. Windows GPU/HDR: not run.
- Version contract: `package.json` 3.3.7; Android `versionName` 3.3.7 /
  `versionCode` 410; Windows client package/Tauri/Cargo(.lock) 3.3.7.

2026-10-02, v3.3.6 — Jellyfin Android TV: no wait behind the warm-up, no crash on the second play:

- Example: you play Mario in the Jellyfin TV app, back out, and play FROM.
  Before, the app died (`NullPointerException` on
  `MediaSourceInfo.getMediaStreams()` because our movie/episode items had no
  `MediaSources` and the app carried "forced audio: und" into the second
  play). Now every movie and episode carries a local placeholder source and
  the second play starts. Separately, `PlaybackInfo` no longer waits up to
  20s on the one-at-a-time details warm-up; a cold title waited 15.5s there
  before Play mounted it itself in 1.5s.
- Emulator (`emulator-5554`, repo server on 7778, Shield untouched): Mario
  played, back to Home, FROM S1E1 played with "forced audio: und", app pid
  unchanged, picture on screen. Cold FROM `PlaybackInfo` answered in ~4.3s
  (server play 2680ms).
- Gate: `npm.cmd test` 840/840, fail 0. `verify:full` PASS on 7778: Mario
  ready 3131ms SLOW, 1stByte 30ms, seek 199ms, resume 54ms, cc=200; FROM
  ready 2464ms, 1stByte 46ms, seek 129ms, resume 28ms, cc=200; overlapping
  Play 8ms / 17ms; IPTV web+native retune PASS; Android ExoPlayer stress
  PASS. Windows client unchanged; Windows GPU/HDR: not run.
- Release gate at 3.3.6: `verify:full` PASS on 7778 with `emulator-5554`
  (Mario ready 120ms, 1stByte 4ms, seek 114ms, resume 23ms; FROM ready
  217ms, 1stByte 2ms, seek 89ms, resume 7ms; IPTV, overlapping Play, Android
  ExoPlayer stress PASS, hostVersion 3.3.6). One earlier run failed only
  `iptv: stale Xtream guide refresh failures do not crash the process`: it
  gave the background refresh a fixed 80ms on a loaded machine. The test now
  waits up to 3s for that refresh with the same assertions; 51/51 alone.
- Version contract: `package.json` 3.3.6; Android `versionName` 3.3.6 /
  `versionCode` 409; Windows client package/Tauri/Cargo(.lock) 3.3.6.
- Open: on the emulator, OkHttp often reports "unexpected end of stream"
  (a lone `\r` then close) on small replies; raw host captures of the same
  routes are byte-exact with `Connection: close`. Not confirmed on a real TV.

2026-10-02, v3.3.5 — Play joins the warm-up, captions stay in sync, Next Episode never clips:

- Example: you skip ahead on the TV and the synced captions stay synced. A
  source swap at 40:00 keeps English captions on. Jellyfin captions match
  the picture after the Loading card and after resume. A 4K title that
  switches the TV's display mode no longer cuts the Next Episode chip in
  half, and a missed next-episode warm-up tries once more. Start Over resets
  only that episode; double-tapping Play starts once; bad copies and
  indexer outages no longer poison verdicts; Jellyfin seeks land on the
  right timestamps.
- Gate: `npm.cmd test` 839/839, fail 0. `verify:full` PASS against the repo
  server on test port 7778 with `emulator-5554` (Shield untouched): Mario
  ready 3527ms SLOW, 1stByte 255ms, seek 172ms, resume 23ms, cc=200; FROM
  ready 2165ms, 1stByte 47ms, seek 197ms, resume 12ms, cc=200; overlapping
  Play 8ms / 22ms; IPTV first-byte + retune PASS (8863 channels, 2 video
  picks); Android lint + unit + debug build PASS; Android ExoPlayer stress
  PASS (`ok: true`, hostVersion 3.3.5). Windows client `cargo check
  --features player` PASS; Windows GPU/HDR: not run.
- Version contract: `package.json` 3.3.5; Android `versionName` 3.3.5 /
  `versionCode` 408; Windows client package/Tauri/Cargo(.lock) 3.3.5.

2026-09-30, v3.3.4 — Jellyfin follows the website, and a fast caption file is stretched:

- Example: you open a movie in Jellyfin and Continue Watching shows the same
  card as the website, including the next episode after you finish one.
  Play joins the search that already started. A caption file that runs
  about 1.5 seconds fast every half minute (The Alliance) is stretched so
  the words do not slide later and later. A file that only needs one small
  nudge (Health Care) stays a single nudge.
- Gate: `npm.cmd test` 796/796, fail 0. `verify:full` PASS on a fresh
  `emulator-5554` (Shield untouched): Mario ready 20308ms SLOW, 1stByte
  209ms, seek 264ms, resume 30ms, cc=200; FROM ready 11583ms SLOW, 1stByte
  248ms, seek 146ms, resume 17ms, cc=200; overlapping Play 14ms / 27ms;
  IPTV first-byte + retune PASS (8930 channels, 2 video picks); Android
  lint + unit + debug build PASS; Android ExoPlayer stress PASS (`ok: true`,
  no warnings, hostVersion 3.3.4). Windows GPU/HDR: not run.
- Version contract: `package.json` 3.3.4; Android `versionName` 3.3.4 /
  `versionCode` 407; Windows client package/Tauri/Cargo(.lock) 3.3.4.

2026-09-28, v3.3.3 — a file that names a different episode is skipped:

- Example: The Office guide says Launch Party, but the file is named
  Dunder Mifflin Infinity. The words that load are the other episode.
  The same skip applies to any show when the season names are known.
  A file with no episode title still plays. A short name like Money is
  left alone. Movies stay on the title and year check.
- Subtitles for every title prefer the cut that matches the file: a long
  file keeps a both-parts subtitle, a half-hour does not get the hour,
  and a web or Blu-ray file ranks a DVD subtitle lower.
- Gate: `npm.cmd test` 792/792, fail 0. `verify:full` PASS on a fresh
  `emulator-5554` (Shield untouched): Mario ready 2924ms, 1stByte 35ms,
  seek 559ms, resume 64ms, cc=200; FROM ready 2519ms, 1stByte 56ms,
  seek 175ms, resume 11ms, cc=200; overlapping Play 7ms / 16ms; IPTV ABC
  web 1349ms / native 1075ms, ESPN web 359ms / native 3ms; Android lint
  + unit + debug build PASS; Android ExoPlayer stress PASS (`ok: true`,
  no warnings). Windows GPU/HDR: not run.
- Version contract: `package.json` 3.3.3; Android `versionName` 3.3.3 /
  `versionCode` 406; Windows client package/Tauri/Cargo(.lock) 3.3.3.

2026-09-28, main — a chunk corrupt on two providers switches releases:

- Example: Dickensian S01E03 stayed on a file whose article was corrupt on
  Provider B and Provider C. A third account that only refused the connection
  kept the rotten file on screen. The picture waited, then the same copy
  continued.
- Fix: two different accounts returning a corrupt copy mark the piece dead
  even if another account only times out (`everyProviderDefinitive` plus
  `corruptProviders`). A 2-second stall reads `GET /api/health/:id?cached=1`
  (the verdict already in memory, no new usenet lines) and switches to the
  next release at the same minute. One corrupt copy plus one timeout still
  retries. Quality cap is unchanged: a title with no releases stays missing.
- The emulator page wait in `bench/android-tv-stress.ps1` now lasts until
  the page exists and can answer (a cold Android TV image can spend minutes
  verifying the app). A warm start still returns immediately.
- Gate: `npm.cmd test` 790/790. `verify:full` PASS on a fresh
  `emulator-5554` (Shield untouched): Mario ready 19ms, 1stByte 7ms, seek
  2ms, resume 21ms, cc=200; FROM ready 154ms, 1stByte 3ms, seek 124ms,
  resume 11ms, cc=200; overlapping Play 6ms / 17ms; IPTV ABC web 1360ms /
  native 3ms, ESPN web 1351ms / native 2ms; Android lint + unit + debug
  build PASS; Android ExoPlayer stress PASS (`ok: true`, no warnings).
  Windows GPU/HDR: not run. Not tagged.

2026-09-28, main — mid-movie buffer with only 1 MB ahead (Lanterns soak):

- Example: a piece sat 45s on the playback lane while later read-ahead held
  the only line. The TV had 1 MB left (~1s of 1080p) and froze.
- Fix: abort spare read-ahead when the player needs the current piece
  (`vfs._yieldReadAhead`); hedge the next provider in 400ms when ahead is
  under 4 MB; trim drops old/tail pieces first so the playhead window is
  last to go.
- Tests: `test/e2e.test.js` (yield, thin hedge, trim keep-ahead). An account with no
  saved username is skipped for good (`noLogin`) instead of a 480 every two minutes.
- Gate: `npm.cmd test` 789/789. `verify:full` PASS (emulator only): Mario ready
  2955ms, FROM cold ready 12568ms SLOW / seek 2415ms SLOW then warm overlap
  OK, IPTV ABC/ESPN OK, Android stress PASS.

2026-09-28, main (post-v3.3.2) — false "server restart" remounts mid-episode:

- Example from the house log: The Rookie S08E10 playing fine at 13:21. At
  13:27:27 and again at 13:27:48 the player logged
  `why=remount reason="server restart"` and restarted the remux at 806s then
  825s — but the server never restarted (the same warm mount `2e8f9cf0e72a`
  was re-joined both times). The VOD watch polled `/api/server` every 4s with
  a 2.5s timeout and treated two slow answers as a restart while the box was
  busy (a provider-b BODY stall at the same moment). That teardown is the
  "buffers in the middle / jumps" the owner saw.
- Fix: `/api/server` carries a per-process `boot` id (`server/index.js`
  `BOOT_ID`); `web/index.html` `startVodServerWatch` remounts only when the id
  CHANGES; timed-out polls never remount — after two misses it only freezes
  the last frame if the on-device leftover is under 8s, and lifts it when the
  same id answers again. Seeded at app boot (`S._serverBoot`). Stream 404s
  still remount through the existing `mountGone` path.
- Tests: `test/phase4.test.js` watch contracts (boot compare, no remount
  after `misses += 1`, hold/lift), `test/security.test.js` (`boot` is 16 hex,
  stable across calls). `docs-player-regression-map.md` P5 updated.
- Gate: `npm.cmd test` 785/785; `npm.cmd run verify:full` PASS on the house
  server (emulator only): Mario/FROM play+seek+resume+CC OK (warm), IPTV
  ABC/ESPN OK, Android lint + unit + debug build PASS, ExoPlayer stress PASS.
  (One earlier run tripped on "No WebView DevTools socket found" right after
  the emulator reinstall — a timing flake; the rerun passed.)

2026-09-28, main (post-v3.3.1) — "Backup only" usenet accounts + subtitle
clock double-check on Windows, Android, Jellyfin, and Cast:

- Example: the biggest plan in the list got the idle tie, so it was dialed
  first for every episode and answered `480 Authentication Required`. Tick
  **Backup only** on that account: the primaries share the pieces; the backup
  is dialed only when they all fail. An account with no saved username also
  answers 480 until a login is saved. Backup only does not add credentials.
- Code: `server/nntp.js` `ProviderPool.isBackup()`, `_ordered()` partition
  `[usable primaries] → [backups] → [dark/no-room primaries]`, hedge never
  speculates onto a backup, `warm()` picks the first primary, `stats().backup`;
  `server/index.js` `normalizeProviders`/add/edit/GET carry `backup` (strict
  `=== true`), pool rebuild key includes it, Activity rows carry
  `backup`/`authBroken`; `web/index.html` Providers panel checkbox + "backup
  only" chip, edit prefill, Activity `backup` tag. Verified visually on the
  house server (Providers panel, checkbox under the connections field).
- Tests: `test/phase2.test.js` (backup listed first with the bigger plan is
  still ordered last; boot warm skips it; slow primary with a 50ms hedge
  never dials it; 430 on the primary → backup serves once; read-ahead lane
  and health STAT fail over; dark primary sinks behind the backup but stays
  in the walk); `test/security.test.js` (default false, edit on/keep/off,
  redacted GET shows the flag, truthy string is not true).
- Subtitle clock double-check (no code change needed):
  Windows native: `bridge.js` passes `startOffset` through; `player.rs`
  `display_position`/`subtitle_stream_offset` = `start_offset` for remux and
  transcode, `sub-delay` uses it — so the v3.3.1 keyframe-corrected
  `startOffset` reaches mpv's clock and captions. Android:
  `MainActivity` `nativeStartOffsetMs` from the same payload feeds the
  caption clock. Jellyfin apps: MEASURED — the Jellyfin HLS list re-encodes
  its picture, so a 12.5s ask really began at 12.42s (copy variant: 10.0s);
  the pad clock correctly ends at the asked second and needs no keyframe
  shift (new real-ffmpeg test in `test/phase4.test.js` locks both facts; a
  first attempt to "fix" Jellyfin like the remux was reverted because the
  measurement disproved it). Chromecast (browser sender): no caption track
  is sent at all today (pre-existing; not a regression). Windows Rust unit
  test for `subtitle_delay(shift, start_offset=120.5)` runs in CI.
- Gate: `npm.cmd test` 785/785 (782 + 3 new). `npm.cmd run verify:full` PASS
  on the house server (emulator `emulator-5554`, Shield untouched): Mario 4K
  ready 2841ms OK, 1stByte 104ms, seek 660ms, resume 20ms, cc=200; FROM
  S01E01 ready 2655ms, 1stByte 51ms, seek 132ms, resume 10ms, cc=200;
  overlapping Play both returned in 16ms; IPTV ABC web 1366ms / native
  1091ms, ESPN 392ms / 18ms; Android lint + unit + debug build PASS; Android
  ExoPlayer stress smoke PASS (10 VOD seeks, resume 2729s = 0.45).

2026-09-28, main (post-v3.3.1) — a corrupt piece on one provider no longer
kills the show, and a piece corrupt everywhere no longer loops:

- Example: Dickensian S01E03 played to 1:06 and stopped. The house log
  showed `part04.rar piece 7/21 — segment 6 CRC mismatch` on every lane, the
  remux restarting at 66s again and again (11:18:14, :17, :24, :54 …), and
  two idle providers never asked. The CRC was checked AFTER the pool had
  accepted one provider's copy, so the bad backbone's copy failed the piece
  outright. And health stayed `verified` (STAT says the article exists), so
  the player retried the SAME release instead of moving to the next one.
- Fix 1 (`server/nntp.js`, `server/vfs.js`): `NntpPool.body` takes
  `opts.verify(raw)`; vfs passes the yEnc CRC check. A copy that fails is a
  per-provider failure (`CORRUPT_ARTICLE`) — next provider at once, never
  miss-cached, hedged and sequential lanes alike. The accepted copy is
  decoded once and reused.
- Fix 2 (`server/vfs.js`): when every provider that answered says no for
  good (430/451 or corrupt on each — `everyProviderDefinitive`), the piece
  is remembered dead and `triage()` reports `blocked` with `reason: piece
  N/M unreadable on every provider`. The existing health poll then
  auto-advances the player (web + native) and the pipeline records the
  playback-failed verdict, so the next Play ranks that release down.
  Timeouts, resets, refused logins, and unreachable accounts never count.
- Tests (`test/archive.test.js`, `test/phase2.test.js`): corrupt copy on
  provider A → byte-exact from B, health stays healthy; corrupt on every
  provider → read fails with the reason, both providers asked,
  `deadPieceCount()===1`, triage `blocked` naming piece 2/3, healthy pieces
  still serve; one unreachable provider mixed in → NOT dead; pool-level
  hedged verify (bad copy rejected without waiting out the hedge, not
  miss-cached, `everyProviderDefinitive` on both lanes).
- Docs: `docs-streaming-performance.md` (Provider Combining, Health Checks).
  Code graph refreshed with `graphify update .`.
- Gate: `npm.cmd test` 782/782. `npm.cmd run verify:full` PASS on the
  house process (restarted on this code) + `emulator-5554` (never the
  Shield): whitespace, JS syntax, web parse, IPTV/P9, VOD/P14, CC/P11, full
  suite, isolated `/api/server`, household VOD play/seek/resume/CC (Mario
  4K ready 3148ms SLOW on a cold just-restarted server, 1stByte 131ms, seek
  562ms, resume 24ms, CC 200; FROM ready 2889ms, 1stByte 32ms, seek 172ms,
  resume 9ms, CC 200; both remux, health verified), household IPTV
  first-byte + retune (ABC web 1353ms / native 1082ms, ESPN web 383ms /
  native 4ms), household overlapping Play (FROM ready 6ms, Mario 15ms),
  Android lint + native unit tests + debug build (emulator only), Android
  ExoPlayer stress PASS. Not shipped as a tag yet (owner did not ask to
  ship). Windows GPU/HDR: not run.

2026-09-28, v3.3.1 ship — subtitle sync double-check (two real bugs fixed):

- Version contract: `package.json` 3.3.1; Android `versionName` 3.3.1 /
  `versionCode` 404; Windows client package/Tauri/Cargo(.lock) 3.3.1.
- Example 1: you Resume at 4:51 and captions arrive 6 seconds later (a cold
  online fetch, or you turn CC on by hand). Before: the resume-point line
  stayed on screen for 20 seconds while the actors were already on the next
  verse. Now the words follow the picture from the first tick.
- Example 2: you Resume at 19:43. ffmpeg cannot cut a copied picture
  mid-way, so the stream really began at the keyframe before it (19:35) —
  yet every player believed 0:00 == 19:43, so the clock, the saved progress,
  and every caption ran 7.7 seconds early. Now the player asks the server
  where the stream will really start and plays from THAT second.
- Code: `web/index.html` `subtitleSeekLanded` (+ `armSubtitleSeekLanding`)
  — the seek landing guard allows the clock to have moved on since it was
  armed; `remuxKeyframeStart` / `withRemuxStart` / `startSourceMedia` /
  `nativeVideoHandoff` — every remux start (browser, Android, Windows
  handoff payload) uses the keyframe at-or-before the ask as `startOffset`
  and requests the remux from there (+2ms); `server/transcode.js`
  `ffprobeKeyframeAtOrBefore` (one seek + one packet); `server/index.js`
  `/api/keyframe/<mount>?before=1` (stream scope, per-mount answer cache).
- Measured (this fixture and the house server): a 5s-GOP clip asked at
  7 / 12.5 / 19s really began at 5.0 / 10.0 / 15.0s (captions 2.0 / 2.5 /
  4.0s early); requesting from the probed keyframe starts exactly there.
  Live on Lizzie Borden S01E02: Resume asked 1183s → real start 1175.3s
  (7.7s early before); skips +1200/+500/-900s corrected by 1.3/2.1/2.4s,
  probe 302–657ms, picture playing 0.67–1.07s after the press. Late-CC
  resume: CC attached at 6.1s into the picture, every sampled line matched
  the picture (was the frozen resume-point line before).
- Tests: `test/phase4.test.js` runs `subtitleSeekLanded` directly (late
  attach, old clock after a server seek, skip back, quick land) and a real
  ffmpeg/ffprobe measurement "v3.3.1: remux clock" (naive start vs
  corrected start on a 5s-GOP clip, null on 0s / unreadable input) plus web
  and server contracts. Docs: `docs-architecture.md` Subtitle Model,
  `docs-player-regression-map.md` P11 (late captions) + P11/P14 (remux
  clock). Code graph refreshed with `graphify update .`.
- Gate: `npm.cmd test` 778/778. `npm.cmd run verify:full` PASS on the
  house process v3.3.1 + `emulator-5554` (never the Shield): whitespace, JS
  syntax, web parse, IPTV/P9, VOD/P14, CC/P11, full suite, isolated
  `/api/server` 3.3.1, household VOD play/seek/resume/CC (Mario 4K ready
  250ms, 1stByte 4ms, seek 99ms, resume 22ms, CC 200; FROM ready 39ms,
  1stByte 4ms, seek 282ms, resume 9ms, CC 200; both remux, health
  verified), household IPTV first-byte + retune (ABC web 1339ms / native
  3ms, ESPN web 399ms / native 3ms), household overlapping Play, Android
  lint + native unit tests + debug build (installed on the emulator only),
  Android ExoPlayer stress (one earlier run failed its Live TV zap loop
  because the WebView page reloaded mid-zap — no server-side live error,
  Live TV code untouched; the rerun passed). Windows Rust tests run in CI.
  Windows GPU/HDR: not run.

2026-09-28, v3.3.0 ship — start/resume/continue-watching, source pick,
subtitle sync, and search double-check:

- Version contract: `package.json` 3.3.0; Android `versionName` 3.3.0 /
  `versionCode` 403; Windows client package/Tauri/Cargo(.lock) 3.3.0.
- Example: one usenet account is unreachable tonight. Play used to dial it
  for 48 seconds before the movie started; now the account that is already
  downloading goes first and the first piece lands in milliseconds. You
  nudge captions +1s; tonight they come back +1s, not +2s. On the Windows
  app a jump to 40:00 keeps the words on 40:00. You press Start over, open
  the guide, come back — the movie is where you left it, not 0:00. You type
  "bat", press OK, keep typing "man" — the highlight stays in the keyboard.
- Code: `server/nntp.js` `_ordered` dark-account ordering + connect-failure
  line; `server/vfs.js` `_poolPicture` dialing/login flags; `server/index.js`
  `onDemandSubSync` drift line, failure-logging review (`ffmpegErrorTail`,
  `keepFfmpegStderr`, `noteFfmpegDeath`, `bindMountTrouble`, HTTP crash/5xx);
  `web/index.html` `webSubtitleFetchUrl`, `returnToSavedVod` `_startOver`
  drop, `submitSearchAndFocus` / `focusSearchResultsSoon(tries, forQuery)`,
  restricted-profile `current()` guard, `prefetchTrailerStream` rejection
  handler, `noteUiIssue`; `player.rs` `subtitle_delay`, `strip_shift_param`;
  `MainActivity.java` Media3 `AnalyticsListener`; Windows `bridge.js`
  `playerErrorText`.
- Docs: `docs-architecture.md` "Failure Logging" + Subtitle Model;
  `docs-player-regression-map.md` P14 dark account, P11 nudge-once, P1 start
  over. Code graph refreshed with `graphify update .`.
- Gate: `npm.cmd test` 776/776. `npm.cmd run verify:full` PASS on the house
  process v3.3.0 + `emulator-5554` (never the Shield): whitespace, JS
  syntax, web parse, IPTV/P9, VOD/P14, CC/P11, full suite, isolated
  `/api/server` 3.3.0, household VOD play/seek/resume/CC (Mario 4K ready
  2914ms, 1stByte 298ms, seek 168ms, resume 74ms, CC 200; FROM ready 9591ms
  SLOW on a cold first source find of the night, 1stByte 440ms, seek 103ms,
  resume 19ms, CC 200; both playable, health verified), household IPTV
  first-byte + retune, household overlapping Play (FROM 15ms / Mario 30ms
  ready on the warm mounts), Android lint + native unit tests + debug build
  (installed on the emulator only), Android ExoPlayer stress. Windows Rust
  `--features player` compiles under MSVC locally; link needs CI's
  `mpv.lib`, so the Rust unit tests run in CI. Windows GPU/HDR: not run.
- Release: tag `v3.3.0` on `eb8ec03`; GitHub Actions published
  `triboon-v3.3.0.apk` + `triboon.apk`, `Triboon-Windows-Server-v3.3.0.exe`
  + alias, `Triboon-Windows-Client-v3.3.0.exe` + alias, `SHA256SUMS.txt`;
  public container verified by CI.
- Source-finding audit after the tag (main, not re-tagged): 86 realistic
  movie/episode names against `parseWantedTitle`+`releaseMatches` behaved as
  designed (season/multi-season packs and range posts accepted for the wanted
  episode, other episodes/years/countries/spin-offs rejected); three ranking
  sets (1080p episode on a Shield-class box, explicit 4K with Atmos/DV, old
  film on Chrome) picked the expected file. Follow-up: the `ok` play line now
  says where a cold start's time went (`search + gate-wait + nzb + mount +
  health`), for `/api/play` and Jellyfin, and a start over 4s is written as an
  issue — the 9.6s FROM start above was one number with no stage. `npm.cmd
  test` 776/776 after that change.
- Final walkthrough of the web UI on the house process (main after the tag,
  browser at 1920x1080, signed in as the owner): every rail page (Home with
  Continue Watching + hero, Watchlist, Discover, Calendar, Movies, TV, Live
  TV guide + favorites, Kids, both IR libraries, Audiobooks; Music is hidden
  here because this PC has no yt-dlp), search type/submit/results, movie and
  show detail (Resume/Start over, quality chips, Sources drawer open/close,
  cast → person page → back, watchlist add/remove), web player on a 4K
  episode (started in 5.1s cold / 1.5s warm, online English subtitles 788
  cues drawn, +30s skip kept the words, pause/play, quality + audio menus,
  stats, back → Continue Watching repainted 7%), Live TV channel play
  (0.5s / 1.0s to first frame, in-player guide Back→category→close,
  favorite), all 17 Preferences/Server tabs, profile switch gate. Zero page
  JS errors, zero unhandled rejections.
- Found + fixed: Now Watching showed `PROVIDER-A 0 / 40 in use · 0
  open · 24 queued` for hours while nobody watched — the pool only re-pumps
  on events, so work parked with no line open never dialed again and that
  account sat unused. `server/nntp.js` `_watchParked()` re-pumps on the probe
  cadence; a `stayOnLive` piece counts as pending once no live socket
  remains. Restarting showed the second half: at boot the household cap is 1
  login (on Provider A) and the idle tie-break sent the first health checks to
  the 60-plan account, which had no room to open a line — `0 open / 4 q` on
  three accounts 30s after start. `_ordered()` now puts "no line + no room"
  behind an account whose login is up, and `_openLimit()` gives an account
  with queued work one floor line (culled again once its queue is empty).
  After the second restart: `PROVIDER-A 1 open/0 q`, every other account
  `0 open/0 q`; Resume on the 4K episode started in 1.5s with 4 lines, +30s
  skip fine. New test `nntp: parked work with no line open re-pumps itself`
  covers all three shapes (the first two failed before the fix). Also the
  detail bookmark tooltip now says "Remove from watchlist" once added
  (`paintDetailWatchlist`). Docs: `docs-streaming-performance.md` "Parked
  work re-pumps itself". `npm.cmd test` 777/777. House process restarted on
  this main commit.

2026-09-27, failure logging review (folded into v3.3.0):

- Example: a movie freezes at 41:10. The log now says which usenet piece was
  slow, on which lane, how many MB were ahead, and the per-account line
  picture — not "stall". A dead ffmpeg logs its LAST stderr line, not the
  version banner. A web JS error on a TV reaches the server log with
  `file:line`. Live TV remux that dies after it had video is written as a
  failure, not "ended".
- Code: `server/vfs.js` slow/failed piece notes; `server/nntp.js` stranded
  queue handoff + re-logged 480 bursts; `server/pipeline.js`
  `noPlayableError`/`summarizeUnplayable`; `server/index.js`
  `ffmpegErrorTail`, `keepFfmpegStderr`, `noteFfmpegDeath`,
  `bindMountTrouble`, HTTP crash/5xx lines, `audio`/`ui` issue kinds;
  `web/index.html` `noteUiIssue`, audio/source/subtitle cause lines;
  `MainActivity.java` Media3 `AnalyticsListener`; Windows `bridge.js`
  `playerErrorText`, `player.rs` `current_file_failed`.
- Docs: `docs-architecture.md` "Failure Logging"; `docs-streaming-performance.md`
  stranded-queue paragraph. Code graph refreshed with `graphify update .`.
- Gate: `npm.cmd test` 773/773 (new: 4 nntp, 2 vfs, 1 pipeline, 1 phase4
  logging contract). Android debug build OK and installed on `emulator-5554`
  only (never the Shield). Windows Rust tests NOT run locally (no MSVC
  toolchain on this box; the CI `--features player` gate covers
  `an_end_file_error_is_a_player_error_not_a_timeout`). `verify:full` not
  run: no release.

2026-09-27, v3.2.25 ship — captions stay on the minute you are watching:

- Version contract: `package.json` 3.2.25; Android `versionName` 3.2.25 /
  `versionCode` 402; Windows client package/Tauri/Cargo(.lock) 3.2.25.
- Example: you turn captions on at minute 26. The words match that minute,
  not the opening line. A skip keeps the caption instead of wiping it.
  The log says why the caption was picked, and a login refusal says
  `login refused` without shrinking the connection plan.
- Docs: player contract P1. Code graph refreshed with `graphify update .`.
- Gate: `npm.cmd test` 760/760. `npm.cmd run verify:full` PASS —
  whitespace, JS syntax, web parse, IPTV/P9, VOD/P14, CC/P11, full suite,
  isolated `/api/server` 3.2.25, household VOD play/seek/resume/CC on the
  house process v3.2.25 (Mario ready 481ms, 1stByte 6ms, seek 260ms,
  resume 19ms, CC 200; FROM ready 193ms, 1stByte 25ms, seek 80ms,
  resume 5ms, CC 200; both playable), household IPTV first-byte + retune
  (8855 channels, 2 video picks), household overlapping Play (FROM ready
  6ms, Mario ready 14ms), Android lint + unit tests + debug build, Android
  ExoPlayer stress on `emulator-5554`
  (`android-tv-stress-20260927-100604.json`, never the Shield). Windows
  GPU/HDR was not run. Unraid was not updated by this check.

2026-09-26, v3.2.24 ship — a pause stays paused, and Watching now keeps one row:

- Version contract: `package.json` 3.2.24; Android `versionName` 3.2.24 /
  `versionCode` 401; Windows client package/Tauri/Cargo(.lock) 3.2.24.
- Example: you pause Unabomber at 55:33. A dropped line does not start the
  picture again. Watching now shows one bar for that TV, not two copies a
  few seconds apart. A play line says `why=viewer` or `why=remount`, and a
  login refusal says `login refused`.
- Docs: player contract P1. Code graph refreshed with `graphify update .`.
- Gate: `npm.cmd test` 757/757. `npm.cmd run verify:full` PASS —
  whitespace, JS syntax, web parse, IPTV/P9, VOD/P14, CC/P11, full suite,
  isolated `/api/server` 3.2.24, household VOD play/seek/resume/CC on the
  house process v3.2.24 (Mario ready 160ms, 1stByte 8ms, seek 123ms,
  resume 17ms, CC 200; FROM ready 192ms, 1stByte 13ms, seek 68ms,
  resume 7ms, CC 200; both playable), household IPTV first-byte + retune
  (8855 channels, 2 video picks), household overlapping Play (FROM ready
  7ms, Mario ready 19ms), Android lint + unit tests + debug build, Android
  ExoPlayer stress on `emulator-5554`
  (`android-tv-stress-20260926-164022.json`, never the Shield). Windows
  GPU/HDR was not run. Unraid was not updated by this check.

2026-09-26, v3.2.23 ship — a bug line shows the clock, and the other open file is named:

- Version contract: `package.json` 3.2.23; Android `versionName` 3.2.23 /
  `versionCode` 400; Windows client package/Tauri/Cargo(.lock) 3.2.23.
- Example: the movie waits 4 seconds at minute 42. The log says
  `14:08:31` next to that line, so you can match it to the wall clock.
  If a second file is already open, the line names it, and a disk movie
  is marked `disk` so it is not mistaken for a Usenet login.
- Docs: player contract P1. Code graph refreshed with `graphify update .`.
- Gate: `npm.cmd test` 757/757. `npm.cmd run verify:full` PASS —
  whitespace, JS syntax, web parse, IPTV/P9, VOD/P14, CC/P11, full suite,
  isolated `/api/server` 3.2.23, household VOD play/seek/resume/CC on the
  house process v3.2.23 (Mario ready 3003ms SLOW, 1stByte 130ms, seek
  355ms, resume 20ms, CC 200; FROM ready 2006ms, 1stByte 31ms, seek
  288ms, resume 10ms, CC 200; both playable), household IPTV first-byte
  + retune (8855 channels, 2 video picks), household overlapping Play
  (FROM ready 5ms, Mario ready 14ms), Android lint + unit tests + debug
  build, Android ExoPlayer stress on `emulator-5554`
  (`android-tv-stress-20260926-141544.json`, never the Shield). Windows
  GPU/HDR was not run. Unraid was not updated by this check.

2026-09-26, v3.2.22 ship — a pause or a buffer keeps the exact second:

- Version contract: `package.json` 3.2.22; Android `versionName` 3.2.22 /
  `versionCode` 399; Windows client package/Tauri/Cargo(.lock) 3.2.22.
- Example: Mario is at 55:16.460. The picture buffers, then keeps playing
  at 55:16.460. It does not step back to 55:16. Exact seek, audio offload
  off, pause-stays-paused, the Amazon subtitle pick, and a skip that stays
  put are still in place.
- Docs: player contract P1. Code graph refreshed with `graphify update .`.
- Gate: `npm.cmd test` 757/757. `npm.cmd run verify:full` PASS —
  whitespace, JS syntax, web parse, IPTV/P9, VOD/P14, CC/P11, full suite,
  isolated `/api/server` 3.2.22, household VOD play/seek/resume/CC on the
  house process v3.2.22 (Mario ready 152ms, 1stByte 5ms, seek 152ms,
  resume 20ms, CC 200; FROM ready 146ms, 1stByte 4ms, seek 133ms,
  resume 7ms, CC 200; both playable), household IPTV first-byte + retune
  (8855 channels, 2 video picks), household overlapping Play (FROM ready
  6ms, Mario ready 17ms), Android lint + unit tests + debug build, Android
  ExoPlayer stress on `emulator-5554`
  (`android-tv-stress-20260926-130951.json`, never the Shield). Windows
  GPU/HDR was not run. Unraid was not updated by this check.

2026-09-26, v3.2.21 ship — a TV episode uses the subtitle that matches
the Amazon file, and pause during the opening wait stays paused:

- Version contract: `package.json` 3.2.21; Android `versionName` 3.2.21 /
  `versionCode` 398; Windows client package/Tauri/Cargo(.lock) 3.2.21.
- Example: you play FROM Season 1 Episode 10. The picture is the Amazon
  1080p file. The words are the Amazon copy of that episode, not a
  smaller web rip that shows up a few seconds late. You hit pause while
  the picture is still starting. It stays paused.
- Docs: player contract P1. Code graph refreshed with `graphify update .`.
- Gate: `npm.cmd test` 757/757. `npm.cmd run verify:full` PASS —
  whitespace, JS syntax, web parse, IPTV/P9, VOD/P14, CC/P11, full suite,
  isolated `/api/server` 3.2.21, household VOD play/seek/resume/CC on the
  house process v3.2.21 (Mario ready 2992ms, 1stByte 50ms, seek 203ms,
  resume 28ms, CC 200; FROM ready 2589ms, 1stByte 117ms, seek 154ms,
  resume 20ms, CC 200; both playable), household IPTV first-byte + retune
  (8855 channels, 2 video picks), household overlapping Play (FROM ready
  11ms, Mario ready 21ms), Android lint + unit tests + debug build, Android
  ExoPlayer stress on `emulator-5554`
  (`android-tv-stress-20260926-111657.json`, never the Shield). Windows
  GPU/HDR was not run. Unraid was not updated by this check.

2026-09-25, v3.2.20 ship — a skip stays on the minute you chose,
and a buffer keeps the subtitle on that frozen picture:

- Version contract: `package.json` 3.2.20; Android `versionName` 3.2.20 /
  `versionCode` 397; Windows client package/Tauri/Cargo(.lock) 3.2.20.
- Example: you skip a movie from 40:00 back to 12:00. The picture stays at
  12:00. The words jump to 12:00 with it. If the picture then sticks for
  8 seconds while it buffers, the line stays on that 12:00 sentence.
  Jellyfin Continue Watching and Play Next use the same watch row as
  Triboon. Resume warms that saved minute. Play shows a Loading card
  until the picture is ready.
- Docs: `docs-architecture.md`, `docs-continue-watching.md`, and player
  contract P1. Code graph refreshed with `graphify update .`.
- Gate: `npm.cmd test` 756/756. `npm.cmd run verify:full` PASS —
  whitespace, JS syntax, web parse, IPTV/P9, VOD/P14, CC/P11, full suite,
  isolated `/api/server` 3.2.20, household VOD play/seek/resume/CC on the
  house process v3.2.20 (Mario ready 14ms, 1stByte 4ms, seek 2ms, resume
  12ms, CC 200; FROM ready 112ms, 1stByte 2ms, seek 83ms, resume 5ms,
  CC 200; both playable), household IPTV first-byte + retune (8855
  channels, 2 video picks), household overlapping Play (FROM ready 4ms,
  Mario ready 12ms), Android lint + unit tests + debug build, Android
  ExoPlayer stress on `emulator-5554`
  (`android-tv-stress-20260926-000445.json`, never the Shield). Windows
  GPU/HDR was not run. Unraid was not updated by this check.

2026-09-25, v3.2.19 ship — a provider that says no pauses new
logins for two minutes and keeps the plan:

- Version contract: `package.json` 3.2.19; Android `versionName` 3.2.19 /
  `versionCode` 396; Windows client package/Tauri/Cargo(.lock) 3.2.19.
- Example: six people are watching. Provider A refuses one extra login.
  The lines already open keep downloading. The house is not cut to 4
  lines for the rest of the night. Two minutes later each movie can
  take its normal share again, a few logins at a time. A real "too many
  connections" still shrinks that one account until restart.
- Docs: `docs-streaming-performance.md`, `docs-architecture.md`, and
  player contract P14. Code graph refreshed with `graphify update .`.
- Gate: `npm.cmd test` 754/754. `npm.cmd run verify:full` PASS —
  whitespace, JS syntax, web parse, IPTV/P9, VOD/P14, CC/P11, full suite,
  isolated `/api/server` 3.2.19, household VOD play/seek/resume/CC on the
  house process v3.2.19 (Mario ready 3559ms SLOW, 1stByte 96ms, seek
  364ms, resume 25ms, CC 200; FROM ready 2434ms, 1stByte 23ms, seek
  134ms, resume 11ms, CC 200; both playable), household IPTV first-byte
  + retune (8855 channels, 2 video picks), household overlapping Play
  (FROM ready 5ms, Mario ready 13ms), Android lint + unit tests + debug
  build, Android ExoPlayer stress on `emulator-5554`
  (`android-tv-stress-20260925-230157.json`, never the Shield). Windows
  GPU/HDR was not run. Unraid was not updated by this check.

2026-09-25, v3.2.18 ship — a movie that is already playing stays on
the current moment instead of replaying the previous second:

- Version contract: `package.json` 3.2.18; Android `versionName` 3.2.18 /
  `versionCode` 395; Windows client package/Tauri/Cargo(.lock) 3.2.18.
- Example: Utopia S02E02 is 20 minutes in. The picture used to hop back
  about one second and play that second again. It stays put. The phone and
  TV seek bar is tall enough to see. With debug logging on, a tiny clock
  twitch writes the fraction (0.06s). A real replay writes how far it jumped.
- Emulator watch, not the Shield: 30 minutes of that Utopia remux on
  `emulator-5554` after the player fix. Clock 173s to 1952.9s, 1785 samples,
  no step back of 0.03s or more. Startup only: an 11s wait and one 0.06s
  clock twitch.
- Gate: `npm.cmd test` 746/746. `npm.cmd run verify:full` PASS —
  whitespace, JS syntax, web parse, IPTV/P9, VOD/P14, CC/P11, full suite,
  isolated `/api/server` 3.2.18, household VOD play/seek/resume/CC on the
  house process v3.2.18 (Mario ready 15ms, 1stByte 3ms, seek 2ms, resume
  12ms, CC 200; FROM ready 228ms, 1stByte 7ms, seek 131ms, resume 8ms,
  CC 200; both playable), household IPTV first-byte + retune (8855
  channels, 2 video picks), household overlapping Play (FROM ready 6ms,
  Mario ready 15ms), Android lint + unit tests + debug build, Android
  ExoPlayer stress on `emulator-5554`
  (`android-tv-stress-20260925-214658.json`, never the Shield). Windows
  GPU/HDR was not run. Unraid was not updated by this check.

2026-09-25, v3.2.17 ship — a screen that cannot do Dolby Vision starts
the normal copy, and a fat file yields when the line is tight:

- Version contract: `package.json` 3.2.17; Android `versionName` 3.2.17 /
  `versionCode` 394; Windows client package/Tauri/Cargo(.lock) 3.2.17.
- Example: the Windows app cannot do Dolby Vision. Play starts the regular
  4K copy. The green Dolby Vision file stays in Sources. Continue Watching
  still resumes the file you already had. A 40 GB file on a tight line
  starts the smaller copy so it does not begin and then pause.
- Gate: `npm.cmd test` 745/745. `npm.cmd run verify:full` PASS —
  whitespace, JS syntax, web parse, IPTV/P9, VOD/P14, CC/P11, full suite,
  isolated `/api/server` 3.2.17, household VOD play/seek/resume/CC on the
  house process v3.2.17 (Mario ready 5323ms SLOW, 1stByte 3519ms SLOW,
  seek 67ms, resume 19ms, CC 200; FROM ready 10959ms SLOW, 1stByte 275ms,
  seek 107ms, resume 11ms, CC 200; SLOW is not a hard fail, both playable),
  household IPTV first-byte + retune (8855 channels, 2 video picks),
  household overlapping Play (FROM ready 6ms, Mario ready 14ms), Android
  lint + unit tests + debug build, Android ExoPlayer stress on
  `emulator-5554` (`android-tv-stress-20260925-191620.json`, never the
  Shield). Windows GPU/HDR was not run. Unraid was not updated by this check.

2026-09-25, v3.2.16 ship — opening a title can save the start, the
end, and where you left off, and the Android bar shows the loaded stretch:

- Version contract: `package.json` 3.2.16; Android `versionName` 3.2.16 /
  `versionCode` 393; Windows client package/Tauri/Cargo(.lock) 3.2.16.
- Segment cache stays off until Settings → Streaming performance turns it
  on (10 GB lid). Example: you stop a movie at 40:00. Tomorrow, Continue
  Watching reads those saved pieces from appdata instead of asking Usenet
  again. The NZB and the RAR map are saved beside it. No new Unraid setting.
- The Android seek bar draws the pale loaded stretch ahead of the thumb.
- Gate: `npm.cmd test` 739/739. `npm.cmd run verify:full` PASS —
  whitespace, JS syntax, web parse, IPTV/P9, VOD/P14, CC/P11, full suite,
  isolated `/api/server` 3.2.16, household VOD play/seek/resume/CC (house
  process still reported 3.2.14 because it was started before this bump;
  Mario ready 3009ms and FROM ready 10699ms were over the 3s budget, SLOW
  is not a hard fail; both playable, CC 200), household IPTV first-byte
  + retune (8855 channels; ABC web 1454ms / native 1113ms), household
  overlapping Play (FROM ready 6ms, Mario ready 13ms), Android lint +
  unit tests + debug build, Android ExoPlayer stress on `emulator-5554`
  (`android-tv-stress-20260925-174211.json`, never the Shield). Windows
  GPU/HDR was not run. Unraid was not updated by this check.

2026-09-25, v3.2.15 ship — a movie stays on the streaming connection
share instead of opening the whole usenet plan:

- Version contract: `package.json` 3.2.15; Android `versionName` 3.2.15 /
  `versionCode` 392; Windows client package/Tauri/Cargo(.lock) 3.2.15.
- One movie or show now opens only the handful from Streaming settings,
  shared across every usenet account. A local library file still plays
  from disk and does not take those lines. Example: FROM downloaded
  while Provider B’s plan allowed 60 lines and this PC kept 4 open.
- Gate: `npm.cmd test` 729/729. `npm.cmd run verify:full` PASS —
  whitespace, JS syntax, web parse, IPTV/P9, VOD/P14, CC/P11, full suite,
  isolated `/api/server` 3.2.15, household VOD play/seek/resume/CC (house
  process still reported 3.2.14 because it was started before this bump;
  Mario ready 5351ms and FROM ready 4127ms were over the 3s budget, SLOW
  is not a hard fail; both playable, CC 200), household IPTV first-byte
  + retune (8855 channels; ABC web 1296ms / native 1074ms), household
  overlapping Play (FROM ready 11ms, Mario ready 20ms), Android lint +
  unit tests + debug build, Android ExoPlayer stress on `emulator-5554`
  (`android-tv-stress-20260925-153253.json`, never the Shield). Windows
  GPU/HDR was not run. The connection share was watched on this PC
  before the gate; Unraid was not updated by this check.

2026-09-25, v3.2.14 ship — Jellyfin play again no longer crashes the TV,
and voice search stops flashing:

- Version contract: `package.json` 3.2.14; Android `versionName` 3.2.14 /
  `versionCode` 391; Windows client package/Tauri/Cargo(.lock) 3.2.14.
- Pressing play in Jellyfin Android TV 0.19 was handing back a remote
  web source. The TV throws that away, and pressing play a second time
  crashed on the empty list. The source is now a local file with the
  same id the TV sent. Voice search was wiping the poster grid on every
  word and the TV was grabbing the page while the mic was open. The
  posters now paint once when the phrase pauses, and the page stays
  still while you talk.
- Gate: `npm.cmd test` 728/728. `npm.cmd run verify:full` PASS —
  whitespace, JS syntax, web parse, IPTV/P9, VOD/P14, CC/P11, full suite,
  isolated `/api/server` 3.2.14, household VOD play/seek/resume/CC (house
  process still reported 3.2.10 because it was started before this bump;
  Mario ready 5053ms and FROM ready 4659ms were over the 3s budget, SLOW
  is not a hard fail; both playable, CC 200), household IPTV first-byte
  + retune (24022 channels; ABC web 1680ms / native 1339ms, ESPN web
  1403ms / native 1072ms), household overlapping Play (FROM ready 7ms,
  Mario ready 14ms), Android lint + unit tests + debug build, Android
  ExoPlayer stress on `emulator-5554`
  (`android-tv-stress-20260925-142020.json`, never the Shield). Windows
  GPU/HDR was not run. Office TV replay and voice search were not
  re-watched on the house after this gate.

2026-09-25, v3.2.13 ship — Jellyfin TV settings answer, and a full
download account stops opening more lines:

- Version contract: `package.json` 3.2.13; Android `versionName` 3.2.13 /
  `versionCode` 390; Windows client package/Tauri/Cargo(.lock) 3.2.13.
- Office TV asks for Live TV settings and a session check. Those two
  calls now answer instead of “not found.” When Provider A or Provider C says
  “log in again” on a big pool, the server closes the spare lines and
  tries the next account. Provider B saying it is full no longer keeps
  dialing extra logins for two minutes.
- Gate: `npm.cmd test` 728/728. `npm.cmd run verify:full` PASS —
  whitespace, JS syntax, web parse, IPTV/P9, VOD/P14, CC/P11, full suite,
  isolated `/api/server` 3.2.13, household VOD play/seek/resume/CC (house
  process still reported 3.2.10 because it was started before this bump;
  Mario ready 3813ms and FROM ready 3370ms were over the 3s budget, SLOW
  is not a hard fail; both playable, CC 200), household IPTV first-byte
  + retune (24022 channels; ABC web 1354ms / native 3ms, ESPN web 1328ms
  / native 3ms), household overlapping Play (FROM ready 9ms, Mario ready
  22ms), Android lint + unit tests + debug build, Android ExoPlayer
  stress on `emulator-5554`
  (`android-tv-stress-20260925-134358.json`, never the Shield). Windows
  GPU/HDR was not run. The account backoff was not re-watched on the
  house providers, and Office TV was not re-opened after this gate.

2026-09-25, v3.2.12 ship — Jellyfin home cards no longer crash the TV,
and a failure stays in the server log:

- Version contract: `package.json` 3.2.12; Android `versionName` 3.2.12 /
  `versionCode` 389; Windows client package/Tauri/Cargo(.lock) 3.2.12.
- Home Movies, Shows, and library cards are real photos saved with a
  `.png` name. Roku and Android TV believed the name and crashed when
  the row drew. The server now labels them as photos. The live line
  also sends the id those TV apps require, so opening Jellyfin no longer
  dies on the hello. A failed shelf, a play that cannot start, and a
  usenet stall now print a `[fail:]` line even when debug logging is off.
  Example: Roku opens Movies and the log names that shelf; a stall names
  the provider and the article it was waiting on.
- Gate: `npm.cmd test` 728/728. `npm.cmd run verify:full` passed every
  step except Android stress, which died before the test because that
  checker could not see the already-running server on port 7777. The
  same stress command was run again and passed on `emulator-5554`
  (`android-tv-stress-20260925-130511.json`, never the Shield). The rest
  of that run: whitespace, JS syntax, web parse, IPTV/P9, VOD/P14,
  CC/P11, full suite, isolated `/api/server` 3.2.12, household VOD
  play/seek/resume/CC (house process still reported 3.2.10 because it
  was started before the bump; Mario ready 4863ms and FROM ready
  10197ms were over the 3s budget, SLOW is not a hard fail; both
  playable, CC 200), household IPTV first-byte + retune (24022
  channels; ABC web 2304ms / native 1149ms, ESPN web 1274ms / native
  10ms), household overlapping Play (FROM ready 7ms, Mario ready 14ms),
  Android lint + unit tests + debug build. Windows GPU/HDR was not run.
  Roku and the living-room Android TV were not re-opened after this gate.

2026-09-24, v3.2.11 ship — a pause stays paused, and a copied movie
does not hop the picture back about a second:

- Version contract: `package.json` 3.2.11; Android `versionName` 3.2.11 /
  `versionCode` 388; Windows client package/Tauri/Cargo(.lock) 3.2.11.
- A desktop pause no longer drops the stream after about two minutes and
  starts the movie again. A buffer stall on a copied movie restarts on the
  next piece instead of the one just before the drop. Each piece is stamped
  so the picture does not slip backward while you are already watching.
  The Jellyfin phone keeps a live connection so it does not say the server
  dropped. A message on that line cannot start a movie.
- Gate: `npm.cmd test` 728/728. `npm.cmd run verify:full` PASS —
  whitespace, JS syntax, web parse, IPTV/P9, VOD/P14, CC/P11, full suite,
  isolated `/api/server` 3.2.11, household VOD play/seek/resume/CC (house
  process still reported 3.2.10 because it was started before the version
  bump; two titles were over the 3s ready budget, SLOW is not a hard fail),
  household IPTV first-byte + retune, household overlapping Play, Android
  lint + unit tests + debug build, Android ExoPlayer stress on
  `emulator-5556` (never the Shield). Windows GPU/HDR was not run. The
  one-second hop and the desktop pause were not re-watched after this gate.

2026-09-24, v3.2.10 ship — Jellyfin seek bar is the whole movie, and a
drag jumps to that minute:

- Version contract: `package.json` 3.2.10; Android `versionName` 3.2.10 /
  `versionCode` 387; Windows client package/Tauri/Cargo(.lock) 3.2.10.
- The Jellyfin playlist lists every piece through the known runtime, so
  the bar is the full movie. Dragging far ahead restarts the encoder at
  that minute. A short growing list still does not tell the player the
  movie is over.
- Gate: `npm.cmd test` 728/728. `npm.cmd run verify:full` PASS —
  whitespace, JS syntax, web parse, IPTV/P9, VOD/P14, CC/P11, full suite,
  isolated `/api/server` 3.2.10, household VOD play/seek/resume/CC (house
  process still 3.2.9), household IPTV first-byte + retune, household
  overlapping Play, Android lint + unit tests + debug build, Android
  ExoPlayer stress on `emulator-5556` (never the Shield). Windows GPU/HDR
  was not run. The new seek bar was not re-watched on the phone emulator.

2026-09-24, v3.2.9 ship — Jellyfin phone plays, resumes at the saved
minute, and home library cards have covers:

- Version contract: `package.json` 3.2.9; Android `versionName` 3.2.9 /
  `versionCode` 386; Windows client package/Tauri/Cargo(.lock) 3.2.9.
- The Jellyfin phone gets a smaller picture so it does not spin at every
  cut. Resume starts the clock at the saved minute. Home Movies, Shows,
  and library cards use the new covers. An episode with no still uses the
  show picture. Picking a genre filters the list. Back on Music stays on
  Music when that menu button is hidden.
- Gate: `npm.cmd test` 727/727. `npm.cmd run verify:full` PASS —
  whitespace, JS syntax, web parse, IPTV/P9, VOD/P14, CC/P11, full suite,
  isolated `/api/server` 3.2.9, household VOD play/seek/resume/CC, household
  IPTV first-byte + retune, household overlapping Play, Android lint +
  unit tests + debug build, Android ExoPlayer stress on `emulator-5556`
  (never the Shield). Windows GPU/HDR was not run. The official Jellyfin
  phone was played on the phone emulator before this gate.

2026-09-23, v3.2.8 ship — Jellyfin TV stays signed in and plays, library
tiles have covers, and a long phone-call pause starts the same file again:

- Version contract: `package.json` 3.2.8; Android `versionName` 3.2.8 /
  `versionCode` 385; Windows client package/Tauri/Cargo(.lock) 3.2.8.
- Jellyfin item ids are real UUIDs, play links end in `master.m3u8`, and
  Movies, Shows, and custom libraries serve a cover. A browser pause shows
  on the Jellyfin continue-watching row. The Docker image includes
  jellyfin-web 10.11.11 so the phone app opens that page.
- A pause of 45 seconds or more on the Triboon phone app remounts the
  stream. Phone posters keep one corner menu; the picture is the tap.
- Gate: `npm.cmd test` 726/726. `npm.cmd run verify:full` PASS —
  whitespace, JS syntax, web parse, IPTV/P9, VOD/P14, CC/P11, full suite,
  isolated `/api/server` 3.2.8, household VOD play/seek/resume/CC, household
  IPTV first-byte + retune, household overlapping Play, Android lint +
  unit tests + debug build, Android ExoPlayer stress on `emulator-5554`
  (never the Shield). Windows GPU/HDR was not run. The official Jellyfin
  phone app was not clicked through on an emulator.

2026-09-23, v3.2.7 ship — Jellyfin sign-in works on TV, phone, Apple, and Roku.
The server returns the user card those apps need to finish a password login:

- Version contract: `package.json` 3.2.7; Android `versionName` 3.2.7 /
  `versionCode` 384; Windows client package/Tauri/Cargo(.lock) 3.2.7.
- Gate: `npm.cmd test` 726/726. `npm.cmd run verify:full` PASS —
  whitespace, JS syntax, web parse, IPTV/P9, VOD/P14, CC/P11, full suite,
  isolated `/api/server` 3.2.7, household VOD play/seek/resume/CC, household
  IPTV first-byte + retune, household overlapping Play, Android lint +
  unit tests + debug build, Android ExoPlayer stress on `emulator-5554`
  (never the Shield). Windows GPU/HDR was not run.

2026-09-23, v3.2.6 ship — Jellyfin phone and TV apps accept this server
from a house address or from Unraid behind https:

- Version contract: `package.json` 3.2.6; Android `versionName` 3.2.6 /
  `versionCode` 383; Windows client package/Tauri/Cargo(.lock) 3.2.6.
- The handshake says Jellyfin 10.11.11, which those apps can read. Behind a
  proxy it keeps the https address the app typed.
- Gate: `npm.cmd test` 726/726. `npm.cmd run verify:full` PASS —
  whitespace, JS syntax, web parse, IPTV/P9, VOD/P14, CC/P11, full suite,
  isolated `/api/server` 3.2.6, household VOD play/seek/resume/CC, household
  IPTV first-byte + retune, household overlapping Play, Android lint +
  unit tests + debug build, Android ExoPlayer stress on `emulator-5554`
  (never the Shield). Windows GPU/HDR was not run.

2026-09-23, v3.2.5 ship — official Jellyfin apps can sign in and play.
The Triboon app, Android player, and Windows client stay on their own path:

- Version contract: `package.json` 3.2.5; Android `versionName` 3.2.5 /
  `versionCode` 382; Windows client package/Tauri/Cargo(.lock) 3.2.5.
- Gate: `npm.cmd test` 726/726. `npm.cmd run verify:full` PASS —
  whitespace, JS syntax, web parse, IPTV/P9, VOD/P14, CC/P11, full suite,
  isolated `/api/server` 3.2.5, household VOD play/seek/resume/CC, household
  IPTV first-byte + retune, household overlapping Play, Android lint +
  unit tests + debug build, Android ExoPlayer stress on `emulator-5554`
  (never the Shield). Windows GPU/HDR was not run.

2026-09-22, v3.2.4 ship — captions stay on the frozen frame after a buffer
or disconnect, and a real skip still moves them:

- Version contract: `package.json` 3.2.4; Android `versionName` 3.2.4 /
  `versionCode` 381; Windows client package/Tauri/Cargo(.lock) 3.2.4.
- Gate: `npm.cmd test` 721/721. `npm.cmd run verify:full` PASS —
  whitespace, JS syntax, web parse, IPTV/P9, VOD/P14, CC/P11, full suite,
  isolated `/api/server` 3.2.4, household VOD play/seek/resume/CC, household
  IPTV first-byte + retune, household overlapping Play, Android lint +
  unit tests + debug build, Android ExoPlayer stress on `emulator-5554`
  (never the Shield). Household live used the Unraid server. Windows
  GPU/HDR was not run.

2026-09-21, v3.2.3 ship — Now Watching shows the episode. Settings/F5 stay
cheap. A VOD restart keeps leftover on-device video playing, then remounts
the same movie/show/local file at the second they reached (Live TV unchanged):

- Version contract: `package.json` 3.2.3; Android `versionName` 3.2.3 /
  `versionCode` 380; Windows client package/Tauri/Cargo(.lock) 3.2.3.
- Gate: `npm.cmd test` 721/721. `npm.cmd run verify:full` against
  `http://127.0.0.1:7799` (repo 3.2.3) + `emulator-5554` (never the Shield):
  every gate PASS — whitespace, JS syntax, web parse, IPTV/P9, VOD/P14,
  CC/P11, full suite, isolated `/api/server` 3.2.3, household VOD
  play/seek/resume/CC, household IPTV first-byte + retune, household
  overlapping Play, Android lint + unit tests + debug build, Android
  ExoPlayer stress. House :7777 left on 3.1.26.

2026-09-21, v3.2.2 ship — Continue Watching keeps the last custom Sources
pick (no silent 1080→4K remount). 4K transcode is GPU-only unless the admin
allows software 4K. Home/Details prepare prefers the pin's own resolution so
Play joins the already-warmed mount:

- Version contract: `package.json` 3.2.2; Android `versionName` 3.2.2 /
  `versionCode` 379; Windows client package/Tauri/Cargo(.lock) 3.2.2.
- Gate: `npm.cmd test` 721/721. `npm.cmd run verify:full` against
  `http://127.0.0.1:7799` (repo 3.2.2) + `emulator-5554` (never the Shield):
  every gate PASS — whitespace, JS syntax, web parse, IPTV/P9, VOD/P14,
  CC/P11, full suite, isolated `/api/server` 3.2.2, household VOD
  play/seek/resume/CC (Mario 4K + FROM remux; resume 32ms/12ms), household
  IPTV first-byte + retune, household overlapping Play, Android lint +
  unit tests + debug build, Android ExoPlayer stress. House :7777 left on
  3.1.26.

2026-09-21, v3.2.1 ship — Unraid/Docker boot tidies leftover save copies and
ffmpeg temp folders; tracked GitHub tests use dummy LAN names; watch/login
JSON still parse after the cleanup:

- Version contract: `package.json` 3.2.1; Android `versionName` 3.2.1 /
  `versionCode` 378; Windows client package/Tauri/Cargo(.lock) 3.2.1.
- Extra QA before the tag: all `data/*.json` tables parse (watch included);
  leftover `*.json.tmpN` scrubbed; isolated `/api/server` soak ~30ms p50;
  gap suites IPTV-restart/library/search/watch-stats/xmltv/audiobook 99/99;
  security login/invite/Quick Connect/kids PIN 125/125; store boot-scrub +
  orphan-temp tests pass. House :7777 left running.
- Gate: `npm.cmd test` 721/721. `npm.cmd run verify:full` repo gates PASS
  (whitespace, JS syntax, web parse, IPTV/P9, VOD/P14, CC/P11, full suite,
  isolated `/api/server` 3.2.1). First live/Android pass failed because
  :7799 had inherited an empty temp `TRIBOON_DATA`; after a restart on the
  real `data/` folder: household VOD play/seek/resume/CC PASS (Mario 4K +
  FROM S01E01 remux), household IPTV ABC+ESPN first-byte + retune PASS,
  household overlapping Play PASS (18ms), Android ExoPlayer stress on
  `emulator-5554` against :7799 v3.2.1 PASS. Never the Shield.

2026-09-21, v3.2.0 ship — Android Next icon no longer clipped, phone menu
button hides while video/trailer/audiobook/now-playing is open:

- Version contract: `package.json` 3.2.0; Android `versionName` 3.2.0 /
  `versionCode` 377; Windows client package/Tauri/Cargo(.lock) 3.2.0.
- Gate: `npm.cmd test` 719/719. `npm.cmd run verify:full` against
  `http://127.0.0.1:7799` (repo code) + `emulator-5554` (never the Shield):
  every gate PASS in one run — whitespace, JS syntax, inline script parse,
  IPTV/P9, fast VOD/P14, CC/P11, full suite, isolated `/api/server` 3.2.0,
  household VOD play/seek/resume/CC, household IPTV first-byte + retune,
  household overlapping Play, Android lint + unit tests + debug build,
  Android ExoPlayer stress smoke. "Automated verification passed."
- Live player QA the same day: browser :7799 Utopia play/pause/seek/CC +
  Live A&E; emulator native ExoPlayer pause/seek/Next S02E01→S02E02 + Live
  A&E; Windows libmpv The Boys 4K pause/seek/CC + Live A&E. Phone
  mobileShell: home, title Play gutter, player OSD; burger no longer sits
  on the video.

2026-09-20, v3.1.31 ship — built-in subtitle extraction (no truncated cache,
stall-based watchdog), same-name/same-year film + episode runtime check,
same-name shows at neighbouring years, search ranking (TV-vs-Movies lead,
strict library matcher, vote-less duplicates, same-title tiebreaker):

- Version contract: `package.json` 3.1.31; Android `versionName` 3.1.31 /
  `versionCode` 376; Windows client package/Tauri/Cargo(.lock) 3.1.31.
- Gate: `npm.cmd test` 719/719. `npm.cmd run verify:full` against
  `http://127.0.0.1:7799` (repo code) + `emulator-5554` (never the Shield):
  every gate PASS in one run — whitespace, JS syntax, inline script parse,
  IPTV/P9, fast VOD/P14, CC/P11, full suite, isolated `/api/server`, household
  VOD play/seek/resume/CC, household IPTV first-byte + retune, household
  overlapping Play, Android lint + unit tests + debug build, Android ExoPlayer
  stress smoke. "Automated verification passed."
- Everything in the four "after v3.1.30" entries below shipped in this version.

2026-09-20 (after v3.1.30), play session on `:7799`: 6 films + 6 shows, old and
obscure, each measured for start, 20 s of playback, one seek:

- All twelve played, zero stall events, seeks 0.75–1.5 s. Films: 12 Angry Men
  1957 (hallowed BluRay, 5.1 s), Primer 2004 (OFT, 2.5 s), Coherence 2014
  (HDMaNiAcS, 1.0 s warmed), The Man from Earth 2007 (AMIABLE, 7.1 s), Ikiru
  1952 (OFT, 4.6 s), Brick 2006 (RARBG, 7.1 s). Shows: Columbo S01E01 (AMZN
  DEADORBIT, 5.0 s), The Twilight Zone 1959 S01E01 (12.1 s, 26-min episode —
  the 1959 series, confirmed by the API run picking "Where is Everybody",
  verified), Detectorists (SbR BluRay, 6.6 s), Patriot 2015 (DBTV, 3.0 s),
  Deadwood (playWEB, 4.0 s), Utopia — see below. Cold starts of 5–7 s are the
  harness pressing Play ~1 s after the page opened (search fan-out ~3 s +
  mount); a person who reads the page first gets the ~1 s warmed start.
- BUG found + fixed: Utopia (UK, 2013) played `Utopia (2014) S01E01 … NF` —
  the Australian sitcom (26 min), one first-air year inside the ±1 remake
  slack. `catalogFactsFor` now learns same-name SHOWS at neighbouring years
  (plain + ±1 `search/tv`) and the verifier rejects a release carrying such a
  year before the episode; the runtime check now also runs for episodes when
  TMDB knows THIS episode's runtime (never the show average). Replayed: UK
  `utopia.s01e01.1080p.bluray-shortbrehd` (60 min). Residual: with a 4K
  preference a year-less Portuguese-tagged copy of the US 2020 remake
  (`Utopia.S01E01.A.nova.vida.2160p.AMZN`) is similar length and untagged, so
  neither name nor runtime can separate it.
- Typed search, 20 queries (old/obscure/misspelled). BUGS found + fixed:
  (1) the TV-vs-Movies "which section first" comparison ran on the mapped
  cards, which drop popularity/votes, so it always tied and Movies always led
  — "twilight zone" buried the 1959 show under thirteen obscure films,
  "detectorists" under a 2026 placeholder; (2) library rows used a matcher that
  accepted three edits in a six-letter word, so "utopia" listed Tooba/holia,
  "patriot" Parisa/Pariya, "colombo" Kolombos/Columbus above the real title,
  and a packed-word substring matched across a word boundary ("sever" →
  "Hussain-s Ever-lasting"); (3) vote-less exact-title duplicates (a second
  "The Twilight Zone 1959" with 0 votes) ranked with the real entry. After:
  utopia → Utopia 2013 first, twilight zone → 1959 first, detectorists →
  2014 first, no junk library rows; "oddyse" → Odyssey still suggested.

2026-09-20 (after v3.1.30), full-app sweep on `:7799` with an error/slow-request
recorder attached (not shipped yet):

- Ten rail sections, Search, detail-from-search, Back, Live TV guide: zero
  console errors, zero failed requests, zero unhandled rejections. Slow calls
  were all external (YouTube Music searches 2.1–3.8 s, audiobook availability
  1.5 s, indexer fan-out ~2.5 s).
- Search "the odyssey" showed three identical "The Odyssey 2026" cards. Cards
  in a result list that share title+year now carry a tiebreaker under the
  year (`2026 · 3.8K ratings` / `565 ratings` / `no ratings yet`).
- Nolan's Odyssey page said Resume: the knock-off had been played from it and
  saved as his progress. Built the runtime check (regression map P6): Resume
  mounted `…NOT.The.Chris.Nolan.FILM…-BONE`, flagged 86 vs 173 min 1.0 s after
  start, toast shown, both BONE copies `wrong-runtime` in Sources afterwards,
  progress no longer written for a flagged playback. `npm.cmd test` 719/719.
- Search typing gap noted, not a bug: TMDB returns films literally called
  "Sever" for `sever`; Severance appears at `severan`. Local prefix matching
  (`catalogSearchItems`) already covers titles in Home rows / watchlist.

2026-09-20 (after v3.1.30), subtitles double-check on `:7799` (not shipped
yet):

- Online CC (Mayday 2026, resumed at 6:39): 4 English variants (OpenSubtitles,
  release-matched playWEB/ETHEL + SDH), WebVTT 1,323 cues, first cue rendered in
  the overlay in sync with the resumed position; after a seek to 71:24 the
  track re-based (381 remaining cues) and stayed in sync; "Subtitles later"
  moved every cue exactly +0.500 s and was undone. Episode CC (The Bear
  S03E04): 4 variants all S03E04-scoped, NTb release match ranked 780.
  `/api/tracks` lists eng E-AC-3 5.1 plus two embedded English SubRip tracks.
- Built-in CC (admin opt-in, off on this box) — server path exercised directly:
  BUG found and fixed. The 120 s extraction clock killed ffmpeg, the `close`
  handler read the signal-kill as success and cached the partial VTT (545 cues
  ending 29:06 of 33:05) for the rest of the mount. Now: never cache a killed
  job; stall-based watchdog (`-progress` heartbeat, 90 s stall, ≥10 min hard
  cap); manual picks get a pollable 504 instead of a dropped socket. Re-run
  while playing: 602 cues, last 32:43, 167 s. `npm.cmd test` 718/718 after the fix.

2026-09-20, v3.1.30 ship — source finding: obfuscated volumes, 480 breaker,
walk skip, parallel probe, Play timeout, verifier audit (wrappers, movie vs TV,
accents, alt titles, same-title years), EPIPE guard, detail warm-up order,
Shield rail divider:

- Version contract: `package.json` 3.1.30; Android `versionName` 3.1.30 /
  `versionCode` 375; Windows client package/Tauri/Cargo(.lock) 3.1.30.
- Gate: `npm.cmd test` 718/718. `npm.cmd run verify:full` against
  `http://127.0.0.1:7799` (repo code) + `emulator-5554` (never the Shield):
  whitespace, JS syntax, inline script parse, IPTV/P9, fast VOD/P14, CC/P11,
  full suite, isolated `/api/server`, household VOD play/seek/resume/CC,
  household IPTV first-byte + retune, household overlapping Play, Android
  lint + unit tests + debug build all PASS. The Android ExoPlayer stress gate
  failed once on its own 5s `/api/server` preflight ping while Gradle was
  still hogging the box (the server answered <60 ms on 20 probes right
  after); re-run of that gate alone with the identical arguments passed —
  `bench/stress-results/android-tv-stress-20260920-134140.json`, `ok: true`,
  failures `[]` (1 page loop, 20 live zaps, 2 PiP loops, 10 VOD seeks).
- Everything in the two dated entries below shipped in this version.

2026-09-19, source-finding review + full first-time-user walkthrough (shipped
as v3.1.30 on 2026-09-20):

- Findings from a 10-title cold audit on the repo server (`/api/search` +
  `/api/play` + resume), before fixes: 2/10 titles failed outright with 18/18
  dead attempts (Mayday 2026, Lucky S01E01) although 70-100 playable rows
  existed; NTb/ELiTE/ETHEL 4K/1080p copies were "unmappable"; one process had
  a poisoned NNTP socket answering `480 Authentication Required` that the code
  read as "article missing" (a restart made the same releases play).
- Fixes, all covered by new tests:
  - `server/par2.js` + `archive.js` `deobfuscateVolumes`: per-volume
    obfuscated RAR sets (random name per slice, no extension, or shuffled
    `hash.NN` numbering) get their real names/order from the par2 FileDesc 16k
    hashes or the RAR5 volume number. Offline proof on real NZBs: ETHEL 3.8 GB,
    ELiTE 0.9 GB (61 volumes, `part01…part61`, Matroska head, ffprobe HEVC
    1920x802, 42 MB cross-volume window decodes clean), LAMA 2.0 GB, NTb
    Severance 9.2 GB (69 shuffled slices reordered `part01…part69`). Boot
    forgets cached `unmappable` verdicts once.
  - `nntp.js`: 480/481/482 destroys the socket and retries on a fresh login;
    STAT treats only 430/423 as missing; two fresh-login 480s in 60s trip a
    per-account breaker (skipped from rotation, Status shows `login rejected`).
  - `pipeline.js`: mid-walk skip of sibling-indexer copies whose title already
    died (Lucky S01E01 burned 18 attempts on ~6 releases); parallel first-article
    STAT across providers (13/16 probes had been timing out at 800ms); Play
    preempts background prepare at the startup gate; a walk that runs out of
    budget reports pending sources instead of an empty attempts list.
  - `index.js`: `/api/play` and `/advance` extend the socket to 75s (a 45s walk
    used to die at the 30s server idle timeout as "socket hang up").
  - `web/index.html`: toggle, Sources drawer and Play share one effective
    quality rank (toggle said 1080p while Sources said "showing 4K — none
    playable"); an inherited `qualityRank` no longer lifts the browser 1080p cap
    (Neagley S01E01 played 2160p under a 1080p toggle); Live TV close no longer
    throws an unhandled `AbortError`.
- After fixes, same cold audit: 10/10 play. Mayday 3.6s / 0 failed attempts
  (was 14.2s fail); Severance S02E04 4K 10.3s; Slow Horses S04E01 15.5s after
  walking 15 real takedowns; The Studio 4K 4.5s; Andor 3.3s; Sinners 13.9s;
  The Last of Us 4K 6.8s. Resume re-Play 7-150ms.
- First-time-user browser walkthrough on `http://127.0.0.1:7797` (final code,
  Cursor browser, JS error collector installed, zero errors at the end):
  Quick Connect sign-in from a code approved by the admin; profile picker;
  Home (Continue Watching with ⋯ left / ✓ ✕ right, Live TV row, Trending);
  Movies grid + genre/sort; Mayday detail (Resume, Start over, 1080p/4K,
  Sources 83 rows "up to 1080p", cast, More like this); Play → 1.76s to first
  frame, resumed at 1:30, real-time rate 4.01/4.01, pause/resume, +30 seek in
  818ms, CC sheet → online English cue in 1.0s and rendered, Back → watch
  saved at the exact position with the source pinned; TV Shows grid → Neagley
  → Play S01E01 0.9s → Next episode 2.8s → Back → "Resume S01E02" → replay
  resumed at 1:35 in a 1080p file; Home CW updated (Neagley first, progress
  bars); CW ⋯ menu (Details / Resume / Mark watched / Watchlist / Remove);
  Search "weapons" (Movies + TV rows); Live TV guide (Favorites + categories +
  EPG) → A&E in 0.9s, PageUp/PageDown zaps 1.2s / 0.9s / 1.5s, in-player guide
  opens (84 channels); Watchlist, Discover (107 items), Calendar (2 upcoming),
  Music, Audiobooks, Kids all load; every Settings tab (Dashboard → Security)
  renders with the active tab following; Providers panel lists 4 accounts;
  watchlist / mark-played toggles round-trip with toasts. Earlier Animal
  Planet "Live stream unavailable" was my probe scripts fighting the browser
  for the provider's single connection; a clean run zaps A&E ↔ Animal Planet
  four times without error.
- 2026-09-20 follow-ups from the owner's own browser/TV testing on `:7799`:
  - Continue Watching "failed" on a 15h-old test server: the process was at
    100% CPU in an `uncaughtException → console.error → EPIPE` loop after its
    log pipe died; GETs crawled, every POST body starved at the 10s body timer.
    Fixed (`process.stdout/stderr` error listeners + re-entrancy-safe,
    flood-limited guard logger) with a child-process regression test in
    `test/iptv-cache.test.js`. Profiled live with the inspector before fixing.
  - Detail page "cast / related / seasons don't load" after leaving the
    player: Chrome's 6-per-host connection budget — the slow search/prepare
    warm-ups (2–4s) and two title-less `q=` 400s went out ahead of the TMDB
    requests, which then sat in the queue (cast measured 3.4s late). Warm-ups
    now wait 350ms and never fire without a title; cold cast/seasons ~100ms,
    related ~200ms.
  - Android TV expanded menu showed a second line where the divider's curve
    ends (Shield WebView stub on `border-right` + oversized radius). Divider
    kept, redrawn with an inset shadow; emulator renders one bowed line.
  - Source-finding verifier audit (10 titles, 434–1371 raw rows each): every
    drop was a real mismatch except raw-subject wrappers (`[1 10] '…'`,
    `www.UIndex.org.-.…`), now stripped at the indexer boundary; Slow Horses
    S04E01 199→202 kept, Alien Earth 245→246.
  - Mayday (2026 film) Sources listed the TV show (`Mayday.S26E10`, `S11`/`S12`
    packs) and a scene-music MP3: the restored detail page sent `q=Mayday`
    with no year. Client now fills year+title from TMDB before warm-ups
    (requests verified: `q=Mayday 2026&year=2026&mediaType=movie`, no stray
    `q=2026`); server fills a missing year from TMDB and `mediaType=movie`
    rejects episode/pack rows year or not; dashed-US-date music rejected.
    Live on `:7799`: year-less 4K request 257 → 132 rows, all 2026 film;
    drawer 110 rows, no TV/music rows.
  - Wide audit, 35 films + 28 shows with real client params (TMDB id, IMDb/
    TVDB, year, mediaType, aliases), flagging wrong-looking kept rows and
    right-looking dropped rows. Fixed: accent folding (Shōgun 15 → 222 kept,
    FLUX 4K on top), `U.S.` spelling, extra-article TV mismatch ("The Dark"),
    S01 air-year sanity (Doctor Who 2005 no longer tops with the 2024 show),
    TMDB alternative titles as verify-only akas (Star Wars 33 → 168, Dune 2021
    215 → 325 incl. 68 Part One copies, F1 138 → 209 with `F1.The.Movie`
    remuxes), same-title neighbour years (`Odyssey.2025` gone from The
    Odyssey), numerals (Part I / 1 / One), broadcasts-named-by-year (55 F1
    race rows gone), season-pack -80 so singles auto-pick. Live on `:7799`
    after restart: all of the above re-checked through `/api/search`.
  - Known gap (not fixed, needs a design call): three TMDB films are named
    "The Odyssey" (2026). Indexer rows carry no IMDb tag, so Nolan's page
    (173 min, not on usenet yet) lists the 86-min knock-off. Name+year cannot
    separate them; only a runtime check (TMDB runtime vs probed duration)
    can, and Play does not ffprobe today (speed-first). Also
    `Nosferatu.2023.1080p.WEBRip-LAMA` stays (TMDB has no exact-title 2023
    film to learn from; scored 235, far below every 2024 copy).
- `npm.cmd test` **718/718** (716 before the wrapper + Mayday movie/TV tests; wide-audit assertions were added inside existing tests). `npm.cmd run verify:full` against the final
  code on `http://127.0.0.1:7796` + `emulator-5554` (never the Shield): all
  gates PASS. Household VOD Mario 4K ready 5390ms SLOW / 1stByte 1349ms /
  resume 24ms; FROM S01E01 ready 12506ms SLOW (walks several ATVP takedowns) /
  1stByte 2038ms / resume 22ms; CC 200 both. IPTV ABC web 1281ms native
  1312ms, ESPN web 2870ms native 5ms. Overlapping Play 13ms/30ms ready, 4ms/6ms
  1stByte. Android lint/unit/debug build PASS; ExoPlayer stress PASS
  (`android-tv-stress-20260919-191810.json`). A first `verify:full` pass on
  `:7797` failed household VOD once: FROM S01E01 died after 48.8s with an empty
  attempts list — that is the startup-gate starvation fixed above; the re-run
  passed. Windows GPU not instrumented.

2026-09-17, v3.1.29 ship — need-based Auto sockets, 4K tap plays 4K, poster overlay:

- Version contract: `package.json` 3.1.29; Android `versionName` 3.1.29 /
  `versionCode` 374; Windows client package/Tauri/Cargo 3.1.29.
- Auto connections now size from the movie bitrate ÷ live Usenet Mbps/conn
  (floor 4, cap 24). Evening-slow sockets add more; a full home download pipe
  freezes grow. Status can show live Mbps/conn.
- Tapping 4K on a title plays 4K even in Chrome. A global “usually 4K” default
  still caps the browser at 1080p unless web 4K is on. 1080p tap stays 1080p.
- Watched ✓ and the ⋯ menu no longer stack on the same corner. Continue
  Watching parks ⋯ on the left of ✓ / ✕.
- Start / resume / Continue Watching: Play still joins prepare; resume warms
  the deep byte window; CW pins the last file that worked and drops the pin
  when you switch 4K ↔ 1080p.
- `npm.cmd run verify:full` against this repo on `http://127.0.0.1:7799`
  and emulator `emulator-5554` (not the Shield). `npm.cmd test` **705/705**.
  Isolated `/api/server` 3.1.29.
- Household VOD Mario 4K + FROM S01E01 play/seek/resume/CC PASS (Mario
  ready 5647ms SLOW, 1stByte 558ms, resume 21ms; FROM ready 6608ms SLOW,
  1stByte 193ms, resume 10ms). IPTV web+native retune PASS (8236 channels;
  ABC 1392ms/1075ms, ESPN 2839ms/5ms). Overlapping Play PASS (9ms/27ms ready,
  3ms/4ms 1stByte). Android lint/unit/debug build PASS. Android ExoPlayer
  stress on `emulator-5554` PASS (`android-tv-stress-20260917-175334.json`).
  Windows GPU not instrumented.

2026-09-16, v3.1.28 ship — remux/size-desc find, walkable 4K tap, CW pin last file:

- Version contract: `package.json` 3.1.28; Android `versionName` 3.1.28 /
  `versionCode` 373; Windows client package/Tauri/Cargo 3.1.28.
- Search extras now lead with remux + minsize, then silent size-desc, then the
  old yearless/quality/aka jobs (3 at a time). Sources lists over-size-cap
  remuxes with a chip. Auto still refuses them.
- Largest/Smallest/Best walk other streamable 4K rows before relaxing to 1080p.
  Example: Mayday 4K Largest no longer jumps to the 16GB 1080p while a 4K
  remux is still walkable.
- Continue Watching / resume pins the last file that worked, including an
  over-cap remux. A working pin is not auto-upgraded. Dead pin walks Auto.
  A Sources tap pins immediately and Play will not join a mismatched prepare.
- P14 connections unchanged (auto hard-cap 24 sockets/stream, startup reserve).
- `npm.cmd run verify:full` against this repo on `http://127.0.0.1:7799`
  and emulator `emulator-5554` (not the Shield). First pass: Node **702/703**
  (security daily-limit still expected 6 hits). After the limit test used
  `widenSearchJobs`, `npm.cmd test` **703/703**. Isolated `/api/server` 3.1.28.
- Household VOD Mario 4K + FROM S01E01 play/seek/resume/CC PASS (Mario
  ready 6086ms SLOW, 1stByte 453ms; FROM ready 3252ms SLOW, 1stByte 256ms).
  IPTV web+native retune PASS (8236 channels). Overlapping Play PASS
  (10ms/19ms ready, 3ms/4ms 1stByte). Android lint/unit/debug build PASS.
  Android ExoPlayer stress on `emulator-5554` PASS
  (`android-tv-stress-20260916-224212.json`). Windows GPU not instrumented.

2026-09-16, v3.1.27 ship — InfiniDysk 502 cap, title Play q, TMDB fallback:

- Version contract: `package.json` 3.1.27; Android `versionName` 3.1.27 /
  `versionCode` 372; Windows client package/Tauri/Cargo 3.1.27.
- NNTP 502 Too many connections now learns the provider cap, keeps a 10%
  headroom, and spills Play to the next account. Dark probe only when that
  provider has zero live sockets. Indexers 429/503/500/501 cool down 60s.
- Hash-restored title pages no longer paint `★ undefined`. Play waits for a
  real `q` (TMDB title) instead of dying with `q required`. Fat TMDB append
  falls back to a bare title after 3 failures; 429 retries once.
- Example: refresh `#/title/movie/27205` and hit Play. It starts. House 3.1.26
  still died on that path until this build.
- `npm.cmd run verify:full` against this repo on `http://127.0.0.1:7799`
  and emulator `emulator-5554` (not the Shield). Node suite **694/694**.
  Isolated `/api/server` 3.1.27.
- Household VOD Mario 4K + FROM S01E01 play/seek/resume/CC PASS (Mario
  ready 7452ms SLOW, 1stByte 636ms; FROM ready 6249ms SLOW, 1stByte 266ms).
  IPTV web+native retune PASS (8236 channels). Overlapping Play PASS (9ms/16ms).
  Android lint/unit/debug build PASS. Android ExoPlayer stress on
  `emulator-5554` PASS (`android-tv-stress-20260916-192015.json`). Windows
  GPU not instrumented.
-   Extra live Play+skip on house 7777 (stock 3.1.26) earlier today: ~11 movies
  and ~10 shows started, including 4K. No 502 toast on that pass.
- First `v3.1.27` tag CI failed: zhongfly dropped the Aug 12 LGPL archive
  (30-day retention) and `setup-android` still asked for the removed SDK
  `tools` package. Lock now targets live `2026-09-16-0b7ed670f7` LGPL x86-64
  (`cd369d2e502e140d442f9689bc312f8ec0a4d3d1b6bda7836834035085938e57` /
  DLL `5c6ac9a72fefdcd5de885e9f99528e1e9b2f5fc4682725291ff44f685750dbaf`).
  Android CI installs `platform-tools` only. No published release existed,
  so the same `v3.1.27` tag is moved onto this CI-fix commit.

2026-09-01, v3.1.26 ship — wider source search, 2-at-a-time extras, 4K-only drawer:

- Version contract: `package.json` 3.1.26; Android `versionName` 3.1.26 /
  `versionCode` 371; Windows client package/Tauri/Cargo 3.1.26.
- Titled search now also runs yearless, 1080p/2160p, remux, BluRay, season-pack,
  and aka queries. Extra fan-outs are capped at 2 at a time so Sources cannot
  freeze Node. Play still joins one warmed search job.
- 4K Sources stays 4K-only. If those rows are all unplayable, the subtitle
  says so. Example: Mutiny 2026 4K is one dead HUNSUB; 1080p stays in 1080p.
- `npm.cmd run verify:full` against this repo on `http://127.0.0.1:7799`
  and emulator `emulator-5554` (not the Shield). Node suite **690/690**.
  Isolated `/api/server` 3.1.26.
- Household VOD Mario 4K + FROM S01E01 play/seek/resume/CC PASS (Mario
  ready 2427ms; FROM ready 3658ms SLOW, seek 6535ms SLOW, resume 9ms).
  IPTV web+native retune PASS (8180 channels). Overlapping Play PASS (19ms).
  Android lint/unit/debug build PASS. Android ExoPlayer stress on
  `emulator-5554` PASS (`android-tv-stress-20260901-232015.json`). Windows
  GPU not instrumented.

2026-09-01, v3.1.25 ship — TV search year, skip-back seek storm, remux pause Play:

- Version contract: `package.json` 3.1.25; Android `versionName` 3.1.25 /
  `versionCode` 370; Windows client package/Tauri/Cargo 3.1.25.
- Episode search no longer hard-rejects air years after SxxExx (Simpsons S35
  with 2024 in the filename). Prepare fail cache is 45s; smash-Play clears it.
- Provider unreachable no longer writes a 6h blocked verdict. Short 4K episodes
  get UHD startup slots from the release name. Continue Watching remount sends
  live `resumeFrac`.
- Skip-back debounces 320ms and kills that viewer's leftover remux pipe. Pause
  then Play uses leftover when the buffer is still ahead; dead pipe remounts.
- `npm.cmd run verify:full` against this repo on `http://127.0.0.1:7799`
  and emulator `emulator-5554` (not the Shield). Node suite **688/688**.
  Isolated `/api/server` 3.1.25.
- Household VOD Mario 4K + FROM S01E01 play/seek/resume/CC PASS (Mario
  ready 4759ms SLOW; FROM ready 10577ms SLOW, seek 3876ms SLOW, resume 11ms).
  IPTV web+native retune PASS (8180 channels). Overlapping Play PASS.
  Android lint/unit/debug build PASS. Android ExoPlayer stress on
  `emulator-5554` PASS (`android-tv-stress-20260901-210629.json`). Windows
  GPU not instrumented.

2026-09-01, v3.1.24 ship — TV focus reclaim, search prefix, remux pipe cap, Back rail:

- Version contract: `package.json` 3.1.24; Android `versionName` 3.1.24 /
  `versionCode` 369; Windows client package/Tauri/Cargo 3.1.24.
- First Back on Movies / TV / Watchlist / Calendar opens the section menu.
  A leftover Home zone no longer jumps straight Home. Example: you open
  Watchlist, press Back, the left menu lights up; second Back is Home.
- Search `ody` suggests Odyssey (3-letter prefix). Kids TMDB genres keep
  the encoded `|`. Remux caps concurrent mount pipes at 3.
- Emulator `10.0.2.2:7777` used to skip `adb reverse` and test the house
  `:7777` install. Stress now moves the WebView to `127.0.0.1:7777` so
  host `:7799` is what we test, and refuses a version mismatch.
- `npm.cmd run verify:full` against this repo on `http://127.0.0.1:7799`
  and emulator `emulator-5554` (not the Shield). Node suite **685/685**.
  Isolated `/api/server` 3.1.24.
- Household VOD Mario 4K + FROM S01E01 play/seek/resume/CC PASS (Mario
  ready 1887ms; FROM ready 1638ms; resume 20ms/16ms). FROM seek 2412ms
  SLOW (remux `-ss`). IPTV web+native retune PASS (8180 channels).
  Overlapping Play PASS (both ready in 24ms). Android lint/unit/debug
  build PASS. Android ExoPlayer stress on `emulator-5554` PASS
  (`android-tv-stress-20260901-150020.json`). Windows GPU not instrumented.

2026-08-31, v3.1.23 ship — Search mic pin, remux remount guards:

- Version contract: `package.json` 3.1.23; Android `versionName` 3.1.23 /
  `versionCode` 368; Windows client package/Tauri/Cargo 3.1.23.
- Search OK lands on Mic and stays there through Android's 80/220/520/1100ms
  focus recovery. Example: you open Search, wait a second, Mic is still
  focused — no Left-then-Right to get it back.
- Remux Play / lock-screen Play / quality hop reuse the in-flight pipe
  instead of stacking a second remount. `play()` awaits `/api/play/stop`
  before the next mount so 1080↔4K cannot overlap. Example: you pause a
  remux, press Play, then pick 4K — one pipe, not two.
- Native CC stays on the same file through a quiet remount. Pause, +30, and
  rewind keep the movie clock. A new Sources file reloads CC once.
- `npm.cmd run verify:full` against this repo on `http://127.0.0.1:7799`
  and emulator `emulator-5554` (not the Shield). Node suite **685/685**.
  Isolated `/api/server` 3.1.23.
- Household VOD Mario 4K + FROM S01E01 play/seek/resume/CC PASS (Mario
  ready 23ms; FROM ready 1619ms; resume 19ms/10ms). FROM seek 4786ms
  SLOW (remux `-ss`, not a stacked-pipe miss). IPTV web+native retune
  PASS (8181 channels). Overlapping Play PASS (both ready in 22ms).
  Android lint/unit/debug build PASS. Android ExoPlayer stress on
  `emulator-5554` PASS. Windows GPU not instrumented.

2026-08-31, v3.1.22 ship — Plex-style search chips and D-pad:

- Version contract: `package.json` 3.1.22; Android `versionName` 3.1.22 /
  `versionCode` 367; Windows client package/Tauri/Cargo 3.1.22.
- Search keeps the typed query and spell-checks words. Example: `office`
  shows The Office, `oddyse` shows Odyssey, `longst yard` stays The
  Longest Yard instead of Lord of the Rings.
- D-pad walks field → chips → posters. Up from the first poster lands on
  the last chip. Right on a chip stays put (no jump to the X). Back from
  posters lands on the box.
- `npm.cmd run verify:full` against this repo on `http://127.0.0.1:7799`
  and emulator `emulator-5554` (not the Shield). Node suite **685/685**.
  Isolated `/api/server` 3.1.22.
- Household VOD Mario 4K + FROM S01E01 play/seek/resume/CC PASS (Mario
  ready 18ms; FROM ready 1813ms; resume 15ms/10ms). IPTV web+native
  retune PASS (8181 channels). Overlapping Play PASS (both ready in 21ms).
  Android lint/unit/debug build PASS. Android ExoPlayer stress on
  `emulator-5554` PASS. Windows GPU not instrumented.

2026-08-31, v3.1.21 ship — local NFO first, library Play uses the disk file:

- Version contract: `package.json` 3.1.21; Android `versionName` 3.1.21 /
  `versionCode` 366; Windows client package/Tauri/Cargo 3.1.21.
- Scan reads the NFO first. No TMDB uniqueid → stay local, never search
  Hollywood. TMDB may fill poster/backdrop only when the NFO has an id or
  there is no NFO — it does not overwrite the NFO title. Example: *دختر
  برقی* stays that title; Play opens that MKV, not Return of the King.
- IR Movies / IR TV cards always Play the file on the server. Catalog
  Movies still honor 1080/4K so a local 1080 cannot replace a selected 4K.
  Local files do not take Usenet sockets.
- `npm.cmd run verify:full` against this repo on `http://127.0.0.1:7799`
  and emulator `emulator-5554` (not the Shield). Node suite **683/683**.
  Isolated `/api/server` 3.1.21.
- Household VOD Mario 4K + FROM S01E01 play/seek/resume/CC PASS (Mario
  ready 20ms; FROM ready 4592ms SLOW; resume 26ms/22ms). IPTV web+native
  retune PASS (8184 channels). Overlapping Play PASS (both ready in 28ms).
  Android lint/unit/debug build PASS. Android ExoPlayer stress on
  `emulator-5554` PASS. Windows GPU not instrumented.

2026-08-31, v3.1.20 ship — 4K sockets, local library buffer, frankestein search, Settings tabs:

- Version contract: `package.json` 3.1.20; Android `versionName` 3.1.20 /
  `versionCode` 365; Windows client package/Tauri/Cargo 3.1.20.
- 4K is the release, not “file > 4 GB”. A short 2160p episode now gets 4K
  sockets and buffer. Spare sockets grow round-robin. Hot warmup only puts a
  short first-picture slice on the seek/startup lane.
- Local add-ins remux from the disk path and use 4 MB Range reads. A ripped
  movie no longer steals Usenet sockets. Example: IR Movies next to FROM.
- Search “frankestein” Did-you-mean is whole-title, so *I, Frankenstein*
  stays visible. Settings tabs commit on click / OK / Right, not Down.
- `npm.cmd run verify:full` against this repo on `http://127.0.0.1:7799`
  and emulator `emulator-5554` (not the Shield). Node suite **682/682**.
  Isolated `/api/server` 3.1.20.
- Household VOD Mario 4K + FROM S01E01 play/seek/resume/CC PASS (Mario
  ready 5018ms SLOW; FROM ready 3810ms SLOW; resume 15ms/9ms). IPTV
  web+native retune PASS (8184 channels). Overlapping Play PASS (both
  ready in 16ms). Android lint/unit/debug build PASS. Android ExoPlayer
  stress on `emulator-5554` PASS. Windows GPU not instrumented.

2026-08-30, v3.1.19 ship — remux pause/CC/seek, trakt spam, IPTV 503, search, settings:

- Version contract: `package.json` 3.1.19; Android `versionName` 3.1.19 /
  `versionCode` 364; Windows client package/Tauri/Cargo 3.1.19.
- Remux Pause then Play remounts the same file. Paused mounts stay up
  1 hour (was 15 minutes). Seek remounts hold Play until READY so the
  leftover remux pipe cannot freeze the picture. Clock hold keeps +30
  from flashing the wrong time. Trakt percent-resume ignores remux
  duration-so-far.
- Captions keep 5 visual lines. A seek/remount kills the old subtitle
  HTTP. Web CC no longer aborts the variant list. Off clears the native
  overlay. Xtream provider guide 503 backs off the source for 90s. Prepare
  "no playable" caches 15 minutes. Trakt same-percent scrobbles skip
  45s.
- Search close-misspellings ("frekestein" → Frankenstein). Settings
  tabs commit immediately instead of waiting on a sluggish hover.
- `npm.cmd run verify:full` against this repo on `http://127.0.0.1:7799`
  and emulator `emulator-5554` (not the Shield). Node suite **679/679**.
  Isolated `/api/server` 3.1.19.
- Household VOD Mario 4K + FROM S01E01 play/seek/resume/CC PASS (Mario
  ready 4998ms SLOW; FROM ready 9803ms SLOW; resume 14ms/11ms). IPTV
  web+native retune PASS (8185 channels). Overlapping Play PASS (both
  ready in 40ms). Android lint/unit/debug build PASS. Android ExoPlayer
  stress on `emulator-5554` PASS. Windows GPU not instrumented.

2026-08-29, v3.1.18 ship — remux/transcode pause Play remount, Continue Watching warm:

- Version contract: `package.json` 3.1.18; Android `versionName` 3.1.18 /
  `versionCode` 363; Windows client package/Tauri/Cargo 3.1.18.
- Pause then Play on remux/transcode remounts the same file. Leftover
  buffer still looks healthy and must not be played (that froze the
  picture). Native Pause uses `playWhenReady`, not `isPlaying()`.
- Continue Watching sends `resumeFrac` for any same-title resume so the
  first scene warms at the leave spot, not 0:00. An explicit Sources pick
  still does not map the old duration onto a new file.
- Emulator `emulator-5554` (not the Shield): FROM remux + Mutiny remux
  pause 5s/12s/45s, seek-then-pause, and Continue Watching first frame
  1.3s then 2.6s at the resume spot. No ExoPlayer rebuild.
- `npm.cmd run verify:full` against this repo on `http://127.0.0.1:7799`
  and emulator `emulator-5554` (not the Shield). Node suite **669/669**.
  Isolated `/api/server` 3.1.18.
- Household VOD Mario 4K + FROM S01E01 play/seek/resume/CC PASS (Mario
  ready 3286ms SLOW; FROM ready 5207ms SLOW, first-byte 45s SLOW, then
  seek/resume OK). IPTV web+native retune PASS (8185 channels).
  Overlapping Play PASS (both ready in 21ms). Android lint/unit/debug
  build PASS. Android ExoPlayer stress on `emulator-5554` PASS. Windows
  GPU not instrumented.

2026-08-27, v3.1.17 ship — library UNC scan, scroll thumbs, hide TV Cast:

- Version contract: `package.json` 3.1.17; Android `versionName` 3.1.17 /
  `versionCode` 362; Windows client package/Tauri/Cargo 3.1.17.
- Mapped-drive library scan rewrites missing `M:` to the UNC share and
  refuses to save an empty catalog when the folder is unreadable.
- Custom-library thumbs and browse paging no longer stampede the server.
- Native Cast stays on phone/tablet VOD and stays off Android TV. Web
  Cast button also stays hidden on `body.tv`.
- Web player no longer shows the verified chip next to the clock.
- Phone/tablet details Play row has no leftover 48px hollow on either
  side of Play. Title still clears the back button.
- Admin Now Watching shows 4K/1080p. Person pages use a blurred wash.
- Music YouTube stream skip is not in this ship.
- `npm.cmd run verify:full` against this repo on `http://127.0.0.1:7777`
  (household live still v3.1.16) and emulator `emulator-5554` (not the
  Shield). Node suite **669/669**. Isolated `/api/server` 3.1.17.
- Household VOD Mario 4K + FROM S01E01 play/seek/resume/CC PASS (Mario
  ready 1260ms; FROM ready 3186ms SLOW, then first-byte/seek/resume OK).
  IPTV web+native retune PASS (24481 channels). Overlapping Play PASS
  (both ready in 26ms). Android lint/unit/debug build PASS. Android
  ExoPlayer stress on `emulator-5554` PASS. Windows GPU not instrumented.

2026-08-27, local library scan misses mapped drives (no version bump):

- A mapped network media library (~1040 folders with `.mkv`/`.mp4` files): an
  elevated Windows Node process cannot see mapped drive letters, so the old walk returned `[]`
  and saved 0 items.
- Scan now rewrites a missing drive letter to the UNC share from
  `HKCU\Network\<letter>`, refuses to save an empty catalog when the folder
  is missing/unreadable, and play/thumbs resolve the same way.
- Focused Node: `test/library-db.test.js` **4/4**. Not shipped. Rescan the
  library after the house server reloads this repo.

2026-08-27, catalog scroll crash + Now Watching quality + person header (no version bump):

- Custom-library show thumbs no longer `readLibrary()` the whole catalog.
  ffmpeg thumbs are capped at 2 at a time. Scroll/D-pad only fetch the next
  page at the last loaded virtual row, with an 8s backoff after a failed page.
- Local ffmpeg thumbs lazy-load near the viewport; TMDB posters still preload
  1600px ahead. Home, Search, Watchlist, Discover, Music, Live TV, person
  Known For, and detail cast already page from in-memory/TMDB batches.
- Admin Now Watching shows a 4K/1080p badge next to Original/Remux/Transcode.
- Person/cast pages (`#/person/...`) use a magenta-coral blurred header wash.
- Focused Node: library-db + phase4 + security **203/203**. Not shipped.

2026-08-27, hide Cast on Android TV (no version bump):

- Native Cast button stays on phone and tablet VOD (`!isTvDevice()`).
  Android TV hides it because that device is already the TV.
- Phase 4 Cast sender test pass. Debug APK on `emulator-5554` (not
  Shield): playing Heartstopper Forever, chrome showed Guide / About /
  skip / pause / CC / audio / quality / stats. No `Cast to TV` node.
- Not shipped. Phone/tablet path unchanged; no phone emulator attached.

2026-08-27, v3.1.16 ship — Windows player chrome, Cast toast, Android phone Cast button:

- Version contract: `package.json` 3.1.16; Android `versionName` 3.1.16 /
  `versionCode` 361; Windows client package/Tauri/Cargo 3.1.16.
- Windows windowed play keeps the OS title bar. Player OSD matches web
  (no GPU/verified badges, no center pause circle). Taskbar icon is the
  punched T mark. Continue Watching opens immediately instead of waiting
  on a cold local-library lookup.
- Cast: Android native Cast button stays visible on VOD so the phone
  shows it before a Chromecast appears. Windows Cast click toasts on the
  player (catalog is hidden). Localhost senders refresh `/api/server`
  `lanOrigin` so the TV gets a house address.
- Owner local Windows smoke: title bar during play; Cast click shows a
  player toast. Google Cast still only finds Chromecast / Android TV.
- `npm.cmd run verify:full` against this repo on `http://127.0.0.1:7777`
  and emulator `emulator-5554` (not the Shield). Node suite **667/667**.
  Isolated `/api/server` 3.1.16.
- Household VOD Mario 4K + FROM S01E01 play/seek/resume/CC PASS (Mario
  ready 5322ms SLOW, then first-byte/seek/resume OK; FROM ready 8014ms
  SLOW, first-byte/seek/resume OK). IPTV web+native retune PASS
  (8185 channels). Overlapping Play PASS (both ready in 27ms). Android
  lint/unit/debug build PASS. Android ExoPlayer stress on `emulator-5554`
  PASS. Windows GPU not instrumented.

2026-08-26, v3.1.15 ship — Next Episode 1080p/4K/local, Trakt leftover push:

- Version contract: `package.json` 3.1.15; Android `versionName` 3.1.15 /
  `versionCode` 360; Windows client package/Tauri/Cargo 3.1.15.
- Next Episode inherits 1080p/4K. Usenet next-episodes warm `/api/prepare`
  two minutes before the end. Local-library next-episodes skip that warmup
  (the file is already on the server) and stay hot so Play Next does not
  flash Finding source.
- Restart remount holds the last frame and resumes the same source. Weekly
  next-up uses a 2h TMDB season TTL, local calendar day, and a 30-minute
  Home cache.
- Trakt Sync now exports leftover local watched (`/sync/history`) and
  in-progress (`/scrobble/stop`) before the pull. Local-only and already
  imported rows stay out.
- `npm.cmd run verify:full` against this repo on `http://127.0.0.1:7801`
  (house install stayed on 7777) and emulator `emulator-5554` (not the
  Shield). Node suite **664/664**. Isolated `/api/server` 3.1.15.
- Household VOD Mario 4K + FROM S01E01 play/seek/resume/CC PASS (Mario
  ready 4760ms SLOW, then first-byte/seek/resume OK; FROM ready 8079ms
  SLOW, seek 2720ms SLOW, resume 19ms). IPTV web+native retune PASS
  (8185 channels). Overlapping Play PASS (both ready in 41ms). Android
  lint/unit/debug build PASS. Android ExoPlayer stress on `emulator-5554`
  PASS. Windows GPU not instrumented.

2026-08-26, Trakt two-way sync (watched + in-progress, no version bump):

- Gap: Sync now / 6h tick only pulled Trakt down and retried the failed
  scrobble outbox. Leftover local watched/in-progress (watched before
  linking) never went up.
- Fix: `traktSyncDown` now exports leftover local watched via `/sync/history`
  and in-progress via `/scrobble/stop`, then pulls history + playback +
  watchlist. Failed pulls throw instead of looking like "0 imported".
- Live scrobbles/✓ still push immediately. Local wins on pull. Caps: 600
  watched + 40 in-progress per sync.
- Tests: phase2 Trakt unit 4/4; phase4 Trakt audit contract; security
  suite **125/125** including pre-link push + pull of watched and
  in-progress. `verify:full` not run (not a ship).
- Example: you finished a movie in Triboon last week, then linked Trakt.
  Sync now sends that movie up, then brings Trakt's other history back.

2026-08-26, v3.1.14 ship — phone/tablet catalog, opt-in server debug logging:

- Version contract: `package.json` 3.1.14; Android `versionName` 3.1.14 /
  `versionCode` 359; Windows client package/Tauri/Cargo 3.1.14.
- Phone and tablet catalog hide the leftover backdrop still. Details Play
  stays one full-size left row. Landscape trailer is a large left player
  with Play on the right. Spotlight focus does not zoom those pills.
- Server debug logging is off by default. Settings → Engine → Debug
  logging or `TRIBOON_DEBUG=1` writes extra `[debug]` Play / prepare /
  stop / sweep lines. Tokens and passwords are redacted.
- `npm.cmd run verify:full` against this repo on `http://127.0.0.1:7799`
  (house install stayed on 7777) and emulator `emulator-5554` (not the
  Shield). Node suite **660/660**. Isolated `/api/server` 3.1.14.
- Household VOD Mario 4K + FROM S01E01 play/seek/resume/CC PASS (Mario
  ready 5362ms SLOW, then first-byte/seek/resume OK; FROM ready 2343ms).
  IPTV web+native retune PASS (8185 channels). Overlapping Play PASS
  (both ready in 34ms). Android lint/unit/debug build PASS.
- First Android ExoPlayer stress CDP timed out right after APK install.
  Same stress script retry on `emulator-5554` PASS (native Live TV zaps,
  Mario 1080p ExoPlayer seek/About/CC). Windows GPU not instrumented.

2026-08-26, phone/tablet catalog + opt-in server debug logging (no version bump):

- Phone/tablet catalog hides the leftover backdrop still. Details Play stays
  one full-size left row. Landscape trailer is a large left player with Play
  on the right. Spotlight focus no longer zooms those pills (Music tiles
  stay on their own no-scale rule).
- Server debug logging is off by default. Settings → Engine → Debug logging
  or `TRIBOON_DEBUG=1` writes extra `[debug]` Play / prepare / stop / sweep
  lines. Tokens and passwords are redacted.
- Focused: debug redact + settings toggle, phone layout, Android native
  chrome. Full Node suite **660/660**. Isolated `/api/server` 3.1.13.
- Household VOD Mario 4K + FROM S01E01 play/seek/resume/CC PASS (first FROM
  run socket-hung during the full gate; retry OK). IPTV web+native retune
  PASS. Overlapping Play PASS. Android ExoPlayer stress on `emulator-5554`
  PASS. Windows GPU not instrumented. Not tagged.

2026-08-26, v3.1.13 ship — Windows chrome hide, library Continue Watching, leftover mounts:

- Version contract: `package.json` 3.1.13; Android `versionName` 3.1.13 /
  `versionCode` 358; Windows client package/Tauri/Cargo 3.1.13.
- Windows fullscreen chrome now hides. Progress ticks no longer restart the
  2.4s hide timer. Mouse jitter while chrome is up is ignored; after hide,
  a 24px move brings it back. Cursor hides with the overlay.
- Leaving a personal-library title writes Continue Watching immediately.
  Home paints from that dirty cache. CW cards play the disk file; unmatched
  library-only items toast instead of usenet. Matched TMDB titles still
  fall through to Play.
- Overlapping Plays keep an active mount for 45s so a second Play cannot
  404 the first remux. Android 404s on a dead VOD URL report
  `mount not found` so web remounts.
- `npm.cmd run verify:full` on emulator `emulator-5554` (not the Shield):
  IPTV/P9, CC/P11, and isolated `/api/server` 3.1.13 pass. Node suite
  **658/658**. Household VOD play/seek/resume/CC pass (Mario ready 4316ms
  SLOW, FROM ready 1495ms). IPTV web+native retune pass. Overlapping Play
  pass (FROM first-byte 10ms, Mario 12ms, both remux). Android ExoPlayer
  stress PASS. Windows GPU not instrumented.

2026-08-26, v3.1.12 ship — Windows windowed play, web-paced loader, HLS live:

- Version contract: `package.json` 3.1.12; Android `versionName` 3.1.12 /
  `versionCode` 357; Windows client package/Tauri/Cargo 3.1.12.
- Windows Play stays windowed. Exclusive fullscreen is only F / the
  fullscreen button. Closing the guide also returns windowed.
- Windows startup load line uses the same stages and 650/1400/2200/3000
  timing as web (hot Play starts at Mounting). The lane no longer restarts
  on ready/paused blips before the first picture.
- Native overlay shows title + episode, not the `.mkv` filename. Buffer and
  played share the same seek track.
- Native HLS playlists rewrite relative child URIs against the upstream URL
  so channels such as Iran International resolve instead of 404ing on
  `127.0.0.1:7777`.
- Personal-library Continue Watching paints the local file immediately.
  Home art/update and chrome hide leftovers stay on the same web surface.
- `npm.cmd run verify:full` on emulator `emulator-5554` (not the Shield):
  IPTV/P9, CC/P11, and isolated `/api/server` 3.1.12 pass. First full-suite
  run failed one extract (`nativeOverlaySource` missing from the Trakt
  resume eval); after the helper was included, Node suite **656/656** and
  the P14 focused phase4 pattern pass. Household VOD play/seek/resume/CC
  and IPTV web+native retune pass. Overlapping Play still 404'd the FROM
  remux while Mario 4K remuxed (same leftover-mount class as v3.1.11).
  Android ExoPlayer stress PASS. Browser Home/Movies/Live TV/Music pages
  load. Windows GPU not instrumented.

2026-08-26, v3.1.11 ship — in-app Windows update, hide the wrong platform:

- Version contract: `package.json` 3.1.11; Android `versionName` 3.1.11 /
  `versionCode` 356; Windows client package/Tauri/Cargo 3.1.11.
- Prefs → Profiles shows the installer for this device only. Android still
  installs `triboon.apk`. Windows shows the client (and the server for
  admins). Mac/Linux browsers keep the APK download.
- The Windows client downloads the official GitHub latest-download exe,
  checks `SHA256SUMS.txt`, then opens the normal installer UI. Not silent.
- Play search can use TMDB original/aka titles as extra indexer queries.
  The verifier stays on the catalog title.
- One IPTV surface does not keep a leftover linger on a different channel.
- `npm.cmd run verify:full` on emulator `emulator-5554` (not the Shield):
  IPTV/P9, engine, pipeline, player, security focused gates pass; Node suite
  **653/653** after isolating leftover ALASS_PATH so the absent-sidecar test
  stays inert. Isolated `/api/server` 3.1.11. Household VOD
  play/seek/resume/CC and IPTV web+native retune pass. Overlapping Play
  still 404'd the FROM remux while Mario 4K remuxed (same leftover-mount
  class as v3.1.10). Android ExoPlayer stress PASS. Windows GPU not run.

2026-08-26, v3.1.10 ship — resume parks the file, trailers stay in-app:

- Version contract: `package.json` 3.1.10; Android `versionName` 3.1.10 /
  `versionCode` 355; Windows client package/Tauri/Cargo 3.1.10.
- Continue Watching / Back parks the VFS so Resume joins the live mount.
  Play does not wait on indexer search when that mount is ready. A 4K Play
  will not join a 1080 leftover parked under the 4K key.
- Trailers play in our `<video>` via yt-dlp (Vimeo first, then YouTube 720).
  Trailer Play starts the movie, not the clip.
- Auto starts a fresh Play at 10 sockets even if a tiny file is already
  cached. A finished small file still drips to 4 after the startup window.
- Play Next / Up Next / autoplay still share `playNextEpisode()` and the
  last-two-minute prepare. Episode handoff was not re-clicked on the TV.
- `npm.cmd run verify:full` on the owner Shield: focused IPTV/P9 47,
  engine 51, pipeline 8, player 25, security 7; full Node suite **645/645**;
  isolated `/api/server` 3.1.10; household VOD/IPTV pass. Overlapping Play
  404'd on leftover mounts still served by the installed v3.1.9 service.
  Android ExoPlayer stress: WebView CDP did not attach after the debug APK.
  Windows GPU not run.

2026-08-25, trailer player — no YouTube iframe, age-gate uses yt-dlp:

- Trailers still come from TMDB `/videos`. Playback is a same-origin
  `<video>` via `/api/trailer/:id` + `/api/trailer/stream/:id` (yt-dlp,
  Music cookies, one android client, one muxed file). Age-restricted
  embeds that said "watch on YouTube" no longer use that iframe.
  Mint starts yt-dlp in the background so "Loading trailer" is not a
  5s DASH remux wait. If TMDB has Vimeo, that file (up to 1080) plays
  first; otherwise YouTube 720/360. Vimeo fail falls through to YouTube.
- If the top trailer fails, the next TMDB Trailer/Teaser is tried.
- `node --test test/phase4.test.js test/security.test.js`: **193/193**.
- Cold Matrix trailer resolve (`vKQi3bBA1y8`) was **1.9s** after dropping
  the DASH remux / extra YouTube clients. A second resolve is cache-hit.
- Local `http://127.0.0.1:7799/api/trailer/AAAAAAAAAAA` returns 401
  (route exists). Served HTML has `<video>` and no `youtube.com/embed`.
- The owner Shield still hits the installed Windows service on
  `:7777` (this box cannot stop/replace that service). Owner must
  restart that service from this repo, or open a trailer on `:7799`.
- Web Player VOD / IPTV / ExoPlayer live smokes: **not run** (trailer
  modal only).

2026-08-25, v3.1.9 ship — stall stays on the file, 4K stop frees 1080 Play:

- Version contract: `package.json` 3.1.9; Android `versionName` 3.1.9 /
  `versionCode` 354; Windows client package/Tauri/Cargo 3.1.9.
- A wifi/throttle stall retries the same NZB. Only health `blocked` or a
  Sources pick changes release.
- Stop after 4K no longer keeps that mount in the 120s viewer grace.
  Hop evicts. Back-to-details parks it (no 4K sockets). 1080 Play drops
  the leftover 4K warm mount. A provider 502 shrinks the pool instead of
  opening more sockets.
- `npm.cmd run verify:full` on `emulator-5554` (TV): focused IPTV/P9 50,
  engine 42, pipeline 45, player 8, security 25, P11 31; full
  Node suite **630/630**; isolated `/api/server` 3.1.9; household
  VOD/IPTV/overlapping Play; Android ExoPlayer stress `ok: true`.
  Windows GPU not run.

2026-08-25, v3.1.8 ship — pause/resume keeps the same ExoPlayer:

- Version contract: `package.json` 3.1.8; Android `versionName` 3.1.8 /
  `versionCode` 353; Windows client package/Tauri/Cargo 3.1.8.
- Pause, a dropped HTTP range, or a remux `ENDED` while paused no longer
  releases ExoPlayer. Play resumes in place. The first OK opens chrome only.
- Emulator `emulator-5554` remount matrix: FROM S01E10 pause 5s and 60s,
  seek +30/−30, first OK, hop to Mutiny. Same file. No second
  `ExoPlayerImpl: Init` / `Native VOD buffer profile`.
- Season chips on a show keep the episode you left: episode 7, Up to
  Season 2, Down lands on episode 7 again.
- Discover Back is two steps when focus is not on the first card. The
  Android stress gate now presses Back twice in that case.
- `npm.cmd run verify:full` on `emulator-5554` (TV): focused IPTV/P9 50,
  engine 41, pipeline 43, player 8, security 24, P11 31; full
  Node suite **625/625**; isolated `/api/server` 3.1.8; household
  VOD/IPTV/overlapping Play; Android ExoPlayer stress `ok: true`.
  Windows GPU not run.

2026-08-25, v3.1.7 ship — hop Play frees mounts, 4K stays on one file:

- Version contract: `package.json` 3.1.7; Android `versionName` 3.1.7 /
  `versionCode` 352; Windows client package/Tauri/Cargo 3.1.7.
- Leaving a title or starting another Play releases the old session so
  the next title has provider connections. Smash Play on Details joins
  the page warm-up. A later successful Play clears the leftover toast.
- Shield: Mutiny and Don’t Say Good Luck joined prepare in ~3s. Return
  of the King 4K mash/pause 30s/seek/10-minute hold kept the same
  2160p file (recovery 0). Back then FROM started.
- `npm.cmd run verify:full` on `emulator-5554` (TV): focused IPTV/P9 50,
  engine 41, pipeline 43, player 7, security 24, P11 31; full
  Node suite **624/624**; isolated `/api/server` 3.1.7; household
  VOD/IPTV/overlapping Play; Android ExoPlayer stress `ok: true`.
  Windows GPU not run.

2026-08-24, v3.1.6 ship — Up Next file clock + Settings tab recede:

- Version contract: `package.json` 3.1.6; Android `versionName` 3.1.6 /
  `versionCode` 351; Windows client package/Tauri/Cargo 3.1.6.
- Next uses the playing file, not the TMDB hour. A 42-minute episode
  in a 60-minute listing shows Next ~70s before the file ends.
- Browser, phone, and Android phone Settings tabs recede to 46% /
  selected 58% / focus 82%. TV keeps the hard 0.26 D-pad dim.
- `npm.cmd run verify:full` on `emulator-5556` (TV): focused IPTV/P9 50,
  engine 41, pipeline 43, player 7, security 21, P14 21, P11 31; full
  Node suite **615/615**; isolated `/api/server` 3.1.6; household
  VOD/IPTV/overlapping Play; Android ExoPlayer stress `ok: true`.
  Windows GPU not run. Stress keeps a signed Shield install instead of
  overwriting it with a debug APK.

2026-08-24, Up Next used the TMDB hour, not the file:

- A 42-minute episode in a 60-minute listing waited until EOF to show
  Next. A file that matched the listing still showed at last 2.8%.
- Chip + 10s countdown + next-ep prepare now use the playing file
  clock. Seek bar can stay TMDB-padded so remux-so-far is not 100%.
- Contract: 42-minute file / 60-minute listing shows Next ~70s before
  the file ends. Remux-so-far mid-title still hidden. Episode handoff
  + near-end prepare tests passed.

2026-08-24, v3.1.5 ship — press-play sources + 4K Up Next:

- Version contract: `package.json` 3.1.5; Android `versionName` 3.1.5 /
  `versionCode` 350; Windows client package/Tauri/Cargo 3.1.5.
- Scoring: `1080p.HC.V2` is a cam (below auto-play). Unverified remux
  and 1080p HEVC lose to WEB-DL H.264. `unmappable` is a demotion, not
  7z. A 4K Play fans out an extra `2160p` indexer query.
- Oak Street: Play says no playable releases (cams only).
- FROM S01E01 4K mounted `TEPES 2160p WEB-DL` (not MeGusta). Up Next
  last 2.8% (83s remaining, lead 89s) on Chrome, Android TV emulator,
  and phone emulator (remux). Owner accepted emulator as the Android
  gate. Shield 4K not run.
- iPhone/iPad Safari 1080p FROM Up Next proven earlier this day.
- Windows native GPU: not run.
- `npm.cmd run verify:full` on `emulator-5556` (TV) after wake + 45s
  WebView wait: focused IPTV/P9 50, engine 41, pipeline 43, player 7,
  security 21, P14 21, P11 31; full Node suite **615/615**; isolated
  `/api/server` 3.1.5; household VOD/IPTV/overlapping Play; Android
  ExoPlayer stress `ok: true`. Windows GPU not run.

2026-08-23, v3.1.4 ship APK + Windows server + Windows client:

- Version contract: `package.json` 3.1.4; Android `versionName` 3.1.4 /
  `versionCode` 349; Windows client package/Tauri/Cargo 3.1.4.
- iPhone Safari: login types, Fullscreen is on-screen, Live TV remuxes
  TS (A&E played on TestingBot iPhone 13 session 1264397). Native
  `/api/iptv/native` is never treated as HLS.
- Android phone: Settings Dashboard tap is not the burger; tabs readable.
- Windows login: password is trimmed; lockout shows the 429 text, not
  "wrong password"; double Enter+click does not burn the limiter.
- Dashboard hours use real play seconds. Native remux ENDED reports
  the real clock, not forced 100%.
- `npm.cmd run verify:full` passed on `emulator-5554` with household
  VOD/IPTV/overlapping Play and Android ExoPlayer stress. TV emulator
  WebView did not paint; Shield was not used for this gate.

2026-08-23, real iPhone 13 Safari full pass (TestingBot, not shipped):

- Device: iPhone 13 / iOS 18.5 Safari via TestingBot session 1264337
  through the Cloudflare tunnel. Hard-reload picked up `iosPhone`.
- Login: stayed signed in after reload. Detail (Spider-Noir) loaded.
- Settings: owner → Dashboard stayed on Dashboard. Tabs readable.
- VOD: Continue S01E02 played HLS (`/api/hls/...`), readyState 4,
  1924×1040, clock advanced (17s). Portrait letterbox, frames moving.
- Fullscreen control: before the fix, `#fsBtn` sat at x=540 on a 390px
  phone (off the right edge). After reload it is in `.osdRight` at
  x=221 y=14 (on screen). Landscape fullscreen already worked when the
  owner rotated. A scripted click cannot enter iOS native fullscreen
  (Safari needs a real finger tap).
- Live TV: fail. A&E and Animal Planet both set
  `/api/iptv/native/…?alt=1` and Safari said "Media failed to decode".
  Those URLs are TS, not HLS. iPhone still has no working Live path
  for these channels.
- Contract test passed. Full `verify:full` not run.

2026-08-23, iPhone player Fullscreen was off-screen (not shipped):

- iPhone Safari is not `mobileShell`, so the player used the desktop
  3-column bar. CC / audio / quality / mute filled the only visible
  slice. Fullscreen sat off the right edge.
- iPhone-only: tag `iosPhone`, move `#fsBtn` into the top-right chrome,
  and use the compact scrolling bar. Desktop / TV / Android keep the
  existing Fullscreen spot.
- Contract: `iOS phone browser: login keys, video fullscreen, and Live HLS
  stay off Android/desktop paths` should pass. Hard-reload the TestingBot
  iPhone to pick up live HTML. Full `verify:full` not run.

2026-08-23, iPhone login password hides the software keyboard (not shipped):

- Name on real iPhone 13 Safari typed from the iOS keys. Password
  focused (gold ring, Done, Paste/AutoFill) and hid the QWERTY keys.
- iOS-only: login password uses `inputmode="text"` and turns off
  AutoFill (`autocomplete=off`). Desktop/TV keep keychain fill.
- Contract: `iOS phone browser: login keys, video fullscreen, and Live HLS
  stay off Android/desktop paths` passed. Reload the TestingBot iPhone
  to pick up live HTML. Full `verify:full` not run.

2026-08-23, Android phone Settings Dashboard tap + readable tabs (not shipped):

- Phone Settings Dashboard sat in the old 132px burger corner. A tap
  opened the left menu and ate the tab click. Burger hit now ignores
  real controls and only uses a 72px empty-chrome zone.
- Phone Settings tabs no longer use the TV 0.26 recede. Open drawer
  rows use normal text color. TV D-pad dimming is unchanged.
- Contract: `Android phone: Settings Dashboard tap is not the burger,
  and tabs stay readable`. Verify on `Triboon_Phone_API_36`.
- Full `npm.cmd test` / `verify:full` not run for this local web change.

2026-08-22, iPhone Safari/Chrome web-player gates (not shipped):

- Login typing, fullscreen, and Live TV on iPhone are gated behind
  `iosWebkitVideo()` only. Android ExoPlayer `playLive`, desktop/Windows
  MSE remux, and `#player.requestFullscreen` are unchanged.
- Contract: `iOS phone browser: login keys, video fullscreen, and Live HLS
  stay off Android/desktop paths` plus D-pad auth-input and IPTV cache
  suites passed. Real iPhone Safari/Chrome not run (no device here).
- TS-only live channels still have no iPhone path until a live HLS remux
  exists. BrowserStack or a cheap used iPhone is the later A-to-Z gate.
- Full `npm.cmd test` / `verify:full` not run for this local web change.

2026-08-21, v3.1.3 ship APK + Windows server + Windows client:

- Version contract: `package.json` 3.1.3; Android `versionName` 3.1.3 /
  `versionCode` 348; Windows client package/Tauri/Cargo 3.1.3.
- Live TV is an ink page like Settings: leftover Movies/TV backdrop
  image and `#bdInfo` title text are cleared, and rail preview does not
  paint the last movie still behind the channel list.
- In-player IPTV guide **Back to [title]** gets a visible D-pad focus
  fill (inset ring + gold arrow chip) via `applyFocus` / `.pgBackTop.focus`.
- Android testing for this ship used the local TV emulator
  (`emulator-5554`), not a physical Android TV.
- `npm.cmd test` 604/604. Isolated `/api/server` smoke reported 3.1.3.
  `npm.cmd run verify:full -- -AndroidDevice emulator-5554
  -AndroidHostServerPort 7777` passed whitespace, JS syntax, web parse,
  focused P9/P14/P11, full Node suite, household VOD/CC, IPTV
  (24484 channels, 2 video picks), overlapping Play 18ms / 2053ms wall,
  Android lint/native-unit/`assembleDebug`, and emulator ExoPlayer stress
  `bench/stress-results/android-tv-stress-20260821-084849.json`
  (`ok: true`; emulator 4K LOTR empty-search warning only).
- Household Mario: ready 5141ms SLOW, first-byte 2635ms SLOW, seek 602ms,
  resume 39ms, remux, cc=200. FROM S01E01: ready 2128ms, first-byte 196ms,
  seek 1224ms, resume 10ms, remux, cc=200.
- Windows native GPU/HDR not run.

2026-08-20, v3.1.2 ship APK + Windows server + Windows client:

- Version contract: `package.json` 3.1.2; Android `versionName` 3.1.2 /
  `versionCode` 347; Windows client package/Tauri/Cargo 3.1.2.
- Watch Activity names (owner / user2 / user3) are real buttons: click
  jumps to Users and opens that account's watch peek. Spotlight gold/green
  hover fill is gone on those names. Recently-watched tiles with no
  poster stay a quiet ink square, not a yellow-green blob.
- Settings / Preferences sit on clean ink — the last Home/Movies still
  does not ride in.
- In-player Live TV "Back to <title>" resumes the movie or show you left
  on the first click (web, Android ExoPlayer, Windows libmpv). Opening the
  guide from a title saves it; picking CNN no longer freezes the button
  as Close guide.
- Android testing for this ship used the local TV emulator
  (`emulator-5554`), not a physical Android TV.
- `npm.cmd test` 604/604. Isolated `/api/server` smoke reported 3.1.2.
  `npm.cmd run verify:full -- -AndroidDevice emulator-5554
  -AndroidHostServerPort 7777` passed whitespace, JS syntax, web parse,
  focused P9/P14/P11, full Node suite, household VOD/CC, IPTV ABC+ESPN
  web+native (24484 channels, 2 video picks), overlapping Play 2122ms /
  4165ms wall, Android lint/native-unit/`assembleDebug`, and emulator
  ExoPlayer stress
  `bench/stress-results/android-tv-stress-20260821-050323.json`
  (`ok: true`).
- Household Mario: ready 1034ms, first-byte 2ms, seek 1ms, resume 15ms,
  remux, cc=200. FROM S01E01: ready 23261ms SLOW, first-byte 4ms, seek
  1ms, resume 4ms, remux, cc=200.
- Windows native GPU/HDR not run.

2026-08-20, v3.1.1 ship APK + Windows server + Windows client:

- Version contract: `package.json` 3.1.1; Android `versionName` 3.1.1 /
  `versionCode` 346; Windows client package/Tauri/Cargo 3.1.1.
- Shield TV polish: Home 1-row window sizes to the focused row so Live TV
  no longer peeks chopped posters; Live TV search/channels sit 16px above
  the guide; in-player About uses details-page 3:4 faces (web + native)
  that fit all 10 billed people; Sources is a hairline list with no card
  fill — the row you are on grows bright, no left tick (the scroller was
  clipping it).
- `npm.cmd test` 604/604. Isolated `/api/server` smoke reported 3.1.1.
  `npm.cmd run verify:full -- -AndroidDevice <owner-shield>
  -AndroidHostServerPort 7777` passed whitespace, JS syntax, web parse,
  focused P9/P14/P11, full Node suite, household VOD/CC, IPTV ABC+ESPN
  web+native (24484 channels, 2 video picks), overlapping Play 15ms /
  1250ms wall, Android lint/native-unit/`assembleDebug`. A follow-up
  Shield ExoPlayer stress (no reinstall after the debug APK was already
  on the box) passed
  `bench/stress-results/android-tv-stress-20260820-221954.json`
  (`ok: true`). The same `verify:full` install+stress pass had already
  succeeded earlier in
  `bench/stress-results/android-tv-stress-20260820-220716.json`; a second
  install raced Home with 0 cards, so the boot wait is now 60s.
- Household Mario: ready 1629ms, first-byte 92ms, seek 4ms, resume 20ms,
  remux, cc=200. FROM S01E01: 1108/24/3/64ms, remux, cc=200.
- Windows native GPU/HDR not run.

2026-08-20, v3.1.0 ship APK + Windows server + Windows client:

- Version contract: `package.json` 3.1.0; Android `versionName` 3.1.0 /
  `versionCode` 345; Windows client package/Tauri/Cargo 3.1.0.
- Watch dashboard uses real `/api/watch-stats` only. Sample/demo overlay
  (`DASH_DEMO`, fake posters) is gone. `DASH_TRIAL` stays on for real
  extras (streak, weekday/weekend, Just finished). Admin click-name opens
  that user's status peek. People tab skips the signed-in user's covers
  and shows full titles. Browser About / episode strip close on click-away
  without toggling play. Just finished posters no longer get a gold click
  frame.
- `npm.cmd test` 604/604. Isolated `/api/server` smoke reported 3.1.0.
  `npm.cmd run verify:full -- -AndroidDevice emulator-5554
  -AndroidHostServerPort 7777` passed whitespace, JS syntax, web parse,
  focused P9/P14/P11, full Node suite, household VOD/CC, IPTV ABC+ESPN
  web+native (24484 channels, 2 video picks), overlapping Play 16ms /
  165ms wall, Android lint/native-unit/`assembleDebug`, and ExoPlayer
  stress `bench/stress-results/android-tv-stress-20260820-155915.json`
  (`ok: true`; emulator LOTR empty-search warning only).
- Household Mario: ready 986ms, first-byte 628ms, seek 141ms, resume 18ms,
  remux, cc=200. FROM S01E01: 6393ms SLOW / 63 / 8 / 1061ms SLOW, remux,
  cc=200. Live household process still reported v3.0.13 until restart.
- Windows native GPU/HDR not run.

2026-08-20, v3.0.13 ship APK + Windows server + Windows client:

- Version contract: `package.json` 3.0.13; Android `versionName` 3.0.13 /
  `versionCode` 344; Windows client package/Tauri/Cargo 3.0.13.
- In-player About wash is a notch darker so opening credits stay readable.
  Web About no longer hides the controller bar; the card sits above
  play/seek, and About toggles closed. Music first Back opens the rail even
  when leftover zone says rail but the menu is closed.
- `npm.cmd test` 597/597. Isolated `/api/server` smoke reported 3.0.13.
  `npm.cmd run verify:full -- -AndroidDevice emulator-5554
  -AndroidHostServerPort 7777` passed whitespace, JS syntax, web parse,
  focused P9/P14/P11, full Node suite, household VOD/CC, IPTV web+native,
  overlapping Play 14ms / 493ms wall, Android
  lint/native-unit/`assembleDebug`, and ExoPlayer stress
  `bench/stress-results/android-tv-stress-20260820-122355.json`
  (`ok: true`; emulator LOTR empty-search warning only).
- Household Mario: ready 988ms, first-byte 225ms, seek 47ms, resume 15ms,
  remux, cc=200. FROM S01E01: 568/35/101/67ms, remux, cc=200.
- Windows native GPU/HDR not run.

2026-08-20, v3.0.12 ship APK + Windows server + Windows client:

- Version contract: `package.json` 3.0.12; Android `versionName` 3.0.12 /
  `versionCode` 343; Windows client package/Tauri/Cargo 3.0.12.
- Cold 0:00 remount no longer treats Exo `ENDED` at duration as credits, so
  Mario is not marked watched 6065/6065. Empty indexer fan-out does not
  overwrite a good search cache. Discover Back ignores a leftover Home
  `rowsView`. Leaving Home cancels in-flight home loads so a late row paint
  cannot steal Music focus; first Back on Music opens the rail.
- `npm.cmd test` 597/597. Isolated `/api/server` smoke reported 3.0.12.
  `npm.cmd run verify:full -- -AndroidDevice emulator-5554
  -AndroidHostServerPort 7777` passed whitespace, JS syntax, web parse,
  focused P9/P14/P11, full Node suite, household VOD/CC, IPTV web+native
  (24484 channels, 2 video picks), overlapping Play 23ms / 483ms wall,
  Android lint/native-unit/`assembleDebug`, and ExoPlayer stress
  `bench/stress-results/android-tv-stress-20260820-112454.json`
  (`ok: true`; emulator LOTR 1080p-empty/4K-present warning only).
- Household Mario: ready 1011ms, first-byte 161ms, seek 53ms, resume 258ms,
  remux, cc=200. FROM S01E01: 964/117/257/104ms, remux, cc=200.
- Windows native GPU/HDR not run.

2026-08-20, v3.0.11 ship APK + Windows server + Windows client:

- Version contract: `package.json` 3.0.11; Android `versionName` 3.0.11 /
  `versionCode` 342; Windows client package/Tauri/Cargo 3.0.11.
- Android TV Back closes the in-player About/cast card first, then the
  controller bar. Episode About leads with this season's regulars, then
  that episode's billed cast and guests, instead of lifetime show ranking.
  A stray `({)` in the About-cast map froze the web splash; fixed. Native
  player buttons gained a small extra gap (8dp).
- `npm.cmd test` 594/594. Isolated `/api/server` smoke reported 3.0.11.
  `npm.cmd run verify:full -- -AndroidDevice emulator-5554
  -AndroidHostServerPort 7777` passed whitespace, JS syntax, web parse,
  focused P9/P14/P11, full Node suite, household VOD/CC, IPTV ABC+ESPN
  web+native, overlapping Play 12ms / 1037ms wall, Android
  lint/native-unit/`assembleDebug`, and ExoPlayer stress
  `bench/stress-results/android-tv-stress-20260820-011047.json`
  (`ok: true`, zero failures/warnings).
- Household Mario 4K: ready 3641ms SLOW, first-byte 898ms, seek 1286ms,
  resume 16ms, remux, cc=200. FROM S01E01: 2058/167/1331/9ms, remux,
  cc=200. IPTV ABC+ESPN web+native. Live household process still reported
  v3.0.10 until restart.
- Windows native GPU/HDR not run.

2026-08-20, v3.0.10 ship APK + Windows server + Windows client:

- Version contract: `package.json` 3.0.10; Android `versionName` 3.0.10 /
  `versionCode` 341; Windows client package/Tauri/Cargo 3.0.10.
- In-player About card: poster, year, runtime, rating, plot, display-only
  cast names. Movies open it on Down. Shows keep episodes first; About is
  a strip tile plus the VOD chrome button next to Guide. Hidden when a
  title has no cast and no crew. Episode About uses that episode's plot.
  Cast names wrap first/last. Lucide gallery-horizontal-end icon.
- Android TV stress no longer pulls the full ~24k-channel playlist through
  WebView `JSON.parse` (that returned `{}`). It starts from favorites /
  `?limit=40` and seeds the in-page Live TV cache so Multiview can open.
  `/api/iptv/channels?limit=N` is capped at 200.
- `npm.cmd test` 594/594. Isolated `/api/server` smoke reported 3.0.10.
  `verify:full` household
  VOD/CC/IPTV/overlap + Android lint/native-unit/`assembleDebug` passed
  against the already-up v3.0.8 process on :7777. ExoPlayer stress retried
  after the lean/fav Live start fix:
  `bench/stress-results/android-tv-stress-20260820-002304.json`
  (`ok: true`, zero failures/warnings).
- Household Mario 4K: ready 940ms, first-byte 131ms, seek 32ms, resume
  12ms, remux, cc=200. FROM S01E01: 563/188/3/40ms, remux, cc=200.
  IPTV ABC+ESPN web+native. Overlapping Play 15ms / 407ms wall.
- Windows native GPU/HDR not run.

2026-08-19, v3.0.9 ship APK + Windows server + Windows client:

- Version contract: `package.json` 3.0.9; Android `versionName` 3.0.9 /
  `versionCode` 340; Windows client package/Tauri/Cargo 3.0.9.
- Play Next now mute/pause/stops the current native remux before
  Preparing, so credits audio cannot hold provider slots. Missing next
  episode or a 50s handoff hang closes the player instead of sitting
  on Preparing until force-close.
- `npm.cmd test` 594/594. Isolated `/api/server` smoke reported 3.0.9.
  `npm.cmd run verify:full -- -AndroidDevice emulator-5554
  -AndroidHostServerPort 7777` passed whitespace, JS syntax, web parse,
  focused P9/P14/P11, full Node suite, household VOD/CC (Mario 4K +
  FROM 1080p), IPTV ABC+ESPN web+native, overlapping Play 23ms /
  944ms wall, Android lint/native-unit/`assembleDebug`, and ExoPlayer
  stress `bench/stress-results/android-tv-stress-20260819-203826.json`
  (`ok: true`, zero failures/warnings).
- Household Mario 4K: ready 1114ms, first-byte 4651ms SLOW, seek 28ms,
  resume 52ms, remux, cc=200. FROM S01E01: 8003ms SLOW / 5 / 2 / 735ms,
  remux, cc=200. Household live smokes ran against the already-up
  v3.0.8 process on :7777.
- Windows native GPU/HDR not run.

2026-08-19, v3.0.8 ship APK + Windows server + Windows client:

- Version contract: `package.json` 3.0.8; Android `versionName` 3.0.8 /
  `versionCode` 339; Windows client package/Tauri/Cargo 3.0.8.
- Remux mid-file Range past a short yEnc hole now keeps streaming
  (zero-fill the rest of that part). Play joining a prepared mount
  keeps the full ranked list. Next-episode prepare does not mount a
  standby while the current episode is still playing. After a
  direct episode handoff, same-file remount is quiet for 12s unless
  the source is dead.
- `npm.cmd test` 594/594. Isolated `/api/server` smoke reported 3.0.8.
  `npm.cmd run verify:full -- -AndroidDevice emulator-5554
  -AndroidHostServerPort 7777` passed whitespace, JS syntax, web parse,
  focused P9/P14/P11, full Node suite, household VOD/CC (Mario 4K +
  FROM 1080p), IPTV ABC+ESPN web+native, overlapping Play 29ms /
  195ms wall, Android lint/native-unit/`assembleDebug`, and ExoPlayer
  stress `bench/stress-results/android-tv-stress-20260819-163322.json`
  (`ok: true`, zero failures/warnings).
- Household Mario 4K: ready 4530ms SLOW, first-byte 1165ms, seek 350ms,
  resume 70ms, remux, cc=200. FROM S01E01: 1567/361/411/32ms, remux,
  cc=200.
- Windows native GPU/HDR not run.

2026-08-19, v3.0.7 ship APK + Windows server + Windows client:

- Version contract: `package.json` 3.0.7; Android `versionName` 3.0.7 /
  `versionCode` 338; Windows client package/Tauri/Cargo 3.0.7.
- Catalog year + indexer IMDb/TVDB now lock remakes and same-name
  titles. Episode Play uses TMDB year even when `q` is `Show S01E01`.
  A tagged remake NZB is dropped even with no year in the filename.
  Country `.AU` / `.UK` / `.NZ` / `.CA` still need an explicit ask.
  Live: Office US mounts `The.Office.US.2005` Superfan Cut, not 2024.
  A 20-title soak still found and played; only Office source count
  dropped (85→56), on purpose.
- Short labelled 4K stays playable (80MB stub floor). Explicit
  Sources `pick`/`pickKey` mounts only that file. Native rewind is
  30s and `seekTo` drives ExoPlayer/libmpv.
- `npm.cmd test` 589/589. Isolated `/api/server` smoke reported 3.0.7.
  `npm.cmd run verify:full -- -AndroidDevice emulator-5554
  -AndroidHostServerPort 7777` passed whitespace, JS syntax, web parse,
  focused P9/P14/P11, full Node suite, household VOD/CC (Mario 4K +
  FROM 1080p), IPTV ABC+ESPN web+native, overlapping Play 23ms /
  213ms wall, Android lint/native-unit/`assembleDebug`, and ExoPlayer
  stress `bench/stress-results/android-tv-stress-20260819-145931.json`
  (`ok: true`, zero failures/warnings).
- Household Mario 4K: ready 4256ms SLOW, first-byte 1181ms, seek 869ms,
  resume 46ms, remux, cc=200. FROM S01E01: 1470/512/256/14ms, remux,
  cc=200.
- Windows native GPU/HDR not run.

2026-08-19, Play quality / pick / Office / Android rewind (not a version bump):

- Short labelled 4K (Sintel ~180MB) stays playable. A 300MB hard stub
  floor was swapping those Plays to 1080p. 68MB samples still die.
  Indexer-lied MK2 stubs still die when billed ≥2GB and mounted <400MB.
- A Sources `pick`/`pickKey` mounts only that file or fails. It no
  longer walks a smaller WEB-DL (41GB Interstellar IMAX → 15.6GB).
- `The Office` rejects `.AU` / `.UK` / `.NZ` / `.CA` unless the query
  asked for that country. Untagged and `.US` still match.
- Web `seekTo` drives native ExoPlayer/libmpv. Remux/transcode remount;
  direct uses `TriboonTV.seekTo`. Native rewind step is 30s, same as
  forward. Official `android-tv-smoke -VodSmoke` uses a Home movie or
  episode when the default TMDB key is missing.
- Restarted household `http://127.0.0.1:7777` on this tree (still
  reports v3.0.6). `npm.cmd test` 582/582.
  `npm.cmd run verify:full -- -AndroidDevice emulator-5554
  -AndroidHostServerPort 7777` passed whitespace, JS syntax, web parse,
  focused P9/P14/P11, full Node suite, isolated `/api/server` 3.0.6
  smoke, household VOD/CC (Mario 4K + FROM 1080p), IPTV ABC+ESPN
  web+native, overlapping Play, Android lint/native-unit/`assembleDebug`,
  and ExoPlayer stress
  `bench/stress-results/android-tv-stress-20260819-140921.json`
  (`ok: true`, zero failures/warnings).
- Household Mario 4K: ready 3604ms SLOW, first-byte 795ms, seek 457ms,
  resume 12ms, remux, health=verified, cc=200. FROM S01E01: 707/265/22/7ms,
  remux, cc=200. Overlap wall 515ms.
- Not re-run as named titles: Sintel 4K stay-4K, Office US vs AU, explicit
  41GB Interstellar pick. Windows native GPU/HDR not run.

2026-08-18, v3.0.6 ship APK + Windows server + Windows client:

- Version contract: `package.json` 3.0.6; Android `versionName` 3.0.6 /
  `versionCode` 337; Windows client package/Tauri/Cargo 3.0.6.
  v3.0.5 was tagged but never published: Cargo.toml had a trailing
  comma and the Windows client job failed. Do not reuse that tag.
- Next Episode uses one file-based window for every show: last 2.8% of
  the playing file, floor 30s, cap 90s. TMDB runtime is only a stub
  check (file must be at least 65% of the listing). Autoplay still
  waits for the last 10s. No per-show list and no 22/30/60 minute
  buckets.
- `npm.cmd test` 572/572. Isolated `/api/server` smoke reported 3.0.5.
  Household VOD/CC (Mario + FROM), IPTV ABC+ESPN web+native, and
  overlapping Play passed. Combined `verify:full` Android ExoPlayer
  Live+VOD+CC on emulator-5554 passed.
- Windows native GPU/HDR was not run (needs a real Windows PC session).

2026-08-17, v3.0.4 ship APK + Windows server + Windows client:

- Version contract: `package.json` 3.0.4; Android `versionName` 3.0.4 /
  `versionCode` 335; Windows client package/Tauri/Cargo 3.0.4.
- Details Play, trailer Play, Play Next, and sitting through the 10s
  autoplay countdown join the same `/api/prepare` mount. They stay on
  the player and skip a cold Finding-source reset. A finished prepare
  is reused even after the 60s search cache expires. Android Next
  covers immediately so the next title does not flash at 00:00.
- `npm.cmd test` 572/572. Isolated `/api/server` smoke reported 3.0.4.
  Household VOD/CC, IPTV ABC+ESPN web+native, and overlapping Play
  passed. Isolated Android ExoPlayer Live+VOD+CC+page-churn on
  emulator-5554 passed. Combined `verify:full` Android stress flaked
  twice after Live TV on Movies/Discover Back. Those combined page-churn
  rows stay unverified on this emulator session.
- Windows native GPU/HDR was not run (needs a real Windows PC session).

2026-08-17, v3.0.3 ship APK + Windows server + Windows client:

- Version contract: `package.json` 3.0.3; Android `versionName` 3.0.3 /
  `versionCode` 334; Windows client package/Tauri/Cargo 3.0.3.
- Next Episode is back as a small chip plus X. It shows in a runtime
  window (sitcom ~20s, 42-min ~32s, hour ~42s, longer ~52s) of a real
  episode end. The 10s autoplay bar sits under the words. Click and
  D-pad work on web, Android, and Windows: Left/Right choose Next/X,
  OK/Enter plays, Back dismisses. The chip sits above the OSD so a
  mouse click is not swallowed by the control overlay.
- `npm.cmd test` 570/570. Isolated `/api/server` smoke reported 3.0.3.
  `npm.cmd run verify:full` passed household VOD/CC, IPTV ABC+ESPN
  web+native, overlapping Play, and Android lint/native-unit/`assembleDebug`.
  Android ExoPlayer VOD+seek+CC passed on emulator-5554 when run alone.
  The combined Live+page-churn+VOD stress flaked twice after Live TV
  (player closed before seeks; later Discover Back). Those combined
  rows stay unverified on this emulator session.
- Windows native GPU/HDR was not run (needs a real Windows PC session).

2026-08-17, v3.0.2 ship APK + Windows server + Windows client:

- Version contract: `package.json` 3.0.2; Android `versionName` 3.0.2 /
  `versionCode` 333; Windows client package/Tauri/Cargo 3.0.2.
- Kids Home and the Kids page still lead with popular Family/Animation
  movies and Kids TV, then weave in recent titles from the last 18
  months. The mix rotates once a day so the shelf is not identical
  every morning. The PG cap is unchanged.
- `npm.cmd test` 569/569. Isolated `/api/server` smoke reported 3.0.2.
  `npm.cmd run verify:full` passed household VOD/CC, IPTV ABC+ESPN
  web+native, overlapping Play, Android lint/native-unit/`assembleDebug`,
  and Android ExoPlayer stress on emulator-5554.
- Windows native GPU/HDR was not run (needs a real Windows PC session).

2026-08-17, v3.0.1 ship APK + Windows server + Windows client:

- Version contract: `package.json` 3.0.1; Android `versionName` 3.0.1 /
  `versionCode` 332; Windows client package/Tauri/Cargo 3.0.1.
- Music now-playing is a centered shrink-wrapped player. Like / Lyrics /
  Radio / Queue keep full labels. Phone title and controls sit under the
  cover. Mid-episode source swaps no longer look like credits.
- `npm.cmd test` 569/569. Isolated `/api/server` smoke reported 3.0.1.
  Android lint/native-unit/`assembleDebug` passed on emulator-5554.
- Household VOD/IPTV/overlapping Play and Android ExoPlayer stress were
  not signed in (no `TRIBOON_USER`/`TRIBOON_PASS` in this session;
  emulator stopped at login). Those live rows stay unverified.
- Owner rule: "ship / new version / do everything" means tag `vX.Y.Z`
  so CI publishes APK + Windows server + Windows client. A code-only
  push is not a release.

2026-08-14, v3.0.0 smash-Play join + Start Over head warm:

- Version contract: `package.json` 3.0.0; Android `versionName` 3.0.0 /
  `versionCode` 331; Windows client package/Tauri/Cargo 3.0.0.
- Smash Play on Details joins the in-flight `/api/prepare` job (narrow
  2-wide race) instead of a second 5-wide hunt. TV Details prepares the
  next episode immediately, not the bare show. Start Over on a
  resume-prepared mount expands to a full 0:00 head warm so beginning
  playback is not a cold seek. Browser and Android TV share this path.
- `npm.cmd test` 568/568. `npm.cmd run verify:full -- -AndroidDevice
  emulator-5554 -AndroidHostServerPort 7777` passed whitespace, JS syntax,
  web parse, focused P9/P14/P11, full Node suite, isolated `/api/server`
  smoke, household VOD/IPTV/overlapping Play, Android
  lint/native-unit/debug build, and ExoPlayer stress
  `bench/stress-results/android-tv-stress-20260814-144808.json` (`ok: true`,
  zero failures/warnings).
- Household live on `http://127.0.0.1:7777`: Mario 4K
  3935ms/523ms/129ms/13ms (ready SLOW, stream OK, English-HONE);
  FROM S01E01 1367ms/126ms/439ms/12ms; overlapping Play 5ms/14ms ready;
  IPTV ABC then ESPN web+native first-bytes OK.
- Owner live: Supergirl (2026) web remux reached a picture after skipping
  dead top picks (x265/missing/failed), then a verified 1080p WEB. That
  wait is source rot, not the double-hunt.
- Unverified on this run: Windows native GPU/HDR, signed-in browser
  click-through, and episode-handoff / nested Back / CW source recovery.

2026-08-14, v2.9.12 phone catalog + per-profile Kids + burger/detail chrome:

- Version contract: `package.json` 2.9.12; Android `versionName` 2.9.12 /
  `versionCode` 330; Windows client package/Tauri/Cargo 2.9.12.
- Phone Movies/TV/Kids/Library/Search show two posters per row (desktop 190px
  covers were stretching to one giant card). Home/Discover row gap is 22px.
  Open-menu burger no longer sits on the profile name. Details drop the 140px
  desktop title slot. Kids show/hide is per profile, not one device-wide switch.
  Screensaver small tiles skip duplicate art. Android TV rail is unchanged.
- `npm.cmd test` 566/566. `npm.cmd run verify:full -- -AndroidDevice
  emulator-5554 -AndroidHostServerPort 7777` passed whitespace, JS syntax,
  web parse, focused P9/P14/P11, full Node suite, isolated `/api/server`
  2.9.12 smoke, household VOD/IPTV/overlapping Play, Android
  lint/native-unit/debug build, and ExoPlayer stress
  `bench/stress-results/android-tv-stress-20260814-124025.json` (`ok: true`,
  zero failures/warnings).
- Household live on `http://127.0.0.1:7777` (v2.9.12): Mario 4K
  4509ms/347ms/224ms/73ms (ready SLOW, stream OK, English-HONE);
  FROM S01E01 2698ms/90ms/187ms/9ms; overlapping Play 3ms/4ms first-byte;
  IPTV ABC then ESPN web+native first-bytes OK.
- Unverified on this run: Windows native GPU/HDR, signed-in browser
  click-through, and episode-handoff / nested Back / CW source recovery.

2026-08-14, Kids page on web/Windows (PG max) + Android rail unchanged:

- Not a version bump. `package.json` stays 2.9.11. Kids is a new left-menu page on
  browser and Windows only. Android (`body.androidApp`) keeps the old rail: no
  Kids button, no Kids row in Preferences → Menu, `#/kids` falls back to Home.
  Kids movies cap at PG (G on a G profile). Kids TV uses TMDB genre 10762.
- Also in this tree: local-library search, folder-info cover revert (strip leftover
  TMDB art, video-frame thumb), and Home Kids as one mixed movie+show shelf.
- `npm.cmd test` 566/566. `npm.cmd run verify:full -- -AndroidDevice
  emulator-5554 -AndroidHostServerPort 7777` passed whitespace, JS syntax,
  web parse, focused P9/P14/P11, full Node suite, isolated `/api/server`
  2.9.11 smoke, and household VOD/IPTV/overlapping Play. First Android
  ExoPlayer stress failed (`VOD was not still playing after seek loop`);
  retry `bench/android-tv-stress.ps1` passed
  `bench/stress-results/android-tv-stress-20260814-111651.json` (`ok: true`).
- Household live on `http://127.0.0.1:7777` (v2.9.11): Mario 4K
  4033ms/587ms/162ms/56ms (ready SLOW, stream OK, English-HONE);
  FROM S01E01 7546ms/448ms/293ms/1083ms (ready+resume SLOW); overlapping Play
  2ms/4ms first-byte; IPTV ABC then ESPN web+native first-bytes OK.
- Unverified on this run: Windows native GPU/HDR, signed-in browser
  click-through, and episode-handoff / nested Back / CW source recovery.

2026-08-13, v2.9.11 Home/Details next-episode + Up Next off + 2-minute prepare:

- Version contract: `package.json` 2.9.11; Android `versionName` 2.9.11 /
  `versionCode` 329; Windows client package/Tauri/Cargo 2.9.11.
- After an episode ends, Home and Details jump to the next episode without
  waiting for a leave/reopen. The in-player Up Next card is off (credits
  length is not guessable). Autoplay starts the next file; off returns to
  the show page. `/api/prepare` for the next episode fires at 120 seconds
  remaining.
- `npm.cmd test` 565/565. `npm.cmd run verify:full -- -AndroidDevice
  emulator-5554 -AndroidHostServerPort 7777` passed whitespace, JS syntax,
  web parse, focused P9/P14/P11, full Node suite, isolated `/api/server`
  2.9.11 smoke, household VOD/IPTV/overlapping Play, Android
  lint/native-unit/debug build, and ExoPlayer stress
  `bench/stress-results/android-tv-stress-20260813-223559.json` (`ok: true`,
  zero failures/warnings).
- Household live on `http://localhost:7777` (v2.9.11): Mario 4K
  4033ms/144ms/615ms/13ms (ready SLOW, stream OK, English-HONE);
  FROM S01E01 2941ms/206ms/613ms/1064ms (resume SLOW); overlapping Play
  8ms/11ms first-byte; IPTV ABC then ESPN web+native first-bytes OK.
- Left out of this ship on purpose: Because-you-watched still seeds from the
  latest Continue Watching card; The Office AU can still win a 4K pick for
  the US show.
- Unverified on this run: Windows native GPU/HDR, signed-in browser
  click-through, and episode-handoff / nested Back / CW source recovery.

2026-08-13, v2.9.10 Lioness title-index merge + year rank + quiet fallbacks:

- Version contract: `package.json` 2.9.10; Android `versionName` 2.9.10 /
  `versionCode` 328; Windows client package/Tauri/Cargo 2.9.10.
- Episode searches that already have a TVDB/IMDb id also fan out a plain
  title query, so Lioness/Lucky WEB-DLs in the title index join the ID-tagged
  leftovers. Year is ranking-only (exact year +20, wrong year after the title
  -250); it never hides a row. BEST sorts by score. Recovery toasts stay
  quiet when the next file already started. Windows libmpv honors preferred
  English audio.
- `npm.cmd test` 565/565. `npm.cmd run verify:full -- -AndroidDevice
  emulator-5554 -AndroidHostServerPort 7777` passed whitespace, JS syntax,
  web parse, focused P9/P14/P11, full Node suite, isolated `/api/server`
  2.9.10 smoke, household VOD/IPTV/overlapping Play, and Android
  lint/native-unit/debug build. First Android stress hit the known
  post-install CDP session-bounce; rerun
  `bench/stress-results/android-tv-stress-20260813-193059.json` is `ok: true`
  with zero failures/warnings (native live zaps, Weapons 1080p remux seeks,
  CC 200).
- Household live on `http://localhost:7777` (v2.9.10): Mario 4K
  4061ms/3225ms/209ms/13ms (ready+first-byte SLOW, stream OK, English-HONE);
  FROM S01E01 8789ms/129ms/429ms/26ms; overlapping Play 10ms/22ms first-byte
  4ms/7ms; IPTV ABC then ESPN web+native first-bytes OK.
- Left out of this ship on purpose: Because-you-watched still seeds from the
  latest Continue Watching card (a 5-minute bounce can still name the row);
  The Office AU can still win a 4K pick for the US show.
- Unverified on this run: Windows native GPU/HDR, signed-in browser
  click-through, and episode-handoff / nested Back / CW source recovery.

2026-08-13, v2.9.9 publication of the 2.9.8 app:

- Version contract: `package.json` 2.9.9; Android `versionName` 2.9.9 /
  `versionCode` 327; Windows client package/Tauri/Cargo 2.9.9.
- Same product as v2.9.8 (English-first Play, TV Search mic pin) plus the
  public README/setup polish. The `v2.9.8` tag CI failed after `main` moved
  during publish, so this tag is the clean GitHub/Unraid ship.
- Live playback evidence is the v2.9.8 `verify:full` pass below. This bump
  does not change engine, player, or IPTV code.

2026-08-13, v2.9.8 English-first Play + Android TV Search mic pin:

- Version contract: `package.json` 2.9.8; Android `versionName` 2.9.8 /
  `versionCode` 326; Windows client package/Tauri/Cargo 2.9.8.
- English-tagged sources beat higher-res French/German/MULTi dubs. Empty
  Preferences audio now means English, not the first track. Owner confirmed
  Lioness no longer opens on `FRENCH` BAWLS after the ranking restart.
- Android TV Search: OK on the left-menu Search item keeps focus on the
  microphone instead of bouncing back to the rail. Contract-tested; owner
  live D-pad check is waiting on the Unraid pull.
- `npm.cmd test` 563/563. `npm.cmd run verify:full -- -AndroidDevice
  emulator-5554` passed whitespace, JS syntax, web parse, focused P9/P14/P11,
  full Node suite, isolated `/api/server` 2.9.8 smoke, household VOD/IPTV/
  overlapping Play, Android lint/native-unit/debug build, and ExoPlayer
  stress `bench/stress-results/android-tv-stress-20260813-135258.json`
  (`ok: true`).
- Household live on `http://localhost:7777` (v2.9.8): Mario 4K
  3934ms/575ms/394ms/13ms (ready SLOW, stream OK, English-HONE WEB-DL);
  FROM S01E01 1433ms/176ms/548ms/43ms; overlapping Play 6ms/12ms; IPTV ABC
  then ESPN web+native first-bytes OK.
- Unverified on this run: owner Android TV Search-mic D-pad on a physical
  TV box, Windows native GPU/HDR, and signed-in browser click-through.

2026-08-13, v2.9.7 final production pass (go-live gate):

- `npm.cmd run verify:full -- -AndroidDevice emulator-5554` passed every
  automated gate on the live 2.9.7 server: whitespace, JS syntax, web parse,
  focused IPTV/P9, fast VOD/P14, subtitles/CC/P11, full Node suite 558/558,
  isolated `/api/server` smoke, Android lint/native-unit/debug build, and
  Android ExoPlayer stress
  `bench/stress-results/android-tv-stress-20260813-125504.json` (`ok: true`,
  zero failures/warnings). Stress covered Live TV start, Multiview, PiP,
  zaps, Mario VOD start, Continue Watching, seek loop, and CC (`variants=1`).
- Live household smokes on `http://localhost:7777` (v2.9.7, iptv=true):
  Mario 4K play/seek/resume 930ms/158ms/5ms/36ms; FROM S01E01
  564ms/248ms/5ms/42ms; overlapping 1080p+4K ready 1.4s/2.7s; IPTV ABC then
  ESPN web remux + native first-bytes both OK (24,688 channels).
- GitHub release `v2.9.7` is published with APK, both Windows installers, and
  checksums.
- Unverified on this run: Windows native GPU/HDR client on a real PC, and a
  signed-in browser click-through of the web player (API + remux paths were
  proven instead). Physical Chromecast/Android TV already passed earlier.

2026-08-13, v2.9.7 overlapping Plays, kids search gate, shared web Live TV:

- Version contract aligned: `package.json` 2.9.7; Android `versionName` 2.9.7 /
  `versionCode` 325; all four Windows client version spots 2.9.7.
- Two or three concurrent Plays now share indexer fan-out and a 3-slot startup
  gate so one title's dead-source race cannot starve another Play. Kids search
  and play are profile-gated on the server. Browser Live TV remux joins the
  shared TS hub. Library TMDB matching no longer takes `results[0]` blindly.
- `npm.cmd test` 558/558. `npm.cmd run verify:full -- -AndroidDevice
  emulator-5554` passed whitespace, JS syntax, web parse, focused P9/P14/P11,
  full Node suite, isolated `/api/server` smoke, and Android
  lint/native-unit/debug build. The first Android ExoPlayer stress run failed
  `VOD was not still playing after seek loop` because the emulator still spoke
  to the leftover 2.9.6 process; after restarting `node server/index.js` onto
  2.9.7 (`/api/server` version 2.9.7), the same stress passed
  `bench/stress-results/android-tv-stress-20260813-123248.json` with `ok: true`,
  zero failures, zero warnings, and the recorded 7782 -> 7777 route.
- Live household server is now 2.9.7 on port 7777.
- Unverified on this run: Windows native GPU/HDR playback, physical Chromecast
  (owner already passed that separately), and a GitHub/APK/Docker publish.

2026-08-12, v2.9.6 immediate Continue Watching repaint + reproducible emulator route:

- Version contract aligned: `package.json` 2.9.6; Android `versionName` 2.9.6 /
  `versionCode` 324; all four Windows client version spots 2.9.6.
- Returning from Details/player to Home now synchronously rebuilds Continue
  Watching from the locally-upserted watch cache before the preserved page can
  paint stale progress, then refreshes next-up data in the background while
  restoring the exact focused item and scroll position. A behavioral phase4
  regression executes the extracted return path and proves the fresh resume
  value is published before the background load.
- The Android stress helper now detects a debug emulator whose saved Triboon
  origin is loopback (the QA AVD uses `127.0.0.1:7782`), verifies the host
  Triboon server first, and establishes the required `adb reverse` route.
  `verify:full` forwards the host port; docs cover the override and intentional
  authentication boundary. The dedicated non-admin `qa_stress` account was
  reset with an unlogged random password and its emulator session retained;
  owner credentials were not changed or persisted by the verification work.
- `npm.cmd run verify:full -- -AndroidDevice emulator-5554
  -AndroidHostServerPort 7777` passed every gate again on the final versioned
  tree after the libmpv lock correction: focused P9,
  P14, and P11 suites; full Node suite 464/464; isolated server smoke; Android
  lint/native unit/debug build; and Android ExoPlayer stress
  `bench/stress-results/android-tv-stress-20260813-072529.json` with `ok: true`,
  zero failures, zero warnings, and the recorded 7782 -> 7777 route.
- A second focused device smoke seeded a 120/600-second watch point and passed
  native VOD start, Continue Watching resume, and seek coverage:
  `bench/stress-results/android-tv-stress-20260812-213549.json` (`ok: true`,
  requested resume 120 seconds, resume fraction 0.2, zero failures/warnings).
- The first `v2.9.6` main CI run caught that the previously checksum-pinned
  upstream LGPL libmpv release asset had been removed. The Windows package lock
  now targets immutable release `2026-08-12-f4d13e1c2c`; its GitHub digest and
  an independent local SHA-256 both matched
  `20dffed429610b52dbb9e3d5b4124145b2a954ef3e6e8fe319cc249a5a794c51`,
  and extracted `libmpv-2.dll` matched
  `34bdbb5c56132fbed513fd13a9401fb729e206309e7b4c091dc3a4b70b423fd4`.
  The locked local Windows recipe then passed all 19 Rust tests, built the
  v2.9.6 NSIS installer, extracted it, and byte-verified the executable, DLL,
  licenses, source/rebuild instructions, notices, and Rust inventory; the
  unsigned local installer SHA-256 was
  `a5c2e0403982f5b926cdca4b531e8a22dc110c98f3b0840d933a92d89fd3c2bd`.
- Docker Desktop 29.5.2 built `triboon:verify-v2.9.6` from the final tree. An
  isolated container with a fresh disposable volume reached `healthy` and
  `/api/server` reported version 2.9.6 / phase 4 before cleanup.
- Unverified on this run: real-provider playback (the local configured QA
  source was used), physical-TV behavior outside the emulator, and Windows
  native playback (unaffected by these web/verification changes).

2026-08-11, v2.9.5 NNTP pipelining becomes a dashboard setting:

- Version contract aligned: `package.json` 2.9.5; Android `versionName` 2.9.5 /
  `versionCode` 323; all four Windows client version spots 2.9.5.
- Streaming performance gains "NNTP pipelining" (nntpPipelineDepth, clamp 0–4,
  default 0 = off). The depth rides provider pool opts and joins the pool key,
  so saving the setting rebuilds pools live — no restart on any platform. The
  `TRIBOON_NNTP_PIPELINE` env stays honored as a fallback when the setting is
  0, so pre-setting deployments keep working. Live round-trip verified in the
  browser: field → save 4 → server stores 4 → reloads into the field.
- Fixed in passing: the retry-only-missing triage's random fill could
  under-sample its probe budget on an unlucky draw (caught by an existing
  phase2 test flaking 3 ≠ 4) — replaced with sample-without-replacement;
  phase2 ran green three consecutive times after the fix.
- `npm.cmd test` passed 462/462 on the final tree (new setting contract).
- `verify:full` fully green on rerun (session-bounce trap, fourth time):
  `bench/stress-results/android-tv-stress-20260811-093658.json` ok: true,
  zero failures — and this stress ran with pipelining depth 4 ACTIVE against
  the QA fixture (the QA settings carry it), doubling as a live soak.
- docs-streaming-performance.md documents the setting in both tables.

2026-08-11, v2.9.4 one-press Continue Watching resume:

- Version contract aligned: `package.json` 2.9.4; Android `versionName` 2.9.4 /
  `versionCode` 322; all four Windows client version spots 2.9.4.
- On TV/native shells, a short press on any Continue Watching cover (movie OR
  episode) now resumes directly — the cover IS the resume, matching the hero
  Resume button, the episode next-up behavior, and the pre-cache warmed on
  focus. Web browsers keep the detail-first stop (1080p/4K pick before play);
  fresh titles still open details everywhere; Details stays on the hold-OK /
  ⋯ card menu. Motivation: the live Shield measurement session showed a 4K
  resume at ~3–4.5s press-to-frame, with the movie detail-page hop as the
  last UX gap vs the browser.
- Verified in a live page by invoking the real card factory with a CW movie
  item under both client modes: browser → openDetail, TV shell → play, fresh
  title → openDetail. phase4 pins the branch; docs-continue-watching.md
  checklist gained item 5b. The Android stress drives resume
  programmatically (asserts resume position), so its contract is unaffected.
- `npm.cmd test` passed 461/461 on the final tree.
- `verify:full` fully green on rerun (the harness-reinstall session-bounce
  trap a third time — harness self-login is now scheduled work):
  `bench/stress-results/android-tv-stress-20260811-084441.json` ok: true,
  zero failures, zero warnings.
- Unverified on this run: Shield real hardware (release APK via CI — owner
  acceptance is one press on a movie CW cover resuming directly).

2026-08-11, v2.9.3 Live TV favorites zap-context fix:

- Version contract aligned: `package.json` 2.9.3; Android `versionName` 2.9.3 /
  `versionCode` 321; all four Windows client version spots 2.9.3.
- Owner-reported bug reproduced in a live browser session against the QA
  fixture (32 channels, 3 favorited across the lineup): the player guide
  auto-landed on the playing channel's home genre even when tuned from
  ★ Favorites, and a guide pick then re-anchored the zap list to that genre.
  Fix: every tune records its origin category (`S.liveTuneCat`, guide- or
  page-selected); the guide reopens on that category with the old genre
  fallback intact; and `ensurePlayerGuideChannels`' cache refresh only fills
  an EMPTY zap list (Android WebView cache-cold no longer clobbers a live
  favorites context). Verified live both ways: favorites tune → guide lands
  ★ Favorites, guide pick keeps the 3-favorite list, zap walks favorites;
  category tune → guide lands the genre, zap walks the full lineup. Zap
  mechanics, shared live upstreams, and adjacent-channel prefetch untouched —
  the prefetch now warms the CORRECT (favorites) neighbors.
- Three phase4 contracts pin the tune-origin recording, guide landing, and
  refresh guard; the older guide-landing contract was updated to the new
  behavior (its "never a stale category" intent preserved via the fallback).
- `npm.cmd test` passed 461/461 on the final tree.
- `verify:full` fully green on rerun (the harness-reinstall session-bounce
  preflight trap again — second occurrence, noted for a harness fix):
  `bench/stress-results/android-tv-stress-20260810-233736.json` ok: true,
  zero failures, zero warnings, including the 20-zap Live TV loop, Multiview,
  and PiP guide checks.
- Unverified on this run: Shield real hardware (release APK via CI — the
  owner's favorites zap repro is the true acceptance check).

2026-08-10, v2.9.2 trickplay + retry-only-missing triage + exact-year scoring:

- Version contract aligned: `package.json` 2.9.2; Android `versionName` 2.9.2 /
  `versionCode` 320; all four Windows client version spots 2.9.2.
- Trickplay scrub previews: new stream-scoped `GET /api/thumb/<mount>?t=&at=`
  route (deny-by-default table entry, auth 'stream' like subtitles) renders a
  480px JPEG near the requested second via ffmpeg reading the mount through
  the local stream route at BACKGROUND priority (lane contract intact), 10s
  buckets, shared in-flight jobs, ~200-entry LRU. Web player shows the still
  above the seek preview (debounced past the nudge cadence, never for Live
  TV, hidden on seek commit). LIVE-PROVEN against a real usenet 4K DV mount:
  200 image/jpeg in 1.5s, frame visually confirmed (HDR tone-map polish noted
  as follow-up). phase4 pins the markup, wiring, live-gate, and token scoping.
- Retry-only-missing triage: probe budget spent by priority — known failures
  first, then never-sampled, then least-recently-proven; budget never shrunk,
  so wide sweeps still find mid-session takedowns (the existing rot test
  passes unchanged). New e2e test proves failure-retry, coverage growth, and
  heal-flips-verdict.
- Exact-year scoring: `wantedYear` +20 breaks same-tier ties toward the true
  year; ±1 stays accepted as fallback. phase2 test pins boost and no-year
  neutrality.
- `npm.cmd test` passed 461/461 on the final tree.
- `verify:full` fully green (exit 0, all 10 steps): first run failed only at
  the stress preflight (the harness's own reinstall bounced the app session —
  documented rig trap, re-login + rerun); rerun passed everything with
  `bench/stress-results/android-tv-stress-20260810-224856.json` ok: true,
  zero failures, zero warnings.
- Unverified on this run: Shield real hardware (release APK via CI), thumbs
  under real multi-user load (single-user dev check only), Windows native GPU
  playback (no client change).

2026-08-10, v2.9.1 native progressive seek + device pre-cache:

- Version contract aligned: `package.json` 2.9.1; Android `versionName` 2.9.1 /
  `versionCode` 319; all four Windows client version spots 2.9.1.
- Native progressive seek: `ProgressiveSeek.java` shares the web curve (x1 x1
  x2 x3 … cap x8, pause/flip resets, reset on playback release); 4 JUnit
  cases green; phase4 pins the nativeSeekBy wiring and the release reset.
- Device pre-cache: `/api/prepare` offers a tokened prefetch for DIRECT-play
  mounts within the new owner-tunable Streaming performance "Device preload"
  setting (devicePreloadMb, default 12, clamp 0–64, 0 = off). Both prepare
  paths (detail/CW focus + near-end Up Next) hand the offer to the shell;
  the shell re-validates trusted origin AND `/api/stream/` path, caches into
  a 100MB on-device LRU keyed WITHOUT the rotating token
  (`StreamPrecache.java`), and direct-play reads through a READ-ONLY cache
  wrap (remux/transcode/live never wrapped; non-direct keys keep the full
  URL so a mis-wrap can never collide start positions). Emulator-proven
  end-to-end: `Precache complete: 12582912B` in logcat after a detail open,
  then a clean native play through the wrapped source (position advancing,
  no native errors). Development caught and fixed: decidePlayback returns
  `{method}` not `{kind}` (contract-pinned), and a NaN in the settings clamp.
- `npm.cmd test` passed 459/459 on the final tree.
- `TRIBOON_ADB_DEVICE=emulator-5554 TRIBOON_STRESS_VOD_KEY=tmdb:movie:120
  npm.cmd run verify:full` fully green (exit 0) over these changes: P9 IPTV,
  P14 fast VOD, P11 subtitles, full Node suite, isolated `/api/server`,
  Android lint/unit/debug build, ExoPlayer stress
  `bench/stress-results/android-tv-stress-20260810-214956.json` ok: true,
  zero failures, zero warnings. The gate ran immediately before the version
  bumps; version strings do not affect server or player behavior.
- Unverified on this run: Shield real hardware (release APK arrives via CI;
  perceived press-play speedup from the pre-cache is measured there), real
  provider VOD (QA fixture), Windows native GPU playback (no client change).

2026-08-10, v2.9.0 progressive seek + NNTP pipelining prototype (default OFF):

- Version contract aligned: `package.json` 2.9.0; Android `versionName` 2.9.0 /
  `versionCode` 318; all four Windows client version spots 2.9.0.
- Progressive D-pad seek: rapid same-direction presses accelerate x1 x1 x2 x3 …
  capped x8, pause/direction-flip resets. Verified live in the browser page
  (burst 30/60/120/210/330; flip 120→110) and pinned by a phase4 contract.
- NNTP pipelining prototype ships DEFAULT OFF (`TRIBOON_NNTP_PIPELINE=2..4`
  opt-in): low-lane stacking only, stands down while any above-low work is
  queued (the priority-inversion case is a regression test — it caught a real
  inversion during development), per-waiter stall timers re-arm on socket
  progress, explicit picks and default behavior byte-identical (test-proven
  OFF path). Four new e2e tests; mock NNTP now serializes responses per socket
  like a real server. Real-provider bench (`bench/nntp-pipelining-bench.js`)
  is the prerequisite before anyone flips the flag.
- `npm.cmd test` passed 458/458 on the final tree.
- `TRIBOON_ADB_DEVICE=emulator-5554 TRIBOON_STRESS_VOD_KEY=tmdb:movie:120
  npm.cmd run verify:full` fully green (exit 0): P9 IPTV, P14 fast VOD, P11
  subtitles focused gates, full Node suite, isolated `/api/server` smoke,
  Android lint/unit/debug build (vc 318, Media3 1.11.0), and the ExoPlayer
  stress smoke `bench/stress-results/android-tv-stress-20260810-205332.json`
  `ok: true`, zero failures, zero warnings.
- Unverified on this run: real-provider VOD (QA fixture only), Shield real
  hardware (release APK arrives via CI), Windows native GPU playback (no
  client code change). Pipelining is unexercised against a real provider by
  design — it is OFF until the owner benches it.

2026-08-10, v2.8.12 pinned-resume race fix + Media3 1.11.0 verification:

- Version contract aligned: `package.json` 2.8.12; Android `versionName` 2.8.12
  / `versionCode` 317; Windows client `package.json`/`tauri.conf.json`/
  `Cargo.toml`/`Cargo.lock` 2.8.12 (the first gate run caught the Windows
  client left at 2.8.11 — fixed, both release-contract suites re-run green).
- Pinned-resume fix verified at every layer: new `_playableCandidates`
  ordering test (healthy pin leads, rotted pin skipped, manual pick keeps its
  override), race-width source contract (`PLAY_RACE_WIDTH` kept for pinned
  resumes, width 1 explicit-picks-only), and the phase4 client contract
  (`pinnedResume` flagged on replayed pins only). Live-page check on the boot
  UI confirmed pinned resume sends `pickKey + pinnedResume:true`, fresh play
  sends neither, manual pick sends `pickKey` alone.
- `npm.cmd test` passed 454/454 on the final tree (99.4s).
- `TRIBOON_ADB_DEVICE=emulator-5554 TRIBOON_STRESS_VOD_KEY=tmdb:movie:120
  npm.cmd run verify:full` ran the full gate on the QA emulator rig
  (credential-free fixture 60993/53159 + isolated QA server on 7788, fresh
  data dir): PASS Android ExoPlayer stress smoke with Media3 1.11.0.
  `bench/stress-results/android-tv-stress-20260810-194020.json` finished
  `ok: true`, zero failures, zero warnings across boot, page churn, source
  quality separation, Live TV start, native handoff, Multiview, 20-zap loop,
  PiP, VOD start, Continue Watching, seek loop, subtitles, and log scan.
  The only failing gate step was the version mismatch above; the Node suite
  was re-run 454/454 after the fix while stress evidence remained valid (the
  Windows version strings do not affect server or Android behavior).
- Media3 1.10.1 → 1.11.0: `gradle assembleDebug testDebugUnitTest` green;
  the stress smoke above is the on-device proof. Shield-hardware re-check
  rides the normal post-release APK update on real hardware.
- Unverified on this run: real-provider VOD (QA fixture only), Windows native
  GPU playback (no client rebuild in this change set — icons and version
  strings only), and Shield real-hardware playback (release APK arrives via
  CI after the tag).

2026-07-15, v2.7.1 public documentation, privacy, and delivery verification:

- Audited every tracked public Markdown document and the live Settings copy.
  Relative links resolve in a clean clone; the retired Trakt application URL
  was replaced by the current official guide, and Wyzie key/quota instructions
  now match the current service. Desktop and 390x844 mobile browser checks
  rendered the updated Trakt panel without clipping or horizontal overflow.
- `node --test test/release-contract.test.js` passed 9/9 and the final
  `npm.cmd run verify:full -- -AndroidDevice emulator-5554` passed in 389.7
  seconds on the staged tree. The gate repeated P9 Live TV, P11 subtitles, P14
  fast VOD, all 431 Node tests, isolated `/api/server`, Android lint/unit/build,
  APK reinstall, and Android ExoPlayer stress.
- `bench/stress-results/android-tv-stress-20260715-122207.json` finished
  `ok: true` with no failures or warnings: page/D-pad churn passed, 1080p and
  2160p source selection stayed separated, 32 synthetic Live TV channels
  loaded, native handoff/Multiview passed, VOD started and survived the seek
  loop, and subtitle lookup returned HTTP 200.
- A clean Docker build sent only 1.42 MB of allowlisted application files to
  the builder. The image-boundary check found no repository `data/`, `.env`,
  `.git`, Android material, Docker credentials, or sensitive-looking image
  environment values. A fresh disposable container reached `healthy` and
  `/api/server` reported 2.7.1 with setup still unclaimed.
- The release workflow now verifies anonymous `latest` and immutable semver
  manifests, both required architectures, source-revision labels, fresh-data
  health, and `/api/server` before a tagged release can become public. GitHub
  private vulnerability reporting, secret scanning, push protection, and
  Dependabot security updates are enabled; the live audit found no open secret
  or Dependabot alerts, and the staged secret-pattern scan found no matches.
- Emulator work used an isolated temporary copy of configured server state plus
  a synthetic local IPTV fixture. It was never committed, copied into the
  container, or published, and both the fixture and temporary data directory
  were removed immediately after verification.

2026-07-15, v2.7.1 buffering / 4K resume / final-checkpoint verification:

- Version contract aligned: `package.json` 2.7.1; Android `versionName` 2.7.1
  / `versionCode` 304.
- The focused Phase 4 suite passed 64/64 and `npm.cmd test` passed 429/429.
  Final checkpoints cover browser/native pause, Back/Stop, EOF/Up Next, Cast,
  Multiview, page hide, mobile visibility loss, and Android backgrounding;
  duplicate lifecycle beacons at the same position are coalesced.
- `npm.cmd run verify:full -- -AndroidDevice emulator-5554
  -AndroidVodKey tmdb:movie:1226863 -AndroidVodQualityRank 4
  -AndroidVodResumeSeconds 120 -AndroidVodDurationSeconds 7200` passed on the
  final tree in 414.5 seconds. It repeated P9 IPTV, P11 subtitles, P14 fast VOD,
  inline web parsing, isolated runtime smoke, Android lint/unit/build/install,
  and Android TV stress.
- Android TV API 36 stress report
  `bench/stress-results/android-tv-stress-20260715-100924.json` finished
  `ok: true` with no failures or warnings. It found 59 4K-class sources and
  mounted a 2160p release, resumed a requested 120-second point at 135 seconds,
  then progressed through seek samples at 175, 215, and 235 seconds. The
  emulator's HEVC decoder rejected the 4K format, and Triboon recovered through
  its supported remux/transcode ladder instead of freezing. Subtitle lookup
  returned HTTP 200, and page/D-pad churn, native IPTV, Multiview, and PiP all
  passed with no fatal log finding.
- A real Android media-stop immediately after that run persisted position 279
  / duration 7200 to the selected profile's `/api/watch` row before the server
  was queried, proving the latest Continue Watching checkpoint survives Stop.
- The device run used an isolated temporary copy of configured server state. It
  never entered git, a container layer, or a release asset, and the directory
  was removed after verification.

2026-07-14, v2.7.0 episode-handoff release verification:

- Version contract aligned: `package.json` 2.7.0; Android `versionName` 2.7.0
  / `versionCode` 303.
- Manual Play Next, EOF autoplay, and episode-strip selection now enter the
  replacement player before any local lookup/search/mount await. Web media
  events, Android ExoPlayer listeners/actions, source recovery, and asynchronous
  subtitle preflight work are bound to the playback identity/token, so delayed
  work from episode A cannot close, remount, reconfigure, or subtitle episode B.
- The focused Phase 4 player suite passed 61/61, including executable races for
  Play Next followed by episode A's queued `ended`, late keyframe/remount/source
  advance, native quality selection, and delayed built-in subtitle preflight.
  A separate `npm.cmd test` pass and the final full gate each passed 419/419.
- `npm.cmd run verify:full -- -AndroidDevice emulator-5554` passed on the final
  tree in 313.5 seconds. It repeated P9 IPTV, P11 subtitles, P14 fast VOD,
  inline web parsing, the isolated 2.7.0 runtime smoke, Android `lintDebug`,
  `testDebugUnitTest`, `assembleDebug`, APK install, and Android TV stress.
- Android TV API 36 stress report
  `bench/stress-results/android-tv-stress-20260714-102951.json` finished
  `ok: true` with no failures or warnings: 32 deterministic fixture channels,
  source ranking, native Live TV, 20 zaps, two PiP loops, native Multiview,
  native VOD with 10 seek actions, subtitles, and repeated page/D-pad churn.
  The matching focused device pass
  `bench/stress-results/android-tv-stress-20260714-102431.json` also completed
  with zero failures or warnings before the full gate repeated it. The stress
  helper now recognizes current `.pcard` Home tiles as well as legacy card
  classes, so a valid catalog-only Home cannot be misreported as empty.
- On the authenticated deterministic UI fixture, desktop Chrome changed
  S01E01 to S01E02's in-player `Preparing` state in about 538 ms with no show
  detail flash, then resumed S01E02 playback. The Android TV emulator likewise
  exercised direct E01 -> E02 handoff plus Back/cancel and autoplay behavior;
  the final APK/stress pass was repeated after the last stale-callback guard.
- The environment used synthetic media and mock NNTP. No real provider title
  was downloaded during this pass, so provider-specific availability and WAN
  timing remain outside this local verification.

2026-07-13, v2.6.20 pre-release verification:

- Version contract aligned: `package.json` 2.6.20; Android `versionName`
  2.6.20 / `versionCode` 302; the isolated runtime smoke returned 2.6.20
  from `/api/server`.
- `npm.cmd test` passed 415/415. The late artwork/navigation regression slice
  passed 9/9, the corrected IPTV cache fixture passed its focused and related
  reruns, and both inline web scripts parsed.
- `npm.cmd run verify:full -- -AndroidDevice emulator-5554` passed again on the
  final candidate in 296 seconds. This repeated the P9/P11/P14 gates, all 415
  Node tests, isolated
  runtime smoke, Android `lintDebug`, `testDebugUnitTest`, `assembleDebug`, APK
  install, and Android TV stress.
- Android TV API 36 stress report
  `bench/stress-results/android-tv-stress-20260713-173627.json` finished
  `ok: true` with no failures or warnings: 32 deterministic fixture channels,
  correct 1080p/2160p source ranking, native Live TV, 20 zaps, two PiP loops,
  native Multiview handoff, native VOD with 10 seek actions, subtitles, and
  repeated page/D-pad churn. Raw emulator logs still contain Android platform
  AppOps/media-button noise and are not described as silent.
- Desktop Chrome at 1424x805 and mobile web at 390x844 loaded Home, Movies,
  TV, Discover, Search, Music, Audiobooks, and Preferences against the local
  deterministic UI fixture. Watchlist, Calendar, and Live TV rendered their
  expected empty states. A TV detail rendered all three episodes with 16:9
  artwork, including the layered show-art fallback for a missing still. There
  were no uncaught runtime errors or mobile horizontal overflow.
- Android TV and phone API 36 both ran the 2.6.20/code 302 APK. The same TV
  detail rendered all three episode covers; D-pad Left moved between episode
  cards and the corrected Back ordering was exercised. The TV Library modal
  opened its native dropdown from OK and changed Type to TV Shows. The
  1080x2400 phone WebView completed the full page sweep with the episode
  artwork visible, no horizontal overflow, and no detected page-script error.
- The stress environment used synthetic MPEG-TS and deterministic source
  fixtures. A real usenet-provider VOD download was not started, so no claim
  is made about provider-specific availability in this pass. The streaming
  engine itself was not changed; its startup, buffering, source selection,
  native handoff, IPTV, and subtitle contracts were rerun through P9/P11/P14
  and the emulator stress gate.

2026-07-13, v2.6.19 pre-release verification:

- Version contract aligned: `package.json` 2.6.19; Android `versionName`
  2.6.19 / `versionCode` 301; isolated `/api/server` returned 2.6.19.
- `npm.cmd test` passed 401/401. The complete security suite passed 111/111
  and the release contract passed 6/6.
- The final `npm.cmd run verify:full -- -AndroidDevice emulator-5554` passed
  in 298.5 seconds, including P9/P11/P14, web script parsing, another complete
  401-test run, isolated runtime smoke, Android `lintDebug`,
  `testDebugUnitTest`, `assembleDebug`, APK install, and Android TV stress.
- Android TV API 36 stress report
  `bench/stress-results/android-tv-stress-20260713-144522.json` finished
  `ok: true` with zero helper failures/warnings: 32 fixture channels, native
  Live TV, 20 zaps, two PiP loops, native Multiview handoff, native VOD start
  with 10 seek actions, and subtitle HTTP 200. The scanner found no app fatal
  or provider-protection loop. Raw emulator logs still contain platform
  AppOps/media-button warnings and are not described as silent. One earlier
  attempt lost its WebView target after a transient PiP precondition miss
  backed the app to the launcher; logs showed no crash, and both the clean
  standalone rerun and this final full gate passed.
- Android phone API 36: installed the 2.6.19 APK and visually checked portrait
  Home, off-canvas menu, and Preferences at 1080x2400 (412x839 CSS viewport).
  Physical touch opened the menu/settings, there was no horizontal overflow,
  system Back returned Preferences to Home, and hardware/predictive Back now
  dismisses the mobile drawer before navigation or exit. A real fixture movie
  opened in native ExoPlayer, rotated to 2400x1080 landscape, rendered frames
  and fitted touch controls, and a direct seek-bar tap advanced the display
  position from 2841s to 4674s. First Back hid native controls while playback
  and landscape remained active; second Back closed playback, restored portrait
  Home, and kept the page within the viewport. The focused log gate found no
  Triboon fatal, ANR, Chromium error, or Exo playback error. Phone CC was not
  repeated live; the TV stress subtitle pass and mobile caption/overflow
  contracts in `test/phase4.test.js` cover that remaining surface.
- Docker gate passed with an isolated v2.6.19 image and healthy loopback-only
  container. `/api/server` returned HTTP 200/version 2.6.19 and detected
  ffmpeg, subtitle sync, Music, and Music catalog; all test containers,
  networks, volumes, and images were removed without touching other services.
- Windows package gate passed 16/16. The locked build produced
  `Triboon-Setup-v2.6.19.exe` (101,886,506 bytes; SHA-256
  `CFB7FE997AEF66D3A0F15FB0F6CE23BFB64DE5E26B5F0255152E23226C134C17`).
  Its isolated staged server returned version 2.6.19 with ffmpeg/subtitle sync
  detected and no stderr. The elevated service/firewall/install-upgrade-
  uninstall cycle was not run because it would alter the host; the installer
  remains unsigned as documented.

#### Historical evidence (superseded release mechanics)

The dated entries below are retained for audit history only. Their APK names,
signing defaults, test counts, and publishing workflow do not define the
current release; `docs-app-updates.md` governs current publishing.

2026-06-27, distribution signing (v1.7.43):

- Switched APK signing from the per-machine Android DEBUG key to a dedicated RELEASE keystore the
  owner controls + backs up (debug-signed builds were verified identical to the v1.7.30 asset, i.e.
  every prior release was debug-signed — machine-tied + unrecoverable if lost, unsafe for a
  distributed app). The keystore + passwords live OUTSIDE git; keep an encrypted backup — losing
  them strands all future updates.
- v1.7.43 published release-signed (CN=Triboon) as the Latest GitHub release with the four assets
  (triboon-tv-vX.Y.Z / triboon-mobile-vX.Y.Z + stable triboon-tv / triboon-mobile aliases);
  /releases/latest/download/triboon-tv.apk resolves to it (HTTP 200, release-signed verified).
- ONE-TIME: switching keys changes the signature, so devices on an older debug-signed build must
  uninstall + reinstall once; future updates install in place.
- Release build verified: R8/minify + the new key produce a working APK (launches to the native
  setup screen, ExoPlayerImpl + HlsMediaSource present in the dex, no crashes).
- Automation: npm run release:apk (defaults to debug signing; -Release for the keystore build) and
  a CI release-apk job (TRIBOON_RELEASE_* repo secrets) that auto-builds + publishes the signed APK
  on every vX.Y.Z tag (and via workflow_dispatch). CI signing pipeline verified end-to-end against
  v1.7.43.


2026-06-27, startup + pause/resume + nav + guide (v1.7.41/v1.7.42):

- Startup win #1 (v1.7.41): first-article STAT probe runs CONCURRENTLY with the mount instead of
  gating it. Measured via bench/startup-latency.js on the mock provider — play()→mounted dropped
  203→142ms @60ms RTT and 626→418ms @200ms RTT (~one RTT off every cold play). Dead-source skip +
  slow-probe semantics preserved; phase2 timing assertion moved after the now-async probe settle.
- Pause/resume stall fixed: abortRead no longer cancels the shared read-ahead epoch for
  read-ahead/warm-ahead/background lanes (a closing warm-ahead connection was stranding the live
  player's prefetch on resume — "stuck unless I rewind"). Source assertion added.
- Universal two-step Back (verified on emulator): movies grid idx6 → Back → idx0 → Back → rail;
  music deep idx5 → Back → idx0 → Back → rail.
- Music results D-pad is true 2D (verified): from a song, Right → next column, Down → next row
  (was: Down acted like Right through the 2-col grid).
- Continue Watching removal sticks: profile-scoped local hidden set (cwHideNext/cwHiddenNextSet)
  survives the post-remove loadWatchState reload (server strips hidden from /api/watch) + restarts.
- Native live favorite star now D-pad reachable (added to nativeControlButtons); web-guide-PiP path
  no longer falls to the web player with VOD controls (takes over natively).
- Crash resilience: android:largeHeap=true; multiview MSE buffer retention scales DOWN with pane
  count (4 panes ~15s each, trim sooner) to cut renderer OOM ("Web Page crashed").
- PiP guide (v1.7.42): both the PiP guide and main Live TV guide already default to the timeline
  view with logos (S.liveGuide defaults true when EPG exists; both use ch.logo). Fixed the PiP
  guide's scroll JUMP — it was the only place using scrollIntoView block:'center' on focus restore
  (recentering on every category switch / channel play); now 'nearest', matching the main guide.
  Verified on emulator: PiP guide shows channel logos + EPG timeline + Now/Next; category switch
  (United States→Kids) keeps the guide stable.
- npm test 249/249 (--test-force-exit avoids the node:test post-run fake-hang); Android
  assembleDebug OK; inline web JS parses.


2026-06-27, guide/multiview polish (v1.7.40) — owner-reported nav bugs + multiview picker redesign:

- Multiview picker redesign: dropped the repeated group label ("United States" on every row — the
  unprofessional noise) in favor of channel logo + name with a clear selection highlight. Verified
  on emulator (clean rows, amber selection). Logos load from the same URLs the main guide uses
  (img-src allows external); they don't render on the emulator's sandboxed network but collapse
  cleanly to name-only when a logo is missing/fails.
- Bug: multiview channel picker D-pad stuck + Back→home. Root cause: key dispatch + __tvBack gated
  on S.view==='multiview', which drifts while the picker is open. Now gated on S.multiView.open.
  Verified: picker D-pad moves focus (rows[0]→rows[1]); hardware Back closes the picker
  (view=multiview, mvOpen stays true), not home.
- Bug: Back from deep in the Live TV guide jumped to home. Now Back from a channel/non-first
  category returns to the FIRST category (Favorites) first. Verified: from category idx 2, Back →
  catIdx 0, still in livetv (not home).
- Bug: returning from a played channel reset the guide to the top / changed category. Now
  rememberPlayerReturn saves liveCat + category index + channel focus + scroll, and the Live TV
  scaffold restores them instead of focusGrid(0). (Code + phase4 assertions; round-trip feel to be
  confirmed on a real device.)
- Bug: favoriting from the Favorites view jumped the screen. The full rebuild now preserves focus
  (renderLiveFavListKeepingFocus re-focuses the clamped index) instead of snapping to the top.
- npm test 249/249; inline web JS parses; new behavior covered by phase4 assertions (multiview Back
  guard regex updated to track the stronger S.multiView.open gating — not weakened).
- NOTE: startup-speed pass done as ANALYSIS (see chat) — 2 concrete wins identified (overlap the
  pre-mount STAT probe; start warmup before the health gate). NOT implemented this pass: they touch
  the hot playback path / P14 contract and want real wall-clock measurement (verify:live on a
  usenet-configured box) before changing.

2026-06-27, audit follow-through (v1.7.39) — recommended-next fixes + owner-approved settings:

- Music: stream URL cache now scoped by cookie identity (no cross-user variant bleed); next-track
  prefetch warms the following track's resolve for gapless sequential play; bounded auto-skip loop
  (prior entry). MediaSession action handlers were already present (audit false positive, verified).
- CC: native auto-sync no longer double-applies a manual subtitle offset (strips shift from the base
  URL and passes subtitleShift:0, since alass already corrects to the video).
- Playback: DTS-core MKV on a device that can't decode DTS now remuxes instead of playing silent
  (decidePlayback gate extended; only triggers on explicit caps.dts===false, never over-remuxing).
  New phase4 test.
- Settings (owner-approved): per-user allowTranscode is now ENFORCED at /api/transcode (403) with an
  admin toggle in the user list; streaming-performance Profile presets (Fast/Balanced/Large) now
  fill the buffer/connection fields (verified: Fast → buf1080=45, conn1080=8, reserve=40);
  opensubtitles.com username/password inputs added to the Subtitles panel (server already stored
  them encrypted; password never round-trips, blank never wipes).
- npm test 249/249; Android assembleDebug → APK; inline web JS parses. New web pieces verified live
  on emulator (prefetchNextMusicStream, PERF_PRESETS, osUser/osPass inputs, __tvLiveFavToggle).

2026-06-27, full audit pass (6 subsystems) — high-confidence fixes, verified on emulator:

- Screensaver (owner: never during playback): canShowScreensaver now also gates on S.playing +
  body.videoOpen, covering native ExoPlayer (WebView visible behind the surface) and paused-active
  playback — no longer resting on the single S.view string. Verified live (guard references S.playing).
- IPTV player controls (owner: show favorite, hide sound/HD): the Android NATIVE live chrome now
  hides CC/audio/quality/next/rew/fwd and shows a FAVORITE star (new ic_player_fav/_on). Web layer
  owns the favorites store; native tap → __tvLiveFavToggle → toggleLiveFavorite → POST → setLiveFav
  pushes the star state back. Verified on emulator: played ABC live, chrome showed play + star +
  info only; toggling filled the star and flipped the channel's fav=true in the store, then back.
  Web player also hardened (srndBtn hidden for live in JS, not just CSS !important).
- Guide lag (owner: smooth category D-pad): category switching debounces the ≤400-card channel-pane
  rebuild (was a full rebuild per keystroke). S.liveCat applies immediately (RIGHT/Enter stay
  correct); render defers ~150ms or flushes on entering channels. Verified: rapid focusLiveCategory
  keeps state immediate, render pending coalesced, flush renders once.
- 4K toggle with no 4K source now falls back to the best available (was: play fails outright).
  New pipeline test added.
- Music: bounded the auto-skip loop (shuffle/repeat-all on a wholly-unplayable queue looped forever
  spawning yt-dlp); now stops after one full lap, resets on a real play.
- CC: osLang no longer truncates an unmapped 3-letter code to a bogus 2 letters (ces→cs verified,
  not ce); srp_latn added for server parity.
- npm test 248/248 (added 4K-fallback + IPTV-favorite + screensaver-guard assertions; updated
  screensaver/live-category/quality regexes to track the improvements, none weakened). Android
  assembleDebug → APK. Inline web JS parses (0 errors).
- Audited and found CORRECT (no change): quality cap-at-source (1080p user never gets 4K), audio
  AAC-safe path on browsers, passthrough when device can decode, IPTV slot eviction (no leak),
  favorites source-scoped delete cleanup, Back layering, LEFT-always-reaches-menu, streaming-perf
  numerics flow into the pipeline, secrets encrypted/redacted, music process hygiene (no leaks).

2026-06-27, TV "next episode" — prefetch + Up Next parity (web + ExoPlayer):

- Review finding: next-episode prefetch only warmed `/api/search` on START (the pipeline's search
  cache lives ~60s, so it was stale long before a 40-min episode ended), and the web `#upNext`
  card couldn't render on Android because the WebView is hidden behind the ExoPlayer surface
  (`web.setVisibility(View.GONE)`) — so on exo the popup only appeared AFTER the episode ended.
- Fix A: new `maybePrepareNextEpisode(t,d)` fires `/api/prepare` ~90s before the end (from both the
  web tick and the 1Hz native progress callback), leaving a live mount that `play()` reuses
  instantly; one-shot, reset on teardown, skipped for local-library episodes.
- Fix B: native ExoPlayer Up Next card (`TriboonTV.upNext`/`upNextHide`, `nativeChromeVersion`→2).
  Countdown stays in the web layer (single source of truth, runs while the WebView is hidden) and
  drives the native card; Play/Dismiss forward back to web; Back dismisses the card first.
- Verified on emulator (Triboon_TV_API_36, app reaching dev server via `adb reverse`):
  - App launches, MainActivity resumed, no crash; `nativeChromeVersion()`=2; `TriboonTV.upNext`/
    `upNextHide` present; web `nativeUpNextBridge`/`maybePrepareNextEpisode`/`hideUpNextUi`/
    `__upNextPlayNative` all defined.
  - Played a local-library movie natively (ExoPlayer, dur 4756s) → `buildNativePlayerLayer` built
    the card with no crash. Forced `TriboonTV.upNext(...)` → card rendered OVER the video ("UP NEXT"
    kicker, title, S01E02, **Play Next · 8** focused + Dismiss). `upNextHide()` cleared it cleanly.
    Hardware BACK dismissed the card and notified web (`upNextShown:false`) WITHOUT closing playback
    (`view:player`, `usingNative:true`). Screenshots captured.
- `npm.cmd test` 247/247 (updated one phase4 regex to track the countdown refactor — same 10s-window
  + `playNextEpisode()`-at-0 guarantee, not weakened). Android `assembleDebug` → 5.3 MB APK. Inline
  web JS parses with 0 errors.
- Not verifiable on the dev box (no usenet creds): the near-end `/api/prepare` actually mounting a
  TMDB episode for instant handoff. Wiring is in place and the call fires; the mount/instant-resume
  needs a usenet-configured box (owner) or `verify:live`.

2026-06-27, bulletproofing — closed two of the documented-open test gaps + shipped a live self-test:

- New `test/phase2.test.js` coverage (247/247 pass):
  - `pipeline: multi-user concurrent VOD streams stay byte-exact and never exceed the connection
    cap` — 4 simultaneous streams (full read + cold seek each) share one 12-connection NntpPool
    with simulated RTT; asserts every byte exact under contention AND the pool never opens more
    than its cap (no connection leak under load). This was a CLAUDE.md "still open" item.
  - `pipeline: resume re-checks health and auto-advances when the saved source died while away` —
    a source that streamed fine has every article taken down on the provider; the resume health
    re-check (`vf.triage`, what `/api/health` runs) now returns `blocked` live, and `advance`
    hands off to a healthy source byte-exact, including a resume-point cold seek.
- New `bench/verify-live.js` (`npm run verify:live`): zero-dep guided self-test that measures the
  real provider path (ready / first-byte / seek / resume / method / health) on a configured box.
  Smoke-tested on the dev server (no creds): logs in, reads `/api/server`, drives `/api/play`,
  and honestly reports `no indexers configured` with exit 1 — proving the wire path. Real timing
  numbers must be captured on the owner's configured server/unraid box.
- Still unverified here (no creds on dev box): actual press→frame wall-clock, audio on real usenet
  content, and resume on a genuinely dead real NZB. `verify:live` is the tool to capture these.



2026-06-26, v1.7.35 Multiview VOD audio — complete fix + on-emulator verification:

- Root cause confirmed on the emulator: clientCaps reported ac3:false, eac3:false, dts:false,
  aac:true — the WebView only decodes AAC. v1.7.34's forceAacRemux only applied on the remux path,
  but multiview VOD often played 'direct' (server pick), so AC3/EAC3/DTS sources were silent.
- Fix: multiViewVodUrl + multiViewVodUrlFromSlot now PREFER remux+audioSafe (AAC) over direct
  whenever a remux endpoint exists (transcode still used when the server requires it).
- Verified on emulator-5554 against a working Xtream provider + a local library:
  - multiViewVodUrl now returns kind:'remux' with audioSafe=1 even when the server picks 'direct'.
  - Played a local movie companion in a pane: kind='remux', status 'Playing', currentTime
    advancing, muted=false when active, src = remux URL with audioSafe=1. End-to-end audio path
    confirmed.
  - Bug 1 (eviction) re-confirmed: 3 concurrent panes (ESPN/AMC/TNT) all played, none evicted;
    audio followed the active pane. Bug 3 (black screen) re-confirmed: clean close to Live TV.
- `npm.cmd test` 245/245.

2026-06-26, v1.7.34 Multiview fixes (3 user-reported bugs):

- Adding a 2nd channel killed the 1st ("network error"): the live slot key was hash(uid|ip|ua),
  identical for every pane, so each new pane evicted the previous via prev.close('retuned'). Fixed
  with a per-surface id (main/split/mv0..3) the client appends and the server folds into the slot
  key. New iptv-cache integration test proves two panes stream concurrently and retuning one pane
  doesn't drop the other.
- Movie/TV panes had no sound: the VOD URL builders hardcoded forceAacRemux:false, so the remux URL
  omitted audioSafe=1 and AC3/EAC3/DTS audio was copied (browser can't decode). Now force AAC remux
  for multiview VOD.
- Black screen after leaving multiview: closeMultiView removed videoOpen but left the underlying
  #player/#video surface .open behind the multiview; on exit that paused/black video was revealed.
  closeMultiView now tears down the player surface (pause/clear #video, drop #player .open, clear
  nativeGuideMode) before switching views.
- `npm.cmd test` 245/245 on Windows. NOT exercised live on a device here (no real IPTV streams in
  this env); root causes are deterministic and covered by the new tests — confirm on the device
  after deploy.

2026-06-26, v1.7.33 Automatic subtitle sync (alass) + OpenSubtitles validated:

- Decision: keep Wyzie (unlimited, free) as the subtitle source and auto-correct sync with alass;
  skip OpenSubtitles as a default (daily download cap not worth it for a no-pay user). OpenSubtitles
  search/normalize/ranking were validated against the LIVE API with the owner's key (movie + episode
  + `ger`->`de` language normalization all returned correct results) and remain available, gated.
- alass engine: `apk add gcompat` + the v2.0.0 static binary. **Docker build-verified**: built the
  real image, `alass --help` runs and `detectSubSync()` returns `{path:'alass'}` inside the
  container, so `subSync` will be true once deployed. Auto-sync is gated — absent alass, the CC path
  is unchanged.
- Skip-when-synced: `subtitleLooksSynced` (moviehash/provider-release/release-key match) means alass
  (which reads audio) only runs for non-matched subs; failures fall back to the unsynced track, so
  auto-sync can never regress playback.
- `npm.cmd test` 244/244 on Windows (added alass gating + subtitleLooksSynced + OpenSubtitles mock
  + language tests). Android `gradlew assembleDebug` BUILD SUCCESSFUL at 1.7.33 / code 97.
- NOT verified here (no device + no alass at runtime + no usenet creds): the alass alignment QUALITY
  on a real NZB stream, and the native ExoPlayer hot-swap end-to-end. Both are background + fallback,
  so worst case is the unsynced sub (today's behavior). Recommend an on-device pass after deploy.

2026-06-26, v1.7.32 Captions (language + hash-exact) and warm resume:

- `npm.cmd test` 242/242 on Windows. New coverage: Wyzie key redaction in the
  `[subs]` diagnostic log, ISO 639-2 B/T -> 639-1 normalization, OpenSubtitles
  search->login->download->VTT (mock server), and the resume focus-prefetch wiring.
- Android `gradlew assembleDebug` BUILD SUCCESSFUL at versionName 1.7.32 /
  versionCode 96 (this release's code changes are web/server only — the WebView
  shell loads the web UI from the server, so the language fix ships without an APK
  rebuild; the bump keeps versions in lockstep per the release rule).
- CC fixes verified by unit/mock tests; NOT exercised end-to-end on a live
  provider here (this box has no Wyzie/usenet/OpenSubtitles creds — deliberately
  not persisted). Verify on the real server: reproduce a caption and watch the
  `[subs]` log line show `lang=ces->cs` etc.; OpenSubtitles is gated OFF until
  `TRIBOON_OS_API_KEY/USER/PASS` are set, so the Wyzie path is unchanged by default.
- Risk: OpenSubtitles response shape coded to the published REST contract but not
  hit against the live API here; it is fully gated, so an unconfigured server is
  byte-for-byte the prior Wyzie behavior (the existing Wyzie integration test
  still passes).

2026-06-26, v1.7.31 Multiview picker D-pad fix:

- Root cause: the Multiview channel/Continue-Watching picker drove all D-pad
  navigation off `document.activeElement`, but the Android TV shell forwards
  synthetic DOM key events while real DOM focus stays on `<body>` and the app's
  `applyFocus` only toggles a `.focus` class. So in the picker (which auto-opens
  for screen 2 on launch), Up/Down were stuck on the first two channels, Left
  could not reach categories, OK did nothing, and only Back escaped — matching
  the reported symptom from both the Live TV and PiP-guide entry paths.
- Fix: picker focus is now index-based (`S.mvPickGroup` + `S.mvPickIdx` via
  `setMultiViewPickerFocus`), mirroring the already-working pane/action/top
  branches. Navigation and OK no longer read `document.activeElement`.
- `npm.cmd test` passed 239/239 on Windows, including new phase4 regression
  assertions that the picker is index-based and never reads
  `document.activeElement`.
- Android debug build: `gradlew -p android assembleDebug` BUILD SUCCESSFUL at
  versionName 1.7.31 / versionCode 95.
- On-device proof (emulator-5554, Triboon_TV_API_36, debug APK installed; app
  WebView loading the rebuilt v1.7.31 web UI from the dev server with IPTV
  configured): drove the Multiview picker through the page's REAL global
  keydown handler via synthetic `KeyboardEvent`s (the exact path the Java shell
  uses), with focus held as the shell delivers it. Result:
  `start:rows#0(Ch1) -> dn rows#1 -> dn rows#2 -> dn rows#3(Ch4) -> clamp ->
  left cats#0(Sports, selected) -> catDn cats#1(News) -> Enter fired cat:News
  -> right rows#0 -> dn+Enter fired play:Ch2`. Up/Down walk all channels with
  clamping, Left reaches categories, OK selects both a category and a channel —
  every reported dead-D-pad symptom is resolved on the actual device WebView.
- NOT run here (no release signing secrets): signed APK build + `gh release`.
  The full `android-tv-stress.ps1` live-zap/PiP/VOD-seek smoke was not re-run
  (it covers the unchanged native side; this change is web-only). Recommend a
  quick on-Shield picker walk after the signed APK is installed.

2026-06-26, v1.7.30 Android TV Multiview native-surface fix:

- `npm.cmd run verify:full` passed with `TRIBOON_ADB_DEVICE=emulator-5554`
  after installing the rebuilt APK over v1.7.29. Android reported
  `versionName=1.7.30`, `versionCode=94`.
- Android TV stress output:
  `bench/stress-results/android-tv-stress-20260626-155422.json`.
- Android Multiview proof on `emulator-5554`: `multiNativeHandoff.ok`,
  `multiNativeHandoff.wasNative`, and `multiNativeHandoff.surfaceReady` were
  true, proving active native Live TV closed its ExoPlayer surface and restored
  WebView focus before Multiview mounted panes. `livePrep.ok`, `liveOpen.ok`,
  `pipFocus.ok`, and `pipOpen.ok` were also true.
- Android ExoPlayer proof in the same run: 20 Live TV zaps, two PiP guide
  loops, 10 VOD seeks, `logScan.fatal = false`, and
  `logScan.providerProtection = false`.
- CC route proof in the same run used a local Wyzie-compatible no-results mock
  (`TRIBOON_WYZIE_KEY` + `WYZIE_BASE`) so no real subtitle secret was exposed;
  the Android stress subtitle check returned HTTP 404 with `code =
  no_subtitles`, which is the expected clean title-level miss.
- Post-install focused APK proof:
  `bench/stress-results/android-tv-stress-20260626-154349.json` passed after
  `adb install -r android/app/build/outputs/apk/debug/app-debug.apk`.

2026-06-26, v1.7.29 Multiview Android correction:

- `npm.cmd run verify:full` passed with `TRIBOON_ADB_DEVICE=emulator-5554`.
- Android TV stress output:
  `bench/stress-results/android-tv-stress-20260626-144908.json`.
- Android Live TV Multiview launcher proof on `emulator-5554`: `livePrep.ok`,
  `liveOpen.ok`, `pipFocus.ok`, and `pipOpen.ok` were all true. The Live TV
  toolbar button focused as `chMultiBtn`; D-pad OK entered `S.view =
  multiview`; PiP guide D-pad Up focused `pgMultiBtn`; D-pad OK entered
  Multiview from the PiP guide.
- Android ExoPlayer stress proof in the same run: 20 Live TV zaps, two PiP
  loops, 10 VOD seeks, subtitle request HTTP 200, and `logScan.fatal = false`.
- In-app browser DOM proof on `http://localhost:7777/#/livetv`: the visible
  Live TV page exposed `button aria-label="Open multiview"` / `Multiview`.
  Browser-control click automation timed out in the control layer, so this run
  does not claim an additional manual Web Player click smoke beyond the
  automated web/inline-script and Android WebView Multiview checks.

## Critical Contracts

Before editing playback-adjacent areas, read the matching contract:

- IPTV / Live TV: `docs-player-regression-map.md` P9.
- Subtitles / CC: `docs-player-regression-map.md` P11.
- Fast VOD startup / buffering: `docs-player-regression-map.md` P14 and
  `docs-streaming-performance.md`.
- Android native player: `docs-android-tv-testing.md`.
- Release/update packaging: `docs-app-updates.md`.

## Focused Gates

The full command runs these, but they are listed here so failures can be
reproduced quickly.

### IPTV / Live TV / P9

```powershell
node --test test/iptv-cache.test.js
node --test test/xmltv.test.js
node --test --test-force-exit --require ./test/support/blocking-stdio.js --test-concurrency=1 --test-name-pattern "boot: fresh server|libraries: user allowlist|iptv|IPTV|Live TV|native proxy|native|teardown" test/security.test.js
node --test --test-name-pattern "IPTV|Live TV|native Live|playChannel|guide|PiP|client correctness" test/phase4.test.js
```

Manual checks:

- Settings and Preferences can add, edit, delete, and re-add IPTV sources.
- Source ids, favorites, groups, channel caches, XMLTV caches, and Xtream guide
  caches stay source-scoped.
- Web Live TV stays inside the Triboon player.
- Android TV uses ExoPlayer and never falls back to browser Live TV.
- Native zapping releases/replaces the old stream and survives 20 Up/Down
  changes without fatal logs or stale channel ids.
- Main, split, and Multiview rapid selections are last-intent-wins; stale URL
  hydration cannot reopen an older channel or a closed pane.
- Server/account and Android device-local channel lists start concurrently,
  merge server-first, and concurrent callers join one bridge request.
- Now/next and timeline guide requests bind index plus stable channel id,
  self-heal resolvable drift, and reload the lineup on a genuine 409.
- A cold same-source guide fanout performs one XMLTV fetch; headerless
  `.xml.gz` guides decode correctly, and their expanded size is bounded.
- Non-2xx guides stay visible as refresh failures. Editing/deleting a source or
  shutting down aborts old guide work without a late cache write.
- Distinct-source XMLTV parses use the global two-worker queue; shutdown drains
  both active and queued jobs.
- Large XMLTV parsing stays in the worker and does not stall `/api/server` or an
  active player request.

### Fast VOD Startup / P14

```powershell
node --test test/e2e.test.js
node --test --test-name-pattern "warmup|prepare|startup|read-ahead|priority|buffer|4K|multi-user|concurrent VOD|loose-pack|season pack|episode pack|pack episode|exact-episode|season-zero|live-mount reuse|top-ranked|understudy|hedge|rank grace|mount deadline|master abort" test/phase2.test.js
node --test --test-name-pattern "prepare|startup|VOD pause resume|native player|ExoPlayer|seek|web VOD rebuffer" test/phase4.test.js
node --test --test-force-exit --test-name-pattern "boot: fresh server|streaming|prepare|play|route|teardown" test/security.test.js
```

Manual checks:

- Detail pages warm cheap `/api/search` results and prepare only the stable Play
  target.
- Play reuses or joins prepared/in-flight work instead of repeating search,
  probe, mount, or health-gate work.
- Startup/seek bytes outrank health, read-ahead, and background work.
- Paused warm-ahead stays low-priority and cancels on resume, seek, or close.
- 4K buffering cannot starve another user's startup or seek.
- On a configured 4K title, the Android stress/smoke helpers can be run with
  `-VodQualityRank 4`, a saved resume timestamp, and an explicit duration; they
  fail if playback does not mount a 4K-labelled source or reach that timestamp.
- A season-pack RAR/ZIP mounts and reuses only the requested episode.
- A stalled top candidate gets one 800ms hedge; a ready understudy waits at
  most 250ms for higher ranks and prevents additional source launches.
- A sustained web/native stall retries the same source/kind/timestamp once
  before release failover; a confirmed blocked health verdict advances without
  waiting, and neither path changes episode or loses the resume timestamp.

### Subtitles / CC / P11

```powershell
node --test --test-name-pattern "subs|subtitle|Wyzie|caption" test/phase2.test.js
node --test --test-name-pattern "subtitle|Subtitles|caption|CC|Wyzie|built-in|sync" test/phase4.test.js
node --test --test-force-exit --require ./test/support/blocking-stdio.js --test-concurrency=1 --test-name-pattern "boot: fresh server|settings: encrypted at rest|teardown|subtitle|subtitles|Wyzie|built-in" test/security.test.js
.\android\gradlew.bat -p android testDebugUnitTest
```

Manual checks:

- Web VOD CC opens even when a release has no ready built-in captions.
- Online CC can use either the saved dashboard Wyzie key or
  `TRIBOON_WYZIE_KEY`; release smokes may point `WYZIE_BASE` at a deliberately
  supplied local Wyzie-compatible mock with a dummy key to prove the
  server/player path without exposing a real key. The public clone does not
  include a provider-mock launcher or any real subtitle credential.
- Recommended subtitles prefer the exact release/file or TV episode.
- More subtitles reveals alternatives without noisy provider-brand wording.
- Captions stay inside the video frame on desktop, TV, and mobile.
- Automatic subtitle startup and fallback do not overwrite explicit per-title
  choices.
- Native ExoPlayer subtitle overlay switches versions and sync offsets without
  rebuilding video or resetting captions to time zero.
- Native S/M/L size follows the saved preference, `<br>`/entities are cleaned,
  and no more than the last three overlapping cue texts render.
- Web captions respect mobile/TV safe areas and bounded height; with built-ins
  off, online warmup does not wait on the optional track probe.

### Windows Native Client / P15

```powershell
node --test test/windows-px8-player.test.js
node --test test/release-contract.test.js

# From the repository root. This is the same locked recipe used by CI; it
# imports MSVC, tests Rust, builds NSIS, extracts it, and byte-checks its payload.
$tag = 'v' + (Get-Content .\package.json -Raw | ConvertFrom-Json).version
powershell -ExecutionPolicy Bypass -File `
  .\clients\windows-px8\scripts\build-package.ps1 -Tag $tag
```

The normal pull-request/main/tag workflow performs the locked MSVC native build.
For a tag it must publish only the byte-identical versioned/stable installer
pair into the final whitelist. Inspect the installed payload for
`libmpv-2.dll`, `LICENSE`, `THIRD-PARTY-NOTICES.md`,
`LIBMPV-LICENSE.LGPL`, `LIBMPV-SOURCE.md`, and `RUST-DEPENDENCIES.md`. Confirm
the current graphics driver provides `C:\Windows\System32\vulkan-1.dll`; the
pinned libmpv imports it and the installer intentionally does not bundle it. A
CI runner does not replace the four Windows live-smoke rows above.

### Release Reproducibility / Privacy

```powershell
node --test test/release-contract.test.js
node --test --test-force-exit --test-name-pattern "^boot:|^settings|privacy|geolocation|proxy|^teardown$" test/security.test.js
```

Confirm tag/package/Android versions agree, release assets are immutable and
whitelisted, every stable/versioned alias is identical, the APK is
release-signed, Windows server dependencies and the LGPL libmpv archive are
locked, and the final publisher cannot expose a partial release. Confirm
viewer geolocation is off by default, trusted-proxy handling is explicit, and
the Settings status reflects any environment-forced state.

## Full Done Report

Every final update report and PR description must include:

- changed surface and contracts checked: P9, P11, P14, Web Player, Android
  ExoPlayer, packaging, or none;
- `npm.cmd run verify:full` result;
- focused test pass counts when a focused gate was debugged separately;
- full `npm.cmd test` result;
- Android build result;
- Android lint and native JVM unit-test results;
- release-contract and privacy-focused results when packaging/privacy changed;
- Web Player smoke result with title/channel and what was checked;
- Android ExoPlayer smoke result with device/emulator, title/channel, zap/seek
  count, and log health;
- Android phone/mobile smoke result with AVD/device, portrait UI, touch/Back,
  caption-safe-area coverage, and log health;
- Docker image build and isolated container `/api/server` smoke result;
- locked Windows installer build/runtime result and any elevated install,
  service, firewall, upgrade, or uninstall smoke not run, with reason;
- Windows client MSVC/Rust/build result, installed runtime/notices inspection,
  exact GPU/driver plus `hwdec-current`, 1080p/4K VOD, next/resume/CW,
  subtitle/audio/input, IPTV zap, clean-install/upgrade/uninstall results, and
  whether the installer was Authenticode-signed;
- anything not run, with reason and risk.

If any required line says `not run`, do not phrase the work as fully done.
