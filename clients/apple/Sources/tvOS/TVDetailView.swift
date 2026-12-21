import SwiftUI
import TriboonCore

struct TVLocalDetailSource: Hashable {
    let libId: String
    let item: LocalItem
}

struct TVDetailView: View {
    @ObservedObject var appState: TVAppState
    let item: TMDBTitle
    let localSource: TVLocalDetailSource?

    @Environment(\.dismiss) private var dismiss
    @State private var detail: TMDBTitle?
    @State private var selectedSeason = 1
    @State private var expandedSeasonNumber: Int?
    @State private var episodes: [TMDBEpisode] = []
    @State private var localEpisodesBySeason: [Int: [LocalItem]] = [:]
    @State private var isLoadingLocalEpisodes = false
    @State private var catalogSources = CatalogSources()
    @State private var seasonRequestID = UUID()
    @State private var showSourcesSheet = false
    @State private var seasonTask: Task<Void, Never>?
    @State private var prepareTask: Task<Void, Never>?
    @FocusState private var playFocused: Bool

    init(appState: TVAppState, item: TMDBTitle, localSource: TVLocalDetailSource? = nil) {
        self.appState = appState
        self.item = item
        self.localSource = localSource
    }

    init(appState: TVAppState, localLibId: String, localItem: LocalItem) {
        self.appState = appState
        self.localSource = TVLocalDetailSource(libId: localLibId, item: localItem)
        let syntheticId = localItem.tmdbId ?? -(abs(localItem.idx) + 1)
        let yearStr = localItem.year.map { "\($0)-01-01" }
        let posterPath = (localItem.poster?.hasPrefix("/") == true) ? localItem.poster : nil
        let backdropPath = (localItem.backdrop?.hasPrefix("/") == true) ? localItem.backdrop : nil
        self.item = TMDBTitle(
            id: syntheticId,
            mediaType: localItem.isShow ? "tv" : "movie",
            title: localItem.isShow ? nil : localItem.title,
            name: localItem.isShow ? localItem.title : nil,
            overview: localItem.overview,
            posterPath: posterPath,
            backdropPath: backdropPath,
            releaseDate: localItem.isShow ? nil : yearStr,
            firstAirDate: localItem.isShow ? yearStr : nil,
            runtime: localItem.runtime.map { Int($0.rounded()) }
        )
    }

    private var shown: TMDBTitle { detail ?? item }
    private var hasRealTMDBId: Bool { item.id > 0 }

    private func sourceKey(season: Int?, episode: Int?) -> String? {
        let prefix = "\(appState.activeProfileId):\(shown.id)"
        if !shown.isTV { return "\(prefix):movie" }
        guard let season, let episode else { return nil }
        return "\(prefix):s\(season)e\(episode)"
    }

    private var activeSourceKey: String? {
        sourceKey(season: selectedSeason, episode: activeTVTargetEpisode?.episodeNumber)
    }

    private var sources: [SourceCandidate] { catalogSources.candidates(for: activeSourceKey) }
    private var isLoadingSources: Bool { catalogSources.isLoading(activeSourceKey) }
    private var isComingSoon: Bool { catalogSources.isComingSoon(activeSourceKey) }

    private var resolvedBackdropURL: URL? {
        if let bg = shown.backdropURL(size: "w1280") { return bg }
        if let loc = localSource?.item, let origin = appState.serverOrigin {
            if let b = loc.backdrop, b.hasPrefix("/") { return URL(string: "https://image.tmdb.org/t/p/w1280\(b)") }
            if let art = loc.artUrl, let u = TriboonServerURL.sanitizeMediaURL(art, baseOrigin: origin, requireSameOrigin: true) { return u }
            if let thumb = loc.thumbUrl, let u = TriboonServerURL.sanitizeMediaURL(thumb, baseOrigin: origin, requireSameOrigin: true) { return u }
        }
        return shown.posterURL(size: "w780")
    }

    private var resolvedPosterURL: URL? {
        if let p = shown.posterURL() { return p }
        guard let loc = localSource?.item, let origin = appState.serverOrigin else { return nil }
        if let art = loc.artUrl, let u = TriboonServerURL.sanitizeMediaURL(art, baseOrigin: origin, requireSameOrigin: true) { return u }
        if let thumb = loc.thumbUrl, let u = TriboonServerURL.sanitizeMediaURL(thumb, baseOrigin: origin, requireSameOrigin: true) { return u }
        return nil
    }

    private func localEpisodeItem(season: Int, episodeNumber: Int) -> LocalItem? {
        localEpisodesBySeason[season]?.first(where: { ($0.e ?? 1) == episodeNumber })
    }

    private func episodeStillURL(for ep: TMDBEpisode) -> URL? {
        if let tmdbStill = ep.stillURL(size: "w500") { return tmdbStill }
        if let locEp = localEpisodeItem(season: selectedSeason, episodeNumber: ep.episodeNumber),
           let origin = appState.serverOrigin {
            if let art = locEp.artUrl, let u = TriboonServerURL.sanitizeMediaURL(art, baseOrigin: origin, requireSameOrigin: true) { return u }
            if let thumb = locEp.thumbUrl, let u = TriboonServerURL.sanitizeMediaURL(thumb, baseOrigin: origin, requireSameOrigin: true) { return u }
        }
        return resolvedBackdropURL
    }

    private func localWatchRow(for localItem: LocalItem) -> WatchRow? {
        guard let libId = localSource?.libId else { return nil }
        return appState.watchRow(forKey: localItem.resumeKey(libId: libId))
    }

