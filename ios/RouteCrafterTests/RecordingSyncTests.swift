import XCTest
@testable import RouteCrafter

final class RecordingSyncTests: XCTestCase {
    @MainActor func testPermitPushEnvironmentAndBookingURL() throws {
        for (entitlement, expected) in [("development", "sandbox"), ("production", "production")] {
            let xml = try PropertyListSerialization.data(fromPropertyList: ["Entitlements": ["aps-environment": entitlement]], format: .xml, options: 0)
            XCTAssertEqual(Store.pushEnvironment(profile: Data([0x30]) + xml + Data([0])), expected)
        }
        XCTAssertNil(Store.pushEnvironment(profile: Data([0xff])))
        let grid = "https://www.recreation.gov/permits/233262/registration/detailed-availability"
        XCTAssertEqual(NotificationPresenter.bookingURL(grid)?.absoluteString, grid)
        for link in [grid + "?redirect=away", grid + "#x", grid + "\n", grid.replacingOccurrences(of: "233262", with: "..")] {
            XCTAssertNil(NotificationPresenter.bookingURL(link))
        }
    }

    func testReceiptsAndLegacyMigration() {
        let suite = "RecordingHistoryTests-" + UUID().uuidString
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let id = UUID(), alias = UUID(), busy = UUID()
        let now: TimeInterval = 1_800_000_000
        defaults.set([id.uuidString: "discarded"], forKey: "recordingTerminals")
        defaults.set("recording", forKey: "watchHealth-" + busy.uuidString)
        let history = RecordingHistory(defaults: defaults, now: now)
        XCTAssert(history.wasLegacyDiscard(id) && history.terminal([id], at: now) == .discarded)
        XCTAssert(history.health(busy, at: now) == nil)
        XCTAssert(defaults.object(forKey: "recordingTerminals") == nil)
        XCTAssert(defaults.object(forKey: "watchHealth-" + busy.uuidString) == nil)
        history.remember(.recording, for: busy, updated: now, now: now)
        history.remember(.recording, for: busy, updated: now + 100, now: now + 100)
        XCTAssert(history.health(busy, at: now + 21600) == .recording)
        history.remember(.saving, for: busy, updated: now + 101, now: now + 101)
        XCTAssert(history.health(busy, at: now + 21701) == nil)
        history.remember(.failed, for: busy, updated: now + 102, now: now + 102)
        XCTAssert(history.health(busy, at: now + 21701) == .failed)
        history.remember(.released, for: busy, updated: now + 103, now: now + 103)
        history.remember(.saving, for: busy, updated: now + 101, now: now + 104)
        XCTAssert(history.health(busy, at: now + 104) == .released)
        history.remember(.saved, for: id, updated: now, now: now)
        history.remember(.discarded, for: [alias, id], updated: now + 1, now: now + 1)
        history.remember(.failed, for: id, updated: now + 2, now: now + 2)
        let restored = RecordingHistory(defaults: defaults, now: now + 3)
        XCTAssert(restored.health(id, at: now + 3) == .saved)
        XCTAssert(restored.terminal([alias], at: now + 3) == .ended)
        XCTAssert(restored.terminal([id], at: now + 3) == .ended)
        let expired = now + 31 * 86400
        let pruned = RecordingHistory(defaults: defaults, now: expired)
        pruned.remember(.saving, for: id, updated: now, now: expired)
        XCTAssert(pruned.health(id, at: expired) == nil && pruned.terminal([id], at: expired) == nil)
    }

    func testHealthReceiptAloneDoesNotEndPhoneRecording() {
        let suite = "RecordingHistoryTests-" + UUID().uuidString
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let history = RecordingHistory(defaults: defaults), id = UUID(), now = Date().timeIntervalSince1970
        history.remember(.needsRoute, for: id, updated: now)
        history.remember(.saving, for: id, updated: now)
        XCTAssertEqual(history.health(id), .needsRoute)
        history.remember(.saved, for: id, updated: now)
        XCTAssertNil(history.terminal([id]))
        history.remember(.discarded, for: [id], updated: now)
        XCTAssertEqual(history.terminal([id]), .ended)
    }

