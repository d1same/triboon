'use strict';
// Close misspellings in Search: "frekestein" must still surface Frankenstein.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ui = fs.readFileSync(path.join(__dirname, '..', 'web', 'index.html'), 'utf8');
const idx = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');

test('Sign-in, searches and filters have accessible names, including after leaving Watchlist', () => {
  for (const id of ['liName', 'liPass', 'liCode']) {
    assert.match(ui, new RegExp('<label for="' + id + '">[^<]+</label><input id="' + id + '"'));
  }
  for (const id of ['searchInput', 'musicSearch', 'abSearch', 'genreSel', 'sortSel']) {
    assert.match(ui, new RegExp('<(?:input|select) id="' + id + '"[^>]+aria-label="[^"]+"'));
  }
  const reset = ui.slice(ui.indexOf("if (v !== 'watchlist' && $('sortSel').dataset.mode"), ui.indexOf("setSortOptions('tmdb');", ui.indexOf("if (v !== 'watchlist' && $('sortSel').dataset.mode")));
  assert.ok(reset.includes("$('genreSel').setAttribute('aria-label', 'Filter by genre')"));
  assert.ok(reset.includes("$('sortSel').setAttribute('aria-label', 'Sort titles')"));
});

test('Search mic accepts printable player shortcuts as the first character, including with background music', () => {
  const slice = (from, to) => {
    const a = ui.indexOf(from), b = ui.indexOf(to, a);
    assert.ok(a >= 0 && b > a, from);
    return ui.slice(a, b);
  };
  const filter = slice('const onSearchMicPrintable =', "if ($('pwModal').classList.contains('open'))");
  const space = ui.split('\n').find(line => line.includes("k === ' '") && line.includes('S.musicCur') && line.includes('musicToggle()'));
  assert.ok(space);
  const route = new Function('S', 'document', '$', 'k', 'e', 'musicToggle',
    filter + '\n' + space + '\nreturn "continue";');
  const mic = { classList: { contains: () => false } };
  const other = { classList: { contains: () => false } };
  const key = (k, focused = true, mods = {}) => route({ view: 'search', musicCur: {} },
    { activeElement: focused ? mic : other }, id => id === 'micBtn' ? mic : other, k, mods, () => 'toggle');
  for (const k of 'FWZfwz0123456789[] A') assert.equal(key(k), 'continue', k);
  assert.equal(key(' ', false), 'toggle');
  assert.equal(key('f', false), undefined);
  assert.equal(key('w', true, { ctrlKey: true }), undefined);
  assert.equal(key('ChannelUp'), undefined);
});

function words(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean);
}
function dist(a, b) {
  a = String(a || ''); b = String(b || '');
  const m = a.length, n = b.length;
  if (a === b) return 0;
  if (!m) return n;
  if (!n) return m;
  if (Math.abs(m - n) > 4) return 99;
  const dp = new Array(n + 1);
  for (let j = 0; j <= n; j++) dp[j] = j;
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const cur = dp[j];
      dp[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j], dp[j - 1]);
      prev = cur;
    }
  }
  return dp[n];
}
function fuzzLimit(len) {
  if (len <= 2) return 0;
  if (len <= 5) return 1;
  return 2;
}
function closeWord(a, b, singleToken, strict = false) {
  if (a === b || a + 's' === b || b + 's' === a) return true;
  const d = dist(a, b);
  if (strict && d >= 2 && a[0] !== b[0]) return false;
  if (d <= fuzzLimit(a.length) && d <= fuzzLimit(b.length)) return true;
  if (!strict && singleToken && a.length >= 6 && d <= 3 && Math.abs(a.length - b.length) <= 2) return true;
  return false;
}
function wordAffix(a, b) {
  if (Math.min(a.length, b.length) < 4) return false;
  return a.startsWith(b) || b.startsWith(a);
}
function contentWords(list) {
  const stop = new Set(['the', 'a', 'an', 'of']);
  const content = list.filter((w) => !stop.has(w));
  return content.length ? content : list;
}
function closeTitle(query, title) {
  const qw = words(query), tw = words(title);
  if (!qw.length || !tw.length) return false;
  const need = contentWords(qw);
  const single = need.length === 1;
  return need.every((w) => tw.some((t) => closeWord(w, t, single) || wordAffix(w, t)));
}
function wholeTitleClose(query, title, strict = false) {
  const qw = words(query);
  const qk = qw.join('');
  if (qk.length < 4) return false;
  const single = contentWords(qw).length === 1;
  if (closeWord(qk, words(title).join(''), single, strict)) return true;
  const tw = words(title);
  const noArt = tw[0] && ['the', 'a', 'an'].includes(tw[0]) ? tw.slice(1) : tw;
  if (noArt.length && closeWord(qk, noArt.join(''), single, strict)) return true;
  if (noArt.length >= 2 && noArt[0].length === 1 && closeWord(qk, noArt.slice(1).join(''), single, strict)) return true;
  return false;
}

