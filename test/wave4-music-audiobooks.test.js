'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');

const { scoreAudiobook, rankAudiobooks } = require('../server/scoring');
const { Pipeline, parseWantedBook, bookMatches } = require('../server/pipeline');
const { Store, VerdictCache } = require('../server/store');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Run the actual browser handlers with deferred media/network completions, without a live account.
const audioUiSource = fs.readFileSync(path.join(__dirname, '..', 'web', 'index.html'), 'utf8');
function audioHandlers(names, deps) {
  const src = audioUiSource;
  const defs = names.map((name) => {
    const at = src.indexOf('function ' + name + '(');
    assert.ok(at >= 0, name);
    return src.slice(src.lastIndexOf('\n', at) + 1, src.indexOf('\n}', at) + 2);
  });
  return new Function(...Object.keys(deps), defs.join('\n') + '\nreturn {' + names.join(',') + '};')(...Object.values(deps));
}

test('audio handoff: stop cancels a pending skip, late mix and stale play rejection', async () => {
  const S = { view: 'music', musicQueue: [{}, {}], musicCur: {}, musicIdx: 0 };
  const noop = () => {};
  const mix = Promise.withResolvers(), play = Promise.withResolvers();
  const events = [], timers = new Set();
  const el = { classList: { add: noop, remove: noop } };
  const h = audioHandlers(['safeMusicPlay', 'finalizeMusicTrackFailure', 'startMusicFeed', 'closeMusicPlayer'], {
    S, $: () => el, document: { body: el }, mAudio: { play: () => play.promise, pause: noop, removeAttribute: noop, load: noop },
    api: () => mix.promise, toast: (msg) => events.push(msg), setPlayIcon: () => events.push('icon'),
    setTimeout: (cb) => { timers.add(cb); return cb; }, clearTimeout: (cb) => timers.delete(cb),
    musicNext: () => events.push('skip'), playMusic: () => events.push('mix'),
    clearMusicSleep: noop, clearMusicMediaSession: noop, markMusicCur: noop,
  });
  h.safeMusicPlay();
  const loading = h.startMusicFeed({ query: 'mix' });
  h.finalizeMusicTrackFailure();
  assert.equal(timers.size, 1);
  h.closeMusicPlayer();
  events.length = 0;
  for (const fire of timers) fire();
  play.reject(new Error('late failure'));
  mix.resolve({ results: [{}] });
  await loading;
  assert.deepEqual(events, []);
  assert.equal(S.musicQueue.length, 0);
});

test('audio handoff: next joins playlist prefetch in background and respects user track changes', async () => {
  for (const changed of [false, true]) {
    const tracks = [{}], page = Promise.withResolvers();
    const S = { view: 'music', musicPlaylist: { tracks, hasMore: true, offset: 1 }, musicQueue: tracks, musicIdx: 0, _musicPlayTicket: 1 };
    let requests = 0, advanced = 0;
    const h = audioHandlers(['loadMusicPlaylistPage', 'musicQueueCanExtend', 'extendMusicQueueThenNext'], {
      S, MUSIC_PAGE_SIZE: 1, api: () => { requests++; return page.promise; }, $: () => null,
      musicNext: () => advanced++, toast: assert.fail,
    });
    const warming = h.loadMusicPlaylistPage();
    assert.equal(h.musicQueueCanExtend(tracks), true);
    S.view = 'home';
    const next = h.extendMusicQueueThenNext(true);
    if (changed) S._musicPlayTicket++;
    page.resolve({ results: [{}] });
    await Promise.all([warming, next]);
    assert.equal(requests, 1);
    assert.equal(tracks.length, 2);
    assert.equal(advanced, changed ? 0 : 1);
  }
});

test('audio handoff: opening Music home preserves a playing playlist, manual play enables stream refresh', async () => {
  const tracks = [{}];
  const S = { musicQueue: tracks, musicPlaylist: { tracks, hasMore: true }, _musicAutoplayWanted: false };
  const h = audioHandlers(['showMusicHome', 'musicQueueCanExtend', 'safeMusicPlay'], {
    S, $: () => ({ classList: { remove() {} } }), syncMusicClear() {}, mAudio: { play: async () => {} },
  });
  h.showMusicHome();
  assert.equal(h.musicQueueCanExtend(tracks), true);
  await h.safeMusicPlay();
  assert.equal(S._musicAutoplayWanted, true);
});

test('audio handoff: chapter zero overrides resume and a changed book releases the late mount', async () => {
  const AB = { asin: 'A', detailReq: 1 }, mount = Promise.withResolvers(), released = [];
  let resumes = 0, requested = 0;
  const h = audioHandlers(['abStartPlay'], {
    AB, S: { view: 'audiobooks' }, $: () => ({ classList: { contains: () => true } }),
    captureOwner: () => ({ same: () => true }), abHasExternalSources: () => true,
    abResumePos: async () => { resumes++; return 90; },
    api: () => { requested++; return mount.promise; }, releasePlaybackSession: (sid) => released.push(sid),
  });
  const playing = h.abStartPlay({ title: 'A' }, null, 0);
  await Promise.resolve();
  assert.equal(requested, 1);
  AB.asin = 'B';
  AB.detailReq++;
  mount.resolve({ sessionId: 'A-session' });
  await playing;
  assert.equal(resumes, 0);
  assert.deepEqual(released, ['A-session']);
  assert.equal(AB.now, undefined);
});

test('audio handoff: cancelling public audio during resume preserves the previous book', async () => {
  const previous = { book: { title: 'Current' } }, AB = { now: previous, sessionId: 'current' };
  const S = { view: 'audiobooks' }, resume = Promise.withResolvers(), released = [];
  const h = audioHandlers(['abPlayPubaudio'], {
    AB, S, $: () => ({ classList: { contains: () => false } }), toast: () => {},
    api: async () => ({ tracks: [{ url: 'file' }] }), abResumePos: () => resume.promise,
    releasePlaybackSession: (sid) => released.push(sid),
  });
  const playing = h.abPlayPubaudio({ title: 'New', source: 'free', id: '1' });
  await Promise.resolve();
  S.view = 'home';
  resume.resolve({ track: 0 });
  await playing;
  assert.equal(AB.now, previous);
  assert.deepEqual(released, []);
});

test('audio handoff: D-pad can reach mini Stop and return to covers, yielding to fullscreen music', () => {
  let focus = 'abMini', musicOpen = false;
  const clicked = [];
  const h = audioHandlers(['abHandleKey'], {
    AB: { zone: 'abMini' }, S: { view: 'audiobooks' },
    $: (id) => ({ id, click: () => clicked.push(id), classList: { contains: (c) =>
      c === 'focus' ? focus === id : (id === 'abMini' && c === 'show') || (id === 'musicNow' && musicOpen) } }),
    applyFocus: (el) => { focus = el.id; }, restoreAbSelection: () => { focus = 'cover'; },
  });
  const key = (k) => h.abHandleKey({ preventDefault() {}, stopPropagation() {} }, k);
  for (const k of ['ArrowRight', 'ArrowRight', 'ArrowLeft', 'Enter', 'ArrowRight', 'Enter']) assert.equal(key(k), true);
  assert.deepEqual(clicked, ['abMiniPlay', 'abMiniStop']);
  assert.equal(focus, 'cover');
  musicOpen = true;
  assert.equal(key('ArrowRight'), false);
});

test('audio handoff: desktop shortcuts seek once, TV arrows navigate and seek ten seconds only on the slider', () => {
  const audio = { currentTime: 60, duration: 300 };
  const AB = { pZone: 'transport', pIdx: 2 };
  let tv = false, desktop;
  const document = { addEventListener: (key, handler) => { desktop = handler; } };
  const $ = (id) => id === 'abAudio' ? audio : { classList: { contains: () => id === 'abPlayer' } };
  const abIsTv = () => tv;
  const at = audioUiSource.indexOf("document.addEventListener('keydown'", audioUiSource.indexOf('// Desktop/browser keyboard shortcuts while the audiobook'));
  const end = audioUiSource.indexOf('\n  });', at);
  assert.ok(at > 0 && end > at);
  new Function('document', '$', 'abIsTv', 'audio', audioUiSource.slice(at, end + 6))(document, $, abIsTv, audio);
  const h = audioHandlers(['abHandleKey', 'abPlayerKey'], {
    AB, $, abIsTv, AB_TRANSPORT: ['prev', 'back', 'play', 'forward', 'next'],
    abPlayerFocus: (zone, idx) => { AB.pZone = zone; AB.pIdx = idx; },
  });
  const key = (key) => {
    let prevented = false;
    const e = { key, preventDefault() { prevented = true; }, stopPropagation() {} };
    assert.equal(h.abHandleKey(e, key), true);
    desktop(e);
    return prevented;
  };
  assert.equal(key('Tab'), false);
  assert.equal(key('Enter'), false);
  key('ArrowUp');
  key('ArrowRight');
  assert.deepEqual([audio.currentTime, AB.pZone, AB.pIdx], [90, 'transport', 2]);
  tv = true;
  key('ArrowRight');
  assert.deepEqual([audio.currentTime, AB.pIdx], [90, 3]);
  key('ArrowUp');
  key('ArrowRight');
  assert.deepEqual([audio.currentTime, AB.pZone], [100, 'seek']);
});

test('audio handoff: DOM media keys route to active audiobook even before the native session starts', () => {
  const calls = [], AB = { now: {} };
  const h = audioHandlers(['musicTransport', 'abNativeTransport'], {
    S: {}, AB, $: () => ({ play: async () => calls.push('play'), pause: () => calls.push('pause') }),
    abJumpChapter: (dir) => calls.push(dir), stopAudiobook: () => { calls.push('stop'); AB.now = null; },
  });
  for (const action of ['play', 'pause', 'next', 'prev', 'stop']) assert.equal(h.musicTransport(action), true);
  assert.equal(h.musicTransport('next'), false);
  assert.deepEqual(calls, ['play', 'pause', 1, -1, 'stop']);
});

test('audio handoff: rapid chapter changes keep only one metadata handler and cannot seek a new book', async () => {
  const pending = Promise.withResolvers(), listeners = new Set();
  const audio = { currentTime: 0, play: () => pending.promise,
    addEventListener: (type, fn) => listeners.add(fn), removeEventListener: (type, fn) => listeners.delete(fn) };
  const AB = { now: { multi: true, tracks: [{ url: 'first' }, { url: 'second' }] } };
  const h = audioHandlers(['abLoadTrack', 'abClearPendingSeek'], {
    AB, $: (id) => id === 'abAudio' ? audio : {}, abTrackLabel: () => '', updateAbMini() {},
  });
  for (let i = 0; i < 50; i++) h.abLoadTrack(i % 2, 90);
  assert.equal(listeners.size, 1);
  AB.now = { multi: false };
  h.abClearPendingSeek();
  pending.resolve();
  await pending.promise;
  assert.equal(listeners.size, 0);
  assert.equal(audio.currentTime, 0);
});

test('audio handoff: genre navigation and asynchronously inserted shelves honor the visible selection', () => {
  let focused = null, clicked = null;
  const el = (id) => ({ id, dataset: {}, click() { clicked = id; }, classList: { contains: (c) => c === 'focus' && focused && focused.id === id } });
  const chips = [el('all'), el('history')], cards = [el('inserted'), el('original')];
  chips[0].nextElementSibling = chips[1];
  const AB = { zone: 'abSearch', focusIdx: 0 }, search = el('abSearch'), document = { activeElement: search };
  const bar = { offsetParent: {}, querySelector: (q) => q.endsWith('.focus') ? focused : chips[0] };
  const $ = (id) => id === 'abSearch' ? search : id === 'abGenres' ? bar : el(id);
  const h = audioHandlers(['abHandleKey', 'abFocusGenre'], {
    AB, S: { view: 'audiobooks' }, document, $, abBrowseCards: () => cards,
    applyFocus: (item) => { focused = item; document.activeElement = null; },
  });
  const key = (k) => h.abHandleKey({ preventDefault() {}, stopPropagation() {} }, k);
  for (const k of ['ArrowDown', 'ArrowRight', 'Enter']) assert.equal(key(k), true);
  assert.equal(clicked, 'history');
  AB.zone = 'ab'; focused = cards[1];
  assert.equal(key('Enter'), true);
  assert.equal(clicked, 'original');
});

