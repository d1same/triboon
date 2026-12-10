import SwiftUI
import TriboonCore

/// Lightweight Quiet Graphite idle backdrop screensaver (cycles cached w1280 catalog art with gentle Ken Burns drift).
struct TVScreensaverOverlay: View {
    let items: [TMDBTitle]
    let onWake: () -> Void

    @State private var currentIndex = 0
    @State private var zoomed = false
    @State private var cycleTask: Task<Void, Never>?
    @FocusState private var wakeFocused: Bool

    private var slides: [TMDBTitle] {
        items.filter { $0.backdropPath != nil }
    }

    private var activeItem: TMDBTitle? {
        guard !slides.isEmpty else { return nil }
        return slides[currentIndex % slides.count]
    }

    var body: some View {
        ZStack(alignment: .bottomLeading) {
            Color.black.ignoresSafeArea()

            if let item = activeItem, let bg = item.backdropURL(size: "w1280") {
                GeometryReader { geo in
                    TVCachedAsyncImage(url: bg, maxPixelSize: 1280) { img in
                        img.resizable()
                            .scaledToFill()
                            .frame(width: geo.size.width, height: geo.size.height)
                            .scaleEffect(zoomed ? 1.07 : 1.0)
                            .clipped()
                            .animation(.easeInOut(duration: 14), value: zoomed)
                    } placeholder: {
                        Color.black
                    }
                }
                .ignoresSafeArea()
                .id(item.id)
                .transition(.opacity)
            }

            LinearGradient(
                colors: [.clear, Color.black.opacity(0.35), Color.black.opacity(0.82)],
                startPoint: .top,
                endPoint: .bottom
            )
            .ignoresSafeArea()
            .allowsHitTesting(false)

            HStack(alignment: .bottom) {
                if let item = activeItem {
                    VStack(alignment: .leading, spacing: 6) {
                        Text(item.displayTitle)
                            .font(.system(size: 40, weight: .bold))
                            .foregroundStyle(TVTheme.text)
                            .lineLimit(1)
                        HStack(spacing: 10) {
                            if let yr = item.year {
                                Text(String(yr))
                            }
                            if let rating = item.voteAverage, rating > 0 {
                                Text(String(format: "★ %.1f", rating))
                            }
                        }
                        .font(.system(size: 20, weight: .semibold, design: .monospaced))
                        .foregroundStyle(TVTheme.muted)
                    }
                }
                Spacer()
                VStack(alignment: .trailing, spacing: 6) {
                    TVTopClockView()
                    Text("Press any button to wake")
                        .font(.system(size: 16, weight: .medium))
                        .foregroundStyle(TVTheme.muted)
                }
            }
            .padding(.horizontal, 60)
            .padding(.bottom, 52)

            // Hidden focus target so any Select, directional move, Play/Pause, or Menu wakes cleanly
            Button(action: onWake) {
                Color.clear.frame(width: 4, height: 4)
            }
            .buttonStyle(TVInvisibleFocusButtonStyle())
            .focusEffectDisabled(true)
            .focused($wakeFocused)
            .onMoveCommand { _ in onWake() }
        }
        .onAppear {
            wakeFocused = true
            zoomed = true
            cycleTask?.cancel()
            cycleTask = Task { @MainActor in
                while !Task.isCancelled {
                    try? await Task.sleep(nanoseconds: 14_000_000_000)
                    guard !Task.isCancelled, !slides.isEmpty else { break }
                    withAnimation(.easeInOut(duration: 0.9)) {
                        currentIndex = (currentIndex + 1) % slides.count
                    }
                    zoomed = false
                    try? await Task.sleep(nanoseconds: 80_000_000)
                    guard !Task.isCancelled else { break }
                    zoomed = true
                }
            }
        }
        .onDisappear {
            cycleTask?.cancel()
            cycleTask = nil
        }
        .onExitCommand { onWake() }
        .onPlayPauseCommand { onWake() }
    }
}
