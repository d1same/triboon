import Foundation

public enum TriboonAPIError: Error, LocalizedError, Sendable {
    case invalidURL
    case notTriboonServer
    case unauthorized
    case serverError(Int, String)

    public var errorDescription: String? {
        switch self {
        case .invalidURL: return "Invalid server URL."
        case .notTriboonServer: return "This address did not respond as a Triboon server."
        case .unauthorized: return "Session expired. Please sign in again."
        case .serverError(_, let message): return message.isEmpty ? "Server request failed." : message
        }
    }
}

/// Refuses HTTP redirects on API requests so Authorization and x-triboon-profile headers are never forwarded.
private final class NoRedirectSessionDelegate: NSObject, URLSessionTaskDelegate, Sendable {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

/// Async/await REST client for Triboon's `/api/*` endpoints (shared by iOS Connect validation and the native tvOS app).
public final class TriboonAPIClient: Sendable {
    public let baseOrigin: String
    public let token: String?
    public let profileProof: String?
    public let profileId: String?
    /// Hide coming soon: true hides titles that are not out yet, false shows them, nil lets the server
    /// use the choice saved on the profile.
    public let hideComingSoon: Bool?
    /// Told after every request whether the server itself answered.
    private let onReach: (@Sendable (Bool) -> Void)?
    private let session: URLSession

    /// Dedicated ephemeral API URLSession: zero disk cache (protects tokens/invites from Cache.db),
    /// no cookie persistence, no cross-origin redirect forwarding, and isolated from AsyncImage's pool.
    private static let noRedirectDelegate = NoRedirectSessionDelegate()
    public static let defaultAPISession: URLSession = {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.urlCache = nil
        cfg.httpCookieStorage = nil
        cfg.httpShouldSetCookies = false
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        cfg.httpMaximumConnectionsPerHost = 8
        return URLSession(configuration: cfg, delegate: noRedirectDelegate, delegateQueue: nil)
    }()

    private static let sharedDecoder = JSONDecoder()
    private static let sharedEncoder = JSONEncoder()

    public init(
        baseOrigin: String,
        token: String? = nil,
        profileProof: String? = nil,
        profileId: String? = nil,
        hideComingSoon: Bool? = nil,
        onReach: (@Sendable (Bool) -> Void)? = nil,
        session: URLSession? = nil
    ) {
        self.baseOrigin = baseOrigin
        self.token = token
        self.profileProof = profileProof
        self.profileId = profileId
        self.hideComingSoon = hideComingSoon
        self.onReach = onReach
        self.session = session ?? Self.defaultAPISession
    }

    public func withToken(_ token: String?) -> TriboonAPIClient {
        TriboonAPIClient(
            baseOrigin: baseOrigin,
            token: token,
            profileProof: profileProof,
            profileId: profileId,
            hideComingSoon: hideComingSoon,
            onReach: onReach,
            session: session
        )
    }

    public func verifyProfilePin(profileId: String, pin: String) async throws -> ProfilePinVerifyResponse {
        let safeId = try validatedSegment(profileId)
        return try await request("POST", "/api/me/profiles/\(safeId)/verify", body: ["pin": pin])
    }

    public func createProfile(
        name: String,
        level: Int = 4,
        pin: String? = nil,
        allowLiveTv: Bool = true,
        password: String? = nil
    ) async throws -> TriboonProfile {
        var body: [String: Any] = [
            "name": name,
            "level": max(0, min(4, level)),
            "allowLiveTv": allowLiveTv,
        ]
        if let pin, !pin.isEmpty { body["pin"] = pin }
        if let password, !password.isEmpty { body["password"] = password }
        return try await request("POST", appendProfileParam("/api/me/profiles"), body: body)
    }

    public func deleteProfile(profileId: String, password: String? = nil) async throws {
        let safeId = try validatedSegment(profileId)
        var body: [String: Any] = [:]
        if let password, !password.isEmpty { body["password"] = password }
        let _: EmptyResponse = try await request("POST", appendProfileParam("/api/me/profiles/\(safeId)/delete"), body: body)
    }

    public func setProfilePin(profileId: String, password: String, pin: String?) async throws -> ProfilePinVerifyResponse {
        let safeId = try validatedSegment(profileId)
        var body: [String: Any] = ["password": password]
        body["pin"] = (pin?.isEmpty == false) ? pin! : NSNull()
        struct PinRes: Decodable { let proof: String? }
        let res: PinRes = try await request("POST", appendProfileParam("/api/me/profiles/\(safeId)/pin"), body: body)
        return ProfilePinVerifyResponse(ok: true, proof: res.proof)
    }

    public func pickProfileAvatar(profileId: String, avatar: String?) async throws -> TriboonProfile {
        let safeId = try validatedSegment(profileId)
        if let avatar, !avatar.isEmpty {
            guard avatar.range(of: #"^av(0[1-9]|1\d|20)$"#, options: .regularExpression) != nil else {
                throw TriboonAPIError.invalidURL
            }
        }
        var body: [String: Any] = [:]
        body["avatar"] = (avatar?.isEmpty == false) ? avatar! : NSNull()
        return try await request("POST", appendProfileParam("/api/me/profiles/\(safeId)/avatar"), body: body)
    }

    public func saveIPTVHiddenGroups(_ groups: [String]) async throws {
        let _: EmptyResponse = try await request("POST", appendProfileParam("/api/iptv/groups"), body: ["hidden": groups])
    }

    // MARK: - Trakt

    public func fetchTraktStatus() async throws -> TraktStatusResponse {
        try await request("GET", "/api/trakt/status")
    }

    public func startTraktLink() async throws -> TraktLinkStartResponse {
        try await request("POST", "/api/trakt/link", body: [:])
    }

