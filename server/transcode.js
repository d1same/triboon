'use strict';
// Remux/transcode manager. Playback policy is locked: source-fit → direct play → remux →
// transcode. The engine streams raw bytes; browsers that can't open MKV get an ffmpeg remux
// (streams copied, ~0 CPU) to fragmented MP4 piped straight to the response. ffmpeg/ffprobe
// are sidecar binaries (present in the Docker image; optional on dev boxes) — when absent we
// degrade honestly: direct play + "open in VLC", never a broken stream.

const { spawn, spawnSync, execFile } = require('child_process');

function execProbeAsync(cmd, args, timeout) {
  return new Promise((resolve) => {
    try {
      execFile(cmd, args, { timeout, windowsHide: true }, (err, stdout, stderr) => {
        resolve({
          status: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
        });
      });
    } catch {
      resolve({ status: 1, stdout: '', stderr: '' });
    }
  });
}

let _ffmpeg; // cached detection: { path, version } | null
let _ffmpegPromise = null;
function detectFfmpeg() {
  if (_ffmpeg !== undefined) return _ffmpeg;
  for (const cand of [process.env.FFMPEG_PATH, 'ffmpeg'].filter(Boolean)) {
    try {
      const r = spawnSync(cand, ['-version'], { timeout: 4000, windowsHide: true });
      if (r.status === 0) {
        const version = String(r.stdout).split('\n')[0].trim();
        _ffmpeg = { path: cand, version };
        return _ffmpeg;
      }
    } catch { /* try next */ }
  }
  _ffmpeg = null;
  return null;
}
function detectFfmpegAsync() {
  if (module.exports.detectFfmpeg !== detectFfmpeg) return Promise.resolve(module.exports.detectFfmpeg());
  if (_ffmpeg !== undefined) return Promise.resolve(_ffmpeg);
  if (_ffmpegPromise) return _ffmpegPromise;
  _ffmpegPromise = (async () => {
    for (const cand of [process.env.FFMPEG_PATH, 'ffmpeg'].filter(Boolean)) {
      const r = await execProbeAsync(cand, ['-version'], 4000);
      if (r.status === 0) {
        const version = r.stdout.split('\n')[0].trim();
        _ffmpeg = { path: cand, version };
        return _ffmpeg;
      }
    }
    _ffmpeg = null;
    return null;
  })().finally(() => { _ffmpegPromise = null; });
  return _ffmpegPromise;
}

let _ffprobe; // cached: { path } | null
let _ffprobePromise = null;
function detectFfprobe() {
  if (_ffprobe !== undefined) return _ffprobe;
  for (const cand of [process.env.FFPROBE_PATH, 'ffprobe'].filter(Boolean)) {
    try {
      const r = spawnSync(cand, ['-version'], { timeout: 4000, windowsHide: true });
      if (r.status === 0) { _ffprobe = { path: cand }; return _ffprobe; }
    } catch { /* try next */ }
  }
  _ffprobe = null;
  return null;
}
function detectFfprobeAsync() {
  if (_ffprobe !== undefined) return Promise.resolve(_ffprobe);
  if (_ffprobePromise) return _ffprobePromise;
  _ffprobePromise = (async () => {
    for (const cand of [process.env.FFPROBE_PATH, 'ffprobe'].filter(Boolean)) {
      const r = await execProbeAsync(cand, ['-version'], 4000);
      if (r.status === 0) { _ffprobe = { path: cand }; return _ffprobe; }
    }
    _ffprobe = null;
    return null;
  })().finally(() => { _ffprobePromise = null; });
  return _ffprobePromise;
}

// The next video keyframe AT-OR-AFTER `targetSec`, for the RECONNECT-resume forward-skip. A copy-remux
// (-noaccurate_seek -ss) can only START at a coded keyframe, and the fragmented (empty_moov) output is
// UNSEEKABLE in ExoPlayer (verified: isCurrentMediaItemSeekable=false) — so we can't land mid-GOP.
// Rather than rewind to the keyframe BEFORE the drop (a visible backward jump — the owner's complaint),
// the client re-mounts at the next keyframe AT-OR-AFTER it: playback resumes slightly FORWARD (≤ one
// GOP), never backward. GATED to reconnects (a ~1-2s probe); user seeks stay instant. Returns targetSec
// when none is found nearby → the client skips nothing (today's behavior, no regression).
function ffprobeKeyframeAtOrAfter(streamUrl, targetSec, { timeoutMs = 8000, baseStart = null, signal = null } = {}) {
  return new Promise((resolve) => {
    const fp = detectFfprobe();
    if (!fp || !(targetSec > 0)) return resolve(targetSec > 0 ? targetSec : 0);
    if (signal && signal.aborted) return resolve(null);
    const knownBase = Number.isFinite(baseStart) && baseStart >= 0 ? baseStart : null;
    const base = knownBase !== null ? knownBase : 0;
    const interval = knownBase !== null
      ? `${Math.max(0, base + targetSec)}%+16`
      : `%+#1,${Math.max(0, targetSec)}%+16`;
    // Demux-only packet scan (no software video frame decode): orders of magnitude faster on 4K HEVC.
    // Stream-parse stdout and kill ffprobe the instant the first keyframe >= targetSec arrives so a
    // 4K remux resume pulls only ~1-3s instead of reading all 16s over NNTP.
    const args = ['-v', 'error', '-probesize', '1000000', '-analyzeduration', '500000',
      '-read_intervals', interval,
      '-select_streams', 'v:0', '-show_entries', 'packet=pts_time,flags', '-of', 'csv=p=0', '-i', streamUrl];
    const p = spawn(fp.path, args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    let pending = '', done = false;
    let best = Infinity;
    let sawFirst = false;
    let retryBase = null;
    const onAbort = () => { try { p.kill('SIGKILL'); } catch {} finish(null); };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    const finish = (v) => {
      if (done) return;
      done = true;
      clearTimeout(killer);
      if (signal) try { signal.removeEventListener('abort', onAbort); } catch {}
      resolve(v);
    };
    const killer = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} finish(best !== Infinity ? best : targetSec); }, timeoutMs);
    if (killer.unref) killer.unref();
    const scanLine = (line) => {
      if (done || !line) return;
      const parts = line.split(',');
      const rawT = parseFloat(parts[0]);
      if (!Number.isFinite(rawT)) return;
      if (knownBase === null && !sawFirst) {
        sawFirst = true;
        if (rawT > 0.25) {
          retryBase = rawT;
          try { p.kill('SIGKILL'); } catch {}
          done = true;
          clearTimeout(killer);
          if (signal) try { signal.removeEventListener('abort', onAbort); } catch {}
          ffprobeKeyframeAtOrAfter(streamUrl, targetSec, { timeoutMs, baseStart: retryBase, signal }).then(resolve);
          return;
        }
        return; // skip packet #0 probe line when start_time ~ 0
      }
      if (parts.length >= 2 && !String(parts[1]).includes('K')) return;
      const t = rawT - base;
      if (Number.isFinite(t) && t >= targetSec - 0.001 && t < best) {
        best = Math.max(0, Math.round(t * 1000) / 1000); // next keyframe at or after the drop, never the one before it
        try { p.kill('SIGKILL'); } catch {}
        finish(best);
      }
    };
    p.stdout.on('data', (d) => {
      if (done) return;
      pending += d.toString();
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() || '';
      for (const line of lines) scanLine(line);
    });
    p.on('error', () => finish(best !== Infinity ? best : targetSec));
    p.on('close', () => {
      if (pending) scanLine(pending);
      finish(best !== Infinity ? best : targetSec);
    });
  });
}

// The keyframe AT-OR-BEFORE `targetSec`: where a copy-remux asked to start at `targetSec` REALLY
// starts. `-noaccurate_seek -ss N -c copy` lands on the keyframe before N and make_zero stamps
// that frame as 0:00, so a player that believes 0:00 == N shows every caption (and the clock)
// up to one GOP early — measured 2.0–4.0s on a 5s-GOP clip, 3.4s on a real release.
// The previous few seconds of keyframes only: one packet at the ask is often a normal frame,
// and trusting it left every caption early after a skip. Starting at 0:00 does not take this
// path. Resolves null when ffprobe is missing, times out, or reports nothing usable.
function ffprobeKeyframeAtOrBefore(streamUrl, targetSec, { timeoutMs = 8000, baseStart = null, signal = null } = {}) {
  return new Promise((resolve) => {
    const fp = detectFfprobe();
    if (!fp || !(targetSec > 0)) return resolve(null);
    if (signal && signal.aborted) return resolve(null);
    const knownBase = Number.isFinite(baseStart) && baseStart >= 0 ? baseStart : null;
    const base = knownBase !== null ? knownBase : 0;
    const from = Math.max(0, targetSec - 16);
    // Include +0.15s past targetSec so a keyframe lying right ON the boundary (e.g. 10.000s for
    // target 10.0s) is never excluded by ffprobe's exclusive interval upper bound (8th Audit P1).
    // When `from === 0`, omit the leading seek timestamp (`%end`) so unindexed MPEG-TS files read
    // from byte 0 instead of byte-seeking past the T=0 IDR into the second GOP (Round 10 #3).
    const hasProbePrefix = knownBase === null && from > 0;
    const interval = knownBase !== null
      ? (from === 0 ? `%${base + targetSec + 0.15}` : `${base + from}%${base + targetSec + 0.15}`)
      : (from === 0 ? `%+#1,%${targetSec + 0.15}` : `%+#1,${from}%${targetSec + 0.15}`);
    const args = ['-v', 'error', '-probesize', '1000000', '-analyzeduration', '500000',
      '-read_intervals', interval,
      '-select_streams', 'v:0', '-show_entries', 'packet=pts_time,flags', '-of', 'csv=p=0', '-i', streamUrl];
    const p = spawn(fp.path, args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    let pending = '', done = false;
    let best = null;
    let sawFirst = false;
    const onAbort = () => { try { p.kill('SIGKILL'); } catch {} finish(null); };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    const finish = (v) => {
      if (done) return;
      done = true;
      clearTimeout(killer);
      if (signal) try { signal.removeEventListener('abort', onAbort); } catch {}
      resolve(v);
    };
    const killer = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} finish(best); }, timeoutMs);
    if (killer.unref) killer.unref();
    const scanLine = (line) => {
      if (done || !line) return;
      const parts = line.split(',');
      const rawT = parseFloat(parts[0]);
      if (!Number.isFinite(rawT)) return;
      if (knownBase === null && !sawFirst) {
        sawFirst = true;
        if (rawT > 0.25) {
          // Nonzero stream start_time (e.g. MPEG-TS ~1.48s or offset MKV 100s): re-probe shifted
          // into container time so media-relative timestamps (0..duration) align with `-ss`.
          try { p.kill('SIGKILL'); } catch {}
          done = true;
          clearTimeout(killer);
          if (signal) try { signal.removeEventListener('abort', onAbort); } catch {}
          ffprobeKeyframeAtOrBefore(streamUrl, targetSec, { timeoutMs, baseStart: rawT, signal }).then(resolve);
          return;
        }
        if (hasProbePrefix) return; // skip duplicate packet #0 probe line only when `%+#1,` was requested
      }
      const t = rawT - base;
      if (t > targetSec + 0.05 && best !== null) {
        try { p.kill('SIGKILL'); } catch {}
        finish(best);
        return;
      }
      if (parts.length >= 2 && !String(parts[1]).includes('K')) return;
      if (t <= targetSec + 0.015 && (best === null || t > best)) best = Math.max(0, t);
    };
    p.stdout.on('data', (d) => {
      if (done) return;
      pending += d.toString();
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() || '';
      for (const line of lines) scanLine(line);
    });
    p.on('error', () => finish(best));
    p.on('close', () => {
      if (pending) scanLine(pending);
      finish(best);
    });
  });
}

