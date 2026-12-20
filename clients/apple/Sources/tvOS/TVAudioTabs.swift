import AVFoundation
import SwiftUI
import TriboonCore

/// Lightweight native audio coordinator for tvOS Music & Audiobooks (single shared AVPlayer, zero leaks).
@MainActor
final class TVAudioPlaybackController: ObservableObject {
    struct AudioTrackItem: Identifiable, Equatable {
        let index: Int
        let title: String
        let url: URL
        var id: Int { index }
    }

    @Published private(set) var isPlaying = false
    @Published private(set) var isLoading = false
    @Published private(set) var title: String = ""
    @Published private(set) var subtitle: String = ""
    @Published private(set) var artworkURL: URL?
    @Published private(set) var currentSeconds: Double = 0
    @Published private(set) var durationSeconds: Double = 0
    @Published private(set) var speed: Float = 1.0
    @Published private(set) var isAudiobook = false
    @Published private(set) var chapters: [AudiobookChapter] = []
    @Published private(set) var audiobookTracks: [AudioTrackItem] = []
    @Published private(set) var audiobookTrackIndex: Int = 0
    @Published private(set) var errorMessage: String?

    var hasActiveAudio: Bool { !title.isEmpty }
    var isMultiTrackAudiobook: Bool { isAudiobook && audiobookTracks.count > 1 }

    private let player = AVPlayer()
    private var queue: [TriboonCore.MusicTrack] = []
    private var queueIndex: Int = 0
    private var timeObserver: Any?
    private var endObserver: NSObjectProtocol?
    private var statusObserver: NSKeyValueObservation?
    private var loadTask: Task<Void, Never>?
    private var activeAudiobook: AudiobookItem?
    private var lastSavedSeconds: Double = 0
    private var releaseAudiobookSession: (() -> Void)?

    var audiobookProgress: ((String) -> WatchRow?)?
    var onSaveAudiobookProgress: ((WatchRow) -> Void)?

    func dismissError() {
        errorMessage = nil
    }

    func playMusicTrack(_ track: TriboonCore.MusicTrack, in list: [TriboonCore.MusicTrack], api: TriboonAPIClient, baseOrigin: String) {
        stop(saveProgress: true)
        errorMessage = nil
        queue = list.isEmpty ? [track] : list
        queueIndex = queue.firstIndex(where: { $0.id == track.id }) ?? 0
        isAudiobook = false
        chapters = []
        audiobookTracks = []
        audiobookTrackIndex = 0
        speed = 1.0
        loadCurrentQueueTrack(api: api, baseOrigin: baseOrigin)
    }

    func playNextTrack(api: TriboonAPIClient, baseOrigin: String) {
        guard !isAudiobook, !queue.isEmpty else { return }
        queueIndex = (queueIndex + 1) % queue.count
        loadCurrentQueueTrack(api: api, baseOrigin: baseOrigin)
    }

    func playPreviousTrack(api: TriboonAPIClient, baseOrigin: String) {
        guard !isAudiobook, !queue.isEmpty else { return }
        queueIndex = (queueIndex - 1 + queue.count) % queue.count
        loadCurrentQueueTrack(api: api, baseOrigin: baseOrigin)
    }

    private func loadCurrentQueueTrack(api: TriboonAPIClient, baseOrigin: String, refreshToken: Bool = false) {
        guard queueIndex >= 0 && queueIndex < queue.count else { return }
        clearObservers()
        player.pause()
        player.replaceCurrentItem(with: nil)
        isPlaying = false
        let track = queue[queueIndex]
        errorMessage = nil
        title = track.title
        subtitle = track.artist ?? track.album ?? "Music"
        artworkURL = track.thumbURL(baseOrigin: baseOrigin)
        durationSeconds = track.duration ?? 0
        currentSeconds = 0
        isLoading = true

        loadTask?.cancel()
        loadTask = Task { @MainActor [weak self] in
            guard let self else { return }
            defer { if !Task.isCancelled { self.isLoading = false } }
            let resolvedURL: URL? = {
                if !refreshToken, let raw = track.streamUrl,
                   let u = TriboonServerURL.sanitizeMediaURL(raw, baseOrigin: baseOrigin, requireSameOrigin: true) {
                    return u
                }
                return nil
            }()
            let finalURL: URL?
            if let resolvedURL {
                finalURL = resolvedURL
            } else {
                finalURL = try? await api.resolveMusicStreamURL(trackId: track.id)
            }
            guard !Task.isCancelled else { return }
            guard let finalURL else {
                self.title = ""
                self.errorMessage = "Couldn't start playback for \(track.title)."
                return
            }
            // A long queue can outlive its six-hour stream URLs. Only retry
            // preissued links once, never a freshly resolved URL.
            var refresh: (() -> Void)?
            if resolvedURL != nil {
                refresh = { [weak self] in
                    self?.loadCurrentQueueTrack(api: api, baseOrigin: baseOrigin, refreshToken: true)
                }
            }
            self.startItem(url: finalURL, startAt: 0, spokenAudio: false, retry: refresh) { [weak self] in
                self?.playNextTrack(api: api, baseOrigin: baseOrigin)
            }
        }
    }

