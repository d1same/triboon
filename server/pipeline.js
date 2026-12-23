'use strict';
// The press-play pipeline: fan-out search → TRaSH-style ranking within the user's cap →
// fetch NZB → mount → bounded health gate (≤500ms soft) → stream URL + ranked alternates.
// Verdicts from every attempt feed the two-tier cache so the next press of Play is smarter.
// Auto-advance: the player calls /api/advance with the session id; we mount the next
// candidate and the client resumes at its last timestamp.

const os = require('os');
const debug = require('./debug');
// System RAM is fixed for the process lifetime — read it ONCE at load, not per Range request. The
// read-ahead window sizing below (_playbackWindowFor) runs on the hot streaming path, and
// os.totalmem() was being re-read on every rebalance. ~20% is the cross-stream buffer budget.
const TOTAL_MEM_MB = Math.floor(os.totalmem() / (1024 * 1024));
const { fanout, fetchUrl, normTitle, stripSubjectWrapper, searchIndexer, dedupe, indexerIsCooling } = require('./newznab');
const { CAP_HIT_COOLDOWN_MS } = require('./nntp');
const { getNzbStore } = require('./nzb-store');
const { getSegmentDisk } = require('./segment-cache');
const { runByteCheck } = require('./byte-check');
const episodeOrder = require('./episode-order');
const { episodeInfo } = require('./nzb');
const { HttpRangeVfs } = require('./http-vfs');
const { checkDebridCachedDetailed, searchTorBox, searchDebridCloud, resolveDebridCandidate, canWarmDebridWithoutCloudClutter } = require('./debrid');
const { searchBuiltInTorrents, hasEnabledBuiltInSource, normalizeBuiltInTorrentConfig } = require('./torrents');

// ---- title verification ----
// Catalog titles carry accents (Shōgun, Amélie, Léon); scene names never do (Shogun, Amelie). The
// old `[a-z0-9]+` tokenizer split "shōgun" into sh + gun, so every plain Shogun.2024.S01E01 release
// was rejected and only the 15 rows that happened to keep the macron survived. Fold both sides.
const DIACRITIC_MAP = new Map([
  ['ß', 'ss'], ['ø', 'o'], ['æ', 'ae'], ['œ', 'oe'], ['ð', 'd'], ['þ', 'th'], ['ł', 'l'], ['đ', 'd'],
  ['ı', 'i'], ['ſ', 's'],
]);
function foldDiacritics(s) {
  const str = String(s || '');
  if (!/[^\x00-\x7f]/.test(str)) return str;
  return str.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[ßøæœðþłđıſ]/gi, (ch) => { const lc = ch.toLowerCase(); const m = DIACRITIC_MAP.get(lc) || ch; return ch === lc ? m : m.toUpperCase(); });
}

// Split a search query into title words + structured parts (year, SxxEyy).
function tokenizeWanted(q, seriesYear) {
  const out = { words: [], year: null, s: null, e: null };
  // Catalog titles spell "&" but scene names spell "and" (Law & Order → Law.and.Order) — the "&"
  // produced NO token, so `law, order` could never consecutively match `law, and, order` and whole
  // franchises were unfindable. Convert to the word; releaseMatches treats "and" as skippable, so
  // releases that DROP it (Law.Order.…) still match too.
  const toks = foldDiacritics(String(q || '')).toLowerCase().replace(/&/g, ' and ').replace(/\bu\.s\b\.?/g, 'us').split(/\s+/).filter(Boolean);
  // The movie query is "title … year", so ONLY the TRAILING year-shaped token is the release year; a
  // year-shaped token earlier in the string is part of the TITLE ("1917", "2012", "2001 A Space Odyssey",
  // "Blade Runner 2049"). Without this, a bare-year title was swallowed as the year → ZERO title words →
  // the anchor + structural-boundary checks were skipped and ANY film within ±1 year matched (a wrong
  // movie would play), while the film's own release was rejected.
  let lastYearIdx = -1;
  for (let i = toks.length - 1; i >= 0; i--) { if (/^(19|20)\d{2}$/.test(toks[i])) { lastYearIdx = i; break; } }
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    const m = /^s(\d{1,2})e(\d{1,3})$/.exec(t);
    if (m) { out.s = +m[1]; out.e = +m[2]; continue; }
    // "Space: 1999" first aired in 1975. A year in a series title is part of
    // the title when the catalog already supplied a different first-air year.
    if (i === lastYearIdx && (!seriesYear || +t === +seriesYear)) { out.year = +t; continue; }
    // Apostrophes vanish in scene names ("Dont") but every OTHER separator becomes a word break —
    // fusing "spider-noir" into "spidernoir" could never match "Spider.Noir.S01E01" (release names
    // normalize all punctuation to spaces), so the title was unfindable.
    for (const w of (t.replace(/['’`]/g, '').match(/[a-z0-9]+/g) || [])) out.words.push(w);
  }
  // Non-Latin titles (CJK, Cyrillic, Persian/Arabic, Korean): when ASCII tokenization yields ZERO
  // words, fall back to Unicode letter/digit tokens so releaseMatches still verifies the title
  // instead of treating an empty words[] as "accept any release".
  if (!out.words.length && /\p{L}/u.test(String(q || ''))) {
    const rawToks = String(q || '').toLowerCase().split(/\s+/).filter(Boolean);
    for (let i = 0; i < rawToks.length; i++) {
      const t = rawToks[i];
      if (/^s(\d{1,2})e(\d{1,3})$/.test(t) || i === lastYearIdx) continue;
      for (const w of (t.replace(/['’`]/g, '').match(/[\p{L}\p{N}]+/gu) || [])) out.words.push(w);
    }
    if (out.words.length) out.unicode = true;
  }
  // A query that is ONLY a year (1917 the movie, 1923 the show) must still ANCHOR on that number.
  // Swallowing it as the year left ZERO title words, so any same-episode release matched — including
  // Yellowstone.S01E01 for a play of 1923. Drop the year filter; the digits ARE the title.
  if (!out.words.length && out.year !== null) { out.words.push(String(out.year)); out.year = null; }
  return out;
}

// Catalog titles use "Franchise: Unique name" or "Brand's Unique name". The unique half is what
// scene names often use (Lioness.S02E01, Fellowship.of.the.Ring.2001). The shared half must NEVER
// be enough on its own — that is how Fellowship used to play Two Towers. Apostrophes inside a word
// (Sorcerer's Stone) are not a brand split. One-word possessives are only brands (Marvel's Daredevil),
// never the first word of the real title (Grey's Anatomy, The Queen's Gambit, It's Always Sunny).
const POSSESSIVE_BRANDS = new Set([
  'marvel', 'dc', 'disney', 'pixar', 'lucasfilm', 'netflix', 'amazon', 'apple',
  'hbo', 'bbc', 'fx', 'amc', 'syfy', 'cbs', 'nbc', 'abc', 'paramount', 'peacock',
  'hulu', 'showtime', 'starz',
]);
const POSSESSIVE_PREFIX_ARTICLES = new Set(['the', 'a', 'an']);

function catalogUniqueRaw(raw) {
  const s = String(raw || '').trim();
  const colon = s.indexOf(':');
  if (colon >= 0) {
    const unique = s.slice(colon + 1).trim();
    if (unique) return unique;
  }
  const poss = /^((?:[A-Za-z0-9]+(?:\s+[A-Za-z0-9]+){0,2}))['’]s\s+(.+)$/i.exec(s);
  if (!poss || !poss[2]) return '';
  const prefixCore = String(poss[1]).toLowerCase().split(/\s+/)
    .filter((w) => w && !POSSESSIVE_PREFIX_ARTICLES.has(w));
  if (prefixCore.length >= 2) return poss[2].trim();
  if (prefixCore.length === 1 && POSSESSIVE_BRANDS.has(prefixCore[0])) return poss[2].trim();
  return '';
}

const GENERIC_ALIAS_HEAD = new Set(['part', 'chapter', 'volume', 'episode', 'season', 'book', 'act']);

function aliasWordsIfSafe(full, unique) {
  const aliasCore = titleCoreWords(unique.words);
  const fullCore = titleCoreWords(full.words);
  if (!aliasCore.length || aliasCore.join(' ') === fullCore.join(' ')) return [];
  const hasEpisode = Number.isInteger(full.s) && Number.isInteger(full.e) && full.e > 0;
  // One leftover word is only safe with a TV episode (Lioness.S02E01). Movies need two+ unique
  // words so "Mission: Impossible" cannot play a film named Impossible, and LOTR cannot collapse
  // to "the ring".
  if (aliasCore.length === 1 && (!hasEpisode || aliasCore[0].length < 6)) return [];
  // "Dune: Part Two" / "John Wick: Chapter 4" unique halves are generic. Keep the full catalog
  // title as the match so Part.Two.2024 cannot play as Dune.
  if (GENERIC_ALIAS_HEAD.has(aliasCore[0]) && aliasCore.length <= 2) return [];
  return unique.words;
}

function episodeOrdinalAlias(unique) {
  const w = unique.words || [];
  if (w[0] === 'episode' && w[1] && /^(?:[ivxlcdm]+|\d{1,2})$/.test(w[1]) && w.length > 3) {
    return { ...unique, words: w.slice(2) };
  }
  return unique;
}

function parseWantedTitle(q, seriesYear) {
  const raw = String(q || '');
  const out = tokenizeWanted(raw, seriesYear);
  out.aliasWords = aliasWordsIfSafe(out, episodeOrdinalAlias(tokenizeWanted(catalogUniqueRaw(raw), seriesYear)));
  out.branded = out.aliasWords.length > 0;
  return out;
}
// The requested episode from a play/prepare request (season+ep), or null for a movie. Threaded into
// mountOpts so a season pack mounts the RIGHT episode file, and into the scoring policy so a pack is
// not size-cap-disqualified for streaming one episode of it.
function wantedEpisodeOf(params) {
  const s = Number(params && params.season), e = Number(params && params.ep);
  // TMDB uses season 0 for specials. It is still an episode selection contract: dropping it here
  // makes a specials pack mount its largest member and lets its prepared mount alias a movie.
  if (!(Number.isInteger(s) && Number.isInteger(e) && s >= 0 && e > 0)) return null;
  // A TMDB two-parter maps to two release numbers (brief 127): epTo is the last one.
  const eTo = Number(params && params.epTo);
  return Number.isInteger(eTo) && eTo > e ? { s, e, eTo } : { s, e };
}

// Only collection-shaped releases need request-scoped negative verdicts. A normal exact
// Show.S02E05 release has no sibling payload to poison, so its missing/blocked verdict remains
// reusable (critical for fast source skipping on the next play).
function isEpisodeCollectionName(name, wantedEpisode) {
  const s = Number(wantedEpisode && wantedEpisode.s);
  const e = Number(wantedEpisode && wantedEpisode.e);
  if (!Number.isInteger(s) || s < 0 || !Number.isInteger(e) || e <= 0) return false;
  const info = episodeInfo(name, s, e);
  return info.pack || (info.matched && info.multiple);
}

// NZB XML and health verdicts are release-wide, but a mounted virtual file is not: one season-pack
// NZB can expose many episodes, and audiobook mode can choose a different payload. Keep live mount
// reuse and in-flight prepare joins scoped to the exact selection contract.
function mountIdentity(candidate, mountOpts = {}) {
  const we = mountOpts && mountOpts.wantedEpisode;
  const s = Number(we && we.s), e = Number(we && we.e);
  const hasEpisode = Number.isInteger(s) && s >= 0 && Number.isInteger(e) && e > 0;
  const eTo = hasEpisode && Number.isInteger(Number(we && we.eTo)) ? Number(we.eTo) : 0;
  const rawIdx = candidate ? candidate.fileIdx : null;
  const fileIdx = rawIdx !== null && rawIdx !== undefined && rawIdx !== '' && typeof rawIdx !== 'boolean'
    && Number.isInteger(Number(rawIdx)) && Number(rawIdx) >= 0 ? Number(rawIdx) : '';
  const fileHint = candidate && candidate.fileHint ? String(candidate.fileHint).trim().toLowerCase() : '';
  // Always scope non-episode Debrid mounts by wantedTitle/wantedYear (even when fileHint or fileIdx
  // is present) so a stale/unmatched hint on a multi-movie pack can never alias Movie A onto Movie B (Issue 01).
  const isDebridMovie = !hasEpisode && candidate && candidate.sourceKind === 'debrid';
  const wantedTitle = isDebridMovie ? String((mountOpts && mountOpts.wantedTitle) || '').trim().toLowerCase() : '';
  const wantedYear = isDebridMovie ? String((mountOpts && mountOpts.wantedYear) || '') : '';
  return JSON.stringify([
    String(candidate && candidate.nzbUrl || ''),
    hasEpisode ? 1 : 0, // keep a movie distinct from S00E00-like/default numeric sentinels
    hasEpisode ? s : 0,
    hasEpisode ? e : 0,
    eTo,
    mountOpts && mountOpts.audiobook ? 1 : 0,
    fileIdx,
    fileHint,
    wantedTitle,
    wantedYear,
  ]);
}
// What may legally follow the title in a scene name: year, SxxEyy/NxMM, resolution, source/
// codec, edition/region words. A PLAIN word right after the matched title means the release's
// real title is LONGER than the wanted one — a different film/show.
const STRUCTURAL_AFTER_TITLE = new RegExp('^(' + [
  '(19|20)\\d{2}', 's\\d{1,2}(e\\d{1,3})*', '\\d{1,2}x\\d{1,3}', // year / SxxEyy / season / 1x01
  '(2160|1080|720|576|480)[pi]', '4k', 'uhd', 'hdr', 'hdr10', 'hdr10plus', '10bit', 'dv', 'dovi', 'sdr',
  'x26[45]', 'h26[45]', 'hevc', 'avc', 'av1', 'xvid', 'divx',
  'amzn', 'nf', 'dsnp', 'atvp', 'hmax', 'pcok', 'pmtp', 'hulu', 'cr',
  'web', 'webrip', 'webdl', 'rip', 'dl', 'bluray', 'blu', 'ray', 'bd', 'bdrip', 'brrip',
  'bdremux', 'remux', 'dvdrip', 'dvd', 'hdtv', 'uhdtv', 'hybrid',
  'complete', 'season', 'extended', 'directors', 'dc', 'ee', 'theatrical', 'unrated', 'uncut',
  'remastered', 'imax', 'proper', 'repack', 'internal', 'limited', 'criterion',
  'anniversary', 'edition', 'cut', 'redux', 'aka', 'intl',
  'us', 'uk', 'au', 'nz', 'ca', 'multi', 'dual', 'dubbed', 'ita', 'eng', 'french', 'truefrench',
  'german', 'italian', 'spanish', 'portuguese', 'persian', 'farsi', 'korean', 'japanese', 'russian',
  'polish', 'turkish', 'arabic', 'hindi', 'dutch', 'swedish', 'danish', 'norwegian', 'finnish',
  'nordic', 'vostfr',
].join('|') + ')$');
// Country/remake tags are a legal title boundary (The.Office.AU is not a longer title), but they
// name a DIFFERENT show unless this catalog title is that country. "The Office" (US, tt0386679)
// must not play The.Office.UK. The British page (origin GB) must not play The.Office.US, and an
// untagged The.Office.S01E01 is the American file when another same-name show exists. A file
// that names this episode (Downsize) or this show's year still counts. "us" stays legal on a
// query that never learned a country, so The.Office.US still matches "The Office".
const COUNTRY_EDITION = new Set(['us', 'au', 'uk', 'nz', 'ca']);
// Words that legitimately follow a film's year before the quality tags (edition / cut / part
// labels). They end the "plain words after the year" count in releaseMatches.
const MOVIE_EDITION_WORDS = new Set([
  'ultimate', 'collectors', 'collector', 'special', 'final', 'open', 'matte', 'fan', 'edit', 'version',
  'remaster', 'restored', 'restoration', 'part', 'one', 'two', 'three', 'chapter', 'volume', 'alternate',
  'alternative', 'ending', 'despecialized', 'despecialised', 'unaltered', 'original', 'trilogy', 'duology',
  'black', 'white', 'silent', 'color', 'colour', 'noir', 'recut', 'reissue', 'rerelease', 'the', 'and', 'of', 'a',
  'director', 'directors', 'producers', 'international', 'japanese', 'korean', 'hindi', 'tamil', 'telugu',
  'dubbed', 'subbed', 'dual', 'multi', 'true', 'hybrid', 'repack', 'proper', 'internal', 'real', 'retail',
]);
const TITLE_WORD_EQUIV = new Map([
  ['sorcerers', 'philosophers'],
  ['philosophers', 'sorcerers'],
]);
// "and" rides along: parseWantedTitle turns "&" into "and", and release names spell it either way
// ("Law.and.Order" / "Law.Order") — skippable keeps both findable without loosening the anchored/
// consecutive/structural-boundary rules that guard against wrong titles.
const OPTIONAL_TITLE_ARTICLES = new Set(['the', 'a', 'an', 'and']);
// "Part One" / "Part 1" / "Part I" are the same title word (Wicked.Part.I, Dune.Part.1 for the
// TMDB alias "Dune: Part One"). Both sides canonicalize, so I.Robot ↔ 1.Robot is symmetric too.
const NUMERAL_WORDS = new Map([
  ['one', '1'], ['two', '2'], ['three', '3'], ['four', '4'], ['five', '5'], ['six', '6'], ['seven', '7'],
  ['eight', '8'], ['nine', '9'], ['ten', '10'],
  ['i', '1'], ['ii', '2'], ['iii', '3'], ['iv', '4'], ['v', '5'], ['vi', '6'], ['vii', '7'], ['viii', '8'], ['ix', '9'], ['x', '10'],
]);
const canonNumeral = (w) => NUMERAL_WORDS.get(w) || w;
function titleWordMatches(wantedWord, releaseWord) {
  return wantedWord === releaseWord || TITLE_WORD_EQUIV.get(wantedWord) === releaseWord
    || canonNumeral(wantedWord) === canonNumeral(releaseWord);
}

function titleCoreWords(words) {
  return (words || []).filter((w) => !OPTIONAL_TITLE_ARTICLES.has(w));
}

// Extra indexer query for the unique catalog half ("Lioness S02E01", "fellowship of the ring 2001").
function shortTitleQuery(paramsQ, wanted) {
  const alias = (wanted && wanted.aliasWords) || [];
  if (!alias.length) return '';
  if (titleCoreWords(alias).length >= titleCoreWords(wanted.words).length) return '';
  const tokens = String(paramsQ || '').split(/\s+/).filter(Boolean);
  const tail = tokens.filter((w) => /^(S\d{1,2}E\d{1,3}|s\d{1,2}e\d{1,3}|(19|20)\d{2})$/.test(w));
  const head = alias.slice();
  while (head.length && OPTIONAL_TITLE_ARTICLES.has(head[0])) head.shift();
  const q = [...head, ...tail].join(' ').trim();
  const current = String(paramsQ || '').trim();
  return q && q.toLowerCase() !== current.toLowerCase() ? q : '';
}

// Use the same number on the wire and in the verifier, including fallback searches.
// The structured selection may have changed seasons or been translated to air order.
function episodeQueryFor(params) {
  const q = String(params.q || '').trim();
  const we = wantedEpisodeOf(params);
  if (!we || params.season == null || params.season === '') return q;
  const se = `S${String(we.s).padStart(2, '0')}E${String(we.e).padStart(2, '0')}`;
  const token = /\b(?:S\d{1,2}[ ._-]*E\d{1,3}(?:\s*-?\s*E\d{1,3})*|\d{1,2}x\d{1,3})\b/i;
  return token.test(q) ? q.replace(token, se) : `${q} ${se}`.trim();
}
function sanitizeIndexerQuery(q) {
  return foldDiacritics(String(q || '')).replace(/['’`]/g, '').replace(/[:&,!?./\\()\[\]\-_;]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function queryTailTokens(paramsQ) {
  return String(paramsQ || '').split(/\s+/).filter((w) => /^(S\d{1,2}E\d{1,3}|s\d{1,2}e\d{1,3}|(19|20)\d{2})$/.test(w));
}

// Extra indexer queries from TMDB original/aka names. SEARCH only — verify still uses the
// catalog wanted title, so "The Mutiny" cannot play Mutiny on the Bounty.
function aliasSearchQueries(paramsQ, aliases, wanted) {
  const current = sanitizeIndexerQuery(paramsQ);
  const currentLc = current.toLowerCase();
  const tail = queryTailTokens(current);
  const seen = new Set([currentLc]);
  const short = shortTitleQuery(current, wanted);
  if (short) seen.add(short.toLowerCase());
  const out = [];
  for (const raw of aliases || []) {
    const head = sanitizeIndexerQuery(raw);
    if (!head) continue;
    const hasTail = tail.some((t) => new RegExp(`\\b${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(head));
    const q = (hasTail ? head : [...head.split(/\s+/).filter(Boolean), ...tail].join(' ')).trim();
    const lc = q.toLowerCase();
    if (!q || seen.has(lc)) continue;
    seen.add(lc);
    out.push(q);
    if (out.length >= 2) break;
  }
  return out;
}

// "Mutiny 2026" often indexes as "Mutiny". Keep the year on the verifier, not the query.
function yearlessSearchQuery(paramsQ, wanted) {
  if (!wanted || !wanted.year) return '';
  const current = String(paramsQ || '').trim();
  // Drop only the wanted YEAR (its last occurrence), never a number that is part of the title:
  // "Blade Runner 2049 2017" -> "Blade Runner 2049", "1917 2019" -> "1917".
  const y = String(wanted.year);
  const last = current.toLowerCase().lastIndexOf(y);
  const atBoundary = last >= 0 && !/\w/.test(current[last - 1] || ' ') && !/\w/.test(current[last + y.length] || ' ');
  const stripped = atBoundary ? current.slice(0, last) + ' ' + current.slice(last + y.length) : current;
  const next = stripped.replace(/\s+/g, ' ').trim();
  return next && next.toLowerCase() !== current.toLowerCase() ? next : '';
}

// Tight resolution query. Movies use the yearless title ("Mutiny 1080p").
// Episodes keep SxxExx ("Dickensian S01E01 1080p") so TV is not stuck on one HDTV row.
function qualitySearchQuery(paramsQ, wanted, token) {
  const t = String(token || '').trim();
  if (!t) return '';
  const yearless = yearlessSearchQuery(paramsQ, wanted);
  const episodeQ = wanted && wanted.s != null ? String(paramsQ || '').trim() : '';
  const base = yearless || episodeQ;
  if (!base) return '';
  const safe = t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (new RegExp(`\\b${safe}\\b`, 'i').test(base)) return '';
  return `${base} ${t}`;
}

// "Dickensian S01E01" often indexes as a season pack ("Dickensian S01"). Search the pack;
// releaseQualifies still requires that pack to cover this episode.
function seasonPackSearchQuery(paramsQ, wanted) {
  if (!wanted || wanted.s == null) return '';
  const current = String(paramsQ || '').trim();
  const next = current
    .replace(/\bS(\d{1,2})E\d{1,3}\b/gi, (_, s) => `S${String(s).padStart(2, '0')}`)
    .replace(/\s+/g, ' ')
    .trim();
  if (!next || next.toLowerCase() === current.toLowerCase()) return '';
  if (!new RegExp(`\\bS0?${wanted.s}\\b`, 'i').test(next)) return '';
  return next;
}

// Extra indexer queries that run WITH the titled search, not only when it is empty.
// Recency page-1 plus remux/BluRay/size-desc finds older proper files the ID search buried.
function widenSearchQueries(paramsQ, wanted, { wantUhd, aliases } = {}) {
  const currentLc = String(paramsQ || '').trim().toLowerCase();
  const out = [];
  const seen = new Set(currentLc ? [currentLc] : []);
  const add = (q) => {
    const s = String(q || '').trim();
    if (!s) return;
    const lc = s.toLowerCase();
    if (seen.has(lc)) return;
    seen.add(lc);
    out.push(s);
  };
  if (wantUhd && paramsQ && !/\b(2160p|4k|uhd)\b/i.test(paramsQ)) add(`${paramsQ} 2160p`);
  const yearless = yearlessSearchQuery(paramsQ, wanted);
  add(yearless);
  add(qualitySearchQuery(paramsQ, wanted, wantUhd ? '2160p' : '1080p'));
  add(seasonPackSearchQuery(paramsQ, wanted));
  // Movies use the yearless title; episodes keep SxxExx so older remux/BluRay rows still surface.
  const remuxBase = yearless || (wanted && wanted.s != null ? String(paramsQ || '').trim() : '');
  if (remuxBase) {
    add(`${remuxBase} remux`);
    add(`${remuxBase} bluray`);
  }
  for (const q of aliasSearchQueries(paramsQ, aliases, wanted)) add(q);
  add(countrySearchQuery(paramsQ, wanted));
  return out;
}
// The British Office's indexer query is "The Office", which fills the drawer with the
// American show. Ask once for the country tag ("The Office UK S01E01") so those rows
// come back. The US page does not need this: its files are the untagged ones.
function countrySearchQuery(paramsQ, wanted) {
  const country = sceneCountry(wanted && wanted.country);
  if (!country || country === 'us' || country === 'other') return '';
  const current = String(paramsQ || '').trim();
  if (!current || new RegExp(`\\b${country}\\b`, 'i').test(current)) return '';
  const label = country.toUpperCase();
  const se = /\bS\d{1,2}E\d{1,3}\b/i.exec(current);
  if (se) return `${current.slice(0, se.index)}${label} ${se[0]}${current.slice(se.index + se[0].length)}`.replace(/\s+/g, ' ').trim();
  return `${current} ${label}`;
}

// Same extras as widenSearchQueries, plus a size-desc pass on the yearless/episode title.
// Recency page-1 is today's small WEB. Size-desc + remux first is how older proper files appear.
function widenSearchJobs(paramsQ, wanted, opts = {}) {
  const qs = widenSearchQueries(paramsQ, wanted, opts);
  const yearless = yearlessSearchQuery(paramsQ, wanted);
  const remuxBase = yearless || (wanted && wanted.s != null ? String(paramsQ || '').trim() : '');
  const remuxQ = remuxBase ? `${remuxBase} remux` : '';
  const minsize = wanted && wanted.s != null ? 300e6 : 1500e6;
  const jobs = [];
  const seen = new Set();
  const add = (job) => {
    const q = String(job && job.q || '').trim();
    if (!q) return;
    const key = `${q.toLowerCase()}|${job.sort || ''}|${job.order || ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    jobs.push({ ...job, q });
  };
  if (remuxQ) add({ q: remuxQ, minsize });
  // Some indexers still 201 on sort=size. Keep the pass; do not surface those errors.
  if (remuxBase) add({ q: remuxBase, sort: 'size', order: 'desc', minsize, silentErrors: true });
  for (const q of qs) add({ q });
  return jobs;
}

function mergeQualifiedResults(results, extraResults, qualifies) {
  const verified = (extraResults || []).filter(qualifies);
  if (!verified.length) return results;
  const seen = new Set(results.map((r) => r.nzbUrl || r.guid || r.name));
  const byHash = new Map();
  for (const r of results) {
    if (r && r.sourceKind === 'debrid' && r.infoHash) {
      byHash.set(String(r.infoHash).toLowerCase(), r);
    }
  }
  for (const r of verified) {
    if (r && r.sourceKind === 'debrid' && r.infoHash) {
      const h = String(r.infoHash).toLowerCase();
      const prev = byHash.get(h);
      if (prev) {
        const srcs = new Set([
          ...(Array.isArray(prev.sources) ? prev.sources : [prev.builtInSource || prev.indexer || 'debrid']),
          ...(Array.isArray(r.sources) ? r.sources : [r.builtInSource || r.indexer || 'debrid']),
        ].filter(Boolean));
        prev.sources = [...srcs];
        prev.sourceCount = Math.max(Number(prev.sourceCount) || 1, Number(r.sourceCount) || 1, srcs.size);
        prev.seeders = Math.max(Number(prev.seeders) || 0, Number(r.seeders) || 0);
        prev.sizeBytes = Math.max(Number(prev.sizeBytes) || 0, Number(r.sizeBytes) || 0);
        if (r.cached) prev.cached = true;
        if (r.fromMemory) prev.fromMemory = true;
        if (r.fromCloud) prev.fromCloud = true;
        if (r.rememberedPack) prev.rememberedPack = true;
        if (r.rememberedProvider && !prev.rememberedProvider) prev.rememberedProvider = r.rememberedProvider;
        if (r.debridHint && !prev.debridHint) prev.debridHint = r.debridHint;
        if (r.fileHint && !prev.fileHint) prev.fileHint = r.fileHint;
        if (Number.isInteger(r.fileIdx) && !Number.isInteger(prev.fileIdx)) prev.fileIdx = r.fileIdx;
        if (r._cachedOn instanceof Set) {
          if (!(prev._cachedOn instanceof Set)) prev._cachedOn = new Set();
          for (const pt of r._cachedOn) prev._cachedOn.add(pt);
        }
        continue;
      }
      byHash.set(h, r);
    }
    const k = r.nzbUrl || r.guid || r.name;
    if (!seen.has(k)) { seen.add(k); results.push(r); }
  }
  return results;
}

function articleIsBlocked(blockedArticles, word) {
  if (!blockedArticles || !word) return false;
  return typeof blockedArticles.has === 'function' ? blockedArticles.has(word) : blockedArticles.includes(word);
}
function titleWordsMatchFromStart(toks, words, { allowLeadingArticle = true, blockedArticles = null } = {}) {
  let ti = 0;
  // Scene names keep a leading "The" the catalog dropped ("The.Mutiny.2026" for Mutiny 2026).
  // MOVIES only: for an episode request the same tolerance made "The.Dark.S01E01" (a different
  // show) match "Dark", and TMDB's original-title alias already covers a real dropped article.
  // A blocked article is a DIFFERENT work (Runner vs The Runner, both 2026). Do not skip it.
  while (allowLeadingArticle && ti < toks.length && OPTIONAL_TITLE_ARTICLES.has(toks[ti])
    && !articleIsBlocked(blockedArticles, toks[ti])
    && words[0] && !titleWordMatches(words[0], toks[ti])) {
    ti++;
  }
  for (let wi = 0; wi < words.length; wi++) {
    const w = words[wi];
    const t = toks[ti];
    if (t === undefined) {
      if (OPTIONAL_TITLE_ARTICLES.has(w) && !articleIsBlocked(blockedArticles, w)) continue;
      return -1;
    }
    if (titleWordMatches(w, t)) { ti++; continue; }
    const nextWanted = words[wi + 1];
    if (OPTIONAL_TITLE_ARTICLES.has(w) && !articleIsBlocked(blockedArticles, w)
      && nextWanted && titleWordMatches(nextWanted, t)) continue;
    return -1;
  }
  return ti;
}
// "Runner" and "The Runner" are different films when both exist. Returns the article words
// that separate the two titles, or [] when one title has extra words (Blade Runner, Batman Begins).
function titleTokensKeepArticles(s) {
  return foldDiacritics(String(s || '')).toLowerCase().replace(/['’`]/g, '').replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
}
function articleSiblingTokens(catalogTitle, otherTitle) {
  const a = titleTokensKeepArticles(catalogTitle);
  const b = titleTokensKeepArticles(otherTitle);
  if (!a.length || !b.length) return [];
  const aHas = OPTIONAL_TITLE_ARTICLES.has(a[0]) && a[0] !== 'and';
  const bHas = OPTIONAL_TITLE_ARTICLES.has(b[0]) && b[0] !== 'and';
  const aCore = (aHas ? a.slice(1) : a).join(' ');
  const bCore = (bHas ? b.slice(1) : b).join(' ');
  if (!aCore || aCore !== bCore) return [];
  if (aHas && bHas && a[0] === b[0]) return [];
  if (!aHas && !bHas) return [];
  if (aHas && bHas) return [a[0], b[0]];
  return [aHas ? a[0] : b[0]];
}
function articleFlipQuery(title) {
  const words = titleTokensKeepArticles(title);
  if (!words.length) return '';
  if (OPTIONAL_TITLE_ARTICLES.has(words[0]) && words[0] !== 'and') return words.slice(1).join(' ');
  return 'the ' + words.join(' ');
}
function collectArticleSiblings(catalogTitle, catalogYear, rows, selfId, fields = {}) {
  const year = Number(catalogYear);
  if (!catalogTitle || !Number.isInteger(year)) return [];
  const dateKey = fields.dateKey || 'release_date';
  const titleKey = fields.titleKey || 'title';
  const originalKey = fields.originalKey || '';
  const out = [];
  for (const r of rows || []) {
    if (!r || Number(r.id) === Number(selfId)) continue;
    const y = parseInt(String(r[dateKey] || '').slice(0, 4), 10);
    if (!Number.isInteger(y) || Math.abs(y - year) > 1) continue;
    const names = [r[titleKey]];
    if (originalKey && r[originalKey]) names.push(r[originalKey]);
    for (const name of names) {
      for (const art of articleSiblingTokens(catalogTitle, name)) {
        if (art && !out.includes(art)) out.push(art);
      }
    }
  }
  return out;
}

// Does this release NAME actually carry the wanted title, episode, and a compatible year?
// Three rules learned from "From S01E01" playing Stranger Things and long franchise titles:
//  1. ANCHORED — the title starts at the FIRST token (scene convention: Title.Year/SxxEyy.tags).
//     "contains the words somewhere" let one-word titles ("From", "It", "Angel") match
//     mid-name junk: Stranger.Things.Tales.FROM.85, Colin.FROM.Accounts, Up.FROM.the.Grave.
//  2. CONSECUTIVE — title words must match in order. The only soft spots are harmless
//     missing articles in release names and explicit known aliases (Sorcerers/Philosophers).
//     Arbitrary gaps made LOTR-style franchise titles match the wrong movie.
//  3. STRUCTURAL BOUNDARY — the token after the title must be a year/SxxEyy/quality tag,
//     never a plain word (From.DUSK.Till.Dawn for "From"; Walking.Dead.DARYL.DIXON for
//     "The Walking Dead" — the spin-off/longer-title trap).
//  4. UNIQUE CATALOG HALF — "Franchise: Unique name" may also match a release that STARTS with
//     the unique name (Lioness.S02E01, Fellowship.of.the.Ring.2001). The shared franchise half is
//     never enough on its own, so Two Towers cannot play for Fellowship and Dragon cannot play
//     for House of the Dragon.
// A release can carry the right SxxExx and still be a different episode. The Office season 4
// file "S04E03 Dunder Mifflin Infinity Part 1" is not Launch Party. Subtitles then follow the
// catalog number and the words are the wrong story. A name with no episode title still plays.
// A one-word title shorter than 7 letters ("Money", "The List") is too common to trust.
function episodeTitlePhrase(title) {
  const words = foldDiacritics(String(title || '')).toLowerCase()
    .replace(/['’`]/g, '').replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/)
    .filter((w) => w && !OPTIONAL_TITLE_ARTICLES.has(w) && !/^(?:part|pt)$/.test(w) && !/^\d{1,2}$/.test(w));
  if (words.length >= 2 && words.every((w) => w.length >= 3)) return words;
  if (words.length === 1 && words[0].length >= 7) return words;
  return null;
}
function sceneCountry(tag) {
  const t = String(tag || '').toLowerCase();
  if (t === 'gb') return 'uk';
  if (t === 'other') return 'other';
  return COUNTRY_EDITION.has(t) ? t : '';
}
// The token after the title is a country edition (The.Office.UK / The.Office.US). It matches
// this show when the catalog country is that edition, or when the query itself said "UK".
// With no catalog country, "us" still matches: scene names tag the American remake and leave
// the famous one bare.
function countryTagMatches(tag, wanted, words) {
  const scene = sceneCountry(tag);
  if (!scene) return false;
  const want = sceneCountry(wanted && wanted.country);
  // India, Germany, and the rest have no scene tag. US/UK/AU on the name is the other show.
  if (want === 'other') return false;
  if (want) return scene === want;
  if (scene === 'us') return true;
  return (words || []).includes(scene);
}
// An untagged name (The.Office.S01E01, no US/UK) is the dominant show. On the other country's
// page it is the wrong show, unless it names this episode, this show's year, is verified by an
// exact indexer catalog ID, or catalog facts confirmed there is no dominant sibling show.
function untaggedEditionOk(norm, wanted, opts = {}) {
  if (opts && opts.idVerified) return true;
  const want = sceneCountry(wanted && wanted.country);
  if (!want || want === 'us') return true;
  if (wanted.s == null) return true;
  if (wanted.hasDominantSibling === false) return true;
  const siblings = wanted.otherYears && wanted.otherYears.length;
  if (!siblings) return true;
  const mine = episodeTitlePhrase(wanted.episodeTitle);
  if (mine && norm.includes(` ${mine.join(' ')} `)) return true;
  if (wanted.year) {
    const years = [...norm.matchAll(/\b(?:19|20)\d{2}\b/g)].map((m) => +m[0]);
    if (years.includes(wanted.year)) return true;
  }
  return false;
}
function episodeTitleConflicts(norm, wanted, rawName) {
  const others = Array.isArray(wanted && wanted.otherEpisodeTitles) ? wanted.otherEpisodeTitles : [];
  if (!others.length) return false;
  // The words right after SxxEyy are the release's own episode title (brief 127). There even a short
  // one-word title counts: "S06E15.Sabre" is TMDB's "Sabre", not "The Manager and the Salesman".
  if (rawName) {
    // Explicit single-part mismatch: TMDB wants "Lecture Circuit (2)" (Part 2), release names "Part 1".
    const wantPart = episodeOrder.partNumber(wanted.episodeTitle);
    const gotPart = episodeOrder.releasePartNumber(rawName);
    if (wantPart >= 1 && gotPart >= 1 && wantPart !== gotPart) return true;
    const pos = episodeOrder.positionalTitle(rawName);
    if (pos.length) {
      if (wanted.episodeTitle && episodeOrder.titleNames(pos, wanted.episodeTitle)) return false;
      if (others.some((title) => episodeOrder.titleNames(pos, title))) return true;
    }
  }
  const mine = episodeTitlePhrase(wanted.episodeTitle);
  if (mine && norm.includes(` ${mine.join(' ')} `)) return false;
  return others.some((title) => {
    const phrase = episodeTitlePhrase(title);
    return !!(phrase && norm.includes(` ${phrase.join(' ')} `));
  });
}
function releaseMatches(name, wanted, opts = {}) {
  // Indexer rows are already unwrapped by newznab.parseNewznabRss; strip again here so cached
  // rows, tests, and direct callers with raw subjects get the same anchored check.
  // "U.S." spells as one token like the catalog's "US" (The.Office.U.S.S01E01, Shameless.U.S.),
  // and accents fold the same way the wanted title does (Shōgun → Shogun).
  const unwrapped = stripSubjectWrapper(name);
  const norm = wanted && wanted.unicode
    ? (' ' + unwrapped.toLowerCase().replace(/['’`]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ') + ' ')
    : (' ' + foldDiacritics(unwrapped).toLowerCase()
      .replace(/\bu\.s\b/g, 'us').replace(/\bu\.k\b/g, 'uk')
      .replace(/['’`]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ') + ' ');
  const toks = norm.trim().split(' ');
  let yearText = norm;
  if (wanted.words.length) {
    const variants = [wanted.words];
    if (wanted.aliasWords && wanted.aliasWords.length) variants.push(wanted.aliasWords);
    // TMDB original/aka of THIS title (Special Ops Lioness for catalog Lioness). Not a
    // free "contains the word" match — the release must still start with that aka.
    if (wanted.akaWords && wanted.akaWords.length) {
      for (const words of wanted.akaWords) {
        if (words && words.length) variants.push(words);
      }
    }
    let matched = false;
    let sawCountry = false;
    const matchOpts = { allowLeadingArticle: wanted.s === null, blockedArticles: wanted.blockedArticles };
    for (const words of variants) {
      const ti = titleWordsMatchFromStart(toks, words, matchOpts);
      if (ti < 0) continue;
      // An explicit edition still disambiguates when the release puts its year first.
      const after = wanted.s !== null && /^(?:19|20)\d{2}$/.test(toks[ti]) && sceneCountry(toks[ti + 1])
        ? toks[ti + 1] : toks[ti];
      if (after !== undefined && (COUNTRY_EDITION.has(after) || after === 'gb')) {
        if (!countryTagMatches(after, wanted, words)) continue;
        sawCountry = true;
      } else if (after !== undefined && !STRUCTURAL_AFTER_TITLE.test(after)) continue;
      if (wanted.s !== null && wanted.year && words.some((w) => /^(?:19|20)\d{2}$/.test(w))) {
        yearText = toks.slice(ti).join(' ');
      }
      matched = true;
      break;
    }
    if (!matched) return false;
    if (!sawCountry && !untaggedEditionOk(norm, wanted, opts)) return false;
  }
  if (wanted.s !== null) {
    // Only a matching episode/list/range or a whole season can supply this file.
    const info = episodeInfo(unwrapped, wanted.s, wanted.e);
    if (!info.matched && !info.pack) return false;
  }
  if (wanted.year) {
    const years = [...yearText.matchAll(/\b(19|20)\d{2}\b/g)].map((m) => +m[0]);
    if (years.length) {
      if (wanted.s !== null) {
        // Episode air year AFTER SxxExx (The.Simpsons.S35E05.2024) must not reject a
        // long-running show whose catalog year is first-air (1989). Only a remake-style
        // year BETWEEN title and episode (The.Office.2024.S01E01) is a hard reject —
        // and only on early seasons, where that year is the remake, not the air year.
        const split = yearText.split(/\b(?:s\d{1,2}\s?e\d{1,3}|\d{1,2}x\d{1,3})\b/);
        const beforeEp = String(split[0] || '');
        const remakeYears = [...beforeEp.matchAll(/\b(19|20)\d{2}\b/g)].map((m) => +m[0]);
        // Another SHOW with this exact name started at that neighbouring year (Utopia AU 2014 next
        // to Utopia UK 2013): the ±1 slack below must not hand the other show's episodes over.
        if (remakeYears.length && wanted.otherYears && wanted.otherYears.length
            && !remakeYears.includes(wanted.year) && remakeYears.some((y) => wanted.otherYears.includes(y))) {
          return false;
        }
        if (remakeYears.length && !remakeYears.some((y) => Math.abs(y - wanted.year) <= 1)) {
          // A season's own air year (The.Last.of.Us.2025.S02E01 for the 2023 show, or modern
          // multi-year streaming hiatuses) is fine when it fits the season number; S01 remakes stay blocked.
          const looksLikeAirYear = wanted.s >= 2
            && remakeYears.every((y) => y >= wanted.year && y <= wanted.year + 3 * wanted.s + 2);
          if (!looksLikeAirYear) return false;
        }
        // Air year AFTER the episode must be plausible for that season. Doctor.Who.S01E01.2024 is
        // the 2023 revival, not season 1 of the 2005 show (which aired 2005): a first season airs in
        // the first-air year (+1 for a split run), and no season airs before the show began.
        const afterYears = [...String(split.slice(1).join(' ') || '').matchAll(/\b(19|20)\d{2}\b/g)].map((m) => +m[0]);
        if (afterYears.length) {
          if (wanted.s === 1 && afterYears.some((y) => y > wanted.year + 1)) return false;
          if (afterYears.some((y) => y < wanted.year - 1)) return false;
        }
      } else if (!years.some((y) => Math.abs(y - wanted.year) <= 1)) {
        return false;
      } else if (wanted.otherYears && wanted.otherYears.length) {
        // Another film with this exact title exists at a neighbouring year (Nosferatu 2023 vs
        // 2024, Odyssey 2025 vs The Odyssey 2026). The ±1 drift tolerance must not pick it.
        if (!years.includes(wanted.year) && years.some((y) => wanted.otherYears.includes(y))) return false;
      }
    } else if (wanted.s === null && wanted.otherYears && wanted.otherYears.length) {
      // Several films share this title (Nosferatu 1922/1979/2024): a year-less release name
      // (Nosferatu.1080p.BluRay.REMUX) cannot be told apart, so it is not proof of THIS film.
      return false;
    }
    // Title.Year.<many plain words> is a broadcast named by year, not a film: 55 rows of
    // F1.2026.Grosser.Preis.von.Spanien.Vorberichte.Rennen… sat in the F1 (2025) drawer. Editions
    // stay: Alien.1979.Directors.Cut, Star.Wars.1977.Despecialized.Edition, Dune.2021.Part.One.
    if (wanted.s === null && years.length) {
      const yi = toks.findIndex((t) => /^(19|20)\d{2}$/.test(t) && Math.abs(+t - wanted.year) <= 1);
      if (yi >= 0) {
        let plain = 0;
        for (let i = yi + 1; i < toks.length; i++) {
          const t = toks[i];
          if (STRUCTURAL_AFTER_TITLE.test(t) || MOVIE_EDITION_WORDS.has(t)) break;
          if (/^[a-z]{3,}$/.test(t)) plain++;
          if (plain >= 4) return false;
        }
      }
    }
  }
  // A movie query (year, no episode) must not play a TV series with the same short name.
  // The.Batman.S01E01 has no year token, so the ±1 year check would let it through for The Batman 2022.
  // `wanted.movie` is the catalog saying "this is a film" (mediaType=movie) — a year-less
  // Sources/Play from a restored page still rejects Mayday.S26E10 for the 2026 film Mayday.
  // Season PACKS too: Mayday.S11.1080p.AMZN.WEB-DL (no episode token) sat in the film's Sources.
  if ((wanted.year || wanted.movie) && wanted.s === null
      && /(?:^|[^a-z0-9])(?:s\d{1,2}(?:[ ._-]?e\d{1,3})?|\d{1,2}x\d{1,3}|season[ ._-]?\d{1,2}|complete[ ._-]series)(?=$|[^a-z0-9])/i.test(String(name || ''))) {
    return false;
  }
  // Scene MUSIC rows ("Mayday 2026-Klaudia Gawlas Live-STREAM-04-30-2026-CiN INT") carry a dashed
  // US date and no video token at all. They passed the title + year checks and listed a 246 MB
  // MP3 in a film's Sources. Video releases never spell a date MM-DD-YYYY (dailies use YYYY.MM.DD).
  if (/\b(?:0?[1-9]|1[0-2])-(?:0?[1-9]|[12]\d|3[01])-(?:19|20)\d{2}\b/.test(String(name || ''))
      && !/\b(?:2160p|1080p|720p|576p|480p|4k|uhd|x26[45]|h\.?26[45]|hevc|avc|av1|xvid|web-?dl|webrip|web|bluray|blu-ray|bdrip|brrip|remux|hdtv|dvdrip|mkv|mp4)\b/i.test(String(name || ''))) {
    return false;
  }
  if (wanted.s !== null && episodeTitleConflicts(norm, wanted, name)) return false;
  return true;
}

// Catalog identity lock for remakes / same-name titles. Indexers often return The Office 2024
// next to The Office 2005. If the NZB is tagged with a DIFFERENT IMDb or TVDB id than the
// catalog title, it is the other work — reject even when the filename has no year.
// Untagged NZBs still go through releaseMatches (name + year + country).
function normImdb(id) {
  const digits = String(id || '').trim().toLowerCase().replace(/^tt/, '').replace(/\D/g, '');
  if (!digits) return '';
  const n = parseInt(digits, 10);
  return Number.isInteger(n) && n > 0 ? String(n) : '';
}
function normCatalogId(id) {
  const n = parseInt(String(id || '').trim(), 10);
  return Number.isInteger(n) && n > 0 ? String(n) : '';
}
function catalogIdentityMatches(result, params) {
  const wantImdb = normImdb(params && params.imdbid);
  const gotImdb = normImdb(result && (result.imdb || result.imdbid));
  if (wantImdb && gotImdb && wantImdb !== gotImdb) return false;
  const wantTvdb = normCatalogId(params && params.tvdbid);
  const gotTvdb = normCatalogId(result && result.tvdbid);
  if (wantTvdb && gotTvdb && wantTvdb !== gotTvdb) return false;
  return true;
}
// Brief 127: which TMDB episodes the results for the searched release number name by title.
// Counts only names that carry exactly this one episode number (not packs or ranges).
function tallyNamedEpisodes(list, wanted, params, into) {
  const seasonEpisodes = wanted && wanted.seasonEpisodes;
  const s = Number(params && params.season), e = Number(params && params.ep);
  if (!Array.isArray(seasonEpisodes) || !seasonEpisodes.length || !Number.isInteger(s) || !Number.isInteger(e)) return into;
  const plain = { ...wanted, episodeTitle: '', otherEpisodeTitles: [] };
  for (const r of list || []) {
    const name = r && r.name;
    const info = episodeInfo(name, s, e);
    if (!info.matched || info.multiple || !releaseQualifies(r, plain, params)) continue;
    const pos = episodeOrder.positionalTitle(name);
    if (!pos.length) continue;
    const relPart = typeof episodeOrder.releasePartNumber === 'function' ? episodeOrder.releasePartNumber(name) : null;
    for (const row of seasonEpisodes) {
      if (!row || !row.name || !episodeOrder.titleNames(pos, row.name)) continue;
      if (relPart != null && typeof episodeOrder.partNumber === 'function') {
        const rowPart = episodeOrder.partNumber(row.name);
        if (rowPart != null && rowPart !== relPart) continue;
      }
      into[row.n] = (into[row.n] || 0) + 1;
    }
  }
  return into;
}
// The names say this release number is a different TMDB episode: { named, delta, strong } or null.
// Null when the chosen episode is confirmed and not overwhelmingly outnumbered by another episode
// (e.g. 1 lone TMDB-numbered BluRay rip next to 28 scene/TVDB rips naming the previous episode),
// or when nothing is named.
function episodeNumberEvidence(named, tmdbE) {
  if (!named) return null;
  const ownCount = Number(named[tmdbE]) || 0;
  const rows = Object.entries(named)
    .map(([n, c]) => ({ n: Number(n), c: Number(c) || 0 }))
    .filter((x) => x.n !== tmdbE && x.c > 0);
  if (!rows.length) return null;
  rows.sort((a, b) => b.c - a.c);
  const top = rows[0];
  if (ownCount > 0 && top.c < Math.max(4, ownCount * 4)) return null;
  const delta = tmdbE - top.n;
  if (!delta || Math.abs(delta) > 3) return null;
  return { named: top.n, delta, strong: top.c >= 2, ownCount };
}

function releaseQualifies(result, wanted, params) {
  if (!catalogIdentityMatches(result, params)) return false;
  const wantImdb = normImdb(params && params.imdbid);
  const gotImdb = normImdb(result && (result.imdb || result.imdbid));
  const wantTvdb = normCatalogId(params && params.tvdbid);
  const gotTvdb = normCatalogId(result && result.tvdbid);
  const idVerified = !!((wantImdb && gotImdb && wantImdb === gotImdb) || (wantTvdb && gotTvdb && wantTvdb === gotTvdb));
  return releaseMatches(result && result.name, wanted, { idVerified });
}
const { rankReleases, parseRelease, rankAudiobooks, scoreAudiobook, parseAudiobook, unstreamableContainer, isCamCandidate, notTheMovie, camScoringEnabled } = require('./scoring');
const { mountNzb, orderVolumes } = require('./archive');

// ---- audiobook title verification ----
// Book releases don't follow the scene "Title.Year.Quality" convention: they're free-form
// ("Author - Title (Year) [M4B]", "Title - Author Unabridged 64kbps"), title and author can appear
// in either order, and there's no SxxEyy/resolution boundary to anchor on. So the video verifier
// (releaseMatches) rejects them all. Instead: require the wanted TITLE words to appear IN ORDER (as a
// subsequence, tolerant of gaps and dropped articles) AND the author surname to be present — the two
// together are a strong "this is the right book" signal without the scene-name assumptions.
const BOOK_STOP = new Set(['the', 'a', 'an', 'of', 'and', 'or', 'to', 'in']);
const AUTHOR_SUFFIX = new Set(['jr', 'sr', 'ii', 'iii', 'iv', 'phd', 'md', 'esq']);
function bookTokens(s) {
  return foldDiacritics(String(s || '')).toLowerCase().replace(/['’`]/g, '').split(/[^a-z0-9]+/).filter(Boolean);
}
function parseWantedBook(title, author) {
  const rawTitle = String(title || '').trim();
  const titleWords = bookTokens(rawTitle).filter((w) => !BOOK_STOP.has(w));
  const authorWords = bookTokens(author).filter((w) => w.length > 2 && !BOOK_STOP.has(w));
  const nonSuffix = authorWords.filter((w) => !AUTHOR_SUFFIX.has(w));
  const surname = nonSuffix.length ? nonSuffix[nonSuffix.length - 1] : (authorWords[authorWords.length - 1] || '');
  // Audible titles often embed ": A Novel" / ": Book One" / "(Unabridged)" subtitles that Usenet
  // posts omit. Keep the pre-subtitle head as a fallback alias: require >= 2 words normally, or
  // >= 1 word when the author surname is present (unlocks classics like "Dune: Book 1" + "Herbert"
  // or "Sapiens: A Brief History..." + "Harari" without risking false matches).
  const stripped = rawTitle.replace(/\s*\([^)]*\)\s*/g, ' ').split(':')[0].trim();
  const shortWords = bookTokens(stripped).filter((w) => !BOOK_STOP.has(w));
  const minShort = surname ? 1 : 2;
  const shortTitleWords = (shortWords.length >= minShort && shortWords.length < titleWords.length) ? shortWords : [];
  const shortTitle = shortTitleWords.length ? stripped : rawTitle.replace(/\s*\([^)]*\)\s*/g, ' ').trim();
  return { titleWords, shortTitleWords, shortTitle, authorWords, surname };
}
function tokensInOrder(needle, hay) {
  if (!needle.length) return false;
  let i = 0;
  for (const h of hay) { if (h === needle[i]) i++; if (i === needle.length) return true; }
  return false;
}
function bookMatches(name, wanted) {
  const toks = bookTokens(name);
  const titleOk = tokensInOrder(wanted.titleWords, toks)
    || (wanted.shortTitleWords && wanted.shortTitleWords.length > 0 && tokensInOrder(wanted.shortTitleWords, toks));
  if (!titleOk) return false;
  // Require surname (not just first name like "John" or "Stephen") when an author is supplied.
  if (wanted.surname) {
    if (!toks.includes(wanted.surname)) return false;
  } else if (wanted.authorWords && wanted.authorWords.length && !wanted.authorWords.some((w) => toks.includes(w))) {
    return false;
  }
  return true;
}

// Turn the raw per-candidate fail reasons into one honest, actionable sentence for the user, so
// "all candidates failed" stops being a dead end. Most real failures are SOURCE health (removed
// posts, password-protected RARs, incomplete/fake files) — those mean "try later / add indexers",
// which is very different from a slow connection (timeouts) the user can act on differently.
// The NZB download's own error text is never copied into attempts[].fail (14-P1): those reach any
// signed-in user, and a link or an error text can carry the indexer key. A fixed reason instead;
// the `nzb:` prefix stays on every text, and a network code (ECONNREFUSED…) stays so the summary
// still calls it a connection problem.
function nzbFailText(e) {
  if (e && e.nzbCooldown) return `nzb: indexer cooling down (${e.nzbCooldown})`;
  const msg = String((e && e.message) || '');
  const http = /^nzb fetch HTTP (\d{3})\b/.exec(msg);
  if (http) return `nzb: HTTP ${http[1]}`;
  if (/^(timeout after|deadline after|deadline exceeded)\b/.test(msg)) return 'nzb: timeout';
  if (/^response too large\b/.test(msg)) return 'nzb: too large';
  if (/^too many redirects\b/.test(msg)) return 'nzb: too many redirects';
  if (/^connection closed before the response was complete\b/.test(msg)) return 'nzb: connection closed early';
  const code = e && typeof e.code === 'string' && /^E[A-Z0-9_]{2,30}$/.test(e.code) ? e.code : '';
  return code ? `nzb: download failed (${code})` : 'nzb: download failed';
}

function summarizeAttempts(attempts = []) {
  if (!attempts.length) return 'No sources were available to try for this title.';
    const cats = { connection: 0, missing: 0, encrypted: 0, stub: 0, unsupported: 0, timeout: 0, blocked: 0, episode: 0, pending: 0, other: 0 };
  for (const a of attempts) {
    const f = String((a && a.fail) || '').toLowerCase();
    // Connection FIRST — an unreachable provider must never be mislabeled as a removed article.
    if (/unreachable|econnrefused|econnreset|etimedout|ehostunreach|enotfound|getaddrinfo|socket hang|\bauthinfo\b|too many connection|\b502\b|fetch-failed/.test(f)) cats.connection++;
    else if (/^pending:/.test(f)) cats.pending++;
    else if (/^episode:|requested episode/.test(f)) cats.episode++;
    else if (/\b430\b|no such article|missing/.test(f)) cats.missing++;
    else if (/encrypt/.test(f)) cats.encrypted++;
    else if (/stub|incomplete|\bsample\b/.test(f)) cats.stub++;
    else if (/unstreamable|compressed|unsupported|unmappable|7z/.test(f)) cats.unsupported++;
    else if (/timeout/.test(f)) cats.timeout++;
    else if (/blocked|health/.test(f)) cats.blocked++;
    else cats.other++;
  }
  const n = attempts.length;
  const parts = [];
  if (cats.connection) parts.push(`${cats.connection} couldn't reach a provider`);
  if (cats.missing) parts.push(`${cats.missing} removed/missing`);
  if (cats.encrypted) parts.push(`${cats.encrypted} password-protected`);
  if (cats.stub) parts.push(`${cats.stub} incomplete/sample`);
  if (cats.unsupported) parts.push(`${cats.unsupported} unsupported format`);
  if (cats.timeout) parts.push(`${cats.timeout} timed out`);
  if (cats.blocked) parts.push(`${cats.blocked} failed health`);
  if (cats.episode) parts.push(`${cats.episode} didn't contain that episode`);
  if (cats.pending) parts.push(`${cats.pending} still loading when time ran out`);
  if (cats.other) parts.push(`${cats.other} other`);
  const deadSource = cats.missing + cats.encrypted + cats.stub + cats.unsupported;
  const half = Math.ceil(n / 2);
  let head, tail = ' Try again later, pick another release in Sources, or add more indexers.';
  if (cats.pending >= half) {
    head = 'The server was still opening sources when the start budget ran out — it is busy or the provider is slow right now';
    // Not "the work already done is kept": a source only this Play was opening is let go at the budget.
    tail = ' Press Play again in a moment; if it fails again, pick another release in Sources.';
  } else if (cats.connection >= half) {
    head = "Couldn't reach your usenet provider(s) — this is a connection problem, not a missing release";
    tail = ' Check that the server can reach your providers (VPN on? ports/credentials right in Settings → Providers), then retry.';
  } else if (cats.timeout >= half) {
    head = 'Sources kept timing out — the connection or provider is too slow right now';
  } else if (deadSource >= half) {
    head = 'No healthy source for this title yet — every release is removed, password-protected, or incomplete';
  } else {
    head = `Couldn't start any of the ${n} available sources`;
  }
  return `${head} (${parts.join(', ')}).${tail}`;
}

// "no playable releases found" used to be the whole story. The owner could not tell
// "the indexers all timed out" from "usenet has nothing" from "everything found was
// dead". Say which, and carry the indexer failures so the log and the Sources panel
// name the indexer and its error (HTTP 429, wrong key, deadline).
// A timeout or dropped connection may clear in a minute; a bad key, suspended account or daily
// quota will not, and re-asking every minute only burns API hits.
function isTransientSearchError(e) {
  const text = typeof e === 'string' ? e : JSON.stringify(e || '');
  if (/api ?key|invalid key|incorrect user|suspend|account|quota|daily|limit|unauthori[sz]ed|forbidden|"?40[13]"?/i.test(text)) return false;
  return /timeout|timed out|abort|econn|etimedout|enotfound|socket|"?5\d\d"?|temporar|busy|unavailable|too many/i.test(text);
}

function noPlayableError(candidates = [], errors = [], total = 0) {
  const e = new Error('no playable releases found');
  const found = (candidates || []).length;
  const failed = (errors || []).filter((x) => x && x.error);
  const indexers = Math.max(Number(total) || 0, failed.length);
  let head;
  if (!found && failed.length && indexers && failed.length >= indexers) {
    head = `Every indexer failed (${failed.length} of ${indexers}), so nothing was searched`;
  } else if (!found && failed.length) {
    head = `No releases found; ${failed.length} of ${indexers} indexers failed`;
  } else if (!found) {
    head = `No releases found on ${indexers || 'the'} indexers`;
  } else {
    const why = summarizeUnplayable(candidates);
    head = `Found ${found} release${found === 1 ? '' : 's'}, none playable${why ? ` (${why})` : ''}`;
    if (failed.length) head += `; ${failed.length} indexer${failed.length === 1 ? '' : 's'} also failed`;
  }
  e.summary = head;
  if (failed.length) {
    e.attempts = failed.slice(0, 6).map((x) => ({ name: String(x.indexer || 'indexer').slice(0, 60), fail: String(x.error || '').slice(0, 160), indexer: x.indexer }));
  }
  return e;
}

// Why did every found release score unplayable? Counts the verdicts already on the
// candidates so the line reads "3 removed/missing, 2 password-protected, 1 wrong runtime".
function summarizeUnplayable(candidates = []) {
  const cats = new Map();
  const bump = (k) => cats.set(k, (cats.get(k) || 0) + 1);
  for (const c of candidates || []) {
    const health = String((c && c.health) || '').toLowerCase();
    const cls = String((c && c.streamClass) || '').toLowerCase();
    const name = String((c && c.name) || '');
    if (/missing|dead|removed/.test(health)) bump('removed/missing');
    else if (/encrypt|password/.test(health) || /encrypt|password/.test(cls)) bump('password-protected');
    else if (/wrong-runtime/.test(health)) bump('wrong runtime');
    else if (/wrong|mismatch/.test(health)) bump('wrong title/episode');
    else if (/compressed|7z|unsupported|unstreamable/.test(health) || /compressed|7z|unsupported/.test(cls)) bump('unsupported format');
    else if (/sample|stub/.test(health) || /\bsample\b/i.test(name)) bump('incomplete/sample');
    else {
      // Brief 148: name the scoring rule that took the release out, in plain words. Read from the
      // reasons the scorer already wrote; which releases are playable does not change here.
      const why = unplayableScoreReason(c);
      if (why) bump(why);
      else if (Number(c && c.score) <= -50000) bump('disqualified by score');
      else bump('below the quality cap or filtered');
    }
  }
  return [...cats.entries()].map(([k, n]) => `${n} ${plural(k, n)}`).join(', ');
}

// Labels that read differently for one release. Every other label is the same for 1 and for 8.
const UNPLAYABLE_PLURAL = { 'cinema copies skipped until a home release': 'cinema copy skipped until a home release' };
function plural(label, n) {
  return n === 1 && UNPLAYABLE_PLURAL[label] ? UNPLAYABLE_PLURAL[label] : label;
}

// The hard rule behind an unplayable score, strongest first. '' when no known rule applies (the
// catch-all keeps its old words). There is no minimum-quality rule in the scorer, so no such label.
function unplayableScoreReason(c) {
  const reasons = ((c && c.reasons) || []).map(String);
  const has = (re) => reasons.some((r) => re.test(r));
  const negative = (re) => reasons.some((r) => re.test(r) && /-\d+\s*$/.test(r));
  if (has(/^over-cap |^over-admin-cap /)) return 'above your quality cap';
  if (has(/^not-requested-resolution /)) return 'not the resolution you picked';
  if (has(/^over-size-cap /)) return 'over the size limit';
  if (has(/^not-the-movie:/)) return 'not the film itself (soundtrack or extras)';
  if (has(/^unstreamable-container:/)) return 'unsupported format';
  if (isCamCandidate(c)) return 'cinema copies skipped until a home release';
  if (negative(/^custom:/) || has(/^group .*\(avoid·admin\)/)) return 'blocked by a filtered word or group';
  if (has(/^foreign-dub |^foreign-dual /)) return 'in the wrong language';
  return '';
}

// Is this mounted file too small to be the real feature it claims? Pure + exported so it can be unit-
// tested without a multi-MB fixture. Mirrors scoring.js's DECLARED-size floors on the ACTUAL mounted
// bytes: nothing real is <80MB; nothing claiming 1080p/2160p is <300MB. Returns a fail reason or ''.
function stubFeatureReason(sizeBytes, name, declaredBytes) {
  const gb = (Number(sizeBytes) || 0) / 1e9;
  if (gb <= 0) return ''; // unknown size — don't guess
  const declaredGb = (Number(declaredBytes) || 0) / 1e9;
  const rank = parseRelease(name || '').resolutionRank; // 2160p=4, 1080p=3, unknown=2
  // 80MB is the hard floor. A real short 4K (Sintel ~15 min) can be 180–400MB, so a flat
  // 300MB 1080p/4K reject was swapping those Plays to 1080p. Catch the MK2-class lie instead:
  // indexer billed a feature-sized file, but the mounted payload is a sample/stub.
  if (gb < 0.08) {
    const forRes = rank >= 4 ? ' for a 2160p release' : rank >= 3 ? ' for a 1080p release' : '';
    return `stub/incomplete: only ${(gb * 1000).toFixed(0)}MB${forRes}`;
  }
  if (declaredGb >= 2 && gb < 0.4 && rank >= 3) {
    const forRes = rank >= 4 ? ' for a 2160p release' : ' for a 1080p release';
    return `stub/incomplete: only ${(gb * 1000).toFixed(0)}MB${forRes}`;
  }
  return '';
}
const { parseNzb, pickPrimaryFile, fileNameFromSubject, AUDIO_EXT } = require('./nzb');

// An audiobook mount must actually be AUDIO. An ebook/text release (.mobi/.epub/.azw3/.pdf/.txt)
// can match a book by title+author and mount cleanly, but the browser <audio> can't decode it, so
// playback errors mid-start and the client reports "Playback source was lost". Reject any audiobook
// mount whose primary file isn't an audio extension AND exposes no audio inner files, so the walk
// advances to a real audiobook (or honestly reports none playable) instead of streaming an ebook.
function isNonAudioAudiobookMount(vf) {
  const hasAudioFiles = vf && Array.isArray(vf.audioFiles) && vf.audioFiles.length > 0;
  return !hasAudioFiles && !AUDIO_EXT.test((vf && vf.name) || '');
}
const crypto = require('crypto');

const GATE_MS = 500;          // bounded upfront health gate (soft timeout)
const NZB_FETCH_IDLE_MS = 5000;
const NZB_FETCH_DEADLINE_MS = 15000; // hard cap — a slow NZB download advances to the next source
const MOUNT_DEADLINE_MS = 30000;     // hard cap — a stalled mount advances instead of hanging Play
const FIRST_ARTICLE_PROBE_MS = 800;   // cheap STAT probe catches stale NZBs before BODY fetches
const MAX_ATTEMPTS = 18;      // source walk: stale indexer rows are common; keep going past one bad release family
const MAX_ADVANCE_MS = 45000; // hard UX budget for one play/advance source walk
const PREPARE_MAX_ATTEMPTS = 6; // background detail prep: walk past several dead/encrypted top picks so the
                                // prefetch actually PRE-MOUNTS a working source (new releases often have
                                // 2-3 missing/unmappable variants ranked first). Bounded by PREPARE_MAX_MS.
const PREPARE_MAX_MS = 15000;
// A false-empty prepare (indexer timeout, year-filter miss) must not hide the title for
// 15 minutes. 45s stops a focus-loop hammer without looking like "no sources exist."
const PREPARE_FAIL_RETRY_MS = 45 * 1000;
// Next-episode prepare starts ~120s before EOF. Search cache is only 60s, so Play Next
// would otherwise fan out indexers again even though the mount is already live.
const TITLE_PREPARED_READY_MS = 180000;
const ACTIVE_PLAYBACK_GRACE_MS = 120000;
const PREPARED_CACHE_BYTES_1080 = 96 * 1024 * 1024;
const PREPARED_CACHE_BYTES_4K = 192 * 1024 * 1024;
const PREPARED_CACHE_BYTES_1080_WIDE = 192 * 1024 * 1024;
const PREPARED_CACHE_BYTES_4K_WIDE = 384 * 1024 * 1024;
const PREPARED_PEEK_MIN = 4;
const PREPARED_PEEK_MAX = 8;
const PREPARED_PEEK_FRAC = 0.04;
const PREPARED_PRESSURE_RATIO = 0.75;
const PREPARED_RAM_FRACTION = 0.10;
const PREPARED_TOTAL_MAX_BYTES = 512 * 1024 * 1024;
const RESUME_WARM_COVERAGE_TTL_MS = 120000;

// `_touched` is mount-lifecycle activity (prepare, probes, tracks, subtitles, and playback). Only
// real player reads should consume a viewer's connection/cache share. The HTTP stream route owns
// these two playback fields; keeping the predicate here gives window sizing and runtime telemetry
// one definition without coupling the pipeline to HTTP request objects.
function mountHasActivePlayback(mount, now = Date.now()) {
  if (!mount || !mount.streamable) return false;
  if ((Number(mount._activeStreamReads) || 0) > 0) return true;
  const touched = Number(mount._playbackTouched) || 0;
  return touched > 0 && now - touched < ACTIVE_PLAYBACK_GRACE_MS;
}

// Disk add-ins share the HTTP mounts map, but they do not pull NNTP articles.
// Counting them as viewers used to shrink a live Usenet Play — example: a
// ripped 4K from a local Movies library stole 4K sockets from an active stream next door.
function mountNeedsUsenetShare(mount, now = Date.now()) {
  return !!(mount && !mount._local && mount.sourceKind !== 'debrid' && mountHasActivePlayback(mount, now));
}

// Live connection allocator. Auto sizes sockets from movie bitrate ÷ live (or
// measured) Mbps/connection, then freezes grow when the home download pipe is
// already full. Custom mode stays on even split. Coverage is bytes AHEAD of the
// last player read — tail warmup must not look fat.
const ALLOC_STARVE_SEC = 20;
const ALLOC_FAT_SEC = 75;
const ALLOC_STEAL_STEP = 2;
const ALLOC_STARTUP_MS = 8000;
const ALLOC_HOLD_MS = 8000;
const ALLOC_STEAL_COOLDOWN_MS = 5000;
// Every stream's minimum. Two of a viewer's lines stay idle for their next picture piece
// (nntp READ_AHEAD_PICTURE_SPARE), so a minimum of 4 left a 1080p show (Auto: "1 line is
// enough" at 40 Mbps/line) fetching ahead on 2 lines, all on one account: Unraid 2026-10-11
// "news-us 1/3 busy; others 0/0 [house 3 open of 4]" and a 67s freeze. The spare comes on top.
const AUTO_BASE_CONNS = 6;
const AUTO_HARD_MAX = 24;
const DEFAULT_MBPS_PER_CONN = 8;
// The saved speed-test number comes from a quiet test on one account; real lines under household
// load, spread over mixed accounts and regions, do less. Sizing from it unchanged gave a 4K stream
// 4 lines (Unraid 2026-10-07: 4K Good Doctor timed out at 0:05 on a 8-line house cap).
const MEASURED_LINE_DERATE = 0.5;
// Sockets are sized for the stream's PEAK need plus this much slack for latency and VBR spikes.
const SOCKET_HEADROOM = 1.5;
// A buffer under this many seconds is an emergency: skip the hold time and grow now.
const ALLOC_CRITICAL_SEC = 8;
const PIPE_FULL_RATIO = 0.75;
const UHD_SIZE_BYTES = 4e9;
const UHD_AVG_MBPS = 20;

// 4K is the release, not "bigger than 4 GB". A 3 GB 2160p episode still needs
// the 4K socket cap and buffer; a 12 GB 1080p remux already qualifies by size.
function streamIsUhd(vf) {
  if (vf === true) return true;
  if (vf == null || typeof vf !== 'object') return Number(vf) > UHD_SIZE_BYTES;
  const size = Number(vf.size) || 0;
  if (size > UHD_SIZE_BYTES) return true;
  const name = String(vf._releaseName || '').trim() || String(vf.name || '').trim();
  if (name && parseRelease(name).resolutionRank >= 4) return true;
  const durationSec = vf._tracks && Number(vf._tracks.duration) > 0 ? Number(vf._tracks.duration) : 0;
  if (durationSec > 0 && size > 0) {
    const avgMbps = ((size * 8) / durationSec) / 1e6;
    if (Number.isFinite(avgMbps) && avgMbps >= UHD_AVG_MBPS) return true;
  }
  return false;
}

function streamNeedMbps(vf) {
  const big = streamIsUhd(vf);
  const durationSec = vf && vf._tracks && Number(vf._tracks.duration) > 0 ? Number(vf._tracks.duration) : 0;
  const size = Number(vf && vf.size) || 0;
  const measuredMbps = durationSec > 0 && size > 0 ? ((size * 8) / durationSec) / 1e6 : 0;
  const avgMbps = Number.isFinite(measuredMbps) && measuredMbps > 0 ? measuredMbps : (big ? 45 : 12);
  const need = Math.max(big ? 45 : 12, Math.min(big ? 120 : 50, avgMbps * (big ? 2.2 : 1.4)));
  return Number.isFinite(need) && need > 0 ? need : (big ? 45 : 12);
}

function mountAheadBytes(vf) {
  if (!vf) return null;
  if (typeof vf.aheadCacheBytes === 'function') {
    const a = vf.aheadCacheBytes();
    if (Number.isFinite(a)) return Math.max(0, a);
  }
  if (typeof vf.aheadCacheBytes !== 'function' && Number.isFinite(vf.aheadCacheBytes)) {
    return Math.max(0, vf.aheadCacheBytes);
  }
  let n = 0;
  let known = false;
  for (const v of (vf.vols || [vf])) {
    if (!v) continue;
    if (typeof v.aheadCacheBytes === 'function') {
      const a = v.aheadCacheBytes();
      if (Number.isFinite(a)) { n += a; known = true; }
    } else if (Number.isFinite(v.aheadCacheBytes)) {
      n += v.aheadCacheBytes;
      known = true;
    }
  }
  return known ? Math.max(0, n) : null;
}

function fileIsFullyAhead(vf) {
  const size = Number(vf && vf.size) || 0;
  if (!(size > 0)) return false;
  const ahead = mountAheadBytes(vf);
  if (ahead == null) return false;
  const offset = Number.isFinite(vf.lastPlaybackOffset) ? Math.max(0, vf.lastPlaybackOffset) : 0;
  const remain = Math.max(0, size - offset);
  return remain > 0 && ahead >= remain * 0.98;
}

function isIdleGraceViewer(vf) {
  return (Number(vf && vf._activeStreamReads) || 0) <= 0;
}

function isStartupViewer(vf, now) {
  const t = Number(vf && (vf._playbackTouched || vf._touched)) || 0;
  return t > 0 && (now - t) >= 0 && (now - t) < ALLOC_STARTUP_MS;
}

function classifyStreamNeed(vf, now = Date.now()) {
  if (!vf) return 'ok';
  if (isStartupViewer(vf, now)) return 'ok';
  const ahead = mountAheadBytes(vf);
  if (ahead == null) return 'ok';
  const mbps = streamNeedMbps(vf);
  const coverage = mbps > 0 ? (ahead * 8) / (mbps * 1e6) : 0;
  if (!Number.isFinite(coverage)) return 'ok';
  if (isIdleGraceViewer(vf)) return coverage > ALLOC_FAT_SEC ? 'fat' : 'ok';
  if (coverage < ALLOC_STARVE_SEC) return 'starve';
  if (coverage > ALLOC_FAT_SEC) return 'fat';
  return 'ok';
}

function heldAllocKind(vf, raw, now, holdMs) {
  if (!vf || raw === 'ok') {
    if (vf) { vf._allocKind = 'ok'; vf._allocKindSince = now; }
    return 'ok';
  }
  if (vf._allocKind !== raw) {
    vf._allocKind = raw;
    vf._allocKindSince = now;
    return 'ok';
  }
  const since = Number(vf._allocKindSince);
  if (!Number.isFinite(since) || (now - since) < holdMs) return 'ok';
  return raw;
}

// A 502 is one account saying it is full. With several providers that is not a
// household-wide cap — only squeeze Auto grow when every usable provider is at 502.
function candidateBitrateMbps(candidate, runtimeMin) {
  const bytes = Number(candidate && candidate.sizeBytes) || 0;
  const minutes = Number(runtimeMin) || 0;
  if (!(bytes > 0) || !(minutes > 20)) return 0;
  return (bytes * 8) / (minutes * 60) / 1e6;
}

function mbpsPerConnection(perf = {}) {
  const live = Number(perf && perf.liveMbpsPerConn);
  if (Number.isFinite(live) && live > 0) return Math.max(2, Math.min(40, live));
  const measured = Number(perf && perf.measuredMbpsPerConn);
  if (Number.isFinite(measured) && measured > 0) return Math.max(2, Math.min(40, measured));
  return DEFAULT_MBPS_PER_CONN;
}

// Per-line speed for SIZING sockets. Live throughput wins when fresh (it is what lines really do
// right now, never above the quiet-test figure). The saved test alone is derated. mbpsPerConnection
// stays the optimistic figure for "does this source fit the pipe" checks.
function sizingMbpsPerConn(perf = {}) {
  const live = Number(perf && perf.liveMbpsPerConn);
  const measured = Number(perf && perf.measuredMbpsPerConn);
  let v;
  // The live figure is noisy (bursty fetching into full buffers reads low), so with a saved test
  // it is clamped to between half and the full saved figure.
  if (Number.isFinite(live) && live > 0) v = measured > 0 ? Math.max(measured * MEASURED_LINE_DERATE, Math.min(live, measured)) : live;
  else if (Number.isFinite(measured) && measured > 0) v = measured * MEASURED_LINE_DERATE;
  else v = DEFAULT_MBPS_PER_CONN;
  return Math.max(2, Math.min(40, v));
}

// Seconds of video already buffered ahead of the player, or null when unknown.
function streamCoverageSec(vf) {
  const ahead = mountAheadBytes(vf);
  if (ahead == null) return null;
  const mbps = streamNeedMbps(vf);
  return mbps > 0 ? (ahead * 8) / (mbps * 1e6) : null;
}

function needSocketsFor(needMbps, perConn) {
  const p = Number(perConn) > 0 ? Number(perConn) : DEFAULT_MBPS_PER_CONN;
  const n = Math.ceil((Number(needMbps) || 0) / p);
  return Math.max(AUTO_BASE_CONNS, Math.min(AUTO_HARD_MAX, Number.isFinite(n) && n > 0 ? n : AUTO_BASE_CONNS));
}

function pipeIsSaturated(perf = {}) {
  const downMbps = Number(perf.serverDownloadMbps) > 0 ? Number(perf.serverDownloadMbps) * 0.8 : 0;
  const live = Number(perf.liveHouseMbps);
  return downMbps > 0 && Number.isFinite(live) && live > 0 && live >= downMbps * PIPE_FULL_RATIO;
}

function autoStreamCap(vf, perf = {}, { starving = false } = {}) {
  const base = needSocketsFor(streamNeedMbps(vf) * SOCKET_HEADROOM, sizingMbpsPerConn(perf));
  // A starving or just-started stream may use everything the owner ceiling allows.
  const room = starving ? AUTO_HARD_MAX : base;
  return Math.max(AUTO_BASE_CONNS, Math.min(AUTO_HARD_MAX, room));
}

// One person, before we know the file. Health, prepare, and the first article
// use this — never the sum of the usenet plans (40 + 60 + 40).
function oneViewerOpenCap(perf = {}) {
  const custom = perf && perf.connectionMode === 'custom';
  const configured = custom
    ? (Number(perf.maxConnPerStream1080) || 12)
    : autoStreamCap({ size: 2e9 }, perf || {});
  const n = Math.floor(Number(configured) || 0);
  return Math.max(AUTO_BASE_CONNS, n);
}

function playbackRamFraction(totalMemMb = TOTAL_MEM_MB) {
  const mb = Number(totalMemMb) || 0;
  if (mb > 0 && mb < 4096) return 0.12;
  if (mb > 0 && mb < 8192) return 0.15;
  return 0.20;
}

function playbackCacheCapMb(big, totalMemMb = TOTAL_MEM_MB) {
  const ramCapMb = Math.floor((Number(totalMemMb) || 0) * playbackRamFraction(totalMemMb));
  const heapSafeMb = Math.max(big ? 96 : 48, Math.min(1536, Math.floor((Number(totalMemMb) || 0) * 0.08)));
  const classCap = big ? 3072 : 1024;
  const minMb = big ? 96 : 48;
  return Math.max(minMb, Math.min(classCap, ramCapMb, heapSafeMb));
}

function cacheNeedWeight(vf, now = Date.now()) {
  if (fileIsFullyAhead(vf)) return 0.35;
  const kind = classifyStreamNeed(vf, now);
  if (kind === 'starve') return 1.4;
  if (kind === 'fat') return 0.75;
  return 1;
}

function householdProviderLoad(providers) {
  if (!Array.isArray(providers) || !providers.length) return { used: 0, cap: 0 };
  let used = 0;
  let cap = 0;
  for (const p of providers) {
    if (!p) continue;
    cap += Math.max(0, Number(p.size) || 0);
    used += ((p.busy && p.busy.size) || 0) + (Number(p.connecting) || 0) + ((p.queue && p.queue.length) || 0);
  }
  return { used, cap };
}

function preparedHouseHasRoom(providers) {
  const { used, cap } = householdProviderLoad(providers);
  if (!(cap > 0)) return true;
  return used < cap * PREPARED_PRESSURE_RATIO;
}

function preparedPeekSockets(providers) {
  const { used, cap } = householdProviderLoad(providers);
  if (!(cap > 0)) return PREPARED_PEEK_MAX;
  if (used >= cap * PREPARED_PRESSURE_RATIO) return PREPARED_PEEK_MIN;
  return Math.max(PREPARED_PEEK_MIN, Math.min(PREPARED_PEEK_MAX, Math.floor(cap * PREPARED_PEEK_FRAC)));
}

function householdConnPressure(providers, now = Date.now()) {
  if (!Array.isArray(providers) || !providers.length) return 1;
  const live = providers.filter((p) => {
    if (!p) return false;
    if (typeof p.down === 'function') return !p.down();
    return true;
  });
  const list = live.length ? live : providers.filter(Boolean);
  if (!list.length) return 1;
  const allCapped = list.every((p) => p.capHitAt && now - p.capHitAt < CAP_HIT_COOLDOWN_MS);
  return allCapped ? 0.5 : 1;
}

function allocateStreamConnections(mounts, perf = {}, opts = {}) {
  const list = Array.isArray(mounts) ? mounts.filter(Boolean) : [];
  const n = list.length;
  if (!n) return Object.assign([], { stole: false });
  const usable = Math.max(0, Number(perf.usableConnections) || 0);
  const reserve = Math.max(0, Number(perf.reserveConnections) || 0);
  const pool = usable > reserve ? usable - reserve : 0;
  const downMbps = Number(perf.serverDownloadMbps) > 0 ? Number(perf.serverDownloadMbps) * 0.8 : 0;
  const measuredPerConn = Number(perf.measuredMbpsPerConn) > 0 ? Number(perf.measuredMbpsPerConn) : 0;
  const viewerChanged = opts.viewerChanged === true;
  const custom = perf.connectionMode === 'custom' || opts.connectionMode === 'custom';
  const growFrozen = opts.growFrozen === true || (!custom && pipeIsSaturated(perf));
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const holdMs = Number.isFinite(opts.holdMs) ? Math.max(0, opts.holdMs) : ALLOC_HOLD_MS;
  const lastStealAt = Number(opts.lastStealAt) || 0;
  const stealCooldown = Number.isFinite(opts.stealCooldownMs) ? opts.stealCooldownMs : ALLOC_STEAL_COOLDOWN_MS;
  const caps = Array.isArray(opts.caps) ? opts.caps : null;

  const meta = list.map((vf, i) => {
    const floor = custom ? 4 : AUTO_BASE_CONNS;
    const raw = custom ? 'ok' : classifyStreamNeed(vf, now);
    let kind = custom ? 'ok' : heldAllocKind(vf, raw, now, holdMs);
    // A nearly empty buffer past the startup grace cannot wait out the hold time.
    if (!custom && kind === 'ok' && raw === 'starve') {
      const cov = streamCoverageSec(vf);
      if (cov != null && cov < ALLOC_CRITICAL_SEC) kind = 'starve';
    }
    const startup = !custom && isStartupViewer(vf, now);
    const configured = Number(caps && caps[i]);
    const ownerCap = streamIsUhd(vf)
      ? Number(perf.maxConnPerStream4k)
      : Number(perf.maxConnPerStream1080);
    const autoCap = autoStreamCap(vf, perf, { starving: kind === 'starve' || startup });
    const fallback = custom
      ? Math.max(floor, Number.isFinite(ownerCap) && ownerCap > 0 ? ownerCap : (streamIsUhd(vf) ? 20 : 12))
      : (Number.isFinite(ownerCap) && ownerCap > 0 ? Math.min(autoCap, ownerCap) : autoCap);
    const cap = Math.max(floor, Number.isFinite(configured) && configured > 0 ? configured : fallback);
    return { vf, floor, cap, needMbps: streamNeedMbps(vf), kind };
  });

  const totalNeed = meta.reduce((sum, m) => sum + (Number.isFinite(m.needMbps) ? m.needMbps : 0), 0);
  const bandwidthBound = downMbps > 0 && totalNeed > downMbps * 0.9;
  const perConn = sizingMbpsPerConn({ ...perf, measuredMbpsPerConn: measuredPerConn || perf.measuredMbpsPerConn });

  let assignable = pool;
  if (downMbps > 0 && perConn > 0) {
    const pipeConns = Math.floor(downMbps / perConn);
    if (Number.isFinite(pipeConns) && pipeConns >= 0) {
      assignable = Math.min(assignable, Math.max(n * (custom ? 4 : AUTO_BASE_CONNS), pipeConns));
    }
  }
  if (bandwidthBound && !custom) {
    for (const m of meta) m.cap = Math.min(m.cap, Math.max(m.floor, Math.floor(assignable / n) + 2));
  }

  const noBudget = !(usable > 0);
  const minEach = custom ? 4 : AUTO_BASE_CONNS;
  const evenFair = assignable > 0 ? Math.max(minEach, Math.floor(assignable / n)) : minEach;
  const assigned = meta.map((m) => {
    if (custom) {
      const start = noBudget ? m.cap : evenFair;
      return Math.min(m.cap, Math.max(m.floor, start));
    }
    const needSock = needSocketsFor(m.needMbps * SOCKET_HEADROOM, perConn);
    const share = (totalNeed > 0 && assignable > 0)
      ? Math.max(m.floor, Math.floor(assignable * (m.needMbps / totalNeed)))
      : evenFair;
    const start = Math.min(m.cap, Math.max(m.floor, Math.min(needSock, share || evenFair)));
    return start;
  });
  let packed = assigned.reduce((sum, v) => sum + v, 0);
  while (packed > assignable && packed > n * minEach) {
    let idx = -1;
    let extra = 0;
    assigned.forEach((v, i) => {
      const over = v - meta[i].floor;
      if (over > extra) { extra = over; idx = i; }
    });
    if (idx < 0) break;
    assigned[idx]--;
    packed--;
  }
  if (!custom) {
    meta.forEach((m, i) => {
      const needSock = needSocketsFor(m.needMbps * SOCKET_HEADROOM, perConn);
      if (fileIsFullyAhead(m.vf) && !isStartupViewer(m.vf, now)) assigned[i] = m.floor;
      else if (m.kind === 'fat' && assigned[i] > needSock) assigned[i] = needSock;
    });
  }
  let spare = Math.max(0, assignable - assigned.reduce((sum, v) => sum + v, 0));
  const growCeiling = (growFrozen || bandwidthBound)
    ? evenFair
    : (custom || !(downMbps > 0) ? evenFair + 2 : Infinity);

  const starve = [];
  const fat = [];
  const ok = [];
  meta.forEach((m, i) => {
    if (m.kind === 'starve') starve.push(i);
    else if (m.kind === 'fat') fat.push(i);
    else ok.push(i);
  });

  const grow = (i) => {
    if (!custom && fileIsFullyAhead(meta[i].vf)) return false;
    if (spare <= 0 || assigned[i] >= meta[i].cap || assigned[i] >= growCeiling) return false;
    assigned[i]++;
    spare--;
    return true;
  };
  const growRoundRobin = (indexes) => {
    let progressed = true;
    while (progressed && spare > 0) {
      progressed = false;
      for (const i of indexes) {
        if (grow(i)) progressed = true;
      }
    }
  };
  if (!growFrozen && !custom && !viewerChanged) {
    const starting = [];
    meta.forEach((m, i) => {
      if (isStartupViewer(m.vf, now)) starting.push(i);
    });
    // Take turns. Filling the first Play to its cap left a 1080p seek waiting
    // while a 4K next to it vacuumed leftover sockets. A brand-new viewer
    // first sits on the need-based share so it cannot dump a neighbor.
    growRoundRobin(starting);
    growRoundRobin(starve);
  }

  let stole = false;
  const canSteal = !custom && !growFrozen && !viewerChanged && starve.length && fat.length
    && (now - lastStealAt >= stealCooldown);
  if (canSteal) {
    for (const i of starve) {
      let stolen = 0;
      for (const j of fat) {
        while (stolen < ALLOC_STEAL_STEP && assigned[j] > meta[j].floor && assigned[i] < meta[i].cap) {
          assigned[j]--;
          assigned[i]++;
          stolen++;
          stole = true;
        }
      }
    }
  }

  if (spare > 0 && !growFrozen && !custom && !viewerChanged) {
    growRoundRobin(starve);
  }
  return Object.assign(assigned, { stole });
}
// Cold press-play races the top N candidates' fetch+mount+health concurrently and takes the first
// HEALTHY one (startup win #2). Measured: a cold start is dominated by walking PAST dead/incomplete
// top picks one-at-a-time — racing collapses that serial tail to the fastest healthy of the top N.
// Kept small so startup never floods the provider pool (the startup reserve covers a few parallel
// mounts). Recovery uses a narrower delayed hedge below because an active source has already died.
const PLAY_RACE_WIDTH = 5;
// Three people can press Play at once. Each keeps one front-runner mount slot; extra
// hedges and background /api/prepare wait behind those Plays instead of flooding NZB
// downloads and NNTP startup work. One Play still uses leftover slots for hedges.
const STARTUP_SLOTS = 3;
// Recovery keeps the common healthy-next-source path single-grab, but launches one delayed hedge
// when that replacement stalls. This avoids another full 30-second mount wait after the player has
// already declared its active release unhealthy.
const RECOVERY_RACE_WIDTH = 2;
const STANDBY_RETRIES = 3;
// A file that died for a title stays out of that title's next picks for this long: the walk, the
// backup and the prepared copy (owner log 2026-11-21: one file timed out four times, and the backup
// and the next Play both went back to it). Memory only; the release's standing for everyone else is
// the verdict cache's job and is not touched here.
const DIED_FOR_TITLE_MS = 30 * 60 * 1000;
const STANDBY_RETRY_MS = 15000;
const UNREADABLE_REASON_RE = /unreadable data|PARSING_|MALFORMED|varint/i;
// A warm-up beside a playing stream rides below read-ahead, because it is usually a guess. The next
// episode is not a guess, and the stream it waits behind is its own show: on the background lane a
// steady read-ahead left it no line, so it hit the 30s mount deadline and next episodes started cold.
function warmUpLane(mountOpts = {}) {
  return mountOpts.nextUp === true ? 'readAhead' : 'background';
}
// Hedge delay before speculatively mounting the next candidate in parallel. A healthy/fast top
// pick (usually prefetched → NZB cached → mounts in well under this) commits before the hedge
// fires, so the common case costs ZERO extra indexer grabs; only a STALLING top pick gets a
// parallel understudy started. A fast dead pick fails before the hedge too and the next launches
// immediately on that failure — the hedge only matters for slow-failing/slow-mounting picks.
const RACE_HEDGE_MS = 800;
// Once a lower-ranked hedge is healthy, give earlier ranks only a short final chance to settle.
// This preserves quality when the top source is milliseconds behind without turning a ready player
// into a 30-second wait behind its mount deadline.
const RACE_COMMIT_GRACE_MS = 250;

const GATE_RANK = { prepare: 0, hedge: 1, play: 2 };
function gatePriorityOf(startupPriority) {
  return startupPriority === 'prepare' || startupPriority === 'hedge' ? startupPriority : 'play';
}

// Fair startup limiter: Play front-runners beat hedges, hedges beat prepare.
// A Play that finds every slot busy also PREEMPTS one speculative prepare holder: browsing three
// detail pages used to park three background prepares on the gate for up to 45s each (15s NZB
// fetch + 30s mount deadline), and the next real Play then waited out its whole budget and died
// with "all candidates failed" — nothing tried. Prepares are guesses; a pressed Play is not.
class StartupGate {
  // opts.prepareLimit(): how many background prepares may hold a slot right now. While someone is
  // watching, prepares (Continue Watching / detail warm-ups) are guesses competing with real bytes:
  // Unraid ran ~15 of them back to back next to one stream, each 20-50s, with the event loop at
  // 80% CPU. One at a time then; a pressed Play still preempts it.
  constructor(max = STARTUP_SLOTS, opts = {}) {
    this.max = max;
    this.prepareLimit = typeof opts.prepareLimit === 'function' ? opts.prepareLimit : null;
    this._prepTimer = null;
    this.active = 0;
    this.peak = 0;
    this.playWait = [];
    this.hedgeWait = [];
    this.prepWait = [];
    this.holders = new Set(); // live tickets: { priority, preempt }
    this.preemptions = 0;
  }
  _queue(priority) {
    if (priority === 'prepare') return this.prepWait;
    if (priority === 'hedge') return this.hedgeWait;
    return this.playWait;
  }
  // A preemption counts only when something really stops. A holder whose canPreempt() says no
  // cannot stand down right now (a warm-up a Play or hedge joined and then left: its mount stays
  // protected), so the Play looks at the next warm-up instead of spending its one stop on it and
  // waiting behind a real warm-up.
  _preemptOnePrepare() {
    for (const h of this.holders) {
      if (h.priority === 'prepare' && typeof h.preempt === 'function' && !h.preempted) {
        if (typeof h.canPreempt === 'function' && !h.canPreempt()) continue;
        h.preempted = true;
        this.preemptions++;
        try { h.preempt(); } catch {}
        return true;
      }
    }
    return false;
  }
  _prepareHolders() {
    let n = 0;
    for (const h of this.holders) if (h.priority === 'prepare') n++;
    return n;
  }
  _prepareAllowed() {
    if (!this.prepareLimit) return true;
    let limit = this.max;
    try { limit = Math.max(0, Math.floor(Number(this.prepareLimit()) || 0)); } catch {}
    return this._prepareHolders() < limit;
  }
  // A prepare parked by the cap has no event to wake it when the viewer stops; look again shortly.
  _schedulePrepDrain() {
    if (this._prepTimer || !this.prepWait.length) return;
    this._prepTimer = setTimeout(() => { this._prepTimer = null; this._drainPrep(); }, 2000);
    if (this._prepTimer.unref) this._prepTimer.unref();
  }
  _drainPrep() {
    while (this.prepWait.length && this.active < this.max && this._prepareAllowed()) {
      const next = this.prepWait.shift();
      this.active++;
      this.peak = Math.max(this.peak, this.active);
      next.finish(() => next.resolve());
    }
    this._schedulePrepDrain();
  }
  // `request` (optional) is a caller-owned object. The gate gives it setPriority(p) so the caller
  // can change who it is waiting for after the fact: a viewer's Play that joins a queued warm-up
  // must not keep waiting in the warm-up's place (it waited out every warm-up ahead of it, one
  // 30 s mount at a time, while nobody was watching anything).
  acquire({ signal, priority = 'play', preempt = null, canPreempt = null, request = null } = {}) {
    const abortErr = () => Object.assign(new Error('request aborted'), { code: 'ABORT_ERR' });
    const held = { rec: null, ticket: null };
    const ticket = (p) => {
      let released = false;
      const t = { priority: p, preempt, canPreempt, preempted: false };
      this.holders.add(t);
      t.release = () => {
        if (released) return;
        released = true;
        this.holders.delete(t);
        this.release();
      };
      held.ticket = t;
      return t;
    };
    if (request) request.setPriority = (p) => this._retarget(held, p);
    if (signal && signal.aborted) return Promise.reject(abortErr());
    const prepCapped = priority === 'prepare' && !this._prepareAllowed();
    if (this.active < this.max && !prepCapped) {
      this.active++;
      this.peak = Math.max(this.peak, this.active);
      return Promise.resolve(ticket(priority));
    }
    if (priority === 'play') this._preemptOnePrepare();
    return new Promise((resolve, reject) => {
      // The ticket is cut at the moment of the grant (not a microtask later), so a priority change
      // that lands right after the grant still reaches the slot holder.
      const rec = { priority, queue: this._queue(priority), resolve: () => resolve(ticket(rec.priority)), reject, settled: false };
      held.rec = rec;
      rec.finish = (fn) => {
        if (rec.settled) return;
        rec.settled = true;
        if (signal && rec.onAbort) signal.removeEventListener('abort', rec.onAbort);
        fn();
      };
      rec.onAbort = () => {
        const i = rec.queue.indexOf(rec);
        if (i < 0) return; // already granted a slot
        rec.queue.splice(i, 1);
        rec.finish(() => reject(abortErr()));
      };
      if (signal) signal.addEventListener('abort', rec.onAbort, { once: true });
      rec.queue.push(rec);
      if (prepCapped) this._schedulePrepDrain();
    });
  }
  // Move one request to another priority. A held slot only changes its label (a warm-up a Play
  // joined is no longer a speculative holder another Play may stop). A queued request changes line:
  // a raised one goes to the BACK of its new line (a Play already waiting keeps its place), a lowered
  // one to the FRONT of the warm-up line (it has waited longest). Returns 'held', 'queued' or null.
  _retarget(held, p) {
    if (held.ticket) {
      if (held.ticket.preempted || held.ticket.priority === p) return null;
      held.ticket.priority = p;
      this._drainPrep(); // the warm-up count changed, so the warm-up cap may now let one more in
      return 'held';
    }
    const rec = held.rec;
    if (!rec || rec.settled || rec.priority === p) return null;
    const from = rec.priority;
    const i = rec.queue.indexOf(rec);
    if (i < 0) return null;
    rec.queue.splice(i, 1);
    rec.priority = p;
    rec.queue = this._queue(p);
    if (GATE_RANK[p] < GATE_RANK[from]) rec.queue.unshift(rec);
    else rec.queue.push(rec);
    if (p === 'prepare') {
      this._drainPrep();
    } else if (this.active < this.max) {
      // Parked only by the warm-up cap: a free slot is there, take it now.
      const j = rec.queue.indexOf(rec);
      if (j >= 0) rec.queue.splice(j, 1);
      this.active++;
      this.peak = Math.max(this.peak, this.active);
      rec.finish(() => rec.resolve());
    } else if (p === 'play') {
      // Same as a Play's own acquire: stop one speculative warm-up to make room.
      this._preemptOnePrepare();
    }
    return 'queued';
  }
  release() {
    const next = this.playWait.shift() || this.hedgeWait.shift()
      || (this._prepareAllowed() ? this.prepWait.shift() : null);
    if (next) next.finish(() => next.resolve());
    else {
      this.active = Math.max(0, this.active - 1);
      this._schedulePrepDrain();
    }
  }
}

function candidateKey(candidate) {
  if (candidate && candidate.sourceKind === 'debrid' && candidate.infoHash) {
    return crypto.createHash('sha1').update([
      'debrid',
      String(candidate.infoHash).toLowerCase(),
    ].join('\0')).digest('hex').slice(0, 16);
  }
  return crypto.createHash('sha1').update([
    candidate && candidate.indexer || '',
    candidate && candidate.nzbUrl || '',
    candidate && candidate.name || '',
    candidate && candidate.sizeBytes || '',
  ].join('\0')).digest('hex').slice(0, 16);
}

function nzbVerdictKey(rawUrl) {
  let stable = String(rawUrl || '');
  const btih = /xt=urn:btih:([a-f0-9]{40})/i.exec(stable);
  if (btih) return 'nzb:btih:' + btih[1].toLowerCase();
  try {
    const u = new URL(stable);
    for (const k of [...u.searchParams.keys()]) {
      if (/^(apikey|api_key|key|token|access_token|auth|password)$/i.test(k)) u.searchParams.delete(k);
    }
    u.searchParams.sort();
    stable = u.href;
  } catch {}
  return 'nzb:' + crypto.createHash('sha256').update(stable).digest('hex').slice(0, 32);
}

const DEAD_RELEASE_VERDICTS = new Set(['missing', 'blocked']);

// Same Usenet post under a second indexer URL: size + poster, plus usenet-day when we have it.
// Requires a poster so two different same-size releases from the same RSS day cannot collide.
function releaseFingerprint(candidate) {
  const size = Number(candidate && candidate.sizeBytes);
  const poster = String(candidate && candidate.poster || '').trim().toLowerCase();
  if (!(size > 0) || !poster.includes('@')) return null;
  let day = 0;
  const rawDate = candidate.usenetDate || candidate.pubDate;
  if (rawDate != null && rawDate !== '') {
    const n = Number(rawDate);
    const ms = Number.isFinite(n) && n > 0
      ? (n < 1e12 ? n * 1000 : n)
      : Date.parse(String(rawDate));
    if (Number.isFinite(ms)) day = Math.floor(ms / 86400000);
  }
  return 'fp:' + crypto.createHash('sha256').update(`${Math.round(size)}|${poster}|${day}`).digest('hex').slice(0, 32);
}

function applyNzbFingerprintFields(candidate, xml, parsedNzb) {
  if (!candidate || candidate.poster) return;
  try {
    const nzb = parsedNzb || parseNzb(xml);
    const file = nzb.files && nzb.files[0];
    if (file && file.poster) candidate.poster = file.poster;
    if (file && file.date && !candidate.usenetDate) candidate.usenetDate = file.date;
  } catch {}
}

// Runtime verdicts are scoped to the CATALOG title: the 86-minute "The Odyssey" is a wrong film
// on Nolan's page and the right film on its own page, so the same NZB carries the verdict only
// under `…|tmdb:<id>` keys. Sibling indexer copies of the release share the title-level key.
const RUNTIME_VERDICT_TTL_MS = 30 * 24 * 3600 * 1000;
function runtimeVerdictKeys(candidate, tmdbId) {
  const id = parseInt(tmdbId, 10);
  if (!candidate || !id) return [];
  return [
    `${nzbVerdictKey(candidate.nzbUrl)}|tmdb:${id}`,
    `t:${normTitle(candidate.name)}|tmdb:${id}`,
  ];
}
// Does the probed duration fit the catalog runtime? Knock-offs run far shorter than the real film
// (86 vs 173); extended/director's cuts run up to ~35% longer and must stay accepted, so the
// long side is generous. Shorts and unknown runtimes are never judged.
function runtimeMismatch(fileSeconds, titleMinutes) {
  const fileMin = Number(fileSeconds) / 60;
  const titleMin = Number(titleMinutes);
  if (!Number.isFinite(fileMin) || !Number.isFinite(titleMin) || fileMin <= 0 || titleMin < 40) return null;
  const ratio = fileMin / titleMin;
  if (ratio >= 0.7 && ratio <= 1.6) return null;
  return { fileMin: Math.round(fileMin), titleMin: Math.round(titleMin), ratio: +ratio.toFixed(2) };
}
function debridIgnoresTitleVerdict(v) {
  if (!v) return false;
  if (DEAD_RELEASE_VERDICTS.has(v.verdict) || v.verdict === 'encrypted') return true;
  if (v.verdict !== 'unstreamable') return false;
  const cls = String((v.detail && v.detail.streamClass) || '');
  // Only content-level verdicts (CAM / wrong movie) carry across from Usenet to Debrid;
  // archive/container packaging verdicts (compressed RAR, 7z, unsupported-container, unmappable)
  // belong to that Usenet post — Debrid serves the extracted .mkv directly.
  return !(cls === 'cam' || cls.startsWith('not-the-movie'));
}
function lookupVerdict(verdicts, candidate, catalogTmdbId) {
  if (!verdicts || !candidate) return null;
  for (const k of runtimeVerdictKeys(candidate, catalogTmdbId)) {
    const v = verdicts.get(k);
    if (v) return v;
  }
  const byUrl = verdicts.get(nzbVerdictKey(candidate.nzbUrl));
  if (byUrl) return byUrl;
  const byTitle = verdicts.get('t:' + normTitle(candidate.name));
  // A Usenet DMCA takedown or Usenet archive-packaging verdict (missing/blocked/encrypted/
  // compressed/unsupported-container) on a scene release must NOT disqualify the healthy Debrid
  // copy of the exact same release name.
  if (byTitle && !(candidate.sourceKind === 'debrid' && debridIgnoresTitleVerdict(byTitle))) {
    return byTitle;
  }
  if (candidate.sourceKind === 'debrid') return null;
  return (releaseFingerprint(candidate) && verdicts.get(releaseFingerprint(candidate))) || null;
}

function cachedStreamClass(v) {
  if (!v || !v.detail) return undefined;
  const tags = v.detail.tags || [];
  if (tags.includes('unmappable')) return 'unmappable';
  if (tags.includes('compressed')) return 'compressed';
  if (tags.includes('encrypted')) return 'encrypted';
  return v.detail.streamClass;
}

function skipTitleVerdict(verdict, detail = {}) {
  // A transient NZB download error belongs to that indexer URL, not every copy of the title.
  if (verdict === 'fetch-failed') return true;
  if (verdict !== 'unstreamable') return false;
  const cls = detail.streamClass || '';
  // These describe THIS file (extents / disc / 7z / a short upload), not every copy of the title.
  // A re-post under the same name is often the complete one.
  if (cls === 'unmappable' || cls === 'iso' || cls === 'bdmv' || cls === '7z' || cls === 'full-disc' || cls === 'stub') return true;
  return (detail.tags || []).includes('unmappable');
}

function firstProbeTarget(nzbXml, mountOpts = {}, candidateName = '', parsedNzb = null) {
  const nzb = parsedNzb || parseNzb(nzbXml);
  const candidates = nzb.files.map((f) => ({
    ...f,
    name: fileNameFromSubject(f.subject),
    bytes: f.segments.reduce((s, x) => s + x.bytes, 0),
  }));
  // Archive posts must probe their first volume. Loose season packs must probe the exact file that
  // mountNzb will select for the requested episode; probing the largest E01 and mounting E05 can
  // otherwise reject a healthy E05 (or bless a missing one) before playback even starts.
  const firstVolume = orderVolumes(candidates)[0] || null;
  const file = firstVolume || pickPrimaryFile(nzb, { ...mountOpts, releaseName: candidateName });
  return {
    msgId: file && file.segments && file.segments[0] && file.segments[0].msgId,
    // A missing loose-pack episode says nothing about the other members in the same NZB. Archive
    // volume failure remains release-wide because every inner episode depends on that volume set.
    episodeScoped: !firstVolume
      && isEpisodeCollectionName(candidateName, mountOpts && mountOpts.wantedEpisode),
  };
}

function firstProbeMsgId(nzbXml, mountOpts = {}, candidateName = '') {
  return firstProbeTarget(nzbXml, mountOpts, candidateName).msgId;
}

// null = nothing to remember. A provider that is down, refusing logins, or out of
// lines says nothing about this post; caching it hid good releases for 6 hours.
// A mount's health for one log line: "blocked (dead piece: …)", "degraded 1/6 missing", "gone".
function describeHealth(vf) {
  if (!vf) return 'mount already gone';
  const h = vf.health || {};
  const parts = [h.verdict || 'unverified'];
  if (Number.isFinite(h.sampled) && h.sampled > 0) parts.push(`${h.missing || 0}/${h.sampled} missing`);
  if (h.inconclusive) parts.push(`${h.inconclusive} inconclusive`);
  if (h.unreachable) parts.push('no provider answered');
  if (h.dead) parts.push(`dead pieces ${h.dead}: ${String(h.reason || '').slice(0, 120)}`);
  if (h.checkedAt) parts.push(`checked ${String(h.checkedAt).slice(11, 19)}`);
  return parts.join(', ');
}

function mountVerdictForError(e) {
  const msg = String((e && e.message) || e || '');
  const code = String((e && e.code) || '');
  if (/\b430\b|no such article|missing article/i.test(msg)) return 'missing';
  if (code === 'NO_PROVIDER' || /^E(CONN|HOST|NET|PIPE|AI_|TIMEDOUT)/.test(code)
      || /unreachable|no usenet provider|ECONN|ETIMEDOUT|socket hang up|(^|[\s:])(480|481|482|502)\s|too many connections|authenticat/i.test(msg)) {
    return null;
  }
  return 'mount-failed';
}

async function probeFirstArticle(pool, msgId, { priority = 'startup', signal = null } = {}) {
  const ac = new AbortController();
  let timer;
  const onAbort = () => ac.abort();
  if (signal) {
    if (signal.aborted) ac.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    return await Promise.race([
      pool.stat(msgId, priority, { signal: ac.signal, throwIfUnreachable: true, parallel: priority === 'startup' })
        .then((ok) => ok ? 'present' : 'missing')
        .catch((e) => {
          if (e && e.code === 'ABORT_ERR') return 'timeout';
          if (e && e.code === 'NO_PROVIDER') return 'unreachable'; // can't reach a provider != article gone
          // Anything else (a 503, a login refusal, an inconclusive mix) is not proof the article is
          // gone, and 'missing' is a release-wide 6h verdict. Let the mount decide.
          return 'error';
        }),
      new Promise((resolve) => {
        timer = setTimeout(() => {
          ac.abort();
          resolve('timeout');
        }, FIRST_ARTICLE_PROBE_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
    ac.abort();
  }
}

// Race a promise against a hard deadline (timer is always cleaned up).
function withDeadline(promise, ms, msg) {
  let t;
  return Promise.race([
    promise,
    new Promise((_, rej) => { t = setTimeout(() => rej(new Error(msg)), ms); }),
  ]).finally(() => clearTimeout(t));
}

class PlaySession {
  constructor(query, candidates) {
    this.id = crypto.randomBytes(6).toString('hex');
    this.query = query;
    this.candidates = candidates; // ranked, best first
    this.cursor = 0;              // next candidate index to try
    this.history = [];            // { name, outcome }
    this.createdAt = Date.now();
    this.lastSeen = this.createdAt;
    this.released = false;
  }
}

const SEARCH_PARTIAL_MS = 60 * 1000; // a hit missing an indexer's answer is retried after a minute
const SEARCH_FRESH_MS = 2 * 60 * 60 * 1000; // a good search stays for an evening; a bad release is a separate 6h verdict
// Brief 148: the normal per-indexer search budget, and the one longer budget a slow indexer gets
// when the search ended with nothing playable. One shared deadline for the whole round.
const INDEXER_SEARCH_MS = 2000;
const SECOND_CHANCE_MS = 8000;
// A round that found nothing new is not repeated for this long, so focus warm-ups of a title
// that is not out yet do not spend more API hits on an indexer that is already struggling.
const SECOND_CHANCE_QUIET_MS = 10 * 60 * 1000;
// A round that did find releases may run again once its search hit has aged out.
const SECOND_CHANCE_HELPED_MS = SEARCH_PARTIAL_MS;
const SECOND_CHANCE_WIDTH = 3; // requests in flight per round, like the widen extras
// Indexer health window for Settings → Indexers: the recent searches, kept in memory only.
const INDEXER_HEALTH_WINDOW_MS = 24 * 60 * 60 * 1000;
const INDEXER_HEALTH_MAX = 200;

// fetchUrl's own deadline/idle texts. Cooling-down, HTTP errors and wrong keys are not timeouts.
function isIndexerTimeoutError(text) {
  return /deadline after \d+ms|deadline exceeded|timeout after \d+ms|\bETIMEDOUT\b/i.test(String(text || ''));
}

class Pipeline {
  constructor({
    pool, verdicts, mounts, indexers = () => [], usage = {}, performance = () => null,
    debridProviders = () => [], sourcePriority = () => 'auto', validateDebridUrl = null, debridHttpFn = null,
    builtInTorrentConfig = null, debridMemory = null, torrentHttpFn = null,
    enforceFeatureSize = false, mountDeadlineMs = MOUNT_DEADLINE_MS, totalMemMb = TOTAL_MEM_MB,
    maxAdvanceMs = MAX_ADVANCE_MS,
    indexerTimeoutMs = INDEXER_SEARCH_MS, secondChanceTimeoutMs = SECOND_CHANCE_MS,
  }) {
    this.pool = pool;             // () => NntpPool (lazy, settings-driven)
    this.verdicts = verdicts;     // VerdictCache
    this.mounts = mounts;         // shared Map(id -> vf) owned by the HTTP server
    this.indexers = indexers;     // () => [{name,url,apikey,type?}]
    this.debridProviders = debridProviders; // () => [{id,type,name,apiKey,enabled,useSearch}]
    this.sourcePriority = sourcePriority;   // () => 'auto' | 'usenet_first' | 'debrid_first' | 'usenet_only' | 'debrid_only'
    this.validateDebridUrl = typeof validateDebridUrl === 'function' ? validateDebridUrl : null;
    this.debridHttpFn = typeof debridHttpFn === 'function' ? debridHttpFn : undefined;
    this.builtInTorrentConfig = builtInTorrentConfig; // () => { enabled, sources } | null
    this.debridMemory = debridMemory || null;         // DebridMemory instance (tiny JSON store)
    this.torrentHttpFn = typeof torrentHttpFn === 'function' ? torrentHttpFn : undefined;
    // Post-mount feature-size floor (reject a 220MB file masquerading as a 2160p movie). OFF by
    // default so the KB-scale mount/seek test fixtures aren't all flagged as stubs; the HTTP server
    // turns it ON for real playback, where releases are GB-scale and a tiny mount IS junk.
    this.enforceFeatureSize = !!enforceFeatureSize;
    // Indexer usage accounting (daily API/grab limits live in the HTTP layer's store):
    // onSearch fires per indexer per actual fan-out (cache hits are free); canGrab/onGrab
    // gate and count NZB downloads (cached NZBs and live-mount reuse never count).
    this.usage = { onSearch: () => {}, onSearchResult: () => {}, canGrab: () => true, onGrab: () => {}, ...usage };
    // Constructor overrides exist so the second-chance tests run in under a second per round.
    this.indexerTimeoutMs = Number.isFinite(indexerTimeoutMs) && indexerTimeoutMs > 0 ? indexerTimeoutMs : INDEXER_SEARCH_MS;
    this.secondChanceTimeoutMs = Number.isFinite(secondChanceTimeoutMs) && secondChanceTimeoutMs > 0 ? secondChanceTimeoutMs : SECOND_CHANCE_MS;
    this._secondChanceInflight = new Map(); // search key -> shared round { promise, consumers, controller }
    this._secondChanceTried = new Map();    // search key -> retry-after time
    this._indexerHealth = new Map();        // indexer name -> [{ at, outcome }]
    this._nzbFailures = new Map();          // indexer name -> [{ at, code }] (NZB download failures)
    this._nzbCooldownUntil = new Map();     // indexer name -> { until, code } (fast-skip dead/quota-hit NZB hosts)
    this.performance = performance; // admin streaming profile: connection fairness + buffers
    // Constructor override exists for deterministic timeout regression tests; production keeps the
    // canonical bounded deadline above.
    this.standbyRetryMs = STANDBY_RETRY_MS;
    this.mountDeadlineMs = Number.isFinite(mountDeadlineMs) && mountDeadlineMs > 0
      ? mountDeadlineMs : MOUNT_DEADLINE_MS;
    this.maxAdvanceMs = Number.isFinite(maxAdvanceMs) && maxAdvanceMs > 0 ? maxAdvanceMs : MAX_ADVANCE_MS;
    this.totalMemMb = Number.isFinite(totalMemMb) && totalMemMb > 0 ? totalMemMb : TOTAL_MEM_MB;
    this._playbackExpiryTimer = null;
    this._playbackExpiryAt = 0;
    this._playbackRuntimeDisposed = false;
    this._allocActiveCount = -1;
    this._allocLastStealAt = 0;
    this.sessions = new Map();    // id -> PlaySession
    this.searchCache = new Map(); // queryKey -> { at, results, errors } (prefetch-on-browse → instant play)
    this.searchInflight = new Map(); // queryKey -> Promise(hit), so Play can join an active prefetch
    this.nzbCache = new Map();    // nzbUrl -> xml (small LRU; replays remount instantly)
    this.parsedNzbCache = new Map(); // nzbUrl -> { xml, parsed } (15-entry LRU; skips re-parsing 50MB NZBs)
    this.nzbInflight = new Map(); // nzbUrl -> Promise(xml), so Play joins detail-page prefetch
    this.prepareInflight = new Map(); // mountIdentity -> shared cancellable mount record
    this.titlePrepareInflight = new Map(); // prepareJobKey -> shared title-level prepare job
    this.prepareFailUntil = new Map(); // prepareJobKey -> Date.now() until we retry a no-playable miss
    this.titlePreparedReady = new Map(); // prepareJobKey -> { vf, candidate, at } after prepare wins
    this.titlePreparedStandby = new Map(); // next-ranked backup mount, warmed during Details
    this.diedForTitle = new Map(); // titleIdentity -> [{ pickKey, name, at }] files that died for that title
    this.mountByUrl = new Map();  // mountIdentity -> mount id (same selected payload reuses instantly)
    this._startupGate = new StartupGate(STARTUP_SLOTS, {
      prepareLimit: () => (this._hasActiveForeignPlayback() ? 1 : STARTUP_SLOTS),
    });
    this._inflightAdvances = 0;
    this._activeFanouts = 0;
    this.metrics = {
      searchCacheHits: 0,
      searchCacheMisses: 0,
      searchInflightJoins: 0,
      searchFanouts: 0,
      searchFanoutMs: 0,
      searchFanoutMaxMs: 0,
      nzbCacheHits: 0,
      nzbInflightJoins: 0,
      nzbFetches: 0,
      nzbPrefetches: 0,
      firstProbePresent: 0,
      firstProbeMissing: 0,
      firstProbeTimeout: 0,
      firstProbeError: 0,
      firstProbeMs: 0,
      firstProbeMaxMs: 0,
      mountAttempts: 0,
      mountSuccesses: 0,
      mountFailures: 0,
      mountMs: 0,
      mountMaxMs: 0,
      healthGateTimeouts: 0,
      healthGateBlocked: 0,
      healthGateResults: 0,
      healthGateMs: 0,
      healthGateMaxMs: 0,
      windowRebalances: 0,
      titlePrepareJoins: 0,
      secondChanceRounds: 0,
      secondChanceJoins: 0,
      secondChanceHelped: 0,
      secondChanceCancelled: 0,
      secondChanceInflight: 0,
    };
  }

  metricsSnapshot() {
    const m = this.metrics;
    const avg = (sum, count) => count ? Math.round(sum / count) : 0;
    const firstProbeCount = m.firstProbePresent + m.firstProbeMissing + m.firstProbeTimeout + m.firstProbeError;
    const healthCount = m.healthGateTimeouts + m.healthGateBlocked + m.healthGateResults;
    return {
      search: {
        cacheHits: m.searchCacheHits,
        cacheMisses: m.searchCacheMisses,
        inflightJoins: m.searchInflightJoins,
        fanouts: m.searchFanouts,
        avgFanoutMs: avg(m.searchFanoutMs, m.searchFanouts),
        maxFanoutMs: m.searchFanoutMaxMs,
      },
      nzb: {
        cacheHits: m.nzbCacheHits,
        inflightJoins: m.nzbInflightJoins,
        fetches: m.nzbFetches,
        prefetches: m.nzbPrefetches,
      },
      firstProbe: {
        present: m.firstProbePresent,
        missing: m.firstProbeMissing,
        timeout: m.firstProbeTimeout,
        error: m.firstProbeError,
        avgMs: avg(m.firstProbeMs, firstProbeCount),
        maxMs: m.firstProbeMaxMs,
      },
      mount: {
        attempts: m.mountAttempts,
        successes: m.mountSuccesses,
        failures: m.mountFailures,
        avgMs: avg(m.mountMs, m.mountAttempts),
        maxMs: m.mountMaxMs,
      },
      prepare: {
        inflightJoins: m.titlePrepareJoins,
      },
      healthGate: {
        timeouts: m.healthGateTimeouts,
        blocked: m.healthGateBlocked,
        results: m.healthGateResults,
        avgMs: avg(m.healthGateMs, healthCount),
        maxMs: m.healthGateMaxMs,
      },
      windowRebalances: m.windowRebalances,
    };
  }

  async _fanoutMeasured(ixs, params, opts = {}) {
    const isSub = !!(opts && opts.subFanout);
    if (!isSub) this._activeFanouts++;
    const competing = Math.max(1, this._activeFanouts);
    const concurrency = competing > 1
      ? Math.max(2, Math.ceil(ixs.length / competing))
      : ixs.length;
    const t0 = Date.now();
    try {
      const out = await fanout(ixs, params, { ...opts, concurrency });
      this._noteIndexerOutcomes(ixs, out);
      return out;
    } finally {
      if (!isSub) this._activeFanouts = Math.max(0, this._activeFanouts - 1);
      const ms = Date.now() - t0;
      this.metrics.searchFanouts++;
      this.metrics.searchFanoutMs += ms;
      this.metrics.searchFanoutMaxMs = Math.max(this.metrics.searchFanoutMaxMs, ms);
    }
  }

  // Per-indexer health for Settings → Indexers (brief 148). In memory only: no disk write on the
  // Play path. "cooling down" is a skipped search, not an answer, so it is not counted.
  _noteIndexerOutcome(name, outcome) {
    if (!name) return;
    const now = Date.now();
    const list = this._indexerHealth.get(name) || [];
    list.push({ at: now, outcome });
    while (list.length > INDEXER_HEALTH_MAX || (list.length && now - list[0].at > INDEXER_HEALTH_WINDOW_MS)) list.shift();
    this._indexerHealth.set(name, list);
    try { this.usage.onSearchResult(name, outcome); } catch {}
  }

  _noteIndexerOutcomes(ixs, out) {
    const failed = new Map();
    for (const e of (out && out.errors) || []) if (e && e.indexer) failed.set(e.indexer, String(e.error || ''));
    for (const ix of ixs || []) {
      if (!ix || !ix.name) continue;
      if (!failed.has(ix.name)) { this._noteIndexerOutcome(ix.name, 'ok'); continue; }
      const text = failed.get(ix.name);
      if (/cooling down after a rate limit/i.test(text)) continue;
      this._noteIndexerOutcome(ix.name, isIndexerTimeoutError(text) ? 'timeout' : 'failed');
    }
  }

  // One NZB download that failed, by its plain code ("HTTP 510", "timeout"), never its text: an
  // error text or link can carry the indexer key. What a code means is the indexer's business.
  _noteNzbFailure(name, e) {
    if (!name) return;
    const text = nzbFailText(e).replace(/^nzb:\s*/, '');
    const now = Date.now();
    const list = this._nzbFailures.get(name) || [];
    list.push({ at: now, code: text.slice(0, 40) || 'failed' });
    while (list.length > INDEXER_HEALTH_MAX || (list.length && now - list[0].at > INDEXER_HEALTH_WINDOW_MS)) list.shift();
    this._nzbFailures.set(name, list);
    // Indexer-wide quota/outage (HTTP 429/510/5xx) or repeated NZB timeouts (2+ in 60s): briefly
    // cool down NZB downloads from this indexer so a 5-candidate walk skips straight to healthy
    // mirrors or cached Debrid in <1s instead of stalling 17-20s retrying the same broken host.
    if (/^HTTP (429|510)$/.test(text)) {
      this._nzbCooldownUntil.set(name, { until: now + 120000, code: text });
    } else if (/^HTTP 5\d\d$/.test(text)) {
      this._nzbCooldownUntil.set(name, { until: now + 60000, code: text });
    } else if (text === 'timeout') {
      const recentTimeouts = list.filter((x) => x.code === 'timeout' && (now - x.at) <= 60000).length;
      if (recentTimeouts >= 2) this._nzbCooldownUntil.set(name, { until: now + 60000, code: 'timeout' });
    }
  }

  _nzbIndexerCooling(name) {
    if (!name || !this._nzbCooldownUntil) return null;
    const rec = this._nzbCooldownUntil.get(name);
    if (!rec) return null;
    if (Date.now() >= rec.until) {
      this._nzbCooldownUntil.delete(name);
      return null;
    }
    return rec;
  }

  indexerHealth(name) {
    const now = Date.now();
    const byCode = new Map();
    for (const x of this._nzbFailures.get(name) || []) {
      if (now - x.at <= INDEXER_HEALTH_WINDOW_MS) byCode.set(x.code, (byCode.get(x.code) || 0) + 1);
    }
    const nzbFailures = [...byCode.entries()].map(([code, count]) => ({ code, count })).sort((a, b) => b.count - a.count);
    const list = (this._indexerHealth.get(name) || []).filter((x) => now - x.at <= INDEXER_HEALTH_WINDOW_MS);
    let timeouts = 0, failures = 0;
    for (const x of list) {
      if (x.outcome === 'timeout') timeouts++;
      else if (x.outcome === 'failed') failures++;
    }
    return { searches: list.length, timeouts, failures, nzbFailures };
  }

  // Brief 148: one second chance for a slow indexer. Called only at the very end of play() or
  // prepare, when even the relaxed and widened searches left nothing playable, so a Play that has a
  // playable result never waits here. `first` is that Play's first search() result. Resolves true
  // when the slow indexers answered with new releases (the search cache now holds the merged hit),
  // false when there is nothing to retry, the round already ran, it was cancelled, or nothing new came.
  async _secondChance(first, { signal = null } = {}) {
    const sc = first && first.secondChance;
    if (!sc || (signal && signal.aborted)) return false;
    const triedUntil = this._secondChanceTried.get(sc.key);
    if (triedUntil && Date.now() < triedUntil) return false;
    if (triedUntil) this._secondChanceTried.delete(sc.key);
    let round = this._secondChanceInflight.get(sc.key);
    if (round) {
      this.metrics.secondChanceJoins++;
    } else {
      const names = new Set((first.errors || [])
        .filter((e) => e && e.indexer && isIndexerTimeoutError(e.error))
        .map((e) => String(e.indexer)));
      if (!names.size) return false;
      let ixs = [];
      try { ixs = this.indexers() || []; } catch { ixs = []; }
      // The 429/503 cooldown still holds: a limited indexer is not asked again.
      const retry = ixs.filter((ix) => ix && names.has(ix.name) && !indexerIsCooling(ix.name));
      if (!retry.length) return false;
      round = this._startSecondChance(sc, retry);
    }
    round.consumers++;
    let onAbort = null;
    const cancelled = new Promise((resolve) => {
      if (!signal) return;
      onAbort = () => resolve('cancelled');
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
    let outcome = null;
    try {
      outcome = await Promise.race([round.promise, cancelled]);
    } finally {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      round.consumers--;
      // Several Plays can share one round. Only the last one leaving stops it.
      if (outcome === 'cancelled' && round.consumers <= 0 && !round.settled) round.controller.abort();
    }
    if (outcome === 'cancelled') {
      this.metrics.secondChanceCancelled++;
      console.log('[search] second chance: cancelled with the Play');
      return false;
    }
    return !!(outcome && outcome.newCount > 0);
  }

  _startSecondChance(sc, retry) {
    const controller = new AbortController();
    const round = { consumers: 0, controller, settled: false, promise: null };
    this.metrics.secondChanceRounds++;
    this.metrics.secondChanceInflight++;
    this._secondChanceInflight.set(sc.key, round);
    round.promise = this._runSecondChance(sc, retry, controller.signal)
      .catch(() => ({ newCount: 0, aborted: controller.signal.aborted }))
      .then((out) => {
        // A cancelled round is not "tried": the next Play may run it.
        if (!out.aborted) {
          this._secondChanceTried.set(sc.key, Date.now() + (out.newCount > 0 ? SECOND_CHANCE_HELPED_MS : SECOND_CHANCE_QUIET_MS));
          if (this._secondChanceTried.size > 200) this._secondChanceTried.delete(this._secondChanceTried.keys().next().value);
        }
        return out;
      })
      .finally(() => {
        round.settled = true;
        this.metrics.secondChanceInflight = Math.max(0, this.metrics.secondChanceInflight - 1);
        if (this._secondChanceInflight.get(sc.key) === round) this._secondChanceInflight.delete(sc.key);
      });
    return round;
  }

  // The same queries as the first search (main, short-title alias, widen extras), only to the
  // indexers that timed out, three at a time each, under ONE shared deadline. Deliberately not
  // through _fanoutMeasured: a long round must not count as a competing fan-out and shrink the
  // indexer width of another title's first search.
  async _runSecondChance(sc, retry, signal) {
    const { params, wanted, wantUhd, widenSearch, hit } = sc;
    const deadlineAt = Date.now() + this.secondChanceTimeoutMs;
    const qualifies = (r) => releaseQualifies(r, wanted, params);
    const jobs = [params];
    const titleQ = shortTitleQuery(params.q, wanted);
    if (titleQ) jobs.push({ q: titleQ });
    const extraJobs = widenSearch === false
      ? (wantUhd && params.q && !/\b(2160p|4k|uhd)\b/i.test(params.q) ? [{ q: `${params.q} 2160p` }] : [])
      : widenSearchJobs(params.q, wanted, { wantUhd, aliases: params.aliases });
    for (const job of extraJobs) {
      const p = { q: job.q };
      if (job.sort) p.sort = job.sort;
      if (job.order) p.order = job.order;
      if (job.minsize) p.minsize = job.minsize;
      jobs.push(p);
    }
    const perIndexer = await Promise.all(retry.map(async (ix) => {
      const t0 = Date.now();
      const rows = [];
      let answered = false;
      let lastError = '';
      const ixJobs = ix && ix.type === 'torznab' ? [params] : jobs;
      let next = 0;
      const worker = async () => {
        while (next < ixJobs.length && !signal.aborted) {
          const job = ixJobs[next++];
          const remaining = deadlineAt - Date.now();
          if (remaining < 100) { lastError = lastError || 'deadline exceeded'; return; }
          this.usage.onSearch(ix.name);
          try {
            rows.push(...await searchIndexer(ix, job, { timeoutMs: remaining, signal }));
            answered = true;
          } catch (e) {
            if (signal.aborted) return;
            lastError = String((e && e.message) || e || 'error');
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(SECOND_CHANCE_WIDTH, ixJobs.length) }, () => worker()));
      return { ix, rows, answered, lastError, ms: Date.now() - t0 };
    }));
    if (signal.aborted) return { newCount: 0, aborted: true };
    let list = (hit.results || []).slice();
    const before = list.length;
    const retried = new Set(retry.map((ix) => ix.name));
    const errors = (hit.errors || []).filter((e) => !(e && retried.has(e.indexer)));
    for (const r of perIndexer) {
      this._noteIndexerOutcome(r.ix.name, r.answered ? 'ok' : (isIndexerTimeoutError(r.lastError) ? 'timeout' : 'failed'));
      const n0 = list.length;
      list = dedupe(mergeQualifiedResults(list, r.rows, qualifies));
      const added = Math.max(0, list.length - n0);
      const line = r.answered
        ? `second chance: ${r.ix.name} answered in ${r.ms} ms, ${added} new release${added === 1 ? '' : 's'}`
        : `second chance: ${r.ix.name} still no answer after ${r.ms} ms`;
      console.log(`[search] ${line}`);
      debug.log('search', line);
      if (!r.answered) errors.push({ indexer: r.ix.name, error: `second chance: ${r.lastError || 'no answer'}` });
    }
    const newCount = Math.max(0, list.length - before);
    if (newCount > 0) {
      const cacheCheckProvs = this._enabledDebridProviders()
        .filter((p) => p.type === 'torbox' || p.type === 'premiumize' || p.type === 'easydebrid');
      if (cacheCheckProvs.length) {
        const unchecked = list
          .filter((r) => r.sourceKind === 'debrid' && r.infoHash && !r.cached && !r._cacheChecked)
          .sort((a, b) => (b.seeders || 0) - (a.seeders || 0))
          .slice(0, 120)
          .map((r) => r.infoHash);
        if (unchecked.length) {
          try {
            const detail = await checkDebridCachedDetailed(cacheCheckProvs, unchecked, {
              timeoutMs: 1200,
              httpFn: this.debridHttpFn,
              signal,
            });
            const checkedHashes = new Set(unchecked.map((h) => String(h).toLowerCase()));
            for (const r of list) {
              if (r.sourceKind !== 'debrid' || !r.infoHash) continue;
              const h = String(r.infoHash).toLowerCase();
              if (!checkedHashes.has(h)) continue;
              const checkedForHash = r._cacheChecked instanceof Set ? new Set(r._cacheChecked) : new Set();
              if (detail.checkedByProvider instanceof Map) {
                for (const [ptype, pset] of detail.checkedByProvider.entries()) {
                  if (pset && pset.has(h)) checkedForHash.add(ptype);
                }
              }
              if (checkedForHash.size) r._cacheChecked = checkedForHash;
              const hitProvs = new Set(r._cachedOn instanceof Set ? r._cachedOn : []);
              for (const [ptype, pset] of detail.byProvider.entries()) {
                if (pset.has(h)) hitProvs.add(ptype);
              }
              if (hitProvs.size) {
                r.cached = true;
                r._cachedOn = hitProvs;
              }
            }
          } catch {}
        }
      }
      this.metrics.secondChanceHelped++;
      const merged = {
        ...hit, at: Date.now(), results: list, errors, skipCache: false,
        partial: errors.some(isTransientSearchError),
      };
      this._rememberSearchHit(sc.key, merged);
      this._rememberSearchHit(sc.titleKey, merged);
    }
    return { newCount, aborted: false };
  }

  _catalogIdentity(params = {}, policy = {}) {
    const clean = (v) => {
      const s = String(v ?? '').trim().toLowerCase();
      return s || '';
    };
    const yrRaw = parseInt(params.year || policy.wantedYear, 10);
    return {
      imdbid: clean(params.imdbid || policy.imdbid),
      tvdbid: clean(params.tvdbid || policy.tvdbid),
      tmdbId: clean(params.tmdbId || policy.catalogTmdbId || policy.tmdbId),
      year: (Number.isInteger(yrRaw) && yrRaw > 1880 && yrRaw < 2100) ? yrRaw : null,
      mediaType: clean(params.mediaType || policy.mediaType),
      originCountry: clean(params.originCountry || policy.originCountry),
    };
  }

  _catalogIdentityConflicts(a, b) {
    if (!a || !b) return false;
    if (a.imdbid && b.imdbid && a.imdbid !== b.imdbid) return true;
    if (a.tvdbid && b.tvdbid && a.tvdbid !== b.tvdbid) return true;
    if (a.tmdbId && b.tmdbId && a.tmdbId !== b.tmdbId) return true;
    if (a.year && b.year && Math.abs(a.year - b.year) > 1) return true;
    if (a.mediaType && b.mediaType && a.mediaType !== b.mediaType) return true;
    if (a.originCountry && b.originCountry && a.originCountry !== b.originCountry) return true;
    return false;
  }

  _hasCatalogIds(params = {}, policy = {}) {
    return !!(params.imdbid || params.tvdbid || params.tmdbId || policy.catalogTmdbId);
  }

  _enrichedSearchParams(params = {}, policy = {}) {
    const yrRaw = parseInt(params.year || policy.wantedYear, 10);
    const year = (Number.isInteger(yrRaw) && yrRaw > 1880 && yrRaw < 2100) ? yrRaw : undefined;
    const tmdbId = params.tmdbId || policy.catalogTmdbId || undefined;
    const mediaType = params.mediaType || policy.mediaType || undefined;
    const originCountry = params.originCountry || policy.originCountry || undefined;
    if (year === params.year && tmdbId === params.tmdbId && mediaType === params.mediaType && originCountry === params.originCountry) {
      return params;
    }
    return { ...params, year, tmdbId, mediaType, originCountry };
  }

  _searchCacheKey(params, opts = {}) {
    const clean = (v) => {
      const s = String(v ?? '').trim();
      return s || undefined;
    };
    const episodePart = (v) => {
      const n = Number(v);
      return Number.isInteger(n) && n > 0 ? String(n) : clean(v);
    };
    const yrRaw = parseInt(params.year, 10);
    return JSON.stringify([
      clean(params.q),
      opts.ignoreCatalogIds ? undefined : clean(params.imdbid),
      opts.ignoreCatalogIds ? undefined : clean(params.tvdbid),
      episodePart(params.season),
      episodePart(params.ep),
      // Catalog year is the remake lock (The Office 2005 vs 2024). Keep it on the key so a
      // yearless search cannot reuse a 2005-filtered hit, or the other way around.
      (Number.isInteger(yrRaw) && yrRaw > 1880 && yrRaw < 2100) ? yrRaw : undefined,
      // A 4K Play fans out an extra 2160p query. Do not reuse a 1080p-only cache hit.
      opts.wantUhd ? 1 : undefined,
      // Aka/original-title queries must not reuse a title-only hit that missed those files.
      (opts.akaQueries && opts.akaQueries.length) ? opts.akaQueries.join('|') : undefined,
      opts.widenSearch === false ? 0 : undefined,
      (() => {
        const dp = this._enabledDebridProviders();
        return dp.length ? dp.map((p) => `${p.type}:${p.useSearch === false ? 0 : 1}`).join(',') : undefined;
      })(),
      opts.ignoreCatalogIds ? undefined : clean(params.tmdbId),
      clean(params.mediaType),
      clean(params.originCountry),
    ]);
  }

  // Title-level prepare job: same search + quality policy. Smash Play joins this instead of
  // opening a second full-width source race on top of the Details warmup.
  _prepareJobKey(params, policy = {}, opts = {}) {
    return JSON.stringify([
      this._searchCacheKey(this._enrichedSearchParams(params, policy), opts),
      this._currentSourcePriority(),
      policy.maxResolutionRank ?? null,
      policy.adminMaxResolutionRank ?? null,
      policy.preferResolutionRank ?? null,
      policy.exactResolutionRank ?? null,
      policy.maxSizeGb4k ?? null,
      policy.maxSizeGb1080 ?? null,
      policy.sizePreferenceGB ?? null,
      policy.lowPowerDevice ? 1 : 0,
      policy.dolbyVision === false ? 0 : (policy.dolbyVision === true ? 1 : null),
      policy.deviceClass || null,
      // A browser without HEVC decode ranks differently (DEV-1): never share its pick with one that has it.
      policy.browserHevc === false ? 0 : null,
      policy.av1Hardware === false ? 0 : null,
      policy.preferredAudioLanguage || null,
      policy.audioPassthrough ? 1 : 0,
      policy.audioDecodesLossless ? 1 : 0,
    ]);
  }

  _findTitlePrepare(params, policy = {}) {
    const key = this._prepareJobKey(params, policy);
    const reqId = this._catalogIdentity(params, policy);
    let rec = this.titlePrepareInflight.get(key);
    if (!rec && this._hasCatalogIds(params, policy)) {
      const cand = this.titlePrepareInflight.get(this._prepareJobKey(params, policy, { ignoreCatalogIds: true }));
      if (cand && !this._catalogIdentityConflicts(reqId, cand.identity)) rec = cand;
    }
    return rec || null;
  }

  _titleIdentity(params = {}, policy = {}) {
    const yrRaw = parseInt(params.year || policy.wantedYear, 10);
    const year = (Number.isInteger(yrRaw) && yrRaw > 1880 && yrRaw < 2100) ? String(yrRaw) : '';
    return [params.q, params.imdbid, params.tvdbid, params.tmdbId || policy.catalogTmdbId, year, params.season, params.ep]
      .map((v) => String(v || '').trim().toLowerCase()).join('|');
  }

  // damaged: the byte check proved the file itself broken, so it is never a backup again.
  _noteDiedForTitle(params, candidate, { damaged = false, policy = {} } = {}) {
    const id = this._titleIdentity(params || {}, policy || {});
    if (!candidate || !id || /^\|+$/.test(id)) return;
    const now = Date.now();
    const list = (this.diedForTitle.get(id) || []).filter((d) => now - d.at < DIED_FOR_TITLE_MS);
    list.push({ pickKey: candidate.pickKey || '', name: candidate.name ? normTitle(candidate.name) : '', at: now, damaged: !!damaged });
    this.diedForTitle.delete(id);
    this.diedForTitle.set(id, list.slice(-8));
    while (this.diedForTitle.size > 200) this.diedForTitle.delete(this.diedForTitle.keys().next().value);
  }

  // false, true (it died for this title) or 'damaged' (the byte check proved the file broken).
  _diedForTitle(params, candidate, policy = {}) {
    if (!candidate) return false;
    const list = this.diedForTitle && (
      this.diedForTitle.get(this._titleIdentity(params || {}, policy || {}))
      || (policy && Object.keys(policy).length ? this.diedForTitle.get(this._titleIdentity(params || {})) : null)
    );
    if (!list) return false;
    const now = Date.now();
    const name = candidate.name ? normTitle(candidate.name) : '';
    const hits = list.filter((d) => now - d.at < DIED_FOR_TITLE_MS
      && ((d.pickKey && d.pickKey === candidate.pickKey) || (d.name && d.name === name)));
    if (!hits.length) return false;
    return hits.some((d) => d.damaged) ? 'damaged' : true;
  }

  // The byte check runs after the switch, so a backup may already be warming on the broken file.
  _onByteCheckVerdict(params, policy, candidate, verdict) {
    if (!verdict || verdict.fault !== 'file' || !candidate) return;
    this._noteDiedForTitle(params, candidate, { damaged: true, policy });
    this._clearTitleStandby(params || {}, policy || {}, candidate.pickKey);
    const targetId = this._titleIdentity(params || {}, policy || {});
    for (const s of this.sessions.values()) {
      if (s && s.standby && s.standby.candidate && s.standby.candidate.pickKey === candidate.pickKey
          && this._titleIdentity(s.query || {}, s.policy || {}) === targetId) s.standby = null;
    }
  }

  // The same order with this title's dead files moved to the end, so they are tried only when
  // nothing else is left.
  _deferDied(params, list, policy = {}) {
    if (!Array.isArray(list) || !this.diedForTitle || !this.diedForTitle.size) return list;
    const keep = [];
    const died = [];
    for (const c of list) (this._diedForTitle(params, c, policy) ? died : keep).push(c);
    return died.length ? [...keep, ...died] : list;
  }

  _isLiveMountHealthy(live, candidate) {
    if (!live || !live.streamable || live._closed) return false;
    if (live._runtimeMismatch) return false;
    if (live.health && live.health.verdict === 'blocked') return false;
    if (typeof live.deadPieceCount === 'function' && live.deadPieceCount() > 0) return false;
    if (candidate) {
      const v = lookupVerdict(this.verdicts, candidate);
      if (v && DEAD_RELEASE_VERDICTS.has(v.verdict)) return false;
    }
    return true;
  }

  _rememberTitlePrepared(params, policy, vf, candidate, opts = {}) {
    if (!vf || !candidate) return;
    const rec = {
      vf, candidate, at: Date.now(),
      titleId: this._titleIdentity(params, policy),
      identity: this._catalogIdentity(params, policy),
      noHigherRank: !!opts.noHigherRank,
    };
    const k1 = this._prepareJobKey(params, policy);
    this.titlePreparedReady.delete(k1);
    this.titlePreparedReady.set(k1, rec);
    if (this._hasCatalogIds(params, policy)) {
      const k2 = this._prepareJobKey(params, policy, { ignoreCatalogIds: true });
      this.titlePreparedReady.delete(k2);
      this.titlePreparedReady.set(k2, rec);
    }
    while (this.titlePreparedReady.size > 64) this.titlePreparedReady.delete(this.titlePreparedReady.keys().next().value);
  }

  // 4K stop → 1080 Play (or the reverse) must drop the other quality's warm mount.
  // Same title, different policy. Leaving both live splits the pool and 502s the new Play.
  forgetMismatchedPrepared(params, policy = {}) {
    const keepKey = this._prepareJobKey(params, policy);
    const titleId = this._titleIdentity(params, policy);
    if (!titleId || /^\|+$/.test(titleId)) return 0;
    const keepRec = this.titlePreparedReady.get(keepKey);
    const keepId = keepRec && keepRec.vf && keepRec.vf.id;
    let dropped = 0;
    for (const [key, rec] of [...this.titlePreparedReady]) {
      if (key === keepKey) continue;
      if ((rec && rec.titleId) !== titleId) continue;
      this.titlePreparedReady.delete(key);
      const vf = rec && rec.vf;
      if (!vf || vf.id === keepId) continue;
      let held = false;
      for (const s of this.sessions.values()) {
        if (s && !s.released && s.currentMountId === vf.id) { held = true; break; }
      }
      if (held) continue;
      try { this.cancelPlaybackWarmups(vf); } catch {}
      try { if (typeof vf.close === 'function') vf.close(); } catch {}
      this.mounts.delete(vf.id);
      for (const [url, id] of this.mountByUrl) if (id === vf.id) this.mountByUrl.delete(url);
      dropped++;
    }
    if (dropped) this.rebalancePlaybackWindows();
    return dropped;
  }

  _standbyKeys(params, policy = {}) {
    const keys = [this._prepareJobKey(params, policy)];
    if (this._hasCatalogIds(params, policy)) keys.push(this._prepareJobKey(params, policy, { ignoreCatalogIds: true }));
    return keys;
  }

  _rememberTitleStandby(params, policy, vf, candidate) {
    if (!vf || !candidate) return;
    const rec = {
      vf, candidate, at: Date.now(),
      titleId: this._titleIdentity(params, policy),
      identity: this._catalogIdentity(params, policy),
    };
    for (const key of this._standbyKeys(params, policy)) {
      this.titlePreparedStandby.delete(key);
      this.titlePreparedStandby.set(key, rec);
    }
    while (this.titlePreparedStandby.size > 64) this.titlePreparedStandby.delete(this.titlePreparedStandby.keys().next().value);
  }

  _findTitleStandby(params, policy = {}) {
    const keys = this._standbyKeys(params, policy);
    const reqId = this._catalogIdentity(params, policy);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      const rec = this.titlePreparedStandby.get(key);
      if (!rec) continue;
      if (i > 0 && this._catalogIdentityConflicts(reqId, rec.identity)) continue;
      const live = rec.vf && rec.vf.id ? this.mounts.get(rec.vf.id) : null;
      if (!this._isLiveMountHealthy(live, rec.candidate)) {
        this.titlePreparedStandby.delete(key);
        continue;
      }
      rec.vf = live;
      return rec;
    }
    return null;
  }

  // The title's warmed copy is the file that just died: drop the record (not the mount, which the
  // session may still hold), so the next prepare warms another copy instead of answering with it.
  _clearTitlePrepared(params, policyOrPickKey, maybePickKey) {
    const hasPolicy = typeof policyOrPickKey === 'object' && policyOrPickKey !== null;
    const policy = hasPolicy ? policyOrPickKey : {};
    const pickKey = hasPolicy ? maybePickKey : policyOrPickKey;
    const titleId = this._titleIdentity(params || {}, policy);
    const bareId = hasPolicy ? this._titleIdentity(params || {}) : null;
    if (!pickKey || !titleId || /^\|+$/.test(titleId)) return;
    for (const [key, rec] of [...this.titlePreparedReady]) {
      const matchId = rec && (rec.titleId === titleId || (bareId && rec.titleId === bareId));
      if (matchId && rec.candidate && rec.candidate.pickKey === pickKey) this.titlePreparedReady.delete(key);
    }
  }

  _clearOtherTitlePrepared(params, policyOrKeepKey, maybeKeepKey) {
    const hasPolicy = typeof policyOrKeepKey === 'object' && policyOrKeepKey !== null;
    const policy = hasPolicy ? policyOrKeepKey : {};
    const keepPickKey = hasPolicy ? maybeKeepKey : policyOrKeepKey;
    const titleId = this._titleIdentity(params || {}, policy);
    const bareId = hasPolicy ? this._titleIdentity(params || {}) : null;
    if (!titleId || /^\|+$/.test(titleId)) return;
    let dropped = 0;
    const dropMountIfUnheld = (vf) => {
      if (!vf || !vf.id) return;
      for (const s of this.sessions.values()) {
        if (s && !s.released && s.currentMountId === vf.id) return;
      }
      try { this.cancelPlaybackWarmups(vf); } catch {}
      try { if (typeof vf.close === 'function') vf.close(); } catch {}
      this.mounts.delete(vf.id);
      for (const [url, id] of this.mountByUrl) if (id === vf.id) this.mountByUrl.delete(url);
      dropped++;
    };
    for (const [key, rec] of [...this.titlePreparedReady]) {
      const matchId = rec && (rec.titleId === titleId || (bareId && rec.titleId === bareId));
      if (matchId && (!keepPickKey || !rec.candidate || rec.candidate.pickKey !== keepPickKey)) {
        this.titlePreparedReady.delete(key);
        dropMountIfUnheld(rec.vf);
      }
    }
    for (const [key, rec] of [...this.titlePreparedStandby]) {
      if (rec && rec.titleId === titleId && (!keepPickKey || !rec.candidate || rec.candidate.pickKey !== keepPickKey)) {
        this.titlePreparedStandby.delete(key);
        dropMountIfUnheld(rec.vf);
      }
    }
    if (dropped) this.rebalancePlaybackWindows();
  }

  prunePreparedMaps() {
    for (const [key, rec] of [...this.titlePreparedReady]) {
      const id = rec && rec.vf && rec.vf.id;
      if (!id || !this.mounts.has(id)) this.titlePreparedReady.delete(key);
    }
    for (const [key, rec] of [...this.titlePreparedStandby]) {
      const id = rec && rec.vf && rec.vf.id;
      if (!id || !this.mounts.has(id)) this.titlePreparedStandby.delete(key);
    }
  }

  _clearTitleStandby(params, policy, pickKey) {
    for (const key of this._standbyKeys(params, policy)) {
      const rec = this.titlePreparedStandby.get(key);
      if (rec && rec.candidate && rec.candidate.pickKey === pickKey) this.titlePreparedStandby.delete(key);
    }
  }

  _hasActiveForeignPlayback(exceptVf = null) {
    const now = Date.now();
    const exceptId = exceptVf && exceptVf.id;
    for (const vf of this.mounts.values()) {
      if (!vf || (exceptId && vf.id === exceptId)) continue;
      if (mountNeedsUsenetShare(vf, now)) return true;
    }
    return false;
  }

  _standbyResolutionRank(candidate) {
    if (!candidate) return null;
    const rank = candidate.attributes && Number.isInteger(candidate.attributes.resolutionRank)
      ? candidate.attributes.resolutionRank
      : parseRelease(candidate.name).resolutionRank;
    return Number.isInteger(rank) ? rank : null;
  }

  // A 4K Details warmup that times out used to park a 1080 leftover under the 4K key.
  // Resume and Start Over then joined that 1080 forever and never raced the real 4K list.
  _preparedFitsPolicy(rec, policy = {}) {
    if (!rec || !rec.candidate) return false;
    if (rec.noHigherRank) return true;
    const want = Number.isInteger(policy.exactResolutionRank) ? policy.exactResolutionRank : null;
    if (want == null) return true;
    const have = this._standbyResolutionRank(rec.candidate);
    return have == null || have === want;
  }

  _rememberPolicyForCandidate(policy = {}, candidate) {
    const have = this._standbyResolutionRank(candidate);
    const exact = Number.isInteger(policy.exactResolutionRank) ? policy.exactResolutionRank : null;
    if (exact == null || have == null || have === exact) return policy;
    const next = { ...policy };
    delete next.exactResolutionRank;
    next.preferResolutionRank = have;
    next.maxResolutionRank = have;
    return next;
  }

  _pickStandbyCandidate(playable, primaryPickKey, primary = null, died = null) {
    // Never speculatively pre-mount a Debrid backup on every Play (wastes RD/TorBox API calls and
    // adds unplayed torrents to cloud storage; a cached Debrid link resolves in <1s on demand).
    let rest = (playable || []).filter((c) => c && c.pickKey && c.pickKey !== primaryPickKey && c.sourceKind !== 'debrid' && c.score > -5000);
    if (!rest.length) return null;
    // A file that just died for this title is the backup only when it is the only other copy, and
    // a file the byte check proved damaged never is.
    if (died) {
      const alive = rest.filter((c) => !died(c));
      rest = alive.length ? alive : rest.filter((c) => died(c) !== 'damaged');
      if (!rest.length) return null;
    }
    const want = this._standbyResolutionRank(primary);
    if (want != null) {
      const same = rest.find((c) => this._standbyResolutionRank(c) === want);
      if (same) return same;
    }
    return rest[0];
  }

  _armStandby(params, policy = {}, mountOpts = {}, playable = [], primaryPickKey, resumeFrac = 0, primary = null, attempt = 0) {
    // When the active stream is Debrid, don't speculatively open Usenet NNTP backup mounts —
    // cached Debrid failover resolves in <1s on demand and avoids pointless 430 noise on Usenet.
    if (primary && primary.sourceKind === 'debrid') return;
    const next = this._pickStandbyCandidate(playable, primaryPickKey, primary, (c) => this._diedForTitle(params, c));
    if (!next) return;
    const existing = this._findTitleStandby(params, policy);
    if (existing && existing.candidate && existing.candidate.pickKey === next.pickKey) {
      if (resumeFrac) this._startPlaybackWarmup(existing.vf, existing.vf._playWin, resumeFrac, {
        hot: this._prepareWarmIsHot(existing.vf),
      });
      return;
    }
    // Same as the next episode: this copy exists for this viewer, so it cannot wait behind their stream.
    debug.log('play', `backup warming "${String(next.name || '').slice(0, 80)}"`);
    this._tryCandidate(next, { ...mountOpts, startupPriority: 'prepare', nextUp: true }).then((res) => {
      debug.log('play', `backup ${res && res.vf && !res.fail ? 'ready' : `failed: ${String((res && res.fail) || 'no mount').slice(0, 100)}`}`);
      if (!res || !res.vf || res.fail) {
        // The player's opening buffer fill leaves no line for 30s. It settles after that, so one
        // failed try right after Play must not leave the whole title with no backup.
        const stoodAside = /waited behind a playing stream/.test(String((res && res.fail) || ''));
        if (stoodAside && attempt < STANDBY_RETRIES) {
          const again = setTimeout(() => {
            const stillPlaying = [...this.sessions.values()].some((s) => !s.released && s.activeCandidate && s.activeCandidate.pickKey === primaryPickKey);
            if (stillPlaying) this._armStandby(params, policy, mountOpts, playable, primaryPickKey, resumeFrac, primary, attempt + 1);
          }, this.standbyRetryMs);
          if (again.unref) again.unref();
        }
        return;
      }
      const prepared = this._findTitlePreparedReady(params, policy);
      if (prepared && prepared.candidate && prepared.candidate.pickKey === next.pickKey) {
        if (!this.mounts.has(res.vf.id) && typeof res.vf.close === 'function') { try { res.vf.close(); } catch {} }
        return;
      }
      // The byte check can prove the file damaged while its warm-up is still mounting.
      if (this._diedForTitle(params, next) === 'damaged') {
        if (!this.mounts.has(res.vf.id) && typeof res.vf.close === 'function') { try { res.vf.close(); } catch {} }
        return;
      }
      res.vf._touched = Date.now();
      if (!mountHasActivePlayback(res.vf)) res.vf._preparedOnly = true;
      if (next.name) res.vf._releaseName = next.name;
      this.mounts.set(res.vf.id, res.vf);
      this.mountByUrl.set(res.vf._mountIdentity || mountIdentity(next, mountOpts), res.vf.id);
      this._rememberTitleStandby(params, policy, res.vf, next);
      this.rebalancePlaybackWindows();
      this._startPlaybackWarmup(res.vf, res.vf._playWin, resumeFrac, {
        hot: this._prepareWarmIsHot(res.vf),
      });
    }).catch(() => {});
  }

  _attachStandby(session, params, policy, mountOpts = {}) {
    if (!session || !session.candidates || session.candidates.length < 2) return;
    const primary = session.activeCandidate && session.activeCandidate.pickKey;
    const ready = this._findTitleStandby(params, policy);
    if (ready && ready.candidate && ready.candidate.pickKey !== primary) {
      session.standby = ready;
    }
    this._armStandby(params, policy, mountOpts, session.candidates, primary, session.query && session.query.resumeFrac, session.activeCandidate);
  }

  _findTitlePreparedReady(params, policy = {}) {
    const keys = [this._prepareJobKey(params, policy)];
    if (this._hasCatalogIds(params, policy)) {
      keys.push(this._prepareJobKey(params, policy, { ignoreCatalogIds: true }));
    }
    const reqId = this._catalogIdentity(params, policy);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      const rec = this.titlePreparedReady.get(key);
      if (!rec) continue;
      if (i > 0 && this._catalogIdentityConflicts(reqId, rec.identity)) continue;
      const live = rec.vf && rec.vf.id ? this.mounts.get(rec.vf.id) : null;
      // Eviction is the TTL. A 3-minute clock used to drop a parked RAM mount while the
      // file was still live, so Resume remounted + re-parsed the NZB (~8s) for no reason.
      if (!live || !live.streamable) {
        this.titlePreparedReady.delete(key);
        continue;
      }
      if (!this._isLiveMountHealthy(live, rec.candidate)) {
        this.titlePreparedReady.delete(key);
        continue;
      }
      if (!this._preparedFitsPolicy(rec, policy)) {
        console.log('[play] skip prepared ' + (rec.candidate && rec.candidate.name || '') + ' (want ' + (policy.exactResolutionRank || '') + ')');
        this.titlePreparedReady.delete(key);
        continue;
      }
      rec.vf = live;
      return rec;
    }
    return null;
  }

  _getFreshSearchHit(key, maxAgeMs = 60000) {
    const hit = this.searchCache.get(key);
    if (!hit) return null;
    // A fan-out where an indexer timed out or errored is missing that indexer's releases. Serving
    // it for the full 2h hid them all evening; retry such a hit after a minute.
    const ageLimit = hit.partial && Number.isFinite(maxAgeMs) ? Math.min(maxAgeMs, SEARCH_PARTIAL_MS) : maxAgeMs;
    if (Number.isFinite(ageLimit) && Date.now() - hit.at > ageLimit) return null;
    // LRU touch: re-insert so the eviction (delete oldest key) drops the genuinely least-recently-USED
    // entry, not the oldest-inserted. A hot replayed title survives a burst of unrelated browses.
    this.searchCache.delete(key); this.searchCache.set(key, hit);
    return hit;
  }

  _rememberSearchHit(key, hit) {
    const hasResults = !!(hit && hit.results && hit.results.length);
    // Never store an empty fan-out. A throttle 0-hit used to cache for 60s so the
    // next Play/Sources retry said "no playable" / "no 1080p lead".
    if (!hasResults) return;
    // Never let a Usenet-only deferred hit overwrite a still-fresh full (Usenet + Debrid) hit.
    const existing = this.searchCache.get(key);
    if (hit.debridDeferred && existing && !existing.debridDeferred && (Date.now() - (existing.at || 0)) < SEARCH_FRESH_MS) {
      return;
    }
    this.searchCache.delete(key);
    this.searchCache.set(key, hit);
    if (this.searchCache.size > 100) this.searchCache.delete(this.searchCache.keys().next().value);
  }

  _rememberNzb(url, xml) {
    this.nzbCache.set(url, xml);
    if (this.nzbCache.size > 15) this.nzbCache.delete(this.nzbCache.keys().next().value);
    if (this.parsedNzbCache && this.parsedNzbCache.has(url)) {
      const prev = this.parsedNzbCache.get(url);
      if (!prev || prev.xml !== xml) this.parsedNzbCache.delete(url);
    }
    const store = getNzbStore();
    if (store) store.put(url, xml);
  }

  _parseNzbCached(url, xml) {
    if (!xml) return null;
    if (url && this.parsedNzbCache) {
      const hit = this.parsedNzbCache.get(url);
      if (hit && hit.xml === xml) {
        this.parsedNzbCache.delete(url);
        this.parsedNzbCache.set(url, hit);
        return hit.parsed;
      }
    }
    const parsed = parseNzb(xml);
    if (url && this.parsedNzbCache) {
      this.parsedNzbCache.set(url, { xml, parsed });
      if (this.parsedNzbCache.size > 15) this.parsedNzbCache.delete(this.parsedNzbCache.keys().next().value);
    }
    return parsed;
  }

  async _cachedNzb(url) {
    let xml = this.nzbCache.get(url);
    if (xml) {
      this.nzbCache.delete(url);
      this.nzbCache.set(url, xml);
      this.metrics.nzbCacheHits++;
      return xml;
    }
    const store = getNzbStore();
    if (!store) return null;
    xml = await store.get(url);
    if (!xml) return null;
    this.nzbCache.set(url, xml);
    if (this.nzbCache.size > 15) this.nzbCache.delete(this.nzbCache.keys().next().value);
    this.metrics.nzbCacheHits++;
    return xml;
  }

  _startNzbFetch(candidate, opts = {}) {
    let pending = this.nzbInflight.get(candidate.nzbUrl);
    if (pending) {
      this.metrics.nzbInflightJoins++;
      return pending;
    }
    if (opts.prefetch) this.metrics.nzbPrefetches++;
    else this.metrics.nzbFetches++;
    const fetchOne = (url) => fetchUrl(url, { timeoutMs: NZB_FETCH_IDLE_MS, deadlineMs: NZB_FETCH_DEADLINE_MS, maxBytes: 100 * 1024 * 1024 })
      .then((r) => {
        const xml = r.body.toString('utf8');
        if (r.status !== 200 || !/<file\b/i.test(xml)) throw new Error(`nzb fetch HTTP ${r.status}`);
        return xml;
      });
    // The same release listed by a second indexer is a spare download link. A dead
    // link on the first indexer must not cost the whole release.
    const sources = [{ url: candidate.nzbUrl, indexer: candidate.indexer }, ...(candidate.mirrors || [])];
    pending = (async () => {
      let lastErr = null;
      let coolErr = null;
      for (const src of sources) {
        if (src !== sources[0] && this.usage && !this.usage.canGrab(src.indexer)) continue;
        const cool = this._nzbIndexerCooling(src.indexer);
        if (cool) {
          if (!coolErr) {
            coolErr = new Error(`nzb indexer cooling down (${cool.code})`);
            coolErr.nzbCooldown = cool.code;
          }
          continue;
        }
        try {
          const xml = await fetchOne(src.url);
          if (src.indexer && this._nzbCooldownUntil) this._nzbCooldownUntil.delete(src.indexer);
          if (src !== sources[0] && this.usage) this.usage.onGrab(src.indexer);
          this._rememberNzb(candidate.nzbUrl, xml);
          return xml;
        } catch (e) {
          lastErr = e;
          // Settings -> Indexers health (lead addition to brief 148): count the failure and its
          // code only.
          this._noteNzbFailure(src.indexer, e);
        }
      }
      throw lastErr || coolErr || new Error('nzb fetch failed');
    })().finally(() => this.nzbInflight.delete(candidate.nzbUrl));
    this.nzbInflight.set(candidate.nzbUrl, pending);
    return pending;
  }

  _streamConnCap(vfOrBig, perf = {}) {
    const vf = (vfOrBig && typeof vfOrBig === 'object') ? vfOrBig : { size: vfOrBig ? 5e9 : 2e9 };
    const custom = perf.connectionMode === 'custom';
    const configured = custom
      ? (streamIsUhd(vf) ? (perf.maxConnPerStream4k || 20) : (perf.maxConnPerStream1080 || 12))
      : autoStreamCap(vf, perf);
    let pressure = 1;
    try {
      const pool = typeof this.pool === 'function' ? this.pool() : this.pool;
      pressure = householdConnPressure(pool && pool.providers);
    } catch {}
    return Math.max(4, Math.floor(configured * pressure));
  }

  _allocateStreamConnections(active, perf, opts = {}) {
    let growFrozen = opts.growFrozen === true;
    try {
      const pool = typeof this.pool === 'function' ? this.pool() : this.pool;
      if (householdConnPressure(pool && pool.providers) < 1) growFrozen = true;
    } catch {}
    const now = Number.isFinite(opts.now) ? opts.now : Date.now();
    const assigned = allocateStreamConnections(active, perf, {
      ...opts,
      now,
      growFrozen,
      lastStealAt: this._allocLastStealAt || 0,
      caps: perf.connectionMode === 'custom'
        ? active.map((vf) => this._streamConnCap(vf, perf))
        : null,
    });
    if (assigned.stole) this._allocLastStealAt = now;
    const out = new Map();
    active.forEach((vf, i) => out.set(vf, assigned[i]));
    return out;
  }

  _playbackWindowFor(vf, activeMounts, perf = this.performance() || {}, assignedReadAhead, activeList) {
    const big = streamIsUhd(vf);
    const siblings = Array.isArray(activeList) && activeList.length ? activeList : null;
    const activeCount = Math.max(1, siblings ? siblings.length : (activeMounts || 1));
    const usable = perf.usableConnections || 0;
    const reserve = perf.reserveConnections || 0;
    const perStreamBudget = usable > reserve ? Math.max(4, Math.floor((usable - reserve) / activeCount)) : Infinity;
    const baseCap = this._streamConnCap(vf, perf);
    const configuredWindow = Number.isFinite(assignedReadAhead)
      ? Math.max(baseCap, Math.floor(assignedReadAhead))
      : baseCap;
    const fairReadAhead = Math.max(4, Math.min(configuredWindow, perStreamBudget));
    const readAhead = Number.isFinite(assignedReadAhead)
      ? Math.max(4, Math.min(configuredWindow, Math.floor(assignedReadAhead)))
      : fairReadAhead;
    const borrowedReserve = reserve > 2 ? Math.floor(reserve / 2) : 0;
    const adaptiveBudget = usable > reserve
      ? Math.max(readAhead, Math.floor((usable - Math.max(1, reserve - borrowedReserve)) / activeCount))
      : readAhead;
    const maxReadAhead = Math.max(readAhead, Math.min(configuredWindow, adaptiveBudget, readAhead + 4));
    const bufferSec = Number(big ? perf.buffer4kSec : perf.buffer1080Sec);
    const hasBufferTarget = Number.isFinite(bufferSec) && bufferSec > 0;
    const fallbackCacheMb = big
      ? Math.max(96, Math.floor(192 / activeCount))
      : Math.max(48, Math.floor(96 / activeCount));
    let cacheMaxBytes = fallbackCacheMb * 1024 * 1024;
    let cacheMax = Math.max(readAhead * 3, big ? 48 : 36);
    if (hasBufferTarget) {
      // The owner setting is in SECONDS, but the VFS retains decoded article bytes — so convert
      // seconds → a byte target using the file's REAL average bitrate (size ÷ probed duration), not
      // a fixed guess. The old fixed 24 Mbps assumption + 384 MB cap badly under-sized high-bitrate
      // 4K (Dolby Vision / HDR10+ ~60-90 Mbps): it held only ~38s regardless of the configured goal,
      // so a brief upstream latency spike drained the buffer and stalled playback every few minutes.
      const durationSec = vf && vf._tracks && Number(vf._tracks.duration) > 0 ? Number(vf._tracks.duration) : 0;
      const measuredMbps = durationSec && vf.size ? ((vf.size * 8) / durationSec) / 1e6 : 0;
      // VBR 4K PEAKS well above its size/duration average (action scenes can be 2-3x the average),
      // so size the buffer for the PEAK — otherwise a high-bitrate sequence drains a buffer that
      // looked deep "on average" (a 35 GB / 3.5 h film averages ~24 Mbps but spikes to ~80). Before
      // the probe lands, use a realistic default; clamp so a bad probe can't zero out or balloon it.
      const avgMbps = measuredMbps || (big ? 45 : 12);
      const streamMbps = Math.max(big ? 45 : 12, Math.min(big ? 120 : 50, avgMbps * (big ? 2.2 : 1.4)));
      const targetMb = Math.ceil((bufferSec * streamMbps) / 8);
      // 200s is the goal. One mount cannot keep ~3 GB on the Node heap — that GC-stalls
      // Play. Cap one stream to ~8% RAM, never above 1536 MB, then split across viewers.
      const minMb = big ? 96 : 48;
      const maxMb = playbackCacheCapMb(big, TOTAL_MEM_MB);
      const totalMb = Math.max(minMb, Math.min(maxMb, targetMb));
      let share = 1 / activeCount;
      if (perf.connectionMode !== 'custom' && siblings && siblings.length > 1) {
        const weights = siblings.map((m) => cacheNeedWeight(m));
        const sum = weights.reduce((a, b) => a + b, 0) || siblings.length;
        const idx = Math.max(0, siblings.indexOf(vf));
        share = (weights[idx] || 1) / sum;
      }
      const perActiveMb = Math.max(big ? 64 : 32, Math.floor(totalMb * share));
      cacheMaxBytes = perActiveMb * 1024 * 1024;
      const firstVolPartSize = Array.isArray(vf.vols)
        ? Number((vf.vols.find((v) => v && Number(v.partSize) > 0) || {}).partSize) || 0
        : 0;
      const segmentBytes = Number(vf.partSize)
        || firstVolPartSize
        || (Array.isArray(vf.segments) && vf.segments.length ? Math.ceil((vf.size || 0) / vf.segments.length) : 0)
        || (Number(vf.segmentCount) > 0 && Number(vf.size) > 0 ? Math.ceil(vf.size / vf.segmentCount) : 0)
        || 750000;
      if (Number.isFinite(segmentBytes) && segmentBytes > 0) {
        cacheMax = Math.max(cacheMax, Math.ceil(cacheMaxBytes / segmentBytes));
      }
    }
    return {
      readAhead,
      maxReadAhead,
      cacheMax,
      cacheMaxBytes,
    };
  }

  _applyPlaybackWindow(vf, activeMounts, perf = this.performance() || {}, assignedReadAhead, activeList) {
    if (!vf) return null;
    const previousCacheMaxBytes = Math.max(1, Number(vf._playWin && vf._playWin.cacheMaxBytes) || Infinity);
    const win = this._playbackWindowFor(vf, activeMounts, perf, assignedReadAhead, activeList);
    if (win.cacheMaxBytes < previousCacheMaxBytes) {
      vf._warmedResumeFrac = null;
      vf._warmedResumeRange = null;
      vf._warmedResumeUrgentRange = null;
      vf._warmedResumeBackRange = null;
      vf._warmedResumeTailRange = null;
      vf._fullHeadWarmedBytes = 0;
      vf._headUrgentWarmedBytes = 0;
      vf._headTailWarmedFrom = null;
      vf._headTailWarmedTo = 0;
      vf._warmedHeadIntervals = [];
      vf._tailWarmedBytes = 0;
      vf._tailEofWarmed = false;
      vf._tailEofWarmedBytes = 0;
      vf._tailBodyWarmedFrom = null;
      vf._tailBodyWarmedTo = 0;
      vf._warmedTailIntervals = [];
      vf._fullHeadWarmed = false;
      vf._fullHeadHot = false;
      vf._playbackWarmupStarted = false;
    }
    for (const v of (vf.vols || [vf])) {
      if (typeof v.applyPlaybackWindow === 'function') v.applyPlaybackWindow(win);
      else {
        v.readAhead = win.readAhead;
        v.maxReadAhead = win.maxReadAhead;
        v.cacheMax = win.cacheMax;
        v.cacheMaxBytes = win.cacheMaxBytes;
        if (typeof v.trimCache === 'function') v.trimCache();
      }
    }
    vf._activePlayWin = win;
    vf._playWin = win;
    return win;
  }

  _preparedCacheTotalBytes() {
    const ramDerived = Math.floor(this.totalMemMb * PREPARED_RAM_FRACTION * 1024 * 1024);
    return Math.min(PREPARED_TOTAL_MAX_BYTES, Math.max(PREPARED_CACHE_BYTES_1080, ramDerived));
  }

  _preparedHouseHasRoom() {
    try {
      const pool = typeof this.pool === 'function' ? this.pool() : this.pool;
      return preparedHouseHasRoom(pool && pool.providers);
    } catch {
      return true;
    }
  }

  _prepareWarmIsHot(exceptVf = null) {
    return this._preparedHouseHasRoom() && !this._hasActiveForeignPlayback(exceptVf);
  }

  // The segment cache is off until the owner turns it on. When it is on, opening
  // the details page (or a Continue Watching card) saves the start, the end, and
  // the resume spot onto disk. Same one-file prepare as before: no second source.
  _warmPreparedDiskWindows(vf, params) {
    const disk = getSegmentDisk();
    if (!disk || !disk.enabled || !vf) return;
    if (!vf._preparedOnly || mountHasActivePlayback(vf)) return;
    this._quietOtherPreparedWarms(vf);
    const frac = Number(params && params.resumeFrac) || 0;
    this._startPlaybackWarmup(vf, vf._playWin, frac, { hot: false });
  }

  _quietOtherPreparedWarms(exceptVf = null) {
    const exceptId = exceptVf && exceptVf.id;
    for (const other of this.mounts.values()) {
      if (!other || (exceptId && other.id === exceptId)) continue;
      if (other._preparedOnly && !mountHasActivePlayback(other)) this.cancelPlaybackWarmups(other);
    }
  }

  _preparedPeekSockets() {
    try {
      const pool = typeof this.pool === 'function' ? this.pool() : this.pool;
      return preparedPeekSockets(pool && pool.providers);
    } catch {
      return PREPARED_PEEK_MAX;
    }
  }

  _applyPreparedWindow(vf, win = {}, aggregateShare = Infinity) {
    if (!vf) return null;
    const aheadCap = this._preparedPeekSockets();
    const wide = aheadCap > PREPARED_PEEK_MIN;
    const activeWin = vf._activePlayWin || win;
    const cap = streamIsUhd(vf)
      ? (wide ? PREPARED_CACHE_BYTES_4K_WIDE : PREPARED_CACHE_BYTES_4K)
      : (wide ? PREPARED_CACHE_BYTES_1080_WIDE : PREPARED_CACHE_BYTES_1080);
    const previousCacheMaxBytes = Math.max(1, Number(vf._playWin && vf._playWin.cacheMaxBytes) || Infinity);
    const prepared = {
      ...activeWin,
      readAhead: Math.min(aheadCap, Math.max(0, Number(activeWin.readAhead) || 0)),
      maxReadAhead: Math.min(aheadCap, Math.max(0, Number(activeWin.maxReadAhead) || 0)),
      cacheMaxBytes: Math.min(cap, Math.max(1, Number(activeWin.cacheMaxBytes) || cap), aggregateShare),
    };
    // A REAL cap shrink can evict the warmed resume interval. Identical prepared reapplication is
    // common during another viewer's Range rebalance and must preserve the short coverage TTL.
    if (prepared.cacheMaxBytes < previousCacheMaxBytes) {
      vf._warmedResumeFrac = null;
      vf._warmedResumeRange = null;
      vf._warmedResumeUrgentRange = null;
      vf._warmedResumeBackRange = null;
      vf._warmedResumeTailRange = null;
      vf._fullHeadWarmedBytes = 0;
      vf._headUrgentWarmedBytes = 0;
      vf._headTailWarmedFrom = null;
      vf._headTailWarmedTo = 0;
      vf._warmedHeadIntervals = [];
      vf._tailWarmedBytes = 0;
      vf._tailEofWarmed = false;
      vf._tailEofWarmedBytes = 0;
      vf._tailBodyWarmedFrom = null;
      vf._tailBodyWarmedTo = 0;
      vf._warmedTailIntervals = [];
      vf._fullHeadWarmed = false;
      vf._fullHeadHot = false;
      vf._playbackWarmupStarted = false;
    }
    for (const v of (vf.vols || [vf])) {
      if (typeof v.applyPlaybackWindow === 'function') v.applyPlaybackWindow(prepared);
      else {
        v.readAhead = prepared.readAhead;
        v.maxReadAhead = prepared.maxReadAhead;
        v.cacheMax = prepared.cacheMax;
        v.cacheMaxBytes = prepared.cacheMaxBytes;
        if (typeof v.trimCache === 'function') v.trimCache();
      }
    }
    vf._playWin = prepared;
    return prepared;
  }

  rebalancePreparedWindows(now = Date.now()) {
    const prepared = [...this.mounts.values()]
      .filter((vf) => vf && vf.streamable && vf._preparedOnly && !mountHasActivePlayback(vf, now));
    if (!prepared.length) return 0;
    const share = Math.max(1, Math.floor(this._preparedCacheTotalBytes() / prepared.length));
    for (const vf of prepared) this._applyPreparedWindow(vf, vf._activePlayWin || vf._playWin || {}, share);
    return prepared.length;
  }

  _startPlaybackWarmup(vf, win, resumeFrac = 0, opts = {}) {
    if (!vf || !vf.streamable || vf.sourceKind === 'debrid' || typeof vf.read !== 'function') return;
    const size = Number(vf.size) || 0;
    if (size <= 0) return;
    const big = streamIsUhd(vf);
    const othersPlaying = [...this.mounts.values()].some((m) => (
      m && m !== vf && m.streamable && mountNeedsUsenetShare(m)
    ));
    const capBytes = Number(win && win.cacheMaxBytes) || 0;
    const warmMb = (big && !othersPlaying) ? 96 : 32;
    const warmBytes = Math.min(size, capBytes || Infinity, warmMb * 1024 * 1024);
    if (!Number.isFinite(warmBytes) || warmBytes <= 0) return;
    const hot = opts && opts.hot === true;
    // Exact sorted disjoint-interval tracker (7th Audit #12): merges ONLY overlapping or touching
    // byte spans so short/partial reads never bridge un-fetched gaps via min/max collapsing.
    const recordWarmedInterval = (list, s, e) => {
      if (!(e > s)) return list;
      const out = [];
      let curS = s;
      let curE = e;
      let inserted = false;
      for (const iv of list) {
        if (iv.end < curS) {
          out.push(iv);
        } else if (iv.start > curE) {
          if (!inserted) { out.push({ start: curS, end: curE }); inserted = true; }
          out.push(iv);
        } else {
          curS = Math.min(curS, iv.start);
          curE = Math.max(curE, iv.end);
        }
      }
      if (!inserted) out.push({ start: curS, end: curE });
      return out.length > 24 ? out.slice(-24) : out;
    };
    const contiguousFrom = (list, origin) => {
      for (const iv of list) {
        if (iv.start <= origin && iv.end > origin) return iv.end;
      }
      return origin;
    };
    const contiguousTo = (list, targetEnd) => {
      for (const iv of list) {
        if (iv.end >= targetEnd && iv.start < targetEnd) return targetEnd - iv.start;
      }
      return 0;
    };
    const rangeCovered = (list, from, to) => {
      if (!(to > from)) return true;
      return list.some((iv) => iv.start <= from && iv.end >= to);
    };
    if (!Array.isArray(vf._warmedHeadIntervals)) vf._warmedHeadIntervals = [];
    if (!Array.isArray(vf._warmedTailIntervals)) vf._warmedTailIntervals = [];
    const recomputeHeadCoverage = () => {
      const contig = contiguousFrom(vf._warmedHeadIntervals, 0);
      vf._fullHeadWarmedBytes = contig;
      vf._headUrgentWarmedBytes = contig;
    };
    const recomputeTailCoverage = () => {
      const contigTail = contiguousTo(vf._warmedTailIntervals, size);
      vf._tailWarmedBytes = contigTail;
      vf._tailEofWarmedBytes = contigTail;
      vf._tailEofWarmed = contigTail > 0;
    };
    const recomputeResumeCoverage = () => {
      const u = vf._warmedResumeUrgentRange;
      if (!u || !(u.end > u.start)) return;
      let cStart = u.start;
      let cEnd = u.end;
      const b = vf._warmedResumeBackRange;
      if (b && b.end >= cStart && b.start < cStart) cStart = b.start;
      const t = vf._warmedResumeTailRange;
      if (t && t.start <= cEnd && t.end > cEnd) cEnd = t.end;
      vf._warmedResumeRange = { start: cStart, end: cEnd, at: Date.now(), hot: !!u.hot, completed: u.completed !== false };
    };
    const warm = (key, from, to, priority = 'readAhead') => {
      if (!(to > from)) return;
      this._cancelPlaybackWarmup(vf, key, { replacing: true });
      if (!(vf._playbackWarmupJobs instanceof Map)) vf._playbackWarmupJobs = new Map();
      const controller = new AbortController();
      const job = { key, from, to, priority, hot, controller, timer: null, promise: null, completed: false };
      const run = () => {
        job.timer = null;
        job.promise = (async () => {
          const warmPriority = priority || 'readAhead';
          let cur = from;
          let yieldRetries = 0;
          let completedLoop = false;
          while (cur < to && !controller.signal.aborted && !vf._closed) {
            try {
              for await (const chunk of vf.read(cur, to, {
                priority: warmPriority,
                signal: controller.signal,
                pin: key === 'resume' || key === 'resume:tail' || key === 'resume:back',
              })) {
                cur += chunk ? chunk.length : 0;
                if (controller.signal.aborted || vf._closed) break;
              }
              completedLoop = true;
              break;
            } catch (err) {
              if (!controller.signal.aborted && !vf._closed && err && err.code === 'ABORT_ERR' && yieldRetries++ < 3) {
                await new Promise((r) => setTimeout(r, 40));
                continue;
              }
              throw err;
            }
          }
          const actualEnd = Math.min(to, cur);
          const full = actualEnd >= to;
          // Credit only exact bytes actually yielded by vf.read (6th Audit #19 + 7th Audit #12):
          // short/partial reads stay disjoint and never claim un-fetched gaps as warm.
          if (!controller.signal.aborted && !vf._closed && completedLoop && actualEnd > from) {
            job.completed = full;
            if (key === 'head' || key === 'head:tail') {
              vf._warmedHeadIntervals = recordWarmedInterval(vf._warmedHeadIntervals, from, actualEnd);
              if (key === 'head' && hot && full) vf._fullHeadHot = true;
              recomputeHeadCoverage();
            } else if (key === 'tail' || key === 'tail:eof') {
              vf._warmedTailIntervals = recordWarmedInterval(vf._warmedTailIntervals, from, actualEnd);
              recomputeTailCoverage();
            } else if (key === 'resume') {
              vf._warmedResumeUrgentRange = { start: from, end: actualEnd, hot: !!(hot && full), completed: full };
              recomputeResumeCoverage();
            } else if (key === 'resume:back') {
              vf._warmedResumeBackRange = { start: from, end: actualEnd };
              recomputeResumeCoverage();
            } else if (key === 'resume:tail') {
              vf._warmedResumeTailRange = { start: from, end: actualEnd };
              recomputeResumeCoverage();
            }
          }
        })().catch(() => {}).finally(() => {
          if (!controller.signal.aborted) controller.abort();
          if (vf._playbackWarmupJobs && vf._playbackWarmupJobs.get(key) === job) {
            vf._playbackWarmupJobs.delete(key);
          }
          if (key === 'resume' && !job.completed && vf._warmedResumeRange && vf._warmedResumeRange.job === job) {
            vf._warmedResumeRange = null;
          }
        });
      };
      vf._playbackWarmupJobs.set(key, job);
      if (key === 'resume') {
        vf._warmedResumeRange = { start: from, end: to, at: Date.now(), hot: !!hot, completed: false, job };
      }
      if (hot) {
        run();
      } else {
        job.timer = setTimeout(run, 150);
        if (job.timer && typeof job.timer.unref === 'function') job.timer.unref();
      }
    };
    const frac = Number(resumeFrac) || 0;
    const resuming = frac > 0.02 && frac < 0.985;
    const jobs = vf._playbackWarmupJobs instanceof Map ? vf._playbackWarmupJobs : null;
    if (!resuming) {
      this._cancelPlaybackWarmup(vf, 'resume');
      this._cancelPlaybackWarmup(vf, 'resume:back');
      this._cancelPlaybackWarmup(vf, 'resume:tail');
      vf._warmedResumeFrac = null;
      vf._warmedResumeRange = null;
      vf._warmedResumeUrgentRange = null;
      vf._warmedResumeBackRange = null;
      vf._warmedResumeTailRange = null;
    }
    if (resuming) {
      const target = Math.max(0, Math.min(size - 1, Math.floor(size * frac)));
      const previous = vf._warmedResumeRange;
      const prevSpan = previous ? Math.max(0, previous.end - previous.start) : 0;
      const safety = Math.max(1, Math.min(Math.floor(warmBytes * 0.1), Math.floor(prevSpan * 0.2)));
      const covered = previous && previous.completed === true && (!hot || previous.hot)
        && Date.now() - (Number(previous.at) || 0) < RESUME_WARM_COVERAGE_TTL_MS
        && target >= previous.start + safety && target < previous.end - safety;
      const activeResume = jobs && jobs.get('resume');
      const activeSpan = activeResume ? Math.max(0, activeResume.to - activeResume.from) : 0;
      const activeSafety = Math.max(1, Math.min(Math.floor(warmBytes * 0.1), Math.floor(activeSpan * 0.2)));
      const activeFresh = !(previous && previous.job === activeResume
        && Date.now() - (Number(previous.at) || 0) >= RESUME_WARM_COVERAGE_TTL_MS);
      const resumeInFlightCovers = !!(activeResume && activeFresh && (!hot || !activeResume.timer) && !activeResume.controller.signal.aborted
        && (!hot || activeResume.hot)
        && target >= activeResume.from + activeSafety && target < activeResume.to - activeSafety);
      if (!covered && !resumeInFlightCovers) {
        vf._warmedResumeFrac = frac;
        vf._warmedResumeUrgentRange = null;
        vf._warmedResumeBackRange = null;
        vf._warmedResumeTailRange = null;
        const back = Math.floor(warmBytes * 0.3); // absorb VBR time→byte drift
        const start = Math.max(0, Math.min(Math.max(0, size - warmBytes), target - back));
        const end = Math.min(size, start + warmBytes);
        if (hot) {
          const urgentSpan = (big ? 16 : 8) * 1024 * 1024;
          const leadBack = Math.floor(urgentSpan * 0.25); // 4 MB (4K) / 2 MB (1080p) before target
          const urgentStart = Math.max(start, Math.min(Math.max(start, end - urgentSpan), target - leadBack));
          const urgentEnd = Math.min(end, urgentStart + urgentSpan);
          warm('resume', urgentStart, urgentEnd, 'seek');
          if (end > urgentEnd) warm('resume:tail', urgentEnd, end, 'readAhead');
          if (urgentStart > start) warm('resume:back', start, urgentStart, 'readAhead');
        } else {
          warm('resume', start, end, 'readAhead');
        }
      }
    }
    const headBytes = resuming ? Math.min(warmBytes, (big ? 16 : 8) * 1024 * 1024) : warmBytes;
    const headUrgentWarmed = Number(vf._headUrgentWarmedBytes) || 0;
    const headWarmedBytes = Number(vf._fullHeadWarmedBytes) || 0;
    const headCovered = headWarmedBytes >= headBytes;
    const activeHead = jobs && jobs.get('head');
    const activeHeadTail = jobs && jobs.get('head:tail');
    const headTailRunning = !!(activeHeadTail && !activeHeadTail.timer && !activeHeadTail.controller.signal.aborted && activeHeadTail.to >= headBytes);
    const fullHeadRunningCold = !!(activeHead && (!hot || !activeHead.timer) && !activeHead.controller.signal.aborted && activeHead.to >= headBytes);
    const tailBytes = Math.min(size, capBytes || Infinity, (big ? 48 : 24) * 1024 * 1024);
    const wantTail = tailBytes > 0 && size - tailBytes > warmBytes;
    const eofSlice = Math.min(tailBytes, 4 * 1024 * 1024);
    const tailEofCovered = !wantTail || (Number(vf._tailEofWarmedBytes) || 0) >= eofSlice;
    const tailCovered = !wantTail || ((Number(vf._tailWarmedBytes) || 0) >= tailBytes && tailEofCovered);
    const activeTail = jobs && jobs.get('tail');
    const activeTailEof = jobs && jobs.get('tail:eof');
    const tailBodyToCheck = size - eofSlice > size - tailBytes ? size - eofSlice : size;
    const tailBodyStartCheck = contiguousFrom(vf._warmedTailIntervals, size - tailBytes);
    const tailNeedFrom = (tailBodyStartCheck > size - tailBytes && tailBodyStartCheck < tailBodyToCheck) ? tailBodyStartCheck : (size - tailBytes);
    const tailRunning = !!(activeTail && (!hot || !activeTail.timer) && !activeTail.controller.signal.aborted
      && activeTail.from <= tailNeedFrom && activeTail.to >= (hot ? tailBodyToCheck : size));
    const tailEofRunning = !!(activeTailEof && (!hot || !activeTailEof.timer) && !activeTailEof.controller.signal.aborted);
    vf._playbackWarmupStarted = true;
    if (hot && !resuming) {
      const urgent = Math.min(headBytes, (big ? 16 : 8) * 1024 * 1024);
      const headUrgentRunning = !!(activeHead && !activeHead.timer && !activeHead.controller.signal.aborted && activeHead.hot && activeHead.to >= urgent);
      if ((headUrgentWarmed < urgent || !vf._fullHeadHot) && !headUrgentRunning) {
        warm('head', 0, urgent, 'startup');
      }
      if (headBytes > urgent && !headCovered && !headTailRunning) {
        warm('head:tail', urgent, headBytes, 'readAhead');
      }
    } else if (hot && resuming) {
      const hdrUrgent = Math.min(headBytes, 4 * 1024 * 1024);
      const hdrRunning = !!(activeHead && !activeHead.timer && !activeHead.controller.signal.aborted && activeHead.hot && activeHead.to >= hdrUrgent);
      if (headUrgentWarmed < hdrUrgent && !hdrRunning) warm('head', 0, hdrUrgent, 'startup');
      if (headBytes > hdrUrgent && !headCovered && !headTailRunning) {
        warm('head:tail', hdrUrgent, headBytes, 'readAhead');
      }
    } else if (!headCovered && !fullHeadRunningCold) {
      warm('head', 0, headBytes, 'readAhead');
    }
    if (!resuming && headCovered) vf._fullHeadWarmed = true;
    if (wantTail && !tailCovered) {
      if (hot) {
        if (eofSlice > 0 && !tailEofCovered && !tailEofRunning) {
          warm('tail:eof', size - eofSlice, size, 'startup');
        }
        const tailBodyTo = size - eofSlice > size - tailBytes ? size - eofSlice : size;
        const tailBodyCovered = rangeCovered(vf._warmedTailIntervals, size - tailBytes, tailBodyTo);
        if (!tailBodyCovered && !tailRunning) {
          // Skip any already-warmed prefix inside the body window so retries fetch only missing gaps.
          const bodyStart = contiguousFrom(vf._warmedTailIntervals, size - tailBytes);
          const reqFrom = (bodyStart > size - tailBytes && bodyStart < tailBodyTo) ? bodyStart : (size - tailBytes);
          warm('tail', reqFrom, tailBodyTo, 'readAhead');
        }
      } else if (!tailRunning) {
        warm('tail', size - tailBytes, size, 'readAhead');
      }
    }
  }

  _cancelPlaybackWarmup(vf, key, { replacing = false } = {}) {
    const jobs = vf && vf._playbackWarmupJobs;
    if (!(jobs instanceof Map)) return false;
    const job = jobs.get(key);
    if (!job) return false;
    jobs.delete(key);
    if (job.timer) clearTimeout(job.timer);
    if (job.controller && !job.controller.signal.aborted) job.controller.abort();
    if (!replacing && !job.completed) {
      if (key === 'head' || key === 'head:tail') {
        vf._fullHeadWarmed = false;
        if (key === 'head') vf._fullHeadHot = false;
      } else if (key === 'resume' || key === 'resume:tail' || key === 'resume:back') {
        vf._warmedResumeFrac = null;
        vf._warmedResumeRange = null;
        vf._warmedResumeUrgentRange = null;
        vf._warmedResumeBackRange = null;
        vf._warmedResumeTailRange = null;
      }
    }
    return true;
  }

  cancelPlaybackWarmups(vf) {
    const jobs = vf && vf._playbackWarmupJobs;
    if (!(jobs instanceof Map)) return 0;
    let cancelled = 0;
    for (const key of [...jobs.keys()]) if (this._cancelPlaybackWarmup(vf, key)) cancelled++;
    return cancelled;
  }

  schedulePlaybackExpiryRebalance(now = Date.now()) {
    if (this._playbackRuntimeDisposed) return null;
    let next = Infinity;
    for (const vf of this.mounts.values()) {
      if (!vf || !vf.streamable || vf._preparedOnly || (Number(vf._activeStreamReads) || 0) > 0) continue;
      const touched = Number(vf._playbackTouched) || 0;
      const expires = touched + ACTIVE_PLAYBACK_GRACE_MS;
      if (touched > 0 && expires > now) next = Math.min(next, expires);
    }
    if (!Number.isFinite(next)) {
      this.clearPlaybackExpiryRebalance();
      return null;
    }
    const due = next + 5; // cross the strict grace boundary even if the timer fires a few ms early
    if (this._playbackExpiryTimer && this._playbackExpiryAt === due) return due;
    this.clearPlaybackExpiryRebalance();
    this._playbackExpiryAt = due;
    this._playbackExpiryTimer = setTimeout(() => {
      this._playbackExpiryTimer = null;
      this._playbackExpiryAt = 0;
      const firedAt = Date.now();
      this.rebalancePlaybackWindows(firedAt);
      this.schedulePlaybackExpiryRebalance(firedAt);
    }, Math.max(1, due - now));
    if (this._playbackExpiryTimer && typeof this._playbackExpiryTimer.unref === 'function') {
      this._playbackExpiryTimer.unref();
    }
    return due;
  }

  clearPlaybackExpiryRebalance() {
    if (this._playbackExpiryTimer) clearTimeout(this._playbackExpiryTimer);
    this._playbackExpiryTimer = null;
    this._playbackExpiryAt = 0;
  }

  disposePlaybackRuntime() {
    this._playbackRuntimeDisposed = true;
    this.clearPlaybackExpiryRebalance();
  }

  _setViewerShares(rows) {
    try {
      const pool = typeof this.pool === 'function' ? this.pool() : this.pool;
      if (pool && typeof pool.setViewerShares === 'function') pool.setViewerShares(rows);
    } catch {}
  }

  _setUsenetOpenCap(n) {
    try {
      const pool = typeof this.pool === 'function' ? this.pool() : this.pool;
      if (pool && typeof pool.setPlaybackOpenCap === 'function') pool.setPlaybackOpenCap(n);
    } catch {}
  }

  rebalancePlaybackWindows(now = Date.now()) {
    const perf = this.performance() || {};
    for (const vf of this.mounts.values()) {
      const touched = Number(vf && vf._playbackTouched) || 0;
      if (vf && vf.streamable && !vf._preparedOnly && (Number(vf._activeStreamReads) || 0) <= 0
          && touched > 0 && now - touched >= ACTIVE_PLAYBACK_GRACE_MS) {
        vf._preparedOnly = true;
        // Nobody is watching this one now. Its head/tail/resume warm must not keep
        // pulling articles while another viewer needs the lines.
        this.cancelPlaybackWarmups(vf);
      }
    }
    const active = [...this.mounts.values()]
      .filter((m) => mountNeedsUsenetShare(m, now));
    const activeCount = Math.max(1, active.length);
    const viewerChanged = this._allocActiveCount !== active.length;
    this._allocActiveCount = active.length;
    const shares = this._allocateStreamConnections(active, perf, { viewerChanged, now });
    let openCap = 0;
    for (const vf of active) openCap += Number(shares.get(vf)) || 0;
    // No movie playing yet: one login for a details-page or Continue Watching
    // check. The admin handful (8–12) starts when someone actually presses Play.
    // 0 used to mean "open the whole plan".
    if (!(openCap > 0)) openCap = 1;
    if (this._startingPlays > 0) openCap = Math.max(openCap, oneViewerOpenCap(perf));
    // Local library mounts are already left out of `active`. They play from disk.
    const shareRows = [];
    for (const vf of active) {
      const lines = Math.max(AUTO_BASE_CONNS, Math.floor(Number(shares.get(vf)) || 0));
      if (vf && vf.id) shareRows.push({ id: vf.id, lines });
    }
    // Tell the pool which 4 lines belong to each person before the open cap
    // pump runs, so read-ahead cannot grab them on the way up.
    this._setViewerShares(shareRows);
    this._setUsenetOpenCap(openCap);
    for (const vf of active) this._applyPlaybackWindow(vf, activeCount, perf, shares.get(vf), active);
    this.rebalancePreparedWindows(now);
    this.metrics.windowRebalances++;
    return active.length;
  }

  _enabledDebridProviders() {
    if (this._currentSourcePriority() === 'usenet_only') return [];
    const raw = typeof this.debridProviders === 'function' ? this.debridProviders() : this.debridProviders;
    return (Array.isArray(raw) ? raw : []).filter((p) => p && p.enabled !== false && p.apiKey);
  }

  _usenetIndexers(ixs) {
    if (this._currentSourcePriority() === 'debrid_only') return [];
    return (Array.isArray(ixs) ? ixs : []).filter((ix) => (ix.type || 'newznab') !== 'torznab');
  }

  _currentSourcePriority() {
    const raw = typeof this.sourcePriority === 'function' ? this.sourcePriority() : this.sourcePriority;
    const v = String(raw || 'auto').toLowerCase();
    return (v === 'usenet_first' || v === 'debrid_first' || v === 'usenet_only' || v === 'debrid_only') ? v : 'auto';
  }

  _builtInTorrentConfig() {
    if (!this.builtInTorrentConfig) return null;
    const raw = typeof this.builtInTorrentConfig === 'function' ? this.builtInTorrentConfig() : this.builtInTorrentConfig;
    if (raw === null || raw === false) return null;
    return normalizeBuiltInTorrentConfig(raw);
  }

  hasBuiltInDebridSearch() {
    if (!this._enabledDebridProviders().length) return false;
    const cfg = this._builtInTorrentConfig();
    return !!(cfg && hasEnabledBuiltInSource(cfg));
  }

  hasSources() {
    const ixs = this.indexers() || [];
    const enabledDebrid = this._enabledDebridProviders();
    const hasNewznab = this._usenetIndexers(ixs).length > 0;
    const hasTorznab = enabledDebrid.length > 0 && ixs.some((ix) => ix.type === 'torznab');
    const hasTorboxSearch = enabledDebrid.some((p) => p.type === 'torbox' && p.useSearch !== false && !!(this.debridHttpFn || p.searchBase));
    return hasNewznab || hasTorznab || hasTorboxSearch || this.hasBuiltInDebridSearch();
  }

  _applySourcePriority(candidates) {
    // Give verified cached Debrid releases, remembered cached packs/cloud items, and
    // cross-source consensus releases modest tie-breaker boosts among equally-scored releases.
    // When every enabled Debrid provider supports instant cache checks and explicitly confirmed
    // a torrent is NOT cached, demote it below verified cached Debrid & healthy Usenet copies.
    const enabledDebrid = this._enabledDebridProviders();
    const enabledTypes = [...new Set(enabledDebrid.map((p) => p.type))];
    const hasUncheckableDebrid = enabledDebrid.some((p) => p.type !== 'torbox' && p.type !== 'premiumize' && p.type !== 'easydebrid');
    const scored = candidates.map((c) => {
      if (c.sourceKind !== 'debrid' || c.score <= -5000) return c;
      // Only penalize as confirmedUncached when EVERY enabled Debrid provider type returned a valid
      // negative verdict for this hash — never penalize when one provider returned 503/timeout (Issue 04).
      const confirmedUncached = !c.cached && !hasUncheckableDebrid && enabledTypes.length > 0
        && c._cacheChecked instanceof Set && enabledTypes.every((t) => c._cacheChecked.has(t));
      if (confirmedUncached) {
        return { ...c, score: c.score - 250 };
      }
      let bonus = 0;
      if (c.cached) bonus += 120;
      if (c.fromMemory || c.fromCloud) bonus += 90;
      const sc = Number(c.sourceCount) || 1;
      const seeds = Number(c.seeders) || 0;
      if (sc >= 3 && seeds >= 10) bonus += 55;
      else if (sc >= 2 && seeds >= 5) bonus += 35;
      return bonus ? { ...c, score: c.score + bonus } : c;
    });
    scored.sort((a, b) => b.score - a.score);
    const mode = this._currentSourcePriority();
    if (mode === 'auto') return scored;
    if (mode === 'usenet_only') return scored.filter((c) => c.sourceKind !== 'debrid');
    if (mode === 'debrid_only') return scored.filter((c) => c.sourceKind === 'debrid');
    const playable = scored.filter((c) => c.score > -5000);
    const rejected = scored.filter((c) => c.score <= -5000);
    const usenet = playable.filter((c) => c.sourceKind !== 'debrid');
    const debrid = playable.filter((c) => c.sourceKind === 'debrid');
    if (mode === 'usenet_first') return [...usenet, ...debrid, ...rejected];
    if (mode === 'debrid_first') return [...debrid, ...usenet, ...rejected];
    return scored;
  }

  async _fetchSearchHit(ixs, params, wanted, timeoutMs, opts = {}) {
    const enabledDebrid = this._enabledDebridProviders();
    const usenetIxs = this._usenetIndexers(ixs);
    const torznabIxs = enabledDebrid.length ? (ixs || []).filter((ix) => ix.type === 'torznab') : [];
    const activeIxs = [...usenetIxs, ...torznabIxs];
    const builtInCfg = enabledDebrid.length ? this._builtInTorrentConfig() : null;
    const useBuiltIn = !!(builtInCfg && hasEnabledBuiltInSource(builtInCfg));
    const torboxSearchProv = (this.debridHttpFn || enabledDebrid.some((p) => p.type === 'torbox' && p.searchBase))
      ? (enabledDebrid.find((p) => p.type === 'torbox' && p.useSearch !== false && (this.debridHttpFn || p.searchBase)) || null)
      : null;
    const cacheCheckProvs = enabledDebrid.filter((p) => p.type === 'torbox' || p.type === 'premiumize' || p.type === 'easydebrid');
    const prio = this._currentSourcePriority();

    const countSearch = (list) => list.forEach((ix) => {
      if (!indexerIsCooling(ix.name)) this.usage.onSearch(ix.name);
    });
    if (activeIxs.length) countSearch(activeIxs); // a real fan-out costs one API hit per non-cooling indexer
    // Start the short-title alias and bounded widening queries IN PARALLEL with the main query so
    // Play does not wait 2s + 2s + 2s when all three are needed. Empty-result fallbacks stay serial.
    const aliasQ = shortTitleQuery(params.q, wanted);
    const idSearch = !!(params.imdbid || params.tvdbid);
    const season = Number(params.season);
    const ep = Number(params.ep);
    const episodeSearch = Number.isInteger(season) && Number.isInteger(ep) && season >= 0 && ep > 0;
    // Branded catalog titles ("Special Ops: Lioness") need the unique half. TMDB now names that
    // show just "Lioness", so there is no alias — but tvsearch+tvdbid still only returns the few
    // ID-tagged Special.Ops.Lioness leftovers. Always pair an id episode search with a plain
    // t=search of the same q so Lioness.S01E01 WEB-DLs actually show up.
    const titleQ = aliasQ || (idSearch && episodeSearch ? params.q : '');
    // Instant local memory lookup (0ms, zero network): remembered cached movies & season packs!
    const memoryRows = (enabledDebrid.length && this.debridMemory)
      ? this.debridMemory.lookup({ imdbId: params.imdbid, season: params.season, ep: params.ep })
      : [];
    const hasDebridSearch = !!(torznabIxs.length || useBuiltIn || torboxSearchProv || memoryRows.length);
    // Symmetric fast paths:
    // - usenet_first: race Usenet first; once Usenet hits, give Debrid one 150ms grace and abort the rest.
    // - debrid_first: race Debrid + cache-check first; skip widened Newznab extras and give Usenet one
    //   150ms grace once cached Debrid hits exist, aborting slow Usenet indexers (Sources drawer and
    //   Usenet rescue still run full Usenet fanout).
    const deferSlowTorznab = !!(usenetIxs.length && prio === 'usenet_first' && !opts.includeAllSources);
    const deferSlowUsenet = !!(usenetIxs.length && prio === 'debrid_first' && !opts.includeAllSources && hasDebridSearch);
    let debridDeferred = false;
    let usenetDeferred = false;
    const usenetT0 = Date.now();
    const usenetCtrl = deferSlowUsenet ? new AbortController() : null;
    const mainP = usenetIxs.length
      ? (deferSlowUsenet
        ? fanout(usenetIxs, params, { timeoutMs: Math.min(timeoutMs, 2000), signal: usenetCtrl.signal })
          .catch(() => ({ results: [], errors: [] }))
        : this._fanoutMeasured(usenetIxs, params, { timeoutMs }))
      : Promise.resolve({ results: [], errors: [] });
    // Torznab scrapers (Prowlarr/Jackett/Tweakio) often need 2.2-5s for multi-tracker fanout.
    // Give them a 6s budget in debrid_first / auto / Debrid-only modes, AND whenever the caller
    // explicitly asks for all sources (Sources drawer, manual pick, or pinned resume). In normal
    // usenet_first auto-play with Usenet indexers configured, run Torznab/built-in Debrid with a
    // cancellable controller so Usenet startup never waits on slow trackers.
    const torznabTimeout = deferSlowTorznab
      ? Math.min(timeoutMs, 2000)
      : Math.max(timeoutMs, 6000);
    const torzT0 = Date.now();
    const torznabCtrl = deferSlowTorznab && torznabIxs.length ? new AbortController() : null;
    const torznabMainP = torznabIxs.length
      ? (deferSlowTorznab
        ? fanout(torznabIxs, params, { timeoutMs: torznabTimeout, signal: torznabCtrl.signal })
          .catch(() => ({ results: [], errors: [] }))
        : this._fanoutMeasured(torznabIxs, params, { timeoutMs: torznabTimeout }))
      : Promise.resolve({ results: [], errors: [] });
    // Featherweight built-in Debrid torrent discovery + tiny Debrid cloud lookup:
    // Run in parallel with a hard ~2s per-source budget. Under usenet_first with Usenet indexers,
    // use an AbortController so Usenet startup pays ~0ms extra once Usenet returns hits.
    const builtInT0 = Date.now();
    const builtInCtrl = (deferSlowTorznab && (useBuiltIn || enabledDebrid.length)) ? new AbortController() : null;
    const builtInSearchP = useBuiltIn
      ? searchBuiltInTorrents(builtInCfg, params, {
        timeoutMs: Math.min(2200, Math.max(1200, Number(timeoutMs) || 2000)),
        signal: builtInCtrl ? builtInCtrl.signal : null,
        httpFn: this.torrentHttpFn,
      }).catch((e) => ({ results: [], errors: [{ indexer: 'Built-in Debrid', error: (e && e.message) || 'search failed' }], cached: false, sourcesQueried: [] }))
      : null;
    // Fast bounded Debrid cloud lookup (60s per-provider cache, ≤1.2s): only run when built-in
    // search is enabled or in Debrid-active setups (skips cleanly in tests without cloud routes).
    const cloudSearchP = (enabledDebrid.length && useBuiltIn)
      ? searchDebridCloud(enabledDebrid, {
        timeoutMs: 1200,
        signal: builtInCtrl ? builtInCtrl.signal : null,
        httpFn: this.debridHttpFn,
      }).catch(() => [])
      : null;
    const torboxCtrl = ((deferSlowTorznab || deferSlowUsenet) && torboxSearchProv) ? new AbortController() : null;
    let torboxSearchP = null;
    if (torboxSearchProv) {
      const tbTimeout = deferSlowTorznab
        ? Math.min(timeoutMs, 2000)
        : Math.max(timeoutMs, 5500);
      const tbT0 = Date.now();
      torboxSearchP = searchTorBox(torboxSearchProv, params, {
        timeoutMs: tbTimeout,
        signal: torboxCtrl ? torboxCtrl.signal : null,
        httpFn: this.debridHttpFn,
      }).then((list) => {
        debug.log('debrid', `search ${torboxSearchProv.name || 'TorBox'} q="${params.q || ''}" imdb=${params.imdbid || '-'} tmdb=${params.tmdbId || '-'} hits=${(list || []).length} ms=${Date.now() - tbT0}`);
        return { results: list || [], errors: [] };
      }).catch((e) => {
        if (torboxCtrl && torboxCtrl.signal.aborted) return { results: [], errors: [] };
        debug.log('debrid', `search ${torboxSearchProv.name || 'TorBox'} failed (${Date.now() - tbT0}ms): ${(e && e.message) || 'search failed'}`);
        return { results: [], errors: [{ indexer: torboxSearchProv.name || 'TorBox', error: e.message || 'search failed' }] };
      });
    }
    const launchUsenetExtras = () => {
      let aP = null;
      if (titleQ && usenetIxs.length) {
        countSearch(usenetIxs);
        const aliasParams = { q: titleQ };
        aP = this._fanoutMeasured(usenetIxs, aliasParams, { timeoutMs, subFanout: true });
      }
      // Yearless + quality + aka run in parallel with the titled search (Newznab only — avoids
      // hammering Torznab/Prowlarr with Newznab-specific size-desc/minsize extras).
      const eJobs = !usenetIxs.length ? [] : (opts.widenSearch === false
        ? (opts.wantUhd && params.q && !/\b(2160p|4k|uhd)\b/i.test(params.q) ? [{ q: `${params.q} 2160p` }] : [])
        : widenSearchJobs(params.q, wanted, { wantUhd: opts.wantUhd, aliases: params.aliases }));
      // Remux + size-desc + yearless first (3 at a time). Firing every extra against every
      // indexer at once froze the local Node process; three bounded workers keep Play moving.
      const eFns = eJobs.map((job) => async () => {
        countSearch(usenetIxs);
        const extraParams = { q: job.q };
        if (job.sort) extraParams.sort = job.sort;
        if (job.order) extraParams.order = job.order;
        if (job.minsize) extraParams.minsize = job.minsize;
        if (episodeSearch && /\b(2160p|1080p)\b/i.test(job.q) && /\be\d{1,3}\b/i.test(job.q)) {
          extraParams.season = season;
          extraParams.ep = ep;
        }
        const hit = await this._fanoutMeasured(usenetIxs, extraParams, { timeoutMs, subFanout: true });
        return { ...hit, silentErrors: !!job.silentErrors };
      });
      const eList = [];
      let eP = null;
      if (eFns.length) {
        let ei = 0;
        const extraLimit = Math.min(3, eFns.length);
        const extraWorker = async () => {
          while (ei < eFns.length) {
            const fn = eFns[ei++];
            eList.push(await fn());
          }
        };
        eP = Promise.all(Array.from({ length: extraLimit }, () => extraWorker()));
      }
      return { aliasP: aP, extraP: eP, extras: eList };
    };
    let aliasP = null;
    let extraP = null;
    let extras = [];
    if (!deferSlowUsenet) {
      ({ aliasP, extraP, extras } = launchUsenetExtras());
    }
    const namedEpisodes = {};
    // Each release name counts once: the widened queries return the same rows again.
    const seenNamed = new Set();
    const noteNamed = (list) => tallyNamedEpisodes((list || []).filter((r) => {
      const n = r && r.name && String(r.name).toLowerCase();
      if (!n || seenNamed.has(n) || !catalogIdentityMatches(r, params)) return false;
      seenNamed.add(n);
      return true;
    }), wanted, params, namedEpisodes);
    // TITLE VERIFICATION — indexers return loosely-related releases; a release only
    // qualifies if its name actually contains the wanted title (and episode/year) AND
    // any indexer IMDb/TVDB tag matches the catalog title. Wrong remake = trust-killer.
    const qualifies = (r) => releaseQualifies(r, wanted, params);
    let results = [];
    let errors = [];
    let cacheCheckDone = false;
    const runDebridCacheCheck = async () => {
      if (cacheCheckDone || !cacheCheckProvs.length || !results.length) return;
      cacheCheckDone = true;
      // Prioritize highest-seeder releases first so the top 120 hashes cover the best copies.
      const uncheckedRows = results
        .filter((r) => r.sourceKind === 'debrid' && r.infoHash && !r.cached)
        .sort((a, b) => (b.seeders || 0) - (a.seeders || 0))
        .slice(0, 120);
      const unchecked = uncheckedRows.map((r) => r.infoHash);
      if (!unchecked.length) return;
      const ccT0 = Date.now();
      const detail = await checkDebridCachedDetailed(cacheCheckProvs, unchecked, {
        timeoutMs: 1200,
        httpFn: this.debridHttpFn,
      });
      debug.log('debrid', `cache-check hashes=${unchecked.length} cached=${detail.cached.size} ms=${Date.now() - ccT0}`);
      const checkedHashes = new Set(unchecked.map((h) => String(h).toLowerCase()));
      for (const r of results) {
        if (r.sourceKind !== 'debrid' || !r.infoHash) continue;
        const h = String(r.infoHash).toLowerCase();
        if (!checkedHashes.has(h)) continue;
        // Only mark providers whose cache-check batch actually returned 2xx for this hash — never
        // blacklist Debrid candidates for 2h when a 1200ms timeout or transient 5xx occurred.
        const verifiedTypes = new Set();
        if (detail.checkedByProvider instanceof Map) {
          for (const [ptype, pchecked] of detail.checkedByProvider.entries()) {
            if (pchecked && pchecked.has(h)) verifiedTypes.add(ptype);
          }
        } else {
          for (const ptype of detail.checkedTypes) verifiedTypes.add(ptype);
        }
        if (verifiedTypes.size) r._cacheChecked = verifiedTypes;
        const hitProvs = new Set();
        for (const [ptype, pset] of detail.byProvider.entries()) {
          if (pset.has(h)) hitProvs.add(ptype);
        }
        if (hitProvs.size) {
          r.cached = true;
          r._cachedOn = hitProvs;
        }
      }
    };
    const mergeDebridSources = (tz, bi, cl, tb) => {
      if (tz) {
        noteNamed(tz.results);
        const tzQualified = (tz.results || []).filter(qualifies);
        debug.log('debrid', `torznab q="${params.q || ''}" imdb=${params.imdbid || '-'} raw=${(tz.results || []).length} qualified=${tzQualified.length} errs=${(tz.errors || []).length} ms=${Date.now() - torzT0}`);
        results = mergeQualifiedResults(results, tz.results, qualifies);
        if (tz.errors && tz.errors.length) errors = errors.concat(tz.errors);
      }
      if (bi) {
        noteNamed(bi.results);
        const biQualified = (bi.results || []).filter(qualifies);
        debug.log('debrid', `built-in q="${params.q || ''}" imdb=${params.imdbid || '-'} raw=${(bi.results || []).length} qualified=${biQualified.length} cached=${!!bi.cached} errs=${(bi.errors || []).length} ms=${Date.now() - builtInT0}`);
        results = mergeQualifiedResults(results, bi.results, qualifies);
        if (bi.errors && bi.errors.length) errors = errors.concat(bi.errors);
      }
      if (Array.isArray(cl) && cl.length) {
        noteNamed(cl);
        results = mergeQualifiedResults(results, cl, qualifies);
      }
      if (tb) {
        noteNamed(tb.results);
        results = mergeQualifiedResults(results, tb.results, qualifies);
        if (tb.errors && tb.errors.length) errors = errors.concat(tb.errors);
      }
    };

    if (deferSlowUsenet) {
      // debrid_first fast path: collect Debrid hits + run instant-cache check FIRST, without
      // blocking 2-3.5s behind slow Newznab indexers and widened Usenet queries.
      if (memoryRows.length) {
        noteNamed(memoryRows);
        results = mergeQualifiedResults(results, memoryRows, qualifies);
      }
      const tzP = torznabIxs.length ? torznabMainP : null;
      let tz = null, bi = null, cl = null, tb = null;
      if (torboxSearchP && (tzP || builtInSearchP)) {
        [tz, bi, cl] = await Promise.all([
          tzP || Promise.resolve(null),
          builtInSearchP || Promise.resolve(null),
          cloudSearchP || Promise.resolve(null),
        ]);
        mergeDebridSources(tz, bi, cl, null);
        if (results.some((r) => r.sourceKind === 'debrid')) {
          let tbTimer = null;
          let tbVal = null;
          await Promise.race([
            torboxSearchP.then((v) => { tbVal = v; }).catch(() => {}),
            new Promise((resolve) => { tbTimer = setTimeout(resolve, 600); }),
          ]);
          clearTimeout(tbTimer);
          tb = tbVal;
          if (!tb && torboxCtrl) torboxCtrl.abort();
        } else {
          tb = await torboxSearchP;
        }
        mergeDebridSources(null, null, null, tb);
      } else {
        [tz, bi, cl, tb] = await Promise.all([
          tzP || Promise.resolve(null),
          builtInSearchP || Promise.resolve(null),
          cloudSearchP || Promise.resolve(null),
          torboxSearchP || Promise.resolve(null),
        ]);
        mergeDebridSources(tz, bi, cl, tb);
      }
      await runDebridCacheCheck();
      const hasUsableDebrid = cacheCheckProvs.length
        ? results.some((r) => r.sourceKind === 'debrid' && r.cached)
        : results.some((r) => r.sourceKind === 'debrid');
      if (hasUsableDebrid) {
        let usenetGraceTimer = null;
        let mainHit = null;
        await Promise.race([
          mainP.then((v) => { mainHit = v; }).catch(() => {}),
          new Promise((resolve) => { usenetGraceTimer = setTimeout(resolve, 150); }),
        ]);
        clearTimeout(usenetGraceTimer);
        if (mainHit) {
          noteNamed(mainHit.results);
          results = mergeQualifiedResults(results, mainHit.results, qualifies);
          if (mainHit.errors && mainHit.errors.length) errors = errors.concat(mainHit.errors);
        } else {
          usenetDeferred = true;
          if (usenetCtrl) usenetCtrl.abort();
          debug.log('debrid', `usenet deferred (debrid_first fast path) q="${params.q || ''}" debridHits=${results.length} ms=${Date.now() - usenetT0}`);
        }
      } else {
        // Debrid had no cached/usable hits: fall back seamlessly to Usenet (including widened extras).
        ({ aliasP, extraP, extras } = launchUsenetExtras());
        const mainHit = await mainP;
        noteNamed(mainHit.results);
        results = mergeQualifiedResults(results, mainHit.results, qualifies);
        if (mainHit.errors && mainHit.errors.length) errors = errors.concat(mainHit.errors);
        if (aliasP) {
          const retry = await aliasP;
          noteNamed(retry.results);
          results = mergeQualifiedResults(results, retry.results, qualifies);
          if (retry.errors && retry.errors.length) errors = errors.concat(retry.errors);
        }
        if (extraP) {
          await extraP;
          for (const extra of extras) {
            noteNamed(extra.results);
            results = mergeQualifiedResults(results, extra.results, qualifies);
            if (extra.errors && extra.errors.length && !extra.silentErrors) errors = errors.concat(extra.errors);
          }
        }
      }
    } else {
      const mainHit = await mainP;
      results = mainHit.results;
      errors = mainHit.errors;
      noteNamed(results);
      results = results.filter(qualifies);
      if (aliasP) {
        const retry = await aliasP;
        noteNamed(retry.results);
        results = mergeQualifiedResults(results, retry.results, qualifies);
        if (retry.errors && retry.errors.length) errors = errors.concat(retry.errors);
      }
      if (extraP) {
        await extraP;
        for (const extra of extras) {
          noteNamed(extra.results);
          results = mergeQualifiedResults(results, extra.results, qualifies);
          if (extra.errors && extra.errors.length && !extra.silentErrors) errors = errors.concat(extra.errors);
        }
      }
      if (memoryRows.length) {
        noteNamed(memoryRows);
        results = mergeQualifiedResults(results, memoryRows, qualifies);
      }
      if (torznabIxs.length || builtInSearchP || cloudSearchP || torboxSearchP) {
        const hasUsenetHits = results.some((r) => r.sourceKind !== 'debrid');
        const tzP = torznabIxs.length ? torznabMainP : null;
        let tz = null, bi = null, cl = null, tb = null;
        if (deferSlowTorznab && hasUsenetHits) {
          // Usenet already delivered healthy hits: collect any Debrid search (Torznab, built-in,
          // cloud, TorBox) that finishes within ONE shared 150ms grace window, and abort the rest so
          // usenet_first pays at most 150ms total instead of stacking timers or waiting 2s on TorBox.
          let graceTimer = null;
          const settled = { tz: null, bi: null, cl: null, tb: null };
          const waiters = [];
          if (tzP) waiters.push(tzP.then((v) => { settled.tz = v; }).catch(() => {}));
          if (builtInSearchP) waiters.push(builtInSearchP.then((v) => { settled.bi = v; }).catch(() => {}));
          if (cloudSearchP) waiters.push(cloudSearchP.then((v) => { settled.cl = v; }).catch(() => {}));
          if (torboxSearchP) waiters.push(torboxSearchP.then((v) => { settled.tb = v; }).catch(() => {}));
          await Promise.race([
            Promise.all(waiters),
            new Promise((resolve) => { graceTimer = setTimeout(resolve, 150); }),
          ]);
          clearTimeout(graceTimer);
          tz = settled.tz; bi = settled.bi; cl = settled.cl; tb = settled.tb;
          if (tzP && !tz && torznabCtrl) {
            debridDeferred = true;
            torznabCtrl.abort();
            debug.log('debrid', `torznab deferred (usenet_first fast path) q="${params.q || ''}" usenetHits=${results.length} ms=${Date.now() - torzT0}`);
          }
          if ((builtInSearchP && !bi) || (cloudSearchP && !cl)) {
            debridDeferred = true;
            if (builtInCtrl) builtInCtrl.abort();
            debug.log('debrid', `built-in search deferred (usenet_first fast path) q="${params.q || ''}" usenetHits=${results.length} ms=${Date.now() - builtInT0}`);
          }
          if (torboxSearchP && !tb) {
            debridDeferred = true;
            if (torboxCtrl) torboxCtrl.abort();
            debug.log('debrid', `torbox search deferred (usenet_first fast path) q="${params.q || ''}" usenetHits=${results.length}`);
          }
        } else {
          [tz, bi, cl, tb] = await Promise.all([
            tzP || Promise.resolve(null),
            builtInSearchP || Promise.resolve(null),
            cloudSearchP || Promise.resolve(null),
            torboxSearchP || Promise.resolve(null),
          ]);
        }
        mergeDebridSources(tz, bi, cl, tb);
      }
    }
    // Skip indexers that already timed out during this search so empty-result fallbacks do not
    // pay another full timeoutMs waiting on an already-hung provider.
    const timedOut = new Set();
    for (const err of errors || []) {
      if (err && err.indexer && isIndexerTimeoutError(err.error)) timedOut.add(err.indexer);
    }
    const retryIxs = usenetDeferred ? [] : activeIxs.filter((ix) => !timedOut.has(ix.name));
    // Fallback: long branded titles ("Brand Name Subtitle SxxEyy") often index under the
    // shorter brand — retry once with a trimmed QUERY, but verify hits against the FULL
    // original title so the shorter search can never surface a different film.
    if (!results.length && retryIxs.length) {
      const words = params.q.split(' ');
      const tail = words.filter((w) => /^(S\d{1,2}E\d{1,3}|s\d{1,2}e\d{1,3}|(19|20)\d{2})$/.test(w));
      const head = words.filter((w) => !tail.includes(w));
      if (head.length > 3) {
        const simpler = [...head.slice(0, 3), ...tail].join(' ');
        countSearch(retryIxs);
        const retry = await this._fanoutMeasured(retryIxs, { ...params, q: simpler }, { timeoutMs });
        const verified = retry.results.filter(qualifies);
        if (verified.length) { results = verified; errors = retry.errors; }
      }
    }
    // Some Newznab providers return worse/no results for imdbid/tvdbid searches even when
    // their plain title index has the release. Fall back to q-only, but keep the same strict
    // title verifier so catalog identity improves precision without making old films vanish.
    if (!results.length && retryIxs.length && (params.imdbid || params.tvdbid)) {
      const titleOnly = { ...params };
      delete titleOnly.imdbid;
      delete titleOnly.tvdbid;
      countSearch(retryIxs);
      const retry = await this._fanoutMeasured(retryIxs, titleOnly, { timeoutMs });
      const verified = retry.results.filter(qualifies);
      if (verified.length) { results = verified; errors = retry.errors; }
    }
    // Usenet-first rescue: if Usenet found nothing AND Torznab was trimmed to 2s, give Torznab
    // one 6s rescue query so titles missing from Usenet still play via Debrid.
    if (!results.length && torznabIxs.length && torznabTimeout < 6000) {
      const rzT0 = Date.now();
      const tzRescue = await this._fanoutMeasured(torznabIxs, params, { timeoutMs: 6000 });
      noteNamed(tzRescue.results);
      const tzQ = (tzRescue.results || []).filter(qualifies);
      debug.log('debrid', `torznab-rescue q="${params.q || ''}" raw=${(tzRescue.results || []).length} qualified=${tzQ.length} ms=${Date.now() - rzT0}`);
      results = mergeQualifiedResults(results, tzRescue.results, qualifies);
      if (tzRescue.errors && tzRescue.errors.length) errors = errors.concat(tzRescue.errors);
    }
    // Fast bounded instant-cache check for Torznab hashes (TorBox / Premiumize / EasyDebrid, ≤1200ms).
    // Skip when usenet_first fast-path already has Usenet hits (never skip when includeAllSources is requested).
    const skipCacheCheck = this._currentSourcePriority() === 'usenet_first'
      && !opts.includeAllSources
      && results.some((r) => r.sourceKind !== 'debrid');
    if (!skipCacheCheck) await runDebridCacheCheck();
    // A thin titled page plus failed remux/size-desc extras must not cache for 60s —
    // the next Play would replay "no sources" while the indexer is already healthy.
    const extraFailed = extras.length
      && extras.every((e) => !(e.results && e.results.length) && (e.errors && e.errors.length));
    const skipCache = extraFailed && results.length < 4;
    return { at: Date.now(), results, errors, skipCache, namedEpisodes, debridDeferred, usenetDeferred, partial: !!(errors && errors.some(isTransientSearchError)) };
  }

  // Search + rank only (powers the Sources drawer). Applies cached verdict adjustments.
  async search(params, policy = {}, { timeoutMs, allowStale = false, widenSearch = true, includeAllSources = false, bypassCache = false } = {}) {
    if (!(Number.isFinite(timeoutMs) && timeoutMs > 0)) timeoutMs = this.indexerTimeoutMs;
    const ixs = this.indexers();
    const enabledDebrid = this._enabledDebridProviders();
    const hasNewznab = this._usenetIndexers(ixs).length > 0;
    const hasTorznab = enabledDebrid.length > 0 && ixs.some((ix) => ix.type === 'torznab');
    const hasTorboxSearch = enabledDebrid.some((p) => p.type === 'torbox' && p.useSearch !== false && !!(this.debridHttpFn || p.searchBase));
    const hasBuiltInDebrid = this.hasBuiltInDebridSearch();
    if (!hasNewznab && !hasTorznab && !hasTorboxSearch && !hasBuiltInDebrid) {
      const mode = this._currentSourcePriority();
      if (mode === 'debrid_only') throw new Error('Debrid only mode is enabled, but no Debrid account or search source is active');
      if (mode === 'usenet_only') throw new Error('Usenet only mode is enabled, but no Usenet indexers are configured');
      const err = new Error('no indexers configured');
      err.status = 503;
      throw err;
    }
    // Scene names never carry punctuation — "Tom Clancy's Jack Ryan: Ghost War" must reach
    // the indexer as "Tom Clancys Jack Ryan Ghost War" or it finds nothing. Hyphens split into
    // spaces too: "Spider-Noir" found nothing while "Spider Noir" matched 30 releases.
    const origParams = params;
    const origPolicy = policy;
    // Keep the original punctuation for matching ("Law & Order" also matches
    // "Law.and.Order"). Only sanitize the query sent to the indexer.
    const wanted = this._buildWanted(params, policy, { widenSearch });
    params = { ...params, q: sanitizeIndexerQuery(episodeQueryFor(params)) };
    if (params.q && !policy.wantedTitle) policy = { ...policy, wantedTitle: params.q };
    // TV episode context for scoring: a whole-season PACK must not be size-cap-disqualified — only ONE
    // episode streams from it (it's still size-SHAPED, so it stays a low-ranked fallback below singles).
    // Scoped to episode requests; movies/season-less searches never get wantedEpisode → unaffected.
    { const _we = wantedEpisodeOf(params); if (_we) policy = { ...policy, wantedEpisode: _we }; }
    // The matcher accepts ±1 year (regional release-date drift); scoring should still PREFER the
    // exact year so a re-release/adjacent-year duplicate never outranks the true title on a tie.
    if (wanted && wanted.year) {
      policy = { ...policy, wantedYear: wanted.year };
      params = { ...params, year: wanted.year };
    }
    const wantUhd = policy.exactResolutionRank === 4 || policy.preferResolutionRank === 4;
    const extraQueries = widenSearch === false
      ? []
      : widenSearchQueries(params.q, wanted, { wantUhd, aliases: params.aliases });
    const akaQueries = extraQueries.length ? extraQueries.concat(['size-desc']) : extraQueries;
    const explicitPick = !!(params.pickKey || params.pick) && !params.pinnedResume;
    const hasPickTarget = !!(params.pickKey || params.pick);
    const matchesPick = (r) => !!r && ((params.pickKey && candidateKey(r) === params.pickKey) || (params.pick && r.name === params.pick));
    const needAllSources = !!(includeAllSources || explicitPick);
    const cacheParams = this._enrichedSearchParams(params, policy);
    const reqId = this._catalogIdentity(cacheParams, policy);
    const hasIds = this._hasCatalogIds(cacheParams, policy);
    const key = this._searchCacheKey(cacheParams, { wantUhd, akaQueries, widenSearch });
    const titleKey = this._searchCacheKey(cacheParams, { ignoreCatalogIds: true, wantUhd, akaQueries, widenSearch });
    const maxAgeMs = allowStale ? Number.POSITIVE_INFINITY : SEARCH_FRESH_MS;
    let fromCache = false;
    let hit = bypassCache ? null : this._getFreshSearchHit(key, maxAgeMs);
    if (!hit && !bypassCache && hasIds) {
      const cand = this._getFreshSearchHit(titleKey, maxAgeMs);
      if (cand && !this._catalogIdentityConflicts(reqId, cand.identity)) {
        hit = cand;
        this._rememberSearchHit(key, hit);
      }
    }
    // Never reuse a Usenet-only or Debrid-only fast-path cache hit when the caller needs all
    // sources (Sources drawer or manual pick), or when sourcePriority switched to the deferred side.
    // For a pinned resume, reuse a fast-path hit in 0ms if the pinned release is ALREADY inside it;
    // only fetch all sources when the pin is missing.
    const prio = this._currentSourcePriority();
    let fetchAll = needAllSources;
    const hitNeedsRefetch = (h) => {
      if (!h) return false;
      if (h.debridDeferred) {
        if (needAllSources || prio === 'debrid_first' || prio === 'debrid_only') return true;
        if (params.pinnedResume && hasPickTarget && !(h.results || []).some(matchesPick)) {
          fetchAll = true;
          return true;
        }
      }
      if (h.usenetDeferred) {
        if (needAllSources || prio === 'usenet_first' || prio === 'usenet_only') return true;
        if (params.pinnedResume && hasPickTarget && !(h.results || []).some(matchesPick)) {
          fetchAll = true;
          return true;
        }
      }
      return false;
    };
    if (hit && hitNeedsRefetch(hit)) hit = null;
    // Cross-wantUhd keys: wantUhd=true runs a strict superset of wantUhd=false (adds only 2160p
    // widening on Newznab). Coalescing wantUhd=false (e.g. checkAvailability) onto a fresh or
    // in-flight wantUhd=true search eliminates duplicate concurrent fanouts on every Detail page.
    const altExtra = widenSearch === false ? [] : widenSearchQueries(params.q, wanted, { wantUhd: !wantUhd, aliases: params.aliases });
    const altAka = altExtra.length ? altExtra.concat(['size-desc']) : altExtra;
    const altKey = this._searchCacheKey(cacheParams, { wantUhd: !wantUhd, akaQueries: altAka, widenSearch });
    const altTitleKey = this._searchCacheKey(cacheParams, { ignoreCatalogIds: true, wantUhd: !wantUhd, akaQueries: altAka, widenSearch });
    const lookupAltHit = (ageMs = Number.POSITIVE_INFINITY) => {
      const exact = this._getFreshSearchHit(altKey, ageMs);
      if (exact) return exact;
      if (!hasIds) return null;
      const cand = this._getFreshSearchHit(altTitleKey, ageMs);
      return (cand && !this._catalogIdentityConflicts(reqId, cand.identity)) ? cand : null;
    };
    if (!hit && !wantUhd && !bypassCache) {
      const uhdHit = lookupAltHit(maxAgeMs);
      if (uhdHit && !hitNeedsRefetch(uhdHit)) hit = uhdHit;
    }
    // Cross-wantUhd 0ms fast path: if the user picked a 1080p release from a 4K Sources drawer (or
    // vice versa), check the opposite wantUhd cache BEFORE firing a 2-6s live search.
    if (!hit && hasPickTarget && !bypassCache) {
      const altHit = lookupAltHit();
      if (altHit && (!needAllSources || (!altHit.debridDeferred && !altHit.usenetDeferred)) && (altHit.results || []).some(matchesPick)) {
        hit = altHit;
      }
    }
    if (hit) {
      fromCache = true;
      this.metrics.searchCacheHits++;
    } else {
      this.metrics.searchCacheMisses++;
      if (params.pinnedResume && hasPickTarget && !fetchAll) fetchAll = true;
      const canDeferEitherSide = (prio === 'usenet_first' || prio === 'debrid_first')
        && hasNewznab && (hasTorznab || hasTorboxSearch || hasBuiltInDebrid);
      const useAllBucket = fetchAll && canDeferEitherSide;
      const inflightKey = useAllBucket ? `${key}|all` : key;
      const inflightTitleKey = useAllBucket ? `${titleKey}|all` : titleKey;
      let pending = this.searchInflight.get(inflightKey);
      let pendingKey = inflightKey;
      if (!pending && hasIds) {
        const candPending = this.searchInflight.get(inflightTitleKey);
        if (candPending && !this._catalogIdentityConflicts(reqId, candPending.identity)) {
          pending = candPending;
          pendingKey = inflightTitleKey;
        }
      }
      if (!pending && !wantUhd) {
        const uhdInflightKey = useAllBucket ? `${altKey}|all` : altKey;
        const uhdInflightTitleKey = useAllBucket ? `${altTitleKey}|all` : altTitleKey;
        let uhdPending = this.searchInflight.get(uhdInflightKey);
        if (!uhdPending && hasIds) {
          const candUhd = this.searchInflight.get(uhdInflightTitleKey);
          if (candUhd && !this._catalogIdentityConflicts(reqId, candUhd.identity)) uhdPending = candUhd;
        }
        pending = uhdPending || null;
        if (pending) pendingKey = uhdInflightKey;
      }
      if (pending) this.metrics.searchInflightJoins++;
      if (!pending) {
        pending = this._fetchSearchHit(ixs, params, wanted, timeoutMs, { wantUhd, widenSearch, includeAllSources: fetchAll })
          .then((fresh) => {
            if (fresh && typeof fresh === 'object') fresh.identity = reqId;
            if (!fresh.skipCache) {
              this._rememberSearchHit(key, fresh);
              this._rememberSearchHit(titleKey, fresh);
            }
            return fresh;
          })
          .finally(() => this.searchInflight.delete(inflightKey));
        pending.identity = reqId;
        this.searchInflight.set(inflightKey, pending);
      }
      hit = await pending;
      if (pendingKey !== inflightKey) this._rememberSearchHit(key, hit);
    }
    const { errors } = hit;
    // Re-filter on every use. Detail warmup is title-only and can cache a remake next to
    // the original; Play with catalog year/IMDb must drop the other version from that hit.
    let results = (hit.results || []).filter((r) => releaseQualifies(r, wanted, params));
    // Manual Sources pick across quality tiers: if the primary hit didn't have the tapped release,
    // also merge the opposite wantUhd cache hit so the exact tapped candidate is still found.
    if (hasPickTarget && !results.some(matchesPick)) {
      const altHit = lookupAltHit();
      if (altHit && Array.isArray(altHit.results) && altHit.results.length) {
        results = mergeQualifiedResults(results, altHit.results, (r) => releaseQualifies(r, wanted, params));
      }
    }
    // A wrong-number hit may still contain excellent-looking untitled releases.
    // Only the confirmed retry should spend a grab while following a title mismatch.
    const tmdbE = policy.tmdbEpisode && Number(policy.tmdbEpisode.e);
    const named = hit.namedEpisodes || {};
    const confirmed = !!(tmdbE && named[tmdbE]);
    const evidence = tmdbE && !policy._episodeEvidenceRetry ? episodeNumberEvidence(named, tmdbE) : null;
    const canPrefetch = !evidence && (!policy._episodeEvidenceRetry || confirmed);
    // An hour-long TMDB episode that releases post as two files (Friends "The One with the Proposal").
    // One name with the full title and "1" proves it. Part 2 must carry the title too: an untitled file
    // with the next number could be the next episode.
    const laterPart = Number(policy.episodePartIndex) > 1;
    const isPart2 = Number(policy.hourLongMin) > 0 && laterPart;
    const numbered = (r) => { const info = episodeInfo(r && r.name, Number(params.season), Number(params.ep)); return info.matched && !info.multiple; };
    const twoFiles = Number(policy.hourLongMin) > 0 && (isPart2 ? confirmed
      : results.some((r) => numbered(r) && episodeOrder.namesFirstPart(r.name, policy.episodeTitle)));
    if (isPart2 && !confirmed) return { candidates: [], errors, confirmed, named, fromCache };
    // Deep prefetch: warm the TOP candidate's NZB in the background while the user is still
    // looking at the title page. Track it per quality policy: warming the 1080p top pick
    // must not prevent a later 4K toggle from warming the UHD top pick too.
    const prefetchKey = JSON.stringify([
      policy.maxResolutionRank ?? null,
      policy.preferResolutionRank ?? null,
      policy.exactResolutionRank ?? null,
      policy.maxSizeGb4k ?? null,
      policy.maxSizeGb1080 ?? null,
      policy.sizePreferenceGB ?? null,
      policy.lowPowerDevice ? 1 : 0,
      policy.dolbyVision === false ? 0 : (policy.dolbyVision === true ? 1 : null),
      policy.deviceClass || null,
      policy.browserHevc === false ? 0 : null, // DEV-1: warm the top pick FOR this browser too
    ]);
    if (!hit.prefetchedKeys) hit.prefetchedKeys = new Set();
    if (canPrefetch && !hit.prefetchedKeys.has(prefetchKey)) {
      hit.prefetchedKeys.add(prefetchKey);
      const top = this._applySourcePriority(rankReleases(results.map((r) => ({ ...r })), policy))
        .find((c) => c.score > -5000);
      if (top && top.sourceKind !== 'debrid' && !this.nzbCache.has(top.nzbUrl) && this.usage.canGrab(top.indexer)) {
        this.usage.onGrab(top.indexer);
        this._startNzbFetch(top, { prefetch: true }).catch(() => {});
      }
    }
    const enriched = results.map((r) => {
      let v = lookupVerdict(this.verdicts, r, policy.catalogTmdbId);
      const half = twoFiles && numbered(r);
      // Older versions measured half an episode against the whole hour and remembered it as a wrong film.
      if (half && v && v.verdict === 'wrong-runtime') v = null;
      return {
        ...r,
        ...(half ? { splitPart: { ep: Number(params.ep) } } : {}),
        streamClass: cachedStreamClass(v),
        health: v ? (v.verdict === 'ok' ? 'verified' : v.verdict) : undefined,
        ...(v && v.verdict === 'wrong-runtime' && v.detail ? { runtimeMismatch: { fileMin: v.detail.fileMin, titleMin: v.detail.titleMin } } : {}),
      };
    });
    let candidates = this._applySourcePriority(rankReleases(enriched, policy))
      .map((c) => ({ ...c, pickKey: candidateKey(c) }));
    // TMDB and release numbering differ (brief 127): the results for this number name a different
    // TMDB episode ("S06E15.Sabre" for TMDB S06E15 "The Manager and the Salesman"). Follow the names:
    // search the number they point to, up to 4 hops (two merged two-parters before the episode need
    // more than one: E05 names TMDB E03, E07 names E04, E08 names E04 again, E09 is the one). Keep a
    // number only when its own names confirm the chosen episode.
    if (evidence) {
      const tried = new Set([Number(origParams.ep)]);
      let at = Number(origParams.ep);
      // A later part has a known number; following the names would lead back to part 1.
      let step = laterPart ? null : evidence;
      for (let hop = 0; hop < 4 && step; hop++) {
        const next = at + step.delta;
        if (!Number.isInteger(next) || next < 1 || tried.has(next)) break;
        tried.add(next);
        const retry = await this.search({ ...origParams, ep: next, epTo: undefined },
          { ...origPolicy, _episodeEvidenceRetry: true }, { timeoutMs, allowStale, widenSearch });
        const retryOwn = Number(retry.named && retry.named[tmdbE]) || 0;
        const origOwn = Number(named[tmdbE]) || 0;
        if (retry.confirmed && retry.candidates.length && retryOwn > origOwn) {
          const releaseEpisode = { s: Number(origParams.season), e: next };
          debug.log('search', `episode numbering: release S${releaseEpisode.s}E${Number(origParams.ep)} names TMDB E${evidence.named}, release E${next} is TMDB E${tmdbE}`);
          return {
            candidates: retry.candidates.map((c) => ({ ...c, releaseEpisode })),
            errors: retry.errors, confirmed: true, named,
            episodeNumbering: { from: Number(origParams.ep), to: next, evidence: evidence.named },
          };
        }
        at = next;
        step = episodeNumberEvidence(retry.named, tmdbE);
      }
      // No number confirmed the chosen episode, but the names clearly say this number is another one.
      // Its untitled copies are that same other episode: they stay listed in Sources with the reason,
      // and Play does not start them for this episode (it reports no source instead of a wrong one).
      if (evidence.strong && !evidence.ownCount) candidates = candidates.map((c) => ({ ...c, score: Math.min(c.score, -9000), reasons: [...(c.reasons || []), `episode-number names TMDB E${evidence.named}`] }));
    }
    // What a second-chance round needs to re-ask a slow indexer the same queries and merge the
    // answer into this very hit (brief 148). In memory only; never sent to a client.
    const secondChance = { key, titleKey, hit, params, wanted, wantUhd, widenSearch };
    return { candidates, errors, confirmed, named, secondChance, fromCache };
  }

  // The mounted file's probed duration does not fit this catalog title's runtime: remember it
  // for THIS title (30 days — the file will not change), so the next Play/Sources for the title
  // skips every copy of that release, while the release stays perfectly valid for its own title.
  recordRuntimeMismatch(candidate, tmdbId, mismatch) {
    if (!candidate || !mismatch) return false;
    const keys = runtimeVerdictKeys(candidate, tmdbId);
    if (!keys.length) return false;
    for (const k of keys) this.verdicts.set(k, 'wrong-runtime', { ...mismatch, name: String(candidate.name || '').slice(0, 160) }, { ttlMs: RUNTIME_VERDICT_TTL_MS });
    this.metrics.runtimeMismatches = (this.metrics.runtimeMismatches || 0) + 1;
    return true;
  }

  // True when at least one external audiobook search/download source (Usenet indexer or
  // built-in Debrid torrent search) is configured. Servers without external sources still
  // serve free public-domain (LibriVox / Internet Archive) audiobooks cleanly.
  hasAudiobookSources() {
    const ixs = this._usenetIndexers(this.indexers() || []);
    if (ixs.length > 0) return true;
    const enabledDebrid = this._enabledDebridProviders();
    const builtInCfg = enabledDebrid.length ? this._builtInTorrentConfig() : null;
    return !!(builtInCfg && hasEnabledBuiltInSource(builtInCfg));
  }

  // Audiobook search: same indexer fan-out + verdict-cache + NZB machinery as video, but with the
  // Audio>Audiobook newznab category, the book-aware verifier, and the audiobook scorer. params:
  // { title, author, region, cat }. Returns { candidates, errors } shaped like search().
  async searchAudiobook(params = {}, { timeoutMs = 2500 } = {}) {
    const ixs = this._usenetIndexers(this.indexers() || []);
    const enabledDebrid = this._enabledDebridProviders();
    const builtInCfg = enabledDebrid.length ? this._builtInTorrentConfig() : null;
    const useBuiltInDebrid = !!(builtInCfg && hasEnabledBuiltInSource(builtInCfg));
    if (!ixs.length && !useBuiltInDebrid) {
      const mode = this._currentSourcePriority();
      if (mode === 'debrid_only') throw new Error('Debrid only mode is enabled, but no Debrid account or search source is active');
      if (mode === 'usenet_only') throw new Error('Usenet only mode is enabled, but no Usenet indexers are configured');
      const err = new Error('no indexers configured');
      err.status = 503;
      throw err;
    }
    const title = String(params.title || '').trim();
    if (!title) throw new Error('title required');
    const author = String(params.author || '').trim();
    const wanted = parseWantedBook(title, author);
    const sanitize = (s) => foldDiacritics(String(s || '')).replace(/['’`]/g, '').replace(/[:&,!?./\\()\[\]\-_;]+/g, ' ').replace(/\s+/g, ' ').trim();
    const cat = params.cat || '3030'; // 3030 = Newznab Audio>Audiobook; admins override via params.cat.
    const qShortTitle = sanitize(wanted.shortTitle || title);
    const qTitle = sanitize(title);
    const qSurnameShort = sanitize(`${wanted.surname || author} ${qShortTitle}`).trim() || qShortTitle;
    const qFull = sanitize(`${author} ${qShortTitle}`).trim() || qShortTitle;
    const strategies = [];
    const addStrat = (q, c) => {
      if (!q) return;
      if (strategies.some((s) => s.q === q && s.cat === c)) return;
      strategies.push({ q, cat: c });
    };
    addStrat(qSurnameShort, cat);
    addStrat(qShortTitle, cat);
    if (cat === '3030') addStrat(qSurnameShort, '3000');
    addStrat(qSurnameShort, undefined);
    if (qFull !== qSurnameShort) addStrat(qFull, cat);
    if (qTitle !== qShortTitle) addStrat(qTitle, cat);
    const verified = [];
    const seenUrls = new Set();
    let lastErrors = [];
    const enrichOne = (r) => {
      const v = lookupVerdict(this.verdicts, r);
      return { ...r, health: v ? (v.verdict === 'ok' ? 'verified' : v.verdict) : undefined };
    };
    const pushVerified = (list) => {
      for (const r of list || []) {
        if (!bookMatches(r.name, wanted)) continue;
        const k = (r.sourceKind === 'debrid' && r.infoHash) ? `debrid:${String(r.infoHash).toLowerCase()}` : (r.nzbUrl || r.guid || r.name);
        if (seenUrls.has(k)) continue;
        seenUrls.add(k);
        verified.push(enrichOne(r));
      }
    };
    // Kick off lightweight built-in Debrid audiobook search (Knaben Audio/Audiobook + APIBay cat=102,
    // zero Torznab) in parallel with Usenet. Under usenet_first, defer/abort it if Usenet hits cleanly.
    const prio = this._currentSourcePriority();
    const deferDebrid = !!(ixs.length && prio === 'usenet_first');
    const biCtrl = (deferDebrid && useBuiltInDebrid) ? new AbortController() : null;
    const builtInAbP = useBuiltInDebrid
      ? searchBuiltInTorrents(builtInCfg, { q: qSurnameShort, mediaType: 'audiobook' }, {
        timeoutMs: Math.min(2200, Math.max(1200, Number(timeoutMs) || 2000)),
        signal: biCtrl ? biCtrl.signal : null,
        httpFn: this.torrentHttpFn,
      }).catch(() => ({ results: [], errors: [] }))
      : null;

    if (ixs.length) {
      for (const strat of strategies) {
        const key = JSON.stringify(['ab', strat.q, strat.cat || '']);
        let hit = this._getFreshSearchHit(key);
        if (hit) { this.metrics.searchCacheHits++; }
        else {
          this.metrics.searchCacheMisses++;
          let pending = this.searchInflight.get(key);
          if (pending) this.metrics.searchInflightJoins++;
          if (!pending) {
            const searchParams = { q: strat.q };
            if (strat.cat) searchParams.cat = strat.cat;
            pending = (async () => {
              ixs.forEach((ix) => { if (!indexerIsCooling(ix.name)) this.usage.onSearch(ix.name); });
              const { results, errors } = await this._fanoutMeasured(ixs, searchParams, { timeoutMs });
              return { at: Date.now(), results, errors };
            })().finally(() => this.searchInflight.delete(key));
            this.searchInflight.set(key, pending);
          }
          hit = await pending;
          this._rememberSearchHit(key, hit);
        }
        lastErrors = hit.errors;
        pushVerified(hit.results);
        if (verified.some((r) => scoreAudiobook(r).score > -5000)) break;
      }
    }

    if (builtInAbP) {
      const hasUsenetPlayable = verified.some((r) => r.sourceKind !== 'debrid' && scoreAudiobook(r).score > -5000);
      let bi = null;
      if (deferDebrid && hasUsenetPlayable) {
        let gt = null;
        bi = await Promise.race([builtInAbP, new Promise((res) => { gt = setTimeout(() => res(null), 150); })]);
        clearTimeout(gt);
        if (!bi && biCtrl) biCtrl.abort();
      } else {
        bi = await builtInAbP;
      }
      if (bi && bi.results && bi.results.length) {
        pushVerified(bi.results);
      } else if (!verified.length && qShortTitle && qShortTitle !== qSurnameShort) {
        const bi2 = await searchBuiltInTorrents(builtInCfg, { q: qShortTitle, mediaType: 'audiobook' }, {
          timeoutMs: Math.min(2000, Number(timeoutMs) || 2000),
          httpFn: this.torrentHttpFn,
        }).catch(() => ({ results: [], errors: [] }));
        pushVerified(bi2.results);
      }
      // Instant cache check for Debrid audiobook candidates when cache-checkable providers exist
      const cacheCheckProvs = enabledDebrid.filter((p) => p.type === 'torbox' || p.type === 'premiumize' || p.type === 'easydebrid');
      const skipCc = prio === 'usenet_first' && hasUsenetPlayable;
      if (cacheCheckProvs.length && !skipCc) {
        const unchecked = verified.filter((r) => r.sourceKind === 'debrid' && r.infoHash && !r.cached).map((r) => r.infoHash).slice(0, 60);
        if (unchecked.length) {
          const detail = await checkDebridCachedDetailed(cacheCheckProvs, unchecked, { timeoutMs: 1200, httpFn: this.debridHttpFn });
          const checkedSet = new Set(unchecked.map((h) => String(h).toLowerCase()));
          for (const r of verified) {
            if (r.sourceKind !== 'debrid' || !r.infoHash) continue;
            const h = String(r.infoHash).toLowerCase();
            if (!checkedSet.has(h)) continue;
            const verifiedTypes = new Set();
            for (const [ptype, pchecked] of detail.checkedByProvider.entries()) {
              if (pchecked && pchecked.has(h)) verifiedTypes.add(ptype);
            }
            if (verifiedTypes.size) r._cacheChecked = verifiedTypes;
            const hitProvs = new Set();
            for (const [ptype, pset] of detail.byProvider.entries()) if (pset.has(h)) hitProvs.add(ptype);
            if (hitProvs.size) { r.cached = true; r._cachedOn = hitProvs; }
          }
        }
      }
    }

    const ranked = this._applySourcePriority(rankAudiobooks(verified));
    return {
      candidates: ranked.map((c) => ({ ...c, pickKey: candidateKey(c) })),
      errors: lastErrors,
    };
  }

  // Cheap availability probe: is this book available on Usenet or built-in Debrid?
  async isAvailable(params = {}, { timeoutMs = 3000 } = {}) {
    const title = String(params.title || '').trim();
    if (!title) return false;
    const ixs = this._usenetIndexers(this.indexers() || []);
    const enabledDebrid = this._enabledDebridProviders();
    const builtInCfg = enabledDebrid.length ? this._builtInTorrentConfig() : null;
    const useBuiltInDebrid = !!(builtInCfg && hasEnabledBuiltInSource(builtInCfg));
    if (!ixs.length && !useBuiltInDebrid) return false;
    const author = String(params.author || '').trim();
    const wanted = parseWantedBook(title, author);
    const sanitize = (s) => foldDiacritics(String(s || '')).replace(/['’`]/g, '').replace(/[:&,!?./\\()\[\]\-_;]+/g, ' ').replace(/\s+/g, ' ').trim();
    const qShort = sanitize(wanted.shortTitle || title);
    const q = sanitize(`${wanted.surname || author} ${qShort}`).trim() || qShort;
    const isPlayable = (r) => bookMatches(r.name, wanted)
      && !parseAudiobook(r.name || '').ebookOnly
      && !unstreamableContainer(r.name || '')
      && scoreAudiobook(r).score > -5000;
    if (ixs.length) {
      const runProbe = async (cat) => {
        const key = JSON.stringify(['abavail', q, cat || '']);
        let hit = this._getFreshSearchHit(key);
        if (!hit) {
          let pending = this.searchInflight.get(key);
          if (!pending) {
            pending = (async () => {
              ixs.forEach((ix) => { if (!indexerIsCooling(ix.name)) this.usage.onSearch(ix.name); });
              const searchParams = cat ? { q, cat } : { q };
              const { results, errors } = await this._fanoutMeasured(ixs, searchParams, { timeoutMs });
              return { at: Date.now(), results, errors };
            })().finally(() => this.searchInflight.delete(key));
            this.searchInflight.set(key, pending);
          }
          hit = await pending;
          this._rememberSearchHit(key, hit);
        }
        return hit;
      };
      const audioHit = await runProbe('3030,3000');
      if (audioHit.results.some(isPlayable)) return true;
      const anyHit = await runProbe(undefined);
      if (anyHit.results.some(isPlayable)) return true;
      if (!useBuiltInDebrid && !audioHit.results.length && !anyHit.results.length
        && Array.isArray(anyHit.errors) && anyHit.errors.length >= ixs.length) {
        throw new Error('indexers unavailable');
      }
    }
    if (useBuiltInDebrid) {
      const bi = await searchBuiltInTorrents(builtInCfg, { q, mediaType: 'audiobook' }, {
        timeoutMs: Math.min(2000, Number(timeoutMs) || 2000),
        httpFn: this.torrentHttpFn,
      }).catch(() => ({ results: [] }));
      if ((bi.results || []).some(isPlayable)) return true;
    }
    return false;
  }

  _recordVerdict(candidate, verdict, detail = {}) {
    // A clean STAT sample is not evidence about a file that already failed while someone was
    // watching it: the next mount of the same NZB passes the same sample and used to overwrite
    // the demotion, so the next Play picked the file that froze at 26:03 again.
    if (verdict === 'verified') {
      const prior = this.verdicts.get(nzbVerdictKey(candidate.nzbUrl));
      if (prior && (prior.verdict === 'playback-failed' || prior.verdict === 'blocked')) return;
    }
    this.verdicts.set(nzbVerdictKey(candidate.nzbUrl), verdict, detail);
    // unmappable is "this NZB's extents failed", not "the release name is 7z". Title-keying
    // it made every FLUX/NTb copy of that name unplayable for the verdict TTL.
    if (!skipTitleVerdict(verdict, detail)) {
      this.verdicts.set('t:' + normTitle(candidate.name), verdict, detail);
    }
    const fp = DEAD_RELEASE_VERDICTS.has(verdict) && releaseFingerprint(candidate);
    if (fp) this.verdicts.set(fp, verdict, detail);
  }

  // Mid-play abandon: always demote THIS nzb so the next warmup skips it. Title/fingerprint
  // stay movie-only so one episode stall cannot blacklist a season pack's siblings.
  _recordPlaybackFailed(candidate, { episodeScoped = false } = {}) {
    if (!candidate || !this.verdicts) return;
    // Counted for diagnostics only. It stays a demotion (-800), never `blocked`: a client-reported
    // failure can come from one bad Wi-Fi or throttled line, and `blocked` is a house-wide 6 h skip
    // (for a season pack, every episode in it).
    const key = nzbVerdictKey(candidate.nzbUrl);
    const prior = this.verdicts.get(key);
    const count = ((prior && prior.verdict === 'playback-failed' && prior.detail && prior.detail.count) || 0) + 1;
    this.verdicts.set(key, 'playback-failed', { stage: 'recovery-advance', count });
    if (!episodeScoped) {
      this.verdicts.set('t:' + normTitle(candidate.name), 'playback-failed', { stage: 'recovery-advance' });
    }
  }

  // Try one candidate: fetch NZB → mount → gate. Returns { vf } or { fail: reason }.
  async _tryCandidate(candidate, mountOpts = {}) {
    // Found at a different release number than TMDB's (brief 127): a pack must open that file.
    if (candidate && candidate.releaseEpisode) mountOpts = { ...mountOpts, wantedEpisode: candidate.releaseEpisode };
    const identity = mountIdentity(candidate, mountOpts);
    const consumerSignal = mountOpts && mountOpts.signal;
    if (consumerSignal && consumerSignal.aborted) return { fail: 'cancelled: source race loser' };
    const fp = releaseFingerprint(candidate);
    const deadFp = fp && this.verdicts.get(fp);
    if (deadFp && DEAD_RELEASE_VERDICTS.has(deadFp.verdict)) {
      return { fail: `${deadFp.verdict}: same usenet post already known dead` };
    }
    // Live-mount reuse: replays and multi-user plays of the same release skip everything.
    const liveId = this.mountByUrl.get(identity);
    if (liveId) {
      const live = this.mounts.get(liveId);
      if (live && !live._closed) {
        // A mount that already holds an unreadable piece is not a source: re-joining it re-serves
        // the same dead spot. Skip it so this Play picks another source.
        const deadLive = live._runtimeMismatch || (live.health && live.health.verdict === 'blocked')
          || (typeof live.deadPieceCount === 'function' && live.deadPieceCount() > 0);
        // The same NZB would mount again and die at the same piece (it failed on every provider),
        // and detaching the mount would leave other viewers on it running a second copy. Skip it.
        if (deadLive) return { fail: 'blocked: live mount holds an unreadable piece' };
        if (live.streamable) {
          live._touched = Date.now();
          if (candidate.name) live._releaseName = candidate.name;
          return { vf: live };
        }
      }
      this.mountByUrl.delete(identity);
    }
    let record = this.prepareInflight.get(identity);
    // A last consumer may cancel the shared master while its non-cancellable indexer NZB fetch is
    // still unwinding. A later Play must not join that already-doomed record; it may safely reuse
    // the independent NZB fetch, then create a fresh mount controller of its own.
    if (record && !record.settled && record.controller.signal.aborted) {
      if (this.prepareInflight.get(identity) === record) this.prepareInflight.delete(identity);
      record = null;
    }
    // A warm-up that stood aside for a viewer has BODYs parked on the background lane, and the
    // pool never re-ranks a queued request: a Play joining it waited out the 30 s mount deadline.
    // Cancel the guess (queued work leaves the queue, on-wire articles drain) and mount on startup.
    if (record && !record.settled && record.preemptible && record.yielded && mountOpts.startupPriority !== 'prepare') {
      try { record.controller.abort(); } catch {}
      if (this.prepareInflight.get(identity) === record) this.prepareInflight.delete(identity);
      record = null;
    }
    if (!record) {
      const controller = new AbortController();
      record = {
        controller, consumers: 0, settled: false, promise: null, preemptible: mountOpts.startupPriority === 'prepare',
        // Who waits on this mount, by start-slot priority. Its gate request carries the highest one.
        wants: { prepare: 0, hedge: 0, play: 0 },
        gate: { priority: gatePriorityOf(mountOpts.startupPriority), setPriority: null },
      };
      // A Play stuck behind a full startup gate may cancel this run — but only while every caller
      // still attached is a background prepare. Once a real Play joins the record it is protected.
      const runOpts = {
        ...mountOpts,
        signal: controller.signal,
        gateRequest: record.gate,
        preempt: () => { if (record.preemptible && !record.settled) controller.abort(); },
        canPreempt: () => record.preemptible && !record.settled, // false once a Play or hedge joined it
        // While only background prepares hold this mount and someone else is watching, its BODYs
        // ride the background lane: a guess must never outrank a viewer's playback or read-ahead.
        // A Play that joins (preemptible goes false) lifts every later fetch back to startup.
        startupLane: () => {
          if (!record.preemptible || record.settled || !this._hasActiveForeignPlayback()) return 'startup';
          record.yielded = true;
          return warmUpLane(mountOpts);
        },
        yieldedToViewer: () => record.yielded === true,
      };
      record.promise = Promise.resolve()
        .then(() => this._tryCandidateFresh(candidate, runOpts))
        .then((result) => {
          if (result && result.vf && !result.fail) {
            result.vf._mountIdentity = identity;
            result.vf._sharedConsumers = record.consumers;
          }
          return result;
        })
        .finally(() => {
          record.settled = true;
          if (this.prepareInflight.get(identity) === record) this.prepareInflight.delete(identity);
        });
      this.prepareInflight.set(identity, record);
    }

    // Every play/prepare caller is a consumer of the shared mount. A hedged loser may detach at
    // once; the underlying startup work is aborted only when NO other caller still needs it. This
    // releases startup-priority NNTP work without breaking a concurrent play that joined the same
    // prepared mount.
    record.consumers++;
    if (mountOpts.startupPriority !== 'prepare') record.preemptible = false;
    const want = gatePriorityOf(mountOpts.startupPriority);
    record.wants[want]++;
    this._retargetRecordGate(record);
    let released = false;
    let removeAbort = () => {};
    const release = () => {
      if (released) return;
      released = true;
      removeAbort();
      record.consumers = Math.max(0, record.consumers - 1);
      record.wants[want] = Math.max(0, record.wants[want] - 1);
      if (!record.settled && record.consumers > 0) this._retargetRecordGate(record);
      if (!record.settled && record.consumers === 0 && !record.controller.signal.aborted) {
        record.controller.abort();
      }
    };
    if (!consumerSignal) {
      try { return await record.promise; }
      finally { release(); }
    }
    const cancelled = new Promise((resolve) => {
      const onAbort = () => {
        // Detach synchronously with the hedge decision so the shared master controller (when this is
        // its last consumer) releases the NNTP startup request before the winner is returned.
        release();
        resolve({ fail: 'cancelled: source race loser' });
      };
      consumerSignal.addEventListener('abort', onAbort, { once: true });
      removeAbort = () => consumerSignal.removeEventListener('abort', onAbort);
    });
    try { return await Promise.race([record.promise, cancelled]); }
    finally { release(); }
  }

  // A shared mount waits for a start slot at the priority of the most urgent caller attached to it.
  // A viewer's Play that joins a Details/next-episode warm-up still waiting in line takes the Play's
  // place in line (and, like any Play, may stop one speculative warm-up to get a slot). When that
  // Play leaves again before a slot came, the request drops back to the front of the warm-up line.
  _retargetRecordGate(record) {
    const w = record.wants;
    const top = w.play > 0 ? 'play' : (w.hedge > 0 ? 'hedge' : (w.prepare > 0 ? 'prepare' : null));
    if (!top || top === record.gate.priority) return;
    const was = record.gate.priority;
    record.gate.priority = top;
    const moved = typeof record.gate.setPriority === 'function' ? record.gate.setPriority(top) : null;
    if (moved === 'queued' && GATE_RANK[top] > GATE_RANK[was]) {
      const g = this._startupGate;
      const waiting = g.playWait.length + g.hedgeWait.length + g.prepWait.length;
      debug.log('play', `joined warm-up moved up: it waited for a start slot as ${was}, now ${top}`
        + ` (gate ${g.active}/${g.max} busy, ${waiting} waiting)`);
    }
  }

  async _tryCandidateFresh(candidate, mountOpts = {}) {
    let ticket;
    const gateWaitT0 = Date.now();
    try {
      ticket = await this._startupGate.acquire({
        signal: mountOpts && mountOpts.signal,
        priority: (mountOpts && mountOpts.gateRequest && mountOpts.gateRequest.priority)
          || (mountOpts && mountOpts.startupPriority) || 'play',
        preempt: (mountOpts && mountOpts.preempt) || null,
        canPreempt: (mountOpts && mountOpts.canPreempt) || null,
        request: (mountOpts && mountOpts.gateRequest) || null,
      });
    } catch (e) {
      if ((e && e.code === 'ABORT_ERR') || (mountOpts && mountOpts.signal && mountOpts.signal.aborted)) {
        return { fail: 'cancelled: source race loser' };
      }
      throw e;
    }
    try {
      return await this._runCandidateFresh(candidate, { ...mountOpts, gateWaitMs: Date.now() - gateWaitT0 });
    } finally {
      ticket.release();
    }
  }

  async _runDebridCandidateFresh(candidate, mountOpts = {}) {
    const namedDead = unstreamableContainer(candidate.name);
    if (namedDead) {
      this._recordVerdict(candidate, 'unstreamable', { streamClass: namedDead });
      return { fail: `unstreamable: ${namedDead}` };
    }
    const enabled = this._enabledDebridProviders();
    if (!enabled.length) return { fail: 'debrid: no debrid providers configured' };
    const mountT0 = Date.now();
    this.metrics.mountAttempts++;
    try {
      const resolved = await resolveDebridCandidate(
        enabled,
        candidate,
        {
          wantedEpisode: mountOpts.wantedEpisode,
          waitMs: mountOpts.explicitPick ? 4500 : 2000,
          audiobook: !!mountOpts.audiobook,
          wantedFileName: candidate.fileHint || '',
          wantedFileIdx: Number.isInteger(candidate.fileIdx) ? candidate.fileIdx : null,
          wantedTitle: mountOpts.wantedTitle || '',
          wantedYear: mountOpts.wantedYear || null,
        },
        { signal: mountOpts.signal, httpFn: this.debridHttpFn, validateUrl: this.validateDebridUrl },
      );
      if (!mountOpts.explicitPick && !mountOpts.audiobook && resolved.name) {
        if (mountOpts.hideCam !== false && isCamCandidate({ name: resolved.name })) {
          this._recordVerdict(candidate, 'unstreamable', { streamClass: 'cam' });
          return { fail: 'cam: resolved file is theater cam' };
        }
        const innerNtm = notTheMovie(resolved.name, mountOpts.wantedTitle || '');
        if (innerNtm) {
          this._recordVerdict(candidate, 'unstreamable', { streamClass: innerNtm });
          return { fail: `not-the-movie: ${innerNtm}` };
        }
      }
      const vf = new HttpRangeVfs({
        url: resolved.url,
        name: resolved.name || candidate.name || 'video.mkv',
        size: resolved.size || candidate.sizeBytes || 0,
        provider: resolved.provider,
        refreshUrl: resolved.refreshUrl,
        validateUrl: this.validateDebridUrl,
        releaseSubs: resolved.releaseSubs,
        readReleaseSub: resolved.readReleaseSub,
      });
      await vf.probe({ signal: mountOpts.signal, timeoutMs: 8000 });
      if (mountOpts.signal && mountOpts.signal.aborted) {
        try { vf.close(); } catch {}
        return { fail: 'cancelled: source race loser' };
      }
      const stub = this.enforceFeatureSize && !mountOpts.audiobook && stubFeatureReason(
        Number(vf.size) || 0, vf.name || candidate.name || '', Number(candidate.sizeBytes) || 0);
      if (stub) {
        vf.close();
        this._recordVerdict(candidate, 'unstreamable', { streamClass: 'stub', sizeGb: +((Number(vf.size) || 0) / 1e9).toFixed(3) });
        return { fail: stub };
      }
      const mountMs = Date.now() - mountT0;
      this.metrics.mountSuccesses++;
      this.metrics.mountMs += mountMs;
      this.metrics.mountMaxMs = Math.max(this.metrics.mountMaxMs, mountMs);
      vf._releaseName = candidate.name;
      vf._su = {
        t0: mountT0,
        gateWaitMs: Math.max(0, Number(mountOpts.gateWaitMs) || 0),
        nzbMs: 0,
        mountMs,
        gateMs: 0,
        name: vf.name,
        size: Number(vf.size) || 0,
        container: vf.container,
        method: vf.method,
        sourceKind: 'debrid',
        provider: resolved.provider,
      };
      this._recordVerdict(candidate, 'ok', { streamClass: 'flat' });
      if (this.debridMemory && candidate.infoHash) {
        const we = mountOpts && mountOpts.wantedEpisode;
        this.debridMemory.record({
          hash: candidate.infoHash,
          name: candidate.name || vf.name,
          size: Number(candidate.sizeBytes || vf.size) || 0,
          provider: resolved.provider,
          imdbId: (mountOpts && mountOpts.imdbId) || candidate.imdb || '',
          season: we ? we.s : null,
          ep: we ? we.e : null,
        });
      }
      debug.log('debrid', `mount ok provider=${resolved.provider} name="${vf.name}" size=${vf.size} subs=${(resolved.releaseSubs || []).length} ms=${mountMs}`);
      return { vf };
    } catch (e) {
      this.metrics.mountFailures++;
      if ((e && e.code === 'ABORT_ERR') || (mountOpts && mountOpts.signal && mountOpts.signal.aborted)) {
        return { fail: 'cancelled: source race loser' };
      }
      debug.log('debrid', `mount fail name="${candidate.name || ''}" uncached=${!!(e && e.uncached)} err="${(e && e.message) || 'resolve failed'}" ms=${Date.now() - mountT0}`);
      if (e && e.uncached) {
        const key = nzbVerdictKey(candidate.nzbUrl);
        if (key) this.verdicts.set(key, 'uncached', { provider: 'debrid' }, { ttlMs: 10 * 60 * 1000 });
        return { fail: 'debrid: uncached' };
      }
      const msg = String((e && e.message) || 'resolve failed');
      if (!/rejected|401|403|rate|limit|quota/i.test(msg)) {
        const key = nzbVerdictKey(candidate.nzbUrl);
        if (key) this.verdicts.set(key, 'fetch-failed', { provider: 'debrid' }, { ttlMs: 10 * 60 * 1000 });
      }
      return { fail: `debrid: ${msg}` };
    }
  }

  async _runCandidateFresh(candidate, mountOpts = {}) {
    if (candidate && candidate.sourceKind === 'debrid') {
      return this._runDebridCandidateFresh(candidate, mountOpts);
    }
    const namedDead = unstreamableContainer(candidate.name);
    if (namedDead) {
      this._recordVerdict(candidate, 'unstreamable', { streamClass: namedDead });
      return { fail: `unstreamable: ${namedDead}` };
    }
    const selectionEpisodeScoped = isEpisodeCollectionName(candidate.name, mountOpts.wantedEpisode);
    const recordSelectionVerdict = (verdict, detail = {}) => {
      // Post-mount judgments describe the selected pack member. They must not blacklist every
      // episode behind the release-wide NZB/title keys; the current request still fails/advances.
      if (!selectionEpisodeScoped) this._recordVerdict(candidate, verdict, detail);
    };
    const nzbT0 = Date.now();
    let xml = await this._cachedNzb(candidate.nzbUrl);
    if (!xml) {
      const pendingNzb = this.nzbInflight.get(candidate.nzbUrl);
      if (pendingNzb) {
        try {
          xml = await this._startNzbFetch(candidate);
        } catch (e) {
          if (!(e && e.nzbCooldown)) this._recordVerdict(candidate, 'fetch-failed');
          return { fail: nzbFailText(e) };
        }
      } else {
      // Daily grab limit: skipping is about the INDEXER's quota, not the release's health —
      // no verdict is recorded, so the release plays fine tomorrow (or via another indexer).
      if (!this.usage.canGrab(candidate.indexer)) {
        return { fail: `nzb: ${candidate.indexer} daily NZB limit reached` };
      }
      try {
        xml = await this._startNzbFetch(candidate);
        this.usage.onGrab(candidate.indexer);
      } catch (e) {
        if (!(e && e.nzbCooldown)) this._recordVerdict(candidate, 'fetch-failed');
        return { fail: nzbFailText(e) };
      }
      }
    }
    const nzbMs = Date.now() - nzbT0;
    let parsedNzb = null;
    try { parsedNzb = this._parseNzbCached(candidate.nzbUrl, xml); } catch {}
    applyNzbFingerprintFields(candidate, xml, parsedNzb);
    const fpAfterNzb = releaseFingerprint(candidate);
    const deadAfterNzb = fpAfterNzb && this.verdicts.get(fpAfterNzb);
    if (deadAfterNzb && DEAD_RELEASE_VERDICTS.has(deadAfterNzb.verdict)) {
      return { fail: `${deadAfterNzb.verdict}: same usenet post already known dead` };
    }

    // First-article STAT probe and the mount now run CONCURRENTLY (startup win #1). The probe used
    // to be AWAITED before the mount, adding one provider round-trip to every cold play. Now the
    // mount starts immediately; the cheap STAT only short-circuits a genuinely MISSING source, so
    // stale NZBs are still skipped fast without paying a full BODY mount on the healthy path.
    let probePromise = null;
    let probeEpisodeScoped = false;
    const probeT0 = Date.now();
    try {
      const probeTarget = firstProbeTarget(xml, mountOpts, candidate.name, parsedNzb);
      const probeMsg = probeTarget.msgId;
      probeEpisodeScoped = probeTarget.episodeScoped;
      if (probeMsg) {
        const probePriority = typeof mountOpts.startupLane === 'function'
          ? mountOpts.startupLane()
          : (mountOpts.startupPriority === 'prepare' ? 'background' : 'startup');
        probePromise = probeFirstArticle(this.pool(), probeMsg, { priority: probePriority, signal: mountOpts.signal || null }).then((verdict) => {
          const probeMs = Date.now() - probeT0;
          this.metrics.firstProbeMs += probeMs;
          this.metrics.firstProbeMaxMs = Math.max(this.metrics.firstProbeMaxMs, probeMs);
          if (verdict === 'missing') this.metrics.firstProbeMissing++;
          else if (verdict === 'timeout') { this.metrics.firstProbeTimeout++; candidate._probeTimeout = true; }
          else if (verdict === 'unreachable' || verdict === 'error') this.metrics.firstProbeError++;
          else this.metrics.firstProbePresent++;
          return verdict;
        }, () => { this.metrics.firstProbeError++; return 'error'; });
      }
    } catch { this.metrics.firstProbeError++; }

    let vf;
    const mountT0 = Date.now();
    this.metrics.mountAttempts++;
    // Link a mount-local controller to the shared prepare signal. Terminal probe/deadline results
    // must stop the underlying BODY work before the prepare record becomes settled; otherwise a
    // returned failure can retain startup-priority pool capacity until the provider times out.
    const mountController = new AbortController();
    const parentMountSignal = mountOpts.signal || null;
    const onParentMountAbort = () => mountController.abort();
    if (parentMountSignal) {
      if (parentMountSignal.aborted) mountController.abort();
      else parentMountSignal.addEventListener('abort', onParentMountAbort, { once: true });
    }
    let mountParentDetached = false;
    const finishMountStartup = (abort = false) => {
      if (abort && !mountController.signal.aborted) mountController.abort();
      if (!mountParentDetached && parentMountSignal) {
        parentMountSignal.removeEventListener('abort', onParentMountAbort);
      }
      mountParentDetached = true;
    };
    let activePool;
    try { activePool = this.pool(); } catch (e) {
      finishMountStartup(true);
      return { fail: (e && e.message) || 'no usenet providers configured' };
    }
    const mountPromise = withDeadline(
      mountNzb(activePool, xml, { ...mountOpts, signal: mountController.signal, releaseName: candidate.name, parsedNzb }),
      this.mountDeadlineMs,
      'mount timeout',
    );
    mountPromise.catch(() => {}); // a probe-missing short-circuit must not leave an unhandled rejection

    // Fail fast if the cheap probe proves the first article missing before the mount lands —
    // the dead-source skip the probe exists for, now without gating the healthy path.
    if (probePromise) {
      const winner = await Promise.race([
        probePromise.then((v) => ({ kind: 'probe', v })),
        mountPromise.then(() => ({ kind: 'mount' }), () => ({ kind: 'mount' })),
      ]);
      if (winner.kind === 'probe' && winner.v === 'missing') {
        finishMountStartup(true);
        if (!probeEpisodeScoped) this._recordVerdict(candidate, 'missing', { stage: 'first-article' });
        return { fail: `${probeEpisodeScoped ? 'episode' : 'missing'}: first article unavailable` };
      }
      // No provider answered at all — a connection/VPN/port/credentials problem, NOT a dead source.
      // Fail with an honest reason (no verdict cached — the source is fine once connectivity returns).
      if (winner.kind === 'probe' && winner.v === 'unreachable') {
        finishMountStartup(true);
        return { fail: 'provider unreachable: no usenet provider could be reached (connection/VPN/port/credentials)' };
      }
    }
    try {
      vf = await mountPromise;
      finishMountStartup(false);
      const mountMs = Date.now() - mountT0;
      this.metrics.mountSuccesses++;
      this.metrics.mountMs += mountMs;
      this.metrics.mountMaxMs = Math.max(this.metrics.mountMaxMs, mountMs);
    } catch (e) {
      const cancelled = !!(parentMountSignal && parentMountSignal.aborted)
        || !!(e && e.code === 'ABORT_ERR');
      finishMountStartup(true);
      const mountMs = Date.now() - mountT0;
      // Losing a hedge is scheduling, not source health or a mount failure. The caller already
      // detached this consumer; do not demote a healthy-but-slower release or skew failure metrics.
      if (cancelled) return { fail: 'cancelled: source race loser' };
      // A warm-up that stood aside for a viewer and ran out of time says nothing about the release.
      if (/mount timeout/i.test(String(e && e.message || ''))
          && typeof mountOpts.yieldedToViewer === 'function' && mountOpts.yieldedToViewer()) {
        return { fail: 'mount: warm-up waited behind a playing stream' };
      }
      this.metrics.mountFailures++;
      this.metrics.mountMs += mountMs;
      this.metrics.mountMaxMs = Math.max(this.metrics.mountMaxMs, mountMs);
      // If the mount failed AND the concurrent probe says the first article is missing, report a
      // missing source (stable fast-skip verdict) rather than a generic mount error.
      if (probePromise) {
        const pv = await probePromise.catch(() => 'error');
        if (pv === 'missing') {
          if (!probeEpisodeScoped) this._recordVerdict(candidate, 'missing', { stage: 'first-article' });
          return { fail: `${probeEpisodeScoped ? 'episode' : 'missing'}: first article unavailable` };
        }
      }
      // Episode selection is scoped to this requested S/E, while health verdicts are release-wide.
      // Do not poison an otherwise valid season pack for every other episode when this member is
      // absent or ambiguous; simply advance this play to the next ranked source.
      if (e && e.code === 'EPISODE_SELECTION') return { fail: `episode: ${e.message}` };
      // Chronically SLOW source (the cheap STAT probe timed out AND the mount then timed out):
      // record the 'probe-timeout' demotion HEALTH_SCORE was designed with (-800 — softer than
      // mount-failed, the release may be fine on a better provider day) so the next play demotes
      // it up front instead of re-paying the full 30s mount walk. This flag was set but never
      // read, leaving the intended demotion dead code.
      if (probeEpisodeScoped && candidate._probeTimeout
          && /mount timeout/i.test(String(e && e.message || ''))) {
        return { fail: `mount: ${e.message} (requested episode only)` };
      }
      if (candidate._probeTimeout && /mount timeout/i.test(String(e && e.message || ''))) {
        if (!probeEpisodeScoped) this._recordVerdict(candidate, 'probe-timeout', { stage: 'mount' });
        return { fail: `mount: ${e.message} (slow articles — demoted for later)` };
      }
      const mountVerdict = mountVerdictForError(e);
      if (mountVerdict && !probeEpisodeScoped) this._recordVerdict(candidate, mountVerdict);
      return { fail: `mount: ${e.message}` };
    }

    if (!vf.streamable) {
      const streamClass = vf.tags.includes('compressed') ? 'compressed'
        : vf.tags.includes('encrypted') ? 'encrypted'
        : vf.tags.includes('unmappable') ? 'unmappable'
        : 'unsupported';
      recordSelectionVerdict('unstreamable', { streamClass, tags: vf.tags });
      if (typeof vf.close === 'function') { try { vf.close(); } catch {} }
      return { fail: `unstreamable: ${vf.tags.join(',')}`, vf };
    }

    // The picked inner file must be the FEATURE, not the sample clip: a sample-only post
    // (68MB "2160p episode") mounted and auto-played as the real thing. Applies to archive
    // picks too — some releases keep Sample/ alongside the movie RARs.
    if (/\bsample\b/i.test(vf.name || '')) {
      recordSelectionVerdict('unstreamable', { streamClass: 'sample' });
      if (typeof vf.close === 'function') { try { vf.close(); } catch {} }
      return { fail: `sample file picked (${vf.name})`, vf };
    }

    // Audiobook releases must resolve to an AUDIO file, never an ebook/text (.mobi/.epub/.pdf…) that
    // merely matched the title+author. Streaming one as audio errors on start → "source lost".
    if (mountOpts.audiobook && isNonAudioAudiobookMount(vf)) {
      this._recordVerdict(candidate, 'unstreamable', { streamClass: 'not-audio' });
      if (typeof vf.close === 'function') { try { vf.close(); } catch {} }
      return { fail: `not an audiobook — non-audio file (${vf.name})`, vf };
    }

    // Size sanity on the ACTUAL mounted bytes. The pre-mount scoring floor (scoring.js) only sees
    // the indexer's DECLARED size, which can be missing or a lie — an incomplete/fake post mounts
    // far smaller than billed (a 220 MB file that auto-played as a 2160p movie). Fail it so the
    // walk advances to a genuine source — or reports "no healthy source" honestly, not silent junk.
    // Audiobooks are legitimately small (a short unabridged title at 32-64kbps can be well under the
    // video 80MB floor), so skip the video feature-size stub check for them — the audiobook scorer
    // already applied its own (much lower) pre-mount junk floor.
    const stub = this.enforceFeatureSize && !mountOpts.audiobook && stubFeatureReason(
      Number(vf.size) || 0, vf.name || candidate.name || '', Number(candidate.sizeBytes) || 0);
    if (stub) {
      recordSelectionVerdict('unstreamable', { streamClass: 'stub', sizeGb: +((Number(vf.size) || 0) / 1e9).toFixed(3) });
      if (typeof vf.close === 'function') { try { vf.close(); } catch {} }
      return { fail: stub, vf };
    }

    // A mount that already holds an unreadable piece or layout (the early grid check, owner answer
    // D-02) is refused here, before the bounded gate: a gate timeout would otherwise play it up to
    // the bad spot. Same answer as a blocked gate, so Play moves on to the next release.
    if (typeof vf.deadPieceCount === 'function' && vf.deadPieceCount() > 0) {
      this.metrics.healthGateBlocked++;
      recordSelectionVerdict('blocked', { streamClass: vf.container === 'flat' ? 'flat' : vf.method });
      if (typeof vf.close === 'function') { try { vf.close(); } catch {} }
      return { fail: 'health: blocked', vf };
    }

    // Playback read-ahead: keep work ahead of the player, but bound retained decoded bytes.
    // so the buffer outruns the bitrate — 4K-class releases (>4 GB) get the biggest window.
    // Segment sizes vary by release; the mount default stays small so triage/header peeks
    // never flood the pool.
    const perf = this.performance() || {};
    // Size this candidate as one bounded speculative/future viewer, but never count existing
    // prepare-only mounts. Details-page focus may prepare several titles; those mounts retain their
    // own capped warm window without shrinking the share of a playing 4K stream.
    const now = Date.now();
    const activeMounts = [...this.mounts.values()].filter((m) => mountNeedsUsenetShare(m, now)).length + 1;
    const win = this._applyPlaybackWindow(vf, activeMounts, perf);

    // Bounded gate: verdict within 500ms or we play anyway and keep checking in background.
    // (Provider quirk, see bench/RESULTS.md: healthy STATs answer in ~60-250ms; only MISSES
    // are slow — so "no answer by 500ms" usually means trouble, but we never block on it.)
    const gateT0 = Date.now();
    const probeLimit = this._hasActiveForeignPlayback(vf)
      ? 2
      : (perf.healthProbeLimit || 6);
    const triage = vf.triage(probeLimit).catch(() => null);
    const gate = await Promise.race([
      triage,
      new Promise((r) => setTimeout(r, GATE_MS, 'timeout')),
    ]);
    if (mountOpts.signal && mountOpts.signal.aborted) {
      if (typeof vf.close === 'function') { try { vf.close(); } catch {} }
      return { fail: 'cancelled: source race loser' };
    }
    const gateMs = Date.now() - gateT0;
    this.metrics.healthGateMs += gateMs;
    this.metrics.healthGateMaxMs = Math.max(this.metrics.healthGateMaxMs, gateMs);
    const streamClass = vf.container === 'flat' ? 'flat' : vf.method; // consistent across both paths
    if (gate === 'timeout') {
      this.metrics.healthGateTimeouts++;
      triage.then((h) => {
        if (h && h.verdict && !h.unreachable && h.verdict !== 'unverified') {
          recordSelectionVerdict(h.verdict, { streamClass });
        }
      }).catch(() => {});
    } else if (gate && gate.unreachable) {
      // Provider down is not a rotten NZB. Play and retry health later.
    } else if (gate && gate.verdict === 'blocked') {
      this.metrics.healthGateBlocked++;
      recordSelectionVerdict('blocked', { streamClass });
      if (typeof vf.close === 'function') { try { vf.close(); } catch {} }
      return { fail: 'health: blocked', vf };
    } else if (gate) {
      this.metrics.healthGateResults++;
      recordSelectionVerdict(gate.verdict, { streamClass });
    } else {
      this.metrics.healthGateResults++;
    }
    // Read-ahead warmup is started by the CALLER for the winning mount only — racing several
    // candidates (parallel walk) must not have losers draining the pool. Stash the window so the
    // caller can warm the winner with the same budget _applyPlaybackWindow just computed.
    vf._playWin = win;
    // Startup timing breadcrumb, read by the optional TRIBOON_STARTUP_TRACE logging in index.js.
    // Separates NZB/RAR mount cost from the bounded health gate so a slow VOD start can be pinned to
    // mount vs gate vs downstream (ffmpeg remux probe / moov tail-seek), which the index.js handlers
    // append when serving. Pure diagnostic data — no effect on playback behaviour.
    vf._su = {
      t0: mountT0,
      gateWaitMs: Math.max(0, Number(mountOpts.gateWaitMs) || 0), // startup-slot queue before this run began
      nzbMs,
      mountMs: gateT0 - mountT0,
      gateMs,
      name: vf.name,
      size: Number(vf.size) || 0,
      container: vf.container,
      method: vf.method,
    };
    return { vf };
  }

  // Full play: returns { session, vf, candidate, attempts } or throws with detail.
  // params.pickKey front-loads the exact user-chosen source from the Sources drawer; the old
  // release-name pick stays as a fallback for older clients. The pick leads; if it is dead
  // (ISO / 7z / missing), auto-advance walks the remaining playable list in sourceSort order.
  // The fallbacks a Play or a warm-up walks before it says "nothing playable": the soft exact-rank
  // matches (Play only), the 4K lock relaxed to the best resolution, then the 1080 widen. Shared so
  // a second-chance round (brief 148) re-runs exactly the same chain on the merged search.
  async _playableWithFallbacks(params, policy, candidates, { softExact = true } = {}) {
    const explicitPick = (params.pickKey || params.pick) && !params.pinnedResume;
    let playable = this._playableCandidates(candidates, params, policy);
    let widened = false;
    if (explicitPick) return { playable, candidates, widened };
    // Exact 4K (or any exact rank) with no playable match: try labelled matching-res releases
    // that are only soft-penalized (probe-timeout, small short-film) before relaxing to 1080p.
    // Hard disqualifies (−100000: missing, encrypted, sample <80MB, not-the-movie) stay out.
    if (!playable.length && softExact && policy.exactResolutionRank != null) {
      playable = (candidates || []).filter((c) => {
        const rank = c.attributes && Number.isInteger(c.attributes.resolutionRank)
          ? c.attributes.resolutionRank
          : parseRelease(c.name).resolutionRank;
        return rank === policy.exactResolutionRank && c.score > -50000;
      });
    }
    // 4K toggle with no 4K source: exactResolutionRank disqualifies every non-4K release, which
    // would fail the play entirely ("I toggled 4K and nothing plays"). Fall back to the best
    // available resolution instead — keep the 4K preference so UHD still wins when it exists.
    if (!playable.length && policy.exactResolutionRank != null) {
      const relaxed = { ...policy };
      delete relaxed.exactResolutionRank;
      const retry = await this.search(params, relaxed);
      playable = this._playableCandidates(retry.candidates, params, relaxed);
      if (playable.length) {
        candidates = retry.candidates;
        widened = true;
      }
    }
    if (!playable.length) {
      const wide = await this._widenPlayable(params, policy, playable, candidates);
      playable = wide.playable;
      if (wide.candidates && wide.candidates.length) candidates = wide.candidates;
      if (playable.length) widened = true;
    }
    return { playable, candidates, widened };
  }

  // Nothing playable after every fallback, and an indexer missed the deadline: give it one
  // second chance, then walk the same fallbacks on the merged search. Never reached by a Play
  // that has a playable result. A Sources pick does not wait for it.
  async _playableAfterSecondChance(params, policy, first, prior, { softExact = true, signal = null } = {}) {
    const explicitPick = (params.pickKey || params.pick) && !params.pinnedResume;
    if (prior.playable.length || explicitPick) return null;
    if (!(await this._secondChance(first, { signal }))) return null;
    if (signal && signal.aborted) return null;
    const again = await this.search(params, policy);
    const next = await this._playableWithFallbacks(params, policy, again.candidates, { softExact });
    return { ...next, errors: again.errors };
  }

  // Shared wanted-title builder used by BOTH search() and usenet_first DMCA rescue so remake
  // locks, year constraints, country tags, article siblings, and episode titles are never stripped.
  _buildWanted(params = {}, policy = {}, { widenSearch = true } = {}) {
    const seriesYear = wantedEpisodeOf(params) ? Number(policy.wantedYear || params.year) : null;
    const wanted = parseWantedTitle(episodeQueryFor(params), seriesYear);
    if (wanted && !wanted.year && (policy.wantedYear || params.year)) {
      const yr = parseInt(policy.wantedYear || params.year, 10);
      if (Number.isInteger(yr) && yr > 1880 && yr < 2100) wanted.year = yr;
    }
    if (wanted && wanted.s === null && policy.mediaType === 'movie') wanted.movie = true;
    if (wanted && widenSearch !== false && Array.isArray(params.aliases) && params.aliases.length) {
      wanted.akaWords = params.aliases.map((a) => parseWantedTitle(a, seriesYear).words).filter((w) => w && w.length);
    }
    if (wanted && Array.isArray(policy.akaTitles) && policy.akaTitles.length) {
      const extra = policy.akaTitles.map((a) => parseWantedTitle(a, seriesYear).words).filter((w) => w && w.length);
      if (extra.length) wanted.akaWords = (wanted.akaWords || []).concat(extra);
    }
    if (wanted && Array.isArray(policy.otherYears) && policy.otherYears.length) {
      wanted.otherYears = policy.otherYears.map(Number).filter((y) => Number.isInteger(y) && y !== wanted.year);
    }
    if (wanted && sceneCountry(policy.originCountry)) wanted.country = sceneCountry(policy.originCountry);
    if (wanted && typeof policy.hasDominantSibling === 'boolean') wanted.hasDominantSibling = policy.hasDominantSibling;
    if (wanted && Array.isArray(policy.articleSiblings) && policy.articleSiblings.length) {
      wanted.blockedArticles = new Set(policy.articleSiblings.map((a) => String(a || '').toLowerCase()).filter(Boolean));
    }
    if (wanted && policy.episodeTitle) wanted.episodeTitle = String(policy.episodeTitle);
    if (wanted && Array.isArray(policy.otherEpisodeTitles) && policy.otherEpisodeTitles.length) {
      wanted.otherEpisodeTitles = policy.otherEpisodeTitles.map((t) => String(t || '')).filter(Boolean).slice(0, 40);
    }
    if (wanted && Array.isArray(policy.seasonEpisodes) && policy.seasonEpisodes.length) wanted.seasonEpisodes = policy.seasonEpisodes;
    return wanted;
  }

  _mountMetaOpts(params = {}, policy = {}, baseOpts = {}) {
    const _we = wantedEpisodeOf(params || {});
    return {
      ...baseOpts,
      ...(_we ? { wantedEpisode: _we } : {}),
      wantedTitle: baseOpts.wantedTitle || (policy && policy.wantedTitle) || (params && params.q) || '',
      wantedYear: baseOpts.wantedYear || (policy && policy.wantedYear) || (params && params.year) || null,
      hideCam: camScoringEnabled(policy && policy.customScoring),
    };
  }

  async play(params, policy = {}, mountOpts = {}, playOpts = {}) {
    mountOpts = {
      ...this._mountMetaOpts(params, policy, mountOpts),
      ...(playOpts && playOpts.signal && !mountOpts.signal ? { signal: playOpts.signal } : {}),
    };
    this.forgetMismatchedPrepared(params, policy);
    // A smash-Play after a false-empty prepare must re-search now, not wait out the fail TTL.
    this.prepareFailUntil.delete(this._prepareJobKey(params, policy));
    if (params.imdbid || params.tvdbid) {
      this.prepareFailUntil.delete(this._prepareJobKey(params, policy, { ignoreCatalogIds: true }));
    }
    const explicitPick = (params.pickKey || params.pick) && !params.pinnedResume;
    const ready = this._preparedForPlay(params, policy);
    if (ready) return this._joinPrepared(params, policy, mountOpts, ready);
    const searchT0 = Date.now();
    const first = await this.search(params, policy, { includeAllSources: !!explicitPick });
    let { candidates, errors: searchErrors } = first;
    // Details warmup often lands while Play is still searching. Use it instead of
    // racing fresh mounts against the copy that is already open.
    const readyAfterSearch = this._preparedForPlay(params, policy);
    if (readyAfterSearch) return this._joinPrepared(params, policy, mountOpts, readyAfterSearch);
    if (!(candidates && candidates.length)) {
      const stale = await this.search(params, policy, { allowStale: true, includeAllSources: !!explicitPick });
      if (stale.candidates && stale.candidates.length) candidates = stale.candidates;
    }
    // If an explicit manual pick wasn't found in a CACHED search (e.g. a freshly added Debrid
    // source or stale cache entry), retry once bypassing the search cache before giving up.
    // Skip when `first` was already a live miss so we never fire a duplicate live search.
    if (explicitPick && first.fromCache && !candidates.some((c) => (params.pickKey && c.pickKey === params.pickKey) || (params.pick && c.name === params.pick))) {
      const fresh = await this.search(params, policy, { includeAllSources: true, bypassCache: true });
      if (fresh.candidates && fresh.candidates.length) {
        candidates = fresh.candidates;
        searchErrors = fresh.errors;
      }
    }
    const searchMs = Date.now() - searchT0;
    let chosen = await this._playableWithFallbacks(params, policy, candidates);
    if (explicitPick && !chosen.playable.length) throw new Error('picked source not found');
    const second = await this._playableAfterSecondChance(params, policy, first, chosen, { signal: playOpts && playOpts.signal });
    if (second) {
      chosen = second;
      searchErrors = second.errors;
      // A warm-up may have finished on the new releases while this Play waited.
      const readyAfterSecond = this._preparedForPlay(params, policy);
      if (readyAfterSecond) return this._joinPrepared(params, policy, mountOpts, readyAfterSecond);
    }
    candidates = chosen.candidates;
    let playable = chosen.playable;
    if (!playable.length) throw noPlayableError(candidates, searchErrors, this.indexers().length + this._enabledDebridProviders().length);
    const hasPinnedLead = !!(params.pinnedResume && playable[0]
      && ((params.pickKey && playable[0].pickKey === params.pickKey) || (params.pick && playable[0].name === params.pick)));
    if (!explicitPick) playable = this._orderForPipe(playable, policy, { preserveLead: hasPinnedLead });
    if (!explicitPick && !params.pinnedResume) playable = this._orderForPicture(playable, policy);
    const session = new PlaySession(params, playable);
    session.policy = policy;
    this.sessions.set(session.id, session);
    // Cold start races the top candidates; a single explicit Sources pick stays a direct mount.
    // A pinned resume keeps the race: the pin leads the ranked list, but a dead pin must not turn
    // resume into a serial one-at-a-time walk (the pre-pin behavior users knew was the raced one).
    const joiningPrepare = !explicitPick && this._findTitlePrepare(params, policy);
    if (joiningPrepare) {
      joiningPrepare.promoted = true;
      this.metrics.titlePrepareJoins++;
      console.log('[play] joining prepare');
    }
    // Smash Play during Details prepare must join that job, not open a 5-wide race that
    // starves the same NNTP slots the warmup already holds. One hedge is enough to skip a
    // dead top pick; waiting on Details stays instant because the mount is already live.
    const width = explicitPick ? 1 : (joiningPrepare ? 2 : PLAY_RACE_WIDTH);
    // When the #1 candidate is Debrid, walk sequentially (width 1) so we never spam parallel
    // addMagnet/createtorrent calls against Real-Debrid/TorBox on Play.
    const walkWidth = (playable[0] && playable[0].sourceKind === 'debrid') ? 1 : width;
    debug.log('play', `advance width=${walkWidth} joiningPrepare=${!!joiningPrepare} explicitPick=${!!explicitPick} searchMs=${searchMs}`);
    try {
      const r = await this._advance(session, { ...mountOpts, explicitPick: !!explicitPick }, { width: walkWidth });
      if (r && typeof r === 'object') r.searchMs = searchMs;
      // When a manual Sources pick succeeds, evict any older prepared warmup (e.g. Usenet) for this
      // title so pressing Resume / Continue Watching next time never jumps back to the old source.
      if (explicitPick && r && r.candidate && r.candidate.pickKey) {
        this._clearOtherTitlePrepared(params, policy, r.candidate.pickKey);
      }
      return r;
    } catch (e) {
      this.sessions.delete(session.id);
      if (mountOpts.signal && mountOpts.signal.aborted) throw e;
      // Owner rule: keep trying the preferred resolution until one works; ONLY when EVERY healthy
      // 4K source is exhausted (all rotted/removed/incomplete) fall back to the best lower-res
      // release instead of failing. The 4K toggle sets exactResolutionRank, which scores every
      // non-4K below the playable cut — so the lower-res tier was never in the first walk. Relax
      // that lock (NOT the maxResolutionRank hard cap) and walk only the releases we hadn't been
      // allowed to try yet. Re-search is a cache hit (raw results re-scored under the relaxed
      // policy), so this costs no network. A dead 4K Sources tap walks remaining 4K first, then
      // this same lower-res relax if every 4K release is also dead.
      // A failed same-quality rescue must still reach the lower-resolution step below, or a 4K
      // Play fails outright while a healthy 1080p copy exists. A cancelled Play stops here.
      let lastErr = e;
      const rescueTried = new Set();
      const canRelaxAfter = (err) => policy.exactResolutionRank != null
        && !(err && err.code === 'ABORT_ERR') && !(mountOpts.signal && mountOpts.signal.aborted);
      // Usenet-first DMCA rescue: if Usenet returned hits (so slow Torznab was skipped/trimmed
      // during search to keep Usenet instant), and EVERY Usenet candidate died (e.g. DMCA 430),
      // run one 6s Torznab rescue query now so Debrid still plays the movie.
      if (!explicitPick && this._currentSourcePriority() === 'usenet_first' && !playable.some((c) => c.sourceKind === 'debrid')) {
        const enabledDebrid = this._enabledDebridProviders();
        const torznabIxs = enabledDebrid.length ? (this.indexers() || []).filter((ix) => ix.type === 'torznab') : [];
        const builtInCfg = enabledDebrid.length ? this._builtInTorrentConfig() : null;
        const useBuiltIn = !!(builtInCfg && hasEnabledBuiltInSource(builtInCfg));
        if (torznabIxs.length || useBuiltIn) {
          const rzT0 = Date.now();
          const [tzHit, biHit, clHit] = await Promise.all([
            torznabIxs.length ? fanout(torznabIxs, params, { timeoutMs: 6000, signal: mountOpts.signal }).catch(() => ({ results: [], errors: [] })) : Promise.resolve({ results: [] }),
            useBuiltIn ? searchBuiltInTorrents(builtInCfg, params, { timeoutMs: 2200, signal: mountOpts.signal, httpFn: this.torrentHttpFn }).catch(() => ({ results: [] })) : Promise.resolve({ results: [] }),
            useBuiltIn ? searchDebridCloud(enabledDebrid, { timeoutMs: 1200, signal: mountOpts.signal, httpFn: this.debridHttpFn }).catch(() => []) : Promise.resolve([]),
          ]);
          const memHit = this.debridMemory ? this.debridMemory.lookup({ imdbId: params.imdbid, season: params.season, ep: params.ep }) : [];
          const wanted = this._buildWanted(params, policy);
          const qualifies = (r) => releaseQualifies(r, wanted, params);
          let rescued = [];
          rescued = mergeQualifiedResults(rescued, memHit, qualifies);
          rescued = mergeQualifiedResults(rescued, clHit, qualifies);
          rescued = mergeQualifiedResults(rescued, biHit.results || [], qualifies);
          rescued = mergeQualifiedResults(rescued, tzHit.results || [], qualifies);
          if (rescued.length) {
            const cacheCheckProvs = enabledDebrid.filter((p) => p.type === 'torbox' || p.type === 'premiumize' || p.type === 'easydebrid');
            if (cacheCheckProvs.length) {
              const unchecked = rescued.filter((r) => r.infoHash && !r.cached).sort((a, b) => (b.seeders || 0) - (a.seeders || 0)).slice(0, 120).map((r) => r.infoHash);
              if (unchecked.length) {
                const detail = await checkDebridCachedDetailed(cacheCheckProvs, unchecked, { timeoutMs: 1200, httpFn: this.debridHttpFn, signal: mountOpts.signal });
                const checkedHashes = new Set(unchecked.map((h) => String(h).toLowerCase()));
                for (const r of rescued) {
                  const h = r.infoHash ? String(r.infoHash).toLowerCase() : '';
                  if (!h || !checkedHashes.has(h)) continue;
                  const verifiedTypes = new Set();
                  if (detail.checkedByProvider instanceof Map) {
                    for (const [ptype, pchecked] of detail.checkedByProvider.entries()) {
                      if (pchecked && pchecked.has(h)) verifiedTypes.add(ptype);
                    }
                  } else {
                    for (const ptype of detail.checkedTypes) verifiedTypes.add(ptype);
                  }
                  if (verifiedTypes.size) r._cacheChecked = verifiedTypes;
                  const hitProvs = new Set();
                  for (const [ptype, pset] of detail.byProvider.entries()) if (pset.has(h)) hitProvs.add(ptype);
                  if (hitProvs.size) { r.cached = true; r._cachedOn = hitProvs; }
                }
              }
            }
            const enriched = rescued.map((r) => {
              const v = lookupVerdict(this.verdicts, r);
              return { ...r, health: v ? (v.verdict === 'ok' ? 'verified' : v.verdict) : undefined };
            });
            const scored = this._applySourcePriority(rankReleases(enriched, policy)).map((c) => ({ ...c, pickKey: candidateKey(c) }));
            let fbDebrid = this._playableCandidates(scored, params, policy);
            if (fbDebrid.length) {
              fbDebrid = this._orderForPipe(fbDebrid, policy);
              fbDebrid = this._orderForPicture(fbDebrid, policy);
              debug.log('debrid', `usenet_first DMCA rescue found ${fbDebrid.length} candidates in ${Date.now() - rzT0}ms`);
              const sRescue = new PlaySession(params, fbDebrid);
              sRescue.policy = policy;
              this.sessions.set(sRescue.id, sRescue);
              try {
                const r = await this._advance(sRescue, mountOpts, { width: 1 });
                if (r && typeof r === 'object') r.searchMs = searchMs;
                return r;
              } catch (rescueErr) {
                this.sessions.delete(sRescue.id);
                if (!canRelaxAfter(rescueErr)) throw rescueErr;
                lastErr = rescueErr;
                for (const c of fbDebrid) rescueTried.add(c.pickKey);
              }
            }
          }
        }
      }
      // Debrid-first Usenet rescue: if Debrid fast-path skipped slow Usenet indexers and EVERY
      // Debrid candidate failed or turned out uncached, run full Usenet search now so the title
      // still plays seamlessly from Usenet.
      if (!explicitPick && this._currentSourcePriority() === 'debrid_first'
        && !playable.some((c) => c.sourceKind !== 'debrid')
        && this._usenetIndexers(this.indexers()).length) {
        const rzT0 = Date.now();
        const full = await this.search(params, policy, { includeAllSources: true, bypassCache: true });
        let fbUsenet = this._playableCandidates(full.candidates, params, policy).filter((c) => c.sourceKind !== 'debrid');
        if (fbUsenet.length) {
          fbUsenet = this._orderForPipe(fbUsenet, policy);
          fbUsenet = this._orderForPicture(fbUsenet, policy);
          debug.log('debrid', `debrid_first Usenet rescue found ${fbUsenet.length} candidates in ${Date.now() - rzT0}ms`);
          const sRescue = new PlaySession(params, fbUsenet);
          sRescue.policy = policy;
          this.sessions.set(sRescue.id, sRescue);
          try {
            const r = await this._advance(sRescue, mountOpts, { width });
            if (r && typeof r === 'object') r.searchMs = searchMs;
            return r;
          } catch (rescueErr) {
            this.sessions.delete(sRescue.id);
            if (!canRelaxAfter(rescueErr)) throw rescueErr;
            lastErr = rescueErr;
            for (const c of fbUsenet) rescueTried.add(c.pickKey);
          }
        }
      }
      if (policy.exactResolutionRank != null) {
        const relaxed = { ...policy };
        delete relaxed.exactResolutionRank;
        const retry = await this.search(params, relaxed);
        const tried = new Set([...playable.map((c) => c.pickKey), ...rescueTried]);
        let fallback = this._playableCandidates(retry.candidates, params, relaxed).filter((c) => !tried.has(c.pickKey));
        if (fallback.length) {
          if (!explicitPick) fallback = this._orderForPipe(fallback, relaxed);
          if (!explicitPick && !params.pinnedResume) fallback = this._orderForPicture(fallback, relaxed);
          const s2 = new PlaySession(params, fallback);
          s2.policy = relaxed;
          this.sessions.set(s2.id, s2);
          const fbWidth = (fallback[0] && fallback[0].sourceKind === 'debrid') ? 1 : width;
          try {
            const r = await this._advance(s2, mountOpts, { width: fbWidth });
            if (r && r.vf && r.candidate && this._prepareJobKey(params, relaxed) !== this._prepareJobKey(params, policy)) {
              this._rememberTitlePrepared(params, policy, r.vf, r.candidate, { noHigherRank: true });
            }
            r.relaxedResolution = policy.exactResolutionRank; // signal the UI a lower res was substituted
            return r;
          } catch (fbErr) {
            this.sessions.delete(s2.id);
            throw fbErr;
          }
        }
      }
      throw lastErr;
    }
  }

  _preparedForPlay(params, policy = {}) {
    let ready = this._findTitlePreparedReady(params, policy);
    const mode = this._currentSourcePriority();
    if (ready && mode === 'usenet_only' && ready.candidate && ready.candidate.sourceKind === 'debrid') ready = null;
    if (ready && mode === 'debrid_only' && ready.candidate && ready.candidate.sourceKind !== 'debrid') ready = null;
    // A Sources pick or a saved resume pin must not join a Details/CW warmup of a
    // different file. That is how a color-broken auto source came back from Home.
    if (ready && (params.pickKey || params.pick)) {
      const sameKey = params.pickKey && ready.candidate && ready.candidate.pickKey === params.pickKey;
      const sameName = !params.pickKey && params.pick && ready.candidate && ready.candidate.name === params.pick;
      if (!sameKey && !sameName) ready = null;
    }
    // A warmed file that is fatter than the pipe would start, then pause. Skip it
    // so Play opens a lighter copy instead of cutting over mid-movie.
    const userChose = (params.pickKey || params.pick) && !params.pinnedResume;
    if (ready && !userChose && !this._fitsPipe(ready.candidate, policy)) ready = null;
    // The warmed file is the one that just died for this title: Play searches and walks instead,
    // where that file is tried only as the last copy left.
    if (ready && !userChose && this._diedForTitle(params, ready.candidate, policy)) {
      console.log('[play] skip prepared ' + (ready.candidate && ready.candidate.name || '') + ' (it died for this title)');
      ready = null;
    }
    // A warmed Dolby Vision file paints the picture green on a screen that cannot
    // decode it. Skip that warmup so Play opens the normal copy. A pin and a
    // Sources tap keep the file they already chose.
    if (ready && !userChose && !params.pinnedResume && policy.dolbyVision === false
        && this._isDolbyVisionRelease(ready.candidate)) ready = null;
    return ready;
  }

  _joinPrepared(params, policy, mountOpts, ready) {
    this.metrics.titlePrepareJoins++;
    console.log('[play] joined prepared ' + (ready.candidate && ready.candidate.name || ''));
    debug.log('play', `joined prepared pick=${(ready.candidate && ready.candidate.pickKey) || '-'} mount=${ready.vf && ready.vf.id || '-'}`);
    const session = new PlaySession(params, [ready.candidate]);
    session.policy = policy;
    session.cursor = 1;
    this.sessions.set(session.id, session);
    const committed = this._commitMount(session, ready.candidate, ready.vf, [], mountOpts);
    // Ranked backups can wait. First frame must not sit behind an indexer fan-out,
    // but attach the promise to `session` so an early advance() awaits backups instead of failing
    // with 0 candidates, and never skip rank 0..readyIdx-1 or clobber an already-advanced session.
    const userChose = (params.pickKey || params.pick) && !params.pinnedResume;
    session._backupSearchPromise = this.search(params, policy, { allowStale: true }).then(({ candidates }) => {
      if (session.released) return;
      let extra = this._playableCandidates(candidates, params, policy);
      if (!userChose) extra = this._orderForPipe(extra, policy);
      if (!userChose && !params.pinnedResume) extra = this._orderForPicture(extra, policy);
      if (!extra.length) return;
      const ordered = [ready.candidate, ...extra.filter((c) => c && c.pickKey !== ready.candidate.pickKey)];
      if (!session._advanced) {
        session.candidates = ordered;
        session.cursor = 1;
        this._attachStandby(session, params, policy, mountOpts);
      } else {
        const seen = new Set((session.candidates || []).map((c) => c && c.pickKey).filter(Boolean));
        const unseen = ordered.filter((c) => c && !seen.has(c.pickKey) && !this._diedForTitle(params, c, policy));
        if (unseen.length) session.candidates = [...(session.candidates || []), ...unseen];
      }
    }).catch(() => {});
    return committed;
  }

  // Press-play for an audiobook: rank via searchAudiobook, then walk candidates with the same
  // mount/health/auto-advance machinery as video. mountOpts.audiobook skips the video stub floor.
  async playAudiobook(params = {}, mountOpts = {}) {
    const { candidates, errors } = await this.searchAudiobook(params);
    const playable = this._playableCandidates(candidates, params);
    if (!playable.length) {
      // No candidates at all vs. candidates that all scored unplayable are different problems —
      // say which, and surface any indexer errors so the owner can act (wrong key, no audiobook cat…).
      const e = new Error(candidates.length
        ? 'Found audiobook releases but none are playable right now.'
        : `“${params.title}” isn’t posted on usenet right now — try a different edition or a more widely-available title.`);
      e.notOnUsenet = !candidates.length;
      e.summary = e.message;
      if (errors && errors.length) e.attempts = errors.map((x) => ({ fail: x.error, indexer: x.indexer }));
      throw e;
    }
    const session = new PlaySession(params, playable);
    session.audiobook = true;
    this.sessions.set(session.id, session);
    const width = (params.pickKey || params.pick) ? 1 : PLAY_RACE_WIDTH;
    try {
      return await this._advance(session, { ...mountOpts, audiobook: true }, { width });
    } catch (e) {
      this.sessions.delete(session.id);
      throw e;
    }
  }

  _playableCandidates(candidates, params = {}, policy = {}) {
    const autoPlayable = this._deferDied(params, (candidates || []).filter((c) => c.score > -5000), policy);
    if (!params.pickKey && !params.pick) return autoPlayable;
    let picked = (candidates || []).find((c) => params.pickKey && c.pickKey === params.pickKey)
      || (candidates || []).find((c) => params.pick && c.name === params.pick);
    // The Sources tap overrides a per-play limit, never the cap the admin set for this user.
    if (this._overAdminCap(picked)) picked = null;
    // A pinned resume is the source we HAPPENED to be playing, not a choice the user is owed.
    // Front it only while the scorer still calls it playable — a pin that rotted since the last
    // session is skipped outright, and the ranked list plays without the manual-pick size-window
    // detour (that heuristic models a deliberate human override, which this is not).
    if (params.pinnedResume) {
      // Last watched file is owed even when Auto would skip it (over-size-cap remux, or a
      // 1080 Sources pick while the profile default is now 4K). Only a dead pin (blocked /
      // missing / ISO) or an over-resolution-cap pin falls back to the ranked race.
      // A pin that turned out to be a DIFFERENT film (runtime verdict) is not owed either: the
      // knock-off "The Odyssey" resumed forever on Nolan's page until the ranked race got a turn.
      const overResCap = !!(picked && (picked.reasons || []).some((r) => /^over-cap /.test(String(r))));
      // A pin on the file that just died for this title is not owed either.
      const pinOk = picked && !this._hardDeadCandidate(picked) && picked.health !== 'wrong-runtime' && !overResCap
        && !this._diedForTitle(params, picked, policy);
      if (!pinOk) return autoPlayable;
      return [picked, ...autoPlayable.filter((c) => c.pickKey !== picked.pickKey)];
    }
    // Manual Sources tap. Over-size-cap / soft-unplayable 4K siblings stay in the walk —
    // otherwise Largest taps the 38GB row, that file hiccups, and Play jumps to a 16GB 1080p.
    // Hard-dead files (ISO / 7z / encrypted / sample / wrong title) stay out.
    const walkable = (candidates || []).filter((c) => this._manualWalkable(c));
    const preferSourceKind = picked ? (picked.sourceKind === 'debrid' ? 'debrid' : 'usenet') : null;
    const rest = this._orderPlayableFallbacks(
      walkable.filter((c) => !picked || c.pickKey !== picked.pickKey),
      params,
      { preferSourceKind },
    );
    if (!picked) return rest.length ? rest : autoPlayable;
    if (this._hardDeadCandidate(picked)) return rest.length ? rest : autoPlayable;
    return [picked, ...rest];
  }

  _hardDeadCandidate(c) {
    if (!c) return true;
    if (unstreamableContainer(c.name)) return true;
    if (c.health === 'blocked' || c.health === 'missing' || c.health === 'mount-failed') return true;
    if (c.streamClass && /unsupported/.test(c.streamClass)) return true;
    const reasons = (c.reasons || []).map((r) => String(r));
    return reasons.some((r) => /^(encrypted|missing|blocked|sample-or-stub|stub|not-the-movie|unstreamable-container)/i.test(r));
  }

  _overAdminCap(c) {
    return !!(c && (c.reasons || []).some((r) => /^over-admin-cap /.test(String(r))));
  }

  _manualWalkable(c) {
    if (this._hardDeadCandidate(c) || this._overAdminCap(c)) return false;
    const reasons = (c.reasons || []).map((r) => String(r));
    // 1080p stays out of a 4K tap walk. Size-cap is Auto-only — the tap overrides it.
    if (reasons.some((r) => /^(over-cap |not-requested-resolution)/i.test(r))) return false;
    if (reasons.some((r) => r.startsWith('over-size-cap'))) return true;
    // A deliberate tap on a "wrong length" row in Sources is the viewer overriding the runtime
    // verdict on purpose (maybe TMDB's runtime is the odd one). Auto never picks it; a tap may.
    if (c.health === 'wrong-runtime') return true;
    return (Number(c.score) || 0) > -50000;
  }

  _sustainableMbps() {
    const perf = (typeof this.performance === 'function' ? this.performance() : this.performance) || {};
    const per = mbpsPerConnection(perf);
    let sockets = 0;
    try {
      const pool = typeof this.pool === 'function' ? this.pool() : this.pool;
      for (const provider of (pool && pool.providers) || []) {
        if (!provider || provider.healthy === false) continue;
        const open = provider.authCapped ? Math.min(Number(provider.size) || 0, 4) : (Number(provider.size) || 0);
        const busy = provider.busy && typeof provider.busy.size === 'number' ? provider.busy.size : 0;
        sockets += Math.max(0, open - busy);
      }
    } catch { /* a missing pool still uses the one-viewer cap below */ }
    if (!(sockets > 0)) sockets = oneViewerOpenCap(perf);
    return per * Math.max(AUTO_BASE_CONNS, Math.min(sockets, AUTO_HARD_MAX)) * 0.75;
  }

  _fitsPipe(candidate, policy = {}) {
    if (candidate && candidate.sourceKind === 'debrid') return true;
    const bitrate = candidateBitrateMbps(candidate, policy.wantedRuntimeMin);
    if (!(bitrate > 0)) return true;
    return bitrate <= this._sustainableMbps();
  }

  _isDolbyVisionRelease(candidate) {
    const features = candidate && candidate.attributes && Array.isArray(candidate.attributes.features)
      ? candidate.attributes.features
      : parseRelease(candidate && candidate.name).features;
    return features.includes('dovi');
  }

  _orderWithinPriorityTiers(list, orderFn) {
    if (!Array.isArray(list) || list.length < 2) return list || [];
    const mode = this._currentSourcePriority();
    if (mode === 'auto') return orderFn(list);
    const usenet = list.filter((c) => c.sourceKind !== 'debrid');
    const debrid = list.filter((c) => c.sourceKind === 'debrid');
    if (!usenet.length || !debrid.length) return orderFn(list);
    return mode === 'usenet_first'
      ? orderFn(usenet).concat(orderFn(debrid))
      : orderFn(debrid).concat(orderFn(usenet));
  }

  // A screen that said it cannot do Dolby Vision starts the normal copy, so the
  // picture does not come up green. A Sources tap and a Continue Watching pin stay
  // on the file already chosen. If every copy is Dolby Vision, the order stays put.
  _orderForPicture(list, policy = {}) {
    if (!policy || policy.dolbyVision !== false) return list || [];
    if (!Array.isArray(list) || list.length < 2) return list || [];
    return this._orderWithinPriorityTiers(list, (tier) => {
      const plain = [];
      const dv = [];
      for (const candidate of tier) (this._isDolbyVisionRelease(candidate) ? dv : plain).push(candidate);
      if (!plain.length || !dv.length) return tier;
      return plain.concat(dv);
    });
  }

  // Auto and Continue Watching start on a copy the connection can feed. A Sources
  // tap is left alone. Files we cannot size stay in rank order.
  _orderForPipe(list, policy = {}, { preserveLead = false } = {}) {
    if (!Array.isArray(list) || list.length < 2) return list || [];
    if (preserveLead) {
      return [list[0], ...this._orderForPipe(list.slice(1), policy)];
    }
    if (!(Number(policy.wantedRuntimeMin) > 20)) return list;
    return this._orderWithinPriorityTiers(list, (tier) => {
      const fit = [];
      const fat = [];
      for (const candidate of tier) (this._fitsPipe(candidate, policy) ? fit : fat).push(candidate);
      if (!fit.length || !fat.length) return tier;
      return fit.concat(fat);
    });
  }

  _orderPlayableFallbacks(list, params = {}, opts = {}) {
    const sort = String(params.sourceSort || '').toLowerCase();
    const sizeOf = (c) => Number(c.sizeBytes) || 0;
    const preferKind = opts && opts.preferSourceKind ? opts.preferSourceKind : null;
    const kindRank = (c) => {
      if (!preferKind) return 0;
      const k = c && c.sourceKind === 'debrid' ? 'debrid' : 'usenet';
      return k === preferKind ? 0 : 1;
    };
    const arr = [...list];
    if (sort === 'largest') {
      return arr.sort((a, b) => (kindRank(a) - kindRank(b)) || (sizeOf(b) - sizeOf(a)) || ((Number(b.score) || 0) - (Number(a.score) || 0)));
    }
    if (sort === 'smallest') {
      return arr.sort((a, b) => (kindRank(a) - kindRank(b)) || ((sizeOf(a) || Infinity) - (sizeOf(b) || Infinity)) || ((Number(b.score) || 0) - (Number(a.score) || 0)));
    }
    return arr.sort((a, b) => (kindRank(a) - kindRank(b)) || ((Number(b.score) || 0) - (Number(a.score) || 0)) || (sizeOf(b) - sizeOf(a)));
  }

  // 1080 toggle: Play searches without the extra 2160p fan-out, so a title we JUST had in 4K
  // can come back empty (first page is all over-cap 4K, or the 1080 cache miss is a 0-hit).
  // Reuse the UHD search hit and re-score under the 1080 cap. If this title is 4K-only,
  // start the 4K rather than toast "no playable".
  async _widenPlayable(params, policy, playable, candidates) {
    if (policy.noResolutionWiden) return { playable, candidates, widened: false };
    const explicitPick = (params.pickKey || params.pick) && !params.pinnedResume;
    const cap = policy.maxResolutionRank;
    const ceiling = Number.isInteger(policy.adminMaxResolutionRank) ? policy.adminMaxResolutionRank : 4;
    if (playable.length || explicitPick || !Number.isInteger(cap) || cap >= ceiling) {
      return { playable, candidates, widened: false };
    }
    const uhdPolicy = { ...policy, preferResolutionRank: 4 };
    delete uhdPolicy.exactResolutionRank;
    const uhd = await this.search(params, uhdPolicy);
    let next = this._playableCandidates(uhd.candidates, params, uhdPolicy);
    if (next.length) {
      console.log('[play] 1080 empty, reused 4K search');
      return { playable: next, candidates: uhd.candidates, widened: true };
    }
    const relaxed = { ...uhdPolicy, maxResolutionRank: ceiling };
    const fallback = await this.search(params, relaxed);
    next = this._playableCandidates(fallback.candidates, params, relaxed);
    if (next.length) {
      console.log('[play] 1080 empty, fell back to best available');
      return { playable: next, candidates: fallback.candidates, widened: true };
    }
    return { playable, candidates, widened: false };
  }

  async prepare(params, policy = {}, mountOpts = {}) {
    mountOpts = this._mountMetaOpts(params, policy, mountOpts);
    this.forgetMismatchedPrepared(params, policy);
    const key = this._prepareJobKey(params, policy);
    const existing = this._findTitlePrepare(params, policy);
    const attachSignal = (rec, sig) => {
      if (!sig || !rec || !rec.controller) return;
      const onAbort = () => {
        rec.callers = Math.max(0, (rec.callers || 1) - 1);
        if (rec.callers <= 0 && !rec.promoted && !rec.controller.signal.aborted) {
          rec.controller.abort();
        }
      };
      if (sig.aborted) onAbort();
      else sig.addEventListener('abort', onAbort, { once: true });
    };
    const callerSignal = mountOpts.signal || (params && params._signal) || null;
    if (existing) {
      this.metrics.titlePrepareJoins++;
      existing.callers = (existing.callers || 1) + 1;
      attachSignal(existing, callerSignal);
      return existing.promise;
    }
    const failUntil = this.prepareFailUntil.get(key);
    if (failUntil && Date.now() < failUntil) {
      const e = new Error('no playable releases found');
      e.cachedFail = true;
      throw e;
    }
    const controller = new AbortController();
    const rec = { promise: null, controller, callers: 1, promoted: false, identity: this._catalogIdentity(params, policy) };
    attachSignal(rec, callerSignal);
    const runOpts = { ...mountOpts, signal: controller.signal };
    rec.promise = this._runPrepare(params, policy, runOpts).then((r) => {
      this.prepareFailUntil.delete(key);
      return r;
    }, (e) => {
      if (e && /no playable/.test(String(e.message || ''))) {
        this.prepareFailUntil.set(key, Date.now() + PREPARE_FAIL_RETRY_MS);
        if (this.prepareFailUntil.size > 80) {
          const oldest = this.prepareFailUntil.keys().next().value;
          this.prepareFailUntil.delete(oldest);
        }
      }
      throw e;
    }).finally(() => {
      if (this.titlePrepareInflight.get(key) === rec) this.titlePrepareInflight.delete(key);
    });
    this.titlePrepareInflight.set(key, rec);
    return rec.promise;
  }

  async _runPrepare(params, policy = {}, mountOpts = {}) {
    const prepSignal = mountOpts && mountOpts.signal;
    if (prepSignal && prepSignal.aborted) return { candidate: null, attempts: [], prepared: false, aborted: true };
    const first = await this.search(params, policy);
    if (prepSignal && prepSignal.aborted) return { candidate: null, attempts: [], prepared: false, aborted: true };
    let searchErrors = first.errors;
    // Same fallback as play(): the 4K toggle on a title with no 4K release disqualified every
    // release, so the warm-up failed and was cached as failed ("House S04E06 — 33 disqualified by
    // score") and every episode then started cold. Play itself already fell back to 1080p.
    // (The soft exact-rank pass is Play-only, as before.)
    const chosen = await this._playableWithFallbacks(params, policy, first.candidates, { softExact: false });
    // No second chance here (lead decision, 3.5.8): a warm-up runs for a title nobody pressed Play
    // on. Asking a slow indexer again would spend its daily API calls, and a round that found nothing
    // would mark the search tried and take the second chance away from the Play that follows.
    const candidates = chosen.candidates;
    let playable = chosen.playable;
    if (!playable.length) throw noPlayableError(candidates, searchErrors, this.indexers().length + this._enabledDebridProviders().length);
    const userChose = (params.pickKey || params.pick) && !params.pinnedResume;
    const hasPinnedLead = !!(params.pinnedResume && playable[0]
      && ((params.pickKey && playable[0].pickKey === params.pickKey) || (params.pick && playable[0].name === params.pick)));
    if (!userChose) playable = this._orderForPipe(playable, policy, { preserveLead: hasPinnedLead });
    if (!userChose && !params.pinnedResume) playable = this._orderForPicture(playable, policy);
    if (playable[0] && playable[0].sourceKind === 'debrid') {
      const topDebrid = playable[0];
      const topOpts = topDebrid.releaseEpisode ? { ...mountOpts, wantedEpisode: topDebrid.releaseEpisode } : mountOpts;
      // 1. Always reuse an ALREADY-LIVE Debrid mount (e.g. keepPrepared=true right after Stop)
      //    at zero API cost instead of reporting a prepare miss.
      const liveId = this.mountByUrl.get(mountIdentity(topDebrid, topOpts));
      const live = liveId ? this.mounts.get(liveId) : null;
      if (this._isLiveMountHealthy(live, topDebrid)) {
        live._touched = Date.now();
        if (topDebrid.name) live._releaseName = topDebrid.name;
        const remPolicy = this._rememberPolicyForCandidate(policy, topDebrid);
        this._rememberTitlePrepared(params, remPolicy, live, topDebrid);
        if (chosen.widened && this._prepareJobKey(params, remPolicy) !== this._prepareJobKey(params, policy)) {
          this._rememberTitlePrepared(params, policy, live, topDebrid, { noHigherRank: true });
        }
        return { vf: live, candidate: topDebrid, attempts: [], prepared: true };
      }
      // 2. Never fire speculative addMagnet/createtorrent calls against Debrid while merely
      //    browsing un-owned titles. ONLY pre-mount Debrid when it creates ZERO cloud clutter
      //    (already in the user's Debrid cloud — e.g. Continue Watching / season packs — or a
      //    stateless direct-dl provider like Premiumize/EasyDebrid), OR for imminent Up Next
      //    autoplay of a confirmed-cached episode.
      const zeroClutter = canWarmDebridWithoutCloudClutter(this._enabledDebridProviders(), topDebrid);
      const allowNextUp = !!(mountOpts && mountOpts.nextUp && topDebrid.cached);
      if (!zeroClutter && !allowNextUp) {
        return { candidate: topDebrid, attempts: [], prepared: false, searchWarmed: true };
      }
      if (prepSignal && prepSignal.aborted) return { candidate: topDebrid, attempts: [], prepared: false, aborted: true };
      const res = await this._tryCandidate(topDebrid, { ...mountOpts, startupPriority: 'prepare' });
      if (res.vf && !res.fail) {
        res.vf._touched = Date.now();
        if (!mountHasActivePlayback(res.vf)) res.vf._preparedOnly = true;
        if (topDebrid.name) res.vf._releaseName = topDebrid.name;
        this.mounts.set(res.vf.id, res.vf);
        this.mountByUrl.set(res.vf._mountIdentity || mountIdentity(topDebrid, topOpts), res.vf.id);
        const remPolicy = this._rememberPolicyForCandidate(policy, topDebrid);
        this._rememberTitlePrepared(params, remPolicy, res.vf, topDebrid);
        if (chosen.widened && this._prepareJobKey(params, remPolicy) !== this._prepareJobKey(params, policy)) {
          this._rememberTitlePrepared(params, policy, res.vf, topDebrid, { noHigherRank: true });
        }
        return { vf: res.vf, candidate: topDebrid, attempts: [], prepared: true };
      }
      return { candidate: topDebrid, attempts: [{ name: topDebrid.name, fail: res.fail || 'prepare failed' }], prepared: false, searchWarmed: true };
    }
    const attempts = [];
    const started = Date.now();
    const tryList = async (list, { noHigherRank = false } = {}) => {
      for (const candidate of list.slice(0, PREPARE_MAX_ATTEMPTS)) {
        if (prepSignal && prepSignal.aborted) break;
        if (Date.now() - started >= PREPARE_MAX_MS) break;
        if (candidate && candidate.sourceKind === 'debrid') continue;
        const res = await this._tryCandidate(candidate, { ...mountOpts, startupPriority: 'prepare' });
        if (res.vf && !res.fail) {
          res.vf._touched = Date.now();
          if (!mountHasActivePlayback(res.vf)) {
            res.vf._preparedOnly = true;
          }
          if (candidate.name) res.vf._releaseName = candidate.name;
          this.mounts.set(res.vf.id, res.vf);
          this.mountByUrl.set(res.vf._mountIdentity || mountIdentity(candidate, mountOpts), res.vf.id);
          const remPolicy = this._rememberPolicyForCandidate(policy, candidate);
          this._rememberTitlePrepared(params, remPolicy, res.vf, candidate);
          // When no release of the requested exact rank even existed (e.g. 4K toggle on a 1080p-only
          // show), also park the warmed fallback under the requested policy key so Play joins it
          // instead of destroying it in forgetMismatchedPrepared() and cold-remounting.
          if (noHigherRank && this._prepareJobKey(params, remPolicy) !== this._prepareJobKey(params, policy)) {
            this._rememberTitlePrepared(params, policy, res.vf, candidate, { noHigherRank: true });
          }
          this.rebalancePlaybackWindows();
          // No second backup file. With the segment cache on, this one file's
          // start, end, and resume spot are saved to disk. Play still warms either way.
          this._warmPreparedDiskWindows(res.vf, params);
          return { vf: res.vf, candidate };
        }
        attempts.push({ name: candidate.name, fail: res.fail || 'prepare failed' });
      }
      return null;
    };
    let done = await tryList(playable, { noHigherRank: !!chosen.widened });
    // Mirror play()'s relax-on-exhaustion: when every preferred-res (4K) source is dead, pre-warm
    // the fallback resolution too — so a focus pre-warm keeps resume instant even on UHD source rot,
    // not just when 4K is healthy. Cache-hit re-search re-scores the lower-res tier into playability.
    if (!done && !(prepSignal && prepSignal.aborted) && policy.exactResolutionRank != null && ((!params.pickKey && !params.pick) || params.pinnedResume) && Date.now() - started < PREPARE_MAX_MS) {
      const relaxed = { ...policy };
      delete relaxed.exactResolutionRank;
      const retry = await this.search(params, relaxed);
      const tried = new Set(playable.map((c) => c.pickKey));
      const fallback = this._playableCandidates(retry.candidates, params, relaxed).filter((c) => !tried.has(c.pickKey));
      if (fallback.length) done = await tryList(fallback, { noHigherRank: true });
    }
    if (done) return { ...done, attempts, prepared: true };
    return { candidate: playable[0], attempts, prepared: false };
  }

  // Commit a winning mount to the session and warm its read-ahead. Shared by both walk modes.
  _commitMount(session, candidate, vf, attempts, mountOpts = {}) {
    vf._touched = Date.now();
    vf._preparedOnly = false;
    vf._playbackTouched = Date.now();
    if (candidate.name) vf._releaseName = candidate.name;
    this.mounts.set(vf.id, vf);
    this.mountByUrl.set(vf._mountIdentity || mountIdentity(candidate, mountOpts), vf.id);
    session.currentMountId = vf.id;
    this._quietOtherPreparedWarms(vf);
    this.rebalancePlaybackWindows();
    this._rememberTitlePrepared(session.query || {}, this._rememberPolicyForCandidate(session.policy || {}, candidate), vf, candidate);
    this._startPlaybackWarmup(vf, vf._playWin, session.query && session.query.resumeFrac, { hot: true });
    session.history.push({ name: candidate.name, outcome: 'playing' });
    session.activeCandidate = candidate; // recovery-advance demotes exactly this source
    session.policy = session.policy || {};
    this._attachStandby(session, session.query || {}, session.policy, mountOpts);
    return { session, vf, candidate, attempts };
  }

  // Mount the next viable candidate in the session. width > 1 races the top N candidates'
  // fetch+mount+health concurrently and commits the first HEALTHY one (cold-start and bounded
  // recovery hedge); width 1 is the original one-at-a-time walk used by explicit Sources picks.
  async _advance(session, mountOpts = {}, { width = 1 } = {}) {
    this._inflightAdvances++;
    // No stream counts as active until this commits, so an idle house would mount on its one warm
    // line. A RAR set reads both ends of every volume: 30 volumes took 3.7s on one line, 0.4s on 12.
    this._startingPlays = (this._startingPlays || 0) + 1;
    this.rebalancePlaybackWindows();
    try {
      if (width > 1) {
        if (this._inflightAdvances >= 3) width = 1;
        else if (this._inflightAdvances === 2) width = Math.min(width, 2);
      }
      const withImdb = (session && session.query && session.query.imdbid && !mountOpts.imdbId)
        ? { ...mountOpts, imdbId: session.query.imdbid }
        : mountOpts;
      return await this._advanceBody(session, withImdb, { width });
    } finally {
      this._inflightAdvances = Math.max(0, this._inflightAdvances - 1);
      this._startingPlays = Math.max(0, this._startingPlays - 1);
      this.rebalancePlaybackWindows();
    }
  }

  // The ranked list was built BEFORE this walk started. Once a copy of a release dies mid-walk
  // (first article gone, 7z, ISO), its title verdict is release-wide — so the next indexer's copy
  // of the SAME name is skipped for free instead of burning one of MAX_ATTEMPTS plus an NZB grab
  // on a post we already know is dead. Lucky S01E01 spent 18 attempts on ~6 distinct releases
  // this way (ETHEL ×2, PSA ×4, ELiTE ×4, MeGusta ×7) and never reached the 50 healthy ones below.
  // Per-NZB verdicts (unmappable) stay per-copy: another indexer's NZB of that name may be fine.
  _walkSkipReason(candidate) {
    if (!candidate || !candidate.name) return null;
    const v = this.verdicts.get('t:' + normTitle(candidate.name));
    if (!v) return null;
    if (candidate.sourceKind === 'debrid' && debridIgnoresTitleVerdict(v)) return null;
    if (DEAD_RELEASE_VERDICTS.has(v.verdict) || v.verdict === 'unstreamable') {
      return `${v.verdict}: same release already failed (skipped)`;
    }
    return null;
  }

  _nextWalkCandidate(session) {
    while (session.cursor < session.candidates.length) {
      const candidate = session.candidates[session.cursor++];
      const skip = this._walkSkipReason(candidate);
      if (!skip) return candidate;
      session.history.push({ name: candidate.name, outcome: skip });
    }
    return null;
  }

  async _advanceBody(session, mountOpts = {}, { width = 1 } = {}) {
    const attempts = [];
    const started = Date.now();
    const budgetMs = this.maxAdvanceMs;
    const budgetLeft = () => Date.now() - started < budgetMs;
    const budgetRemaining = () => Math.max(0, budgetMs - (Date.now() - started));
    // Every wait below races the walk budget. It used to be checked only BETWEEN results, so one
    // source stuck behind the start gate held the viewer for 112 s against a 45 s budget.
    const raceWithTimer = async (racers, label, delayMs) => {
      let timer = null;
      if (Number.isFinite(delayMs) && delayMs >= 0) {
        racers = [...racers, new Promise((resolve) => {
          timer = setTimeout(() => resolve(label), delayMs);
          if (timer.unref) timer.unref();
        })];
      }
      try { return await Promise.race(racers); }
      finally { if (timer) clearTimeout(timer); }
    };
    const pendingNoteText = () => {
      const gate = this._startupGate || {};
      return `pending: walk budget (${Math.round(budgetMs / 1000)}s) ran out first`
        + ` — startup gate ${gate.active || 0}/${gate.max || STARTUP_SLOTS} busy,`
        + ` ${(gate.playWait || []).length + (gate.hedgeWait || []).length + (gate.prepWait || []).length} waiting`;
    };
    if (width <= 1) {
      while (session.cursor < session.candidates.length && attempts.length < MAX_ATTEMPTS && budgetLeft()) {
        const candidate = this._nextWalkCandidate(session);
        if (!candidate) break;
        const controller = new AbortController();
        const parentSignal = mountOpts && mountOpts.signal;
        const onParentAbort = () => controller.abort();
        if (parentSignal) {
          if (parentSignal.aborted) controller.abort();
          else parentSignal.addEventListener('abort', onParentAbort, { once: true });
        }
        let res;
        try {
          res = await raceWithTimer([this._tryCandidate(candidate, { ...mountOpts, signal: controller.signal })],
            'budget', budgetRemaining());
        } finally {
          if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
        }
        if (res === 'budget') {
          controller.abort(); // detach; a warm-up or another Play sharing this mount keeps it
          const note = pendingNoteText();
          session.history.push({ name: candidate.name, outcome: note });
          attempts.push({ name: candidate.name, fail: note });
          break;
        }
        if (res.vf && !res.fail) return this._commitMount(session, candidate, res.vf, attempts, mountOpts);
        session.history.push({ name: candidate.name, outcome: res.fail });
        attempts.push({ name: candidate.name, fail: res.fail });
      }
    } else {
      // Hedged parallel walk: rank order is preferred, but it is not allowed to hold a ready player
      // behind a stuck source's full mount deadline. A failed front-runner pulls the next candidate
      // in at once; a stalling front-runner gets one understudy after RACE_HEDGE_MS. Once a lower
      // rank is healthy, earlier ranks get RACE_COMMIT_GRACE_MS to settle before the ready source
      // commits. Losers stay unregistered and start no read-ahead (see _tryCandidateFresh), so they
      // fall out of the pool cheaply.
      const results = [];          // launch order k -> { candidate, state:'pending'|'ok'|'fail', vf?, fail? }
      const inflight = new Map();  // k -> promise(resolving to k)
      let committed = 0;           // next rank index still to decide
      const peekNextWalkCandidate = () => {
        for (let i = session.cursor; i < session.candidates.length; i++) {
          const c = session.candidates[i];
          if (!this._walkSkipReason(c)) return c;
        }
        return null;
      };
      const hasPendingDebrid = () => {
        for (const k of inflight.keys()) {
          if (results[k] && results[k].candidate && results[k].candidate.sourceKind === 'debrid') return true;
        }
        return false;
      };
      // Never speculatively hedge a Debrid candidate while earlier Usenet candidates are still
      // in flight, never hedge a Usenet candidate while a Debrid candidate is in flight, and
      // never run two Debrid resolves in parallel.
      const canLaunchNext = () => {
        const c0 = peekNextWalkCandidate();
        return !!(c0 && !hasPendingDebrid() && !(c0.sourceKind === 'debrid' && inflight.size > 0));
      };
      const launchOne = (kind = 'hedge') => {
        if (session.cursor >= session.candidates.length || results.length >= MAX_ATTEMPTS || !canLaunchNext()) return false;
        const candidate = this._nextWalkCandidate(session);
        if (!candidate) return false;
        const k = results.length;
        const controller = new AbortController();
        const parentSignal = mountOpts && mountOpts.signal;
        const onParentAbort = () => controller.abort();
        if (parentSignal) {
          if (parentSignal.aborted) controller.abort();
          else parentSignal.addEventListener('abort', onParentAbort, { once: true });
        }
        const rec = {
          candidate, state: 'pending', controller,
          cleanupParent: () => parentSignal && parentSignal.removeEventListener('abort', onParentAbort),
        };
        results.push(rec);
        inflight.set(k, this._tryCandidate(candidate, {
          ...mountOpts, signal: controller.signal, startupPriority: kind,
        }).then(
          (res) => {
            Object.assign(rec, (res.vf && !res.fail)
              ? { state: 'ok', vf: res.vf }
              : { state: 'fail', fail: res.fail });
            rec.cleanupParent();
            return k;
          },
          (e) => {
            Object.assign(rec, { state: 'fail', fail: `error: ${e.message}` });
            rec.cleanupParent();
            return k;
          },
        ));
        return true;
      };
      const cancelLosers = (winnerIndex = -1) => {
        for (let i = 0; i < results.length; i++) {
          const r = results[i];
          r.cleanupParent();
          if (i !== winnerIndex) {
            if (r.controller && !r.controller.signal.aborted) r.controller.abort();
            const idKey = (r.vf && r.vf._mountIdentity) || (r.candidate ? mountIdentity(r.candidate, mountOpts) : '');
            const sharedRec = idKey ? this.prepareInflight.get(idKey) : null;
            const hasOtherConsumer = !!(sharedRec && sharedRec.consumers > 0)
              || !!(r.vf && (Number(r.vf._sharedConsumers) || 0) > 1);
            if (r.vf && !hasOtherConsumer && !this.mounts.has(r.vf.id) && typeof r.vf.close === 'function') {
              try { r.vf.close(); } catch {}
            }
          }
        }
      };
      const commitAt = (index) => {
        const r = results[index];
        // Abort every still-pending source BEFORE registering/warming the winner. This releases its
        // startup-priority NNTP consumer immediately instead of letting a stalled hedge retain pool
        // capacity until MOUNT_DEADLINE_MS.
        cancelLosers(index);
        return this._commitMount(session, r.candidate, r.vf, attempts, mountOpts);
      };
      const fill = () => { while (inflight.size < width && launchOne()) { /* keep window full */ } };
      let walking = false; // flips true on the first dead pick — past that we KNOW we're walking
      let initialHedgeLaunched = false;
      let blockedHealthyIndex = -1;
      let blockedHealthyAt = 0;
      const firstHealthyFrom = (from) => {
        for (let i = from; i < results.length; i++) if (results[i].state === 'ok') return i;
        return -1;
      };
      launchOne('play');
      while (budgetLeft()) {
        // Commit the longest decided prefix, in rank order.
        while (committed < results.length && results[committed].state !== 'pending') {
          const r = results[committed];
          if (r.state === 'ok') return commitAt(committed);
          session.history.push({ name: r.candidate.name, outcome: r.fail });
          attempts.push({ name: r.candidate.name, fail: r.fail });
          committed++;
          // A dead pick proves this is a real walk (common for 4K: top UHD BluRay remuxes are
          // unstreamable) — race the whole window now instead of ramping one understudy at a time.
          walking = true;
          if (firstHealthyFrom(committed) < 0) fill();
        }
        if (!inflight.size) break; // nothing decided-OK and nothing left running → all failed

        // A lower-ranked candidate may already be healthy while an earlier rank is stuck in a
        // 30-second mount deadline. Give the earlier ranks one short final grace, then commit the
        // ready source. While it is ready, launch NO more candidates — extra grabs cannot improve
        // first-frame latency and only consume provider/indexer capacity.
        const healthyIndex = firstHealthyFrom(committed);
        if (healthyIndex > committed && results[committed].state === 'pending') {
          if (blockedHealthyIndex !== healthyIndex) {
            blockedHealthyIndex = healthyIndex;
            blockedHealthyAt = Date.now();
          }
          const remaining = Math.max(0, RACE_COMMIT_GRACE_MS - (Date.now() - blockedHealthyAt));
          const earlier = [...inflight.entries()]
            .filter(([k]) => k < healthyIndex)
            .map(([, promise]) => promise);
          if (!earlier.length || remaining <= 0) {
            for (let i = committed; i < healthyIndex; i++) {
              if (results[i].state === 'pending') {
                session.history.push({ name: results[i].candidate.name, outcome: 'skipped: faster healthy hedge' });
              }
            }
            return commitAt(healthyIndex);
          }
          const settled = await raceWithTimer(earlier, 'rank-grace', remaining);
          if (settled === 'rank-grace') {
            for (let i = committed; i < healthyIndex; i++) {
              if (results[i].state === 'pending') {
                session.history.push({ name: results[i].candidate.name, outcome: 'skipped: faster healthy hedge' });
              }
            }
            return commitAt(healthyIndex);
          }
          inflight.delete(settled);
          continue;
        }
        blockedHealthyIndex = -1;
        blockedHealthyAt = 0;

        // Before the first failure (happy path) only a STALLING top pick gets one hedged understudy,
        // so a healthy/cached top pick costs zero extra grabs. Once walking, the window is kept full.
        const canHedge = !walking && !initialHedgeLaunched && inflight.size < width
          && session.cursor < session.candidates.length && results.length < MAX_ATTEMPTS;
        const racers = [...inflight.values()];
        const left = budgetRemaining();
        const hedgeNow = canHedge && RACE_HEDGE_MS < left;
        const w = await raceWithTimer(racers, hedgeNow ? 'hedge' : 'budget', hedgeNow ? RACE_HEDGE_MS : left);
        if (w === 'hedge') {
          initialHedgeLaunched = true;
          launchOne();
          continue;
        } // front-runner is stalling — widen the race once
        if (w === 'budget') continue; // the loop test ends the walk
        inflight.delete(w);
      }
      // The budget ran out. A source that is READY now is used, in rank order, even when a higher
      // rank is still opening: the viewer waited the whole budget already. Throwing it away showed
      // "No sources were available" while the very same file finished mounting in that second.
      const lateReady = firstHealthyFrom(committed);
      if (lateReady >= 0) {
        for (let i = committed; i < lateReady; i++) {
          const r = results[i];
          if (r.state === 'fail') {
            session.history.push({ name: r.candidate.name, outcome: r.fail });
            attempts.push({ name: r.candidate.name, fail: r.fail });
          } else {
            session.history.push({ name: r.candidate.name, outcome: 'skipped: walk budget ran out first' });
          }
        }
        debug.log('play', `walk budget ran out, used the ready source at rank ${lateReady + 1}`
          + ` (ms=${Date.now() - started}, ${results.length - committed} still open or settled)`);
        return commitAt(lateReady);
      }
      cancelLosers();
      // Budget ran out with sources still in flight: say so per source. "all candidates failed"
      // with an EMPTY attempts list hid a 48s FROM S01E01 failure whose five hedges never finished
      // (waiting on the startup gate / a slow NZB fetch / a 30s mount deadline). A source that
      // already failed while a higher rank was still opening (a failed hedge) is written first: the
      // decided-prefix loop above never reached it.
      for (let i = committed; i < results.length; i++) {
        const r = results[i];
        if (r.state !== 'fail') continue;
        session.history.push({ name: r.candidate.name, outcome: r.fail });
        attempts.push({ name: r.candidate.name, fail: r.fail });
      }
      const pendingNote = pendingNoteText();
      for (const r of results) {
        if (r.state !== 'pending') continue;
        session.history.push({ name: r.candidate.name, outcome: pendingNote });
        attempts.push({ name: r.candidate.name, fail: pendingNote });
      }
    }
    const err = new Error('all candidates failed');
    err.attempts = attempts;
    err.summary = summarizeAttempts(attempts);
    const stillOpen = attempts.filter((a) => /^pending:/.test(String(a.fail || ''))).length;
    const why = !attempts.length ? 'no source left to try'
      : (stillOpen ? `walk budget ${Math.round(budgetMs / 1000)}s ran out, ${stillOpen} still opening`
        : `all ${attempts.length} tried sources failed`);
    debug.log('play', `walk failed attempts=${attempts.length} ms=${Date.now() - started}`
      + ` gate=${(this._startupGate && this._startupGate.active) || 0}/${STARTUP_SLOTS} why=${why}`);
    throw err;
  }

  // Auto-advance API: the player reports the current source died → next source, same query.
  // Brief 137 step 6, "Other versions": the viewer picks another release of the title from inside the
  // player. Nothing died, so unlike advance() the playing source is never demoted, the standby is not
  // spent, and only the picked release is tried. It obeys the same rules as a Sources tap (never over
  // the admin cap or the per-play resolution cap, never a hard-dead file). If it fails, the session
  // keeps the source it had, so the player keeps its picture.
  // Moves this title's dead files that the walk has not reached yet behind the other unwalked
  // copies. A copy already walked stays walked (as in 3.5.6), so a play whose only copy died still
  // ends with "no other copy". The order of everything else is kept.
  _deferDiedInSession(session) {
    const list = session && session.candidates;
    if (!Array.isArray(list) || !list.length) return;
    const cursor = Math.max(0, Math.min(list.length, Number(session.cursor) || 0));
    const ahead = [];
    const died = [];
    list.slice(cursor).forEach((c) => (this._diedForTitle(session.query, c, session.policy || {}) ? died : ahead).push(c));
    if (!died.length) return;
    session.candidates = [...list.slice(0, cursor), ...ahead, ...died];
  }

  async switchTo(sessionId, pickKey, mountOpts = {}) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error('unknown play session');
    const key = String(pickKey || '');
    const picked = key ? (session.candidates || []).find((c) => c && c.pickKey === key) : null;
    const overCap = !!(picked && (picked.reasons || []).some((r) => /^(over-cap |not-requested-resolution)/i.test(String(r))));
    // A screen that said it has no Dolby Vision is never switched onto it: the picture turns green
    // (the rule advance() keeps for its standby; second check 3.5.6).
    const greenPick = !!(picked && (session.policy || {}).dolbyVision === false && this._isDolbyVisionRelease(picked));
    if (!picked || this._overAdminCap(picked) || this._hardDeadCandidate(picked) || overCap || greenPick) {
      throw new Error('picked source not found');
    }
    if (session.activeCandidate && session.activeCandidate.pickKey === key) throw new Error('already playing that source');
    const { resumeFrac, ...rest } = mountOpts;
    const frac = Number(resumeFrac);
    if (Number.isFinite(frac) && frac > 0 && frac < 1) session.query = { ...(session.query || {}), resumeFrac: frac };
    const nextOpts = this._mountMetaOpts(session.query || {}, session.policy || {}, rest);
    if (session.audiobook) nextOpts.audiobook = true;
    const kept = {
      candidates: session.candidates, cursor: session.cursor,
      activeCandidate: session.activeCandidate, currentMountId: session.currentMountId,
    };
    debug.log('play', `switch to picked version "${String(picked.name || '').slice(0, 90)}" (not a failure; the playing copy keeps its standing)`);
    session.candidates = [picked];
    session.cursor = 0;
    try {
      return await this._advance(session, nextOpts, { width: 1 });
    } catch (e) {
      session.activeCandidate = kept.activeCandidate;
      session.currentMountId = kept.currentMountId;
      throw e;
    } finally {
      session.candidates = kept.candidates;
      session.cursor = kept.cursor;
    }
  }

  async advance(sessionId, mountOpts = {}) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error('unknown play session');
    // Warm the replacement mount at the LIVE timestamp the player reports, not the original
    // press-play resume point: a source dying at minute 70 used to warm the file HEAD while the
    // player seeked deep — re-introducing the exact cold-resume stall the resume warm was built
    // to kill. resumeFrac rides session.query, which _commitMount already feeds the warmup.
    session._advanced = true;
    const { resumeFrac, cause, reason, ...rest } = mountOpts;
    const frac = Number(resumeFrac);
    if (Number.isFinite(frac) && frac > 0 && frac < 1) {
      session.query = { ...(session.query || {}), resumeFrac: frac };
    }
    // If this session joined a prepared mount and its background backup search is still running,
    // wait briefly for backups before failing with 0 remaining candidates.
    if (session._backupSearchPromise && (session.candidates || []).length <= 1) {
      await Promise.race([session._backupSearchPromise, new Promise((r) => setTimeout(r, 4000))]).catch(() => {});
    }
    // Thread the wanted episode back in so an auto-advance of a season PACK still mounts the REQUESTED
    // episode (session.query carries season/ep). Without this, advance() dropped it and a pack advanced
    // to the largest file (E01). Movies/single-ep are unaffected — their largest video IS the content.
    const _we = wantedEpisodeOf(session.query);
    // The player has declared the ACTIVE source dead (stall/rot mid-playback). Remember that in the
    // persistent verdict cache so the next press-play/resume ranks it DOWN instead of serving the
    // same rotten release again — recovery used to fix only the live session, and a later resume
    // walked straight back into the source it had just abandoned. TTL'd (VerdictCache) because a
    // stall can also be the viewer's line, not the post. Episode-scoped sessions skip this: a
    // release-wide verdict from one episode's stall must not blacklist a season pack's healthy
    // siblings (the existing post-mount judgment contract).
    if (session.activeCandidate) {
      // A switch caused by repeated STALLS (not unreadable bytes) may be this viewer's own line:
      // move on for this session, but leave the release's reputation alone for everyone else.
      const stallOnly = cause === 'stall-repeat';
      debug.issue(`file died — "${session.activeCandidate.name || ''}" — reason: ${stallOnly ? 'repeated stalls at one spot, trying another copy (not demoted)' : 'playback failed, trying another copy'}`);
      // Always written: what the player said and what the server's own health check held for the
      // dying mount. "source health blocked" alone left no way to tell a dead piece from a
      // sampled-missing verdict from a player error (Unraid 3.4.3, The Good Doctor S05E15, 10:11).
      debug.fail('play', `file died — "${String(session.activeCandidate.name || '').slice(0, 90)}" — player: ${String(reason || cause || 'no reason given').replace(/\s+/g, ' ').slice(0, 120)}`
        + ` — server health: ${describeHealth(this.mounts.get(session.currentMountId))}`);
      if (UNREADABLE_REASON_RE.test(String(reason || ''))) {
        const checked = session.activeCandidate;
        const checkQuery = session.query || {};
        const checkPolicy = session.policy || {};
        runByteCheck(this.mounts.get(session.currentMountId), { name: checked.name })
          .then((verdict) => this._onByteCheckVerdict(checkQuery, checkPolicy, checked, verdict))
          .catch(() => {});
      }
      if (!stallOnly) this._recordPlaybackFailed(session.activeCandidate, { episodeScoped: !!_we });
      // For this title, whatever the cause: the walk, the backup and the prepared copy move past it.
      this._noteDiedForTitle(session.query, session.activeCandidate, { policy: session.policy || {} });
      this._deferDiedInSession(session);
      this._clearTitleStandby(session.query || {}, session.policy || {}, session.activeCandidate.pickKey);
      this._clearTitlePrepared(session.query || {}, session.policy || {}, session.activeCandidate.pickKey);
      session.activeCandidate = null;
    }
    const nextOpts = _we ? { ...rest, wantedEpisode: _we } : rest;
    Object.assign(nextOpts, this._mountMetaOpts(session.query || {}, session.policy || {}, nextOpts));
    if (session.audiobook) nextOpts.audiobook = true;
    // session.standby only holds a copy warmed before this Play. One armed after it sits in the title
    // list, and missing it sent every switch through a cold search and mount. Validate BOTH attached
    // session.standby and title-cached standby through _isLiveMountHealthy so a standby that became
    // blocked or gained dead pieces while parked is skipped instead of committed (Issue 11).
    let warm = null;
    const attached = session.standby;
    session.standby = null;
    if (attached && attached.vf && attached.candidate) {
      const attachedLive = this.mounts.get(attached.vf.id);
      if (this._isLiveMountHealthy(attachedLive, attached.candidate)) {
        warm = attached;
      } else {
        this._clearTitleStandby(session.query || {}, session.policy || {}, attached.candidate.pickKey);
      }
    }
    if (!warm) warm = this._findTitleStandby(session.query || {}, session.policy || {});
    const standby = warm && warm.vf && this.mounts.get(warm.vf.id);
    debug.log('play', `switch backup: ${standby ? `ready "${String(warm.candidate && warm.candidate.name || '').slice(0, 80)}"` : `none, ${(session.candidates || []).length} candidates`}`);
    // The standby was warmed before anyone asked about the screen. A switch that lands on Dolby
    // Vision a TV cannot show turns the picture green, so it walks the screen-ordered list instead.
    const greenStandby = standby && warm.candidate && (session.policy || {}).dolbyVision === false
      && this._isDolbyVisionRelease(warm.candidate);
    const diedStandby = !!(standby && warm.candidate && this._diedForTitle(session.query, warm.candidate, session.policy || {}));
    if (standby && warm.candidate && this._isLiveMountHealthy(standby, warm.candidate)
        && standby.id !== session.currentMountId && !greenStandby && !diedStandby) {
      const committed = this._commitMount(session, warm.candidate, standby, [], nextOpts);
      return committed;
    }
    return this._advance(session, nextOpts, { width: RECOVERY_RACE_WIDTH });
  }
}

module.exports = {
  Pipeline, GATE_MS, STARTUP_SLOTS, PLAY_RACE_WIDTH, StartupGate, warmUpLane,
  parseWantedTitle, releaseMatches, catalogIdentityMatches, releaseQualifies, shortTitleQuery, foldDiacritics,
  articleFlipQuery, collectArticleSiblings,
  aliasSearchQueries, yearlessSearchQuery, qualitySearchQuery, seasonPackSearchQuery, widenSearchQueries, widenSearchJobs,
  candidateKey, nzbVerdictKey, runtimeVerdictKeys, runtimeMismatch, lookupVerdict, RUNTIME_VERDICT_TTL_MS,
  releaseFingerprint, applyNzbFingerprintFields,
  summarizeAttempts, noPlayableError, summarizeUnplayable, stubFeatureReason, parseWantedBook, bookMatches,
  isNonAudioAudiobookMount, firstProbeMsgId, mountHasActivePlayback, mountNeedsUsenetShare, ACTIVE_PLAYBACK_GRACE_MS,
  allocateStreamConnections, classifyStreamNeed, streamNeedMbps, streamIsUhd, mountAheadBytes, fileIsFullyAhead,
  needSocketsFor, pipeIsSaturated, mbpsPerConnection, sizingMbpsPerConn, streamCoverageSec, oneViewerOpenCap, isTransientSearchError,
  householdConnPressure, preparedHouseHasRoom, preparedPeekSockets, autoStreamCap, cacheNeedWeight,
  playbackRamFraction, playbackCacheCapMb,
  AUTO_BASE_CONNS,
  mountIdentity,
};
