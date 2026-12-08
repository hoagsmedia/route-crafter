import XCTest
import CoreLocation
import HealthKit
@testable import RouteCrafter

/// Calculation tests for the iOS target (RouteCrafterTests): [LOCK] pins behaviour that is correct; [FAILS NOW] marks
/// a defect found in an audit, since fixed. Reference numbers come from public/geo.js (the server) or CLLocation.
final class CalculationAuditTests: XCTestCase {
    private let iso = ISO8601DateFormatter()
    private lazy var t0 = iso.date(from: "2026-11-20T10:00:00Z")!
    private func T(_ s: Double) -> String { iso.string(from: t0.addingTimeInterval(s)) }
    /// A point `north` metres north of 45°N 10°E (the server's 6,371 km sphere).
    private func north(_ m: Double, _ s: Double, alt: Double? = nil) -> RoutePoint {
        RoutePoint(lat: 45 + m / 111_194.92664455874, lng: 10, altitude: alt, time: T(s))
    }
    private func hike(_ points: [RoutePoint], pauses: [Pause]? = nil) -> RouteDocument {
        var d = RouteDocument(id: "h", name: "h", points: points)
        d.pauses = pauses; d.startedAt = points.first?.time; d.endedAt = points.last?.time; d.source = "ios"
        return d
    }

    // MARK: Units

    /// [LOCK] Exact conversion constants reach every formatter.
    func testThreeHourPausedReplayBudget() {
        let date = Date(timeIntervalSince1970: 1_700_000_000)
        let points = (0..<10_800).map { i in
            RoutePoint(lat: 34 + Double(i)/100_000, lng: -117,
                       time: TrackTime.fractional.string(from: date.addingTimeInterval(Double(i))))
        }
        let hike = RouteDocument(id: "performance", name: "", points: points)
        let pauses = [Pause(from: points[4000].time!, to: points[6000].time!), Pause(from: points[10500].time!, to: points[10700].time!)]
        let start = ContinuousClock.now
        let metres = hike.trackDistance(with: pauses)
        let duration = start.duration(to: .now)
        print("10,800-fix paused replay: \(duration)")
        XCTAssertGreaterThan(metres, 9000)
        XCTAssertLessThan(duration, .milliseconds(50))
    }

    func testInstantaneousPauseKeepsBothLegs() {
        let points = (0..<3).map { RoutePoint(lat: Double($0)*0.01, lng: 0, time: "2026-01-01T00:00:0\($0)Z") }
        let hike = RouteDocument(id: "zero", name: "", points: points)
        let time = points[1].time!
        XCTAssertEqual(hike.trackDistance(with: [Pause(from: time, to: time)]), hike.trackDistance(with: []))
    }

    @MainActor func testHostHasAnEmptyInMemoryLibrary() throws {
        XCTAssertTrue(AppDelegate.testing)
        let store = Store()
        XCTAssertEqual(store.server, "")
        XCTAssertNil(store.account)
        try store.add(RouteDocument(id: "test-only", name: "Test", points: []))
        XCTAssertTrue(Store().hikes.isEmpty)
    }

    func testUnitConstants() {
        XCTAssertEqual(Measurement(value: 1609.344, unit: UnitLength.meters).converted(to: .miles).value, 1, accuracy: 1e-12)
        XCTAssertEqual(Measurement(value: 0.3048, unit: UnitLength.meters).converted(to: .feet).value, 1, accuracy: 1e-12)
        XCTAssertEqual(1 / 0.3048, 3.28084, accuracy: 1e-6)   // the literal used in HikeActivity / Wireframe / ActivityDetailView
    }

    /// [FAILS NOW] The one-decimal switch must be decided on the rounded value: 9 999 m reads "10.0 km", not "10.00 km";
    /// 16 092 m reads "10.0 mi", not "10.00 mi" (HikeActivity.swift:53-54, WireframeView.swift:475).
    func testLiveActivityDistanceDecimalsSwitchOnRoundedValue() {
        var s = HikeActivityAttributes.ContentState(distance: 9_999, climb: 0, joined: false, metric: true)
        XCTAssertEqual(s.distanceText, "10.0 km")
        s.metric = false; s.distance = 16_092
        XCTAssertEqual(s.distanceText, "10.0 mi")
        s.distance = 1609.344; XCTAssertEqual(s.distanceText, "1.00 mi")
        s.metric = true; s.distance = 9_995; XCTAssertEqual(s.distanceText, "10.0 km")
        s.distance = 9_994; XCTAssertEqual(s.distanceText, "9.99 km")
    }