test('wave4: scoreAudiobook honors health verdicts and disqualifies 7z/iso containers', () => {
  const ranked = rankAudiobooks([
    { name: 'Author - Book [M4B] Unabridged', sizeBytes: 400e6, health: 'missing' },
    { name: 'Author - Book [M4B] Unabridged.7z', sizeBytes: 400e6 },
    { name: 'Author - Book Unabridged MP3 64kbps', sizeBytes: 380e6, health: 'verified' },
    { name: 'Author - Book [M4B] Unabridged', sizeBytes: 400e6, health: 'playback-failed' },
  ]);
  assert.ok(ranked[0].name.includes('MP3 64kbps'), `healthy MP3 must beat dead/7z/failed M4Bs (got ${ranked[0].name})`);
  assert.ok(ranked.find((r) => r.health === 'missing').score < -5000, 'missing verdict disqualifies audiobook');
  assert.ok(ranked.find((r) => r.name.endsWith('.7z')).score < -5000, '7z container disqualifies audiobook');
  assert.ok(ranked.find((r) => r.health === 'playback-failed').score < ranked[0].score, 'playback-failed demotes audiobook');
});

test('wave4: bookMatches folds diacritics, handles Audible subtitles, and requires surname (not first name)', () => {
  // Diacritics
  const lesMis = parseWantedBook('Les Misérables', 'Victor Hugo');
  assert.ok(bookMatches('Victor Hugo - Les Miserables [M4B] Unabridged', lesMis), 'diacritics fold cleanly');

  // Audible subtitle stripped fallback
  const phm = parseWantedBook('Project Hail Mary: A Novel (Unabridged)', 'Andy Weir');
  assert.ok(bookMatches('Andy Weir - Project Hail Mary [M4B]', phm), 'Audible subtitle does not block clean Usenet release');

  // Surname required — first name alone ("John") must not match another author
  const grisham = parseWantedBook('The Firm', 'John Grisham');
  assert.ok(bookMatches('The Firm - Grisham [M4B]', grisham), 'surname matches');
  assert.ok(!bookMatches('The Firm - John Smith [M4B]', grisham), 'different author sharing first name rejected');
});

