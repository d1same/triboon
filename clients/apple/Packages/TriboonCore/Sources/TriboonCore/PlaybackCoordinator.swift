import AVFoundation
import Foundation

/// Describes the active native playback request (VOD or Live TV) across both iOS/iPadOS and tvOS.
public struct TriboonPlaybackRequest: Identifiable, Equatable, Sendable {
    public let id = UUID()
    public let title: String
    public let subtitle: String
    public let candidateURLs: [URL]
    public let startSeconds: Double
    public let startFraction: Double
    public let startOffset: Double
    public let expectedDuration: Double
    public let isLive: Bool
    public let isCatchup: Bool
    public let playbackToken: Int
    public let watchKey: String?
    public let watchMeta: WatchRowMeta?
    public let subtitleURL: URL?
    public let backdropURL: URL?
    public let sessionId: String?

    public init(
        title: String,
        subtitle: String = "",
        candidateURLs: [URL],
        startSeconds: Double = 0,
        startFraction: Double = 0,
        startOffset: Double = 0,
        expectedDuration: Double = 0,
        isLive: Bool = false,
        isCatchup: Bool = false,
        playbackToken: Int = 0,
        watchKey: String? = nil,
        watchMeta: WatchRowMeta? = nil,
        subtitleURL: URL? = nil,
        backdropURL: URL? = nil,
        sessionId: String? = nil
    ) {
        self.title = title
        self.subtitle = subtitle
        self.candidateURLs = candidateURLs
        self.startSeconds = max(0, startSeconds)
        self.startFraction = (startFraction.isFinite && startFraction > 0 && startFraction < 0.96) ? startFraction : 0
        self.startOffset = max(0, startOffset)
        self.expectedDuration = max(0, expectedDuration)
        self.isLive = isLive
        self.isCatchup = isCatchup || candidateURLs.first.map({ $0.path.contains("/api/iptv/catchup-") }) ?? false
        self.playbackToken = playbackToken
        self.watchKey = watchKey
        self.watchMeta = watchMeta
        self.subtitleURL = subtitleURL
        self.backdropURL = backdropURL
        self.sessionId = sessionId
    }
}

public struct MediaTrackOption: Identifiable, Hashable, Sendable {
    public let id: String
    public let title: String
    public let language: String?
    public let isSelected: Bool

    public init(id: String, title: String, language: String? = nil, isSelected: Bool = false) {
        self.id = id
        self.title = title
        self.language = language
        self.isSelected = isSelected
    }
}

// /api/filesub exposes only the Matroska cues scanned so far. Use the
// title clock, including HLS offsets, and never poll a paused title.
struct FileSubtitleWindow {
    private let url: URL
    private var previous: Double?

    init?(_ url: URL) {
        guard url.path.contains("/api/filesub/") else { return nil }
        self.url = url
    }

    mutating func request(at seconds: Double, loadedThrough: Double = 0, seeking: Bool = false) -> URL? {
        guard seconds.isFinite, seconds >= 0 else { return nil }
        if let previous {
            if abs(seconds - previous) < 1 { return nil }
            if !seeking && seconds >= previous {
                guard seconds - previous >= 6, loadedThrough < seconds + 15 else { return nil }
            }
        }
        guard var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return nil }
        var items = (parts.queryItems ?? []).filter { $0.name != "at" }
        items.append(URLQueryItem(name: "at", value: String(seconds.rounded())))
        parts.queryItems = items
        previous = seconds
        return parts.url
    }
}

private struct SidecarSubtitleCue: Sendable {
    let start: Double
    let end: Double
    let text: String
}

/// Pluggable player engine identifier so VLCKit Direct Play can be enabled alongside Apple's AVPlayer.
public enum ApplePlayerEngineKind: String, Sendable {
    case avplayer
    case vlckit
}

/// Shared AVPlayer session manager with automatic candidate fallback, AirPlay, resume seeking, and progress callbacks.
@MainActor
public final class TriboonPlaybackCoordinator: ObservableObject {
    public let player = AVPlayer()
    private let videoLayers = NSHashTable<AVPlayerLayer>.weakObjects()
    @Published public private(set) var currentRequest: TriboonPlaybackRequest?
    @Published public private(set) var isPlaying = false
    @Published public private(set) var isBuffering = false
    @Published public private(set) var hasStartedRendering = false
    public private(set) var hasReachedEnd = false
    public private(set) var hasSeeked = false
    @Published public private(set) var currentSeconds: Double = 0
    @Published public private(set) var totalDurationSeconds: Double = 0
    @Published public private(set) var lastError: String?
    @Published public private(set) var activeSubtitleText: String?
    @Published public private(set) var hasLoadedSidecarSubtitles = false
    @Published public private(set) var sidecarSyncStatus: String?
    @Published public private(set) var sidecarSyncShiftMs: Double?
    @Published public private(set) var playbackRate: Float = 1.0

    private var candidateIndex = 0
    private var activeStartOffset: Double = 0
    private var pendingStartFraction: Double = 0
    private var pendingExactLocalSeek: Double?
    private var pendingHLSURL: URL?
    private var pendingHLSTargetSeconds: Double?
    private var hlsLoadGen: Int = 0
    private var hlsPreflightTask: Task<Void, Never>?
    private var activeCandidateURL: URL?
    private var statusObserver: NSKeyValueObservation?
    private var timeControlObserver: NSKeyValueObservation?
    private var timeObserver: Any?
    private var endObserver: NSObjectProtocol?
    private var failToEndObserver: NSObjectProtocol?
    private var didInitialSeek = false
    private var didReportReady = false
    private var resumePositionOnFailover: Double = 0
    private var subtitleCues: [SidecarSubtitleCue] = []
    private var subtitleMaxCueDuration: Double = 30
    private var subtitleShiftSeconds: Double = 0
    private var subtitleTask: Task<Void, Never>?
    private var fileSubtitleWindow: FileSubtitleWindow?
    private var watchdogTask: Task<Void, Never>?
    private var durationOverride: Double = 0
    private var lastProgressEmit = Date.distantPast
    private var audioSessionActive = false

