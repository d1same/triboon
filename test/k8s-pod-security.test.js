'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { clientAddress } = require('../server/jellyfin-api');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('Kubernetes pod security: Dockerfile and entrypoint support non-root 568:568 and readOnlyRootFilesystem', () => {
  const df = read('Dockerfile');
  assert.match(df, /HOME=\/tmp/);
  assert.match(df, /TMPDIR=\/tmp/);
  assert.match(df, /XDG_CACHE_HOME=\/tmp\/\.cache/);
  assert.match(df, /XDG_CONFIG_HOME=\/tmp\/\.config/);
  assert.match(df, /PYTHONDONTWRITEBYTECODE=1/);
  assert.match(df, /chmod 0775 \/data/);

  const ep = read('docker/entrypoint.sh');
  assert.match(ep, /if \[ "\$\(id -u\)" = "0" \]; then/);
  assert.match(ep, /export HOME="\$\{TMPDIR:-\/tmp\}"/);
  assert.match(ep, /export XDG_CACHE_HOME=/);
  assert.match(ep, /export PYTHONDONTWRITEBYTECODE=/);
  assert.match(ep, /\nexec "\$@"\s*$/);
});

test('Reverse-proxy TLS (Traefik/K8s): clientAddress honors X-Forwarded-Proto and X-Forwarded-Host behind Traefik', () => {
  const prevTrust = process.env.TRIBOON_TRUST_PROXY;
  try {
    // Default Traefik / Railway / Caddy preserving public Host + X-Forwarded-Proto: https
    delete process.env.TRIBOON_TRUST_PROXY;
    assert.strictEqual(
      clientAddress({
        req: {
          headers: {
            host: 'triboon.example.elfhosted.com',
            'x-forwarded-proto': 'https',
          },
        },
      }),
      'https://triboon.example.elfhosted.com'
    );

    // Direct LAN connection with no reverse proxy stays plain HTTP
    assert.strictEqual(
      clientAddress({
        req: {
          headers: {
            host: '192.168.1.50:7777',
          },
        },
      }),
      'http://192.168.1.50:7777'
    );

    // With TRIBOON_TRUST_PROXY=1 (K8s pod IP Host + Traefik X-Forwarded-Host/Proto)
    process.env.TRIBOON_TRUST_PROXY = '1';
    assert.strictEqual(
      clientAddress({
        req: {
          headers: {
            host: '10.42.0.15:7777',
            'x-forwarded-host': 'triboon.example.elfhosted.com',
            'x-forwarded-proto': 'https',
          },
        },
      }),
      'https://triboon.example.elfhosted.com'
    );
  } finally {
    if (prevTrust === undefined) delete process.env.TRIBOON_TRUST_PROXY;
    else process.env.TRIBOON_TRUST_PROXY = prevTrust;
  }
});
