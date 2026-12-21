import AVKit
import SwiftUI
import TriboonCore
import UIKit

private enum IOSPlayerSheet: String, Identifiable {
    case subtitles
    case audio
    case episodes
    case versions
    case liveChannels

    var id: String { rawValue }
}

@MainActor
private final class IOSPiPBridge: ObservableObject {
    weak var controller: AVPictureInPictureController?
    @Published var isPossible = false

    func startPiP() {
        guard let controller, controller.isPictureInPicturePossible else { return }
        controller.startPictureInPicture()
    }
}

struct ApplePlayerView: View {
    @ObservedObject var session: IOSSessionController
    @ObservedObject var playback: TriboonPlaybackCoordinator
    let request: TriboonPlaybackRequest

    @StateObject private var pipBridge = IOSPiPBridge()
    @State private var isPiPActive = false
    @State private var showOSD = true
    @State private var fillScreen = false
    @State private var activeSheet: IOSPlayerSheet?
    @State private var liveChannelQuery: String = ""
    @State private var liveChannelsFavOnly: Bool = false
    @State private var embeddedAudioTracks: [MediaTrackOption] = []
    @State private var embeddedSubTracks: [MediaTrackOption] = []
    @State private var isScrubbing = false
    @State private var scrubSeconds: Double = 0
    @State private var skipIndicator: String?
    @State private var hideTask: Task<Void, Never>?
    @State private var skipIndicatorTask: Task<Void, Never>?

    private static let speedSteps: [Float] = [1.0, 1.25, 1.5, 2.0, 0.75]

    init(session: IOSSessionController, request: TriboonPlaybackRequest) {
        self.session = session
        self.playback = session.playback
        self.request = request
    }

    private var showLoader: Bool {
        !playback.hasStartedRendering || playback.isBuffering
    }

    private var hasActiveSubtitles: Bool {
        !session.activeSubtitleRel.isEmpty || embeddedSubTracks.contains(where: \.isSelected)
    }

    private var hasAudioPicker: Bool {
        session.audioChoices.count > 1 || embeddedAudioTracks.count > 1
    }

    private var hasNextEpisodeButton: Bool {
        !request.isLive && (session.hasNextEpisode || session.upNext != nil)
    }

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()

            // Native AVPlayerLayer + AVPictureInPictureController (zero stock HUD clutter, full PiP & AirPlay support)
            IOSVideoLayerView(
                playback: playback,
                fillScreen: fillScreen,
                isPiPActive: isPiPActive,
                pipBridge: pipBridge,
                onPiPStateChange: { active in
                    isPiPActive = active
                    session.isPiPActive = active
                    if request.isLive {
                        session.notifyLivePiPGuide(open: active)
                    }
                    if active {
                        TriboonIOSAppDelegate.exitPlayerLandscapeIfPhone()
                    } else {
                        TriboonIOSAppDelegate.enterPlayerLandscapeIfPhone()
                    }
                },
                onPiPClosed: {
                    isPiPActive = false
                    session.isPiPActive = false
                    if request.isLive {
                        session.notifyLivePiPGuide(open: false)
                    }
                    TriboonIOSAppDelegate.exitPlayerLandscapeIfPhone()
                    if session.activePlayback?.id == request.id {
                        session.closeActivePlayback(ended: false, notifyWeb: true)
                    }
                }
            )
            .ignoresSafeArea()

            // Tap to toggle OSD, double-tap left/right to seek ±10s
            if !showLoader {
                gestureLayer
            }

