# Triboon Architecture And Runtime Map

Triboon is a self-hosted streaming app: one admin configures providers, indexers,
metadata, subtitles, Live TV, and users; everyone else joins with normal app
accounts and presses Play. Speed is the product value. The server should pick the
best playable source quickly, direct play whenever possible, and only remux or
transcode when the device cannot play the original stream.

This file is the current architecture reference. If code moves, routes change,
or a cache gets a new owner, update this file and `docs-player-regression-map.md`
in the same change. For usenet capacity, provider connections, read-ahead, and
multi-user startup/seek behavior, `docs-streaming-performance.md` is the
canonical reference.

## Current Snapshot

- Server: Node 24 LTS, stdlib runtime, no runtime npm dependencies in `server/`.
- UI: `web/index.html`, one web app with TV D-pad navigation and browser support.
- Native clients: Android / Android TV / Fire TV (`android/` Java WebView + Media3/ExoPlayer), Windows (`clients/windows-px8/` Tauri/WebView2 + libmpv), Apple iOS/iPadOS & tvOS (`clients/apple/` SwiftUI + AVPlayer), Roku (`clients/roku/` BrightScript/SceneGraph), and Samsung Tizen / LG webOS thin shells (`clients/tizen/`, `clients/webos/`).
- Jellyfin apps: optional door in `server/jellyfin-api.js`, off until Settings
  → Jellyfin apps. Same Triboon accounts. Catalog, disk libraries, and optional
  Live TV + XMLTV guide (`jellyfinLiveTv`, off by default). Direct play runs
  original files (including Infuse Direct Mode and optional 4K direct play via
  `jellyfinAllow4k`, respecting per-user Triboon quality caps while keeping
  transcoded HLS capped at 1080p); incompatible streams fall back to short HLS
  pieces, and Live TV supports direct shared TS/HLS plus rolling MPEG-TS Live
  HLS (`/api/iptv/hls/:idx/index.m3u8`). Continue Watching and Play Next use the
  same account watch rows as the Triboon app (unrestricted profiles), and a resume warms that
  minute. While the picture is not ready the player shows a Loading card.
  The Triboon web, Android, and Windows clients do not use this door.
- Data: atomic JSON store in `TRIBOON_DATA`, AES-256-GCM encrypted settings
  through `server/auth.js` `SecureSettings`, and a local-media-only SQLite
  catalog (`library.sqlite`) for large attached folders. Users, password
  hashes, watch state, library metadata, and caches are persistent but are not
  application-encrypted; filesystem and backup protection remain the owner's
  responsibility.
- Playback order: source-fit, direct play, remux, transcode.
- Security: deny-by-default route table in `server/index.js`; every endpoint must
  declare `public`, `user`, `admin`, or `stream` auth and be covered by tests.
- Delivery: the public GHCR image contains the application only, targets
  `linux/amd64` and `linux/arm64`, and receives credentials/state only at
  runtime through persistent `/data`, the dashboard, or explicit environment
  variables.
- `npm.cmd test` explicitly enumerates every top-level `test/*.test.js` suite
  and runs them sequentially because integration suites share process-wide
  state. The release-contract test requires that list to match the checked-in
  suites exactly and excludes fixture generators. Exact pass counts belong in
  dated `VERIFY.md` evidence, not this long-lived architecture reference.

## System Map

```mermaid
flowchart LR
  subgraph Clients
    Web["Web app\nweb/index.html"]
    Android["Android / Fire TV\nMainActivity.java + ExoPlayer"]
    Windows["Windows client\nTauri + libmpv"]
    Apple["Apple iOS & tvOS\nSwiftUI + AVPlayer"]
    Roku["Roku TV\nBrightScript + SceneGraph"]
    SmartTV["Tizen / webOS\nSmart TV shells"]
    VLC["External player\nsigned stream URL"]
  end

  subgraph Server["Node server/index.js"]
    Routes["Deny-by-default routes"]
    Auth["Auth, users, profiles,\nQuick Connect, stream tokens"]
    Catalog["TMDB + Trakt + watch state"]
    Pipeline["Search, scoring,\nmount, health gate"]
    Stream["NNTP/RAR/VFS stream engine"]
    Transcode["ffmpeg remux/transcode"]
    Subs["Online subtitles\nWyzie + OpenSubtitles"]
    IPTV["Live TV source manager"]
  end

  Store["Atomic JSON store\nsettings encrypted at rest"]
  LocalDb["Local media SQLite catalog\nlibrary.sqlite"]
  Providers["Usenet providers\nNewznab indexers\nTMDB/Trakt/Wyzie/OpenSubtitles\nM3U/Xtream/XMLTV"]

  Web --> Routes
  Android --> Routes
  VLC --> Routes
  Routes --> Auth
  Routes --> Catalog
  Routes --> Pipeline
  Routes --> Subs
  Routes --> IPTV
  Pipeline --> Stream
  Pipeline --> Transcode
  IPTV --> Transcode
  Auth --> Store
  Catalog --> Store
  Pipeline --> Store
  IPTV --> Store
  Routes --> LocalDb
  Stream --> Providers
  Catalog --> Providers
  Subs --> Providers
  IPTV --> Providers
```

## Core Ownership

| Area | Owner files | Notes |
| --- | --- | --- |
| Auth and encrypted settings | `server/auth.js`, `server/index.js` | Users, invites, Quick Connect, admin TOTP 2FA, HKDF-separated HMAC session/stream tokens, session epochs, AES-256-GCM settings, read-only `settings.peek()` on hot paths, and full `userDelete` cascade cleanup (`watch`, `${uid}:*` watchlist, `iptvfavs`, `iptvgroups`, `traktOutbox`, Trakt unlink). |
| Persistence | `server/store.js`, `server/library-db.js` | JSON remains the app state store. `library.sqlite` indexes scanned local-media items with composite sort indexes (`title`, `year`, `rating`) and single-query `newEpisodeInfoBatch()` per grid page, so 80k+ attached files can page and look up without loading every item into the UI. |
| Metadata | `server/tmdb.js`, `server/trakt.js`, `server/index.js` | Single-flight TMDB proxy with 4000-entry recency cache, cached maturity certs, parallel `nextWatchEpisodes()`, encrypted Trakt link tokens, shared keep-alive Trakt HTTP/HTTPS agents (destroyed on shutdown), parallel `pullWatched()`, per-user `traktSyncInflight` dedup with 10 min retry backoff, and profile watch state. |
| Search and source ranking | `server/newznab.js`, `server/scoring.js`, `server/pipeline.js` | Title-safe matching, remake/wrong-title/audio/container checks, quality caps at source selection, health-aware ranking, bounded cold-source hedging, and episode/audiobook-scoped mount reuse. |
| Streaming engine | `server/nzb.js`, `server/nntp.js`, `server/vfs.js`, `server/rar.js`, `server/zip.js`, `server/archive.js`, `server/par2.js`, `docs-streaming-performance.md` | Clean-room NZB mount, requested-episode selection inside season-pack archives, article reads, RAR/ZIP extent maps, obfuscated volume sets renamed/ordered from par2 FileDesc hashes or RAR5 volume numbers, Range streaming, provider capacity, priority lanes, lost-login (480) socket rebuild, a two-minute pause on new logins that keeps the provider plan, a per-account fresh-login breaker, adaptive read-ahead. |
| Playback decision | `server/transcode.js`, `server/index.js`, `web/index.html`, `android/.../MainActivity.java`, `clients/windows-px8/` | Source-fit, direct, remux, transcode; background track + chapter probing (`-show_chapters`, `extractSkipSegments()`) after `/api/prepare` powering `#skipChapBtn` (Skip Intro / Recap / Credits); per-series audio & subtitle language memory (`seriesTrackKey` / `loadSeriesTrackPref` / `saveSeriesTrackPref`); `#sleepBtn` video/Live TV sleep timer; Android native caps and Windows `libmpv` native caps feed server policy; full billed cast shown in Player About across Web, Android, and Windows players. |
| Subtitles | `server/opensubs.js`, `server/mkvsubs.js`, `server/index.js`, `web/index.html`, `MainActivity.java` | Wyzie catalog/release search plus optional OpenSubtitles hash-exact/catalog search, combined ranking, download fallback, WebVTT caches, MKV side-file extraction (`vf._subFfPipes` killed in `releaseMountResources(vf)`) with fast Android 404 retry, and web/native display timelines; built-in extraction is opt-in. |
| Local libraries | `server/index.js`, `server/library-db.js`, `server/library-match.js`, `server/library-keys.js`, `server/watch-keys.js`, `web/index.html` | Folder scan (`O(eps)` show-episode metadata sync, once-per-process legacy thumb sweep), SQLite-backed bounded pages/lookups, async `fs.promises.stat` + stream destroy-on-close for local playback/artwork/thumbnails. A pass lists each folder once and opens only the NFO files that listing shows. An unchanged pass keeps the SQLite rows. The interval auto-scan waits while any stream or Live TV viewer plays (at most 2 h). "Scan now" bypasses that wait. |
| Live TV | `server/index.js`, `server/xmltv.js`, `server/xmltv-worker.js`, `web/index.html`, `MainActivity.java` | Source-scoped shared M3U/Xtream/XMLTV, per-user bounded `iptvAggregateCaches`, precompiled XMLTV/M3U attribute regexes + time-window pre-filtering, warm RAM XMLTV lookup ahead of Xtream panel queries, batched/debounced Xtream EPG persistence, bounded worker-thread guide parsing, coalesced web MSE remux path (0.35 s buffered start), Android native Exo path, and Android device-local personal IPTV. |
| Music Home | `server/ytmusic.js`, `server/index.js`, `web/index.html` | YouTube Music search/home/charts via optional `ytmusicapi`; public search/radio without an account; dual per-user auth — Google Cloud TV-device OAuth (`ytGoogleRefreshInflight` single-flight refresh + Data API v3 playlists/likes/library with public mix fallback) and encrypted multi-format browser sessions (`cookies.txt`/headers/cURL/`browser.json`); lyrics (fetched only when open, 200-entry LRU) + like; tracked `yt-dlp`/`python3` child processes cleaned up on shutdown, bounded 64 KB stderr, hardened tokenized audio proxy with cookie-free trailer fallback, shuffle next-track prefetch, lock-screen seek sync, `#mnSleep` sleep timer, and unified cross-page `#abMini` dock with 1-tap Stop & auto-stop on video/Live TV/trailer start. |
| Audiobooks | `server/audible.js`, `server/pubaudio.js`, `server/archive.js`, `server/scoring.js`, `server/pipeline.js`, `server/index.js`, `web/index.html` | Audible catalog/charts/genre chips + LibriVox/Archive.org Free Classics search/playback (with non-empty cache guard); diacritic-folded subtitle-stripped surname matching and container/health verdict scoring; bounded multi-track `_audioStreams` LRU (3 streams × 16 MB, released on mount teardown); saved `resumeFrac` startup, async chapter loading, persisted `AB.speed`, live sleep countdown, in-place chapter seek, MediaSession speed/position sync, and cross-page `#abMini` dock. |
| Continue Watching | `docs-continue-watching.md`, `server/index.js`, `web/index.html` | Canonical movie/show identity, resume state, quality carry-forward, next-up, and D-pad focus after row actions. |
| Android shell | `android/app/src/main/java/app/triboon/tv/MainActivity.java`, `MusicService.java`, `StreamPrecache.java` | WebView bridge (`WindowInsets.CONSUMED` to prevent double safe-area inset padding on phones), D-pad/back handling, native video/Live TV with atomic `setMediaItem(item, startMs)` start handoff, Player About cast overlay, PiP guide recovery, MediaSession music/audiobook speed-aware controls with guarded notification rebuilds, APK update links. |
| Windows desktop client | `clients/windows-px8/` | Tauri/WebView2 shell with native `libmpv` player (pre-spawned during loading with 25 ms startup poll, event-driven `gamepadconnected`/`gamepaddisconnected` polling), Chromecast V2 bridge, Player About cast display, guarded origin bridge, and NSIS / MSIX installers. |

