import AVFoundation
import SwiftUI
import TriboonCore
import UIKit
import WebKit

final class TriboonIOSAppDelegate: NSObject, UIApplicationDelegate {
    static var orientationLock: UIInterfaceOrientationMask = .allButUpsideDown

    func application(
        _ application: UIApplication,
        supportedInterfaceOrientationsFor window: UIWindow?
    ) -> UIInterfaceOrientationMask {
        Self.orientationLock
    }

    @MainActor
    static func enterPlayerLandscapeIfPhone() {
        guard UIDevice.current.userInterfaceIdiom == .phone else { return }
        orientationLock = .landscape
        applyGeometryUpdate(.landscapeRight)
    }

    @MainActor
    static func exitPlayerLandscapeIfPhone() {
        guard UIDevice.current.userInterfaceIdiom == .phone else { return }
        orientationLock = .portrait
        applyGeometryUpdate(.portrait)
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) {
            if orientationLock == .portrait {
                orientationLock = .allButUpsideDown
                notifyOrientationChange()
            }
        }
    }

    @MainActor
    private static func applyGeometryUpdate(_ mask: UIInterfaceOrientationMask) {
        notifyOrientationChange()
        for scene in UIApplication.shared.connectedScenes {
            guard let windowScene = scene as? UIWindowScene else { continue }
            windowScene.requestGeometryUpdate(.iOS(interfaceOrientations: mask)) { _ in }
        }
    }

    @MainActor
    private static func notifyOrientationChange() {
        for scene in UIApplication.shared.connectedScenes {
            guard let windowScene = scene as? UIWindowScene else { continue }
            for window in windowScene.windows {
                window.rootViewController?.setNeedsUpdateOfSupportedInterfaceOrientations()
                window.rootViewController?.presentedViewController?.setNeedsUpdateOfSupportedInterfaceOrientations()
            }
        }
    }
}

@main
struct TriboonIOSApp: App {
    @UIApplicationDelegateAdaptor(TriboonIOSAppDelegate.self) private var appDelegate
    @StateObject private var session = IOSSessionController()

    init() {
        URLCache.shared = URLCache(
            memoryCapacity: 64 * 1024 * 1024,
            diskCapacity: 256 * 1024 * 1024
        )
        // Configure playback audio session upfront so WKWebView <audio> (Audiobooks & Music)
        // stays audible even with the iPhone silent switch flipped and supports background playback.
        try? AVAudioSession.sharedInstance().setCategory(
            .playback,
            mode: .default,
            options: [.allowAirPlay, .allowBluetoothA2DP]
        )
    }

    var body: some Scene {
        WindowGroup {
            Group {
                if let serverOrigin = session.serverOrigin, !session.isChangingServer {
                    TriboonShellView(session: session, serverOrigin: serverOrigin)
                } else {
                    ConnectView(session: session)
                }
            }
            .preferredColorScheme(.dark)
            .onOpenURL { url in
                session.handleDeepLink(url)
            }
        }
    }
}

@MainActor
final class IOSSessionController: ObservableObject {
    private static let savedServerKey = "triboon.savedServerOrigin"

    @Published var serverOrigin: String?
    @Published fileprivate(set) var activePlayback: TriboonPlaybackRequest?
    /// Set while the page cannot be opened: the HTTP status, or 0 for no answer.
    @Published var webLoadStatus: Int?
    /// Nothing has arrived for a moment: show that the app is waiting instead of an empty screen.
    @Published var isPageSlow = false
    /// The connect form is open over a saved server that does not answer; nothing is forgotten yet.
    @Published var isChangingServer = false
    @Published var reloadToken = UUID()
    @Published var playerToastText: String?
    @Published var liveFavorite: Bool = false
    @Published var isPiPActive: Bool = false
    @Published var hasNextEpisode: Bool = false
    @Published var subtitleChoices: [BridgeSubtitleChoice] = []
    @Published var activeSubtitleRel: String = ""
    @Published var subtitleShift: Double = 0
    @Published var subtitleSize: String = "M"
    @Published var audioChoices: [BridgeAudioChoice] = []
    @Published var otherVersions: [BridgeVersionChoice] = []
    @Published var episodeChoices: [BridgeEpisodeChoice] = []
    @Published var upNext: BridgeUpNextState?
    @Published var skipSegments: [SkipSegment] = []
    @Published var usedSkipKeys: Set<String> = []
    @Published var liveEpgProgrammes: [IPTVProgramme] = []
    @Published var liveChannels: [BridgeLiveChannelChoice] = []