    private nonisolated static let vttTagRegex = try! NSRegularExpression(pattern: #"<[^>]+>"#)

    public var onReady: ((Double, Double, Int) -> Void)?
    public var onProgress: ((Double, Double, Int) -> Void)?
    public var onEnded: ((Double, Double, Int) -> Void)?
    public var onError: ((String, Double, Double, Int) -> Void)?

    public init() {
        player.allowsExternalPlayback = true
        #if os(iOS)
        player.usesExternalPlaybackWhileExternalScreenIsActive = true
        #endif
    }

    deinit {
        subtitleTask?.cancel()
        hlsPreflightTask?.cancel()
        watchdogTask?.cancel()
        statusObserver?.invalidate()
        timeControlObserver?.invalidate()
        if let timeObserver {
            player.removeTimeObserver(timeObserver)
        }
        if let endObserver {
            NotificationCenter.default.removeObserver(endObserver)
        }
        if let failToEndObserver {
            NotificationCenter.default.removeObserver(failToEndObserver)
        }
    }

    public func attachVideoLayer(_ layer: AVPlayerLayer) {
        videoLayers.add(layer)
        layer.player = currentRequest == nil ? nil : player
    }

    public func detachVideoLayer(_ layer: AVPlayerLayer) {
        videoLayers.remove(layer)
        if layer.player === player { layer.player = nil }
    }

    public func load(_ request: TriboonPlaybackRequest) {
        stop(notify: false)
        guard !request.candidateURLs.isEmpty else {
            lastError = "No playable stream URL available."
            onError?(lastError ?? "Playback error", request.startOffset, request.expectedDuration, request.playbackToken)
            return
        }
        configureAudioSession()
        currentRequest = request
        hasSeeked = false
        for layer in videoLayers.allObjects { layer.player = player }
        candidateIndex = 0
        activeStartOffset = request.startOffset
        pendingStartFraction = (!request.isLive && request.startSeconds <= 1 && request.startOffset <= 1) ? request.startFraction : 0
        activeCandidateURL = nil
        didInitialSeek = false
        didReportReady = false
        resumePositionOnFailover = 0
        setIfChanged(\.isBuffering, true)
        setIfChanged(\.hasStartedRendering, false)
        setIfChanged(\.currentSeconds, max(request.startOffset, request.startSeconds))
        setIfChanged(\.totalDurationSeconds, request.expectedDuration)
        lastError = nil
        subtitleTask?.cancel()
        subtitleTask = nil
        hlsPreflightTask?.cancel()
        hlsPreflightTask = nil
        hlsLoadGen &+= 1
        pendingExactLocalSeek = nil
        pendingHLSURL = nil
        pendingHLSTargetSeconds = nil
        cancelWatchdog()
        subtitleCues = []
        subtitleMaxCueDuration = 30
        subtitleShiftSeconds = 0
        durationOverride = 0
        setIfChanged(\.playbackRate, 1.0)
        setIfChanged(\.hasLoadedSidecarSubtitles, false)
        setIfChanged(\.sidecarSyncStatus, nil)
        setIfChanged(\.sidecarSyncShiftMs, nil)
        activeSubtitleText = nil
        if let subURL = request.subtitleURL {
            loadSidecarSubtitles(from: subURL)
        }
        observeTimeControl()
        startCandidate(at: 0, for: request)
    }

    private func setIfChanged<T: Equatable>(_ keyPath: ReferenceWritableKeyPath<TriboonPlaybackCoordinator, T>, _ value: T) {
        if self[keyPath: keyPath] != value {
            self[keyPath: keyPath] = value
        }
    }

    private func observeTimeControl() {
        timeControlObserver?.invalidate()
        timeControlObserver = player.observe(\.timeControlStatus, options: [.new]) { [weak self] observed, _ in
            let status = observed.timeControlStatus
            Task { @MainActor [weak self] in
                guard let self, self.currentRequest != nil else { return }
                switch status {
                case .playing:
                    self.cancelWatchdog()
                    self.setIfChanged(\.isPlaying, true)
                    self.setIfChanged(\.isBuffering, false)
                    self.setIfChanged(\.hasStartedRendering, true)
                case .waitingToPlayAtSpecifiedRate:
                    self.setIfChanged(\.isBuffering, true)
                    self.armWatchdog(for: self.currentRequest)
                case .paused:
                    self.cancelWatchdog()
                    self.setIfChanged(\.isPlaying, false)
                    if self.hasStartedRendering {
                        self.setIfChanged(\.isBuffering, false)
                    }
                @unknown default:
                    break
                }
            }
        }
    }

    private func clearItemObservers() {
        if let timeObserver {
            player.removeTimeObserver(timeObserver)
            self.timeObserver = nil
        }
        if let endObserver {
            NotificationCenter.default.removeObserver(endObserver)
            self.endObserver = nil
        }
        if let failToEndObserver {
            NotificationCenter.default.removeObserver(failToEndObserver)
            self.failToEndObserver = nil
        }
        statusObserver?.invalidate()
        statusObserver = nil
    }

    public func stop(notify: Bool = true) {
        let pos = currentTitleSeconds()
        let dur = currentDurationSeconds()
        let token = currentRequest?.playbackToken ?? 0
        let hadRequest = currentRequest != nil
        fileSubtitleWindow = nil
        subtitleTask?.cancel()
        subtitleTask = nil
        hlsPreflightTask?.cancel()
        hlsPreflightTask = nil
        hlsLoadGen &+= 1
        pendingExactLocalSeek = nil
        pendingHLSURL = nil
        pendingHLSTargetSeconds = nil
        cancelWatchdog()
        subtitleCues = []
        subtitleMaxCueDuration = 30
        subtitleShiftSeconds = 0
        activeStartOffset = 0
        pendingStartFraction = 0
        activeCandidateURL = nil
        hasReachedEnd = false
        durationOverride = 0
        setIfChanged(\.playbackRate, 1.0)
        setIfChanged(\.hasLoadedSidecarSubtitles, false)
        setIfChanged(\.sidecarSyncStatus, nil)
        setIfChanged(\.sidecarSyncShiftMs, nil)
        setIfChanged(\.activeSubtitleText, nil)
        clearItemObservers()
        timeControlObserver?.invalidate()
        timeControlObserver = nil
        // A layer still presenting the old item can block AVFoundation's player and
        // display queues against each other on rapid stop/reopen. SwiftUI can keep
        // the surface mounted across requests, so detach it before clearing the item.
        for layer in videoLayers.allObjects where layer.player === player {
            layer.player = nil
        }
        player.pause()
        player.currentItem?.asset.cancelLoading()
        player.replaceCurrentItem(with: nil)
        deactivateAudioSession()
        setIfChanged(\.isPlaying, false)
        setIfChanged(\.isBuffering, false)
        setIfChanged(\.hasStartedRendering, false)
        setIfChanged(\.currentSeconds, 0)
        setIfChanged(\.totalDurationSeconds, 0)
        lastProgressEmit = .distantPast
        currentRequest = nil
        if notify && hadRequest {
            onProgress?(pos, dur, token)
        }
    }

    public func currentTitleSeconds() -> Double {
        let raw = player.currentTime().seconds
        guard raw.isFinite && raw >= 0 else { return activeStartOffset }
        return activeStartOffset + raw
    }

    public nonisolated static func isHLSURL(_ url: URL) -> Bool {
        url.path.contains("/api/hls/") || url.absoluteString.lowercased().contains(".m3u8")
    }

    private nonisolated static func hlsURLStartSeconds(_ url: URL) -> Double {
        guard let comps = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let raw = comps.queryItems?.first(where: { $0.name == "start" })?.value,
              let val = Double(raw), val.isFinite, val > 0
        else { return 0 }
        return val
    }

    // A generated HLS playlist can still be growing when AVPlayer reports a finite
    // duration. Its current edge is useful for scrubbing, never for completion.
    nonisolated static func titleDurationSeconds(
        url: URL?, known: Double, itemDur: Double, activeStartOffset: Double, didEnd: Bool = false
    ) -> Double {
        if !didEnd, url?.path.contains("/api/hls/") == true, known <= 30 { return known }
        if itemDur.isFinite && itemDur > 1 {
            return max(itemDur + activeStartOffset, known)
        }
        return known
    }

    public func currentDurationSeconds() -> Double {
        Self.titleDurationSeconds(
            url: activeCandidateURL,
            known: max(currentRequest?.expectedDuration ?? 0, durationOverride),
            itemDur: player.currentItem?.duration.seconds ?? 0,
            activeStartOffset: activeStartOffset,
            didEnd: hasReachedEnd
        )
    }

    public var seekBarDurationSeconds: Double {
        if totalDurationSeconds > 1 { return totalDurationSeconds }
        guard let edge = player.currentItem?.duration.seconds, edge.isFinite, edge > 1 else { return 0 }
        return activeStartOffset + edge
    }

    public func overrideExpectedDuration(_ seconds: Double) {
        guard seconds.isFinite && seconds > 1 else { return }
        durationOverride = max(durationOverride, seconds)
        setIfChanged(\.totalDurationSeconds, currentDurationSeconds().rounded())
        applyPendingStartFractionIfReady()
    }

    @discardableResult
    private func applyPendingStartFractionIfReady() -> Bool {
        guard pendingStartFraction > 0,
              let req = currentRequest,
              !req.isLive,
              player.currentItem?.status == .readyToPlay else { return false }
        let known = max(req.expectedDuration, durationOverride)
        let isHLS = activeCandidateURL.map(Self.isHLSURL) ?? false
        let dur = isHLS ? known : currentDurationSeconds()
        guard dur > 30 else { return false }
        let frac = pendingStartFraction
        pendingStartFraction = 0
        let target = min(dur - 5, max(0, frac * dur))
        if target > 5 {
            let prevItem = player.currentItem
            seek(toTitleSeconds: target)
            return player.currentItem !== prevItem
        }
        return false
    }

    public func setPlaybackRate(_ rate: Float) {
        let clamped = max(0.5, min(2.0, rate))
        setIfChanged(\.playbackRate, clamped)
        if player.timeControlStatus == .playing || isPlaying {
            player.rate = clamped
        }
    }

    public func setSubtitleShift(_ shiftSeconds: Double) {
        subtitleShiftSeconds = shiftSeconds
        updateActiveSubtitleCue(at: currentTitleSeconds())
    }

    public func clearSidecarSubtitles() {
        fileSubtitleWindow = nil
        subtitleTask?.cancel()
        subtitleTask = nil
        subtitleCues = []
        subtitleMaxCueDuration = 30
        setIfChanged(\.hasLoadedSidecarSubtitles, false)
        setIfChanged(\.sidecarSyncStatus, nil)
        setIfChanged(\.sidecarSyncShiftMs, nil)
        setIfChanged(\.activeSubtitleText, nil)
    }

    /// Switches server-probed audio track on a Triboon `/api/hls/` stream by remounting seamlessly at the current second.
    @discardableResult
    public func switchHLSAudioTrack(_ audioIndex: Int) -> Bool {
        guard audioIndex >= 0,
              let req = currentRequest,
              !req.isLive,
              let baseURL = pendingHLSURL ?? activeCandidateURL else { return false }
        let atSec = max(0, pendingHLSTargetSeconds ?? currentTitleSeconds())
        guard let rewritten = Self.rewriteHLSURL(baseURL, startSeconds: atSec, audioTrack: audioIndex)
        else { return false }
        let remounted = Self.ensureHLSPlaySession(rewritten, sessionId: req.sessionId)
        // Do NOT mutate `activeStartOffset` or `activeCandidateURL` until the new AVPlayerItem
        // actually replaces `player.currentItem`, so an immediate exit or overlapping seek never
        // double-counts the new offset onto the old item's clock (Round 10 #3).
        setIfChanged(\.currentSeconds, atSec)
        setIfChanged(\.isBuffering, true)
        startHLSItemAligned(url: remounted, requestedStart: atSec, markInitialSeekDone: true, for: req)
        updateActiveSubtitleCue(at: atSec)
        return true
    }

    public func seek(toTitleSeconds seconds: Double) {
        hasSeeked = true
        hasReachedEnd = false
        pendingStartFraction = 0
        let hadPendingHLSURL = pendingHLSURL
        // Always cancel any pending HLS preflight before applying a newer seek (local or remount)
        // so an older switch/seek can never complete later and clobber the user's newest position (Round 10 #3).
        if hlsPreflightTask != nil {
            hlsPreflightTask?.cancel()
            hlsPreflightTask = nil
            hlsLoadGen &+= 1
            pendingExactLocalSeek = nil
            pendingHLSURL = nil
            pendingHLSTargetSeconds = nil
        }
        let dur = currentDurationSeconds()
        let clamped = dur > 1 ? min(max(0, seconds), dur) : max(0, seconds)
        refreshFileSubtitles(at: clamped, seeking: true)
        let local = clamped - activeStartOffset

        // If seeking inside currently seekable media (all of MP4 or already-emitted HLS event window)
        // and no audio-track remount was pending, seek instantly.
        if hadPendingHLSURL == nil && local >= 0 && isLocalTimeSeekable(local) {
            let target = CMTime(seconds: local, preferredTimescale: 600)
            setIfChanged(\.currentSeconds, clamped)
            player.seek(to: target, toleranceBefore: .zero, toleranceAfter: .zero)
            updateActiveSubtitleCue(at: clamped)
            return
        }

        // For Triboon server HLS remuxes (/api/hls/), remount the stream at the target second cleanly
        // so Apple TV & iOS can scrub anywhere in a 3-hour 4K MKV without waiting for linear ffmpeg encoding.
        if let req = currentRequest, !req.isLive,
           let currentURL = hadPendingHLSURL ?? activeCandidateURL,
           let rewritten = Self.rewriteHLSStartURL(currentURL, startSeconds: clamped) {
            let remounted = Self.ensureHLSPlaySession(rewritten, sessionId: req.sessionId)
            setIfChanged(\.currentSeconds, clamped)
            setIfChanged(\.isBuffering, true)
            startHLSItemAligned(url: remounted, requestedStart: clamped, markInitialSeekDone: true, for: req)
            updateActiveSubtitleCue(at: clamped)
            return
        }

        let safeLocal = max(0, local)
        let target = CMTime(seconds: safeLocal, preferredTimescale: 600)
        setIfChanged(\.currentSeconds, clamped)
        player.seek(to: target, toleranceBefore: .zero, toleranceAfter: .zero)
        updateActiveSubtitleCue(at: clamped)
    }

    private func isLocalTimeSeekable(_ localSeconds: Double) -> Bool {
        guard let ranges = player.currentItem?.seekableTimeRanges, !ranges.isEmpty else {
            // Direct MP4 before ranges populate: allow local seek.
            if let url = activeCandidateURL, !url.path.contains("/api/hls/") { return true }
            return false
        }
        for val in ranges {
            let r = val.timeRangeValue
            let start = r.start.seconds
            let end = (r.start + r.duration).seconds
            if start.isFinite && end.isFinite && localSeconds >= max(0, start - 0.5) && localSeconds <= end + 1.5 {
                return true
            }
        }
        return false
    }

    /// Rewrites `start` and/or `audio` query params on a Triboon `/api/hls/` URL while strictly preserving origin & path.
    public nonisolated static func rewriteHLSURL(_ url: URL, startSeconds: Double? = nil, audioTrack: Int? = nil) -> URL? {
        guard url.path.contains("/api/hls/"),
              var comps = URLComponents(url: url, resolvingAgainstBaseURL: false)
        else { return nil }
        var items = comps.queryItems ?? []
        if let startSeconds {
            items.removeAll { $0.name == "start" }
            let rounded = max(0, (startSeconds * 1000).rounded() / 1000)
            items.append(URLQueryItem(name: "start", value: rounded == rounded.rounded() ? String(Int(rounded)) : String(rounded)))
        }
        if let audioTrack, audioTrack >= 0 {
            items.removeAll { $0.name == "audio" }
            items.append(URLQueryItem(name: "audio", value: String(audioTrack)))
        }
        comps.queryItems = items
        return comps.url
    }

    /// Rewrites `start=<sec>` on a Triboon `/api/hls/` URL while strictly preserving scheme, host, port, and path.
    public nonisolated static func rewriteHLSStartURL(_ url: URL, startSeconds: Double) -> URL? {
        rewriteHLSURL(url, startSeconds: startSeconds, audioTrack: nil)
    }

    /// Ensures a Triboon `/api/hls/` URL carries the stable `ps=<sessionId>` identity so repeated
    /// remounts by one viewer supersede only their own prior window without hitting the 4-window cap.
    public nonisolated static func ensureHLSPlaySession(_ url: URL, sessionId: String?) -> URL {
        guard let sid = sessionId, !sid.isEmpty,
              url.path.contains("/api/hls/"),
              var comps = URLComponents(url: url, resolvingAgainstBaseURL: false)
        else { return url }
        var items = comps.queryItems ?? []
        if items.contains(where: { $0.name == "ps" && !($0.value ?? "").isEmpty }) {
            return url
        }
        items.append(URLQueryItem(name: "ps", value: sid))
        comps.queryItems = items
        return comps.url ?? url
    }

    /// Removes any server-side `shift` query parameter from a Triboon subtitle URL so the
    /// client renderer remains the single owner of subtitle timing offsets (never double-shifted).
    public nonisolated static func stripShiftQueryParam(from url: URL) -> (url: URL, shift: Double?) {
        guard var comps = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let items = comps.queryItems, !items.isEmpty else {
            return (url, nil)
        }
        var extracted: Double? = nil
        var kept: [URLQueryItem] = []
        kept.reserveCapacity(items.count)
        for item in items {
            if item.name.lowercased() == "shift" {
                if let raw = item.value, let parsed = Double(raw), parsed.isFinite {
                    extracted = parsed
                }
                continue
            }
            kept.append(item)
        }
        if kept.count == items.count { return (url, nil) }
        comps.queryItems = kept.isEmpty ? nil : kept
        return (comps.url ?? url, extracted)
    }

    /// Matches Android (`mediaMs / 1000 - shift`) and Web (`cue.start + shift`):
    /// positive shift delays subtitles (shows them later), negative shift shows them earlier.
    public nonisolated static func adjustedSubtitleTime(mediaSeconds: Double, shiftSeconds: Double) -> Double {
        mediaSeconds - shiftSeconds
    }

    public func seek(by deltaSeconds: Double) {
        seek(toTitleSeconds: currentTitleSeconds() + deltaSeconds)
    }

    public func availableSubtitleTracks() async -> [MediaTrackOption] {
        guard let item = player.currentItem,
              let group = try? await item.asset.loadMediaSelectionGroup(for: .legible) else { return [] }
        let selected = item.currentMediaSelection.selectedMediaOption(in: group)
        return group.options.enumerated().map { idx, opt in
            MediaTrackOption(
                id: "sub-\(idx)",
                title: opt.displayName,
                language: opt.locale?.identifier,
                isSelected: opt == selected
            )
        }
    }

    public func selectSubtitleTrack(id: String?) async {
        guard let item = player.currentItem,
              let group = try? await item.asset.loadMediaSelectionGroup(for: .legible) else { return }
        guard let id, id.hasPrefix("sub-"),
              let idx = Int(id.dropFirst(4)),
              idx >= 0 && idx < group.options.count else {
            item.select(nil, in: group)
            return
        }
        item.select(group.options[idx], in: group)
    }

    public func availableAudioTracks() async -> [MediaTrackOption] {
        guard let item = player.currentItem,
              let group = try? await item.asset.loadMediaSelectionGroup(for: .audible) else { return [] }
        let selected = item.currentMediaSelection.selectedMediaOption(in: group)
        return group.options.enumerated().map { idx, opt in
            MediaTrackOption(
                id: "aud-\(idx)",
                title: opt.displayName,
                language: opt.locale?.identifier,
                isSelected: opt == selected
            )
        }
    }

    public func selectAudioTrack(id: String) async {
        guard let item = player.currentItem,
              let group = try? await item.asset.loadMediaSelectionGroup(for: .audible),
              id.hasPrefix("aud-"),
              let idx = Int(id.dropFirst(4)),
              idx >= 0 && idx < group.options.count else { return }
        item.select(group.options[idx], in: group)
    }

    public func togglePlayPause() {
        if player.timeControlStatus == .playing {
            player.pause()
            setIfChanged(\.isPlaying, false)
        } else {
            player.playImmediately(atRate: playbackRate)
            setIfChanged(\.isPlaying, true)
        }
    }

    private func cancelWatchdog() {
        watchdogTask?.cancel()
        watchdogTask = nil
    }

    private func armWatchdog(for request: TriboonPlaybackRequest?) {
        guard let request else { return }
        cancelWatchdog()
        let timeoutSeconds: UInt64
        if request.isLive {
            timeoutSeconds = hasStartedRendering ? 12 : 14
        } else {
            timeoutSeconds = hasStartedRendering ? 16 : 22
        }
        let reqId = request.id
        watchdogTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: timeoutSeconds * 1_000_000_000)
            guard let self, !Task.isCancelled,
                  let active = self.currentRequest, active.id == reqId,
                  self.player.timeControlStatus == .waitingToPlayAtSpecifiedRate || !self.hasStartedRendering
            else { return }
            self.handleCandidateFailure(reason: active.isLive ? "Live stream stalled" : "Stream stalled while buffering", for: active)
        }
    }

    private func handleCandidateFailure(reason: String, for active: TriboonPlaybackRequest) {
        cancelWatchdog()
        let safeReason = TriboonServerURL.redactURLs(in: reason)
        lastError = safeReason
        let next = candidateIndex + 1
        if next < active.candidateURLs.count {
            if didReportReady && !active.isLive {
                let played = currentTitleSeconds()
                if played > 1 {
                    resumePositionOnFailover = played
                    didInitialSeek = false
                }
            }
            candidateIndex = next
            startCandidate(at: next, for: active)
        } else {
            clearItemObservers()
            setIfChanged(\.isPlaying, false)
            setIfChanged(\.isBuffering, false)
            onError?(safeReason, currentTitleSeconds(), currentDurationSeconds(), active.playbackToken)
        }
    }

    private func startCandidate(at index: Int, for request: TriboonPlaybackRequest) {
        guard index < request.candidateURLs.count else {
            let msg = lastError ?? "Unable to play this stream."
            onError?(msg, currentTitleSeconds(), currentDurationSeconds(), request.playbackToken)
            return
        }
        var url = request.candidateURLs[index]
        if !request.isLive {
            let isHLS = Self.isHLSURL(url)
            let resumeTarget = resumePositionOnFailover > 1
                ? resumePositionOnFailover
                : (index > 0 ? max(request.startOffset, request.startSeconds) : 0)
            if isHLS {
                url = Self.ensureHLSPlaySession(url, sessionId: request.sessionId)
                var requestedStart: Double = 0
                var markSeekDone = false
                if resumeTarget > 1, let rewritten = Self.rewriteHLSStartURL(url, startSeconds: resumeTarget) {
                    url = rewritten
                    requestedStart = resumeTarget
                    markSeekDone = true
                } else if index == 0 {
                    let urlStart = Self.hlsURLStartSeconds(url)
                    requestedStart = max(request.startOffset, urlStart)
                    if requestedStart > 1 {
                        markSeekDone = true
                    }
                }
                if requestedStart > 0 {
                    startHLSItemAligned(url: url, requestedStart: requestedStart, markInitialSeekDone: markSeekDone, for: request)
                    return
                }
                startItem(url: url, for: request, startOffset: 0, markInitialSeekDone: markSeekDone)
                return
            } else {
                if resumePositionOnFailover > 1 || index > 0 {
                    didInitialSeek = false
                }
                startItem(url: url, for: request, startOffset: 0)
                return
            }
        }
        startItem(url: url, for: request)
    }

    /// Preflights a zero-based `/api/hls/` playlist with `start > 0` to read the server's true decoded
    /// media origin (`x-triboon-start-offset`, including explicit `0`) so copy-video keyframe snapping
    /// never shifts captions, UI clock, or saved resume ahead of the decoded video frames (9th Audit #2 + Round 10 #3).
    private func startHLSItemAligned(
        url: URL,
        requestedStart: Double,
        markInitialSeekDone: Bool = false,
        for request: TriboonPlaybackRequest
    ) {
        hlsPreflightTask?.cancel()
        hlsLoadGen &+= 1
        let gen = hlsLoadGen
        pendingExactLocalSeek = nil
        guard !request.isLive, Self.isHLSURL(url), requestedStart > 0 else {
            pendingHLSURL = nil
            pendingHLSTargetSeconds = nil
            startItem(url: url, for: request, startOffset: max(0, requestedStart), markInitialSeekDone: markInitialSeekDone)
            return
        }
        pendingHLSURL = url
        pendingHLSTargetSeconds = requestedStart
        hlsPreflightTask = Task.detached(priority: .userInitiated) { [weak self] in
            var resolvedOffset = requestedStart
            do {
                var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 10)
                req.setValue("application/vnd.apple.mpegurl, */*", forHTTPHeaderField: "Accept")
                let (_, response) = try await TriboonAPIClient.defaultAPISession.data(for: req)
                if Task.isCancelled { return }
                if let http = response as? HTTPURLResponse,
                   (200..<300).contains(http.statusCode),
                   let rawHeader = http.value(forHTTPHeaderField: "x-triboon-start-offset"),
                   let parsed = Double(rawHeader.trimmingCharacters(in: .whitespacesAndNewlines)),
                   parsed.isFinite, parsed >= 0, parsed <= requestedStart + 0.05 {
                    resolvedOffset = parsed
                }
            } catch is CancellationError {
                return
            } catch {
                if Task.isCancelled || (error as NSError).code == NSURLErrorCancelled { return }
            }
            await MainActor.run { [weak self, resolvedOffset] in
                guard let self, self.hlsLoadGen == gen,
                      let active = self.currentRequest, active.id == request.id else { return }
                self.hlsPreflightTask = nil
                self.pendingHLSURL = nil
                self.pendingHLSTargetSeconds = nil
                let preRoll = requestedStart - resolvedOffset
                self.startItem(
                    url: url,
                    for: request,
                    startOffset: resolvedOffset,
                    exactLocalSeek: preRoll > 0.25 ? preRoll : nil,
                    markInitialSeekDone: markInitialSeekDone
                )
                self.updateActiveSubtitleCue(at: self.currentTitleSeconds())
            }
        }
    }

    private func startItem(
        url: URL,
        for request: TriboonPlaybackRequest,
        startOffset: Double? = nil,
        exactLocalSeek: Double? = nil,
        markInitialSeekDone: Bool = false
    ) {
        hasReachedEnd = false
        activeCandidateURL = url
        if let startOffset {
            activeStartOffset = startOffset
        }
        if markInitialSeekDone {
            didInitialSeek = true
        }
        pendingExactLocalSeek = exactLocalSeek
        let item = AVPlayerItem(url: url)
        item.preferredForwardBufferDuration = request.isLive ? 8 : 18
        armWatchdog(for: request)

        statusObserver?.invalidate()
        statusObserver = item.observe(\.status, options: [.new]) { [weak self] observed, _ in
            let status = observed.status
            let errorMessage = observed.error?.localizedDescription
            Task { @MainActor [weak self, weak observed] in
                guard let self, let observed, self.player.currentItem === observed,
                      let active = self.currentRequest, active.id == request.id else { return }
                switch status {
                case .readyToPlay:
                    let fallbackStart = max(active.startSeconds, active.startOffset)
                    let seekTarget = self.resumePositionOnFailover > 1
                        ? max(0, self.resumePositionOnFailover - self.activeStartOffset)
                        : max(0, fallbackStart - self.activeStartOffset)
                    if let exactLocal = self.pendingExactLocalSeek, exactLocal > 0.25, !active.isLive {
                        self.pendingExactLocalSeek = nil
                        self.didInitialSeek = true
                        let cm = CMTime(seconds: exactLocal, preferredTimescale: 600)
                        self.player.seek(to: cm, toleranceBefore: .zero, toleranceAfter: .zero)
                    } else if !self.didInitialSeek && seekTarget > 1 && !active.isLive {
                        self.didInitialSeek = true
                        let cm = CMTime(seconds: seekTarget, preferredTimescale: 600)
                        self.player.seek(to: cm, toleranceBefore: .zero, toleranceAfter: .zero)
                    } else if self.pendingStartFraction > 0 && !active.isLive {
                        if self.applyPendingStartFractionIfReady() {
                            return
                        }
                    }
                    if !self.didReportReady {
                        self.didReportReady = true
                        self.onReady?(self.currentTitleSeconds(), self.currentDurationSeconds(), active.playbackToken)
                    }
                    self.player.playImmediately(atRate: self.playbackRate)
                    self.setIfChanged(\.isPlaying, true)
                case .failed:
                    self.handleCandidateFailure(reason: errorMessage ?? "Stream failed to load", for: active)
                case .unknown:
                    break
                @unknown default:
                    break
                }
            }
        }

        if let endObserver {
            NotificationCenter.default.removeObserver(endObserver)
        }
        endObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemDidPlayToEndTime,
            object: item,
            queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, let active = self.currentRequest, active.id == request.id else { return }
                if active.isLive && !active.isCatchup {
                    self.handleCandidateFailure(reason: "Live stream ended unexpectedly", for: active)
                    return
                }
                self.setIfChanged(\.isPlaying, false)
                self.hasReachedEnd = true
                self.onEnded?(self.currentTitleSeconds(), self.currentDurationSeconds(), active.playbackToken)
            }
        }

        if let failToEndObserver {
            NotificationCenter.default.removeObserver(failToEndObserver)
        }
        failToEndObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemFailedToPlayToEndTime,
            object: item,
            queue: .main
        ) { [weak self] note in
            let reason = (note.userInfo?[AVPlayerItemFailedToPlayToEndTimeErrorKey] as? NSError)?.localizedDescription
                ?? "Stream failed during playback"
            MainActor.assumeIsolated {
                guard let self, let active = self.currentRequest, active.id == request.id else { return }
                self.handleCandidateFailure(reason: reason, for: active)
            }
        }

        if let timeObserver {
            player.removeTimeObserver(timeObserver)
        }
        let interval = CMTime(seconds: request.subtitleURL == nil ? 0.5 : 0.35, preferredTimescale: 600)
        lastProgressEmit = .distantPast
        timeObserver = player.addPeriodicTimeObserver(forInterval: interval, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, let active = self.currentRequest, active.id == request.id else { return }
                let nowSec = self.currentTitleSeconds()
                let durSec = self.currentDurationSeconds()
                // Quantize published time to 0.25s steps to avoid redundant SwiftUI invalidations when paused.
                let quantizedSec = (nowSec * 4).rounded() / 4
                let quantizedDur = durSec.rounded()
                self.setIfChanged(\.currentSeconds, quantizedSec)
                self.setIfChanged(\.totalDurationSeconds, quantizedDur)
                self.updateActiveSubtitleCue(at: nowSec)
                let playingNow = self.player.timeControlStatus == .playing
                self.setIfChanged(\.isPlaying, playingNow)
                if playingNow {
                    self.refreshFileSubtitles(at: nowSec)
                    self.setIfChanged(\.isBuffering, false)
                    self.setIfChanged(\.hasStartedRendering, true)
                }
                let now = Date()
                if !self.hasReachedEnd, now.timeIntervalSince(self.lastProgressEmit) >= 1.9 {
                    self.lastProgressEmit = now
                    self.onProgress?(nowSec, durSec, active.playbackToken)
                }
            }
        }

        player.replaceCurrentItem(with: item)
        player.play()
    }

    public func loadSidecarSubtitles(
        from url: URL,
        timeout: TimeInterval = 20,
        preserveExistingUntilLoaded: Bool = false,
        onMetadata: (@MainActor (String?, Double?) -> Void)? = nil
    ) {
        subtitleTask?.cancel()
        if !preserveExistingUntilLoaded {
            subtitleCues = []
            subtitleMaxCueDuration = 30
            setIfChanged(\.hasLoadedSidecarSubtitles, false)
            setIfChanged(\.sidecarSyncStatus, nil)
            setIfChanged(\.sidecarSyncShiftMs, nil)
            setIfChanged(\.activeSubtitleText, nil)
        }
        let cleanURL = Self.stripShiftQueryParam(from: url).url
        fileSubtitleWindow = FileSubtitleWindow(cleanURL)
        let firstURL = fileSubtitleWindow?.request(at: currentSeconds) ?? cleanURL
        fetchSubtitleCues(from: firstURL, timeout: timeout, onMetadata: onMetadata)
    }

    private func refreshFileSubtitles(at seconds: Double, seeking: Bool = false) {
        guard fileSubtitleWindow != nil, !hasReachedEnd,
              let url = fileSubtitleWindow?.request(
                  at: seconds, loadedThrough: subtitleCues.last?.end ?? 0, seeking: seeking
              ) else { return }
        // Keep the previous cues visible until the replacement is ready.
        subtitleTask?.cancel()
        fetchSubtitleCues(from: url, timeout: 6, onMetadata: nil)
    }

    private func fetchSubtitleCues(
        from cleanURL: URL,
        timeout: TimeInterval,
        onMetadata: (@MainActor (String?, Double?) -> Void)?
    ) {
        subtitleTask = Task.detached(priority: .utility) { [weak self] in
            do {
                var req = URLRequest(url: cleanURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
                req.setValue("text/vtt, text/plain, */*", forHTTPHeaderField: "Accept")
                let (data, response) = try await TriboonAPIClient.defaultAPISession.data(for: req)
                if Task.isCancelled { return }
                guard data.count <= 5 * 1024 * 1024,
                      let http = response as? HTTPURLResponse,
                      (200..<300).contains(http.statusCode),
                      let text = String(data: data, encoding: .utf8) else {
                    await MainActor.run { onMetadata?("error", nil) }
                    return
                }
                let syncHeader = http.value(forHTTPHeaderField: "x-triboon-subsync")
                let shiftMs = http.value(forHTTPHeaderField: "x-triboon-subsync-shift").flatMap(Double.init)
                let parsed = Self.parseWebVTT(text)
                let maxDur = max(30, parsed.reduce(0.0) { max($0, max(0, $1.end - $1.start)) })
                await MainActor.run { [weak self] in
                    guard let self, !Task.isCancelled else { return }
                    if self.fileSubtitleWindow != nil && parsed.isEmpty { return }
                    self.subtitleCues = parsed
                    self.subtitleMaxCueDuration = maxDur
                    self.setIfChanged(\.hasLoadedSidecarSubtitles, !parsed.isEmpty)
                    self.setIfChanged(\.sidecarSyncStatus, syncHeader)
                    self.setIfChanged(\.sidecarSyncShiftMs, shiftMs)
                    self.updateActiveSubtitleCue(at: self.currentTitleSeconds())
                    onMetadata?(syncHeader, shiftMs)
                }
            } catch is CancellationError {
                return
            } catch {
                if Task.isCancelled || (error as NSError).code == NSURLErrorCancelled { return }
                await MainActor.run { onMetadata?("error", nil) }
            }
        }
    }

    private func updateActiveSubtitleCue(at seconds: Double) {
        guard !subtitleCues.isEmpty else {
            setIfChanged(\.activeSubtitleText, nil)
            return
        }
        let adjusted = Self.adjustedSubtitleTime(mediaSeconds: seconds, shiftSeconds: subtitleShiftSeconds)
        // Binary search for the first cue with start > adjusted, then scan back locally for overlaps.
        var lo = 0
        var hi = subtitleCues.count
        while lo < hi {
            let mid = (lo + hi) / 2
            if subtitleCues[mid].start <= adjusted {
                lo = mid + 1
            } else {
                hi = mid
            }
        }
        var lines: [String] = []
        var idx = lo - 1
        while idx >= 0 && (adjusted - subtitleCues[idx].start) <= subtitleMaxCueDuration {
            let cue = subtitleCues[idx]
            if adjusted >= cue.start && adjusted <= cue.end {
                lines.append(cue.text)
            }
            idx -= 1
        }
        let next = lines.isEmpty ? nil : lines.reversed().joined(separator: "\n")
        setIfChanged(\.activeSubtitleText, next)
    }

    private nonisolated static func parseWebVTT(_ raw: String) -> [SidecarSubtitleCue] {
        let normalized = raw.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
        let blocks = normalized.components(separatedBy: "\n\n")
        var cues: [SidecarSubtitleCue] = []
        cues.reserveCapacity(blocks.count)
        for block in blocks {
            let lines = block.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
            guard let tsIndex = lines.firstIndex(where: { $0.contains("-->") }) else { continue }
            let parts = lines[tsIndex].components(separatedBy: "-->")
            guard parts.count >= 2,
                  let start = parseVTTTimestamp(parts[0]),
                  let end = parseVTTTimestamp(parts[1]),
                  end > start else { continue }
            let joined = lines[(tsIndex + 1)...].joined(separator: "\n")
            let range = NSRange(joined.startIndex..<joined.endIndex, in: joined)
            let body = vttTagRegex
                .stringByReplacingMatches(in: joined, range: range, withTemplate: "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if !body.isEmpty {
                cues.append(SidecarSubtitleCue(start: start, end: end, text: body))
            }
        }
        cues.sort { $0.start < $1.start }
        return cues
    }

    private nonisolated static func parseVTTTimestamp(_ raw: String) -> Double? {
        let token = raw.trimmingCharacters(in: .whitespacesAndNewlines).split(separator: " ").first.map(String.init) ?? ""
        let clean = token.replacingOccurrences(of: ",", with: ".")
        let comps = clean.split(separator: ":").compactMap { Double($0) }
        if comps.count == 3 { return comps[0] * 3600 + comps[1] * 60 + comps[2] }
        if comps.count == 2 { return comps[0] * 60 + comps[1] }
        return nil
    }

    private func configureAudioSession() {
        #if os(iOS) || os(tvOS)
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playback, mode: .moviePlayback, options: [.allowAirPlay])
            try session.setActive(true)
            audioSessionActive = true
        } catch {
            // Non-fatal on Simulator where AVAudioSession categories can vary.
        }
        #endif
    }

    private func deactivateAudioSession() {
        #if os(iOS) || os(tvOS)
        guard audioSessionActive else { return }
        audioSessionActive = false
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        #endif
    }
}
