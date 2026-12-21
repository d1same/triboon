# Triboon Player Regression Map

This map exists to stop repeated fixes from drifting apart. Every playback fix
must update the contract, code paths, and verification row below before it is
called done. For multi-user VOD capacity, provider connection budgeting, and
read-ahead tuning, `docs-streaming-performance.md` is the detailed reference and
contract `P14` is the regression anchor.

## Live TV Source Topology

This is the required ownership path for IPTV fixes. Do not patch a playback path
without checking whether the problem belongs to source settings, per-source
caches, aggregate channel ids, guide lookup, browser remux, or Android native
playback.

```mermaid
flowchart TD
  Settings["Settings UI\nweb/index.html"] --> SourcesApi["/api/iptv/sources\nlist/add/delete"]
  SourcesApi --> EncSettings["encrypted settings.iptvSources"]
  EncSettings --> SourceResolver["iptvSourcesFromSettings\n+ legacy default fallback"]
  SourceResolver --> UserFilter["iptvSourcesForUser"]
  UserFilter --> PerSourceLoad["loadIptvChannelsForSource"]
  PerSourceLoad --> SourceCaches["iptvcaches[sourceId]\nepgcaches[sourceId]\nxtreamepgcaches[sourceId]"]
  PerSourceLoad --> XmltvWorker["server/xmltv.js + worker\nbounded carried-channel parse"]
  XmltvWorker --> SourceCaches
  PerSourceLoad --> Aggregate["aggregateIptvChannels\nsource-scoped idx/id"]
  Aggregate --> ChannelsApi["/api/iptv/channels"]
  SourceCaches --> GuideApi["/api/iptv/guide\n/api/iptv/epg/:idx\nindex + stable cid"]
  Aggregate --> NativeApi["/api/iptv/native/:idx"]
  Aggregate --> WebApi["/api/iptv/stream/:idx"]
  NativeApi --> Android["Android ExoPlayer\nTS/HLS then remux fallback"]
  WebApi --> Browser["Browser MSE\nserver fMP4 remux"]
  SourcesApi --> DeleteCleanup["delete cleanup\nruntime maps + source disk caches\n+ favorites/groups"]
  UserPrefs["Preferences\naccount IPTV source"] --> UserApi["/api/me/iptv/sources"]
  UserApi --> SharedSourceModel["Encrypted server source\nownerUserId + one-user visibility"]
  SharedSourceModel --> ChannelsApi
  AndroidPrefs["Preferences\npersonal IPTV on this device"] --> AndroidStore["Android private prefs"]
  AndroidStore --> DeviceLoad["device-side Xtream/M3U load"]
  PerSourceLoad --> ConcurrentLoad["server/device loads\nstart concurrently"]
  DeviceLoad --> SingleFlight["one in-flight Android\nbridge request"]
  SingleFlight --> ConcurrentLoad
  ConcurrentLoad --> LiveMerge["web Live TV rows\nserver-first merge"]
  LiveMerge --> Android
```

IPTV fix checklist:

1. Confirm the source id is preserved from Settings to channel rows.
2. Confirm the channel id and group labels are source-scoped when more than one
   playlist is active.
3. Confirm delete removes runtime caches, persisted source caches, and
   source-prefixed favorites/groups.
4. Confirm web zapping closes the previous MSE fetch/remux before opening the
   next channel. Main, split, and Multiview surfaces must also reject stale
   hydration responses with independent monotonic tune epochs.
5. Confirm Android native zapping releases the previous ExoPlayer stream before
   opening the next provider URL.
6. Confirm provider errors are sanitized and do not log credential URLs.
7. Confirm server IPTV URL opens use the shared SSRF guard: Node fetches pin
   DNS with the validated lookup, and ffmpeg browser-remux receives a pinned IP
   URL plus original `Host` header with redirects disabled.
   Pinned-address failures in the native proxy must rotate to the next resolved
   address in the same request before surfacing a player-visible failure.
8. For account personal IPTV, confirm Preferences -> Live TV is discoverable
   before any playlist exists, browser clients can add/remove M3U or Xtream
   sources through `/api/me/iptv/sources`, the source is visible only to that
   user, and stream URLs bind both channel index and channel id.
9. For Android device-only IPTV, confirm "Save on this device only" appears
   only when the Android bridge exists. Confirm the source is encrypted in Android
   Keystore-backed private storage and device-local only: the server never
   receives credentials, favorites use local storage, Xtream and M3U channel
   rows plus guide rows reuse the encrypted 24-hour TV cache, XMLTV batch
   requests reuse one downloaded guide file, guide fetches skip negative/device
   channel indexes, and ExoPlayer/device subtitle fetches use pinned provider
   addresses with the original `Host` header. Hostname HTTPS device-local IPTV
   belongs in the server/account source path until the Android shell has a TLS
   pinning socket stack.
10. Confirm server/account and device-local channel loads begin concurrently,
    merge deterministically server-first, and concurrent callers join one
    Android bridge request rather than replacing its callback slot.
11. Confirm now/next and timeline guide memo/request keys bind each mutable
    channel index to its stable source-scoped id. Resolvable index drift must
    self-heal; an identity that disappeared returns 409 and reloads the lineup.
12. Confirm large XMLTV parsing runs in the bounded worker, retains only carried
    channels, keeps the HTTP/player event loop responsive, and can serve a valid
    stale cache while background refresh runs.
13. Confirm user and admin IPTV Settings show saved playlist status first and
   keep server/username/password fields collapsed until Add playlist is chosen.
   Saved playlists must be editable from the list. Edits reuse the same source
   id, keep saved sensitive fields when edit inputs are blank, clear that
   source's channel/guide cache, and never create a duplicate playlist.
14. Run `test/iptv-cache.test.js`, `test/xmltv.test.js`, and the focused
    `test/phase4.test.js` IPTV client-correctness test; run
    `test/security.test.js` when routes, tokens, logging, or credentials are
    touched.

## Contracts

### Live TV Player Controls And Multiview

- Web Live TV has its own player control personality. It hides VOD-only
  subtitle, audio-language, surround, and quality controls, then shows channel
  favorite in the player. Movie and episode playback must keep the full VOD
  control row unchanged.
- Multiview is launched from Live TV guide surfaces, not from the movie/show
  player chrome. The Live TV grid and the in-player Live TV guide expose a
  Multiview action that opens a separate viewing surface seeded with the current
  channel and an immediate picker for the next pane. Those launchers should stay
  icon-led and styled like the rest of the app chrome, while Multiview close
  controls use recognizable icon buttons instead of text-only pills. Android TV
  exposes the Multiview launchers in D-pad order, but enters the guarded
  WebView/server fMP4 surface only when MediaSource is available. Unsupported or
  direct calls fail closed before any browser pane is mounted; see the Android
  contract below.
- Browser Multiview uses the existing server fMP4 remux path with isolated
  MediaSource state per pane. It supports two, three, or four screens:
  two screens are side-by-side, three screens use one featured pane plus two
  smaller panes, and four screens use a 2x2 grid.
- Audio remains single-focus. D-pad left/right/up/down moves the highlighted
  pane according to the active layout, hover/focus also moves the active audio
  pane, and only that pane is audible. OK on an empty pane opens the picker. OK
  on a filled pane opens pane actions: Live TV panes show fullscreen/return,
  swap screen, change channel/title, and close screen; movie/show companion
  panes add Back 10s, Play/Pause, and Forward 30s before those actions. The
  change action opens the picker for that pane, so channel replacement is
  remote-first instead of add-only. The swap action enters a target-pick mode;
  choosing another visible screen swaps visual positions only, so a 3-screen
  secondary pane can become the featured pane without remounting either stream.
- Browser Multiview fullscreen is an internal zoomed-pane state, not the shared
  movie/show player or native fullscreen. The selected pane fills the Multiview
  surface without remounting streams; Back/Escape or the fullscreen action
  returns to the 2/3/4 grid.
- Multiview is capped at four screens. Each active pane can consume a provider
  stream, so higher layouts must be treated as a deliberate extra-stream choice.
  If one pane fails because a provider, source, or browser refuses the stream,
  that pane shows the failure while the other panes keep playing. Provider
  `429`/rate-limit failures must be explained as likely IPTV account stream
  limits, not as Triboon blocking the extra pane.
- The picker includes Continue Watching as a companion source. Browser
  Multiview may carry the currently playing movie/episode into the first pane or
  mount one Continue Watching movie/show into another pane through the normal
  source-selection path. Limit VOD companion playback to one pane until the
  capacity model accounts for extra NZB mounts, health gates, read-ahead,
  remux, and transcode work. VOD pane transport controls save progress like
  cleanup does; direct panes seek inside the video element, while remux and
  transcode panes rebuild that pane's playback URL at the requested timestamp
  instead of trying to seek inside the fMP4 segment.
- Favorites still follow the source-scoped P9 model: server/account channels use
  `/api/iptv/fav`, while Android device-local personal channels use local
  encrypted-device identity plus local favorites.
- Android normal Live TV remains native ExoPlayer-only, but Multiview is a
  deliberate separate surface. Android TV exposes the Live TV and PiP guide
  Multiview buttons in D-pad order, then enters the browser/server fMP4
  Multiview path only when that Android WebView reports MediaSource support.
  When Multiview is opened from active native playback, Android must first hide
  the ExoPlayer layer, restore WebView focus, and fire
  `__tvNativePlaybackSurfaceReady`; the web launcher waits for that callback
  before mounting panes. A slow provider/codec `ExoPlayer.release()` must run
  after this visible-surface acknowledgement so it cannot hold an opaque native
  layer over an otherwise-ready Multiview page. If MediaSource is unavailable,
  Multiview fails closed before mounting any pane.

#### Companion Screen Direction

- The long-term model can become a fuller universal companion screen after
  capacity accounting exists for multiple non-live panes. Live TV panes are
  bounded by provider streams and remux work; each VOD pane can create another
  NZB mount, health gate, read-ahead window, remux, or transcode.
- Longer-term Android Multiview can move to native Media3 surfaces with memory
  and decoder tests, but the current tested path is the explicit WebView fMP4
  surface entered from Multiview only.

### Episode Replacement Ownership

P4 handoffs are playback-scoped. Every browser media handler, asynchronous
subtitle preflight, and Android terminal/control callback must validate the
playback identity/token that opened it; queued work from the replaced episode
cannot close, seek, reconfigure, subtitle, or advance the new player. Rolling updates accept an older APK's zero-token
callback. A new APK using an older web shell must close its native surface
before revealing that shell's Up Next UI.

For iOS, play two local episodes in sequence from both a fresh start and a
resume point. Press Next and check that the second title, picture and clock
advance on the same player surface. The series page must stay hidden until
Close. A delayed end event or track lookup from the first episode must not
affect the second. Check `test/apple-client.test.js` and the TriboonCore
episode replacement test alongside the simulator run. Once the episode list
loads, the final episode must have no Next button. Another encode of the
same episode does not count as its successor. Keep a playable next season
reachable even when the episode menu is truncated. If the next episode
becomes unavailable, show the reason and keep the current player open.

On tvOS, resume a movie, seek forward, pause, hide the controls with Menu
and exit. Compare the saved time with the player clock, then launch the
movie again from Continue Watching. Repeat after a deliberate rewind.
A loading frame or earlier HLS keyframe must not roll back the saved
position. A late Home response must not replace the newer watch rows.

On Apple TV, use Next on a local show and verify the next library file
plays. Reopen the last episode through Continue Watching. Confirm that
Next is hidden, Episodes still opens, and the episode numbers are readable
both when focused and when marked Playing. Select the first episode again
and check that Next returns and that Back goes to the expected screen.
Pause during the last 25 seconds for at least 18 seconds. The countdown
must follow the video clock, disappear after rewinding out of that window
and advance automatically only when AVPlayer reports the end. Play Next
can still skip ahead. Cancel must prevent the automatic change.