    private var toastTask: Task<Void, Never>?
    private var errorCloseTask: Task<Void, Never>?
    private var lastPresentedPlayback: TriboonPlaybackRequest?
    private var pendingDeepLinkJSON: String?
    private var pageSettled = false
    private var pageStarted = false

    var hasUnclosedPlayback: Bool { lastPresentedPlayback != nil }
    private let mediaSession = IOSMediaSessionController()
    private let voiceSearch = IOSVoiceSearchController()

    let playback = TriboonPlaybackCoordinator()
    var evaluateJS: ((String) -> Void)?

    var appVersionString: String {
        Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "3.5.13"
    }

    var buildNumberInt: Int {
        Int(Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "0") ?? 0
    }

    init() {
        if let saved = UserDefaults.standard.string(forKey: Self.savedServerKey),
           let normalized = try? TriboonServerURL.normalizeServer(saved) {
            self.serverOrigin = normalized
        }
        mediaSession.configure(
            onTransport: { [weak self] action in
                self?.emitPlayerEvent(["type": "music_transport", "action": action])
            },
            onSeek: { [weak self] seconds in
                self?.emitPlayerEvent(["type": "music_seek", "seconds": seconds])
            }
        )
        wirePlaybackEvents()
    }

    /// `approved`: the plain http address the person just said yes to. The saved one had its yes before.
    func connect(to rawInput: String, approved: String? = nil) async throws {
        let (normalized, _) = try await TriboonAPIClient.findServer(rawInput, approved: approved ?? serverOrigin)
        try Task.checkCancellation() // Back was pressed while the server was being checked
        if let old = serverOrigin, old != normalized {
            forgetServer()
            // Finished before the new page loads, so its own first saves are not removed.
            await WKWebsiteDataStore.default().removeData(
                ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(),
                modifiedSince: .distantPast
            )
        }
        UserDefaults.standard.set(normalized, forKey: Self.savedServerKey)
        webLoadStatus = nil
        isChangingServer = false
        serverOrigin = normalized
        startPageLoad()
    }

    /// WebKit can stay silent far longer than its own time limit while the network swallows the
    /// request. After a moment without a page, ask the server directly. The page keeps loading: if
    /// it does open, `pageOpened` takes the screen down again.
    func watchPageLoad(origin: String) async {
        try? await Task.sleep(nanoseconds: 2_500_000_000)
        guard !Task.isCancelled, !pageStarted, !pageSettled, webLoadStatus == nil else { return }
        isPageSlow = true
        let status = await TriboonConnection.probe(origin: origin)
        guard !Task.isCancelled, !pageStarted, !pageSettled else { return }
        if TriboonConnection.serverIsAway(status) {
            webLoadStatus = status
            return
        }
        // It answers, but no page comes, for example when it sends the app to another address.
        try? await Task.sleep(nanoseconds: 15_000_000_000)
        guard !Task.isCancelled, !pageStarted, !pageSettled else { return }
        webLoadStatus = 0
    }

    /// Reset together with the new page, not in the task that watches it: a fast page can begin first.
    private func startPageLoad() {
        pageStarted = false
        pageSettled = false
        isPageSlow = false
        reloadToken = UUID()
    }

    func pageBegan() {
        pageStarted = true
        isPageSlow = false
    }

    /// Loads the page again under the connection screen and returns once it opened or failed.
    func reopenPage() async {
        startPageLoad()
        for _ in 0..<100 where !pageSettled {
            try? await Task.sleep(nanoseconds: 300_000_000)
            if Task.isCancelled { return }
        }
    }

    func pageOpened() {
        pageSettled = true
        isPageSlow = false
        webLoadStatus = nil
    }

    func pageFailed(status: Int) {
        pageSettled = true
        webLoadStatus = status
    }

    func changeServer() {
        forgetServer()
        WKWebsiteDataStore.default().removeData(
            ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(),
            modifiedSince: .distantPast
        ) {}
    }

