import SwiftUI
import CoreLocation
import WatchKit

/// A move of the picture from where it was to where a fix puts it, done a little before the next fix is due, so the
/// view glides rather than steps and then rests.
private struct Glide {
    static let time = 0.9
    var from: Wireframe.Pose, to: Wireframe.Pose, start = Date()
    func pose(at now: Date) -> Wireframe.Pose { from.toward(to, min(1, max(0, now.timeIntervalSince(start) / Self.time))) }
}

/// A scale bar: a round distance in your units, as long as that distance is on the ground where you are.
private struct ScaleBar: View {
    var type = WorkoutType()
    let metresPerPoint: Double, metric: Bool, palette: Wireframe.Palette
    /// The longest bar (points), and the round distances to choose from (metres, with their names).
    private static let longest = 64.0
    private static let metricSteps = [(20.0, "20 m"), (50, "50 m"), (100, "100 m"), (200, "200 m"), (500, "500 m"), (1000, "1 km"), (2000, "2 km")]
    private static let imperialSteps = [(15.24, "50 ft"), (30.48, "100 ft"), (60.96, "200 ft"), (152.4, "500 ft"), (304.8, "1000 ft"), (804.672, "0.5 mi"), (1609.344, "1 mi")]
    var body: some View {
        let steps = metric ? Self.metricSteps : Self.imperialSteps
        let step = steps.last { $0.0 / metresPerPoint <= Self.longest } ?? steps[0], width = step.0 / metresPerPoint
        VStack(alignment: .leading, spacing: 1) {
            Text(step.1).lineLimit(1).font(type.label).foregroundStyle(palette.ink)
            Path { p in p.move(to: CGPoint(x: 0.5, y: 0)); p.addLine(to: CGPoint(x: 0.5, y: 4)); p.addLine(to: CGPoint(x: width, y: 4)); p.addLine(to: CGPoint(x: width, y: 0)) }
                .stroke(palette.ink, lineWidth: 1).frame(width: width + 1, height: 5)
        }
        .padding(.horizontal, 5).padding(.vertical, 3).background(palette.card, in: RoundedRectangle(cornerRadius: 4))
    }
}

/// The hike as an old-school vector display: the ground around you as green contour lines, your route glowing over it
/// and you as a dot with a headlight, seen from a terrain-following drone. In daylight it turns pale, with dark
/// lines and type, to be read in the sun (or as chosen on the controls page). The Digital Crown zooms out, up to a
/// flat map from above. The iPhone supplies route terrain and local grids for free hikes. Cached grids work
/// without signal, with a flat grid outside coverage. Wrist down, nearby streets and paths dim behind the route.
struct WireframeView: View {
    /// Whether this is the page showing: on another page nothing is worked out or redrawn.
    var active = true
    var insets = EdgeInsets()
    @ObservedObject private var phone = PhoneLink.shared
    @EnvironmentObject private var workout: WorkoutManager
    @Environment(\.isLuminanceReduced) private var dim
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scene
    /// Watched so that a change of units (sent from the iPhone) redraws this; UnitsChoice.metric reads the same key.
    @AppStorage(UnitsChoice.key) private var units: String?
    /// How far the Digital Crown has zoomed out (0: the chase camera, 1: the map from above); kept between hikes.
    /// Starts at the high chase view (above and behind you, the terrain around and ahead in sight); a new key so
    /// everyone starts there once, whatever the crown was left at before.
    @AppStorage("wireframeZoom.v2") private var zoom = Wireframe.highChase
    @AppStorage(Wireframe.Palette.key) private var theme = "auto"
    @FocusState private var crowned: Bool
    /// When the crown last turned (the scale bar shows for a moment after), and when the ground was last redone for
    /// it (not at every click of the crown).
    @State private var zoomed: Date?
    @State private var scaled = false
    @State private var rezoomed = Date.distantPast
    /// Type sizes, growing with the Watch's text size: the distance left, its unit, the second row, the small labels.
    @ScaledMetric(relativeTo: .title3) private var figure = 30.0
    @ScaledMetric(relativeTo: .footnote) private var unit = 16.0
    @ScaledMetric(relativeTo: .footnote) private var detail = 16.0
    @ScaledMetric(relativeTo: .caption2) private var label = 13.0
    /// The route's line as drawn, the grid's contour lines (worked out in the background) and the ground for the
    /// latest fix: each kept until what it is made from changes.
    @State private var waypoints: [Wireframe.Waypoint] = []
    @State private var footerHeight = 0.0
    @State private var waypointHeight = 34.0
    /// The compass: a pill by the clock, opened by a tap into the full tape across the top (closes after a while).
    @State private var compassOpen = false
    /// The waypoint whose pill was tapped away: it stays hidden until the next one comes up.
    @State private var waypointDismissed: String?
    @State private var lastTurn = Date.distantPast
    @State private var trace: RouteLine?
    /// The route's height profile, for the climb still ahead.
    let profile: RouteProfile?
    @State private var draped: (grid: TerrainGrid, paths: Wireframe.DrapedPaths)?
    @State private var contours: Contours?
    @State private var detailContours: Contours?
    @State private var contoured: Terrain?
    @State private var ground: Wireframe.Ground?
    @State private var glide: Glide?
    /// A glide is under way: only then is the picture redrawn between fixes.
    @State private var gliding = false
    /// Frames a second while gliding; the share of the way the camera swings toward its direction per fix;
    /// how near the route (m) you are drawn on it; and the moves
    /// worth gliding over: more than `least` (metres or degrees), less than `jump` metres.
    private static let frames = 15.0, swing = 0.25, snapWithin = 25.0, least = 0.3, jump = 100.0
    /// Seconds the scale bar stays after the crown stops;
    /// the least time between redoing the ground while the crown turns; and how long after the screen wakes the crown
    /// is claimed again (seconds).
    private static let scaleStays = 1.5, rezoomEvery = 0.2, refocusAfter = 0.3
    /// How far into the bottom inset the corner numbers go (the page dots sit in the middle of it).
    private static let besideDots = 2.0
    /// The waypoint pill shows from this far before a named waypoint (metres along the route) until this far past it.
    static let waypointAhead = 800.0, waypointPassed = 30.0
    /// Seconds the opened compass tape stays before it folds back into the pill.
    private static let compassStays = 6.0

