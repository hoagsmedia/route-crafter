import Foundation
import WatchConnectivity
import HealthKit
import CoreLocation

/// Keeps the Watch's list of routes to follow up to date. The list is sent as one file (newest routes first, each
/// simplified for the Watch), only when it changed, replacing any transfer still waiting. Nothing else leaves the phone.
@MainActor final class WatchSync: NSObject, WCSessionDelegate {
    static let shared = WatchSync()
    /// The newest list, kept until the Watch has it; `delivered` is what last arrived.
    private var latest: Data?
    private var retry: Task<Void, Never>?
    private var delivered: Data?
    private var sending: (url: URL, data: Data)?
    /// Wireframe terrain by route ID, padded box and sampling policy, fetched from the server and kept in Application Support.
    private var grids: [String: TerrainGrid] = WatchLibrary.read("watch-terrain.json", legacy: .cachesDirectory).flatMap { try? JSONDecoder().decode([String: TerrainGrid].self, from: $0) } ?? [:]
    private var fetching = Set<String>()


    /// A hike started on the iPhone opens Route Crafter on the Watch, which records it too: its terrain, profile and
    /// numbers pages then show on the wrist.
    var hasCompanion: Bool {
        WCSession.isSupported() && WCSession.default.activationState == .activated && WCSession.default.isPaired && WCSession.default.isWatchAppInstalled
    }
    private var pendingLaunch: UUID?
    func startWatchHike() {
        pendingLaunch = RecordingLink.shared.snapshot?()?.workoutSessionUUID
        launchIfNeeded()
    }
    private func launchIfNeeded() {
        guard let id = pendingLaunch, WCSession.isSupported(), HKHealthStore.isHealthDataAvailable() else { return }
        let session = WCSession.default
        guard session.activationState == .activated else { return }
        pendingLaunch = nil
        guard hasCompanion, let active = RecordingLink.shared.snapshot?(), active.sessions.contains(id),
              RecordingLink.shared.remote == nil else { return }
        let config = HKWorkoutConfiguration(); config.activityType = .hiking; config.locationType = .outdoor
        HKHealthStore().startWatchApp(with: config) { _, _ in }
    }

    func activate() {
        guard WCSession.isSupported() else { return }
        WCSession.default.delegate = self
        WCSession.default.activate()
    }

    /// The library last given to send, so a slow terrain fetch resends what is current, not what it started with.
    private var lastRoutes: [RouteDocument] = []
    private weak var lastStore: Store?
    /// When a route's terrain last failed to load: tried again after a few minutes, on the next send.
    private var failed: [String: Date] = [:]
    private var lastConnection: [String]?
    private struct GridRequest {
        let box: String, legacyKey: String, adaptive: Bool
        var key: String { adaptive ? "mountain-v1|" + legacyKey : legacyKey }
        @MainActor init?(_ route: RouteDocument, adaptive: Bool) {
            guard let box = WatchSync.box(route) else { return nil }
            self.box = box
            self.legacyKey = route.id + "|" + box
            self.adaptive = adaptive
        }
    }
    private struct GridReply: Decodable {
        let grid: TerrainGrid, adaptive: Bool
        enum CodingKeys: CodingKey { case adaptive }
        init(from decoder: Decoder) throws {
            grid = try TerrainGrid(from: decoder)
            let fields = try decoder.container(keyedBy: CodingKeys.self)
            adaptive = try fields.decodeIfPresent(Bool.self, forKey: .adaptive) ?? false
        }
    }
    private static func newest(_ routes: [RouteDocument]) -> ArraySlice<RouteDocument> {
        let followed = RecordingLink.shared.snapshot?()?.routeId
        return routes.filter { $0.draft != true && $0.points.count >= 2 && $0.points.allSatisfy { CLLocationCoordinate2DIsValid($0.coordinate) } }.sorted { a, b in
            if (a.id == followed) != (b.id == followed) { return a.id == followed }
            return (a.updatedAt ?? "") > (b.updatedAt ?? "")
        }.prefix(40)
    }

