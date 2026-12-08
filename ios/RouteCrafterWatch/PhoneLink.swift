import Foundation
import CoreLocation
import OSLog
import WatchConnectivity

/// Receives the list of routes to follow from the iPhone and keeps the last one, so it works away from the phone.
@MainActor final class PhoneLink: NSObject, ObservableObject {
    static let shared = PhoneLink()
    @Published private(set) var terrain: TerrainGrid?
    nonisolated private static let inbox = WatchLibrary.directory.appendingPathComponent("WatchTransfers", isDirectory: true)
    private var cached: [TerrainGrid] = []
    private var requestID: String?
    private var retry: Task<Void, Never>?
    @Published private(set) var routes: [WatchRoute] = []
    private struct Entry: Decodable {
        let route: WatchRoute?
        init(from decoder: Decoder) { route = try? WatchRoute(from: decoder) }
    }
    nonisolated private static func decode(_ data: Data) throws -> [WatchRoute] {
        var seen = Set<String>()
        return try JSONDecoder().decode([Entry].self, from: data).compactMap(\.route).filter { seen.insert($0.id).inserted }
    }
    /// The routes last received, read from storage (for resuming a recovered hike's route alerts).
    nonisolated static func savedRoutes() -> [WatchRoute] { WatchLibrary.read("routes.json", legacy: .documentDirectory).flatMap { try? decode($0) } ?? [] }

    private var attemptedSession: UUID?

    override init() {
        super.init()
        routes = Self.savedRoutes()
        cached = WatchLibrary.read("local-terrain.json", legacy: .documentDirectory).flatMap { try? JSONDecoder().decode([TerrainGrid].self, from: $0) } ?? []
        RecordingLink.shared.isRecovering = { WorkoutManager.shared.phase == .starting }
        RecordingLink.shared.applyControl = { phase in
            let workout = WorkoutManager.shared
            if phase == .paused { workout.pause() }
            else if phase == .running { workout.resume() }
            else if phase == .ended { workout.end(notifyPeer: false) }
        }
        RecordingLink.shared.applyTurnaround = { WorkoutManager.shared.applyTurnaround($0) }
        RecordingLink.shared.snapshot = { WorkoutManager.shared.recordingState }
        RecordingLink.shared.discardSession = { _ in WorkoutManager.shared.discardHike(notifyPeer: false) }
        RecordingLink.shared.observePeer = { [weak self] state in self?.followPhone(state) }
        Task { RecordingLink.shared.restorePeer() }
        guard WCSession.isSupported() else { return }
        WCSession.default.delegate = self; WCSession.default.activate()
        Task { self.drainInbox() }
    }
    func followPhone(_ state: RecordingState) {
        let workout = WorkoutManager.shared
        if workout.phase == .idle || workout.phase == .done {
            guard state.phase != .ended, let id = state.workoutSessionUUID, attemptedSession != id else { return }
            attemptedSession = id
            Task {
                guard let current = RecordingLink.shared.remote, current.matches(state) else {
                    if attemptedSession == id { attemptedSession = nil }
                    return
                }
                await workout.start(following: nil, joining: id)
                if workout.phase == .idle, workout.error != nil, attemptedSession == id { attemptedSession = nil }
            }
        } else {
            workout.observePhone(state, routes: routes)
            if workout.recordingState?.matches(state) == true { attemptedSession = state.workoutSessionUUID }
        }
    }

