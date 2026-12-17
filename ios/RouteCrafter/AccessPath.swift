import Foundation
import CryptoKit

/// Only a verified login can select a library. A stored public session can also
/// reopen its last verified library offline, until it expires or is rejected.
enum AccessPath: Equatable {
    case tailscale(String)
    case google(String) // The shared public path for Google and Apple.
    case welcome
    case stay

    // Restore only the origin that actually opened this library. A configured
    // address alone (including the default on first launch) isn't a prior visit.
    static func restoredServer(last: String?, account: String?, address: String, tailLogin: String?, googleLogin: String?) -> String {
        guard let last, let account else { return "" }
        if last == publicServer { return googleLogin == account ? last : "" }
        return last == address && tailLogin == account ? last : ""
    }

    // Changing or removing the address or signing out explicitly retires that path.
    // A failed probe alone never does.
    static func configured(_ server: String, address: String, hasGoogleSession: Bool) -> Bool {
        if server == publicServer { return hasGoogleSession }
        return !server.isEmpty && server == address
    }

    static func select(tailscale: String?, google: String?, recordingOwner: String? = nil,
                       hasCurrent: Bool = false, coldGoogle: String? = nil, online: Bool = true) -> Self {
        let tailscale = online ? tailscale : nil
        let google = online ? google : nil
        // A recording has to finish in the library that started it.
        if let tailscale, recordingOwner == nil || recordingOwner == tailscale { return .tailscale(tailscale) }
        if let google, recordingOwner == nil || recordingOwner == google { return .google(google) }
        // WebKit storage belongs to the origin. Even the same login on a
        // different host cannot reopen the active map or recording offline.
        if hasCurrent { return .stay }
        if tailscale == nil, google == nil, let coldGoogle, recordingOwner == nil || recordingOwner == coldGoogle {
            return .google(coldGoogle)
        }
        return .welcome
    }

    // Count completed probe rounds, never parallel request failures. A
    // successful private probe always wins immediately, including on recovery.
    struct Failures {
        private var missedTail = false
        private var deniedGoogle = false
        mutating func confirm(_ candidate: AccessPath, onTailscale: Bool, tailConnected: Bool) -> AccessPath {
            let missed = onTailscale && !tailConnected
            defer { missedTail = missed }
            if missed && !missedTail, case .google = candidate { return .stay }
            return candidate
        }
        mutating func rejected(_ denied: Bool) -> Bool {
            defer { deniedGoogle = denied }
            return denied && deniedGoogle
        }
    }

    // Your deployment's addresses: the reverse proxy, the Tailscale Serve fallback and the public Google/Apple
    // listener. Also list their hosts in Info.plist (WKAppBoundDomains) and the entitlements (applinks).
    static let lab = "https://trails.example.com"
    static let direct = "https://your-server.example.ts.net:8443"
    static let publicServer = "https://public.example.com"

    // A custom server cannot opt itself into receiving private tracks or drafts
    // by reporting the same login as the production server.
    static func trusted(_ server: String) -> Bool {
        [lab, direct, publicServer].contains(server.lowercased())
    }

    // Only the production entrances share the original per-login files.
    static func deployment(_ server: String) -> String {
        server.isEmpty || trusted(server) ? "" : server.lowercased()
    }

    static func cacheName(login: String, deployment: String) -> String {
        if !deployment.isEmpty {
            let digest = SHA256.hash(data: Data((deployment + "\0" + login.lowercased()).utf8))
            // "~" cannot occur in either of the old cache filename encodings.
            return "cache-~" + digest.map { String(format: "%02x", $0) }.joined() + ".json"
        }
        let safe = login.lowercased().utf8.map { b -> String in
            switch b {
            case UInt8(ascii: "a")...UInt8(ascii: "z"), UInt8(ascii: "0")...UInt8(ascii: "9"), UInt8(ascii: "."), UInt8(ascii: "-"): String(UnicodeScalar(b))
            case UInt8(ascii: "@"): "_"
            default: String(format: "%%%02X", b)
            }
        }.joined()
        return "cache-\(safe).json"
    }

    static func canRetry(method: String, path: String, account: String?, alternate: String?) -> Bool {
        guard let account, account == alternate else { return false }
        return method == "GET" || (method == "PUT" && path.hasPrefix("/api/activities/") && path.split(separator: "/").count == 3)
    }
}