    func playAudiobook(
        _ book: AudiobookItem,
        api: TriboonAPIClient,
        profileId: String,
        baseOrigin: String,
        allowServerSources: Bool = true
    ) {
        stop(saveProgress: true)
        errorMessage = nil
        isAudiobook = true
        title = book.title
        subtitle = book.author ?? "Audiobook"
        artworkURL = book.coverURL(baseOrigin: baseOrigin)
        let saved = audiobookProgress?(book.watchKey)
        let resumeAt = saved?.audiobookResume(trackCount: 1).offset ?? 0
        durationSeconds = Double(book.runtimeMin ?? 0) * 60
        currentSeconds = 0
        chapters = []
        audiobookTracks = []
        audiobookTrackIndex = 0
        activeAudiobook = book
        isLoading = true

        loadTask?.cancel()
        loadTask = Task { @MainActor [weak self] in
            guard let self else { return }
            defer { if !Task.isCancelled { self.isLoading = false } }

            // 1. Direct public-domain classic (LibriVox / Internet Archive).
            if book.isPublicDomain, let src = book.source, let pubId = book.key, !pubId.isEmpty {
                let pubTracks = await self.resolvePublicDomainTracks(source: src, id: pubId, api: api, baseOrigin: baseOrigin)
                guard !Task.isCancelled else { return }
                if !pubTracks.isEmpty {
                    self.startAudiobookTracks(pubTracks, saved: saved)
                    return
                }
                self.title = ""
                self.errorMessage = "Couldn't load audio tracks for \(book.title)."
                return
            }

            async let chapTask: [AudiobookChapter] = {
                if let asin = book.asin, !asin.isEmpty {
                    return (try? await api.fetchAudiobookChapters(asin: asin)) ?? []
                }
                return []
            }()

            // 2. Primary server audiobook mount — ALWAYS stream audio directly (/api/stream or /api/audio),
            // never /api/hls (which expects a video stream and crashes ffmpeg on audio-only .m4b/.mp3).
            var primaryError: String?
            if allowServerSources {
                let estDur = Double(book.runtimeMin ?? 0) * 60
                let frac = (estDur > 60 && resumeAt > 5) ? min(0.96, resumeAt / estDur) : 0
                do {
                    let resp = try await api.playAudiobook(
                        title: book.title,
                        author: book.author,
                        profileId: profileId,
                        resumeFrac: frac
                    )
                    // Preserve the API instance that created the mount, even
                    // when another profile replaces this player during load.
                    let sessionID = resp.sessionId
                    let release = {
                        if let sessionID, !sessionID.isEmpty {
                            Task { await api.stopPlaySession(sessionId: sessionID) }
                        }
                    }
                    var handedOff = false
                    defer { if !handedOff { release() } }
                    guard !Task.isCancelled else { return }
                    let resolved = resp.preferredAudioURLs(baseOrigin: baseOrigin)
                    if !resolved.isEmpty {
                        let chaps = await chapTask
                        guard !Task.isCancelled else { return }
                        self.chapters = chaps
                        if let dur = resp.duration, dur > 1 { self.durationSeconds = dur }
                        let items = resolved.enumerated().map { idx, entry in
                            AudioTrackItem(index: idx, title: entry.title, url: entry.url)
                        }
                        self.releaseAudiobookSession = release
                        handedOff = true
                        self.startAudiobookTracks(items, saved: saved)
                        return
                    }
                    primaryError = "No playable audio stream was returned for \(book.title)."
                } catch {
                    primaryError = error.localizedDescription
                }
            }

            guard !Task.isCancelled else { return }

            // 3. Fallback to free public-domain edition (matches web/index.html behavior).
            if let pubTracks = await self.findPublicDomainFallback(title: book.title, api: api, baseOrigin: baseOrigin),
               !Task.isCancelled,
               !pubTracks.isEmpty {
                let chaps = await chapTask
                guard !Task.isCancelled else { return }
                self.chapters = chaps
                self.startAudiobookTracks(pubTracks, saved: saved)
                return
            }

            guard !Task.isCancelled else { return }
            self.title = ""
            self.subtitle = ""
            self.artworkURL = nil
            self.errorMessage = allowServerSources
                ? (primaryError?.isEmpty == false ? "Couldn't play \(book.title): \(primaryError!)" : "Couldn't play \(book.title). No matching audio source found.")
                : "This title isn't available in Free Classics. Try a Free Classics edition."
        }
    }

    private func resolvePublicDomainTracks(
        source: String,
        id: String,
        api: TriboonAPIClient,
        baseOrigin: String
    ) async -> [AudioTrackItem] {
        guard let rawTracks = try? await api.fetchPubAudioTracks(source: source, id: id) else { return [] }
        let playable = rawTracks.compactMap { track -> (String, URL)? in
            guard let url = TriboonServerURL.sanitizeMediaURL(track.url, baseOrigin: baseOrigin, requireSameOrigin: false) else {
                return nil
            }
            let label = track.name.trimmingCharacters(in: .whitespacesAndNewlines)
            return (label, url)
        }
        return playable.enumerated().map { idx, entry in
            let (label, url) = entry
            return AudioTrackItem(index: idx, title: label.isEmpty ? "Part \(idx + 1)" : label, url: url)
        }
    }

