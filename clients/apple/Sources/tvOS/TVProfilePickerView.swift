import SwiftUI
import TriboonCore

struct TVProfilePickerView: View {
    @ObservedObject var appState: TVAppState
    @FocusState private var focusedProfileId: String?

    var body: some View {
        let profiles = appState.user?.profiles ?? []
        VStack(spacing: 42) {
            VStack(spacing: 18) {
                Image("TriboonWordmark")
                    .resizable()
                    .scaledToFit()
                    .frame(height: 40)
                    .accessibilityLabel("Triboon")
                Text("Who's watching?")
                    .font(.largeTitle.bold())
                    .foregroundStyle(TVTheme.text)
            }

            if profiles.isEmpty {
                VStack(spacing: 24) {
                    Text(appState.errorBanner ?? "Could not reach your Triboon server.")
                        .font(.callout)
                        .foregroundStyle(TVTheme.muted)
                        .multilineTextAlignment(.center)
                        .frame(maxWidth: 680)
                    HStack(spacing: 24) {
                        Button("Retry") {
                            Task { await appState.restoreSession() }
                        }
                        Button("Change Server") {
                            appState.changeServer()
                        }
                        Button("Sign Out", role: .destructive) {
                            appState.signOut()
                        }
                    }
                }
                .padding(.top, 20)
            } else {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 32) {
                        ForEach(profiles) { profile in
                            let isFocused = focusedProfileId == profile.id
                            Button {
                                appState.selectProfile(profile.id)
                            } label: {
                                VStack(spacing: 16) {
                                    ZStack(alignment: .topTrailing) {
                                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                                            .fill(TVTheme.surface)
                                            .frame(width: 210, height: 210)
                                            .overlay(
                                                RoundedRectangle(cornerRadius: 10, style: .continuous)
                                                    .stroke(isFocused ? TVTheme.focusWhite : TVTheme.line, lineWidth: isFocused ? 3.5 : 1)
                                            )
                                            .overlay {
                                                Text(String(profile.name.prefix(1)).uppercased())
                                                    .font(.system(size: 72, weight: .bold, design: .rounded))
                                                    .foregroundStyle(TVTheme.text)
                                            }
                                        if profile.isLocked {
                                            Image(systemName: "lock.fill")
                                                .font(.system(size: 18, weight: .bold))
                                                .foregroundStyle(.white.opacity(0.85))
                                                .padding(12)
                                        }
                                    }
                                    .scaleEffect(isFocused ? 1.04 : 1.0)
                                    .animation(.easeOut(duration: 0.14), value: isFocused)
                                    Text(profile.name)
                                        .font(.title3.weight(.semibold))
                                        .foregroundStyle(isFocused ? TVTheme.focusWhite : TVTheme.muted)
                                        .lineLimit(1)
                                }
                                .padding(10)
                            }
                            .buttonStyle(TVQuietCardButtonStyle())
                            .focused($focusedProfileId, equals: profile.id)
                        }
                    }
                    .padding(.horizontal, 60)
                    .padding(.vertical, 20)
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(TVTheme.background)
        .onExitCommand {
            // Never allow Menu/Back to bypass a PIN lock or enter an unpicked profile.
            if appState.canDismissProfilePicker {
                appState.needsProfilePick = false
            }
        }
        .sheet(item: $appState.pinPromptProfile) { locked in
            TVProfilePinSheet(appState: appState, locked: locked)
                .id(locked.id)
        }
        .onAppear {
            if profiles.contains(where: { $0.id == appState.activeProfileId }) {
                focusedProfileId = appState.activeProfileId
            } else {
                focusedProfileId = profiles.first?.id
            }
        }
    }
}

// Keep entered digits local to a single presentation, including dismissal by Menu.
struct TVProfilePinSheet: View {
    @ObservedObject var appState: TVAppState
    let locked: TriboonProfile
    @State private var pinInput = ""
    @State private var isSubmitting = false