    public func pollTraktLink() async throws -> TraktLinkPollResponse {
        try await request("POST", "/api/trakt/poll", body: [:])
    }

    public func syncTrakt() async throws -> TraktSyncResponse {
        try await request("POST", "/api/trakt/sync", body: [:], timeout: 45)
    }

    public func unlinkTrakt() async throws {
        let _: EmptyResponse = try await request("POST", "/api/trakt/unlink", body: [:])
    }

    // MARK: - Music & Audiobooks

    public func fetchMusicHome() async throws -> MusicHomeResponse {
        try await request("GET", appendProfileParam("/api/music/home"), timeout: 25)
    }

    public func searchMusic(query: String, limit: Int = 24) async throws -> [MusicTrack] {
        var items = [
            URLQueryItem(name: "q", value: query),
            URLQueryItem(name: "limit", value: String(max(1, min(40, limit)))),
        ]
        if let profileId, !profileId.isEmpty {
            items.append(URLQueryItem(name: "_pf", value: profileId))
        }
        let res: MusicSearchResponse = try await request("GET", pathWithQuery("/api/music/search", items: items), timeout: 25)
        return res.results ?? []
    }

    public func resolveMusicStreamURL(trackId: String) async throws -> URL {
        guard trackId.range(of: #"^[\w-]{11}$"#, options: .regularExpression) != nil else {
            throw TriboonAPIError.invalidURL
        }
        let res: StreamURLResponse = try await request("GET", "/api/music/token/\(trackId)", timeout: 15)
        guard let url = TriboonServerURL.sanitizeMediaURL(res.streamUrl, baseOrigin: baseOrigin, requireSameOrigin: true) else {
            throw TriboonAPIError.serverError(502, "Track stream unavailable.")
        }
        return url
    }

    public func browseAudiobooks(sort: String = "bestsellers") async throws -> [AudiobookItem] {
        var items = [URLQueryItem(name: "sort", value: sort)]
        if let profileId, !profileId.isEmpty {
            items.append(URLQueryItem(name: "_pf", value: profileId))
        }
        let res: AudiobookListResponse = try await request("GET", pathWithQuery("/api/audible/browse", items: items), timeout: 20)
        return res.results ?? []
    }

    public func searchAudiobooks(query: String) async throws -> [AudiobookItem] {
        var items = [URLQueryItem(name: "q", value: query)]
        if let profileId, !profileId.isEmpty {
            items.append(URLQueryItem(name: "_pf", value: profileId))
        }
        let res: AudiobookListResponse = try await request("GET", pathWithQuery("/api/audible/search", items: items), timeout: 20)
        return res.results ?? []
    }

    public func fetchAudiobookChapters(asin: String) async throws -> [AudiobookChapter] {
        guard asin.range(of: #"^[A-Za-z0-9]{10}$"#, options: .regularExpression) != nil else { return [] }
        let res: AudiobookChaptersResponse = try await request("GET", "/api/audible/chapters/\(asin)", timeout: 15)
        return res.chapters ?? []
    }

    public func playAudiobook(title: String, author: String?, profileId: String = "default", resumeFrac: Double = 0) async throws -> PlayResponse {
        var body: [String: Any] = [
            "title": title,
            "author": author ?? "",
            "profileId": profileId,
        ]
        if resumeFrac > 0 && resumeFrac < 0.99 { body["resumeFrac"] = resumeFrac }
        return try await request("POST", "/api/audiobook/play", body: body, timeout: 75)
    }

    public func browsePubAudio(genre: String = "Detective Fiction") async throws -> [PubAudioItem] {
        var items = [URLQueryItem(name: "genre", value: genre)]
        if let profileId, !profileId.isEmpty {
            items.append(URLQueryItem(name: "_pf", value: profileId))
        }
        let res: PubAudioListResponse = try await request("GET", pathWithQuery("/api/pubaudio/browse", items: items), timeout: 25)
        return res.results ?? []
    }

    public func searchPubAudio(query: String) async throws -> [PubAudioItem] {
        var items = [URLQueryItem(name: "q", value: query)]
        if let profileId, !profileId.isEmpty {
            items.append(URLQueryItem(name: "_pf", value: profileId))
        }
        let res: PubAudioListResponse = try await request("GET", pathWithQuery("/api/pubaudio/search", items: items), timeout: 25)
        return res.results ?? []
    }

    public func fetchPubAudioTracks(source: String, id: String) async throws -> [PubAudioTrack] {
        let items = [
            URLQueryItem(name: "source", value: source),
            URLQueryItem(name: "id", value: id),
        ]
        let res: PubAudioTracksResponse = try await request("GET", pathWithQuery("/api/pubaudio/tracks", items: items), timeout: 25)
        return res.tracks ?? []
    }

    // MARK: - Synced Profile Preferences (Menu order/hidden, Kids visibility)

    public func fetchProfilePrefs(profileId: String) async throws -> [String: String] {
        let path = pathWithQuery("/api/me/prefs", items: [URLQueryItem(name: "profile", value: profileId)])
        let res: ProfilePrefsResponse = try await request("GET", path)
        return res.prefs
    }

    @discardableResult
    public func saveProfilePrefs(
        profileId: String,
        prefs: [String: String],
        writerId: String? = nil,
        seq: Int? = nil
    ) async throws -> ProfilePrefsSaveResponse {
        var body: [String: Any] = [
            "profile": profileId,
            "prefs": prefs,
        ]
        if let writerId, !writerId.isEmpty { body["writerId"] = writerId }
        if let seq, seq > 0 { body["seq"] = seq }
        return try await request("POST", "/api/me/prefs", body: body)
    }

    // MARK: - Admin Users & Invites (Profile-scoped via _pf)

    public func fetchUsers() async throws -> [TriboonUser] {
        try await request("GET", appendProfileParam("/api/users"))
    }

    public func deleteUser(userId: String) async throws {
        let safeId = try validatedSegment(userId)
        let _: EmptyResponse = try await request("DELETE", appendProfileParam("/api/users/\(safeId)"))
    }

    public func fetchInvites() async throws -> [TriboonInvite] {
        try await request("GET", appendProfileParam("/api/invites"))
    }

    public func createInvite(maxResolutionRank: Int = 4, allowTranscode: Bool = true) async throws -> TriboonInvite {
        let body: [String: Any] = [
            "policy": [
                "maxResolutionRank": max(1, min(4, maxResolutionRank)),
                "allowTranscode": allowTranscode,
            ]
        ]
        return try await request("POST", appendProfileParam("/api/invites"), body: body)
    }

    // MARK: - Server & Auth

    public func verifyServer(timeout: TimeInterval = 15) async throws -> TriboonServerInfo {
        let info: TriboonServerInfo
        do {
            info = try await request("GET", "/api/server", authenticated: false, timeout: timeout)
        } catch is DecodingError {
            throw TriboonAPIError.notTriboonServer // some other website answered
        }
        guard info.isValidTriboon else { throw TriboonAPIError.notTriboonServer }
        return info
    }

    public func login(name: String, password: String) async throws -> LoginResponse {
        try await request("POST", "/api/login", body: ["name": name, "password": password], authenticated: false)
    }

    public func login2FA(challenge: String, code: String) async throws -> LoginResponse {
        try await request("POST", "/api/login/2fa", body: ["challenge": challenge, "code": code], authenticated: false)
    }

    public func createQuickConnect(deviceName: String) async throws -> QuickConnectCreateResponse {
        try await request("POST", "/api/quickconnect", body: ["deviceName": deviceName], authenticated: false)
    }

    public func pollQuickConnect(code: String, secret: String? = nil) async throws -> QuickConnectPollResponse {
        let clean = code.filter(\.isNumber)
        guard !clean.isEmpty, clean.count <= 12 else { throw TriboonAPIError.invalidURL }
        var path = "/api/quickconnect/\(clean)"
        if let secret, !secret.isEmpty,
           let encoded = secret.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) {
            path += "?secret=\(encoded)"
        }
        return try await request("GET", path, authenticated: false)
    }

