'use strict';
// Jellyfin app door: off by default, same Triboon password, empty shelf, no usenet.

process.env.TRIBOON_POSTER_STUB = '1';
const { test } = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { httpJson, bootServer, setupAdmin } = require('./helpers');
const { JELLYFIN_ROUTES, JELLYFIN_MAX_RANK, bindJellyfin, normalizeJellyfinPath, jellyfinCors, jellyfinToken, clientAddress, mediaStreamsFromProbe, tmdbSort, genreIdsFromNames, resumeClockPlaylist, fullTimelinePlaylist, playlistClockShift, rememberResumeOrigin, progressSeconds, resumeFracFor, traktResumeSeconds, loadingCardPng, loadingHoldPlaylist, pictureAfterLoadingCard } = require('../server/jellyfin-api');
const { LibraryDb } = require('../server/library-db');

let srv, admin;

function httpSend(port, method, p, { body, headers } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: headers || {} }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = raw ? JSON.parse(raw) : null; } catch { /* text or empty */ }
        resolve({ status: res.statusCode, json, raw, headers: res.headers });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

function openJfSocket(port, p) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let ws;
    const timer = setTimeout(() => finish(reject, new Error('timeout')), 4000);
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    ws = new WebSocket(`ws://127.0.0.1:${port}${p}`);
    ws.addEventListener('message', (ev) => finish(resolve, { ws, first: String(ev.data) }));
    ws.addEventListener('error', () => {});
    ws.addEventListener('close', () => finish(reject, new Error('closed')));
  });
}

test('jellyfin sort uses the first key, so release date is not treated as a name sort', () => {
  assert.strictEqual(tmdbSort('movie', { sortBy: 'PremiereDate,SortName', asc: false }), 'primary_release_date.desc');
  assert.strictEqual(tmdbSort('series', { sortBy: 'DateCreated,SortName', asc: false }), 'first_air_date.desc');
  assert.strictEqual(tmdbSort('movie', { sortBy: 'SortName', asc: true }), 'original_title.asc');
  assert.deepStrictEqual(genreIdsFromNames(['Action'], 'series'), [10759]);
  assert.deepStrictEqual(genreIdsFromNames(['Action'], 'movie'), [28]);
});

