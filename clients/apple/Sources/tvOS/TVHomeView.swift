import SwiftUI
import TriboonCore

private enum TVNavTab: Hashable {
    case search
    case home
    case watchlist
    case discover
    case calendar
    case movies
    case shows
    case kids
    case live
    case music
    case audiobooks
    case library(String)
    case settings

    static func fromMenuKey(_ key: String) -> TVNavTab? {
        switch key {
        case "search": return .search
        case "home": return .home
        case "watchlist": return .watchlist
        case "discover": return .discover
        case "calendar": return .calendar
        case "movies": return .movies
        case "tv": return .shows
        case "kids": return .kids
        case "livetv": return .live
        case "music": return .music
        case "audiobooks": return .audiobooks
        default:
            if key.hasPrefix("lib:") {
                return .library(String(key.dropFirst(4)))
            }
            return nil
        }
    }

    var menuKey: String {
        switch self {
        case .search: return "search"
        case .home: return "home"
        case .watchlist: return "watchlist"
        case .discover: return "discover"
        case .calendar: return "calendar"
        case .movies: return "movies"
        case .shows: return "tv"
        case .kids: return "kids"
        case .live: return "livetv"
        case .music: return "music"
        case .audiobooks: return "audiobooks"
        case .library(let id): return "lib:\(id)"
        case .settings: return "settings"
        }
    }

    func label(libraries: [LocalLibrary]) -> String {
        switch self {
        case .search: return "Search"
        case .home: return "Home"
        case .watchlist: return "Watchlist"
        case .discover: return "Discover"
        case .calendar: return "Calendar"
        case .movies: return "Movies"
        case .shows: return "Shows"
        case .kids: return "Kids"
        case .live: return "Live TV"
        case .music: return "Music"
        case .audiobooks: return "Audiobooks"
        case .library(let id):
            return libraries.first(where: { $0.id == id })?.name ?? "Library"
        case .settings: return "Settings"
        }
    }

    func icon(libraries: [LocalLibrary], filled: Bool = false) -> String {
        switch self {
        case .search: return "magnifyingglass"
        case .home: return filled ? "house.fill" : "house"
        case .watchlist: return filled ? "bookmark.fill" : "bookmark"
        case .discover: return filled ? "eye.fill" : "eye"
        case .calendar: return "calendar"
        case .movies: return filled ? "film.fill" : "film"
        case .shows: return filled ? "tv.fill" : "tv"
        case .kids: return filled ? "sparkles" : "sparkles"
        case .live: return "dot.radiowaves.left.and.right"
        case .music: return "music.note"
        case .audiobooks: return "headphones"
        case .library(let id):
            let kind = libraries.first(where: { $0.id == id })?.kind?.lowercased() ?? ""
            if kind == "movie" { return filled ? "film.stack.fill" : "film.stack" }
            if kind == "tv" || kind == "show" { return filled ? "play.tv.fill" : "play.tv" }
            return filled ? "folder.fill" : "folder"
        case .settings: return filled ? "gearshape.fill" : "gearshape"
        }
    }
}

struct TVHomeView: View {
    @ObservedObject var appState: TVAppState
    @State private var selectedTab: TVNavTab = .home
    @State private var watchlistSelection = WatchlistSelection()
    @State private var showScreensaver = false
    @State private var idleTimerTask: Task<Void, Never>?
    @FocusState private var focusedRailItem: TVNavTab?
    @FocusState private var profileRailFocused: Bool
    @Namespace private var shellFocusScope
    @Namespace private var railFocusScope
    @Environment(\.resetFocus) private var resetFocus

