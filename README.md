# Triboon

**Self-hosted personal media server built with Node.js — zero runtime npm dependencies.**

[Quick Start](#quick-start) · [Features](#features) · [Configuration](#configuration) · [Security](#security) · [Development](#development) · [Docs](#documentation)

---

## Overview

Triboon runs on your own machine, NAS, or home server. Set up your local media libraries, optional metadata and subtitle integrations, and household profiles from the built-in web dashboard at `http://<server>:7777`.

All state lives in `/data`, with sensitive settings encrypted at rest (`AES-256-GCM`). Nothing is hardcoded in this repository or the public container image.

## Features

| Area | Highlights |
|---|---|
| **Playback** | Direct play first, then automatic remux or transcode (`ffmpeg`). Per-user quality caps, audio/subtitle language memory, and chapter-aware skip controls. |
| **Libraries** | Scan local folders for movies, TV shows, music, and audiobooks. Resume positions and **Up next** follow your media files across library refreshes. |
| **Multi-User** | Separate accounts, profiles, optional PINs, invite links, Quick Connect sign-in, and watch history. |
| **Original language** | Home and Discover show recommendations in all languages by default. Each profile can choose one original language and switch back to **All languages** at any time. Audio and subtitle preferences are separate. |
| **Hide coming soon** | Each profile can hide movies still only in cinemas and shows that have not started. Search still finds them. |
| **Integrations** | Optional TMDB metadata, Wyzie / OpenSubtitles captions (with optional `alass` auto-sync), Trakt two-way sync, and user-supplied media or playlist sources. |
| **Web UI** | Single-page interface built for desktop browsers, phones, and keyboard/remote navigation. |
| **TV browsing** | Choose rows or a full-screen grid for Movies & TV Shows and separately for Watchlist. Set backdrops on each TV. |

---

## Quick Start

### Docker

Multi-arch images (`linux/amd64` and `linux/arm64`) are published on the [GitHub Container Registry](https://github.com/d1same/triboon/pkgs/container/triboon):

```bash
docker run -d --name triboon --restart unless-stopped -p 7777:7777 -v triboon-data:/data ghcr.io/d1same/triboon:latest
```

Then open `http://localhost:7777`. Mount an optional read-only media folder with `-v /path/to/media:/media:ro` to scan your own libraries.

To build from a local checkout instead:

```bash
docker compose up --build
```

> [!NOTE]
> The container supports non-root Kubernetes pod security contexts (`568:568`, `readOnlyRootFilesystem: true`, `HOME=/tmp`) and reverse proxies (`TRIBOON_TRUST_PROXY=1`).

### Unraid

1. Add a container using [`unraid/triboon.xml`](unraid/triboon.xml) ([raw template](https://raw.githubusercontent.com/d1same/triboon/main/unraid/triboon.xml)).
2. Image: `ghcr.io/d1same/triboon:latest`.
3. Map `/data` → `/mnt/user/appdata/triboon` (and optionally `/media` read-only for local libraries).
4. Start the container and open `http://<unraid-ip>:7777`.

### Windows Server

Download and run the standalone Windows Server installer:

```text
https://github.com/d1same/triboon/releases/latest/download/Triboon-Windows-Server.exe
```

- Bundles Node.js 24, `ffmpeg`, `yt-dlp`, and `alass`, runs Triboon as a Windows service on startup, and opens port `7777` for your local network.
- Persistent data is stored in `C:\ProgramData\Triboon\data` and preserved across updates and uninstalls.
- Existing installs can update in place from **Settings → Status → Server update** via the checksum-verified `triboon-app.tar.gz` bundle without running a new `.exe`.
- The direct `.exe` installer is currently unsigned—if Windows SmartScreen prompts on first run, choose **More info → Run anyway**.

### Plain Node.js

Requires **Node.js 24 LTS** (and `ffmpeg` / `ffprobe` on `PATH` for remux and transcode):

```bash
node server/index.js
```

### Other Release Archives

Versioned server installers (`Triboon-Windows-Server-vX.Y.Z.exe`), in-place server bundles (`triboon-app.tar.gz`), and release archives are published on [GitHub Releases](https://github.com/d1same/triboon/releases/latest).

---

## Configuration

Complete initial setup in the web UI after startup. Environment variables are optional:

| Variable | Default | Purpose |
|---|---|---|
| `TRIBOON_DATA` | `./data` (or `/data` in Docker) | Persistent directory for database, watch state, and encrypted settings |
| `TRIBOON_SECRET` | Auto-generated in `/data/secret.json` | 64-char hex encryption/signing key; keep stable once set |
| `TRIBOON_TRUST_PROXY` | Unset (`0`) | Set to `1` only behind a reverse proxy that strips untrusted forwarding headers |
| `TRIBOON_WYZIE_KEY` | Unset | Optional server-side Wyzie subtitle API key |
| `PUID` / `PGID` / `UMASK` | `99` / `100` / `022` | File ownership and permissions inside the container |

---

## Security

> [!IMPORTANT]
> **Finish first-run setup on a trusted LAN.** The owner creation page is open only until the first account exists. Triboon serves plain HTTP on port `7777`—use a **VPN** or an **HTTPS reverse proxy** for remote access.

- Sensitive credentials and tokens are encrypted at rest (`AES-256-GCM`) inside `/data`.
- Every HTTP endpoint is deny-by-default and verified by route-coverage tests; media streams use signed, scoped tokens.
- Zero developer analytics, ads, or telemetry.
- Report vulnerabilities privately following [`SECURITY.md`](SECURITY.md)—never in a public issue.

---

## Development

```bash
npm start   # start server on http://localhost:7777
npm test    # run automated Node test suites
```

| Path | Description |
|---|---|
| `server/` | HTTP API, streaming engine, local library indexer, transcode wrapper (zero runtime npm deps) |
| `web/index.html` | Single-file web UI |
| `test/` | Automated integration and contract test suites |
| `unraid/`, `installer/`, `deploy/` | Container templates, Windows server installer, and self-hosting helpers |

---

## Documentation

| Guide | Topic |
|---|---|
| [`docs-setup.md`](docs-setup.md) | Configuring optional API keys and integrations |
| [`docs-architecture.md`](docs-architecture.md) | Internal architecture and data model |
| [`docs-streaming-performance.md`](docs-streaming-performance.md) | Connection pools, buffering, and capacity |
| [`docs-playback-and-iptv.md`](docs-playback-and-iptv.md) | Playback pipeline and playlist behavior |
| [`docs-continue-watching.md`](docs-continue-watching.md) | Resume state and Up next |
| [`docs-app-updates.md`](docs-app-updates.md) | Release and update contracts |
| [`docs-player-regression-map.md`](docs-player-regression-map.md) | Player regression contracts |
| [`VERIFY.md`](VERIFY.md#review-handoff) | Reviewer handoff, outstanding store checks and test evidence |

---

## Legal

Source code is licensed under the [MIT License](LICENSE). Bundled external tools retain their respective licenses; see [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md).

Triboon is intended for legally obtained content only. You are solely responsible for any media, accounts, playlists, or services you configure.