test('jellyfin resume clock reaches the saved minute before the picture', () => {
  const raw = '#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:2.000,\nseg00000.m4s\n';
  assert.strictEqual(resumeClockPlaylist(raw, 0), raw);
  const out = resumeClockPlaylist(raw, 5);
  let clock = 0;
  let pictureAt = -1;
  const lines = out.split(/\n/);
  for (let i = 0; i < lines.length; i++) {
    const row = lines[i].match(/^#EXTINF:([0-9.]+),/);
    if (!row) continue;
    if (String(lines[i + 1] || '').startsWith('seg')) { pictureAt = clock; break; }
    clock += Number(row[1]);
  }
  assert.ok(pictureAt >= 0 && pictureAt < 5 && pictureAt + 2 > 5, 'the saved minute sits inside the picture, not on the cut');
  assert.match(out, /#EXT-X-DISCONTINUITY/);
  assert.match(out, /seg00000\.m4s/);
  assert.doesNotMatch(out, /EXT-X-GAP|EXT-X-SKIP/);
  const early = resumeClockPlaylist('', 4);
  const earlyDurs = [...early.matchAll(/#EXTINF:([0-9.]+),/g)].map((row) => Number(row[1]));
  assert.ok(Math.abs(earlyDurs.reduce((sum, n) => sum + n, 0) - 4) < 0.02, 'the clock is ready before the first picture piece');
  assert.doesNotMatch(early, /EXT-X-GAP|EXT-X-SKIP|DISCONTINUITY/);
  const long = ['#EXTM3U', '#EXT-X-MAP:URI="init.mp4"'];
  for (let i = 0; i < 5; i++) long.push('#EXTINF:2.000,', `seg${String(i).padStart(5, '0')}.m4s`);
  const held = resumeClockPlaylist(long.join('\n'), 4004);
  let heldClock = 0;
  let heldPicture = -1;
  const heldLines = held.split(/\n/);
  for (let i = 0; i < heldLines.length; i++) {
    const row = heldLines[i].match(/^#EXTINF:([0-9.]+),/);
    if (!row) continue;
    if (String(heldLines[i + 1] || '').startsWith('seg')) { heldPicture = heldClock; break; }
    heldClock += Number(row[1]);
  }
  assert.ok(heldPicture > 0 && heldPicture <= 4002 && 4004 - heldPicture >= 0.5, 'a one-hour resume starts after the loading card');
  assert.ok(Math.abs((4004 - heldPicture) % 2) < 0.02 || Math.abs(((4004 - heldPicture) % 2) - 2) < 0.02, 'pad pieces stay a whole 2 seconds');
  const uneven = [
    '#EXTM3U', '#EXT-X-MAP:URI="init.mp4"',
    '#EXTINF:1.335,', 'seg00000.m4s',
    '#EXTINF:2.669,', 'seg00001.m4s',
    '#EXTINF:2.002,', 'seg00002.m4s',
  ].join('\n');
  const unevenOut = resumeClockPlaylist(uneven, 4004);
  let unevenClock = 0;
  let unevenPicture = -1;
  const unevenLines = unevenOut.split(/\n/);
  const unevenDurs = [];
  for (let i = 0; i < unevenLines.length; i++) {
    const row = unevenLines[i].match(/^#EXTINF:([0-9.]+),/);
    if (!row) continue;
    const dur = Number(row[1]);
    if (String(unevenLines[i + 1] || '').startsWith('seg')) {
      if (unevenPicture < 0) unevenPicture = unevenClock;
      unevenDurs.push(dur);
    }
    unevenClock += dur;
  }
  const into = 4004 - unevenPicture;
  let at = 0;
  let gap = -1;
  for (const dur of unevenDurs) {
    if (into >= at && into <= at + dur) {
      gap = Math.min(into - at, at + dur - into);
      break;
    }
    at += dur;
  }
  assert.ok(gap >= 0.35, 'the saved minute sits in the middle of a piece, not on a cut');
  rememberResumeOrigin('user-1', 'm550', 2400);
  assert.strictEqual(progressSeconds('user-1', 'm550', 10), 2410, 'a clock that still starts at zero keeps the saved minute');
  assert.strictEqual(progressSeconds('user-1', 'm550', 2410), 2410, 'a clock that already includes the saved minute is not added twice');
  rememberResumeOrigin('user-1', 'm550', 0);
  assert.strictEqual(progressSeconds('user-1', 'm550', 10), 10, 'play from the start stays on the player clock');
});

test('jellyfin seek bar is the whole movie, and a drag is a later piece not a skip', () => {
  const raw = '#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:2.000,\nseg00000.m4s\n#EXTINF:2.000,\nseg00001.m4s\n';
  assert.strictEqual(fullTimelinePlaylist(raw, 0), raw, 'an unknown runtime must not invent a short ending');
  const out = fullTimelinePlaylist(raw, 10, 2);
  const durs = [...out.matchAll(/#EXTINF:([0-9.]+),/g)].map((row) => Number(row[1]));
  const sum = durs.reduce((total, n) => total + n, 0);
  assert.ok(Math.abs(sum - 10) < 0.05, 'the bar adds up to the real runtime, not just the pieces made so far');
  assert.match(out, /seg00004\.m4s/);
  assert.match(out, /#EXT-X-ENDLIST/);
  assert.match(out, /seg00000\.m4s/);
  assert.doesNotMatch(out, /EXT-X-GAP|EXT-X-SKIP/);
  const resumed = fullTimelinePlaylist(resumeClockPlaylist(raw, 4), 10, 2);
  const resumedSum = [...resumed.matchAll(/#EXTINF:([0-9.]+),/g)].map((row) => Number(row[1])).reduce((total, n) => total + n, 0);
  assert.ok(Math.abs(resumedSum - 10) < 0.05, 'resume still fills the clock and the bar stays the whole movie');
  assert.match(resumed, /#EXT-X-DISCONTINUITY/);
  assert.match(resumed, /pad\.m4s/);
  assert.doesNotMatch(resumed, /EXT-X-GAP|EXT-X-SKIP/);
  const server = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
  const api = fs.readFileSync(path.join(__dirname, '..', 'server', 'jellyfin-api.js'), 'utf8');
  assert.match(server, /if \(jellyfinPlaylist && sess\.timeline\) \{\s*raw = sess\.timeline;/,
    'a later short encode list must not shrink the bar');
  assert.match(server, /if \(jellyfinPlaylist && \(sess\.duration \|\| knownDur\) >= 1 && \/seg\\d\+\\.m4s\/\.test\(raw\)\) raw = fullTimelinePlaylist\(raw, sess\.duration \|\| knownDur, 2\);/,
    'only the Jellyfin list is stretched to the runtime; iOS keeps its rolling window');
  assert.match(server, /index > Math\.max\(highest, encodeAt\) \+ 40/,
    'a drag past the loaded minute restarts there; normal look-ahead must not skip');
  assert.match(api, /&dur=\$\{dur\}/,
    'play tells the phone the real runtime');
});

test('jellyfin resume warms the saved minute, same as Continue Watching', () => {
  assert.strictEqual(resumeFracFor(0, 120), 0, 'play from the start still warms the opening');
  const frac = resumeFracFor(600, 100);
  assert.ok(Math.abs(frac - 0.1) < 0.001, 'ten minutes into a 100 minute movie warms that spot');
  assert.ok(resumeFracFor(50 * 60, 40) === 0, 'a start past the runtime does not invent a fraction');
  assert.strictEqual(traktResumeSeconds({ position: 0, traktPct: 40 }, 100), 2400, 'a Trakt 40 percent of a 100 minute movie is minute 40');
  assert.strictEqual(traktResumeSeconds({ position: 120, traktPct: 40 }, 100), 0, 'a real pause stays on the ticks the TV already sends');
  assert.strictEqual(traktResumeSeconds({ position: 0, traktPct: 40, watched: true }, 100), 0, 'a finished movie does not jump back in');
  const play = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
  assert.match(play, /resumeFrac: Math\.max\(0, Math\.min\(0\.98, Number\(body\.resumeFrac\) \|\| 0\)\)/,
    'a Jellyfin resume uses the same warm window as the Triboon app');
});

test('jellyfin shows a Loading card instead of a frozen picture', () => {
  const png = loadingCardPng();
  assert.strictEqual(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.strictEqual(png.readUInt32BE(16), 1280);
  assert.strictEqual(png.readUInt32BE(20), 720);
  const first = loadingHoldPlaylist(2);
  const next = loadingHoldPlaylist(4);
  assert.strictEqual((first.match(/pad\.m4s/g) || []).length, 2);
  assert.strictEqual((next.match(/pad\.m4s/g) || []).length, 4, 'a later list is longer so the phone keeps the card');
  assert.doesNotMatch(first, /seg\d+/);
  const server = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
  assert.match(server, /loadingCardPng\(\)/);
  assert.doesNotMatch(server, /color=c=black:s=1280x720/);
  assert.match(server, /sessionStart < 1 && !sess\.loadHold && realPieces > 0 && await ensureResumePad\(\)/,
    'Android TV still gets the Loading card when the movie pieces are already named');
  const picture = '#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:2.000,\nseg00000.m4s\n#EXT-X-ENDLIST\n';
  const joined = pictureAfterLoadingCard(2, picture);
  assert.ok(joined.indexOf('pad.m4s') >= 0 && joined.indexOf('pad.m4s') < joined.indexOf('seg00000.m4s'), 'the card stays piece 0 when the movie arrives');
  assert.match(joined, /#EXT-X-DISCONTINUITY/);
  assert.match(joined, /#EXT-X-MAP:URI="init\.mp4"/);
  assert.strictEqual(pictureAfterLoadingCard(0, picture), picture);
});

test('jellyfin door stays shut until an admin opens it', async () => {
  srv = await bootServer();
  admin = await setupAdmin(srv.port);
  const before = await httpJson(srv.port, 'GET', '/api/settings', null, admin);
  assert.strictEqual(before.json.jellyfinApps, false, 'the switch defaults off');

  const hidden = await httpSend(srv.port, 'GET', '/System/Info/Public');
  assert.strictEqual(hidden.status, 404);
  assert.strictEqual(hidden.json.error, 'not found');
  const hiddenLogin = await httpSend(srv.port, 'POST', '/Users/AuthenticateByName', {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ Username: 'owner', Pw: 'hunter22' }),
  });
  assert.strictEqual(hiddenLogin.status, 404, 'a shut door does not check the password');

  const home = await httpSend(srv.port, 'GET', '/');
  assert.strictEqual(home.status, 200);
  assert.match(home.raw, /<html/i, 'the Triboon page still loads');
  const meOff = await httpJson(srv.port, 'GET', '/api/me', null, admin);
  assert.strictEqual(meOff.status, 200, 'the normal app login still works while the door is shut');
  assert.strictEqual(srv.mounts.size, 0);
});

test('jellyfin play link does not send a phone to itself or the docker bridge', () => {
  const loop = clientAddress({ req: { headers: { host: '127.0.0.1:7777' } } });
  let lan = '';
  for (const list of Object.values(os.networkInterfaces())) {
    for (const addr of list || []) {
      if ((addr.family === 'IPv4' || addr.family === 4) && !addr.internal && /^(10\.|192\.168\.)/.test(addr.address)) lan = addr.address;
    }
  }
  if (lan) {
    assert.match(loop, /^http:\/\/(10\.|192\.168\.)\d+\.\d+\.\d+:7777$/);
    assert.doesNotMatch(loop, /127\.0\.0\.1/);
  } else {
    assert.strictEqual(loop, 'http://127.0.0.1:7777');
  }
  assert.strictEqual(
    clientAddress({ req: { headers: { host: '172.17.0.2:7777', 'x-forwarded-host': '192.168.1.51:7777' } } }),
    'http://192.168.1.51:7777',
    'a Docker bridge must keep the LAN IP the phone already opened'
  );
  assert.strictEqual(
    clientAddress({ req: { headers: { host: '127.0.0.1:7777', 'x-forwarded-proto': 'https', 'x-forwarded-host': 'media.example' } } }),
    'https://media.example'
  );
});

test('jellyfin sign-in returns an empty shelf and refuses a stranger', async () => {
  const opened = await httpJson(srv.port, 'POST', '/api/settings', { jellyfinApps: true }, admin);
  assert.strictEqual(opened.status, 200);
  const openedGet = await httpJson(srv.port, 'GET', '/api/settings', null, admin);
  assert.strictEqual(openedGet.json.jellyfinApps, true);

  const info = await httpSend(srv.port, 'GET', '/System/Info/Public');
  assert.strictEqual(info.status, 200);
  const realPing = await httpSend(srv.port, 'GET', '/System/Ping');
  assert.strictEqual(realPing.status, 200);
  assert.match(realPing.headers['content-type'], /application\/json/);
  assert.strictEqual(realPing.json, 'Jellyfin Server', 'real HTTP /System/Ping must be JSON-encoded string');
  assert.strictEqual(info.json.ServerName, 'Triboon');
  assert.strictEqual(info.json.Version, '10.11.11');
  assert.strictEqual(info.json.ProductName, 'Jellyfin Server');
  assert.match(info.json.LocalAddress, /^http:\/\/(127\.0\.0\.1|(10|192\.168)\.\d+\.\d+\.\d+):\d+$/, 'a loopback door advertises a phone-reachable address when this machine has one');
  const behind = await httpSend(srv.port, 'GET', '/System/Info/Public', {
    headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'media.example' },
  });
  assert.strictEqual(behind.status, 200);
  assert.strictEqual(behind.json.LocalAddress, 'https://media.example');
  const house = await httpSend(srv.port, 'GET', '/System/Info/Public', {
    headers: { host: '192.168.1.50:7777', 'x-forwarded-proto': 'https', 'x-forwarded-host': 'media.example' },
  });
  assert.strictEqual(house.json.LocalAddress, 'http://192.168.1.50:7777', 'a phone on the house IP keeps pictures and movies on that IP');
  assert.strictEqual(behind.json.Version, '10.11.11');
  assert.strictEqual(info.json.StartupWizardCompleted, true);
  assert.strictEqual(info.json.providers, undefined);
  assert.doesNotMatch(JSON.stringify(info.json), /hunter22|tmdb|apikey|salt/i);

  const bad = await httpSend(srv.port, 'POST', '/Users/AuthenticateByName', {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ Username: 'owner', Pw: 'nope' }),
  });
  assert.strictEqual(bad.status, 401);
  // Audit S2-11 (B03-01): a huge sign-in name is refused before any throttle key is built.
  const huge = await httpSend(srv.port, 'POST', '/Users/AuthenticateByName', {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ Username: 'x'.repeat(100000), Pw: 'nope' }),
  });
  assert.strictEqual(huge.status, 400, 'an over-long Jellyfin sign-in name is refused');
  assert.strictEqual(huge.json.error, 'invalid credentials');

  const anon = await httpSend(srv.port, 'GET', '/Users/Me');
  assert.strictEqual(anon.status, 401);

  const login = await httpSend(srv.port, 'POST', '/Users/AuthenticateByName', {
    headers: { 'content-type': 'application/json', authorization: 'MediaBrowser Client="Test", Device="PC", DeviceId="pc1", Version="1"' },
    body: JSON.stringify({ Username: 'owner', Pw: 'hunter22' }),
  });
  assert.strictEqual(login.status, 200);
  assert.ok(login.json.AccessToken);
  // TV and Android phone reject sign-in if these are missing.
  // iPhone and Apple TV require the two provider ids. Roku reads this same card.
  assert.strictEqual(login.json.User.Policy.SyncPlayAccess, 'None');
  assert.strictEqual(login.json.User.Policy.EnableUserPreferenceAccess, true);
  assert.strictEqual(login.json.User.Policy.AuthenticationProviderId, '');
  assert.strictEqual(login.json.User.Policy.PasswordResetProviderId, '');
  assert.deepStrictEqual(login.json.User.Configuration.GroupedFolders, []);
  assert.strictEqual(login.json.User.Name, 'owner');
  assert.match(login.json.User.Id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  // Android TV 0.20+ (Jellyfin Kotlin SDK) strictly requires these SessionInfoDto fields.
  for (const field of ['PlayableMediaTypes', 'LastActivityDate', 'LastPlaybackCheckIn', 'SupportsMediaControl', 'SupportsRemoteControl', 'HasCustomDeviceName', 'SupportedCommands']) {
    assert.ok(Object.prototype.hasOwnProperty.call(login.json.SessionInfo, field), `SessionInfo must include ${field}`);
  }
  assert.doesNotMatch(JSON.stringify(login.json), /salt|hash|hunter22/);
  const token = login.json.AccessToken;
  const authz = `MediaBrowser Client="Test", Device="PC", DeviceId="pc1", Version="1", Token="${token}"`;

  const me = await httpSend(srv.port, 'GET', '/Users/Me', { headers: { authorization: authz } });
  assert.strictEqual(me.status, 200);

  const qcOn = await httpSend(srv.port, 'GET', '/QuickConnect/Enabled');
  assert.strictEqual(qcOn.status, 200);
  assert.strictEqual(qcOn.json, true, 'Jellyfin OpenAPI /QuickConnect/Enabled returns bare JSON boolean true');
  const started = await httpSend(srv.port, 'POST', '/QuickConnect/Initiate', {
    headers: {
      'content-type': 'application/json',
      authorization: 'MediaBrowser Client="Jellyfin Android TV", Device="onn", DeviceId="tv1", Version="0.19.10"',
    },
    body: '{}',
  });
  assert.strictEqual(started.status, 200);
  assert.match(started.json.Code, /^\d{6}$/);
  assert.ok(started.json.Secret);
  assert.strictEqual(started.json.DeviceId, 'tv1', 'the TV app drops the code if DeviceId is missing');
  assert.strictEqual(started.json.DeviceName, 'onn');
  assert.strictEqual(started.json.AppName, 'Jellyfin Android TV');
  assert.strictEqual(started.json.AppVersion, '0.19.10');
  const pending = await httpSend(srv.port, 'GET', `/QuickConnect/Connect?Secret=${started.json.Secret}`);
  assert.strictEqual(pending.status, 200, 'Jellyfin OpenAPI /QuickConnect/Connect returns 200 Authenticated:false while pending');
  assert.strictEqual(pending.json.Authenticated, false);
  assert.strictEqual(pending.json.Code, started.json.Code);
  const approved = await httpSend(srv.port, 'POST', '/QuickConnect/Authorize', {
    headers: { 'content-type': 'application/json', 'x-emby-token': token },
    body: JSON.stringify({ Code: started.json.Code }),
  });
  assert.strictEqual(approved.status, 200);
  assert.strictEqual(approved.json, true, 'Jellyfin OpenAPI /QuickConnect/Authorize returns bare JSON boolean true');
  const done = await httpSend(srv.port, 'GET', `/QuickConnect/Connect?Secret=${started.json.Secret}`);
  assert.strictEqual(done.status, 200);
  assert.strictEqual(done.json.Authenticated, true);
  assert.strictEqual(done.json.User.Name, 'owner');
  assert.ok(done.json.AccessToken);
  assert.doesNotMatch(JSON.stringify(done.json), /salt|hash|hunter22/);
  const spent = await httpSend(srv.port, 'GET', `/QuickConnect/Connect?Secret=${started.json.Secret}`);
  assert.strictEqual(spent.status, 404, 'the code works once and returns 404 once spent');
  const startedAgain = await httpSend(srv.port, 'POST', '/QuickConnect/Initiate', {
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  const viaTriboon = await httpJson(srv.port, 'POST', `/api/quickconnect/${startedAgain.json.Code}/approve`, {}, admin);
  assert.strictEqual(viaTriboon.status, 200);
  const viaConnect = await httpSend(srv.port, 'GET', `/QuickConnect/Connect?Secret=${startedAgain.json.Secret}`);
  assert.strictEqual(viaConnect.status, 200);
  assert.strictEqual(viaConnect.json.User.Name, 'owner');
  assert.strictEqual(me.json.Id, login.json.User.Id);
  assert.strictEqual(me.json.Policy.EnableLiveTvAccess, false, 'live TV stays on the Triboon app');

  const headerToken = await httpSend(srv.port, 'GET', '/Users/Me', { headers: { 'x-emby-token': token } });
  assert.strictEqual(headerToken.status, 200);

  const speed = await httpSend(srv.port, 'GET', '/Playback/BitrateTest?Size=500000', { headers: { authorization: authz } });
  assert.strictEqual(speed.status, 200, 'the phone speed check must answer or the app closes');
  assert.strictEqual(speed.raw.length, 500000);
  const prefs = await httpSend(srv.port, 'GET', '/DisplayPreferences/usersettings', { headers: { authorization: authz } });
  assert.strictEqual(prefs.status, 200);
  assert.strictEqual(prefs.json.RememberSorting, true, 'the phone player needs sort settings or play dies');
  assert.strictEqual(prefs.json.ScrollDirection, 'Vertical');
  assert.strictEqual(prefs.json.ShowSidebar, false);
  const livePrefs = await httpSend(srv.port, 'GET', '/DisplayPreferences/livetv', { headers: { authorization: authz } });
  assert.strictEqual(livePrefs.status, 200, 'Android TV asks for livetv prefs on open');
  assert.strictEqual(livePrefs.json.Id, 'livetv');
  const caps = await httpSend(srv.port, 'POST', '/Sessions/Capabilities?playableMediaTypes=Video', { headers: { authorization: authz } });
  assert.strictEqual(caps.status, 204, 'Android TV posts session capabilities without /Full');
  const segments = await httpSend(srv.port, 'GET', `/MediaSegments/${me.json.Id}`, { headers: { authorization: authz } });
  assert.strictEqual(segments.status, 200, 'a missing skip-intro list closes the phone');
  assert.deepStrictEqual(segments.json, { Items: [], TotalRecordCount: 0, StartIndex: 0 });
  const stopEncode = await httpSend(srv.port, 'DELETE', '/Videos/ActiveEncodings', { headers: { authorization: authz } });
  assert.strictEqual(stopEncode.status, 204, 'stopping a previous play must not be a missing page');

  const views = await httpSend(srv.port, 'GET', `/Users/${me.json.Id}/Views`, { headers: { authorization: authz } });
  assert.strictEqual(views.status, 200);
  assert.deepStrictEqual(views.json.Items.map((row) => row.Name), ['Movies', 'Shows']);
  const views32 = await httpSend(srv.port, 'GET', `/Users/${me.json.Id.replace(/-/g, '')}/Views`, { headers: { authorization: authz } });
  assert.strictEqual(views32.status, 200, '32-hex unhyphenated user GUID works on /Users/:id/Views');
  const found = await httpSend(srv.port, 'GET', '/Search/Hints?searchTerm=batman&Limit=5', { headers: { authorization: authz } });
  assert.strictEqual(found.status, 200, 'the Jellyfin search box needs a hints page');
  assert.ok(Array.isArray(found.json.SearchHints));
  const typed = await httpSend(srv.port, 'GET', `/Users/${me.json.Id}/Items?SearchTerm=batman&IncludeItemTypes=Movie,Series&Recursive=true&Limit=5`, { headers: { authorization: authz } });
  assert.strictEqual(typed.status, 200);
  assert.ok(Array.isArray(typed.json.Items));
  const moviesFolder = views.json.Items.find((row) => row.Name === 'Movies');
  assert.match(moviesFolder.Id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.strictEqual(moviesFolder.UserData.Key, 'viewmovies');
  assert.strictEqual(moviesFolder.UserData.ItemId, moviesFolder.Id);
  assert.strictEqual(moviesFolder.UserData.Played, false);
  assert.ok(moviesFolder.ImageTags.Primary, 'Movies has a cover the home row can show');
  assert.ok(moviesFolder.ImageTags.Thumb, 'Movies has a wide cover too');
  const moviesCover = await httpSend(srv.port, 'GET', `/Items/${moviesFolder.Id}/Images/Primary`);
  assert.strictEqual(moviesCover.status, 200, 'the Movies home card uses its own cover');
  assert.match(moviesCover.headers['content-type'], /jpeg/, 'a JPEG named .png must not be labeled png or the TV dies');
  assert.match(moviesCover.raw, /JFIF/);
  const showsFolder = views.json.Items.find((row) => row.Name === 'Shows');
  const showsCover = await httpSend(srv.port, 'GET', `/Items/${showsFolder.Id}/Images/Primary`);
  assert.strictEqual(showsCover.status, 200, 'the Shows home card uses its own cover');
  assert.match(showsCover.headers['content-type'], /jpeg/);
  const movieByCard = await httpSend(srv.port, 'GET', `/Users/${me.json.Id}/Items/${moviesFolder.Id}`, { headers: { authorization: authz } });
  assert.strictEqual(movieByCard.status, 200);
  assert.strictEqual(movieByCard.json.Name, 'Movies');
  const homeLibraries = await httpSend(srv.port, 'GET', '/UserViews', { headers: { authorization: authz } });
  assert.strictEqual(homeLibraries.status, 200);
  assert.deepStrictEqual(homeLibraries.json.Items.map((row) => row.Name), ['Movies', 'Shows']);
  const moviePage = await httpSend(srv.port, 'GET', `/Users/${me.json.Id}/Items/viewmovies`, { headers: { authorization: authz } });
  assert.strictEqual(moviePage.status, 200);
  assert.strictEqual(moviePage.json.Name, 'Movies');
  assert.strictEqual(moviePage.json.Type, 'CollectionFolder');
  const stream = await httpSend(srv.port, 'GET', '/Videos/m1/stream.mp4');
  assert.strictEqual(stream.status, 401, 'the player link still requires a sign-in');
  const latestRow = await httpSend(srv.port, 'GET', `/Users/${me.json.Id}/Items/Latest`, { headers: { authorization: authz } });
  assert.ok(Array.isArray(latestRow.json));
  const missingMovie = await httpSend(srv.port, 'GET', '/Items/m1', { headers: { authorization: authz } });
  assert.strictEqual(missingMovie.status, 404, 'a movie the catalog cannot name does not invent a details page');
  const latest = await httpSend(srv.port, 'GET', '/Items/Latest?ParentId=viewmovies', { headers: { authorization: authz } });
  assert.strictEqual(latest.status, 200);
  assert.ok(Array.isArray(latest.json));
  const items = await httpSend(srv.port, 'GET', '/Items?ParentId=viewmovies&StartIndex=40&Limit=40', { headers: { authorization: authz } });
  assert.ok(Array.isArray(items.json.Items));
  assert.strictEqual(items.json.StartIndex, 40);
  assert.strictEqual(typeof items.json.TotalRecordCount, 'number');
  const counts = await httpSend(srv.port, 'GET', '/Items/Counts', { headers: { authorization: authz } });
  assert.strictEqual(counts.json.MovieCount, 0);
  const strangers = await httpSend(srv.port, 'GET', '/Users/Public');
  assert.strictEqual(strangers.status, 200);
  assert.deepStrictEqual(strangers.json, []);
  const noPlay = await httpSend(srv.port, 'POST', '/Items/m1/PlaybackInfo', {
    headers: { authorization: authz, 'content-type': 'application/json' },
    body: '{}',
  });
  assert.strictEqual(noPlay.status, 404, 'a title the catalog cannot name does not start a download');
  const progress = await httpSend(srv.port, 'POST', '/Sessions/Playing/Progress', {
    headers: { authorization: authz, 'content-type': 'application/json' },
    body: '{}',
  });
  assert.strictEqual(progress.status, 204, 'the play screen can report progress without an error loop');
  const playing = await httpSend(srv.port, 'POST', '/Sessions/Playing', {
    headers: { authorization: authz, 'content-type': 'application/json' },
    body: '{}',
  });
  assert.strictEqual(playing.status, 204);
  const intros = await httpSend(srv.port, 'GET', `/Users/${me.json.Id}/Items/m1/Intros`, { headers: { authorization: authz } });
  assert.strictEqual(intros.status, 200);
  assert.deepStrictEqual(intros.json.Items, []);
  const endpoint = await httpSend(srv.port, 'GET', '/System/Endpoint', { headers: { authorization: authz } });
  assert.strictEqual(endpoint.status, 200);
  assert.strictEqual(endpoint.json.IsInNetwork, true);

  const garbage = await httpSend(srv.port, 'GET', '/Users/Me', { headers: { 'x-emby-token': 'not-a-token' } });
  assert.strictEqual(garbage.status, 401);

  const inv = await httpJson(srv.port, 'POST', '/api/invites', { policy: {} }, admin);
  const joined = await httpJson(srv.port, 'POST', '/api/invite/accept', { token: inv.json.token, name: 'guest', password: 'guest-pass' });
  const guest = await httpSend(srv.port, 'POST', '/Users/AuthenticateByName', {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ Username: 'guest', Pw: 'guest-pass' }),
  });
  assert.strictEqual(guest.status, 200);
  const peek = await httpSend(srv.port, 'GET', `/Users/${me.json.Id}/Views`, {
    headers: { 'x-emby-token': guest.json.AccessToken },
  });
  assert.strictEqual(peek.status, 403, 'one person cannot open another person\'s shelf');

  const still = await httpJson(srv.port, 'GET', '/api/me', null, admin);
  assert.strictEqual(still.status, 200);
  assert.strictEqual(srv.mounts.size, 0, 'signing in does not mount a movie');

  const web = fs.mkdtempSync(path.join(os.tmpdir(), 'jfweb-'));
    fs.writeFileSync(path.join(web, 'index.html'), '<html><script src="main.jellyfin.bundle.js"></script></html>');
    fs.writeFileSync(path.join(web, 'main.jellyfin.bundle.js'), '/* jellyfin */');
    fs.writeFileSync(path.join(web, 'node_modules.@jellyfin.sdk.bundle.js'), '/* at-bundle */');
  process.env.TRIBOON_JELLYFIN_WEB = web;
  try {
    const jump = await httpSend(srv.port, 'GET', '/', { headers: { 'user-agent': 'JellyfinDesktop/1.0' } });
    assert.strictEqual(jump.status, 302);
    assert.strictEqual(jump.headers.location, '/web/');
    const page = await httpSend(srv.port, 'GET', '/web/', { headers: { 'user-agent': 'JellyfinMediaPlayer 1.0' } });
    assert.strictEqual(page.status, 200);
    assert.match(page.raw, /main\.jellyfin\.bundle\.js/);
    const phone = await httpSend(srv.port, 'GET', '/web/main.jellyfin.bundle.js', {
      headers: { 'user-agent': 'Mozilla/5.0 (Linux; Android 14; Phone; wv) AppleWebKit Chrome Mobile' },
    });
    assert.strictEqual(phone.status, 200);
    assert.match(phone.raw, /jellyfin/);
    const atBundle = await httpSend(srv.port, 'GET', '/web/node_modules.%40jellyfin.sdk.bundle.js', {
      headers: { 'user-agent': 'JellyfinDesktop/1.0' },
    });
    assert.strictEqual(atBundle.status, 200);
    assert.match(atBundle.headers['content-type'], /javascript/);
    assert.match(atBundle.raw, /at-bundle/);
    const ours = await httpSend(srv.port, 'GET', '/', {
      headers: { 'user-agent': 'Mozilla/5.0 (Linux; Android 14; wv) TriboonAndroid/3.2.7' },
    });
    assert.strictEqual(ours.status, 200);
    assert.match(ours.raw, /triboon/i);
    const browser = await httpSend(srv.port, 'GET', '/', { headers: { 'user-agent': 'Mozilla/5.0 Chrome' } });
    assert.match(browser.raw, /triboon/i);
  } finally {
    delete process.env.TRIBOON_JELLYFIN_WEB;
    fs.rmSync(web, { recursive: true, force: true });
  }
  const phoneSite = await httpSend(srv.port, 'GET', '/', {
    headers: { 'user-agent': 'Mozilla/5.0 (Linux; Android 14; Phone; wv) AppleWebKit Chrome Mobile' },
  });
  assert.strictEqual(phoneSite.status, 503, 'the phone must not open the Triboon site');
  assert.doesNotMatch(String(phoneSite.raw || ''), /main\.[^/\s]+\.bundle\.js/);

  assert.strictEqual(JELLYFIN_MAX_RANK, 3, 'jellyfin play stops at 1080p');
  const disk = await httpJson(srv.port, 'POST', '/api/libraries', { name: 'Disk Movies', kind: 'movie', path: 'C:\\Movies' }, admin);
  assert.strictEqual(disk.status, 200);
  const shows = await httpJson(srv.port, 'POST', '/api/libraries', { name: 'Disk Shows', kind: 'tv', path: 'C:\\Shows' }, admin);
  assert.strictEqual(shows.status, 200);
  const catalog = new LibraryDb(process.env.TRIBOON_DATA);
  assert.ok(catalog.available, 'the test server can store a scanned library');
  const artDir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-jf-art-'));
  fs.writeFileSync(path.join(artDir, 'Aardvark.jpg'), Buffer.from(
    '/9j/4AAQSkZJRgABAQAAAQABAAD/2wCEAAkGBxISEhUQEhIVFhUVFRUVFRUVFRUVFRUWFxUVFRUYHSggGBolGxUVITEhJSkrLi4uFx8zODMtNygtLisBCgoKDg0OGhAQGy0lHyUtLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLf/AABEIAAEAAQMBIgACEQEDEQH/xAAbAAABBQEBAAAAAAAAAAAAAAADAAIEBQYBB//EABQBAQAAAAAAAAAAAAAAAAAAAAD/xAAUAQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIQAxAAAAGf/9k=',
    'base64',
  ));
  catalog.replaceLibrary(disk.json.id, Date.now(), [
    { idx: 0, kind: 'movie', title: 'Mahour', year: 2024, runtime: 99, genres: [18], file: 'C:\\Movies\\Mahour.mkv' },
    { idx: 2, kind: 'movie', title: 'Aardvark', year: 1990, genres: [28], file: path.join(artDir, 'Aardvark.mkv') },
    { idx: 3, kind: 'movie', title: 'Zebra', year: 2020, genres: [35], file: 'C:\\Movies\\Zebra.mkv' },
  ]);
  catalog.replaceLibrary(shows.json.id, Date.now(), [
    { idx: 0, kind: 'show', title: 'Day Show', year: 2025, poster: '/dayshow.jpg', backdrop: '/dayshow-wide.jpg' },
    { idx: 1, kind: 'episode', title: 'Day Show S01E01', showIdx: 0, s: 1, e: 1, file: 'C:\\Shows\\Day Show\\S01E01.mkv' },
    { idx: 2, kind: 'episode', title: 'Day Show S01E02', showIdx: 0, s: 1, e: 2, file: 'C:\\Shows\\Day Show\\S01E02.mkv' },
  ]);
  catalog.close();
  const withDisk = await httpSend(srv.port, 'GET', '/UserViews', { headers: { authorization: authz } });
  const diskFolder = withDisk.json.Items.find((row) => row.Name === 'Disk Movies');
  assert.ok(diskFolder, 'a folder on disk shows up next to Movies');
  assert.match(diskFolder.Id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.strictEqual(diskFolder.UserData.ItemId, diskFolder.Id);
  assert.ok(diskFolder.ImageTags.Primary, 'a custom library has a cover');
  const libraryCover = await httpSend(srv.port, 'GET', `/Items/${diskFolder.Id}/Images/Primary`);
  assert.strictEqual(libraryCover.status, 200, 'the custom library cover loads');
  assert.match(libraryCover.headers['content-type'], /jpeg/, 'a home folder uses the designed cover');
  assert.strictEqual(diskFolder.ImageTags.Primary, 'xmovie', 'a custom movie folder asks for the extra movie cover');
  const showFolder = withDisk.json.Items.find((row) => row.Name === 'Disk Shows');
  assert.ok(showFolder, 'a show folder shows up too');
  assert.strictEqual(showFolder.ImageTags.Primary, 'xshow', 'a custom show folder asks for the extra show cover');
  const showCover = await httpSend(srv.port, 'GET', `/Items/${showFolder.Id}/Images/Primary`);
  assert.strictEqual(showCover.status, 200);
  assert.notStrictEqual(showCover.headers['content-length'], libraryCover.headers['content-length'], 'movie and show folders do not share one picture');
  const mix = await httpJson(srv.port, 'POST', '/api/libraries', { name: 'Mix Tapes', kind: 'music', path: 'C:\\Music' }, admin);
  assert.strictEqual(mix.status, 200);
  const withMix = await httpSend(srv.port, 'GET', '/UserViews', { headers: { authorization: authz } });
  const mixFolder = withMix.json.Items.find((row) => row.Name === 'Mix Tapes');
  assert.strictEqual(mixFolder.ImageTags.Primary, 'home1', 'music and other folders keep the Library picture');
  const jpeg = Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF]), Buffer.alloc(220, 0x22)]);
  const junk = await httpSend(srv.port, 'POST', '/api/settings/jellyfin-cover/custom-movies', {
    headers: { authorization: 'Bearer ' + admin, 'content-type': 'image/jpeg', 'content-length': '20' },
    body: Buffer.from('not-a-real-picture!!'),
  });
  assert.strictEqual(junk.status, 400, 'a text file is not a home picture');
  const up = await httpSend(srv.port, 'POST', '/api/settings/jellyfin-cover/custom-movies', {
    headers: { authorization: 'Bearer ' + admin, 'content-type': 'image/jpeg', 'content-length': String(jpeg.length) },
    body: jpeg,
  });
  assert.strictEqual(up.status, 200);
  const named = await httpJson(srv.port, 'POST', '/api/settings', {
    jellyfinServerName: 'Living Room',
    jellyfinQuickConnect: false,
  }, admin);
  assert.strictEqual(named.status, 200);
  const infoNamed = await httpSend(srv.port, 'GET', '/System/Info/Public');
  assert.strictEqual(infoNamed.json.ServerName, 'Living Room', 'the TV list uses the name you typed');
  const qcOff = await httpSend(srv.port, 'GET', '/QuickConnect/Enabled');
  assert.strictEqual(qcOff.json, false, 'the sign-in code can be turned off');
  const freshViews = await httpSend(srv.port, 'GET', '/UserViews', { headers: { authorization: authz } });
  const freshDisk = freshViews.json.Items.find((row) => row.Name === 'Disk Movies');
  assert.match(freshDisk.ImageTags.Primary, /^xmovie\d+$/, 'a new picture changes the tag so the TV fetches it');
  const customCover = await httpSend(srv.port, 'GET', `/Items/${freshDisk.Id}/Images/Primary`);
  assert.strictEqual(Number(customCover.headers['content-length']), jpeg.length, 'the TV gets the picture you picked');
  const cleared = await httpJson(srv.port, 'DELETE', '/api/settings/jellyfin-cover/custom-movies', null, admin);
  assert.strictEqual(cleared.status, 200);
  const back = await httpSend(srv.port, 'GET', `/Items/${freshDisk.Id}/Images/Primary`);
  assert.strictEqual(Number(back.headers['content-length']), Number(libraryCover.headers['content-length']), 'Use ours puts the designed picture back');
  await httpJson(srv.port, 'POST', '/api/settings', { jellyfinServerName: '', jellyfinQuickConnect: true }, admin);
  const shelfPath = `/Users/${me.json.Id}/Items?ParentId=l${disk.json.id}&IncludeItemTypes=Movie&Recursive=true&Limit=10`;
  const movieShelf = await httpSend(srv.port, 'GET', shelfPath, { headers: { authorization: authz } });
  assert.strictEqual(movieShelf.status, 200);
  assert.strictEqual(movieShelf.json.TotalRecordCount, 3, 'a scanned movie library is not an empty shelf');
  assert.deepStrictEqual(movieShelf.json.Items.map((row) => row.Name), ['Aardvark', 'Mahour', 'Zebra'], 'the shelf is A to Z by default');
  const mahour = movieShelf.json.Items.find((row) => row.Name === 'Mahour');
  assert.strictEqual(mahour.Type, 'Movie');
  assert.strictEqual(mahour.RunTimeTicks, 99 * 60 * 10000000, 'the details clock uses the real runtime');
  assert.ok(mahour.ImageTags.Primary, 'a disk movie asks for its cover');
  const byYear = await httpSend(srv.port, 'GET', `${shelfPath}&SortBy=ProductionYear&SortOrder=Descending`, { headers: { authorization: authz } });
  assert.deepStrictEqual(byYear.json.Items.map((row) => row.Name), ['Mahour', 'Zebra', 'Aardvark'], 'year sort puts the newest movie first');
  const onlyOld = await httpSend(srv.port, 'GET', `${shelfPath}&Years=1990`, { headers: { authorization: authz } });
  assert.deepStrictEqual(onlyOld.json.Items.map((row) => row.Name), ['Aardvark'], 'the year filter keeps that year');
  const action = await httpSend(srv.port, 'GET', `${shelfPath}&Genres=Action`, { headers: { authorization: authz } });
  assert.deepStrictEqual(action.json.Items.map((row) => row.Name), ['Aardvark'], 'the genre filter keeps Action');
  const actionId = await httpSend(srv.port, 'GET', `${shelfPath}&GenreIds=28`, { headers: { authorization: authz } });
  assert.deepStrictEqual(actionId.json.Items.map((row) => row.Name), ['Aardvark'], 'the app genre number keeps Action');
  const letter = await httpSend(srv.port, 'GET', `${shelfPath}&NameStartsWith=Z`, { headers: { authorization: authz } });
  assert.deepStrictEqual(letter.json.Items.map((row) => row.Name), ['Zebra'], 'the letter filter keeps Z');
  const facets = await httpSend(srv.port, 'GET', `/Items/Filters2?ParentId=l${disk.json.id}`, { headers: { authorization: authz } });
  assert.ok(facets.json.Years.includes(1990) && facets.json.Years.includes(2024), 'the filter list offers the years on disk');
  assert.ok(facets.json.Genres.includes('Action'), 'the filter list offers Action');
  const aardvark = movieShelf.json.Items.find((row) => row.Name === 'Aardvark');
  const cover = await httpSend(srv.port, 'GET', `/Items/${aardvark.Id}/Images/Primary`);
  assert.strictEqual(cover.status, 200, 'the poster picture loads without a login header');
  assert.match(cover.headers['content-type'], /jpeg/, 'a jpg named like the movie is the cover');
  assert.strictEqual(aardvark.ImageTags.Primary, 'disk2');
  const limited = await httpJson(srv.port, 'PATCH', `/api/libraries/${disk.json.id}`, { users: ['someone-else'] }, admin);
  assert.strictEqual(limited.status, 200);
  const limitedCover = await httpSend(srv.port, 'GET', `/Items/${aardvark.Id}/Images/Primary`);
  assert.strictEqual(limitedCover.status, 200, 'a library limited to one account still shows its cover');
  await httpJson(srv.port, 'PATCH', `/api/libraries/${disk.json.id}`, { users: [] }, admin);
  const played = await httpSend(srv.port, 'POST', `/Users/${me.json.Id}/PlayedItems/${aardvark.Id}`, { headers: { authorization: authz } });
  assert.strictEqual(played.json.Played, true);
  const playedShelf = await httpSend(srv.port, 'GET', `${shelfPath}&Filters=IsPlayed`, { headers: { authorization: authz } });
  assert.deepStrictEqual(playedShelf.json.Items.map((row) => row.Name), ['Aardvark']);
  const freshShelf = await httpSend(srv.port, 'GET', `${shelfPath}&Filters=IsUnplayed`, { headers: { authorization: authz } });
  assert.ok(!freshShelf.json.Items.some((row) => row.Name === 'Aardvark'), 'played movies leave the unplayed filter');
  const zebra = movieShelf.json.Items.find((row) => row.Name === 'Zebra');
  const heart = await httpSend(srv.port, 'POST', `/Users/${me.json.Id}/FavoriteItems/${zebra.Id}`, { headers: { authorization: authz } });
  assert.strictEqual(heart.json.IsFavorite, true);
  const hearts = await httpSend(srv.port, 'GET', `${shelfPath}&Filters=IsFavorite`, { headers: { authorization: authz } });
  assert.deepStrictEqual(hearts.json.Items.map((row) => row.Name), ['Zebra']);
  const homeHearts = await httpSend(srv.port, 'GET', `/Users/${me.json.Id}/Items?Filters=IsFavorite&IncludeItemTypes=Movie&Recursive=true`, { headers: { authorization: authz } });
  assert.ok(homeHearts.json.Items.some((row) => row.Name === 'Zebra'), 'Home favorites includes a disk movie');
  const tracks = mediaStreamsFromProbe({
    video: [{ codec: 'h264', height: 800 }],
    audio: [{ codec: 'aac', lang: 'eng', channels: 2 }, { codec: 'ac3', lang: 'fas', title: 'Persian', channels: 6 }],
  });
  assert.strictEqual(tracks[0].DisplayTitle, '800p');
  assert.strictEqual(tracks[0].IsInterlaced, false);
  assert.strictEqual(tracks[0].IsForced, false);
  assert.strictEqual(tracks[0].IsExternal, false);
  assert.strictEqual(tracks[0].IsTextSubtitleStream, false);
  assert.strictEqual(tracks[0].SupportsExternalStream, false);
  assert.strictEqual(tracks[2].DisplayTitle, 'Persian');
  assert.strictEqual(tracks[2].Index, 2);
  const showShelf = await httpSend(srv.port, 'GET', `/Users/${me.json.Id}/Items?ParentId=l${shows.json.id}&IncludeItemTypes=Series&Recursive=true&Limit=10`, { headers: { authorization: authz } });
  assert.strictEqual(showShelf.status, 200);
  assert.strictEqual(showShelf.json.TotalRecordCount, 1, 'a scanned show library lists the show, not every episode');
  assert.strictEqual(showShelf.json.Items[0].Name, 'Day Show');
  assert.strictEqual(showShelf.json.Items[0].Type, 'Series');
  // Jellyfin 10.9+ apps (Swiftfin on Apple TV, current Roku) use the new paths.
  const newHeart = await httpSend(srv.port, 'POST', `/UserFavoriteItems/${aardvark.Id}`, { headers: { authorization: authz } });
  assert.strictEqual(newHeart.status, 200, 'the new heart path answers');
  assert.strictEqual(newHeart.json.IsFavorite, true);
  const newUnheart = await httpSend(srv.port, 'DELETE', `/UserFavoriteItems/${aardvark.Id}`, { headers: { authorization: authz } });
  assert.strictEqual(newUnheart.json.IsFavorite, false);
  const newUnplayed = await httpSend(srv.port, 'DELETE', `/UserPlayedItems/${aardvark.Id}`, { headers: { authorization: authz } });
  assert.strictEqual(newUnplayed.json.Played, false, 'the new unwatched path clears the mark');
  const newPlayed = await httpSend(srv.port, 'POST', `/UserPlayedItems/${aardvark.Id}`, { headers: { authorization: authz } });
  assert.strictEqual(newPlayed.json.Played, true, 'the new watched path sets the mark');
  const viaData = await httpSend(srv.port, 'POST', `/UserItems/${aardvark.Id}/UserData`, {
    headers: { authorization: authz, 'content-type': 'application/json' }, body: JSON.stringify({ IsFavorite: true, Played: false }),
  });
  assert.strictEqual(viaData.json.IsFavorite, true);
  assert.strictEqual(viaData.json.Played, false);
  const features = await httpSend(srv.port, 'GET', `/Items/${aardvark.Id}/SpecialFeatures`, { headers: { authorization: authz } });
  assert.strictEqual(features.status, 200, 'the Roku detail page reads special features');
  assert.ok(Array.isArray(features.json), 'special features is a list, not an error object');
  for (const p of ['/Genres', '/Persons', '/Studios', '/Artists', '/Playlists', '/MusicGenres', '/Years']) {
    const page = await httpSend(srv.port, 'GET', p, { headers: { authorization: authz } });
    assert.strictEqual(page.status, 200, `${p} answers`);
    assert.ok(page.json && Array.isArray(page.json.Items), `${p} answers JSON with an Items list, not the website page`);
  }
  const filtersOld = await httpSend(srv.port, 'GET', '/Items/Filters', { headers: { authorization: authz } });
  assert.ok(filtersOld.json && Array.isArray(filtersOld.json.Genres), '/Items/Filters answers like Filters2');
  const ping = await httpSend(srv.port, 'POST', '/Sessions/Playing/Ping', { headers: { authorization: authz } });
  assert.strictEqual(ping.status, 204, 'the play ping is acknowledged');
  const noToken = await httpSend(srv.port, 'POST', `/UserFavoriteItems/${aardvark.Id}`);
  assert.strictEqual(noToken.status, 401, 'the new heart path needs a login');
  const showHeart = await httpSend(srv.port, 'POST', `/Users/${me.json.Id}/FavoriteItems/${showShelf.json.Items[0].Id}`, { headers: { authorization: authz } });
  assert.strictEqual(showHeart.json.IsFavorite, true);
  const showHearts = await httpSend(srv.port, 'GET', `/Users/${me.json.Id}/Items?Filters=IsFavorite&IncludeItemTypes=Series&Recursive=true`, { headers: { authorization: authz } });
  assert.deepStrictEqual(showHearts.json.Items.map((row) => row.Name), ['Day Show'], 'Home favorites includes the show');
  const episodes = await httpSend(srv.port, 'GET', `/Shows/${showShelf.json.Items[0].Id}/Episodes`, { headers: { authorization: authz } });
  const first = episodes.json.Items.find((row) => row.IndexNumber === 1);
  const second = episodes.json.Items.find((row) => row.IndexNumber === 2);
  assert.ok(first && second, 'the show has two episodes');
  assert.ok(second.BackdropImageTags && second.BackdropImageTags.length, 'Next Up asks for a wide picture');
  const episodeStill = await httpSend(srv.port, 'GET', `/Items/${second.Id}/Images/Backdrop`, {
    headers: { host: '192.168.1.50:7777' },
  });
  assert.strictEqual(episodeStill.status, 200, 'an episode with no still uses the show picture from this server');
  assert.match(String(episodeStill.headers['content-type'] || ''), /^image\/jpeg/);
  assert.strictEqual(episodeStill.headers.location, undefined, 'the house IP must not send the TV to another site for the picture');
  assert.match(String(episodeStill.headers['x-triboon-poster'] || ''), /dayshow-wide\.jpg/);
  const episodePoster = await httpSend(srv.port, 'GET', `/Items/${second.Id}/Images/Primary`);
  assert.strictEqual(episodePoster.status, 200);
  assert.match(String(episodePoster.headers['x-triboon-poster'] || ''), /dayshow\.jpg/);
  const watchedEp = await httpSend(srv.port, 'POST', `/Users/${me.json.Id}/PlayedItems/${first.Id}`, { headers: { authorization: authz } });
  assert.strictEqual(watchedEp.status, 200);
  assert.strictEqual(watchedEp.json.Played, true);
  assert.match(String(watchedEp.json.ItemId || ''), /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, 'mark watched must hand back an id the TV app can read');
  assert.strictEqual(typeof watchedEp.json.PlaybackPositionTicks, 'number');
  assert.strictEqual(typeof watchedEp.json.UnplayedItemCount, 'number');
  const seasons = await httpSend(srv.port, 'GET', `/Shows/${showShelf.json.Items[0].Id}/Seasons`, { headers: { authorization: authz } });
  const season = (seasons.json.Items || [])[0];
  assert.ok(season && season.Id, 'the show has a season to mark');
  const watchedSeason = await httpSend(srv.port, 'POST', `/Users/${me.json.Id}/PlayedItems/${season.Id}`, { headers: { authorization: authz } });
  assert.strictEqual(watchedSeason.status, 200, 'marking a season watched must not close the app');
  assert.strictEqual(watchedSeason.json.Played, true);
  const seasonHeart = await httpSend(srv.port, 'POST', `/Users/${me.json.Id}/FavoriteItems/${season.Id}`, { headers: { authorization: authz } });
  assert.strictEqual(seasonHeart.status, 200, 'a season favorite must not close the app');
  assert.strictEqual(seasonHeart.json.IsFavorite, true);
  assert.strictEqual(seasonHeart.json.Played, true, 'favoriting keeps the watched mark');
  const nextUp = await httpSend(srv.port, 'GET', `/Shows/NextUp?UserId=${me.json.Id}`, { headers: { authorization: authz } });
  assert.strictEqual(nextUp.status, 200);
  const nextCard = nextUp.json.Items.find((row) => row.Id === second.Id);
  assert.ok(nextCard, 'finishing episode 1 offers episode 2 on Play Next');
  assert.strictEqual(nextCard.SeriesName, 'Day Show', 'Play Next says the show name');
  assert.strictEqual(nextCard.ParentIndexNumber, 1);
  assert.strictEqual(nextCard.IndexNumber, 2);
  const homeNext = await httpSend(srv.port, 'GET', `/Users/${me.json.Id}/Items/Resume`, { headers: { authorization: authz } });
  assert.ok(homeNext.json.Items.some((row) => row.Id === second.Id),
    'finishing a custom-library episode puts the next one on Continue Watching');
  const pausedEp = await httpSend(srv.port, 'POST', '/Sessions/Playing/Progress', {
    headers: { authorization: authz, 'content-type': 'application/json' },
    body: JSON.stringify({ ItemId: second.Id, PositionTicks: 90 * 10000000 }),
  });
  assert.strictEqual(pausedEp.status, 204);
  // Jellyfin Roku reads these fields with no guard on Home and detail cards
  // (HomeData.bs: UserData.Played, ImageTags.Primary, BackdropImageTags[0]).
  // One missing object is a BrightScript crash that closes the channel.
  const rokuReads = [
    ['movie shelf', movieShelf.json.Items], ['show shelf', showShelf.json.Items],
    ['episodes', episodes.json.Items], ['seasons', seasons.json.Items],
    ['next up', nextUp.json.Items], ['resume', homeNext.json.Items],
  ];
  for (const latestPath of [`/Users/${me.json.Id}/Items/Latest`, `/Users/${me.json.Id}/Items/Latest/`, '/Items/Latest']) {
    const latest = await httpSend(srv.port, 'GET', latestPath, { headers: { authorization: authz } });
    assert.strictEqual(latest.status, 200, `${latestPath} must succeed (including Roku trailing slash)`);
    rokuReads.push([latestPath, Array.isArray(latest.json) ? latest.json : (latest.json && latest.json.Items) || []]);
  }
  const rokuViews = await httpSend(srv.port, 'GET', `/Users/${me.json.Id}/Views/`, { headers: { authorization: authz } });
  assert.strictEqual(rokuViews.status, 200, 'Roku GET /Users/:id/Views/ with trailing slash must return libraries');
  assert.ok(Array.isArray(rokuViews.json && rokuViews.json.Items) && rokuViews.json.Items.length >= 2, 'Roku Views/ returns Movies & Shows folders');
  const rokuQc = await httpSend(srv.port, 'GET', '/QuickConnect/Initiate', {
    headers: { 'x-emby-authorization': 'MediaBrowser Client="Jellyfin Roku", Device="Roku 4", DeviceId="roku4", Version="2.2.5"' },
  });
  assert.strictEqual(rokuQc.status, 200, 'Roku GET /QuickConnect/Initiate must succeed');
  assert.ok(rokuQc.json && rokuQc.json.Code && rokuQc.json.Secret, 'Roku Quick Connect returns Code and Secret');
  assert.strictEqual(normalizeJellyfinPath('/Users/abc/Views///'), '/users/abc/views');
  for (const [where, rows] of rokuReads) {
    for (const row of rows) {
      const tag = `${where}: ${row.Name}`;
      assert.ok(row.UserData && typeof row.UserData === 'object', `${tag} has UserData`);
      assert.strictEqual(typeof row.UserData.Played, 'boolean', `${tag} UserData.Played`);
      assert.ok(row.ImageTags && typeof row.ImageTags === 'object', `${tag} has ImageTags`);
      assert.ok(Array.isArray(row.BackdropImageTags), `${tag} has BackdropImageTags list`);
      assert.strictEqual(typeof row.Name, 'string', `${tag} Name`);
      assert.strictEqual(typeof row.Id, 'string', `${tag} Id`);
    }
  }
  // The Roku title page loops People, MediaStreams and Studios with no check.
  for (const [label, id, lists] of [
    ['movie', aardvark.Id, ['People', 'Genres', 'Studios', 'MediaStreams', 'MediaSources']],
    ['episode', second.Id, ['People', 'Genres', 'Studios', 'MediaStreams', 'MediaSources']],
    ['show', showShelf.json.Items[0].Id, ['People', 'Genres', 'Studios', 'AirDays']],
    ['season', season.Id, ['People', 'Genres', 'Studios']],
  ]) {
    const detail = await httpSend(srv.port, 'GET', `/Items/${id}?userId=${me.json.Id}&fields=Chapters,Trickplay`, { headers: { authorization: authz } });
    assert.strictEqual(detail.status, 200, `${label} detail answers`);
    for (const key of lists) assert.ok(Array.isArray(detail.json[key]), `${label} detail carries a ${key} list (Roku loops it without a check)`);
  }
  for (const [where, rows] of rokuReads) {
    for (const row of rows) {
      if (row.Type === 'Movie' || row.Type === 'Episode') {
        assert.ok(Array.isArray(row.MediaStreams) && Array.isArray(row.People), `${where}: ${row.Name} carries MediaStreams and People`);
      }
    }
  }
  const homeAfterPause = await httpSend(srv.port, 'GET', `/Users/${me.json.Id}/Items/Resume`, { headers: { authorization: authz } });
  const pausedCard = homeAfterPause.json.Items.find((row) => row.Id === second.Id);
  assert.ok(pausedCard, 'the paused episode is on Continue Watching');
  assert.strictEqual(pausedCard.SeriesName, 'Day Show');
  assert.strictEqual(pausedCard.UserData.PlaybackPositionTicks, 90 * 10000000);
  assert.ok(!homeAfterPause.json.Items.some((row) => row.Id === first.Id), 'a finished episode leaves Continue Watching');
  const nextAfterPause = await httpSend(srv.port, 'GET', `/Shows/NextUp?UserId=${me.json.Id}`, { headers: { authorization: authz } });
  assert.ok(!nextAfterPause.json.Items.some((row) => row.Id === second.Id), 'a paused episode is not also Play Next');

  const localId = mahour.Id;
  const progressBody = JSON.stringify({ ItemId: localId, PositionTicks: 120 * 10000000 });
  const saved = await httpSend(srv.port, 'POST', '/Sessions/Playing/Progress', {
    headers: { authorization: authz, 'content-type': 'application/json' },
    body: progressBody,
  });
  assert.strictEqual(saved.status, 204);
  const resume = await httpSend(srv.port, 'GET', `/Users/${me.json.Id}/Items/Resume`, { headers: { authorization: authz } });
  assert.strictEqual(resume.status, 200);
  const homeResume = await httpSend(srv.port, 'GET', `/UserItems/Resume?userId=${me.json.Id}`, { headers: { authorization: authz } });
  assert.strictEqual(homeResume.status, 200);
  fs.writeFileSync(path.join(artDir, 'Aardvark.mkv'), 'not-a-video');
  fs.writeFileSync(path.join(artDir, 'Aardvark.en.srt'), '1\n00:00:01,000 --> 00:00:02,000\nHello there\n');
  const playback = await httpSend(srv.port, 'POST', `/Items/${aardvark.Id}/PlaybackInfo`, {
    headers: { authorization: authz, 'content-type': 'application/json', host: '192.168.1.50:7777' },
    body: '{}',
  });
  assert.strictEqual(playback.status, 200);
  assert.match(playback.json.MediaSources[0].TranscodingUrl, /^\/api\/hls\//, 'each app adds the server it already signed into');
  assert.doesNotMatch(playback.json.MediaSources[0].TranscodingUrl, /^https?:/i, 'a full address gets glued on a second time and play asks for a missing page');
  assert.match(playback.json.MediaSources[0].TranscodingUrl, /\/api\/hls\//, 'Jellyfin plays short pieces so the computer does not hold the whole movie');
  assert.match(playback.json.MediaSources[0].TranscodingUrl, /\/master\.m3u8\?/, 'the phone only plays a playlist');
  assert.match(playback.json.MediaSources[0].TranscodingUrl, new RegExp(`/${String(aardvark.Id).toLowerCase()}/master\\.m3u8`), 'the phone reads the movie id from the address or play says source error');
  assert.strictEqual(playback.json.MediaSources[0].Type, 'Default');
  assert.strictEqual(playback.json.MediaSources[0].HasSegments, false);
  assert.strictEqual(playback.json.MediaSources[0].SupportsProbing, true);
  assert.strictEqual(playback.json.MediaSources[0].TranscodingSubProtocol, 'hls');
  assert.strictEqual(playback.json.MediaSources[0].Protocol, 'File', 'Android TV drops a remote source and then crashes on replay');
  const desktopPlay = await httpSend(srv.port, 'POST', `/Items/${aardvark.Id}/PlaybackInfo`, {
    headers: {
      authorization: authz,
      'x-emby-authorization': 'MediaBrowser Client="Emby", Device="Windows DESKTOP-QA", DeviceId="desk", Version="2.317.2.0"',
      'content-type': 'application/json',
      host: '192.168.1.50:7777',
    },
    body: '{}',
  });
  assert.strictEqual(desktopPlay.status, 200);
  assert.match(desktopPlay.json.MediaSources[0].TranscodingUrl, /^\/api\/hls\//, 'the desktop app adds the server address itself');
  assert.doesNotMatch(desktopPlay.json.MediaSources[0].TranscodingUrl, /^https?:/i);
  assert.strictEqual(desktopPlay.json.MediaSources[0].Protocol, 'Http');
  assert.strictEqual(desktopPlay.json.MediaSources[0].IsRemote, true);
  assert.strictEqual(playback.json.MediaSources[0].IsRemote, false);
  const tvPlay = await httpSend(srv.port, 'POST', `/Items/${aardvark.Id}/PlaybackInfo`, {
    headers: {
      authorization: authz,
      'content-type': 'application/json',
      host: '192.168.1.50:7777',
      'user-agent': 'Mozilla/5.0 (Linux; Android 11; onn) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
      'x-emby-authorization': 'MediaBrowser Client="Jellyfin Android TV", Device="onn", DeviceId="tv", Version="0.19.10"',
    },
    body: JSON.stringify({ MediaSourceId: aardvark.Id }),
  });
  assert.strictEqual(tvPlay.status, 200);
  assert.strictEqual(tvPlay.json.MediaSources[0].Protocol, 'File', 'the guest-room TV still needs a file-shaped source');
  assert.strictEqual(tvPlay.json.MediaSources[0].IsRemote, false);
  assert.strictEqual(tvPlay.json.MediaSources[0].Id, aardvark.Id);
  assert.match(tvPlay.json.MediaSources[0].TranscodingUrl, /^\/api\/hls\//, 'the TV adds the server itself, so a full address becomes two addresses');
  assert.doesNotMatch(tvPlay.json.MediaSources[0].TranscodingUrl, /^https?:/i);
  assert.match(tvPlay.json.MediaSources[0].TranscodingUrl, /master\.m3u8/);
  const tvSource = tvPlay.json.MediaSources[0];
  const tvAudio = (tvSource.MediaStreams || []).filter((row) => row.Type === 'Audio');
  assert.ok(tvAudio.length, 'the TV needs an audio row to pick');
  assert.ok(tvAudio.some((row) => row.Index === tvSource.DefaultAudioStreamIndex),
    'without the chosen audio the TV reads -1, switches to track 1, restarts, and loops forever');
  const rokuPlay = await httpSend(srv.port, 'POST', `/Items/${aardvark.Id}/PlaybackInfo`, {
    headers: {
      authorization: authz,
      'content-type': 'application/json',
      host: '192.168.1.50:7777',
      'x-emby-authorization': 'MediaBrowser Client="Jellyfin Roku", Device="Roku", DeviceId="roku1", Version="2.0"',
    },
    body: JSON.stringify({ MediaSourceId: aardvark.Id }),
  });
  assert.strictEqual(rokuPlay.status, 200);
  assert.match(rokuPlay.json.MediaSources[0].TranscodingUrl, /^\/api\/hls\//, 'Roku glues the server on the front of whatever we send');
  assert.doesNotMatch(rokuPlay.json.MediaSources[0].TranscodingUrl, /^https?:/i);
  assert.strictEqual(rokuPlay.json.MediaSources[0].Protocol, 'File');
  const replay = await httpSend(srv.port, 'POST', `/Items/${aardvark.Id}/PlaybackInfo`, {
    headers: { authorization: authz, 'content-type': 'application/json' },
    body: JSON.stringify({ MediaSourceId: aardvark.Id }),
  });
  assert.strictEqual(replay.status, 200);
  assert.strictEqual(replay.json.MediaSources[0].Id, aardvark.Id, 'replay must hand back the same source id or the TV crashes');
  const dragged = await httpSend(srv.port, 'POST', `/Items/${aardvark.Id}/PlaybackInfo`, {
    headers: { authorization: authz, 'content-type': 'application/json' },
    body: JSON.stringify({ MediaSourceId: aardvark.Id, StartTimeTicks: 600 * 10000000 }),
  });
  assert.strictEqual(dragged.status, 200);
  assert.match(dragged.json.MediaSources[0].TranscodingUrl, /start=600/, 'a Jellyfin seek bar drag starts at that minute');
  assert.strictEqual(replay.json.MediaSources[0].Protocol, 'File');
  assert.strictEqual(replay.json.MediaSources[0].IsRemote, false);
  const sub = (playback.json.MediaSources[0].MediaStreams || []).find((row) => row.Type === 'Subtitle');
  assert.ok(sub && sub.DeliveryMethod === 'External', 'Jellyfin CC sees the subtitle file beside the movie');
  assert.match(sub.DeliveryUrl, new RegExp(`^/videos/${aardvark.Id}/`), 'the app adds the server onto the caption path');
  assert.doesNotMatch(sub.DeliveryUrl, /^https?:/i);
  assert.strictEqual(sub.IsTextSubtitleStream, true);
  assert.strictEqual(sub.SupportsExternalStream, true);
  assert.strictEqual(sub.IsDefault, false, 'the phone player needs IsDefault on every track or play dies');
  assert.ok((playback.json.MediaSources[0].MediaStreams || []).every((row) => typeof row.IsDefault === 'boolean'));
  assert.strictEqual(sub.DisplayTitle, 'English');
  const vtt = await httpSend(srv.port, 'GET', `/Videos/${aardvark.Id}/${playback.json.MediaSources[0].Id}/Subtitles/${sub.Index}/Stream.vtt`, {
    headers: { authorization: authz },
  });
  assert.strictEqual(vtt.status, 200);
  assert.match(vtt.raw, /Hello there/);
  // F2-1: the caption address PlaybackInfo hands out carries its own mount-scoped login, so a
  // player that fetches it with no auth header (an HTML <track>, a bare URL) still gets text.
  const bare = await httpSend(srv.port, 'GET', sub.DeliveryUrl);
  assert.strictEqual(bare.status, 200, `the caption address works without an auth header: ${bare.raw}`);
  assert.match(bare.raw, /WEBVTT/);
  const capKey = new URL(sub.DeliveryUrl, 'http://x').searchParams.get('api_key');
  assert.ok(capKey && capKey !== authz, 'the address carries a scoped token, never the session token');
  const flipped = capKey.slice(0, -1) + (capKey.slice(-1) === 'A' ? 'B' : 'A');
  assert.strictEqual((await httpSend(srv.port, 'GET', sub.DeliveryUrl.replace(capKey, flipped))).status, 401, 'a changed key is refused');
  const capPath = new URL(sub.DeliveryUrl, 'http://x').pathname.split('/');
  const otherMount = capPath.map((part, i) => (i === 3 ? 'ffffffffffff' : part)).join('/');
  assert.strictEqual((await httpSend(srv.port, 'GET', `${otherMount}?api_key=${capKey}`)).status, 401, 'the key is bound to one mount');
  assert.strictEqual((await httpSend(srv.port, 'POST', `/Items/${aardvark.Id}/PlaybackInfo?api_key=${capKey}`, {
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ MediaSourceId: aardvark.Id }),
  })).status, 401, 'the caption key is not a general login');
  assert.ok(homeResume.json.Items.some((row) => row.Id === localId), 'Home Continue Watching uses UserItems/Resume');
  const listening = await httpSend(srv.port, 'GET', `/UserItems/Resume?userId=${me.json.Id}&MediaTypes=Audio`, { headers: { authorization: authz } });
  assert.strictEqual(listening.status, 200);
  assert.strictEqual(listening.json.TotalRecordCount, 0, 'Continue Listening is for music, not these movies');
  const resumed = resume.json.Items.find((row) => row.Id === localId);
  assert.ok(resumed, 'a stopped movie shows on Continue Watching');
  assert.strictEqual(resumed.Name, 'Mahour');
  const trakt = await httpJson(srv.port, 'POST', '/api/watch', {
    key: 'tmdb:movie:424242',
    position: 0,
    duration: 0,
    traktPct: 40,
    meta: { title: 'Trakt Movie', type: 'movie', tmdbId: 424242 },
  }, admin);
  assert.strictEqual(trakt.status, 200);
  const withTrakt = await httpSend(srv.port, 'GET', `/Users/${me.json.Id}/Items/Resume`, { headers: { authorization: authz } });
  const traktCard = withTrakt.json.Items.find((row) => row.Name === 'Trakt Movie');
  assert.ok(traktCard, 'a Trakt percent on the website is on the Jellyfin row');
  assert.strictEqual(traktCard.UserData.PlayedPercentage, 40);
  const account = await httpJson(srv.port, 'GET', '/api/me', null, admin);
  const appProfile = ((account.json && account.json.profiles) || []).find((p) => (p.level ?? 4) >= 4);
  assert.ok(appProfile && appProfile.id && appProfile.id !== 'default', 'the Triboon app profile is not named default');
  const phoneWatch = await httpJson(srv.port, 'POST', '/api/watch', {
    key: 'tmdb:movie:550550',
    profile: appProfile.id,
    position: 400,
    duration: 2000,
    meta: { title: 'Phone Movie', type: 'movie', tmdbId: 550550 },
  }, admin);
  assert.strictEqual(phoneWatch.status, 200);
  const fromPhone = await httpSend(srv.port, 'GET', `/Users/${me.json.Id}/Items/Resume`, { headers: { authorization: authz } });
  assert.ok(fromPhone.json.Items.some((row) => row.Name === 'Phone Movie'),
    'a movie paused in the Triboon app shows on the Jellyfin Continue Watching row');
  const kid = await httpJson(srv.port, 'POST', '/api/me/profiles', { name: 'Kid', level: 0 }, admin);
  assert.strictEqual(kid.status, 200);
  assert.ok(kid.json && kid.json.id);
  await httpJson(srv.port, 'POST', '/api/watch', {
    key: 'tmdb:movie:660660',
    profile: kid.json.id,
    position: 400,
    duration: 2000,
    meta: { title: 'Kid Movie Hidden', type: 'movie', tmdbId: 660660 },
  }, admin);
  const afterKid = await httpSend(srv.port, 'GET', `/Users/${me.json.Id}/Items/Resume`, { headers: { authorization: authz } });
  assert.ok(!afterKid.json.Items.some((row) => row.Name === 'Kid Movie Hidden'),
    'a kids-profile pause stays off the Jellyfin row');
  const early = await httpJson(srv.port, 'POST', '/api/watch', {
    key: 'tmdb:tv:77:s1e1',
    position: 400,
    duration: 2000,
    meta: { title: 'Same Show', type: 'episode', tmdbId: 77, episodeTitle: 'First' },
  }, admin);
  assert.strictEqual(early.status, 200);
  const later = await httpJson(srv.port, 'POST', '/api/watch', {
    key: 'tmdb:tv:77:s1e2',
    position: 800,
    duration: 2000,
    meta: { title: 'Same Show', type: 'episode', tmdbId: 77, episodeTitle: 'Second' },
  }, admin);
  assert.strictEqual(later.status, 200);
  const oneShow = await httpSend(srv.port, 'GET', `/Users/${me.json.Id}/Items/Resume`, { headers: { authorization: authz } });
  const showCards = oneShow.json.Items.filter((row) => row.SeriesName === 'Same Show');
  assert.strictEqual(showCards.length, 1, 'two paused episodes of one show are one Continue Watching card');
  assert.strictEqual(showCards[0].Name, 'Second', 'the card is the episode you touched last');
  assert.strictEqual(showCards[0].IndexNumber, 2);
  assert.strictEqual(resumed.UserData.PlaybackPositionTicks, 120 * 10000000);
  const again = await httpSend(srv.port, 'GET', `/Items/${localId}`, { headers: { authorization: authz } });
  assert.strictEqual(again.json.UserData.PlaybackPositionTicks, 120 * 10000000, 'the details page offers Resume');
  const triboonHome = await httpJson(srv.port, 'GET', `/api/watch?profile=${encodeURIComponent(appProfile.id)}`, null, admin);
  const mahourAtHome = triboonHome.json.find((row) => row.key === `local:${disk.json.id}:0`);
  assert.ok(mahourAtHome && mahourAtHome.position === 120, 'a pause in the Jellyfin app shows when you open Triboon');
  const browserWatch = await httpJson(srv.port, 'POST', '/api/watch', {
    key: `local:${disk.json.id}:3`,
    position: 90,
    duration: 3600,
    meta: { title: 'Zebra' },
  }, admin);
  assert.strictEqual(browserWatch.status, 200);
  const fromBrowser = await httpSend(srv.port, 'GET', `/Users/${me.json.Id}/Items/Resume`, { headers: { authorization: authz } });
  const zebraResume = fromBrowser.json.Items.find((row) => row.Name === 'Zebra');
  assert.ok(zebraResume, 'a pause in the browser shows on the Jellyfin continue watching row');
  assert.strictEqual(zebraResume.UserData.PlaybackPositionTicks, 90 * 10000000);
  assert.strictEqual(zebraResume.UserData.ItemId, zebraResume.Id);
  assert.match(zebraResume.UserData.Key, /^l[0-9a-f]{10}i3$/);
  const sameA = await httpJson(srv.port, 'POST', '/api/watch', {
    key: `local:${disk.json.id}:0`,
    position: 50,
    duration: 1000,
    meta: { title: 'Same Name', type: 'movie', year: 2024 },
  }, admin);
  const sameB = await httpJson(srv.port, 'POST', '/api/watch', {
    key: `local:${disk.json.id}:3`,
    position: 80,
    duration: 1000,
    meta: { title: 'Same Name', type: 'movie', year: 2020 },
  }, admin);
  assert.strictEqual(sameA.status, 200);
  assert.strictEqual(sameB.status, 200);
  const keptApart = await httpSend(srv.port, 'GET', `/Users/${me.json.Id}/Items/Resume`, { headers: { authorization: authz } });
  assert.ok(keptApart.json.Items.some((row) => row.Id === localId), 'a custom-library movie stays on Continue Watching');
  assert.ok(keptApart.json.Items.some((row) => row.Name === 'Zebra'),
    'two folder movies with the same saved title stay two Continue Watching cards');
  const artStamp = (await httpJson(srv.port, 'GET', '/api/watch', null, admin)).json.find((row) => row.key === `local:${disk.json.id}:3`);
  const artOnly = await httpJson(srv.port, 'POST', '/api/watch', {
    key: `local:${disk.json.id}:3`,
    position: 80,
    duration: 1000,
    artOnly: true,
    meta: { title: 'Zebra', poster: 'https://image.tmdb.org/t/p/w780/zebra.jpg' },
  }, admin);
  assert.strictEqual(artOnly.status, 200);
  const artAfter = (await httpJson(srv.port, 'GET', '/api/watch', null, admin)).json.find((row) => row.key === `local:${disk.json.id}:3`);
  assert.strictEqual(artAfter.updatedAt, artStamp.updatedAt, 'fixing a thumbnail does not reshuffle Continue Watching');
  assert.strictEqual(artAfter.meta.poster, 'https://image.tmdb.org/t/p/w780/zebra.jpg');

  const mountsBefore = srv.mounts.size;
  const live = await openJfSocket(srv.port, `/socket?api_key=${encodeURIComponent(token)}`);
  const hello = JSON.parse(live.first);
  assert.strictEqual(hello.MessageType, 'ForceKeepAlive', 'the phone is told how often to check in');
  assert.strictEqual(hello.Data, 60);
  assert.match(hello.MessageId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, 'Android TV closes if the hello has no id');
  const reply = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no keepalive')), 3000);
    live.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.MessageType !== 'KeepAlive') return;
      clearTimeout(timer);
      resolve(msg);
    });
    live.ws.send(JSON.stringify({ MessageType: 'KeepAlive' }));
    live.ws.send(JSON.stringify({ MessageType: 'Play', Data: { ItemIds: ['nope'] } }));
  });
  assert.strictEqual(reply.MessageType, 'KeepAlive');
  assert.match(reply.MessageId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  assert.strictEqual(srv.mounts.size, mountsBefore, 'a live-line play command does not start a movie');
  await new Promise((resolve) => {
    live.ws.addEventListener('close', () => resolve());
    live.ws.close();
  });
  await assert.rejects(openJfSocket(srv.port, '/socket?api_key=nope'), /closed|timeout/);
  const plain = await httpSend(srv.port, 'GET', '/socket', { headers: { authorization: authz } });
  assert.strictEqual(plain.status, 426, 'a normal page load is not the live line');
  const anonSocket = await httpSend(srv.port, 'GET', '/socket');
  assert.strictEqual(anonSocket.status, 401);
  const wired = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
  assert.match(wired, /attachJellyfinSocket\(server\)/, 'the live line stays wired to the server');

  const shut = await httpJson(srv.port, 'POST', '/api/settings', { jellyfinApps: false }, admin);
  assert.strictEqual(shut.status, 200);
  assert.strictEqual((await httpJson(srv.port, 'GET', '/api/settings', null, admin)).json.jellyfinApps, false);
  assert.strictEqual((await httpSend(srv.port, 'GET', '/System/Info/Public')).status, 404);
  await assert.rejects(openJfSocket(srv.port, `/socket?api_key=${encodeURIComponent(token)}`), /closed|timeout/);

  for (const route of JELLYFIN_ROUTES) {
    assert.ok(['public', 'user'].includes(route.auth), `jellyfin route ${route.re} declares auth`);
    assert.ok(srv.ROUTES.some((r) => r.re === route.re && r.m === route.m), 'the route table lists the jellyfin door');
  }
});

test('jellyfin lists every episode of a long local show, in season and episode order (F2-2)', async () => {
  assert.strictEqual((await httpJson(srv.port, 'POST', '/api/settings', { jellyfinApps: true }, admin)).status, 200);
  try {
  const lib = await httpJson(srv.port, 'POST', '/api/libraries', { name: 'Long Shows', kind: 'tv', path: 'C:\LongShows' }, admin);
  assert.strictEqual(lib.status, 200);
  const rows = [{ idx: 0, kind: 'show', title: 'Long Show', year: 2001 }];
  for (let i = 0; i < 150; i++) {
    const s = 1 + Math.floor(i / 22), e = (i % 22) + 1;
    rows.push({ idx: i + 1, kind: 'episode', title: `Ep ${i + 1}`, showIdx: 0, s, e, file: `C:\LongShows\Long Show\S${s}E${e}.mkv` });
  }
  const catalog = new LibraryDb(process.env.TRIBOON_DATA);
  catalog.replaceLibrary(lib.json.id, Date.now(), rows);
  catalog.close();
  const login = await httpSend(srv.port, 'POST', '/Users/AuthenticateByName', {
    headers: { 'content-type': 'application/json', authorization: 'MediaBrowser Client="Test", Device="PC", DeviceId="pc-f22", Version="1"' },
    body: JSON.stringify({ Username: 'owner', Pw: 'hunter22' }),
  });
  assert.strictEqual(login.status, 200);
  const authz = `MediaBrowser Client="Test", Device="PC", DeviceId="pc-f22", Version="1", Token="${login.json.AccessToken}"`;
  const me = await httpSend(srv.port, 'GET', '/Users/Me', { headers: { authorization: authz } });
  const shelf = await httpSend(srv.port, 'GET', `/Users/${me.json.Id}/Items?ParentId=l${lib.json.id}&IncludeItemTypes=Series&Recursive=true&Limit=10`, { headers: { authorization: authz } });
  assert.strictEqual(shelf.status, 200);
  const showId = shelf.json.Items[0].Id;
  const episodes = await httpSend(srv.port, 'GET', `/Shows/${showId}/Episodes`, { headers: { authorization: authz } });
  assert.strictEqual(episodes.status, 200);
  assert.strictEqual(episodes.json.Items.length, 150, 'every episode is listed, not the first 100 by title');
  const order = episodes.json.Items.map((row) => [row.ParentIndexNumber, row.IndexNumber]);
  const sorted = [...order].sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
  assert.deepStrictEqual(order, sorted, 'episodes come in season, then episode, order');
  const seasons = await httpSend(srv.port, 'GET', `/Shows/${showId}/Seasons`, { headers: { authorization: authz } });
  assert.strictEqual(seasons.status, 200);
  assert.strictEqual((seasons.json.Items || []).length, 7, 'all 7 seasons are listed');
  } finally {
    await httpJson(srv.port, 'POST', '/api/settings', { jellyfinApps: false }, admin);
  }
});

test('apple PWA manifest, safe-area tags, jellyfin 4K/Live TV settings, and /api/iptv/hls security boundaries', async () => {
  const before = await httpJson(srv.port, 'GET', '/api/settings', null, admin);
  assert.strictEqual(before.json.jellyfinAllow4k, false);
  assert.strictEqual(before.json.jellyfinLiveTv, false);
  await httpJson(srv.port, 'POST', '/api/settings', { jellyfinAllow4k: true, jellyfinLiveTv: true }, admin);
  const after = await httpJson(srv.port, 'GET', '/api/settings', null, admin);
  assert.strictEqual(after.json.jellyfinAllow4k, true);
  assert.strictEqual(after.json.jellyfinLiveTv, true);
  await httpJson(srv.port, 'POST', '/api/settings', { jellyfinAllow4k: false, jellyfinLiveTv: false }, admin);

  const manifest = await httpSend(srv.port, 'GET', '/manifest.webmanifest');
  assert.strictEqual(manifest.status, 200);
  assert.match(manifest.headers['content-type'], /application\/manifest\+json/);
  const mJson = JSON.parse(manifest.raw);
  assert.strictEqual(mJson.name, 'Triboon');
  assert.strictEqual(mJson.display, 'standalone');

  const home = await httpSend(srv.port, 'GET', '/');
  assert.strictEqual(home.status, 200);
  assert.match(home.raw, /apple-mobile-web-app-capable/);
  assert.match(home.raw, /apple-touch-icon" sizes="180x180" href="apple-touch-icon\.png"/);
  assert.match(home.raw, /manifest\.webmanifest/);
  assert.match(home.raw, /viewport-fit=cover/);
  assert.match(home.raw, /id="extPlayBtn"/);
  assert.match(home.raw, /id="tvSendBtn"/);
  assert.match(home.raw, /id="dSendTv"/);
  assert.match(home.raw, /id="ipadRailToggle"/);
  assert.match(home.raw, /id="video"[^>]+x-webkit-airplay="allow"/);
  assert.match(home.raw, /syncNativeIosFullscreenCaptions/);
  assert.match(home.raw, /webkitCurrentPlaybackTargetIsWireless[\s\S]+p\._textTrack\.mode/);
  assert.match(home.raw, /function updateAirPlayButton\(\)/);
  assert.match(home.raw, /hlsTranscodePlaybackUrl\(p, seekStart/);
  assert.match(home.raw, /v\.disableRemotePlayback = false/);

  // Square opaque icons exist and match declared sizes
  for (const [iconPath, dim] of [['/apple-touch-icon.png', 180], ['/icon-192.png', 192], ['/icon-512.png', 512]]) {
    const ic = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: srv.port, path: iconPath, method: 'GET' }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, buf: Buffer.concat(chunks) }));
      });
      req.on('error', reject);
      req.end();
    });
    assert.strictEqual(ic.status, 200, `${iconPath} served`);
    assert.strictEqual(ic.buf.readUInt32BE(16), dim, `${iconPath} width=${dim}`);
    assert.strictEqual(ic.buf.readUInt32BE(20), dim, `${iconPath} height=${dim}`);
  }

  const anonHls = await httpSend(srv.port, 'GET', '/api/iptv/hls/0/index.m3u8');
  assert.strictEqual(anonHls.status, 401);
  const badFile = await httpSend(srv.port, 'GET', `/api/iptv/hls/0/..%2F..%2Fetc%2Fpasswd?t=${encodeURIComponent(admin)}`);
  assert.ok([401, 404].includes(badFile.status));

  // Play on TV (Triboon Connect): per-account discovery, command handoff, drain, and strict cross-user isolation
  const inv2 = await httpJson(srv.port, 'POST', '/api/invites', { policy: {} }, admin);
  const user2Res = await httpJson(srv.port, 'POST', '/api/invite/accept', { token: inv2.json.token, name: 'otheruser', password: 'other-user-pass1' });
  const otherTok = user2Res.json.token;

  await httpJson(srv.port, 'POST', '/api/presence', {
    deviceId: 'shield-tv-1', deviceName: 'NVIDIA Shield', state: 'browsing', view: 'home', isTv: true,
  }, admin);
  await httpJson(srv.port, 'POST', '/api/presence', {
    deviceId: 'iphone-1', deviceName: 'iPhone', state: 'browsing', view: 'detail', isTv: false,
  }, admin);
  await httpJson(srv.port, 'POST', '/api/presence', {
    deviceId: 'other-tv-1', deviceName: 'Other User TV', state: 'browsing', view: 'home', isTv: true,
  }, otherTok);

  // Admin from iPhone sees only admin's Shield (excludes self and otheruser's TV)
  const tAdmin = await httpJson(srv.port, 'GET', '/api/remote/targets?deviceId=iphone-1', null, admin);
  assert.strictEqual(tAdmin.status, 200);
  assert.strictEqual(tAdmin.json.targets.length, 1);
  assert.strictEqual(tAdmin.json.targets[0].deviceId, 'shield-tv-1');
  assert.strictEqual(tAdmin.json.targets[0].isTv, true);

  // Other user cannot see or command admin's Shield
  const tOther = await httpJson(srv.port, 'GET', '/api/remote/targets?deviceId=other-tv-1', null, otherTok);
  assert.strictEqual(tOther.status, 200);
  assert.strictEqual(tOther.json.targets.length, 0);
  const hijack = await httpJson(srv.port, 'POST', '/api/remote/send', {
    targetDeviceId: 'shield-tv-1', action: 'play_live', chid: 'default:1',
  }, otherTok);
  assert.strictEqual(hijack.status, 404, 'cross-user remote send must fail closed');

  // Invalid action rejected
  const badAct = await httpJson(srv.port, 'POST', '/api/remote/send', {
    targetDeviceId: 'shield-tv-1', action: 'exec_shell',
  }, admin);
  assert.strictEqual(badAct.status, 400);

  // Valid VOD + Live + control commands round-trip and drain once on poll
  const sendVod = await httpJson(srv.port, 'POST', '/api/remote/send', {
    targetDeviceId: 'shield-tv-1', fromDeviceId: 'iphone-1', fromName: 'iPhone',
    action: 'play_vod', item: { key: 'tmdb:movie:550', type: 'movie', tmdbId: 550, title: 'Fight Club', resume: 120 },
  }, admin);
  assert.strictEqual(sendVod.status, 200);
  assert.strictEqual(sendVod.json.ok, true);
  const sendLive = await httpJson(srv.port, 'POST', '/api/remote/send', {
    targetDeviceId: 'shield-tv-1', fromDeviceId: 'iphone-1', fromName: 'iPhone',
    action: 'play_live', chid: 'default:7', channel: 7, title: 'News HD',
  }, admin);
  assert.strictEqual(sendLive.status, 200);
  const sendSeek = await httpJson(srv.port, 'POST', '/api/remote/send', {
    targetDeviceId: 'shield-tv-1', action: 'seek', delta: 30,
  }, admin);
  assert.strictEqual(sendSeek.status, 200);

  const poll1 = await httpJson(srv.port, 'GET', '/api/remote/poll?deviceId=shield-tv-1', null, admin);
  assert.strictEqual(poll1.status, 200);
  assert.strictEqual(poll1.json.commands.length, 3);
  assert.strictEqual(poll1.json.commands[0].action, 'play_vod');
  assert.strictEqual(poll1.json.commands[0].item.resume, 120);
  assert.strictEqual(poll1.json.commands[1].action, 'play_live');
  assert.strictEqual(poll1.json.commands[1].chid, 'default:7');
  assert.strictEqual(poll1.json.commands[2].action, 'seek');
  assert.strictEqual(poll1.json.commands[2].delta, 30);

  // Second poll is empty (commands drained cleanly)
  const poll2 = await httpJson(srv.port, 'GET', '/api/remote/poll?deviceId=shield-tv-1', null, admin);
  assert.strictEqual(poll2.status, 200);
  assert.strictEqual(poll2.json.commands.length, 0);

  // Offline presence cleans up device so it disappears from targets
  await httpJson(srv.port, 'POST', '/api/presence', { deviceId: 'shield-tv-1', state: 'offline' }, admin);
  const tAfter = await httpJson(srv.port, 'GET', '/api/remote/targets?deviceId=iphone-1', null, admin);
  assert.strictEqual(tAfter.json.targets.length, 0);
});

test('jellyfin door closes with the server', async () => {
  if (srv) await srv.shutdown();
  // The live line finishes closing a moment later. Quitting in that moment
  // crashes the Windows check, so this wait stays.
  await new Promise((resolve) => setTimeout(resolve, 50));
});

// Drives the door with stand-in helpers, so a usenet play needs no provider.
let fakeMounts = 0;
function fakeDoor(extra = {}) {
  const calls = { play: 0, prepare: 0, saved: [], order: [], specs: [] };
  const live = new Set(extra.live || []);
  const shows = extra.shows || {};
  const doorSettings = { jellyfinApps: true, ...(extra.settings || {}) };
  bindJellyfin({
    settings: { get: () => doorSettings, peek: () => doorSettings },
    auth: {},
    send: (res, status, body, headers) => { res.status = status; res.body = body; res.headers = headers; },
    readJson: async (req) => req.body || {},
    throttled: () => false,
    clientIp: () => '127.0.0.1',
    tmdb: {
      get: async (p) => {
        if (p.startsWith('/movie/550')) return { id: 550, title: 'Fight Club', release_date: '1999-10-15', runtime: 139 };
        if (shows[p]) return shows[p];
        return null;
      },
    },
    jellyfinStream: (id) => (live.has(id) ? {
      hlsUrl: `/api/hls/${id}?t=x`, remuxUrl: '', streamUrl: `/api/stream/${id}?t=x`, name: 'Movie.1080p.mkv', size: 2e9,
    } : null),
    jellyfinMarkDirect: (id, on) => { calls.direct = { id, on }; },
    jellyfinPrepare: async (_ctx, spec) => {
      calls.prepare += 1;
      calls.specs.push({ kind: 'prepare', ...(spec || {}) });
      calls.order.push('prepare');
      if (extra.prepareMs) await new Promise((r) => setTimeout(r, extra.prepareMs));
      calls.order.push('prepared');
    },
    jellyfinPlay: async (_ctx, spec) => {
      calls.play += 1;
      calls.specs.push({ kind: 'play', ...(spec || {}) });
      calls.order.push('play');
      fakeMounts += 1;
      const id = `mount${fakeMounts}`;
      calls.mounts = [...(calls.mounts || []), id];
      live.add(id);
      return { status: 200, body: {
        id, hlsUrl: `/api/hls/${id}?t=x`, streamUrl: `/api/stream/${id}?t=x`,
        name: 'Movie.1080p.mkv', size: 2e9, sessionId: `s${calls.play}`,
      } };
    },
    jellyfinSubtitleStreams: extra.subs ? async (_ctx, _id, start) => [{ Index: start, Type: 'Subtitle', Codec: 'webvtt', Language: 'en', IsExternal: true, DeliveryMethod: 'External' }] : undefined,
    jellyfinTracks: extra.tracks,
    jellyfinWatchGet: () => ({}),
    jellyfinWatchSave: (_ctx, key, patch) => calls.saved.push({ key, ...patch }),
    ...(extra.deps || {}),
  });
  const call = async (kind, method, p, { body, headers } = {}) => {
    const url = new URL(`http://x${p}`);
    const matchMethod = method === 'HEAD' ? 'GET' : method;
    const route = JELLYFIN_ROUTES.find((r) => r.kind === kind && r.m === matchMethod && r.re.test(url.pathname.toLowerCase()));
    assert.ok(route, `route for ${method} ${p}`);
    const res = {
      raw: '',
      writeHead(status, h) { res.status = status; res.headers = h; },
      end(chunk) { if (chunk != null) res.raw += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk); },
    };
    const ctx = {
      req: { method, headers: headers || {}, body },
      res,
      url,
      m: route.re.exec(url.pathname.toLowerCase()),
      kind,
      user: { id: 'u1', role: 'user', ...(extra.user || {}) },
    };
    await route.h(ctx);
    return res;
  };
  return { calls, live, call };
}