    private func resetScreensaverTimer() {
        idleTimerTask?.cancel()
        idleTimerTask = nil
        showScreensaver = false
        let mins = appState.screensaverMinutes
        guard mins > 0, appState.activePlayback == nil else { return }
        let ns = UInt64(mins) * 60 * 1_000_000_000
        idleTimerTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: ns)
            guard !Task.isCancelled, appState.activePlayback == nil, !appState.trendingMovies.isEmpty else { return }
            showScreensaver = true
        }
    }

    private var railExpanded: Bool {
        focusedRailItem != nil || profileRailFocused
    }

    private var primaryTabs: [TVNavTab] {
        appState.visibleMenuKeys.compactMap { TVNavTab.fromMenuKey($0) }
    }

    // Keep the tab switch and modifier chains separate so Swift can type-check
    // the shell without expanding every navigation stack in the same expression.
    private var activeTabContent: some View {
        Group {
            switch selectedTab {
            case .search:
                NavigationStack { TVSearchTab(appState: appState) }
            case .home:
                NavigationStack { TVHomeShelfTab(appState: appState, focusScope: shellFocusScope) }
            case .watchlist:
                NavigationStack { TVWatchlistTab(appState: appState, selection: $watchlistSelection) }
            case .discover:
                NavigationStack {
                    TVDiscoverTab(appState: appState)
                        .id("\(appState.activeProfileId)|\(appState.catalogLanguage.code)")
                }
            case .calendar:
                NavigationStack { TVCalendarTab(appState: appState) }
            case .movies:
                NavigationStack {
                    TVCatalogGridTab(
                        appState: appState,
                        title: "Movies",
                        mediaType: "movie",
                        initialItems: appState.trendingMovies + appState.popularMovies
                    )
                }
            case .shows:
                NavigationStack {
                    TVCatalogGridTab(
                        appState: appState,
                        title: "Shows",
                        mediaType: "tv",
                        initialItems: appState.trendingShows + appState.popularShows
                    )
                }
            case .kids:
                NavigationStack { TVKidsTab(appState: appState) }
            case .live:
                NavigationStack { TVLiveTab(appState: appState) }
            case .music:
                NavigationStack { TVMusicTab(appState: appState) }
            case .audiobooks:
                NavigationStack { TVAudiobooksTab(appState: appState) }
            case .library(let libId):
                if let lib = appState.libraries.first(where: { $0.id == libId }) {
                    NavigationStack { TVSingleLibraryTab(appState: appState, library: lib) }
                } else {
                    NavigationStack { TVHomeShelfTab(appState: appState, focusScope: shellFocusScope) }
                }
            case .settings:
                NavigationStack { TVSettingsTab(appState: appState) }
            }
        }
    }

    private var navigationShell: some View {
        HStack(spacing: 0) {
            leftRail
                .focusScope(railFocusScope)
                .focusSection()

            activeTabContent
                .id(selectedTab)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .focusSection()
                .prefersDefaultFocus(true, in: shellFocusScope)
        }
        .ignoresSafeArea(edges: .horizontal)
        .background(TVTheme.ink.ignoresSafeArea())
        .focusScope(shellFocusScope)
        .onChange(of: appState.visibleMenuKeys) { _, keys in
            if selectedTab != .settings && !keys.contains(selectedTab.menuKey) {
                selectedTab = .home
            }
            if let item = focusedRailItem, item != .settings && !keys.contains(item.menuKey) {
                focusedRailItem = selectedTab
            }
        }
        .overlay(alignment: .topTrailing) {
            TVTopClockView()
                .padding(.top, 22)
                .padding(.trailing, 42)
        }
    }

    private var interactiveShell: some View {
        navigationShell
            .onAppear {
                resetScreensaverTimer()
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) {
                    resetFocus(in: shellFocusScope)
                }
            }
            .onDisappear {
                idleTimerTask?.cancel()
                idleTimerTask = nil
            }
            .onChange(of: selectedTab) { _, _ in resetScreensaverTimer() }
            .onChange(of: appState.activeProfileId) { _, _ in watchlistSelection = WatchlistSelection() }
            .onChange(of: railExpanded) { wasExpanded, isExpanded in
                resetScreensaverTimer()
                if !wasExpanded && isExpanded {
                    // Focus just entered the left rail from a scrolled content page —
                    // land directly on the active tab instead of whichever icon matches the scroll Y offset.
                    profileRailFocused = false
                    focusedRailItem = selectedTab
                }
            }
            .onChange(of: focusedRailItem) { _, _ in resetScreensaverTimer() }
            .onChange(of: appState.screensaverMinutes) { _, _ in resetScreensaverTimer() }
            .onChange(of: appState.activePlayback != nil) { _, playing in
                if playing {
                    idleTimerTask?.cancel()
                    showScreensaver = false
                } else {
                    resetScreensaverTimer()
                }
            }
    }

    var body: some View {
        interactiveShell
            .fullScreenCover(item: $appState.deepLinkTitle) { linked in
                NavigationStack {
                    TVDetailView(appState: appState, item: linked)
                }
                .modifier(TVPlayerPresentation(appState: appState, onLinkedTitle: true))
            }
            .overlay {
                if showScreensaver {
                    TVScreensaverOverlay(
                        items: appState.trendingMovies + appState.trendingShows,
                        onWake: { resetScreensaverTimer() }
                    )
                    .ignoresSafeArea()
                    .transition(.opacity)
                }
            }
            .onChange(of: appState.trendingMovies.isEmpty) { wasEmpty, isEmpty in
                if wasEmpty && !isEmpty && selectedTab == .home {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) {
                        resetFocus(in: shellFocusScope)
                    }
                }
            }
            .onChange(of: appState.iptvHasAnyChannels) { _, hasAny in
                if !hasAny && appState.iptvChannels.isEmpty && selectedTab == .live {
                    selectedTab = .home
                }
            }
            .onChange(of: appState.libraries.map(\.id)) { _, ids in
                if case .library(let id) = selectedTab, !ids.contains(id) {
                    selectedTab = .home
                }
            }
    }

    private var leftRail: some View {
        let profileName = appState.activeProfile?.name ?? appState.user?.name ?? "Profile"
        let initials = String(profileName.prefix(1)).uppercased()

        return VStack(alignment: .leading, spacing: 6) {
            // Top profile avatar button — clears proof and opens Profile Switcher safely
            Button {
                appState.openProfilePicker()
            } label: {
                HStack(spacing: 14) {
                    ZStack {
                        Circle()
                            .fill(profileRailFocused ? TVTheme.focusDark : TVTheme.raise)
                            .frame(width: 38, height: 38)
                        Text(initials)
                            .font(.system(size: 17, weight: .bold))
                            .foregroundStyle(profileRailFocused ? TVTheme.focusWhite : TVTheme.text)
                    }
                    if railExpanded {
                        VStack(alignment: .leading, spacing: 1) {
                            Text(profileName)
                                .font(.system(size: 19, weight: .semibold))
                                .lineLimit(1)
                            Text("Switch profile")
                                .font(.system(size: 13))
                                .opacity(0.72)
                        }
                        Spacer(minLength: 0)
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .buttonStyle(TVQuietRowButtonStyle(selected: false))
            .focused($profileRailFocused)
            .padding(.bottom, 8)

            ScrollView(.vertical, showsIndicators: false) {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(primaryTabs, id: \.self) { tab in
                        railItemButton(tab)
                    }
                }
            }

            Spacer(minLength: 8)

            railItemButton(.settings)
        }
        .padding(.vertical, 24)
        .padding(.leading, 18)
        .padding(.trailing, 10)
        .frame(width: railExpanded ? 290 : 92, alignment: .leading)
        .frame(maxHeight: .infinity)
        .background(
            (railExpanded ? TVTheme.ink.opacity(0.98) : TVTheme.ink.opacity(0.92))
                .ignoresSafeArea()
        )
        .overlay(alignment: .trailing) {
            Rectangle()
                .fill(TVTheme.subtleLine)
                .frame(width: 1)
                .ignoresSafeArea()
        }
    }

    private func railItemButton(_ tab: TVNavTab) -> some View {
        let isSelected = selectedTab == tab
        let isItemFocused = focusedRailItem == tab
        let label = tab.label(libraries: appState.libraries)
        let iconName = tab.icon(libraries: appState.libraries, filled: isSelected || isItemFocused)

        return Button {
            selectedTab = tab
            focusedRailItem = nil
            profileRailFocused = false
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) {
                resetFocus(in: shellFocusScope)
            }
        } label: {
            HStack(spacing: 14) {
                Image(systemName: iconName)
                    .font(.system(size: 21, weight: isSelected ? .semibold : .regular))
                    .foregroundStyle(isItemFocused ? TVTheme.focusDark : (isSelected ? TVTheme.focusWhite : TVTheme.muted))
                    .frame(width: 36, height: 30)
                if railExpanded {
                    Text(label)
                        .font(.system(size: 19, weight: isSelected ? .semibold : .medium))
                        .foregroundStyle(isItemFocused ? TVTheme.focusDark : (isSelected ? TVTheme.focusWhite : TVTheme.text.opacity(0.84)))
                        .lineLimit(1)
                    Spacer(minLength: 0)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                isItemFocused
                    ? TVTheme.focusWhite
                    : (isSelected && railExpanded ? TVTheme.raise : Color.clear),
                in: RoundedRectangle(cornerRadius: 8, style: .continuous)
            )
        }
        .buttonStyle(TVQuietCardButtonStyle())
        .overlay(alignment: .leading) {
            if isSelected && !isItemFocused {
                RoundedRectangle(cornerRadius: 2)
                    .fill(TVTheme.focusWhite)
                    .frame(width: 3, height: 22)
                    .padding(.leading, 2)
            }
        }
        .focused($focusedRailItem, equals: tab)
        .prefersDefaultFocus(isSelected, in: railFocusScope)
        .accessibilityLabel(label)
    }
}

// MARK: - Home Shelf Tab

private struct TVHomeShelfTab: View {
    @ObservedObject var appState: TVAppState
    let focusScope: Namespace.ID
    @State private var localShelves: [(lib: LocalLibrary, items: [LocalItem])] = []
    @State private var isLoadingLocalShelves = false
    @State private var ambientBackdropURL: URL?
    @State private var ambientTask: Task<Void, Never>?
    @State private var lastFocusedCardKey: String?

    private func scheduleAmbientBackdrop(_ url: URL?) {
        guard let url, url != ambientBackdropURL else { return }
        ambientTask?.cancel()
        ambientTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 160_000_000)
            guard !Task.isCancelled else { return }
            ambientBackdropURL = url
        }
    }

    var body: some View {
        let language = appState.serverTmdbEnabled ? appState.catalogLanguage : CatalogLanguage(nil)
        let movies = language.matching(appState.trendingMovies)
        let shows = language.matching(appState.trendingShows)
        let recommendations = language.matching(appState.becauseYouWatchedItems)
        let kids = appState.isKidsVisible ? language.matching(appState.kidsHomeItems) : []
        let newMovies = language.matching(appState.nowPlayingMovies)
        let airing = language.matching(appState.onTheAirShows)
        let popularMovies = language.isAll ? appState.popularMovies : appState.languageMovies ?? []
        let popularShows = language.isAll ? appState.popularShows : appState.languageShows ?? []
        let hasCatalogRows = !appState.continueWatching.isEmpty || !appState.favoriteIPTVChannels.isEmpty
            || !appState.recentlyAddedItems.isEmpty
            || [movies, shows, recommendations, kids, newMovies, airing, popularMovies, popularShows].contains { !$0.isEmpty }
        ZStack(alignment: .topTrailing) {
            TVTheme.ink.ignoresSafeArea()

            if let glowURL = ambientBackdropURL ?? (movies.first ?? popularMovies.first)?.backdropURL(size: "w780") {
                GeometryReader { geo in
                    TVCachedAsyncImage(url: glowURL, maxPixelSize: 640) { img in
                        img.resizable()
                            .scaledToFill()
                            .frame(width: geo.size.width, height: geo.size.height * 0.62, alignment: .topTrailing)
                            .clipped()
                            .blur(radius: 28)
                            .opacity(0.30)
                            .overlay(
                                LinearGradient(
                                    stops: [
                                        .init(color: TVTheme.ink, location: 0.0),
                                        .init(color: TVTheme.ink.opacity(0.92), location: 0.34),
                                        .init(color: TVTheme.ink.opacity(0.35), location: 0.68),
                                        .init(color: .clear, location: 1.0),
                                    ],
                                    startPoint: .leading,
                                    endPoint: .trailing
                                )
                            )
                            .overlay(
                                LinearGradient(
                                    stops: [
                                        .init(color: .clear, location: 0.0),
                                        .init(color: TVTheme.ink.opacity(0.6), location: 0.62),
                                        .init(color: TVTheme.ink, location: 1.0),
                                    ],
                                    startPoint: .top,
                                    endPoint: .bottom
                                )
                            )
                            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topTrailing)
                    } placeholder: {
                        Color.clear
                    }
                }
                .ignoresSafeArea()
                .allowsHitTesting(false)
                .animation(.easeInOut(duration: 0.35), value: glowURL)
            }

            ScrollView(.vertical, showsIndicators: false) {
                VStack(alignment: .leading, spacing: 32) {
                    if !appState.continueWatching.isEmpty {
                        VStack(alignment: .leading, spacing: 12) {
                            Text("Continue Watching")
                                .font(.system(size: 24, weight: .semibold))
                                .foregroundStyle(TVTheme.text)
                                .padding(.leading, 44)
                            ScrollView(.horizontal, showsIndicators: false) {
                                LazyHStack(spacing: 22) {
                                    ForEach(Array(appState.continueWatching.enumerated()), id: \.element.id) { idx, row in
                                        let cardKey = "cw:\(row.id)"
                                        Button {
                                            Task { await resumeWatchRow(row) }
                                        } label: {
                                            TVLandscapeCard(
                                                title: row.meta?.title ?? row.key,
                                                subtitle: rowSubtitle(row),
                                                imageURL: rowBackdropOrPosterURL(row),
                                                progress: row.progress,
                                                cardWidth: appState.landscapeCardWidth,
                                                onFocus: {
                                                    lastFocusedCardKey = cardKey
                                                    scheduleAmbientBackdrop(rowBackdropOrPosterURL(row, backdropSize: "w780"))
                                                }
                                            )
                                        }
                                        .buttonStyle(TVQuietCardButtonStyle())
                                        .prefersDefaultFocus(lastFocusedCardKey == cardKey || (lastFocusedCardKey == nil && idx == 0), in: focusScope)
                                    }
                                }
                                .padding(.vertical, 14)
                                .padding(.horizontal, 44)
                            }
                            .scrollClipDisabled()
                        }
                    }

                    if !movies.isEmpty {
                        catalogRow(title: "Trending today", items: movies, preferFirstFocus: appState.continueWatching.isEmpty)
                    }
                    if let seedTitle = appState.becauseYouWatchedTitle, !recommendations.isEmpty {
                        catalogRow(title: "Because you watched \(seedTitle)", items: recommendations)
                    }
                    if !appState.favoriteIPTVChannels.isEmpty {
                        liveFavoritesHomeRow
                    }
                    if let libId = appState.recentlyAddedLibId,
                       let lib = appState.libraries.first(where: { $0.id == libId }),
                       !appState.recentlyAddedItems.isEmpty {
                        localLibraryRow(lib: lib, items: appState.recentlyAddedItems, titleOverride: "Recently Added · \(lib.name)")
                    }
                    if !kids.isEmpty {
                        catalogRow(title: "Kids", items: kids)
                    }
                    if !shows.isEmpty {
                        catalogRow(title: "Trending Shows", items: shows)
                    }
                    if !newMovies.isEmpty {
                        catalogRow(title: "New Movies", items: newMovies)
                    }
                    if !airing.isEmpty {
                        catalogRow(title: "Airing This Week", items: airing)
                    }
                    if !popularMovies.isEmpty {
                        catalogRow(title: "Popular Movies", items: popularMovies)
                    }
                    if !popularShows.isEmpty {
                        catalogRow(title: "Popular Shows", items: popularShows)
                    }

                    if appState.trendingMovies.isEmpty && appState.trendingShows.isEmpty {
                        ForEach(localShelves, id: \.lib.id) { shelf in
                            if !shelf.items.isEmpty {
                                localLibraryRow(lib: shelf.lib, items: shelf.items)
                            }
                        }
                    }

                    if !hasCatalogRows && localShelves.allSatisfy({ $0.items.isEmpty }) {
                        if appState.isLoadingHome || isLoadingLocalShelves || (!language.isAll && appState.languageMovies == nil) {
                            VStack(spacing: 20) {
                                ProgressView()
                                Text("Loading Triboon...")
                                    .font(.callout)
                                    .foregroundStyle(TVTheme.muted)
                            }
                            .frame(maxWidth: .infinity)
                            .padding(.top, 160)
                        } else {
                            VStack(spacing: 22) {
                                Image(systemName: "film.stack")
                                    .font(.system(size: 56))
                                    .foregroundStyle(TVTheme.magenta)
                                Text(language.isAll ? "Nothing on Home yet" : "No titles found in \(language.label)")
                                    .font(.title2.bold())
                                    .foregroundStyle(TVTheme.text)
                                Text(language.isAll
                                     ? "Add a free TMDB key or scan a local media library in Triboon Settings on your server to populate Home."
                                     : "Choose All languages in Settings → Display to see recommendations in other languages.")
                                    .font(.callout)
                                    .foregroundStyle(TVTheme.muted)
                                    .multilineTextAlignment(.center)
                                    .frame(maxWidth: 760)
                                Button(language.isAll ? "Refresh" : "Show all languages") {
                                    if language.isAll {
                                        Task {
                                            await appState.refreshHome()
                                            await loadFallbackLocalShelves()
                                        }
                                    } else {
                                        appState.setCatalogLanguage(CatalogLanguage(nil))
                                    }
                                }
                                .buttonStyle(TVQuietActionButtonStyle(prominent: true))
                            }
                            .padding(48)
                            .frame(maxWidth: 880)
                            .background(TVTheme.surface, in: RoundedRectangle(cornerRadius: 12))
                            .overlay(RoundedRectangle(cornerRadius: 12).stroke(TVTheme.line, lineWidth: 1))
                            .frame(maxWidth: .infinity)
                            .padding(.top, 90)
                        }
                    }
                }
                .padding(.top, 42)
                .padding(.bottom, 70)
            }
        }
        .toolbar(.hidden, for: .navigationBar)
        .onChange(of: appState.catalogLanguage) { _, _ in
            ambientTask?.cancel()
            ambientBackdropURL = nil
            lastFocusedCardKey = nil
        }
        .task(id: "\(appState.libraries.map(\.id).joined(separator: ","))|\(appState.trendingMovies.isEmpty)|\(appState.trendingShows.isEmpty)") {
            await loadFallbackLocalShelves()
        }
        .onDisappear {
            ambientTask?.cancel()
            ambientTask = nil
        }
    }

    private var liveFavoritesHomeRow: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Live TV Favorites")
                .font(.system(size: 24, weight: .semibold))
                .foregroundStyle(TVTheme.text)
                .padding(.leading, 44)
            ScrollView(.horizontal, showsIndicators: false) {
                LazyHStack(spacing: 18) {
                    ForEach(appState.favoriteIPTVChannels.prefix(16)) { ch in
                        Button {
                            Task { await appState.playIPTVChannel(ch, zapScopeCategory: "__favorites__") }
                        } label: {
                            HStack(spacing: 12) {
                                if let logo = ch.logoURL(baseOrigin: appState.serverOrigin) {
                                    TVCachedAsyncImage(url: logo, maxPixelSize: 96) { img in
                                        img.resizable().scaledToFit()
                                    } placeholder: {
                                        Image(systemName: "tv").foregroundStyle(TVTheme.muted)
                                    }
                                    .frame(width: 44, height: 34)
                                } else {
                                    Image(systemName: "dot.radiowaves.left.and.right").foregroundStyle(TVTheme.magenta)
                                }
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(ch.name).font(.system(size: 18, weight: .semibold)).lineLimit(1)
                                    Text(ch.group ?? "Live TV").font(.system(size: 14)).opacity(0.7).lineLimit(1)
                                }
                            }
                            .padding(.horizontal, 18)
                            .padding(.vertical, 14)
                            .frame(minWidth: 230, alignment: .leading)
                        }
                        .buttonStyle(TVQuietRowButtonStyle(selected: false))
                    }
                }
                .padding(.vertical, 10)
                .padding(.horizontal, 44)
            }
            .scrollClipDisabled()
        }
    }

    private func localLibraryRow(lib: LocalLibrary, items: [LocalItem], titleOverride: String? = nil) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(titleOverride ?? lib.name)
                .font(.system(size: 24, weight: .semibold))
                .foregroundStyle(TVTheme.text)
                .padding(.leading, 44)
            ScrollView(.horizontal, showsIndicators: false) {
                LazyHStack(spacing: 22) {
                    ForEach(items) { item in
                        NavigationLink {
                            TVDetailView(appState: appState, localLibId: lib.id, localItem: item)
                        } label: {
                            TVPosterCard(
                                title: item.title,
                                subtitle: item.year.map(String.init),
                                imageURL: localItemArtURL(item),
                                progress: nil,
                                posterWidth: appState.posterWidth,
                                quietCaption: true
                            )
                        }
                        .buttonStyle(TVQuietCardButtonStyle())
                    }
                }
                .padding(.vertical, 14)
                .padding(.horizontal, 44)
            }
            .scrollClipDisabled()
        }
    }

    private func loadFallbackLocalShelves() async {
        guard appState.trendingMovies.isEmpty, appState.trendingShows.isEmpty, !appState.libraries.isEmpty, let api = appState.api else {
            localShelves = []
            return
        }
        isLoadingLocalShelves = true
        defer { isLoadingLocalShelves = false }
        var loaded: [(lib: LocalLibrary, items: [LocalItem])] = []
        for lib in appState.libraries.prefix(3) {
            guard !Task.isCancelled else { return }
            if let resp = try? await api.fetchLibraryItems(libId: lib.id, offset: 0, limit: 20), !resp.items.isEmpty {
                loaded.append((lib: lib, items: resp.items))
            }
        }
        guard !Task.isCancelled else { return }
        localShelves = loaded
    }

    private func localItemArtURL(_ item: LocalItem) -> URL? {
        guard let origin = appState.serverOrigin else { return nil }
        if let art = item.artUrl, let u = TriboonServerURL.sanitizeMediaURL(art, baseOrigin: origin, requireSameOrigin: true) { return u }
        if let thumb = item.thumbUrl, let u = TriboonServerURL.sanitizeMediaURL(thumb, baseOrigin: origin, requireSameOrigin: true) { return u }
        if let p = item.poster, p.hasPrefix("/") { return URL(string: "https://image.tmdb.org/t/p/w500\(p)") }
        return nil
    }

    private func catalogRow(title: String, items: [TMDBTitle], preferFirstFocus: Bool = false) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(title)
                .font(.system(size: 24, weight: .semibold))
                .foregroundStyle(TVTheme.text)
                .padding(.leading, 44)
            ScrollView(.horizontal, showsIndicators: false) {
                LazyHStack(spacing: 22) {
                    ForEach(Array(items.enumerated()), id: \.element.id) { idx, item in
                        let cardKey = "\(title):\(item.id)"
                        NavigationLink {
                            TVDetailView(appState: appState, item: item)
                        } label: {
                            TVPosterCard(
                                title: item.displayTitle,
                                subtitle: item.year.map(String.init),
                                imageURL: item.posterURL(),
                                progress: nil,
                                posterWidth: appState.posterWidth,
                                rating: item.voteAverage,
                                quietCaption: true,
                                onFocus: {
                                    lastFocusedCardKey = cardKey
                                    scheduleAmbientBackdrop(item.backdropURL(size: "w780"))
                                }
                            )
                        }
                        .buttonStyle(TVQuietCardButtonStyle())
                        .prefersDefaultFocus(lastFocusedCardKey == cardKey || (lastFocusedCardKey == nil && preferFirstFocus && idx == 0), in: focusScope)
                    }
                }
                .padding(.vertical, 14)
                .padding(.horizontal, 44)
            }
            .scrollClipDisabled()
        }
    }

    private func rowSubtitle(_ row: WatchRow) -> String {
        if let s = row.meta?.season, let e = row.meta?.episode {
            return "S\(s)E\(e) · \(Int(row.position / 60))m"
        }
        return "\(Int(row.position / 60))m watched"
    }

    private func rowBackdropOrPosterURL(_ row: WatchRow, backdropSize: String = "w500") -> URL? {
        if let b = row.meta?.backdrop, !b.isEmpty {
            if b.hasPrefix("/api/"), let origin = appState.serverOrigin {
                return TriboonServerURL.sanitizeMediaURL(b, baseOrigin: origin, requireSameOrigin: true)
            }
            if b.hasPrefix("/") {
                return URL(string: "https://image.tmdb.org/t/p/\(backdropSize)\(b)")
            }
            return TriboonServerURL.sanitizeMediaURL(b, baseOrigin: appState.serverOrigin ?? "https://example.invalid", requireSameOrigin: false)
        }
        return rowPosterURL(row)
    }

    private func rowPosterURL(_ row: WatchRow) -> URL? {
        guard let p = row.meta?.poster, !p.isEmpty else { return nil }
        if p.hasPrefix("/api/") {
            guard let origin = appState.serverOrigin else { return nil }
            return TriboonServerURL.sanitizeMediaURL(p, baseOrigin: origin, requireSameOrigin: true)
        }
        if p.hasPrefix("/") {
            return URL(string: "https://image.tmdb.org/t/p/w500\(p)")
        }
        return TriboonServerURL.sanitizeMediaURL(p, baseOrigin: appState.serverOrigin ?? "https://example.invalid", requireSameOrigin: false)
    }

    private func resumeWatchRow(_ row: WatchRow) async {
        if let meta = row.meta, let libId = meta.libId, let idx = meta.idx {
            let item = LocalItem(
                idx: idx,
                showIdx: nil,
                kind: meta.type == "tv" ? "episode" : "movie",
                title: meta.title ?? "Video",
                epTitle: meta.episodeTitle,
                year: meta.year,
                s: meta.season,
                e: meta.episode,
                runtime: row.duration / 60,
                overview: nil,
                poster: meta.poster,
                backdrop: meta.backdrop,
                artUrl: nil,
                thumbUrl: nil,
                tmdbId: meta.tmdbId,
                episodeCount: nil,
                watchKey: row.key
            )
            await appState.playLocalItem(libId: libId, item: item, resumeAt: row.position, startFraction: row.resumeFraction)
            return
        }
        if let meta = row.meta, let tmdbId = meta.tmdbId {
            let title = TMDBTitle(
                id: tmdbId,
                mediaType: meta.type == "tv" ? "tv" : "movie",
                title: meta.type == "tv" ? nil : meta.title,
                name: meta.type == "tv" ? meta.title : nil,
                overview: nil,
                posterPath: meta.poster,
                backdropPath: meta.backdrop,
                releaseDate: meta.year.map { "\($0)-01-01" },
                firstAirDate: meta.year.map { "\($0)-01-01" },
                voteAverage: nil,
                runtime: nil,
                numberOfSeasons: nil,
                seasons: nil
            )
            if meta.type == "tv", let s = meta.season, let e = meta.episode {
                let ep = TMDBEpisode(id: nil, episodeNumber: e, seasonNumber: s, name: meta.episodeTitle, overview: nil, stillPath: nil, runtime: nil, airDate: nil)
                await appState.playCatalogEpisode(show: title, season: s, episode: ep, resumeAt: row.position, startFraction: row.resumeFraction)
            } else {
                await appState.playCatalogMovie(title, resumeAt: row.position, startFraction: row.resumeFraction)
            }
        }
    }
}