    private var movieResumeRow: WatchRow? {
        guard !shown.isTV else { return nil }
        if let loc = localSource?.item, let row = localWatchRow(for: loc), row.isResumable {
            return row
        }
        if hasRealTMDBId, let row = appState.watchRow(forKey: shown.watchKey), row.isResumable {
            return row
        }
        return nil
    }

    private var activeTVTargetEpisode: TMDBEpisode? {
        guard shown.isTV else { return nil }
        if localSource != nil, let localEps = localEpisodesBySeason[selectedSeason] {
            for locEp in localEps {
                if let row = localWatchRow(for: locEp), row.isResumable,
                   let match = episodes.first(where: { $0.episodeNumber == (locEp.e ?? 1) }) {
                    return match
                }
            }
        }
        if hasRealTMDBId,
           let res = appState.resumableEpisodeRow(forShowId: shown.id),
           res.meta?.season == selectedSeason,
           let epNum = res.meta?.episode,
           let match = episodes.first(where: { $0.episodeNumber == epNum }) {
            return match
        }
        if let firstUnwatched = episodes.first(where: { !isEpisodeWatchedForUI($0) }) {
            return firstUnwatched
        }
        return episodes.first
    }

    private func isEpisodeWatchedForUI(_ ep: TMDBEpisode) -> Bool {
        if let locEp = localEpisodeItem(season: selectedSeason, episodeNumber: ep.episodeNumber),
           localWatchRow(for: locEp)?.watched == true {
            return true
        }
        return hasRealTMDBId && appState.isEpisodeWatched(showId: shown.id, season: selectedSeason, episode: ep.episodeNumber)
    }

    private func episodeWatchRowForUI(_ ep: TMDBEpisode) -> WatchRow? {
        if let locEp = localEpisodeItem(season: selectedSeason, episodeNumber: ep.episodeNumber),
           let row = localWatchRow(for: locEp) {
            return row
        }
        guard hasRealTMDBId else { return nil }
        let key = appState.episodeWatchKey(showId: shown.id, season: selectedSeason, episode: ep.episodeNumber)
        return appState.watchRow(forKey: key)
    }

    private var tvTargetResumeRow: WatchRow? {
        guard shown.isTV, let ep = activeTVTargetEpisode else { return nil }
        guard let row = episodeWatchRowForUI(ep), row.isResumable else { return nil }
        return row
    }

    private var allSeasonEpisodesWatched: Bool {
        guard shown.isTV, !episodes.isEmpty else { return false }
        return episodes.allSatisfy { isEpisodeWatchedForUI($0) }
    }

    private func formatResumeMinutes(_ seconds: Double) -> String {
        let mins = max(1, Int((seconds / 60).rounded()))
        if mins >= 60 {
            let h = mins / 60
            let m = mins % 60
            return m > 0 ? "\(h)h \(m)m" : "\(h)h"
        }
        return "\(mins)m"
    }

    private var regularSeasons: [TMDBSeasonSummary] {
        let tmdbSeasons = (shown.seasons ?? []).filter { $0.seasonNumber > 0 }
        if localSource != nil, !localEpisodesBySeason.isEmpty {
            let localNums = localEpisodesBySeason.keys.sorted()
            return localNums.map { num in
                let localCount = localEpisodesBySeason[num]?.count ?? 0
                if let match = tmdbSeasons.first(where: { $0.seasonNumber == num }) {
                    return TMDBSeasonSummary(
                        id: match.id ?? num,
                        seasonNumber: num,
                        name: match.name,
                        episodeCount: localCount > 0 ? localCount : match.episodeCount,
                        posterPath: match.posterPath,
                        airDate: match.airDate
                    )
                }
                return TMDBSeasonSummary(
                    id: num,
                    seasonNumber: num,
                    name: "Season \(num)",
                    episodeCount: localCount,
                    posterPath: shown.posterPath,
                    airDate: nil
                )
            }
        }
        return tmdbSeasons
    }

    private var canToggleQuality: Bool {
        guard localSource == nil else { return false }
        guard appState.user?.canPlay4K ?? true else { return false }
        let has4K = sources.contains(where: \.is4K)
        let hasLower = sources.contains(where: { !$0.is4K })
        return has4K && hasLower
    }

