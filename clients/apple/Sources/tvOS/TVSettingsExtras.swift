import SwiftUI
import TriboonCore

// MARK: - Profile Manage Sheet (Set/Remove PIN, Delete Profile, 20 Built-in Avatars av01–av20)

struct TVProfileManageSheet: View {
    @ObservedObject var appState: TVAppState
    let profile: TriboonProfile

    @Environment(\.dismiss) private var dismiss
    @State private var password = ""
    @State private var newPin = ""
    @State private var statusMessage: String?
    @State private var isBusy = false
    @State private var confirmDelete = false

    private static let avatarIds: [String] = (1...20).map { String(format: "av%02d", $0) }
    private static let avatarSymbols: [String] = [
        "film", "tv", "sparkles", "flame", "bolt", "moon.stars", "sun.max", "star.fill",
        "heart.fill", "music.note", "headphones", "gamecontroller", "theatermasks", "camera",
        "globe", "leaf", "pawprint", "crown", "paperplane", "rocket",
    ]
    private static let avatarColors: [Color] = [
        TVTheme.magenta, TVTheme.coral, TVTheme.amber,
        Color(red: 0.35, green: 0.65, blue: 0.98), Color(red: 0.25, green: 0.80, blue: 0.62),
        Color(red: 0.64, green: 0.45, blue: 0.96), Color(red: 0.95, green: 0.45, blue: 0.60),
        Color(red: 0.92, green: 0.68, blue: 0.24), Color(red: 0.28, green: 0.72, blue: 0.88),
        Color(red: 0.56, green: 0.82, blue: 0.36),
    ]

