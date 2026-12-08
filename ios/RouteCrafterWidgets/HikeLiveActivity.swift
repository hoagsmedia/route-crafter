import ActivityKit
import SwiftUI
import WidgetKit

@main struct RouteCrafterWidgets: WidgetBundle {
    var body: some Widget { HikeLiveActivity() }
}

private let pine = Color(red: 0.09, green: 0.24, blue: 0.21), lime = Color(red: 0.87, green: 0.94, blue: 0.57), warn = Color(red: 0.89, green: 0.35, blue: 0.2), danger = Color(red: 0.86, green: 0.1, blue: 0.12)

private extension HikeActivityAttributes.ContentState {
    var statusText: String? {
        switch status {
        case .paused: "Paused"
        case .gpsStopped: "GPS stopped"
        case .signalLost: "GPS lost"
        case nil: stoppedAfter == nil ? nil : "Stopped"
        }
    }

    var statusColor: Color {
        if alert != nil { return danger }
        if status == .gpsStopped || status == .signalLost || offRoute != nil { return warn }
        return lime
    }

    var statusIcon: String {
        if alert != nil { return "sos.circle.fill" }
        if status == .paused { return "pause.fill" }
        if status == .gpsStopped || status == .signalLost { return "location.slash.fill" }
        return offRoute == nil ? "figure.hiking" : "exclamationmark.triangle.fill"
    }
}

struct HikeLiveActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: HikeActivityAttributes.self) { context in
            CardView(attributes: context.attributes, state: context.state)
                .activityBackgroundTint(pine.opacity(0.92)).activitySystemActionForegroundColor(lime)
        } dynamicIsland: { context in
            let s = context.state, off = s.offRoute != nil, sos = s.alert != nil
            return DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    HStack(spacing: 4) {
                        Image(systemName: s.statusIcon)
                        Clock(attributes: context.attributes, state: s).lineLimit(1).minimumScaleFactor(0.7)
                    }
                    .font(.title3.monospacedDigit().weight(.semibold)).foregroundStyle(s.statusColor).padding(.leading, 4)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    Text(s.distanceText).font(.title3.monospacedDigit().weight(.semibold)).padding(.trailing, 4)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    VStack(spacing: 6) {
                        if let alert = s.alert { AlertBanner(text: alert) }
                        if off { RouteBanner(state: s) }
                        if s.turnBack != nil { TurnBack(state: s).font(.subheadline.weight(.semibold)) }
                        HStack {
                            Text(s.notice ?? s.statusText ?? context.attributes.name).lineLimit(1).foregroundStyle(.secondary)
                            Spacer()
                            Label(s.climbText, systemImage: "arrow.up.right").foregroundStyle(.secondary)
                        }.font(.subheadline)
                    }.padding(.horizontal, 4)
                }
            } compactLeading: {
                Image(systemName: s.statusIcon).foregroundStyle(s.statusColor)
            } compactTrailing: {
                if sos { Text("SOS").bold().foregroundStyle(danger) }
                else if s.status == .paused { Text("Paused").foregroundStyle(lime) }
                else { Text(off ? s.offText : s.distanceText).monospacedDigit().lineLimit(1).minimumScaleFactor(0.7).foregroundStyle(off ? warn : .white).frame(maxWidth: 76) }
            } minimal: {
                Image(systemName: s.statusIcon).foregroundStyle(s.statusColor)
            }
            .keylineTint(s.statusColor)
        }
        // The card on the Apple Watch's Smart Stack too, for a hike recorded only on the iPhone (WatchCard).
        .supplementalActivityFamilies([.small])
    }
}

/// The Lock Screen card, or on an Apple Watch (`.small`) a compact one: the name and the three numbers, with an SOS or
/// off-route line in place of the name when there is one.
private struct CardView: View {
    let attributes: HikeActivityAttributes, state: HikeActivityAttributes.ContentState
    var body: some View {
        if family == .small { WatchCard(attributes: attributes, state: state) } else { LockScreenView(attributes: attributes, state: state) }
    }
    @Environment(\.activityFamily) private var family
}

