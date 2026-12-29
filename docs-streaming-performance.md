# Triboon Streaming Performance And Capacity Reference

This is the canonical reference for VOD startup, seek, read-ahead, usenet
connection budgeting, and multi-user capacity. Update this file whenever
provider limits, NNTP scheduling, playback buffering, source start behavior, or
the owner-facing Streaming performance settings change.

Related summaries live in `docs-architecture.md` and contract `P14` in
`docs-player-regression-map.md`. Those files should point back here instead of
redefining a different model.


Next-episode warm-up: warm-ups beside a viewer ride the background lane, except the near-end next-episode prepare (`nextUp`), which rides the readAhead lane (`warmUpLane`). On the background lane the viewer's own read-ahead left it no line and it hit the 30s mount deadline, so next episodes started cold. Player lanes still outrank it.


Start lines: an idle house keeps one open line, and no stream counts active until commit. `_advance` floors the open cap at `oneViewerOpenCap` while a Play is starting (`_startingPlays`), because a RAR mount reads both ends of every volume. The backup copy rides the same readAhead lane as the next-episode warm-up and retries after the opening buffer fill.

## Product Goal

Triboon should feel fast even when several people press Play or seek at the
same time. The target behavior is:

- first frame starts quickly,
- seek/skip work jumps ahead of background work,
- one large 4K stream cannot starve another user's startup,
- health checks protect playback without blocking healthy releases,
- server owners can tune capacity without understanding NNTP internals.

The model is capacity-based, not "use every connection all the time."

## Owner Settings

Settings -> Streaming performance owns the capacity profile:

| Setting | Meaning | Runtime use |
| --- | --- | --- |
| Expected users | Simultaneous viewers to plan for | Divides available playback connections across active streams. |
| Remote users | Users outside the LAN | Drives upload warnings and quality-cap advice. |
| Stream mix | Mostly 1080p, mostly 4K, or mixed | Estimates bandwidth pressure and picks safer defaults. |
| Server download Mbps | Server-to-usenet download budget | Used by the recommendation flow and the live allocator; 80% is treated as safe usable capacity. Extra sockets cannot create bandwidth past this pipe. |
| Server upload Mbps | Server-to-remote-user upload budget | Used for remote streaming warnings. |
| Connections Auto / Custom | How live sockets are shared | Auto opens `ceil(movie bitrate ÷ live Mbps/connection)`, floor 6 (owner-approved 2026-10-11: 2 of a viewer's lines stay idle for the next picture piece, so the old floor of 4 left a 1080p show fetching ahead on 2 lines and froze it 67s), never past 24. Fast sockets mean fewer of them. Evening-slow sockets add more only while the home download pipe still has room (live house fill under 75% of the typed download × 0.8). A full home pipe freezes grow — more sockets would make congestion worse. 4K takes a larger share than 1080p. Custom keeps even fair-share using the typed 1080/4K numbers. A 502 still shrinks either mode. |
| 1080p / 4K read-ahead goals | Owner-facing server-side read-ahead goal | Saved as seconds, translated into bounded article windows by the engine. |
| Per-stream 1080p / 4K connections | Maximum article window for one active stream | Used as the hard ceiling in Custom. Auto sizes from bandwidth + who is behind, but still honors these numbers as a ceiling when set. |
| Startup reserve | Percentage of usable connections held back | Keeps new starts and seeks responsive. |
| Device preload | MB of opening bytes an Android TV may pre-cache ahead of press-play (detail open + Up Next) | Direct-play mounts only; `/api/prepare` offers a tokened prefetch target within this budget, the shell stores it in a 100MB on-device LRU, and press-play buffers its first seconds from disk. The offered URL carries `priority=read-ahead`: the pre-cache read rides the read-ahead lane and is NOT a player read, so a warmed title never counts as a viewer (it used to, for 120 s after every pre-cache). The shell keys its cache on the path alone, so the Play URL still hits. The pre-cache read yields to a viewer's reads of the same file: it may end short, which is expected and logged only as a debug line; the shell keeps the bytes it got. 0 disables. |
| Segment cache | Off, or on with a GB lid (default 10) | Off until the owner turns it on. When on, opening a title saves the start, the end, and the Continue Watching spot under `TRIBOON_DATA/segment-cache`, plus any article already fetched. The spot you stopped, and a skip, stay until newer spots push them out (about a fifth of the lid). RAM still holds the playhead. Oldest unpinned pieces are deleted when the lid is crossed. Clear wipes the folder. A healthy search stays for 2 hours. A missing or blocked release is still ignored for 6 hours and can still appear in Sources. |
| NNTP pipelining | Article requests each provider connection keeps on the wire for read-ahead/background work | Low lanes only — startup/seek/playback/health never share a socket, and stacking stands down while player work is queued. Rides provider pool opts; saving rebuilds pools live. Bench: ~2.2x per-connection read-ahead throughput at depth 4 on a latency-dominated provider. |

Provider connection limits are saved per usenet account and currently cap at
150. A 100-connection plan should be entered as 100; Triboon still decides how
many to use per stream. That per-stream share is the open-socket ceiling once someone presses Play.
One queued article opens one login. The share fills only when that many
articles are actually waiting. Looking at a details page or a Continue
Watching card does not download the movie and does not log into every
account. With nothing playing, only one login may be open. Boot logs into
the first account once. A slow health or read-ahead check does not log into
the next account. A movie that is waiting still may, so one slow provider
does not hold the picture. While a movie or show is playing, open sockets across every account
together stay at that stream share. A local library file is read from disk
and does not open usenet lines or take a share.

The library auto-scan is sync disk work on the same thread that sends video bytes.
A due pass therefore waits while any VOD stream or Live TV viewer plays and runs
on the first minute tick after playback stops, or after 2 hours anyway. A manual
Scan now runs at once. A pass lists each folder once, opens only NFO files the
listing shows, and skips the database rewrite when nothing changed.

## Runtime Flow

```mermaid
flowchart TD
  Settings["Owner settings\nproviders + streamingPerformance"] --> Normalize["server/index.js\nnormalizeProviders\nnormalizeStreamingPerformance"]
  Normalize --> Pool["server/nntp.js\ncombined provider pool"]
  Normalize --> Profile["streamingRuntimeProfile\nusable + reserve connections"]
  Profile --> Pipeline["server/pipeline.js\nadaptive read-ahead"]
  Pipeline --> VFS["server/vfs.js\nplayback vs read-ahead fetch priority"]
  VFS --> Pool
  Pool --> ProviderA["Provider A\nown connection cap"]
  Pool --> ProviderB["Provider B\nown connection cap"]
  Pipeline --> Gate["bounded health gate\nlow-priority background triage"]
```

Source of truth in code:

| Area | File/function |
| --- | --- |
| Provider connection cap | `server/index.js` `MAX_PROVIDER_CONNECTIONS` |
| Provider normalization | `server/index.js` `normalizeProviders`, `providerConnections` |
| Capacity defaults and limits | `server/index.js` `normalizeStreamingPerformance` |
| Owner recommendation | `server/index.js` `recommendStreamingPerformance`, `POST /api/streaming/recommend` |
| Runtime profile | `server/index.js` `streamingRuntimeProfile`, `/api/status` |
| Pool construction | `server/index.js` `getPool` |
| Priority lanes and provider combining | `server/nntp.js` `ProviderPool`, `NntpPool` |
| Read-ahead and health gate | `server/pipeline.js` mount/play path |
| Cold-source hedge and rank grace | `server/pipeline.js` `RACE_HEDGE_MS`, `RACE_COMMIT_GRACE_MS`, `Pipeline.play` |
| Episode/audiobook-scoped reuse | `server/pipeline.js` `wantedEpisodeOf`, `mountIdentity`; `server/archive.js` `pickInner` |
| Segment fetch priority | `server/vfs.js`, `server/archive.js` |
| Web VOD stall recovery | `web/index.html` `armWebRebufferRecovery`, `recoverSamePlaybackSource` |
| XMLTV parsing responsiveness | `server/xmltv.js`, `server/xmltv-worker.js` |
| Settings UI | `web/index.html` Streaming performance card |

### Shared VOD mounts and encoder lifetime

The mount can serve several screens. The server supplies the same playback ID
(`ps`) on a play response's remux, transcode and HLS URLs. Preserve it across
seeks. Each screen owns its FFmpeg request independently, while active
requests for the same HLS window can share an encoder.

Roku sends the original `sessionId` on Stop. Preserve the JSON key casing
when serializing BrightScript fields. The server uses the session's
`currentMountId` to detach that reader and reject its late segments. Check
that the last reader releases the encoder even when the mount stays warm.
If the app exits without sending Stop, a 15-second sweep checks running
MPEG-TS encoders against the three-minute idle limit. Completed windows
keep the normal cleanup schedule.

The four-window HLS cap counts pending starts. A request that needs to replace
an old window reserves a candidate and rechecks it after probing. A capacity
refusal leaves the old segments available. If every initial request disconnects
before receiving a playlist, retire that window and release its slot. Canceling
a later refresh must preserve a reader that already received the playlist.
Completed media stays available for seeks without keeping the child process.

## Live TV Startup And Retune

Live TV has a separate rule from VOD: a silent or rejected provider channel must
fail quickly and release its socket, because the user is usually channel
surfing. The browser route (`/api/iptv/stream/:idx`) remuxes with ffmpeg for
web playback, while Android uses `/api/iptv/native/:idx` and ExoPlayer.

- Channel lists load as lean metadata first; playback URLs are minted only when
  the user presses Play.
- Server/account and Android device-local channel lists begin concurrently,
  merge deterministically server-first, and share one in-flight Android bridge
  request among concurrent callers.
- Main player, split player, and each Multiview pane own independent monotonic
  tune epochs. A stale URL-hydration response cannot override a newer zap or
  revive a closed pane.
- Guide and now/next calls bind the mutable channel index to its stable
  source-scoped `cid`. The server self-heals resolvable index drift and returns
  409 only when the identity is gone, so the client reloads the lineup.
- Large XMLTV downloads are single-flight per source/key; headerless gzip is
  signature-detected with an expanded-size cap. Decoded buffers are parsed by a
  global two-wide worker queue filtered to carried channels. Non-2xx responses
  fail without caching; source changes and shutdown abort stale work before it
  can publish. A stale valid cache may remain available during refresh, and
  parsing must not block playback, zaps, or the main HTTP event loop.
- Browser remux prefers HLS when present. Each source/attempt gets its own 12s
  first-byte budget inside a 30s overall startup cap, and a failing player
  request does not refresh huge Xtream playlists inline.
- Native IPTV proxy has its own first-byte timeout and returns a clean player
  error instead of hanging forever.
- One app/surface holds one IPTV provider connection. A last-leave linger
  (~12s) is only for the same channel (ExoPlayer reconnect / zap-back). Opening
  a different channel kills that linger immediately so ESPN does not stay open
  under CNN. Split and Multiview panes keep separate surfaces on purpose.
- The local HTTP server disables socket reuse for app/player requests so
  cancelled playback cannot leave half-closed sockets that make the app look
  like it is "still waking up."

## Provider Combining

Multiple usenet accounts add capacity, but each account keeps its own
connection limit. `NntpPool` orders providers by current load, then unused
room:

```text
load = (busy + connecting + queued) / provider connection cap
if load >= 85% or a fresh 502: push that account back
tie at idle: prefer the larger unused plan
startup/seek also asks: does this account have leftover room for this Play?
  4K wants ~18 slots, 1080 wants ~10
  if Provider A is 40/50, a 4K starts on Provider B
  a 1080 that fits in leftover 10 can stay on Provider A
```

A new Play therefore spills to Provider B when Provider A is at its plan cap,
or when leftover Provider A slots cannot host that Play, instead of opening a
502 on the full account. If the winner does not have the article, the existing
failover/hedge still tries the next provider.

A small movie that is already cached from the playhead to the end drips back
to the 6-connection floor while still playing, so those sockets go to the next
user. A watching 4K that is only fat (minutes ahead, file not done) keeps
filling. 10 connections per user can be enough once this balancer is on Auto;
do not drop the typed caps just because the picker got smarter.

A provider with recent connection failure is treated as down and tried last, but
it is not removed forever; the circuit breaker self-heals.

This means two accounts with 100 and 50 connections are modeled as 150 total
connections, not one account replacing the other.

**Circuit-breaker recovery (half-open probe).** A down provider does not stay
fully dark for the whole backoff window: while circuit-broken, `ProviderPool`
allows ONE throttled reconnect attempt (`reconnectProbeMs`, default 8s) so a
provider that has actually recovered rejoins within seconds instead of only
after the full `reconnectBackoffMs` (60s). A live connection clears the down
state; a failed probe refreshes the backoff. This matters most for
single-provider setups, where the down provider is the only option.

**Parked work re-pumps itself.** The pool's dispatcher runs on events (a task
finishing, a socket connecting, the quiet-window wake). Work queued while NO
line is open and nothing is dialing had no event coming — a cap hit that closed
the last line inside the probe throttle, or a "stay on a live line" piece whose
line was then idle-culled — and Now Watching showed one account stuck at
`0 open · 24 queued` for hours while the load-sort routed everything to its
peers. `ProviderPool._watchParked()` now re-pumps on the probe cadence
(`reconnectProbeMs`) until a line is open or the queue is empty, and a
`stayOnLive` piece counts as ordinary pending work once no live socket remains.
Example: Provider A 480s, its last line closes, 24 health STATs sit behind it —
8s later the pool dials one probe line and drains them instead of waiting for a
restart.

