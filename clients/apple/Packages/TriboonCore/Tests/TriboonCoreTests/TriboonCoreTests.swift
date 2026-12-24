import AVFoundation
import XCTest
@testable import TriboonCore

/// Answers by path: /api/server in JSON, a proxy page, a JSON 404, or nothing at all.
private final class ReachFixture: URLProtocol {
    nonisolated(unsafe) static var mode = ""
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        if Self.mode == "silent" {
            client?.urlProtocol(self, didFailWithError: URLError(.cannotConnectToHost))
            return
        }
        let (status, type): (Int, String) = Self.mode == "proxy" ? (502, "text/html") : Self.mode == "missing" ? (404, "application/json") : (200, "application/json")
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: ["Content-Type": type])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data("{}".utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
}

/// Only the listed addresses are Triboon. `other` answers as some other website; the rest is silent.
private final class ServerFixture: URLProtocol {
    nonisolated(unsafe) static var triboon: Set<String> = []
    nonisolated(unsafe) static var other: Set<String> = []
    nonisolated(unsafe) static var asked: [String] = []
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        let origin = (try? TriboonServerURL.origin(fromPageURL: request.url!.absoluteString)) ?? ""
        Self.asked.append(origin)
        guard Self.triboon.contains(origin) || Self.other.contains(origin) else {
            client?.urlProtocol(self, didFailWithError: URLError(.cannotConnectToHost))
            return
        }
        let found = Self.triboon.contains(origin)
        let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data((found ? #"{"version":"3.8.11","needsSetup":false}"# : "<html></html>").utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
}

private final class ReachLog: @unchecked Sendable {
    private let lock = NSLock()
    private var seen: [Bool] = []
    func add(_ value: Bool) { lock.lock(); seen.append(value); lock.unlock() }
    var last: Bool? { lock.lock(); defer { lock.unlock() }; return seen.last }
}

private final class CatalogFixture: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        do {
            let url = try XCTUnwrap(request.url)
            let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
            func param(_ name: String) -> String? { query.first { $0.name == name }?.value }
            let json: [String: Any]
            switch url.path {
            case "/api/audiobook/chapters/episode15":
                json = ["runtimeMs": 2640000, "chapters": [
                    ["title": "Opening", "startMs": 0],
                    ["title": "Break", "startMs": 1050000],
                    ["title": "Part 2", "startMs": 1324200],
                    ["title": "Credits", "startMs": 2600000],
                ]]
            case "/api/music/token/abc123def45":
                json = ["streamUrl": "/api/music/stream/abc123def45?t=fresh"]
            case "/api/tmdb/movie/popular", "/api/tmdb/movie/upcoming", "/api/tmdb/discover/movie", "/api/tmdb/search/multi":
                // Echo the query so the test can see exactly what was asked.
                let asked = query.filter { ["_rel", "_pf", "page"].contains($0.name) }.map { "\($0.name)=\($0.value ?? "")" }.sorted()
                json = ["results": [["id": 1, "title": asked.joined(separator: "&")]]]
            case "/api/tmdb/search/tv":
                XCTAssertNil(param("_rel"), "search stays complete")
                XCTAssertEqual(param("query"), "The Office")
                json = ["results": [
                    ["id": 2996, "name": "The Office", "first_air_date": "2001-07-09", "poster_path": "/uk.jpg"],
                    ["id": 2316, "name": "The Office", "first_air_date": "2005-03-24", "poster_path": "/us.jpg"]
                ]]
            case "/api/tmdb/tv/2316/season/8":
                json = ["season_number": 8, "episodes": [["id": 808, "season_number": 8, "episode_number": 12]]]
            case "/api/search":
                for (name, value) in ["q": "The Office", "year": "2005", "mediaType": "tv", "tmdbId": "2316", "season": "8", "ep": "12", "profileId": "tv"] {
                    XCTAssertEqual(param(name), value, name)
                }
                json = ["candidates": [["name": "S08E12", "pickKey": "release-12"]]]
            case "/api/play", "/api/prepare":
                var data = request.httpBody ?? Data()
                if data.isEmpty, let stream = request.httpBodyStream {
                    stream.open()
                    defer { stream.close() }
                    var bytes = [UInt8](repeating: 0, count: 4096)
                    while true {
                        let n = stream.read(&bytes, maxLength: bytes.count)
                        if n <= 0 { break }
                        data.append(bytes, count: n)
                    }
                }
                let body = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
                XCTAssertEqual(body["q"] as? String, "The Office")
                XCTAssertEqual(body["profileId"] as? String, "tv")
                XCTAssertEqual(body["mediaType"] as? String, "tv")
                for (name, value) in ["year": 2005, "tmdbId": 2316, "season": 8, "ep": 12] {
                    XCTAssertEqual(body[name] as? Int, value, name)
                }
                if url.path == "/api/play" { XCTAssertEqual(body["pickKey"] as? String, "release-12") }
                json = ["prepared": true, "id": "episode-12"]
            case "/api/libraries/greek/items", "/api/libraries/legacy/items", "/api/libraries/hidden/items", "/api/libraries/stale/items":
                XCTAssertEqual(param("_pf"), "tv")
                let offset = try XCTUnwrap(param("offset").flatMap(Int.init))
                let limit = try XCTUnwrap(param("limit").flatMap(Int.init))
                let q = try XCTUnwrap(param("q"))
                XCTAssertEqual(limit, 60)
                switch url.path {
                case "/api/libraries/greek/items":
                    XCTAssertEqual(q, "Αθήνα & Αθήνα")
                    XCTAssertEqual(offset, 60)
                    json = ["offset": 60, "limit": limit, "query": q, "total": 62, "hasMore": true,
                            "items": [["idx": 81, "title": "Athens", "watchKey": "local:greek:aabbccddeeff"]]]
                case "/api/libraries/legacy/items":
                    XCTAssertEqual(q, "کیان")
                    XCTAssertTrue([0, 60, 120].contains(offset))
                    let rows: [[String: Any]] = offset == 60 ? [] :
                        (offset == 0 ? [["idx": 3, "title": "Other"]] :
                            [["idx": 9, "title": "Kian", "originalTitle": "كيان"]])
                    json = ["offset": offset, "limit": limit, "items": rows, "hasMore": offset < 120]
                case "/api/libraries/hidden/items":
                    json = ["offset": offset, "limit": limit, "items": [], "hasMore": true]
                default:
                    json = ["offset": offset, "limit": limit, "query": "earlier", "items": [], "hasMore": false]
                }
            case "/api/libraries/long/items":
                XCTAssertEqual(param("showIdx"), "77")
                let offset = try XCTUnwrap(param("offset").flatMap(Int.init))
                let limit = try XCTUnwrap(param("limit").flatMap(Int.init))
                let end = min(301, offset + limit)
                let rows: [[String: Any]] = (offset..<end).map {
                    ["idx": 1000 + $0, "title": "Episode", "kind": "episode", "showIdx": 77, "s": 1 + ($0 / 25), "e": 1 + ($0 % 25)]
                }
                json = ["offset": offset, "limit": limit, "items": rows, "total": 301, "hasMore": end < 301]
            default:
                XCTFail("Unexpected fixture URL \(url.path)")
                throw URLError(.badURL)
            }
            let response = try XCTUnwrap(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil))
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: try JSONSerialization.data(withJSONObject: json))
            client?.urlProtocolDidFinishLoading(self)
        } catch { client?.urlProtocol(self, didFailWithError: error) }
    }
}

