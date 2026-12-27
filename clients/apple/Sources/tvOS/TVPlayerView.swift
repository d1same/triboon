import AVKit
import SwiftUI
import TriboonCore

private extension View {
    // Keep times readable over bright video without changing the seek bar or header layout.
    func playerTimeContrast() -> some View {
        foregroundStyle(Color.white)
            .background {
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(Color.black.opacity(0.62))
                    .padding(.horizontal, -7)
                    .padding(.vertical, -3)
            }
    }
}

/// Quiet Graphite full-screen video loading screen matching `#playerLoader` in `web/index.html`.
struct TVPlayerLoadingOverlay: View {
    let title: String
    let subtitle: String
    let backdropURL: URL?
    let stage: String
    var onCancel: (() -> Void)? = nil

    @State private var sweep = false

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()

            if let backdropURL {
                GeometryReader { geo in
                    TVCachedAsyncImage(url: backdropURL, maxPixelSize: 780) { img in
                        img.resizable()
                            .scaledToFill()
                            .frame(width: geo.size.width, height: geo.size.height)
                            .clipped()
                            .blur(radius: 16)
                            .opacity(0.36)
                            .scaleEffect(1.06)
                    } placeholder: {
                        Color.clear
                    }
                }
                .ignoresSafeArea()
                .allowsHitTesting(false)
            }

            Color.black.opacity(0.46).ignoresSafeArea()

            VStack(spacing: 22) {
                Image("TriboonWordmark")
                    .resizable()
                    .scaledToFit()
                    .frame(height: 44)
                    .accessibilityLabel("Triboon")

                VStack(spacing: 8) {
                    Text(title)
                        .font(.system(size: 32, weight: .bold))
                        .foregroundStyle(TVTheme.text.opacity(0.95))
                        .multilineTextAlignment(.center)
                        .lineLimit(2)

                    if !subtitle.isEmpty {
                        Text(subtitle)
                            .font(.system(size: 20, weight: .medium))
                            .foregroundStyle(TVTheme.muted)
                            .lineLimit(1)
                    }
                }
                .frame(maxWidth: 780)

                ZStack(alignment: .leading) {
                    Capsule().fill(Color.white.opacity(0.16))
                    GeometryReader { geo in
                        Capsule()
                            .fill(
                                LinearGradient(
                                    colors: [.clear, TVTheme.focusWhite, .white, TVTheme.focusWhite, .clear],
                                    startPoint: .leading,
                                    endPoint: .trailing
                                )
                            )
                            .frame(width: geo.size.width * 0.56)
                            .offset(x: sweep ? geo.size.width * 1.15 : -geo.size.width * 0.65)
                    }
                }
                .frame(width: 400, height: 5)
                .clipShape(Capsule())
                .padding(.top, 4)

                Text(stage.uppercased())
                    .font(.system(size: 16, weight: .bold, design: .monospaced))
                    .tracking(2.4)
                    .foregroundStyle(TVTheme.text.opacity(0.68))

                if let onCancel {
                    Button("Cancel") {
                        onCancel()
                    }
                    .buttonStyle(TVQuietActionButtonStyle())
                    .padding(.top, 14)
                }
            }
            .padding(48)
        }
        .onAppear {
            sweep = false
            withAnimation(.easeInOut(duration: 1.35).repeatForever(autoreverses: false)) {
                sweep = true
            }
        }
        .onDisappear {
            sweep = false
        }
        .onExitCommand {
            onCancel?()
        }
    }
}

struct TVPlayerView: View {
    private enum ControlFocus: Hashable {
        case seekBar, back10, playPause, fwd10, nextEp, episodes, subtitles, audio, versions, aspect
        case prevCh, channels, recentCh, pip, favCh, nextCh
    }

    @ObservedObject var appState: TVAppState
    @ObservedObject var playback: TriboonPlaybackCoordinator
    let request: TriboonPlaybackRequest

    @State private var showOSD = true
    @State private var showChannelDrawer = false
    @State private var showSubtitlesSheet = false
    @State private var showAudioSheet = false
    @State private var showEpisodesSheet = false
    @State private var showVersionsSheet = false
    @State private var subtitleTracks: [MediaTrackOption] = []
    @State private var audioTracks: [MediaTrackOption] = []
    @State private var versionCandidates: [SourceCandidate] = []
    @State private var isLoadingVersions = false
    @State private var hideTask: Task<Void, Never>?
    @State private var focusTask: Task<Void, Never>?
    @FocusState private var focusedControl: ControlFocus?
    @FocusState private var wakeAnchorFocused: Bool
    @FocusState private var skipButtonFocused: Bool

    private static let subtitleLanguages: [(code: String, name: String)] = [
        ("en", "English"), ("es", "Spanish"), ("fr", "French"), ("de", "German"),
        ("fa", "Persian"), ("ar", "Arabic"), ("pt", "Portuguese"), ("it", "Italian"),
        ("ru", "Russian"), ("ja", "Japanese"), ("ko", "Korean"), ("zh", "Chinese"),
    ]

    init(appState: TVAppState, request: TriboonPlaybackRequest) {
        self.appState = appState
        self.playback = appState.playback
        self.request = request
    }

    // Match the seek bar's two rounded labels while the preview is visible.
    // The post-playback fallback has its own countdown. A growing HLS edge
    // is never a substitute for the full title duration.
    private var displayedUpNextCountdown: Int? {
        guard let countdown = appState.upNextCountdown else { return nil }
        if playback.hasReachedEnd { return countdown }
        let remaining = playback.totalDurationSeconds.rounded() - playback.currentSeconds.rounded()
        guard playback.totalDurationSeconds > 90, remaining.isFinite,
              remaining >= 0, remaining <= 25 else { return nil }
        return max(1, Int(remaining))
    }

    private var showLoader: Bool {
        !playback.hasStartedRendering || playback.isBuffering
    }

    private var currentChannel: IPTVChannel? {
        guard request.isLive else { return nil }
        return appState.channel(forIdx: appState.activeLiveChannelIdx)
    }

