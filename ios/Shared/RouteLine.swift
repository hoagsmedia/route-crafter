import CoreLocation

/// A place both recorders can locate even when the Watch has fewer route vertices.
struct TurnaroundPoint: Codable, Equatable {
    let lat: Double, lng: Double
    /// Position on the originating route, also usable on a simplified copy before the receiver has a fix.
    let fraction: Double?
    init(_ coordinate: CLLocationCoordinate2D, fraction: Double? = nil) {
        lat = coordinate.latitude; lng = coordinate.longitude; self.fraction = fraction
    }
    var coordinate: CLLocationCoordinate2D { .init(latitude: lat, longitude: lng) }
}

/// A planned route as a polyline, for measuring how far a fix is from it. Shared by the iPhone's route alerts and the
/// Watch, so both judge "off route" the same way.
struct RouteLine {
    /// Metres from the route, the same on the iPhone and the Watch: you are off it beyond `offRoute` (well off beyond
    /// `wellOff`) and on it again within `onAgain`; you join it, and progress along it counts, within `joinWithin`;
    /// an out & back's turnaround is reached within `turnRadius`.
    static let offRoute = 30.0, wellOff = 60.0, onAgain = 15.0, joinWithin = 30.0, turnRadius = 30.0
    let points: [CLLocationCoordinate2D]
    /// Metres along the route at each point.
    let cumulative: [Double]

    init?(_ points: [CLLocationCoordinate2D]) {
        guard points.count >= 2, points.allSatisfy(CLLocationCoordinate2DIsValid) else { return nil }
        self.points = points
        var total = 0.0, list = [0.0]
        for i in 1..<points.count {
            total += TrackMath.distance(points[i - 1], points[i])
            list.append(total)
        }
        guard total.isFinite, total > 0 else { return nil }
        cumulative = list
    }

    var length: Double { cumulative[cumulative.count - 1] }
    /// The walked prefix and its reverse share one vertex at the turnaround, including a turn between two fixes.
    func folded(at metres: Double) -> RouteLine? {
        guard metres > 0, metres <= length else { return nil }
        let out = points.prefix(index(at: metres)) + [point(at: metres)]
        return RouteLine(Array(out + out.reversed().dropFirst()))
    }

    /// The place `metres` along the route (its ends beyond them). An out & back's turnaround is the place half way.
    func point(at metres: Double) -> CLLocationCoordinate2D {
        let m = min(max(0, metres), length)
        let i = index(at: m)
        guard i > 0 else { return points[0] }
        let a = points[i - 1], b = points[i], t = (m - cumulative[i - 1]) / max(0.001, cumulative[i] - cumulative[i - 1])
        return CLLocationCoordinate2D(latitude: a.latitude + (b.latitude - a.latitude) * t, longitude: Self.east(a.longitude + Self.east(b.longitude, of: a.longitude) * t, of: 0))
    }

    private func index(at m: Double) -> Int {
        var low = 0, high = cumulative.count - 1
        while low < high {
            let mid = low + (high - low) / 2
            if cumulative[mid] < m { low = mid + 1 } else { high = mid }
        }
        return low
    }

    /// End indices of segments that intersect an along-route window, including sparse legs across its ends.
    func segments(around along: Double, within metres: Double) -> ClosedRange<Int> {
        max(1, index(at: along - metres))...max(1, index(at: along + metres))
    }

    /// Signed longitude difference, taking the short way across the date line.
    static func east(_ longitude: Double, of origin: Double) -> Double {
        let delta = (longitude - origin).truncatingRemainder(dividingBy: 360)
        return delta > 180 ? delta - 360 : delta < -180 ? delta + 360 : delta
    }

