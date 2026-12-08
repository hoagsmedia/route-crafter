import ActivityKit
import Foundation

/// The hike's Live Activity: lock screen card and Dynamic Island. The clock ticks on its own; updates are sent only
/// when something visible changes (every ~50 m walked, or leaving/rejoining the route), to stay within iOS's budget.
@MainActor final class LiveHike {
    private var activity: Activity<HikeActivityAttributes>?
    private var last: HikeActivityAttributes.ContentState?
    private var lastUpdate = Date.distantPast
    private var lastPassed = false

    func start(_ hike: RouteDocument, guided: Bool, startedAt: Date, state: HikeActivityAttributes.ContentState) {
        guard ActivityAuthorizationInfo().areActivitiesEnabled else { return }
        // One per hike: after an app restart, adopt the activity that is still showing instead of adding a second.
        for running in Activity<HikeActivityAttributes>.activities {
            if running.attributes.hikeId == hike.id, activity == nil { activity = running; last = nil }
            else if running.id != activity?.id { Task { await running.end(nil, dismissalPolicy: .immediate) } }
        }
        // An adopted card is brought up to date at once (its numbers are from before the restart).
        if activity != nil { update(state); return }
        activity = try? Activity.request(attributes: .init(hikeId: hike.id, name: hike.name, startedAt: startedAt, guided: guided), content: .init(state: state, staleDate: nil))
        last = state; lastUpdate = Date()
    }

    func update(_ state: HikeActivityAttributes.ContentState) {
        guard let activity else { return }
        // The turn-back time passing redraws the card once ("head back now" instead of a stopped countdown).
        let passed = state.turnBack.map { $0 <= Date() } ?? false
        if let last, (last.offRoute == nil) == (state.offRoute == nil), last.status == state.status, last.stoppedAfter == state.stoppedAfter, last.paused == state.paused, last.joined == state.joined, last.metric == state.metric, last.notice == state.notice, last.alert == state.alert, last.turnBack == state.turnBack, lastPassed == passed, last.turnBackLabel == state.turnBackLabel {
            if Date().timeIntervalSince(lastUpdate) < 15 { return }
            if state.climbText == last.climbText, state.distanceText == last.distanceText,
               abs((state.offRoute ?? 0) - (last.offRoute ?? 0)) < 25 { return }
        }
        lastUpdate = Date()
        last = state; lastPassed = passed
        // No alert of its own: RouteGuide already vibrates and notifies when you leave the route; the card turns orange.
        Task { await activity.update(.init(state: state, staleDate: nil)) }
    }

    func end() {
        let ending = Activity<HikeActivityAttributes>.activities
        activity = nil; last = nil
        Task { for a in ending { await a.end(nil, dismissalPolicy: .immediate) } }
    }
}