// MARK: - Kids Tab (matches Android TV Kids section)

private struct TVKidsTab: View {
    @ObservedObject var appState: TVAppState

    var body: some View {
        ScrollView(.vertical, showsIndicators: false) {
            VStack(alignment: .leading, spacing: 32) {
                Text("Kids")
                    .font(.system(size: 36, weight: .bold))
                    .foregroundStyle(TVTheme.text)
                    .padding(.leading, 44)

                if !appState.kidsMovies.isEmpty {
                    kidsShelf("Kids & Family Movies", items: appState.kidsMovies)
                }
                if !appState.kidsShows.isEmpty {
                    kidsShelf("Kids Series", items: appState.kidsShows)
                }
                if appState.kidsMovies.isEmpty && appState.kidsShows.isEmpty {
                    Text("Loading Kids movies and series...")
                        .font(.callout)
                        .foregroundStyle(TVTheme.muted)
                        .padding(.leading, 44)
                        .padding(.top, 40)
                }
            }
            .padding(.top, 42)
            .padding(.bottom, 70)
        }
        .background(TVTheme.ink.ignoresSafeArea())
        .toolbar(.hidden, for: .navigationBar)
    }

    private func kidsShelf(_ title: String, items: [TMDBTitle]) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(title)
                .font(.system(size: 24, weight: .semibold))
                .foregroundStyle(TVTheme.text)
                .padding(.leading, 44)
            ScrollView(.horizontal, showsIndicators: false) {
                LazyHStack(spacing: 22) {
                    ForEach(items) { item in
                        NavigationLink {
                            TVDetailView(appState: appState, item: item)
                        } label: {
                            TVPosterCard(
                                title: item.displayTitle,
                                subtitle: item.year.map(String.init),
                                imageURL: item.posterURL(),
                                progress: nil,
                                posterWidth: appState.posterWidth,
                                rating: item.voteAverage,
                                quietCaption: true
                            )
                        }
                        .buttonStyle(TVQuietCardButtonStyle())
                    }
                }
                .padding(.vertical, 14)
                .padding(.horizontal, 44)
            }
            .scrollClipDisabled()
        }
    }
}

// MARK: - Discover Tab (matches Android TV Discover shelves)

private struct TVDiscoverTab: View {
    @ObservedObject var appState: TVAppState
    @State private var newMovies: [TMDBTitle] = []
    @State private var newSeries: [TMDBTitle] = []
    @State private var topMovies: [TMDBTitle] = []
    @State private var topSeries: [TMDBTitle] = []
    @State private var comingSoon: [TMDBTitle] = []
    @State private var isLoading = true

    var body: some View {
        ScrollView(.vertical, showsIndicators: false) {
            VStack(alignment: .leading, spacing: 32) {
                Text("Discover")
                    .font(.system(size: 36, weight: .bold))
                    .foregroundStyle(TVTheme.text)
                    .padding(.leading, 44)

                if isLoading && newMovies.isEmpty && topMovies.isEmpty {
                    HStack(spacing: 16) {
                        ProgressView()
                        Text("Loading Discover shelves...")
                            .foregroundStyle(TVTheme.muted)
                    }
                    .padding(.leading, 44)
                    .padding(.top, 80)
                } else {
                    if !newMovies.isEmpty { shelf("New movies", items: newMovies) }
                    if !newSeries.isEmpty { shelf("New series", items: newSeries) }
                    if !topMovies.isEmpty { shelf("Top rated movies", items: topMovies) }
                    if !topSeries.isEmpty { shelf("Top rated series", items: topSeries) }
                    if !comingSoon.isEmpty { shelf("Coming soon", items: comingSoon) }
                    if !appState.catalogLanguage.isAll {
                        if newMovies.isEmpty, topMovies.isEmpty, let items = appState.languageMovies, !items.isEmpty {
                            shelf("Popular movies", items: items)
                        }
                        if newSeries.isEmpty, topSeries.isEmpty, let items = appState.languageShows, !items.isEmpty {
                            shelf("Popular series", items: items)
                        }
                        if newMovies.isEmpty, newSeries.isEmpty, topMovies.isEmpty, topSeries.isEmpty, comingSoon.isEmpty,
                           appState.languageMovies?.isEmpty == true, appState.languageShows?.isEmpty == true {
                            VStack(alignment: .leading, spacing: 22) {
                                Text("No titles found in \(appState.catalogLanguage.label)")
                                    .foregroundStyle(TVTheme.muted)
                                Button("Show all languages") {
                                    appState.setCatalogLanguage(CatalogLanguage(nil))
                                }
                                .buttonStyle(TVQuietActionButtonStyle(prominent: true))
                            }
                            .padding(.leading, 44)
                        }
                    }
                }
            }
            .padding(.top, 42)
            .padding(.bottom, 70)
        }
        .background(TVTheme.ink.ignoresSafeArea())
        .toolbar(.hidden, for: .navigationBar)
        .task {
            await loadDiscover()
        }
    }

    private func shelf(_ title: String, items: [TMDBTitle]) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(title)
                .font(.system(size: 24, weight: .semibold))
                .foregroundStyle(TVTheme.text)
                .padding(.leading, 44)
            ScrollView(.horizontal, showsIndicators: false) {
                LazyHStack(spacing: 22) {
                    ForEach(items) { item in
                        NavigationLink {
                            TVDetailView(appState: appState, item: item)
                        } label: {
                            TVPosterCard(
                                title: item.displayTitle,
                                subtitle: item.year.map(String.init),
                                imageURL: item.posterURL(),
                                progress: nil,
                                posterWidth: appState.posterWidth,
                                rating: item.voteAverage,
                                quietCaption: true
                            )
                        }
                        .buttonStyle(TVQuietCardButtonStyle())
                    }
                }
                .padding(.vertical, 14)
                .padding(.horizontal, 44)
            }
            .scrollClipDisabled()
        }
    }

    private static let isoDayFormatter: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.dateFormat = "yyyy-MM-dd"
        return f
    }()

    private func loadDiscover() async {
        guard let api = appState.api else { isLoading = false; return }
        let language = appState.catalogLanguage
        let pid = appState.activeProfileId
        isLoading = true
        defer { isLoading = false }
        let df = Self.isoDayFormatter
        let now = Date()
        let today = df.string(from: now)
        let recentFrom = df.string(from: Calendar.current.date(byAdding: .day, value: -150, to: now) ?? now)
        let soonFrom = df.string(from: Calendar.current.date(byAdding: .day, value: 1, to: now) ?? now)
        let soonTo = df.string(from: Calendar.current.date(byAdding: .day, value: 365, to: now) ?? now)

        let suffix = language.discoverSuffix()
        let top = language.discoverSuffix(topRated: true)
        async let nm = try? api.fetchTMDB("discover/movie?sort_by=primary_release_date.desc&vote_count.gte=8&include_adult=false&primary_release_date.gte=\(recentFrom)&primary_release_date.lte=\(today)\(suffix)")
        async let nt = try? api.fetchTMDB("discover/tv?sort_by=first_air_date.desc&vote_count.gte=5&include_adult=false&first_air_date.gte=\(recentFrom)&first_air_date.lte=\(today)\(suffix)")
        async let tm = try? api.fetchTMDB("discover/movie?sort_by=vote_average.desc&vote_count.gte=600\(top)")
        async let tt = try? api.fetchTMDB("discover/tv?sort_by=vote_average.desc&vote_count.gte=250\(top)")
        async let sm = try? api.fetchTMDB("discover/movie?sort_by=popularity.desc&primary_release_date.gte=\(soonFrom)&primary_release_date.lte=\(soonTo)\(suffix)")

        let (movies, series, ratedMovies, ratedSeries, upcoming) = await (nm, nt, tm, tt, sm)
        guard !Task.isCancelled, pid == appState.activeProfileId, language == appState.catalogLanguage else { return }
        func cards(_ page: TMDBPage?, _ type: String) -> [TMDBTitle] {
            language.matching(page?.results ?? []).filter { $0.posterPath != nil }.map { $0.withMediaType(type) }
        }
        newMovies = cards(movies, "movie")
        newSeries = cards(series, "tv")
        topMovies = cards(ratedMovies, "movie")
        topSeries = cards(ratedSeries, "tv")
        comingSoon = cards(upcoming, "movie")
    }
}

// MARK: - Calendar Tab (7-Day Upcoming Episodes & Premieres + Coming Soon)

private struct TVCalendarEntry: Identifiable {
    let id: String
    let date: String
    let item: TMDBTitle
    let badge: String
    let subtitle: String
}

private struct TVCalendarTab: View {
    @ObservedObject var appState: TVAppState
    @State private var groupedDays: [(date: String, heading: String, entries: [TVCalendarEntry])] = []
    @State private var comingSoon: [TMDBTitle] = []
    @State private var isLoading = true

    var body: some View {
        ScrollView(.vertical, showsIndicators: false) {
            VStack(alignment: .leading, spacing: 30) {
                VStack(alignment: .leading, spacing: 6) {
                    Text("Calendar")
                        .font(.system(size: 36, weight: .bold))
                        .foregroundStyle(TVTheme.text)
                    Text("Upcoming episodes and premieres from your Watchlist and active shows over the next 7 days.")
                        .font(.callout)
                        .foregroundStyle(TVTheme.muted)
                }
                .padding(.horizontal, 44)

                if isLoading {
                    HStack(spacing: 16) {
                        ProgressView()
                        Text("Checking upcoming air dates...")
                            .foregroundStyle(TVTheme.muted)
                    }
                    .padding(.leading, 44)
                    .padding(.top, 40)
                } else {
                    if groupedDays.isEmpty {
                        VStack(alignment: .leading, spacing: 10) {
                            Text("Nothing airing in the next 7 days from your Watchlist.")
                                .font(.headline)
                                .foregroundStyle(TVTheme.text)
                            Text("Bookmark shows or movies you're following and their upcoming episodes and premieres will appear here by day.")
                                .font(.callout)
                                .foregroundStyle(TVTheme.muted)
                        }
                        .padding(28)
                        .frame(maxWidth: 820, alignment: .leading)
                        .background(TVTheme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(TVTheme.line, lineWidth: 1))
                        .padding(.horizontal, 44)
                    } else {
                        ForEach(groupedDays, id: \.date) { day in
                            VStack(alignment: .leading, spacing: 12) {
                                Text(day.heading.uppercased())
                                    .font(.system(size: 16, weight: .bold, design: .monospaced))
                                    .tracking(1.6)
                                    .foregroundStyle(TVTheme.focusWhite)
                                    .padding(.leading, 44)

                                ScrollView(.horizontal, showsIndicators: false) {
                                    LazyHStack(spacing: 22) {
                                        ForEach(day.entries) { entry in
                                            NavigationLink {
                                                TVDetailView(appState: appState, item: entry.item)
                                            } label: {
                                                TVPosterCard(
                                                    title: "\(entry.item.displayTitle) · \(entry.badge)",
                                                    subtitle: entry.subtitle,
                                                    imageURL: entry.item.posterURL(),
                                                    progress: nil,
                                                    posterWidth: appState.posterWidth,
                                                    rating: entry.item.voteAverage,
                                                    quietCaption: false
                                                )
                                            }
                                            .buttonStyle(TVQuietCardButtonStyle())
                                        }
                                    }
                                    .padding(.vertical, 14)
                                    .padding(.horizontal, 44)
                                }
                                .scrollClipDisabled()
                            }
                        }
                    }

                    if !comingSoon.isEmpty {
                        VStack(alignment: .leading, spacing: 12) {
                            Text("Coming Soon")
                                .font(.system(size: 24, weight: .semibold))
                                .foregroundStyle(TVTheme.text)
                                .padding(.leading, 44)
                            ScrollView(.horizontal, showsIndicators: false) {
                                LazyHStack(spacing: 22) {
                                    ForEach(comingSoon) { item in
                                        NavigationLink {
                                            TVDetailView(appState: appState, item: item)
                                        } label: {
                                            TVPosterCard(
                                                title: item.displayTitle,
                                                subtitle: item.releaseDate ?? item.firstAirDate,
                                                imageURL: item.posterURL(),
                                                progress: nil,
                                                posterWidth: appState.posterWidth,
                                                rating: item.voteAverage,
                                                quietCaption: true
                                            )
                                        }
                                        .buttonStyle(TVQuietCardButtonStyle())
                                    }
                                }
                                .padding(.vertical, 14)
                                .padding(.horizontal, 44)
                            }
                            .scrollClipDisabled()
                        }
                    }
                }
            }
            .padding(.top, 42)
            .padding(.bottom, 70)
        }
        .background(TVTheme.ink.ignoresSafeArea())
        .toolbar(.hidden, for: .navigationBar)
        .task {
            await loadCalendar()
        }
    }

    private static let isoDayFormatter: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.dateFormat = "yyyy-MM-dd"
        return f
    }()

    private static let headingFormatter: DateFormatter = {
        let f = DateFormatter()
        f.dateFormat = "EEEE, MMM d"
        return f
    }()

    private func loadCalendar() async {
        guard let api = appState.api else { isLoading = false; return }
        isLoading = true
        defer { isLoading = false }

        let df = Self.isoDayFormatter
        let now = Date()
        let today = df.string(from: now)
        let weekEnd = df.string(from: Calendar.current.date(byAdding: .day, value: 7, to: now) ?? now)
        let soonEnd = df.string(from: Calendar.current.date(byAdding: .day, value: 90, to: now) ?? now)

        // Collect unique tracked TMDB titles from Watchlist + Continue Watching.
        // Lightweight `_pf`-tagged `fetchTMDBSummary` enforces server maturity filtering automatically!
        var targets: [(mediaType: String, tmdbId: Int)] = []
        var seen = Set<String>()
        for row in appState.continueWatching {
            if let tid = row.meta?.tmdbId {
                let kind = row.meta?.type == "tv" ? "tv" : "movie"
                if seen.insert("\(kind):\(tid)").inserted { targets.append((kind, tid)) }
            }
        }
        for wl in appState.watchlist {
            if let t = wl.toTMDBTitle() {
                let kind = t.isTV ? "tv" : "movie"
                if seen.insert("\(kind):\(t.id)").inserted { targets.append((kind, t.id)) }
            }
        }

        // Run Coming Soon and bounded 6-wide summary lookups in parallel (~8x faster, ~30x smaller payload).
        async let soonTask = try? api.fetchTMDB("discover/movie?sort_by=popularity.desc&primary_release_date.gte=\(today)&primary_release_date.lte=\(soonEnd)")

        let cappedTargets = Array(targets.prefix(24))
        let entries: [TVCalendarEntry] = await withTaskGroup(of: TVCalendarEntry?.self) { group in
            var out: [TVCalendarEntry] = []
            var nextIdx = 0
            let maxConcurrent = 6
            func enqueue() {
                guard nextIdx < cappedTargets.count else { return }
                let target = cappedTargets[nextIdx]
                nextIdx += 1
                group.addTask {
                    guard !Task.isCancelled,
                          let d = try? await api.fetchTMDBSummary(mediaType: target.mediaType, tmdbId: target.tmdbId),
                          !Task.isCancelled else { return nil }
                    if target.mediaType == "tv", let ne = d.nextEpisodeToAir, let air = ne.airDate, air >= today && air <= weekEnd {
                        let s = ne.seasonNumber ?? 1
                        let badge = String(format: "S%02dE%02d", s, ne.episodeNumber)
                        return TVCalendarEntry(
                            id: "tv:\(d.id):\(badge)",
                            date: air,
                            item: d,
                            badge: badge,
                            subtitle: ne.name ?? "Season \(s)"
                        )
                    } else if target.mediaType == "movie", let rel = d.releaseDate, rel >= today && rel <= weekEnd {
                        return TVCalendarEntry(
                            id: "movie:\(d.id)",
                            date: rel,
                            item: d,
                            badge: "Premiere",
                            subtitle: rel
                        )
                    }
                    return nil
                }
            }
            for _ in 0..<min(maxConcurrent, cappedTargets.count) { enqueue() }
            while let entry = await group.next() {
                if Task.isCancelled { break }
                if let entry { out.append(entry) }
                enqueue()
            }
            return out
        }

        guard !Task.isCancelled else { return }
        let headingFmt = Self.headingFormatter
        let byDate = Dictionary(grouping: entries, by: \.date)
        groupedDays = byDate.keys.sorted().map { dateStr in
            let parsed = df.date(from: dateStr)
            let heading = parsed.map { headingFmt.string(from: $0) } ?? dateStr
            return (date: dateStr, heading: heading, entries: byDate[dateStr] ?? [])
        }

        if let soon = await soonTask, !Task.isCancelled {
            comingSoon = soon.results.filter { $0.posterPath != nil }
        }
    }
}

