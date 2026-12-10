import Foundation

public struct TriboonProfile: Codable, Identifiable, Equatable, Sendable {
    public let id: String
    public let name: String
    public let avatar: String?
    public let avatarUrl: String?
    public let pinSet: Bool?
    public let locked: Bool?
    public let kids: Bool?
    public let kid: Bool?
    public let maturity: Int?
    public let level: Int?
    public let isPrimary: Bool?
    public let adminAccess: Bool?
    public let allowLiveTv: Bool?

    public var isLocked: Bool { pinSet == true || locked == true }
    public var effectiveLevel: Int { level ?? maturity ?? ((kids == true || kid == true) ? 0 : 4) }
}

public struct TriboonUserPolicy: Codable, Equatable, Sendable {
    public let maxResolutionRank: Int?
    public let allowTranscode: Bool?
    public let maxMaturityLevel: Int?
}

public struct ProfilePinVerifyResponse: Codable, Sendable {
    public let ok: Bool
    public let proof: String?
}

public struct TriboonUser: Codable, Identifiable, Equatable, Sendable {
    public let id: String
    public let name: String
    public let role: String?
    public let profiles: [TriboonProfile]?
    public let policy: TriboonUserPolicy?
    public let iptvAllowed: Bool?
    public let audiobooksAllowed: Bool?

    public var isAdmin: Bool { role == "admin" }
    public var canPlay4K: Bool { (policy?.maxResolutionRank ?? 4) >= 4 }
}

public struct TriboonInvite: Codable, Identifiable, Equatable, Sendable {
    public let token: String
    public let expiresAt: Double?
    public let usedBy: String?

    public var id: String { token }
    public var isUnused: Bool {
        guard usedBy == nil else { return false }
        if let exp = expiresAt {
            return exp > Date().timeIntervalSince1970 * 1000
        }
        return true
    }
}

public struct MenuPrefs: Codable, Equatable, Sendable {
    public static let defaultOrder: [String] = [
        "search", "home", "watchlist", "discover", "calendar", "movies", "tv", "kids", "livetv", "music", "audiobooks",
    ]

    public var order: [String]
    public var hidden: [String]
    public var known: [String]

    public init(
        order: [String] = MenuPrefs.defaultOrder,
        hidden: [String] = [],
        known: [String] = MenuPrefs.defaultOrder
    ) {
        self.order = order
        self.hidden = hidden
        self.known = known
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        order = (try? c.decode([String].self, forKey: .order)) ?? Self.defaultOrder
        hidden = (try? c.decode([String].self, forKey: .hidden)) ?? []
        known = (try? c.decode([String].self, forKey: .known)) ?? Self.defaultOrder
    }

    public func resolvedOrder(libraryIds: [String]) -> [String] {
        let libKeys = libraryIds.map { "lib:\($0)" }
        let allowed = Set(Self.defaultOrder + libKeys)
        var out: [String] = []
        var seen = Set<String>()
        for key in order where allowed.contains(key) {
            if seen.insert(key).inserted { out.append(key) }
        }
        for key in Self.defaultOrder where seen.insert(key).inserted {
            out.append(key)
        }
        for key in libKeys where seen.insert(key).inserted {
            out.append(key)
        }
        return out
    }
}

public struct ProfilePrefsResponse: Decodable, Sendable {
    public let prefs: [String: String]

    private struct DynamicKey: CodingKey {
        var stringValue: String
        init?(stringValue: String) { self.stringValue = stringValue }
        var intValue: Int? { nil }
        init?(intValue: Int) { nil }
    }

    enum CodingKeys: String, CodingKey {
        case prefs
    }

    public init(prefs: [String: String] = [:]) {
        self.prefs = prefs
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        guard let nested = try? c.nestedContainer(keyedBy: DynamicKey.self, forKey: .prefs) else {
            self.prefs = [:]
            return
        }
        var map: [String: String] = [:]
        for key in nested.allKeys {
            if let str = try? nested.decode(String.self, forKey: key) {
                map[key.stringValue] = str
            } else if let n = try? nested.decode(Int.self, forKey: key) {
                map[key.stringValue] = String(n)
            } else if let b = try? nested.decode(Bool.self, forKey: key) {
                map[key.stringValue] = b ? "1" : "0"
            }
        }
        self.prefs = map
    }
}

public struct LoginResponse: Codable, Sendable {
    public let token: String?
    public let user: TriboonUser?
    public let twoFactorRequired: Bool?
    public let requiresTwoFactor: Bool?
    public let challenge: String?
    public let error: String?

    public var needsTwoFactor: Bool {
        twoFactorRequired == true || requiresTwoFactor == true
    }
}

public struct QuickConnectCreateResponse: Codable, Sendable {
    public let code: String
    public let expiresIn: Int?
}

public struct QuickConnectPollResponse: Codable, Sendable {
    public let status: String
    public let token: String?
    public let user: TriboonUser?
}

public struct TMDBGenre: Codable, Identifiable, Hashable, Sendable {
    public let id: Int
    public let name: String
}

public struct TMDBCastMember: Codable, Identifiable, Hashable, Sendable {
    public let id: Int
    public let name: String
    public let character: String?
    public let profilePath: String?

    enum CodingKeys: String, CodingKey {
        case id, name, character
        case profilePath = "profile_path"
    }

    public func profileURL(size: String = "w300") -> URL? {
        guard let profilePath, !profilePath.isEmpty else { return nil }
        return URL(string: "https://image.tmdb.org/t/p/\(size)\(profilePath)")
    }
}

public struct TMDBCrewMember: Codable, Hashable, Sendable {
    public let id: Int?
    public let name: String
    public let job: String?
    public let department: String?
}

public struct TMDBCredits: Codable, Hashable, Sendable {
    public let cast: [TMDBCastMember]?
    public let crew: [TMDBCrewMember]?
}

public struct TMDBImageAsset: Codable, Hashable, Sendable {
    public let filePath: String
    public let iso6391: String?
    public let aspectRatio: Double?
    public let voteAverage: Double?

    enum CodingKeys: String, CodingKey {
        case filePath = "file_path"
        case iso6391 = "iso_639_1"
        case aspectRatio = "aspect_ratio"
        case voteAverage = "vote_average"
    }
}

public struct TMDBImages: Codable, Hashable, Sendable {
    public let logos: [TMDBImageAsset]?
}

public struct TMDBReleaseDateEntry: Codable, Hashable, Sendable {
    public let certification: String?
}

public struct TMDBReleaseDatesCountry: Codable, Hashable, Sendable {
    public let iso31661: String?
    public let releaseDates: [TMDBReleaseDateEntry]?

    enum CodingKeys: String, CodingKey {
        case iso31661 = "iso_3166_1"
        case releaseDates = "release_dates"
    }
}

public struct TMDBReleaseDatesContainer: Codable, Hashable, Sendable {
    public let results: [TMDBReleaseDatesCountry]?
}

public struct TMDBContentRatingEntry: Codable, Hashable, Sendable {
    public let iso31661: String?
    public let rating: String?

    enum CodingKeys: String, CodingKey {
        case iso31661 = "iso_3166_1"
        case rating
    }
}

