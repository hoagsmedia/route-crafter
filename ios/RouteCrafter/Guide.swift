import Foundation
import CoreLocation
import UserNotifications
import UIKit

/// Watches a recording against its planned route and speaks up when it matters, with the phone in a pocket:
/// a vibration and a notification when you leave the route, when you are back on it, and at the turnaround of an
/// out & back. Runs on the recorder's GPS fixes (which continue in the background), so it adds no battery cost.
@MainActor final class RouteGuide {
    private let plannedLine: RouteLine
    private var line: RouteLine
    /// An out & back's turnaround: the place half way along, and how far along that is (as on the Watch).
    private let turn: (point: CLLocation, along: Double)?
    private let name: String, routeID: String, hikeID: String
    /// Off the route (judged as on the Watch), and the latest distance from it, for the Live Activity.
    var off: Bool { straying.off != nil }
    private(set) var distance = 0.0
    private var straying = Straying(), turned = false, best = 0.0
    /// Alerts start once you have been on the route: starting at the car park away from the trail is not "off route".
    private(set) var joined = false

    private var reversal = Reversal()
    private(set) var asking = false
    var declinedAt: Double? { reversal.declinedAt }
    var canTurnAround: Bool { joined && !turned && Reversal.possible(progress: best, end: turn?.along ?? line.length) }
    var turnaroundPoint: TurnaroundPoint? { canTurnAround ? TurnaroundPoint(line.point(at: best), fraction: best / line.length) : nil }
    var progress: Double? { joined ? best : nil }

    init?(route: RouteDocument, hikeID: String) {
        guard let line = RouteLine(route.points.map(\.coordinate)) else { return nil }
        plannedLine = line; self.line = line
        let points = line.points
        // The saved path of an out & back is the way out followed by the same path back.
        let half = line.point(at: line.length / 2)
        turn = route.outAndBack == true && points.count >= 3 ? (CLLocation(latitude: half.latitude, longitude: half.longitude), line.length / 2) : nil
        name = route.name; routeID = route.id; self.hikeID = hikeID
    }

    static func requestPermission(_ done: @escaping @Sendable @MainActor (Bool) -> Void) {
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { granted, _ in Task { @MainActor in done(granted) } }
    }

    func fold(at point: TurnaroundPoint, along: Double?) -> Double? {
        guard CLLocationCoordinate2DIsValid(point.coordinate) else { return nil }
        let at = along ?? plannedLine.turnaroundAlong(point, near: progress, through: turn?.along ?? plannedLine.length)
        guard let folded = plannedLine.folded(at: at) else { return nil }
        line = folded; best = at; turned = true; joined = true; clearQuestion()
        return at
    }

    func clearQuestion() {
        asking = false; reversal.reset()
        let center = UNUserNotificationCenter.current()
        center.removePendingNotificationRequests(withIdentifiers: [questionID])
        center.removeDeliveredNotifications(withIdentifiers: [questionID])
    }
    func decline() { clearQuestion(); reversal.declinedAt = best }
    func pause() { reversal.reset(); straying.pause() }