// MARK: - Watchlist Tab (Maturity-filtered for Kids/restricted profiles)

private struct TVWatchlistTab: View {
    @ObservedObject var appState: TVAppState
    @Binding var selection: WatchlistSelection

    // A profile change or a same-count replacement must invalidate the previous verification.
    private struct Input: Equatable {
        let profile: String
        let level: Int
        let rows: [WatchlistItem]
    }
    @State private var loaded: Input?
    @State private var allowed: [WatchlistItem] = []
    @State private var items: [WatchlistItem] = []

    var browse = TVBrowsePreferences()

    private func segments<Option: Hashable & RawRepresentable>(_ options: [Option], value: Binding<Option>) -> some View where Option.RawValue == String {
        HStack(spacing: 4) {
            ForEach(options, id: \.self) { option in
                Button(option.rawValue) { value.wrappedValue = option }
                    .buttonStyle(TVQuietSegmentButtonStyle(selected: value.wrappedValue == option))
                    .accessibilityAddTraits(value.wrappedValue == option ? .isSelected : [])
            }
        }
        .padding(4)
        .background(TVTheme.surface, in: RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).stroke(TVTheme.line, lineWidth: 1))
        .focusSection()
    }

    var body: some View {
        let input = Input(profile: appState.activeProfileId,
                          level: appState.isRestrictedProfile ? (appState.activeProfile?.effectiveLevel ?? -1) : 4,
                          rows: appState.watchlist)
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .firstTextBaseline, spacing: 18) {
                Text("Watchlist")
                    .font(.system(size: 36, weight: .bold))
                    .foregroundStyle(TVTheme.text)
                if loaded == input {
                    Text(items.count == 1 ? "1 title" : "\(items.count) titles")
                        .font(.system(size: 20))
                        .foregroundStyle(TVTheme.muted)
                }
            }
            HStack(spacing: 22) {
                segments(WatchlistSelection.Filter.allCases, value: $selection.filter)
                Spacer()
                segments(WatchlistSelection.Sort.allCases, value: $selection.sort)
            }
            Group {
                if loaded != input {
                    HStack(spacing: 16) {
                        ProgressView()
                        Text("Loading Watchlist...")
                            .foregroundStyle(TVTheme.muted)
                    }
                    .padding(.top, 40)
                } else if items.isEmpty {
                    VStack(spacing: 18) {
                        Image(systemName: "bookmark")
                            .font(.system(size: 48))
                            .foregroundStyle(TVTheme.muted)
                        Text(allowed.isEmpty ? "Your watchlist is empty" :
                             selection.filter == .shows ? "No TV shows in your watchlist" : "No movies in your watchlist")
                            .font(.title3.bold())
                            .foregroundStyle(TVTheme.text)
                        Text(allowed.isEmpty ? "Open any movie or show and press the bookmark icon to save it here." : "Choose All titles to see everything you saved.")
                            .font(.callout)
                            .foregroundStyle(TVTheme.muted)
                    }
                    .padding(48)
                    .frame(maxWidth: 760)
                    .background(TVTheme.surface, in: RoundedRectangle(cornerRadius: 12))
                    .overlay(RoundedRectangle(cornerRadius: 12).stroke(TVTheme.line, lineWidth: 1))
                    .frame(maxWidth: .infinity)
                    .padding(.top, 80)
                } else {
                    TVBrowsePosters(appState: appState, items: items, layout: browse.watchlist,
                                    showBackdrop: browse.showBackdrop, title: { $0.toTMDBTitle() })
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .id(selection)
        }
        .padding(.top, 36)
        .padding(.horizontal, 44)
        .background(TVTheme.ink.ignoresSafeArea())
        .toolbar(.hidden, for: .navigationBar)
        .onChange(of: selection) { _, choice in
            items = choice.apply(to: allowed)
        }
        .task(id: input) {
            guard loaded != input else { return }
            let candidates = input.rows.filter { $0.toTMDBTitle() != nil }
            let rows: [WatchlistItem]
            if input.level < 4 {
                rows = await verify(candidates)
            } else {
                rows = candidates
            }
            guard !Task.isCancelled else { return }
            allowed = rows
            items = selection.apply(to: rows)
            loaded = input
        }
    }

    private func verify(_ candidates: [WatchlistItem]) async -> [WatchlistItem] {
        guard let api = appState.api else { return [] }
        return await withTaskGroup(of: Int?.self) { group in
            var approved = IndexSet()
            var next = 0
            func enqueue() {
                guard next < candidates.count else { return }
                let index = next
                next += 1
                group.addTask {
                    guard !Task.isCancelled, let item = candidates[index].toTMDBTitle() else { return nil }
                    let kind = item.isTV ? "tv" : "movie"
                    let summary = try? await api.fetchTMDBSummary(mediaType: kind, tmdbId: item.id)
                    return summary == nil ? nil : index
                }
            }
            for _ in 0..<min(6, candidates.count) { enqueue() }
            for await index in group {
                if Task.isCancelled { break }
                if let index { approved.insert(index) }
                enqueue()
            }
            return approved.map { candidates[$0] }
        }
    }
}

// MARK: - Catalog Grid Tab (Movies / Shows with Genre Filter, Sort & Infinite Pagination)

private struct TVCatalogGridTab: View {
    @ObservedObject var appState: TVAppState
    let title: String
    let mediaType: String
    let initialItems: [TMDBTitle]

    @State private var selectedGenreId: Int = 0
    @State private var selectedSort: String = "popularity.desc"
    @State private var discoveredItems: [TMDBTitle] = []
    @State private var currentPage: Int = 1
    @State private var isLoading = false
    @State private var hasMore = true
    @State private var loadTask: Task<Void, Never>?
    var browse = TVBrowsePreferences()

    private var genres: [(id: Int, name: String)] {
        if mediaType == "tv" {
            return [
                (0, "All"), (10759, "Action"), (35, "Comedy"), (18, "Drama"),
                (10765, "Sci-Fi"), (80, "Crime"), (9648, "Mystery"), (16, "Animation"),
                (99, "Documentary"), (10751, "Family"),
            ]
        }
        return [
            (0, "All"), (28, "Action"), (35, "Comedy"), (18, "Drama"),
            (878, "Sci-Fi"), (27, "Horror"), (53, "Thriller"), (16, "Animation"),
            (99, "Documentary"), (10751, "Family"), (80, "Crime"), (10749, "Romance"),
        ]
    }

    private var sorts: [(key: String, label: String)] {
        let dateKey = mediaType == "tv" ? "first_air_date.desc" : "primary_release_date.desc"
        return [
            ("popularity.desc", "Popular"),
            ("vote_average.desc", "Top Rated"),
            (dateKey, "Newest"),
        ]
    }

    private struct CatalogFilter: Hashable {
        let sort: String
        let genre: Int
    }

    private var displayedItems: [TMDBTitle] {
        let base = (selectedGenreId == 0 && selectedSort == "popularity.desc" && discoveredItems.isEmpty) ? initialItems : discoveredItems
        return uniqueTitles(base)
    }

    var body: some View {
        let deduped = displayedItems
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .center, spacing: 18) {
                Text(title)
                    .font(.system(size: 36, weight: .bold))
                    .foregroundStyle(TVTheme.text)
                Spacer()
                HStack(spacing: 4) {
                    ForEach(sorts, id: \.key) { sort in
                        Button(sort.label) {
                            guard selectedSort != sort.key else { return }
                            selectedSort = sort.key
                            reloadDiscover()
                        }
                        .buttonStyle(TVQuietSegmentButtonStyle(selected: selectedSort == sort.key))
                    }
                }
                .padding(4)
                .background(TVTheme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(TVTheme.line, lineWidth: 1))
                .padding(.trailing, 150) // Clear top-right clock
            }

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 10) {
                    ForEach(genres, id: \.id) { g in
                        Button(g.name) {
                            guard selectedGenreId != g.id else { return }
                            selectedGenreId = g.id
                            reloadDiscover()
                        }
                        .buttonStyle(TVQuietActionButtonStyle(prominent: false, active: selectedGenreId == g.id))
                    }
                }
                .padding(.vertical, 4)
            }

            if isLoading && deduped.isEmpty {
                HStack(spacing: 14) {
                    ProgressView()
                    Text("Loading \(title.lowercased())…").foregroundStyle(TVTheme.muted)
                }
                .padding(.top, 40)
                Spacer()
            } else if deduped.isEmpty {
                Text("No titles found").foregroundStyle(TVTheme.muted)
                    .padding(.top, 40)
                Spacer()
            } else {
                TVBrowsePosters(appState: appState, items: deduped, layout: browse.catalog,
                                showBackdrop: browse.showBackdrop, title: { $0 }, loadNextPage: loadNextPage)
                    .id(CatalogFilter(sort: selectedSort, genre: selectedGenreId))
                    .overlay(alignment: .bottomTrailing) {
                        if isLoading { ProgressView().padding(16) }
                    }
            }
        }
        .padding(.top, 36)
        .padding(.horizontal, 44)
        .background(TVTheme.ink.ignoresSafeArea())
        .toolbar(.hidden, for: .navigationBar)
        .onDisappear {
            loadTask?.cancel()
            loadTask = nil
            isLoading = false
        }
    }

    private func reloadDiscover() {
        loadTask?.cancel()
        currentPage = 1
        hasMore = true
        discoveredItems = []
        fetchPage(1, append: false)
    }

    private func loadNextPage() {
        guard !isLoading, hasMore else { return }
        let next = discoveredItems.isEmpty ? 2 : currentPage + 1
        if discoveredItems.isEmpty {
            discoveredItems = initialItems
        }
        fetchPage(next, append: true)
    }

    private func fetchPage(_ page: Int, append: Bool) {
        guard let api = appState.api else { return }
        isLoading = true
        let genre = selectedGenreId > 0 ? selectedGenreId : nil
        let sort = selectedSort
        let kind = mediaType
        loadTask = Task { @MainActor in
            // An older, cancelled genre request must not release the new page's loading gate.
            defer { if !Task.isCancelled { isLoading = false } }
            if let res = try? await api.fetchTMDBDiscover(mediaType: kind, genreId: genre, sortBy: sort, page: page),
               !Task.isCancelled {
                let tagged = res.results.filter { $0.posterPath != nil }.map { $0.withMediaType(kind) }
                if append {
                    // Cap total in-memory metadata rows cleanly at ~300 items (images auto-evict via bounded TVImageCache).
                    let remaining = max(0, 300 - discoveredItems.count)
                    if remaining > 0 {
                        discoveredItems.append(contentsOf: tagged.prefix(remaining))
                    }
                    hasMore = !tagged.isEmpty && page < 15 && discoveredItems.count < 300
                } else {
                    discoveredItems = tagged
                    hasMore = !tagged.isEmpty && page < 15
                }
                currentPage = page
            }
        }
    }

    private func uniqueTitles(_ list: [TMDBTitle]) -> [TMDBTitle] {
        var seen = Set<Int>()
        return list.filter { seen.insert($0.id).inserted }
    }
}

// MARK: - Individual Local Library Tab (Auto-Paginated + Unified Cinematic TVDetailView!)

private struct TVSingleLibraryTab: View {
    @ObservedObject var appState: TVAppState
    let library: LocalLibrary
    var browse = TVBrowsePreferences()
    @Environment(\.displayScale) private var displayScale
    @State private var items: [LocalItem] = []
    @State private var totalCount: Int?
    @State private var filterText = ""
    @State private var isLoading = true
    @State private var isLoadingMore = false
    @State private var nextOffset: Int?
    @State private var revision = 0
    @State private var loadFailed = false
    @State private var loadMoreTask: Task<Void, Never>?
    @State private var lastFocusedItemId: String?
    @Namespace private var libFocusScope

    private let pageSize = 60
    private let maxLoadedItems = 1200

    @State private var loadedRequest: LibraryRequest?

    private struct LibraryRequest: Equatable {
        let libId: String
        let profileId: String
        let origin: String?
        let userId: String?
        let query: String
    }

    private var request: LibraryRequest {
        LibraryRequest(libId: library.id, profileId: appState.activeProfileId,
                       origin: appState.serverOrigin, userId: appState.user?.id,
                       query: filterText.trimmingCharacters(in: .whitespacesAndNewlines))
    }