    private func revealOSD(focus target: ControlFocus? = nil) {
        appState.hideLiveChannelBanner()
        focusTask?.cancel()
        showOSD = true
        wakeAnchorFocused = false
        let desired = target ?? focusedControl ?? .playPause
        focusTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 20_000_000)
            guard !Task.isCancelled, showOSD else { return }
            focusedControl = desired
        }
        scheduleAutoHide()
    }

    private func hideOSD() {
        hideTask?.cancel()
        focusTask?.cancel()
        withAnimation(.easeOut(duration: 0.22)) {
            showOSD = false
        }
        focusTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 50_000_000)
            guard !Task.isCancelled, !showOSD else { return }
            wakeAnchorFocused = true
        }
    }

    private var anySheetOpen: Bool {
        showChannelDrawer || showSubtitlesSheet || showAudioSheet || showEpisodesSheet || showVersionsSheet
    }

    private func scheduleAutoHide() {
        hideTask?.cancel()
        guard playback.isPlaying && !anySheetOpen else { return }
        hideTask = Task {
            try? await Task.sleep(nanoseconds: 5_000_000_000)
            if !Task.isCancelled && playback.isPlaying && !anySheetOpen {
                await MainActor.run {
                    hideOSD()
                }
            }
        }
    }

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()

            // The picture size button is Live TV only, so its choice must never reshape a movie.
            TVVideoLayerView(playback: playback, aspectMode: request.isLive ? appState.playerAspectMode : "fit")
                .ignoresSafeArea()

            // Hidden focus anchor ONLY when OSD is collapsed AND no Skip button is active so pressing
            // Select / Arrows wakes controls without stealing focus from Skip Recap / Skip Intro!
            if !showOSD && !showLoader && appState.activeSkipSegment == nil {
                Button {
                    revealOSD(focus: .playPause)
                } label: {
                    Color.clear.frame(width: 4, height: 4)
                }
                .buttonStyle(TVInvisibleFocusButtonStyle())
                .focusEffectDisabled(true)
                .focused($wakeAnchorFocused)
                .onAppear { wakeAnchorFocused = true }
                .onMoveCommand { direction in
                    if request.isLive {
                        if direction == .up || direction == .down {
                            appState.zapIPTV(direction: direction == .up ? 1 : -1)
                            return
                        }
                        if direction == .right {
                            appState.switchToPreviousIPTVChannel()
                            return
                        }
                        if direction == .left {
                            hideTask?.cancel()
                            showChannelDrawer = true
                            return
                        }
                    }
                    revealOSD(focus: request.isLive ? .playPause : .seekBar)
                }
            }

            // Quiet Graphite Video Loading Screen (stays seamlessly over AVPlayer until first frame renders)
            if showLoader {
                TVPlayerLoadingOverlay(
                    title: request.title,
                    subtitle: request.subtitle,
                    backdropURL: request.backdropURL,
                    stage: request.isLive ? "TUNING CHANNEL" : (playback.hasStartedRendering ? "BUFFERING" : "PREPARING"),
                    onCancel: { appState.stopPlayback() }
                )
                .transition(.opacity)
            }

            // Quiet Graphite Player OSD (controls, seek bar, subtitles, audio, Live TV channels)
            if showOSD && !showLoader {
                playerOSDOverlay
                    .transition(.opacity)
            }

            // Sidecar WebVTT subtitle overlay (above OSD bottom scrim so text stays crisp white,
            // lifts cleanly above the Quiet Monochrome seek bar when OSD is visible)
            if !request.isLive, let subText = playback.activeSubtitleText, !subText.isEmpty, !showLoader {
                VStack {
                    Spacer()
                    Text(subText)
                        .font(.system(size: tvSubtitleFontSize, weight: .semibold))
                        .foregroundStyle(.white)
                        .multilineTextAlignment(.center)
                        .shadow(color: .black.opacity(0.95), radius: 4, x: 0, y: 2)
                        .padding(.horizontal, 24)
                        .padding(.vertical, 10)
                        .background(Color.black.opacity(0.72), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                        .padding(.horizontal, 80)
                        .padding(.bottom, showOSD ? 224 : 58)
                }
                .allowsHitTesting(false)
            }

            // Rich TiviMate-style Live TV Channel Banner on channel switch (auto-fades in 3.2s)
            if request.isLive && appState.liveBannerVisible && !showOSD && !showLoader && !showChannelDrawer,
               let ch = currentChannel {
                liveChannelInfoBanner(channel: ch)
                    .transition(.opacity)
                    .allowsHitTesting(false)
            }

            // Live channel zap toast or playback status toast (auto-sync, audio switch, auto-advance)
            if let toast = appState.liveZapToast ?? appState.playbackStatusToast {
                VStack {
                    Text(toast)
                        .font(.system(size: 22, weight: .semibold))
                        .foregroundStyle(TVTheme.text)
                        .padding(.horizontal, 26)
                        .padding(.vertical, 14)
                        .background(TVTheme.surface.opacity(0.95), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(TVTheme.line, lineWidth: 1))
                        .padding(.top, 42)
                    Spacer()
                }
            }

            // Floating Skip Intro / Skip Recap / Skip Credits button + circular X dismiss button
            if !request.isLive, !showLoader, !anySheetOpen, let seg = appState.activeSkipSegment, displayedUpNextCountdown == nil {
                VStack {
                    Spacer()
                    HStack(spacing: 12) {
                        Spacer()
                        Button {
                            appState.skipActiveSegment()
                        } label: {
                            HStack(spacing: 10) {
                                Image(systemName: "forward.end.fill")
                                Text(seg.kind == "credits" ? "Skip Credits" : (seg.kind == "recap" ? "Skip Recap" : "Skip Intro"))
                            }
                        }
                        .buttonStyle(TVQuietActionButtonStyle(prominent: true))
                        .focused($skipButtonFocused)

                        Button {
                            appState.dismissActiveSkipSegment()
                        } label: {
                            Image(systemName: "xmark")
                        }
                        .accessibilityLabel("Dismiss skip")
                        .buttonStyle(TVPlayerBarButtonStyle())
                    }
                    .onAppear {
                        if !showOSD { skipButtonFocused = true }
                    }
                    .onChange(of: showOSD) { _, visible in
                        if !visible && appState.activeSkipSegment != nil {
                            skipButtonFocused = true
                        }
                    }
                    .onMoveCommand { direction in
                        if direction == .down && !showOSD {
                            revealOSD(focus: .seekBar)
                        }
                    }
                    .padding(.trailing, 56)
                    .padding(.bottom, showOSD ? 230 : 64)
                }
            }

            // Floating Up Next countdown card near end of TV episode
            if !request.isLive, !showLoader, !anySheetOpen,
               let countdown = displayedUpNextCountdown,
               let nextEp = appState.activePlaybackContext?.nextEpisode,
               let seasonNum = appState.activePlaybackContext?.season {
                VStack {
                    Spacer()
                    HStack {
                        Spacer()
                        tvUpNextCard(season: nextEp.seasonNumber ?? seasonNum, episode: nextEp, countdown: countdown)
                            .padding(.trailing, 56)
                            .padding(.bottom, showOSD ? 230 : 60)
                    }
                }
            }
        }
        .animation(.easeOut(duration: 0.24), value: showLoader)
        .animation(.easeOut(duration: 0.2), value: showOSD)
        .onAppear {
            revealOSD(focus: .playPause)
        }
        .onChange(of: request.id) { _, _ in
            guard !request.isLive else { return }
            showEpisodesSheet = false
            revealOSD(focus: .playPause)
        }
        .onDisappear {
            hideTask?.cancel()
            hideTask = nil
            focusTask?.cancel()
            focusTask = nil
        }
        .onChange(of: showLoader) { wasLoading, isLoading in
            if wasLoading && !isLoading {
                revealOSD(focus: .playPause)
            }
        }
        .onChange(of: playback.isPlaying) { _, playing in
            if playing {
                scheduleAutoHide()
            } else {
                if !playback.isBuffering && appState.activePlayback?.id == request.id {
                    appState.checkpointPlayback()
                }
                hideTask?.cancel()
                revealOSD(focus: .playPause)
            }
        }
        .onChange(of: focusedControl) { _, _ in
            if showOSD { scheduleAutoHide() }
        }
        .onPlayPauseCommand {
            playback.togglePlayPause()
            revealOSD(focus: .playPause)
        }
        .onExitCommand {
            if showChannelDrawer {
                showChannelDrawer = false
                scheduleAutoHide()
            } else if showSubtitlesSheet {
                showSubtitlesSheet = false
                scheduleAutoHide()
            } else if showAudioSheet {
                showAudioSheet = false
                scheduleAutoHide()
            } else if showEpisodesSheet {
                showEpisodesSheet = false
                scheduleAutoHide()
            } else if showVersionsSheet {
                showVersionsSheet = false
                scheduleAutoHide()
            } else if displayedUpNextCountdown != nil {
                appState.dismissUpNext()
            } else if appState.activeSkipSegment != nil {
                appState.dismissActiveSkipSegment()
            } else if showOSD && !showLoader {
                appState.checkpointPlayback()
                hideOSD()
            } else {
                appState.stopPlayback()
            }
        }
        .sheet(isPresented: $showChannelDrawer) {
            liveChannelDrawerSheet
        }
        .sheet(isPresented: $showSubtitlesSheet) {
            subtitlePickerSheet
        }
        .sheet(isPresented: $showAudioSheet) {
            audioPickerSheet
        }
        .sheet(isPresented: $showEpisodesSheet) {
            episodesDrawerSheet
        }
        .sheet(isPresented: $showVersionsSheet) {
            versionsDrawerSheet
        }
        .onDisappear {
            hideTask?.cancel()
            if !appState.isLivePiP && appState.activePlayback?.id == request.id {
                appState.stopPlayback()
            }
        }
    }

    // MARK: - Quiet Graphite Player OSD

    private var playerOSDOverlay: some View {
        VStack(spacing: 0) {
            // Top Header Scrim
            HStack(alignment: .top) {
                VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 12) {
                        if request.isLive {
                            HStack(spacing: 5) {
                                Image(systemName: "dot.radiowaves.left.and.right")
                                    .font(.system(size: 13, weight: .semibold))
                                Text("LIVE")
                                    .font(.system(size: 13, weight: .bold))
                            }
                            .foregroundStyle(TVTheme.text)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 4)
                            .background(Color.white.opacity(0.14), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                        }
                        Text(request.title)
                            .font(.system(size: 32, weight: .bold))
                            .foregroundStyle(TVTheme.text)
                            .lineLimit(1)
                    }
                    if !request.subtitle.isEmpty {
                        Text(request.subtitle)
                            .font(.system(size: 20, weight: .medium))
                            .foregroundStyle(TVTheme.muted)
                            .lineLimit(1)
                    }
                }
                Spacer()
                VStack(alignment: .trailing, spacing: 6) {
                    TVTopClockView()
                    if !request.isLive, playback.totalDurationSeconds > 1 {
                        let remain = max(0, playback.totalDurationSeconds - max(0, playback.currentSeconds))
                        let endsStr = Self.epgTimeFormatter.string(from: Date().addingTimeInterval(remain))
                        Text("Ends at \(endsStr)")
                            .font(.system(size: 20, weight: .medium))
                            .playerTimeContrast()
                            .lineLimit(1)
                    }
                }
            }
            .padding(.horizontal, 56)
            .padding(.top, 36)
            .padding(.bottom, 48)
            .background(
                LinearGradient(
                    colors: [Color.black.opacity(0.84), Color.black.opacity(0.42), .clear],
                    startPoint: .top,
                    endPoint: .bottom
                )
            )

            Spacer()

            // Bottom Controls + Seek Bar / Live EPG Strip Scrim
            VStack(alignment: .leading, spacing: 18) {
                if request.isLive {
                    liveOSDEpgStrip
                } else {
                    vodSeekBar
                }

                HStack(spacing: 14) {
                    if request.isLive {
                        Button {
                            scheduleAutoHide()
                            appState.zapIPTV(direction: -1)
                        } label: {
                            Image(systemName: "chevron.left")
                        }
                        .accessibilityLabel("Previous channel")
                        .buttonStyle(TVPlayerBarButtonStyle())
                        .focused($focusedControl, equals: .prevCh)

                        Button {
                            playback.togglePlayPause()
                            scheduleAutoHide()
                        } label: {
                            Image(systemName: playback.isPlaying ? "pause.fill" : "play.fill")
                        }
                        .accessibilityLabel(playback.isPlaying ? "Pause" : "Play")
                        .buttonStyle(TVPlayerBarButtonStyle(prominent: true))
                        .focused($focusedControl, equals: .playPause)

                        Button {
                            scheduleAutoHide()
                            appState.zapIPTV(direction: 1)
                        } label: {
                            Image(systemName: "chevron.right")
                        }
                        .accessibilityLabel("Next channel")
                        .buttonStyle(TVPlayerBarButtonStyle())
                        .focused($focusedControl, equals: .nextCh)

                        Spacer()

                        Button {
                            hideTask?.cancel()
                            showChannelDrawer = true
                        } label: {
                            Image(systemName: "list.bullet")
                        }
                        .accessibilityLabel("Channels")
                        .buttonStyle(TVPlayerBarButtonStyle())
                        .focused($focusedControl, equals: .channels)

                        if !appState.recentOtherIPTVChannels.isEmpty {
                            Button {
                                scheduleAutoHide()
                                appState.switchToPreviousIPTVChannel()
                            } label: {
                                Image(systemName: "arrow.uturn.backward")
                            }
                            .accessibilityLabel("Previous watched channel")
                            .buttonStyle(TVPlayerBarButtonStyle())
                            .focused($focusedControl, equals: .recentCh)
                        }

                        Button {
                            hideTask?.cancel()
                            appState.enterLivePiP()
                        } label: {
                            Image(systemName: "pip.enter")
                        }
                        .accessibilityLabel("PiP Guide")
                        .buttonStyle(TVPlayerBarButtonStyle())
                        .focused($focusedControl, equals: .pip)

                        if let ch = currentChannel {
                            Button {
                                scheduleAutoHide()
                                Task { await appState.toggleIPTVFavorite(ch) }
                            } label: {
                                Image(systemName: ch.fav == true ? "star.fill" : "star")
                            }
                            .accessibilityLabel(ch.fav == true ? "Remove from favorites" : "Favorite")
                            .buttonStyle(TVPlayerBarButtonStyle(active: ch.fav == true))
                            .focused($focusedControl, equals: .favCh)
                        }

                        Button {
                            scheduleAutoHide()
                            appState.cyclePlayerAspect()
                        } label: {
                            Image(systemName: "aspectratio")
                        }
                        .accessibilityLabel(appState.playerAspectLabel)
                        .buttonStyle(TVPlayerBarButtonStyle(active: appState.playerAspectMode != "fit"))
                        .focused($focusedControl, equals: .aspect)
                    } else {
                        Button {
                            playback.seek(by: -10)
                            scheduleAutoHide()
                        } label: {
                            Image(systemName: "gobackward.10")
                        }
                        .accessibilityLabel("Back 10 seconds")
                        .buttonStyle(TVPlayerBarButtonStyle())
                        .focused($focusedControl, equals: .back10)

                        Button {
                            playback.togglePlayPause()
                            scheduleAutoHide()
                        } label: {
                            Image(systemName: playback.isPlaying ? "pause.fill" : "play.fill")
                        }
                        .accessibilityLabel(playback.isPlaying ? "Pause" : "Play")
                        .buttonStyle(TVPlayerBarButtonStyle(prominent: true))
                        .focused($focusedControl, equals: .playPause)

                        Button {
                            playback.seek(by: 10)
                            scheduleAutoHide()
                        } label: {
                            Image(systemName: "goforward.10")
                        }
                        .accessibilityLabel("Forward 10 seconds")
                        .buttonStyle(TVPlayerBarButtonStyle())
                        .focused($focusedControl, equals: .fwd10)

                        Spacer()

                        if appState.activePlaybackContext?.nextEpisode != nil {
                            Button {
                                hideTask?.cancel()
                                appState.playNextEpisodeNow()
                            } label: {
                                Image(systemName: "forward.end.fill")
                            }
                            .accessibilityLabel("Next episode")
                            .buttonStyle(TVPlayerBarButtonStyle())
                            .focused($focusedControl, equals: .nextEp)
                        }

                        if let ctx = appState.activePlaybackContext, ctx.mediaType == "tv", !ctx.seasonEpisodes.isEmpty {
                            Button {
                                hideTask?.cancel()
                                showEpisodesSheet = true
                            } label: {
                                Image(systemName: "list.bullet.rectangle")
                            }
                            .accessibilityLabel("Episodes")
                            .buttonStyle(TVPlayerBarButtonStyle())
                            .focused($focusedControl, equals: .episodes)
                        }

                        Button {
                            hideTask?.cancel()
                            showSubtitlesSheet = true
                        } label: {
                            Image(systemName: appState.activeSubtitleId != "off" ? "captions.bubble.fill" : "captions.bubble")
                        }
                        .accessibilityLabel("Subtitles")
                        .buttonStyle(TVPlayerBarButtonStyle(active: appState.activeSubtitleId != "off"))
                        .focused($focusedControl, equals: .subtitles)

                        Button {
                            hideTask?.cancel()
                            showAudioSheet = true
                        } label: {
                            Image(systemName: "waveform")
                        }
                        .accessibilityLabel("Audio")
                        .buttonStyle(TVPlayerBarButtonStyle())
                        .focused($focusedControl, equals: .audio)

                        if appState.activePlaybackContext?.tmdbId != nil {
                            Button {
                                hideTask?.cancel()
                                showVersionsSheet = true
                            } label: {
                                Image(systemName: "square.stack")
                            }
                            .accessibilityLabel("Versions")
                            .buttonStyle(TVPlayerBarButtonStyle())
                            .focused($focusedControl, equals: .versions)
                        }
                    }
                }
            }
            .frame(maxWidth: .infinity)
            .padding(.horizontal, 52)
            .padding(.top, 28)
            .padding(.bottom, 30)
            .background(
                LinearGradient(
                    colors: [.clear, Color.black.opacity(0.68), Color.black.opacity(0.92)],
                    startPoint: .top,
                    endPoint: .bottom
                )
            )
        }
        .ignoresSafeArea()
    }

    private var vodSeekBar: some View {
        let cur = max(0, playback.currentSeconds)
        let dur = playback.seekBarDurationSeconds
        let frac = dur > 1 ? min(1, max(0, cur / dur)) : 0
        let seekFocused = focusedControl == .seekBar

        return VStack(spacing: 10) {
            Button {
                playback.togglePlayPause()
                scheduleAutoHide()
            } label: {
                VStack(spacing: 10) {
                    GeometryReader { geo in
                        let trackH: CGFloat = seekFocused ? 12 : 7
                        ZStack(alignment: .leading) {
                            Capsule()
                                .fill(Color.white.opacity(0.24))
                                .frame(height: trackH)
                            Capsule()
                                .fill(TVTheme.focusWhite)
                                .frame(width: max(trackH, geo.size.width * frac), height: trackH)
                            if seekFocused {
                                Circle()
                                    .fill(TVTheme.focusWhite)
                                    .frame(width: 24, height: 24)
                                    .shadow(color: .black.opacity(0.6), radius: 6)
                                    .offset(x: max(0, min(geo.size.width - 24, geo.size.width * frac - 12)))
                            }
                        }
                        .frame(maxHeight: .infinity, alignment: .center)
                    }
                    .frame(height: 28)

                    HStack {
                        Text(formatTime(cur))
                            .font(.system(size: 19, weight: .semibold).monospacedDigit())
                            .playerTimeContrast()
                        Spacer()
                        Text(playback.totalDurationSeconds > 1 ? formatTime(dur) : "--:--")
                            .font(.system(size: 19, weight: .semibold).monospacedDigit())
                            .playerTimeContrast()
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(
                    seekFocused ? Color.white.opacity(0.08) : Color.clear,
                    in: RoundedRectangle(cornerRadius: 8, style: .continuous)
                )
            }
            .buttonStyle(TVQuietCardButtonStyle())
            .focused($focusedControl, equals: .seekBar)
            .onMoveCommand { direction in
                switch direction {
                case .left:
                    playback.seek(by: -15)
                    scheduleAutoHide()
                case .right:
                    playback.seek(by: 15)
                    scheduleAutoHide()
                case .down:
                    focusedControl = .playPause
                    scheduleAutoHide()
                default:
                    scheduleAutoHide()
                }
            }
            .accessibilityLabel("Seek bar")
        }
    }

    private static let epgTimeFormatter: DateFormatter = {
        let f = DateFormatter()
        f.dateFormat = "h:mm a"
        return f
    }()

    @ViewBuilder
    private var liveOSDEpgStrip: some View {
        let nowMs = Date().timeIntervalSince1970 * 1000
        let progs = (appState.activeLiveChannelIdx.flatMap { appState.iptvGuideByIdx[$0] } ?? [])
            .filter { $0.stop > nowMs }
            .prefix(3)
        if !progs.isEmpty {
            HStack(spacing: 14) {
                ForEach(Array(progs.enumerated()), id: \.offset) { idx, prog in
                    let startStr = Self.epgTimeFormatter.string(from: Date(timeIntervalSince1970: prog.start / 1000))
                    let stopStr = Self.epgTimeFormatter.string(from: Date(timeIntervalSince1970: prog.stop / 1000))
                    HStack(spacing: 10) {
                        if idx == 0 {
                            Rectangle()
                                .fill(TVTheme.focusWhite)
                                .frame(width: 3, height: 32)
                                .clipShape(Capsule())
                        }
                        VStack(alignment: .leading, spacing: 3) {
                            Text(prog.title)
                                .font(.system(size: 18, weight: idx == 0 ? .bold : .medium))
                                .foregroundStyle(TVTheme.text)
                                .lineLimit(1)
                                .truncationMode(.tail)
                            Text(idx == 0 ? "Now · \(startStr) – \(stopStr)" : "Up next · \(startStr)")
                                .font(.system(size: 14, design: .monospaced))
                                .foregroundStyle(TVTheme.muted)
                                .lineLimit(1)
                                .truncationMode(.tail)
                        }
                        .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
                    }
                    .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 12)
                    .background(
                        (idx == 0 ? Color(red: 0.10, green: 0.11, blue: 0.14).opacity(0.92) : Color(red: 0.05, green: 0.06, blue: 0.08).opacity(0.84)),
                        in: RoundedRectangle(cornerRadius: 8, style: .continuous)
                    )
                    .clipped()
                }
            }
        }
    }

    private func formatTime(_ seconds: Double) -> String {
        let total = max(0, Int(seconds.rounded()))
        let h = total / 3600
        let m = (total % 3600) / 60
        let s = total % 60
        if h > 0 { return String(format: "%d:%02d:%02d", h, m, s) }
        return String(format: "%d:%02d", m, s)
    }

    private var tvSubtitleFontSize: CGFloat {
        switch appState.subtitleSize {
        case "S": return 28
        case "L": return 46
        default: return 36
        }
    }

    private func tvUpNextCard(season: Int, episode: TMDBEpisode, countdown: Int) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 14) {
                if let still = episode.stillURL(size: "w300") {
                    TVCachedAsyncImage(url: still, maxPixelSize: 320) { img in
                        img.resizable().scaledToFill()
                    } placeholder: {
                        Color.white.opacity(0.08)
                    }
                    .frame(width: 156, height: 88)
                    .clipped()
                    .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                }
                VStack(alignment: .leading, spacing: 5) {
                    Text("UP NEXT IN \(countdown)s")
                        .font(.system(size: 14, weight: .bold, design: .monospaced))
                        .foregroundStyle(TVTheme.amber)
                    Text("S\(season)E\(episode.episodeNumber) · \(episode.displayName)")
                        .font(.system(size: 21, weight: .bold))
                        .foregroundStyle(TVTheme.text)
                        .lineLimit(2)
                }
            }
            HStack(spacing: 12) {
                Button {
                    appState.playNextEpisodeNow()
                } label: {
                    Label("Play Next", systemImage: "play.fill")
                }
                .buttonStyle(TVQuietActionButtonStyle(prominent: true))

                Button("Cancel") {
                    appState.dismissUpNext()
                }
                .buttonStyle(TVQuietActionButtonStyle())
            }
        }
        .padding(22)
        .frame(maxWidth: 520, alignment: .leading)
        .background(TVTheme.surface.opacity(0.96), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(TVTheme.line, lineWidth: 1.5))
    }

    // MARK: - Track, Subtitle, Episode & Version Sheets

    private var subtitlePickerSheet: some View {
        VStack(alignment: .leading, spacing: 20) {
            HStack(alignment: .center, spacing: 18) {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Subtitles")
                        .font(.system(size: 32, weight: .bold))
                        .foregroundStyle(TVTheme.text)
                    Text(appState.isSyncingSubtitles ? "Auto-syncing captions to audio…" : "Active: \(appState.activeSubtitleLabel)")
                        .font(.callout)
                        .foregroundStyle(appState.isSyncingSubtitles ? TVTheme.amber : TVTheme.muted)
                }
                Spacer()
                // S / M / L subtitle size selector
                HStack(spacing: 4) {
                    ForEach(["S", "M", "L"], id: \.self) { sz in
                        Button(sz) { appState.setSubtitleSize(sz) }
                            .buttonStyle(TVQuietSegmentButtonStyle(selected: appState.subtitleSize == sz))
                    }
                }
                .padding(4)
                .background(TVTheme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(TVTheme.line, lineWidth: 1))
            }

            // Timing offset & alass Fix Sync controls
            if appState.activeSubtitleId != "off" {
                HStack(spacing: 12) {
                    Text("Timing:")
                        .font(.system(size: 18, weight: .semibold))
                        .foregroundStyle(TVTheme.muted)
                    Button("-0.25s") { appState.adjustSubtitleOffset(by: -0.25) }
                        .buttonStyle(TVQuietActionButtonStyle())
                    Text(String(format: "%+.2fs", appState.subtitleOffsetSeconds))
                        .font(.system(size: 18, weight: .bold, design: .monospaced))
                        .foregroundStyle(TVTheme.text)
                        .frame(minWidth: 84)
                    Button("+0.25s") { appState.adjustSubtitleOffset(by: 0.25) }
                        .buttonStyle(TVQuietActionButtonStyle())
                    if appState.subtitleOffsetSeconds != 0 {
                        Button("Reset") { appState.resetSubtitleOffset() }
                            .buttonStyle(TVQuietActionButtonStyle())
                    }
                    Spacer()
                    if appState.activeSubtitleId.hasPrefix("os:") {
                        Button {
                            appState.triggerManualSubtitleSync()
                        } label: {
                            HStack(spacing: 8) {
                                Image(systemName: "waveform.badge.magnifyingglass")
                                Text(appState.isSyncingSubtitles ? "Syncing…" : "Fix Sync")
                            }
                        }
                        .buttonStyle(TVQuietActionButtonStyle(prominent: false, active: appState.isSyncingSubtitles))
                        .disabled(appState.isSyncingSubtitles)
                    }
                }
            }

            // Language quick-filter bar for Wyzie / OpenSubtitles
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 10) {
                    ForEach(Self.subtitleLanguages, id: \.code) { lang in
                        Button(lang.name) {
                            Task { await appState.loadOnlineSubtitleList(lang: lang.code) }
                        }
                        .buttonStyle(TVQuietActionButtonStyle(prominent: false, active: appState.activeSubtitleLang == lang.code))
                    }
                }
                .padding(.vertical, 4)
            }

            ScrollView {
                VStack(alignment: .leading, spacing: 10) {
                    Button {
                        appState.disableSubtitles()
                        showSubtitlesSheet = false
                        scheduleAutoHide()
                    } label: {
                        HStack {
                            Text("Off")
                                .font(.system(size: 22, weight: .semibold))
                            Spacer()
                            if appState.activeSubtitleId == "off" { Image(systemName: "checkmark") }
                        }
                        .padding(.horizontal, 22)
                        .padding(.vertical, 14)
                    }
                    .buttonStyle(TVQuietRowButtonStyle(selected: appState.activeSubtitleId == "off"))

                    // Online subtitles (Wyzie / OpenSubtitles with automatic alass sync)
                    Text("ONLINE SUBTITLES (\(appState.activeSubtitleLang.uppercased()))")
                        .font(.system(size: 15, weight: .bold, design: .monospaced))
                        .foregroundStyle(TVTheme.muted)
                        .padding(.top, 10)

                    if appState.isLoadingOnlineSubtitles {
                        HStack(spacing: 12) {
                            ProgressView()
                            Text("Searching online subtitles…").foregroundStyle(TVTheme.muted)
                        }
                        .padding(.vertical, 12)
                    } else if appState.onlineSubtitleVariants.isEmpty {
                        Button {
                            appState.selectOnlineSubtitle(variant: nil, lang: appState.activeSubtitleLang)
                            showSubtitlesSheet = false
                            scheduleAutoHide()
                        } label: {
                            HStack {
                                Text("Auto-pick \(appState.activeSubtitleLang.uppercased()) subtitle")
                                    .font(.system(size: 20, weight: .semibold))
                                Spacer()
                                if appState.activeSubtitleId == "os:auto:\(appState.activeSubtitleLang)" {
                                    Image(systemName: "checkmark")
                                }
                            }
                            .padding(.horizontal, 22)
                            .padding(.vertical, 14)
                        }
                        .buttonStyle(TVQuietRowButtonStyle(selected: appState.activeSubtitleId == "os:auto:\(appState.activeSubtitleLang)"))
                    } else {
                        ForEach(appState.onlineSubtitleVariants) { variant in
                            let isSel = appState.activeSubtitleId == "os:\(variant.id)"
                            Button {
                                appState.selectOnlineSubtitle(variant: variant, lang: appState.activeSubtitleLang)
                                showSubtitlesSheet = false
                                scheduleAutoHide()
                            } label: {
                                HStack {
                                    Text(variant.displayTitle)
                                        .font(.system(size: 20, weight: .semibold))
                                        .lineLimit(1)
                                    Spacer()
                                    if isSel { Image(systemName: "checkmark") }
                                }
                                .padding(.horizontal, 22)
                                .padding(.vertical, 14)
                            }
                            .buttonStyle(TVQuietRowButtonStyle(selected: isSel))
                        }
                    }

                    // Same-release NZB sidecar subtitles
                    let relSubs = appState.activeTracks?.releaseSubs ?? []
                    if !relSubs.isEmpty {
                        Text("SIDECAR SUBTITLES")
                            .font(.system(size: 15, weight: .bold, design: .monospaced))
                            .foregroundStyle(TVTheme.muted)
                            .padding(.top, 10)
                        ForEach(relSubs) { sub in
                            let isSel = appState.activeSubtitleId == "rel:\(sub.id)"
                            Button {
                                appState.selectReleaseSubtitle(sub)
                                showSubtitlesSheet = false
                                scheduleAutoHide()
                            } label: {
                                HStack {
                                    Text(sub.displayLabel)
                                        .font(.system(size: 20, weight: .semibold))
                                        .lineLimit(1)
                                    Spacer()
                                    if isSel { Image(systemName: "checkmark") }
                                }
                                .padding(.horizontal, 22)
                                .padding(.vertical, 14)
                            }
                            .buttonStyle(TVQuietRowButtonStyle(selected: isSel))
                        }
                    }

                    // Server-probed embedded text subtitles
                    let embSubs = (appState.activeTracks?.subs ?? []).filter { $0.text == true }
                    if !embSubs.isEmpty {
                        Text("EMBEDDED TRACKS")
                            .font(.system(size: 15, weight: .bold, design: .monospaced))
                            .foregroundStyle(TVTheme.muted)
                            .padding(.top, 10)
                        ForEach(embSubs) { sub in
                            let isSel = appState.activeSubtitleId == "emb:\(sub.index)"
                            Button {
                                appState.selectEmbeddedSubtitle(sub)
                                showSubtitlesSheet = false
                                scheduleAutoHide()
                            } label: {
                                HStack {
                                    Text(sub.displayLabel)
                                        .font(.system(size: 20, weight: .semibold))
                                        .lineLimit(1)
                                    Spacer()
                                    if isSel { Image(systemName: "checkmark") }
                                }
                                .padding(.horizontal, 22)
                                .padding(.vertical, 14)
                            }
                            .buttonStyle(TVQuietRowButtonStyle(selected: isSel))
                        }
                    }

                    // Native AVPlayer legible tracks (for MP4/HLS streams carrying in-band WebVTT/tx3g)
                    if !subtitleTracks.isEmpty {
                        Text("PLAYER TRACKS")
                            .font(.system(size: 15, weight: .bold, design: .monospaced))
                            .foregroundStyle(TVTheme.muted)
                            .padding(.top, 10)
                        ForEach(subtitleTracks) { track in
                            let isSel = appState.activeSubtitleId == "av:\(track.id)" || (appState.activeSubtitleId == "off" && track.isSelected)
                            Button {
                                Task {
                                    appState.disableSubtitles(clearAVTrack: false)
                                    await playback.selectSubtitleTrack(id: track.id)
                                    appState.activeSubtitleId = "av:\(track.id)"
                                    appState.activeSubtitleLabel = track.title
                                    showSubtitlesSheet = false
                                    scheduleAutoHide()
                                }
                            } label: {
                                HStack {
                                    Text(track.title)
                                        .font(.system(size: 20, weight: .semibold))
                                    Spacer()
                                    if isSel { Image(systemName: "checkmark") }
                                }
                                .padding(.horizontal, 22)
                                .padding(.vertical, 14)
                            }
                            .buttonStyle(TVQuietRowButtonStyle(selected: isSel))
                        }
                    }
                }
                .padding(.bottom, 40)
            }
        }
        .padding(48)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(TVTheme.ink.ignoresSafeArea())
        .task {
            subtitleTracks = await playback.availableSubtitleTracks()
            await appState.loadOnlineSubtitleList()
        }
    }

    private var audioPickerSheet: some View {
        let probedAudio = appState.activeTracks?.audio ?? []
        return VStack(alignment: .leading, spacing: 24) {
            Text("Audio Tracks")
                .font(.system(size: 32, weight: .bold))
                .foregroundStyle(TVTheme.text)

            ScrollView {
                VStack(alignment: .leading, spacing: 10) {
                    if !probedAudio.isEmpty {
                        ForEach(probedAudio) { track in
                            let isSel = track.index == appState.selectedAudioIndex
                            Button {
                                appState.selectServerAudioTrack(track)
                                showAudioSheet = false
                                scheduleAutoHide()
                            } label: {
                                HStack {
                                    Text(track.displayLabel)
                                        .font(.system(size: 22, weight: .semibold))
                                        .lineLimit(1)
                                    Spacer()
                                    if isSel { Image(systemName: "checkmark") }
                                }
                                .padding(.horizontal, 22)
                                .padding(.vertical, 16)
                            }
                            .buttonStyle(TVQuietRowButtonStyle(selected: isSel))
                        }
                    } else if !audioTracks.isEmpty {
                        ForEach(audioTracks) { track in
                            Button {
                                Task {
                                    await playback.selectAudioTrack(id: track.id)
                                    showAudioSheet = false
                                    scheduleAutoHide()
                                }
                            } label: {
                                HStack {
                                    Text(track.title)
                                        .font(.system(size: 22, weight: .semibold))
                                    Spacer()
                                    if track.isSelected { Image(systemName: "checkmark") }
                                }
                                .padding(.horizontal, 22)
                                .padding(.vertical, 16)
                            }
                            .buttonStyle(TVQuietRowButtonStyle(selected: track.isSelected))
                        }
                    } else {
                        Text("Default audio track is active.")
                            .font(.callout)
                            .foregroundStyle(TVTheme.muted)
                            .padding(.top, 12)
                    }
                }
            }
        }
        .padding(48)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(TVTheme.ink.ignoresSafeArea())
        .task {
            audioTracks = await playback.availableAudioTracks()
        }
    }

    private var episodesDrawerSheet: some View {
        let ctx = appState.activePlaybackContext
        let eps = ctx?.seasonEpisodes ?? []
        let seasonNum = ctx?.season ?? 1
        let curEp = ctx?.episode ?? -1
        return VStack(alignment: .leading, spacing: 24) {
            Text("\(ctx?.title ?? request.title) · Season \(seasonNum)")
                .font(.system(size: 32, weight: .bold))
                .foregroundStyle(TVTheme.text)

            ScrollView {
                LazyVStack(alignment: .leading, spacing: 10) {
                    ForEach(eps) { ep in
                        let isCur = ep.episodeNumber == curEp
                        Button {
                            showEpisodesSheet = false
                            if !isCur {
                                Task { await appState.playEpisodeFromPlayer(ep, requestID: request.id) }
                            }
                        } label: {
                            HStack(spacing: 16) {
                                Text("E\(ep.episodeNumber)")
                                    .font(.system(size: 20, weight: .bold, design: .monospaced))
                                    .frame(width: 56, alignment: .leading)
                                VStack(alignment: .leading, spacing: 4) {
                                    Text(ep.displayName)
                                        .font(.system(size: 21, weight: .semibold))
                                        .lineLimit(1)
                                    if let ov = ep.overview, !ov.isEmpty {
                                        Text(ov)
                                            .font(.system(size: 16))
                                            .opacity(0.7)
                                            .lineLimit(1)
                                    }
                                }
                                Spacer()
                                if isCur {
                                    Text("PLAYING")
                                        .font(.system(size: 14, weight: .bold, design: .monospaced))
                                }
                            }
                            .padding(.horizontal, 22)
                            .padding(.vertical, 16)
                        }
                        .buttonStyle(TVQuietRowButtonStyle(selected: isCur))
                    }
                }
                .padding(.bottom, 40)
            }
        }
        .padding(48)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(TVTheme.ink.ignoresSafeArea())
    }

    private var versionsDrawerSheet: some View {
        VStack(alignment: .leading, spacing: 24) {
            VStack(alignment: .leading, spacing: 4) {
                Text("Switch Version")
                    .font(.system(size: 32, weight: .bold))
                    .foregroundStyle(TVTheme.text)
                Text("Resumes at \(formatTime(playback.currentTitleSeconds()))")
                    .font(.callout)
                    .foregroundStyle(TVTheme.muted)
            }

            if isLoadingVersions {
                HStack(spacing: 14) {
                    ProgressView()
                    Text("Loading available versions…").foregroundStyle(TVTheme.muted)
                }
                .padding(.top, 24)
            } else if versionCandidates.isEmpty {
                Text("No alternate versions returned right now.")
                    .font(.callout)
                    .foregroundStyle(TVTheme.muted)
            } else {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 10) {
                        ForEach(versionCandidates) { cand in
                            let isCur = cand.pickKey != nil && cand.pickKey == appState.activePlaybackContext?.pickKey
                            Button {
                                showVersionsSheet = false
                                if let pk = cand.pickKey, !isCur {
                                    Task { await appState.switchActiveVersion(pickKey: pk) }
                                }
                            } label: {
                                HStack {
                                    VStack(alignment: .leading, spacing: 5) {
                                        Text(cand.name)
                                            .font(.system(size: 19, weight: .semibold))
                                            .lineLimit(1)
                                        if !cand.badgeLine.isEmpty {
                                            Text(cand.badgeLine)
                                                .font(.system(size: 15, weight: .medium, design: .monospaced))
                                                .opacity(0.75)
                                                .lineLimit(1)
                                        }
                                    }
                                    Spacer()
                                    if isCur { Image(systemName: "checkmark") }
                                }
                                .padding(.horizontal, 22)
                                .padding(.vertical, 16)
                            }
                            .buttonStyle(TVQuietRowButtonStyle(selected: isCur))
                        }
                    }
                    .padding(.bottom, 40)
                }
            }
        }
        .padding(48)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(TVTheme.ink.ignoresSafeArea())
        .task {
            isLoadingVersions = true
            versionCandidates = await appState.fetchActiveVersionCandidates()
            isLoadingVersions = false
        }
    }

    @ViewBuilder
    private func liveChannelInfoBanner(channel: IPTVChannel) -> some View {
        let nowMs = Date().timeIntervalSince1970 * 1000
        let progs = (appState.iptvGuideByIdx[channel.idx] ?? []).filter { $0.stop > nowMs }
        let nowProg = progs.first
        let nextProg = progs.dropFirst().first
        let chNum = appState.channelNumber(for: channel.idx)
        let progress: Double = {
            guard let p = nowProg, p.stop > p.start else { return 0 }
            return min(1, max(0, (nowMs - p.start) / (p.stop - p.start)))
        }()
        VStack {
            Spacer()
            HStack(spacing: 22) {
                VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 12) {
                        if let chNum {
                            Text("#\(chNum)")
                                .font(.system(size: 16, weight: .bold, design: .monospaced))
                                .foregroundStyle(TVTheme.text)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 4)
                                .background(Color.white.opacity(0.14), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                        }
                        Text(channel.name)
                            .font(.system(size: 28, weight: .bold))
                            .foregroundStyle(TVTheme.text)
                            .lineLimit(1)
                    }

                    Text(nowProg?.title ?? channel.group ?? "Live TV")
                        .font(.system(size: 20, weight: .semibold))
                        .foregroundStyle(TVTheme.text.opacity(0.9))
                        .lineLimit(1)

                    if nowProg != nil && progress > 0 {
                        ZStack(alignment: .leading) {
                            Capsule().fill(Color.white.opacity(0.16)).frame(width: 460, height: 5)
                            Capsule()
                                .fill(TVTheme.focusWhite)
                                .frame(width: max(8, 460 * progress), height: 4)
                        }
                    }

                    if let nextTitle = nextProg?.title, !nextTitle.isEmpty {
                        Text("Next · \(nextTitle)")
                            .font(.system(size: 17))
                            .foregroundStyle(TVTheme.muted)
                            .lineLimit(1)
                    }
                }
                Spacer()
                HStack(spacing: 8) {
                    Circle().fill(Color(red: 0.90, green: 0.33, blue: 0.33)).frame(width: 8, height: 8)
                    Text("LIVE")
                        .font(.system(size: 15, weight: .bold, design: .monospaced))
                        .foregroundStyle(TVTheme.text)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(Color.white.opacity(0.10), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
            }
            .padding(.horizontal, 26)
            .padding(.vertical, 18)
            .background(Color(red: 0.06, green: 0.07, blue: 0.09).opacity(0.94), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .padding(.horizontal, 52)
            .padding(.bottom, 30)
        }
    }

    private var liveChannelDrawerSheet: some View {
        let recent = appState.recentOtherIPTVChannels
        return VStack(alignment: .leading, spacing: 24) {
            Text("Live TV Channels")
                .font(.system(size: 32, weight: .bold))
                .foregroundStyle(TVTheme.text)

            if !recent.isEmpty {
                VStack(alignment: .leading, spacing: 12) {
                    Text("Recent channels")
                        .font(.system(size: 16, weight: .semibold))
                        .foregroundStyle(TVTheme.muted)
                    let nowMs = Date().timeIntervalSince1970 * 1000
                    HStack(spacing: 14) {
                        ForEach(Array(recent.enumerated()), id: \.element.id) { idx, ch in
                            let epgNow = appState.iptvGuideByIdx[ch.idx]?.first(where: { $0.stop > nowMs })?.title
                            Button {
                                showChannelDrawer = false
                                Task { await appState.playIPTVChannel(ch, fromZap: false) }
                            } label: {
                                HStack(spacing: 14) {
                                    ZStack {
                                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                                            .fill(Color.white.opacity(0.08))
                                        if let logo = ch.logoURL(baseOrigin: appState.serverOrigin) {
                                            TVCachedAsyncImage(url: logo, maxPixelSize: 96) { img in
                                                img.resizable().scaledToFit().padding(6)
                                            } placeholder: {
                                                Text(String(ch.name.prefix(2)).uppercased())
                                                    .font(.system(size: 16, weight: .bold))
                                                    .opacity(0.75)
                                            }
                                        } else {
                                            Text(String(ch.name.prefix(2)).uppercased())
                                                .font(.system(size: 16, weight: .bold))
                                                .opacity(0.75)
                                        }
                                    }
                                    .frame(width: 48, height: 48)
                                    VStack(alignment: .leading, spacing: 4) {
                                        Text(ch.name)
                                            .font(.system(size: 20, weight: .semibold))
                                            .lineLimit(1)
                                            .truncationMode(.tail)
                                        Text(epgNow ?? ch.group ?? "Live TV")
                                            .font(.system(size: 15))
                                            .opacity(0.7)
                                            .lineLimit(1)
                                            .truncationMode(.tail)
                                    }
                                    .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
                                }
                                .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
                                .padding(.horizontal, 16)
                                .padding(.vertical, 14)
                                .clipped()
                            }
                            .buttonStyle(TVQuietRowButtonStyle(selected: false))
                        }
                    }
                }
            }

            ScrollView {
                LazyVStack(alignment: .leading, spacing: 8) {
                    ForEach(appState.iptvChannels.prefix(400)) { channel in
                        let isCur = channel.idx == appState.activeLiveChannelIdx
                        Button {
                            showChannelDrawer = false
                            Task { await appState.playIPTVChannel(channel) }
                        } label: {
                            HStack(spacing: 14) {
                                Text(channel.name)
                                    .font(.system(size: 21, weight: .semibold))
                                    .lineLimit(1)
                                if channel.fav == true {
                                    Image(systemName: "star.fill")
                                        .font(.system(size: 14))
                                }
                                Spacer()
                                if let grp = channel.group, !grp.isEmpty {
                                    Text(grp)
                                        .font(.system(size: 16))
                                        .opacity(0.68)
                                        .lineLimit(1)
                                }
                            }
                            .padding(.horizontal, 22)
                            .padding(.vertical, 14)
                        }
                        .buttonStyle(TVQuietRowButtonStyle(selected: isCur))
                    }
                }
            }
        }
        .padding(48)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(TVTheme.ink.ignoresSafeArea())
    }
}

