import SwiftUI
import CoreLocation

/// A terrain-following drone behind the hiker. The crown climbs through high chase to a heading-up map.
/// Ground builds visibility and the distant ridge once per fix. Each glide frame checks the short camera
/// boom against the height grid and projects the cached terrain.
struct Wireframe {
    /// Every colour of the view, in two looks: night (green lines glowing on black, like a vector display) and day
    /// (dark lines and a punchy green trail on pale sage, with dark type on a white card: readable in harsh sun).
    struct Palette: Equatable {
        /// The background, the contour lines, and the type and heading tape drawn over them.
        var ground: Color, contour: Color, street: Color, text: Color
        /// The trail ahead; when you have strayed from it, and strayed far; what you have walked (nil: the trail's
        /// colour, dimmed); and the arrowheads along the trail ahead (nil: none, they only clutter a thin glowing line).
        var route: Color, amber: Color, red: Color, past: Color?, arrows: Color?
        /// The trail's width, and a dark edge that sets it off a pale ground (nil: a soft glow of its own colour).
        var routeWidth: Double, edge: Color?
        /// You: the dot (and its beam) and its dark edge.
        var dot: Color, rim: Color
        /// The numbers: their card, the figures and the small labels.
        var card: Color, ink: Color, muted: Color
        /// Lines and type glow (night only).
        var glows: Bool
        /// The sky above the skyline, filled from `sky` at the horizon to `skyTop` at the top (nil: none); the ground
        /// shaded from its own colour at the horizon to `terrainNear` at the bottom (nil: flat); the route's glow
        /// (nil: its own colour).
        var sky: Color? = nil, skyTop: Color? = nil, terrainNear: Color? = nil, glow: Color? = nil
        /// The contour heights' colour (nil: `text`).
        var contourInk: Color? = nil

        private static let green = Color(red: 0.36, green: 1.0, blue: 0.48), charcoal = Color(red: 0.08, green: 0.1, blue: 0.08)
        private static func rgb(_ hex: UInt32) -> Color {
            Color(red: Double(hex >> 16 & 0xFF) / 255, green: Double(hex >> 8 & 0xFF) / 255, blue: Double(hex & 0xFF) / 255)
        }
        /// Night: a charcoal ground shaded toward you, fine sage-green contours, a slate twilight sky over the ridge,
        /// the route a luminous green with a soft glow, what you walked a muted dashed green, you a light-mint dot and beam.
        static let night = Palette(ground: rgb(0x14181A), contour: rgb(0x4F8A5C), street: rgb(0x9ABAC4), text: rgb(0x6BBF7B), route: rgb(0x4ADE80), amber: rgb(0xFACC15), red: rgb(0xEF4444),
                                   past: rgb(0x2E7D46), arrows: nil, routeWidth: 3, edge: nil, dot: rgb(0xA7F3D0), rim: .black.opacity(0.7),
                                   card: rgb(0x0B0D0F).opacity(0.72), ink: rgb(0xF8FAFC), muted: rgb(0x6BBF7B), glows: true,
                                   sky: rgb(0x151B22), skyTop: rgb(0x0B0D0F), terrainNear: rgb(0x1E2426), glow: rgb(0x22C55E),
                                   contourInk: rgb(0x6E8577).opacity(0.68))
        /// Wrist down: the night look on black, with no sky or shading (few lit pixels).
        static let dimmed = { var p = night; p.ground = .black; p.sky = nil; p.terrainNear = nil; return p }()
        static let day = Palette(ground: Color(red: 0.9, green: 0.93, blue: 0.87), contour: Color(red: 0.3, green: 0.4, blue: 0.33), street: rgb(0x475E6B), text: charcoal,
                                 route: Color(red: 0.0, green: 0.55, blue: 0.2), amber: Color(red: 1.0, green: 0.55, blue: 0.0), red: Color(red: 0.92, green: 0.1, blue: 0.12),
                                 past: charcoal.opacity(0.75), arrows: nil, routeWidth: 2.2, edge: nil,
                                 dot: Color(red: 0.0, green: 0.5, blue: 0.18), rim: .white, card: .white.opacity(0.94), ink: charcoal, muted: Color(red: 0.32, green: 0.38, blue: 0.32), glows: false)

        /// The saved choice of look (UserDefaults key and values): by the sun, or always one.
        static let key = "wireframeTheme", choices = ["auto", "day", "night"]
        static func chosen(_ choice: String?, at place: CLLocationCoordinate2D?, on date: Date = Date()) -> Palette {
            switch choice {
            case "day": return day
            case "night": return night
            // By the sun where you are; with no idea where that is, by the clock.
            default: return place.map { sunUp(at: $0, on: date) } ?? (6..<18).contains(Calendar.current.component(.hour, from: date)) ? day : night
            }
        }
        /// When the sun next sets at a place, if it is up now and sets within the day: looked for ten minutes at a time
        /// (so a polar day, with no sunset, costs little), then to the minute.
        static func sunset(at place: CLLocationCoordinate2D, after date: Date = Date()) -> Date? {
            guard sunUp(at: place, on: date) else { return nil }
            guard let rough = stride(from: 600.0, through: 24 * 3600, by: 600).first(where: { !sunUp(at: place, on: date.addingTimeInterval($0)) }) else { return nil }
            return stride(from: rough - 540, through: rough, by: 60).lazy.map { date.addingTimeInterval($0) }.first { !sunUp(at: place, on: $0) }
        }
        /// Whether the sun is above the horizon at a place (its height worked out from the date and time: no network).
        static func sunUp(at place: CLLocationCoordinate2D, on date: Date = Date()) -> Bool {
            sunElevation(at: place, on: date) > -0.833
        }

        /// Geometric altitude in degrees, using the US Naval Observatory's approximate solar coordinates.
        static func sunElevation(at place: CLLocationCoordinate2D, on date: Date) -> Double {
            let days = date.timeIntervalSince1970 / 86_400 - 10_957.5 // days since J2000 noon UTC
            let rad = Double.pi / 180, anomaly = (357.529 + 0.98560028 * days) * rad
            let mean = 280.459 + 0.98564736 * days
            let longitude = (mean + 1.915 * sin(anomaly) + 0.020 * sin(2 * anomaly)) * rad
            let tilt = (23.439 - 0.00000036 * days) * rad
            let declination = asin(sin(tilt) * sin(longitude))
            let ascension = atan2(cos(tilt) * sin(longitude), cos(longitude))
            let hourAngle = (360 * days + mean + place.longitude) * rad - ascension
            let latitude = place.latitude * rad
            let sine = sin(latitude) * sin(declination) + cos(latitude) * cos(declination) * cos(hourAngle)
            return asin(max(-1, min(1, sine))) / rad
        }
    }
    /// The chase camera: this far behind you and this high above the ground, looking down over you to the horizon.
    static let droneBack = 65.0, droneHeight = 25.0, lookAhead = 220.0, highChase = 0.45
    private static let back = 250.0, clear = 180.0, ahead = 120.0, overhead = 1200.0
    private static func ease(_ t: Double) -> Double {
        let x = min(1, max(0, t))
        return x * x * (3 - 2 * x)
    }
    /// Nothing nearer than `near` or further than `reach` is drawn (`dimReach` with the wrist down).
    static let near = 5.0, reach = 5000.0, dimReach = reach / 3
    /// Focal length as a share of the view's width, and how far down the view you sit.
    static let zoom = 1.05, seat = 0.77
    /// Relief is exaggerated about the hiker. Camera clearance and labels use true DEM metres.
    static let lift = 1.6
    static func lifted(_ height: Double, about base: Double) -> Double { base + (height - base) * lift }
    /// The horizon sits this far down the view (near the top: little sky), with you seated low (`seat`) below it.
    static let skyline = 0.2, skyRays = 64
    private static let skyDistances = [15.0, 30, 50, 75, 100] + Array(stride(from: 150.0, through: reach, by: 150))
    /// Depth bands (m further from the camera than you are, as the usual lens shows them): nearer lines are brighter
    /// and, band by band, fewer of them are drawn (`ranks`: every line, then every other, then index contours only),
    /// so a far mountainside is a few clean lines rather than a smear.
    private static let ranks = [3, 3, 2, 2, 1]
    private static let depths = [110.0, 370, 740, 1400], minor = [0.34, 0.26, 0.18, 0.11], major = [0.6, 0.5, 0.4, 0.3, 0.2]
    /// The flat grid (no heights): metres between its lines, and how much fainter than index contours it is.
    private static let gridStep = 200.0, gridFade = 0.6
    /// The route: split every `routeStep` metres to follow the ground, `routeLift` metres above it. What you have
    /// walked ends at the leg nearest you among those within `walkedSlack` metres of your progress along it; the
    /// next `arrowsReach` metres are marked as the stretch just ahead.
    private static let routeThin = 6.0
    private static let routeStep = 20.0, routeLift = 0.3, routeHalo = 4.5, walkedSlack = 150.0, arrowsReach = 450.0
    /// Sight lines are checked every `sightStep` cells (`sightMost` metres at most); ground less than `sightSlack`
    /// metres above one hides nothing. Ground is kept if it is within `cull` (across ÷ depth) of the middle of the view.
    private static let sightStep = 0.8, sightMost = 80.0, sightSlack = 3.0, cull = 2.0
    /// Heights on the index contours: how many, how far apart on screen (points), no more than `labelReach` metres
    /// beyond you, and their type size.
    private static let labelCount = 6, labelGap = 48.0, labelReach = 1400.0, labelSize = 9.0
    /// A contour label needs a stretch of line this long on screen (points), tilted no more than this (radians), and
    /// this far (points) from the route and you.
    private static let labelStretch = 10.0, labelTilt = 0.9, labelClear = 22.0
    /// The puck is never flatter than this share of its width (the chase camera looks along the ground).
    private static let puckFlat = 0.45
    /// Waypoint names on the map only once the crown has zoomed out this far (in the chase view, pins only).
    private static let labelsFrom = 0.5
    /// You, in points: the dot's radius on the ground, and how far it reaches (kept above the numbers); your beam's
    /// half-angle (radians) and its reach as a multiple of the dot's radius.
    private static let dot = 6.0, puckReach = 12.0, beamSpread = 0.5, beamReach = 4.5
    /// The picture fades to black from `tapeFade.to` points down the view up to `tapeFade.from`, under the heading tape.
    private static let tapeFade = (from: 16.0, to: 34.0)
    /// Metres per degree of latitude, and of longitude at a latitude.
    static let ky = 110_540.0
    static func kx(_ latitude: Double) -> Double { 111_320 * cos(latitude * .pi / 180) }
    /// Degrees of longitude from one to another, the short way round (so it works across the antimeridian).
    static func east(_ lng: Double, of origin: Double) -> Double { RouteLine.east(lng, of: origin) }