    private func findPublicDomainFallback(
        title: String,
        api: TriboonAPIClient,
        baseOrigin: String
    ) async -> [AudioTrackItem]? {
        let stripped = title
            .replacingOccurrences(of: #"\s*\([^)]*\)\s*"#, with: " ", options: .regularExpression)
            .split(separator: ":", maxSplits: 1)
            .first
            .map { String($0).trimmingCharacters(in: .whitespacesAndNewlines) } ?? title
        let query = stripped.isEmpty ? title : stripped
        guard let candidates = try? await api.searchPubAudio(query: query), !candidates.isEmpty else { return nil }
        let norm: (String) -> String = { s in
            s.lowercased()
                .replacingOccurrences(of: #"[^a-z0-9]+"#, with: " ", options: .regularExpression)
                .trimmingCharacters(in: .whitespacesAndNewlines)
        }
        let want = norm(query)
        guard !want.isEmpty,
              let match = candidates.first(where: {
                  let t = norm($0.title)
                  return t == want || t.contains(want) || want.contains(t)
              })
        else { return nil }
        let tracks = await resolvePublicDomainTracks(source: match.source, id: match.id, api: api, baseOrigin: baseOrigin)
        return tracks.isEmpty ? nil : tracks
    }

    private func startAudiobookTracks(_ tracks: [AudioTrackItem], saved: WatchRow?) {
        audiobookTracks = tracks
        let resume = saved?.audiobookResume(trackCount: tracks.count)
        loadAudiobookTrack(index: resume?.track ?? 0, startAt: resume?.offset ?? 0)
    }

    func playAudiobookTrack(at index: Int) {
        guard isAudiobook, index >= 0, index < audiobookTracks.count else { return }
        loadAudiobookTrack(index: index, startAt: 0)
    }

    func playNextAudiobookTrack() {
        guard isAudiobook, audiobookTrackIndex + 1 < audiobookTracks.count else { return }
        loadAudiobookTrack(index: audiobookTrackIndex + 1, startAt: 0)
    }

    func playPreviousAudiobookTrack() {
        guard isAudiobook, !audiobookTracks.isEmpty else { return }
        if currentSeconds > 3 {
            seek(to: 0)
            return
        }
        let prev = max(0, audiobookTrackIndex - 1)
        loadAudiobookTrack(index: prev, startAt: 0)
    }

    private func loadAudiobookTrack(index: Int, startAt: Double) {
        guard index >= 0 && index < audiobookTracks.count else { return }
        audiobookTrackIndex = index
        currentSeconds = startAt
        lastSavedSeconds = startAt
        if audiobookTracks.count > 1 { durationSeconds = 0 }
        let track = audiobookTracks[index]
        startItem(url: track.url, startAt: startAt, spokenAudio: true) { [weak self] in
            guard let self else { return }
            if self.audiobookTrackIndex + 1 < self.audiobookTracks.count {
                self.loadAudiobookTrack(index: self.audiobookTrackIndex + 1, startAt: 0)
            } else {
                self.saveProgressIfAudiobook()
            }
        }
    }

    func togglePlayPause() {
        if isPlaying {
            player.pause()
            isPlaying = false
            saveProgressIfAudiobook()
        } else {
            activateAudioSession(spokenAudio: isAudiobook)
            player.play()
            player.rate = speed
            isPlaying = true
        }
    }

    func seek(by delta: Double) {
        seek(to: max(0, currentSeconds + delta))
    }

    func seek(to seconds: Double) {
        let clamped = durationSeconds > 1 ? min(max(0, seconds), durationSeconds) : max(0, seconds)
        currentSeconds = clamped
        player.seek(to: CMTime(seconds: clamped, preferredTimescale: 600))
    }

    func cycleSpeed() {
        let steps: [Float] = [1.0, 1.25, 1.5, 1.75, 2.0]
        let idx = steps.firstIndex(where: { abs($0 - speed) < 0.05 }) ?? 0
        speed = steps[(idx + 1) % steps.count]
        if isPlaying { player.rate = speed }
    }

    func stop(saveProgress: Bool = true) {
        loadTask?.cancel()
        loadTask = nil
        if saveProgress { saveProgressIfAudiobook() }
        clearObservers()
        player.pause()
        player.currentItem?.asset.cancelLoading()
        player.replaceCurrentItem(with: nil)
        releaseAudiobookSession?()
        releaseAudiobookSession = nil
        queue = []
        queueIndex = 0
        isPlaying = false
        isLoading = false
        title = ""
        subtitle = ""
        artworkURL = nil
        currentSeconds = 0
        durationSeconds = 0
        chapters = []
        audiobookTracks = []
        audiobookTrackIndex = 0
        activeAudiobook = nil
    }

    private func saveProgressIfAudiobook() {
        guard isAudiobook, let book = activeAudiobook,
              let item = player.currentItem, item.status == .readyToPlay,
              let row = book.progressRow(track: audiobookTrackIndex, count: audiobookTracks.count,
                                         offset: currentSeconds, duration: item.duration.seconds) else { return }
        lastSavedSeconds = currentSeconds
        onSaveAudiobookProgress?(row)
    }

    private func activateAudioSession(spokenAudio: Bool) {
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playback, mode: spokenAudio ? .spokenAudio : .default, options: [])
            try session.setActive(true)
        } catch {
            // Non-fatal on Simulator.
        }
    }

