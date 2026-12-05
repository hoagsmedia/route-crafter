import Foundation
import CoreLocation
import UserNotifications
import UIKit

/// Watches a recording against its planned route and speaks up when it matters, with the phone in a pocket:
/// a vibration and a notification when you leave the route, when you are back on it, and at the turnaround of an
/// out & back. Runs on the recorder's GPS fixes (which continue in the background), so it adds no battery cost.
@MainActor final class RouteGuide {
    private let line: RouteLine
    /// An out & back's turnaround: the place half way along, and how far along that is (as on the Watch).
    private let turn: (point: CLLocation, along: Double)?
    private let name: String
    /// Off the route (judged as on the Watch), and the latest distance from it, for the Live Activity.
    var off: Bool { straying.off != nil }
    private(set) var distance = 0.0
    private var straying = Straying(), turned = false, best = 0.0
    /// Alerts start once you have been on the route: starting at the car park away from the trail is not "off route".
    private(set) var joined = false

    init?(route: RouteDocument) {
        guard let line = RouteLine(route.points.map(\.coordinate)) else { return nil }
        self.line = line
        let points = line.points
        // The saved path of an out & back is the way out followed by the same path back.
        let half = line.point(at: line.length / 2)
        turn = route.outAndBack == true && points.count >= 3 ? (CLLocation(latitude: half.latitude, longitude: half.longitude), line.length / 2) : nil
        name = route.name
    }

    static func requestPermission(_ done: @escaping @Sendable @MainActor (Bool) -> Void) {
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { granted, _ in Task { @MainActor in done(granted) } }
    }

    func nearest(_ c: CLLocationCoordinate2D) -> (distance: Double, along: Double) { line.nearest(c) }

    /// After a restart: rebuild progress from the fixes already recorded, without alerting for any of them.
    func prime(with recorded: [RoutePoint]) {
        guard !recorded.isEmpty else { return }
        // Phone track points omit horizontal accuracy: restore progress, the turnaround and whether you were off the
        // route (so still being off it brings no new alert); fresh fixes judge it from there.
        let step = max(1, recorded.count / 2000)
        for i in stride(from: 0, to: recorded.count, by: step) { restore(recorded[i]) }
        if let last = recorded.last { restore(last) }
    }

    private func restore(_ point: RoutePoint) {
        guard CLLocationCoordinate2DIsValid(point.coordinate) else { return }
        let (d, along) = nearest(point.coordinate)
        distance = d
        if d <= RouteLine.joinWithin { joined = true; best = max(best, along) }
        if joined { straying.prime(d, at: point.time.flatMap { ISO8601DateFormatter().date(from: $0) } ?? Date()) }
        if let turn, best >= turn.along * 0.8, CLLocation(latitude: point.lat, longitude: point.lng).distance(from: turn.point) <= RouteLine.turnRadius { turned = true }
    }

    func update(_ location: CLLocation) {
        guard CLLocationCoordinate2DIsValid(location.coordinate), location.horizontalAccuracy >= 0, location.horizontalAccuracy <= Straying.worstFix else { return }
        let (d, along) = nearest(location.coordinate)
        distance = d
        if d <= RouteLine.joinWithin { joined = true }
        guard joined else { return }
        // On leaving the route and, ever more rarely, while you stay off it; and once on coming back.
        switch straying.update(d, fix: location) {
        case .left, .reminder: alert("Off route", "About \(Int(d.rounded())) m from \(name). Check your map.", warning: true)
        case .back: alert("Back on route", "You are on \(name) again.", warning: false)
        case nil: break
        }
        if d <= RouteLine.joinWithin { best = max(best, along) }
        if let turn, !turned {
            // Only on the way out: you have covered most of the outbound distance and reached the turnaround.
            if location.distance(from: turn.point) <= RouteLine.turnRadius && best >= turn.along * 0.8 {
                turned = true
                alert("Turnaround", "You reached the turnaround of \(name). Head back the way you came.", warning: false)
            }
        }
    }

    private func alert(_ title: String, _ body: String, warning: Bool) {
        UINotificationFeedbackGenerator().notificationOccurred(warning ? .warning : .success)
        let content = UNMutableNotificationContent()
        content.title = title; content.body = body; content.sound = .default
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: "guide-\(title)", content: content, trigger: nil))
    }
}

/// Shows guide alerts as banners while the app is open, too.
@MainActor final class NotificationPresenter: NSObject, UNUserNotificationCenterDelegate {
    static let shared = NotificationPresenter()
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions { [.banner, .sound] }
    /// A permit alert opens the permit's booking grid on Recreation.gov.
    nonisolated static func bookingURL(_ link: String) -> URL? {
        guard link.range(of: #"\Ahttps://www\.recreation\.gov/permits/[0-9]{1,12}/registration/detailed-availability\z"#, options: .regularExpression) != nil else { return nil }
        return URL(string: link)
    }
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        guard response.actionIdentifier == UNNotificationDefaultActionIdentifier,
              let link = response.notification.request.content.userInfo["permitBooking"] as? String, let url = Self.bookingURL(link) else { return }
        await MainActor.run { UIApplication.shared.open(url) }
    }
}