## Press Play Pipeline

```mermaid
sequenceDiagram
  participant UI as Web/Android UI
  participant API as /api/play
  participant Prep as /api/search + /api/prepare
  participant Search as Pipeline search
  participant Rank as Scoring
  participant Mount as NZB mount/VFS
  participant Player as Web player or ExoPlayer

  UI->>Prep: detail focus warms source search
  Prep->>Search: cached or fresh indexer fan-out
  Prep->>Mount: prepare first viable ranked source in background
  UI->>API: title, profile, caps, optional resume
  API->>Search: reuse cached search/prepared mount when present
  Search->>Rank: title-verified release rows
  Rank->>API: best source under user/device cap
  API->>Mount: fetch NZB, parse, build segment map if not prepared
  API->>API: bounded health gate
  API-->>UI: direct/remux/transcode/native ladder
  UI->>Player: start at resume position
  Player->>API: watch progress / source failover
```

Rules that must not drift:

- User quality caps are enforced before transcoding, at source selection.
- The Sources drawer and the Play button share the same title verification and
  ranking path; manual source selection must mount the chosen release.
- Detail-page source warmup is a startup-speed feature. Title-only warmup
  results can feed the later exact-id Play request. When the Play target is
  stable, `/api/prepare` may mount the first viable source from a small capped
  slice of the ranked list in the background without creating a play session.
  When direct play is safe, `devicePreloadMb > 0`, and profile maturity permits,
  it may return an optional `prefetch: { id, streamUrl, size, budgetMb }` target
  carrying `priority=read-ahead` for on-device pre-caching; otherwise no stream
  URL is returned. Play must reuse or join that prepared/in-flight mount and
  in-flight NZB prefetch instead of repeating source finding, first-article
  probe, mount, or health-gate work. Smash Play while prepare is still running
  joins that title-level job with a narrow race instead of a second full-width
  walk. The warmup carries the quality rank Play will send: when the
  availability check sets the 1080p/4K toggle default after a no-rank warmup
  left, the page warms once more with that rank (3.4.13). Details must not prepare a bare TV show — the Play target is the next
  episode. Opening a trailer keeps preparing that same Play target so
  trailer Play joins the live mount. Details Play, trailer Play, and
  Play Next in the last two minutes must stay on that same warm mount:
  no details flash, no cold Finding-source reset, no second search.
- Prepared, in-flight, and live-mount reuse is keyed by NZB URL plus season,
  episode, and audiobook mode. Loose-file and RAR/ZIP season packs must select
  exactly one requested `SxxEyy` payload before file size is considered, and
  the first-article probe must target that same payload. Missing or ambiguous
  members and post-mount member failures advance this request without poisoning
  release-wide health; a combined range counts only when it covers the request.
  That request-scoped verdict rule applies only to collection-shaped names such
  as season packs and multi-episode ranges: a selected loose-pack article or
  post-mount member failure cannot blacklist sibling episodes. An archive
  first-volume failure stays release-wide because every member depends on that
  volume set, and exact single-episode releases keep missing/blocked verdicts
  cached release-wide so later source walks skip a known-bad release quickly.
  Thus an E05 request can neither mount nor blacklist an unrelated E01 payload.
- Cold Play starts with the top-ranked candidate. If it is still pending after
  800ms, one lower-ranked understudy may start. Once a lower-ranked healthy
  source is ready, pending higher ranks receive only 250ms of final grace and
  no more candidates launch; losing startup consumers are cancelled before the
  winner is registered and warmed. Shared startup work remains alive while any
  other play still consumes it, but a playable first frame must not wait behind
  or leave capacity occupied by a stuck candidate's full mount deadline. A
  terminal missing probe or mount deadline also aborts its underlying startup
  BODY before returning.
- Android capability claims come from the native bridge, not WebView guesses.
  Video caps are decoder-based, but HD-audio passthrough caps must come from
  the active HDMI/ARC/eARC audio output encodings. TrueHD/Atmos/DTS-HD releases
  are preferred and direct-played only when the current native device reports
  matching passthrough support; budget devices and browsers keep the safer
  WEB-sized/remux-to-AAC path. Low-power Android TV and older Chromecast-class
  devices also prefer AVC/H.264 for 1080p auto-picks when an AVC source is
  available, while HEVC/AV1 remain available as fallback/manual sources.
- ExoPlayer `STATE_READY` alone is not a rendered-playback boundary. A READY
  player that wants playback but produces no frames remains under the bounded
  startup watchdog; recovery always preserves the requested timestamp.
- Continue Watching follows `docs-continue-watching.md`: one canonical Home card
  per movie/show, active progress beats next-up, and the saved 4K/1080p source
  class carries into remaining TV episodes.

## Now Watching / Activity

Clients send a lightweight `/api/presence` heartbeat every 25 seconds while the
app is open, whether browsing or watching. These device rows are in-memory with
a 70-second TTL. Players also send `/api/activity` while playback is active;
those Now Watching rows are in-memory with a 45-second TTL. Regular users may
write only their own rows, while only admins may read Settings -> Activity.

The activity store retains at most 60 movie/TV rows from the last three days so
the owner can see recent VOD playback without accumulating a long-term log.
History is written when a title starts or stops, not on every 10s heartbeat.
Live TV/IPTV is current-activity only. Neither location labels nor raw viewer IPs
are written to retained history.

The heartbeat carries both the client path and the stream treatment:

- `player`: `web` or `exo`, showing which player surface owns playback.
- `mode`: the player transport label, such as Direct, Remux, Transcode, or
  ExoPlayer.
- `streamKind` / `streamLabel`: the owner-facing quality status. Movies and
  episodes show `Original`, `Original (remux)`, or `Transcoding`; Live TV shows
  `Live`.