let _ffmpegHttpOptions; // cached protocol option help text
let _ffmpegHttpOptionsPromise = null;
function supportsFfmpegHttpOption(option) {
  const ff = detectFfmpeg();
  if (!ff) return false;
  if (_ffmpegHttpOptions === undefined) {
    try {
      const r = spawnSync(ff.path, ['-hide_banner', '-h', 'protocol=http'], { timeout: 5000, windowsHide: true });
      _ffmpegHttpOptions = `${r.stdout || ''}\n${r.stderr || ''}`;
    } catch {
      _ffmpegHttpOptions = '';
    }
  }
  return new RegExp(`(^|\\s)-${option}\\s`).test(_ffmpegHttpOptions);
}
// `-readrate_initial_burst` (ffmpeg 6.1+) lets a paced encoder still make its first minute at full speed.
// Pacing without it would delay the first picture, so an older ffmpeg is not paced at all.
// ffmpeg 8+ also needs `-readrate_catchup`: by itself it makes up a source stall only 5% faster than
// the pace, which leaves the player's buffer thin for minutes. Older ones catch up at full speed.
let _ffmpegPacing;
let _ffmpegCatchup = false;
let _ffmpegPacingPromise = null;
function readPacingHelp(text) {
  _ffmpegCatchup = /(^|\s)-readrate_catchup\s/.test(text);
  _ffmpegPacing = /(^|\s)-readrate_initial_burst\s/.test(text);
  return _ffmpegPacing;
}
function supportsFfmpegPacing() {
  if (_ffmpegPacing !== undefined) return _ffmpegPacing;
  const ff = detectFfmpeg();
  if (!ff) return false;
  try {
    const r = spawnSync(ff.path, ['-hide_banner', '-h', 'long'], { timeout: 5000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
    readPacingHelp(`${r.stdout || ''}\n${r.stderr || ''}`);
  } catch { _ffmpegPacing = false; }
  return _ffmpegPacing;
}
function supportsFfmpegPacingAsync() {
  if (_ffmpegPacing !== undefined) return Promise.resolve(_ffmpegPacing);
  if (_ffmpegPacingPromise) return _ffmpegPacingPromise;
  _ffmpegPacingPromise = (async () => {
    const ff = await detectFfmpegAsync();
    if (!ff) return false;
    const r = await execProbeAsync(ff.path, ['-hide_banner', '-h', 'long'], 5000);
    return readPacingHelp(`${r.stdout || ''}\n${r.stderr || ''}`);
  })().catch(() => false).finally(() => { _ffmpegPacingPromise = null; });
  return _ffmpegPacingPromise;
}
function supportsFfmpegHttpOptionAsync() {
  if (_ffmpegHttpOptions !== undefined) return Promise.resolve(_ffmpegHttpOptions);
  if (_ffmpegHttpOptionsPromise) return _ffmpegHttpOptionsPromise;
  _ffmpegHttpOptionsPromise = (async () => {
    const ff = await detectFfmpegAsync();
    if (!ff) { _ffmpegHttpOptions = ''; return ''; }
    const r = await execProbeAsync(ff.path, ['-hide_banner', '-h', 'protocol=http'], 5000);
    _ffmpegHttpOptions = `${r.stdout || ''}\n${r.stderr || ''}`;
    return _ffmpegHttpOptions;
  })().catch(() => { _ffmpegHttpOptions = ''; return ''; }).finally(() => { _ffmpegHttpOptionsPromise = null; });
  return _ffmpegHttpOptionsPromise;
}

// Decide the playback method for a mount + client capabilities.
// caps: { mkv, hevc, ac3, eac3, dts } — the client's canPlayType results.
// Release-name audio tokens. A glued channel count ("TrueHD7.1", "DTS-HDMA7.1") is the same audio.
const TRUEHD_NAME_RE = /\b(?:true[ ._-]?hd|mlp)(?=\d|\b|atmos)/i;
const DTSHD_NAME_RE = /\b(?:(?:dts[ ._-]?hd(?:[ ._-]?ma)?|dtsma|dts[ ._-]?ma)(?=\d|\b)|dts[ ._-]?x\b)/i;
// libmpv (the Windows app) decodes every audio codec itself, so no audio is a reason to leave direct play.
function capsDecodeAllAudio(caps = {}) {
  return !!(caps && caps.native && caps.source === 'libmpv');
}
function releaseAudioProfile(name) {
  const s = String(name || '');
  return {
    truehd: TRUEHD_NAME_RE.test(s),
    dtsHd: DTSHD_NAME_RE.test(s),
    dts: /\bdts\b/i.test(s),
  };
}

function releaseLosslessAudioDirectOk(name, caps = {}) {
  if (capsDecodeAllAudio(caps)) return true;
  const a = releaseAudioProfile(name);
  const passthrough = !!(caps.native && caps.passthrough);
  if (a.truehd && !(passthrough && caps.truehd)) return false;
  if (a.dtsHd && !(passthrough && caps.dtsHd)) return false;
  // Plain DTS core: the MKV-direct gate checks AC3/EAC3 decode but not DTS, so a DTS MKV on a
  // device that can't decode DTS (and can't passthrough) plays silent on direct. Remux it. Only
  // act on an EXPLICIT caps.dts === false so older clients that don't report DTS aren't over-remuxed.
  if (a.dts && !a.dtsHd && caps.dts === false && !passthrough) return false;
  return true;
}

// MP4/M4V/WebM direct play used to skip every audio check: a browser plays an AC3/E-AC3 MP4 as a
// moving picture with NO sound and no error, so nothing falls back (Windows app no-sound, 3.5.2).
// The server only has the file NAME here, so read the release's audio tokens. An AAC/Opus MP4 (or
// one whose name says nothing) stays direct; the web player's silent-audio check catches the rest.
const AC3_FAMILY_NAME_RE = /\b(e-?ac-?3|ac-?3|ddp(?:[ ._-]?[257][ ._][01])?|dd\+|dd[257][ ._][01]|atmos|dolby[ ._-]?digital)\b/i;
function releaseNamedAudioDirectOk(name, caps = {}) {
  const s = String(name || '');
  const passthrough = !!(caps.native && caps.passthrough);
  if (!releaseLosslessAudioDirectOk(name, caps)) return false;
  if (AC3_FAMILY_NAME_RE.test(s) && !(caps.ac3 && caps.eac3) && !passthrough) return false;
  const a = releaseAudioProfile(s);
  if (a.dts && !a.dtsHd && !caps.dts && !passthrough) return false;
  return true;
}

// Video codecs that cannot be stream-copied cleanly into Roku/TV MPEG-TS HLS segments:
// older 2000s TV rips (XviD/DivX MPEG-4 ASP, VC-1, MPEG-2), web codecs (VP8/VP9/AV1),
// 10-bit H.264 (Hi10P — Roku hardware H.264 decoders are 8-bit only), or HEVC on H.264-only boxes.
const TS_UNSAFE_CODECS = new Set([
  'mpeg4', 'msmpeg4v1', 'msmpeg4v2', 'msmpeg4v3',
  'vc1', 'wmv1', 'wmv2', 'wmv3',
  'vp8', 'vp9', 'av1',
  'mpeg2video', 'mpeg1video', 'theora', 'flv1', 'h263',
]);
const TS_UNSAFE_NAME_RE = /\b(?:xvid|divx|vc-?1|vp9|av1|hi10p?|mpeg2)\b|\.avi$/i;
function tsVideoCopyUnsafe(videoTrack, name = '', caps = {}) {
  if (videoTrack && typeof videoTrack === 'object') {
    const codec = String(videoTrack.codec || '').trim().toLowerCase();
    if (codec) {
      if (TS_UNSAFE_CODECS.has(codec)) return true;
      if ((codec === 'h264' || codec === 'avc' || codec === 'avc1') && Number(videoTrack.bitDepth) >= 10) return true;
      if ((codec === 'hevc' || codec === 'h265' || codec === 'hvc1' || codec === 'hev1') && caps && caps.hevc === false) return true;
      if (codec === 'h264' || codec === 'avc' || codec === 'avc1' || codec === 'hevc' || codec === 'h265' || codec === 'hvc1' || codec === 'hev1') return false;
    }
  }
  const s = String(name || '');
  if (!s) return false;
  if (TS_UNSAFE_NAME_RE.test(s)) return true;
  if (caps && caps.hevc === false && /\b(?:hevc|[xh]\.?265)\b/i.test(s)) return true;
  return false;
}

function encoderIsHardware(enc = detectEncoder()) {
  return !!(enc && enc.hardware);
}

// Software libx264 of a 4K file melts a CPU box (Unraid/VPS without a GPU) and the
// picture drops. Default is hardware-only; admin can allow software 4K transcode, OR
// disable all video transcoding server-wide (Direct Play & audio remux remain available).
let _allowSoftware4k = false;
let _videoTranscodeEnabled = true;
let _activeVideoTranscodes = 0;

function parsePositiveEnvInt(name, max = 64) {
  const raw = String(process.env[name] || '').trim();
  if (!raw) return 0;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? Math.min(max, n) : 0;
}
function videoTranscodeEnvDisabled() {
  const raw = String(process.env.TRIBOON_DISABLE_VIDEO_TRANSCODE || '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on';
}
function ffmpegThreads() { return parsePositiveEnvInt('TRIBOON_FFMPEG_THREADS', 64); }
function libx264ThreadArgs() { const n = ffmpegThreads(); return n > 0 ? ['-threads', String(n)] : []; }
function maxVideoTranscodes() { return parsePositiveEnvInt('TRIBOON_MAX_TRANSCODES', 64); }
function hlsMaxSegments() {
  const n = parsePositiveEnvInt('TRIBOON_HLS_MAX_SEGMENTS', 500);
  return n > 0 ? Math.max(3, n) : 0;
}
function setVideoTranscodeEnabled(on) { _videoTranscodeEnabled = on !== false; }
function videoTranscodeEnabled() { return !videoTranscodeEnvDisabled() && _videoTranscodeEnabled; }
function activeVideoTranscodes() { return _activeVideoTranscodes; }
function tryAcquireVideoTranscodeSlot() {
  const cap = maxVideoTranscodes();
  if (cap > 0 && _activeVideoTranscodes >= cap) return false;
  _activeVideoTranscodes++;
  return true;
}
function releaseVideoTranscodeSlot() {
  if (_activeVideoTranscodes > 0) _activeVideoTranscodes--;
}
function trackVideoTranscodeProcess(child) {
  let released = false;
  const done = () => { if (released) return; released = true; releaseVideoTranscodeSlot(); };
  if (!child || typeof child.once !== 'function') { done(); return done; }
  child.once('exit', done);
  child.once('close', done);
  child.once('error', done);
  return done;
}
function setAllowSoftware4k(on) { _allowSoftware4k = !!on; }
function allowSoftware4k() { return _allowSoftware4k; }
function canTranscode4k() {
  if (!videoTranscodeEnabled()) return false;
  const enc = detectEncoder();
  if (!enc) return false;
  return !!(enc.hardware || _allowSoftware4k);
}

function decidePlayback(name, caps = {}) {
  const isMp4 = /\.(mp4|m4v)$/i.test(name);
  const isWebm = /\.webm$/i.test(name);
  const isMkv = /\.(mkv|ts)$/i.test(name);
  const hasKnownContainer = isMp4 || isWebm || isMkv;
  const losslessAudioOk = releaseLosslessAudioDirectOk(name, caps);
  const is4k = /\b(2160p|4k|uhd)\b/i.test(String(name || ''));
  const fourKNeedsHelp = !!(caps.lowPower && is4k && !caps.hevc);
  // libmpv (the Windows app) opens every container and decodes every audio codec ffmpeg knows, so
  // it plays the file itself, even an obfuscated name with no extension. The remux would turn its
  // TrueHD into 5.1 AAC (brief 137).
  if (capsDecodeAllAudio(caps) && !fourKNeedsHelp) return { method: 'direct' };
  // MKV direct play needs MORE than container support: most MKVs carry AC3-family audio,
  // and Chromium happily claims matroska while decoding none of it — a "direct" DDP MKV
  // plays silent video. Devices with full container+audio hardware DO skip the server
  // entirely (true direct play); everything else gets the video-copy remux.
  const mp4AudioOk = (isMp4 || isWebm) && releaseNamedAudioDirectOk(name, caps);
  if (mp4AudioOk || (isMkv && caps.mkv && caps.ac3 && caps.eac3 && losslessAudioOk)) {
    if (fourKNeedsHelp) {
      if (canTranscode4k()) return { method: 'transcode' };
      return { method: detectFfmpeg() ? 'remux' : 'direct', skip4k: true };
    }
    return { method: 'direct' };
  }
  // Remux copies 4K HEVC as-is. A budget box / emulator with only a software decoder
  // will sit on "loading" forever. Transcode to 1080 only when a GPU encoder is live
  // (or the admin allowed software 4K). Otherwise mark skip4k so Play picks 1080.
  if (fourKNeedsHelp) {
    if (canTranscode4k()) return { method: 'transcode' };
    return { method: detectFfmpeg() ? 'remux' : 'direct', skip4k: true };
  }
  // Usenet release names often do not expose the inner filename extension until after mount.
  // Treat that unknown container like MKV: remux first when ffmpeg is available.
  if ((isMkv || isMp4 || isWebm || !hasKnownContainer) && detectFfmpeg()) return { method: 'remux' };
  return { method: 'direct', warning: 'container may not play in this client — use VLC/Android' };
}

// Probe a stream URL for its tracks (powers the CC/audio menus and the ends-at clock).
// Returns { duration, video: [...], audio: [{ rel, codec, lang, title, channels }],
//           subs: [{ rel, codec, lang, title, text }] } — `rel` is the per-type index that
// ffmpeg's -map 0:a:N / 0:s:N selectors use; `text` marks extractable (non-bitmap) subs.
const TEXT_SUB_CODECS = new Set(['subrip', 'srt', 'ass', 'ssa', 'mov_text', 'webvtt', 'text']);
function videoBitDepth(s) {
  const raw = parseInt(s.bits_per_raw_sample, 10);
  if (raw > 0) return raw;
  const m = /(\d+)(?:le|be)$/.exec(String(s.pix_fmt || ''));
  if (m) return parseInt(m[1], 10);
  return s.pix_fmt ? 8 : null;
}
// Jellyfin's names. A TV that cannot show Dolby Vision lists only the others.
function videoRangeType(s) {
  const dovi = (s.side_data_list || []).some((d) => /dovi|dolby vision/i.test(String(d.side_data_type || '')));
  const pq = s.color_transfer === 'smpte2084';
  const hlg = s.color_transfer === 'arib-std-b67';
  if (dovi) return pq ? 'DOVIWithHDR10' : (hlg ? 'DOVIWithHLG' : 'DOVI');
  if (pq) return 'HDR10';
  if (hlg) return 'HLG';
  return 'SDR';
}
// Audio Description (a narrator describing the picture for blind viewers) is never the default
// track (brief 121). Matroska flags it FlagVisualImpaired (ffprobe disposition.visual_impaired);
// many files only say so in the track title ("English - Audio Description", "Descriptive", "AD").
// The web page carries the same rule (isAudioDescriptionTrack in web/index.html).
// A bare "AD" counts only as its own word ("English AD", "English (AD)"), not "Ad-free".
const AUDIO_DESCRIPTION_TRACK = /(?<![a-z0-9])(?:audio[ ._-]?descri(?:ption|bed|ptive)|descriptive|described[ ._-]+video|visual(?:ly)?[ ._-]+impaired|dvs)(?![a-z0-9])|(?<![a-z0-9-])ad(?![a-z0-9-])/i;
function isAudioDescriptionTrack(track) {
  if (!track) return false;
  return !!(track.visualImpaired || track.audioDescription || AUDIO_DESCRIPTION_TRACK.test(String(track.title || '')));
}
function audioLang(raw) {
  const s = String(raw || '').trim().toLowerCase().replace(/[^a-z]/g, '');
  if (!s || s === 'und') return '';
  return ({ eng: 'en', english: 'en', ger: 'de', deu: 'de', fre: 'fr', fra: 'fr', ita: 'it', spa: 'es', rus: 'ru', jpn: 'ja', kor: 'ko', chi: 'zh', zho: 'zh', ara: 'ar', per: 'fa', fas: 'fa', dut: 'nl', nld: 'nl', por: 'pt', pol: 'pl', tur: 'tr', swe: 'sv', nor: 'no', dan: 'da', fin: 'fi', hin: 'hi' })[s] || s.slice(0, 2);
}
// The default audio track `rel` for a probed file: the first track in the wanted language (the
// viewer's preference, else the file's first track) that is not Audio Description. An AD track is
// the default only when it is the only track in that language. Saved/user picks never come here.
function defaultAudioTrack(audio, preferredLang = '') {
  const list = (Array.isArray(audio) ? audio : []).filter((a) => a && Number.isInteger(a.rel));
  if (!list.length) return 0;
  const want = audioLang(preferredLang);
  let pool = want ? list.filter((a) => audioLang(a.lang) === want) : [];
  if (!pool.length) {
    const first = audioLang(list[0].lang);
    pool = list.filter((a) => audioLang(a.lang) === first);
  }
  const plain = pool.find((a) => !isAudioDescriptionTrack(a));
  return (plain || pool[0] || list[0]).rel;
}
// Pure parse of ffprobe -show_streams -show_format JSON (exported so a saved probe can be tested
// without ffprobe). Brief 137 step 1: keep the disposition flags and the channel layout, so a forced
// track is never taken for the subtitle, SDH comes from the flag, and audio rows can say "7.1".
function probeDisposition(s, name) {
  return !!(s && s.disposition && Number(s.disposition[name]) === 1);
}
function parseProbeStreams(j) {
  const streams = (j && j.streams) || [];
  // A probe that ffprobe never finished (killed at 30 s, a stalled read) prints nothing. That is no
  // answer, not a file with no tracks: an empty result used to be cached for 6 h and hid the audio
  // menu and every subtitle in the file. Fail it so the next ask probes again.
  if (!streams.some((x) => x && (x.codec_type === 'video' || x.codec_type === 'audio'))) {
    throw new Error('ffprobe found no audio or video stream');
  }
  const rel = { video: 0, audio: 0, subtitle: 0 };
  const fmt = (j && j.format) || {};
  const result = {
    duration: parseFloat(fmt.duration) || null,
    startTime: Number.isFinite(parseFloat(fmt.start_time)) ? Math.max(0, parseFloat(fmt.start_time)) : 0,
    format: String(fmt.format_name || ''),
    bitRate: parseInt(fmt.bit_rate, 10) || null,
    video: [], audio: [], subs: [],
  };
  for (const s of streams) {
    const t = s.codec_type;
    if (!(t in rel) && t !== 'subtitle') continue;
    const base = {
      rel: rel[t === 'subtitle' ? 'subtitle' : t]++,
      codec: s.codec_name,
      profile: s.profile || '',
      lang: (s.tags && (s.tags.language || s.tags.LANGUAGE)) || '',
      title: (s.tags && (s.tags.title || s.tags.TITLE)) || '',
    };
    if (t === 'video') result.video.push({ ...base, height: s.height || null,
      width: s.width || null,
      bitDepth: videoBitDepth(s),
      level: Number(s.level) > 0 ? Number(s.level) : null,
      rangeType: videoRangeType(s),
      hdr: ['smpte2084', 'arib-std-b67'].includes(s.color_transfer) });
    else if (t === 'audio') {
      const visualImpaired = probeDisposition(s, 'visual_impaired');
      const track = { ...base, channels: s.channels || 2, visualImpaired,
        channelLayout: String(s.channel_layout || ''),
        default: probeDisposition(s, 'default'),
        comment: probeDisposition(s, 'comment') || /\bcommentary\b/i.test(base.title) };
      track.audioDescription = isAudioDescriptionTrack(track);
      result.audio.push(track);
    }
    else if (t === 'subtitle') {
      result.subs.push({ ...base, text: TEXT_SUB_CODECS.has(s.codec_name),
        forced: probeDisposition(s, 'forced') || /\bforced\b/i.test(base.title),
        sdh: probeDisposition(s, 'hearing_impaired') || /\bsdh\b/i.test(base.title),
        default: probeDisposition(s, 'default') });
    }
  }
  result.skipSegments = extractSkipSegments(j && j.chapters, result.duration);
  return result;
}

const SKIP_INTRO_RE = /^(?:intro(?:duction)?|opening(?:\s+(?:credits|theme|song|sequence|titles?))?|main\s+titles?|title\s+sequence|op(?:\s+\d+)?)$/i;
const SKIP_RECAP_RE = /^(?:previously(?:\s+on.*)?|recap(?:\s+.*)?|last\s+time\s+on.*)$/i;
const SKIP_CREDITS_RE = /^(?:(?:end\s+|closing\s+)?credits?|outro|ending(?:\s+(?:credits|theme|song))?|ed(?:\s+\d+)?)$/i;

function extractSkipSegments(rawChapters, durationSec = null) {
  const raw = Array.isArray(rawChapters) ? rawChapters : [];
  if (!raw.length) return [];
  const dur = Number(durationSec) > 0 ? Number(durationSec) : 0;
  const out = [];
  for (const c of raw) {
    if (!c) continue;
    const title = String((c.tags && (c.tags.title || c.tags.TITLE)) || '').trim();
    if (!title) continue;
    const startSec = parseFloat(c.start_time);
    const endSec = parseFloat(c.end_time);
    if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) continue;
    const len = endSec - startSec;
    let kind = '';
    if (SKIP_RECAP_RE.test(title) && len >= 8 && len <= 240 && startSec < 600) kind = 'recap';
    else if (SKIP_INTRO_RE.test(title) && len >= 10 && len <= 240 && startSec < 900) kind = 'intro';
    else if (SKIP_CREDITS_RE.test(title) && len >= 10 && (!dur || startSec >= dur * 0.65)) kind = 'credits';
    if (!kind) continue;
    out.push({ kind, title, startSec: Math.round(startSec * 10) / 10, endSec: Math.round(endSec * 10) / 10 });
  }
  return out.sort((a, b) => a.startSec - b.startSec);
}

function probeTracks(url) {
  return new Promise((resolve, reject) => {
    const fp = detectFfprobe();
    if (!fp) return reject(new Error('ffprobe not available'));
    // Background priority: track probing must never steal the startup NNTP lane from playback/remux.
    const target = typeof url === 'string' && url.includes('/api/stream/') && !url.includes('priority=')
      ? `${url}${url.includes('?') ? '&' : '?'}priority=background`
      : url;
    const p = spawn(fp.path, [
      '-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', '-show_chapters',
      '-analyzeduration', '8M', '-probesize', '8M', '-i', target,
    ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let out = '', err = '';
    p.stdout.on('data', (d) => { if (out.length < 4 * 1024 * 1024) out += d; });
    p.stderr.on('data', (d) => { if (err.length < 64 * 1024) err += d; });
    const killer = setTimeout(() => p.kill('SIGKILL'), 30000);
    if (killer.unref) killer.unref();
    p.on('close', () => {
      clearTimeout(killer);
      try {
        const result = parseProbeStreams(JSON.parse(out || '{}'));
        resolve(result);
      } catch (e) { reject(new Error(`ffprobe parse: ${e.message} ${require('./debug').redact(err).slice(0, 200)}`)); }
    });
    p.on('error', (e) => { clearTimeout(killer); reject(e); });
  });
}

// Pure parse of ffprobe -show_chapters JSON → { chapters:[{title,startMs,lengthMs}], runtimeMs } in
// the SAME shape as audible.js's Audnexus chapters (so the player treats both interchangeably).
// Returns null when the file has no chapters. Exported so it can be unit-tested without ffprobe.
function parseFfprobeChapters(j) {
  const raw = Array.isArray(j && j.chapters) ? j.chapters : [];
  if (!raw.length) return null;
  const chapters = raw.map((c, i) => {
    const start = parseFloat(c.start_time);
    const end = parseFloat(c.end_time);
    const startMs = Number.isFinite(start) ? Math.round(start * 1000) : 0;
    const lengthMs = Number.isFinite(end) && end > start ? Math.round((end - start) * 1000) : 0;
    return { title: (c.tags && (c.tags.title || c.tags.TITLE)) || `Chapter ${i + 1}`, startMs, lengthMs };
  }).sort((a, b) => a.startMs - b.startMs);
  const runtimeMs = Math.round((parseFloat((j.format || {}).duration) || 0) * 1000) || null;
  return { chapters, runtimeMs, isAccurate: true, brandIntroMs: 0, brandOutroMs: 0 };
}

// Extract embedded chapters from an audiobook file (M4B/M4A/Ogg carry them) via ffprobe. Resolves
// null when the file has no chapters (not an error — the caller falls back to Audnexus timestamps).
function probeChapters(url, { timeoutMs = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const fp = detectFfprobe();
    if (!fp) return reject(new Error('ffprobe not available'));
    const p = spawn(fp.path, [
      '-v', 'error', '-print_format', 'json', '-show_chapters', '-show_format', '-i', url,
    ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let out = '', err = '';
    p.stdout.on('data', (d) => { if (out.length < 4 * 1024 * 1024) out += d; });
    p.stderr.on('data', (d) => { if (err.length < 64 * 1024) err += d; });
    const killer = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
    if (killer.unref) killer.unref();
    p.on('close', () => {
      clearTimeout(killer);
      try { resolve(parseFfprobeChapters(JSON.parse(out || '{}'))); }
      catch (e) { reject(new Error(`ffprobe chapters parse: ${e.message} ${require('./debug').redact(err).slice(0, 200)}`)); }
    });
    p.on('error', (e) => { clearTimeout(killer); reject(e); });
  });
}

// ---- the transcode ladder ----
// Detect the best available H.264 encoder: hardware first (NVENC → QSV → AMF → VideoToolbox
// → VAAPI), software libx264 as the universal fallback.
let _encoder;
let _encoderWarm = null;
const ENCODER_PREFS = [
  { name: 'h264_nvenc', kind: 'NVIDIA NVENC' },
  { name: 'h264_qsv', kind: 'Intel QuickSync' },
  { name: 'h264_amf', kind: 'AMD AMF' },
  { name: 'h264_videotoolbox', kind: 'Apple VideoToolbox' },
  { name: 'h264_vaapi', kind: 'VAAPI' },
  { name: 'libx264', kind: 'software x264' },
];
function runFfmpegAsync(bin, args, timeoutMs) {
  return new Promise((resolve) => {
    let out = '';
    let done = false;
    let p;
    try { p = spawn(bin, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { resolve({ status: -1, out: '' }); return; }
    const finish = (status) => { if (done) return; done = true; clearTimeout(t); resolve({ status, out }); };
    const t = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} finish(-1); }, timeoutMs);
    if (p.stdout) p.stdout.on('data', (d) => { if (out.length < 200000) out += d.toString(); });
    p.on('error', () => finish(-1));
    p.on('close', (code) => finish(code));
  });
}
// The hardware probes used to run with spawnSync on the first Play after every restart: up to five
// 15 s probes (no GPU in the container -> each waits out its timeout) with the whole server frozen,
// so every stream and every usenet login stalled. Run them in the background at boot instead.
function warmEncoder() {
  if (_encoder !== undefined) return Promise.resolve(_encoder);
  if (_encoderWarm) return _encoderWarm;
  _encoderWarm = (async () => {
    const ff = await detectFfmpegAsync();
    if (!ff) { _encoder = null; return null; }
    const list = (await runFfmpegAsync(ff.path, ['-hide_banner', '-encoders'], 6000)).out;
    for (const p of ENCODER_PREFS) {
      if (!list.includes(' ' + p.name + ' ')) continue;
      if (p.name !== 'libx264') {
        const probeArgs = ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=128x128:rate=10:duration=0.2'];
        if (p.name === 'h264_vaapi') probeArgs.push('-vaapi_device', '/dev/dri/renderD128', '-vf', 'format=nv12,hwupload');
        const t = await runFfmpegAsync(ff.path, [...probeArgs, '-c:v', p.name, '-f', 'null', '-'], 15000);
        if (t.status !== 0) continue;
      }
      _encoder = { ...p, hardware: p.name !== 'libx264' };
      return _encoder;
    }
    _encoder = null;
    return null;
  })().catch(() => { _encoder = null; return null; });
  return _encoderWarm;
}
function detectEncoder() {
  if (_encoder !== undefined) return _encoder;
  const ff = detectFfmpeg();
  if (!ff) { _encoder = null; return null; }
  // Probe still running (or not started): answer software x264 for now, never block the server.
  if (_encoderWarm || process.env.TRIBOON_ENCODER_SYNC_PROBE !== '1') {
    warmEncoder();
    return { name: 'libx264', kind: 'software x264', hardware: false, provisional: true };
  }
  let list = '';
  try { list = String(spawnSync(ff.path, ['-hide_banner', '-encoders'], { timeout: 6000, windowsHide: true }).stdout || ''); } catch {}
  const prefs = [
    { name: 'h264_nvenc', kind: 'NVIDIA NVENC' },
    { name: 'h264_qsv', kind: 'Intel QuickSync' },
    { name: 'h264_amf', kind: 'AMD AMF' },
    { name: 'h264_videotoolbox', kind: 'Apple VideoToolbox' },
    { name: 'h264_vaapi', kind: 'VAAPI' },
    { name: 'libx264', kind: 'software x264' },
  ];
  for (const p of prefs) {
    if (!list.includes(' ' + p.name + ' ')) continue;
    // HW encoders can be listed but unusable (no GPU in the container) — try a 0.2s encode.
    if (p.name !== 'libx264') {
      try {
        const probeArgs = ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=128x128:rate=10:duration=0.2'];
        if (p.name === 'h264_vaapi') probeArgs.push('-vaapi_device', '/dev/dri/renderD128', '-vf', 'format=nv12,hwupload');
        const t = spawnSync(ff.path, [...probeArgs, '-c:v', p.name, '-f', 'null', '-'], { timeout: 15000, windowsHide: true });
        if (t.status !== 0) continue;
      } catch { continue; }
    }
    _encoder = { ...p, hardware: p.name !== 'libx264' };
    return _encoder;
  }
  _encoder = null;
  return null;
}

const LADDER = { 1080: { h: 1080, vb: '8M', maxb: '12M' }, 720: { h: 720, vb: '4M', maxb: '6M' }, 480: { h: 480, vb: '1.8M', maxb: '3M' } };

// Full transcode: H.264 + AAC fMP4 for clients that can't decode the source codec (the HEVC
// wall). HDR sources get tone-mapped to SDR. Channels preserved up to 5.1 (browsers play
// multichannel AAC fine).
function spawnTranscode(streamUrl, { startSeconds = 0, audioTrack = 0, height = 1080, hdr = false, safeStereo = false } = {}) {
  const ff = detectFfmpeg();
  const enc = detectEncoder();
  if (!ff || !enc) throw new Error('no H.264 encoder available');
  const relaxedProbe = !!(arguments[1] && arguments[1].relaxedProbe);
  const isTsInput = !!(arguments[1] && arguments[1].isTsInput);
  const lad = LADDER[height] || LADDER[1080];
  const isVaapi = enc.name === 'h264_vaapi';
  const filters = [`scale=-2:'min(${lad.h},ih)'`];
  if (hdr) filters.push('zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv');
  filters.push(isVaapi ? 'format=nv12,hwupload' : 'format=yuv420p');
  const encArgs = enc.name === 'libx264'
    ? ['-c:v', 'libx264', '-preset', 'veryfast', ...libx264ThreadArgs(), '-crf', '21', '-maxrate', lad.maxb, '-bufsize', '24M']
    : ['-c:v', enc.name, '-b:v', lad.vb, '-maxrate', lad.maxb];
  // MPEG-TS has no seek index: a single pre-`-i` `-ss` byte-estimate can land past the preceding
  // IDR keyframe, leaving video waiting until the next GOP (~1.3s+ late) while audio starts on time.
  // Two-stage seek (coarse pre-seek before `-i` + accurate post-seek after `-i`) guarantees frame-exact
  // A/V start on MPEG-TS with nonzero start_time & B-frames (8th Audit P2).
  let postSeekArgs = [];
  let probeArgs;
  if (isTsInput && startSeconds > 0) {
    const preSeek = Math.max(0, startSeconds - 8);
    const postSeek = Math.round((startSeconds - preSeek) * 1000) / 1000;
    probeArgs = preSeek > 0 ? ['-ss', String(preSeek)] : [];
    if (postSeek > 0) postSeekArgs = ['-ss', String(postSeek)];
  } else {
    probeArgs = relaxedProbe
      ? (startSeconds > 0 ? ['-ss', String(startSeconds)] : [])
      : (startSeconds > 0 ? ['-analyzeduration', '1000000', '-probesize', '2000000', '-ss', String(startSeconds)] : ['-analyzeduration', '1500000', '-probesize', '3000000']);
  }
  const args = [
    '-hide_banner', '-loglevel', 'error',
    ...(isVaapi ? ['-vaapi_device', '/dev/dri/renderD128'] : []),
    ...probeArgs,  // re-encode → accurate seek is exact for BOTH tracks
    '-i', streamUrl,
    ...postSeekArgs,
    '-map', '0:v:0', '-map', audioTrack > 0 ? `0:a:${audioTrack}` : `0:a:${audioTrack}?`,
    '-vf', filters.join(','),
    ...encArgs,
    // safeStereo: a plain browser <video>/MSE surface commonly plays 5.1 AAC as VIDEO-WITH-NO-AUDIO
    // (the MediaCodec PCE-layout footgun) — same reason spawnRemux downmixes. Stereo AAC-LC is reliable.
    // The native ExoPlayer path never sets safeStereo, so it keeps full 5.1 surround.
    '-c:a', 'aac', '-b:a', safeStereo ? '192k' : '256k', '-ac', safeStereo ? '2' : '6',
    ...REMUX_SYNC_FLAGS,                                  // delay_moov compensates the H.264 encoder's own B-frame delay
    '-movflags', REMUX_MOVFLAGS,
    '-f', 'mp4', 'pipe:1',
  ];
  return spawn(ff.path, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
}

// Browser-decodable audio codecs (Chromium/WebView/Safari common ground). Everything else
// (ac3/eac3/dts/truehd/pcm...) stream-copied into fMP4 either hard-errors the <video> - the
// "codec not supported" toast on every DDP movie - or plays silent video on Android WebView.
const BROWSER_SAFE_AUDIO = new Set(['aac', 'mp3', 'opus', 'vorbis', 'flac']);
function audioNeedsTranscode(codec) { return !BROWSER_SAFE_AUDIO.has(String(codec || '').toLowerCase()); }

// Can THIS client play the codec without re-encoding? Universal web codecs always copy;
// the AC3 family copies only when the client PROVED hardware support (canPlayType caps sent
// with the play request — e.g. a TV that decodes DDP natively → true direct audio, zero
// server CPU). Unknown codec (no probe yet): trust a broad AC3+EAC3 claim, else convert —
// a wrong "copy" is a hard playback error, a wrong "convert" is a cheap AAC pass.
function audioDescriptor(codecOrTrack) {
  if (codecOrTrack && typeof codecOrTrack === 'object') {
    return [
      codecOrTrack.codec,
      codecOrTrack.profile,
      codecOrTrack.title,
    ].filter(Boolean).join(' ').toLowerCase();
  }
  return String(codecOrTrack || '').toLowerCase();
}

// Before the probe lands we only have the release name. A name that says TrueHD is (almost
// always) TrueHD on track 0: guess that instead of the "unknown codec, copy it" default.
function audioHintFromName(name) {
  return TRUEHD_NAME_RE.test(String(name || '')) ? { codec: 'truehd', guessed: true } : undefined;
}

function audioCopyOk(codec, caps = {}) {
  const c = audioDescriptor(codec);
  const primary = c.split(/\s+/)[0] || c;
  const passthrough = !!(caps.native && caps.passthrough);
  if (!c) return !!(caps.ac3 && caps.eac3);
  if (BROWSER_SAFE_AUDIO.has(primary)) return true;
  // TrueHD never rides the remux: ffmpeg refuses it in MP4 ("truehd in MP4 support is experimental"
  // -> 0-byte output) and the player saw no stream at all (Shield, 2026-10-08: four 4K releases
  // failed in a row). A passthrough device still gets bit-exact TrueHD by playing the MKV directly.
  if (/\b(true[ ._-]?hd|mlp)\b/.test(c)) return false;
  if (/\b(dts[ ._-]?hd|dts[ ._-]?x|dtsma|dts[ ._-]?ma)\b/.test(c)) return passthrough && !!caps.dtsHd;
  if (primary === 'ac3') return !!caps.ac3;
  if (primary === 'eac3' || primary === 'eac3-joc' || c.includes('e-ac-3')) return !!(caps.eac3 || caps.eac3Joc);
  if (primary.startsWith('dts')) return !!caps.dts;
  return false; // pcm/unknown: no safe browser path; native should direct-play the source instead.
}

// Spawn an ffmpeg remux reading the mount over our own HTTP (so ffmpeg can seek via Range),
// writing fragmented MP4 to stdout. startSeconds enables seek-by-restart; audioTrack picks
// which audio stream rides along (this is how browsers get audio selection — they can't
// switch tracks in a raw stream themselves). transcodeAudio re-encodes ONLY the audio to
// 5.1 AAC (video always copied): the cheap fix for DDP/AC3/DTS releases that otherwise
// fell all the way down to a full H.264 transcode.
// A/V SYNC (measured, bench/sync-variants.js — do not change these without re-measuring):
//  - delay_moov: with plain empty_moov the mov muxer writes the header before it knows the
//    video codec delay, then shifts ONLY the copied B-frame video forward (~2 frames): audio
//    led video by 83-125ms on EVERY remux. delay_moov buffers the first fragment so it can
//    compensate properly (video first pts 0.000, audio -21ms = standard AAC priming).
//  - noaccurate_seek: with accurate seek + stream copy, video starts at the keyframe BEFORE
//    the target but audio is cut exactly AT it — the muxer then stamped both from 0, baking
//    in a desync equal to the keyframe distance (measured 3.4s!) after every skip. Keyframe
//    seek starts both tracks at the same instant, like every player does.
//  - avoid_negative_ts make_zero shifts ALL streams equally to a 0 origin (relationship
//    preserved — measured 9ms post-seek). NOTE: an earlier attempt paired make_zero with
//    aresample=async=1 and WITHOUT delay_moov — that did nothing for the real bug; the
//    aresample half must stay out.
//  - frag_duration 500ms: delay_moov waits for the first fragment; a GOP-sized fragment
//    would stall startup. Short fragments also more than HALVED time-to-first-byte.
//  - negative_cts_offsets: a copied B-frame movie starts each fragment a little
//    early. The picture then hops back about a second, over and over, while you
//    are already watching. This flag keeps the clock moving forward.
const REMUX_SYNC_FLAGS = ['-avoid_negative_ts', 'make_zero', '-frag_duration', '500000'];
const REMUX_MOVFLAGS = 'frag_keyframe+empty_moov+default_base_moof+delay_moov+negative_cts_offsets';
// safeStereo: the "audio-safe" path (multiview panes, any plain <video>/MSE surface that has no
// audio-fallback loop) must downmix to STEREO AAC-LC. 5.1 AAC is the least-compatible AAC variant
// for browser/WebView MediaCodec decoders — it commonly plays as video-with-NO-audio, which is the
// whole bug audioSafe exists to prevent. The main Android player uses native ExoPlayer (handles
// 5.1 fine), so 5.1 stays the default for the normal transcodeAudio path.
function spawnRemux(streamUrl, { startSeconds = 0, audioTrack = 0, transcodeAudio = false, safeStereo = false } = {}) {
  const ff = detectFfmpeg();
  if (!ff) throw new Error('ffmpeg not available');
  const relaxedProbe = !!(arguments[1] && arguments[1].relaxedProbe);
  const aacAdtsToAsc = !!(arguments[1] && arguments[1].aacAdtsToAsc);
  const seekExactKeyframe = !!(arguments[1] && arguments[1].seekExactKeyframe);
  // Cap input probing on normal fast starts so 80GB+ 4K TrueHD/PGS remuxes emit the first fMP4
  // frame promptly; `relaxedProbe` restores full FFmpeg defaults for delayed-audio MPEG-TS or
  // retry after a 0-byte cold-probe failure (Issue 02).
  // When seeking to a verified keyframe (`seekExactKeyframe`), pass `-seek2any 1` so FFmpeg's
  // Matroska demuxer never steps back an entire GOP (5–10s early) on B-frame H.264/HEVC MKVs (8th Audit P1).
  const probeArgs = relaxedProbe
    ? (startSeconds > 0 ? ['-noaccurate_seek', '-ss', String(startSeconds)] : [])
    : (startSeconds > 0 ? ['-analyzeduration', '1000000', '-probesize', '2000000', '-noaccurate_seek', '-ss', String(startSeconds)] : ['-analyzeduration', '1500000', '-probesize', '3000000']);
  const inputSeekArgs = (seekExactKeyframe && startSeconds > 0)
    ? (relaxedProbe ? ['-seek2any', '1', '-ss', String(startSeconds)] : ['-analyzeduration', '1000000', '-probesize', '2000000', '-seek2any', '1', '-ss', String(startSeconds)])
    : probeArgs;
  const args = [
    '-hide_banner', '-loglevel', 'error',
    ...inputSeekArgs,
    '-i', streamUrl,
    '-map', '0:v:0', '-map', audioTrack > 0 ? `0:a:${audioTrack}` : `0:a:${audioTrack}?`,
    '-c:v', 'copy',                     // remux: video NEVER re-encoded here
    ...(transcodeAudio
      ? ['-c:a', 'aac', '-b:a', safeStereo ? '192k' : '384k', '-ac', safeStereo ? '2' : '6']
      : (aacAdtsToAsc ? ['-c:a', 'copy', '-bsf:a', 'aac_adtstoasc'] : ['-c:a', 'copy'])),
    ...REMUX_SYNC_FLAGS,
    '-movflags', REMUX_MOVFLAGS,
    '-f', 'mp4', 'pipe:1',
  ];
  return spawn(ff.path, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
}

// HLS OUTPUT VARIANT (Cast Phase 2). Same source-fit philosophy as spawnRemux — video is
// STREAM-COPIED (0 CPU) and audio is decided the same way (bit-exact copy when the client proved it
// can decode the codec, else a cheap AAC pass). The difference is the container: a VOD HLS playlist
// (fMP4 segments) written into `outDir`, which AirPlay prefers (m3u8 is its first-class format) and
// which a Custom Web Receiver's Shaka/MPL player can pull adaptively. This is a SEPARATE, feature-
// flagged path (TRIBOON_HLS); the default direct/remux/transcode ladder is untouched.
//
// Why files instead of a pipe: HLS is inherently multi-file (playlist + segments), so ffmpeg writes
// to a temp dir and the /api/hls route serves the playlist + segments over HTTP Range. hls_flags
// delete_segments keeps the on-disk footprint bounded (a rolling window) even for a long movie; the
// route re-spawns from a seek offset when the player seeks past the retained window.
//
// keepSegments (Safari): a copy-remux runs far faster than anyone watches, so the rolling window
// deleted pieces before the phone fetched them and the movie raced ahead (2026-12-28). Every piece
// stays listed, the encoder is paced to stay a little ahead of the viewer, and the /api/hls route
// removes pieces the viewer has long passed. It never changes how the picture or sound is encoded.
function spawnHls(streamUrl, { startSeconds = 0, audioTrack = 0, transcodeAudio = false, transcodeVideo = false, height = 1080, hdr = false, safeStereo = false, outDir, playlistName = 'index.m3u8', segmentTime = 4, holdSegments = false, allowVideoEncode = true, startNumber = 0, initName = 'init.mp4', tsOffset = 0, segmentType = 'fmp4', keepSegments = false } = {}) {
  const ff = detectFfmpeg();
  if (!ff) throw new Error('ffmpeg not available');
  if (!outDir) throw new Error('spawnHls requires an output directory');
  const isTs = segmentType === 'mpegts';
  const hlsCap = hlsMaxSegments();
  const effectiveHold = holdSegments && hlsCap === 0;
  let vaapiPre = [];
  let tcVideoArgs = ['-c:v', 'copy'];
  if ((!holdSegments || isTs) && transcodeVideo) {
    const enc = detectEncoder();
    if (!enc) throw new Error('no H.264 encoder available');
    const lad = LADDER[height] || LADDER[1080];
    const isVaapi = enc.name === 'h264_vaapi';
    if (isVaapi) vaapiPre = ['-vaapi_device', '/dev/dri/renderD128'];
    // Cropped UHD movies can exceed Roku's AVC width even at 1080 lines.
    // Fit both axes before tone mapping and keep 4:2:0 dimensions even.
    const maxWidth = { 1080: 1920, 720: 1280, 480: 854 }[lad.h];
    const filters = [isTs
      ? `scale='min(iw,${maxWidth})':'min(ih,${lad.h})':force_original_aspect_ratio=decrease:force_divisible_by=2`
      : `scale=-2:'min(${lad.h},ih)'`];
    if (hdr) filters.push('zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv');
    filters.push(isVaapi ? 'format=nv12,hwupload' : 'format=yuv420p');
    const encArgs = enc.name === 'libx264'
      ? ['-c:v', 'libx264', '-preset', 'veryfast', ...libx264ThreadArgs(), '-crf', '21', '-profile:v', 'high', '-level:v', '4.1', '-maxrate', lad.maxb, '-bufsize', '24M']
      : ['-c:v', enc.name, '-b:v', lad.vb, '-maxrate', lad.maxb];
    tcVideoArgs = [
      '-vf', filters.join(','),
      ...encArgs,
      '-force_key_frames', `expr:gte(t,n_forced*${Math.max(1, parseInt(segmentTime, 10) || 2)})`,
    ];
  }
  const seekExactKeyframe = !!(arguments[1] && arguments[1].seekExactKeyframe);
  const willEncodeHold = !isTs && holdSegments && allowVideoEncode && videoTranscodeEnabled();
  const willEncodeVideo = isTs ? !!transcodeVideo : (willEncodeHold || (!holdSegments && !!transcodeVideo));
  const isCopyVideo = !willEncodeVideo;
  const seekArgs = startSeconds > 0
    ? (willEncodeVideo
        ? ['-ss', String(startSeconds)]
        : (seekExactKeyframe && isCopyVideo ? ['-seek2any', '1', '-ss', String(startSeconds)] : ['-noaccurate_seek', '-ss', String(startSeconds)]))
    : [];
  // A TRIBOON_HLS_MAX_SEGMENTS server still deletes old pieces, so there the encoder must run at
  // the viewer's own speed, never more than half the kept window ahead.
  const paceArgs = keepSegments && supportsFfmpegPacing()
    ? [...(hlsCap > 0
        ? ['-readrate', '1', '-readrate_initial_burst', String(Math.max(2, Math.floor((hlsCap * segmentTime) / 2)))]
        : ['-readrate', '1.2', '-readrate_initial_burst', '60']), ...(_ffmpegCatchup ? ['-readrate_catchup', '4'] : [])]
    : [];
  const defaultListSize = keepSegments ? '0' : (holdSegments ? '0' : '10');
  const listSize = hlsCap > 0 ? String(Math.min(holdSegments || keepSegments ? hlsCap : 10, hlsCap)) : defaultListSize;
  const holdVideoArgs = holdSegments ? [
    '-vf', "scale=-2:'min(720,ih)',format=yuv420p",
    '-c:v', 'libx264', '-preset', 'veryfast', ...libx264ThreadArgs(), '-tune', 'zerolatency',
    '-profile:v', 'high', '-level:v', '4.1', '-pix_fmt', 'yuv420p',
    '-force_key_frames', 'expr:gte(t,n_forced*2)',
    '-b:v', '2500k', '-maxrate', '3000k', '-bufsize', '3000k',
  ] : tcVideoArgs;
  const relaxedProbe = !!(arguments[1] && arguments[1].relaxedProbe);
  const aacAdtsToAsc = !isTs && !!(arguments[1] && arguments[1].aacAdtsToAsc);
  const hlsProbeArgs = relaxedProbe ? [] : [
    // Cap input probing for MPEG-TS HLS (Roku/TV) and seek/remount restarts (Apple TV/iOS/Cast/Roku)
    // so 80GB+ 4K files don't probe 5 MB / 5 s over NNTP before emitting the first HLS segment.
    ...(isTs ? ['-analyzeduration', '1000000', '-probesize', '2000000'] : []),
    ...(!isTs && startSeconds > 0 ? ['-analyzeduration', '1000000', '-probesize', '2000000'] : []),
  ];
  // A rolling window is right for a live-style player that stays on the newest
  // pieces. Jellyfin's player seeks to a clock time, so it needs every piece
  // from the start kept until the watch is over (unless TRIBOON_HLS_MAX_SEGMENTS caps /tmp).
  const args = [
    '-hide_banner', '-loglevel', 'error',
    ...hlsProbeArgs,
    ...vaapiPre,
    ...seekArgs,
    ...paceArgs,
    '-i', streamUrl,
    '-map', '0:v:0', '-map', audioTrack > 0 ? `0:a:${audioTrack}` : `0:a:${audioTrack}?`,
    // The phone asks for one piece at a time. A copied piece is about as big as
    // a slow link can move in those two seconds, so the next piece is late and
    // the spinner shows. A smaller picture arrives early. iOS keeps the copy.
    // Roku MPEG-TS VOD (isTs) also copies video at native 1080p/4K HEVC/H.264
    // unless transcodeVideo was explicitly requested.
    ...(isTs && !transcodeVideo ? ['-c:v', 'copy'] : (isTs && transcodeVideo ? tcVideoArgs : (holdSegments && (!allowVideoEncode || !videoTranscodeEnabled()) ? ['-c:v', 'copy'] : holdVideoArgs))),
    ...(transcodeAudio || transcodeVideo
      ? ['-c:a', 'aac', '-ar', '48000', '-b:a', safeStereo ? '192k' : '384k', '-ac', safeStereo ? '2' : '6']
      : (aacAdtsToAsc ? ['-c:a', 'copy', '-bsf:a', 'aac_adtstoasc'] : ['-c:a', 'copy'])),
    // A restart mid-list must stamp piece N at N*segmentTime like the first run did.
    // Without it piece 30 says 0s instead of 60s and the player's clock jumps back.
    // frag_discont puts the time in each piece; the offset alone only lands in the
    // new init, which the player never loads (it keeps the first init.mp4).
    ...(tsOffset > 0
      ? (isTs ? ['-output_ts_offset', String(tsOffset)] : ['-output_ts_offset', String(tsOffset), '-hls_segment_options', 'movflags=+frag_discont'])
      : []),
    ...(isTs ? ['-fflags', '+genpts'] : []),
    '-f', 'hls',
    '-hls_time', String(segmentTime),
    '-hls_list_size', listSize,
    ...(effectiveHold ? ['-hls_playlist_type', 'event'] : []),
    '-hls_flags', effectiveHold || (keepSegments && hlsCap === 0) ? 'independent_segments+temp_file' : 'delete_segments+independent_segments+temp_file',
    '-hls_segment_type', isTs ? 'mpegts' : 'fmp4',
    ...(isTs ? [] : ['-hls_fmp4_init_filename', initName]),
    '-hls_segment_filename', `${outDir.replace(/\\/g, '/')}/seg%05d.${isTs ? 'ts' : 'm4s'}`,
    '-start_number', String(Math.max(0, parseInt(startNumber, 10) || 0)),
    `${outDir.replace(/\\/g, '/')}/${playlistName}`,
  ];
  return spawn(ff.path, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
}

// Rolling Live TV HLS (MPEG-TS segments + stereo AAC) fed from Triboon's local shared IPTV hub.
// MPEG-TS segments play natively on Roku, Apple TV AVPlayer, iOS Safari, Samsung Tizen, LG webOS,
// and Jellyfin Web without requiring MSE or raw endless fMP4 pipes.
function spawnLiveHls(inputUrl, { outDir, transcodeVideo = false, segmentTime = 2 } = {}) {
  const ff = detectFfmpeg();
  if (!ff) throw new Error('ffmpeg not available');
  if (!outDir) throw new Error('spawnLiveHls requires an output directory');
  // This input must stay on Triboon's proxy. Older bundled FFmpeg builds
  // reject -max_redirects before reading a single byte from the local hub.
  if (!/^http:\/\/127\.0\.0\.1:\d+\/api\/iptv\/native\/\d+\?/.test(inputUrl)
      || new URL(inputUrl).searchParams.get('proxy') !== '1') {
    throw new Error('Live HLS requires the local IPTV proxy');
  }
  const args = [
    '-hide_banner', '-loglevel', 'error',
    '-protocol_whitelist', 'http,https,tcp,tls,crypto',
    ...(supportsFfmpegHttpOption('max_redirects') ? ['-max_redirects', '0'] : []),
    '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '3',
    '-analyzeduration', '500000', '-probesize', '1000000',
    '-i', inputUrl,
    '-map', '0:v:0?', '-map', '0:a:0?',
    ...liveVideoArgs(transcodeVideo),
    '-c:a', 'aac', '-ar', '48000', '-b:a', '192k', '-ac', '2',
    '-fflags', '+genpts',
    '-f', 'hls',
    '-hls_time', String(segmentTime),
    '-hls_list_size', '6',
    '-hls_flags', 'delete_segments+independent_segments+temp_file',
    '-hls_segment_type', 'mpegts',
    '-hls_segment_filename', `${outDir.replace(/\\/g, '/')}/seg%05d.ts`,
    `${outDir.replace(/\\/g, '/')}/index.m3u8`,
  ];
  return spawn(ff.path, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
}

// Live IPTV ingest (HLS / raw MPEG-TS over HTTP) → fragmented MP4 the browser can play.
// Differs from file remux on three points learned from real providers:
//  - a browser-like User-Agent (providers block ffmpeg's default "Lavf"),
//  - reconnect flags (live HTTP sources hiccup),
//  - audio is RE-ENCODED to browser-safe AAC, but channel count is not forced to stereo.
//    TS audio is ADTS-framed (invalid in MP4 without a bitstream filter) and often AC-3/MP2
//    which browsers can't decode anyway. Video is stream-copied (H.264 in practice), so the
//    CPU cost is trivial while 5.1-capable channels can stay 5.1.
function ffmpegHeaderLines(headers = {}) {
  return Object.entries(headers || {})
    .filter(([k, v]) => /^[A-Za-z0-9-]+$/.test(String(k || ''))
      && typeof v === 'string'
      && v.trim()
      && !/[\r\n]/.test(v))
    .map(([k, v]) => `${k}: ${v}\r\n`)
    .join('');
}

// Video output args for the browser live path. Browsers decode H.264 only, so H.264 channels are
// stream-COPIED (near-zero cost, full quality). HEVC/MPEG-2/other channels — which a browser can't
// decode — are transcoded to H.264 with a low-latency preset and capped at 1080p (4K software encode
// can't hold real-time and the browser can't do HDR anyway; native clients keep the copy path and full
// 4K). Caller passes transcodeVideo=true only for browser clients on a non-H.264 source.
function liveVideoArgs(transcodeVideo) {
  if (!transcodeVideo) return ['-c:v', 'copy'];
  return [
    '-c:v', 'libx264', '-preset', 'veryfast', ...libx264ThreadArgs(), '-tune', 'zerolatency',
    '-profile:v', 'high', '-pix_fmt', 'yuv420p',
    '-vf', "scale=-2:'min(1080,ih)'",
    '-g', '60', '-sc_threshold', '0',
    '-maxrate', '8M', '-bufsize', '16M',
  ];
}

// Fast, bounded probe of a live stream's PRIMARY video codec (lowercased codec_name) so the browser
// live path can pick copy (h264) vs transcode (hevc/mpeg2video/...). Short analyze budget + a 6s hard
// kill so it can never hang a channel open; returns '' on any failure (caller then defaults to copy).
function probeLiveVideoCodec(url, { headers = null, userAgent = null, signal = null } = {}) {
  return new Promise((resolve) => {
    if (signal && signal.aborted) return resolve(''); // client already gone → never open the connection
    const fp = detectFfprobe();
    if (!fp) return resolve('');
    const args = ['-v', 'error', '-protocol_whitelist', 'http,https,tcp,tls,crypto', '-max_redirects', '0', '-analyzeduration', '2000000', '-probesize', '2000000'];
    const hl = ffmpegHeaderLines(headers);
    if (hl) args.push('-headers', hl);
    if (userAgent) args.push('-user_agent', userAgent);
    args.push('-select_streams', 'v:0', '-show_entries', 'stream=codec_name', '-of', 'default=nk=1:nw=1', '-i', url);
    let out = '', done = false, killer = null;
    const finish = (v) => { if (done) return; done = true; if (killer) clearTimeout(killer); resolve(v); };
    let p;
    // signal (AbortSignal) lets the caller kill the probe — and free the provider connection — the
    // instant the client disconnects, instead of holding it until the 6s backstop kill.
    try { p = spawn(fp.path, args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, signal, killSignal: 'SIGKILL' }); }
    catch { return finish(''); }
    killer = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} }, 6000);
    if (killer.unref) killer.unref();
    p.stdout.on('data', (d) => { if (out.length < 4096) out += d; });
    p.on('error', () => finish(''));   // includes the AbortError when the signal fires
    p.on('close', () => finish(String(out).trim().toLowerCase()));
  });
}

// Live TV audio for the browser's MSE: AAC in a standard channel layout (see the remux args).
const LIVE_AUDIO_LAYOUTS = 'aformat=channel_layouts=5.1|stereo|mono';

function spawnLiveRemux(url, { hlsFriendly = true, headers = null, transcodeVideo = false } = {}) {
  const ff = detectFfmpeg();
  if (!ff) throw new Error('ffmpeg not available');
  const headerLines = ffmpegHeaderLines(headers);
  // hlsFriendly: real providers serve HLS whose segment URLs have no media extension
  // (".../play"), which ffmpeg 8 rejects by default. These are HLS-demuxer-PRIVATE options —
  // on a non-HLS input ffmpeg hard-fails with "Option not found", so the caller retries
  // once without them (also covers older ffmpeg builds that predate extension_picky).
  return spawn(ff.path, [
    '-hide_banner', '-loglevel', 'error',
    '-user_agent', 'Mozilla/5.0 (SMART-TV; Linux) AppleWebKit/537.36 TriboonTV/1.0',
    '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '4',
    ...(supportsFfmpegHttpOption('max_redirects') ? ['-max_redirects', '0'] : []),
    // Zap speed: 0.5s analyze budget (was 1s) lets ffmpeg commit to a standard live TS/HLS stream
    // (H.264 + AAC/AC3) sooner → faster first byte on a channel change. probesize stays 1MB so it
    // still reads enough bytes to find every track. NOTE: re-bench on a real provider before pushing
    // lower — exotic streams with late PMT/multi-audio may need more (see the bench-first rule).
    '-analyzeduration', '500000', '-probesize', '1000000',
    ...(headerLines ? ['-headers', headerLines] : []),
    ...(hlsFriendly ? ['-extension_picky', '0', '-allowed_extensions', 'ALL'] : []),
    // A playlist is the provider's text, and it names ffmpeg's next inputs. Only web addresses, so
    // it cannot open a local file or a UDP/RTP socket.
    '-protocol_whitelist', 'http,https,tcp,tls,crypto',
    '-i', url,
    '-map', '0:v:0?', '-map', '0:a:0?',
    ...liveVideoArgs(transcodeVideo),
    '-c:a', 'aac', '-b:a', '384k',
    // AC-3 5.1(side), 5.0, quad, 3.1 and 4.1 kept their layout and became AAC with channel
    // configuration 0 (a PCE), which Chrome's MP4 parser refuses ("stream parsing failed" at 0:00).
    // Standard layouts only: 5.1 stays 5.1 (configuration 6), the rest map onto 5.1, stereo or mono.
    '-af', LIVE_AUDIO_LAYOUTS,
    '-fflags', '+genpts',
    '-flush_packets', '1', '-muxdelay', '0', '-muxpreload', '0',
    '-frag_duration', '250000',
    '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
    '-f', 'mp4', 'pipe:1',
  ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
}

// Remux a single continuous MPEG-TS stream that the CALLER opens (Node already followed the
// provider's redirects, pinned IPv4, and sent a browser UA — the robust opening the bare ffmpeg URL
// path can't match) and pipes in on stdin. ffmpeg never opens a URL here, so there's no provider
// redirect / Cloudflare-IPv6 / HLS-segment failure surface — it just remuxes bytes to the same fMP4
// the browser plays. This is what closes the web↔Android Live TV reliability gap.
function spawnLiveRemuxStdin({ transcodeVideo = false } = {}) {
  const ff = detectFfmpeg();
  if (!ff) throw new Error('ffmpeg not available');
  return spawn(ff.path, [
    '-hide_banner', '-loglevel', 'error',
    '-analyzeduration', '500000', '-probesize', '1000000',
    '-f', 'mpegts', '-i', 'pipe:0',
    '-map', '0:v:0?', '-map', '0:a:0?',
    ...liveVideoArgs(transcodeVideo),
    '-c:a', 'aac', '-b:a', '384k',
    // AC-3 5.1(side), 5.0, quad, 3.1 and 4.1 kept their layout and became AAC with channel
    // configuration 0 (a PCE), which Chrome's MP4 parser refuses ("stream parsing failed" at 0:00).
    // Standard layouts only: 5.1 stays 5.1 (configuration 6), the rest map onto 5.1, stereo or mono.
    '-af', LIVE_AUDIO_LAYOUTS,
    '-fflags', '+genpts',
    '-flush_packets', '1', '-muxdelay', '0', '-muxpreload', '0',
    '-frag_duration', '250000',
    '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
    '-f', 'mp4', 'pipe:1',
  ], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
}

// One JPEG frame from a local file → library thumbnail. Caller caches the output on disk.
function makeThumb(file, out, atSeconds = 120) {
  const ff = detectFfmpeg();
  if (!ff) return Promise.resolve(false);
  return new Promise((resolve) => {
    const p = spawn(ff.path, ['-hide_banner', '-loglevel', 'error', '-ss', String(atSeconds), '-i', file,
      '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '5', '-y', out], { stdio: 'ignore', windowsHide: true });
    const t = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} }, 20000);
    p.on('error', () => { clearTimeout(t); resolve(false); });
    // ffmpeg 5.x exits 0 without writing a frame when -ss is past the end of a short video; only
    // a written, non-empty picture counts, so the caller's earlier-second retry still runs.
    p.on('close', (c) => {
      clearTimeout(t);
      let size = 0;
      try { size = require('fs').statSync(out).size; } catch {}
      resolve(c === 0 && size > 0);
    });
  });
}

// Extract one embedded TEXT subtitle track as WebVTT (bitmap subs like PGS can't convert).
// Note: subtitles are interleaved through the whole file, so ffmpeg reads the full stream —
// slow on big files the first time; the caller caches the result per mount+track.
function spawnSubtitleExtract(streamUrl, subTrack) {
  const ff = detectFfmpeg();
  if (!ff) throw new Error('ffmpeg not available');
  // -progress on stderr: text subtitles are sparse, so stdout can stay silent for minutes of
  // dialogue-free video. The progress ticks (every ~0.5s of demuxed input) are the heartbeat the
  // extraction job uses to tell "still reading the file behind playback" from "stalled".
  return spawn(ff.path, [
    '-hide_banner', '-loglevel', 'error', '-nostats', '-progress', 'pipe:2',
    '-i', streamUrl,
    '-map', `0:s:${subTrack}`, '-f', 'webvtt', 'pipe:1',
  ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
}

// OPTIONAL: alass ("Automatic Language-Agnostic Subtitle Synchronization") for subtitle sync.
// A sidecar binary like ffmpeg/yt-dlp — absent on most boxes, so every caller gates on detection
// and degrades honestly when missing. Chosen over ffsubsync because it's a single static binary
// (no Python/numpy), runs on the Alpine image via gcompat, and its split-penalty algorithm fixes
// constant offset AND framerate drift (23.976<->25) without flags. It uses ffmpeg to read the
// reference audio, so callers must run it OFF the hot path.
let _alass; // cached: { path } | null
let _alassPromise = null;
function detectSubSync() {
  if (_alass !== undefined) return _alass;
  for (const cand of [process.env.ALASS_PATH, 'alass', 'alass-cli'].filter(Boolean)) {
    try {
      const r = spawnSync(cand, ['--help'], { timeout: 5000, windowsHide: true });
      if (r.status === 0 || /alass|Language-Agnostic|reference-file/i.test(String(r.stdout) + String(r.stderr))) {
        _alass = { path: cand };
        return _alass;
      }
    } catch { /* try next */ }
  }
  _alass = null;
  return null;
}
function detectSubSyncAsync() {
  if (module.exports.detectSubSync !== detectSubSync) return Promise.resolve(module.exports.detectSubSync());
  if (_alass !== undefined) return Promise.resolve(_alass);
  if (_alassPromise) return _alassPromise;
  _alassPromise = (async () => {
    for (const cand of [process.env.ALASS_PATH, 'alass', 'alass-cli'].filter(Boolean)) {
      const r = await execProbeAsync(cand, ['--help'], 5000);
      if (r.status === 0 || /alass|Language-Agnostic|reference-file/i.test(r.stdout + r.stderr)) {
        _alass = { path: cand };
        return _alass;
      }
    }
    _alass = null;
    return null;
  })().finally(() => { _alassPromise = null; });
  return _alassPromise;
}
// Align `inPath` (an unsynced .srt) to `refPath` and write `outPath`. The reference may be the
// playback stream URL (alass extracts audio via ffmpeg) or another subtitle file. alass auto-
// corrects both offset and framerate ratio, so no extra flags are needed.
function spawnSubSync(refPath, inPath, outPath, extraArgs = []) {
  const al = detectSubSync();
  if (!al) throw new Error('alass not available');
  const ff = detectFfmpeg();
  // alass reads ffmpeg/ffprobe from PATH or the ALASS_FFMPEG_PATH/ALASS_FFPROBE_PATH env vars.
  const env = { ...process.env };
  if (ff) env.ALASS_FFMPEG_PATH = ff.path;
  const fp = detectFfprobe();
  if (fp) env.ALASS_FFPROBE_PATH = fp.path;
  const args = (Array.isArray(extraArgs) ? extraArgs : []).concat([refPath, inPath, outPath]);
  return spawn(al.path, args,
    { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, env });
}

const PROBE_MEMO_MS = 6 * 3600 * 1000;
const PROBE_MEMO_MAX = 200;
const probeMemo = new Map();

function recallProbe(key) {
  const hit = key && probeMemo.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > PROBE_MEMO_MS) {
    probeMemo.delete(key);
    return null;
  }
  probeMemo.delete(key);
  probeMemo.set(key, hit);
  return hit.probe;
}

function rememberProbe(key, probe) {
  if (!key || !probe) return;
  probeMemo.set(key, { at: Date.now(), probe });
  while (probeMemo.size > PROBE_MEMO_MAX) {
    const oldest = probeMemo.keys().next().value;
    if (oldest === undefined) break;
    probeMemo.delete(oldest);
  }
}

function probeCacheKey(name, size) {
  const label = String(name || '').slice(0, 180);
  const bytes = Number(size) || 0;
  if (!label || !(bytes > 0)) return '';
  // p2: brief 137 added disposition and layout fields, so entries from before refill.
  return `p2|${label}|${bytes}`;
}

module.exports = { supportsFfmpegPacing, supportsFfmpegPacingAsync, detectFfmpeg, detectFfmpegAsync, detectFfprobe, detectFfprobeAsync, detectEncoder, warmEncoder, encoderIsHardware, setAllowSoftware4k, allowSoftware4k, canTranscode4k, setVideoTranscodeEnabled, videoTranscodeEnabled, videoTranscodeEnvDisabled, ffmpegThreads, maxVideoTranscodes, activeVideoTranscodes, tryAcquireVideoTranscodeSlot, releaseVideoTranscodeSlot, trackVideoTranscodeProcess, hlsMaxSegments, decidePlayback, tsVideoCopyUnsafe, probeTracks, parseProbeStreams, extractSkipSegments, isAudioDescriptionTrack, defaultAudioTrack, probeChapters, parseFfprobeChapters, probeLiveVideoCodec, liveVideoArgs, spawnRemux, spawnTranscode, spawnHls, spawnLiveHls, spawnLiveRemux, spawnLiveRemuxStdin, spawnSubtitleExtract, detectSubSync, detectSubSyncAsync, spawnSubSync, makeThumb, LADDER, audioNeedsTranscode, audioCopyOk, audioHintFromName, supportsFfmpegHttpOption, supportsFfmpegHttpOptionAsync, ffprobeKeyframeAtOrAfter, ffprobeKeyframeAtOrBefore, recallProbe, rememberProbe, probeCacheKey, LIVE_AUDIO_LAYOUTS };
