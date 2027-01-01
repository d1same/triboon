import SwiftUI
import TriboonCore

struct TVPendingPlayback: Identifiable, Equatable {
    let id = UUID()
    let title: String
    let subtitle: String
    let backdropURL: URL?
    let stage: String
    let isLive: Bool
}

private extension LocalItem {
    var playerEpisode: TMDBEpisode {
        TMDBEpisode(id: idx, episodeNumber: e ?? 1, seasonNumber: s, name: epTitle, overview: overview)
    }
}

struct TVActivePlaybackContext: Equatable {
    let mountId: String?
    let streamToken: String?
    let sessionId: String?
    let mediaType: String // "movie" | "tv" | "live"
    let tmdbId: Int?
    let title: String
    let year: Int?
    let season: Int?
    let episode: Int?
    let show: TMDBTitle?
    var seasonEpisodes: [TMDBEpisode]
    let sourceKind: String?
    let sourceLabel: String?
    let fileName: String?
    let size: Int64?
    let poster: String?
    let pickKey: String?
    var localQueue: LocalEpisodeQueue?

    mutating func setLocalQueue(_ queue: LocalEpisodeQueue) {
        localQueue = queue
        seasonEpisodes = queue.items.filter { $0.s == season }.map(\.playerEpisode)
    }

    var nextEpisode: TMDBEpisode? {
        if let localQueue { return localQueue.next?.playerEpisode }
        guard let epNum = episode else { return nil }
        return seasonEpisodes.first(where: { $0.episodeNumber > epNum })
    }
}

@MainActor
final class TVAppState: ObservableObject {
    private static let serverKey = "triboon.tv.serverOrigin"
    private static let tokenKey = "triboon.tv.token"
    private static let profileKey = "triboon.tv.profileId"
    private static let skipPickerKey = "triboon.tv.skipProfilePicker"
    private static let coverSizeKey = "triboon.tv.coverSize"
    private static let textSizeKey = "triboon.tv.textSize"
    private static let qualityPrefKey = "triboon.tv.qualityRank"
    private static let subtitleLangKey = "triboon.tv.subtitleLang"
    private static let subtitleSizeKey = "triboon.tv.subtitleSize"
    private static let screensaverMinKey = "triboon.tv.screensaverMinutes"
    private static let deviceIdKey = "triboon.tv.deviceId"
    private static let recentSearchesPrefix = "triboon.tv.recentSearches."
    private static let legacyRecentSearchesKey = "triboon.tv.recentSearches"

    private static let epgTTLSeconds: TimeInterval = 20 * 60
    private static let epgMaxCachedChannels = 150

    @Published var serverOrigin: String? { didSet { invalidateAPICache() } }
    @Published var token: String? { didSet { invalidateAPICache() } }
    @Published var user: TriboonUser?
    @Published var activeProfileId: String = "default" { didSet { invalidateAPICache() } }
    @Published var profileProof: String? { didSet { invalidateAPICache() } }
    // Reopening the same profile after Back starts a different PIN challenge.
    private var pinPromptRevision = 0
    @Published var pinPromptProfile: TriboonProfile? {
        didSet { pinPromptRevision &+= 1 }
    }
    @Published var pinError: String?
    @Published var skipProfilePicker: Bool = false
    @Published var coverSize: String = "M"
    @Published var textSize: String = "M"
    @Published var preferredQualityRank: Int = 3
    @Published var recentSearches: [String] = []
    @Published var isSessionReady: Bool = false
    /// Set while the saved server does not open: the HTTP status, or 0 for no answer.
    @Published var connectionStatus: Int?
    /// The server stopped answering while browsing. The page stays; only a small notice shows.
    @Published private(set) var isConnectionLost: Bool = false
    /// The connect form is open over a saved server that does not answer; nothing is forgotten yet.
    @Published var isChangingServer: Bool = false
    @Published var needsProfilePick: Bool = false
    @Published var isLoadingHome = false
    @Published var serverTmdbEnabled = true
    @Published var errorBanner: String?
    @Published var adminUsers: [TriboonUser] = []
    @Published var adminInvites: [TriboonInvite] = []

    private var pickedThisSession = false
    private var profileEpoch = 0
    private var sessionTask: Task<Void, Never>?
    private var homeRefreshTask: Task<Void, Never>?
    private var watchRefreshTask: Task<Void, Never>?
    private var watchReadRevision: UInt = 0
    private var cachedAPI: TriboonAPIClient?

    @Published var continueWatching: [WatchRow] = []
    @Published var watchRowsByKey: [String: WatchRow] = [:]
    @Published var watchlist: [WatchlistItem] = []
    @Published var watchlistKeys: Set<String> = []
    @Published var watchedKeys: Set<String> = []
    @Published var trendingMovies: [TMDBTitle] = []
    @Published var trendingShows: [TMDBTitle] = []
    @Published var nowPlayingMovies: [TMDBTitle] = []
    @Published var onTheAirShows: [TMDBTitle] = []
    @Published var popularMovies: [TMDBTitle] = []
    @Published var popularShows: [TMDBTitle] = []
    @Published var becauseYouWatchedTitle: String?
    @Published var becauseYouWatchedItems: [TMDBTitle] = []
    @Published var recentlyAddedLibId: String?
    @Published var recentlyAddedItems: [LocalItem] = []
    @Published var screensaverMinutes: Int = 5
    @Published var deepLinkTitle: TMDBTitle?
    @Published var kidsMovies: [TMDBTitle] = []
    @Published var kidsShows: [TMDBTitle] = []
    @Published private(set) var kidsHomeItems: [TMDBTitle] = []
    @Published var libraries: [LocalLibrary] = []
    @Published var menuPrefs: MenuPrefs = MenuPrefs()
    @Published private(set) var catalogLanguage = CatalogLanguage(nil)
    /// nil until the profile's saved choice is known. The server applies that saved choice meanwhile.
    @Published private(set) var hideComingSoon: Bool? { didSet { invalidateAPICache() } }
    private var comingSoonRevision = 0
    @Published private(set) var languageMovies: [TMDBTitle]?
    @Published private(set) var languageShows: [TMDBTitle]?
    private var languageTask: Task<Void, Never>?
    private var languageRevision = 0

    // Live TV (lazy full lineup + O(1) indexes + bounded TTL EPG cache)
    @Published var iptvChannels: [IPTVChannel] = []
    @Published var iptvCategories: [(name: String, count: Int)] = []
    @Published var iptvGuideByIdx: [Int: [IPTVProgramme]] = [:]
    @Published var iptvHasAnyChannels: Bool = false
    @Published var isLoadingIPTVChannels: Bool = false

    private var serverProfilePrefs: [String: String] = [:]
    private var pendingPrefPatch: [String: String] = [:]
    private var pendingPrefProfileId: String?
    private var prefsSyncTask: Task<Void, Never>?
    private var inFlightPrefFlushTasks: [String: Task<Void, Never>] = [:]
    private var prefWriteSeqByProfile: [String: Int] = [:]
    private var prefKeyWriteSeq: [String: Int] = [:]
    private var failedPrefSyncProfiles: Set<String> = []
    private let prefWriterId: String = "tvos_\(UUID().uuidString.prefix(12))"
    private var watchWriteSeqByProfile: [String: Int] = [:]
    private let watchWriterId: String = "tvos_w_\(UUID().uuidString.prefix(12))"
    private var iptvLoadTask: Task<Void, Never>?
    private var iptvGuideTask: Task<Void, Never>?

    private var iptvChannelsByCategory: [String: [IPTVChannel]] = [:]
    private var iptvVisibleChannels: [IPTVChannel] = []
    private var iptvHiddenGroups: Set<String> = []
    private var iptvFavoriteChannels: [IPTVChannel] = []
    private var iptvIndexByIdx: [Int: Int] = [:]
    private var iptvIndexById: [String: Int] = [:]
    private var iptvGuideFetchedAt: [Int: Date] = [:]
    private var iptvGuideInFlight: Set<Int> = []
    private var iptvFullLoadedForEpoch: Int = -1
    var activeLiveZapCategory: String = "__all__"

    /// Exact active profile match (never silently falls back to primary Admin profile).
    var activeProfile: TriboonProfile? {
        user?.profiles?.first(where: { $0.id == activeProfileId })
    }

    /// True when the active viewer is restricted (Kids / Family / Teen / R below level 4).
    var isRestrictedProfile: Bool {
        guard let profiles = user?.profiles, !profiles.isEmpty else { return false }
        guard let p = activeProfile else { return true }
        return p.effectiveLevel < 4
    }

    /// Strict per-profile admin permission (matches server `profileCanUseAdmin`).
    var canAccessAdminSettings: Bool {
        guard user?.isAdmin == true else { return false }
        guard let profiles = user?.profiles, !profiles.isEmpty else { return true }
        guard let p = activeProfile else { return false }
        guard p.effectiveLevel >= 4 else { return false }
        guard p.adminAccess == true || p.isPrimary == true else { return false }
        if p.isLocked && (profileProof == nil || profileProof?.isEmpty == true) { return false }
        return true
    }

    /// Only the primary unrestricted profile (or an unlocked admin profile) can add/remove profiles or change device skip-picker.
    var canManageProfiles: Bool {
        guard let profiles = user?.profiles, !profiles.isEmpty else { return true }
        guard let p = activeProfile else { return false }
        guard p.effectiveLevel >= 4 else { return false }
        guard p.isPrimary == true || canAccessAdminSettings else { return false }
        if p.isLocked && (profileProof == nil || profileProof?.isEmpty == true) { return false }
        return true
    }

    /// Allows Menu/Back out of profile picker only when a valid unlocked (or already PIN-verified) profile was picked this session.
    var canDismissProfilePicker: Bool {
        guard pickedThisSession, let p = activeProfile else { return false }
        return !p.isLocked || (profileProof != nil && !(profileProof?.isEmpty ?? true))
    }

    @Published var activePlayback: TriboonPlaybackRequest?
    @Published var activePlaybackContext: TVActivePlaybackContext?
    @Published var isPlayerFullScreen = false {
        didSet {
            // Decided once per opening: a link that arrives during a film must not move the player.
            if isPlayerFullScreen && !oldValue { playerIsOnLinkedTitle = deepLinkTitle != nil }
            if isPlayerFullScreen { waitingLinkedTitle = nil }
        }
    }
    @Published private(set) var playerIsOnLinkedTitle = false
    private var waitingLinkedTitle: TMDBTitle?
    @Published var isLivePiP = false
    @Published var pendingPlayback: TVPendingPlayback?
    @Published var isStartingPlayback = false
    @Published var activeTracks: TracksResponse?
    @Published var selectedAudioIndex: Int = 0
    @Published var onlineSubtitleVariants: [OnlineSubtitleVariant] = []
    @Published var isLoadingOnlineSubtitles = false
    @Published var activeSubtitleId: String = "off"
    @Published var activeSubtitleLabel: String = "Off"
    @Published var activeSubtitleLang: String = "en"
    @Published var subtitleSize: String = "M"
    @Published var subtitleOffsetSeconds: Double = 0
    @Published var isSyncingSubtitles = false
    @Published var activeSkipSegment: SkipSegment?
    private var dismissedSkipKeys: Set<String> = []
    @Published var upNextCountdown: Int?
    @Published var upNextDismissed = false
    @Published var playbackStatusToast: String?
    @Published var serverHasAudiobookSources: Bool = true
    let playback = TriboonPlaybackCoordinator()
    let audioPlayer = TVAudioPlaybackController()

    private var trackProbeTask: Task<Void, Never>?
    private var homeExtrasTask: Task<Void, Never>?
    private var onlineSubListTask: Task<Void, Never>?
    private var subAutoSyncTask: Task<Void, Never>?
    private var upNextTask: Task<Void, Never>?
    private var autoAdvanceTask: Task<Void, Never>?
    private var activityTask: Task<Void, Never>?
    private var presenceTask: Task<Void, Never>?
    private var statusToastTask: Task<Void, Never>?
    private var activeSubtitleVariantId: String?
    private var onlineSubVariantsByLang: [String: [OnlineSubtitleVariant]] = [:]
    private var autoAdvanceAttempts: Int = 0
    private var lastActivitySessionId: String?
    private var lastPlayTickAt: Date?
    private var accumulatedPlayedSeconds: Double = 0
    private var deviceId: String = ""

    var displaySupports4K: Bool {
        let b = UIScreen.main.nativeBounds
        return max(b.width, b.height) >= 3000
    }

    var displayResolutionLabel: String {
        let b = UIScreen.main.nativeBounds
        let w = Int(max(b.width, b.height).rounded())
        let h = Int(min(b.width, b.height).rounded())
        if w >= 3000 || h >= 2000 { return "4K UHD (\(w)×\(h))" }
        if h >= 1000 { return "1080p HD (\(w)×\(h))" }
        return "\(w)×\(h)"
    }

    func enterLivePiP() {
        guard let req = activePlayback, req.isLive else { return }
        isLivePiP = true
        isPlayerFullScreen = false
    }

    func expandLivePiP() {
        guard activePlayback != nil else { return }
        isLivePiP = false
        isPlayerFullScreen = true
    }

    private var playbackStartTask: Task<Void, Never>?
    private var localEpisodeTask: Task<Void, Never>?
    private var lastSavedAt: Date = .distantPast
    private var lastCheckpointPosition: Double = 0

    private func invalidateAPICache() {
        cachedAPI = nil
    }

    var api: TriboonAPIClient? {
        guard let origin = serverOrigin else { return nil }
        if let cachedAPI { return cachedAPI }
        let client = TriboonAPIClient(
            baseOrigin: origin,
            token: token,
            profileProof: profileProof,
            profileId: activeProfileId,
            hideComingSoon: hideComingSoon,
            onReach: { [weak self] answered in
                Task { @MainActor in self?.noteReach(answered) }
            }
        )
        cachedAPI = client
        return client
    }

    init() {
        if let saved = UserDefaults.standard.string(forKey: Self.serverKey),
           let normalized = try? TriboonServerURL.normalizeServer(saved) {
            self.serverOrigin = normalized
        }
        if let kcToken = TriboonKeychain.load(forKey: Self.tokenKey), !kcToken.isEmpty {
            self.token = kcToken
        } else if let legacyToken = UserDefaults.standard.string(forKey: Self.tokenKey), !legacyToken.isEmpty {
            TriboonKeychain.save(legacyToken, forKey: Self.tokenKey)
            UserDefaults.standard.removeObject(forKey: Self.tokenKey)
            self.token = legacyToken
        }
        // Remove legacy shared recent-searches key so adult search history never leaks across profiles.
        UserDefaults.standard.removeObject(forKey: Self.legacyRecentSearchesKey)
        self.activeProfileId = UserDefaults.standard.string(forKey: Self.profileKey) ?? "default"
        self.skipProfilePicker = UserDefaults.standard.bool(forKey: Self.skipPickerKey)
        let savedCover = UserDefaults.standard.string(forKey: Self.coverSizeKey) ?? "M"
        self.coverSize = ["S", "M", "L"].contains(savedCover) ? savedCover : "M"
        let savedText = UserDefaults.standard.string(forKey: Self.textSizeKey) ?? "M"
        self.textSize = ["S", "M", "L"].contains(savedText) ? savedText : "M"
        let savedQ = UserDefaults.standard.integer(forKey: Self.qualityPrefKey)
        self.preferredQualityRank = (savedQ == 3 || savedQ == 4) ? savedQ : 3
        let savedSubLang = UserDefaults.standard.string(forKey: Self.subtitleLangKey) ?? "en"
        self.activeSubtitleLang = savedSubLang.isEmpty ? "en" : savedSubLang
        let savedSubSize = UserDefaults.standard.string(forKey: Self.subtitleSizeKey) ?? "M"
        self.subtitleSize = ["S", "M", "L"].contains(savedSubSize) ? savedSubSize : "M"
        if UserDefaults.standard.object(forKey: Self.screensaverMinKey) != nil {
            let mins = UserDefaults.standard.integer(forKey: Self.screensaverMinKey)
            self.screensaverMinutes = [0, 3, 5, 10].contains(mins) ? mins : 5
        } else {
            self.screensaverMinutes = 5
        }
        if let savedDev = UserDefaults.standard.string(forKey: Self.deviceIdKey), !savedDev.isEmpty {
            self.deviceId = savedDev
        } else {
            let fresh = "tvos-" + UUID().uuidString.lowercased()
            UserDefaults.standard.set(fresh, forKey: Self.deviceIdKey)
            self.deviceId = fresh
        }
        self.recentSearches = []
        audioPlayer.audiobookProgress = { [weak self] key in self?.watchRow(forKey: key) }
        audioPlayer.onSaveAudiobookProgress = { [weak self] row in
            guard let self else { return }
            self.watchRowsByKey[row.key] = row
            self.saveWatchProgress(key: row.key, profileId: self.activeProfileId, pos: row.position,
                                   dur: row.duration, watched: row.watched == true, meta: row.meta, refresh: false)
        }
        wirePlaybackCallbacks()
        if serverOrigin != nil && token != nil {
            isSessionReady = false
            sessionTask = Task { @MainActor [weak self] in
                await self?.restoreSession()
            }
        }
    }

    /// `approved`: the plain http address the person just said yes to.
    func connect(to rawInput: String, approved: String? = nil) async throws {
        let (normalized, info) = try await TriboonAPIClient.findServer(rawInput, approved: approved, saved: serverOrigin)
        try Task.checkCancellation() // Back was pressed while the server was being checked
        if let hasTmdb = info.tmdb { serverTmdbEnabled = hasTmdb }
        let sameServer = serverOrigin == normalized
        // A sign-in belongs to one server and must not be sent to another.
        if !sameServer && token != nil { signOut() }
        UserDefaults.standard.set(normalized, forKey: Self.serverKey)
        serverOrigin = normalized
        errorBanner = nil
        connectionStatus = nil
        isChangingServer = false
        if sameServer && token != nil { startSession() }
    }

    private func startSession() {
        sessionTask?.cancel()
        isSessionReady = user != nil
        sessionTask = Task { @MainActor [weak self] in
            await self?.restoreSession()
        }
    }