public struct TMDBContentRatingsContainer: Codable, Hashable, Sendable {
    public let results: [TMDBContentRatingEntry]?
}

public struct TMDBVideo: Codable, Identifiable, Hashable, Sendable {
    public let id: String?
    public let key: String
    public let name: String?
    public let site: String?
    public let type: String?
    public let official: Bool?

    public var stableId: String { id ?? key }
}

public struct TMDBVideosContainer: Codable, Hashable, Sendable {
    public let results: [TMDBVideo]?
}

public struct TMDBPersonCredits: Codable, Hashable, Sendable {
    public let cast: [TMDBTitle]?
    public let crew: [TMDBTitle]?
}

public struct TMDBPersonDetail: Codable, Identifiable, Hashable, Sendable {
    public let id: Int
    public let name: String
    public let biography: String?
    public let knownForDepartment: String?
    public let birthday: String?
    public let placeOfBirth: String?
    public let profilePath: String?
    public let combinedCredits: TMDBPersonCredits?

    enum CodingKeys: String, CodingKey {
        case id, name, biography, birthday
        case knownForDepartment = "known_for_department"
        case placeOfBirth = "place_of_birth"
        case profilePath = "profile_path"
        case combinedCredits = "combined_credits"
    }

    public func profileURL(size: String = "w500") -> URL? {
        guard let profilePath, !profilePath.isEmpty else { return nil }
        return URL(string: "https://image.tmdb.org/t/p/\(size)\(profilePath)")
    }

    public var filmography: [TMDBTitle] {
        var seen = Set<String>()
        var out: [TMDBTitle] = []
        let all = (combinedCredits?.cast ?? []) + (combinedCredits?.crew ?? [])
        for item in all where item.posterPath != nil {
            let kind = item.isTV ? "tv" : "movie"
            let k = "\(kind):\(item.id)"
            if seen.insert(k).inserted {
                out.append(item)
            }
        }
        return out.sorted { ($0.voteAverage ?? 0) > ($1.voteAverage ?? 0) }.prefix(36).map { $0 }
    }
}

public struct TMDBPage: Codable, Hashable, Sendable {
    public let page: Int?
    public let results: [TMDBTitle]
    public let totalResults: Int?

    enum CodingKeys: String, CodingKey {
        case page, results
        case totalResults = "total_results"
    }
}

public struct TMDBTitle: Codable, Identifiable, Hashable, Sendable {
    public let id: Int
    public let mediaType: String?
    public let title: String?
    public let name: String?
    public let overview: String?
    public let posterPath: String?
    public let backdropPath: String?
    public let releaseDate: String?
    public let firstAirDate: String?
    public let voteAverage: Double?
    public let runtime: Int?
    public let numberOfSeasons: Int?
    public let seasons: [TMDBSeasonSummary]?
    public let nextEpisodeToAir: TMDBEpisode?
    public let genres: [TMDBGenre]?
    public let credits: TMDBCredits?
    public let images: TMDBImages?
    public let recommendations: TMDBPage?
    public let similar: TMDBPage?
    public let releaseDates: TMDBReleaseDatesContainer?
    public let contentRatings: TMDBContentRatingsContainer?
    public let videos: TMDBVideosContainer?

    public init(
        id: Int,
        mediaType: String? = nil,
        title: String? = nil,
        name: String? = nil,
        overview: String? = nil,
        posterPath: String? = nil,
        backdropPath: String? = nil,
        releaseDate: String? = nil,
        firstAirDate: String? = nil,
        voteAverage: Double? = nil,
        runtime: Int? = nil,
        numberOfSeasons: Int? = nil,
        seasons: [TMDBSeasonSummary]? = nil,
        nextEpisodeToAir: TMDBEpisode? = nil,
        genres: [TMDBGenre]? = nil,
        credits: TMDBCredits? = nil,
        images: TMDBImages? = nil,
        recommendations: TMDBPage? = nil,
        similar: TMDBPage? = nil,
        releaseDates: TMDBReleaseDatesContainer? = nil,
        contentRatings: TMDBContentRatingsContainer? = nil,
        videos: TMDBVideosContainer? = nil
    ) {
        self.id = id
        self.mediaType = mediaType
        self.title = title
        self.name = name
        self.overview = overview
        self.posterPath = posterPath
        self.backdropPath = backdropPath
        self.releaseDate = releaseDate
        self.firstAirDate = firstAirDate
        self.voteAverage = voteAverage
        self.runtime = runtime
        self.numberOfSeasons = numberOfSeasons
        self.seasons = seasons
        self.nextEpisodeToAir = nextEpisodeToAir
        self.genres = genres
        self.credits = credits
        self.images = images
        self.recommendations = recommendations
        self.similar = similar
        self.releaseDates = releaseDates
        self.contentRatings = contentRatings
        self.videos = videos
    }

    enum CodingKeys: String, CodingKey {
        case id, title, name, overview, runtime, seasons, genres, credits, images, recommendations, similar, videos
        case mediaType = "media_type"
        case posterPath = "poster_path"
        case backdropPath = "backdrop_path"
        case releaseDate = "release_date"
        case firstAirDate = "first_air_date"
        case voteAverage = "vote_average"
        case numberOfSeasons = "number_of_seasons"
        case nextEpisodeToAir = "next_episode_to_air"
        case releaseDates = "release_dates"
        case contentRatings = "content_ratings"
    }

    public var bestTrailer: TMDBVideo? {
        let list = (videos?.results ?? []).filter { v in
            let s = (v.site ?? "").lowercased()
            return (s == "youtube" || s == "vimeo") && !v.key.isEmpty
        }
        return list.first(where: { $0.type == "Trailer" && $0.official == true && $0.site?.lowercased() == "youtube" })
            ?? list.first(where: { $0.type == "Trailer" })
            ?? list.first(where: { $0.type == "Teaser" })
            ?? list.first
    }

    public var displayTitle: String {
        if let title, !title.isEmpty { return title }
        if let name, !name.isEmpty { return name }
        return "Untitled"
    }

    public var year: Int? {
        let raw = releaseDate ?? firstAirDate ?? ""
        guard raw.count >= 4 else { return nil }
        return Int(raw.prefix(4))
    }

    public var isTV: Bool {
        if let mediaType { return mediaType == "tv" }
        return name != nil && title == nil
    }

    public var watchKey: String {
        isTV ? "tmdb:tv:\(id)" : "tmdb:movie:\(id)"
    }

    public var formattedRuntime: String? {
        guard let runtime, runtime > 0 else { return nil }
        let h = runtime / 60
        let m = runtime % 60
        if h > 0 && m > 0 { return "\(h)h \(m)m" }
        if h > 0 { return "\(h)h" }
        return "\(m)m"
    }

    public var genreLine: String? {
        guard let genres, !genres.isEmpty else { return nil }
        let names = genres.prefix(3).map(\.name).filter { !$0.isEmpty }
        return names.isEmpty ? nil : names.joined(separator: " / ")
    }