test('jellyfin CORS lets a browser app unheart and reflects asked headers', () => {
  const plain = jellyfinCors();
  assert.match(plain['access-control-allow-methods'], /\bDELETE\b/, 'unfavorite is a DELETE');
  for (const name of ['X-Emby-Client', 'X-Emby-Device-Name', 'X-Emby-Device-Id', 'X-Emby-Client-Version', 'X-MediaBrowser-Token', 'X-Emby-Authorization']) {
    assert.ok(plain['access-control-allow-headers'].includes(name), `${name} is allowed`);
  }
  const asked = jellyfinCors({ headers: { 'access-control-request-headers': 'x-emby-authorization, x-custom-thing' } });
  assert.strictEqual(asked['access-control-allow-headers'], 'x-emby-authorization, x-custom-thing');
  const junk = jellyfinCors({ headers: { 'access-control-request-headers': 'bad\r\nheader: x' } });
  assert.strictEqual(junk['access-control-allow-headers'], plain['access-control-allow-headers'], 'a broken ask falls back to the list');
});

test('jellyfin sign-in token works with or without quotes', () => {
  const quoted = jellyfinToken({ headers: { authorization: 'MediaBrowser Client="Roku", Token="abc123"' }, url: '/' });
  assert.strictEqual(quoted, 'abc123');
  const bare = jellyfinToken({ headers: { authorization: 'MediaBrowser Client="Roku", Token=abc123, Device="x"' }, url: '/' });
  assert.strictEqual(bare, 'abc123');
  const last = jellyfinToken({ headers: { 'x-emby-authorization': 'MediaBrowser Token=zz9' }, url: '/' });
  assert.strictEqual(last, 'zz9');
});