    private func forgetServer() {
        closeActivePlayback(ended: false, notifyWeb: false)
        mediaSession.stop()
        voiceSearch.stop(deliverResult: false)
        toastTask?.cancel()
        toastTask = nil
        playerToastText = nil
        evaluateJS = nil
        UserDefaults.standard.removeObject(forKey: Self.savedServerKey)
        URLCache.shared.removeAllCachedResponses()
        webLoadStatus = nil
        isChangingServer = false
        serverOrigin = nil
    }

    func startVodPlayback(_ payload: BridgeVodPayload) {
        guard let origin = serverOrigin else { return }
        var urls: [URL] = []
        if let primary = TriboonServerURL.sanitizeMediaURL(payload.url, baseOrigin: origin, requireSameOrigin: true) {
            urls.append(primary)
        }
        if let remux = TriboonServerURL.sanitizeMediaURL(payload.remuxUrl, baseOrigin: origin, requireSameOrigin: true),
           !urls.contains(remux) {
            urls.append(remux)
        }
        if let transcode = TriboonServerURL.sanitizeMediaURL(payload.transcodeUrl, baseOrigin: origin, requireSameOrigin: true),
           !urls.contains(transcode) {
            urls.append(transcode)
        }
        guard !urls.isEmpty else {
            emitPlayerEvent([
                "type": "error",
                "message": "Video URL is invalid",
                "position": payload.startOffset ?? payload.start ?? 0,
                "duration": payload.duration ?? 0,
                "playbackToken": payload.playbackToken ?? 0,
            ])
            return
        }
        errorCloseTask?.cancel()
        errorCloseTask = nil
        mediaSession.stop()
        let rawSubtitleURL = TriboonServerURL.sanitizeMediaURL(payload.subtitleUrl, baseOrigin: origin, requireSameOrigin: true)
        let strippedSub = rawSubtitleURL.map { TriboonPlaybackCoordinator.stripShiftQueryParam(from: $0) }
        let subtitleURL = strippedSub?.url
        let backdropURL = TriboonServerURL.sanitizeMediaURL(payload.backdropUrl, baseOrigin: origin, requireSameOrigin: false)
        hasNextEpisode = payload.hasNext == true
        subtitleChoices = payload.subtitleChoices ?? []
        activeSubtitleRel = payload.subtitleRel ?? ""
        subtitleShift = payload.subtitleShift ?? strippedSub?.shift ?? 0
        let sz = (payload.subtitleSize ?? "M").uppercased()
        subtitleSize = ["S", "M", "L"].contains(sz) ? sz : "M"
        audioChoices = payload.audioChoices ?? []
        otherVersions = []
        episodeChoices = (payload.episodeChoices ?? []).filter { $0.index >= 0 }
        upNext = nil
        skipSegments = []
        usedSkipKeys = []
        liveEpgProgrammes = []
        let req = TriboonPlaybackRequest(
            title: payload.title ?? "Triboon",
            subtitle: payload.episodeLabel ?? payload.source ?? "",
            candidateURLs: urls,
            startSeconds: payload.start ?? 0,
            startFraction: payload.startFraction ?? 0,
            startOffset: payload.startOffset ?? 0,
            expectedDuration: payload.duration ?? 0,
            isLive: false,
            playbackToken: payload.playbackToken ?? 0,
            subtitleURL: subtitleURL,
            backdropURL: backdropURL
        )
        activePlayback = req
        lastPresentedPlayback = req
        playback.load(req)
        if subtitleShift != 0 {
            playback.setSubtitleShift(subtitleShift)
        }
    }

    func startLivePlayback(_ payload: BridgeLivePayload) {
        guard let origin = serverOrigin else { return }
        let urls = payload.candidateURLs(baseOrigin: origin)
        guard !urls.isEmpty else {
            emitPlayerEvent(["type": "live_error", "message": "Live TV URL is invalid"])
            return
        }
        errorCloseTask?.cancel()
        errorCloseTask = nil
        mediaSession.stop()
        liveEpgProgrammes = []
        if let chs = payload.channels, !chs.isEmpty {
            liveChannels = chs
        }
        let isCatchup = payload.catchup == true || urls.first.map({ $0.path.contains("/api/iptv/catchup-") }) ?? false
        let req = TriboonPlaybackRequest(
            title: payload.title ?? "Live TV",
            subtitle: payload.source ?? "",
            candidateURLs: urls,
            isLive: true,
            isCatchup: isCatchup
        )
        activePlayback = req
        lastPresentedPlayback = req
        playback.load(req)
    }