    /// The server answers again: carry on where the start stopped. Runs in a task of its own, so
    /// the connection screen going away cannot cancel the first Home load.
    func reopenServer() async {
        guard token != nil else {
            connectionStatus = nil
            return
        }
        startSession()
        await sessionTask?.value
    }

    /// One failed request proves nothing. Two in a row ask the server itself, and only its silence
    /// shows the notice. Same rule as the web app.
    private func noteReach(_ answered: Bool) {
        if answered {
            missedRequests = 0
            if isConnectionLost { connectionIsBack() }
            return
        }
        missedRequests += 1
        guard missedRequests >= 2, reachTask == nil, isSessionReady, connectionStatus == nil else { return }
        reachTask = Task { @MainActor [weak self] in
            while let self, let origin = self.serverOrigin, !Task.isCancelled {
                let status = await TriboonConnection.probe(origin: origin)
                guard !Task.isCancelled else { return }
                guard TriboonConnection.serverIsAway(status) else {
                    self.connectionIsBack()
                    return
                }
                self.isConnectionLost = true
                try? await Task.sleep(nanoseconds: 10_000_000_000)
            }
        }
    }

    private func connectionIsBack() {
        let wasLost = isConnectionLost
        stopWatchingConnection()
        // Rows that are already there stay as they are. A Home that could not load gets another try.
        guard wasLost, isSessionReady, !needsProfilePick, !isLoadingHome,
              trendingMovies.isEmpty, popularMovies.isEmpty, libraries.isEmpty else { return }
        Task { await refreshHome() }
    }

    private func stopWatchingConnection() {
        reachTask?.cancel()
        reachTask = nil
        missedRequests = 0
        isConnectionLost = false
    }

    func beginChangingServer() {
        sessionTask?.cancel()
        isChangingServer = true
    }

    /// True when the server cannot be reached at all; the connection screen then takes over.
    func noteServerAway(_ error: Error) -> Bool {
        guard let status = TriboonConnection.awayStatus(of: error) else { return false }
        connectionStatus = status
        return true
    }

    func completeSignIn(token: String, user: TriboonUser?) async {
        TriboonKeychain.save(token, forKey: Self.tokenKey)
        UserDefaults.standard.removeObject(forKey: Self.tokenKey)
        self.user = user
        self.profileProof = nil
        self.pinPromptProfile = nil
        self.pinError = nil
        self.pickedThisSession = false
        self.isSessionReady = false
        self.needsProfilePick = false
        if let profiles = user?.profiles, profiles.count == 1, let only = profiles.first, !only.isLocked {
            activeProfileId = only.id
            pickedThisSession = true
            UserDefaults.standard.set(only.id, forKey: Self.profileKey)
        }
        self.token = token
        // Launch restoreSession in a TVAppState-owned Task so TVLoginView.onDisappear
        // cancelling its Quick Connect polling task cannot cancel the initial Home load.
        sessionTask?.cancel()
        sessionTask = Task { @MainActor [weak self] in
            await self?.restoreSession()
        }
        await sessionTask?.value
    }

    /// Always stops playback cleanly (committing Live TV dwell and detaching watch save), flushes pending profile preferences under the outgoing profile proof, clears profile proof, and resets profile-scoped state before showing "Who's watching?".
    func openProfilePicker() {
        stopPlayback(saveProgress: true)
        cancelPendingPlayback()
        flushPendingProfilePrefs()
        profileProof = nil
        pinPromptProfile = nil
        pinError = nil
        pickedThisSession = false
        resetProfileScopedState()
        needsProfilePick = true
    }

    func selectProfile(_ id: String) {
        if let profile = user?.profiles?.first(where: { $0.id == id }), profile.isLocked {
            pinError = nil
            pinPromptProfile = profile
            return
        }
        finishSelectProfile(id, newProof: nil)
    }

    func setPreferredQualityRank(_ rank: Int) {
        let clamped = (rank == 4 && (user?.canPlay4K ?? true)) ? 4 : 3
        preferredQualityRank = clamped
        UserDefaults.standard.set(clamped, forKey: Self.qualityPrefKey)
    }

    private func recentSearchesStorageKey(for profileId: String) -> String {
        Self.recentSearchesPrefix + profileId
    }

    private func loadRecentSearchesForActiveProfile() {
        recentSearches = UserDefaults.standard.stringArray(forKey: recentSearchesStorageKey(for: activeProfileId)) ?? []
    }

    func recordSearch(_ raw: String) {
        let q = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard q.count >= 2 else { return }
        var list = recentSearches.filter { $0.caseInsensitiveCompare(q) != .orderedSame }
        list.insert(q, at: 0)
        if list.count > 10 { list = Array(list.prefix(10)) }
        recentSearches = list
        UserDefaults.standard.set(list, forKey: recentSearchesStorageKey(for: activeProfileId))
    }

    func clearRecentSearches() {
        recentSearches = []
        UserDefaults.standard.removeObject(forKey: recentSearchesStorageKey(for: activeProfileId))
    }

    func createProfile(name: String, level: Int, pin: String?, password: String?) async throws {
        guard canManageProfiles, let api else { throw TriboonAPIError.unauthorized }
        _ = try await api.createProfile(name: name, level: level, pin: pin, allowLiveTv: level >= 2, password: password)
        self.user = try await api.fetchMe()
    }

    func deleteProfile(id: String, password: String?) async throws {
        guard canManageProfiles, let api else { throw TriboonAPIError.unauthorized }
        try await api.deleteProfile(profileId: id, password: password)
        let me = try await api.fetchMe()
        self.user = me
        if activeProfileId == id {
            if pendingPrefProfileId == id {
                pendingPrefPatch = [:]
                pendingPrefProfileId = nil
            }
            failedPrefSyncProfiles.remove(id)
            profileProof = nil
            if let first = me.profiles?.first {
                if first.isLocked {
                    openProfilePicker()
                    pinPromptProfile = first
                } else {
                    finishSelectProfile(first.id, newProof: nil)
                }
            } else {
                openProfilePicker()
            }
        }
    }

    func setProfilePin(profileId: String, password: String, pin: String?) async throws {
        guard canManageProfiles, let api else { throw TriboonAPIError.unauthorized }
        let res = try await api.setProfilePin(profileId: profileId, password: password, pin: pin)
        if profileId == activeProfileId, let proof = res.proof, !proof.isEmpty {
            profileProof = proof
        }
        self.user = try await api.fetchMe()
    }

    func pickProfileAvatar(profileId: String, avatar: String?) async throws {
        guard canManageProfiles || profileId == activeProfileId, let api else { throw TriboonAPIError.unauthorized }
        _ = try await api.pickProfileAvatar(profileId: profileId, avatar: avatar)
        self.user = try await api.fetchMe()
    }

    func setScreensaverMinutes(_ minutes: Int) {
        let clamped = [0, 3, 5, 10].contains(minutes) ? minutes : 5
        screensaverMinutes = clamped
        UserDefaults.standard.set(clamped, forKey: Self.screensaverMinKey)
    }

    private var pendingDeepLinkURL: URL?

    func handleDeepLink(_ url: URL) {
        guard url.scheme?.lowercased() == "triboon" else { return }
        let host = (url.host ?? "").lowercased()
        var kind = ""
        var tmdbId = 0
        if host == "title" {
            let parts = url.pathComponents.filter { $0 != "/" }
            if parts.count >= 2, (parts[0] == "movie" || parts[0] == "tv"), let id = Int(parts[1]), id > 0 {
                kind = parts[0]
                tmdbId = id
            }
        } else if host == "play" || host == "open" {
            let comps = URLComponents(url: url, resolvingAgainstBaseURL: false)
            if let key = comps?.queryItems?.first(where: { $0.name == "key" })?.value {
                let segs = key.split(separator: ":")
                if segs.count >= 3, segs[0] == "tmdb", (segs[1] == "movie" || segs[1] == "tv"), let id = Int(segs[2]), id > 0 {
                    kind = String(segs[1])
                    tmdbId = id
                }
            }
        } else if host == "live" {
            let comps = URLComponents(url: url, resolvingAgainstBaseURL: false)
            let rawCh = comps?.queryItems?.first(where: { $0.name == "channel" || $0.name == "q" })?.value?
                .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            guard !rawCh.isEmpty else { return }
            if !isSessionReady || needsProfilePick || api == nil {
                pendingDeepLinkURL = url
                return
            }
            let qLow = String(rawCh.prefix(100)).lowercased()
            Task { @MainActor [weak self] in
                guard let self, self.isSessionReady, !self.needsProfilePick else { return }
                await self.ensureIPTVChannelsLoaded()
                let list = self.iptvChannels
                let hit = list.first(where: { $0.id.lowercased() == qLow })
                    ?? list.first(where: { $0.fav == true && $0.name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == qLow })
                    ?? list.first(where: { $0.fav == true && $0.name.lowercased().contains(qLow) })
                    ?? list.first(where: { $0.name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == qLow })
                    ?? list.first(where: { $0.name.lowercased().contains(qLow) })
                if let hit {
                    await self.playIPTVChannel(hit, zapScopeCategory: hit.fav == true ? "Favorites" : hit.group)
                }
            }
            return
        }
        guard !kind.isEmpty, tmdbId > 0 else { return }
        if !isSessionReady || needsProfilePick || api == nil {
            pendingDeepLinkURL = url
            return
        }
        let targetKind = kind
        let targetId = tmdbId
        Task { @MainActor [weak self] in
            guard let self, let api = self.api, self.isSessionReady, !self.needsProfilePick else { return }
            do {
                let loaded = try await api.fetchTMDBDetail(mediaType: targetKind, tmdbId: targetId)
                self.openLinkedTitle(loaded)
            } catch TriboonAPIError.serverError(let code, _) where code == 401 || code == 403 {
                // Respect parental/maturity or auth restriction instead of opening a stub card.
                return
            } catch TriboonAPIError.unauthorized {
                return
            } catch {
                self.openLinkedTitle(TMDBTitle(id: targetId, mediaType: targetKind, title: targetKind == "movie" ? "Title" : nil, name: targetKind == "tv" ? "Series" : nil))
            }
        }
    }

    /// The page of a linked title cannot open while the player is closing or up, so the film stops first
    /// and the page opens once the player is gone.
    private func openLinkedTitle(_ title: TMDBTitle) {
        guard isPlayerFullScreen else {
            cancelPendingPlayback()
            deepLinkTitle = title
            return
        }
        waitingLinkedTitle = title
        stopPlayback()
    }

    func playerDidClose() {
        guard !isPlayerFullScreen, let title = waitingLinkedTitle else { return }
        waitingLinkedTitle = nil
        deepLinkTitle = title
    }

    func replayPendingDeepLink() {
        guard let url = pendingDeepLinkURL, isSessionReady, !needsProfilePick else { return }
        pendingDeepLinkURL = nil
        handleDeepLink(url)
    }

    func loadAdminUsersAndInvites() async {
        guard canAccessAdminSettings, let api else {
            adminUsers = []
            adminInvites = []
            return
        }
        let epoch = profileEpoch
        async let uTask = try? api.fetchUsers()
        async let iTask = try? api.fetchInvites()
        let (usersList, invitesList) = await (uTask, iTask)
        guard epoch == profileEpoch, canAccessAdminSettings else { return }
        if let usersList { adminUsers = usersList }
        if let invitesList { adminInvites = invitesList.filter(\.isUnused) }
    }

    func createAdminInvite(maxResolutionRank: Int = 4) async -> TriboonInvite? {
        guard canAccessAdminSettings, let api else { return nil }
        do {
            let inv = try await api.createInvite(maxResolutionRank: maxResolutionRank, allowTranscode: true)
            await loadAdminUsersAndInvites()
            return inv
        } catch {
            showError(for: error)
            return nil
        }
    }

    func deleteAdminUser(_ uid: String) async {
        guard canAccessAdminSettings, let api else { return }
        do {
            try await api.deleteUser(userId: uid)
            await loadAdminUsersAndInvites()
        } catch {
            showError(for: error)
        }
    }

    func cancelPendingPlayback() {
        playbackStartTask?.cancel()
        playbackStartTask = nil
        liveZapTask?.cancel()
        liveZapTask = nil
        pendingPlayback = nil
        isStartingPlayback = false
    }

    private func resetProfileScopedState() {
        profileEpoch &+= 1
        homeRefreshTask?.cancel()
        homeRefreshTask = nil
        homeExtrasTask?.cancel()
        homeExtrasTask = nil
        audioPlayer.stop(saveProgress: false)
        TriboonTopShelfStore.clear()
        becauseYouWatchedTitle = nil
        becauseYouWatchedItems = []
        recentlyAddedLibId = nil
        recentlyAddedItems = []
        deepLinkTitle = nil
        waitingLinkedTitle = nil
        watchRefreshTask?.cancel()
        watchRefreshTask = nil
        flushPendingProfilePrefs()
        iptvLoadTask?.cancel()
        iptvLoadTask = nil
        iptvGuideTask?.cancel()
        iptvGuideTask = nil
        liveZapTask?.cancel()
        liveZapTask = nil
        liveZapToastTask?.cancel()
        liveZapToastTask = nil
        liveZapToast = nil
        activeLiveChannelIdx = nil
        recentLiveChannels = []
        recentLiveChannelIdxs = []
        liveReminders = []

        continueWatching = []
        watchRowsByKey = [:]
        watchlist = []
        watchlistKeys = []
        watchedKeys = []
        trendingMovies = []
        trendingShows = []
        nowPlayingMovies = []
        onTheAirShows = []
        popularMovies = []
        popularShows = []
        kidsMovies = []
        kidsShows = []
        kidsHomeItems = []
        libraries = []
        menuPrefs = MenuPrefs()
        loadCatalogLanguage(CatalogLanguage(nil))
        comingSoonRevision &+= 1
        hideComingSoon = nil
        serverProfilePrefs = [:]
        iptvChannels = []
        iptvVisibleChannels = []
        iptvHiddenGroups = []
        iptvCategories = []
        iptvChannelsByCategory = [:]
        iptvFavoriteChannels = []
        iptvIndexByIdx = [:]
        iptvIndexById = [:]
        activeLiveZapCategory = "__all__"
        iptvGuideByIdx = [:]
        iptvGuideFetchedAt = [:]
        iptvGuideInFlight = []
        iptvHasAnyChannels = false
        iptvFullLoadedForEpoch = -1
        isLoadingIPTVChannels = false
        adminUsers = []
        adminInvites = []
        recentSearches = []
    }

    private func finishSelectProfile(_ id: String, newProof: String? = nil) {
        // Stop outgoing playback (committing Live TV dwell / detaching watch save) and flush ALL outgoing
        // profile preferences while the outgoing profile's proof is still active (7th Audit §14).
        stopPlayback(saveProgress: true)
        cancelPendingPlayback()
        flushPendingProfilePrefs()
        resetProfileScopedState()
        profileProof = newProof
        activeProfileId = id
        pickedThisSession = true
        needsProfilePick = false
        pinPromptProfile = nil
        pinError = nil
        UserDefaults.standard.set(id, forKey: Self.profileKey)
        loadRecentSearchesForActiveProfile()
        replayPendingDeepLink()
        homeRefreshTask = Task { @MainActor [weak self] in
            await self?.refreshHome()
        }
    }

    func cancelProfilePin() {
        pinPromptProfile = nil
        pinError = nil
    }

    func submitProfilePin(_ pin: String) async -> Bool {
        guard let api, let locked = pinPromptProfile else { return false }
        let revision = pinPromptRevision
        pinError = nil
        do {
            let res = try await api.verifyProfilePin(profileId: locked.id, pin: pin)
            guard !Task.isCancelled, pinPromptRevision == revision else { return false }
            if res.ok {
                finishSelectProfile(locked.id, newProof: res.proof)
                return true
            }
            pinError = "Incorrect PIN. Try again."
            return false
        } catch {
            guard !Task.isCancelled, pinPromptRevision == revision else { return false }
            pinError = TriboonServerURL.redactURLs(in: error.localizedDescription)
            return false
        }
    }

    private func rebuildKidsHomeItems() {
        var out: [TMDBTitle] = []
        out.reserveCapacity(20)
        var seen = Set<Int>()
        let maxCount = max(kidsMovies.count, kidsShows.count)
        for i in 0..<maxCount {
            if i < kidsMovies.count, seen.insert(kidsMovies[i].id).inserted {
                out.append(kidsMovies[i])
            }
            if i < kidsShows.count, seen.insert(kidsShows[i].id).inserted {
                out.append(kidsShows[i])
            }
            if out.count >= 20 { break }
        }
        kidsHomeItems = out
    }

    private func localMenuPrefsKey() -> String {
        "triboon.tv.menu.\(activeProfileId)"
    }

    func setCatalogLanguage(_ language: CatalogLanguage) {
        guard language != catalogLanguage else { return }
        languageRevision &+= 1
        queueProfilePrefSync(key: "catalogLanguage", value: language.code)
        loadCatalogLanguage(language)
    }

    func setHideComingSoon(_ hide: Bool) {
        guard hide != (hideComingSoon ?? false) else { return }
        comingSoonRevision &+= 1
        hideComingSoon = hide
        queueProfilePrefSync(key: "hideComingSoon", value: hide ? "1" : "0")
        becauseYouWatchedItems = []
        // Home keeps its rows between visits. Discover, Calendar and the grids load when opened.
        Task { await refreshHome() }
    }

    // Keep the global trending / popular lists for Movies, Shows and Kids.
    // A language missing from their first page still gets full Popular shelves.
    private func loadCatalogLanguage(_ language: CatalogLanguage) {
        languageTask?.cancel()
        languageTask = nil
        // Keep the current shelves visible during a same-language refresh.
        if language != catalogLanguage || !serverTmdbEnabled {
            catalogLanguage = language
            languageMovies = nil
            languageShows = nil
        }
        guard !language.isAll, serverTmdbEnabled, let api else { return }
        let epoch = profileEpoch
        let suffix = language.discoverSuffix()
        languageTask = Task { @MainActor [weak self] in
            async let movies = try? api.fetchTMDB("discover/movie?sort_by=popularity.desc&include_adult=false\(suffix)")
            async let shows = try? api.fetchTMDB("discover/tv?sort_by=popularity.desc&include_adult=false\(suffix)")
            let (m, t) = await (movies, shows)
            guard let self, !Task.isCancelled, self.profileEpoch == epoch, self.catalogLanguage == language else { return }
            self.languageMovies = language.matching(m?.results ?? self.popularMovies).map { $0.withMediaType("movie") }
            self.languageShows = language.matching(t?.results ?? self.popularShows).map { $0.withMediaType("tv") }
        }
    }

