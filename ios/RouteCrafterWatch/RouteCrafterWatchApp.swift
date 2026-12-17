import SwiftUI
import HealthKit
import WatchKit

private let lime = Color(red: 0.87, green: 0.94, blue: 0.57), warn = Color(red: 0.95, green: 0.42, blue: 0.24)

/// watchOS relaunches the app with the workout still running after a crash: hand it back to the recorder.
final class WatchAppDelegate: NSObject, WKApplicationDelegate {
    func handleActiveWorkoutRecovery() { Task { @MainActor in WorkoutManager.shared.recover() } }
    /// The iPhone started a hike (HKHealthStore.startWatchApp): record it here too, on the iPhone's route, so the
    /// terrain, profile and numbers pages show on the wrist.
    func handle(_ workoutConfiguration: HKWorkoutConfiguration) {
        Task { @MainActor in
            let phone = PhoneLink.shared, link = RecordingLink.shared, workout = WorkoutManager.shared
            let launch = Date().timeIntervalSince1970
            link.connected()
            for _ in 0..<16 {
                guard workout.phase == .idle || workout.phase == .done else { return }
                if let peer = link.remote { phone.followPhone(peer); return }
                if link.lastClosure >= launch { return }
                try? await Task.sleep(for: .milliseconds(250))
            }
            guard link.lastClosure < launch else { return }
            await workout.start(following: nil)
        }
    }
}

@main struct RouteCrafterWatchApp: App {
    @WKApplicationDelegateAdaptor private var delegate: WatchAppDelegate
    @ObservedObject private var workout = WorkoutManager.shared
    @StateObject private var phone = PhoneLink.shared
    @Environment(\.scenePhase) private var scene
    var body: some Scene {
        WindowGroup {
            Group {
                switch workout.phase {
                case .idle, .starting: NavigationStack { StartView(routes: phone.routes) }
                case .running, .paused: WorkoutView()
                case .saving: ProgressView("Saving to Apple Health…")
                case .done: NavigationStack { SummaryView() }
                }
            }
            .onChange(of: scene) { if scene == .active { RecordingLink.shared.connected(); phone.updateTerrain() } }
            .environmentObject(workout)
            .alert("Route Crafter", isPresented: Binding(get: { workout.error != nil }, set: { if !$0 { workout.error = nil } })) { Button("OK") { workout.error = nil } } message: { Text(workout.error ?? "") }
        }
    }
}

private func miles(_ m: Double) -> String { Units.long(m) }
private func feet(_ m: Double) -> String { Units.height(m) }