The other half of that stall was the household cap itself. With nothing
playing the cap is 1 login for the whole house, and it sits on whichever
account warmed at boot. The idle tie-break then sent the first health checks
to the bigger *plan* (Provider B 60 over Provider A 40) — an account with no
line and, under the cap, no room to open one, so they parked. Two rules now:
`_ordered()` treats "no line up and no room under the cap" like a dark account
(behind any account whose login is already up), and `_openLimit()` lets an
account with real work queued and no line hold ONE line even when peers hold
the whole share; the over-share cull drops it — and the peer's idle line — the
moment its queue is empty, so the single login moves to the account that needs
it instead of two logins staying up.

**Hedged multi-provider failover.** Failover is not purely exception-based.
For active-player BODY work (startup/seek/playback), if the chosen provider has
not answered within `HEDGE_MS_DEFAULT` (3s) — because its connections are queued,
or it went slow *after* the load sort — `NntpPool` speculatively starts the next
ordered provider too and takes whichever answers first, then aborts the loser.
The default hedge starts after 3 s. The default command timeout is 8 s. A genuine
430 / connection error still advances immediately (no hedge wait). Only
active-player priorities hedge; background/health/read-ahead stay strictly
sequential so they never double-fetch. When the playhead has under 4 MB cached
ahead (about one second of 1080p), the player BODY uses `hedgeMs: 400` instead
of 3s — a 3s wait is already a stall. Spare in-flight read-ahead on the same
file is aborted (`vfs._yieldReadAhead`) so the current piece is not parked
behind a later article. Trim drops old and tail pieces first; the playhead
window is last to go. Hedging complements (does not replace) load-based
ordering and the per-provider single retry.

**Corrupt copies fail over too (2026-09-28).** `NntpPool.body` accepts
`opts.verify(raw, provider)`; `vfs.js` passes the yEnc CRC check. A provider
that answers 222 with bytes whose CRC does not match is treated like a
per-provider failure (`CORRUPT_ARTICLE`): the pool asks the next provider at
once, and the copy is never miss-cached (it is not a 430). Before this the CRC
was checked only after the pool had accepted one provider's copy, so one bad
backbone failed the piece while another backbone had a clean one (Dickensian
S01E03 looped on `segment 6 CRC mismatch` with two idle providers).

When every provider that answered says no for good (430/451 or corrupt on each),
the error carries `everyProviderDefinitive`. The same flag is set when two
different accounts both return a corrupt copy, even if another account only
timed out — that article is bad, and one slow login must not keep the file.
`vfs.js` remembers that piece as dead and `triage()` reports the mount
`blocked` with `reason: piece N/M unreadable on every provider`. STAT alone
cannot see a corrupt copy, so without this the mount stayed `verified` while
the player died at the same second on every remount. The health poll then
auto-advances the player to the next release and the pipeline records the
playback-failed verdict. A stall also reads `GET /api/health/:id?cached=1`
(the in-memory verdict, no new STAT) and advances immediately when it is
already `blocked`. One corrupt copy mixed with a timeout, reset, refused
login, or unreachable provider is still retried, not killed.