    static func interpolate(_ a: CLLocationCoordinate2D, _ b: CLLocationCoordinate2D, by t: Double) -> CLLocationCoordinate2D {
        CLLocationCoordinate2D(latitude: a.latitude + (b.latitude - a.latitude) * t,
                               longitude: east(a.longitude + east(b.longitude, of: a.longitude) * t, of: 0))
    }

    /// Where you are, the way the camera looks (degrees: the route's direction, smoothed) and the way you are heading
    /// (your headlight points that way; nil: the camera's way). `zoom` runs from 0, the chase camera, to 1, the map
    /// from straight above.
    struct Pose {
        var here: CLLocationCoordinate2D, yaw: Double, heading: Double? = nil, zoom = 0.0
        var aim: CLLocationCoordinate2D?, droneAltitude: Double?
        func distance(to other: Pose) -> Double {
            hypot(Wireframe.east(other.here.longitude, of: here.longitude) * Wireframe.kx(here.latitude),
                  (other.here.latitude - here.latitude) * Wireframe.ky)
        }
        /// Part of the way (0…1) to another pose.
        func toward(_ to: Pose, _ t: Double) -> Pose {
            Pose(here: Wireframe.interpolate(here, to.here, by: t),
                 yaw: Wireframe.turn(yaw, toward: to.yaw, by: t), heading: to.heading.map { Wireframe.turn(heading ?? $0, toward: $0, by: t) }, zoom: zoom + (to.zoom - zoom) * t,
                 aim: to.aim.map { Wireframe.interpolate(aim ?? $0, $0, by: t) },
                 droneAltitude: to.droneAltitude.map { (droneAltitude ?? $0) + ($0 - (droneAltitude ?? $0)) * t })
        }
    }
    /// A bearing turned part of the way (0…1) to another, the short way round.
    static func turn(_ a: Double, toward b: Double, by t: Double) -> Double {
        (a + ((b - a + 540).truncatingRemainder(dividingBy: 360) - 180) * t + 360).truncatingRemainder(dividingBy: 360)
    }

    /// The way you face, for your headlight: your direction of travel while you walk; slower than that (GPS course is
    /// then noise, or missing) the compass, which still turns when you stand and look around. Either stands in for
    /// the other when it is missing.
    static func facing(course: Double?, moving: Bool, compass: Double?) -> Double? { moving ? course ?? compass : compass ?? course }

    let ground: Ground
    let pose: Pose
    var metric = true
    var palette = Palette.night
    /// The route's colour while you are off it (the palette's amber or red).
    var alert: Color? = nil
    var hud = EdgeInsets()
    /// A waypoint whose label is already shown elsewhere (the Watch's waypoint pill), left off the map.
    var quiet: String? = nil
    /// The heading tape is open across the top: the picture fades out under it.
    var tape = false
    /// How far down the picture fades into the sky's dark at the top, so the status line and pills sit on a quiet
    /// backdrop (0: none).
    var topFade = 0.0
    private var accent: Color { alert ?? palette.route }

    /// Metres of ground, where you are, that one point of a view this size spans (for a scale bar),
    /// and the lens's focal length there as a share of the width (the heading tape lines up with it).
    func scale(in size: CGSize) -> (metresPerPoint: Double, focal: Double) {
        guard size.width > 0, size.height > 0 else { return (0, Self.zoom) }
        let lens = Lens(ground, pose, size, hud: hud)
        return (lens.see(lens.you).d / lens.f, lens.f / max(1, size.width))
    }

    /// A route as drawn: corners rounded off (three Chaikin passes), ends kept. GPS-thinned lines otherwise look jagged
    /// this close up.
    static func smooth(_ p: [CLLocationCoordinate2D]) -> [CLLocationCoordinate2D] {
        guard p.count > 2 else { return p }
        var line = p
        for _ in 0..<3 {
            var next = [line[0]]
            for i in 0..<(line.count - 1) {
                let a = line[i], b = line[i + 1]
                next.append(interpolate(a, b, by: 0.25))
                next.append(interpolate(a, b, by: 0.75))
            }
            next.append(line[line.count - 1]); line = next
        }
        // Rounding leaves a point every metre or two on a long route: one every few metres draws the same line.
        var thin = [line[0]]
        for c in line.dropFirst().dropLast() where hypot((c.latitude - thin[thin.count - 1].latitude) * ky, east(c.longitude, of: thin[thin.count - 1].longitude) * kx(c.latitude)) >= routeThin { thin.append(c) }
        return thin + [line[line.count - 1]]
    }
    /// The nearest point of a drawn route to a fix, if within `within` metres: while you are on the route, you (and the
    /// camera) sit on the smooth line rather than a few metres off it.
    static func snap(_ c: CLLocationCoordinate2D, to line: [CLLocationCoordinate2D], within: Double, segments: ClosedRange<Int>? = nil) -> CLLocationCoordinate2D? {
        guard line.count > 1 else { return nil }
        let k = 111_320 * cos(c.latitude * .pi / 180), ky = 110_540.0
        var best: (d: Double, p: CLLocationCoordinate2D)?
        for i in segments ?? 1...(line.count - 1) {
            let a = line[i - 1], b = line[i]
            let ax = east(a.longitude, of: c.longitude) * k, ay = (a.latitude - c.latitude) * ky, dx = east(b.longitude, of: a.longitude) * k, dy = (b.latitude - a.latitude) * ky
            let len = dx * dx + dy * dy, t = len > 0 ? max(0, min(1, -(ax * dx + ay * dy) / len)) : 0, d = hypot(ax + t * dx, ay + t * dy)
            if d <= within, d < (best?.d ?? .infinity) { best = (d, interpolate(a, b, by: t)) }
        }
        return best?.p
    }

    /// A place in metres east and north of a ground's origin, and its height.
    struct Spot { var e: Double, n: Double, z: Double }

    private struct Eye { var back: Double, z: Double, pitch: Double }

    private static func offset(_ pose: Pose, by metres: Double) -> CLLocationCoordinate2D {
        let yaw = pose.yaw * .pi / 180
        return CLLocationCoordinate2D(latitude: pose.here.latitude + metres * cos(yaw) / ky,
                                     longitude: pose.here.longitude + metres * sin(yaw) / max(1, kx(pose.here.latitude)))
    }

    static func droneAltitude(_ pose: Pose, over grid: TerrainGrid?, previous: Double?) -> Double? {
        let camera = offset(pose, by: -droneBack)
        guard let grid, let ground = grid.height(clamped: camera), let floor = grid.height(clamped: pose.here) else { return nil }
        let minimum = max(ground + 15, clearance(grid, from: pose.here, to: camera, floor: floor))
        let desired = max(minimum, ground + droneHeight)
        // Rise in time to clear a crest; ease back to cruising height after it passes.
        return previous.map { max(minimum, $0 + (desired - $0) * 0.35) } ?? desired
    }

