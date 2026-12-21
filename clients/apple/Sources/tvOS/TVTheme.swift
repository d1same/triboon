import SwiftUI
import CoreImage
import CoreImage.CIFilterBuiltins
import ImageIO
import UIKit

enum TVTheme {
    // Quiet Graphite (3.5+) tokens aligned with web/index.html & Android TV
    static let ink = Color(red: 11 / 255, green: 8 / 255, blue: 18 / 255)
    static let surface = Color(red: 20 / 255, green: 14 / 255, blue: 30 / 255)
    static let raise = Color(red: 29 / 255, green: 24 / 255, blue: 39 / 255)
    static let text = Color(red: 243 / 255, green: 239 / 255, blue: 247 / 255)
    static let muted = Color(red: 155 / 255, green: 143 / 255, blue: 173 / 255)
    static let line = Color.white.opacity(0.10)
    static let subtleLine = Color.white.opacity(0.06)
    static let focusWhite = Color(red: 237 / 255, green: 239 / 255, blue: 243 / 255)
    static let focusDark = Color(red: 20 / 255, green: 22 / 255, blue: 26 / 255)
    static let magenta = Color(red: 193 / 255, green: 59 / 255, blue: 214 / 255)
    static let coral = Color(red: 251 / 255, green: 139 / 255, blue: 60 / 255)
    static let amber = Color(red: 216 / 255, green: 220 / 255, blue: 228 / 255)

    static var accentGradient: LinearGradient {
        LinearGradient(colors: [magenta, magenta], startPoint: .leading, endPoint: .trailing)
    }

    static var background: some View {
        ink.ignoresSafeArea()
    }
}

/// Top-right live clock matching Android TV / Quiet Graphite 3.5 (`5:05 PM`).
struct TVTopClockView: View {
    private static let timeFormatter: DateFormatter = {
        let f = DateFormatter()
        f.dateFormat = "h:mm"
        return f
    }()

    private static let amPmFormatter: DateFormatter = {
        let f = DateFormatter()
        f.dateFormat = "a"
        return f
    }()

    private static var nextMinuteStart: Date {
        let now = Date()
        let cal = Calendar.current
        let secs = cal.component(.second, from: now)
        return now.addingTimeInterval(TimeInterval(-secs))
    }

    var body: some View {
        TimelineView(.periodic(from: Self.nextMinuteStart, by: 60)) { ctx in
            HStack(alignment: .firstTextBaseline, spacing: 5) {
                Text(Self.timeFormatter.string(from: ctx.date))
                    .font(.system(size: 26, weight: .bold, design: .rounded).monospacedDigit())
                    .foregroundStyle(TVTheme.text)
                Text(Self.amPmFormatter.string(from: ctx.date))
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(TVTheme.muted)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .shadow(color: .black.opacity(0.75), radius: 6, x: 0, y: 1)
        }
        .allowsHitTesting(false)
    }
}

/// Bounded in-memory decoded image cache with off-main-thread downsampling and automatic memory-warning eviction.
final class TVImageCache: @unchecked Sendable {
    static let shared = TVImageCache()

    private let cache = NSCache<NSString, UIImage>()
    private var memoryWarningObserver: NSObjectProtocol?

    private init() {
        cache.countLimit = 220
        cache.totalCostLimit = 45 * 1024 * 1024
        memoryWarningObserver = NotificationCenter.default.addObserver(
            forName: UIApplication.didReceiveMemoryWarningNotification,
            object: nil,
            queue: nil
        ) { [weak self] _ in
            self?.cache.removeAllObjects()
        }
    }

    func image(forKey key: String) -> UIImage? {
        cache.object(forKey: key as NSString)
    }

    func store(_ image: UIImage, forKey key: String) {
        let cost = Int(image.size.width * image.size.height * image.scale * image.scale * 4)
        cache.setObject(image, forKey: key as NSString, cost: max(1, cost))
    }

    func clearAll() {
        cache.removeAllObjects()
    }

