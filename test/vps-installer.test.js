'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('VPS 1-click stack: docker-compose hardens Triboon container and keeps port 7777 internal', () => {
  const compose = read('deploy/vps/docker-compose.yml');
  assert.match(compose, /image:\s*ghcr\.io\/d1same\/triboon:\$\{TRIBOON_TAG:-latest\}/);
  assert.match(compose, /user:\s*"1000:1000"/);
  assert.match(compose, /read_only:\s*true/);
  assert.match(compose, /cap_drop:\s*\r?\n\s*-\s*ALL/);
  assert.match(compose, /no-new-privileges:true/);
  assert.match(compose, /TRIBOON_TRUST_PROXY=1/);
  assert.match(compose, /HOME=\/tmp/);
  assert.match(compose, /expose:\s*\r?\n\s*-\s*"7777"/);
  assert.doesNotMatch(compose, /7777:7777/, 'Triboon port 7777 must stay behind Caddy and never publish publicly');
  assert.doesNotMatch(compose, /TRIBOON_ALLOW_PRIVATE_IPTV/, 'Cloud VPS compose must never disable IPTV SSRF guard');

  const caddy = read('deploy/vps/Caddyfile');
  assert.match(caddy, /reverse_proxy\s+triboon:7777/);
  assert.match(caddy, /flush_interval\s+-1/, 'Caddy must disable response buffering for low-latency VOD/Live TV');
  assert.match(caddy, /Strict-Transport-Security/);
});

test('VPS 1-click installer & cloud-init: idempotent secret generation, sslip.io auto-HTTPS, firewall, and CLI', () => {
  const sh = read('deploy/vps/install.sh');
  assert.match(sh, /^#!\/usr\/bin\/env bash/m);
  assert.match(sh, /set -euo pipefail/);
  assert.match(sh, /sslip\.io/);
  assert.match(sh, /chmod 600 "\$\{INSTALL_DIR\}\/\.env"/);
  assert.match(sh, /chown -R 1000:1000 "\$\{INSTALL_DIR\}\/data"/);
  assert.match(sh, /ufw allow 22\/tcp/);
  assert.match(sh, /ufw allow 443\/tcp/);
  assert.match(sh, /\/usr\/local\/bin\/triboon-ctl/);
  assert.match(sh, /http:\/\/127\.0\.0\.1:7777\/api\/server/);

  const cloudInit = read('deploy/vps/cloud-init.yml');
  assert.match(cloudInit, /^#cloud-config/m);
  assert.match(cloudInit, /deploy\/vps\/install\.sh/);
  assert.ok(fs.existsSync(path.join(root, 'deploy/vps/README.md')));
});