**Pool rebuilds and retirement (2026-11-10, audit S3-1).** `getPool()` keys the
combined pool by host, port, TLS, user, a one-way fingerprint of the password,
connections, pipelining depth and the backup flag. The raw password is never in
the key, and the key is never logged. A settings save that changes none of these
keeps the pool: it no longer drops the pool on every save, which used to leave
the running streams on an orphaned pool while the next Play built a second one
on the same accounts (up to twice the plan). When a provider edit does change
the key, the old pool is retired, not closed: mounts that are playing keep
reading through it, and it closes once no mount uses it (the sweep and every
mount release check this; a pool with work still in flight gets two minutes of
grace). Shutdown closes the current pool and every retired one. Owner decision
D-05. Because a kept pool holds idle logged-in lines, the admin "Test speed"
button first logs out that account's idle lines (`ProviderPool.releaseIdle()`:
nothing busy, dialing or queued; QUIT, then a bounded destroy) when no player is
active, then freezes the pool at what is left for the test and restores it after.
"Active" is an open player read on a Usenet mount or a live Triboon player
heartbeat (paused players keep sending it); a recent read alone does not count.
With a player active it refuses as before. It matches the tested account by
host, port, user and TLS, never by list index. Known gap: an outside (Jellyfin)
client that closed its request is not seen as active.

**Backup only accounts (2026-09-28).** Settings → Usenet providers has a
per-account **Backup only** checkbox (`providers[].backup`, boolean, default
false; part of the pool rebuild key). `_ordered()` sorts as before, then
places backups behind every primary that can still take a piece:
`[primaries not dark/no-room] → [backups] → [dark or no-room primaries]`.
Load balancing therefore happens among primaries only; a backup is reached
when the failover walk (430, corrupt copy, line fault, command timeout) runs
out of primaries, or when every primary is dark or has no room to open a
line. The hedge never speculates onto a backup (a slow primary is not a
failed primary), `warm()` puts the one boot login on the first primary, and
`stats()`/Activity show a `backup` badge. Motivation: the idle-tie headroom
rule used to dial the biggest untouched plan first, which is how a block or
over-limit account (e.g. a backup provider) got a fresh login and a
`480 Authentication Required` on every episode. Note that an account with no
saved login always answers 480 — Backup only hides the symptom, it does not
add credentials.

## Priority Lanes

Provider work is scheduled by priority:

```text
startup / seek -> playback -> health -> readAhead -> background
```

Rules:

- startup and seek work must beat queued read-ahead,
- active playback bytes must beat health checks,
- health checks must beat background read-ahead,
- a background prepare (warm-up) mounting beside a viewer uses the background lane,
- read-ahead may grow only when capacity exists,
- cancelled readers must remove queued read-ahead immediately; a running BODY
  with no remaining reader is DRAINED, not killed (see below).

**4K stop then 1080 Play (and the reverse).** An explicit `/api/play/stop` or hop
must not keep the old stream in the 120s "still watching" grace. That grace is
for pause/seek on a live session. After stop, either evict the mount or park it
as prepared-only (Back on details): zero playback touch, no 4K read-ahead, no
active-viewer share. The old player's last range often closes a moment after that
Stop; its end does not stamp the playback touch of a parked mount (`endMountPlayerRead`),
or the grace would come back for 120 s with nobody watching. A new real read un-parks it. The park
remembers how many reads were still open (`_parkedReads`); their late ends use up that memory, not
the open-read count, so Play again on the same file (its range opens before the old one closes)
keeps the new viewer counted while the read is open, with the normal grace at its end. A same-title quality change also drops the other quality's
warm mount. Without this, leftover 4K sockets 502 the next 1080 Play and cut
Sources fan-out in half. A live provider `502 too many connections` follows the
InfiniDysk model: Play does not wait. The pool learns the real cap, shrinks
with ~10% teardown headroom, keeps every live socket working, and the next
article spills to another provider immediately. It does not snap back to the
typed plan or AUTH-spam. A 502 before any line opened, with no limit named, does
not lower the plan: it says the account is busy, not how many lines it allows. The
cooldown and one-line probe still apply. Some providers answer 480 when the account is full.
After two of those, that account keeps the lines already open and does not get
a new login for two minutes. The plan stays, so six people are not stuck
sharing 4 lines for the rest of the night. After two minutes each movie can
take its normal share again (about 4 lines to start, more if the house still
has room). A 480 on one line moves that piece to another line that is already
signed in, so the picture does not wait on a new login. The same piece is not
handed to the other account when that one just said no too. When a 480 burst
closes the LAST line on an account, the articles still waiting in that
account's queue are handed to a peer at once (error code `NNTP_AUTH_LOST`, so
the combined pool fails over); a solo account keeps them parked and a wake
timer pumps the queue when the two minutes end. Parked read-ahead used to sit
there for the whole window with its segments marked in flight, so the buffer
stopped growing past them and the player paid a fresh fetch for each one. A
480 burst after the window is written to the log again and starts a new quiet
window (the old one-shot "announced" flag hid every later burst and let a
login-480 be dialed again without any pause). Buffer/seek/drop/source lines in
the playback log carry a per-account snapshot (`provider-b 0/0 busy (12 waiting,
quiet after 480); provider-a 6/8 busy`). In-flight extras that complete after the 502 are
closed. Parallel connects stay at 4. Indexers that return HTTP 429/503 or
Newznab limit codes 500/501 are skipped for 60s — the other indexers still
answer so search does not stall.