            // Double-tap seek feedback pill
            if let skipIndicator {
                Text(skipIndicator)
                    .font(.system(size: 16, weight: .bold, design: .rounded))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 18)
                    .padding(.vertical, 9)
                    .background(Color.black.opacity(0.68), in: Capsule())
                    .transition(.opacity)
                    .allowsHitTesting(false)
            }

            // Quiet Graphite Touch OSD
            if showOSD && !showLoader {
                osdOverlay
                    .transition(.opacity)
            }

            // Sidecar WebVTT captions (mounted above OSD scrim so text stays crisp white,
            // lifts cleanly above vodBottomBar when controls are visible, honors S/M/L preference)
            if !showLoader {
                SidecarSubtitleOverlay(
                    playback: playback,
                    sizeCode: session.subtitleSize,
                    bottomPadding: showOSD ? 118 : 28
                )
            }

            // Floating Skip Intro / Skip Recap / Skip Credits button
            if !request.isLive, !showLoader, session.upNext == nil,
               let seg = session.activeSkipSegment(at: playback.currentSeconds) {
                VStack {
                    Spacer()
                    HStack(spacing: 8) {
                        Spacer()
                        Button {
                            session.skipActiveSegment()
                        } label: {
                            HStack(spacing: 8) {
                                Image(systemName: "forward.end.fill")
                                    .font(.footnote.weight(.bold))
                                Text(seg.kind == "credits" ? "Skip Credits" : (seg.kind == "recap" ? "Skip Recap" : "Skip Intro"))
                                    .font(.subheadline.weight(.bold))
                            }
                            .foregroundStyle(Color(red: 10 / 255, green: 10 / 255, blue: 12 / 255))
                            .padding(.horizontal, 18)
                            .padding(.vertical, 10)
                            .background(Color.white, in: Capsule())
                            .shadow(color: .black.opacity(0.35), radius: 10, y: 4)
                        }
                        .buttonStyle(.plain)

                        Button {
                            session.dismissActiveSkipSegment()
                        } label: {
                            Image(systemName: "xmark")
                                .font(.footnote.weight(.bold))
                                .foregroundStyle(Color.white.opacity(0.9))
                                .frame(width: 36, height: 36)
                                .background(Color.black.opacity(0.76), in: Circle())
                                .shadow(color: .black.opacity(0.35), radius: 10, y: 4)
                        }
                        .accessibilityLabel("Dismiss skip")
                        .buttonStyle(.plain)
                    }
                    .padding(.horizontal, 24)
                    .padding(.bottom, showOSD ? 104 : 26)
                }
                .transition(.move(edge: .trailing).combined(with: .opacity))
            }

            // Up Next floating card (visible even if OSD is hidden)
            if let upNext = session.upNext, !showLoader {
                VStack {
                    Spacer()
                    HStack(spacing: 8) {
                        Spacer()
                        upNextCard(upNext)
                    }
                    .padding(.horizontal, 24)
                    .padding(.bottom, showOSD ? 104 : 26)
                }
                .transition(.move(edge: .trailing).combined(with: .opacity))
            }

            // Toast notifications (audio/subtitle switch, channel zap, etc.)
            if let toast = session.playerToastText {
                VStack {
                    HStack(spacing: 8) {
                        Circle()
                            .fill(Color.white.opacity(0.85))
                            .frame(width: 7, height: 7)
                        Text(toast)
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(.white)
                            .lineLimit(2)
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 10)
                    .background(Color(red: 20 / 255, green: 22 / 255, blue: 27 / 255).opacity(0.94), in: RoundedRectangle(cornerRadius: 10))
                    .overlay(RoundedRectangle(cornerRadius: 10).stroke(Color.white.opacity(0.12), lineWidth: 1))
                    .padding(.top, 56)
                    .padding(.horizontal, 20)
                    Spacer()
                }
                .allowsHitTesting(false)
                .transition(.opacity)
            }

            // Centered Quiet Graphite Video Loading Overlay
            IOSPlayerLoadingOverlay(
                playback: playback,
                request: request,
                onClose: { closePlayer() }
            )
        }
        .animation(.easeOut(duration: 0.2), value: showOSD)
        .animation(.easeOut(duration: 0.22), value: session.upNext)
        .statusBarHidden(true)
        .persistentSystemOverlays(.hidden)
        .sheet(item: $activeSheet, onDismiss: {
            scheduleAutoHide()
        }) { sheet in
            sheetView(for: sheet)
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
                .preferredColorScheme(.dark)
        }
        .onAppear {
            TriboonIOSAppDelegate.enterPlayerLandscapeIfPhone()
            scheduleAutoHide()
        }
        .onChange(of: request.id) { _, _ in
            // The player layer and PiP controller live across episode changes.
            // Seek gestures, sheets and embedded track IDs belong to one item.
            activeSheet = nil
            isScrubbing = false
            scrubSeconds = 0
            skipIndicatorTask?.cancel()
            skipIndicator = nil
            embeddedAudioTracks = []
            embeddedSubTracks = []
            showOSD = true
            scheduleAutoHide()
        }
        .onChange(of: playback.hasStartedRendering) { _, started in
            if started {
                Task { await refreshEmbeddedTracks() }
                scheduleAutoHide()
            }
        }
        .onChange(of: playback.isPlaying) { _, playing in
            if playing {
                scheduleAutoHide()
            } else {
                hideTask?.cancel()
                showOSD = true
            }
        }
        .onDisappear {
            hideTask?.cancel()
            hideTask = nil
            skipIndicatorTask?.cancel()
            skipIndicatorTask = nil
            TriboonIOSAppDelegate.exitPlayerLandscapeIfPhone()
            // Do not kill playback when SwiftUI hides the view because Picture-in-Picture took over.
            if !isPiPActive && session.activePlayback?.id == request.id {
                session.closeActivePlayback(ended: false, notifyWeb: true)
            }
        }
    }

    // MARK: - Gesture Layer

    private var gestureLayer: some View {
        GeometryReader { geo in
            HStack(spacing: 0) {
                Color.clear
                    .contentShape(Rectangle())
                    .onTapGesture(count: 2) {
                        guard !request.isLive else { return }
                        playback.seek(by: -10)
                        flashSkipIndicator("−10s")
                    }
                    .onTapGesture(count: 1) {
                        toggleOSD()
                    }
                    .frame(width: geo.size.width * 0.35)

                Color.clear
                    .contentShape(Rectangle())
                    .onTapGesture {
                        toggleOSD()
                    }

                Color.clear
                    .contentShape(Rectangle())
                    .onTapGesture(count: 2) {
                        guard !request.isLive else { return }
                        playback.seek(by: 10)
                        flashSkipIndicator("+10s")
                    }
                    .onTapGesture(count: 1) {
                        toggleOSD()
                    }
                    .frame(width: geo.size.width * 0.35)
            }
        }
        .ignoresSafeArea()
    }

    // MARK: - Quiet Graphite Touch OSD

    private var osdOverlay: some View {
        ZStack {
            // Subtle top & bottom gradient scrims for crisp readability without heavy blur cost
            VStack(spacing: 0) {
                LinearGradient(
                    colors: [Color.black.opacity(0.84), Color.black.opacity(0.42), .clear],
                    startPoint: .top,
                    endPoint: .bottom
                )
                .frame(height: 124)
                Spacer()
                LinearGradient(
                    colors: [.clear, Color.black.opacity(0.35), Color.black.opacity(0.84)],
                    startPoint: .top,
                    endPoint: .bottom
                )
                .frame(height: 152)
            }
            .ignoresSafeArea()
            .allowsHitTesting(false)

            VStack {
                topBar
                Spacer()
                centerTransport
                Spacer()
                if request.isLive {
                    liveBottomBar
                } else {
                    vodBottomBar
                }
            }
            .padding(.horizontal, 22)
            .padding(.vertical, 14)
        }
    }

    private var topBar: some View {
        HStack(spacing: 12) {
            Button(action: closePlayer) {
                Image(systemName: "chevron.left")
                    .font(.system(size: 18, weight: .regular))
                    .foregroundStyle(Color(red: 237 / 255, green: 239 / 255, blue: 243 / 255))
                    .frame(width: 38, height: 38)
            }
            .accessibilityLabel("Close player")

            VStack(alignment: .leading, spacing: 2) {
                Text(request.title)
                    .font(.system(size: 16, weight: .bold))
                    .foregroundStyle(Color(red: 237 / 255, green: 239 / 255, blue: 243 / 255))
                    .lineLimit(1)
                if !request.subtitle.isEmpty {
                    Text(request.subtitle)
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(Color(red: 237 / 255, green: 239 / 255, blue: 243 / 255).opacity(0.72))
                        .lineLimit(1)
                }
            }

            Spacer(minLength: 10)

            HStack(spacing: 8) {
                if request.isLive {
                    topIconButton("chevron.left", label: "Previous channel") {
                        session.zapLive(-1)
                        scheduleAutoHide()
                    }
                    Button {
                        session.toggleLiveFavorite()
                        scheduleAutoHide()
                    } label: {
                        Image(systemName: session.liveFavorite ? "star.fill" : "star")
                            .font(.system(size: 16, weight: .regular))
                            .foregroundStyle(Color(red: 237 / 255, green: 239 / 255, blue: 243 / 255))
                            .frame(width: 36, height: 36)
                    }
                    .accessibilityLabel("Favorite channel")
                    topIconButton("chevron.right", label: "Next channel") {
                        session.zapLive(1)
                        scheduleAutoHide()
                    }

                    // Fit / Fill aspect zoom toggle (Live TV only, matching Android/Web/Windows/tvOS)
                    topIconButton(
                        fillScreen ? "arrow.down.right.and.arrow.up.left" : "aspectratio",
                        label: fillScreen ? "Fit video to screen" : "Fill screen"
                    ) {
                        fillScreen.toggle()
                        scheduleAutoHide()
                    }
                } else if playback.totalDurationSeconds > 1 {
                    let remain = max(0, playback.totalDurationSeconds - max(0, playback.currentSeconds))
                    let endsStr = Self.epgTimeFmt.string(from: Date().addingTimeInterval(remain))
                    Text("Ends at \(endsStr)")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(Color(red: 237 / 255, green: 239 / 255, blue: 243 / 255).opacity(0.72))
                        .padding(.trailing, 4)
                }

                // Native AirPlay route picker
                IOSAirPlayButton()
                    .frame(width: 36, height: 36)

                // Native Picture-in-Picture button
                if pipBridge.isPossible {
                    topIconButton("pip.enter", label: "Picture in Picture") {
                        pipBridge.startPiP()
                    }
                }
            }
        }
    }

    private struct TransportButtonStyle: ButtonStyle {
        func makeBody(configuration: Configuration) -> some View {
            configuration.label
                .foregroundStyle(.white)
                .background(.black.opacity(configuration.isPressed ? 0.78 : 0.58), in: Circle())
        }
    }

    private var centerTransport: some View {
        HStack(spacing: 36) {
            if !request.isLive {
                Button {
                    playback.seek(by: -10)
                    scheduleAutoHide()
                } label: {
                    Image(systemName: "gobackward.10")
                        .font(.system(size: 25, weight: .regular))
                        .frame(width: 48, height: 48)
                }
                .accessibilityLabel("Rewind 10 seconds")
            }

            Button {
                playback.togglePlayPause()
                scheduleAutoHide()
            } label: {
                Image(systemName: playback.isPlaying ? "pause.fill" : "play.fill")
                    .font(.system(size: 32, weight: .regular))
                    .frame(width: 64, height: 64)
            }
            .accessibilityLabel(playback.isPlaying ? "Pause" : "Play")

            if !request.isLive {
                Button {
                    playback.seek(by: 10)
                    scheduleAutoHide()
                } label: {
                    Image(systemName: "goforward.10")
                        .font(.system(size: 25, weight: .regular))
                        .frame(width: 48, height: 48)
                }
                .accessibilityLabel("Forward 10 seconds")

                if hasNextEpisodeButton {
                    Button {
                        session.playNextEpisode()
                    } label: {
                        Image(systemName: "forward.end")
                            .font(.system(size: 21, weight: .regular))
                            .frame(width: 44, height: 44)
                    }
                    .accessibilityLabel("Next episode")
                }
            }
        }
        .buttonStyle(TransportButtonStyle())
    }

    private static let epgTimeFmt: DateFormatter = {
        let f = DateFormatter()
        f.dateFormat = "h:mm a"
        return f
    }()

    private var liveBottomBar: some View {
        let nowMs = Date().timeIntervalSince1970 * 1000
        let progs = Array(session.liveEpgProgrammes.filter { $0.stop > nowMs }.prefix(2))
        return HStack(spacing: 10) {
            HStack(spacing: 6) {
                Image(systemName: "dot.radiowaves.left.and.right")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(Color(red: 237 / 255, green: 239 / 255, blue: 243 / 255))
                Text("LIVE")
                    .font(.system(size: 11, weight: .bold))
                    .foregroundStyle(Color(red: 237 / 255, green: 239 / 255, blue: 243 / 255))
            }
            .padding(.horizontal, 11)
            .padding(.vertical, 8)
            .background(Color(red: 14 / 255, green: 16 / 255, blue: 20 / 255).opacity(0.86), in: RoundedRectangle(cornerRadius: 6))
            .fixedSize(horizontal: true, vertical: false)

            ForEach(Array(progs.enumerated()), id: \.offset) { idx, prog in
                let startText = Self.epgTimeFmt.string(from: Date(timeIntervalSince1970: prog.start / 1000))
                HStack(spacing: 8) {
                    if idx == 0 {
                        Rectangle()
                            .fill(Color(red: 237 / 255, green: 239 / 255, blue: 243 / 255))
                            .frame(width: 3, height: 22)
                            .clipShape(Capsule())
                    }
                    VStack(alignment: .leading, spacing: 1) {
                        Text(prog.title)
                            .font(.system(size: 12, weight: idx == 0 ? .bold : .medium))
                            .foregroundStyle(Color(red: 237 / 255, green: 239 / 255, blue: 243 / 255))
                            .lineLimit(1)
                            .truncationMode(.tail)
                        Text(idx == 0 ? "Now · \(startText)" : "Next · \(startText)")
                            .font(.system(size: 10.5, weight: .medium))
                            .foregroundStyle(Color(red: 237 / 255, green: 239 / 255, blue: 243 / 255).opacity(0.72))
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                    .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
                }
                .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 12)
                .padding(.vertical, 7)
                .background(
                    (idx == 0 ? Color(red: 26 / 255, green: 29 / 255, blue: 36 / 255).opacity(0.92) : Color(red: 12 / 255, green: 14 / 255, blue: 18 / 255).opacity(0.84)),
                    in: RoundedRectangle(cornerRadius: 6)
                )
                .clipped()
            }

            if progs.isEmpty {
                Spacer()
            }

            if !session.liveChannels.isEmpty {
                actionPill(icon: "list.bullet", title: "Channels", active: false) {
                    hideTask?.cancel()
                    activeSheet = .liveChannels
                }
                .fixedSize(horizontal: true, vertical: false)
            }
        }
    }

    private var vodBottomBar: some View {
        let total = playback.seekBarDurationSeconds
        let displayed = isScrubbing ? scrubSeconds : playback.currentSeconds
        let fraction = total > 1 ? min(1, max(0, displayed / total)) : 0
        let remaining = max(0, total - displayed)

        return VStack(spacing: 10) {
            // Custom sleek scrub bar (zero chunky slider thumb, instant touch drag)
            HStack(spacing: 12) {
                Text(formatTime(displayed))
                    .font(.system(size: 12, weight: .semibold, design: .monospaced))
                    .foregroundStyle(.white.opacity(0.9))
                    .frame(minWidth: 52, alignment: .leading)

                GeometryReader { geo in
                    let w = max(1, geo.size.width)
                    ZStack(alignment: .leading) {
                        Capsule()
                            .fill(Color.white.opacity(0.24))
                            .frame(height: isScrubbing ? 6 : 4)
                        Capsule()
                            .fill(Color(red: 237 / 255, green: 239 / 255, blue: 243 / 255))
                            .frame(width: w * fraction, height: isScrubbing ? 6 : 4)
                        Circle()
                            .fill(.white)
                            .frame(width: isScrubbing ? 16 : 12, height: isScrubbing ? 16 : 12)
                            .shadow(color: .black.opacity(0.5), radius: 2)
                            .offset(x: max(0, min(w - 12, w * fraction - 6)))
                    }
                    .frame(maxHeight: .infinity)
                    .contentShape(Rectangle())
                    .gesture(
                        DragGesture(minimumDistance: 0)
                            .onChanged { value in
                                hideTask?.cancel()
                                isScrubbing = true
                                let pct = min(1, max(0, value.location.x / w))
                                scrubSeconds = pct * total
                            }
                            .onEnded { value in
                                let pct = min(1, max(0, value.location.x / w))
                                let target = pct * total
                                scrubSeconds = target
                                isScrubbing = false
                                playback.seek(toTitleSeconds: target)
                                scheduleAutoHide()
                            }
                    )
                }
                .frame(height: 28)
                .allowsHitTesting(total > 1)

                Text(playback.totalDurationSeconds > 1 ? "−\(formatTime(remaining))" : "--:--")
                    .font(.system(size: 12, weight: .semibold, design: .monospaced))
                    .foregroundStyle(.white.opacity(0.74))
                    .frame(minWidth: 58, alignment: .trailing)
            }

            // Compact Triboon feature strip: CC Subtitles, Audio, Episodes, Versions, Speed
            HStack(spacing: 10) {
                actionPill(
                    icon: hasActiveSubtitles ? "captions.bubble.fill" : "captions.bubble",
                    title: "Subtitles",
                    active: hasActiveSubtitles
                ) {
                    hideTask?.cancel()
                    Task { await refreshEmbeddedTracks() }
                    activeSheet = .subtitles
                }

                if hasAudioPicker {
                    actionPill(icon: "waveform", title: "Audio", active: false) {
                        hideTask?.cancel()
                        Task { await refreshEmbeddedTracks() }
                        activeSheet = .audio
                    }
                }

                if !session.episodeChoices.isEmpty {
                    actionPill(icon: "list.bullet.below.rectangle", title: "Episodes", active: false) {
                        hideTask?.cancel()
                        activeSheet = .episodes
                    }
                }

                if !session.otherVersions.isEmpty {
                    actionPill(icon: "sparkles.tv", title: "Versions", active: false) {
                        hideTask?.cancel()
                        activeSheet = .versions
                    }
                }

                Spacer()

                actionPill(icon: "gauge.with.needle", title: formatSpeed(playback.playbackRate), active: playback.playbackRate != 1.0) {
                    cycleSpeed()
                    scheduleAutoHide()
                }
            }
        }
    }

    // MARK: - Up Next Card

    private func upNextCard(_ state: BridgeUpNextState) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 10) {
                VStack(alignment: .leading, spacing: 3) {
                    Text(state.seconds.map { $0 > 0 ? "Up next in \($0)s" : "Up next" } ?? "Up next")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(Color(red: 237 / 255, green: 239 / 255, blue: 243 / 255).opacity(0.72))
                    Text(state.title)
                        .font(.system(size: 15, weight: .bold))
                        .foregroundStyle(.white)
                        .lineLimit(1)
                    if let sub = state.sub, !sub.isEmpty {
                        Text(sub)
                            .font(.system(size: 12))
                            .foregroundStyle(.white.opacity(0.72))
                            .lineLimit(1)
                    }
                }
                Spacer(minLength: 6)
                Button {
                    session.dismissUpNext()
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 12, weight: .bold))
                        .foregroundStyle(.white.opacity(0.75))
                        .frame(width: 28, height: 28)
                        .background(Color.white.opacity(0.12), in: Circle())
                }
                .accessibilityLabel("Dismiss Up Next")
            }

            Button {
                session.playUpNext()
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "play.fill").font(.system(size: 12, weight: .bold))
                    Text("Play Next Episode").font(.system(size: 13, weight: .bold))
                }
                .foregroundStyle(Color(red: 20 / 255, green: 22 / 255, blue: 26 / 255))
                .frame(maxWidth: .infinity)
                .padding(.vertical, 8)
                .background(Color(red: 237 / 255, green: 239 / 255, blue: 243 / 255), in: RoundedRectangle(cornerRadius: 8))
            }
        }
        .padding(14)
        .frame(width: 270)
        .background(Color(red: 14 / 255, green: 16 / 255, blue: 20 / 255).opacity(0.95), in: RoundedRectangle(cornerRadius: 10))
    }

    // MARK: - Picker Sheets (Subtitles, Audio, Episodes, Versions)

    @ViewBuilder
    private func sheetView(for sheet: IOSPlayerSheet) -> some View {
        NavigationStack {
            List {
                switch sheet {
                case .subtitles:
                    subtitleSheetContent
                case .audio:
                    audioSheetContent
                case .episodes:
                    episodesSheetContent
                case .versions:
                    versionsSheetContent
                case .liveChannels:
                    liveChannelsSheetContent
                }
            }
            .listStyle(.insetGrouped)
            .navigationTitle(sheetTitle(sheet))
            .navigationBarTitleDisplayMode(.inline)
            .modifier(LiveChannelsSearchModifier(isLiveChannels: sheet == .liveChannels, query: $liveChannelQuery))
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { activeSheet = nil }
                }
            }
        }
    }

    @ViewBuilder
    private var subtitleSheetContent: some View {
        // Timing offset stepper when sidecar subtitles are active
        if !session.activeSubtitleRel.isEmpty {
            Section("Subtitle Timing") {
                HStack {
                    Text(String(format: "Offset: %+.1fs", session.subtitleShift))
                        .font(.system(.body, design: .monospaced))
                    Spacer()
                    Button("−0.5s") { session.adjustSubtitleShift(delta: -0.5) }
                        .buttonStyle(.bordered)
                    Button("0s") { session.adjustSubtitleShift(delta: -session.subtitleShift) }
                        .buttonStyle(.bordered)
                    Button("+0.5s") { session.adjustSubtitleShift(delta: 0.5) }
                        .buttonStyle(.bordered)
                }
            }
        }

        Section("Subtitles") {
            Button {
                session.selectSubtitleChoice(nil)
                Task {
                    await playback.selectSubtitleTrack(id: nil)
                    await refreshEmbeddedTracks()
                }
                activeSheet = nil
            } label: {
                HStack {
                    Text("Off").foregroundStyle(.white)
                    Spacer()
                    if !hasActiveSubtitles {
                        Image(systemName: "checkmark").foregroundStyle(Color(red: 193 / 255, green: 59 / 255, blue: 214 / 255))
                    }
                }
            }

            ForEach(session.subtitleChoices) { choice in
                subtitleChoiceRow(choice)
            }

            // Fallback embedded AVPlayer subtitle tracks if server choices are empty
            if session.subtitleChoices.isEmpty && !embeddedSubTracks.isEmpty {
                ForEach(embeddedSubTracks) { track in
                    Button {
                        Task {
                            await playback.selectSubtitleTrack(id: track.id)
                            await refreshEmbeddedTracks()
                            activeSheet = nil
                        }
                    } label: {
                        HStack {
                            Text(track.title).foregroundStyle(.white)
                            Spacer()
                            if track.isSelected {
                                Image(systemName: "checkmark").foregroundStyle(Color(red: 193 / 255, green: 59 / 255, blue: 214 / 255))
                            }
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder
    private var audioSheetContent: some View {
        Section("Audio Tracks") {
            if !session.audioChoices.isEmpty {
                ForEach(session.audioChoices) { choice in
                    Button {
                        session.selectAudioChoice(choice.index)
                        activeSheet = nil
                    } label: {
                        HStack {
                            Text(choice.label).foregroundStyle(.white)
                            Spacer()
                            if choice.selected == true {
                                Image(systemName: "checkmark").foregroundStyle(Color(red: 193 / 255, green: 59 / 255, blue: 214 / 255))
                            }
                        }
                    }
                }
            } else {
                ForEach(embeddedAudioTracks) { track in
                    Button {
                        Task {
                            await playback.selectAudioTrack(id: track.id)
                            await refreshEmbeddedTracks()
                            activeSheet = nil
                        }
                    } label: {
                        HStack {
                            Text(track.title).foregroundStyle(.white)
                            Spacer()
                            if track.isSelected {
                                Image(systemName: "checkmark").foregroundStyle(Color(red: 193 / 255, green: 59 / 255, blue: 214 / 255))
                            }
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func subtitleChoiceRow(_ choice: BridgeSubtitleChoice) -> some View {
        let isSelected = !(choice.rel ?? "").isEmpty && choice.rel == session.activeSubtitleRel
        let isSection = choice.action == "section"
        let isNote = choice.action == "missing"
        if isSection {
            Text(choice.label.uppercased())
                .font(.system(size: 11, weight: .bold, design: .monospaced))
                .tracking(1.2)
                .foregroundStyle(Color.secondary)
                .listRowBackground(Color.clear)
        } else {
            Button {
                guard !isNote else { return }
                session.selectSubtitleChoice(choice)
                if choice.action == nil {
                    activeSheet = nil
                }
            } label: {
                HStack {
                    Text(choice.label)
                        .foregroundStyle(isNote ? Color.secondary : Color.white)
                    Spacer()
                    if isSelected {
                        Image(systemName: "checkmark")
                            .foregroundStyle(Color(red: 193 / 255, green: 59 / 255, blue: 214 / 255))
                    } else if choice.action != nil && !isNote {
                        Image(systemName: "chevron.right")
                            .font(.caption)
                            .foregroundStyle(Color.secondary)
                    }
                }
            }
            .disabled(isNote)
        }
    }

    @ViewBuilder
    private var episodesSheetContent: some View {
        Section("Episodes") {
            ForEach(session.episodeChoices) { ep in
                episodeChoiceRow(ep)
            }
        }
    }

    private func episodeChoiceRow(_ ep: BridgeEpisodeChoice) -> some View {
        let isCurrent = ep.current == true
        let isUpcoming = ep.upcoming == true
        let epTitle: String = {
            if let name = ep.name, !name.isEmpty { return name }
            if let tag = ep.tag, !tag.isEmpty { return tag }
            return "Episode"
        }()
        let accent = Color(red: 193 / 255, green: 59 / 255, blue: 214 / 255)
        return Button {
            guard !isUpcoming else { return }
            session.selectEpisode(ep.index)
            activeSheet = nil
        } label: {
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        if let tag = ep.tag, !tag.isEmpty {
                            Text(tag)
                                .font(.system(size: 12, weight: .bold, design: .monospaced))
                                .foregroundStyle(isCurrent ? accent : Color.secondary)
                        }
                        if isCurrent {
                            Text("PLAYING")
                                .font(.system(size: 10, weight: .bold, design: .monospaced))
                                .foregroundStyle(accent)
                        } else if isUpcoming {
                            Text("UPCOMING")
                                .font(.system(size: 10, weight: .bold, design: .monospaced))
                                .foregroundStyle(Color.secondary)
                        }
                    }
                    Text(epTitle)
                        .font(.system(size: 15, weight: isCurrent ? .bold : .medium))
                        .foregroundStyle(isUpcoming ? Color.secondary : Color.white)
                        .lineLimit(2)
                }
                Spacer()
                if ep.watched == true && !isCurrent {
                    Image(systemName: "checkmark.circle.fill")
                        .foregroundStyle(Color.secondary)
                }
            }
        }
        .disabled(isUpcoming)
    }

    @ViewBuilder
    private var versionsSheetContent: some View {
        Section("Other Versions") {
            ForEach(session.otherVersions) { ver in
                Button {
                    session.selectOtherVersion(ver.pickKey)
                    activeSheet = nil
                } label: {
                    HStack {
                        Text(ver.label).foregroundStyle(.white)
                        Spacer()
                        Image(systemName: "arrow.triangle.2.circlepath").foregroundStyle(.secondary)
                    }
                }
            }
        }
    }

    // MARK: - Helpers

    @ViewBuilder
    private var liveChannelsSheetContent: some View {
        let q = liveChannelQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let filtered = session.liveChannels.filter { ch in
            if liveChannelsFavOnly && ch.fav != true { return false }
            if q.isEmpty { return true }
            return ch.name.lowercased().contains(q) || (ch.group ?? "").lowercased().contains(q)
        }
        Section {
            Picker("Filter", selection: $liveChannelsFavOnly) {
                Text("All Channels").tag(false)
                Text("Favorites").tag(true)
            }
            .pickerStyle(.segmented)
        }
        Section("Channels (\(filtered.count))") {
            ForEach(filtered) { ch in
                Button {
                    session.selectLiveChannel(ch.idx, chid: ch.chid)
                    activeSheet = nil
                } label: {
                    HStack(spacing: 10) {
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 6) {
                                Text(ch.name)
                                    .foregroundStyle(.white)
                                    .lineLimit(1)
                                if ch.fav == true {
                                    Image(systemName: "star.fill")
                                        .font(.system(size: 11))
                                        .foregroundStyle(Color(red: 237 / 255, green: 239 / 255, blue: 243 / 255))
                                }
                            }
                            if let grp = ch.group, !grp.isEmpty {
                                Text(grp)
                                    .font(.caption)
                                    .foregroundStyle(Color.secondary)
                                    .lineLimit(1)
                            }
                        }
                        Spacer()
                        if ch.current == true {
                            Image(systemName: "checkmark")
                                .foregroundStyle(Color(red: 193 / 255, green: 59 / 255, blue: 214 / 255))
                        }
                    }
                }
            }
        }
    }

    private func sheetTitle(_ sheet: IOSPlayerSheet) -> String {
        switch sheet {
        case .subtitles: return "Subtitles"
        case .audio: return "Audio"
        case .episodes: return "Episodes"
        case .versions: return "Versions"
        case .liveChannels: return "Live TV Channels"
        }
    }

    private func topIconButton(_ systemName: String, label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: systemName)
                .font(.system(size: 16, weight: .regular))
                .foregroundStyle(Color(red: 237 / 255, green: 239 / 255, blue: 243 / 255))
                .frame(width: 36, height: 36)
        }
        .accessibilityLabel(label)
    }

    private func actionPill(icon: String, title: String, active: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 6) {
                Image(systemName: icon)
                    .font(.system(size: 13, weight: .regular))
                Text(title)
                    .font(.system(size: 13, weight: .semibold))
            }
            .foregroundStyle(active ? Color(red: 20 / 255, green: 22 / 255, blue: 26 / 255) : Color(red: 237 / 255, green: 239 / 255, blue: 243 / 255))
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
            .background(
                active ? Color(red: 237 / 255, green: 239 / 255, blue: 243 / 255) : Color(red: 14 / 255, green: 16 / 255, blue: 20 / 255).opacity(0.76),
                in: RoundedRectangle(cornerRadius: 6)
            )
        }
    }

    private func closePlayer() {
        hideTask?.cancel()
        TriboonIOSAppDelegate.exitPlayerLandscapeIfPhone()
        session.closeActivePlayback(ended: false, notifyWeb: true)
    }

    private func toggleOSD() {
        showOSD.toggle()
        if showOSD {
            scheduleAutoHide()
        } else {
            hideTask?.cancel()
        }
    }

    private func scheduleAutoHide() {
        hideTask?.cancel()
        guard playback.isPlaying && activeSheet == nil && !isScrubbing else { return }
        hideTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 4_500_000_000)
            guard !Task.isCancelled, playback.isPlaying, activeSheet == nil, !isScrubbing else { return }
            showOSD = false
        }
    }

    private func flashSkipIndicator(_ text: String) {
        skipIndicator = text
        skipIndicatorTask?.cancel()
        skipIndicatorTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 700_000_000)
            guard !Task.isCancelled else { return }
            skipIndicator = nil
        }
    }

    private func cycleSpeed() {
        let cur = playback.playbackRate
        let idx = Self.speedSteps.firstIndex(where: { abs($0 - cur) < 0.05 }) ?? 0
        let next = Self.speedSteps[(idx + 1) % Self.speedSteps.count]
        playback.setPlaybackRate(next)
    }

    private func formatSpeed(_ rate: Float) -> String {
        if abs(rate - 1.0) < 0.05 { return "1×" }
        if abs(rate - 2.0) < 0.05 { return "2×" }
        return String(format: "%.2g×", rate)
    }

    private func formatTime(_ seconds: Double) -> String {
        let total = max(0, Int(seconds.rounded()))
        let h = total / 3600
        let m = (total % 3600) / 60
        let s = total % 60
        if h > 0 { return String(format: "%d:%02d:%02d", h, m, s) }
        return String(format: "%d:%02d", m, s)
    }

    private func refreshEmbeddedTracks() async {
        async let aud = playback.availableAudioTracks()
        async let sub = playback.availableSubtitleTracks()
        let (audio, subtitles) = await (aud, sub)
        guard session.activePlayback?.id == request.id else { return }
        embeddedAudioTracks = audio
        embeddedSubTracks = subtitles
    }
}

