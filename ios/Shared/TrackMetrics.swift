import CoreLocation
import CoreMotion

/// Core Location does not identify its altitude sensor. Take a fresh Core Motion reading for barometric provenance.
final class HikingAltimeter {
    private let sensor = CMAltimeter()
    private var reading: (height: Double, uptime: Double)?
    private var absolute = false, relativeOrigin: Double?
    private var began: Double?
    func start() {
        stop()
        began = ProcessInfo.processInfo.systemUptime
        absolute = CMAltimeter.isAbsoluteAltitudeAvailable()
        if absolute {
            sensor.startAbsoluteAltitudeUpdates(to: .main) { [weak self] data, _ in
                guard let data, data.accuracy >= 0, data.altitude.isFinite else { return }
                self?.reading = (data.altitude, data.timestamp)
            }
        } else if CMAltimeter.isRelativeAltitudeAvailable() {
            sensor.startRelativeAltitudeUpdates(to: .main) { [weak self] data, _ in
                guard let data else { return }
                self?.reading = (data.relativeAltitude.doubleValue, data.timestamp)
            }
        } else { began = nil }
    }
    func stop() {
        sensor.stopAbsoluteAltitudeUpdates(); sensor.stopRelativeAltitudeUpdates()
        began = nil; reading = nil; relativeOrigin = nil
    }
    /// Give the sensor a moment to provide the first observation before selecting a terrain-only hike.
    func sample(_ fix: CLLocation, source: String?, terrain: Double?) -> (source: String?, height: Double?) {
        if source == "terrain" { return (source, terrain) }
        let uptime = ProcessInfo.processInfo.systemUptime
        if let reading, abs(uptime + fix.timestamp.timeIntervalSinceNow - reading.uptime) <= 10 {
            if absolute { return ("barometer", reading.height) }
            if relativeOrigin == nil, fix.verticalAccuracy >= 0 { relativeOrigin = fix.altitude - reading.height }
            if let origin = relativeOrigin { return ("barometer", origin + reading.height) }
        }
        if source == "barometer" || began.map({ uptime-$0 < 8 }) == true { return (source,nil) }
        return (terrain == nil ? nil : "terrain",terrain)
    }
}

/// Horizontal great-circle metres on the same 6,371 km sphere as public/geo.js.
enum TrackMath {
    static func distance(_ a: CLLocationCoordinate2D, _ b: CLLocationCoordinate2D) -> Double {
        let rad = Double.pi / 180
        let h = pow(sin((b.latitude - a.latitude) * rad / 2), 2)
            + cos(a.latitude * rad) * cos(b.latitude * rad) * pow(sin((b.longitude - a.longitude) * rad / 2), 2)
        return 12_742_000 * atan2(sqrt(h), sqrt(max(0, 1 - h)))
    }


}

/// Accumulate recorded ascent and descent at accepted fixes. Resuming starts a new altitude reference.
struct ClimbCounter {
    var total = 0.0, loss = 0.0
    var reference: Double?
    mutating func add(_ altitude: Double) {
        guard altitude.isFinite else { return }
        if let reference {
            let delta = altitude - reference
            guard abs(delta) >= 3 else { return }
            total += max(0, delta)
            loss += max(0, -delta)
        }
        reference = altitude
    }
    mutating func resume() { reference = nil }
}

/// Four block means distinguish sustained travel from position noise on historical fixes that lack speed.
private struct MotionTrend {
    var centres: [CLLocationCoordinate2D] = []
    var count = 0, latSum = 0.0, lngSum = 0.0, origin = 0.0, directed = false
    mutating func add(_ point: CLLocationCoordinate2D, accuracy: Double) -> Bool {
        if count == 0 { origin = point.longitude }
        latSum += point.latitude
        lngSum += (point.longitude - origin + 540).truncatingRemainder(dividingBy: 360) - 180
        count += 1
        if count == 40 {
            centres.append(.init(latitude: latSum/40, longitude: origin + lngSum/40))
            if centres.count > 4 { centres.removeFirst() }
            if centres.count == 4 {
                let span = TrackMath.distance(centres[0], centres[3])
                let path = (1..<4).reduce(0.0) { $0 + TrackMath.distance(centres[$1-1], centres[$1]) }
                directed = span >= max(32, 7*accuracy) && span >= 0.95*path
            }
            count = 0; latSum = 0; lngSum = 0
        }
        return directed
    }
}