    static func loadDownsampled(url: URL, maxPixelSize: CGFloat) async -> UIImage? {
        let key = "\(url.absoluteString)|\(Int(maxPixelSize))"
        if let hit = shared.image(forKey: key) { return hit }
        var req = URLRequest(url: url, cachePolicy: .returnCacheDataElseLoad, timeoutInterval: 15)
        req.httpShouldHandleCookies = false
        guard let (data, response) = try? await URLSession.shared.data(for: req),
              !Task.isCancelled,
              let http = response as? HTTPURLResponse,
              (200..<300).contains(http.statusCode),
              !data.isEmpty
        else { return nil }

        let decoded: UIImage? = await Task.detached(priority: .utility) {
            guard !Task.isCancelled else { return nil }
            let opts: [CFString: Any] = [kCGImageSourceShouldCache: false]
            guard let src = CGImageSourceCreateWithData(data as CFData, opts as CFDictionary) else {
                return UIImage(data: data)
            }
            let thumbOpts: [CFString: Any] = [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceShouldCacheImmediately: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: max(64, Int(maxPixelSize)),
            ]
            guard let cg = CGImageSourceCreateThumbnailAtIndex(src, 0, thumbOpts as CFDictionary) else {
                return UIImage(data: data)
            }
            return UIImage(cgImage: cg)
        }.value

        if let decoded {
            shared.store(decoded, forKey: key)
        }
        return decoded
    }
}

/// Fast, cached, memory-bounded image view replacing uncached SwiftUI `AsyncImage` across tvOS cards & artwork.
struct TVCachedAsyncImage<Content: View, Placeholder: View>: View {
    let url: URL?
    var maxPixelSize: CGFloat = 520
    @ViewBuilder let content: (Image) -> Content
    @ViewBuilder let placeholder: () -> Placeholder

    @State private var loadedImage: UIImage?

    private var cacheKey: String? {
        guard let url else { return nil }
        return "\(url.absoluteString)|\(Int(maxPixelSize))"
    }

    var body: some View {
        let immediate = loadedImage ?? cacheKey.flatMap { TVImageCache.shared.image(forKey: $0) }
        Group {
            if let img = immediate {
                content(Image(uiImage: img))
            } else {
                placeholder()
            }
        }
        .task(id: cacheKey) {
            guard let url, let key = cacheKey else {
                loadedImage = nil
                return
            }
            if let hit = TVImageCache.shared.image(forKey: key) {
                loadedImage = hit
                return
            }
            loadedImage = nil
            let fetched = await TVImageCache.loadDownsampled(url: url, maxPixelSize: maxPixelSize)
            if !Task.isCancelled {
                loadedImage = fetched
            }
        }
    }
}

struct TVQRCodeView: View {
    let payload: String
    var size: CGFloat = 240

    @State private var qrImage: UIImage?
    private static let ciContext = CIContext()

    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(TVTheme.focusWhite)
                .frame(width: size, height: size)
            if let img = qrImage {
                Image(uiImage: img)
                    .interpolation(.none)
                    .resizable()
                    .scaledToFit()
                    .frame(width: size - 24, height: size - 24)
            } else {
                ProgressView()
                    .tint(.black)
            }
        }
        .task(id: payload) {
            guard !payload.isEmpty else {
                qrImage = nil
                return
            }
            qrImage = Self.renderQR(payload)
        }
    }

    private static func renderQR(_ text: String) -> UIImage? {
        guard !text.isEmpty, let data = text.data(using: .utf8) else { return nil }
        let filter = CIFilter.qrCodeGenerator()
        filter.message = data
        filter.correctionLevel = "M"
        guard let output = filter.outputImage else { return nil }
        let scaled = output.transformed(by: CGAffineTransform(scaleX: 10, y: 10))
        guard let cg = Self.ciContext.createCGImage(scaled, from: scaled.extent) else { return nil }
        return UIImage(cgImage: cg)
    }
}

/// Clean focusable tvOS card button style — removes Apple's parallax/gloss wobble
/// so Quiet Graphite focus rings stay flat, razor-crisp, and instant.
struct TVQuietCardButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? 0.97 : 1.0)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

/// Quiet Graphite rectangular button (`8pt` radius) — near-black pill at rest,
/// solid `#EDEFF3` white with dark text when focused or primary.
struct TVQuietActionButtonStyle: ButtonStyle {
    var prominent: Bool = false
    var active: Bool = false
    var destructive: Bool = false

    func makeBody(configuration: Configuration) -> some View {
        QuietActionBody(
            configuration: configuration,
            prominent: prominent,
            active: active,
            destructive: destructive
        )
    }