struct StartView: View {
    static func date(_ url: URL) -> String { Double(url.deletingPathExtension().lastPathComponent.replacingOccurrences(of: "unsaved-", with: "")).map { Date(timeIntervalSince1970: $0).formatted(date: .abbreviated, time: .shortened) } ?? "" }
    /// A route this close (about a mile) is offered first: you are probably about to hike it.
    static let nearbyLimit = 1609.344
    @EnvironmentObject private var workout: WorkoutManager
    @StateObject private var nearby = Nearby()
    /// The kept track being deleted, while the question is up.
    @State private var doomed: URL?
    @Environment(\.scenePhase) private var scene
    @ObservedObject private var link = RecordingLink.shared
    let routes: [WatchRoute]
    /// The choices appear once sorted by where you are (or after a few seconds without a fix), so nothing moves under
    /// a finger as the nearby route jumps to the top.
    @State private var settled = false
    var body: some View {
        let list = nearby.sorted(routes)
        let suggestion = list.first.flatMap { ($0.distance ?? .infinity) <= Self.nearbyLimit ? $0 : nil }
        let ready = settled || nearby.here != nil || routes.isEmpty
        List {
            if link.remote == nil, !ready {
                HStack { ProgressView().frame(width: 24); Text("Finding routes near you…").font(.footnote) }
                    .task { try? await Task.sleep(for: .seconds(3)); settled = true }
            }
            if let peer = link.remote {
                // The iPhone is already recording a hike: nothing to choose, just show it here too.
                Section("Recording on iPhone") {
                    PeerStats(state: peer)
                    Button { follow(nil, joining: peer.workoutSessionUUID) } label: { Label("Show on Watch", systemImage: "applewatch").foregroundStyle(.black) }
                        .listItemTint(lime).disabled(workout.phase == .starting)
                }
            }
            if link.remote == nil, ready, let suggestion {
                Section("Nearby") {
                    Button { follow(suggestion.route) } label: {
                        VStack(alignment: .leading, spacing: 2) {
                            Label("Follow \(suggestion.route.name)", systemImage: "location.north.line.fill").lineLimit(2)
                            PlannedSunset(route: suggestion.route)
                            Text(away(suggestion.distance)).lineLimit(1).minimumScaleFactor(0.75).font(.footnote).opacity(0.7)
                        }.foregroundStyle(.black)
                    }.listItemTint(lime).disabled(workout.phase == .starting)
                }
            }
            if link.remote == nil, ready {
                Button { follow(nil) } label: { Label("Free hike", systemImage: "figure.hiking").foregroundStyle(suggestion == nil ? .black : .white) }
                    .listItemTint(suggestion == nil ? lime : Color.white.opacity(0.15)).disabled(workout.phase == .starting)
            }
            if !workout.unsaved.isEmpty {
                Section("Not in Apple Health yet") {
                    ForEach(workout.unsaved, id: \.self) { url in
                        let saving = workout.savingBackups.contains(url.lastPathComponent)
                        Button { Task { await workout.save(url) } } label: {
                            Label(saving ? "Saving to Health…" : "Save hike \(Self.date(url))", systemImage: saving ? "hourglass" : "square.and.arrow.down")
                        }
                            .accessibilityValue(Text(saving ? Self.date(url) : ""))
                            .disabled(saving)
                            // A track that cannot be read, or that Health already has, can be removed (asked first).
                            .swipeActions { Button("Delete", role: .destructive) { doomed = url }.disabled(saving) }
                    }
                }
            }
            if link.remote == nil, ready { Section(nearby.here == nil ? "Follow a route" : "Routes, nearest first") {
                if routes.isEmpty { Text("Open Route Crafter on your iPhone to send your routes here.").font(.footnote).foregroundStyle(.secondary) }
                ForEach(list.filter { $0.route.id != suggestion?.route.id }, id: \.route.id) { item in
                    Button { follow(item.route) } label: {
                        VStack(alignment: .leading) {
                            Text(item.route.name).lineLimit(2)
                            PlannedSunset(route: item.route)
                            Text([item.route.length.map(miles), item.distance.map { away($0) }].compactMap { $0 }.joined(separator: " · ")).lineLimit(1).minimumScaleFactor(0.75).font(.footnote).foregroundStyle(.secondary)
                        }
                    }.disabled(workout.phase == .starting)
                }
            } }
        }
        .navigationTitle("Route Crafter")
        .fullScreenCover(item: $counting) { pending in
            StartCountdown { counting = nil; Task { await workout.start(following: pending.route, joining: nil) } }
        }
        .onChange(of: scene == .active && workout.phase == .idle, initial: true) { _, available in
            if available { nearby.refresh() } else { nearby.cancel() }
        }
        .onDisappear { nearby.cancel() }
        .confirmationDialog("Discard this GPS track?", isPresented: Binding(get: { doomed != nil }, set: { if !$0 { doomed = nil } }), titleVisibility: .visible) {
            Button("Discard", role: .destructive) { if let doomed { workout.discard(doomed) }; doomed = nil }
                .disabled(doomed.map { workout.savingBackups.contains($0.lastPathComponent) } ?? true)
        }
        #if DEBUG
        // Simulator checks: launch with `-followRoute 0` (a route index) or `-followRoute -1` (free hike) to start at once.
        .task { if let i = UserDefaults.standard.object(forKey: "followRoute") as? Int ?? (UserDefaults.standard.string(forKey: "followRoute")).flatMap(Int.init), workout.phase == .idle { follow(routes.indices.contains(i) ? routes[i] : nil) } }
        #endif
    }
    /// A hike you start here counts down first (a tap skips it); joining the iPhone's hike starts at once.
    private func follow(_ route: WatchRoute?, joining id: UUID? = nil) {
        if id == nil { counting = .init(route: route) } else { Task { await workout.start(following: route, joining: id) } }
    }
    private struct Pending: Identifiable { let id = UUID(); let route: WatchRoute? }
    @State private var counting: Pending?
    private func away(_ m: Double?) -> String {
        guard let m else { return "" }
        return Units.away(m)
    }
}