    var body: some View {
        VStack(spacing: 28) {
            Text("Enter PIN for \(locked.name)")
                .font(.title2.bold())
                .foregroundStyle(.white)
            SecureField("PIN", text: $pinInput)
                .frame(width: 340)
            if let err = appState.pinError, !err.isEmpty {
                Text(err)
                    .font(.callout)
                    .foregroundStyle(.red)
            }
            HStack(spacing: 24) {
                Button("Unlock") {
                    let code = pinInput
                    isSubmitting = true
                    Task {
                        defer { isSubmitting = false }
                        guard appState.pinPromptProfile?.id == locked.id else { return }
                        _ = await appState.submitProfilePin(code)
                    }
                }
                .buttonStyle(TVQuietActionButtonStyle(prominent: true))
                .disabled(isSubmitting)
                Button("Cancel") { appState.cancelProfilePin() }
                    .buttonStyle(TVQuietActionButtonStyle())
            }
        }
        .padding(48)
        .background(TVTheme.background)
        .onExitCommand { appState.cancelProfilePin() }
    }
}

struct TVAddProfileSheet: View {
    @ObservedObject var appState: TVAppState
    @Environment(\.dismiss) private var dismiss

    @State private var name = ""
    @State private var level = 4
    @State private var pin = ""
    @State private var accountPassword = ""
    @State private var isBusy = false
    @State private var errorText: String?

    private let levels: [(Int, String)] = [
        (4, "All (Mature)"),
        (3, "R / TV-MA"),
        (2, "PG-13 / Teen"),
        (1, "PG / Family"),
        (0, "Kids (G)"),
    ]

    var body: some View {
        VStack(alignment: .leading, spacing: 26) {
            Text("Add Profile")
                .font(.system(size: 34, weight: .bold))
                .foregroundStyle(TVTheme.text)

            VStack(alignment: .leading, spacing: 14) {
                Text("Profile Name")
                    .font(.callout)
                    .foregroundStyle(TVTheme.muted)
                TextField("e.g. Kids, Alex, Guest", text: $name)
                    .frame(maxWidth: 580)
                    .autocorrectionDisabled(true)
            }

            VStack(alignment: .leading, spacing: 12) {
                Text("Maturity Level")
                    .font(.callout)
                    .foregroundStyle(TVTheme.muted)
                HStack(spacing: 8) {
                    ForEach(levels, id: \.0) { code, label in
                        Button(label) { level = code }
                            .buttonStyle(TVQuietSegmentButtonStyle(selected: level == code))
                    }
                }
                .padding(6)
                .background(TVTheme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(TVTheme.line, lineWidth: 1))
            }

            HStack(spacing: 28) {
                VStack(alignment: .leading, spacing: 10) {
                    Text("Optional 4-digit PIN")
                        .font(.callout)
                        .foregroundStyle(TVTheme.muted)
                    SecureField("PIN (optional)", text: $pin)
                        .frame(width: 260)
                }

                VStack(alignment: .leading, spacing: 10) {
                    Text("Account Password (if required)")
                        .font(.callout)
                        .foregroundStyle(TVTheme.muted)
                    SecureField("Password", text: $accountPassword)
                        .frame(width: 340)
                }
            }

            if let errorText {
                Text(errorText)
                    .font(.callout)
                    .foregroundStyle(Color(red: 1, green: 0.55, blue: 0.55))
            }

            HStack(spacing: 18) {
                Button(isBusy ? "Creating..." : "Create Profile") {
                    Task { await submit() }
                }
                .buttonStyle(TVQuietActionButtonStyle(prominent: true))
                .disabled(isBusy || name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

                Button("Cancel") { dismiss() }
                    .buttonStyle(TVQuietActionButtonStyle())
            }
            .padding(.top, 6)
        }
        .padding(52)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(TVTheme.ink.ignoresSafeArea())
    }

    private func submit() async {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        isBusy = true
        errorText = nil
        defer { isBusy = false }
        do {
            try await appState.createProfile(
                name: trimmed,
                level: level,
                pin: pin.isEmpty ? nil : pin,
                password: accountPassword.isEmpty ? nil : accountPassword
            )
            dismiss()
        } catch {
            errorText = error.localizedDescription
        }
    }
}
