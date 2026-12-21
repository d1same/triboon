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

    public func resolvedOrder(libraryIds: [String], audiobooksAllowed: Bool? = nil) -> [String] {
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
        // Apply account restrictions after restoring missing default tabs.
        // Keep the synced order and the profile's own visibility choices intact.
        if audiobooksAllowed == false { out.removeAll { $0 == "audiobooks" } }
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

public struct ProfilePrefsSaveResponse: Decodable, Sendable {
    public let ok: Bool?
    public let stale: Bool?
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
    public let secret: String?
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
        let all = (combinedCredits?.cast ?? []) + (combinedCredits?.crew ?? [])
        let ranked = all.filter { $0.posterPath != nil }
            .map { (title: $0, date: Self.creditDate($0.isTV ? $0.firstAirDate : $0.releaseDate)) }
            .sorted {
                if $0.date != $1.date { return $0.date > $1.date }
                return ($0.title.voteAverage ?? 0) > ($1.title.voteAverage ?? 0)
            }
        // Sort before deduplication so the newest dated credit wins across cast and crew.
        var seen = Set<String>()
        var titles: [TMDBTitle] = []
        for entry in ranked where seen.insert(entry.title.watchKey).inserted {
            titles.append(entry.title)
            if titles.count == 36 { break }
        }
        return titles
    }

    // YYYYMMDD, with missing precision set to zero. Invalid or absent dates sort last.
    private static func creditDate(_ raw: String?) -> Int {
        guard let raw else { return 0 }
        let parts = raw.trimmingCharacters(in: .whitespacesAndNewlines).split(separator: "-", omittingEmptySubsequences: false)
        guard (1...3).contains(parts.count), parts[0].count == 4,
              parts.dropFirst().allSatisfy({ $0.count == 2 }),
              parts.allSatisfy({ $0.utf8.allSatisfy { (48...57).contains($0) } }),
              let year = Int(parts[0]), year > 0 else { return 0 }
        if parts.count == 1 { return year * 10000 }
        guard let month = Int(parts[1]), (1...12).contains(month) else { return 0 }
        if parts.count == 2 { return year * 10000 + month * 100 }
        guard let day = Int(parts[2]),
              DateComponents(year: year, month: month, day: day).isValidDate(in: Calendar(identifier: .iso8601)) else { return 0 }
        return year * 10000 + month * 100 + day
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

/// The original language of catalog recommendations, independent of playback tracks.
public struct CatalogLanguage: Hashable, Sendable {
    public let code: String
    public var isAll: Bool { code == "all" }

    public init(_ value: String?) {
        let raw = value?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        code = raw.utf8.count == 2 && raw.utf8.allSatisfy { (97...122).contains($0) } ? raw : "all"
    }

    public var label: String {
        if isAll { return "All languages" }
        return Locale(identifier: "en").localizedString(forLanguageCode: code) ?? code.uppercased()
    }

    public var choices: [CatalogLanguage] {
        let codes = "all ar bn zh da nl en fi fr de el he hi id it ja ko ml mr no fa pl pt pa ro ru es sv ta te th tr uk ur vi"
        let known = codes.split(separator: " ").map { CatalogLanguage(String($0)) }
        return known.contains(self) ? known : known + [self]
    }

    public func matching(_ items: [TMDBTitle]) -> [TMDBTitle] {
        guard !isAll else { return items }
        return items.filter { $0.originalLanguage?.lowercased() == code }
    }

    // All existing Discover requests already have a query string. Keep the
    // default top-rated row's English source until a profile chooses a filter.
    public func discoverSuffix(topRated: Bool = false) -> String {
        if isAll { return topRated ? "&with_original_language=en" : "" }
        return "&with_original_language=\(code)"
    }
}

public struct TMDBTitle: Codable, Identifiable, Hashable, Sendable {
    public let id: Int
    public let mediaType: String?
    public let originalLanguage: String?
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
        originalLanguage: String? = nil,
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
        self.originalLanguage = originalLanguage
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
        case originalLanguage = "original_language"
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
            originalLanguage: originalLanguage,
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
    public let author: String?
    public let cover: String?
    public let abTrack: Int?
    public let abOffset: Int?
    public let abTracks: Int?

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
        idx: Int? = nil,
        author: String? = nil,
        cover: String? = nil,
        abTrack: Int? = nil,
        abOffset: Int? = nil,
        abTracks: Int? = nil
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
        self.author = author
        self.cover = cover
        self.abTrack = abTrack
        self.abOffset = abOffset
        self.abTracks = abTracks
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
        author = try? c.decode(String.self, forKey: .author)
        cover = try? c.decode(String.self, forKey: .cover)
        abTrack = c.decodeFlexibleIntIfPresent(forKey: .abTrack)
        abOffset = c.decodeFlexibleIntIfPresent(forKey: .abOffset)
        abTracks = c.decodeFlexibleIntIfPresent(forKey: .abTracks)
    }
}

public struct WatchRow: Codable, Identifiable, Hashable, Sendable {
    public let key: String
    public let position: Double
    public let duration: Double
    public let traktPct: Double?
    public let watched: Bool?
    public let updatedAt: Double?
    public let meta: WatchRowMeta?

    public var id: String { key }

    public var resumeFraction: Double {
        guard position < 15, let p = traktPct, p.isFinite, p >= 2, p < 94 else { return 0 }
        return p / 100.0
    }

    public var progress: Double {
        if duration > 1 && position > 0 {
            return min(1, max(0, position / duration))
        }
        return resumeFraction
    }

    public var isResumable: Bool {
        if key.lowercased().hasPrefix("audiobook:") { return false }
        return watched != true && (position >= 15 || resumeFraction > 0) && (duration <= 0 || progress < 0.94)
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

/// The player can use only the files in this library's selected show. An alternate
/// encode of the current episode must never become the next episode.
public struct LocalEpisodeQueue: Equatable, Sendable {
    public let items: [LocalItem]
    public let currentIndex: Int

    public init?(current: LocalItem, episodes: [LocalItem]) {
        guard current.isEpisode, let show = current.showIdx, let season = current.s, let number = current.e else { return nil }
        let ordered = episodes.filter {
            $0.isEpisode && $0.showIdx == show && $0.s != nil && $0.e != nil &&
                (current.libraryId == nil || $0.libraryId == nil || $0.libraryId == current.libraryId)
        }.sorted {
            ($0.s ?? 0, $0.e ?? 0, $0.idx) < ($1.s ?? 0, $1.e ?? 0, $1.idx)
        }
        var unique: [LocalItem] = []
        var selected: Int?
        for episode in ordered {
            if let last = unique.last, last.s == episode.s, last.e == episode.e { continue }
            if episode.s == season && episode.e == number {
                guard episode.idx == current.idx else { continue }
                selected = unique.count
            }
            unique.append(episode)
        }
        guard let selected else { return nil }
        items = unique
        currentIndex = selected
    }

    public var next: LocalItem? {
        currentIndex + 1 < items.count ? items[currentIndex + 1] : nil
    }
}

public struct LocalItem: Codable, Identifiable, Hashable, Sendable {
    public let watchKey: String?
    public let originalTitle: String?
    public let matchTitle: String?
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
        libraryName: String? = nil,
        watchKey: String? = nil
    ) {
        self.watchKey = watchKey
        self.originalTitle = nil
        self.matchTitle = nil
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
        watchKey = try c.decodeIfPresent(String.self, forKey: .watchKey)
        originalTitle = try c.decodeIfPresent(String.self, forKey: .originalTitle)
        matchTitle = try c.decodeIfPresent(String.self, forKey: .matchTitle)
    }

    /// A rescan can reassign the numeric index. Prefer the key minted by this server.
    public func resumeKey(libId: String) -> String {
        if let watchKey, watchKey.hasPrefix("local:\(libId):") || watchKey.hasPrefix("tmdb:") { return watchKey }
        return "local:\(libId):\(idx)"
    }

    // Servers that predate scoped library search ignore q and return no query echo.
    func matchesLegacyFilter(_ query: String) -> Bool {
        func fold(_ s: String) -> String {
            s.folding(options: [.caseInsensitive, .diacriticInsensitive, .widthInsensitive], locale: Locale(identifier: "und"))
                .replacingOccurrences(of: "ي", with: "ی")
                .replacingOccurrences(of: "ك", with: "ک")
                .replacingOccurrences(of: "\u{200C}", with: " ")
                .replacingOccurrences(of: "ς", with: "σ")
        }
        let needle = fold(query)
        return [title, originalTitle, matchTitle].compactMap { $0 }.contains { fold($0).contains(needle) }
    }

    public var id: String { "\(libraryId ?? ""):\(idx)-\(title)" }

    public var isShow: Bool { kind == "show" }
    public var isEpisode: Bool { kind == "episode" }
}

public struct LocalLibraryBatch: Sendable {
    public let items: [LocalItem]
    public let nextOffset: Int?
    public let total: Int?
}

public struct LocalLibraryItemsResponse: Codable, Sendable {
    public let query: String?
    public let items: [LocalItem]
    public let total: Int?
    public let hasMore: Bool?
    public let offset: Int?
    public let limit: Int?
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

public struct EpisodePart: Codable, Sendable {
    public let index: Int
    public let of: Int

    public func needsChapter(resumeSeconds: Double, resumeFraction: Double) -> Bool {
        index > 1 && index <= of && of <= 6 && resumeSeconds == 0 && resumeFraction == 0
    }

    /// As in the web player, a proportional point is only a hint for finding
    /// a real chapter. Never use a single episode's catalog runtime here.
    public func chapterStart(in data: AudiobookChaptersResponse, fileDuration: Double?) -> Double? {
        guard needsChapter(resumeSeconds: 0, resumeFraction: 0) else { return nil }
        let duration = fileDuration.flatMap { $0.isFinite && $0 > 1 ? $0 : nil }
            ?? (data.runtimeMs ?? 0) / 1000
        guard duration.isFinite, duration > 1 else { return nil }
        let target = duration * Double(index - 1) / Double(of)
        guard let nearest = data.chapters?.map(\.startSeconds)
            .filter({ $0 > 0 && $0 < duration })
            .min(by: { abs($0 - target) < abs($1 - target) }),
            abs(nearest - target) <= duration * 0.15 else { return nil }
        return nearest
    }
}

public struct PlayResponse: Codable, Sendable {
    public let id: String?
    public let sessionId: String?
    public let episodePart: EpisodePart?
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
        episodePart: EpisodePart? = nil,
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
        self.episodePart = episodePart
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

    /// Ordered AVPlayer-compatible candidate URLs on Apple platforms:
    /// direct MP4/M4V/MOV first (when streamable directly) followed by server `/api/hls/` fallback,
    /// so an unplayable direct container automatically falls back to HLS before advancing sources.
    public func appleCandidateURLs(
        baseOrigin: String,
        startSeconds: Double = 0,
        audioTrack: Int? = nil
    ) -> [URL] {
        var out: [URL] = []
        let appendUnique: (URL?) -> Void = { candidate in
            guard let candidate, !out.contains(candidate) else { return }
            out.append(candidate)
        }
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

        let direct = TriboonServerURL.sanitizeMediaURL(streamUrl, baseOrigin: baseOrigin, requireSameOrigin: true)
        var hls: URL?
        if let hlsRaw = hlsUrl {
            let sep = hlsRaw.contains("?") ? "&" : "?"
            var extra: [String] = []
            if startSeconds > 1 { extra.append("start=\(Int(startSeconds))") }
            if let audioTrack, audioTrack >= 0 { extra.append("audio=\(audioTrack)") }
            extra.append("vcopy=1")
            if let sid = sessionId, !sid.isEmpty,
               !hlsRaw.contains("&ps="), !hlsRaw.contains("?ps=") {
                let encSid = sid.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? sid
                extra.append("ps=\(encSid)")
            }
            let withParams = "\(hlsRaw)\(sep)\(extra.joined(separator: "&"))"
            hls = TriboonServerURL.sanitizeMediaURL(withParams, baseOrigin: baseOrigin, requireSameOrigin: true)
        }

        if directContainerOK && (audioTrack == nil || audioTrack == 0) {
            appendUnique(direct)
            appendUnique(hls)
        } else {
            appendUnique(hls)
            appendUnique(direct)
        }
        appendUnique(TriboonServerURL.sanitizeMediaURL(remuxUrl, baseOrigin: baseOrigin, requireSameOrigin: true))
        return out
    }

    /// Picks the best AVPlayer-compatible URL on Apple platforms:
    /// prefers native HLS for MKV/remux streams and direct MP4/M4V/MOV (plus audio containers) when streamable directly.
    public func preferredAppleURL(
        baseOrigin: String,
        preferHLS: Bool = true,
        startSeconds: Double = 0,
        audioTrack: Int? = nil
    ) -> URL? {
        let _ = preferHLS
        return appleCandidateURLs(baseOrigin: baseOrigin, startSeconds: startSeconds, audioTrack: audioTrack).first
    }
}

public struct ProbedVideoTrack: Codable, Hashable, Sendable {
    public let index: Int?
    public let codec: String?
    public let width: Int?
    public let height: Int?
    public let hdr: Bool?
    public let rangeType: String?

    enum CodingKeys: String, CodingKey {
        case index, rel, codec, width, height, hdr, rangeType
    }

    public init(index: Int? = nil, codec: String? = nil, width: Int? = nil, height: Int? = nil, hdr: Bool? = nil, rangeType: String? = nil) {
        self.index = index
        self.codec = codec
        self.width = width
        self.height = height
        self.hdr = hdr
        self.rangeType = rangeType
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let rel = try c.decodeIfPresent(Int.self, forKey: .rel)
        let idx = try c.decodeIfPresent(Int.self, forKey: .index)
        self.index = rel ?? idx
        self.codec = try c.decodeIfPresent(String.self, forKey: .codec)
        self.width = try c.decodeIfPresent(Int.self, forKey: .width)
        self.height = try c.decodeIfPresent(Int.self, forKey: .height)
        self.hdr = try c.decodeIfPresent(Bool.self, forKey: .hdr)
        self.rangeType = try c.decodeIfPresent(String.self, forKey: .rangeType)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encodeIfPresent(index, forKey: .rel)
        try c.encodeIfPresent(index, forKey: .index)
        try c.encodeIfPresent(codec, forKey: .codec)
        try c.encodeIfPresent(width, forKey: .width)
        try c.encodeIfPresent(height, forKey: .height)
        try c.encodeIfPresent(hdr, forKey: .hdr)
        try c.encodeIfPresent(rangeType, forKey: .rangeType)
    }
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
        case index, rel, codec, language, lang, title, channels, channelLayout, comment, audioDescription
        case isDefault = "default"
    }

    public init(
        index: Int,
        codec: String? = nil,
        language: String? = nil,
        title: String? = nil,
        channels: Int? = nil,
        channelLayout: String? = nil,
        isDefault: Bool? = nil,
        comment: Bool? = nil,
        audioDescription: Bool? = nil
    ) {
        self.index = index
        self.codec = codec
        self.language = language
        self.title = title
        self.channels = channels
        self.channelLayout = channelLayout
        self.isDefault = isDefault
        self.comment = comment
        self.audioDescription = audioDescription
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        // Server `/api/tracks` emits relative track IDs as `rel` (`0`, `1`, ...) and language as `lang`;
        // accept both `rel`/`index` and `lang`/`language` so decoding never drops audio/subtitle/chapter metadata (Round 10 #4).
        let rel = try c.decodeIfPresent(Int.self, forKey: .rel)
        let idx = try c.decodeIfPresent(Int.self, forKey: .index)
        guard let resolvedIndex = rel ?? idx else {
            throw DecodingError.keyNotFound(
                CodingKeys.rel,
                DecodingError.Context(codingPath: c.codingPath, debugDescription: "Missing both 'rel' and 'index' on audio track")
            )
        }
        self.index = resolvedIndex
        self.codec = try c.decodeIfPresent(String.self, forKey: .codec)
        let fullLang = try c.decodeIfPresent(String.self, forKey: .language)
        let shortLang = try c.decodeIfPresent(String.self, forKey: .lang)
        self.language = (fullLang?.isEmpty == false) ? fullLang : shortLang
        self.title = try c.decodeIfPresent(String.self, forKey: .title)
        self.channels = try c.decodeIfPresent(Int.self, forKey: .channels)
        self.channelLayout = try c.decodeIfPresent(String.self, forKey: .channelLayout)
        self.isDefault = try c.decodeIfPresent(Bool.self, forKey: .isDefault)
        self.comment = try c.decodeIfPresent(Bool.self, forKey: .comment)
        self.audioDescription = try c.decodeIfPresent(Bool.self, forKey: .audioDescription)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(index, forKey: .rel)
        try c.encode(index, forKey: .index)
        try c.encodeIfPresent(codec, forKey: .codec)
        try c.encodeIfPresent(language, forKey: .lang)
        try c.encodeIfPresent(language, forKey: .language)
        try c.encodeIfPresent(title, forKey: .title)
        try c.encodeIfPresent(channels, forKey: .channels)
        try c.encodeIfPresent(channelLayout, forKey: .channelLayout)
        try c.encodeIfPresent(isDefault, forKey: .isDefault)
        try c.encodeIfPresent(comment, forKey: .comment)
        try c.encodeIfPresent(audioDescription, forKey: .audioDescription)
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
        case index, rel, codec, language, lang, title, text, forced, sdh
        case isDefault = "default"
    }

    public init(
        index: Int,
        codec: String? = nil,
        language: String? = nil,
        title: String? = nil,
        text: Bool? = nil,
        forced: Bool? = nil,
        sdh: Bool? = nil,
        isDefault: Bool? = nil
    ) {
        self.index = index
        self.codec = codec
        self.language = language
        self.title = title
        self.text = text
        self.forced = forced
        self.sdh = sdh
        self.isDefault = isDefault
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let rel = try c.decodeIfPresent(Int.self, forKey: .rel)
        let idx = try c.decodeIfPresent(Int.self, forKey: .index)
        guard let resolvedIndex = rel ?? idx else {
            throw DecodingError.keyNotFound(
                CodingKeys.rel,
                DecodingError.Context(codingPath: c.codingPath, debugDescription: "Missing both 'rel' and 'index' on subtitle track")
            )
        }
        self.index = resolvedIndex
        self.codec = try c.decodeIfPresent(String.self, forKey: .codec)
        let fullLang = try c.decodeIfPresent(String.self, forKey: .language)
        let shortLang = try c.decodeIfPresent(String.self, forKey: .lang)
        self.language = (fullLang?.isEmpty == false) ? fullLang : shortLang
        self.title = try c.decodeIfPresent(String.self, forKey: .title)
        self.text = try c.decodeIfPresent(Bool.self, forKey: .text)
        self.forced = try c.decodeIfPresent(Bool.self, forKey: .forced)
        self.sdh = try c.decodeIfPresent(Bool.self, forKey: .sdh)
        self.isDefault = try c.decodeIfPresent(Bool.self, forKey: .isDefault)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(index, forKey: .rel)
        try c.encode(index, forKey: .index)
        try c.encodeIfPresent(codec, forKey: .codec)
        try c.encodeIfPresent(language, forKey: .lang)
        try c.encodeIfPresent(language, forKey: .language)
        try c.encodeIfPresent(title, forKey: .title)
        try c.encodeIfPresent(text, forKey: .text)
        try c.encodeIfPresent(forced, forKey: .forced)
        try c.encodeIfPresent(sdh, forKey: .sdh)
        try c.encodeIfPresent(isDefault, forKey: .isDefault)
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

/// Bind a source list to the exact movie or episode for which it was requested.
public struct CatalogSources {
    private var requestID: UUID?
    private var target: String?
    private var results: [SourceCandidate] = []
    private var unreleasedKeys: Set<String> = []

    public init() {}

    public mutating func begin(_ key: String) -> UUID {
        let id = UUID()
        target = key
        requestID = id
        results = []
        return id
    }

    public mutating func finish(_ id: UUID, response: SourceSearchResponse?) {
        guard id == requestID, let target else { return }
        requestID = nil
        guard let response else { return }
        results = response.candidates ?? []
        if response.unreleased == true && results.isEmpty {
            unreleasedKeys.insert(target)
        } else {
            unreleasedKeys.remove(target)
        }
    }

    public func candidates(for key: String?) -> [SourceCandidate] { target == key ? results : [] }
    public func isLoading(_ key: String?) -> Bool { requestID != nil && target == key }
    public func isComingSoon(_ key: String?) -> Bool { key.map(unreleasedKeys.contains) ?? false }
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

    public var isTV: Bool {
        switch meta?.type {
        case "tv", "episode", "show": return true
        default: return key.hasPrefix("tmdb:tv:")
        }
    }

    public func toTMDBTitle() -> TMDBTitle? {
        let isTVKey = isTV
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

/// Presentation only. Keep the original keys and timestamps through filtering so a movie
/// and a series with the same numeric TMDB id remain distinct, even after reordering.
public struct WatchlistSelection: Hashable, Sendable {
    public enum Filter: String, CaseIterable, Sendable {
        case all = "All titles", movies = "Movies", shows = "TV shows"
    }
    public enum Sort: String, CaseIterable, Sendable {
        case newest = "Newest added", oldest = "Oldest added", ascending = "Title A–Z", descending = "Title Z–A"
    }

    public var filter: Filter
    public var sort: Sort

    public init(filter: Filter = .all, sort: Sort = .newest) {
        self.filter = filter
        self.sort = sort
    }

    public func apply(to entries: [WatchlistItem]) -> [WatchlistItem] {
        var rows = filter == .all ? entries : entries.filter { $0.isTV == (filter == .shows) }
        // Swift's stable sort keeps the server order for ties. Undated imports always go last.
        switch sort {
        case .newest, .oldest:
            func timestamp(_ row: WatchlistItem) -> Double? {
                guard let value = row.addedAt, value.isFinite, value > 0 else { return nil }
                return value
            }
            rows.sort { lhs, rhs in
                guard let a = timestamp(lhs) else { return false }
                guard let b = timestamp(rhs) else { return true }
                return sort == .newest ? a > b : a < b
            }
        case .ascending, .descending:
            let locale = Locale.current
            let before: ComparisonResult = sort == .ascending ? .orderedAscending : .orderedDescending
            rows.sort { lhs, rhs in
                lhs.displayTitle.compare(rhs.displayTitle, options: [.caseInsensitive, .diacriticInsensitive, .numeric],
                                         locale: locale) == before
            }
        }
        return rows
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

    public var watchKey: String {
        if isPublicDomain, let source { return "audiobook:pub:\(source):\(key ?? id)" }
        return "audiobook:\(id)"
    }

    /// The web player stores all public-domain editions and multi-file books on
    /// a 0...1000 scale. Only abOffset is a timestamp within the selected part.
    public func progressRow(track: Int, count: Int, offset: Double, duration: Double) -> WatchRow? {
        guard track >= 0, track < count, offset.isFinite, offset >= 0,
              duration.isFinite, duration > 0, track > 0 || offset >= 5 else { return nil }
        let timedParts = count > 1 || isPublicDomain
        let seconds = min(offset, duration)
        guard seconds < Double(Int.max) else { return nil }
        let fraction = (Double(track) + seconds / duration) / Double(count)
        let meta = WatchRowMeta(
            title: title, episodeTitle: author, type: "audiobook", poster: cover,
            author: author, cover: cover, abTrack: timedParts ? track : nil,
            abOffset: timedParts ? Int(seconds) : nil, abTracks: timedParts ? count : nil
        )
        return WatchRow(
            key: watchKey, position: timedParts ? (fraction * 1000).rounded() : seconds,
            duration: timedParts ? 1000 : duration, traktPct: nil, watched: fraction >= 0.92,
            updatedAt: nil, meta: meta
        )
    }
}

public extension WatchRow {
    func audiobookResume(trackCount: Int) -> (track: Int, offset: Double) {
        guard trackCount > 0, key.hasPrefix("audiobook:") else { return (0, 0) }
        if let track = meta?.abTrack {
            guard track >= 0, track < trackCount, (meta?.abTracks ?? trackCount) == trackCount,
                  let offset = meta?.abOffset, offset >= 0 else { return (0, 0) }
            return (track, Double(offset))
        }
        // Never feed scaled progress into an unmarked single-file seek or
        // guess which part an older per-file checkpoint referred to.
        guard trackCount == 1, meta?.abTracks == nil, position.isFinite, position >= 5,
              duration <= 0 || position < duration else { return (0, 0) }
        return (0, position)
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
