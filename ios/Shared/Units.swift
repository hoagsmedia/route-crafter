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