| ID | Contract | Code paths | Verification |
| --- | --- | --- | --- |
| P1 | VOD D-pad uses full player controls: Up arms seek-bar mode, Down returns to buttons, Left/Right move between visible buttons when the button row is active, and Left/Right scrub only from the seek bar/seek mode or the hidden video surface. Mobile web seeking must also be first-class: the seek bar has a 44px touch target, supports tap-and-drag pointer preview, and commits one quiet seek on release. Only the active seek may show a web preview. Committing the seek or leaving playback clears the image and invalidates delayed loads so captions and the next title stay unobstructed. The info/stats control is the last player button in both web and native order so CC/audio/quality/fullscreen stay grouped before diagnostics. When native ExoPlayer chrome auto-hides, logical focus parks back on the seek bar so the next hidden Down press reveals the button row with Play/Pause focused instead of opening episode rows or inheriting stale focus. Back follows TV-player convention: sheets close first, episode strip closes next, visible native controls hide next, and only a later Back leaves playback for the movie/show details page. Native remux/transcode seek must request a server-side remount even when ExoPlayer reports the current segment as non-seekable, and the native seek bar must stay focusable whenever `nativeCanSeekVod()` is true, including after auto-playing the next episode. User seek/skip is visually quiet: the full preparing loader is startup/failover-only, web remux/transcode source swaps hold the last rendered frame, and Android native remux/transcode seeks reuse the active ExoPlayer surface instead of releasing/recreating it. Live TV stays separate: Up/Down changes channels, and the visible chrome is for pause/guide/settings controls, not VOD seeking. Web and native players must expose a D-pad reachable stats button that shows basic support data without blocking playback: player path, quality, file/source label, movie/episode file size, position/buffer, video/audio format, dropped frames when available, and bandwidth/bitrate estimates in Mbps, not kbps. | `android/app/src/main/java/app/triboon/tv/MainActivity.java` native chrome, `dispatchKeyEvent`, `onKeyDown`, `onKeyUp`, `nativeHideChrome`, `dismissNativeChromeForBack`, `parkNativeHiddenFocusOnSeek`, `moveNativeVerticalFocus`, `moveNativeControlFocus`, `handleNativeSeekBarKey`, `nativeCanSeekVod`, `nativeSeekBy`, `requestNativeVideoSeek`, `zapNativeLiveChannel`, `showNativeStatsSheet`, `nativeStatsJson`; `web/index.html` `seekTo`, `previewSeekThumb`, `hideSeekThumb`, `clearPlaybackTimers`, `beginSeekPointer`, `moveSeekPointer`, `endSeekPointer`, `showSeekHoldFrame`, `hideSeekHoldFrame`, `startSource`, `__tvNativeVideoSeek`, `__tvNativeVideoStats`, `collectPlayerStats`, `togglePlayerStats`, `tryNativeVideoPlayer`; `bench/android-tv-smoke.ps1` | `test/phase4.test.js` including the late seek thumbnail regression, browser seek with captions and a title switch, Android D-pad smoke |
| P2 | Live TV D-pad is channel-first: Up goes to next channel, Down goes to previous channel, and VOD-style seeking is hidden. Native Live TV must stamp web player state as `type: 'live'` before playback starts, or the zap callback has no safe channel list to use. Native Live TV chrome shows the channel title once in the top-left player metadata cluster with one `LIVE` badge beside it, and the clock alone in the top-right; it must not duplicate the source/title in the bottom controls or show another `LIVE` label in the seek row. | `MainActivity.java` `zapNativeLiveChannel`, `startNativePlayback`, `updateNativeChrome`, `web/index.html` `setNativeLivePlaybackState`, `tryNativeLivePlayer`, `__tvNativeLiveZap`, `zapChannel` | `test/phase4.test.js`, Live TV smoke |
| P3 | Native VOD timeline always has stable duration behavior. If ExoPlayer has not reported duration yet, the native player uses the web-side known duration until Exo catches up. Native remux/transcode handoff must declare `video/mp4` so ExoPlayer does not waste startup time sniffing fMP4 streams. Android playback capability claims must come from the native Exo/MediaCodec bridge and be merged into `/api/play` caps, not inferred from WebView alone. Those caps include RAM/device class, Dolby Vision support, and real HDMI/ARC/eARC audio-output encodings (`ac3`, `eac3`, `eac3Joc`, `dts`, `dtsHd`, `truehd`, `passthrough`, `audioOutput`). Onn-class/low-memory Android TV boxes stay conservative even if a decoder is exposed; Shield-class/eARC-capable devices may direct-play compatible MKV TrueHD/Atmos/DTS-HD sources when the sink reports passthrough support. | `web/index.html` `clientCaps`, `nativePlaybackCaps`, `tryNativeVideoPlayer`, `nativeMimeForKind`; `MainActivity.java` `nativePlaybackCaps`, `buildNativePlaybackCaps`, `nativeAudioSinkCaps`, `nativePassthroughAudioDevice`, `nativeTotalRamMb`, `nativeConservativePlaybackDevice`, `nativeKnownDurationMs`, `nativeDurationMs`, `updateNativeChrome`, `buildNativeMediaItem`; `server/index.js` `parseCaps`, `budgetAndroidTvCaps`, `playbackPolicyFor`; `server/transcode.js` `decidePlayback`, `releaseLosslessAudioDirectOk`, `audioCopyOk` | `test/phase4.test.js`, Android native seek/audio-passthrough smoke |
| P4 | Finished playback returns to the right detail page: movies return to movie details, episodes show Up Next when available, and final episodes return to show details. TV episode players show the show title with season/episode metadata as a separate subline. On web and Android native playback, that title and episode subline belong in the top-left player metadata cluster beside the Back button; the bottom controls stay reserved for seek, playback buttons, episode strip, and sheets. Up Next is a small Next Episode chip plus X. It appears in a file-based credits window (`upNextLeadSeconds`: last 2.8% of the playing file, floor 30s, cap 90s) of a genuine episode end (`isGenuineEpisodeEof`, no source-swap). TMDB runtime is only a stub check: a file at least 65% of the listing is the episode. No per-show list and no 22/30/60 minute buckets. The chip sits clear of the seek bar while player controls are visible, above the OSD/chrome so mouse, tap, and D-pad all reach Next and X on web, Android, and Windows. Left/Right choose Next/X, OK/Enter activates the focused control, and Back dismisses. It must not use the old 35-55s credits guess. Autoplay arms the 10s countdown only in the last 10 seconds, as a bar under the label so it never covers the text; dismiss is sticky for that episode. The next episode still warms via `/api/prepare` in the last 120 seconds (`maybePrepareNextEpisode`). Play Next, details Play, and trailer Play must join that finished mount instead of searching indexers again or resetting to a cold Finding-source start. Native progress still uses `__tvNativeVideoProgress` rather than waiting for ExoPlayer `STATE_ENDED`. Reaching EOF shows the same Play/X choice instead of jumping or closing, unless the viewer already dismissed. Manual Play Next, automatic next, and episode-strip selection are direct player-to-player replacements: tapping Next covers immediately, the old frame or native loading surface remains topmost before local lookup/search/mount awaits, Android must not reveal the next title at 00:00 before that stream is actually playing, and the show detail page must never become visible between episodes. That popup must not start earlier than the 10-second choice window, because a 10-second countdown shown at 45 seconds remaining skips the end of the current episode. For D-pad episode playback, Down from the control row opens an animated current-season thumbnail strip with the current episode selected; the first tile is About, and Left reaches it. Cards show a larger borderless, rounded 16:9 still first and the episode name below it, not over the image. Left/Right changes episode focus, OK plays through the normal episode play path, Up/Back returns to controls, and Android native ExoPlayer receives the same episode choices through `updateNativeEpisodeChoices`. Movie Down opens the in-player About card instead of a strip. About is also a VOD chrome button next to Guide (not the stats/info button). Back closes About without leaving playback. Android D-pad episode-strip smoke covers this. | `web/index.html` `beginPlaybackTransition`, `openPlayer`, `episodePlayerMeta`, `updatePlayerMeta`, `getPlayerEpisodeContext`, `prepPlayerSeasonEpisodes`, `openPlayerEpisodes`, `activatePlayerEpisode`, `tryNativeVideoPlayer`, `__tvNativeEpisodeSelect`, `__tvNativeVideoProgress`, `__tvNativeVideoEnded`, `finishEpisodeToNext`, `maybeShowUpNext`, `showUpNext`, `closePlayer`, `playbackFinishedDetailTarget`, `prepNextEpisode`; `android/app/src/main/java/app/triboon/tv/MainActivity.java` `nativePlaybackToken`, `nativePlaybackSubline`, `nativeChromeTitle`, `nativeChromeSubline`, `nativePlayerSubline`, `playNativeNextEpisode`, `updateNativeEpisodeChoices`, `renderNativeEpisodeStrip`, `animateNativeEpisodeStripIn`, `animateNativeEpisodeStripOut`, `handleNativeEpisodeStripKey`, `startNativeProgress` | `test/phase4.test.js`, end-of-file smoke, Android manual/autoplay no-detail-flash smoke, Android D-pad episode-strip smoke |
| P5 | Resume is saved from every non-live entry point and honored by the player that opens: detail Play, Continue Watching, Sources, local library, native player, web player, quality switch, close, error, and ended. Android native direct playback must keep the requested start time pending until ExoPlayer reports the saved position. Android native remux/transcode playback must use the server-side `start=` URL and carry a display offset so watch saving, elapsed time, seeking, and finish handling stay in absolute movie time; remote seeks on those restarted streams remount the same native kind with a new `start=` instead of seeking inside the segment. `STATE_READY` is readiness, not proof of rendered playback: only real `isPlaying`/position progress crosses the established boundary. A frozen native startup recovers in 7 seconds for normal VOD or 12 seconds for heavy/4K VOD; web startup uses 10/18 seconds. Established stalls wait 30/45 seconds, trim Android UI caches when useful, and retry the same source/kind/timestamp. A confirmed blocked health verdict advances to the next ranked release while preserving the same movie/episode and timestamp; a wifi or throttle stall must not change NZB. It must never enter the next-episode path. A lost server session (`404`) re-mounts the same title instead. The VOD server watch remounts for "server restart" only when `/api/server` answers with a NEW `boot` id; timed-out polls alone must never tear down a playing title (a busy box is not a restart) — they only freeze the last frame once the on-device leftover is under 8s, and the frame lifts when the same boot id answers again. If Exo reports `0` during an error/reset after real playback has progressed, the bridge must keep the last trustworthy movie position so recovery starts where the viewer was, not at the beginning. Trakt-linked users must export progress through `/scrobble/stop` with the Trakt app `/scrobble` permission enabled; failed exports are queued and retried by the normal sync tick before imports run. | `web/index.html` `resolvePlaybackResume`, `play`, `openSources`, `playLocal`, `saveWatch`, `stopActivePlaybackForReplacement`, `startHealthPoll`, `tryNativeVideoPlayer`, `applyNativeVideoProgress`, `__tvNativeVideoReady`, `__tvNativeVideoPlaying`, `__tvNativeVideoSeek`, `__tvNativeVideoError`, `recoverSamePlaybackSource`, `failover`, `autoAdvance`; `android/app/src/main/java/app/triboon/tv/MainActivity.java` `nativePendingStartMs`, `nativeStartSeekIssuedAtMs`, `nativeStartOffsetMs`, `nativeDisplayPositionMs`, `nativeSeekToDisplayPosition`, `requestNativeVideoSeek`, `applyNativeStartSeekIfReady`, `updateNativeVideoWatchdog`, `safeNativeVideoPosSeconds`, `nativeLoadControlForMode`; `server/pipeline.js` `Pipeline.advance`; `server/index.js` `/api/watch`, `/api/health`, `/api/advance`, `/api/trakt/sync`, `/api/remux`, `/api/transcode`; `server/trakt.js` `scrobble`, `flushOutbox`, `_requestForOp` | `test/phase2.test.js`, `test/phase4.test.js`, `test/security.test.js`, Android resume/rebuffer smoke |
| P6 | Source selection picks the best correct release under the user cap, and Sources manual picks mount the exact selected release. Over-size-cap remuxes stay out of Auto Play but remain listed in Sources with an Over size cap chip so Largest can reach them. Search widen runs remux + size-desc + yearless extras (3 at a time) so recency page-1 does not hide older proper files. Playback selection must not visibly trial-and-error unknown release containers: unknown inner filenames should start with the server remux path when ffmpeg is available. If Android ExoPlayer rejects a server-selected remux because the device cannot decode that codec, the same release may fall through to the server transcode URL before Triboon advances to a different release; it must not fall back to raw direct for that remux-selected source. Source scoring also receives the TMDB original language plus the user's preferred audio language: English/default titles demote foreign-only/dubbed releases, while non-English originals are allowed to prefer original-language or dual/multi-audio releases instead of forcing an English-only dub. Onn-class/low-memory Android TV 4K playback should prefer WEB-sized UHD sources and AAC/EAC3-friendly audio over huge remux/HD-audio defaults; the large remux remains available in Sources when the user explicitly chooses it. Low-power Android TV and older Chromecast-class HD playback should prefer 1080p AVC/H.264 auto-picks when available, because exposed HEVC/AV1 decode support does not always mean fast startup, stable seeks, or reliable recovery on those boxes; HEVC/AV1 must still remain in fallback/manual source lists. Atmos/TrueHD/DTS-HD scoring is device-aware: lossless/Atmos remuxes get a meaningful boost only when the current native client reports matching passthrough caps, while browsers and budget devices prefer safer WEB-sized DDP sources. | `server/pipeline.js` `releaseMatches`, `Pipeline.search`, `Pipeline.play`; `server/scoring.js` `normalizeLanguageCode`, `releaseLanguageTag`, `scoreRelease`; `server/index.js` `playbackPolicyFor`, `budgetAndroidTvCaps`, `sourceDrawerCandidates`; `server/transcode.js` `decidePlayback`; `web/index.html` `sourceSearchQuery`, `play`, `nativePlaybackOrder` | `test/phase2.test.js`, `test/phase4.test.js`, `test/security.test.js`, Android source-quality stress |
| P7 | Startup must expose menu and home shell in under 1 second on Android TV. Watch state, TMDB catalog rows, personal “Because you watched” / collection rows, libraries, watchlist, Live TV, and local indexing hydrate after first focus. Home must render a focusable placeholder before `/api/watch` can block first paint, prepare Continue Watching next-up entries during the watch-state publish path with a short deadline, coalesce unchanged row updates, preserve the current D-pad focus during background row refreshes, and defer catalog/enrichment/personal-row repaint while the TV focus model or recent D-pad input is still settling. Continue Watching source prepare (`/api/prepare`) must not start under the boot splash; it may warm the focused resume card only after `bootReady`. Continue Watching sorts the mixed resume/next-episode row by the last watched activity timestamp; next-up cards inherit the timestamp of the watched episode that produced them and never jump ahead only because they are next episodes. Android must buffer early D-pad keys until the web focus model reports ready. Empty home rows still need a focusable target so the remote never lands on a dead body focus. | `web/index.html` `enterAppShell`, `hydrateAppShellData`, `loadRows`, `prepareHomeTvNext`, `buildCwItems`, `compareContinueWatchingItems`, `publishHomeRows`, `homeRowsSignature`, `homeBackgroundRefreshReady`, `refreshHomeWhenSettled`, `homeRowsFromWatch`, `scheduleHomePersonalRefresh`, `loadHomePersonalRows`, `preparePlaybackSource`, `maybePrepareFocusedHomeCard`, `renderRows`, `restoreHomeFocus`, `signalTvReady`, `loadLibraries`, `enrichHome`; `server/index.js` `nextWatchEpisodes`; `android/app/src/main/java/app/triboon/tv/MainActivity.java` `pageTvReady`, `pendingTvKeys`, `appReady`, `jsKey`; `bench/android-tv-smoke.ps1` | `test/phase4.test.js`, `test/security.test.js`, authenticated UI smoke with boot timing |
| P8 | Live TV guide categories and rows must keep the focused item visible during fast D-pad repeats. Category columns are their own D-pad lane: Up/Down clamps inside categories, applies the highlighted category, and never spills into channels at the bottom; Right is the only category-to-channel handoff. In-player guide/PIP must use the same category-lane contract and open in a staged way: render/measure/sync the PiP slot first, then reveal the guide and native PiP without visible jumping. Opening the PiP guide from native movie/episode or Live TV playback must wake and clear the app screensaver before the WebView guide background is visible. Android native playback opens the native guide through the `TriboonTV.openGuide()` bridge instead of layering a web guide over ExoPlayer. If the WebView guide renderer crashes while ExoPlayer is in PiP, Android must promote playback back to fullscreen; a later normal Live TV selection must clear stale guide state and never inherit an old PiP layout. | `web/index.html` `renderLiveTvBody`, `focusLiveCategory`, `focusPlayerGuideCategory`, `renderPlayerGuideTimeline`, `togglePlayerGuide`, `scheduleNativeGuidePipSync`, `wakeScreensaverForPlayerSurface`, `revealNativeGuideShell`, `openNativeLiveGuideShell`, `tryNativeLivePlayer`, `playChannel`, guide key handler; `MainActivity.java` `openGuide`, `recoverWebRenderer`, `startNativePlayback`, `enterNativeGuideMode`, `enterNativeFullscreenMode`, `applyNativeGuidePipRect` | `test/phase4.test.js`, Live TV fast-scroll smoke, Android PiP guide smoke, `bench/android-tv-stress.ps1` |
| P9 | IPTV providers are first-class sources/playlists across server and device-local paths. Each M3U or Xtream source owns a stable source id, source-scoped channel ids, channel cache, Xtream guide cache, XMLTV cache, favorites, and cleanup. Add, edit, delete, and re-add flows must never mix stale channels from another source or the old global cache. Editing a playlist must update the existing source id, keep saved sensitive fields when the edit form leaves them blank, clear that source's channel/guide cache, and warm in the background. Server/account sources use `/api/iptv/sources` and `/api/me/iptv/sources`; Android device-only personal sources stay encrypted on the TV and reuse the same merge-by-id save path. Web Live TV consumes the server fMP4 remux through MediaSource and must not fall back to the generic external-player/VLC URL panel when MediaSource or the provider stream fails; it stays in the Triboon player and shows a live-specific unavailable state. Android TV/mobile normal single-channel playback uses ExoPlayer against provider-compatible native/proxy HLS or MPEG-TS URLs first, including source fallback candidates, and only then falls back inside ExoPlayer to the server fMP4 remux for devices/providers that cannot hold the native stream. Android shells must not call browser `playChannelWeb` for normal Live TV: if the APK bridge is stale or missing, the web app stops with an update/native-player message. Android Multiview is the explicit exception: its Live TV and PiP guide launchers are D-pad reachable and may enter the browser/server fMP4 Multiview surface only after a MediaSource support check. Channel changes must close the previous web fetch/remux and native live slot before opening the next provider URL. Server native proxy failures on a pinned resolved IP must retry the next validated address in the same request before requiring the user to hit Play again. | `server/index.js` `iptvSourcesFromSettings`, `makeIptvSourceFromBody`, `iptvEditBodyForExisting`, `cleanupEditedIptvSource`, `clearIptvSourceRuntime`, `readIptvDiskCaches`, `loadIptvChannelsForSource`, `aggregateIptvChannels`, `iptvNative`, `proxyIptvNative`, `iptvStream`; `web/index.html` `renderPrefPersonalIptv`, `editPersonalIptvFromPrefs`, `savePersonalIptvFromPrefs`, `editIptvSourceFromSettings`, IPTV source settings UI, `isTriboonAndroidShell`, `nativeLiveRequired`, `tryNativeLivePlayer`, `cleanupLiveMse`, `startLiveMseSource`, `showLiveProviderError`, `playChannelWeb`, `openMultiViewFromGuide`; `MainActivity.java` `savePersonalIptvSource`, `personalIptvGuide`, `loadPersonalIptvGuide`, `personalXtreamChannelCache`, `personalXmltvGuide`, native live fallback | `test/iptv-cache.test.js`, `test/security.test.js`, `test/phase4.test.js`, real Xtream + M3U/XMLTV playback/log check, Android native Live TV smoke, `bench/android-tv-stress.ps1` 20-zap run with Multiview launcher and PiP guide D-pad checks |
| P14 | Multi-user VOD performance is capacity-managed instead of connection-count-only. Provider limits are saved per account up to the current server cap, multiple usenet providers combine without losing their individual caps, and Settings -> Streaming performance owns expected users, remote users, quality mix, bandwidth, buffer targets, per-stream connection windows, and start/seek reserve. The recommendation flow must use the server-side provider list and return plain owner-facing guidance. NNTP scheduling must prioritize startup/seek work before playback, playback before health, and health before read-ahead. Two or three concurrent Plays share indexer fan-out and a small startup-mount gate so one title's dead-source race cannot starve another Play's first frame. Playback read-ahead may grow when the server is idle, but it must shrink under active-user pressure so one large 4K stream cannot starve another user's first frame or seek. Decoded VFS cache retention is byte-capped as well as segment-capped because usenet article segment sizes vary by release; do not tune read-ahead without the byte budget. Detail-page source warmup must remain reusable by exact-id and TV-episode Play requests, including string-vs-number season/episode route values. `/api/prepare` may prepare only the stable detail Play target, may walk only a small capped ranked-source slice to skip a bad top pick, creates no play session, exposes no playback stream URL except an optional bounded `prefetch: { id, streamUrl, size, budgetMb }` target (`priority=read-ahead`, direct-play only when `devicePreloadMb > 0` and maturity allows), and Play must reuse or join the prepared/in-flight mount plus in-flight NZB prefetch instead of duplicating search, probe, mount, or health-gate work. TV playback must prepare the exact next episode once inside the final 120 seconds, warm/join its local-library lookup separately, and let manual/autoplay Play join that prepared or in-flight work without a second fan-out/NZB fetch/mount. Health checks keep the bounded gate and original background triage, but health/read-ahead work must not outrank the active segment being streamed. `docs-streaming-performance.md` is the canonical tuning/reference document; do not replace this with old fixed 16-connection or 8-12 read-ahead assumptions from historical benchmarks. | `server/index.js` `MAX_PROVIDER_CONNECTIONS`, `normalizeProviders`, `normalizeStreamingPerformance`, `recommendStreamingPerformance`, `streamingRuntimeProfile`, `/api/streaming/recommend`, `/api/prepare`, `/api/play`, provider settings; `server/pipeline.js` `Pipeline.search`, `Pipeline.prepare`, `prepareInflight`, adaptive read-ahead, source/NZB warmup reuse, and health probe count; `server/nntp.js` provider priority lanes and least-loaded provider ordering; `server/vfs.js` playback vs read-ahead priorities and decoded-cache byte cap; `server/archive.js` health priority; `web/index.html` `prefetchSources`, `preparePlaybackSource`, `prepNextEpisode`, `maybePrepareNextEpisode`, `playbackRequestBody`, Streaming performance settings card; `docs-streaming-performance.md` | `test/security.test.js` streaming performance recommendation, route coverage, and high-connection provider round-trip; `test/e2e.test.js` NNTP priority queue/cache byte cap; `test/phase2.test.js` pipeline/source warmup, fallback prepare reuse, and TV episode cache-key regression; `test/phase4.test.js` detail prepare/request-builder and near-end episode prepare contracts; full `npm.cmd test`; multi-user playback stress |
| P16 | In-player About is a player card, not a trip back to details. Movies open it from the About chrome button or Down from Play. Shows open it from the episode-strip About tile or the chrome button beside Guide. Hide About when TMDB has no people. Web, Android native, and the Windows catalog WebView share `openPlayerAbout` / `closePlayerAbout`; Android native paints its own overlay through `showTitleInfo`. Opening and closing About must not stop the stream. | `web/index.html` `openPlayerAbout`, `closePlayerAbout`, `playerAboutCastList`, `aboutBtn`; `MainActivity.java` `showTitleInfo`, `showNativeTitleInfo`; `bench/android-tv-stress.ps1` About open/close | `test/phase4.test.js`, `test/player-update-gate.test.js`, `test/verify-live.test.js`, `test/windows-px8-player.test.js`, Android stress About check |
| P15 | Windows desktop playback is a real native client, not a WebView preview. A narrow `TriboonTV` bridge is injected only for the validated configured Triboon origin; the remote page never receives global Tauri APIs, and commands accept only bounded payloads plus same-server media/subtitle URLs. One persistent libmpv owner and dedicated player surface replace items without showing details between episodes. The player mirrors tokened ready/playing/paused/progress/stats/seek/ended/closed/error/next/quality/episode/subtitle callbacks so the web state machine remains the single owner of Continue Watching, Trakt, Up Next, source recovery, and final checkpoints. D3D11 plus safe automatic hwdec must fall back to software; GPU decode may be claimed only when runtime `hwdec-current` reports a hardware decoder while frames advance. VOD covers direct/remux/transcode, absolute remount seeks, pause/resume, stalls, quality/audio/subtitles, and immediate next episode. Native Live TV tries provider HLS/TS candidates then ordered server fallbacks and releases old streams on retune. Mouse, keyboard, media keys, fullscreen, Back, and D-pad/controller controls remain reachable. The installer dynamically bundles the locked LGPL `libmpv-2.dll`, notices, verbatim license, and source/rebuild/replacement instructions. | `clients/windows-px8/src-tauri/src/main.rs`, `player.rs`, `ui/bridge.js`, native player UI; `web/index.html` `tryNativeVideoPlayer`, `tryNativeLivePlayer`, `__tvNativeVideo*`, `__tvNativeEpisodeSelect`; `.github/workflows/docker.yml`; `clients/windows-px8/LIBMPV-SOURCE.md` | `test/windows-px8-player.test.js`, `test/release-contract.test.js`, Rust unit tests with `--features player`, Windows 1080p/4K/HLS/TS hardware smoke and episode/CW/subtitle/input matrix |
| P10 | Browser and TV layouts keep posters visible and avoid backdrop takeover across common resolutions. Backdrop size is capped with viewport-aware `--bdW`/`--bdH` variables, Movies/TV/attached-library poster pages use the shorter `shortBrowseBd` backdrop, and phones hide the backdrop entirely. | `web/index.html` layout CSS, backdrop variables, `switchView`, row sizing | `test/phase4.test.js`, browser visual checks at 720p, 1080p, desktop, and mobile |
| P11 | Subtitles/CC must be selectable, visible, synced, and quiet across web and native playback. Admin Settings owns whether built-in subtitles are enabled. Online subtitles are the default production path; built-in extraction is opt-in because embedded text extraction can scan much of a large media file and bitmap-only subtitle tracks cannot become WebVTT captions. When built-ins are off, web/native players must hide built-in/embedded/sidecar rows, skip built-in prewarm/extraction jobs, and go straight to online subtitles when online is configured. Web VOD CC should open even when the current release has no usable captions yet; the sheet must explain "built-in subtitles off in Settings" or online configuration state instead of leaving a dead gray CC button. Manual subtitle mode stays quiet at playback start unless the title has an explicit per-title subtitle choice. Automatic startup choices and automatic online fallback must not overwrite the per-title subtitle choice; only an explicit user CC menu choice may do that. Cue-less WebVTT must fail before it can enter the cache. Native subtitle-choice refresh must not reopen the CC sheet unless the user requested More subtitles. Web playback renders parsed cues itself with a time-scan fallback; Android native playback uses the Triboon subtitle overlay fed by server VTT URLs and persists version/sync choices without restarting the video. Each language shows one clear Recommended row by default; alternate release/cut rows stay collapsed behind More subtitles, use source/cut/group labels, and must not show provider branding or generic "auto match" wording. The subtitle provider search must try exact mounted release/file hints (`release`, `origin`, `fileName`, `file`) first; if Wyzie rejects an over-specific release filter, retry ID-only and let local ranking still prefer exact file/release/cut matches before generic same-title rows. Edition is sync-critical: long cuts such as extended editions may be inferred from duration, but edition-tagged subtitle files must not auto-win for normal theatrical-looking releases. For TV episodes, online subtitle ranking must strongly prefer the exact SxxEyy/1x03 match and penalize wrong-episode rows. Native remux/transcode playback must compare subtitle cues against the display clock (`startOffset + player position`) so changing subtitles after resume/seek does not restart captions from episode time zero. Web and native CC sync controls expose one clean Later/Earlier pair; the current offset belongs in the heading/reset row, not duplicated across fine/coarse rows. | `web/index.html` `builtInSubtitlesEnabled`, `playerCcCanOpen`, `openTrackMenu`, `startupSubtitleRelFor`, `applyStartupSubtitlePref`, `subtitleDefaultChoice`, `subtitleRecommendedLabel`, `subSyncHeadingLabel`, `setSubtitle`, `resolveOnlineSubtitleRel`, `applyTrackPrefs`, `applySubtitleTrack`, `nativeVideoSubtitleRel`, `activeSubtitleCues`, `renderSubCues`, `nativeSubtitleChoices`, `osSubUrl`; `android/app/src/main/java/app/triboon/tv/MainActivity.java` native subtitle overlay, `updateNativeSubtitleChoices`, `requestNativeSubtitleVersions`, `shiftNativeSubtitles`; `server/index.js` `/api/ossubs`, `/api/server`, `/api/settings`; `server/opensubs.js` episode-aware ranking/download/version labels and Wyzie release/file search hints | `test/phase2.test.js`, `test/phase4.test.js`, `test/security.test.js`, `bench/android-tv-stress.ps1` subtitle probe, CC menu smoke, subtitle sync smoke |
| P12 | Attached local libraries must not slow first app load, rail rollover, or D-pad surfing. `/api/libraries` may load during shell hydration, but home must not fetch full `/api/libraries/:id/items` payloads; it may only reuse explicit library caches until a lean ownership endpoint exists. Rail rollover auto-loads the first bounded local-folder page through `/api/libraries/:id/items?limit=...`, and local library grids request more bounded pages through scroll/D-pad without rendering every scanned item at once. Large scan results are indexed in `library.sqlite`; movie/episode playback lookups use `/api/libraries/local-lookup` on demand and must honor library user ACLs before minting any local stream/art/play URLs. | `web/index.html` `loadLibraries`, `enrichHome`, `refreshLocalMapFromCachedLibraries`, `fetchLocalPlaybackKeys`, `ensureLocalPlaybackForItem`, `railPreviewAction`, `runLocalLibraryPaged`, `localLibraryPage`, `loadMoreLocalLibraryPage`, `mergeLocalItemsInto`, `focusGrid`; `server/index.js` `performScan`, `saveLibraryScan`, `libraryItems`, `localLookup`, `localItemPayload`, `localThumb`; `server/library-db.js` | `test/phase4.test.js`, `test/security.test.js`, `test/library-db.test.js`, Android boot smoke with perf marks, large local-library navigation smoke |
| P13 | Android TV Back must preserve app context before leaving Triboon. The native wrapper routes `KEYCODE_BACK`, Activity `onBackPressed`, and Android 13+ `OnBackInvoked` through the same system-back handler so platform Back cannot bypass the web `__tvBack()` contract. Every visited title and cast/person page is an indexed same-document history entry: Details -> related title -> cast -> another work must unwind exactly one visited page per visible, keyboard, browser, or hardware Back, never jump to the original title, and never require a first Back merely to move to the top of a person grid. Direct deep links with no earlier in-app entry retain the safe detail/person origin fallback. Settings/Preferences and other non-home pages return Home inside Triboon; Movies, TV Shows, and attached-library pages first open the section/menu rail from the current scroll/focus position; only root Home answers exit with the press-back-again toast. Dialogs, player sheets, drawers, and track menus still close before page history. | `android/app/src/main/java/app/triboon/tv/MainActivity.java` `dispatchKeyEvent`, `onBackPressed`, `handleSystemBack`, `handleBack`; `web/index.html` `setRoute`, `backOneRoute`, `handleRouteTraversal`, `closeDetail`, `closePerson`, `__tvBack`, `backToBrowseSectionMenu`, `enterRail`, `switchView` | `test/phase4.test.js`, nested title/person Back sequence smoke, Android TV deep-person Back smoke, Android TV Settings Back smoke, Android TV Back smoke from Movies/TV/library mid-grid |