    var body: some View {
        let shownItems = loadedRequest == request ? items : []
        VStack(alignment: .leading, spacing: 22) {
            HStack(spacing: 20) {
                VStack(alignment: .leading, spacing: 4) {
                    Text(library.name)
                        .font(.system(size: 36, weight: .bold))
                        .foregroundStyle(TVTheme.text)
                    Text("\(filterText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? (totalCount ?? shownItems.count) : shownItems.count) items")
                        .font(.system(size: 16))
                        .foregroundStyle(TVTheme.muted)
                }

                Spacer()

                HStack(spacing: 10) {
                    Image(systemName: "magnifyingglass")
                        .foregroundStyle(TVTheme.muted)
                    TextField("Filter \(library.name)...", text: $filterText)
                        .foregroundStyle(TVTheme.text)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 10)
                .frame(width: 420)
                .background(TVTheme.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).stroke(TVTheme.line, lineWidth: 1))
                .padding(.trailing, 150) // Clear top-right live clock
            }

            if isLoading && items.isEmpty {
                HStack(spacing: 16) {
                    ProgressView()
                    Text("Loading \(library.name)...")
                        .foregroundStyle(TVTheme.muted)
                }
                .padding(.top, 80)
                Spacer()
            } else if shownItems.isEmpty {
                Text(loadFailed ? "Could not load \(library.name)." :
                    (nextOffset != nil ? "No matches on these pages." :
                        (request.query.isEmpty ? "No items in \(library.name)." : "No matching titles.")))
                    .font(.callout)
                    .foregroundStyle(TVTheme.muted)
                    .padding(.top, 40)
                moreButton
                Spacer()
            } else {
                libraryPosters(shownItems)
            }
        }
        .padding(.top, 42)
        .padding(.horizontal, 44)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(TVTheme.ink.ignoresSafeArea())
        .toolbar(.hidden, for: .navigationBar)
        .task(id: request) {
            // Returning from a title should keep its poster and page in the grid.
            guard loadedRequest != request || items.isEmpty else { return }
            revision += 1
            loadedRequest = nil
            let current = request, generation = revision
            loadMoreTask?.cancel()
            loadMoreTask = nil
            items = []
            totalCount = nil
            nextOffset = nil
            isLoading = true
            isLoadingMore = false
            loadFailed = false
            lastFocusedItemId = nil
            if !current.query.isEmpty {
                do { try await Task.sleep(for: .milliseconds(280)) } catch { return }
            }
            await loadBatch(current, offset: 0, generation: generation)
        }
        .onDisappear {
            revision += 1
            loadMoreTask?.cancel()
            loadMoreTask = nil
            isLoadingMore = false
        }
    }

    private func libraryPosters(_ entries: [LocalItem]) -> some View {
        let current = lastFocusedItemId.flatMap { id in entries.first { $0.id == id } } ?? entries.first
        return Group {
            if browse.catalog == .grid {
                GeometryReader { viewport in
                    let grid = TVBrowseGrid(viewport: viewport.size.width, preferredWidth: appState.posterWidth, scale: displayScale)
                    ScrollView(.vertical, showsIndicators: false) {
                        LazyVGrid(columns: grid.columns, spacing: 28) {
                            libraryCards(entries, grid: grid)
                        }
                        .padding(.horizontal, TVBrowseGrid.inset)
                        .padding(.vertical, 16)
                        moreButton
                    }
                }
            } else {
                VStack(alignment: .leading, spacing: 12) {
                    if let current {
                        Text(current.title).font(.system(size: 46, weight: .bold)).lineLimit(1)
                        if let overview = current.overview, !overview.isEmpty {
                            Text(overview).font(.system(size: 21)).lineLimit(3)
                        }
                    }
                    Spacer(minLength: 0)
                    ScrollView(.horizontal, showsIndicators: false) {
                        LazyHStack(spacing: 22) {
                            libraryCards(entries)
                            moreButton
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 16)
                    }
                    .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .foregroundStyle(TVTheme.text)
        .background {
            if browse.showBackdrop, let current {
                if let path = current.backdrop, path.hasPrefix("/"), let url = URL(string: "https://image.tmdb.org/t/p/w780\(path)") {
                    TVBrowseArtwork(url: url)
                } else if let url = localArtURL(current) {
                    TVBrowseArtwork(url: url)
                }
            }
        }
        .focusScope(libFocusScope)
        .focusSection()
    }

    private func libraryCards(_ entries: [LocalItem], grid: TVBrowseGrid? = nil) -> some View {
        let nearEnd = Set(entries.suffix(grid?.columns.count ?? 8).map(\.id))
        return ForEach(entries) { item in
            NavigationLink {
                TVDetailView(appState: appState, localLibId: library.id, localItem: item)
            } label: {
                TVPosterCard(
                    title: item.title, subtitle: item.year.map(String.init),
                    imageURL: localArtURL(item), progress: nil,
                    posterWidth: grid?.posterWidth ?? appState.posterWidth,
                    gridPixelSize: grid?.maxPixelSize,
                    quietCaption: true, onFocus: { lastFocusedItemId = item.id }
                )
            }
            .buttonStyle(TVQuietCardButtonStyle())
            .prefersDefaultFocus(lastFocusedItemId == item.id, in: libFocusScope)
            .onAppear {
                if entries.count > 8 && nearEnd.contains(item.id) { loadMoreItems() }
            }
        }
    }

    @ViewBuilder private var moreButton: some View {
        if isLoadingMore {
            ProgressView().padding(.bottom, 50)
        } else if nextOffset != nil && items.count < maxLoadedItems {
            Button(loadFailed ? "Retry" : "Load more") { loadMoreItems() }
                .padding(.bottom, 50)
        }
    }

    private func loadMoreItems() {
        guard !isLoading, !isLoadingMore, let offset = nextOffset, items.count < maxLoadedItems,
              (loadedRequest == request || (loadFailed && offset == 0)) else { return }
        isLoadingMore = true
        let current = request, generation = revision
        loadMoreTask = Task { @MainActor in
            await loadBatch(current, offset: offset, generation: generation)
        }
    }

    @MainActor private func loadBatch(_ current: LibraryRequest, offset: Int, generation: Int) async {
        guard let api = appState.api else {
            isLoading = false
            isLoadingMore = false
            nextOffset = offset
            loadFailed = true
            return
        }
        do {
            let batch = try await api.fetchLibraryBatch(libId: current.libId, query: current.query, offset: offset, limit: pageSize)
            guard !Task.isCancelled, request == current, generation == revision else { return }
            var seen = Set(items.map(\.id))
            let fresh = batch.items.filter { seen.insert($0.id).inserted }
            items.append(contentsOf: fresh.prefix(max(0, maxLoadedItems - items.count)))
            loadedRequest = current
            totalCount = batch.total
            nextOffset = batch.nextOffset
            loadFailed = false
        } catch {
            guard !Task.isCancelled, request == current, generation == revision else { return }
            nextOffset = offset
            loadFailed = true
        }
        isLoading = false
        isLoadingMore = false
    }

    private func localArtURL(_ item: LocalItem) -> URL? {
        guard let origin = appState.serverOrigin else { return nil }
        if let art = item.artUrl, let u = TriboonServerURL.sanitizeMediaURL(art, baseOrigin: origin, requireSameOrigin: true) { return u }
        if let thumb = item.thumbUrl, let u = TriboonServerURL.sanitizeMediaURL(thumb, baseOrigin: origin, requireSameOrigin: true) { return u }
        if let p = item.poster, p.hasPrefix("/") { return URL(string: "https://image.tmdb.org/t/p/w500\(p)") }
        return nil
    }
}

// MARK: - Live TV 2-Column Guide Tab (matches screenshots/live-tv.webp)

private struct TVLiveTab: View {
    @ObservedObject var appState: TVAppState
    @State private var selectedCategory: String = ""
    @State private var filterText: String = ""
    @State private var debouncedQuery: String = ""
    @State private var filteredMatches: [IPTVChannel] = []
    @State private var showTimelineGrid: Bool = false
    @State private var filterTask: Task<Void, Never>?

    private var effectiveCategory: String {
        if !selectedCategory.isEmpty { return selectedCategory }
        if appState.iptvFavoriteCount > 0 { return "__favorites__" }
        if let first = appState.iptvCategories.first?.name { return first }
        return "__all__"
    }

    private var visibleChannels: [IPTVChannel] {
        if !debouncedQuery.isEmpty {
            return filteredMatches
        }
        return appState.channels(inCategory: effectiveCategory)
    }

    var body: some View {
        let activeCat = effectiveCategory
        let chans = visibleChannels
        let favCount = appState.iptvFavoriteCount

        VStack(alignment: .leading, spacing: 20) {
            HStack(spacing: 16) {
                HStack(spacing: 12) {
                    Image(systemName: "magnifyingglass")
                        .foregroundStyle(TVTheme.muted)
                    TextField("Filter \(appState.iptvChannels.count) channels or groups...", text: $filterText)
                        .foregroundStyle(TVTheme.text)
                }
                .padding(.horizontal, 18)
                .padding(.vertical, 10)
                .frame(maxWidth: 520)
                .background(TVTheme.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).stroke(TVTheme.line, lineWidth: 1))

                Button {
                    filterText = ""
                    debouncedQuery = ""
                    filteredMatches = []
                    selectedCategory = activeCat == "__favorites__" ? "__all__" : "__favorites__"
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: favCount > 0 ? "star.fill" : "star")
                        Text("Favorites (\(favCount))")
                    }
                }
                .buttonStyle(TVQuietActionButtonStyle(prominent: false, active: activeCat == "__favorites__"))

                HStack(spacing: 4) {
                    Button("List") { showTimelineGrid = false }
                        .buttonStyle(TVQuietSegmentButtonStyle(selected: !showTimelineGrid))
                    Button("Timeline") { showTimelineGrid = true }
                        .buttonStyle(TVQuietSegmentButtonStyle(selected: showTimelineGrid))
                }
                .padding(4)
                .background(TVTheme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(TVTheme.line, lineWidth: 1))

                Spacer()

                Text("Hold Select to favorite")
                    .font(.system(size: 16))
                    .foregroundStyle(TVTheme.muted)
                    .padding(.trailing, 150)
            }
            .padding(.horizontal, 36)
            .padding(.top, 26)

            if appState.isLoadingIPTVChannels && appState.iptvChannels.isEmpty {
                HStack(spacing: 16) {
                    ProgressView()
                    Text("Loading Live TV channels...")
                        .foregroundStyle(TVTheme.muted)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                HStack(alignment: .top, spacing: 0) {
                    VStack(alignment: .leading, spacing: 10) {
                        Text("Categories")
                            .font(.system(size: 15, weight: .semibold))
                            .foregroundStyle(TVTheme.muted)
                            .padding(.horizontal, 16)
                            .padding(.bottom, 4)

                        ScrollView(.vertical, showsIndicators: false) {
                            LazyVStack(alignment: .leading, spacing: 6) {
                                if favCount > 0 {
                                    categoryRow(key: "__favorites__", title: "Favorites", count: favCount, isSelected: activeCat == "__favorites__")
                                }
                                categoryRow(key: "__all__", title: "All Channels", count: appState.iptvChannels.count, isSelected: activeCat == "__all__")

                                ForEach(appState.iptvCategories, id: \.name) { cat in
                                    categoryRow(key: cat.name, title: cat.name, count: cat.count, isSelected: activeCat == cat.name)
                                }
                            }
                            .padding(.bottom, 48)
                        }
                    }
                    .frame(width: 330)
                    .padding(.horizontal, 18)
                    .padding(.top, 14)
                    .background(TVTheme.surface.opacity(0.62))
                    .overlay(alignment: .trailing) {
                        Rectangle().fill(TVTheme.subtleLine).frame(width: 1)
                    }
                    .focusSection()

                    VStack(alignment: .leading, spacing: 12) {
                        HStack {
                            Text(categoryHeaderTitle(activeCat))
                                .font(.system(size: 20, weight: .semibold))
                                .foregroundStyle(TVTheme.text)
                            Text("· \(chans.count) channels")
                                .font(.system(size: 17))
                                .foregroundStyle(TVTheme.muted)
                            Spacer()
                        }
                        .padding(.horizontal, 26)
                        .padding(.top, 12)

                        if chans.isEmpty {
                            VStack(spacing: 14) {
                                Image(systemName: "tv.slash")
                                    .font(.system(size: 42))
                                    .foregroundStyle(TVTheme.muted)
                                Text("No channels match")
                                    .font(.title3.bold())
                                    .foregroundStyle(TVTheme.text)
                            }
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                        } else {
                            let windowStartMs = floor(Date().timeIntervalSince1970 / 1800) * 1800 * 1000
                            let windowSpanMs: Double = 2 * 3600 * 1000
                            if showTimelineGrid {
                                TVLiveTimelineHeader(windowStartMs: windowStartMs)
                                    .padding(.horizontal, 24)
                            }
                            ScrollView(.vertical, showsIndicators: false) {
                                LazyVStack(spacing: 10) {
                                    ForEach(chans) { ch in
                                        Button {
                                            Task { await appState.playIPTVChannel(ch, zapScopeCategory: activeCat) }
                                        } label: {
                                            if showTimelineGrid {
                                                TVLiveTimelineRow(
                                                    channel: ch,
                                                    logoURL: ch.logoURL(baseOrigin: appState.serverOrigin),
                                                    programmes: appState.iptvGuideByIdx[ch.idx] ?? [],
                                                    windowStartMs: windowStartMs,
                                                    windowSpanMs: windowSpanMs
                                                )
                                            } else {
                                                TVLiveChannelRow(
                                                    channel: ch,
                                                    logoURL: ch.logoURL(baseOrigin: appState.serverOrigin),
                                                    programmes: appState.iptvGuideByIdx[ch.idx] ?? []
                                                )
                                            }
                                        }
                                        .buttonStyle(TVQuietCardButtonStyle())
                                        .contextMenu {
                                            Button {
                                                Task { await appState.toggleIPTVFavorite(ch) }
                                            } label: {
                                                Label(
                                                    ch.fav == true ? "Remove from Favorites" : "Add to Favorites",
                                                    systemImage: ch.fav == true ? "star.slash" : "star.fill"
                                                )
                                            }
                                        }
                                    }
                                }
                                .padding(.horizontal, 24)
                                .padding(.vertical, 8)
                                .padding(.bottom, 60)
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .focusSection()
                }
            }
        }
        .background(TVTheme.ink.ignoresSafeArea())
        .toolbar(.hidden, for: .navigationBar)
        .task {
            await appState.ensureIPTVChannelsLoaded()
        }
        .onChange(of: filterText) { _, newValue in
            filterTask?.cancel()
            let clean = newValue.trimmingCharacters(in: .whitespacesAndNewlines)
            if clean.isEmpty {
                debouncedQuery = ""
                filteredMatches = []
                return
            }
            let snapshot = appState.iptvChannels
            filterTask = Task {
                try? await Task.sleep(nanoseconds: 180_000_000)
                guard !Task.isCancelled else { return }
                let matches = await Task.detached(priority: .userInitiated) {
                    snapshot.filter {
                        $0.name.localizedCaseInsensitiveContains(clean)
                            || ($0.group?.localizedCaseInsensitiveContains(clean) ?? false)
                    }
                }.value
                guard !Task.isCancelled else { return }
                debouncedQuery = clean
                filteredMatches = matches
            }
        }
        .onDisappear {
            filterTask?.cancel()
            filterTask = nil
        }
        .task(id: "\(activeCat)|\(debouncedQuery)|\(appState.iptvChannels.count)") {
            guard !chans.isEmpty else { return }
            try? await Task.sleep(nanoseconds: 200_000_000)
            guard !Task.isCancelled else { return }
            await appState.loadIPTVGuide(for: chans)
        }
    }

    private func categoryHeaderTitle(_ key: String) -> String {
        if !debouncedQuery.isEmpty { return "Search results" }
        if key == "__favorites__" { return "Favorites" }
        if key == "__all__" { return "All Channels" }
        return key
    }

    private func categoryRow(key: String, title: String, count: Int, isSelected: Bool) -> some View {
        Button {
            filterText = ""
            debouncedQuery = ""
            filteredMatches = []
            selectedCategory = key
        } label: {
            HStack(spacing: 10) {
                Text(title)
                    .font(.system(size: 19, weight: isSelected ? .semibold : .medium))
                    .lineLimit(1)
                Spacer(minLength: 8)
                Text("\(count)")
                    .font(.system(size: 15, weight: .medium).monospacedDigit())
                    .opacity(0.72)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 13)
        }
        .buttonStyle(TVQuietRowButtonStyle(selected: isSelected))
    }
}

private struct TVLiveChannelRow: View {
    let channel: IPTVChannel
    let logoURL: URL?
    let programmes: [IPTVProgramme]

    @Environment(\.isFocused) private var isFocused

    private static let epgTimeFormatter: DateFormatter = {
        let f = DateFormatter()
        f.dateFormat = "h:mm a"
        return f
    }()

    private var nowAndNext: [IPTVProgramme] {
        let nowMs = Date().timeIntervalSince1970 * 1000
        return Array(programmes.filter { $0.stop > nowMs }.prefix(2))
    }

    var body: some View {
        HStack(spacing: 18) {
            ZStack {
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(isFocused ? TVTheme.focusDark.opacity(0.14) : TVTheme.raise)
                    .frame(width: 52, height: 52)

                if let logoURL {
                    TVCachedAsyncImage(url: logoURL, maxPixelSize: 100) { img in
                        img.resizable()
                            .scaledToFit()
                            .frame(width: 42, height: 42)
                            .clipShape(RoundedRectangle(cornerRadius: 6))
                    } placeholder: {
                        monogram
                    }
                } else {
                    monogram
                }
            }

            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 8) {
                    Text(channel.name)
                        .font(.system(size: 20, weight: .semibold))
                        .foregroundStyle(isFocused ? TVTheme.focusDark : TVTheme.text)
                        .lineLimit(1)
                    if channel.fav == true {
                        Image(systemName: "star.fill")
                            .font(.system(size: 13))
                            .foregroundStyle(isFocused ? TVTheme.focusDark : TVTheme.magenta)
                    }
                }
                if let group = channel.group, !group.isEmpty {
                    Text(group)
                        .font(.system(size: 15))
                        .foregroundStyle(isFocused ? TVTheme.focusDark.opacity(0.68) : TVTheme.muted)
                        .lineLimit(1)
                }
            }
            .frame(width: 340, alignment: .leading)

            HStack(spacing: 10) {
                let items = nowAndNext
                if items.isEmpty {
                    HStack(spacing: 8) {
                        Circle()
                            .fill(isFocused ? TVTheme.focusDark.opacity(0.55) : TVTheme.magenta)
                            .frame(width: 7, height: 7)
                        Text("Live TV · Press Select to watch")
                            .font(.system(size: 16))
                            .foregroundStyle(isFocused ? TVTheme.focusDark.opacity(0.75) : TVTheme.muted)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 14)
                    .background(
                        isFocused ? TVTheme.focusDark.opacity(0.08) : TVTheme.raise.opacity(0.65),
                        in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                    )
                } else {
                    ForEach(Array(items.enumerated()), id: \.offset) { idx, prog in
                        epgTile(prog, isCurrent: idx == 0)
                    }
                }
            }
            .frame(maxWidth: .infinity)
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 12)
        .background(
            isFocused ? TVTheme.focusWhite : TVTheme.surface,
            in: RoundedRectangle(cornerRadius: 10, style: .continuous)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .stroke(isFocused ? TVTheme.focusWhite : TVTheme.subtleLine, lineWidth: isFocused ? 2 : 1)
        )
        .animation(.easeOut(duration: 0.12), value: isFocused)
    }

    private var monogram: some View {
        Text(String(channel.name.trimmingCharacters(in: .whitespaces).prefix(1)).uppercased())
            .font(.system(size: 20, weight: .bold))
            .foregroundStyle(isFocused ? TVTheme.focusDark : TVTheme.text.opacity(0.85))
    }

    private func epgTile(_ prog: IPTVProgramme, isCurrent: Bool) -> some View {
        let startDate = Date(timeIntervalSince1970: prog.start / 1000)
        return VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                if isCurrent {
                    Rectangle()
                        .fill(TVTheme.magenta)
                        .frame(width: 3, height: 15)
                        .clipShape(Capsule())
                }
                Text(prog.title)
                    .font(.system(size: 16, weight: isCurrent ? .semibold : .regular))
                    .foregroundStyle(isFocused ? TVTheme.focusDark : TVTheme.text)
                    .lineLimit(1)
            }
            Text(Self.epgTimeFormatter.string(from: startDate))
                .font(.system(size: 13).monospacedDigit())
                .foregroundStyle(isFocused ? TVTheme.focusDark.opacity(0.65) : TVTheme.muted)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(
            isFocused
                ? TVTheme.focusDark.opacity(isCurrent ? 0.12 : 0.06)
                : (isCurrent ? TVTheme.raise : TVTheme.raise.opacity(0.55)),
            in: RoundedRectangle(cornerRadius: 7, style: .continuous)
        )
    }
}