/// Floating Quiet Graphite Live TV Picture-in-Picture window (lets you keep watching
/// a live channel while browsing the 2-column Live TV Guide or catalog, matching Android TV PiP Guide).
struct TVLivePiPOverlay: View {
    @ObservedObject var appState: TVAppState
    let request: TriboonPlaybackRequest

    var body: some View {
        VStack(spacing: 10) {
            ZStack(alignment: .topLeading) {
                TVVideoLayerView(playback: appState.playback)
                    .frame(width: 440, height: 248)
                    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))

                HStack(spacing: 8) {
                    Text("LIVE")
                        .font(.system(size: 12, weight: .heavy))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(Color(red: 229 / 255, green: 45 / 255, blue: 68 / 255), in: RoundedRectangle(cornerRadius: 4))
                    Text(request.title)
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(.white)
                        .lineLimit(1)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(Color.black.opacity(0.68), in: RoundedRectangle(cornerRadius: 6))
                .padding(10)
            }
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .stroke(TVTheme.line, lineWidth: 1.5)
            )
            .shadow(color: .black.opacity(0.65), radius: 18, x: 0, y: 10)

            HStack(spacing: 10) {
                Button {
                    appState.expandLivePiP()
                } label: {
                    Label("Full Screen", systemImage: "arrow.up.left.and.arrow.down.right")
                }
                .buttonStyle(TVQuietActionButtonStyle(prominent: true))

                Button {
                    appState.stopPlayback()
                } label: {
                    Image(systemName: "xmark")
                }
                .buttonStyle(TVQuietIconButtonStyle(size: 50))
                .accessibilityLabel("Close PiP")
            }
        }
        .padding(12)
        .background(TVTheme.surface.opacity(0.95), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(TVTheme.line, lineWidth: 1)
        )
    }
}