    private var questionID: String { "guide-turn-" + hikeID }
    private func askTurn() {
        asking = true
        let content = UNMutableNotificationContent()
        content.title = "Turning around?"; content.body = "Follow the walked part of \(name) back to the start?"
        content.categoryIdentifier = NotificationPresenter.turnCategory; content.sound = .default
        content.userInfo = ["hike": hikeID, "route": routeID]
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: questionID, content: content, trigger: nil))
    }

    private func measure(_ coordinate: CLLocationCoordinate2D) {
        distance = line.nearest(coordinate).distance
        guard distance <= RouteLine.joinWithin else { reversal.reset(); return }
        joined = true
        if !turned, let ahead = line.progress(coordinate, from: best, within: RouteLine.joinWithin, through: turn?.along ?? line.length) {
            best = max(best, ahead)
        }
    }

    /// After a restart: rebuild progress from the fixes already recorded, without alerting for any of them.
    func prime(with recorded: [RoutePoint], declinedAt: Double?, questionPending: Bool) {
        asking = questionPending
        reversal.declinedAt = declinedAt
        guard !recorded.isEmpty else { return }
        // Phone track points omit horizontal accuracy: restore progress, the turnaround and whether you were off the
        // route (so still being off it brings no new alert); fresh fixes judge it from there.
        let step = max(1, recorded.count / 2000)
        for i in stride(from: 0, to: recorded.count, by: step) { restore(recorded[i]) }
        if let last = recorded.last { restore(last) }
    }

    private func restore(_ point: RoutePoint) {
        guard CLLocationCoordinate2DIsValid(point.coordinate) else { return }
        measure(point.coordinate)
        if joined { straying.prime(distance, at: point.time.flatMap { TrackTime.parse($0) } ?? Date()) }
        if let turn, best >= turn.along * 0.8, CLLocation(latitude: point.lat, longitude: point.lng).distance(from: turn.point) <= RouteLine.turnRadius { turned = true }
    }

    func update(_ location: CLLocation, asksAboutTurns: Bool) {
        guard CLLocationCoordinate2DIsValid(location.coordinate), location.horizontalAccuracy >= 0, location.horizontalAccuracy <= Straying.worstFix else { return }
        measure(location.coordinate)
        let d = distance
        guard joined else { return }
        // On leaving the route and, ever more rarely, while you stay off it; and once on coming back.
        switch straying.update(d, fix: location) {
        case .left, .reminder: alert("Off route", "About \(Int(d.rounded())) m from \(name). Check your map.", warning: true)
        case .back: alert("Back on route", "You are on \(name) again.", warning: false)
        case nil: break
        }
        if let turn, !turned {
            // Only on the way out: you have covered most of the outbound distance and reached the turnaround.
            if location.distance(from: turn.point) <= RouteLine.turnRadius && best >= turn.along * 0.8 {
                turned = true; clearQuestion()
                alert("Turnaround", "You reached the turnaround of \(name). Head back the way you came.", warning: false)
            }
        }
        if asksAboutTurns, canTurnAround, !asking, d <= RouteLine.joinWithin, reversal.shouldAsk(location, on: line, progress: best) { askTurn() }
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
    nonisolated static let turnCategory = "guide-early-turn"
    private weak var recorder: Recorder?

    func register(_ recorder: Recorder) {
        self.recorder = recorder
        let actions = [UNNotificationAction(identifier: "turn", title: "Turn around"), UNNotificationAction(identifier: "decline", title: "No")]
        let center = UNUserNotificationCenter.current()
        center.setNotificationCategories([UNNotificationCategory(identifier: Self.turnCategory, actions: actions, intentIdentifiers: [], options: .customDismissAction)])
        center.delegate = self
    }
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions { [.banner, .sound] }
    /// A permit alert opens the permit's booking grid on Recreation.gov.
    /// The permit's booking grid, opened on the entry date when the alert names one (?date=YYYY-MM-DD).
    nonisolated static func bookingURL(_ link: String, date: String? = nil) -> URL? {
        guard link.range(of: #"\Ahttps://www\.recreation\.gov/permits/[0-9]{1,12}/registration/detailed-availability\z"#, options: .regularExpression) != nil else { return nil }
        if let date, date.range(of: #"\A[0-9]{4}-[0-9]{2}-[0-9]{2}\z"#, options: .regularExpression) != nil { return URL(string: link + "?date=" + date) }
        return URL(string: link)
    }
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        let content = response.notification.request.content
        if content.categoryIdentifier == Self.turnCategory, let hike = content.userInfo["hike"] as? String,
           let route = content.userInfo["route"] as? String {
            switch response.actionIdentifier {
            case "turn": await recorder?.answerTurn(true, hike: hike, route: route)
            case "decline": await recorder?.answerTurn(false, hike: hike, route: route)
            default: break
            }
            return
        }
        // A request to join opens Settings › Members.
        if response.actionIdentifier == UNNotificationDefaultActionIdentifier, content.userInfo["open"] as? String == "members" {
            await MainActor.run { NotificationCenter.default.post(name: MembersView.open, object: nil) }
            return
        }
        guard response.actionIdentifier == UNNotificationDefaultActionIdentifier,
              let link = response.notification.request.content.userInfo["permitBooking"] as? String,
              let url = Self.bookingURL(link, date: response.notification.request.content.userInfo["entryDate"] as? String) else { return }
        await MainActor.run { UIApplication.shared.open(url) }
    }
}