    /// [FAILS NOW] Record panel (HikeUnits, NumberFormatter half-even) and Live Activity (Int(rounded()), half away from
    /// zero) must agree: 0.762 m = 2.5 ft shows "2 ft" on the panel and "3 ft" on the card today.
    func testClimbRoundsTheSameOnPanelAndCard() {
        let prior = UserDefaults.standard.object(forKey: UnitsChoice.key)
        defer { UserDefaults.standard.set(prior, forKey: UnitsChoice.key) }
        UserDefaults.standard.set("imperial", forKey: UnitsChoice.key)
        let card = HikeActivityAttributes.ContentState(distance: 0, climb: 0.762, joined: false, metric: false)
        XCTAssertEqual(card.climbText, "3 ft")
        XCTAssertEqual(HikeUnits.elevationText(0.762).filter(\.isNumber), "3")
    }

    // MARK: Distance

    /// [FAILS NOW] The phone's distance must equal the server's (public/geo.js trackDistance, spherical R = 6 371 000 m).
    /// Fixture: 5 legs along 45°N, 0.0127° of longitude each. Server 4 992.795 m; iPhone today 5 006.774 m (+0.28 %,
    /// "3.11 mi" on the phone vs "3.10 mi" on the web). Either measure with the server's formula, or adopt the
    /// server's `distance` from the PUT response (Models.swift upload ignores `saved.distance`).
    func testTrackDistanceMatchesServerFormula() {
        let east = hike((0...5).map { RoutePoint(lat: 45, lng: 10 + Double($0) * 0.0127, time: T(Double($0) * 600)) })
        XCTAssertEqual(east.trackDistance(with: []), 4_992.795, accuracy: 0.5)
        let northward = hike((0...5).map { RoutePoint(lat: 45 + Double($0) * 0.009, lng: 10, time: T(Double($0) * 600)) })
        XCTAssertEqual(northward.trackDistance(with: []), 5_003.772, accuracy: 0.5)
    }

    /// [LOCK] No distance across a pause; fixes strictly inside one are kept but not walked (geo.js walkedSegments).
    func testTrackDistanceSkipsPausesLikeServer() {
        let h = hike([north(0, 0), north(100, 60), north(150, 100), north(1100, 600), north(1200, 660)],
                     pauses: [Pause(from: T(70), to: T(590))])
        XCTAssertEqual(h.trackDistance(with: h.pauses!), 200, accuracy: 0.5)
        // An open pause from 70 s: only the first leg counts.
        XCTAssertEqual(h.trackDistance(with: [], openFrom: t0.addingTimeInterval(70)), 100, accuracy: 0.5)
    }

    /// [FAILS NOW] Pauses the server wrote (web trim → clipPauses → toISOString) carry milliseconds. iOS parses them with a
    /// plain ISO8601DateFormatter and drops them: pausedSeconds 0 (expected 580), Duration 1 200 s (expected 620),
    /// trackDistance 6 000 m (expected 1 000).
    func testFractionalSecondPausesAreHonoured() {
        let h = hike([north(0, 0), north(500, 300), north(5500, 900), north(6000, 1200)],
                     pauses: [Pause(from: "2026-11-20T10:05:10.000Z", to: "2026-11-20T10:14:50.000Z")])
        XCTAssertEqual(h.pausedSeconds, 580, accuracy: 0.001)
        XCTAssertEqual(h.elapsed(since: t0, at: t0.addingTimeInterval(1200)), 620, accuracy: 0.001)
        XCTAssertEqual(h.trackDistance(with: h.pauses!), 1_000, accuracy: 0.5)
        // RoutePoint.location must keep the fix's own time, never "now".
        XCTAssertEqual(RoutePoint(lat: 45, lng: 10, time: "2026-11-20T10:00:00.500Z").location.timestamp.timeIntervalSince(t0), 0.5, accuracy: 0.001)
    }