    /// Minimum eye altitude for an unobstructed sight line from the hiker. Within one bilinear DEM
    /// cell the boom crosses a quadratic height curve. Its two endpoints and Bézier control height
    /// bound the whole curve, including narrow crests between samples. Grid edges clamp as for the hiker.
    private static func clearance(_ grid: TerrainGrid, from here: CLLocationCoordinate2D, to camera: CLLocationCoordinate2D, floor: Double) -> Double {
        var cuts = [0.0, 1.0]
        func crossings(_ start: Double, _ end: Double, origin: Double, step: Double, count: Int) {
            guard start != end else { return }
            let lo = max(0, ((min(start, end) - origin) / step).rounded(.up))
            let hi = min(Double(count - 1), ((max(start, end) - origin) / step).rounded(.down))
            guard lo <= hi else { return }
            for i in Int(lo)...Int(hi) {
                let t = (origin + Double(i) * step - start) / (end - start)
                if t > 0 && t < 1 { cuts.append(t) }
            }
        }
        crossings(here.latitude, camera.latitude, origin: grid.south, step: (grid.north - grid.south) / Double(grid.rows - 1), count: grid.rows)
        crossings(here.longitude, camera.longitude, origin: grid.west, step: (grid.east - grid.west) / Double(grid.cols - 1), count: grid.cols)
        cuts.sort()
        func height(_ t: Double) -> Double {
            grid.height(clamped: .init(latitude: here.latitude + (camera.latitude - here.latitude) * t,
                                       longitude: here.longitude + (camera.longitude - here.longitude) * t)) ?? floor
        }
        var previous = 0.0, start = floor, rise = -Double.infinity
        for t in cuts.dropFirst() where t > previous {
            let end = height(t), middle = (previous + t) / 2
            let control = 2 * height(middle) - (start + end) / 2
            rise = max(rise, (end - floor) / t, (control - floor) / middle)
            previous = t; start = end
        }
        return floor + rise + 2
    }

    private static func eye(_ pose: Pose, over terrain: TerrainGrid?, floor: Double, base: Double) -> Eye {
        let high = ease(pose.zoom / highChase), map = ease((pose.zoom - highChase) / (1 - highChase))
        let realFloor = base + (floor - base) / lift
        func level(_ c: CLLocationCoordinate2D) -> Double { terrain?.height(clamped: c) ?? realFloor }
        let chaseTarget = lifted(level(offset(pose, by: ahead * (1 - map))), about: base)
        let chaseBack = max(110, back - 4 * max(0, floor - chaseTarget))
        let distance = (droneBack + (chaseBack - droneBack) * high) * (1 - map)
        let camera = offset(pose, by: -distance), under = level(camera)
        let drone = lifted(max(under + 15, pose.droneAltitude ?? under + droneHeight), about: base)
        let chase = max(max(floor, lifted(under, about: base)) + clear + (overhead - clear) * map,
                        chaseTarget + tan(.pi / 12) * (distance + ahead * (1 - map)))
        var z = drone + (chase - drone) * high
        if let terrain, distance > 0 { z = max(z, lifted(clearance(terrain, from: pose.here, to: camera, floor: realFloor), about: base)) }
        let aim = pose.aim ?? offset(pose, by: lookAhead)
        let yaw = pose.yaw * .pi / 180
        let forward = east(aim.longitude, of: pose.here.longitude) * kx(pose.here.latitude) * sin(yaw)
                    + (aim.latitude - pose.here.latitude) * ky * cos(yaw)
        let dronePitch = atan2(z - lifted(level(aim), about: base), distance + max(0, forward))
        let pitch = min(.pi / 3, max(-.pi / 3, dronePitch))
        let chasePitch = atan2(z - chaseTarget, distance + ahead * (1 - map))
        return Eye(back: distance, z: z, pitch: pitch + (chasePitch - pitch) * high)
    }

    struct BreadcrumbLeg {
        let from: CLLocationCoordinate2D, to: CLLocationCoordinate2D
    }

    struct Waypoint {
        var name: String, coordinate: CLLocationCoordinate2D, along: Double

        static func ordered(_ points: [Checkpoint], on line: RouteLine?, outAndBack: Bool) -> [Self] {
            guard let line else { return [] }
            var result: [Self] = []
            for point in points {
                let along = line.nearest(point.coordinate).along
                result.append(Self(name: point.name, coordinate: point.coordinate, along: along))
                if outAndBack, abs(line.length - 2 * along) > routeStep {
                    result.append(Self(name: point.name, coordinate: point.coordinate, along: line.length - along))
                }
            }
            return result.sorted { $0.along < $1.along }
        }
    }

    /// Real heights sampled once per grid. Short runs keep their bounds so a fix can skip whole streets.
    struct DrapedPaths {
        struct Vertex { let coordinate: CLLocationCoordinate2D, height: Double, cell: Int }
        struct Run { let trail: Bool, vertices: [Vertex], bounds: CGRect }
        let runs: [Run]

        init?(_ grid: TerrainGrid) {
            guard grid.valid, let paths = grid.paths, !paths.ways.isEmpty else { return nil }
            let dLng = (grid.east - grid.west) / Double(grid.cols - 1), dLat = (grid.north - grid.south) / Double(grid.rows - 1)
            guard dLng > 0, dLat > 0 else { return nil }
            var runs: [Run] = [], extra = 80_000
            for way in paths.ways {
                if Task.isCancelled { return nil }
                var vertices: [Vertex] = [], bounds = CGRect.null
                func finish() {
                    if vertices.count > 1 { runs.append(Run(trail: way.k == 1, vertices: vertices, bounds: bounds)) }
                    vertices = []; bounds = .null
                }
                func append(_ lat: Double, _ lng: Double) {
                    let c = CLLocationCoordinate2D(latitude: lat, longitude: lng)
                    guard let height = grid.height(clamped: c) else { finish(); return }
                    let x = min(grid.cols - 2, max(0, Int((lng - grid.west) / dLng)))
                    let y = min(grid.rows - 2, max(0, Int((grid.north - lat) / dLat)))
                    vertices.append(Vertex(coordinate: c, height: height, cell: y * grid.cols + x))
                    bounds = bounds.union(CGRect(x: lng, y: lat, width: 0, height: 0))
                }
                for i in stride(from: 0, to: way.p.count, by: 2) {
                    let lat = way.p[i], lng = way.p[i + 1]
                    // Endpoints clipped by the server may round half a decimal place beyond the grid.
                    guard lat >= grid.south - 0.000006, lat <= grid.north + 0.000006,
                          lng >= grid.west - 0.000006, lng <= grid.east + 0.000006 else { finish(); continue }
                    let y = min(grid.north, max(grid.south, lat)), x = min(grid.east, max(grid.west, lng))
                    guard let a = vertices.last?.coordinate else { append(y, x); continue }
                    let dy = y - a.latitude, dx = x - a.longitude
                    // At most half a DEM cell per step. Bound extra samples independently of the wire point budget.
                    let steps = min(extra + 1, max(1, Int(ceil(2 * max(abs(dy / dLat), abs(dx / dLng))))))
                    extra -= steps - 1
                    for j in 1...steps {
                        if vertices.count >= 16, let last = vertices.last {
                            finish(); vertices = [last]
                            bounds = CGRect(x: last.coordinate.longitude, y: last.coordinate.latitude, width: 0, height: 0)
                        }
                        let t = Double(j) / Double(steps)
                        append(a.latitude + dy * t, a.longitude + dx * t)
                    }
                }
                finish()
            }
            self.runs = runs
        }
    }

    /// Everything that stays put between GPS fixes, for the pose a fix leads to: the contour lines the camera can see
    /// (or the flat grid) and the route laid on the ground, in metres around that fix. When the picture glides there
    /// from another pose (`from`), what the camera sees from that one is kept too, so nothing pops in on the way.
    struct Ground {
        /// A piece of a contour line (or of the flat grid); `rank` 0 is an index contour (see Contours.Segment).
        struct Line { var a: Spot, b: Spot, rank: Int }
        /// A piece of the route: `behind` you (walked), or with `arrows` (the stretch just ahead).
        struct Leg { var a: Spot, b: Spot, hidden: Bool, behind = false, arrows = false }
        let origin: CLLocationCoordinate2D, kx: Double
        /// The height grid, while you are on it or near it.
        let terrain: TerrainGrid?
        /// Always-on (wrist down): a shorter reach and dim streets, with few lit pixels.
        let dim: Bool
        /// `lines` are a flat grid rather than contours.
        let flat: Bool
        struct Marker { var name: String, at: Spot, elevation: Double? }
        let markers: [Marker]
        let ridge: [Spot?]
        let lines: [Line], legs: [Leg]
        struct MapEdge { let a: Spot, b: Spot, trail: Bool }
        let paths: [MapEdge]

        /// The true height of the ground at the origin: drawn heights are stretched about it (Wireframe.lifted).
        let base: Double
        /// The drawn height of the ground at a place.
        func floor(at c: CLLocationCoordinate2D) -> Double { terrain?.height(clamped: c).map { Wireframe.lifted($0, about: base) } ?? base }

