# Triboon 1-Click Cloud VPS Deploy

Deploy a hardened, auto-HTTPS **Triboon** server in ~60 seconds on any Ubuntu/Debian VPS (**OVHcloud**, **BuyVM**, **Hetzner**, **IONOS**, **Netcup**, **Oracle Cloud**, **DigitalOcean**, etc.).

## What It Sets Up Automatically
- **Triboon (`ghcr.io/d1same/triboon`)** running non-root (`UID 1000`), `read_only: true` root filesystem, `cap_drop: ALL`, `no-new-privileges`, `TRIBOON_TRUST_PROXY=1`, and persistent `/opt/triboon/data`.
- **Caddy 2 HTTPS reverse proxy** with `flush_interval -1` (zero proxy buffering for fast VOD start and Live TV) and automatic Let's Encrypt TLS certificates.
- **Zero-DNS HTTPS option:** If you don't set a custom domain, it automatically configures `https://<your-ip>.sslip.io` so iOS, Apple TV, Android TV, Fire TV, LG webOS, Roku, and browsers all connect over real HTTPS immediately.
- **Locked-down networking:** Port `7777` is never exposed publicly; UFW allows only SSH (`22`), HTTP (`80`), and HTTPS (`443`).
- **`triboon-ctl` helper command** for 1-word updates, logs, backups, and domain switches.

---

## Option 1 — Zero-SSH Install (Cloud-Init)
When creating your Ubuntu 24.04 / Debian 12 VPS, paste [`cloud-init.yml`](cloud-init.yml) into the provider's **User Data / Cloud-Init** box and boot the server. Wait ~60–90 seconds, then open:

```text
https://<your-vps-ip-with-dashes>.sslip.io
```
*(Example: if your VPS IP is `203.0.113.10`, open `https://203-0-113-10.sslip.io`.)*

---

## Option 2 — 1-Line SSH Install

### Instant HTTPS (No domain needed)
```bash
curl -fsSL https://raw.githubusercontent.com/d1same/triboon/main/deploy/vps/install.sh | sudo bash
```

### With Your Own Domain (Point an `A` record to your VPS IP first)
```bash
curl -fsSL https://raw.githubusercontent.com/d1same/triboon/main/deploy/vps/install.sh | sudo TRIBOON_DOMAIN=tv.yourdomain.com bash
```

---

## Day-2 Management (`triboon-ctl`)

```bash
triboon-ctl status                     # Check Triboon + Caddy health
triboon-ctl logs                       # Tail Triboon server logs
triboon-ctl update                     # Pull latest Triboon image and restart
triboon-ctl backup                     # Save encrypted-at-rest /data + .env backup tarball
triboon-ctl domain tv.yourdomain.com   # Switch from sslip.io to your own domain anytime
```

---

## VPS CPU, Transcode & `/tmp` Guardrails (OVHcloud, BuyVM, Netcup, Hetzner)

Most cheap cloud VPSes have **no hardware GPU** and shared vCPUs. `docker-compose.yml` ships with safe defaults so a software transcode never pins 100% CPU or fills `/tmp`:

| Variable (in `/opt/triboon/.env`) | Default in VPS stack | Purpose |
| --- | --- | --- |
| `TRIBOON_DISABLE_VIDEO_TRANSCODE` | `0` | Set to `1` to force **Direct Play + lightweight audio remux only** server-wide (you can also toggle this live in **Settings → Performance → Video transcoding**, or per user in **Settings → Users**). |
| `TRIBOON_FFMPEG_THREADS` | `2` | Caps `libx264` CPU threads during software video transcoding so Node.js and other viewers never starve. |
| `TRIBOON_MAX_TRANSCODES` | `1` | Caps simultaneous video transcodes (extra requests return `503` instead of overloading the VPS). |
| `TRIBOON_HLS_MAX_SEGMENTS` | `20` | Bounds rolling HLS segment files in the `512m` RAM `/tmp` tmpfs so long movies never hit `ENOSPC` and zero media writes to disk. |

> **Bandwidth note:** OVHcloud VPSes are unmetered, and players stream at the file's real bitrate after initial buffer fill. Tune **Settings → Streaming Performance** (`serverDownloadMbps`, `perStreamMaxConns`) and per-user quality caps in **Settings → Users** instead of throttling sockets in userland. If your provider imposes a hard NIC ceiling, apply a Linux kernel `tc` (traffic control) rule on the host interface.