- `clientVersion`: the web or Android app version when the client can report it,
  so the owner can spot TVs/phones that need an update.

This distinction matters because remux is still original-quality playback, while
transcoding means Triboon is actively converting the stream for device support
or a requested quality cap.

## Subtitle Model

Online subtitles are the default production path. The admin chooses
`wyzie-first` (the default), `opensubtitles-first`, `wyzie-only`, or
`opensubtitles-only`. Wyzie uses the dashboard key, or `TRIBOON_WYZIE_KEY` when
the dashboard key is empty, and searches by TMDB/IMDb id plus the selected
release/file hints. The optional direct OpenSubtitles provider is active only
when its API key, display username, and password are all configured; the API
key alone can search upstream, but Triboon needs the login to download a result.

Allowed online providers search in parallel. For a mounted file,
OpenSubtitles first computes its first/last-64-KiB movie hash plus file size for
exact-file matching, then falls back to catalog-id matching. Triboon combines
and ranks the provider rows, downloads the selected SRT/VTT, caches captions per
mount/language, and keeps a persistent OpenSubtitles VTT cache under `/data` so
replays do not burn daily download quota. OpenSubtitles login/JWT/download
failures fall back to the ranked Wyzie ladder when the selected source policy
and configured Wyzie key allow it. Captions are served through signed
stream-scope URLs.

Built-in subtitles are an admin-controlled opt-in because embedded text
extraction may require ffmpeg to scan much of the media file. When built-ins
are off, the web and Android players hide embedded/sidecar rows, skip built-in
prewarm/extraction, and go directly to online captions when the catalog id and
at least one allowed online provider are available. When built-ins are on,
release sidecars and embedded text tracks can be tried before online fallback,
but bitmap-only subtitle tracks are not useful as WebVTT captions.

Android native playback displays server-provided VTT through Triboon's native
overlay so subtitle version changes and sync changes do not rebuild ExoPlayer.
The web overlay respects left, right, and bottom safe areas and caps its height
above the player controls. The native overlay applies the S/M/L caption-size
preference, converts line-break tags and safe entities, removes remaining
markup, and displays at most the last three overlapping cue texts. The current
native path is intentionally online-first for stability; deeper embedded-track
handoff would need a separate Media3 subtitle contract and device matrix.

When built-in subtitles are off, web playback also skips the optional 1.4-second
track-probe wait before warming online subtitles. Optional embedded extraction
must not delay the default online-caption path.

The manual sync nudge is applied exactly once per player. The server can bake
`&shift=` into a VTT (`shiftVtt`); the web player moves cues itself
(`applySubShiftToCues`), so its `<track>`/fetch URL never carries `shift`
(`webSubtitleFetchUrl`). Android strips the parameter and applies the nudge in
its overlay. The Windows shell strips it from `sub-add` and sets
`sub-delay = nudge − stream offset`, because a server-side seek restarts the
stream clock at zero. Alass on-demand sync measures two 30-second witness
slices; a disagreement over 1.5s asks a third slice, and when that cannot settle
it the same slices are heard again with 10s of audio past both ends (two that
agree win, else nothing is applied). One over 600ms is logged as framerate drift
while the slice nearest the playhead still wins; a confirmed stretch pivots on
that slice's middle line.

The web caption clock (`subtitleMediaNow`) follows the picture, not the browser
cue scheduler. Every start and seek arms a 20-second landing window
(`armSubtitleSeekLanding`): while the picture clock is still far from the seek
target the last line is held, so the OLD clock cannot walk the words during a
server-side seek. "Far" is `3s + wall time since arming` (`subtitleSeekLanded`),
because captions can attach seconds after the picture started (a cold online
fetch, or CC turned on by hand); a fixed 3s froze the resume-point line for the
rest of the window. Alass auto-sync waits on the same rule.

A copy-remux can only start on a keyframe. Asked for 12:30, ffmpeg
(`-noaccurate_seek -ss`) begins at the keyframe before it and `make_zero`
stamps that frame 0:00. Every player used to assume 0:00 == the asked second,
so the clock, saved progress, and captions ran up to one GOP early (measured
2–4s on a 5s-GOP clip, 7.7s on a real resume) after each Resume or skip.
`GET /api/keyframe/<mount>?at=N&before=1` (stream scope) answers the keyframe
at-or-before N via one demuxer seek plus one packet
(`ffprobeKeyframeAtOrBefore`); answers are kept per (mount, second). The web
player (`remuxKeyframeStart`, `withRemuxStart`) asks first — synchronously
when already known, otherwise a sub-second probe capped at 1.5s — then
requests the remux from that second (+2ms so a rounded pts can never land
one GOP early) and makes it `startOffset`. The same corrected second goes into
the Android/Windows handoff payload (`nativeVideoHandoff`), so native
`startOffset + position` is the picture too. Transcode (`-ss` on a re-encode)
and direct play are exact and skip the probe. A probe that fails or times out
falls back to the asked second, which is the pre-3.3.1 behavior.

## Streaming Performance / Multi-User Capacity

Triboon treats performance as a capacity model, not a single "more connections"
knob. The owner configures provider connection limits, expected simultaneous
users, quality mix, server download/upload speed, and buffer targets in Settings
-> Streaming performance. The server then saves an adaptive profile that the
playback pipeline uses for read-ahead and health probes.

The detailed contract is `docs-streaming-performance.md`. Keep this section as
the architecture summary only; do not duplicate tuning formulas here.

Required behavior:

- Provider connection limits are per account and may be up to 150, because some
  plans advertise 100+ connections. The recommendation flow should still avoid
  using more connections than the server/network can use efficiently.
- Multiple usenet providers combine into one pool, but each provider keeps its
  own cap. Least-loaded healthy providers receive article work first.
- NNTP work is priority-laned: startup/seek work outranks playback, playback
  outranks health checks, and health checks outrank background read-ahead.
- Read-ahead is adaptive. 1080p and 4K targets are saved as seconds for the
  owner, but the engine enforces them as a bounded article window so starts and
  seeks stay fast for other users.
- A disk segment cache is optional and off by default (Settings → Streaming
  performance). When it is on, opening a details page saves the start, the end,
  and the Continue Watching spot. It also stores decoded articles the server
  already fetched, plus the NZB XML and the RAR/ZIP map, under `TRIBOON_DATA`.
  The place you stopped is kept ahead of ordinary pieces. A healthy search is
  reused for 2 hours. A missing or blocked release is still skipped for 6 hours.
  The same file's probe result is remembered so a second Play does not ask
  ffprobe again. A screen that says it cannot do Dolby Vision starts the
  normal copy. The Dolby Vision file stays in Sources, and Continue Watching
  still resumes the file you already had. It does not download a whole movie, and it does not open extra usenet sockets.
  Repeat Play, skip-back, and Continue Watching of those same pieces read disk
  before Usenet.
- Health checks keep the 500ms upfront gate. Background triage is lower priority
  and must never starve the segment the player is actively waiting on.
- Web and native VOD distinguish readiness from real playback. Startup without
  a first frame is bounded at 10/18 seconds on web and 7/12 seconds on Android
  (normal/heavy). Established stalls retry the same source, playback kind, and
  timestamp once after 30/45 seconds. A blocked live health verdict or a second
  sustained stall advances to the next ranked release at the same timestamp;
  it never changes episodes. A missing server session re-mounts the same title.
- Historical local-only Easynews benchmark evidence supports the original
  fast-start assumptions, but it is not part of a clean clone and is not a fixed
  runtime rule. Do not reintroduce hardcoded "16 warm connections" or "8-12
  read-ahead" behavior without updating the capacity reference and tests.

## Live TV / IPTV Source Model

Live TV providers are first-class sources/playlists. There is no longer one
global IPTV cache that every provider shares.