        /// `walked` is the share of the route (0…1) you have covered; `outAndBack` routes return the way they came;
        /// `plain` leaves the ground out (to save battery) though the screen is lit.
        init(grid: TerrainGrid?, contours: Contours?, detail: Contours? = nil, paths: DrapedPaths? = nil, route: [CLLocationCoordinate2D] = [], trace: RouteLine? = nil, breadcrumb: [BreadcrumbLeg] = [], pose: Pose, from: Pose? = nil, walked: Double = 0, outAndBack: Bool = false, waypoints: [Waypoint] = [], progress: Double = 0, altitude: Double? = nil, dim: Bool = false, plain: Bool = false) {
            let here = pose.here, kx = Wireframe.kx(here.latitude), ky = Wireframe.ky, reach = dim ? dimReach : Wireframe.reach
            // The grid is used only while you are on it or near it; far away it would be all beyond reach.
            let terrain = grid.flatMap { $0.valid && $0.distance(from: here) < Wireframe.reach / 2 ? $0 : nil }
            let floor = terrain?.height(clamped: here) ?? altitude ?? 0
            let dx = terrain.map { ($0.east - $0.west) * kx / Double($0.cols - 1) } ?? 0
            let dy = terrain.map { ($0.north - $0.south) * ky / Double($0.rows - 1) } ?? 0
            let visibilityStride = terrain?.exceedsLegacySize == true ? 2 : 1
            let margin = max(dx, dy) * Double(visibilityStride)
            let sightSpacing = max(1, min(min(dx, dy) * sightStep, sightMost))
            let peak = Wireframe.lifted(Double(terrain?.heights.max() ?? 0), about: floor)
            func spot(_ c: CLLocationCoordinate2D, _ z: Double) -> Spot { Spot(e: Wireframe.east(c.longitude, of: here.longitude) * kx, n: (c.latitude - here.latitude) * ky, z: z) }
            /// Drawn (stretched) height of the ground east and north of the origin; nil off the grid.
            func level(_ e: Double, _ n: Double) -> Double? { terrain?.height(CLLocationCoordinate2D(latitude: here.latitude + n / ky, longitude: here.longitude + e / kx)).map { Wireframe.lifted($0, about: floor) } }
            /// A camera: where it stands and the way it looks.
            struct Vantage { var at: Spot, sinY: Double, cosY: Double, sinP: Double, cosP: Double }
            func camera(_ p: Pose) -> Vantage {
                let eye = Wireframe.eye(p, over: terrain, floor: terrain?.height(clamped: p.here).map { Wireframe.lifted($0, about: floor) } ?? floor, base: floor), you = spot(p.here, 0)
                let sinY = sin(p.yaw * .pi / 180), cosY = cos(p.yaw * .pi / 180)
                return Vantage(at: Spot(e: you.e - eye.back * sinY, n: you.n - eye.back * cosY, z: eye.z), sinY: sinY, cosY: cosY, sinP: sin(eye.pitch), cosP: cos(eye.pitch))
            }
            let view = camera(pose), views = [view] + (from.map { [camera($0)] } ?? [])
            /// Whether a spot is in a camera's view, with a cell to spare.
            func inView(_ s: Spot, _ v: Vantage) -> Bool {
                let e = s.e - v.at.e, n = s.n - v.at.n, depth = (e * v.sinY + n * v.cosY) * v.cosP + (v.at.z - s.z) * v.sinP
                return depth > -margin && abs(e * v.cosY - n * v.sinY) < depth * cull + 2 * margin
            }
            /// Whether the ground stands between a camera and a spot. Only the low end of the sight line can be behind
            /// anything: above the highest ground it is in the clear.
            func hidden(_ s: Spot, _ v: Vantage) -> Bool {
                guard !dim, terrain != nil else { return false }
                let steps = Int(min(96, hypot(s.e - v.at.e, s.n - v.at.n) / sightSpacing))
                let first = max(1, Int(max(0, min(1, (v.at.z - peak) / max(1, v.at.z - s.z))) * Double(steps)))
                guard first < steps else { return false }
                for i in first..<steps {
                    let t = Double(i) / Double(steps)
                    if let g = level(v.at.e + (s.e - v.at.e) * t, v.at.n + (s.n - v.at.n) * t), g > v.at.z + (s.z - v.at.z) * t + sightSlack { return true }
                }
                return false
            }

            var lines: [Line] = [], flat = false
            var seen: [Bool] = []
            let cols = ((terrain?.cols ?? 2) - 2) / visibilityStride + 2
            func visible(cell: Int, width: Int) -> Bool {
                guard !seen.isEmpty else { return true }
                let i = (cell / width / visibilityStride) * cols + (cell % width) / visibilityStride
                return seen[i] || seen[i + 1] || seen[i + cols] || seen[i + cols + 1]
            }
            // Contours, if they are this grid's and there are any (ground flatter than one contour step has none).
            if dim || plain {
                // Leave the contours and flat grid off.
            } else if let g = terrain, let contours, contours.cols == g.cols, contours.rows == g.rows, (!contours.segments.isEmpty || detail?.segments.isEmpty == false) {
                // Which of the grid's heights a camera can see (in view and not behind a ridge): a contour is kept
                // where a corner of its cell shows.
                // Mountain grids share visibility across two cells. Always test the last row and column too.
                let rows = (g.rows - 2) / visibilityStride + 2
                seen = [Bool](repeating: false, count: cols * rows)
                for y in 0..<rows {
                    let r = min(y * visibilityStride, g.rows - 1)
                    for x in 0..<cols {
                        let c = min(x * visibilityStride, g.cols - 1)
                        let s = spot(CLLocationCoordinate2D(latitude: g.north - (g.north - g.south) * Double(r) / Double(g.rows - 1), longitude: g.west + (g.east - g.west) * Double(c) / Double(g.cols - 1)), Wireframe.lifted(Double(g.heights[r * g.cols + c]), about: floor))
                        guard abs(s.e) < reach, abs(s.n) < reach else { continue }
                        seen[y * cols + x] = views.contains { inView(s, $0) && !hidden(s, $0) }
                    }
                }
                func append(_ layer: Contours, excluding patch: Contours.Patch? = nil) {
                    for seg in layer.segments {
                        if patch?.contains(cell: seg.cell, width: g.cols) == true { continue }
                        guard visible(cell: seg.cell, width: g.cols) else { continue }
                        let z = Wireframe.lifted(seg.height, about: floor)
                        lines.append(Line(a: spot(seg.a, z), b: spot(seg.b, z), rank: seg.rank))
                    }
                }
                append(contours, excluding: detail?.patch)
                if let detail { append(detail) }
            } else {
                flat = true
                // No heights: a flat grid, fixed to the ground in degrees so it never slides as you walk.
                let dLat = gridStep / ky, dLng = gridStep / Wireframe.kx((here.latitude * 10).rounded() / 10)
                let n = Int(reach / gridStep), lat0 = (here.latitude / dLat).rounded() * dLat, lng0 = (here.longitude / dLng).rounded() * dLng
                let at = { (i: Int, j: Int) in spot(CLLocationCoordinate2D(latitude: lat0 + Double(i) * dLat, longitude: lng0 + Double(j) * dLng), floor) }
                for i in -n...n {
                    for j in -n..<n { lines.append(Line(a: at(i, j), b: at(i, j + 1), rank: 0)); lines.append(Line(a: at(j, i), b: at(j + 1, i), rank: 0)) }
                }
            }

            // Cull once for the whole glide. Reuse contour visibility so streets disappear behind the same ridges.
            var edges: [MapEdge] = []
            if let paths, let terrain, !plain {
                let radius = dim ? 500.0 : 1500.0
                let nearby = CGRect(x: here.longitude - radius / kx, y: here.latitude - radius / ky,
                                    width: 2 * radius / kx, height: 2 * radius / ky)
                for run in paths.runs where run.bounds.intersects(nearby) {
                    let first = run.vertices[0]
                    var a = spot(first.coordinate, lifted(first.height, about: floor)), cell = first.cell
                    for v in run.vertices.dropFirst() {
                        let b = spot(v.coordinate, lifted(v.height, about: floor))
                        defer { a = b; cell = v.cell }
                        guard min(a.e, b.e) <= radius, max(a.e, b.e) >= -radius,
                              min(a.n, b.n) <= radius, max(a.n, b.n) >= -radius,
                              visible(cell: cell, width: terrain.cols) || visible(cell: v.cell, width: terrain.cols),
                              views.contains(where: { inView(a, $0) || inView(b, $0) }) else { continue }
                        edges.append(MapEdge(a: a, b: b, trail: run.trail))
                    }
                }
            }
            self.paths = edges

            // The route just above the ground, split so it follows ridges and valleys between its points.
            var legs: [Leg] = [], ends: [Double] = [], along = 0.0
            func onGround(_ e: Double, _ n: Double) -> (Spot, Bool) {
                let s = Spot(e: e, n: n, z: (level(e, n) ?? floor) + routeLift)
                return (s, hidden(s, view))
            }
            // Only inspect the nearby stretch of the cached, distance-indexed line. This bounds
            // subdivision and sight checks even on a long trail that folds back across the view.
            let points = trace?.points ?? route
            let window = trace.map { line in
                line.segments(around: walked > 0 ? walked * line.length : line.nearest(here).along, within: reach * 1.5)
            }
            let indices = window.map { $0.lowerBound..<($0.upperBound + 1) } ?? points.indices.dropFirst()
            for i in indices {
                let a = spot(points[i - 1], 0), dx = Wireframe.east(points[i].longitude, of: points[i - 1].longitude) * kx
                let dy = (points[i].latitude - points[i - 1].latitude) * ky, length = hypot(dx, dy)
                let start = trace?.cumulative[i - 1] ?? along, end = trace?.cumulative[i] ?? (along + length)
                defer { along += length }
                // A sparse leg may cross the entire view with both endpoints outside it.
                var first = 0.0, last = 1.0
                func clip(_ start: Double, _ delta: Double) -> Bool {
                    if delta == 0 { return abs(start) <= reach }
                    let low = (-reach - start) / delta, high = (reach - start) / delta
                    first = max(first, min(low, high)); last = min(last, max(low, high))
                    return first < last
                }
                guard length > 0, clip(a.e, dx), clip(a.n, dy) else { continue }
                let steps = max(1, min(200, Int(length * (last - first) / routeStep)))
                var prev = onGround(a.e + dx * first, a.n + dy * first)
                for s in 1...steps {
                    let t = first + (last - first) * Double(s) / Double(steps), next = onGround(a.e + dx * t, a.n + dy * t)
                    legs.append(Leg(a: prev.0, b: next.0, hidden: prev.1 && next.1)); ends.append(start + (end - start) * t); prev = next
                }
            }
            // What you have walked: up to the leg nearest you, among those about as far along as your progress and no
            // further (near a turnaround or on a spur the way out and the way back lie on the same ground), and on an
            // out & back in the same half.
            along = trace?.length ?? along
            let mark = walked * along, home = mark > along / 2
            let near = legs.indices.filter { ends[$0] > mark - walkedSlack && ends[$0] < mark + routeStep && (!outAndBack || (ends[$0] > along / 2) == home) }
                .min { hypot(legs[$0].b.e, legs[$0].b.n) < hypot(legs[$1].b.e, legs[$1].b.n) }
            let last = walked > 0 ? near ?? legs.indices.last(where: { ends[$0] <= mark }) : nil, reached = last.map { ends[$0] } ?? 0
            for i in legs.indices { legs[i].behind = i <= last ?? -1; legs[i].arrows = !legs[i].behind && ends[i] <= reached + arrowsReach }
            var markers: [Marker] = []
            if !dim {
                var low = 0, high = waypoints.count
                while low < high {
                    let mid = (low + high) / 2
                    if waypoints[mid].along <= progress { low = mid + 1 } else { high = mid }
                }
                for waypoint in waypoints[low...].prefix(2) where waypoint.along <= progress + labelReach {
                    let h = terrain?.height(waypoint.coordinate)
                    markers.append(Marker(name: waypoint.name, at: spot(waypoint.coordinate, h.map { lifted($0, about: floor) } ?? floor), elevation: h))
                }
                // Older route files carry just the line. Mark the next crest, or the look-ahead
                // point on a continuous climb/descent. Use the route's true DEM height.
                if markers.count < 2, let terrain {
                    var summit: Int?, next: Int?
                    for i in legs.indices where ends[i] > mark + 40 && ends[i] <= mark + labelReach {
                        if outAndBack && (ends[i] > along / 2) != home { continue }
                        if next.map({ abs(ends[i] - mark - lookAhead) < abs(ends[$0] - mark - lookAhead) }) ?? true { next = i }
                        guard i > 0, i + 1 < legs.count, legs[i].b.z > legs[i-1].b.z, legs[i].b.z >= legs[i+1].b.z else { continue }
                        if summit.map({ legs[i].b.z > legs[$0].b.z }) ?? true { summit = i }
                    }
                    if let i = summit ?? next {
                        let at = legs[i].b
                        let c = CLLocationCoordinate2D(latitude: here.latitude + at.n / ky, longitude: here.longitude + at.e / kx)
                        if let h = terrain.height(c) { markers.append(Marker(name: summit == nil ? "Ahead" : "Crest", at: at, elevation: h)) }
                    }
                }
            }
            // An out & back covers the same ground twice: only the half you are on is drawn (the way out until the
            // turnaround, then the way home), so what is behind you is not also ahead of you.
            // Filter before the breadcrumb is appended: `ends` covers only the route's legs.
            if outAndBack { legs = legs.indices.filter { (ends[$0] > along / 2) == home }.map { legs[$0] } }
            // Measured movement is dashed, like the walked part of a planned route.
            // Each pair stands alone so stops, pauses and poor fixes never create a connecting line.
            for segment in breadcrumb where !dim {
                let a = spot(segment.from, 0), b = spot(segment.to, 0)
                guard abs(b.e) < reach, abs(b.n) < reach else { continue }
                let start = onGround(a.e, a.n), end = onGround(b.e, b.n)
                legs.append(Leg(a: start.0, b: end.0, hidden: start.1 && end.1, behind: true))
            }
            self.markers = markers
            base = floor; origin = here; self.kx = kx; self.terrain = terrain; self.dim = dim
            // Trace the ridge once per fix. Extra rays on either side cover the glide and the widest lens.
            var ridge: [Spot?] = []
            if terrain != nil, !dim, !plain, min(pose.zoom, from?.zoom ?? pose.zoom) < 0.8 {
                // While zooming overhead the last visible ridge belongs to the chase view.
                let skyView = pose.zoom >= 0.8 ? views.last ?? view : view
                let skyYaw = pose.zoom >= 0.8 ? from?.yaw ?? pose.yaw : pose.yaw
                for ray in 0...skyRays {
                    let angle = (skyYaw - 82 + 164 * Double(ray) / Double(skyRays)) * .pi / 180
                    let de = sin(angle), dn = cos(angle)
                    var top: Spot?, slope = -Double.infinity
                    for d in skyDistances {
                        let e = skyView.at.e + d * de, n = skyView.at.n + d * dn
                        guard let z = level(e, n) else { if top != nil { break }; continue }
                        let rise = (z - skyView.at.z) / d
                        if rise > slope { top = Spot(e: e, n: n, z: z); slope = rise }
                    }
                    ridge.append(top)
                }
            }
            self.ridge = ridge
            self.flat = flat; self.lines = lines; self.legs = legs
        }
    }