    var allOrderedMenuKeys: [String] {
        let localOnly = !serverTmdbEnabled && !libraries.isEmpty
        let tmdbOnlyKeys: Set<String> = ["discover", "calendar", "movies", "tv", "kids"]
        return menuPrefs.resolvedOrder(libraryIds: libraries.map(\.id), audiobooksAllowed: user?.audiobooksAllowed)
            .filter { key in
                if localOnly && tmdbOnlyKeys.contains(key) { return false }
                if key == "livetv" { return iptvHasAnyChannels || !iptvChannels.isEmpty }
                return true
            }
    }

    var visibleMenuKeys: [String] {
        allOrderedMenuKeys.filter { !isMenuHidden($0) }
    }

    func isMenuHidden(_ key: String) -> Bool {
        if key == "home" { return false }
        return menuPrefs.hidden.contains(key)
    }

    var isKidsVisible: Bool {
        !isMenuHidden("kids")
    }

    func setKidsVisible(_ visible: Bool) {
        var next = menuPrefs
        if visible {
            next.hidden.removeAll { $0 == "kids" }
        } else if !next.hidden.contains("kids") {
            next.hidden.append("kids")
        }
        applyAndSyncMenuPrefs(next)
    }

    func toggleMenuHidden(_ key: String) {
        guard key != "home" else { return }
        var next = menuPrefs
        if next.hidden.contains(key) {
            next.hidden.removeAll { $0 == key }
        } else {
            next.hidden.append(key)
        }
        applyAndSyncMenuPrefs(next)
    }

    func moveMenuItem(_ key: String, delta: Int) {
        let visibleList = allOrderedMenuKeys
        guard let visIdx = visibleList.firstIndex(of: key) else { return }
        let visTarget = visIdx + delta
        guard visTarget >= 0 && visTarget < visibleList.count else { return }
        let neighborKey = visibleList[visTarget]

        var full = menuPrefs.order
        for k in menuPrefs.resolvedOrder(libraryIds: libraries.map(\.id)) where !full.contains(k) {
            full.append(k)
        }
        if let a = full.firstIndex(of: key), let b = full.firstIndex(of: neighborKey) {
            full.swapAt(a, b)
        }
        var next = menuPrefs
        next.order = full
        applyAndSyncMenuPrefs(next)
    }

    func resetMenuPrefs() {
        let fresh = MenuPrefs(
            order: MenuPrefs.defaultOrder + libraries.map { "lib:\($0.id)" },
            hidden: [],
            known: MenuPrefs.defaultOrder
        )
        applyAndSyncMenuPrefs(fresh)
    }

    private func applyAndSyncMenuPrefs(_ next: MenuPrefs) {
        menuPrefs = next
        if let data = try? JSONEncoder().encode(next),
           let json = String(data: data, encoding: .utf8) {
            UserDefaults.standard.set(json, forKey: localMenuPrefsKey())
            queueProfilePrefSync(key: "menu", value: json, debounceNs: 450_000_000)
        }
    }

    private func loadLocalMenuPrefsFallback() {
        if let raw = UserDefaults.standard.string(forKey: localMenuPrefsKey()),
           let data = raw.data(using: .utf8),
           let decoded = try? JSONDecoder().decode(MenuPrefs.self, from: data) {
            menuPrefs = decoded
        } else {
            menuPrefs = MenuPrefs()
        }
    }

    func setSkipProfilePicker(_ skip: Bool) {
        guard canManageProfiles else { return }
        skipProfilePicker = skip
        UserDefaults.standard.set(skip, forKey: Self.skipPickerKey)
    }

    /// Exact 1080p-grid poster widths matching Android TV / Plex / Jellyfin counts
    /// across the 1836pt content canvas (Small = 7 across, Medium = 6 across, Large = 5 across).
    var posterWidth: CGFloat {
        switch coverSize {
        case "S": return 224
        case "L": return 320
        default: return 262
        }
    }

    /// Exact 16:9 Continue Watching landscape thumb widths (Small = 5, Medium = 4, Large = 3).
    var landscapeCardWidth: CGFloat {
        switch coverSize {
        case "S": return 326
        case "L": return 540
        default: return 406
        }
    }

    var dynamicTypeSize: DynamicTypeSize {
        switch textSize {
        case "S": return .medium
        case "L": return .xLarge
        default: return .large
        }
    }

    func setCoverSize(_ size: String) {
        let v = ["S", "M", "L"].contains(size) ? size : "M"
        coverSize = v
        UserDefaults.standard.set(v, forKey: Self.coverSizeKey)
    }

    func setTextSize(_ size: String) {
        let v = ["S", "M", "L"].contains(size) ? size : "M"
        textSize = v
        UserDefaults.standard.set(v, forKey: Self.textSizeKey)
    }

    func signOut() {
        sessionTask?.cancel()
        sessionTask = nil
        stopWatchingConnection()
        errorBannerTask?.cancel()
        errorBannerTask = nil
        errorBanner = nil
        presenceTask?.cancel()
        presenceTask = nil
        cancelPendingPlayback()
        stopPlayback(saveProgress: false)
        flushPendingProfilePrefs()
        if let api, !deviceId.isEmpty {
            let devId = deviceId
            let prof = activeProfile?.name ?? activeProfileId
            Task { await api.reportPresence(deviceId: devId, deviceName: "Apple TV", profile: prof, state: "offline", isTv: true, stop: true) }
        }
        audioPlayer.stop(saveProgress: false)
        TriboonTopShelfStore.clear()
        // Clear per-profile recent search history for known profiles on sign-out.
        for p in user?.profiles ?? [] {
            UserDefaults.standard.removeObject(forKey: recentSearchesStorageKey(for: p.id))
        }
        UserDefaults.standard.removeObject(forKey: recentSearchesStorageKey(for: activeProfileId))
        UserDefaults.standard.removeObject(forKey: Self.profileKey)
        UserDefaults.standard.removeObject(forKey: Self.skipPickerKey)
        TriboonKeychain.delete(forKey: Self.tokenKey)
        UserDefaults.standard.removeObject(forKey: Self.tokenKey)
        URLCache.shared.removeAllCachedResponses()
        TVImageCache.shared.clearAll()

        resetProfileScopedState()
        token = nil
        profileProof = nil
        pinPromptProfile = nil
        pinError = nil
        user = nil
        activeProfileId = "default"
        skipProfilePicker = false
        pickedThisSession = false
        needsProfilePick = false
        isSessionReady = false
        connectionStatus = nil
    }

    func changeServer() {
        signOut()
        UserDefaults.standard.removeObject(forKey: Self.serverKey)
        serverOrigin = nil
        isChangingServer = false
    }

    func restoreSession() async {
        guard let api else { return }
        do {
            let me = try await api.fetchMe()
            if Task.isCancelled { return }
            self.user = me
            connectionStatus = nil
            if let profiles = me.profiles, !profiles.isEmpty {
                let matched = profiles.first(where: { $0.id == activeProfileId })
                let resolved = matched ?? profiles[0]
                if matched == nil && !resolved.isLocked {
                    activeProfileId = resolved.id
                    UserDefaults.standard.set(activeProfileId, forKey: Self.profileKey)
                }
                let needsPin = resolved.isLocked && (profileProof == nil || profileProof?.isEmpty == true)
                let mustPick = needsPin || (profiles.count > 1 && !pickedThisSession && !skipProfilePicker)
                if mustPick {
                    if matched == nil {
                        activeProfileId = ""
                    }
                    needsProfilePick = true
                    isSessionReady = true
                    if profiles.count == 1 && needsPin {
                        pinPromptProfile = resolved
                    }
                    return
                }
                pickedThisSession = true
                activeProfileId = resolved.id
            } else {
                pickedThisSession = true
            }
            loadRecentSearchesForActiveProfile()
            needsProfilePick = false
            isSessionReady = true
            replayPendingDeepLink()
            startPresenceLoop()
            await refreshHome()
        } catch TriboonAPIError.unauthorized {
            signOut()
        } catch {
            if Task.isCancelled { return }
            // The server is off, not the sign-in: keep it and keep trying. The PIN gate still comes after.
            if user == nil && noteServerAway(error) { return }
            // It answered, so the connection screen has nothing left to wait for.
            connectionStatus = nil
            // Fail closed on startup error if user/profiles are unknown: keep user on picker/retry rather than bypassing PIN.
            showError(for: error)
            if user == nil {
                needsProfilePick = true
            }
            isSessionReady = true
        }
    }