    private func startItem(url: URL, startAt: Double, spokenAudio: Bool,
                           retry: (() -> Void)? = nil, onEnd: (() -> Void)?) {
        clearObservers()
        activateAudioSession(spokenAudio: spokenAudio)
        let item = AVPlayerItem(url: url)
        statusObserver = item.observe(\.status, options: [.new]) { [weak self] observed, _ in
            guard observed.status == .failed else { return }
            let reason = observed.error?.localizedDescription ?? "Audio format couldn't be played."
            Task { @MainActor [weak self] in
                guard let self, self.player.currentItem === observed else { return }
                if let retry {
                    retry()
                    return
                }
                self.isPlaying = false
                self.isLoading = false
                self.errorMessage = "Playback failed: \(reason)"
            }
        }
        player.replaceCurrentItem(with: item)
        if startAt > 0 {
            player.seek(to: CMTime(seconds: startAt, preferredTimescale: 600))
        }
        timeObserver = player.addPeriodicTimeObserver(
            forInterval: CMTime(seconds: 1, preferredTimescale: 2),
            queue: .main
        ) { [weak self] time in
            Task { @MainActor [weak self] in
                guard let self, self.player.currentItem === item else { return }
                let s = time.seconds
                if s.isFinite && s >= 0 { self.currentSeconds = s }
                let d = self.player.currentItem?.duration.seconds ?? 0
                if d.isFinite && d > 1 { self.durationSeconds = d }
                self.isPlaying = self.player.timeControlStatus == .playing
                if self.isAudiobook, self.isPlaying, abs(self.currentSeconds - self.lastSavedSeconds) >= 20 {
                    self.saveProgressIfAudiobook()
                }
            }
        }
        endObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemDidPlayToEndTime,
            object: item,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, self.player.currentItem === item else { return }
                self.isPlaying = false
                if let onEnd {
                    onEnd()
                } else {
                    self.saveProgressIfAudiobook()
                }
            }
        }
        player.play()
        player.rate = speed
        isPlaying = true
    }

    private func clearObservers() {
        statusObserver?.invalidate()
        statusObserver = nil
        if let timeObserver {
            player.removeTimeObserver(timeObserver)
            self.timeObserver = nil
        }
        if let endObserver {
            NotificationCenter.default.removeObserver(endObserver)
            self.endObserver = nil
        }
    }

    deinit {
        loadTask?.cancel()
        releaseAudiobookSession?()
        statusObserver?.invalidate()
        if let timeObserver { player.removeTimeObserver(timeObserver) }
        if let endObserver { NotificationCenter.default.removeObserver(endObserver) }
    }
}

// MARK: - Quiet Graphite Square Media Card (Music & Audiobooks)

/// Crisp square cover card with unmistakable Quiet Graphite white focus ring & lift on tvOS.
struct TVSquareMediaCard: View {
    let title: String
    let subtitle: String?
    let imageURL: URL?
    let placeholderSymbol: String
    var size: CGFloat = 220
    var quietCaption: Bool = false
    var badgeText: String? = nil

    @Environment(\.isFocused) private var isFocused

    private var showCaption: Bool { !quietCaption || isFocused }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ZStack(alignment: .topLeading) {
                ZStack {
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(TVTheme.raise)
                        .frame(width: size, height: size)
                    if let imageURL {
                        TVCachedAsyncImage(url: imageURL, maxPixelSize: size * 1.5) { img in
                            img.resizable().scaledToFill()
                        } placeholder: {
                            Image(systemName: placeholderSymbol)
                                .font(.system(size: 40))
                                .foregroundStyle(TVTheme.muted)
                        }
                        .frame(width: size, height: size)
                        .clipped()
                        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                    } else {
                        Image(systemName: placeholderSymbol)
                            .font(.system(size: 40))
                            .foregroundStyle(TVTheme.muted)
                    }
                }
                if let badgeText, !badgeText.isEmpty {
                    Text(badgeText)
                        .font(.system(size: 12, weight: .heavy, design: .monospaced))
                        .foregroundStyle(Color.black)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(Color(red: 124 / 255, green: 230 / 255, blue: 160 / 255), in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                        .padding(10)
                }
            }
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .stroke(isFocused ? TVTheme.focusWhite : TVTheme.subtleLine, lineWidth: isFocused ? 4 : 1)
            )
            .shadow(color: isFocused ? Color.white.opacity(0.28) : .clear, radius: isFocused ? 14 : 0)
            .frame(width: size, height: size)
            .scaleEffect(isFocused ? 1.045 : 1.0)
            .animation(.easeOut(duration: 0.14), value: isFocused)

            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.system(size: 18, weight: isFocused ? .bold : .semibold))
                    .foregroundStyle(isFocused ? TVTheme.focusWhite : TVTheme.text.opacity(0.92))
                    .lineLimit(1)
                    .frame(width: size, alignment: .leading)
                if let subtitle, !subtitle.isEmpty {
                    Text(subtitle)
                        .font(.system(size: 15))
                        .foregroundStyle(isFocused ? TVTheme.text.opacity(0.85) : TVTheme.muted)
                        .lineLimit(1)
                        .frame(width: size, alignment: .leading)
                }
            }
            .frame(height: 44, alignment: .topLeading)
            .opacity(showCaption ? 1 : 0)
            .animation(.easeOut(duration: 0.14), value: isFocused)
        }
        .frame(width: size, alignment: .leading)
    }
}

// MARK: - Music Tab

