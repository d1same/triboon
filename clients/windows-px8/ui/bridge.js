/*
 * Triboon for Windows native-player bridge.
 *
 * This file is injected only into the configured Triboon server origin.  It deliberately exposes
 * a small, Android-compatible `window.TriboonTV` surface instead of Tauri's general API.  Rust
 * performs the authoritative caller-origin and payload validation for every command.
 */
(function installTriboonWindowsBridge() {
  'use strict';

  if (window.TriboonTV && window.TriboonTV.__triboonWindowsBridge === true) return;

  const MAX_JSON_BYTES = 2 * 1024 * 1024;
  const bootstrap = (window.__TRIBOON_WINDOWS_BOOTSTRAP__
    && typeof window.__TRIBOON_WINDOWS_BOOTSTRAP__ === 'object')
    ? window.__TRIBOON_WINDOWS_BOOTSTRAP__ : {};
  const fallbackCaps = Object.freeze({
    native: true,
    deviceClass: 'windows-desktop',
    player: 'libmpv',
    source: 'libmpv',
    mkv: true,
    mp4: true,
    h264: true,
    hevc: true,
    vp9: true,
    mpeg2: true,
    av1: false,
    dovi: false,
    aac: true,
    ac3: true,
    eac3: true,
    dts: true,
    truehd: true,
    passthrough: false,
    hwdecRequested: 'd3d11-auto-safe',
    softwareFallback: true,
  });
  const playbackCaps = Object.freeze({
    ...fallbackCaps,
    ...(bootstrap.playbackCaps && typeof bootstrap.playbackCaps === 'object'
      ? bootstrap.playbackCaps : {}),
    native: true,
  });
  const bootstrapVersion = (bootstrap.appVersion && typeof bootstrap.appVersion === 'object')
    ? bootstrap.appVersion : {};
  const appVersion = Object.freeze({
    versionName: String(bootstrapVersion.versionName || ''),
    versionCode: Math.max(0, Number(bootstrapVersion.versionCode) || 0),
    tv: false,
    platform: 'windows',
    ...(bootstrapVersion.distribution ? { distribution: String(bootstrapVersion.distribution) } : {}),
  });

  function invokeNative(command, args) {
    const injected = window.__TRIBOON_WINDOWS_INVOKE__;
    if (typeof injected === 'function') return Promise.resolve(injected(command, args || {}));
    const publicInvoke = window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke;
    if (typeof publicInvoke === 'function') return Promise.resolve(publicInvoke(command, args || {}));
    const internalInvoke = window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke;
    if (typeof internalInvoke === 'function') return Promise.resolve(internalInvoke(command, args || {}));
    return Promise.reject(new Error('native transport unavailable'));
  }

  function parsePayload(raw, label) {
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
    if (typeof raw !== 'string' || raw.length > MAX_JSON_BYTES) {
      throw new TypeError((label || 'Native player') + ' payload is invalid');
    }
    let value;
    try { value = JSON.parse(raw); }
    catch { throw new TypeError((label || 'Native player') + ' payload is invalid'); }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new TypeError((label || 'Native player') + ' payload is invalid');
    }
    return value;
  }

  function safeHttpUrl(value, sameOrigin) {
    if (!value) return '';
    let parsed;
    try { parsed = new URL(String(value), location.origin); } catch { return ''; }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    if (sameOrigin && parsed.origin !== location.origin) return '';
    return parsed.href;
  }

  function sanitizeVodPayload(raw) {
    const payload = parsePayload(raw, 'Video');
    const url = safeHttpUrl(payload.url, true);
    if (!url) throw new TypeError('Video URL is invalid');
    payload.url = url;
    if (payload.subtitleUrl) payload.subtitleUrl = safeHttpUrl(payload.subtitleUrl, true);
    return payload;
  }

  function sanitizeLivePayload(raw) {
    const payload = parsePayload(raw, 'Live TV');
    const url = safeHttpUrl(payload.url, false);
    if (!url) throw new TypeError('Live TV URL is invalid');
    payload.url = url;
    if (payload.fallbackUrl) payload.fallbackUrl = safeHttpUrl(payload.fallbackUrl, false);
    if (Array.isArray(payload.fallbacks)) {
      payload.fallbacks = payload.fallbacks.slice(0, 8).map((item) => ({
        url: safeHttpUrl(item && item.url, false),
        mime: String(item && item.mime || '').slice(0, 128),
      })).filter((item) => item.url);
    }
    return payload;
  }

  function invokeQuiet(command, args, onFailure) {
    invokeNative(command, args).catch(() => {
      if (typeof onFailure === 'function') {
        try { onFailure(); } catch {}
      }
    });
    return true;
  }

  function playerControl(action, payload) {
    return invokeQuiet('windows_player_control', {
      action: String(action || ''),
      payload: payload && typeof payload === 'object' ? payload : {},
    });
  }

  function playerUpdate(kind, raw, defaultValue) {
    let payload = defaultValue || {};
    if (raw !== undefined && raw !== null && raw !== '') {
      payload = (typeof raw === 'string' && /^[\[{]/.test(raw.trim()))
        ? parsePayload(raw, 'Player update')
        : raw;
    }
    return invokeQuiet('windows_player_update', { kind, payload });
  }

  function callPage(name, args) {
    const callback = window[name];
    if (typeof callback !== 'function') return;
    try { callback.apply(window, Array.isArray(args) ? args : []); } catch {}
  }

  // A native validation error can reach the WebView after another channel
  // has already been selected. Only the current tune may change the UI.
  let liveIntent = 0;
  function liveError(id, message) {
    if (id === liveIntent) callPage('__tvNativeLiveError', [message]);
  }
  Object.defineProperty(window, '__triboonWindowsLiveError', { value: liveError });

  const bridge = {
    __triboonWindowsBridge: true,

    nativeChromeVersion() {
      const version = Number(bootstrap.chromeVersion);
      return Number.isFinite(version) && version >= 1 ? Math.floor(version) : 4;
    },

    nativePlaybackCaps() {
      return JSON.stringify(playbackCaps);
    },

    appVersion() {
      return JSON.stringify(appVersion);
    },

    changeServer() {
      liveIntent++;
      return invokeQuiet('windows_change_server', {});
    },

    installAppUpdate(url) {
      invokeNative('windows_install_app_update', { url: String(url || '') }).catch((err) => {
        const msg = (err && err.message) ? err.message : String(err || 'Update failed');
        try {
          if (typeof window.__triboonWindowsUpdateResult === 'function') {
            window.__triboonWindowsUpdateResult(false, msg);
          }
        } catch {}
      });
      return true;
    },

    showVideoLoading(raw) {
      const payload = parsePayload(raw, 'Loading');
      liveIntent++;
      return invokeQuiet('windows_player_show_loading', { payload }, () => {
        callPage('__tvNativeVideoClosed', [0, 0, false, Number(payload.playbackToken || 0)]);
      });
    },

    playVideo(raw) {
      const payload = sanitizeVodPayload(raw);
      liveIntent++;
      return invokeQuiet('windows_player_play_vod', { payload }, () => {
        callPage('__tvNativeVideoError', [
          'Windows player could not start',
          Number(payload.start || payload.startOffset || 0),
          Number(payload.duration || 0),
          Number(payload.playbackToken || 0),
        ]);
      });
    },

    playLive(raw) {
      const payload = sanitizeLivePayload(raw);
      const windowsLiveId = ++liveIntent;
      return invokeQuiet('windows_player_play_live', { payload: { ...payload, windowsLiveId } }, () => {
        liveError(windowsLiveId, 'Windows player could not start Live TV');
      });
    },

    playerToast(message) {
      return playerControl('toast', { message: String(message || '').slice(0, 180) });
    },
    closeVideo() { liveIntent++; return playerControl('close'); },
    pauseVideo() { return playerControl('pause'); },
    toggleVideo() { return playerControl('toggle'); },
    play() { return playerControl('play'); },
    pause() { return playerControl('pause'); },
    resume() { return playerControl('play'); },
    togglePlay() { return playerControl('toggle'); },
    seekTo(seconds) { return playerControl('seek_absolute', { seconds: Math.max(0, Number(seconds) || 0) }); },
    seekBy(seconds) { return playerControl('seek_relative', { seconds: Number(seconds) || 0 }); },
    nextEpisode() { return playerControl('next'); },
    selectQuality(quality) { return playerControl('quality', { quality }); },
    selectAudio(id) { return playerControl('audio', { id }); },
    selectSubtitle(rel) { return playerControl('subtitle', { rel: String(rel || '') }); },

    updateSubtitleChoices(raw) { return playerUpdate('subtitle_choices', raw); },
    updateAudioChoices(raw) { return playerUpdate('audio_choices', raw); },
    updateOtherVersions(raw) { return playerUpdate('other_versions', raw); },
    castStop() { return playerControl('cast_stop'); },
    updateActiveSubtitle(raw) { return playerUpdate('active_subtitle', raw); },
    updateVideoDuration(seconds) {
      return playerUpdate('duration', { seconds: Math.max(0, Number(seconds) || 0) });
    },
    updateEpisodeChoices(raw) { return playerUpdate('episode_choices', raw); },
    updateTitleInfo(raw) {
      const payload = raw ? parsePayload(raw, 'Title info') : {};
      if (payload.poster) payload.poster = safeHttpUrl(payload.poster, false);
      if (payload.backdrop) payload.backdrop = safeHttpUrl(payload.backdrop, false);
      if (Array.isArray(payload.cast)) {
        payload.cast = payload.cast.slice(0, 40).map((c) => ({
          name: String((c && c.name) || '').slice(0, 120),
          character: String((c && c.character) || '').slice(0, 120),
          photo: safeHttpUrl(c && c.photo, false),
        })).filter((c) => c.name);
      }
      return playerUpdate('title_info', payload);
    },
    showTitleInfo(raw) {
      const payload = raw ? parsePayload(raw, 'Title info') : {};
      if (payload.poster) payload.poster = safeHttpUrl(payload.poster, false);
      if (payload.backdrop) payload.backdrop = safeHttpUrl(payload.backdrop, false);
      if (Array.isArray(payload.cast)) {
        payload.cast = payload.cast.slice(0, 40).map((c) => ({
          name: String((c && c.name) || '').slice(0, 120),
          character: String((c && c.character) || '').slice(0, 120),
          photo: safeHttpUrl(c && c.photo, false),
        })).filter((c) => c.name);
      }
      payload.open = true;
      return playerUpdate('title_info', payload);
    },
    hideTitleInfo() { return playerUpdate('title_info', { open: false }); },
    upNext(raw) { return playerUpdate('up_next', raw); },
    upNextHide() { return playerUpdate('up_next', { hidden: true }); },
    updateSkipSegments(raw) {
      let payload = {};
      try { payload = parsePayload(raw, 'Skip'); } catch {}
      const list = Array.isArray(payload.segments) ? payload.segments.slice(0, 12).map((s) => ({
        kind: String((s && s.kind) || 'intro').slice(0, 24),
        title: String((s && s.title) || '').slice(0, 80),
        startSec: Number(s && s.startSec),
        endSec: Number(s && s.endSec),
      })).filter((s) => Number.isFinite(s.startSec) && Number.isFinite(s.endSec) && s.startSec >= 0 && s.endSec > s.startSec) : [];
      return playerUpdate('skip_segments', { segments: list });
    },
    setLiveFav(on) { return playerUpdate('live_favorite', { on: !!on }); },
    setLiveEpg(raw) {
      let programs = [];
      try { programs = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch {}
      return playerUpdate('live_epg', { programs: Array.isArray(programs) ? programs.slice(0, 100) : [] });
    },

    openGuide() { return invokeQuiet('windows_player_open_guide', {}); },
    closeGuide() { return invokeQuiet('windows_player_close_guide', {}); },
    setGuidePipRect(raw) {
      const payload = parsePayload(raw, 'Guide');
      return invokeQuiet('windows_player_set_guide_pip_rect', { payload });
    },
  };

  // Optional single-entry event router for integration tests and older native builds.  Current
  // builds call the exact callbacks directly; keeping this router token-aware makes the bridge
  // backwards compatible without exposing native commands to page scripts.
  // One line of plain text from a native error event: no newlines, no URLs (a stream
  // link carries a token), capped so the log line stays a line.
  function playerErrorText(event) {
    const raw = event && (event.message || event.error || event.reason);
    const text = String(raw == null ? '' : raw)
      .replace(/https?:\/\/\S+/gi, '[url]')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 200);
    return text ? 'Windows player error: ' + text : 'Windows player error';
  }

  Object.defineProperty(window, '__triboonWindowsPlayerEvent', {
    configurable: true,
    value(raw) {
      let event;
      try { event = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { return; }
      if (!event || typeof event !== 'object') return;
      const token = Number(event.playbackToken || event.token || 0);
      const pos = Math.max(0, Number(event.position ?? event.pos) || 0);
      const duration = Math.max(0, Number(event.duration) || 0);
      switch (String(event.type || '')) {
        case 'surface_ready': callPage('__tvNativePlaybackSurfaceReady', []); break;
        case 'ready': callPage('__tvNativeVideoReady', [pos, duration, token]); break;
        case 'playing': callPage('__tvNativeVideoPlaying', [pos, duration, token]); break;
        case 'paused': callPage('__tvNativeVideoPaused', [pos, duration, token]); break;
        case 'progress': callPage('__tvNativeVideoProgress', [pos, duration, token]); break;
        case 'stats': callPage('__tvNativeVideoStats', [JSON.stringify(event.stats || event), token]); break;
        case 'seek': callPage('__tvNativeVideoSeek', [pos, duration, Number(event.resume || pos), token, !!event.percentResume]); break;
        case 'ended': callPage('__tvNativeVideoEnded', [pos, duration, token]); break;
        case 'closed': callPage('__tvNativeVideoClosed', [pos, duration, !!event.ended, token]); break;
        // Keep mpv's own words. "Windows player error" alone left the server log with a
        // crash and no cause; the message says decoder, network, or file.
        case 'error': callPage('__tvNativeVideoError', [playerErrorText(event), pos, duration, token]); break;
        case 'next': callPage('__tvNativeVideoNext', [pos, duration, token]); break;
        case 'live_ready': callPage('__tvNativeLiveReady', []); break;
        case 'live_closed': callPage('__tvNativeLiveClosed', []); break;
        case 'live_error': callPage('__tvNativeLiveError', [playerErrorText(event)]); break;
        case 'live_guide': callPage('__tvNativeLiveGuide', [Number(event.epoch || 0)]); break;
        case 'live_zap': callPage('__tvNativeLiveZap', [Number(event.direction || 1)]); break;
        default: break;
      }
    },
  });

  Object.freeze(bridge);
  window.__triboonWindowsBridge = true;
  Object.defineProperty(window, 'TriboonTV', {
    configurable: false,
    enumerable: true,
    writable: false,
    value: bridge,
  });
  try {
    if (document.body) document.body.classList.add('windowsDesktop');
    else document.addEventListener('DOMContentLoaded', () => {
      try { if (document.body) document.body.classList.add('windowsDesktop'); } catch {}
    }, { once: true });
  } catch {}
  // Diagnostic alias retained for the old PX8 preview page.  It contains no Tauri transport.
  Object.defineProperty(window, 'TriboonPX8', {
    configurable: false,
    enumerable: false,
    writable: false,
    value: Object.freeze({ nativeChromeVersion: bridge.nativeChromeVersion }),
  });
})();