    /// A point in camera space: across (m, right positive), depth (m, ahead) and height on screen (m, up).
    private struct Cam { var x: Double, d: Double, v: Double }

    /// The camera for one frame: where it is for this pose, and how it puts spots on screen. The picture is slid up or
    /// down (a lens shift) so you stay at the same place on screen however high the camera had to go.
    private struct Lens {
        let you: Spot, eye: Eye, sinY: Double, cosY: Double, sinP: Double, cosP: Double, f: Double, cx: Double, cy: Double
        init(_ ground: Ground, _ pose: Pose, _ size: CGSize, hud: EdgeInsets) {
            let floor = ground.floor(at: pose.here)
            you = Spot(e: Wireframe.east(pose.here.longitude, of: ground.origin.longitude) * ground.kx, n: (pose.here.latitude - ground.origin.latitude) * ky, z: floor)
            var camera = Wireframe.eye(pose, over: ground.terrain, floor: floor, base: ground.base)
            sinY = sin(pose.yaw * .pi / 180); cosY = cos(pose.yaw * .pi / 180)
            let hikerAngle = atan2(floor - camera.z, camera.back)
            let usual = max(1, size.width) * zoom
            let framing = 1 - ease((pose.zoom - highChase) / (0.8 - highChase))
            let skyY = size.height * skyline
            let seatY = min(size.height * seat, max(size.height * 0.42, size.height - hud.bottom - puckReach))
            var focal = usual, shift = seatY
            if framing > 0 {
                // Sample just the forward ray from the moving eye. A crest close to the camera
                // can shift substantially during a glide. The other skyline rays stay cached.
                var angle = max(0, hikerAngle)
                if let grid = ground.terrain, !ground.ridge.isEmpty {
                    var slope = -Double.infinity
                    for d in skyDistances {
                        let forward = d - camera.back
                        let c = CLLocationCoordinate2D(latitude: pose.here.latitude + forward * cosY / ky,
                                                       longitude: pose.here.longitude + forward * sinY / ground.kx)
                        if let h = grid.height(clamped: c) { slope = max(slope, (lifted(h, about: ground.base) - camera.z) / d) }
                    }
                    angle = max(hikerAngle, atan(slope))
                }
                // Keep both directions in front of the lens, including on cliffs. At the map stop
                // we project only the hiker, so no horizon tangent is evaluated at vertical pitch.
                let mid = (angle + hikerAngle) / 2, room = max(0, 1.35 - abs(angle - hikerAngle) / 2)
                let pitch = min(-mid + room, max(-mid - room, camera.pitch))
                camera.pitch += (pitch - camera.pitch) * framing
                let top = tan(min(1.5, max(-1.5, angle + camera.pitch)))
                let bottom = tan(hikerAngle + camera.pitch)
                let fitted = min(usual, (seatY - skyY) / max(0.01, top - bottom))
                focal += (fitted - usual) * framing
                shift += (skyY + fitted * (top - bottom) - shift) * framing
            }
            eye = camera; sinP = sin(camera.pitch); cosP = cos(camera.pitch)
            f = focal; cx = size.width / 2
            cy = shift + f * tan(hikerAngle + camera.pitch)
        }
        func see(_ s: Spot) -> Cam {
            let e = s.e - you.e, n = s.n - you.n, along = e * sinY + n * cosY + eye.back, up = s.z - eye.z
            return Cam(x: e * cosY - n * sinY, d: along * cosP - up * sinP, v: along * sinP + up * cosP)
        }
        func screen(_ p: Cam) -> CGPoint { CGPoint(x: cx + f * p.x / p.d, y: cy - f * p.v / p.d) }
        /// The part of a segment in front of the near plane, on screen.
        func clip(_ a: Cam, _ b: Cam) -> (CGPoint, CGPoint)? {
            if a.d >= near && b.d >= near { return (screen(a), screen(b)) }
            if a.d < near && b.d < near { return nil }
            let t = (near - a.d) / (b.d - a.d)
            let m = Cam(x: a.x + (b.x - a.x) * t, d: near, v: a.v + (b.v - a.v) * t)
            return a.d < near ? (screen(m), screen(b)) : (screen(a), screen(m))
        }
    }