    public var certification: String? {
        if isTV {
            if let list = contentRatings?.results {
                if let us = list.first(where: { $0.iso31661 == "US" }), let r = us.rating, !r.isEmpty {
                    return r
                }
                if let any = list.first(where: { !($0.rating ?? "").isEmpty })?.rating {
                    return any
                }
            }
        } else if let list = releaseDates?.results {
            if let us = list.first(where: { $0.iso31661 == "US" }),
               let cert = us.releaseDates?.first(where: { !($0.certification ?? "").isEmpty })?.certification {
                return cert
            }
            for country in list {
                if let cert = country.releaseDates?.first(where: { !($0.certification ?? "").isEmpty })?.certification {
                    return cert
                }
            }
        }
        return nil
    }

    public var directors: [String] {
        guard let crew = credits?.crew else { return [] }
        var seen = Set<String>()
        var out: [String] = []
        for member in crew where member.job == "Director" {
            if seen.insert(member.name).inserted { out.append(member.name) }
            if out.count >= 2 { break }
        }
        return out
    }

    public var writers: [String] {
        guard let crew = credits?.crew else { return [] }
        let writerJobs: Set<String> = ["Writer", "Screenplay", "Story", "Creator"]
        var seen = Set<String>()
        var out: [String] = []
        for member in crew where writerJobs.contains(member.job ?? "") {
            if seen.insert(member.name).inserted { out.append(member.name) }
            if out.count >= 2 { break }
        }
        return out
    }

    public var topCast: [TMDBCastMember] {
        Array((credits?.cast ?? []).prefix(16))
    }

    public var relatedTitles: [TMDBTitle] {
        let combined = (recommendations?.results ?? []) + (similar?.results ?? [])
        var seen = Set<Int>([id])
        var out: [TMDBTitle] = []
        for candidate in combined {
            guard candidate.posterPath != nil, seen.insert(candidate.id).inserted else { continue }
            out.append(candidate)
            if out.count >= 20 { break }
        }
        return out
    }

    public func logoURL(size: String = "w500") -> URL? {
        guard let logos = images?.logos, !logos.isEmpty else { return nil }
        let raster = logos.filter { !$0.filePath.lowercased().hasSuffix(".svg") }
        let pool = raster.isEmpty ? logos : raster
        let preferred = pool.first(where: { $0.iso6391 == "en" })
            ?? pool.first(where: { $0.iso6391 == nil || $0.iso6391 == "" })
            ?? pool.first
        guard let path = preferred?.filePath, !path.isEmpty else { return nil }
        return URL(string: "https://image.tmdb.org/t/p/\(size)\(path)")
    }

    public func posterURL(size: String = "w500") -> URL? {
        guard let posterPath, !posterPath.isEmpty else { return nil }
        return URL(string: "https://image.tmdb.org/t/p/\(size)\(posterPath)")
    }

    public func backdropURL(size: String = "w1280") -> URL? {
        guard let backdropPath, !backdropPath.isEmpty else { return nil }
        return URL(string: "https://image.tmdb.org/t/p/\(size)\(backdropPath)")
    }

    public func withMediaType(_ forcedType: String) -> TMDBTitle {
        if mediaType == forcedType { return self }
        return TMDBTitle(
            id: id,
            mediaType: forcedType,
            title: title,
            name: name,
            overview: overview,
            posterPath: posterPath,
            backdropPath: backdropPath,
            releaseDate: releaseDate,
            firstAirDate: firstAirDate,
            voteAverage: voteAverage,
            runtime: runtime,
            numberOfSeasons: numberOfSeasons,
            seasons: seasons,
            nextEpisodeToAir: nextEpisodeToAir,
            genres: genres,
            credits: credits,
            images: images,
            recommendations: recommendations,
            similar: similar,
            releaseDates: releaseDates,
            contentRatings: contentRatings,
            videos: videos
        )
    }
}

public struct TMDBSeasonSummary: Codable, Identifiable, Hashable, Sendable {
    public let id: Int?
    public let seasonNumber: Int
    public let name: String?
    public let episodeCount: Int?
    public let posterPath: String?
    public let airDate: String?

    public init(
        id: Int? = nil,
        seasonNumber: Int,
        name: String? = nil,
        episodeCount: Int? = nil,
        posterPath: String? = nil,
        airDate: String? = nil
    ) {
        self.id = id
        self.seasonNumber = seasonNumber
        self.name = name
        self.episodeCount = episodeCount
        self.posterPath = posterPath
        self.airDate = airDate
    }

    enum CodingKeys: String, CodingKey {
        case id, name
        case seasonNumber = "season_number"
        case episodeCount = "episode_count"
        case posterPath = "poster_path"
        case airDate = "air_date"
    }

    public var displayName: String {
        if let name, !name.isEmpty { return name }
        return "Season \(seasonNumber)"
    }

    public var year: String? {
        guard let airDate, airDate.count >= 4 else { return nil }
        return String(airDate.prefix(4))
    }

    public func posterURL(size: String = "w500") -> URL? {
        guard let posterPath, !posterPath.isEmpty else { return nil }
        return URL(string: "https://image.tmdb.org/t/p/\(size)\(posterPath)")
    }
}

public struct TMDBSeasonDetail: Codable, Sendable {
    public let seasonNumber: Int?
    public let name: String?
    public let episodes: [TMDBEpisode]

    enum CodingKeys: String, CodingKey {
        case name, episodes
        case seasonNumber = "season_number"
    }
}

public struct TMDBEpisode: Codable, Identifiable, Hashable, Sendable {
    public let id: Int?
    public let episodeNumber: Int
    public let seasonNumber: Int?
    public let name: String?
    public let overview: String?
    public let stillPath: String?
    public let runtime: Int?
    public let airDate: String?

    public init(
        id: Int? = nil,
        episodeNumber: Int,
        seasonNumber: Int? = nil,
        name: String? = nil,
        overview: String? = nil,
        stillPath: String? = nil,
        runtime: Int? = nil,
        airDate: String? = nil
    ) {
        self.id = id
        self.episodeNumber = episodeNumber
        self.seasonNumber = seasonNumber
        self.name = name
        self.overview = overview
        self.stillPath = stillPath
        self.runtime = runtime
        self.airDate = airDate
    }

    enum CodingKeys: String, CodingKey {
        case id, name, overview, runtime
        case episodeNumber = "episode_number"
        case seasonNumber = "season_number"
        case stillPath = "still_path"
        case airDate = "air_date"
    }

    public var displayName: String {
        if let name, !name.isEmpty { return name }
        return "Episode \(episodeNumber)"
    }

    public func stillURL(size: String = "w500") -> URL? {
        guard let stillPath, !stillPath.isEmpty else { return nil }
        return URL(string: "https://image.tmdb.org/t/p/\(size)\(stillPath)")
    }
}

private extension KeyedDecodingContainer {
    func decodeFlexibleIntIfPresent(forKey key: Key) -> Int? {
        if let n = try? decodeIfPresent(Int.self, forKey: key) { return n }
        if let s = try? decodeIfPresent(String.self, forKey: key) {
            let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
            if let n = Int(trimmed) { return n }
            if trimmed.count >= 4, let n = Int(trimmed.prefix(4)) { return n }
        }
        return nil
    }
}

