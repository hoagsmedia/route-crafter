import XCTest
@testable import RouteCrafter

final class AccessPathTests: XCTestCase {
    func testSwitchAndReturn() {
        let owner = "owner@github"
        XCTAssertEqual(AccessPath.select(tailscale: owner, google: nil), .tailscale(owner))
        XCTAssertEqual(AccessPath.select(tailscale: nil, google: nil), .welcome)
        XCTAssertEqual(AccessPath.select(tailscale: nil, google: owner), .google(owner))
        XCTAssertEqual(AccessPath.select(tailscale: owner, google: owner), .tailscale(owner))
        XCTAssertEqual(AccessPath.select(tailscale: owner, google: "different@gmail.com"), .tailscale(owner))
    }

    func testOfflineKeepsTheOpenMapEvenWithAStoredGoogleSession() {
        for owner in [nil, "a"] {
            XCTAssertEqual(AccessPath.select(tailscale: nil, google: nil, recordingOwner: owner,
                                             hasCurrent: true, coldGoogle: "a"), .stay)
            // The network went away after a probe answered.
            XCTAssertEqual(AccessPath.select(tailscale: "a", google: "a", recordingOwner: owner,
                                             hasCurrent: true, online: false), .stay)
        }
        XCTAssertEqual(AccessPath.select(tailscale: nil, google: "b", recordingOwner: "a", hasCurrent: true), .stay)
        XCTAssertEqual(AccessPath.select(tailscale: nil, google: nil, coldGoogle: "a"), .google("a"))
        XCTAssertEqual(AccessPath.select(tailscale: nil, google: nil, recordingOwner: "b", coldGoogle: "a"), .welcome)
    }

    func testColdLaunchRestoresTheLastVerifiedOrigin() {
        func restore(_ last: String?, _ owner: String = "a") -> String {
            AccessPath.restoredServer(last: last, account: owner, address: AccessPath.lab, tailLogin: "a", googleLogin: "a")
        }
        XCTAssertEqual(restore(AccessPath.lab), AccessPath.lab)
        XCTAssertEqual(restore(AccessPath.publicServer), AccessPath.publicServer)
        XCTAssertEqual(restore(AccessPath.direct), "")
        XCTAssertEqual(restore(AccessPath.lab, "b"), "")
        XCTAssertEqual(restore(nil), "")
    }

    func testFailoverNeedsConsecutiveMissesAndRecoveryIsImmediate() {
        var failures = AccessPath.Failures()
        func check(_ tail: Bool, _ google: Bool = true, currentTail: Bool = true) -> AccessPath {
            let path = AccessPath.select(tailscale: tail ? "a" : nil, google: google ? "a" : nil, hasCurrent: true)
            return failures.confirm(path, onTailscale: currentTail, tailConnected: tail)
        }
        XCTAssertEqual(check(false), .stay)
        XCTAssertEqual(check(true), .tailscale("a"))
        XCTAssertEqual(check(false), .stay)
        XCTAssertEqual(check(false), .google("a"))
        XCTAssertEqual(check(true, currentTail: false), .tailscale("a"))
        XCTAssertEqual(check(false, false), .stay)
        XCTAssertEqual(check(false, false), .stay)
        XCTAssertEqual(check(false), .google("a"))
    }

    func testGoogleRejectionNeedsConfirmation() {
        var failures = AccessPath.Failures()
        XCTAssertFalse(failures.rejected(true))
        XCTAssertFalse(failures.rejected(false))
        XCTAssertFalse(failures.rejected(true))
        XCTAssertTrue(failures.rejected(true))
    }

    func testExplicitDisconnectDoesNotReopenTheRetiredPath() {
        XCTAssertFalse(AccessPath.configured(AccessPath.lab, address: "", hasGoogleSession: true))
        XCTAssertFalse(AccessPath.configured(AccessPath.publicServer, address: AccessPath.lab, hasGoogleSession: false))
        XCTAssertTrue(AccessPath.configured(AccessPath.publicServer, address: "", hasGoogleSession: true))
        XCTAssertTrue(AccessPath.configured(AccessPath.lab, address: AccessPath.lab, hasGoogleSession: false))
    }