test('jellyfin second PlaybackInfo with the movie id reuses the live mount', async () => {
  const door = fakeDoor();
  const first = await door.call('playback', 'POST', '/Items/m550/PlaybackInfo', { body: { MediaSourceId: 'm550' } });
  assert.strictEqual(first.status, 200);
  assert.strictEqual(door.calls.play, 1);
  assert.strictEqual(first.body.MediaSources[0].Id, 'm550', 'the TV crashes unless the id it sent comes back');
  const again = await door.call('playback', 'POST', '/Items/m550/PlaybackInfo', { body: { MediaSourceId: 'm550', AudioStreamIndex: 1 } });
  assert.strictEqual(again.status, 200);
  assert.strictEqual(door.calls.play, 1, 'an audio switch must not start a second usenet search');
  assert.strictEqual(again.body.MediaSources[0].Id, 'm550');
  const [firstMount] = door.calls.mounts;
  assert.ok(again.body.MediaSources[0].TranscodingUrl.includes(`/api/hls/${firstMount}/`));
  door.live.delete(firstMount);
  const gone = await door.call('playback', 'POST', '/Items/m550/PlaybackInfo', { body: { MediaSourceId: 'm550' } });
  assert.strictEqual(gone.status, 200);
  assert.strictEqual(door.calls.play, 2, 'a mount that is gone plays again');
  assert.ok(gone.body.MediaSources[0].TranscodingUrl.includes(`/api/hls/${door.calls.mounts[1]}/`));
  assert.strictEqual(gone.body.MediaSources[0].Id, 'm550');
});

test('jellyfin PlaybackInfo never waits behind a slow details warm-up', async () => {
  const door = fakeDoor({ prepareMs: 5000 });
  const started = Date.now();
  const res = await door.call('playback', 'POST', '/Items/m550/PlaybackInfo', { body: {} });
  assert.strictEqual(res.status, 200);
  assert.ok(Date.now() - started < 2000, 'play answers without waiting on the one-at-a-time warm-up');
  assert.strictEqual(door.calls.play, 1);
  assert.strictEqual(door.calls.prepare, 0, 'play joins a running warm-up itself; it does not start a second walk');
});

test('jellyfin PlaybackInfo says which caption is on, or -1', async () => {
  const door = fakeDoor({ subs: true });
  const off = await door.call('playback', 'POST', '/Items/m550/PlaybackInfo', { body: {} });
  assert.strictEqual(off.body.MediaSources[0].DefaultSubtitleStreamIndex, -1, 'no caption asked is -1, never missing');
  const sub = off.body.MediaSources[0].MediaStreams.find((row) => row.Type === 'Subtitle');
  assert.ok(sub);
  const on = await door.call('playback', 'POST', '/Items/m550/PlaybackInfo', { body: { MediaSourceId: 'm550', SubtitleStreamIndex: sub.Index } });
  assert.strictEqual(on.body.MediaSources[0].DefaultSubtitleStreamIndex, sub.Index);
  const missing = await door.call('playback', 'POST', '/Items/m550/PlaybackInfo', { body: { MediaSourceId: 'm550', SubtitleStreamIndex: 99 } });
  assert.strictEqual(missing.body.MediaSources[0].DefaultSubtitleStreamIndex, -1, 'a caption that is not there is off');
});

test('jellyfin audio switch mid-movie keeps the minute from PositionTicks', async () => {
  const door = fakeDoor();
  const body = await door.call('playback', 'POST', '/Items/m550/PlaybackInfo', { body: { MediaSourceId: 'm550', positionticks: 900 * 10000000 } });
  assert.match(body.body.MediaSources[0].TranscodingUrl, /start=900/);
  const query = await door.call('playback', 'POST', '/Items/m550/PlaybackInfo?PositionTicks=1200000000', { body: { MediaSourceId: 'm550' } });
  assert.match(query.body.MediaSources[0].TranscodingUrl, /start=120/);
  const both = await door.call('playback', 'POST', '/Items/m550/PlaybackInfo', { body: { MediaSourceId: 'm550', StartTimeTicks: 300 * 10000000, PositionTicks: 900 * 10000000 } });
  assert.match(both.body.MediaSources[0].TranscodingUrl, /start=300/, 'StartTimeTicks still wins when sent');
});

test('jellyfin usenet PlaybackInfo lists the real audio tracks once probed', async () => {
  const tracks = { video: [{ codec: 'hevc', height: 1080 }], audio: [{ codec: 'eac3', lang: 'eng', channels: 6 }, { codec: 'aac', lang: 'fre', title: 'French', channels: 2 }] };
  const door = fakeDoor({ tracks: async () => tracks });
  const res = await door.call('playback', 'POST', '/Items/m550/PlaybackInfo', { body: { MediaSourceId: 'm550', AudioStreamIndex: 2 } });
  const audio = res.body.MediaSources[0].MediaStreams.filter((row) => row.Type === 'Audio');
  assert.deepStrictEqual(audio.map((row) => row.Index), [1, 2]);
  assert.strictEqual(audio[1].DisplayTitle, 'French');
  assert.strictEqual(res.body.MediaSources[0].DefaultAudioStreamIndex, 2);
  assert.match(res.body.MediaSources[0].TranscodingUrl, /audio=1&/, 'the second audio row is the second track in the file');
  const slow = fakeDoor({ tracks: () => new Promise(() => {}) });
  const t0 = Date.now();
  const placeholder = await slow.call('playback', 'POST', '/Items/m550/PlaybackInfo', { body: {} });
  assert.ok(Date.now() - t0 < 3000, 'a slow probe does not hold up play');
  assert.strictEqual(placeholder.body.MediaSources[0].MediaStreams.filter((row) => row.Type === 'Audio').length, 1);
});

test('jellyfin all-episodes list is not cut at 12 seasons', async () => {
  const shows = { '/tv/77': { name: 'Long Show', seasons: Array.from({ length: 15 }, (_, i) => ({ season_number: i + 1 })) } };
  for (let s = 1; s <= 15; s++) shows[`/tv/77/season/${s}`] = { episodes: [{ episode_number: 1 }, { episode_number: 2 }, { episode_number: 3 }] };
  const door = fakeDoor({ shows });
  const all = await door.call('episodes', 'GET', '/Shows/t77/Episodes');
  assert.strictEqual(all.status, 200);
  assert.strictEqual(all.body.TotalRecordCount, 45);
  assert.strictEqual(all.body.Items.length, 45, 'season 13 to 15 are there too');
  const page = await door.call('episodes', 'GET', '/Shows/t77/Episodes?StartIndex=40&Limit=3');
  assert.strictEqual(page.body.Items.length, 3);
  assert.strictEqual(page.body.StartIndex, 40);
});

test('jellyfin movies and episodes carry a local source so a second play cannot crash Android TV', async () => {
  const shows = {
    '/tv/77': { name: 'Show', seasons: [{ season_number: 1 }] },
    '/tv/77/season/1': { episodes: [{ episode_number: 1 }, { episode_number: 2 }] },
    '/movie/550?append_to_response=credits,release_dates': { id: 550, title: 'Fight Club', release_date: '1999-10-15', runtime: 139 },
    '/tv/77?append_to_response=credits,content_ratings': { id: 77, name: 'Show', seasons: [{ season_number: 1 }] },
  };
  const door = fakeDoor({ shows });
  const eps = await door.call('episodes', 'GET', '/Shows/t77/Episodes');
  const movie = await door.call('item', 'GET', '/Items/m550');
  assert.strictEqual(movie.status, 200, JSON.stringify(movie.body));
  for (const item of [...eps.body.Items, movie.body]) {
    const src = item.MediaSources && item.MediaSources[0];
    assert.ok(src, `${item.Name || item.Id} has a source for the remembered audio language`);
    assert.strictEqual(src.Id, item.Id, 'PlaybackInfo echoes this id back');
    assert.strictEqual(src.Protocol, 'File');
    assert.strictEqual(src.IsRemote, false, 'Android TV drops remote sources');
    assert.ok(Array.isArray(src.MediaStreams) && src.MediaStreams.some((row) => row.Type === 'Audio'));
  }
  const show = await door.call('item', 'GET', '/Items/t77');
  assert.strictEqual(show.body.MediaSources, undefined, 'a show is not playable');
});

test('jellyfin playback start saves the minute like a progress report', async () => {
  const route = JELLYFIN_ROUTES.find((r) => r.m === 'POST' && r.re.test('/sessions/playing'));
  assert.strictEqual(route.kind, 'progress');
  const door = fakeDoor();
  const res = await door.call('progress', 'POST', '/Sessions/Playing', { body: { ItemId: 'm551', PositionTicks: 300 * 10000000 } });
  assert.strictEqual(res.status, 204);
  assert.strictEqual(door.calls.saved.length, 1);
  assert.strictEqual(door.calls.saved[0].position, 300);
  const empty = await door.call('progress', 'POST', '/Sessions/Playing', { body: { ItemId: 'm551', PositionTicks: 0 } });
  assert.strictEqual(empty.status, 204);
  assert.strictEqual(door.calls.saved.length, 1, 'a start at 0:00 does not overwrite the saved minute');
});