struct TVMusicTab: View {
    @ObservedObject var appState: TVAppState
    @ObservedObject var audio: TVAudioPlaybackController

    @State private var query = ""
    @State private var shelves: [MusicShelf] = []
    @State private var searchResults: [TriboonCore.MusicTrack] = []
    @State private var isLoading = false
    @State private var errorText: String?
    @State private var searchTask: Task<Void, Never>?
    @FocusState private var focusedTrackId: String?

    init(appState: TVAppState) {
        self.appState = appState
        self.audio = appState.audioPlayer
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            // Pinned top header & now-playing bar outside the scroll view so starting audio never jumps cards.
            VStack(alignment: .leading, spacing: 16) {
                HStack(alignment: .center) {
                    Text("Music")
                        .font(.system(size: 38, weight: .bold))
                        .foregroundStyle(TVTheme.text)
                    Spacer()
                    HStack(spacing: 10) {
                        Image(systemName: "magnifyingglass")
                            .foregroundStyle(TVTheme.muted)
                        TextField("Search songs, artists, albums…", text: $query)
                            .foregroundStyle(TVTheme.text)
                            .onChange(of: query) { _, val in
                                scheduleSearch(val)
                            }
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 10)
                    .frame(width: 440)
                    .background(TVTheme.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).stroke(TVTheme.line, lineWidth: 1))
                    .padding(.trailing, 150) // Clear top-right live clock
                }
                .padding(.horizontal, 44)
                .focusSection()

                if audio.hasActiveAudio && !audio.isAudiobook {
                    nowPlayingBar
                        .padding(.horizontal, 44)
                        .focusSection()
                } else if let err = audio.errorMessage, !audio.isAudiobook {
                    audioErrorBar(message: err)
                        .padding(.horizontal, 44)
                        .focusSection()
                }
            }
            .padding(.top, 20)
            .padding(.bottom, 16)

            ScrollView(.vertical, showsIndicators: false) {
                VStack(alignment: .leading, spacing: 26) {
                    if isLoading {
                        HStack(spacing: 14) {
                            ProgressView()
                            Text("Loading music…").foregroundStyle(TVTheme.muted)
                        }
                        .padding(.horizontal, 44)
                    } else if let err = errorText {
                        Text(err)
                            .font(.callout)
                            .foregroundStyle(TVTheme.muted)
                            .padding(.horizontal, 44)
                    } else if !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        trackGrid(title: "Results (\(searchResults.count))", tracks: searchResults)
                    } else {
                        ForEach(shelves) { shelf in
                            if !shelf.items.isEmpty {
                                trackShelf(shelf: shelf)
                            }
                        }
                    }
                }
                .padding(.top, 8)
                .padding(.bottom, 72)
            }
            .focusSection()
        }
        .task {
            guard shelves.isEmpty, let api = appState.api else { return }
            isLoading = true
            defer { isLoading = false }
            do {
                let res = try await api.fetchMusicHome()
                shelves = (res.shelves ?? []).filter { !$0.items.isEmpty }
                if let firstId = shelves.first?.items.first?.id, focusedTrackId == nil {
                    focusedTrackId = firstId
                }
                if shelves.isEmpty {
                    errorText = "Search above to play any song from YouTube Music."
                }
            } catch {
                errorText = "Music requires yt-dlp on the Triboon server."
            }
        }
        .onDisappear {
            searchTask?.cancel()
            searchTask = nil
        }
    }

    private func audioErrorBar(message: String) -> some View {
        HStack(spacing: 14) {
            Image(systemName: "exclamationmark.triangle.fill")
                .foregroundStyle(TVTheme.coral)
            Text(message)
                .font(.system(size: 18, weight: .medium))
                .foregroundStyle(TVTheme.text)
                .lineLimit(2)
            Spacer()
            Button("Dismiss") { audio.dismissError() }
                .buttonStyle(TVQuietActionButtonStyle())
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 12)
        .background(TVTheme.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(TVTheme.coral.opacity(0.45), lineWidth: 1))
    }

    private var nowPlayingBar: some View {
        HStack(spacing: 18) {
            if let url = audio.artworkURL {
                TVCachedAsyncImage(url: url, maxPixelSize: 160) { img in
                    img.resizable().scaledToFill()
                } placeholder: {
                    Color.white.opacity(0.08)
                }
                .frame(width: 72, height: 72)
                .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
            }
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 10) {
                    if audio.isLoading { ProgressView().scaleEffect(0.75) }
                    Text(audio.title)
                        .font(.system(size: 21, weight: .bold))
                        .foregroundStyle(TVTheme.text)
                        .lineLimit(1)
                }
                Text(audio.isLoading ? "Starting playback…" : audio.subtitle)
                    .font(.system(size: 16))
                    .foregroundStyle(TVTheme.muted)
                    .lineLimit(1)
            }
            Spacer()
            Button {
                if let api = appState.api, let origin = appState.serverOrigin {
                    audio.playPreviousTrack(api: api, baseOrigin: origin)
                }
            } label: { Image(systemName: "backward.fill") }
            .accessibilityLabel("Previous track")
            .buttonStyle(TVPlayerBarButtonStyle())

            Button {
                audio.togglePlayPause()
            } label: { Image(systemName: audio.isPlaying ? "pause.fill" : "play.fill") }
            .accessibilityLabel(audio.isPlaying ? "Pause" : "Play")
            .buttonStyle(TVPlayerBarButtonStyle(prominent: true))
            .disabled(audio.isLoading)

            Button {
                if let api = appState.api, let origin = appState.serverOrigin {
                    audio.playNextTrack(api: api, baseOrigin: origin)
                }
            } label: { Image(systemName: "forward.fill") }
            .accessibilityLabel("Next track")
            .buttonStyle(TVPlayerBarButtonStyle())

            Button {
                audio.stop()
            } label: { Image(systemName: "stop.fill") }
            .accessibilityLabel("Stop")
            .buttonStyle(TVPlayerBarButtonStyle())
        }
        .padding(18)
        .background(Color(red: 0.06, green: 0.07, blue: 0.09).opacity(0.94), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    private func trackShelf(shelf: MusicShelf) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(shelf.title)
                .font(.system(size: 24, weight: .semibold))
                .foregroundStyle(TVTheme.text)
                .padding(.leading, 44)

            ScrollView(.horizontal, showsIndicators: false) {
                LazyHStack(spacing: 20) {
                    ForEach(shelf.items) { track in
                        musicCard(track: track, list: shelf.items)
                    }
                }
                .padding(.vertical, 12)
                .padding(.horizontal, 44)
            }
            .scrollClipDisabled()
        }
    }

    private func trackGrid(title: String, tracks: [TriboonCore.MusicTrack]) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            Text(title)
                .font(.system(size: 24, weight: .semibold))
                .foregroundStyle(TVTheme.text)
                .padding(.horizontal, 44)
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 220, maximum: 250), spacing: 24)], spacing: 26) {
                ForEach(tracks) { track in
                    musicCard(track: track, list: tracks)
                }
            }
            .padding(.vertical, 12)
            .padding(.horizontal, 44)
        }
    }

    private func musicCard(track: TriboonCore.MusicTrack, list: [TriboonCore.MusicTrack]) -> some View {
        Button {
            if let api = appState.api, let origin = appState.serverOrigin {
                appState.stopPlayback(saveProgress: true)
                audio.playMusicTrack(track, in: list, api: api, baseOrigin: origin)
            }
        } label: {
            TVSquareMediaCard(
                title: track.title,
                subtitle: track.artist,
                imageURL: track.thumbURL(baseOrigin: appState.serverOrigin),
                placeholderSymbol: "music.note",
                size: 220,
                quietCaption: false
            )
        }
        .buttonStyle(TVQuietCardButtonStyle())
        .focused($focusedTrackId, equals: track.id)
    }

    private func scheduleSearch(_ raw: String) {
        searchTask?.cancel()
        let q = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard q.count >= 2, let api = appState.api else {
            searchResults = []
            return
        }
        searchTask = Task {
            try? await Task.sleep(nanoseconds: 350_000_000)
            guard !Task.isCancelled else { return }
            isLoading = true
            defer { isLoading = false }
            searchResults = (try? await api.searchMusic(query: q)) ?? []
        }
    }
}

