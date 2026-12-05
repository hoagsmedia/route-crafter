import SwiftUI
import CoreLocation

/// The look the workout's pages share with the terrain view: by the sun where you are (or as chosen on the controls
/// page); wrist down always the dark one.
struct Look: DynamicProperty {
    @EnvironmentObject private var workout: WorkoutManager
    @Environment(\.isLuminanceReduced) var dim
    @AppStorage(Wireframe.Palette.key) private var theme = "auto"
    var palette: Wireframe.Palette { dim ? .dimmed : .chosen(theme, at: workout.mapFix?.coordinate) }
}

private func mono(_ size: Double, _ weight: Font.Weight = .semibold) -> Font { .system(size: size, weight: weight, design: .monospaced) }
private func clock(_ seconds: TimeInterval, seconds showSeconds: Bool = true) -> String {
    Duration.seconds(max(0, seconds)).formatted(.time(pattern: showSeconds ? .hourMinuteSecond : .hourMinute))
}
/// "1 h 20 min left · arrive 3:40 PM" at your moving pace.
private func arrival(_ left: TimeInterval) -> String {
    let minutes = Int(left / 60), time = minutes >= 60 ? "\(minutes / 60) h \(minutes % 60) min" : "\(minutes) min"
    return "\(time) left · arrive \(Date().addingTimeInterval(left).formatted(date: .omitted, time: .shortened))"
}

/// A warning in the pages' own type: the sunset note.
struct SunsetNote: View {
    let text: String, palette: Wireframe.Palette
    var body: some View {
        Label(text, systemImage: "sunset.fill").lineLimit(nil).font(.system(size: 11, weight: .semibold)).foregroundStyle(.black).multilineTextAlignment(.leading)
            .padding(.horizontal, 7).padding(.vertical, 3).background(palette.amber, in: RoundedRectangle(cornerRadius: 7))
            .fixedSize(horizontal: false, vertical: true)
    }
}

/// The route's height profile: what is behind you dim, what is ahead bright, you on it; with what you have climbed,
/// what is left to climb and how long that will take. All from the terrain grid that came with the route.
struct ProfileView: View {
    let active: Bool
    @EnvironmentObject private var workout: WorkoutManager
    @AppStorage(UnitsChoice.key) private var units: String?
    private var look = Look()
    @State private var profile: RouteProfile?
    init(active: Bool) { self.active = active }

    var body: some View {
        let palette = look.palette
        VStack(alignment: .leading, spacing: 3) {
            if let profile, let line = workout.line {
                let ahead = profile.climb(from: workout.progress)
                Text("\(Units.height(profile.high)) high point").font(mono(11)).foregroundStyle(palette.muted)
                Canvas { ctx, size in draw(profile, share: workout.progress / line.length, palette, &ctx, size) }.frame(maxHeight: .infinity)
                    .accessibilityLabel("Height profile. \(Units.spoken(workout.climb)) climbed, about \(Units.spoken(ahead)) to climb, \(Units.spoken(max(0, line.length - workout.progress), distance: true)) to go")
                let climbed = Label("+\(Units.height(workout.climb))", systemImage: "checkmark").foregroundStyle(palette.muted)
                    .accessibilityLabel("Climbed \(Units.spoken(workout.climb))")
                let remaining = Label("≈ +\(Units.height(ahead))", systemImage: "arrow.up.right")
                    .accessibilityLabel("About \(Units.spoken(ahead)) to climb")
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 5) { climbed; remaining }.fixedSize()
                    VStack(alignment: .leading, spacing: 1) { climbed; remaining }
                }.font(mono(12)).foregroundStyle(palette.ink)
                EffortStrip(grade: profile.grade(from: workout.progress), bpm: workout.heartRate, max: workout.maxHeartRate, palette: palette)
                if !look.dim {
                    Text(workout.timeLeft.map(arrival) ?? "\(Units.long(max(0, line.length - workout.progress))) left").font(mono(11)).foregroundStyle(palette.ink)
                    if let note = workout.sunsetNote { SunsetNote(text: note, palette: palette) }
                }
            } else {
                Text("Elevation profile unavailable").font(.caption2).foregroundStyle(palette.muted)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .lineLimit(1).minimumScaleFactor(0.75).scenePadding(.horizontal)
        .task(id: active ? workout.route : nil) {
            guard active else { return }
            if let sent = workout.route?.profile { profile = sent; return }
            guard let line = workout.line, let grid = workout.route?.terrain else { profile = nil; return }
            profile = RouteProfile(line, on: grid)
        }
    }

