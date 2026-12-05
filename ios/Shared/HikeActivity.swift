import ActivityKit
import Foundation

/// What the lock screen and Dynamic Island show while a hike records. Shared by the app (which starts and updates
/// the activity) and the widget extension (which draws it).
struct HikeActivityAttributes: ActivityAttributes {
    struct ContentState: Codable, Hashable {
        /// Metres walked so far.
        var distance: Double
        /// Metres climbed so far.
        var climb: Double
        /// Metres from the planned route while off it; nil when on it, or with no route to follow.
        var offRoute: Double?
        /// GPS stopped (permission lost): the clock is frozen at this many seconds.
        var stoppedAfter: TimeInterval?
        /// Seconds in pauses that have ended: the running clock leaves them out, as the app's does. nil (a card from an
        /// older version) counts none.
        var paused: TimeInterval? = nil
        /// Has reached the planned route: before that (walking from the car park) it is neither on nor off it.
        var joined: Bool
        /// Show kilometres and metres (the app's units setting); nil (a card from an older version) means miles and feet.
        var metric: Bool? = nil
        /// A live group's last command, e.g. "Paused by Jesse"; nil when there is none to show.
        var notice: String? = nil
        /// A live group's active SOS ("SOS · Jesse", "SOS sent"); nil when there is none. Shown in red over everything.
        var alert: String? = nil
        /// The time to turn back: the group's turnaround time, or sunset when that comes first. nil when neither is set.
        var turnBack: Date? = nil
        /// What `turnBack` is: "Turnaround" or "Sunset".
        var turnBackLabel: String? = nil
    }
    /// The recording this card belongs to: after a restart only its own card is adopted.
    var hikeId: String
    var name: String
    var startedAt: Date
    /// Following a planned route: the island shows on/off route.
    var guided: Bool
}

extension HikeActivityAttributes.ContentState {
    private var isMetric: Bool { metric == true }
    /// "3.42 mi" / "5.50 km" (one decimal from 10 mi / 10 km).
    var distanceText: String {
        isMetric ? String(format: distance >= 10_000 ? "%.1f km" : "%.2f km", distance / 1000)
                 : String(format: distance >= 16_093 ? "%.1f mi" : "%.2f mi", distance / 1609.344)
    }
    var climbText: String { height(climb) }
    var offText: String { offRoute.map(height) ?? "" }
    private func height(_ m: Double) -> String { isMetric ? "\(Int(m.rounded()).formatted()) m" : "\(Int((m * 3.28084).rounded()).formatted()) ft" }
}
