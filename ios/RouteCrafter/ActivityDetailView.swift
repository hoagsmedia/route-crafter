import SwiftUI
import MapKit
import Charts

/// One hike, opened from Activities: the track on a terrain map, where it stands, its numbers and its height profile,
/// with Save to Apple Health and Export (GPX).
struct ActivityDetailView: View {
    var elevationStore: Store?
    let hike: RouteDocument
    /// "Synced" or "Local", as the list says it.
    let synced: Bool
    let savedToHealth: Bool
    /// Saves the workout and its route to Apple Health; nil when that does not apply (not an iPhone recording).
    let saveToHealth: (() -> Void)?
    /// Uploads a hike that is only on this iPhone (the badge's tap); nil once it is on the server.
    let sync: (() -> Void)?
    /// Metres along the hike being read on the chart (and marked on the map), while a finger is on the chart.
    @State private var picked: Double?
    @State private var showPace = false
    init(hike: RouteDocument, elevationStore: Store? = nil, synced: Bool, savedToHealth: Bool, saveToHealth: (() -> Void)?, sync: (() -> Void)? = nil, picked: Double? = nil, showPace: Bool = false) {
        self.elevationStore = elevationStore
        self.hike = hike; self.synced = synced; self.savedToHealth = savedToHealth; self.saveToHealth = saveToHealth; self.sync = sync
        _picked = State(initialValue: picked); _showPace = State(initialValue: showPace)
    }