test('search close-title: common typos still match the real name', () => {
  assert.ok(closeTitle('frekestein', 'Frankenstein'), 'frekestein → Frankenstein');
  assert.ok(closeTitle('frankenstien', 'Frankenstein'), 'transposed ie');
  assert.ok(closeTitle('avngers', 'Avengers'), 'dropped letter');
  assert.ok(closeTitle('godfater', 'The Godfather'), 'missing h + leading The');
  assert.ok(closeTitle('harry poter', 'Harry Potter'), 'one-letter word typo');
  assert.ok(closeTitle('strager things', 'Stranger Things'), 'dropped n');
  assert.ok(closeTitle('lord of the ringz', 'The Lord of the Rings'), 'z for s');
  assert.ok(closeTitle('oddyse', 'Odyssey'), 'oddyse → Odyssey');
  assert.ok(closeTitle('oddyse', 'The Odyssey'), 'oddyse → The Odyssey');
  assert.ok(closeTitle('office', 'The Office'), 'office → The Office');
  assert.ok(closeTitle('longst yard', 'The Longest Yard'), 'longst yard → The Longest Yard');
  assert.ok(!closeTitle('longst yard', 'The Lord of the Rings'), 'yard must not become lord');
  assert.ok(!closeTitle('office', 'The Lord of the Rings'), 'office must not match a title just because it has of');
  assert.ok(!closeTitle('office', 'Game of Thrones'), 'office must not match Game of Thrones');
  assert.ok(!closeTitle('office', 'Off Campus'), 'office must not beat The Office with Off Campus');
  assert.ok(closeTitle('matrice', 'The Matrix'), 'extra letters on a short title');
  assert.ok(closeTitle('batman', 'Batman'), 'exact still matches');
  assert.ok(!closeTitle('zzz', 'Frankenstein'), 'unrelated junk stays out');
  assert.ok(!closeTitle('cars', 'Frankenstein'), 'short unrelated stays out');
  assert.ok(wholeTitleClose('frankestein', 'Frankenstein'), 'frankestein is the Frankenstein title');
  assert.ok(wholeTitleClose('frankenstein', 'I, Frankenstein'), 'I, Frankenstein still counts as a Frankenstein title');
  assert.ok(!wholeTitleClose('frankestein', 'Young Frankenstein'), 'Young Frankenstein must not cancel Did you mean');
  assert.ok(wholeTitleClose('office', 'The Office'), 'office is the Office title');
  function libraryTitle(query, title) {
    const qw = words(query), tw = words(title);
    const need = contentWords(qw);
    if (!need.length || !tw.length) return false;
    if (need.every((w) => tw.some((t) => t === w || t === w + 's' || w === t + 's'))) return true;
    const packed = tw.join('');
    const starts = new Set();
    for (let off = 0, i = 0; i < tw.length; i++) { starts.add(off); off += tw[i].length; }
    const packedHit = (w) => { let at = packed.indexOf(w); while (at >= 0) { if (starts.has(at)) return true; at = packed.indexOf(w, at + 1); } return false; };
    if (need.every((w) => w.length >= 4 && packedHit(w))) return true;
    return wholeTitleClose(query, title, true);
  }
  assert.ok(libraryTitle('spiderman', 'Spider Man'), 'packed words still match at a word start');
  assert.ok(!libraryTitle('sever', 'Karbala Hussains Everlasting Stand'), 'a substring across a word boundary is not a match');
  // Library rows render ABOVE the TMDB results, so they get the STRICT matcher (2026-09-20 live
  // find: "utopia" listed Tooba and holia first, "patriot" Parisa/Pariya, "colombo" Kolombos).
  assert.ok(!libraryTitle('utopia', 'Tooba'), 'Tooba is not Utopia');
  assert.ok(!libraryTitle('utopia', 'holia'), 'holia is not Utopia');
  assert.ok(!libraryTitle('patriot', 'Parisa'), 'Parisa is not Patriot');
  assert.ok(!libraryTitle('patriot', 'Pariya'), 'Pariya is not Patriot');
  assert.ok(!libraryTitle('colombo', 'Kolombos'), 'Kolombos is not Colombo');
  assert.ok(!libraryTitle('colombo', 'Columbus'), 'Columbus is not Colombo');
  assert.ok(libraryTitle('colombo', 'Columbo'), 'one mid-word letter still finds the folder');
  assert.ok(libraryTitle('coherance', 'Coherence'), 'a real typo still finds the folder');
  assert.ok(closeTitle('oddyse', 'Odyssey'), 'the loose matcher still powers Did you mean');
  assert.ok(libraryTitle('the office', 'The Office'), 'library keeps the real Office title');
  assert.ok(libraryTitle('the office', 'The Office Retrospective'), 'a real Office-titled extra still counts');
  assert.ok(libraryTitle('the ofice', 'The Office'), 'a close Office typo still finds the folder');
  assert.ok(!libraryTitle('the office', 'Police Javan'), 'Police is not The Office');
  assert.ok(!libraryTitle('the office', 'Onside'), 'Onside is not The Office');
  assert.ok(!libraryTitle('the office', 'Sedaye Bartar The Voice'), 'Voice is not Office');
  assert.ok(!libraryTitle('the office', 'Rice Cake'), 'Rice Cake is not The Office');
  assert.ok(!libraryTitle('the office', 'ABC Africa'), 'Africa is not The Office');
  assert.ok(!libraryTitle('the office', 'Fire with Fire'), 'Fire with Fire is not a correction for The Office');
  assert.ok(!libraryTitle('the office', 'Fire Keeper'), 'Fire Keeper is not The Office');
  function titleNoArt(title) {
    const tw = words(title);
    return (tw[0] && ['the', 'a', 'an'].includes(tw[0]) ? tw.slice(1) : tw).join('');
  }
  function rank(title, q, pop = 1) {
    const titleWords = words(title);
    const queryWords = words(q);
    const noLead = titleWords[0] === 'the' ? titleWords.slice(1) : titleWords;
    const content = queryWords.filter((w) => !['the', 'a', 'an', 'of'].includes(w));
    let score = pop * 20;
    if (closeTitle(q, title)) score += 8000;
    if (content.length && content.every((w) => titleWords.some((t) => t === w || t + 's' === w || w + 's' === t))) score += 1200;
    if (content.join('') && titleNoArt(title) === content.join('')) score += 25000;
    if (noLead[0] === queryWords[0] || noLead[0] === content[0]) score += 10000;
    return score;
  }
  assert.ok(rank('The Office', 'office', 80) > rank('Office Romance', 'office', 400),
    'office must rank The Office above Office Romance');
  assert.ok(rank('The Office', 'the office', 80) > rank('Office Space', 'the office', 200),
    'the office must rank The Office above Office Space');
});

