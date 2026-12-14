'use strict';
const episodeOrder = require('./episode-order');
// TRaSH-Guides-style release scoring (clean-room, our own weights). A release name is parsed
// into attributes, then scored by weighted custom formats. Triboon adds signals the arrs lack:
// streamability (store RAR beats 🐢 compressed beats blocked) and live health verdicts.
// Crucially this is tuned for PRESS-PLAY, not archiving: quality within the user's cap wins,
// and a giant remux does NOT outscore a clean direct-play release for a capped device.

const RES = [
  { key: '2160p', score: 0, rank: 4, re: /\b2160p\b/i },
  { key: '1080p', score: 0, rank: 3, re: /\b1080p\b/i },
  { key: '720p', score: 0, rank: 2, re: /\b720p\b/i },
  { key: '576p', score: 0, rank: 1, re: /\b576p\b/i },
  { key: '480p', score: 0, rank: 0, re: /\b480p\b/i },
  // Source markers like "UHD BluRay" often mean a 1080p encode sourced from UHD.
  // Treat them as 4K only when no explicit height token appears earlier in the table.
  { key: '2160p', score: 0, rank: 4, re: /\b(4k|uhd)\b/i },
  { key: '480p', score: 0, rank: 0, re: /\bsd\b/i },
];
// Resolution ladder by rank (480/576/720/1080/2160). 2160 sits a clear step (70) above 1080 — well
// clear of a group-tier bump (≤25) or a source/codec delta — so a full resolution step is never
// flipped by a trusted release group (the "1080p-FLUX beat a 2160p-unknown" case). It stays BELOW the
// size-shaping clamp (−400) and the over-cap disqualifier (−100000), so a heavy 4K still loses to a
// lean 1080p by default (press-play speed), and an explicit 1080p cap still wins — see phase2 tests.
const RES_LADDER = [0, 30, 60, 90, 160];

// Source tiers — Remux is top quality but huge; WEB-DL is the press-play sweet spot.
const SOURCE = [
  { key: 'remux', score: 120, re: /\b(remux|bdremux)\b/i },
  { key: 'bluray', score: 100, re: /\b(blu-?ray|bdrip|brrip)\b/i },
  { key: 'web-dl', score: 95, re: /\b(web-?dl|webdl)\b/i },
  { key: 'webrip', score: 70, re: /\bweb-?rip\b/i },
  { key: 'hdtv', score: 40, re: /\bhdtv\b/i },
  { key: 'dvd', score: 20, re: /\b(dvdrip|dvd)\b/i },
  // Theater cams, telesyncs, telecines, screeners, DCPRips, PreDVDs, and HC-bootleg rips.
  // Strip trailing file extension + `-GROUP` before checking `cam` (via stripTrailingGroupForSource)
  // so a trailing `-HC` / `-TC` / `-TS` release group or `.ts` extension never false-matches.
  { key: 'cam', score: -8000, re: /\b(?:cam|cam-?rip|hd-?cam(?:rip)?|hqcam|ts|ts-?rip|hd-?ts|telesync|telecine|hd-?tc|tc-?rip|dcp-?rip|dcp|pre-?dvd|pdvd|dvd-?scr(?:eener)?|bd-?scr|web-?scr|screener|workprint|r5|r6|hc[ ._-](?:v\d+|dcp-?rip|dcp|hdrip|hd-?tc|hd-?cam|hd-?ts|cam|ts|web(?:rip)?|bdrip|dvdrip|2160p|1080p|720p|aac\d*|ac3|ddp|x26[45]|h\.?26[45]|hevc|avc))\b|\b(?:2160p|1080p|720p)[ ._-]hc(?=[ ._-]|$)/i },
  // Scene TV is overwhelmingly `.WEB.h264-GROUP` with no -DL/-Rip suffix. LAST, after cam, so a title
  // word ("Charlotte's.Web.2006.DVDRip", "The.Web.2024.HDCAM") never beats a real source tag.
  { key: 'web', score: 85, re: /\bweb\b/i },
];

function stripTrailingGroupForSource(name) {
  return String(name || '')
    .trim()
    .replace(/\.(?:mkv|mp4|m4v|avi|mov|webm|ts|m2ts|nzb)$/i, '')
    .replace(/-[A-Za-z0-9]+$/, '');
}

// Theater cams. Play never auto-picks them (score −8000). Sources hides them unless
// the owner deletes the CAM keyword in Settings → Scoring.
function isCamCandidate(c) {
  if (!c) return false;
  if ((c.attributes && c.attributes.source) === 'cam') return true;
  if (c.source === 'cam') return true;
  if ((c.reasons || []).some((r) => /\bsource cam\b/i.test(String(r)))) return true;
  if (c.name && parseRelease(c.name).source === 'cam') return true;
  return false;
}

// Video codecs — efficiency matters for streaming/direct-play compatibility.
const CODEC = [
  { key: 'av1', score: 18, re: /\b(av1)\b/i },
  { key: 'hevc', score: 30, re: /\b(hevc|h\.?265|x265)\b/i },
  { key: 'avc', score: 25, re: /\b(avc|h\.?264|x264)\b/i },
  { key: 'xvid', score: -20, re: /\b(xvid|divx)\b/i },
];

const RIFFTRAX_COMMENTARY_RE = /(?<![a-z0-9])(riff[ ._-]?trax|commentary(?:[ ._-]+track)?[ ._-]+only)(?![a-z0-9])/i;

// HDR / audio enrichers (additive, like TRaSH custom formats).
const FEATURE = [
  // Avoid false-matching a trailing `-DV` release group as Dolby Vision.
  { key: 'dovi', score: 18, re: /(?:(?<!-)\bdv\b|\bdolby[ .]?vision\b|\bdovi\b)/i },
  { key: 'hdr10plus', score: 14, re: /\b(hdr10\+|hdr10plus)\b/i },
  // Plain HDR / HDR10 (the SDR-vs-HDR baseline). HDR10+ and Dolby Vision are their own richer entries
  // above, so the (?!\+|plus) guard keeps "HDR10+" from ALSO scoring here (no double-count).
  { key: 'hdr', score: 10, re: /\bhdr(?:10(?!\+|plus))?\b|\b(pq|bt2020)\b/i },
  // A channel count glued on ("TrueHD7.1", "DTS-HDMA7.1", "TrueHDAtmos") is the same audio (brief 137).
  // DTS:X stays word-bounded so "DTS-x264" is never read as DTS:X.
  { key: 'atmos', score: 14, re: /(?:\b|(?<=truehd))atmos(?=\d|\b)/i },
  { key: 'truehd', score: 10, re: /\btruehd(?=\d|\b|atmos)/i },
  { key: 'dts-hd', score: 9, re: /\b(?:(?:dts-?hd(?:-?ma)?|dtsma)(?=\d|\b)|dts-?x\b)/i },
  { key: 'ddp', score: 6, re: /\b(ddp(?=\d|\b)|eac3|dd\+)/i },
  { key: 'repack', score: 18, re: /\b(repack|rerip)\b/i },
  { key: 'proper', score: 22, re: /\bproper\b/i },
  { key: 'imax', score: 6, re: /\b(imax)\b/i },
  // MULTI/dual is scored in the language block (English aboard vs dubbed-only). A flat
  // bonus here used to promote French/German scene packs over untagged English WEB-DLs.
];

