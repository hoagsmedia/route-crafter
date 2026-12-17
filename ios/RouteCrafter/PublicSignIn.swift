import Foundation
import CryptoKit
import Security

struct AuthSession: Decodable {
    struct User: Decodable { var login: String; var name: String?; var email: String? }
    var ok: Bool
    var auth: String
    var owner: Bool?
    var user: User?
    /// The server's canonical address (its first configured public origin).
    var origin: String?

    func accepts(publicServer: Bool) -> Bool {
        ok && (publicServer ? ["google", "apple"] : ["tailscale", "development"]).contains(auth)
    }

    func grantsOwnership(to account: String?, publicServer: Bool) -> Bool {
        guard owner == true, let account, !account.isEmpty, accepts(publicServer: publicServer) else { return false }
        return user?.login.lowercased() == account
    }
}

struct InviteLink: Identifiable, Equatable {
    let token: String
    var id: String { token }

    init?(_ url: URL) {
        guard PublicSignIn.matches(url), url.query == nil, url.fragment == nil else { return nil }
        let path = url.path(percentEncoded: true)
        guard path.hasPrefix("/invite/") else { return nil }
        let value = String(path.dropFirst("/invite/".count))
        guard value.utf8.count == 43, value.range(of: #"^[A-Za-z0-9_-]+$"#, options: .regularExpression) != nil else { return nil }
        token = value
    }
}

enum PublicSignIn {
    static let origin = AccessPath.publicServer
    static func matches(_ url: URL?) -> Bool {
        guard let url else { return false }
        return url.scheme?.lowercased() == "https" && url.host?.lowercased() == URL(string: origin)?.host
            && (url.port ?? 443) == 443 && url.user == nil && url.password == nil
    }

    static func expiry(_ token: String) -> TimeInterval {
        let parts = token.split(separator: ".")
        return parts.count == 5 ? (Double(parts[2]) ?? 0) / 1000 : 0
    }

    enum Failure: String, Error {
        case invitedOnly, appleInvitedOnly, changed, limited, failed

        var message: String {
            switch self {
            case .invitedOnly: "This Google account isn't invited."
            case .appleInvitedOnly: "This account isn't invited."
            case .changed: "Use the original Google account."
            case .limited: "Too many attempts. Try again in a minute."
            case .failed: "Sign-in didn't finish."
            }
        }
    }

    // For Google, only the signed-in callback reports invitation status.
    static func checkStatus(_ status: Int?) throws {
        if status == 429 { throw Failure.limited }
        guard status == 200 else { throw Failure.failed }
    }

    /// A non-member's signed, 15-minute request to join, from the server's not-invited reply.
    struct JoinRequest: Error, Equatable {
        let token: String
        let name: String?
        let provider: Provider
    }

    static func joinRequest(_ provider: Provider, status: Int?, data: Data) -> JoinRequest? {
        struct Denial: Decodable { let outcome: String; let request: String?; let name: String? }
        guard status == 403, let denial = try? JSONDecoder().decode(Denial.self, from: data), denial.outcome == "invitedOnly",
              let token = denial.request, token.utf8.count <= 2048,
              token.range(of: #"^[A-Za-z0-9_-]+\.[a-f0-9]{64}$"#, options: .regularExpression) != nil else { return nil }
        let name = denial.name.map { String($0.trimmingCharacters(in: .whitespacesAndNewlines).prefix(60)) }
        return JoinRequest(token: token, name: name?.isEmpty == false ? name : nil, provider: provider)
    }

    /// The body of a request to join: the token, the name (at most 60 characters) and an optional note (at most 280).
    static func requestBody(_ request: JoinRequest, name: String, note: String) -> [String: String] {
        var body = ["request": request.token]
        let name = String(name.trimmingCharacters(in: .whitespacesAndNewlines).prefix(60))
        let note = String(note.trimmingCharacters(in: .whitespacesAndNewlines).prefix(280))
        if !name.isEmpty { body["name"] = name }
        if !note.isEmpty { body["note"] = note }
        return body
    }

    enum Provider: String, Decodable {
        case apple, google
        var title: String { self == .apple ? "Apple" : "Google" }
    }

    static func base64URL(_ data: Data) -> String {
        data.base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }

    static func randomNonce() throws -> String {
        var bytes = [UInt8](repeating: 0, count: 32)
        guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else { throw Failure.failed }
        return base64URL(Data(bytes))
    }

    static func appleHash(_ nonce: String) -> String {
        SHA256.hash(data: Data(nonce.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    static func googleStart(verifier: String, invite: InviteLink?) -> URL {
        let challenge = base64URL(Data(SHA256.hash(data: Data(verifier.utf8))))
        var components = URLComponents(string: origin + "/auth/google/start")!
        // requests=1: a non-member's callback carries a code that exchanges for a request-to-join token.
        components.queryItems = [.init(name: "app", value: "1"), .init(name: "app_challenge", value: challenge), .init(name: "requests", value: "1")]
        if let invite { components.queryItems?.append(.init(name: "invite", value: invite.token)) }
        return components.url!
    }

    static func appleBody(identityToken: String, nonce: String, name: String?, invite: InviteLink?) -> [String: String] {
        var body = ["identityToken": identityToken, "nonce": nonce]
        if let name = name?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty { body["name"] = name }
        body["invite"] = invite?.token
        return body
    }

    /// The code from Google's app callback. A member's is `?code=…`; a non-member's (this app asked with requests=1) is
    /// `?error=invitedOnly&code=…` and exchanges for a request-to-join token. Anything else is its error.
    static func callbackCode(_ url: URL?) throws -> String {
        guard let url, url.scheme == "routecrafter", url.host == "signed-in", url.path.isEmpty,
              url.user == nil, url.password == nil, url.port == nil, url.fragment == nil,
              let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems,
              (1...2).contains(items.count), Set(items.map(\.name)).count == items.count else { throw Failure.failed }
        let error = items.first { $0.name == "error" }?.value
        let code = items.first { $0.name == "code" }?.value
            .flatMap { $0.range(of: #"^[A-Za-z0-9_-]{43}$"#, options: .regularExpression) != nil ? $0 : nil }
        if let error, !(error == "invitedOnly" && code != nil && items.count == 2) {
            if error == "cancelled" { throw CancellationError() }
            throw items.count == 1 ? (Failure(rawValue: error) ?? .failed) : Failure.failed
        }
        guard let code, items.count == (error == nil ? 1 : 2) else { throw Failure.failed }
        return code
    }

    static func session(_ provider: Provider, status: Int?, data: Data) throws -> String {
        struct Reply: Decodable { let session: String }
        if let request = joinRequest(provider, status: status, data: data) { throw request }
        if provider == .apple {
            struct Denial: Decodable { let outcome: String }
            if status == 403, (try? JSONDecoder().decode(Denial.self, from: data))?.outcome == "invitedOnly" {
                throw Failure.appleInvitedOnly
            }
            guard status == 200 else { throw Failure.failed }
        } else {
            try checkStatus(status)
        }
        guard let reply = try? JSONDecoder().decode(Reply.self, from: data),
              reply.session.range(of: #"^v2\.[A-Za-z0-9_-]+\.[0-9]+\.[0-9]+\.[0-9a-f]{64}$"#, options: .regularExpression) != nil,
              Self.expiry(reply.session) > Date().timeIntervalSince1970 else {
            throw Failure.failed
        }
        return reply.session
    }
}