### Normative Contract Additions

These clauses are part of the named contract rows above and must travel with
them when the table is reorganized:

- **P3 — Seeking in local MKVs without duration.** When the header lacks
  duration and remux is available, route Android Media3 direct-play requests
  through server seeking. Leave indexed files with normal timing on their
  original path. If the probe has no duration, use a conservative estimate
  only from consecutive cluster timestamps. Bound reads to a 64 KiB header
  and 1 MiB tail, cache the result on the mount and stop waiting after 350 ms.
  A truncated or sparse tail may yield no estimate. Deep seeks can take longer
  on an unindexed network file. Never rewrite the source. Cover with
  `test/local-next-episode.test.js` and the native seek and resume smoke.
- **P5 — Preserve the latest watch action.** The main player and Multiview
  reuse the original writer, sequence, account, profile and played-time delta
  after a failed final save. A late response must not restore a removed title,
  rewind newer progress or count the same seconds twice. An HLS window can
  grow. On Roku and Apple, use a trusted title runtime or a real end event to
  decide completion. Test fresh and resumed playback with missing metadata.
  See `test/phase4.test.js`, `test/roku-client.test.js` and TriboonCoreTests.
- **P9 — Live HLS on the installed server.** Exercise the authenticated
  loopback IPTV proxy with both FFmpeg 8.0.1 and 8.1.1. Check support for
  the HTTP redirect option before passing it to the live HLS writer. Run
  the loopback TS regression in `test/audit-invariants.test.js`, then tune
  and retune on the stick. Force an unavailable channel on a large lineup
  and try Back while searching for a duplicate. The scan must yield and
  cancel on a new tune, on recovery or on exit.
