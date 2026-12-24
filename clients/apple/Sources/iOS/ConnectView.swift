import SwiftUI
import TriboonCore

struct ConnectView: View {
    @ObservedObject var session: IOSSessionController
    @State private var serverInput = ""
    @State private var isConnecting = false
    @State private var errorMessage: String?
    @State private var connecting: Task<Void, Never>?
    @State private var unprotected: String?

    private let ink = Color(red: 11 / 255, green: 8 / 255, blue: 18 / 255)
    private let surface = Color(red: 20 / 255, green: 14 / 255, blue: 30 / 255)
    private let text = Color(red: 243 / 255, green: 239 / 255, blue: 247 / 255)
    private let muted = Color(red: 155 / 255, green: 143 / 255, blue: 173 / 255)
    private let magenta = Color(red: 193 / 255, green: 59 / 255, blue: 214 / 255)

    var body: some View {
        ZStack {
            ink.ignoresSafeArea()

            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    VStack(alignment: .leading, spacing: 10) {
                        Image("TriboonWordmark")
                            .resizable()
                            .scaledToFit()
                            .frame(height: 34)
                            .accessibilityLabel("Triboon")
                        Text("Connect to your server.")
                            .font(.subheadline)
                            .foregroundStyle(text.opacity(0.76))
                    }

                    VStack(alignment: .leading, spacing: 8) {
                        Text("Server address")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(muted)

                        TextField(
                            "",
                            text: $serverInput,
                            prompt: Text(verbatim: "http://192.168.1.20:7777").foregroundColor(text.opacity(0.35))
                        )
                            .accessibilityLabel("Server address")
                            .keyboardType(.URL)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled(true)
                            .submitLabel(.go)
                            .onSubmit { submit() }
                            .padding(.horizontal, 14)
                            .frame(height: 52)
                            .background(Color.white.opacity(0.06), in: RoundedRectangle(cornerRadius: 8))
                            .overlay(
                                RoundedRectangle(cornerRadius: 8)
                                    .stroke(Color.white.opacity(0.16), lineWidth: 1)
                            )
                            .foregroundStyle(text)

                        Text(verbatim: "Example: http://192.168.1.20:7777\nor https://stream.example.com")
                            .font(.caption)
                            .foregroundStyle(muted)
                    }

                    Button(action: submit) {
                        HStack(spacing: 10) {
                            if isConnecting {
                                ProgressView()
                                    .tint(.white)
                            }
                            Text(isConnecting ? "Connecting..." : "Connect")
                                .font(.headline)
                        }
                        .frame(maxWidth: .infinity)
                        .frame(height: 52)
                        .background(magenta, in: RoundedRectangle(cornerRadius: 8))
                        .foregroundStyle(.white)
                    }
                    .disabled(isConnecting || serverInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    .opacity(isConnecting || serverInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? 0.55 : 1)

                    if session.isChangingServer {
                        Button("Back") {
                            connecting?.cancel()
                            session.isChangingServer = false
                        }
                            .font(.headline)
                            .foregroundStyle(text)
                            .frame(maxWidth: .infinity)
                            .frame(height: 44)
                    }

                    Text("Your accounts, libraries, and settings stay private on your server.")
                        .font(.caption)
                        .foregroundStyle(muted)

                    if let errorMessage {
                        Text(errorMessage)
                            .font(.footnote)
                            .foregroundStyle(Color(red: 1, green: 0.55, blue: 0.55))
                    }
                }
                .padding(26)
                .frame(maxWidth: 460)
                .background(surface.opacity(0.96), in: RoundedRectangle(cornerRadius: 12))
                .overlay(
                    RoundedRectangle(cornerRadius: 12)
                        .stroke(Color.white.opacity(0.10), lineWidth: 1)
                )
                .padding(.horizontal, 20)
                .padding(.top, 40)
                .padding(.bottom, 24)
                .frame(maxWidth: .infinity)
            }
            .scrollDismissesKeyboard(.interactively)
        }
        .unprotectedServerAlert($unprotected) { submit($0, approved: $0) }
        .onAppear {
            if serverInput.isEmpty, let saved = session.serverOrigin { serverInput = saved }
        }
    }

    private func submit() { submit(serverInput) }

    private func submit(_ candidate: String, approved: String? = nil) {
        guard !isConnecting else { return }
        errorMessage = nil
        isConnecting = true
        connecting = Task {
            do {
                try await session.connect(to: candidate, approved: approved)
            } catch let error as UnprotectedServerError {
                unprotected = error.origin
            } catch {
                errorMessage = error.localizedDescription
            }
            isConnecting = false
        }
    }
}