    private var points: [RoutePoint] { hike.points }
    private var source: String { hike.source == "healthkit" ? "Apple Health" : hike.source == "ios" ? "recorded on iPhone" : (hike.source ?? "hike") }
    private static func date(_ s: String?) -> Date? { s.flatMap(TrackTime.parse) }
    private var started: Date? { Self.date(hike.startedAt) }
    /// Moving time: from start to end, less the pauses.
    private var duration: TimeInterval? {
        guard let start = started, let end = Self.date(hike.endedAt) else { return nil }
        return hike.elapsed(since: start, at: end)
    }
    struct Sample { var along: Double, altitude: Double, coordinate: CLLocationCoordinate2D, time: Date?, segment: Int }
    private final class Entry {
        let hike: RouteDocument, replay: Replay
        init(_ hike: RouteDocument) { self.hike = hike; self.replay = Replay(hike) }
    }
    nonisolated(unsafe) private static let replayCache: NSCache<NSString, Entry> = {
        let cache = NSCache<NSString, Entry>()
        cache.countLimit = 12
        return cache
    }()
    private nonisolated static func cachedReplay(_ hike: RouteDocument) -> Replay {
        let key = (hike.recordedBy ?? "") + "/" + hike.id
        if let entry = replayCache.object(forKey: key as NSString),
           entry.hike.points == hike.points, entry.hike.pauses == hike.pauses,
           entry.hike.elevationSource == hike.elevationSource { return entry.replay }
        let entry = Entry(hike)
        replayCache.setObject(entry, forKey: key as NSString)
        return entry.replay
    }
    private struct Replay {
        var profile: [Sample] = []
        var high: Double?
        var climb = 0.0
        init() {}
        init(_ hike: RouteDocument) {
            var all: [Sample] = []
            let track = hike.measuredTrack(with: hike.pauses ?? []) { point, along, segment in
                if let altitude = point.altitude {
                    all.append(Sample(along: along, altitude: altitude, coordinate: point.coordinate, time: point.time.flatMap(TrackTime.parse), segment: segment))
                }
            }
            high = all.map(\.altitude).max()
            climb = track.climb.total
            let step = max(1, all.count / 400)
            profile = all.enumerated().compactMap { i, sample in
                i % step == 0 || i == all.count-1 || all[i-1].segment != sample.segment || all[i+1].segment != sample.segment ? sample : nil
            }
        }
    }
    @State private var replay = Replay()
    private var profile: [Sample] { replay.profile }
    /// The sample nearest `metres` along the hike.
    private static func sample(_ data: [Sample], at metres: Double) -> Sample? { data.min { abs($0.along - metres) < abs($1.along - metres) } }
    /// Height (m) at `metres` along, between samples.
    private static func height(_ data: [Sample], at metres: Double) -> Double? {
        guard let i = data.firstIndex(where: { $0.along >= metres }) else { return data.last?.altitude }
        guard i > 0 else { return data.first?.altitude }
        let a = data[i - 1], b = data[i], t = b.along > a.along ? (metres - a.along) / (b.along - a.along) : 0
        return a.altitude + (b.altitude - a.altitude) * t
    }
    /// Grade (%) over 40 m either side: steady enough to read, short enough to show a switchback's pitch.
    private static func grade(_ data: [Sample], at metres: Double) -> Double? {
        guard let segment = sample(data, at: metres)?.segment else { return nil }
        let data = data.filter { $0.segment == segment }
        let lo = max(data.first?.along ?? 0, metres - 40), hi = min(data.last?.along ?? 0, metres + 40)
        guard hi - lo > 20, let a = height(data, at: lo), let b = height(data, at: hi) else { return nil }
        return (b - a) / (hi - lo) * 100
    }
    /// Seconds per metre over 150 m either side (a recorded hike); nil without times or while standing still.
    private static func pace(_ data: [Sample], at metres: Double) -> Double? {
        let segment = sample(data, at: metres)?.segment
        let window = data.filter { $0.segment == segment && abs($0.along - metres) <= 150 }
        guard let a = window.first, let b = window.last, let t0 = a.time, let t1 = b.time, b.along - a.along > 50 else { return nil }
        let pace = t1.timeIntervalSince(t0) / (b.along - a.along)
        return pace > 0 && pace < 6 ? pace : nil  // slower than 6 s/m (~2.7 h/mi) is a stop, not a pace
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                hero
                header.padding(.horizontal)
                stats.padding(.horizontal)
                if profile.count > 1 { chart.padding(.horizontal) }
                actions.padding(.horizontal).padding(.bottom, 24)
            }
        }
        .background(Color.paper)
        .task(id: [hike.id, hike.updatedAt ?? "", hike.endedAt ?? "", String(hike.points.count), String(hike.distance)]) {
            let resolved = (try? await elevationStore?.withElevation(hike)) ?? hike
            let result = await Task.detached(priority: .userInitiated) { Self.cachedReplay(resolved) }.value
            if !Task.isCancelled { replay = result }
        }
        .navigationTitle(hike.name).navigationBarTitleDisplayMode(.inline)
    }

    private var hero: some View {
        Map(initialPosition: .automatic, interactionModes: [.pan, .zoom, .rotate, .pitch]) {
            MapPolyline(coordinates: points.map(\.coordinate)).stroke(Color.go, lineWidth: 4)
            if let first = points.first { Annotation("Start", coordinate: first.coordinate) { marker("figure.hiking", .go) } }
            if let last = points.last, points.count > 1 { Annotation("End", coordinate: last.coordinate) { marker("flag.checkered", .red) } }
            // Where the finger is on the chart, on the map.
            if let picked, let here = Self.sample(profile, at: picked) {
                Annotation("", coordinate: here.coordinate) {
                    Circle().fill(Color.go).frame(width: 16, height: 16).overlay(Circle().stroke(.white, lineWidth: 3)).shadow(color: .black.opacity(0.3), radius: 3)
                }
            }
        }
        .mapStyle(.standard(elevation: .realistic, pointsOfInterest: .excludingAll))
        .frame(height: 300)
        .overlay(alignment: .topTrailing) {
            ShareLink(item: GPXFile(route: hike), preview: SharePreview(hike.name)) {
                Image(systemName: "square.and.arrow.up").font(.body.weight(.semibold)).frame(width: 44, height: 44)
                    .background(.regularMaterial, in: Circle()).shadow(color: .black.opacity(0.15), radius: 6, y: 2)
            }
            .accessibilityLabel("Share GPX").padding(12)
        }
    }
    private func marker(_ symbol: String, _ tint: Color) -> some View {
        Image(systemName: symbol).font(.caption.weight(.bold)).foregroundStyle(.white).padding(7).background(tint, in: Circle())
            .overlay(Circle().stroke(.white, lineWidth: 2))
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(hike.name).font(.title2.weight(.bold)).lineLimit(3)
            HStack(spacing: 6) {
                if let sync, !synced {
                    Button(action: sync) { HStack(spacing: 4) { SyncBadge(synced: false); Image(systemName: "arrow.clockwise").font(.caption.weight(.semibold)) } }
                        .buttonStyle(.plain).foregroundStyle(Color.appTint).accessibilityHint("Uploads it to your server")
                } else { SyncBadge(synced: synced) }
                Text([source, hike.elevationSource == "barometer" ? "Barometric elevation" : "Terrain elevation", started?.formatted(date: .abbreviated, time: .omitted)].compactMap { $0 }.joined(separator: " · "))
                    .font(.subheadline).foregroundStyle(.secondary).lineLimit(1).minimumScaleFactor(0.8)
            }
        }
    }

    private var stats: some View {
        HStack(spacing: 0) {
            stat("Distance", HikeUnits.distanceText(hike.distance))
            stat("Duration", duration.map { Duration.seconds($0).formatted(.units(allowed: [.hours, .minutes], width: .narrow)) })
            stat("Climb", replay.high == nil ? nil : "+" + HikeUnits.elevationText(replay.climb))
            stat("Highest", replay.high.map(HikeUnits.elevationText))
        }
        .padding(.vertical, 12).background(Color(.secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 16))
    }
    /// A number with its name under it; a figure the hike has no data for is left out (an empty column).
    private func stat(_ name: String, _ value: String?) -> some View {
        VStack(spacing: 2) {
            Text(value ?? " ").font(.headline.monospacedDigit()).lineLimit(1).minimumScaleFactor(0.6)
            Text(name).font(.caption).foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity).opacity(value == nil ? 0 : 1)
        .accessibilityElement(children: .combine)
    }

    /// Height along the hike, in your units; drag across it to read height, distance, grade and pace there, with the
    /// spot marked on the map above. Pace can be laid behind it as a dashed line (a recorded hike).
    private var chart: some View {
        let metric = UnitsChoice.metric, up = metric ? 1.0 : 1 / 0.3048, along = metric ? 1000.0 : 1609.344
        let samples = profile, data = samples.map { (x: $0.along / along, y: $0.altitude * up) }
        let low = data.map(\.y).min() ?? 0, high = data.map(\.y).max() ?? 0, span = max(high - low, 30)
        let paces = samples.map { Self.pace(samples, at: $0.along) }, timed = paces.contains { $0 != nil }
        // Pace drawn in the chart's height range, slow up high: it reads like effort, alongside the climb.
        // Scaled to the middle 90% of paces: a few stops or a sprint must not flatten the rest of the line.
        let sorted = paces.compactMap { $0 }.sorted(), pct = { (q: Double) in sorted.isEmpty ? 0 : sorted[min(sorted.count - 1, Int(Double(sorted.count - 1) * q))] }
        let paceRange = (pct(0.05), pct(0.95))
        let paceY = { (p: Double) in low + span * 0.1 + (min(max(p, paceRange.0), paceRange.1) - paceRange.0) / max(paceRange.1 - paceRange.0, 0.01) * span * 0.8 }
        let near = picked.flatMap { m in Self.sample(samples, at: m) }
        let height = { (y: Double) in "\(Int(y.rounded()).formatted()) \(metric ? "m" : "ft")" }
        let distance = { (x: Double) in "\(x.formatted(.number.precision(.fractionLength(x < 10 ? 1 : 0)))) \(metric ? "km" : "mi")" }
        let paceText = { (p: Double) -> String in let s = Int((p * along).rounded()); return "\(s / 60)′\(String(format: "%02d", s % 60))″/\(metric ? "km" : "mi")" }
        return VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("Elevation").font(.headline)
                Spacer()
                if timed {
                    Button { showPace.toggle() } label: { Label("Pace", systemImage: "figure.walk").font(.footnote.weight(.semibold)) }
                        .buttonStyle(CompactCapsuleButtonStyle(tint: showPace ? .orange : .secondary))
                        .accessibilityAddTraits(showPace ? .isSelected : [])
                }
            }
            Chart {
                ForEach(data.indices, id: \.self) { i in
                    AreaMark(x: .value("Distance", data[i].x), yStart: .value("Base", low), yEnd: .value("Height", data[i].y), series: .value("Segment", samples[i].segment))
                        .foregroundStyle(Color.go.opacity(0.18))
                    LineMark(x: .value("Distance", data[i].x), y: .value("Height", data[i].y), series: .value("Segment", samples[i].segment)).foregroundStyle(Color.go)
                }
                if showPace {
                    ForEach(data.indices, id: \.self) { i in
                        if let p = paces[i] {
                            LineMark(x: .value("Distance", data[i].x), y: .value("Pace", paceY(p)), series: .value("Line", "Pace-\(samples[i].segment)"))
                                .foregroundStyle(Color.orange.opacity(0.8)).lineStyle(StrokeStyle(lineWidth: 1.5, dash: [4, 3]))
                        }
                    }
                }
                if let near {
                    let x = near.along / along, y = near.altitude * up
                    RuleMark(x: .value("Distance", x)).foregroundStyle(Color.secondary.opacity(0.6))
                    PointMark(x: .value("Distance", x), y: .value("Height", y)).foregroundStyle(Color.go).symbolSize(60)
                        .annotation(position: .top, spacing: 6, overflowResolution: .init(x: .fit(to: .chart), y: .fit(to: .chart))) {
                            VStack(spacing: 1) {
                                Text("\(height(y)) · \(distance(x))")
                                let extra = [Self.grade(samples, at: near.along).map { "\(Int($0.rounded()))% grade" }, Self.pace(samples, at: near.along).map(paceText)].compactMap { $0 }
                                if !extra.isEmpty { Text(extra.joined(separator: " · ")).foregroundStyle(.secondary) }
                            }
                            .font(.caption.weight(.semibold).monospacedDigit()).foregroundStyle(.primary)
                            .padding(.horizontal, 8).padding(.vertical, 4)
                            .background(Color(.systemBackground), in: RoundedRectangle(cornerRadius: 10)).shadow(color: .black.opacity(0.15), radius: 3, y: 1)
                        }
                }
            }
            .chartXScale(domain: 0...(max(0.001, hike.distance / along)))
            .chartYScale(domain: low...(low + span))
            .chartXAxis { AxisMarks(values: .automatic(desiredCount: 4)) { v in AxisGridLine(); AxisValueLabel { if let x = v.as(Double.self) { Text(distance(x)) } } } }
            .chartYAxis { AxisMarks(values: .automatic(desiredCount: 3)) { v in AxisGridLine(); AxisValueLabel { if let y = v.as(Double.self) { Text(height(y)) } } } }
            .chartXSelection(value: Binding(get: { picked.map { $0 / along } }, set: { picked = $0.map { $0 * along } }))
            .frame(height: 170)
            .accessibilityLabel("Elevation profile, from \(height(low)) to \(height(high))")
            if showPace { Text("Dashed: pace (higher is slower)").font(.caption).foregroundStyle(.secondary) }
        }
        .padding(14).background(Color(.secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 16))
    }

    private var actions: some View {
        VStack(spacing: 10) {
            if let saveToHealth, !savedToHealth {
                Button(action: saveToHealth) { Label("Save to Apple Health", systemImage: "heart.fill").frame(maxWidth: .infinity) }
                    .buttonStyle(.borderedProminent).tint(.pink).controlSize(.large)
            } else if savedToHealth {
                Label("Saved in Apple Health", systemImage: "heart.fill").font(.subheadline.weight(.medium)).foregroundStyle(.pink).frame(maxWidth: .infinity)
            }
            ShareLink(item: GPXFile(route: hike), preview: SharePreview(hike.name)) { Label("Export Data", systemImage: "square.and.arrow.down").frame(maxWidth: .infinity) }
                .buttonStyle(.bordered).tint(.appTint).controlSize(.large)
        }
    }
}

