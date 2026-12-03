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
  assert.doesNotMatch(yml, /^\s+info:\s*$/m, 'XcodeGen info: block must not overwrite hand-authored Info.plist');
  const iosPlist = read('clients/apple/Sources/iOS/Resources/Info.plist');
  assert.match(iosPlist, /<key>UILaunchScreen<\/key>/);
  assert.match(iosPlist, /<key>NSAllowsArbitraryLoads<\/key>/);
  assert.match(iosPlist, /<key>ITSAppUsesNonExemptEncryption<\/key>\s*<false\/>/);
  const tvPlist = read('clients/apple/Sources/tvOS/Resources/Info.plist');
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
});

test('Apple client: web/index.html wires AVPlayer HLS handoff, hides APK/EXE downloads, and guards Jellyfin redirect', () => {
  const html = read('web/index.html');
  assert.match(html, /window\.TriboonTV && window\.TriboonTV\.__triboonAppleBridge === true/);
  assert.match(html, /function appleHlsVodUrl\(/);
  assert.match(html, /appleAvPlayer && p\.hlsUrl\) nativeUrl = appleHlsVodUrl\(p, seekStart\)/);
  assert.match(html, /if \(appleVodHls\) \{\s*\n\s*p\.startOffset = 0;\s*\n\s*payload\.startOffset = 0;/);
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
  assert.match(apiClient, /\/api\/iptv\/channels\?lean=1/);
  assert.match(apiClient, /URLQueryItem\(name:\s*"query",\s*value:\s*query\)/);

  // 2) Audiobook keys excluded from video Continue Watching
  assert.match(models, /key\.lowercased\(\)\.hasPrefix\("audiobook:"\)/);

  // 3) AVPlayer observes mid-stream AVPlayerItemFailedToPlayToEndTime and removes observer on stop/deinit
  assert.match(coord, /\.AVPlayerItemFailedToPlayToEndTime/);
  assert.match(coord, /private func handleCandidateFailure\(/);
  assert.match(coord, /itemDur \+ offset/);

  // 4) tvOS periodic progress save does NOT storm refreshHome() every 10s, and live zap cancels prior task
  assert.match(tvState, /saveWatchProgress\([^)]*refresh:\s*false\)/);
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
  assert.match(coord, /func loadSidecarSubtitles\(from url:\s*URL\)/);
  assert.match(coord, /private static func parseWebVTT\(/);
  assert.match(iosPlayer, /playerViewControllerWillStartPictureInPicture/);
  assert.match(iosPlayer, /if !isPiPActive && session\.activePlayback\?\.id == request\.id/);
});