    /// Project onto the part of a segment still in range. Measuring its short longitude span first
    /// keeps a segment across the date line from also crossing Greenwich.
    private func projection(_ c: CLLocationCoordinate2D, index i: Int, k: Double, from: Double, through: Double) -> (distance: Double, along: Double) {
        let a = points[i - 1], b = points[i], start = cumulative[i - 1], length = cumulative[i] - start
        let dx = Self.east(b.longitude, of: a.longitude) * k, dy = (b.latitude - a.latitude) * 110_540
        let ax = Self.east(a.longitude, of: c.longitude) * k, ay = (a.latitude - c.latitude) * 110_540
        let square = dx * dx + dy * dy
        let lower = length > 0 ? max(0, (from - start) / length) : 0
        let upper = length > 0 ? min(1, (through - start) / length) : 1
        let t = square > 0 ? min(upper, max(lower, -(ax * dx + ay * dy) / square)) : 0
        return (hypot(ax + t * dx, ay + t * dy), start + t * length)
    }

    /// The closest point on the first stretch within reach, in route order. Later
    /// visits to the same ground only count after the earlier stretch is behind us.
    func progress(_ c: CLLocationCoordinate2D, from: Double, within: Double, through: Double = .infinity) -> Double? {
        let k = 111_320 * cos(c.latitude * .pi / 180)
        var best: (distance: Double, along: Double)?
        for i in 1..<points.count where cumulative[i] >= from && cumulative[i - 1] <= through {
            let p = projection(c, index: i, k: k, from: from, through: through)
            if let best, p.distance > best.distance { break }
            if p.distance <= within, p.distance < best?.distance ?? .infinity { best = p }
        }
        return best?.along
    }

    func turnaroundAlong(_ point: TurnaroundPoint, near progress: Double?, through end: Double) -> Double {
        let hint = point.fraction.map { min(1, max(0, $0)) * length }
        guard let center = progress ?? hint else { return nearest(point.coordinate, through: end).along }
        let at = min(end, max(0, center))
        return nearest(point.coordinate, from: max(0, at - 500), through: min(end, at + 500), prefer: hint ?? at).along
    }

    func nearest(_ c: CLLocationCoordinate2D, from: Double = 0, through: Double = .infinity, prefer: Double? = nil) -> (distance: Double, along: Double) {
        let k = 111_320 * cos(c.latitude * .pi / 180)
        var best = (distance: Double.infinity, along: 0.0)
        let low = max(0, from), high = min(length, through)
        guard low <= high else { return best }
        for i in max(1, index(at: low))...max(1, index(at: high)) {
            let p = projection(c, index: i, k: k, from: from, through: through)
            if let prefer, abs(p.distance - best.distance) < 0.001 {
                if abs(p.along - prefer) < abs(best.along - prefer) { best = p }
            } else if p.distance < best.distance { best = p }
        }
        return best
    }

    /// Fewer points, never straying more than `tolerance` metres from the original line (Douglas–Peucker), so the
    /// Watch's off-route alerts (30 m) judge the same path. The tolerance grows only while the line exceeds `limit`.
    static func simplify(_ points: [CLLocationCoordinate2D], tolerance: Double = 5, limit: Int = 2000) -> [CLLocationCoordinate2D] {
        guard let full = RouteLine(points) else { return points }
        func rounded(_ line: [CLLocationCoordinate2D]) -> [CLLocationCoordinate2D] {
            line.map { .init(latitude: ($0.latitude * 1e6).rounded() / 1e6,
                             longitude: ($0.longitude * 1e6).rounded() / 1e6) }
        }
        func fits(_ line: [CLLocationCoordinate2D]) -> Bool {
            RouteLine(line).map { abs($0.length - full.length) <= full.length * 0.005 } ?? false
        }
        var tol = max(0.1, tolerance)
        var candidate = douglasPeucker(points, tol)
        while candidate.count > limit && tol * 1.5 <= 15 {
            tol *= 1.5
            candidate = douglasPeucker(points, tol)
        }
        while tol >= 0.1 {
            let compact = rounded(candidate)
            if fits(compact) { return compact }
            tol /= 2
            candidate = douglasPeucker(points, tol)
        }
        let compact = rounded(points)
        return fits(compact) ? compact : points
    }
    private static func douglasPeucker(_ p: [CLLocationCoordinate2D], _ tol: Double) -> [CLLocationCoordinate2D] {
        let k = 111_320 * cos(p[0].latitude * .pi / 180), ky = 110_540.0
        let xy = p.map { (east($0.longitude, of: p[0].longitude) * k, ($0.latitude - p[0].latitude) * ky) }
        var keep = [Bool](repeating: false, count: p.count); keep[0] = true; keep[p.count - 1] = true
        var stack = [(0, p.count - 1)]
        while let (a, b) = stack.popLast() {
            guard b > a + 1 else { continue }
            let (ax, ay) = xy[a], (bx, by) = xy[b], dx = bx - ax, dy = by - ay, len = dx * dx + dy * dy
            var far = 0.0, index = a
            for i in (a + 1)..<b {
                let t = len > 0 ? max(0, min(1, ((xy[i].0 - ax) * dx + (xy[i].1 - ay) * dy) / len)) : 0
                let d = hypot(xy[i].0 - (ax + t * dx), xy[i].1 - (ay + t * dy))
                if d > far { far = d; index = i }
            }
            if far > tol { keep[index] = true; stack.append((a, index)); stack.append((index, b)) }
        }
        return p.indices.filter { keep[$0] }.map { p[$0] }
    }
}