public struct WatchRowMeta: Codable, Hashable, Sendable {
    public let title: String?
    public let episodeTitle: String?
    public let type: String?
    public let tmdbId: Int?
    public let year: Int?
    public let season: Int?
    public let episode: Int?
    public let poster: String?
    public let backdrop: String?
    public let libId: String?
    public let idx: Int?

    public init(
        title: String? = nil,
        episodeTitle: String? = nil,
        type: String? = nil,
        tmdbId: Int? = nil,
        year: Int? = nil,
        season: Int? = nil,
        episode: Int? = nil,
        poster: String? = nil,
        backdrop: String? = nil,
        libId: String? = nil,
        idx: Int? = nil
    ) {
        self.title = title
        self.episodeTitle = episodeTitle
        self.type = type
        self.tmdbId = tmdbId
        self.year = year
        self.season = season
        self.episode = episode
        self.poster = poster
        self.backdrop = backdrop
        self.libId = libId
        self.idx = idx
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        title = try c.decodeIfPresent(String.self, forKey: .title)
        episodeTitle = try c.decodeIfPresent(String.self, forKey: .episodeTitle)
        type = try c.decodeIfPresent(String.self, forKey: .type)
        tmdbId = c.decodeFlexibleIntIfPresent(forKey: .tmdbId)
        year = c.decodeFlexibleIntIfPresent(forKey: .year)
        season = c.decodeFlexibleIntIfPresent(forKey: .season)
        episode = c.decodeFlexibleIntIfPresent(forKey: .episode)
        poster = try c.decodeIfPresent(String.self, forKey: .poster)
        backdrop = try c.decodeIfPresent(String.self, forKey: .backdrop)
        libId = try c.decodeIfPresent(String.self, forKey: .libId)
        idx = c.decodeFlexibleIntIfPresent(forKey: .idx)
    }
}

public struct WatchRow: Codable, Identifiable, Hashable, Sendable {
    public let key: String
    public let position: Double
    public let duration: Double
    public let watched: Bool?
    public let updatedAt: Double?
    public let meta: WatchRowMeta?

    public var id: String { key }

    public var progress: Double {
        guard duration > 1 else { return 0 }
        return min(1, max(0, position / duration))
    }

    public var isResumable: Bool {
        if key.lowercased().hasPrefix("audiobook:") { return false }
        return watched != true && position >= 15 && (duration <= 0 || progress < 0.94)
    }
}

public struct LocalLibrary: Codable, Identifiable, Hashable, Sendable {
    public let id: String
    public let name: String
    public let kind: String?
    public let count: Int?
}

public struct LocalLibraryListResponse: Codable, Sendable {
    public let libraries: [LocalLibrary]
}

public struct LocalItem: Codable, Identifiable, Hashable, Sendable {
    public let idx: Int
    public let showIdx: Int?
    public let kind: String?
    public let title: String
    public let epTitle: String?
    public let year: Int?
    public let s: Int?
    public let e: Int?
    public let runtime: Double?
    public let overview: String?
    public let poster: String?
    public let backdrop: String?
    public let artUrl: String?
    public let thumbUrl: String?
    public let tmdbId: Int?
    public let episodeCount: Int?
    public let libraryId: String?
    public let libraryName: String?

    public init(
        idx: Int,
        showIdx: Int? = nil,
        kind: String? = nil,
        title: String,
        epTitle: String? = nil,
        year: Int? = nil,
        s: Int? = nil,
        e: Int? = nil,
        runtime: Double? = nil,
        overview: String? = nil,
        poster: String? = nil,
        backdrop: String? = nil,
        artUrl: String? = nil,
        thumbUrl: String? = nil,
        tmdbId: Int? = nil,
        episodeCount: Int? = nil,
        libraryId: String? = nil,
        libraryName: String? = nil
    ) {
        self.idx = idx
        self.showIdx = showIdx
        self.kind = kind
        self.title = title
        self.epTitle = epTitle
        self.year = year
        self.s = s
        self.e = e
        self.runtime = runtime
        self.overview = overview
        self.poster = poster
        self.backdrop = backdrop
        self.artUrl = artUrl
        self.thumbUrl = thumbUrl
        self.tmdbId = tmdbId
        self.episodeCount = episodeCount
        self.libraryId = libraryId
        self.libraryName = libraryName
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        idx = try c.decode(Int.self, forKey: .idx)
        showIdx = c.decodeFlexibleIntIfPresent(forKey: .showIdx)
        kind = try c.decodeIfPresent(String.self, forKey: .kind)
        title = try c.decode(String.self, forKey: .title)
        epTitle = try c.decodeIfPresent(String.self, forKey: .epTitle)
        year = c.decodeFlexibleIntIfPresent(forKey: .year)
        s = c.decodeFlexibleIntIfPresent(forKey: .s)
        e = c.decodeFlexibleIntIfPresent(forKey: .e)
        runtime = try c.decodeIfPresent(Double.self, forKey: .runtime)
        overview = try c.decodeIfPresent(String.self, forKey: .overview)
        poster = try c.decodeIfPresent(String.self, forKey: .poster)
        backdrop = try c.decodeIfPresent(String.self, forKey: .backdrop)
        artUrl = try c.decodeIfPresent(String.self, forKey: .artUrl)
        thumbUrl = try c.decodeIfPresent(String.self, forKey: .thumbUrl)
        tmdbId = c.decodeFlexibleIntIfPresent(forKey: .tmdbId)
        episodeCount = c.decodeFlexibleIntIfPresent(forKey: .episodeCount)
        libraryId = try c.decodeIfPresent(String.self, forKey: .libraryId)
        libraryName = try c.decodeIfPresent(String.self, forKey: .libraryName)
    }

    public var id: String { "\(libraryId ?? ""):\(idx)-\(title)" }

    public var isShow: Bool { kind == "show" }
    public var isEpisode: Bool { kind == "episode" }
}

public struct LocalLibraryItemsResponse: Codable, Sendable {
    public let items: [LocalItem]
    public let total: Int?
}

public struct PlayCandidateSummary: Codable, Hashable, Sendable {
    public let name: String?
    public let pickKey: String?
    public let indexer: String?
    public let sourceKind: String?
}

public struct PlayAudioFile: Codable, Identifiable, Hashable, Sendable {
    public let index: Int
    public let name: String
    public let size: Int64?

    public var id: Int { index }

    public init(index: Int, name: String, size: Int64? = nil) {
        self.index = index
        self.name = name
        self.size = size
    }
}

public struct PlayResponse: Codable, Sendable {
    public let id: String?
    public let sessionId: String?
    public let name: String?
    public let streamUrl: String?
    public let hlsUrl: String?
    public let remuxUrl: String?
    public let transcodeUrl: String?
    public let streamToken: String?
    public let tracksUrl: String?
    public let subtitleBase: String?
    public let audioFiles: [PlayAudioFile]?
    public let audioBase: String?
    public let sourceKind: String?
    public let sourceLabel: String?
    public let provider: String?
    public let candidate: PlayCandidateSummary?
    public let size: Int64?
    public let duration: Double?
    public let error: String?