/// Pure non-focusable AVPlayerLayer video surface for tvOS so Apple's hidden
/// AVPlayerViewController never steals D-pad focus from our Quiet Graphite OSD or PiP controls.
private struct TVVideoLayerView: UIViewRepresentable {
    let playback: TriboonPlaybackCoordinator
    var aspectMode: String = "fit"

    private func applyGravity(to view: PlayerLayerUIView) {
        switch aspectMode {
        case "fill":
            view.playerLayer.videoGravity = .resizeAspectFill
            view.forceFourThree = false
        case "16:9":
            view.playerLayer.videoGravity = .resize
            view.forceFourThree = false
        case "4:3":
            view.playerLayer.videoGravity = .resize
            view.forceFourThree = true
        default:
            view.playerLayer.videoGravity = .resizeAspect
            view.forceFourThree = false
        }
        view.setNeedsLayout()
    }

    func makeUIView(context: Context) -> PlayerLayerUIView {
        let view = PlayerLayerUIView()
        view.backgroundColor = .black
        view.playback = playback
        playback.attachVideoLayer(view.playerLayer)
        applyGravity(to: view)
        return view
    }

    func updateUIView(_ uiView: PlayerLayerUIView, context: Context) {
        if uiView.playback !== playback {
            uiView.playback?.detachVideoLayer(uiView.playerLayer)
            uiView.playback = playback
            playback.attachVideoLayer(uiView.playerLayer)
        }
        applyGravity(to: uiView)
    }

