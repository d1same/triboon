import Network
import SwiftUI

/// What to say when the saved server does not open.
/// Same rules and words as clients/shared/connection-screen.js.
public enum TriboonConnection: String, Equatable, Sendable {
    case none
    case silent
    case starting

    /// 404 and 5xx come from a proxy or tunnel in front of a server that is not there.
    /// 401 and 403 are a sign-in matter and stay with the app. 0 means no answer at all.
    public static func serverIsAway(_ status: Int) -> Bool {
        status <= 0 || status == 404 || status >= 500
    }

    /// Triboon answers 404 and 5xx itself, for a title without a source for example, always as JSON.
    /// A proxy in front of a stopped server sends a page.
    public static func isAnswer(status: Int, contentType: String?) -> Bool {
        !serverIsAway(status) || contentType?.lowercased().contains("json") == true
    }

    /// `hasNetwork` means "a network is connected", never "the internet works": a server in the
    /// house must still open while the internet is down.
    public static func classify(hasNetwork: Bool, status: Int) -> TriboonConnection {
        if (502...504).contains(status) { return .starting }
        if status <= 0 && !hasNetwork { return .none }
        return .silent
    }

    /// The status behind a failed request, or nil when the failure is not about reaching the server.
    public static func awayStatus(of error: Error) -> Int? {
        if case let TriboonAPIError.serverError(status, _) = error {
            return serverIsAway(status) ? status : nil
        }
        let ns = error as NSError
        return ns.domain == NSURLErrorDomain && ns.code != NSURLErrorCancelled ? 0 : nil
    }

    public var title: String {
        switch self {
        case .none: return "No connection"
        case .silent: return "Can’t reach your server"
        case .starting: return "Your server isn’t ready yet"
        }
    }

    public func message(device: String) -> String {
        switch self {
        case .none:
            return "This \(device) isn’t connected to a network. Check its Wi-Fi"
                + (device == "TV" ? " or cable." : " or mobile data.")
        case .silent:
            return "This \(device) is connected, but Triboon isn’t answering. Check that your server is turned on."
        case .starting:
            return "It may still be starting. Triboon will open by itself when it’s ready."
        }
    }

    /// Asks the server for a sign of life: the HTTP status, or 0 for no answer within 8 seconds.
    public static func probe(origin: String) async -> Int {
        guard let url = URL(string: origin + "/api/server") else { return 0 }
        let request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 8)
        guard let (_, response) = try? await URLSession.shared.data(for: request, delegate: ProbeRedirects()) else { return 0 }
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        return (300..<400).contains(status) ? 0 : status
    }

    /// A Wi-Fi sign-in page that sends the app to plain http is not the server.
    private final class ProbeRedirects: NSObject, URLSessionTaskDelegate, Sendable {
        func urlSession(
            _ session: URLSession,
            task: URLSessionTask,
            willPerformHTTPRedirection response: HTTPURLResponse,
            newRequest request: URLRequest,
            completionHandler: @escaping (URLRequest?) -> Void
        ) {
            completionHandler(TriboonServerURL.isUnprotected(request.url?.absoluteString ?? "") ? nil : request)
        }
    }
}

@MainActor
private final class NetworkLink: ObservableObject {
    @Published var isConnected = true
    private let monitor = NWPathMonitor()

    init() {
        monitor.pathUpdateHandler = { [weak self] path in
            let connected = path.status != .unsatisfied
            Task { @MainActor in self?.isConnected = connected }
        }
        monitor.start(queue: DispatchQueue(label: "app.triboon.network-link"))
    }

    deinit { monitor.cancel() }
}

/// Full screen shown in place of an error page. Asks again every 10 seconds and hands over to
/// `onAnswered` once the server is back; the sign-in and the saved address are never touched.
public struct TriboonConnectionView: View {
    private struct Round: Equatable {
        var number = 0
        var now = false
    }

    private enum Step { case counting, asking, opening }

    private let origin: String
    private let failedStatus: Int
    private let onAnswered: () async -> Void
    private let onChangeServer: () -> Void

    @StateObject private var link = NetworkLink()
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var status: Int
    @State private var round = Round()
    @State private var step = Step.counting
    @State private var secondsLeft = Self.retrySeconds
    @State private var inFront = true