    public init(
        id: String? = nil,
        sessionId: String? = nil,
        name: String? = nil,
        streamUrl: String? = nil,
        hlsUrl: String? = nil,
        remuxUrl: String? = nil,
        transcodeUrl: String? = nil,
        streamToken: String? = nil,
        tracksUrl: String? = nil,
        subtitleBase: String? = nil,
        audioFiles: [PlayAudioFile]? = nil,
        audioBase: String? = nil,
        sourceKind: String? = nil,
        sourceLabel: String? = nil,
        provider: String? = nil,
        candidate: PlayCandidateSummary? = nil,
        size: Int64? = nil,
        duration: Double? = nil,
        error: String? = nil
    ) {
        self.id = id
        self.sessionId = sessionId
        self.name = name
        self.streamUrl = streamUrl
        self.hlsUrl = hlsUrl
        self.remuxUrl = remuxUrl
        self.transcodeUrl = transcodeUrl
        self.streamToken = streamToken
        self.tracksUrl = tracksUrl
        self.subtitleBase = subtitleBase
        self.audioFiles = audioFiles
        self.audioBase = audioBase
        self.sourceKind = sourceKind
        self.sourceLabel = sourceLabel
        self.provider = provider
        self.candidate = candidate
        self.size = size
        self.duration = duration
        self.error = error
    }

    /// Resolves direct audio stream URLs for audiobook playback on Apple AVPlayer.
    /// Audio-only files (.m4b/.mp3/.m4a/.aac/.flac/.wav) must stream directly via `/api/stream` or `/api/audio/<id>/<idx>`
    /// rather than `/api/hls`, because the server's HLS pipeline expects a video stream.
    public func preferredAudioURLs(baseOrigin: String) -> [(title: String, url: URL)] {
        if let files = audioFiles, files.count > 1,
           let base = audioBase, !base.isEmpty,
           let token = streamToken, !token.isEmpty {
            let encodedToken = token.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? token
            let multi: [(title: String, url: URL)] = files.compactMap { file in
                let raw = "\(base)/\(file.index)?t=\(encodedToken)"
                guard let url = TriboonServerURL.sanitizeMediaURL(raw, baseOrigin: baseOrigin, requireSameOrigin: true) else {
                    return nil
                }
                return (title: file.name, url: url)
            }
            if !multi.isEmpty {
                return multi
            }
        }
        if let direct = TriboonServerURL.sanitizeMediaURL(streamUrl, baseOrigin: baseOrigin, requireSameOrigin: true) {
            return [(title: name ?? "Audio", url: direct)]
        }
        return []
    }

    /// Picks the best AVPlayer-compatible URL on Apple platforms:
    /// prefers native HLS for MKV/remux streams and direct MP4/M4V/MOV (plus audio containers) when streamable directly.
    public func preferredAppleURL(
        baseOrigin: String,
        preferHLS: Bool = true,
        startSeconds: Double = 0,
        audioTrack: Int? = nil
    ) -> URL? {
        let lowerName = (name ?? "").lowercased()
        let directContainerOK = lowerName.hasSuffix(".mp4")
            || lowerName.hasSuffix(".m4v")
            || lowerName.hasSuffix(".mov")
            || lowerName.hasSuffix(".m4b")
            || lowerName.hasSuffix(".m4a")
            || lowerName.hasSuffix(".mp3")
            || lowerName.hasSuffix(".aac")
            || lowerName.hasSuffix(".wav")
            || lowerName.hasSuffix(".flac")

        if directContainerOK && (audioTrack == nil || audioTrack == 0),
           let direct = TriboonServerURL.sanitizeMediaURL(streamUrl, baseOrigin: baseOrigin, requireSameOrigin: true) {
            return direct
        }
        if let hlsRaw = hlsUrl {
            let sep = hlsRaw.contains("?") ? "&" : "?"
            var extra: [String] = []
            if startSeconds > 1 { extra.append("start=\(Int(startSeconds))") }
            if let audioTrack, audioTrack >= 0 { extra.append("audio=\(audioTrack)") }
            extra.append("vcopy=1")
            let withParams = "\(hlsRaw)\(sep)\(extra.joined(separator: "&"))"
            if let hls = TriboonServerURL.sanitizeMediaURL(withParams, baseOrigin: baseOrigin, requireSameOrigin: true) {
                return hls
            }
        }
        if let direct = TriboonServerURL.sanitizeMediaURL(streamUrl, baseOrigin: baseOrigin, requireSameOrigin: true) {
            return direct
        }
        return TriboonServerURL.sanitizeMediaURL(remuxUrl, baseOrigin: baseOrigin, requireSameOrigin: true)
    }
}

public struct ProbedVideoTrack: Codable, Hashable, Sendable {
    public let index: Int?
    public let codec: String?
    public let width: Int?
    public let height: Int?
    public let hdr: Bool?
    public let rangeType: String?
}

public struct ProbedAudioTrack: Codable, Identifiable, Hashable, Sendable {
    public let index: Int
    public let codec: String?
    public let language: String?
    public let title: String?
    public let channels: Int?
    public let channelLayout: String?
    public let isDefault: Bool?
    public let comment: Bool?
    public let audioDescription: Bool?

    enum CodingKeys: String, CodingKey {
        case index, codec, language, title, channels, channelLayout, comment, audioDescription
        case isDefault = "default"
    }

    public var id: Int { index }

    public var channelsBadge: String {
        switch channels ?? 2 {
        case 8...: return "7.1"
        case 6: return "5.1"
        case 2: return "2.0"
        case 1: return "1.0"
        default: return "\(channels ?? 2)ch"
        }
    }

    public var displayLabel: String {
        let lang = (language ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let langName: String = {
            if lang.isEmpty || lang.lowercased() == "und" { return "Track \(index + 1)" }
            return Locale.current.localizedString(forLanguageCode: lang)?.capitalized ?? lang.uppercased()
        }()
        var parts: [String] = [langName]
        if let t = title?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty,
           t.caseInsensitiveCompare(langName) != .orderedSame {
            parts.append(t)
        }
        var tech: [String] = [channelsBadge]
        if let c = codec, !c.isEmpty { tech.append(c.uppercased()) }
        if comment == true { tech.append("Commentary") }
        if audioDescription == true { tech.append("AD") }
        parts.append(tech.joined(separator: " "))
        return parts.joined(separator: " · ")
    }
}

public struct ProbedSubtitleTrack: Codable, Identifiable, Hashable, Sendable {
    public let index: Int
    public let codec: String?
    public let language: String?
    public let title: String?
    public let text: Bool?
    public let forced: Bool?
    public let sdh: Bool?
    public let isDefault: Bool?

    enum CodingKeys: String, CodingKey {
        case index, codec, language, title, text, forced, sdh
        case isDefault = "default"
    }

    public var id: Int { index }

