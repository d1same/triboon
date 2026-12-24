'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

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
  const forget = verify.search(/if not sameServer and m\.authToken <> ""[\s\S]*?TriboonRegWrite\("authToken", ""\)/);
  assert.ok(forget > 0 && forget < verify.indexOf('m.connectFromConnection'), 'a sign-in never goes to another server, whichever screen opened the form');
  assert.match(verify, /if fromConnection and m\.authToken <> ""\s+fetchMe\(\)/);
  const answers = rokuSub('onApiResponse');
  assert.match(answers, /res\.status = 401 [^\n]*and not isServerCheckTag\(tag\)/, 'a 401 to a question without the sign-in keeps the sign-in');
  assert.match(answers, /if tag = [^\n]*tag = "me" or isServerCheckTag\(tag\) or [^\n]*\s+if not m\.pendingTasks\.DoesExist\(tag\) then return/, 'a cancelled question cannot change the screen');
  const tags = rokuSub('isServerCheckTag');
  for (const m of roku.matchAll(/apiRequest\("(\w+)", "GET", "\/api\/server"/g)) assert.ok(tags.includes(`"${m[1]}"`), `${m[1]} is missing from isServerCheckTag`);
});

test('connection screen: Roku shows a small notice while browsing and only after a second question failed', () => {
  assert.doesNotMatch(rokuSub('noteServerAnswer'), /netNote\.visible = true/);
  assert.match(rokuSub('handleNetProbe'), /netNote\.visible = true/);
  assert.match(rokuSub('noteServerAnswer'), /fromProxy = \(res\.status = 404 or res\.status >= 500\) and res\.isJson <> true/, 'a proxy page is not Triboon');
  assert.match(rokuSub('handleNetProbe'), /if not serverIsAway\(res\)\s+netCameBack\(\)/);
  assert.match(rokuSub('netCameBack'), /loadTab\(m\.activeTab\)/, 'a page stuck on Loading is fetched again');
  assert.doesNotMatch(rokuSub('handleNetProbe'), /showView|showConnection/, 'the page is kept');
});