    var body: some View {
        ScrollView(.vertical, showsIndicators: false) {
            VStack(alignment: .leading, spacing: 26) {
                HStack {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Manage \(profile.name)")
                            .font(.system(size: 34, weight: .bold))
                            .foregroundStyle(TVTheme.text)
                        Text(profile.isLocked ? "PIN protected · Level \(profile.effectiveLevel)" : "No PIN set · Level \(profile.effectiveLevel)")
                            .font(.callout)
                            .foregroundStyle(TVTheme.muted)
                    }
                    Spacer()
                    Button("Done") { dismiss() }
                        .buttonStyle(TVQuietActionButtonStyle())
                }

                if let msg = statusMessage {
                    Text(msg)
                        .font(.callout.weight(.semibold))
                        .foregroundStyle(TVTheme.amber)
                }

                // 20 Built-in Avatars (av01–av20) synced via POST /api/me/profiles/:id/avatar
                VStack(alignment: .leading, spacing: 14) {
                    Text("Avatar")
                        .font(.system(size: 24, weight: .semibold))
                        .foregroundStyle(TVTheme.text)

                    LazyVGrid(columns: [GridItem(.adaptive(minimum: 100, maximum: 118), spacing: 14)], spacing: 14) {
                        ForEach(Array(Self.avatarIds.enumerated()), id: \.element) { idx, avId in
                            let isSel = profile.avatar == avId
                            let color = Self.avatarColors[idx % Self.avatarColors.count]
                            Button {
                                Task {
                                    isBusy = true
                                    defer { isBusy = false }
                                    do {
                                        try await appState.pickProfileAvatar(profileId: profile.id, avatar: avId)
                                        statusMessage = "Updated avatar."
                                    } catch {
                                        statusMessage = error.localizedDescription
                                    }
                                }
                            } label: {
                                VStack(spacing: 6) {
                                    ZStack {
                                        Circle()
                                            .fill(color.opacity(0.24))
                                            .frame(width: 64, height: 64)
                                        Image(systemName: Self.avatarSymbols[idx % Self.avatarSymbols.count])
                                            .font(.system(size: 26, weight: .semibold))
                                            .foregroundStyle(color)
                                    }
                                    Text(avId.uppercased())
                                        .font(.system(size: 12, weight: .bold, design: .monospaced))
                                        .foregroundStyle(isSel ? TVTheme.focusDark : TVTheme.muted)
                                }
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 12)
                            }
                            .buttonStyle(TVQuietRowButtonStyle(selected: isSel))
                            .disabled(isBusy)
                        }
                    }
                }

                if appState.canManageProfiles {
                    Divider().background(TVTheme.line)

                    VStack(alignment: .leading, spacing: 14) {
                        Text("Profile PIN & Deletion")
                            .font(.system(size: 24, weight: .semibold))
                            .foregroundStyle(TVTheme.text)
                        Text("Account password is required to change or remove a PIN, or delete a profile.")
                            .font(.system(size: 17))
                            .foregroundStyle(TVTheme.muted)

                        SecureField("Account password", text: $password)
                        SecureField("New 4–8 digit PIN (leave blank to remove)", text: $newPin)

                        HStack(spacing: 14) {
                            Button("Set / Change PIN") {
                                Task {
                                    isBusy = true
                                    defer { isBusy = false }
                                    do {
                                        try await appState.setProfilePin(profileId: profile.id, password: password, pin: newPin)
                                        statusMessage = newPin.isEmpty ? "PIN removed." : "PIN updated."
                                        newPin = ""
                                    } catch {
                                        statusMessage = error.localizedDescription
                                    }
                                }
                            }
                            .buttonStyle(TVQuietActionButtonStyle(prominent: true))
                            .disabled(isBusy || password.isEmpty || newPin.count < 4)

                            if profile.isLocked {
                                Button("Remove PIN") {
                                    Task {
                                        isBusy = true
                                        defer { isBusy = false }
                                        do {
                                            try await appState.setProfilePin(profileId: profile.id, password: password, pin: nil)
                                            statusMessage = "PIN removed."
                                        } catch {
                                            statusMessage = error.localizedDescription
                                        }
                                    }
                                }
                                .buttonStyle(TVQuietActionButtonStyle())
                                .disabled(isBusy || password.isEmpty)
                            }

                            Spacer()

                            if profile.isPrimary != true {
                                Button("Delete Profile") {
                                    confirmDelete = true
                                }
                                .buttonStyle(TVQuietActionButtonStyle(destructive: true))
                                .disabled(isBusy || password.isEmpty)
                            }
                        }
                    }
                }
            }
            .padding(48)
        }
        .background(TVTheme.ink.ignoresSafeArea())
        .alert("Delete profile?", isPresented: $confirmDelete) {
            Button("Delete", role: .destructive) {
                Task {
                    isBusy = true
                    defer { isBusy = false }
                    do {
                        try await appState.deleteProfile(id: profile.id, password: password)
                        dismiss()
                    } catch {
                        statusMessage = error.localizedDescription
                    }
                }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Delete \"\(profile.name)\" and its watch history? This cannot be undone.")
        }
    }
}

// MARK: - Trakt Settings Pane (Device Code Link + Polling + Sync Now + Unlink)

struct TVTraktSettingsPane: View {
    @ObservedObject var appState: TVAppState
    @State private var status: TraktStatusResponse?
    @State private var linkSession: TraktLinkStartResponse?
    @State private var isLoading = false
    @State private var isSyncing = false
    @State private var message: String?
    @State private var pollTask: Task<Void, Never>?