// MARK: - Centered Quiet Graphite Loading Overlay

private struct IOSPlayerLoadingOverlay: View {
    @ObservedObject var playback: TriboonPlaybackCoordinator
    let request: TriboonPlaybackRequest
    var onClose: (() -> Void)? = nil
    @State private var sweep = false

    private var visible: Bool {
        !playback.hasStartedRendering || playback.isBuffering
    }

    var body: some View {
        ZStack {
            if visible {
                Color(red: 11 / 255, green: 8 / 255, blue: 18 / 255)
                    .ignoresSafeArea()

                if let bg = request.backdropURL {
                    GeometryReader { geo in
                        AsyncImage(url: bg) { phase in
                            if case .success(let img) = phase {
                                img.resizable()
                                    .scaledToFill()
                                    .frame(width: geo.size.width, height: geo.size.height)
                                    .clipped()
                                    .blur(radius: 14)
                                    .opacity(0.38)
                                    .scaleEffect(1.06)
                            }
                        }
                    }
                    .ignoresSafeArea()
                    .allowsHitTesting(false)
                }

                Color.black.opacity(0.42)
                    .ignoresSafeArea()
                    .allowsHitTesting(false)

                VStack(spacing: 16) {
                    Image("TriboonWordmark")
                        .resizable()
                        .scaledToFit()
                        .frame(height: 28)
                        .accessibilityLabel("Triboon")

                    Text(request.title)
                        .font(.headline.weight(.semibold))
                        .foregroundStyle(Color.white.opacity(0.92))
                        .multilineTextAlignment(.center)
                        .lineLimit(2)

                    if !request.subtitle.isEmpty {
                        Text(request.subtitle)
                            .font(.caption)
                            .foregroundStyle(Color(red: 155 / 255, green: 143 / 255, blue: 173 / 255))
                            .lineLimit(1)
                    }

                    ZStack(alignment: .leading) {
                        Capsule().fill(Color.white.opacity(0.16))
                        GeometryReader { geo in
                            Capsule()
                                .fill(
                                    LinearGradient(
                                        colors: [.clear, Color(red: 237 / 255, green: 239 / 255, blue: 243 / 255), .white, Color(red: 237 / 255, green: 239 / 255, blue: 243 / 255), .clear],
                                        startPoint: .leading,
                                        endPoint: .trailing
                                    )
                                )
                                .frame(width: geo.size.width * 0.56)
                                .offset(x: sweep ? geo.size.width * 1.15 : -geo.size.width * 0.65)
                        }
                    }
                    .frame(width: 240, height: 4)
                    .clipShape(Capsule())
                    .padding(.top, 4)

                    Text((request.isLive ? "TUNING CHANNEL" : (playback.hasStartedRendering ? "BUFFERING" : "PREPARING")))
                        .font(.system(size: 11, weight: .bold, design: .monospaced))
                        .tracking(2.0)
                        .foregroundStyle(Color.white.opacity(0.68))
                }
                .padding(.horizontal, 32)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .allowsHitTesting(false)
                .onAppear {
                    sweep = false
                    withAnimation(.easeInOut(duration: 1.35).repeatForever(autoreverses: false)) {
                        sweep = true
                    }
                }
                .onDisappear {
                    sweep = false
                }
                .overlay(alignment: .topLeading) {
                    if let onClose {
                        Button(action: onClose) {
                            Image(systemName: "xmark")
                                .font(.system(size: 16, weight: .bold))
                                .foregroundStyle(.white)
                                .frame(width: 40, height: 40)
                                .background(Color.black.opacity(0.55), in: Circle())
                                .overlay(Circle().stroke(Color.white.opacity(0.18), lineWidth: 1))
                        }
                        .accessibilityLabel("Close player")
                        .padding(.top, 18)
                        .padding(.leading, 22)
                    }
                }
                .transition(.opacity)
            }
        }
        .animation(.easeOut(duration: 0.25), value: visible)
    }
}

