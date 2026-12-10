import XCTest
@testable import TriboonCore

final class TriboonCoreTests: XCTestCase {
    func testNormalizeServerDefaultsSchemeAndPort() throws {
        XCTAssertEqual(try TriboonServerURL.normalizeServer("192.168.1.20"), "http://192.168.1.20:7777")
        XCTAssertEqual(try TriboonServerURL.normalizeServer("https://stream.example.com"), "https://stream.example.com")
        XCTAssertEqual(try TriboonServerURL.normalizeServer("https://stream.example.com:443"), "https://stream.example.com")
        XCTAssertEqual(try TriboonServerURL.normalizeServer("http://10.0.0.5:80/"), "http://10.0.0.5")
        XCTAssertEqual(try TriboonServerURL.normalizeServer("http://[::1]:7777"), "http://[::1]:7777")
    }

    func testNormalizeServerRejectsUnsafeInputs() {
        XCTAssertThrowsError(try TriboonServerURL.normalizeServer(""))
        XCTAssertThrowsError(try TriboonServerURL.normalizeServer("ftp://example.com"))
        XCTAssertThrowsError(try TriboonServerURL.normalizeServer("http://user:pass@example.com:7777"))
        XCTAssertThrowsError(try TriboonServerURL.normalizeServer("https://example.com/api"))
        XCTAssertThrowsError(try TriboonServerURL.normalizeServer("https://example.com#frag"))
    }

    func testOriginFromPageURLIgnoresHashRoutes() throws {
        XCTAssertEqual(
            try TriboonServerURL.origin(fromPageURL: "https://media.example.com:7777/#/movie/1726"),
            "https://media.example.com:7777"
        )
    }

    func testSanitizeMediaURLEnforcesSameOriginForVOD() {
        let same = TriboonServerURL.sanitizeMediaURL(
            "/api/hls/abc/index.m3u8?t=tok",
            baseOrigin: "https://tv.example.com",
            requireSameOrigin: true
        )
        XCTAssertEqual(same?.absoluteString, "https://tv.example.com/api/hls/abc/index.m3u8?t=tok")

        let foreign = TriboonServerURL.sanitizeMediaURL(
            "https://evil.example.com/video.mp4",
            baseOrigin: "https://tv.example.com",
            requireSameOrigin: true
        )
        XCTAssertNil(foreign, "VOD streams must never cross origins")

        let liveExternal = TriboonServerURL.sanitizeMediaURL(
            "https://cdn.provider.example/live.m3u8",
            baseOrigin: "https://tv.example.com",
            requireSameOrigin: false
        )
        XCTAssertEqual(liveExternal?.absoluteString, "https://cdn.provider.example/live.m3u8")
    }

    func testServerInfoValidation() throws {
        let json = #"{"version":"3.5.12","needsSetup":false,"phase":4}"#.data(using: .utf8)!
        let info = try JSONDecoder().decode(TriboonServerInfo.self, from: json)
        XCTAssertTrue(info.isValidTriboon)

        let bad = TriboonServerInfo(version: "not-semver", needsSetup: false, phase: nil, name: nil)
        XCTAssertFalse(bad.isValidTriboon)
    }

    func testPlayResponsePrefersHLSForMKVAndDirectForMP4() {
        let mkv = PlayResponse(
            id: "m1",
            name: "Movie.2026.1080p.WEB-DL.mkv",
            streamUrl: "/api/stream/m1?t=abc",
            hlsUrl: "/api/hls/m1/index.m3u8?t=abc",
            remuxUrl: "/api/remux/m1?t=abc",
            transcodeUrl: "/api/transcode/m1?t=abc",
            size: 4_000_000_000,
            duration: 7200,
            error: nil
        )
        XCTAssertEqual(
            mkv.preferredAppleURL(baseOrigin: "https://tv.example.com", startSeconds: 120)?.absoluteString,
            "https://tv.example.com/api/hls/m1/index.m3u8?t=abc&start=120&vcopy=1"
        )

        let mp4 = PlayResponse(
            id: "m2",
            name: "Movie.2026.1080p.mp4",
            streamUrl: "/api/stream/m2?t=abc",
            hlsUrl: "/api/hls/m2/index.m3u8?t=abc",
            remuxUrl: nil,
            transcodeUrl: nil,
            size: 2_000_000_000,
            duration: 5400,
            error: nil
        )
        XCTAssertEqual(
            mp4.preferredAppleURL(baseOrigin: "https://tv.example.com", startSeconds: 0)?.absoluteString,
            "https://tv.example.com/api/stream/m2?t=abc"
        )
    }