    var body: some View {
        VStack(alignment: .leading, spacing: 26) {
            Text("Trakt")
                .font(.system(size: 32, weight: .bold))
                .foregroundStyle(TVTheme.text)

            if isLoading && status == nil {
                HStack(spacing: 14) {
                    ProgressView()
                    Text("Checking Trakt status…").foregroundStyle(TVTheme.muted)
                }
            } else if let st = status {
                if !st.configured {
                    Text("Trakt is not configured by the server admin yet. Add a Trakt Client ID & Secret in the Triboon web dashboard.")
                        .font(.callout)
                        .foregroundStyle(TVTheme.muted)
                } else if st.linked {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack(spacing: 10) {
                            Circle()
                                .fill(st.broken == true ? TVTheme.amber : Color.green)
                                .frame(width: 10, height: 10)
                            Text(st.broken == true ? "Linked (needs re-linking)" : "Linked as \(st.user ?? "Trakt user")")
                                .font(.system(size: 22, weight: .bold))
                                .foregroundStyle(TVTheme.text)
                        }
                        Text("Watch progress, watched history, and watchlist sync automatically.")
                            .font(.system(size: 18))
                            .foregroundStyle(TVTheme.muted)
                    }
                    .padding(24)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(TVTheme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(TVTheme.line, lineWidth: 1))

                    HStack(spacing: 16) {
                        Button(isSyncing ? "Syncing…" : "Sync Now") {
                            Task {
                                guard let api = appState.api else { return }
                                isSyncing = true
                                defer { isSyncing = false }
                                do {
                                    _ = try await api.syncTrakt()
                                    await appState.refreshWatchRows()
                                    message = "Trakt sync completed."
                                } catch {
                                    message = error.localizedDescription
                                }
                            }
                        }
                        .buttonStyle(TVQuietActionButtonStyle(prominent: true))
                        .disabled(isSyncing)

                        Button("Unlink Trakt") {
                            Task {
                                guard let api = appState.api else { return }
                                try? await api.unlinkTrakt()
                                linkSession = nil
                                message = "Trakt unlinked."
                                await reloadStatus()
                            }
                        }
                        .buttonStyle(TVQuietActionButtonStyle(destructive: true))
                    }
                } else if let ls = linkSession {
                    VStack(alignment: .leading, spacing: 14) {
                        Text("Visit \(ls.url) on your phone or computer and enter:")
                            .font(.system(size: 20))
                            .foregroundStyle(TVTheme.muted)
                        Text(ls.userCode)
                            .font(.system(size: 52, weight: .heavy, design: .monospaced))
                            .tracking(6)
                            .foregroundStyle(TVTheme.focusWhite)
                        HStack(spacing: 12) {
                            ProgressView()
                            Text("Waiting for Trakt approval…")
                                .foregroundStyle(TVTheme.muted)
                        }
                        Button("Cancel") {
                            pollTask?.cancel()
                            pollTask = nil
                            linkSession = nil
                        }
                        .buttonStyle(TVQuietActionButtonStyle())
                    }
                    .padding(28)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(TVTheme.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(TVTheme.line, lineWidth: 1))
                } else {
                    Text("Link your personal Trakt account to sync watch history, Continue Watching, and Watchlist.")
                        .font(.system(size: 19))
                        .foregroundStyle(TVTheme.muted)
                    Button("Link Trakt Account") {
                        Task { await beginLink() }
                    }
                    .buttonStyle(TVQuietActionButtonStyle(prominent: true))
                }
            }

            if let message {
                Text(message)
                    .font(.callout.weight(.semibold))
                    .foregroundStyle(TVTheme.amber)
            }
        }
        .task {
            await reloadStatus()
        }
        .onDisappear {
            pollTask?.cancel()
            pollTask = nil
        }
    }

    private func reloadStatus() async {
        guard let api = appState.api else { return }
        isLoading = true
        defer { isLoading = false }
        status = try? await api.fetchTraktStatus()
    }

    private func beginLink() async {
        guard let api = appState.api else { return }
        message = nil
        do {
            let ls = try await api.startTraktLink()
            linkSession = ls
            let intervalNs = UInt64(max(3000, ls.intervalMs ?? 5000)) * 1_000_000
            pollTask?.cancel()
            pollTask = Task { @MainActor in
                for _ in 0..<80 {
                    try? await Task.sleep(nanoseconds: intervalNs)
                    guard !Task.isCancelled else { return }
                    guard let res = try? await api.pollTraktLink() else { continue }
                    if res.state == "linked" {
                        linkSession = nil
                        message = "Linked Trakt account\(res.user.map { " (\($0))" } ?? "")."
                        await reloadStatus()
                        return
                    } else if res.state != "pending" {
                        linkSession = nil
                        message = "Trakt link \(res.state)."
                        return
                    }
                }
            }
        } catch {
            message = error.localizedDescription
        }
    }
}