/// "✓ Synced" (on your server) or "• Local" (only on this iPhone).
struct SyncBadge: View {
    let synced: Bool
    var body: some View {
        HStack(spacing: 3) {
            if synced { Image(systemName: "checkmark.circle.fill").foregroundStyle(.green) } else { Circle().fill(.secondary).frame(width: 6, height: 6) }
            Text(synced ? "Synced" : "Local")
        }
        .font(.subheadline.weight(.medium)).foregroundStyle(synced ? Color.primary : Color.secondary)
        .accessibilityElement(children: .combine)
    }
}

#if DEBUG
/// A sample hike for previews: up Devils Slide to San Jacinto Peak, about 7 mi and 4,300 ft of climb.
let previewHike: RouteDocument = {
    let track: [(Double, Double, Double)] = [
        (33.76550,-116.68407,1975), (33.76697,-116.68551,1995), (33.76939,-116.68507,2012), (33.77061,-116.68342,2029), (33.77031,-116.68292,2044), (33.77158,-116.68142,2059),
        (33.77352,-116.68142,2072), (33.77466,-116.67956,2084), (33.77616,-116.67920,2096), (33.77782,-116.68028,2106), (33.77716,-116.67932,2115), (33.77585,-116.67803,2122),
        (33.77420,-116.67749,2129), (33.77411,-116.67693,2136), (33.77476,-116.67667,2141), (33.77519,-116.67622,2147), (33.77384,-116.67529,2152), (33.77458,-116.67314,2157),
        (33.77547,-116.67288,2162), (33.77569,-116.67345,2168), (33.77601,-116.67375,2174), (33.77675,-116.67356,2181), (33.77698,-116.67379,2189), (33.77726,-116.67369,2197),
        (33.77753,-116.67363,2207), (33.77748,-116.67418,2217), (33.77805,-116.67353,2229), (33.77821,-116.67393,2241), (33.77872,-116.67283,2254), (33.77914,-116.67191,2268),
        (33.77944,-116.67181,2282), (33.77969,-116.67192,2296), (33.77957,-116.67357,2311), (33.77979,-116.67333,2325), (33.77988,-116.67342,2339), (33.78029,-116.67381,2352),
        (33.78039,-116.67331,2365), (33.78058,-116.67281,2377), (33.78093,-116.67302,2387), (33.78124,-116.67340,2397), (33.78142,-116.67316,2406), (33.78203,-116.67306,2414),
        (33.78233,-116.67328,2421), (33.78272,-116.67355,2427), (33.78335,-116.67386,2433), (33.78378,-116.67407,2437), (33.78433,-116.67469,2442), (33.78484,-116.67434,2446),
        (33.78543,-116.67370,2450), (33.78602,-116.67421,2454), (33.78673,-116.67513,2458), (33.78755,-116.67631,2464), (33.78830,-116.67731,2469), (33.78956,-116.67786,2476),
        (33.79016,-116.67943,2483), (33.79050,-116.68064,2492), (33.79160,-116.68107,2501), (33.79218,-116.68075,2511), (33.79273,-116.68027,2523), (33.79305,-116.67952,2535),
        (33.79351,-116.67899,2547), (33.79423,-116.67845,2561), (33.79509,-116.67807,2574), (33.79643,-116.67627,2588), (33.79695,-116.67533,2602), (33.79710,-116.67570,2615),
        (33.79750,-116.67492,2628), (33.79758,-116.67574,2640), (33.79798,-116.67527,2652), (33.79858,-116.67476,2663), (33.79924,-116.67446,2673), (33.79973,-116.67463,2681),
        (33.80067,-116.67503,2689), (33.80130,-116.67512,2696), (33.80172,-116.67508,2702), (33.80191,-116.67509,2707), (33.80224,-116.67513,2712), (33.80247,-116.67518,2716),
        (33.80262,-116.67515,2719), (33.80287,-116.67514,2723), (33.80311,-116.67508,2727), (33.80332,-116.67511,2731), (33.80339,-116.67508,2735), (33.80353,-116.67501,2740),
        (33.80365,-116.67492,2746), (33.80374,-116.67486,2752), (33.80394,-116.67478,2760), (33.80429,-116.67462,2768), (33.80445,-116.67452,2778), (33.80458,-116.67454,2789),
        (33.80495,-116.67437,2800), (33.80521,-116.67424,2812), (33.80537,-116.67419,2825), (33.80553,-116.67412,2838), (33.80581,-116.67411,2851), (33.80610,-116.67406,2864),
        (33.80644,-116.67404,2878), (33.80678,-116.67395,2891), (33.80706,-116.67393,2903), (33.80747,-116.67405,2915), (33.80783,-116.67424,2925), (33.80812,-116.67466,2935),
        (33.80809,-116.67503,2944), (33.80831,-116.67521,2952), (33.80850,-116.67542,2959), (33.80864,-116.67578,2965), (33.80884,-116.67588,2970), (33.80910,-116.67590,2975),
        (33.80931,-116.67604,2979), (33.80961,-116.67607,2982), (33.80968,-116.67612,2985), (33.80970,-116.67628,2989), (33.80975,-116.67658,2992), (33.80979,-116.67670,2996),
        (33.80974,-116.67687,3001), (33.80969,-116.67696,3006), (33.80965,-116.67702,3012), (33.80959,-116.67720,3019), (33.80980,-116.67735,3027), (33.80998,-116.67716,3035),
        (33.81017,-116.67701,3045), (33.81040,-116.67691,3056), (33.81056,-116.67675,3068), (33.81069,-116.67668,3080), (33.81079,-116.67667,3093), (33.81100,-116.67653,3106),
        (33.81117,-116.67652,3119), (33.81131,-116.67649,3132), (33.81140,-116.67648,3145), (33.81152,-116.67647,3157), (33.81164,-116.67642,3169), (33.81172,-116.67637,3180),
        (33.81191,-116.67633,3190), (33.81206,-116.67626,3199), (33.81217,-116.67621,3207), (33.81233,-116.67616,3214), (33.81257,-116.67615,3220), (33.81280,-116.67606,3226),
        (33.81299,-116.67596,3230), (33.81316,-116.67588,3234), (33.81338,-116.67582,3237), (33.81370,-116.67571,3241), (33.81409,-116.67551,3244), (33.81433,-116.67526,3247),
        (33.81444,-116.67510,3250), (33.81460,-116.67496,3254), (33.81487,-116.67468,3259), (33.81503,-116.67456,3264), (33.81504,-116.67466,3271),
    ]
    let start = Date(timeIntervalSince1970: 1_795_965_000)
    let iso = ISO8601DateFormatter()
    var hike = RouteDocument(id: "preview", name: "San Jacinto Peak via Devils Slide", points: track.enumerated().map { i, p in
        RoutePoint(lat: p.0, lng: p.1, altitude: p.2, time: iso.string(from: start.addingTimeInterval(Double(i) * 115)))
    })
    hike.distance = hike.trackDistance(with: [])
    hike.startedAt = hike.points.first?.time; hike.endedAt = hike.points.last?.time; hike.source = "ios"
    return hike
}()
#Preview("Detail") { NavigationStack { ActivityDetailView(hike: previewHike, synced: true, savedToHealth: false, saveToHealth: {}) } }
#Preview("Chart scrub") { NavigationStack { ActivityDetailView(hike: previewHike, synced: true, savedToHealth: false, saveToHealth: {}, picked: 6_200, showPace: true) } }
#endif