private struct WatchCard: View {
    let attributes: HikeActivityAttributes, state: HikeActivityAttributes.ContentState
    var body: some View {
        let off = state.offRoute != nil
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 4) {
                Image(systemName: state.statusIcon)
                Text(state.alert ?? state.notice ?? state.statusText ?? (off ? "Off route · \(state.offText)" : attributes.name)).lineLimit(1)
            }.font(.caption.weight(.semibold)).foregroundStyle(state.statusColor)
            Clock(attributes: attributes, state: state).font(.title3.monospacedDigit().weight(.semibold)).foregroundStyle(.white)
            HStack {
                Text(state.distanceText); Spacer(minLength: 4); Label(state.climbText, systemImage: "arrow.up.right")
            }.font(.footnote.monospacedDigit().weight(.semibold)).foregroundStyle(.white).lineLimit(1).minimumScaleFactor(0.8)
        }
        .padding(.horizontal, 2)
    }
}

/// Elapsed time without the pauses, ticking on its own (no updates needed) until GPS stops.
private struct Clock: View {
    let attributes: HikeActivityAttributes, state: HikeActivityAttributes.ContentState
    var body: some View {
        if let stopped = state.stoppedAfter { Text(Duration.seconds(stopped.rounded()).formatted(.time(pattern: .hourMinuteSecond))) }
        else { Text(timerInterval: attributes.startedAt.addingTimeInterval(state.paused ?? 0)...Date.distantFuture, countsDown: false) }
    }
}

private struct RouteBanner: View {
    let state: HikeActivityAttributes.ContentState
    var body: some View {
        Label("Off route · \(state.offText) away", systemImage: "exclamationmark.triangle.fill")
            .font(.subheadline.weight(.semibold)).foregroundStyle(.white)
            .frame(maxWidth: .infinity).padding(.vertical, 6).background(warn, in: Capsule())
    }
}

/// A live group's SOS, in red over everything else on the card.
private struct AlertBanner: View {
    let text: String
    var body: some View {
        Label(text, systemImage: "sos.circle.fill").lineLimit(1)
            .font(.subheadline.weight(.bold)).foregroundStyle(.white)
            .frame(maxWidth: .infinity).padding(.vertical, 6).background(danger, in: Capsule())
    }
}

/// "Turnaround in 42:10" (or sunset, when that comes first), counting down on its own; "head back now" once passed.
private struct TurnBack: View {
    let state: HikeActivityAttributes.ContentState
    var body: some View {
        if let at = state.turnBack {
            let sunset = state.turnBackLabel == "Sunset"
            HStack(spacing: 4) {
                Image(systemName: sunset ? "sunset.fill" : "arrow.uturn.backward.circle.fill")
                // A countdown range must not be empty: once the time has passed (the card was drawn after it), say so.
                if at > Date() { Text(sunset ? "Sunset in" : "Turnaround in"); Text(timerInterval: Date()...at, countsDown: true).monospacedDigit() }
                else { Text(sunset ? "Sunset: head back now" : "Turnaround: head back now") }
                Spacer(minLength: 0)
            }.lineLimit(1).foregroundStyle(lime)
        }
    }
}

private struct LockScreenView: View {
    let attributes: HikeActivityAttributes, state: HikeActivityAttributes.ContentState
    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Image(systemName: state.statusIcon).foregroundStyle(state.statusColor)
                Text(attributes.name).font(.headline).lineLimit(1)
                Spacer()
                if attributes.guided { Text(state.offRoute != nil ? "Off route" : state.joined ? "On route" : "Heading to route").font(.caption.weight(.bold)).padding(.horizontal, 8).padding(.vertical, 3).background(state.offRoute == nil ? lime.opacity(0.25) : warn, in: Capsule()) }
            }
            if let alert = state.alert { AlertBanner(text: alert) }
            HStack(alignment: .firstTextBaseline) {
                stat { Clock(attributes: attributes, state: state) } label: { Text(state.notice ?? state.statusText ?? "Time").lineLimit(1) }
                stat { Text(state.distanceText) } label: { Text("Distance") }
                stat { Text(state.climbText) } label: { Text("Climb") }
            }
            if state.offRoute != nil { RouteBanner(state: state) }
            if state.turnBack != nil { TurnBack(state: state).font(.subheadline.weight(.semibold)) }
        }
        .foregroundStyle(.white).padding(16)
    }
    private func stat<V: View, L: View>(@ViewBuilder _ value: () -> V, @ViewBuilder label: () -> L) -> some View {
        VStack(alignment: .leading, spacing: 2) { value().font(.title2.monospacedDigit().weight(.semibold)); label().font(.caption).foregroundStyle(.white.opacity(0.7)) }
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}