    func testRoutePrecedenceAndLocalPause() {
        let watch = RecordingState(device: .watch, phase: .running, routeId: "summit", started: 20, elapsed: 0, distance: 0, gain: 0)
        var phone = RecordingState(device: .iPhone, phase: .paused, started: 10, elapsed: 0, distance: 0, gain: 0)
        XCTAssert(!phone.suppliesRoute(over: watch) && watch.suppliesRoute(over: phone))
        phone.routeId = "lake"
        XCTAssert(phone.suppliesRoute(over: watch) && !watch.suppliesRoute(over: phone))
        let later = RecordingState(device: .iPhone, phase: .running, routeId: "lake", started: 30, elapsed: 0, distance: 0, gain: 0)
        XCTAssert(!later.suppliesRoute(over: watch) && watch.suppliesRoute(over: later))
        XCTAssert(phone.sharedPause)
        phone.waitingForLocation = true
        XCTAssert(!phone.sharedPause)
    }

    func testCompletingLatePhoneTrack() {
        func time(_ minutes: Int) -> String { String(format: "2026-11-25T09:%02d:00Z", minutes) }
        func point(_ minutes: Int, _ lat: Double) -> RoutePoint { RoutePoint(lat: lat, lng: 1, time: time(minutes)) }
        let id = UUID()
        let watch = RouteDocument(id: id.uuidString, name: "Summit", points: [point(0, 0), point(1, 1), point(5, 5), point(6, 6)],
                                  startedAt: time(0), endedAt: time(6), source: "healthkit", workoutSessionUUID: id)
        let phone = RouteDocument(id: UUID().uuidString, name: "My summit hike", points: [point(3, 3), point(5, 5.1), point(9, 9)],
                                  startedAt: time(3), endedAt: time(9), source: "ios", guideId: "trail",
                                  pauses: [Pause(from: time(4), to: time(7))], updatedAt: "server-version",
                                  workoutSessionUUID: id, needsWatchTrack: true)
        let full = phone.completingTrack(with: watch)
        XCTAssert(full.points == [point(0, 0), point(1, 1), point(3, 3), point(5, 5), point(6, 6), point(9, 9)])
        XCTAssert(full.id == phone.id && full.workoutSessionUUID == id && full.name == phone.name)
        XCTAssert(full.startedAt == time(0) && full.endedAt == time(9) && full.guideId == "trail")
        XCTAssert(full.baseUpdatedAt == "server-version" && full.pauses?.first?.from == time(6))
    }

    /// Both devices recorded the whole hike: the Watch's line is kept as it is; the phone's fixes only fill a gap.
    func testWatchTrackWinsWhenBothRecorded() {
        func time(_ s: Int) -> String { String(format: "2026-11-25T09:%02d:%02dZ", s / 60, s % 60) }
        let id = UUID()
        // The Watch fixes every second except 60–119 s (lost signal under trees); the phone every second throughout,
        // 3 m off to one side.
        let watchSeconds = Array(0..<60) + Array(120..<180)
        let watch = RouteDocument(id: id.uuidString, name: "Hike", points: watchSeconds.map { RoutePoint(lat: Double($0) * 1e-5, lng: 1, time: time($0)) },
                                  startedAt: time(0), endedAt: time(179), source: "healthkit", workoutSessionUUID: id)
        let phone = RouteDocument(id: UUID().uuidString, name: "Hike", points: (0..<180).map { RoutePoint(lat: Double($0) * 1e-5, lng: 1.00003, time: time($0)) },
                                  startedAt: time(0), endedAt: time(179), source: "ios", workoutSessionUUID: id, needsWatchTrack: true)
        let full = phone.completingTrack(with: watch)
        let fromPhone = full.points.filter { $0.lng != 1 }.compactMap(\.time)
        // Only the middle of the gap (more than 15 s from any Watch fix) comes from the phone.
        XCTAssertEqual(fromPhone.first, time(75)); XCTAssertEqual(fromPhone.last, time(104)); XCTAssertEqual(fromPhone.count, 30)
        XCTAssertEqual(full.points.count, 150)
    }
}
