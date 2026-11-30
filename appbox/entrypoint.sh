#!/usr/bin/env bash
# =============================================================================
# entrypoint.sh — Appbox.co Lifecycle Entrypoint for Triboon
# =============================================================================
# Handles:
#   1. First-boot detection (/etc/app_configured + /etc/appbox_callback_pending)
#   2. Automated first-run admin account provisioning via POST /api/setup
#      using USERNAME & PASSWORD env vars (fails closed if admin not confirmed)
#   3. Non-blocking background installed callback to api.cylo.net
#   4. Privilege drop to UID 1000:1000 via su-exec and exec of PID 1 server
set -e

CONFIG_FLAG="/etc/app_configured"
DATA_DIR="${TRIBOON_DATA:-/data}"
SETUP_MARKER="${DATA_DIR}/.appbox_setup_done"
APP_USER="1000:1000"
PORT="${PORT:-7777}"
LOCAL_URL="http://127.0.0.1:${PORT}"
READY_URL="${LOCAL_URL}/api/server"
CALLBACK_PENDING_FLAG="/etc/appbox_callback_pending"
CALLBACK_HELPER="/usr/local/bin/appbox-installed-callback"

mkdir -p "${DATA_DIR}"
if [[ "$(stat -c '%u:%g' "${DATA_DIR}" 2>/dev/null || echo '')" != "${APP_USER}" ]]; then
    chown -R "${APP_USER}" "${DATA_DIR}"
fi

wait_for_http() {
    local url="$1"
    local attempts="${2:-60}"
    local sleep_seconds="${3:-2}"
    local i=0

    until curl -sf "${url}" >/dev/null 2>&1; do
        i=$((i + 1))
        if [[ "${i}" -ge "${attempts}" ]]; then
            echo "[triboon-appbox] Timed out waiting for ${url}" >&2
            return 1
        fi
        sleep "${sleep_seconds}"
    done
}

# Check /api/server needsSetup and create the owner account via POST /api/setup.
# Uses Node's JSON.stringify over env vars so passwords containing quotes,
# backslashes, or $ characters never break JSON encoding or leak into argv.
ensure_admin_user() {
    local attempts=30
    local i=0
    local state

    while [[ "${i}" -lt "${attempts}" ]]; do
        state=$(READY_URL="${READY_URL}" node -e '
const http = require("http");
const url = process.env.READY_URL;
http.get(url, (res) => {
  let body = "";
  res.on("data", (d) => { body += d; });
  res.on("end", () => {
    try {
      const j = JSON.parse(body);
      process.stdout.write(j && j.needsSetup === false ? "ready" : (j && j.needsSetup === true ? "needs-setup" : "unknown"));
    } catch { process.stdout.write("unknown"); }
  });
}).on("error", () => process.stdout.write("error"));
' 2>/dev/null)

        if [[ "${state}" == "ready" ]]; then
            echo "[triboon-appbox] Admin account already configured"
            return 0
        fi

        if [[ "${state}" == "needs-setup" ]]; then
            if [[ -z "${USERNAME:-}" || -z "${PASSWORD:-}" ]]; then
                echo "[triboon-appbox] ERROR: USERNAME and PASSWORD must be set for initial admin provisioning" >&2
                return 1
            fi

            local res
            res=$(LOCAL_URL="${LOCAL_URL}" node -e '
const http = require("http");
const payload = JSON.stringify({
  name: process.env.USERNAME,
  password: process.env.PASSWORD,
  ...(process.env.TRIBOON_SETUP_TOKEN ? { setupToken: process.env.TRIBOON_SETUP_TOKEN } : {}),
});
const u = new URL(process.env.LOCAL_URL + "/api/setup");
const req = http.request({
  hostname: u.hostname,
  port: u.port,
  path: u.pathname,
  method: "POST",
  headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) },
}, (r) => {
  let body = "";
  r.on("data", (d) => { body += d; });
  r.on("end", () => {
    if (r.statusCode >= 200 && r.statusCode < 300) process.stdout.write("ok");
    else if (r.statusCode === 400 || r.statusCode === 403) process.stdout.write("rejected:" + r.statusCode);
    else process.stdout.write("retry:" + r.statusCode);
  });
});
req.on("error", () => process.stdout.write("retry:net"));
req.write(payload);
req.end();
' 2>/dev/null)

            # Re-verify authoritative state from /api/server instead of trusting status alone
            local after
            after=$(READY_URL="${READY_URL}" node -e '
const http = require("http");
http.get(process.env.READY_URL, (r) => {
  let b = "";
  r.on("data", (d) => { b += d; });
  r.on("end", () => {
    try { const j = JSON.parse(b); process.stdout.write(j && j.needsSetup === false ? "ready" : "needs-setup"); }
    catch { process.stdout.write("unknown"); }
  });
}).on("error", () => process.stdout.write("error"));
' 2>/dev/null)

            if [[ "${after}" == "ready" ]]; then
                echo "[triboon-appbox] Admin account confirmed"
                return 0
            fi
            if [[ "${res}" == rejected:* ]]; then
                echo "[triboon-appbox] ERROR: Triboon rejected initial admin setup (${res})" >&2
                return 1
            fi
        fi

        i=$((i + 1))
        sleep 2
    done

    echo "[triboon-appbox] ERROR: Timed out waiting to confirm admin account" >&2
    return 1
}

send_pending_callback() {
    set +e
    if ! wait_for_http "${READY_URL}" 150 2; then
        echo "[triboon-appbox] WARNING: app did not answer ${READY_URL}; sending installed callback anyway" >&2
    fi
    "${CALLBACK_HELPER}"
    rm -f "${CALLBACK_PENDING_FLAG}"
}

# STEP 1: First-boot detection
if [[ ! -f "${CONFIG_FLAG}" ]]; then
    touch "${CALLBACK_PENDING_FLAG}"
    touch "${CONFIG_FLAG}"
fi

# STEP 2: First-run admin provisioning (fails closed if unconfirmed)
if [[ -f "${CALLBACK_PENDING_FLAG}" && ! -f "${SETUP_MARKER}" ]]; then
    echo "[triboon-appbox] Starting initial setup..."
    su-exec "${APP_USER}" "$@" &
    APP_PID=$!

    if wait_for_http "${READY_URL}" 60 2 && ensure_admin_user; then
        su-exec "${APP_USER}" touch "${SETUP_MARKER}"
    fi

    kill "${APP_PID}" 2>/dev/null || true
    wait "${APP_PID}" 2>/dev/null || true

    if [[ ! -f "${SETUP_MARKER}" ]]; then
        echo "[triboon-appbox] ERROR: Admin setup failed; exiting so Docker retries safely" >&2
        exit 1
    fi
else
    echo "[triboon-appbox] Existing setup found, skipping admin creation"
fi

# STEP 3: Send pending Appbox installed callback in background (never blocks PID 1)
if [[ -f "${CALLBACK_PENDING_FLAG}" ]]; then
    send_pending_callback &
fi

# STEP 4: Drop to UID 1000:1000 and exec Triboon as PID 1
exec su-exec "${APP_USER}" "$@"
