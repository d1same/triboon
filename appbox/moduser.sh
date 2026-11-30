#!/usr/bin/env bash
# =============================================================================
# moduser.sh — Mandatory Appbox Password Recovery Script for Triboon
# =============================================================================
# Usage: docker exec <container> /moduser.sh <new_password>
# Overwrites the admin user's scrypt password hash in ${TRIBOON_DATA}/users.json
# atomically, increments sessionEpoch to invalidate old sessions, and preserves
# UID 1000:1000 ownership. Never prints the password.
set -euo pipefail

NEW_PASSWORD="${1:-}"
if [[ -z "${NEW_PASSWORD}" ]]; then
    echo "Usage: /moduser.sh <new_password>" >&2
    exit 1
fi

DATA_DIR="${TRIBOON_DATA:-/data}"

NEW_PASSWORD="${NEW_PASSWORD}" TRIBOON_DATA="${DATA_DIR}" node -e '
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const pw = String(process.env.NEW_PASSWORD || "");
if (pw.length < 4) {
  console.error("Password must be at least 4 characters");
  process.exit(1);
}

const dataDir = process.env.TRIBOON_DATA || "/data";
const usersPath = path.join(dataDir, "users.json");
if (!fs.existsSync(usersPath)) {
  console.error("users.json not found in " + dataDir);
  process.exit(1);
}

const data = JSON.parse(fs.readFileSync(usersPath, "utf8"));
const list = Array.isArray(data && data.list) ? data.list : [];
const admin = list.find((u) => u && u.role === "admin") || list[0];
if (!admin) {
  console.error("No admin account found in users.json");
  process.exit(1);
}

const salt = crypto.randomBytes(16).toString("hex");
const hash = crypto.scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 }).toString("hex");
admin.salt = salt;
admin.hash = hash;
admin.sessionEpoch = (admin.sessionEpoch || 0) + 1;

const tmp = usersPath + ".moduser." + process.pid + ".tmp";
fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
fs.renameSync(tmp, usersPath);
console.log("Updated password for admin user: " + admin.name);
'

if [[ "$(id -u)" == "0" ]]; then
    chown 1000:1000 "${DATA_DIR}/users.json" 2>/dev/null || true
fi

# Notify PID 1 (Triboon server) to drop its cached users.json immediately (zero-downtime reload).
kill -HUP 1 2>/dev/null || true
