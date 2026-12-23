'use strict';
// NZB parser. The NZB schema is small and regular enough for a focused parser (no deps).
// Returns { files: [{ subject, groups[], segments: [{ msgId, bytes, number }] (sorted) }] }

function decodeEntities(s) {
  if (!s || s.indexOf('&') === -1) return s;
  return s
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, d) => String.fromCharCode(+d))
    .replace(/&amp;/g, '&');
}

// A reposted part can appear twice in one NZB: the same part number with a second message id.
// Reads map file offsets to articles by list position, so the extra entry shifts every later
// article by one whole piece, and the early grid check (D-02) refuses the release at mount
// (review R1: "7 pieces of 1000 bytes cannot hold 5600 bytes"). Keep the first entry of each part
// number; the sort above is stable, so that is the first one listed. An NZB whose numbering is
// meaningless (most entries share a number) is left exactly as it was listed. Review R9: so is a
// 2-entry file (two entries sharing a number say nothing), and only two EXPLICITLY numbered
// entries count as a repeat: a segment with no `number` only got its list position.
function dropRepeatedParts(segments, numbered) {
  if (segments.length < 3) return segments;
  const kept = [];
  for (const seg of segments) {
    const prev = kept[kept.length - 1];
    if (prev && prev.number === seg.number && numbered.has(prev) && numbered.has(seg)) continue;
    kept.push(seg);
  }
  if (kept.length === segments.length || kept.length * 2 < segments.length) return segments;
  return kept;
}

// Walk <tag ...>body</tag> in one forward pass. A lazy regex rescans to the end of the text for
// every opening tag that never closes, so a damaged or hostile NZB of a few hundred KB held the
// whole server for seconds. Once no closing tag is left, no later opening tag can match either.
function* elements(text, tag) {
  const openRe = new RegExp(`<${tag}(?=[\\s/>])`, 'gi');
  const closeRe = new RegExp(`</${tag}>`, 'gi');
  let m;
  while ((m = openRe.exec(text))) {
    const attrsFrom = openRe.lastIndex;
    const attrsTo = text.indexOf('>', attrsFrom);
    if (attrsTo < 0) return;
    // <meta type="category"/> has no body; without this it would swallow the next element.
    // An odd number of quotes means the "/>" is part of a value, such as subject="a/>b".
    if (text[attrsTo - 1] === '/' && text.slice(attrsFrom, attrsTo).split('"').length % 2) { openRe.lastIndex = attrsTo + 1; continue; }
    closeRe.lastIndex = attrsTo + 1;
    const close = closeRe.exec(text);
    if (!close) return;
    yield [text.slice(attrsFrom, attrsTo), text.slice(attrsTo + 1, close.index)];
    openRe.lastIndex = closeRe.lastIndex;
  }
}

function parseNzb(xml) {
  const files = [];
  for (const [attrs, body] of elements(String(xml || ''), 'file')) {
    const subjM = /subject="([^"]*)"/i.exec(attrs);
    const subject = subjM ? decodeEntities(subjM[1]) : '';
    const posterM = /poster="([^"]*)"/i.exec(attrs);
    const dateM = /date="(\d+)"/i.exec(attrs);

    const groups = [];
    for (const [, name] of elements(body, 'group')) groups.push(decodeEntities(name).trim());

    const segments = [];
    const numbered = new WeakSet(); // segments whose `number` came from the NZB (review R9)
    let prevNum = -Infinity, inOrder = true;
    for (const [segAttrs, msgId] of elements(body, 'segment')) {
      const bytesM = /bytes="(\d+)"/i.exec(segAttrs);
      const numM = /number="(\d+)"/i.exec(segAttrs);
      const num = numM ? parseInt(numM[1], 10) : segments.length + 1;
      if (num < prevNum) inOrder = false;
      prevNum = num;
      const seg = {
        msgId: decodeEntities(msgId).replace(/[<>\r\n\0\s]/g, '').trim(),
        bytes: bytesM ? parseInt(bytesM[1], 10) : 0,
        number: num,
      };
      if (numM) numbered.add(seg);
      segments.push(seg);
    }
    if (!inOrder) segments.sort((a, b) => a.number - b.number);
    files.push({
      subject, groups, segments: dropRepeatedParts(segments, numbered),
      poster: posterM ? decodeEntities(posterM[1]) : '',
      date: dateM ? parseInt(dateM[1], 10) : 0,
    });
  }
  if (!files.length) throw new Error('NZB parse: no <file> entries found');
  return { files };
}