```mermaid
flowchart TD
  SettingsUI["Settings Live TV form\nweb/index.html"] --> Add["POST /api/iptv/sources"]
  SettingsUI --> Delete["DELETE /api/iptv/sources/:id"]
  PrefUI["Preferences Live TV form\nweb/index.html"] --> MyAdd["POST /api/me/iptv/sources"]
  PrefUI --> MyDelete["DELETE /api/me/iptv/sources/:id"]
  Add --> EncSettings["Encrypted settings.iptvSources"]
  MyAdd --> EncSettings
  MyDelete --> EncSettings
  Delete --> EncSettings
  Delete --> Cleanup["clearIptvSourceRuntime\n+ delete source disk caches\n+ remove source favorites/groups"]
  MyDelete --> Cleanup

  EncSettings --> Sources["iptvSourcesFromSettings\nlegacy default source fallback"]
  Sources --> UserSources["iptvSourcesForUser"]
  UserSources --> Channels["loadIptvChannelsForSource"]
  Channels --> DiskCaches["iptvcaches[sourceId]\nepgcaches[sourceId]\nxtreamepgcaches[sourceId]"]
  Channels --> XmltvWorker["server/xmltv.js + worker\nbounded carried-channel parse"]
  XmltvWorker --> DiskCaches
  Channels --> Aggregate["aggregateIptvChannels\nsource-scoped channel ids"]
  Aggregate --> LiveUI["/api/iptv/channels\nLive TV page"]
  Aggregate --> Playback["/api/iptv/native/:idx\n/api/iptv/stream/:idx"]
  DiskCaches --> Guide["/api/iptv/guide\n/api/iptv/epg/:idx\nindex + stable cid"]
  Guide --> PiP["Live TV guide\nplayer PiP guide\nbrowser Multiview"]
  Playback --> Android["Android ExoPlayer\nprovider TS/HLS then server remux"]
  Playback --> Web["Browser MSE\nserver fMP4 remux"]
  AndroidPrefs["Android Preferences\npersonal IPTV on this TV"] --> AndroidStore["Android Keystore-backed\nprivate storage"]
  AndroidStore --> AndroidDirect["Device-side Xtream/M3U load\nno server/VPN hop"]
  AndroidDirect --> LiveUI
  AndroidDirect --> Android
```

Source contract:

- `settings.iptvSources[]` stores source identity, type, display name, M3U URL or
  Xtream host/user/pass, optional XMLTV URL, enabled flag, and user visibility.
- User-owned playlists are also stored in `settings.iptvSources[]`, with
  `ownerUserId` and a one-user visibility list. Browser, Android TV, and other
  signed-in clients use the same account source through `/api/me/iptv/sources`.
- Legacy single-source settings (`iptvMode`, `iptvUrl`, `xtHost`, `xtUser`,
  `xtPass`, `epgUrl`, `iptvUsers`) still migrate through a compatibility
  `default` source only when no new source list exists.
- `iptvcaches`, `epgcaches`, and `xtreamepgcaches` are keyed by source id.
  The old singular `iptvcache`, `epgcache`, and `xtreamepgcache` exist only for
  default-source compatibility.
- Xtream disk channel caches never persist stream URLs with credentials; URLs
  are rebuilt from encrypted settings at read time.
- Aggregated channel ids are source-scoped so duplicate channel names or URLs in
  two playlists do not collide.
- For a viewer of a source someone else set up, HLS playlist items are rewritten
  to `/api/iptv/media/:idx/:id`, an opaque server route, so provider addresses
  stay on the server and each hop passes the same address check as the channel.
  ffmpeg reads every non-admin's channel through this route. Admins, and a
  viewer playing their own playlist, keep provider addresses.
- Favorites and hidden groups are user data, but entries belonging to a deleted
  source must be removed during delete cleanup.
- Adding, deleting, and re-adding the same playlist must fetch a fresh source
  cache and must not revive deleted channels.
- XMLTV downloads are single-flight per source/key and capped before parsing,
  so a cold multi-channel guide request cannot multiply a large download or
  worker. Headerless `.xml.gz` payloads are detected by their gzip signature and
  the expanded body is capped too. The decoded guide buffer is transferred to a
  globally two-wide worker queue, filtered to channels the playlist actually
  carries, and terminated cleanly on timeout or shutdown. Non-2xx responses are
  failures, never empty-success caches. Source edit/delete invalidates the old
  generation, and shutdown aborts and drains downloads/workers before the store
  closes, so late work cannot resurrect a cache. A valid stale cache may be
  served while refresh runs so guide parsing never blocks video, zaps, health
  checks, or the HTTP event loop.

Playback contract:

- Browser Live TV uses the server fMP4 remux path and must close the previous
  fetch/reader/remux before opening the next channel.
- Provider connections (3.5.1): a source may set `maxConnections` (1 to 10;
  empty means no limit). Every provider stream the server holds for the source
  counts: shared hubs from TV apps and browsers (a lingering one too) and a
  legacy browser remux whose ffmpeg opens the URL. Joining a channel that is
  already flowing costs nothing. A new stream over the limit stops lingering
  streams of the source first, then the oldest, and opens at once with the usual
  short retune grace; the stopped player gets "This channel was stopped because
  the provider allows N connections" when it asks again (the page asks once when
  a stream is cut mid-play), and a retry from that stopped screen within 20 s of
  its last try gets that answer (and renews the 20 s) instead of stopping the
  other stream; any other screen stops the oldest stream as usual. An HLS
  playlist request (not counted) is held back the same way but never stops
  another stream. A new stream also
  ends every lingering hub the same user left on the same source on a different
  channel (any screen or app), not only the one on its own slot. A hub whose
  opener left before the provider answered is failed and removed, so the channel
  plays for the next viewer. A browser TS pipe that fails runs the URL remux
  fallback on the same request, and the hub it leaves closes at once.
- The shared live TS feed retains a rolling join buffer targeting 3 MiB.
  Each viewer socket or browser FFmpeg input has its own 8 MiB backlog limit.
  A stalled consumer must not stall other viewers. For a lone reader of a finite
  stream, pause and wait for drain so the response can finish intact.
  See `test/iptv-connections.test.js` before changing this behavior.
- Channel hydration is last-intent-wins. Main, split, and Multiview surfaces own
  independent monotonic tune epochs; a slow response from an older selection
  must not retune after a newer zap or revive a closed pane.
- Browser Live TV owns the live-only player chrome. It hides VOD subtitle,
  audio, surround, and quality controls, shows favorite, and keeps movie/show
  playback controls unchanged.
- Browser Multiview is a separate Live TV surface launched from guide contexts.
  It uses isolated MediaSource state per pane against the same server fMP4
  remux path, supports two, three, or four panes, and routes audio only through
  the highlighted pane. Two panes are side-by-side, three panes use a featured
  primary pane plus two smaller panes, and four panes use a 2x2 grid. Guide
  launchers and close controls stay icon-led so the surface matches the rest of
  the player chrome and remains D-pad scannable. Android TV exposes the same
  Live TV and PiP guide launchers, but only this explicit Multiview surface may
  use the WebView/server fMP4 path, and only after a MediaSource support check.
- Pane hover/focus changes the audible pane. OK on a filled pane opens a compact
  pane action row; Live TV panes expose fullscreen/return, swap screen, change
  channel/title, and close screen, while movie/show companion panes also expose
  Back 10s, Play/Pause, and Forward 30s. Empty panes still open the picker
  directly. Browser fullscreen is an internal zoomed-pane state inside
  Multiview so Back/Escape returns to the grid without remounting streams. Swap
  changes visual order only, letting a 3-up secondary pane become the featured
  pane while its MediaSource/video element stays mounted.
- Multiview is capped at four panes because each active pane can consume a
  provider stream and server remux work. Pane failures stay local to that pane
  instead of closing the whole player. Provider `429`/rate-limit responses are
  surfaced as likely IPTV account stream limits so users know why only one
  active channel may work on a single-line provider plan.
- The picker includes Continue Watching as a companion source. Browser
  Multiview can carry an active movie/episode into the first pane or start one
  Continue Watching movie/show through the normal `/api/play` source-selection
  path. VOD companion playback is limited to one pane until explicit capacity
  accounting exists for multiple NZB mounts, health gates, read-ahead windows,
  remuxes, and transcodes. VOD pane seeking follows the main player policy:
  direct playback seeks the element, while remux/transcode panes restart that
  pane at the requested timestamp.
- Account personal IPTV uses the same server playback, guide, source cache, and
  delete cleanup path as shared playlists. Stream URLs bind both the channel
  position and source-scoped channel id so a stale channel cache cannot drift to
  another user's source.
- Server/account channels and Android device-local channels start loading in
  parallel and merge deterministically server-first. Concurrent callers join
  one Android bridge load; a foreground caller may extend that same request's
  timeout instead of creating a duplicate callback slot.
- Now/next and timeline requests bind each mutable channel index to its stable
  source-scoped `cid`, including their browser memo keys. The server resolves a
  drifted index by stable id when possible and returns 409 only when that
  channel identity no longer exists, which tells the client to reload the
  lineup.
- Android TV/mobile tries native provider-compatible HLS/MPEG-TS URLs first.
  Xtream prefers TS, with HLS as fallback, then the server stereo-AAC fMP4 remux
  path for devices or providers that cannot hold the native stream directly.
- Android TV/mobile normal single-channel playback must not use browser Live TV
  over the WebView. The explicit Multiview feature is the exception: it is
  launched from D-pad reachable Live TV/PiP guide buttons and uses the
  browser/server fMP4 surface only when the Android WebView supports
  MediaSource. A future native Multiview can replace this with a dedicated
  Media3/ExoPlayer multi-surface design plus memory, decoder, and
  provider-connection testing.