    /// The compass only runs while it can be seen to matter: this page showing on a lit screen, the hike not paused.
    private var wantsCompass: Bool { lit && workout.phase == .running }
    /// This page is showing on a lit screen (the hike may be paused): the crown zooms and contours are worked out.
    private var lit: Bool { active && !dim && scene == .active }
    private var mayGlide: Bool { wantsCompass && !reduceMotion && !workout.saver }
    private var grid: TerrainGrid? { phone.terrain }
    private struct Terrain: Equatable { var grid: TerrainGrid?, metric: Bool, patch: Contours.Patch? }
    /// The look: by the sun (or as chosen); wrist down always the dark one, with few lit pixels.
    private var palette: Wireframe.Palette { dim ? .dimmed : .chosen(theme, at: workout.mapFix?.coordinate) }

    var body: some View {
        crownControls
    }

    private var map: some View {
        // Off the route its line and the numbers' trim turn amber, red when well off.
        let palette = palette, alert = workout.offBy.map { $0 > RouteLine.wellOff ? palette.red : palette.amber }
        return ZStack {
            if let glide, let ground {
                if gliding && mayGlide {
                    TimelineView(.animation(minimumInterval: 1 / Self.frames)) { time in
                        picture(ground, glide.pose(at: time.date), alert: alert)
                    }
                } else { picture(ground, glide.to, alert: alert) }
            } else {
                Text("Waiting for GPS…").font(.system(.footnote, design: .monospaced)).foregroundStyle(palette.text)
                    .frame(maxWidth: .infinity, maxHeight: .infinity).overlay(alignment: .top) { if !dim && compassOpen { CompassTape(heading: nil, palette: palette).scenePadding(.horizontal).padding(.top, insets.top) } }
            }
            VStack(spacing: 2) {
                // Keep status and numbers together below the view of the ridge.
                Group {
                    if workout.offBy != nil, !dim { RouteStatus() }
                    else if let note = workout.sunsetNote, !dim { SunsetNote(text: note, palette: palette) }
                }
                numbers(palette, alert: alert)
            }
            .scenePadding(.horizontal).lineLimit(1).truncationMode(.tail).dynamicTypeSize(...DynamicTypeSize.xxLarge).padding(.leading, insets.leading + 4).padding(.trailing, insets.trailing + 4)
            // Just above the page dots, which sit underneath.
            .padding(.bottom, max(0, insets.bottom - Self.besideDots))
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { footerHeight = $0 }
            .frame(maxHeight: .infinity, alignment: .bottom)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .opacity(workout.phase == .paused ? 0.6 : 1)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibleSummary)
        .overlay(alignment: .topLeading) {
            if !dim && !compassOpen {
                Group {
                    if gliding && mayGlide, let glide, ground != nil {
                        TimelineView(.animation(minimumInterval: 1 / Self.frames)) { time in
                            compass(yaw: glide.pose(at: time.date).yaw)
                        }
                    } else { compass(yaw: ground == nil ? nil : glide?.to.yaw) }
                }
                .padding(.leading, insets.leading + 10).padding(.top, compassTop)
                .transition(.opacity)
            }
        }
        .overlay(alignment: .top) {
            if !dim, let next = nextWaypoint {
                WaypointPill(next: next, palette: palette) { withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.25)) { waypointDismissed = next.key } }
                    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { waypointHeight = $0 }
                    .padding(.top, pillTop).padding(.horizontal, insets.leading + 2)
                    .transition(.move(edge: .top).combined(with: .opacity))
            }
        }
        .animation(reduceMotion ? nil : .easeInOut(duration: 0.3), value: nextWaypoint?.key)
        .task(id: compassOpen) {
            guard compassOpen else { return }
            try? await Task.sleep(for: .seconds(Self.compassStays))
            if !Task.isCancelled { withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.3)) { compassOpen = false } }
        }
    }

    private func compass(yaw: Double?) -> some View {
        CompassPill(yaw: yaw, status: trackStatus, saver: lit && workout.saver, palette: palette) {
            withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.3)) { compassOpen = true }
        }
    }

    /// Where the waypoint pill's top goes: under the clock's line, or under the opened compass tape.
    private var compassTop: Double { max(0, insets.top - 40) }
    private var pillTop: Double { (compassOpen ? insets.top + CompassTape.height : compassTop + 44) + 4 }
    /// Where map labels may start: under the pill when it shows.
    private var belowPill: Double { pillTop + (!dim && nextWaypoint != nil ? waypointHeight + 6 : 4) }

    /// The next named waypoint on the route, from `waypointAhead` before it until `waypointPassed` beyond: the way to
    /// it (relative to the view), its name, how far, and how much higher or lower it is (from the route's terrain).
    /// Nil off route, before joining it, past the last waypoint, or after a tap hid this one.
    private var nextWaypoint: WaypointPill.Next? {
        guard workout.joined, workout.offBy == nil, let here = workout.mapFix?.coordinate else { return nil }
        let at = workout.progress
        guard let wp = waypoints.first(where: { $0.along > at - Self.waypointPassed && $0.along - at <= Self.waypointAhead }) else { return nil }
        let key = "\(wp.name)|\(Int(wp.along))"
        guard waypointDismissed != key else { return nil }
        let terrain = workout.route?.terrain ?? grid
        let rise = terrain.flatMap { t in t.height(wp.coordinate).flatMap { a in t.height(here).map { a - $0 } } }
        let turn = Self.bearing(from: here, to: wp.coordinate).map { $0 - (glide?.to.yaw ?? 0) }
        return .init(key: key, name: wp.name, metres: max(0, wp.along - at), rise: rise, turn: turn)
    }

    /// What the status icon in the compass pill says: the iPhone is streaming the route, the route is kept on the
    /// Watch (the iPhone out of reach is then nothing to worry about), or a free hike with no route.
    private var trackStatus: CompassPill.Status {
        guard workout.route != nil else { return .free }
        return phone.reachable ? .streaming : .onWatch
    }

    private func picture(_ ground: Wireframe.Ground, _ pose: Wireframe.Pose, alert: Color?) -> some View {
        let metric = UnitsChoice.metric, palette = palette
        let tape = compassOpen && !dim ? CompassTape.height + 2 : 0
        // Below: the numbers (you are seated above them).
        let hud = EdgeInsets(top: dim ? 0 : insets.top + tape, leading: insets.leading, bottom: max(insets.bottom + 6, footerHeight + 2), trailing: insets.trailing)
        let next = dim ? nil : nextWaypoint
        let wire = Wireframe(ground: ground, pose: pose, metric: metric, palette: palette, alert: alert, hud: hud, quiet: next?.name, tape: tape > 0, topFade: dim ? 0 : belowPill + 6)
        let glow = palette.glows && !dim ? palette.text.opacity(0.6) : .clear
        return GeometryReader { area in
            let scale = wire.scale(in: area.size)
            Canvas { ctx, size in
                wire.draw(&ctx, size, labelInsets: EdgeInsets(top: dim ? insets.top : belowPill, leading: insets.leading,
                                                               bottom: footerHeight, trailing: insets.trailing))
            }
                .ignoresSafeArea(.all)
                .overlay(alignment: .top) {
                    if !dim && compassOpen {
                        CompassTape(heading: pose.yaw, palette: palette, focalLength: scale.focal * area.size.width).scenePadding(.horizontal).padding(.top, insets.top).shadow(color: glow, radius: 3)
                            .transition(.opacity.combined(with: .scale(scale: 0.4, anchor: .topLeading)))
                            .onTapGesture { withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.3)) { compassOpen = false } }
                            .accessibilityElement(children: .ignore).accessibilityAddTraits(.isButton)
                            .accessibilityLabel("Compass, heading \(Int(pose.yaw.rounded()) % 360) degrees").accessibilityHint("Folds the compass")
                    }
                }
                .overlay(alignment: .topLeading) {
                    if !dim, scale.metresPerPoint.isFinite, scale.metresPerPoint > 0 {
                        ScaleBar(metresPerPoint: scale.metresPerPoint, metric: metric, palette: palette)
                            .padding(.leading, insets.leading + 6).padding(.top, belowPill).opacity(scaled ? 1 : 0).animation(reduceMotion ? nil : .easeOut(duration: 0.4), value: scaled)
                    }
                }
        }
    }

    private var crownControls: some View {
        terrainUpdates
        // The crown zooms while this page shows (the pages themselves are swiped sideways, so it is free).
        .focusable(lit).focused($crowned).focusEffectDisabled()
        .digitalCrownRotation($zoom, from: 0, through: 1, by: 0.05, sensitivity: .low, isContinuous: false, isHapticFeedbackEnabled: true)
        // After a wrist raise the system takes the crown back: claim it again once the screen has settled.
        .task(id: lit) {
            crowned = lit
            guard lit else { return }
            try? await Task.sleep(for: .seconds(Self.refocusAfter))
            if !Task.isCancelled { crowned = true }
        }
        // The crown clicks many times a second: the ground is redone at the first click, then a few times a second,
        // and once more when it stops.
        .onChange(of: zoom) {
            guard lit else { return }
            zoomed = Date(); scaled = true
            if Date().timeIntervalSince(rezoomed) >= Self.rezoomEvery { rezoom() }
        }
        .task(id: lit ? zoom : nil) {
            guard lit, glide?.to.zoom != zoom else { return }
            try? await Task.sleep(for: .seconds(Self.rezoomEvery))
            if !Task.isCancelled, glide?.to.zoom != zoom { rezoom() }
        }
        .task(id: lit ? zoomed : nil) {
            guard lit, scaled else { scaled = false; return }
            try? await Task.sleep(for: .seconds(Self.scaleStays))
            if !Task.isCancelled { scaled = false }
        }
    }

    private var terrainUpdates: some View {
        let terrain = Terrain(grid: grid, metric: UnitsChoice.metric, patch: lit ? Contours.Patch(grid, at: workout.mapFix?.coordinate) : nil)
        return map
        .onAppear { redraw(); workout.useCompass(wantsCompass) }
        .onChange(of: active) { if active { redraw() } }
        .onChange(of: scene) { if scene == .active { redraw() } }
        .onChange(of: workout.route?.points, initial: true) {
            trace = RouteLine(Wireframe.smooth(workout.route?.coordinates ?? [])); indexWaypoints(); glide = nil; gliding = false; place()
        }
        .onChange(of: workout.route?.checkpoints) { indexWaypoints(); place() }
        // Streets use real heights in every look, including wrist-down. A change of units or contour patch can reuse them.
        .task(id: active ? grid : nil) {
            guard active else { return }
            guard let grid, grid.paths?.ways.isEmpty == false else { draped = nil; return }
            guard draped?.grid != grid else { return }
            let build = Task.detached(priority: .userInitiated) { Wireframe.DrapedPaths(grid) }
            let paths = await withTaskCancellationHandler { await build.value } onCancel: { build.cancel() }
            guard !Task.isCancelled, let paths else { return }
            draped = (grid, paths); place()
        }
        // Contours take a moment: off the main thread. Meanwhile the flat grid, or after a change of units only, the
        // lines there were.
        .task(id: lit ? terrain : nil) {
            guard lit else { return }
            guard contoured != terrain || (terrain.grid != nil && contours == nil) else { return }
            if contoured?.grid != terrain.grid { contours = nil; contoured = nil; place() }
            let cached = contoured?.grid == terrain.grid && contoured?.metric == terrain.metric ? contours : nil
            let build = Task.detached(priority: .userInitiated) {
                let wide = cached ?? terrain.grid.map { Contours($0, metric: terrain.metric) }
                let near = terrain.patch.flatMap { patch in terrain.grid.map { Contours($0, metric: terrain.metric, patch: patch) } }
                return (wide, near)
            }
            let built = await withTaskCancellationHandler { await build.value } onCancel: { build.cancel() }
            if Task.isCancelled { return }
            (contours, detailContours) = built; contoured = terrain; place()
        }
        .onChange(of: grid) { if active { place() } }
        .onChange(of: workout.mapFix?.timestamp) {
            if lit || (dim && (glide.map { Date().timeIntervalSince($0.start) >= 60 } ?? true)) { place(gliding: true) }
        }
        .onChange(of: dim) { place() }
        .onChange(of: workout.facing) { face() }
        // A free hiker can turn in place without a new GPS fix. Coalesce compass updates before
        // rebuilding visibility. Leave the camera alone on a planned route while standing still.
        .task(id: wantsCompass && !workout.saver && workout.line == nil ? workout.facing : nil) {
            guard wantsCompass, !workout.saver, workout.line == nil, let facing = workout.facing else { return }
            while let yaw = glide?.to.yaw, abs(Wireframe.east(facing, of: yaw)) > 3 {
                let delay = max(0, Glide.time - Date().timeIntervalSince(lastTurn))
                try? await Task.sleep(for: .seconds(delay))
                guard !Task.isCancelled else { return }
                lastTurn = Date(); place(gliding: true, compassTurn: true)
            }
        }
        .onChange(of: wantsCompass, initial: true) { workout.useCompass(wantsCompass) }
        .onChange(of: mayGlide) { if !mayGlide { gliding = false } }
        .onReceive(NotificationCenter.default.publisher(for: .NSProcessInfoPowerStateDidChange).receive(on: RunLoop.main)) { _ in workout.judgeSaver() }
        // Battery saver stops the compass and gliding. The resting picture retains terrain.
        .onChange(of: workout.saver) { place(); workout.useCompass(wantsCompass) }
        .onDisappear { workout.useCompass(false); gliding = false; scaled = false }
        .task(id: mayGlide && gliding ? glide?.start : nil) {
            guard mayGlide, gliding else { return }
            try? await Task.sleep(for: .seconds(Glide.time))
            if !Task.isCancelled { gliding = false }
        }
    }

    private var accessibleSummary: String {
        var parts: [String] = []
        if workout.mapFix == nil { parts.append("Waiting for GPS") }
        if workout.line == nil { parts.append("Free hike, \(Units.spoken(workout.covered, distance: true)) walked") }
        if let line = workout.line { parts.append("\(Units.spoken(max(0, line.length - workout.progress), distance: true)) remaining") }
        if !dim {
            if let fix = workout.here, let metres = elevation(fix) { parts.append("Elevation \(Units.spoken(metres))") }
            parts.append("Gained \(Units.spoken(workout.climb))")
        }
        if let off = workout.offBy { parts.append("Off route by \(Units.spoken(off))") }
        else if workout.route != nil { parts.append(workout.joined ? "On route" : "Heading to route") }
        return parts.isEmpty ? "Hike" : parts.joined(separator: ", ")
    }

    /// The numbers at the screen's bottom corners, on the map itself (no card), so the terrain has the middle: what is
    /// left to walk (or walked, on a free hike) large at the left over "TO GO", in the alert colour off route; your
    /// height and the climb still ahead (on a free hike, the climb so far) at the right, in tabular figures. A halo in
    /// the ground's colour keeps them readable over the lines. Wrist down: just the distance, dim.
    @ViewBuilder private func numbers(_ palette: Wireframe.Palette, alert: Color?) -> some View {
        let left = Units.long(workout.line.map { max(0, $0.length - workout.progress) } ?? workout.covered).split(separator: " ").map(String.init)
        let distance = left.count == 2
            ? Text("\(Text(left[0]).font(.system(size: dim ? figure * 0.75 : figure, weight: .semibold)))\(Text(" " + left[1]).font(.system(size: unit)))")
            : Text(left.joined(separator: " ")).font(.system(size: figure, weight: .semibold))
        if dim {
            distance.monospacedDigit().foregroundStyle(palette.ink.opacity(0.6)).frame(maxWidth: .infinity, alignment: .leading)
        } else {
            let height = workout.here.flatMap(elevation).map(Units.height)
            let climb = climbAhead ?? workout.climb
            HStack(alignment: .lastTextBaseline, spacing: 6) {
                VStack(alignment: .leading, spacing: -2) {
                    distance.minimumScaleFactor(0.7).foregroundStyle(alert ?? palette.ink)
                    Text(workout.line == nil ? "WALKED" : "TO GO").font(.system(size: label, weight: .medium)).foregroundStyle(alert ?? palette.muted)
                }
                Spacer(minLength: 0)
                VStack(alignment: .trailing, spacing: 0) {
                    if let height { Text(height) }
                    Text("\(Text(Image(systemName: "arrow.up.right")).font(.system(size: label, weight: .semibold)).foregroundColor(palette.muted)) +\(Units.height(climb))")
                }
                .font(.system(size: detail, weight: .medium)).foregroundStyle(palette.ink)
            }
            .monospacedDigit()
            .modifier(Halo(color: palette.ground))
        }
    }

    /// The climb still ahead on the route, from its height profile (nil on a free hike or without terrain).
    private var climbAhead: Double? { profile?.climb(from: workout.progress) }

    /// Works out the ground for where the picture is going. After a new fix or a turn of the crown (`gliding`) that
    /// is where they put it, and the picture glides there, unless nothing moved, the wrist is down or it is a jump
    /// (the first fix, back from a pause). Otherwise (contours arrived, wrist turned) only the ground is redone: a
    /// glide under way carries on, except with the wrist down, where the picture rests at its end. The camera swings
    /// toward its new direction with each fix (`swinging`), not with the crown.
    private func place(gliding glides: Bool = false, swinging: Bool = true, compassTurn: Bool = false) {
        guard active, lit || dim, var to = target() else { return }
        var from: Wireframe.Pose?
        if let glide, !glides {
            if !mayGlide { self.glide = Glide(from: glide.to, to: glide.to); gliding = false }
            to = glide.to; from = gliding ? glide.from : nil
            if ground?.terrain != grid {
                to.droneAltitude = Wireframe.droneAltitude(to, over: grid, previous: nil)
                self.glide = Glide(from: to, to: to); from = nil; gliding = false
            }
        } else {
            if let last = glide?.to {
                let angle = abs(Wireframe.east(to.yaw, of: last.yaw))
                let share = compassTurn ? min(1, 30 / max(1, angle)) : Self.swing
                to.yaw = swinging ? Wireframe.turn(last.yaw, toward: to.yaw, by: share) : last.yaw
            }
            from = !mayGlide ? nil : (glide?.pose(at: .now)).flatMap { was in
                let moved = was.distance(to: to)
                let turned = max(abs(Wireframe.east(to.yaw, of: was.yaw)), abs(Wireframe.east(to.heading ?? 0, of: was.heading ?? to.heading ?? 0)), abs(to.zoom - was.zoom) * 100)
                return moved < Self.jump && (moved > Self.least || turned > Self.least) ? was : nil
            }
            if workout.striding, workout.joined, workout.offBy == nil { from?.heading = to.heading }
            let old = glide?.to
            let nearby = old.map { $0.distance(to: to) < Self.jump } ?? false
            to.droneAltitude = Wireframe.droneAltitude(to, over: grid, previous: nearby && ground?.terrain == grid ? old?.droneAltitude : nil)
            glide = Glide(from: from ?? to, to: to); gliding = from != nil
        }
        let showContours = contoured?.grid == grid
        ground = Wireframe.Ground(grid: grid, contours: showContours ? contours : nil, detail: showContours ? detailContours : nil,
                                  paths: draped?.grid == grid ? draped?.paths : nil, trace: trace, breadcrumb: workout.breadcrumb, pose: to, from: from,
                                  walked: workout.line.map { min(1, workout.progress / $0.length) } ?? 0, outAndBack: workout.route?.outAndBack == true,
                                  waypoints: waypoints, progress: workout.progress, altitude: workout.here.flatMap(elevation), dim: dim)
    }

    private func redraw() {
        guard active else { return }
        glide = nil; gliding = false; place()
    }

    private func rezoom() { rezoomed = Date(); place(gliding: true, swinging: false) }

    /// Turns your headlight to the way you face now (the compass moves between fixes); the ground stays as it is.
    private func face() {
        guard wantsCompass, !workout.saver, let glide, let facing = target()?.heading, glide.to.heading != facing else { return }
        var to = glide.to; to.heading = facing
        self.glide = Glide(from: mayGlide ? glide.pose(at: .now) : to, to: to); gliding = mayGlide
    }

    private func indexWaypoints() {
        waypoints = Wireframe.Waypoint.ordered(workout.route?.checkpoints ?? [], on: workout.line, outAndBack: workout.route?.outAndBack == true)
    }

    private func target() -> Wireframe.Pose? {
        guard let here = workout.mapFix?.coordinate else { return nil }
        let onRoute = workout.offBy == nil
        var snapped = here, pathHeading: Double?
        if onRoute, workout.joined, let trace, let line = workout.line {
            // The map rounds corners. Snap the dot and measure its direction on the same drawn line.
            let expected = workout.progress / line.length * trace.length
            let projection = trace.nearest(here, from: max(0, expected - Self.snapWithin), through: min(trace.length, expected + Self.jump))
            if projection.distance <= Self.snapWithin {
                snapped = trace.point(at: projection.along)
                if workout.striding {
                    let at = min(projection.along, max(0, trace.length - 0.25))
                    pathHeading = Self.bearing(from: trace.point(at: at), to: trace.point(at: at + 0.25))
                }
            }
        }
        let nearest = workout.joined && workout.progress > 0 ? nil : workout.line?.nearest(here)
        let along = workout.progress > 0 ? workout.progress : nearest?.along ?? 0
        var aim = onRoute ? workout.line?.point(at: along + Wireframe.lookAhead) : nil
        if !workout.joined, let nearest, nearest.distance > Self.snapWithin { aim = workout.line?.point(at: nearest.along) }
        // Within a look-ahead of the route's end the aim point closes in on you and its bearing swings: use the
        // route's last stretch instead, so the view stays steady on arrival (a summit) and after you stop there.
        var routeBearing = aim.flatMap { Self.bearing(from: snapped, to: $0) }
        if onRoute, workout.joined, let line = workout.line, line.length > 1, along + Wireframe.lookAhead >= line.length {
            routeBearing = Self.bearing(from: line.point(at: max(0, line.length - Wireframe.lookAhead)), to: line.point(at: line.length)) ?? routeBearing
        }
        let course = workout.striding ? workout.heading : nil
        let yaw = course ?? routeBearing ?? workout.facing ?? glide?.to.yaw ?? 0
        // Walking on the route, your beam follows the path where you are (the way you walk it), never GPS course
        // noise or the compass, so it does not point sideways. Standing still, it shows where you look.
        return Wireframe.Pose(here: snapped, yaw: yaw, heading: pathHeading ?? workout.facing ?? routeBearing,
                              zoom: zoom.isFinite ? min(1, max(0, zoom)) : 0, aim: aim)
    }

    private func elevation(_ fix: CLLocation) -> Double? {
        fix.verticalAccuracy >= 0 && (-12_000...100_000).contains(fix.altitude) ? fix.altitude : grid?.height(fix.coordinate)
    }
    /// The compass bearing from one place to another; nil when they are the same place.
    static func bearing(from a: CLLocationCoordinate2D, to b: CLLocationCoordinate2D) -> Double? {
        let dx = Wireframe.east(b.longitude, of: a.longitude) * cos(a.latitude * .pi / 180), dy = b.latitude - a.latitude
        guard dx != 0 || dy != 0 else { return nil }
        return (atan2(dx, dy) * 180 / .pi + 360).truncatingRemainder(dividingBy: 360)
    }
}