    public func fetchMe() async throws -> TriboonUser {
        try await request("GET", "/api/me")
    }

    // MARK: - Catalog & Search (Always profile-scoped via _pf for maturity filtering)

    public func fetchTMDB(_ path: String) async throws -> TMDBPage {
        let clean = path.hasPrefix("/") ? String(path.dropFirst()) : path
        guard !clean.isEmpty,
              !clean.contains(".."),
              !clean.contains("//"),
              !clean.contains("\\"),
              !clean.unicodeScalars.contains(where: { $0.value <= 0x20 })
        else {
            throw TriboonAPIError.invalidURL
        }
        return try await request("GET", appendProfileParam("/api/tmdb/\(clean)"))
    }

    /// Lightweight TMDB metadata fetch (no credits/images/similar) for Calendar & Watchlist maturity verification.
    public func fetchTMDBSummary(mediaType: String, tmdbId: Int) async throws -> TMDBTitle {
        let kind = mediaType == "tv" ? "tv" : "movie"
        return try await request("GET", appendProfileParam("/api/tmdb/\(kind)/\(tmdbId)"))
    }

    public func fetchTMDBDetail(mediaType: String, tmdbId: Int) async throws -> TMDBTitle {
        let kind = mediaType == "tv" ? "tv" : "movie"
        let richPath = appendProfileParam("/api/tmdb/\(kind)/\(tmdbId)?append_to_response=credits,images,recommendations,similar,content_ratings,release_dates,videos&include_image_language=en,null")
        do {
            return try await request("GET", richPath)
        } catch TriboonAPIError.unauthorized {
            throw TriboonAPIError.unauthorized
        } catch let TriboonAPIError.serverError(code, msg) where code == 403 || code == 404 {
            throw TriboonAPIError.serverError(code, msg)
        } catch {
            return try await request("GET", appendProfileParam("/api/tmdb/\(kind)/\(tmdbId)?append_to_response=credits,videos"))
        }
    }

    public func fetchTMDBPerson(personId: Int) async throws -> TMDBPersonDetail {
        try await request("GET", appendProfileParam("/api/tmdb/person/\(personId)?append_to_response=combined_credits"))
    }

    public func fetchTMDBDiscover(
        mediaType: String,
        genreId: Int? = nil,
        sortBy: String = "popularity.desc",
        page: Int = 1
    ) async throws -> TMDBPage {
        let kind = mediaType == "tv" ? "tv" : "movie"
        var items = [
            URLQueryItem(name: "sort_by", value: sortBy),
            URLQueryItem(name: "page", value: String(max(1, min(50, page)))),
            URLQueryItem(name: "include_adult", value: "false"),
            URLQueryItem(name: "without_keywords", value: "155477,190370,365656,159551,10053,325693"),
        ]
        if let genreId, genreId > 0 {
            items.append(URLQueryItem(name: "with_genres", value: String(genreId)))
        }
        if sortBy == "vote_average.desc" {
            items.append(URLQueryItem(name: "vote_count.gte", value: "200"))
        } else if sortBy.contains("date") {
            let df = DateFormatter()
            df.locale = Locale(identifier: "en_US_POSIX")
            df.timeZone = TimeZone(secondsFromGMT: 0)
            df.dateFormat = "yyyy-MM-dd"
            let today = df.string(from: Date())
            items.append(URLQueryItem(
                name: kind == "tv" ? "first_air_date.lte" : "primary_release_date.lte",
                value: today
            ))
            items.append(URLQueryItem(name: "vote_count.gte", value: kind == "tv" ? "3" : "5"))
        } else {
            items.append(URLQueryItem(name: "vote_count.gte", value: kind == "tv" ? "10" : "15"))
        }
        if let profileId, !profileId.isEmpty {
            items.append(URLQueryItem(name: "_pf", value: profileId))
        }
        items += comingSoonParam
        return try await request("GET", pathWithQuery("/api/tmdb/discover/\(kind)", items: items))
    }