// MARK: - Search Tab (Voice Search / Siri Dictation + Categorized Cover-First Multi-Search)

private struct TVSearchTab: View {
    @ObservedObject var appState: TVAppState
    @ObservedObject var audio: TVAudioPlaybackController

    @State private var query = ""
    @State private var movieResults: [TMDBTitle] = []
    @State private var showResults: [TMDBTitle] = []
    @State private var localResults: [LocalItem] = []
    @State private var matchingLiveChannels: [IPTVChannel] = []
    @State private var audiobookResults: [AudiobookItem] = []
    @State private var musicResults: [TriboonCore.MusicTrack] = []
    @State private var isSearching = false
    @State private var searchTask: Task<Void, Never>?
    @State private var audioSearchTask: Task<Void, Never>?

    init(appState: TVAppState) {
        self.appState = appState
        self.audio = appState.audioPlayer
    }

    private var hasAnyResult: Bool {
        !localResults.isEmpty
            || !movieResults.isEmpty
            || !showResults.isEmpty
            || !matchingLiveChannels.isEmpty
            || !audiobookResults.isEmpty
            || !musicResults.isEmpty
    }

    var body: some View {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)

        ScrollView(.vertical, showsIndicators: false) {
            VStack(alignment: .leading, spacing: 26) {
                if audio.hasActiveAudio {
                    searchMiniAudioBar
                        .padding(.horizontal, 44)
                }

                if trimmed.count < 2 {
                    // Clean quiet Search state (matches Android TV & Roku — no Trending clutter).
                    if !appState.recentSearches.isEmpty {
                        VStack(alignment: .leading, spacing: 12) {
                            HStack {
                                Text("Recent Searches")
                                    .font(.system(size: 18, weight: .semibold))
                                    .foregroundStyle(TVTheme.muted)
                                Spacer()
                                Button("Clear recent") { appState.clearRecentSearches() }
                                    .buttonStyle(TVQuietActionButtonStyle())
                            }
                            ScrollView(.horizontal, showsIndicators: false) {
                                HStack(spacing: 12) {
                                    ForEach(appState.recentSearches, id: \.self) { chip in
                                        Button(chip) {
                                            query = chip
                                        }
                                        .buttonStyle(TVQuietActionButtonStyle())
                                    }
                                }
                                .padding(.vertical, 6)
                            }
                        }
                        .padding(.horizontal, 44)
                    } else {
                        Text("Start typing or hold the Siri button on your remote to search.")
                            .font(.callout)
                            .foregroundStyle(TVTheme.muted)
                            .padding(.horizontal, 44)
                            .padding(.top, 18)
                    }
                } else {
                    if !localResults.isEmpty {
                        localSearchRow(items: localResults, trimmedQuery: trimmed)
                    }

                    if !movieResults.isEmpty {
                        tmdbSearchRow(title: "Movies", items: movieResults)
                    }

                    if !showResults.isEmpty {
                        tmdbSearchRow(title: "TV Shows", items: showResults)
                    }

                    if !matchingLiveChannels.isEmpty {
                        liveSearchRow(channels: matchingLiveChannels, trimmedQuery: trimmed)
                    }

                    if !audiobookResults.isEmpty {
                        audiobookSearchRow(books: audiobookResults, trimmedQuery: trimmed)
                    }

                    if !musicResults.isEmpty {
                        musicSearchRow(tracks: musicResults, trimmedQuery: trimmed)
                    }

                    if !hasAnyResult && !isSearching {
                        Text("No results for \"\(trimmed)\".")
                            .font(.callout)
                            .foregroundStyle(TVTheme.muted)
                            .padding(.horizontal, 44)
                            .padding(.top, 20)
                    } else if !hasAnyResult && isSearching {
                        HStack(spacing: 14) {
                            ProgressView()
                            Text("Searching…").foregroundStyle(TVTheme.muted)
                        }
                        .padding(.horizontal, 44)
                        .padding(.top, 20)
                    }
                }
            }
            .padding(.top, 16)
            .padding(.bottom, 70)
        }
        .background(TVTheme.ink.ignoresSafeArea())
        // Native tvOS .searchable enables Siri Remote Voice Dictation + on-screen keyboard.
        // Cover-only live results appear directly below without redundant text suggestion rows.
        .searchable(text: $query, prompt: "Search movies, shows, libraries, Live TV, audiobooks, music")
        .onChange(of: query) { _, newValue in
            searchTask?.cancel()
            audioSearchTask?.cancel()
            let clean = newValue.trimmingCharacters(in: .whitespacesAndNewlines)
            guard clean.count >= 2 else {
                movieResults = []
                showResults = []
                localResults = []
                matchingLiveChannels = []
                audiobookResults = []
                musicResults = []
                isSearching = false
                return
            }
            isSearching = true
            let searchLocalLibs = !appState.libraries.isEmpty
            let allowAudiobooks = appState.user?.audiobooksAllowed != false
                && !appState.menuPrefs.hidden.contains("audiobooks")
            let allowMusic = !appState.menuPrefs.hidden.contains("music")

            searchTask = Task {
                try? await Task.sleep(nanoseconds: 260_000_000)
                guard !Task.isCancelled else { return }
                if appState.iptvHasAnyChannels && appState.iptvChannels.isEmpty {
                    await appState.ensureIPTVChannelsLoaded()
                }
                let channelSnapshot = appState.iptvChannels
                let api = appState.api
                async let moviesTask = (try? await api?.searchTMDBMovies(query: clean)) ?? []
                async let showsTask = (try? await api?.searchTMDBTV(query: clean)) ?? []
                async let localTask: [LocalItem] = searchLocalLibs
                    ? ((try? await api?.searchLibraries(query: clean)) ?? [])
                    : []
                async let liveMatchesTask: [IPTVChannel] = Task.detached(priority: .userInitiated) {
                    var out: [IPTVChannel] = []
                    out.reserveCapacity(14)
                    for ch in channelSnapshot {
                        if Task.isCancelled { break }
                        if ch.name.localizedCaseInsensitiveContains(clean)
                            || (ch.group?.localizedCaseInsensitiveContains(clean) ?? false) {
                            out.append(ch)
                            if out.count >= 14 { break }
                        }
                    }
                    return out
                }.value

                let (movies, shows, locals, liveMatches) = await (moviesTask, showsTask, localTask, liveMatchesTask)
                guard !Task.isCancelled else { return }
                movieResults = movies
                showResults = shows
                localResults = locals
                matchingLiveChannels = liveMatches
                isSearching = false
            }

            if clean.count >= 3 && (allowAudiobooks || allowMusic) {
                audioSearchTask = Task {
                    try? await Task.sleep(nanoseconds: 420_000_000)
                    guard !Task.isCancelled, let api = appState.api else { return }
                    async let booksTask: [AudiobookItem] = allowAudiobooks
                        ? ((try? await api.searchAudiobooks(query: clean)) ?? [])
                        : []
                    async let musicTask: [TriboonCore.MusicTrack] = allowMusic
                        ? ((try? await api.searchMusic(query: clean, limit: 12)) ?? [])
                        : []
                    let (books, tracks) = await (booksTask, musicTask)
                    guard !Task.isCancelled else { return }
                    audiobookResults = Array(books.prefix(12))
                    musicResults = Array(tracks.prefix(12))
                }
            } else {
                audiobookResults = []
                musicResults = []
            }
        }
        .onDisappear {
            searchTask?.cancel()
            searchTask = nil
            audioSearchTask?.cancel()
            audioSearchTask = nil
        }
    }

    private var searchMiniAudioBar: some View {
        HStack(spacing: 16) {
            if audio.isLoading {
                ProgressView()
                    .frame(width: 24, height: 24)
            } else {
                Image(systemName: audio.isAudiobook ? "headphones" : "music.note")
                    .font(.system(size: 20, weight: .semibold))
                    .foregroundStyle(TVTheme.magenta)
            }
            VStack(alignment: .leading, spacing: 2) {
                Text(audio.title).font(.system(size: 18, weight: .bold)).foregroundStyle(TVTheme.text).lineLimit(1)
                Text(audio.errorMessage ?? (audio.isLoading ? "Starting playback…" : audio.subtitle))
                    .font(.system(size: 14))
                    .foregroundStyle(audio.errorMessage != nil ? TVTheme.coral : TVTheme.muted)
                    .lineLimit(1)
            }
            Spacer()
            Button { audio.togglePlayPause() } label: {
                Image(systemName: audio.isPlaying ? "pause.fill" : "play.fill")
            }
            .buttonStyle(TVQuietActionButtonStyle(prominent: true))
            .disabled(audio.isLoading)
            Button { audio.stop() } label: {
                Image(systemName: "stop.fill")
            }
            .buttonStyle(TVQuietIconButtonStyle(size: 44))
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 12)
        .background(TVTheme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(TVTheme.line, lineWidth: 1))
    }

    private func tmdbSearchRow(title: String, items: [TMDBTitle]) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(title)
                .font(.system(size: 22, weight: .semibold))
                .foregroundStyle(TVTheme.text)
                .padding(.horizontal, 44)
            ScrollView(.horizontal, showsIndicators: false) {
                LazyHStack(spacing: 22) {
                    ForEach(items) { item in
                        NavigationLink {
                            TVDetailView(appState: appState, item: item)
                                .onAppear { appState.recordSearch(item.displayTitle) }
                        } label: {
                            TVPosterCard(
                                title: item.displayTitle,
                                subtitle: item.year.map(String.init),
                                imageURL: item.posterURL(),
                                progress: nil,
                                posterWidth: appState.posterWidth,
                                rating: item.voteAverage,
                                quietCaption: true
                            )
                        }
                        .buttonStyle(TVQuietCardButtonStyle())
                    }
                }
                .padding(.vertical, 12)
                .padding(.horizontal, 44)
            }
            .scrollClipDisabled()
        }
    }

    private func localSearchRow(items: [LocalItem], trimmedQuery: String) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Local Libraries")
                .font(.system(size: 22, weight: .semibold))
                .foregroundStyle(TVTheme.text)
                .padding(.horizontal, 44)
            ScrollView(.horizontal, showsIndicators: false) {
                LazyHStack(spacing: 22) {
                    ForEach(items) { item in
                        let libId = item.libraryId ?? appState.libraries.first?.id ?? ""
                        let subtitle = [item.libraryName, item.year.map(String.init)].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
                        NavigationLink {
                            TVDetailView(appState: appState, localLibId: libId, localItem: item)
                                .onAppear { appState.recordSearch(item.title) }
                        } label: {
                            TVPosterCard(
                                title: item.title,
                                subtitle: subtitle.isEmpty ? nil : subtitle,
                                imageURL: localSearchArtURL(item),
                                progress: nil,
                                posterWidth: appState.posterWidth,
                                quietCaption: true
                            )
                        }
                        .buttonStyle(TVQuietCardButtonStyle())
                    }
                }
                .padding(.vertical, 12)
                .padding(.horizontal, 44)
            }
            .scrollClipDisabled()
        }
    }

    private func liveSearchRow(channels: [IPTVChannel], trimmedQuery: String) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Live TV")
                .font(.system(size: 22, weight: .semibold))
                .foregroundStyle(TVTheme.text)
                .padding(.horizontal, 44)
            ScrollView(.horizontal, showsIndicators: false) {
                LazyHStack(spacing: 16) {
                    ForEach(channels) { ch in
                        Button {
                            appState.recordSearch(trimmedQuery)
                            Task { await appState.playIPTVChannel(ch) }
                        } label: {
                            HStack(spacing: 12) {
                                if let logo = ch.logoURL(baseOrigin: appState.serverOrigin) {
                                    TVCachedAsyncImage(url: logo, maxPixelSize: 96) { img in
                                        img.resizable().scaledToFit()
                                    } placeholder: {
                                        Image(systemName: "dot.radiowaves.left.and.right").foregroundStyle(TVTheme.magenta)
                                    }
                                    .frame(width: 42, height: 32)
                                } else {
                                    Image(systemName: "dot.radiowaves.left.and.right").foregroundStyle(TVTheme.magenta)
                                }
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(ch.name).font(.system(size: 18, weight: .semibold)).lineLimit(1)
                                    if let grp = ch.group, !grp.isEmpty {
                                        Text(grp).font(.system(size: 13)).opacity(0.68).lineLimit(1)
                                    }
                                }
                            }
                            .padding(.horizontal, 18)
                            .padding(.vertical, 12)
                            .frame(minWidth: 230, alignment: .leading)
                        }
                        .buttonStyle(TVQuietRowButtonStyle(selected: false))
                    }
                }
                .padding(.vertical, 8)
                .padding(.horizontal, 44)
            }
            .scrollClipDisabled()
        }
    }

    private func audiobookSearchRow(books: [AudiobookItem], trimmedQuery: String) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Audiobooks")
                .font(.system(size: 22, weight: .semibold))
                .foregroundStyle(TVTheme.text)
                .padding(.horizontal, 44)
            ScrollView(.horizontal, showsIndicators: false) {
                LazyHStack(spacing: 22) {
                    ForEach(books) { book in
                        Button {
                            appState.recordSearch(trimmedQuery)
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
                                size: 210,
                                quietCaption: true
                            )
                        }
                        .buttonStyle(TVQuietCardButtonStyle())
                    }
                }
                .padding(.vertical, 14)
                .padding(.horizontal, 44)
            }
            .scrollClipDisabled()
        }
    }

    private func musicSearchRow(tracks: [TriboonCore.MusicTrack], trimmedQuery: String) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Music")
                .font(.system(size: 22, weight: .semibold))
                .foregroundStyle(TVTheme.text)
                .padding(.horizontal, 44)
            ScrollView(.horizontal, showsIndicators: false) {
                LazyHStack(spacing: 22) {
                    ForEach(tracks) { track in
                        Button {
                            appState.recordSearch(trimmedQuery)
                            if let api = appState.api, let origin = appState.serverOrigin {
                                appState.stopPlayback(saveProgress: true)
                                audio.playMusicTrack(track, in: tracks, api: api, baseOrigin: origin)
                            }
                        } label: {
                            TVSquareMediaCard(
                                title: track.title,
                                subtitle: track.artist,
                                imageURL: track.thumbURL(baseOrigin: appState.serverOrigin),
                                placeholderSymbol: "music.note",
                                size: 210,
                                quietCaption: true
                            )
                        }
                        .buttonStyle(TVQuietCardButtonStyle())
                    }
                }
                .padding(.vertical, 14)
                .padding(.horizontal, 44)
            }
            .scrollClipDisabled()
        }
    }

    private func localSearchArtURL(_ item: LocalItem) -> URL? {
        guard let origin = appState.serverOrigin else { return nil }
        if let art = item.artUrl, let u = TriboonServerURL.sanitizeMediaURL(art, baseOrigin: origin, requireSameOrigin: true) { return u }
        if let thumb = item.thumbUrl, let u = TriboonServerURL.sanitizeMediaURL(thumb, baseOrigin: origin, requireSameOrigin: true) { return u }
        if let p = item.poster, p.hasPrefix("/") { return URL(string: "https://image.tmdb.org/t/p/w500\(p)") }
        return nil
    }
}