// MARK: - Audiobooks Tab

struct TVAudiobooksTab: View {
    private enum BrowseFilter: String, CaseIterable {
        case bestsellers = "Bestsellers"
        case classics = "Free Classics"
    }

    @ObservedObject var appState: TVAppState
    @ObservedObject var audio: TVAudioPlaybackController

    @State private var query = ""
    @State private var filter: BrowseFilter = .bestsellers
    @State private var books: [AudiobookItem] = []
    @State private var isLoading = false
    @State private var showChaptersSheet = false
    @State private var searchTask: Task<Void, Never>?
    @FocusState private var focusedBookId: String?

    init(appState: TVAppState) {
        self.appState = appState
        self.audio = appState.audioPlayer
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            // Pinned top header & now-playing / error bar OUTSIDE ScrollView so clicking a book never jumps the grid.
            VStack(alignment: .leading, spacing: 16) {
                HStack(alignment: .center, spacing: 20) {
                    Text("Audiobooks")
                        .font(.system(size: 38, weight: .bold))
                        .foregroundStyle(TVTheme.text)

                    if appState.serverHasAudiobookSources {
                        HStack(spacing: 10) {
                            ForEach(BrowseFilter.allCases, id: \.self) { mode in
                                Button(mode.rawValue) {
                                    guard filter != mode else { return }
                                    filter = mode
                                    query = ""
                                    Task { await loadBrowseList() }
                                }
                                .buttonStyle(TVQuietActionButtonStyle(active: filter == mode))
                            }
                        }
                    }

                    Spacer()

                    HStack(spacing: 10) {
                        Image(systemName: "magnifyingglass")
                            .foregroundStyle(TVTheme.muted)
                        TextField("Search audiobooks or authors…", text: $query)
                            .foregroundStyle(TVTheme.text)
                            .onChange(of: query) { _, val in
                                scheduleSearch(val)
                            }
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 10)
                    .frame(width: 400)
                    .background(TVTheme.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).stroke(TVTheme.line, lineWidth: 1))
                    .padding(.trailing, 150) // Clear top-right live clock
                }
                .padding(.horizontal, 44)
                .focusSection()

                if audio.hasActiveAudio && audio.isAudiobook {
                    audiobookNowPlayingBar
                        .padding(.horizontal, 44)
                        .focusSection()
                } else if let err = audio.errorMessage, audio.isAudiobook {
                    audiobookErrorBar(message: err)
                        .padding(.horizontal, 44)
                        .focusSection()
                }
            }
            .padding(.top, 20)
            .padding(.bottom, 14)