    /// [FAILS NOW] A crash-recovered recording merged into its saved copy must not walk across the recovery's pauses.
    /// Saved: 0 → 100 m. Recovery adds a drive (pause 70–590 s) then 1 100 → 1 200 m. Server: 200.113 m. Today 1 200 m.
    func testMergingRecoveredTrackHonoursPauses() {
        var saved = hike([north(0, 0), north(100, 60)]); saved.distance = 100
        let recovered = hike([north(0, 0), north(100, 60), north(1100, 600), north(1200, 660)], pauses: [Pause(from: T(70), to: T(590))])
        let merged = saved.merging(recovered: recovered)
        XCTAssertEqual(merged.points.count, 4)
        XCTAssertEqual(merged.distance, merged.trackDistance(with: merged.pauses ?? []), accuracy: 0.01)
        XCTAssertEqual(merged.distance, 200, accuracy: 0.5)
    }

    /// [LOCK] Merging the same recovery twice adds nothing the second time (idempotent re-sync).
    func testMergingTwiceIsIdempotent() {
        var saved = hike([north(0, 0), north(100, 60)]); saved.distance = 100
        let recovered = hike([north(0, 0), north(100, 60), north(200, 120)])
        let once = saved.merging(recovered: recovered), twice = once.merging(recovered: recovered)
        XCTAssertEqual(twice.points.count, once.points.count)
        XCTAssertEqual(twice.distance, once.distance, accuracy: 1e-9)
        XCTAssertEqual(once.distance, 200, accuracy: 0.5)
    }

    /// [LOCK] Watch track + phone fill: phone fixes within 15 s of a Watch fix are dropped, distance recomputed once.
    func testCompletingTrackDoesNotDoubleCount() {
        var phone = hike([north(0, 0), north(10, 10), north(20, 20), north(300, 300)]); phone.needsWatchTrack = true
        var watch = hike([north(0, 1), north(10, 11), north(20, 21)]); watch.source = "healthkit"
        watch.startedAt = T(1); watch.endedAt = T(21)
        let merged = phone.completingTrack(with: watch)
        XCTAssertEqual(merged.points.count, 4)   // 3 Watch + the phone's fix at 300 s
        XCTAssertEqual(merged.distance, 300, accuracy: 0.5)
        XCTAssertEqual(merged.completingTrack(with: watch).distance, merged.distance, accuracy: 0.5)
    }

    /// [LOCK] Pauses beyond the end are dropped or clipped before upload (server refuses them).
    func testKeepPausesInside() {
        var h = hike([north(0, 0), north(100, 100)], pauses: [Pause(from: T(50), to: T(150)), Pause(from: T(200), to: T(300))])
        h.keepPausesInside()
        XCTAssertEqual(h.pauses?.count, 1)
        XCTAssertEqual(h.pauses?.first?.to, T(100))
    }

    // MARK: Time

    /// [LOCK] Elapsed leaves out ended pauses and stops at an open one.
    func testElapsedWithPauses() {
        var h = hike([north(0, 0), north(10, 3600)], pauses: [Pause(from: T(600), to: T(900))])
        XCTAssertEqual(h.elapsed(since: t0, at: t0.addingTimeInterval(3600)), 3300, accuracy: 0.001)
        h.pausedAt = t0.addingTimeInterval(1800)
        XCTAssertEqual(h.elapsed(since: t0, at: t0.addingTimeInterval(9999)), 1500, accuracy: 0.001)
        XCTAssertEqual(h.elapsed(since: t0.addingTimeInterval(5000), at: t0), 0)   // never negative
    }

    /// [LOCK] Apple Health import pauses: manual and auto-pause union, route-segment gaps over 3 s, clipped to the hike.
    func testHealthImportPauses() {
        func fixes(_ seconds: [Double]) -> [CLLocation] { seconds.map { CLLocation(coordinate: .init(latitude: 45, longitude: 10), altitude: 0, horizontalAccuracy: 5, verticalAccuracy: 5, timestamp: t0.addingTimeInterval($0)) } }
        let parts = [fixes([0, 5, 10]), fixes([100, 105, 110])]
        let events = [HKWorkoutEvent(type: .pause, dateInterval: DateInterval(start: t0.addingTimeInterval(20), duration: 0), metadata: nil),
                      HKWorkoutEvent(type: .motionPaused, dateInterval: DateInterval(start: t0.addingTimeInterval(40), duration: 0), metadata: nil),
                      HKWorkoutEvent(type: .resume, dateInterval: DateInterval(start: t0.addingTimeInterval(50), duration: 0), metadata: nil),
                      HKWorkoutEvent(type: .motionResumed, dateInterval: DateInterval(start: t0.addingTimeInterval(60), duration: 0), metadata: nil)]
        let spans = HealthBridge.pauses(events, parts: parts, start: t0, end: t0.addingTimeInterval(110))
        XCTAssertEqual(spans.map { $0.start.timeIntervalSince(t0) }, [10.5])
        XCTAssertEqual(spans.map { $0.end.timeIntervalSince(t0) }, [99.5])   // 20–60 is inside the 10.5–99.5 segment gap
    }

