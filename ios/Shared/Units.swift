import Foundation

/// The units chosen in Settings (the app's own, or the planner's: they are kept in step), saved as UserDefaults "units":
/// "device" follows the iPhone's measurement system (Settings › General › Language & Region), else "imperial" or "metric".
enum UnitsChoice {
    static let key = "units", choices = ["device", "imperial", "metric"]
    /// The iPhone's own system: the UK's counts as imperial (its distances are in miles).
    static var device: String { Locale.autoupdatingCurrent.measurementSystem == .metric ? "metric" : "imperial" }
    static var metric: Bool {
        switch UserDefaults.standard.string(forKey: key) {
        case "metric": return true
        case "imperial": return false
        default: return device == "metric"
        }
    }
}

/// Distances, heights and speeds in the units chosen on the iPhone (sent here), else the Watch's region.
enum Units {
    static func long(_ m: Double) -> String { long(m, metric: UnitsChoice.metric) }
    static func long(_ m: Double, metric: Bool) -> String {
        let unit = metric ? 1000.0 : 1609.344
        let digits = (m / (unit / 100)).rounded() >= 1000 ? 1 : 2
        let scale = digits == 2 ? 100.0 : 10.0
        let rounded = (m / (unit / scale)).rounded() / scale
        return rounded.formatted(.number.precision(.fractionLength(digits))) + (metric ? " km" : " mi")
    }
    /// Whole metres or international feet, with ties away from zero.
    static func height(_ m: Double) -> String { height(m, metric: UnitsChoice.metric) }
    static func height(_ m: Double, metric: Bool) -> String {
        let value = metric ? m : m / 0.3048
        guard value.isFinite else { return "—" }
        return (value.rounded() + 0).formatted() + (metric ? " m" : " ft")
    }
    static func spoken(_ m: Double, distance: Bool = false) -> String {
        let metric = UnitsChoice.metric
        let unit: UnitLength = distance ? (metric ? .kilometers : .miles) : (metric ? .meters : .feet)
        let value = Measurement(value: m, unit: UnitLength.meters).converted(to: unit)
        let digits = distance ? ((value.value * 100).rounded() >= 1000 ? 1 : 2) : 0
        return value.formatted(.measurement(width: .wide, usage: .asProvided, numberFormatStyle: .number.precision(.fractionLength(digits))))
    }
    /// "You're on it" / "300 ft away" / "1.2 km away".
    static func away(_ m: Double) -> String {
        if m < 160 { return "You're on it" }
        if UnitsChoice.metric { return m < 1000 ? "\(Int((m / 50).rounded() * 50)) m away" : "\(long(m)) away" }
        return m < 1609 ? "\(Int((m / 0.3048 / 50).rounded() * 50).formatted()) ft away" : "\(long(m)) away"
    }
}

/// Seconds per display unit, rounded once before separating minutes and seconds.
enum PaceText {
    static func string(seconds: Double, metres: Double, unit: Double, suffix: String) -> String? {
        guard metres > 0, seconds > 0 else { return nil }
        let pace = Int((seconds / metres * unit).rounded())
        return "\(pace / 60)'\(String(format: "%02d", pace % 60))\"\(suffix)"
    }
}

/// Parse the whole-second and fractional RFC 3339 timestamps in saved recordings.
enum TrackTime {
    static let fractional: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()
    private static let whole = Date.ISO8601FormatStyle()
    private static let subseconds = Date.ISO8601FormatStyle(includingFractionalSeconds: true)
    static func parse(_ text: String) -> Date? {
        try? (text.utf8.contains(46) ? subseconds : whole).parse(text)
    }
}