    func refreshHome() async {
        guard let api else { return }
        let epoch = profileEpoch
        // A local change can finish syncing before an older preference read returns.
        languageRevision &+= 1
        let requestedLanguageRevision = languageRevision
        let requestedComingSoonRevision = comingSoonRevision
        isLoadingHome = true
        defer {
            if epoch == profileEpoch {
                isLoadingHome = false
            }
        }

        loadLocalMenuPrefsFallback()

        let pid = activeProfileId
        if let pendingFlush = inFlightPrefFlushTasks[pid] {
            await pendingFlush.value
            guard epoch == profileEpoch, !Task.isCancelled else { return }
        }

        // A debounced write may leave pendingPrefPatch and finish while the GET
        // still carries the old language. Preserve the selection in that case.
        let languagePendingAtRead = pendingPrefProfileId == pid && pendingPrefPatch["catalogLanguage"] != nil
        let comingSoonPendingAtRead = pendingPrefProfileId == pid && pendingPrefPatch["hideComingSoon"] != nil
        async let serverInfoTask = try? api.verifyServer()
        // Home also awaits the catalog. Its watch snapshot may predate a player exit.
        let watchRevision = watchReadRevision
        async let watchTask = try? api.fetchWatchRows(profileId: pid)
        async let watchlistTask = try? api.fetchWatchlist()
        async let prefsTask = try? api.fetchProfilePrefs(profileId: pid)
        async let tMoviesTask = try? api.fetchTMDB("trending/movie/day")
        async let tShowsTask = try? api.fetchTMDB("trending/tv/day")
        async let npMoviesTask = try? api.fetchTMDB("movie/now_playing")
        async let oaShowsTask = try? api.fetchTMDB("tv/on_the_air")
        async let pMoviesTask = try? api.fetchTMDB("movie/popular")
        async let pShowsTask = try? api.fetchTMDB("tv/popular")
        async let kidsMoviesTask = try? api.fetchTMDB("discover/movie?sort_by=popularity.desc&vote_count.gte=80&with_genres=16%7C10751&certification_country=US&certification.lte=PG")
        async let kidsShowsTask = try? api.fetchTMDB("discover/tv?sort_by=popularity.desc&vote_count.gte=30&with_genres=10762")
        async let libsTask = try? api.fetchLibraries()
        // Lightweight 1-channel probe at startup (<500B); full 9k+ channel list lazy-loads on Live TV / Search open.
        async let iptvProbeTask = try? api.fetchIPTVChannels(limit: 1)

        let (srvInfo, rows, wl, srvPrefs, tMovies, tShows, npMovies, oaShows, pMovies, pShows, kMovies, kShows, libs, iptvProbe) = await (
            serverInfoTask, watchTask, watchlistTask, prefsTask, tMoviesTask, tShowsTask,
            npMoviesTask, oaShowsTask, pMoviesTask, pShowsTask, kidsMoviesTask, kidsShowsTask, libsTask, iptvProbeTask
        )

        // Coming soon changed while these rows loaded: the refresh it started brings the right ones.
        guard epoch == profileEpoch, requestedComingSoonRevision == comingSoonRevision, !Task.isCancelled else { return }

        if let srvInfo {
            if let hasTmdb = srvInfo.tmdb {
                serverTmdbEnabled = hasTmdb
            }
            if let hasAbSources = srvInfo.audiobookSources {
                serverHasAudiobookSources = hasAbSources
            }
        }

        if let rows, watchRevision == watchReadRevision {
            applyWatchRows(rows)
        }
        if let wl {
            watchlist = wl
            watchlistKeys = Set(wl.map(\.key))
        }
        var comingSoonRowsAreOld = false
        if let srvPrefs {
            let unsavedKeys: Set<String> = (pendingPrefProfileId == pid) ? Set(pendingPrefPatch.keys) : []
            var mergedPrefs = srvPrefs
            for k in unsavedKeys {
                if let localVal = pendingPrefPatch[k] {
                    mergedPrefs[k] = localVal
                }
            }
            if requestedLanguageRevision == languageRevision, !languagePendingAtRead, !unsavedKeys.contains("catalogLanguage") {
                loadCatalogLanguage(CatalogLanguage(srvPrefs["catalogLanguage"]))
            } else {
                mergedPrefs["catalogLanguage"] = catalogLanguage.code
            }
            if !comingSoonPendingAtRead, !unsavedKeys.contains("hideComingSoon") {
                let hide = srvPrefs["hideComingSoon"] == "1"
                if hide != hideComingSoon {
                    // Changed on another device: the rows below were asked for with the old choice.
                    comingSoonRowsAreOld = hideComingSoon != nil
                    hideComingSoon = hide
                }
            } else if let hideComingSoon {
                mergedPrefs["hideComingSoon"] = hideComingSoon ? "1" : "0"
            }
            serverProfilePrefs = mergedPrefs
            if !unsavedKeys.contains("menu"),
               let menuRaw = srvPrefs["menu"],
               let data = menuRaw.data(using: .utf8),
               let decoded = try? JSONDecoder().decode(MenuPrefs.self, from: data) {
                menuPrefs = decoded
                UserDefaults.standard.set(menuRaw, forKey: localMenuPrefsKey())
            }
            if !unsavedKeys.contains("liveRecent"),
               let recentRaw = srvPrefs["liveRecent"],
               let data = recentRaw.data(using: .utf8),
               let arr = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] {
                let parsed: [RecentLiveChannel] = arr.compactMap { item in
                    let idx = (item["idx"] as? Int) ?? ((item["idx"] as? String).flatMap(Int.init)) ?? -1
                    let chid = (item["chid"] as? String) ?? ""
                    guard idx >= 0 || !chid.isEmpty else { return nil }
                    let name = (item["name"] as? String) ?? "Live TV"
                    let group = (item["group"] as? String) ?? ""
                    return RecentLiveChannel(idx: idx, chid: chid, name: name, group: group)
                }
                // Apply explicit empty arrays too so clearing recents on another device clears tvOS (6th Audit #14).
                recentLiveChannels = Array(parsed.prefix(5))
                recentLiveChannelIdxs = recentLiveChannels.map(\.idx).filter { $0 >= 0 }
                persistLocalRecentLiveEntries(recentLiveChannels)
            }
            if !unsavedKeys.contains("playerAspect"),
               let asp = srvPrefs["playerAspect"], ["fit", "fill", "16:9", "4:3"].contains(asp) {
                playerAspectMode = asp
                UserDefaults.standard.set(asp, forKey: Self.playerAspectKey)
            }
            if !unsavedKeys.contains("liveReminders"),
               let remRaw = srvPrefs["liveReminders"],
               let data = remRaw.data(using: .utf8),
               let arr = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] {
                let nowMs = Date().timeIntervalSince1970 * 1000
                liveReminders = arr.compactMap { item -> LiveShowReminder? in
                    guard let title = item["title"] as? String,
                          let start = (item["start"] as? Double) ?? (item["start"] as? Int).map(Double.init),
                          start > nowMs - 120_000 else { return nil }
                    let idx = (item["idx"] as? Int) ?? ((item["idx"] as? String).flatMap(Int.init)) ?? -1
                    let chid = (item["chid"] as? String) ?? ""
                    let name = (item["name"] as? String) ?? "Live TV"
                    let stop = (item["stop"] as? Double) ?? (start + 3_600_000)
                    return LiveShowReminder(idx: idx, chid: chid, channelName: name, title: title, start: start, stop: stop)
                }
            }
        }
        if comingSoonRowsAreOld {
            becauseYouWatchedItems = []
            await refreshHome()
            return
        }
        if let tMovies { trendingMovies = tMovies.results }
        if let tShows { trendingShows = tShows.results }
        if let npMovies { nowPlayingMovies = npMovies.results.filter { $0.posterPath != nil }.map { $0.withMediaType("movie") } }
        if let oaShows { onTheAirShows = oaShows.results.filter { $0.posterPath != nil }.map { $0.withMediaType("tv") } }
        if let pMovies { popularMovies = pMovies.results }
        if let pShows { popularShows = pShows.results }
        if let kMovies { kidsMovies = kMovies.results.filter { $0.posterPath != nil }.map { $0.withMediaType("movie") } }
        if let kShows { kidsShows = kShows.results.filter { $0.posterPath != nil }.map { $0.withMediaType("tv") } }
        rebuildKidsHomeItems()
        if let libs { libraries = libs }
        if let iptvProbe {
            iptvHasAnyChannels = !iptvProbe.isEmpty
            if iptvProbe.isEmpty {
                iptvChannels = []
                iptvCategories = []
                iptvChannelsByCategory = [:]
                iptvFavoriteChannels = []
                iptvIndexByIdx = [:]
                iptvIndexById = [:]
            }
        }
        syncTopShelfItems()
        loadHomePersonalRowsInBackground(epoch: epoch)
    }

    private func loadHomePersonalRowsInBackground(epoch: Int) {
        guard let api else { return }
        homeExtrasTask?.cancel()
        let seedCW = continueWatching.first(where: { ($0.meta?.tmdbId ?? 0) > 0 })
        let seedWL = watchlist.first(where: { $0.toTMDBTitle() != nil })?.toTMDBTitle()
        let firstLib = libraries.first(where: { $0.kind == "movie" || $0.kind == "tv" }) ?? libraries.first
        homeExtrasTask = Task { @MainActor [weak self] in
            guard let self else { return }
            if let cw = seedCW, let tid = cw.meta?.tmdbId, let titleName = cw.meta?.title, !titleName.isEmpty {
                let kind = cw.meta?.type == "tv" ? "tv" : "movie"
                if let page = try? await api.fetchTMDB("\(kind)/\(tid)/recommendations"),
                   !Task.isCancelled, self.profileEpoch == epoch {
                    let recs = page.results.filter { $0.posterPath != nil }
                    if !recs.isEmpty {
                        self.becauseYouWatchedTitle = titleName
                        self.becauseYouWatchedItems = Array(recs.prefix(16))
                    }
                }
            } else if let wl = seedWL {
                let kind = wl.isTV ? "tv" : "movie"
                if let page = try? await api.fetchTMDB("\(kind)/\(wl.id)/recommendations"),
                   !Task.isCancelled, self.profileEpoch == epoch {
                    let recs = page.results.filter { $0.posterPath != nil }
                    if !recs.isEmpty {
                        self.becauseYouWatchedTitle = wl.displayTitle
                        self.becauseYouWatchedItems = Array(recs.prefix(16))
                    }
                }
            }
            if let lib = firstLib,
               let res = try? await api.fetchLibraryItems(libId: lib.id, offset: 0, limit: 18),
               !Task.isCancelled, self.profileEpoch == epoch {
                self.recentlyAddedLibId = lib.id
                self.recentlyAddedItems = res.items
            }
        }
    }

    private func syncTopShelfItems() {
        // Privacy guard: do not leak restricted or locked profiles' viewing history to the Apple TV Home Screen.
        guard !isRestrictedProfile, !(activeProfile?.isLocked == true) else {
            TriboonTopShelfStore.clear()
            return
        }
        var records: [TopShelfItemRecord] = []
        var seen = Set<String>()
        for row in continueWatching.prefix(6) {
            guard let tid = row.meta?.tmdbId, tid > 0 else { continue }
            let kind = row.meta?.type == "tv" ? "tv" : "movie"
            let key = "\(kind):\(tid)"
            guard seen.insert(key).inserted else { continue }
            let imgPath = row.meta?.backdrop ?? row.meta?.poster ?? ""
            guard imgPath.hasPrefix("/") else { continue }
            records.append(TopShelfItemRecord(
                id: key,
                tmdbId: tid,
                mediaType: kind,
                title: row.meta?.title ?? "Continue Watching",
                subtitle: row.meta?.episodeTitle ?? "Continue Watching",
                imageURL: "https://image.tmdb.org/t/p/w1280\(imgPath)",
                section: "Continue Watching"
            ))
        }
        for item in (trendingMovies.prefix(6) + trendingShows.prefix(4)) {
            let kind = item.isTV ? "tv" : "movie"
            let key = "\(kind):\(item.id)"
            guard seen.insert(key).inserted, let img = item.backdropPath ?? item.posterPath, img.hasPrefix("/") else { continue }
            records.append(TopShelfItemRecord(
                id: key,
                tmdbId: item.id,
                mediaType: kind,
                title: item.displayTitle,
                subtitle: item.year.map(String.init) ?? "Trending",
                imageURL: "https://image.tmdb.org/t/p/w1280\(img)",
                section: "Trending on Triboon"
            ))
            if records.count >= 14 { break }
        }
        TriboonTopShelfStore.save(records)
    }

    /// Lightweight single-endpoint refresh used after stopping/finishing playback (avoids re-fetching TMDB + 9k IPTV channels).
    func refreshWatchRows() async {
        guard let api else { return }
        let epoch = profileEpoch
        watchReadRevision &+= 1
        let revision = watchReadRevision
        if let rows = try? await api.fetchWatchRows(profileId: activeProfileId) {
            guard epoch == profileEpoch, revision == watchReadRevision, !Task.isCancelled else { return }
            watchReadRevision &+= 1
            applyWatchRows(rows)
        }
    }

    private func applyWatchRows(_ rows: [WatchRow]) {
        var map: [String: WatchRow] = [:]
        map.reserveCapacity(rows.count)
        for row in rows {
            map[row.key] = row
        }
        watchRowsByKey = map
        continueWatching = rows
            .filter(\.isResumable)
            .sorted { ($0.updatedAt ?? 0) > ($1.updatedAt ?? 0) }
        watchedKeys = Set(rows.filter { $0.watched == true }.map(\.key))
    }

    func watchRow(forKey key: String) -> WatchRow? {
        watchRowsByKey[key]
    }

    func episodeWatchKey(showId: Int, season: Int, episode: Int) -> String {
        "tmdb:tv:\(showId):s\(season)e\(episode)"
    }

    func isEpisodeWatched(showId: Int, season: Int, episode: Int) -> Bool {
        watchedKeys.contains(episodeWatchKey(showId: showId, season: season, episode: episode))
    }

    /// Finds the active resumable episode for a show across all seasons (most recently updated), if any.
    func resumableEpisodeRow(forShowId showId: Int) -> WatchRow? {
        let prefix = "tmdb:tv:\(showId):s"
        return continueWatching.first(where: { $0.key.hasPrefix(prefix) && $0.isResumable })
    }

    /// Lazy-loads the full IPTV channel list on demand (Live TV tab / Search) once per profile session.
    func ensureIPTVChannelsLoaded(force: Bool = false) async {
        guard let api else { return }
        if !force && iptvFullLoadedForEpoch == profileEpoch && !iptvChannels.isEmpty { return }
        if let existing = iptvLoadTask {
            await existing.value
            return
        }
        let epoch = profileEpoch
        isLoadingIPTVChannels = true
        let task = Task { @MainActor [weak self] in
            guard let self else { return }
            defer {
                if self.profileEpoch == epoch {
                    self.isLoadingIPTVChannels = false
                    self.iptvLoadTask = nil
                }
            }
            if let resp = try? await api.fetchIPTVChannelsWithMeta() {
                guard self.profileEpoch == epoch, !Task.isCancelled else { return }
                self.iptvChannels = resp.channels
                self.iptvHiddenGroups = Set((resp.hiddenGroups ?? []).map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() })
                self.iptvHasAnyChannels = !resp.channels.isEmpty
                self.iptvFullLoadedForEpoch = epoch
                self.iptvGuideByIdx = [:]
                self.iptvGuideFetchedAt = [:]
                self.iptvGuideInFlight = []
                self.rebuildIPTVCategories()
            }
        }
        iptvLoadTask = task
        await task.value
    }

    func rebuildIPTVCategories() {
        var order: [String] = []
        var grouped: [String: [IPTVChannel]] = [:]
        var visible: [IPTVChannel] = []
        var favs: [IPTVChannel] = []
        var indexByIdx: [Int: Int] = [:]
        var indexById: [String: Int] = [:]
        indexByIdx.reserveCapacity(iptvChannels.count)
        indexById.reserveCapacity(iptvChannels.count)

        for (arrayIdx, ch) in iptvChannels.enumerated() {
            indexByIdx[ch.idx] = arrayIdx
            if !ch.id.isEmpty { indexById[ch.id] = arrayIdx }
            let groupName = (ch.group?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 } ?? "Other"
            let isHiddenGroup = !iptvHiddenGroups.isEmpty && iptvHiddenGroups.contains(groupName.lowercased())
            if ch.fav == true { favs.append(ch) }
            if isHiddenGroup { continue }
            visible.append(ch)
            if grouped[groupName] == nil {
                order.append(groupName)
            }
            grouped[groupName, default: []].append(ch)
        }
        iptvIndexByIdx = indexByIdx
        iptvIndexById = indexById
        iptvVisibleChannels = visible
        iptvFavoriteChannels = favs
        iptvChannelsByCategory = grouped
        iptvCategories = order.map { ($0, grouped[$0]?.count ?? 0) }
    }

    func channel(forIdx idx: Int?) -> IPTVChannel? {
        guard let idx, let pos = iptvIndexByIdx[idx], pos < iptvChannels.count else { return nil }
        return iptvChannels[pos]
    }

    func channel(forId id: String?) -> IPTVChannel? {
        guard let id, !id.isEmpty, let pos = iptvIndexById[id], pos < iptvChannels.count else { return nil }
        return iptvChannels[pos]
    }

    func resolveIPTVChannel(chid: String, idx: Int) -> IPTVChannel? {
        if !chid.isEmpty {
            if let byId = channel(forId: chid) { return byId }
            if !iptvChannels.isEmpty { return nil }
        }
        return channel(forIdx: idx)
    }

    func channels(inCategory category: String) -> [IPTVChannel] {
        if category == "__favorites__" {
            return iptvFavoriteChannels
        }
        if category == "__all__" {
            return iptvVisibleChannels.isEmpty && iptvHiddenGroups.isEmpty ? iptvChannels : iptvVisibleChannels
        }
        return iptvChannelsByCategory[category] ?? []
    }

    var iptvFavoriteCount: Int {
        iptvFavoriteChannels.count
    }

    var favoriteIPTVChannels: [IPTVChannel] {
        iptvFavoriteChannels
    }

    var allIPTVGroupNames: [String] {
        var seen = Set<String>()
        var names: [String] = []
        for ch in iptvChannels {
            let g = (ch.group?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 } ?? "Other"
            if seen.insert(g.lowercased()).inserted { names.append(g) }
        }
        return names.sorted { $0.localizedCaseInsensitiveCompare($1) == .orderedAscending }
    }

    func isIPTVGroupHidden(_ groupName: String) -> Bool {
        iptvHiddenGroups.contains(groupName.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())
    }

    func toggleIPTVGroupHidden(_ groupName: String) async {
        guard let api else { return }
        let key = groupName.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if iptvHiddenGroups.contains(key) {
            iptvHiddenGroups.remove(key)
        } else {
            iptvHiddenGroups.insert(key)
        }
        rebuildIPTVCategories()
        let savedList = allIPTVGroupNames.filter { isIPTVGroupHidden($0) }
        try? await api.saveIPTVHiddenGroups(savedList)
    }

    func toggleIPTVFavorite(_ ch: IPTVChannel) async {
        guard let api else { return }
        let wantOn = !(ch.fav == true)
        do {
            let res = try await api.toggleIPTVFavorite(channelId: ch.id, on: wantOn)
            guard let arrayIdx = iptvIndexByIdx[ch.idx], arrayIdx < iptvChannels.count else { return }
            let existing = iptvChannels[arrayIdx]
            let updated = IPTVChannel(
                idx: existing.idx,
                id: existing.id,
                name: existing.name,
                group: existing.group,
                logo: existing.logo,
                fav: res.on
            )
            iptvChannels[arrayIdx] = updated

            // O(group size) incremental update instead of rebuilding all 9,617 channels
            let groupName = (existing.group?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 } ?? "Other"
            if var bucket = iptvChannelsByCategory[groupName],
               let pos = bucket.firstIndex(where: { $0.idx == existing.idx }) {
                bucket[pos] = updated
                iptvChannelsByCategory[groupName] = bucket
            }
            if res.on {
                if !iptvFavoriteChannels.contains(where: { $0.idx == existing.idx }) {
                    iptvFavoriteChannels.append(updated)
                }
            } else {
                iptvFavoriteChannels.removeAll { $0.idx == existing.idx }
            }
            if let visPos = iptvVisibleChannels.firstIndex(where: { $0.idx == existing.idx }) {
                iptvVisibleChannels[visPos] = updated
            }
        } catch {
            showError(for: error)
        }
    }

    /// Bounded, TTL-expiring, cancellation-safe EPG loader (single batched `@Published` update per response).
    func loadIPTVGuide(for channels: [IPTVChannel]) async {
        guard let api else { return }
        let now = Date()
        let epoch = profileEpoch
        let needed = Array(channels.prefix(30).filter { ch in
            if iptvGuideInFlight.contains(ch.idx) { return false }
            if let fetched = iptvGuideFetchedAt[ch.idx], now.timeIntervalSince(fetched) < Self.epgTTLSeconds {
                return false
            }
            return true
        })
        guard !needed.isEmpty else { return }
        let idxs = needed.map(\.idx)
        for id in idxs { iptvGuideInFlight.insert(id) }
        defer {
            for id in idxs { iptvGuideInFlight.remove(id) }
        }
        guard let guide = try? await api.fetchIPTVGuide(channels: needed),
              !Task.isCancelled,
              epoch == profileEpoch
        else { return }

        var nextMap = iptvGuideByIdx
        let stamp = Date()
        for row in guide.channels {
            nextMap[row.idx] = row.programmes
            iptvGuideFetchedAt[row.idx] = stamp
        }
        // Mark requested channels with empty guide so they don't spin-loop within TTL
        for id in idxs where iptvGuideFetchedAt[id] == nil {
            iptvGuideFetchedAt[id] = stamp
        }
        // Bound cache memory by evicting oldest entries above Self.epgMaxCachedChannels
        if nextMap.count > Self.epgMaxCachedChannels {
            let overflow = nextMap.count - Self.epgMaxCachedChannels
            let oldest = iptvGuideFetchedAt.sorted { $0.value < $1.value }.prefix(overflow)
            for (oldIdx, _) in oldest {
                nextMap.removeValue(forKey: oldIdx)
                iptvGuideFetchedAt.removeValue(forKey: oldIdx)
            }
        }
        iptvGuideByIdx = nextMap
    }

    func isInWatchlist(_ item: TMDBTitle) -> Bool {
        watchlistKeys.contains(item.watchKey)
    }

    func isWatched(_ item: TMDBTitle) -> Bool {
        watchedKeys.contains(item.watchKey)
    }

    func toggleWatchlist(for item: TMDBTitle) async {
        guard let api else { return }
        let key = item.watchKey
        let wantOn = !watchlistKeys.contains(key)
        let meta = WatchRowMeta(
            title: item.displayTitle,
            type: item.isTV ? "tv" : "movie",
            tmdbId: item.id,
            year: item.year,
            poster: item.posterPath,
            backdrop: item.backdropPath
        )
        do {
            let res = try await api.toggleWatchlist(key: key, on: wantOn, meta: meta)
            if res.on {
                watchlistKeys.insert(res.key)
                if !watchlist.contains(where: { $0.key == res.key }) {
                    watchlist.insert(
                        WatchlistItem(key: res.key, addedAt: Date().timeIntervalSince1970 * 1000, meta: meta),
                        at: 0
                    )
                }
            } else {
                watchlistKeys.remove(res.key)
                watchlist.removeAll { $0.key == res.key }
            }
        } catch {
            showError(for: error)
        }
    }

    func toggleWatched(for item: TMDBTitle) async {
        guard let api else { return }
        let key = item.watchKey
        let wantWatched = !watchedKeys.contains(key)
        let meta = WatchRowMeta(
            title: item.displayTitle,
            type: item.isTV ? "tv" : "movie",
            tmdbId: item.id,
            year: item.year,
            poster: item.posterPath,
            backdrop: item.backdropPath
        )
        let dur = Double((item.runtime ?? 90) * 60)
        let seq = nextWatchWriteSeq(for: activeProfileId)
        do {
            try await api.saveWatch(
                key: key,
                profileId: activeProfileId,
                position: wantWatched ? dur : 0,
                duration: dur,
                watched: wantWatched,
                unwatch: wantWatched ? nil : true,
                meta: meta,
                writerId: watchWriterId,
                seq: seq
            )
            if wantWatched {
                watchedKeys.insert(key)
            } else {
                watchedKeys.remove(key)
                watchRowsByKey.removeValue(forKey: key)
                continueWatching.removeAll { $0.key == key }
            }
        } catch {
            showError(for: error)
        }
    }

    func toggleEpisodeWatched(show: TMDBTitle, season: Int, episode: TMDBEpisode) async {
        guard let api else { return }
        let key = episodeWatchKey(showId: show.id, season: season, episode: episode.episodeNumber)
        let wantWatched = !watchedKeys.contains(key)
        let meta = WatchRowMeta(
            title: show.displayTitle,
            episodeTitle: episode.displayName,
            type: "tv",
            tmdbId: show.id,
            year: show.year,
            season: season,
            episode: episode.episodeNumber,
            poster: show.posterPath,
            backdrop: show.backdropPath ?? episode.stillPath
        )
        let dur = Double((episode.runtime ?? 45) * 60)
        let seq = nextWatchWriteSeq(for: activeProfileId)
        do {
            try await api.saveWatch(
                key: key,
                profileId: activeProfileId,
                position: wantWatched ? dur : 0,
                duration: dur,
                watched: wantWatched,
                unwatch: wantWatched ? nil : true,
                meta: meta,
                writerId: watchWriterId,
                seq: seq
            )
            if wantWatched {
                watchedKeys.insert(key)
                continueWatching.removeAll { $0.key == key }
            } else {
                watchedKeys.remove(key)
                watchRowsByKey.removeValue(forKey: key)
            }
        } catch {
            showError(for: error)
        }
    }

    func markSeasonWatched(show: TMDBTitle, season: Int, episodes: [TMDBEpisode], watched: Bool) async {
        guard let api, !episodes.isEmpty else { return }
        let items = episodes.map { ep -> WatchBulkItem in
            let key = episodeWatchKey(showId: show.id, season: season, episode: ep.episodeNumber)
            let meta = WatchRowMeta(
                title: show.displayTitle,
                episodeTitle: ep.displayName,
                type: "tv",
                tmdbId: show.id,
                year: show.year,
                season: season,
                episode: ep.episodeNumber,
                poster: show.posterPath,
                backdrop: show.backdropPath ?? ep.stillPath
            )
            return WatchBulkItem(key: key, duration: Double((ep.runtime ?? 45) * 60), meta: meta)
        }
        let seq = nextWatchWriteSeq(for: activeProfileId)
        do {
            try await api.saveWatchBulk(profileId: activeProfileId, watched: watched, items: items, writerId: watchWriterId, seq: seq)
            for it in items {
                if watched {
                    watchedKeys.insert(it.key)
                    continueWatching.removeAll { $0.key == it.key }
                } else {
                    watchedKeys.remove(it.key)
                    watchRowsByKey.removeValue(forKey: it.key)
                }
            }
            showPlaybackToast(watched ? "Marked Season \(season) watched" : "Marked Season \(season) unwatched")
        } catch {
            showError(for: error)
        }
    }

    func setSubtitleSize(_ size: String) {
        let clamped = ["S", "M", "L"].contains(size) ? size : "M"
        subtitleSize = clamped
        UserDefaults.standard.set(clamped, forKey: Self.subtitleSizeKey)
    }

    func adjustSubtitleOffset(by delta: Double) {
        let next = max(-10.0, min(10.0, ((subtitleOffsetSeconds + delta) * 4).rounded() / 4))
        subtitleOffsetSeconds = next
        playback.setSubtitleShift(next)
    }

    func resetSubtitleOffset() {
        subtitleOffsetSeconds = 0
        playback.setSubtitleShift(0)
    }

    func showPlaybackToast(_ msg: String) {
        let trimmed = msg.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        playbackStatusToast = trimmed
        statusToastTask?.cancel()
        statusToastTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 2_600_000_000)
            guard !Task.isCancelled else { return }
            self?.playbackStatusToast = nil
        }
    }

    func playCatalogMovie(
        _ item: TMDBTitle,
        resumeAt: Double = 0,
        startFraction: Double = 0,
        preferResolutionRank: Int? = nil,
        pickKey: String? = nil
    ) async {
        guard let api, let origin = serverOrigin else { return }
        playbackStartTask?.cancel()
        isStartingPlayback = true
        errorBanner = nil
        let loaderBG = item.backdropURL(size: "w780") ?? item.posterURL(size: "w500")
        let pending = TVPendingPlayback(
            title: item.displayTitle,
            subtitle: item.year.map(String.init) ?? "",
            backdropURL: loaderBG,
            stage: pickKey != nil ? "STARTING SELECTED VERSION" : "FINDING STREAM",
            isLive: false
        )
        pendingPlayback = pending
        let rank = preferResolutionRank ?? preferredQualityRank
        let maxRank: Int? = pickKey == nil ? (rank == 4 && (user?.canPlay4K ?? true) ? 4 : 3) : nil
        let pid = activeProfileId
        let estDur = Double((item.runtime ?? 0) * 60)
        let effResumeAt = (resumeAt <= 1 && startFraction > 0 && estDur > 30) ? (startFraction * estDur) : resumeAt
        let resumeFrac = (estDur > 30 && effResumeAt > 5)
            ? min(0.96, effResumeAt / estDur)
            : (startFraction > 0 ? min(0.96, startFraction) : 0)

        let task = Task { @MainActor [weak self] in
            guard let self else { return }
            defer {
                if self.pendingPlayback?.id == pending.id {
                    self.pendingPlayback = nil
                    self.isStartingPlayback = false
                }
            }
            do {
                let resp = try await api.playCatalog(
                    title: item.displayTitle,
                    type: "movie",
                    year: item.year,
                    tmdbId: item.id,
                    profileId: pid,
                    resumeFrac: resumeFrac,
                    preferResolutionRank: pickKey == nil ? rank : nil,
                    maxResolutionRank: maxRank,
                    pickKey: pickKey
                )
                guard !Task.isCancelled, self.pendingPlayback?.id == pending.id else {
                    if let sid = resp.sessionId, !sid.isEmpty {
                        Task { await api.stopPlaySession(sessionId: sid, keepPrepared: false) }
                    }
                    return
                }
                let resolvedResume = (effResumeAt <= 1 && startFraction > 0 && (resp.duration ?? 0) > 30)
                    ? (startFraction * (resp.duration ?? 0))
                    : effResumeAt
                let urls = resp.appleCandidateURLs(baseOrigin: origin, startSeconds: resolvedResume)
                guard let firstURL = urls.first else {
                    self.showError("This title isn't playable right now.")
                    return
                }
                let isHLS = TriboonPlaybackCoordinator.isHLSURL(firstURL)
                let meta = WatchRowMeta(
                    title: item.displayTitle,
                    type: "movie",
                    tmdbId: item.id,
                    year: item.year,
                    poster: item.posterPath,
                    backdrop: item.backdropPath
                )
                let req = TriboonPlaybackRequest(
                    title: item.displayTitle,
                    subtitle: item.year.map(String.init) ?? "",
                    candidateURLs: urls,
                    startSeconds: isHLS ? 0 : resolvedResume,
                    startFraction: resolvedResume > 1 ? 0 : startFraction,
                    startOffset: isHLS ? resolvedResume : 0,
                    expectedDuration: resp.duration ?? estDur,
                    isLive: false,
                    watchKey: "tmdb:movie:\(item.id)",
                    watchMeta: meta,
                    backdropURL: loaderBG,
                    sessionId: resp.sessionId
                )
                let ctx = TVActivePlaybackContext(
                    mountId: resp.id,
                    streamToken: resp.streamToken,
                    sessionId: resp.sessionId,
                    mediaType: "movie",
                    tmdbId: item.id,
                    title: item.displayTitle,
                    year: item.year,
                    season: nil,
                    episode: nil,
                    show: nil,
                    seasonEpisodes: [],
                    sourceKind: resp.sourceKind ?? resp.candidate?.sourceKind,
                    sourceLabel: resp.sourceLabel,
                    fileName: resp.name ?? resp.candidate?.name,
                    size: resp.size,
                    poster: item.posterPath,
                    pickKey: resp.candidate?.pickKey ?? pickKey
                )
                self.beginActiveVODPlayback(req: req, context: ctx, resetAutoAdvance: true)
            } catch {
                if !Task.isCancelled { self.showError(for: error) }
            }
        }
        playbackStartTask = task
        await task.value
    }

    func playCatalogEpisode(
        show: TMDBTitle,
        season: Int,
        episode: TMDBEpisode,
        seasonEpisodes: [TMDBEpisode] = [],
        resumeAt: Double = 0,
        startFraction: Double = 0,
        preferResolutionRank: Int? = nil,
        pickKey: String? = nil
    ) async {
        guard let api, let origin = serverOrigin else { return }
        playbackStartTask?.cancel()
        isStartingPlayback = true
        errorBanner = nil
        let loaderBG = episode.stillURL(size: "w780") ?? show.backdropURL(size: "w780") ?? show.posterURL(size: "w500")
        let pending = TVPendingPlayback(
            title: show.displayTitle,
            subtitle: "S\(season)E\(episode.episodeNumber) · \(episode.displayName)",
            backdropURL: loaderBG,
            stage: pickKey != nil ? "STARTING SELECTED VERSION" : "FINDING STREAM",
            isLive: false
        )
        pendingPlayback = pending
        let rank = preferResolutionRank ?? preferredQualityRank
        let maxRank: Int? = pickKey == nil ? (rank == 4 && (user?.canPlay4K ?? true) ? 4 : 3) : nil
        let pid = activeProfileId
        let estDur = Double((episode.runtime ?? 0) * 60)
        let effResumeAt = (resumeAt <= 1 && startFraction > 0 && estDur > 30) ? (startFraction * estDur) : resumeAt
        let resumeFrac = (estDur > 30 && effResumeAt > 5)
            ? min(0.96, effResumeAt / estDur)
            : (startFraction > 0 ? min(0.96, startFraction) : 0)

        let task = Task { @MainActor [weak self] in
            guard let self else { return }
            defer {
                if self.pendingPlayback?.id == pending.id {
                    self.pendingPlayback = nil
                    self.isStartingPlayback = false
                }
            }
            do {
                let resp = try await api.playCatalog(
                    title: show.displayTitle,
                    type: "tv",
                    year: show.year,
                    tmdbId: show.id,
                    season: season,
                    episode: episode.episodeNumber,
                    profileId: pid,
                    resumeFrac: resumeFrac,
                    preferResolutionRank: pickKey == nil ? rank : nil,
                    maxResolutionRank: maxRank,
                    pickKey: pickKey
                )
                guard !Task.isCancelled, self.pendingPlayback?.id == pending.id else {
                    if let sid = resp.sessionId, !sid.isEmpty {
                        Task { await api.stopPlaySession(sessionId: sid, keepPrepared: false) }
                    }
                    return
                }
                let resolvedResume = (effResumeAt <= 1 && startFraction > 0 && (resp.duration ?? 0) > 30)
                    ? (startFraction * (resp.duration ?? 0))
                    : effResumeAt
                let urls = resp.appleCandidateURLs(baseOrigin: origin, startSeconds: resolvedResume)
                guard let firstURL = urls.first else {
                    self.showError("This episode isn't playable right now.")
                    return
                }
                let isHLS = TriboonPlaybackCoordinator.isHLSURL(firstURL)
                let meta = WatchRowMeta(
                    title: show.displayTitle,
                    episodeTitle: episode.displayName,
                    type: "tv",
                    tmdbId: show.id,
                    year: show.year,
                    season: season,
                    episode: episode.episodeNumber,
                    poster: show.posterPath,
                    backdrop: show.backdropPath ?? episode.stillPath
                )
                let req = TriboonPlaybackRequest(
                    title: show.displayTitle,
                    subtitle: "S\(season)E\(episode.episodeNumber) · \(episode.displayName)",
                    candidateURLs: urls,
                    startSeconds: isHLS ? 0 : resolvedResume,
                    startFraction: resolvedResume > 1 ? 0 : startFraction,
                    startOffset: isHLS ? resolvedResume : 0,
                    expectedDuration: resp.duration ?? estDur,
                    isLive: false,
                    watchKey: "tmdb:tv:\(show.id):s\(season)e\(episode.episodeNumber)",
                    watchMeta: meta,
                    backdropURL: loaderBG,
                    sessionId: resp.sessionId
                )
                let ctx = TVActivePlaybackContext(
                    mountId: resp.id,
                    streamToken: resp.streamToken,
                    sessionId: resp.sessionId,
                    mediaType: "tv",
                    tmdbId: show.id,
                    title: show.displayTitle,
                    year: show.year,
                    season: season,
                    episode: episode.episodeNumber,
                    show: show,
                    seasonEpisodes: seasonEpisodes,
                    sourceKind: resp.sourceKind ?? resp.candidate?.sourceKind,
                    sourceLabel: resp.sourceLabel,
                    fileName: resp.name ?? resp.candidate?.name,
                    size: resp.size,
                    poster: show.posterPath,
                    pickKey: resp.candidate?.pickKey ?? pickKey
                )
                self.beginActiveVODPlayback(req: req, context: ctx, resetAutoAdvance: true)
                if let part = resp.episodePart,
                   part.needsChapter(resumeSeconds: resolvedResume, resumeFraction: startFraction) {
                    self.startEpisodePart(part, requestID: req.id, mountID: resp.id, duration: resp.duration)
                }
                // Fetch season episode metadata in the background so Up Next populates without delaying first frame.
                if seasonEpisodes.isEmpty {
                    let reqId = req.id
                    Task { @MainActor [weak self] in
                        guard let loaded = try? await api.fetchTMDBSeason(tmdbId: show.id, season: season),
                              let self, self.activePlayback?.id == reqId,
                              let cur = self.activePlaybackContext else { return }
                        self.activePlaybackContext = TVActivePlaybackContext(
                            mountId: cur.mountId,
                            streamToken: cur.streamToken,
                            sessionId: cur.sessionId,
                            mediaType: cur.mediaType,
                            tmdbId: cur.tmdbId,
                            title: cur.title,
                            year: cur.year,
                            season: cur.season,
                            episode: cur.episode,
                            show: cur.show,
                            seasonEpisodes: loaded.episodes,
                            sourceKind: cur.sourceKind,
                            sourceLabel: cur.sourceLabel,
                            fileName: cur.fileName,
                            size: cur.size,
                            poster: cur.poster,
                            pickKey: cur.pickKey
                        )
                    }
                }
            } catch {
                if !Task.isCancelled { self.showError(for: error) }
            }
        }
        playbackStartTask = task
        await task.value
    }

    func playLocalItem(
        libId: String, item: LocalItem, resumeAt: Double = 0, startFraction: Double = 0,
        episodes: [LocalItem] = [], replacing: UUID? = nil
    ) async {
        guard let api, let origin = serverOrigin else { return }
        if let replacing, activePlayback?.id != replacing { return }
        playbackStartTask?.cancel()
        isStartingPlayback = true
        errorBanner = nil
        let bgURL: URL? = {
            if let b = item.backdrop, b.hasPrefix("/") { return URL(string: "https://image.tmdb.org/t/p/w780\(b)") }
            if let art = item.artUrl, let u = TriboonServerURL.sanitizeMediaURL(art, baseOrigin: origin, requireSameOrigin: true) { return u }
            if let thumb = item.thumbUrl, let u = TriboonServerURL.sanitizeMediaURL(thumb, baseOrigin: origin, requireSameOrigin: true) { return u }
            return nil
        }()
        let pending = TVPendingPlayback(
            title: item.title,
            subtitle: item.epTitle ?? "",
            backdropURL: bgURL,
            stage: "PREPARING",
            isLive: false
        )
        pendingPlayback = pending
        let pid = activeProfileId

        let task = Task { @MainActor [weak self] in
            guard let self else { return }
            defer {
                if self.pendingPlayback?.id == pending.id {
                    self.pendingPlayback = nil
                    self.isStartingPlayback = false
                }
            }
            do {
                let resp = try await api.playLocal(libId: libId, idx: item.idx, profileId: pid)
                guard !Task.isCancelled, self.pendingPlayback?.id == pending.id else {
                    if let sid = resp.sessionId, !sid.isEmpty {
                        Task { await api.stopPlaySession(sessionId: sid, keepPrepared: false) }
                    }
                    return
                }
                let estDur = resp.duration ?? ((item.runtime ?? 0) * 60)
                let resolvedResume = (resumeAt <= 1 && startFraction > 0 && estDur > 30) ? (startFraction * estDur) : resumeAt
                let urls = resp.appleCandidateURLs(baseOrigin: origin, startSeconds: resolvedResume)
                guard let firstURL = urls.first else {
                    self.showError("This library file isn't playable right now.")
                    return
                }
                let isHLS = TriboonPlaybackCoordinator.isHLSURL(firstURL)
                let meta = WatchRowMeta(
                    title: item.title,
                    episodeTitle: item.epTitle,
                    type: item.isEpisode ? "tv" : "movie",
                    tmdbId: item.tmdbId,
                    year: item.year,
                    season: item.s,
                    episode: item.e,
                    libId: libId,
                    idx: item.idx
                )
                let req = TriboonPlaybackRequest(
                    title: item.title,
                    subtitle: item.epTitle ?? "",
                    candidateURLs: urls,
                    startSeconds: isHLS ? 0 : resolvedResume,
                    startFraction: resolvedResume > 1 ? 0 : startFraction,
                    startOffset: isHLS ? resolvedResume : 0,
                    expectedDuration: estDur,
                    isLive: false,
                    watchKey: item.resumeKey(libId: libId),
                    watchMeta: meta,
                    backdropURL: bgURL,
                    sessionId: resp.sessionId
                )
                var ctx = TVActivePlaybackContext(
                    mountId: resp.id,
                    streamToken: resp.streamToken,
                    sessionId: resp.sessionId,
                    mediaType: item.isEpisode ? "tv" : "movie",
                    tmdbId: item.tmdbId,
                    title: item.title,
                    year: item.year,
                    season: item.s,
                    episode: item.e,
                    show: nil,
                    seasonEpisodes: [],
                    sourceKind: resp.sourceKind ?? "local",
                    sourceLabel: resp.sourceLabel ?? "Local Library",
                    fileName: resp.name,
                    size: resp.size,
                    poster: item.poster,
                    pickKey: nil
                )
                if let replacing {
                    guard self.activePlayback?.id == replacing else {
                        if let sid = resp.sessionId { await api.stopPlaySession(sessionId: sid, keepPrepared: false) }
                        return
                    }
                    // Keep the current picture until the local file is ready, then
                    // save the old clock and switch on the same full-screen surface.
                    self.playbackStartTask = nil
                    self.stopPlayback(keepingPlayerOpen: true)
                }
                if let queue = LocalEpisodeQueue(current: item, episodes: episodes) {
                    ctx.setLocalQueue(queue)
                }
                self.beginActiveVODPlayback(req: req, context: ctx, resetAutoAdvance: true)
                if item.isEpisode && ctx.localQueue == nil {
                    // Continue Watching does not have the detail page's episode list.
                    // Resolve it after load, never on the first-frame path.
                    self.localEpisodeTask = Task { @MainActor [weak self] in
                        let selected: LocalItem
                        if item.showIdx != nil { selected = item }
                        else if let resolved = try? await api.localEpisodeForPlayback(libId: libId, item: item) {
                            selected = resolved
                        } else { return }
                        guard !Task.isCancelled, let showIdx = selected.showIdx,
                              let rows = try? await api.fetchShowEpisodes(libId: libId, showIdx: showIdx),
                              !Task.isCancelled, let self, self.activePlayback?.id == req.id,
                              let queue = LocalEpisodeQueue(current: selected, episodes: rows) else { return }
                        self.activePlaybackContext?.setLocalQueue(queue)
                    }
                }
            } catch {
                if !Task.isCancelled { self.showError(for: error) }
            }
        }
        playbackStartTask = task
        await task.value
    }

    private func beginActiveVODPlayback(
        req: TriboonPlaybackRequest,
        context: TVActivePlaybackContext,
        resetAutoAdvance: Bool
    ) {
        audioPlayer.stop(saveProgress: true)
        clearPlaybackSideTasks()
        if resetAutoAdvance { autoAdvanceAttempts = 0 }
        isLivePiP = false
        activePlayback = req
        activePlaybackContext = context
        activeTracks = nil
        selectedAudioIndex = 0
        onlineSubtitleVariants = []
        onlineSubVariantsByLang = [:]
        activeSubtitleId = "off"
        activeSubtitleLabel = "Off"
        activeSubtitleVariantId = nil
        subtitleOffsetSeconds = 0
        isSyncingSubtitles = false
        activeSkipSegment = nil
        dismissedSkipKeys.removeAll()
        upNextCountdown = nil
        upNextDismissed = false
        accumulatedPlayedSeconds = 0
        lastPlayTickAt = nil
        lastSavedAt = .distantPast
        lastCheckpointPosition = 0
        isPlayerFullScreen = true
        pendingPlayback = nil
        isStartingPlayback = false
        playback.load(req)
        startTrackProbe(for: context)
        startActivityLoop()
        reportPresenceNow(state: "watching", title: req.title, view: "player")
    }

    private func clearPlaybackSideTasks() {
        localEpisodeTask?.cancel()
        localEpisodeTask = nil
        episodePartTask?.cancel()
        episodePartTask = nil
        trackProbeTask?.cancel()
        trackProbeTask = nil
        onlineSubListTask?.cancel()
        onlineSubListTask = nil
        subAutoSyncTask?.cancel()
        subAutoSyncTask = nil
        upNextTask?.cancel()
        upNextTask = nil
        autoAdvanceTask?.cancel()
        autoAdvanceTask = nil
        activityTask?.cancel()
        activityTask = nil
    }

    // MARK: - Tracks, Subtitles (Wyzie + Release + Embedded + alass Auto-Sync), Audio & Versions

    func playTrailer(for item: TMDBTitle, video: TMDBVideo) async {
        guard let api else { return }
        audioPlayer.stop(saveProgress: true)
        playbackStartTask?.cancel()
        isStartingPlayback = true
        errorBanner = nil
        let loaderBG = item.backdropURL(size: "w780") ?? item.posterURL(size: "w500")
        let pending = TVPendingPlayback(
            title: "\(item.displayTitle) — Trailer",
            subtitle: video.name ?? "Official Trailer",
            backdropURL: loaderBG,
            stage: "LOADING TRAILER",
            isLive: false
        )
        pendingPlayback = pending
        let task = Task { @MainActor [weak self] in
            guard let self else { return }
            defer {
                if self.pendingPlayback?.id == pending.id {
                    self.pendingPlayback = nil
                    self.isStartingPlayback = false
                }
            }
            do {
                let url = try await api.resolveTrailerURL(site: video.site ?? "YouTube", key: video.key)
                guard !Task.isCancelled, self.pendingPlayback?.id == pending.id else { return }
                let req = TriboonPlaybackRequest(
                    title: "\(item.displayTitle) — Trailer",
                    subtitle: video.name ?? "Trailer",
                    candidateURLs: [url],
                    isLive: false,
                    watchKey: nil, // trailers never pollute Continue Watching or Trakt history
                    backdropURL: loaderBG
                )
                self.clearPlaybackSideTasks()
                self.isLivePiP = false
                self.activePlayback = req
                self.activePlaybackContext = nil
                self.isPlayerFullScreen = true
                self.pendingPlayback = nil
                self.isStartingPlayback = false
                self.playback.load(req)
            } catch {
                if !Task.isCancelled { self.showError(for: error) }
            }
        }
        playbackStartTask = task
        await task.value
    }

    private var episodePartTask: Task<Void, Never>?

    private func startEpisodePart(_ part: EpisodePart, requestID: UUID, mountID: String?, duration: Double?) {
        let notice = "Part \(part.index) of \(part.of) starts later in this file. No matching chapter was found."
        guard let api, let mountID, !mountID.isEmpty else {
            showPlaybackToast(notice)
            return
        }
        episodePartTask = Task { @MainActor [weak self] in
            let chapters = try? await api.fetchEmbeddedChapters(mountId: mountID)
            guard let self, !Task.isCancelled, self.playback.currentRequest?.id == requestID,
                  !self.playback.hasSeeked, !self.playback.hasReachedEnd else { return }
            guard let chapters,
                  let start = part.chapterStart(in: chapters, fileDuration: self.activeTracks?.duration ?? duration) else {
                self.showPlaybackToast(notice)
                return
            }
            self.playback.seek(toTitleSeconds: start)
            self.showPlaybackToast("Started part \(part.index) of \(part.of) at its chapter.")
        }
    }

    private func startTrackProbe(for context: TVActivePlaybackContext) {
        guard let api, let mountId = context.mountId, !mountId.isEmpty else { return }
        trackProbeTask?.cancel()
        trackProbeTask = Task { @MainActor [weak self] in
            guard let self else { return }
            for attempt in 0..<2 {
                if attempt > 0 {
                    try? await Task.sleep(nanoseconds: 2_500_000_000)
                }
                guard !Task.isCancelled, self.activePlaybackContext?.mountId == mountId else { return }
                if let res = try? await api.fetchTracks(mountId: mountId) {
                    guard !Task.isCancelled, self.activePlaybackContext?.mountId == mountId else { return }
                    self.activeTracks = res
                    if let dur = res.duration, dur > 1 {
                        self.playback.overrideExpectedDuration(dur)
                    }
                    if res.available == true { break }
                }
            }
        }
    }

    func loadOnlineSubtitleList(lang: String? = nil) async {
        guard let api, let ctx = activePlaybackContext,
              let mountId = ctx.mountId, let st = ctx.streamToken, !st.isEmpty else { return }
        let code = (lang ?? activeSubtitleLang).lowercased()
        activeSubtitleLang = code
        UserDefaults.standard.set(code, forKey: Self.subtitleLangKey)
        if let cached = onlineSubVariantsByLang[code] {
            onlineSubtitleVariants = cached
            return
        }
        onlineSubListTask?.cancel()
        isLoadingOnlineSubtitles = true
        let task = Task { @MainActor [weak self] in
            guard let self else { return }
            defer {
                if self.activeSubtitleLang == code {
                    self.isLoadingOnlineSubtitles = false
                }
            }
            if let res = try? await api.fetchOnlineSubtitleVariants(
                mountId: mountId,
                streamToken: st,
                lang: code,
                tmdbId: ctx.tmdbId,
                season: ctx.season,
                episode: ctx.episode
            ) {
                guard !Task.isCancelled, self.activePlaybackContext?.mountId == mountId else { return }
                let list = res.variants ?? []
                self.onlineSubVariantsByLang[code] = list
                if self.activeSubtitleLang == code {
                    self.onlineSubtitleVariants = list
                }
            } else if !Task.isCancelled && self.activeSubtitleLang == code {
                self.onlineSubtitleVariants = []
            }
        }
        onlineSubListTask = task
        await task.value
    }

    func selectOnlineSubtitle(variant: OnlineSubtitleVariant?, lang: String? = nil) {
        guard let api, let ctx = activePlaybackContext,
              let mountId = ctx.mountId, let st = ctx.streamToken, !st.isEmpty else { return }
        let code = (lang ?? activeSubtitleLang).lowercased()
        activeSubtitleLang = code
        UserDefaults.standard.set(code, forKey: Self.subtitleLangKey)
        subAutoSyncTask?.cancel()
        subAutoSyncTask = nil
        isSyncingSubtitles = false

        guard let url = api.onlineSubtitleURL(
            mountId: mountId,
            streamToken: st,
            lang: code,
            tmdbId: ctx.tmdbId,
            season: ctx.season,
            episode: ctx.episode,
            variantId: variant?.id
        ) else { return }

        Task { await playback.selectSubtitleTrack(id: nil) }
        activeSubtitleVariantId = variant?.id
        activeSubtitleId = variant.map { "os:\($0.id)" } ?? "os:auto:\(code)"
        activeSubtitleLabel = variant?.displayTitle ?? "\(code.uppercased()) · Best match"
        subtitleOffsetSeconds = 0
        playback.setSubtitleShift(0)

        let expectedMount = mountId
        let expectedSubId = activeSubtitleId
        playback.loadSidecarSubtitles(from: url, timeout: 22) { [weak self] syncStatus, _ in
            guard let self,
                  self.activePlaybackContext?.mountId == expectedMount,
                  self.activeSubtitleId == expectedSubId else { return }
            if syncStatus == "pending" {
                self.runBackgroundAlassSync(mountId: expectedMount, streamToken: st, lang: code, variantId: variant?.id, expectedSubId: expectedSubId)
            } else if syncStatus == "error" {
                self.showPlaybackToast("Could not load that subtitle — try another version")
            }
        }
    }

    func triggerManualSubtitleSync() {
        guard let ctx = activePlaybackContext,
              let mountId = ctx.mountId,
              let st = ctx.streamToken,
              activeSubtitleId.hasPrefix("os:")
        else { return }
        showPlaybackToast("Syncing captions to audio…")
        runBackgroundAlassSync(
            mountId: mountId,
            streamToken: st,
            lang: activeSubtitleLang,
            variantId: activeSubtitleVariantId,
            expectedSubId: activeSubtitleId
        )
    }

    private func runBackgroundAlassSync(
        mountId: String,
        streamToken: String,
        lang: String,
        variantId: String?,
        expectedSubId: String
    ) {
        guard let api, let ctx = activePlaybackContext else { return }
        let atSec = max(0, playback.currentTitleSeconds())
        guard let syncURL = api.onlineSubtitleURL(
            mountId: mountId,
            streamToken: streamToken,
            lang: lang,
            tmdbId: ctx.tmdbId,
            season: ctx.season,
            episode: ctx.episode,
            variantId: variantId,
            sync: true,
            atSeconds: atSec,
            audioIndex: selectedAudioIndex
        ) else { return }

        subAutoSyncTask?.cancel()
        isSyncingSubtitles = true
        subAutoSyncTask = Task { @MainActor [weak self] in
            guard let self else { return }
            self.playback.loadSidecarSubtitles(from: syncURL, timeout: 65, preserveExistingUntilLoaded: true) { [weak self] status, shiftMs in
                guard let self,
                      self.activePlaybackContext?.mountId == mountId,
                      self.activeSubtitleId == expectedSubId else { return }
                self.isSyncingSubtitles = false
                if status == "corrected", let ms = shiftMs {
                    let secs = String(format: "%.1fs", abs(ms) / 1000.0)
                    let dir = ms >= 0 ? "+" : "-"
                    self.showPlaybackToast("Auto-synced captions (\(dir)\(secs))")
                } else if status == "failed" {
                    self.showPlaybackToast("Auto-sync couldn't align this version — use Offset or pick another")
                }
            }
        }
    }

    func selectReleaseSubtitle(_ sub: ReleaseSubtitleTrack) {
        guard let api, let ctx = activePlaybackContext,
              let mountId = ctx.mountId, let st = ctx.streamToken, !st.isEmpty,
              let url = api.releaseSubtitleURL(mountId: mountId, subId: sub.id, streamToken: st)
        else { return }
        subAutoSyncTask?.cancel()
        isSyncingSubtitles = false
        Task { await playback.selectSubtitleTrack(id: nil) }
        activeSubtitleVariantId = nil
        activeSubtitleId = "rel:\(sub.id)"
        activeSubtitleLabel = sub.displayLabel
        subtitleOffsetSeconds = 0
        playback.setSubtitleShift(0)
        playback.loadSidecarSubtitles(from: url, timeout: 25)
    }

    func selectEmbeddedSubtitle(_ sub: ProbedSubtitleTrack) {
        guard let api, let ctx = activePlaybackContext,
              let mountId = ctx.mountId, let st = ctx.streamToken, !st.isEmpty,
              let url = api.embeddedSubtitleURL(mountId: mountId, trackIndex: sub.index, streamToken: st)
        else { return }
        subAutoSyncTask?.cancel()
        isSyncingSubtitles = false
        Task { await playback.selectSubtitleTrack(id: nil) }
        activeSubtitleVariantId = nil
        activeSubtitleId = "emb:\(sub.index)"
        activeSubtitleLabel = sub.displayLabel
        subtitleOffsetSeconds = 0
        playback.setSubtitleShift(0)
        showPlaybackToast("Extracting embedded captions…")
        playback.loadSidecarSubtitles(from: url, timeout: 45)
    }

    func disableSubtitles(clearAVTrack: Bool = true) {
        subAutoSyncTask?.cancel()
        subAutoSyncTask = nil
        isSyncingSubtitles = false
        activeSubtitleVariantId = nil
        activeSubtitleId = "off"
        activeSubtitleLabel = "Off"
        subtitleOffsetSeconds = 0
        playback.clearSidecarSubtitles()
        if clearAVTrack {
            Task { await playback.selectSubtitleTrack(id: nil) }
        }
    }

    func selectServerAudioTrack(_ track: ProbedAudioTrack) {
        guard selectedAudioIndex != track.index else { return }
        selectedAudioIndex = track.index
        if playback.switchHLSAudioTrack(track.index) {
            showPlaybackToast("Audio: \(track.displayLabel)")
        } else {
            Task {
                await playback.selectAudioTrack(id: "aud-\(track.index)")
            }
        }
    }

    func switchActiveVersion(pickKey: String) async {
        guard let api, let origin = serverOrigin, let ctx = activePlaybackContext, let req = activePlayback else { return }
        let atSec = max(0, playback.currentTitleSeconds())
        let dur = playback.currentDurationSeconds()
        let resumeFrac = dur > 30 && atSec > 5 ? min(0.96, atSec / dur) : 0

        if let sid = ctx.sessionId, !sid.isEmpty {
            showPlaybackToast("Switching version…")
            do {
                let resp = try await api.advanceSession(sessionId: sid, resumeFrac: resumeFrac, pickKey: pickKey)
                let urls = resp.appleCandidateURLs(baseOrigin: origin, startSeconds: atSec)
                guard let firstURL = urls.first else {
                    showError("Selected version isn't playable.")
                    return
                }
                let isHLS = TriboonPlaybackCoordinator.isHLSURL(firstURL)
                let nextReq = TriboonPlaybackRequest(
                    title: req.title,
                    subtitle: req.subtitle,
                    candidateURLs: urls,
                    startSeconds: isHLS ? 0 : atSec,
                    startOffset: isHLS ? atSec : 0,
                    expectedDuration: resp.duration ?? req.expectedDuration,
                    isLive: false,
                    watchKey: req.watchKey,
                    watchMeta: req.watchMeta,
                    backdropURL: req.backdropURL,
                    sessionId: resp.sessionId ?? sid
                )
                let nextCtx = TVActivePlaybackContext(
                    mountId: resp.id,
                    streamToken: resp.streamToken,
                    sessionId: resp.sessionId ?? sid,
                    mediaType: ctx.mediaType,
                    tmdbId: ctx.tmdbId,
                    title: ctx.title,
                    year: ctx.year,
                    season: ctx.season,
                    episode: ctx.episode,
                    show: ctx.show,
                    seasonEpisodes: ctx.seasonEpisodes,
                    sourceKind: resp.sourceKind ?? resp.candidate?.sourceKind,
                    sourceLabel: resp.sourceLabel,
                    fileName: resp.name ?? resp.candidate?.name,
                    size: resp.size,
                    poster: ctx.poster,
                    pickKey: resp.candidate?.pickKey ?? pickKey
                )
                beginActiveVODPlayback(req: nextReq, context: nextCtx, resetAutoAdvance: false)
                return
            } catch {
                showError(for: error)
                return
            }
        }

        // Fallback if there was no play sessionId (e.g. reopened from watch row)
        if ctx.mediaType == "tv", let show = ctx.show, let s = ctx.season,
           let ep = ctx.seasonEpisodes.first(where: { $0.episodeNumber == ctx.episode }) {
            await playCatalogEpisode(show: show, season: s, episode: ep, seasonEpisodes: ctx.seasonEpisodes, resumeAt: atSec, pickKey: pickKey)
        } else if let tid = ctx.tmdbId {
            let stub = TMDBTitle(id: tid, mediaType: "movie", title: ctx.title, posterPath: ctx.poster, releaseDate: ctx.year.map { "\($0)-01-01" })
            await playCatalogMovie(stub, resumeAt: atSec, pickKey: pickKey)
        }
    }

    func fetchActiveVersionCandidates() async -> [SourceCandidate] {
        guard let api, let ctx = activePlaybackContext, let tid = ctx.tmdbId else { return [] }
        let res = try? await api.searchSources(
            title: ctx.title,
            type: ctx.mediaType == "tv" ? "tv" : "movie",
            year: ctx.year,
            tmdbId: tid,
            season: ctx.season,
            episode: ctx.episode
        )
        return res?.candidates ?? []
    }

    // MARK: - Next Episode & Up Next Countdown

    private func episodeResumeRow(forKey key: String) -> WatchRow? {
        guard let row = watchRow(forKey: key), row.isResumable else { return nil }
        return row
    }

    func playEpisodeFromPlayer(_ episode: TMDBEpisode, requestID: UUID) async {
        guard let request = activePlayback, request.id == requestID,
              let ctx = activePlaybackContext, !isStartingPlayback else { return }
        if let queue = ctx.localQueue {
            guard let libId = request.watchMeta?.libId,
                  let item = queue.items.first(where: { $0.idx == episode.id && $0.s == episode.seasonNumber && $0.e == episode.episodeNumber }) else { return }
            let resume = episodeResumeRow(forKey: item.resumeKey(libId: libId))
            await playLocalItem(
                libId: libId, item: item,
                resumeAt: resume?.position ?? 0, startFraction: resume?.resumeFraction ?? 0,
                episodes: queue.items, replacing: requestID
            )
            return
        }
        guard let show = ctx.show, let season = ctx.season else { return }
        let resume = episodeResumeRow(forKey: "tmdb:tv:\(show.id):s\(season)e\(episode.episodeNumber)")
        stopPlayback(saveProgress: true)
        await playCatalogEpisode(
            show: show,
            season: season,
            episode: episode,
            seasonEpisodes: ctx.seasonEpisodes,
            resumeAt: resume?.position ?? 0,
            startFraction: resume?.resumeFraction ?? 0,
            preferResolutionRank: preferredQualityRank
        )
    }

    func playNextEpisodeNow() {
        upNextTask?.cancel()
        upNextTask = nil
        upNextCountdown = nil
        guard let nextEp = activePlaybackContext?.nextEpisode, let requestID = activePlayback?.id else { return }
        Task { @MainActor [weak self] in
            await self?.playEpisodeFromPlayer(nextEp, requestID: requestID)
        }
    }

    func dismissUpNext() {
        upNextTask?.cancel()
        upNextTask = nil
        upNextCountdown = nil
        upNextDismissed = true
    }

    // If the episode ended before a preview was available, still allow Cancel.
    private func startPostPlaybackCountdown(seconds: Int) {
        guard playback.hasReachedEnd, let requestID = activePlayback?.id,
              !upNextDismissed, activePlaybackContext?.nextEpisode != nil, upNextTask == nil else { return }
        upNextCountdown = seconds
        upNextTask = Task { @MainActor [weak self] in
            guard let self else { return }
            var remaining = seconds
            while remaining > 0 && !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 1_000_000_000)
                guard !Task.isCancelled, self.activePlayback?.id == requestID else { return }
                guard self.playback.hasReachedEnd else {
                    self.upNextTask = nil
                    self.upNextCountdown = nil
                    return
                }
                remaining -= 1
                self.upNextCountdown = remaining
            }
            guard !Task.isCancelled, !self.upNextDismissed, self.activePlaybackContext?.nextEpisode != nil else { return }
            self.playNextEpisodeNow()
        }
    }

    private func skipSegmentKey(_ seg: SkipSegment) -> String {
        "\(seg.kind):\(Int(seg.startSec.rounded())):\(Int(seg.endSec.rounded()))"
    }

    func dismissActiveSkipSegment() {
        if let seg = activeSkipSegment {
            dismissedSkipKeys.insert(skipSegmentKey(seg))
        }
        activeSkipSegment = nil
    }

    func skipActiveSegment() {
        guard let seg = activeSkipSegment else { return }
        dismissedSkipKeys.insert(skipSegmentKey(seg))
        playback.seek(toTitleSeconds: seg.endSec)
        activeSkipSegment = nil
    }

    private func updateSkipAndUpNext(pos: Double, dur: Double) {
        if let segs = activeTracks?.skipSegments, !segs.isEmpty {
            let match = segs.first(where: {
                pos >= $0.startSec && pos < ($0.endSec - 1.5) && !dismissedSkipKeys.contains(skipSegmentKey($0))
            })
            if activeSkipSegment != match {
                activeSkipSegment = match
            }
        } else if activeSkipSegment != nil {
            activeSkipSegment = nil
        }

        // Drive the preview from the title clock. Pauses and buffering freeze it,
        // and seeking out of the final 25 seconds removes it. Only onEnded may
        // advance automatically, even when the duration estimate is short.
        guard !playback.hasReachedEnd else { return }
        if upNextTask != nil {
            upNextTask?.cancel()
            upNextTask = nil
        }
        let remaining = dur - pos
        let preview = activePlaybackContext?.nextEpisode != nil && !upNextDismissed &&
            dur > 90 && remaining.isFinite && remaining >= 0 && remaining <= 25
            ? max(1, Int(remaining.rounded(.up))) : nil
        if upNextCountdown != preview { upNextCountdown = preview }
    }

    // MARK: - Presence & Activity Heartbeats

    private func startPresenceLoop() {
        presenceTask?.cancel()
        presenceTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                guard let self, self.token != nil, self.isSessionReady else { break }
                let state = self.activePlayback != nil ? "watching" : "browsing"
                let title = self.activePlayback?.title ?? ""
                self.reportPresenceNow(state: state, title: title, view: self.activePlayback != nil ? "player" : "home")
                try? await Task.sleep(nanoseconds: 45_000_000_000)
            }
        }
    }

    private var tvClientVersion: String {
        let ver = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "3.6"
        return "tvOS \(ver)"
    }

    private func reportPresenceNow(state: String, title: String, view: String) {
        guard let api, !deviceId.isEmpty else { return }
        let devId = deviceId
        let prof = activeProfile?.name ?? activeProfileId
        let ver = tvClientVersion
        Task {
            await api.reportPresence(
                deviceId: devId,
                deviceName: "Apple TV",
                profile: prof,
                state: state,
                title: title,
                view: view,
                clientVersion: ver,
                isTv: true
            )
        }
    }

    private func startActivityLoop() {
        activityTask?.cancel()
        let actId = activePlayback?.sessionId ?? "tvos-\(UUID().uuidString.prefix(12))"
        lastActivitySessionId = actId
        activityTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                guard let self, let req = self.activePlayback, let api = self.api else { break }
                let ctx = self.activePlaybackContext
                let pos = self.playback.currentTitleSeconds()
                let dur = self.playback.currentDurationSeconds()
                let isHLS = req.candidateURLs.first.map(TriboonPlaybackCoordinator.isHLSURL) == true
                await api.reportActivity(
                    sessionId: actId,
                    profile: self.activeProfile?.name ?? self.activeProfileId,
                    title: req.isLive ? "Live TV" : req.title,
                    subline: req.isLive ? req.title : req.subtitle,
                    key: req.isLive ? "live" : (req.watchKey ?? ""),
                    type: req.isLive ? "live" : (ctx?.mediaType ?? "movie"),
                    player: "AVPlayer",
                    mode: isHLS ? "hls" : "direct",
                    streamKind: req.isLive ? "live" : (ctx?.sourceKind ?? ""),
                    streamLabel: req.isLive ? "Live" : (ctx?.sourceLabel ?? ""),
                    quality: self.preferredQualityRank == 4 ? "4K" : "1080p",
                    clientVersion: self.tvClientVersion,
                    source: ctx?.sourceLabel ?? "",
                    fileName: ctx?.fileName ?? "",
                    poster: ctx?.poster ?? "",
                    size: ctx?.size ?? 0,
                    position: pos,
                    duration: dur,
                    deviceName: "Apple TV"
                )
                try? await Task.sleep(nanoseconds: 20_000_000_000)
            }
        }
    }

    private func stopActivityNow() {
        activityTask?.cancel()
        activityTask = nil
        guard let api, let actId = lastActivitySessionId else { return }
        lastActivitySessionId = nil
        let prof = activeProfile?.name ?? activeProfileId
        Task {
            await api.reportActivity(sessionId: actId, profile: prof, title: "", deviceName: "Apple TV", stop: true)
        }
    }

    struct RecentLiveChannel: Codable, Equatable {
        let idx: Int
        let chid: String
        let name: String
        let group: String
    }

    @Published var activeLiveChannelIdx: Int?
    @Published var liveZapToast: String?
    @Published var liveBannerVisible: Bool = false
    @Published var recentLiveChannels: [RecentLiveChannel] = []
    @Published var recentLiveChannelIdxs: [Int] = []
    @Published var playerAspectMode: String = UserDefaults.standard.string(forKey: "triboon.tv.playerAspect") ?? "fit"
    private func localRecentLiveKey() -> String {
        "triboon.tv.recentLiveChannels.\(activeProfileId)"
    }
    private func localRecentLiveEntriesKey() -> String {
        "triboon.tv.recentLiveEntries.\(activeProfileId)"
    }
    private func loadLocalRecentLiveEntries() -> [RecentLiveChannel] {
        if let data = UserDefaults.standard.data(forKey: localRecentLiveEntriesKey()),
           let decoded = try? JSONDecoder().decode([RecentLiveChannel].self, from: data) {
            return Array(decoded.prefix(5))
        }
        if let saved = UserDefaults.standard.array(forKey: localRecentLiveKey()) as? [Int] {
            return Array(saved.prefix(5)).map { RecentLiveChannel(idx: $0, chid: "", name: "Live TV", group: "") }
        }
        return []
    }
    private func persistLocalRecentLiveEntries(_ entries: [RecentLiveChannel]) {
        if let data = try? JSONEncoder().encode(entries) {
            UserDefaults.standard.set(data, forKey: localRecentLiveEntriesKey())
        }
        UserDefaults.standard.set(entries.map(\.idx).filter { $0 >= 0 }, forKey: localRecentLiveKey())
    }
    private static let playerAspectKey = "triboon.tv.playerAspect"
    private var liveDwellChannelIdx: Int?
    private var liveDwellStartedAt: Date?
    private var liveDwellIntentional: Bool = false
    private var liveDwellTask: Task<Void, Never>?
    private var liveZapToastTask: Task<Void, Never>?
    private var liveBannerTask: Task<Void, Never>?
    private var liveZapTask: Task<Void, Never>?
    private var liveFailoverTask: Task<Void, Never>?
    private var missedRequests = 0
    private var reachTask: Task<Void, Never>?
    private var errorBannerTask: Task<Void, Never>?

    func dismissErrorBanner() {
        errorBannerTask?.cancel()
        errorBannerTask = nil
        errorBanner = nil
    }

    func showError(_ message: String) {
        let sanitized = TriboonServerURL.redactURLs(in: message)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !sanitized.isEmpty else { return }
        errorBanner = sanitized.count > 140 ? String(sanitized.prefix(137)) + "…" : sanitized
        errorBannerTask?.cancel()
        errorBannerTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 5_000_000_000)
            guard !Task.isCancelled else { return }
            self?.errorBanner = nil
        }
    }

    func showError(for error: Error) {
        if error is CancellationError { return }
        let ns = error as NSError
        if ns.domain == NSURLErrorDomain && ns.code == NSURLErrorCancelled { return }
        if ns.domain == NSURLErrorDomain {
            showError("Could not reach the server. Check your connection.")
            return
        }
        showError(error.localizedDescription)
    }

    var recentOtherIPTVChannels: [IPTVChannel] {
        let cur = activeLiveChannelIdx
        let curChid = channel(forIdx: cur)?.id ?? ""
        let entries = recentLiveChannels.isEmpty ? loadLocalRecentLiveEntries() : recentLiveChannels
        return entries
            .filter { entry in
                if !curChid.isEmpty && !entry.chid.isEmpty { return entry.chid != curChid }
                return entry.idx != cur
            }
            .compactMap { resolveIPTVChannel(chid: $0.chid, idx: $0.idx) }
            .prefix(4)
            .map { $0 }
    }

    private func recordRecentLiveChannelIdx(_ idx: Int) {
        if recentLiveChannels.isEmpty {
            recentLiveChannels = loadLocalRecentLiveEntries()
        }
        let ch = channel(forIdx: idx)
        let entry = RecentLiveChannel(
            idx: ch?.idx ?? idx,
            chid: ch?.id ?? "",
            name: ch?.name ?? "Live TV",
            group: ch?.group ?? ""
        )
        var next = recentLiveChannels.filter { existing in
            if !entry.chid.isEmpty && !existing.chid.isEmpty { return existing.chid != entry.chid }
            return existing.idx != entry.idx
        }
        next.insert(entry, at: 0)
        if next.count > 5 { next = Array(next.prefix(5)) }
        recentLiveChannels = next
        recentLiveChannelIdxs = next.map(\.idx).filter { $0 >= 0 }
        persistLocalRecentLiveEntries(next)
        let compact: [[String: Any]] = next.map { item in
            let resolved = resolveIPTVChannel(chid: item.chid, idx: item.idx)
            return [
                "idx": resolved?.idx ?? item.idx,
                "chid": !item.chid.isEmpty ? item.chid : (resolved?.id ?? ""),
                "name": resolved?.name ?? item.name,
                "group": resolved?.group ?? item.group,
            ]
        }
        if let data = try? JSONSerialization.data(withJSONObject: compact),
           let json = String(data: data, encoding: .utf8) {
            syncServerProfilePref(key: "liveRecent", value: json)
        }
    }

    private func queueProfilePrefSync(key: String, value: String, debounceNs: UInt64 = 600_000_000) {
        if let pendingPid = pendingPrefProfileId, pendingPid != activeProfileId, !pendingPrefPatch.isEmpty {
            flushPendingProfilePrefs()
        }
        serverProfilePrefs[key] = value
        pendingPrefProfileId = activeProfileId
        pendingPrefPatch[key] = value
        prefsSyncTask?.cancel()
        prefsSyncTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: debounceNs)
            guard !Task.isCancelled else { return }
            self?.flushPendingProfilePrefs()
        }
    }

    private func flushPendingProfilePrefs() {
        prefsSyncTask?.cancel()
        prefsSyncTask = nil
        let patch = pendingPrefPatch
        let pid = pendingPrefProfileId ?? activeProfileId
        pendingPrefPatch = [:]
        pendingPrefProfileId = nil
        guard !patch.isEmpty, let client = api else { return }
        let seq = (prefWriteSeqByProfile[pid] ?? 0) + 1
        prefWriteSeqByProfile[pid] = seq
        for k in patch.keys {
            prefKeyWriteSeq["\(pid)|\(k)"] = seq
        }
        let writerId = prefWriterId
        let prev = inFlightPrefFlushTasks[pid]
        let task = Task { @MainActor [weak self] in
            _ = await prev?.value
            do {
                let res = try await client.saveProfilePrefs(profileId: pid, prefs: patch, writerId: writerId, seq: seq)
                guard let self else { return }
                if res.stale != true, (self.prefWriteSeqByProfile[pid] ?? 0) <= seq,
                   self.pendingPrefProfileId != pid || self.pendingPrefPatch.isEmpty {
                    self.failedPrefSyncProfiles.remove(pid)
                }
            } catch {
                guard let self else { return }
                self.failedPrefSyncProfiles.insert(pid)
                // Re-queue ONLY keys that have NOT been superseded by a newer queued or flushed write
                // (8th Audit: prevents a failed older aspect-ratio save from resurrecting over a newer save).
                if self.activeProfileId == pid,
                   self.pendingPrefProfileId == nil || self.pendingPrefProfileId == pid {
                    var requeued = false
                    for (k, v) in patch {
                        let keyToken = "\(pid)|\(k)"
                        if (self.prefKeyWriteSeq[keyToken] ?? 0) > seq { continue }
                        if self.pendingPrefPatch[k] != nil { continue }
                        self.pendingPrefProfileId = pid
                        self.pendingPrefPatch[k] = v
                        requeued = true
                    }
                    if requeued && self.prefsSyncTask == nil {
                        self.prefsSyncTask = Task { @MainActor [weak self] in
                            try? await Task.sleep(nanoseconds: 5_000_000_000)
                            guard !Task.isCancelled else { return }
                            self?.flushPendingProfilePrefs()
                        }
                    }
                }
            }
        }
        inFlightPrefFlushTasks[pid] = task
    }

    private func syncServerProfilePref(key: String, value: String) {
        queueProfilePrefSync(key: key, value: value, debounceNs: 600_000_000)
    }

    var playerAspectLabel: String {
        switch playerAspectMode {
        case "fill": return "Fill"
        case "16:9": return "16:9"
        case "4:3": return "4:3"
        default: return "Fit"
        }
    }

    func cyclePlayerAspect() {
        let order = ["fit", "fill", "16:9", "4:3"]
        let cur = order.firstIndex(of: playerAspectMode) ?? 0
        let next = order[(cur + 1) % order.count]
        playerAspectMode = next
        UserDefaults.standard.set(next, forKey: Self.playerAspectKey)
        syncServerProfilePref(key: "playerAspect", value: next)
        showLiveZapToast("Aspect: \(playerAspectLabel)")
    }

    func showLiveChannelBanner() {
        liveBannerVisible = true
        liveBannerTask?.cancel()
        liveBannerTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 3_200_000_000)
            guard !Task.isCancelled else { return }
            self?.liveBannerVisible = false
        }
    }

    func hideLiveChannelBanner() {
        liveBannerTask?.cancel()
        liveBannerTask = nil
        liveBannerVisible = false
    }

    struct LiveShowReminder: Identifiable, Equatable {
        let idx: Int
        let chid: String
        let channelName: String
        let title: String
        let start: Double
        let stop: Double
        var id: String { "\(chid.isEmpty ? String(idx) : chid):\(Int(start))" }
    }

    @Published var liveReminders: [LiveShowReminder] = []
    private var liveFailoverTriedIdxs: Set<Int> = []
    private var liveFailoverHops: Int = 0

    func normalizeLiveChannelKey(_ raw: String) -> String {
        let lowered = raw.lowercased()
            .replacingOccurrences(of: #"\[[^\]]*\]|\([^)]*\)"#, with: " ", options: .regularExpression)
            .replacingOccurrences(of: #"^(us|uk|ca|au|de|fr|es|it|nl|ir|ar|tr)\s*[:|/-]\s*"#, with: "", options: .regularExpression)
            .replacingOccurrences(of: #"\b(4k|uhd|fhd|hd|sd|hevc|h265|60fps|50fps|raw|vip|backup|alt|east|west|tv)\b"#, with: " ", options: .regularExpression)
            .replacingOccurrences(of: #"[^a-z0-9]+"#, with: "", options: .regularExpression)
        return lowered
    }

    func findBackupLiveChannel(for channel: IPTVChannel, excluding tried: Set<Int>) -> IPTVChannel? {
        let curKey = normalizeLiveChannelKey(channel.name)
        guard curKey.count >= 3 else { return nil }
        let curSrc = channel.id.split(separator: ":").first.map(String.init) ?? ""
        let pool = iptvChannels.filter { $0.idx != channel.idx && !tried.contains($0.idx) }
        let nameMatches = pool.filter { normalizeLiveChannelKey($0.name) == curKey }
        if !curSrc.isEmpty,
           let cross = nameMatches.first(where: { ($0.id.split(separator: ":").first.map(String.init) ?? "") != curSrc }) {
            return cross
        }
        return nameMatches.first
    }

    func tryLiveDuplicateFailover(for channel: IPTVChannel) -> Bool {
        guard liveFailoverHops < 2 else { return false }
        liveFailoverTriedIdxs.insert(channel.idx)
        guard let backup = findBackupLiveChannel(for: channel, excluding: liveFailoverTriedIdxs) else { return false }
        liveFailoverHops += 1
        liveFailoverTriedIdxs.insert(backup.idx)
        showLiveZapToast("Switched to backup · \(backup.name)")
        liveFailoverTask?.cancel()
        liveFailoverTask = Task { @MainActor [weak self] in
            guard let self, !Task.isCancelled else { return }
            await self.playIPTVChannel(backup, fromZap: false, fromFailover: true)
        }
        return true
    }

    func resetLiveFailover() {
        liveFailoverTask?.cancel()
        liveFailoverTask = nil
        liveFailoverTriedIdxs.removeAll()
        liveFailoverHops = 0
    }

    func toggleLiveReminder(channel: IPTVChannel, programme: IPTVProgramme) {
        let nowMs = Date().timeIntervalSince1970 * 1000
        var next = liveReminders.filter { $0.start > nowMs - 120_000 }
        if let existing = next.firstIndex(where: {
            let sameChannel = (!$0.chid.isEmpty && !channel.id.isEmpty) ? ($0.chid == channel.id) : ($0.idx == channel.idx)
            return sameChannel && abs($0.start - programme.start) < 60_000
        }) {
            next.remove(at: existing)
            showLiveZapToast("Reminder removed · \(programme.title)")
        } else {
            next.append(LiveShowReminder(idx: channel.idx, chid: channel.id, channelName: channel.name, title: programme.title, start: programme.start, stop: programme.stop))
            next.sort { $0.start < $1.start }
            if next.count > 20 { next = Array(next.prefix(20)) }
            showLiveZapToast("Reminder set · \(programme.title)")
        }
        liveReminders = next
        let serialized: [[String: Any]] = next.map {
            ["idx": $0.idx, "chid": $0.chid, "name": $0.channelName, "title": $0.title, "start": $0.start, "stop": $0.stop]
        }
        if let data = try? JSONSerialization.data(withJSONObject: serialized),
           let json = String(data: data, encoding: .utf8) {
            syncServerProfilePref(key: "liveReminders", value: json)
        }
    }

    func channelNumber(for idx: Int?) -> Int? {
        guard let idx else { return nil }
        let scoped = channels(inCategory: activeLiveZapCategory)
        let list = scoped.isEmpty ? iptvChannels : scoped
        if let pos = list.firstIndex(where: { $0.idx == idx }) { return pos + 1 }
        if let pos = iptvChannels.firstIndex(where: { $0.idx == idx }) { return pos + 1 }
        return nil
    }

    private func commitLiveDwell(force: Bool = false) {
        liveDwellTask?.cancel()
        liveDwellTask = nil
        guard let idx = liveDwellChannelIdx else { return }
        let elapsed = liveDwellStartedAt.map { Date().timeIntervalSince($0) } ?? 0
        if force || liveDwellIntentional || elapsed >= 3.0 {
            recordRecentLiveChannelIdx(idx)
        }
        liveDwellChannelIdx = nil
        liveDwellStartedAt = nil
        liveDwellIntentional = false
    }

    private func beginLiveDwell(for idx: Int, intentional: Bool) {
        if liveDwellChannelIdx == idx {
            if intentional { liveDwellIntentional = true }
            return
        }
        commitLiveDwell(force: false)
        liveDwellChannelIdx = idx
        liveDwellStartedAt = Date()
        liveDwellIntentional = intentional
        if !intentional {
            liveDwellTask = Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: 3_000_000_000)
                guard !Task.isCancelled, let self, self.liveDwellChannelIdx == idx else { return }
                self.liveDwellIntentional = true
            }
        }
    }

    func switchToPreviousIPTVChannel() {
        guard let target = recentOtherIPTVChannels.first else {
            showLiveZapToast("No previous channel yet")
            return
        }
        showLiveZapToast("↩ \(target.name)")
        liveZapTask?.cancel()
        liveZapTask = Task { @MainActor [weak self] in
            await self?.playIPTVChannel(target, fromZap: false)
        }
    }

    private func showLiveZapToast(_ message: String) {
        liveZapToast = message
        liveZapToastTask?.cancel()
        liveZapToastTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 1_800_000_000)
            guard !Task.isCancelled else { return }
            self?.liveZapToast = nil
        }
    }

    func playIPTVChannel(_ channel: IPTVChannel, zapScopeCategory: String? = nil, fromZap: Bool = false, fromFailover: Bool = false) async {
        guard let api, let origin = serverOrigin else { return }
        if !fromFailover { resetLiveFailover() }
        if let zapScopeCategory, !zapScopeCategory.isEmpty {
            activeLiveZapCategory = zapScopeCategory
        }
        beginLiveDwell(for: channel.idx, intentional: !fromZap)
        playbackStartTask?.cancel()
        isStartingPlayback = true
        errorBanner = nil
        activeLiveChannelIdx = channel.idx
        showLiveChannelBanner()
        // Ensure Now/Next EPG is populated for the Live TV player OSD strip.
        if iptvGuideByIdx[channel.idx] == nil {
            Task { @MainActor [weak self] in
                await self?.loadIPTVGuide(for: [channel])
            }
        }
        let showPending = activePlayback == nil
        let pending = TVPendingPlayback(
            title: channel.name,
            subtitle: channel.group ?? "Live TV",
            backdropURL: channel.logoURL(baseOrigin: origin),
            stage: "TUNING CHANNEL",
            isLive: true
        )
        if showPending {
            pendingPlayback = pending
        }
        let task = Task { @MainActor [weak self] in
            guard let self else { return }
            defer {
                if showPending && self.pendingPlayback?.id == pending.id {
                    self.pendingPlayback = nil
                }
                if self.activeLiveChannelIdx == channel.idx {
                    self.isStartingPlayback = false
                }
            }
            do {
                let resp = try await api.playIPTV(idx: channel.idx, cid: channel.id)
                guard !Task.isCancelled, self.activeLiveChannelIdx == channel.idx else { return }
                let urls = resp.orderedAppleURLs(baseOrigin: origin)
                guard !urls.isEmpty else {
                    if self.tryLiveDuplicateFailover(for: channel) { return }
                    self.showError("Live TV stream is unavailable.")
                    return
                }
                let req = TriboonPlaybackRequest(
                    title: channel.name,
                    subtitle: channel.group ?? "Live TV",
                    candidateURLs: urls,
                    isLive: true,
                    backdropURL: channel.logoURL(baseOrigin: origin)
                )
                self.audioPlayer.stop(saveProgress: true)
                self.clearPlaybackSideTasks()
                self.isLivePiP = false
                self.activePlayback = req
                self.activePlaybackContext = nil
                self.isPlayerFullScreen = true
                self.pendingPlayback = nil
                self.isStartingPlayback = false
                self.playback.load(req)
                self.startActivityLoop()
                self.reportPresenceNow(state: "watching", title: "Live TV", view: "livetv")
            } catch {
                if !Task.isCancelled {
                    if self.tryLiveDuplicateFailover(for: channel) { return }
                    self.showError(for: error)
                }
            }
        }
        playbackStartTask = task
        await task.value
    }

    func zapIPTV(direction: Int) {
        let scoped = channels(inCategory: activeLiveZapCategory)
        let all = channels(inCategory: "__all__")
        var list = scoped.count >= 2 ? scoped : all
        var curIndex = list.firstIndex(where: { $0.idx == activeLiveChannelIdx })
        if curIndex == nil && activeLiveZapCategory != "__all__" && all.count >= 2 {
            if let allIdx = all.firstIndex(where: { $0.idx == activeLiveChannelIdx }) {
                list = all
                curIndex = allIdx
                activeLiveZapCategory = "__all__"
            }
        }
        guard list.count >= 2 else { return }
        let step = direction >= 0 ? 1 : -1
        let nextIndex = ((curIndex ?? 0) + step + list.count) % list.count
        let target = list[nextIndex]
        activeLiveChannelIdx = target.idx
        showLiveZapToast("\(nextIndex + 1)/\(list.count) · \(target.name)")
        liveZapTask?.cancel()
        liveZapTask = Task { @MainActor [weak self] in
            await self?.playIPTVChannel(target, fromZap: true)
        }
    }

    // AVPlayer reports the HLS origin while preparing a resume, including a
    // keyframe earlier than the saved position. Only user seeks may go back.
    private func canSavePosition(_ pos: Double, for request: TriboonPlaybackRequest) -> Bool {
        guard !request.isLive, pos.isFinite, pos >= 5,
              playback.currentRequest?.id == request.id,
              playback.hasStartedRendering else { return false }
        return playback.hasSeeked || pos > max(request.startSeconds, request.startOffset)
    }

    // Menu can hide the controls without stopping playback. Save on that exit,
    // pause and app deactivation too, without refreshing Home on every tick.
    func checkpointPlayback() {
        guard let req = activePlayback, let key = req.watchKey, !playback.hasReachedEnd else { return }
        let pos = playback.currentTitleSeconds()
        guard canSavePosition(pos, for: req), abs(pos - lastCheckpointPosition) >= 0.5 else { return }
        lastSavedAt = Date()
        lastCheckpointPosition = pos
        saveWatchProgress(
            key: key, profileId: activeProfileId, pos: pos,
            dur: playback.currentDurationSeconds(), watched: false,
            playedSeconds: drainPlayedSeconds(), meta: req.watchMeta,
            refresh: false
        )
    }

    func stopPlayback(saveProgress: Bool = true, keepingPlayerOpen: Bool = false) {
        commitLiveDwell(force: false)
        hideLiveChannelBanner()
        playbackStartTask?.cancel()
        playbackStartTask = nil
        liveZapTask?.cancel()
        liveZapTask = nil
        resetLiveFailover()
        activeLiveChannelIdx = nil
        pendingPlayback = nil
        isStartingPlayback = false
        clearPlaybackSideTasks()
        stopActivityNow()
        isLivePiP = false
        if !keepingPlayerOpen { isPlayerFullScreen = false }
        let req = activePlayback
        let ctx = activePlaybackContext
        let pos = playback.currentTitleSeconds()
        let dur = playback.currentDurationSeconds()
        // Up Next stops the previous request after onEnded has saved it. Do not
        // replace that completion with a second, potentially durationless save.
        let alreadyFinished = playback.hasReachedEnd && !(dur > 60 && pos < dur * 0.85)
        let shouldSave = saveProgress && !alreadyFinished && req.map { canSavePosition(pos, for: $0) } == true
        let playedDelta = drainPlayedSeconds()
        let pid = activeProfileId
        playback.stop(notify: false)
        activePlayback = nil
        activePlaybackContext = nil
        activeTracks = nil
        onlineSubtitleVariants = []
        activeSubtitleId = "off"
        activeSubtitleLabel = "Off"
        activeSkipSegment = nil
        dismissedSkipKeys.removeAll()
        upNextCountdown = nil
        upNextDismissed = false
        if let sid = ctx?.sessionId, !sid.isEmpty, let api {
            Task { await api.stopPlaySession(sessionId: sid, keepPrepared: false) }
        }
        if shouldSave, let req, let key = req.watchKey {
            saveWatchProgress(
                key: key,
                profileId: pid,
                pos: pos,
                dur: dur,
                watched: dur > 60 && pos / dur >= 0.92,
                playedSeconds: playedDelta,
                meta: req.watchMeta,
                refresh: true
            )
        }
        if !keepingPlayerOpen { reportPresenceNow(state: "browsing", title: "", view: "home") }
    }

    private func drainPlayedSeconds() -> Double {
        if let last = lastPlayTickAt, playback.isPlaying {
            let delta = Date().timeIntervalSince(last)
            if delta > 0 && delta < 3600 {
                accumulatedPlayedSeconds += delta
            }
        }
        let out = accumulatedPlayedSeconds.rounded()
        accumulatedPlayedSeconds = 0
        lastPlayTickAt = nil
        return out
    }

    private func tryAutoAdvanceOnError(reason: String, atPos: Double, dur: Double) {
        guard let api, let origin = serverOrigin,
              let req = activePlayback, !req.isLive,
              let ctx = activePlaybackContext,
              let sid = ctx.sessionId, !sid.isEmpty,
              autoAdvanceAttempts < 3
        else {
            showError(reason.isEmpty ? "Playback could not start — try another source." : reason)
            stopPlayback(saveProgress: true)
            return
        }
        autoAdvanceAttempts += 1
        let attemptNum = autoAdvanceAttempts
        let resumeFrac = (dur > 30 && atPos > 5) ? min(0.96, atPos / dur) : 0
        showPlaybackToast("Trying next source (\(attemptNum)/3)…")
        autoAdvanceTask?.cancel()
        autoAdvanceTask = Task { @MainActor [weak self] in
            guard let self else { return }
            do {
                let resp = try await api.advanceSession(sessionId: sid, resumeFrac: resumeFrac, reason: reason)
                guard !Task.isCancelled, self.activePlayback?.id == req.id else { return }
                let urls = resp.appleCandidateURLs(baseOrigin: origin, startSeconds: atPos)
                guard let firstURL = urls.first else {
                    self.showError("No playable replacement source found.")
                    self.stopPlayback(saveProgress: true)
                    return
                }
                let isHLS = TriboonPlaybackCoordinator.isHLSURL(firstURL)
                let nextReq = TriboonPlaybackRequest(
                    title: req.title,
                    subtitle: req.subtitle,
                    candidateURLs: urls,
                    startSeconds: isHLS ? 0 : atPos,
                    startOffset: isHLS ? atPos : 0,
                    expectedDuration: resp.duration ?? req.expectedDuration,
                    isLive: false,
                    watchKey: req.watchKey,
                    watchMeta: req.watchMeta,
                    backdropURL: req.backdropURL,
                    sessionId: resp.sessionId ?? sid
                )
                let nextCtx = TVActivePlaybackContext(
                    mountId: resp.id,
                    streamToken: resp.streamToken,
                    sessionId: resp.sessionId ?? sid,
                    mediaType: ctx.mediaType,
                    tmdbId: ctx.tmdbId,
                    title: ctx.title,
                    year: ctx.year,
                    season: ctx.season,
                    episode: ctx.episode,
                    show: ctx.show,
                    seasonEpisodes: ctx.seasonEpisodes,
                    sourceKind: resp.sourceKind ?? resp.candidate?.sourceKind,
                    sourceLabel: resp.sourceLabel,
                    fileName: resp.name ?? resp.candidate?.name,
                    size: resp.size,
                    poster: ctx.poster,
                    pickKey: resp.candidate?.pickKey
                )
                self.beginActiveVODPlayback(req: nextReq, context: nextCtx, resetAutoAdvance: false)
            } catch {
                guard !Task.isCancelled else { return }
                self.showError(reason.isEmpty ? "No healthy source left for this title." : reason)
                self.stopPlayback(saveProgress: true)
            }
        }
    }

    private func wirePlaybackCallbacks() {
        playback.onProgress = { [weak self] pos, dur, _ in
            guard let self, let req = self.activePlayback, !req.isLive, req.watchKey != nil else { return }
            let now = Date()
            if self.playback.isPlaying {
                if let last = self.lastPlayTickAt {
                    let dt = now.timeIntervalSince(last)
                    if dt > 0 && dt <= 10 {
                        self.accumulatedPlayedSeconds += dt
                    }
                }
                self.lastPlayTickAt = now
            } else {
                self.lastPlayTickAt = nil
            }
            self.updateSkipAndUpNext(pos: pos, dur: dur)
            if now.timeIntervalSince(self.lastSavedAt) >= 10 {
                self.checkpointPlayback()
            }
        }
        playback.onEnded = { [weak self] pos, dur, _ in
            guard let self, let req = self.activePlayback else { return }
            let effDur = max(dur, req.expectedDuration)
            if !req.isLive && effDur > 60 && pos < effDur * 0.85 {
                self.tryAutoAdvanceOnError(reason: "Stream ended unexpectedly", atPos: pos, dur: effDur)
                return
            }
            let pid = self.activeProfileId
            let delta = self.drainPlayedSeconds()
            if !req.isLive, let key = req.watchKey {
                self.saveWatchProgress(
                    key: key,
                    profileId: pid,
                    pos: max(pos, dur),
                    dur: dur,
                    watched: true,
                    playedSeconds: delta,
                    meta: req.watchMeta,
                    refresh: true
                )
            }
            if !req.isLive, !self.upNextDismissed, self.activePlaybackContext?.nextEpisode != nil {
                if self.upNextTask == nil && self.upNextCountdown != nil {
                    self.playNextEpisodeNow()
                } else {
                    self.startPostPlaybackCountdown(seconds: 8)
                }
                return
            }
            self.stopPlayback(saveProgress: false)
        }
        playback.onError = { [weak self] msg, pos, dur, _ in
            guard let self else { return }
            if let req = self.activePlayback, !req.isLive {
                self.tryAutoAdvanceOnError(reason: msg, atPos: pos, dur: dur)
                return
            }
            if let liveIdx = self.activeLiveChannelIdx,
               let liveCh = self.iptvChannels.first(where: { $0.idx == liveIdx }),
               self.tryLiveDuplicateFailover(for: liveCh) {
                return
            }
            self.showError(msg.isEmpty ? "Live channel failed to load — try another channel." : msg)
            self.stopPlayback(saveProgress: false)
        }
    }

    private func nextWatchWriteSeq(for profileId: String) -> Int {
        let next = (watchWriteSeqByProfile[profileId] ?? 0) + 1
        watchWriteSeqByProfile[profileId] = next
        return next
    }

    private func saveWatchProgress(
        key: String,
        profileId: String,
        pos: Double,
        dur: Double,
        watched: Bool,
        playedSeconds: Double = 0,
        meta: WatchRowMeta?,
        refresh: Bool = false
    ) {
        guard let client = api else { return }
        let epoch = profileEpoch
        let watchSeq = nextWatchWriteSeq(for: profileId)
        let writerId = watchWriterId
        // Detach the save POST from watchRefreshTask so switching profiles or opening the picker
        // cannot cancel an outgoing watch save under the previous profile's proof (7th Audit §14).
        let saveTask = Task {
            try? await client.saveWatch(
                key: key,
                profileId: profileId,
                position: pos,
                duration: dur,
                watched: watched,
                playedSeconds: playedSeconds > 0 ? playedSeconds : nil,
                meta: meta,
                writerId: writerId,
                seq: watchSeq
            )
        }
        guard refresh else { return }
        watchReadRevision &+= 1
        watchRefreshTask?.cancel()
        watchRefreshTask = Task { @MainActor [weak self] in
            await saveTask.value
            guard let self, !Task.isCancelled, self.profileEpoch == epoch else { return }
            await self.refreshWatchRows()
        }
    }
}