// MARK: - Sidecar WebVTT Subtitles Overlay

private struct SidecarSubtitleOverlay: View {
    @ObservedObject var playback: TriboonPlaybackCoordinator
    var sizeCode: String = "M"
    var bottomPadding: CGFloat = 28

    private var fontSize: CGFloat {
        switch sizeCode.uppercased() {
        case "S": return 15
        case "L": return 23
        default: return 18.5
        }
    }

    var body: some View {
        if let caption = playback.activeSubtitleText, !caption.isEmpty {
            VStack {
                Spacer()
                Text(caption)
                    .font(.system(size: fontSize, weight: .semibold))
                    .multilineTextAlignment(.center)
                    .foregroundStyle(.white)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 6)
                    .background(Color.black.opacity(0.74), in: RoundedRectangle(cornerRadius: 8))
                    .padding(.horizontal, 28)
                    .padding(.bottom, bottomPadding)
            }
            .allowsHitTesting(false)
        }
    }
}

// MARK: - Native AVPlayerLayer + AVPictureInPictureController (Zero Leak)

private struct IOSVideoLayerView: UIViewRepresentable {
    let playback: TriboonPlaybackCoordinator
    let fillScreen: Bool
    let isPiPActive: Bool
    let pipBridge: IOSPiPBridge
    let onPiPStateChange: (Bool) -> Void
    let onPiPClosed: () -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(pipBridge: pipBridge, onPiPStateChange: onPiPStateChange, onPiPClosed: onPiPClosed)
    }

    func makeUIView(context: Context) -> PlayerLayerUIView {
        let view = PlayerLayerUIView()
        view.backgroundColor = .black
        view.playerLayer.videoGravity = fillScreen ? .resizeAspectFill : .resizeAspect
        view.playback = playback
        playback.attachVideoLayer(view.playerLayer)
        context.coordinator.attachPiP(to: view.playerLayer)
        return view
    }

    func updateUIView(_ uiView: PlayerLayerUIView, context: Context) {
        context.coordinator.isPiPActive = isPiPActive
        context.coordinator.onPiPStateChange = onPiPStateChange
        context.coordinator.onPiPClosed = onPiPClosed
        if uiView.playback !== playback {
            uiView.playback?.detachVideoLayer(uiView.playerLayer)
            uiView.playback = playback
            playback.attachVideoLayer(uiView.playerLayer)
        }
        let targetGravity: AVLayerVideoGravity = fillScreen ? .resizeAspectFill : .resizeAspect
        if uiView.playerLayer.videoGravity != targetGravity {
            uiView.playerLayer.videoGravity = targetGravity
        }
    }

    static func dismantleUIView(_ uiView: PlayerLayerUIView, coordinator: Coordinator) {
        if !coordinator.isPiPActive {
            coordinator.detachPiP()
            uiView.playback?.detachVideoLayer(uiView.playerLayer)
            uiView.playerLayer.player = nil
        }
    }

    final class PlayerLayerUIView: UIView {
        weak var playback: TriboonPlaybackCoordinator?
        override static var layerClass: AnyClass { AVPlayerLayer.self }
        var playerLayer: AVPlayerLayer { layer as! AVPlayerLayer }
    }

    @MainActor
    final class Coordinator: NSObject, AVPictureInPictureControllerDelegate {
        private let pipBridge: IOSPiPBridge
        var onPiPStateChange: (Bool) -> Void
        var onPiPClosed: () -> Void
        private var pipController: AVPictureInPictureController?
        private var possibleObs: NSKeyValueObservation?
        var isPiPActive = false
        private var isRestoringFromPiP = false

        init(
            pipBridge: IOSPiPBridge,
            onPiPStateChange: @escaping (Bool) -> Void,
            onPiPClosed: @escaping () -> Void
        ) {
            self.pipBridge = pipBridge
            self.onPiPStateChange = onPiPStateChange
            self.onPiPClosed = onPiPClosed
        }

        func attachPiP(to layer: AVPlayerLayer) {
            guard AVPictureInPictureController.isPictureInPictureSupported(),
                  let ctrl = AVPictureInPictureController(playerLayer: layer)
            else { return }
            ctrl.delegate = self
            ctrl.canStartPictureInPictureAutomaticallyFromInline = true
            pipController = ctrl
            pipBridge.controller = ctrl
            pipBridge.isPossible = ctrl.isPictureInPicturePossible
            possibleObs = ctrl.observe(\.isPictureInPicturePossible, options: [.new]) { [weak self] observed, _ in
                let possible = observed.isPictureInPicturePossible
                Task { @MainActor [weak self] in
                    self?.pipBridge.isPossible = possible
                }
            }
        }

        func detachPiP() {
            possibleObs?.invalidate()
            possibleObs = nil
            pipController?.delegate = nil
            pipController = nil
            pipBridge.controller = nil
            pipBridge.isPossible = false
        }

        nonisolated func pictureInPictureControllerWillStartPictureInPicture(_ pictureInPictureController: AVPictureInPictureController) {
            MainActor.assumeIsolated {
                isRestoringFromPiP = false
                isPiPActive = true
                onPiPStateChange(true)
            }
        }

        nonisolated func pictureInPictureControllerDidStopPictureInPicture(_ pictureInPictureController: AVPictureInPictureController) {
            MainActor.assumeIsolated {
                isPiPActive = false
                if isRestoringFromPiP {
                    isRestoringFromPiP = false
                    onPiPStateChange(false)
                } else {
                    detachPiP()
                    onPiPClosed()
                }
            }
        }

        nonisolated func pictureInPictureController(
            _ pictureInPictureController: AVPictureInPictureController,
            restoreUserInterfaceForPictureInPictureStopWithCompletionHandler completionHandler: @escaping (Bool) -> Void
        ) {
            MainActor.assumeIsolated {
                isRestoringFromPiP = true
                isPiPActive = false
                onPiPStateChange(false)
                completionHandler(true)
            }
        }
    }
}

// MARK: - Native AirPlay Route Picker

private struct IOSAirPlayButton: UIViewRepresentable {
    func makeUIView(context: Context) -> AVRoutePickerView {
        let picker = AVRoutePickerView()
        picker.tintColor = .white
        picker.activeTintColor = UIColor(red: 193 / 255, green: 59 / 255, blue: 214 / 255, alpha: 1)
        picker.prioritizesVideoDevices = true
        return picker
    }

    func updateUIView(_ uiView: AVRoutePickerView, context: Context) {}
}

private struct LiveChannelsSearchModifier: ViewModifier {
    let isLiveChannels: Bool
    @Binding var query: String

    @ViewBuilder
    func body(content: Content) -> some View {
        if isLiveChannels {
            content.searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Filter channels or groups")
        } else {
            content
        }
    }
}