/// Walking back must last across moving fixes. A stop keeps the evidence, returning to the high-water mark clears it.
struct Reversal {
    static let distance = 60.0, duration = 20.0, askAgainAfter = 300.0
    var declinedAt: Double?
    private var first: (time: Date, along: Double)?

    static func possible(progress: Double, end: Double) -> Bool {
        progress >= 150 && end - progress > RouteLine.turnRadius * 2
    }
    mutating func reset() { first = nil }
    mutating func shouldAsk(_ fix: CLLocation, on line: RouteLine, progress: Double) -> Bool {
        guard declinedAt.map({ progress - $0 >= Self.askAgainAfter }) ?? true else { return false }
        guard HikeMotion.moving(fix) else { return false }
        let back = line.progress(fix.coordinate, from: max(0, progress - 500), within: RouteLine.joinWithin, through: progress)
        guard let back, progress - back >= Self.distance else {
            if back.map({ progress - $0 < Self.distance / 2 }) ?? true { reset() }
            return false
        }
        guard let first else { first = (fix.timestamp, back); return false }
        guard fix.timestamp.timeIntervalSince(first.time) >= Self.duration, back < first.along else { return false }
        reset(); return true
    }
}

/// A route's heights along its length, read off the terrain grid every `step` metres: for the Watch's profile page.
struct RouteProfile: Codable, Hashable {
    static let step = 20.0
    let heights: [Double], length: Double
    var low: Double { heights.min() ?? 0 }
    var high: Double { heights.max() ?? 0 }

    init?(_ line: RouteLine, on grid: TerrainGrid) {
        // Very long switchback routes can fit in a small box. Bound both the trace and each redraw.
        guard line.length <= 2_000_000 else { return nil }
        let count = max(2, Int(ceil(line.length / Self.step)) + 1)
        heights = (0..<count).compactMap { grid.height(clamped: line.point(at: line.length * Double($0) / Double(count - 1))) }
        length = line.length
        guard heights.count == count, length > 0 else { return nil }
    }
    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        heights = try fields.decode([Double].self, forKey: .heights)
        length = try fields.decode(Double.self, forKey: .length)
        guard (2...100_001).contains(heights.count), length.isFinite, length > 0,
              heights.allSatisfy({ (-12_000...100_000).contains($0) }) else {
            throw DecodingError.dataCorruptedError(forKey: .heights, in: fields, debugDescription: "Invalid elevation profile")
        }
    }

    /// The height `metres` along, between samples.
    func height(at metres: Double) -> Double {
        let at = min(1, max(0, metres / length)) * Double(heights.count - 1), i = min(Int(at), heights.count - 2)
        return heights[i] + (heights[i + 1] - heights[i]) * (at - Double(i))
    }

    /// The average grade (rise over run) of the next `span` metres from `metres` along; nil at the end.
    func grade(from metres: Double, over span: Double = 200) -> Double? {
        let end = min(length, metres + span), run = end - metres
        return run >= 50 ? (height(at: end) - height(at: metres)) / run : nil
    }

    /// The climb still ahead from `metres` along: rises count once they pass `hysteresis`, as the hike's own climb does.
    func climb(from metres: Double) -> Double {
        let share = min(1, max(0, metres / length))
        let index = share * Double(heights.count - 1)
        var counter = ClimbCounter(), remaining = 0.0
        for (i, height) in heights.enumerated() {
            let before = counter.total
            counter.add(height)
            remaining += (counter.total - before) * min(1, max(0, Double(i) - index))
        }
        return remaining
    }
}