// Heuristics: pick the file most likely to be the playable payload.
const VIDEO_EXT = /\.(mkv|mp4|avi|m4v|ts|webm|mov)("|\s|$)/i;
// Audiobooks (loose audio files) get a smaller boost so the mounted primary is an AUDIO file, not a
// stray cover image / PDF / bonus file — while video still outranks audio (×10) for movies/TV.
const AUDIO_EXT = /\.(mp3|m4a|m4b|aac|ogg|oga|opus|flac|wav)("|\s|$)/i;
const SELECTION_JUNK_EXT = /\.(par2|nfo|sfv|srr|srt|sub|idx|txt|jpg|jpeg|png)("|\s|$)/i;
// One grammar for indexer releases, video files and sidecars. Underscores separate
// tokens. A glued S01E01E03 is a list, while S01E01-E03 and S01E01-S01E03 span E02.
// Match whole tokens so S01E020, S01E02x and a trailing 1080p never turn into E02.
const EPISODE_TOKEN = /\b(?:s(?:eason[ .-]?)?(\d{1,2})((?:e\d{1,3})*)|(\d{1,2})x(\d{1,3})|e(?:p(?:isode)?)?[ .-]?(\d{1,3})((?:e\d{1,3})*))\b/g;
function episodeInfo(name, s, e) {
  let season = null, seasonHit = false, first = null, count = 0, hit = false, range = false;
  const parts = String(name || '').toLowerCase().replace(/_/g, ' ').split(/[\\/]/);
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    let lastEnd = 0;
    for (const token of part.matchAll(EPISODE_TOKEN)) {
      if (!lastEnd) {
        // A member's own markers override enclosing pack names. Keep the folder's
        // season for paths like "Season 1/Episode 2.mkv".
        first = null;
        count = 0;
        hit = range = seasonHit = false;
      }
      const explicitSeason = token[1] ?? token[3];
      if (explicitSeason != null) season = +explicitSeason;
      if (season === s) seasonHit = true;
      const eps = token[2] != null
        ? token[2].split('e').slice(1)
        : token[4] ? [token[4]] : (token[5] + token[6]).split('e');
      for (const ep of eps) {
        if (!first) first = { s: season, e: +ep };
        if (season === s && +ep === e) hit = true;
        if (count === 1 && lastEnd && season === s && first.s === s && first.e < e && e < +ep) {
          const gap = part.slice(lastEnd, token.index);
          range = /^[ .-]+$/.test(gap) && (explicitSeason == null || gap.includes('-'));
        }
        count++;
      }
      lastEnd = token.index + token[0].length;
    }
    // A directory named for a range does not make each opaque file inside it a
    // match. Preserve its season but let the child identify the actual episode.
    if (count > 1 && i < parts.length - 1) {
      first = null;
      count = 0;
      hit = range = false;
    }
  }
  const matched = hit || (count === 2 && range);
  // A filename inside a known release can say just "Episode 2". Search still
  // requires the explicit season, avoiding cross-season release matches.
  const memberMatches = matched || (count === 1 && first.s == null && first.e === e);
  const opaque = !count && (s == null || season == null || seasonHit);
  return { first, matched, memberMatches, opaque, multiple: count > 1, pack: seasonHit && !count };
}

function episodeInName(name, s, e) {
  if (!Number.isInteger(+s) || !Number.isInteger(+e)) return false;
  return episodeInfo(name, +s, +e).memberMatches;
}

// A lone opaque payload may be used as a fallback. A known different episode may not.
function episodeLikeName(name, s) {
  return !episodeInfo(name, s).opaque;
}

function episodeSidecarMatches(name, wanted) {
  if (!wanted || !Number.isInteger(wanted.s) || !Number.isInteger(wanted.e)) return true;
  const info = episodeInfo(name, wanted.s, wanted.e);
  return info.opaque || info.memberMatches;
}

function episodeSelectionError(wantedEpisode, reason) {
  const s = String(Number(wantedEpisode && wantedEpisode.s)).padStart(2, '0');
  const e = String(Number(wantedEpisode && wantedEpisode.e)).padStart(2, '0');
  const err = new Error(`requested episode S${s}E${e} ${reason}`);
  err.code = 'EPISODE_SELECTION';
  return err;
}

// True when the RELEASE NAME already is this one episode (Lioness.S01E01), not a season pack
// or a multi-episode range. Inner/obfuscated files then do not have to repeat SxxEyy.
function releaseNamesExactEpisode(name, s, e) {
  const info = episodeInfo(name, +s, +e);
  return info.matched && !info.multiple;
}

function looksLikeSplitParts(names) {
  const hits = (names || []).filter((n) => /\b(part|cd|disc|disk)[ ._-]?0*\d+\b/i.test(String(n || '')));
  return hits.length >= 2;
}

// opts.wantedEpisode {s,e}: for a TV episode play against a loose-file SEASON PACK, pick the video file
// that matches the requested SxxEyy instead of merely the largest — so "play S02E05" mounts E05, not
// E01/the biggest file. Movies (no wantedEpisode) keep the original size heuristic; a single opaque
// payload keeps the obfuscation fallback, while mismatched/ambiguous packs reject for auto-advance.
function pickPrimaryFile(nzb, opts = {}) {
  const we = opts.wantedEpisode;
  const scored = nzb.files.map((f) => {
    const name = fileNameFromSubject(f.subject);
    const size = f.segments.reduce((s, x) => s + x.bytes, 0);
    let score = size;
    if (VIDEO_EXT.test(f.subject)) score *= 10;
    else if (AUDIO_EXT.test(f.subject)) score *= 5;
    if (/\.par2/i.test(f.subject)) score = -1;
    if (/\.(nfo|sfv|srr|jpg|png)/i.test(f.subject)) score = -1;
    if (we && VIDEO_EXT.test(f.subject) && episodeInName(f.subject, we.s, we.e)) score += 1e15;
    return { f, name, size, score };
  }).sort((a, b) => b.score - a.score);

  if (we) {
    const nonJunk = scored.filter(({ f, name }) => !SELECTION_JUNK_EXT.test(f.subject)
      && !/\bsample\b/i.test(name));
    const namedVideos = nonJunk.filter(({ f }) => VIDEO_EXT.test(f.subject));
    // Prefer recognized video extensions when present; otherwise treat the remaining non-junk
    // entries as opaque payloads so one hash-named .bin still works but two cannot be guessed.
    const payloads = namedVideos.length ? namedVideos : nonJunk;
    const exact = payloads.filter(({ name }) => episodeInName(name, we.s, we.e));
    if (exact.length === 1) return exact[0].f;
    if (exact.length > 1) {
      if (looksLikeSplitParts(exact.map((x) => x.name))) {
        throw episodeSelectionError(we, 'is ambiguous (multiple matching payloads)');
      }
      if (releaseNamesExactEpisode(opts.releaseName, we.s, we.e)) {
        return exact.slice().sort((a, b) => b.size - a.size)[0].f;
      }
      throw episodeSelectionError(we, 'is ambiguous (multiple matching payloads)');
    }
    // Obfuscated single-file posts cannot prove episode identity from the filename. Preserve the
    // long-standing fallback only when there is exactly one plausible payload and it does NOT name a
    // different episode — OR when the release name explicitly names THIS exact episode and one
    // dominant video payload (>=80MB and >=10x the next largest, i.e. main episode + tiny sample/extra)
    // has no competing episode names. Anything else is unsafe to guess and must advance.
    if (payloads.length === 1 && !episodeLikeName(payloads[0].name, we.s)) return payloads[0].f;
    if (payloads.length > 1 && releaseNamesExactEpisode(opts.releaseName, we.s, we.e)
        && payloads.every((p) => !episodeLikeName(p.name, we.s))) {
      const bySize = payloads.slice().sort((a, b) => b.size - a.size);
      if (bySize[0].size >= 80 * 1024 * 1024 && bySize[0].size >= bySize[1].size * 10) {
        return bySize[0].f;
      }
    }
    if (payloads.length) throw episodeSelectionError(we, 'is not uniquely present in this release');
  }
  return scored[0].f;
}

// Extract a filename from a usenet subject line, e.g.:  blah "Movie.2024.mkv" yEnc (1/50)
function fileNameFromSubject(subject) {
  const q = /"([^"]+)"/.exec(subject);
  if (q) return q[1];
  const m = /([\w.\-\[\]() ]+\.\w{2,4})/.exec(subject);
  return m ? m[1] : subject.slice(0, 60);
}

// Obfuscation services sometimes ship the archive password inside the NZB itself.
function nzbPassword(xml) {
  const head = elements(String(xml || ''), 'head').next().value;
  if (!head) return null;
  for (const [attrs, body] of elements(head[1], 'meta')) {
    if (/^\s+type="password"\s*$/i.test(attrs)) return decodeEntities(body).trim();
  }
  return null;
}

module.exports = {
  parseNzb, pickPrimaryFile, fileNameFromSubject, nzbPassword, AUDIO_EXT,
  episodeInfo, episodeInName, episodeLikeName, episodeSidecarMatches, episodeSelectionError,
  releaseNamesExactEpisode, looksLikeSplitParts,
};