    public func resolveTrailerURL(site: String, key: String) async throws -> URL {
        let lower = site.lowercased()
        let path: String
        if lower == "vimeo" {
            guard key.range(of: #"^\d{6,12}$"#, options: .regularExpression) != nil else {
                throw TriboonAPIError.invalidURL
            }
            path = "/api/trailer/vimeo/\(key)"
        } else {
            guard key.range(of: #"^[A-Za-z0-9_-]{11}$"#, options: .regularExpression) != nil else {
                throw TriboonAPIError.invalidURL
            }
            path = "/api/trailer/\(key)"
        }
        let res: StreamURLResponse = try await request("GET", path, timeout: 20)
        guard let url = TriboonServerURL.sanitizeMediaURL(res.streamUrl, baseOrigin: baseOrigin, requireSameOrigin: true) else {
            throw TriboonAPIError.serverError(502, "Trailer stream unavailable.")
        }
        return url
    }

    public func fetchTMDBSeason(tmdbId: Int, season: Int) async throws -> TMDBSeasonDetail {
        try await request("GET", appendProfileParam("/api/tmdb/tv/\(tmdbId)/season/\(season)"))
    }

    public func searchTMDB(query: String) async throws -> TMDBPage {
        var items = [URLQueryItem(name: "query", value: query)]
        if let profileId, !profileId.isEmpty {
            items.append(URLQueryItem(name: "_pf", value: profileId))
        }
        let path = pathWithQuery("/api/tmdb/search/multi", items: items)
        return try await request("GET", path)
    }

    public func searchTMDBMovies(query: String) async throws -> [TMDBTitle] {
        var items = [
            URLQueryItem(name: "include_adult", value: "false"),
            URLQueryItem(name: "query", value: query),
        ]
        if let profileId, !profileId.isEmpty {
            items.append(URLQueryItem(name: "_pf", value: profileId))
        }
        let page: TMDBPage = try await request("GET", pathWithQuery("/api/tmdb/search/movie", items: items), timeout: 12)
        return page.results
            .filter { $0.posterPath != nil || $0.backdropPath != nil }
            .map { $0.withMediaType("movie") }
    }

    public func searchTMDBTV(query: String) async throws -> [TMDBTitle] {
        var items = [
            URLQueryItem(name: "include_adult", value: "false"),
            URLQueryItem(name: "query", value: query),
        ]
        if let profileId, !profileId.isEmpty {
            items.append(URLQueryItem(name: "_pf", value: profileId))
        }
        let page: TMDBPage = try await request("GET", pathWithQuery("/api/tmdb/search/tv", items: items), timeout: 12)
        return page.results
            .filter { $0.posterPath != nil || $0.backdropPath != nil }
            .map { $0.withMediaType("tv") }
    }

    public func searchLibraries(query: String) async throws -> [LocalItem] {
        var items = [URLQueryItem(name: "q", value: query)]
        if let profileId, !profileId.isEmpty {
            items.append(URLQueryItem(name: "_pf", value: profileId))
        }
        let res: LocalLibraryItemsResponse = try await request("GET", pathWithQuery("/api/libraries/search", items: items), timeout: 10)
        return res.items.filter { !$0.isEpisode }
    }

    // MARK: - Watch State & Watchlist

    public func fetchWatchlist() async throws -> [WatchlistItem] {
        try await request("GET", appendProfileParam("/api/watchlist"))
    }

    private struct WatchlistToggleBody: Encodable {
        let key: String
        let on: Bool?
        let meta: WatchRowMeta?
    }

    public func toggleWatchlist(
        key: String,
        on: Bool? = nil,
        meta: WatchRowMeta? = nil
    ) async throws -> WatchlistToggleResponse {
        try await requestEncodable("POST", "/api/watchlist", body: WatchlistToggleBody(key: key, on: on, meta: meta))
    }

    public func fetchWatchRows(profileId: String = "default") async throws -> [WatchRow] {
        let path = pathWithQuery("/api/watch", items: [URLQueryItem(name: "profile", value: profileId)])
        return try await request("GET", path)
    }

    private struct SaveWatchBody: Encodable {
        let key: String
        let profile: String
        let position: Double
        let duration: Double
        let watched: Bool
        let unwatch: Bool?
        let playedSeconds: Double?
        let meta: WatchRowMeta?
        let writerId: String?
        let seq: Int?
    }

    public func saveWatch(
        key: String,
        profileId: String = "default",
        position: Double,
        duration: Double,
        watched: Bool = false,
        unwatch: Bool? = nil,
        playedSeconds: Double? = nil,
        meta: WatchRowMeta? = nil,
        writerId: String? = nil,
        seq: Int? = nil
    ) async throws {
        let body = SaveWatchBody(
            key: key,
            profile: profileId,
            position: max(0, position),
            duration: max(0, duration),
            watched: watched,
            unwatch: unwatch,
            playedSeconds: playedSeconds.flatMap { $0 > 0 ? $0 : nil },
            meta: meta,
            writerId: writerId,
            seq: seq
        )
        let _: EmptyResponse = try await requestEncodable("POST", "/api/watch", body: body)
    }

