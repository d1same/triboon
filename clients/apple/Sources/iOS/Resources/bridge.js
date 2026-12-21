/*
 * Triboon for iOS / iPadOS native-player bridge.
 *
 * Injected at DocumentStart ONLY for the configured Triboon server origin.
 * Exposes the shared `window.TriboonTV` surface matching Android and Windows clients.
 */
(function installTriboonAppleBridge() {
  'use strict';

  if (window.TriboonTV && window.TriboonTV.__triboonAppleBridge === true) return;

  const MAX_JSON_BYTES = 2 * 1024 * 1024;
  const bootstrap = (window.__TRIBOON_APPLE_BOOTSTRAP__
    && typeof window.__TRIBOON_APPLE_BOOTSTRAP__ === 'object')
    ? window.__TRIBOON_APPLE_BOOTSTRAP__ : {};

  const fallbackCaps = Object.freeze({
    native: true,
    deviceClass: 'iphone',
    player: 'avplayer',
    source: 'avplayer',
    mkv: false,
    mp4: true,
    h264: true,
    hevc: true,
    vp9: false,
    mpeg2: false,
    av1: false,
    dovi: true,
    aac: true,
    ac3: true,
    eac3: true,
    dts: false,
    truehd: false,
    hls: true,
    airplay: true,
    fileSubtitlesSide: true,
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
    tablet: !!bootstrapVersion.tablet,
    platform: 'ios',
  });
  const playbackCapsJSON = JSON.stringify(playbackCaps);
  const appVersionJSON = JSON.stringify(appVersion);

  function postNative(command, payload) {
    const handler = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.triboonBridge;
    if (!handler || typeof handler.postMessage !== 'function') {
      throw new Error('Apple bridge transport unavailable');
    }
    handler.postMessage({
      command: String(command || ''),
      payload: payload && typeof payload === 'object' ? payload : {},
    });
    return true;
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

  function hasExplicitShift(value) {
    return value !== undefined && value !== null && value !== '' && Number.isFinite(Number(value));
  }

  function stripSubtitleShift(urlStr) {
    if (!urlStr) return { url: '', urlShift: null };
    try {
      const parsed = new URL(String(urlStr));
      const rawShift = parsed.searchParams.get('shift');
      let urlShift = null;
      if (rawShift !== null && rawShift !== '') {
        const n = Number(rawShift);
        if (Number.isFinite(n)) urlShift = n;
      }
      if (parsed.searchParams.has('shift')) parsed.searchParams.delete('shift');
      return { url: parsed.href, urlShift };
    } catch {
      return { url: String(urlStr), urlShift: null };
    }
  }

  // The initial hasNext flag identifies episodes. Once the list arrives,
  // check the real successor before trimming the menu for the phone.
  function hasEpisodeAfterCurrent(episodes) {
    if (!Array.isArray(episodes)) return undefined;
    const idx = episodes.findIndex(ep => ep && ep.current === true && ep.index >= 0);
    if (idx < 0) return undefined;
    const tag = episodes[idx].tag;
    for (let i = idx + 1; i < episodes.length; i++) {
      const ep = episodes[i];
      if (!ep || ep.index < 0 || (tag && ep.tag === tag)) continue;
      return !ep.upcoming;
    }
    return false;
  }

  function sanitizeVodPayload(raw) {
    const payload = parsePayload(raw, 'Video');
    const url = safeHttpUrl(payload.url, true);
    if (!url) throw new TypeError('Video URL is invalid');
    payload.url = url;
    if (payload.remuxUrl) payload.remuxUrl = safeHttpUrl(payload.remuxUrl, true);
    if (payload.transcodeUrl) payload.transcodeUrl = safeHttpUrl(payload.transcodeUrl, true);
    if (payload.subtitleUrl) {
      const cleanSub = safeHttpUrl(payload.subtitleUrl, true);
      const stripped = stripSubtitleShift(cleanSub);
      payload.subtitleUrl = stripped.url;
      if (!hasExplicitShift(payload.subtitleShift) && stripped.urlShift !== null) {
        payload.subtitleShift = stripped.urlShift;
      }
    }
    if (Array.isArray(payload.subtitleChoices)) {
      payload.subtitleChoices = sanitizeSubtitleChoices(payload.subtitleChoices);
    }
    if (payload.hasNext !== false) {
      payload.hasNext = hasEpisodeAfterCurrent(payload.episodeChoices) ?? payload.hasNext;
    }
    return payload;
  }

  function sanitizeSubtitleChoices(list) {
    if (!Array.isArray(list)) return [];
    return list.slice(0, 80).map((c) => {
      if (!c || typeof c !== 'object') return null;
      const out = {
        label: String(c.label || '').slice(0, 140),
      };
      if (c.rel) out.rel = String(c.rel).slice(0, 200);
      if (c.action) out.action = String(c.action).slice(0, 40);
      if (c.lang) out.lang = String(c.lang).slice(0, 24);
      let urlShift = null;
      if (c.url) {
        const clean = safeHttpUrl(c.url, true);
        if (clean) {
          const stripped = stripSubtitleShift(clean);
          out.url = stripped.url;
          urlShift = stripped.urlShift;
        }
      }
      if (hasExplicitShift(c.shift)) out.shift = Number(c.shift);
      else if (urlShift !== null) out.shift = urlShift;
      return out.label ? out : null;
    }).filter(Boolean);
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
        mime: String((item && item.mime) || '').slice(0, 128),
      })).filter((item) => item.url);
    }
    if (Array.isArray(payload.channels)) {
      payload.channels = payload.channels.slice(0, 300).map((ch) => {
        const idx = Number(ch && ch.idx);
        const name = String((ch && ch.name) || '').slice(0, 90);
        if (!Number.isFinite(idx) || !name) return null;
        return {
          idx: Math.floor(idx),
          chid: String((ch && (ch.chid || ch.id)) || '').slice(0, 128),
          name,
          group: String((ch && ch.group) || '').slice(0, 60),
          fav: !!(ch && ch.fav),
          current: !!(ch && ch.current),
        };
      }).filter(Boolean);
    }
    return payload;
  }

  function callPage(name, args) {
    const callback = window[name];
    if (typeof callback !== 'function') return;
    try { callback.apply(window, Array.isArray(args) ? args : []); } catch {}
  }

  function control(action, payload) {
    try {
      return postNative('control', { action: String(action || ''), payload: payload || {} });
    } catch {
      return false;
    }
  }

  const bridge = {
    __triboonAppleBridge: true,

    nativeChromeVersion() {
      const version = Number(bootstrap.chromeVersion);
      return Number.isFinite(version) && version >= 1 ? Math.floor(version) : 4;
    },

    nativePlaybackCaps() {
      return playbackCapsJSON;
    },

    appVersion() {
      return appVersionJSON;
    },

    changeServer() {
      try { return postNative('change_server', {}); } catch { return false; }
    },

    showVideoLoading() { return true; },

    playVideo(raw) {
      const payload = sanitizeVodPayload(raw);
      try {
        return postNative('play_vod', payload);
      } catch {
        callPage('__tvNativeVideoError', [
          'Apple player could not start',
          Number(payload.start || payload.startOffset || 0),
          Number(payload.duration || 0),
          Number(payload.playbackToken || 0),
        ]);
        return false;
      }
    },

    playLive(raw) {
      const payload = sanitizeLivePayload(raw);
      try {
        return postNative('play_live', payload);
      } catch {
        callPage('__tvNativeLiveError', ['Apple player could not start Live TV']);
        return false;
      }
    },

    closeVideo() { return control('close'); },
    play() { return control('play'); },
    pause() { return control('pause'); },
    resume() { return control('play'); },
    togglePlay() { return control('toggle'); },
    seekTo(seconds) { return control('seek_absolute', { seconds: Math.max(0, Number(seconds) || 0) }); },
    seekBy(seconds) { return control('seek_relative', { seconds: Number(seconds) || 0 }); },
    playerToast(message) {
      try { return postNative('player_toast', { message: String(message || '').slice(0, 140) }); } catch { return false; }
    },
    nativeNextRefused(message, token) {
      // AVPlayer is still playing. Let the web shell know it need not close it.
      return postNative('player_toast', {
        message: String(message || 'No next episode').slice(0, 140),
        playbackToken: Number(token) || 0,
      });
    },
    updateSubtitleChoices(raw) {
      try {
        const p = parsePayload(raw, 'Subtitles');
        return postNative('subtitle_choices', { choices: sanitizeSubtitleChoices(p.choices) });
      } catch { return false; }
    },
    updateAudioChoices(raw) {
      try {
        const p = parsePayload(raw, 'Audio');
        return postNative('audio_choices', {
          choices: Array.isArray(p.choices) ? p.choices.slice(0, 40) : [],
          otherVersions: Array.isArray(p.otherVersions) ? p.otherVersions.slice(0, 10) : [],
        });
      } catch { return false; }
    },
    updateOtherVersions(raw) {
      try {
        const p = parsePayload(raw, 'Versions');
        return postNative('other_versions', {
          choices: Array.isArray(p.choices) ? p.choices.slice(0, 12) : [],
        });
      } catch { return false; }
    },
    updateActiveSubtitle(raw) {
      try {
        const p = parsePayload(raw, 'Subtitle');
        const cleanSub = p.subtitleUrl ? safeHttpUrl(p.subtitleUrl, true) : '';
        const stripped = stripSubtitleShift(cleanSub);
        const shift = hasExplicitShift(p.subtitleShift)
          ? Number(p.subtitleShift)
          : (stripped.urlShift !== null ? stripped.urlShift : 0);
        return postNative('active_subtitle', {
          subtitleRel: String(p.subtitleRel || ''),
          subtitleUrl: stripped.url,
          subtitleLabel: String(p.subtitleLabel || ''),
          subtitleShift: shift,
        });
      } catch { return false; }
    },
    updateVideoDuration(raw) {
      const dur = Number(raw);
      if (!Number.isFinite(dur) || dur <= 0) return true;
      try { return postNative('video_duration', { duration: dur }); } catch { return false; }
    },
    updateEpisodeChoices(raw) {
      try {
        const p = parsePayload(raw, 'Episodes');
        const hasNext = hasEpisodeAfterCurrent(p.episodes);
        return postNative('episode_choices', {
          episodes: Array.isArray(p.episodes) ? p.episodes.slice(0, 80) : [],
          focusIndex: Number(p.focusIndex) || 0,
          ...(hasNext === undefined ? {} : { hasNext }),
        });
      } catch { return false; }
    },
    updateTitleInfo() { return true; },
    showTitleInfo() { return true; },
    hideTitleInfo() { return true; },
    upNext(raw) {
      try {
        const p = parsePayload(raw, 'Up Next');
        return postNative('up_next', {
          title: String(p.title || '').slice(0, 140),
          sub: String(p.sub || '').slice(0, 80),
          still: safeHttpUrl(p.still, false),
          seconds: Number.isFinite(Number(p.seconds)) ? Math.floor(Number(p.seconds)) : -1,
          autoplay: !!p.autoplay,
        });
      } catch { return false; }
    },
    upNextHide() {
      try { return postNative('up_next_hide', {}); } catch { return false; }
    },
    updateSkipSegments(raw) {
      try {
        const p = parsePayload(raw, 'Skip');
        const list = Array.isArray(p.segments) ? p.segments.slice(0, 12).map((s) => ({
          kind: String((s && s.kind) || 'intro').slice(0, 24),
          title: String((s && s.title) || '').slice(0, 80),
          startSec: Number(s && s.startSec),
          endSec: Number(s && s.endSec),
        })).filter((s) => Number.isFinite(s.startSec) && Number.isFinite(s.endSec) && s.startSec >= 0 && s.endSec > s.startSec) : [];
        return postNative('skip_segments', { segments: list });
      } catch { return false; }
    },
    setLiveFav(on) {
      try { return postNative('live_fav', { on: !!on }); } catch { return false; }
    },
    setLiveEpg(raw) {
      try {
        let list;
        if (Array.isArray(raw)) list = raw;
        else if (typeof raw === 'string' && raw.length <= MAX_JSON_BYTES) list = JSON.parse(raw);
        if (!Array.isArray(list)) return false;
        const clean = list.slice(0, 8).map((p) => ({
          start: Number(p && p.start) || 0,
          stop: Number(p && p.stop) || 0,
          title: String((p && p.title) || '').slice(0, 140),
        })).filter((p) => p.title && p.stop > p.start);
        return postNative('live_epg', { programmes: clean });
      } catch { return false; }
    },
    musicSession(raw) {
      try {
        const p = parsePayload(raw, 'Music');
        return postNative('music_session', {
          playing: !!p.playing,
          title: String(p.title || '').slice(0, 160),
          artist: String(p.artist || '').slice(0, 120),
          album: String(p.album || '').slice(0, 120),
          artwork: safeHttpUrl(p.artwork, false),
          duration: Number.isFinite(Number(p.duration)) ? Math.max(0, Number(p.duration)) : 0,
          position: Number.isFinite(Number(p.position)) ? Math.max(0, Number(p.position)) : 0,
          speed: Number.isFinite(Number(p.speed)) ? Math.max(0.5, Math.min(3, Number(p.speed))) : 1,
        });
      } catch { return false; }
    },
    musicStop() {
      try { return postNative('music_stop', {}); } catch { return false; }
    },
    startVoice() {
      try { return postNative('start_voice', {}); } catch { return false; }
    },
    stopVoice() {
      try { return postNative('stop_voice', {}); } catch { return false; }
    },
  };

  function playerErrorText(event) {
    const raw = event && (event.message || event.error || event.reason);
    const text = String(raw == null ? '' : raw)
      .replace(/https?:\/\/\S+/gi, '[url]')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 200);
    return text ? 'Apple player error: ' + text : 'Apple player error';
  }

  Object.defineProperty(window, '__triboonApplePlayerEvent', {
    configurable: true,
    value(raw) {
      let event;
      try { event = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { return; }
      if (!event || typeof event !== 'object') return;
      const token = Number(event.playbackToken || event.token || 0);
      const pos = Math.max(0, Number(event.position ?? event.pos) || 0);
      const duration = Math.max(0, Number(event.duration) || 0);
      switch (String(event.type || '')) {
        case 'ready': callPage('__tvNativeVideoReady', [pos, duration, token]); break;
        case 'playing': callPage('__tvNativeVideoPlaying', [pos, duration, token]); break;
        case 'paused': callPage('__tvNativeVideoPaused', [pos, duration, token]); break;
        case 'progress': callPage('__tvNativeVideoProgress', [pos, duration, token]); break;
        case 'ended': callPage('__tvNativeVideoEnded', [pos, duration, token]); break;
        case 'closed': callPage('__tvNativeVideoClosed', [pos, duration, !!event.ended, token]); break;
        case 'error': callPage('__tvNativeVideoError', [playerErrorText(event), pos, duration, token]); break;
        case 'live_ready': callPage('__tvNativeLiveReady', []); break;
        case 'live_closed': callPage('__tvNativeLiveClosed', []); break;
        case 'live_error': callPage('__tvNativeLiveError', [playerErrorText(event)]); break;
        case 'live_zap': callPage('__tvNativeLiveZap', [Number(event.direction) >= 0 ? 1 : -1]); break;
        case 'live_select': callPage('__tvNativeLiveSelect', [Number(event.idx), String(event.chid || '')]); break;
        case 'live_guide': callPage('__tvNativeLiveGuide', []); break;
        case 'guide_closed': callPage('__tvNativeGuideClosed', []); break;
        case 'live_fav': callPage('__tvNativeLiveFav', [!!event.on]); break;
        case 'music_transport': callPage('__tvMusicTransport', [String(event.action || '')]); break;
        case 'music_seek': callPage('__tvMusicSeek', [Math.max(0, Number(event.seconds) || 0)]); break;
        case 'voice_result': callPage('__tvVoice', [String(event.text || '')]); break;
        case 'subtitle_select': callPage('__tvNativeSubtitleSelect', [String(event.rel || ''), pos, duration, token]); break;
        case 'subtitle_show_all': callPage('__tvNativeSubtitleShowAll', [pos, duration, token]); break;
        case 'subtitle_versions': callPage('__tvNativeSubtitleVersions', [String(event.lang || ''), pos, duration, token]); break;
        case 'subtitle_shift': callPage('__tvNativeSubtitleShift', [Number(event.shift) || 0, token]); break;
        case 'audio_select': callPage('__tvNativeVideoAudio', [Number(event.index) || 0, pos, duration, token]); break;
        case 'other_version': callPage('__tvNativeOtherVersion', [String(event.pickKey || ''), pos, duration, token]); break;
        case 'episode_select': callPage('__tvNativeEpisodeSelect', [Number(event.index) || 0, pos, duration, token]); break;
        case 'next_episode': callPage('__tvNativeVideoNext', [pos, duration, token]); break;
        case 'up_next_play': callPage('__upNextPlayNative', []); break;
        case 'up_next_dismiss': callPage('__upNextDismissNative', []); break;
        default: break;
      }
    },
  });

  Object.freeze(bridge);
  Object.defineProperty(window, 'TriboonTV', {
    configurable: false,
    enumerable: true,
    writable: false,
    value: bridge,
  });
})();