test('wave4: searchAudiobook does not early-break when strategy 1 only finds an ebook', async () => {
  const rss = (items) => `<?xml version="1.0"?><rss><channel>${items.map((i) =>
    `<item><title>${i.name}</title><enclosure url="${i.url}" length="${i.size}"/></item>`).join('')}</channel></rss>`;
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const cat = u.searchParams.get('cat');
    res.writeHead(200, { 'content-type': 'application/rss+xml' });
    if (cat === '3030') {
      return res.end(rss([{ name: 'Andy Weir - Project Hail Mary EPUB', url: 'http://x/eb.nzb', size: 3e6 }]));
    }
    return res.end(rss([{ name: 'Andy Weir - Project Hail Mary [M4B] Unabridged', url: 'http://x/ab.nzb', size: 420e6 }]));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-w4-'));
  try {
    const pipeline = new Pipeline({
      pool: () => null,
      verdicts: new VerdictCache(new Store(dir)),
      mounts: new Map(),
      indexers: () => [{ name: 'ix', url: `http://127.0.0.1:${srv.address().port}`, apikey: 'k' }],
    });
    const { candidates } = await pipeline.searchAudiobook({ title: 'Project Hail Mary', author: 'Andy Weir' });
    assert.ok(candidates.some((c) => c.name.includes('[M4B]') && c.score > 0), 'continued past ebook-only cat 3030 hit to find playable M4B');
  } finally {
    await new Promise((r) => srv.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('wave4: playAudiobook marks session.audiobook so advance() preserves audiobook: true', async () => {
  const pipeline = new Pipeline({
    pool: () => null,
    verdicts: { get: () => null, set: () => {} },
    mounts: new Map(),
  });
  let seenAdvanceOpts = [];
  pipeline.searchAudiobook = async () => ({
    candidates: [
      { name: 'Author - Book [M4B] A', pickKey: 'a', score: 100, nzbUrl: 'http://x/a.nzb' },
      { name: 'Author - Book [M4B] B', pickKey: 'b', score: 90, nzbUrl: 'http://x/b.nzb' },
    ],
    errors: [],
  });
  pipeline._advance = async (session, opts) => {
    seenAdvanceOpts.push({ audiobook: !!opts.audiobook, sid: session.id });
    return { session, vf: { id: 'm1', streamable: true }, candidate: session.candidates[0], attempts: [] };
  };
  const first = await pipeline.playAudiobook({ title: 'Book', author: 'Author' });
  assert.equal(first.session.audiobook, true, 'PlaySession persists audiobook flag');
  await pipeline.advance(first.session.id, {});
  assert.equal(seenAdvanceOpts.length, 2);
  assert.equal(seenAdvanceOpts[1].audiobook, true, 'advance() preserves audiobook: true');
});

test('wave4 audit: ytmusic ytArgs pins IPv4, enables Node JS runtime on 2026+ yt-dlp, and server/client guard 302/HLS/pubaudio CSP', () => {
  const ytSrc = fs.readFileSync(path.join(__dirname, '..', 'server', 'ytmusic.js'), 'utf8');
  const srvSrc = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
  const webSrc = fs.readFileSync(path.join(__dirname, '..', 'web', 'index.html'), 'utf8');

  assert.match(ytSrc, /--force-ipv4/, 'yt-dlp pins IPv4 to match Node proxy family:4');
  assert.match(ytSrc, /--js-runtimes', 'node'/, 'yt-dlp 2025.11+ enables Node JS runtime');
  assert.match(ytSrc, /protocol!\*=m3u8/, 'music format selector prefers progressive HTTP audio over HLS');
  assert.match(srvSrc, /\[301, 302, 303, 307, 308\]\.includes\(up\.statusCode\)/, 'proxyResolvedYoutube follows 302 redirects instead of emitting 0-byte 200');
  assert.match(srvSrc, /family: 4/, 'proxyResolvedYoutube pins IPv4');
  assert.match(srvSrc, /\/api\/pubaudio\/stream\?u=/, 'pubaudioTracks rewrites external archive.org URLs to same-origin proxy');
  assert.match(srvSrc, /api\\\/music\\\/token\\\/|musicToken:\s*async/, 'music token refresh route is registered');
  assert.match(webSrc, /id="pinPad"/, 'PIN gate includes touch & D-pad 0-9 keypad');
  assert.match(webSrc, /openGate === \$\('gatePin'\) && \$\('pinPad'\)/, 'PIN keypad supports 2D 3-column TV D-pad navigation');
  assert.match(webSrc, /id="gateOnboard"/, 'First-run host onboarding checklist is present');
  assert.match(webSrc, /function focusHostOnboardingStep\(\)/, 'Host onboarding focuses active step for TV D-pad');
  assert.match(webSrc, /function renderScoringManager\(restoreFocus = null\)/, 'Scoring manager preserves TV D-pad focus when toggling rules or removing chips');
  assert.match(webSrc, /id="pgCloseBtn"/, 'In-player Live TV guide includes Close button');
  assert.match(webSrc, /id="pgSearch"/, 'In-player Live TV guide includes channel filter input');
  assert.match(webSrc, /id="prefSkipProfilePicker"/, 'Profile & Pins exposes per-device skip-picker toggle');
});

test('startup profile picker: asks on fresh open when 2+ profiles exist, keeps session across reloads, and respects device skip toggle', async () => {
  const webSrc = fs.readFileSync(path.join(__dirname, '..', 'web', 'index.html'), 'utf8');
  const start = webSrc.indexOf('async function enterApp() {');
  const end = webSrc.indexOf('async function enterAppShell() {', start);
  assert.ok(start > 0 && end > start, 'enterApp() function extracted');
  const enterAppSrc = webSrc.slice(start, end);

  const runEnterApp = async ({ profiles, saved, sessionId, skipPicker, proofs = new Map() }) => {
    const ls = new Map();
    if (saved) ls.set('triboon.profile', saved);
    if (skipPicker) ls.set('triboon.profileSkipPicker', '1');
    const ss = new Map();
    if (sessionId) ss.set('triboon.profileSession', sessionId);
    const S = { user: { id: 'u1', profiles }, serverInfo: { needsSetup: false }, profile: null };
    let outcome = null;
    const fn = new Function(
      'S', 'api', 'localStorage', 'sessionStorage', 'profileProofs', 'enterAppShell', 'showProfilePicker',
      `${enterAppSrc}\nreturn enterApp();`
    );
    await fn(
      S,
      async () => ({}),
      { getItem: (k) => (ls.has(k) ? ls.get(k) : null) },
      { getItem: (k) => (ss.has(k) ? ss.get(k) : null) },
      proofs,
      () => { outcome = { screen: 'app', profile: S.profile && S.profile.id }; },
      () => { outcome = { screen: 'picker', profile: S.profile && S.profile.id }; },
    );
    return outcome;
  };

  const single = [{ id: 'p1', name: 'Owner', locked: false }];
  const multi = [
    { id: 'p1', name: 'Dad', locked: false },
    { id: 'p2', name: 'Kids', locked: false },
  ];
  const multiPin = [
    { id: 'p1', name: 'Dad', locked: true },
    { id: 'p2', name: 'Kids', locked: false },
  ];

  // 1. Single unlocked profile goes straight to app
  assert.deepStrictEqual(await runEnterApp({ profiles: single }), { screen: 'app', profile: 'p1' });
  // 2. 2+ profiles on fresh open (even with saved last profile) asks "Who's watching?"
  assert.deepStrictEqual(await runEnterApp({ profiles: multi, saved: 'p1' }), { screen: 'picker', profile: null });
  // 3. Same-session reload resumes active profile without re-nagging
  assert.deepStrictEqual(await runEnterApp({ profiles: multi, saved: 'p1', sessionId: 'p2' }), { screen: 'app', profile: 'p2' });
  // 4. Device opted into "Skip picker" opens straight to last-used unlocked profile
  assert.deepStrictEqual(await runEnterApp({ profiles: multi, saved: 'p2', skipPicker: true }), { screen: 'app', profile: 'p2' });
  // 5. PIN-locked profile still asks for picker/PIN even when skipPicker is ON
  assert.deepStrictEqual(await runEnterApp({ profiles: multiPin, saved: 'p1', skipPicker: true }), { screen: 'picker', profile: null });
  // 6. Verified PIN proof in session enters smoothly
  assert.deepStrictEqual(
    await runEnterApp({ profiles: multiPin, saved: 'p1', sessionId: 'p1', proofs: new Map([['p1', 'tok']]) }),
    { screen: 'app', profile: 'p1' }
  );
});

test('child/teen web PIN proofs & admin shell safety: session-only proofs, clearOthers on switch, admin tabs hidden on Kids, parental lock tip', () => {
  const webSrc = fs.readFileSync(path.join(__dirname, '..', 'web', 'index.html'), 'utf8');
  // 1. profileProofs uses sessionStorage (never localStorage.setItem) and supports clearOthers
  const start = webSrc.indexOf('const profileProofs = {');
  const end = webSrc.indexOf('const api = async function api(', start);
  assert.ok(start > 0 && end > start, 'profileProofs extracted');
  const ppSrc = webSrc.slice(start, end);
  assert.match(ppSrc, /sessionStorage\.setItem\(`triboon\.proof\.\$\{id\}`/, 'PIN proofs are saved in sessionStorage only');
  assert.doesNotMatch(ppSrc, /localStorage\.setItem\(`triboon\.proof\./, 'PIN proofs are never persisted in localStorage');
  assert.match(ppSrc, /clearOthers\(keepId\)/, 'profileProofs supports clearing other profiles on switch');

  // Execute profileProofs in isolation to verify clearOthers + legacy localStorage cleanup
  const makeStore = () => {
    const m = new Map();
    return {
      get length() { return m.size; },
      key: (i) => [...m.keys()][i] ?? null,
      getItem: (k) => (m.has(k) ? m.get(k) : null),
      setItem: (k, v) => { m.set(k, String(v)); },
      removeItem: (k) => { m.delete(k); },
      _m: m,
    };
  };
  const ls = makeStore(), ss = makeStore();
  const futureTok = Buffer.from(JSON.stringify({ exp: Date.now() + 60000 })).toString('base64url') + '.sig';
  ls.setItem('triboon.proof.dad', futureTok); // legacy proof from old build
  const pp = new Function('localStorage', 'sessionStorage', 'atob', `${ppSrc}\nreturn profileProofs;`)(
    ls, ss, (b64) => Buffer.from(b64, 'base64').toString('utf8')
  );
  assert.strictEqual(pp.get('dad'), '', 'legacy localStorage proof is ignored and purged');
  assert.strictEqual(ls.getItem('triboon.proof.dad'), null, 'legacy localStorage proof removed');
  pp.set('dad', futureTok);
  assert.strictEqual(pp.get('dad'), futureTok, 'session proof readable in same session');
  pp.clearOthers('kid');
  assert.strictEqual(pp.get('dad'), '', 'switching to kid profile immediately wipes dad proof');

  // 2. Structural checks for picker lock-wipe, admin shell gating, _pf tagging, and parental lock tip
  assert.match(webSrc, /function showProfilePicker\(\) \{[\s\S]{0,400}profileProofs\.clearAll\(\{ keepSkipPicker: true \}\)/,
    'opening Who\'s watching immediately clears active PIN proofs');
  assert.match(webSrc, /function selectProfile\(pr\) \{[\s\S]{0,120}profileProofs\.clearOthers\(pr && pr\.id\)/,
    'selectProfile clears other profiles\' PIN proofs');
  assert.match(webSrc, /function isAdminShell\(\) \{\s*return !!\(S\.user && S\.user\.role === 'admin' && \(S\.maxLevel \?\? 4\) >= 4 && profileHasAdminAccess\(S\.profile\)\);/,
    'admin Server Settings shell is hidden for secondary/restricted profiles unless explicitly granted adminAccess');
  assert.match(webSrc, /class="editAdminChk"/, 'Profile Edit exposes optional Server settings (Admin) checkbox for secondary profiles');
  assert.match(webSrc, /class="addAdminChk"/, 'Add profile exposes optional Server settings (Admin) checkbox (unchecked by default)');
  assert.match(webSrc, /function canManageProfiles\(\)/, 'secondary profiles cannot access Edit/Delete/PIN/Add profile controls');
  assert.match(webSrc, /profileManageLockedNote/, 'secondary profiles see clear explanation that ratings/PINs require main profile');
  assert.match(webSrc, /id="invMat"/, 'Admin Invite dialog includes max maturity rating cap selector');
  assert.match(webSrc, /data-umat="/, 'Admin Users list includes per-user max maturity rating cap selector');
  assert.match(webSrc, /if \(!\(S\.user\.profiles \|\| \[\]\)\.length\) \{\s*const add = document\.createElement\('button'\);/,
    'Who\'s watching screen hides + Add profile once profiles exist so kids cannot add profiles from the lock screen');
  assert.match(webSrc, /\[data-tab="connect"\], #prefTabLive/,
    'secondary profiles cannot access account-wide Connections (Quick Connect/Trakt/YTM) or Live TV playlist settings');
  assert.match(webSrc, /if \(S\.profile && S\.profile\.allowLiveTv === false\) return false;/,
    'liveTvAvailable() hides Live TV across nav, Home, and Search when disabled for a profile');
  assert.match(webSrc, /class="editLiveTvChk"/, 'Profile Edit includes Allow Live TV checkbox for secondary profiles');
  assert.match(webSrc, /class="addLiveTvChk"/, 'Add profile includes Allow Live TV checkbox for secondary profiles');
  assert.match(webSrc, /path\.startsWith\('\/api\/iptv\/'\)[\s\S]{0,120}path\.startsWith\('\/api\/audible\/'\)/,
    'api() tags Live TV and Audiobook requests with _pf on restricted profiles');
  assert.match(webSrc, /className = 'parentalLockTip'/,
    'Profile & Pins warns parents when an adult profile is unlocked alongside a Kids/Teen profile');
  // 3. Manual Sources pick guards local override, explains fallback if uncached, and immediately updates Resume/CW on playback start
  assert.match(webSrc, /const localNow = !picked \? localPlaybackForItem\(it\) : null;/,
    'manual Sources pick is never hijacked by local file auto-play');
  assert.match(webSrc, /Picked Debrid source wasn’t cached — playing backup source/,
    'manual Debrid pick explains if it had to fall back because release was uncached');
  assert.match(webSrc, /if \(hasExistingResume\) saveWatch\(false, \{ forceSourcePin: true \}\);/,
    'working manually-picked source immediately replaces Continue Watching / Resume source pin on playback start');
});

test('home favorite IPTV: transient source errors retry instead of poisoning session, and toggleFav/fillLiveState stay synced', async () => {
  const webSrc = fs.readFileSync(path.join(__dirname, '..', 'web', 'index.html'), 'utf8');
  const start = webSrc.indexOf('function runOnIdle(');
  const end = webSrc.indexOf('const HOME_CATALOG_INITIAL =', start);
  assert.ok(start > 0 && end > start, 'home enrichment helpers extracted');
  const helpersSrc = webSrc.slice(start, end);

  // Also assert structural guards for catalogOnly _homeLoadRun race and toggleFav/fillLiveState sync.
  assert.match(webSrc, /const runId = S\._homeLoadRun = opts\.catalogOnly \? \(S\._homeLoadRun \|\| 0\) : \(\(S\._homeLoadRun \|\| 0\) \+ 1\);/,
    'background catalogOnly paints must not cancel an in-flight boot watch load');
  assert.match(webSrc, /syncHomeLiveFavFromChannels\(r\.channels, \{ allowEmpty: !S\.liveSourceErrors\.length \}\)/,
    'fillLiveState heals Home favorite IPTV cache');
  assert.match(webSrc, /syncHomeLiveFavFromChannels\(Array\.isArray\(S\.liveChannels\) \? S\.liveChannels : null\)/,
    'toggleFav updates or invalidates Home favorite IPTV cache');

  const S = { view: 'home', zone: 'rows', rowIdx: 2, colIdx: { 2: 3 }, _homeLiveFav: undefined, _homeLiveFavRetryAfter: 0 };
  let refreshes = 0;
  let loadResult = { configured: true, channels: [], sourceErrors: [{ sourceName: 'Server Live TV', error: 'timeout' }] };
  const fakeDoc = { body: { classList: { contains: (c) => false } } }; // mobile / non-TV
  const fakeEl = () => ({ scrollTop: 20 });

  const env = new Function(
    'S', 'window', 'document', '$', 'appMs', 'liveTvAvailable', 'cachedLocalLibraryItemsAvailable',
    'refreshLocalMapFromCachedLibraries', 'loadLiveChannelsCombined', 'warmLocalPlaybackForWatch',
    'cachedWatchRowsForHome', 'loadRows',
    `${helpersSrc}\nreturn { enrichHome, homeIdleAtTop, homeLiveFavNeedsFetch, syncHomeLiveFavFromChannels };`
  )(
    S, {}, fakeDoc, fakeEl, () => 5000, () => true, () => false,
    () => {}, async () => loadResult, async () => {}, () => [],
    () => { refreshes++; }
  );

  // 1. Mobile (non-TV) stays eligible near the top even if rowIdx/colIdx moved
  assert.strictEqual(env.homeIdleAtTop(), true, 'mobile near top allows folding in favorite IPTV row');

  // 2. Transient sourceError must NOT poison S._homeLiveFav = null forever
  await env.enrichHome();
  assert.strictEqual(S._homeLiveFav, undefined, 'sourceErrors keep _homeLiveFav retryable (undefined, not null)');
  assert.ok(S._homeLiveFavRetryAfter > Date.now(), 'sets retry backoff');
  assert.strictEqual(env.homeLiveFavNeedsFetch(), false, 'respects retry backoff window');

  // 3. Once backoff elapses and provider recovers, enrichHome populates favorites and refreshes Home
  S._homeLiveFavRetryAfter = 0;
  assert.strictEqual(env.homeLiveFavNeedsFetch(), true, 'eligible to retry after backoff');
  loadResult = { configured: true, epg: true, channels: [{ idx: 1, id: 'ch1', name: 'ESPN', fav: true }], sourceErrors: [] };
  await env.enrichHome();
  assert.strictEqual(S._homeLiveFav.length, 1);
  assert.strictEqual(S._homeLiveFav[0].id, 'ch1');
  assert.ok(refreshes >= 1, 'triggers Home refresh with new favorites');

  // 4. syncHomeLiveFavFromChannels reflects live favorite toggles immediately
  env.syncHomeLiveFavFromChannels([{ idx: 1, id: 'ch1', fav: false }, { idx: 2, id: 'ch2', fav: true }]);
  assert.deepStrictEqual(S._homeLiveFav.map((c) => c.id), ['ch2']);
});

test('display cover size and content text size scale cleanly across phone, tablet, desktop, 4K, and TV', () => {
  const webSrc = fs.readFileSync(path.join(__dirname, '..', 'web', 'index.html'), 'utf8');

  // 1. Mobile #grid / #personGrid must follow --phoneCols (not hardcoded minmax(102px,1fr))
  assert.match(webSrc, /body:not\(\.tv\) #grid,body:not\(\.tv\) #personGrid\{grid-template-columns:repeat\(var\(--phoneCols,3\),minmax\(0,1fr\)\)/);
  assert.match(webSrc, /body\.mobileShell:not\(\.tv\) #grid,body\.mobileShell:not\(\.tv\) #personGrid\{grid-template-columns:repeat\(var\(--phoneCols,3\),minmax\(0,1fr\)\)/);

  // 2. Quiet Graphite & mobile/TV surfaces must consume --ct* tokens instead of hardcoded px overrides
  assert.match(webSrc, /body\[data-theme="graphite"\] \.gCh \.gChName\{display:block;font:600 var\(--ctLiveTitle\)/);
  assert.match(webSrc, /body\[data-theme="graphite"\] \.guideTimeline \.gProg \.gpT\{font:600 var\(--ctLiveNow\)/);
  assert.match(webSrc, /body\[data-theme="graphite"\] \.guideTimeline \.gProg \.gpS\{font:500 var\(--ctLiveMeta\)/);
  assert.match(webSrc, /body\[data-theme="graphite"\] \.srcRow \.srcMeta\{font:600 var\(--ctSrcTitle\)/);
  assert.match(webSrc, /body\[data-theme="graphite"\] \.srcRow \.chip\{font:600 var\(--ctSrcChip\)/);
  assert.match(webSrc, /body\[data-theme="graphite"\] #prefs \.hint\{font:400 var\(--ctSetMeta\)\/1\.45/);
  assert.match(webSrc, /body\[data-theme="graphite"\]\.mobileShell:not\(\.tv\) #prefs \.hint\{font:400 var\(--ctSetMeta\)\/1\.45/);
  assert.match(webSrc, /body\.tv \.mSearchSongs \.musicRow \.mT\{font-size:var\(--ctMusicSearchTitle\)/);
  assert.match(webSrc, /@media \(min-width:1760px\)\{\s*body\.tv\{/);
  assert.match(webSrc, /@media \(min-width:2200px\)\{\s*body:not\(\.tv\):not\(\.mobileShell\)\{/);
  assert.match(webSrc, /@media \(min-width:3000px\)\{\s*body:not\(\.tv\):not\(\.mobileShell\)\{/);

  // 3. Execute extracted applyCoverSize / phoneCatalogCols / desktopCoverPx across resolutions
  const start = webSrc.indexOf('const COVER_SIZES =');
  const end = webSrc.indexOf('// Row windows sized from REAL geometry', start);
  assert.ok(start > 0 && end > start, 'cover size helpers extracted');
  const coverSrc = webSrc.slice(start, end);

  const runCase = ({ w, h, tv = false, mobileShell = false, size = 'M' }) => {
    const props = {};
    const classes = new Set();
    if (tv) classes.add('tv');
    if (mobileShell) classes.add('mobileShell');
    const classList = {
      contains: (c) => classes.has(c),
      toggle: (c, on) => { if (on) classes.add(c); else classes.delete(c); },
    };
    const fakeWin = { innerWidth: w, innerHeight: h };
    const fakeDoc = {
      body: { classList },
      documentElement: {
        style: {
          setProperty: (k, v) => { props[k] = String(v); },
          removeProperty: (k) => { delete props[k]; },
        },
      },
    };
    const fakeLS = { getItem: (k) => (k === 'triboon.cover' ? size : null) };
    const fn = new Function(
      'window', 'document', 'localStorage', 'innerWidth', 'innerHeight', 'getComputedStyle',
      '$', 'S', 'adaptRowWindows', 'refreshVirtualGridGeometry', 'scheduleVirtualGridGeometryRefresh', 'maybeFillBrowseWindow',
      `${coverSrc}\nreturn { applyCoverSize, phoneCatalogCols, desktopCoverPx };`
    );
    const api = fn(
      fakeWin, fakeDoc, fakeLS, w, h,
      () => ({ getPropertyValue: () => '' }),
      () => null, { view: 'movies' },
      () => {}, () => {}, () => {}, () => {}
    );
    api.applyCoverSize();
    return {
      poster: parseFloat(props['--poster']),
      thumb: props['--thumb'] ? parseFloat(props['--thumb']) : null,
      phoneCols: props['--phoneCols'] ? parseInt(props['--phoneCols'], 10) : null,
      homePoster: props['--homePoster'] ? parseFloat(props['--homePoster']) : null,
      coverS: classes.has('coverS'),
      coverL: classes.has('coverL'),
    };
  };

  // Phone portrait 390x844: S=4 cols < M=3 cols < L=2 cols, poster & thumb strictly increase
  const phS = runCase({ w: 390, h: 844, mobileShell: true, size: 'S' });
  const phM = runCase({ w: 390, h: 844, mobileShell: true, size: 'M' });
  const phL = runCase({ w: 390, h: 844, mobileShell: true, size: 'L' });
  assert.deepStrictEqual([phS.phoneCols, phM.phoneCols, phL.phoneCols], [4, 3, 2]);
  assert.ok(phS.poster < phM.poster && phM.poster < phL.poster, `phone portrait posters monotonic: ${phS.poster} < ${phM.poster} < ${phL.poster}`);
  assert.ok(phS.thumb < phM.thumb && phM.thumb < phL.thumb && phM.thumb > phM.poster, `phone portrait thumbs scale > poster`);

  // Phone landscape 844x390: S=6 cols, M=5 cols, L=4 cols
  const plS = runCase({ w: 844, h: 390, mobileShell: true, size: 'S' });
  const plM = runCase({ w: 844, h: 390, mobileShell: true, size: 'M' });
  const plL = runCase({ w: 844, h: 390, mobileShell: true, size: 'L' });
  assert.deepStrictEqual([plS.phoneCols, plM.phoneCols, plL.phoneCols], [6, 5, 4]);
  assert.ok(plS.poster < plM.poster && plM.poster < plL.poster);

  // Tablet 768x1024, Desktop 1920x1080, 4K 3840x2160: strictly monotonic S < M < L AND scales up with resolution
  const tabM = runCase({ w: 768, h: 1024, size: 'M' });
  const d1080S = runCase({ w: 1920, h: 1080, size: 'S' });
  const d1080M = runCase({ w: 1920, h: 1080, size: 'M' });
  const d1080L = runCase({ w: 1920, h: 1080, size: 'L' });
  const d4kM = runCase({ w: 3840, h: 2160, size: 'M' });
  const d4kL = runCase({ w: 3840, h: 2160, size: 'L' });
  assert.ok(d1080S.poster < d1080M.poster && d1080M.poster < d1080L.poster, '1080p desktop S < M < L');
  assert.ok(d1080L.poster - d1080M.poster >= 40, '1080p desktop L visibly larger than M');
  assert.ok(tabM.poster < d1080M.poster && d1080M.poster < d4kM.poster && d4kM.poster < d4kL.poster,
    `resolution scaling tablet(${tabM.poster}) < 1080p(${d1080M.poster}) < 4K M(${d4kM.poster}) < 4K L(${d4kL.poster})`);

  // TV 1440x810 (Android TV) and 1920x1080 (LG webOS): S < M < L posters & thumbs
  for (const [w, h] of [[1440, 810], [1920, 1080]]) {
    const tS = runCase({ w, h, tv: true, size: 'S' });
    const tM = runCase({ w, h, tv: true, size: 'M' });
    const tL = runCase({ w, h, tv: true, size: 'L' });
    assert.ok(tS.poster < tM.poster && tM.poster < tL.poster, `TV ${w}x${h} posters monotonic`);
    assert.ok(tS.thumb < tM.thumb && tM.thumb < tL.thumb, `TV ${w}x${h} thumbs monotonic`);
  }
});

test('toast notifications sanitize raw technical errors, drop aborts/duplicates, classify tones, and stay quiet on noisy events', () => {
  const webSrc = fs.readFileSync(path.join(__dirname, '..', 'web', 'index.html'), 'utf8');
  const start = webSrc.indexOf('let _lastToastText =');
  const end = webSrc.indexOf('function hideToast()', start);
  assert.ok(start > 0 && end > start, 'toast helpers extracted');
  const toastSrc = webSrc.slice(start, end);

  // Noisy/redundant internal toasts removed
  assert.ok(!webSrc.includes("toast('TMDB error: '"), 'Home background TMDB catch does not toast raw errors');
  assert.ok(!webSrc.includes("toast('Connection hiccup. Retrying...')"), 'auto-retry connection hiccup does not toast');
  assert.ok(!webSrc.includes("toast('Opened Home after update.')"), 'no redundant Opened Home after update toast');
  assert.ok(!webSrc.includes("toast('Direct play not supported here"), 'no technical remux jargon toast on startup');
  assert.ok(!webSrc.includes("toast('Still waiting for the server"), 'no noisy waiting-for-server toast');
  assert.ok(!webSrc.includes("toast('Server restarted — picking up where you left off')"), 'no noisy server-restarted toast');

  let shown = [];
  let timer = null;
  const fakeEl = {
    dataset: {},
    classList: { add: () => {}, remove: () => {} },
    addEventListener: () => {},
  };
  const fakeMsg = { textContent: '' };
  const api = new Function(
    '$', 'toastTimer', 'setTimeout', 'clearTimeout',
    `${toastSrc}\nreturn { cleanToastMessage, classifyToastTone, toast };`
  )(
    (id) => (id === 'toast' ? fakeEl : id === 'toastMsg' ? fakeMsg : null),
    timer,
    (fn) => { shown.push({ text: fakeMsg.textContent, tone: fakeEl.dataset.tone }); return 1; },
    () => {}
  );

  // Silent drop for empty and AbortError / cancelled
  assert.strictEqual(api.cleanToastMessage(''), '');
  assert.strictEqual(api.cleanToastMessage('AbortError: The user aborted a request.'), '');
  assert.strictEqual(api.cleanToastMessage('The operation was aborted'), '');
  assert.strictEqual(api.cleanToastMessage('signal is aborted without reason'), '');

  // Clean human copy for raw network / HTTP / JSON / player errors, stripping URLs & tokens
  assert.strictEqual(api.cleanToastMessage('TypeError: Failed to fetch https://secret.host/api?t=abc123'), 'Could not reach the server. Check your connection.');
  assert.strictEqual(api.cleanToastMessage('HTTP 502 Bad Gateway'), 'Server is temporarily unavailable. Try again in a moment.');
  assert.strictEqual(api.cleanToastMessage('HTTP 401'), 'Session expired — sign in again.');
  assert.strictEqual(api.cleanToastMessage('SyntaxError: Unexpected token < in JSON'), 'Unexpected response from the server. Try again.');
  assert.strictEqual(api.cleanToastMessage('ExoPlaybackException: ERROR_CODE_IO_BAD_HTTP_STATUS'), 'Playback could not start — try another source.');

  // Tone classification
  assert.strictEqual(api.classifyToastTone('Provider added (encrypted)'), 'ok');
  assert.strictEqual(api.classifyToastTone('Live stream unavailable'), 'warn');
  assert.strictEqual(api.classifyToastTone('Could not reach the server. Check your connection.'), 'err');
  assert.strictEqual(api.classifyToastTone('Shuffle on'), 'info');

  // Deduplication suppresses duplicate rapid calls
  api.toast('Added to watchlist');
  api.toast('Added to watchlist');
  assert.strictEqual(shown.length, 1, 'duplicate toast within 2.5s suppressed');
  assert.strictEqual(shown[0].tone, 'ok');
});

test('subtitle sizing scales cleanly across portrait phone, landscape phone, desktop, TV, 4K, Android, and Windows', () => {
  const webSrc = fs.readFileSync(path.join(__dirname, '..', 'web', 'index.html'), 'utf8');
  const start = webSrc.indexOf('const SUB_SIZES =');
  const end = webSrc.indexOf('applySubSize(); // boot', start);
  assert.ok(start > 0 && end > start, 'SUB_SIZES and applySubSize extracted');
  const subSrc = webSrc.slice(start, end);

  // Live preview element exists in Settings -> Playback
  assert.ok(webSrc.includes('id="subSizePreview"'), 'Settings includes live caption size preview');

  const props = {};
  let stored = 'M';
  const api = new Function(
    'localStorage', 'document',
    `${subSrc}\nreturn { SUB_SIZES, applySubSize };`
  )(
    { getItem: (k) => (k === 'triboon.subsize' ? stored : null) },
    { documentElement: { style: { setProperty: (k, v) => { props[k] = String(v); } } } }
  );

  // Evaluate clamp(minPx, pctVmin, maxPx) across real device viewports
  const evalClamp = (expr, w, h) => {
    const m = /^clamp\(\s*([\d.]+)px\s*,\s*([\d.]+)vmin\s*,\s*([\d.]+)px\s*\)$/.exec(expr.trim());
    assert.ok(m, `SUB_SIZES uses vmin clamp: ${expr}`);
    const min = parseFloat(m[1]);
    const mid = (parseFloat(m[2]) / 100) * Math.min(w, h);
    const max = parseFloat(m[3]);
    return Math.min(max, Math.max(min, mid));
  };

  for (const [label, w, h] of [
    ['phone portrait 390x844', 390, 844],
    ['phone landscape 844x390', 844, 390],
    ['tablet 768x1024', 768, 1024],
    ['TV 1440x810', 1440, 810],
    ['desktop 1920x1080', 1920, 1080],
    ['4K 3840x2160', 3840, 2160],
  ]) {
    const sizes = {};
    for (const code of ['S', 'M', 'L']) {
      stored = code;
      assert.strictEqual(api.applySubSize(), code);
      sizes[code] = evalClamp(props['--subFs'], w, h);
    }
    assert.ok(sizes.S < sizes.M && sizes.M < sizes.L, `${label}: S(${sizes.S}) < M(${sizes.M}) < L(${sizes.L})`);
    assert.ok(sizes.S >= 14 && sizes.L <= 72, `${label}: bounded within 14..72px (${sizes.S}..${sizes.L})`);
    if (w === 390 && h === 844) {
      assert.ok(sizes.L <= 24, `portrait phone Large caption stays <=24px (got ${sizes.L})`);
    }
  }

  // Invalid storage falls back to M
  stored = 'BOGUS';
  assert.strictEqual(api.applySubSize(), 'M');

  // Android SubtitleText scales separately for TV vs phone, and Windows subtitle_scale has distinct S/M/L steps
  const androidSub = fs.readFileSync(path.join(__dirname, '..', 'android', 'app', 'src', 'main', 'java', 'app', 'triboon', 'tv', 'SubtitleText.java'), 'utf8');
  assert.match(androidSub, /static float sizeSp\(String preference, boolean isTv\)/);
  const winPlayer = fs.readFileSync(path.join(__dirname, '..', 'clients', 'windows-px8', 'src-tauri', 'src', 'player.rs'), 'utf8');
  assert.match(winPlayer, /"S" => 0\.78,\s*"L" => 1\.28,/);
});

test('Kids rotates popular pages daily with fresh unwatched leads, and Discover strictly deduplicates across all rows including trailers', () => {
  const webSrc = fs.readFileSync(path.join(__dirname, '..', 'web', 'index.html'), 'utf8');

  // Structural checks on Discover trailer re-dedupe, tomorrow-start Upcoming, and day-keyed caches
  assert.match(webSrc, /const soonFrom = isoDateOffset\(1\);/);
  assert.match(webSrc, /rows\.unshift\(row\);\s*const deduped = dedupeRows\(rows\)/);
  assert.match(webSrc, /function kidsDailyPopularPage\(page = 1\)/);
  assert.match(webSrc, /S\.discoverDay = today;/);

  // Extract dedupeRows, kidsDayShift, rotateKidsItems, weaveKidsPopularAndFresh, kidsDailyPopularPage
  const dedupeStart = webSrc.indexOf('function dedupeItemKey(');
  const dedupeEnd = webSrc.indexOf('\n}', webSrc.indexOf('function dedupeRows(', dedupeStart)) + 2;
  const kidsStart = webSrc.indexOf('function kidsDayShift(');
  const kidsEnd = webSrc.indexOf('function homeKidsCatalogRow(', kidsStart);
  const popPageStart = webSrc.indexOf('function kidsDailyPopularPage(');
  const popPageEnd = webSrc.indexOf('\n}', popPageStart) + 2;
  assert.ok(dedupeStart > 0 && kidsStart > 0 && popPageStart > 0);

  let fakeDay = '2026-11-27';
  const watchedKeys = new Set(['tmdb:movie:101']);
  const api = new Function(
    'todayStr', 'isWatched',
    `${webSrc.slice(dedupeStart, dedupeEnd)}\n${webSrc.slice(kidsStart, kidsEnd)}\n${webSrc.slice(popPageStart, popPageEnd)}\nreturn { dedupeRows, weaveKidsPopularAndFresh, kidsDailyPopularPage };`
  )(() => fakeDay, (it) => watchedKeys.has(it.key));

  // 1. Cross-row dedupe catches matching TMDB items even with different key formats or trailer wrappers
  const rows = api.dedupeRows([
    { name: '▶ Latest trailers', items: [{ key: 'trailer:1', type: 'movie', tmdbId: 55, trailer: { key: 'yt1' } }, { key: 'tmdb:tv:77', type: 'tv', tmdbId: 77, trailer: { key: 'yt2' } }] },
    { name: 'New movies', poster: true, items: [{ key: 'tmdb:movie:55', type: 'movie', tmdbId: 55 }, { key: 'tmdb:movie:56', type: 'movie', tmdbId: 56 }] },
    { name: 'New series', poster: true, items: [{ key: 'tv:77', type: 'tv', tmdbId: 77 }, { key: 'tmdb:tv:78', type: 'tv', tmdbId: 78 }] },
  ]);
  assert.deepStrictEqual(rows[1].items.map((x) => x.tmdbId), [56], 'movie in Latest trailers does not repeat in New movies');
  assert.deepStrictEqual(rows[2].items.map((x) => x.tmdbId), [78], 'show in Latest trailers does not repeat in New series');

  // 2. Kids weaves fresh 1:1 with popular, pushes watched items to the back, and rotates popular pages across days
  const popular = [
    { key: 'tmdb:movie:101', type: 'movie', tmdbId: 101, tag: 'pop' },
    { key: 'tmdb:movie:102', type: 'movie', tmdbId: 102, tag: 'pop' },
    { key: 'tmdb:movie:103', type: 'movie', tmdbId: 103, tag: 'pop' },
  ];
  const fresh = [
    { key: 'tmdb:movie:201', type: 'movie', tmdbId: 201, tag: 'fresh' },
    { key: 'tmdb:movie:202', type: 'movie', tmdbId: 202, tag: 'fresh' },
  ];
  const woven = api.weaveKidsPopularAndFresh(popular, fresh);
  assert.strictEqual(woven[0].tag, 'fresh', 'Kids leads with a fresh release');
  assert.strictEqual(woven[woven.length - 1].tmdbId, 101, 'already-watched Kids title moves to the end');

  const seenPages = new Set();
  for (let d = 1; d <= 15; d++) {
    fakeDay = `2026-11-${String(d).padStart(2, '0')}`;
    const p1 = api.kidsDailyPopularPage(1);
    const p2 = api.kidsDailyPopularPage(2);
    const p3 = api.kidsDailyPopularPage(3);
    assert.deepStrictEqual([p1, p2, p3].sort(), [1, 2, 3], 'pages 1..3 permute without repeats');
    seenPages.add(p1);
  }
  assert.ok(seenPages.size >= 2, `Kids popular page rotates across days (saw ${[...seenPages].join(',')})`);
});

test('trailers prefer highest direct muxed HD MP4 over 360p/HLS and wire full playback UX controls', () => {
  const ytmusic = require('../server/ytmusic');
  const pick = ytmusic._pickBestMuxedTrailerFormat;
  assert.strictEqual(typeof pick, 'function');

  // Picks 1080p progressive MP4/H.264 over 360p itag 18 and ignores m3u8 manifests
  const best = pick({
    formats: [
      { format_id: '18', ext: 'mp4', height: 360, vcodec: 'avc1.42001E', acodec: 'mp4a.40.2', protocol: 'https', url: 'https://cdn.example/360.mp4', tbr: 500 },
      { format_id: '96', ext: 'mp4', height: 1080, vcodec: 'avc1.640028', acodec: 'mp4a.40.2', protocol: 'm3u8_native', url: 'https://cdn.example/1080.m3u8', tbr: 4500 },
      { format_id: '22', ext: 'mp4', height: 720, vcodec: 'avc1.64001F', acodec: 'mp4a.40.2', protocol: 'https', url: 'https://cdn.example/720.mp4', tbr: 2100 },
      { format_id: '137', ext: 'mp4', height: 1080, vcodec: 'avc1.640028', acodec: 'none', protocol: 'https', url: 'https://cdn.example/video-only.mp4', tbr: 3800 },
      { format_id: 'hd1080', ext: 'mp4', height: 1080, vcodec: 'avc1.640028', acodec: 'mp4a.40.2', protocol: 'https', url: 'https://cdn.example/1080.mp4', tbr: 4000 },
    ],
  });
  assert.strictEqual(best.format_id, 'hd1080', 'picks direct muxed 1080p H.264 MP4 over 360p, video-only, and m3u8');

  // Falls back to 720p direct muxed over 360p when 1080p is m3u8-only
  const hd720 = pick({
    formats: [
      { format_id: '18', ext: 'mp4', height: 360, vcodec: 'avc1', acodec: 'mp4a', protocol: 'https', url: 'https://cdn.example/360.mp4' },
      { format_id: '22', ext: 'mp4', height: 720, vcodec: 'avc1', acodec: 'mp4a', protocol: 'https', url: 'https://cdn.example/720.mp4' },
      { format_id: '96', ext: 'mp4', height: 1080, vcodec: 'avc1', acodec: 'mp4a', protocol: 'm3u8', url: 'https://cdn.example/1080.m3u8' },
    ],
  });
  assert.strictEqual(hd720.format_id, '22');

  // Web UI trailer modal exposes transport controls, clip switcher, details button, quality badge, autoplay mute fallback, and startup watchdog
  const webSrc = fs.readFileSync(path.join(__dirname, '..', 'web', 'index.html'), 'utf8');
  for (const id of ['trailerToggle', 'trailerMute', 'trailerUnmute', 'trailerNextClip', 'trailerDetails', 'trailerFs', 'trailerEnded']) {
    assert.ok(webSrc.includes(`id="${id}"`), `trailer modal includes #${id}`);
  }
  assert.match(webSrc, /function updateTrailerQualityBadge\(video\)/);
  assert.match(webSrc, /err\.name === 'NotAllowedError'/);
  assert.match(webSrc, /trailer startup timed out/);
  assert.match(webSrc, /if \(k === ' ' \|\| k === 'k' \|\| k === 'K'\) return toggleTrailerPlayPause\(\);/);
});

test('audiobooks v3.6.2: 1-word classics with subtitles match, isAvailable queries cat 3030,3000 with short title, and LibriVox searches authors', async () => {
  const { parseWantedBook, bookMatches, Pipeline } = require('../server/pipeline');
  const { AudibleProxy } = require('../server/audible');
  const pubaudio = require('../server/pubaudio');

  // 1-word title with Audible subtitle + author surname MUST match normal releases
  const dune = parseWantedBook('Dune: Dune Chronicles, Book 1 (Unabridged)', 'Frank Herbert');
  assert.deepStrictEqual(dune.shortTitleWords, ['dune']);
  assert.strictEqual(dune.surname, 'herbert');
  assert.strictEqual(bookMatches('Frank Herbert - Dune [M4B 64kbps]', dune), true);
  assert.strictEqual(bookMatches('Someone Else - Dune [M4B]', dune), false, 'still requires author surname');

  // 1-word title WITHOUT an author must NOT loosen to 1-word shortTitleWords
  const noAuthor = parseWantedBook('It: A Novel', '');
  assert.deepStrictEqual(noAuthor.shortTitleWords, []);

  // isAvailable() queries Audio/Audiobook categories (3030,3000) FIRST with cleaned Surname + ShortTitle
  // so movies/ebooks never drown out M4B hits, and skips subtitles
  const seenQueries = [];
  const pipe = new Pipeline({
    pool: {},
    indexers: () => [{ name: 'ix', url: 'http://127.0.0.1:1', apikey: 'k' }],
  });
  pipe._fanoutMeasured = async (_ixs, params) => {
    seenQueries.push({ q: params.q, cat: params.cat });
    if (params.cat === '3030,3000' && /clear atomic habits/i.test(params.q)) {
      return {
        results: [{ name: 'James Clear - Atomic Habits [M4B] Unabridged', nzbUrl: 'http://ix/1', sizeBytes: 180e6 }],
        errors: [],
      };
    }
    return { results: [], errors: [] };
  };
  const avail = await pipe.isAvailable({
    title: 'Atomic Habits: An Easy & Proven Way to Build Good Habits & Break Bad Ones',
    author: 'James Clear',
  });
  assert.strictEqual(avail, true);
  assert.strictEqual(seenQueries[0].cat, '3030,3000', 'probes Audio/Audiobook categories first');
  assert.match(seenQueries[0].q, /^clear atomic habits$/i, 'uses surname + stripped short title');

  // AudibleProxy.browse filters unreleased future pre-orders when releasedOnly:true and defaults to 40 results
  const store = { _d: {}, read(t, d) { return this._d[t] || d; }, update(t, d, fn) { this._d[t] = fn(this._d[t] || d); } };
  const ap = new AudibleProxy(store);
  let lastUrl = '';
  ap._getJson = async (url) => {
    lastUrl = url;
    return {
      products: [
        { asin: 'B000000001', title: 'Released Book', authors: [{ name: 'A. Author' }], release_date: '2024-01-01', runtime_length_min: 600 },
        { asin: 'B000000002', title: 'Future Preorder', authors: [{ name: 'B. Author' }], release_date: '2099-12-31', runtime_length_min: 600 },
      ],
    };
  };
  const browsed = await ap.browse({ sort: '-ReleaseDate', releasedOnly: true });
  assert.match(lastUrl, /num_results=40/, 'browse defaults to 40 results per shelf');
  assert.deepStrictEqual(browsed.map((b) => b.asin), ['B000000001'], 'drops unreleased pre-orders');

  // pubaudio.searchLibrivox queries both title AND author with coverart=1
  const pubSrc = fs.readFileSync(path.join(__dirname, '..', 'server', 'pubaudio.js'), 'utf8');
  assert.match(pubSrc, /author=\$\{encodeURIComponent\('\^' \+ surname\)\}&format=json&limit=\$\{limit\}&coverart=1/);
  assert.strictEqual(typeof pubaudio.searchLibrivox, 'function');
});

test('YouTube Music v3.6.2: multi-format session normalizer and Google Cloud OAuth TV-device + Data API v3 helpers', async () => {
  const ytmusic = require('../server/ytmusic');

  // 1. Accepts Netscape cookies.txt, browser.json, Copy as cURL, raw Cookie header, and rejects junk
  const bad = ytmusic.normalizeSessionInput('hello world not cookies');
  assert.strictEqual(bad.ok, false);

  const fromJson = ytmusic.normalizeSessionInput(JSON.stringify({
    cookie: 'SAPISID=abc123; __Secure-3PAPISID=def456; HSID=789',
  }));
  assert.strictEqual(fromJson.ok, true);
  assert.strictEqual(fromJson.format, 'json');
  assert.match(fromJson.cookies, /\.youtube\.com\tTRUE\t\/\tTRUE\t\d+\t__Secure-3PAPISID\tdef456/);

  const fromCurl = ytmusic.normalizeSessionInput(
    "curl 'https://music.youtube.com/youtubei/v1/browse' -H 'cookie: SAPISID=s1; __Secure-3PAPISID=p2' -H 'origin: https://music.youtube.com'"
  );
  assert.strictEqual(fromCurl.ok, true);
  assert.strictEqual(fromCurl.format, 'curl');
  assert.match(fromCurl.cookies, /\tSAPISID\ts1/);

  const fromHeaders = ytmusic.normalizeSessionInput(
    'accept: */*\ncookie: __Secure-3PAPISID=tok99; SID=sid1\norigin: https://music.youtube.com'
  );
  assert.strictEqual(fromHeaders.ok, true);
  assert.strictEqual(fromHeaders.format, 'headers');
  assert.match(fromHeaders.cookies, /\t__Secure-3PAPISID\ttok99/);

  // 2. Google OAuth TV-Device start + poll + refresh + YouTube Data API v3 playlists/liked/rate
  try {
    ytmusic._setGoogleFetchForTest(async (url, opts) => {
      if (url.endsWith('/device/code')) {
        return {
          status: 200,
          json: { device_code: 'dev123', user_code: 'ABCD-EFGH', verification_url: 'https://www.google.com/device', expires_in: 1800, interval: 5 },
        };
      }
      if (url.endsWith('/token') && String(opts.body).includes('device_code')) {
        return {
          status: 200,
          json: { access_token: 'acc_1', refresh_token: 'ref_1', expires_in: 3600, token_type: 'Bearer' },
        };
      }
      if (url.endsWith('/token') && String(opts.body).includes('refresh_token')) {
        return {
          status: 200,
          json: { access_token: 'acc_2', expires_in: 3600, token_type: 'Bearer' },
        };
      }
      if (url.includes('/youtube/v3/playlists?part=snippet,contentDetails&mine=true')) {
        return {
          status: 200,
          json: { items: [{ id: 'PL_ROADTRIP', snippet: { title: 'Road Trip' }, contentDetails: { itemCount: 14 } }] },
        };
      }
      if (url.includes('/youtube/v3/videos?part=snippet,contentDetails&myRating=like')) {
        return {
          status: 200,
          json: { items: [{ id: 'AAAAAAAAAAA', snippet: { title: 'Daft Punk - Instant Crush', channelTitle: 'Daft Punk - Topic' }, contentDetails: { duration: 'PT5M37S' } }] },
        };
      }
      if (url.includes('/youtube/v3/videos/rate')) {
        return { status: 204, json: {} };
      }
      return { status: 404, json: {} };
    });

    const started = await ytmusic.startGoogleDeviceAuth({ clientId: 'cid.apps.googleusercontent.com' });
    assert.strictEqual(started.userCode, 'ABCD-EFGH');
    assert.strictEqual(started.verificationUrl, 'https://www.google.com/device');

    const polled = await ytmusic.pollGoogleDeviceAuth({ clientId: 'cid', clientSecret: 'sec', deviceCode: 'dev123' });
    assert.strictEqual(polled.state, 'linked');
    assert.strictEqual(polled.token.refresh_token, 'ref_1');

    const refreshed = await ytmusic.refreshGoogleOAuthToken({ clientId: 'cid', clientSecret: 'sec', refreshToken: 'ref_1' });
    assert.strictEqual(refreshed.access_token, 'acc_2');
    assert.strictEqual(refreshed.refresh_token, 'ref_1', 'preserves existing refresh_token when Google omits a replacement');

    const pls = await ytmusic.googleListPlaylists('acc_2');
    assert.deepStrictEqual(pls, [{ id: 'PL_ROADTRIP', title: 'Road Trip', count: 14 }]);

    const liked = await ytmusic.googlePlaylistTracks('acc_2', 'LM');
    assert.strictEqual(liked.title, 'Liked Music');
    assert.strictEqual(liked.tracks[0].id, 'AAAAAAAAAAA');
    assert.strictEqual(liked.tracks[0].artist, 'Daft Punk');
    assert.strictEqual(liked.tracks[0].title, 'Instant Crush');
    assert.strictEqual(liked.tracks[0].duration, 337);

    const rated = await ytmusic.googleRateSong('acc_2', 'AAAAAAAAAAA', true);
    assert.strictEqual(rated.liked, true);
  } finally {
    ytmusic._setGoogleFetchForTest(null);
  }

  // 3. Web UI exposes Google OAuth settings + Incognito walkthrough + Test connection
  const webSrc = fs.readFileSync(path.join(__dirname, '..', 'web', 'index.html'), 'utf8');
  assert.ok(webSrc.includes('id="ytGoogleId"') && webSrc.includes('id="ytGoogleSave"'));
  assert.ok(webSrc.includes('/api/music/google/start') && webSrc.includes('/api/music/test'));
  assert.ok(webSrc.includes('Incognito / Private window'), 'guides users to Incognito window so sessions last months');
});

test('audiobooks UI v3.6.3: theme-matched styling, genre chips, runtime badges, detail pills, resume CTA, and player polish', () => {
  const webSrc = fs.readFileSync(path.join(__dirname, '..', 'web', 'index.html'), 'utf8');

  // 1. #abStyles uses theme tokens instead of legacy hardcoded pink/coral gradient and avoids TV backdrop-filter
  const abStyleStart = webSrc.indexOf('<style id="abStyles">');
  const abStyleEnd = webSrc.indexOf('</style>', abStyleStart);
  assert.ok(abStyleStart > 0 && abStyleEnd > abStyleStart, '#abStyles block present');
  const abCss = webSrc.slice(abStyleStart, abStyleEnd);
  assert.ok(!abCss.includes('#e0679a'), 'no hardcoded pink/coral hex left in Audiobooks stylesheet');
  assert.ok(abCss.includes('var(--btnPrimary)'), 'Audiobooks primary buttons/progress consume --btnPrimary');
  assert.match(abCss, /body\.tv #abMini\s*\{[^}]*backdrop-filter:none/, 'TV disables mini-player backdrop-filter for GPU budget');

  // 2. Browse UI: quick-jump genre chips, clean hint copy, cover runtime badges
  assert.ok(webSrc.includes('id="abGenres"'), 'genre quick-jump bar rendered');
  assert.ok(webSrc.includes('function renderAbGenreBar()'), 'genre chip click wiring present');
  assert.ok(webSrc.includes('class="abDurBadge"'), 'cover cards display runtime badge when known');

  // 3. Detail UI: fixes isPubAsin ReferenceError, adds metadata pills, expandable synopsis, resume CTA & loading state
  const detailStart = webSrc.indexOf('async function openAbDetail(');
  const detailEnd = webSrc.indexOf('async function abLoadRelated(', detailStart);
  assert.ok(detailStart > 0 && detailEnd > detailStart);
  const detailSrc = webSrc.slice(detailStart, detailEnd);
  assert.ok(detailSrc.includes("const isPubAsin = String(asin || '').startsWith('pub:');"), 'isPubAsin declared before Play click handler');
  assert.ok(detailSrc.includes('class="abMetaPill"'), 'detail metadata rendered as pills');
  assert.ok(detailSrc.includes('id="abDescToggle"'), 'long descriptions provide Read more / Show less toggle');
  assert.ok(detailSrc.includes("? ' playing' : ''"), 'currently playing chapter highlighted in detail chapter list');
  assert.ok(detailSrc.includes('id="abPlayBtnLbl"') && detailSrc.includes('Starting…') && detailSrc.includes('Resume · '), 'Play CTA shows Resume progress and loading state');

  // 4. Player UI: unified Lucide skip icons, remaining time, mini-player live progress bar, desktop shortcuts
  assert.ok(webSrc.includes('id="abBack30" aria-label="Back 30 seconds"') && webSrc.includes('id="abFwd30" aria-label="Forward 30 seconds"'), 'audiobook skip buttons use clean Lucide rewind/forward icons with accessible 30s labels');
  assert.ok(webSrc.includes('id="abRem"'), 'player shows remaining time / part indicator');
  assert.ok(webSrc.includes('id="abMiniProgFill"'), 'mini-player shows live progress hairline');
  assert.ok(webSrc.includes("e.key === '[' || e.key === ']'") && webSrc.includes("e.key === 'b' || e.key === 'B'"), 'desktop player supports speed and bookmark shortcuts');

  // 4b. Mobile & layout QA fixes: hide #burger over #abDetail, top-align .abCard covers, and require('crypto') in pubaudio
  assert.ok(webSrc.includes('body:has(#abDetail.open) #burger'), 'mobile burger hidden when #abDetail is open so Back button is reachable');
  assert.match(abCss, /\.abCard\s*\{[^}]*display:flex;[^}]*flex-direction:column;/, 'abCard top-aligns square covers regardless of 1-line vs 2-line titles');
  assert.match(abCss, /\.abHint:empty\s*\{[^}]*display:none/, 'empty hint collapses cleanly with no gap under genre chips');
  const srvSrc = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
  assert.ok(!srvSrc.includes('`pubaudio:${crypto.createHash('), 'pubaudio routes must use require(\'crypto\').createHash (global crypto is Web Crypto in Node 24)');
  assert.ok(srvSrc.includes("`pubaudio:${require('crypto').createHash('sha256')"), 'pubaudio tracks/stream hash URLs with Node crypto');

  // 5. Execute abDurShort and abFmtLeft directly to verify formatting edge cases
  const durStart = webSrc.indexOf('function abDurShort(');
  const durEnd = webSrc.indexOf('function abCoverCard(', durStart);
  const remStart = webSrc.indexOf('function abFmtLeft(');
  const remEnd = webSrc.indexOf('function updateAbMini(', remStart);
  assert.ok(durStart > 0 && durEnd > durStart && remStart > 0 && remEnd > remStart);
  const helpers = new Function(`${webSrc.slice(durStart, durEnd)}\n${webSrc.slice(remStart, remEnd)}\nreturn { abDurShort, abFmtLeft };`)();
  assert.strictEqual(helpers.abDurShort(0, 0), '');
  assert.strictEqual(helpers.abDurShort(45), '45m');
  assert.strictEqual(helpers.abDurShort(120), '2h');
  assert.strictEqual(helpers.abDurShort(975), '16h 15m');
  assert.strictEqual(helpers.abDurShort(0, 5400), '1h 30m');
  assert.strictEqual(helpers.abFmtLeft(30), '< 1m left');
  assert.strictEqual(helpers.abFmtLeft(750), '13m left');
  assert.strictEqual(helpers.abFmtLeft(4500), '1h 15m left');
});

test('mobile #burger & safe-area clearance: search, music, audiobooks, mic buttons, Live TV, detail/person Back, and prefs never collide', () => {
  const webSrc = fs.readFileSync(path.join(__dirname, '..', 'web', 'index.html'), 'utf8');

  // 1. Both Android/iPhone shell (body.mobileShell:not(.tv)) and narrow mobile web (@media (max-width:600px))
  //    clear #burger (top:14px+safeT, height:42px -> 56px+safeT) with >= 12px gap (68px+safeT) on all search/mic views.
  assert.match(webSrc, /body\.mobileShell:not\(\.tv\) #searchBar\{\s*top:calc\(68px \+ var\(--safeT\)\)!important;\s*left:calc\(16px \+ var\(--safeL\)\)!important;\s*right:calc\(16px \+ var\(--safeR\)\)!important\}/);
  assert.match(webSrc, /@media \(max-width:600px\)\{[\s\S]*body:not\(\.tv\):not\(\.mobileShell\) #searchBar\{\s*top:calc\(68px \+ var\(--safeT\)\)!important;\s*left:calc\(16px \+ var\(--safeL\)\)!important;\s*right:calc\(16px \+ var\(--safeR\)\)!important\}/);

  // 2. Music, Audiobooks, Home, Discover, Person, Settings/Prefs all clear #burger with safe-area insets
  assert.match(webSrc, /body\.mobileShell:not\(\.tv\) #music,\s*body\.mobileShell:not\(\.tv\) #audiobooks,[\s\S]*padding-top:calc\(68px \+ var\(--safeT\)\)!important/);
  assert.match(webSrc, /body:not\(\.tv\):not\(\.mobileShell\) #music,\s*body:not\(\.tv\):not\(\.mobileShell\) #audiobooks,[\s\S]*padding-top:calc\(68px \+ var\(--safeT\)\)!important/);

  // 3. Audiobooks pins .abHead + #abGenres below #burger and scrolls only #abScroll on phones (display:contents on desktop/TV)
  assert.ok(webSrc.includes('<div id="abScroll">'), '#abScroll wrapper present');
  assert.ok(webSrc.includes('#abScroll { display:contents; }'), 'desktop/TV layout untouched via display:contents');
  assert.ok(webSrc.includes('body.mobileShell:not(.tv) #audiobooks { overflow:hidden!important; }'), 'mobileShell pins audiobook search/genres below burger');
  assert.match(webSrc, /\.abBack \{ position:absolute; top:calc\(16px \+ var\(--safeT\)\); left:calc\(16px \+ var\(--safeL\)\);/);

  // 4. Live TV #chBar, Movie/Show #detail .back, and Cast #person .back all clear #burger horizontally + safe-area
  assert.ok(webSrc.includes('body.mobileShell:not(.tv) #chBar{padding-left:52px!important}'));
  assert.ok(webSrc.includes('body:not(.tv):not(.mobileShell) #chBar{padding-left:52px!important}'));
  assert.match(webSrc, /body\.mobileShell:not\(\.tv\) #detail \.back,\s*body\.mobileShell:not\(\.tv\) #person \.back\{\s*position:fixed;top:calc\(14px \+ var\(--safeT\)\)!important;left:calc\(66px \+ var\(--safeL\)\)!important;z-index:55\}/);
  assert.match(webSrc, /body:not\(\.tv\):not\(\.mobileShell\) #detail \.back,\s*body:not\(\.tv\):not\(\.mobileShell\) #person \.back\{\s*position:fixed;top:calc\(14px \+ var\(--safeT\)\)!important;left:calc\(66px \+ var\(--safeL\)\)!important;z-index:55\}/);

  // 5. Redundant #appClock hidden on phone shells/widths (OS status bar already shows time; prevents top-right overlap)
  assert.ok(webSrc.includes('body.mobileShell:not(.tv) #appClock{display:none!important}'));
  assert.ok(webSrc.includes('body:not(.tv):not(.mobileShell) #appClock{display:none!important}'));

  // 6. JS searchPad floor covers narrow mobile browsers (<= 600px) as well as body.mobileShell
  assert.match(webSrc, /const mobile = document\.body\.classList\.contains\('mobileShell'\)\s*\|\| \(!document\.body\.classList\.contains\('tv'\) && window\.innerWidth <= 600\);/);
});

test('v3.6.4 polish: cross-page audio dock + 1-tap Stop, auto-stop on video/trailer, modal burger guard, audiobook UX & perf', () => {
  const webSrc = fs.readFileSync(path.join(__dirname, '..', 'web', 'index.html'), 'utf8');

  // 1. Unified mini-bar works across pages for Music & Audiobooks with a 1-tap Stop button (#abMiniStop)
  assert.ok(webSrc.includes('id="abMiniStop"'), 'mini-bar exposes 1-tap Stop button');
  assert.match(webSrc, /if \(\$\('abMiniStop'\)\) \$\('abMiniStop'\)\.addEventListener\('click', \(e\) => \{[\s\S]+stopAudiobook\(\)[\s\S]+closeMusicPlayer\(\)/);
  assert.match(webSrc, /mini\.dataset\.kind = n \? 'audiobook' : 'music';/);
  assert.ok(webSrc.includes("body.abMiniOpen #toast { bottom:calc(82px + var(--safeB,0px)); }"), 'toasts lift above active mini-bar');

  // 2. Mutual exclusion & auto-stop on every video/Live TV/trailer entrypoint
  assert.match(webSrc, /async function openPlayer\([\s\S]+stopAllBackgroundAudio\(\);/);
  assert.match(webSrc, /async function playLiveSplitChannel\([\s\S]+stopAllBackgroundAudio\(\);/);
  assert.match(webSrc, /function openTrailer\([\s\S]+stopAllBackgroundAudio\(\);/);
  assert.match(webSrc, /function playMusic\([\s\S]+stopAllBackgroundAudio\('music'\);/);
  assert.match(webSrc, /async function abStartPlay\([\s\S]+stopAllBackgroundAudio\('audiobook'\);/);
  assert.match(webSrc, /async function abPlayPubaudio\([\s\S]+stopAllBackgroundAudio\('audiobook'\);/);

  // 3. Audiobook player polish: auto-expand chapters from player, persisted speed, live sleep countdown, mediaSession position
  assert.ok(webSrc.includes("localStorage.setItem('triboon.abSpeed'"), 'audiobook playback speed persists across reloads');
  assert.ok(webSrc.includes('AB._expandChapsOnce = true; openAbDetail(AB.now.asin, AB.now.book);'), 'Chapters button opens detail with chapters expanded');
  assert.ok(webSrc.includes('AB.sleepEndsAt = Date.now() + mins * 60000;'), 'sleep timer renders live remaining countdown');
  assert.ok(webSrc.includes("navigator.mediaSession.setPositionState"), 'lock-screen progress scrubber synced via setPositionState');

  // 4. Mobile modal burger guard, safe-area Music Now back, and performance wins
  assert.ok(webSrc.includes('body:has(:is(#filterMenu,#catModal,#libModal,#matchModal,#plotModal,#updateModal,#prefModal).open) #burger{display:none!important}'));
  assert.ok(webSrc.includes('.mnCollapse{position:absolute;top:calc(18px + var(--safeT));left:calc(18px + var(--safeL));'));
  assert.ok(webSrc.includes('loading="lazy" decoding="async"'), 'Live TV logos decode asynchronously');
  assert.ok(webSrc.includes('.musicShelf,.row { contain:layout style; }'), 'shelves isolate layout/style containment');
});

test('v3.6.5 chapter skip detector identifies Intro, Recap, and Credits with sane duration/position bounds', () => {
  const { extractSkipSegments } = require('../server/transcode');
  const duration = 2700; // 45-minute TV episode
  const chapters = [
    { start_time: '0.0', end_time: '45.0', tags: { title: 'Previously On' } },
    { start_time: '120.0', end_time: '205.0', tags: { title: 'Opening Credits' } },
    { start_time: '205.0', end_time: '900.0', tags: { title: 'Act 1: The Arrival' } },
    { start_time: '900.0', end_time: '925.0', tags: { title: 'Intro to Quantum Mechanics' } }, // mid-show: not an intro
    { start_time: '2520.0', end_time: '2695.0', tags: { title: 'End Credits' } },
  ];
  const segs = extractSkipSegments(chapters, duration);
  assert.strictEqual(segs.length, 3, 'extracts recap, intro, and credits while ignoring story chapters');
  assert.deepStrictEqual(segs.map((s) => s.kind), ['recap', 'intro', 'credits']);
  assert.strictEqual(segs[0].startSec, 0);
  assert.strictEqual(segs[0].endSec, 45);
  assert.strictEqual(segs[1].startSec, 120);
  assert.strictEqual(segs[1].endSec, 205);
  assert.strictEqual(segs[2].startSec, 2520);
  assert.strictEqual(segs[2].endSec, 2695);

  // Rejects bogus/too-short/too-long chapters
  const bogus = [
    { start_time: '0', end_time: '4', tags: { title: 'Intro' } },        // < 10s
    { start_time: '0', end_time: '400', tags: { title: 'Opening' } },    // > 210s
    { start_time: '100', end_time: '200', tags: { title: 'Credits' } },  // not near end
  ];
  assert.deepStrictEqual(extractSkipSegments(bogus, duration), []);
});

test('v3.6.5 platform audit fixes & features: Android inset fix, server leaks/perf, Skip Intro, Per-Series Track Memory, Sleep Timers', () => {
  const webSrc = fs.readFileSync(path.join(__dirname, '..', 'web', 'index.html'), 'utf8');
  const srvSrc = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
  const ytmSrc = fs.readFileSync(path.join(__dirname, '..', 'server', 'ytmusic.js'), 'utf8');
  const mainJava = fs.readFileSync(path.join(__dirname, '..', 'android', 'app', 'src', 'main', 'java', 'app', 'triboon', 'tv', 'MainActivity.java'), 'utf8');
  const musicJava = fs.readFileSync(path.join(__dirname, '..', 'android', 'app', 'src', 'main', 'java', 'app', 'triboon', 'tv', 'MusicService.java'), 'utf8');
  const winPlayer = fs.readFileSync(path.join(__dirname, '..', 'clients', 'windows-px8', 'ui', 'player.js'), 'utf8');

  // 1. Android phone double safe-area inset fix + MusicService speed & notification rebuild guard
  assert.ok(mainJava.includes('android.view.WindowInsets.CONSUMED'), 'MainActivity consumes insets so WebView does not double-pad #burger');
  assert.ok(mainJava.includes('.putExtra("speed"'), 'MainActivity forwards playback speed to MusicService');
  assert.ok(musicJava.includes('lastSpeed') && musicJava.includes('notifPosted'), 'MusicService applies speed to lock-screen state & skips redundant notification rebuilds');
  assert.ok(webSrc.includes('body.androidApp:not(.tv){--safeT:0px;--safeB:0px;--safeL:0px;--safeR:0px}'), 'web zeros CSS safe-area vars on Android phone shell');

  // 2. Windows client event-driven gamepad polling (zero idle 90ms polling)
  assert.ok(winPlayer.includes("window.addEventListener('gamepadconnected'") && winPlayer.includes("window.addEventListener('gamepaddisconnected'"), 'Windows player uses event-driven gamepad polling');

  // 3. Server reliability & leak fixes
  assert.ok(srvSrc.includes('vf._subFfPipes') && srvSrc.includes('for (const ff of Array.from(vf._subFfPipes))'), 'subtitle ffmpeg children killed on mount release');
  assert.ok(srvSrc.includes('const catalogFactsSet = (k, v) =>'), 'catalogFactsCache bounded across all season/episode writes');
  assert.ok(srvSrc.includes('if (Array.isArray(results) && results.length) pubaudioCacheSet('), 'LibriVox search/browse avoids caching empty error responses');
  assert.ok(srvSrc.includes('const ytGoogleRefreshInflight = new Map();'), 'Google OAuth refresh deduped single-flight per user');
  assert.ok(srvSrc.includes('fs.existsSync(cur.path)'), 'cookiesFor validates temp cookie file still exists');
  assert.ok(ytmSrc.includes("p.stdin.on('error', () => {})"), 'ytmusic python stdin handles EPIPE');
  assert.match(ytmSrc, /try \{ j = await load\(cookieFile\); \} catch \(e\) \{\s*if \(!cookieFile\) throw e;\s*j = await load\(null\);/, 'resolveVideoStream falls back to cookie-free on expired cookie');

  // 4. Web UI audit fixes & GPU/DOM perf
  assert.ok(webSrc.includes('body.mobileShell:not(.tv) #prefs.mobileDetailOpen{padding-top:calc(12px + var(--safeT))!important}'));
  assert.ok(webSrc.includes('body.mobileShell:not(.tv).abMiniOpen #abScroll{padding-bottom:calc(92px + var(--safeB))!important}'));
  assert.ok(webSrc.includes('#abMini { position:fixed; left:calc(var(--rail) + var(--overscan)); right:0; bottom:0; z-index:42;'));
  assert.ok(webSrc.includes('#abPlayer { position:fixed; top:0; right:0; bottom:0; left:0; z-index:45;'));
  assert.ok(webSrc.includes('const stillPlayingThis = () => playReq === AB.playReq && !!AB.now;'));
  assert.match(webSrc, /if \(document\.visibilityState === 'hidden'\) return;\s*refreshRemoteTargets\(\)/);
  assert.ok(webSrc.includes('body.mobileShell:not(.tv) #abMini{-webkit-backdrop-filter:none;backdrop-filter:none}'));
  assert.ok(webSrc.includes('body.tv .pcard.adultBlur .art::before{top:-20%;right:-20%;bottom:-20%;left:-20%;filter:blur(22px)}'));
  assert.match(webSrc, /async function playChannel\([\s\S]+stopAllBackgroundAudio\(\);/);
  assert.match(webSrc, /async function openMultiViewFromGuide\([\s\S]+stopAllBackgroundAudio\(\);/);

  // 5. New features: Skip Intro/Recap/Credits, Per-Series Track Memory, Sleep Timers for Music & Video/Live TV
  assert.ok(webSrc.includes('id="skipChapBtn"') && webSrc.includes('function updateSkipChapterBtn(') && webSrc.includes('function activateSkipChapter('));
  assert.ok(webSrc.includes('function seriesTrackKey(') && webSrc.includes('function loadSeriesTrackPref(') && webSrc.includes('function saveSeriesTrackPref('));
  assert.ok(webSrc.includes('id="mnSleep"') && webSrc.includes('function setMusicSleep(') && webSrc.includes('function cycleMusicSleep('));
  assert.ok(webSrc.includes('id="sleepBtn"') && webSrc.includes('function setVideoSleep(') && webSrc.includes("else if (kind === 'sleep')"));
});

test('TRIBOON_MUSIC=0 disables yt-dlp music detection cleanly', () => {
  const ytmusic = require('../server/ytmusic');
  const prev = process.env.TRIBOON_MUSIC;
  try {
    process.env.TRIBOON_MUSIC = '0';
    ytmusic._resetDetection();
    assert.strictEqual(ytmusic.detectYtdlp(), null);
  } finally {
    if (prev === undefined) delete process.env.TRIBOON_MUSIC;
    else process.env.TRIBOON_MUSIC = prev;
    ytmusic._resetDetection();
  }
});

test('audiobooks: zero-indexer servers show only playable free classics and never hit no indexers configured', () => {
  const { Pipeline } = require('../server/pipeline');
  const pEmpty = new Pipeline({ indexers: () => [], debridProviders: () => [] });
  assert.strictEqual(pEmpty.hasAudiobookSources(), false, 'no indexers or debrid -> hasAudiobookSources is false');

  const pWithIx = new Pipeline({
    indexers: () => [{ name: 'test-nzb', url: 'https://ix.example', apiKey: 'k', type: 'newznab' }],
    debridProviders: () => [],
  });
  assert.strictEqual(pWithIx.hasAudiobookSources(), true, 'newznab indexer -> hasAudiobookSources is true');

  const srvSrc = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
  assert.match(srvSrc, /audiobookSources:\s*pipeline\.hasAudiobookSources\(\)/, '/api/server exposes audiobookSources');
  assert.match(srvSrc, /if \(!pipeline\.hasAudiobookSources\(\)\)\s*\{\s*return send\(ctx\.res, 200, \{ available: false, noSources: true \}\);/, '/api/audiobook/available short-circuits without rate-limiting when no sources exist');

  const webSrc = fs.readFileSync(path.join(__dirname, '..', 'web', 'index.html'), 'utf8');
  assert.match(webSrc, /function abHasExternalSources\(\)/, 'web UI checks S.serverInfo.audiobookSources');
  assert.match(webSrc, /function abVisibleRows\(\)[\s\S]*AB_ROWS\.filter\(\(r\) => r\.src === 'librivox'\)/, 'free-only mode shows only directly playable LibriVox rows');
  assert.match(webSrc, /const useExternal = abHasExternalSources\(\);/, 'audiobook search skips Audible when no external sources exist');
  assert.match(webSrc, /async function abLoadRelated\([\s\S]*if \(!abHasExternalSources\(\)\) return;/, 'related Audible books hidden when no external sources exist');
});

test('trailers: never force SABR-broken android client, prefer H.264+AAC HLS pair, and serve localFile with HTTP 206 Ranges', () => {
  const ytmusic = require('../server/ytmusic');
  const ytmSrc = fs.readFileSync(path.join(__dirname, '..', 'server', 'ytmusic.js'), 'utf8');
  const srvSrc = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');

  // 1) Must NOT hardcode SABR-broken youtube:player_client=android
  assert.doesNotMatch(ytmSrc, /youtube:player_client=android['"`]/, 'must not hardcode SABR-broken android client');
  assert.match(ytmSrc, /aac_adtstoasc[\s\S]+?\+faststart/, 'HLS trailer mux uses lossless copy + aac_adtstoasc + faststart');

  // 2) pickBestHlsTrailerPair selects H.264 (avc1) over VP9/AV1, respects 720p default cap, and picks original/English 234 AAC
  const pickHls = ytmusic._pickBestHlsTrailerPair;
  assert.strictEqual(typeof pickHls, 'function');
  const pair = pickHls({
    formats: [
      { format_id: '233', protocol: 'm3u8_native', vcodec: 'none', acodec: undefined, url: 'https://a/233.m3u8' },
      { format_id: '234-0', protocol: 'm3u8_native', vcodec: 'none', acodec: undefined, language: 'fr', format_note: 'French', url: 'https://a/234-fr.m3u8' },
      { format_id: '234-1', protocol: 'm3u8_native', vcodec: 'none', acodec: undefined, language: 'en', format_note: 'English (original)', url: 'https://a/234-en.m3u8' },
      { format_id: '609', protocol: 'm3u8_native', vcodec: 'vp09.00.31.08', acodec: 'none', height: 720, tbr: 2000, url: 'https://v/609.m3u8' },
      { format_id: '232', protocol: 'm3u8_native', vcodec: 'avc1.4D401F', acodec: 'none', height: 720, tbr: 1500, url: 'https://v/232.m3u8' },
      { format_id: '270', protocol: 'm3u8_native', vcodec: 'avc1.640028', acodec: 'none', height: 1080, tbr: 3200, url: 'https://v/270.m3u8' },
      { format_id: '136', protocol: 'https', vcodec: 'avc1.4D401F', acodec: 'none', height: 720, url: 'https://v/136.mp4' },
    ],
  });
  assert.ok(pair, 'finds an HLS H.264 + AAC pair');
  assert.strictEqual(pair.video.format_id, '232', 'defaults to 720p H.264 (avc1) over VP9 and 1080p');
  assert.strictEqual(pair.audio.format_id, '234-1', 'picks original English 234 AAC over foreign dub / 233');

  const pair1080 = pickHls({
    formats: [
      { format_id: '234', protocol: 'm3u8_native', vcodec: 'none', acodec: undefined, url: 'https://a/234.m3u8' },
      { format_id: '270', protocol: 'm3u8_native', vcodec: 'avc1.640028', acodec: 'none', height: 1080, tbr: 3200, url: 'https://v/270.m3u8' },
    ],
  });
  assert.strictEqual(pair1080.video.format_id, '270', 'falls back to 1080p H.264 when no <=720p stream exists');
  assert.strictEqual(pickHls({ formats: [{ format_id: '18', protocol: 'https', vcodec: 'avc1', acodec: 'mp4a', height: 360, url: 'https://v/18.mp4' }] }), null);

  // 3) proxyResolvedYoutube supports rec.localFile with HTTP 206 Partial Content + Accept-Ranges
  assert.match(srvSrc, /if \(rec && rec\.localFile\)[\s\S]+?'accept-ranges': 'bytes'[\s\S]+?'content-range': `bytes \$\{start\}-\$\{end\}\/\$\{total\}`|if \(rec && rec\.localFile\)[\s\S]+?headers\['content-range'\] = `bytes \$\{start\}-\$\{end\}\/\$\{total\}`/);
});