// MARK: - Settings 2-Column Tab (matches screenshots/settings.webp + Profiles & Users)

private struct TVCatalogLanguagePicker: View {
    @ObservedObject var appState: TVAppState
    @Environment(\.dismiss) private var dismiss
    @FocusState private var focusedLanguage: CatalogLanguage?

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            Text("Original language")
                .font(.title2.bold())
            Text("Filter movie and TV recommendations on Home and Discover for this profile. Audio and subtitles stay the same.")
                .font(.callout)
                .foregroundStyle(TVTheme.muted)
            ScrollView {
                VStack(spacing: 8) {
                    ForEach(appState.catalogLanguage.choices, id: \.self) { language in
                        let selected = language == appState.catalogLanguage
                        Button {
                            appState.setCatalogLanguage(language)
                            dismiss()
                        } label: {
                            HStack {
                                Text(language.label)
                                Spacer()
                                if selected { Image(systemName: "checkmark") }
                            }
                            .padding(18)
                        }
                        .buttonStyle(TVQuietRowButtonStyle(selected: selected))
                        .focused($focusedLanguage, equals: language)
                    }
                }
            }
            .scrollClipDisabled()
        }
        .padding(54)
        .frame(maxWidth: 920, alignment: .leading)
        .toolbar(.hidden, for: .navigationBar)
        .onAppear { focusedLanguage = appState.catalogLanguage }
    }
}

private enum TVSettingsSection: String, CaseIterable, Hashable {
    case profile
    case display
    case menu
    case livetv
    case trakt
    case users
    case server

    var title: String {
        switch self {
        case .profile: return "Profiles"
        case .display: return "Display & Playback"
        case .menu: return "Menu"
        case .livetv: return "Live TV"
        case .trakt: return "Trakt"
        case .users: return "Users & Invites"
        case .server: return "Server"
        }
    }

    var icon: String {
        switch self {
        case .profile: return "person.crop.circle"
        case .display: return "tv"
        case .menu: return "line.3.horizontal"
        case .livetv: return "dot.radiowaves.left.and.right"
        case .trakt: return "arrow.triangle.2.circlepath"
        case .users: return "person.2"
        case .server: return "server.rack"
        }
    }
}

private struct TVSettingsTab: View {
    @ObservedObject var appState: TVAppState
    @State private var section: TVSettingsSection = .profile
    @State private var showAddProfileSheet = false
    @State private var managingProfile: TriboonProfile?
    @State private var latestInvite: TriboonInvite?
    @State private var inviteMaxRank = 4
    @State private var userPendingRemoval: TriboonUser?

    private var visibleSections: [TVSettingsSection] {
        var list: [TVSettingsSection] = [.profile, .display, .menu]
        if appState.iptvHasAnyChannels || !appState.iptvChannels.isEmpty { list.append(.livetv) }
        list.append(.trakt)
        if appState.canAccessAdminSettings { list.append(.users) }
        list.append(.server)
        return list
    }

    var body: some View {
        HStack(alignment: .top, spacing: 0) {
            VStack(alignment: .leading, spacing: 8) {
                ForEach(visibleSections, id: \.self) { item in
                    let isSelected = section == item
                    Button {
                        section = item
                    } label: {
                        HStack(spacing: 14) {
                            Image(systemName: item.icon)
                                .font(.system(size: 20, weight: .medium))
                                .frame(width: 28)
                            Text(item.title)
                                .font(.system(size: 20, weight: isSelected ? .semibold : .medium))
                            Spacer(minLength: 0)
                        }
                        .padding(.horizontal, 18)
                        .padding(.vertical, 14)
                    }
                    .buttonStyle(TVQuietRowButtonStyle(selected: isSelected))
                }
                Spacer()
            }
            .frame(width: 310)
            .padding(.top, 52)
            .padding(.horizontal, 22)
            .overlay(alignment: .trailing) {
                Rectangle().fill(TVTheme.subtleLine).frame(width: 1).ignoresSafeArea()
            }
            .focusSection()

            ScrollView(.vertical, showsIndicators: false) {
                VStack(alignment: .leading, spacing: 32) {
                    switch section {
                    case .display:
                        displayPane
                    case .menu:
                        menuPane
                    case .livetv:
                        TVLiveTVSettingsPane(appState: appState)
                    case .trakt:
                        TVTraktSettingsPane(appState: appState)
                    case .profile:
                        profilePane
                    case .users:
                        usersPane
                    case .server:
                        serverPane
                    }
                }
                .padding(.top, 54)
                .padding(.horizontal, 54)
                .padding(.bottom, 72)
                .frame(maxWidth: 920, alignment: .leading)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .focusSection()
        }
        .background(TVTheme.ink.ignoresSafeArea())
        .toolbar(.hidden, for: .navigationBar)
        .sheet(isPresented: $showAddProfileSheet) {
            TVAddProfileSheet(appState: appState)
        }
        .sheet(item: $managingProfile) { prof in
            TVProfileManageSheet(appState: appState, profile: prof)
        }
        .sheet(item: $appState.pinPromptProfile) { locked in
            TVProfilePinSheet(appState: appState, locked: locked)
                .id(locked.id)
        }
        .onChange(of: appState.activeProfileId) { _, _ in
            latestInvite = nil
            userPendingRemoval = nil
            if section == .users && !appState.canAccessAdminSettings {
                section = .profile
            }
        }
        .alert("Remove account?", isPresented: Binding(
            get: { userPendingRemoval != nil },
            set: { if !$0 { userPendingRemoval = nil } }
        )) {
            Button("Remove", role: .destructive) {
                if let target = userPendingRemoval {
                    Task { await appState.deleteAdminUser(target.id) }
                }
                userPendingRemoval = nil
            }
            Button("Cancel", role: .cancel) {
                userPendingRemoval = nil
            }
        } message: {
            Text("Remove \(userPendingRemoval?.name ?? "this user") from the server? Their watch history and sessions will be revoked.")
        }
    }

    private var displayPane: some View {
        VStack(alignment: .leading, spacing: 26) {
            VStack(alignment: .leading, spacing: 8) {
                Text("Display")
                    .font(.system(size: 32, weight: .bold))
                    .foregroundStyle(TVTheme.text)
                Text("Detected TV output: \(appState.displayResolutionLabel)")
                    .font(.system(size: 16, weight: .medium, design: .monospaced))
                    .foregroundStyle(TVTheme.muted)
            }

            if appState.serverTmdbEnabled {
                NavigationLink {
                    TVCatalogLanguagePicker(appState: appState)
                } label: {
                    HStack {
                        Text("Original language for Home and Discover")
                        Spacer()
                        Text(appState.catalogLanguage.label)
                        Image(systemName: "chevron.right")
                    }
                    .font(.system(size: 20, weight: .medium))
                    .padding(18)
                }
                .buttonStyle(TVQuietRowButtonStyle(selected: false))

                VStack(alignment: .leading, spacing: 14) {
                    Text("Coming soon")
                        .font(.system(size: 24, weight: .semibold))
                        .foregroundStyle(TVTheme.text)
                    Text("Hide removes shows that haven't started and movies still only in cinemas. Search, your Watchlist and your library stay the same.")
                        .font(.system(size: 19))
                        .foregroundStyle(TVTheme.muted)

                    HStack(spacing: 6) {
                        Button("Show") { appState.setHideComingSoon(false) }
                            .buttonStyle(TVQuietSegmentButtonStyle(selected: appState.hideComingSoon != true))
                        Button("Hide") { appState.setHideComingSoon(true) }
                            .buttonStyle(TVQuietSegmentButtonStyle(selected: appState.hideComingSoon == true))
                    }
                    .padding(6)
                    .background(TVTheme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(TVTheme.line, lineWidth: 1))
                }
                .tvSettingRow()
            }

            TVBrowseSettings()

            VStack(alignment: .leading, spacing: 14) {
                Text("Size on this device")
                    .font(.system(size: 24, weight: .semibold))
                    .foregroundStyle(TVTheme.text)
                Text("Posters and landscape thumbs (Continue Watching, episodes) plus the title under each.")
                    .font(.system(size: 19))
                    .foregroundStyle(TVTheme.muted)

                HStack(spacing: 6) {
                    ForEach([("S", "Small"), ("M", "Medium"), ("L", "Large")], id: \.0) { code, label in
                        Button(label) {
                            appState.setCoverSize(code)
                        }
                        .buttonStyle(TVQuietSegmentButtonStyle(selected: appState.coverSize == code))
                    }
                }
                .padding(6)
                .background(TVTheme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(TVTheme.line, lineWidth: 1))
            }
            .tvSettingRow()

            VStack(alignment: .leading, spacing: 14) {
                Text("Text size for titles, overview, Live TV, and Settings labels.")
                    .font(.system(size: 19))
                    .foregroundStyle(TVTheme.muted)

                HStack(spacing: 6) {
                    ForEach([("S", "Compact"), ("M", "Standard"), ("L", "Larger")], id: \.0) { code, label in
                        Button(label) {
                            appState.setTextSize(code)
                        }
                        .buttonStyle(TVQuietSegmentButtonStyle(selected: appState.textSize == code))
                    }
                }
                .padding(6)
                .background(TVTheme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(TVTheme.line, lineWidth: 1))
            }
            .tvSettingRow()

            if appState.user?.canPlay4K ?? true {
                VStack(alignment: .leading, spacing: 14) {
                    Text("Default playback version")
                        .font(.system(size: 24, weight: .semibold))
                        .foregroundStyle(TVTheme.text)
                    Text("Choose whether Play prefers 1080p or 4K when both versions are available.")
                        .font(.system(size: 19))
                        .foregroundStyle(TVTheme.muted)

                    HStack(spacing: 6) {
                        Button("1080p") { appState.setPreferredQualityRank(3) }
                            .buttonStyle(TVQuietSegmentButtonStyle(selected: appState.preferredQualityRank == 3))
                        Button("4K") { appState.setPreferredQualityRank(4) }
                            .buttonStyle(TVQuietSegmentButtonStyle(selected: appState.preferredQualityRank == 4))
                    }
                    .padding(6)
                    .background(TVTheme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(TVTheme.line, lineWidth: 1))
                }
                .tvSettingRow()
            }

            VStack(alignment: .leading, spacing: 14) {
                Text("Subtitle size")
                    .font(.system(size: 24, weight: .semibold))
                    .foregroundStyle(TVTheme.text)
                HStack(spacing: 6) {
                    ForEach([("S", "Small"), ("M", "Medium"), ("L", "Large")], id: \.0) { code, label in
                        Button(label) { appState.setSubtitleSize(code) }
                            .buttonStyle(TVQuietSegmentButtonStyle(selected: appState.subtitleSize == code))
                    }
                }
                .padding(6)
                .background(TVTheme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(TVTheme.line, lineWidth: 1))
            }
            .tvSettingRow()

            VStack(alignment: .leading, spacing: 14) {
                Text("Ambient screensaver")
                    .font(.system(size: 24, weight: .semibold))
                    .foregroundStyle(TVTheme.text)
                Text("Cycles high-resolution backdrop artwork when idle on Home.")
                    .font(.system(size: 19))
                    .foregroundStyle(TVTheme.muted)
                HStack(spacing: 6) {
                    ForEach([(0, "Off"), (3, "3 min"), (5, "5 min"), (10, "10 min")], id: \.0) { mins, label in
                        Button(label) { appState.setScreensaverMinutes(mins) }
                            .buttonStyle(TVQuietSegmentButtonStyle(selected: appState.screensaverMinutes == mins))
                    }
                }
                .padding(6)
                .background(TVTheme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(TVTheme.line, lineWidth: 1))
            }
            .tvSettingRow()
        }
    }

    private var menuPane: some View {
        let keys = appState.allOrderedMenuKeys
        return VStack(alignment: .leading, spacing: 26) {
            HStack {
                VStack(alignment: .leading, spacing: 6) {
                    Text("Menu")
                        .font(.system(size: 32, weight: .bold))
                        .foregroundStyle(TVTheme.text)
                    Text("Reorder or hide sidebar items for this profile. Changes sync across your devices.")
                        .font(.system(size: 18))
                        .foregroundStyle(TVTheme.muted)
                }
                Spacer()
                Button("Reset Default") {
                    appState.resetMenuPrefs()
                }
                .buttonStyle(TVQuietActionButtonStyle())
            }

            // Kids section quick toggle (matches Android TV Settings -> Menu -> Kids)
            HStack(spacing: 20) {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Kids section")
                        .font(.system(size: 21, weight: .semibold))
                        .foregroundStyle(TVTheme.text)
                    Text("Show Kids in the left rail and on Home.")
                        .font(.system(size: 16))
                        .foregroundStyle(TVTheme.muted)
                }
                Spacer()
                HStack(spacing: 6) {
                    Button("Show") { appState.setKidsVisible(true) }
                        .buttonStyle(TVQuietSegmentButtonStyle(selected: appState.isKidsVisible))
                    Button("Hide") { appState.setKidsVisible(false) }
                        .buttonStyle(TVQuietSegmentButtonStyle(selected: !appState.isKidsVisible))
                }
                .padding(5)
                .background(TVTheme.ink, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(TVTheme.line, lineWidth: 1))
            }
            .padding(20)
            .background(TVTheme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(TVTheme.line, lineWidth: 1))

            VStack(alignment: .leading, spacing: 10) {
                ForEach(Array(keys.enumerated()), id: \.element) { idx, key in
                    let tab = TVNavTab.fromMenuKey(key)
                    let label = tab?.label(libraries: appState.libraries) ?? key
                    let icon = tab?.icon(libraries: appState.libraries) ?? "square"
                    let hidden = appState.isMenuHidden(key)

                    HStack(spacing: 16) {
                        Image(systemName: icon)
                            .font(.system(size: 20))
                            .foregroundStyle(hidden ? TVTheme.muted.opacity(0.45) : TVTheme.text)
                            .frame(width: 30)

                        Text(label)
                            .font(.system(size: 20, weight: .semibold))
                            .foregroundStyle(hidden ? TVTheme.muted.opacity(0.5) : TVTheme.text)
                            .lineLimit(1)

                        Spacer()

                        Button {
                            appState.moveMenuItem(key, delta: -1)
                        } label: {
                            Image(systemName: "arrow.up")
                        }
                        .buttonStyle(TVQuietIconButtonStyle(size: 46))
                        .disabled(idx == 0)
                        .accessibilityLabel("Move \(label) up")

                        Button {
                            appState.moveMenuItem(key, delta: 1)
                        } label: {
                            Image(systemName: "arrow.down")
                        }
                        .buttonStyle(TVQuietIconButtonStyle(size: 46))
                        .disabled(idx == keys.count - 1)
                        .accessibilityLabel("Move \(label) down")

                        if key == "home" {
                            Text("Always shown")
                                .font(.system(size: 15, design: .monospaced))
                                .foregroundStyle(TVTheme.muted)
                                .frame(width: 132)
                        } else {
                            Button(hidden ? "Hidden" : "Shown") {
                                appState.toggleMenuHidden(key)
                            }
                            .buttonStyle(TVQuietActionButtonStyle(prominent: false, active: !hidden))
                            .frame(width: 132)
                        }
                    }
                    .padding(.horizontal, 20)
                    .padding(.vertical, 12)
                    .background(TVTheme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(TVTheme.line, lineWidth: 1))
                }
            }
        }
    }

