import CoreLocation

struct Checkpoint: Codable, Hashable {
    var lat: Double
    var lng: Double
    var coordinate: CLLocationCoordinate2D { .init(latitude: lat, longitude: lng) }
    var name: String
}
/// A planned route as the iPhone sends it to the Watch: just enough to follow it (name and a thinned line).
struct WatchRoute: Codable, Identifiable, Hashable {
    var id: String
    var name: String
    var startTime: Date?
    var outAndBack: Bool
    /// [lat, lng] pairs.
    var points: [[Double]]
    /// An out & back's turnaround [lat, lng], kept exactly (simplifying the line could move its middle point).
    var turnaround: [Double]?
    /// Ground heights around the route, for the Watch's wireframe terrain (nil until the iPhone has fetched them).
    var terrain: TerrainGrid?
    var profile: RouteProfile?
    var checkpoints: [Checkpoint] = []
    /// Route length in metres.
    var length: Double? { RouteLine(coordinates)?.length }
    var coordinates: [CLLocationCoordinate2D] { points.compactMap(Self.coordinate) }

    func samePath(as other: WatchRoute) -> Bool {
        id == other.id && points == other.points && outAndBack == other.outAndBack && turnaround == other.turnaround
    }

    static func coordinate(_ pair: [Double]) -> CLLocationCoordinate2D? {
        guard pair.count == 2 else { return nil }
        let c = CLLocationCoordinate2D(latitude: pair[0], longitude: pair[1])
        return CLLocationCoordinate2DIsValid(c) ? c : nil
    }
}

extension WatchRoute {
    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        id = try fields.decode(String.self, forKey: .id)
        name = try fields.decode(String.self, forKey: .name)
        startTime = try fields.decodeIfPresent(Date.self, forKey: .startTime)
        outAndBack = try fields.decode(Bool.self, forKey: .outAndBack)
        points = try fields.decode([[Double]].self, forKey: .points)
        let line = coordinates
        guard !id.isEmpty, line.count == points.count, RouteLine(line) != nil else {
            throw DecodingError.dataCorruptedError(forKey: .points, in: fields, debugDescription: "Invalid route line")
        }
        turnaround = try? fields.decode([Double].self, forKey: .turnaround)
        checkpoints = (try? fields.decode([Checkpoint].self, forKey: .checkpoints))?.filter { CLLocationCoordinate2DIsValid($0.coordinate) } ?? []
        profile = try? fields.decode(RouteProfile.self, forKey: .profile)
        terrain = try? fields.decode(TerrainGrid.self, forKey: .terrain)
    }
}

/// The weather where a hike started (your server's forecast: NWS or Open-Meteo), for the workout in Apple Health,
/// which Fitness shows as Weather and Humidity. Asked once near the start; nil when it could not be had.
struct HikeWeather: Codable, Equatable {
    var celsius: Double
    /// Relative humidity, 0–100 %.
    var humidity: Double?
    /// From /api/weather's `current` block.
    init?(current: [String: Any]?) {
        guard let t = current?["temperature_2m"] as? Double, t.isFinite, (-80...70).contains(t) else { return nil }
        celsius = t
        humidity = (current?["relative_humidity_2m"] as? Double).flatMap { (0...100).contains($0) ? $0 : nil }
    }
}

/// Workout metadata keys the Watch sets, so the iPhone's Apple Health import can name the hike after its route.
enum WatchMetadata {
    static let elevationSource = "RouteCrafterElevationSource"
    static let fixCount = "RouteCrafterFixCount"
    static let watchTrack = "RouteCrafterWatchTrackID", recoveredRoute = "RouteCrafterRecoveredRoute"
    static let session = "RouteCrafterWorkoutSessionUUID", phoneSession = "RouteCrafterPhoneSessionUUID"
    static let routeId = "RouteCrafterRouteID", routeName = "RouteCrafterRouteName"
}

/// The wire format is an array. Grid copies share its immutable geometry and its precomputed hash.
final class TerrainPaths: Codable, Hashable {
    struct Way: Codable, Hashable { let k: Int, p: [Double] }
    let ways: [Way]
    private let fingerprint: Int
    init(from decoder: Decoder) throws {
        var list = try decoder.unkeyedContainer(), ways: [Way] = [], remaining = 40_000
        while !list.isAtEnd {
            let way = try list.decode(Way.self)
            guard (0...1).contains(way.k), way.p.count >= 4, way.p.count.isMultiple(of: 2), way.p.count / 2 <= remaining else {
                throw DecodingError.dataCorruptedError(in: list, debugDescription: "Invalid terrain path")
            }
            remaining -= way.p.count / 2
            ways.append(way)
        }
        self.ways = ways
        fingerprint = ways.hashValue
    }
    func encode(to encoder: Encoder) throws { try ways.encode(to: encoder) }
    static func == (a: TerrainPaths, b: TerrainPaths) -> Bool { a === b || (a.fingerprint == b.fingerprint && a.ways == b.ways) }
    func hash(into hasher: inout Hasher) { hasher.combine(fingerprint) }
}