    func testFailedProbeAfterAddressChangeRetiresTheOldOrigin() {
        let configured = AccessPath.configured(AccessPath.lab, address: "https://new.example", hasGoogleSession: false)
        XCTAssertEqual(AccessPath.select(tailscale: nil, google: nil, hasCurrent: configured), .welcome)
        XCTAssertFalse(AccessPath.configured("", address: "", hasGoogleSession: false))
    }

    func testRecordingKeepsItsOwnerUntilFinish() {
        XCTAssertEqual(AccessPath.select(tailscale: "b", google: "a", recordingOwner: "a"), .google("a"))
        XCTAssertEqual(AccessPath.select(tailscale: nil, google: "b", recordingOwner: "a"), .welcome)
        XCTAssertEqual(AccessPath.select(tailscale: "a", google: "a", recordingOwner: "a"), .tailscale("a"))
    }

    func testCustomAddressesCannotOpenTrustedRoutesOrSyncMarks() {
        func cache(_ address: String, _ login: String = "a@github") -> String {
            AccessPath.cacheName(login: login, deployment: AccessPath.deployment(address))
        }
        let trusted = cache(AccessPath.lab), custom = "https://other.example"
        XCTAssertEqual(trusted, "cache-a_github.json")
        XCTAssertEqual(trusted, cache(AccessPath.direct))
        XCTAssertEqual(trusted, cache(AccessPath.publicServer))
        XCTAssertNotEqual(trusted, cache(custom))
        XCTAssertNotEqual(cache(custom), cache(custom, "b@github"))
        XCTAssertNotEqual(cache(custom), cache(custom + ":8443"))
        XCTAssertEqual(cache(custom), cache(custom.uppercased()))
    }

    func testCustomCacheCopiesOnlyItsPendingTracksOnce() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let login = "owner@github", host = "https://private.example:8443"
        let source = directory.appendingPathComponent(AccessPath.cacheName(login: login, deployment: ""))
        let target = directory.appendingPathComponent(AccessPath.cacheName(login: login, deployment: host))
        func hike(_ id: String, _ server: String?) -> RouteDocument {
            RouteDocument(id: id, name: id, points: [.init(lat: 1, lng: 2), .init(lat: 2, lng: 3)],
                          recordedBy: login, pendingUploadServer: server)
        }
        let pending = hike("pending", host)
        let old = Store.Cache(routes: [hike("route", nil)],
                              hikes: [pending, hike("other", host + "0"), hike("trusted", AccessPath.lab), hike("done", nil)],
                              synced: ["done"], healthSaved: ["done", "pending"])
        let original = try JSONEncoder().encode(old)
        try original.write(to: source)
        let copy = try XCTUnwrap(Store.Cache.load(at: target, login: login, deployment: host))
        XCTAssertEqual(copy.hikes.map(\.id), ["pending"])
        XCTAssertEqual(copy.hikes.first?.pendingUploadServer, host)
        XCTAssertEqual(copy.hikes.first?.points, pending.points)
        XCTAssertTrue(copy.routes.isEmpty && copy.synced.isEmpty)
        XCTAssertEqual(copy.healthSaved, ["pending"])
        XCTAssertEqual(try Data(contentsOf: source), original)
        var saved = try XCTUnwrap(readLocal(Store.Cache.self, at: target))
        saved.hikes = []
        try JSONEncoder().encode(saved).write(to: target)
        XCTAssertEqual(try Store.Cache.load(at: target, login: login, deployment: host)?.hikes.count, 0)
    }

    func testRetriesRequireTheSameVerifiedLibrary() {
        func retry(_ method: String, _ path: String, _ alternate: String?) -> Bool {
            AccessPath.canRetry(method: method, path: path, account: "a", alternate: alternate)
        }
        XCTAssertTrue(retry("GET", "/api/routes", "a"))
        XCTAssertTrue(retry("PUT", "/api/activities/123", "a"))
        XCTAssertFalse(retry("PUT", "/api/activities/123", "b"))
        XCTAssertFalse(retry("GET", "/api/routes", nil))
        XCTAssertFalse(retry("POST", "/api/live-groups", "a"))
        XCTAssertFalse(retry("PUT", "/api/routes/123", "a"))
        XCTAssertFalse(AccessPath.trusted("https://public.example.com.example"))
        XCTAssertFalse(AccessPath.trusted(AccessPath.lab + ":444"))
        XCTAssertTrue(AccessPath.trusted(AccessPath.direct))
    }
}
