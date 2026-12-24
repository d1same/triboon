import SwiftUI
import TriboonCore

struct TVConnectView: View {
    @ObservedObject var appState: TVAppState
    @State private var serverInput = ""
    @State private var isConnecting = false
    @State private var errorText: String?
    @State private var connecting: Task<Void, Never>?
    @State private var unprotected: String?

    var body: some View {
        VStack(spacing: 32) {
            Image("TriboonWordmark")
                .resizable()
                .scaledToFit()
                .frame(height: 54)
                .accessibilityLabel("Triboon")

            Text("Connect to your self-hosted Triboon server\n(for example: 192.168.1.20 or https://stream.example.com).")
                .font(.callout)
                .foregroundStyle(TVTheme.text.opacity(0.74))
                .multilineTextAlignment(.center)
                .frame(maxWidth: 920)

            TextField(
                "",
                text: $serverInput,
                prompt: Text(verbatim: "http://192.168.1.20:7777")
            )
                .frame(maxWidth: 700)
                .autocorrectionDisabled(true)

            Button {
                submit()
            } label: {
                HStack(spacing: 14) {
                    if isConnecting { ProgressView().tint(TVTheme.focusDark) }
                    Text(isConnecting ? "Connecting..." : "Connect")
                }
                .frame(width: 320)
            }
            .buttonStyle(TVQuietActionButtonStyle(prominent: true))
            .disabled(isConnecting || serverInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

            if appState.isChangingServer {
                Button("Back", action: goBack)
                    .buttonStyle(TVQuietActionButtonStyle())
            }

            if let errorText {
                Text(errorText)
                    .font(.callout)
                    .foregroundStyle(Color(red: 1, green: 0.55, blue: 0.55))
            }
        }
        .padding(.horizontal, 72)
        .padding(.vertical, 56)
        .background(TVTheme.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .stroke(TVTheme.line, lineWidth: 1)
        )
        .padding(60)
        .unprotectedServerAlert($unprotected) { submit($0, approved: $0) }
        .onAppear {
            if serverInput.isEmpty, let saved = appState.serverOrigin { serverInput = saved }
        }
        .onExitCommand(perform: appState.isChangingServer ? goBack : nil)
    }

    private func goBack() {
        connecting?.cancel()
        appState.isChangingServer = false
    }

    private func submit() { submit(serverInput) }

    private func submit(_ candidate: String, approved: String? = nil) {
        guard !isConnecting else { return }
        errorText = nil
        isConnecting = true
        connecting = Task {
            do {
                try await appState.connect(to: candidate, approved: approved)
            } catch let error as UnprotectedServerError {
                unprotected = error.origin
            } catch {
                errorText = error.localizedDescription
            }
            isConnecting = false
        }
    }
}