// Release-group tiers (TRaSH-Guides-aligned press-play defaults; admin-extensible & individually
// removable in Settings → Catalog → Scoring).
// Group bonuses are a TIEBREAKER, deliberately capped BELOW a resolution step (70) and even a
// same-res source step — a trusted group refines the pick among comparable releases but must never
// let a 1080p-from-a-good-group outrank a 2160p (the bug this trim fixes). Admins extend/override via
// customScoring; the re-encoder avoid-list stays strong (those genuinely signal low bitrate).
const GROUP_TIER = [
  { score: 25, groups: [
    'FLUX', 'NTb', 'TEPES', 'CtrlHD', 'EbP', 'FraMeSToR', 'HiDt', 'SMURF', 'D-Z0N3',
    'CMRG', 'KiNGS', 'DEFLATE', 'MZABI', 'BYNDR', 'SiC', 'playWEB', 'DON', 'TayTO', 'SbR',
  ] },
  { score: 12, groups: ['RARBG', 'FGT', 'LEGION', 'LEGi0N', 'SPARKS', 'AMIABLE', 'GECKOS'] },
  { score: -50, groups: [
    'YTS', 'YIFY', 'GALAXYRG', 'RMTEAM', 'MEGUSTA', 'TGX', 'AOC', 'PSA',
    'BONE', 'd3g', 'iVy', 'Lama', 'Pahe', 'VXT', 'x0r', 'WORLDMKV',
  ] }, // low-bitrate re-encoders (TRaSH LQ)
];
const GROUP_TIER_MAP = new Map();
for (const tier of GROUP_TIER) {
  const cls = tier.score > 0 ? 'trusted' : 'low-quality';
  for (const g of tier.groups) GROUP_TIER_MAP.set(g.toLowerCase(), { score: tier.score, groupClass: cls });
}
const DEFAULT_TRUSTED_GROUPS = GROUP_TIER[0].groups.slice();
const DEFAULT_AVOID_GROUPS = GROUP_TIER[2].groups.slice();
const DEFAULT_TRUSTED_SET = new Set(DEFAULT_TRUSTED_GROUPS.map((g) => g.toLowerCase()));
const DEFAULT_AVOID_SET = new Set(DEFAULT_AVOID_GROUPS.map((g) => g.toLowerCase()));
// Shown in Settings → Scoring so the owner can delete CAM (or add more). Factory scoring
// still uses the SOURCE table; this line is the on/off switch for that built-in penalty.
const DEFAULT_SCORING_KEYWORDS = [{ term: 'CAM', score: -8000 }];
const CAM_KEYWORD_RE = /^(cam|camrip|hd-?cam|hqcam|hd-?ts|tsrip|telesync|telecine|hd-?tc|tcrip|ts|dcp-?rip|dcp|pre-?dvd|pdvd|dvdscr|screener|workprint|hc\.?v\d+)$/i;
// 3D split-screen formats (TRaSH penalizes 3D heavily so normal TVs never auto-play Half-SBS/Half-OU).
const THREE_D_RE = /\b(?:3d[ ._-]?(?:sbs|hsbs|ou|hou|blu-?ray|bdremux|remux|1080p|2160p)|(?:1080p|2160p|blu-?ray|bdremux|remux)[ ._-]?3d|h?sbs|half[ ._-]?sbs|half[ ._-]?ou|side[ ._-]?by[ ._-]?side)\b/i;
// Built-in TRaSH press-play rules surfaced in Settings → Catalog → Scoring so the owner can
// inspect and toggle each rule individually without editing raw regexes.
const BUILTIN_SCORING_RULES = [
  { id: 'cam', label: 'Block theater CAM & Telesync', desc: 'Hides CAM, HDCAM, TS, Telesync, and HC.V2 rips from auto-play and Sources.', score: -8000 },
  { id: '3d', label: 'Block 3D split-screen (SBS / OU)', desc: 'Prevents Half-SBS / Half-OU 3D releases from auto-playing on 2D TVs.', score: -8000 },
  { id: 'hardcoded-subs', label: 'Penalize hardcoded subtitles', desc: 'Demotes KORSUB, HARDSUB, and HC.HDRip burned-in subtitle releases.', score: -200 },
  { id: 'upscaled', label: 'Penalize upscaled / fake 4K', desc: 'Demotes AI-upscaled or fake 4K encodes.', score: -150 },
  { id: 'hevc-at-hd', label: 'Prefer H.264 over 1080p x265', desc: 'TRaSH rule: avoids starved 1080p HEVC micro-encodes when H.264 WEB-DL/BluRay exists.', score: -35 },
  { id: 'audio-description', label: 'Demote Audio Description (AD)', desc: 'Avoids narrated descriptive-audio releases unless no normal copy exists.', score: -600 },
  { id: 'stream-first-remux', label: 'Fast-start: WEB-DL before unverified Remux', desc: 'Starts faster by ranking lean WEB-DLs ahead of huge unverified BluRay Remuxes.', score: -50 },
  { id: 'low-quality-xvid', label: 'Penalize legacy XviD / DivX', desc: 'Demotes old low-efficiency AVI/XviD encodes.', score: -20 },
];
const VALID_BUILTIN_RULE_IDS = new Set(BUILTIN_SCORING_RULES.map((r) => r.id));
function isCamKeywordTerm(term) {
  return CAM_KEYWORD_RE.test(String(term || '').trim());
}
function disabledRulesSetOf(customScoring) {
  if (!customScoring) return null;
  if (customScoring._disabledSet) return customScoring._disabledSet;
  if (!Array.isArray(customScoring.disabledRules) || !customScoring.disabledRules.length) return null;
  return new Set(customScoring.disabledRules.map((id) => String(id).trim().toLowerCase()));
}
function ruleDisabled(customScoring, ruleId) {
  const set = disabledRulesSetOf(customScoring);
  return !!(set && set.has(ruleId));
}
function camScoringEnabled(customScoring) {
  if (!customScoring) return true;
  if (ruleDisabled(customScoring, 'cam')) return false;
  const kw = customScoring.keywords;
  if (!Array.isArray(kw)) return true;
  return kw.some((k) => isCamKeywordTerm(k && k.term));
}
const BAD_FLAGS = [
  // "HC" only means hardcoded subs when it sits next to a low source token (HC.HDRip / HC.HDTC) —
  // a bare "HC" (group fragment, unrelated token) must NOT eat a −200. korsub/hardsub/hardcoded are
  // unambiguous on their own.
  { key: 'hardcoded-subs', score: -200, re: /\bhc[ ._-](?:v\d+|hdrip|hdtc|hdcam|hdts|cam|ts|web|webrip|bdrip|dvdrip)\b|\b(?:korsub|hardsub|hardcoded)\b/i },
  { key: 'upscaled', score: -150, re: /\b(upscal(?:e|ed|ing)?|fake4k)\b/i },
  { key: 'sample', score: -1000, re: /\bsample\b/i },
];

// NOT THE MOVIE — disqualified outright (below the pipeline's -5000 playability cutoff).
// Both bit real users: a brand-new film with no video releases auto-played its SOUNDTRACK
// album (FLAC + cover art), and "Inception ... Special Features BluRay REMUX" (the 59-min
// bonus disc) outranked the actual film.
const NOT_THE_MOVIE = [
  { key: 'soundtrack', re: /\b(ost|soundtracks?|original[ ._-]+(motion[ ._-]+picture|tv|series)?[ ._-]*soundtrack|score[ ._-]+album)\b/i },
  { key: 'extras-disc', re: /\b(special[ ._-]+features?|bonus[ ._-]+(disc|features?|content)|extras[ ._-]+only|behind[ ._-]+the[ ._-]+scenes|featurettes?|deleted[ ._-]+scenes|bloopers|gag[ ._-]+reel)\b/i },
];
// Trailers/teasers/promos/making-of: only check the post-title tail (after year/SxxEyy/title words)
// so real titles like "Trailer Park Boys" never false-match, while "Movie 2026 Official Trailer 4K" is caught.
const TRAILER_OR_PROMO_RE = /\b(official[ ._-]+(?:trailer|teaser)|trailers?|teasers?|sneak[ ._-]+peek|making[ ._-]+of|fan[ ._-]+edit|promo[ ._-]+clip)\b/i;
// Audio-only heuristic: music-format markers WITHOUT any video marker. (FLAC alone must NOT
// trigger — real movie remuxes carry FLAC *audio tracks* next to 2160p/x265 markers.)
const VIDEO_MARKER = /\b(2160p|1080p|720p|576p|480p|x26[45]|h[. ]?26[45]|hevc|avc|xvid|divx|av1|blu-?ray|web[ ._-]?(dl|rip)|hdtv|remux|bd(rip|remux)?|dvd(rip)?|hdr|dovi|dv)\b/i;
const AUDIO_MARKER = /\b(flac|mp3|m4a|alac|24bit|16bit|44[.1]*khz|48khz|96khz|vinyl|cd[ ._-]?rip|discography|web[ ._-]?flac)\b/i;
function notTheMovie(name, wantedTitle = '') {
  for (const t of NOT_THE_MOVIE) if (t.re.test(name)) return t.key;
  const { tail } = splitTitleForLangScan(name, wantedTitle);
  if (tail && TRAILER_OR_PROMO_RE.test(tail)) return 'trailer';
  if (AUDIO_MARKER.test(name) && !VIDEO_MARKER.test(name)) return 'audio-only';
  return null;
}

// AUDIO DESCRIPTION — a narrator describing the picture. Viewers who did not ask for it hate it, and
// streaming rips post it as its own release ("with.Audio.Description" next to the normal one).
// Only unambiguous spellings: a title word "Ad" (Ad Astra), "A.D.", "Bad", "Head", "ADD" or a group
// named AD/DVS must not count. Letters/digits around a match are the boundary ("_" is a separator
// in scene names, so \b would miss Audio_Description). The trailing -GROUP is cut off first.
const AUDIO_DESCRIPTION_RELEASE = /(?<![a-z0-9])(?:audio[ ._-]?descri(?:ption|bed)|descriptive[ ._-]+(?:audio|video)|described[ ._-]+video|with[ ._-]+ad|dvs)(?![a-z0-9])/i;
function isAudioDescriptionRelease(name) {
  const n = String(name || '').trim().replace(/\.(mkv|mp4|avi|nzb)$/i, '').replace(/-[A-Za-z0-9]+$/, '');
  return AUDIO_DESCRIPTION_RELEASE.test(n);
}