    /// The profile filled under its line, the part walked dim and dashed, the part ahead bright, a dot where you are.
    private func draw(_ profile: RouteProfile, share: Double, _ palette: Wireframe.Palette, _ ctx: inout GraphicsContext, _ size: CGSize) {
        let low = profile.low, span = max(30, profile.high - low), last = Double(profile.heights.count - 1)
        let point = { (i: Double, h: Double) in CGPoint(x: 3 + (size.width - 6) * i / last, y: size.height - 3 - (size.height - 12) * (h - low) / span) }
        let points = profile.heights.enumerated().map { point(Double($0.offset), $0.element) }
        let at = min(last, max(0, share * last)), cut = Int(at), here = point(at, profile.heights[cut] + (profile.heights[min(cut + 1, Int(last))] - profile.heights[cut]) * (at - Double(cut)))
        var fill = Path(); fill.addLines([CGPoint(x: points[0].x, y: size.height)] + points + [CGPoint(x: points[points.count - 1].x, y: size.height)]); fill.closeSubpath()
        ctx.fill(fill, with: .color(palette.contour.opacity(0.16)))
        var behind = Path(), ahead = Path()
        behind.addLines(Array(points[...cut]) + [here]); ahead.addLines([here] + Array(points[(cut + 1)...]))
        ctx.stroke(behind, with: .color(palette.past ?? palette.route.opacity(0.5)), style: StrokeStyle(lineWidth: 1.5, lineCap: .round, dash: [3, 3]))
        ctx.stroke(ahead, with: .color(palette.route), style: StrokeStyle(lineWidth: 2.2, lineCap: .round, lineJoin: .round))
        var drop = Path(); drop.move(to: here); drop.addLine(to: CGPoint(x: here.x, y: size.height))
        ctx.stroke(drop, with: .color(palette.dot.opacity(0.5)), lineWidth: 1)
        ctx.fill(Path(ellipseIn: CGRect(x: here.x - 5.5, y: here.y - 5.5, width: 11, height: 11)), with: .color(palette.rim))
        ctx.fill(Path(ellipseIn: CGRect(x: here.x - 4, y: here.y - 4, width: 8, height: 8)), with: .color(palette.dot))
    }
}

/// The next stretch's grade and, with a heart rate and an age in Health, which of five zones the heart is in.
struct EffortStrip: View {
    let grade: Double?, bpm: Double, max: Double?, palette: Wireframe.Palette
    /// Zone floors as shares of the maximum heart rate (Z1 below 60%).
    static let floors = [0.6, 0.7, 0.8, 0.9]
    var body: some View {
        let zone = max.flatMap { m in bpm > 0 ? Self.floors.filter { bpm >= $0 * m }.count : nil }
        if grade != nil || zone != nil {
            HStack(spacing: 6) {
                if let grade {
                    let percent = Int((grade * 100).rounded())
                    Label("\(percent > 0 ? "+" : "")\(percent)%", systemImage: "angle")
                        .font(mono(12)).foregroundStyle(palette.ink).fixedSize()
                        .accessibilityLabel("Next stretch \(abs(percent)) percent \(percent >= 0 ? "up" : "down")")
                }
                if let zone {
                    HStack(spacing: 2) {
                        ForEach(0..<5, id: \.self) { i in
                            Capsule().fill(i == zone ? Self.color(i, palette) : palette.muted.opacity(0.3)).frame(height: i == zone ? 6 : 3)
                        }
                    }.accessibilityHidden(true)
                    Text("Z\(zone + 1)").font(mono(11, .bold)).foregroundStyle(Self.color(zone, palette)).fixedSize()
                        .accessibilityLabel("Heart rate zone \(zone + 1) of 5")
                }
            }
            .accessibilityElement(children: .combine)
        }
    }
    static func color(_ zone: Int, _ palette: Wireframe.Palette) -> Color {
        [Color.blue, .teal, .green, palette.amber, palette.red][zone]
    }
}

/// The hike's numbers, laid out like Fitness's workout summary but for reading mid-stride: time, heart rate and distance
/// large at the top; then elapsed time, paces, energy, climb and average heart rate; then a lap for every kilometre or
/// mile. Wrist down, only the top block, ticking each minute.
struct HealthView: View {
    let active: Bool
    let insets: EdgeInsets
    @EnvironmentObject private var workout: WorkoutManager
    @Environment(\.scenePhase) private var scene
    @AppStorage(UnitsChoice.key) private var units: String?
    private var look = Look()

    init(active: Bool, insets: EdgeInsets) {
        self.active = active
        self.insets = insets
    }

    var body: some View {
        let palette = look.palette
        if look.dim {
            // The wrist can lower while Health is scrolled to the last split.
            // Give Always On its own pinned summary and minute cadence.
            TimelineView(.periodic(from: .now, by: 60)) { page(at: $0.date, palette) }
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                .padding(insets)
        } else {
            scrolling(palette)
        }
    }

    private func scrolling(_ palette: Wireframe.Palette) -> some View {
        ScrollView(.vertical) {
            // The clock runs each second on a lit screen and each minute with the wrist down (all Always On allows).
            if active && scene != .background && workout.phase == .running {
                TimelineView(.periodic(from: .now, by: 1)) { page(at: $0.date, palette) }
            } else { page(at: .now, palette) }
        }
        .scrollDisabled(!active)
        .contentMargins(.all, insets, for: .scrollContent)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        // Keep moving rows clear of the clock and page dots throughout a scroll.
        .mask { Rectangle().padding(.top, insets.top).padding(.bottom, insets.bottom) }
        .opacity(workout.phase == .paused ? 0.5 : 1)
    }

