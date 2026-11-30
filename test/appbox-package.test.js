'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { Store } = require('../server/store');
const { Auth } = require('../server/auth');

const root = path.join(__dirname, '..');
const appboxDir = path.join(root, 'appbox');

test('appbox package: manifest, Dockerfile, scripts, LF endings, and 512x512 icon match Appbox.co spec', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const yml = fs.readFileSync(path.join(appboxDir, 'appbox.yml'), 'utf8');
  const df = fs.readFileSync(path.join(appboxDir, 'Dockerfile'), 'utf8');
  const ep = fs.readFileSync(path.join(appboxDir, 'entrypoint.sh'), 'utf8');
  const mod = fs.readFileSync(path.join(appboxDir, 'moduser.sh'), 'utf8');
  const cb = fs.readFileSync(path.join(appboxDir, 'appbox-installed-callback'), 'utf8');
  const icon = fs.readFileSync(path.join(appboxDir, 'icon.png'));

  // Shell scripts must strictly use LF line endings for Alpine/Linux containers
  for (const [name, content] of [['entrypoint.sh', ep], ['moduser.sh', mod], ['appbox-installed-callback', cb]]) {
    assert.ok(!content.includes('\r'), `appbox/${name} must use LF line endings`);
  }

  // Manifest aligns with package.json version and Appbox core contract
  assert.match(yml, new RegExp(`version:\\s*"${pkg.version.replace(/\./g, '\\.')}"`), 'appbox.yml version matches package.json');
  assert.match(yml, new RegExp(`tag:\\s*"${pkg.version.replace(/\./g, '\\.')}"`), 'appbox.yml tag matches package.json');
  assert.match(yml, /is_web_app:\s*true/);
  assert.match(yml, /expect_callback:\s*true/);
  assert.match(yml, /destination:\s*"\/data"/);
  assert.match(yml, /uid:\s*1000/);
  assert.match(yml, /key:\s*VIRTUAL_PORT\s*\n\s*value:\s*"7777"/);
  assert.match(yml, /key:\s*TRIBOON_TRUST_PROXY\s*\n\s*value:\s*"1"/);
  assert.match(yml, /USERNAME:/);
  assert.match(yml, /PASSWORD:/);
  assert.match(yml, /LOGIN_URL:/);

  // Dockerfile wraps matching GHCR release image and installs required Appbox scripts
  assert.ok(df.includes(`FROM ghcr.io/d1same/triboon:${pkg.version}`), 'Dockerfile pins current release image');
  assert.ok(df.includes('COPY appbox-installed-callback /usr/local/bin/appbox-installed-callback'));
  assert.ok(df.includes('COPY entrypoint.sh /entrypoint.sh'));
  assert.ok(df.includes('COPY moduser.sh /moduser.sh'));
  assert.ok(df.includes('EXPOSE 7777'));

  // Entrypoint runs as UID 1000:1000, provisions via /api/setup with env-based JSON, fails closed, and runs callback in background
  assert.ok(ep.includes('APP_USER="1000:1000"'));
  assert.ok(ep.includes('READY_URL="${READY_URL}" node -e'));
  assert.ok(ep.includes('/api/setup'));
  assert.ok(ep.includes('send_pending_callback &'));
  assert.ok(ep.includes('exec su-exec "${APP_USER}" "$@"'));

  // Icon is a valid 512x512 PNG
  assert.strictEqual(icon.slice(0, 8).toString('hex'), '89504e470d0a1a0a', 'icon.png has valid PNG signature');
  assert.strictEqual(icon.readUInt32BE(16), 512, 'icon.png width is 512px');
  assert.strictEqual(icon.readUInt32BE(20), 512, 'icon.png height is 512px');
});

test('appbox moduser.sh password reset updates admin scrypt hash, rotates sessionEpoch, and authenticates with special chars', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-appbox-moduser-'));
  try {
    const store = new Store(dir);
    const auth = new Auth(store);
    const created = auth.createUser({ name: 'admin', password: 'InitialPass!1', role: 'admin' });
    assert.ok(created && created.role === 'admin');
    const initLogin = auth.login('admin', 'InitialPass!1');
    const oldToken = initLogin.token;
    assert.ok(auth.verifyToken(oldToken), 'initial session token works before reset');
    store.flush();

    // Extract the inline Node script from appbox/moduser.sh and execute it with a complex password containing " ' \ $
    const mod = fs.readFileSync(path.join(appboxDir, 'moduser.sh'), 'utf8');
    const m = mod.match(/node -e '([\s\S]+?)'\n/);
    assert.ok(m, 'moduser.sh embeds Node password-reset script');
    const complexPass = 'P@ss"w\'rd\\$99!#';
    execFileSync(process.execPath, ['-e', m[1]], {
      env: { ...process.env, TRIBOON_DATA: dir, NEW_PASSWORD: complexPass },
      stdio: 'pipe',
    });

    // Reload Auth against updated users.json: old password & old token fail, new complex password succeeds
    const auth2 = new Auth(new Store(dir));
    assert.throws(() => auth2.login('admin', 'InitialPass!1'), /invalid credentials/i, 'old password rejected');
    const oldClaims = auth2.verifyToken(oldToken);
    const loggedIn = auth2.login('admin', complexPass);
    assert.ok(loggedIn && loggedIn.token && loggedIn.user.name === 'admin', 'new complex password authenticates cleanly');
    const newClaims = auth2.verifyToken(loggedIn.token);
    assert.ok(newClaims && oldClaims && newClaims.epoch > oldClaims.epoch, 'sessionEpoch incremented so old sessions are revoked');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
