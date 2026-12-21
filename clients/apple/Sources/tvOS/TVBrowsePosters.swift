import SwiftUI
import TriboonCore

enum TVBrowseLayout: String {
    case grid, rows
}

/// Preferences belong to this TV, irrespective of the active server or profile.
struct TVBrowsePreferences: DynamicProperty {
    @AppStorage("triboon.tv.watchlistLayout") var watchlist: TVBrowseLayout = .grid
    @AppStorage("triboon.tv.catalogLayout") var catalog: TVBrowseLayout = .grid
    @AppStorage("triboon.tv.browseBackdrop") var showBackdrop = false
}

struct TVBrowseSettings: View {
    private var browse = TVBrowsePreferences()

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("Browsing on this TV")
                .font(.system(size: 24, weight: .semibold))
                .foregroundStyle(TVTheme.text)
            layoutChoice("Watchlist", selection: browse.$watchlist)
            layoutChoice("Movies & TV Shows", selection: browse.$catalog)
            Text("Includes local libraries")
                .font(.system(size: 16))
                .foregroundStyle(TVTheme.muted)
            HStack {
                Text("Show backdrop")
                Spacer()
                HStack(spacing: 4) {
                    Button("Off") { browse.showBackdrop = false }
                        .buttonStyle(TVQuietSegmentButtonStyle(selected: !browse.showBackdrop))
                        .accessibilityAddTraits(browse.showBackdrop ? [] : .isSelected)
                    Button("On") { browse.showBackdrop = true }
                        .buttonStyle(TVQuietSegmentButtonStyle(selected: browse.showBackdrop))
                        .accessibilityAddTraits(browse.showBackdrop ? .isSelected : [])
                }
            }
            .focusSection()
        }
        .font(.system(size: 20, weight: .medium))
        .foregroundStyle(TVTheme.text)
    }

    private func layoutChoice(_ label: String, selection: Binding<TVBrowseLayout>) -> some View {
        HStack {
            Text(label)
            Spacer()
            HStack(spacing: 4) {
                Button("Rows") { selection.wrappedValue = .rows }
                    .buttonStyle(TVQuietSegmentButtonStyle(selected: selection.wrappedValue == .rows))
                    .accessibilityAddTraits(selection.wrappedValue == .rows ? .isSelected : [])
                Button("Full-screen grid") { selection.wrappedValue = .grid }
                    .buttonStyle(TVQuietSegmentButtonStyle(selected: selection.wrappedValue == .grid))
                    .accessibilityAddTraits(selection.wrappedValue == .grid ? .isSelected : [])
            }
        }
        .focusSection()
    }
}

/// tvOS often presents a 1920-point canvas even on a 4K output. Keep titles legible
/// by increasing poster density only slightly on sharper displays.
struct TVBrowseGrid {
    static let gap: CGFloat = 22
    static let inset: CGFloat = 14 // Leave room for the focused poster's outline.
    let columns: [GridItem]
    let posterWidth: CGFloat
    let sourceSize: String
    let maxPixelSize: CGFloat

    init(viewport: CGFloat, preferredWidth: CGFloat, scale: CGFloat) {
        let usable = max(1, viewport - Self.inset * 2)
        let density = min(2, max(1, scale))
        let target = preferredWidth * (1 - 0.14 * (density - 1))
        let count = max(1, Int(((usable + Self.gap) / (target + Self.gap)).rounded()))
        let width = floor((usable + Self.gap) / CGFloat(count) - Self.gap)
        posterWidth = width
        columns = Array(repeating: GridItem(.fixed(width), spacing: Self.gap), count: count)

        // Match the display and cover preference, including the focus enlargement.
        // Keep the same cache key across width changes as the navigation rail opens.
        let pixels = ceil(target * density * 1.035)
        sourceSize = pixels <= 342 ? "w342" : "w500"
        maxPixelSize = min(750, ceil(pixels * 1.5))
    }
}

/// Keep the source ID so a movie and a series with the same TMDB number stay distinct.
struct TVBrowsePosters<Entry: Identifiable>: View {
    @ObservedObject var appState: TVAppState
    let items: [Entry]
    let layout: TVBrowseLayout
    let showBackdrop: Bool
    let title: (Entry) -> TMDBTitle?
    var loadNextPage: (() -> Void)? = nil
    @State private var lastFocusedItemId: Entry.ID?
    @Environment(\.displayScale) private var displayScale
    @Namespace private var posterFocusScope

