# Continue Watching Contract

Continue Watching is a product contract, not only a row on Home. It ties
watch-state persistence, source quality, TV next-up behavior, local-library
identity, Trakt imports, D-pad focus, and player resume together.

## Ownership Map

```mermaid
flowchart LR
  Player["Web player / Android native bridge"] --> Save["saveWatch()"]
  Save --> WatchApi["POST /api/watch"]
  WatchApi --> Store["watch store bucket"]
  Store --> WatchList["GET /api/watch"]
  Store --> WatchNext["GET /api/watch/next"]
  WatchList --> Build["buildCwItems()"]
  WatchNext --> Build
  LocalMap["S.localMap local libraries"] --> Build
  Build --> Row["Home Continue Watching row"]
  Row --> Play["play() / playLocal()"]
  Row --> Details["detailTargetForItem()"]
  Row --> Remove["cwOp() remove / mark watched"]
  Remove --> WatchApi
```

## Files To Review First

- `web/index.html`
  - `saveWatch()` writes resume position, duration, metadata, and
    `qualityRank`.
  - Final checkpoints run immediately on pause, Back/Stop, EOF/Up Next,
    Cast pause, page hide, mobile visibility loss, and Android backgrounding.
    Identical lifecycle beacons are coalesced and final requests use
    `keepalive`; Multiview VOD slots follow the same contract.
  - `preferredQualityRankForItem()` owns the durable title/show preference;
    `qualityRankForItem()` applies only the current device's effective cap.
  - `loadWatchState()`, `backfillContinueWatchingArt()`, `buildCwItems()`,
    `continueWatchingIdentity()`, and `dedupeContinueWatchingItems()` build the
    Home row. Missing TMDB art on saved watch rows is repaired from TMDB and
    persisted so browser and Android show the same 16:9 thumbnails.
  - `cwOp()`, `homeFocusSnapshot()`, and `restoreHomeFocus()` keep row focus
    stable after remove/mark actions.
  - `epItemOf()`, `epTarget()`, `prepNextEpisode()`, and
    `prepPlayerSeasonEpisodes()` carry quality into remaining episodes.
- `server/index.js`
  - `watchRowsForProfileFromAll()` scopes rows by user/profile and merges
    Trakt fallback rows.
  - `watchSet` saves or removes one canonical watch key.
  - `nextWatchEpisodes()` creates server-side next-up suggestions and carries
    the saved `qualityRank`. Weekly episodes refetch a stale TMDB season
    (`maxAge: 0`) and treat air dates as the local calendar day.
  - Home caches `/api/watch/next` for 30 minutes and by local day so a show
    left open all week still picks up tonight's episode.
- `test/phase4.test.js`
  - Client contract checks for quality, dedupe, focus, details routing, and
    Up Next behavior.
- `test/security.test.js`
  - Server behavior checks for profile isolation, removal, and next-up payloads.

## Identity Rules

Home card identity, saved progress and the selected file serve different purposes.

- For catalog rows, Home uses `movie:<tmdbId>` or `tv:<tmdbId>`. In-progress
  episodes take precedence over next-up cards, then the newest activity wins.
  Episode progress uses `tmdb:tv:<id>:s<season>e<episode>`.
- Local keys take priority over guessed title matches. Stable episode keys
  group by library and show hash. File-keyed alternatives keep their own local
  identity. A legacy positional episode groups within its library by show title
  or show index. A cleaned title is a fallback. For films it includes the year
  when known.