    static func dismantleUIView(_ uiView: PlayerLayerUIView, coordinator: ()) {
        uiView.playback?.detachVideoLayer(uiView.playerLayer)
        uiView.playerLayer.player = nil
    }

    final class PlayerLayerUIView: UIView {
        weak var playback: TriboonPlaybackCoordinator?
        override static var layerClass: AnyClass { AVPlayerLayer.self }
        var playerLayer: AVPlayerLayer { layer as! AVPlayerLayer }
        var forceFourThree: Bool = false
        override var canBecomeFocused: Bool { false }
        override func layoutSubviews() {
            super.layoutSubviews()
            if forceFourThree && bounds.height > 0 {
                let targetW = min(bounds.width, bounds.height * (4.0 / 3.0))
                let x = (bounds.width - targetW) / 2.0
                playerLayer.frame = CGRect(x: x, y: 0, width: targetW, height: bounds.height)
            } else {
                playerLayer.frame = bounds
            }
        }
    }
}

/// Quiet Monochrome player bar button: transparent at rest for secondary controls (zero box, zero border),
/// circular Play/Pause centerpiece, and crisp solid `#EDEFF3` focus tile with dark icon.
struct TVPlayerBarButtonStyle: ButtonStyle {
    var prominent: Bool = false
    var active: Bool = false