/// Whether you have strayed from the route, judged the same way on the iPhone and the Watch: off it only when surely
/// so (further beyond the limit than the fix could be wrong by) for `patience` seconds of fixes; on it again once
/// well inside the limit, so the edge does not flicker. It says when to tell you: once on leaving (not again within a
/// minute, stepping on and off the trail), then reminders ever further apart, and once on coming back.
struct Straying: Codable {
    enum Event { case left, reminder, back }
    /// Seconds beyond the limit before you count as off; seconds between reminders (the last one repeats); and the
    /// worst fix (metres of accuracy) that is judged at all.
    static let patience: TimeInterval = 8, reminders: [TimeInterval] = [60, 180, 600], worstFix = 30.0
    /// Metres from the route while you are off it.
    private(set) var off: Double?
    private var latest: Date?, since: Date?, told = Date.distantPast, reminded = 0

    /// Takes a fix and its distance from the route; returns what to tell you, if anything. A poor fix changes nothing.
    mutating func update(_ d: Double, fix: CLLocation) -> Event? {
        guard d.isFinite, d >= 0, fix.horizontalAccuracy >= 0, fix.horizontalAccuracy <= Self.worstFix,
              latest.map({ fix.timestamp > $0 }) ?? true else { return nil }
        let now = fix.timestamp
        latest = now
        if off != nil {
            if d < RouteLine.onAgain { off = nil; since = nil; return .back }
            off = d
            let index = min(max(0, reminded), Self.reminders.count - 1)
            guard now.timeIntervalSince(told) >= Self.reminders[index] else { return nil }
            reminded = min(index + 1, Self.reminders.count - 1); told = now; return .reminder
        }
        guard d - fix.horizontalAccuracy > RouteLine.offRoute else { since = nil; return nil }
        guard let began = since, now.timeIntervalSince(began) >= Self.patience else { since = since ?? now; return nil }
        off = d; reminded = 0
        guard now.timeIntervalSince(told) >= Self.reminders[0] else { return nil }
        told = now; return .left
    }
    /// Time spent paused is not evidence that the hiker stayed off the trail.
    mutating func pause() { since = nil }
    /// After a restart, from a point already recorded (no accuracy, nothing to tell): whether you were off the route,
    /// so being still off it is not news, and you count as told just now (the next reminder is a while off).
    mutating func prime(_ d: Double, at time: Date = Date()) {
        off = d > RouteLine.offRoute ? d : nil; since = nil
        if off != nil { told = time }
    }
}

/// A measured movement segment for live statistics and map overlays.
enum HikeMotion {
    static func moving(_ fix: CLLocation) -> Bool {
        (0...20).contains(fix.horizontalAccuracy) && fix.speed >= 0.4
    }
    static func duration(from previous: CLLocation?, to fix: CLLocation, maximumGap: Double) -> Double? {
        guard let previous, moving(previous), moving(fix) else { return nil }
        let dt = fix.timestamp.timeIntervalSince(previous.timestamp)
        return dt > 0 && dt <= maximumGap ? dt : nil
    }
}