    func closeActivePlayback(ended: Bool = false, notifyWeb: Bool = true) {
        let wasRequest = activePlayback ?? lastPresentedPlayback
        lastPresentedPlayback = nil
        let pos = playback.currentTitleSeconds()
        let dur = playback.currentDurationSeconds()
        toastTask?.cancel()
        toastTask = nil
        errorCloseTask?.cancel()
        errorCloseTask = nil
        playerToastText = nil
        isPiPActive = false
        hasNextEpisode = false
        subtitleChoices = []
        activeSubtitleRel = ""
        subtitleShift = 0
        subtitleSize = "M"
        audioChoices = []
        otherVersions = []
        episodeChoices = []
        upNext = nil
        skipSegments = []
        usedSkipKeys = []
        liveEpgProgrammes = []
        liveChannels = []
        playback.stop(notify: false)
        activePlayback = nil
        guard notifyWeb, let req = wasRequest else { return }
        if req.isLive {
            emitPlayerEvent(["type": "live_closed"])
        } else {
            emitPlayerEvent([
                "type": "closed",
                "position": pos,
                "duration": dur,
                "ended": ended,
                "playbackToken": req.playbackToken,
            ])
        }
    }

    func handleControl(action: String, payload: [String: Any]) {
        switch action {
        case "close":
            closeActivePlayback(ended: false, notifyWeb: true)
        case "play":
            playback.player.play()
        case "pause":
            playback.player.pause()
        case "toggle":
            playback.togglePlayPause()
        case "seek_absolute":
            if let sec = payload["seconds"] as? Double {
                playback.seek(toTitleSeconds: sec)
            }
        case "seek_relative":
            if let sec = payload["seconds"] as? Double {
                playback.seek(by: sec)
            }
        default:
            break
        }
    }

    private func wirePlaybackEvents() {
        playback.onReady = { [weak self] pos, dur, token in
            guard let self, let req = self.activePlayback else { return }
            if req.isLive {
                self.emitPlayerEvent(["type": "live_ready"])
            } else {
                self.emitPlayerEvent(["type": "ready", "position": pos, "duration": dur, "playbackToken": token])
                self.emitPlayerEvent(["type": "playing", "position": pos, "duration": dur, "playbackToken": token])
            }
        }
        playback.onProgress = { [weak self] pos, dur, token in
            guard let self, let req = self.activePlayback, !req.isLive else { return }
            self.emitPlayerEvent(["type": "progress", "position": pos, "duration": dur, "playbackToken": token])
        }
        playback.onEnded = { [weak self] pos, dur, token in
            guard let self, let req = self.activePlayback else { return }
            if req.isLive {
                self.closeActivePlayback(ended: false, notifyWeb: true)
            } else {
                let endedId = req.id
                self.emitPlayerEvent(["type": "ended", "position": pos, "duration": dur, "playbackToken": token])
                self.errorCloseTask?.cancel()
                self.errorCloseTask = Task { @MainActor [weak self] in
                    try? await Task.sleep(nanoseconds: 3_500_000_000)
                    guard let self, !Task.isCancelled, self.activePlayback?.id == endedId, self.upNext == nil else { return }
                    self.closeActivePlayback(ended: true, notifyWeb: false)
                }
            }
        }
        playback.onError = { [weak self] msg, pos, dur, token in
            guard let self, let req = self.activePlayback else { return }
            if req.isLive {
                self.emitPlayerEvent(["type": "live_error", "message": msg])
                self.lastPresentedPlayback = nil
                self.activePlayback = nil
                self.playback.stop(notify: false)
            } else {
                // Keep the player surface open briefly so web autoAdvance can swap to the next healthy NZB
                // without flashing back to the WebView. Close cleanly if no replacement arrives within 3.5s.
                let failedId = req.id
                self.emitPlayerEvent(["type": "error", "message": msg, "position": pos, "duration": dur, "playbackToken": token])
                self.errorCloseTask?.cancel()
                self.errorCloseTask = Task { @MainActor [weak self] in
                    try? await Task.sleep(nanoseconds: 3_500_000_000)
                    guard let self, !Task.isCancelled, self.activePlayback?.id == failedId else { return }
                    self.closeActivePlayback(ended: false, notifyWeb: false)
                }
            }
        }
    }