// MARK: - Live TV Group Visibility Settings Pane

struct TVLiveTVSettingsPane: View {
    @ObservedObject var appState: TVAppState

    var body: some View {
        let groups = appState.allIPTVGroupNames
        VStack(alignment: .leading, spacing: 24) {
            HStack {
                VStack(alignment: .leading, spacing: 6) {
                    Text("Live TV Groups")
                        .font(.system(size: 32, weight: .bold))
                        .foregroundStyle(TVTheme.text)
                    Text("Show or hide Live TV channel groups for your account.")
                        .font(.system(size: 18))
                        .foregroundStyle(TVTheme.muted)
                }
                Spacer()
                Button("Reload Lineup") {
                    Task { await appState.ensureIPTVChannelsLoaded(force: true) }
                }
                .buttonStyle(TVQuietActionButtonStyle())
            }

            if appState.isLoadingIPTVChannels && groups.isEmpty {
                HStack(spacing: 14) {
                    ProgressView()
                    Text("Loading channel groups…").foregroundStyle(TVTheme.muted)
                }
            } else if groups.isEmpty {
                Text("No Live TV groups found on this server.")
                    .font(.callout)
                    .foregroundStyle(TVTheme.muted)
            } else {
                LazyVStack(alignment: .leading, spacing: 10) {
                    ForEach(groups, id: \.self) { group in
                        let hidden = appState.isIPTVGroupHidden(group)
                        Button {
                            Task { await appState.toggleIPTVGroupHidden(group) }
                        } label: {
                            HStack {
                                Text(group)
                                    .font(.system(size: 20, weight: .semibold))
                                    .lineLimit(1)
                                Spacer()
                                Text(hidden ? "Hidden" : "Shown")
                                    .font(.system(size: 16, weight: .semibold, design: .monospaced))
                                    .opacity(hidden ? 0.55 : 0.95)
                            }
                            .padding(.horizontal, 22)
                            .padding(.vertical, 14)
                        }
                        .buttonStyle(TVQuietRowButtonStyle(selected: !hidden))
                    }
                }
            }
        }
        .task {
            await appState.ensureIPTVChannelsLoaded()
        }
    }
}

// MARK: - Full EPG Timeline Row (Proportional 2-Hour Grid)

struct TVLiveTimelineHeader: View {
    let windowStartMs: Double

    private static let fmt: DateFormatter = {
        let f = DateFormatter()
        f.dateFormat = "h:mm a"
        return f
    }()

    var body: some View {
        HStack(spacing: 0) {
            Text("Channel")
                .font(.system(size: 14, weight: .bold, design: .monospaced))
                .foregroundStyle(TVTheme.muted)
                .frame(width: 240, alignment: .leading)
                .padding(.leading, 18)

            ForEach(0..<4, id: \.self) { slot in
                let ms = windowStartMs + Double(slot) * 30 * 60 * 1000
                Text(slot == 0 ? "NOW" : Self.fmt.string(from: Date(timeIntervalSince1970: ms / 1000)))
                    .font(.system(size: 14, weight: .bold, design: .monospaced))
                    .foregroundStyle(slot == 0 ? TVTheme.magenta : TVTheme.muted)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.leading, 10)
            }
        }
        .padding(.vertical, 8)
    }
}

struct TVLiveTimelineRow: View {
    let channel: IPTVChannel
    let logoURL: URL?
    let programmes: [IPTVProgramme]
    let windowStartMs: Double
    let windowSpanMs: Double // default 2 hours = 7_200_000 ms

    @Environment(\.isFocused) private var isFocused

    private static let fmt: DateFormatter = {
        let f = DateFormatter()
        f.dateFormat = "h:mm"
        return f
    }()