    private struct QuietActionBody: View {
        let configuration: Configuration
        let prominent: Bool
        let active: Bool
        let destructive: Bool
        @Environment(\.isFocused) private var isFocused

        private var fill: Color {
            if isFocused { return TVTheme.focusWhite }
            if prominent { return TVTheme.focusWhite.opacity(0.92) }
            if active { return TVTheme.raise.opacity(1.0) }
            return TVTheme.raise.opacity(0.75)
        }

        private var foreground: Color {
            if isFocused || prominent { return TVTheme.focusDark }
            if destructive { return Color(red: 244 / 255, green: 120 / 255, blue: 132 / 255) }
            return TVTheme.text
        }

        private var stroke: Color {
            if isFocused { return TVTheme.focusWhite }
            if active { return TVTheme.text.opacity(0.35) }
            return TVTheme.line
        }

        var body: some View {
            configuration.label
                .font(.system(size: 22, weight: .semibold))
                .foregroundStyle(foreground)
                .padding(.horizontal, 26)
                .padding(.vertical, 14)
                .background(fill, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .stroke(stroke, lineWidth: isFocused ? 2 : 1)
                )
                .scaleEffect(configuration.isPressed ? 0.96 : (isFocused ? 1.03 : 1.0))
                .animation(.easeOut(duration: 0.14), value: isFocused)
        }
    }
}

/// Quiet Graphite square icon button (`52x52`, `8pt` radius) for `<` Back, Watchlist, Watched.
struct TVQuietIconButtonStyle: ButtonStyle {
    var active: Bool = false
    var size: CGFloat = 54

    func makeBody(configuration: Configuration) -> some View {
        QuietIconBody(configuration: configuration, active: active, size: size)
    }

    private struct QuietIconBody: View {
        let configuration: Configuration
        let active: Bool
        let size: CGFloat
        @Environment(\.isFocused) private var isFocused

        var body: some View {
            configuration.label
                .font(.system(size: 22, weight: .semibold))
                .foregroundStyle(isFocused ? TVTheme.focusDark : (active ? TVTheme.focusWhite : TVTheme.text))
                .frame(width: size, height: size)
                .background(
                    isFocused ? TVTheme.focusWhite : (active ? TVTheme.magenta.opacity(0.28) : TVTheme.raise.opacity(0.88)),
                    in: RoundedRectangle(cornerRadius: 8, style: .continuous)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .stroke(isFocused ? TVTheme.focusWhite : (active ? TVTheme.magenta.opacity(0.65) : TVTheme.line), lineWidth: isFocused ? 2 : 1)
                )
                .scaleEffect(configuration.isPressed ? 0.95 : (isFocused ? 1.04 : 1.0))
                .animation(.easeOut(duration: 0.14), value: isFocused)
        }
    }
}

/// Invisible focus anchor style for full-screen player/screensaver wake targets.
/// Avoids tvOS `.plain` default white focus pill / Liquid Glass platter while keeping
/// Select and directional D-pad events focusable.
struct TVInvisibleFocusButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .focusEffectDisabled(true)
    }
}

/// Quiet Graphite sidebar/list row style — crisp white active/focused highlight matching
/// `screenshots/live-tv.webp` and `screenshots/settings.webp`.
struct TVQuietRowButtonStyle: ButtonStyle {
    var selected: Bool = false

    func makeBody(configuration: Configuration) -> some View {
        QuietRowBody(configuration: configuration, selected: selected)
    }

    private struct QuietRowBody: View {
        let configuration: Configuration
        let selected: Bool
        @Environment(\.isFocused) private var isFocused

        var body: some View {
            configuration.label
                .foregroundStyle(isFocused ? TVTheme.focusDark : (selected ? TVTheme.focusWhite : TVTheme.text.opacity(0.84)))
                .background(
                    isFocused
                        ? TVTheme.focusWhite
                        : (selected ? TVTheme.raise : Color.clear),
                    in: RoundedRectangle(cornerRadius: 8, style: .continuous)
                )
                .overlay(alignment: .leading) {
                    if selected && !isFocused {
                        RoundedRectangle(cornerRadius: 2)
                            .fill(TVTheme.focusWhite)
                            .frame(width: 3, height: 22)
                            .padding(.leading, 3)
                    }
                }
                .overlay(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .stroke(isFocused ? TVTheme.focusWhite : (selected ? TVTheme.line : Color.clear), lineWidth: isFocused ? 2 : 1)
                )
                .scaleEffect(configuration.isPressed ? 0.98 : 1.0)
                .animation(.easeOut(duration: 0.12), value: isFocused)
        }
    }
}