**Abort drain (connection preservation on pause/skip).** NNTP has no command
cancel: the only true abort of an in-flight BODY is destroying the connection,
which costs TCP+TLS+AUTH to rebuild plus the discarded partial transfer. Segment
fetches therefore opt in to `drainMs` (VFS `abortDrainMs`, default 4000 ms): when
every reader of an on-wire article has aborted (client closed its range request
on a pause or skip), the transfer is allowed to finish — the article lands in the
mount cache (useful for pause-resume and seek-back) and the connection survives
for the very next seek. Without this, a 4K pause/skip storm aborted every
in-flight read-ahead article at once and destroyed most of the pool — a
reconnect storm that left the NEXT seek with no connections ("gets laggy after
skipping a few times"). Bounds and exceptions:

- still-QUEUED work aborts instantly (dequeue, no connection touched),
- the drain grace bounds a slow-but-alive trickle; a genuinely stalled socket is
  killed earlier by the per-chunk inactivity timeout (which stays an inactivity
  timer — never a send-time deadline),
- callers that do not pass `drainMs` keep hard-abort semantics (hedge losers,
  STAT health probes),
- a reader that joined a shared fetch already aborted by its previous consumer
  must not be truncated when the grace kills it: the VFS retries such a fetch
  for any consumer whose own signal is still live.

Covered by `test/e2e.test.js` ("drains to completion", "drain is bounded",
"a skip keeps its connections", "retries instead of truncating").

**Active-player lines.** Queue priority cannot preempt an in-flight BODY, so one viewer's read-ahead used to fill every open line and the next person's piece waited until that download finished. While someone is watching, the first 4 lines of their share are theirs (`VIEWER_LINE_RESERVE`). Other people cannot take those 4. Their own read-ahead may use them only while 2 stay idle and none of their picture pieces is queued (`READ_AHEAD_PICTURE_SPARE`, owner-approved 2026-10-04: with ~5 watchers every share was exactly 4, so read-ahead never ran and a fresh start fetched one piece at a time). Auto-expand still adds lines above 4 when the house has room; read-ahead uses those extra lines first. The older house-wide spare (2 idle lines) still applies before any per-viewer share is set. Shares only choose who goes first: if a picture piece (startup/seek/playback) is still queued after the share pass while a line on that same account is idle, it runs on that line anyway — read-ahead is never rescued this way. Unraid 2026-10-04 sat at 13 open / 0 busy / 24 waiting for 24s without this. Covered by `test/e2e.test.js` ("each watcher keeps 4 lines", "read-ahead never takes the last connection", and "the picture never waits while a line on its account sits idle").

If these priorities change, add or update a focused test in `test/e2e.test.js`.

## Read-Ahead Model

`buffer1080Sec` and `buffer4kSec` are owner-facing server read-ahead goals, not
a promise that the browser or ExoPlayer will show that many seconds in its
visible media buffer. The visible player buffer depends on the client decoder
and how aggressively it asks for byte ranges; it may be only a few seconds even
while Triboon has hot decoded articles ready server-side. The current engine
does not blindly download several minutes into a separate disk cache. Instead,
it converts capacity into a bounded article read-ahead window:

```text
activeMounts = mounts with a real non-background /api/stream read active now,
  or whose last real player range ended in the last 120 seconds, + current candidate
usable = floor(totalProviderConnections * 0.85)
reserve = ceil(usable * startupReservePct)
perStreamBudget = floor((usable - reserve) / activeMounts)
fairReadAhead = min(configured per-stream cap, max(4, perStreamBudget))
targetReadAhead (Custom) = fairReadAhead
targetReadAhead (Auto) = floor 6 (`AUTO_BASE_CONNS`), scaling up to `autoCap` (up to 24), then:
  coverage = cached bytes AHEAD of the last player read / peak bitrate
  (tail warmup and old-seek bytes do not count)
  starve = coverage < 20s and held 8s after the first 8s of Play (or < 8s critical, immediate)
  fat = coverage > 75s and held 8s
  Auto cap = max(6, ceil(peak Mbps * 1.5 / derated Mbps-per-connection)), up to 24
  a starve may grow from leftover spare, then take at most 2 sockets from a
    fat mount, never below 6 (`AUTO_BASE_CONNS`), and at most once every 5s
  a new viewer first snaps to even share, then a fresh Play/resume may use
    leftover spare immediately so first picture fills faster
  leftover spare is not given to a healthy or fat Play after that burst
  if sum(peak Mbps) > serverDownloadMbps * 0.8, assignable sockets follow the
    pipe (Mbps / Mbps-per-connection), not extra NNTP logins
  a recent provider 502 freezes grow (the existing 50% cap still applies)
  decoded cache stays inside ~12–20% of host RAM (smaller boxes keep less);
    a starving playhead gets a larger share than a fat one
targetCache = max(targetReadAhead * 3, 36 or 48 segments)
targetCacheBytes = the owner buffer target (seconds) x the file's REAL average
  bitrate (size / probed duration; a sane per-class default before the probe lands),
  then divided down as active mounts increase
targetCacheSegments = high enough to retain targetCacheBytes for the mounted
  article size, not just readAhead * 3
```

The byte budget is sized from the file's actual bitrate, NOT a fixed assumption.
A high-bitrate 4K stream (Dolby Vision / HDR10+, ~60-90 Mbps) therefore gets a much
deeper buffer than a light WEB-DL, so the configured seconds-goal actually holds and
brief upstream latency spikes do not drain it (the old fixed 24 Mbps / 384 MB sizing
held only ~38s on an ~80 Mbps file and stalled every few minutes on a jittery line).
The 4K byte goal can ask for up to ~3 GB, but one mount is clamped to ~8% of
RAM and never above 1536 MB so the Node heap does not GC-stall Play. Smaller
boxes get a shallower buffer. Do not revert to a fixed-bitrate byte budget
without re-checking this latency behavior + the P14 contract.

Lifecycle `_touched` activity is not a viewer: focus prepare, track/subtitle probes,
health work, and explicit `background`/`readAhead` stream reads must not divide an active
player's share. A prepared-only mount sizes its peek from that house's own provider cap
(about 4% of combined connections, clamped 4–8). It keeps that peek while
load is under ~75% of that same cap, and drops to 4 sockets plus the
smaller 96/192 MB cache when the house is tight. A 50-connection box
therefore stays on 4; a 200-connection box can use 8 until it is actually
busy. People watching does not, by itself, shrink the peek. Its first real
player read (including a direct multi-file audiobook track) promotes the parent mount
immediately into normal fair-share sizing. All prepared mounts also divide one separate
speculative pool: 10% of host RAM with a 96 MB low-memory floor and a 512 MB ceiling.
This lets several Continue Watching/detail cards prepare without collapsing the buffer of a movie already
playing or retaining several gigabytes across focused cards. When the last player range
ends, one deduplicated unref timer starts the 120-second grace; expiry demotes that mount
to the speculative pool and automatically restores larger windows to any long-lived
survivors. Shutdown disposes the timer so late stream-finally cleanup cannot recreate it.
Owner-cap trimming and the 45-minute idle/overflow sweep also exclude mounts with a live
player reader, even if their last lifecycle touch is old; an in-progress long Range can
never lose its mount and turn the player's next seek into a 404.

For a multi-volume RAR/ZIP, `cacheMaxBytes` is one mount-wide decoded-byte budget shared
by every volume, not a full allowance for each `.rar`/`.r00`/`.partN` VFS. The shared FIFO
may evict an older article from another volume while the current read retains the newest
article it needs. This preserves byte-exact playback while preventing archive-part count
from multiplying memory retention.

**Head + tail warmup.** On mount commit (and on focus pre-mount), `_startPlaybackWarmup`
warms the cache at the low-priority read-ahead lane from BOTH ends: the head (96 MB for 4K
/ 32 MB for 1080p) and the tail (48 MB / 24 MB). The tail warm is essential, not optional:
the browser fMP4 remux (ffmpeg, fed over HTTP so it can Range-seek) and Android ExoPlayer
both parse the container index — mkv Cues / mp4 moov, which WEB-DL muxers place at the END
of the file — before they can stream. A cold tail turns each parse-seek into a multi-second
uncached fetch, so the remux trickles below the play bitrate for ~30 s and the player's
startup buffer drains ("plays fine, then buffers after a minute"). Measured live: warming
head+tail cut a 36 s / 21 Mbps cold remux start to <4 s / 240 Mbps. Covered by
`test/phase2.test.js` ("playback warmup pre-fetches BOTH the head and the tail").
Head, tail, and resume warm reads are individually tracked and carry their own abort
signals. A newer resume position cancels the obsolete resume warm, and mount eviction,
owner-cap trimming, denied-play cleanup, and shutdown cancel all remaining speculative
jobs without cancelling an active player that shares an article fetch.

**Resume-offset warmup.** A Continue Watching resume makes the player seek straight to a
deep mid-file byte offset that the head/tail warm never primed — on Android (native
ExoPlayer) that cold seek was a 20-30 s wait vs an instant fresh start, worst on big 4K
multi-volume RARs. `_startPlaybackWarmup` now takes a `resumeFrac` (resume seconds ÷
duration) and warms a window covering that offset on the SAME read-ahead lane + cache cap;
on a resume it warms only a small head (the head is not played, just parsed) so the budget
stays close to head+tail. The server cannot compute the offset itself (no track probe at
prepare/play), so the CLIENT — which knows the duration from watch state — sends `resumeFrac`
on `/api/play` and `/api/prepare` (so a focus pre-mount primes it before Play). It re-warms
when the estimated target byte falls outside the safely covered prior interval; the old
fixed percentage comparison was unsafe because 1% of an 80 GB file is far larger than a
96 MB warm window. Coverage lasts only 120 seconds and is invalidated by a real cache-cap
shrink, because FIFO playback may have evicted those bytes. Start Over cancels any live
resume warm and clears the completed-position marker so that position can be warmed again
later. It simply does nothing when duration is unknown (never a regression). Covered by
`test/phase2.test.js` ("playback warmup warms the RESUME
byte window"). Like head+tail it must stay on the read-ahead lane and obey the cache cap.

Large files use the 4K window; smaller files use the 1080p window.
The segment window decides how many decoded articles can stay hot; the byte
window is the hard memory guard. Do not tune one without the other: NNTP article
segments are not a fixed size, so a segment-only cache can be safe on one
release and dangerous on a large 4K remux.

This keeps hot streams buffered while preserving connection room for another
user's first frame or seek. The disk segment cache, when the owner turns it on,
stores decoded articles after they arrive in RAM. Writes are behind the play
path. Cache fills do not open extra NNTP sockets and do not use the playback
lane. With the segment cache off, a details page still does not download
the movie. With it on, that page saves the start, the end, and the Continue
Watching spot into the cache, still on the read-ahead lane and still one file.
The next Play of the same articles reads disk, then RAM, before asking Usenet. The place you stopped, and a skip forward or back, is kept ahead of ordinary read-ahead so a full lid does not delete it first. A healthy indexer search is reused for 2 hours. A missing or blocked file is still skipped for 6 hours. Auto and Continue Watching start on a copy the lines can feed, so a fat 1080p or 4K does not begin and then pause. A file chosen in Sources stays the one you tapped. A screen that says it cannot do Dolby Vision starts the normal copy, so the picture does not come up green. That Dolby Vision file stays in Sources. Continue Watching still resumes the file you already had. While a movie is already playing, the picture stays on the current moment instead of replaying the previous second. The NZB XML and the
RAR/ZIP map are saved beside it (`nzb-cache`, `mount-map`) so a repeat mount
skips the header walk. Those two stores stay small. They do not assemble a
movie file on disk.

Normal completed HTTP ranges keep their warm read-ahead alive. This matters for
Android ExoPlayer and browsers that request sequential ranges: treating every
completed range like a disconnect throws away the next hot articles and can make
4K playback rebuffer even when the provider is fast enough. True interrupted
requests still abort their queued/running read-ahead so a seek or closed player
does not keep pulling stale bytes.

If a VOD range is interrupted, the server destroys the response instead of
ending a shorter body under the original `Content-Length`. That lets the player
treat it as a retryable transport interruption rather than accepting a corrupt
partial range. VOD stream sockets also get a longer per-route timeout than the
general API timeout so a provider hiccup becomes buffering/retry behavior, not
an immediate truncated response.

Web and Android VOD treat readiness and rendered playback separately. A startup
that produces no first frame is bounded at 10/18 seconds on web and 7/12 seconds
on Android for normal/heavy VOD. After playback has genuinely started, no
meaningful position progress for 30/45 seconds triggers same-source recovery.
That recovery keeps the selected release, playback kind, and current
timestamp so a temporary buffer drain, wifi hitch, or throttle stall does not
change sources. A confirmed `blocked` live health verdict skips the media
timeout and advances to the next ranked release at the same timestamp. It never
advances the episode. Playback/position progress, seek, replacement, and close cancel pending
watchdogs, and a server-session `404` re-mounts the same title instead.

Playback windows are applied when a mount is selected and rebalanced again when
stream routes are touched or housekeeping removes mounts. That lets existing
streams shrink their read-ahead/cache budget as additional users become active,
instead of keeping the larger window they received at mount time.

A local-library Play (added Movies/TV on disk) is not a usenet viewer. It does
not take NNTP sockets or shrink another stream's cache. ffmpeg reads the file
path; `/api/stream` serves it in 4 MB disk chunks. Example: you play a local
4K movie from disk while someone else watches a stream — they keep their sockets.

After a source mounts successfully, Triboon starts a bounded low-priority
playback warmup over the first chunk of the file. This is not allowed to block
Play, and it must stay on the read-ahead lane so player startup and seeks still
win. Its job is to surface slow early BODY articles while the player is opening
and to put the first 4K bytes into the VFS cache before ExoPlayer reaches them.
If playback later needs a segment that is already queued as read-ahead, the VFS
must upgrade that segment by issuing an urgent playback fetch rather than
waiting behind its own low-priority warmup.

The title detail page has one extra startup optimization: once the current Play
target is stable, the client asks `/api/prepare` to prepare the first viable
ranked source in the background. Prepare reuses the same search/NZB warming
path, walks only a small capped source slice to skip a bad top pick, mounts the
first winner, and records it in `mountByUrl` without creating a play session.
When direct play is safe, `devicePreloadMb > 0`, and profile maturity allows the
title, `/api/prepare` may return a bounded `prefetch: { id, streamUrl, size, budgetMb }` target
carrying `priority=read-ahead` (client-cooperative, not counted as an active viewer) so native TV shells can pre-cache opening bytes; otherwise no stream URL is returned. A later Play still performs normal auth, policy, and
token creation, but the pipeline joins the finished prepared mount (or the
in-flight prepare) instead of repeating source finding, first-article probe, mount, and
health gate. A prepared join can outlive a partial search hit (60 s), so
Play Next in the last two minutes does not wait on a second indexer fan-out. Two or three people pressing Play at once share indexer fan-out
and startup mount slots: each Play keeps a front-runner, extra source hedges
and background `/api/prepare` wait behind those Plays, and a lone Play still
uses leftover slots to skip dead top picks. While anyone is watching, at most ONE
background prepare holds a startup slot at a time (the rest queue and wake within 2 s of
the last viewer stopping); a pressed Play still preempts it. Unraid 3.3.16 ran ~15 Continue
Watching prepares back to back beside one stream with the event loop CPU-bound. That one
prepare also stands aside on the wire: while someone else is watching and only background
prepares hold the mount, its header/sidecar BODYs ride the `background` lane instead of
`startup`/`playback` (`NzbFileStream` `startupLane`), so a guess never outranks a viewer's
playback or read-ahead bytes (Unraid 3.4.1: six warm-ups after a restart, every line busy and five
player reads waiting at 3:40). A Play that joins the prepare lifts later fetches back to
`startup`; a yielded prepare that hits the mount deadline records no verdict. A Play that joins a
prepare still WAITING for its start slot also takes a Play's place in that line: behind Plays already
waiting, ahead of hedges and warm-ups, and like any Play it may stop one speculative warm-up to get a
slot (`StartupGate` `request.setPriority`, `Pipeline._retargetRecordGate`). If that Play leaves before
a slot came, the request goes back to the front of the warm-up line. A Play stops only a warm-up that
can really stand down (`canPreempt`): a warm-up slot that a Play or its hedge joined and then left
keeps its mount protected, so it is skipped and the next real warm-up stops instead; only a real stop
counts in `preemptions`. Before this a joined Play waited
in the warm-up's place, behind every other warm-up one at a time (Unraid 2026-11-11: about 2 minutes,
then a false "no sources"). Fast home/card focus still uses cheap `/api/search` warming only;
it does not mount every title the user scrolls past.

Each indexer search has a hard 2 s budget. An indexer that misses it gets ONE second chance
(brief 148), and only when a Play the viewer pressed ended with nothing playable after every fallback
(soft exact rank, 4K relax, 1080 widen): the same queries go again to only the timed-out indexers,
three at a time each, under one shared 8 s deadline, then the same fallbacks run on the merged hit.
A Play that has a playable result never waits for it. A limited (429/503) indexer is not asked; a
round that found nothing new is not repeated for 10 minutes for that search; Plays of the same
search share one round, and it stops only when every waiting Play request has closed. Warm-ups
(card focus, Up next, Jellyfin prepare) never start or join a round: they would spend the indexer's
daily API calls on titles nobody pressed Play on (lead decision, 3.5.8). The
round does not count in `_activeFanouts`, so it never narrows another title's fan-out. The log line is
`second chance: <indexer> answered in N ms, M new releases` or `… still no answer after N ms`, and
Settings → Indexers shows each indexer's last-24-hour search health (in memory only).

TV playback applies the same rule late, not at episode start: once the exact
next episode is known, its cheap local-library lookup warms in the background;
that metadata result is bound to the active playback token so a slower request
from an older episode cannot overwrite the current next target;
inside the final 120 seconds the client issues one exact-season/episode
`/api/prepare`. Details Play, trailer Play, manual Play Next, and sitting through the
10s autoplay countdown enter the replacement player surface synchronously,
then reuse or join those local/Usenet jobs. They must not close the old native surface, expose show
details, restart the autoplay timer, flash a cold Finding-source theater, or
launch a second source/NZB/mount walk during the handoff.

The same playback token/identity owns every terminal and control callback during
that replacement. Browser media events, asynchronous subtitle preflights, and
Android ready/progress/error/end, quality, episode, and subtitle callbacks from the old player must become no-ops
once the next episode owns the surface. A zero Android token remains accepted
for rolling-update compatibility with an older APK; the new-APK/old-web EOF
fallback explicitly closes ExoPlayer before revealing the older web Up Next UI.

Reuse is scoped to the selected payload, not only the NZB URL. Its identity is
NZB URL plus season, episode, and audiobook mode. Loose-file and RAR/ZIP season
packs require exactly one requested `SxxEyy` payload before file size, and the
cheap first-article probe targets the same selected loose payload. Missing or
ambiguous members, combined ranges that do not cover the request, and selected
member health/streamability failures advance only this request without caching
a release-wide bad verdict when the release name is collection-shaped (for
example, a season pack or multi-episode range). A selected loose-pack article
or post-mount member failure cannot blacklist sibling episodes. An archive
first-volume failure remains release-wide because every member depends on that
volume set. Exact single-episode releases also cache missing/blocked verdicts
release-wide so later source walks skip a known-bad release quickly. A prepared
E01 therefore cannot satisfy or poison an E05 Play request.

Each active file also tracks coarse playback read pressure: segment waits,
maximum segment wait, cache hits, bytes served, and temporary adaptive
read-ahead boosts. A boost is allowed only after a real playback segment waits
past the drain threshold, expires automatically, and is capped by the same
streaming profile. The base window remains the fair-share value; Auto may then grow or give away
from that base using playhead coverage, never from tail-cache totals. Adaptive
read-ahead may borrow only bounded spare reserve and must never exceed the
per-stream cap. Custom mode stays on even fair-share.

`/api/status` exposes aggregate pipeline and playback counters without release
names, NZB URLs, provider credentials, or stream tokens. Use those counters
before changing fan-out, probe, mount, health-gate, or read-ahead behavior.

Detail-page source warmup is part of the startup budget. A title-only warmup
can be reused by the later Play request once IMDb/TVDB ids arrive, because
release names are still verified against the wanted title/year/episode before
ranking. Warmed NZB downloads are joinable: if Play arrives while the top
candidate NZB is still downloading, it waits on that in-flight fetch instead of
starting a duplicate grab.

The detail warmup must carry the quality rank Play will send. It leaves about
350 ms after the page opens, before the availability check sets the 1080p/4K
toggle default. Up to 3.4.12 a native viewer with no saved quality warmed with
no rank while Play sent the default rank 3; the prepare keys differed, so Play
dropped the warm mount (and the Android pre-cache keyed on its id) and started
cold. Since 3.4.13, when availability turns a no-rank Play target into a ranked
one, the page sends one ranked warmup for that detail open
(`rewarmDetailForQualityDefault`) and marks the no-rank one superseded, so a
re-open does not send it again. That is at most one extra prepare per detail
open of such a title; titles, users and clients whose rank was already known
send the same warmups as before. A title with progress saved without a quality
(Trakt import, Home-only plays) is left alone too: its Continue Watching and
next-up cards still send no rank, so a ranked warmup would drop the mount they
join. Tests: `test/phase4.test.js` "detail warm-up
(3.4.13)" and `test/security.test.js` "detail warm-up with the toggle default".

## Health Checks

The upfront health gate remains bounded. Healthy releases usually answer STAT
quickly; missing articles can take much longer. Triboon races triage against the
gate timer, records verdicts when available, and continues background triage at
lower priority. If the gate times out, the original triage continues in the
background; do not start a second health-probe batch for the same candidate.

Do not make health checks outrank active playback or startup. That turns
protection into the thing causing slowness.

Triage is STAT-based, so it proves an article *exists*, not that it decodes.
A piece the player already tried and found corrupt on every provider (see
"Corrupt copies fail over too") overrides the sample: `triage()` reports
`blocked` with `dead` and `reason` fields even when every STAT answers 223.

A sample counts as **missing** only when every account asked answered 430/423 or is
remembered (miss cache) to lack it. If any account threw (stalled or forgotten line, a 5xx,
a refused login) and none answered 223, the pool raises `PROBE_INCONCLUSIVE`: triage leaves
that piece out of the verdict and out of retry-only-missing, and a pass where nothing was
conclusive keeps the previous verdict. All accounts remembered as missing is "missing", not
"unreachable". Flat and archive mounts share this rule (`statSample` / `healthFromSamples`).
A STAT reply out of step (a 2xx other than 223, `NNTP_DESYNC`) drops the line and the pool asks
once more on a fresh one; if that also fails, the account still *answered*, so the result is
`PROBE_INCONCLUSIVE`, never `NO_PROVIDER` (which ends a Play candidate as "provider unreachable").
After 3 such replies in a row on one account, STAT there answers inconclusive at once, with no
login, for 60s (`statDesyncQuietMs`); one more out-of-step reply after that pauses it again, any
real answer ends the run. One `[fail:buffer]` line names the cause. BODY is not affected.
Unraid 3.4.3: The Good Doctor S05E15 went blocked at 10:11 with every line busy.

Every switch to `blocked` is logged, always (not only with debug on): the triage rule that fired
with each account's answer for the unproven pieces, or the dead piece with its lane and every
account's answer. The `file died` line carries the player's reason and the dying mount's health.

### Cold Candidate Hedge

Cold Play begins with the top-ranked candidate. If that candidate remains
pending for 800ms before any failure, the pipeline may launch one lower-ranked
understudy. Once a lower-ranked candidate is healthy and ready, earlier pending
ranks receive 250ms of final grace; while a ready candidate is waiting, no more
sources launch. Before the healthy source is registered and warmed, every
losing hedge detaches from shared prepare state and its startup controller is
aborted when no other play still consumes it. This releases queued/running
startup NNTP work instead of waiting for the earlier candidate's full mount
deadline; a concurrent play joined to that same mount remains protected. After
an actual candidate failure the bounded walk may fill its existing race window.
Recovery auto-advance uses a narrower two-candidate delayed hedge: the usual
healthy next release remains a single grab, while a replacement still pending
after 800ms gets one understudy instead of another full mount-deadline wait. Fast
missing-probe and mount-deadline exits likewise abort their underlying startup
BODY before the failure is returned.

**Walk budget.** One Play or switch walk has `MAX_ADVANCE_MS` (45 s). Every wait in the walk races
that budget with a timer, in the raced walk and in the one-at-a-time walk of a Sources pick (it was
checked only between results, so one source stuck behind the start gate held a viewer 112 s). When
the budget ends, a source that is ready by then is used, in rank order, even if a higher rank is
still opening; a source still opening is detached (a warm-up or another Play sharing that mount keeps
it) and named with the `pending: walk budget … ran out first` note, so the viewer reads "press Play
again", not "no sources". A source that already failed while a higher rank was still opening (a
failed hedge) is written to `attempts` too. "No sources were available to try for this title" is
left only for a walk that had nothing to try. A walk that times out records no verdict: a detached
source returns `cancelled` before any verdict is written. Debug lines: `walk budget ran out, used
the ready source at rank N` and `walk failed attempts=N ms=T gate=a/3 why=…`.