/// Preview the scheduled hike. During recording WorkoutManager uses actual progress and daylight.
private struct PlannedSunset: View {
    let route: WatchRoute
    private var warning: String? {
        guard let start = route.startTime, let place = route.coordinates.first, let metres = route.length else { return nil }
        let seconds = metres / 4000 * 3600 + (route.profile?.climb(from: 0) ?? 0) * 6
        let end = start.addingTimeInterval(seconds)
        // A pre-dawn departure can still have plenty of daylight. Find the first daylight on this hike.
        let daylight = stride(from: 0.0, through: min(seconds, 86400), by: 600).lazy.map { start.addingTimeInterval($0) }
            .first { Wireframe.Palette.sunUp(at: place, on: $0) }
        guard let daylight else { return Wireframe.Palette.sunUp(at: place, on: end) ? nil : "Planned hike in darkness" }
        guard let sunset = Wireframe.Palette.sunset(at: place, after: daylight), end > sunset else { return nil }
        return "Planned finish after sunset"
    }
    var body: some View {
        if let warning { Label(warning, systemImage: "sunset.fill").font(.footnote) }
    }
}

/// Swipe between the controls, the terrain (shown first: where you are and where the route goes), the route's height
/// profile (when following a route) and the hike's numbers.
struct WorkoutView: View {
    @EnvironmentObject private var workout: WorkoutManager
    private var look = Look()
    @ObservedObject private var link = RecordingLink.shared
    @State private var profile: RouteProfile?
    @State private var page = WorkoutView.first
    private static var first: Int {
        #if DEBUG
        // Simulator checks: `-workoutPage 3` opens on another page (pages cannot be swiped from a script).
        if let page = UserDefaults.standard.object(forKey: "workoutPage") as? Int ?? UserDefaults.standard.string(forKey: "workoutPage").flatMap(Int.init) { return page }
        #endif
        return 1
    }
    var body: some View {
        GeometryReader { safeArea in
            // The pager and each page use the display proposal. Only foreground content uses its insets.
            GeometryReader { display in
                let safe = safeArea.safeAreaInsets
                let content = EdgeInsets(top: safe.top, leading: safe.leading,
                                         bottom: max(safe.bottom, 18) + (workout.phase == .paused ? 24 : 0), trailing: safe.trailing)
                let layout = WorkoutPageLayout(size: display.size, insets: content, palette: look.palette)
                TabView(selection: $page) {
                    ControlsView().scenePadding(.horizontal).padding(content).modifier(layout).tag(0)
                    WireframeView(active: page == 1, insets: content, profile: profile).modifier(layout).tag(1)
                    if let profile { ProfileView(profile: profile).padding(content).modifier(layout).tag(2) }
                    HealthView(active: page == 3, insets: content).modifier(layout).tag(3)
                }
                .task(id: workout.route) {
                    var next = workout.route?.profile
                    if next == nil, let grid = workout.route?.terrain, let line = workout.line {
                        next = await Task.detached(priority: .utility) { RouteProfile(line, on: grid) }.value
                    }
                    guard !Task.isCancelled else { return }
                    profile = next
                    if page == 2 && next == nil { page = 1 }
                }
                .dynamicTypeSize(...DynamicTypeSize.xxLarge)
                .tabViewStyle(.page)
                // Walking back the way you came: asked once (with a tap on the wrist).
                .alert("Turning around?", isPresented: Binding(get: { workout.askTurn }, set: { if !$0 && workout.askTurn { workout.declineTurn() } })) {
                    Button("Turn around") { workout.turnAround() }
                    Button("No", role: .cancel) { workout.declineTurn() }
                } message: { Text("To go counts the way back to the start.") }
                .overlay(alignment: .bottom) {
                    if workout.phase == .paused {
                        Label("PAUSED", systemImage: "pause.fill").font(.caption2.bold())
                            .padding(.horizontal, 7).padding(.vertical, 2)
                            .foregroundStyle(.black).background(lime, in: Capsule())
                            .opacity(look.dim ? 0.45 : 1)
                            .padding(.bottom, max(safe.bottom, 18)).allowsHitTesting(false)
                            .accessibilityLabel("Paused")
                    }
                }
            }
            .ignoresSafeArea(.all)
        }
        .background { look.palette.ground.ignoresSafeArea(.all) }
    }
}

