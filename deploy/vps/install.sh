#!/usr/bin/env bash
# Triboon 1-Click VPS Installer (Ubuntu / Debian — OVHcloud, BuyVM, Hetzner, IONOS, Netcup, Oracle)
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/d1same/triboon/main/deploy/vps/install.sh | sudo bash
# Optional env vars:
#   TRIBOON_DOMAIN=tv.example.com   (defaults to <public-ip>.sslip.io for automatic HTTPS with zero DNS setup)
#   TRIBOON_TAG=3.5.14              (defaults to latest)
#   TRIBOON_DIR=/opt/triboon        (defaults to /opt/triboon)
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "Please run as root (e.g. curl -fsSL ... | sudo bash)." >&2
  exit 1
fi

INSTALL_DIR="${TRIBOON_DIR:-/opt/triboon}"
IMAGE_TAG="${TRIBOON_TAG:-latest}"
RAW_BASE="${TRIBOON_RAW_BASE:-https://raw.githubusercontent.com/d1same/triboon/main/deploy/vps}"

echo "==> Installing Triboon into ${INSTALL_DIR}..."

# 1. Install Docker + Compose plugin if missing
if ! command -v docker >/dev/null 2>&1; then
  echo "==> Installing Docker Engine..."
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq ca-certificates curl gnupg >/dev/null
  curl -fsSL https://get.docker.com | sh
  systemctl enable --now docker
fi

if ! docker compose version >/dev/null 2>&1; then
  echo "==> Installing Docker Compose plugin..."
  apt-get update -qq
  apt-get install -y -qq docker-compose-plugin >/dev/null
fi

# 2. Prepare directories & non-root UID 1000:1000 ownership for /data
mkdir -p "${INSTALL_DIR}/data" "${INSTALL_DIR}/backups"
chown -R 1000:1000 "${INSTALL_DIR}/data"
chmod 0750 "${INSTALL_DIR}/data"
chmod 0700 "${INSTALL_DIR}/backups"

# 3. Resolve HTTPS domain (custom TRIBOON_DOMAIN or automatic <ip>.sslip.io)
DOMAIN="${TRIBOON_DOMAIN:-}"
if [ -z "${DOMAIN}" ] && [ -f "${INSTALL_DIR}/.env" ]; then
  DOMAIN="$(grep -E '^TRIBOON_DOMAIN=' "${INSTALL_DIR}/.env" | head -n1 | cut -d= -f2- || true)"
fi
if [ -z "${DOMAIN}" ]; then
  PUBLIC_IP="$(curl -4 -fsS --max-time 6 https://api.ipify.org || curl -4 -fsS --max-time 6 https://ifconfig.me || true)"
  PUBLIC_IP="$(printf '%s' "${PUBLIC_IP}" | tr -d '[:space:]')"
  if ! printf '%s' "${PUBLIC_IP}" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$'; then
    echo "Could not auto-detect public IPv4. Re-run with TRIBOON_DOMAIN=tv.yourdomain.com" >&2
    exit 1
  fi
  DOMAIN="$(printf '%s' "${PUBLIC_IP}" | tr '.' '-').sslip.io"
  echo "==> Auto-configured instant HTTPS domain: https://${DOMAIN}"
fi

# 4. Generate persistent TRIBOON_SECRET once (never clobber on re-run)
SECRET=""
if [ -f "${INSTALL_DIR}/.env" ]; then
  SECRET="$(grep -E '^TRIBOON_SECRET=' "${INSTALL_DIR}/.env" | head -n1 | cut -d= -f2- || true)"
fi
if [ -z "${SECRET}" ]; then
  if command -v openssl >/dev/null 2>&1; then
    SECRET="$(openssl rand -hex 32)"
  else
    SECRET="$(od -An -tx1 -N32 /dev/urandom | tr -d ' \n')"
  fi
fi

# Validate DOMAIN to prevent .env / Caddyfile injection
if ! printf '%s' "${DOMAIN}" | grep -Eq '^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$'; then
  echo "Invalid TRIBOON_DOMAIN: ${DOMAIN}" >&2
  exit 1
fi

SETUP_TOKEN="${TRIBOON_SETUP_TOKEN:-}"
if [ -z "${SETUP_TOKEN}" ] && [ -f "${INSTALL_DIR}/.env" ]; then
  SETUP_TOKEN="$(grep -E '^TRIBOON_SETUP_TOKEN=' "${INSTALL_DIR}/.env" | head -n1 | cut -d= -f2- || true)"
fi
if [ -z "${SETUP_TOKEN}" ]; then
  if command -v openssl >/dev/null 2>&1; then
    SETUP_TOKEN="$(openssl rand -hex 16)"
  else
    SETUP_TOKEN="$(od -An -tx1 -N16 /dev/urandom | tr -d ' \n')"
  fi
fi

umask 077
cat > "${INSTALL_DIR}/.env" <<EOF
TRIBOON_DOMAIN=${DOMAIN}
TRIBOON_TAG=${IMAGE_TAG}
TRIBOON_SECRET=${SECRET}
TRIBOON_SETUP_TOKEN=${SETUP_TOKEN}
TZ=${TZ:-UTC}
EOF
chmod 600 "${INSTALL_DIR}/.env"
umask 022

