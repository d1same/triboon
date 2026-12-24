import SwiftUI
import TriboonCore

struct TVLoginView: View {
    @ObservedObject var appState: TVAppState
    @State private var usePassword = false
    @State private var qcCode: String?
    @State private var qcStatus = "Requesting Quick Connect code..."
    @State private var username = ""
    @State private var password = ""
    @State private var totpChallenge: String?
    @State private var totpCode = ""
    @State private var isBusy = false
    @State private var errorText: String?
    @State private var qcTask: Task<Void, Never>?

    private var approveURL: String {
        guard let origin = appState.serverOrigin, let code = qcCode, !code.isEmpty else { return "" }
        return "\(origin)/?approve=\(code)"
    }

    var body: some View {
        VStack(spacing: 32) {
            VStack(spacing: 12) {
                Image("TriboonWordmark")
                    .resizable()
                    .scaledToFit()
                    .frame(height: 48)
                    .accessibilityLabel("Triboon")

                if let origin = appState.serverOrigin {
                    Text(origin)
                        .font(.callout)
                        .foregroundStyle(TVTheme.muted)
                }
            }

            if !usePassword {
                HStack(alignment: .center, spacing: 64) {
                    VStack(spacing: 18) {
                        TVQRCodeView(payload: approveURL, size: 248)
                        Text("Scan with your phone")
                            .font(.headline)
                            .foregroundStyle(TVTheme.text)
                    }

                    Rectangle()
                        .fill(TVTheme.line)
                        .frame(width: 1, height: 280)

                    VStack(alignment: .leading, spacing: 20) {
                        Text("Sign in on Apple TV")
                            .font(.title2.bold())
                            .foregroundStyle(TVTheme.text)

                        Text("Scan the QR code with a signed-in phone, or enter this code under Settings → Quick Connect:")
                            .font(.callout)
                            .foregroundStyle(TVTheme.text.opacity(0.74))
                            .frame(maxWidth: 560, alignment: .leading)

                        Text(qcCode ?? "------")
                            .font(.system(size: 56, weight: .bold, design: .monospaced))
                            .tracking(12)
                            .foregroundStyle(TVTheme.text)
                            .padding(.horizontal, 34)
                            .padding(.vertical, 16)
                            .background(Color.white.opacity(0.06), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 10, style: .continuous)
                                    .stroke(TVTheme.line, lineWidth: 1)
                            )

                        Text(qcStatus)
                            .font(.footnote)
                            .foregroundStyle(TVTheme.muted)

                        HStack(spacing: 18) {
                            Button("New Code") { restartQuickConnect() }
                                .buttonStyle(TVQuietActionButtonStyle(prominent: true))
                            Button("Use Password") {
                                cancelQuickConnect()
                                usePassword = true
                            }
                            .buttonStyle(TVQuietActionButtonStyle())
                            Button("Change Server") {
                                cancelQuickConnect()
                                appState.changeServer()
                            }
                            .buttonStyle(TVQuietActionButtonStyle())
                        }
                        .padding(.top, 4)
                    }
                }
                .padding(.horizontal, 60)
                .padding(.vertical, 48)
                .background(TVTheme.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .stroke(TVTheme.line, lineWidth: 1)
                )
                .onAppear {
                    if !usePassword { restartQuickConnect() }
                }
                .onDisappear {
                    cancelQuickConnect()
                }
            } else {
                VStack(spacing: 22) {
                    Text("Sign in to your server")
                        .font(.title2.bold())
                        .foregroundStyle(TVTheme.text)

                    if totpChallenge == nil {
                        TextField("Name", text: $username)
                            .frame(maxWidth: 540)
                            .autocorrectionDisabled(true)
                        SecureField("Password", text: $password)
                            .frame(maxWidth: 540)
                        Button(isBusy ? "Signing in..." : "Sign in") {
                            Task { await submitPasswordLogin() }
                        }
                        .tint(TVTheme.magenta)
                        .disabled(isBusy || username.isEmpty || password.isEmpty)
                    } else {
                        TextField("6-digit 2FA code", text: $totpCode)
                            .frame(maxWidth: 420)
                        Button(isBusy ? "Verifying..." : "Verify 2FA") {
                            Task { await submit2FA() }
                        }
                        .tint(TVTheme.magenta)
                        .disabled(isBusy || totpCode.isEmpty)
                    }

                    HStack(spacing: 24) {
                        Button("Use Quick Connect") {
                            totpChallenge = nil
                            usePassword = false
                        }
                        Button("Change Server") {
                            cancelQuickConnect()
                            appState.changeServer()
                        }
                    }
                }
                .padding(.horizontal, 64)
                .padding(.vertical, 48)
                .background(TVTheme.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .stroke(TVTheme.line, lineWidth: 1)
                )
            }

            if let errorText {
                Text(errorText)
                    .font(.callout)
                    .foregroundStyle(Color(red: 1, green: 0.55, blue: 0.55))
            }
        }
        .padding(60)
        .onDisappear {
            cancelQuickConnect()
        }
    }

    private func cancelQuickConnect() {
        qcTask?.cancel()
        qcTask = nil
    }

    private func restartQuickConnect() {
        cancelQuickConnect()
        qcTask = Task { await startQuickConnect() }
    }

    private func startQuickConnect() async {
        guard let api = appState.api else { return }
        errorText = nil
        qcStatus = "Requesting Quick Connect code..."
        do {
            let res = try await api.createQuickConnect(deviceName: "Apple TV")
            qcCode = res.code
            qcStatus = "Waiting for approval..."
            let deadline = Date().addingTimeInterval(TimeInterval(max(120, min(res.expiresIn ?? 600, 900))))
            var consecutiveErrors = 0
            while !Task.isCancelled && !usePassword && appState.token == nil && Date() < deadline {
                try? await Task.sleep(nanoseconds: 2_000_000_000)
                if Task.isCancelled || usePassword { break }
                do {
                    let poll = try await api.pollQuickConnect(code: res.code, secret: res.secret)
                    consecutiveErrors = 0
                    if poll.status == "approved", let tok = poll.token {
                        await appState.completeSignIn(token: tok, user: poll.user)
                        return
                    }
                    if poll.status == "expired" {
                        qcStatus = "Code expired. Select New Code to try again."
                        return
                    }
                } catch {
                    consecutiveErrors += 1
                    if consecutiveErrors >= 12 {
                        qcStatus = "Connection lost. Select New Code to retry."
                        return
                    }
                }
            }
            if !Task.isCancelled && appState.token == nil {
                qcStatus = "Code expired. Select New Code to try again."
            }
        } catch {
            if Task.isCancelled || appState.noteServerAway(error) { return }
            errorText = error.localizedDescription
        }
    }

    private func submitPasswordLogin() async {
        guard let api = appState.api else { return }
        errorText = nil
        isBusy = true
        defer { isBusy = false }
        do {
            let res = try await api.login(name: username, password: password)
            if res.needsTwoFactor, let challenge = res.challenge {
                totpChallenge = challenge
                return
            }
            guard let tok = res.token else {
                errorText = res.error ?? "Sign-in failed."
                return
            }
            await appState.completeSignIn(token: tok, user: res.user)
        } catch {
            errorText = error.localizedDescription
        }
    }

    private func submit2FA() async {
        guard let api = appState.api, let challenge = totpChallenge else { return }
        errorText = nil
        isBusy = true
        defer { isBusy = false }
        do {
            let res = try await api.login2FA(challenge: challenge, code: totpCode)
            guard let tok = res.token else {
                errorText = res.error ?? "Invalid 2FA code."
                return
            }
            await appState.completeSignIn(token: tok, user: res.user)
        } catch {
            errorText = error.localizedDescription
        }
    }
}