    // MARK: Elevation

    /// [FAILS NOW] Climb must not count height gained while paused (a drive between trailheads). Segments rise 1 m each;
    /// the server (geo.js activityStats) says 0. ActivityDetailView / Record panel (LiveStats over all altitudes) and the
    /// recorder's live climb (climbRef kept across Resume) say +400 m today. Proposed API: `RouteDocument.walkedClimb`.
    func testClimbIgnoresPausedGain() {
        let h = hike([north(0, 0, alt: 100), north(100, 60, alt: 101), north(20_000, 1800, alt: 500), north(20_100, 1860, alt: 501)],
                     pauses: [Pause(from: T(70), to: T(1790))])
        XCTAssertEqual(h.walkedClimb, 0, accuracy: 0.001)
        XCTAssertEqual(LiveStats.climb([100, 101, 500, 501]), 400)   // documents today's pause-blind helper
    }

    /// [LOCK] The 3 m dead-band, as the web counts it (rise of exactly 3 m counts).
    func testLiveStatsClimbDeadBand() {
        XCTAssertEqual(LiveStats.climb([100, 103]), 3)
        XCTAssertEqual(LiveStats.climb([100, 102, 100, 102, 100]), 0)
        XCTAssertEqual(LiveStats.climb([100, 110, 105, 120]), 25)
        XCTAssertEqual(LiveStats.climb([]), 0)
    }