    private var profilePane: some View {
        let profiles = appState.user?.profiles ?? []
        let columns = [GridItem(.adaptive(minimum: 220, maximum: 270), spacing: 20)]
        return VStack(alignment: .leading, spacing: 28) {
            HStack(alignment: .center) {
                VStack(alignment: .leading, spacing: 6) {
                    Text("Profiles")
                        .font(.system(size: 32, weight: .bold))
                        .foregroundStyle(TVTheme.text)
                    Text("Select a profile to switch right away, or manage avatars and PIN locks below.")
                        .font(.system(size: 18))
                        .foregroundStyle(TVTheme.muted)
                }
                Spacer()
                if appState.canManageProfiles {
                    Button {
                        showAddProfileSheet = true
                    } label: {
                        Label("Add Profile", systemImage: "plus")
                    }
                    .buttonStyle(TVQuietActionButtonStyle(prominent: true))
                }
            }

            if profiles.count > 1 {
                LazyVGrid(columns: columns, alignment: .leading, spacing: 20) {
                    ForEach(profiles) { profile in
                        let isActive = profile.id == appState.activeProfileId
                        Button {
                            if !isActive {
                                appState.selectProfile(profile.id)
                            }
                        } label: {
                            TVProfileQuickCard(profile: profile, isActive: isActive)
                        }
                        .buttonStyle(TVQuietCardButtonStyle())
                    }
                }
            }

            if !profiles.isEmpty {
                VStack(alignment: .leading, spacing: 14) {
                    Text("Manage Avatars & PINs")
                        .font(.system(size: 22, weight: .semibold))
                        .foregroundStyle(TVTheme.text)
                    VStack(alignment: .leading, spacing: 10) {
                        ForEach(profiles) { profile in
                            let isActive = profile.id == appState.activeProfileId
                            HStack(spacing: 14) {
                                if profiles.count <= 1 {
                                    Circle()
                                        .fill(isActive ? TVTheme.magenta.opacity(0.24) : TVTheme.ink)
                                        .frame(width: 44, height: 44)
                                        .overlay(
                                            Circle().stroke(isActive ? TVTheme.magenta : TVTheme.line, lineWidth: 1.5)
                                        )
                                        .overlay {
                                            Text(String(profile.name.prefix(1)).uppercased())
                                                .font(.system(size: 18, weight: .bold, design: .rounded))
                                                .foregroundStyle(TVTheme.text)
                                        }
                                }
                                VStack(alignment: .leading, spacing: 3) {
                                    HStack(spacing: 8) {
                                        Text(profile.name)
                                            .font(.system(size: 20, weight: .semibold))
                                            .foregroundStyle(TVTheme.text)
                                        if isActive {
                                            Text("ACTIVE")
                                                .font(.system(size: 12, weight: .bold, design: .monospaced))
                                                .foregroundStyle(TVTheme.magenta)
                                        }
                                        if profile.isLocked {
                                            Image(systemName: "lock.fill")
                                                .font(.system(size: 13))
                                                .foregroundStyle(TVTheme.amber)
                                        }
                                    }
                                    Text(profileLevelLabel(profile.level))
                                        .font(.system(size: 15))
                                        .foregroundStyle(TVTheme.muted)
                                }
                                Spacer()
                                if appState.canManageProfiles || isActive {
                                    Button("Avatar / PIN") {
                                        managingProfile = profile
                                    }
                                    .buttonStyle(TVQuietActionButtonStyle())
                                    .accessibilityLabel("Avatar / PIN for \(profile.name)")
                                }
                            }
                            .padding(.horizontal, 18)
                            .padding(.vertical, 12)
                            .background(TVTheme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(TVTheme.line, lineWidth: 1))
                            .focusSection()
                        }
                    }

                    if appState.canManageProfiles {
                        HStack(spacing: 16) {
                            VStack(alignment: .leading, spacing: 4) {
                                Text("Skip \"Who's watching?\" on this Apple TV")
                                    .font(.system(size: 20, weight: .semibold))
                                    .foregroundStyle(TVTheme.text)
                                Text("Open straight into your last profile at launch (PIN-locked profiles still ask for PIN).")
                                    .font(.system(size: 15))
                                    .foregroundStyle(TVTheme.muted)
                            }
                            Spacer()
                            HStack(spacing: 6) {
                                Button("Off") { appState.setSkipProfilePicker(false) }
                                    .buttonStyle(TVQuietSegmentButtonStyle(selected: !appState.skipProfilePicker))
                                Button("On") { appState.setSkipProfilePicker(true) }
                                    .buttonStyle(TVQuietSegmentButtonStyle(selected: appState.skipProfilePicker))
                            }
                            .padding(5)
                            .background(TVTheme.ink, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(TVTheme.line, lineWidth: 1))
                        }
                        .padding(.horizontal, 18)
                        .padding(.vertical, 14)
                        .background(TVTheme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(TVTheme.line, lineWidth: 1))
                        .padding(.top, 4)
                        .focusSection()
                    }
                }
            }

            Divider().background(TVTheme.line)

            HStack(spacing: 16) {
                Button("Open Profile Picker") {
                    appState.openProfilePicker()
                }
                .buttonStyle(TVQuietActionButtonStyle())

                Button("Change Server") {
                    appState.changeServer()
                }
                .buttonStyle(TVQuietActionButtonStyle())

                Button("Sign Out") {
                    appState.signOut()
                }
                .buttonStyle(TVQuietActionButtonStyle(destructive: true))
            }
            // Bridge the horizontal gap to the right-aligned skip-picker controls above.
            .frame(maxWidth: .infinity, alignment: .leading)
            .focusSection()
        }
    }

    private func profileLevelLabel(_ level: Int?) -> String {
        switch level ?? 4 {
        case 0: return "Kids (G)"
        case 1: return "PG"
        case 2: return "Teen (PG-13)"
        case 3: return "R / TV-MA"
        default: return "All titles"
        }
    }

    private var usersPane: some View {
        VStack(alignment: .leading, spacing: 26) {
            HStack {
                Text("Users & Invites")
                    .font(.system(size: 32, weight: .bold))
                    .foregroundStyle(TVTheme.text)
                Spacer()
                HStack(spacing: 6) {
                    Button("1080p cap") { inviteMaxRank = 3 }
                        .buttonStyle(TVQuietSegmentButtonStyle(selected: inviteMaxRank == 3))
                    Button("4K") { inviteMaxRank = 4 }
                        .buttonStyle(TVQuietSegmentButtonStyle(selected: inviteMaxRank == 4))
                }
                .padding(4)
                .background(TVTheme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(TVTheme.line, lineWidth: 1))

                Button {
                    Task { latestInvite = await appState.createAdminInvite(maxResolutionRank: inviteMaxRank) }
                } label: {
                    Label("Invite User", systemImage: "person.badge.plus")
                }
                .buttonStyle(TVQuietActionButtonStyle(prominent: true))
            }

            if let inv = latestInvite, let origin = appState.serverOrigin {
                let url = "\(origin)/?invite=\(inv.token)"
                HStack(spacing: 28) {
                    TVQRCodeView(payload: url, size: 180)
                    VStack(alignment: .leading, spacing: 10) {
                        Text("Scan to join this server")
                            .font(.system(size: 22, weight: .bold))
                            .foregroundStyle(TVTheme.text)
                        Text("Single-use invite link:")
                            .font(.callout)
                            .foregroundStyle(TVTheme.muted)
                        Text(url)
                            .font(.system(size: 16, design: .monospaced))
                            .foregroundStyle(TVTheme.focusWhite)
                            .lineLimit(2)
                    }
                    Spacer()
                }
                .padding(24)
                .background(TVTheme.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(TVTheme.line, lineWidth: 1))
            }

            VStack(alignment: .leading, spacing: 12) {
                Text("Accounts (\(appState.adminUsers.count))")
                    .font(.system(size: 22, weight: .semibold))
                    .foregroundStyle(TVTheme.text)

                ForEach(appState.adminUsers) { u in
                    HStack(spacing: 16) {
                        VStack(alignment: .leading, spacing: 4) {
                            HStack(spacing: 10) {
                                Text(u.name)
                                    .font(.system(size: 21, weight: .semibold))
                                    .foregroundStyle(TVTheme.text)
                                Text((u.role ?? "user").uppercased())
                                    .font(.system(size: 13, weight: .bold, design: .monospaced))
                                    .foregroundStyle(u.isAdmin ? TVTheme.magenta : TVTheme.muted)
                            }
                            Text("Max quality: \(u.canPlay4K ? "4K" : "1080p") · Profiles: \(u.profiles?.count ?? 1)")
                                .font(.system(size: 16))
                                .foregroundStyle(TVTheme.muted)
                        }
                        Spacer()
                        if u.id != appState.user?.id && !u.isAdmin {
                            Button("Remove") {
                                userPendingRemoval = u
                            }
                            .buttonStyle(TVQuietActionButtonStyle(destructive: true))
                        }
                    }
                    .padding(20)
                    .background(TVTheme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(TVTheme.line, lineWidth: 1))
                }
            }
        }
        .task {
            await appState.loadAdminUsersAndInvites()
        }
    }

    private var serverPane: some View {
        VStack(alignment: .leading, spacing: 26) {
            Text("Server")
                .font(.system(size: 32, weight: .bold))
                .foregroundStyle(TVTheme.text)

            VStack(alignment: .leading, spacing: 12) {
                Text(appState.serverOrigin ?? "Not connected")
                    .font(.system(size: 22, weight: .semibold).monospaced())
                    .foregroundStyle(TVTheme.text)
                let liveLabel = appState.iptvChannels.isEmpty
                    ? (appState.iptvHasAnyChannels ? "Available" : "0")
                    : "\(appState.iptvChannels.count)"
                Text("Live TV channels: \(liveLabel) · Libraries: \(appState.libraries.count) · Watchlist: \(appState.watchlist.count)")
                    .font(.system(size: 18))
                    .foregroundStyle(TVTheme.muted)
            }
            .padding(24)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(TVTheme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(TVTheme.line, lineWidth: 1))

            HStack(spacing: 18) {
                Button("Refresh Home") {
                    Task { await appState.refreshHome() }
                }
                .buttonStyle(TVQuietActionButtonStyle(prominent: true))

                Button("Change Server") {
                    appState.changeServer()
                }
                .buttonStyle(TVQuietActionButtonStyle(destructive: true))
            }
        }
    }
}

private struct TVProfileQuickCard: View {
    let profile: TriboonProfile
    let isActive: Bool
    @Environment(\.isFocused) private var isFocused

    private var levelShort: String {
        switch profile.level ?? 4 {
        case 0: return "KIDS"
        case 1: return "PG"
        case 2: return "TEEN"
        case 3: return "R / TV-MA"
        default: return "ALL"
        }
    }

    var body: some View {
        VStack(spacing: 14) {
            ZStack(alignment: .topTrailing) {
                Circle()
                    .fill(isActive ? TVTheme.magenta.opacity(0.24) : TVTheme.ink)
                    .frame(width: 84, height: 84)
                    .overlay(
                        Circle().stroke(
                            isFocused ? TVTheme.focusWhite : (isActive ? TVTheme.magenta : TVTheme.line),
                            lineWidth: isFocused ? 3 : 2
                        )
                    )
                    .overlay {
                        Text(String(profile.name.prefix(1)).uppercased())
                            .font(.system(size: 36, weight: .bold, design: .rounded))
                            .foregroundStyle(TVTheme.text)
                    }
                if profile.isLocked {
                    Image(systemName: "lock.fill")
                        .font(.system(size: 13, weight: .bold))
                        .foregroundStyle(TVTheme.amber)
                        .padding(6)
                        .background(TVTheme.ink.opacity(0.92), in: Circle())
                        .overlay(Circle().stroke(TVTheme.amber.opacity(0.45), lineWidth: 1))
                        .offset(x: 4, y: -4)
                }
            }
            VStack(spacing: 4) {
                Text(profile.name)
                    .font(.system(size: 21, weight: .bold))
                    .foregroundStyle(TVTheme.text)
                    .lineLimit(1)
                Text(isActive ? "ACTIVE · \(levelShort)" : (profile.isLocked ? "PIN · \(levelShort)" : levelShort))
                    .font(.system(size: 13, weight: .semibold, design: .monospaced))
                    .foregroundStyle(isActive ? TVTheme.magenta : TVTheme.muted)
                    .lineLimit(1)
            }
        }
        .padding(.vertical, 22)
        .padding(.horizontal, 16)
        .frame(maxWidth: .infinity)
        .background(
            isActive ? TVTheme.magenta.opacity(0.11) : TVTheme.surface,
            in: RoundedRectangle(cornerRadius: 14, style: .continuous)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(
                    isFocused ? TVTheme.focusWhite : (isActive ? TVTheme.magenta.opacity(0.6) : TVTheme.line),
                    lineWidth: isFocused ? 3.5 : 1.5
                )
        )
        .scaleEffect(isFocused ? 1.04 : 1.0)
        .animation(.easeOut(duration: 0.14), value: isFocused)
    }
}

private extension View {
    /// Down skips short button groups that sit beside wide rows unless each group is a full-width focus section.
    func tvSettingRow() -> some View {
        frame(maxWidth: .infinity, alignment: .leading)
            .focusSection()
    }
}
