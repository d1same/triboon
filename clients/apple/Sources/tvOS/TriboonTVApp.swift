import SwiftUI
import TriboonCore

private struct TVPlaybackSurface: View {
    @ObservedObject var appState: TVAppState

    var body: some View {
        if let request = appState.activePlayback {
            TVPlayerView(appState: appState, request: request)
                .ignoresSafeArea()
        }
    }
}

@main
struct TriboonTVApp: App {
    @StateObject private var appState = TVAppState()
    @Environment(\.scenePhase) private var scenePhase

    init() {
        URLCache.shared = URLCache(
            memoryCapacity: 32 * 1024 * 1024,
            diskCapacity: 128 * 1024 * 1024
        )
    }

    var body: some Scene {
        WindowGroup {
            ZStack {
                TVTheme.background

                if appState.serverOrigin == nil || appState.isChangingServer {
                    TVConnectView(appState: appState)
                } else if let origin = appState.serverOrigin, let status = appState.connectionStatus {
                    TriboonConnectionView(
                        origin: origin,
                        status: status,
                        onAnswered: { await appState.reopenServer() },
                        onChangeServer: { appState.beginChangingServer() }
                    )
                } else if appState.token == nil {
                    TVLoginView(appState: appState)
                } else if !appState.isSessionReady {
                    VStack(spacing: 22) {
                        Image("TriboonWordmark")
                            .resizable()
                            .scaledToFit()
                            .frame(height: 44)
                            .accessibilityLabel("Triboon")
                        ProgressView()
                            .tint(TVTheme.focusWhite)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if appState.needsProfilePick {
                    TVProfilePickerView(appState: appState)
                } else {
                    TVHomeView(appState: appState)
                }
            }
            .dynamicTypeSize(appState.dynamicTypeSize)
            .onOpenURL { url in
                appState.handleDeepLink(url)
            }
            .onChange(of: scenePhase) { oldPhase, newPhase in
                if oldPhase == .active && newPhase != .active {
                    appState.checkpointPlayback()
                }
            }
            .fullScreenCover(isPresented: $appState.isPlayerFullScreen, onDismiss: {
                // A previous cover can finish dismissing during the next episode's load.
                if !appState.isLivePiP && !appState.isPlayerFullScreen && appState.activePlayback != nil {
                    appState.stopPlayback()
                }
            }) {
                TVPlaybackSurface(appState: appState)
            }
            .overlay(alignment: .bottomTrailing) {
                if appState.isLivePiP, let request = appState.activePlayback {
                    TVLivePiPOverlay(appState: appState, request: request)
                        .padding(.trailing, 42)
                        .padding(.bottom, 36)
                        .transition(.scale.combined(with: .opacity))
                }
            }
            .overlay {
                if let pending = appState.pendingPlayback, !appState.isPlayerFullScreen {
                    TVPlayerLoadingOverlay(
                        title: pending.title,
                        subtitle: pending.subtitle,
                        backdropURL: pending.backdropURL,
                        stage: pending.stage,
                        onCancel: { appState.cancelPendingPlayback() }
                    )
                    .ignoresSafeArea()
                    .transition(.opacity)
                }
            }
            .overlay(alignment: .bottom) {
                if let banner = appState.errorBanner {
                    HStack(spacing: 14) {
                        Circle()
                            .fill(Color(red: 232 / 255, green: 107 / 255, blue: 116 / 255))
                            .frame(width: 10, height: 10)
                        Text(banner)
                            .font(.callout.weight(.medium))
                            .foregroundStyle(.white)
                            .lineLimit(2)
                        Button("Dismiss") { appState.dismissErrorBanner() }
                    }
                    .padding(.horizontal, 26)
                    .padding(.vertical, 16)
                    .background(Color(red: 20 / 255, green: 22 / 255, blue: 27 / 255).opacity(0.95), in: RoundedRectangle(cornerRadius: 10))
                    .overlay(RoundedRectangle(cornerRadius: 10).stroke(Color(red: 232 / 255, green: 107 / 255, blue: 116 / 255).opacity(0.32), lineWidth: 1))
                    .padding(.bottom, 44)
                    .transition(.opacity)
                } else if appState.isConnectionLost, appState.isSessionReady, appState.connectionStatus == nil {
                    // Nothing to press: the remote stays with the page.
                    HStack(spacing: 14) {
                        Circle()
                            .fill(TVTheme.amber)
                            .frame(width: 10, height: 10)
                        Text("Connection lost. Trying again…")
                            .font(.callout.weight(.medium))
                            .foregroundStyle(.white)
                    }
                    .padding(.horizontal, 26)
                    .padding(.vertical, 16)
                    .background(Color(red: 20 / 255, green: 22 / 255, blue: 27 / 255).opacity(0.95), in: RoundedRectangle(cornerRadius: 10))
                    .overlay(RoundedRectangle(cornerRadius: 10).stroke(TVTheme.line, lineWidth: 1))
                    .padding(.bottom, 44)
                    .allowsHitTesting(false)
                    .transition(.opacity)
                }
            }
        }
    }
}