    private struct WatchBulkBody: Encodable {
        let profile: String
        let watched: Bool
        let items: [WatchBulkItem]
        let writerId: String?
        let seq: Int?
    }

    public func saveWatchBulk(
        profileId: String = "default",
        watched: Bool,
        items: [WatchBulkItem],
        writerId: String? = nil,
        seq: Int? = nil
    ) async throws {
        guard !items.isEmpty else { return }
        let body = WatchBulkBody(
            profile: profileId,
            watched: watched,
            items: Array(items.prefix(1000)),
            writerId: writerId,
            seq: seq
        )
        let _: EmptyResponse = try await requestEncodable("POST", "/api/watch/bulk", body: body)
    }

    // MARK: - Local Libraries

    private struct LocalLibraryPayload: Decodable {
        let libraries: [LocalLibrary]

        init(from decoder: Decoder) throws {
            if let direct = try? decoder.singleValueContainer().decode([LocalLibrary].self) {
                self.libraries = direct
                return
            }
            let wrapped = try LocalLibraryListResponse(from: decoder)
            self.libraries = wrapped.libraries
        }
    }

    public func fetchLibraries() async throws -> [LocalLibrary] {
        let res: LocalLibraryPayload = try await request("GET", appendProfileParam("/api/libraries"))
        return res.libraries
    }

    public func fetchLibraryItems(libId: String, offset: Int = 0, limit: Int = 60, showIdx: Int? = nil, query: String = "") async throws -> LocalLibraryItemsResponse {
        let safeLib = try validatedSegment(libId)
        var items = [
            URLQueryItem(name: "offset", value: String(offset)),
            URLQueryItem(name: "limit", value: String(limit)),
        ]
        if let showIdx { items.append(URLQueryItem(name: "showIdx", value: String(showIdx))) }
        if !query.isEmpty { items.append(URLQueryItem(name: "q", value: query)) }
        if let profileId, !profileId.isEmpty {
            items.append(URLQueryItem(name: "_pf", value: profileId))
        }
        let path = pathWithQuery("/api/libraries/\(safeLib)/items", items: items)
        return try await request("GET", path)
    }

    /// Fetch a bounded number of pages even when a child profile hides every title.
    /// A "Load more" control can continue from the returned raw cursor.
    public func fetchLibraryBatch(libId: String, query: String, offset: Int, limit: Int = 60) async throws -> LocalLibraryBatch {
        guard offset >= 0, (1...500).contains(limit) else { throw URLError(.badURL) }
        var cursor = offset
        for attempt in 1...4 {
            try Task.checkCancellation()
            let page = try await fetchLibraryItems(libId: libId, offset: cursor, limit: limit, query: query)
            try Task.checkCancellation()
            let stride = page.limit ?? limit
            guard (page.offset ?? 0) == cursor, (1...limit).contains(stride), cursor <= Int.max - stride,
                  page.query == nil || page.query == query else { throw URLError(.cannotParseResponse) }
            cursor += stride
            let more = page.hasMore ?? (cursor < (page.total ?? 0))
            let legacy = !query.isEmpty && page.query == nil
            let visible = legacy ? page.items.filter { $0.matchesLegacyFilter(query) } : page.items
            if !visible.isEmpty || !more || attempt == 4 {
                return LocalLibraryBatch(items: visible, nextOffset: more ? cursor : nil, total: legacy ? nil : page.total)
            }
        }
        throw URLError(.cannotParseResponse)
    }

    /// Resolve the playing episode under this profile before loading its siblings.
    public func localEpisodeForPlayback(libId: String, item: LocalItem) async throws -> LocalItem? {
        // Older Continue Watching rows carry a file index but no show index.
        let key = "local:\(try validatedSegment(libId)):\(item.idx)"
        var query = [URLQueryItem(name: "key", value: key)]
        if let profileId, !profileId.isEmpty { query.append(URLQueryItem(name: "_pf", value: profileId)) }
        let path = pathWithQuery("/api/libraries/local-lookup", items: query)
        let result: [String: [String: LocalItem]] = try await request("GET", path)
        guard let row = result["items"]?[key], row.isEpisode, row.idx == item.idx,
              row.s == item.s, row.e == item.e,
              row.resumeKey(libId: libId) == item.resumeKey(libId: libId) else { return nil }
        return row
    }

    /// A full season list may span multiple library pages. Profiles can filter out
    /// entire pages, so advance by the server's page width, not visible row count.
    public func fetchShowEpisodes(libId: String, showIdx: Int) async throws -> [LocalItem] {
        var episodes: [LocalItem] = []
        var offset = 0
        let width = 300
        repeat {
            try Task.checkCancellation()
            let page = try await fetchLibraryItems(libId: libId, offset: offset, limit: width, showIdx: showIdx)
            guard (page.offset ?? 0) == offset else { break }
            episodes.append(contentsOf: page.items)
            let stride = page.limit ?? width
            guard stride > 0, stride <= width else { break }
            offset += stride
            guard page.hasMore ?? (offset < (page.total ?? 0)) else { break }
        } while true
        return episodes
    }

    // MARK: - Playback & Live TV

    public func searchSources(
        title: String,
        type: String,
        year: Int?,
        tmdbId: Int,
        season: Int? = nil,
        episode: Int? = nil
    ) async throws -> SourceSearchResponse {
        var items = [
            URLQueryItem(name: "q", value: title),
            URLQueryItem(name: "mediaType", value: type),
            URLQueryItem(name: "tmdbId", value: String(tmdbId)),
        ]
        if let year { items.append(URLQueryItem(name: "year", value: String(year))) }
        if let season { items.append(URLQueryItem(name: "season", value: String(season))) }
        if let episode { items.append(URLQueryItem(name: "ep", value: String(episode))) }
        if let profileId, !profileId.isEmpty {
            items.append(URLQueryItem(name: "profileId", value: profileId))
        }
        let path = pathWithQuery("/api/search", items: items)
        return try await request("GET", path, timeout: 25)
    }