- **P11 — Roku track discovery during playback.** Attach subtitle metadata
  before assigning the ContentNode to the Video node. When the deferred
  track probe returns, add late tracks to the picker and leave the active
  ContentNode alone. Changing its subtitle list on a 3840R closed the
  decoder at 0.033 seconds while SceneGraph still reported playing. Check
  that a late embedded track can be selected at the current movie position.
  Confirm that native time advances after selection. Verify visible English
  and Persian cues after a seek, then select Off and a different language.
  The bundled font draws Persian and Arabic text using the original SRT
  clock. Apply the HLS origin once. Cancel outstanding subtitle tasks on
  a track change or exit. Keep the total runtime stable after a rebind.
  Press Star during playback and change caption mode without losing the
  language. Verify On, Off, On instant replay and, on a Roku TV, On mute.
  Replay captions end at the position of the most recent Replay press.
  Ordinary rewind must leave replay-only captions hidden.
- **P14 — Roku decoder recovery.** During VOD, sample position even while
  controls are hidden. An idle first frame must eventually try the next
  stream. A pause must hold its position. A single decoder error followed
  by finished must consume only one attempt. Back must cancel a queued retry
  and send the original `sessionId`. Test both HD and UHD input on an HD
  stick and verify the output width as well as the height. Use
  `test/roku-client.test.js` and `test/audit-invariants.test.js`.
- **P11 — Local caption discovery and Apple playback.** Put two episodes
  with separate matching SRT files in one folder. Verify that each track
  list includes only its own captions, even after a cached probe. Test
  with built-ins disabled as well. On a fresh MKV with embedded text,
  select the track, seek beyond its first 90 seconds, rewind and turn it
  off. Check the actual words and timing on screen. See the local
  subtitles test in `test/security.test.js` and `TriboonCoreTests`.