    /// [FAILS NOW] The Watch profile's "to climb" uses a strict > 3 m dead-band; the web and LiveStats use >= 3 m.
    func testRouteProfileClimbMatchesWebDeadBand() throws {
        let profile = try JSONDecoder().decode(RouteProfile.self, from: Data(#"{"heights":[100,103],"length":100}"#.utf8))
        XCTAssertEqual(profile.climb(from: 0), 3)
    }

    /// [LOCK] Profile climb ahead, grade and interpolation.
    func testRouteProfileNumbers() throws {
        let p = try JSONDecoder().decode(RouteProfile.self, from: Data(#"{"heights":[100,110,105,120],"length":300}"#.utf8))
        XCTAssertEqual(p.climb(from: 0), 25)
        XCTAssertEqual(p.climb(from: 150), 15)
        XCTAssertEqual(p.height(at: 150), 107.5, accuracy: 1e-9)
        XCTAssertEqual(p.grade(from: 0) ?? .nan, 0.025, accuracy: 1e-9)   // (105 − 100) / 200
        XCTAssertNil(p.grade(from: 260))                                    // under 50 m of route left
    }

    // MARK: Route line (remaining distance, off route)

    private func offset(_ c: CLLocationCoordinate2D, north n: Double, east e: Double) -> CLLocationCoordinate2D {
        let mLat = 6_371_000 * Double.pi / 180
        let mLng = mLat * cos(c.latitude * .pi / 180)
        return .init(latitude: c.latitude + n / mLat, longitude: c.longitude + e / mLng)
    }

    /// [LOCK] Projection: 25 m beside the middle of a 1 km line is 25 m off (±0.3 m) and 500 m along.
    func testRouteLineNearest() throws {
        let a = CLLocationCoordinate2D(latitude: 45, longitude: 10)
        let line = try XCTUnwrap(RouteLine([a, offset(a, north: 1000, east: 0)]))
        XCTAssertEqual(line.length, 1000, accuracy: 0.01)
        let r = line.nearest(offset(a, north: 500, east: 25))
        XCTAssertEqual(r.distance, 25, accuracy: 0.3)
        XCTAssertEqual(r.along, 500, accuracy: 0.5)
        let ew = try XCTUnwrap(RouteLine([a, offset(a, north: 0, east: 1000)]))
        XCTAssertEqual(ew.nearest(offset(a, north: 25, east: 500)).distance, 25, accuracy: 0.3)
    }

    /// [LOCK] Out & back: progress is capped at the turnaround until turned, then counts the way back.
    func testOutAndBackProgress() throws {
        let s = CLLocationCoordinate2D(latitude: 45, longitude: 10)
        let line = try XCTUnwrap(RouteLine([s, offset(s, north: 1000, east: 0), s]))
        let half = line.length / 2
        var progress = 0.0
        for n in stride(from: 0.0, through: 1000, by: 50) {
            if let a = line.progress(offset(s, north: n, east: 3), from: progress, within: RouteLine.joinWithin, through: half) { progress = max(progress, a) }
        }
        XCTAssertEqual(progress, 1000, accuracy: 0.5)
        // Before turning, standing at 300 m never jumps to the way back.
        XCTAssertEqual(line.progress(offset(s, north: 300, east: 3), from: 300, within: 30, through: half) ?? -1, 300, accuracy: 0.5)
        for n in stride(from: 1000.0, through: 300, by: -50) {
            if let a = line.progress(offset(s, north: n, east: 3), from: progress, within: 30, through: line.length) { progress = max(progress, a) }
        }
        XCTAssertEqual(line.length - progress, 300, accuracy: 0.5)
    }

    /// [FAILS NOW] The Watch measures "left"/ETA on the Douglas–Peucker copy (5–15 m tolerance). A trail with 4 m
    /// wiggles every 40 m is 2 176 m planned but 2 000 m on the Watch (−8.1 %). Send the full length (or the
    /// simplified line's length correction) with WatchRoute and use it for remaining distance.
    func testSimplifiedRouteKeepsLength() throws {
        let s = CLLocationCoordinate2D(latitude: 45, longitude: 10)
        let wiggly = (0...400).map { i -> CLLocationCoordinate2D in let n = Double(i) * 5; return offset(s, north: n, east: 4 * sin(n / 40 * 2 * .pi)) }
        let full = try XCTUnwrap(RouteLine(wiggly)).length
        let simplified = try XCTUnwrap(RouteLine(RouteLine.simplify(wiggly))).length
        XCTAssertEqual(simplified / full, 1, accuracy: 0.005)
    }

    /// [LOCK] Off route only after 8 s clearly beyond 30 m (fix accuracy subtracted); back within 15 m.
    func testStraying() {
        var straying = Straying()
        func fix(_ s: Double, acc: Double = 10) -> CLLocation { CLLocation(coordinate: .init(latitude: 45, longitude: 10), altitude: 0, horizontalAccuracy: acc, verticalAccuracy: -1, timestamp: t0.addingTimeInterval(s)) }
        XCTAssertNil(straying.update(50, fix: fix(0)))
        XCTAssertNil(straying.update(50, fix: fix(4)))
        XCTAssertEqual(straying.update(50, fix: fix(8)), .left)
        XCTAssertNil(straying.update(50, fix: fix(30)))
        XCTAssertEqual(straying.update(50, fix: fix(68)), .reminder)
        XCTAssertEqual(straying.update(10, fix: fix(70)), .back)
        var poor = Straying()
        XCTAssertNil(poor.update(35, fix: fix(0, acc: 10)))     // 35 − 10 is not beyond 30
        XCTAssertNil(poor.update(500, fix: fix(9, acc: 40)))   // too poor a fix to judge
    }

    /// [LOCK] Moving legs: accuracy ≤ 20 m, speed ≥ 0.4 m/s at both ends, gap ≤ maximumGap.
    func testHikeMotion() {
        func fix(_ s: Double, speed: Double = 1.2, acc: Double = 5) -> CLLocation {
            CLLocation(coordinate: .init(latitude: 45, longitude: 10), altitude: 0, horizontalAccuracy: acc, verticalAccuracy: 5, course: 0, speed: speed, timestamp: t0.addingTimeInterval(s))
        }
        XCTAssertEqual(HikeMotion.duration(from: fix(0), to: fix(10), maximumGap: 15), 10)
        XCTAssertNil(HikeMotion.duration(from: fix(0), to: fix(16), maximumGap: 15))
        XCTAssertNil(HikeMotion.duration(from: fix(0, speed: 0.3), to: fix(10), maximumGap: 15))
        XCTAssertNil(HikeMotion.duration(from: fix(0), to: fix(10, acc: 25), maximumGap: 15))
        XCTAssertNil(HikeMotion.duration(from: fix(10), to: fix(10), maximumGap: 15))
    }
}