    private static let retrySeconds = 10
    private static let ink = Color(red: 11 / 255, green: 8 / 255, blue: 18 / 255)
    private static let bright = Color(red: 237 / 255, green: 239 / 255, blue: 243 / 255)
    private static let muted = Color(red: 155 / 255, green: 161 / 255, blue: 173 / 255)
    private static let dim = Color(red: 107 / 255, green: 110 / 255, blue: 121 / 255)

    #if os(tvOS)
    private static let device = "TV"
    private static let deviceIcon = "tv"
    private static let k: CGFloat = 2
    #else
    private static let device = "device"
    private static let deviceIcon = "iphone"
    private static let k: CGFloat = 1
    #endif

    public init(origin: String, status: Int, onAnswered: @escaping () async -> Void, onChangeServer: @escaping () -> Void) {
        self.origin = origin
        self.failedStatus = status
        self.onAnswered = onAnswered
        self.onChangeServer = onChangeServer
        _status = State(initialValue: status)
    }

    private var kind: TriboonConnection {
        TriboonConnection.classify(hasNetwork: link.isConnected, status: status)
    }

    private var whenText: String {
        switch step {
        case .counting: return "Trying again in \(secondsLeft)s"
        case .asking: return "Trying now…"
        case .opening: return "Opening Triboon…"
        }
    }

    public var body: some View {
        GeometryReader { page in
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    Image("TriboonWordmark", bundle: .main)
                        .resizable()
                        .scaledToFit()
                        .frame(height: 24 * Self.k)
                        .accessibilityLabel("Triboon")
                    path.padding(.top, 34 * Self.k)
                    Text(kind.title)
                        .font(.system(size: 30 * Self.k, weight: .bold))
                        .foregroundStyle(Self.bright)
                        .accessibilityAddTraits(.isHeader)
                        .padding(.top, 34 * Self.k)
                    Text(kind.message(device: Self.device))
                        .font(.system(size: 17 * Self.k))
                        .foregroundStyle(Self.muted)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: 640 * Self.k, alignment: .leading)
                        .padding(.top, 10 * Self.k)
                    Spacer(minLength: 28 * Self.k)
                    actions(narrow: page.size.width < 560)
                }
                .padding(24)
                .frame(maxWidth: Self.device == "TV" ? .infinity : 900)
                .frame(maxWidth: .infinity, minHeight: page.size.height, alignment: .leading)
            }
        }
        .background(Self.ink.ignoresSafeArea())
        .onAppear { inFront = scenePhase == .active }
        .task(id: round) { await run(round) }
        .onChange(of: failedStatus) { _, new in status = new }
        .onChange(of: scenePhase) { _, phase in
            let front = phase == .active
            if front && !inFront { askNow() }
            inFront = front
        }
        .onChange(of: link.isConnected) { _, connected in
            // Coming back to the front asks by itself.
            if connected && inFront { askNow() }
        }
    }

    private var path: some View {
        let kind = kind
        let reach: CGFloat = kind == .none ? 0.08 : (kind == .starting ? 1 : 0.84)
        return VStack(spacing: 8 * Self.k) {
            HStack(spacing: 14 * Self.k) {
                Image(systemName: Self.deviceIcon)
                    .font(.system(size: 28 * Self.k, weight: .light))
                    .foregroundStyle(Self.bright)
                GeometryReader { wire in
                    let width = wire.size.width
                    let middle = wire.size.height / 2
                    let moves = kind == .starting && !reduceMotion
                    ZStack {
                        Path { p in
                            p.move(to: CGPoint(x: width * reach, y: middle))
                            p.addLine(to: CGPoint(x: width, y: middle))
                        }
                        .stroke(Self.dim.opacity(0.7), style: StrokeStyle(lineWidth: 2, dash: [6, 8]))
                        Path { p in
                            p.move(to: CGPoint(x: 0, y: middle))
                            p.addLine(to: CGPoint(x: width * reach, y: middle))
                        }
                        .stroke(Self.bright, lineWidth: 2)
                        if moves {
                            TravellingDot(size: 13 * Self.k, width: width, middle: middle)
                        } else {
                            ConnectionDot(size: 13 * Self.k)
                                .position(x: width * (kind == .starting ? 0.5 : reach), y: middle)
                        }
                    }
                }
                .frame(height: 30 * Self.k)
                Image(systemName: "server.rack")
                    .font(.system(size: 26 * Self.k, weight: .light))
                    .foregroundStyle(kind == .starting ? Self.bright : Self.dim)
            }
            HStack {
                Text("This \(Self.device)")
                Spacer()
                Text("Your server")
            }
            .font(.system(size: 14 * Self.k))
            .foregroundStyle(Self.muted)
        }
        .accessibilityHidden(true)
    }

    @ViewBuilder
    private func actions(narrow: Bool) -> some View {
        let when = Text(whenText)
            .font(.system(size: 15 * Self.k).monospacedDigit())
            .foregroundStyle(Self.muted)
        let again = Button("Try again") { askNow() }
            .buttonStyle(ConnectionButtonStyle(prominent: true, wide: narrow))
        let change = Button("Change server", action: onChangeServer)
            .buttonStyle(ConnectionButtonStyle(prominent: false, wide: narrow))
        if narrow {
            VStack(spacing: 10) {
                when.padding(.bottom, 4)
                again
                change
            }
            .frame(maxWidth: .infinity)
        } else {
            HStack(spacing: 14 * Self.k) {
                again
                change
                Spacer()
                when
            }
        }
    }

    private func askNow() {
        guard step == .counting else { return }
        round = Round(number: round.number + 1, now: true)
    }

    private func run(_ current: Round) async {
        if !current.now {
            step = .counting
            secondsLeft = Self.retrySeconds
            while secondsLeft > 0 {
                do { try await Task.sleep(nanoseconds: 1_000_000_000) } catch { return }
                if inFront { secondsLeft -= 1 } // an app in the background asks nothing
            }
        }
        step = .asking
        let answer = await TriboonConnection.probe(origin: origin)
        if Task.isCancelled { return }
        if TriboonConnection.serverIsAway(answer) {
            status = answer
        } else {
            step = .opening
            await onAnswered()
            if Task.isCancelled { return }
        }
        round = Round(number: current.number + 1)
    }
}

