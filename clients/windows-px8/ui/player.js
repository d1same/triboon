(function triboonWindowsPlayerUi() {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const state = {
    token: 0,
    mode: 'vod',
    kind: 'direct',
    title: 'Triboon',
    episodeLabel: '',
    source: '',
    sourceQuality: '',
    transcodeHeight: 0,
    qualityLabel: '',
    backdropUrl: '',
    playback: 'loading',
    playing: false,
    buffering: false,
    position: 0,
    duration: 0,
    buffered: 0,
    volume: 100,
    muted: false,
    hasNext: false,
    qualityChoices: false,
    favorite: false,
    subtitleRel: '',
    subtitleLabel: '',
    subtitleChoices: [],
    episodeChoices: [],
    episodeFocusIndex: 0,
    audioTracks: [],
    otherVersions: [],
    audioId: '',
    stats: {},
    titleInfo: null,
    upNext: null,
    skipSegments: [],
    skipUsed: {},
    liveEpg: [],
  };

  let invoke;
  let currentWindow;
  let hideTimer;
  let toastTimer;
  let loadingTimers = [];
  let timelinePreview = null;
  let lastVolume = 100;
  let pendingSeekDelta = 0;
  let pendingSeekTimer = null;
  let sawFirstFrame = false;
  let loadingStarted = false;
  let loadingHot = false;
  const PLAYER_LOADING_STAGES = ['Preparing', 'Finding source', 'Mounting', 'Checking health...', 'Starting stream'];

  function nativeInvoke(command, args) {
    if (!invoke) return Promise.reject(new Error('native transport unavailable'));
    return Promise.resolve(invoke(command, args || {}));
  }

  function send(action, payload) {
    const body = payload && typeof payload === 'object' ? { ...payload } : {};
    if (!Object.prototype.hasOwnProperty.call(body, 'playbackToken')) body.playbackToken = state.token || 0;
    return nativeInvoke('windows_player_control', { action, payload: body }).catch(() => {
      showToast('The player could not complete that action.');
    });
  }

  function decode(value) {
    if (typeof value !== 'string') return value;
    try { return JSON.parse(value); } catch { return value; }
  }

  function finite(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) ? n : (fallback || 0);
  }

  function bool(value, fallback) {
    return value === undefined || value === null ? !!fallback : !!value;
  }

  function sessionMode(session, current) {
    if (session.isLive !== undefined && session.isLive !== null) return bool(session.isLive) ? 'live' : 'vod';
    if (session.mode === 'live' || session.kind === 'live') return 'live';
    if (session.mode === 'vod' || session.kind === 'direct' || session.kind === 'remux' || session.kind === 'transcode') {
      return 'vod';
    }
    return current || 'vod';
  }

  function text(value, max) {
    return String(value == null ? '' : value).slice(0, max || 500);
  }

  function looksLikeFilename(value) {
    return /\.(mkv|mp4|avi|ts|m2ts|mov|m4v|webm|iso)(\b|$)/i.test(String(value || ''));
  }

  function overlaySourceLine() {
    const source = looksLikeFilename(state.source) ? '' : state.source;
    if (state.mode === 'live') return [source, state.qualityLabel].filter(Boolean).join('  -  ');
    return [state.episodeLabel ? '' : source, state.qualityLabel].filter(Boolean).join('  -  ');
  }

  function safeMessage(value) {
    return text(value || 'The stream could not be played.', 400)
      .replace(/([?&](?:token|auth|key|password|username|t)=)[^&\s]+/gi, '$1[hidden]');
  }

  function safeArtwork(value) {
    if (!value) return '';
    try {
      const url = new URL(String(value));
      return /^https?:$/.test(url.protocol) ? url.href : '';
    } catch { return ''; }
  }

  function setArtwork(url) {
    const safe = safeArtwork(url);
    if (safe === state._renderedArtwork) return;
    state._renderedArtwork = safe;
    $('art').style.backgroundImage = safe ? `url(${JSON.stringify(safe)})` : '';
    const cover = $('loadCover');
    if (cover) cover.style.backgroundImage = safe ? `url(${JSON.stringify(safe)})` : '';
  }

  function formatTime(raw) {
    const seconds = Math.max(0, Math.floor(finite(raw)));
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = seconds % 60;
    return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
  }

  function formatBytes(value) {
    const bytes = finite(value);
    if (!bytes) return '';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const rank = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
    return `${(bytes / (1024 ** rank)).toFixed(rank > 1 ? 1 : 0)} ${units[rank]}`;
  }

  function formatRate(value) {
    const raw = finite(value);
    if (!raw) return '';
    const bps = raw > 100000 ? raw : raw * 1000;
    return `${(bps / 1000000).toFixed(1)} Mbps`;
  }

  let lastToastText = '';
  let lastToastAt = 0;
  function cleanToastMessage(raw) {
    let s = text(raw, 220).replace(/\s+/g, ' ').trim();
    if (!s) return '';
    if (/^(AbortError\b|The (user )?(aborted|operation was aborted)|cancel+ed\b)/i.test(s)) return '';
    s = s.replace(/https?:\/\/\S+/gi, '').replace(/[?&](?:t|token)=[^&\s]+/gi, '').replace(/\s+/g, ' ').trim();
    if (/(?:failed to fetch|networkerror|econnrefused|enotfound|etimedout)/i.test(s)) {
      return 'Could not reach the server. Check your connection.';
    }
    if (/(?:mpv\s+error|native playback failed|live playback failed)/i.test(s)) {
      return 'Playback could not start — try another source.';
    }
    return s.length > 140 ? `${s.slice(0, 137).trimEnd()}…` : s;
  }

  function classifyToastTone(msg) {
    const s = String(msg || '').toLowerCase();
    if (/\b(failed|error|could not|couldn['’]t|blocked|lost|expired)\b/.test(s)) return 'err';
    if (/\b(unavailable|no |turn subtitles|missing|limit)\b/.test(s)) return 'warn';
    if (/[✓★]|\b(saved|added|connected|synced|copied|enabled)\b/.test(s)) return 'ok';
    return 'info';
  }

  function showToast(message) {
    const clean = cleanToastMessage(message);
    if (!clean) return;
    const now = Date.now();
    if (clean === lastToastText && now - lastToastAt < 2500) return;
    lastToastText = clean;
    lastToastAt = now;
    const toast = $('toast');
    toast.dataset.tone = classifyToastTone(clean);
    toast.textContent = clean;
    toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove('show'), toast.dataset.tone === 'err' ? 3600 : 2400);
  }

  function announce(message) {
    $('srStatus').textContent = '';
    requestAnimationFrame(() => { $('srStatus').textContent = message; });
  }

  function clearLoadingStages() {
    loadingTimers.forEach((timer) => clearTimeout(timer));
    loadingTimers = [];
  }

  function setLoadingStage(idx) {
    const stage = PLAYER_LOADING_STAGES[Math.max(0, Math.min(PLAYER_LOADING_STAGES.length - 1, idx || 0))];
    $('loadingStage').textContent = stage;
  }

  function beginLoadingStages(hot) {
    if (loadingStarted) return;
    loadingStarted = true;
    clearLoadingStages();
    if (hot) {
      setLoadingStage(2);
      loadingTimers = [500, 1100].map((delay, i) => setTimeout(() => setLoadingStage(i + 3), delay));
      return;
    }
    setLoadingStage(0);
    loadingTimers = [650, 1400, 2200, 3000].map((delay, i) => setTimeout(() => setLoadingStage(i + 1), delay));
  }

  function setPlayback(value) {
    // Web keeps the full-page loader until onplaying. A ready/paused blip before
    // the first picture must not hide the lane or restart the 1.35s sweep.
    if ((value === 'paused' || value === 'ready') && !sawFirstFrame) return;
    if (value === 'playing') {
      sawFirstFrame = true;
      loadingStarted = false;
      loadingHot = false;
      clearLoadingStages();
    }
    if (value === 'buffering' && sawFirstFrame) {
      state.buffering = true;
      return;
    }
    if (value === 'buffering' && !sawFirstFrame) value = 'loading';
    if (value === state.playback) return;
    state.playback = value;
    state.playing = value === 'playing';
    state.buffering = value === 'buffering' || value === 'loading';
    document.body.dataset.state = value === 'buffering' && !sawFirstFrame ? 'loading' : value;
    if (value !== 'loading') clearLoadingStages();
    const paused = value === 'paused';
    const icon = paused || value === 'ready' ? '#i-play' : '#i-pause';
    $('playPauseIcon').setAttribute('href', icon);
    $('playPause').setAttribute('aria-label', paused || value === 'ready' ? 'Play' : 'Pause');
    if (!state.playing && value !== 'ready') showControls(true);
    else scheduleHide();
  }

  function updateTimeline() {
    const duration = Math.max(0, state.duration);
    const position = Math.max(0, timelinePreview == null ? state.position : timelinePreview);
    const ratio = duration > 0 ? Math.min(1, position / duration) : 0;
    const buffered = duration > 0
      ? Math.min(1, Math.max(0, state.buffered / duration))
      : 0;
    $('timeline').value = Math.round(ratio * 1000);
    $('timeline').style.setProperty('--seek', `${ratio * 100}%`);
    $('timeline').style.setProperty('--buffer', `${Math.max(ratio, buffered) * 100}%`);
    $('timeline').disabled = !duration || state.mode === 'live';
    $('bufferBar').style.width = `${Math.max(ratio, buffered) * 100}%`;
    $('currentTime').textContent = state.mode === 'live' ? 'Live' : formatTime(position);
    $('duration').textContent = state.mode === 'live' ? '' : formatTime(duration);
    $('timeline').setAttribute('aria-valuetext', `${formatTime(position)} of ${formatTime(duration)}`);
  }

  function clockStr(date) {
    let hours = date.getHours();
    const minutes = String(date.getMinutes()).padStart(2, '0');
    const ap = hours >= 12 ? 'PM' : 'AM';
    hours = hours % 12 || 12;
    return `${hours}:${minutes} ${ap}`;
  }

  function updateClock() {
    const now = new Date();
    $('clockNow').textContent = clockStr(now);
    if (state.mode !== 'live' && state.duration > 0) {
      const remain = Math.max(0, state.duration - (timelinePreview == null ? state.position : timelinePreview));
      const ends = new Date(now.getTime() + remain * 1000);
      $('endsAt').textContent = `Ends at ${clockStr(ends)}`;
    } else {
      $('endsAt').textContent = '';
    }
  }

  function updateQualityPill() {
    const pill = $('qualityPill');
    const label = text(state.qualityLabel, 24);
    const hide = !label || /verified|gpu|video\s*card|d3d|nvdec|dxva/i.test(label);
    pill.hidden = hide;
    pill.textContent = hide ? '' : label;
  }

  function titleInfoHasPeople(info) {
    if (!info || typeof info !== 'object') return false;
    if (info.hasPeople) return true;
    if (Array.isArray(info.cast) && info.cast.some((c) => c && text(c.name, 120))) return true;
    if (Array.isArray(info.crew) && info.crew.some((c) => c && text(c.name, 120))) return true;
    return false;
  }

  function updateOptionalControls() {
    document.body.classList.toggle('live', state.mode === 'live');
    $('next').hidden = state.mode === 'live' || !state.hasNext;
    if ($('about')) $('about').hidden = state.mode === 'live' || !titleInfoHasPeople(state.titleInfo);
    $('episodes').hidden = state.mode === 'live' || !state.episodeChoices.length;
    $('quality').hidden = state.mode === 'live' || !state.qualityChoices;
    $('audio').hidden = state.mode === 'live' || (state.audioTracks.length < 2 && !state.otherVersions.length);
    $('captions').hidden = state.mode === 'live';
    $('guide').hidden = false;
    if ($('aspect')) $('aspect').hidden = state.mode !== 'live';
    if ($('chPrev')) $('chPrev').hidden = state.mode !== 'live';
    if ($('chNext')) $('chNext').hidden = state.mode !== 'live';
    $('cast').hidden = state.mode === 'live';
    $('favorite').hidden = state.mode !== 'live';
    $('favorite').classList.toggle('favorite-on', state.favorite);
    $('favorite').setAttribute('aria-label', state.favorite ? 'Remove channel from favorites' : 'Add channel to favorites');
    $('captions').classList.toggle('active', !!state.subtitleRel);
  }

  function render() {
    $('title').textContent = state.title || 'Triboon';
    $('episode').textContent = state.episodeLabel || '';
    $('source').textContent = overlaySourceLine();
    $('loadingTitle').textContent = state.title ? `Opening ${state.title}` : 'Opening video';
    setArtwork(state.backdropUrl);
    $('volume').value = state.muted ? 0 : Math.max(0, Math.min(100, state.volume));
    // 3.5.1: the mute button shows the crossed speaker when muted, same as the web player.
    const muteUse = document.querySelector('#mute use');
    if (muteUse) muteUse.setAttribute('href', state.muted || state.volume === 0 ? '#i-muted' : '#i-volume');
    updateTimeline();
    updateClock();
    updateQualityPill();
    updateOptionalControls();
    renderUpNext();
    renderSkipChapter();
    renderLiveEpg();
    if ($('stats').classList.contains('open')) renderStats();
    if ($('aboutPanel') && $('aboutPanel').classList.contains('open')) {
      if (state.mode === 'live' || !titleInfoHasPeople(state.titleInfo)) closePanels();
      else renderAbout();
    }
  }

  function copySession(data) {
    const session = data.session && typeof data.session === 'object' ? data.session : data;
    const nextToken = finite(session.playbackToken ?? session.token, state.token);
    if (nextToken && state.token && nextToken !== state.token) {
      state.skipSegments = [];
      state.skipUsed = {};
    }
    const nextMode = sessionMode(session, state.mode);
    if (state.token !== nextToken || state.mode !== nextMode) clearPendingSeek();
    state.token = nextToken;
    state.mode = nextMode;
    if (session.kind) state.kind = text(session.kind, 24);
    else if (state.mode === 'live') state.kind = 'direct';
    state.title = text(session.title || state.title, 300);
    state.episodeLabel = text(session.episodeLabel ?? session.episode ?? state.episodeLabel, 180);
    state.source = text(session.source ?? state.source, 260);
    state.sourceQuality = text(session.qualityLabel ?? state.sourceQuality, 80);
    state.transcodeHeight = state.kind === 'transcode' ? finite(session.transcodeHeight, state.transcodeHeight) : 0;
    state.qualityLabel = state.transcodeHeight ? `${state.transcodeHeight}p` : state.sourceQuality;
    state.backdropUrl = session.backdropUrl ?? session.backdrop ?? state.backdropUrl;
    state.duration = Math.max(0, finite(session.duration, state.duration));
    state.position = Math.max(0, finite(session.position ?? session.pos ?? session.start, state.position));
    state.hasNext = bool(session.hasNext, state.hasNext);
    state.qualityChoices = bool(session.qualityChoices ?? session.hasQualityChoices, state.qualityChoices);
    if (Array.isArray(session.subtitleChoices)) state.subtitleChoices = session.subtitleChoices;
    if (Array.isArray(session.episodeChoices)) state.episodeChoices = session.episodeChoices;
    if (state.mode === 'live') {
      state.episodeChoices = [];
      state.hasNext = false;
    }
    if (session.episodeFocusIndex !== undefined) {
      state.episodeFocusIndex = Math.max(0, finite(session.episodeFocusIndex));
    }
    if (session.subtitleRel !== undefined) state.subtitleRel = text(session.subtitleRel, 1000);
    if (session.subtitleLabel !== undefined) state.subtitleLabel = text(session.subtitleLabel, 200);
    if (Array.isArray(session.audioTracks)) state.audioTracks = session.audioTracks;
    if (Array.isArray(session.otherVersions)) state.otherVersions = session.otherVersions;
    if (session.audioId !== undefined) state.audioId = text(session.audioId, 32);
    if (session.upNext !== undefined) {
      state.upNext = session.upNext && typeof session.upNext === 'object' ? session.upNext : null;
    }
    if (Array.isArray(session.skipSegments)) {
      state.skipSegments = session.skipSegments;
    }
    if (session.titleInfo !== undefined) {
      applyTitleInfo(session.titleInfo);
    }
    if (session.liveFavorite !== undefined) state.favorite = !!session.liveFavorite;
    if (Array.isArray(session.liveEpg)) state.liveEpg = session.liveEpg;
    const currentEpisode = state.episodeChoices.findIndex((episode) => episode && episode.current);
    if (currentEpisode >= 0) state.episodeFocusIndex = currentEpisode;
    const snapshotStats = { player: 'libmpv' };
    for (const [target, source] of [
      ['hwdec', 'hwdec'], ['videoCodec', 'videoCodec'], ['audioCodec', 'audioCodec'],
      ['width', 'width'], ['height', 'height'], ['fps', 'fps'],
      ['droppedFrames', 'droppedFrames'], ['bitrate', 'bitrate'],
      ['bufferedSeconds', 'buffered'], ['size', 'sourceSize'],
    ]) {
      if (session[source] !== undefined && session[source] !== '' && session[source] !== null) {
        snapshotStats[target] = session[source];
      }
    }
    if (session.isLive) snapshotStats.delivery = '';
    else if (session.delivery !== undefined) snapshotStats.delivery = text(session.delivery || '', 80);
    if (session.hwdec || finite(session.width) > 0) snapshotStats.hwdecActive = !!session.hwdecActive;
    mergeStats(snapshotStats);
    document.body.classList.toggle('guide-pip', !!session.guide);
  }

  function mergeStats(data) {
    const raw = decode(data.stats ?? data);
    if (!raw || typeof raw !== 'object') return;
    state.stats = { ...state.stats, ...raw };
    const pos = raw.position ?? raw.pos ?? raw.timePos;
    const duration = raw.duration;
    if (Number.isFinite(Number(pos))) state.position = Math.max(0, finite(pos));
    if (Number.isFinite(Number(duration))) state.duration = Math.max(0, finite(duration));
    const cache = raw.buffered ?? raw.bufferedSeconds ?? raw.cacheDuration ?? raw.demuxerCacheDuration;
    if (Number.isFinite(Number(cache))) {
      const seconds = Math.max(0, finite(cache));
      state.buffered = state.duration > 0 ? Math.min(state.duration, state.position + seconds) : seconds;
    }
  }

  function applyTitleInfo(info) {
    if (!info || typeof info !== 'object') {
      state.titleInfo = null;
      return;
    }
    const openFlag = info.open;
    const hasMeta = !!(info.title || (Array.isArray(info.cast) && info.cast.length) || (Array.isArray(info.crew) && info.crew.length));
    if (hasMeta || !state.titleInfo) state.titleInfo = info;
    if (openFlag === true && state.mode !== 'live' && titleInfoHasPeople(state.titleInfo)) openAbout();
    else if (openFlag === false && $('aboutPanel') && $('aboutPanel').classList.contains('open')) closePanels();
  }

  function applyUpdate(kind, data) {
    if (kind === 'subtitle_choices') {
      state.subtitleChoices = Array.isArray(data.choices) ? data.choices : [];
    } else if (kind === 'active_subtitle') {
      state.subtitleRel = text(data.subtitleRel ?? data.rel, 1000);
      state.subtitleLabel = text(data.subtitleLabel ?? data.label, 200);
    } else if (kind === 'duration') {
      state.duration = Math.max(0, finite(data.seconds ?? data.duration, state.duration));
    } else if (kind === 'episode_choices') {
      state.episodeChoices = state.mode === 'live' ? [] : (Array.isArray(data.episodes) ? data.episodes : []);
      state.episodeFocusIndex = Math.max(0, finite(data.focusIndex));
    } else if (kind === 'title_info') {
      applyTitleInfo(data);
    } else if (kind === 'other_versions') {
      state.otherVersions = Array.isArray(data.choices) ? data.choices.slice(0, 3) : [];
    } else if (kind === 'audio_tracks') {
      state.audioTracks = Array.isArray(data.tracks) ? data.tracks : [];
      state.audioId = data.activeId ?? data.id ?? state.audioId;
    } else if (kind === 'up_next') {
      state.upNext = data.hidden ? null : data;
    } else if (kind === 'skip_segments') {
      state.skipSegments = Array.isArray(data.segments) ? data.segments : [];
      state.skipUsed = {};
    } else if (kind === 'live_favorite') {
      state.favorite = !!data.on;
    } else if (kind === 'live_epg') {
      state.liveEpg = Array.isArray(data.programs) ? data.programs : [];
    } else if (kind === 'stats') {
      mergeStats(data);
    }
  }

  function normalizeEvent(raw) {
    let event = decode(raw);
    if (!event || typeof event !== 'object') return null;
    if (event.detail && typeof event.detail === 'object') event = event.detail;
    const payload = decode(event.payload);
    if (payload && typeof payload === 'object' && !Array.isArray(payload)) event = { ...event, ...payload };
    if (event.state && typeof event.state === 'object') event = { ...event, ...event.state };
    return event;
  }

  function applyEvent(raw) {
    const event = normalizeEvent(raw);
    if (!event) return;
    const type = text(event.type || event.event || event.kind || '', 80).toLowerCase().replace(/-/g, '_');
    const data = event.data && typeof event.data === 'object' ? { ...event, ...event.data } : event;
    if (type === 'update') applyUpdate(text(event.kind || data.updateKind, 80), decode(event.value || event.payload || event.data) || {});
    else if (['subtitle_choices', 'active_subtitle', 'duration', 'episode_choices', 'title_info', 'audio_tracks', 'other_versions', 'up_next', 'skip_segments', 'live_favorite', 'live_epg'].includes(type)) applyUpdate(type, data);

    if (['loading', 'session', 'source_replacing', 'state_snapshot', 'ready', 'playing', 'paused', 'buffering', 'progress', 'stats'].includes(type)) copySession(data);
    if (Number.isFinite(Number(data.position ?? data.pos ?? data.timePos))) state.position = Math.max(0, finite(data.position ?? data.pos ?? data.timePos));
    if (Number.isFinite(Number(data.duration))) state.duration = Math.max(0, finite(data.duration));
    if (Number.isFinite(Number(data.volume))) state.volume = Math.max(0, Math.min(100, finite(data.volume)));
    if (data.muted !== undefined) state.muted = !!data.muted;
    if (Array.isArray(data.audioTracks)) state.audioTracks = data.audioTracks;
    if (data.audioId !== undefined) state.audioId = data.audioId;

    switch (type) {
      case 'loading':
      case 'session':
        if (data.hot) loadingHot = true;
        if (state.playback !== 'loading') {
          sawFirstFrame = false;
          loadingStarted = false;
          state.stats = { player: 'libmpv' };
          setPlayback('loading');
        }
        beginLoadingStages(loadingHot);
        break;
      case 'state_snapshot':
        if (data.buffering && !sawFirstFrame) setPlayback('loading');
        else if (data.buffering && sawFirstFrame) setPlayback('buffering');
        else if (data.playing) setPlayback('playing');
        else setPlayback('paused');
        break;
      case 'surface_ready':
        break;
      case 'ready':
        setPlayback(data.playing === false || data.paused ? 'paused' : 'ready');
        announce('Video ready');
        break;
      case 'playing':
        setPlayback('playing');
        announce('Playing');
        break;
      case 'paused':
        setPlayback('paused');
        announce('Paused');
        break;
      case 'buffering':
        setPlayback('buffering');
        $('loadingStage').textContent = 'Buffering...';
        break;
      case 'progress':
        if (data.playing !== false && !data.paused && !data.buffering) setPlayback('playing');
        break;
      case 'stats':
        mergeStats(data);
        break;
      case 'error':
        setPlayback('error');
        $('errorText').textContent = safeMessage(data.message || data.error);
        announce('Playback stopped');
        break;
      case 'closed':
        clearPendingSeek();
        sawFirstFrame = false;
        loadingStarted = false;
        loadingHot = false;
        state.mode = 'vod';
        state.liveEpg = [];
        state.stats = { player: 'libmpv' };
        clearLoadingStages();
        setPlayback('idle');
        break;
      case 'live':
      case 'live_ready':
        state.mode = 'live';
        copySession(data);
        setPlayback('playing');
        break;
      default:
        break;
    }
    render();
  }

  function upNextVisible() {
    return $('upNext').classList.contains('show');
  }

  function renderUpNext() {
    const next = state.upNext;
    const el = $('upNext');
    const play = $('upNextPlay');
    if (!next || next.hidden) {
      el.classList.remove('show', 'counting');
      play.style.setProperty('--un-cd', '0%');
      return;
    }
    const justShown = !el.classList.contains('show');
    el.classList.add('show');
    const seconds = Math.max(0, Math.ceil(finite(next.seconds)));
    const autoplay = !!next.autoplay && next.seconds >= 0;
    el.classList.toggle('counting', autoplay);
    $('upNextSeconds').textContent = autoplay ? String(seconds) : '';
    const total = Math.max(seconds, finite(next.totalSeconds, 10));
    play.style.setProperty('--un-cd', autoplay ? `${Math.max(0, Math.min(100, (1 - seconds / total) * 100))}%` : '0%');
    if (justShown) play.focus({ preventScroll: true });
  }

  function activeSkipSegment() {
    if (state.mode === 'live' || upNextVisible() || !Array.isArray(state.skipSegments) || !state.skipSegments.length) return null;
    const t = finite(state.position);
    for (const seg of state.skipSegments) {
      if (!seg) continue;
      const start = Number(seg.startSec);
      const end = Number(seg.endSec);
      if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
      const key = `${seg.kind || 'intro'}:${Math.round(start)}:${Math.round(end)}`;
      if (state.skipUsed && state.skipUsed[key]) continue;
      if (t >= start && t < end - 1) return { ...seg, startSec: start, endSec: end, key };
    }
    return null;
  }

  function skipChapterVisible() {
    const wrap = $('skipChapWrap');
    return !!(wrap && wrap.classList.contains('show'));
  }

  function renderSkipChapter() {
    const wrap = $('skipChapWrap');
    const btn = $('skipChapBtn');
    if (!btn || !wrap) return;
    const seg = activeSkipSegment();
    if (!seg) { wrap.classList.remove('show'); btn.classList.remove('show'); delete btn.dataset.segKey; return; }
    const label = seg.kind === 'recap' ? 'Skip Recap' : (seg.kind === 'credits' ? 'Skip Credits' : 'Skip Intro');
    if (btn.dataset.segKey !== seg.key) {
      btn.dataset.segKey = seg.key;
      btn.textContent = label;
      btn.setAttribute('aria-label', label);
    }
    const wasShown = wrap.classList.contains('show');
    wrap.classList.add('show');
    btn.classList.add('show');
    if (!wasShown && document.body.classList.contains('controls-hidden')) {
      btn.focus({ preventScroll: true });
    }
  }

  function dismissSkipChapter() {
    const seg = activeSkipSegment();
    if (seg) state.skipUsed[seg.key] = true;
    else if ($('skipChapBtn') && $('skipChapBtn').dataset.segKey) state.skipUsed[$('skipChapBtn').dataset.segKey] = true;
    renderSkipChapter();
  }

  function activateSkipChapter() {
    const seg = activeSkipSegment();
    if (!seg) { dismissSkipChapter(); return; }
    state.skipUsed[seg.key] = true;
    renderSkipChapter();
    if (seg.kind === 'credits' && state.hasNext) { send('next'); return; }
    const target = state.duration > 2 ? Math.min(Math.max(0, state.duration - 2), seg.endSec) : seg.endSec;
    send('seek_absolute', { seconds: target });
  }

  let lastLiveEpgKey = '';
  function renderLiveEpg() {
    const strip = $('liveEpg');
    if (state.mode !== 'live') {
      if (lastLiveEpgKey !== '') {
        lastLiveEpgKey = '';
        strip.replaceChildren();
      }
      return;
    }
    const now = Date.now();
    const programs = (state.liveEpg || []).filter((program) => program && finite(program.stop) > now).slice(0, 4);
    const epgKey = programs.map((program) => {
      const current = finite(program.start) <= now && finite(program.stop) > now;
      return `${current ? 'N' : finite(program.start)}:${text(program.title || 'Programme', 140)}`;
    }).join('|');
    if (epgKey === lastLiveEpgKey) return;
    lastLiveEpgKey = epgKey;
    strip.replaceChildren(...programs.map((program) => {
      const cell = document.createElement('span');
      const current = finite(program.start) <= now && finite(program.stop) > now;
      if (current) cell.className = 'now';
      const when = document.createElement('b');
      when.textContent = current ? 'Now' : new Date(finite(program.start)).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
      cell.append(when, document.createTextNode(text(program.title || 'Programme', 140)));
      return cell;
    }));
  }

  let lastControlsVisible = null;
  function notifyControlsVisible(visible) {
    const next = !!visible;
    if (lastControlsVisible === next) return;
    lastControlsVisible = next;
    send('controls_visible', { visible: next });
  }

  function showControls(forceFocus) {
    document.body.classList.remove('controls-hidden');
    notifyControlsVisible(true);
    scheduleHide();
    if (forceFocus && !isPanelOpen()) {
      setTimeout(() => {
        const active = document.activeElement;
        if (active === $('chPrev') || active === $('chNext')) return;
        $('playPause').focus({ preventScroll: true });
      }, 0);
    }
  }

  function canHideControls() {
    return (state.playing || state.playback === 'ready' || state.playback === 'playing')
      && state.playback !== 'paused'
      && !isPanelOpen();
  }

  function scheduleHide() {
    clearTimeout(hideTimer);
    if (!canHideControls()) return;
    hideTimer = setTimeout(() => {
      if (canHideControls()) {
        document.body.classList.add('controls-hidden');
        notifyControlsVisible(false);
        const active = document.activeElement;
        if (active && active.closest && active.closest('#controls') && active.blur) active.blur();
        if (skipChapterVisible() && $('skipChapBtn')) $('skipChapBtn').focus({ preventScroll: true });
      }
    }, 2400);
  }

  function isPanelOpen() {
    return $('menu').classList.contains('open')
      || $('stats').classList.contains('open')
      || !!($('aboutPanel') && $('aboutPanel').classList.contains('open'));
  }

  function closePanels() {
    const open = isPanelOpen();
    $('menu').classList.remove('open');
    $('menu').setAttribute('aria-hidden', 'true');
    $('stats').classList.remove('open');
    $('stats').setAttribute('aria-hidden', 'true');
    if ($('aboutPanel')) {
      $('aboutPanel').classList.remove('open');
      $('aboutPanel').setAttribute('aria-hidden', 'true');
    }
    if (open) { showControls(false); $('playPause').focus({ preventScroll: true }); }
    return open;
  }

  function menuItem(label, options, activate) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'menu-item';
    button.setAttribute('role', 'menuitem');
    if (options && options.selected) button.classList.add('selected');
    if (options && options.disabled) button.disabled = true;
    const menuArtwork = options && options.art ? safeArtwork(options.art) : '';
    if (menuArtwork) {
      const wrap = document.createElement('span');
      wrap.className = 'episode-art-wrap';
      const image = document.createElement('img');
      image.className = 'episode-art';
      image.alt = '';
      image.src = menuArtwork;
      wrap.appendChild(image);
      if (options && options.watched) {
        const mark = document.createElement('span');
        mark.className = 'episode-watched';
        mark.textContent = '✓';
        wrap.appendChild(mark);
      }
      button.appendChild(wrap);
    }
    const box = document.createElement('span');
    const strong = document.createElement('strong');
    strong.textContent = text(label || 'Option', 220);
    box.appendChild(strong);
    if (options && options.sub) {
      const small = document.createElement('small');
      small.textContent = text(options.sub, 180);
      box.appendChild(small);
    }
    button.appendChild(box);
    button.addEventListener('click', () => { if (!button.disabled) activate(); });
    return button;
  }

  function openMenu(title, kicker, items) {
    closePanels();
    $('menuTitle').textContent = title;
    $('menuKicker').textContent = kicker || 'PLAYER';
    const list = $('menuList');
    list.replaceChildren(...items);
    $('menu').classList.add('open');
    $('menu').setAttribute('aria-hidden', 'false');
    showControls(false);
    requestAnimationFrame(() => {
      const selected = list.querySelector('.selected:not([disabled])');
      const first = list.querySelector('button:not([disabled])');
      if ($('menu').classList.contains('open')) focusPlayerControl(selected || first || $('menuClose'));
    });
  }

  function openSubtitleMenu() {
    const items = [menuItem('Off', { selected: !state.subtitleRel }, () => {
      closePanels(); send('subtitle', { rel: '' });
    })];
    state.subtitleChoices.forEach((choice) => {
      if (!choice || typeof choice !== 'object') return;
      if (choice.action === 'section') {
        // Brief 137 step 5: "From the file" / "Online" headers.
        items.push(menuItem(String(choice.label || ''), { disabled: true }, () => {}));
        return;
      }
      const disabled = choice.action === 'missing';
      // Brief 143: the same words as the TV, phone and browser: "English", "English SDH",
      // "English · best match" (the part after " · " is the quieter detail). No language code.
      const full = String(choice.label || 'Subtitle');
      const cut = full.indexOf(' · ');
      items.push(menuItem(cut > 0 ? full.slice(0, cut) : full, {
        selected: !!choice.rel && choice.rel === state.subtitleRel,
        disabled,
        sub: cut > 0 ? full.slice(cut + 3) : '',
      }, () => {
        closePanels();
        if (choice.action === 'local_all') send('subtitle_show_all');
        else if (choice.action === 'versions') send('subtitle_versions', { lang: choice.lang || '' });
        else send('subtitle', {
          rel: choice.rel || '', url: choice.url || '', lang: choice.lang || '',
          label: choice.label || 'Triboon subtitles', shift: finite(choice.shift),
          size: choice.size || 'M', file: choice.file && typeof choice.file === 'object' ? choice.file : undefined,
        });
      }));
    });
    openMenu('Subtitles', state.subtitleLabel || 'CLOSED CAPTIONS', items);
  }

  function openAudioMenu() {
    const items = state.audioTracks.map((track, index) => menuItem(
      track.label || track.title || track.lang || `Audio ${index + 1}`,
      { selected: String(track.id ?? track.rel ?? index) === String(state.audioId), sub: track.codec || track.channels || '' },
      () => { closePanels(); send('audio', { id: track.id ?? track.rel ?? index }); },
    ));
    // Brief 137 step 6: another release of this title with better sound, switched at the live second.
    state.otherVersions.forEach((v) => {
      if (!v || !v.pickKey || !v.label) return;
      items.push(menuItem(String(v.label), { sub: 'Switch version' }, () => {
        closePanels(); send('other_version', { pickKey: String(v.pickKey) });
      }));
    });
    if (items.length) openMenu('Audio track', 'SOUND', items);
  }

  function openQualityMenu() {
    const values = [
      { value: 'orig', label: 'Original quality', sub: state.sourceQuality || 'Direct play when possible' },
      { value: 1080, label: '1080p', sub: 'Full HD' },
      { value: 720, label: '720p', sub: 'Lower bandwidth' },
      { value: 480, label: '480p', sub: 'Data saver' },
    ];
    const items = values.map((item) => menuItem(item.label, {
      selected: item.value === (state.transcodeHeight || 'orig'),
      sub: item.sub,
    }, () => { closePanels(); send('quality', { quality: item.value }); }));
    openMenu('Video quality', 'PLAYBACK', items);
  }

  function openEpisodeMenu() {
    const items = state.episodeChoices.map((episode, index) => {
      if (episode && episode.about) {
        return menuItem(
          text(episode.name || 'About & cast', 120),
          { art: episode.still, sub: 'Cast & overview' },
          () => openAbout(),
        );
      }
      return menuItem(
        [episode.tag, episode.name].filter(Boolean).join(' - ') || `Episode ${index + 1}`,
        {
          selected: !!episode.current || index === state.episodeFocusIndex,
          disabled: !!episode.upcoming,
          art: episode.still,
          watched: !!episode.watched,
          sub: episode.watched ? '✓ Watched' : (episode.upcoming ? 'Upcoming' : ''),
        },
        () => { closePanels(); send('episode', { index: finite(episode.index, index) }); },
      );
    });
    if (items.length) openMenu('Episodes', 'KEEP WATCHING', items);
  }

  function openCastMenu(devices) {
    const list = Array.isArray(devices) ? devices : [];
    const items = list.map((device) => {
      const name = text(device && device.name, 80) || 'TV';
      const host = text(device && device.host, 64);
      const port = finite(device && device.port, 8009);
      const model = text(device && device.model, 40);
      return menuItem(name, { sub: model || host }, () => {
        closePanels();
        showToast(`Connecting to ${name}…`);
        send('cast_to', { host, port, name });
      });
    });
    if (!items.length) return;
    openMenu('Cast to', 'TVS ON THIS NETWORK', items);
  }

  function renderStats() {
    const stats = state.stats || {};
    const decoder = text(stats.hwdec || stats.hwdecCurrent || stats.hardwareDecoder || '', 100);
    const active = stats.hwdecActive === true || (!!decoder && !/^(no|none|software)$/i.test(decoder));
    const width = finite(stats.width || stats.videoWidth);
    const height = finite(stats.height || stats.videoHeight);
    const delivery = state.mode === 'live' ? '' : text(stats.delivery || '', 80);
    const modeTag = state.mode === 'live'
      ? 'Live TV'
      : (state.kind && !/^direct$/i.test(state.kind)
        ? state.kind.charAt(0).toUpperCase() + state.kind.slice(1)
        : 'Direct play');
    const sizeText = formatBytes(stats.size || stats.fileSize);
    const tagValues = [
      modeTag,
      ...(delivery ? [delivery] : []),
      ...(state.qualityLabel ? [state.qualityLabel] : []),
      ...(sizeText ? [sizeText] : []),
    ];
    const tagsEl = $('statsTags');
    if (tagsEl) {
      tagsEl.replaceChildren(...tagValues.map((val, idx) => {
        const span = document.createElement('span');
        if (idx === 0) span.className = 'on';
        span.textContent = val;
        return span;
      }));
    }
    const rows = [
      ...(delivery ? [['Delivery', delivery]] : []),
      ['Decoder', active ? `GPU - ${decoder || 'hardware'}` : (decoder ? 'CPU fallback' : 'Checking')],
      ['Video', [text(stats.videoCodec || stats.vcodec, 50), width && height ? `${width}x${height}` : ''].filter(Boolean).join(' - ') || 'Unknown'],
      ['Audio', [text(stats.audioCodec || stats.acodec, 50), text(stats.audioChannels || stats.channels, 40)].filter(Boolean).join(' - ') || 'Unknown'],
      ['Frame rate', stats.fps ? `${finite(stats.fps).toFixed(2)} fps` : 'Unknown'],
      ['Dropped frames', String(Math.max(0, finite(stats.droppedFrames || stats.frameDropCount)))],
      ['Bitrate', formatRate(stats.bitrate || stats.videoBitrate) || 'Unknown'],
      ['Buffer ahead', `${Math.max(0, finite(stats.bufferedSeconds || stats.cacheDuration || stats.demuxerCacheDuration)).toFixed(1)} s`],
      ['Source size', formatBytes(stats.size || stats.fileSize) || 'Unknown'],
      ['Player', text(stats.player || 'libmpv', 80)],
    ];
    const list = $('statsList');
    list.replaceChildren(...rows.map(([label, value]) => {
      const row = document.createElement('div');
      const dt = document.createElement('dt'); dt.textContent = label;
      const dd = document.createElement('dd'); dd.textContent = value;
      row.append(dt, dd); return row;
    }));
  }

  let lastAboutKey = '';
  function renderAbout() {
    const panel = $('aboutPanel');
    const info = state.titleInfo;
    if (!panel || !info) return;
    const subline = text(info.subline, 200);
    const aboutTitle = text(info.title || state.title, 200);
    const cast = Array.isArray(info.cast) ? info.cast.slice(0, 40) : [];
    const aboutKey = `${aboutTitle}|${subline}|${text(info.overview, 120)}|${text(info.poster, 160)}|${cast.length}:${cast[0] ? text(cast[0].name, 60) : ''}`;
    if (aboutKey === lastAboutKey) return;
    lastAboutKey = aboutKey;
    $('aboutKicker').textContent = subline ? 'This episode' : 'About';
    $('aboutTitle').textContent = aboutTitle;
    const sub = $('aboutSub');
    sub.textContent = subline;
    sub.hidden = !subline;
    const posterUrl = safeArtwork(info.poster);
    $('aboutPoster').style.backgroundImage = posterUrl ? `url(${JSON.stringify(posterUrl)})` : '';
    $('aboutPoster').hidden = !posterUrl;
    const bits = [
      text(info.year, 16),
      text(info.runtime, 32),
      text(info.cert, 24),
      info.rating ? `★ ${text(info.rating, 16)}` : '',
    ].filter(Boolean);
    $('aboutChips').replaceChildren(...bits.map((b) => {
      const chip = document.createElement('span');
      chip.className = 'about-chip';
      chip.textContent = b;
      return chip;
    }));
    $('aboutPlot').textContent = text(info.overview, 1600);
    const castEl = $('aboutCast');
    castEl.replaceChildren(...cast.map((person) => {
      const card = document.createElement('div');
      card.className = 'about-cast-item';
      const photo = document.createElement('div');
      photo.className = 'about-cast-ph';
      const photoUrl = safeArtwork(person && person.photo);
      if (photoUrl) photo.style.backgroundImage = `url(${JSON.stringify(photoUrl)})`;
      const name = document.createElement('div');
      name.className = 'about-cast-nm';
      name.textContent = text(person && person.name, 120);
      card.append(photo, name);
      const role = text(person && person.character, 120);
      if (role) {
        const ch = document.createElement('div');
        ch.className = 'about-cast-ch';
        ch.textContent = role;
        card.append(ch);
      }
      return card;
    }));
    castEl.hidden = !cast.length;
    castEl.scrollLeft = 0;
  }

  function openAbout() {
    if (state.mode === 'live' || !titleInfoHasPeople(state.titleInfo)) return;
    closePanels();
    renderAbout();
    $('aboutPanel').classList.add('open');
    $('aboutPanel').setAttribute('aria-hidden', 'false');
    showControls(false);
    requestAnimationFrame(() => $('aboutClose').focus({ preventScroll: true }));
  }

  function openStats() {
    closePanels();
    renderStats();
    $('statsList').scrollTop = 0;
    $('stats').classList.add('open');
    $('stats').setAttribute('aria-hidden', 'false');
    showControls(false);
    requestAnimationFrame(() => $('statsClose').focus({ preventScroll: true }));
  }

  function togglePlayback() { send('toggle'); }
  // A queued seek would otherwise dispatch with the replacement episode's token.
  function clearPendingSeek() {
    clearTimeout(pendingSeekTimer);
    pendingSeekTimer = null;
    pendingSeekDelta = 0;
    timelinePreview = null;
  }

  function seekRelative(seconds) {
    if (state.mode === 'live') return;
    pendingSeekDelta += finite(seconds);
    if (pendingSeekTimer) return;
    pendingSeekTimer = setTimeout(() => {
      const delta = pendingSeekDelta;
      pendingSeekDelta = 0;
      pendingSeekTimer = null;
      if (delta) send('seek_relative', { seconds: delta });
    }, 80);
  }

  async function toggleFullscreen() {
    if (document.body.classList.contains('guide-pip')) {
      expandGuidePip();
      return;
    }
    send('fullscreen');
  }

  function requestClose() { closePanels(); send('close'); }

  function expandGuidePip() {
    nativeInvoke('windows_player_close_guide', {}).catch(() => showToast('Could not return to full screen.'));
  }

  function bindControls() {
    $('surface').addEventListener('dblclick', toggleFullscreen);
    $('surface').addEventListener('click', (event) => {
      if (document.body.classList.contains('guide-pip')) { expandGuidePip(); return; }
      if (event.target === $('surface')) showControls(false);
    });
    $('pipExpand').addEventListener('click', (event) => {
      event.stopPropagation();
      expandGuidePip();
    });
    $('playerBack').addEventListener('click', requestClose);
    $('playPause').addEventListener('click', togglePlayback);
    if ($('chPrev')) $('chPrev').addEventListener('click', () => send('live_zap', { direction: -1 }));
    if ($('chNext')) $('chNext').addEventListener('click', () => send('live_zap', { direction: 1 }));
    $('back').addEventListener('click', () => seekRelative(-10));
    $('forward').addEventListener('click', () => seekRelative(30));
    $('next').addEventListener('click', () => send('next'));
    $('captions').addEventListener('click', openSubtitleMenu);
    $('audio').addEventListener('click', openAudioMenu);
    $('quality').addEventListener('click', openQualityMenu);
    $('episodes').addEventListener('click', openEpisodeMenu);
    if ($('about')) $('about').addEventListener('click', openAbout);
    if ($('aboutClose')) $('aboutClose').addEventListener('click', closePanels);
    if ($('aboutPanel')) {
      $('aboutPanel').addEventListener('click', (event) => {
        if (event.target === $('aboutPanel')) closePanels();
      });
    }
    $('details').addEventListener('click', openStats);
    $('guide').addEventListener('click', () => {
      closePanels();
      nativeInvoke('windows_player_open_guide', {}).catch(() => showToast('The TV guide could not be opened.'));
    });
    if ($('multiview')) $('multiview').addEventListener('click', () => {
      closePanels();
      send('live_multiview');
    });
    $('favorite').addEventListener('click', () => send('favorite', { on: !state.favorite }));
    $('cast').addEventListener('click', () => {
      showToast('Looking for TVs…');
      send('cast');
    });
    $('fullscreen').addEventListener('click', toggleFullscreen);
    const ASPECT_MODES = [
      { id: 'fit', label: 'Fit' },
      { id: 'fill', label: 'Fill' },
      { id: '16:9', label: '16:9' },
      { id: '4:3', label: '4:3' },
    ];
    let aspectIdx = (() => {
      try {
        const saved = localStorage.getItem('triboon_win_aspect');
        const idx = ASPECT_MODES.findIndex((m) => m.id === saved);
        return idx >= 0 ? idx : 0;
      } catch { return 0; }
    })();
    function syncAspectButton() {
      const cur = ASPECT_MODES[aspectIdx] || ASPECT_MODES[0];
      const btn = $('aspect');
      if (!btn) return;
      btn.removeAttribute('title');
      btn.setAttribute('aria-label', `Aspect ratio: ${cur.label}`);
      btn.classList.toggle('active', cur.id !== 'fit');
    }
    syncAspectButton();
    function cycleAspect() {
      if (state.mode !== 'live') return; // the Z key: movies always keep their own shape
      aspectIdx = (aspectIdx + 1) % ASPECT_MODES.length;
      const cur = ASPECT_MODES[aspectIdx];
      try { localStorage.setItem('triboon_win_aspect', cur.id); } catch {}
      syncAspectButton();
      send('aspect', { mode: cur.id });
      showToast(`Aspect: ${cur.label}`);
    }
    if ($('aspect')) $('aspect').addEventListener('click', cycleAspect);
    window.__triboonCycleAspect = cycleAspect;
    $('upNextPlay').addEventListener('click', () => send('next'));
    $('upNextDismiss').addEventListener('click', () => send('up_next_dismiss'));
    if ($('skipChapBtn')) $('skipChapBtn').addEventListener('click', activateSkipChapter);
    if ($('skipChapDismiss')) $('skipChapDismiss').addEventListener('click', dismissSkipChapter);
    $('retry').addEventListener('click', () => {
      sawFirstFrame = false;
      loadingStarted = false;
      loadingHot = false;
      setPlayback('loading');
      beginLoadingStages(false);
      send('retry');
    });
    $('errorClose').addEventListener('click', requestClose);
    $('menuClose').addEventListener('click', closePanels);
    $('statsClose').addEventListener('click', closePanels);

    $('timeline').addEventListener('input', (event) => {
      timelinePreview = state.duration * (finite(event.target.value) / 1000);
      updateTimeline(); showControls(false);
    });
    $('timeline').addEventListener('change', () => {
      if (timelinePreview != null) send('seek_absolute', { seconds: timelinePreview });
      timelinePreview = null;
    });

    $('volume').addEventListener('input', (event) => {
      const value = Math.max(0, Math.min(100, finite(event.target.value)));
      state.volume = value; state.muted = value === 0;
      if (value > 0) lastVolume = value;
      send('volume', { volume: value });
    });
    $('mute').addEventListener('click', () => {
      const nextMuted = !state.muted;
      if (!nextMuted && state.volume === 0) {
        const volume = Math.max(1, lastVolume || 100);
        state.volume = volume;
        state.muted = false;
        render();
        send('volume', { volume });
        send('mute', { muted: false });
        return;
      }
      state.muted = nextMuted;
      render();
      send('mute', { muted: nextMuted });
    });
  }

  function visibleFocusables(root) {
    return [...(root || document).querySelectorAll('button:not([hidden]):not([disabled]),input:not([hidden]):not([disabled])')]
      .filter((el) => el.offsetParent !== null);
  }

  function focusPlayerControl(control) {
    control.focus({ preventScroll: true });
    if (control.closest('#menuList')) control.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  function moveFocus(direction) {
    // Technical details has only one button. Scroll the data while Close keeps focus.
    if ($('stats').classList.contains('open')) {
      const list = $('statsList');
      const end = Math.max(0, list.scrollHeight - list.clientHeight);
      const step = Math.ceil(list.clientHeight * 0.75);
      list.scrollTop = Math.max(0, Math.min(end, list.scrollTop + direction * step));
      return;
    }
    const root = $('menu').classList.contains('open') ? $('menu') : $('controls');
    const focusables = visibleFocusables(root);
    if (!focusables.length) return;
    let index = focusables.indexOf(document.activeElement);
    if (index < 0) index = direction > 0 ? -1 : 0;
    focusPlayerControl(focusables[(index + direction + focusables.length) % focusables.length]);
  }

  function handleBack(exitFullscreenFirst = false) {
    if (upNextVisible()) { $('upNextDismiss').click(); return; }
    if (skipChapterVisible()) { dismissSkipChapter(); return; }
    if (closePanels()) return;
    if (exitFullscreenFirst && currentWindow && typeof currentWindow.isFullscreen === 'function') {
      Promise.resolve(currentWindow.isFullscreen()).then((isFs) => {
        if (isFs) toggleFullscreen();
        else requestClose();
      }).catch(() => requestClose());
      return;
    }
    requestClose();
  }

  function handleUpNextKey(event) {
    if (!upNextVisible()) return false;
    if (event.key === 'ArrowLeft') { event.preventDefault(); $('upNextPlay').focus({ preventScroll: true }); return true; }
    if (event.key === 'ArrowRight') { event.preventDefault(); $('upNextDismiss').focus({ preventScroll: true }); return true; }
    if ((event.key === 'Enter' || event.key === ' ') && !event.repeat) {
      event.preventDefault();
      (document.activeElement === $('upNextDismiss') ? $('upNextDismiss') : $('upNextPlay')).click();
      return true;
    }
    return false;
  }

  function handleSkipChapterKey(event, controlsWereHidden) {
    if (!skipChapterVisible()) return false;
    const skipFocused = document.activeElement === $('skipChapBtn') || document.activeElement === $('skipChapDismiss');
    if (!controlsWereHidden && !skipFocused) return false;
    if (event.key === 'ArrowLeft') { event.preventDefault(); $('skipChapBtn').focus({ preventScroll: true }); return true; }
    if (event.key === 'ArrowRight') { event.preventDefault(); $('skipChapDismiss').focus({ preventScroll: true }); return true; }
    if ((event.key === 'Enter' || event.key === ' ') && !event.repeat) {
      event.preventDefault();
      (document.activeElement === $('skipChapDismiss') ? $('skipChapDismiss') : $('skipChapBtn')).click();
      return true;
    }
    return false;
  }

  function handleKey(event) {
    const tag = document.activeElement && document.activeElement.tagName;
    const rangeFocused = tag === 'INPUT' && document.activeElement.type === 'range';
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (['Shift', 'Control', 'Alt', 'Meta'].includes(event.key)) return;
    const key = String(event.key || '').toLowerCase();
    if (state.mode === 'live' && /^[0-9]$/.test(event.key) && !isPanelOpen() && !upNextVisible()) {
      event.preventDefault();
      send('live_digit', { digit: Number(event.key) });
      return;
    }
    if (key === 'z') {
      event.preventDefault();
      if (typeof window.__triboonCycleAspect === 'function') window.__triboonCycleAspect();
      return;
    }
    const controlsWereHidden = document.body.classList.contains('controls-hidden');
    if (state.mode === 'live' && controlsWereHidden && !isPanelOpen() && !upNextVisible()
      && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
      event.preventDefault();
      if (event.key === 'ArrowLeft') $('guide').click();
      else send('live_prev');
      return;
    }
    showControls(false);

    if (event.key === 'Escape' || event.key === 'Backspace' || event.key === 'BrowserBack') {
      event.preventDefault(); handleBack(event.key === 'Escape'); return;
    }
    if (handleUpNextKey(event)) return;
    if (handleSkipChapterKey(event, controlsWereHidden)) return;
    if ($('aboutPanel') && $('aboutPanel').classList.contains('open')) {
      const castEl = $('aboutCast');
      if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight') && castEl && castEl.scrollWidth > castEl.clientWidth) {
        event.preventDefault();
        const step = Math.max(220, Math.round(castEl.clientWidth * 0.65));
        castEl.scrollLeft += event.key === 'ArrowRight' ? step : -step;
      } else if (event.key === 'ArrowUp' || event.key.toLowerCase() === 'a') {
        event.preventDefault();
        closePanels();
      }
      return;
    }
    if (isPanelOpen()) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowRight') { event.preventDefault(); moveFocus(1); }
      else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') { event.preventDefault(); moveFocus(-1); }
      return;
    }
    // Keep native Left/Right adjustments but let the D-pad leave seek and volume.
    if (rangeFocused && event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    const activeControl = document.activeElement && document.activeElement.closest
      ? document.activeElement.closest('#controls') : null;
    if (!controlsWereHidden && activeControl && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
      event.preventDefault();
      moveFocus(event.key === 'ArrowRight' ? 1 : -1);
      return;
    }
    if (event.key === ' ' || key === 'k' || key === 'mediaplaypause') { event.preventDefault(); togglePlayback(); }
    else if (event.key === 'ArrowLeft' || key === 'j' || key === 'mediarewind') { event.preventDefault(); seekRelative(-10); }
    else if (event.key === 'ArrowRight' || key === 'l' || key === 'mediafastforward') { event.preventDefault(); seekRelative(30); }
    else if (event.key === 'ArrowUp') { event.preventDefault(); moveFocus(-1); }
    else if (event.key === 'ArrowDown') { event.preventDefault(); moveFocus(1); }
    else if (event.key === 'Enter' && (document.activeElement === document.body || document.activeElement === $('surface'))) { event.preventDefault(); togglePlayback(); }
    else if (key === 'f') { event.preventDefault(); toggleFullscreen(); }
    else if (key === 'm') { event.preventDefault(); $('mute').click(); }
    else if (key === 'c') { event.preventDefault(); openSubtitleMenu(); }
    else if (key === 'i') { event.preventDefault(); openStats(); }
    else if (key === 'a' && state.mode !== 'live' && titleInfoHasPeople(state.titleInfo)) { event.preventDefault(); openAbout(); }
    else if (key === 'n' && state.hasNext) { event.preventDefault(); send('next'); }
    else if (key === 'g') { event.preventDefault(); $('guide').click(); }
    else if (state.mode === 'live' && (event.key === 'PageDown' || event.key === '[' || key === 'mediaprevioustrack')) {
      event.preventDefault(); send('live_zap', { direction: -1 });
    }
    else if (state.mode === 'live' && (event.key === 'PageUp' || event.key === ']' || key === 'medianexttrack')) {
      event.preventDefault(); send('live_zap', { direction: 1 });
    }
  }

  function setupMediaKeys() {
    if (!('mediaSession' in navigator)) return;
    const handlers = {
      play: () => send('play'),
      pause: () => send('pause'),
      seekbackward: (details) => seekRelative(-(details.seekOffset || 10)),
      seekforward: (details) => seekRelative(details.seekOffset || 30),
      seekto: (details) => send('seek_absolute', { seconds: Math.max(0, finite(details.seekTime)) }),
      previoustrack: () => { if (state.mode === 'live') send('live_zap', { direction: -1 }); },
      nexttrack: () => { if (state.mode === 'live') send('live_zap', { direction: 1 }); else if (state.hasNext) send('next'); },
      stop: requestClose,
    };
    Object.entries(handlers).forEach(([name, handler]) => {
      try { navigator.mediaSession.setActionHandler(name, handler); } catch {}
    });
  }

  function setupGamepad() {
    const pressed = new Map();
    function edge(index, button) {
      const key = `${index}:${button}`;
      const pad = navigator.getGamepads && navigator.getGamepads()[index];
      const down = !!(pad && pad.buttons[button] && pad.buttons[button].pressed);
      const previous = pressed.get(key) || false;
      pressed.set(key, down);
      return down && !previous;
    }
    let pollTimer = null;
    const pollPads = () => {
      if (document.visibilityState !== 'visible' || state.playback === 'idle') return;
      const pads = navigator.getGamepads ? [...navigator.getGamepads()].filter(Boolean) : [];
      if (!pads.length) return;
      pads.forEach((pad) => {
        const i = pad.index;
        let hit = false;
        if (edge(i, 0)) {
          hit = true;
          const active = document.activeElement;
          if (active && /^(BUTTON|INPUT)$/.test(active.tagName) && active.click) active.click();
          else togglePlayback();
        }
        if (edge(i, 1)) { hit = true; handleBack(); }
        if (edge(i, 4)) { hit = true; seekRelative(-10); }
        if (edge(i, 5)) { hit = true; seekRelative(30); }
        if (edge(i, 9)) { hit = true; togglePlayback(); }
        if (edge(i, 12)) { hit = true; moveFocus(-1); }
        if (edge(i, 13)) { hit = true; moveFocus(1); }
        if (edge(i, 14)) { hit = true; moveFocus(-1); }
        if (edge(i, 15)) { hit = true; moveFocus(1); }
        if (hit) showControls(false);
      });
    };
    const syncPadPolling = () => {
      const pads = navigator.getGamepads ? [...navigator.getGamepads()].filter(Boolean) : [];
      if (pads.length && !pollTimer) pollTimer = setInterval(pollPads, 90);
      else if (!pads.length && pollTimer) { clearInterval(pollTimer); pollTimer = null; pressed.clear(); }
    };
    window.addEventListener('gamepadconnected', syncPadPolling);
    window.addEventListener('gamepaddisconnected', syncPadPolling);
    syncPadPolling();
  }

  async function setupNative() {
    const tauri = window.__TAURI__ || {};
    invoke = tauri.core && tauri.core.invoke;
    if (!invoke && window.__TAURI_INTERNALS__) invoke = window.__TAURI_INTERNALS__.invoke;
    try {
      if (tauri.window && tauri.window.getCurrentWindow) currentWindow = tauri.window.getCurrentWindow();
      else if (tauri.webviewWindow && tauri.webviewWindow.getCurrentWebviewWindow) currentWindow = tauri.webviewWindow.getCurrentWebviewWindow();
    } catch {}

    // Tell the player about the saved Live TV picture size, so the first channel opens the way the
    // button says. This needs `invoke`, so it cannot run any earlier.
    let savedAspect = '';
    try { savedAspect = localStorage.getItem('triboon_win_aspect') || ''; } catch {}
    if (savedAspect && savedAspect !== 'fit') {
      nativeInvoke('windows_player_control', { action: 'aspect', payload: { mode: savedAspect, playbackToken: 0 } }).catch(() => {});
    }

    const listen = tauri.event && tauri.event.listen;
    if (typeof listen === 'function') {
      try { await listen('triboon-player-state', (event) => applyEvent(event.payload)); } catch {}
    }
    await send('request_state');
  }

  Object.defineProperty(window, '__triboonShowToast', {
    configurable: false,
    enumerable: false,
    writable: false,
    value: showToast,
  });

  Object.defineProperty(window, '__triboonCastDevices', {
    configurable: false,
    enumerable: false,
    writable: false,
    value: openCastMenu,
  });

  Object.defineProperty(window, '__triboonWindowsPlayerEvent', {
    configurable: false,
    enumerable: false,
    writable: false,
    value: applyEvent,
  });

  bindControls();
  document.addEventListener('keydown', handleKey);
  setInterval(updateClock, 15000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') updateClock();
  });
  let lastMouseX = -1;
  let lastMouseY = -1;
  document.addEventListener('mousemove', (event) => {
    // Progress ticks and WebView2 jitter must not keep chrome up. While the
    // bar is visible, only clicks/keys reset the hide timer. After it hides,
    // a real mouse move brings it back.
    if (!document.body.classList.contains('controls-hidden')) return;
    const x = event.clientX;
    const y = event.clientY;
    if (Math.abs(x - lastMouseX) < 24 && Math.abs(y - lastMouseY) < 24) return;
    lastMouseX = x;
    lastMouseY = y;
    showControls(false);
  }, { passive: true });
  document.addEventListener('pointerdown', () => showControls(false), { passive: true });
  setupMediaKeys();
  setupGamepad();
  setPlayback('loading');
  render();
  setupNative();
})();