    func testIPTVOrderedAppleURLsPrefersHLS() {
        let live = IPTVPlayResponse(
            idx: 3,
            id: "ch-3",
            name: "News HD",
            group: "News",
            streamUrl: "/api/iptv/stream/3?t=1",
            nativeUrl: "/api/iptv/native/3?t=1",
            hlsUrl: "/api/iptv/hls/3/index.m3u8?t=1",
            nativeMime: "application/vnd.apple.mpegurl",
            nativeFallbackUrl: "/api/iptv/native/3?alt=1&t=1"
        )
        let urls = live.orderedAppleURLs(baseOrigin: "https://tv.example.com")
        XCTAssertEqual(urls.first?.absoluteString, "https://tv.example.com/api/iptv/hls/3/index.m3u8?t=1")
        XCTAssertEqual(urls.count, 4)
    }

    func testBridgeLivePayloadPrefersHLSFallback() {
        let payload = BridgeLivePayload(
            title: "Sports",
            source: "Live",
            url: "https://tv.example.com/api/iptv/stream/1?t=a",
            mime: "video/mp4",
            fallbackUrl: nil,
            fallbackMime: nil,
            fallbacks: [
                BridgeLiveFallback(url: "https://tv.example.com/api/iptv/hls/1/index.m3u8?t=a", mime: "application/vnd.apple.mpegurl"),
            ],
            guide: false
        )
        let urls = payload.candidateURLs(baseOrigin: "https://tv.example.com")
        XCTAssertEqual(urls.first?.absoluteString, "https://tv.example.com/api/iptv/hls/1/index.m3u8?t=a")
    }

