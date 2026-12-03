import AVKit
import SwiftUI
import TriboonCore

struct ApplePlayerView: View {
    @ObservedObject var session: IOSSessionController
    let request: TriboonPlaybackRequest
    @State private var isPiPActive = false

    var body: some View {
        ZStack(alignment: .top) {
            Color.black.ignoresSafeArea()
            AVPlayerControllerRepresentable(
                player: session.playback.player,
                onPiPStateChange: { active in
                    isPiPActive = active
                },
                onDismiss: {
                    if !isPiPActive {
                        session.closeActivePlayback(ended: false, notifyWeb: true)
                    }
                }
            )
            .ignoresSafeArea()

            SidecarSubtitleOverlay(playback: session.playback)

            if request.isLive {
                HStack(spacing: 10) {
                    Button(action: { session.zapLive(-1) }) {
                        Image(systemName: "backward.end.fill")
                            .font(.system(size: 14, weight: .semibold))
                            .frame(width: 36, height: 36)
                    }
                    .accessibilityLabel("Previous channel")

                    Button(action: { session.toggleLiveFavorite() }) {
                        Image(systemName: session.liveFavorite ? "star.fill" : "star")
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(session.liveFavorite ? Color.yellow : Color.white)
                            .frame(width: 36, height: 36)
                    }
                    .accessibilityLabel("Favorite channel")

                    Button(action: { session.zapLive(1) }) {
                        Image(systemName: "forward.end.fill")
                            .font(.system(size: 14, weight: .semibold))
                            .frame(width: 36, height: 36)
                    }
                    .accessibilityLabel("Next channel")
                }
                .foregroundStyle(.white)
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(.ultraThinMaterial, in: Capsule())
                .padding(.top, 14)
                .frame(maxWidth: .infinity, alignment: .trailing)
                .padding(.trailing, 18)
            }

            if let toast = session.playerToastText {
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
                .transition(.opacity)
            }
        }
        .statusBarHidden(true)
        .onDisappear {
            // Do not kill playback when SwiftUI hides the view because Picture-in-Picture took over.
            if !isPiPActive && session.activePlayback?.id == request.id {
                session.closeActivePlayback(ended: false, notifyWeb: true)
            }
        }
    }
}

private struct SidecarSubtitleOverlay: View {
    @ObservedObject var playback: TriboonPlaybackCoordinator

    var body: some View {
        if let caption = playback.activeSubtitleText, !caption.isEmpty {
            VStack {
                Spacer()
                Text(caption)
                    .font(.system(size: 18, weight: .semibold))
                    .multilineTextAlignment(.center)
                    .foregroundStyle(.white)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 6)
                    .background(Color.black.opacity(0.72), in: RoundedRectangle(cornerRadius: 8))
                    .padding(.horizontal, 24)
                    .padding(.bottom, 54)
            }
            .allowsHitTesting(false)
        }
    }
}

private struct AVPlayerControllerRepresentable: UIViewControllerRepresentable {
    let player: AVPlayer
    let onPiPStateChange: (Bool) -> Void
    let onDismiss: () -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(onPiPStateChange: onPiPStateChange, onDismiss: onDismiss)
    }

    func makeUIViewController(context: Context) -> AVPlayerViewController {
        let controller = AVPlayerViewController()
        controller.player = player
        controller.showsPlaybackControls = true
        controller.allowsPictureInPicturePlayback = true
        controller.canStartPictureInPictureAutomaticallyFromInline = true
        controller.entersFullScreenWhenPlaybackBegins = false
        controller.exitsFullScreenWhenPlaybackEnds = false
        controller.delegate = context.coordinator
        return controller
    }

    func updateUIViewController(_ uiViewController: AVPlayerViewController, context: Context) {
        if uiViewController.player !== player {
            uiViewController.player = player
        }
    }

    final class Coordinator: NSObject, AVPlayerViewControllerDelegate {
        let onPiPStateChange: (Bool) -> Void
        let onDismiss: () -> Void

        init(onPiPStateChange: @escaping (Bool) -> Void, onDismiss: @escaping () -> Void) {
            self.onPiPStateChange = onPiPStateChange
            self.onDismiss = onDismiss
        }

        func playerViewControllerWillStartPictureInPicture(_ playerViewController: AVPlayerViewController) {
            onPiPStateChange(true)
        }

        func playerViewControllerDidStopPictureInPicture(_ playerViewController: AVPlayerViewController) {
            onPiPStateChange(false)
        }

        func playerViewController(
            _ playerViewController: AVPlayerViewController,
            restoreUserInterfaceForPictureInPictureStopWithCompletionHandler completionHandler: @escaping (Bool) -> Void
        ) {
            onPiPStateChange(false)
            completionHandler(true)
        }

        func playerViewController(
            _ playerViewController: AVPlayerViewController,
            willEndFullScreenPresentationWithAnimationCoordinator coordinator: UIViewControllerTransitionCoordinator
        ) {
            coordinator.animate(alongsideTransition: nil) { ctx in
                if !ctx.isCancelled {
                    self.onDismiss()
                }
            }
        }
    }
}