// Whole-disc images and 7z posts cannot stream. Largest-first Sources sorts put these
// on top (50–80GB COMPLETE.BLURAY / ISO). Name them here so Auto skips them and a
// failed tap can walk the next file without a full NZB mount.
function unstreamableContainer(name) {
  const n = String(name || '');
  if (/\.iso\b|\biso\b/i.test(n)) return 'iso';
  if (/\bbdmv\b/i.test(n)) return 'bdmv';
  if (/\.7z\b|\b7zip\b/i.test(n)) return '7z';
  const encodeHint = /\b(remux|bdremux|web-?dl|webrip|hdtv|x26[45]|h\.?26[45]|hevc|avc|mkv)\b/i.test(n);
  if (/\b(untouched|uhd[ ._-]?disc|full[ ._-]?disc|bd25|bd50|bd66|bd100)\b/i.test(n) && !encodeHint) return 'full-disc';
  if (/\bcomplete[ ._-]?(uhd[ ._-]?)?(bluray|blu-?ray)\b/i.test(n) && !encodeHint) return 'full-disc';
  return null;
}

function matchSource(name) {
  const cleaned = stripTrailingGroupForSource(name);
  for (const t of SOURCE) {
    if (t.key === 'cam') {
      if (t.re.test(cleaned)) return t;
    } else if (t.re.test(name)) {
      return t;
    }
  }
  return null;
}
function matchOne(name, table) {
  if (table === SOURCE) return matchSource(name);
  for (const t of table) if (t.re.test(name)) return t;
  return null;
}
function groupOf(name) {
  const m = /-([A-Za-z0-9]+)(?:\.[A-Za-z0-9]+)?$/.exec(name.trim());
  return m ? m[1] : null;
}

// Parse a release name into structured attributes.
function parseRelease(name) {
  const res = matchOne(name, RES);
  const source = matchOne(name, SOURCE);
  const codec = matchOne(name, CODEC);
  const features = FEATURE.filter((f) => f.re.test(name)).map((f) => f.key);
  const bad = BAD_FLAGS.filter((b) => b.re.test(name)).map((b) => b.key);
  const group = groupOf(name);
  let groupScore = 0, groupClass = 'unknown';
  if (group) {
    const hit = GROUP_TIER_MAP.get(group.toLowerCase());
    if (hit) { groupScore = hit.score; groupClass = hit.groupClass; }
  }
  return {
    resolution: res ? res.key : 'unknown', resolutionRank: res ? res.rank : 2,
    source: source ? source.key : 'unknown', codec: codec ? codec.key : 'unknown',
    features, bad, group, groupScore, groupClass,
    ...releaseAudioFacts(name),
  };
}

// Brief 137 step 6: the audio a release NAME says, for the Sources drawer and "Other versions"
// ("TrueHD 7.1 Atmos", "DTS-HD MA 5.1", "DDP 5.1"). Names only: the file is never read for this.
function releaseAudioFacts(name) {
  const s = String(name || '');
  let audio = '';
  if (/\btruehd(?=\d|\b|atmos)/i.test(s)) audio = 'truehd';
  else if (/\bdts[ ._:-]?x\b/i.test(s)) audio = 'dts-x';
  else if (/\b(?:dts[ ._-]?hd[ ._-]?ma|dtsma|dts[ ._-]?ma)(?=\d|\b)/i.test(s)) audio = 'dts-hd-ma';
  else if (/\bdts[ ._-]?hd(?=\d|\b)/i.test(s)) audio = 'dts-hd';
  else if (/\bdts(?=\d|\b)/i.test(s)) audio = 'dts';
  else if (/\b(?:ddpa?(?=\d|\b)|dd\+|e-?ac-?3)/i.test(s)) audio = 'ddp';
  else if (/\b(?:dd(?=\d|\b|-ex)|ac-?3\b|dolby[ ._]?digital\b)/i.test(s)) audio = 'dd';
  else if (/\b(?:l?pcm)(?=\d|\b)/i.test(s)) audio = 'pcm';
  else if (/\bflac(?=\d|\b)/i.test(s)) audio = 'flac';
  else if (/\bopus(?=\d|\b)/i.test(s)) audio = 'opus';
  else if (/\baac(?=\d|\b)/i.test(s)) audio = 'aac';
  const ch = s.match(/(?<![0-9])([2567])\.([01])(?![0-9])/);
  return { audio, channels: ch ? `${ch[1]}.${ch[2]}` : '' };
}

