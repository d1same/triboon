import AVFoundation
import Foundation

/// Describes the active native playback request (VOD or Live TV) across both iOS/iPadOS and tvOS.
public struct TriboonPlaybackRequest: Identifiable, Equatable, Sendable {
    public let id = UUID()
    public let title: String
    public let subtitle: String
    public let candidateURLs: [URL]
    public let startSeconds: Double
    public let startOffset: Double
    public let expectedDuration: Double
    public let isLive: Bool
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
        startOffset: Double = 0,
        expectedDuration: Double = 0,
        isLive: Bool = false,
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
        self.startOffset = max(0, startOffset)
        self.expectedDuration = max(0, expectedDuration)
        self.isLive = isLive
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
    @Published public private(set) var currentRequest: TriboonPlaybackRequest?
    @Published public private(set) var isPlaying = false
    @Published public private(set) var isBuffering = false
    @Published public private(set) var hasStartedRendering = false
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
    private var subtitleShiftSeconds: Double = 0
    private var subtitleTask: Task<Void, Never>?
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

    public func load(_ request: TriboonPlaybackRequest) {
        stop(notify: false)
        guard !request.candidateURLs.isEmpty else {
            lastError = "No playable stream URL available."
            onError?(lastError ?? "Playback error", request.startOffset, request.expectedDuration, request.playbackToken)
            return
        }
        configureAudioSession()
        currentRequest = request
        candidateIndex = 0
        activeStartOffset = request.startOffset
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
        cancelWatchdog()
        subtitleCues = []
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
        subtitleTask?.cancel()
        subtitleTask = nil
        cancelWatchdog()
        subtitleCues = []
        subtitleShiftSeconds = 0
        activeStartOffset = 0
        activeCandidateURL = nil
        durationOverride = 0
        setIfChanged(\.playbackRate, 1.0)
        setIfChanged(\.hasLoadedSidecarSubtitles, false)
        setIfChanged(\.sidecarSyncStatus, nil)
        setIfChanged(\.sidecarSyncShiftMs, nil)
        setIfChanged(\.activeSubtitleText, nil)
        clearItemObservers()
        timeControlObserver?.invalidate()
        timeControlObserver = nil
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

    public func currentDurationSeconds() -> Double {
        let itemDur = player.currentItem?.duration.seconds ?? 0
        let fallback = max(currentRequest?.expectedDuration ?? 0, durationOverride)
        if itemDur.isFinite && itemDur > 1 {
            return max(itemDur + activeStartOffset, fallback)
        }
        return fallback
    }

    public func overrideExpectedDuration(_ seconds: Double) {
        guard seconds.isFinite && seconds > 1 else { return }
        durationOverride = max(durationOverride, seconds)
        setIfChanged(\.totalDurationSeconds, currentDurationSeconds().rounded())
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
        subtitleTask?.cancel()
        subtitleTask = nil
        subtitleCues = []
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
              let currentURL = activeCandidateURL,
              let remounted = Self.rewriteHLSURL(currentURL, startSeconds: currentTitleSeconds(), audioTrack: audioIndex)
        else { return false }
        let atSec = max(0, currentTitleSeconds())
        activeStartOffset = atSec
        didInitialSeek = true
        setIfChanged(\.currentSeconds, atSec)
        setIfChanged(\.isBuffering, true)
        startItem(url: remounted, for: req)
        updateActiveSubtitleCue(at: atSec)
        return true
    }

    public func seek(toTitleSeconds seconds: Double) {
        let dur = currentDurationSeconds()
        let clamped = dur > 1 ? min(max(0, seconds), dur) : max(0, seconds)
        let local = clamped - activeStartOffset

        // If seeking inside currently seekable media (all of MP4 or already-emitted HLS event window), seek instantly.
        if local >= 0 && isLocalTimeSeekable(local) {
            let target = CMTime(seconds: local, preferredTimescale: 600)
            setIfChanged(\.currentSeconds, clamped)
            player.seek(to: target, toleranceBefore: .zero, toleranceAfter: .zero)
            updateActiveSubtitleCue(at: clamped)
            return
        }

        // For Triboon server HLS remuxes (/api/hls/), remount the stream at the target second cleanly
        // so Apple TV & iOS can scrub anywhere in a 3-hour 4K MKV without waiting for linear ffmpeg encoding.
        if let req = currentRequest, !req.isLive,
           let currentURL = activeCandidateURL,
           let remounted = Self.rewriteHLSStartURL(currentURL, startSeconds: clamped) {
            activeStartOffset = clamped
            didInitialSeek = true
            setIfChanged(\.currentSeconds, clamped)
            setIfChanged(\.isBuffering, true)
            startItem(url: remounted, for: req)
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
                    resumePositionOnFailover = max(active.startSeconds, played)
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
        let url = request.candidateURLs[index]
        startItem(url: url, for: request)
    }

    private func startItem(url: URL, for request: TriboonPlaybackRequest) {
        activeCandidateURL = url
        let item = AVPlayerItem(url: url)
        item.preferredForwardBufferDuration = request.isLive ? 8 : 18
        armWatchdog(for: request)

        statusObserver?.invalidate()
        statusObserver = item.observe(\.status, options: [.new]) { [weak self] observed, _ in
            let status = observed.status
            let errorMessage = observed.error?.localizedDescription
            Task { @MainActor [weak self] in
                guard let self, let active = self.currentRequest, active.id == request.id else { return }
                switch status {
                case .readyToPlay:
                    let seekTarget = self.resumePositionOnFailover > 1
                        ? max(0, self.resumePositionOnFailover - self.activeStartOffset)
                        : active.startSeconds
                    if !self.didInitialSeek && seekTarget > 1 && !active.isLive {
                        self.didInitialSeek = true
                        let cm = CMTime(seconds: seekTarget, preferredTimescale: 600)
                        self.player.seek(to: cm, toleranceBefore: .zero, toleranceAfter: .zero)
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
                self.setIfChanged(\.isPlaying, false)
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
                    self.setIfChanged(\.isBuffering, false)
                    self.setIfChanged(\.hasStartedRendering, true)
                }
                let now = Date()
                if now.timeIntervalSince(self.lastProgressEmit) >= 1.9 {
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
            setIfChanged(\.hasLoadedSidecarSubtitles, false)
            setIfChanged(\.sidecarSyncStatus, nil)
            setIfChanged(\.sidecarSyncShiftMs, nil)
            setIfChanged(\.activeSubtitleText, nil)
        }
        subtitleTask = Task.detached(priority: .utility) { [weak self] in
            do {
                var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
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
                await MainActor.run { [weak self] in
                    guard let self, !Task.isCancelled else { return }
                    self.subtitleCues = parsed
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
        while idx >= 0 && (adjusted - subtitleCues[idx].start) <= 30 {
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