    func send(_ routes: [RouteDocument], store: Store? = nil) {
        if let store {
            if lastConnection != store.connectionID {
                lastConnection = store.connectionID
                failed.removeAll()
            }
            lastStore = store
            guard store.cacheNotice == nil else { return }
        }
        lastRoutes = routes
        failed = failed.filter { Date().timeIntervalSince($0.value) < 300 }
        if routes.isEmpty {
            grids.removeAll(); failed.removeAll()
            if let empty = try? JSONEncoder().encode(grids) { try? WatchLibrary.write(empty, as: "watch-terrain.json") }
        }
        let round = { (c: CLLocationCoordinate2D) in [(c.latitude * 1e6).rounded() / 1e6, (c.longitude * 1e6).rounded() / 1e6] }
        let chosen = Self.newest(routes)
        let session = WCSession.default
        let adaptive = WCSession.isSupported() && session.activationState == .activated && (session.receivedApplicationContext[TerrainGrid.capabilityKey] as? Int ?? 0) >= TerrainGrid.maxSide
        let requests = chosen.map { GridRequest($0, adaptive: adaptive) }
        let list = zip(chosen, requests).map { route, request in
            let line = route.points.map(\.coordinate)
            // An out & back is the way out then the same way back: the place half way along is the turnaround.
            let simplified = RouteLine.simplify(line)
            let grid = request.flatMap { grids[$0.key] ?? grids[$0.legacyKey] }
            let profile = grid.flatMap { grid in RouteLine(line).flatMap { RouteProfile($0, on: grid) } }
            let start = route.startTime.flatMap(TrackTime.parse)
            return WatchRoute(id: route.id, name: route.name, startTime: start, outAndBack: route.outAndBack == true,
                              points: simplified.map { [$0.latitude, $0.longitude] }, turnaround: route.outAndBack == true && line.count >= 3 ? RouteLine(line).map { round($0.point(at: $0.length / 2)) } : nil,
                              terrain: grid, profile: profile, checkpoints: route.checkpoints)
        }
        latest = try? JSONEncoder().encode(Array(list)); flush(); sendSettings()
        // Fetch missing terrain for the newest routes (only with a Watch to send it to), then send the list again.
        guard let store, WCSession.isSupported(), session.activationState == .activated, session.isPaired, session.isWatchAppInstalled else { return }
        guard !store.server.isEmpty else { return }
        let server = store.server, account = store.account
        let missing = requests.compactMap { $0 }.filter { grids[$0.key] == nil && !fetching.contains($0.key) && failed[$0.key] == nil }
        guard !missing.isEmpty else { return }
        missing.forEach { fetching.insert($0.key) }
        Task { @MainActor in
            var added = 0
            for request in missing {
                let key = request.key
                defer { fetching.remove(key) }
                guard store.server == server, store.account == account, !lastRoutes.isEmpty else { continue }
                let path = "terrain-grid?bbox=\(request.box)" + (request.adaptive ? "&adaptive=1" : "")
                let reply: GridReply? = try? await store.request(path)
                guard store.server == server, store.account == account, !lastRoutes.isEmpty else { continue }
                guard let reply, (request.adaptive && reply.adaptive) || !reply.grid.exceedsLegacySize else {
                    failed[key] = Date(); continue
                }
                // A server from before adaptive grids ignores the opt-in. Use its grid until the server upgrades.
                let honored = !request.adaptive || reply.adaptive
                grids[honored ? key : request.legacyKey] = reply.grid
                failed[key] = honored ? nil : Date()
                added += 1
                if added == 1 || added % 10 == 0 { send(lastRoutes) }
            }
            guard added > 0 else { return }
            let keep = Set(Self.newest(lastRoutes).compactMap { GridRequest($0, adaptive: true) }.flatMap { [$0.key, $0.legacyKey] })
            grids = grids.filter { keep.contains($0.key) }
            if let data = try? JSONEncoder().encode(grids) { try? WatchLibrary.write(data, as: "watch-terrain.json") }
            send(lastRoutes)
        }
    }
    /// The units the iPhone shows (its setting, or its region for "Same as iPhone"), so the Watch matches.
    private var foreground = false
    func setForeground(_ active: Bool) { foreground = active; sendSettings() }
    func sendSettings() {
        let session = WCSession.default
        guard WCSession.isSupported(), session.activationState == .activated, session.isPaired, session.isWatchAppInstalled else { return }
        let units = UnitsChoice.metric ? "metric" : "imperial"
        var context = session.applicationContext
        let changed = WatchPreferences.merge(into: &context)
        if changed || context["units"] as? String != units || context["phoneForeground"] as? Bool != foreground {
            context["units"] = units; context["phoneForeground"] = foreground
            try? session.updateApplicationContext(context)
        }
    }
    /// The route's area plus 1.5 km all round, as "west,south,east,north"; nil past the server's 60 km limit or near the
    /// poles or the antimeridian.
    private static func box(_ route: RouteDocument) -> String? {
        let lats = route.points.map(\.lat), lngs = route.points.map(\.lng)
        guard let s = lats.min(), let n = lats.max(), let w = lngs.min(), let e = lngs.max() else { return nil }
        return box(south: s, north: n, west: w, east: e, padding: 1500)
    }

    static func box(south s: Double, north n: Double, west w: Double, east e: Double, padding: Double) -> String? {
        let dLat = padding / 110_540.0, dLng = padding / (111_320 * cos((s + n) / 2 * .pi / 180))
        let south = s - dLat, north = n + dLat, west = w - dLng, east = e + dLng
        guard south > -85, north < 85, west > -180, east < 180 else { return nil }
        guard (north - south) * 110_540 < 59_000, (east - west) * 111_320 * cos((s + n) / 2 * .pi / 180) < 59_000 else { return nil }
        return [west, south, east, north].map { String(format: "%.5f", $0) }.joined(separator: ",")
    }

