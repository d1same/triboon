'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

function pngSize(rel) {
  const buf = fs.readFileSync(path.join(root, rel));
  assert.strictEqual(buf.slice(1, 4).toString('ascii'), 'PNG', `${rel} should be a valid PNG`);
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

test('Roku channel: manifest versions align with package.json and artwork matches Roku certification dimensions', () => {
  const pkg = JSON.parse(read('package.json'));
  const [maj, min, patch] = pkg.version.split('.');
  const manifest = read('clients/roku/manifest');
  assert.match(manifest, new RegExp(`^major_version=${maj}$`, 'm'));
  assert.match(manifest, new RegExp(`^minor_version=${min}$`, 'm'));
  assert.match(manifest, new RegExp(`^build_version=${patch}$`, 'm'));
  assert.match(manifest, /^ui_resolutions=fhd$/m);
  assert.match(manifest, /^rsg_version=1\.3$/m);
  assert.match(manifest, /^supports_input_launch=1$/m);
  assert.match(manifest, /^splash_color=#0b0b0f$/m);

  assert.deepStrictEqual(pngSize('clients/roku/images/icon-focus-hd.png'), { width: 290, height: 218 });
  assert.deepStrictEqual(pngSize('clients/roku/images/icon-focus-sd.png'), { width: 246, height: 140 });
  assert.deepStrictEqual(pngSize('clients/roku/images/icon-store-540x405.png'), { width: 540, height: 405 });
  assert.deepStrictEqual(pngSize('clients/roku/images/splash-fhd.png'), { width: 1920, height: 1080 });
  assert.deepStrictEqual(pngSize('clients/roku/images/splash-hd.png'), { width: 1280, height: 720 });
  assert.deepStrictEqual(pngSize('clients/roku/images/splash-sd.png'), { width: 720, height: 480 });
});

test('Roku channel: native SceneGraph components, background Task networking, and core TV flows are complete', () => {
  const mainBrs = read('clients/roku/source/main.brs');
  assert.match(mainBrs, /CreateScene\("MainScene"\)/);
  assert.match(mainBrs, /CreateObject\("roInput"\)/);
  assert.match(mainBrs, /roInputEvent/);

  const utils = read('clients/roku/source/TriboonUtils.brs');
  assert.match(utils, /function TriboonNormalizeServerUrl\(/);
  assert.match(utils, /function TriboonRokuCaps\(/);
  assert.match(utils, /mkv:\s*false/);
  assert.match(utils, /ac3:\s*false/);
  assert.match(utils, /eac3:\s*false/);
  assert.match(utils, /playRes\.playback\.method/);
  assert.match(utils, /hls:\s*true/);
  assert.match(utils, /function TriboonPreferredVodStream\(/);
  assert.match(utils, /function TriboonOrderedLiveStreams\(/);
  assert.match(utils, /roRegistrySection/);

  const apiTaskXml = read('clients/roku/components/TriboonApiTask.xml');
  const apiTaskBrs = read('clients/roku/components/TriboonApiTask.brs');
  assert.match(apiTaskXml, /<component name="TriboonApiTask" extends="Task">/);
  assert.match(apiTaskBrs, /common:\/certs\/ca-bundle\.crt/);
  assert.match(apiTaskBrs, /Authorization/);

  const sceneXml = read('clients/roku/components/MainScene.xml');
  const sceneBrs = read('clients/roku/components/MainScene.brs');
  assert.match(sceneXml, /<component name="MainScene" extends="Scene">/);
  assert.match(sceneXml, /<RowList id="browseRows"/);
  assert.match(sceneXml, /id="browseRows"[\s\S]*?drawFocusFeedback="false"/);
  assert.match(sceneXml, /id="episodeRows"[\s\S]*?drawFocusFeedback="false"/);
  assert.match(sceneXml, /<Video id="videoPlayer"/);
  assert.match(sceneXml, /<ChannelStore id="channelStore"/);
  assert.match(sceneBrs, /signalBeacon\("AppLaunchComplete"\)/);
  assert.match(sceneBrs, /signalBeacon\("AppDialogInitiate"\)/);
  assert.match(sceneBrs, /signalBeacon\("AppDialogComplete"\)/);
  assert.match(sceneBrs, /StandardKeyboardDialog/);
  assert.match(sceneBrs, /getUserData/);
  assert.match(sceneBrs, /Left\(LCase\(rawCid\), 6\) = "local:"/);
  assert.match(sceneBrs, /handleHomeLibrariesList/);
  assert.match(sceneBrs, /q:\s*title/);
  assert.match(sceneBrs, /mediaType:\s*mType/);
  assert.match(sceneBrs, /body\.ep\s*=\s*(epVal|Int\(Val\(epVal\.ToStr\(\)\)\))/);
  assert.match(sceneBrs, /onBrowseItemFocused/);
  assert.match(sceneBrs, /syncBrowseHeroToFocused/);
  assert.match(sceneBrs, /sub setBrowseContent\(/);
  assert.match(sceneBrs, /meta\.backdrop/);
  assert.match(sceneBrs, /append_to_response=credits,release_dates/);
  assert.match(sceneBrs, /TriboonMovieComingSoonInfo/);
  assert.match(sceneBrs, /all candidates failed/);
  assert.match(sceneBrs, /m\.videoHasPlayed/);
  assert.match(sceneBrs, /m\.videoSwitching/);
  assert.match(sceneBrs, /sub setFormattedDescription\(/);
  assert.match(sceneBrs, /sub handleLocalTmdbDetail\(/);
  assert.match(sceneBrs, /function localEpisodeStillFor\(/);
  assert.match(sceneBrs, /sub handleWatchArtLookup\(/);
  assert.match(sceneBrs, /sub updateLocalShowButtons\(/);
  assert.match(sceneBrs, /sub handleIptvEpg\(/);
  assert.match(sceneBrs, /\/api\/iptv\/epg\//);
  assert.match(utils, /function TriboonFormatParagraph\(/);
  assert.match(utils, /function TriboonIsPrimaryRtl\(/);
  assert.match(utils, /vod=1&noPad=1&audioSafe=1/);
  assert.match(utils, /function TriboonMovieComingSoonInfo\(/);
  assert.match(utils, /function TriboonOrderedVodStreams\(/);
  assert.match(utils, /transcode=1&height=1080/);
  assert.ok(
    utils.indexOf('vod=1&noPad=1&audioSafe=1&fmt=ts') > 0 &&
      utils.indexOf('vod=1&noPad=1&audioSafe=1&fmt=ts') < utils.indexOf('hlsBase + sep + "audioSafe=1&fmt=ts"'),
    'Full-timeline vod=1&noPad=1&fmt=ts HLS must be preferred before rolling HLS on Roku'
  );
  assert.match(utils, /function TriboonFormatText\(/);
  assert.match(utils, /Vazirmatn-Bold\.ttf/);
  assert.match(utils, /&h067E/);
  assert.match(sceneXml, /<Group id="navBar"/);
  assert.match(sceneXml, /pkg:\/fonts\/Vazirmatn-Bold\.ttf/);
  assert.match(sceneBrs, /m\.vodCandidateIdx/);
  assert.match(sceneBrs, /m\.detailButtons\.isInFocusChain\(\)/);
  assert.match(sceneBrs, /m\.episodeRows\.isInFocusChain\(\)/);
  assert.match(sceneBrs, /\/api\/libraries\/local-lookup/);
  assert.match(sceneBrs, /\/api\/libraries\/search/);
  assert.match(sceneBrs, /openSeasonPickerDialog/);
  assert.doesNotMatch(sceneBrs, /detailButtons\.hasFocus\(\)/);
  assert.ok(fs.existsSync(path.join(root, 'clients/roku/fonts/Vazirmatn-Regular.ttf')));
  assert.ok(fs.existsSync(path.join(root, 'clients/roku/fonts/Vazirmatn-Bold.ttf')));
  assert.match(sceneBrs, /\/api\/quickconnect/);
  assert.match(sceneBrs, /\/api\/login\/2fa/);
  assert.match(sceneBrs, /\/api\/watch\?profile=/);
  assert.match(sceneBrs, /\/api\/libraries/);
  assert.match(sceneBrs, /\/api\/iptv\/channels/);
  assert.match(sceneBrs, /\/api\/iptv\/play\//);
  assert.match(sceneBrs, /\/api\/tmdb\/search\/multi/);
  assert.match(sceneBrs, /\/api\/play/);
  assert.match(sceneBrs, /function onKeyEvent\(/);
  assert.match(sceneBrs, /sub stepLiveChannel\(/);
  assert.match(sceneBrs, /channelup/);
  assert.match(sceneBrs, /skipProfilePicker/);
  assert.match(sceneBrs, /toggle_skip_picker/);

  const posterXml = read('clients/roku/components/PosterItem.xml');
  const posterBrs = read('clients/roku/components/PosterItem.brs');
  const epXml = read('clients/roku/components/EpisodeItem.xml');
  const epBrs = read('clients/roku/components/EpisodeItem.brs');
  assert.match(posterXml, /<component name="PosterItem" extends="Group">/);
  assert.match(posterXml, /scaleToZoom/);
  assert.match(posterBrs, /onItemContentChanged/);
  assert.match(posterBrs, /onPosterLoadStatus/);
  assert.match(epXml, /<component name="EpisodeItem" extends="Group">/);
  assert.match(epXml, /scaleToZoom/);
  assert.match(epBrs, /onItemContentChanged/);
  assert.match(epBrs, /onStillLoadStatus/);
  assert.match(sceneXml, /itemComponentName="EpisodeItem"/);
  assert.match(sceneXml, /id="backdropFadeAnim"/);
  assert.match(sceneXml, /id="sidebarBgExpanded"/);
  assert.match(sceneXml, /id="profileCards"/);
  assert.match(sceneXml, /hero-scrim\.png/);
  assert.match(sceneXml, /pill-primary-focus\.png/);
  assert.match(sceneBrs, /sub setDetailButtons\(/);
  assert.match(sceneBrs, /sub setBadges\(/);
  for (const uiAsset of [
    'hero-scrim.png',
    'detail-scrim.png',
    'sidebar-expanded.png',
    'sidebar-collapsed.png',
    'card-overlay-poster.png',
    'card-focus-poster.png',
    'card-overlay-wide.png',
    'card-focus-wide.png',
    'pill-primary-focus.png',
    'pill-glass-focus.png',
    'avatar-tile-0.png',
    'avatar-focus.png',
    'ic-home.png',
    'ic-play.png',
    'triboon-mark.png',
  ]) {
    const rel = `clients/roku/images/ui/${uiAsset}`;
    assert.ok(fs.existsSync(path.join(root, rel)), `Missing Roku UI asset: ${rel}`);
    pngSize(rel);
  }
});

test('Roku channel: store guide and pinned GitHub Actions packaging workflow exist', () => {
  assert.ok(fs.existsSync(path.join(root, 'clients/roku/ROKU_STORE_LISTING.md')));
  const wf = read('.github/workflows/roku.yml');
  assert.match(wf, /Triboon-Roku-v\$\{ver\}\.zip/);
  assert.match(wf, /brighterscript/);
  const usesRefs = [...wf.matchAll(/^\s*-\s+uses:\s+([^\s#]+)/gm)].map((m) => m[1]);
  assert.ok(usesRefs.length > 0);
  for (const ref of usesRefs) {
    assert.ok(/@[0-9a-f]{40}$/.test(ref), `roku.yml action pinned by full SHA: ${ref}`);
  }
});

test('Roku BrightScript: no reserved builtin identifiers (pos, eval, val, etc.) assigned as variables', () => {
  const brsFiles = [
    'clients/roku/source/main.brs',
    'clients/roku/source/TriboonUtils.brs',
    'clients/roku/components/MainScene.brs',
    'clients/roku/components/PosterItem.brs',
    'clients/roku/components/EpisodeItem.brs',
    'clients/roku/components/GuideCatItem.brs',
    'clients/roku/components/GuideRowItem.brs',
    'clients/roku/components/SeasonTabItem.brs',
    'clients/roku/components/TriboonApiTask.brs',
  ];
  const reservedAssign = /^\s*(pos|eval|val|tab|rnd|stop|step|rem|dim|run)\s*=/im;
  for (const rel of brsFiles) {
    const src = read(rel);
    const m = src.match(reservedAssign);
    assert.strictEqual(m, null, `${rel} must not assign to reserved BrightScript keyword/builtin: ${m && m[0]}`);
  }
});

test('Roku Persian/local libraries: clean episode titles, audiobook CW filter, and fallback art hooks', () => {
  const utils = read('clients/roku/source/TriboonUtils.brs');
  const main = read('clients/roku/components/MainScene.brs');
  const xml = read('clients/roku/components/MainScene.xml');
  assert.match(utils, /function TriboonCleanLocalEpisodeTitle\(/);
  assert.match(utils, /vod=1&noPad=1&audioSafe=1&fmt=ts/);
  assert.match(main, /TriboonCleanLocalEpisodeTitle\(/);
  assert.match(main, /Left\(wkRaw,\s*10\)\s*=\s*"audiobook:"/);
  assert.match(main, /seasonFirstEps/);
  assert.match(xml, /id="detailOverview"[^>]*width="640"/);
});

test('Roku VOD HLS audio fix: server supports fmt=ts MPEG-TS segments without breaking fMP4 default', () => {
  const { fullTimelinePlaylist } = require('../server/jellyfin-api');
  const tsSample = '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.000,\nseg00000.ts\n';
  const tsFull = fullTimelinePlaylist(tsSample, 10, 2, 'ts');
  assert.match(tsFull, /seg00000\.ts/);
  assert.match(tsFull, /seg00004\.ts/);
  assert.doesNotMatch(tsFull, /\.m4s/);
  assert.match(tsFull, /#EXT-X-ENDLIST/);

  const m4sSample = '#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.000,\nseg00000.m4s\n';
  const m4sFull = fullTimelinePlaylist(m4sSample, 10, 2);
  assert.match(m4sFull, /seg00004\.m4s/);
  assert.doesNotMatch(m4sFull, /\.ts/);

  const transcodeSrc = read('server/transcode.js');
  const serverSrc = read('server/index.js');
  assert.match(transcodeSrc, /segmentType\s*=\s*'fmp4'/);
  assert.match(transcodeSrc, /isTs\s*\?\s*'mpegts'\s*:\s*'fmp4'/);
  assert.match(serverSrc, /ctx\.url\.searchParams\.get\('fmt'\)\s*===\s*'ts'/);
  assert.match(serverSrc, /video\/mp2t/);
});

test('Roku video player HUD: Lucide control icons, scrub bar, and track pickers exist', () => {
  const xml = read('clients/roku/components/MainScene.xml');
  const brs = read('clients/roku/components/MainScene.brs');
  for (const icon of ['ic-rew.png', 'ic-pause.png', 'ic-play.png', 'ic-fwd.png', 'ic-cc.png', 'ic-audio.png', 'ic-back.png', 'hud-btn-idle.png', 'hud-btn-focus.png', 'hud-bar-track.png', 'hud-bar-fill.png', 'player-hud-scrim.png']) {
    assert.ok(fs.existsSync(path.join(root, 'clients/roku/images/ui', icon)), `missing player HUD asset: ${icon}`);
  }
  assert.match(xml, /id="playerControls"/);
  assert.match(xml, /id="playerScrubGroup"/);
  assert.match(xml, /enableUI="false"/);
  assert.match(brs, /sub showPlayerHud\(/);
  assert.match(brs, /sub onPlayerHudButton\(/);
  assert.match(brs, /sub openPlayerTrackPicker\(/);
});

test('Roku Detail parity: Cast, More Like This, Trailer, Watchlist, 1080p/4K toggle, and Wyzie SRT captions', () => {
  const utils = read('clients/roku/source/TriboonUtils.brs');
  const xml = read('clients/roku/components/MainScene.xml');
  const brs = read('clients/roku/components/MainScene.brs');
  const transcodeSrc = read('server/transcode.js');
  const serverSrc = read('server/index.js');

  assert.match(utils, /function TriboonDeviceSupports4k\(/);
  assert.match(utils, /function TriboonPickBestTrailer\(/);
  assert.match(utils, /function TriboonBuildSubtitleTracks\(/);
  assert.match(xml, /id="detailExtraRows"/);
  assert.match(xml, /id="detailBtn4"/);
  assert.match(brs, /append_to_response=credits,release_dates,recommendations,similar,videos/);
  assert.match(brs, /sub buildDetailExtraRows\(/);
  assert.match(brs, /sub toggleDetailWatchlist\(/);
  assert.match(brs, /sub startTrailerPlayback\(/);
  assert.match(brs, /\/api\/watchlist/);
  assert.match(brs, /\/api\/trailer\//);
  assert.match(brs, /preferResolutionRank:\s*m\.qualityPref/);
  assert.match(brs, /content\.SubtitleTracks\s*=/);
  assert.match(transcodeSrc, /isTs && !transcodeVideo \? \['-c:v', 'copy'\]/);
  assert.match(serverSrc, /function sendSubtitleText\(/);
  assert.match(serverSrc, /application\/x-subrip/);
});

test('Roku Live TV Guide: two-pane Categories + Channel/Now/Next EPG grid with 64-bit epoch ms parsing', () => {
  const utils = read('clients/roku/source/TriboonUtils.brs');
  const xml = read('clients/roku/components/MainScene.xml');
  const brs = read('clients/roku/components/MainScene.brs');
  const catXml = read('clients/roku/components/GuideCatItem.xml');
  const catBrs = read('clients/roku/components/GuideCatItem.brs');
  const rowXml = read('clients/roku/components/GuideRowItem.xml');
  const rowBrs = read('clients/roku/components/GuideRowItem.brs');

  assert.match(utils, /function TriboonEpochMsToSec\(/);
  assert.match(utils, /function TriboonFormatClockMs\(/);
  assert.match(utils, /function TriboonExtractGuideNowNext\(/);
  assert.match(utils, /1000\.0#/);
  assert.match(xml, /id="liveGuideView"/);
  assert.match(xml, /id="liveCatList"[^>]*itemComponentName="GuideCatItem"/);
  assert.match(xml, /id="liveGuideList"[^>]*itemComponentName="GuideRowItem"/);
  assert.match(brs, /\/api\/iptv\/guide\?chs=/);
  assert.match(brs, /sub selectLiveGuideCategory\(/);
  assert.match(brs, /sub handleIptvGuide\(/);
  assert.match(catXml, /id="listHasFocus"/);
  assert.match(catBrs, /observeField\("isSelected"/);
  assert.match(rowXml, /id="nowProgFill"/);
  assert.match(rowXml, /id="favStar"/);
  assert.match(rowBrs, /observeField\("epgRev"/);
});

test('Roku full parity: IPTV favorites, channel search, live EPG HUD, unified search, next episode, sources picker, and CW removal', () => {
  const xml = read('clients/roku/components/MainScene.xml');
  const brs = read('clients/roku/components/MainScene.brs');

  for (const icon of ['ic-star.png', 'ic-refresh.png', 'ic-next.png']) {
    assert.ok(fs.existsSync(path.join(root, 'clients/roku/images/ui', icon)), `missing parity icon: ${icon}`);
  }
  assert.match(xml, /id="playerEpgLine"/);
  assert.match(xml, /id="hudBtn6"/);
  assert.match(brs, /sub toggleLiveChannelFav\(/);
  assert.match(brs, /\/api\/iptv\/fav/);
  assert.match(brs, /sub applyLiveChannelSearch\(/);
  assert.match(brs, /sub updateLivePlayerEpgLine\(/);
  assert.match(brs, /sub recallLastLiveChannel\(/);
  assert.match(brs, /sub reloadOrSwitchLiveStream\(/);
  assert.match(brs, /sub renderUnifiedSearchResults\(/);
  assert.match(brs, /"Local Libraries & Files"/);
  assert.match(brs, /"Live TV Channels"/);
  assert.match(brs, /sub playNextEpisode\(/);
  assert.match(brs, /sub openSourcesPicker\(/);
  assert.match(brs, /sub handleSourcesSearch\(/);
  assert.match(brs, /remove:\s*true/);
  assert.match(xml, /id="seasonTabs"[^>]*itemComponentName="SeasonTabItem"/);
  assert.match(brs, /sub populateSeasonTabs\(/);
  assert.match(brs, /sub selectSeasonByIndex\(/);
  const seasonXml = read('clients/roku/components/SeasonTabItem.xml');
  const seasonBrs = read('clients/roku/components/SeasonTabItem.brs');
  assert.match(seasonXml, /id="tabAccent"/);
  assert.match(seasonBrs, /observeField\("isSelected"/);
  assert.match(xml, /id="browseFilterBar"/);
  assert.match(brs, /sub openCatalogFilterPicker\(/);
  assert.match(brs, /sub loadCatalogTabRows\(/);
  assert.match(brs, /\/api\/tmdb\/discover\//);
  assert.match(brs, /\/api\/tmdb\/genre\/movie\/list/);
  assert.match(brs, /\/api\/tmdb\/genre\/tv\/list/);
  assert.ok(fs.existsSync(path.join(root, 'clients/roku/images/ui', 'ic-check.png')), 'missing ic-check.png');
  assert.match(read('clients/roku/components/PosterItem.xml'), /id="watchedBadge"/);
  assert.match(read('clients/roku/components/EpisodeItem.xml'), /id="watchedBadge"/);
  assert.match(xml, /id="filterBtn2"/);
  assert.match(brs, /sub ingestWatchRows\(/);
  assert.match(brs, /sub addWatchedCatalogGridItems\(/);
  assert.match(brs, /sub toggleSeasonWatched\(/);
  assert.match(brs, /\/api\/watch\/bulk/);
  for (const icon of ['ic-sources.png', 'ic-bookmark.png', 'ic-trailer.png', 'detail-icon-idle.png', 'detail-icon-focus.png', 'seg-pill-idle.png', 'seg-pill-focus.png', 'seg-half-idle.png', 'seg-half-focus.png']) {
    assert.ok(fs.existsSync(path.join(root, 'clients/roku/images/ui', icon)), `missing detail icon bar asset: ${icon}`);
  }
  assert.match(xml, /id="detailQualitySeg"/);
  assert.match(brs, /function isCurrentDetailWatched\(/);
  assert.match(brs, /sub updateDetailFocusHint\(/);
  assert.match(xml, /id="navTab11"/);
  assert.match(brs, /sub rebuildSidebarWithLibraries\(/);
  assert.match(brs, /sub loadLibraryTabRows\(/);
  assert.match(brs, /sub handleLibraryViewPage\(/);
  assert.match(brs, /function isCatalogTabKey\(/);
  // Fixed vertical focus keeps the last row 100% unclipped on Home/Movies/TV/Libraries/Detail
  assert.match(xml, /id="browseRows"[\s\S]*?vertFocusAnimationStyle="fixedFocus"/);
  assert.match(xml, /id="browseGrid"[\s\S]*?numColumns="7"[\s\S]*?vertFocusAnimationStyle="fixedFocus"/);
  assert.match(xml, /id="episodeRows"[\s\S]*?vertFocusAnimationStyle="fixedFocus"/);
  assert.match(xml, /id="detailExtraRows"[\s\S]*?vertFocusAnimationStyle="fixedFocus"/);
  assert.match(xml, /id="heroBackdropTimer"/);
  assert.match(read('clients/roku/components/PosterItem.xml'), /id="gridHasFocus"/);
  // Browser-style continuous vertical poster grid with infinite scroll + debounced backdrop speed optimization
  assert.match(brs, /sub fetchMoreDiscoverPages\(/);
  assert.match(brs, /sub appendReadyDiscoverGridItems\(/);
  assert.match(brs, /sub onBrowseGridItemFocused\(/);
  assert.match(brs, /sub onHeroBackdropTick\(/);
  assert.match(brs, /function continueWatchingIdentityFor\(/);
  assert.match(brs, /m\.browseRows\.jumpToRowItem\s*=\s*\[0,\s*0\]/);
  assert.ok(fs.existsSync(path.join(root, 'clients/roku/images/ui', 'spinner-ring.png')), 'missing spinner-ring.png');
  assert.match(xml, /id="playerLoading"[\s\S]*?id="playerSpinnerAnim"/);
  assert.match(brs, /sub showPlaybackSpinner\(/);
  assert.match(brs, /sub hidePlaybackSpinner\(/);
});

test('Roku 1-command local packager: builds POSIX zip and signs .pkg over HTTP Digest Auth', async () => {
  const http = require('node:http');
  const os = require('node:os');
  const crypto = require('node:crypto');
  const packager = require('../clients/roku/scripts/package-roku');
  const pkgJson = JSON.parse(read('package.json'));
  assert.strictEqual(pkgJson.scripts['release:roku'], 'node clients/roku/scripts/package-roku.js');

  // 1. POSIX zip verification (forward slashes only, excludes store poster, includes core files)
  const { buffer: zipBuf, entries } = packager.buildRokuZipBuffer();
  assert.ok(zipBuf.length > 10000, 'zip buffer should be populated');
  assert.strictEqual(zipBuf.readUInt32LE(0), 0x04034b50, 'valid ZIP local file header magic');
  const rels = entries.map((e) => e.rel);
  assert.ok(rels.every((r) => !r.includes('\\')), 'all ZIP paths use POSIX forward slashes');
  assert.ok(rels.includes('manifest') && rels.includes('source/main.brs') && rels.includes('components/MainScene.xml'));
  assert.ok(rels.includes('images/ui/spinner-ring.png'));
  assert.ok(!rels.includes('images/icon-store-540x405.png'), 'store-only 540x405 icon excluded from channel zip');

  // 2. Digest challenge parser & RFC 2617 response calculation
  const ch = packager.parseDigestChallenge('Digest realm="rokudev", nonce="abc123", qop="auth", algorithm=MD5');
  assert.deepStrictEqual(ch, { realm: 'rokudev', nonce: 'abc123', qop: 'auth', algorithm: 'MD5' });
  const hdr = packager.buildDigestAuthHeader({
    challenge: ch, username: 'rokudev', password: 'secret', method: 'POST', uri: '/plugin_install', cnonce: 'deadbeef',
  });
  assert.match(hdr, /^Digest username="rokudev", realm="rokudev", nonce="abc123", uri="\/plugin_install", response="[0-9a-f]{32}", algorithm=MD5, qop=auth, nc=00000001, cnonce="deadbeef"$/);

  // 3. End-to-end mock Roku device with HTTP Digest Auth
  const nonce = 'testnonce42';
  const expectedDevPass = 'dev-pass-99';
  const expectedSignPass = 'sign-key-77';
  const fakePkgBytes = Buffer.from('ROKU_SIGNED_PKG_TEST_PAYLOAD_0123456789');
  const verifyDigest = (req) => {
    const auth = String(req.headers.authorization || '');
    if (!auth.startsWith('Digest ')) return false;
    const cnonceM = /cnonce="([^"]+)"/.exec(auth);
    const respM = /response="([^"]+)"/.exec(auth);
    if (!cnonceM || !respM) return false;
    const want = packager.buildDigestAuthHeader({
      challenge: { realm: 'rokudev', nonce, qop: 'auth' },
      username: 'rokudev', password: expectedDevPass, method: req.method, uri: req.url, cnonce: cnonceM[1],
    });
    const wantResp = /response="([^"]+)"/.exec(want)[1];
    return crypto.timingSafeEqual(Buffer.from(respM[1]), Buffer.from(wantResp));
  };

  let installedArchiveSeen = false;
  const srv = http.createServer((req, res) => {
    if (!verifyDigest(req)) {
      res.writeHead(401, { 'WWW-Authenticate': `Digest realm="rokudev", nonce="${nonce}", qop="auth"` });
      return res.end('Unauthorized');
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      if (req.method === 'POST' && req.url === '/plugin_install') {
        installedArchiveSeen = body.includes(Buffer.from('name="archive"')) && body.includes(Buffer.from('PK\x03\x04'));
        res.writeHead(200, { 'Content-Type': 'text/html' });
        return res.end('<html><body>Install Success</body></html>');
      }
      if (req.method === 'POST' && req.url === '/plugin_package') {
        const text = body.toString('utf8');
        if (!text.includes(expectedSignPass)) {
          res.writeHead(200, { 'Content-Type': 'text/html' });
          return res.end('<html><body><font color="red">Invalid signing password</font></body></html>');
        }
        res.writeHead(200, { 'Content-Type': 'text/html' });
        return res.end('<html><body><a href="pkgs/12345.pkg">12345.pkg</a></body></html>');
      }
      if (req.method === 'GET' && req.url === '/pkgs/12345.pkg') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        return res.end(fakePkgBytes);
      }
      res.writeHead(404);
      res.end('Not Found');
    });
  });

  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-roku-pkg-'));
  try {
    const out = await packager.packageRoku({
      host: `127.0.0.1:${port}`,
      user: 'rokudev',
      devPass: expectedDevPass,
      signingPass: expectedSignPass,
      outDir: tmpOut,
      open: false,
      ecpPort: 0,
    });
    assert.strictEqual(installedArchiveSeen, true, 'sideloaded multipart zip reached /plugin_install');
    assert.strictEqual(out.version, pkgJson.version);
    assert.ok(fs.existsSync(out.zipPath) && fs.existsSync(`${out.zipPath}.sha256`));
    assert.ok(fs.existsSync(out.pkgPath) && fs.existsSync(`${out.pkgPath}.sha256`));
    assert.deepStrictEqual(fs.readFileSync(out.pkgPath), fakePkgBytes, 'downloaded signed .pkg bytes match');

    await assert.rejects(
      () => packager.packageRoku({
        host: `127.0.0.1:${port}`, user: 'rokudev', devPass: 'wrong', signingPass: expectedSignPass,
        outDir: tmpOut, open: false, ecpPort: 0,
      }),
      /HTTP 401/,
    );
    await assert.rejects(
      () => packager.packageRoku({
        host: `127.0.0.1:${port}`, user: 'rokudev', devPass: expectedDevPass, signingPass: 'bad-sign',
        outDir: tmpOut, open: false, ecpPort: 0,
      }),
      /Invalid signing password/,
    );
  } finally {
    srv.close();
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
});

test('Roku left-menu customization: reorder, hide/unhide, reset, sidebar * options, and /api/me/prefs sync', () => {
  const xml = read('clients/roku/components/MainScene.xml');
  const brs = read('clients/roku/components/MainScene.brs');
  assert.match(xml, /id="menuEditorOverlay"/);
  assert.match(xml, /id="menuEditorList"/);
  assert.match(xml, /id="menuEditorStatus"/);
  assert.match(xml, /id="sidebarMoreUp"/);
  assert.match(xml, /id="sidebarMoreDown"/);
  assert.match(xml, /id="sidebarCustomizeHint"/);
  for (const icon of ['ic-discover.png', 'ic-calendar.png', 'ic-kids.png']) {
    const rel = `clients/roku/images/ui/${icon}`;
    assert.ok(fs.existsSync(path.join(root, rel)), `missing sidebar icon: ${rel}`);
    assert.deepStrictEqual(pngSize(rel), { width: 64, height: 64 });
  }
  assert.match(brs, /sub fetchProfilePrefs\(\)/);
  assert.match(brs, /\/api\/me\/prefs\?profile=/);
  assert.match(brs, /apiRequest\("save_profile_prefs",\s*"POST",\s*"\/api\/me\/prefs"/);
  assert.match(brs, /function moveMenuKeyInOrder\(/);
  assert.match(brs, /function toggleMenuKeyHidden\(/);
  assert.match(brs, /sub resetMenuPrefsToDefault\(\)/);
  assert.match(brs, /sub openMenuEditor\(/);
  assert.match(brs, /action:\s*"customize_menu"/);
  assert.match(brs, /act:\s*"menu_move_up"/);
  assert.match(brs, /act:\s*"menu_hide"/);
  assert.match(brs, /if menuKey = "home" or menuKey = "account" then return false/, 'Home and Account stay protected from being hidden');
  assert.match(brs, /key:\s*"watchlist"[\s\S]*key:\s*"discover"[\s\S]*key:\s*"calendar"[\s\S]*key:\s*"kids"/);
  assert.match(brs, /sub loadDiscoverTab\(/);
  assert.match(brs, /sub loadCalendarTab\(/);
  assert.match(brs, /sub handleWatchlistTab\(/);
  assert.match(brs, /function isGridTabKey\(/);
  assert.match(brs, /m\.navScrollOffset/);
});

test('Roku audit regressions: spinner deadlock fix, 4K check, VRAM cleanup, task cancellation, EPG TTL, and Kids genres', () => {
  const utils = read('clients/roku/source/TriboonUtils.brs');
  const xml = read('clients/roku/components/MainScene.xml');
  const brs = read('clients/roku/components/MainScene.brs');

  // 1) 4K detection must check display resolution alongside HEVC Main10 L5.1 (not bare hevc on 1080p Express)
  assert.match(utils, /disp = di\.GetDisplaySize\(\)/);
  assert.match(utils, /Profile:\s*"main10",\s*Level:\s*"5\.1"/);
  assert.doesNotMatch(utils, /hevcInfo = di\.CanDecodeVideo\(\{\s*Codec:\s*"hevc"\s*\}\)/);

  // 2) playerLoadingBg bounded to 960x540 in XML and cleared on hidePlaybackSpinner()
  assert.match(xml, /id="playerLoadingBg"[^>]*loadWidth="960"[^>]*loadHeight="540"/);
  assert.match(brs, /sub hidePlaybackSpinner\(\)[\s\S]*?m\.playerLoadingBg\.uri = ""/);

  // 3) startNativeVideo clears m.videoSwitching = false BEFORE assigning m.videoPlayer.content so instant errors are never dropped
  assert.match(brs, /sub startNativeVideo\([\s\S]*?m\.videoPlayer\.control = "stop"\s*\r?\n\s*m\.videoSwitching = false/);

  // 4) Task lifecycle hygiene, tab cancellation, session cache wipe, EPG TTL, and play_tracks seq guard
  assert.match(brs, /sub cancelTabTasks\(\)/);
  assert.match(brs, /sub clearUserSessionCaches\(\)/);
  assert.match(brs, /oldTask\.unobserveField\("response"\)/);
  assert.match(brs, /function isLiveGuideCacheFresh\(/);
  assert.match(brs, /sub putLiveGuideCache\(/);
  assert.match(brs, /"play_tracks_" \+ m\.activePlaySeq\.ToStr\(\)/);

  // 5) Kids genre filter, rawNextTitle no double-shaping, profile Back guard, and URI-encoded profileId
  assert.match(brs, /else if m\.activeTab = "kids"\s*\r?\n\s*kidsGenres = \[/);
  assert.match(brs, /rawNextTitle:/);
  assert.match(brs, /else if m\.activeView = "profiles"\s*\r?\n\s*if m\.pickedProfileThisSession/);
  assert.doesNotMatch(brs, /"\/api\/watch\?profile=" \+ m\.profileId\s*,/);
});

test('Roku audit Round 2: PIN verification, x-triboon-profile & IPTV _pf, 3-way calendar queue, HD w780 backdrops, UA 3.6, local show watchlist key', () => {
  const taskXml = read('clients/roku/components/TriboonApiTask.xml');
  const taskBrs = read('clients/roku/components/TriboonApiTask.brs');
  const brs = read('clients/roku/components/MainScene.brs');

  assert.match(taskXml, /id="profileProof"/);
  assert.match(taskBrs, /User-Agent", "TriboonRoku\/3\.6"/);
  assert.match(taskBrs, /AddHeader\("x-triboon-profile", m\.top\.profileProof\)/);
  assert.match(brs, /"\/api\/me\/profiles\/" \+ pid\.EncodeUriComponent\(\) \+ "\/verify"/);
  assert.match(brs, /function iptvProfileParam\(\) as String/);
  assert.match(brs, /sub pumpCalendarTvQueue\(\)[\s\S]{0,200}m\.calendarTvActive < 3/);
  assert.match(brs, /function backdropImgSize\(\) as String[\s\S]{0,120}"w780"/);
  assert.match(brs, /else if m\.detailContext\.kind = "local_show"[\s\S]{0,180}"tmdb:tv:"/);
});

test('Roku Issue #88 guard: server advertises hlsTs and Roku detects pre-v3.6.11 servers to avoid silent fMP4 HLS', () => {
  const serverSrc = read('server/index.js');
  const utils = read('clients/roku/source/TriboonUtils.brs');
  const brs = read('clients/roku/components/MainScene.brs');
  const xml = read('clients/roku/components/MainScene.xml');

  // Server advertises MPEG-TS HLS capability explicitly on /api/server
  assert.match(serverSrc, /hlsTs:\s*true/);

  // Roku parses hlsTs capability + >= 3.6.11 semver fallback
  assert.match(utils, /function TriboonServerSupportsHlsTs\(/);
  assert.match(utils, /if serverInfo\.hlsTs = true then return true/);
  assert.match(utils, /return pat >= 11/);

  // TriboonOrderedVodStreams accepts allowHlsTs and skips fMP4 HLS as candidate #1 when false
  assert.match(utils, /function TriboonOrderedVodStreams\(baseOrigin as String, playRes as Object, startSec as Integer, allowHlsTs = true as Boolean\)/);
  assert.match(utils, /if allowHlsTs and playRes\.hlsUrl <> invalid/);
  assert.match(utils, /if not allowHlsTs and playRes\.streamUrl <> invalid/);

  // MainScene queries /api/server on startup & connect, forwards allowHlsTs, and surfaces upgrade hint in Audio dialog
  assert.match(brs, /apiRequest\("server_info", "GET", "\/api\/server"/);
  assert.match(brs, /else if tag = "server_info"\s*\r?\n\s*handleServerInfo\(res\)/);
  assert.match(brs, /TriboonOrderedVodStreams\(m\.serverUrl, res\.data, startSec, allowHlsTs\)/);
  assert.match(brs, /predates Roku MPEG-TS audio HLS \(v3\.6\.11\+\)/);

  // Account browseStatus positioned above browseRows so it does not overlap row titles
  assert.match(xml, /id="browseStatus"[^>]*translation="\[144, 224\]"/);
});

test('Roku Issue #89 guard: MarkupGrid OK selection does not bubble into Detail Play S1 E1 and seasons/episodes survive player transitions', () => {
  const brs = read('clients/roku/components/MainScene.brs');

  // Guard state & helper initialized in MainScene
  assert.match(brs, /m\.suppressNextOk = false/);
  assert.match(brs, /m\.suppressOkTimer = CreateObject\("roTimespan"\)/);
  assert.match(brs, /sub markListSelectionGuard\(\)/);

  // Every grid/list item-selection handler arms the guard before changing view or focus
  assert.match(brs, /sub onBrowseGridItemSelected\(\)[\s\S]{0,360}markListSelectionGuard\(\)/);
  assert.match(brs, /sub onBrowseItemSelected\(\)[\s\S]{0,360}markListSelectionGuard\(\)/);
  assert.match(brs, /sub onSeasonTabSelected\(\)[\s\S]{0,220}markListSelectionGuard\(\)/);
  assert.match(brs, /sub onEpisodeItemSelected\(\)[\s\S]{0,220}markListSelectionGuard\(\)/);
  assert.match(brs, /sub onLiveGuideRowSelected\(\)[\s\S]{0,360}markListSelectionGuard\(\)/);

  // onKeyEvent swallows a bubbled OK press within the short transition window and clears on any other key
  assert.match(brs, /function onKeyEvent\(key as String, press as Boolean\) as Boolean[\s\S]{0,700}if key = "OK"[\s\S]{0,260}m\.suppressOkTimer\.TotalMilliseconds\(\) < 280[\s\S]{0,60}return true/);

  // Async detail/season/local-episode handlers still populate seasonTabs & episodeRows even if activeView became player
  assert.match(brs, /sub handleTmdbDetail\(res as Object\)\s*\r?\n\s*if \(m\.activeView <> "detail" and m\.activeView <> "player"\)/);
  assert.match(brs, /sub handleTmdbSeason\(res as Object\)\s*\r?\n\s*if \(m\.activeView <> "detail" and m\.activeView <> "player"\)/);
  assert.match(brs, /sub handleLocalShowEpisodes\(res as Object\)\s*\r?\n\s*if \(m\.activeView <> "detail" and m\.activeView <> "player"\)/);
});

test('Roku Issue #89 follow-up: fast TS HLS startup, codec auto-transcode, premature-finish guard, and end-to-end failure logs', () => {
  const { tsVideoCopyUnsafe } = require('../server/transcode');
  const transcodeSrc = read('server/transcode.js');
  const serverSrc = read('server/index.js');
  const utils = read('clients/roku/source/TriboonUtils.brs');
  const brs = read('clients/roku/components/MainScene.brs');

  // 1. tsVideoCopyUnsafe keeps standard 8-bit H.264 & supported HEVC on zero-CPU copy
  assert.strictEqual(tsVideoCopyUnsafe({ codec: 'h264', bitDepth: 8 }, 'CSI.S01E01.1080p.WEB-DL.x264.mkv', { hevc: true }), false);
  assert.strictEqual(tsVideoCopyUnsafe({ codec: 'hevc', bitDepth: 10 }, 'Supernatural.S15E01.2160p.HEVC.mkv', { hevc: true }), false);
  assert.strictEqual(tsVideoCopyUnsafe(null, 'Supernatural.S01E01.1080p.BluRay.x264.mkv', { hevc: true }), false);

  // 2. tsVideoCopyUnsafe flags legacy/non-Roku-TS codecs (XviD/MPEG-4, VC-1, VP9, AV1, MPEG-2, Hi10P, unsupported HEVC)
  assert.strictEqual(tsVideoCopyUnsafe({ codec: 'mpeg4', bitDepth: 8 }, 'CSI.S01E01.mkv', { hevc: true }), true);
  assert.strictEqual(tsVideoCopyUnsafe({ codec: 'vc1', bitDepth: 8 }, 'CSI.S02E05.mkv', { hevc: true }), true);
  assert.strictEqual(tsVideoCopyUnsafe({ codec: 'vp9', bitDepth: 8 }, 'Show.S01E01.mkv', { hevc: true }), true);
  assert.strictEqual(tsVideoCopyUnsafe({ codec: 'av1', bitDepth: 8 }, 'Show.S01E01.mkv', { hevc: true }), true);
  assert.strictEqual(tsVideoCopyUnsafe({ codec: 'mpeg2video', bitDepth: 8 }, 'Show.S01E01.mkv', { hevc: true }), true);
  assert.strictEqual(tsVideoCopyUnsafe({ codec: 'h264', bitDepth: 10 }, 'Anime.S01E01.mkv', { hevc: true }), true);
  assert.strictEqual(tsVideoCopyUnsafe({ codec: 'hevc', bitDepth: 10 }, 'Show.S01E01.mkv', { hevc: false }), true);
  assert.strictEqual(tsVideoCopyUnsafe(null, 'CSI.S01E01.DVDRip.XviD-FOO.avi', { hevc: true }), true);
  assert.strictEqual(tsVideoCopyUnsafe(null, 'Supernatural.S01E01.Hi10P.mkv', { hevc: true }), true);
  assert.strictEqual(tsVideoCopyUnsafe(null, 'Show.S01E01.x265.mkv', { hevc: false }), true);

  // 3. Server MPEG-TS HLS: bounded probesize/analyzeduration, separate vod-tc session key, fast first-GOP return,
  //    EVENT playlist for copy-remux TS (no fake 2s segments on 5-10s GOPs), and story logging for failures
  assert.match(transcodeSrc, /isTs \? \['-analyzeduration', '1000000', '-probesize', '2000000'\] : \[\]/);
  assert.match(serverSrc, /const variantKey = jellyfinPlaylist \? \(transcodeVideo \? `vod-tc\$\{height\}` : 'vod'\) : \(transcodeVideo \? `tc\$\{height\}` : 'roll'\);/);
  assert.match(serverSrc, /if \(tsSegments && realPieces >= 1\) \{[\s\S]{0,220}if \(realSec >= 4 \|\| i >= 8\) break;/);
  assert.match(serverSrc, /if \(tsSegments && jellyfinPlaylist && sess\.transcodeVideo && \/seg\\d\+\\\.ts\/\.test\(raw\)\)/);
  assert.match(serverSrc, /#EXT-X-PLAYLIST-TYPE:EVENT\\n/);
  assert.match(serverSrc, /story\.note\(ctx\.user\.id, `fail-\$\{Date\.now\(\)\.toString\(36\)\}`/);
  assert.match(serverSrc, /story\.noteMount\(vf\.id, `hls start fmt=/);
  assert.match(serverSrc, /story\.noteMount\(vf\.id, `hls playlist 504/);

  // 4. Roku client: VOD transcode Candidate 1, deferred /api/tracks until playing, premature-finish guard
  //    covers unplayed and short/unprobed durations, /api/playback-issue telemetry, and /api/play/stop cleanup
  assert.match(utils, /vod=1&noPad=1&transcode=1&height=1080&audioSafe=1&fmt=ts/);
  assert.match(utils, /function TriboonVodCandidateLabel\(/);
  assert.match(brs, /sub reportRokuPlaybackIssue\(/);
  assert.match(brs, /"\/api\/playback-issue"/);
  assert.match(brs, /"\/api\/play\/stop"/);
  assert.match(brs, /if playDur <= 60 and playPos < 45/);
  assert.match(brs, /isPrematureFinish = \(m\.videoHasPlayed <> true\) or \(errCode <> 0\)/);
  assert.match(brs, /else if st = "playing"[\s\S]{0,420}"play_tracks_" \+ m\.activePlaySeq\.ToStr\(\)/);
});

test('Roku Issue #89 follow-up integration: failed /api/play and /api/playback-issue appear in playback story, and copy-remux TS HLS serves EVENT playlist quickly', async () => {
  const os = require('node:os');
  const http = require('node:http');
  const { execFileSync } = require('node:child_process');
  const { bootServer, setupAdmin, httpJson } = require('./helpers');
  const { detectFfmpeg } = require('../server/transcode');

  const srv = await bootServer();
  const tmpMedia = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-roku-hls-'));
  try {
    const admin = await setupAdmin(srv.port);

    // 1. Failed /api/play (no indexers/providers) must now appear in Settings -> Server settings -> Logs (/api/playback-story)
    const playFail = await httpJson(srv.port, 'POST', '/api/play', {
      q: 'CSI: Crime Scene Investigation',
      mediaType: 'tv',
      season: 1,
      ep: 5,
      client: 'roku',
    }, admin);
    assert.strictEqual(playFail.status, 502);

    // 2. Roku client error beacon (/api/playback-issue) must also appear in /api/playback-story
    const issueRes = await httpJson(srv.port, 'POST', '/api/playback-issue', {
      kind: 'source',
      client: 'roku',
      title: 'Supernatural S01E02',
      detail: 'video error hls-vod-ts (1/5) code=-5 msg=timeout -> fallback',
    }, admin);
    assert.strictEqual(issueRes.status, 204);

    const story1 = await httpJson(srv.port, 'GET', '/api/playback-story', null, admin);
    assert.strictEqual(story1.status, 200);
    assert.match(story1.json.text, /CSI: Crime Scene Investigation S01E05/);
    assert.match(story1.json.text, /play failed \[roku\]/);
    assert.match(story1.json.text, /Supernatural S01E02.*\[roku\].*hls-vod-ts/);

    // 3. Real 6-second 5s-GOP H.264/AAC MKV -> local library -> Roku copy-remux MPEG-TS HLS
    const ff = detectFfmpeg();
    if (ff) {
      const clip = path.join(tmpMedia, 'TestShow.S01E01.mkv');
      execFileSync(ff.path, [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=25:duration=6',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=6',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '125', '-keyint_min', '125', '-sc_threshold', '0',
        '-c:a', 'aac', '-b:a', '128k',
        clip,
      ], { timeout: 20000, windowsHide: true });

      const { LibraryDb } = require('../server/library-db');
      const libAdd = await httpJson(srv.port, 'POST', '/api/libraries', { name: 'RokuTest', path: tmpMedia, kind: 'movie' }, admin);
      assert.strictEqual(libAdd.status, 200);
      const libId = libAdd.json.id;
      const catalog = new LibraryDb(process.env.TRIBOON_DATA);
      catalog.replaceLibrary(libId, Date.now(), [{ idx: 0, kind: 'movie', title: 'TestShow S01E01', year: 2024, file: clip, size: fs.statSync(clip).size }]);
      catalog.close();

      const locPlay = await httpJson(srv.port, 'POST', `/api/local/${libId}/0/play`, {
        client: 'roku',
        caps: { mkv: false, mp4: true, h264: true, hevc: true, aac: true, ac3: false, eac3: false, dts: false, hls: true },
      }, admin);
      assert.strictEqual(locPlay.status, 200);
      assert.ok(locPlay.json.hlsUrl, 'local play exposes hlsUrl');

      const t0 = Date.now();
      const hlsRes = await new Promise((resolve, reject) => {
        http.get(`http://127.0.0.1:${srv.port}${locPlay.json.hlsUrl}&vod=1&noPad=1&audioSafe=1&fmt=ts`, (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
        }).on('error', reject);
      });
      const elapsedMs = Date.now() - t0;
      assert.strictEqual(hlsRes.status, 200, `Roku TS HLS returned ${hlsRes.status}: ${hlsRes.body}`);
      assert.match(String(hlsRes.headers['content-type'] || ''), /mpegurl/i);
      assert.match(hlsRes.body, /#EXT-X-START:TIME-OFFSET=0,PRECISE=YES/);
      assert.match(hlsRes.body, /seg00000\.ts/);
      assert.ok(elapsedMs < 8000, `Roku TS HLS playlist should arrive rapidly (took ${elapsedMs}ms)`);

      const segMatch = hlsRes.body.match(/https?:\/\/[^\r\n]+seg00000\.ts[^\r\n]*/);
      assert.ok(segMatch, 'playlist contains full segment URL for seg00000.ts');
      const segUrl = new URL(segMatch[0]);
      const segRes = await new Promise((resolve, reject) => {
        http.get(`http://127.0.0.1:${srv.port}${segUrl.pathname}${segUrl.search}`, (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, buf: Buffer.concat(chunks) }));
        }).on('error', reject);
      });
      assert.strictEqual(segRes.status, 200);
      assert.strictEqual(segRes.headers['content-type'], 'video/mp2t');
      assert.ok(segRes.buf.length > 188 && segRes.buf[0] === 0x47, 'seg00000.ts starts with MPEG-TS 0x47 sync byte');

      const story2 = await httpJson(srv.port, 'GET', '/api/playback-story', null, admin);
      assert.match(story2.json.text, /hls start fmt=ts mode=copy audio=stereo-aac/);
    }
  } finally {
    await srv.shutdown();
    fs.rmSync(tmpMedia, { recursive: true, force: true });
  }
});

test('Roku Issue #90: inline live Search with native MiniKeyboard, ranked suggestions, and live poster grid', () => {
  const xml = read('clients/roku/components/MainScene.xml');
  const brs = read('clients/roku/components/MainScene.brs');
  const utils = read('clients/roku/source/TriboonUtils.brs');
  const sugXml = read('clients/roku/components/SearchSuggestItem.xml');
  const sugBrs = read('clients/roku/components/SearchSuggestItem.brs');

  // 1. MainScene.xml declares inline 3-pane Quiet Graphite searchView (MiniKeyboard + Suggestions + Posters)
  assert.match(xml, /<Group id="searchView"[^>]*visible="false"/);
  assert.match(xml, /<MiniKeyboard id="searchKeyboard"[^>]*showTextEditBox="true"/);
  assert.match(xml, /<MarkupList id="searchSuggestList"[^>]*itemComponentName="SearchSuggestItem"/);
  assert.match(xml, /<MarkupGrid id="searchResultsGrid"[^>]*itemComponentName="PosterItem"[^>]*vertFocusAnimationStyle="fixedFocus"/);
  assert.match(xml, /<Timer id="searchDebounceTimer"[^>]*repeat="false"/);

  // 2. SearchSuggestItem renders clean two-column title + metadata tag with Quiet Graphite focus bar
  assert.match(sugXml, /<Label id="sugTitle"/);
  assert.match(sugXml, /<Label id="sugMeta"/);
  assert.match(sugXml, /<Rectangle id="sugAccent"/);
  assert.match(sugBrs, /it\.HasField\("subLabel"\)/);
  assert.match(sugBrs, /m\.sugBg\.color = "0xEDEFF3FF"/);

  // 3. Pure ranking & formatting helpers exist in TriboonUtils.brs
  assert.match(utils, /function TriboonSearchMatchRank\(/);
  assert.match(utils, /function TriboonFormatSuggestMeta\(/);
  assert.match(utils, /function TriboonFormatSuggestLabel\(/);

  // 4. MainScene.brs opens inline searchView (no blocking modal keyboard), debounces live typing,
  //    ranks Local + TMDB + Live TV safely (null-guarding ch.idx/ch.id), and preserves Issue #89 selection guard
  assert.match(brs, /isSearchTab = \(tabKey = "search"\)[\s\S]{0,260}m\.searchView\.visible = isSearchTab/);
  assert.match(brs, /else if tabKey = "search"[\s\S]{0,900}m\.searchKeyboard\.setFocus\(true\)/);
  assert.doesNotMatch(brs, /else if tabKey = "search"[\s\S]{0,400}openKeyboardDialog\("search_query"/);
  assert.match(brs, /m\.searchKeyboard\.observeField\("text", "onSearchKeyboardTextChanged"\)/);
  assert.match(brs, /m\.searchDebounceTimer\.observeField\("fire", "onSearchDebounceTick"\)/);
  assert.match(brs, /sub onSearchKeyboardTextChanged\(\)[\s\S]{0,900}renderInstantSearchPreview\(q\)/);
  assert.match(brs, /sub onSearchDebounceTick\(\)[\s\S]{0,400}triggerLiveSearch\(q\)/);
  assert.match(brs, /sub triggerLiveSearch\(q as String\)[\s\S]{0,600}\/api\/libraries\/search\?q=/);
  assert.match(brs, /sub triggerLiveSearch\(q as String\)[\s\S]{0,800}\/api\/tmdb\/search\/multi\?query=/);
  assert.match(brs, /if ch\.idx <> invalid then chIdx = Int\(Val\(ch\.idx\.ToStr\(\)\)\)/);
  assert.match(brs, /if ch\.id <> invalid then chId = ch\.id\.ToStr\(\)/);
  assert.match(brs, /sub onSearchSuggestSelected\(\)[\s\S]{0,400}markListSelectionGuard\(\)[\s\S]{0,120}openBrowseItem\(item\)/);
  assert.match(brs, /sub onSearchResultSelected\(\)[\s\S]{0,400}markListSelectionGuard\(\)[\s\S]{0,120}openBrowseItem\(item\)/);

  // 5. D-pad transitions across Keyboard <-> Suggestions <-> Poster Grid <-> Sidebar + Back & * Clear
  assert.match(brs, /if m\.activeTab = "search" and m\.searchView <> invalid[\s\S]{0,600}m\.searchResultsGrid\.setFocus\(true\)/);
  assert.match(brs, /m\.searchLastFocusZone = "suggest"[\s\S]{0,120}m\.searchSuggestList\.setFocus\(true\)/);
  assert.match(brs, /m\.searchLastFocusZone = "results"[\s\S]{0,120}m\.searchResultsGrid\.setFocus\(true\)/);
  assert.match(brs, /m\.activeTab = "search" and m\.searchKeyboard <> invalid and \(\(m\.searchSuggestList[\s\S]{0,260}m\.searchKeyboard\.setFocus\(true\)/);
  assert.match(brs, /m\.searchKeyboard\.text = ""[\s\S]{0,160}m\.searchKeyboard\.setFocus\(true\)/);
});