    public func playCatalog(
        title: String,
        type: String,
        year: Int?,
        tmdbId: Int,
        season: Int? = nil,
        episode: Int? = nil,
        profileId: String = "default",
        resumeFrac: Double = 0,
        preferResolutionRank: Int? = nil,
        maxResolutionRank: Int? = nil,
        pickKey: String? = nil
    ) async throws -> PlayResponse {
        var body: [String: Any] = [
            "q": title,
            "mediaType": type,
            "tmdbId": tmdbId,
            "profileId": profileId,
            "client": "appletv",
            "caps": [
                "mkv": false,
                "mp4": true,
                "h264": true,
                "hevc": true,
                "dovi": true,
                "aac": true,
                "ac3": true,
                "eac3": true,
                "hls": true,
            ],
        ]
        if let year { body["year"] = year }
        if let season { body["season"] = season }
        if let episode { body["ep"] = episode }
        if resumeFrac > 0 { body["resumeFrac"] = resumeFrac }
        if let preferResolutionRank { body["preferResolutionRank"] = preferResolutionRank }
        if let maxResolutionRank { body["maxResolutionRank"] = maxResolutionRank }
        if let pickKey, !pickKey.isEmpty { body["pickKey"] = pickKey }
        return try await request("POST", "/api/play", body: body, timeout: 60)
    }

    public func playLocal(libId: String, idx: Int, profileId: String = "default") async throws -> PlayResponse {
        let safeLib = try validatedSegment(libId)
        let body: [String: Any] = [
            "profileId": profileId,
            "client": "appletv",
            "caps": [
                "mkv": false,
                "mp4": true,
                "h264": true,
                "hevc": true,
                "dovi": true,
                "aac": true,
                "ac3": true,
                "eac3": true,
                "hls": true,
            ],
        ]
        return try await request("POST", "/api/local/\(safeLib)/\(idx)/play", body: body, timeout: 30)
    }

    public func fetchIPTVChannels(limit: Int? = nil) async throws -> [IPTVChannel] {
        try await fetchIPTVChannelsWithMeta(limit: limit).channels
    }

    public func fetchIPTVChannelsWithMeta(limit: Int? = nil) async throws -> IPTVChannelsResponse {
        var items = [URLQueryItem(name: "lean", value: "1")]
        if let limit, limit > 0 {
            items.append(URLQueryItem(name: "limit", value: String(limit)))
        }
        if let profileId, !profileId.isEmpty {
            items.append(URLQueryItem(name: "_pf", value: profileId))
        }
        let path = pathWithQuery("/api/iptv/channels", items: items)
        return try await request("GET", path)
    }

    public func playIPTV(idx: Int, cid: String) async throws -> IPTVPlayResponse {
        var items = [URLQueryItem(name: "cid", value: cid)]
        if let profileId, !profileId.isEmpty {
            items.append(URLQueryItem(name: "_pf", value: profileId))
        }
        let path = pathWithQuery("/api/iptv/play/\(idx)", items: items)
        return try await request("GET", path)
    }

    public func toggleIPTVFavorite(channelId: String, on: Bool? = nil) async throws -> IPTVFavResponse {
        var body: [String: Any] = ["id": channelId]
        if let on { body["on"] = on }
        return try await request("POST", appendProfileParam("/api/iptv/fav"), body: body)
    }

    public func fetchIPTVGuide(channels: [IPTVChannel]) async throws -> IPTVGuideResponse {
        let slice = Array(channels.prefix(36))
        guard !slice.isEmpty else { return IPTVGuideResponse(from: nil, to: nil, channels: []) }
        var items = [
            URLQueryItem(name: "chs", value: slice.map { String($0.idx) }.joined(separator: ",")),
            URLQueryItem(name: "cids", value: slice.map(\.id).joined(separator: ",")),
        ]
        if let profileId, !profileId.isEmpty {
            items.append(URLQueryItem(name: "_pf", value: profileId))
        }
        let path = pathWithQuery("/api/iptv/guide", items: items)
        return try await request("GET", path, timeout: 12)
    }

    // MARK: - Prepare, Auto-Advance, Tracks, Subtitles & Telemetry

    public func prepareCatalog(
        title: String,
        type: String,
        year: Int?,
        tmdbId: Int,
        season: Int? = nil,
        episode: Int? = nil,
        profileId: String = "default",
        resumeSeconds: Double = 0,
        preferResolutionRank: Int? = nil,
        maxResolutionRank: Int? = nil
    ) async throws -> PrepareResponse {
        var body: [String: Any] = [
            "q": title,
            "mediaType": type,
            "tmdbId": tmdbId,
            "profileId": profileId,
            "client": "appletv",
            "caps": [
                "mkv": false,
                "mp4": true,
                "h264": true,
                "hevc": true,
                "dovi": true,
                "aac": true,
                "ac3": true,
                "eac3": true,
                "hls": true,
            ],
        ]
        if let year { body["year"] = year }
        if let season { body["season"] = season }
        if let episode { body["ep"] = episode }
        if resumeSeconds > 5 { body["resumeSeconds"] = resumeSeconds }
        if let preferResolutionRank { body["preferResolutionRank"] = preferResolutionRank }
        if let maxResolutionRank { body["maxResolutionRank"] = maxResolutionRank }
        return try await request("POST", "/api/prepare", body: body, timeout: 25)
    }