/// Heights (metres) on a rows×cols grid over a box, north row first (the server's /api/terrain-grid): coarse ground
/// for the Watch's wireframe view.
struct TerrainGrid: Codable, Hashable {
    static let maxSide = 96, capabilityKey = "terrainMaxSide"
    var west: Double, south: Double, east: Double, north: Double
    var cols: Int, rows: Int
    var heights: [Int]
    var paths: TerrainPaths?
    var pathsPending: Bool?
    var exceedsLegacySize: Bool { max(cols, rows) > 64 }
    var valid: Bool {
        (2...Self.maxSide).contains(cols) && (2...Self.maxSide).contains(rows) && heights.count == cols * rows
            && (-180...180).contains(west) && (-180...180).contains(east) && east > west
            && (-90...90).contains(south) && (-90...90).contains(north) && north > south
    }
    /// Bilinear height at a place; nil outside the grid.
    func height(_ c: CLLocationCoordinate2D) -> Double? {
        guard valid else { return nil }
        let fx = (c.longitude - west) / (east - west) * Double(cols - 1), fy = (north - c.latitude) / (north - south) * Double(rows - 1)
        guard fx >= 0, fy >= 0, fx <= Double(cols - 1), fy <= Double(rows - 1) else { return nil }
        let x0 = min(cols - 2, Int(fx)), y0 = min(rows - 2, Int(fy)), tx = fx - Double(x0), ty = fy - Double(y0)
        let h = { (x: Int, y: Int) in Double(heights[y * cols + x]) }
        return h(x0, y0) * (1 - tx) * (1 - ty) + h(x0 + 1, y0) * tx * (1 - ty) + h(x0, y0 + 1) * (1 - tx) * ty + h(x0 + 1, y0 + 1) * tx * ty
    }
    /// Height at the nearest place inside the grid (its edge, from outside).
    func height(clamped c: CLLocationCoordinate2D) -> Double? {
        height(CLLocationCoordinate2D(latitude: min(north, max(south, c.latitude)), longitude: min(east, max(west, c.longitude))))
    }
    /// Metres from a place to the grid's box (0 inside it).
    func distance(from c: CLLocationCoordinate2D) -> Double {
        let dLat = max(south - c.latitude, 0, c.latitude - north), dLng = max(west - c.longitude, 0, c.longitude - east)
        return hypot(dLat * 110_540, dLng * 111_320 * cos(c.latitude * .pi / 180))
    }
}

extension TerrainGrid {
    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        west = try fields.decode(Double.self, forKey: .west)
        south = try fields.decode(Double.self, forKey: .south)
        east = try fields.decode(Double.self, forKey: .east)
        north = try fields.decode(Double.self, forKey: .north)
        cols = try fields.decode(Int.self, forKey: .cols)
        rows = try fields.decode(Int.self, forKey: .rows)
        let samples = try fields.nestedUnkeyedContainer(forKey: .heights)
        guard (2...Self.maxSide).contains(cols), (2...Self.maxSide).contains(rows), samples.count == cols * rows else {
            throw DecodingError.dataCorruptedError(forKey: .heights, in: fields, debugDescription: "Invalid terrain dimensions")
        }
        heights = try fields.decode([Int].self, forKey: .heights)
        paths = try? fields.decode(TerrainPaths.self, forKey: .paths)
        pathsPending = try? fields.decode(Bool.self, forKey: .pathsPending)
        guard valid, heights.allSatisfy({ (-12_000...10_000).contains($0) }) else {
            throw DecodingError.dataCorruptedError(forKey: .heights, in: fields, debugDescription: "Invalid terrain grid")
        }
    }
}

/// Read pre-migration files in place until an atomic write installs the new copy.
enum WatchLibrary {
    static let directory = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
    static func read(_ name: String, legacy: FileManager.SearchPathDirectory) -> Data? {
        do { return try Data(contentsOf: directory.appendingPathComponent(name)) }
        catch CocoaError.fileReadNoSuchFile {
            let old = FileManager.default.urls(for: legacy, in: .userDomainMask)[0].appendingPathComponent(name)
            guard let data = try? Data(contentsOf: old) else { return nil }
            try? write(data, as: name)
            return data
        } catch { return nil }
    }
    static func write(_ data: Data, as name: String) throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try data.write(to: directory.appendingPathComponent(name), options: .atomic)
    }
}