    public var displayLabel: String {
        let lang = (language ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let langName: String = {
            if lang.isEmpty || lang.lowercased() == "und" { return "Subtitle \(index + 1)" }
            return Locale.current.localizedString(forLanguageCode: lang)?.capitalized ?? lang.uppercased()
        }()
        var tags: [String] = []
        if let t = title?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty,
           t.caseInsensitiveCompare(langName) != .orderedSame {
            tags.append(t)
        }
        if forced == true { tags.append("Forced") }
        if sdh == true { tags.append("SDH") }
        return tags.isEmpty ? langName : "\(langName) · \(tags.joined(separator: " · "))"
    }
}

public struct ReleaseSubtitleTrack: Codable, Identifiable, Hashable, Sendable {
    public let id: String
    public let name: String?
    public let lang: String?
    public let ext: String?
    public let forced: Bool?

    public var displayLabel: String {
        if let name, !name.isEmpty { return name }
        let code = (lang ?? "en").uppercased()
        return forced == true ? "\(code) (Release · Forced)" : "\(code) (Release)"
    }
}

public struct SkipSegment: Codable, Hashable, Sendable {
    public let kind: String
    public let title: String?
    public let startSec: Double
    public let endSec: Double
}

public struct TracksResponse: Codable, Sendable {
    public let available: Bool?
    public let duration: Double?
    public let video: [ProbedVideoTrack]?
    public let audio: [ProbedAudioTrack]?
    public let subs: [ProbedSubtitleTrack]?
    public let releaseSubs: [ReleaseSubtitleTrack]?
    public let skipSegments: [SkipSegment]?
}

public struct OnlineSubtitleVariant: Codable, Identifiable, Hashable, Sendable {
    public let id: String
    public let label: String?
    public let display: String?
    public let language: String?
    public let format: String?
    public let hearingImpaired: Bool?
    public let forced: Bool?
    public let score: Double?
    public let selected: Bool?

    public var displayTitle: String {
        let primary = (display ?? label ?? id).trimmingCharacters(in: .whitespacesAndNewlines)
        var badges: [String] = []
        if hearingImpaired == true { badges.append("SDH") }
        if forced == true { badges.append("Forced") }
        if let fmt = format?.uppercased(), !fmt.isEmpty, !primary.uppercased().contains(fmt) {
            badges.append(fmt)
        }
        return badges.isEmpty ? primary : "\(primary) · \(badges.joined(separator: " · "))"
    }
}

public struct OnlineSubtitleListResponse: Codable, Sendable {
    public let lang: String?
    public let confident: Bool?
    public let selectedId: String?
    public let variants: [OnlineSubtitleVariant]?
}

public struct WatchBulkItem: Encodable, Sendable {
    public let key: String
    public let duration: Double?
    public let meta: WatchRowMeta?

    public init(key: String, duration: Double? = nil, meta: WatchRowMeta? = nil) {
        self.key = key
        self.duration = duration
        self.meta = meta
    }
}

public struct PrepareResponse: Codable, Sendable {
    public let prepared: Bool?
    public let searchWarmed: Bool?
    public let mountMs: Int?
}

public struct SourceCandidateAttributes: Codable, Hashable, Sendable {
    public let resolution: String?
    public let codec: String?
    public let hdr: String?
    public let audio: String?
    public let source: String?
}

public struct SourceCandidate: Codable, Identifiable, Hashable, Sendable {
    public let name: String
    public let pickKey: String?
    public let sizeBytes: Double?
    public let indexer: String?
    public let score: Double?
    public let sourceKind: String?
    public let cached: Bool?
    public let attributes: SourceCandidateAttributes?

    public var id: String { pickKey ?? name }

    public var is4K: Bool {
        attributes?.resolution == "2160p" || name.lowercased().contains("2160p") || name.lowercased().contains("4k")
    }

    public var formattedSize: String? {
        guard let bytes = sizeBytes, bytes > 0 else { return nil }
        let gb = bytes / 1_073_741_824.0
        if gb >= 1.0 { return String(format: "%.1f GB", gb) }
        let mb = bytes / 1_048_576.0
        return String(format: "%.0f MB", mb)
    }

    public var badgeLine: String {
        var parts: [String] = []
        if let r = attributes?.resolution, !r.isEmpty { parts.append(r) }
        if let h = attributes?.hdr, !h.isEmpty { parts.append(h) }
        if let a = attributes?.audio, !a.isEmpty { parts.append(a) }
        if let s = formattedSize { parts.append(s) }
        if cached == true { parts.append("Cached") }
        if let idx = indexer, !idx.isEmpty { parts.append(idx) }
        return parts.joined(separator: " · ")
    }
}

public struct SourceSearchResponse: Codable, Sendable {
    public let candidates: [SourceCandidate]?
    public let unreleased: Bool?
    public let camOnly: Bool?
}

public struct WatchlistItem: Codable, Identifiable, Hashable, Sendable {
    public let key: String
    public let addedAt: Double?
    public let meta: WatchRowMeta?

    public init(key: String, addedAt: Double? = nil, meta: WatchRowMeta? = nil) {
        self.key = key
        self.addedAt = addedAt
        self.meta = meta
    }

    public var id: String { key }

    public var displayTitle: String {
        if let t = meta?.title, !t.isEmpty { return t }
        return key
    }

    public func toTMDBTitle() -> TMDBTitle? {
        let isTVKey = key.hasPrefix("tmdb:tv:") || meta?.type == "tv"
        let parsedId: Int? = {
            if let tid = meta?.tmdbId { return tid }
            let parts = key.split(separator: ":")
            if parts.count >= 3, parts[0] == "tmdb", let n = Int(parts[2]) { return n }
            return nil
        }()
        guard let tmdbId = parsedId else { return nil }
        let yearStr = meta?.year.map { "\($0)-01-01" }
        return TMDBTitle(
            id: tmdbId,
            mediaType: isTVKey ? "tv" : "movie",
            title: isTVKey ? nil : meta?.title,
            name: isTVKey ? meta?.title : nil,
            overview: nil,
            posterPath: meta?.poster,
            backdropPath: meta?.backdrop,
            releaseDate: isTVKey ? nil : yearStr,
            firstAirDate: isTVKey ? yearStr : nil
        )
    }
}

public struct WatchlistToggleResponse: Codable, Sendable {
    public let key: String
    public let on: Bool
}

public struct IPTVChannel: Codable, Identifiable, Hashable, Sendable {
    public let idx: Int
    public let id: String
    public let name: String
    public let group: String?
    public let logo: String?
    public let fav: Bool?

    public init(
        idx: Int,
        id: String,
        name: String,
        group: String? = nil,
        logo: String? = nil,
        fav: Bool? = nil
    ) {
        self.idx = idx
        self.id = id
        self.name = name
        self.group = group
        self.logo = logo
        self.fav = fav
    }

    public func logoURL(baseOrigin: String?) -> URL? {
        guard let raw = logo?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else { return nil }
        if raw.hasPrefix("/") {
            guard let baseOrigin else { return nil }
            return TriboonServerURL.sanitizeMediaURL(raw, baseOrigin: baseOrigin, requireSameOrigin: true)
        }
        return TriboonServerURL.sanitizeMediaURL(raw, baseOrigin: baseOrigin ?? "https://example.invalid", requireSameOrigin: false)
    }
}

public struct IPTVFavResponse: Codable, Sendable {
    public let id: String
    public let on: Bool
}

public struct IPTVProgramme: Codable, Hashable, Sendable {
    public let start: Double
    public let stop: Double
    public let title: String
    public let desc: String?