- In the local episode picker, focus and Play follow the selected file. Group
  counts and Up Next by season and episode, keeping Specials separate. Two
  files can point to one TMDB episode and share its progress. Only distinct
  `watchKey` values give separate progress. See the [library watch keys](docs-architecture.md#library-watch-keys)
  for recovery after an automatic match is removed.

## Quality Rules

- The selected source class is saved as `qualityRank` in watch metadata.
- Device-only safety caps are not durable preferences. A browser may request
  1080p when web 4K is disabled, but that effective cap must not overwrite the
  saved 4K rank that Android uses later.
- `qualityRank` is title/show scoped through `qualityTitleKey()`, so a TV show
  selection applies to remaining episodes.
- Continue Watching cards, `/api/watch/next` next-up cards, the Up Next popup,
  and the player episode strip all carry that same rank.
- A 4K preference should request 4K sources first and must not silently fall
  back to a local 1080p file unless the user changes the quality choice or no
  quality preference exists.
- Continue Watching must replay the last pinned file. Do not auto-upgrade a
  living 1080 pin to 4K because the profile default is 4K. An explicit quality
  tap (or a device/account cap below the pin, such as browser 1080) may drop it.
  Home/Details prepare must prefer that pin's own resolution so Play joins the
  already-warmed mount instead of remounting a different 4K file.
- Next Episode / Up Next inherit that same rank. Near-end `/api/prepare`
  warms the matching 1080p or 4K usenet mount. Local-library next episodes
  skip that warmup — the file is already on the server.

## Trakt Resume Rules

- Trakt imports may contain only a watched percentage, with no position or
  duration. The client sends that bounded fraction to `/api/prepare` and
  `/api/play` so the server warms the matching byte window.
- Web playback converts the fraction after metadata supplies duration.
- Android sends `startFraction` through the native bridge. Direct playback
  seeks once ExoPlayer knows duration; remux/transcode performs one
  token-guarded server-seek remount at the computed absolute timestamp.
- Native progress, READY state, and the loading surface must not report a false
  zero position before that resume handoff completes. READY alone is not proof
  that resumed frames are advancing; real playback owns that boundary.

## Resume Source Recovery

- A resume replays its pinned source flagged as `pinnedResume`: the pin is the
  last file that actually played, including an over-size-cap remux the viewer
  already chose. A pin that rotted (blocked, missing, ISO) is skipped instantly
  and the ranked list plays with the normal parallel race — resume start must
  never be slower than a fresh play because of a dead pin.
- A Sources drawer tap pins that exact file on the first watch save. Continue
  Watching must not join a Home/Details warmup of a different auto-ranked
  file (color-broken HDR coming back after you already switched).
- Web and native playback re-check the live mount after opening. A confirmed
  blocked source advances immediately to the next ranked release.
- Startup without a real first frame uses the bounded player fallback ladder.
  An established playback stall retries the same source/kind/timestamp.
  Only a blocked health verdict changes release, never episode.
- Source replacement retains the requested Continue Watching point even when
  it occurs before the native player reports its first position callback.
- 4K and 1080p of the same title share one clock (`position` seconds on the
  title/episode key). Tapping 1080 drops a 4K pin but must not start a second
  resume point, and must not map the old file's duration onto the new file.

## Focus Rules

- Remove/mark actions capture the action card before the request.
- After the server accepts the change, the local watch cache is updated first
  and Home is repainted with `watchReady: true`; it must not publish an empty
  placeholder row during a preserve-focus repaint.
- If the removed card is gone, focus lands on the nearest remaining card in the
  same row. It should not jump into Live TV unless the Continue Watching row no
  longer exists.

## Jellyfin Home

Jellyfin reads the same account watch rows as the Triboon app (every
unrestricted profile, newest minute wins). Kids-profile watches stay off
that row.

- Continue Watching matches the website row: a movie or episode paused past
  30 seconds, a Trakt percent with no minute yet, and the next episode after
  you finish one. One card per show. A finished episode leaves that row.
- Play Next is the following episode. The card says the show name. The episode
  you are in the middle of stays on Continue Watching, not on Play Next.
- A pause in either app is the same minute. Pressing play in Jellyfin warms
  that minute. While the picture is not ready, from the start or at a resume,
  the screen shows a Loading card instead of a frozen black frame. Opening the
  movie starts the file search, so Play can join it. Search finds movies, shows,
  and your own folders.

## Change Checklist

When changing Continue Watching, verify:

1. A movie watched in 4K resumes as 4K.
2. A show watched in 4K continues remaining episodes as 4K.
3. Verify that 4K and 1080p copies sharing one card identity merge on Home.
   Open each local version and check the selected file, saved progress and
   focus after Back. Do not merge unrelated local keys by title alone.
4. Removing a middle card keeps focus in Continue Watching near the removed
   position.
5. Details from a Continue Watching episode opens the show details page, while
   Resume plays the exact episode.
5b. On every client, a short press on ANY Continue Watching cover (movie or
   episode, including next-up) resumes directly — the cover IS the resume
   action, matching the hero Resume button and the pre-cache warmed on focus.
   Details stay one hold-OK (TV) / ⋯ (web) away on the card menu. Browsers
   still apply the automatic 1080p cap unless 4K-in-browser is enabled.
6. Trakt-imported progress still appears for every active profile without
   overwriting stronger local progress.
7. Percent-only Trakt progress resumes on Android for both direct and
   remux/transcode paths without briefly publishing position zero.
8. A browser's automatic 1080p cap does not replace a durable 4K preference;
   the next Android Continue Watching request still asks for 4K.
9. Pause or stop web, native direct/remux/transcode, Cast, and Multiview VOD;
   the latest position is immediately visible in Continue Watching, including
   after backgrounding or closing the app.
10. Resume an episode whose saved source is now blocked: playback advances to a
    healthy release at the same episode and timestamp without visiting details.
11. Pick a different Sources file (color/wrong encode), leave to Home, then
    Continue Watching — resume must open that same file, not the old auto pick.
12. `npm.cmd test` passes after behavior changes.