            ScrollView(.vertical, showsIndicators: false) {
                VStack(alignment: .leading, spacing: 20) {
                    if isLoading {
                        HStack(spacing: 14) {
                            ProgressView()
                            Text("Loading audiobooks…").foregroundStyle(TVTheme.muted)
                        }
                        .padding(.horizontal, 44)
                        .padding(.top, 12)
                    } else if books.isEmpty {
                        Text(query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                            ? "No audiobooks available right now."
                            : "No audiobooks matched \"\(query)\".")
                            .font(.callout)
                            .foregroundStyle(TVTheme.muted)
                            .padding(.horizontal, 44)
                            .padding(.top, 12)
                    } else {
                        LazyVGrid(columns: [GridItem(.adaptive(minimum: 220, maximum: 250), spacing: 26)], spacing: 28) {
                            ForEach(books) { book in
                                Button {
                                    if let api = appState.api, let origin = appState.serverOrigin {
                                        appState.stopPlayback(saveProgress: true)
                                        audio.playAudiobook(
                                            book,
                                            api: api,
                                            profileId: appState.activeProfileId,
                                            baseOrigin: origin,
                                            allowServerSources: appState.serverHasAudiobookSources
                                        )
                                    }
                                } label: {
                                    TVSquareMediaCard(
                                        title: book.title,
                                        subtitle: book.author,
                                        imageURL: book.coverURL(baseOrigin: appState.serverOrigin),
                                        placeholderSymbol: "headphones",
                                        size: 220,
                                        quietCaption: false,
                                        badgeText: book.isPublicDomain ? "FREE" : nil
                                    )
                                }
                                .buttonStyle(TVQuietCardButtonStyle())
                                .focused($focusedBookId, equals: book.id)
                            }
                        }
                        .padding(.vertical, 12)
                        .padding(.horizontal, 44)
                    }
                }
                .padding(.bottom, 72)
            }
            .focusSection()
        }
        .sheet(isPresented: $showChaptersSheet) {
            VStack(alignment: .leading, spacing: 20) {
                Text("Chapters — \(audio.title)")
                    .font(.system(size: 30, weight: .bold))
                    .foregroundStyle(TVTheme.text)
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 8) {
                        if audio.isMultiTrackAudiobook {
                            ForEach(audio.audiobookTracks) { tr in
                                Button {
                                    audio.playAudiobookTrack(at: tr.index)
                                    showChaptersSheet = false
                                } label: {
                                    HStack {
                                        Text(tr.title).font(.system(size: 20, weight: .semibold)).lineLimit(1)
                                        Spacer()
                                        Text("Part \(tr.index + 1)")
                                            .font(.system(size: 16, design: .monospaced))
                                            .opacity(0.7)
                                    }
                                    .padding(.horizontal, 20)
                                    .padding(.vertical, 14)
                                }
                                .buttonStyle(TVQuietRowButtonStyle(selected: tr.index == audio.audiobookTrackIndex))
                            }
                        } else {
                            ForEach(audio.chapters) { ch in
                                Button {
                                    audio.seek(to: ch.startSeconds)
                                    showChaptersSheet = false
                                } label: {
                                    HStack {
                                        Text(ch.title).font(.system(size: 20, weight: .semibold)).lineLimit(1)
                                        Spacer()
                                        Text(formatAudioTime(ch.startSeconds))
                                            .font(.system(size: 16, design: .monospaced))
                                            .opacity(0.7)
                                    }
                                    .padding(.horizontal, 20)
                                    .padding(.vertical, 14)
                                }
                                .buttonStyle(TVQuietRowButtonStyle(selected: false))
                            }
                        }
                    }
                }
            }
            .padding(48)
            .background(TVTheme.ink.ignoresSafeArea())
        }
        .task {
            if !appState.serverHasAudiobookSources {
                filter = .classics
            }
            guard books.isEmpty else { return }
            await loadBrowseList()
        }
        .onChange(of: books.first?.id) { _, firstId in
            if let firstId, focusedBookId == nil, query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) {
                    if focusedBookId == nil {
                        focusedBookId = firstId
                    }
                }
            }
        }
        .onDisappear {
            searchTask?.cancel()
            searchTask = nil
        }
    }

    private func loadBrowseList() async {
        guard let api = appState.api else { return }
        isLoading = true
        defer { isLoading = false }
        if filter == .classics || !appState.serverHasAudiobookSources {
            let classics = (try? await api.browsePubAudio(genre: "Detective Fiction")) ?? []
            books = classics.map(\.asAudiobookItem)
            return
        }
        let catalog = (try? await api.browseAudiobooks(sort: "bestsellers")) ?? []
        if !catalog.isEmpty {
            books = catalog
        } else {
            let classics = (try? await api.browsePubAudio(genre: "Detective Fiction")) ?? []
            books = classics.map(\.asAudiobookItem)
        }
    }

    private func audiobookErrorBar(message: String) -> some View {
        HStack(spacing: 14) {
            Image(systemName: "exclamationmark.triangle.fill")
                .foregroundStyle(TVTheme.coral)
            Text(message)
                .font(.system(size: 18, weight: .medium))
                .foregroundStyle(TVTheme.text)
                .lineLimit(2)
            Spacer()
            Button("Dismiss") { audio.dismissError() }
                .buttonStyle(TVQuietActionButtonStyle())
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 12)
        .background(TVTheme.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(TVTheme.coral.opacity(0.45), lineWidth: 1))
    }

    private var audiobookNowPlayingBar: some View {
        HStack(spacing: 16) {
            if let url = audio.artworkURL {
                TVCachedAsyncImage(url: url, maxPixelSize: 160) { img in
                    img.resizable().scaledToFill()
                } placeholder: {
                    Color.white.opacity(0.08)
                }
                .frame(width: 68, height: 68)
                .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
            }
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 10) {
                    if audio.isLoading { ProgressView().scaleEffect(0.75) }
                    Text(audio.title)
                        .font(.system(size: 21, weight: .bold))
                        .foregroundStyle(TVTheme.text)
                        .lineLimit(1)
                }
                if audio.isLoading {
                    Text("Loading audiobook…")
                        .font(.system(size: 16))
                        .foregroundStyle(TVTheme.muted)
                        .lineLimit(1)
                } else if audio.isMultiTrackAudiobook {
                    Text("\(audio.subtitle) · Part \(audio.audiobookTrackIndex + 1)/\(audio.audiobookTracks.count) · \(formatAudioTime(audio.currentSeconds)) / \(formatAudioTime(audio.durationSeconds))")
                        .font(.system(size: 15, design: .monospaced))
                        .foregroundStyle(TVTheme.muted)
                        .lineLimit(1)
                } else {
                    Text("\(audio.subtitle) · \(formatAudioTime(audio.currentSeconds)) / \(formatAudioTime(audio.durationSeconds))")
                        .font(.system(size: 16, design: .monospaced))
                        .foregroundStyle(TVTheme.muted)
                        .lineLimit(1)
                }
            }
            Spacer()
            if audio.isMultiTrackAudiobook {
                Button { audio.playPreviousAudiobookTrack() } label: { Image(systemName: "backward.end.fill") }
                    .accessibilityLabel("Previous chapter")
                    .buttonStyle(TVPlayerBarButtonStyle())
            }
            Button { audio.seek(by: -30) } label: { Image(systemName: "gobackward.30") }
                .accessibilityLabel("Back 30 seconds")
                .buttonStyle(TVPlayerBarButtonStyle())
                .disabled(audio.isLoading)
            Button {
                audio.togglePlayPause()
            } label: { Image(systemName: audio.isPlaying ? "pause.fill" : "play.fill") }
            .accessibilityLabel(audio.isPlaying ? "Pause" : "Play")
            .buttonStyle(TVPlayerBarButtonStyle(prominent: true))
            .disabled(audio.isLoading)
            Button { audio.seek(by: 30) } label: { Image(systemName: "goforward.30") }
                .accessibilityLabel("Forward 30 seconds")
                .buttonStyle(TVPlayerBarButtonStyle())
                .disabled(audio.isLoading)
            if audio.isMultiTrackAudiobook {
                Button { audio.playNextAudiobookTrack() } label: { Image(systemName: "forward.end.fill") }
                    .accessibilityLabel("Next chapter")
                    .buttonStyle(TVPlayerBarButtonStyle())
            }
            Button(String(format: "%.2g×", audio.speed)) { audio.cycleSpeed() }
                .buttonStyle(TVQuietActionButtonStyle())
            if !audio.chapters.isEmpty || audio.isMultiTrackAudiobook {
                Button("Chapters") { showChaptersSheet = true }
                    .buttonStyle(TVQuietActionButtonStyle())
            }
            Button { audio.stop() } label: { Image(systemName: "stop.fill") }
                .accessibilityLabel("Stop")
                .buttonStyle(TVPlayerBarButtonStyle())
        }
        .padding(16)
        .background(Color(red: 0.06, green: 0.07, blue: 0.09).opacity(0.94), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    private func formatAudioTime(_ sec: Double) -> String {
        let s = max(0, Int(sec.rounded()))
        let h = s / 3600
        let m = (s % 3600) / 60
        let r = s % 60
        return h > 0 ? String(format: "%d:%02d:%02d", h, m, r) : String(format: "%d:%02d", m, r)
    }

    private func scheduleSearch(_ raw: String) {
        searchTask?.cancel()
        let q = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let api = appState.api else { return }
        if q.isEmpty {
            searchTask = Task { await loadBrowseList() }
            return
        }
        guard q.count >= 2 else { return }
        searchTask = Task {
            try? await Task.sleep(nanoseconds: 350_000_000)
            guard !Task.isCancelled else { return }
            isLoading = true
            defer { isLoading = false }
            if filter == .classics || !appState.serverHasAudiobookSources {
                let pub = (try? await api.searchPubAudio(query: q)) ?? []
                books = pub.map(\.asAudiobookItem)
            } else {
                async let catalogTask = (try? await api.searchAudiobooks(query: q)) ?? []
                async let pubTask = (try? await api.searchPubAudio(query: q)) ?? []
                let (catalog, pub) = await (catalogTask, pubTask)
                books = catalog + pub.map(\.asAudiobookItem)
            }
        }
    }
}