private struct WorkoutPageLayout: ViewModifier {
    let size: CGSize, insets: EdgeInsets, palette: Wireframe.Palette

    func body(content: Content) -> some View {
        content.frame(width: size.width, height: size.height)
            // The map runs edge to edge, top to bottom: no shading over it.
            .background { palette.ground.ignoresSafeArea(.all) }
            .ignoresSafeArea(.all)
    }
}

/// Only while following a route: on it, on the way to it, or off it (and how far).
struct RouteStatus: View {
    @EnvironmentObject private var workout: WorkoutManager
    var body: some View {
        if workout.route != nil {
            let off = workout.offBy
            Label(off.map { "Off route · \(feet($0))" } ?? (workout.joined ? "On route" : "Heading to route"), systemImage: off != nil ? "exclamationmark.triangle.fill" : "point.topleft.down.to.point.bottomright.curvepath")
                .lineLimit(1).minimumScaleFactor(0.75).font(.footnote.weight(.semibold)).foregroundStyle(off != nil ? .black : .white)
                .padding(.horizontal, 8).padding(.vertical, 3)
                .background(off != nil ? warn : Color.white.opacity(0.15), in: Capsule())
        }
    }
}

private struct PeerStats: View {
    let state: RecordingState
    var body: some View {
        VStack(alignment: .leading) {
            Text(state.routeName ?? "Free hike")
            Text(Duration.seconds(state.elapsed).formatted(.time(pattern: .hourMinuteSecond)))
            Text("\(Units.long(state.distance)) · +\(Units.height(state.gain))")
            if state.phase == .paused { Text("Paused") }
        }.font(.footnote).lineLimit(1).minimumScaleFactor(0.75)
    }
}

struct ControlsView: View {
    private var look = Look()
    @EnvironmentObject private var workout: WorkoutManager
    /// The terrain view's look: by the sun, or always the daylight or the dark one.
    @AppStorage(Wireframe.Palette.key) private var theme = "auto"
    /// Whether a low battery (or Low Power Mode) may switch the battery saver on.
    @AppStorage(WorkoutManager.saverKey) private var saver = true
    @State private var confirmEnd = false
    @State private var confirmTurn = false
    @State private var confirmDiscard = false
    var body: some View {
        ScrollView { controls }
        .alert("Discard hike?", isPresented: $confirmDiscard) {
            Button("Cancel", role: .cancel) {}
            Button("Discard", role: .destructive) { workout.discardHike() }
        } message: { Text("Discards it on your iPhone too.") }
    }
    private var controls: some View {
        let looks = Wireframe.Palette.choices
        return VStack(spacing: 10) {
            if let route = workout.route { Text(route.name).font(.footnote).lineLimit(2).multilineTextAlignment(.center).foregroundStyle(look.palette.ink) }
            HStack(spacing: 10) {
                control(workout.phase == .paused ? "Resume" : "Pause", workout.phase == .paused ? "play.fill" : "pause.fill", lime) { if workout.phase == .paused { RecordingLink.shared.userControl(.running); workout.resume() }
                    else { RecordingLink.shared.userControl(.paused); workout.pause() } }
                control("End", "xmark", warn) { confirmEnd = true }
            }
            // Heading back early: the walked part becomes the way back (also asked when you start walking back).
            if workout.canTurnAround {
                Button { confirmTurn = true } label: { Label("Turn around", systemImage: "arrow.uturn.backward") }
                    .font(.footnote).buttonStyle(.bordered).controlSize(.small)
            }
            // The terrain view's look, and whether a low battery may switch the battery saver on.
            HStack(spacing: 6) {
                Button { theme = looks[((looks.firstIndex(of: theme) ?? 0) + 1) % looks.count]; settingsChanged() } label: { Label(theme.capitalized, systemImage: theme == "day" ? "sun.max.fill" : theme == "night" ? "moon.fill" : "circle.lefthalf.filled") }
                    .accessibilityLabel("Map look: \(theme)")
                Button { saver.toggle(); settingsChanged(); workout.judgeSaver() } label: { Label(saver ? (workout.saver ? "On" : "Auto") : "Off", systemImage: "battery.25") }
                    .accessibilityLabel("Battery saver: \(saver ? (workout.saver ? "on" : "automatic") : "off")")
            }.font(.footnote).buttonStyle(.bordered).controlSize(.small)
            Divider()
            Button(role: .destructive) { confirmDiscard = true } label: { Text("Discard").frame(minHeight: 44) }
                .font(.footnote).buttonStyle(.plain)
        }.foregroundStyle(look.palette.ink)
        // One stray tap would fold the route for the rest of the hike.
        .confirmationDialog("Turn around here?", isPresented: $confirmTurn, titleVisibility: .visible) {
            Button("Turn around") { workout.turnAround() }
            Button("Cancel", role: .cancel) {}
        } message: { Text("To go counts the way back to the start.") }
        .confirmationDialog("End this hike?", isPresented: $confirmEnd, titleVisibility: .visible) {
            Button("Save hike") { workout.end() }
            Button("Keep going", role: .cancel) {}
        } message: { Text("Saves to Apple Health.") }

    }
    private func settingsChanged() {
        WatchPreferences.changed()
        PhoneLink.shared.sendSettings()
    }
    private func control(_ title: String, _ symbol: String, _ tint: Color, _ action: @escaping () -> Void) -> some View {
        // VoiceOver reads the word under the button (End), not the symbol's own name (Close).
        VStack { Button(action: action) { Image(systemName: symbol).font(.title2).foregroundStyle(.black.opacity(0.85)) }.tint(tint).buttonStyle(.borderedProminent).buttonBorderShape(.circle).accessibilityLabel(title); Text(title).font(.footnote).accessibilityHidden(true) }
    }
}

