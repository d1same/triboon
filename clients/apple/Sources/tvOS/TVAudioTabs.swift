import AVFoundation
import SwiftUI
import TriboonCore

/// Lightweight native audio coordinator for tvOS Music & Audiobooks (single shared AVPlayer, zero leaks).
@MainActor
final class TVAudioPlaybackController: ObservableObject {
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

    var hasActiveAudio: Bool { !title.isEmpty }

    private let player = AVPlayer()
    private var queue: [TriboonCore.MusicTrack] = []
    private var queueIndex: Int = 0
    private var timeObserver: Any?
    private var endObserver: NSObjectProtocol?
    private var loadTask: Task<Void, Never>?
    private var activeAudiobookKey: String?
    private var activeAudiobookMeta: WatchRowMeta?

    var onSaveAudiobookProgress: ((String, Double, Double, WatchRowMeta?) -> Void)?

    func playMusicTrack(_ track: TriboonCore.MusicTrack, in list: [TriboonCore.MusicTrack], api: TriboonAPIClient, baseOrigin: String) {
        stop(saveProgress: true)
        queue = list.isEmpty ? [track] : list
        queueIndex = queue.firstIndex(where: { $0.id == track.id }) ?? 0
        isAudiobook = false
        chapters = []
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

    private func loadCurrentQueueTrack(api: TriboonAPIClient, baseOrigin: String) {
        guard queueIndex >= 0 && queueIndex < queue.count else { return }
        let track = queue[queueIndex]
        title = track.title
        subtitle = track.artist ?? track.album ?? "Music"
        artworkURL = track.thumbURL(baseOrigin: baseOrigin)
        durationSeconds = track.duration ?? 0
        currentSeconds = 0
        isLoading = true

        loadTask?.cancel()
        loadTask = Task { @MainActor [weak self] in
            guard let self else { return }
            defer { self.isLoading = false }
            let resolvedURL: URL? = {
                if let raw = track.streamUrl,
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
            guard !Task.isCancelled, let finalURL else { return }
            self.startItem(url: finalURL, startAt: 0) { [weak self] in
                self?.playNextTrack(api: api, baseOrigin: baseOrigin)
            }
        }
    }

    func playAudiobook(
        _ book: AudiobookItem,
        resumeAt: Double = 0,
        api: TriboonAPIClient,
        profileId: String,
        baseOrigin: String
    ) {
        stop(saveProgress: true)
        isAudiobook = true
        title = book.title
        subtitle = book.author ?? "Audiobook"
        artworkURL = book.coverURL(baseOrigin: baseOrigin)
        durationSeconds = Double((book.runtimeMin ?? 0) * 60)
        currentSeconds = resumeAt
        chapters = []
        activeAudiobookKey = "audiobook:\(book.id)"
        activeAudiobookMeta = WatchRowMeta(
            title: book.title,
            episodeTitle: book.author,
            type: "audiobook",
            poster: book.cover
        )
        isLoading = true

        loadTask?.cancel()
        loadTask = Task { @MainActor [weak self] in
            guard let self else { return }
            defer { self.isLoading = false }
            async let chapTask: [AudiobookChapter] = {
                if let asin = book.asin, !asin.isEmpty {
                    return (try? await api.fetchAudiobookChapters(asin: asin)) ?? []
                }
                return []
            }()
            let estDur = Double((book.runtimeMin ?? 0) * 60)
            let frac = (estDur > 60 && resumeAt > 5) ? min(0.96, resumeAt / estDur) : 0
            guard let resp = try? await api.playAudiobook(title: book.title, author: book.author, profileId: profileId, resumeFrac: frac),
                  !Task.isCancelled,
                  let url = resp.preferredAppleURL(baseOrigin: baseOrigin, startSeconds: resumeAt)
            else {
                self.title = ""
                return
            }
            let chaps = await chapTask
            guard !Task.isCancelled else { return }
            self.chapters = chaps
            if let dur = resp.duration, dur > 1 { self.durationSeconds = dur }
            let isHLS = url.absoluteString.lowercased().contains(".m3u8")
            self.startItem(url: url, startAt: isHLS ? 0 : resumeAt, onEnd: nil)
        }
    }

    func togglePlayPause() {
        if isPlaying {
            player.pause()
            isPlaying = false
            saveProgressIfAudiobook()
        } else {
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
        isPlaying = false
        isLoading = false
        title = ""
        subtitle = ""
        artworkURL = nil
        currentSeconds = 0
        durationSeconds = 0
        chapters = []
        activeAudiobookKey = nil
        activeAudiobookMeta = nil
    }

    private func saveProgressIfAudiobook() {
        guard isAudiobook, let key = activeAudiobookKey, currentSeconds >= 5 else { return }
        onSaveAudiobookProgress?(key, currentSeconds, durationSeconds, activeAudiobookMeta)
    }

    private func startItem(url: URL, startAt: Double, onEnd: (() -> Void)?) {
        clearObservers()
        let item = AVPlayerItem(url: url)
        player.replaceCurrentItem(with: item)
        if startAt > 1 {
            player.seek(to: CMTime(seconds: startAt, preferredTimescale: 600))
        }
        timeObserver = player.addPeriodicTimeObserver(
            forInterval: CMTime(seconds: 1, preferredTimescale: 2),
            queue: .main
        ) { [weak self] time in
            Task { @MainActor [weak self] in
                guard let self else { return }
                let s = time.seconds
                if s.isFinite && s >= 0 { self.currentSeconds = s }
                let d = self.player.currentItem?.duration.seconds ?? 0
                if d.isFinite && d > 1 { self.durationSeconds = d }
                self.isPlaying = self.player.timeControlStatus == .playing
            }
        }
        endObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemDidPlayToEndTime,
            object: item,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self else { return }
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

    @Environment(\.isFocused) private var isFocused

    private var showCaption: Bool { !quietCaption || isFocused }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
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

    init(appState: TVAppState) {
        self.appState = appState
        self.audio = appState.audioPlayer
    }

    var body: some View {
        ScrollView(.vertical, showsIndicators: false) {
            VStack(alignment: .leading, spacing: 26) {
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

                if audio.hasActiveAudio && !audio.isAudiobook {
                    nowPlayingBar
                        .padding(.horizontal, 44)
                }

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
            .padding(.top, 20)
            .padding(.bottom, 72)
        }
        .task {
            guard shelves.isEmpty, let api = appState.api else { return }
            isLoading = true
            defer { isLoading = false }
            do {
                let res = try await api.fetchMusicHome()
                shelves = (res.shelves ?? []).filter { !$0.items.isEmpty }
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
                Text(audio.title)
                    .font(.system(size: 21, weight: .bold))
                    .foregroundStyle(TVTheme.text)
                    .lineLimit(1)
                Text(audio.subtitle)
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
            .buttonStyle(TVQuietIconButtonStyle(size: 46))

            Button {
                audio.togglePlayPause()
            } label: { Image(systemName: audio.isPlaying ? "pause.fill" : "play.fill") }
            .buttonStyle(TVQuietActionButtonStyle(prominent: true))

            Button {
                if let api = appState.api, let origin = appState.serverOrigin {
                    audio.playNextTrack(api: api, baseOrigin: origin)
                }
            } label: { Image(systemName: "forward.fill") }
            .buttonStyle(TVQuietIconButtonStyle(size: 46))

            Button {
                audio.stop()
            } label: { Image(systemName: "stop.fill") }
            .buttonStyle(TVQuietIconButtonStyle(size: 46))
        }
        .padding(18)
        .background(TVTheme.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(TVTheme.line, lineWidth: 1))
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
    @ObservedObject var appState: TVAppState
    @ObservedObject var audio: TVAudioPlaybackController

    @State private var query = ""
    @State private var books: [AudiobookItem] = []
    @State private var isLoading = false
    @State private var showChaptersSheet = false
    @State private var searchTask: Task<Void, Never>?

    init(appState: TVAppState) {
        self.appState = appState
        self.audio = appState.audioPlayer
    }

    var body: some View {
        ScrollView(.vertical, showsIndicators: false) {
            VStack(alignment: .leading, spacing: 26) {
                HStack(alignment: .center) {
                    Text("Audiobooks")
                        .font(.system(size: 38, weight: .bold))
                        .foregroundStyle(TVTheme.text)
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
                    .frame(width: 440)
                    .background(TVTheme.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).stroke(TVTheme.line, lineWidth: 1))
                    .padding(.trailing, 150) // Clear top-right live clock
                }
                .padding(.horizontal, 44)

                if audio.hasActiveAudio && audio.isAudiobook {
                    audiobookNowPlayingBar
                        .padding(.horizontal, 44)
                }

                if isLoading {
                    HStack(spacing: 14) {
                        ProgressView()
                        Text("Loading audiobooks…").foregroundStyle(TVTheme.muted)
                    }
                    .padding(.horizontal, 44)
                } else {
                    LazyVGrid(columns: [GridItem(.adaptive(minimum: 220, maximum: 250), spacing: 26)], spacing: 28) {
                        ForEach(books) { book in
                            Button {
                                if let api = appState.api, let origin = appState.serverOrigin {
                                    appState.stopPlayback(saveProgress: true)
                                    let savedPos = appState.watchRow(forKey: "audiobook:\(book.id)")?.position ?? 0
                                    audio.playAudiobook(book, resumeAt: savedPos, api: api, profileId: appState.activeProfileId, baseOrigin: origin)
                                }
                            } label: {
                                TVSquareMediaCard(
                                    title: book.title,
                                    subtitle: book.author,
                                    imageURL: book.coverURL(baseOrigin: appState.serverOrigin),
                                    placeholderSymbol: "headphones",
                                    size: 220,
                                    quietCaption: false
                                )
                            }
                            .buttonStyle(TVQuietCardButtonStyle())
                        }
                    }
                    .padding(.vertical, 12)
                    .padding(.horizontal, 44)
                }
            }
            .padding(.top, 20)
            .padding(.bottom, 72)
        }
        .sheet(isPresented: $showChaptersSheet) {
            VStack(alignment: .leading, spacing: 20) {
                Text("Chapters — \(audio.title)")
                    .font(.system(size: 30, weight: .bold))
                    .foregroundStyle(TVTheme.text)
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 8) {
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
            .padding(48)
            .background(TVTheme.ink.ignoresSafeArea())
        }
        .task {
            guard books.isEmpty, let api = appState.api else { return }
            isLoading = true
            defer { isLoading = false }
            books = (try? await api.browseAudiobooks(sort: "bestsellers")) ?? []
        }
        .onDisappear {
            searchTask?.cancel()
            searchTask = nil
        }
    }

    private var audiobookNowPlayingBar: some View {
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
                Text(audio.title)
                    .font(.system(size: 21, weight: .bold))
                    .foregroundStyle(TVTheme.text)
                    .lineLimit(1)
                Text("\(audio.subtitle) · \(formatAudioTime(audio.currentSeconds)) / \(formatAudioTime(audio.durationSeconds))")
                    .font(.system(size: 16, design: .monospaced))
                    .foregroundStyle(TVTheme.muted)
                    .lineLimit(1)
            }
            Spacer()
            Button("-30s") { audio.seek(by: -30) }.buttonStyle(TVQuietActionButtonStyle())
            Button {
                audio.togglePlayPause()
            } label: { Image(systemName: audio.isPlaying ? "pause.fill" : "play.fill") }
            .buttonStyle(TVQuietActionButtonStyle(prominent: true))
            Button("+30s") { audio.seek(by: 30) }.buttonStyle(TVQuietActionButtonStyle())
            Button(String(format: "%.2g×", audio.speed)) { audio.cycleSpeed() }.buttonStyle(TVQuietActionButtonStyle())
            if !audio.chapters.isEmpty {
                Button("Chapters") { showChaptersSheet = true }.buttonStyle(TVQuietActionButtonStyle())
            }
            Button { audio.stop() } label: { Image(systemName: "stop.fill") }.buttonStyle(TVQuietIconButtonStyle(size: 46))
        }
        .padding(18)
        .background(TVTheme.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(TVTheme.line, lineWidth: 1))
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
            searchTask = Task {
                books = (try? await api.browseAudiobooks(sort: "bestsellers")) ?? []
            }
            return
        }
        guard q.count >= 2 else { return }
        searchTask = Task {
            try? await Task.sleep(nanoseconds: 350_000_000)
            guard !Task.isCancelled else { return }
            isLoading = true
            defer { isLoading = false }
            books = (try? await api.searchAudiobooks(query: q)) ?? []
        }
    }
}