    func makeBody(configuration: Configuration) -> some View {
        PlayerBarBody(configuration: configuration, prominent: prominent, active: active)
    }

    private struct PlayerBarBody: View {
        let configuration: Configuration
        let prominent: Bool
        let active: Bool
        @Environment(\.isFocused) private var isFocused

        var body: some View {
            let side: CGFloat = prominent ? 58 : 46
            let iconSize: CGFloat = prominent ? 30 : 28
            let fill: Color = isFocused ? TVTheme.focusWhite : Color.clear
            let fg: Color = isFocused ? TVTheme.focusDark : TVTheme.text

            ZStack(alignment: .bottom) {
                configuration.label
                    .font(.system(size: iconSize, weight: .regular))
                    .foregroundStyle(fg)
                    .frame(width: side, height: side)
                if active && !prominent {
                    Circle()
                        .fill(isFocused ? TVTheme.focusDark : TVTheme.focusWhite)
                        .frame(width: 5, height: 5)
                        .padding(.bottom, 5)
                }
            }
            .background {
                if prominent {
                    Circle().fill(fill)
                } else {
                    RoundedRectangle(cornerRadius: 9, style: .continuous).fill(fill)
                }
            }
            .scaleEffect(configuration.isPressed ? 0.94 : 1.0)
            .animation(.easeOut(duration: 0.12), value: isFocused)
        }
    }
}