    private var selected: TMDBTitle? {
        let entry = lastFocusedItemId.flatMap { id in items.first { $0.id == id } }
        return (entry ?? items.first).flatMap(title)
    }

    var body: some View {
        let current = layout == .rows || showBackdrop ? selected : nil
        Group {
            if layout == .grid {
                GeometryReader { viewport in
                    let grid = TVBrowseGrid(viewport: viewport.size.width, preferredWidth: appState.posterWidth, scale: displayScale)
                    ScrollView(.vertical, showsIndicators: false) {
                        LazyVGrid(columns: grid.columns, spacing: 28) {
                            posters(grid: grid)
                        }
                        .padding(.horizontal, TVBrowseGrid.inset)
                        .padding(.top, 16)
                        .padding(.bottom, 70)
                    }
                    .clipped()
                }
            } else {
                VStack(alignment: .leading, spacing: 12) {
                    if let current {
                        preview(current)
                    }
                    ScrollView(.horizontal, showsIndicators: false) {
                        LazyHStack(spacing: 22) {
                            posters()
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 16)
                    }
                    .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background {
            if showBackdrop, let url = current?.backdropURL(size: "w780") {
                TVBrowseArtwork(url: url)
            }
        }
        .focusScope(posterFocusScope)
        .focusSection()
    }

    private func posters(grid: TVBrowseGrid? = nil) -> some View {
        let nearEnd = Set(items.suffix(grid?.columns.count ?? 6).map(\.id))
        return ForEach(items) { entry in
            if let item = title(entry) {
                NavigationLink {
                    TVDetailView(appState: appState, item: item)
                } label: {
                    TVPosterCard(
                        title: item.displayTitle,
                        subtitle: item.year.map(String.init),
                        imageURL: item.posterURL(size: grid?.sourceSize ?? "w500"),
                        progress: nil,
                        posterWidth: grid?.posterWidth ?? appState.posterWidth,
                        gridPixelSize: grid?.maxPixelSize,
                        rating: item.voteAverage,
                        quietCaption: true,
                        onFocus: { lastFocusedItemId = entry.id }
                    )
                }
                .buttonStyle(TVQuietCardButtonStyle())
                .prefersDefaultFocus(lastFocusedItemId == entry.id, in: posterFocusScope)
                .onAppear {
                    if nearEnd.contains(entry.id) { loadNextPage?() }
                }
            }
        }
    }

    private func preview(_ item: TMDBTitle) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(item.displayTitle)
                .font(.system(size: 46, weight: .bold))
                .lineLimit(1)
                .minimumScaleFactor(0.7)
            HStack(spacing: 16) {
                Text(item.isTV ? "TV show" : "Movie")
                if let year = item.year { Text(String(year)) }
                if let rating = item.voteAverage, rating > 0 {
                    Label(String(format: "%.1f", rating), systemImage: "star.fill")
                }
            }
            .font(.system(size: 21, weight: .semibold))
            if let overview = item.overview, !overview.isEmpty {
                Text(overview)
                    .font(.system(size: 22))
                    .lineLimit(3)
            }
        }
        .foregroundStyle(TVTheme.text)
        .padding(.leading, 14)
        .frame(maxWidth: 980, maxHeight: .infinity, alignment: .leading)
    }
}

struct TVBrowseArtwork: View {
    let url: URL
    @State private var settledURL: URL?

    var body: some View {
        GeometryReader { geo in
            if let settledURL {
                TVCachedAsyncImage(url: settledURL, maxPixelSize: 780) { image in
                    image.resizable().scaledToFill()
                } placeholder: {
                    Color.clear
                }
                .id(settledURL)
                .frame(width: geo.size.width, height: geo.size.height)
                .clipped()
                .opacity(0.52)
                .overlay(LinearGradient(stops: [
                    .init(color: TVTheme.ink, location: 0),
                    .init(color: .clear, location: 0.76),
                    .init(color: TVTheme.ink, location: 1)
                ], startPoint: .leading, endPoint: .trailing))
                .overlay(LinearGradient(stops: [
                    .init(color: TVTheme.ink, location: 0),
                    .init(color: .clear, location: 0.14),
                    .init(color: TVTheme.ink, location: 1)
                ], startPoint: .top, endPoint: .bottom))
            }
        }
        .task(id: url) {
            try? await Task.sleep(nanoseconds: 160_000_000)
            guard !Task.isCancelled else { return }
            settledURL = url
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}