## Recommendation Flow

`POST /api/streaming/recommend` is admin-only. It uses the saved provider list,
entered bandwidth, expected users, and stream mix to return:

- recommended owner settings,
- total provider connections,
- usable connections,
- reserve connections,
- playback connections,
- per-user connection budget,
- bandwidth warnings.

The recommendation is intentionally safe and deterministic. It is not a live
provider speed test. A future "run real speed test" button may be added, but it
must be clearly separate because it can create provider load and noisy results.

## Defaults And Limits

| Value | Current limit/default |
| --- | --- |
| Provider connections | 1-150 per account |
| Expected users | 1-50, default 4 |
| Remote users | 0-50, default 0 |
| 1080p read-ahead goal | 30-600 sec, default 180 |
| 4K read-ahead goal | 30-360 sec, default 90 |
| Startup reserve | 10-50%, default 25% |
| 1080p per-stream cap | 4-60 connections, default 12 |
| 4K per-stream cap | 6-80 connections, default 20 |
| Health probe limit | 2-12 probes, default 6 |
| Device preload | 0-64 MB, default 12 (0 = off) |
| NNTP pipelining | 0-4 requests per connection, default 0 (off); `TRIBOON_NNTP_PIPELINE` env is honored as a fallback when the setting is 0 |

## Casting (Chromecast / AirPlay) — Phase 2