    func testLocalItemAndWatchMetaDecodeStringOrIntYear() throws {
        let raw = #"""
        {
          "total": 2,
          "items": [
            { "idx": 0, "kind": "movie", "title": "Big Buck Bunny", "year": "2008", "thumbUrl": "/api/local/abc/thumb/0?t=tok" },
            { "idx": 1, "kind": "movie", "title": "Sintel", "year": 2010 }
          ]
        }
        """#.data(using: .utf8)!
        let resp = try JSONDecoder().decode(LocalLibraryItemsResponse.self, from: raw)
        XCTAssertEqual(resp.items.count, 2)
        XCTAssertEqual(resp.items[0].year, 2008)
        XCTAssertEqual(resp.items[1].year, 2010)

        let metaRaw = #"{"title":"Big Buck Bunny","year":"2008","type":"movie","idx":0}"#.data(using: .utf8)!
        let meta = try JSONDecoder().decode(WatchRowMeta.self, from: metaRaw)
        XCTAssertEqual(meta.year, 2008)
    }

    func testTMDBRichDetailDecodesLogosCreditsCertificationAndRelated() throws {
        let raw = #"""
        {
          "id": 999,
          "title": "The Odyssey",
          "overview": "Voyage home.",
          "release_date": "2026-07-17",
          "vote_average": 8.0,
          "runtime": 173,
          "genres": [{ "id": 12, "name": "Adventure" }, { "id": 28, "name": "Action" }],
          "credits": {
            "cast": [
              { "id": 1, "name": "Matt Damon", "character": "Odysseus", "profile_path": "/matt.jpg" }
            ],
            "crew": [
              { "id": 2, "name": "Christopher Nolan", "job": "Director" },
              { "id": 2, "name": "Christopher Nolan", "job": "Writer" }
            ]
          },
          "images": {
            "logos": [
              { "file_path": "/logo.svg", "iso_639_1": "en" },
              { "file_path": "/logo.png", "iso_639_1": "en" }
            ]
          },
          "release_dates": {
            "results": [
              { "iso_3166_1": "US", "release_dates": [{ "certification": "R" }] }
            ]
          },
          "recommendations": {
            "results": [
              { "id": 999, "title": "Self", "poster_path": "/self.jpg" },
              { "id": 100, "title": "Troy", "poster_path": "/troy.jpg" },
              { "id": 101, "title": "NoPoster" }
            ]
          }
        }
        """#.data(using: .utf8)!
        let detail = try JSONDecoder().decode(TMDBTitle.self, from: raw)
        XCTAssertEqual(detail.formattedRuntime, "2h 53m")
        XCTAssertEqual(detail.genreLine, "Adventure / Action")
        XCTAssertEqual(detail.certification, "R")
        XCTAssertEqual(detail.directors, ["Christopher Nolan"])
        XCTAssertEqual(detail.writers, ["Christopher Nolan"])
        XCTAssertEqual(detail.topCast.first?.name, "Matt Damon")
        XCTAssertEqual(detail.logoURL()?.absoluteString, "https://image.tmdb.org/t/p/w500/logo.png")
        XCTAssertEqual(detail.relatedTitles.map(\.id), [100])
    }

    func testWatchlistAndIPTVGuideDecode() throws {
        let wlRaw = #"""
        [{ "key": "tmdb:movie:550", "addedAt": 1700000000000, "meta": { "title": "Fight Club", "type": "movie", "tmdbId": 550, "year": "1999", "poster": "/fc.jpg" } }]
        """#.data(using: .utf8)!
        let list = try JSONDecoder().decode([WatchlistItem].self, from: wlRaw)
        XCTAssertEqual(list.count, 1)
        let title = list[0].toTMDBTitle()
        XCTAssertEqual(title?.id, 550)
        XCTAssertEqual(title?.displayTitle, "Fight Club")
        XCTAssertEqual(title?.year, 1999)

        let guideRaw = #"""
        { "from": 1000, "to": 5000, "channels": [{ "idx": 2, "programmes": [{ "start": 1000, "stop": 3000, "title": "News Live" }] }] }
        """#.data(using: .utf8)!
        let guide = try JSONDecoder().decode(IPTVGuideResponse.self, from: guideRaw)
        XCTAssertEqual(guide.channels.first?.idx, 2)
        XCTAssertEqual(guide.channels.first?.programmes.first?.title, "News Live")
    }

    func testSourcesSeasonsAndInvitesDecode() throws {
        let srcRaw = #"""
        {
          "candidates": [
            {
              "name": "Movie.2026.2160p.DV.HDR.WEB-DL.mkv",
              "pickKey": "pk-4k",
              "sizeBytes": 19327352832,
              "indexer": "NZBGeek",
              "cached": true,
              "attributes": { "resolution": "2160p", "hdr": "DV", "audio": "Atmos" }
            },
            {
              "name": "Movie.2026.1080p.WEB-DL.mkv",
              "pickKey": "pk-1080",
              "sizeBytes": 4294967296,
              "attributes": { "resolution": "1080p" }
            }
          ]
        }
        """#.data(using: .utf8)!
        let src = try JSONDecoder().decode(SourceSearchResponse.self, from: srcRaw)
        XCTAssertEqual(src.candidates?.count, 2)
        XCTAssertTrue(src.candidates?[0].is4K == true)
        XCTAssertEqual(src.candidates?[0].formattedSize, "18.0 GB")
        XCTAssertTrue(src.candidates?[0].badgeLine.contains("2160p") == true)
        XCTAssertFalse(src.candidates?[1].is4K == true)

        let seasonRaw = #"{"season_number":2,"name":"Season 2","episode_count":10,"poster_path":"/s2.jpg","air_date":"2025-05-01"}"#.data(using: .utf8)!
        let s = try JSONDecoder().decode(TMDBSeasonSummary.self, from: seasonRaw)
        XCTAssertEqual(s.year, "2025")
        XCTAssertEqual(s.posterURL()?.absoluteString, "https://image.tmdb.org/t/p/w500/s2.jpg")

        let invRaw = #"{"token":"abc123","expiresAt":9999999999999}"#.data(using: .utf8)!
        let inv = try JSONDecoder().decode(TriboonInvite.self, from: invRaw)
        XCTAssertTrue(inv.isUnused)
    }

    func testMenuPrefsDecodeAndResolveLibraries() throws {
        let prefsRaw = #"""
        { "prefs": { "menu": "{\"order\":[\"lib:l1\",\"home\",\"kids\"],\"hidden\":[\"calendar\"],\"known\":[\"home\"]}", "theme": "graphite" } }
        """#.data(using: .utf8)!
        let resp = try JSONDecoder().decode(ProfilePrefsResponse.self, from: prefsRaw)
        XCTAssertEqual(resp.prefs["theme"], "graphite")
        let menuData = try XCTUnwrap(resp.prefs["menu"]?.data(using: .utf8))
        let menu = try JSONDecoder().decode(MenuPrefs.self, from: menuData)
        XCTAssertEqual(menu.hidden, ["calendar"])
        let resolved = menu.resolvedOrder(libraryIds: ["l1", "l2"])
        XCTAssertEqual(resolved.first, "lib:l1")
        XCTAssertTrue(resolved.contains("kids"))
        XCTAssertTrue(resolved.contains("lib:l2"))
    }

    func testValidatedPathSegmentBlocksTraversalAndSpecialChars() throws {
        XCTAssertEqual(try TriboonServerURL.validatedPathSegment("main"), "main")
        XCTAssertEqual(try TriboonServerURL.validatedPathSegment("lib_01-movies"), "lib_01-movies")
        XCTAssertThrowsError(try TriboonServerURL.validatedPathSegment(""))
        XCTAssertThrowsError(try TriboonServerURL.validatedPathSegment("."))
        XCTAssertThrowsError(try TriboonServerURL.validatedPathSegment(".."))
        XCTAssertThrowsError(try TriboonServerURL.validatedPathSegment("../libraries/1"))
        XCTAssertThrowsError(try TriboonServerURL.validatedPathSegment("a/b"))
        XCTAssertThrowsError(try TriboonServerURL.validatedPathSegment("a%2fb"))
        XCTAssertThrowsError(try TriboonServerURL.validatedPathSegment("id?admin=1"))
    }

    func testRedactURLsStripsStreamTokens() {
        let raw = "Playback failed for https://media.example.com:7777/api/hls/1/index.m3u8?t=SUPER_SECRET_TOKEN due to timeout"
        let clean = TriboonServerURL.redactURLs(in: raw)
        XCTAssertFalse(clean.contains("SUPER_SECRET_TOKEN"))
        XCTAssertTrue(clean.contains("[url]"))
    }

    func testIPTVLogoURLSanitizesSchemesAndCredentials() {
        let safeRel = IPTVChannel(idx: 1, id: "c1", name: "News", logo: "/api/iptv/logo?id=1")
        XCTAssertEqual(safeRel.logoURL(baseOrigin: "https://tv.example.com")?.absoluteString, "https://tv.example.com/api/iptv/logo?id=1")

        let safeExt = IPTVChannel(idx: 2, id: "c2", name: "Sports", logo: "https://cdn.example.com/logo.png")
        XCTAssertEqual(safeExt.logoURL(baseOrigin: "https://tv.example.com")?.absoluteString, "https://cdn.example.com/logo.png")

        let badFile = IPTVChannel(idx: 3, id: "c3", name: "Bad", logo: "file:///etc/passwd")
        XCTAssertNil(badFile.logoURL(baseOrigin: "https://tv.example.com"))

        let badCreds = IPTVChannel(idx: 4, id: "c4", name: "Bad", logo: "https://user:pass@cdn.example.com/logo.png")
        XCTAssertNil(badCreds.logoURL(baseOrigin: "https://tv.example.com"))
    }

    func testLoginResponseDecodesServerTwoFactorRequiredKey() throws {
        let serverJson = #"{"twoFactorRequired":true,"challenge":"ch-123"}"#.data(using: .utf8)!
        let resp = try JSONDecoder().decode(LoginResponse.self, from: serverJson)
        XCTAssertTrue(resp.needsTwoFactor)
        XCTAssertEqual(resp.challenge, "ch-123")
    }

    func testDefaultAPISessionIsEphemeralAndDisablesDiskCache() {
        let cfg = TriboonAPIClient.defaultAPISession.configuration
        XCTAssertNil(cfg.urlCache, "API URLSession must not persist auth/invite JSON to Cache.db")
        XCTAssertNil(cfg.httpCookieStorage, "API URLSession must not store cookies")
    }

    func testBridgeVodPayloadDecodesSubtitlesAudioEpisodesAndUpNext() throws {
        let raw = #"""
        {
          "title": "Homeland",
          "episodeLabel": "S01E01 · Pilot",
          "url": "https://tv.example.com/api/hls/1/index.m3u8?t=tok",
          "hasNext": true,
          "subtitleRel": "os:en:1",
          "subtitleShift": 0.5,
          "subtitleChoices": [
            { "rel": "os:en:1", "label": "English", "lang": "en", "url": "https://tv.example.com/api/subs/1.vtt", "shift": 0.5 },
            { "action": "more", "label": "More languages…" }
          ],
          "audioChoices": [
            { "index": 0, "label": "English · 5.1", "lang": "en", "selected": true },
            { "index": 1, "label": "French · 2.0", "lang": "fr", "selected": false }
          ],
          "episodeChoices": [
            { "index": 0, "tag": "S01E01", "name": "Pilot", "current": true, "watched": false },
            { "index": 1, "tag": "S01E02", "name": "Grace", "current": false, "watched": false }
          ]
        }
        """#.data(using: .utf8)!
        let vod = try JSONDecoder().decode(BridgeVodPayload.self, from: raw)
        XCTAssertEqual(vod.hasNext, true)
        XCTAssertEqual(vod.subtitleChoices?.count, 2)
        XCTAssertEqual(vod.audioChoices?.count, 2)
        XCTAssertEqual(vod.episodeChoices?.count, 2)

        let unRaw = #"{"title":"Grace","sub":"S01E02","seconds":9,"autoplay":true}"#.data(using: .utf8)!
        let un = try JSONDecoder().decode(BridgeUpNextState.self, from: unRaw)
        XCTAssertEqual(un.title, "Grace")
        XCTAssertEqual(un.seconds, 9)
    }

    func testSubtitleShiftSignAndHLSRewriteAndHiddenGroups() throws {
        // Positive shift (+0.5s) delays subtitles (shows them later), matching Android & Web.
        XCTAssertEqual(TriboonPlaybackCoordinator.adjustedSubtitleTime(mediaSeconds: 10.0, shiftSeconds: 0.5), 9.5, accuracy: 0.001)
        XCTAssertEqual(TriboonPlaybackCoordinator.adjustedSubtitleTime(mediaSeconds: 10.0, shiftSeconds: -0.5), 10.5, accuracy: 0.001)

        // Server-remount HLS seek rewrites start= while preserving origin/path/vcopy/token.
        let orig = URL(string: "https://tv.example.com/api/hls/m1/index.m3u8?t=tok&start=0&vcopy=1")!
        let rewritten = try XCTUnwrap(TriboonPlaybackCoordinator.rewriteHLSStartURL(orig, startSeconds: 1845))
        XCTAssertTrue(rewritten.absoluteString.contains("start=1845"))
        XCTAssertTrue(rewritten.absoluteString.contains("vcopy=1"))
        XCTAssertTrue(rewritten.absoluteString.contains("t=tok"))
        XCTAssertEqual(rewritten.host, "tv.example.com")

        // Non-HLS direct MP4 URL returns nil (uses local AVPlayer range seek).
        let mp4 = URL(string: "https://tv.example.com/api/stream/m2?t=tok")!
        XCTAssertNil(TriboonPlaybackCoordinator.rewriteHLSStartURL(mp4, startSeconds: 120))

        // IPTVChannelsResponse decodes per-user hiddenGroups.
        let chRaw = #"{"channels":[{"idx":0,"id":"c0","name":"News","group":"News"}],"hiddenGroups":["Adult","News"]}"#.data(using: .utf8)!
        let decoded = try JSONDecoder().decode(IPTVChannelsResponse.self, from: chRaw)
        XCTAssertEqual(decoded.hiddenGroups, ["Adult", "News"])
    }

    func testTier2TracksSubtitlesAudioSwitchAndSafeSubtitleURLs() throws {
        let tracksJSON = #"""
        {
          "available": true,
          "duration": 5420.5,
          "audio": [
            { "index": 0, "codec": "eac3", "language": "eng", "channels": 6, "default": true },
            { "index": 1, "codec": "aac", "language": "fra", "title": "Director Commentary", "channels": 2, "comment": true }
          ],
          "subs": [
            { "index": 0, "codec": "subrip", "language": "eng", "text": true, "sdh": true }
          ],
          "releaseSubs": [
            { "id": "rs0", "name": "English.srt", "lang": "en", "ext": "srt", "forced": false }
          ],
          "skipSegments": [
            { "kind": "intro", "title": "Opening", "startSec": 45, "endSec": 120 }
          ]
        }
        """#.data(using: .utf8)!
        let tracks = try JSONDecoder().decode(TracksResponse.self, from: tracksJSON)
        XCTAssertEqual(tracks.available, true)
        XCTAssertEqual(tracks.audio?.count, 2)
        XCTAssertTrue(tracks.audio?[0].displayLabel.contains("5.1 EAC3") == true)
        XCTAssertTrue(tracks.audio?[1].displayLabel.contains("Commentary") == true)
        XCTAssertEqual(tracks.subs?.first?.text, true)
        XCTAssertEqual(tracks.releaseSubs?.first?.id, "rs0")
        XCTAssertEqual(tracks.skipSegments?.first?.kind, "intro")

        let osListJSON = #"""
        {
          "lang": "en",
          "confident": true,
          "selectedId": "v1",
          "variants": [
            { "id": "v1", "display": "WEB-DL NTb", "language": "en", "format": "srt", "hearingImpaired": true, "forced": false }
          ]
        }
        """#.data(using: .utf8)!
        let osList = try JSONDecoder().decode(OnlineSubtitleListResponse.self, from: osListJSON)
        XCTAssertEqual(osList.variants?.count, 1)
        XCTAssertTrue(osList.variants?[0].displayTitle.contains("SDH") == true)

        // HLS audio switch rewrites both start and audio while keeping vcopy=1 and origin intact.
        let hls = URL(string: "https://tv.example.com/api/hls/m1/index.m3u8?t=tok&start=0&audio=0&vcopy=1")!
        let switched = try XCTUnwrap(TriboonPlaybackCoordinator.rewriteHLSURL(hls, startSeconds: 615, audioTrack: 2))
        XCTAssertTrue(switched.absoluteString.contains("start=615"))
        XCTAssertTrue(switched.absoluteString.contains("audio=2"))
        XCTAssertTrue(switched.absoluteString.contains("vcopy=1"))

        // Subtitle URL builders enforce validatedPathSegment and same-origin.
        let api = TriboonAPIClient(baseOrigin: "https://tv.example.com", token: "jwt")
        let syncURL = try XCTUnwrap(api.onlineSubtitleURL(mountId: "m123", streamToken: "st1", lang: "en", tmdbId: 550, variantId: "v1", sync: true, atSeconds: 95, audioIndex: 1))
        XCTAssertEqual(syncURL.host, "tv.example.com")
        XCTAssertTrue(syncURL.absoluteString.contains("sync=1"))
        XCTAssertTrue(syncURL.absoluteString.contains("audio=1"))
        XCTAssertNil(api.onlineSubtitleURL(mountId: "../evil", streamToken: "st1"))
        XCTAssertNil(api.releaseSubtitleURL(mountId: "m1", subId: "../etc/passwd", streamToken: "st1"))
    }

    func testTier3MusicSessionAndLiveChannelsBridgePayloads() throws {
        let musicRaw = #"""
        {"playing":true,"title":"Chapter 1","artist":"Author","album":"Book","artwork":"https://cdn.example.com/art.jpg","duration":1800,"position":125,"speed":1.25}
        """#.data(using: .utf8)!
        let music = try JSONDecoder().decode(BridgeMusicSessionPayload.self, from: musicRaw)
        XCTAssertTrue(music.playing)
        XCTAssertEqual(music.title, "Chapter 1")
        XCTAssertEqual(music.speed, 1.25)

        let liveRaw = #"""
        {"title":"HBO","url":"https://tv.example.com/api/iptv/hls/1/index.m3u8?t=tok","channels":[{"idx":1,"name":"HBO","group":"Movies","fav":true,"current":true},{"idx":2,"name":"CNN","group":"News","fav":false,"current":false}]}
        """#.data(using: .utf8)!
        let live = try JSONDecoder().decode(BridgeLivePayload.self, from: liveRaw)
        XCTAssertEqual(live.channels?.count, 2)
        XCTAssertEqual(live.channels?.first?.fav, true)
        XCTAssertEqual(live.channels?.first?.current, true)
    }

    func testTier4TrailersPersonTraktMusicAudiobooksTopShelf() async throws {
        // 1) MenuPrefs includes Music & Audiobooks in default order
        XCTAssertTrue(MenuPrefs.defaultOrder.contains("music"))
        XCTAssertTrue(MenuPrefs.defaultOrder.contains("audiobooks"))

        // 2) TMDBTitle.bestTrailer picks official YouTube Trailer over teasers/other sites
        let titleRaw = #"""
        {
          "id": 603,
          "title": "The Matrix",
          "videos": {
            "results": [
              { "id": "1", "key": "teaser12345", "name": "Teaser", "site": "YouTube", "type": "Teaser", "official": true },
              { "id": "2", "key": "vKQi3bBA1y8", "name": "Official Trailer", "site": "YouTube", "type": "Trailer", "official": true }
            ]
          }
        }
        """#.data(using: .utf8)!
        let decodedTitle = try JSONDecoder().decode(TMDBTitle.self, from: titleRaw)
        XCTAssertEqual(decodedTitle.bestTrailer?.key, "vKQi3bBA1y8")

        // 3) TMDBPersonDetail deduplicates and sorts filmography by rating
        let personRaw = #"""
        {
          "id": 6384,
          "name": "Keanu Reeves",
          "known_for_department": "Acting",
          "combined_credits": {
            "cast": [
              { "id": 603, "media_type": "movie", "title": "The Matrix", "poster_path": "/a.jpg", "vote_average": 8.7 },
              { "id": 603, "media_type": "movie", "title": "The Matrix", "poster_path": "/a.jpg", "vote_average": 8.7 },
              { "id": 245891, "media_type": "movie", "title": "John Wick", "poster_path": "/b.jpg", "vote_average": 7.4 },
              { "id": 999, "media_type": "movie", "title": "No Poster", "vote_average": 9.9 }
            ]
          }
        }
        """#.data(using: .utf8)!
        let person = try JSONDecoder().decode(TMDBPersonDetail.self, from: personRaw)
        XCTAssertEqual(person.filmography.count, 2)
        XCTAssertEqual(person.filmography.first?.id, 603)

        // 4) Trakt, Music, and Audiobook DTOs decode cleanly
        let traktRaw = #"{"configured":true,"linked":true,"user":"alice"}"#.data(using: .utf8)!
        let trakt = try JSONDecoder().decode(TraktStatusResponse.self, from: traktRaw)
        XCTAssertTrue(trakt.linked)
        XCTAssertEqual(trakt.user, "alice")

        let musicRaw = #"""
        {"shelves":[{"id":"s1","title":"Quick Picks","items":[{"videoId":"dQw4w9WgXcQ","title":"Track A","artists":["Artist 1","Artist 2"],"thumbnail":"https://img.example.com/t.jpg","duration":212}]}]}
        """#.data(using: .utf8)!
        let musicHome = try JSONDecoder().decode(MusicHomeResponse.self, from: musicRaw)
        XCTAssertEqual(musicHome.shelves?.first?.items.first?.id, "dQw4w9WgXcQ")
        XCTAssertEqual(musicHome.shelves?.first?.items.first?.artist, "Artist 1, Artist 2")

        let bookRaw = #"""
        {"results":[{"asin":"B002V5D7B0","title":"Dune","authors":["Frank Herbert"],"narrator":"Scott Brick","runtime_length_min":1262,"image":"https://img.example.com/dune.jpg"}]}
        """#.data(using: .utf8)!
        let books = try JSONDecoder().decode(AudiobookListResponse.self, from: bookRaw)
        XCTAssertEqual(books.results?.first?.asin, "B002V5D7B0")
        XCTAssertEqual(books.results?.first?.author, "Frank Herbert")
        XCTAssertEqual(books.results?.first?.runtimeMin, 1262)

        // 5) Top Shelf shared store round-trips and clears cleanly
        TriboonTopShelfStore.clear()
        let sample = TopShelfItemRecord(
            id: "cw:603",
            tmdbId: 603,
            mediaType: "movie",
            title: "The Matrix",
            subtitle: "42m watched",
            imageURL: "https://image.tmdb.org/t/p/w780/backdrop.jpg",
            section: "Continue Watching"
        )
        TriboonTopShelfStore.save([sample])
        XCTAssertEqual(TriboonTopShelfStore.load().first, sample)
        TriboonTopShelfStore.clear()
        XCTAssertTrue(TriboonTopShelfStore.load().isEmpty)

        // 6) Strict client-side input validation rejects malicious keys / IDs before hitting network
        let api = TriboonAPIClient(baseOrigin: "https://tv.example.com", token: "jwt")
        do {
            _ = try await api.resolveTrailerURL(site: "YouTube", key: "../evil")
            XCTFail("Expected invalidURL for malicious trailer key")
        } catch TriboonAPIError.invalidURL {
            // expected
        }
        do {
            _ = try await api.resolveMusicStreamURL(trackId: "bad/id")
            XCTFail("Expected invalidURL for invalid music trackId")
        } catch TriboonAPIError.invalidURL {
            // expected
        }
        do {
            _ = try await api.pickProfileAvatar(profileId: "default", avatar: "evil99")
            XCTFail("Expected invalidURL for invalid avatarId")
        } catch TriboonAPIError.invalidURL {
            // expected
        }

        // 7) LocalItem library search metadata & TMDBTitle.withMediaType
        let localSearchRaw = #"""
        {"items":[{"idx":7,"kind":"show","title":"Breaking Bad","year":2008,"tmdbId":1396,"libraryId":"lib-tv","libraryName":"TV Shows"}]}
        """#.data(using: .utf8)!
        let localSearch = try JSONDecoder().decode(LocalLibraryItemsResponse.self, from: localSearchRaw)
        XCTAssertEqual(localSearch.items.first?.libraryId, "lib-tv")
        XCTAssertEqual(localSearch.items.first?.libraryName, "TV Shows")
        XCTAssertEqual(localSearch.items.first?.id, "lib-tv:7-Breaking Bad")
        let tagged = decodedTitle.withMediaType("movie")
        XCTAssertEqual(tagged.mediaType, "movie")

        // 8) Audiobook playback URLs always stream directly (never /api/hls) and support multi-file + public-domain DTOs
        let singleAudio = PlayResponse(
            id: "ab1",
            name: "Dune.m4b",
            streamUrl: "/api/stream/ab1?t=tok",
            hlsUrl: "/api/hls/ab1?t=tok",
            streamToken: "tok"
        )
        let singleTracks = singleAudio.preferredAudioURLs(baseOrigin: "https://tv.example.com")
        XCTAssertEqual(singleTracks.count, 1)
        XCTAssertEqual(singleTracks.first?.url.absoluteString, "https://tv.example.com/api/stream/ab1?t=tok")
        XCTAssertEqual(
            singleAudio.preferredAppleURL(baseOrigin: "https://tv.example.com")?.absoluteString,
            "https://tv.example.com/api/stream/ab1?t=tok"
        )

        let multiAudio = PlayResponse(
            id: "ab2",
            name: "Part01.mp3",
            streamUrl: "/api/stream/ab2?t=tok",
            hlsUrl: "/api/hls/ab2?t=tok",
            streamToken: "tok",
            audioFiles: [
                PlayAudioFile(index: 0, name: "Chapter 1.mp3", size: 1024),
                PlayAudioFile(index: 1, name: "Chapter 2.mp3", size: 2048),
            ],
            audioBase: "/api/audio/ab2"
        )
        let multiTracks = multiAudio.preferredAudioURLs(baseOrigin: "https://tv.example.com")
        XCTAssertEqual(multiTracks.count, 2)
        XCTAssertEqual(multiTracks[0].url.absoluteString, "https://tv.example.com/api/audio/ab2/0?t=tok")
        XCTAssertEqual(multiTracks[1].url.absoluteString, "https://tv.example.com/api/audio/ab2/1?t=tok")

        let pubRaw = #"""
        {"results":[{"id":"lv-1","source":"librivox","title":"Sherlock Holmes","authors":["Arthur Conan Doyle"],"runtimeSec":14400}]}
        """#.data(using: .utf8)!
        let pubList = try JSONDecoder().decode(PubAudioListResponse.self, from: pubRaw)
        XCTAssertEqual(pubList.results?.first?.asAudiobookItem.isPublicDomain, true)
        XCTAssertEqual(pubList.results?.first?.asAudiobookItem.runtimeMin, 240)
    }
}