    var body: some View {
        ZStack(alignment: .topLeading) {
            TVTheme.ink.ignoresSafeArea()

            // Right-side cinematic backdrop with lightweight foreground scrim overlays (zero offscreen alpha-mask passes)
            GeometryReader { geo in
                if let bg = resolvedBackdropURL {
                    let w = geo.size.width * 0.72
                    let h = geo.size.height * 0.76
                    TVCachedAsyncImage(url: bg, maxPixelSize: 1280) { img in
                        img.resizable()
                            .scaledToFill()
                            .frame(width: w, height: h, alignment: .top)
                            .clipped()
                            .overlay(
                                LinearGradient(
                                    stops: [
                                        .init(color: TVTheme.ink, location: 0.0),
                                        .init(color: TVTheme.ink.opacity(0.35), location: 0.28),
                                        .init(color: .clear, location: 0.62),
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
                                        .init(color: .clear, location: 0.62),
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
            }
            .ignoresSafeArea()
            .allowsHitTesting(false)

            ScrollView(.vertical, showsIndicators: false) {
                VStack(alignment: .leading, spacing: 26) {
                    heroSection
                        .padding(.horizontal, 48)

                    if shown.isTV && !regularSeasons.isEmpty {
                        seasonsSection(seasons: regularSeasons)
                    }

                    let cast = shown.topCast
                    if !cast.isEmpty {
                        castSection(cast: cast)
                    }

                    let related = shown.relatedTitles
                    if !related.isEmpty {
                        relatedSection(related: related)
                    }
                }
                .padding(.top, 22)
                .padding(.bottom, 72)
            }
        }
        .toolbar(.hidden, for: .navigationBar)
        .sheet(isPresented: $showSourcesSheet) {
            sourcesPickerSheet
                .task(id: activeSourceKey) {
                    guard sources.isEmpty, !isLoadingSources, !isComingSoon else { return }
                    await loadSources(season: shown.isTV ? selectedSeason : nil, episode: activeTVTargetEpisode?.episodeNumber)
                }
        }
        .task(id: "\(item.id)|\(localSource?.libId ?? "")|\(localSource?.item.idx ?? -1)") {
            playFocused = true
            guard let api = appState.api else { return }
            let mediaType = item.isTV ? "tv" : "movie"

            // Local Library Movie or TV Show: render exact same cinematic Detail view,
            // loading local episodes + optional TMDB enrichment without unnecessary Usenet searches.
            if let loc = localSource {
                if !item.isTV {
                    if hasRealTMDBId, let loaded = try? await api.fetchTMDBDetail(mediaType: "movie", tmdbId: item.id), !Task.isCancelled {
                        detail = loaded
                    }
                    return
                }
                isLoadingLocalEpisodes = true
                async let localEpsTask = try? api.fetchShowEpisodes(libId: loc.libId, showIdx: loc.item.idx)
                async let tmdbDetailTask: TMDBTitle? = hasRealTMDBId ? (try? await api.fetchTMDBDetail(mediaType: "tv", tmdbId: item.id)) : nil

                let (localResp, loadedDetail) = await (localEpsTask, tmdbDetailTask)
                isLoadingLocalEpisodes = false
                guard !Task.isCancelled else { return }
                if let loadedDetail { detail = loadedDetail }

                var grouped: [Int: [LocalItem]] = [:]
                for ep in (localResp ?? []) {
                    grouped[ep.s ?? 1, default: []].append(ep)
                }
                for key in grouped.keys {
                    grouped[key]?.sort { ($0.e ?? 0) < ($1.e ?? 0) }
                }
                localEpisodesBySeason = grouped

                let seasonNums = grouped.keys.sorted()
                let initialSeason: Int = {
                    if let resumeSeason = seasonNums.first(where: { s in
                        (grouped[s] ?? []).contains(where: { localWatchRow(for: $0)?.isResumable == true })
                    }) {
                        return resumeSeason
                    }
                    if hasRealTMDBId,
                       let rs = appState.resumableEpisodeRow(forShowId: item.id)?.meta?.season,
                       seasonNums.contains(rs) {
                        return rs
                    }
                    return seasonNums.first ?? 1
                }()
                selectedSeason = initialSeason
                expandedSeasonNumber = seasonNums.count <= 1 ? initialSeason : nil
                await loadSeason(initialSeason)
                return
            }

            // Standard Catalog (TMDB + Usenet)
            if !item.isTV {
                async let detailTask = try? api.fetchTMDBDetail(mediaType: mediaType, tmdbId: item.id)
                async let sourcesTask: Void = loadSources(season: nil, episode: nil)
                if let loaded = await detailTask, !Task.isCancelled {
                    detail = loaded
                }
                _ = await sourcesTask
                if !Task.isCancelled {
                    schedulePrepare(season: nil, episode: nil, resumeSeconds: movieResumeRow?.position ?? 0)
                }
                return
            }
            if let loaded = try? await api.fetchTMDBDetail(mediaType: mediaType, tmdbId: item.id), !Task.isCancelled {
                detail = loaded
                let seasons = (loaded.seasons ?? []).filter { $0.seasonNumber > 0 }
                let resumeSeason = appState.resumableEpisodeRow(forShowId: loaded.id)?.meta?.season
                let initialSeason: Int = {
                    if let rs = resumeSeason, seasons.contains(where: { $0.seasonNumber == rs }) {
                        return rs
                    }
                    return seasons.first?.seasonNumber ?? 1
                }()
                selectedSeason = initialSeason
                expandedSeasonNumber = seasons.count == 1 ? initialSeason : nil
                await loadSeason(initialSeason)
                if !Task.isCancelled, selectedSeason == initialSeason, let targetEp = activeTVTargetEpisode {
                    await loadSources(season: initialSeason, episode: targetEp.episodeNumber)
                    schedulePrepare(season: initialSeason, episode: targetEp.episodeNumber, resumeSeconds: tvTargetResumeRow?.position ?? 0)
                }
            }
        }
        .onDisappear {
            seasonTask?.cancel()
            seasonTask = nil
            prepareTask?.cancel()
            prepareTask = nil
        }
    }

    // MARK: - Hero

    private var heroSection: some View {
        VStack(alignment: .leading, spacing: 14) {
            Button {
                dismiss()
            } label: {
                Image(systemName: "chevron.left")
            }
            .buttonStyle(TVQuietIconButtonStyle(size: 42))
            .accessibilityLabel("Back")

            Group {
                if let logo = shown.logoURL(size: "w500") {
                    TVCachedAsyncImage(url: logo, maxPixelSize: 520) { img in
                        img.resizable()
                            .scaledToFit()
                            .frame(maxWidth: 480, maxHeight: 108, alignment: .leading)
                    } placeholder: {
                        titleHeading
                    }
                } else {
                    titleHeading
                }
            }
            .padding(.top, 4)

            metadataStrip

            if let overview = shown.overview, !overview.isEmpty {
                Text(overview)
                    .font(.system(size: 21, weight: .regular))
                    .foregroundStyle(TVTheme.text.opacity(0.88))
                    .lineSpacing(4)
                    .lineLimit(3)
                    .frame(maxWidth: 780, alignment: .leading)
            }

            crewLine

            actionButtons
                .padding(.top, 4)
        }
        .frame(maxWidth: 920, alignment: .leading)
    }

    private var titleHeading: some View {
        Text(shown.displayTitle)
            .font(.system(size: 56, weight: .bold))
            .foregroundStyle(TVTheme.text)
            .lineLimit(2)
    }

    private var metadataStrip: some View {
        let hasRating = (shown.voteAverage ?? 0) > 0
        var textParts: [String] = []
        if let year = shown.year {
            textParts.append(String(year))
        }
        if let runtime = shown.formattedRuntime {
            textParts.append(runtime)
        } else if shown.isTV, let n = shown.numberOfSeasons, n > 0 {
            textParts.append(n == 1 ? "1 Season" : "\(n) Seasons")
        }
        if let genres = shown.genreLine {
            textParts.append(genres)
        }

        return HStack(spacing: 14) {
            if hasRating, let rating = shown.voteAverage {
                HStack(spacing: 5) {
                    Image(systemName: "star.fill")
                        .font(.system(size: 16, weight: .bold))
                    Text(String(format: "%.1f", rating))
                        .font(.system(size: 20, weight: .bold).monospacedDigit())
                }
                .foregroundStyle(TVTheme.text)
            }

            ForEach(Array(textParts.enumerated()), id: \.offset) { idx, part in
                if hasRating || idx > 0 {
                    dotSeparator
                }
                Text(part)
                    .font(.system(size: 20, weight: .medium))
                    .foregroundStyle(TVTheme.text.opacity(idx == textParts.count - 1 ? 0.82 : 0.88))
                    .lineLimit(1)
            }

            if let cert = shown.certification {
                Text(cert)
                    .font(.system(size: 16, weight: .bold))
                    .foregroundStyle(TVTheme.text.opacity(0.9))
                    .padding(.horizontal, 9)
                    .padding(.vertical, 3)
                    .overlay(
                        RoundedRectangle(cornerRadius: 5, style: .continuous)
                            .stroke(TVTheme.text.opacity(0.42), lineWidth: 1.5)
                    )
            }

            if localSource != nil {
                Text("LOCAL")
                    .font(.system(size: 14, weight: .bold, design: .monospaced))
                    .foregroundStyle(TVTheme.amber)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 3)
                    .background(TVTheme.amber.opacity(0.14), in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 5, style: .continuous)
                            .stroke(TVTheme.amber.opacity(0.45), lineWidth: 1)
                    )
            }
        }
    }

    private var dotSeparator: some View {
        Text("·")
            .font(.system(size: 20, weight: .bold))
            .foregroundStyle(TVTheme.muted)
    }

    @ViewBuilder
    private var crewLine: some View {
        let directors = shown.directors
        let writers = shown.writers
        if !directors.isEmpty || !writers.isEmpty {
            HStack(spacing: 14) {
                if !directors.isEmpty {
                    HStack(spacing: 6) {
                        Text("Directed by")
                            .foregroundStyle(TVTheme.muted)
                        Text(directors.joined(separator: ", "))
                            .fontWeight(.semibold)
                            .foregroundStyle(TVTheme.text)
                    }
                }
                if !directors.isEmpty && !writers.isEmpty {
                    Text("·").foregroundStyle(TVTheme.muted)
                }
                if !writers.isEmpty {
                    HStack(spacing: 6) {
                        Text("Written by")
                            .foregroundStyle(TVTheme.muted)
                        Text(writers.joined(separator: ", "))
                            .fontWeight(.semibold)
                            .foregroundStyle(TVTheme.text)
                    }
                }
            }
            .font(.system(size: 18))
            .lineLimit(1)
        }
    }

    private func startPrimaryMoviePlay(resumeAt: Double, startFraction: Double = 0) {
        if let loc = localSource {
            Task { await appState.playLocalItem(libId: loc.libId, item: loc.item, resumeAt: resumeAt, startFraction: startFraction) }
            return
        }
        guard !isComingSoon else { return }
        Task {
            await appState.playCatalogMovie(
                shown,
                resumeAt: resumeAt,
                startFraction: startFraction,
                preferResolutionRank: appState.preferredQualityRank
            )
        }
    }

    private func startEpisodePlay(_ ep: TMDBEpisode, resumeAt: Double, startFraction: Double = 0) {
        if let loc = localSource, let localEp = localEpisodeItem(season: selectedSeason, episodeNumber: ep.episodeNumber) {
            let episodes = localEpisodesBySeason.values.flatMap { $0 }
            Task {
                await appState.playLocalItem(
                    libId: loc.libId, item: localEp, resumeAt: resumeAt, startFraction: startFraction,
                    episodes: episodes
                )
            }
            return
        }
        let season = selectedSeason
        guard hasRealTMDBId, (ep.seasonNumber ?? season) == season,
              !catalogSources.isComingSoon(sourceKey(season: season, episode: ep.episodeNumber)) else { return }
        Task {
            guard season == selectedSeason else { return }
            await appState.playCatalogEpisode(
                show: shown,
                season: season,
                episode: ep,
                seasonEpisodes: episodes,
                resumeAt: resumeAt,
                startFraction: startFraction,
                preferResolutionRank: appState.preferredQualityRank
            )
        }
    }

    private var actionButtons: some View {
        let inWatchlist = hasRealTMDBId && appState.isInWatchlist(shown)
        let watched = hasRealTMDBId && appState.isWatched(shown)

        return HStack(spacing: 14) {
            if localSource == nil && isComingSoon {
                Label("Coming Soon", systemImage: "calendar")
                    .foregroundStyle(TVTheme.muted)
            } else if !shown.isTV {
                let resRow = movieResumeRow
                Button {
                    startPrimaryMoviePlay(resumeAt: resRow?.position ?? 0, startFraction: resRow?.resumeFraction ?? 0)
                } label: {
                    HStack(spacing: 10) {
                        Image(systemName: "play.fill")
                        Text(resRow.map { "Resume · \(formatResumeMinutes($0.position))" } ?? "Play")
                    }
                    .frame(minWidth: resRow != nil ? 170 : 112)
                }
                .buttonStyle(TVQuietActionButtonStyle(prominent: true))
                .focused($playFocused)
                .disabled(appState.isStartingPlayback)

                if resRow != nil {
                    Button {
                        startPrimaryMoviePlay(resumeAt: 0)
                    } label: {
                        HStack(spacing: 8) {
                            Image(systemName: "arrow.counterclockwise")
                            Text("Start over")
                        }
                    }
                    .buttonStyle(TVQuietActionButtonStyle())
                    .disabled(appState.isStartingPlayback)
                }
            } else if let targetEp = activeTVTargetEpisode {
                let resRow = tvTargetResumeRow
                Button {
                    startEpisodePlay(targetEp, resumeAt: resRow?.position ?? 0, startFraction: resRow?.resumeFraction ?? 0)
                } label: {
                    HStack(spacing: 10) {
                        Image(systemName: "play.fill")
                        if let resRow {
                            Text("Resume S\(selectedSeason)E\(targetEp.episodeNumber) · \(formatResumeMinutes(resRow.position))")
                        } else {
                            Text("Play S\(selectedSeason)E\(targetEp.episodeNumber)")
                        }
                    }
                    .frame(minWidth: 165)
                }
                .buttonStyle(TVQuietActionButtonStyle(prominent: true))
                .focused($playFocused)
                .disabled(appState.isStartingPlayback)

                if resRow != nil {
                    Button {
                        startEpisodePlay(targetEp, resumeAt: 0)
                    } label: {
                        HStack(spacing: 8) {
                            Image(systemName: "arrow.counterclockwise")
                            Text("Start over")
                        }
                    }
                    .buttonStyle(TVQuietActionButtonStyle())
                    .disabled(appState.isStartingPlayback)
                }
            } else {
                Button {} label: {
                    HStack(spacing: 10) {
                        ProgressView().tint(TVTheme.focusDark)
                        Text(isLoadingLocalEpisodes ? "Loading episodes..." : "Loading...")
                    }
                }
                .buttonStyle(TVQuietActionButtonStyle(prominent: true))
                .disabled(true)
            }

            // Sources / Versions drawer button (matches screenshots/title.webp ≡ icon next to Play)
            if hasRealTMDBId && activeSourceKey != nil {
                Button {
                    showSourcesSheet = true
                } label: {
                    Image(systemName: "list.bullet")
                }
                .buttonStyle(TVQuietIconButtonStyle(active: !sources.isEmpty))
                .accessibilityLabel("Versions & Sources")
            }

            // Trailer playback via server /api/trailer/:key (yt-dlp resolved)
            if let trailer = shown.bestTrailer {
                Button {
                    Task { await appState.playTrailer(for: shown, video: trailer) }
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: "film")
                        Text("Trailer")
                    }
                }
                .buttonStyle(TVQuietActionButtonStyle())
                .disabled(appState.isStartingPlayback)
            }

            // 1080p / 4K quality selector when both classes exist (matches Android TV qToggle)
            if canToggleQuality {
                HStack(spacing: 4) {
                    Button("1080p") {
                        appState.setPreferredQualityRank(3)
                    }
                    .buttonStyle(TVQuietSegmentButtonStyle(selected: appState.preferredQualityRank == 3))

                    Button("4K") {
                        appState.setPreferredQualityRank(4)
                    }
                    .buttonStyle(TVQuietSegmentButtonStyle(selected: appState.preferredQualityRank == 4))
                }
                .padding(4)
                .background(TVTheme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(TVTheme.line, lineWidth: 1))
            }

            if hasRealTMDBId {
                Button {
                    Task { await appState.toggleWatchlist(for: shown) }
                } label: {
                    Image(systemName: inWatchlist ? "bookmark.fill" : "bookmark")
                }
                .buttonStyle(TVQuietIconButtonStyle(active: inWatchlist))
                .accessibilityLabel(inWatchlist ? "Remove from Watchlist" : "Add to Watchlist")

                Button {
                    Task { await appState.toggleWatched(for: shown) }
                } label: {
                    Image(systemName: watched ? "checkmark.circle.fill" : "checkmark")
                }
                .buttonStyle(TVQuietIconButtonStyle(active: watched))
                .accessibilityLabel(watched ? "Mark Unwatched" : "Mark Watched")
            }
        }
    }

    // MARK: - Seasons (Seasons-First Poster Grid for Multi-Season Shows)

    @ViewBuilder
    private func seasonsSection(seasons: [TMDBSeasonSummary]) -> some View {
        if seasons.count > 1 && expandedSeasonNumber == nil {
            VStack(alignment: .leading, spacing: 12) {
                Text("Seasons")
                    .font(.system(size: 24, weight: .semibold))
                    .foregroundStyle(TVTheme.text)
                    .padding(.leading, 48)

                ScrollView(.horizontal, showsIndicators: false) {
                    LazyHStack(spacing: 22) {
                        ForEach(seasons) { season in
                            Button {
                                switchSeason(season.seasonNumber)
                            } label: {
                                TVSeasonPosterCard(
                                    season: season,
                                    fallbackPosterURL: resolvedPosterURL,
                                    posterWidth: appState.posterWidth
                                )
                            }
                            .buttonStyle(TVQuietCardButtonStyle())
                        }
                    }
                    .padding(.vertical, 14)
                    .padding(.horizontal, 48)
                }
                .scrollClipDisabled()
            }
        } else {
            VStack(alignment: .leading, spacing: 16) {
                HStack(spacing: 14) {
                    if seasons.count > 1 {
                        Button {
                            expandedSeasonNumber = nil
                        } label: {
                            HStack(spacing: 8) {
                                Image(systemName: "chevron.left")
                                Text("All Seasons")
                            }
                        }
                        .buttonStyle(TVQuietActionButtonStyle())
                    }

                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 12) {
                            ForEach(seasons) { season in
                                Button(season.displayName) {
                                    switchSeason(season.seasonNumber)
                                }
                                .buttonStyle(TVQuietActionButtonStyle(prominent: false, active: selectedSeason == season.seasonNumber))
                            }
                        }
                        .padding(.vertical, 6)
                    }

                    if !episodes.isEmpty {
                        Button {
                            let markWatched = !allSeasonEpisodesWatched
                            Task {
                                await appState.markSeasonWatched(
                                    show: shown,
                                    season: selectedSeason,
                                    episodes: episodes,
                                    watched: markWatched
                                )
                            }
                        } label: {
                            HStack(spacing: 8) {
                                Image(systemName: allSeasonEpisodesWatched ? "checkmark.circle.fill" : "checkmark.circle")
                                Text(allSeasonEpisodesWatched ? "Season Watched" : "Mark Season Watched")
                            }
                        }
                        .buttonStyle(TVQuietActionButtonStyle(prominent: false, active: allSeasonEpisodesWatched))
                    }
                }
                .padding(.horizontal, 48)

                ScrollView(.horizontal, showsIndicators: false) {
                    LazyHStack(spacing: 22) {
                        ForEach(episodes) { ep in
                            let epRow = episodeWatchRowForUI(ep)
                            let epWatched = isEpisodeWatchedForUI(ep)
                            let comingSoon = localSource == nil && catalogSources.isComingSoon(sourceKey(season: selectedSeason, episode: ep.episodeNumber))
                            Button {
                                startEpisodePlay(
                                    ep,
                                    resumeAt: (epRow?.isResumable == true) ? (epRow?.position ?? 0) : 0,
                                    startFraction: (epRow?.isResumable == true) ? (epRow?.resumeFraction ?? 0) : 0
                                )
                            } label: {
                                TVLandscapeCard(
                                    title: "E\(ep.episodeNumber) · \(ep.displayName)",
                                    subtitle: comingSoon ? "Coming Soon" : (epWatched ? "Watched" : (ep.runtime.map { "\($0)m" } ?? ep.airDate)),
                                    imageURL: episodeStillURL(for: ep),
                                    progress: epRow?.isResumable == true ? epRow?.progress : (epWatched ? 1.0 : nil),
                                    cardWidth: appState.landscapeCardWidth
                                )
                            }
                            .buttonStyle(TVQuietCardButtonStyle())
                            .disabled(comingSoon)
                            .contextMenu {
                                Button {
                                    startEpisodePlay(ep, resumeAt: 0)
                                } label: {
                                    Label("Play from start", systemImage: "play.fill")
                                }
                                if hasRealTMDBId {
                                    Button {
                                        Task {
                                            await appState.toggleEpisodeWatched(show: shown, season: selectedSeason, episode: ep)
                                        }
                                    } label: {
                                        Label(epWatched ? "Mark Unwatched" : "Mark Watched", systemImage: epWatched ? "eye.slash" : "checkmark.circle")
                                    }
                                }
                            }
                        }
                    }
                    .padding(.vertical, 14)
                    .padding(.horizontal, 48)
                }
                .scrollClipDisabled()
            }
        }
    }

    // MARK: - Sources / Versions Sheet

    private var sourcesPickerSheet: some View {
        VStack(alignment: .leading, spacing: 22) {
            HStack {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Versions & Sources")
                        .font(.system(size: 32, weight: .bold))
                        .foregroundStyle(TVTheme.text)
                    Text(activeTVTargetEpisode.map { "\(shown.displayTitle) · S\(selectedSeason)E\($0.episodeNumber)" } ?? shown.displayTitle)
                        .font(.callout)
                        .foregroundStyle(TVTheme.muted)
                }
                Spacer()
                if canToggleQuality {
                    HStack(spacing: 4) {
                        Button("1080p") { appState.setPreferredQualityRank(3) }
                            .buttonStyle(TVQuietSegmentButtonStyle(selected: appState.preferredQualityRank == 3))
                        Button("4K") { appState.setPreferredQualityRank(4) }
                            .buttonStyle(TVQuietSegmentButtonStyle(selected: appState.preferredQualityRank == 4))
                    }
                    .padding(4)
                    .background(TVTheme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(TVTheme.line, lineWidth: 1))
                }
            }

            if isLoadingSources {
                HStack(spacing: 16) {
                    ProgressView()
                    Text("Loading available versions...")
                        .foregroundStyle(TVTheme.muted)
                }
                .padding(.top, 40)
            } else if isComingSoon {
                Text("Coming Soon").foregroundStyle(TVTheme.muted)
            } else if sources.isEmpty {
                Text("No versions returned right now. Press Play to auto-pick the best available stream.")
                    .font(.callout)
                    .foregroundStyle(TVTheme.muted)
                    .padding(.top, 24)
            } else {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 10) {
                        ForEach(sources) { cand in
                            let listedKey = activeSourceKey
                            Button {
                                showSourcesSheet = false
                                Task {
                                    guard let listedKey, listedKey == activeSourceKey, !isComingSoon else { return }
                                    if shown.isTV {
                                        guard let ep = activeTVTargetEpisode else { return }
                                        await appState.playCatalogEpisode(
                                            show: shown,
                                            season: selectedSeason,
                                            episode: ep,
                                            seasonEpisodes: episodes,
                                            resumeAt: tvTargetResumeRow?.position ?? 0,
                                            startFraction: tvTargetResumeRow?.resumeFraction ?? 0,
                                            pickKey: cand.pickKey
                                        )
                                    } else {
                                        await appState.playCatalogMovie(
                                            shown,
                                            resumeAt: movieResumeRow?.position ?? 0,
                                            startFraction: movieResumeRow?.resumeFraction ?? 0,
                                            pickKey: cand.pickKey
                                        )
                                    }
                                }
                            } label: {
                                VStack(alignment: .leading, spacing: 6) {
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
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(.horizontal, 22)
                                .padding(.vertical, 16)
                            }
                            .buttonStyle(TVQuietRowButtonStyle(selected: false))
                        }
                    }
                    .padding(.bottom, 40)
                }
            }
        }
        .padding(48)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(TVTheme.ink.ignoresSafeArea())
    }

    // MARK: - Cast

    private func castSection(cast: [TMDBCastMember]) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            LazyHStack(spacing: 18) {
                ForEach(cast) { person in
                    NavigationLink {
                        TVActorView(appState: appState, person: person)
                    } label: {
                        TVCastCard(person: person)
                    }
                    .buttonStyle(TVQuietCardButtonStyle())
                }
            }
            .padding(.vertical, 10)
            .padding(.horizontal, 48)
        }
        .scrollClipDisabled()
    }

    // MARK: - More Like This

    private func relatedSection(related: [TMDBTitle]) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("More like this")
                .font(.system(size: 24, weight: .semibold))
                .foregroundStyle(TVTheme.text)
                .padding(.leading, 48)

            ScrollView(.horizontal, showsIndicators: false) {
                LazyHStack(spacing: 22) {
                    ForEach(related) { rec in
                        NavigationLink {
                            TVDetailView(appState: appState, item: rec)
                        } label: {
                            TVPosterCard(
                                title: rec.displayTitle,
                                subtitle: rec.year.map(String.init),
                                imageURL: rec.posterURL(),
                                progress: nil,
                                posterWidth: appState.posterWidth,
                                rating: rec.voteAverage,
                                quietCaption: true
                            )
                        }
                        .buttonStyle(TVQuietCardButtonStyle())
                    }
                }
                .padding(.vertical, 14)
                .padding(.horizontal, 48)
            }
            .scrollClipDisabled()
        }
    }

    private func loadSeason(_ num: Int) async {
        guard !Task.isCancelled, selectedSeason == num, let api = appState.api else { return }
        let id = UUID()
        seasonRequestID = id
        if localSource != nil {
            let localEps = localEpisodesBySeason[num] ?? []
            let tmdbSeason: TMDBSeasonDetail? = hasRealTMDBId
                ? (try? await api.fetchTMDBSeason(tmdbId: item.id, season: num))
                : nil
            guard !Task.isCancelled, seasonRequestID == id, selectedSeason == num else { return }
            let tmdbByEp = Dictionary((tmdbSeason?.episodes ?? []).map { ($0.episodeNumber, $0) }, uniquingKeysWith: { first, _ in first })
            if !localEps.isEmpty {
                episodes = localEps.map { loc in
                    let epNum = loc.e ?? 1
                    let match = tmdbByEp[epNum]
                    return TMDBEpisode(
                        id: match?.id ?? -(abs(loc.idx) + 1),
                        episodeNumber: epNum,
                        seasonNumber: num,
                        name: match?.name ?? loc.epTitle ?? loc.title,
                        overview: match?.overview ?? loc.overview,
                        stillPath: match?.stillPath,
                        runtime: match?.runtime ?? loc.runtime.map { Int($0.rounded()) },
                        airDate: match?.airDate
                    )
                }
            } else if let tmdbSeason {
                episodes = tmdbSeason.episodes
            }
            return
        }
        if let season = try? await api.fetchTMDBSeason(tmdbId: item.id, season: num),
           !Task.isCancelled, seasonRequestID == id, selectedSeason == num, (season.seasonNumber ?? num) == num {
            episodes = season.episodes.filter { ($0.seasonNumber ?? num) == num }
        }
    }

    private func switchSeason(_ seasonNumber: Int) {
        prepareTask?.cancel()
        episodes = []
        selectedSeason = seasonNumber
        expandedSeasonNumber = seasonNumber
        seasonTask?.cancel()
        seasonTask = Task {
            await loadSeason(seasonNumber)
            guard !Task.isCancelled, localSource == nil, let targetEp = activeTVTargetEpisode else { return }
            await loadSources(season: seasonNumber, episode: targetEp.episodeNumber)
            schedulePrepare(season: seasonNumber, episode: targetEp.episodeNumber, resumeSeconds: tvTargetResumeRow?.position ?? 0)
        }
    }

    /// Lightweight debounced background `/api/prepare` mount warming for the stable Play target (cancelled on disappear).
    private func schedulePrepare(season: Int?, episode: Int?, resumeSeconds: Double) {
        guard !Task.isCancelled, let key = sourceKey(season: season, episode: episode),
              key == activeSourceKey, !catalogSources.isComingSoon(key) else { return }
        prepareTask?.cancel()
        guard let api = appState.api else { return }
        let targetTitle = shown.displayTitle
        let targetType = shown.isTV ? "tv" : "movie"
        let targetYear = shown.year
        let targetId = shown.id
        let pid = appState.activeProfileId
        let rank = appState.preferredQualityRank
        let maxRank = (rank == 4 && (appState.user?.canPlay4K ?? true)) ? 4 : 3
        prepareTask = Task {
            try? await Task.sleep(nanoseconds: 350_000_000)
            guard !Task.isCancelled, key == activeSourceKey, !catalogSources.isComingSoon(key) else { return }
            _ = try? await api.prepareCatalog(
                title: targetTitle,
                type: targetType,
                year: targetYear,
                tmdbId: targetId,
                season: season,
                episode: episode,
                profileId: pid,
                resumeSeconds: resumeSeconds,
                preferResolutionRank: rank,
                maxResolutionRank: maxRank
            )
        }
    }

    private func loadSources(season: Int?, episode: Int?) async {
        guard let api = appState.api, !Task.isCancelled,
              let key = sourceKey(season: season, episode: episode),
              key == activeSourceKey, !catalogSources.isLoading(key) else { return }
        let request = catalogSources.begin(key)
        let res = try? await api.searchSources(
            title: shown.displayTitle,
            type: shown.isTV ? "tv" : "movie",
            year: shown.year,
            tmdbId: shown.id,
            season: season,
            episode: episode
        )
        catalogSources.finish(request, response: !Task.isCancelled && activeSourceKey == key ? res : nil)
    }
}

