'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

function loadAppleBridge({ origin = 'https://triboon.example', bootstrap = {} } = {}) {
  const posted = [];
  const callbacks = [];
  const windowObj = {
    __TRIBOON_APPLE_BOOTSTRAP__: bootstrap,
    webkit: {
      messageHandlers: {
        triboonBridge: {
          postMessage(msg) { posted.push(msg); },
        },
      },
    },
    __tvNativeVideoReady: (...a) => callbacks.push(['ready', ...a]),
    __tvNativeVideoPlaying: (...a) => callbacks.push(['playing', ...a]),
    __tvNativeVideoProgress: (...a) => callbacks.push(['progress', ...a]),
    __tvNativeVideoEnded: (...a) => callbacks.push(['ended', ...a]),
    __tvNativeVideoClosed: (...a) => callbacks.push(['closed', ...a]),
    __tvNativeVideoError: (...a) => callbacks.push(['error', ...a]),
    __tvNativeLiveReady: (...a) => callbacks.push(['live_ready', ...a]),
    __tvNativeLiveClosed: (...a) => callbacks.push(['live_closed', ...a]),
    __tvNativeLiveError: (...a) => callbacks.push(['live_error', ...a]),
    __tvNativeSubtitleSelect: (...a) => callbacks.push(['subtitle_select', ...a]),
    __tvNativeVideoAudio: (...a) => callbacks.push(['audio_select', ...a]),
    __tvNativeOtherVersion: (...a) => callbacks.push(['other_version', ...a]),
    __tvNativeEpisodeSelect: (...a) => callbacks.push(['episode_select', ...a]),
    __tvNativeVideoNext: (...a) => callbacks.push(['next_episode', ...a]),
    __upNextPlayNative: () => callbacks.push(['up_next_play']),
    __upNextDismissNative: () => callbacks.push(['up_next_dismiss']),
  };
  const ctx = vm.createContext({
    window: windowObj,
    location: { origin },
    URL,
    Object,
    Array,
    Number,
    String,
    JSON,
    TypeError,
    Error,
    Math,
  });
  vm.runInContext(read('clients/apple/Sources/iOS/Resources/bridge.js'), ctx, { filename: 'apple-bridge.js' });
  return { bridge: windowObj.TriboonTV, windowObj, posted, callbacks };
}

