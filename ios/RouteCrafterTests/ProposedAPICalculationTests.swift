import XCTest
import CoreLocation
import HealthKit
@testable import RouteCrafter

/// Calculation tests on the small pure helpers pulled out of views and managers (HealthBridge and TrackMetrics).
/// Watch-only cases would need a watchOS unit-test target. Expected values are from reference computations.
final class ProposedAPICalculationTests: XCTestCase {
    private let iso = ISO8601DateFormatter()
    private lazy var t0 = iso.date(from: "2026-11-20T10:00:00Z")!
    private func T(_ s: Double) -> String { iso.string(from: t0.addingTimeInterval(s)) }

    // MARK: Apple Health writes (iOS, HealthBridge.save)

    /// The iPhone's workout must carry its pauses, or Health's duration and average pace include them.
    /// Hike 0–1 200 s with a pause 310–890 s: Health today shows 20:00 duration; expected 10:20 (620 s).
    /// Proposed: `HealthBridge.pauseEvents(_ hike: RouteDocument) -> [HKWorkoutEvent]`, added before endCollection.
    func testHealthSaveWritesPauseEvents() {
        var hike = RouteDocument(id: "h", name: "h", points: [])
        hike.startedAt = T(0); hike.endedAt = T(1200); hike.pauses = [Pause(from: T(310), to: T(890))]
        let events = HealthBridge.pauseEvents(hike)
        XCTAssertEqual(events.map(\.type), [.pause, .resume])
        XCTAssertEqual(events.map { $0.dateInterval.start.timeIntervalSince(t0) }, [310, 890])
    }

    /// The iPhone's workout should also say how much it climbed (the Watch's does, in metres).
    /// Proposed: `HealthBridge.metadata(for:)` includes HKMetadataKeyElevationAscended = walked climb in metres.
    func testHealthSaveWritesElevationAscendedInMetres() throws {
        var hike = RouteDocument(id: "h", name: "h", points: [
            RoutePoint(lat: 45, lng: 10, altitude: 100, time: T(0)), RoutePoint(lat: 45.001, lng: 10, altitude: 130, time: T(60))])
        hike.startedAt = T(0); hike.endedAt = T(60)
        hike.elevationSource = "barometer"
        let ascended = try XCTUnwrap(HealthBridge.metadata(for: hike)[HKMetadataKeyElevationAscended] as? HKQuantity)
        XCTAssertEqual(ascended.doubleValue(for: .meter()), 30, accuracy: 0.001)
        XCTAssertEqual(ascended.doubleValue(for: .foot()), 98.425, accuracy: 0.001)
    }

    func testDistanceSamplesStayInsideActiveIntervals() {
        var hike = RouteDocument(id: "samples", name: "samples", points: [0, 100, 500, 1000, 1100].enumerated().map { i, metres in
            RoutePoint(lat: Double(metres) / 111_194.9266, lng: 0, time: T(Double(i * 30)))
        })
        hike.pauses = [Pause(from: T(35), to: T(85))]
        let legs = hike.workoutTrack.intervals
        XCTAssertEqual(legs.map { $0.start.timeIntervalSince(t0) }, [0, 90])
        XCTAssertEqual(legs.map { $0.end.timeIntervalSince(t0) }, [30, 120])
        XCTAssertEqual(legs.reduce(0) { $0 + $1.metres }, 200, accuracy: 0.01)
    }

    // MARK: Apple Health import (iOS, HealthBridge.importHikes)

    /// A workout with a route but no distance samples (a Watch backup saved with HKWorkoutBuilder, or a third-party
    /// app) imports with distance 0 today ("0.00 mi"). Expected: the route's walked distance, as the server measures.
    /// Proposed: `HealthBridge.importedDistance(total: Double?, points: [RoutePoint], pauses: [Pause]) -> Double`.
    func testImportFallsBackToTrackDistance() {
        let points = [RoutePoint(lat: 45, lng: 10, time: T(0)), RoutePoint(lat: 45.009, lng: 10, time: T(600))]
        let track = RouteDocument(id: "h", name: "h", points: points).trackDistance(with: [])
        XCTAssertEqual(HealthBridge.importedDistance(total: nil, points: points, pauses: []), track, accuracy: 0.01)
        XCTAssertGreaterThan(track, 990)
        // One definition everywhere: the track's distance, whatever Health's own total says.
        XCTAssertEqual(HealthBridge.importedDistance(total: 1_100, points: points, pauses: []), track, accuracy: 0.01)
    }

    // MARK: Live recording (iOS, Recorder)

    /// The live climb (Live Activity, sent to the Watch) must restart its reference at Resume, as the Watch does
    /// (WorkoutManager.didResume sets climbRef = nil). Today: 100 m → pause → drive → resume at 500 m gives +400 m.
    /// Proposed: `ClimbCounter` (shared by Recorder and WorkoutManager) with `add(_:)` and `resume()`.
    func testLiveClimbRestartsAfterResume() {
        var counter = ClimbCounter()
        [100, 101, 104].forEach { counter.add($0) }     // +4 (100 → 104)
        counter.resume()
        [500, 501, 506].forEach { counter.add($0) }     // +6 (500 → 506)
        XCTAssertEqual(counter.total, 10, accuracy: 1e-9)
    }

    // MARK: Watch (needs a watchOS test target)

    /// Splits must start each lap at the exact kilometre/mile mark, not at the fix that crossed it. Today, with fixes
    /// every ~15 m (battery saver), 10 splits end at 10.052 mi (each "mile" ~1 618 m).
    /// Proposed: `Splits.advance(path:mark:unit:) -> Double?` returning the new mark (old mark + unit) when crossed.
    func testSplitBoundariesDoNotDrift() {
        var mark = 0.0, path = 0.0, laps = 0
        while laps < 10 { path += 15; if let next = Splits.advance(path: path, mark: mark, unit: 1609.344) { mark = next; laps += 1 } }
        XCTAssertEqual(mark, 16_093.44, accuracy: 1e-6)
    }

    /// Pace text rounds to the nearest second and never shows 60: 1 199.9 s/mi reads 20'00" (today 19'59").
    /// Proposed: `PaceText.string(seconds:metres:unit:suffix:)` shared by HealthView and ActivityDetailView.
    func testPaceTextRounds() {
        XCTAssertEqual(PaceText.string(seconds: 1199.9, metres: 1609.344, unit: 1609.344, suffix: "/mi"), "20'00\"/mi")
        XCTAssertEqual(PaceText.string(seconds: 1199.4, metres: 1609.344, unit: 1609.344, suffix: "/mi"), "19'59\"/mi")
        XCTAssertEqual(PaceText.string(seconds: 3659.6, metres: 1000, unit: 1000, suffix: "/km"), "61'00\"/km")
        XCTAssertNil(PaceText.string(seconds: 100, metres: 0, unit: 1000, suffix: "/km"))
    }

    /// Watch heights never read "-0": vertical rate −0.0001 m/s is "−0 m/h" today (Units.height(rate * 3600)).
    func testWatchHeightHasNoNegativeZero() {
        let prior = UserDefaults.standard.object(forKey: UnitsChoice.key)
        defer { UserDefaults.standard.set(prior, forKey: UnitsChoice.key) }
        UserDefaults.standard.set("metric", forKey: UnitsChoice.key)
        XCTAssertEqual(Units.height(-0.36), "0 m")
        UserDefaults.standard.set("imperial", forKey: UnitsChoice.key)
        XCTAssertEqual(Units.height(0.762), "3 ft")
    }
}
