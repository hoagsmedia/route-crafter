import AuthenticationServices
import Security
import WebKit

@MainActor extension PublicSignIn {
    // Keep the original Keychain service and WebKit cookie across upgrades.
    private static var key: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "RouteCrafter.Google",
         kSecAttrAccount as String: origin]
    }
    static func storedSession() -> String? {
        var query = key
        query[kSecReturnData as String] = true
        var result: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess, let data = result as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }
    static func save(_ session: String) throws {
        let attrs: [String: Any] = [kSecValueData as String: Data(session.utf8),
                                   kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]
        var status = SecItemUpdate(key as CFDictionary, attrs as CFDictionary)
        if status == errSecItemNotFound { status = SecItemAdd(key.merging(attrs) { _, new in new } as CFDictionary, nil) }
        guard status == errSecSuccess else { throw AppError.message("Could not save your sign-in to Keychain.") }
    }
    static func forget() throws {
        let status = SecItemDelete(key as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw AppError.message("Could not clear your sign-in from Keychain.") }
    }

    // Cookie updates are ordered across sign-out, another sign-in, and WebKit process restarts.
    private static var cookieUpdate: Task<Void, Never>?
    static func updateCookie(_ token: String?, in store: WKHTTPCookieStore) -> Task<Void, Never> {
        let previous = cookieUpdate
        let update = Task { @MainActor in
            await previous?.value
            if let token {
                // Parsing Set-Cookie against the response URL gives WebKit a host-only cookie.
                let age = max(0, Int(expiry(token) - Date().timeIntervalSince1970))
                let header = "__Host-rc_google=\(token); Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=\(age)"
                for cookie in HTTPCookie.cookies(withResponseHeaderFields: ["Set-Cookie": header], for: URL(string: origin)!) {
                    await store.setCookie(cookie)
                }
            } else {
                for cookie in await store.allCookies() where cookie.name == "__Host-rc_google" &&
                    cookie.domain.trimmingCharacters(in: CharacterSet(charactersIn: ".")) == URL(string: PublicSignIn.origin)?.host {
                    await store.deleteCookie(cookie)
                }
            }
        }
        cookieUpdate = update
        return update
    }
}

@MainActor final class SignInController: NSObject, ASWebAuthenticationPresentationContextProviding {
    typealias Failure = PublicSignIn.Failure
    typealias Provider = PublicSignIn.Provider
    private let apple = AppleAuthorization()
    private var browser: ASWebAuthenticationSession?
    private weak var window: UIWindow?
    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor { window ?? ASPresentationAnchor() }
    func authenticate(_ provider: Provider, invite: InviteLink?) async throws -> String {
        guard browser == nil, let anchor = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene })
            .first(where: { $0.activationState == .foregroundActive })?.keyWindow else { throw AppError.message("Open the app to sign in.") }
        window = anchor
        let verifier = try PublicSignIn.randomNonce()
        if provider == .apple {
            let credential = try await apple.authorize(in: anchor, nonce: PublicSignIn.appleHash(verifier))
            guard let data = credential.identityToken, let token = String(data: data, encoding: .utf8),
                  !token.isEmpty else { throw Failure.failed }
            let name = credential.fullName.map { PersonNameComponentsFormatter().string(from: $0) }
            let body = PublicSignIn.appleBody(identityToken: token, nonce: verifier, name: name, invite: invite)
            return try await exchange(.apple, body: body)
        }
        let start = PublicSignIn.googleStart(verifier: verifier, invite: invite)
        let code: String = try await withCheckedThrowingContinuation { continuation in
            let session = ASWebAuthenticationSession(url: start, callbackURLScheme: "routecrafter") { url, error in
                Task { @MainActor in
                    self.browser = nil
                    if let error = error as? ASWebAuthenticationSessionError, error.code == .canceledLogin {
                        continuation.resume(throwing: CancellationError()); return
                    }
                    if let error { continuation.resume(throwing: error); return }
                    do { continuation.resume(returning: try PublicSignIn.callbackCode(url)) }
                    catch { continuation.resume(throwing: error) }
                }
            }
            session.presentationContextProvider = self
            session.prefersEphemeralWebBrowserSession = false
            browser = session
            if !session.start() { browser = nil; continuation.resume(throwing: AppError.message("Could not open Google sign-in.")) }
        }
        return try await exchange(.google, body: ["code": code, "verifier": verifier])
    }

    private func exchange(_ provider: Provider, body: [String: String]) async throws -> String {
        let path = provider == .apple ? "/auth/apple/token" : "/auth/app/token"
        var request = URLRequest(url: URL(string: PublicSignIn.origin + path)!)
        request.httpMethod = "POST"
        request.httpShouldHandleCookies = false
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(body)
        let (data, response) = try await URLSession.shared.data(for: request, delegate: NoRedirectDelegate.shared)
        guard response.url == request.url else { throw Failure.failed }
        return try PublicSignIn.session(provider, status: (response as? HTTPURLResponse)?.statusCode, data: data)
    }
}