test('connection screen: Apple keeps the sign-in and the address until another server answered', () => {
  const state = read('clients/apple/Sources/tvOS/TVAppState.swift');
  const restore = state.slice(state.indexOf('func restoreSession()'), state.indexOf('func refreshHome()'));
  assert.ok(restore.indexOf('noteServerAway(error)') > 0);
  assert.ok(restore.indexOf('noteServerAway(error)') < restore.indexOf('needsProfilePick = true\n            }\n            isSessionReady = true'), 'the PIN fallback stays after it');
  assert.ok(restore.lastIndexOf('connectionStatus = nil') > restore.indexOf('noteServerAway(error)'), 'an answer that is not a dead server takes the screen down');
  const connect = state.slice(state.indexOf('func connect(to rawInput'), state.indexOf('func completeSignIn'));
  assert.ok(connect.indexOf('verifyServer()') < connect.indexOf('signOut()'), 'nothing is forgotten before the new server answered');
  assert.match(connect, /if !sameServer && token != nil \{ signOut\(\) \}/);
  assert.match(connect, /func beginChangingServer\(\) \{\s+sessionTask\?\.cancel\(\)\s+isChangingServer = true\s+\}/);

  const ios = read('clients/apple/Sources/iOS/TriboonIOSApp.swift');
  assert.match(ios, /onChangeServer: \{ session\.isChangingServer = true \}/);
  const iosConnect = ios.slice(ios.indexOf('func connect(to rawInput'), ios.indexOf('func reopenPage'));
  assert.ok(iosConnect.indexOf('verifyServer()') < iosConnect.indexOf('forgetServer()'));
  for (const body of [connect, iosConnect]) {
    const check = body.indexOf('try Task.checkCancellation()');
    assert.ok(check > body.indexOf('verifyServer()') && check < body.search(/signOut\(\)|forgetServer\(\)/), 'Back during a check changes nothing');
  }
  assert.match(read('clients/apple/Packages/TriboonCore/Sources/TriboonCore/ConnectionScreen.swift'), /if connected && inFront \{ askNow\(\) \}/);
  assert.match(read('clients/apple/Packages/TriboonCore/Sources/TriboonCore/ConnectionScreen.swift'), /\.onAppear \{ inFront = scenePhase == \.active \}/, 'no questions before the app is in front');
  const web = read('clients/apple/Sources/iOS/TriboonWebView.swift');
  const watch = ios.slice(ios.indexOf('func watchPageLoad'), ios.indexOf('private func startPageLoad'));
  assert.doesNotMatch(watch, /pageStarted = false/, 'a page that began before the watch started still counts');
  assert.match(watch, /sleep\(nanoseconds: 15_000_000_000\)\s+guard !Task\.isCancelled, !pageStarted, !pageSettled else \{ return \}\s+webLoadStatus = 0/, 'the spinner always ends');
  assert.match(ios, /func pageOpened\(\) \{\s+pageSettled = true\s+isPageSlow = false/);
  assert.match(ios, /\.task\(id: session\.reloadToken\) \{ await session\.watchPageLoad\(origin: serverOrigin\) \}/, 'a silent network does not leave an empty screen');
  assert.match(web, /didFail navigation: WKNavigation![\s\S]*?pageFailed\(status: 0\)/, 'a page cut off halfway');
  assert.match(web, /navigationResponse\.isForMainFrame,[\s\S]*?serverIsAway\(status\)/, 'a proxy error page is never shown');
  assert.doesNotMatch(web, /pageFailed\([^)]*localizedDescription/);
});

test('connection screen: Apple TV shows a small notice while browsing and only after the server itself stayed silent', () => {
  const state = read('clients/apple/Sources/tvOS/TVAppState.swift');
  const note = state.slice(state.indexOf('private func noteReach'), state.indexOf('private func connectionIsBack'));
  assert.match(note, /guard missedRequests >= 2, reachTask == nil, isSessionReady, connectionStatus == nil else \{ return \}/);
  assert.ok(note.indexOf('TriboonConnection.probe(') < note.indexOf('isConnectionLost = true'), 'the server is asked first');
  assert.doesNotMatch(note, /connectionStatus = |signOut|isSessionReady = /, 'the page is kept');
  const app = read('clients/apple/Sources/tvOS/TriboonTVApp.swift');
  const line = app.slice(app.indexOf('else if appState.isConnectionLost'));
  assert.match(line, /Connection lost\. Trying again…/);
  assert.doesNotMatch(line, /Button|focusable/, 'the notice never takes the remote');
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

// Runs the shipped file against a small stand-in page and a hand-driven clock.
function screen(options = {}) {
  const timers = new Map();
  let nextId = 1;
  const element = () => ({ textContent: '', className: '', listeners: {}, style: {}, setAttribute() {}, appendChild() {}, insertBefore() {}, removeChild() {}, focus() {}, addEventListener(name, fn) { this.listeners[name] = fn; } });
  const doc = { hidden: false, listeners: {}, body: element(), addEventListener(n, fn) { this.listeners[n] = fn; }, removeEventListener(n) { delete this.listeners[n]; } };
  doc.querySelector = (q) => (q === 'style' ? options.pageStyle || null : null);
  let when;
  doc.createElement = () => {
    const box = element();
    const parts = {};
    let buttons;
    box.querySelector = (q) => (parts[q] = parts[q] || element());
    box.querySelectorAll = () => (buttons = buttons || (box.innerHTML.match(/<button/g) || []).map(() => ({ ...element(), parentNode: element() })));
    when = box.querySelector('.tbcWhen');
    doc.box = box;
    return box;
  };
  const window = { document: doc, navigator: { onLine: true }, listeners: {}, addEventListener(n, fn) { this.listeners[n] = fn; }, removeEventListener(n) { delete this.listeners[n]; } };
  const start = (repeat) => (fn, ms) => { timers.set(nextId, { fn, ms, left: ms, repeat }); return nextId++; };
  const clear = (id) => timers.delete(id);
  vm.runInNewContext(source, { window, setInterval: start(true), setTimeout: start(false), clearInterval: clear, clearTimeout: clear });
  const asked = [];
  const opened = [];
  const shown = window.TriboonConnection.show({ status: 0, device: 'TV', onChange() {}, probe: (done, pressed) => asked.push({ done, pressed }), onAnswered: (_me, status) => opened.push(status), ...options });
  return {
    doc, window, asked, opened, shown, when: () => when.textContent, buttons: () => doc.box.querySelectorAll('button'), css: () => doc.box.innerHTML,
    key(k) { doc.listeners.keydown({ key: k, preventDefault() {}, stopImmediatePropagation() {} }); },
    pass(seconds) {
      for (let s = 0; s < seconds; s++) {
        for (const [id, x] of [...timers]) {
          if (!timers.has(id)) continue;
          x.left -= 1000;
          if (x.left > 0) continue;
          if (x.repeat) x.left = x.ms; else timers.delete(id);
          x.fn();
        }
      }
    },
  };
}

test('connection screen: carries the page nonce, or the packaged Windows app drops its styles', () => {
  assert.match(screen({ pageStyle: { nonce: 'n0nce' } }).css(), /^<style nonce="n0nce">#tbConn/);
  assert.match(screen({ pageStyle: { nonce: '' } }).css(), /^<style>#tbConn/);
  assert.match(screen().css(), /^<style>#tbConn/);
  assert.match(read('clients/windows-px8/ui/connect.html'), /<style>/, 'the packager puts the nonce on this element');
});

test('connection screen: asks by itself every ten seconds, one question at a time', () => {
  const s = screen();
  s.pass(9);
  assert.equal(s.asked.length, 0);
  assert.equal(s.when(), 'Trying again in 1s');
  s.pass(1);
  assert.equal(s.asked.length, 1);
  assert.equal(s.asked[0].pressed, false);
  s.key('Enter');
  s.window.listeners.online();
  s.pass(60);
  assert.equal(s.asked.length, 1, 'nothing else is asked while an answer is due');
  s.asked[0].done(502);
  assert.equal(s.doc.box.querySelector('h1').textContent, 'Your server isn’t ready yet');
  s.key('Enter');
  assert.equal(s.asked.length, 2);
  assert.equal(s.asked[1].pressed, true);
});

test('connection screen: a hidden app asks nothing and asks at once when it returns', () => {
  const s = screen();
  s.doc.hidden = true;
  s.pass(120);
  s.window.listeners.online();
  assert.equal(s.asked.length, 0);
  s.doc.hidden = false;
  s.doc.listeners.visibilitychange();
  assert.equal(s.asked.length, 1);
});

test('connection screen: hands over the answer, and keeps trying when the page never opens', () => {
  const s = screen();
  s.key('Enter');
  s.asked[0].done(200);
  assert.deepEqual(s.opened, [200]);
  assert.equal(s.when(), 'Opening Triboon…');
  s.pass(25);
  assert.equal(s.when(), 'Trying again in 10s');
  s.pass(10);
  s.asked[1].done(403);
  assert.deepEqual(s.opened, [200, 403]);
});

test('connection screen: an answer after the screen closed does nothing', () => {
  const s = screen();
  s.key('Enter');
  s.shown.close();
  s.asked[0].done(200);
  s.pass(60);
  assert.deepEqual(s.opened, []);
  assert.equal(s.asked.length, 1);
  assert.deepEqual([Object.keys(s.doc.listeners), Object.keys(s.window.listeners)], [[], []]);
});

test('connection screen: the remote moves a highlight that old TVs can draw', () => {
  const s = screen();
  const on = () => s.buttons().map((b) => / on\b/.test(b.className));
  assert.deepEqual(on(), [true, false]);
  s.key('ArrowRight');
  assert.deepEqual(on(), [false, true]);
  s.key('ArrowLeft');
  assert.deepEqual(on(), [true, false]);
  assert.match(s.css(), /#tbConn button\.on\{box-shadow/);
  assert.doesNotMatch(s.css(), /,[^{},]*:focus-visible|:focus-visible[^{]*,/, 'an unknown selector drops the whole list');
});

test('connection screen: a refusal does not reload the page every ten seconds', () => {
  const html = read('web/index.html');
  const probe = html.match(/probe: \((done, pressed)\) => (TriboonConnection\.ask\('', 8000, .*\)),\n/);
  assert.ok(probe);
  const run = (status, pressed) => {
    let out;
    const TriboonConnection = { ask: (_o, _ms, cb) => cb(status), serverIsAway: shared.serverIsAway };
    new Function('TriboonConnection', 'done', 'pressed', probe[2])(TriboonConnection, (s) => { out = s; }, pressed);
    return shared.serverIsAway(out);
  };
  for (const s of [401, 403, 429]) assert.deepEqual([run(s, false), run(s, true)], [true, false], `${s}`);
  for (const pressed of [false, true]) assert.deepEqual([run(200, pressed), run(0, pressed), run(502, pressed)], [false, true, true]);
});

test('connection screen: Windows does not open an address the user has left', () => {
  const rust = read('clients/windows-px8/src-tauri/src/main.rs');
  const connect = rust.slice(rust.indexOf('async fn connect('), rust.indexOf('fn cancel_connect('));
  const at = ['state.begin_connect()', 'validate_server_reachable(', '!state.is_current_connect(attempt)', 'persist_server(', '.navigate('].map((s) => connect.indexOf(s));
  assert.ok(at.every((x, i) => x > 0 && (!i || x > at[i - 1])), at.join());
  const page = read('clients/windows-px8/ui/connect.html');
  assert.match(page, /onChange: \(screen\) => \{\s+screen\.close\(\);\s+cancelConnect\(\);/);
  assert.match(page, /if \(mine !== attempt\) return;/);
  assert.match(page, /\.then\(\(\) => done\(200\)/, 'a page that never opens must not end the retries');
  assert.match(read('clients/windows-px8/src-tauri/capabilities/connect.json'), /"allow-cancel-connect"/);
  for (const other of ['catalog', 'player']) assert.doesNotMatch(read(`clients/windows-px8/src-tauri/capabilities/${other}.json`), /cancel-connect/);
});

test('connection screen: Android leaves a running video alone', () => {
  const java = read('android/app/src/main/java/app/triboon/tv/MainActivity.java');
  assert.match(java, /boolean connectionScreenInFront\(\) \{\s+return connectionScreenVisible\(\) && !nativePlayerOpen\(\);/);
  assert.match(java, /if \(connectionScreenInFront\(\)\) \{\s+if \(code == KeyEvent\.KEYCODE_BACK\)/);
  assert.match(java, /if \(connectionScreenInFront\(\)\) \{\s+finish\(\);/);
  const view = read('android/app/src/main/java/app/triboon/tv/ConnectionScreen.java');
  assert.match(view, /private void retryNow\(\) \{\s+if \(!trying\) host\.retryConnection\(\);/);
});