/// A tight outline in the ground's colour round text drawn on the map, so lines passing under it never cut the digits:
/// hard shadows a point and a half out on every side (a shadow always takes its own colour, whatever the text's).
struct Halo: ViewModifier {
    let color: Color
    func body(content: Content) -> some View {
        content
            .shadow(color: color, radius: 0, x: 1.5, y: 0).shadow(color: color, radius: 0, x: -1.5, y: 0)
            .shadow(color: color, radius: 0, x: 0, y: 1.5).shadow(color: color, radius: 0, x: 0, y: -1.5)
    }
}

/// The compass folded into a pill by the clock: the way you are heading ("N 355°") and the track's status. A tap opens
/// the full tape across the top.
struct CompassPill: View {
    enum Status { case streaming, onWatch, free }
    let yaw: Double?, status: Status
    /// Saving battery (no compass or gliding): a small sign of it beside the heading.
    var saver = false
    let palette: Wireframe.Palette
    let open: () -> Void
    var body: some View {
        Button(action: open) {
            HStack(spacing: 4) {
                if let yaw { Text("\(Self.cardinal(yaw)) \(Int(yaw.rounded()) % 360)°").monospacedDigit() }
                icon
                if saver { Image(systemName: "battery.25").font(.system(size: 13)).foregroundStyle(palette.amber) }
            }
            .font(.system(size: 16, weight: .semibold)).foregroundStyle(palette.ink)
            .modifier(Halo(color: palette.ground))
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel((yaw.map { "Heading \(Int($0.rounded()) % 360) degrees, \(spoken)" } ?? spoken) + (saver ? ", saving battery" : ""))
        .accessibilityHint("Shows the compass")
    }
    @ViewBuilder private var icon: some View {
        switch status {
        case .streaming: Image(systemName: "dot.radiowaves.left.and.right").foregroundStyle(palette.route).symbolEffect(.pulse)
        case .onWatch: Image(systemName: "checkmark.circle.fill").foregroundStyle(palette.route)
        case .free: Circle().fill(palette.amber).frame(width: 7, height: 7)
        }
    }
    private var spoken: String {
        switch status { case .streaming: "route from iPhone"; case .onWatch: "route saved on Watch"; case .free: "free hike, no route" }
    }
    static func cardinal(_ degrees: Double) -> String {
        ["N", "NE", "E", "SE", "S", "SW", "W", "NW"][Int(((degrees.truncatingRemainder(dividingBy: 360) + 360).truncatingRemainder(dividingBy: 360) + 22.5) / 45) % 8]
    }
}

/// The next waypoint, near, in one line: an arrow the way to it (relative to the view), its name, "· 0.4 mi", and the
/// climb to it in amber.
/// A tap hides it until the next waypoint.
struct WaypointPill: View {
    struct Next: Equatable { var key: String, name: String, metres: Double, rise: Double?, turn: Double? }
    private static let charcoal = Color(red: 0x12 / 255, green: 0x15 / 255, blue: 0x18 / 255)
    private static let green = Color(red: 0x34 / 255, green: 0xD3 / 255, blue: 0x99 / 255), gold = Color(red: 0xFB / 255, green: 0xBF / 255, blue: 0x24 / 255)
    var type = WorkoutType()
    private var name: some View {
        HStack(spacing: 3) {
            if let turn = next.turn {
                Image(systemName: "arrow.up").font(type.label).rotationEffect(.degrees(turn)).foregroundStyle(palette.route)
            }
            Text(Self.short(next.name)).lineLimit(1).truncationMode(.tail)
        }
    }
    private var distances: some View {
        HStack(spacing: 4) {
            Text(Units.long(next.metres))
            if let rise = next.rise {
                // Signed by the value shown, so a rise that rounds to 0 reads "+0", never "−0".
                let up = (UnitsChoice.metric ? rise : rise / 0.3048).rounded() >= 0
                Text((up ? "+" : "−") + Units.height(abs(rise))).foregroundStyle(up ? (palette.glows ? Self.gold : palette.amber) : palette.muted)
            }
        }.fixedSize()
    }
    private var line: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 4) { name; distances }.fixedSize()
            VStack(spacing: 1) { name; distances }
        }
        .font(type.value(.medium, design: .default))
    }
    /// Common words in trail names shortened, as on signs, so the pill stays one line.
    static func short(_ name: String) -> String {
        [("Junction", "Jct"), ("Mountain", "Mtn"), ("Trailhead", "TH"), ("Campground", "Camp"), ("Creek", "Ck")]
            .reduce(name) { $0.replacingOccurrences(of: $1.0, with: $1.1) }
    }
    let next: Next, palette: Wireframe.Palette
    let dismiss: () -> Void
    var body: some View {
        Button(action: dismiss) {
            line.lineLimit(1)
            .foregroundStyle(palette.ink)
            .padding(.horizontal, 10).padding(.vertical, 3).frame(maxWidth: .infinity, minHeight: 34)
            // Deep glass (the trail does not show through the type), tinted green to gold, with a 1 pt border fading the
            // same way.
            .background {
                Capsule().fill(.ultraThinMaterial)
                Capsule().fill(palette.glows ? Self.charcoal.opacity(0.84) : Color.white.opacity(0.88))
                Capsule().fill(LinearGradient(colors: [Self.green.opacity(0.14), Self.gold.opacity(0.14)], startPoint: .leading, endPoint: .trailing))
                Capsule().strokeBorder(LinearGradient(colors: [Self.green, Self.gold], startPoint: .leading, endPoint: .trailing), lineWidth: 1)
            }
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(next.name), \(Units.spoken(next.metres, distance: true)) ahead\(next.rise.map { ", \(Units.spoken(abs($0))) \($0 >= 0 ? "up" : "down")" } ?? "")")
        .accessibilityHint("Hides it")
    }
}