    public var isNow: Bool {
        let nowMs = Date().timeIntervalSince1970 * 1000
        return start <= nowMs && stop > nowMs
    }

    public func progress(at nowMs: Double = Date().timeIntervalSince1970 * 1000) -> Double {
        let span = stop - start
        guard span > 0 else { return 0 }
        return min(1, max(0, (nowMs - start) / span))
    }
}

public struct IPTVGuideChannel: Codable, Hashable, Sendable {
    public let idx: Int
    public let programmes: [IPTVProgramme]
}

public struct IPTVGuideResponse: Codable, Sendable {
    public let from: Double?
    public let to: Double?
    public let channels: [IPTVGuideChannel]
}

public struct IPTVChannelsResponse: Codable, Sendable {
    public let channels: [IPTVChannel]
    public let hiddenGroups: [String]?
}

public struct IPTVPlayResponse: Codable, Sendable {
    public let idx: Int
    public let id: String
    public let name: String
    public let group: String?
    public let streamUrl: String?
    public let nativeUrl: String?
    public let hlsUrl: String?
    public let nativeMime: String?
    public let nativeFallbackUrl: String?

    /// Ordered Apple AVPlayer candidate URLs for Live TV:
    /// native rolling HLS first (works natively on iOS/tvOS + AirPlay), then direct provider HLS, then fallback.
    public func orderedAppleURLs(baseOrigin: String) -> [URL] {
        var urls: [URL] = []
        func append(_ raw: String?) {
            guard let url = TriboonServerURL.sanitizeMediaURL(raw, baseOrigin: baseOrigin, requireSameOrigin: false) else { return }
            if !urls.contains(url) { urls.append(url) }
        }
        append(hlsUrl)
        if let mime = nativeMime?.lowercased(), mime.contains("mpegurl") || mime.contains("m3u8") {
            append(nativeUrl)
        }
        append(nativeFallbackUrl)
        append(nativeUrl)
        append(streamUrl)
        return urls
    }
}

// MARK: - Trailers, Trakt, Music, Audiobooks & Top Shelf

public struct StreamURLResponse: Codable, Sendable {
    public let streamUrl: String?
}

public struct TraktStatusResponse: Codable, Equatable, Sendable {
    public let configured: Bool
    public let linked: Bool
    public let broken: Bool?
    public let user: String?
}

public struct TraktLinkStartResponse: Codable, Equatable, Sendable {
    public let userCode: String
    public let url: String
    public let intervalMs: Int?
}

public struct TraktLinkPollResponse: Codable, Equatable, Sendable {
    public let state: String
    public let user: String?
}

public struct TraktSyncResponse: Codable, Sendable {
    public let ok: Bool?
    public let watched: Int?
    public let watchlist: Int?
}

public struct MusicTrack: Codable, Identifiable, Hashable, Sendable {
    public let id: String
    public let title: String
    public let artist: String?
    public let album: String?
    public let thumb: String?
    public let duration: Double?
    public let streamUrl: String?
    public let liked: Bool?

    public init(
        id: String,
        title: String,
        artist: String? = nil,
        album: String? = nil,
        thumb: String? = nil,
        duration: Double? = nil,
        streamUrl: String? = nil,
        liked: Bool? = nil
    ) {
        self.id = id
        self.title = title
        self.artist = artist
        self.album = album
        self.thumb = thumb
        self.duration = duration
        self.streamUrl = streamUrl
        self.liked = liked
    }

    enum CodingKeys: String, CodingKey {
        case id, videoId, title, artist, artists, album, thumb, thumbnail, duration, streamUrl, liked
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = (try? c.decode(String.self, forKey: .id))
            ?? (try? c.decode(String.self, forKey: .videoId))
            ?? UUID().uuidString
        title = (try? c.decode(String.self, forKey: .title)) ?? "Untitled"
        if let a = try? c.decode(String.self, forKey: .artist), !a.isEmpty {
            artist = a
        } else if let list = try? c.decode([String].self, forKey: .artists), !list.isEmpty {
            artist = list.joined(separator: ", ")
        } else {
            artist = nil
        }
        album = try? c.decode(String.self, forKey: .album)
        thumb = (try? c.decode(String.self, forKey: .thumb)) ?? (try? c.decode(String.self, forKey: .thumbnail))
        duration = try? c.decode(Double.self, forKey: .duration)
        streamUrl = try? c.decode(String.self, forKey: .streamUrl)
        liked = try? c.decode(Bool.self, forKey: .liked)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(title, forKey: .title)
        try c.encodeIfPresent(artist, forKey: .artist)
        try c.encodeIfPresent(album, forKey: .album)
        try c.encodeIfPresent(thumb, forKey: .thumb)
        try c.encodeIfPresent(duration, forKey: .duration)
        try c.encodeIfPresent(streamUrl, forKey: .streamUrl)
        try c.encodeIfPresent(liked, forKey: .liked)
    }

    public func thumbURL(baseOrigin: String?) -> URL? {
        guard let raw = thumb, !raw.isEmpty else { return nil }
        return TriboonServerURL.sanitizeMediaURL(raw, baseOrigin: baseOrigin ?? "https://example.invalid", requireSameOrigin: false)
    }
}

public struct MusicShelf: Decodable, Identifiable, Sendable {
    public let id: String
    public let title: String
    public let items: [MusicTrack]

    enum CodingKeys: String, CodingKey {
        case id, title, items, tracks, results
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = (try? c.decode(String.self, forKey: .id)) ?? UUID().uuidString
        title = (try? c.decode(String.self, forKey: .title)) ?? "Music"
        items = (try? c.decode([MusicTrack].self, forKey: .items))
            ?? (try? c.decode([MusicTrack].self, forKey: .tracks))
            ?? (try? c.decode([MusicTrack].self, forKey: .results))
            ?? []
    }
}

public struct MusicHomeResponse: Decodable, Sendable {
    public let shelves: [MusicShelf]?
}

public struct MusicSearchResponse: Decodable, Sendable {
    public let results: [MusicTrack]?
}

public struct AudiobookItem: Codable, Identifiable, Hashable, Sendable {
    public let asin: String?
    public let key: String?
    public let title: String
    public let author: String?
    public let narrator: String?
    public let cover: String?
    public let summary: String?
    public let runtimeMin: Int?
    public let source: String?

    public var id: String { asin ?? key ?? "\(title)-\(author ?? "")" }

