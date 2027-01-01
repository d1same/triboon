'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('Roku serializes exact API keys for stop, selected source, episode metadata, caps and progress', () => {
  const scene = read('clients/roku/components/MainScene.brs');
  const utils = read('clients/roku/source/TriboonUtils.brs');
  assert.match(scene, /task\.bodyJson = TriboonApiJson\(body\)/);
  const encode = utils.split('function TriboonApiJson(')[1].split('end function')[0];
  for (const key of ['sessionId', 'tmdbId', 'mediaType', 'profileId', 'pickKey', 'maxResolutionRank', 'preferResolutionRank', 'writerId', 'episodeTitle', 'maxHeight']) {
    assert.ok(encode.includes('"' + key + '"'), 'missing case-preserving key ' + key);
  }
  const fields = utils.split('function TriboonApiFields(')[1].split('end function')[0];
  assert.match(fields, /entries\.Push\(TriboonApiFields\(item, names\)\)/);
  assert.match(fields, /fieldName = names\[LCase\(k\)\][\s\S]+fields\[fieldName\] = TriboonApiFields\(value\[k\], names\)/);
});


test('Roku original-language picker scrolls through the shared language set, cancels on Back and resets independently of the sidebar', () => {
  const scene = read('clients/roku/components/MainScene.brs');
  const xml = read('clients/roku/components/MainScene.xml');
  const choices = scene.split('function catalogLanguageOptions()')[1].split('end function')[0];
  const options = Array.from(choices.matchAll(/\["([a-z]+)", "([^"]+)"\]/g), (m) => [m[1], m[2]]);
  const labels = Object.fromEntries(options);
  assert.strictEqual(options.length, Object.keys(labels).length);
  assert.deepStrictEqual(options[0], ['all', 'All languages']);
  assert.equal(labels.fa, 'Persian');
  assert.equal(labels.el, 'Greek');
  const web = read('web/index.html').split('const CATALOG_LANGUAGES = {')[1].split('};')[0];
  const shared = Object.fromEntries(Array.from(web.matchAll(/\b([a-z]+): '([^']+)'/g), (m) => [m[1], m[2]]));
  assert.deepStrictEqual(labels, shared, 'same language codes and labels on Roku and web-based clients');
  assert.match(xml, /<LabelList id="menuEditorList"[^>]*numRows="8"/);
  assert.match(scene, /item\.actionId = "catalog_language"\s+openMenuEditor\("catalog_language"\)/);
  const picker = scene.split('sub renderCatalogLanguageList(')[1].split('end sub')[0];
  assert.match(picker, /catalogLanguageOptions\(\)[\s\S]*?opt\[0\] = m\.catalogLanguage[\s\S]*?selected = i[\s\S]*?jumpToItem = focusIndex/);
  assert.match(scene, /sub onMenuEditorItemSelected\(\)[\s\S]*?m\.menuEditorReturnTo = "catalog_language"\s+chooseCatalogLanguage\(e\[0\]\)\s+return/);
  const remote = scene.split('function onKeyEvent(')[1].split('moveMenuEditorItem(-1)')[0];
  assert.match(remote, /if m\.menuEditorReturnTo = "catalog_language"\s+if key = "back" then closeMenuEditor\(\)\s+if key = "options" then chooseCatalogLanguage\("all"\)\s+return key <> "up" and key <> "down" and key <> "OK"/);
  assert.match(scene, /sub chooseCatalogLanguage\([\s\S]*?markListSelectionGuard\(\)[\s\S]*?applyCatalogLanguage\(code, true\)\s+closeMenuEditor\(\)/);
});

test('Roku catalog language sync is scoped, validates codes and rejects late preference and Discover responses', () => {
  const scene = read('clients/roku/components/MainScene.brs');
  const utils = read('clients/roku/source/TriboonUtils.brs');
  const normalize = scene.split('function normalizeCatalogLanguage(')[1].split('end function')[0];
  const pattern = new RegExp(normalize.match(/CreateObject\("roRegex", "([^"]+)"/)[1]);
  for (const code of ['en', 'fa', 'el', 'xx']) assert.ok(pattern.test(code));
  for (const code of ['all', 'eng', '', 'fa&include_adult=true', 'fa/../']) assert.ok(!pattern.test(code));
  assert.match(scene, /rec\.server <> m\.serverUrl or rec\.user <> m\.currentUser\.id or rec\.profile <> m\.profileId then return "all"/);
  assert.match(scene, /if not m\.catalogLanguageEdited then applyCatalogLanguage\(prefsObj\.catalogLanguage, false\)/);
  assert.match(scene, /m\.catalogLanguageEdited = true\s+apiRequest\(m\.catalogSaveTag, "POST", "\/api\/me\/prefs", \{ profile: m\.profileId, prefs: \{ catalogLanguage: code \}, writerId: m\.prefWriterId \+ "_catalog", seq: nextPrefWriteSeq\(\)/);
  assert.match(utils.split('function TriboonApiJson(')[1].split('end function')[0], /"catalogLanguage"/);
  const apply = scene.split('sub applyCatalogLanguage(')[1].split('end sub')[0];
  assert.match(apply, /m\.discoverTabSeq = m\.discoverTabSeq \+ 1\s+m\.discoverTabCache = \{\}\s+loadDiscoverTab\(\)/);
  assert.match(scene, /sub handleDiscoverTabResponse\([\s\S]*?m\.discoverTabSeq\.ToStr\(\)[\s\S]*?if Left\(tag, Len\(prefix\)\) <> prefix then return/);
  assert.match(scene, /profileRead = [^\n]+tag = m\.catalogSaveTag[\s\S]*?isSameNode\(srcNode\) then return/);
});

test('Roku filters original metadata before dedupe only on Home and Discover while keeping the default requests', () => {
  const scene = read('clients/roku/components/MainScene.brs');
  const home = scene.split('sub rebuildHomeRows()')[1].split('end sub')[0];
  const discover = scene.split('sub rebuildDiscoverRows()')[1].split('end sub')[0];
  const recommend = scene.split('sub addRecommendationRow(')[1].split('end sub')[0];
  assert.match(recommend, /if m\.catalogLanguage <> "all"[\s\S]+it\.original_language <> invalid and LCase\(it\.original_language\.ToStr\(\)\.Trim\(\)\) = m\.catalogLanguage[\s\S]*matches\.Push\(it\)[\s\S]*pageObj = \{ results: matches \}[\s\S]*addTmdbRow\(root, rowTitle, pageObj, defaultType, "all", seenIds\)/);
  assert.doesNotMatch(recommend, /audio|dubbed|subtitle/i);
  assert.match(home, /addWatchRow\(root, "Continue Watching"[\s\S]*addWatchlistRow\(root, "My Watchlist"[\s\S]*addTmdbRow\(root, [^\n]*libData/);
  for (const row of ['Trending Today', 'New Movies', 'Airing This Week', 'Popular Movies', 'Popular TV Shows']) {
    assert.ok(home.includes('addRecommendationRow(root, "' + row + '"'));
  }
  assert.strictEqual((scene.match(/^\s+addRecommendationRow\(/gm) || []).length,
    (home.match(/addRecommendationRow\(/g) || []).length + (discover.match(/addRecommendationRow\(/g) || []).length);
  assert.match(scene, /sub loadHomePopular\(\)[\s\S]*?if m\.catalogLanguage = "all"[\s\S]*?\/api\/tmdb\/movie\/popular[\s\S]*?\/api\/tmdb\/tv\/popular[\s\S]*?else\s+requestPopularByLanguage/);
  assert.match(scene, /if m\.catalogLanguage = "all" then return ""\s+return "&with_original_language=" \+ m\.catalogLanguage/);
  assert.match(discover, /root\.getChildCount\(\) = 0 and not m\.discoverTabCache\.DoesExist\("triedPopular"\) and not pendingRecommendations\(prefix\)[\s\S]*requestPopularByLanguage/);
  assert.match(scene, /sub setRecommendationContent\([\s\S]*?m\.browseHasRows = false[\s\S]*?clearBrowseHero\("Home"\)[\s\S]*?Change Original Language in Account/);
});

test('Roku Display options isolate Watchlist from Movies & TV Shows and never edit the shared sidebar', () => {
  const scene = read('clients/roku/components/MainScene.brs');
  const choices = scene.split('sub renderDisplayOptions(')[1].split('end sub')[0];
  const change = scene.split('sub toggleDisplayOption(')[1].split('end sub')[0];
  assert.match(scene, /item\.actionId = "display"\s+openMenuEditor\("display"\)/);
  assert.deepEqual([...choices.matchAll(/key: "(\w+)", label: "([^"]+)"/g)].map(m => m.slice(1)), [
    ['watchlistLayout', 'Watchlist'], ['catalogLayout', 'Movies & TV Shows'], ['browseBackdrop', 'Show backdrop'],
  ]);
  assert.match(scene, /m\.watchlistRowsMode = \(TriboonRegRead\("watchlistLayout"\) = "rows"\)/);
  assert.match(scene, /m\.catalogRowsMode = \(TriboonRegRead\("catalogLayout"\) = "rows"\)/);
  assert.match(scene, /m\.showBrowseBackdrop = \(TriboonRegRead\("browseBackdrop"\) <> "off"\)/);
  assert.match(change, /m\.watchlistRowsMode = not m\.watchlistRowsMode[\s\S]+else\s+m\.catalogRowsMode = not m\.catalogRowsMode/);
  assert.match(change, /TriboonRegWrite\(choice\.key, value\)\s+renderDisplayOptions\(idx\)/);
  assert.doesNotMatch(change, /apiRequest|loadTab|menuPrefs/i);
  assert.match(choices, /m\.menuEditorList\.jumpToItem = idx/);
  assert.match(scene, /m\.menuEditorReturnTo = "display"\s+toggleDisplayOption\(idx\)\s+return/);
  assert.match(scene, /m\.menuEditorReturnTo = "display"\s+if key = "back" then closeMenuEditor\(\)\s+return key <> "up" and key <> "down" and key <> "OK"/);
  assert.match(scene, /m\.menuEditorOpen and \(m\.menuEditorReturnTo = "sidebar" or m\.menuEditorReturnTo = "account"\) then renderMenuEditorList/);
});

test('Roku full-screen grid and one-row layout fit the filters, poster labels and focus rings within the HD scene', () => {
  const scene = read('clients/roku/components/MainScene.brs');
  const grid = read('clients/roku/components/MainScene.xml').match(/<MarkupGrid id="browseGrid"[^>]+>/)[0];
  const layout = scene.split('sub applyBrowseDisplay(')[1].split('end sub')[0];
  assert.match(layout, /catalog = \(tabKey = "movies" or tabKey = "tv"\)/);
  assert.match(layout, /if Left\(tabKey, 4\) = "lib:" then catalog = isLocalLibraryMeta\(getLibraryMetaByTab\(tabKey\)\)/);
  assert.match(layout, /custom = \(tabKey = "watchlist" or catalog\)/);
  assert.match(layout, /m\.rowsMode = \(tabKey = "watchlist" and m\.watchlistRowsMode\) or \(catalog and m\.catalogRowsMode\)/);
  assert.doesNotMatch(layout, /jumpToItem|\.content =|setFocus/);
  assert.match(scene, /m\.browseGrid\.content = CreateObject\("roSGNode", "ContentNode"\)[\s\S]{0,1250}applyBrowseDisplay\(tabKey\)/);
  assert.equal(scene.match(/^\s+applyBrowseDisplay\(/gm).length, 1, 'detail return preserves the focused grid');
  const [, width, height] = grid.match(/itemSize="\[(\d+), (\d+)\]"/).map(Number);
  const gap = Number(grid.match(/itemSpacing="\[0, (\d+)\]"/)[1]);
  const [compact, normal] = layout.split('if compact')[1].split(/\n    else\r?\n/);
  const [fhd, hd] = compact.split('if fullHdBrowseGrid()')[1].split(/\n        else\r?\n/);
  const [strip, standard] = normal.split('if m.rowsMode')[1].split(/\n        else\r?\n/);
  const card = read('clients/roku/components/PosterItem.xml');
  const titleSize = Number(card.match(/id="titleLabel"[\s\S]*?<Font[^>]+size="(\d+)"/)[1]);
  for (const [body, dims, expected] of [[compact, fhd, [9, 3]], [compact, hd, [6, 2]], [strip, normal, [7, 1]], [standard, normal, [7, 2]]]) {
    const columns = Number(dims.match(/\.numColumns = (\d+)/)[1]);
    const rows = Number((body === compact ? dims : body).match(/\.numRows = (\d+)/)[1]);
    const [, sx, sy] = dims.match(/\.scale = \[([\d.]+), ([\d.]+)\]/).map(Number);
    const [, x, y] = body.match(/browseGrid\.translation = \[(\d+), (\d+)\]/).map(Number);
    const filterY = Number(body.match(/browseFilterBar\.translation = \[\d+, (\d+)\]/)[1]);
    assert.deepEqual([columns, rows], expected);
    assert.ok(filterY + 48 < y, 'filters cannot cover the first row');
    assert.ok(x + sx * (columns * width + 6) < 1850, 'rightmost focus glow fits');
    assert.ok(y + sy * (rows * height + (rows - 1) * gap) < 1060, 'bottom title fits');
    if (body === compact) {
      const displayScale = dims === hd ? 720 / 1080 : 1;
      assert.ok(titleSize * sy * displayScale >= 14, 'poster titles retain readable size after Roku downscaling');
      assert.ok(210 * sx * displayScale >= 160, 'poster faces remain large enough');
    }
  }
  assert.match(layout, /m\.browsePageSize = m\.browseGrid\.numColumns \* 3\s+if custom then m\.browsePageSize = m\.browseGrid\.numColumns \* m\.browseGrid\.numRows/);
  assert.match(scene, /nearEnd = \(idx >= totalItems - m\.browsePageSize\)/);
  assert.match(scene, /if nearEnd and m\.watchlistCursor < m\.watchlistView\.Count\(\)\s+appendWatchlistBatch/);
  assert.match(scene, /if nearEnd\s+fetchMoreDiscoverPages\(2\)/);
});

test('Roku uses the graphics layer for grid density, independent of 4K playback capability', () => {
  const scene = read('clients/roku/components/MainScene.brs');
  const density = scene.split('function fullHdBrowseGrid()')[1].split('end function')[0];
  assert.match(read('clients/roku/manifest'), /^ui_resolutions=fhd\s*$/m);
  assert.match(density, /ui = di\.GetUIResolution\(\)\s+if ui = invalid or ui\.width = invalid or ui\.height = invalid then return false/);
  assert.doesNotMatch(density, /GetVideoMode|CanDecodeVideo|Supports4k/i);
  const [, minWidth, minHeight] = density.match(/return ui\.width >= (\d+) and ui\.height >= (\d+)/).map(Number);
  for (const [width, height, dense] of [[1280, 720, false], [1920, 720, false], [1280, 1080, false], [1920, 1080, true]]) {
    assert.equal(width >= minWidth && height >= minHeight, dense);
  }
  assert.match(scene, /sub applyBrowseHeroItem\(item as Object\)\s+m\.browseHeroTitle\.text = item\.title/);
});

test('Roku bounds Watchlist nodes and catalog requests to the viewport and releases completed payloads', () => {
  const scene = read('clients/roku/components/MainScene.brs');
  const batch = scene.split('sub appendWatchlistBatch(')[1].split('end sub')[0];
  const fetch = scene.split('sub fetchMoreDiscoverPages(')[1].split('end sub')[0];
  const append = scene.split('sub appendReadyDiscoverGridItems(')[1].split('end sub')[0];
  assert.match(batch, /target = m\.browsePageSize \+ m\.browseGrid\.numColumns/);
  const maxBatch = Number(batch.match(/added < (\d+) and added < target/)[1]);
  const page = Number(fetch.match(/if m\.browsePageSize <= (\d+) then count = 1/)[1]);
  assert.match(fetch, /m\.discoverInflight > 0 then return[\s\S]+while sent < count and m\.discoverNextPage <= m\.discoverMaxPages/);
  for (const [columns, rows, nodes, requests] of [[9, 3, 36, 2], [6, 2, 18, 1], [7, 1, 14, 1]]) {
    const visible = columns * rows;
    assert.equal(Math.min(maxBatch, visible + columns), nodes);
    assert.equal(Math.ceil(visible / page), requests);
    assert.equal(nodes - visible, columns, 'first focus does not immediately append a second batch');
  }
  assert.match(append, /if not m\.discoverRenderedPages\.DoesExist\(ps\)[\s\S]*if not m\.discoverCache\.DoesExist\(ps\) then exit while[\s\S]*appendTmdbItemToParent[\s\S]*m\.discoverRenderedPages\[ps\] = true\s+m\.discoverCache\.Delete\(ps\)/);
  assert.match(scene, /if totalCount < m\.browsePageSize and not m\.discoverDone and m\.discoverInflight = 0/);
  assert.match(scene, /else if m\.activeTab = "movies" or m\.activeTab = "tv"[\s\S]{0,240}m\.discoverDone = true/);
  assert.match(read('clients/roku/components/PosterItem.brs'), /if item = invalid[\s\S]*m\.poster\.uri = ""\s+m\.titleLabel\.text = ""[\s\S]*return\s+end if\s+m\.boundItem = item/);
});

test('Roku backdrop off blocks artwork, delayed callbacks and fallback poster loads but retains focus text', () => {
  const scene = read('clients/roku/components/MainScene.brs');
  assert.match(scene, /m\.browseBackdrop\.visible = not custom or m\.showBrowseBackdrop/);
  const clear = scene.split('sub clearBrowseHero(')[1].split('end sub')[0];
  assert.match(clear, /pendingBackdropUrl = ""[\s\S]*heroBackdropTimer\.control = "stop"[\s\S]*backdropFadeAnim\.control = "stop"[\s\S]*lastBackdropUrl = ""\s+m\.browseBackdrop\.uri = ""/);
  const hero = scene.split('sub applyBrowseHeroItem(')[1].split('end sub')[0];
  assert.match(hero, /browseHeroTitle\.text = item\.title[\s\S]*updateBrowseHeroDetails\(item\)[\s\S]*not m\.browseBackdrop\.visible then return\s+queueBrowseBackdrop\(item\)/);
  for (const handler of ['onHeroBackdropTick', 'onBrowseBackdropLoadStatus']) {
    assert.match(scene.split('sub ' + handler + '()')[1].split('end sub')[0], /^\s*if .*not m\.browseBackdrop\.visible.*then return/);
  }
  assert.equal(scene.match(/^\s+queueBrowseBackdrop\(item\)/gm).length, 1);
  assert.match(scene, /focusActiveBrowseContent\(\)\s+if useGrid then syncBrowseHeroToFocused\(\)/);
});

test('Roku Movies and TV filter changes clear stale hero text and art and route exhausted searches back to filters', () => {
  const scene = read('clients/roku/components/MainScene.brs');
  const reload = scene.split('sub loadCatalogTabRows(')[1].split('end sub')[0];
  const clear = scene.split('sub clearBrowseHero(')[1].split('end sub')[0];
  const empty = scene.split('function emptyMovieOrShowCatalog()')[1].split('end function')[0];
  const response = scene.split('sub handleDiscoverCatalogRow(')[1].split('end sub')[0];
  assert.match(reload, /m\.browseGrid\.content = CreateObject[\s\S]*if tabKey = "movies" or tabKey = "tv" then clearBrowseHero\(m\.browseSectionLabel\.text\)[\s\S]*fetchMoreDiscoverPages\(2\)/);
  assert.match(clear, /browseHeroTitle\.text = title\s+setBadges\([^\n]+, \[\]\)\s+m\.browseHeroOverview\.text = ""\s+m\.pendingBackdropUrl = ""[\s\S]*heroBackdropTimer\.control = "stop"[\s\S]*browseBackdrop\.uri = ""/);
  assert.match(empty, /if m\.activeTab <> "movies" and m\.activeTab <> "tv" then return false/);
  assert.match(empty, /not m\.browseHasRows and m\.discoverBaseQuery <> "" and m\.discoverDone and m\.discoverInflight = 0/);
  assert.match(response, /if Left\(tag, Len\(expectedPrefix\)\) <> expectedPrefix then return[\s\S]*if totalCount > 0[\s\S]*syncBrowseHeroToFocused\(\)/);
  assert.match(response, /fetchMoreDiscoverPages\(2\)[\s\S]*if emptyMovieOrShowCatalog\(\)[\s\S]*if canFocusBrowseAfterLoad\(\) then focusActiveBrowseContent\(\)/);
  const focus = scene.split('sub focusActiveBrowseContent()')[1].split('end sub')[0];
  assert.match(focus, /if emptyMovieOrShowCatalog\(\)[^\n]*\s+m\.browseFilterBar\.setFocus\(true\)\s+updateBrowseFilterBarVisuals\(true\)\s+return/);
  assert.match(scene, /if key = "back"[^\n]*emptyMovieOrShowCatalog\(\)\)\s+m\.navBar\.setFocus\(true\)/);
});

test('Roku adds late embedded subtitles to the picker without rewriting active video content', () => {
  const scene = read('clients/roku/components/MainScene.brs');
  const response = scene.split('sub handlePlayTracks(')[1].split('end sub')[0];
  assert.doesNotMatch(response, /m\.videoPlayer\.content\.\w+\s*=|m\.videoPlayer\.content\s*=[^=]/i);
  assert.match(response, /m\.playContext\.subTracks = rebasedSubs/);
  const start = scene.split('sub startNativeVideo(')[1].split('end sub')[0];
  assert.match(start, /content\.SubtitleTracks = rebasedSubs\s+m\.playContext\.boundSubCount = rebasedSubs\.Count\(\)[\s\S]*m\.videoPlayer\.content = content/);
  const pick = scene.split('sub onPlayerTrackSelected(')[1].split('end sub')[0];
  assert.match(pick, /selectedSubBase = trItem\.TrackBaseUrl[\s\S]+trackIndex >= m\.playContext\.boundSubCount\s+restartVodAt\(m\.vodCandidateIdx, vodResumePosition\(\)\)\s+return/);
  assert.match(pick, /m\.videoPlayer\.subtitleTrack = picked/);
});

test('Roku Persian captions use the bundled font on the title clock and release on track change and exit', () => {
  const scene = read('clients/roku/components/MainScene.brs');
  const xml = read('clients/roku/components/MainScene.xml');
  const renderer = read('clients/roku/components/RokuTextCaptions.brs');
  const task = read('clients/roku/components/TriboonCaptionTask.brs');
  assert.match(xml, /id="rtlCaptionText"[\s\S]*?numLines="3"[\s\S]*?Vazirmatn-Regular\.ttf/);
  assert.match(scene, /supplied\.DoesExist\(lbl\) then continue for/);
  assert.match(scene, /if m\.hudTrackMode = "cc"\s+clearRtlCaptions\(\)[\s\S]*?needsRtlCaptions\(trItem\)\s+startRtlCaptions\(trItem\)\s+return/);
  assert.match(scene, /sub releasePlaySession\(\)\s+clearRtlCaptions\(\)/);
  assert.match(renderer, /lang = "fas"[\s\S]*?lang = "ara"/);
  assert.match(renderer, /task\.url = track\.TrackBaseUrl/);
  assert.match(renderer, /state\.seq <> m\.activePlaySeq[\s\S]*?state\.task\.isSameNode\(event\.getRoSGNode\(\)\)/);
  assert.match(renderer, /clock = m\.videoPlayer\.position\s+if m\.playContext\.hlsClockZeroBased = true then clock = clock \+ m\.playContext\.hlsOffsetSec/);
  assert.match(renderer, /TriboonFormatParagraph\(state\.cues\[hi\]\.t, 52, 3\)/);
  assert.match(renderer, /suppressCaptions = false/);
  assert.match(renderer, /suppressCaptions = true/);
  assert.match(task, /if captionUrlAllowed\(origin, sourceUrl\) and not m\.top\.cancelled/);
  assert.match(task, /Len\(raw\) > 1048576/);
  assert.match(task, /cues\.Count\(\) >= 5000/);
  assert.match(task, /xfer\.AsyncCancel\(\)/);
});

test('Roku star changes caption mode without losing language and bounds replay captions to the last replay', () => {
  assert.match(read('clients/roku/source/TriboonUtils.brs'), /Language: "fas", Description: "Persian \(Online\)"/);
  const scene = read('clients/roku/components/MainScene.brs');
  const renderer = read('clients/roku/components/RokuTextCaptions.brs');
  const key = scene.slice(scene.indexOf('isLiveNow =', scene.indexOf('function onKeyEvent(')));
  assert.match(key, /if key = "options"\s+openPlayerTrackPicker\("caption_mode"\)\s+return true/);
  assert.match(key, /if not isLiveNow and \(key = "replay" or key = "instantreplay"\)\s+armRtlReplay\(\)/);
  assert.match(scene, /ids = \["On", "Off", "Instant replay"\]\s+if CreateObject\("roDeviceInfo"\)\.GetModelType\(\) = "TV"\s+btns\.Push\("On mute"\)\s+ids\.Push\("When mute"\)/);
  const mode = scene.split('if m.hudTrackMode = "caption_mode"')[1].split('if m.hudTrackMode = "cc"')[0];
  assert.match(mode, /m\.videoPlayer\.globalCaptionMode = picked[\s\S]*?updateRtlCaption\(\)[\s\S]*?return/);
  assert.doesNotMatch(mode, /clearRtlCaptions|selectedSubBase|restartVodAt/);
  assert.match(renderer, /m\.rtlTrack\.replayUntil = m\.videoPlayer\.position/);
  assert.match(renderer, /if mode <> "Instant replay"[\s\S]*?return mode = "On"/);
  assert.match(renderer, /if position < state\.replayUntil\s+state\.awaitingRewind = false\s+return true/);
  assert.match(renderer, /state\.awaitingRewind <> true[^\n]+then state\.replayUntil = invalid/);
  assert.match(renderer, /if not rtlCaptionsVisible\(state, m\.videoPlayer\.position\)/);
});

test('Roku keeps numbers in reading order and wide episode artwork ahead of portrait fallback', () => {
  const utils = read('clients/roku/source/TriboonUtils.brs');
  const scene = read('clients/roku/components/MainScene.brs');
  const season = scene.split('sub handleTmdbSeason(')[1].split('end sub')[0];
  assert.match(utils, /TriboonDigit\(shaped\[sIdx - 1\]\) and TriboonDigit\(shaped\[sIdx \+ 1\]\)\s+kind = "L"/);
  assert.match(season, /fbPoster = m\.detailContext\.backdropUrl[\s\S]*?else if m\.detailContext\.posterPath/);
  assert.match(season, /n\.HDPosterUrl = TriboonTmdbImage\(ep\.still_path, "w500"\)[\s\S]*?else if fbPoster <> ""/);
  const local = scene.split('function localEpisodeStillFor(')[1].split('end function')[0];
  assert.match(local, /ep\.thumbUrl[\s\S]*?ep\.backdrop[\s\S]*?return wideFallback[\s\S]*?ep\.poster/);
});

test('Roku searches a large live lineup in bounded batches and cancels on retune, recovery or Back', () => {
  const scene = read('clients/roku/components/MainScene.brs');
  const begin = scene.split('function tryRokuLiveDuplicateFailover(')[1].split('end function')[0];
  assert.doesNotMatch(begin, /for each candCh in pool/);
  assert.match(begin, /m\.liveFailoverHops >= 2 then return false/);
  assert.match(begin, /m\.liveBackupScan = \{pool: pool, pos: 0, key: curKey, seq: m\.activePlaySeq\}/);
  const tick = scene.split('sub onLiveBackupTick(')[1].split('end sub')[0];
  assert.match(tick, /scan\.seq <> m\.activePlaySeq[\s\S]*?cancelLiveBackup\(\)/);
  assert.match(tick, /limit = scan\.pos \+ 384[\s\S]*?scan\.pos < limit[\s\S]*?elapsed\.TotalMilliseconds\(\) >= 5 then return/);
  assert.match(tick, /normalizeLiveChannelKeyRoku\(candName\) = scan\.key\s+cancelLiveBackup\(\)[\s\S]*?tuneLiveChannel/);
  assert.match(scene, /if m\.liveKeyPatterns = invalid[\s\S]*?CreateObject\("roRegex"/);
  for (const name of ['showPlaybackLoadingScreen', 'reloadOrSwitchLiveStream', 'stopPlayerAndReturn']) {
    assert.match(scene.split('sub ' + name + '(')[1].split('end sub')[0], /cancelLiveBackup\(\)/);
  }
  assert.match(scene, /else if st = "playing"\s+cancelLiveBackup\(\)/);
});

test('Roku detects playback stuck at the first frame, coalesces terminal events and retires the failing decoder', () => {
  const scene = read('clients/roku/components/MainScene.brs');
  const block = name => scene.split('sub ' + name + '(')[1].split('end sub')[0];
  const progress = block('onVodProgressTick');
  assert.match(progress, /st = "paused" or st = "buffering"[\s\S]+return/);
  assert.match(progress, /st = "playing" and Abs\(mediaPos - m\.vodLastPosition\) >= 0\.25/);
  assert.match(progress, /retryVod\("buffer", "no video progress /);
  const retry = block('retryVod');
  assert.match(retry, /if m\.videoSwitching[\s\S]+return\s+m\.videoSwitching = true/);
  assert.match(retry, /nextIdx = m\.vodCandidateIdx \+ 1[\s\S]+m\.vodRetryTimer\.control = "start"[\s\S]+releasePlaySession\(\)/);
  assert.match(block('onVodRetry'), /retry\.seq <> m\.activePlaySeq then return\s+restartVodAt/);
  assert.match(block('onVideoStateChanged'), /isSameNode\(event\.getRoSGNode\(\)\)[\s\S]+retryVod\("end"[\s\S]+retryVod\("source"/);
  assert.match(block('startNativeVideo'), /oldPlayer\.unobserveField\("state"\)[\s\S]+replaceChild\(fresh, 0\)/);
  for (const name of ['stopPlayerAndReturn', 'showPlaybackLoadingScreen']) {
    assert.match(block(name), /cancelVodRecovery\(\)[\s\S]+releasePlaySession\(\)/);
  }
});


test('Roku shared episode files use a nearby chapter only, never a guessed midpoint or an override of resume', () => {
  const { episodePartOf } = require('../server/episode-order');
  const file = 'The.Office.S05E14E15.1080p.mkv';
  assert.equal(episodePartOf(file, 5, 14), null);
  assert.deepStrictEqual(episodePartOf(file, 5, 15), { index: 2, of: 2 });
  const scene = read('clients/roku/components/MainScene.brs');
  const lookup = scene.slice(scene.indexOf('sub requestEpisodePartChapters('), scene.indexOf('sub handleIptvEpg('));
  const utils = read('clients/roku/source/TriboonUtils.brs');
  assert.match(utils, /function TriboonUrlEncode\(value as String\) as String\s+return value\.EncodeUriComponent\(\)\s+end function/,
    'Roku requires the HLS session/keyframe query encoder at runtime, including chapter restarts');
  assert.match(scene, /kfPath = [^\n]*TriboonUrlEncode\(m\.playContext\.streamToken\)/);
  assert.match(scene, /m\.playContext\.episodePart = res\.data\.episodePart/);
  assert.match(lookup, /p\.startSec > 0[\s\S]*p\.startFraction > 0[\s\S]*p\.partRequested = true[\s\S]*"\/api\/audiobook\/chapters\/"/);
  assert.match(lookup, /tag <> \("part_chapters_" \+ m\.activePlaySeq\.ToStr\(\)\)/);
  assert.match(lookup, /want = duration \* \(partIndex - 1\) \/ partCount/);
  assert.match(lookup, /startMs\.ToStr\(\)\) \/ 1000\.0[\s\S]*Abs\(sec - want\)[\s\S]*gap <= duration \* 0\.15/);
  assert.match(lookup, /if targetSec <= 0[\s\S]*starts later[\s\S]*return[\s\S]*rewriteRokuUrlParam[\s\S]*m\.videoPlayer\.seek = targetSec/);
  assert.match(scene, /sub seekPlayerRelative\([\s\S]*?m\.playContext\.episodePart = invalid/);
});

test('Roku remote routes rewind and replay to VOD seek but preserves Live TV recall', () => {
  const scene = read('clients/roku/components/MainScene.brs');
  // Exercise the ordered key bindings from onKeyEvent. Physical Roku 4 reports
  // "rewind" for ECP Rev and "replay" for InstantReplay, including during VOD.
  const player = scene.slice(scene.indexOf('isLiveNow =', scene.indexOf('function onKeyEvent(')));
  const bindings = [...player.matchAll(/else if ([^\r\n]+)\s+(recallLastLiveChannel\(\)|seekPlayerRelative\(-?\d+\))\s+return true/g)];
  function action(key, live) {
    const rule = bindings.find(([, when]) => (live || !when.includes('and isLiveNow'))
      && [...when.matchAll(/key = "([^"]+)"/g)].some(([, name]) => name === key));
    return rule && rule[2];
  }
  for (const key of ['rewind', 'rev', 'replay', 'instantreplay']) {
    assert.strictEqual(action(key, false), 'seekPlayerRelative(-10)', key);
  }
  for (const key of ['replay', 'instantreplay']) assert.strictEqual(action(key, true), 'recallLastLiveChannel()');
  assert.strictEqual(action('rewind', true), 'seekPlayerRelative(-10)');
  assert.strictEqual(action('fastforward', false), 'seekPlayerRelative(10)');
});

test('Roku cast opens profile-filtered Known For in stable newest-first order and restores focus', () => {
  const scene = read('clients/roku/components/MainScene.brs');
  const view = read('clients/roku/components/MainScene.xml');
  const works = scene.slice(scene.indexOf('function personWorkDate('), scene.indexOf('sub toggleDetailWatchlist('));
  assert.match(view, /<MarkupGrid id="personGrid"[^>]*itemComponentName="PosterItem"/);
  assert.match(scene, /itemKind: "cast",\s+personId: personId/);
  assert.match(scene, /it\.personId > 0 then openPerson\(it, sel\)/);
  assert.match(works, /apiRequest\("tmdb_person", "GET", "\/api\/tmdb\/person\/" \+ actor\.personId\.ToStr\(\) \+ "\?append_to_response=combined_credits", invalid, true/);
  assert.match(scene, /tag = "tmdb_person".*\s+if not m\.pendingTasks\.DoesExist\(tag\)[\s\S]{0,110}isSameNode\(srcNode\)/);
  assert.match(works, /cancelApiTask\("tmdb_person"\)/);
  assert.match(works, /res\.data\.id <> m\.person\.id/);
  assert.match(works, /work\.adult = true then continue for/);
  assert.match(works, /dt = work\.release_date\s+if work\.media_type = "tv" then dt = work\.first_air_date/);
  assert.match(works, /unknown = "0000-00-00"[\s\S]*return stamp \+ "-00-00"[\s\S]*return stamp \+ "-00"/);
  assert.match(works, /yr mod 4 = 0 and \(yr mod 100 <> 0 or yr mod 400 = 0\) then days\[2\] = 29/);
  assert.match(works, /stamp = personWorkDate\(dt, iso\)[\s\S]*buckets\[stamp\]\.Push\(work\)[\s\S]*dates\.Sort\(\)[\s\S]*for i = dates\.Count\(\) - 1 to 0 step -1\s+works\.Append\(buckets\[dates\[i\]\]\)/);
  assert.doesNotMatch(works, /popularity|FromISO8601String|GetYear/);
  assert.match(works, /personWorksNewestFirst\(res\.data\.combined_credits\.cast\)[\s\S]*appendPersonBatch\(grid\)[\s\S]*appendTmdbItemToParent\(grid, work, "", "all", m\.person\.seen\)/);
  assert.match(scene, /dk = mType \+ ":" \+ tidNum\.ToStr\(\)\s+if seenMap\.DoesExist\(dk\) then return false/);
  assert.match(works, /openTmdbDetail\(work, work\.rawTitle\)/);
  assert.match(works, /m\.personGrid\.jumpToItem = saved\.workIndex\s+m\.personGrid\.setFocus\(true\)/);
  assert.match(works, /m\.detailExtraRows\.jumpToRowItem = selection\s+m\.detailExtraRows\.setFocus\(true\)/);
});

test('Roku Watchlist keeps the server date order and keys intact while filtering locally', async () => {
  const { bootServer, setupAdmin, httpJson } = require('./helpers');
  const brs = read('clients/roku/components/MainScene.brs');
  const view = brs.slice(brs.indexOf('function watchlistProjection('), brs.indexOf('sub addWatchlistRow('));
  assert.match(view, /showType = "Movies" and media <> "movie"/);
  assert.match(view, /showType = "TV Shows" and media <> "tv"/);
  assert.match(view, /view\.SortBy\("title", "i"\)/);
  assert.match(view, /order = "Oldest" or order = "Z–A"[\s\S]+view\.Append\(undated\)/);
  assert.doesNotMatch(view, /apiRequest\(|\brows\.(?:sort|delete|push|append)|m\.watchlistMap\s*=/i);
  assert.match(brs, /if tag = "tab_watchlist" or tag = "search_multi"[\s\S]{0,500}isSameNode\(srcNode\)/);
  // The date choices depend on the API order, including a re-add of an older title.
  const srv = await bootServer();
  try {
    const token = await setupAdmin(srv.port);
    const request = async (method, data = null) => {
      const result = await httpJson(srv.port, method, '/api/watchlist', data, token);
      assert.strictEqual(result.status, 200);
      return result.json;
    };
    const show = { key: 'tmdb:tv:2316', on: true, meta: { title: 'The Office', type: 'tv', tmdbId: 2316 } };
    const movie = { key: 'tmdb:movie:42', on: true, meta: { title: 'The Office', type: 'movie', tmdbId: 42 } };
    await request('POST', show);
    await request('POST', movie);
    const rows = await request('GET');
    assert.deepStrictEqual(rows.map(row => row.key), [movie.key, show.key]);
    assert.ok(rows[0].addedAt > rows[1].addedAt);
    assert.deepStrictEqual(rows.map(row => row.meta.type), ['movie', 'tv']);
    await request('POST', { key: show.key, on: false });
    await request('POST', show);
    assert.deepStrictEqual((await request('GET')).map(row => row.key), [show.key, movie.key]);
  } finally {
    await srv.shutdown();
  }
});

test('Roku Watchlist routes empty focus to Type, exposes Reset and appends without jumping to item zero', () => {
  const brs = read('clients/roku/components/MainScene.brs');
  assert.match(brs, /m\.browseFilterBar\.visible = isGridTab/);
  assert.match(brs, /m\.activeTab = "watchlist" and m\.watchlistRows <> invalid and not m\.browseHasRows\s+m\.browseFilterBar\.setFocus\(true\)/);
  assert.match(brs, /openWatchlistPicker\("type"\)[\s\S]{0,110}openWatchlistPicker\("sort"\)[\s\S]{0,100}resetWatchlistFilters\(\)/);
  assert.match(brs, /m\.filterLbls\[2\]\.text = "Reset"/);
  assert.match(brs, /m\.watchlistCursor < m\.watchlistView\.Count\(\)\s+appendWatchlistBatch\(m\.browseGrid\.content\)/);
  const batch = brs.slice(brs.indexOf('sub appendWatchlistBatch('), brs.indexOf('sub renderWatchlistGrid('));
  assert.match(batch, /added < 56/);
  assert.doesNotMatch(batch, /jumpToItem|\.content\s*=/);
  assert.match(brs, /sub clearUserSessionCaches\(\)[\s\S]{0,150}resetWatchlistFilters\(\)\s+m\.watchlistRows = invalid\s+m\.watchlistView = \[\]/);
});

test('Roku search and Sources keep the active title, season and focused episode across the modal', () => {
  const brs = read('clients/roku/components/MainScene.brs');
  const picker = brs.slice(brs.indexOf('sub openSourcesPicker('), brs.indexOf('sub handleSourcesSearch('));
  const response = brs.slice(brs.indexOf('sub onApiResponse(')).split('end sub')[0];
  assert.match(response, /tag = "search_multi".*tag = "search_local".*tag = "iptv_channels_search".*tag = "tmdb_season".*tag = "sources_search".*tag = "local_show_eps".*tag = "watch_local_lookup"\s+if not m\.pendingTasks\.DoesExist\(tag\) then return\s+if srcNode = invalid or not m\.pendingTasks\[tag\]\.isSameNode\(srcNode\) then return/);
  assert.match(brs, /m\.searchReqQuery <> m\.searchDraft\.Trim\(\) then return/);
  assert.match(brs, /sub openBrowseItem\([^\n]*[\s\S]{0,160}cancelApiTask\("watch_local_lookup"\)/);
  assert.match(brs, /if prevView = "detail" and name <> "player" and name <> "detail"\s+clearDetailRequests\(\)\s+m\.detailContext = invalid/);
  assert.match(brs, /sub openTmdbDetail\([^\n]*\s+clearDetailRequests\(\)/);
  assert.match(brs, /cancelApiTask\("sources_search"\)\s+m\.sourcePickCtx = invalid\s+m\.episodeRows\.content = invalid[\s\S]{0,220}apiRequest\("tmdb_season"/);
  assert.match(brs, /res\.data\.season_number\.ToStr\(\)\)\) <> seaNum then return/);
  assert.match(brs, /sourceEpisodeIndex = m\.episodeRows\.rowItemFocused\[1\]/);
  assert.match(brs, /act: "pick_source", episodeIndex: sourceEpisodeIndex/);
  assert.match(brs, /openSourcesPicker\(item\.episodeIndex\)/);
  assert.doesNotMatch(picker, /isInFocusChain/);
  assert.match(picker, /epNd = epRow\.getChild\(episodeIndex\)[\s\S]*epNd\.seasonNum <> seaNum then return[\s\S]*epNum = Int\(Val\(epNd\.episodeNum\.ToStr\(\)\)\)/);
  assert.match(picker, /"&tmdbId="[\s\S]*"&year="[\s\S]*"&season=" \+ seaNum\.ToStr\(\) \+ "&ep=" \+ epNum\.ToStr\(\)/);
  assert.match(brs, /episodeTitle: ep\.epTitle,\s+type: "tv",\s+tmdbId: m\.detailContext\.tmdbId,\s+year: m\.detailContext\.year,\s+season: seaNum,\s+episode: epNum/);
  assert.match(brs, /startCatalogPlayback\(sc\.title, sc\.mediaType, sc\.year, sc\.tmdbId, sc\.season, sc\.ep, sc\.watchKey, 0, sc\.meta, sc\.dispTitle, item\.pickKey\)[\s\S]{0,210}m\.playContext\.episodeIndex = sc\.episodeIndex/);
});

test('Roku Coming Soon applies only to a confirmed empty result for the same catalog watch key', () => {
  const brs = read('clients/roku/components/MainScene.brs');
  const search = brs.slice(brs.indexOf('sub handleSourcesSearch(')).split('end sub')[0];
  const play = brs.slice(brs.indexOf('sub startCatalogPlayback(')).split('end sub')[0];
  const local = brs.slice(brs.indexOf('sub startLocalPlayback(')).split('end sub')[0];
  assert.match(search, /sc\.tmdbId <> m\.detailContext\.tmdbId[\s\S]*sc\.season <> m\.detailContext\.activeSeason then return/);
  assert.match(search, /if res\.ok and res\.data <> invalid\s+if res\.data\.unreleased = true and \(res\.data\.candidates = invalid or res\.data\.candidates\.Count\(\) = 0\)\s+m\.detailContext\.unreleasedKeys\[sc\.watchKey\] = true[\s\S]*Coming Soon[\s\S]*unreleasedKeys\.Delete\(sc\.watchKey\)/);
  assert.match(play, /detailIsUnreleased\(watchKey\)[\s\S]*Coming Soon[\s\S]*return[\s\S]*"\/api\/play"/);
  assert.match(brs, /detailIsUnreleased\(nxt\.watchKey\) then return invalid/);
  assert.doesNotMatch(local, /detailIsUnreleased/);
});

test('Roku local search can distinguish remakes and reach the final file beyond the first episode page', async () => {
  const { bootServer, setupAdmin, httpJson, httpRaw } = require('./helpers');
  const os = require('node:os');
  const brs = read('clients/roku/components/MainScene.brs');
  assert.match(brs, /dk = "local:" \+ nd\.libId\.ToStr\(\) \+ ":" \+ nd\.localIdx\.ToStr\(\)/);
  assert.match(brs, /dk = "live:" \+ ch\.id\.ToStr\(\)/);
  assert.match(brs, /m\.detailContext\.episodeItems\.Append\(res\.data\.items\)[\s\S]*res\.data\.hasMore = true[\s\S]*episodeOffset = pageStart \+ pageWidth\s+requestLocalEpisodePage\(\)[\s\S]*items = m\.detailContext\.episodeItems\s+m\.detailContext\.episodeItems = invalid/);
  const limit = Number(brs.match(/apiRequest\("local_show_eps", "GET", path \+ "&limit=(\d+)&offset="/)[1]);
  assert.strictEqual(limit, 200);
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-roku-local-'));
  const srv = await bootServer({ TMDB_BASE: null });
  try {
    const token = await setupAdmin(srv.port);
    const request = (method, url, data = null) => httpJson(srv.port, method, url, data, token);
    // Two real search identities. The episode counts are synthetic pagination fixtures.
    for (const year of [2001, 2005]) {
      const show = path.join(base, 'The Office (' + year + ')');
      fs.mkdirSync(show);
      fs.writeFileSync(path.join(show, 'tvshow.nfo'), '<tvshow><title>The Office</title><year>' + year + '</year></tvshow>');
      for (let n = 0; n < (year === 2001 ? 2 : limit + 1); n++) {
        const season = String(1 + Math.floor(n / 20)).padStart(2, '0');
        const episode = String(1 + n % 20).padStart(2, '0');
        const tag = 'S' + season + 'E' + episode;
        const folder = path.join(show, 'Season ' + season);
        fs.mkdirSync(folder, { recursive: true });
        fs.writeFileSync(path.join(folder, 'The Office - ' + tag + '.mp4'), year + '-' + tag);
      }
    }
    const lib = await request('POST', '/api/libraries', { name: 'Sitcoms', kind: 'tv', path: base, tmdbMatch: 'local' });
    assert.strictEqual(lib.status, 200);
    const prefix = '/api/libraries/' + lib.json.id;
    assert.strictEqual((await request('POST', prefix + '/scan', {})).status, 202);
    for (let i = 0; i < 200; i++) {
      if (!(await request('GET', prefix + '/scanstatus')).json.running) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const shows = (await request('GET', '/api/libraries/search?q=The%20Office')).json.items;
    assert.strictEqual(shows.length, 2);
    assert.strictEqual(new Set(shows.map((s) => s.title)).size, 1);
    assert.strictEqual(new Set(shows.map((s) => s.libraryId + ':' + s.idx)).size, 2);
    const selected = shows.find((s) => Number(s.year) === 2005);
    assert.ok(selected);
    const page = async (offset) => (await request('GET', prefix + '/items?showIdx=' + selected.idx + '&limit=' + limit + '&offset=' + offset)).json;
    const first = await page(0);
    assert.strictEqual(first.hasMore, true);
    assert.strictEqual(first.items.length, limit);
    const last = await page(first.offset + first.limit);
    assert.strictEqual(last.hasMore, false);
    assert.strictEqual(last.items.length, 1);
    assert.strictEqual((await httpRaw(srv.port, last.items[0].streamUrl, { token })).body.toString(), '2005-S11E01');
  } finally {
    await srv.shutdown();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('Roku HLS controls use the full runtime after subtitle or audio switches and hide unknown totals', () => {
  const brs = read('clients/roku/components/MainScene.brs');
  const hud = brs.slice(brs.indexOf('sub updatePlayerHudProgress('), brs.indexOf('sub onHudTick('));
  assert.match(hud, /effPos = rawPos \+ offsetSec/);
  assert.match(hud, /if m\.playContext\.serverHlsVod = true[\s\S]*?effDur = 0[\s\S]*?then effDur = m\.playContext\.durationSec\s+else if offsetSec > 0 and effDur > 0[\s\S]*?effDur = effDur \+ offsetSec/);
  assert.match(hud, /if effDur > 0\s+m\.playerTimeTotal\.text = formatClockSec\(effDur\)\s+else\s+m\.playerTimeTotal\.text = "--:--"/);
  assert.match(hud, /if effDur > effPos \+ 5[\s\S]*?m\.playerEndsAt\.text = ""[\s\S]*?if effDur > 1[\s\S]*?pct = effPos \/ effDur/);
});

test('Roku fresh EVENT HLS does not use the growing window as the title runtime on Back or timer', () => {
  const brs = read('clients/roku/components/MainScene.brs');
  const start = brs.slice(brs.indexOf('sub startNativeVideo('), brs.indexOf('function formatClockSec('));
  const save = brs.slice(brs.indexOf('sub saveWatchProgress('), brs.indexOf('sub stopPlayerAndReturn('));
  assert.match(start, /serverHlsVod = \(not isLive and Instr\(1, url, "\/api\/hls\/"\) > 0\)/);
  assert.match(save, /if m\.playContext\.serverHlsVod = true[\s\S]*playDur = m\.playContext\.durationSec[\s\S]*else if not finished[\s\S]*durReliable = false\s+playDur = 0[\s\S]*if durReliable and playDur > 60/);
  assert.match(save, /position: playPos,\s+duration: playDur,\s+watched: isWatched/);
});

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
      // The client requests Connection: close. Drain even a rejected upload so
      // Windows does not reset the socket before the client receives the 401.
      req.once('end', () => {
        res.writeHead(401, { 'WWW-Authenticate': `Digest realm="rokudev", nonce="${nonce}", qop="auth"` });
        res.end('Unauthorized');
      });
      req.resume();
      return;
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

test('Roku profile picker can focus every server profile using five reusable cards and absolute PIN selection', () => {
  const scene = read('clients/roku/components/MainScene.brs');
  const view = read('clients/roku/components/MainScene.xml');
  const open = scene.slice(scene.indexOf('sub openProfilePicker('), scene.indexOf('sub handleProfilePinVerify('));
  const render = scene.slice(scene.indexOf('sub renderProfileWindow('), scene.indexOf('function iconUriForLibrary('));
  assert.equal((view.match(/<Group id="profCard\d+"/g) || []).length, 5);
  assert.match(view, /<Label id="profileHint"/);
  assert.match(open, /m\.profileCount = profiles\.Count\(\)/);
  assert.match(open, /for i = 0 to m\.profileCount - 1[\s\S]+m\.profileFocusIdx = i/);
  assert.match(render, /m\.profilesListData\[first \+ i\]/);
  assert.match(render, /m\.profileFocusIdx >= first \+ 5 then first = m\.profileFocusIdx - 4/);
  assert.match(render, /m\.profileFocusIdx < first then first = m\.profileFocusIdx/);
  assert.match(render, /foc = \(first \+ i = m\.profileFocusIdx\)/);
  assert.match(render, /m\.profileHint\.text = .+m\.profileCount\.ToStr\(\)/);
  assert.match(scene, /m\.profileFocusIdx < m\.profileCount - 1[\s\S]{0,180}onProfileSelectedIdx\(m\.profileFocusIdx\)/);
  assert.match(open, /p = m\.profilesListData\[idx\][\s\S]*m\.pendingPinProfile = p/);
});

test('Roku profile switches drop hidden channels, search surfaces and outstanding requests before loading the next profile', () => {
  const scene = read('clients/roku/components/MainScene.brs');
  const clear = scene.slice(scene.indexOf('sub clearUserSessionCaches(')).split('end sub')[0];
  const guide = scene.slice(scene.indexOf('sub clearLiveGuide(')).split('end sub')[0];
  assert.match(clear, /clearLiveGuide\(\)/);
  assert.match(clear, /m\.searchResultsGrid\.content = invalid/);
  assert.match(clear, /m\.searchSuggestList\.content = invalid/);
  assert.match(clear, /m\.librariesMeta = \[\]/);
  for (const key of ['liveGroups', 'liveAllChannels', 'liveChannels']) assert.ok(guide.includes('m.' + key + ' = []'));
  for (const list of ['liveCatList', 'liveGuideList']) assert.ok(guide.includes('m.' + list + '.content = invalid'));
  assert.match(scene, /if prevView = "profiles" and name <> "profiles"\s+cancelApiTask\("profile_pin_verify"\)\s+m\.pendingPinProfile = invalid/);
  const response = scene.slice(scene.indexOf('sub onApiResponse('), scene.indexOf('if res.status = 401'));
  assert.match(response, /isCancellableTabTaskTag\(tag\).*tag = "profile_pin_verify".*tag = "profile_prefs"[\s\S]*isSameNode\(srcNode\)/);
});

test('Roku live guide pages at both edges, fetches EPG around the selected row and restores the tuned channel on Back', () => {
  const scene = read('clients/roku/components/MainScene.brs');
  const page = scene.slice(scene.indexOf('sub renderLiveGuidePage('), scene.indexOf('sub selectLiveGuideCategory('));
  assert.doesNotMatch(page, /limit > 150/);
  assert.match(page, /pageSize = 120[\s\S]+Int\(target \/ pageSize\) \* pageSize/);
  assert.match(page, /ch = chanList\[m\.liveGuidePageStart \+ i\]/);
  assert.match(page, /localIdx = target - m\.liveGuidePageStart[\s\S]+m\.liveGuideList\.jumpToItem = localIdx/);
  assert.match(scene, /key = "up" then return moveLiveGuidePage\(-1\)/);
  assert.match(scene, /key = "down" then return moveLiveGuidePage\(1\)/);
  assert.match(page, /target = m\.liveGuidePageStart \+ idx \+ delta/);
  assert.match(page, /target < 0 or target >= m\.liveChannels\.Count\(\) then return false/);
  assert.match(scene, /fetchLiveGuideBatch\(startOffset - 40\)/);
  assert.match(scene, /fetchLiveGuideBatch\(startOffset \+ 40\)/);
  assert.match(scene, /if m\.activeTab = "livetv" and m\.liveChannelPos >= 0[\s\S]{0,120}localIdx = m\.liveChannelPos - m\.liveGuidePageStart[\s\S]{0,180}m\.liveGuideList\.jumpToItem = localIdx\s+else\s+renderLiveGuidePage\(m\.liveChannelPos, false\)/);
});

test('Roku first and last favorite keep a filtered page and channel stable, independent of provider group names', () => {
  const scene = read('clients/roku/components/MainScene.brs');
  const update = scene.slice(scene.indexOf('sub refreshLiveFavorites(')).split('end sub')[0];
  assert.match(update, /m\.liveGroups\[1\]\.isFavorites = true/);
  assert.match(update, /if m\.liveSelectedCatIdx > 0 then m\.liveSelectedCatIdx = m\.liveSelectedCatIdx \+ 1/);
  assert.match(update, /if m\.liveSelectedCatIdx > 0 then m\.liveSelectedCatIdx = m\.liveSelectedCatIdx - 1/);
  assert.match(update, /if not editingFavorites then return[\s\S]+renderLiveGuidePage/);
  assert.match(update, /findLiveChannelPos\(m\.liveAllChannels, chId, -1\)/);
  assert.match(scene, /sub onLiveCatFocused\(\)\s+if m\.liveGuideRendering then return/);
  assert.match(scene, /if selectIdx >= 0 then m\.liveCatList\.jumpToItem = selectIdx/);
});

test('Roku late Home, Watchlist, catalog, library and guide loads leave the open menu editor in control', () => {
  const scene = read('clients/roku/components/MainScene.brs');
  assert.match(scene, /function canFocusBrowseAfterLoad\(\) as Boolean\s+return m\.activeView = "browse" and not m\.menuEditorOpen and not m\.navBar\.isInFocusChain\(\)/);
  for (const name of ['setBrowseContent', 'renderWatchlistGrid', 'handleDiscoverCatalogRow', 'renderLibraryViewRows', 'renderLiveGuidePage']) {
    const body = scene.slice(scene.indexOf('sub ' + name + '(')).split('end sub')[0];
    assert.match(body, /if (?:focusGuide and )?canFocusBrowseAfterLoad\(\)[\s\S]{0,165}(?:setFocus\(true\)|focusActiveBrowseContent\(\))/, name);
  }
});

test('Roku local library paging follows the server cursor across hidden pages and ignores late replies', () => {
  const scene = read('clients/roku/components/MainScene.brs');
  const handler = scene.slice(scene.indexOf('sub handleLibraryViewPage('), scene.indexOf('sub renderLibraryViewRows('));
  assert.match(handler, /if tag <> expectedPrefix \+ m\.libViewNextOffset\.ToStr\(\) or not m\.libViewLoading then return/);
  assert.match(handler, /pageStart <> m\.libViewNextOffset/);
  assert.match(handler, /pageWidth <= 0 or pageWidth > 120/);
  assert.match(handler, /m\.libViewNextOffset = pageStart \+ pageWidth/);
  assert.match(handler, /m\.libViewRenderedCount = previousCount/);
  assert.match(handler, /if m\.libViewEmptyPages < 4/);
  assert.match(scene, /if key = "down" and Left\(m\.activeTab, 4\) = "lib:" and m\.libViewHasMore and not m\.browseHasRows/);
  assert.match(scene, /m\.browseGrid\.itemFocused >= m\.libViewRenderedCount - 7/);
  assert.match(handler, /loadLibraryTabRows\(m\.activeTab, m\.libViewNextOffset\)/);
  assert.doesNotMatch(scene, /loadLibraryTabRows\(m\.activeTab, m\.libViewItems\.Count\(\)\)/);
});

test('Roku MPEG-TS HLS transcodes fit widescreen movies inside the requested AVC frame', async (t) => {
  const { execFileSync } = require('node:child_process');
  const { once } = require('node:events');
  const { detectFfmpeg, detectFfprobe, spawnHls, warmEncoder } = require('../server/transcode');
  const ffmpeg = detectFfmpeg();
  const ffprobe = detectFfprobe();
  if (!ffmpeg || !ffprobe || !await warmEncoder()) return t.skip('requires FFmpeg, FFprobe and an H.264 encoder');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'triboon-roku-scale-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const opts = { timeout: 20000, windowsHide: true, encoding: 'utf8' };
  const canToneMap = /\bzscale\b/.test(execFileSync(ffmpeg.path, ['-hide_banner', '-filters'], opts));
  const wide = path.join(dir, 'wide.mkv');
  const small = path.join(dir, 'small.mkv');
  for (const [file, size] of [[wide, '3840x1608'], [small, '640x360']]) {
    const hdr = file === wide && canToneMap
      ? ',format=yuv420p10le,setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc:range=limited' : '';
    execFileSync(ffmpeg.path, ['-v', 'error', '-f', 'lavfi', '-i', 'color=gray:s=' + size + ':r=24:d=0.2' + hdr,
      '-c:v', 'ffv1', file], opts);
  }
  for (const [input, height, widthOut, heightOut] of [
    [wide, 1080, 1920, 804], [wide, 720, 1280, 536], [wide, 480, 854, 358], [small, 1080, 640, 360],
  ]) {
    const outDir = fs.mkdtempSync(path.join(dir, 'out-'));
    const hdr = input === wide && canToneMap;
    const ff = spawnHls(input, {
      outDir, height, hdr, segmentType: 'mpegts', holdSegments: true, transcodeVideo: true, safeStereo: true,
    });
    let stderr = '';
    ff.stderr.on('data', chunk => { stderr += chunk; });
    const [code] = await once(ff, 'close');
    assert.strictEqual(code, 0, stderr);
    const { streams: [video] } = JSON.parse(execFileSync(ffprobe.path, [
      '-v', 'error', '-f', 'mpegts', '-select_streams', 'v:0', '-show_streams', '-of', 'json', path.join(outDir, 'seg00000.ts'),
    ], opts));
    assert.deepStrictEqual([video.width, video.height], [widthOut, heightOut]);
    assert.strictEqual(video.codec_name, 'h264');
    assert.strictEqual(video.pix_fmt, 'yuv420p');
    if (hdr) assert.strictEqual(video.color_transfer, 'bt709');
  }
});

test('Roku HD uses distinct 1080p and 720p TS encodes when a copy cannot play', () => {
  const utils = read('clients/roku/source/TriboonUtils.brs');
  const caps = utils.split('function TriboonRokuCaps()')[1].split('end function')[0];
  const incompatible = utils.split('function TriboonVodNeedsVideoEncode(')[1].split('end function')[0];
  const choices = utils.split('function TriboonOrderedVodStreams(')[1].split('end function')[0];
  assert.match(caps, /canHevc = false[\s\S]+CanDecodeVideo\(\{ Codec: "hevc" \}\)[\s\S]+hi\.result = true then canHevc = true/);
  assert.match(incompatible, /not caps\.hevc and attrs\.codec = "hevc"/);
  assert.match(incompatible, /not caps\.uhd and attrs\.resolutionRank = 4/);
  // Exercise the same release-token patterns for local files without catalog attributes.
  const [hevc, uhd] = [...incompatible.matchAll(/CreateObject\("roRegex", "([^"]+)", "i"\)/g)]
    .map(([, pattern]) => new RegExp(pattern, 'i'));
  for (const token of ['HEVC', 'H.265', 'h265', 'x265']) assert.ok(hevc.test('Movie.' + token + '.mkv'));
  for (const token of ['2160p', '4K', 'UHD']) assert.ok(uhd.test('Movie.' + token + '.mkv'));
  assert.ok(!hevc.test('Movie.1080p.H264.mkv') && !uhd.test('Movie.1080p.H264.mkv'));
  assert.match(choices, /if allowHlsTs and playRes\.hlsUrl[^\n]+playRes\.transcodeUrl <> ""\s+needsEncode = TriboonVodNeedsVideoEncode\(playRes, caps\)/);
  assert.match(choices, /if directMp4 and playMethod = "direct" and not needsEncode/);
  assert.match(choices, /if not needsEncode\s+TriboonAppendLiveCandidate[^\n]+vod=1&noPad=1&audioSafe=1&fmt=ts[^\n]+\s+end if\s+TriboonAppendLiveCandidate[^\n]+transcode=1&height=1080/);
  assert.match(choices, /if not caps\.uhd or needsEncode\s+TriboonAppendLiveCandidate[^\n]+vod=1&noPad=1&transcode=1&height=720&audioSafe=1&fmt=ts" \+ psQ \+ startQ, "hls"\)\s+end if\s+if not needsEncode\s+TriboonAppendLiveCandidate[^\n]+sep \+ "audioSafe=1&fmt=ts"/);
  assert.match(utils, /"height=720"\) > 0 then return "hls-tc-ts-720"/);
});

test('Roku links wait for the profile, ask for the title, and start a channel when the list arrives', () => {
  const scene = read('clients/roku/components/MainScene.brs').replace(/\r\n/g, '\n');
  const part = name => scene.split(new RegExp('^(?:sub|function) ' + name + '\\(', 'm'))[1].split(/^end (?:sub|function)/m)[0];
  // Handled before the profile is known, a link is lost when Home loads over it.
  assert.match(part('onDeepLinkArgs'), /if m\.profileReady and m\.authToken <> ""/);
  for (const name of ['afterUserLoaded', 'completeProfileSelect']) {
    assert.match(part(name), /loadTab\("home"\)\s+m\.profileReady = true\s+handlePendingDeepLink\(\)/);
  }
  assert.match(part('clearUserSessionCaches'), /m\.profileReady = false[\s\S]+cancelApiTask\("link_title"\)\s+m\.watchPlaces = \{\}/);
  // The link has no name in it, and releases are found by name.
  const link = part('handlePendingDeepLink');
  assert.doesNotMatch(link, /startCatalogPlayback/);
  assert.match(link, /apiRequest\("link_title", "GET", "\/api\/tmdb\/" \+ mType/);
  const play = part('playLinkedTitle');
  assert.match(play, /if m\.pendingTasks\.DoesExist\("home_watch"\) then return\s+m\.linkedTitle = invalid\s+if lt\.playSeq <> m\.playSeq then return/);
  assert.match(play, /startCatalogPlayback\(title, lt\.mediaType, yearVal, lt\.tmdbId, lt\.season, lt\.episode, lt\.key, savedPlaceSec\(lt\.key\), meta, dispTitle\)/);
  assert.match(part('handleHomeRowResponse'), /if tag = "home_watch" then playLinkedTitle\(\)\n[\s\S]*if m\.activeTab <> "home" then return/);
  // Opening Live TV empties the channel list first.
  assert.match(link, /loadTab\("livetv"\)[\s\S]{0,150}m\.linkedChannel = chQuery/);
  assert.match(part('handleIptvChannels'), /wanted = m\.linkedChannel\s+m\.linkedChannel = ""[\s\S]+tuneLiveChannel\(/);
  assert.match(part('loadTab'), /m\.linkedTitle = invalid\s+m\.linkedChannel = ""/);
  assert.match(part('handleIptvChannels'), /Count\(\) = 0\s+m\.linkedChannel = ""/);
  // A late answer for an earlier link must not name the newer one.
  assert.match(part('onApiResponse'), /tag = "link_title" or [^\n]+\s+if not m\.pendingTasks\.DoesExist\(tag\) then return\s+if srcNode = invalid or not/);
  // The film or channel that plays stops first, and a page opened meanwhile drops the waiting link.
  assert.match(link, /if m\.activeView = "player" then stopPlayerAndReturn\(\)\s+rawCid/);
  assert.match(part('showView'), /if name = "detail" and \(m\.linkedTitle <> invalid or m\.linkedChannel <> ""\)[\s\S]{0,160}m\.linkedTitle = invalid\s+m\.linkedChannel = ""\s+cancelApiTask\("link_title"\)/);
});

test('Roku title pages continue from the saved place and can start from the beginning', () => {
  const scene = read('clients/roku/components/MainScene.brs').replace(/\r\n/g, '\n');
  const part = name => scene.split(new RegExp('^(?:sub|function) ' + name + '\\(', 'm'))[1].split(/^end (?:sub|function)/m)[0];
  assert.match(part('rememberWatchPlace'), /isWatched or posSec <= 30 or \(durSec > 60 and posSec \/ durSec >= 0\.94\)\s+m\.watchPlaces\.Delete\(wk\)/);
  assert.match(part('savedPlaceSec'), /m\.watchedMap\.DoesExist\(wk\) or not m\.watchPlaces\.DoesExist\(wk\) then return 0/);
  assert.match(part('titleStartSec'), /if m\.startOver then return 0\s+return savedPlaceSec\(wk\)/);
  // Every Play on a title page: show, local film, catalog title, and both kinds of episode.
  assert.strictEqual(part('onDetailButtonIdx').match(/titleStartSec\(key\)/g).length, 3);
  assert.strictEqual(part('playEpisodeNodeAt').match(/titleStartSec\(key\)/g).length, 2);
  // An unknown length must not make a place look finished.
  assert.match(part('saveWatchProgress'), /if not durReliable then knownDur = 0\s+rememberWatchPlace\(m\.playContext\.watchKey, playPos, knownDur, isWatched\)/);
  assert.match(part('applyLocalWatchState'), /^[^\n]+\s+m\.watchPlaces\.Delete\(wk\)/);
  assert.match(part('toggleSeasonWatched'), /m\.watchPlaces\.Delete\(epKey\)/);
  assert.match(part('stopPlayerAndReturn'), /showView\("detail"\)\s+refreshDetailActionBar\(\)/);
  assert.match(part('refreshDetailActionBar'), /acts\[0\]\.hint = "Resume at " \+ formatClockSec\(placeSec\)/);
  assert.match(part('onActionMenuSelected'), /m\.startOver = true\s+if item\.epIdx <> invalid then playEpisodeNodeAt\(item\.rowIdx, item\.epIdx\) else onDetailButtonIdx\(0\)\s+m\.startOver = false/);
  // Another profile, or a title taken out of Continue Watching, must not get the last place back.
  assert.match(part('clearUserSessionCaches'), /m\.watchPlaces = \{\}\s+m\.lastPlaceKey = ""/);
  assert.match(scene, /item\.act = "cw_remove"[\s\S]{0,200}m\.watchPlaces\.Delete\(item\.key\)\s+if m\.lastPlaceKey = item\.key then m\.lastPlaceKey = ""/);
});