    func draw(_ ctx: inout GraphicsContext, _ size: CGSize, labelInsets: EdgeInsets = .init()) {
        guard size.width.isFinite, size.height.isFinite, size.width > 0, size.height > 0 else { return }
        let lens = Lens(ground, pose, size, hud: hud), me = lens.screen(lens.see(lens.you))
        if let near = palette.terrainNear, !ground.dim {
            // The ground darkest at the horizon, lighter toward you (the sky is laid over the top part later).
            ctx.fill(Path(CGRect(origin: .zero, size: size)), with: .linearGradient(Gradient(colors: [palette.ground, near]),
                     startPoint: CGPoint(x: 0, y: size.height * Self.skyline), endPoint: CGPoint(x: 0, y: size.height)))
        }
        // Contour heights stay clear of the route, you, and the numbers above and below the picture.
        let room = CGRect(x: labelInsets.leading + 6, y: labelInsets.top, width: size.width - labelInsets.leading - labelInsets.trailing - 12,
                          height: size.height - labelInsets.top - labelInsets.bottom)
        drawGround(&ctx, lens, size, labelRoom: room, keepClear: corridor(lens, size) + [me])
        drawPaths(&ctx, lens, size)
        drawRoute(&ctx, lens, size)
        // Under the heading tape the picture fades out, so its numbers stay readable.
        if tape && !ground.dim {
            let offset = max(0, hud.top - CompassTape.height - 2), end = offset + Self.tapeFade.to
            ctx.fill(Path(CGRect(x: 0, y: 0, width: size.width, height: end)),
                     with: .linearGradient(Gradient(colors: [palette.ground, palette.ground.opacity(0)]),
                                           startPoint: CGPoint(x: 0, y: offset + Self.tapeFade.from), endPoint: CGPoint(x: 0, y: end)))
        }
        if topFade > 0 && !ground.dim {
            let dark = palette.skyTop ?? palette.ground
            ctx.fill(Path(CGRect(x: 0, y: 0, width: size.width, height: topFade)),
                     with: .linearGradient(Gradient(stops: [.init(color: dark.opacity(0.92), location: 0), .init(color: dark.opacity(0.7), location: 0.55), .init(color: dark.opacity(0), location: 1)]),
                                           startPoint: .zero, endPoint: CGPoint(x: 0, y: topFade)))
        }
        drawMarkers(&ctx, lens, size, labelInsets)
        drawYou(&ctx, lens)
    }

    /// A label along a contour: where, which way it runs (radians, never upside down), and the height.
    private struct ContourLabel { var at: CGPoint, angle: Double, text: String }

    /// The ground in depth bands, nearer lines brighter (by depth from the chase camera; zoomed out to the flat map, by
    /// distance from you), the index contours a little heavier. The index contours carry their heights like a printed
    /// topo map: a few, spread out, running along fairly straight stretches of line, the line broken under the figures
    /// (no box), kept inside `labelRoom` and away from the points in `keepClear` (the route, you).
    private func drawGround(_ ctx: inout GraphicsContext, _ lens: Lens, _ size: CGSize, labelRoom room: CGRect, keepClear: [CGPoint]) {
        var minor = [Path](repeating: Path(), count: Self.minor.count), major = [Path](repeating: Path(), count: Self.major.count)
        var labels: [ContourLabel] = []
        let view = CGRect(origin: .zero, size: size), labelling = !ground.flat && !ground.dim
        // A wide lens shows everything smaller: lines thin out and fade as if further away by as much.
        let mine = lens.see(lens.you).d, wide = size.width * Self.zoom / lens.f
        for line in ground.lines {
            let a = lens.see(line.a), b = lens.see(line.b)
            let depth = ((min(a.d, b.d) - mine) * (1 - pose.zoom) + hypot(line.a.e - lens.you.e, line.a.n - lens.you.n) * pose.zoom) * wide, band = Self.depths.firstIndex { depth < $0 } ?? Self.depths.count
            guard line.rank < Self.ranks[band], let (p, q) = lens.clip(a, b) else { continue }
            // Off screen altogether: not worth a stroke.
            guard max(p.x, q.x) >= 0, min(p.x, q.x) <= view.maxX, max(p.y, q.y) >= 0, min(p.y, q.y) <= view.maxY else { continue }
            if line.rank == 0 { major[band].move(to: p); major[band].addLine(to: q) } else { minor[band].move(to: p); minor[band].addLine(to: q) }
            guard labelling, line.rank == 0, labels.count < Self.labelCount, depth < Self.labelReach else { continue }
            // A stretch long enough to show which way the line runs, and not steep on screen (easy to read).
            let dx = q.x - p.x, dy = q.y - p.y, length = hypot(dx, dy)
            guard length >= Self.labelStretch else { continue }
            var angle = atan2(dy, dx)
            if angle > .pi / 2 { angle -= .pi } else if angle < -.pi / 2 { angle += .pi }
            guard abs(angle) <= Self.labelTilt else { continue }
            let mid = CGPoint(x: (p.x + q.x) / 2, y: (p.y + q.y) / 2)
            guard room.insetBy(dx: 14, dy: 8).contains(mid),
                  !keepClear.contains(where: { hypot($0.x - mid.x, $0.y - mid.y) < Self.labelClear }),
                  !labels.contains(where: { hypot($0.at.x - mid.x, $0.at.y - mid.y) < Self.labelGap }) else { continue }
            let real = ground.base + (line.a.z - ground.base) / Self.lift
            labels.append(ContourLabel(at: mid, angle: angle, text: Int((metric ? real : real / 0.3048).rounded()).formatted()))
        }
        drawSkyline(&ctx, lens, size)
        let ink = palette.contourInk ?? palette.text.opacity(palette.glows ? 0.8 : 1)
        let figures = labels.map { label in
            let text = ctx.resolve(Text(label.text).font(.system(size: Self.labelSize, weight: .medium)).monospacedDigit().foregroundColor(ink))
            return (label, text, text.measure(in: size))
        }
        // The lines, with a gap cut where each figure goes.
        ctx.drawLayer { layer in
            for (i, path) in minor.enumerated() { layer.stroke(path, with: .color(palette.contour.opacity(Self.minor[i])), lineWidth: 0.6) }
            for (i, path) in major.enumerated() { layer.stroke(path, with: .color(palette.contour.opacity(Self.major[i] * (ground.flat ? Self.gridFade : 1))), lineWidth: i < 2 ? 1.2 : 0.9) }
            layer.blendMode = .destinationOut
            for (label, _, box) in figures {
                let gap = Path(roundedRect: CGRect(x: -box.width / 2 - 3, y: -box.height / 2, width: box.width + 6, height: box.height), cornerRadius: box.height / 2)
                layer.fill(gap.applying(CGAffineTransform(rotationAngle: label.angle).concatenating(CGAffineTransform.identity.translatedBy(x: label.at.x, y: label.at.y))), with: .color(.black))
            }
        }
        for (label, text, _) in figures {
            var turned = ctx
            turned.translateBy(x: label.at.x, y: label.at.y); turned.rotate(by: .radians(label.angle))
            turned.draw(text, at: .zero)
        }
    }

    /// Points along the route in plain view, on screen, for keeping labels off it.
    private func corridor(_ lens: Lens, _ size: CGSize) -> [CGPoint] {
        let view = CGRect(origin: .zero, size: size).insetBy(dx: -20, dy: -20)
        var points: [CGPoint] = []
        for leg in ground.legs where !leg.hidden {
            guard let (p, q) = lens.clip(lens.see(leg.a), lens.see(leg.b)), view.contains(p) || view.contains(q) else { continue }
            // Long legs (near you) sampled every few points, so a label cannot sit between two ends.
            let steps = max(1, Int(hypot(q.x - p.x, q.y - p.y) / 8))
            for i in 0...steps { let t = Double(i) / Double(steps); points.append(CGPoint(x: p.x + (q.x - p.x) * t, y: p.y + (q.y - p.y) * t)) }
        }
        return points
    }