    func updateTerrain() {
        let workout = WorkoutManager.shared
        guard workout.phase == .running || workout.phase == .paused else { retry?.cancel(); retry = nil; requestID = nil; return }
        guard let at = workout.mapFix?.coordinate else { terrain = workout.route?.terrain; return }
        let followed = workout.route?.terrain.flatMap { $0.distance(from: at) == 0 ? $0 : nil }
        let local = cached.first { $0.distance(from: at) == 0 }
        // Called for every GPS fix: the grid already showing is kept while it still covers you, so the saved
        // routes are searched only on leaving it. The grid around you (asked for on every hike) carries the streets
        // and paths, so it is preferred once it has them; route grids never carry them (sync stays small).
        let current = terrain.flatMap { $0.distance(from: at) == 0 ? $0 : nil }
        let grid = (local?.paths != nil ? local : nil) ?? followed ?? local ?? current ?? routes.compactMap { route -> (Double, TerrainGrid)? in
            guard let grid = route.terrain, grid.distance(from: at) == 0, let line = RouteLine(route.coordinates) else { return nil }
            return (line.nearest(at).distance, grid)
        }.min { $0.0 < $1.0 }?.1
        if terrain != grid { terrain = grid }
        var center = at
        // Refresh inside the last 700 m of coverage, or once for a pre-paths local cache.
        if let local {
            let north = min(at.latitude - local.south, local.north - at.latitude) * 110_540
            let east = min(at.longitude - local.west, local.east - at.longitude) * 111_320 * cos(at.latitude * .pi / 180)
            if min(north, east) > 700 {
                if local.paths != nil || local.pathsPending == false { return }
                // A pending lookup belongs to the original box, even if the hiker has moved since the first reply.
                if local.pathsPending == true {
                    center = .init(latitude: (local.south + local.north) / 2, longitude: (local.west + local.east) / 2)
                }
            }
        }
        guard requestID == nil, retry == nil, WCSession.isSupported() else { return }
        let session = WCSession.default
        guard session.activationState == .activated, session.isReachable else { return }
        let id = UUID().uuidString
        requestID = id
        session.sendMessage(["terrainRequest": id, "terrainLat": center.latitude, "terrainLng": center.longitude], replyHandler: { reply in
            if let legacy = reply["terrain"] as? Data {
                Task { @MainActor in try? self.receiveTerrain(legacy, request: id) }
            } else if reply["queued"] as? Bool != true {
                Task { @MainActor in self.retryTerrain(id, after: 60) }
            }
        }, errorHandler: { _ in Task { @MainActor in self.retryTerrain(id, after: 60) } })
        // A queued file may arrive after reachability changes or after either app relaunches.
        retryTerrain(id, after: 300)
    }

    private func retryTerrain(_ id: String, after seconds: Double) {
        guard id == requestID else { return }
        retry?.cancel()
        retry = Task {
            try? await Task.sleep(for: .seconds(seconds))
            guard !Task.isCancelled, requestID == id else { return }
            requestID = nil; retry = nil; updateTerrain()
        }
    }

    private func receiveTerrain(_ data: Data, request: String?) throws {
        guard var grid = try? JSONDecoder().decode(TerrainGrid.self, from: data) else { return }
        grid.pathsPending = grid.pathsPending ?? false // A completed request to an older phone is useful offline too.
        cached = [grid] + cached.filter {
            $0.west != grid.west || $0.south != grid.south || $0.east != grid.east || $0.north != grid.north
        }.prefix(3)
        try WatchLibrary.write(JSONEncoder().encode(cached), as: "local-terrain.json")
        if let request, request == requestID {
            if grid.pathsPending == true { retryTerrain(request, after: 10) }
            else { retry?.cancel(); retry = nil; requestID = nil }
        }
        updateTerrain()
    }

    func sendSettings() {
        let session = WCSession.default
        guard session.activationState == .activated else { return }
        var context = session.applicationContext
        let changed = WatchPreferences.merge(into: &context)
        if changed || context[TerrainGrid.capabilityKey] as? Int != TerrainGrid.maxSide {
            context[TerrainGrid.capabilityKey] = TerrainGrid.maxSide
            try? session.updateApplicationContext(context)
        }
    }