final class TriboonCoreTests: XCTestCase {
    func testOriginalLanguageFiltersTMDBMoviesAndShowsIndependentlyOfDubs() throws {
        let json = """
        [
          {"id":1,"title":"A","original_language":"fa","spoken_languages":[{"iso_639_1":"en"}]},
          {"id":2,"name":"B","original_language":"el"},
          {"id":3,"title":"C","original_language":"en"},
          {"id":4,"name":"D"},
          {"id":5,"title":"E","original_language":null}
        ]
        """
        let titles = try JSONDecoder().decode([TMDBTitle].self, from: Data(json.utf8))
            .map { $0.withMediaType($0.isTV ? "tv" : "movie") }
        XCTAssertEqual(CatalogLanguage(" FA ").matching(titles).map(\.id), [1])
        XCTAssertEqual(CatalogLanguage("el").matching(titles).map(\.id), [2])
        XCTAssertEqual(CatalogLanguage("en").matching(titles).map(\.id), [3])
        XCTAssertEqual(CatalogLanguage("all").matching(titles), titles)
        XCTAssertEqual(CatalogLanguage(nil).matching(titles), titles)
        XCTAssertEqual(CatalogLanguage("fa").label, "Persian")
        XCTAssertEqual(CatalogLanguage("el").label, "Greek")
    }

    func testCatalogLanguageDoesNotAlterDefaultRequestsOrAllowQueryInjection() {
        let initial = CatalogLanguage(nil)
        XCTAssertEqual(initial.label, "All languages")
        XCTAssertEqual(initial.discoverSuffix(), "")
        XCTAssertEqual(initial.discoverSuffix(topRated: true), "&with_original_language=en")
        let greek = CatalogLanguage("el")
        XCTAssertEqual(greek.discoverSuffix(), "&with_original_language=el")
        XCTAssertEqual(greek.discoverSuffix(topRated: true), "&with_original_language=el")
        let other = CatalogLanguage("sw")
        XCTAssertEqual(other.code, "sw")
        XCTAssertTrue(other.choices.contains(other))
        XCTAssertEqual(Set(greek.choices).count, greek.choices.count)
        for invalid in ["", "all", "eng", "12", "en&include_adult=true", "fa-IR", "éé", "a?"] {
            XCTAssertTrue(CatalogLanguage(invalid).isAll)
        }
    }

    func testHideComingSoonTagsEveryCatalogListButNeverSearch() async throws {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [CatalogFixture.self]
        let session = URLSession(configuration: cfg)
        defer { session.invalidateAndCancel() }
        for (choice, tag) in [(nil, ""), (true, "&_rel=1"), (false, "&_rel=0")] as [(Bool?, String)] {
            let api = TriboonAPIClient(baseOrigin: "https://tv.example.com", profileId: "tv", hideComingSoon: choice, session: session)
            let popular = try await api.fetchTMDB("movie/popular")
            XCTAssertEqual(popular.results.first?.title, "_pf=tv\(tag)")
            let grid = try await api.fetchTMDBDiscover(mediaType: "movie", page: 2)
            XCTAssertEqual(grid.results.first?.title, "_pf=tv\(tag)&page=2")
            let search = try await api.searchTMDB(query: "Dune")
            XCTAssertEqual(search.results.first?.title, "_pf=tv")
            XCTAssertEqual(api.withToken("t").hideComingSoon, choice)
        }
    }

