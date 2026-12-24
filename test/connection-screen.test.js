'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');
const shared = require('../clients/shared/connection-screen.js');
const source = read('clients/shared/connection-screen.js');

const roku = read('clients/roku/components/MainScene.brs');
const rokuSub = (name) => {
  const m = roku.match(new RegExp(`^(?:sub|function) ${name}\\([\\s\\S]*?^end (?:sub|function)`, 'm'));
  assert.ok(m, `Roku ${name} is missing`);
  return m[0];
};

test('connection screen: every shipped copy is the shared file, and every package carries it', () => {
  for (const dir of ['clients/windows-px8/ui', 'clients/tizen', 'clients/webos']) {
    assert.equal(read(`${dir}/connection-screen.js`), source, `${dir}: run node scripts/sync-connection-screen.js`);
  }
  const html = read('web/index.html');
  const start = '<script id="connectionScreen">\n';
  const at = html.indexOf(start);
  const end = html.indexOf('</script><!-- /connectionScreen -->');
  assert.ok(at > 0 && end > at);
  assert.equal(html.slice(at + start.length, end), source, 'web/index.html: run node scripts/sync-connection-screen.js');
  for (const tv of ['tizen', 'webos']) {
    assert.match(read(`clients/${tv}/index.html`), /<script src="connection-screen\.js"><\/script>/);
    assert.match(read(`.github/workflows/${tv}.yml`), /connection-screen\.js/);
  }
  assert.match(read('clients/windows-px8/ui/connect.html'), /<script src="connection-screen\.js"><\/script>/);
});