- **P11 — Manual file captions after Off.** Selecting an untagged subtitle
  clears the previous Off choice for playback. Keep the track choice tied to
  that release. Tagged tracks can follow the language across index changes.
  See `test/phase4.test.js`.
- **P15 — Source and playback quality.** The native handoff keeps the
  original resolution in `qualityLabel` for buffer sizing. `transcodeHeight`
  carries the requested optimization. Check 480p, 720p, 1080p and Original
  against the selected video format and menu checkmark. Restoring direct
  play or remux must clear the previous optimization. Verify the fallback
  for older servers with only a height in the transcode URL. A 4K source
  can play at Original quality.
- **P14 — Concurrent starts and cleanup.** Obtain two actual play responses for
  the same mount and account. Both streams must finish independently. Verify
  same-screen replacement, a canceled shared start before and after FFmpeg
  launch, and a failed HLS replacement when encoder capacity is full. After
  completion, verify the original segments still work without retaining the
  child process. See `test/audit-invariants.test.js`.

- **P4 - Play Next cannot sit on Preparing.** Native Play Next and chrome Next
  must mute and stop the current remux before covering with Preparing so credits
  audio cannot keep playing and cannot hold provider slots. If the next episode
  is missing, or `/api/play` has not started after 50 seconds, close the player
  and toast instead of leaving Preparing until the app is force-closed. Code:
  `MainActivity.java` `silenceNativeVideoForHandoff`, `triggerNativeUpNextPlay`,
  `playNativeNextEpisode`, `showNativeVideoLoading`; `web/index.html`
  `playNextEpisode`, `armPlayHandoffWatchdog`. Verification:
  `test/phase4.test.js`.
- **P5 - web rebuffer recovery.** After VOD has started, 45 seconds of
  `waiting` without meaningful position progress retries the same source,
  playback kind, and timestamp first. Playback/progress/seek/close cancels the
  watchdog. Code: `web/index.html` `armWebRebufferRecovery`,
  `clearWebRebufferRecovery`, `recoverSamePlaybackSource`. Verification:
  `test/phase4.test.js` `web VOD rebuffer and subtitle handoff...`.
- **P5 - pause/resume must not rebuild.** A user pause is not a dead source.
  Native pause/resume uses `play()`/`pause()` on the live ExoPlayer. IO or
  `ENDED` while `playWhenReady` is false keeps that player. `notifyNativeVideoError`
  must not `releaseNativePlayer` (a later quiet remount would become a 30s 4K
  rebuild) and must not show the circling loader after playback has started.
  Resume uses `resumeNativeVideoInPlace`. Remux/transcode Play uses leftover when
  the buffer is still ahead, and remounts the same file only when that leftover is dead.
  That remount must not reset `nativeVideoStarted` or stack a second recovery
  while `_nativeResuming`. Heavy/4K VOD honors the RAM byte ceiling
  (`setPrioritizeTimeOverSizeThresholds(false)`). Same subtitle URL keeps cues
  across pause/seek. Same playback token + same URL reuses ExoPlayer. The first OK that
  opens chrome must not click Play. `recoverSamePlaybackSource` no-ops while
  native is paused or resuming unless the source is actually dead. A new NZB is only after
  a blocked health verdict or a user Sources pick. Playbook:
  `docs-playback-remount.md`. Verification: `test/phase4.test.js` `VOD pause
  resume` and `VOD remount playbook`.
- **P6 - exact season-pack payload.** Loose-file and RAR/ZIP packs require one
  exact requested `SxxEyy` payload before size, and the loose-pack STAT probe
  targets that same file; combined episode ranges count only when they cover the
  request. For collection-shaped names such as season packs and multi-episode
  ranges, missing, ambiguous, blocked, stub, or unstreamable selected members
  advance only the current request and do not poison sibling episodes. A
  selected loose-pack article or post-mount member failure is request-scoped;
  an archive first-volume failure remains release-wide because every member
  depends on that volume set. Exact single-episode releases still cache
  missing/blocked verdicts release-wide so later source walks skip them fast.
  Prepared, in-flight, and live
  mount reuse is keyed by NZB URL, season, episode, and audiobook mode, so one
  episode cannot reuse another payload. Season zero remains a real episode
  context for specials; it is not collapsed into the movie/default identity.
  Code: `server/pipeline.js` `wantedEpisodeOf`, `mountIdentity`,
  `firstProbeMsgId`; `server/archive.js` `pickInner`; `server/nzb.js`
  `episodeInName`, `pickPrimaryFile`. Verification: the pack-selection,
  probe/advance, and live-mount-reuse tests in `test/phase2.test.js` and
  `test/archive.test.js`.
- **P9 - last-intent Live TV.** Main, split, and each Multiview pane have
  independent tune epochs. Server/account and Android device lists load
  concurrently, merge server-first, and concurrent callers join one device
  bridge load. Now/next and timeline calls bind index plus stable `cid`; the
  server self-heals drift or returns 409 when the identity is gone. Same-source
  cold guide fanout joins one XMLTV fetch; headerless gzip is decoded under an
  expanded-size cap before the global two-wide carried-channel worker queue.
  Non-2xx, source edit/delete, and shutdown paths cannot publish an empty or
  stale cache. Code: `web/index.html`
  `beginLiveTune`, `liveTuneIsCurrent`, `loadPersonalIptvChannels`,
  `loadLiveChannelsCombined`, `fetchEpg`, `fetchGuideBatch`; `server/index.js`
  `iptvEpg`, `iptvGuide`, `fetchXmltv`; `server/xmltv.js`, `server/xmltv-worker.js`.
  Verification: `test/iptv-cache.test.js`, `test/xmltv.test.js`, and the IPTV
  client-correctness test in `test/phase4.test.js`.
- **P11 - bounded fast captions.** With built-ins off, web playback skips the
  optional 1.4-second track-probe wait before online subtitle warmup. The web
  overlay respects safe areas and a bounded height. Native receives S/M/L size,
  applies it to both Media3 embedded tracks and the online-caption overlay,
  cleans line-break tags/entities/markup, and renders no more than the last
  three overlapping cues. Code: `web/index.html` `startWebPlayerHousekeeping`,
  `#subOverlay`, native subtitle payload; `MainActivity.java` native overlay;
  `SubtitleText.java`. Verification: `test/phase4.test.js` plus
  `SubtitleTextTest.java` through `testDebugUnitTest`.
- **P11 - built-in extraction never serves a truncated file, and never dies
  just for being slow.** Live find 2026-09-20 (The Bear S03E04 NTb, two
  embedded English SubRip tracks, 34 min): the extraction job's 120 s clock
  SIGKILLed ffmpeg, the `close` handler saw `code === null` (killed by signal),
  read it as success and CACHED the partial VTT — the rest of the mount served
  captions that stopped at 29:06 of 33:05. Fixes in `server/index.js`
  `ensureSubtitleVtt`: a killed or already-failed job never caches; the clock
  now measures STALL, not wall time — ffmpeg runs with `-progress pipe:2`
  (`transcode.js spawnSubtitleExtract`) so a heartbeat arrives every ~0.5 s of
  demuxed input, the job dies only after 90 s with no heartbeat/cue
  (`EMBEDDED_SUB_STALL_MS`) or past an honest hard cap (≥10 min; an env-forced
  timeout is still absolute); stderr keeps its tail so a late ffmpeg error is
  not buried under progress lines. The route answers 504 "still preparing"
  for BOTH startup and manual picks when the per-request wait runs out while
  the job continues (a manual pick used to `await job` past its socket
  budget and surface as a dropped connection). Measured on `:7799` while the
  episode kept playing: 602 cues, last at 32:43, 167 s (background lane).
  Client fallback to online subtitles on any built-in failure is unchanged.
  Verification: `test/phase4.test.js` subtitle contracts.
- **P14 - bounded cold-source hedge.** A pending top candidate gets one
  understudy after 800ms. Once a lower-ranked source is healthy, earlier ranks
  get 250ms final grace and no more candidates launch. Winner commit cancels
  every losing startup consumer before warmup; shared work is aborted only when
  no other joined play still needs it. Missing-probe and mount-deadline exits
  also abort the underlying BODY, and a later Play cannot join an already
  aborted prepare record. Recovery auto-advance uses a narrower two-candidate
  delayed hedge, so one stalled replacement cannot consume another full mount
  deadline. Code:
  `server/pipeline.js` `RACE_HEDGE_MS`, `RACE_COMMIT_GRACE_MS`,
  `Pipeline._tryCandidate`, `Pipeline._advance`; `server/vfs.js`
  `NzbFileStream._fetchSegment`. Verification: the understudy, rank-grace,
  loser-cleanup, deadline/probe-cleanup, post-abort-join, and shared-consumer
  tests in `test/phase2.test.js`.
- **P14 - a joined Play keeps a Play's place, and the walk keeps its budget.** A
  Play that joins a warm-up still waiting for a start slot moves that request into
  the Play line (behind Plays already waiting; it may stop one speculative
  warm-up that can really stand down, never a slot a Play or hedge joined and
  left), and it goes back to the front of the warm-up line if the Play leaves
  first. Every wait in a source walk races `MAX_ADVANCE_MS`; at the budget a
  ready source is used in rank order, a still-opening one is detached and named
  `pending: walk budget …`, a failed hedge is written to `attempts`, and "No
  sources were available" means only an empty list. A device pre-cache read
  (`priority=read-ahead`) and a read that closes after Stop parked its mount
  never count as a viewer. Code: `server/pipeline.js` `StartupGate`
  (`request.setPriority`), `Pipeline._retargetRecordGate`, `Pipeline._advanceBody`;
  `server/index.js` `endMountPlayerRead`, `/api/prepare` prefetch URL.
  Verification: the startup-gate, joined-Play and `pipeline walk:` tests in
  `test/phase2.test.js`; the parked-close and device pre-cache tests in
  `test/security.test.js`.
- **P6 - obfuscated volume sets mount.** Reposts commonly give every RAR slice
  its own random name (`h9yS….part01.rar`, `ORuE….part02.rar`, or no extension),
  or number `hash.10/.11/…` slices in an order that is not the volume order.
  Grouping by base name then maps one 52 MB slice of a 4 GB file and the release
  was tagged `unmappable` although it is healthy. `mountNzb` now proves the order
  before the RAR walk: the post's own `.par2` FileDesc packets (real name + MD5 of
  the first 16 KB, matched against each slice's head) or, without a par2, the
  RAR5 main-header volume number. A plain `.partNN.rar` / `.rNN` set never pays
  for this; an unproven set falls back to the old behavior. Boot forgets cached
  `unmappable` verdicts once so healthy reposts are retried right after an
  upgrade. Code: `server/par2.js`; `server/rar.js` `rar5VolumeInfo`;
  `server/archive.js` `deobfuscateVolumes`, `numericSliceSet`;
  `server/store.js` `VerdictCache._scrubUnsafeKeys`. Verification: the par2,
  obfuscated RAR4/RAR5, and lying-`hash.NN` tests in `test/archive.test.js`;
  the verdict-scrub test in `test/phase2.test.js`.
- **P6 - raw-subject wrappers are not part of the title.** Some indexers return
  the usenet subject instead of a release name: a posting counter and quotes
  (`[1 10] 'Slow.Horses.S04E01…-FLUX.mkv'`) or a site tag
  (`www.UIndex.org.-.Alien.Earth.S01E01…-Kitsune`). The anchored verifier saw
  junk where the title must start and dropped those good copies. The wrapper is
  stripped once at the indexer boundary (`newznab.stripSubjectWrapper`, applied
  in `parseNewznabRss`, re-applied in `releaseMatches`), so verification, dedupe,
  verdict keys and the Sources drawer all see the real name. Bare domain-looking
  title words (`Dot.Com.2024`) are left alone. Measured: Slow Horses S04E01
  199→202 kept rows, Alien Earth S01E01 245→246. Verification: the wrapped-name
  cases in `test/phase2.test.js` (title verification + newznab parse tests).