    private func page(at date: Date, _ palette: Wireframe.Palette) -> some View {
        let time = workout.elapsed(at: date), unit = UnitsChoice.metric ? 1000.0 : 1609.344, per = UnitsChoice.metric ? "/km" : "/mi"
        // A figure with no value yet (no heart rate, too short for a pace) is left out, not shown as a dash.
        let pace = { (seconds: Double, metres: Double) -> String? in metres >= 50 && seconds > 0 ? "\(Int(seconds / metres * unit) / 60)'\(String(format: "%02d", Int(seconds / metres * unit) % 60))\"\(per)" : nil }
        let beats = { (bpm: Double) -> String? in bpm > 0 ? "\(Int(bpm)) bpm" : nil }
        return VStack(alignment: .leading, spacing: 5) {
            // The status pill is white on clear: on the pale daylight ground it gets a dark backing.
            if !look.dim, workout.route != nil { RouteStatus().background(Color.black.opacity(palette.glows ? 0 : 0.8), in: Capsule()) }
            Text(clock(time, seconds: !look.dim)).font(.system(size: 30, weight: .bold, design: .rounded).monospacedDigit()).foregroundStyle(palette.ink)
                .accessibilityLabel("Workout time \(clock(time, seconds: false))")
            let distance = Text(Units.long(workout.covered)).foregroundStyle(palette.ink)
                .accessibilityLabel("Distance walked, \(Units.spoken(workout.covered, distance: true))")
            if let bpm = beats(workout.heartRate) {
                let heart = Label(bpm, systemImage: "heart.fill").foregroundStyle(palette.red)
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 4) { heart; Spacer(minLength: 4); distance }
                        .fixedSize(horizontal: true, vertical: false)
                    VStack(alignment: .leading, spacing: 2) { heart; distance }
                }.font(mono(15, .bold))
            } else { distance.font(mono(15, .bold)) }
            if !look.dim {
                if let left = workout.timeLeft { Text(arrival(left)).font(mono(11)).foregroundStyle(palette.muted) }
                if let note = workout.sunsetNote { SunsetNote(text: note, palette: palette) }
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 72), spacing: 4, alignment: .leading)], alignment: .leading, spacing: 5) {
                    // Elapsed (pauses included) in the same h:mm:ss as the workout time above it.
                    if let started = workout.started { figure("Elapsed", clock(date.timeIntervalSince(started)), palette) }
                    if let avg = pace(time, workout.covered) { figure("Avg pace", avg, palette) }
                    if let moving = pace(workout.moving.seconds, workout.moving.metres) { figure("Moving pace", moving, palette) }
                    figure("Climb", "+\(Units.height(workout.climb))", palette)
                    if let rate = workout.verticalRate { figure("Vertical rate", Units.height(rate * 3600) + "/h", palette) }
                    figure("Active", "\(Int(workout.energy)) kcal", palette)
                    // Total energy needs Health's resting figure: left out until there is one.
                    if workout.restingEnergy > 0 { figure("Total", "\(Int(workout.energy + workout.restingEnergy)) kcal", palette) }
                    if let avg = beats(workout.averageHeartRate) { figure("Avg heart", avg, palette) }
                }
                if !workout.laps.isEmpty {
                    Text("Splits").font(mono(10)).foregroundStyle(palette.muted).padding(.top, 2)
                    ForEach(Array(workout.laps.enumerated()), id: \.offset) { i, lap in
                        let index = Text("\(i + 1)").foregroundStyle(palette.muted)
                        let time = Text(clock(lap.seconds)), speed = Text(pace(lap.seconds, lap.metres) ?? "")
                        let pulse = Text(lap.heartRate > 0 ? "\(Int(lap.heartRate))" : "").foregroundStyle(palette.red)
                        ViewThatFits(in: .horizontal) {
                            HStack(spacing: 5) { index; time; speed; pulse }.fixedSize()
                            VStack(alignment: .leading, spacing: 1) {
                                HStack { index; time }
                                HStack { speed; pulse }
                            }
                        }.font(mono(11)).foregroundStyle(palette.ink)
                    }
                }
            }
        }
        .lineLimit(1).minimumScaleFactor(0.75).scenePadding(.horizontal).frame(maxWidth: .infinity, alignment: .leading)
    }

    private func figure(_ name: String, _ value: String, _ palette: Wireframe.Palette) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(name.uppercased()).font(mono(8)).foregroundStyle(palette.muted)
            Text(value).font(mono(13, .bold)).foregroundStyle(palette.ink)
        }.accessibilityElement(children: .combine)
    }
}