    public func advanceSession(
        sessionId: String,
        resumeFrac: Double = 0,
        pickKey: String? = nil,
        reason: String? = nil
    ) async throws -> PlayResponse {
        let safeId = try validatedSegment(sessionId)
        var body: [String: Any] = [:]
        if resumeFrac > 0 && resumeFrac < 0.99 { body["resumeFrac"] = resumeFrac }
        if let pickKey, !pickKey.isEmpty { body["pickKey"] = pickKey }
        if let reason, !reason.isEmpty { body["reason"] = String(reason.prefix(120)) }
        return try await request("POST", "/api/advance/\(safeId)", body: body, timeout: 45)
    }

    public func stopPlaySession(sessionId: String, keepPrepared: Bool = false) async {
        guard !sessionId.isEmpty else { return }
        let body: [String: Any] = [
            "sessionId": sessionId,
            "keepPrepared": keepPrepared,
            "client": "appletv",
        ]
        let _: EmptyResponse? = try? await request("POST", "/api/play/stop", body: body, timeout: 6)
    }

    public func fetchTracks(mountId: String) async throws -> TracksResponse {
        let safeId = try validatedSegment(mountId)
        return try await request("GET", "/api/tracks/\(safeId)", timeout: 25)
    }

    public func fetchEmbeddedChapters(mountId: String) async throws -> AudiobookChaptersResponse {
        let safeId = try validatedSegment(mountId)
        return try await request("GET", "/api/audiobook/chapters/\(safeId)", timeout: 15)
    }

    public func fetchOnlineSubtitleVariants(
        mountId: String,
        streamToken: String,
        lang: String = "en",
        tmdbId: Int? = nil,
        season: Int? = nil,
        episode: Int? = nil
    ) async throws -> OnlineSubtitleListResponse {
        let safeId = try validatedSegment(mountId)
        var items = [
            URLQueryItem(name: "t", value: streamToken),
            URLQueryItem(name: "lang", value: lang),
            URLQueryItem(name: "list", value: "1"),
        ]
        if let tmdbId, tmdbId > 0 { items.append(URLQueryItem(name: "tmdb", value: String(tmdbId))) }
        if let season, season >= 0 { items.append(URLQueryItem(name: "season", value: String(season))) }
        if let episode, episode > 0 { items.append(URLQueryItem(name: "episode", value: String(episode))) }
        let path = pathWithQuery("/api/ossubs/\(safeId)", items: items)
        return try await request("GET", path, timeout: 20)
    }

    public func onlineSubtitleURL(
        mountId: String,
        streamToken: String,
        lang: String = "en",
        tmdbId: Int? = nil,
        season: Int? = nil,
        episode: Int? = nil,
        variantId: String? = nil,
        sync: Bool = false,
        atSeconds: Double? = nil,
        audioIndex: Int? = nil
    ) -> URL? {
        guard let safeId = try? validatedSegment(mountId) else { return nil }
        var items = [
            URLQueryItem(name: "t", value: streamToken),
            URLQueryItem(name: "lang", value: lang),
        ]
        if let tmdbId, tmdbId > 0 { items.append(URLQueryItem(name: "tmdb", value: String(tmdbId))) }
        if let season, season >= 0 { items.append(URLQueryItem(name: "season", value: String(season))) }
        if let episode, episode > 0 { items.append(URLQueryItem(name: "episode", value: String(episode))) }
        if let variantId, !variantId.isEmpty { items.append(URLQueryItem(name: "variant", value: variantId)) }
        if sync {
            items.append(URLQueryItem(name: "sync", value: "1"))
            if let atSeconds, atSeconds.isFinite, atSeconds >= 0 {
                items.append(URLQueryItem(name: "at", value: String(Int(atSeconds.rounded()))))
            }
            if let audioIndex, audioIndex >= 0 {
                items.append(URLQueryItem(name: "audio", value: String(audioIndex)))
            }
        }
        let path = pathWithQuery("/api/ossubs/\(safeId)", items: items)
        return TriboonServerURL.sanitizeMediaURL(path, baseOrigin: baseOrigin, requireSameOrigin: true)
    }

    public func releaseSubtitleURL(mountId: String, subId: String, streamToken: String) -> URL? {
        guard let safeMount = try? validatedSegment(mountId),
              let safeSub = try? validatedSegment(subId)
        else { return nil }
        let path = pathWithQuery("/api/releasesub/\(safeMount)/\(safeSub)", items: [
            URLQueryItem(name: "t", value: streamToken),
        ])
        return TriboonServerURL.sanitizeMediaURL(path, baseOrigin: baseOrigin, requireSameOrigin: true)
    }

    public func embeddedSubtitleURL(mountId: String, trackIndex: Int, streamToken: String) -> URL? {
        guard trackIndex >= 0, let safeMount = try? validatedSegment(mountId) else { return nil }
        let path = pathWithQuery("/api/subtitle/\(safeMount)/\(trackIndex)", items: [
            URLQueryItem(name: "t", value: streamToken),
        ])
        return TriboonServerURL.sanitizeMediaURL(path, baseOrigin: baseOrigin, requireSameOrigin: true)
    }

    public func reportPresence(
        deviceId: String,
        deviceName: String,
        profile: String,
        state: String,
        title: String = "",
        view: String = "",
        clientVersion: String = "",
        isTv: Bool = true,
        stop: Bool = false
    ) async {
        var body: [String: Any] = [
            "deviceId": deviceId,
            "deviceName": deviceName,
            "device": isTv ? "Apple TV" : "iOS",
            "profile": profile,
            "state": stop ? "offline" : state,
            "isTv": isTv,
        ]
        if !title.isEmpty { body["title"] = title }
        if !view.isEmpty { body["view"] = view }
        if !clientVersion.isEmpty { body["clientVersion"] = clientVersion }
        if stop { body["stop"] = true }
        let _: EmptyResponse? = try? await request("POST", "/api/presence", body: body, timeout: 8)
    }