test('iOS Next keeps the player presented while replacing the request and retiring old controls', () => {
  const shell = read('clients/apple/Sources/iOS/TriboonIOSApp.swift');
  const player = read('clients/apple/Sources/iOS/ApplePlayerView.swift');
  const { windowObj, callbacks, posted } = loadAppleBridge();
  windowObj.__triboonApplePlayerEvent({ type: 'next_episode', position: 46, duration: 2016, playbackToken: 8 });
  assert.deepEqual(callbacks, [['next_episode', 46, 2016, 8]]);
  assert.equal(posted.length, 0, 'Next must not also issue a close control');

  // An item-bound cover writes nil through the binding when the old episode disappears.
  assert.doesNotMatch(shell, /fullScreenCover\(item:\s*\$session\.activePlayback/);
  assert.match(shell, /fullScreenCover\(isPresented: playerPresented, onDismiss:[\s\S]*?session\.hasUnclosedPlayback[\s\S]*?session\.closeActivePlayback\(ended: false, notifyWeb: true\)/);
  assert.match(shell, /get: \{ session\.activePlayback != nil \}/);
  assert.match(shell, /!session\.isPiPActive,\s*session\.activePlayback\?\.id == presentedID/);
  assert.match(shell, /struct IOSPlaybackSurface: View[\s\S]*?@ObservedObject var session:[\s\S]*?if let request = session\.activePlayback[\s\S]*?ApplePlayerView\(session: session, request: request\)/);
  assert.match(player, /onChange\(of: request\.id\)[\s\S]*?activeSheet = nil[\s\S]*?embeddedAudioTracks = \[\][\s\S]*?embeddedSubTracks = \[\]/);
  assert.match(player, /await \(aud, sub\)\s+guard session\.activePlayback\?\.id == request\.id else \{ return \}/);
});

test('iOS Next uses the actual successor, even across seasons and beyond the menu limit', () => {
  const { bridge, posted } = loadAppleBridge();
  const row = (tag, index, current = false) => ({ tag, index, current });
  const choices = (episodes) => {
    bridge.updateEpisodeChoices(JSON.stringify({ episodes }));
    return posted.at(-1).payload;
  };
  const last = row('S01E02', 1, true);
  const finale = [row('S01E01', 0), last];
  assert.equal(choices(finale).hasNext, false);
  assert.equal(choices([...finale, row('S01E02', 2)]).hasNext, false, 'another encode is not a successor');
  assert.equal(choices([...finale, row('S02E01', 2)]).hasNext, true);
  assert.equal(choices([...finale, { ...row('S02E01', 2), upcoming: true }]).hasNext, false);
  assert.equal(choices([]).hasNext, undefined, 'a pending episode lookup is not proof of a finale');
  const large = choices(Array.from({ length: 81 }, (_, i) => row('S01E' + (i + 1), i, i === 79)));
  assert.equal(large.episodes.length, 80);
  assert.equal(large.hasNext, true);
  bridge.playVideo({ url: '/api/stream/2', hasNext: true, episodeChoices: finale, playbackToken: 9 });
  assert.equal(posted.at(-1).payload.hasNext, false);
  bridge.nativeNextRefused('No next episode', '9');
  assert.equal(posted.at(-1).command, 'player_toast', 'a late refusal must keep the current video open');
  assert.equal(posted.at(-1).payload.playbackToken, 9);
  assert.ok(!posted.some(m => m.command === 'control' && m.payload.action === 'close'));
});

test('tvOS checkpoints only the rendered request and refreshes the final position after Stop', () => {
  const state = read('clients/apple/Sources/tvOS/TVAppState.swift');
  const player = read('clients/apple/Sources/tvOS/TVPlayerView.swift');
  const app = read('clients/apple/Sources/tvOS/TriboonTVApp.swift');
  const save = state.slice(state.indexOf('private func canSavePosition'), state.indexOf('func stopPlayback('));
  assert.match(save, /!request\.isLive, pos\.isFinite, pos >= 5/);
  assert.match(save, /playback\.currentRequest\?\.id == request\.id,\s*playback\.hasStartedRendering/);
  assert.match(save, /playback\.hasSeeked \|\| pos > max\(request\.startSeconds, request\.startOffset\)/);
  assert.match(save, /!playback\.hasReachedEnd[\s\S]*abs\(pos - lastCheckpointPosition\) >= 0\.5[\s\S]*refresh: false/);
  const stop = state.slice(state.indexOf('func stopPlayback('), state.indexOf('private func drainPlayedSeconds'));
  assert.match(stop, /let shouldSave = saveProgress && !alreadyFinished[\s\S]*?canSavePosition[\s\S]*?playback\.stop\(notify: false\)[\s\S]*?if shouldSave[\s\S]*?refresh: true/);
  assert.match(state, /watchRevision == watchReadRevision[\s\S]*?applyWatchRows\(rows\)/);
  assert.match(state, /revision == watchReadRevision, !Task\.isCancelled[\s\S]*?applyWatchRows\(rows\)/);
  assert.match(state, /await saveTask\.value[\s\S]*?self\.profileEpoch == epoch[\s\S]*?await self\.refreshWatchRows\(\)/);
  assert.match(player, /!playback\.isBuffering && appState\.activePlayback\?\.id == request\.id\s*\{\s*appState\.checkpointPlayback\(\)/);
  assert.match(player, /showOSD && !showLoader \{\s*appState\.checkpointPlayback\(\)\s*hideOSD\(\)/);
  assert.match(app, /oldPhase == \.active && newPhase != \.active \{\s*appState\.checkpointPlayback\(\)/);
  assert.match(app, /!appState\.isLivePiP && !appState\.isPlayerFullScreen && appState\.activePlayback != nil/);
});

test('tvOS Up Next follows the media clock and waits for AVPlayer to finish', () => {
  const state = read('clients/apple/Sources/tvOS/TVAppState.swift');
  const preview = state.slice(state.indexOf('private func updateSkipAndUpNext('), state.indexOf('// MARK: - Presence & Activity Heartbeats'));
  assert.match(preview, /let remaining = dur - pos[\s\S]*?remaining <= 25[\s\S]*?Int\(remaining\.rounded\(\.up\)\)[\s\S]*?: nil/);
  assert.match(preview, /upNextCountdown = preview/);
  assert.doesNotMatch(preview, /playNextEpisodeNow|start\w*Countdown\(|Task\.sleep/);
  const callbacks = state.slice(state.indexOf('playback.onEnded = {'), state.indexOf('playback.onError = {'));
  assert.match(callbacks, /watched: true[\s\S]*?!self\.upNextDismissed[\s\S]*?self\.upNextCountdown != nil[\s\S]*?self\.playNextEpisodeNow\(\)[\s\S]*?self\.startPostPlaybackCountdown\(seconds: 8\)/);
  const fallback = state.slice(state.indexOf('private func startPostPlaybackCountdown('), state.indexOf('private func skipSegmentKey('));
  assert.match(fallback, /guard playback\.hasReachedEnd[\s\S]*?self\.activePlayback\?\.id == requestID[\s\S]*?guard self\.playback\.hasReachedEnd else[\s\S]*?return[\s\S]*?self\.playNextEpisodeNow\(\)/);
});

test('tvOS Up Next displays the seek bar clock without waiting for a progress report', () => {
  const view = read('clients/apple/Sources/tvOS/TVPlayerView.swift');
  const clock = view.slice(view.indexOf('private var displayedUpNextCountdown:'), view.indexOf('private var showLoader:'));
  assert.match(clock, /guard let countdown = appState\.upNextCountdown else \{ return nil \}/);
  assert.match(clock, /if playback\.hasReachedEnd \{ return countdown \}/);
  assert.match(clock, /playback\.totalDurationSeconds\.rounded\(\) - playback\.currentSeconds\.rounded\(\)/);
  assert.match(clock, /remaining\.isFinite[\s\S]*?remaining <= 25 else \{ return nil \}/);
  assert.doesNotMatch(clock, /seekBarDurationSeconds|Task\.sleep|Timer|saveWatchProgress/);
  assert.match(view, /let countdown = displayedUpNextCountdown,[\s\S]*?tvUpNextCard\(/);
  assert.match(view, /else if displayedUpNextCountdown != nil \{\s*appState\.dismissUpNext\(\)/);
});

test('tvOS local Next uses the selected library file and retains the player across replacements', () => {
  const state = read('clients/apple/Sources/tvOS/TVAppState.swift');
  const client = read('clients/apple/Packages/TriboonCore/Sources/TriboonCore/TriboonAPIClient.swift');
  const detail = read('clients/apple/Sources/tvOS/TVDetailView.swift');
  const view = read('clients/apple/Sources/tvOS/TVPlayerView.swift');
  const local = state.slice(state.indexOf('func playLocalItem('), state.indexOf('private func beginActiveVODPlayback('));
  assert.match(detail, /localEpisodesBySeason\.values\.flatMap[\s\S]*?playLocalItem\([\s\S]*?episodes: episodes/);
  assert.match(local, /api\.playLocal[\s\S]*?self\.activePlayback\?\.id == replacing[\s\S]*?stopPlayback\(keepingPlayerOpen: true\)/);
  assert.match(local, /beginActiveVODPlayback\([\s\S]*?api\.localEpisodeForPlayback[\s\S]*?api\.fetchShowEpisodes[\s\S]*?self\.activePlayback\?\.id == req\.id[\s\S]*?setLocalQueue/);
  assert.match(client, /func localEpisodeForPlayback[\s\S]*?URLQueryItem\(name: "_pf"[\s\S]*?row\.resumeKey\(libId: libId\) == item\.resumeKey\(libId: libId\)/);
  assert.match(state, /if let queue = ctx\.localQueue[\s\S]*?request\.watchMeta\?\.libId[\s\S]*?await playLocalItem\([\s\S]*?episodes: queue\.items, replacing: requestID\s*\)\s*return/);
  assert.match(state, /func episodeResumeRow[\s\S]*?watchRow\(forKey: key\), row\.isResumable else \{ return nil \}/);
  const change = state.slice(state.indexOf('func playEpisodeFromPlayer('), state.indexOf('func playNextEpisodeNow('));
  assert.match(change, /episodeResumeRow\(forKey: item\.resumeKey\(libId: libId\)\)[\s\S]*?await playLocalItem/);
  assert.match(change, /episodeResumeRow\(forKey: "tmdb:tv:[\s\S]*?await playCatalogEpisode/);
  assert.strictEqual((change.match(/resumeAt: resume\?\.position \?\? 0,\s*startFraction: resume\?\.resumeFraction \?\? 0/g) || []).length, 2);
  assert.match(view, /playEpisodeFromPlayer\(ep, requestID: request\.id\)/);
  assert.match(view, /tvUpNextCard\(season: nextEp\.seasonNumber \?\? seasonNum/);
});

test('Apple client: project.yml versions and Info.plist preservation stay aligned with package.json', () => {
  const pkg = JSON.parse(read('package.json'));
  const yml = read('clients/apple/project.yml');
  const marketing = /MARKETING_VERSION:\s*"([^"]+)"/.exec(yml);
  assert.strictEqual(marketing && marketing[1], pkg.version, 'Apple MARKETING_VERSION matches package.json');
  assert.match(yml, /PRODUCT_BUNDLE_IDENTIFIER:\s*app\.triboon\.ios/);
  assert.match(yml, /PRODUCT_BUNDLE_IDENTIFIER:\s*app\.triboon\.appletv/);
  assert.match(yml, /GENERATE_INFOPLIST_FILE:\s*NO/);
  assert.match(yml, /INFOPLIST_FILE:\s*Sources\/iOS\/Resources\/Info\.plist/);
  assert.match(yml, /INFOPLIST_FILE:\s*Sources\/tvOS\/Resources\/Info\.plist/);
  assert.match(yml, /CODE_SIGN_ENTITLEMENTS:\s*Sources\/tvOS\/Resources\/TriboonTV\.entitlements/);
  assert.match(yml, /CODE_SIGN_ENTITLEMENTS:\s*Sources\/tvOS\/TopShelf\/TriboonTopShelf\.entitlements/);
  assert.match(yml, /-\s*"Resources\/TriboonTV\.entitlements"/, 'TriboonTV.entitlements must be excluded from bundle resources');
  assert.match(yml, /-\s*"TriboonTopShelf\.entitlements"/, 'TriboonTopShelf.entitlements must be excluded from bundle resources');
  for (const entRel of [
    'clients/apple/Sources/tvOS/Resources/TriboonTV.entitlements',
    'clients/apple/Sources/tvOS/TopShelf/TriboonTopShelf.entitlements',
  ]) {
    const ent = read(entRel);
    assert.match(ent, /<key>com\.apple\.security\.application-groups<\/key>[\s\S]*?<string>group\.app\.triboon\.appletv<\/string>/, `${entRel} must declare group.app.triboon.appletv`);
  }
  assert.doesNotMatch(yml, /^\s+info:\s*$/m, 'XcodeGen info: block must not overwrite hand-authored Info.plist');
  assert.doesNotMatch(yml, /^\s+resources:\s*$/m, 'XcodeGen target must not use unknown resources: key');
  const iosPlist = read('clients/apple/Sources/iOS/Resources/Info.plist');
  assert.match(iosPlist, /<key>UILaunchScreen<\/key>[\s\S]*?<key>UIColorName<\/key>\s*<string>LaunchBackground<\/string>/);
  assert.ok(fs.existsSync(path.join(root, 'clients/apple/Sources/iOS/Resources/Assets.xcassets/LaunchBackground.colorset/Contents.json')));
  // Any other NSAllows key makes the system ignore NSAllowsArbitraryLoads, and http servers outside the home stop working.
  assert.deepEqual(iosPlist.match(/<key>NSAllows\w+<\/key>\s*<\w+\/>/g).map((k) => k.replace(/\s+/g, '')), ['<key>NSAllowsArbitraryLoads</key><true/>']);
  assert.match(iosPlist, /<key>ITSAppUsesNonExemptEncryption<\/key>\s*<false\/>/);
  const tvPlist = read('clients/apple/Sources/tvOS/Resources/Info.plist');
  assert.deepEqual(tvPlist.match(/<key>NSAllows\w+<\/key>\s*<\w+\/>/g).map((k) => k.replace(/\s+/g, '')), ['<key>NSAllowsArbitraryLoads</key><true/>']);
  assert.match(tvPlist, /<key>ITSAppUsesNonExemptEncryption<\/key>\s*<false\/>/);
  assert.match(yml, /ASSETCATALOG_COMPILER_APPICON_NAME:\s*App Icon & Top Shelf Image/);
  const iosIcon = fs.readFileSync(path.join(root, 'clients/apple/Sources/iOS/Resources/Assets.xcassets/AppIcon.appiconset/icon-1024.png'));
  assert.strictEqual(iosIcon.readUInt32BE(16), 1024);
  assert.strictEqual(iosIcon.readUInt32BE(20), 1024);
  assert.strictEqual(iosIcon[25], 2, 'iOS 1024x1024 App Store icon must be opaque 24-bit RGB (no alpha channel)');
  assert.ok(fs.existsSync(path.join(root, 'clients/apple/Sources/tvOS/Resources/Assets.xcassets/App Icon & Top Shelf Image.brandassets/Contents.json')));
  assert.ok(fs.existsSync(path.join(root, 'clients/apple/TESTFLIGHT_SETUP.md')));
  assert.match(read('.github/workflows/apple.yml'), /upload_testflight:/);
  assert.ok(fs.existsSync(path.join(root, 'clients/apple/Packages/TriboonCore/Package.swift')));
  assert.ok(fs.existsSync(path.join(root, 'clients/apple/Sources/iOS/TriboonIOSApp.swift')));
  assert.ok(fs.existsSync(path.join(root, 'clients/apple/Sources/tvOS/TriboonTVApp.swift')));
  assert.ok(fs.existsSync(path.join(root, 'clients/apple/Sources/tvOS/TVProfilePickerView.swift')));
  assert.match(read('clients/apple/Sources/tvOS/TVAppState.swift'), /needsProfilePick/);
  assert.match(read('clients/apple/Sources/tvOS/TVAppState.swift'), /skipProfilePicker/);
  assert.match(read('clients/apple/Sources/tvOS/TVHomeView.swift'), /setSkipProfilePicker/);
  assert.match(read('clients/apple/Sources/tvOS/TVHomeView.swift'), /loadFallbackLocalShelves/);
  assert.match(read('clients/apple/Sources/tvOS/TVHomeView.swift'), /Nothing on Home yet/);
  assert.ok(fs.existsSync(path.join(root, 'clients/apple/Sources/iOS/Resources/Assets.xcassets/TriboonWordmark.imageset/triboon-wordmark.png')));
  assert.ok(fs.existsSync(path.join(root, 'clients/apple/Sources/tvOS/Resources/Assets.xcassets/TriboonWordmark.imageset/triboon-wordmark.png')));
  assert.match(read('clients/apple/Sources/iOS/ConnectView.swift'), /Image\("TriboonWordmark"\)/);
  assert.match(read('clients/apple/Sources/tvOS/TVConnectView.swift'), /Image\("TriboonWordmark"\)/);
  assert.match(read('clients/apple/Sources/tvOS/TVLoginView.swift'), /Image\("TriboonWordmark"\)/);
  assert.match(read('clients/apple/Sources/tvOS/TVLoginView.swift'), /TVQRCodeView/);
  assert.match(read('clients/apple/Sources/tvOS/TVLoginView.swift'), /\/\?approve=/);
});

test('Apple client: bridge.js enforces same-origin VOD URLs, sanitizes Live TV, and routes native events', () => {
  const { bridge, windowObj, posted, callbacks } = loadAppleBridge({
    origin: 'https://triboon.example',
    bootstrap: {
      chromeVersion: 4,
      appVersion: { versionName: '3.5.12', versionCode: 457, tablet: false, platform: 'ios' },
    },
  });

  assert.strictEqual(bridge.__triboonAppleBridge, true);
  assert.strictEqual(bridge.nativeChromeVersion(), 4);
  const caps = JSON.parse(bridge.nativePlaybackCaps());
  assert.strictEqual(caps.native, true);
  assert.strictEqual(caps.player, 'avplayer');
  assert.strictEqual(caps.hls, true);
  assert.strictEqual(caps.airplay, true);

  const ver = JSON.parse(bridge.appVersion());
  assert.strictEqual(ver.platform, 'ios');
  assert.strictEqual(ver.versionName, '3.5.12');

  // Same-origin VOD succeeds and normalizes relative path
  bridge.playVideo(JSON.stringify({ url: '/api/hls/m1/index.m3u8?t=tok', title: 'Movie', playbackToken: 7 }));
  assert.strictEqual(posted.length, 1);
  assert.strictEqual(posted[0].command, 'play_vod');
  assert.strictEqual(posted[0].payload.url, 'https://triboon.example/api/hls/m1/index.m3u8?t=tok');

  // Foreign-origin VOD is rejected
  assert.throws(() => bridge.playVideo(JSON.stringify({ url: 'https://evil.example/a.mp4' })), /Video URL is invalid/);

  // Live TV accepts HLS fallback and strips javascript: URLs
  bridge.playLive(JSON.stringify({
    title: 'News',
    url: 'https://cdn.example/live.m3u8',
    fallbacks: [
      { url: 'javascript:alert(1)', mime: 'text/plain' },
      { url: '/api/iptv/hls/1/index.m3u8?t=tok', mime: 'application/vnd.apple.mpegurl' },
    ],
  }));
  assert.strictEqual(posted[1].command, 'play_live');
  assert.strictEqual(posted[1].payload.fallbacks.length, 1);
  assert.strictEqual(posted[1].payload.fallbacks[0].url, 'https://triboon.example/api/iptv/hls/1/index.m3u8?t=tok');

  // Native events route cleanly and redact URLs in error messages
  windowObj.__triboonApplePlayerEvent({ type: 'progress', position: 42, duration: 1200, playbackToken: 7 });
  windowObj.__triboonApplePlayerEvent({ type: 'error', message: 'failed https://triboon.example/api/hls/m1?t=secret', position: 42, duration: 1200, playbackToken: 7 });
  windowObj.__triboonApplePlayerEvent({ type: 'live_closed' });
  assert.deepStrictEqual(callbacks[0], ['progress', 42, 1200, 7]);
  assert.strictEqual(callbacks[1][0], 'error');
  assert.doesNotMatch(callbacks[1][1], /secret/);
  assert.match(callbacks[1][1], /\[url\]/);
  assert.deepStrictEqual(callbacks[2], ['live_closed']);

  // Subtitles, Audio, Versions, Episodes & Up Next bridge calls sanitize URLs and round-trip events
  bridge.updateSubtitleChoices(JSON.stringify({
    choices: [
      { rel: 'os:en:1', label: 'English', url: '/api/subs/1.vtt?t=ok', shift: 0.5 },
      { rel: 'os:bad:2', label: 'Foreign', url: 'https://evil.example/bad.vtt' },
    ],
  }));
  const subPost = posted[posted.length - 1];
  assert.strictEqual(subPost.command, 'subtitle_choices');
  assert.strictEqual(subPost.payload.choices[0].url, 'https://triboon.example/api/subs/1.vtt?t=ok');
  assert.strictEqual(subPost.payload.choices[1].url, undefined, 'Foreign subtitle URL must be stripped');

  bridge.upNext(JSON.stringify({ title: 'Episode 2', sub: 'S01E02', seconds: 8, autoplay: true }));
  assert.strictEqual(posted[posted.length - 1].command, 'up_next');
  bridge.upNextHide();
  assert.strictEqual(posted[posted.length - 1].command, 'up_next_hide');

  windowObj.__triboonApplePlayerEvent({ type: 'subtitle_select', rel: 'os:en:1', position: 42, duration: 1200, playbackToken: 7 });
  windowObj.__triboonApplePlayerEvent({ type: 'audio_select', index: 1, position: 42, duration: 1200, playbackToken: 7 });
  windowObj.__triboonApplePlayerEvent({ type: 'episode_select', index: 2, position: 42, duration: 1200, playbackToken: 7 });
  windowObj.__triboonApplePlayerEvent({ type: 'next_episode', position: 42, duration: 1200, playbackToken: 7 });
  windowObj.__triboonApplePlayerEvent({ type: 'up_next_play' });
  assert.deepStrictEqual(callbacks[3], ['subtitle_select', 'os:en:1', 42, 1200, 7]);
  assert.deepStrictEqual(callbacks[4], ['audio_select', 1, 42, 1200, 7]);
  assert.deepStrictEqual(callbacks[5], ['episode_select', 2, 42, 1200, 7]);
  assert.deepStrictEqual(callbacks[6], ['next_episode', 42, 1200, 7]);
  assert.deepStrictEqual(callbacks[7], ['up_next_play']);
});

test('Apple client: web/index.html wires AVPlayer HLS handoff, hides APK/EXE downloads, and guards Jellyfin redirect', () => {
  const html = read('web/index.html');
  assert.match(html, /window\.TriboonTV && window\.TriboonTV\.__triboonAppleBridge === true/);
  assert.match(html, /function appleHlsVodUrl\(/);
  assert.match(html, /appleAvPlayer && p\.hlsUrl\) nativeUrl = appleHlsVodUrl\(p, seekStart\)/);
  assert.match(html, /function appleHlsVodUrl\([\s\S]*?&vcopy=1/);
  assert.match(html, /isAppleAppShell\(\)\s*\?\s*`\$\{app\.tablet \? 'iPad' : 'iOS'\} app/);
  assert.match(html, /caps\.source === 'avplayer'/);
  assert.match(html, /kind === 'android' && \(plat === 'ios' \|\| plat === 'tvos' \|\| TriboonTV\.__triboonAppleBridge === true\)/);
  assert.match(html, /if \(id === 'avplayer'\) return 'AVPlayer'/);
  assert.match(html, /addLiveFallback\(it\._hlsUrl, 'application\/vnd\.apple\.mpegurl'\)/);
  assert.match(html, /function isAppleAppShell\(\)/);
  assert.match(html, /updates through TestFlight or the App Store/);
  assert.match(html, /body:not\(\.tv\) #browse \.filterBar\{display:flex;flex-wrap:nowrap/);

  // Apple tvOS native Display settings (Cover size S/M/L + Text size DynamicTypeSize)
  const tvState = read('clients/apple/Sources/tvOS/TVAppState.swift');
  const tvHome = read('clients/apple/Sources/tvOS/TVHomeView.swift');
  const tvTheme = read('clients/apple/Sources/tvOS/TVTheme.swift');
  const tvApp = read('clients/apple/Sources/tvOS/TriboonTVApp.swift');
  assert.match(tvState, /var posterWidth: CGFloat/);
  assert.match(tvState, /var dynamicTypeSize: DynamicTypeSize/);
  assert.match(tvState, /func setCoverSize\(_ size: String\)/);
  assert.match(tvState, /func setTextSize\(_ size: String\)/);
  assert.match(tvHome, /Text\("Display"\)/);
  assert.match(tvHome, /appState\.setCoverSize\(code\)/);
  assert.match(tvHome, /appState\.setTextSize\(code\)/);
  assert.match(tvTheme, /var posterWidth: CGFloat = 240/);
  assert.match(tvApp, /\.dynamicTypeSize\(appState\.dynamicTypeSize\)/);
});

test('tvOS keeps Watchlist and Movies & TV Shows layouts local to the TV with optional focused artwork', () => {
  const home = read('clients/apple/Sources/tvOS/TVHomeView.swift');
  const browse = read('clients/apple/Sources/tvOS/TVBrowsePosters.swift');
  const watchlist = home.slice(home.indexOf('private struct TVWatchlistTab:'), home.indexOf('private struct TVCatalogGridTab:'));
  const catalog = home.slice(home.indexOf('private struct TVCatalogGridTab:'), home.indexOf('private struct TVSingleLibraryTab:'));
  // Private stored preferences make the synthesized memberwise initializer private,
  // so the parent view cannot construct the Watchlist or catalog tab.
  for (const tab of [watchlist, catalog]) {
    assert.match(tab, /^    var browse = TVBrowsePreferences\(\)/m);
  }
  assert.match(home, /private var displayPane[\s\S]*TVBrowseSettings\(\)/);
  assert.match(browse, /@AppStorage\("triboon\.tv\.watchlistLayout"\) var watchlist: TVBrowseLayout = \.grid/);
  assert.match(browse, /@AppStorage\("triboon\.tv\.catalogLayout"\) var catalog: TVBrowseLayout = \.grid/);
  assert.match(browse, /@AppStorage\("triboon\.tv\.browseBackdrop"\) var showBackdrop = false/);
  assert.match(browse, /layoutChoice\("Movies & TV Shows", selection: browse\.\$catalog\)/);
  assert.match(watchlist, /TVBrowsePosters\(.+items: items, layout: browse\.watchlist,/);
  assert.match(watchlist, /rows = await verify\(candidates\)[\s\S]*items = selection\.apply\(to: rows\)/);
  assert.match(catalog, /TVBrowsePosters\(.+items: deduped, layout: browse\.catalog,[\s\S]*loadNextPage: loadNextPage/);
  const library = home.slice(home.indexOf('private struct TVSingleLibraryTab:'), home.indexOf('private struct TVLiveTab:'));
  assert.match(library, /if browse\.catalog == \.grid[\s\S]*TVBrowseGrid\([\s\S]*LazyVGrid[\s\S]*LazyHStack/);
  assert.match(library, /browse\.showBackdrop[\s\S]*TVBrowseArtwork/);
  assert.match(library, /TVDetailView\(appState: appState, localLibId: library\.id, localItem: item\)/);
  assert.match(browse, /if layout == \.grid[\s\S]*LazyVGrid[\s\S]*preview\(current\)[\s\S]*LazyHStack/);
  assert.match(browse, /if showBackdrop, let url = current\?\.backdropURL[\s\S]*TVBrowseArtwork\(url: url\)/);
  assert.match(browse, /\.task\(id: url\)[\s\S]*!Task\.isCancelled[\s\S]*settledURL = url/);
  assert.match(browse, /onFocus: \{ lastFocusedItemId = entry\.id \}/);
  assert.match(browse, /\.prefersDefaultFocus\(lastFocusedItemId == entry\.id/);
  assert.match(browse, /nearEnd\.contains\(entry\.id\) \{ loadNextPage\?\(\)/);
});

test('tvOS sizes poster columns to the content viewport and fetches grid images only in view', () => {
  const browse = read('clients/apple/Sources/tvOS/TVBrowsePosters.swift');
  const theme = read('clients/apple/Sources/tvOS/TVTheme.swift');
  const image = theme.slice(theme.indexOf('private struct TVGridPosterImage:'), theme.indexOf('struct TVPosterCard:'));
  assert.match(browse, /TVBrowseGrid\(viewport: viewport\.size\.width, preferredWidth: appState\.posterWidth, scale: displayScale\)/);
  assert.match(browse, /GridItem\(\.fixed\(width\), spacing: Self\.gap\), count: count/);
  assert.match(browse, /LazyVGrid\(columns: grid\.columns[\s\S]*posters\(grid: grid\)/);
  assert.match(browse, /LazyHStack\(spacing: 22\) \{\s*posters\(\)/);
  assert.match(browse, /grid\?\.columns\.count \?\? 6/);
  assert.match(browse, /gridPixelSize: grid\?\.maxPixelSize/);
  assert.match(browse, /posterWidth: grid\?\.posterWidth \?\? appState\.posterWidth/);
  // Rail expansion changes the fitted cell width, but must retain the same URL and decode cache key.
  assert.match(browse, /let target = preferredWidth \* [^\n]*density/);
  assert.match(browse, /let pixels = ceil\(target \* density \* 1\.035\)/);
  assert.match(browse, /maxPixelSize = min\(750, ceil\(pixels \* 1\.5\)\)/);
  assert.match(browse, /sourceSize = pixels <= 342 \? "w342" : "w500"/);
  assert.match(theme, /if let gridPixelSize \{\s*TVGridPosterImage\(/);
  assert.match(image, /if visible \{\s*TVCachedAsyncImage\(/);
  assert.match(image, /onGeometryChange\(for: Bool\.self\)[\s\S]*bounds\(of: \.scrollView\)[\s\S]*viewport\.intersects/);
});

test('Apple client audit regressions: API payload parity, AVPlayer fail-to-end, WebView dismantle, debounce, and task cancellation', () => {
  const apiClient = read('clients/apple/Packages/TriboonCore/Sources/TriboonCore/TriboonAPIClient.swift');
  const models = read('clients/apple/Packages/TriboonCore/Sources/TriboonCore/TriboonModels.swift');
  const coord = read('clients/apple/Packages/TriboonCore/Sources/TriboonCore/PlaybackCoordinator.swift');
  const tvState = read('clients/apple/Sources/tvOS/TVAppState.swift');
  const tvHome = read('clients/apple/Sources/tvOS/TVHomeView.swift');
  const tvLogin = read('clients/apple/Sources/tvOS/TVLoginView.swift');
  const webView = read('clients/apple/Sources/iOS/TriboonWebView.swift');

  // 1) /api/play uses q + mediaType + ep + client: appletv; /api/libraries accepts top-level array; /api/iptv/channels uses lean=1; URLComponents query encoding
  assert.match(apiClient, /"q":\s*title/);
  assert.match(apiClient, /"mediaType":\s*type/);
  assert.match(apiClient, /"client":\s*"appletv"/);
  assert.match(apiClient, /body\["ep"\]\s*=\s*episode/);
  assert.match(apiClient, /struct LocalLibraryPayload:\s*Decodable/);
  assert.match(apiClient, /URLQueryItem\(name:\s*"lean",\s*value:\s*"1"\)/);
  assert.match(apiClient, /URLQueryItem\(name:\s*"query",\s*value:\s*query\)/);

  // 2) Audiobook keys excluded from video Continue Watching
  assert.match(models, /key\.lowercased\(\)\.hasPrefix\("audiobook:"\)/);

  // 3) AVPlayer observes mid-stream AVPlayerItemFailedToPlayToEndTime and removes observer on stop/deinit
  assert.match(coord, /\.AVPlayerItemFailedToPlayToEndTime/);
  assert.match(coord, /private func handleCandidateFailure\(/);
  assert.match(coord, /itemDur \+ activeStartOffset/);

  // 4) tvOS periodic progress save does NOT storm refreshHome() every 10s, and live zap cancels prior task
  assert.match(tvState, /saveWatchProgress\([\s\S]*?refresh:\s*false\s*\)/);
  assert.match(tvState, /private var liveZapTask:\s*Task<Void,\s*Never>\?/);
  assert.match(tvState, /liveZapTask\?\.cancel\(\)/);

  // 5) tvOS Home resolves /api/ posters against serverOrigin, debounces search, and Login cancels QuickConnect polling
  assert.match(tvHome, /if p\.hasPrefix\("\/api\/"\)/);
  assert.match(tvHome, /searchTask\?\.cancel\(\)/);
  assert.match(tvLogin, /private func cancelQuickConnect\(\)/);

  // 6) iOS WKWebView removes script message handler in dismantleUIView and gates Dolby Vision on HDR display
  assert.match(webView, /static func dismantleUIView\(_ uiView: WKWebView/);
  assert.match(webView, /removeScriptMessageHandler\(forName:\s*"triboonBridge"\)/);
  assert.match(webView, /potentialEDRHeadroom > 1\.0/);
});

test('Apple audit Round 2: Keychain token storage, tvOS profile PIN + x-triboon-profile + _pf, sidecar WebVTT subs, and iOS PiP onDisappear guard', () => {
  const keychain = read('clients/apple/Packages/TriboonCore/Sources/TriboonCore/TriboonKeychain.swift');
  const apiClient = read('clients/apple/Packages/TriboonCore/Sources/TriboonCore/TriboonAPIClient.swift');
  const coord = read('clients/apple/Packages/TriboonCore/Sources/TriboonCore/PlaybackCoordinator.swift');
  const iosPlayer = read('clients/apple/Sources/iOS/ApplePlayerView.swift');
  const tvState = read('clients/apple/Sources/tvOS/TVAppState.swift');
  const tvPicker = read('clients/apple/Sources/tvOS/TVProfilePickerView.swift');

  assert.match(keychain, /public static let defaultService/);
  assert.match(keychain, /kSecClassGenericPassword/);
  assert.match(tvState, /TriboonKeychain\.load\(forKey:\s*Self\.tokenKey\)/);
  assert.match(tvState, /TriboonKeychain\.save\(token,\s*forKey:\s*Self\.tokenKey\)/);
  assert.match(apiClient, /func verifyProfilePin\(profileId:\s*String,\s*pin:\s*String\)/);
  assert.match(apiClient, /forHTTPHeaderField:\s*"x-triboon-profile"/);
  assert.match(apiClient, /URLQueryItem\(name:\s*"_pf"/);
  assert.match(tvPicker, /SecureField\("PIN"/);
  assert.match(coord, /func loadSidecarSubtitles\(\s*from url:\s*URL/);
  assert.match(coord, /private nonisolated static func parseWebVTT\(/);
  assert.match(iosPlayer, /pictureInPictureControllerWillStartPictureInPicture/);
  assert.match(iosPlayer, /if !isPiPActive && session\.activePlayback\?\.id == request\.id/);
});

test('Apple tvOS Quiet Graphite 3.5 parity: collapsible left rail, live clock, quiet posters, rich detail, 2-column Live TV & Settings', () => {
  const tvHome = read('clients/apple/Sources/tvOS/TVHomeView.swift');
  const tvDetail = read('clients/apple/Sources/tvOS/TVDetailView.swift');
  const tvTheme = read('clients/apple/Sources/tvOS/TVTheme.swift');
  const tvState = read('clients/apple/Sources/tvOS/TVAppState.swift');
  const apiClient = read('clients/apple/Packages/TriboonCore/Sources/TriboonCore/TriboonAPIClient.swift');

  // Collapsible left icon rail replaces top TabView + live clock top-right
  assert.doesNotMatch(tvHome, /\bTabView\s*\{/, 'tvOS must use Android TV style collapsible left rail instead of overflowing TabView');
  assert.match(tvHome, /private var leftRail:\s*some View/);
  assert.match(tvHome, /TVTopClockView\(\)/);
  assert.match(tvHome, /TVWatchlistTab/);
  assert.match(tvHome, /Text\("Categories"\)/);
  assert.match(tvHome, /TVQuietSegmentButtonStyle/);
  assert.match(tvHome, /Text\("Size on this device"\)/);

  // Quiet poster cards with focused-only captions, white focus ring, and rating pill
  assert.match(tvTheme, /struct TVTopClockView:\s*View/);
  assert.match(tvTheme, /struct TVQuietCardButtonStyle:\s*ButtonStyle/);
  assert.match(tvTheme, /struct TVLandscapeCard:\s*View/);
  assert.match(tvTheme, /var quietCaption:\s*Bool = true/);

  // Title Detail: right-side cinematic backdrop, logo art, cast, related titles, watchlist/watched actions
  assert.match(tvDetail, /shown\.logoURL\(/);
  assert.match(tvDetail, /shown\.topCast/);
  assert.match(tvDetail, /Text\("More like this"\)/);
  assert.match(tvDetail, /appState\.toggleWatchlist\(for:\s*shown\)/);
  assert.match(tvDetail, /appState\.toggleWatched\(for:\s*shown\)/);

  // Core API & state wiring for Watchlist, IPTV favorites, and IPTV guide
  assert.match(apiClient, /func fetchWatchlist\(/);
  assert.match(apiClient, /func toggleWatchlist\(/);
  assert.match(apiClient, /func toggleIPTVFavorite\(/);
  assert.match(apiClient, /func fetchIPTVGuide\(/);
  assert.match(apiClient, /include_image_language=en,null/);
  assert.match(tvState, /func rebuildIPTVCategories\(/);
  assert.match(tvState, /func loadIPTVGuide\(/);
  assert.match(tvState, /sessionTask = Task \{/);

  // Video loading screen, full player controls, 1080p/4K + Sources, multi-season Seasons-first, Discover/Calendar/Voice Search/Profiles & Users
  const tvPlayer = read('clients/apple/Sources/tvOS/TVPlayerView.swift');
  const iosPlayer = read('clients/apple/Sources/iOS/ApplePlayerView.swift');
  const tvPicker = read('clients/apple/Sources/tvOS/TVProfilePickerView.swift');
  assert.match(tvPlayer, /struct TVPlayerLoadingOverlay:\s*View/);
  assert.match(tvPlayer, /vodSeekBar/);
  assert.match(tvPlayer, /func playerTimeContrast\(\)[^}]*foregroundStyle\(Color\.white\)[^}]*background[^}]*Color\.black\.opacity\(/);
  for (const label of ['Text("Ends at ', 'Text(formatTime(cur))', 'Text(playback.totalDurationSeconds > 1 ? formatTime(dur)']) {
    const start = tvPlayer.indexOf(label);
    assert.ok(start >= 0, 'missing tvOS time label ' + label);
    assert.match(tvPlayer.slice(start).split(/\n\s*(?:Text\(|Spacer\(|})/, 1)[0], /\.playerTimeContrast\(\)/,
      'time labels need local contrast over bright video');
  }
  assert.match(tvPlayer, /subtitlePickerSheet/);
  assert.match(tvPlayer, /audioPickerSheet/);
  assert.match(tvPlayer, /struct TVLivePiPOverlay:\s*View/);
  assert.match(tvState, /func enterLivePiP\(/);
  assert.match(tvState, /var displayResolutionLabel:\s*String/);
  assert.match(iosPlayer, /struct IOSPlayerLoadingOverlay:\s*View/);
  assert.match(tvDetail, /struct TVSeasonPosterCard:\s*View/);
  assert.match(tvDetail, /sourcesPickerSheet/);
  assert.match(tvDetail, /Button\("1080p"\)/);
  assert.match(tvDetail, /Button\("4K"\)/);
  assert.match(tvHome, /TVDiscoverTab/);
  assert.match(tvHome, /TVCalendarTab/);
  assert.match(tvHome, /TVSingleLibraryTab/);
  assert.match(tvHome, /\.searchable\(text: \$query/);
  assert.doesNotMatch(tvHome, /\.searchSuggestions/, 'Cover-first tvOS search omits redundant text suggestion bar');
  assert.match(tvHome, /TVKidsTab/);
  assert.match(tvHome, /case menu/);
  assert.match(tvHome, /case users/);
  assert.match(tvState, /func moveMenuItem\(/);
  assert.match(tvState, /func toggleMenuHidden\(/);
  assert.match(apiClient, /func fetchProfilePrefs\(/);
  assert.match(apiClient, /func saveProfilePrefs\(/);
  assert.match(tvPicker, /TVAddProfileSheet/);
});

test('Apple audit Round 3: parental PIN fail-closed, per-profile admin/_pf maturity scoping, ephemeral API session, leak & perf hardening', () => {
  const serverURL = read('clients/apple/Packages/TriboonCore/Sources/TriboonCore/ServerURL.swift');
  const apiClient = read('clients/apple/Packages/TriboonCore/Sources/TriboonCore/TriboonAPIClient.swift');
  const coord = read('clients/apple/Packages/TriboonCore/Sources/TriboonCore/PlaybackCoordinator.swift');
  const models = read('clients/apple/Packages/TriboonCore/Sources/TriboonCore/TriboonModels.swift');
  const tvApp = read('clients/apple/Sources/tvOS/TriboonTVApp.swift');
  const tvState = read('clients/apple/Sources/tvOS/TVAppState.swift');
  const tvPicker = read('clients/apple/Sources/tvOS/TVProfilePickerView.swift');
  const tvHome = read('clients/apple/Sources/tvOS/TVHomeView.swift');
  const tvPlayer = read('clients/apple/Sources/tvOS/TVPlayerView.swift');
  const tvTheme = read('clients/apple/Sources/tvOS/TVTheme.swift');
  const webView = read('clients/apple/Sources/iOS/TriboonWebView.swift');
  const iosApp = read('clients/apple/Sources/iOS/TriboonIOSApp.swift');
  const iosPlayer = read('clients/apple/Sources/iOS/ApplePlayerView.swift');

  // 1) Ephemeral no-disk-cache + no-redirect API session & strict path-segment + same-origin validation
  assert.match(serverURL, /func validatedPathSegment\(/);
  assert.match(serverURL, /func redactURLs\(/);
  assert.match(apiClient, /URLSessionConfiguration\.ephemeral/);
  assert.match(apiClient, /class NoRedirectSessionDelegate/);
  assert.match(apiClient, /appendProfileParam\("\/api\/users"\)/);
  assert.match(apiClient, /appendProfileParam\("\/api\/invites"\)/);
  assert.match(apiClient, /appendProfileParam\("\/api\/tmdb\/\\\(clean\)"\)/);
  assert.match(apiClient, /URLQueryItem\(name:\s*"profileId",\s*value:\s*profileId\)/);
  assert.match(apiClient, /func fetchTMDBSummary\(/);
  assert.match(models, /let twoFactorRequired:\s*Bool\?/);

  // 2) Fail-closed PIN lock, no Add Profile on lock screen, strict per-profile admin & profile-scoped cleanup
  assert.match(tvApp, /!appState\.isSessionReady/);
  assert.match(tvState, /func openProfilePicker\(/);
  assert.match(tvState, /var canAccessAdminSettings:\s*Bool/);
  assert.match(tvState, /var canManageProfiles:\s*Bool/);
  assert.match(tvState, /var canDismissProfilePicker:\s*Bool/);
  assert.match(tvState, /private func resetProfileScopedState\(/);
  assert.doesNotMatch(tvPicker, /"__add_profile__"/, 'Lock screen must not expose + Add Profile');
  assert.match(tvPicker, /if appState\.canDismissProfilePicker/);
  assert.match(tvHome, /if appState\.canAccessAdminSettings/);
  assert.match(tvHome, /if appState\.canManageProfiles/);
  assert.match(tvHome, /appState\.openProfilePicker\(\)/);

  // 3) iOS WKWebView weak handler, main-frame check, subframe origin restriction, website data wipe, PiP teardown
  assert.match(webView, /class WeakScriptMessageHandler/);
  assert.match(webView, /message\.frameInfo\.isMainFrame/);
  assert.match(webView, /url\.absoluteString == "about:blank"/);
  assert.match(webView, /uiView\.stopLoading\(\)/);
  assert.match(iosApp, /WKWebsiteDataStore\.default\(\)\.removeData/);
  assert.match(iosApp, /class TriboonIOSAppDelegate/);
  assert.match(iosApp, /func enterPlayerLandscapeIfPhone\(/);
  assert.match(iosApp, /func exitPlayerLandscapeIfPhone\(/);
  assert.match(iosPlayer, /static func dismantleUIView\(/);
  assert.match(iosPlayer, /private var isRestoringFromPiP = false/);
  assert.match(iosPlayer, /\.persistentSystemOverlays\(\.hidden\)/);
  assert.match(iosPlayer, /subtitleSheetContent/);
  assert.match(iosPlayer, /episodesSheetContent/);
  assert.match(iosPlayer, /upNextCard\(/);
  assert.match(iosPlayer, /IOSAirPlayButton/);

  // 4) Memory leak & performance hardening: async mediaSelectionGroup, URLCache/TVImageCache, lazy IPTV, bounded TTL EPG, refreshWatchRows
  assert.match(coord, /loadMediaSelectionGroup\(for:/);
  assert.doesNotMatch(coord, /mediaSelectionGroup\(forMediaCharacteristic:/, 'Deprecated synchronous mediaSelectionGroup must not be called');
  assert.match(coord, /asset\.cancelLoading\(\)/);
  assert.match(coord, /deactivateAudioSession\(\)/);
  assert.match(tvPlayer, /static func dismantleUIView\(_ uiView: PlayerLayerUIView/);
  assert.match(tvTheme, /final class TVImageCache/);
  assert.match(tvTheme, /struct TVCachedAsyncImage/);
  assert.match(tvState, /func refreshWatchRows\(/);
  assert.match(tvState, /func ensureIPTVChannelsLoaded\(/);
  assert.match(tvState, /private var iptvGuideFetchedAt:\s*\[Int:\s*Date\]/);
  assert.match(tvState, /private var iptvGuideInFlight:\s*Set<Int>/);

  // 5) Tier 1 parity: server vcopy=1 HLS (no 720p downscale), stall watchdog, HLS remount seek, subtitle shift sign & size, hiddenGroups, Live EPG OSD, tight tvOS left rail
  const serverIndex = read('server/index.js');
  const bridgeJs = read('clients/apple/Sources/iOS/Resources/bridge.js');
  assert.match(serverIndex, /const appleCopyVod =/);
  assert.match(serverIndex, /const vcopyQ = appleCopyVod \? '&vcopy=1' : '';/);
  assert.match(serverIndex, /safeStereo:\s*forceAudioSafe/);
  assert.match(coord, /func rewriteHLSStartURL\(/);
  assert.match(coord, /func adjustedSubtitleTime\(/);
  assert.match(coord, /mediaSeconds - shiftSeconds/);
  assert.match(coord, /private func armWatchdog\(/);
  assert.match(bridgeJs, /fileSubtitlesSide:\s*true/);
  assert.match(bridgeJs, /postNative\('live_epg'/);
  assert.match(tvHome, /\.ignoresSafeArea\(edges: \.horizontal\)/);
  assert.match(tvState, /fetchIPTVChannelsWithMeta\(/);
  assert.match(tvState, /iptvHiddenGroups/);
  assert.match(tvPlayer, /liveOSDEpgStrip/);

  // 6) Tier 2 parity: tvOS Wyzie/embedded subs + alass auto-sync + offset + S/M/L, /api/tracks audio switching, /api/advance failover & versions, /api/prepare warming, Episodes/Up Next, Resume/Start Over/Mark Season Watched, /api/activity & /api/presence & playedSeconds
  const tvDetail = read('clients/apple/Sources/tvOS/TVDetailView.swift');
  assert.match(apiClient, /\/api\/prepare/);
  assert.match(apiClient, /\/api\/advance\/\\\(safeId\)/);
  assert.match(apiClient, /\/api\/tracks\/\\\(safeId\)/);
  assert.match(apiClient, /\/api\/ossubs\/\\\(safeId\)/);
  assert.match(apiClient, /\/api\/watch\/bulk/);
  assert.match(apiClient, /\/api\/activity/);
  assert.match(apiClient, /\/api\/presence/);
  assert.match(apiClient, /playedSeconds/);
  assert.match(coord, /func switchHLSAudioTrack\(/);
  assert.match(coord, /x-triboon-subsync/);
  assert.match(tvState, /func runBackgroundAlassSync\(/);
  assert.match(tvState, /func tryAutoAdvanceOnError\(/);
  assert.match(tvState, /func switchActiveVersion\(/);
  assert.match(tvState, /func markSeasonWatched\(/);
  assert.match(tvState, /func startPresenceLoop\(/);
  assert.match(tvState, /func startActivityLoop\(/);
  assert.match(tvDetail, /func schedulePrepare\(/);
  assert.match(tvDetail, /Start over/);
  assert.match(tvDetail, /Mark Season Watched/);
  assert.match(tvPlayer, /tvUpNextCard/);
  assert.match(tvPlayer, /episodesDrawerSheet/);
  assert.match(tvPlayer, /versionsDrawerSheet/);
  assert.match(tvPlayer, /Fix Sync/);

  // 7) Tier 3 parity: iOS native background audio (MPNowPlayingInfoCenter/MPRemoteCommandCenter), Live TV Channels sheet + PiP Guide, Voice Search (SFSpeechRecognizer), and accurate iPhone/iPad/tvOS device labels
  const iosBgVoice = read('clients/apple/Sources/iOS/IOSBackgroundAudioAndVoice.swift');
  const iosPlist = read('clients/apple/Sources/iOS/Resources/Info.plist');
  assert.match(bridgeJs, /musicSession\(raw\)/);
  assert.match(bridgeJs, /musicStop\(\)/);
  assert.match(bridgeJs, /startVoice\(\)/);
  assert.match(bridgeJs, /stopVoice\(\)/);
  assert.match(bridgeJs, /__tvNativeLiveSelect/);
  assert.match(bridgeJs, /__tvNativeLiveGuide/);
  assert.match(bridgeJs, /__tvVoice/);
  assert.match(iosBgVoice, /MPNowPlayingInfoCenter/);
  assert.match(iosBgVoice, /MPRemoteCommandCenter/);
  assert.match(iosBgVoice, /SFSpeechRecognizer/);
  assert.match(iosPlist, /NSMicrophoneUsageDescription/);
  assert.match(iosPlist, /NSSpeechRecognitionUsageDescription/);
  assert.match(webView, /"model":\s*isTablet \? "iPad" : "iPhone"/);
  assert.match(iosPlayer, /liveChannelsSheetContent/);
  assert.match(iosPlayer, /notifyLivePiPGuide/);
  assert.match(tvState, /tvClientVersion/);

  // 8) Tier 4 parity: Trailers, Actor Filmography, Home personal rows, Catalog Genre/Sort/Pagination, EPG Timeline Grid, Music & Audiobooks tabs, Profile Avatar/PIN, Trakt, IPTV Group Visibility, Screensaver, and tvOS Top Shelf + deep links
  const tvActor = read('clients/apple/Sources/tvOS/TVActorView.swift');
  const tvAudio = read('clients/apple/Sources/tvOS/TVAudioTabs.swift');
  const tvSaver = read('clients/apple/Sources/tvOS/TVScreensaverOverlay.swift');
  const tvExtras = read('clients/apple/Sources/tvOS/TVSettingsExtras.swift');
  const topShelfProvider = read('clients/apple/Sources/tvOS/TopShelf/ContentProvider.swift');
  const topShelfPlist = read('clients/apple/Sources/tvOS/TopShelf/Info.plist');
  const tvPlist = read('clients/apple/Sources/tvOS/Resources/Info.plist');
  const yml = read('clients/apple/project.yml');
  assert.match(models, /var bestTrailer:\s*TMDBVideo\?/);
  assert.match(models, /struct TMDBPersonDetail/);
  assert.match(models, /enum TriboonTopShelfStore/);
  assert.match(apiClient, /func resolveTrailerURL\(/);
  assert.match(apiClient, /func fetchTMDBPerson\(/);
  assert.match(apiClient, /func fetchTMDBDiscover\(/);
  assert.match(apiClient, /func fetchTraktStatus\(/);
  assert.match(apiClient, /func fetchMusicHome\(/);
  assert.match(apiClient, /func browseAudiobooks\(/);
  assert.match(apiClient, /func setProfilePin\(/);
  assert.match(apiClient, /func pickProfileAvatar\(/);
  assert.match(apiClient, /func saveIPTVHiddenGroups\(/);
  assert.match(tvActor, /struct TVActorView:\s*View/);
  assert.match(tvAudio, /final class TVAudioPlaybackController/);
  assert.match(tvAudio, /struct TVMusicTab:\s*View/);
  assert.match(tvAudio, /struct TVAudiobooksTab:\s*View/);
  assert.match(tvSaver, /struct TVScreensaverOverlay:\s*View/);
  assert.match(tvExtras, /struct TVProfileManageSheet:\s*View/);
  assert.match(tvExtras, /struct TVTraktSettingsPane:\s*View/);
  assert.match(tvExtras, /struct TVLiveTVSettingsPane:\s*View/);
  assert.match(tvExtras, /struct TVLiveTimelineRow:\s*View/);
  assert.match(topShelfProvider, /TVTopShelfContentProvider/);
  assert.match(topShelfProvider, /TriboonTopShelfStore\.load\(\)/);
  assert.match(topShelfPlist, /com\.apple\.tv-top-shelf/);
  assert.match(tvPlist, /<string>triboon<\/string>/);
  assert.match(yml, /TriboonTopShelf:/);
  assert.match(tvState, /TriboonTopShelfStore\.clear\(\)/);
  assert.match(tvState, /func handleDeepLink\(/);
  assert.match(tvApp, /\.onOpenURL/);

  // 9) Hands-on QA polish: Audiobooks/Music TVSquareMediaCard focus rings, categorized cover-first multi-search, auto-infinite scroll, bidirectional rail focus restoration, and unified Local Library TVDetailView
  assert.match(tvAudio, /struct TVSquareMediaCard:\s*View/);
  assert.match(tvAudio, /@Environment\(\\\.isFocused\) private var isFocused/);
  assert.match(apiClient, /func searchTMDBMovies\(/);
  assert.match(apiClient, /func searchTMDBTV\(/);
  assert.match(apiClient, /func searchLibraries\(/);
  assert.match(tvHome, /Text\("Local Libraries"\)/);
  assert.match(tvHome, /tmdbSearchRow\(title: "Movies"/);
  assert.match(tvHome, /tmdbSearchRow\(title: "TV Shows"/);
  assert.match(tvHome, /Text\("Audiobooks"\)/);
  assert.match(tvHome, /Text\("Music"\)/);
  assert.match(tvHome, /railFocusScope/);
  assert.match(read('clients/apple/Sources/tvOS/TVBrowsePosters.swift'), /lastFocusedItemId/);
  assert.match(tvHome, /loadMoreItems\(\)/);
  assert.match(tvDetail, /struct TVLocalDetailSource/);
  assert.match(tvDetail, /init\(appState: TVAppState, localLibId: String, localItem: LocalItem\)/);
  assert.match(tvHome, /TVDetailView\(appState: appState, localLibId:/);
});

test('Store-compliance hardening: Apple iosApp shell guard, store update guards, clean store listings, and Profiles-first Settings on tvOS & Roku', () => {
  const html = read('web/index.html');
  const tvHome = read('clients/apple/Sources/tvOS/TVHomeView.swift');
  const rokuMain = read('clients/roku/components/MainScene.brs');

  // 1) Apple iOS/tvOS shell guard hides Usenet/Debrid/Indexer/IPTV forms inside body.iosApp without hiding desktop self-hoster setup
  assert.match(html, /function initAppleStoreShell\(\) \{[\s\S]+triboon_client[\s\S]+document\.body\.classList\.add\('iosApp'\)/);
  assert.match(html, /body\.iosApp \.setGrid\[data-stab="sources"\] > :not\(\.iosStoreManagedCard\)/);
  assert.match(html, /body\.iosApp \.setGrid\[data-stab="livetv"\] > :not\(\.iosStoreManagedCard\)/);
  assert.match(html, /body\.iosApp #prefPersonalIptvPanel/);
  assert.match(html, /body\.iosApp #obCardExternal,\s*body\.iosApp #obCardLiveTv,\s*body\.iosApp #obGroupExternal,\s*body\.iosApp #obGroupLiveTv\{display:none!important\}/);
  assert.match(html, /id="iosSourcesManaged"[\s\S]+Configure media libraries and external sources from your server's web dashboard in a desktop browser\./);
  assert.match(html, /id="iosLiveTvManaged"[\s\S]+Configure media libraries and external sources from your server's web dashboard in a desktop browser\./);
  assert.match(html, /id="iosPrefLiveManaged"[\s\S]+Configure media libraries and external sources from your server's web dashboard in a desktop browser\./);
  // Viewer Live TV category filtering stays visible even in iosApp
  assert.doesNotMatch(html, /body\.iosApp #prefLiveWrap\{display:none/);

  // 2) All store-distribution update guards stay intact (no sideload APK/EXE prompts in store builds)
  for (const fn of ['isAppleAppShell', 'isPlayStoreAndroidShell', 'isAmazonStoreAndroidShell', 'isWebOSTVShell', 'isTizenTVShell', 'isMicrosoftStoreWindowsShell']) {
    assert.match(html, new RegExp(`function ${fn}\\(`), `${fn} store update guard must stay intact`);
  }

  // 3) All 7 store listing docs point to triboon.tv/privacy & triboon.tv/support, include disclaimer, and omit prohibited terms.
  // Root PRIVACY.md stays decoupled from triboon.tv.
  const storeDocs = [
    'clients/apple/APP_STORE_LISTING.md',
    'android/play-store/PLAY_STORE_LISTING.md',
    'android/amazon-store/AMAZON_STORE_LISTING.md',
    'clients/roku/ROKU_STORE_LISTING.md',
    'clients/tizen/TIZEN_STORE_LISTING.md',
    'clients/webos/WEBOS_STORE_LISTING.md',
    'clients/windows-px8/ms-store/MS_STORE_LISTING.md',
  ];
  const bannedCopy = /\b(real-debrid|torbox|debrid|usenet|nzb|torznab|prowlarr|torrentio|free movies)\b/i;
  for (const rel of storeDocs) {
    const doc = read(rel);
    assert.match(doc, /https:\/\/triboon\.tv\/privacy/, `${rel} must link to https://triboon.tv/privacy`);
    assert.match(doc, /https:\/\/triboon\.tv\/support/, `${rel} must link to https://triboon.tv/support`);
    assert.doesNotMatch(doc, /github\.com\/d1same\/triboon\/blob\/main\/PRIVACY\.md/, `${rel} must not use legacy GitHub privacy link`);
    assert.doesNotMatch(doc, bannedCopy, `${rel} must not contain prohibited store-listing terms`);
    assert.match(doc, /does not host, provide, or include any media/i, `${rel} must carry the self-hosted client disclaimer`);
  }
  const rootPrivacy = read('PRIVACY.md');
  assert.doesNotMatch(rootPrivacy, /triboon\.tv/i, 'root PRIVACY.md stays decoupled from triboon.tv');
  assert.doesNotMatch(rootPrivacy, bannedCopy, 'root PRIVACY.md must not contain prohibited store-listing terms');

  // 4) Profiles-first Settings on Apple TV (with inline PIN sheet + quick switcher cards + Change Server) and Roku
  const tvState = read('clients/apple/Sources/tvOS/TVAppState.swift');
  assert.match(tvHome, /@State private var section: TVSettingsSection = \.profile/);
  assert.match(tvHome, /struct TVProfileQuickCard:\s*View/);
  assert.match(tvHome, /\.sheet\(item: \$appState\.pinPromptProfile\)/, 'TVSettingsTab must present PIN sheet when switching to a locked profile');
  assert.match(tvHome, /Button\("Open Profile Picker"\)[\s\S]+Button\("Change Server"\)[\s\S]+Button\("Sign Out"\)/, 'Apple TV Profiles pane exposes Change Server right alongside Sign Out');
  assert.match(tvState, /let localOnly = !serverTmdbEnabled && !libraries\.isEmpty/, 'Apple TV hides dead TMDB-only rail tabs on local-only servers');
  assert.match(rokuMain, /actions = \[\s*\{ title: "Switch Profile", action: "switch_profile"/, 'Roku Settings puts Switch Profile first');

  // 5) User-facing SwiftUI strings in clients/apple/Sources/ must not expose prohibited store-review terms
  const swiftUiFiles = [
    'clients/apple/Sources/iOS/ConnectView.swift',
    'clients/apple/Sources/iOS/TriboonIOSApp.swift',
    'clients/apple/Sources/iOS/ApplePlayerView.swift',
    'clients/apple/Sources/tvOS/TVConnectView.swift',
    'clients/apple/Sources/tvOS/TVLoginView.swift',
    'clients/apple/Sources/tvOS/TVHomeView.swift',
    'clients/apple/Sources/tvOS/TVDetailView.swift',
    'clients/apple/Sources/tvOS/TVPlayerView.swift',
    'clients/apple/Sources/tvOS/TVSettingsExtras.swift',
    'clients/apple/Sources/tvOS/TVProfilePickerView.swift',
    'clients/apple/Sources/tvOS/TVAudioTabs.swift',
    'clients/apple/Sources/tvOS/TVActorView.swift',
  ];
  const bannedUiCopy = /Text\("[^"]*(provider credentials|\bindexers?\b|\biptv\b|\busenet\b|\bdebrid\b|\bnzb\b|\btorznab\b|\bnewznab\b|real-debrid|torbox|prowlarr|release subtitles|available releases)[^"]*"\)/i;
  for (const rel of swiftUiFiles) {
    const src = read(rel);
    assert.doesNotMatch(src, bannedUiCopy, `${rel} must not contain prohibited store-review UI copy`);
  }

  // 6) tvOS 26 Liquid Glass renders a solid white pill for `.buttonStyle(.plain)` on hidden focus anchors;
  //    player & screensaver wake anchors must use TVInvisibleFocusButtonStyle + focusEffectDisabled(true).
  const tvTheme = read('clients/apple/Sources/tvOS/TVTheme.swift');
  const tvPlayer = read('clients/apple/Sources/tvOS/TVPlayerView.swift');
  const tvSaver = read('clients/apple/Sources/tvOS/TVScreensaverOverlay.swift');
  assert.match(tvTheme, /struct TVInvisibleFocusButtonStyle:\s*ButtonStyle[\s\S]+focusEffectDisabled\(true\)/);
  assert.doesNotMatch(tvPlayer, /\.buttonStyle\(\.plain\)/, 'TVPlayerView wake anchor must not use .plain (draws white pill on tvOS 26)');
  assert.doesNotMatch(tvSaver, /\.buttonStyle\(\.plain\)/, 'TVScreensaverOverlay wake anchor must not use .plain (draws white pill on tvOS 26)');
  assert.match(tvPlayer, /\.buttonStyle\(TVInvisibleFocusButtonStyle\(\)\)\s*\.focusEffectDisabled\(true\)/);
  assert.match(tvSaver, /\.buttonStyle\(TVInvisibleFocusButtonStyle\(\)\)\s*\.focusEffectDisabled\(true\)/);

  // 7) tvOS Audiobooks stream directly via preferredAudioURLs (never /api/hls which requires video),
  //    activate AVAudioSession, pin the player bar above ScrollView with .focusSection() for stable D-pad,
  //    and iOS configures AVAudioSession(.playback) at launch for WKWebView audio.
  const tvAudio = read('clients/apple/Sources/tvOS/TVAudioTabs.swift');
  const iosApp = read('clients/apple/Sources/iOS/TriboonIOSApp.swift');
  assert.match(tvAudio, /resp\.preferredAudioURLs\(baseOrigin:\s*baseOrigin\)/, 'tvOS audiobooks must use direct preferredAudioURLs');
  assert.doesNotMatch(tvAudio, /preferredAppleURL\(/, 'tvOS audiobooks must not route audio-only files through video HLS');
  assert.match(tvAudio, /AVAudioSession\.sharedInstance\(\)[\s\S]+?\.setCategory\(\s*\.playback/);
  assert.match(tvAudio, /\.focusSection\(\)/);
  assert.match(tvAudio, /findPublicDomainFallback/);
  assert.match(tvAudio, /if !refreshToken, let raw = track\.streamUrl/, 'a renewed play must bypass the old queued URL');
  assert.match(tvAudio, /if resolvedURL != nil \{[\s\S]+?refreshToken: true/, 'only cached music URLs receive a refresh attempt');
  assert.match(tvAudio, /currentItem === observed else \{ return \}\s+if let retry/, 'a late failure cannot restart the previous song');
  const partState = read('clients/apple/Sources/tvOS/TVAppState.swift');
  assert.match(partState, /part\.needsChapter\(resumeSeconds: resolvedResume, resumeFraction: startFraction\)/);
  assert.match(partState, /currentRequest\?\.id == requestID,\s+!self\.playback\.hasSeeked, !self\.playback\.hasReachedEnd/,
    'a chapter response must not move a replaced, manually sought or ended episode');
  assert.match(partState, /part\.chapterStart\(in: chapters,[\s\S]+?self\.playback\.seek\(toTitleSeconds: start\)/);
  assert.match(tvAudio, /audiobookProgress\?\(book\.watchKey\)/, 'both search and browse resume the saved public-domain key');
  assert.match(tvAudio, /saved\?\.audiobookResume\(trackCount: tracks\.count\)/, 'audiobook seek uses the resolved track list');
  assert.match(tvAudio, /api\.stopPlaySession\(sessionId: sessionID\)/, 'mounted audiobook sessions are released');
  assert.match(tvAudio, /defer \{ if !handedOff \{ release\(\) \} \}/, 'cancelled and unusable mounts release before fallback');
  assert.match(tvAudio, /replaceCurrentItem\(with: nil\)\s+releaseAudiobookSession\?\(\)\s+releaseAudiobookSession = nil\s+queue = \[\]/, 'stopping audio drops the old mount and queue');
  assert.match(iosApp, /AVAudioSession\.sharedInstance\(\)\.setCategory\(\s*\.playback/);

  // 8) tvOS Skip "Who's watching?" setting uses Quiet Graphite Off/On segmented buttons (not bare SwiftUI Toggle)
  assert.doesNotMatch(tvHome, /\bToggle\(/, 'TVHomeView should use Quiet Graphite segmented buttons instead of bare SwiftUI Toggle');
  assert.match(
    tvHome,
    /Skip \\"Who's watching\?\\" on this Apple TV[\s\S]+?Button\("Off"\)\s*\{\s*appState\.setSkipProfilePicker\(false\)\s*\}[\s\S]+?TVQuietSegmentButtonStyle[\s\S]+?Button\("On"\)\s*\{\s*appState\.setSkipProfilePicker\(true\)\s*\}/,
    'tvOS Skip profile picker control must expose focusable Quiet Graphite Off/On buttons'
  );
});

test('Apple profile focus and PIN dismissal: reach the footer in both directions and ignore stale verification', () => {
  const home = read('clients/apple/Sources/tvOS/TVHomeView.swift');
  const profile = home.slice(home.indexOf('private var profilePane:'), home.indexOf('private func profileLevelLabel'));
  const picker = read('clients/apple/Sources/tvOS/TVProfilePickerView.swift');
  const state = read('clients/apple/Sources/tvOS/TVAppState.swift');
  const verify = state.slice(state.indexOf('func submitProfilePin('), state.indexOf('private func rebuildKidsHomeItems'));
  assert.match(profile, /setSkipProfilePicker\(true\)[\s\S]*?\.focusSection\(\)[\s\S]*?Button\("Open Profile Picker"/);
  assert.match(profile, /Button\("Sign Out"[\s\S]*?\.frame\(maxWidth: \.infinity, alignment: \.leading\)\s*\.focusSection\(\)/);
  assert.match(profile, /\.accessibilityLabel\("Avatar \/ PIN for /);
  assert.match(profile, /managingProfile = profile[\s\S]*?\.focusSection\(\)[\s\S]*?setSkipProfilePicker\(false\)/);
  for (const view of [home, picker]) assert.match(view, /TVProfilePinSheet\(appState: appState, locked: locked\)/);
  assert.doesNotMatch(home, /var pinInput/);
  assert.match(picker, /struct TVProfilePinSheet[\s\S]*?@State private var pinInput = ""[\s\S]*?\.onExitCommand \{ appState\.cancelProfilePin\(\) \}/);
  assert.match(state, /pinPromptProfile: TriboonProfile\? \{\s*didSet \{ pinPromptRevision &\+= 1 \}/);
  assert.match(verify, /await api\.verifyProfilePin[\s\S]*?pinPromptRevision == revision[\s\S]*?finishSelectProfile/);
  assert.match(verify, /catch \{\s*guard !Task\.isCancelled, pinPromptRevision == revision/);
  assert.match(read('clients/apple/Sources/iOS/ConnectView.swift'), /\.accessibilityLabel\("Server address"\)\s*\.keyboardType\(\.URL\)/);
});

test('Apple App Store auto-submission: ES256 JWT, iOS/tvOS submission flow, edge cases, and workflow wiring', async () => {
  const crypto = require('node:crypto');
  const asc = require('../clients/apple/scripts/submit-app-store.js');

  // 1) Workflow wiring: tag push runs submit-app-store.js automatically for iPhone, iPad & Apple TV
  const workflow = read('.github/workflows/apple.yml');
  assert.match(workflow, /submit_app_store:/);
  assert.match(workflow, /node clients\/apple\/scripts\/submit-app-store\.js/);
  assert.match(workflow, /\(github\.event_name == 'push' && startsWith\(github\.ref,\s*'refs\/tags\/v'\)\)\s*\|\|\s*\(github\.event_name == 'workflow_dispatch' && inputs\.submit_app_store\)/);

  // 2) Real ES256 JWT generation & cryptographic signature verification (IEEE P1363)
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const jwt = asc.createAscJwt({ keyId: 'KEY1234567', issuerId: '11111111-2222-3333-4444-555555555555', privateKeyPem: privPem, nowSec: 1700000000 });
  const parts = jwt.split('.');
  assert.strictEqual(parts.length, 3);
  const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  assert.strictEqual(header.alg, 'ES256');
  assert.strictEqual(header.kid, 'KEY1234567');
  assert.strictEqual(payload.aud, 'appstoreconnect-v1');
  assert.strictEqual(payload.iss, '11111111-2222-3333-4444-555555555555');
  const sigBytes = Buffer.from(parts[2], 'base64url');
  assert.strictEqual(sigBytes.length, 64, 'ES256 JWS signature must be 64-byte IEEE P1363');
  assert.strictEqual(
    crypto.verify('sha256', Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8'), { key: publicKey, dsaEncoding: 'ieee-p1363' }, sigBytes),
    true,
    'Generated ASC JWT signature must verify cleanly'
  );

  // 3) iOS update flow (prior READY_FOR_SALE -> creates new 3.7.10 version -> attaches build -> sets whatsNew -> submits)
  const iosCalls = [];
  let iosPollCount = 0;
  const iosClient = asc.createAscClient({
    keyId: 'KEY1234567',
    issuerId: '11111111-2222-3333-4444-555555555555',
    privateKeyPem: privPem,
    fetchImpl: async (url, opts) => {
      const method = opts.method || 'GET';
      const body = opts.body ? JSON.parse(opts.body) : null;
      iosCalls.push({ method, url, body });
      const respond = (status, json) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(json) });
      if (method === 'GET' && url.includes('/apps?filter[bundleId]=app.triboon.ios')) {
        return respond(200, { data: [{ id: 'app-ios-1' }] });
      }
      if (method === 'GET' && url.includes('/builds?filter[app]=app-ios-1')) {
        iosPollCount++;
        return respond(200, {
          data: [{ id: 'build-ios-504', attributes: { version: '504', processingState: iosPollCount === 1 ? 'PROCESSING' : 'VALID', usesNonExemptEncryption: false } }],
        });
      }
      if (method === 'GET' && url.includes('/apps/app-ios-1/appStoreVersions')) {
        return respond(200, {
          data: [{ id: 'ver-ios-old', attributes: { versionString: '3.7.9', appStoreState: 'READY_FOR_SALE' } }],
        });
      }
      if (method === 'POST' && url.endsWith('/appStoreVersions')) {
        return respond(201, { data: { id: 'ver-ios-3710', attributes: { versionString: body.data.attributes.versionString, appStoreState: 'PREPARE_FOR_SUBMISSION' } } });
      }
      if (method === 'PATCH' && url.endsWith('/appStoreVersions/ver-ios-3710/relationships/build')) {
        return respond(204, {});
      }
      if (method === 'GET' && url.includes('/appStoreVersions/ver-ios-3710/appStoreVersionLocalizations')) {
        return respond(200, { data: [{ id: 'loc-en-us' }] });
      }
      if (method === 'PATCH' && url.endsWith('/appStoreVersionLocalizations/loc-en-us')) {
        return respond(200, { data: { id: 'loc-en-us' } });
      }
      if (method === 'GET' && url.includes('/apps/app-ios-1/reviewSubmissions')) {
        return respond(200, { data: [] });
      }
      if (method === 'POST' && url.endsWith('/reviewSubmissions')) {
        return respond(201, { data: { id: 'sub-ios-1' } });
      }
      if (method === 'POST' && url.endsWith('/reviewSubmissionItems')) {
        return respond(201, { data: { id: 'item-ios-1' } });
      }
      if (method === 'PATCH' && url.endsWith('/reviewSubmissions/sub-ios-1')) {
        return respond(200, { data: { id: 'sub-ios-1', attributes: { state: 'WAITING_FOR_REVIEW' } } });
      }
      throw new Error(`Unexpected iOS ASC request: ${method} ${url}`);
    },
  });
  const iosRes = await asc.submitPlatform(iosClient, asc.DEFAULT_TARGETS.ios, {
    version: '3.7.10',
    build: '504',
    whatsNew: 'Bug fixes and improvements',
    pollIntervalMs: 1,
    pollTimeoutMs: 5000,
    sleepImpl: async () => {},
  });
  assert.strictEqual(iosRes.status, 'submitted');
  assert.strictEqual(iosRes.versionId, 'ver-ios-3710');
  assert.strictEqual(iosRes.submissionId, 'sub-ios-1');
  assert.strictEqual(iosPollCount, 2, 'must wait for PROCESSING -> VALID');
  assert.ok(iosCalls.some((c) => c.method === 'PATCH' && c.url.endsWith('/appStoreVersionLocalizations/loc-en-us') && c.body.data.attributes.whatsNew === 'Bug fixes and improvements'));
  assert.ok(iosCalls.some((c) => c.method === 'PATCH' && c.url.endsWith('/reviewSubmissions/sub-ios-1') && c.body.data.attributes.submitted === true));

  // 4) tvOS edge case: older version WAITING_FOR_REVIEW -> cancels old submission -> polls across async CANCELING delay -> updates versionString to 3.7.10 -> submits
  const tvCalls = [];
  let tvCanceled = false;
  let tvPostCancelPolls = 0;
  const tvClient = asc.createAscClient({
    keyId: 'KEY1234567',
    issuerId: '11111111-2222-3333-4444-555555555555',
    privateKeyPem: privPem,
    fetchImpl: async (url, opts) => {
      const method = opts.method || 'GET';
      const body = opts.body ? JSON.parse(opts.body) : null;
      tvCalls.push({ method, url, body });
      const respond = (status, json) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(json) });
      if (method === 'GET' && url.includes('/apps?filter[bundleId]=app.triboon.appletv')) {
        return respond(200, { data: [{ id: 'app-tv-1' }] });
      }
      if (method === 'GET' && url.includes('/builds?filter[app]=app-tv-1')) {
        return respond(200, { data: [{ id: 'build-tv-504', attributes: { version: '504', processingState: 'VALID', usesNonExemptEncryption: false } }] });
      }
      if (method === 'GET' && url.includes('/apps/app-tv-1/appStoreVersions')) {
        if (tvCanceled) tvPostCancelPolls++;
        const state = tvCanceled && tvPostCancelPolls >= 3 ? 'DEVELOPER_REJECTED' : 'WAITING_FOR_REVIEW';
        return respond(200, {
          data: [{ id: 'ver-tv-draft', attributes: { versionString: '3.7.9', appStoreState: state } }],
        });
      }
      if (method === 'GET' && url.includes('/apps/app-tv-1/reviewSubmissions') && url.includes('WAITING_FOR_REVIEW')) {
        return respond(200, { data: tvCanceled ? [] : [{ id: 'sub-tv-old', attributes: { state: 'WAITING_FOR_REVIEW' } }] });
      }
      if (method === 'PATCH' && url.endsWith('/reviewSubmissions/sub-tv-old')) {
        tvCanceled = true;
        return respond(200, { data: { id: 'sub-tv-old', attributes: { state: 'CANCELING' } } });
      }
      if (method === 'PATCH' && url.endsWith('/appStoreVersions/ver-tv-draft')) {
        return respond(200, { data: { id: 'ver-tv-draft', attributes: { versionString: body.data.attributes.versionString, appStoreState: 'DEVELOPER_REJECTED' } } });
      }
      if (method === 'PATCH' && url.endsWith('/appStoreVersions/ver-tv-draft/relationships/build')) {
        return respond(204, {});
      }
      if (method === 'GET' && url.includes('/apps/app-tv-1/reviewSubmissions')) {
        return respond(200, { data: [] });
      }
      if (method === 'POST' && url.endsWith('/reviewSubmissions')) {
        return respond(201, { data: { id: 'sub-tv-new' } });
      }
      if (method === 'POST' && url.endsWith('/reviewSubmissionItems')) {
        return respond(201, { data: { id: 'item-tv-new' } });
      }
      if (method === 'PATCH' && url.endsWith('/reviewSubmissions/sub-tv-new')) {
        return respond(200, { data: { id: 'sub-tv-new', attributes: { state: 'WAITING_FOR_REVIEW' } } });
      }
      throw new Error(`Unexpected tvOS ASC request: ${method} ${url}`);
    },
  });
  const tvRes = await asc.submitPlatform(tvClient, asc.DEFAULT_TARGETS.tvos, {
    replaceReviewId: 'sub-tv-old',
    version: '3.7.10',
    build: '504',
    whatsNew: 'Bug fixes',
    pollIntervalMs: 1,
    pollTimeoutMs: 5000,
    sleepImpl: async () => {},
  });
  assert.strictEqual(tvRes.status, 'submitted');
  assert.strictEqual(tvCanceled, true, 'must cancel older WAITING_FOR_REVIEW submission');
  assert.ok(tvCalls.some((c) => c.method === 'PATCH' && c.url.endsWith('/appStoreVersions/ver-tv-draft') && c.body.data.attributes.versionString === '3.7.10'));
  assert.ok(!tvCalls.some((c) => c.url.includes('appStoreVersionLocalizations')), 'must skip whatsNew when no prior live version exists');

  // 5) Active IN_REVIEW older version is skipped gracefully (never interrupts an active Apple review)
  const inReviewCls = asc.classifyVersions([{ id: 'v1', attributes: { versionString: '3.7.9', appStoreState: 'IN_REVIEW' } }], '3.7.10');
  assert.strictEqual(inReviewCls.editable, null);
  assert.strictEqual(inReviewCls.lockedOlder.id, 'v1');
});

test('Apple tag submissions leave active reviews and editable drafts untouched unless explicitly named', async () => {
  const asc = require('../clients/apple/scripts/submit-app-store.js');
  const opts = { appId: 'app', platform: 'IOS', version: '3.8.0', label: 'iOS' };
  const version = state => ({ id: 'version', attributes: { appStoreState: state, versionString: '3.7.22' } });
  const review = (state, id = 'manual') => ({ id, attributes: { state } });
  let versions = [], reviews = [];
  const writes = [];
  const client = { async request(method, path) {
    if (method !== 'GET') { writes.push(path); throw new Error('unexpected write: ' + path); }
    if (path.includes('/appStoreVersions')) return { ok: true, json: { data: versions } };
    return { ok: true, json: { data: reviews } };
  } };
  assert.ok(!asc.parseArgs([]).replaceReviewId && !asc.parseArgs([]).reuseVersionId);
  assert.strictEqual(asc.parseArgs(['--replace-review-id', 'old']).replaceReviewId, 'old');
  assert.strictEqual(asc.parseArgs(['--reuse-version-id', 'draft']).reuseVersionId, 'draft');
  for (const state of ['WAITING_FOR_REVIEW', 'WAITING_FOR_EXPORT_COMPLIANCE', 'IN_REVIEW', 'PREPARE_FOR_SUBMISSION', 'DEVELOPER_REJECTED']) {
    versions = [version(state)];
    assert.ok((await asc.ensureAppStoreVersion(client, opts)).skipped, state);
  }
  versions = [version('WAITING_FOR_REVIEW')];
  reviews = [review('WAITING_FOR_REVIEW')];
  assert.ok((await asc.ensureAppStoreVersion(client, { ...opts, replaceReviewId: 'unrelated' })).skipped);
  reviews.push(review('WAITING_FOR_REVIEW', 'another'));
  assert.ok((await asc.ensureAppStoreVersion(client, { ...opts, replaceReviewId: 'manual' })).skipped);
  versions = [version('PREPARE_FOR_SUBMISSION'), version('IN_REVIEW')];
  assert.ok((await asc.ensureAppStoreVersion(client, { ...opts, reuseVersionId: 'version' })).skipped);
  versions = [version('READY_FOR_SALE')];
  for (const state of ['READY_FOR_REVIEW', 'UNRESOLVED_ISSUES', 'WAITING_FOR_REVIEW']) {
    reviews = [review(state)];
    assert.ok((await asc.ensureAppStoreVersion(client, opts)).skipped);
    assert.strictEqual(await asc.submitVersionForReview(client, opts), null);
  }
  reviews = null;
  await assert.rejects(asc.ensureAppStoreVersion(client, opts), /Failed listing review submissions/);
  reviews = [];
  versions = [version('PREPARE_FOR_SUBMISSION')];
  versions[0].attributes.versionString = opts.version;
  assert.ok((await asc.ensureAppStoreVersion(client, opts)).skipped);
  assert.ok((await asc.ensureAppStoreVersion(client, { ...opts, reuseVersionId: 'other' })).skipped);
  assert.strictEqual((await asc.ensureAppStoreVersion(client, { ...opts, reuseVersionId: 'version' })).skipped, false);
  assert.deepStrictEqual(writes, []);
  const conflict = { async request(method, path) {
    if (method === 'GET') return { ok: true, json: { data: [] } };
    writes.push(method + ' ' + path);
    if (path === '/reviewSubmissions') return { ok: true, json: { data: { id: 'fresh' } } };
    return { ok: false, status: 409 };
  } };
  await assert.rejects(asc.submitVersionForReview(conflict, { ...opts, versionId: 'version' }), /Failed adding version/);
  assert.deepStrictEqual(writes, ['POST /reviewSubmissions', 'POST /reviewSubmissionItems']);
});

test('Apple App Store auto-submission (NEW-19): preserves existing whatsNew, handles WAITING_FOR_EXPORT_COMPLIANCE, checks PATCH /builds, safe dispatch default', async () => {
  const crypto = require('node:crypto');
  const asc = require('../clients/apple/scripts/submit-app-store.js');
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const respond = (status, json) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(json) });

  // 1) Workflow dispatch defaults submit_app_store to false
  const wf = read('.github/workflows/apple.yml');
  assert.match(wf, /submit_app_store:[\s\S]{0,180}default:\s*false/);

  // 2) Existing non-empty whatsNew is preserved unless overwriteWhatsNew is true
  const patchedLocs = [];
  const c1 = asc.createAscClient({
    keyId: 'K1', issuerId: 'I1', privateKeyPem: privPem,
    fetchImpl: async (url, opts = {}) => {
      const m = opts.method || 'GET';
      if (m === 'GET' && String(url).includes('/appStoreVersionLocalizations')) {
        return respond(200, { data: [{ id: 'loc-1', attributes: { locale: 'en-US', whatsNew: 'Custom owner notes' } }] });
      }
      if (m === 'PATCH') { patchedLocs.push(url); return respond(200, { data: { id: 'loc-1' } }); }
      return respond(200, { data: [] });
    },
  });
  await asc.updateWhatsNewIfUpdate(c1, { versionId: 'v1', hasPriorLive: true, whatsNew: 'Default notes', label: 'iOS' });
  assert.strictEqual(patchedLocs.length, 0, 'existing non-empty whatsNew must not be overwritten by default');

  // 3) WAITING_FOR_EXPORT_COMPLIANCE skips cleanly instead of attempting to cancel
  const c2Calls = [];
  const c2 = asc.createAscClient({
    keyId: 'K1', issuerId: 'I1', privateKeyPem: privPem,
    fetchImpl: async (url, opts = {}) => {
      c2Calls.push({ method: opts.method || 'GET', url: String(url) });
      return respond(200, { data: [{ id: 'v-old', attributes: { versionString: '3.7.9', appStoreState: 'WAITING_FOR_EXPORT_COMPLIANCE' } }] });
    },
  });
  const ensured = await asc.ensureAppStoreVersion(c2, { appId: 'a1', platform: 'IOS', version: '3.7.10', label: 'iOS', sleepImpl: async () => {} });
  assert.strictEqual(ensured.skipped, true);
  assert.match(ensured.reason, /WAITING_FOR_EXPORT_COMPLIANCE/);
  assert.strictEqual(c2Calls.some((x) => x.method === 'PATCH' || x.method === 'POST'), false);

  // 4) WAITING_FOR_REVIEW with 0 cancelable reviewSubmissions skips cleanly instead of falling through to POST (409)
  const cWaitCalls = [];
  const cWait = asc.createAscClient({
    keyId: 'K1', issuerId: 'I1', privateKeyPem: privPem,
    fetchImpl: async (url, opts = {}) => {
      const m = opts.method || 'GET';
      cWaitCalls.push({ method: m, url: String(url) });
      if (String(url).includes('/reviewSubmissions')) return respond(200, { data: [] });
      return respond(200, { data: [{ id: 'v-wait', attributes: { versionString: '3.7.9', appStoreState: 'WAITING_FOR_REVIEW' } }] });
    },
  });
  const ensuredWait = await asc.ensureAppStoreVersion(cWait, { appId: 'a1', platform: 'IOS', version: '3.7.10', label: 'iOS', replaceReviewId: 'sub-old', sleepImpl: async () => {} });
  assert.strictEqual(ensuredWait.skipped, true);
  assert.match(ensuredWait.reason, /no cancelable reviewSubmission/);
  assert.strictEqual(cWaitCalls.some((x) => x.method === 'POST'), false, 'must never POST a conflicting /appStoreVersions when canceled === 0');

  // 4) Failed PATCH /builds export-compliance update throws
  const c3 = asc.createAscClient({
    keyId: 'K1', issuerId: 'I1', privateKeyPem: privPem,
    fetchImpl: async (url, opts = {}) => {
      if ((opts.method || 'GET') === 'GET') {
        return respond(200, { data: [{ id: 'b-1', attributes: { version: '517', processingState: 'VALID', usesNonExemptEncryption: null } }] });
      }
      return respond(500, { errors: [{ code: 'SERVER_ERROR', title: 'Boom' }] });
    },
  });
  await assert.rejects(
    () => asc.waitForValidBuild(c3, { appId: 'a1', version: '3.7.23', build: '517', label: 'iOS', pollIntervalMs: 1, pollTimeoutMs: 500, sleepImpl: async () => {} }),
    /export compliance/i
  );
});

test('tvOS library filters stay scoped to the active profile and library, page by cursor and keep stable resume keys', () => {
  const home = read('clients/apple/Sources/tvOS/TVHomeView.swift');
  const grid = home.slice(home.indexOf('private struct TVSingleLibraryTab:'), home.indexOf('private func localArtURL(', home.indexOf('private struct TVSingleLibraryTab:')));
  const detail = read('clients/apple/Sources/tvOS/TVDetailView.swift');
  const state = read('clients/apple/Sources/tvOS/TVAppState.swift');
  const api = read('clients/apple/Packages/TriboonCore/Sources/TriboonCore/TriboonAPIClient.swift');
  assert.match(grid, /LibraryRequest\(libId: library\.id, profileId: appState\.activeProfileId/);
  assert.match(grid, /\.task\(id: request\)/);
  assert.match(grid, /origin: appState\.serverOrigin, userId: appState\.user\?\.id/);
  assert.match(grid, /let shownItems = loadedRequest == request \? items : \[\]/);
  assert.match(grid, /guard loadedRequest != request \|\| items\.isEmpty else \{ return \}/);
  assert.match(grid, /loadMoreTask\?\.cancel\(\)/);
  assert.match(grid, /!Task\.isCancelled, request == current, generation == revision/);
  assert.match(grid, /api\.fetchLibraryBatch\(libId: current\.libId, query: current\.query, offset: offset/);
  assert.doesNotMatch(grid, /nextOffset = items\.count|items\.filter \{ \$0\.title/);
  assert.match(api, /URLQueryItem\(name: "q", value: query\)/);
  assert.match(api, /page\.offset \?\? 0\) == cursor/);
  assert.match(api, /cursor \+= stride/);
  assert.match(detail, /watchRow\(forKey: localItem\.resumeKey\(libId: libId\)\)/);
  assert.match(state, /watchKey: item\.resumeKey\(libId: libId\)/);
});

test('Apple TV shows the player above a title opened from the Top Shelf', () => {
  const app = read('clients/apple/Sources/tvOS/TriboonTVApp.swift');
  const home = read('clients/apple/Sources/tvOS/TVHomeView.swift');
  const state = read('clients/apple/Sources/tvOS/TVAppState.swift');
  // That title is its own cover, and the app's player cannot open while it is up.
  assert.match(home, /fullScreenCover\(item: \$appState\.deepLinkTitle\)[\s\S]{0,160}TVDetailView\(appState: appState, item: linked\)\s*\}\s*\.modifier\(TVPlayerPresentation\(appState: appState, onLinkedTitle: true\)\)/);
  assert.match(app, /\.modifier\(TVPlayerPresentation\(appState: appState, onLinkedTitle: false\)\)/);
  assert.match(app, /get: \{ appState\.isPlayerFullScreen && appState\.playerIsOnLinkedTitle == onLinkedTitle \}/);
  assert.match(app, /isFront, let pending = appState\.pendingPlayback/);
  // Chosen when the player opens, so a link that arrives during a film does not move it.
  assert.match(state, /didSet \{[\s\S]{0,160}if isPlayerFullScreen && !oldValue \{ playerIsOnLinkedTitle = deepLinkTitle != nil \}/);
  // Two covers cannot change at once: the film stops first and the page opens when the player has gone.
  const open = state.split('private func openLinkedTitle(')[1].split('func replayPendingDeepLink')[0];
  assert.match(open, /guard isPlayerFullScreen else \{[\s\S]+deepLinkTitle = title\s+return\s+\}\s+waitingLinkedTitle = title\s+stopPlayback\(\)/);
  assert.match(open, /func playerDidClose\(\) \{\s+guard !isPlayerFullScreen, let title = waitingLinkedTitle else \{ return \}\s+waitingLinkedTitle = nil\s+deepLinkTitle = title/);
  assert.match(app, /onDismiss: \{[\s\S]{0,420}appState\.playerDidClose\(\)\s+\}\) \{/);
});

test('Apple TV starts a picked version only after the version list has closed', () => {
  const detail = read('clients/apple/Sources/tvOS/TVDetailView.swift').replace(/\r\n/g, '\n');
  assert.match(detail, /\.sheet\(isPresented: \$showSourcesSheet, onDismiss: playPickedSource\)/);
  assert.match(detail, /if let listedKey \{ pickedSource = \(listedKey, cand\.pickKey\) \}\s+showSourcesSheet = false\s+\} label:/);
  const play = detail.split('private func playPickedSource()')[1].split('\n    }\n')[0];
  assert.match(play, /guard let picked = pickedSource else \{ return \}\s+pickedSource = nil/);
  assert.match(play, /guard picked\.listedKey == activeSourceKey, !isComingSoon else \{ return \}/);
  assert.strictEqual(play.match(/pickKey: picked\.pickKey/g).length, 2);
});