const TV_PROFILE = {
  MaxStreamingBitrate: 120000000,
  DirectPlayProfiles: [{ Type: 'Video', Container: 'mkv,mp4', VideoCodec: 'h264,hevc', AudioCodec: 'aac,ac3,eac3' }],
  CodecProfiles: [{
    Type: 'Video', Codec: 'hevc',
    Conditions: [{ Condition: 'EqualsAny', Property: 'VideoRangeType', Value: 'SDR|HDR10', IsRequired: false }],
  }],
};
const H264_FILE = {
  format: 'matroska,webm', bitRate: 9000000, duration: 2700,
  video: [{ codec: 'h264', profile: 'High', height: 1080, width: 1920, bitDepth: 8, level: 41, rangeType: 'SDR' }],
  audio: [{ codec: 'eac3', profile: '', lang: 'eng', channels: 6 }],
};

test('jellyfin app plays the original 1080p file when its own player can', async () => {
  const door = fakeDoor({ tracks: async () => H264_FILE });
  const res = await door.call('playback', 'POST', '/Items/m550/PlaybackInfo', {
    body: { MediaSourceId: 'm550', DeviceProfile: TV_PROFILE, StartTimeTicks: 2400 * 10000000 },
  });
  const src = res.body.MediaSources[0];
  assert.strictEqual(src.SupportsDirectPlay, true, 'no re-encode for a file the TV plays itself');
  assert.strictEqual(src.Container, 'mkv');
  assert.strictEqual(src.Bitrate, 9000000);
  assert.strictEqual(src.Size, 2e9);
  assert.strictEqual(src.Id, 'm550', 'Android TV still needs its own id back');
  assert.strictEqual(src.IsRemote, false);
  assert.ok(src.TranscodingUrl.includes('/api/hls/'), 'the encoded copy stays as the backup');
  assert.deepStrictEqual(door.calls.direct, { id: door.calls.mounts[0], on: true }, 'captions skip the encoded clock');
  assert.strictEqual(progressSeconds('u1', 'm550', 600), 600, 'the original file reports the real minute, so no resume shift');
  const video = src.MediaStreams.find((row) => row.Type === 'Video');
  assert.strictEqual(video.Width, 1920);
  assert.strictEqual(video.BitDepth, 8);
  assert.strictEqual(video.VideoRangeType, 'SDR');
});

test('jellyfin keeps the encoded copy when the app cannot play the file', async () => {
  const cases = [
    ['no profile sent', H264_FILE, {}],
    ['audio the TV lacks', { ...H264_FILE, audio: [{ codec: 'dts', channels: 6 }] }, { DeviceProfile: TV_PROFILE }],
    ['over the app bitrate', H264_FILE, { DeviceProfile: { ...TV_PROFILE, MaxStreamingBitrate: 4000000 } }],
    ['Dolby Vision on a TV without it', {
      ...H264_FILE, video: [{ codec: 'hevc', height: 1080, bitDepth: 10, rangeType: 'DOVI' }],
    }, { DeviceProfile: TV_PROFILE }],
    ['the app asked for the encoded copy', H264_FILE, { DeviceProfile: TV_PROFILE, EnableDirectPlay: false }],
    ['container the TV lacks', { ...H264_FILE, format: 'avi' }, { DeviceProfile: TV_PROFILE }],
  ];
  for (const [why, file, body] of cases) {
    const door = fakeDoor({ tracks: async () => file });
    const res = await door.call('playback', 'POST', '/Items/m550/PlaybackInfo', { body: { MediaSourceId: 'm550', ...body } });
    const src = res.body.MediaSources[0];
    assert.strictEqual(src.SupportsDirectPlay, false, why);
    assert.strictEqual(src.Container, 'mp4', why);
    assert.ok(src.TranscodingUrl.includes('/api/hls/'), why);
  }
  const hdr = fakeDoor({ tracks: async () => ({ ...H264_FILE, video: [{ codec: 'hevc', height: 1080, bitDepth: 10, rangeType: 'HDR10' }] }) });
  const ok = await hdr.call('playback', 'POST', '/Items/m550/PlaybackInfo', { body: { DeviceProfile: TV_PROFILE } });
  assert.strictEqual(ok.body.MediaSources[0].SupportsDirectPlay, true, 'HDR10 is on the TV list');
});

test('jellyfin static stream hands the app the ranged original file', async () => {
  const door = fakeDoor({ tracks: async () => H264_FILE });
  await door.call('playback', 'POST', '/Items/m550/PlaybackInfo', { body: { MediaSourceId: 'm550', DeviceProfile: TV_PROFILE } });
  const res = await door.call('video', 'GET', '/Videos/m550/stream.mkv?Static=true&MediaSourceId=m550', { headers: { host: 'tv.local:7777' } });
  assert.strictEqual(res.status, 302);
  assert.match(res.headers.location, new RegExp(`/api/stream/${door.calls.mounts[0]}\\?t=x$`));
  assert.strictEqual(door.calls.play, 1, 'the file the TV asks for is the mount PlaybackInfo already opened');
  const cold = fakeDoor();
  const fresh = await cold.call('video', 'GET', '/Videos/m550/stream?static=true&mediaSourceId=m550');
  assert.strictEqual(fresh.status, 302);
  assert.match(fresh.headers.location, /\/api\/stream\/mount\d+\?t=x$/);
  assert.strictEqual(cold.calls.play, 1);
  const encoded = await cold.call('video', 'GET', '/Videos/m550/stream?mediaSourceId=m550');
  assert.match(encoded.headers.location, /\/api\/hls\//, 'without static the app still gets the encoded copy');
});

test('jellyfin answers the lists Roku reads right before play', async () => {
  const door = fakeDoor();
  const trailers = await door.call('emptyList', 'GET', '/Items/m550/LocalTrailers');
  assert.strictEqual(trailers.status, 200);
  assert.deepStrictEqual(trailers.body, []);
  const userTrailers = await door.call('emptyList', 'GET', '/Users/u1u1/Items/m550/LocalTrailers');
  assert.deepStrictEqual(userTrailers.body, []);
  const images = await door.call('emptyList', 'GET', '/Items/m550/Images');
  assert.deepStrictEqual(images.body, []);
  const parts = await door.call('emptyItemPage', 'GET', '/Videos/m550/AdditionalParts');
  assert.strictEqual(parts.status, 200);
  assert.strictEqual(parts.body.TotalRecordCount, 0);
  assert.deepStrictEqual(parts.body.Items, []);
  const enc = await door.call('encodingConfig', 'GET', '/System/Configuration/Encoding');
  assert.strictEqual(enc.status, 200);
  assert.ok(JELLYFIN_ROUTES.some((r) => r.kind === 'shelf' && r.re.test('/items/')), 'Roku favorites ask /Items/ with a slash');
});

test('jellyfin cross-platform: ping, branding css, transcoding policy, query PlaybackInfo, Roku SRT, stop teardown, and Tizen/iOS direct play', async () => {
  const door = fakeDoor({
    subs: true,
    tracks: async () => ({
      ...H264_FILE,
      audio: [
        { codec: 'aac', channels: 2, lang: 'en', title: 'English' },
        { codec: 'aac', channels: 2, lang: 'fa', title: 'Persian' },
      ],
    }),
  });
  // Patch stop hook + subtitle body on the fake door deps.
  const rokuProfile = {
    ...TV_PROFILE,
    SubtitleProfiles: [{ Format: 'srt', Method: 'External' }],
  };
  assert.strictEqual(
    jellyfinToken({ headers: { 'x-mediabrowser-token': 'mb-tok' }, url: '/' }),
    'mb-tok',
    'X-MediaBrowser-Token is accepted'
  );
  assert.strictEqual(
    jellyfinToken({
      headers: {
        authorization: 'MediaBrowser Client="Tizen", Device="Samsung"',
        'x-emby-authorization': 'MediaBrowser Token="emby-tok"',
      },
      url: '/',
    }),
    'emby-tok',
    'Authorization without Token= falls through to X-Emby-Authorization'
  );

  // Ping & Branding CSS
  const ping = await door.call('ping', 'GET', '/System/Ping');
  assert.strictEqual(ping.status, 200);
  assert.strictEqual(ping.raw || JSON.stringify(ping.body), '"Jellyfin Server"');
  const css = await door.call('brandingCss', 'GET', '/Branding/Css');
  assert.strictEqual(css.status, 200);
  assert.match(css.headers['content-type'], /text\/css/);
  const defaultPrefs = await door.call('displayPrefs', 'GET', '/DisplayPreferences/usersettings');
  assert.strictEqual(defaultPrefs.body.CustomPrefs.useEpisodeImagesInNextUpAndResume, 'true');

  // User.Policy enables transcoding & remuxing for Tizen/Web/iOS/Roku fallback
  const me = await door.call('me', 'GET', '/Users/Me');
  assert.strictEqual(me.body.Policy.EnableVideoPlaybackTranscoding, true);
  assert.strictEqual(me.body.Policy.EnableAudioPlaybackTranscoding, true);
  assert.strictEqual(me.body.Policy.EnablePlaybackRemuxing, true);

  // IsPlayback=false must NOT trigger a Usenet mount
  const probeOnly = await door.call('playback', 'POST', '/Items/m550/PlaybackInfo?IsPlayback=false', { body: {} });
  assert.strictEqual(probeOnly.status, 200);
  assert.strictEqual(door.calls.play, 0, 'IsPlayback=false detail probe must not mount Usenet');

  // Query-string AudioStreamIndex + MediaSourceId + Roku SRT subtitle format
  const rokuPlay = await door.call('playback', 'POST', '/Items/m550/PlaybackInfo?AudioStreamIndex=2&MediaSourceId=m550', {
    body: { DeviceProfile: rokuProfile },
  });
  assert.strictEqual(rokuPlay.status, 200);
  const rSrc = rokuPlay.body.MediaSources[0];
  assert.strictEqual(rSrc.Id, 'm550');
  assert.strictEqual(rSrc.DefaultAudioStreamIndex, 2, 'query-string AudioStreamIndex selects track 2');
  assert.match(rSrc.TranscodingUrl, /audio=1/, 'audio=1 maps to the second audio track');
  const rSub = (rSrc.MediaStreams || []).find((s) => s.Type === 'Subtitle');
  assert.ok(rSub, 'Roku gets subtitle stream');
  assert.strictEqual(rSub.Codec, 'srt', 'Roku SRT-only profile gets srt codec');
  assert.match(rSub.DeliveryUrl, /\/stream\.srt(?:\?|$)/, 'Roku SRT-only profile gets .srt delivery url');

  // SRT conversion must preserve the end timestamp after "-->" while stripping trailing VTT cue settings
  const srtDoor = fakeDoor({
    subs: true,
    tracks: async () => H264_FILE,
    deps: {
      jellyfinSubtitleBody: async () => 'WEBVTT\n\n00:00:01.000 --> 00:00:04.500 align:start position:10%\nHello world\n\n01:02.250 --> 01:05.750\nShort format\n',
    },
  });
  const srtRes = await srtDoor.call('subtitle', 'GET', '/videos/m550/mount1/subtitles/2/stream.srt');
  assert.strictEqual(srtRes.status, 200);
  assert.match(srtRes.raw, /1\n00:00:01,000 --> 00:00:04,500\nHello world/);
  assert.match(srtRes.raw, /2\n00:01:02,250 --> 00:01:05,750\nShort format/);
  assert.doesNotMatch(srtRes.raw, /align:start/);

  // Tizen, iOS Swiftfin, and Jellyfin Desktop (Windows/Mac libmpv) evaluate Direct Play instead of being misclassified as desktop browsers
  for (const ua of [
    'Mozilla/5.0 (SMART-TV; LINUX; Tizen 6.5) AppleWebKit/537.36 Chrome/85.0 Safari/537.36',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1',
    'JellyfinDesktop/2.1.0-pre2 (Winnt; x86_64) Chrome/130.0.0.0',
    'JellyfinDesktop/2.1.0 (Darwin; arm64) Chrome/130.0.0.0',
  ]) {
    const dp = await door.call('playback', 'POST', '/Items/m550/PlaybackInfo', {
      headers: { 'user-agent': ua },
      body: { MediaSourceId: 'm550', DeviceProfile: TV_PROFILE },
    });
    assert.strictEqual(dp.body.MediaSources[0].SupportsDirectPlay, true, `Direct Play allowed for ${ua}`);
  }

  // HEAD on BitrateTest sends empty body
  const headBitrate = await door.call('bitrate', 'HEAD', '/Playback/BitrateTest?Size=4096');
  assert.strictEqual(headBitrate.status, 200);
  assert.strictEqual(headBitrate.raw, '', 'HEAD must not write a response body');

  // New routes are registered with explicit auth
  assert.ok(JELLYFIN_ROUTES.some((r) => r.m === 'POST' && r.re.test('/users/authenticatewithquickconnect') && r.auth === 'public'));
  assert.ok(JELLYFIN_ROUTES.some((r) => r.m === 'GET' && r.re.test('/items/m550/playbackinfo') && r.auth === 'user'));
  assert.ok(JELLYFIN_ROUTES.some((r) => r.m === 'DELETE' && r.re.test('/videos/activeencodings') && r.kind === 'stopEncodings'));
  assert.ok(JELLYFIN_ROUTES.some((r) => r.m === 'POST' && r.re.test('/sessions/playing/stopped') && r.kind === 'stopped'));
  assert.ok(JELLYFIN_ROUTES.some((r) => r.m === 'GET' && r.re.test('/users/1234/items/m550/similar') && r.auth === 'user'));
  assert.ok(JELLYFIN_ROUTES.some((r) => r.m === 'GET' && r.re.test('/users/1234/items/m550/thememedia') && r.auth === 'user'));
  assert.ok(JELLYFIN_ROUTES.some((r) => r.m === 'GET' && r.re.test('/livetv/info') && r.auth === 'user'));
  assert.ok(JELLYFIN_ROUTES.some((r) => r.m === 'GET' && r.re.test('/livetv/guideinfo') && r.auth === 'user'));
  assert.ok(JELLYFIN_ROUTES.some((r) => r.m === 'GET' && r.re.test('/livetv/channels') && r.auth === 'user'));
  assert.ok(JELLYFIN_ROUTES.some((r) => r.m === 'POST' && r.re.test('/livetv/programs') && r.auth === 'user'));
  assert.ok(JELLYFIN_ROUTES.some((r) => r.m === 'POST' && r.re.test('/livetv/livestreams/open') && r.auth === 'user'));
});

test('jellyfin 4K opt-in respects client capability, Infuse Direct Mode, and AV1/TrueHD/EAC3 matching', async () => {
  const uhdTracks = {
    format: 'matroska,webm',
    video: [{ codec: 'av1', height: 2160, width: 3840, bitDepth: 10, rangeType: 'HDR10' }],
    audio: [{ codec: 'eac3', lang: 'eng', channels: 6 }],
  };
  const fourKProfile = {
    MaxStreamingBitrate: 120000000,
    DirectPlayProfiles: [{ Type: 'Video', Container: 'mkv,mp4', VideoCodec: 'h264,hevc,av01', AudioCodec: 'aac,ac3,ec3,truehd,dtshd' }],
    CodecProfiles: [{ Type: 'Video', Codec: 'av1', Conditions: [{ Condition: 'LessThanEqual', Property: 'Width', Value: '3840' }] }],
  };
  const hdOnlyProfile = {
    MaxStreamingBitrate: 40000000,
    DirectPlayProfiles: [{ Type: 'Video', Container: 'mkv,mp4', VideoCodec: 'h264,hevc', AudioCodec: 'aac,ac3' }],
    CodecProfiles: [{ Type: 'Video', Codec: 'h264,hevc', Conditions: [{ Condition: 'LessThanEqual', Property: 'Width', Value: '1920' }] }],
  };

  // Default OFF: even a 4K Apple TV Swiftfin profile gets allow4k: false
  const offDoor = fakeDoor({ tracks: async () => uhdTracks });
  await offDoor.call('playback', 'POST', '/Items/m550/PlaybackInfo', {
    headers: { 'user-agent': 'Swiftfin/1.2 (AppleTV)' },
    body: { DeviceProfile: fourKProfile },
  });
  assert.strictEqual(offDoor.calls.specs.at(-1).allow4k, false, '4K stays off until jellyfinAllow4k is enabled');

  // Opted ON: 4K native client gets allow4k: true and AV1/EAC3 direct play
  const onDoor = fakeDoor({ settings: { jellyfinAllow4k: true }, tracks: async () => uhdTracks });
  const swift = await onDoor.call('playback', 'POST', '/Items/m550/PlaybackInfo', {
    headers: { 'user-agent': 'Swiftfin/1.2 (AppleTV)' },
    body: { DeviceProfile: fourKProfile },
  });
  assert.strictEqual(onDoor.calls.specs.at(-1).allow4k, true, '4K Apple TV Swiftfin gets allow4k when enabled');
  assert.strictEqual(swift.body.MediaSources[0].SupportsDirectPlay, true, 'AV1/EAC3 aliases match DirectPlayProfiles');

  // Infuse on macOS / Apple TV Direct Mode (GET PlaybackInfo without DeviceProfile) still direct plays 4K
  const infuseDoor = fakeDoor({ settings: { jellyfinAllow4k: true }, tracks: async () => null });
  const infuse = await infuseDoor.call('playback', 'GET', '/Items/m550/PlaybackInfo', {
    headers: {
      'user-agent': 'Infuse/8.0 (Macintosh; Mac OS X 15_0) AppleWebKit/605.1.15 Safari/605.1.15',
      'x-emby-authorization': 'MediaBrowser Client="Infuse", Version="8.0"',
    },
  });
  assert.strictEqual(infuseDoor.calls.specs.at(-1).allow4k, true, 'Infuse on macOS is never misclassified as desktop browser');
  assert.strictEqual(infuse.body.MediaSources[0].SupportsDirectPlay, true, 'Infuse Direct Mode gets direct play without DeviceProfile');

  // Guards: desktop web browser, EnableDirectPlay=false, low bitrate, and 1080p-only profile stay capped at 1080p
  const guardDoor = fakeDoor({ settings: { jellyfinAllow4k: true }, tracks: async () => uhdTracks });
  await guardDoor.call('playback', 'POST', '/Items/m550/PlaybackInfo', {
    headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0) Chrome/130.0' },
    body: { DeviceProfile: fourKProfile },
  });
  assert.strictEqual(guardDoor.calls.specs.at(-1).allow4k, false, 'desktop web browser never requests 4K');

  const hdDoor = fakeDoor({ settings: { jellyfinAllow4k: true }, tracks: async () => uhdTracks });
  await hdDoor.call('playback', 'POST', '/Items/m550/PlaybackInfo', {
    headers: { 'user-agent': 'Roku/DVP-12.5' },
    body: { DeviceProfile: hdOnlyProfile },
  });
  assert.strictEqual(hdDoor.calls.specs.at(-1).allow4k, false, '1080p-only Roku profile stays capped at 1080p');

  const lowBitrateDoor = fakeDoor({ settings: { jellyfinAllow4k: true }, tracks: async () => uhdTracks });
  await lowBitrateDoor.call('playback', 'POST', '/Items/m550/PlaybackInfo', {
    headers: { 'user-agent': 'Swiftfin/1.2' },
    body: { MaxStreamingBitrate: 6000000, DeviceProfile: fourKProfile },
  });
  assert.strictEqual(lowBitrateDoor.calls.specs.at(-1).allow4k, false, 'low MaxStreamingBitrate stays capped at 1080p');

  // Per-user account quality cap ALWAYS wins (for both Usenet selection and local 4K files, even on Infuse/Swiftfin)
  const cappedUserDoor = fakeDoor({
    settings: { jellyfinAllow4k: true },
    user: { policy: { maxResolutionRank: 3 } },
    tracks: async () => uhdTracks,
  });
  const cappedSwift = await cappedUserDoor.call('playback', 'POST', '/Items/m550/PlaybackInfo', {
    headers: { 'user-agent': 'Swiftfin/1.2 (AppleTV)' },
    body: { DeviceProfile: fourKProfile },
  });
  assert.strictEqual(cappedUserDoor.calls.specs.at(-1).allow4k, false, 'user capped at 1080p cannot request 4K');
  assert.strictEqual(cappedSwift.body.MediaSources[0].SupportsDirectPlay, false, 'user capped at 1080p cannot direct-play a 4K file');
  const cappedDetail = await cappedUserDoor.call('item', 'GET', '/Items/m550', {
    headers: { 'user-agent': 'JellyfinDesktop/2.1.0-pre2 (Winnt; x86_64) Chrome/130.0.0.0' },
  });
  assert.strictEqual(cappedDetail.body.MediaSources.length, 1, '1080p-capped user sees only 1 version (no 4K dropdown)');

  // Details page Version dropdown: 1080p first (default), 4K selectable; switching 1080p -> 4K mounts fresh 4K
  const verDoor = fakeDoor({ settings: { jellyfinAllow4k: true }, tracks: async () => uhdTracks });
  const detail = await verDoor.call('item', 'GET', '/Items/m550', {
    headers: { 'user-agent': 'JellyfinDesktop/2.1.0-pre2 (Winnt; x86_64) Chrome/130.0.0.0' },
  });
  assert.strictEqual(detail.body.MediaSources.length, 2, '4K-allowed user sees 1080p and 4K versions');
  assert.strictEqual(detail.body.MediaSources[0].Name, '1080p', '1080p is always the default first version');
  assert.strictEqual(detail.body.MediaSources[1].Name, '4K', '4K is selectable in the Version dropdown');
  const id1080 = detail.body.MediaSources[0].Id;
  const id4k = detail.body.MediaSources[1].Id;
  // Tizen/jellyfin-web calls GET /Users/{uid}/Items/{mediaSourceId} right before PlaybackInfo
  const tizen1080Item = await verDoor.call('item', 'GET', `/Items/${id1080}`, {
    headers: { 'user-agent': 'Mozilla/5.0 (SMART-TV; LINUX; Tizen 9.0)' },
  });
  assert.strictEqual(tizen1080Item.status, 200, 'version-suffixed 1080p item id resolves for Tizen/Web playback');
  assert.ok(Array.isArray(tizen1080Item.body.MediaStreams) && tizen1080Item.body.MediaStreams.length > 0);
  const tizen4kItem = await verDoor.call('item', 'GET', `/Items/${id4k}`, {
    headers: { 'user-agent': 'Mozilla/5.0 (SMART-TV; LINUX; Tizen 9.0)' },
  });
  assert.strictEqual(tizen4kItem.status, 200, 'version-suffixed 4k item id resolves for Tizen/Web playback');
  await verDoor.call('playback', 'POST', '/Items/m550/PlaybackInfo', {
    headers: { 'user-agent': 'JellyfinDesktop/2.1.0-pre2 (Winnt; x86_64) Chrome/130.0.0.0' },
    body: { MediaSourceId: id1080, DeviceProfile: fourKProfile },
  });
  assert.strictEqual(verDoor.calls.specs.at(-1).allow4k, false, 'selecting 1080p version requests 1080p');
  await verDoor.call('playback', 'POST', '/Items/m550/PlaybackInfo', {
    headers: { 'user-agent': 'JellyfinDesktop/2.1.0-pre2 (Winnt; x86_64) Chrome/130.0.0.0' },
    body: { MediaSourceId: id4k, DeviceProfile: fourKProfile },
  });
  assert.strictEqual(verDoor.calls.play, 2, 'switching from 1080p to 4K mounts a fresh 4K stream');
  assert.strictEqual(verDoor.calls.specs.at(-1).allow4k, true, 'selecting 4K version requests 4K');
  assert.strictEqual(verDoor.calls.specs.at(-1).preferResolutionRank, 4, 'selecting 4K sets preferResolutionRank=4');
});

