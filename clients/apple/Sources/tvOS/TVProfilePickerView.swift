import SwiftUI
import TriboonCore

struct TVProfilePickerView: View {
    @ObservedObject var appState: TVAppState
    @FocusState private var focusedProfileId: String?
    @State private var pinInput: String = ""

    var body: some View {
        let profiles = appState.user?.profiles ?? []
        VStack(spacing: 42) {
            Text("Who's watching?")
                .font(.largeTitle.bold())
                .foregroundStyle(.white)

            HStack(spacing: 36) {
                ForEach(profiles) { profile in
                    Button {
                        appState.selectProfile(profile.id)
                    } label: {
                        VStack(spacing: 16) {
                            ZStack(alignment: .topTrailing) {
                                RoundedRectangle(cornerRadius: 16, style: .continuous)
                                    .fill(TVTheme.surface)
                                    .frame(width: 210, height: 210)
                                    .overlay {
                                        Text(String(profile.name.prefix(1)).uppercased())
                                            .font(.system(size: 72, weight: .bold, design: .rounded))
                                            .foregroundStyle(.white)
                                    }
                                if profile.pinSet == true {
                                    Image(systemName: "lock.fill")
                                        .font(.system(size: 18, weight: .bold))
                                        .foregroundStyle(.white.opacity(0.85))
                                        .padding(12)
                                }
                            }
                            Text(profile.name)
                                .font(.title3.weight(.semibold))
                                .foregroundStyle(.white)
                                .lineLimit(1)
                        }
                        .padding(10)
                    }
                    .buttonStyle(.card)
                    .focused($focusedProfileId, equals: profile.id)
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(TVTheme.background)
        .sheet(item: $appState.pinPromptProfile) { locked in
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
                        Task {
                            let ok = await appState.submitProfilePin(code)
                            if ok { pinInput = "" }
                        }
                    }
                    .buttonStyle(.borderedProminent)
                    Button("Cancel") {
                        pinInput = ""
                        appState.cancelProfilePin()
                    }
                    .buttonStyle(.bordered)
                }
            }
            .padding(48)
            .background(TVTheme.background)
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