    func showPlayerToast(_ message: String) {
        let clean = message.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return }
        playerToastText = clean
        toastTask?.cancel()
        toastTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 1_800_000_000)
            guard !Task.isCancelled else { return }
            self?.playerToastText = nil
        }
    }

    func zapLive(_ direction: Int) {
        emitPlayerEvent(["type": "live_zap", "direction": direction >= 0 ? 1 : -1])
    }

    func selectLiveChannel(_ idx: Int, chid: String? = nil) {
        let resolvedChid = chid ?? liveChannels.first(where: { $0.idx == idx })?.chid
        liveChannels = liveChannels.map {
            let isCurrent = (resolvedChid?.isEmpty == false && $0.chid?.isEmpty == false)
                ? $0.chid == resolvedChid
                : $0.idx == idx
            return BridgeLiveChannelChoice(idx: $0.idx, chid: $0.chid, name: $0.name, group: $0.group, fav: $0.fav, current: isCurrent)
        }
        var payload: [String: Any] = ["type": "live_select", "idx": idx]
        if let resolvedChid, !resolvedChid.isEmpty { payload["chid"] = resolvedChid }
        emitPlayerEvent(payload)
    }

    func notifyLivePiPGuide(open: Bool) {
        emitPlayerEvent(["type": open ? "live_guide" : "guide_closed"])
    }

    func updateMusicSession(_ payload: BridgeMusicSessionPayload) {
        guard let origin = serverOrigin else { return }
        mediaSession.update(payload, baseOrigin: origin)
    }

    func stopMusicSession() {
        mediaSession.stop()
    }

    func startVoiceSearch() {
        mediaSession.invalidateAudioSession()
        voiceSearch.start { [weak self] transcript in
            self?.mediaSession.invalidateAudioSession()
            self?.emitPlayerEvent(["type": "voice_result", "text": transcript])
        }
    }

    func stopVoiceSearch() {
        voiceSearch.stop(deliverResult: true)
        mediaSession.invalidateAudioSession()
    }

    func toggleLiveFavorite() {
        let next = !liveFavorite
        liveFavorite = next
        emitPlayerEvent(["type": "live_fav", "on": next])
    }

    func applyActiveSubtitle(rel: String, urlString: String, shift: Double?) {
        activeSubtitleRel = rel
        guard !rel.isEmpty, let origin = serverOrigin,
              let rawURL = TriboonServerURL.sanitizeMediaURL(urlString, baseOrigin: origin, requireSameOrigin: true)
        else {
            let effShift = shift ?? 0
            subtitleShift = effShift
            playback.setSubtitleShift(effShift)
            playback.clearSidecarSubtitles()
            return
        }
        let stripped = TriboonPlaybackCoordinator.stripShiftQueryParam(from: rawURL)
        let effShift = shift ?? stripped.shift ?? 0
        subtitleShift = effShift
        playback.setSubtitleShift(effShift)
        playback.loadSidecarSubtitles(from: stripped.url)
    }

    func selectSubtitleChoice(_ choice: BridgeSubtitleChoice?) {
        guard let req = activePlayback else { return }
        let pos = playback.currentTitleSeconds()
        let dur = playback.currentDurationSeconds()
        guard let choice else {
            activeSubtitleRel = ""
            subtitleShift = 0
            playback.clearSidecarSubtitles()
            emitPlayerEvent(["type": "subtitle_select", "rel": "", "position": pos, "duration": dur, "playbackToken": req.playbackToken])
            return
        }
        if let action = choice.action, !action.isEmpty {
            if action == "more" || action == "show_all" {
                emitPlayerEvent(["type": "subtitle_show_all", "position": pos, "duration": dur, "playbackToken": req.playbackToken])
            } else if action == "versions" {
                emitPlayerEvent(["type": "subtitle_versions", "lang": choice.lang ?? "", "position": pos, "duration": dur, "playbackToken": req.playbackToken])
            }
            return
        }
        let rel = choice.rel ?? ""
        activeSubtitleRel = rel
        let rawURL = serverOrigin.flatMap { TriboonServerURL.sanitizeMediaURL(choice.url, baseOrigin: $0, requireSameOrigin: true) }
        let stripped = rawURL.map { TriboonPlaybackCoordinator.stripShiftQueryParam(from: $0) }
        let shift = choice.shift ?? stripped?.shift ?? 0
        subtitleShift = shift
        playback.setSubtitleShift(shift)
        if let cleanURL = stripped?.url {
            playback.loadSidecarSubtitles(from: cleanURL)
        }
        emitPlayerEvent(["type": "subtitle_select", "rel": rel, "position": pos, "duration": dur, "playbackToken": req.playbackToken])
    }

    func adjustSubtitleShift(delta: Double) {
        guard let req = activePlayback else { return }
        let next = ((subtitleShift + delta) * 10).rounded() / 10
        subtitleShift = next
        playback.setSubtitleShift(next)
        emitPlayerEvent(["type": "subtitle_shift", "shift": next, "playbackToken": req.playbackToken])
    }

    func selectAudioChoice(_ index: Int) {
        guard let req = activePlayback else { return }
        emitPlayerEvent([
            "type": "audio_select",
            "index": index,
            "position": playback.currentTitleSeconds(),
            "duration": playback.currentDurationSeconds(),
            "playbackToken": req.playbackToken,
        ])
    }

    func selectOtherVersion(_ pickKey: String) {
        guard let req = activePlayback else { return }
        emitPlayerEvent([
            "type": "other_version",
            "pickKey": pickKey,
            "position": playback.currentTitleSeconds(),
            "duration": playback.currentDurationSeconds(),
            "playbackToken": req.playbackToken,
        ])
    }

    func selectEpisode(_ index: Int) {
        guard let req = activePlayback else { return }
        upNext = nil
        emitPlayerEvent([
            "type": "episode_select",
            "index": index,
            "position": playback.currentTitleSeconds(),
            "duration": playback.currentDurationSeconds(),
            "playbackToken": req.playbackToken,
        ])
    }

    func playNextEpisode() {
        guard let req = activePlayback else { return }
        upNext = nil
        emitPlayerEvent([
            "type": "next_episode",
            "position": playback.currentTitleSeconds(),
            "duration": playback.currentDurationSeconds(),
            "playbackToken": req.playbackToken,
        ])
    }

    func setUpNext(_ state: BridgeUpNextState?) {
        upNext = state
        if state != nil {
            errorCloseTask?.cancel()
            errorCloseTask = nil
        }
    }

    func playUpNext() {
        upNext = nil
        emitPlayerEvent(["type": "up_next_play"])
    }

    func dismissUpNext() {
        upNext = nil
        emitPlayerEvent(["type": "up_next_dismiss"])
    }

    func setSkipSegments(_ segments: [SkipSegment]) {
        skipSegments = segments.filter { $0.startSec >= 0 && $0.endSec > $0.startSec }
        usedSkipKeys = []
    }

    func skipKey(for seg: SkipSegment) -> String {
        "\(seg.kind):\(Int(seg.startSec.rounded())):\(Int(seg.endSec.rounded()))"
    }

    func activeSkipSegment(at seconds: Double) -> SkipSegment? {
        guard let req = activePlayback, !req.isLive, seconds.isFinite, seconds >= 0 else { return nil }
        for seg in skipSegments {
            if seconds >= seg.startSec && seconds < seg.endSec - 1 && !usedSkipKeys.contains(skipKey(for: seg)) {
                return seg
            }
        }
        return nil
    }

    func dismissActiveSkipSegment() {
        guard let seg = activeSkipSegment(at: playback.currentTitleSeconds()) else { return }
        usedSkipKeys.insert(skipKey(for: seg))
        objectWillChange.send()
    }

    func skipActiveSegment() {
        guard let seg = activeSkipSegment(at: playback.currentTitleSeconds()) else { return }
        usedSkipKeys.insert(skipKey(for: seg))
        if seg.kind == "credits" && hasNextEpisode {
            playNextEpisode()
            return
        }
        let dur = playback.currentDurationSeconds()
        let target = dur > 2 ? min(max(0, dur - 2), seg.endSec) : seg.endSec
        playback.seek(toTitleSeconds: target)
    }

    func emitPlayerEvent(_ event: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: event),
              let json = String(data: data, encoding: .utf8)
        else { return }
        evaluateJS?("window.__triboonApplePlayerEvent && window.__triboonApplePlayerEvent(\(json));")
    }

    func handleDeepLink(_ url: URL) {
        guard url.scheme?.lowercased() == "triboon" else { return }
        let host = (url.host ?? "").lowercased()
        let comps = URLComponents(url: url, resolvingAgainstBaseURL: false)
        var payload: [String: Any] = [:]
        if host == "title" {
            let parts = url.pathComponents.filter { $0 != "/" }
            if parts.count >= 2, (parts[0] == "movie" || parts[0] == "tv"), let tid = Int(parts[1]), tid > 0 {
                payload = ["action": "open", "mediaType": parts[0], "tmdbId": tid]
            }
        } else if host == "play" || host == "open" {
            if let key = comps?.queryItems?.first(where: { $0.name == "key" })?.value?.trimmingCharacters(in: .whitespacesAndNewlines), !key.isEmpty {
                payload = ["action": host, "key": String(key.prefix(120))]
            } else if let q = comps?.queryItems?.first(where: { $0.name == "q" })?.value?.trimmingCharacters(in: .whitespacesAndNewlines), !q.isEmpty {
                payload = ["action": host, "query": String(q.prefix(120))]
            }
        } else if host == "search" {
            if let q = comps?.queryItems?.first(where: { $0.name == "q" })?.value?.trimmingCharacters(in: .whitespacesAndNewlines), !q.isEmpty {
                payload = ["action": "search", "query": String(q.prefix(120))]
            }
        } else if host == "live" {
            if let ch = comps?.queryItems?.first(where: { $0.name == "channel" || $0.name == "q" })?.value?.trimmingCharacters(in: .whitespacesAndNewlines), !ch.isEmpty {
                payload = ["action": "live", "channel": String(ch.prefix(100))]
            }
        }
        guard !payload.isEmpty,
              let data = try? JSONSerialization.data(withJSONObject: payload),
              let json = String(data: data, encoding: .utf8) else { return }
        pendingDeepLinkJSON = json
        flushPendingDeepLink()
    }

    func flushPendingDeepLink() {
        guard let json = pendingDeepLinkJSON, let eval = evaluateJS else { return }
        pendingDeepLinkJSON = nil
        if activePlayback != nil { closeActivePlayback(ended: false, notifyWeb: true) }
        eval("window.__triboonDeepLink && window.__triboonDeepLink(\(json));")
    }
}