    /// The skyline: where the ground meets the sky, as one bright line across the view, so ridges and passes ahead
    /// read as mountains (contour lines alone run level and leave the outline to guess). Along each of `skyRays`
    /// directions across the view, it is the ground that stands highest in the camera's sight. Not on the flat map.
    private func drawSkyline(_ ctx: inout GraphicsContext, _ lens: Lens, _ size: CGSize) {
        guard !ground.ridge.isEmpty else { return }
        var line = Path(), drawing = false, outline: [CGPoint] = []
        for spot in ground.ridge {
            guard let spot else { drawing = false; continue }
            let seen = lens.see(spot)
            guard seen.d >= Self.near else { drawing = false; continue }
            let p = lens.screen(seen); outline.append(p)
            if drawing { line.addLine(to: p) } else { line.move(to: p); drawing = true }
        }
        let fade = 1 - Self.ease((pose.zoom - Self.highChase) / (0.8 - Self.highChase))
        if let sky = palette.sky, !ground.dim, let first = outline.first, let last = outline.last {
            // The sky: from the skyline up to the top of the view, lightest at the horizon.
            var above = Path()
            above.addLines([CGPoint(x: 0, y: 0), CGPoint(x: 0, y: first.y)] + outline + [CGPoint(x: size.width, y: last.y), CGPoint(x: size.width, y: 0)]); above.closeSubpath()
            let low = outline.map(\.y).max() ?? 0
            ctx.fill(above, with: .linearGradient(Gradient(colors: [palette.skyTop ?? palette.ground, sky.opacity(fade)]), startPoint: .zero, endPoint: CGPoint(x: 0, y: low)))
        }
        ctx.stroke(line, with: .color(palette.contour.opacity((palette.sky == nil ? 0.82 : 0.5) * fade)), style: StrokeStyle(lineWidth: 1.3, lineCap: .round, lineJoin: .round))
    }

    private func drawPaths(_ ctx: inout GraphicsContext, _ lens: Lens, _ size: CGSize) {
        guard !ground.paths.isEmpty else { return }
        let view = CGRect(origin: .zero, size: size).insetBy(dx: -1, dy: -1)
        var streets = Path(), trails = Path()
        for edge in ground.paths {
            guard let (p, q) = lens.clip(lens.see(edge.a), lens.see(edge.b)),
                  max(p.x, q.x) >= view.minX, min(p.x, q.x) <= view.maxX,
                  max(p.y, q.y) >= view.minY, min(p.y, q.y) <= view.maxY else { continue }
            // Canvas clips at its edge. Continue each run across its DEM samples to avoid visible seams.
            if edge.trail { if trails.currentPoint != p { trails.move(to: p) }; trails.addLine(to: q) }
            else { if streets.currentPoint != p { streets.move(to: p) }; streets.addLine(to: q) }
        }
        ctx.stroke(streets, with: .color(palette.street.opacity(ground.dim ? 0.28 : 0.7)), lineWidth: 1.2)
        ctx.stroke(trails, with: .color(palette.street.opacity(ground.dim ? 0.2 : 0.5)), lineWidth: 0.75)
    }

    /// The route: ahead of you bright and solid (glowing, or dark-edged on a pale ground), with arrowheads pointing the
    /// way along the next stretch; behind you dim and dashed; where a ridge hides it, faint and dotted (you still see
    /// where it goes). Wrist down: thin and dim.
    /// The route as a thin line lying on the ground: ahead of you solid (glowing at night) and drawn through smooth
    /// curves; behind you dim and dashed; where a ridge hides it, a faint solid line (you still see where it goes).
    private func drawRoute(_ ctx: inout GraphicsContext, _ lens: Lens, _ size: CGSize) {
        var ahead: [[CGPoint]] = [], behind = Path(), veiled = Path()
        let width = ground.dim ? 1.5 : palette.routeWidth, view = CGRect(origin: .zero, size: size).insetBy(dx: -40, dy: -40)
        /// Adds a leg to a line, carrying on from the last one where they meet (so dashes run on evenly).
        /// Far away many legs fall within a point of each other: those add nothing but work.
        func add(_ p: CGPoint, _ q: CGPoint, to path: inout Path) {
            guard let last = path.currentPoint, hypot(last.x - p.x, last.y - p.y) < 1.5 else { path.move(to: p); path.addLine(to: q); return }
            if hypot(last.x - q.x, last.y - q.y) >= 1 { path.addLine(to: q) }
        }
        for leg in ground.legs {
            // Only what is in view: a leg running off past the camera is cut at the view's edge.
            guard let (p, q) = lens.clip(lens.see(leg.a), lens.see(leg.b)).flatMap({ Self.trim($0.0, $0.1, to: view) }) else { continue }
            if leg.hidden { add(p, q, to: &veiled); continue }
            if leg.behind { add(p, q, to: &behind); continue }
            if let last = ahead.last?.last, hypot(last.x - p.x, last.y - p.y) < 1.5 {
                if hypot(last.x - q.x, last.y - q.y) >= 1 { ahead[ahead.count - 1].append(q) }
            } else { ahead.append([p, q]) }
        }
        let line = Self.smooth(ahead)
        ctx.stroke(veiled, with: .color(accent.opacity(0.28)), style: StrokeStyle(lineWidth: 1.2, lineCap: .round, lineJoin: .round))
        ctx.stroke(behind, with: .color(palette.past ?? accent.opacity(ground.dim ? 0.3 : 0.5)), style: StrokeStyle(lineWidth: 1.5, lineCap: .round, dash: [3, 4]))
        if let edge = palette.edge { ctx.stroke(line, with: .color(edge), style: StrokeStyle(lineWidth: width + 1.6, lineCap: .round, lineJoin: .round)) }
        else if !ground.dim, let glow = palette.glow {
            // A soft glow: the line blurred under itself.
            ctx.drawLayer { layer in
                layer.addFilter(.blur(radius: Self.routeHalo * 0.7))
                layer.stroke(line, with: .color((alert ?? glow).opacity(0.6)), style: StrokeStyle(lineWidth: width + 3, lineCap: .round, lineJoin: .round))
            }
        }
        else if !ground.dim && palette.glows { ctx.stroke(line, with: .color(accent.opacity(0.22)), style: StrokeStyle(lineWidth: Self.routeHalo, lineCap: .round, lineJoin: .round)) }
        ctx.stroke(line, with: .color(accent.opacity(ground.dim ? 0.6 : 1)), style: StrokeStyle(lineWidth: width, lineCap: .round, lineJoin: .round))
    }

    /// Runs of screen points as one path of smooth curves: through each point's midpoint with its neighbour, the point
    /// itself as the control (so a 20 m step along the ground no longer shows as a corner).
    static func smooth(_ runs: [[CGPoint]]) -> Path {
        var path = Path()
        for run in runs where run.count >= 2 {
            path.move(to: run[0])
            if run.count == 2 { path.addLine(to: run[1]); continue }
            for i in 1..<(run.count - 1) {
                let mid = CGPoint(x: (run[i].x + run[i + 1].x) / 2, y: (run[i].y + run[i + 1].y) / 2)
                path.addQuadCurve(to: mid, control: run[i])
            }
            path.addLine(to: run[run.count - 1])
        }
        return path
    }

    private func drawMarkers(_ ctx: inout GraphicsContext, _ lens: Lens, _ size: CGSize, _ insets: EdgeInsets) {
        let room = CGRect(x: insets.leading + 5, y: insets.top + 2, width: size.width - insets.leading - insets.trailing - 10,
                          height: size.height - insets.top - insets.bottom - 4)
        guard room.width > 50, room.height > 18 else { return }
        let me = lens.screen(lens.see(lens.you))
        var boxes = [CGRect(x: me.x - 7, y: me.y - 7, width: 14, height: 14)]
        // In the chase view only a pin where each waypoint is (the next one's name is in the waypoint pill); zoomed
        // out, names and heights too, with those off to the side pointed at.
        let named = pose.zoom >= Self.labelsFrom
        for marker in ground.markers where !named || marker.name != quiet {
            let cam = lens.see(marker.at)
            let visible = cam.d >= Self.near
            let p = visible ? lens.screen(cam) : CGPoint(x: cam.x < 0 ? room.minX : room.maxX, y: room.midY)
            guard named || visible && room.contains(p) else { continue }
            let side = p.x < room.minX || !visible && cam.x < 0 ? "‹ " : p.x > room.maxX || !visible ? "› " : ""
            let height = marker.elevation.map { " " + String(Int(((metric ? $0 : $0 / 0.3048)).rounded())) + (metric ? " m" : " ft") } ?? ""
            let name = (marker.name.isEmpty ? "Waypoint" : marker.name).uppercased()
            let short = name.count > 18 ? String(name.prefix(17)) + "…" : name
            // A small peak pin and the name as map type: no box, a halo in the ground's colour, the lines still show.
            let text = named ? side + "▲ " + short + height : "▲"
            let label = ctx.resolve(Text(text).font(.system(size: 9, weight: .bold, design: .monospaced)).foregroundColor(palette.ink))
            let halo = ctx.resolve(Text(text).font(.system(size: 9, weight: .bold, design: .monospaced)).foregroundColor(palette.ground))
            let measured = label.measure(in: size), w = min(room.width, measured.width + 2), h = measured.height + 1
            let x = min(room.maxX - w, max(room.minX, p.x - 5))
            let y = min(room.maxY - h, max(room.minY, p.y - h - 2))
            let locations = [y, y + h + 3, y - h - 3, room.minY, room.maxY - h]
            guard let box = locations.map({ CGRect(x: x, y: $0, width: w, height: h) })
                .first(where: { box in room.contains(box) && !boxes.contains(where: { $0.intersects(box) }) }) else { continue }
            let inside = box.insetBy(dx: 1, dy: 0.5)
            for (dx, dy) in [(-1.0, 0.0), (1, 0), (0, -1), (0, 1), (-1, -1), (1, 1), (-1, 1), (1, -1)] {
                ctx.draw(halo, in: inside.offsetBy(dx: dx, dy: dy))
            }
            ctx.draw(label, in: inside)
            boxes.append(box.insetBy(dx: -2, dy: -2))
        }
    }