test('search close-title: UI shows a Did you mean chip and retries TMDB', () => {
  assert.match(ui, /id="searchSuggest"/);
  assert.match(ui, /function catalogSearchSuggestions\(q\)/);
  assert.doesNotMatch(ui, /Showing results for/);
  assert.doesNotMatch(ui, /Also try/);
  assert.match(ui, /searchSuggestPicked = true/);
  assert.match(ui, /if \(searchSuggestPicked \|\| searchTitleResolved\(q\) \|\| closeHit\) showSearchSuggest\(null\)/);
  assert.match(ui, /function searchTitleResolved\(q\)/);
  assert.match(ui, /function searchLibraryTitleMatch\(query, title\)/);
  assert.match(ui, /scoreSearchTitles\(q\)\.filter\(\(x\) => \{[\s\S]+x\.rank < 40[\s\S]+qn\.length >= 3 && \(noArt\.startsWith\(qn\) \|\| packed\.startsWith\(qn\)\)[\s\S]+return x\.d <= 2;[\s\S]+\}\)\.slice\(0, 1\)/);
  assert.match(ui, /if \(i === 0\) btn\.id = 'searchSuggestBtn'/);
  assert.match(ui, /function showSearchSuggest\(hint, original\)/);
  assert.match(ui, /function applySearchSuggest\(hint\)/);
  assert.match(ui, /showSearchSuggest\(catalogSearchSuggestions\((?:q|now)\), (?:q|now)\)/);
  assert.match(ui, /const closeHit = ok\.some\(\(x\) => searchWholeTitleClose\(q, x\.title \|\| x\.name \|\| ''\)\)/);
  assert.match(ui, /const serverHint = r\.didYouMean \|\| ''/);
  assert.doesNotMatch(ui, /encodeURIComponent\(hintTitle\)/);
  assert.match(ui, /function spellcheckQuery\(q\)/);
  assert.match(ui, /function paintInstantSearch\(q\)/);
  assert.match(ui, /function scoreSearchTitles\(q\)/);
  assert.match(ui, /watchlistMap[\s\S]+S\.watchlist/);
  assert.match(ui, /liveChannelMatchesQuery\(ch, q\) \{[\s\S]+searchLibraryTitleMatch\(q, \(ch && ch\.name\) \|\| ''\)/);
  assert.match(ui, /const SEARCH_CLOSE_SEEDS = \[[\s\S]+'Frankenstein'[\s\S]+'Odyssey'[\s\S]+'The Longest Yard'/);
  assert.match(ui, /for \(const title of SEARCH_CLOSE_SEEDS\) add\(title\)/);
  assert.match(ui, /setTimeout\(\(\) => \{[\s\S]+doSearch\(\);[\s\S]+\}, 420\)/, 'voice partials must not repaint the grid on every word');
  assert.match(ui, /function searchSuggestRank\(q, title\)/);
  assert.match(ui, /function searchFuzzLimit\(len\)/);
  assert.match(ui, /function searchCloseWord\(a, b, singleToken, strict = false\) \{[\s\S]+if \(strict && d >= 2 && a\[0\] !== b\[0\]\) return false;[\s\S]+if \(!strict && singleToken && a\.length >= 6 && d <= 3/,
    'library/channel rows use the strict matcher; the Did-you-mean chip keeps the loose one');
  assert.match(ui, /function searchLibraryTitleMatch\(query, title\) \{[\s\S]+if \(starts\.has\(at\)\) return true;[\s\S]+return searchWholeTitleClose\(query, title, true\);/, 'library matching is strict and packed matches start at a word boundary');
  // Section order is decided on the raw TMDB rows (mapped cards drop popularity/votes → ties →
  // Movies always led; "twilight zone" buried the 1959 show under thirteen obscure films).
  assert.match(ui, /const movieLead = rawMovies\[0\] \? tmdbSearchRank\(rawMovies\[0\], q\) : -1;\s+const showLead = rawShows\[0\] \? tmdbSearchRank\(rawShows\[0\], q\) : -1;/);
  assert.match(ui, /if \(\(Number\(x\.vote_count\) \|\| 0\) < 20\) score -= 3000;/, 'a vote-less exact-title entry ranks below the rated one');
  assert.match(ui, /if \(Math\.min\(a\.length, b\.length\) < 4\) return false;/);
  assert.match(ui, /'The Longest Yard'/);
  assert.match(idx, /'The Longest Yard'/);
  assert.match(ui, /scored\.sort\(\(a, b\) => b\.rank - a\.rank \|\| a\.d - b\.d\)/);
});

test('search suggestions hang under the field and D-pad walks them', () => {
  assert.match(ui, /#searchSuggest\{display:none;position:relative;left:0;width:min\(680px,100%\);margin-top:4px/);
  assert.match(ui, /<\/div>\s*<div id="searchSuggest"/, 'suggestions sit beside the wrap, not inside it, so the mic cannot jump');
  assert.match(ui, /#micBtn\{position:absolute;left:10px;top:0;bottom:0;margin-block:auto;transform:none/);
  assert.match(ui, /#micBtn:focus,#micBtn\.focus,#micBtn\.focusable\.focus[\s\S]+transform:none!important/);
  assert.match(ui, /#searchClearBtn:focus,#searchClearBtn\.focus,#searchClearBtn\.focusable\.focus[\s\S]+transform:translateY\(-50%\)!important/);
  assert.match(ui, /\$\('searchInput'\)\.addEventListener\('focus', \(\) => \{[\s\S]+cancelSearchMicLand\(\);[\s\S]+\$\('micBtn'\)\.classList\.remove\('focus'\)/);
  assert.match(ui, /function moveSearchDownFromField\(\) \{[\s\S]+if \(searchSuggestVisible\(\)\) return focusSearchSuggest\(0\)/);
  assert.match(ui, /if \(e\.key === 'ArrowDown'\) \{ e\.preventDefault\(\); e\.stopPropagation\(\); moveSearchDownFromField\(\); \}/);
  assert.match(ui, /if \(k === 'ArrowDown'\) \{[\s\S]+moveSearchDownFromField\(\)/);
  assert.match(ui, /if \(S\.view === 'search'\) return moveSearchUpFromResults\(\)/);
  assert.match(ui, /function moveSearchUpFromResults\(\) \{[\s\S]+focusSearchSuggest\(els\.length - 1\)/);
  assert.doesNotMatch(ui, /if \(k === 'ArrowRight' && searchClearVisible\(\)\) \{ document\.activeElement\.blur\(\); return focusSearchClear\(\); \}/);
  assert.match(ui, /closest\('#searchSuggest'\)[\s\S]+if \(k === 'ArrowRight'\) return;/);
  assert.match(ui, /function focusSearchResultsNow\(\)/);
  assert.match(ui, /document\.activeElement\.closest\('#searchSuggest'\)/);
  assert.match(ui, /function syncSearchSuggestPad\(\) \{[\s\S]+setProperty\('padding-top', pad \+ 'px', 'important'\)/);
  assert.match(ui, /#browse\.searchMode\.hasSuggest\{padding-top:168px!important\}/);
  assert.match(ui, /body\.tv #browse\.searchMode\.hasSuggest\{padding-top:168px!important\}/);
  assert.match(ui, /body\.mobileShell #browse\.searchMode\.hasSuggest\{padding-top:204px!important\}/);
  assert.match(ui, /const floor = open \? \(mobile \? 204 : 168\) : \(mobile \? 146 : 110\)/);
  assert.doesNotMatch(ui, /#searchBar\.hasSuggest\{min-height:148px\}/);
  assert.doesNotMatch(ui, /open \? 248 : 110/);
  assert.match(ui, /\.searchSuggestItem\{display:block[\s\S]+transform:none!important\}/);
  assert.match(ui, /#searchBar\.hasMic \.searchSuggestItem[\s\S]+padding-left:58px/);
  assert.match(ui, /\.searchSuggestItem:hover,\.searchSuggestItem\.focusable\.focus[\s\S]+transform:none!important/);
  assert.match(ui, /if \(!S\.gridItems\.length\) grid\.innerHTML = '<div class="gridMore">No matches\.<\/div>';\s*\n\s*syncSearchSuggestPad\(\);/);
});

test('search close-title: server retries TMDB with a cached close title', () => {
  assert.match(idx, /async function tmdbSearchWithCloseHint\(route, search\)/);
  assert.match(idx, /const data = await tmdbSearchWithCloseHint\(normPath, search\)/);
  assert.match(idx, /didYouMean: hint, spellQuery: fixed, originalQuery: q/);
  assert.match(idx, /function cachedTmdbTitles\(\)/);
  assert.match(idx, /function spellcheckQuery\(q\)/);
  assert.match(idx, /hintP = tmdb\.get\('\/' \+ route \+ '\?' \+ hp\.toString\(\)\.replace\(\/\\\+\/g, '%20'\)\)/);
  assert.match(idx, /'The Odyssey', '2001: A Space Odyssey', 'Odyssey'/);
  assert.match(idx, /function searchWholeTitleClose\(query, title\)/);
  assert.match(idx, /tmdbListHasCloseTitle[\s\S]+searchWholeTitleClose\(q, x\.title/);
  assert.match(idx, /function searchLibraryTitleMatch\(query, title\)/);
  assert.match(idx, /function searchLibraryItemMatch\(query, item\)/);
  assert.match(idx, /found = found.filter\(\(row\) => searchLibraryItemMatch\(q, row && row\.item\)\)/);
  assert.doesNotMatch(idx, /lower\(payload\) LIKE/);
});

test('back-to-back voice and text search: mic-first Up/Back, abortable fetches, Persian matchTitle, and Android recognizer safety', () => {
  const java = fs.readFileSync(path.join(__dirname, '..', 'android', 'app', 'src', 'main', 'java', 'app', 'triboon', 'tv', 'MainActivity.java'), 'utf8');
  assert.match(ui, /function focusSearchMicNow\(\) \{[\s\S]+mic\.classList\.add\('focus'\)/);
  assert.match(ui, /function focusSearchBarFromResults\(\) \{[\s\S]+if \(focusSearchMicNow\(\)\) return true;/);
  assert.match(ui, /function submitVoiceSearch\(text\) \{[\s\S]+clearAllVoiceListeningUi\(\)[\s\S]+syncSearchClear\(\)[\s\S]+submitSearchAndFocus\(\)/);
  assert.match(ui, /window\.__tvVoice = \(text\) => \{[\s\S]+clearAllVoiceListeningUi\(\)[\s\S]+if \(S\.view === 'search'\) return submitVoiceSearch\(text\)/);
  assert.match(ui, /if \(tv && \(k === 'Escape' \|\| k === 'ArrowLeft'\)\) \{\s*e\.preventDefault\(\);\s*ae\.blur\(\);\s*if \(focusSearchMicNow\(\)\) return; return enterRail\(\);/);
  assert.doesNotMatch(ui, /if \(document\.body\.classList\.contains\('tv'\) && \(k === 'Escape' \|\| k === 'Backspace' \|\| \(k === 'ArrowLeft' && ae\.selectionStart === 0\)\)\)/);
  assert.match(ui, /function cancelSearchRequest\(\) \{[\s\S]+searchAbort\.abort\(\)/);
  assert.match(ui, /if \(tmdbFailed\) \{[\s\S]+Search timed out — try again\./);
  assert.match(ui, /function abortMusicSearch\(\) \{[\s\S]+_musicSearchAbort\.abort\(\)/);
  assert.match(ui, /function abortAbSearch\(\) \{[\s\S]+abSearchAbort\.abort\(\)/);
  assert.match(ui, /await Promise\.allSettled\(\[mainP, freeP\]\)/, 'Audiobook Audible + LibriVox searches run in parallel');
  assert.match(ui, /it\._matchTitle && searchLibraryTitleMatch\(q, it\._matchTitle\)/);
  assert.match(idx, /libraryDb\.searchByMatcher\(sqlLibs, \(entry\) => searchLibraryItemMatch\(q, entry\), 24\)/);
  assert.match(idx, /libraryDb\.topTitles\(libIds, 4000\)/);
  assert.match(idx, /if \(cur && cur\.inflight === inflight\) \{[\s\S]+musicSearchCache\.delete\(key\)/);
  assert.match(java, /public void stopVoice\(\)/);
  assert.match(java, /private void cancelVoiceFlow\(boolean notifyWeb\)/);
  assert.match(java, /private void armVoiceWatchdog\(final int gen, long timeoutMs\)/);
  assert.match(java, /ERROR_RECOGNIZER_BUSY && !retriedBusy/);
  assert.match(java, /EXTRA_PARTIAL_RESULTS, true/);
  assert.match(java, /if \(voiceListening && !voiceActivityInFlight\) cancelVoiceFlow\(true\)/);
  // The microphone question pauses the app too: it must not cancel the press that asked it.
  assert.match(java, /if \(!voicePending\) \{\s*if \(voiceListening && !voiceActivityInFlight\) cancelVoiceFlow\(true\);\s*\}/);
});

test('repeated multi-try searches: stale-grid clear, scroll reset, in-flight dedup, non-destructive Live TV append, and Android SpeechRecognizer leak fix', () => {
  const java = fs.readFileSync(path.join(__dirname, '..', 'android', 'app', 'src', 'main', 'java', 'app', 'triboon', 'tv', 'MainActivity.java'), 'utf8');
  assert.match(ui, /let searchInflight = null, searchRenderedQuery = '';/);
  assert.match(ui, /if \(searchInflight && searchInflight\.q === q && searchAbort && !searchAbort\.signal\.aborted\) \{\s*return searchInflight\.promise;\s*\}/,
    'Enter/ArrowDown right after debounce joins the active search instead of aborting and restarting TMDB');
  assert.match(ui, /if \(searchRenderedQuery !== q\) \{[\s\S]+clearGridDom\(grid\);[\s\S]+resetGridVirtual\(grid\);[\s\S]+grid\.scrollTop = 0;[\s\S]+class="searchBusy"/,
    'starting a different query immediately clears stale posters and resets grid scroll before TMDB answers');
  assert.match(ui, /function renderSearchSections\(sections\) \{[\s\S]+clearGridDom\(grid\);[\s\S]+resetGridVirtual\(grid\);[\s\S]+S\._gridKind = 'search';[\s\S]+grid\.scrollTop = 0;/,
    'renderSearchSections clears observers/virtual state and resets scrollTop on every search');
  assert.match(ui, /function appendSearchSection\(name, items\) \{[\s\S]+if \(!S\.gridItems\.length\) return renderSearchSections\(\[\{ name, items \}\]\);/,
    'late Live TV channel hits append without wiping existing Movies/TV cards or focus');
  assert.match(ui, /liveJob\.then\(\(lateLive\) => \{[\s\S]+appendSearchSection\('Live TV', lateLive\);/,
    'doSearch appends late Live TV results non-destructively');
  assert.match(ui, /if \(searchAbort === ac\) searchAbort = null;\s*return renderSearchSections\(\[\], \{ query: q \}\);\s*\} catch \(e\) \{/,
    'when TMDB is configured and returns 0 matches, Search does not fire slow /api/search Usenet/Debrid fan-outs');
  assert.match(ui, /function focusSearchClear\(\) \{[\s\S]+\$\('searchClearBtn'\)\.classList\.add\('focus'\);[\s\S]+\$\('searchClearBtn'\)\.focus\(\);/,
    'focusSearchClear applies .focus alongside native focus for TV WebView parity');
  assert.match(ui, /if \(mic && mic\.classList\.contains\('focus'\) && document\.activeElement !== mic\)[\s\S]+else if \(clr && !clr\.hidden && clr\.classList\.contains\('focus'\) && document\.activeElement !== clr\)/,
    'global keydown heals Android WebView focus drops on Search Mic and Clear buttons');
  assert.match(ui, /const onSearchMicPrintable = S\.view === 'search'[\s\S]+if \(!onSearchMicPrintable && !\['ArrowUp'/,
    'hardware keyboard letters while focused on Search Mic are no longer dropped before the mic handler');
  assert.match(ui, /if \(ret\.searchQuery !== undefined && S\.view === 'search'\) \$\('searchInput'\)\.value = ret\.searchQuery;\s*if \(S\.view === 'search'\) syncSearchClear\(\);/,
    'returning from Detail to Search restores the Clear X button state');
  assert.match(ui, /async function abSearchRun\(q\) \{[\s\S]+AB\._searchInflight && AB\._searchInflight\.q === q[\s\S]+\$\('abGrid'\)\.innerHTML = '';\s*\$\('abFree'\)\.innerHTML = '';/,
    'Audiobook search deduplicates in-flight queries and clears stale Audible covers on new queries');
  assert.match(ui, /if \(q && _musicSearchInflight && _musicSearchInflight\.q === q && _musicSearchAbort && !_musicSearchAbort\.signal\.aborted\) \{\s*return _musicSearchInflight\.promise;\s*\}/,
    'Music search joins identical in-flight queries instead of aborting on Enter');
  assert.match(java, /private void clearPendingVoiceTimers\(\)/,
    'Android TV voice cleanup cancels only watchdog/start timers so destroySpeechLater() is never dropped');
  assert.doesNotMatch(java, /voiceHandler\.removeCallbacksAndMessages\(null\)/,
    'cancelVoiceFlow must never nuke pending SpeechRecognizer.destroy() runnables');
  assert.match(java, /long settleMs = hadActive \? 180L : Math\.max\(0L, 320L - sinceEnd\);/,
    'back-to-back voice searches wait for previous SpeechRecognizer unbinding after finish()');
});

test('Switching between voice and typing: the keyboard wins, and a voice try that heard nothing keeps the typed search', () => {
  const slice = (from, to) => {
    const a = ui.indexOf(from), b = ui.indexOf(to, a);
    assert.ok(a >= 0 && b > a, from);
    return ui.slice(a, b);
  };
  // The real mic button, voice, typing and Escape handlers, for the app and for browsers.
  const src = slice('let voiceDropped = false;', 'function clearSearchResults(')
    + slice('function resetSearchPage(', '// Show/hide the clear (X)')
    + slice('function clearSearchQuery() {', 'function searchSuggestEls() {')
    + slice('function searchAndFocusResults() {', "$('searchInput').addEventListener('keydown'")
    + slice('function applySearchSuggest(hint) {', "window.addEventListener('resize'")
    + slice("$('searchInput').addEventListener('blur'", "$('searchInput').addEventListener('compositionstart'")
    + slice("$('searchInput').addEventListener('input'", "$('searchClearBtn').addEventListener('click'")
    + slice('function submitVoiceSearch(text) {', '// Search results are SECTIONED');
  const stopOnSubmit = (ui.match(/function submitSearchAndFocus\(\) \{\s*clearTimeout\(searchTimer\);\s*searchTimer = null;\s*(if \(searchVoiceOn\(\) \|\| voiceEnding\) dropSearchVoice\(\);)/) || [])[1];
  // Every card (trailer, Continue Watching, title, library file, channel) stops the mic before it opens,
  // and so does a title link.
  assert.match(ui, /leaveSearchVoice\(\);\s*if \(tmdbAdult\(it\)\) return;\s*if \(it\.trailer\) return openTrailer\(it\.trailer, it\);\s*if \(it\._nextEp\) \{[\s\S]{0,2800}return playChannel\(it\);\s*openDetail\(it\);/);
  assert.match(ui, /async function openDetail\(it, push = true, opts = \{\}\) \{\s*if \(!it\) return;\s*leaveSearchVoice\(\);/);
  const openTitle = 'leaveSearchVoice();';
  const escape = slice("    if (S.view === 'search' && (k === 'Escape' || k === 'Backspace') && cancelSearchVoice()) return;", '    // TV remotes: the mic');
  assert.match(ui, /ae === \$\('searchInput'\)\) \{\s*const tv = [^\n]+\s*if \(k === 'Escape' && cancelSearchVoice\(\)\) \{ e\.preventDefault\(\); return; \}/);
  const page = (kind, box = '', rendered = '', opts = {}) => {
    const log = [];
    const recs = [];
    const doc = { activeElement: null, querySelector: () => null, body: { classList: { contains: (x) => x === 'tv' && !!opts.tv } } };
    const el = () => {
      const c = new Set();
      const on = {};
      const node = {
        style: {}, value: '', on, classList: { add: (x) => c.add(x), remove: (x) => c.delete(x), contains: (x) => c.has(x) },
        addEventListener: (n, f) => { on[n] = f; }, click: () => on.click(), closest: () => el(),
        focus: () => { if (!node.noFocus) doc.activeElement = node; },
        blur: () => { if (doc.activeElement !== node) return; if (node.onCommit) node.onCommit(); doc.activeElement = null; if (on.blur) on.blur(); },
      };
      return node;
    };
    const els = { micBtn: el(), searchInput: el(), searchBar: el() };
    els.searchInput.value = box;
    els.micBtn.noFocus = !!opts.micNoFocus;
    class Rec { constructor() { recs.push(this); } start() {} stop() {} abort() { log.push('web stop'); } }
    const win = kind === 'app'
      ? { TriboonTV: { startVoice: () => { log.push('native start'); if (opts.startFails) throw new Error('no voice'); }, stopVoice: () => log.push('native stop'), __triboonAppleBridge: kind === 'app' && !!opts.iphone } }
      : { webkitSpeechRecognition: Rec };
    const timers = [];
    const S = { view: 'search' };
    const app = new Function('window', 'TriboonTV', '$', 'document', 'S', 'log', 'rendered', 'setTimeout', 'clearTimeout', 'navigator', 'toast',
      `let searchComposing = false, searchSuggestPicked = false, searchTimer = null, tvVoiceTarget = 'search', _activeWebVoiceStop = null;
       let searchRenderedQuery = rendered;
       const clearAllVoiceListeningUi = () => $('micBtn').classList.remove('listening');
       const stopActiveVoiceInput = () => { const f = _activeWebVoiceStop; _activeWebVoiceStop = null; if (f) f(); clearAllVoiceListeningUi(); };
       const setTvVoiceTarget = () => {}, cancelSearchFocusLoop = () => {}, showSearchSuggest = () => {}, syncSearchClear = () => {};
       const cancelSearchMicLand = () => {}, reportTvInputState = () => {}, clearFocus = () => {}, catalogSearchSuggestions = () => [], paintInstantSearch = () => {};
       const clearSearchResults = () => { log.push('wipe'); searchRenderedQuery = ''; clearTimeout(searchTimer); };
       const doSearch = () => { searchRenderedQuery = $('searchInput').value.trim(); log.push('search ' + searchRenderedQuery); };
       const submitSearchAndFocus = () => { ${stopOnSubmit} log.push('submit ' + $('searchInput').value); };
       const focusSearchMicNow = () => log.push('focus mic');
       ${src}
       return { reset: resetSearchPage, clear: clearSearchQuery, enter: searchAndFocusResults, suggest: applySearchSuggest,
         open: () => { ${openTitle} S.view = 'detail'; }, escape: (k) => { const run = () => { ${escape} return 'not voice'; }; return run(); } };`)(
      win, win.TriboonTV, (id) => els[id], doc, S, log, rendered,
      (f, ms) => { const t = { f, ms, live: true }; timers.push(t); return t; }, (t) => { if (t) t.live = false; }, { language: 'en-US' }, () => {});
    const inputEvent = (e = {}) => els.searchInput.on.input(e);
    return {
      log, recs, input: els.searchInput, voice: win.__tvVoice, mic: () => els.micBtn.click(), inputEvent,
      setView: (v) => { S.view = v; },
      listening: () => els.micBtn.classList.contains('listening'), ...app,
      runTimers: () => { for (const t of timers.splice(0)) if (t.live) { t.live = false; t.f(); } },
      hears: (words, isFinal = false) => recs[recs.length - 1].onresult({ results: [Object.assign([{ transcript: words }], { isFinal })] }),
      type: (v) => { els.searchInput.focus(); els.searchInput.value = v; inputEvent(); },
    };
  };

  const late = page('app');
  late.mic(); late.type('lost');
  assert.equal(late.listening(), false);
  late.voice('pirates');
  assert.equal(late.input.value, 'lost', 'late voice text must not replace typed text');
  assert.deepEqual(late.log, ['native start', 'native stop'], 'and must not move the focus either');
  late.mic(); late.voice('dune');
  assert.equal(late.input.value, 'dune', 'the next voice search works again');

  const quiet = page('app');
  quiet.mic(); quiet.type('lost'); quiet.voice('');
  assert.ok(!quiet.log.includes('focus mic'), 'a silent voice try must not take the focus from the box');

  const entering = page('app');
  entering.mic(); entering.input.focus(); entering.voice('');
  assert.ok(!entering.log.includes('focus mic'), 'nor when the box is open but the first letter is not in yet');

  // The keyboard hands over its composed word during or after the mic press: that is not typing. It
  // must not cancel voice, start a search under it, or wipe the results.
  for (const kind of ['app', 'web']) for (const finalWord of ['frozen', 'froze', '']) for (const when of ['during', 'after']) {
    const name = `${kind}: "${finalWord}" ${when} the mic press`;
    const ime = page(kind, 'froze', 'froze');
    const commit = () => { ime.input.value = finalWord; ime.inputEvent(); };
    ime.input.focus();
    if (when === 'during') ime.input.onCommit = commit;
    ime.mic();
    if (when === 'after') commit();
    assert.equal(ime.listening(), true, name);
    if (kind === 'app') ime.runTimers();
    assert.deepEqual(ime.log, kind === 'app' ? ['native start'] : [], name);
    if (kind === 'app') { ime.voice('dune'); assert.equal(ime.input.value, 'dune', name); }
    else { ime.recs[0].onend(); ime.runTimers(); assert.deepEqual(ime.log, finalWord === 'frozen' ? ['search frozen'] : [], name); }
  }

  const web = page('web');
  web.mic(); web.type('lost');
  assert.deepEqual(web.log, ['web stop']);
  web.recs[0].onresult({ results: [Object.assign([{ transcript: 'pirates' }], { isFinal: true })] });
  assert.equal(web.input.value, 'lost');

  // Voice ends without words, in every way it can end: the word in the box is searched, once.
  const ends = {
    app: { silence: (p) => p.voice(''), 'second press': (p) => p.mic() },
    web: { silence: (p) => p.recs[0].onend(), 'no speech error': (p) => { p.recs[0].onerror({ error: 'no-speech' }); p.recs[0].onend(); },
      'second press': (p) => { p.mic(); p.recs[0].onend(); }, timeout: (p) => { p.runTimers(); p.recs[0].onend(); } },
  };
  for (const kind of ['app', 'web']) for (const key of ['Escape', 'Backspace']) ends[kind][key] = (p) => p.escape(key);
  for (const [kind, ways] of Object.entries(ends)) for (const [name, end] of Object.entries(ways)) {
    const blank = page(kind, 'walle');
    blank.mic(); end(blank);
    assert.equal(blank.log.filter((x) => x === 'search walle').length, 1, `${kind}: ${name}`);
    const shown = page(kind, 'walle', 'walle');
    shown.mic(); end(shown);
    assert.ok(!shown.log.some((x) => x.startsWith('search')), `${kind}: ${name}, results already on screen`);
  }

  const failed = page('app', 'walle', '', { startFails: true });
  failed.mic();
  assert.equal(failed.listening(), false);
  assert.ok(failed.log.includes('search walle'), 'voice that cannot start leaves no blank page');

  // Safari, Firefox and touch screens leave no focus on the pressed button: Escape still works.
  const mac = page('web', 'walle', 'walle', { micNoFocus: true });
  mac.mic();
  assert.equal(mac.escape('Escape'), undefined);
  assert.equal(mac.listening(), false);
  assert.equal(mac.escape('Escape'), 'not voice', 'the next Escape goes on to the page');

  // A browser writes half-heard words into the box. An error or a cancel puts the typed word back.
  for (const [name, end] of [['network error', (p) => p.recs[0].onerror({ error: 'network' })], ['Escape', (p) => p.escape('Escape')]]) {
    const half = page('web', 'walle', 'walle');
    half.mic(); half.hears('st'); end(half);
    assert.equal(half.input.value, 'walle', name);
    assert.ok(!half.log.some((x) => /^(search|submit)/.test(x)), `${name}: the results stay`);
  }
  // A second press, a pause or the time limit means "done": search what was heard.
  for (const [name, end] of [['second press', (p) => p.mic()], ['pause', (p) => p.recs[0].onend()], ['time limit', (p) => p.runTimers()]]) {
    const done = page('web', 'walle', 'walle');
    done.mic(); done.hears('star wars'); end(done); done.recs[0].onend();
    assert.deepEqual(done.log.filter((x) => /^(search|submit)/.test(x)), ['submit star wars'], name);
  }

  // Erasing or finishing a half-heard word by hand is typing: the mic stops and cannot bring it back.
  for (const [typed, heard, now, result] of [['', 'hello', '', []], ['walle', 'wall', 'walle', ['search walle']]]) {
    const erase = page('web', typed, '');
    erase.mic(); erase.hears(heard); erase.type(now);
    assert.equal(erase.listening(), false, heard);
    erase.hears(heard + ' again', true); erase.recs[0].onend(); erase.runTimers();
    assert.equal(erase.input.value, now, heard);
    assert.deepEqual(erase.log.filter((x) => /^(search|submit)/.test(x)), result, heard);
  }

  // iPhone: the second tap means "done". The app then sends the words it heard.
  const phone = page('app', 'walle', '', { iphone: true });
  phone.mic(); phone.mic();
  assert.equal(phone.listening(), false);
  phone.voice('interstellar');
  assert.equal(phone.input.value, 'interstellar');
  assert.deepEqual(phone.log, ['native start', 'native stop', 'submit interstellar']);
  for (const answer of [true, false]) {
    const silent = page('app', 'walle', '', { iphone: true });
    silent.mic(); silent.mic(); if (answer) silent.voice(''); silent.runTimers();
    assert.equal(silent.log.filter((x) => x === 'search walle').length, 1, 'no words: the typed word is searched once');
  }
  // Typing, X, Enter, a suggestion or opening a title before those words arrive: they come too late.
  for (const [act, box] of [['type', 'lost'], ['clear', ''], ['enter', 'walle'], ['suggest', 'Dune'], ['open', 'walle']]) {
    const quick = page('app', 'walle', 'walle', { iphone: true });
    quick.mic(); quick.mic(); quick[act](act === 'type' ? 'lost' : 'Dune');
    quick.voice('interstellar'); quick.runTimers();
    assert.equal(quick.input.value, box, `iPhone: ${act}`);
    assert.ok(!quick.log.includes('submit interstellar'), `iPhone: ${act}`);
    quick.setView('search'); quick.mic(); quick.voice('dune');
    assert.equal(quick.input.value, 'dune', `iPhone: ${act}: the next voice search works`);
  }
  const giveUp = page('app', 'walle', '', { iphone: true });
  giveUp.mic(); giveUp.mic(); giveUp.escape('Escape'); giveUp.voice('interstellar'); giveUp.runTimers();
  assert.equal(giveUp.input.value, 'walle', 'iPhone: Escape before the words arrive drops them');
  assert.equal(giveUp.log.filter((x) => x === 'search walle').length, 1);
  const tapped = page('app', 'walle', 'walle', { iphone: true });
  tapped.mic(); tapped.mic(); tapped.input.focus(); tapped.inputEvent(); tapped.voice('interstellar');
  assert.equal(tapped.input.value, 'interstellar', 'opening the box without typing still takes the words');
  const phoneEscape = page('app', 'walle', 'walle', { iphone: true });
  phoneEscape.mic(); phoneEscape.escape('Escape'); phoneEscape.voice('interstellar');
  assert.equal(phoneEscape.input.value, 'walle', 'a real cancel still drops the words');

  // X, Enter, a suggestion or opening a title while the mic listens: the mic stops and stays out.
  for (const kind of ['app', 'web']) for (const [act, box] of [['clear', ''], ['enter', 'walle'], ['suggest', 'Dune'], ['open', 'walle']]) {
    const busy = page(kind, 'walle', 'walle');
    busy.mic(); if (kind === 'web' && act === 'open') busy.hears('st');
    busy[act]('Dune');
    assert.equal(busy.listening(), false, `${kind}: ${act}`);
    const log = busy.log.length;
    if (kind === 'app') busy.voice('pirates'); else { busy.hears('pirates', true); busy.recs[0].onend(); }
    assert.equal(busy.input.value, box, `${kind}: ${act}`);
    assert.equal(busy.log.length, log, `${kind}: ${act}: a late answer does nothing`);
  }
  const away = page('web', 'walle', 'walle');
  away.mic(); away.setView('livetv'); away.hears('pirates', true);
  assert.ok(!away.log.some((x) => x.startsWith('submit')), 'no search runs behind another page');

  // The answer of a cancelled native try can still arrive. It must not touch the page.
  for (const [name, stop] of [['second press', (p) => p.mic()], ['Escape', (p) => p.escape('Escape')], ['Search opened again', (p) => p.reset()],
    ['typing, then Search opened again', (p) => { p.type('lost'); p.reset(); }]]) {
    const gone = page('app', 'walle', 'walle');
    gone.mic(); stop(gone);
    const before = gone.input.value;
    gone.voice('pirates');
    assert.equal(gone.input.value, before, name);
    assert.ok(!gone.log.some((x) => x.startsWith('submit')), name);
    gone.mic(); gone.voice('dune');
    assert.equal(gone.input.value, 'dune', `${name}: the next voice search works`);
  }

  const plain = page('app', 'walle', 'walle');
  plain.type('walle 2');
  assert.deepEqual(plain.log, [], 'typing waits for a pause');
  plain.runTimers();
  assert.deepEqual(plain.log, ['search walle 2'], 'and then searches, as before');
  plain.type('');
  assert.deepEqual(plain.log, ['search walle 2', 'wipe']);
});

test('Back from a title opened while a search was loading runs that search instead of staying on Searching', () => {
  const a = ui.indexOf('function restoreDetailFocus(ret) {'), b = ui.indexOf('async function loadDetailTmdbPage(', a);
  assert.ok(a >= 0 && b > a);
  const run = (view, box, rendered) => {
    const log = [];
    const input = { value: '' };
    new Function('S', '$', 'searchRenderedQuery', 'log', 'ret', `
      const focusContent = () => log.push('content'), restoreDetailFocusRoots = () => {}, syncSearchClear = () => {}, clearFocus = () => {};
      const submitSearchAndFocus = () => log.push('submit ' + $('searchInput').value);
      const focusGrid = (i) => log.push('grid ' + i), document = { querySelectorAll: () => [] };
      ${ui.slice(a, b)}
      restoreDetailFocus(ret);`)({ view, gridRoot: {} }, () => input, rendered, log, { view, searchQuery: box, gridIdx: 3 });
    return log;
  };
  assert.deepEqual(run('search', 'dune', ''), ['submit dune']);
  assert.deepEqual(run('search', 'dune', 'alien'), ['submit dune']);
  assert.deepEqual(run('search', 'dune', 'dune'), ['grid 3'], 'finished results keep the card you left');
  assert.deepEqual(run('movies', 'dune', ''), ['grid 3'], 'other pages are untouched');
});