    /// The iPhone's units (metric or imperial), used by every Watch screen.
    @Published private(set) var unitsVersion = 0
    /// The iPhone app can be reached right now (the map's status icon: streaming, or the route kept on the Watch).
    @Published private(set) var reachable = false
    fileprivate func adoptUnits(_ units: String?) {
        guard let units, ["metric", "imperial"].contains(units), UserDefaults.standard.string(forKey: UnitsChoice.key) != units else { return }
        UserDefaults.standard.set(units, forKey: UnitsChoice.key); unitsVersion += 1
    }
    private func adopt(_ data: Data) throws {
        guard let list = try? Self.decode(data) else { return }
        let previous = Dictionary(uniqueKeysWithValues: routes.map { ($0.id, $0) })
        // The library can arrive before its grids. Keep a verified grid for an identical path across relaunches.
        routes = list.map { incoming in
            guard incoming.terrain == nil, let old = previous[incoming.id], old.samePath(as: incoming) else { return incoming }
            var route = incoming; route.terrain = old.terrain; route.profile = incoming.profile ?? old.profile; return route
        }
        try WatchLibrary.write(JSONEncoder().encode(routes), as: "routes.json")
        Logger().info("Decoded \(list.count) Watch routes with \(list.compactMap(\.terrain).count) terrain grids")
        WorkoutManager.shared.refreshRoute(from: routes); updateTerrain()
    }

    private func drainInbox() {
        let fm = FileManager.default
        guard let files = try? fm.contentsOfDirectory(at: Self.inbox, includingPropertiesForKeys: nil) else { return }
        for file in files.sorted(by: { $0.lastPathComponent < $1.lastPathComponent }) {
            do {
                let data = try Data(contentsOf: file)
                if file.pathExtension == "routes" { try adopt(data) }
                else {
                    let id = file.deletingPathExtension().pathExtension
                    try receiveTerrain(data, request: id)
                }
                try fm.removeItem(at: file)
            } catch {
                Logger().error("Could not apply the queued Watch library file")
                return
            }
        }
    }
}

extension PhoneLink: WCSessionDelegate {
    nonisolated func session(_ session: WCSession, activationDidCompleteWith state: WCSessionActivationState, error: Error?) {
        guard state == .activated else { return }
        Task { @MainActor in
            WatchPreferences.receive(session.receivedApplicationContext)
            self.sendSettings()
            self.adoptUnits(session.receivedApplicationContext["units"] as? String)
            RecordingLink.shared.connected(); self.updateTerrain(); self.reachable = session.isReachable
        }
    }
    nonisolated func sessionReachabilityDidChange(_ session: WCSession) {
        Task { @MainActor in self.reachable = session.isReachable; if session.isReachable { RecordingLink.shared.connected(); self.updateTerrain() } }
    }
    nonisolated func session(_ session: WCSession, didReceiveApplicationContext context: [String: Any]) {
        Task { @MainActor in WatchPreferences.receive(context); WorkoutManager.shared.judgeSaver(); self.adoptUnits(context["units"] as? String); RecordingLink.shared.received(context) }
    }
    nonisolated func session(_ session: WCSession, didReceiveUserInfo userInfo: [String: Any]) {
        Task { @MainActor in RecordingLink.shared.received(userInfo) }
    }
    nonisolated func session(_ session: WCSession, didReceiveMessage message: [String: Any]) {
        Task { @MainActor in RecordingLink.shared.received(message) }
    }
    nonisolated func session(_ session: WCSession, didReceive file: WCSessionFile) {
        // WC removes its URL on return, and watchOS may suspend before a main-actor task runs.
        guard let kind = file.metadata?["kind"] as? String, ["routes", "terrain"].contains(kind) else { return }
        let request = (file.metadata?["request"] as? String).flatMap(UUID.init(uuidString:)) ?? UUID()
        let name = "\(Date().timeIntervalSince1970).\(request.uuidString).\(kind)"
        do {
            try FileManager.default.createDirectory(at: Self.inbox, withIntermediateDirectories: true)
            try FileManager.default.moveItem(at: file.fileURL, to: Self.inbox.appendingPathComponent(name))
            Task { @MainActor in self.drainInbox() }
        } catch { Logger().error("Could not keep the incoming Watch library file") }
    }
}