private struct ConnectionDot: View {
    let size: CGFloat

    var body: some View {
        RoundedRectangle(cornerRadius: size * 0.23)
            .fill(Color(red: 193 / 255, green: 59 / 255, blue: 214 / 255))
            .frame(width: size, height: size)
    }
}

/// Runs along the line for as long as it is on screen.
private struct TravellingDot: View {
    let size: CGFloat
    let width: CGFloat
    let middle: CGFloat
    @State private var arrived = false

    var body: some View {
        ConnectionDot(size: size)
            .position(x: arrived ? width : 0, y: middle)
            .onAppear {
                withAnimation(.easeInOut(duration: 1.9).repeatForever(autoreverses: false)) { arrived = true }
            }
    }
}

private struct ConnectionButtonStyle: ButtonStyle {
    let prominent: Bool
    let wide: Bool

    func makeBody(configuration: Configuration) -> some View {
        Label(configuration: configuration, prominent: prominent, wide: wide)
    }

    private struct Label: View {
        let configuration: Configuration
        let prominent: Bool
        let wide: Bool
        @Environment(\.isFocused) private var isFocused

        #if os(tvOS)
        private let k: CGFloat = 2
        private let ring: CGFloat = 6
        #else
        private let k: CGFloat = 1
        private let ring: CGFloat = 0
        #endif

        var body: some View {
            let bright = Color(red: 237 / 255, green: 239 / 255, blue: 243 / 255)
            configuration.label
                .font(.system(size: 16 * k, weight: .semibold))
                .foregroundStyle(prominent ? Color(red: 17 / 255, green: 18 / 255, blue: 21 / 255) : bright)
                .frame(maxWidth: wide ? .infinity : nil)
                .padding(.horizontal, 24 * k)
                .frame(height: (wide ? 50 : 46) * k)
                .background(
                    prominent ? bright : Color(red: 28 / 255, green: 28 / 255, blue: 34 / 255),
                    in: RoundedRectangle(cornerRadius: 8 * k, style: .continuous)
                )
                .padding(isFocused ? ring : 0)
                .overlay {
                    if isFocused {
                        RoundedRectangle(cornerRadius: 11 * k, style: .continuous).stroke(bright, lineWidth: 2 * k)
                    }
                }
                .padding(isFocused ? 0 : ring)
                .opacity(configuration.isPressed ? 0.8 : 1)
                .contentShape(Rectangle())
        }
    }
}