test('connection screen: runs on Chromium 47 and never prints an address or a system error', () => {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.doesNotMatch(code, /=>|`|\b(?:let|const|async|await|class)\s|catch\s*\{|\?\.|\.\.\.[a-z]/, 'ES5 only');
  assert.doesNotMatch(code, /location\.(?:host|origin|href)|\.message|statusText/);
});

test('connection screen: only a missing network is "No connection", only 502-504 is "not ready yet"', () => {
  assert.equal(shared.classify(false, 0), 'none');
  assert.equal(shared.classify(true, 0), 'silent');
  for (const s of [404, 500, 520, 530]) assert.equal(shared.classify(true, s), 'silent');
  for (const s of [502, 503, 504]) for (const linked of [true, false]) assert.equal(shared.classify(linked, s), 'starting');
  for (const s of [0, 404, 500, 502, 530]) assert.equal(shared.serverIsAway(s), true);
  for (const s of [200, 204, 302, 401, 403, 429]) assert.equal(shared.serverIsAway(s), false, `${s} is not a dead server`);
});

test('connection screen: Android, Roku and Apple say the same words', () => {
  const xml = read('android/app/src/main/res/values/strings.xml');
  const android = (name) => xml.match(new RegExp(`<string name="${name}">([^<]*)</string>`))[1].replace(/\\'/g, '\'');
  const swift = read('clients/apple/Packages/TriboonCore/Sources/TriboonCore/ConnectionScreen.swift');
  const rokuText = rokuSub('drawConnection');
  for (const [kind, key] of [['none', 'none'], ['silent', 'no_answer'], ['starting', 'starting']]) {
    const [title, tv] = shared.words(kind, 'TV');
    const device = shared.words(kind, 'device')[1];
    assert.equal(android(`connection_${key}_title`), title);
    assert.equal(android(`connection_${key}_body`), device);
    if (kind !== 'starting') assert.equal(android(`connection_${key}_body_tv`), tv);
    assert.ok(rokuText.includes(`"${title}"`) && rokuText.includes(`"${tv}"`), `Roku ${kind}`);
    assert.ok(swift.includes(`return "${title}"`), `Apple ${kind} title`);
  }
  assert.ok(swift.includes('This \\(device) is connected, but Triboon isn’t answering. Check that your server is turned on.'));
  assert.ok(swift.includes('This \\(device) isn’t connected to a network. Check its Wi-Fi'));
  assert.ok(swift.includes(shared.words('starting', 'TV')[1]));
  assert.match(swift, /status <= 0 \|\| status == 404 \|\| status >= 500/);
  assert.match(swift, /\(502\.\.\.504\)\.contains\(status\)/);
});

test('connection screen: Roku keeps the sign-in when the server does not answer', () => {
  const me = rokuSub('handleMeResponse');
  assert.ok(me.indexOf('showConnection(res.status)') < me.indexOf('showView("login")'), 'an absent server is checked before signing in again');
  const away = rokuSub('serverIsAway');
  assert.match(away, /res\.status <= 0 or res\.status = 404 or res\.status >= 500/);
  for (const name of ['showConnection', 'drawConnection', 'askConnection', 'handleConnectionProbe', 'onConnectionTick']) {
    assert.doesNotMatch(rokuSub(name), /TriboonRegWrite|authToken = ""/, `${name} must not forget anything`);
    assert.doesNotMatch(rokuSub(name), /\.text = .*(?:serverUrl|res\.error)/, `${name} must not print the address`);
  }
  assert.match(rokuSub('askConnection'), /if m\.connectionAsking then return/, 'one question at a time');
  assert.match(rokuSub('drawConnection'), /GetLinkStatus\(\)/);
  assert.match(rokuSub('showView'), /name = "connect" or name = "connection" or name = "login"/, 'certification beacon');
  const verify = rokuSub('handleVerifyServer');
  assert.match(verify, /if sameServer and m\.authToken <> ""\s+fetchMe\(\)/);
  assert.match(verify, /else if m\.authToken <> ""[\s\S]*?TriboonRegWrite\("authToken", ""\)/, 'a sign-in never goes to another server');
});

test('connection screen: Roku shows a small notice while browsing and only after a second question failed', () => {
  assert.doesNotMatch(rokuSub('noteServerAnswer'), /netNote\.visible = true/);
  assert.match(rokuSub('handleNetProbe'), /netNote\.visible = true/);
  assert.match(rokuSub('netCameBack'), /loadTab\(m\.activeTab\)/, 'a page stuck on Loading is fetched again');
  assert.doesNotMatch(rokuSub('handleNetProbe'), /showView|showConnection/, 'the page is kept');
});

test('connection screen: Apple keeps the sign-in and the address until another server answered', () => {
  const state = read('clients/apple/Sources/tvOS/TVAppState.swift');
  const restore = state.slice(state.indexOf('func restoreSession()'), state.indexOf('func refreshHome()'));
  assert.ok(restore.indexOf('noteServerAway(error)') > 0);
  assert.ok(restore.indexOf('noteServerAway(error)') < restore.indexOf('needsProfilePick = true\n            }\n            isSessionReady = true'), 'the PIN fallback stays after it');
  const connect = state.slice(state.indexOf('func connect(to rawInput'), state.indexOf('func completeSignIn'));
  assert.ok(connect.indexOf('verifyServer()') < connect.indexOf('signOut()'), 'nothing is forgotten before the new server answered');
  assert.match(connect, /if !sameServer && token != nil \{ signOut\(\) \}/);
  assert.match(connect, /func beginChangingServer\(\) \{\s+sessionTask\?\.cancel\(\)\s+isChangingServer = true\s+\}/);

  const ios = read('clients/apple/Sources/iOS/TriboonIOSApp.swift');
  assert.match(ios, /onChangeServer: \{ session\.isChangingServer = true \}/);
  const iosConnect = ios.slice(ios.indexOf('func connect(to rawInput'), ios.indexOf('func reopenPage'));
  assert.ok(iosConnect.indexOf('verifyServer()') < iosConnect.indexOf('changeServer()'));
  const web = read('clients/apple/Sources/iOS/TriboonWebView.swift');
  assert.match(web, /navigationResponse\.isForMainFrame,[\s\S]*?serverIsAway\(status\)/, 'a proxy error page is never shown');
  assert.doesNotMatch(web, /pageFailed\([^)]*localizedDescription/);
});

test('connection screen: a page opened in the browser is covered, not signed out, and errors of the app itself keep their own message', () => {
  const html = read('web/index.html');
  assert.match(html, /TriboonConnection\.show\(/);
  assert.match(html, /id="netNote"/);
  for (const tv of ['tizen', 'webos']) {
    const js = read(`clients/${tv}/connect.js`);
    const body = js.slice(js.indexOf('function showConnectionScreen'));
    assert.match(body, /TriboonConnection\.show\(/);
    assert.doesNotMatch(body.slice(0, body.indexOf('\n  }')), /removeItem/, `${tv} keeps the saved server`);
  }
});