    /// The part of a segment inside a rectangle (Liang–Barsky), nil if none.
    private static func trim(_ p: CGPoint, _ q: CGPoint, to r: CGRect) -> (CGPoint, CGPoint)? {
        let dx = q.x - p.x, dy = q.y - p.y
        var t0 = 0.0, t1 = 1.0
        for (step, room) in [(-dx, p.x - r.minX), (dx, r.maxX - p.x), (-dy, p.y - r.minY), (dy, r.maxY - p.y)] {
            if step == 0 { if room < 0 { return nil } } else if step < 0 { t0 = max(t0, room / step) } else { t1 = min(t1, room / step) }
        }
        return t0 <= t1 ? (CGPoint(x: p.x + dx * t0, y: p.y + dy * t0), CGPoint(x: p.x + dx * t1, y: p.y + dy * t1)) : nil
    }

    /// You: a dot lying on the ground with a beam the way you face (which need not be the camera's way), sized in
    /// points (as big on screen however far away the camera is), with a dark edge. Wrist down: dimmer.
    private func drawYou(_ ctx: inout GraphicsContext, _ lens: Lens) {
        let you = lens.see(lens.you), me = lens.screen(you), unit = you.d / lens.f
        let facing = (pose.heading ?? pose.yaw) * .pi / 180, sinH = sin(facing), cosH = cos(facing)
        /// A point level with you, `out` points' worth away at `angle` to the right of the way you face.
        func point(_ out: Double, _ angle: Double) -> CGPoint {
            let side = out * sin(angle) * unit, ahead = out * cos(angle) * unit
            return lens.screen(lens.see(Spot(e: lens.you.e + side * cosH + ahead * sinH, n: lens.you.n + ahead * cosH - side * sinH, z: lens.you.z)))
        }
        /// A shape lying on the ground round you, seen by the camera: as drawn from above, foreshortened in the chase
        /// view (the camera's own perspective), but never flatter than `Self.puckFlat` of its width, so it still reads at
        /// the chase camera's low angle. `outline` is (distance out, angle right of the way you face) pairs.
        func flat(_ outline: [(Double, Double)], across radius: Double) -> Path {
            let ring = stride(from: 0.0, to: 2 * .pi, by: .pi / 12).map { point(radius, $0) }
            let shape = outline.map { point($0.0, $0.1) }
            guard (ring + shape).allSatisfy({ $0.x.isFinite && $0.y.isFinite }) else { return Path(ellipseIn: CGRect(x: me.x - radius, y: me.y - radius, width: 2 * radius, height: 2 * radius)) }
            let xs = ring.map(\.x), ys = ring.map(\.y), width = max(xs.max()! - xs.min()!, 1), height = ys.max()! - ys.min()!
            let k = 2 * radius / width, lift = max(1, Self.puckFlat * width / max(height, 0.001))
            var path = Path()
            path.addLines(shape.map { CGPoint(x: me.x + ($0.x - me.x) * k, y: me.y + ($0.y - me.y) * k * lift) }); path.closeSubpath()
            return path
        }
        // A dot with a beam the way you face. Both lie on the ground, so the beam's angle on screen is the camera's
        // view of your heading: straight up when you face the way it looks, swinging and foreshortening as you turn.
        let r = Self.dot, spread = Self.beamSpread, reach = r * Self.beamReach
        let arc = stride(from: -spread, through: spread, by: spread / 6).map { (reach, $0) }
        let beam = flat([(r * 0.6, -spread)] + arc + [(r * 0.6, spread)], across: r)
        let strength = ground.dim ? 0.4 : 0.72
        ctx.fill(beam, with: .radialGradient(Gradient(colors: [palette.dot.opacity(strength), palette.dot.opacity(0)]),
                                             center: me, startRadius: r * 0.6, endRadius: reach))
        let dot = flat(stride(from: 0.0, to: 2 * .pi, by: .pi / 12).map { (r, $0) }, across: r)
        ctx.stroke(dot, with: .color(palette.rim), style: StrokeStyle(lineWidth: 2.4))
        ctx.fill(dot, with: .color(palette.dot.opacity(ground.dim ? 0.75 : 1)))
    }
}

/// A heading tape across the top, lined up with the view below it: a bearing sits above the ground that lies that way.
/// Ticks every 5°, names every 15° when space permits (N, NE, E… at the eighths), the camera's bearing over the marker in the middle.
/// No heading (no GPS fix yet): an empty tape.
struct CompassTape: View {
    static let height = 28.0
    let heading: Double?
    var palette = Wireframe.Palette.night
    /// The map lens in display points. Scene padding narrows the tape but does not change the projection.
    var focalLength: Double?
    var body: some View {
        Canvas { ctx, size in
            let glow = palette.text, mid = size.width / 2, f = max(1, focalLength ?? size.width * Wireframe.zoom), edge = 20.0, base = size.height - 6.5
            var ticks = Path()
            if let heading {
                let span = atan((mid - edge) / f) * 180 / .pi, tick = 5.0, named = 15, eighth = 45
                // The closest two labels straddle the optical centre. Keep at least 20 pt between them.
                let labelStep = [15, 45, 90].first { 2 * f * tan(Double($0) * .pi / 360) >= 20 } ?? 180
                var d = ((heading - span) / tick).rounded(.up) * tick
                while d <= heading + span {
                    let x = mid + f * tan((d - heading) * .pi / 180), deg = (Int(d) % 360 + 360) % 360, major = deg % named == 0, compass = deg % eighth == 0
                    if x > edge, x < size.width - edge {
                        ticks.move(to: CGPoint(x: x, y: base - (major ? 6 : 3))); ticks.addLine(to: CGPoint(x: x, y: base))
                        if deg % labelStep == 0 {
                            let name = compass ? ["N", "NE", "E", "SE", "S", "SW", "W", "NW"][deg / eighth] : String(format: "%03d", deg)
                            ctx.draw(Text(name).font(.system(size: compass ? 10 : 8.5, weight: compass ? .bold : .medium, design: .monospaced)).foregroundColor(glow.opacity(compass || !palette.glows ? 1 : 0.8)), at: CGPoint(x: x, y: 6))
                        }
                    }
                    d += tick
                }
            }
            ticks.move(to: CGPoint(x: edge, y: base)); ticks.addLine(to: CGPoint(x: size.width - edge, y: base))
            ctx.stroke(ticks, with: .color(glow.opacity(palette.glows ? 0.7 : 1)), lineWidth: 0.8)
            var marker = Path()
            marker.move(to: CGPoint(x: mid - 3.5, y: base + 6)); marker.addLine(to: CGPoint(x: mid + 3.5, y: base + 6)); marker.addLine(to: CGPoint(x: mid, y: base + 1)); marker.closeSubpath()
            ctx.fill(marker, with: .color(glow))
        }
        .frame(height: Self.height)
        .accessibilityLabel(heading.map { "Looking \((Int($0.rounded()) % 360 + 360) % 360) degrees" } ?? "No heading yet")
    }
}

#if DEBUG
/// Preview ground: rolling hills on a 64×64 grid over ~4 km and a route winding up a valley.
private enum Sample {
    static let grid: TerrainGrid = {
        let cols = 64, rows = 64
        let heights = (0..<rows).flatMap { r in (0..<cols).map { c in
            let x = Double(c) / 8, y = Double(r) / 8
            return Int(600 + 130 * sin(x * 1.3) * cos(y * 1.1) + 90 * sin(x * 0.6 + y * 0.9) + 45 * cos(x * 2.7 - y * 1.9))
        } }
        return TerrainGrid(west: -118.29, south: 34.12, east: -118.25, north: 34.156, cols: cols, rows: rows, heights: heights)
    }()
    static let route = (0...60).map { i in CLLocationCoordinate2D(latitude: 34.126 + Double(i) * 0.0004, longitude: -118.27 + 0.003 * sin(Double(i) / 7)) }
    /// You a fifth of the way along, the camera looking north-north-east.
    @MainActor static func view(heading: Double? = nil, heights: Bool = true, dim: Bool = false, palette: Wireframe.Palette = .night) -> some View {
        let pose = Wireframe.Pose(here: route[12], yaw: 15, heading: heading)
        let ground = Wireframe.Ground(grid: heights ? grid : nil, contours: heights ? Contours(grid, metric: true) : nil, route: route, pose: pose, altitude: 300, dim: dim)
        return Canvas { ctx, size in Wireframe(ground: ground, pose: pose, palette: palette).draw(&ctx, size) }.background(palette.ground).frame(width: 205, height: 215)
    }
}

#Preview("Terrain") { Sample.view() }
// A GPS course 60° to the right of the camera: the headlight turns, the view does not.
#Preview("Heading 60° off the camera") { Sample.view(heading: 75) }
#Preview("Dimmed (wrist down)") { Sample.view(dim: true) }
#Preview("Daylight") { Sample.view(palette: .day) }
#Preview("No heights: flat grid") { Sample.view(heights: false) }
#endif