- Android TV can also hold personal IPTV sources in the native app. Those
  sources are loaded by `MainActivity.java` from the Android device network,
  merged into `web/index.html` Live TV rows, and played directly by ExoPlayer.
  They are encrypted with Android Keystore-backed app storage, intentionally not
  sent to the Triboon server, not included in server guide caches, and not
  shared with other users or devices.
- Every server IPTV URL open runs through the SSRF guard. Node HTTP fetches use
  a pinned DNS lookup, and the browser fMP4 remux path gives ffmpeg a pinned IP
  URL plus the original `Host` header with upstream redirects disabled.
- Android device-local IPTV validates every resolved address, including
  IPv4-mapped IPv6 and NAT64 forms. ExoPlayer and subtitle/manual HTTP fetches
  connect to the pinned address and send the original `Host` header. Hostname
  HTTPS device-local IPTV is not allowed in this Android shell because it cannot
  be DNS-pinned without replacing the TLS socket stack; add those providers as
  account/server IPTV instead.
- Provider errors are sanitized. Logs may include source id, channel name,
  status, and reason, but never credential-bearing provider URLs.
- A provider 401/403/429 against a cached Xtream stream id must force-refresh
  the source list and retry the same cleaned channel before surfacing failure.
- Background Live TV warmups must not steal responsiveness from active playback;
  visible guide/now-next requests still use bounded source-specific guide paths.

Related verification:

- `test/iptv-cache.test.js` covers source-scoped channels, delete cleanup,
  clean re-add, large M3U stream parsing, XMLTV persistence, retune cleanup, and
  provider failure handling.
- `test/xmltv.test.js` covers entity decoding, carried-channel filtering, and
  worker parsing without monopolizing the main event loop.
- `test/phase4.test.js` covers tune epochs, single-flight device loads,
  concurrent server/device merging, and stable guide ids.
- `test/security.test.js` covers route auth and IPTV credential redaction.
- Android stress QA should include 20 Live TV zaps, PiP guide open/back loops,
  and no fatal/provider-protection log markers.

## Data Model

The app state store remains JSON buckets through `server/store.js`. Large
attached local-library scans are the one exception: scanned media items live in
`TRIBOON_DATA/library.sqlite` via `server/library-db.js`, while the library
definitions stay in JSON.

| Store bucket | Owner | Purpose |
| --- | --- | --- |
| `secret` | `server/auth.js` | Generated app secret when `TRIBOON_SECRET` is not supplied. |
| `settings` | `SecureSettings` | Encrypted admin settings: providers, indexers, TMDB, subtitles, Trakt app and linked Trakt OAuth tokens, Live TV sources, streaming performance profile. |
| `users`, `invites` | `server/auth.js`, `server/index.js` | Accounts, roles, profile policy, session epoch, invites, encrypted admin TOTP secret, hashed recovery codes. |
| `watch`, `watchlist` | `server/index.js`, `server/trakt.js` | Per-profile progress, watched state, watchlist, Trakt-imported fallback rows. Keys are described under "Watch keys of library items" below. |
| `watchOrphans` | `server/watch-keys.js`, `server/index.js` | Saved rows kept aside for 30 days: rows the 3.4.16 migration could not confirm, rows of files that left the library, rows of a deleted library. Each keeps its original key and table; undo is a move back. |
| `watchKeyState` | `server/index.js` | Path of the one-time `watch.json`/`watchlist.json` backup (`backups/watch-keys-<time>/`), per-library counts of the last pass, and the last 3000 row moves. |
| `activityHistory` | `server/index.js` | Admin-only, at most 60 movie/TV playback rows from the last three days; Live TV/IPTV rows and location are not retained. |
| `trakt`, `traktOutbox` | `server/trakt.js` | Legacy migration/sync marker bucket and queued scrobble/export operations. OAuth tokens must live encrypted inside `settings.traktTokens`, not plaintext `trakt.json`. |
| `libraries` | `server/index.js` | Attached local folders, owner visibility, kind, path, and display metadata. |
| `library.sqlite` | `server/library-db.js` | Scanned local media catalog: item payloads, TMDB ids, episode keys, genres, sort/page indexes, and local lookup support. |
| `libitems` | `server/index.js` | Legacy scanned-item compatibility bucket. New successful scans delete the JSON copy when SQLite is available. |
| `verdicts`, `ixusage`, `tmdb-cache` | `server/store.js`, `server/index.js`, `server/tmdb.js` | Health verdicts, per-indexer daily usage, metadata cache. |
| `iptvcaches`, `epgcaches`, `xtreamepgcaches` | `server/index.js` | Source-scoped channel, XMLTV, and Xtream guide caches. |
| `iptvfavs`, `iptvgroups` | `server/index.js` | Per-user Live TV favorites and hidden groups. |
| Android `personalIptvSources` | `MainActivity.java` | Device-local IPTV sources saved through Android Keystore-backed private preferences, redacted before the web UI reads them. |

### Local scan and title pages

Movie and TV scans guard against replacing a good catalog with a partial one.
The limits are 10,000 eligible top-level entries, 5,000 entries per folder,
2,000 episode files per show and 50,000 rows per library including show rows.
Overflow or a read error on previously indexed storage can stop the scan before
replacement. A successful scan can still remove files that genuinely disappeared.
Explicit matches and NFO IDs take precedence. Automatic matches can lose a link
when title aliases, year or sequel checks reject it. Compare the prior and new
results on a copy before changing matching rules.