struct TriboonShellView: View {
    @ObservedObject var session: IOSSessionController
    let serverOrigin: String

    // Replacing an Identifiable cover dismisses the old episode and can write nil
    // over its successor. Present once and let the surface observe request changes.
    private var playerPresented: Binding<Bool> {
        let presentedID = session.activePlayback?.id
        return Binding(
            get: { session.activePlayback != nil },
            set: { presented in
                guard !presented, let presentedID, !session.isPiPActive,
                      session.activePlayback?.id == presentedID else { return }
                // System dismissal finishes in onDismiss. Keep the last request there
                // until the final clock has been sent back to the web player.
                session.activePlayback = nil
            }
        )
    }

    var body: some View {
        ZStack {
            Color(red: 11 / 255, green: 8 / 255, blue: 18 / 255)
                .ignoresSafeArea()

            TriboonWebView(session: session, serverOrigin: serverOrigin)
                .id(session.reloadToken)
                .ignoresSafeArea()

            if session.isPageSlow && session.webLoadStatus == nil {
                VStack(spacing: 20) {
                    Image("TriboonWordmark")
                        .resizable()
                        .scaledToFit()
                        .frame(height: 34)
                        .accessibilityLabel("Triboon")
                    ProgressView().tint(.white)
                }
            }

            if let status = session.webLoadStatus {
                TriboonConnectionView(
                    origin: serverOrigin,
                    status: status,
                    onAnswered: { await session.reopenPage() },
                    onChangeServer: { session.isChangingServer = true }
                )
            }
        }
        .task(id: session.reloadToken) { await session.watchPageLoad(origin: serverOrigin) }
        .fullScreenCover(isPresented: playerPresented, onDismiss: {
            if !session.isPiPActive && session.activePlayback == nil && session.hasUnclosedPlayback {
                session.closeActivePlayback(ended: false, notifyWeb: true)
            }
        }) {
            IOSPlaybackSurface(session: session)
        }
    }
}

private struct IOSPlaybackSurface: View {
    @ObservedObject var session: IOSSessionController

    var body: some View {
        if let request = session.activePlayback {
            ApplePlayerView(session: session, request: request)
                .ignoresSafeArea()
        }
    }
}