// Explicit language tags in scene names. English-tagged or untagged releases are assumed
// original-language for English/unknown titles; for foreign-original titles, tags matching
// that original language are not punished. MULTi/DL/dual carry an extra audio track.
const LANGUAGE_ALIASES = new Map([
  ['eng', 'en'], ['english', 'en'],
  ['ger', 'de'], ['german', 'de'], ['deu', 'de'],
  ['fre', 'fr'], ['fra', 'fr'], ['french', 'fr'], ['truefrench', 'fr'], ['vff', 'fr'], ['vfq', 'fr'], ['vf2', 'fr'],
  ['italian', 'it'], ['ita', 'it'],
  ['spanish', 'es'], ['castellano', 'es'], ['latino', 'es'], ['spa', 'es'], ['esp', 'es'],
  ['hindi', 'hi'], ['hin', 'hi'], ['tamil', 'ta'], ['tam', 'ta'], ['telugu', 'te'], ['tel', 'te'],
  ['polish', 'pl'], ['pol', 'pl'], ['turkish', 'tr'], ['tur', 'tr'],
  ['swedish', 'sv'], ['swe', 'sv'], ['norwegian', 'no'], ['nor', 'no'], ['danish', 'da'], ['dan', 'da'], ['finnish', 'fi'], ['fin', 'fi'], ['nordic', 'nordic'],
  ['dutch', 'nl'], ['flemish', 'nl'], ['nld', 'nl'], ['dut', 'nl'],
  ['russian', 'ru'], ['rus', 'ru'],
  ['czech', 'cs'], ['cze', 'cs'], ['hungarian', 'hu'], ['hun', 'hu'],
  ['korean', 'ko'], ['kor', 'ko'], ['japanese', 'ja'], ['jpn', 'ja'],
  ['arabic', 'ar'], ['ara', 'ar'],
  ['persian', 'fa'], ['farsi', 'fa'], ['fas', 'fa'], ['per', 'fa'], ['fa', 'fa'],
  ['portuguese', 'pt'], ['por', 'pt'], ['dublado', 'pt'], ['ptbr', 'pt'], ['pt', 'pt'],
  ['chinese', 'zh'], ['chi', 'zh'], ['zho', 'zh'], ['mandarin', 'zh'], ['cantonese', 'zh'], ['zh', 'zh'],
  ['greek', 'el'], ['gre', 'el'], ['ell', 'el'], ['el', 'el'],
  ['hebrew', 'he'], ['heb', 'he'], ['he', 'he'],
  ['thai', 'th'], ['tha', 'th'], ['th', 'th'],
  ['romanian', 'ro'], ['rum', 'ro'], ['ron', 'ro'], ['ro', 'ro'],
  ['ukrainian', 'uk'], ['ukr', 'uk'], ['uk', 'uk'],
  ['vietnamese', 'vi'], ['vie', 'vi'], ['vi', 'vi'],
  ['indonesian', 'id'], ['ind', 'id'], ['id', 'id'],
]);
const LANG_TAG = /\b(english|eng|german|ger|deu|french|fre|fra|vff|vfq|vf2|truefrench|italian|ita|spanish|castellano|latino|spa|esp|hindi|hin|tamil|tam|telugu|tel|polish|pol|turkish|tur|nordic|swedish|swe|norwegian|nor|danish|dan|finnish|fin|dutch|flemish|nld|dut|russian|rus|czech|cze|hungarian|hun|korean|kor|japanese|jpn|arabic|ara|persian|farsi|fas|per|portuguese|por|dublado|ptbr|chinese|chi|zho|mandarin|cantonese|greek|gre|ell|hebrew|heb|thai|tha|romanian|rum|ron|ukrainian|ukr|vietnamese|vie|indonesian|ind)\b/i;
// Dub/scene codes that never appear as ordinary English movie title words (safe to scan anywhere).
const UNAMBIGUOUS_LANG_TAG = /\b(truefrench|vff|vfq|vf2|castellano|latino|dublado|ptbr|nordic|ger|deu|fre|fra|ita|rus|ara|eng)\b/i;
const VOST_TAG = /\b(vostfr|vost)\b/i;
function isDualAudio(name) {
  const n = String(name || '');
  if (/\b(dual|multi|2audio|\d?audios|ita[ ._-]?eng|eng[ ._-]?ita)\b/i.test(n)) return true;
  // Scene `.DL.` means dual-language. Do not treat WEB-DL / WEBDL as dual audio.
  return /(?<!web)[._-]dl(?:[._-]|$)/i.test(n);
}
function normalizeLanguageCode(raw) {
  const s = String(raw || '').trim().toLowerCase().replace(/[^a-z]/g, '');
  if (!s) return '';
  return LANGUAGE_ALIASES.get(s) || s.slice(0, 2);
}
// Slice a release name into { head, tail } at the first structural boundary (year or SxxEyy) after
// the opening title token, so nationality words inside English titles ("The Italian Job", "The
// French Dispatch", "The Danish Girl") are never misread as foreign-dub audio tags.
function splitTitleForLangScan(name, wantedTitle) {
  const s = String(name || '');
  const boundaryRe = /(?:^|[ ._\-(\[])((?:19|20)\d{2}|s\d{1,2}(?:[ ._-]?e\d{1,3})?|\d{1,2}x\d{1,3})(?=$|[ ._\-)\]])/gi;
  let m;
  while ((m = boundaryRe.exec(s))) {
    // Skip a year sitting at the very start of the title (1917, 2001 A Space Odyssey, 1923).
    if (m.index === 0 && /^(?:19|20)\d{2}$/.test(m[1])) continue;
    return { head: s.slice(0, m.index), tail: s.slice(m.index) };
  }
  if (wantedTitle) {
    const titleWords = String(wantedTitle).toLowerCase().replace(/['’`]/g, '').match(/[a-z0-9]+/g) || [];
    if (titleWords.length) {
      // Strip matching leading title tokens when there is no year/SxxEyy marker.
      let pos = 0;
      let wi = 0;
      const tokRe = /[A-Za-z0-9]+/g;
      let tm;
      while ((tm = tokRe.exec(s)) && wi < titleWords.length) {
        const tok = tm[0].toLowerCase();
        if (tok === titleWords[wi]) { pos = tm.index + tm[0].length; wi++; continue; }
        if (['the', 'a', 'an', 'and'].includes(titleWords[wi])) { wi++; tokRe.lastIndex = tm.index; continue; }
        break;
      }
      if (pos > 0) return { head: s.slice(0, pos), tail: s.slice(pos) };
    }
  }
  return { head: '', tail: s };
}
function releaseLanguageTags(name, wantedTitle) {
  const { head, tail } = splitTitleForLangScan(name, wantedTitle);
  const out = [];
  const seen = new Set();
  const scan = (text, pattern) => {
    if (!text) return;
    const re = new RegExp(pattern.source, 'gi');
    let m;
    while ((m = re.exec(text))) {
      const code = normalizeLanguageCode(m[1]);
      if (!code || seen.has(code)) continue;
      seen.add(code);
      out.push(code);
    }
  };
  scan(head, UNAMBIGUOUS_LANG_TAG);
  scan(tail, LANG_TAG);
  return out;
}
function releaseLanguageTag(name, wantedTitle) {
  return releaseLanguageTags(name, wantedTitle)[0] || '';
}
function hasEnglishAudioHint(name, wantedTitle) {
  const { tail } = splitTitleForLangScan(name, wantedTitle);
  const n = tail || String(name || '');
  if (VOST_TAG.test(String(name || '')) && !/\b(truefrench|vff|vfq|vf2)\b/i.test(String(name || ''))) return false;
  // "English" next to a sub token is captions, not an English soundtrack.
  if (/\b(?:eng(?:lish)?[ ._-]?subs?|subs?[ ._-]?eng(?:lish)?|engsub)\b/i.test(n) && !isDualAudio(name)) return false;
  return /\b(english|eng)\b/i.test(n) || /\b(en[ ._-]?ita|ita[ ._-]?eng)\b/i.test(n);
}

// Streamability + health → score. Store RAR / flat = instant; compressed = playable but slow;
// encrypted/unsupported = unplayable in Phase 1.
const STREAM_SCORE = {
  flat: 60, store: 60, compressed: -300,
  // Store-RAR extents did not map this copy. Demote it, do not treat it like 7z — the next
  // indexer's FLUX/WEB-DL of the same name is often a healthy store post.
  unmappable: -2000,
  encrypted: -100000, unsupported: -100000,
};
const HEALTH_SCORE = {
  verified: 40, unverified: 0, degraded: -120, blocked: -100000,
  missing: -100000,                 // provider confirmed the article is gone
  'probe-timeout': -800,             // slow first article: skip now, demote for later
  'mount-failed': -2000, 'uncached': -1500, 'fetch-failed': -200, // remembered failures from the verdict cache
  // The player declared this source dead MID-PLAYBACK (stall/rot after a clean mount+health gate)
  // and recovery abandoned it. Without this, the next resume re-ranked the same rotten release #1
  // and served it again ("resume keeps picking the same bad source"). Softer than mount-failed —
  // a stall can also be the viewer's line, and the verdict-cache TTL forgives it in hours.
  'playback-failed': -800,
  // The probed file runs a different length than THIS catalog title (86 min file on a 173 min
  // film): a same-name different film. Never auto-play it for this title again; Sources still
  // lists it with the reason so the viewer can override on purpose.
  'wrong-runtime': -100000,
};

// Score one candidate against a user policy.
//   candidate: { name, sizeBytes?, streamClass?, health?, indexer?, ... }
//   policy:    { maxResolutionRank? (0..4), preferSmaller?, sizePreferenceGB? }
function scoreRelease(candidate, policy = {}) {
  const a = parseRelease(candidate.name);
  const reasons = [];
  let score = 0;
  const add = (label, n) => { if (n) { score += n; reasons.push(`${label} ${n > 0 ? '+' : ''}${n}`); } };

  // Resolution within the cap. Over-cap is disqualified so "1080p" means pick a 1080p
  // source, not a better-scored 4K source that will later need transcoding.
  // Unknown resolution is treated as neutral — never penalized as over-cap, never boosted as
  // if it were 720p (a missing token must not outrank a known low-res or get an SD user rejected).
  const cap = Number.isInteger(policy.maxResolutionRank) ? policy.maxResolutionRank : 4;
  if (a.resolution === 'unknown') add('res unknown', 0);
  else if (a.resolutionRank > cap) add(`over-cap ${a.resolution}`, -100000);
  else add(`res ${a.resolution}`, RES_LADDER[a.resolutionRank] ?? a.resolutionRank * 30); // higher allowed res preferred
  if (Number.isInteger(policy.adminMaxResolutionRank) && a.resolutionRank > policy.adminMaxResolutionRank) reasons.push(`over-admin-cap ${a.resolution}`);
  if (Number.isInteger(policy.exactResolutionRank) && a.resolutionRank !== policy.exactResolutionRank) {
    add(`not-requested-resolution ${a.resolution}`, -100000);
  }
  // An EXPLICIT resolution pick (the detail-page 4K toggle) outweighs source/size shaping —
  // the user asked for this resolution, so matching releases lead; others stay as fallbacks.
  if (Number.isInteger(policy.preferResolutionRank) && a.resolution !== 'unknown'
      && a.resolutionRank === policy.preferResolutionRank && a.resolutionRank <= cap) {
    add(`preferred ${a.resolution}`, 400);
  }
  // Exact-year preference: the matcher accepts ±1 (regional release-date drift), but between two
  // otherwise-equal releases the true year must win — an adjacent-year duplicate/re-release should
  // only play when nothing exact exists. +20 breaks same-tier ties without outranking a full
  // resolution step (RES_LADDER spacing ≥30) or a group-tier bump.
  if (Number.isInteger(policy.wantedYear)) {
    // Leading year tokens are the TITLE (1917, 1923, 2012). Only a year AFTER the title is
    // a scene release year (Lioness.2023, Movie.2024). Rank only — never hide.
    const toks = String(candidate.name || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/);
    const years = [];
    for (let i = 0; i < toks.length; i++) {
      if (i === 0 || !/^(19|20)\d{2}$/.test(toks[i])) continue;
      years.push(+toks[i]);
    }
    if (years.includes(policy.wantedYear)) add('exact year', 20);
    else if (years.length && !years.some((y) => Math.abs(y - policy.wantedYear) <= 1)) add('wrong year', -250);
  }

  const src = matchOne(candidate.name, SOURCE);
  if (src && (src.key !== 'cam' || camScoringEnabled(policy.customScoring))) {
    add(`source ${src.key}`, src.score);
  }
  // Press-play, not archive: an unverified remux is usually the pretty dead NZB (NNTP 430 /
  // compressed). Prefer a same-res WEB-DL until health/store is proven. A verified store remux
  // keeps the raw remux bonus so remux fans still get the file they asked for.
  if (src && src.key === 'remux'
      && !ruleDisabled(policy.customScoring, 'stream-first-remux')
      && candidate.health !== 'verified'
      && candidate.streamClass !== 'store'
      && candidate.streamClass !== 'flat') {
    add('stream-first-remux', -50);
  }
  const cod = matchOne(candidate.name, CODEC);
  if (cod && !(cod.key === 'xvid' && ruleDisabled(policy.customScoring, 'low-quality-xvid'))) {
    add(`codec ${cod.key}`, cod.score);
  }
  // TRaSH rejects 1080p x265 (-10000). We only soft-demote: 1080p HEVC stays a fallback when
  // no H.264 exists (FROM MeGusta), but a same-res WEB-DL H.264 must win when both are listed.
  if (a.codec === 'hevc' && a.resolutionRank <= 3 && a.resolution !== 'unknown'
      && !ruleDisabled(policy.customScoring, 'hevc-at-hd')) {
    add('hevc-at-hd', -35);
  }
  // atmos/truehd/dts-hd are scored by the device-aware passthrough block below (a +passthrough OR a
  // −unsupported verdict). Crediting them HERE too double-counted — it diluted the unsupported penalty
  // and inflated the passthrough bonus. Skip them in the flat loop; the passthrough block is authority.
  // Dolby Vision is the same class of problem: a +18 boost made Profile-5 remuxes jump the queue
  // on Chrome/mixed TVs. Only boost when the device said it can do DV.
  const hasHdrFallback = a.features.includes('hdr') || a.features.includes('hdr10plus');
  for (const f of FEATURE) {
    if (f.key === 'atmos' || f.key === 'truehd' || f.key === 'dts-hd') continue;
    if (f.key === 'dovi') {
      if (!f.re.test(candidate.name)) continue;
      if (policy.dolbyVision === true) add('dovi', f.score);
      // Separate DV-only (Profile 5 — green/purple on non-DV displays/browsers) from DV+HDR10
      // hybrid (falls back cleanly to HDR10 on non-DV screens).
      else if (policy.dolbyVision === false) add(hasHdrFallback ? 'dv-hdr-compat' : 'dv-compat', hasHdrFallback ? -15 : -120);
      else add('dv-unverified', hasHdrFallback ? -8 : -45);
      continue;
    }
    if (f.re.test(candidate.name)) add(f.key, f.score);
  }
  for (const b of BAD_FLAGS) {
    if ((b.key === 'hardcoded-subs' || b.key === 'upscaled') && ruleDisabled(policy.customScoring, b.key)) continue;
    if (b.re.test(candidate.name)) add(b.key, b.score);
  }
  if (!ruleDisabled(policy.customScoring, '3d') && THREE_D_RE.test(candidate.name)) {
    add('3d-format', -8000);
  }
  // More than any same-quality difference and the preferred-4K bonus (+400), so every healthy normal
  // release wins, even a lower resolution. Less than the −800 class (a copy that failed in playback, a
  // probe timeout, a foreign dub): a healthy AD copy plays before a copy known to be bad, and an
  // English narration track is still English, unlike a French dub. Far above the −5000 line.
  if (!ruleDisabled(policy.customScoring, 'audio-description') && isAudioDescriptionRelease(candidate.name)) {
    add('audio-description', -600);
  }
  // Comedy/commentary-only alternate tracks (e.g. RiffTrax) should never auto-play over a normal
  // copy of the film, while staying manually pickable in Sources if a viewer explicitly wants them.
  if (RIFFTRAX_COMMENTARY_RE.test(candidate.name)) {
    add('rifftrax-commentary', -900);
  }
  const hasTrueHd = a.features.includes('truehd');
  const hasDtsHd = a.features.includes('dts-hd');
  const hasAtmos = a.features.includes('atmos');
  const hasDdp = a.features.includes('ddp');
  const hasPlainDts = a.audio === 'dts' && !hasDtsHd;
  if ((hasTrueHd || hasDtsHd || hasAtmos) && policy.audioDecodesLossless) {
    // The Windows app (libmpv) decodes TrueHD and DTS-HD itself, so lossless sound is not a reason
    // to mark a source down there. Not a boost either: a lossless remux is big and often dead, and a
    // boost would add a failed mount before the fallback (brief 136 B4).
    reasons.push('decodes-lossless-audio 0'); // add() drops zero; keep the verdict visible in Sources
  } else if (hasTrueHd || hasDtsHd || hasAtmos) {
    const pass = !!policy.audioPassthrough;
    if (hasTrueHd) add(policy.audioTrueHd && pass ? 'passthrough-truehd' : 'unsupported-truehd', policy.audioTrueHd && pass ? 110 : -120);
    if (hasDtsHd) add(policy.audioDtsHd && pass ? 'passthrough-dts-hd' : 'unsupported-dts-hd', policy.audioDtsHd && pass ? 90 : -110);
    if (hasAtmos) {
      const atmosOk = pass && ((hasTrueHd && policy.audioTrueHd) || (hasDdp && policy.audioEac3Joc) || (!hasTrueHd && !hasDtsHd && policy.audioEac3Joc));
      // DDP+Atmos (E-AC-3 JOC) is backwards-compatible with plain E-AC-3 receivers/TVs: when the
      // client explicitly declared E-AC-3 support, do not penalize it just because Atmos passthrough
      // is off. Unknown/browser clients (audioEac3 !== true) keep the full -45.
      if (atmosOk) add('passthrough-atmos', 55);
      else if (!(hasDdp && !hasTrueHd && !hasDtsHd && policy.audioEac3 === true)) add('unsupported-atmos', -45);
    }
  }
  if (hasPlainDts && policy.audioDts === false && !policy.audioDecodesLossless) {
    add('unsupported-dts', -65);
  }
  if (policy.lowPowerDevice && a.resolutionRank >= 4 && a.resolution !== 'unknown') {
    if (a.source === 'remux') add('device-heavy-remux', -180);
    if (a.features.includes('truehd') || a.features.includes('dts-hd')) add('device-heavy-audio', -140);
    if (a.features.includes('dovi') && policy.dolbyVision === false) add('unsupported-dolby-vision', -220);
  }
  if (policy.lowPowerDevice && a.resolutionRank <= 3) {
    // Budget Android TV boxes and older Chromecast-class devices often report HEVC/AV1
    // support but still start, seek, or recover more reliably on AVC for 1080p playback.
    // Keep newer codecs as fallbacks/manual picks, but make the default safer and faster.
    if (a.codec === 'avc') add('device-safe-avc', 45);
    if (a.codec === 'hevc') add('device-heavy-hevc-hd', -110);
    if (a.codec === 'av1') add('device-heavy-av1-hd', -120);
  }
  // A device that reported NO AV1 hardware decoder (e.g. an Nvidia Shield / Tegra X1) software-decodes
  // AV1 — fine for SD, ruinous for 4K (it stutters, can't fill the buffer, and "falls back"). De-rank
  // AV1 hard at ALL resolutions so a decodable HEVC/AVC source always wins; keep it above the -100000
  // disqualify so an AV1-only title still plays (as a software-decoded last resort) rather than 404.
  if (policy.av1Hardware === false && a.codec === 'av1') add('no-av1-hardware-decode', -260);
  // A browser that told the server it cannot decode HEVC (DEV-1): a video-copy remux would give it
  // sound over a black picture. Prefer H.264; HEVC stays playable (it then goes to transcode).
  if (policy.browserHevc === false && a.codec === 'hevc') add('browser-no-hevc', -150);
  // Soundtracks / bonus discs / trailers / bare music rips are never what "press play on a movie" means.
  const ntm = notTheMovie(candidate.name, policy.wantedTitle);
  if (ntm) add(`not-the-movie:${ntm}`, -100000);
  const badContainer = unstreamableContainer(candidate.name);
  if (badContainer) add(`unstreamable-container:${badContainer}`, -100000);
  // Dead unseeded public torrents (explicitly 0 seeders and not cached on any Debrid provider)
  // cannot be downloaded and are the #1 spam vector for fake unreleased movies on Knaben/APIBay.
  if (candidate.sourceKind === 'debrid'
      && candidate.builtInSource
      && !candidate.cached
      && !candidate.fromCloud
      && !candidate.fromMemory
      && candidate.seeders === 0) {
    add('dead-unseeded-torrent', -100000);
  }
  // Language shaping: English (or the owner's saved audio language) beats a higher-res
  // French/German dub. +400 preferred-4K used to outrun the old −150/−350 penalties.
  // VOSTFR is original audio + foreign subs, not a dub. Unlabeled MULTi is a mild hit so
  // a clean English WEB-DL still wins, but a MULTI with English aboard can still play.
  // The word "English" is a weak hint, not proof — French/Italian dubs print it for subs
  // or ITA.ENG duals, and Lioness YELLO/HONE names said English while the file was French.
  // Read EVERY language token: a FRENCH/VFF/GERMAN tag without MULTi/DL is a dub even if
  // English also appears. Untagged English-original WEB-DLs are assumed original audio
  // (almost the same weight as a clean English token) so NTb/FLUX are not 80 points behind.
  const originalLang = normalizeLanguageCode(policy.originalLanguage);
  const preferredAudio = normalizeLanguageCode(policy.preferredAudioLanguage || 'en') || 'en';
  const dual = isDualAudio(candidate.name);
  const vost = VOST_TAG.test(candidate.name) && !/\b(truefrench|vff|vfq|vf2)\b/i.test(candidate.name);
  const tags = vost ? [] : releaseLanguageTags(candidate.name, policy.wantedTitle);
  const taggedLang = tags[0] || '';
  const foreignDubTags = tags.filter((t) => t !== preferredAudio && (!originalLang || t !== originalLang));
  const englishHint = hasEnglishAudioHint(candidate.name, policy.wantedTitle);
  const soloFrenchDub = /\b(truefrench|vff|vfq|vf2)\b/i.test(candidate.name) && !dual;
  const multiAudioWithPreferred = !soloFrenchDub && tags[0] === preferredAudio && foreignDubTags.length >= 2 && (preferredAudio !== 'en' || englishHint);
  const matchesPreferred = tags.includes(preferredAudio) || (preferredAudio === 'en' && englishHint && !foreignDubTags.length);
  const matchesOriginal = originalLang && tags.includes(originalLang) && originalLang !== preferredAudio;
  if (vost && (!originalLang || originalLang === 'en' || originalLang === preferredAudio)) {
    add('original-audio-foreign-subs', 10);
  } else if (vost && originalLang && originalLang !== preferredAudio) {
    add('original-language', -20);
    if (preferredAudio === 'en') add('no-preferred-audio-hint', -40);
  } else if (foreignDubTags.length && !dual && !multiAudioWithPreferred) {
    add('foreign-dub', -800);
  } else if (matchesPreferred) {
    add((dual || multiAudioWithPreferred) ? 'preferred-dual-audio' : 'preferred-language', (dual || multiAudioWithPreferred) ? 40 : 60);
  } else if (matchesOriginal) {
    add(dual ? 'original-dual-audio' : 'original-language', dual ? 20 : -20);
    if (!dual && preferredAudio === 'en') add('no-preferred-audio-hint', -40);
  } else if (taggedLang) {
    add(dual ? 'foreign-dual' : 'foreign-dub', dual ? -600 : -800);
  } else if (dual && !englishHint) {
    add('unlabeled-multi', -120);
  } else if (!originalLang || originalLang === preferredAudio) {
    add(dual ? 'assumed-original-dual' : 'assumed-original-audio', dual ? 30 : 50);
  } else {
    add('assumed-original-language', -20);
    if (preferredAudio === 'en') add('no-preferred-audio-hint', -40);
  }

  // Admin scoring tweaks (TRaSH-style custom formats). Built-in weights are the recommended default;
  // when custom lists are active (replaceDefaultGroups), removing a default group actually removes
  // its bonus/penalty, and adding custom groups boosts/avoids them cleanly.
  const cs = policy.customScoring || {};
  let gScore = a.groupScore, gClass = a.groupClass;
  if (a.group) {
    const g = a.group.toLowerCase();
    const trustedSet = cs._trustedSet || (Array.isArray(cs.groupsTrusted) && cs.groupsTrusted.length
      ? new Set(cs.groupsTrusted.map((x) => String(x).trim().toLowerCase())) : null);
    const avoidSet = cs._avoidSet || (Array.isArray(cs.groupsAvoid) && cs.groupsAvoid.length
      ? new Set(cs.groupsAvoid.map((x) => String(x).trim().toLowerCase())) : null);
    if (trustedSet && trustedSet.has(g)) {
      gScore = cs.replaceDefaultGroups && DEFAULT_TRUSTED_SET.has(g) ? 25 : 50;
      gClass = cs.replaceDefaultGroups && DEFAULT_TRUSTED_SET.has(g) ? 'trusted' : 'trusted·admin';
    } else if (avoidSet && avoidSet.has(g)) {
      gScore = -50;
      gClass = 'avoid·admin';
    } else if (cs.replaceDefaultGroups && (DEFAULT_TRUSTED_SET.has(g) || DEFAULT_AVOID_SET.has(g))) {
      gScore = 0;
      gClass = 'unknown';
    }
  }
  if (gScore) add(`group ${a.group} (${gClass})`, gScore);
  const compiledKw = cs._compiledKeywords || compileCustomKeywords(cs.keywords);
  for (const k of compiledKw) {
    if (k.re.test(candidate.name)) add(`custom:${k.term}`, k.score);
  }

  // A TMDB episode that is a two-part hour-long in release numbering (brief 127: The Office
  // "Niagara" = release S06E04 + S06E05). A release holding both parts plays the whole episode;
  // a Part 1 file alone stays a fallback.
  const span = policy.wantedEpisode;
  let coversTwoParter = false;
  let partOneOfTwoOnly = false;
  if (span && Number.isInteger(+span.eTo) && +span.eTo > +span.e) {
    const n = String(candidate.name || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ');
    const s = +span.s, a = +span.e, b = +span.eTo;
    const list = new RegExp(`\\bs0?${s}((?:\\s?e0?\\d{1,3}){2,})\\b`).exec(n);
    const eps = list ? [...list[1].matchAll(/e0?(\d{1,3})/g)].map((m) => +m[1]) : [];
    coversTwoParter = eps.length >= 2 && (eps.includes(a) && eps.includes(b) || (eps.length === 2 && eps[0] <= a && b <= eps[1]));
    if (coversTwoParter) add('whole two-part episode', 150);
    else if (new RegExp(`\\bs0?${s}\\s?e0?${a}\\b`).test(n)) { partOneOfTwoOnly = true; add('part 1 of 2 only', -60); }
  }
  // Episode title confirmation: when a release explicitly carries the wanted episode title right
  // after SxxEyy, prefer it over untitled releases. Critical on shifted seasons (e.g. The Office
  // S7 where Peacock/HONE uses 24-ep TMDB numbering while FLUX/playWEB use 26-ep air numbering):
  // an untitled release at the shifted number is ambiguous (often the next episode!), so a
  // title-confirmed release gets a stronger +120 boost there (+45 on non-shifted seasons).
  if (policy.episodeTitle) {
    const pos = episodeOrder.positionalTitle(candidate.name);
    const titleMatched = pos.length > 0 && episodeOrder.titleNames(pos, policy.episodeTitle);
    const wantPart = episodeOrder.partNumber(policy.episodeTitle);
    const gotPart = episodeOrder.releasePartNumber(candidate.name);
    const tmdbE = policy.tmdbEpisode && Number(policy.tmdbEpisode.e);
    const shifted = !!(tmdbE && (
      (span && Number.isInteger(+span.e) && +span.e !== tmdbE)
      || (Array.isArray(policy.releaseEpisodes) && policy.releaseEpisodes.length
        && (policy.releaseEpisodes.length > 1 || Number(policy.releaseEpisodes[0]) !== tmdbE))
    ));
    if (titleMatched) {
      add('episode-title-match', shifted && !partOneOfTwoOnly ? 120 : 45);
      if (wantPart >= 1 && gotPart === wantPart) add('exact-episode-part', 20);
      // Merged/hour-long episode in TMDB (no Part 1/2 in TMDB title, >=35m) vs a release explicitly
      // labeled "Part 1" or "Part 2" only (e.g. S05E13 "Stress Relief" vs Stress.Relief.Part.1).
      if (wantPart === null && gotPart >= 1 && Number(policy.wantedRuntimeMin) >= 35 && !partOneOfTwoOnly && !coversTwoParter) {
        add('partial-episode-part', -60);
      }
    }
  }

  if (candidate.streamClass && candidate.streamClass in STREAM_SCORE) {
    add(`stream:${candidate.streamClass}`, STREAM_SCORE[candidate.streamClass]);
  }
  if (candidate.health && candidate.health in HEALTH_SCORE) {
    add(`health:${candidate.health}`, HEALTH_SCORE[candidate.health]);
  }

  // Size shaping for press-play (not archiving): a 60GB remux must NOT be the default pick —
  // its NZB alone takes tens of seconds to fetch and parse, killing time-to-first-frame.
  // Penalty ramps hard past 2× the target so the Sources drawer still offers it to remux fans.
  if (candidate.sizeBytes) {
    const gb = candidate.sizeBytes / 1e9;
    // HARD size cap (admin "max release size"): over-cap releases lose Auto Play.
    // Sources still lists them so a remux fan can tap the 60GB file.
    // Sources drawer nor auto-played. 4K has its own cap; everything else (incl. unknown res,
    // which COULD be a mislabeled monster) falls under the 1080p cap.
    const hardCap = a.resolutionRank >= 4 && a.resolution !== 'unknown' ? policy.maxSizeGb4k : policy.maxSizeGb1080;
    // A whole-season PACK requested for one episode isn't judged by its full-season size — only that one
    // episode streams. Exempt it from the HARD cap (it's still size-SHAPED below, so it stays a low-ranked
    // fallback beneath single-episode releases). Scoped to episode requests + a pack-shaped name (exact
    // wanted-season token, no single-episode token), so movies / non-episode requests are unaffected.
    const we = policy.wantedEpisode;
    let capExempt = false;
    if (we && Number.isInteger(+we.s) && Number.isInteger(+we.e)) {
      const ws = +we.s, wep = +we.e;
      // A whole-season PACK (season token + NO single-episode token, incl. verbose "Episode 7"/"EP07"),
      // OR a covering multi-episode RANGE (S02E01-E08 with start<=wanted<=end) — both stream ONE episode,
      // so the full-season size mustn't disqualify them. Matches what releaseMatches accepts; keep in sync.
      const pack = new RegExp(`\\b(s0?${ws}|season[ ._-]?0?${ws})\\b`, 'i').test(candidate.name)
        && !/\b(s\d{1,2}[ ._-]?e\d{1,3}|\d{1,2}x\d{1,3}|(?:episode|ep)[ ._-]?\d{1,3})\b/i.test(candidate.name);
      const rm = new RegExp(`\\bs0?${ws}[ ._-]?e0?(\\d{1,3})[ ._-]*e0?(\\d{1,3})\\b`, 'i').exec(candidate.name);
      const inRange = !!(rm && +rm[1] <= wep && wep <= +rm[2]);
      capExempt = pack || inRange;
      // One episode was asked for. A whole-season pack means a bigger NZB to fetch and parse and a
      // file to locate inside it before the first byte — slower start for the same picture. Keep the
      // pack as a real fallback, but an equal-quality single episode must win (Adolescence and Task
      // auto-picked the Vyndros S01 pack over the identical NF/AMZN single).
      if (pack) add('season pack for one episode', -80);
    }
    if (hardCap && gb > hardCap && !capExempt) add(`over-size-cap ${gb.toFixed(1)}GB>${hardCap}GB`, -100000);
    // Targets sized for instant start (NZB fetch+parse time scales with release size):
    // 4K ≈ 15GB (good HDR WEB-DL territory), 1080p ≈ 8GB, 720p ≈ 3.5GB. Penalty past 1.6×,
    // CLAMPED at -400: enough to keep a 50GB remux from ever auto-playing, but unclamped it
    // sank legit remuxes below outright junk and out of the Sources drawer entirely —
    // "I can't find any big 4K movies". Hiding is the manual cap's job, not the shaper's.
    // Whole-season packs (capExempt) stream only ONE episode, so skip full-season size shaping;
    // the -80 season-pack penalty above already keeps equal-quality singles ahead.
    if (!capExempt) {
      const rankForSize = a.resolution !== 'unknown' ? a.resolutionRank : cap;
      const baseTarget = rankForSize >= 4 ? 15 : rankForSize >= 3 ? 8 : 3.5;
      const runtimeScale = (!policy.sizePreferenceGB && Number(policy.wantedRuntimeMin) > 0)
        ? Math.max(0.5, Math.min(1.6, Number(policy.wantedRuntimeMin) / 110))
        : 1;
      const target = policy.sizePreferenceGB || (baseTarget * runtimeScale);
      const overshoot = Math.max(0, gb - target * 1.6);
      if (overshoot > 0) add(`oversized ${gb.toFixed(1)}GB`, -Math.min(400, Math.round(overshoot * 25)));
      if (policy.lowPowerDevice && a.resolutionRank >= 4 && a.resolution !== 'unknown') {
        const heavy4k = Math.max(0, gb - 18);
        if (heavy4k > 0) add(`device-4k-size ${gb.toFixed(1)}GB`, -Math.min(700, Math.round(heavy4k * 35)));
      }
    }
    // Sample/stub disqualifier: nothing real is <80MB. A labelled 1080p/4K under 300MB used
    // to be hard-rejected, which hid short films (Sintel 4K ~180MB) and then Play relaxed to
    // 1080p. Soft-penalize the 80–300MB band so a real-sized release still wins, but exact-4K
    // can still try the short.
    if (gb < 0.08) {
      add(`sample-or-stub ${(gb * 1000).toFixed(0)}MB`, -100000);
    } else if (gb < 0.3 && a.resolutionRank >= 3 && a.resolution !== 'unknown') {
      add(`suspiciously-small-feature ${(gb * 1000).toFixed(0)}MB`, -800);
    } else if (gb < 0.2) add('suspiciously tiny', -120);
  }

  return { score: Math.round(score), attributes: a, reasons };
}

function compileCustomKeywords(keywords) {
  if (!Array.isArray(keywords) || !keywords.length) return [];
  const out = [];
  for (const k of keywords) {
    if (!k || !k.term || !Number.isFinite(+k.score)) continue;
    if (isCamKeywordTerm(k.term)) continue; // CAM on/off is the SOURCE cam rule, not a second penalty
    const safe = String(k.term).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '[ ._-]');
    try {
      out.push({
        term: k.term,
        score: Math.max(-5000, Math.min(5000, Math.round(+k.score))),
        re: new RegExp(`\\b${safe}\\b`, 'i'),
      });
    } catch { /* a malformed term never breaks ranking */ }
  }
  return out;
}

// Precompile policy Sets & RegExps once per rankReleases() pass so 200+ candidate searches avoid
// repeated Set/RegExp allocations inside scoreRelease().
function compileScoringPolicy(policy) {
  if (!policy || typeof policy !== 'object') return policy || {};
  const cs = policy.customScoring;
  if (!cs || typeof cs !== 'object') return policy;
  const compiledCs = {
    ...cs,
    _trustedSet: new Set((cs.groupsTrusted || []).map((x) => String(x).trim().toLowerCase()).filter(Boolean)),
    _avoidSet: new Set((cs.groupsAvoid || []).map((x) => String(x).trim().toLowerCase()).filter(Boolean)),
    _disabledSet: Array.isArray(cs.disabledRules) && cs.disabledRules.length
      ? new Set(cs.disabledRules.map((id) => String(id).trim().toLowerCase()).filter(Boolean))
      : null,
    _compiledKeywords: compileCustomKeywords(cs.keywords),
  };
  return { ...policy, customScoring: compiledCs };
}

// Rank a list of candidates (highest score first), attaching scoring detail. Stable for ties.
function rankReleases(candidates, policy = {}) {
  const compiled = compileScoringPolicy(policy);
  return candidates
    .map((c, i) => ({ ...c, ...scoreRelease(c, compiled), _i: i }))
    .sort((x, y) => (y.score - x.score) || (x._i - y._i))
    .map(({ _i, ...c }) => c);
}

// ---- audiobook scoring ----
// Audiobooks are a DIFFERENT beast from video: resolution/codec/HDR are meaningless, and the video
// scorer's notTheMovie() disqualifies any audio-only release (FLAC/MP3 with no video marker) — the
// exact releases we WANT here. So audiobooks get their own small, purpose-built scorer.
const AUDIOBOOK_FORMAT = [
  // M4B is the gold standard: one seekable file with embedded chapters + cover. Everything else is
  // a step down (loose MP3s need concatenation; FLAC is lossless-but-huge overkill for speech).
  { key: 'm4b', score: 40, re: /\bm4b\b/i },
  { key: 'm4a', score: 25, re: /\b(m4a|aac)\b/i },
  { key: 'opus', score: 18, re: /\b(opus|ogg)\b/i },
  { key: 'flac', score: 15, re: /\bflac\b/i },
  { key: 'mp3', score: 10, re: /\bmp3\b/i },
];
// An ebook that slipped into an audiobook search must never auto-"play" — disqualify unless the name
// ALSO carries an audio marker (some bundles ship both).
const EBOOK_ONLY = /\b(epub|mobi|azw3?|pdf|cbz|cbr|djvu)\b/i;
const AUDIO_ANY = /\b(m4b|m4a|aac|mp3|flac|opus|ogg|audio ?book|unabridged|abridged|\d{2,3}\s?kbps)\b/i;

function parseAudiobook(name) {
  const fmt = matchOne(name, AUDIOBOOK_FORMAT);
  const unabridged = /\bunabridged\b/i.test(name);
  // "abridged" only counts when NOT part of "unabridged".
  const abridged = /\babridged\b/i.test(name) && !unabridged;
  const bitrate = (() => { const m = /\b(\d{2,3})\s?kbps?\b/i.exec(name) || /\b(\d{2,3})k\b/i.exec(name); return m ? +m[1] : null; })();
  const ebookOnly = EBOOK_ONLY.test(name) && !AUDIO_ANY.test(name);
  return { format: fmt ? fmt.key : 'unknown', formatScore: fmt ? fmt.score : 0, unabridged, abridged, bitrate, ebookOnly };
}

// Detect a foreign-LANGUAGE audiobook edition ("Becoming-2MP3CD-DE-2018", "…Hörbuch…", "…VF…").
// Returns a 2-letter code, or '' for English / untagged (assumed the wanted language). Full-word
// markers are high-confidence; short scene codes are matched only when clearly delimited.
// NATIVE-language words only (they don't appear in English titles, so no "The Italian Job" false
// positive). The English words "italian"/"french"/"german"/… are deliberately excluded; genuine
// foreign releases are caught by those native words or the scene codes below.
const AB_LANG_WORD = [
  [/\b(deutsch|h[oö]rbuch|hoerbuch)\b/i, 'de'], [/\b(fran[cç]ais|vostfr|truefrench)\b/i, 'fr'],
  [/\b(italiano)\b/i, 'it'], [/\b(espa[nñ]ol|castellano)\b/i, 'es'],
  [/\b(nederlands|vlaams)\b/i, 'nl'], [/\b(portugu[eê]s)\b/i, 'pt'],
  [/\b(русск|russkij)\b/i, 'ru'], [/\b(polski|lektor)\b/i, 'pl'],
  [/\b(svenska)\b/i, 'sv'], [/\b(norsk)\b/i, 'no'], [/\b(dansk)\b/i, 'da'],
  [/\b(suomi)\b/i, 'fi'], [/\b(t[üu]rk[cç]e)\b/i, 'tr'],
];
const AB_LANG_CODE = /(?:^|[-_.\s(\[])(GER|DEU|GERMAN|FRE|FRA|FRENCH|ITA|ESP|SPA|NLD|DUT|RUS|POL|POR|SWE|NOR|DAN|FIN|TUR|DE|FR|IT|ES|NL|RU|PL|PT|SE|NO|DK|TR)(?:[-_.\s)\]]|$)/;
function audiobookLanguage(name) {
  const s = String(name || '');
  for (const [re, code] of AB_LANG_WORD) if (re.test(s)) return code;
  const m = AB_LANG_CODE.exec(s); // scene codes are usually upper-cased; keep it case-SENSITIVE
  if (m) { const c = normalizeLanguageCode(m[1]); return c === 'en' ? '' : c; }
  return '';
}

// Score one audiobook candidate. Higher is better; below -5000 is disqualified (matches the video
// pipeline's playability cutoff so the same walk logic applies).
function scoreAudiobook(cand, policy = {}) {
  const a = parseAudiobook(cand.name || '');
  const reasons = [];
  let score = 0;
  const add = (label, pts) => { score += pts; if (pts) reasons.push(`${label} ${pts > 0 ? '+' : ''}${pts}`); };

  if (a.ebookOnly) add('ebook-not-audiobook', -100000);
  const badContainer = unstreamableContainer(cand.name || '');
  if (badContainer) add(`unstreamable-container:${badContainer}`, -100000);
  if (cand.streamClass && cand.streamClass in STREAM_SCORE) {
    add(`stream:${cand.streamClass}`, STREAM_SCORE[cand.streamClass]);
  }
  if (cand.health && cand.health in HEALTH_SCORE) {
    add(`health:${cand.health}`, HEALTH_SCORE[cand.health]);
  } else if (cand.health === 'unstreamable' || cand.health === 'encrypted') {
    add(`health:${cand.health}`, -100000);
  } else if (cand.health === 'compressed') {
    add('health:compressed', -300);
  }
  // Language: audiobooks default to English. A foreign-language edition is heavily demoted so an
  // English (or untagged) edition always wins when both exist — but stays playable as a last resort.
  const wantLang = policy.language || 'en';
  const lang = audiobookLanguage(cand.name || '');
  if (lang && lang !== wantLang) add(`language:${lang}`, -1000);
  add(`format:${a.format}`, a.formatScore);
  if (a.unabridged) add('unabridged', 30);
  // Abridged is a genuinely different (cut-down) product — most listeners actively don't want it.
  if (a.abridged) add('abridged', -300);
  // Bitrate is a weak signal for speech; only flag the extremes for transparency.
  if (a.bitrate != null) {
    if (a.bitrate < 32) add('very-low-bitrate', -20);
    else if (a.bitrate > 256) add('bloated-bitrate', -10);
  }

  // Size sanity on the DECLARED size: a real audiobook is at least a few MB; a KB-scale post is junk.
  // No upper clamp — a 40h epic is legitimately large. (The mount re-checks actual bytes downstream.)
  const gb = (Number(cand.sizeBytes) || 0) / 1e9;
  if (gb > 0 && gb < 0.002) add('stub', -100000);

  return { score: Math.round(score), attributes: a, reasons };
}

// Rank audiobook candidates (best first, stable for ties), same shape as rankReleases.
function rankAudiobooks(candidates, policy = {}) {
  return candidates
    .map((c, i) => ({ ...c, ...scoreAudiobook(c, policy), _i: i }))
    .sort((x, y) => (y.score - x.score) || (x._i - y._i))
    .map(({ _i, ...c }) => c);
}

function isHiddenJunkCandidate(c) {
  if (!c) return true;
  const reasons = Array.isArray(c.reasons) ? c.reasons : [];
  for (const r of reasons) {
    const s = String(r || '');
    if (/^(?:not-the-movie:|sample-or-stub\b|unstreamable-container:|dead-unseeded-torrent\b)/i.test(s)) {
      return true;
    }
  }
  return false;
}

// Sources is the override surface. Auto Play still refuses over-size-cap (score −100000).
// Hide those remuxes here and Largest never sees the proper 60GB file.
// Always hide outright non-movie junk (soundtracks, trailers, stubs, ISOs, dead 0-seeder spam)
// so unreleased / theater-only movies honestly show Coming Soon instead of fake Play.
function sourceDrawerCandidates(candidates, { hideCam = true } = {}) {
  const allowed = (candidates || []).filter((c) => !(hideCam && isCamCandidate(c)) && !isHiddenJunkCandidate(c));
  const out = new Map();
  const keyOf = (c) => c.pickKey || c.nzbUrl || `${c.indexer || ''}:${c.name}:${c.sizeBytes || ''}`;
  const add = (c) => {
    const key = keyOf(c);
    if (!out.has(key)) out.set(key, c);
  };
  allowed.slice(0, 250).forEach(add);
  allowed.filter((c) => c.sizeBytes > 0)
    .sort((a, b) => (b.sizeBytes - a.sizeBytes) || (b.score - a.score))
    .slice(0, 80).forEach(add);
  return [...out.values()].slice(0, 360);
}

module.exports = { releaseAudioFacts,
  parseRelease, scoreRelease, rankReleases, compileScoringPolicy, isCamCandidate, isCamKeywordTerm, camScoringEnabled, sourceDrawerCandidates,
  DEFAULT_TRUSTED_GROUPS, DEFAULT_AVOID_GROUPS, DEFAULT_SCORING_KEYWORDS, BUILTIN_SCORING_RULES, VALID_BUILTIN_RULE_IDS,
  notTheMovie, unstreamableContainer, isAudioDescriptionRelease, normalizeLanguageCode, releaseLanguageTag, releaseLanguageTags, RES, SOURCE,
  parseAudiobook, scoreAudiobook, rankAudiobooks, audiobookLanguage,
};