- **P6 - a film request never lists the same-name TV show, packs, or music.**
  Owner saw `Mayday.S26E10…` (Air Crash Investigation), `Mayday.S11` packs and a
  `…Live-STREAM-04-30-2026-CiN` MP3 in Sources for the 2026 film. Root causes:
  (1) a detail page restored from a link / Continue Watching has no year yet,
  so `q=Mayday` went out year-less and the verifier accepted every "Mayday";
  (2) the movie-vs-TV rule only fired with a year and only on `SxxEyy`, not
  bare `S11` / `Season 12` packs; (3) scene music passed title+year. Fixes:
  the client fills `it.year` (and the title) from TMDB before the warm-ups fire;
  the server fills a missing year from the proxy-cached TMDB title
  (`catalogYearFor`, fail-open) and passes `mediaType` into the policy so
  `wanted.movie` rejects `SxxEyy` / `NxMM` / `Sxx` / `Season N` /
  `Complete Series` with or without a year; a dashed US date (`MM-DD-YYYY`)
  with no video token is rejected as music (YYYY-MM-DD dailies untouched).
  Measured on `:7799`: year-less 4K request 257 → 132 rows, all the 2026 film;
  free-text search with no catalog hint stays permissive by design.
  Verification: `test/phase2.test.js` (title verification + "year-less film
  request (restored page)").
- **P6 - wide title audit (35 films, 28 shows; 2026-09-20).** Fixes, each with
  a `test/phase2.test.js` assertion:
  - Accents fold on both sides (`foldDiacritics`): "Shōgun" was tokenized as
    sh+gun and rejected every plain `Shogun.…` release (15 → 222 rows).
    Indexer queries fold too.
  - `U.S.` spells as the catalog's `US` (The.Office.U.S., Shameless.U.S.).
  - An extra leading article on an EPISODE is a different show (`The.Dark`
    for "Dark"); movies keep the tolerance (TMDB alias covers real cases).
  - Air year after the episode must fit the season: `Doctor.Who.S01E01.2024`
    is the 2023 revival, not S01 of the 2005 show (it was the top 3 picks).
    A season's own air year before the episode (`The.Last.of.Us.2025.S02E01`)
    is allowed when it fits the season number; remake years are not.
  - Server catalog facts (`index.js catalogFactsFor`, memo + 24h proxy cache;
    search/play/prepare all carry them): TMDB alternative titles that START
    with the catalog title become verify-only akas (`Dune: Part One`, `F1: The
    Movie`, `Star Wars: Episode IV - A New Hope`, `It: Chapter One`,
    `Superman: Legacy`, `Wicked Part 1`) — Star Wars 33 → 168 rows, Dune 2021
    215 → 325, F1 138 → 209; other films with the exact same title (plain +
    ±1-year searches on the core title) become `otherYears`, so the ±1 drift
    tolerance cannot pick `Odyssey.2025` for The Odyssey 2026 and a year-less
    name is rejected when the title is shared (`Nosferatu.1080p.BluRay.REMUX`).
    Cost: ~220 ms once per title on a cold server (55 ms detail + 170 ms for
    three parallel searches), then a per-process memo + the 24h proxy cache;
    the detail page's `/api/search` warm-up pays it, so Play normally sees
    0 ms. Tradeoff: TMDB duplicate/re-release entries can land in
    `otherYears` (Nosferatu shows a 2025 entry), so a drift-year release loses
    when the title is shared — exact-year copies are plentiful, wrong-film is
    the costlier mistake.
  - Numerals are one word: Part One / Part 1 / Part I.
  - `Title.Year.` followed by ≥4 plain words is a broadcast named by year
    (55 `F1.2026.Grosser.Preis.von.Spanien…` rows in the F1 film), not an
    edition; edition/cut words stop the count.
  - Scoring: a whole-season pack requested for one episode carries -80 so an
    equal-quality single episode starts instead (Adolescence and Task
    auto-picked the Vyndros S01 pack).
- **P6 - same title, same year: the probed runtime decides.** Three TMDB films
  are called "The Odyssey" (2026) and the indexer rows carry no IMDb tag, so
  the 86-minute knock-off mounted on Nolan's (173 min) page and saved its
  progress there. `catalogFactsFor` now also carries the film's TMDB runtime;
  `playbackPolicyFor` exposes `catalogTmdbId` + `wantedRuntimeMin`; play and
  prepare arm `vf._runtimeCheck` (movies with a known runtime ≥40 min only);
  both track-probe sites (`/api/remux` background probe and `/api/tracks`) run
  `noteRuntimeCheck`. `pipeline.runtimeMismatch` flags a file under 70% or
  over 160% of the catalog runtime (extended cuts ≤ ~135% pass). On a flag:
  `recordRuntimeMismatch` writes a `wrong-runtime` verdict under
  `<nzb>|tmdb:<id>` and `t:<title>|tmdb:<id>` keys (30-day per-entry TTL in
  `VerdictCache`, title-scoped so the release stays valid on its own page);
  scoring gives `wrong-runtime` -100000 (never auto-picked, a deliberate
  Sources tap still works via `_manualWalkable`, a pinned resume of a wrong
  film is dropped); `/api/tracks` and Sources rows carry `runtimeMismatch`;
  the web player toasts once ("This file runs 86 min. The Odyssey runs 173 min
  — it may be a different film. Open Sources to pick another.") and
  `saveWatch` stops writing progress/watched/Trakt for that playback. No
  mid-playback auto-switch: when every copy is the wrong film, flipping
  through them is worse than one clear message.   Measured on `:7799`: Resume on
  Nolan's page mounted `…NOT.The.Chris.Nolan.FILM…-BONE`, flagged 1.0 s after
  start, both BONE copies then `wrong-runtime` in Sources. Episodes: the check
  runs only when TMDB knows THIS episode's runtime
  (`/tv/{id}/season/{s}/episode/{e}`, cached), never the show average, so an
  80-minute pilot is not flagged. Same-name SHOWS at neighbouring first-air
  years (`search/tv` plain + ±1) become `otherYears` too: Utopia (AU sitcom,
  2014) played on Utopia (UK, 2013) through the ±1 remake-year slack until the
  verifier learned the neighbour. Open: the Android
  native player has no toast bridge, so on TV the guard/skip/chip apply but
  the message is not shown during native playback. Verification:
  `test/phase2.test.js` "probed runtime … remembered per title",
  `test/phase4.test.js` wiring contract.
- **P6 - same-name shows one year apart, and episode runtimes.** Live find
  2026-09-20: Utopia (UK, 2013) played `Utopia (2014) S01E01 … NF` — the
  Australian sitcom, one first-air year later, inside the ±1 remake-year slack.
  `catalogFactsFor` now runs for TV too: same-name shows at the neighbouring
  first-air years become `otherYears` (plain + ±1 `first_air_date_year`
  searches), and `releaseMatches` rejects a pre-episode year that belongs to
  another show unless the release also carries the wanted year. Year-less TV
  names stay accepted (that is the scene norm). Episodes also get the runtime
  check, but only from TMDB's PER-EPISODE runtime (`/tv/{id}/season/{s}/
  episode/{e}`, cached) — a show-level average would flag every 80-minute
  pilot. Residual: a year-less foreign-tagged copy of a same-length remake
  (`Utopia.S01E01.A.nova.vida.2160p.AMZN…` = US 2020) still passes under a 4K
  preference; nothing in the name or length separates it. Verification:
  `test/phase2.test.js` (Utopia cases), `test/phase4.test.js` wiring.
- **P4 - Search: section order, library fuzz, vote-less duplicates.** Live
  find 2026-09-20 with typed searches for old/obscure titles: (1) the
  TV-vs-Movies lead comparison ran on MAPPED cards that drop popularity/votes,
  so it always tied and Movies always led — "twilight zone" buried the 1959
  show under thirteen obscure films, "detectorists" the 2014 show under a
  2026 placeholder; now compared on the raw TMDB rows. (2) Library/channel
  rows render above everything and used the loose matcher: "utopia" listed
  Tooba and holia, "patriot" Parisa/Pariya, "colombo" Kolombos/Columbus, and
  "sever" matched "Hussain-s Ever-lasting" across a word boundary. Library
  matching is now strict (≥2 edits keep the first letter, never 3 edits,
  packed matches start at a word boundary); the "Did you mean" chip keeps the
  loose matcher ("oddyse" → Odyssey). (3) An exact-title entry with <20 votes
  (stale duplicate / placeholder) ranks 3000 below the rated one.
  Verification: `test/search-close.test.js`, `test/phase4.test.js`.
- **P6 - dead sibling copies are skipped mid-walk.** The ranked list is built
  before the walk; once one indexer's copy of a release dies with a release-wide
  verdict (first article gone, 7z/ISO), every other indexer's copy of that same
  name is skipped for free instead of spending one of `MAX_ATTEMPTS` plus an NZB
  grab. Per-NZB verdicts (`unmappable`) stay per copy. Code: `server/pipeline.js`
  `_walkSkipReason`, `_nextWalkCandidate`. Verification: the sibling-skip test in
  `test/phase2.test.js`.
- **P14 - lost login is a socket fault, not a missing article.** A `480/481/482`
  on an open connection means the provider forgot our AUTHINFO. That socket is
  destroyed and the task retries once on a fresh, re-authenticated connection;
  `STAT` treats only `430/423` as missing so a poisoned socket can never write a
  `missing` verdict. A provider that answers 480 on two FRESH logins inside 60s
  trips an account breaker: it leaves the rotation (no more connect+TLS+AUTH per
  article) until the window passes, and Status shows `login rejected`. Code:
  `server/nntp.js` `isAuthLostStatus`, `NntpConnection._authLost`,
  `ProviderPool.noteAuthLost`/`authBroken`, `NntpPool._ordered`;
  `web/index.html` `connRowHtml`. Verification: the 480 rebuild, breaker, and
  STAT-status tests in `test/e2e.test.js`.
- **P1 - a skip on the seek bar stays on the minute you picked.** Dragging
  the bar, or skipping back or forward, used to snap the picture back to the
  minute already playing. The phone holds the minute you picked until the
  picture arrives there, and the bar does not paint the old minute back.
  Subtitles move to that same minute, then follow the picture once it arrives.
  A hashed episode file uses the episode the player is watching, so episode 5
  does not inherit episode 1's words. A buffer keeps the line on the frozen
  frame. A tick that simply matches the wait follows the picture.
  Code: `android/.../SeekLanding.java`, `android/.../SubtitleSync.java`,
  `MainActivity` `nativeSubtitleMediaMs`, `web/index.html`
  `subtitleMediaNow`. Verification: `SeekLandingTest` and `SubtitleSyncTest`.
- **Jellyfin home matches the Triboon watch row.** Continue Watching is the
  paused title. Play Next is the next episode, with the show name on the card.
  A pause in either app is the same minute on the default profile. Resume warms
  that minute. While the picture is not ready, Jellyfin shows a Loading card
  instead of a frozen black frame. Code: `server/jellyfin-api.js`
  `resumeFracFor`, `loadingCardPng`, `nextUpItems`; `server/index.js`
  `jellyfinPlay`. Verification: `test/jellyfin-api.test.js`.
- **P14 - a 480 burst pauses new logins and keeps the plan.** Two 480s mean
  the account is refusing more work, not only that one socket forgot its
  login. For two minutes that account does not open a new login. Lines
  already open keep downloading. The configured plan stays, so six people
  are not cut to 4 lines for the rest of the night. After two minutes each
  movie can take its normal share again, a few logins at a time. A 480 on
  one line moves that piece to another line that is already signed in. The
  piece is not handed to the other account when that one also just refused
  and has no open line. A real 502 still shrinks that account and does not
  snap back to the typed plan. Code: `server/nntp.js` `_markAuthCap`,
  `refusingNewLogins`, `_ordered`. Verification: the 480 pause, both-accounts,
  and two-minute restore tests in `test/e2e.test.js`.
- **P14 - a settings save keeps the NNTP pool; a replaced pool retires.** Only
  a change to how the pool dials (host, port, TLS, user, password fingerprint,
  connections, pipelining, backup) builds a new pool. The old one stays open
  for the mounts still reading through it and closes when the last one is
  released, so a provider edit never cuts a running stream. While those mounts
  run, the retired pool keeps its open lines and the new pool dials the same
  account beside it, so for that time the account can hold the old pool's
  open lines plus the new pool's lines (no shared cap covers both); once the
  last old mount ends, only the new pool's lines remain (before S3-1 the old
  pool was never closed). Code: `server/index.js` `poolKeyFor`, `retirePool`,
  `closeIdleRetiredPools`, `retirePoolIfProvidersChanged`, `shutdown`.
  Verification: the `nntp pool: unrelated settings saves keep the pool` test in
  `test/security.test.js`. The admin speed test logs out the tested account's
  idle lines only when no player read is open and no Triboon player heartbeat
  is live and the account is not in a 480 quiet window, and never touches
  another account (`speedTestPoolEntries`,
  `speedTestPlaybackActive`, `ProviderPool.releaseIdle`). Verification: the
  `speed test:` tests in `test/security.test.js` and the `releaseIdle` stall
  tests in `test/e2e.test.js`.
- **P14 - a dark account sorts behind a busy one.** An account with zero open
  lines whose last dial failed inside the backoff window is `down()`. It must
  not win `_ordered()` on headroom alone: a busy account that is actually
  downloading is tried first, the dark one last, and it moves back up as soon
  as a probe line opens. A dial that fails is written once with the host and
  the reason (`could not open a line — connect ETIMEDOUT … — treating the
  account as down for 60s, probing every 8s`) and the pool picture shows
  `N dialing` / `login broken`. Example: Easynews is unreachable at 9pm;
  Play used to spend 48s dialing it before moving on. Now the first piece
  comes from the account that is already streaming. Code: `server/nntp.js`
  `_ordered` (`dark`), `_ensure` connect-failure log; `server/vfs.js`
  `_poolPicture`. Verification: the dark-account ordering and never-opened
  line tests in `test/e2e.test.js`.
- **P11 - the manual nudge is applied exactly once per player.** The server
  can bake `&shift=` into the VTT and the web player also moves cues in
  `applySubShiftToCues`. The web `<track>`/fetch URL therefore never carries
  `shift` (`webSubtitleFetchUrl`); Android strips it; the Windows shell
  strips it from `sub-add` and sets `sub-delay = nudge − streamOffset` so a
  server-side seek (stream clock restarts at 0) does not throw the cues off by
  the seek position. Alass reports framerate drift (`subtitle drifts Nms
  every 30s`) when its two witness slices disagree by more than 600ms; the
  nearest slice still wins for the current minute. Code: `web/index.html`
  `webSubtitleFetchUrl`; `clients/windows-px8/src-tauri/src/player.rs`
  `subtitle_delay`, `strip_shift_param`; `server/index.js` `onDemandSubSync`.
  Verification: the resume/subtitle/search contract in `test/phase4.test.js`
  and the Rust unit tests in `player.rs`.
- **P11 - late captions follow the picture after a resume.** Every web
  start/seek arms a 20s landing window that holds the last line while the
  picture clock is still far from the seek target (so the OLD clock cannot
  walk the words during a server seek). "Far" is `3s + wall time since
  arming` (`subtitleSeekLanded`). Seen live 2026-09-28 (v3.3.1): Resume at
  4:51 with CC attaching 5s later held the resume-point line for the rest of
  the window because `|5s − 0s| > 3`. Code: `web/index.html`
  `armSubtitleSeekLanding`, `subtitleSeekLanded`, `subtitleMediaNow`,
  `subtitleSyncPlayhead`. Verification: `test/phase4.test.js` runs
  `subtitleSeekLanded` directly (late attach, old clock, skip back, quick
  land) plus the arming/usage contracts.
- **P11/P14 - the remux clock starts where the picture starts.** A copy-remux
  begins on the keyframe at-or-before the asked second and stamps it 0:00; the
  players assumed 0:00 == the ask, so captions, the clock, and saved progress
  ran up to one GOP early after every Resume/skip (measured 2–4s on a 5s-GOP
  fixture, 7.7s on a real resume, v3.3.1). Every remux start now asks
  `/api/keyframe/<mount>?at=N&before=1` and requests the stream from that
  second (+2ms); the corrected second is `startOffset` in the browser and in
  the Android/Windows handoff payload. The probe is capped at 1.5s and falls
  back to the ask. Code: `server/transcode.js` `ffprobeKeyframeAtOrBefore`;
  `server/index.js` `H.keyframe` (`before=1`); `web/index.html`
  `remuxKeyframeStart`, `withRemuxStart`, `startSource`/`startSourceMedia`,
  `tryNativeVideoPlayer`/`nativeVideoHandoff`. Verification:
  `test/phase4.test.js` "v3.3.1: remux clock" (real ffmpeg: naive start vs
  corrected start on a 5s-GOP clip) plus the web/server contracts.
- **P1 - Start over is one press.** `_startOver` zeroes the resume for that
  Play only. Coming back to the movie from the Live TV guide
  (`returnToSavedVod`) drops the flag and lands on the minute you left.
  Verification: the resume/subtitle/search contract in `test/phase4.test.js`.
- **Native audio - one path on every box.** ExoPlayer follows the current output by
  itself, so Android plays Dolby direct whenever a decoder or the output takes it
  (`nativeDolbyPlaysDirect`). HDMI Dolby support is read on every box; DTS and lossless
  stay Shield-only on Auto because Onn-class boxes report them and cannot pass them.
  Surround sound on this device: Auto, Decode here (`DEFAULT_AUDIO_CAPABILITIES` sink,
  PCM only, so the box's volume works) and Always send. Stored per device in the shell.
  Verification: the "Dolby plays direct" contract in `test/phase4.test.js`.
- **P6 - a damaged spot cannot hold a viewer.** A stream that drops is reported to web
  (`__tvNativeStreamDropped`) and counted per release in `S._sourceFailLedger` for 10
  minutes, so leaving the player does not clear it. The 3rd failure within 20s of the
  same spot switches release (`cause: 'stall-repeat'`, no house-wide demotion). A crash
  inside ExoPlayer's parser arrives under an IO code but means unreadable bytes
  (`NativeStreamDrop.badData`), so it switches on the first failure and demotes the
  release: a retry onto those bytes can sit 10s in Media3's stuck-player timeout first.
  The load policy records the crash (`nativeBadDataToken`), because ExoPlayer stays
  silent until the buffer drains, so a clock stopped for 2s with no load running counts
  as that failure instead of waiting for `ERROR_CODE_TIMEOUT`. A new source, a seek and
  a release clear that mark, because `playbackToken` survives a switch and a stale mark
  would demote the healthy replacement. A `PARSING_` error takes
  the same first-failure switch in `recoverSamePlaybackSource`, and a quiet remount in
  flight must never swallow it: that return froze a viewer 148s at one spot. With no
  other release, `skipPastUnreadable` steps a direct file forward 5, 15, 30, then 60s and
  then shows the error, because reopening the same second parses the same bytes forever.
  The ledger key is release plus title (`failLedgerSource`): episodes of one season pack
  share a pick key and must not count toward each other. The shell waits 2.5s for web's
  answer before reopening: 750ms lost that race on a busy box, the bad file was reopened
  and took the replacement's lines. Every switch logs how long the picture stopped
  (`noteSwitchInterruption`), because a switch otherwise logs no buffering. A client
  report of unreadable bytes starts `server/byte-check.js`, which compares served bytes
  with fresh articles, walks the MKV and names the file or Triboon in `[fail:play]`.
- **Start and switch timing.** Judge starts by the `first frame` trace (`onRenderedFirstFrame`), not `nativePos`, which ticks once a second. A direct start skips the track wait only when `nativeNameProvesDirectAudio` holds; the track fetch still runs behind it, and the audio rescue covers a wrong name. A switch uses the title-list backup through `_findTitleStandby`, and `_armStandby` retries after standing aside.
- **Dolby Vision asks the screen.** `dovi` is decoder AND `nativeDisplayShowsDolbyVision`:
  a box can hold a decoder on a TV without Dolby Vision, and Profile 5 then comes up green.
  No answer counts as no. A switch skips a warmed DV standby on such a screen.
  `__tvNativeStreamDropped` returns true while a switch runs, and the shell
  then stops reopening that file so the replacement gets the provider lines.
  `positionBeforeRepeatFailure` keeps saved progress and the switch at the spot where
  trouble began, because keyframe-forward reconnects walk the clock across the damage.
  A reconnect after the viewer's own pause never counts. Verification: the "damaged
  spot" contract in `test/phase4.test.js`.
- **Native audio - sound never goes missing without a recovery.** ExoPlayer drops audio it
  cannot play and keeps the picture, with no error. `onTracksChanged` now checks
  for audio with no playable track. VOD asks web for one rescue per source: a
  remux of the same second with `audioAac=1` (5.1 AAC, never the stereo
  `audioSafe`). IPTV moves down the fallback list, ending on the server stream,
  which is always AAC. An audio sink or decoder failure takes the same VOD rescue
  before the normal error path. A page older than the APK gets that normal error.
  Output changes clear both capability caches (`nativePlaybackCapsCache`,
  `S._nativeCaps`/`S._caps`), and `setAllowInvalidateSelectionsOnRendererCapabilitiesChange`
  re-picks audio mid-title. Each play logs whether the box decoded or passed
  through. Code: `NativeAudioRescue.java`, `MainActivity.java`
  `onNativeNoPlayableAudio`/`requestNativeAudioRescue`, `web/index.html`
  `__tvNativeAudioUnplayable`. Verification: `NativeAudioRescueTest.java` and the
  "unplayable audio" contract in `test/phase4.test.js`.
- **P14 - the first-article probe asks every account at once.** The 800ms
  press-play STAT used to walk providers one 430 at a time (~4 round trips on a
  four-account box), so most dead copies timed out the probe and fell through to
  the slower BODY mount chain. `pool.stat(..., { parallel: true })` fires the
  STAT to every usable provider, settles on the first 223, and never hard-aborts
  the losers (their late 430s still feed the miss cache; no socket is torn down).
  Health triage keeps the sequential walk. Code: `server/nntp.js`
  `NntpPool._parallelStat`; `server/pipeline.js` `probeFirstArticle`.
  Verification: the parallel-probe test in `test/e2e.test.js`.
- **P14 - Play preempts background prepare at the startup gate.** The gate has
  `STARTUP_SLOTS` (3) slots and a holder keeps its slot for the whole candidate
  (up to 15s NZB fetch + 30s mount deadline). Browsing three detail pages could
  park three speculative prepares there, and the next real Play waited out its
  45s budget and failed with an EMPTY attempts list. Now a `play`-priority
  acquire that finds the gate full asks one `prepare` holder to stand down
  (`record.controller.abort()`); a record stops being preemptible the moment a
  real Play joins it, hedges never preempt, and Plays never preempt Plays. A walk
  that still runs out of budget reports every pending source as
  `pending: walk budget ran out first — startup gate x/3 busy` and the owner sees
  "server was still opening sources… press Play again" instead of "removed".
  Code: `server/pipeline.js` `StartupGate._preemptOnePrepare`, `_tryCandidate`
  `preemptible`, `_advanceBody` pending report, `summarizeAttempts`.
  Verification: the gate preemption and pending-summary tests in
  `test/phase2.test.js`.
- **P14 - Play outlives its own source walk.** `server.timeout` is 30s of socket
  silence; a walk may take `MAX_ADVANCE_MS` (45s). `/api/play` and
  `/api/play/:id/advance` extend their socket to 75s so a hard title returns a
  real answer instead of "socket hang up" while the server finishes the mount.
  Code: `server/index.js` `extendPlayRouteTimeout`. Verification: the route
  budget assertions in `test/security.test.js`.
- **P14 - abort drain preserves connections.** NNTP has no command cancel, so a
  hard abort of an on-wire BODY destroys its connection (TCP+TLS+AUTH to
  rebuild). Segment fetches opt in to a bounded drain (`drainMs` /
  VFS `abortDrainMs`, default 4000 ms): when every reader has aborted (pause or
  skip closed the range request), the in-flight article finishes into the mount
  cache and the connection survives for the next seek — a 4K pause/skip storm
  must never destroy the pool into a reconnect storm. Still-queued work aborts
  instantly; the per-chunk inactivity timeout still kills true stalls; callers
  without `drainMs` (hedge losers, STAT probes) keep hard-abort semantics; a
  live reader joined to a fetch killed by another reader's abort retries
  instead of truncating. Code: `server/nntp.js` `_cmd` drain timer;
  `server/vfs.js` `ABORT_DRAIN_MS`, `NzbFileStream._fetchSegment`.
  Verification: the drain-to-completion, bounded-grace, skip-keeps-connections,
  and join-retry tests in `test/e2e.test.js`.
- **P14 - resume source pinning + playback-failed demotion.** The source that actually
  played (established ≥30s past the session's start point) is pinned in watch meta
  (`meta.source` name+pickKey) and replayed as a pick on resume — resume must never
  silently return to auto-pick's "original" choice after a manual Sources override, and
  Start Over (resume 0) never pins. A recovery-advance repoints the pin at the
  replacement and makes it re-earn the 30s. A replayed pin is FLAGGED
  (`pinnedResume: true`) so the server can tell it from a human Sources choice: the pin
  leads the walk only while the scorer still calls it playable — a pin that rotted since
  the last session is skipped outright, the fallback is the ranked list (never the
  manual-pick size-window detour), the hedged `PLAY_RACE_WIDTH` walk is kept (width 1
  stays explicit-picks-only), and the 4K-exhausted relax path applies to pinned resumes.
  A human Sources tap still leads (width 1 so a 41GB remux is not raced against a WEB-DL).
  If that tap is dead — ISO / 7z / missing / encrypted — Play walks the remaining
  playable files in the drawer sort (Largest → next biggest). Named disc images are
  skipped before an NZB grab. The 4K-exhausted relax then applies after those 4K tries.
  Without the flag, resume start regressed to a serial cold walk whenever the pin rotted
  (v2.8.3–v2.8.11). Server-side, a recovery-advance records a
  TTL'd `playback-failed` verdict (scoring −800) for the abandoned source so a later
  fresh play ranks it down instead of re-serving it — movies/non-episode-scoped only
  (a release-wide verdict from one episode's stall must not blacklist a season pack's
  healthy siblings). Code: `web/index.html` `saveWatch`, `playbackRequestBody`,
  advance-recovery handlers; `server/pipeline.js` `advance`, `_commitMount`;
  `server/scoring.js` `HEALTH_SCORE`. Verification: the recovery-advance demotion +
  episode-scope tests in `test/phase2.test.js`; the pin/replay pins in
  `test/phase4.test.js`; on-device emulator proof (pick 1080p over auto-2160p →
  resume replays the pick).
- **P11/P14 - native audio language.** The native player honors audio language as:
  manual in-player pick > saved Preferences audio language > English — never a
  hardcoded "en" (which ignored the preference and re-imposed English on every
  server-seek player rebuild, wiping manual picks). Quiet-seek respawns keep the
  manual pick. Server-muxed streams (remux/hls/transcode carry ONE audio track) list
  the web-probed source tracks in the native Audio menu via the
  `updateAudioChoices`/`audioChoices` bridge; a selection round-trips through
  `__tvNativeVideoAudio`, which respawns the stream at position with the chosen
  `&audio=` index (mirroring the native quality round-trip). Direct play keeps
  ExoPlayer's real track list and in-place switching. Windows libmpv direct play
  sets `alang` from the same preference (`eng,en` by default) so ITA.ENG files
  start on English; the Audio menu switches with `set aid`. Native remux also
  applies the preference to `&audio=` before handoff, and a late track probe
  quietly respawns onto English if the stream started on track 0. Code:
  `web/index.html` `nativeAudioChoices`, `refreshNativeAudioChoices`,
  `maybeApplyNativePreferredAudio`, `__tvNativeVideoAudio`, native payload;
  `MainActivity.java` `applyNativeTrackSelectionDefaults`,
  `applyNativeAudioChoices`, `showNativeTrackMenu`, `applyNativeTrackChoice`;
  `clients/windows-px8/src-tauri/src/player.rs` `mpv_alang`.
  Verification: audio-language and audio-bridge pins in `test/phase4.test.js`
  and `test/windows-px8-player.test.js`.
- **P14 - live connection grow and give-away.** Auto sizes each Play from
  `ceil(bitrate ÷ live Mbps/connection)` (auto floor `AUTO_BASE_CONNS = 6`,
  custom floor `4`, cap `24`), not a fixed 10. Fast sockets stay few so they do
  not fill the home pipe. Slow evening sockets may grow a starving playhead from
  leftover spare, or take extras from a fat mount, never below the active floor
  (`6` in auto, `4` in custom) — but a live house fill at ≥75% of the
  safe download budget freezes grow. A healthy Play does not eat spare
  sockets. Coverage is bytes ahead of the last player read, not total cache
  (tail warmup and a just-started Play must not look fat or dump a healthy
  4K). Steal waits for an 8s hold plus 5s cooldown; a new viewer first gets
  a need-weighted share. Custom mode keeps even split using the typed caps.
  A recent 502 also freezes grow. A fully cached small file drips to the
  floor while still playing. Startup/seek also pick the provider that can
  fit that Play (4K ~18 leftover slots, 1080 ~10) so Easynews at 40/50 does
  not 502 a 4K that Newshosting can take. Code:
  `server/pipeline.js` `allocateStreamConnections`, `classifyStreamNeed`,
  `fileIsFullyAhead`; `server/nntp.js` `TransferMeter`; `server/vfs.js`
  `aheadCacheBytes`; Settings `connectionMode`.
  Verification: grow/give-away pins in `test/phase2.test.js` and provider-fit
  pins in `test/e2e.test.js`.
- **P14 - playback resource isolation.** Viewer fairness is driven only by real
  non-background `/api/stream` reads (plus a 120-second grace from range end),
  never by prepare/probe lifecycle touches; direct audiobook tracks use the same
  parent-mount lifecycle. A local-library Play is a live player for eviction, but
  it is not a usenet viewer: it must not take NNTP sockets or shrink another
  stream's cache. ffmpeg remux/transcode of an added file reads the disk path. Prepared mounts keep a bounded 4–8 read-ahead (`PREPARED_PEEK_MIN`..`PREPARED_PEEK_MAX`),
  96 MB/192 MB per-title window (widening up to 192 MB/384 MB when the household has spare capacity) inside one 10%-RAM, 512 MB-capped aggregate pool
  and are promoted on their first player read. Grace expiry demotes stopped mounts
  and resizes survivors without waiting for another request; owner-cap/idle/overflow
  eviction excludes live readers even when their lifecycle timestamp is old. Multi-volume archives
  share one aggregate decoded-byte budget.
  Head/tail/resume warm jobs are tracked and cancellable on resume supersession,
  mount eviction, owner-cap trimming, denied-play cleanup, and shutdown without
  cancelling active playback consumers. Resume dedupe uses a short-lived byte
  interval and invalidates it on real cache-cap shrink. Code: `server/index.js` stream accounting
  and `releaseMountResources`; `server/pipeline.js` `mountHasActivePlayback`,
  `_applyPreparedWindow`, `_startPlaybackWarmup`, `cancelPlaybackWarmups`;
  `server/vfs.js` `SharedCacheBudget`; `server/archive.js` `mountNzb`.
  Verification: focused aggregate-cache, prepared-only, and cancellable-warmup
  tests in `test/e2e.test.js`, `test/phase2.test.js`, and the P14 stream-route
  contract in `test/security.test.js`.
- **P14 - cross-device 4K Continue Watching.** The durable title/show quality
  preference is separate from the current device's effective playback cap, so
  a browser's automatic 1080p ceiling cannot overwrite Android's later 4K
  request. Percent-only Trakt progress crosses the native bridge as
  `startFraction`: direct ExoPlayer seeks after duration resolves, while
  remux/transcode performs one token-guarded absolute remount. Native progress
  stays suppressed until the target stream is ready. Code: `web/index.html`
  `preferredQualityRankForItem`, `traktResumeFractionForItem`, and
  `__tvNativeVideoSeek`; `MainActivity.java` native percent-start lifecycle.
  Verification: the cross-device quality and native percent-resume regressions
  in `test/phase4.test.js`, plus the opt-in 4K resume controls in the Android
  stress/smoke helpers.
- **P14 - final Continue Watching checkpoints.** Web, native ExoPlayer,
  AirPlay/Cast, and Multiview VOD publish the exact latest position on pause,
  stop/Back, end/episode handoff, page teardown, and app background. Android
  pushes ExoPlayer's position before suspending WebView timers; final requests
  use `keepalive`, and duplicate lifecycle signals at the same point are
  coalesced so Trakt receives one scrobble. Code: `web/index.html`
  `saveWatch`, `flushPlaybackCheckpoints`, Cast callbacks, and Multiview save;
  `MainActivity.java` `onPause`. Verification: final-checkpoint and Android
  lifecycle contracts in `test/phase4.test.js`.
- **P14 - native media transport.** `MediaButtonReceiver` must resolve exactly
  one service; a cold Android 8+ media-button start performs the foreground
  handshake before dispatch and then stops when no music session exists.
  Hardware rewind/fast-forward targets active native VOD first and falls back to
  WebView audio. Verification: `test/phase4.test.js`, Android build/lint, and the
  emulator VOD-seek stress pass.

## Checks for local and desktop playback

- **P12.** Test Persian digits, accent-free Greek queries and an empty filtered
  page followed by visible results. Open both files of a duplicate episode.
  Verify the selected bytes, restored focus, unique counts, Specials and Up Next.
  Compare saved keys before and after a changed scan. See the
  [library scan rules](docs-architecture.md#local-scan-and-title-pages),
  `test/library-match.test.js`, `test/library-persian.test.js`,
  `test/library-scan-cost.test.js` and `test/watch-keys.test.js`.
- **P15.** Close or change playback token or mode while a seek is pending.
  A deferred seek must never apply to the replacement stream. Scroll Technical
  details to both ends with focus on Close. Run `test/windows-px8-player.test.js`
  and check native playback on hardware separately.

## Change Rule

For any future player fix:

1. Identify the matching contract ID above.
2. Update the code paths listed for that contract.
3. Add or update the listed verification.
4. Run the verification before marking the issue done.
5. If the fix crosses contracts, update every affected row.
6. If the fix changes provider connections, read-ahead, startup reserves, health
   probes, or multi-user capacity, update `docs-streaming-performance.md` in the
   same change.

## Current Owner Requirements

- VOD and TV episodes use full D-pad controls: seek bar plus button row.
- Live TV Up means next channel and Down means previous channel.
- Menu and home shell must become usable in under 1 second.
- Finished movies return to movie details.
- Finished TV episodes play the next episode when available.
- A final TV episode returns to show details.
- Subtitles must not silently disappear: CC selection, version changes, sync changes, and turning subtitles off all need explicit regression coverage.
- Rapid Live TV selection is last-intent-wins independently for the main player,
  split panes, and Multiview panes.
- A season-pack request must never mount or reuse a different episode.
- Sustained web/native VOD stalls must retry the same source once before release
  failover; a blocked live health verdict may skip directly to release failover.
- Native subtitle size and three-cue bounds must match the saved preference.
- Attached local libraries must hydrate after the shell is usable, auto-load a bounded first page from the rail, and request additional bounded pages so Android TV D-pad movement stays responsive in large folders.
- Movies, TV Shows, and attached-library pages must treat the first TV Back as "open this section menu," not "jump Home."