/// 2:3 Quiet Graphite Season poster card matching `.seasonCard` in `web/index.html`.
private struct TVSeasonPosterCard: View {
    let season: TMDBSeasonSummary
    let fallbackPosterURL: URL?
    var posterWidth: CGFloat = 230

    @Environment(\.isFocused) private var isFocused

    private var posterHeight: CGFloat { posterWidth * 1.5 }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ZStack {
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(TVTheme.raise)
                    .frame(width: posterWidth, height: posterHeight)

                if let url = season.posterURL() ?? fallbackPosterURL {
                    TVCachedAsyncImage(url: url, maxPixelSize: posterHeight * 1.5) { img in
                        img.resizable().scaledToFill()
                    } placeholder: {
                        Color.clear
                    }
                    .frame(width: posterWidth, height: posterHeight)
                    .clipped()
                    .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                } else {
                    Image(systemName: "tv")
                        .font(.system(size: 40))
                        .foregroundStyle(TVTheme.muted.opacity(0.45))
                }
            }
            .overlay(alignment: .topLeading) {
                if let eps = season.episodeCount, eps > 0 {
                    Text("\(eps)")
                        .font(.system(size: 14, weight: .bold).monospacedDigit())
                        .foregroundStyle(TVTheme.amber)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 4)
                        .background(Color.black.opacity(0.78), in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                        .padding(10)
                }
            }
            .overlay(alignment: .bottomLeading) {
                if let yr = season.year {
                    Text(yr)
                        .font(.system(size: 13, weight: .semibold).monospacedDigit())
                        .foregroundStyle(TVTheme.text.opacity(0.9))
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(Color.black.opacity(0.78), in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 5, style: .continuous).stroke(TVTheme.line, lineWidth: 1))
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
                Text(season.displayName)
                    .font(.system(size: 19, weight: .semibold))
                    .foregroundStyle(TVTheme.text)
                    .lineLimit(1)
                    .frame(width: posterWidth, alignment: .leading)
                if let eps = season.episodeCount, eps > 0 {
                    Text(eps == 1 ? "1 episode" : "\(eps) episodes")
                        .font(.system(size: 14, weight: .medium, design: .monospaced))
                        .foregroundStyle(TVTheme.muted)
                        .lineLimit(1)
                        .frame(width: posterWidth, alignment: .leading)
                }
            }
        }
    }
}