test('jellyfin Live TV & EPG opt-in exposes channels, XMLTV guide, favorites, logos, and client-safe streams', async () => {
  const now = Date.now();
  const favSet = new Set(['src1:ch1']);
  const channels = [
    { idx: 0, id: 'src1:ch1', name: 'News HD', group: 'News', logo: 'https://example.com/news.png', number: '1', nativeMime: 'video/mp2t', sourceId: 'src1' },
    { idx: 1, id: 'src1:ch2', name: 'Sports 4K', group: 'Sports', logo: '', number: '2', nativeMime: 'application/x-mpegURL', sourceId: 'src1' },
  ];
  const door = fakeDoor({
    settings: { jellyfinLiveTv: true },
    deps: {
      jellyfinLiveTvEnabled: () => true,
      jellyfinLiveChannels: async () => channels.map((c) => ({ ...c, fav: favSet.has(c.id) })),
      jellyfinLivePrograms: (_ctx, list) => new Map(list.map((c) => [c.id, [
        { title: `${c.name} Live Show`, desc: 'Current broadcast', start: now - 15 * 60000, stop: now + 45 * 60000, category: c.group },
      ]])),
      jellyfinLivePlayUrls: (_ctx, ch) => ({
        nativeUrl: `/api/iptv/native/${ch.idx}?cid=${encodeURIComponent(ch.id)}&t=tok123`,
        nativeMime: ch.nativeMime,
        hlsUrl: `/api/iptv/hls/${ch.idx}/index.m3u8?cid=${encodeURIComponent(ch.id)}&t=tok123`,
        hasFfmpeg: true,
      }),
      jellyfinLiveFavorite: (_ctx, ch, on) => {
        if (on) favSet.add(ch.id); else favSet.delete(ch.id);
        return favSet.has(ch.id);
      },
      jellyfinLiveLogo: async () => ({ type: 'image/png', buf: Buffer.from([137, 80, 78, 71]) }),
    },
  });

  // Policy + Views expose Live TV
  const me = await door.call('me', 'GET', '/Users/Me');
  assert.strictEqual(me.body.Policy.EnableLiveTvAccess, true);
  assert.strictEqual(me.body.Policy.EnableAllChannels, true);

  const views = await door.call('views', 'GET', '/UserViews');
  const liveView = views.body.Items.find((v) => v.CollectionType === 'livetv');
  assert.ok(liveView, 'Live TV view appears when jellyfinLiveTv is enabled');

  // Info + GuideInfo + Channels
  const info = await door.call('liveTvInfo', 'GET', '/LiveTv/Info');
  assert.strictEqual(info.body.IsEnabled, true);
  const guideInfo = await door.call('liveTvGuideInfo', 'GET', '/LiveTv/GuideInfo');
  assert.ok(guideInfo.body.StartDate && guideInfo.body.EndDate);

  const chList = await door.call('liveTvChannels', 'GET', '/LiveTv/Channels');
  assert.strictEqual(chList.body.TotalRecordCount, 2);
  const ch1 = chList.body.Items[0];
  assert.strictEqual(ch1.Type, 'TvChannel');
  assert.strictEqual(ch1.Name, 'News HD');
  assert.strictEqual(ch1.UserData.IsFavorite, true);
  assert.strictEqual(ch1.CurrentProgram.Name, 'News HD Live Show');

  // Shelf fallback for apps opening Live TV folder via /Items?ParentId=...
  const shelf = await door.call('shelf', 'GET', `/Items?ParentId=${liveView.Id}`);
  assert.strictEqual(shelf.body.Items.length, 2);

  // POST /LiveTv/Programs with ChannelIds + clicking a program item resolves cleanly
  const progs = await door.call('liveTvPrograms', 'POST', '/LiveTv/Programs', { body: { ChannelIds: [ch1.Id] } });
  assert.strictEqual(progs.body.Items.length, 1);
  assert.strictEqual(progs.body.Items[0].ChannelId, ch1.Id);
  const progDetail = await door.call('item', 'GET', `/Items/${progs.body.Items[0].Id}`);
  assert.strictEqual(progDetail.status, 200);
  assert.strictEqual(progDetail.body.ChannelId, ch1.Id);

  // Swiftfin (Apple TV) gets direct native TS + HLS fallback; Roku gets HLS transcoding URL; never leaks credentials
  const swiftLive = await door.call('playback', 'POST', `/Items/${ch1.Id}/PlaybackInfo`, {
    headers: { 'user-agent': 'Swiftfin/1.2 (AppleTV)' },
    body: {},
  });
  const sSrc = swiftLive.body.MediaSources[0];
  assert.strictEqual(sSrc.SupportsDirectPlay, true);
  assert.deepStrictEqual(sSrc.RequiredHttpHeaders, {}, 'RequiredHttpHeaders must be present for Http sources');
  assert.match(sSrc.Path, /^https?:\/\/[^/]+\/api\/iptv\/native\/0\?cid=src1%3Ach1&t=tok123$/);
  assert.match(sSrc.DirectStreamUrl, /^\/api\/iptv\/native\/0\?cid=src1%3Ach1&t=tok123$/);
  assert.match(sSrc.TranscodingUrl, /^\/api\/iptv\/hls\/0\/index\.m3u8\?cid=src1%3Ach1&t=tok123$/);
  assert.strictEqual(sSrc.IsInfiniteStream, true);

  const rokuLive = await door.call('playback', 'POST', `/Items/${ch1.Id}/PlaybackInfo`, {
    headers: { 'user-agent': 'Roku/DVP-12.5' },
    body: {},
  });
  assert.strictEqual(rokuLive.body.MediaSources[0].SupportsDirectPlay, false, 'Roku TS channel prefers rolling HLS');
  assert.match(rokuLive.body.MediaSources[0].TranscodingUrl, /^\/api\/iptv\/hls\/0\/index\.m3u8/);

  const tizenLive = await door.call('playback', 'POST', `/Items/${ch1.Id}/PlaybackInfo`, {
    headers: { 'user-agent': 'Mozilla/5.0 (SMART-TV; LINUX; Tizen 9.0) AppleWebKit/537.36' },
    body: {},
  });
  assert.strictEqual(tizenLive.body.MediaSources[0].SupportsDirectPlay, false, 'Samsung Tizen TS channel prefers rolling HLS');
  assert.match(tizenLive.body.MediaSources[0].TranscodingUrl, /^\/api\/iptv\/hls\/0\/index\.m3u8/);

  // OpenLiveStream + Channel favorite sync + Channel logo proxy
  const opened = await door.call('liveTvStreamOpen', 'POST', '/LiveTv/LiveStreams/Open', { body: { ItemId: ch1.Id } });
  assert.strictEqual(opened.status, 200);
  assert.strictEqual(opened.body.MediaSource.Id, ch1.Id);

  const unfav = await door.call('unfavorite', 'DELETE', `/UserFavoriteItems/${ch1.Id}`);
  assert.strictEqual(unfav.body.IsFavorite, false);
  assert.strictEqual(favSet.has('src1:ch1'), false, 'unfavoriting in Jellyfin updates Triboon IPTV favorites');

  const logo = await door.call('image', 'GET', `/Items/${ch1.Id}/Images/Primary`);
  assert.strictEqual(logo.status, 200);
  assert.strictEqual(logo.headers['content-type'], 'image/png');
  const progCard = progs.body.Items.find((p) => p.ChannelId === ch1.Id);
  assert.ok(progCard && progCard.ImageTags && progCard.ImageTags.Primary, 'Live TV program cards expose channel logo tag');
  const progLogo = await door.call('image', 'GET', `/Items/${progCard.Id}/Images/Primary`);
  assert.strictEqual(progLogo.status, 200);
  assert.strictEqual(progLogo.headers['content-type'], 'image/png');
});

test('jellyfin image requests reuse remembered TMDB art paths without re-querying TMDB', async () => {
  const prevStub = process.env.TRIBOON_POSTER_STUB;
  process.env.TRIBOON_POSTER_STUB = '1';
  try {
    const tmdbCalls = [];
    const door = fakeDoor({
      deps: {
        tmdb: {
          get: async (p) => {
          tmdbCalls.push(p);
          if (p.startsWith('/discover/movie')) {
            return {
              total_results: 1,
              total_pages: 1,
              results: [{
                id: 987654,
                title: 'Fast Poster Movie',
                release_date: '2026-01-01',
                poster_path: '/fast-poster.jpg',
                backdrop_path: '/fast-backdrop.jpg',
              }],
            };
          }
          if (p.startsWith('/movie/987654')) {
            return {
              id: 987654,
              title: 'Fast Poster Movie',
              release_date: '2026-01-01',
              poster_path: '/fast-poster.jpg',
              backdrop_path: '/fast-backdrop.jpg',
              credits: {
                cast: [{ id: 554433, name: 'Star Actor', character: 'Lead', profile_path: '/star-actor.jpg' }],
                crew: [],
              },
            };
          }
          throw new Error(`unexpected tmdb.get(${p})`);
        },
        },
      },
    });
    const grid = await door.call('shelf', 'GET', '/Items?ParentId=01000000-0000-0000-0000-000000000000&Limit=10');
    assert.strictEqual(grid.status, 200);
    const movie = grid.body.Items[0];
    const callsAfterGrid = tmdbCalls.length;
    const posterRes = await door.call('image', 'GET', `/Items/${movie.Id}/Images/Primary?fillWidth=240&fillHeight=360`);
    assert.strictEqual(posterRes.status, 200);
    assert.strictEqual(posterRes.headers['x-triboon-poster'], '/fast-poster.jpg');
    const bgRes = await door.call('image', 'GET', `/Items/${movie.Id}/Images/Backdrop/0?maxWidth=780`);
    assert.strictEqual(bgRes.status, 200);
    assert.strictEqual(bgRes.headers['x-triboon-poster'], '/fast-backdrop.jpg');
    assert.strictEqual(tmdbCalls.length, callsAfterGrid, 'poster & backdrop must reuse cached TMDB paths from grid');

    const detail = await door.call('item', 'GET', `/Items/${movie.Id}`);
    assert.strictEqual(detail.status, 200);
    const actor = detail.body.People[0];
    const callsAfterDetail = tmdbCalls.length;
    const actorImg = await door.call('image', 'GET', `/Items/${actor.Id}/Images/Primary?maxWidth=200`);
    assert.strictEqual(actorImg.status, 200);
    assert.strictEqual(actorImg.headers['x-triboon-poster'], '/star-actor.jpg');
    assert.strictEqual(tmdbCalls.length, callsAfterDetail, 'cast headshots must reuse cached profile_path from details');
  } finally {
    if (prevStub === undefined) delete process.env.TRIBOON_POSTER_STUB;
    else process.env.TRIBOON_POSTER_STUB = prevStub;
  }
});

test('jellyfin episodes expose own still thumbnails without ChildCount:0 and seasons fall back to show poster', async () => {
  const prevStub = process.env.TRIBOON_POSTER_STUB;
  process.env.TRIBOON_POSTER_STUB = '1';
  try {
    const door = fakeDoor({
      deps: {
        tmdb: {
          get: async (p) => {
            if (p === '/tv/424242') {
              return {
                id: 424242,
                name: 'Still Show',
                poster_path: '/show-poster.jpg',
                backdrop_path: '/show-bg.jpg',
                seasons: [{ season_number: 1, name: 'Season 1', episode_count: 2, poster_path: null }],
              };
            }
            if (p === '/tv/424242/season/1') {
              return {
                name: 'Season 1',
                poster_path: null,
                episodes: [
                  { episode_number: 1, name: 'Pilot', still_path: '/ep1-still.jpg' },
                  { episode_number: 2, name: 'Second', still_path: null },
                ],
              };
            }
            return null;
          },
        },
      },
    });
    const seasons = await door.call('seasons', 'GET', '/Shows/t424242/Seasons');
    assert.strictEqual(seasons.status, 200);
    assert.strictEqual(seasons.body.Items[0].ImageTags.Primary, 'p', 'season without own poster falls back to show poster');
    const seasonCover = await door.call('image', 'GET', `/Items/${seasons.body.Items[0].Id}/Images/Primary`);
    assert.strictEqual(seasonCover.headers['x-triboon-poster'], '/show-poster.jpg');

    const eps = await door.call('episodes', 'GET', `/Shows/t424242/Episodes?SeasonId=${seasons.body.Items[0].Id}`);
    assert.strictEqual(eps.status, 200);
    const ep1 = eps.body.Items[0];
    const ep2 = eps.body.Items[1];
    assert.strictEqual(ep1.ChildCount, undefined, 'episodes must not send ChildCount:0 (hides Primary still in jellyfin-web)');
    assert.strictEqual(ep1.ImageTags.Primary, 'still1');
    assert.strictEqual(ep1.ImageTags.Thumb, 'still1');
    assert.strictEqual(ep1.SeriesPrimaryImageTag, 'p');
    assert.strictEqual(ep1.ParentBackdropItemId, ep1.SeriesId);
    assert.deepStrictEqual(ep1.ParentBackdropImageTags, ['b']);

    const ep1Primary = await door.call('image', 'GET', `/Items/${ep1.Id}/Images/Primary`);
    assert.strictEqual(ep1Primary.headers['x-triboon-poster'], '/ep1-still.jpg');
    const ep1Backdrop = await door.call('image', 'GET', `/Items/${ep1.Id}/Images/Backdrop`);
    assert.strictEqual(ep1Backdrop.headers['x-triboon-poster'], '/ep1-still.jpg');
    const ep2Primary = await door.call('image', 'GET', `/Items/${ep2.Id}/Images/Primary`);
    assert.strictEqual(ep2Primary.headers['x-triboon-poster'], '/show-bg.jpg', 'episode without still falls back to show backdrop');
  } finally {
    if (prevStub === undefined) delete process.env.TRIBOON_POSTER_STUB;
    else process.env.TRIBOON_POSTER_STUB = prevStub;
  }
});

test('Safari HLS transcode, AirPlay availability across Live TV/VOD, and AirPlay caption switching', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'web', 'index.html'), 'utf8');
  const extract = (name) => {
    const start = html.indexOf(`function ${name}(`);
    assert.ok(start >= 0, `${name} exists in web/index.html`);
    let depth = 0;
    for (let i = html.indexOf(') {', start) + 2; i < html.length; i++) {
      if (html[i] === '{') depth++;
      else if (html[i] === '}' && --depth === 0) return html.slice(start, i + 1);
    }
    throw new Error(`${name} has no end`);
  };
  const src = `${extract('hlsPlaybackUrl')}\n${extract('hlsTranscodePlaybackUrl')}\n${extract('syncNativeIosFullscreenCaptions')}\n${extract('updateAirPlayButton')}`;
  const video = { webkitDisplayingFullscreen: false, webkitCurrentPlaybackTargetIsWireless: false };
  const airplayBtn = { style: { display: 'none' } };
  let rendered = 0;
  const S = { _airplayAvailable: true, playing: { hlsUrl: '/api/hls/m1?t=abc', audioTrack: 1, quality: 720, usingLiveMse: false, _textTrack: { mode: 'hidden' } } };
  const fns = new Function('S', '$', 'iosWebkitVideo', 'macSafariVideo', 'castEligible', 'renderSubCues',
    `${src}\nreturn { hlsPlaybackUrl, hlsTranscodePlaybackUrl, syncNativeIosFullscreenCaptions, updateAirPlayButton };`)(
    S,
    (id) => (id === 'video' ? video : (id === 'airplayBtn' ? airplayBtn : null)),
    () => true,
    () => false,
    () => true,
    () => { rendered += 1; },
  );

  // 1. Safari HLS URL stays untouched for remux and adds transcode=1&height=720 via hlsTranscodePlaybackUrl
  assert.strictEqual(fns.hlsPlaybackUrl(S.playing, 42.5), '/api/hls/m1?t=abc&start=42.5&audio=1&audioSafe=1');
  assert.strictEqual(fns.hlsTranscodePlaybackUrl(S.playing, 42.5, 720),
    '/api/hls/m1?t=abc&start=42.5&audio=1&audioSafe=1&transcode=1&height=720');

  // 2. AirPlay button shows for VOD and Live TV HLS, hides for ManagedMediaSource MSE, and restores afterward
  fns.updateAirPlayButton();
  assert.strictEqual(airplayBtn.style.display, '', 'AirPlay visible for VOD/Live HLS');
  S.playing.usingLiveMse = true;
  fns.updateAirPlayButton();
  assert.strictEqual(airplayBtn.style.display, 'none', 'AirPlay hidden when ManagedMediaSource MSE is active');
  S.playing.usingLiveMse = false;
  fns.updateAirPlayButton();
  assert.strictEqual(airplayBtn.style.display, '', 'AirPlay restores when returning from MSE to HLS/VOD');

  // 3. AirPlay wireless target switches native WebVTT <track> to showing so captions appear on the TV
  video.webkitCurrentPlaybackTargetIsWireless = true;
  fns.syncNativeIosFullscreenCaptions();
  assert.strictEqual(S.playing._textTrack.mode, 'showing', 'AirPlay enables native track captions');
  video.webkitCurrentPlaybackTargetIsWireless = false;
  fns.syncNativeIosFullscreenCaptions();
  assert.strictEqual(S.playing._textTrack.mode, 'hidden', 'exiting AirPlay returns to inline HTML captions');
  assert.strictEqual(rendered, 1, 'inline captions re-rendered on AirPlay exit');
});

test('jellyfin PersonIds orders mixed credits newest first before de-duplication, filtering and paging', async () => {
  const credits = {
    cast: [
      { id: 1, media_type: 'movie', title: 'Older', release_date: '1999-12-31', first_air_date: '2999-10-10', popularity: 700 },
      { id: 2, media_type: 'movie', title: 'Missing', popularity: 900 },
      { id: 3, media_type: 'tv', name: 'Invalid day', first_air_date: '2999-02-29', popularity: 800 },
      { id: 4, media_type: 'movie', title: 'Year only', release_date: '2024', popularity: 600 },
      { id: 5, media_type: 'tv', name: 'Month only', first_air_date: '2024-02', popularity: 500, vote_average: 8.5 },
      { id: 6, media_type: 'movie', title: 'Leap day', release_date: '2024-02-29', popularity: 2 },
      { id: 7, media_type: 'movie', title: 'Incomplete duplicate', popularity: 100 },
      { id: 8, media_type: 'movie', title: 'Invalid month', release_date: '2999-13', popularity: 300 },
      { id: 9, media_type: 'person', name: 'Ignore', popularity: 999 },
    ],
    crew: [
      { id: 1, media_type: 'tv', name: 'Upcoming', first_air_date: '2999-01-02', release_date: '1980-02-02', popularity: 1 },
      { id: 7, media_type: 'movie', title: 'Dated duplicate', release_date: '2024-02-29', popularity: 4 },
    ],
  };
  const door = fakeDoor({ deps: { tmdb: { get: async (p) => p === '/person/64/combined_credits' ? credits : null } } });
  const page = async (query) => {
    const res = await door.call('shelf', 'GET', '/Items?PersonIds=p64&' + query);
    assert.strictEqual(res.status, 200);
    return [res.body.TotalRecordCount, res.body.Items.map((item) => item.Name)];
  };
  assert.deepStrictEqual(await page(''), [9, ['Upcoming', 'Dated duplicate', 'Leap day', 'Month only', 'Year only', 'Older', 'Missing', 'Invalid day', 'Invalid month']]);
  assert.deepStrictEqual(await page('StartIndex=1&Limit=2'), [9, ['Dated duplicate', 'Leap day']]);
  assert.deepStrictEqual(await page('IncludeItemTypes=Movie&StartIndex=2&Limit=2'), [6, ['Year only', 'Older']]);
  assert.deepStrictEqual(await page('IncludeItemTypes=Series&SortBy=PremiereDate,SortName&SortOrder=Ascending'), [3, ['Month only', 'Upcoming', 'Invalid day']]);
  assert.deepStrictEqual(await page('IncludeItemTypes=Series&SortBy=PremiereDate,SortName&SortOrder=Descending,Ascending'), [3, ['Upcoming', 'Month only', 'Invalid day']]);
  assert.deepStrictEqual(await page('IncludeItemTypes=Series&SortBy=SortName&SortOrder=Descending'), [3, ['Upcoming', 'Month only', 'Invalid day']]);
  assert.deepStrictEqual(await page('SortBy=CommunityRating&SortOrder=Descending&Limit=1'), [9, ['Month only']]);
  assert.deepStrictEqual(await page('SortBy=Popularity&SortOrder=Ascending&Limit=2'), [9, ['Upcoming', 'Leap day']]);
});