    public func reportActivity(
        sessionId: String,
        profile: String,
        title: String,
        subline: String = "",
        key: String = "",
        type: String = "movie",
        player: String = "AVPlayer",
        mode: String = "hls",
        streamKind: String = "",
        streamLabel: String = "",
        quality: String = "",
        clientVersion: String = "",
        source: String = "",
        fileName: String = "",
        poster: String = "",
        size: Int64 = 0,
        position: Double = 0,
        duration: Double = 0,
        deviceName: String = "Apple TV",
        stop: Bool = false
    ) async {
        guard !sessionId.isEmpty else { return }
        var body: [String: Any] = [
            "sessionId": sessionId,
            "profile": profile,
            "title": title,
            "subline": subline,
            "key": key,
            "type": type,
            "player": player,
            "mode": mode,
            "deviceName": deviceName,
            "device": deviceName,
            "position": max(0, position),
            "duration": max(0, duration),
        ]
        if !streamKind.isEmpty { body["streamKind"] = streamKind }
        if !streamLabel.isEmpty { body["streamLabel"] = streamLabel }
        if !quality.isEmpty { body["quality"] = quality }
        if !clientVersion.isEmpty { body["clientVersion"] = clientVersion }
        if !source.isEmpty { body["source"] = source }
        if !fileName.isEmpty { body["fileName"] = fileName }
        if !poster.isEmpty { body["poster"] = poster }
        if size > 0 { body["size"] = size }
        if stop {
            body["stop"] = true
            body["state"] = "stopped"
        }
        let _: EmptyResponse? = try? await request("POST", "/api/activity", body: body, timeout: 8)
    }

    // MARK: - Path & Query Helpers

    private func validatedSegment(_ raw: String) throws -> String {
        do {
            return try TriboonServerURL.validatedPathSegment(raw)
        } catch {
            throw TriboonAPIError.invalidURL
        }
    }

    private func appendProfileParam(_ path: String) -> String {
        guard let profileId, !profileId.isEmpty else { return path }
        guard var comps = URLComponents(string: path) else { return path }
        var items = comps.queryItems ?? []
        items.append(URLQueryItem(name: "_pf", value: profileId))
        // Search builds its own path, so it stays complete.
        if path.hasPrefix("/api/tmdb/"), !path.hasPrefix("/api/tmdb/search/") { items += comingSoonParam }
        comps.queryItems = items
        return comps.string ?? path
    }

    private var comingSoonParam: [URLQueryItem] {
        hideComingSoon.map { [URLQueryItem(name: "_rel", value: $0 ? "1" : "0")] } ?? []
    }

    private func pathWithQuery(_ basePath: String, items: [URLQueryItem]) -> String {
        var comps = URLComponents()
        comps.path = basePath
        comps.queryItems = items
        return comps.string ?? basePath
    }

    // MARK: - Internal Transport

    private struct EmptyResponse: Codable {}

    private func requestEncodable<B: Encodable, T: Decodable>(
        _ method: String,
        _ path: String,
        body: B,
        authenticated: Bool = true,
        timeout: TimeInterval = 15
    ) async throws -> T {
        let encoded = try Self.sharedEncoder.encode(body)
        return try await performRequest(method, path, rawBody: encoded, authenticated: authenticated, timeout: timeout)
    }

    private func request<T: Decodable>(
        _ method: String,
        _ path: String,
        body: [String: Any]? = nil,
        authenticated: Bool = true,
        timeout: TimeInterval = 15
    ) async throws -> T {
        let rawBody: Data? = try body.map { try JSONSerialization.data(withJSONObject: $0) }
        return try await performRequest(method, path, rawBody: rawBody, authenticated: authenticated, timeout: timeout)
    }

    private func performRequest<T: Decodable>(
        _ method: String,
        _ path: String,
        rawBody: Data?,
        authenticated: Bool,
        timeout: TimeInterval
    ) async throws -> T {
        guard path.hasPrefix("/"),
              let url = URL(string: "\(baseOrigin)\(path)"),
              let resolvedOrigin = try? TriboonServerURL.origin(fromPageURL: url.absoluteString),
              let expectedOrigin = try? TriboonServerURL.origin(fromPageURL: baseOrigin),
              resolvedOrigin == expectedOrigin
        else {
            throw TriboonAPIError.invalidURL
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
        req.httpMethod = method
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        if authenticated, let token, !token.isEmpty {
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        if authenticated, let profileProof, !profileProof.isEmpty {
            req.setValue(profileProof, forHTTPHeaderField: "x-triboon-profile")
        }
        if let rawBody {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = rawBody
        }
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: req)
        } catch {
            if TriboonConnection.awayStatus(of: error) != nil && !Task.isCancelled { onReach?(false) }
            throw error
        }
        guard let http = response as? HTTPURLResponse else {
            throw TriboonAPIError.serverError(0, "No HTTP response.")
        }
        onReach?(TriboonConnection.isAnswer(status: http.statusCode, contentType: http.value(forHTTPHeaderField: "Content-Type")))
        if http.statusCode == 401 {
            throw TriboonAPIError.unauthorized
        }
        if http.statusCode < 200 || http.statusCode >= 300 {
            let msg = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["error"] as? String ?? "HTTP \(http.statusCode)"
            throw TriboonAPIError.serverError(http.statusCode, TriboonServerURL.redactURLs(in: msg))
        }
        if T.self == EmptyResponse.self {
            return EmptyResponse() as! T
        }
        return try Self.sharedDecoder.decode(T.self, from: data)
    }
}