Casting is receiver-pull: the Cast device / Apple TV fetches Triboon's media URL
itself and plays it. The phone/browser is only the remote. Everything below is
built on the existing tokened stream/remux/transcode URLs — casting does not add
a second byte path or a runtime npm dependency.

TLS posture (owner decision): **plain-HTTP media on the LAN + an HTTPS receiver
page**. The media the Cast device pulls stays on plain `http://<box>:7777/...`
(self-signed certs are confirmed broken on Cast devices, and the Default Media
Receiver plays plain-HTTP LAN media fine). Only the Custom Web Receiver *page*
needs HTTPS, and it is Google-hosted / owner-fronted, not the media.

Phases:

- **Phase 1/3 (shipped):** web Cast + AirPlay senders and the native Android
  Cast sender, all targeting Google's **Default Media Receiver** (`CC1AD845`) —
  no Google registration, no HTTPS media, plays the current tokened MP4/fMP4
  variant. This is the default and must never regress.
- **Phase 2 (this change):** the polished custom-receiver groundwork, scoped so
  the default is unchanged until the owner registers a custom receiver:
  - **CORS on media routes only** (`/api/stream`, `/api/remux`, `/api/transcode`,
    `/api/hls`, `/api/subtitle`, `/api/releasesub`, `/api/ossubs`). A Custom Web
    Receiver runs on a different origin, so its Shaka/MPL player's adaptive and
    side-loaded-subtitle fetches are cross-origin and require CORS. The server
    **reflects the request Origin** (not `*`), exposes `Content-Range` /
    `Content-Length` / `Accept-Ranges`, allows `Range` / `Content-Type` /
    `Accept-Encoding`, and answers `OPTIONS` preflight with 204. Deny-by-default
    routing is intact — non-media routes emit no CORS. The Default Media Receiver
    uses the device's native loader and does not need CORS, so this is additive.
  - **Custom Web Receiver page** served at `GET /cast/receiver` (public — the
    Cast device fetches it, no token). Dependency-free static asset that loads
    the CAF Web Receiver SDK from gstatic, uses `setMessageInterceptor(LOAD)` to
    accept a compact `{ itemId/contentId, token }` and build `contentUrl`,
    attaches caption tracks, probes device codec caps via
    `getDeviceCapabilities()` / `canDisplayType()`, and re-requests a fresh token
    on a media 401 for long sessions. Served with a relaxed CSP (the main app CSP
    forbids the gstatic SDK).
  - **Configurable receiver app-id**, default = Default Media Receiver
    (`CC1AD845`). Set via Settings (`castReceiverAppId`) or `TRIBOON_CAST_APP_ID`;
    validated to 8 hex chars, malformed/empty falls back to the default so a bad
    value can never brick casting. Exposed on `GET /api/server` as
    `castReceiverAppId`. The web sender (`setupCastContext`) and the Android
    sender (`CastOptionsProvider`, via a SharedPreferences value the web UI
    relays through the `setCastReceiverAppId` bridge) both read it.
  - **HLS output variant** at `GET /api/hls/<mount>[/<file>]`,
    **feature-flagged** (`TRIBOON_HLS=1` or `settings.hlsEnabled`, default off).
    Same source-fit copy-remux as `/api/remux` (video stream-copied, audio copied
    or cheaply AAC-encoded) but packaged as a VOD fMP4 HLS playlist ffmpeg writes
    to a temp dir; the route serves the playlist (segment URIs rewritten to
    tokened same-scope route URLs) plus init/segment files over HTTP Range. HLS
    is what AirPlay prefers (m3u8) and what a Custom Web Receiver can pull
    adaptively. It is a SEPARATE path — the locked direct→remux→transcode ladder
    is untouched when the flag is off. Sessions are keyed per (start, audio),
    capped per mount, and their temp dirs are killed on mount eviction/shutdown.
  - **Safari kept window** (`keep=<n>` on `/api/hls`, sent by the web player on
    iPhone, iPad and Mac Safari; `keep=all` for the Apple app's transcode). A
    copy-remux runs about 25 times faster than playback. With the ten-piece
    rolling window, Safari lost pieces and jumped about eight minutes ahead every
    20 seconds (measured 2026-12-28). A kept window lists every piece, starts at
    the first one, and paces ffmpeg (`-readrate 1.2` after a 60-second burst).
    Each start or skip raises `n`, which closes that viewer's older window, so
    its encoder stops reading the provider. Pieces more than 180 behind the
    newest one asked for are deleted and leave the list. The window belongs to
    one account and play session; two phones on one movie never share it. A skip also
    ends a window that is still starting. Once a window was closed (three idle
    minutes, or room needed), its number answers 404 and is never started over;
    the page opens a new window at the current minute. ffmpeg older than
    6.1 has no start burst and is not paced. With `TRIBOON_HLS_MAX_SEGMENTS` set,
    old pieces are still deleted, so ffmpeg runs at playback speed instead, at
    most half the kept window ahead. Never send Safari back to the rolling window.

Owner action items to actually enable a custom receiver (Triboon cannot do
these — they need a Google account Triboon has no access to):

1. Register a Cast developer account and a **Custom Web Receiver** in the Google
   Cast SDK Developer Console, pointing its application URL at
   `https://<host>/cast/receiver` (published receivers must be HTTPS).
2. Register each test Cast device's serial in the Console during development.
3. Put the issued 8-hex app-id in Settings (or `TRIBOON_CAST_APP_ID`). Until
   then everything keeps using the Default Media Receiver.

Casting still obeys the streaming contract: the media URL must be reachable from
the Cast device (a LAN IP, not `localhost`), and the `?t=` stream token must
outlive a full playback (the receiver pulls with Range for hours). Long-session
token refresh is handled receiver-side via the custom Cast namespace.

## Allocation, Routing And Stealing (3.3.16)

Found with `bench/multi-viewer-sim.js` (six virtual viewers, four mock accounts
with different speeds) and a real Unraid incident (a 4K start timed out at 0:05
on a house cap of 8):

- **Per-line speed for sizing.** `sizingMbpsPerConn` in `server/pipeline.js`
  uses the live figure when fresh (clamped to between half and the full saved
  test, because live readings are noisy), else the saved
  Test-provider-speed figure x 0.5 (a quiet one-account test overstates lines
  under household load), else 8 Mbps. `mbpsPerConnection` stays the optimistic
  figure for "does this release fit the pipe" checks. The Settings speed test
  now averages accounts weighted by their line counts instead of taking the
  fastest.
- **Auto sizing.** Sockets = peak need x 1.5 headroom / per-line speed. A
  just-started stream may use the owner ceiling (Max 1080p/4K); a buffer under
  8 s skips the hold time and grows at once; comfortable buffers sit at their
  need-based share and never hog lines.
- **Routing.** `NntpPool._ordered` prefers an account with an idle open line
  (`immediateRoom() > 0`) over the biggest plan, when no startup slots are needed.
- **Work stealing.** Queues are per account but an article is the same
  everywhere. `NntpProvider._stealIdle` lets an idle line take eligible waiting
  article fetches from another account's queue (`NntpPool.stealFor`): picture
  work first, then read-ahead, oldest first, each task stolen at most once and
  only if the viewer-share rules allow that line. A stolen task that fails on
  the thief returns to its own account, so a thief 430 never marks the owner
  account as missing the article.
- **Steal guards.** A backup-only, dark, login-refusing or auth-broken account
  never steals; an article already known missing on the thief is not stolen;
  read-ahead steals only while the thief keeps its playback reserve of idle lines.
  Article bytes are verified inside the account that fetched them, so a bad
  copy on the thief goes back to its owner instead of being blamed on it. A
  returned task gets its abort listener re-armed. Idle peers are nudged when work
  queues with no free line.
- **Stranded work.** `_watchStuck` re-checks twice a second while lines are idle
  and work is queued; picture work waiting over 1 s is handed to an idle line
  and logged as `dispatch stuck`.
- **Logs.** Every `lines:` entry (`linesSummary`) shows picture vs read-ahead
  waiting, the oldest picture wait, idle lines beside waiting work, and
  `[house N open of CAP]`.
- **Article integrity.** `yenc.decode` reports `intact`: it ends with `=yend`,
  has bytes, and either its checksum matched or (with no checksum) its decoded
  length matches its own `=yend size=` / `=ypart` range. A matching checksum wins
  over odd declared sizes (some encoders write the whole-file size). A cut-off copy fails over to the next provider instead of being
  zero-filled into the picture. A zero-filled hole in a non-final slot is
  counted and logged.
- **Failure memory.** `playback-failed` is never overwritten by a clean
  `verified` STAT; repeats are counted but stay a demotion (never `blocked`: a
  client-reported failure can be one weak line, and `blocked` is a house-wide 6 h
  skip). A candidate whose live mount holds an unreadable piece fails the walk
  ("blocked: live mount holds an unreadable piece") instead of being re-joined
  or re-mounted.

## v3.5.9 Engine, Seek, Resume & Multi-Surface Optimizations

- **VOD startup, seek & prepare (`server/vfs.js`, `server/nntp.js`, `server/rar.js`, `server/mkvsubs.js`, `server/segment-cache.js`, `server/transcode.js`, `server/index.js`):**
  - Tightened segment fetch/seek handoff, MKV subtitle tap bounds, and disk segment-cache paths; capped `ffprobe` probe size at `8M` and kicked off background `probeMountTracks` right after `/api/prepare` so audio/subtitle tracks are already warm before Play.
  - Android ExoPlayer passes the resume offset atomically via `setMediaItem(item, startMs)`, deduplicates `showNativeLoading`, uses tighter 4K start budgets (`1800 ms` / `2200 ms`), and retries side-subtitle 404s on a faster backoff (`700 / 1800 / 3500 ms`).
  - Windows `libmpv` pre-spawns during `enter_loading`, polls startup at `25 ms`, and defers `apply_subtitle` until `session.ready`.
  - Web TV (`body.tv`) disables continuous 28 s backdrop drift and per-card hover/focus transitions, debounces/deduplicates ambient tint, runs `/search/movie` + `/search/tv` in parallel, and skips `/api/local-lookup` when no local libraries exist.
- **Live TV, XMLTV & Multiview (`server/xmltv.js`, `server/index.js`, `web/index.html`):**
  - Precompiled `XML_ATTR_RE` / `M3U_ATTR_RE` regex maps and moved the `-12h/+48h` XMLTV time-window check ahead of `<title>` parsing and XML entity decoding.
  - Per-user bounded `iptvAggregateCaches` Map (max 16) prevents personal-playlist users from thrashing shared channel state; `iptvGuide` & `epgNowNext` check warm RAM XMLTV first before Xtream panel calls and coalesce Xtream EPG persistence once per guide batch (4 s debounce for background refreshes, flushed on shutdown).
  - Browser MSE `pump()` coalesces up to 8 queued chunks per `appendBuffer` call (lighter 2–4 pane Multiview) and starts playback at `0.35 s` buffered (`250 KB` early gate + `700 KB` fallback).
- **Hot-path overhead, TMDB & Local Libraries (`server/tmdb.js`, `server/library-db.js`, `server/trakt.js`, `server/index.js`):**
  - `TmdbProxy` deduplicates concurrent identical requests via `_inFlight` single-flight map and retains up to 4000 entries (recency-pruned to 3200); maturity certs cache for 6 h (`maturityCertCache`); `nextWatchEpisodes()` runs 6-wide `mapLimit` and skips `maxAge: 0` refetches on `Ended`/`Canceled` shows or entries refreshed within 15 minutes.
  - Read-only hot paths use `settings.peek()` instead of re-parsing encrypted settings JSON; `withActivityPosters` builds `watchPosterIndex()` lazily and shares one index across `sessions` and `history`.
  - `LibraryDb` creates composite sort indexes (`title COLLATE NOCASE`, `year DESC`, `rating DESC`) and batches show new-episode badges into a single `newEpisodeInfoBatch()` query per grid page; local media routes use async `fs.promises.stat` and destroy read streams on `res.once('close')`.

## When Changing This Area

Before changing performance behavior, check:

1. Provider settings still round-trip high connection counts.
2. Multiple providers keep individual caps and combine in capacity output.
3. Startup/seek work still outranks queued read-ahead.
4. Read-ahead and decoded-cache byte budgets shrink when active mounts increase.
5. Health probes remain bounded and lower priority than active playback.
6. `/api/status` and Settings show the same runtime profile.
7. Adaptive read-ahead stays capped by the streaming profile and decays after
   the stream recovers.
8. Prepared/live mount reuse remains scoped to the exact episode/audiobook
   payload; its probe targets that payload, and a ready hedge cancels unused
   startup work without interrupting another joined consumer. Probe/deadline
   exits leave no startup BODY behind.
9. Web/native recovery retries the same source/kind once before release
   failover, except a confirmed blocked health verdict may advance immediately,
   and a repeat at the same spot advances to the next release
   (`playbackRepeatFailure` in `web/index.html`): a CONTENT error (container
   parse/malformed) on the 2nd failure within 20 s of media time; a stall or
   timeout (which can be one weak line) on the 3rd, or five in two minutes. Both
   paths retain the title/episode and timestamp.
10. Live TV tune epochs, stable channel ids, and XMLTV worker parsing stay
    responsive during rapid zaps.
11. Docs remain aligned: this file, `docs-architecture.md`,
    `docs-player-regression-map.md`, and `README.md`.

Minimum verification:

```powershell
node --test test/e2e.test.js
node --test test/security.test.js
node --test test/phase2.test.js
node --test test/xmltv.test.js
node --test --test-name-pattern "IPTV client correctness|web VOD rebuffer" test/phase4.test.js
npm.cmd test
git diff --check
```

For real production confidence, also run a multi-user playback stress pass with
several 1080p and 4K starts/seeks at once, while watching that a new start does
not wait behind background read-ahead.

## Optional VPS CPU, Transcode & `/tmp` Guardrails

Home/Unraid/Windows installs leave these unset (`0`) so default behavior is unchanged. On shared-vCPU / no-GPU cloud VPSes (e.g. OVHcloud, BuyVM, Netcup, Hetzner):

| Setting / Env var | Default | Runtime effect |
| --- | --- | --- |
| `TRIBOON_DISABLE_VIDEO_TRANSCODE=1` (or **Settings → Performance → Video transcoding → Off**) | On (`0`) | Disables server-wide video transcoding while keeping Direct Play and lightweight audio-only remux working. Per-user `allowTranscode` can also be set at invite time or toggled in **Settings → Users**. |
| `TRIBOON_FFMPEG_THREADS` | Unset (`0`) | Passes `-threads N` to `libx264` video encodes (`spawnTranscode`, `spawnHls`, `liveVideoArgs`) so software transcoding cannot peg every vCPU; stream-copy remux is untouched. |
| `TRIBOON_MAX_TRANSCODES` | Unlimited (`0`) | Caps concurrent video transcode child processes (returning `503` when full, freeing slots on `exit`/`close`/`error`). |
| `TRIBOON_HLS_MAX_SEGMENTS` | Unset (`0`) | Caps `-hls_list_size` and forces `delete_segments` on `spawnHls` so `/tmp` stays strictly bounded on read-only tmpfs containers. |

## What Not To Reintroduce

- Do not hardcode "16 warm connections" as the runtime rule. That was an early
  single-provider benchmark, not the current capacity model.
- Do not let read-ahead use every provider connection.
- Do not cap playback cache by segment count alone; large 4K articles must have
  a decoded-byte budget too.
- Do not treat total provider connections as available playback connections;
  keep usable and reserve budgets.
- Do not treat total cached bytes as "seconds buffered." Head+tail warmup parks
  index bytes at the end of the file; only bytes ahead of the last player read
  may grow or give away sockets.
- Do not dump a healthy stream to the floor on the first tick of a new Play.
  New viewers start on even fair-share; steal only after hold + cooldown.
- Do not add a server runtime npm dependency for this area without owner
  approval.
- Do not log provider credentials or credential-bearing article/source URLs.
