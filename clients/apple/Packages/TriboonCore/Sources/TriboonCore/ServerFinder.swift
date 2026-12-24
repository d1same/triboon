import Foundation
import SwiftUI

/// The server answers, but only over plain http from outside the home. Needs a yes from the person
/// before anything is saved or a password is sent.
public struct UnprotectedServerError: Error, Equatable, Sendable {
    public let origin: String
}

/// The apps let iOS and tvOS open any http address (see `NSAppTransportSecurity` in Info.plist), so
/// these rules are the only guard. Both apps save an address only after it went through
/// `TriboonAPIClient.findServer`: a saved address is one the person agreed to.
extension TriboonServerURL {
    /// The addresses to try for what was typed, best first. A protected address goes before a plain
    /// one for a name on the internet. A typed `https://` never becomes `http://`, and home
    /// addresses keep their one plain address.
    public static func candidates(_ raw: String) throws -> [String] {
        let plain = try normalizeServer(raw)
        guard isUnprotected(plain),
              let url = URLComponents(string: plain),
              let host = url.host,
              !isNumeric(host) // nobody has a certificate for a bare number
        else { return [plain] }
        let hasScheme = raw.contains("://")
        if hasScheme { return url.port == nil ? [canonicalOrigin(scheme: "https", host: host, port: nil), plain] : [plain] }
        // The default port is ours, not something the person typed.
        let typedPort = raw.trimmingCharacters(in: .whitespacesAndNewlines).contains(":") ? url.port : nil
        return [canonicalOrigin(scheme: "https", host: host, port: typedPort), plain]
    }

    /// Plain http to a server outside the home. Same ranges as the Android app.
    public static func isUnprotected(_ origin: String) -> Bool {
        guard origin.lowercased().hasPrefix("http:") else { return false }
        guard let url = URLComponents(string: origin) else { return true } // unreadable: ask
        return !isHomeHost(url.host ?? "")
    }

    /// Decided from the text alone, never by a name lookup: whoever runs the network answers those.
    static func isHomeHost(_ raw: String) -> Bool {
        let host = bare(raw)
        if host.isEmpty { return false }
        if let v4 = bytes(host, AF_INET, 4) {
            // 010.0.0.1 is 10.0.0.1 here and 8.0.0.1 to the part of the system that connects.
            return isHomeIPv4(v4) && v4.map(String.init).joined(separator: ".") == host
        }
        if let v6 = bytes(host, AF_INET6, 16) {
            if v6 == Array(repeating: 0, count: 15) + [1] { return true } // ::1
            if v6[0] & 0xfe == 0xfc { return true } // fc00::/7
            if v6[0] == 0xfe && v6[1] & 0xc0 == 0x80 { return true } // fe80::/10
            let mapped = Array(repeating: UInt8(0), count: 10) + [0xff, 0xff]
            return Array(v6[0..<12]) == mapped && isHomeIPv4(Array(v6[12...]))
        }
        if isNumeric(host) { return false } // 3232235777, 0x7f000001 and the like
        // Some other alphabets have a dot of their own, which the system reads as a normal one.
        if !host.contains(".") { return host.allSatisfy(\.isASCII) }
        let name = host.hasSuffix(".") ? String(host.dropLast()) : host
        return name == "localhost" || [".local", ".lan", ".home.arpa"].contains { name.hasSuffix($0) }
    }

    private static func isHomeIPv4(_ b: [UInt8]) -> Bool {
        switch (b[0], b[1]) {
        case (10, _), (127, _), (169, 254), (192, 168): return true
        case (172, 16...31): return true
        case (100, 64...127): return true // Tailscale and other private overlays
        default: return false
        }
    }

    /// An IP address, or a number some systems read as one.
    private static func isNumeric(_ raw: String) -> Bool {
        let host = bare(raw)
        return host.contains(":") || host.split(separator: ".").allSatisfy { part in
            part.hasPrefix("0x") ? part.dropFirst(2).allSatisfy(\.isHexDigit) : part.allSatisfy(\.isNumber)
        }
    }

    private static func bare(_ raw: String) -> String {
        raw.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
    }

    private static func bytes(_ host: String, _ family: Int32, _ count: Int) -> [UInt8]? {
        var out = [UInt8](repeating: 0, count: count)
        return inet_pton(family, host, &out) == 1 ? out : nil
    }
}

extension TriboonAPIClient {
    /// Finds the server behind what was typed. Throws `UnprotectedServerError` when it only answers
    /// over plain http from outside the home, unless that exact address is
    /// `approved` (the person just said yes) or `saved` (they did so before).
    public static func findServer(
        _ typed: String,
        approved: String? = nil,
        saved: String? = nil,
        session: URLSession? = nil
    ) async throws -> (origin: String, info: TriboonServerInfo) {
        let typedOrigin = try TriboonServerURL.normalizeServer(typed)
        let origins = typedOrigin == approved ? [typedOrigin] : try TriboonServerURL.candidates(typed)
        var failure: Error = TriboonAPIError.notTriboonServer
        for (index, origin) in origins.enumerated() {
            do {
                // A closed door on the protected address must not hold up the plain one for long.
                let info = try await TriboonAPIClient(baseOrigin: origin, session: session)
                    .verifyServer(timeout: index == origins.count - 1 ? 15 : 6)
                if TriboonServerURL.isUnprotected(origin) && origin != approved && origin != saved {
                    throw UnprotectedServerError(origin: origin)
                }
                return (origin, info)
            } catch let error as UnprotectedServerError {
                throw error
            } catch {
                try Task.checkCancellation()
                // An address that answered says more than one that stayed silent.
                if index == 0 || (error is TriboonAPIError && !(failure is TriboonAPIError)) { failure = error }
            }
        }
        throw failure
    }
}

extension View {
    /// Asks before a plain http connection from outside the home.
    public func unprotectedServerAlert(_ origin: Binding<String?>, connect: @escaping (String) -> Void) -> some View {
        #if os(tvOS)
        let yes = "Connect" // anything longer is cut off
        #else
        let yes = "Connect anyway"
        #endif
        return alert(
            "This connection isn’t protected",
            isPresented: Binding(get: { origin.wrappedValue != nil }, set: { if !$0 { origin.wrappedValue = nil } }),
            presenting: origin.wrappedValue
        ) { address in
            Button(yes) { connect(address) }
            Button("Cancel", role: .cancel) {}
        } message: { address in
            Text(verbatim: "\(address)\n\nOthers on the network could see your password and what you watch. Use an https:// address if your server has one.")
        }
    }
}
