import XCTest
@testable import RouteCrafter

final class PublicSignInTests: XCTestCase {
    func testNonceAndAppleDigest() throws {
        let nonce = try PublicSignIn.randomNonce()
        XCTAssertEqual(nonce.utf8.count, 43)
        XCTAssertNotEqual(nonce, try PublicSignIn.randomNonce())
        XCTAssertEqual(PublicSignIn.appleHash("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
    }

    func testAppleDenialRequiresStatusAndOutcome() {
        let denied = Data(#"{"outcome":"invitedOnly"}"#.utf8)
        for (status, body, message) in [(403, denied, "This account isn't invited."),
                                        (403, Data(), "Sign-in didn't finish."),
                                        (429, denied, "Sign-in didn't finish."),
                                        (200, denied, "Sign-in didn't finish.")] {
            XCTAssertThrowsError(try PublicSignIn.session(.apple, status: status, data: body)) {
                XCTAssertEqual(($0 as? PublicSignIn.Failure)?.message, message)
            }
        }
    }

    func testBothProvidersRequireAnUnexpiredV2Session() throws {
        let token = "v2.YXBwbGU.4102444800000.1." + String(repeating: "a", count: 64)
        func body(_ session: String) throws -> Data { try JSONEncoder().encode(["session": session]) }
        for provider in [PublicSignIn.Provider.apple, .google] {
            XCTAssertEqual(try PublicSignIn.session(provider, status: 200, data: body(token)), token)
            XCTAssertThrowsError(try PublicSignIn.session(provider, status: 200, data: body("bad")))
            let expired = token.replacingOccurrences(of: "4102444800000", with: "1")
            XCTAssertThrowsError(try PublicSignIn.session(provider, status: 200, data: body(expired)))
        }
    }

    func testAppleAndGoogleRequirePublicOrigin() {
        for auth in ["apple", "google", "tailscale", "development"] {
            let session = AuthSession(ok: true, auth: auth)
            let isPublic = auth == "apple" || auth == "google"
            XCTAssertTrue(session.accepts(publicServer: isPublic))
            XCTAssertFalse(session.accepts(publicServer: !isPublic))
        }
    }
}

extension PublicSignInTests {
    func testInviteRequiresExactOriginAndOneBase64URLToken() throws {
        let token = String(repeating: "a", count: 41) + "-_"
        let path = "/invite/" + token
        let address = AccessPath.publicServer + path
        XCTAssertEqual(InviteLink(try XCTUnwrap(URL(string: address)))?.token, token)
        for invalid in ["http://public.example.com" + path, "https://public.example.com.example" + path,
                        "https://me@public.example.com" + path, AccessPath.publicServer + ":8080" + path,
                        address + "?x=1", address + "#fragment", address + "/", address + "/more",
                        String(address.dropLast()), address + "a", address.replacingOccurrences(of: "_", with: "%2F"),
                        address.replacingOccurrences(of: "/invite/", with: "/other/")] {
            XCTAssertNil(InviteLink(try XCTUnwrap(URL(string: invalid))), invalid)
        }
    }

    func testInviteTravelsWithGoogleChallengeOrAppleBody() throws {
        let token = String(repeating: "a", count: 43)
        let link = try XCTUnwrap(InviteLink(URL(string: AccessPath.publicServer + "/invite/" + token)!))
        for invite in [link, nil] {
            let start = PublicSignIn.googleStart(verifier: "abc", invite: invite)
            XCTAssertTrue(PublicSignIn.matches(start))
            XCTAssertEqual(start.path, "/auth/google/start")
            let items = try XCTUnwrap(URLComponents(url: start, resolvingAgainstBaseURL: false)?.queryItems)
            XCTAssertEqual(items.first { $0.name == "invite" }?.value, invite?.token)
            XCTAssertEqual(items.first { $0.name == "app" }?.value, "1")
            XCTAssertEqual(items.first { $0.name == "app_challenge" }?.value, "ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0")
            let body = PublicSignIn.appleBody(identityToken: "jwt", nonce: "abc", name: " Sam ", invite: invite)
            XCTAssertEqual(body["invite"], invite?.token)
            XCTAssertEqual(body["nonce"], "abc")
            XCTAssertEqual(body["name"], "Sam")
        }
        XCTAssertEqual(PublicSignIn.appleBody(identityToken: "jwt", nonce: "abc", name: nil, invite: nil),
                       ["identityToken": "jwt", "nonce": "abc"])
    }
}

extension PublicSignInTests {
    private static let token = "eyJwIjoiYXBwbGUifQ." + String(repeating: "a", count: 64)

    func testNotInvitedReplyCarriesARequestToken() throws {
        let body = Data(#"{"outcome":"invitedOnly","request":"\#(Self.token)","name":"  Ada Apple  "}"#.utf8)
        for provider in [PublicSignIn.Provider.apple, .google] {
            XCTAssertThrowsError(try PublicSignIn.session(provider, status: 403, data: body)) {
                XCTAssertEqual($0 as? PublicSignIn.JoinRequest, .init(token: Self.token, name: "Ada Apple", provider: provider))
            }
        }
        for bad in [#"{"outcome":"invitedOnly","request":"not a token"}"#, #"{"outcome":"failed","request":"\#(Self.token)"}"#] {
            XCTAssertNil(PublicSignIn.joinRequest(.apple, status: 403, data: Data(bad.utf8)))
        }
        XCTAssertNil(PublicSignIn.joinRequest(.apple, status: 400, data: body))
    }

    func testRequestBodyTrimsAndLimits() {
        let request = PublicSignIn.JoinRequest(token: Self.token, name: nil, provider: .google)
        XCTAssertEqual(PublicSignIn.requestBody(request, name: "  Sam  ", note: " "), ["request": Self.token, "name": "Sam"])
        let body = PublicSignIn.requestBody(request, name: String(repeating: "n", count: 80), note: String(repeating: "x", count: 400))
        XCTAssertEqual(body["name"]?.count, 60); XCTAssertEqual(body["note"]?.count, 280)
    }

    func testGoogleAppCallbackCodes() throws {
        let code = String(repeating: "c", count: 43)
        XCTAssertEqual(try PublicSignIn.callbackCode(URL(string: "routecrafter://signed-in?code=" + code)), code)
        XCTAssertEqual(try PublicSignIn.callbackCode(URL(string: "routecrafter://signed-in?error=invitedOnly&code=" + code)), code)
        XCTAssertThrowsError(try PublicSignIn.callbackCode(URL(string: "routecrafter://signed-in?error=invitedOnly"))) {
            XCTAssertEqual($0 as? PublicSignIn.Failure, .invitedOnly)
        }
        for bad in ["routecrafter://signed-in?error=failed&code=" + code, "routecrafter://signed-in?code=" + code + "&code=" + code,
                    "routecrafter://signed-in?code=short", "routecrafter://other?code=" + code, "routecrafter://signed-in?error=invitedOnly&code=x"] {
            XCTAssertThrowsError(try PublicSignIn.callbackCode(URL(string: bad)), bad)
        }
        let start = PublicSignIn.googleStart(verifier: "abc", invite: nil)
        XCTAssertEqual(URLComponents(url: start, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "requests" }?.value, "1")
    }
}
