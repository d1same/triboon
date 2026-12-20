import Foundation

/// Subtitle menu choice sent by `web/index.html` (`nativeSubtitleChoices()`).
public struct BridgeSubtitleChoice: Codable, Identifiable, Equatable, Sendable {
    public let rel: String?
    public let action: String?
    public let lang: String?
    public let label: String
    public let url: String?
    public let shift: Double?

    public var id: String {
        if let rel, !rel.isEmpty { return "rel:\(rel)" }
        if let action, !action.isEmpty { return "act:\(action):\(lang ?? ""):\(label)" }
        return "lbl:\(label)"
    }
}

/// Server-probed audio track choice sent by `web/index.html` (`nativeAudioChoices()`).
public struct BridgeAudioChoice: Codable, Identifiable, Equatable, Sendable {
    public let index: Int
    public let label: String
    public let lang: String?
    public let selected: Bool?

    public var id: Int { index }
}

/// Alternate release / version row sent by `web/index.html` (`otherVersionRows()`).
public struct BridgeVersionChoice: Codable, Identifiable, Equatable, Sendable {
    public let pickKey: String
    public let label: String

    public var id: String { pickKey }
}

/// Season episode row sent by `web/index.html` (`nativeEpisodeChoices()`).
public struct BridgeEpisodeChoice: Codable, Identifiable, Equatable, Sendable {
    public let index: Int
    public let tag: String?
    public let name: String?
    public let still: String?
    public let current: Bool?
    public let watched: Bool?
    public let upcoming: Bool?

    public var id: Int { index }
}

/// Up Next countdown card state pushed by `web/index.html` (`pushNativeUpNext()`).
public struct BridgeUpNextState: Codable, Equatable, Sendable {
    public let title: String
    public let sub: String?
    public let still: String?
    public let seconds: Int?
    public let autoplay: Bool?
}

/// Payloads exchanged between Triboon's `web/index.html` and the iOS/iPadOS native player bridge.
public struct BridgeVodPayload: Codable, Sendable {
    public let title: String?
    public let episodeLabel: String?
    public let source: String?
    public let url: String
    public let backdropUrl: String?
    public let start: Double?
    public let startFraction: Double?
    public let startOffset: Double?
    public let kind: String?
    public let mime: String?
    public let duration: Double?
    public let playbackToken: Int?
    public let hasNext: Bool?
    public let subtitleRel: String?
    public let subtitleUrl: String?
    public let subtitleLabel: String?
    public let subtitleShift: Double?
    public let subtitleSize: String?
    public let subtitleChoices: [BridgeSubtitleChoice]?
    public let audioChoices: [BridgeAudioChoice]?
    public let episodeChoices: [BridgeEpisodeChoice]?
    public let remuxUrl: String?
    public let transcodeUrl: String?
}

public struct BridgeLiveFallback: Codable, Sendable {
    public let url: String
    public let mime: String?
}

public struct BridgeLiveChannelChoice: Codable, Identifiable, Equatable, Sendable {
    public let idx: Int
    public let chid: String?
    public let name: String
    public let group: String?
    public let fav: Bool?
    public let current: Bool?

    public var id: String { (chid?.isEmpty == false ? chid! : String(idx)) }

    public init(idx: Int, chid: String? = nil, name: String, group: String? = nil, fav: Bool? = nil, current: Bool? = nil) {
        self.idx = idx
        self.chid = chid
        self.name = name
        self.group = group
        self.fav = fav
        self.current = current
    }
}

public struct BridgeMusicSessionPayload: Codable, Equatable, Sendable {
    public let playing: Bool
    public let title: String?
    public let artist: String?
    public let album: String?
    public let artwork: String?
    public let duration: Double?
    public let position: Double?
    public let speed: Double?
}

public struct BridgeLivePayload: Codable, Sendable {
    public let title: String?
    public let source: String?
    public let url: String
    public let mime: String?
    public let fallbackUrl: String?
    public let fallbackMime: String?
    public let fallbacks: [BridgeLiveFallback]?
    public let channels: [BridgeLiveChannelChoice]?
    public let guide: Bool?
    public let catchup: Bool?

    public init(
        title: String? = nil,
        source: String? = nil,
        url: String,
        mime: String? = nil,
        fallbackUrl: String? = nil,
        fallbackMime: String? = nil,
        fallbacks: [BridgeLiveFallback]? = nil,
        channels: [BridgeLiveChannelChoice]? = nil,
        guide: Bool? = nil,
        catchup: Bool? = nil
    ) {
        self.title = title
        self.source = source
        self.url = url
        self.mime = mime
        self.fallbackUrl = fallbackUrl
        self.fallbackMime = fallbackMime
        self.fallbacks = fallbacks
        self.channels = channels
        self.guide = guide
        self.catchup = catchup
    }

    public func candidateURLs(baseOrigin: String) -> [URL] {
        var result: [URL] = []
        func add(_ raw: String?) {
            guard let url = TriboonServerURL.sanitizeMediaURL(raw, baseOrigin: baseOrigin, requireSameOrigin: false) else { return }
            if !result.contains(url) { result.append(url) }
        }
        // Prefer Apple HLS entries first if provided in fallbacks
        for fb in fallbacks ?? [] {
            let mime = (fb.mime ?? "").lowercased()
            if mime.contains("mpegurl") || fb.url.lowercased().contains(".m3u8") {
                add(fb.url)
            }
        }
        add(url)
        add(fallbackUrl)
        for fb in fallbacks ?? [] {
            add(fb.url)
        }
        return result
    }
}

public struct BridgeControlMessage: Codable, Sendable {
    public let command: String
    public let payload: String?
}