test('jellyfin iOS/Swiftfin fixes: scoped NextUp, LibrarySeriesId LiveTv, local SeasonName, Person/Genre pages, and /web/ iOS shell', async () => {
  // 1. Scoped NextUp, LibrarySeriesId LiveTV guard, Local SeasonName, Person & Genre details/filmography
  let lastMovieGenreUrl = '';
  const door = fakeDoor({
    deps: {
      jellyfinLiveTvEnabled: () => true,
      jellyfinLiveChannels: async () => [{ id: 'ch1', name: 'News HD', number: '10', fav: true }],
      jellyfinLivePrograms: (_ctx, chans) => new Map(chans.map((c) => [c.id, [
        { title: 'Evening News', start: Date.now() - 600000, stop: Date.now() + 1800000 },
      ]])),
      jellyfinNextCatalog: async () => [],
      localLibraries: () => [{ id: 'aabbccdd11', name: 'Disk TV', kind: 'tv' }],
      localPage: (_ctx, libId, _offset, _limit, showIdx) => {
        if (libId !== 'aabbccdd11') return { items: [], total: 0 };
        if (showIdx === 5) {
          return {
            items: [
              { idx: 6, showIdx: 5, kind: 'episode', title: 'Local Show', epTitle: 'Pilot', s: 1, e: 1, runtime: 45 },
            ],
            total: 1,
          };
        }
        return { items: [{ idx: 5, kind: 'show', title: 'Local Show' }], total: 1 };
      },
      localOne: (_ctx, libId, idx) => {
        if (libId === 'aabbccdd11' && idx === 6) {
          return { idx: 6, showIdx: 5, kind: 'episode', title: 'Local Show', epTitle: 'Pilot', s: 1, e: 1, runtime: 45 };
        }
        if (libId === 'aabbccdd11' && idx === 5) return { idx: 5, kind: 'show', title: 'Local Show' };
        return null;
      },
      jellyfinWatchRows: () => [
        { key: 'local:aabbccdd11:6', position: 600, duration: 2700, watched: true, updatedAt: Date.now() },
      ],
      tmdb: {
        get: async (p) => {
          if (p.startsWith('/discover/movie')) {
            lastMovieGenreUrl = p;
            return { results: [{ id: 101, title: 'Genre Film', release_date: '2024-01-01' }], total_results: 1 };
          }
          if (p.startsWith('/movie/9001')) {
            return {
              id: 9001,
              title: 'Cast Movie',
              genres: [{ id: 18, name: 'Drama' }],
              production_companies: [{ id: 7, name: 'Test Studio' }],
              credits: { cast: [{ id: 64, name: 'Gary Oldman', character: 'Jackson Lamb', profile_path: '/gary.jpg' }], crew: [] },
            };
          }
          if (p === '/person/64') {
            return { id: 64, name: 'Gary Oldman', biography: 'Actor bio', birthday: '1958-03-21', place_of_birth: 'London', profile_path: '/gary.jpg' };
          }
          if (p === '/person/64/combined_credits') {
            return {
              cast: [
                { id: 155, media_type: 'movie', title: 'The Dark Knight', popularity: 90, release_date: '2008-07-18' },
                { id: 95480, media_type: 'tv', name: 'Slow Horses', popularity: 80, first_air_date: '2022-04-01' },
                { id: 155, media_type: 'movie', title: 'The Dark Knight', popularity: 90, release_date: '2008-07-18' },
              ],
              crew: [],
            };
          }
          return null;
        },
      },
    },
  });

  // NextUp filtered by TMDB SeriesId must NOT leak unrelated local library NextUp
  const nextTmdb = await door.call('nextup', 'GET', '/Shows/NextUp?SeriesId=04000174-f800-0000-0000-000000000000');
  assert.strictEqual(nextTmdb.status, 200);
  assert.strictEqual(nextTmdb.body.Items.length, 0, 'TMDB SeriesId NextUp must not leak local library episodes');

  // LiveTv/Programs with LibrarySeriesId (TV show "Upcoming On TV") must return emptyPage
  const upcomingOnTv = await door.call('liveTvPrograms', 'GET', '/LiveTv/Programs?LibrarySeriesId=04000174-f800-0000-0000-000000000000&Limit=50');
  assert.strictEqual(upcomingOnTv.status, 200);
  assert.strictEqual(upcomingOnTv.body.Items.length, 0, 'LibrarySeriesId must not return unrelated Live TV programs');
  const normalLive = await door.call('liveTvPrograms', 'GET', '/LiveTv/Programs?Limit=50');
  assert.strictEqual(normalLive.status, 200);
  assert.strictEqual(normalLive.body.Items.length, 1, 'normal Live TV program guide still works');

  // Local episode DTOs carry SeasonName so jellyfin-web does not render "undefined - 1."
  const localEp = await door.call('item', 'GET', '/Items/laabbccdd11i6');
  assert.strictEqual(localEp.status, 200);
  assert.strictEqual(localEp.body.SeasonName, 'Season 1', 'local episode includes SeasonName');
  assert.strictEqual(localEp.body.ParentIndexNumber, 1);

  // Person item lookup and PersonIds combined credits filmography
  const movieDet = await door.call('item', 'GET', '/Items/m9001');
  assert.strictEqual(movieDet.status, 200);
  const actorId = movieDet.body.People[0].Id;
  const personRes = await door.call('item', 'GET', `/Items/${actorId}`);
  assert.strictEqual(personRes.status, 200);
  assert.strictEqual(personRes.body.Type, 'Person');
  assert.strictEqual(personRes.body.Name, 'Gary Oldman');
  assert.strictEqual(personRes.body.Overview, 'Actor bio');
  assert.deepStrictEqual(personRes.body.ProductionLocations, ['London']);
  const creditsRes = await door.call('shelf', 'GET', `/Items?PersonIds=${actorId}&Limit=20`);
  assert.strictEqual(creditsRes.status, 200);
  assert.strictEqual(creditsRes.body.Items.length, 2, 'PersonIds returns deduped movie + series credits');
  const creditsMovies = await door.call('shelf', 'GET', `/Items?PersonIds=${actorId}&IncludeItemTypes=Movie&Limit=20`);
  assert.strictEqual(creditsMovies.body.Items.length, 1);
  assert.strictEqual(creditsMovies.body.Items[0].Name, 'The Dark Knight');

  // Genre & Studio named-GUID item resolution and UUID GenreIds filtering
  const dramaGuid = movieDet.body.GenreItems[0].Id;
  const studioGuid = movieDet.body.Studios[0].Id;
  const genreRes = await door.call('item', 'GET', `/Items/${dramaGuid}`);
  assert.strictEqual(genreRes.status, 200);
  assert.strictEqual(genreRes.body.Type, 'Genre');
  assert.strictEqual(genreRes.body.Name, 'Drama');
  const studioRes = await door.call('item', 'GET', `/Items/${studioGuid}`);
  assert.strictEqual(studioRes.status, 200);
  assert.strictEqual(studioRes.body.Type, 'Studio');
  assert.strictEqual(studioRes.body.Name, 'Test Studio');
  const byGenre = await door.call('shelf', 'GET', `/Items?ParentId=viewmovies&GenreIds=${dramaGuid}&Limit=10`);
  assert.strictEqual(byGenre.status, 200);
  assert.match(lastMovieGenreUrl, /with_genres=18/, 'UUID GenreIds maps to TMDB genre id 18 (Drama)');

  // 2. iOS Jellyfin Mobile WebView redirect in web/index.html + /web/ serving on server/index.js
  const html = fs.readFileSync(path.join(__dirname, '..', 'web', 'index.html'), 'utf8');
  assert.match(html, /window\.NativeShell\s*&&\s*!window\.ReactNativeWebView/, 'web/index.html detects Jellyfin Mobile WKWebView safely');
  assert.match(html, /location\.replace\('\/web\/'/, 'web/index.html redirects Jellyfin Mobile WKWebView to /web/');
  assert.match(html, /window\.TriboonAndroid\s*\|\|\s*window\.__TAURI__/, 'redirect never triggers on Triboon Android or Windows shells');
  const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
  assert.match(serverSrc, /jellyfinPath\s*=\s*p === '\/web' \|\| p === '\/web\/' \|\| p\.startsWith\('\/web\/'\)/,
    'server serves /web/ as jellyfin-web for iOS WKWebView when jellyfinApps is enabled');
});

test('jellyfin performance optimizations: scoped NextUp, playSpec metadata reuse, and season backdrop art skip', async () => {
  let nextUpArg = 'unset';
  const tmdbCalls = [];
  const door = fakeDoor({
    deps: {
      tmdb: {
        async get(p) {
          tmdbCalls.push(p);
          if (p.startsWith('/movie/8801')) {
            return { id: 8801, title: 'Fast Film', release_date: '2025-04-01', runtime: 112, poster_path: '/fast.jpg', backdrop_path: '/fastbg.jpg' };
          }
          if (p === '/tv/8802') {
            return { id: 8802, name: 'Fast Show', first_air_date: '2024-01-01', poster_path: '/show.jpg', backdrop_path: '/showbg.jpg', seasons: [{ season_number: 1, episode_count: 2 }] };
          }
          if (p === '/tv/8802/season/1') {
            return { season_number: 1, episodes: [{ episode_number: 1, name: 'Pilot', runtime: 45 }] };
          }
          return {};
        },
      },
      jellyfinNextCatalog(_ctx, onlyShowId) {
        nextUpArg = onlyShowId;
        return [];
      },
      jellyfinPrepare() {},
      jellyfinWatchGet() { return { position: 60, duration: 6720, watched: false, favorite: false, meta: { title: 'Fast Film' } }; },
      jellyfinWatchSave() {},
    },
  });

  // 1. Scoped NextUp passes the series TMDB id through to jellyfinNextCatalog
  const nu = await door.call('nextup', 'GET', '/Shows/NextUp?SeriesId=t8802');
  assert.strictEqual(nu.status, 200);
  assert.strictEqual(nextUpArg, 8802, 'NextUp?SeriesId passes onlyShowId to jellyfinNextCatalog');

  // 2. Opening movie detail warms playSpecMetaCache so warmJellyfinPlay skips a duplicate /movie/8801 fetch
  tmdbCalls.length = 0;
  const det = await door.call('item', 'GET', '/Items/m8801');
  assert.strictEqual(det.status, 200);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepStrictEqual(tmdbCalls, ['/movie/8801?append_to_response=credits,release_dates'],
    'movie detail warm-up reuses detail metadata without a second /movie/:id TMDB call');

  // 3. Favorite toggle skips itemById TMDB fetch when watch row already has duration + title
  tmdbCalls.length = 0;
  const fav = await door.call('favorite', 'POST', '/UserFavoriteItems/m8801');
  assert.strictEqual(fav.status, 200);
  assert.strictEqual(tmdbCalls.length, 0, 'favorite toggle skips TMDB lookup when duration & title are already stored');

  // 4. Season backdrop image skips unused /tv/:id/season/:s fetch
  tmdbCalls.length = 0;
  await door.call('image', 'HEAD', '/Items/n8802s1/Images/Backdrop').catch(() => {});
  assert.ok(!tmdbCalls.some((p) => p.includes('/season/1')), 'season backdrop never fetches /tv/:id/season/:s');
});

test('jellyfin Android TV 0.20.0: Live TV Program DTOs carry UserData/MediaSources/playback and Episodes honor startItemId/adjacentTo', async () => {
  const now = Date.now();
  const door = fakeDoor({
    deps: {
      jellyfinLiveTvEnabled: () => true,
      jellyfinLiveChannels: async () => [{ id: 'ch-office', name: 'News 24', number: '7', fav: true, nativeMime: 'video/mp2t' }],
      jellyfinLivePrograms: (_ctx, chans) => new Map(chans.map((c) => [c.id, [
        { title: 'Live Now', start: now - 600000, stop: now + 1800000 },
        { title: 'Up Next Show', start: now + 1800000, stop: now + 5400000 },
      ]])),
      jellyfinLivePlayUrls: (_ctx, ch) => ({
        nativeUrl: `/api/iptv/native/0?cid=${encodeURIComponent(ch.id)}`,
        nativeMime: 'video/mp2t',
        hlsUrl: '/api/iptv/hls/0/index.m3u8',
        hasFfmpeg: true,
      }),
      tmdb: {
        async get(p) {
          if (p === '/tv/9910') {
            return { id: 9910, name: 'Test Series', seasons: [{ season_number: 1, episode_count: 10 }] };
          }
          if (p === '/tv/9910/season/1') {
            return {
              season_number: 1,
              episodes: Array.from({ length: 10 }, (_, i) => ({
                episode_number: i + 1, name: `Ep ${i + 1}`, runtime: 45,
              })),
            };
          }
          return {};
        },
      },
    },
  });

  // 1. Recommended On Now vs Upcoming (IsAiring=false&HasAired=false)
  const onNow = await door.call('liveTvRecommended', 'GET', '/LiveTv/Programs/Recommended?IsAiring=true&Limit=20');
  assert.strictEqual(onNow.status, 200);
  assert.strictEqual(onNow.body.Items.length, 1);
  const prog = onNow.body.Items[0];
  assert.strictEqual(prog.Name, 'Live Now');
  assert.ok(prog.UserData && typeof prog.UserData.PlaybackPositionTicks === 'number', 'Program DTO must carry non-null UserData for Android TV');
  assert.ok(Array.isArray(prog.MediaSources) && prog.MediaSources.length === 1, 'Program DTO must carry MediaSources');
  assert.ok(Array.isArray(prog.People) && Array.isArray(prog.Studios) && Array.isArray(prog.GenreItems), 'Program DTO must carry empty detail arrays');

  const upcoming = await door.call('liveTvRecommended', 'GET', '/LiveTv/Programs/Recommended?IsAiring=false&HasAired=false&Limit=20');
  assert.strictEqual(upcoming.status, 200);
  assert.strictEqual(upcoming.body.Items.length, 1);
  assert.strictEqual(upcoming.body.Items[0].Name, 'Up Next Show');

  // 2. Program item detail + PlaybackInfo both resolve cleanly instead of crashing or 404ing
  const progDet = await door.call('item', 'GET', `/Items/${prog.Id}`);
  assert.strictEqual(progDet.status, 200);
  assert.strictEqual(progDet.body.Type, 'Program', 'Program item detail returns Type=Program');
  assert.ok(progDet.body.UserData && progDet.body.UserData.IsFavorite === true);
  const progPlay = await door.call('playback', 'POST', `/Items/${prog.Id}/PlaybackInfo`, { body: {} });
  assert.strictEqual(progPlay.status, 200);
  assert.strictEqual(progPlay.body.MediaSources.length, 1);

  // 3. GET /Shows/:id/Episodes honors startItemId and adjacentTo so Play on Ep 8 plays Ep 8 (not Ep 1)
  const allEps = await door.call('episodes', 'GET', '/Shows/t9910/Episodes');
  assert.strictEqual(allEps.body.Items.length, 10);
  const ep8Id = allEps.body.Items[7].Id;
  const fromEp8 = await door.call('episodes', 'GET', `/Shows/t9910/Episodes?startItemId=${ep8Id}&Limit=150`);
  assert.strictEqual(fromEp8.status, 200);
  assert.strictEqual(fromEp8.body.Items[0].IndexNumber, 8, 'startItemId starts the playback queue at Episode 8');
  assert.strictEqual(fromEp8.body.Items.length, 3, 'startItemId returns Ep 8, 9, 10');

  const adjEp8 = await door.call('episodes', 'GET', `/Shows/t9910/Episodes?adjacentTo=${ep8Id}`);
  assert.strictEqual(adjEp8.status, 200);
  assert.deepStrictEqual(adjEp8.body.Items.map((e) => e.IndexNumber), [7, 8, 9], 'adjacentTo returns [prev, current, next]');
});

test('jellyfin 10.9+ audit: GET UserData, ThemeSongs/Videos, Ancestors, GroupingOptions, and Roku TvChannel arrays', async () => {
  const door = fakeDoor({
    deps: {
      jellyfinLiveTvEnabled: () => true,
      jellyfinLiveChannels: async () => [{ id: 'ch-roku', name: 'Roku News', number: '4', fav: false, group: 'News', nativeMime: 'video/mp2t' }],
      jellyfinLivePrograms: () => new Map(),
      jellyfinWatchGet: () => ({ position: 120, duration: 3600, favorite: true, watched: false }),
    },
  });
  const ud = await door.call('getUserData', 'GET', '/UserItems/m550/UserData');
  assert.strictEqual(ud.status, 200);
  assert.strictEqual(ud.body.IsFavorite, true);
  assert.strictEqual(ud.body.PlaybackPositionTicks, 120 * 10000000);
  const ts = await door.call('emptyItemPage', 'GET', '/Items/m550/ThemeSongs');
  assert.strictEqual(ts.status, 200);
  assert.deepStrictEqual(ts.body.Items, []);
  const anc = await door.call('emptyList', 'GET', '/Items/m550/Ancestors');
  assert.strictEqual(anc.status, 200);
  assert.deepStrictEqual(anc.body, []);
  const grp = await door.call('emptyList', 'GET', '/UserViews/GroupingOptions');
  assert.strictEqual(grp.status, 200);
  assert.deepStrictEqual(grp.body, []);
  const chans = await door.call('liveTvChannels', 'GET', '/LiveTv/Channels');
  assert.strictEqual(chans.status, 200);
  assert.ok(Array.isArray(chans.body.Items[0].People) && Array.isArray(chans.body.Items[0].Studios) && Array.isArray(chans.body.Items[0].MediaStreams));
});

test('jellyfin Roku crash fixes: VideoType/IsRemote, fmt=ts VOD HLS, null RunTimeTicks, userDto fields, and TS playlists', async () => {
  const door = fakeDoor({
    tracks: async () => ({
      format: 'matroska,webm',
      bitRate: 15000000,
      duration: 5400,
      video: [{ codec: 'hevc', profile: 'Main 10', height: 1080, width: 1920, bitDepth: 10, level: 120, rangeType: 'HDR10' }],
      audio: [{ codec: 'eac3', lang: 'eng', channels: 6 }],
    }),
    shows: {
      '/movie/551?append_to_response=credits,release_dates': {
        id: 551, title: 'Fight Club', release_date: '1999-10-15', runtime: 0,
        production_companies: [{ id: 1, name: 'A24' }],
        credits: {
          crew: [{ id: 7467, name: 'David Fincher', job: 'Director', profile_path: '/df.jpg' }],
          cast: [
            { id: 7467, name: 'David Fincher', character: 'Cameo', profile_path: '/df.jpg' },
            { id: 287, name: 'Brad Pitt', character: 'Tyler Durden', profile_path: '/bp.jpg' },
          ],
        },
      },
      '/movie/551': {
        id: 551, title: 'Fight Club', release_date: '1999-10-15', runtime: 0,
      },
      '/tv/2224?append_to_response=credits,content_ratings': {
        id: 2224, name: 'Daily Show', first_air_date: '1996-07-22', status: 'Returning Series',
        seasons: [{ season_number: 2024, name: 'Season 2024', episode_count: 1 }],
      },
      '/tv/2224': {
        id: 2224, name: 'Daily Show', first_air_date: '1996-07-22', status: 'Returning Series',
        seasons: [{ season_number: 2024, name: 'Season 2024', episode_count: 1 }],
      },
      '/tv/2224/season/2024': {
        name: 'Season 2024',
        episodes: [{ episode_number: 1, name: '2024 Opener', runtime: 0 }],
      },
    },
  });

  // 1. Movie detail: VideoType='VideoFile', IsRemote=false, MediaSourceCount, placeholder codecs, null RunTimeTicks when unknown
  const detail = await door.call('item', 'GET', '/Items/m551');
  assert.strictEqual(detail.status, 200);
  const src0 = detail.body.MediaSources[0];
  assert.strictEqual(src0.VideoType, 'VideoFile', 'Roku MovieDetails.bs calls LCase(source.VideoType) and crashes if missing');
  assert.strictEqual(src0.IsRemote, false, 'Roku LoadVideoContentTask skips TranscodingUrl if IsRemote=true && VideoType=VideoFile');
  assert.strictEqual(src0.DefaultAudioStreamIndex, 1);
  assert.strictEqual(src0.DefaultSubtitleStreamIndex, -1);
  assert.strictEqual(detail.body.MediaSourceCount, 1);
  assert.strictEqual(detail.body.RunTimeTicks, null, 'unknown runtime must be null, not 0 (which triggers Roku Up Next at 0:00)');
  assert.strictEqual(src0.MediaStreams[0].Codec, 'h264');
  assert.strictEqual(src0.MediaStreams[0].VideoRange, 'SDR');
  assert.strictEqual(src0.MediaStreams[1].Codec, 'aac');
  assert.strictEqual(src0.MediaStreams[1].Channels, 2);
  // Deduplicated People (David Fincher as both Director and Cast)
  assert.strictEqual(detail.body.People.length, 2, 'duplicate Person Id breaks SwiftUI Identifiable');
  // Studio GUID ("studio:A24") must never collide with Person/Item IDs in internalItemId
  const a24Id = detail.body.Studios[0].Id;
  assert.match(a24Id, /^0e/, 'named GUIDs use reserved 0x0e prefix');
  const a24Res = await door.call('item', 'GET', `/Items/${a24Id}`);
  assert.strictEqual(a24Res.status, 200);
  assert.strictEqual(a24Res.body.Type, 'Studio');
  assert.strictEqual(a24Res.body.Name, 'A24');
  // 32-hex unhyphenated GUIDs work too
  const a24Plain = a24Id.replace(/-/g, '');
  const a24PlainRes = await door.call('item', 'GET', `/Items/${a24Plain}`);
  assert.strictEqual(a24PlainRes.status, 200);
  assert.strictEqual(a24PlainRes.body.Name, 'A24');

  // 2. 4-digit year seasons + Jellyfin status enum mapping
  const showDet = await door.call('item', 'GET', '/Items/t2224');
  assert.strictEqual(showDet.status, 200);
  assert.strictEqual(showDet.body.Status, 'Continuing', 'TMDB Returning Series maps to Jellyfin Continuing');
  assert.strictEqual(showDet.body.MediaType, 'Unknown', 'Series carries non-null MediaType for Kotlin SDK');
  const seasons = await door.call('seasons', 'GET', '/Shows/t2224/Seasons');
  assert.strictEqual(seasons.status, 200);
  assert.strictEqual(seasons.body.Items[0].IndexNumber, 2024);
  const season2024 = await door.call('item', 'GET', `/Items/${seasons.body.Items[0].Id}`);
  assert.strictEqual(season2024.status, 200, '4-digit year season id parses cleanly');
  const ep2024 = await door.call('episodes', 'GET', '/Shows/t2224/Episodes?season=2024');
  assert.strictEqual(ep2024.status, 200);
  assert.strictEqual(ep2024.body.Items.length, 1);
  assert.strictEqual(ep2024.body.Items[0].RunTimeTicks, null);

  // 3. Roku VOD PlaybackInfo gets fmt=ts + TranscodingContainer='ts' + VideoType='VideoFile'
  const rokuH264Only = {
    MaxStreamingBitrate: 40000000,
    DirectPlayProfiles: [{ Type: 'Video', Container: 'mp4', VideoCodec: 'h264', AudioCodec: 'aac' }],
    TranscodingProfiles: [{ Type: 'Video', Protocol: 'hls', Container: 'ts', VideoCodec: 'h264', AudioCodec: 'aac' }],
    CodecProfiles: [{ Type: 'Video', Codec: 'h264', Conditions: [{ Condition: 'LessThanEqual', Property: 'VideoBitrate', Value: '10000000' }] }],
  };
  const rokuPb = await door.call('playback', 'POST', '/Items/m550/PlaybackInfo', {
    headers: { 'x-emby-authorization': 'MediaBrowser Client="Jellyfin Roku", Device="Roku Express", DeviceId="rk1", Version="2.2.5"' },
    body: { MediaSourceId: 'm550', DeviceProfile: rokuH264Only },
  });
  assert.strictEqual(rokuPb.status, 200);
  const rSrc = rokuPb.body.MediaSources[0];
  assert.strictEqual(rSrc.VideoType, 'VideoFile');
  assert.strictEqual(rSrc.IsRemote, false);
  assert.strictEqual(rSrc.TranscodingContainer, 'ts', 'Roku HLS uses MPEG-TS container');
  assert.match(rSrc.TranscodingUrl, /&fmt=ts\b/, 'Roku HLS appends fmt=ts for native audio');
  assert.match(rSrc.TranscodingUrl, /&transcode=1\b/, 'H.264-only Roku transcodes HEVC video in TS HLS');

  // 4. TS playlist helpers never inject fMP4 padinit.mp4 into .ts playlists and compute clock shift for .ts
  const tsRaw = '#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:2.000,\nseg00000.ts\n';
  assert.strictEqual(resumeClockPlaylist(tsRaw, 120), tsRaw, 'TS playlist must not receive fMP4 padinit.mp4');
  assert.strictEqual(playlistClockShift(tsRaw, 10), -10, 'playlistClockShift recognizes seg*.ts');

  // 5. userDto fields Roku/Kotlin/Swift read unconditionally
  const me = await door.call('me', 'GET', '/Users/Me');
  assert.strictEqual(me.body.Configuration.SubtitleLanguagePreference, '');
  assert.strictEqual(me.body.Configuration.AudioLanguagePreference, '');
  assert.strictEqual(me.body.Configuration.CastReceiverId, '');
  assert.ok(Array.isArray(me.body.Policy.BlockedTags));
  assert.ok(Array.isArray(me.body.Policy.EnabledFolders));
  assert.strictEqual(typeof me.body.Policy.EnableCollectionManagement, 'boolean');
  assert.strictEqual(typeof me.body.Name, 'string');
});

test('jellyfin cross-platform audit: Kotlin/Swift DTOs, DirectPlay aliases/limits, scoped ActiveEncodings, Live TV, backward seek, and standard endpoints', async () => {
  const stoppedMounts = [];
  const savedWatch = [];
  const door = fakeDoor({
    tracks: async () => ({
      format: 'matroska,webm',
      bitRate: 14000000,
      duration: 3600,
      video: [{ codec: 'avc', profile: 'High 10', height: 1080, width: 1920, bitDepth: 10, level: 41, rangeType: 'SDR' }],
      audio: [{ codec: 'dca', lang: 'eng', channels: 6 }],
    }),
    deps: {
      jellyfinStopPlayback: (_ctx, mountId) => stoppedMounts.push(mountId),
      jellyfinWatchGet: (_ctx, key) => (key === 'tmdb:movie:550' ? { watched: true, favorite: true, position: 100, duration: 3600 } : {}),
      jellyfinWatchSave: (_ctx, key, patch) => savedWatch.push({ key, ...patch }),
      jellyfinLiveTvEnabled: () => true,
      jellyfinLiveChannels: async () => [
        { id: 'ch1', name: 'News', number: '1', fav: true, nativeMime: 'application/x-mpegURL', sourceId: 's1' },
        { id: 'ch2', name: 'Sports', number: '2', fav: false, nativeMime: 'video/mp2t', sourceId: 's1' },
      ],
      jellyfinLivePrograms: (_ctx, list) => new Map(list.map((c) => [c.id, [
        { title: `${c.name} Now`, start: Date.now() - 600000, stop: Date.now() + 1800000 },
        { title: `${c.name} Later`, start: Date.now() + 1800000, stop: Date.now() + 5400000 },
      ]])),
      jellyfinLivePlayUrls: (_ctx, ch) => ({
        nativeUrl: `/api/iptv/native/0?cid=${ch.id}`,
        nativeMime: ch.nativeMime,
        hlsUrl: `/api/iptv/hls/0/index.m3u8?cid=${ch.id}`,
        hasFfmpeg: true,
      }),
      localLibraries: () => [{ id: 'aabbccdd11', name: 'Disk', kind: 'tv' }],
      localOne: (_ctx, libId, idx) => (libId === 'aabbccdd11' && idx === 1
        ? { idx: 1, showIdx: 0, kind: 'episode', title: 'Local Show', epTitle: 'Special', s: 0, e: 1, runtime: 30 }
        : (libId === 'aabbccdd11' && idx === 2 ? { idx: 2, kind: 'movie', title: 'Local Film', runtime: 90 } : null)),
      tmdb: {
        get: async (p) => {
          if (p.startsWith('/movie/550/recommendations')) return { results: [{ id: 550, title: 'Fight Club', release_date: '1999-10-15' }] };
          if (p.startsWith('/movie/550')) return { id: 550, title: 'Fight Club', release_date: '1999-10-15', runtime: 139 };
          if (p === '/person/64') return { id: 64, name: 'Actor', birthday: '1950-01-02', deathday: '2020-05-06' };
          if (p.startsWith('/search/person')) return { results: [{ id: 64, name: 'Actor', profile_path: '/a.jpg' }] };
          return null;
        },
      },
    },
  });

  // 1. Local items emit LocationType='FileSystem' (never invalid 'File') and preserve Season 0
  const localEp = await door.call('item', 'GET', '/Items/laabbccdd11i1');
  assert.strictEqual(localEp.body.LocationType, 'FileSystem');
  assert.strictEqual(localEp.body.ParentIndexNumber, 0, 'Season 0 specials preserved');
  assert.strictEqual(localEp.body.SeasonName, 'Specials');
  const localMov = await door.call('item', 'GET', '/Items/laabbccdd11i2');
  assert.strictEqual(localMov.body.LocationType, 'FileSystem');

  // 2. Person.EndDate is strict ISO-8601 for Swiftfin Date decoding
  const person = await door.call('item', 'GET', '/Items/p64');
  assert.strictEqual(person.body.EndDate, '2020-05-06T00:00:00.0000000Z');
  assert.strictEqual(person.body.PremiereDate, '1950-01-02T00:00:00.0000000Z');
  assert.strictEqual(person.body.MediaType, 'Unknown');

  // 3. DirectPlay: webm-only rejects .mkv; bidirectional aliases (avc/h264, dca/dts) & VideoProfile space-normalization & VideoBitrate limit
  const webmOnly = { DirectPlayProfiles: [{ Type: 'Video', Container: 'webm', VideoCodec: 'h264', AudioCodec: 'dts' }] };
  const webmRes = await door.call('playback', 'POST', '/Items/m550/PlaybackInfo', {
    headers: { 'user-agent': 'Kodi/21.0' },
    body: { MediaSourceId: 'm550', DeviceProfile: webmOnly },
  });
  assert.strictEqual(webmRes.body.MediaSources[0].SupportsDirectPlay, false, '.mkv must not match webm-only DirectPlayProfile');

  const kodiProfile = {
    directPlayProfiles: [{ type: 'Video', container: 'mkv', videoCodec: 'h264', audioCodec: 'dts' }],
    codecProfiles: [{
      type: 'Video', codec: 'h264',
      conditions: [
        { condition: 'EqualsAny', property: 'VideoProfile', value: 'high|high10' },
        { condition: 'LessThanEqual', property: 'VideoBitrate', value: '20000000' },
      ],
    }],
  };
  const kodiOk = await door.call('playback', 'POST', '/Items/m550/PlaybackInfo', {
    headers: { 'user-agent': 'Kodi/21.0' },
    body: { MediaSourceId: 'm550', PlaySessionId: 'ps-kodi-1', DeviceProfile: kodiProfile },
  });
  assert.strictEqual(kodiOk.body.MediaSources[0].SupportsDirectPlay, true, 'bidirectional avc/h264 + dca/dts + high10 + lowercase DeviceProfile');
  // Complete stream fields for Kotlin SDK
  const vidStream = kodiOk.body.MediaSources[0].MediaStreams.find((s) => s.Type === 'Video');
  const audStream = kodiOk.body.MediaSources[0].MediaStreams.find((s) => s.Type === 'Audio');
  assert.strictEqual(vidStream.IsOriginal, false);
  assert.strictEqual(audStream.VideoRange, 'Unknown');
  assert.strictEqual(audStream.AudioSpatialFormat, 'None');

  // VideoBitrate below source (10 Mbps < 14 Mbps) blocks DirectPlay
  const lowVbr = {
    ...kodiProfile,
    codecProfiles: [{ type: 'Video', codec: 'h264', conditions: [{ condition: 'LessThanEqual', property: 'VideoBitrate', value: '10000000' }] }],
  };
  const lowVbrRes = await door.call('playback', 'POST', '/Items/m550/PlaybackInfo', {
    headers: { 'user-agent': 'Kodi/21.0' },
    body: { MediaSourceId: 'm550', DeviceProfile: lowVbr },
  });
  assert.strictEqual(lowVbrRes.body.MediaSources[0].SupportsDirectPlay, false, 'VideoBitrate CodecProfile condition blocks DirectPlay');

  // 4. DELETE /Videos/ActiveEncodings scoped by PlaySessionId (unknown id must NOT kill all streams!)
  stoppedMounts.length = 0;
  await door.call('stopEncodings', 'DELETE', '/Videos/ActiveEncodings?playSessionId=unknown-other-device');
  assert.strictEqual(stoppedMounts.length, 0, 'unknown playSessionId must not tear down other devices');
  await door.call('stopEncodings', 'DELETE', '/Videos/ActiveEncodings?playSessionId=ps-kodi-1');
  assert.strictEqual(stoppedMounts.length, 1);
  assert.strictEqual(stoppedMounts[0], door.calls.mounts[0]);

  // 5. Backward seek on absolute-timeline HLS player must not add resume origin again
  rememberResumeOrigin('u1', 'm550', 2400);
  assert.strictEqual(progressSeconds('u1', 'm550', 2410), 2410);
  assert.strictEqual(progressSeconds('u1', 'm550', 1200), 1200, 'rewinding after reporting absolute position stays at 1200s');
  // Failed=true stop must not overwrite watch progress
  savedWatch.length = 0;
  await door.call('stopped', 'POST', '/Sessions/Playing/Stopped', {
    body: { ItemId: 'm550', PositionTicks: 500 * 10000000, Failed: true },
  });
  assert.strictEqual(savedWatch.length, 0, 'Failed playback report must not overwrite saved progress');

  // 6. Live TV: EnableDirectPlay=false honored even on native HLS; iOS Safari blocked from raw TS; /LiveTv/Programs/:id & HasAired=false
  const chList = await door.call('liveTvChannels', 'GET', '/LiveTv/Channels');
  const hlsCh = chList.body.Items[0];
  const tsCh = chList.body.Items[1];
  const noDirectHls = await door.call('playback', 'POST', `/Items/${hlsCh.Id}/PlaybackInfo?EnableDirectPlay=false`, { body: {} });
  assert.strictEqual(noDirectHls.body.MediaSources[0].SupportsDirectPlay, false, 'EnableDirectPlay=false overrides native HLS direct play');
  const iosSafariTs = await door.call('playback', 'POST', `/Items/${tsCh.Id}/PlaybackInfo`, {
    headers: { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1' },
    body: {},
  });
  assert.strictEqual(iosSafariTs.body.MediaSources[0].SupportsDirectPlay, false, 'iOS Safari cannot direct-play raw MPEG-TS');
  const upcomingRec = await door.call('liveTvRecommended', 'GET', '/LiveTv/Programs/Recommended?HasAired=false');
  assert.ok(upcomingRec.body.Items.some((p) => /Later/.test(p.Name)), 'HasAired=false without IsAiring returns upcoming programs');
  const progById = await door.call('liveTvProgram', 'GET', `/LiveTv/Programs/${upcomingRec.body.Items[0].Id}`);
  assert.strictEqual(progById.status, 200);
  assert.strictEqual(progById.body.Type, 'Program');

  // 7. Standard Jellyfin endpoints, Localization, Counts, DisplayPreferences persistence, Logo 404, master.m3u8, Search IncludeItemTypes
  const locOpts = await door.call('locale', 'GET', '/Localization/Options');
  assert.ok(Array.isArray(locOpts.body) && locOpts.body[0].Value === 'en-us');
  const cultures = await door.call('cultures', 'GET', '/Localization/Cultures');
  assert.deepStrictEqual(cultures.body[0].ThreeLetterISOLanguageNames, ['eng']);
  const countries = await door.call('countries', 'GET', '/Localization/Countries');
  assert.ok(Array.isArray(countries.body) && countries.body[0].TwoLetterISORegionName === 'US');
  const ratings = await door.call('ratings', 'GET', '/Localization/ParentalRatings');
  assert.ok(Array.isArray(ratings.body) && ratings.body.some((r) => r.Name === 'PG-13'));
  const counts = await door.call('counts', 'GET', '/Items/Counts');
  assert.strictEqual(counts.body.BoxSetCount, 0);
  assert.strictEqual(counts.body.ProgramCount, 0);
  const sess = await door.call('sessions', 'GET', '/Sessions');
  assert.strictEqual(sess.body.length, 1);
  assert.strictEqual(sess.body[0].Capabilities.SupportsContentUploading, false);
  assert.strictEqual(sess.body[0].Capabilities.SupportsSync, false);
  const savePref = await door.call('saveDisplayPrefs', 'POST', '/DisplayPreferences/home.settings?client=roku', {
    body: { SortBy: 'DateCreated', CustomPrefs: { theme: 'dark' } },
  });
  assert.strictEqual(savePref.status, 204);
  const gotPref = await door.call('displayPrefs', 'GET', '/DisplayPreferences/home.settings?client=roku');
  assert.strictEqual(gotPref.body.SortBy, 'DateCreated');
  assert.strictEqual(gotPref.body.Client, 'roku');
  assert.strictEqual(gotPref.body.CustomPrefs.theme, 'dark');
  const logo404 = await door.call('image', 'GET', '/Items/m550/Images/Logo');
  assert.strictEqual(logo404.status, 404, 'missing Logo slot must 404 instead of serving poster');
  const theme = await door.call('theme', 'GET', '/Items/m550/ThemeMedia');
  assert.ok(theme.body.OwnerId, 'ThemeMedia includes OwnerId');
  const sim = await door.call('similar', 'GET', '/Items/m550/Similar');
  assert.strictEqual(sim.body.Items[0].UserData.Played, true, 'Similar items paint watch state');
  const genres = await door.call('genres', 'GET', '/Genres?ParentId=viewmovies');
  assert.ok(genres.body.Items.some((g) => g.Name === 'Action' && g.Type === 'Genre'));
  const genreByName = await door.call('namedGenre', 'GET', '/Genres/Action');
  assert.strictEqual(genreByName.body.Type, 'Genre');
  const hlsMaster = await door.call('videoHls', 'GET', '/Videos/m550/master.m3u8', {
    headers: { 'user-agent': 'Roku/DVP-12.5' },
  });
  assert.strictEqual(hlsMaster.status, 302);
  assert.match(hlsMaster.headers.location, /&fmt=ts\b/);
  const personHints = await door.call('search', 'GET', '/Search/Hints?searchTerm=Actor&IncludeItemTypes=Person');
  assert.strictEqual(personHints.body.SearchHints[0].Type, 'Person');
  const emptyBoxSets = await door.call('shelf', 'GET', '/Items?IncludeItemTypes=BoxSet');
  assert.strictEqual(emptyBoxSets.body.TotalRecordCount, 0);
  const rootF = await door.call('rootFolder', 'GET', '/Items/Root');
  assert.strictEqual(rootF.body.Type, 'AggregateFolder');
  const recs = await door.call('emptyList', 'GET', '/Movies/Recommendations');
  assert.deepStrictEqual(recs.body, []);
  const utc = await door.call('utcTime', 'GET', '/GetUtcTime');
  assert.strictEqual(utc.status, 200);
  assert.match(utc.raw, /^"\d{4}-\d{2}-\d{2}T/);

  // 8. STREAMING_SOCKET_RE keeps HTTP/1.1 Keep-Alive on /Items metadata & posters
  const srvSrc = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
  const reLine = srvSrc.match(/const STREAMING_SOCKET_RE = (\/.*\/i);/);
  assert.ok(reLine, 'STREAMING_SOCKET_RE exists');
  const re = eval(reLine[1]);
  assert.strictEqual(re.test('/Items/m550'), false, 'Keep-Alive stays on for item metadata');
  assert.strictEqual(re.test('/Items/m550/Images/Primary'), false, 'Keep-Alive stays on for posters');
  assert.strictEqual(re.test('/Videos/m550/stream.mkv'), true, 'Socket closes after video stream');
});

test('jellyfin Roku hardware QA polish: UnplayedItemCount leaf/container, local detail sidecar subtitles, Persons search, Resume ExcludeItemTypes', async () => {
  const localLibId = 'a1b2c3d4';
  const localMovieItem = {
    idx: 7,
    kind: 'movie',
    title: 'Test Movie',
    year: 2024,
    file: '/media/Test Movie (2024).mkv',
  };
  const door = fakeDoor({
    shows: {
      '/movie/552?append_to_response=credits,release_dates': {
        id: 552, title: 'Dune', release_date: '2021-10-22', runtime: 155,
      },
      '/tv/2225?append_to_response=credits,content_ratings': {
        id: 2225, name: 'Severance', first_air_date: '2022-02-18', status: 'Returning Series',
        seasons: [{ season_number: 1, name: 'Season 1', episode_count: 9 }],
      },
      '/search/person?query=Actor&include_adult=false': {
        results: [{ id: 9001, name: 'Test Actor', profile_path: '/actor.jpg' }],
      },
    },
    deps: {
      jellyfinWatchGet: (_ctx, key) => {
        if (key === 'tmdb:movie:552') return { position: 600, duration: 9300, watched: false, favorite: true };
        if (key === 'tmdb:tv:2225') return { position: 0, duration: 0, watched: false, favorite: true };
        if (key === 'tmdb:tv:2225:s1') return { position: 0, duration: 0, watched: false, favorite: false };
        return null;
      },
      jellyfinWatchResume: () => [
        { key: 'tmdb:movie:552', position: 600, duration: 9300, watched: false, updatedAt: 2000, meta: { title: 'Dune', year: 2021 } },
        { key: 'tmdb:tv:2225:s1e2', position: 300, duration: 3000, watched: false, updatedAt: 1000, meta: { title: 'Severance', episodeTitle: 'Half Loop', year: 2022 } },
      ],
      localOne: (_ctx, libId, idx) => (libId === localLibId && idx === 7 ? localMovieItem : null),
      localMediaInfo: async (_ctx, libId, idx) => (libId === localLibId && idx === 7 ? {
        seconds: 120,
        probe: {
          format: 'matroska,webm',
          video: [{ codec: 'h264', height: 720, width: 1280 }],
          audio: [{ codec: 'ac3', lang: 'eng', channels: 6 }],
        },
      } : null),
      localSubtitles: (_ctx, libId, idx) => (libId === localLibId && idx === 7
        ? [{ file: '/media/Test Movie (2024).en.srt', ext: 'srt', lang: 'en', title: 'English' }]
        : []),
    },
  });

  // 1. UnplayedItemCount: 0 on leaf items (Movie/Episode) so Roku never shows a purple "1" badge; 1 on unwatched Series/Season
  const movieDet = await door.call('item', 'GET', '/Items/m552');
  assert.strictEqual(movieDet.status, 200);
  assert.strictEqual(movieDet.body.UserData.Played, false);
  assert.strictEqual(movieDet.body.UserData.UnplayedItemCount, 0, 'unwatched Movie must not set UnplayedItemCount > 0');
  const showDet = await door.call('item', 'GET', '/Items/t2225');
  assert.strictEqual(showDet.status, 200);
  assert.strictEqual(showDet.body.UserData.UnplayedItemCount, 1, 'unwatched Series keeps UnplayedItemCount = 1');

  // 2. Local Movie Details includes sidecar subtitles before pressing Play (for Options -> Subtitles on Roku)
  const localDet = await door.call('item', 'GET', `/Items/l${localLibId}i7`);
  assert.strictEqual(localDet.status, 200);
  const subOnItem = (localDet.body.MediaStreams || []).find((s) => s.Type === 'Subtitle');
  const subOnSource = (localDet.body.MediaSources[0].MediaStreams || []).find((s) => s.Type === 'Subtitle');
  assert.ok(subOnItem && subOnSource, 'local movie detail exposes sidecar subtitle track before PlaybackInfo');
  assert.strictEqual(subOnItem.Language, 'en');
  assert.strictEqual(subOnItem.DisplayTitle, 'English');
  assert.strictEqual(subOnItem.Index, subOnSource.Index);

  // 3. GET /Persons supports searchTerm (used by Roku search) while bare /Persons stays an empty page
  const barePersons = await door.call('persons', 'GET', '/Persons');
  assert.strictEqual(barePersons.status, 200);
  assert.strictEqual(barePersons.body.TotalRecordCount, 0);
  const foundPersons = await door.call('persons', 'GET', '/Persons?searchTerm=Actor&Limit=100');
  assert.strictEqual(foundPersons.status, 200);
  assert.strictEqual(foundPersons.body.Items.length, 1);
  assert.strictEqual(foundPersons.body.Items[0].Type, 'Person');
  assert.strictEqual(foundPersons.body.Items[0].Name, 'Test Actor');

  // 4. /UserItems/Resume honors ExcludeItemTypes and gives leaf items UnplayedItemCount: 0 + non-empty ItemId
  const allResume = await door.call('resume', 'GET', '/UserItems/Resume');
  assert.strictEqual(allResume.body.Items.length, 2);
  for (const row of allResume.body.Items) {
    assert.strictEqual(row.UserData.UnplayedItemCount, 0, `${row.Type} resume card must not carry UnplayedItemCount > 0`);
    assert.ok(row.UserData.ItemId, `${row.Type} resume card carries UserData.ItemId`);
  }
  const noMovies = await door.call('resume', 'GET', '/UserItems/Resume?ExcludeItemTypes=Movie');
  assert.deepStrictEqual(noMovies.body.Items.map((i) => i.Type), ['Episode']);
  const noEpisodes = await door.call('resume', 'GET', '/UserItems/Resume?excludeitemtypes=Episode');
  assert.deepStrictEqual(noEpisodes.body.Items.map((i) => i.Type), ['Movie']);
});

test('jellyfin (NEW-11 & NEW-23): zero-based TS/remux resume never snaps backward at origin, and PIN-locked adult profile is excluded when unlocked profile exists', async () => {
  // 1) NEW-11: zero-based stream resumed at 600s reporting 590s elapsed must save 1190s (never snap backward to 590s)
  rememberResumeOrigin('u-zb', 'm603', 600, { zeroBased: true });
  assert.strictEqual(progressSeconds('u-zb', 'm603', 30), 630);
  assert.strictEqual(progressSeconds('u-zb', 'm603', 590), 1190, 'zero-based TS/remux clock must NOT flip to absolute at pos+15>=origin');
  assert.strictEqual(progressSeconds('u-zb', 'm603', 1200), 1800);

  // 2) NEW-23: PIN-locked adult profile is excluded from Jellyfin watch shelves when an unlocked adult profile exists
  const srvSrc = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
  const start = srvSrc.indexOf('function jellyfinWatchProfileIds(');
  const end = srvSrc.indexOf('\nfunction watchRowsForProfilesFromAll(', start);
  assert.ok(start > 0 && end > start);
  const jellyfinWatchProfileIds = new Function(`${srvSrc.slice(start, end)}; return jellyfinWatchProfileIds;`)();

  const mixedIds = jellyfinWatchProfileIds({
    profiles: [
      { id: 'p-open', level: 4 },
      { id: 'p-pin', level: 4, pinHash: 'deadbeef' },
      { id: 'p-kid', level: 0 },
    ],
  });
  assert.ok(mixedIds.includes('p-open'), 'unlocked adult profile stays visible in Jellyfin');
  assert.ok(!mixedIds.includes('p-pin'), 'PIN-locked adult profile must be excluded from Jellyfin when unlocked adult exists');
  assert.ok(!mixedIds.includes('p-kid'), 'restricted kid profile excluded');

  // If ALL adult profiles are PIN-locked, fall back so single-profile PIN users aren't left with an empty shelf
  const allLockedIds = jellyfinWatchProfileIds({
    profiles: [{ id: 'p-only', level: 4, pinHash: 'deadbeef' }],
  });
  assert.ok(allLockedIds.includes('p-only'), 'fallback keeps adult profile when every adult profile is PIN-locked');
});

async function watchSyncFixture(t) {
  const app = await bootServer();
  t.after(() => app.shutdown());
  const token = await setupAdmin(app.port);
  const uid = app.store.read('users').list[0].id;
  const api = (route, body) => httpJson(app.port, body ? 'POST' : 'GET', '/api/' + route, body, token);
  const jf = (method, route) => httpSend(app.port, method, '/Users/' + uid + '/' + route, {
    headers: { 'X-Emby-Authorization': 'MediaBrowser Client="Test", Device="Dev", DeviceId="d1", Version="1", Token="' + token + '"' },
  });
  app.settings.update((s) => ({ ...s, jellyfinApps: true }));
  const link = (handler) => {
    const { Trakt } = require('../server/trakt');
    t.mock.method(Trakt.prototype, 'api', async (_uid, route, method = 'GET', body) =>
      (await handler(route, method, body)) || { status: 200, json: method === 'GET' ? [] : {} });
    app.settings.update((s) => ({
      ...s, traktClientId: 'test', traktClientSecret: 'test',
      traktTokens: { [uid]: { username: 'local', access_token: 'test', expires_at: Date.now() + 3600000 } },
    }));
  };
  return { ...app, uid, api, jf, link };
}

test('watch sync: delayed Jellyfin favorite merges into the latest progress, duration and metadata', async (t) => {
  const { uid, api, jf, store } = await watchSyncFixture(t);
  const key = 'tmdb:movie:8172';
  const { TmdbProxy } = require('../server/tmdb');
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  t.mock.method(TmdbProxy.prototype, 'get', async () => {
    started.resolve();
    await release.promise;
    return { id: 8172, title: 'Lookup', runtime: 90 };
  });
  await api('watch', { key, position: 210, duration: 0, meta: { title: 'Earlier' } });
  const pending = jf('POST', 'FavoriteItems/m8172');
  try {
    await Promise.race([started.promise, pending.then(() => assert.fail('expected pending metadata lookup'))]);
    assert.strictEqual((await api('watch', { key, position: 612, duration: 7300, meta: { title: 'Current' } })).status, 200);
  } finally { release.resolve(); }
  const result = await pending;
  assert.strictEqual(result.status, 200);
  assert.strictEqual(result.json.PlaybackPositionTicks, 612 * 10000000);
  store.flush();
  store.cache.delete('watch');
  const row = store.read('watch')[uid + ':default:' + key];
  assert.deepStrictEqual([row.favorite, row.position, row.duration, row.meta.title], [true, 612, 7300, 'Current']);
});

test('watch sync: a single failed read rejects a favorite without resetting progress', async (t) => {
  const { api, jf, store } = await watchSyncFixture(t);
  await api('watch', { key: 'tmdb:movie:8173', position: 375, duration: 7200, meta: { title: 'Favorite' } });
  store.flush();
  store.cache.delete('watch');
  const read = fs.readFileSync;
  let failed = false;
  t.mock.method(fs, 'readFileSync', function (file, ...args) {
    if (!failed && String(file) === path.join(process.env.TRIBOON_DATA, 'watch.json')) {
      failed = true;
      throw Object.assign(new Error('single read failure'), { code: 'EIO' });
    }
    return read.call(this, file, ...args);
  });
  assert.strictEqual((await jf('POST', 'FavoriteItems/m8173')).status, 503);
  assert.ok(failed);
  const retried = await jf('POST', 'FavoriteItems/m8173');
  assert.strictEqual(retried.status, 200);
  assert.strictEqual(retried.json.PlaybackPositionTicks, 375 * 10000000);
  assert.strictEqual(retried.json.IsFavorite, true);
});

test('watch sync: clearing history retains favorite on the Jellyfin shelf without a progress row', async (t) => {
  const { api, jf } = await watchSyncFixture(t);
  const key = 'tmdb:movie:8174';
  for (const [route, body] of [
    ['watch', { key, watched: false, unwatch: true }],
    ['watch/bulk', { items: [{ key }], watched: false }],
    ['watch', { key, remove: true }],
  ]) {
    await api('watch', { key, watched: true, duration: 7200, meta: { title: 'Favorite' } });
    assert.ok((await jf('POST', 'FavoriteItems/m8174')).json.IsFavorite);
    assert.strictEqual((await api(route, body)).status, 200);
    const data = (await jf('GET', 'Items/m8174/UserData')).json;
    assert.deepStrictEqual([data.IsFavorite, data.Played, data.PlaybackPositionTicks], [true, false, 0]);
    assert.strictEqual((await jf('GET', 'Items?Filters=IsFavorite&IncludeItemTypes=Movie&Recursive=true')).json.TotalRecordCount, 1);
    assert.ok(!(await api('watch')).json.some((row) => row.key === key));
  }
});

test('watch sync: unwatching a favorite episode makes it eligible for Up Next again', async (t) => {
  const { api, jf, settings } = await watchSyncFixture(t);
  const { TmdbProxy } = require('../server/tmdb');
  t.mock.method(TmdbProxy.prototype, 'get', async (resource) => resource.includes('/season/')
    ? { episodes: [1, 2, 3].map((episode_number) => ({ episode_number, air_date: '2020-01-01' })) }
    : { name: 'Example', status: 'Ended', seasons: [{ season_number: 1, episode_count: 3 }] });
  settings.update((s) => ({ ...s, tmdbKey: 'test' }));
  const second = 'tmdb:tv:8199:s1e2';
  const items = ['tmdb:tv:8199:s1e1', second].map((key) => ({ key, duration: 1800, meta: { title: 'Example' } }));
  await api('watch/bulk', { watched: true, items });
  await jf('POST', 'FavoriteItems/e8199s1e2');
  assert.strictEqual((await jf('DELETE', 'PlayedItems/e8199s1e2')).json.IsFavorite, true);
  assert.strictEqual((await api('watch/next')).json[0].key, second);
  await api('watch/bulk', { watched: true, items });
  await api('watch/bulk', { watched: false, items: [items[1]] });
  assert.strictEqual((await api('watch/next')).json[0].key, second);
});

test('watch sync: bulk unwatch scans the table a bounded number of times and keeps another profile’s finish', async (t) => {
  const { uid, api, store } = await watchSyncFixture(t);
  const items = Array.from({ length: 500 }, (_, i) => ({ key: 'tmdb:tv:8175:s1e' + (i + 1) }));
  await api('watch/bulk', { items: items.slice(0, 2), watched: true });
  const rows = store.read('watch');
  rows[uid + ':other:' + items[0].key] = { watched: true, updatedAt: 1 };
  rows[uid + ':other:' + items[1].key] = { watched: true, hidden: true, updatedAt: 1 };
  for (const it of items.slice(2)) rows[uid + ':default:' + it.key] = { watched: true, updatedAt: 1 };
  let scans = 0;
  store.write('watch', new Proxy(rows, { ownKeys(obj) { scans++; return Reflect.ownKeys(obj); } }));
  const result = await api('watch/bulk', { items, watched: false });
  assert.strictEqual(result.json.count, 500);
  assert.ok(scans < 8, 'watch table scans for 500 removals: ' + scans);
  const stats = (await api('watch-stats?range=week')).json;
  assert.deepStrictEqual(stats.recent.map((it) => it.key), [items[0].key]);
});

test('watch sync: progress on an existing title skips pruning, growth evicts only this account’s oldest row', async (t) => {
  const { uid, api, store } = await watchSyncFixture(t);
  const prefix = uid + ':default:tmdb:movie:';
  const rows = { 'other:default:tmdb:movie:1': { updatedAt: 0 } };
  for (let i = 1; i <= 15000; i++) rows[prefix + i] = { updatedAt: i, position: i };
  store.write('watch', rows);
  let scans = 0;
  const update = store.update;
  t.mock.method(store, 'update', function (table, fallback, mutate) {
    if (table !== 'watch') return update.call(this, table, fallback, mutate);
    return update.call(this, table, fallback, (all) => {
      const proxy = new Proxy(all, { ownKeys(obj) { scans++; return Reflect.ownKeys(obj); } });
      const next = mutate(proxy);
      return next === proxy ? all : next;
    });
  });
  assert.strictEqual((await api('watch', { key: 'tmdb:movie:1', position: 612 })).status, 200);
  assert.strictEqual(scans, 0, 'a progress checkpoint must not scan every profile');
  assert.strictEqual((await api('watch', { key: 'tmdb:movie:15001', position: 120 })).status, 200);
  const saved = store.read('watch');
  assert.strictEqual(Object.keys(saved).length, 15001);
  assert.ok(saved['other:default:tmdb:movie:1']);
  assert.strictEqual(saved[prefix + '1'].position, 612);
  assert.ok(!saved[prefix + '2']);
  assert.strictEqual(saved[prefix + '15001'].position, 120);
});

test('watch sync: a stale Trakt list cannot undo a local removal during drain or import after unlink', async (t) => {
  const { api, link, store, uid } = await watchSyncFixture(t);
  const { Trakt } = require('../server/trakt');
  const key = 'tmdb:movie:8176';
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const fetched = Promise.withResolvers(), resume = Promise.withResolvers();
  const original = Trakt.prototype.drainPendingOps;
  t.mock.method(Trakt.prototype, 'drainPendingOps', async function (id) {
    started.resolve();
    await release.promise;
    return original.call(this, id);
  });
  await api('watchlist', { key, on: true });
  let loads = 0;
  link(async (route, method) => {
    if (method === 'GET' && route === '/sync/watchlist') {
      if (++loads === 2) { fetched.resolve(); await resume.promise; }
      return { status: 200, json: [{ type: 'movie', movie: { title: 'Removed', ids: { tmdb: 8176 } } }] };
    }
  });
  const pull = api('trakt/pull', {});
  try {
    await Promise.race([started.promise, pull.then(() => assert.fail('expected drain'))]);
    await api('watchlist', { key, on: false });
  } finally { release.resolve(); }
  const first = await pull;
  assert.strictEqual(first.json.imported, 0);
  const next = api('trakt/pull', {});
  try {
    await Promise.race([fetched.promise, next.then(() => assert.fail('expected remote list'))]);
    assert.strictEqual((await api('trakt/unlink', {})).status, 200);
  } finally { resume.resolve(); }
  assert.strictEqual((await next).status, 409);
  assert.ok(!store.read('watchlist')[uid + ':' + key]);
});

test('watch sync: Jellyfin unwatch removes Trakt history and survives stale watched snapshots', async (t) => {
  const { api, jf, link } = await watchSyncFixture(t);
  const key = 'tmdb:movie:8177';
  await api('watch', { key, watched: true, duration: 7200, meta: { title: 'Unwatched' } });
  for (const k of ['tmdb:tv:8377', 'tmdb:tv:8277:s2e3']) {
    await api('watch', { key: k, watched: true, duration: 1800, meta: { title: 'Series' } });
  }
  const removals = [];
  link((route, method, body) => {
    if (route === '/sync/history/remove') removals.push(body);
    if (route === '/sync/watched/movies') return { status: 200, json: [{ movie: { title: 'Unwatched', ids: { tmdb: 8177 } } }] };
  });
  assert.strictEqual((await jf('DELETE', 'PlayedItems/m8177')).json.Played, false);
  const sync = await api('trakt/sync', {});
  assert.strictEqual(sync.status, 200);
  assert.strictEqual(sync.json.totalWatched, 1);
  assert.strictEqual(removals.length, 1);
  assert.strictEqual(removals[0].movies[0].ids.tmdb, 8177);
  assert.strictEqual((await jf('GET', 'Items/m8177/UserData')).json.Played, false);
  assert.strictEqual((await jf('DELETE', 'PlayedItems/t8377')).json.Played, false);
  assert.strictEqual((await jf('DELETE', 'PlayedItems/e8277s2e3')).json.Played, false);
  assert.strictEqual((await api('trakt/sync', {})).status, 200);
  assert.strictEqual(removals.length, 2, 'never expand a Jellyfin series flag into removal of every episode');
  assert.deepStrictEqual(removals[1].shows, [{ ids: { tmdb: 8277 }, seasons: [{ number: 2, episodes: [{ number: 3 }] }] }]);
});

test('watch sync: Trakt reports refused imports and recovers on retry', async (t) => {
  const { api, link, store } = await watchSyncFixture(t);
  link((route) => {
    if (route === '/sync/watched/movies') return { status: 200, json: [{ movie: { title: 'Imported', ids: { tmdb: 8178 } } }] };
    if (route === '/sync/watchlist') return { status: 200, json: [{ type: 'movie', movie: { title: 'Watchlist', ids: { tmdb: 8178 } } }] };
  });
  store.write('watch', {});
  store.write('watchlist', {});
  store.flush();
  const read = fs.readFileSync;
  let unavailable = 'watch';
  t.mock.method(fs, 'readFileSync', function (file, ...args) {
    if (unavailable && String(file) === path.join(process.env.TRIBOON_DATA, unavailable + '.json')) {
      throw Object.assign(new Error('read unavailable'), { code: 'EIO' });
    }
    return read.call(this, file, ...args);
  });
  store.cache.delete('watch');
  assert.strictEqual((await api('trakt/sync', {})).status, 503);
  unavailable = 'watchlist';
  store.cache.delete('watchlist');
  assert.strictEqual((await api('trakt/pull', {})).status, 503);
  unavailable = null;
  assert.strictEqual((await api('trakt/sync', {})).json.watched, 1);
  assert.strictEqual((await api('trakt/pull', {})).status, 200);
});
