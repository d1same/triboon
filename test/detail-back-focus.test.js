'use strict';

// Owner report 2026-11-18: title A → a "More like this" cover → title B → Back (Android TV)
// landed on Play at the top of title A, not on the cover that was pressed. The Back restore ran
// one frame after A re-rendered, but the related row is a separate fetch, so the card did not
// exist yet and the restore fell back to Play.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '..', 'web', 'index.html'), 'utf8');

function extractFunction(name) {
  let start = html.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} exists in web/index.html`);
  if (html.slice(start - 6, start) === 'async ') start -= 6;
  let depth = 0;
  for (let i = html.indexOf(') {', start) + 2; i < html.length; i++) {
    if (html[i] === '{') depth++;
    else if (html[i] === '}' && --depth === 0) return html.slice(start, i + 1);
  }
  throw new Error(`${name} has no end`);
}

function loadRelated() {
  const S = { view: 'detail', detailReq: 1 };
  const filled = [];
  const calls = [];
  const api = async (url) => { calls.push(url); await new Promise((r) => setTimeout(r, 20)); return { results: [{ id: url.length }] }; };
  const fn = new Function('S', 'api', 'fillDetailRelated', 'PAGE_CACHE_MS',
    `${extractFunction('loadDetailRelated')}\nreturn loadDetailRelated;`)(S, api, (it, recs) => filled.push(recs.length), 60000);
  return { S, fn, filled, calls };
}

test('"More like this" load returns a promise that resolves after the row is filled', async () => {
  const t = loadRelated();
  const p = t.fn({ type: 'movie', tmdbId: 7 }, {}, 1);
  assert.ok(p && typeof p.then === 'function', 'loadDetailRelated returns a promise');
  assert.equal(t.filled.length, 0, 'not filled before the fetch answers');
  await p;
  assert.equal(t.filled.length, 1, 'filled when the promise resolves');
  assert.equal(t.calls.length, 2);
});

test('Back to a title fills "More like this" at once from the per-title cache (no refetch)', async () => {
  const t = loadRelated();
  await t.fn({ type: 'movie', tmdbId: 7 }, {}, 1);
  t.S.detailReq = 2;
  const p = t.fn({ type: 'movie', tmdbId: 7 }, {}, 2);
  assert.equal(t.filled.length, 2, 'second visit fills synchronously');
  assert.equal(t.calls.length, 2, 'no second fetch');
  await p;
});

test('the Back restore waits for the related row before focusing a related cover', () => {
  const start = html.indexOf('const relatedReady = loadDetailRelated(it, d, reqId);');
  assert.ok(start >= 0, 'openDetail keeps the related promise');
  const block = html.slice(start, start + 900);
  assert.match(block, /snap\.focusKind === 'related' \? relatedReady : Promise\.resolve\(\)/);
  assert.match(block, /ready\.then\(\(\) => requestAnimationFrame\([\s\S]+restoreLeavingDetailFocus\(snap\)/);
  assert.match(extractFunction('queueDetailPlayEpisodeFocus'), /S\._detailRestore\) return;/,
    'the next-up episode auto-focus does not race the Back restore');
});

test('restoreLeavingDetailFocus lands on the remembered related cover and keeps the page scroll', () => {
  const mk = (cls) => ({ cls: new Set(cls.split(' ')), classList: null });
  const cards = [0, 1, 2, 3, 4].map(() => {
    const c = mk('pcard focusable');
    c.classList = { contains: (x) => c.cls.has(x), add: (x) => c.cls.add(x), remove: (x) => c.cls.delete(x) };
    return c;
  });
  const scroller = { style: {}, scrollTop: 0 };
  const row = { scrollLeft: 0 };
  const detail = { classList: { contains: () => true }, querySelector: () => scroller };
  const S = { view: 'detail', detailItem: { type: 'movie', tmdbId: 1 } };
  let focused = null;
  const fn = new Function('S', '$', 'document', 'applyFocus', 'detailRelatedCards', 'sameDetailIdentity',
    'focusRenderedDetailEpisode', 'openSeasonEpisodes', 'openLocalShowSeasonEpisodes',
    `${extractFunction('restoreLeavingDetailFocus')}\nreturn restoreLeavingDetailFocus;`)(
    S, (id) => (id === 'detail' ? detail : id === 'relatedRow' ? row : null), { querySelectorAll: () => [] },
    (el) => { focused = el; }, () => cards, (a, b) => a.tmdbId === b.tmdbId, () => false, () => {}, () => {});
  const ok = fn({ item: { type: 'movie', tmdbId: 1 }, focusKind: 'related', relatedIdx: 3, relatedScrollLeft: 540, detailScrollTop: 1200 });
  assert.equal(ok, true);
  assert.equal(focused, cards[3], 'focus on the 4th related cover');
  assert.equal(row.scrollLeft, 540);
  assert.equal(scroller.scrollTop, 1200, 'page scroll restored, not the top');
});

test('Back from a cast member work restores exact card focus and scroll on the person page', () => {
  const mkCls = () => {
    const set = new Set();
    return { add: (...xs) => xs.forEach((x) => set.add(x)), remove: (...xs) => xs.forEach((x) => set.delete(x)), contains: (x) => set.has(x) };
  };
  const person = { scrollTop: 420, classList: mkCls() };
  const personGrid = { scrollTop: 680, querySelector: (s) => (s === '.pcard' ? {} : null) };
  const detail = { style: {}, classList: mkCls() };
  detail.classList.add('open');
  const bodyCls = mkCls();
  const works = Array.from({ length: 24 }, (_, i) => ({ type: 'movie', tmdbId: 100 + i }));
  const S = {
    view: 'person', personId: '41798', gridTopRow: 3, gridColMem: { 3: 2 },
    zone: 'grid', personWorksAll: works, personWorksShown: 24,
  };
  let focusedIdx = -1;
  let cleared = 0;
  let openedFresh = 0;
  const rafs = [];
  const helpers = new Function('S', '$', 'document', 'activeGridIdx', 'sameDetailIdentity', 'openPerson', 'clearFocus', 'focusGrid', 'requestAnimationFrame',
    `${extractFunction('capturePersonReturnForDetail')}\n${extractFunction('restorePersonFromDetail')}\nreturn { capturePersonReturnForDetail, restorePersonFromDetail };`)(
    S,
    (id) => (id === 'person' ? person : id === 'personGrid' ? personGrid : id === 'detail' ? detail : null),
    { body: { classList: bodyCls } },
    () => 14,
    (a, b) => a && b && a.type === b.type && a.tmdbId === b.tmdbId,
    () => { openedFresh++; },
    () => { cleared++; },
    (i) => { focusedIdx = i; },
    (cb) => rafs.push(cb)
  );

  // User focused card #14 (or clicked work #14) on person page, then navigated into its detail page
  helpers.capturePersonReturnForDetail(works[14]);
  S.view = 'detail';
  person.scrollTop = 0;
  personGrid.scrollTop = 0;

  // Back returns to #/person/41798 — must restore card #14 without calling openPerson()
  helpers.restorePersonFromDetail('41798');
  assert.equal(openedFresh, 0, 'does not wipe and refetch the person page');
  assert.equal(S.view, 'person');
  assert.equal(S.gridIdx, 14);
  assert.equal(S.gridTopRow, 3);
  assert.equal(person.classList.contains('open'), true);
  assert.equal(bodyCls.contains('personOpen'), true);
  while (rafs.length) rafs.shift()();
  assert.equal(focusedIdx, 14, 'focus lands back on the 15th credit, not index 0');
  assert.ok(cleared >= 1, 'clears stale focus before restoring grid focus');
  assert.equal(person.scrollTop, 420);
  assert.equal(personGrid.scrollTop, 680);

  // handleRouteTraversal must route Back onto #/person/<id> through restorePersonFromDetail, not openPerson
  const routeFn = extractFunction('handleRouteTraversal');
  assert.match(routeFn, /if \(parts\[0\] === 'person' && parts\[1\]\) \{[\s\S]+restorePersonFromDetail\(parts\[1\]\);/);
  assert.doesNotMatch(routeFn, /if \(parts\[0\] === 'person' && parts\[1\]\) return openPerson\(parts\[1\], false\);/);
});

test('Android TV navigation perf: applyFocus reads scroll geometry before class writes and tvHomeCoverCapPx stays stable off-Home', () => {
  // 1. Read-before-write in applyFocus prevents a forced synchronous full-page reflow on every D-pad tap.
  const order = [];
  const el = {
    id: '', tagName: 'DIV',
    classList: {
      add(c) { order.push('add:' + c); },
      contains() { return false; },
    },
    closest() { return null; },
    scrollIntoView() { order.push('scrollIntoView'); },
  };
  const applyFocus = new Function('S', 'document', 'cwMenuOwnsFocus', 'searchInputBusy', 'clearFocus', 'signalTvReadyOnce',
    'scrollSectionTabIntoView', 'scrollHorizontalRowIntoView', 'scrollShelfPageIntoView', 'focusScrollBehavior',
    `${extractFunction('applyFocus')}\nreturn applyFocus;`)(
    { view: 'home' },
    { activeElement: null, body: { classList: { contains: (c) => c === 'tv' } } },
    () => false, () => false,
    () => { order.push('clearFocus'); },
    () => {},
    () => false,
    () => { order.push('scrollRow'); return true; },
    () => { order.push('scrollShelf'); },
    () => 'auto',
  );
  applyFocus(el, true);
  assert.ok(order.indexOf('scrollRow') >= 0 && order.indexOf('clearFocus') >= 0 && order.indexOf('add:focus') >= 0);
  assert.ok(order.indexOf('scrollRow') < order.indexOf('clearFocus'), 'horizontal scroll measures before clearFocus()');
  assert.ok(order.indexOf('scrollRow') < order.indexOf('add:focus'), 'horizontal scroll measures before .focus class mutation');

  // 2. tvHomeCoverCapPx remembers the measured visible hero height so leaving Home (to Details/Movies)
  //    never flip-flops --homePoster and triggers a full-document reflow.
  const S = {};
  let homeShown = true;
  const tvHomeCoverCapPx = new Function('S', '$', 'innerHeight', 'getComputedStyle',
    `${extractFunction('tvHomeCoverCapPx')}\nreturn tvHomeCoverCapPx;`)(
    S,
    (id) => (id === 'home' ? { classList: { contains: (c) => c === 'show' && homeShown } } : id === 'hero' ? { offsetHeight: homeShown ? 382 : 0 } : null),
    720,
    () => ({ paddingBottom: '12px' }),
  );
  const onHome = tvHomeCoverCapPx();
  homeShown = false;
  const offHome = tvHomeCoverCapPx();
  assert.strictEqual(offHome, onHome, 'leaving Home keeps the same --homePoster cap instead of flip-flopping to the 350px fallback');

  // 3. Long-session JS caches stay bounded (detailPageCache via lruPut, _preparedWarm/_prepareSent capped).
  const detailFn = extractFunction('loadDetailTmdbPage');
  assert.match(detailFn, /lruPut\(S\.detailPageCache,\s*detailCacheKey,/);
  assert.match(extractFunction('markPlaybackPrepared'), /while \(ks\.length > 120\) delete S\._preparedWarm/);
  assert.match(extractFunction('discoverTrailerList'), /while \(memo\.size >= 120\)/);
});