/// Quiet Graphite segmented pill option (used in Settings -> Display).
struct TVQuietSegmentButtonStyle: ButtonStyle {
    var selected: Bool

    func makeBody(configuration: Configuration) -> some View {
        QuietSegmentBody(configuration: configuration, selected: selected)
    }

    private struct QuietSegmentBody: View {
        let configuration: Configuration
        let selected: Bool
        @Environment(\.isFocused) private var isFocused

        var body: some View {
            configuration.label
                .font(.system(size: 20, weight: .semibold))
                .foregroundStyle(isFocused ? TVTheme.focusDark : (selected ? TVTheme.text : TVTheme.muted))
                .padding(.horizontal, 22)
                .padding(.vertical, 12)
                .background(
                    isFocused
                        ? TVTheme.focusWhite
                        : (selected ? TVTheme.raise : Color.clear),
                    in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                )
                .scaleEffect(configuration.isPressed ? 0.96 : 1.0)
                .animation(.easeOut(duration: 0.12), value: isFocused)
        }
    }
}

/// A LazyVGrid may prepare extra cells. Defer their requests until the poster
/// itself intersects the viewport, then drop the image view and cancel its task
/// as soon as it scrolls away. Revisits still use the shared bounded cache.
private struct TVGridPosterImage: View {
    let url: URL
    let maxPixelSize: CGFloat
    @State private var visible = false

    var body: some View {
        Color.clear
            .overlay {
                if visible {
                    TVCachedAsyncImage(url: url, maxPixelSize: maxPixelSize) { image in
                        image.resizable().scaledToFill()
                    } placeholder: {
                        Color.clear
                    }
                }
            }
            .onGeometryChange(for: Bool.self) { proxy in
                guard let viewport = proxy.bounds(of: .scrollView) else { return true }
                return viewport.intersects(CGRect(origin: .zero, size: proxy.size))
            } action: { visible = $0 }
    }
}

/// Quiet Graphite 2:3 poster card matching `screenshots/home.webp`:
/// - crisp `8pt` corners, top-left `★ X.X` rating pill
/// - crisp `3pt` white `#EDEFF3` focus ring (no parallax jump)
/// - title + year revealed ONLY beneath the focused card (fixed height slot prevents row bounce).
struct TVPosterCard: View {
    let title: String
    let subtitle: String?
    let imageURL: URL?
    let progress: Double?
    var posterWidth: CGFloat = 240
    var gridPixelSize: CGFloat? = nil
    var rating: Double? = nil
    var quietCaption: Bool = true
    var onFocus: (() -> Void)? = nil

    @Environment(\.isFocused) private var isFocused

