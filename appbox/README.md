# Triboon — Appbox.co 1-Click App Package

This directory contains the official [Appbox.co](https://www.appbox.co) 1-click
application package for **Triboon**, following the
[`appbox-co/example-app`](https://github.com/appbox-co/example-app) packaging
specification:

| File | Purpose |
| --- | --- |
| `appbox.yml` | Appbox store manifest (metadata, `VIRTUAL_PORT: 7777`, persistent `/data` at UID `1000`, auto-generated `TRIBOON_SECRET`, install form fields) |
| `Dockerfile` | Thin wrapper around `ghcr.io/d1same/triboon:3.6.5` adding `bash`, `curl`, Appbox lifecycle entrypoint, callback helper, and `/moduser.sh` |
| `entrypoint.sh` | Handles fresh install (provisions initial admin via `POST /api/setup` and verifies via `GET /api/server`), upgrade vs restart detection, non-blocking installed callback, and `exec su-exec 1000:1000 "$@"` |
| `moduser.sh` | Mandatory Appbox password-recovery tool (`/moduser.sh <new_password>`) updating the admin scrypt hash atomically and rotating `sessionEpoch` |
| `appbox-installed-callback` | Background callback helper posting to `https://api.cylo.net/v1/apps/installed/${INSTANCE_ID}` with bounded retry |
| `icon.png` | 512×512 PNG icon for the Appbox App Store |

## Test Locally

```bash
cd appbox
docker build --platform linux/amd64 -t triboon-appbox .

# 1. Fresh install (provisions admin automatically from USERNAME / PASSWORD)
docker volume create triboon-appbox-test
docker run --rm --platform linux/amd64 \
  -e USERNAME=admin \
  -e PASSWORD='Strong!Pass123' \
  -e INSTANCE_ID=test \
  -e SKIP_APPBOX_CALLBACK=1 \
  -v triboon-appbox-test:/data \
  -p 7777:7777 \
  triboon-appbox

# 2. Test password recovery (in another terminal while container is running)
docker exec <container_id> /moduser.sh 'NewStrong!Pass456'
```

## Submitting to the Appbox App Store

Open a submission ticket at
<https://billing.appbox.co/submitticket.php?step=2&deptid=1> using the template
below:

```text
Subject: App Submission: Triboon

App Name: Triboon
Publisher: Triboon
Repository: https://github.com/d1same/triboon/tree/main/appbox
Docker Image: repo.cylo.io/triboon/triboon
Version: 3.6.5
Docker Tag: 3.6.5

Short Description:
Fast self-hosted personal media server for movies, shows, Live TV, music & audiobooks

Categories:
Media, Streaming

Notes:
Single self-contained Alpine container (Node 24 + ffmpeg + yt-dlp + ytmusicapi + alass), zero external DB, runs as UID 1000:1000, listens on HTTP port 7777 (VIRTUAL_PORT=7777), includes automated admin provisioning via POST /api/setup, non-blocking appbox-installed-callback, and /moduser.sh password reset. Recommended memory: 2 GB (1 app slot).
```