    private var clippedProgs: [IPTVProgramme] {
        let endMs = windowStartMs + windowSpanMs
        return programmes.filter { $0.stop > windowStartMs && $0.start < endMs }
    }

    var body: some View {
        let list = clippedProgs
        HStack(spacing: 14) {
            HStack(spacing: 12) {
                if let logoURL {
                    TVCachedAsyncImage(url: logoURL, maxPixelSize: 80) { img in
                        img.resizable().scaledToFit()
                    } placeholder: {
                        Color.white.opacity(0.08)
                    }
                    .frame(width: 44, height: 34)
                    .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                }
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 5) {
                        Text(channel.name)
                            .font(.system(size: 17, weight: .bold))
                            .foregroundStyle(isFocused ? TVTheme.focusDark : TVTheme.text)
                            .lineLimit(1)
                        if channel.fav == true {
                            Image(systemName: "star.fill")
                                .font(.system(size: 11))
                                .foregroundStyle(TVTheme.amber)
                        }
                    }
                    if let grp = channel.group, !grp.isEmpty {
                        Text(grp)
                            .font(.system(size: 13))
                            .foregroundStyle(isFocused ? TVTheme.focusDark.opacity(0.65) : TVTheme.muted)
                            .lineLimit(1)
                    }
                }
            }
            .frame(width: 226, alignment: .leading)

            GeometryReader { geo in
                let totalW = max(1, geo.size.width)
                if list.isEmpty {
                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                        .fill(isFocused ? TVTheme.focusDark.opacity(0.08) : TVTheme.raise.opacity(0.5))
                        .overlay(alignment: .leading) {
                            Text("Live stream · No guide data")
                                .font(.system(size: 15))
                                .foregroundStyle(isFocused ? TVTheme.focusDark.opacity(0.7) : TVTheme.muted)
                                .padding(.horizontal, 14)
                        }
                } else {
                    ZStack(alignment: .leading) {
                        ForEach(Array(list.enumerated()), id: \.offset) { _, prog in
                            let clampedStart = max(windowStartMs, prog.start)
                            let clampedStop = min(windowStartMs + windowSpanMs, prog.stop)
                            let x = CGFloat((clampedStart - windowStartMs) / windowSpanMs) * totalW
                            let w = max(68, CGFloat((clampedStop - clampedStart) / windowSpanMs) * totalW - 4)
                            let isNow = prog.isNow

                            VStack(alignment: .leading, spacing: 3) {
                                Text(prog.title)
                                    .font(.system(size: 15, weight: isNow ? .bold : .medium))
                                    .foregroundStyle(isFocused ? TVTheme.focusDark : TVTheme.text)
                                    .lineLimit(1)
                                Text(Self.fmt.string(from: Date(timeIntervalSince1970: prog.start / 1000)))
                                    .font(.system(size: 12, design: .monospaced))
                                    .foregroundStyle(isFocused ? TVTheme.focusDark.opacity(0.65) : TVTheme.muted)
                            }
                            .padding(.horizontal, 10)
                            .padding(.vertical, 8)
                            .frame(width: w, height: 56, alignment: .leading)
                            .background(
                                isFocused
                                    ? TVTheme.focusDark.opacity(isNow ? 0.14 : 0.06)
                                    : (isNow ? TVTheme.magenta.opacity(0.22) : TVTheme.raise.opacity(0.65)),
                                in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: 7, style: .continuous)
                                    .stroke(isNow ? TVTheme.magenta.opacity(0.65) : TVTheme.subtleLine, lineWidth: 1)
                            )
                            .offset(x: x)
                        }
                    }
                }
            }
            .frame(height: 56)
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 10)
        .background(
            isFocused ? TVTheme.focusWhite : TVTheme.surface,
            in: RoundedRectangle(cornerRadius: 10, style: .continuous)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .stroke(isFocused ? TVTheme.focusWhite : TVTheme.subtleLine, lineWidth: isFocused ? 2 : 1)
        )
    }
}