    private func flush() {
        let session = WCSession.default
        guard WCSession.isSupported(), session.activationState == .activated, session.isPaired, session.isWatchAppInstalled,
              let data = latest, sending == nil, data != delivered else { return }
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("watch-routes-\(UUID().uuidString).json")
        guard (try? data.write(to: url, options: .atomic)) != nil else { return }
        retry?.cancel()
        // A queued file from before relaunch is superseded by the current library.
        session.outstandingFileTransfers.filter { $0.file.metadata?["kind"] as? String == "routes" }.forEach { $0.cancel() }
        session.transferFile(url, metadata: ["kind": "routes"]); sending = (url, data)
    }

    private func resync() {
        if let store = lastStore { send(store.routes, store: store) }
        else { flush(); sendSettings() }
    }

    nonisolated func session(_ session: WCSession, activationDidCompleteWith state: WCSessionActivationState, error: Error?) {
        guard state == .activated else { return }
        Task { @MainActor in WatchPreferences.receive(session.receivedApplicationContext); self.resync(); RecordingLink.shared.connected(); self.launchIfNeeded() }
    }
    nonisolated func session(_ session: WCSession, didReceiveApplicationContext context: [String: Any]) {
        Task { @MainActor in
            WatchPreferences.receive(context)
            RecordingLink.shared.received(context)
            let maxSide = context[TerrainGrid.capabilityKey] as? Int
            if self.watchMaxSide != maxSide { self.watchMaxSide = maxSide; self.resync() }
        }
    }
    private var watchMaxSide: Int?
    nonisolated func sessionReachabilityDidChange(_ session: WCSession) {
        Task { @MainActor in if session.isReachable { RecordingLink.shared.connected(); self.flush() } }
    }
    nonisolated func session(_ session: WCSession, didReceiveUserInfo userInfo: [String: Any]) {
        Task { @MainActor in RecordingLink.shared.received(userInfo) }
    }
    nonisolated func session(_ session: WCSession, didReceiveMessage message: [String: Any]) {
        Task { @MainActor in RecordingLink.shared.received(message) }
    }
    nonisolated func session(_ session: WCSession, didReceiveMessage message: [String: Any], replyHandler: @escaping ([String: Any]) -> Void) {
        Task { @MainActor in
            if message["weatherRequest"] as? Bool == true {
                guard let lat = message["weatherLat"] as? Double, let lng = message["weatherLng"] as? Double, CLLocationCoordinate2DIsValid(.init(latitude: lat, longitude: lng)),
                      let current = await self.lastStore?.currentWeather(lat: lat, lng: lng) else { replyHandler([:]); return }
                replyHandler(["current": current]); return
            }
            guard let requestID = message["terrainRequest"] as? String,
                  let lat = message["terrainLat"] as? Double, let lng = message["terrainLng"] as? Double,
                  CLLocationCoordinate2DIsValid(.init(latitude: lat, longitude: lng)),
                  let box = Self.box(south: lat, north: lat, west: lng, east: lng, padding: 3500),
                  let store = self.lastStore else { replyHandler([:]); return }
            let server = store.server, account = store.account
            let grid: TerrainGrid? = try? await store.request("terrain-grid?bbox=\(box)&adaptive=1&paths=1")
            guard store.server == server, store.account == account, let grid, let data = try? JSONEncoder().encode(grid) else { replyHandler([:]); return }
            let url = FileManager.default.temporaryDirectory.appendingPathComponent("terrain-\(UUID().uuidString).json")
            do {
                try data.write(to: url, options: .atomic)
                session.transferFile(url, metadata: ["kind": "terrain", "request": requestID])
                replyHandler(["queued": true])
            } catch { replyHandler([:]) }
        }
    }
    nonisolated func sessionWatchStateDidChange(_ session: WCSession) {
        Task { @MainActor in self.delivered = nil; self.sending = nil; self.resync() }
    }
    nonisolated func session(_ session: WCSession, didFinish fileTransfer: WCSessionFileTransfer, error: Error?) {
        if fileTransfer.file.metadata?["kind"] as? String == "terrain" {
            try? FileManager.default.removeItem(at: fileTransfer.file.fileURL)
            return
        }
        guard fileTransfer.file.metadata?["kind"] as? String == "routes" else { return }
        let url = fileTransfer.file.fileURL
        try? FileManager.default.removeItem(at: url)
        Task { @MainActor in
            guard let transfer = self.sending, transfer.url == url else { return }
            self.sending = nil
            self.delivered = error == nil ? transfer.data : nil
            if self.latest != transfer.data { self.flush() }
            else if error != nil {
                self.retry = Task {
                    try? await Task.sleep(for: .seconds(60))
                    if !Task.isCancelled { self.flush() }
                }
            }
        }
    }
    nonisolated func sessionDidBecomeInactive(_ session: WCSession) {}
    nonisolated func sessionDidDeactivate(_ session: WCSession) { session.activate() }
}