# 5. Fetch or write docker-compose.yml and Caddyfile
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || true)"
if [ -n "${SCRIPT_DIR}" ] && [ -f "${SCRIPT_DIR}/docker-compose.yml" ] && [ -f "${SCRIPT_DIR}/Caddyfile" ]; then
  cp "${SCRIPT_DIR}/docker-compose.yml" "${INSTALL_DIR}/docker-compose.yml"
  cp "${SCRIPT_DIR}/Caddyfile" "${INSTALL_DIR}/Caddyfile"
else
  curl -fsSL "${RAW_BASE}/docker-compose.yml" -o "${INSTALL_DIR}/docker-compose.yml"
  curl -fsSL "${RAW_BASE}/Caddyfile" -o "${INSTALL_DIR}/Caddyfile"
fi

# 6. Configure UFW firewall safely if installed (never lock out SSH)
if command -v ufw >/dev/null 2>&1; then
  echo "==> Ensuring firewall allows SSH (22), HTTP (80), and HTTPS (443)..."
  ufw allow 22/tcp >/dev/null 2>&1 || true
  if [ -n "${SSH_CONNECTION:-}" ]; then
    active_ssh_port="$(printf '%s' "${SSH_CONNECTION}" | awk '{print $4}')"
    if printf '%s' "${active_ssh_port}" | grep -Eq '^[0-9]+$' && [ "${active_ssh_port}" -ge 1 ] && [ "${active_ssh_port}" -le 65535 ] && [ "${active_ssh_port}" != "22" ]; then
      ufw allow "${active_ssh_port}/tcp" >/dev/null 2>&1 || true
    fi
  fi
  ufw allow 80/tcp >/dev/null 2>&1 || true
  ufw allow 443/tcp >/dev/null 2>&1 || true
  ufw allow 443/udp >/dev/null 2>&1 || true
  if ufw status | grep -qi "Status: inactive"; then
    ufw --force enable >/dev/null 2>&1 || true
  fi
fi

# 7. Install tiny management CLI: triboon-ctl
cat > /usr/local/bin/triboon-ctl <<'CTL'
#!/usr/bin/env bash
set -euo pipefail
DIR="${TRIBOON_DIR:-/opt/triboon}"
cd "$DIR"
cmd="${1:-status}"
case "$cmd" in
  status)
    docker compose ps
    ;;
  logs)
    docker compose logs -f --tail=100 "${2:-triboon}"
    ;;
  update)
    docker compose pull
    docker compose up -d --remove-orphans
    ;;
  restart)
    docker compose restart
    ;;
  backup)
    ts="$(date -u +%Y%m%d-%H%M%S)"
    mkdir -p "${DIR}/backups"
    chmod 0700 "${DIR}/backups"
    out="${DIR}/backups/triboon-data-${ts}.tar.gz"
    if docker compose ps --status running --services 2>/dev/null | grep -qx 'triboon'; then
      docker compose exec -T triboon node -e "try{const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync('/data/library.db');db.exec('PRAGMA wal_checkpoint(TRUNCATE);');db.close();}catch{}" >/dev/null 2>&1 || true
    fi
    (umask 077 && tar -czf "$out" -C "$DIR" data .env)
    chmod 600 "$out"
    echo "Backup saved: $out"
    ;;
  domain)
    new_dom="${2:-}"
    if [ -z "$new_dom" ]; then
      echo "Usage: triboon-ctl domain tv.yourdomain.com" >&2
      exit 1
    fi
    if ! printf '%s' "$new_dom" | grep -Eq '^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$'; then
      echo "Invalid domain: $new_dom" >&2
      exit 1
    fi
    sed -i "s|^TRIBOON_DOMAIN=.*|TRIBOON_DOMAIN=${new_dom}|" "${DIR}/.env"
    docker compose up -d --force-recreate caddy
    echo "Updated HTTPS domain to: https://${new_dom}"
    ;;
  *)
    echo "Usage: triboon-ctl {status|logs|update|restart|backup|domain <host>}" >&2
    exit 1
    ;;
esac
CTL
chmod 755 /usr/local/bin/triboon-ctl

# 8. Pull and launch containers
echo "==> Pulling and starting Triboon + Caddy..."
cd "${INSTALL_DIR}"
docker compose pull
docker compose up -d

# 9. Wait for healthy /api/server
echo -n "==> Waiting for Triboon health check"
healthy=0
for _ in $(seq 1 30); do
  if docker exec triboon wget -qO- http://127.0.0.1:7777/api/server >/dev/null 2>&1; then
    healthy=1
    break
  fi
  echo -n "."
  sleep 2
done
echo ""

if [ "$healthy" -ne 1 ]; then
  echo "Triboon did not become healthy in time. Run: triboon-ctl logs" >&2
  exit 1
fi

echo ""
echo "================================================================"
echo "  Triboon is LIVE!"
echo "  Open: https://${DOMAIN}"
echo "  First-run Setup Token: ${SETUP_TOKEN}"
echo ""
echo "  Finish first-run admin setup in your browser (takes ~1 minute)."
echo "  Manage anytime with: triboon-ctl {status|logs|update|backup|domain}"
echo "================================================================"