    enum CodingKeys: String, CodingKey {
        case asin, key, id, title, author, authors, narrator, cover, image, summary, description, runtimeMin, runtime_length_min, source
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        asin = try? c.decode(String.self, forKey: .asin)
        key = (try? c.decode(String.self, forKey: .key)) ?? (try? c.decode(String.self, forKey: .id))
        title = (try? c.decode(String.self, forKey: .title)) ?? "Audiobook"
        if let a = try? c.decode(String.self, forKey: .author), !a.isEmpty {
            author = a
        } else if let arr = try? c.decode([String].self, forKey: .authors), !arr.isEmpty {
            author = arr.joined(separator: ", ")
        } else {
            author = nil
        }
        narrator = try? c.decode(String.self, forKey: .narrator)
        cover = (try? c.decode(String.self, forKey: .cover)) ?? (try? c.decode(String.self, forKey: .image))
        summary = (try? c.decode(String.self, forKey: .summary)) ?? (try? c.decode(String.self, forKey: .description))
        runtimeMin = (try? c.decode(Int.self, forKey: .runtimeMin)) ?? (try? c.decode(Int.self, forKey: .runtime_length_min))
        source = try? c.decode(String.self, forKey: .source)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encodeIfPresent(asin, forKey: .asin)
        try c.encodeIfPresent(key, forKey: .key)
        try c.encode(title, forKey: .title)
        try c.encodeIfPresent(author, forKey: .author)
        try c.encodeIfPresent(narrator, forKey: .narrator)
        try c.encodeIfPresent(cover, forKey: .cover)
        try c.encodeIfPresent(summary, forKey: .summary)
        try c.encodeIfPresent(runtimeMin, forKey: .runtimeMin)
        try c.encodeIfPresent(source, forKey: .source)
    }

    public init(
        asin: String? = nil,
        key: String? = nil,
        title: String,
        author: String? = nil,
        narrator: String? = nil,
        cover: String? = nil,
        summary: String? = nil,
        runtimeMin: Int? = nil,
        source: String? = nil
    ) {
        self.asin = asin
        self.key = key
        self.title = title
        self.author = author
        self.narrator = narrator
        self.cover = cover
        self.summary = summary
        self.runtimeMin = runtimeMin
        self.source = source
    }

    public func coverURL(baseOrigin: String?) -> URL? {
        guard let raw = cover, !raw.isEmpty else { return nil }
        return TriboonServerURL.sanitizeMediaURL(raw, baseOrigin: baseOrigin ?? "https://example.invalid", requireSameOrigin: false)
    }

    public var isPublicDomain: Bool {
        let src = (source ?? "").lowercased()
        return src == "librivox" || src == "archive"
    }
}

public struct AudiobookListResponse: Decodable, Sendable {
    public let results: [AudiobookItem]?
}

public struct PubAudioItem: Codable, Identifiable, Hashable, Sendable {
    public let id: String
    public let source: String
    public let title: String
    public let author: String?
    public let cover: String?
    public let runtimeSec: Int?

    enum CodingKeys: String, CodingKey {
        case id, source, title, author, authors, cover, runtimeSec
    }

    public init(id: String, source: String, title: String, author: String? = nil, cover: String? = nil, runtimeSec: Int? = nil) {
        self.id = id
        self.source = source
        self.title = title
        self.author = author
        self.cover = cover
        self.runtimeSec = runtimeSec
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = (try? c.decode(String.self, forKey: .id)) ?? UUID().uuidString
        source = (try? c.decode(String.self, forKey: .source)) ?? "librivox"
        title = (try? c.decode(String.self, forKey: .title)) ?? "Audiobook"
        if let a = try? c.decode(String.self, forKey: .author), !a.isEmpty {
            author = a
        } else if let arr = try? c.decode([String].self, forKey: .authors), !arr.isEmpty {
            author = arr.joined(separator: ", ")
        } else {
            author = nil
        }
        cover = try? c.decode(String.self, forKey: .cover)
        runtimeSec = try? c.decode(Int.self, forKey: .runtimeSec)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(source, forKey: .source)
        try c.encode(title, forKey: .title)
        try c.encodeIfPresent(author, forKey: .author)
        try c.encodeIfPresent(cover, forKey: .cover)
        try c.encodeIfPresent(runtimeSec, forKey: .runtimeSec)
    }

    public var asAudiobookItem: AudiobookItem {
        AudiobookItem(
            asin: nil,
            key: id,
            title: title,
            author: author,
            narrator: nil,
            cover: cover,
            summary: nil,
            runtimeMin: runtimeSec.map { max(1, $0 / 60) },
            source: source
        )
    }
}

public struct PubAudioListResponse: Decodable, Sendable {
    public let results: [PubAudioItem]?
}

public struct PubAudioTrack: Codable, Identifiable, Hashable, Sendable {
    public let name: String
    public let url: String

    public var id: String { "\(name)-\(url)" }

    enum CodingKeys: String, CodingKey {
        case name, title, url
    }

    public init(name: String, url: String) {
        self.name = name
        self.url = url
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        name = (try? c.decode(String.self, forKey: .name))
            ?? (try? c.decode(String.self, forKey: .title))
            ?? "Chapter"
        url = (try? c.decode(String.self, forKey: .url)) ?? ""
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(name, forKey: .name)
        try c.encode(url, forKey: .url)
    }
}

public struct PubAudioTracksResponse: Decodable, Sendable {
    public let tracks: [PubAudioTrack]?
}

public struct AudiobookChapter: Codable, Identifiable, Hashable, Sendable {
    public let title: String
    public let startMs: Double
    public let lengthMs: Double?

    public var id: String { "\(Int(startMs))-\(title)" }
    public var startSeconds: Double { startMs / 1000.0 }
}

public struct AudiobookChaptersResponse: Codable, Sendable {
    public let chapters: [AudiobookChapter]?
    public let runtimeMs: Double?
}

public struct TopShelfItemRecord: Codable, Equatable, Sendable {
    public let id: String
    public let tmdbId: Int
    public let mediaType: String
    public let title: String
    public let subtitle: String
    public let imageURL: String
    public let section: String

    public init(id: String, tmdbId: Int, mediaType: String, title: String, subtitle: String, imageURL: String, section: String) {
        self.id = id
        self.tmdbId = tmdbId
        self.mediaType = mediaType
        self.title = title
        self.subtitle = subtitle
        self.imageURL = imageURL
        self.section = section
    }
}

public enum TriboonTopShelfStore {
    public static let appGroupSuite = "group.app.triboon.appletv"
    private static let itemsKey = "triboon.topshelf.items.v1"

    public static func save(_ items: [TopShelfItemRecord]) {
        let bounded = Array(items.prefix(16))
        guard let data = try? JSONEncoder().encode(bounded) else { return }
        if let shared = UserDefaults(suiteName: appGroupSuite) {
            shared.set(data, forKey: itemsKey)
        }
        UserDefaults.standard.set(data, forKey: itemsKey)
    }

    public static func load() -> [TopShelfItemRecord] {
        let data = UserDefaults(suiteName: appGroupSuite)?.data(forKey: itemsKey)
            ?? UserDefaults.standard.data(forKey: itemsKey)
        guard let data, let decoded = try? JSONDecoder().decode([TopShelfItemRecord].self, from: data) else {
            return []
        }
        return decoded
    }

    public static func clear() {
        UserDefaults(suiteName: appGroupSuite)?.removeObject(forKey: itemsKey)
        UserDefaults.standard.removeObject(forKey: itemsKey)
    }
}