    func testSearchToSourcesPrepareAndPlayPreservesSeriesIdentity() async throws {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [CatalogFixture.self]
        let session = URLSession(configuration: cfg)
        defer { session.invalidateAndCancel() }
        let api = TriboonAPIClient(baseOrigin: "https://tv.example.com", profileId: "tv", session: session)
        let shows = try await api.searchTMDBTV(query: "The Office")
        XCTAssertEqual(shows.map(\.id), [2996, 2316])
        let show = try XCTUnwrap(shows.first { $0.year == 2005 })
        let season = try await api.fetchTMDBSeason(tmdbId: show.id, season: 8)
        let ep = try XCTUnwrap(season.episodes.first)
        let sources = try await api.searchSources(title: show.displayTitle, type: "tv", year: show.year, tmdbId: show.id, season: ep.seasonNumber, episode: ep.episodeNumber)
        let pick = try XCTUnwrap(sources.candidates?.first?.pickKey)
        let ready = try await api.prepareCatalog(title: show.displayTitle, type: "tv", year: show.year, tmdbId: show.id, season: ep.seasonNumber, episode: ep.episodeNumber, profileId: "tv")
        XCTAssertEqual(ready.prepared, true)
        let played = try await api.playCatalog(title: show.displayTitle, type: "tv", year: show.year, tmdbId: show.id, season: ep.seasonNumber, episode: ep.episodeNumber, profileId: "tv", pickKey: pick)
        XCTAssertEqual(played.id, "episode-12")
        let local = try await api.fetchShowEpisodes(libId: "long", showIdx: 77)
        XCTAssertEqual(local.count, 301)
        XCTAssertEqual(local.last?.idx, 1300)
        XCTAssertEqual(local.last?.s, 13)
    }

    func testScopedLocalSearchPaginatesHiddenRowsAndKeepsServerResumeKeys() async throws {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [CatalogFixture.self]
        let session = URLSession(configuration: cfg)
        defer { session.invalidateAndCancel() }
        let api = TriboonAPIClient(baseOrigin: "https://tv.example.com", profileId: "tv", session: session)
        let match = try await api.fetchLibraryBatch(libId: "greek", query: "Αθήνα & Αθήνα", offset: 60)
        XCTAssertEqual(match.items.map(\.idx), [81])
        XCTAssertEqual(match.nextOffset, 120)
        XCTAssertEqual(match.items.first?.resumeKey(libId: "greek"), "local:greek:aabbccddeeff")
        XCTAssertEqual(match.items.first?.resumeKey(libId: "elsewhere"), "local:elsewhere:81")
        let legacy = try await api.fetchLibraryBatch(libId: "legacy", query: "کیان", offset: 0)
        XCTAssertEqual(legacy.items.map(\.idx), [9])
        XCTAssertNil(legacy.nextOffset)
        XCTAssertEqual(legacy.items.first?.resumeKey(libId: "legacy"), "local:legacy:9")
        XCTAssertTrue(LocalItem(idx: 1, title: "Αθήνα").matchesLegacyFilter("ΑΘΗΝΑ"))
        let hidden = try await api.fetchLibraryBatch(libId: "hidden", query: "word", offset: 0)
        XCTAssertEqual(hidden.nextOffset, 240)
        do {
            _ = try await api.fetchLibraryBatch(libId: "stale", query: "new", offset: 0)
            XCTFail("stale query was accepted")
        } catch let error as URLError { XCTAssertEqual(error.code, .cannotParseResponse) }
    }