For title search use `GET /api/libraries/:id/items` with `q`, `offset` and
`limit` (1–500). The server echoes a nonempty title query as `query`. An episode
request with `showIdx` ignores `q`. Maturity filtering can leave an empty page
with `hasMore` still true. Advance by the requested page size within bounds,
even if fewer items are visible. Keep the selected file distinct from the
season/episode numbers used for counts and Up Next. See
[Continue Watching](docs-continue-watching.md#identity-rules).

### Library watch keys

Progress, watched ticks, the watchlist and Continue Watching name a library item by its place on
disk, never by its scan position (`server/library-keys.js`):

- A film in its own folder: `local:<library>:<12 hex>` hashed from the folder path relative to the
  library folder. A loose film file: the file path without its extension. A show: its folder.
  An episode: its show's key plus `:s<N>e<M>`; when two files of one show carry the same season and
  episode, the first by path keeps that key and the others are keyed by their file path.
- Paths are Unicode NFC with `/` separators and no case folding, so Windows, Docker and a changed
  library path give the same keys.
- A matched title saves under its catalog key (`tmdb:movie:<id>`, `tmdb:tv:<id>`,
  `tmdb:tv:<id>:s<S>e<E>` for episodes of a matched show), shared with the Usenet copy and Trakt.
  Two show folders of one library on one TMDB id keep local episode keys.
- The scan stores `key` (and server-only `relPath`, `fileSize`) in each item payload; pages get
  `watchKey` (the key to save under) from `localItemPayload`. A legacy key `local:<lib>:<position>`
  has at most 5 digits; a stable id is always 12 characters.
- The server stamps `meta.localKey` and `meta.relPath` on every save it can tie to a library item
  (the page's `localKey` hint for catalog keys is checked, client-sent values are dropped).

Every library pass (a scan, and a boot pass over the stored items a few seconds after start) runs
`reconcileLibraryWatch` (`server/watch-keys.js`), for every user and profile:

1. Legacy position rows move to the item that position named in the previous pass when the saved
   title (or the 3.4.15 file name in `meta.source.name`) confirms it; else to the one item of that
   pass with that title; else they are kept aside in `watchOrphans`. A title that appears twice in
   the library is only carried by file name, and not at all when the twins share the file name too.
   An episode row whose title lacks SxxEyy (a Continue Watching card drops it) is checked against the
   code in `meta.genre` / `meta.q`. With no previous pass (the library database could not open),
   legacy rows wait.
2. When an item's watch key changes (a match gained, lost or changed: Fix match, a switch to
   "Folder & NFO only"), its rows move with it (owner rule: progress carries over). A row on a
   catalog key stays only when it is shown to be another copy: `meta.localKey` names another item,
   `meta.source.name` is another file (a Usenet release), it was imported from Trakt, or its user
   cannot see this library. A catalog key another library item still owns stays. On a merge the
   newer row wins, except that a Trakt import never beats the user's own row, and a watched tick is
   kept over a newer row of 30 s or less (a replay started from a catalog page). When several copies
   of one catalog title change keys at once, each row follows the copy its stamp or file name names.
   A row that changes catalog title loses `traktExportedAt`, so it is sent to Trakt again. A 3.4.15 file name counts only with a saved title and kind that
   agree (generic names like `01.mp4` repeat).
3. A file that vanished and one that appeared with the same name and size (never the modified time)
   carry the rows; a show folder follows when half its episodes pair. The same file under a new key
   (a doubled episode taking over the S/E key when the other copy is removed) carries its rows.
4. Rows of files that left the library are kept aside (not on a pass that lost half the library),
   come back when the file returns, and are deleted after 30 days.

**Old automatic links (3.8.2).** A stricter matcher can already present both
versions of the item as local even though the previous raw record still has
an automatic TMDB ID. On a changed scan that drops that ID, recovery requires
the same stable local key, kind and file or show directory. The old catalog row
must be stamped with that exact `meta.localKey`. A conflicting saved path or
source filename, invisible library, Trakt import, another claim to the catalog
key or existing destination row blocks this recovery. There is no new startup
scan. Unstamped rows do not qualify for this special case. See
[test/watch-keys.test.js](test/watch-keys.test.js).

Before the first move, `watch.json` and `watchlist.json` are copied to
`backups/watch-keys-<time>/` (path in `watchKeyState`). Up next for local shows is built from the
library database (`nextLocalEpisodes`), so it needs no TMDB key. Jellyfin item ids stay
`l<lib>i<pos>`; its reads and writes map them to the item's stable key. `/api/local/<lib>/<pos>`
URLs and their token scopes are still positional.

When changing persistence, update:

- the store bucket owner here,
- route auth coverage,
- migration/compatibility behavior for existing data,
- focused tests that prove old data still loads safely.

## Client Responsibilities

### Local subtitle tracks

The player requests captions through the existing `/api/tracks` and
`/api/releasesub` routes. With built-in subtitles enabled, a local mount
looks for text files matching the video's basename, optionally followed by
dot-separated language and accessibility tags. Discovery runs alongside
the track probe. The mount keeps up to 12 entries and reads a selected
file only after checking its identity and 5 MiB limit. Play and range
requests do not wait on directory scanning.

On Apple devices, `/api/filesub` carries an embedded Matroska track whose
cues arrive as the file is read. The player supplies its current title time
on selection and seek and requests more cues near the end of its coverage.
Normal subtitle files are downloaded once. Pausing stops periodic refreshes.

### Apple playback and saved positions

On iPhone and iPad, `TriboonShellView` presents one player while the session
has an active request. `IOSPlaybackSurface` observes that request. An episode
change updates the existing player view and its controls. Only the matching
request may close the player or publish newly loaded track choices.

On Apple TV, `TVAppState` saves progress periodically, on pause, when Menu
hides the controls, and when the app leaves the active state. Stop captures
the title clock before tearing down AVPlayer and refreshes Continue Watching
after the save. A refresh that started before a newer save cannot overwrite
that result.

Apple TV uses the selected local show’s library entries for Next and Episodes.
When Continue Watching has only a file index, the player resolves it within
the current profile and loads the episode list after playback starts.
Alternate encodes of an episode count once. A late response cannot replace
the queue for a different playback request.

### Original language for recommendations

Home and Discover use the existing recommendations by default. The profile's
`catalogLanguage` preference is either `all` (also the fallback for a missing
value) or a two-letter TMDB original-language code. Updated clients sync it
through `/api/me/prefs` and read it when entering a profile. Resetting the
filter saves `all` explicitly so other devices can pick up the change.

Choose **Original language** in **My settings → Display** on web-based clients,
**Settings → Display & Playback** on Apple TV, or **Account** on Roku. The
picker offers 34 languages plus **All languages**. All languages includes
titles outside that list and titles without language metadata.

For a selected language, use `with_original_language` on TMDB Discover
requests and check the original language of items from editorial feeds.
Keep the profile's maturity checks. Discard stale recommendation results
when the profile or filter changes. Search, Movies, TV Shows, Watchlist,
Continue Watching, local libraries, playback, audio and captions keep their
existing behavior.

### Hide coming soon

A profile can hide titles that cannot be watched at home yet. The
`hideComingSoon` preference is `1`, `0` or missing (show). It syncs through
`/api/me/prefs`. Choose **Coming soon** in **My settings → Display** on
web-based clients, **Settings → Display & Playback** on Apple TV, or
**Account** on Roku.

The server does the filtering in `/api/tmdb/`. Clients send `_rel=1` to hide
or `_rel=0` to show; the server removes the parameter before asking TMDB. An
app that sends neither follows the choice saved for its profile. A film stays
when it has a past digital, disc or TV date, or when its cinema date is more
than 120 days old, which is the rule the detail page uses for its Coming Soon
label. A show stays once its first episode has aired. List rows carry only the
cinema date, so films from the last year need one extra TMDB lookup, kept in
memory for 12 hours. If TMDB does not answer, the cover stays.

Discover requests get today's date as their upper limit, so pages stay full.
Search, Watchlist, Continue Watching, local libraries, a title's own page and
upcoming episodes of watched shows are never filtered.

### Age limits in Jellyfin apps

Shelves, search, details, similar titles, Favorites, Resume and Next Up apply an
age limit, as playback does. A Jellyfin app cannot say which profile is watching. The
limit is therefore the least restricted profile without a PIN, or, when every
profile has a PIN, the least restricted profile. In that last case playback still
allows only G titles. The account cap always applies.

Hidden titles are left out before a page is cut, so pages stay full. One request
checks at most 800 catalogue titles and stops after 8 seconds. Certifications are
remembered for 7 days, so the next request continues further. A count-only request
(`Limit=0`) may include hidden titles in a large library. Accounts without a limit
skip all of this. Hide coming soon does not apply to Jellyfin apps.

### Browsing on TV

Movies, TV Shows and scanned local libraries share one layout choice.
Watchlist remembers its own. Each TV stores Rows or Full-screen grid locally.
Show backdrop applies to all four sections and leaves Home and details alone.
Changing a layout preserves the existing sort, filters and playback paths.

- Android TV, Fire TV, webOS and Tizen use Settings → Display. Movies and TV
  Shows start in Rows, Watchlist in Full-screen grid and artwork on. The grid
  uses the rendered viewport and scale. At Medium it targets 6, 7, 8 and 9
  posters per row on 720p, 1080p, 1440p and 2160p surfaces respectively.
  Small adds a column and Large removes one, subject to available space.
  The filter bar stays above the grid. Mount only the visible rows and a
  buffer row on either side. A remote poster uses its backdrop fallback only
  if the poster fails or is missing. Up and Down keep the column where
  possible. In the full-screen grid, move through the visible rows before
  scrolling. Reveal a new row at the bottom on Down and at the top on Up,
  including when only one full poster and part of another fit. Keep the
  title and year visible. From deep in the grid, remote Back returns to the
  first poster. Up then reaches the filter bar and Right reaches sorting.
  Rows retains its previous column on Up.
  The full-screen catalog fetches metadata for all complete rows and two
  more rows on entry, increasing to four extra rows during remote scrolling.
  The artwork buffer stays at one row on each side. Keep the logical top row
  during D-pad paging because rounded scroll pixels can select the prior row.
  Scanned folders request whole rows for the viewport and two extra rows,
  capped at 120 items per request. Measure the grid with the library actions
  visible and keep episode lists out of the folder prefetch path.
- Roku uses Account → Display options. Both choices start in grid mode with
  artwork on. The reported UI resolution selects a 9 × 3 Full HD grid or
  6 × 2 HD grid. Rows shows seven posters with the focused title's details.
  Build Watchlist tiles in batches while retaining metadata for sorting.
- Apple TV uses Display & Playback. Both start in grid mode with artwork off.
  The lazy grid uses available width and display scale. With the rail
  collapsed, Medium targets six columns on 1080p and seven on 4K.
- A TV capable of playing 4K video may still render its interface in HD.
- Phone and desktop layouts have no TV controls. The settings stay on the
  device and do not change profile preferences on another client.

### When the server cannot be opened

Every app shows a Triboon connection screen in place of a browser error page or
a bare address form. It has three states: **No connection** (the device has no
network at all), **Can't reach your server**, and **Your server isn't ready
yet** (502, 503 or 504). Working internet is never required, so a server in the
house still opens when the internet is down.

- It tries again every 10 seconds and opens Triboon when the server answers.
  The address and the sign-in stay saved.
- 401, 403 and 429 are answers from the server or its login wall, not a dead
  server. A normal start sends no extra request first.
- If the connection drops while browsing, the page stays and a small notice
  appears after two failed requests and one failed check of the server itself. The screen never covers or takes the remote from a playing video.
- The screen never shows the address or a raw error. **Network settings** is
  offered on Android only.
- Web, Windows, Samsung and LG share `clients/shared/connection-screen.js`.
  Edit that file, then run `node scripts/sync-connection-screen.js`. Android,
  Apple and Roku have native versions with the same words and timing.
- A plain browser that opens Triboon while the server is off still shows its own
  error page, because nothing of Triboon has loaded yet.

### Web UI

- Owns navigation, D-pad focus, browser player chrome, Live TV guide UI, Settings,
  and player overlay behavior.
- Must show a usable shell in under 1 second on Android TV-class devices.
- Must lazy-load large local libraries and catalogs after first focus.
- Uses `/api/libraries/local-lookup` to resolve playable local copies on demand
  instead of loading every attached-library item on startup.
- Sends `/api/presence` while the app is open and `/api/activity` while a user
  is watching. Online devices and Now Watching are in-memory presence views;
  up to 60 recent VOD rows persist for three days. Live TV and location do not.
- The player stats panel is a basic support/debug view: player path, quality,
  source/file label, size, position, buffer, video/audio format, dropped frames
  where available, and bandwidth estimate where available.
- Must keep Live TV categories in their own lane: Up/Down stays in categories,
  Right enters channels.

### Android TV

- Owns native Media3/ExoPlayer playback for VOD and Live TV. The fullscreen
  path uses a `SurfaceView` player surface, decoder fallback, exact seeks,
  seeded bandwidth, byte-bounded VOD buffers, short back buffers, live
  target-offset tuning, and conservative-device HLS caps. Audio offload stays
  off. A nearest-frame seek or that sound shortcut used to replay about one
  second in the middle of a movie. The seek bar track stays tall enough to
  see on a phone and a TV. Progress reports fractions of a second. With debug
  logging on, a backward clock writes how far it moved and why. A pause is
  not written down. A wait for bytes, a dropped connection, and a crash are. `STATE_READY` does not count as started until ExoPlayer
  actually plays. Sustained post-start VOD stalls trim UI caches and retry the
  same source at the last trustworthy timestamp once; a confirmed dead source
  or repeated stall advances releases without changing episode or position.
- Sends native capability claims to the web UI/server before source selection,
  including HDMI/ARC/eARC audio-output passthrough flags for AC3, E-AC3, E-AC3
  JOC, DTS, DTS-HD, and TrueHD. Conservative/budget device detection is allowed
  to suppress HD-audio passthrough even when a codec appears in MediaCodec, and
  low-power devices prefer 1080p AVC/H.264 over HEVC/AV1 for automatic playback
  to keep startup, seeking, and recovery stable on older Chromecast-class boxes.
- Sends native playback stats back to the web UI during ExoPlayer playback and
  exposes the stable GitHub APK aliases through a guarded update-link bridge.
- Shows a native setup/compatibility screen before loading the WebView, refuses
  very old WebView providers, hardware-layers the WebView, defers APK-update
  cache clearing until after first paint, and trims caches on Android low-memory
  callbacks.
- Routes Back through the web `__tvBack()` contract unless native sheets/player
  chrome need to close first.
- Recovers WebView renderer crashes by restoring the last app route or promoting
  native playback out of PiP.
- Applies the web S/M/L subtitle preference to the native overlay, cleans VTT
  markup/entities, and bounds overlapping cue text to the last three entries.
- Excludes server addresses, login state, and device-local IPTV credentials from
  Android cloud backup and device-to-device transfer; users reconnect after a
  restore.

### Windows desktop

- Uses Tauri v2/WebView2 for the shared Triboon UI and a dedicated native
  libmpv window for VOD and Live TV. The web state machine remains authoritative
  for source selection, playback identity, watch state, Trakt, next episode,
  subtitles, and guide state; Rust owns the native window, mpv lifetime, input,
  and event observation.
- Keeps one mpv owner alive across source, quality, seek-remount, and episode
  replacement. The player window and last frame/loading surface stay topmost
  during asynchronous replacements so show details never flash between
  episodes.
- Uses D3D11 rendering and safe automatic hardware decoding with software
  fallback. Runtime `hwdec-current`, not configuration or CI success, is the
  proof of GPU decoding. HDR and audio passthrough remain capability-dependent;
  passthrough is opt-in.
- Mirrors the tokened `TriboonTV` callback contract used by Android. Native
  progress is the single clock feeding Continue Watching, Trakt, near-end
  preparation, Up Next, and recovery. Stale events from a replaced token cannot
  mutate the current player.
- Loads the remote web UI only for the validated configured server origin. The
  remote page receives a narrow injected playback bridge, never the general
  Tauri API. Native commands validate caller/origin, schema bounds, and
  same-server media/subtitle URLs; support output redacts URL query strings.
- Packages the dynamically linked LGPL `libmpv-2.dll`, third-party notices, the
  verbatim LGPL license, and exact source/rebuild/replacement instructions.
  Windows client and Windows server installers are separate release assets.

## Startup Timing

Every successful Play writes one `ok` line with the time split by stage:
`search` (indexer fan-out), `gate-wait` (startup-slot queue), `nzb` (indexer
NZB fetch), `mount` (first usenet bytes + archive map), `health` (bounded
500ms gate). A joined warm mount says `(warm mount)` instead of the prepare's
numbers. Anything over 4s is also written as an issue and into the play story.
Code: `pipeline.js` `_runCandidateFresh` (`vf._su`), `index.js`
`noteStartupTime`.

## Failure Logging

Every failure a viewer can hit is written with its CAUSE, once, not as noise.
Example: a movie freezes at 41:10. The log does not say "stall". It says
`piece 812/2410 took 9.4s on the playback lane, 6 MB already ahead — lines:
eweka 0/40 busy (12 waiting, quiet after 480); newshosting 20/20 busy`.

- `server/debug.js`: `debug.fail(scope, text)` is ALWAYS written
  (`[fail:scope]`), deduped per text for 60s as
  `(same failure N more times)`. `debug.log/issue` need debug logging on.
  Everything passes `redact()` (tokens, keys, provider urls).
- `server/playback-log.js`: one "story" per play. `bindMountTrouble(vf)` in
  `server/index.js` routes stream trouble into the story of the mount.
- Usenet pieces (`server/vfs.js`): a piece on the startup/seek/playback lane
  that takes `>= 4s` writes one `[fail:buffer]` line per 15s with the piece
  number, lane, bytes already ahead, and the per-account pool picture
  (busy/open, waiting, `quiet after 480`, down). A piece that fails on every
  account writes `piece N/T failed on the <lane> lane — <error code>`.
  Counters: `playbackStats.slowPieces/failedPieces`.
- Login refusals (`server/nntp.js`): a 480 burst is written each time it
  happens (`_authCapAnnounced` resets), stalls include the account snapshot.
- Source finding (`server/pipeline.js`): `noPlayableError()` carries
  `summary` (failed indexers by name, or the verdict counts of what WAS found:
  removed, password, wrong runtime, wrong title, unsupported, incomplete,
  disqualified, capped) and `attempts`; `playFailDetail()` writes
  `— tried: name: reason | ...`.
- ffmpeg (`server/index.js`): remux/transcode/HLS keep the stderr TAIL
  (`ffmpegErrorTail`, progress and banner lines dropped) and die through
  `noteFfmpegDeath(kind, vf, code, tail, {startSeconds, audio})` →
  `[fail:remux|transcode|hls|hlsseek]` + `[debug:issue]` + story line. The
  audio path decision (`audio=copy|aac|stereo-aac`) is on the mount line.
  Live TV remux keeps head (HTTP status for the retry decision) AND tail
  (`keepFfmpegStderr`); a live ffmpeg that dies after it had video writes
  `live remux died mid-stream (exit N) — reason: ...` instead of "ended".
- HTTP (`server/index.js`): a route crash writes `[fail:http] <route> crashed:
  <message> @ <top stack frame>`; an intentional 5xx writes
  `<route> <status>: <message>`; a failure after headers were sent writes
  `failed after the reply started`.
- Client issues (`POST /api/playback-issue`): kinds buffer, seek, skip, subs,
  source, crash, drop, live, hop, trace, plus `audio` (device cannot play the
  codec natively, sink error, underrun, codec error) and `ui` (app error).
  `ui` and `crash` are written with `debug.fail` even with debug logging off.
- Web (`web/index.html`): `window.onerror` / `unhandledrejection` →
  `noteUiIssue` (message + `file:line`, max 6/min, same text once/min,
  401 and AbortError skipped). Player-path switches say why
  (`direct play did not start here — switching to server remux`). Subtitle
  failures carry the HTTP status of the search, download, or `<track>` load.
- Android (`MainActivity.java`): Media3 `AnalyticsListener` reports audio
  sink errors, underruns `>= 250ms`, audio/video codec errors, dropped frames
  `>= 30`, and audio format changes (`trace`); `onPlayerError` says whether it
  resumed via a fresh server seek or the same direct stream.
- Windows (`bridge.js`, `player.rs`): mpv's own error text reaches the page
  (urls replaced by `[url]`); `EndFile(Error)` after a load is
  `mpv stopped the file with an error after it had loaded`, never a timeout.

## Security Rules

- `POST /api/setup` is public only while no user exists because the first caller
  creates the owner. A fresh server must be initialized immediately from a
  trusted LAN; never publish port 7777 before that owner exists. Triboon serves
  HTTP directly for LAN compatibility. Remote access belongs behind a VPN or an
  HTTPS reverse proxy, and `TRIBOON_TRUST_PROXY=1` is safe only when that proxy
  strips client-supplied forwarding headers.
- Every new endpoint must be added to `ROUTES` with the correct auth level.
- Stream routes require signed stream tokens bound to one mount, file, channel,
  or local item.
- New session/stream tokens use HKDF-separated HMAC keys. Legacy raw-secret
  session tokens are accepted only during normal expiry; stream URLs must use
  the HKDF-scoped key. Password changes bump the user's session epoch so
  already-issued sessions and stream links stop working.
- Admin two-factor sign-in is optional and additive. When enabled, password
  login returns only a short-lived TOTP challenge until a valid authenticator
  code or single-use recovery code is provided. The TOTP secret is encrypted
  with a key derived separately from the server secret, recovery codes are
  stored only as scrypt hashes, and enabling/disabling 2FA bumps the session
  epoch to revoke older sessions.
- Session-token access to mount helpers is limited to the mount owner; scoped
  stream tokens remain valid only for their bound mount/resource.
- Cast (Phase 2): CORS is emitted on media routes ONLY (stream/remux/transcode/
  hls/subtitle/releasesub/ossubs) so a Custom Web Receiver on another origin can
  fetch adaptive/subtitle media. The server reflects the request Origin (not
  `*`; the token is in the URL, no cookie), exposes Range headers, and answers
  OPTIONS preflight. Non-media routes emit no CORS. `GET /cast/receiver` is a
  public, secret-free static page (the Cast device fetches it, not a signed-in
  browser). The casting model is documented in `docs-streaming-performance.md`.
- Restricted local-library stream, art, thumbnail, and play endpoints must use
  the same library `users[]` ACL as item listing.
- `TRIBOON_SECRET` is optional. Without it, the server generates a secret once
  in persistent `TRIBOON_DATA/secret.json`; with it, the environment value is
  authoritative. The secret derives settings-encryption and token-signing keys,
  so losing or changing it invalidates sessions and makes existing encrypted
  settings unreadable. It is not a whole-data-directory encryption key.
- Provider/indexer/TMDB/subtitle/IPTV credentials, Trakt tokens, and per-user
  imported YouTube Music cookie sessions live in encrypted `SecureSettings`.
  User/profile names, scrypt password hashes, watch history, library metadata,
  thumbnails, and operational caches are not encrypted by Triboon and depend on
  restrictive data-folder permissions and protected backups.
- Imported YouTube Music cookies are credentials. They never round-trip to the
  UI after import. On first use, the server materializes one mode-0600 temporary
  file per linked user and reuses it for that process lifetime; replacing or
  unlinking the session and graceful shutdown remove the file. A crash or
  forced kill can leave it for host temporary-directory cleanup, so that
  directory must also have restrictive permissions. Cookie sessions can expire
  and require a fresh export.
- Credentials must not appear in caches, logs, UI strings, screenshots, or Git
  history.
- Public container layers and metadata must remain free of `data/`, `.env`
  files, provider credentials, imported Music cookies, local databases/logs,
  Android signing material, and CI secrets. Public-image verification uses
  fresh disposable state, never an owner's real `/data`.
- Viewer city/country lookup is off by default. When explicitly enabled in
  Settings (or forced by `TRIBOON_VIEWER_GEO=1`), a public viewer IP is sent to
  `ipwho.is`; raw IPs must never enter persistent activity history or API
  responses. `X-Forwarded-For` is ignored unless `TRIBOON_TRUST_PROXY=1`, which
  is safe only behind a trusted proxy that strips client-supplied forwarding
  headers. The Settings UI must show the effective state when an environment
  override is active.
- Trakt OAuth tokens are credentials. Store them only through `SecureSettings`
  and migrate/clear legacy plaintext `data/trakt.json` token fields.
- Server-side IPTV playlist, guide, and native proxy fetches validate every DNS
  result and connect through the already-validated pinned address. Android
  device-local IPTV validates playlist, guide, and playback URLs before network
  open, rejects local/private targets including embedded IPv4-in-IPv6 and
  NAT64/6to4 forms, keeps only a short host-safety cache, and fails closed if
  Keystore encryption is unavailable.
- Remote strings from indexers, providers, metadata, Live TV playlists, and
  subtitles must be escaped before UI insertion.
- Size caps stay on fetched playlists, guides, NZBs, subtitle files, and any
  other untrusted provider response.
- RAR/ZIP/NNTP parser metadata is untrusted: impossible header, central
  directory, name/extra, data, or NNTP BODY sizes must fail before large reads
  or allocations.
- Expensive source/guide/playback routes should keep per-user throttles so one
  client cannot burn shared indexer/provider quota.

## Current Roadmap

Implemented in the current architecture; current verification status and exact
pass counts belong in dated `VERIFY.md` evidence:

- Phase 1: NZB/RAR/ZIP streaming engine with seeking and multi-provider failover.
- Phase 2: Newznab fan-out, scoring, verdict cache, press-play pipeline.
- Phase 3: auth, invites, Quick Connect, encrypted settings, TMDB proxy, watch state.
- Phase 4: profiles, source caps, remux/transcode ladder, web player, D-pad UI.
- Phase 5 core: Android TV shell, native Media3/ExoPlayer handoff, native Live TV,
  subtitles, Skip Recap/Intro/Credits, Trakt sync, local-library performance work,
  screensaver, PiP guide, source-scoped IPTV playlists, and owner-tunable
  multi-user streaming capacity.
- Release foundation: pinned GitHub Actions, Android lint/native unit gates,
  normal MSVC Windows-client compile/package gates, immutable APK and both
  Windows installer pairs, content-locked container/installer/client downloads,
  one final release publisher, and repository license notices.

Still open / future hardening:

- Broader Android hardware matrix for Shield, Onn, Fire TV, and low-memory boxes.
  Owner-verified Chromecast and a friend's Android TV both play fine (2026-08).
- Broader Windows hardware QA across NVIDIA, AMD, and Intel GPUs, HDR displays,
  HDMI/ARC/eARC receivers, and low-power machines. CI cannot prove physical GPU
  decode or every home-theater chain. Chromecast/Android TV do not cover this.
- MDBList and richer catalog rows.

Parked (do not re-open unless the owner asks):

- par2 repair and compressed RAR streaming. Compared 2026-08-13: store-RAR
  already streams with seeking; compressed/par2 would make Play slower (decode
  from 0:00 or wait on repair) instead of skipping to the next healthy source.
  Verdict cache already turtle-tags compressed so the next search does not retry
  it. Not a source-finding or health-speed win. Leave parked.

## Verification Checklist For Architecture Changes

`VERIFY.md` is the authoritative pre-update gate. Run
`npm.cmd run verify:full` before pushing or calling an architecture-affecting
change done. The list below is only the architecture-specific routing reference
for deciding which area was touched.

Run the narrow test for the area touched, then the full gate before a release:

- Engine or source selection: `npm.cmd test` on Windows, or `npm test` where
  shell policy allows it.
- Streaming capacity/read-ahead/provider changes: `node --test test/e2e.test.js`,
  `node --test test/security.test.js`, `node --test test/phase2.test.js`, then
  `npm.cmd test`.
- IPTV source/cache/playback: `node --test test/iptv-cache.test.js`,
  `node --test test/xmltv.test.js`, focused `test/phase4.test.js`, and
  `node --test test/security.test.js`.
- Web UI behavior: start `node server/index.js`, open `http://localhost:7777`,
  and visually check the route.
- Android TV behavior: run `lintDebug testDebugUnitTest assembleDebug`, then the
  emulator/Shield smoke or
  `bench/android-tv-stress.ps1`, and inspect logs for fatal/provider errors.
- Release packaging: run `node --test test/release-contract.test.js` and confirm
  the workflow publishes one complete release from the current `origin/main`
  commit with the [four asset pairs](docs-app-updates.md#release-asset-names)
  and `SHA256SUMS.txt`. The pairs cover the APK, server update archive and both
  Windows installers. The Play AAB is a separate workflow artifact. Check
  the [store outcomes](docs-app-updates.md#store-follow-up) independently.
  The stable/versioned pairs must be byte-identical. The APK
  must have the expected package id/signing certificate/higher versionCode, the
  Windows dependency lock must be honored, and the matching Docker semver image
  must be anonymously pullable before the release is complete. Verify both
  `latest` and semver manifest indexes expose `linux/amd64` and `linux/arm64`,
  then run the public semver image with fresh disposable data on a loopback-only
  port and confirm `/api/server` reports the release version. Keep the full
  download and update contract aligned with `docs-app-updates.md`.
- Documentation: scan for stale phase counts, old stack names, old cache
  ownership statements, and old fixed-connection/read-ahead tuning before
  calling the work done.

## Non-Goals

- No Sonarr/Radarr dependency for normal operation.
- No cloud relay or central service.
- No runtime server npm dependencies without owner approval.
- No credential-bearing provider URLs in public docs, logs, UI, tests, or commits.

For legally obtained content only.