private struct TVCastCard: View {
    let person: TMDBCastMember
    @Environment(\.isFocused) private var isFocused

    private let width: CGFloat = 148
    private let height: CGFloat = 192

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ZStack {
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(TVTheme.raise)
                    .frame(width: width, height: height)

                if let url = person.profileURL(size: "w300") {
                    TVCachedAsyncImage(url: url, maxPixelSize: 320) { img in
                        img.resizable()
                            .scaledToFill()
                            .frame(width: width, height: height, alignment: .top)
                            .clipped()
                            .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                    } placeholder: {
                        personPlaceholder
                    }
                } else {
                    personPlaceholder
                }
            }
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .stroke(isFocused ? TVTheme.focusWhite : TVTheme.subtleLine, lineWidth: isFocused ? 3 : 1)
            )
            .scaleEffect(isFocused ? 1.03 : 1.0)
            .animation(.easeOut(duration: 0.14), value: isFocused)

            VStack(alignment: .leading, spacing: 2) {
                Text(person.name)
                    .font(.system(size: 17, weight: .semibold))
                    .foregroundStyle(TVTheme.text)
                    .lineLimit(1)
                    .frame(width: width, alignment: .leading)
                if let role = person.character, !role.isEmpty {
                    Text(role)
                        .font(.system(size: 14, weight: .regular))
                        .foregroundStyle(TVTheme.muted)
                        .lineLimit(1)
                        .frame(width: width, alignment: .leading)
                }
            }
        }
    }

    private var personPlaceholder: some View {
        Image(systemName: "person.fill")
            .font(.system(size: 46))
            .foregroundStyle(TVTheme.muted.opacity(0.45))
    }
}