/// Same speed and 12-leg direction test as public/geo.js. Pending departure legs retain their original lengths.
struct WalkedTrack {
    var metres = 0.0, climb = ClimbCounter()
    private var window: [(point: CLLocationCoordinate2D, leg: Double)] = []
    private var trend = MotionTrend()
    private var moving = false, pending = 0
    private var windowLength = 0.0, previousSpeed: Double?
    mutating func resume() { window.removeAll(keepingCapacity: true); moving = false; pending = 0; windowLength = 0; previousSpeed = nil; trend = MotionTrend(); climb.resume() }
    @discardableResult mutating func add(_ coordinate: CLLocationCoordinate2D, altitude: Double?,
                                        speed: Double? = nil, accuracy: Double? = nil) -> Bool {
        let last = window.last
        let leg = last.map { TrackMath.distance($0.point, coordinate) } ?? 0
        window.append((coordinate, leg))
        windowLength += leg
        if window.count > 13 { window.removeFirst(); windowLength -= window[0].leg }
        let lastSpeed = previousSpeed
        previousSpeed = speed
        if last != nil {
            let radius = accuracy.flatMap { $0 > 0 ? $0 : nil } ?? 5
            if let speed, speed.isFinite, speed == 0 || speed >= 0.2 {
                trend = MotionTrend()
                moving = speed >= 0.2 || (speed == 0 && (lastSpeed ?? -1) >= 0.2)
                if !moving { pending = 0; return false }
            } else {
                let path = windowLength
                let net = TrackMath.distance(window[0].point, coordinate)
                let n = window.count
                let directed = moving && n >= 3 && leg > 0 &&
                    TrackMath.distance(window[n-3].point, coordinate) >= 0.85 * (window[n-2].leg + leg)
                let sustained = trend.add(coordinate, accuracy: radius)
                let sparse = leg >= max(6, radius*1.5) && (n == 2 || path/Double(n-1) >= 6)
                moving = sparse || (sustained && net >= max(1, 0.1*path)) || (net >= max(4, radius*1.5) && net >= 0.75*path)
                    || (n >= 6 && net >= 0.92*path && net >= 1) || directed
                if !moving { pending = min(12, pending+1); return false }
            }
            metres += leg
            var suffix = leg
            for j in stride(from: window.count-2, through: max(1, window.count-1-pending), by: -1) {
                suffix += window[j].leg
                if TrackMath.distance(window[j-1].point, coordinate) < 0.85*suffix { break }
                metres += window[j].leg
            }
            pending = 0
        }
        if let altitude { climb.add(altitude) }
        return true
    }
}

/// The next full unit measured from the previous lap boundary.
enum Splits {
    static func advance(path: Double, mark: Double, unit: Double) -> Double? {
        unit > 0 && path >= mark + unit ? mark + unit : nil
    }
}

/// A cumulative distance sample must lie entirely inside one active interval. HealthKit
/// prorates samples that overlap pauses, even if their quantity already excludes the pause.
struct WalkedInterval {
    let start: Date
    var end: Date
    var metres: Double
}

struct WorkoutTrack {
    private(set) var walked = WalkedTrack()
    private(set) var intervals: [WalkedInterval] = []
    private var newSegment = true

    mutating func resume() { walked.resume(); newSegment = true }
    mutating func add(_ coordinate: CLLocationCoordinate2D, altitude: Double?, at time: Date, speed: Double? = nil, accuracy: Double? = nil) {
        let before = walked.metres
        guard walked.add(coordinate, altitude: altitude, speed: speed, accuracy: accuracy) else { return }
        if newSegment {
            intervals.append(WalkedInterval(start: time, end: time, metres: 0))
            newSegment = false
        } else {
            intervals[intervals.count - 1].metres += walked.metres - before
            intervals[intervals.count - 1].end = time
        }
    }
}
