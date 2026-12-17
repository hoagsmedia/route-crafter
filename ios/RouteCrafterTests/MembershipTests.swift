import XCTest
@testable import RouteCrafter

final class MembershipTests: XCTestCase {
    func testOnlyExplicitOwnerOnSelectedAccountAndListener() throws {
        for auth in ["apple", "google", "tailscale"] {
            let isPublic = auth != "tailscale"
            for field in [",\"owner\":true", ",\"owner\":false", ""] {
                let data = Data("""
                {"ok":true,"auth":"\(auth)","user":{"login":"Owner","name":"Sam"}\(field)}
                """.utf8)
                var session = try JSONDecoder().decode(AuthSession.self, from: data)
                XCTAssertEqual(session.grantsOwnership(to: "owner", publicServer: isPublic), field.hasSuffix("true"))
                XCTAssertFalse(session.grantsOwnership(to: "other", publicServer: isPublic))
                XCTAssertFalse(session.grantsOwnership(to: "owner", publicServer: !isPublic))
                XCTAssertFalse(session.grantsOwnership(to: nil, publicServer: isPublic))
                session.ok = false
                XCTAssertFalse(session.grantsOwnership(to: "owner", publicServer: isPublic))
            }
        }
    }

    func testMemberTitlesAndOpaqueIDs() throws {
        let data = Data("""
        {"tailscale":[],"logins":["owner"],"members":[
            {"id":1,"provider":"google","key":"sam@example.org","link":"owner"},
            {"id":"a-b","provider":"apple","key":"secret","name":"Sam"}],
         "waiting":[{"id":"abc","provider":"apple","key":"secret"}]}
        """.utf8)
        let result = try JSONDecoder().decode(Membership.self, from: data)
        XCTAssertEqual(result.members.map(\.title), ["sam@example.org", "Sam"])
        XCTAssertEqual(result.waiting.first?.title, "Apple")
        XCTAssertEqual(result.members.first?.id.value, "1")
        XCTAssertThrowsError(try JSONDecoder().decode(OwnerID.self, from: Data("\"../other\"".utf8)))
    }

    func testNamesShowEmailsAndOwnerIsNotLinkable() throws {
        let data = Data("""
        {"tailscale":[],"logins":["owner@github","friend@github"],"owner":"owner@github","members":[
            {"id":"m","provider":"google","key":"old@example.org","staleLink":"gone@github"}],
         "waiting":[{"id":"w","provider":"apple","name":"Typed","email":"x@privaterelay.appleid.com","selfReported":true}]}
        """.utf8)
        let result = try JSONDecoder().decode(Membership.self, from: data)
        XCTAssertEqual(result.linkable, ["friend@github"])
        XCTAssertEqual(result.waiting.first?.title, "Typed")
        XCTAssertEqual(result.waiting.first?.detail, "x@privaterelay.appleid.com")
        XCTAssertEqual(result.waiting.first?.selfReported, true)
        XCTAssertEqual(result.members.first?.staleLink, "gone@github")
        XCTAssertNil(result.members.first?.detail)
    }

    func testRequestsAndTestFlightStatus() throws {
        let data = Data("""
        {"tailscale":[],"logins":[],"members":[
            {"id":"a","provider":"google","email":"a@example.org","testflight":{"status":"failed","reason":"App Store Connect 403"}},
            {"id":"b","provider":"apple","name":"B","testflight":{"status":"manual"}}],
         "waiting":[{"id":"r","provider":"google","name":"Req","email":"r@example.org","note":"Hi","requestedAt":"2026-12-01T10:00:00.000Z"},
                    {"id":"w","provider":"google","email":"w@example.org"}]}
        """.utf8)
        let result = try JSONDecoder().decode(Membership.self, from: data)
        XCTAssertEqual(result.requests.map(\.id.value), ["r"])
        XCTAssertEqual(result.others.map(\.id.value), ["w"])
        XCTAssertEqual(result.requests.first?.note, "Hi")
        XCTAssertEqual(result.requests.first?.requested?.timeIntervalSince1970, 1_796_119_200)
        XCTAssertEqual(result.members.first?.testflight, .init(status: "failed", reason: "App Store Connect 403"))
        XCTAssertEqual(result.members.last?.testflight?.status, "manual")
    }

    func testInviteListAndRedemption() throws {
        let data = Data("""
        {"invites":[{"id":"a","expires":1800000000000,"used":null},
                    {"id":2,"expires":"2027-01-15T08:00:00.000Z","used":true},
                    {"id":3,"expires":1800000000000,"used":1700000000000}]}
        """.utf8)
        let invites = try OwnerInvite.list(data)
        XCTAssertEqual(invites.map(\.used), [false, true, true])
        XCTAssertEqual(invites.first?.expires.timeIntervalSince1970, 1_800_000_000)
    }
}