struct SummaryView: View {
    @EnvironmentObject private var workout: WorkoutManager
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 6) {
                if workout.healthStatus == .saved || workout.healthStatus == .needsRoute {
                    Text(workout.route?.name ?? "Hike").font(.headline)
                    Text(Duration.seconds(workout.duration).formatted(.time(pattern: .hourMinuteSecond))).lineLimit(1).minimumScaleFactor(0.75).font(.title2.monospacedDigit()).foregroundStyle(lime)
                    Text(miles(workout.covered)).lineLimit(1).minimumScaleFactor(0.75)
                    Label(feet(workout.climb), systemImage: "arrow.up.right").lineLimit(1).minimumScaleFactor(0.75).accessibilityLabel("Gained \(Units.spoken(workout.climb))")
                    Text(workout.healthStatus == .needsRoute ? "Workout saved · GPS incomplete" : "Saved to Apple Health").font(.footnote).foregroundStyle(.secondary)
                } else { Text("Workout not saved").font(.footnote) }
                if let url = workout.finishedBackup {
                    if let message = workout.retryMessage { Text(message).font(.footnote) }
                    Text("Kept on Watch").font(.footnote)
                    Button("Try again") { Task { await workout.save(url) } }
                        .disabled(workout.savingBackups.contains(url.lastPathComponent))
                }
                Button("Done") { workout.dismiss() }.tint(lime).padding(.top, 6)
            }
        }
    }
}

/// Three, two, one before a hike starts (as Apple Fitness counts down): a ring fills each second; a tap starts at once.
struct StartCountdown: View {
    let start: () -> Void
    @State private var left = 3
    @State private var fill = 0.0
    @State private var started = false
    var body: some View {
        ZStack {
            Color.black.opacity(0.82).ignoresSafeArea()
            ZStack {
                Circle().stroke(Color.white.opacity(0.18), lineWidth: 8)
                Circle().trim(from: 0, to: fill).stroke(Color.green, style: StrokeStyle(lineWidth: 8, lineCap: .round)).rotationEffect(.degrees(-90))
                Text("\(left)").font(.system(size: 54, weight: .bold, design: .rounded)).monospacedDigit().foregroundStyle(.white).contentTransition(.numericText(countsDown: true))
            }
            .frame(width: 120, height: 120)
        }
        .contentShape(Rectangle())
        .onTapGesture { go() }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Starting in \(left)")
        .accessibilityHint("Tap to start now")
        .accessibilityAddTraits(.isButton)
        .task {
            for n in stride(from: 3, through: 1, by: -1) {
                guard !started else { return }
                withAnimation(.snappy) { left = n }
                fill = 0; withAnimation(.linear(duration: 1)) { fill = 1 }
                try? await Task.sleep(for: .seconds(1))
            }
            go()
        }
    }
    private func go() { guard !started else { return }; started = true; start() }
}