    func testLateSourcesAndUnreleasedStatusStayWithTheirEpisode() throws {
        var state = CatalogSources()
        let early = "tv:2316:s1e1", later = "tv:2316:s8e12"
        let pending = state.begin(early)
        let current = state.begin(later)
        let empty = SourceSearchResponse(candidates: [], unreleased: true, camOnly: nil)
        state.finish(pending, response: empty)
        XCTAssertTrue(state.isLoading(later))
        XCTAssertFalse(state.isComingSoon(later))
        state.finish(current, response: empty)
        XCTAssertTrue(state.isComingSoon(later))
        XCTAssertFalse(state.isComingSoon(early))
        let retry = state.begin(later)
        let found = try JSONDecoder().decode(SourceSearchResponse.self, from: Data(#"{"unreleased":true,"candidates":[{"name":"S08E12","pickKey":"pick"}]}"#.utf8))
        state.finish(retry, response: found)
        XCTAssertFalse(state.isComingSoon(later))
        XCTAssertEqual(state.candidates(for: later).first?.pickKey, "pick")
        XCTAssertTrue(state.candidates(for: early).isEmpty)
        let failed = state.begin(early)
        state.finish(failed, response: nil)
        XCTAssertTrue(state.candidates(for: early).isEmpty)
    }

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

    func testAddressesToTry() throws {
        for (typed, expected) in [
            // Home: one plain address, no detour.
            ("192.168.1.20", ["http://192.168.1.20:7777"]),
            ("nas", ["http://nas:7777"]),
            ("nas.local:8080", ["http://nas.local:8080"]),
            ("http://10.0.0.5", ["http://10.0.0.5"]),
            // A name on the internet: protected first.
            ("stream.example.com", ["https://stream.example.com", "http://stream.example.com:7777"]),
            (" Stream.Example.com:7777 ", ["https://stream.example.com:7777", "http://stream.example.com:7777"]),
            ("http://stream.example.com", ["https://stream.example.com", "http://stream.example.com"]),
            ("http://stream.example.com:7777", ["http://stream.example.com:7777"]),
            // Never from protected to plain.
            ("https://stream.example.com", ["https://stream.example.com"]),
            ("https://stream.example.com:7777", ["https://stream.example.com:7777"]),
            ("203.0.113.9", ["http://203.0.113.9:7777"]),
            ("0xmedia.example.com", ["https://0xmedia.example.com", "http://0xmedia.example.com:7777"]),
            ("http://[2001:db8::1]:7777", ["http://[2001:db8::1]:7777"]),
        ] {
            XCTAssertEqual(try TriboonServerURL.candidates(typed), expected, typed)
        }
        XCTAssertThrowsError(try TriboonServerURL.candidates("ftp://example.com"))
        XCTAssertThrowsError(try TriboonServerURL.candidates("stream.example.com/path"))
    }

    func testUnprotectedMeansPlainHttpOutsideTheHome() {
        for home in ["10.1.2.3", "127.0.0.1", "169.254.1.1", "172.16.0.1", "172.31.255.1", "192.168.0.9", "100.64.0.1",
                     "100.127.9.9", "[::1]", "[fd00::1]", "[fe80::1]", "[::ffff:192.168.1.2]", "nas", "nas.local",
                     "nas.lan", "nas.home.arpa", "localhost", "nas.local.", "localhost.", "0xnas"] {
            XCTAssertFalse(TriboonServerURL.isUnprotected("http://\(home):7777"), home)
        }
        for away in ["stream.example.com", "8.8.8.8", "172.15.0.1", "172.32.0.1", "100.63.0.1", "100.128.0.1", "192.169.0.1",
                     "[2001:db8::1]", "[::ffff:8.8.8.8]", "3232235777", "0x7f000001", "010.0.0.1", "com.", "stream\u{3002}example\u{3002}com",
                     "stream\u{ff0e}example\u{ff0e}com", "stream\u{ff61}example\u{ff61}com", "0x7f.0.0.1", "192.168.1", "192.168.1.2.example.com",
                     "nas.local.example.com", "10.0.0.1.nip.io", "box.tail.ts.net"] {
            XCTAssertTrue(TriboonServerURL.isUnprotected("http://\(away):7777"), away)
            XCTAssertFalse(TriboonServerURL.isUnprotected("https://\(away):7777"), away)
        }
    }

    func testFindServerPrefersProtectedAndAsksBeforePlainHttp() async throws {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [ServerFixture.self]
        let session = URLSession(configuration: cfg)
        defer { session.invalidateAndCancel() }
        func find(_ typed: String, triboon: Set<String>, other: Set<String> = [], approved: String? = nil, saved: String? = nil) async -> String {
            ServerFixture.triboon = triboon
            ServerFixture.other = other
            ServerFixture.asked = []
            do {
                return try await TriboonAPIClient.findServer(typed, approved: approved, saved: saved, session: session).origin
            } catch let error as UnprotectedServerError {
                return "ask \(error.origin)"
            } catch let error as TriboonAPIError {
                return error.localizedDescription
            } catch {
                return "silent"
            }
        }
        let safe = "https://stream.example.com", plain = "http://stream.example.com:7777"

        var got = await find("stream.example.com", triboon: [safe, plain])
        XCTAssertEqual(got, safe)
        XCTAssertEqual(ServerFixture.asked, [safe], "the plain address is not touched when the protected one works")

        got = await find("stream.example.com", triboon: [plain])
        XCTAssertEqual(got, "ask \(plain)")
        got = await find("stream.example.com", triboon: [plain], other: [safe])
        XCTAssertEqual(got, "ask \(plain)", "another website on the same name")

        got = await find(plain, triboon: [plain], approved: plain)
        XCTAssertEqual(got, plain)
        got = await find(plain, triboon: [plain], approved: "http://other.example.com:7777")
        XCTAssertEqual(got, "ask \(plain)", "a yes counts for one address only")

        let short = "http://stream.example.com"
        got = await find(short, triboon: [short], approved: short)
        XCTAssertEqual(got, short)
        XCTAssertEqual(ServerFixture.asked, [short], "after a yes the address is not looked for again")

        got = await find("stream.example.com", triboon: [plain], saved: plain)
        XCTAssertEqual(got, plain, "a saved address had its yes before")
        got = await find("stream.example.com", triboon: [safe, plain], saved: plain)
        XCTAssertEqual(got, safe, "a protected address that came later is found")

        got = await find(safe, triboon: [plain, "http://stream.example.com"])
        XCTAssertEqual(got, "silent", "a typed https:// never becomes http://")
        XCTAssertEqual(ServerFixture.asked, [safe])

        got = await find("192.168.1.20", triboon: ["http://192.168.1.20:7777"])
        XCTAssertEqual(got, "http://192.168.1.20:7777")
        got = await find("stream.example.com", triboon: [], other: [plain])
        XCTAssertEqual(got, "This address did not respond as a Triboon server.", "an answer is reported before silence")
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

    func testWatchlistFilterUsesFullKeysAndNeverChangesServerOrder() throws {
        let raw = #"""
        [
          {"key":"tmdb:movie:123","addedAt":30,"meta":{"title":"Film"}},
          {"key":"tmdb:tv:123","addedAt":50,"meta":{"title":"Series"}},
          {"key":"library:456","meta":{"title":"Series Two","type":"tv","tmdbId":456}}
        ]
        """#.data(using: .utf8)!
        let rows = try JSONDecoder().decode([WatchlistItem].self, from: raw)
        let original = rows
        XCTAssertEqual(WatchlistSelection().apply(to: rows).map(\.id), ["tmdb:tv:123", "tmdb:movie:123", "library:456"])
        XCTAssertEqual(WatchlistSelection(filter: .movies).apply(to: rows).map(\.id), ["tmdb:movie:123"])
        XCTAssertEqual(WatchlistSelection(filter: .shows, sort: .descending).apply(to: rows).map(\.id),
                       ["library:456", "tmdb:tv:123"])
        XCTAssertTrue(WatchlistSelection(filter: .movies).apply(to: [rows[1]]).isEmpty)
        for type in ["show", "episode"] {
            let entry = WatchlistItem(key: "library:789", meta: .init(title: "Series", type: type, tmdbId: 789))
            XCTAssertEqual(WatchlistSelection(filter: .shows).apply(to: [entry]).first?.toTMDBTitle()?.watchKey, "tmdb:tv:789")
        }
        XCTAssertEqual(rows, original)
    }

    func testWatchlistStableDatesAndNaturalTitleOrder() {
        let rows = [
            WatchlistItem(key: "a", addedAt: nil, meta: .init(title: "Film 10")),
            WatchlistItem(key: "b", addedAt: 42, meta: .init(title: "film 2")),
            WatchlistItem(key: "c", addedAt: 42, meta: .init(title: "Film 2")),
            WatchlistItem(key: "d", addedAt: 0, meta: .init(title: "Zulu")),
            WatchlistItem(key: "e", addedAt: 10, meta: .init(title: "Alpha")),
        ]
        func ids(_ order: WatchlistSelection.Sort) -> [String] {
            WatchlistSelection(sort: order).apply(to: rows).map(\.id)
        }
        XCTAssertEqual(ids(.newest), ["b", "c", "e", "a", "d"])
        XCTAssertEqual(ids(.oldest), ["e", "b", "c", "a", "d"])
        XCTAssertEqual(ids(.ascending), ["e", "b", "c", "a", "d"])
        XCTAssertEqual(ids(.descending), ["d", "a", "b", "c", "e"])
        XCTAssertTrue(WatchlistSelection().apply(to: []).isEmpty)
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

    func testAccountRestrictionFiltersAudiobooksWithoutChangingSyncedMenu() throws {
        let prefs = MenuPrefs(order: ["lib:books", "audiobooks", "music", "home"], hidden: ["calendar"])
        let original = prefs.resolvedOrder(libraryIds: ["books"])
        let user = try JSONDecoder().decode(TriboonUser.self, from:
            Data(#"{"id":"1","name":"Test","audiobooksAllowed":false}"#.utf8))
        let restricted = prefs.resolvedOrder(libraryIds: ["books"], audiobooksAllowed: user.audiobooksAllowed)
        XCTAssertEqual(restricted, original.filter { $0 != "audiobooks" })
        XCTAssertTrue(restricted.contains("home"))
        XCTAssertEqual(Array(restricted.prefix(2)), ["lib:books", "music"])
        XCTAssertEqual(prefs.resolvedOrder(libraryIds: ["books"], audiobooksAllowed: true), original)
        let saved = try JSONDecoder().decode(MenuPrefs.self, from: JSONEncoder().encode(prefs))
        XCTAssertEqual(saved.order, ["lib:books", "audiobooks", "music", "home"])
        XCTAssertEqual(saved.hidden, ["calendar"])
        XCTAssertTrue(saved.known.contains("audiobooks"))
    }

    func testMissingAudiobookPermissionKeepsLegacyMenusAndExplicitDenialSurvivesDefaultInsertion() throws {
        let user = try JSONDecoder().decode(TriboonUser.self, from: Data(#"{"id":"2","name":"Legacy"}"#.utf8))
        let prefs = MenuPrefs(order: ["home", "music"], hidden: ["audiobooks"])
        XCTAssertTrue(prefs.resolvedOrder(libraryIds: [], audiobooksAllowed: user.audiobooksAllowed).contains("audiobooks"))
        XCTAssertFalse(prefs.resolvedOrder(libraryIds: [], audiobooksAllowed: false).contains("audiobooks"))
        XCTAssertEqual(prefs.hidden, ["audiobooks"])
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

    @MainActor
    func testVideoSurfacesDetachOnStopAndReturnOnLoadWithoutRetainingViews() async throws {
        let coordinator = TriboonPlaybackCoordinator()
        let first = AVPlayerLayer()
        let preview = AVPlayerLayer()
        coordinator.attachVideoLayer(first)
        coordinator.attachVideoLayer(preview)
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".mp4")
        let request = TriboonPlaybackRequest(title: "Test", candidateURLs: [url])
        coordinator.load(request)
        XCTAssertTrue(first.player === coordinator.player)
        XCTAssertTrue(preview.player === coordinator.player)
        coordinator.stop(notify: false)
        XCTAssertNil(first.player)
        XCTAssertNil(preview.player)
        coordinator.detachVideoLayer(preview)
        coordinator.load(request)
        XCTAssertTrue(first.player === coordinator.player)
        XCTAssertNil(preview.player)
        coordinator.stop(notify: false)
        weak var dropped: AVPlayerLayer?
        autoreleasepool {
            let temporary = AVPlayerLayer()
            coordinator.attachVideoLayer(temporary)
            dropped = temporary
        }
        // Core Animation may keep a new layer alive until its transaction commits.
        for _ in 0..<40 where dropped != nil { try await Task.sleep(nanoseconds: 25_000_000) }
        XCTAssertNil(dropped)
        withExtendedLifetime(coordinator) {}
    }

    func testFileSubtitleRequestsFollowTheTitleClockOnlyForGrowingTracks() throws {
        let address = try XCTUnwrap(URL(string: "https://tv.example.com/api/filesub/abc/0?t=example&at=1"))
        var window = try XCTUnwrap(FileSubtitleWindow(address))
        func positions(_ url: URL?) -> [Double] {
            guard let url else { return [] }
            let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
            XCTAssertEqual(items.first(where: { $0.name == "t" })?.value, "example")
            return items.filter { $0.name == "at" }.compactMap { Double($0.value ?? "") }
        }
        XCTAssertNil(window.request(at: .nan))
        XCTAssertEqual(positions(window.request(at: 23.6)), [24])
        XCTAssertNil(window.request(at: 23.6), "paused")
        XCTAssertNil(window.request(at: 26), "do not request on every tick")
        XCTAssertNil(window.request(at: 37, loadedThrough: 94))
        XCTAssertEqual(positions(window.request(at: 81, loadedThrough: 94)), [81])
        XCTAssertEqual(positions(window.request(at: 430, seeking: true)), [430])
        XCTAssertEqual(positions(window.request(at: 12, loadedThrough: 500, seeking: true)), [12])
        for path in ["releasesub/abc/l0", "subtitle/abc/1", "ossubs/abc"] {
            XCTAssertNil(FileSubtitleWindow(try XCTUnwrap(URL(string: "https://tv.example.com/api/\(path)"))))
        }
    }

    func testLocalEpisodeQueueStaysInShowAndSkipsAlternateFiles() throws {
        func ep(_ idx: Int, _ s: Int, _ e: Int, show: Int = 0, lib: String = "a") -> LocalItem {
            LocalItem(idx: idx, showIdx: show, kind: "episode", title: "Series", s: s, e: e, libraryId: lib)
        }
        let selected = ep(4, 1, 1)
        let second = ep(5, 1, 2)
        let last = ep(6, 2, 1)
        let rows = [last, ep(8, 1, 2), ep(9, 0, 1), ep(2, 1, 1), second, selected,
                    selected, ep(10, 1, 3, show: 7), ep(11, 1, 4, lib: "b")]
        let queue = try XCTUnwrap(LocalEpisodeQueue(current: selected, episodes: rows))
        XCTAssertEqual(queue.items.map(\.idx), [9, 4, 5, 6])
        XCTAssertEqual(queue.next, second)
        XCTAssertEqual(LocalEpisodeQueue(current: second, episodes: rows)?.next, last)
        XCTAssertNil(try XCTUnwrap(LocalEpisodeQueue(current: last, episodes: rows)).next)
        XCTAssertNil(LocalEpisodeQueue(current: ep(55, 1, 1), episodes: rows))
        XCTAssertNil(LocalEpisodeQueue(current: selected, episodes: []))
    }

    @MainActor
    func testEpisodeReplacementKeepsTheSurfaceAndIgnoresTheOldEndEvent() async throws {
        let coordinator = TriboonPlaybackCoordinator()
        let layer = AVPlayerLayer()
        coordinator.attachVideoLayer(layer)
        defer { coordinator.stop(notify: false) }
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let first = TriboonPlaybackRequest(title: "E1", candidateURLs: [folder.appendingPathComponent("e1.mp4")], playbackToken: 8)
        let second = TriboonPlaybackRequest(title: "E2", candidateURLs: [folder.appendingPathComponent("e2.mp4")], playbackToken: 9)
        var ended: [Int] = []
        coordinator.onEnded = { _, _, token in ended.append(token) }
        coordinator.load(first)
        let oldItem = try XCTUnwrap(coordinator.player.currentItem)
        coordinator.load(second)
        let newItem = try XCTUnwrap(coordinator.player.currentItem)
        XCTAssertFalse(oldItem === newItem)
        XCTAssertTrue(layer.player === coordinator.player)
        NotificationCenter.default.post(name: .AVPlayerItemDidPlayToEndTime, object: oldItem)
        XCTAssertTrue(ended.isEmpty)
        XCTAssertEqual(coordinator.currentRequest?.id, second.id)
        XCTAssertFalse(coordinator.hasReachedEnd)
        NotificationCenter.default.post(name: .AVPlayerItemDidPlayToEndTime, object: newItem)
        XCTAssertEqual(ended, [9])
    }

    func testGrowingHLSWindowIsNotTitleDuration() throws {
        for (path, offset) in [("/api/hls/m", 0.0), ("/api/hls/m?start=0", 0), ("/api/hls/m?start=600", 600)] {
            let url = try XCTUnwrap(URL(string: "https://tv.example.com" + path))
            for window in [Double.nan, Double.infinity, 0, 100, 180] {
                let duration = TriboonPlaybackCoordinator.titleDurationSeconds(
                    url: url, known: 0, itemDur: window, activeStartOffset: offset
                )
                XCTAssertEqual(duration, 0, "An in-progress playlist cannot establish a completion percentage")
                XCTAssertEqual(TriboonPlaybackCoordinator.titleDurationSeconds(
                    url: url, known: 2400, itemDur: window, activeStartOffset: offset
                ), 2400, "Use late runtime metadata without adding the resume offset again")
            }
            XCTAssertEqual(TriboonPlaybackCoordinator.titleDurationSeconds(
                url: url, known: 0, itemDur: 100, activeStartOffset: offset, didEnd: true
            ), offset + 100)
        }
        let mp4 = try XCTUnwrap(URL(string: "https://tv.example.com/api/stream/m"))
        XCTAssertEqual(TriboonPlaybackCoordinator.titleDurationSeconds(
            url: mp4, known: 0, itemDur: 100, activeStartOffset: 0
        ), 100)
    }

    @MainActor
    func testEndAppliesToCurrentPlaybackOnly() async throws {
        let player = TriboonPlaybackCoordinator()
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".mp4")
        let request = TriboonPlaybackRequest(title: "Test", candidateURLs: [url])
        player.load(request)
        let item = try XCTUnwrap(player.player.currentItem)
        XCTAssertFalse(player.hasReachedEnd)
        NotificationCenter.default.post(name: .AVPlayerItemDidPlayToEndTime, object: item)
        XCTAssertTrue(player.hasReachedEnd)
        player.seek(toTitleSeconds: 0)
        XCTAssertTrue(player.hasSeeked)
        XCTAssertFalse(player.hasReachedEnd)
        player.load(request)
        XCTAssertFalse(player.hasSeeked)
        NotificationCenter.default.post(name: .AVPlayerItemDidPlayToEndTime, object: item)
        XCTAssertFalse(player.hasReachedEnd)
        player.stop(notify: false)
    }

    func testCombinedEpisodeUsesOnlyMatchingEmbeddedChapterWithoutResume() async throws {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [CatalogFixture.self]
        let session = URLSession(configuration: cfg)
        defer { session.invalidateAndCancel() }
        let api = TriboonAPIClient(baseOrigin: "https://tv.example.com", session: session)
        let response = try JSONDecoder().decode(PlayResponse.self, from:
            Data(#"{"id":"episode15","episodePart":{"index":2,"of":2}}"#.utf8))
        let part = try XCTUnwrap(response.episodePart)
        XCTAssertTrue(part.needsChapter(resumeSeconds: 0, resumeFraction: 0))
        XCTAssertFalse(part.needsChapter(resumeSeconds: 1, resumeFraction: 0))
        XCTAssertFalse(part.needsChapter(resumeSeconds: 0, resumeFraction: 0.4))
        let mountID = try XCTUnwrap(response.id)
        let chapters = try await api.fetchEmbeddedChapters(mountId: mountID)
        XCTAssertEqual(part.chapterStart(in: chapters, fileDuration: 2640), 1324.2)
        XCTAssertEqual(part.chapterStart(in: chapters, fileDuration: nil), 1324.2)
        XCTAssertNil(part.chapterStart(in: chapters, fileDuration: 1200))
        XCTAssertNil(EpisodePart(index: 1, of: 2).chapterStart(in: chapters, fileDuration: 2640))
        XCTAssertNil(EpisodePart(index: 3, of: 2).chapterStart(in: chapters, fileDuration: nil))
        let empty = AudiobookChaptersResponse(chapters: [], runtimeMs: nil)
        XCTAssertNil(part.chapterStart(in: empty, fileDuration: 2640))
        XCTAssertNil(part.chapterStart(in: empty, fileDuration: nil))
    }

    func testLongMusicQueueCanRenewItsTrackURL() async throws {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [CatalogFixture.self]
        let session = URLSession(configuration: cfg)
        defer { session.invalidateAndCancel() }
        let api = TriboonAPIClient(baseOrigin: "https://tv.example.com", session: session)
        let fresh = try await api.resolveMusicStreamURL(trackId: "abc123def45")
        XCTAssertEqual(fresh.absoluteString, "https://tv.example.com/api/music/stream/abc123def45?t=fresh")
    }

    func testTrackResponseUsesRelativeIndexesAndShortLanguages() throws {
        let data = Data(#"""
        {
          "available": true,
          "audio": [{"index":1,"rel":0,"codec":"eac3","lang":"eng"},{"index":2,"rel":1,"lang":"spa"}],
          "subs": [{"index":3,"rel":0,"codec":"subrip","lang":"eng","text":true},{"rel":1,"lang":"spa"}]
        }
        """#.utf8)
        let tracks = try JSONDecoder().decode(TracksResponse.self, from: data)
        XCTAssertEqual(tracks.audio?.map(\.index), [0, 1])
        XCTAssertEqual(tracks.subs?.map(\.index), [0, 1])
        XCTAssertEqual(tracks.audio?.compactMap(\.language), ["eng", "spa"])
        XCTAssertEqual(tracks.subs?.compactMap(\.language), ["eng", "spa"])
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

    func testPublicAudiobookCheckpointUsesWebKeyAndRoundTripsPartAndTime() throws {
        let book = AudiobookItem(key: "book:12", title: "A Classic", author: "Author",
                                 cover: "cover.png", source: "archive")
        XCTAssertEqual(book.watchKey, "audiobook:pub:archive:book:12")
        let row = try XCTUnwrap(book.progressRow(track: 2, count: 4, offset: 40.8, duration: 80))
        let encoded = try JSONEncoder().encode(row)
        let restored = try JSONDecoder().decode(WatchRow.self, from: encoded)
        XCTAssertEqual(restored.key, book.watchKey)
        XCTAssertEqual(restored.position, 628)
        XCTAssertEqual(restored.duration, 1000)
        XCTAssertEqual(restored.meta?.abTrack, 2)
        XCTAssertEqual(restored.meta?.abTracks, 4)
        XCTAssertEqual(restored.meta?.abOffset, 40)
        XCTAssertEqual(restored.meta?.author, "Author")
        XCTAssertEqual(restored.meta?.cover, "cover.png")
        XCTAssertEqual(restored.audiobookResume(trackCount: 4).track, 2)
        XCTAssertEqual(restored.audiobookResume(trackCount: 4).offset, 40)
        XCTAssertFalse(restored.isResumable)
        XCTAssertEqual(restored.audiobookResume(trackCount: 1).offset, 0)
        XCTAssertEqual(restored.audiobookResume(trackCount: 5).track, 0)
    }

    func testAudiobookWebCheckpointsAndSingleFileSeek() throws {
        let web = Data(#"{"key":"audiobook:pub:librivox:15","position":500,"duration":1000,"meta":{"abTrack":0,"abTracks":1,"abOffset":120}}"#.utf8)
        let saved = try JSONDecoder().decode(WatchRow.self, from: web)
        let classic = AudiobookItem(key: "15", title: "Part One", source: "librivox")
        XCTAssertEqual(saved.key, classic.watchKey)
        XCTAssertEqual(saved.audiobookResume(trackCount: 1).offset, 120)
        XCTAssertEqual(classic.progressRow(track: 0, count: 1, offset: 120, duration: 240)?.meta?.abOffset, 120)

        let book = AudiobookItem(asin: "B000012345", title: "Novel")
        let single = try XCTUnwrap(book.progressRow(track: 0, count: 1, offset: 88, duration: 750))
        XCTAssertEqual(single.key, "audiobook:B000012345")
        XCTAssertNil(single.meta?.abTrack)
        XCTAssertEqual(single.position, 88)
        XCTAssertEqual(single.duration, 750)
        XCTAssertEqual(single.audiobookResume(trackCount: 1).offset, 88)
        XCTAssertEqual(single.audiobookResume(trackCount: 3).offset, 0)
        let part = try XCTUnwrap(book.progressRow(track: 1, count: 3, offset: 1, duration: 150))
        XCTAssertEqual(part.audiobookResume(trackCount: 3).offset, 1)
        XCTAssertEqual(part.audiobookResume(trackCount: 3).track, 1)
        XCTAssertEqual(book.progressRow(track: 2, count: 3, offset: 150, duration: 150)?.watched, true)
        XCTAssertNil(book.progressRow(track: 0, count: 3, offset: 0, duration: .nan))
        XCTAssertNil(book.progressRow(track: 3, count: 3, offset: 10, duration: 200))
        XCTAssertNil(book.progressRow(track: 0, count: 3, offset: .infinity, duration: 200))
    }

    func testKnownForNewestFirstAcrossMoviesAndTV() throws {
        let data = Data(#"""
        {
          "id": 1, "name": "Test", "combined_credits": {
            "cast": [
              { "id": 1, "media_type": "movie", "poster_path": "/old", "release_date": "1999-01-01", "vote_average": 10 },
              { "id": 1, "media_type": "tv", "poster_path": "/show", "first_air_date": "2024-02-29", "release_date": "2099-01-01", "vote_average": 4 },
              { "id": 2, "media_type": "movie", "poster_path": "/tie", "release_date": "2024-02-29", "first_air_date": "2099-01-01", "vote_average": 6 },
              { "id": 3, "media_type": "movie", "poster_path": "/month", "release_date": "2024-02" },
              { "id": 4, "media_type": "tv", "poster_path": "/year", "first_air_date": "2024" },
              { "id": 5, "media_type": "movie", "poster_path": "/invalid", "release_date": "2099-02-29", "vote_average": 9 },
              { "id": 6, "media_type": "tv", "poster_path": "/undated", "vote_average": 8 },
              { "id": 7, "media_type": "movie", "poster_path": "/bad", "release_date": "2099-13", "vote_average": 7 },
              { "id": 8, "media_type": "movie", "release_date": "2099-12-31" }
            ],
            "crew": [
              { "id": 1, "media_type": "movie", "poster_path": "/new", "release_date": "2090-07-14", "vote_average": 1 },
              { "id": 9, "media_type": "movie", "poster_path": "/crew", "release_date": "2024-10-01" }
            ]
          }
        }
        """#.utf8)
        let works = try JSONDecoder().decode(TMDBPersonDetail.self, from: data).filmography
        XCTAssertEqual(works.map(\.watchKey), [
            "tmdb:movie:1", "tmdb:movie:9", "tmdb:movie:2", "tmdb:tv:1", "tmdb:movie:3",
            "tmdb:tv:4", "tmdb:movie:5", "tmdb:tv:6", "tmdb:movie:7"
        ])
        XCTAssertEqual(works.first?.posterPath, "/new")
    }

    func testKnownForCapsAfterRankingAndDeduplication() {
        let cast = (1...40).map { id in
            TMDBTitle(id: id, mediaType: "movie", posterPath: "/\(id)", releaseDate: "\(1980 + id)-01-01")
        }
        let person = TMDBPersonDetail(id: 1, name: "Test", biography: nil, knownForDepartment: nil,
                                      birthday: nil, placeOfBirth: nil, profilePath: nil,
                                      combinedCredits: TMDBPersonCredits(cast: cast, crew: [cast[39]]))
        XCTAssertEqual(person.filmography.map(\.id), Array((5...40).reversed()))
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

        // 3) Undated credits retain the rating fallback after deduplication.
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

    func testConnectionScreenPicksTheRightStateAndNeverBlamesTheSignIn() {
        XCTAssertEqual(TriboonConnection.classify(hasNetwork: false, status: 0), .none)
        XCTAssertEqual(TriboonConnection.classify(hasNetwork: true, status: 0), .silent)
        XCTAssertEqual(TriboonConnection.classify(hasNetwork: true, status: 404), .silent)
        XCTAssertEqual(TriboonConnection.classify(hasNetwork: true, status: 500), .silent)
        for status in [502, 503, 504] {
            XCTAssertEqual(TriboonConnection.classify(hasNetwork: true, status: status), .starting)
            XCTAssertEqual(TriboonConnection.classify(hasNetwork: false, status: status), .starting)
        }
        for status in [0, 404, 500, 502, 530] { XCTAssertTrue(TriboonConnection.serverIsAway(status)) }
        for status in [200, 204, 302, 401, 403, 429] { XCTAssertFalse(TriboonConnection.serverIsAway(status)) }

        XCTAssertEqual(TriboonConnection.awayStatus(of: URLError(.timedOut)), 0)
        XCTAssertEqual(TriboonConnection.awayStatus(of: URLError(.notConnectedToInternet)), 0)
        XCTAssertEqual(TriboonConnection.awayStatus(of: TriboonAPIError.serverError(502, "HTTP 502")), 502)
        XCTAssertNil(TriboonConnection.awayStatus(of: URLError(.cancelled)))
        XCTAssertNil(TriboonConnection.awayStatus(of: TriboonAPIError.unauthorized))
        XCTAssertNil(TriboonConnection.awayStatus(of: TriboonAPIError.serverError(403, "Forbidden")))
        XCTAssertNil(TriboonConnection.awayStatus(of: CancellationError()))
    }

    func testRequestsTellWhetherTheServerItselfAnswered() async {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [ReachFixture.self]
        let log = ReachLog()
        let api = TriboonAPIClient(baseOrigin: "http://triboon.test", onReach: { log.add($0) }, session: URLSession(configuration: cfg)).withToken("t")
        for (mode, answered) in [("silent", false), ("ok", true), ("proxy", false), ("missing", true)] {
            ReachFixture.mode = mode
            _ = try? await api.fetchTMDB("movie/popular")
            XCTAssertEqual(log.last, answered, mode)
        }
    }
}