    private var posterHeight: CGFloat { posterWidth * 1.5 }
    private var showCaption: Bool { !quietCaption || isFocused }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ZStack(alignment: .bottomLeading) {
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(TVTheme.raise)
                    .frame(width: posterWidth, height: posterHeight)

                if let imageURL {
                    Group {
                        if let gridPixelSize {
                            TVGridPosterImage(url: imageURL, maxPixelSize: gridPixelSize)
                        } else {
                            TVCachedAsyncImage(url: imageURL, maxPixelSize: posterHeight * 1.5) { img in
                                img.resizable().scaledToFill()
                            } placeholder: {
                                Color.clear
                            }
                        }
                    }
                    .frame(width: posterWidth, height: posterHeight)
                    .clipped()
                    .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                } else {
                    VStack(spacing: 8) {
                        Image(systemName: "film")
                            .font(.system(size: 38))
                            .foregroundStyle(.white.opacity(0.30))
                        Text(title)
                            .font(.caption)
                            .foregroundStyle(.white.opacity(0.70))
                            .multilineTextAlignment(.center)
                            .padding(.horizontal, 12)
                    }
                    .frame(width: posterWidth, height: posterHeight)
                }

                if let progress, progress > 0.01 {
                    GeometryReader { geo in
                        ZStack(alignment: .leading) {
                            Rectangle().fill(Color.black.opacity(0.62))
                            Rectangle()
                                .fill(TVTheme.magenta)
                                .frame(width: geo.size.width * min(1, max(0, progress)))
                        }
                    }
                    .frame(height: 5)
                    .clipShape(Capsule())
                    .padding(10)
                }
            }
            .overlay(alignment: .topLeading) {
                if let rating, rating > 0 {
                    HStack(spacing: 4) {
                        Image(systemName: "star.fill")
                            .font(.system(size: 11, weight: .bold))
                        Text(String(format: "%.1f", rating))
                            .font(.system(size: 14, weight: .bold).monospacedDigit())
                    }
                    .foregroundStyle(TVTheme.text)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(Color.black.opacity(0.72), in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                    .padding(10)
                }
            }
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .stroke(isFocused ? TVTheme.focusWhite : TVTheme.subtleLine, lineWidth: isFocused ? 3.5 : 1)
            )
            .frame(width: posterWidth, height: posterHeight)
            .scaleEffect(isFocused ? 1.035 : 1.0)
            .animation(.easeOut(duration: 0.14), value: isFocused)

            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.system(size: 19, weight: .semibold))
                    .foregroundStyle(TVTheme.text)
                    .lineLimit(1)
                    .frame(width: posterWidth, alignment: .leading)
                if let subtitle, !subtitle.isEmpty {
                    Text(subtitle)
                        .font(.system(size: 15, weight: .regular))
                        .foregroundStyle(TVTheme.muted)
                        .lineLimit(1)
                        .frame(width: posterWidth, alignment: .leading)
                }
            }
            .frame(height: 44, alignment: .topLeading)
            .opacity(showCaption ? 1 : 0)
            .animation(.easeOut(duration: 0.14), value: showCaption)
        }
        .onChange(of: isFocused) { _, focused in
            if focused { onFocus?() }
        }
    }
}

/// 16:9 Quiet Graphite landscape card for Continue Watching and TV Episodes.
struct TVLandscapeCard: View {
    let title: String
    let subtitle: String?
    let imageURL: URL?
    let progress: Double?
    var cardWidth: CGFloat = 360
    var onFocus: (() -> Void)? = nil

    @Environment(\.isFocused) private var isFocused

    private var cardHeight: CGFloat { cardWidth * 9 / 16 }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ZStack(alignment: .bottomLeading) {
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(TVTheme.raise)
                    .frame(width: cardWidth, height: cardHeight)

                if let imageURL {
                    TVCachedAsyncImage(url: imageURL, maxPixelSize: cardWidth * 1.5) { img in
                        img.resizable().scaledToFill()
                    } placeholder: {
                        Color.clear
                    }
                    .frame(width: cardWidth, height: cardHeight)
                    .clipped()
                    .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                } else {
                    Image(systemName: "play.rectangle.fill")
                        .font(.system(size: 38))
                        .foregroundStyle(.white.opacity(0.28))
                        .frame(width: cardWidth, height: cardHeight)
                }

                if let progress, progress > 0.01 {
                    GeometryReader { geo in
                        ZStack(alignment: .leading) {
                            Rectangle().fill(Color.black.opacity(0.65))
                            Rectangle()
                                .fill(TVTheme.magenta)
                                .frame(width: geo.size.width * min(1, max(0, progress)))
                        }
                    }
                    .frame(height: 5)
                    .clipShape(Capsule())
                    .padding(10)
                }
            }
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .stroke(isFocused ? TVTheme.focusWhite : TVTheme.subtleLine, lineWidth: isFocused ? 3.5 : 1)
            )
            .frame(width: cardWidth, height: cardHeight)
            .scaleEffect(isFocused ? 1.03 : 1.0)
            .animation(.easeOut(duration: 0.14), value: isFocused)

            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.system(size: 19, weight: .semibold))
                    .foregroundStyle(isFocused ? TVTheme.text : TVTheme.text.opacity(0.85))
                    .lineLimit(1)
                    .frame(width: cardWidth, alignment: .leading)
                if let subtitle, !subtitle.isEmpty {
                    Text(subtitle)
                        .font(.system(size: 15, weight: .regular))
                        .foregroundStyle(TVTheme.muted)
                        .lineLimit(1)
                        .frame(width: cardWidth, alignment: .leading)
                }
            }
            .frame(height: 44, alignment: .topLeading)
        }
        .onChange(of: isFocused) { _, focused in
            if focused { onFocus?() }
        }
    }
}
