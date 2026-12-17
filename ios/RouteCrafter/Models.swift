import Foundation
import CoreLocation
import Security
import WebKit
import CoreMotion

struct RoutePoint: Codable, Equatable {
    var lat: Double
    var lng: Double
    var altitude: Double?
    var time: String?
    var speed: Double?, accuracy: Double?, terrainAltitude: Double?
    var drawsFromPrevious: Bool?
    var coordinate: CLLocationCoordinate2D { .init(latitude: lat, longitude: lng) }
    var location: CLLocation { CLLocation(coordinate: coordinate, altitude: altitude ?? 0, horizontalAccuracy: accuracy ?? 5, verticalAccuracy: altitude == nil ? -1 : 10, course: -1, speed: speed ?? -1, timestamp: time.flatMap { TrackTime.parse($0) } ?? Date()) }
}
struct RouteDocument: Codable, Identifiable {
    var id: String
    var name: String
    var points: [RoutePoint]
    var checkpoints: [Checkpoint] = []
    var distance: Double = 0
    var startTime: String?
    var startedAt: String?
    var endedAt: String?
    var routeId: String?
    var source: String?
    var elevationSource: String?
    /// Set on routes another person on the homelab shared with you (read-only).
    var sharedBy: String?
    /// Planned out & back: `points` is the way out followed by the same path back.
    var outAndBack: Bool?
    /// Saved automatically while being drawn on the web (not finished yet): not offered to the Watch.
    var draft: Bool?
    /// On this phone only: the planned route a recording follows (its cache id, shared routes included), for route alerts.
    var guideId: String?
    var turnaround: TurnaroundPoint?, turnaroundAlong: Double?, turnDeclinedAt: Double?, turnQuestionPending: Bool?
    /// An explicit pause survives app relaunch until Resume. Only stored on the active recording.
    var pausedAt: Date?
    var kind: String?
    /// The library login that recorded this hike on this phone (never trusted by the server, only used here).
    var recordedBy: String?
    /// Paused stretches of a recorded hike (ISO times). Points either side are separate segments: never joined,
    /// measured or played back across (an Apple Watch auto-pause, a drive while paused).
    var pauses: [Pause]?
    /// The homelab's version of this item (set by the server on every save), so the phone can tell whether the copy
    /// on the homelab was edited after this one.
    var updatedAt: String?
    /// The iPhone invented this hike's name ("Hike Nov 16, 2026 at 11:41"): it may be replaced by a name from the
    /// summits and trails passed. Only on this phone; the homelab ignores it.
    var autoNamed: Bool?
    var workoutSessionUUID: UUID?
    var watchRecordsHealth: Bool?
    var recordingBeganAt: Date?
    /// The phone joined after the Watch started or lost location access during their hike.
    var needsWatchTrack: Bool?
    var pausedForLocation: Bool?
    var pendingUploadServer: String?
    var assumed: [AssumedRange]?
    var trimmedAt: String?
    /// The server version this upload replaces. Kept locally until a repaired track reaches the server.
    var baseUpdatedAt: String?
}
/// Where a hike on this phone stands on the homelab.
enum ServerStatus: Equatable {
    case unknown          // the homelab could not be asked (offline)
    case new              // not on the homelab yet
    case same             // the homelab has this exact version
    case edited           // the homelab has a copy that differs or was changed there (renamed, trimmed) since
}
struct Pause: Codable, Equatable {
    var from: String
    var to: String
    /// Metres the iPhone's step counter measured while recording was paused: checks a "forgot to resume" fill.
    var walked: Double?
}
/// A stretch of a hike filled in on the homelab after a forgotten Resume (point indices); drawn dotted. Kept so a
/// re-upload from this phone never drops it.
extension RouteDocument {
    /// Pauses stay inside the hike (the server refuses any that do not): a hike finished before the first fix after a
    /// Resume ends at its last fix, before that pause ended. A pause after the last fix is dropped; one across it ends there.
    /// A recording recovered after a crash, merged into the copy of it already saved (perhaps renamed or trimmed): the
    /// saved copy is kept as it is, and fixes the recovery holds after its end are added, with their pauses. The result
    /// differs from the server's copy, so it is offered for upload again (Replace server copy).
    func merging(recovered: RouteDocument) -> RouteDocument {
        let iso = TrackTime.fractional
        let savedEnd = ([endedAt] + points.map(\.time)).compactMap { $0.flatMap(TrackTime.parse) }.max() ?? .distantPast
        let added = recovered.points.filter { $0.time.flatMap(TrackTime.parse).map { $0 > savedEnd } ?? false }
        var merged = self
        guard !added.isEmpty else { return merged }
        merged.points += added.map { original in
            var point = original
            if elevationSource == "barometer", recovered.elevationSource != elevationSource { point.altitude = nil }
            return point
        }
        merged.endedAt = [added.last?.time, recovered.endedAt].compactMap { $0 }.max {
            (TrackTime.parse($0) ?? .distantPast) < (TrackTime.parse($1) ?? .distantPast)
        }
        let later = (recovered.pauses ?? []).compactMap { pause -> Pause? in
            guard let to = TrackTime.parse(pause.to), to > savedEnd else { return nil }
            var pause = pause
            if let from = TrackTime.parse(pause.from), from < savedEnd { pause.from = iso.string(from: savedEnd) }
            return pause
        }
        if !later.isEmpty { merged.pauses = (pauses ?? []) + later }
        merged.distance = merged.trackDistance(with: merged.pauses ?? [])
        merged.updatedAt = nil
        return merged
    }
    /// Prefer Watch fixes where the two recordings sample the same second. Keep every other measured phone point.
    static let gapFill: TimeInterval = 15
    /// Whether a Watch fix lies within `gapFill` seconds of `time` (times sorted).
    static func covered(_ time: Date, by times: [Date]) -> Bool {
        var lo = 0, hi = times.count
        while lo < hi { let mid = (lo + hi) / 2; if times[mid] < time { lo = mid + 1 } else { hi = mid } }
        return [lo - 1, lo].contains { $0 >= 0 && $0 < times.count && abs(times[$0].timeIntervalSince(time)) <= gapFill }
    }
    func completingTrack(with watch: RouteDocument) -> RouteDocument {
        var merged = watch
        merged.id = id
        merged.name = autoNamed == true ? watch.name : name
        merged.guideId = guideId
        merged.routeId = watch.routeId ?? routeId
        merged.recordedBy = recordedBy
        merged.baseUpdatedAt = updatedAt
        // The Watch's track is the hike (on the wrist it sees more sky than a phone in a pocket). The phone's fixes only
        // fill where the Watch has none: before it joined, after it ended, or a gap of more than `gapFill` seconds.
        // Mixing both tracks second by second would zigzag between two slightly different lines.
        let watchTimes = watch.points.compactMap { $0.time.flatMap(TrackTime.parse) }.sorted()
        merged.points += recordedPoints.filter { point in
            guard let time = point.time.flatMap(TrackTime.parse) else { return false }
            return !Self.covered(time, by: watchTimes)
        }.map { original in
            var point = original
            if watch.elevationSource == "barometer", elevationSource != "barometer" { point.altitude = nil }
            return point
        }
        let earlier = { (a: String, b: String) in (TrackTime.parse(a) ?? .distantPast) < (TrackTime.parse(b) ?? .distantPast) }
        merged.points.sort { earlier($0.time ?? "", $1.time ?? "") }
        merged.startedAt = [watch.startedAt, merged.points.first?.time].compactMap { $0 }.min(by: earlier)
        merged.endedAt = [watch.endedAt, merged.points.last?.time].compactMap { $0 }.max(by: earlier)
        // The Watch owns the workout clock within its recording window.
        var spans = watch.pauses ?? []
        for p in pauses ?? [] {
            if let from = watch.startedAt, earlier(p.from, from) { spans.append(Pause(from: p.from, to: earlier(p.to, from) ? p.to : from)) }
            if let to = watch.endedAt, earlier(to, p.to) { spans.append(Pause(from: earlier(p.from, to) ? to : p.from, to: p.to)) }
        }
        merged.pauses = spans.isEmpty ? nil : spans.sorted { earlier($0.from, $1.from) }
        merged.keepPausesInside()
        merged.distance = merged.trackDistance(with: merged.pauses ?? [])
        return merged
    }
    mutating func keepPausesInside() {
        guard let endedAt, let end = TrackTime.parse(endedAt), pauses != nil else { return }
        let start = startedAt.flatMap(TrackTime.parse) ?? .distantPast
        pauses = pauses?.compactMap { pause in
            guard let from = TrackTime.parse(pause.from), let to = TrackTime.parse(pause.to),
                  max(from, start) < min(to, end) else { return nil }
            var pause = pause
            if from < start, let startedAt { pause.from = startedAt; pause.walked = nil }
            if to > end { pause.to = endedAt; pause.walked = nil }
            return pause
        }
    }
    /// Distance as the server measures it (public/geo.js trackDistance / walkedSegments): no distance across a pause's
    /// start, and fixes strictly inside a pause (a live group pause that reached this phone late) are kept in the track
    /// but not walked. `openFrom`: a pause still running, which covers every fix after it began.
    func measuredTrack(with pauses: [Pause], openFrom: Date? = nil,
                       excludingAssumed: Bool = false, includeStationary: Bool = false, visit: ((RoutePoint, Double, Int) -> Void)? = nil) -> WalkedTrack {
        var spans = pauses.compactMap { pause -> (Date, Date)? in
            guard let from = TrackTime.parse(pause.from), let to = TrackTime.parse(pause.to), from < to else { return nil }
            return (from, to)
        }
        if let openFrom { spans.append((openFrom, .distantFuture)) }
        spans.sort { $0.0 < $1.0 }
        var track = WalkedTrack(), index = 0
        let gaps = excludingAssumed ? (assumed ?? []).sorted { $0.from < $1.from } : []
        var gap = 0, section = 0
        for (i, point) in points.enumerated() {
            if gap < gaps.count, i > gaps[gap].from {
                if i < gaps[gap].to { continue }
                track.resume(); section += 1; gap += 1
            }
            if index < spans.count, let t = point.time.flatMap(TrackTime.parse) {
                while index < spans.count && t >= spans[index].1 { index += 1; section += 1; track.resume() }
                if index < spans.count && t > spans[index].0 { continue }
            }
            var measured = point
            measured.altitude = elevationSource == "barometer" ? point.altitude : point.terrainAltitude
            if track.add(point.coordinate, altitude: measured.altitude, speed: point.speed, accuracy: point.accuracy) || includeStationary {
                visit?(measured, track.metres, section)
            }
        }
        return track
    }
    func trackDistance(with pauses: [Pause], openFrom: Date? = nil) -> Double {
        measuredTrack(with: pauses, openFrom: openFrom).metres
    }
    var walkedClimb: Double { measuredTrack(with: pauses ?? [], openFrom: pausedAt).climb.total }
    /// Use a fresh Watch snapshot only for the same co-recorded workout and phase.
    func watchMetrics(_ peer: RecordingState?) -> RecordingState? {
        guard watchRecordsHealth == true, let id = workoutSessionUUID, let peer, peer.device == .watch,
              peer.sessions.contains(id), (pausedAt == nil ? peer.phase == .running : peer.phase == .paused)
        else { return nil }
        return peer
    }
    /// Whether any fix lies after `start`: then a pause from `start` holds fixes, and distance must be measured again.
    func hasFixes(after start: Date) -> Bool {
        let start = start.timeIntervalSince1970
        return points.last?.time.flatMap(TrackTime.parse).map { $0.timeIntervalSince1970 > start } ?? false
    }
    /// Seconds in the pauses that have ended (one still open is not in it).
    var pausedSeconds: TimeInterval {
        return (pauses ?? []).reduce(0.0) { total, pause in
            guard let a = TrackTime.parse(pause.from), let b = TrackTime.parse(pause.to) else { return total }
            return total + b.timeIntervalSince(a)
        }
    }
    func elapsed(since start: Date, at now: Date) -> TimeInterval {
        max(0, (pausedAt ?? now).timeIntervalSince(start) - pausedSeconds)
    }

    /// Legacy points predate quality flags. Preserve their original display.
    var breadcrumbSegments: [[CLLocationCoordinate2D]] {
        var runs: [[CLLocationCoordinate2D]] = [], run: [CLLocationCoordinate2D] = []
        for (previous, point) in zip(points, points.dropFirst()) {
            if point.drawsFromPrevious == false {
                if !run.isEmpty { runs.append(run); run = [] }
            } else {
                if run.isEmpty { run.append(previous.coordinate) }
                run.append(point.coordinate)
            }
        }
        if !run.isEmpty { runs.append(run) }
        return runs
    }

    /// The points actually recorded: filled-in (assumed) stretches left out, their real ends kept. What goes to Health.
    var recordedPoints: [RoutePoint] {
        guard let ranges = assumed, !ranges.isEmpty else { return points }
        var guessed = Set<Int>(); for r in ranges where r.from + 1 < r.to { guessed.formUnion((r.from + 1)..<r.to) }
        return points.enumerated().filter { !guessed.contains($0.offset) }.map(\.element)
    }
    /// Health receives only measured fixes and a separate distance sample for each uninterrupted stretch.
    var workoutTrack: WorkoutTrack {
        var result = WorkoutTrack(), segment: Int?
        _ = measuredTrack(with: pauses ?? [], excludingAssumed: true, includeStationary: true) { point, _, section in
            guard let date = point.time.flatMap(TrackTime.parse) else { return }
            if section != segment { result.resume(); segment = section }
            result.add(point.coordinate, altitude: point.altitude, at: date, speed: point.speed, accuracy: point.accuracy)
        }
        return result
    }
}
/// Resumes a continuation exactly once, whichever answers first (the step counter or the timeout).
final class ResumeOnce<T>: @unchecked Sendable {
    private var continuation: CheckedContinuation<T, Never>?
    private let lock = NSLock()
    init(_ continuation: CheckedContinuation<T, Never>) { self.continuation = continuation }
    func resume(_ value: T) { lock.lock(); let c = continuation; continuation = nil; lock.unlock(); c?.resume(returning: value) }
}
struct AssumedRange: Codable { var from: Int; var to: Int; var source: String }
enum AppError: LocalizedError {
    case message(String)
    var errorDescription: String? { if case .message(let text) = self { return text }; return nil }
}
private struct ServerError: Decodable { var error: String }
private struct NameSuggestion: Decodable { var name: String }
private struct IndexEntry: Decodable { var id: String; var updatedAt: String?; var name: String?; var points: Int?; var trimmedAt: String?; var watchTrack: String? }
// Only ENOENT means a new file. Protected or temporarily inaccessible data stays in place.
func readLocal<T: Decodable>(_ type: T.Type, at url: URL) throws -> T? {
    let data: Data
    do { data = try Data(contentsOf: url) }
    catch CocoaError.fileReadNoSuchFile { return nil }
    return try JSONDecoder().decode(type, from: data)
}
func archiveCorrupt(_ url: URL) throws {
    let target = url.deletingPathExtension().appendingPathExtension("corrupt-" + UUID().uuidString + ".json")
    try FileManager.default.moveItem(at: url, to: target)
}

// Neither a public session bearer nor the phone’s APNs address may follow a redirect.
final class NoRedirectDelegate: NSObject, URLSessionTaskDelegate {
    static let shared = NoRedirectDelegate()
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }
}

@MainActor final class Store: ObservableObject {
    @Published var routes: [RouteDocument] = []
    @Published var hikes: [RouteDocument] = []
    @Published var synced: Set<String> = []
    @Published var healthSaved: Set<String> = []
    @Published var message: String?
    struct Notice: Identifiable {
        let text: String
        let id = UUID()
    }
    @Published var notice: Notice?
    func inform(_ text: String) { notice = Notice(text: text) }
    /// The homelab's hikes (id → version), from its index; nil until the homelab has answered.
    @Published var remoteVersions: [String: String]?
    /// Bumped by every upload: an index requested before an upload finished must not overwrite what the upload learned.
    private var uploadGeneration = 0
    @Published private(set) var serverUnreachable = false
    private var connectionGeneration = 0
    /// Why, while `serverUnreachable`: only a phone without Tailscale's tunnel is told to open Tailscale.
    @Published private(set) var reach: Reach = .tailscaleOff
    func setServerUnreachable(_ down: Bool) {
        connectionGeneration += 1
        if down {
            noteReach()
            if usesPublicServer { publicConnected = false } else if !server.isEmpty { tailscaleConnected = false }
        }
        if !down && !server.isEmpty {
            if usesPublicServer && !publicConnected { publicConnected = true }
            if !usesPublicServer && !tailscaleConnected { tailscaleConnected = true }
        }
        if serverUnreachable != down {
            serverUnreachable = down
            if down && !server.isEmpty { scheduleSelection() }
        }
    }
    func noteReach() {
        let observed = Reach.now()
        let now: Reach = usesPublicServer && observed == .tailscaleOff ? .weakSignal : observed
        if reach != now { reach = now }
    }
    @Published private(set) var tailscaleServer = ""
    @Published private(set) var server = ""
    @Published private(set) var tailscaleLogin: String?
    @Published private(set) var provider = PublicSignIn.Provider(rawValue: UserDefaults.standard.string(forKey: "publicProvider") ?? "") ?? .google
    @Published private(set) var publicLogin: String?
    @Published private(set) var publicIdentity: String?
    @Published private(set) var publicSession = PublicSignIn.storedSession()
    @Published private(set) var signInError: String?
    /// After a not-invited sign-in: the signed token to ask the owner for access with.
    @Published private(set) var joinRequest: PublicSignIn.JoinRequest?
    @Published private(set) var requestSent = false
    /// A push about a request to join opens Settings › Members.
    @Published var openMembers = false
    @Published private(set) var tailscaleConnected = false
    @Published private(set) var publicConnected = false
    private let publicSignIn = SignInController()
    var usesPublicServer: Bool { server == PublicSignIn.origin }
    var needsSignIn: Bool { server.isEmpty || (usesPublicServer && publicSession == nil) }
    /// A Watch recording can start while the phone is on the welcome screen.
    var recordingServer: String { server.isEmpty ? (UserDefaults.standard.string(forKey: "lastRecordingServer") ?? tailscaleServer) : server }
    var connectionID: [String] { [server, account ?? ""] }
    @Published private var ownerConnection: [String]?
    var isOwner: Bool { !needsSignIn && ownerConnection == connectionID }

    private func updateOwner(_ session: AuthSession?) {
        let granted = session?.grantsOwnership(to: account, publicServer: usesPublicServer) == true
        ownerConnection = granted ? connectionID : nil
    }

    weak var recorder: Recorder?
    weak var planner: WKWebView?
    private var handoff: (server: String, account: String, draft: String)?
    var incomingDraft: String? {
        guard AccessPath.trusted(server), let handoff, handoff.server != server, handoff.account == account else { return nil }
        return handoff.draft
    }

    private func plannerRetryDelay() async -> Int? {
        guard AccessPath.trusted(server), let account, let web = planner, let url = web.url,
              Self.origin(of: url) == serverOrigin, ["", "/", "/index.html"].contains(url.path) else { handoff = nil; return nil }
        let value = try? await web.evaluateJavaScript("window.routeCrafterHandoff?.() ?? null")
        if let ready = value as? Bool, !ready { return 3 } // drawing or saving
        if let delay = (value as? [String: Int])?["retryAfter"] { return min(60, max(1, delay)) }
        handoff = (value as? String).map { (server, account, $0) }
        return nil
    }

    private var checkTask: Task<Void, Never>?
    private var selectionGeneration = 0
    private var firstSelection = true
    private var failures = AccessPath.Failures()
    private var pendingSelection = false
    private var retryOnConnect = false
    private var operations = 0
    func beginOperation() { operations += 1 }
    func endOperation() {
        operations -= 1
        if operations == 0 && pendingSelection {
            pendingSelection = false
            scheduleSelection(delay: 0)
        }
    }

    func scheduleSelection(delay: Int = 3, retryUploads: Bool = false) {
        if retryUploads { retryOnConnect = true }
        checkTask?.cancel()
        checkTask = Task {
            do { try await Task.sleep(for: .seconds(delay)) } catch { return }
            await selectConnection()
        }
    }

    private enum Probe {
        case connected(AuthSession), denied, unreachable
        var user: AuthSession.User? { session?.user }
        var session: AuthSession? {
            if case .connected(let session) = self { return session }
            return nil
        }
    }

    private func probe(_ address: String, token: String? = nil) async -> Probe {
        guard let base = URL(string: address), base.scheme == "https", base.host != nil,
              PublicSignIn.matches(base) == (token != nil) else { return .unreachable }
        var req = URLRequest(url: base.appendingPathComponent("api/session"), cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: token == nil ? 3 : 2)
        req.httpShouldHandleCookies = false
        if let token { req.setValue("Bearer " + token, forHTTPHeaderField: "Authorization") }
        do {
            let (data, response) = try await URLSession.shared.data(for: req, delegate: NoRedirectDelegate.shared)
            guard let http = response as? HTTPURLResponse, response.url == req.url else { return .unreachable }
            if http.statusCode == 401 || http.statusCode == 403 { return .denied }
            guard http.statusCode == 200, let session = try? JSONDecoder().decode(AuthSession.self, from: data),
                  session.accepts(publicServer: token != nil),
                  let user = session.user, !user.login.isEmpty else { return .unreachable }
            return .connected(session)
        } catch { return .unreachable }
    }

    private func rememberPublicUser(_ user: AuthSession.User) {
        publicLogin = user.login.lowercased()
        let fallback = provider == .apple ? (user.name ?? "") : user.login
        let identity = user.email ?? fallback
        publicIdentity = identity.isEmpty || identity.lowercased().hasPrefix("apple:") ? nil : identity
        UserDefaults.standard.set(publicLogin, forKey: "googleLogin")
        UserDefaults.standard.set(publicIdentity, forKey: "googleEmail")
    }

    func selectConnection() async {
        selectionGeneration += 1
        let generation = selectionGeneration, address = tailscaleServer, token = publicSession
        async let privateProbe = probe(address)
        async let publicProbe = probe(PublicSignIn.origin, token: token)
        let (tail, google) = await (privateProbe, publicProbe)
        guard !Task.isCancelled, generation == selectionGeneration, address == tailscaleServer, token == publicSession else { return }
        // A request or a whole activity upload owns its original path until it finishes.
        guard operations == 0 else { pendingSelection = true; return }
        do {
            let online = NetworkWatch.shared.online
            tailscaleConnected = online && tail.user != nil
            if let user = tail.user {
                tailscaleLogin = user.login.lowercased()
                UserDefaults.standard.set(tailscaleLogin, forKey: "tailscaleLogin")
            }
            publicConnected = online && google.user != nil
            let denied: Bool
            if case .denied = google { denied = true } else { denied = false }
            if failures.rejected(denied) { try clearPublicSession(recheck: false) }
            if let token = publicSession, PublicSignIn.expiry(token) <= Date().timeIntervalSince1970 {
                try clearPublicSession(recheck: false)
            }
            if publicSession != nil, let user = google.user { rememberPublicUser(user) }
            let cold = firstSelection && server.isEmpty && (UserDefaults.standard.string(forKey: "lastRecordingServer") ?? "").isEmpty
            firstSelection = false
            // A custom host cannot take over a recording by echoing its owner's login.
            let recording = recorder?.active
            let configured = AccessPath.configured(server, address: address, hasGoogleSession: publicSession != nil)
            let allowTail = recording == nil || AccessPath.deployment(address) == deployment
            let allowGoogle = recording == nil || deployment.isEmpty
            let candidate = AccessPath.select(tailscale: allowTail ? tail.user?.login.lowercased() : nil,
                                              google: allowGoogle && publicSession != nil ? google.user?.login.lowercased() : nil,
                                              recordingOwner: recording?.recordedBy, hasCurrent: configured,
                                              coldGoogle: cold && allowGoogle && !denied ? publicLogin : nil, online: online)
            let choice = failures.confirm(candidate, onTailscale: !server.isEmpty && server == address,
                                          tailConnected: tailscaleConnected)
            let destination: String
            let login: String?
            switch choice {
            case .tailscale(let owner): destination = address; login = owner
            case .google(let owner): destination = PublicSignIn.origin; login = owner
            case .stay: destination = server; login = account
            case .welcome: destination = ""; login = nil
            }
            let changed = destination != server || (login != nil && login != account)
            if changed {
                let selectedSession = publicSession
                let retryDelay = await plannerRetryDelay()
                guard !Task.isCancelled, generation == selectionGeneration, address == tailscaleServer, selectedSession == publicSession else { return }
                // Signal can disappear while awaiting WebKit.
                guard cold || destination.isEmpty || NetworkWatch.shared.online else { setServerUnreachable(true); return }
                if let retryDelay { scheduleSelection(delay: retryDelay); return }
                guard recording?.id == recorder?.active?.id, recording?.recordedBy == recorder?.active?.recordedBy else { scheduleSelection(); return }
                guard operations == 0 else { pendingSelection = true; return }
                if let login {
                    do { try openAccount(login, at: destination) }
                    catch { server = ""; throw error }
                }
                uploadGeneration += 1
                registeredPush = []
                server = destination
                if !destination.isEmpty { UserDefaults.standard.set(destination, forKey: "lastRecordingServer") }
            }
            let reachable = choice != .stay && !server.isEmpty && (usesPublicServer ? publicConnected : tailscaleConnected)
            updateOwner(reachable ? (usesPublicServer ? google.session : tail.session) : nil)
            let recovered = serverUnreachable && reachable
            setServerUnreachable(!reachable)
            if choice != candidate || (denied && publicSession != nil) { scheduleSelection() }
            if reachable {
                let retry = retryOnConnect
                retryOnConnect = false
                if changed || recovered { Task { try? await self.refresh() } }
                else if retry { retryFinishedUploads() }
            }
        } catch { message = error.localizedDescription }
    }

    @Published var invite: InviteLink? {
        didSet { if invite != oldValue { signInError = nil; joinRequest = nil; requestSent = false } }
    }

    func openInvite(_ url: URL) {
        if let link = InviteLink(url) { invite = link }
    }

    func signIn(_ provider: PublicSignIn.Provider, invite link: InviteLink? = nil) async {
        guard invite == link else { return }
        signInError = nil
        joinRequest = nil
        requestSent = false
        do {
            let token = try await publicSignIn.authenticate(provider, invite: link)
            guard let user = await probe(PublicSignIn.origin, token: token).user else { throw PublicSignIn.Failure.failed }
            guard invite == link else { return }
            try PublicSignIn.save(token)
            if usesPublicServer { updateOwner(nil) }
            self.provider = provider
            UserDefaults.standard.set(provider.rawValue, forKey: "publicProvider")
            rememberPublicUser(user)
            publicSession = token
            invite = nil
            _ = failures.rejected(false)
            await selectConnection()
        } catch is CancellationError { return }
        catch let request as PublicSignIn.JoinRequest {
            guard invite == link else { return }
            joinRequest = request
            signInError = (request.provider == .apple ? PublicSignIn.Failure.appleInvitedOnly : .invitedOnly).message
        }
        catch {
            if invite == link { signInError = (error as? PublicSignIn.Failure ?? .failed).message }
        }
    }

    /// Asks the owner for access with the token from the last not-invited sign-in.
    func requestAccess(name: String, note: String) async throws {
        guard let request = joinRequest else { return }
        var req = URLRequest(url: URL(string: PublicSignIn.origin + "/auth/request")!)
        req.httpMethod = "POST"
        req.httpShouldHandleCookies = false
        req.timeoutInterval = 30
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONEncoder().encode(PublicSignIn.requestBody(request, name: name, note: note))
        let (data, response) = try await URLSession.shared.data(for: req, delegate: NoRedirectDelegate.shared)
        struct Reply: Decodable { let outcome: String }
        let outcome = (response as? HTTPURLResponse)?.statusCode == 200 ? (try? JSONDecoder().decode(Reply.self, from: data))?.outcome : nil
        guard joinRequest == request else { return }
        switch outcome {
        case "requested": joinRequest = nil; requestSent = true; signInError = nil
        case "member": joinRequest = nil; signInError = nil
        case _ where (response as? HTTPURLResponse)?.statusCode == 429: throw AppError.message(PublicSignIn.Failure.limited.message)
        default: joinRequest = nil; throw AppError.message("Sign in again to request access.")
        }
    }

    func signOut() async throws {
        if let token = publicSession {
            var request = URLRequest(url: URL(string: PublicSignIn.origin + "/auth/logout")!)
            request.httpMethod = "POST"
            request.httpShouldHandleCookies = false
            request.timeoutInterval = 5
            request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
            _ = try? await URLSession.shared.data(for: request, delegate: NoRedirectDelegate.shared)
            guard publicSession == token else { return }
        }
        try clearPublicSession()
    }

    func clearPublicSession(recheck: Bool = true) throws {
        try PublicSignIn.forget()
        if usesPublicServer { updateOwner(nil) }
        publicSession = nil
        provider = .google
        UserDefaults.standard.removeObject(forKey: "publicProvider")
        _ = failures.rejected(false)
        publicLogin = nil
        publicIdentity = nil
        publicConnected = false
        signInError = nil
        UserDefaults.standard.removeObject(forKey: "googleLogin")
        UserDefaults.standard.removeObject(forKey: "googleEmail")
        _ = PublicSignIn.updateCookie(nil, in: WKWebsiteDataStore.default().httpCookieStore)
        if recheck { scheduleSelection(delay: 0) }
    }

    private func send(_ request: URLRequest) async throws -> (Data, URLResponse) {
        var req = request
        req.httpShouldHandleCookies = false
        let google = PublicSignIn.matches(req.url)
        let token = publicSession
        if google {
            guard let token else { throw AppError.message("Sign in again.") }
            req.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
        }
        let result = try await URLSession.shared.data(for: req, delegate: NoRedirectDelegate.shared)
        if google {
            guard publicSession == token else { throw CancellationError() }
            if (result.1 as? HTTPURLResponse)?.statusCode == 401 { scheduleSelection() }
        }
        return result
    }

    private func serverData(for request: URLRequest, allowRetry: Bool = false) async throws -> (Data, URLResponse) {
        beginOperation()
        defer { endOperation() }
        let primary: Result<(Data, URLResponse), Error>
        do {
            let response = try await send(request)
            guard allowRetry, let http = response.1 as? HTTPURLResponse,
                  [401, 403, 502, 503, 504].contains(http.statusCode) else { return response }
            primary = .success(response)
        } catch let error as URLError where allowRetry && error.code != .cancelled {
            primary = .failure(error)
        }
        scheduleSelection()
        // Retry once without changing concurrent calls. Probe before sending a
        // body. The original request never contains the bearer added by send().
        let alternate = usesPublicServer ? tailscaleServer : PublicSignIn.origin
        guard !Task.isCancelled, AccessPath.trusted(server), AccessPath.trusted(alternate),
              let url = request.url, var components = URLComponents(string: alternate) else { return try primary.get() }
        let reply = await probe(alternate, token: usesPublicServer ? nil : publicSession)
        guard !Task.isCancelled, AccessPath.canRetry(method: request.httpMethod ?? "GET", path: url.path,
                account: account, alternate: reply.user?.login.lowercased()) else { return try primary.get() }
        components.percentEncodedPath = url.path(percentEncoded: true)
        components.percentEncodedQuery = url.query(percentEncoded: true)
        guard let target = components.url else { return try primary.get() }
        var retry = request
        retry.url = target
        return try await send(retry)
    }
    private let directory = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("RouteCrafter")
    /// The library login this phone last synced as. Each login has its own offline cache file, so an
    /// account switch never shows or uploads another person's routes and hikes.
    @Published private(set) var account: String?
    private var legacyFile: URL { directory.appendingPathComponent("cache.json") }
    private var file: URL {
        guard let account else { return legacyFile }
        return directory.appendingPathComponent(AccessPath.cacheName(login: account, deployment: deployment))
    }
    private var deployment = ""
    /// The name caches had before, which let two logins collide.
    private var oldFile: URL? {
        account.map { directory.appendingPathComponent("cache-\($0.lowercased().map { $0.isLetter || $0.isNumber || ".-_".contains($0) ? String($0) : "_" }.joined()).json") }
    }
    struct Cache: Codable {
        var routes: [RouteDocument]; var hikes: [RouteDocument]; var synced: Set<String>; var healthSaved: Set<String>
        var removedHikes: Set<String>?; var watchImports: [String: String]?; var walkedDistanceVersion: Int?

        static func load(at file: URL, login: String?, deployment: String) throws -> Cache? {
            if let cache = try readLocal(Cache.self, at: file) { return cache }
            guard !deployment.isEmpty, let login else { return nil }
            // Before deployments had separate files, even custom uploads waited in the login's cache.
            // Copy only tracks addressed to this server, leaving the original library intact.
            let source = file.deletingLastPathComponent().appendingPathComponent(AccessPath.cacheName(login: login, deployment: ""))
            guard let previous = try readLocal(Cache.self, at: source) else { return nil }
            let pending = previous.hikes.filter {
                $0.pendingUploadServer?.lowercased() == deployment && ($0.recordedBy == nil || $0.recordedBy == login)
            }
            guard !pending.isEmpty else { return nil }
            let sessions = Set(pending.compactMap { $0.workoutSessionUUID?.uuidString })
            let cache = Cache(routes: [], hikes: pending, synced: [], healthSaved: previous.healthSaved.intersection(pending.map(\.id)),
                              watchImports: previous.watchImports?.filter { sessions.contains($0.key) && $0.value.lowercased() == deployment },
                              walkedDistanceVersion: previous.walkedDistanceVersion)
            try JSONEncoder().encode(cache).write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            return cache
        }
    }
    /// Hikes removed from this phone (per account, in its cache); Sync leaves them off.
    private var removedHikes: Set<String> = []
    @Published private(set) var watchImports: [String: String] = [:]
    func queueWatchImport(_ id: UUID) {
        guard !previouslyRemoved(id.uuidString), watchImports[id.uuidString] == nil else { return }
        watchImports[id.uuidString] = recordingServer
        try? persist()
    }
    func releasedWatchBackup(_ id: UUID) {
        if let i = hikes.firstIndex(where: { $0.workoutSessionUUID == id && $0.needsWatchTrack == true }) {
            hikes[i].needsWatchTrack = false
            try? persist()
        }
        completedWatchImport(id.uuidString)
        retryFinishedUploads()
    }
    func completedWatchImport(_ id: String) {
        if watchImports.removeValue(forKey: id) != nil { try? persist() }
    }
    init() {
        if AppDelegate.testing { cacheReady = true; return }
        let defaults = UserDefaults.standard
        let previous = defaults.string(forKey: "server") ?? AccessPath.lab
        let wasGoogle = PublicSignIn.matches(URL(string: previous))
        tailscaleServer = wasGoogle ? "" : previous
        account = defaults.string(forKey: "account")
        tailscaleLogin = defaults.string(forKey: "tailscaleLogin")
        if !wasGoogle && account != nil && defaults.object(forKey: "lastRecordingServer") == nil {
            tailscaleLogin = account
            defaults.set(account, forKey: "tailscaleLogin")
            defaults.set(previous, forKey: "lastRecordingServer")
        }
        if let token = publicSession {
            publicLogin = defaults.string(forKey: "googleLogin") ?? (wasGoogle ? account : nil)
            publicIdentity = defaults.string(forKey: "googleEmail") ?? (wasGoogle ? account : nil)
            if PublicSignIn.expiry(token) <= Date().timeIntervalSince1970 { try? clearPublicSession(recheck: false) }
        }
        if wasGoogle {
            defaults.set("", forKey: "server")
            defaults.set(publicLogin, forKey: "googleLogin")
            defaults.set(publicIdentity, forKey: "googleEmail")
            defaults.set(PublicSignIn.origin, forKey: "lastRecordingServer")
        }
        deployment = AccessPath.deployment(defaults.string(forKey: "lastRecordingServer") ?? "")
        server = AccessPath.restoredServer(last: defaults.string(forKey: "lastRecordingServer"), account: account,
                                           address: tailscaleServer, tailLogin: tailscaleLogin, googleLogin: publicLogin)
        serverUnreachable = !server.isEmpty // refresh even when the first probes confirm the restored server
        for key in ["openAfterUpload", "hikeWeather"] {
            if let value = defaults.object(forKey: key) {
                defaults.set(value, forKey: scoped(key))
                defaults.removeObject(forKey: key)
            }
        }
        // One-time removal of this app's obsolete token after upgrading.
        SecItemDelete([kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "RouteCrafter", kSecAttrAccount as String: "token"] as CFDictionary)
    }
    /// Called once at launch, before activating sync or presenting the library.
    func openInitialLibrary() async {
        guard !AppDelegate.testing else { return }
        do {
            try prepareCacheFile()
            let url = file, login = account, deployment = self.deployment
            let cached = try await Task.detached(priority: .userInitiated) {
                try Cache.load(at: url, login: login, deployment: deployment)
            }.value
            applyCache(cached)
            cacheReady = true
        } catch {
            cacheNotice = "Couldn't read saved hikes. Tap OK to retry."
        }
    }
    @Published private(set) var cacheNotice: String?
    private var cacheReady = false
    private func loadCache(afterNotice: Bool = false) throws {
        cacheReady = false
        do { try readCache(afterNotice: afterNotice); cacheReady = true; cacheNotice = nil }
        catch {
            cacheNotice = "Couldn't read saved hikes. Tap OK to retry."
            throw error
        }
    }
    func acknowledgeCacheNotice() { do { try loadCache(afterNotice: true); scheduleSelection(delay: 0) } catch { message = error.localizedDescription } }
    private func prepareCacheFile() throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        guard deployment.isEmpty else { return }
        // Data cached before caches were per person belongs to the first account that signs in on this phone.
        if account != nil, !FileManager.default.fileExists(atPath: file.path), FileManager.default.fileExists(atPath: legacyFile.path), UserDefaults.standard.string(forKey: "legacyCacheOwner") == nil {
            try FileManager.default.moveItem(at: legacyFile, to: file)
            UserDefaults.standard.set(account, forKey: "legacyCacheOwner")
        }
        // A cache under its old name moves to its new name once; of colliding logins, the first to open it keeps it.
        if let oldFile, oldFile != file, !FileManager.default.fileExists(atPath: file.path), FileManager.default.fileExists(atPath: oldFile.path) {
            try FileManager.default.moveItem(at: oldFile, to: file)
        }
    }
    private func readCache(afterNotice: Bool) throws {
        try prepareCacheFile()
        let cached: Cache?
        do { cached = try Cache.load(at: file, login: account, deployment: deployment) }
        catch is DecodingError where afterNotice {
            // A failed migration may have read a damaged source. Only archive the active cache.
            if FileManager.default.fileExists(atPath: file.path) { try archiveCorrupt(file) }
            cached = nil
        }
        applyCache(cached)
    }
    private func applyCache(_ cached: Cache?) {
        routes = cached?.routes ?? []; hikes = cached?.hikes ?? []; synced = cached?.synced ?? []
        upgradeGeneration += 1
        walkedDistanceVersion = cached?.walkedDistanceVersion ?? (cached == nil ? 2 : 0)
        if walkedDistanceVersion < 2 { scheduleUpgrade() }
        watchImports = cached?.watchImports ?? [:]
        healthSaved = cached?.healthSaved ?? []; removedHikes = cached?.removedHikes ?? []; remoteVersions = nil
        if cached?.watchImports == nil {
            // Older versions filed a recording discard as a permanent library removal.
            // Its dated terminal already prevents a restart. A real Health save can now win.
            removedHikes = removedHikes.filter { id in
                guard let uuid = UUID(uuidString: id) else { return true }
                return !RecordingLink.shared.wasLegacyDiscard(uuid)
            }
            for phone in hikes where phone.source == "ios" && phone.watchRecordsHealth == true && (phone.needsWatchTrack == true || phone.points.count < 2) {
                guard let id = phone.workoutSessionUUID, RecordingLink.shared.watchHealth(for: id) == .saved else { continue }
                watchImports[id.uuidString] = phone.pendingUploadServer ?? (synced.contains(phone.id) ? recordingServer : nil)
            }
        }
    }
    private var walkedDistanceVersion = 2
    private var upgradeGeneration = 0
    private var cacheWriteRevision = 0
    private var cacheSnapshot: Cache {
        Cache(routes: routes, hikes: hikes, synced: synced, healthSaved: healthSaved, removedHikes: removedHikes,
              watchImports: watchImports, walkedDistanceVersion: walkedDistanceVersion)
    }
    private func scheduleUpgrade() {
        let generation = upgradeGeneration, snapshot = hikes
        Task {
            let distances = await Task.detached(priority: .utility) {
                snapshot.map { hike in hike.points.count < 2 ? hike.distance : hike.trackDistance(with: hike.pauses ?? []) }
            }.value
            guard generation == upgradeGeneration, cacheReady else { return }
            let indices = Dictionary(snapshot.indices.map { (snapshot[$0].id, $0) }, uniquingKeysWith: { a, _ in a })
            var current = hikes
            for i in current.indices {
                guard let j = indices[current[i].id] else { continue }
                guard current[i].points == snapshot[j].points, current[i].pauses == snapshot[j].pauses else {
                    scheduleUpgrade(); return
                }
                current[i].distance = distances[j]
            }
            let revision = cacheWriteRevision
            var updated = cacheSnapshot
            updated.hikes = current
            updated.walkedDistanceVersion = 2
            do {
                let snapshot = updated
                let data = try await Task.detached(priority: .utility) { try JSONEncoder().encode(snapshot) }.value
                guard generation == upgradeGeneration, cacheReady else { return }
                guard revision == cacheWriteRevision else { scheduleUpgrade(); return }
                try data.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
                hikes = current
                walkedDistanceVersion = 2
                cacheWriteRevision += 1
            } catch { message = error.localizedDescription }
        }
    }
    private func requireCache() throws {
        guard cacheReady else { throw AppError.message(cacheNotice ?? "The hike cache is unavailable.") }
    }
    func persist() throws {
        if AppDelegate.testing { return }
        try requireCache()
        let data = try JSONEncoder().encode(cacheSnapshot)
        try data.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        cacheWriteRevision += 1
    }
    func containsSession(_ uuid: UUID) -> Bool {
        hikes.contains { $0.workoutSessionUUID == uuid || UUID(uuidString: $0.id) == uuid }
    }
    func add(_ hike: RouteDocument) throws {
        try requireCache()
        let previousHikes = hikes, previousRemovals = removedHikes
        removedHikes.remove(hike.id)
        if let i = hikes.firstIndex(where: { $0.id == hike.id }) { hikes[i] = hike } else { hikes.insert(hike, at: 0) }
        do { try persist() }
        catch {
            hikes = previousHikes
            removedHikes = previousRemovals
            throw error
        }
    }
    /// Puts removed hikes back exactly as they were (Undo after a removal): listed again, with their upload and Health marks.
    func restore(_ removed: [RouteDocument], synced wasSynced: Set<String>, healthSaved wasSaved: Set<String>) throws {
        removedHikes.subtract(removed.map(\.id))
        removedHikes.subtract(removed.compactMap { $0.workoutSessionUUID?.uuidString })
        for hike in removed where !hikes.contains(where: { $0.id == hike.id }) { hikes.append(hike) }
        synced.formUnion(wasSynced); healthSaved.formUnion(wasSaved)
        try persist()
    }
    /// Removes hikes from this phone only; copies already uploaded stay on the homelab. The caller confirms first when
    /// any of them was never uploaded (the phone holds the only copy).
    func remove(_ ids: Set<String>) throws {
        removedHikes.formUnion(hikes.filter { ids.contains($0.id) }.compactMap { $0.workoutSessionUUID?.uuidString })
        hikes.removeAll { ids.contains($0.id) }; synced.subtract(ids); healthSaved.subtract(ids)
        // Remember them, so Sync does not bring the uploaded copies back to this phone.
        removedHikes.formUnion(ids)
        try persist()
    }
    func status(of hike: RouteDocument) -> ServerStatus {
        guard let remote = remoteVersions else { return .unknown }
        guard let version = remote[hike.id] else { return .new }
        return hike.updatedAt != nil && hike.updatedAt == version ? .same : .edited
    }
    /// Records the homelab's versions. A hike this phone saved before it kept versions is recognised by its name and
    /// point count: a match is the same hike (its version is adopted); a rename or trim made on the homelab is not.
    private func apply(_ index: [IndexEntry]) {
        remoteVersions = Dictionary(index.map { ($0.id, $0.updatedAt ?? "") }, uniquingKeysWith: { a, _ in a })
        var adopted = false
        for entry in index {
            guard let version = entry.updatedAt, let i = hikes.firstIndex(where: { $0.id == entry.id }), hikes[i].updatedAt == nil, hikes[i].pendingUploadServer == nil,
                  entry.name == hikes[i].name, entry.points == hikes[i].points.count else { continue }
            hikes[i].updatedAt = version; adopted = true
        }
        if adopted { try? persist() }
    }
    /// A track changed on the homelab (trimmed, or swapped for the Apple Watch's with Use Watch track) replaces this
    /// phone's copy, so the phone never keeps showing the old track. A Watch copy merged that way and since removed
    /// there is dropped here too (it stays in Apple Health) rather than offered for upload again.
    /// Runs in the background, so Upload, Remove and refresh never wait on track downloads.
    private func adoptTrackEdits(_ index: [IndexEntry]) {
        let onServer = Set(index.map(\.id)), merged = Set(index.compactMap(\.watchTrack)).subtracting(onServer)
        let gone = synced.intersection(hikes.filter { $0.pendingUploadServer == nil }.map(\.id)).intersection(merged)
        if !gone.isEmpty { try? remove(gone) }
        let stale = index.filter { entry in synced.contains(entry.id) && entry.trimmedAt != nil && !refreshing.contains(entry.id) && hikes.contains { $0.id == entry.id && $0.pendingUploadServer == nil && $0.trimmedAt != entry.trimmedAt } }
        guard !stale.isEmpty else { return }
        refreshing.formUnion(stale.map(\.id))
        let asked = account, askedServer = server
        Task { [weak self] in
            for entry in stale {
                guard let self else { return }
                defer { self.refreshing.remove(entry.id) }
                guard let fresh: RouteDocument = try? await self.request("activities/\(entry.id)"), fresh.id == entry.id,
                      self.account == asked, self.server == askedServer,
                      // Removed from this phone meanwhile: it stays removed.
                      self.synced.contains(entry.id), let i = self.hikes.firstIndex(where: { $0.id == entry.id && $0.pendingUploadServer == nil }) else { continue }
                // Phone-only fields stay: the followed route, who recorded it (the upload account guard) and the shared
                // workout session (so Save to Health finds the Watch workout instead of creating a second one).
                var hike = fresh; hike.guideId = self.hikes[i].guideId; hike.recordedBy = self.hikes[i].recordedBy
                hike.workoutSessionUUID = self.hikes[i].workoutSessionUUID; hike.watchRecordsHealth = self.hikes[i].watchRecordsHealth
                self.hikes[i] = hike; self.remoteVersions?[hike.id] = hike.updatedAt ?? ""
                try? self.persist()
            }
        }
    }
    /// Hikes whose changed track is being downloaded (so overlapping index checks fetch each once).
    private var refreshing: Set<String> = []
    /// Asks the homelab which hikes it has (ids and versions only), for the upload labels. Quiet when offline.
    @discardableResult func loadRemoteIndex() async -> Bool {
        let asked = account, askedServer = server, generation = uploadGeneration
        // A previous index cannot confirm a copy while this check is pending or offline.
        remoteVersions = nil
        // Only for the account whose hikes these are: another Tailscale login's index must not label this phone's hikes.
        guard let session: AuthSession = try? await request("session"), session.user?.login.lowercased() == asked,
              let index: [IndexEntry] = try? await request("activities?index=1"), account == asked, server == askedServer, generation == uploadGeneration else { return false }
        apply(index)
        adoptTrackEdits(index)
        return true
    }
    /// Names the phone gives a hike on its own ("Hike Nov 16, 2026 at 11:41"); a suggestion may replace only these.
    static func hasAutomaticName(_ name: String) -> Bool {
        name.range(of: #"^(Hike|Walk|Recorded hike|(Apple Watch|Health) (hike|walk))\b"#, options: .regularExpression) != nil
    }
    /// A hike recorded on this iPhone without a planned route is named after the summits and named trails it passed
    /// ("Half Dome via Mist Trail"), asked of the homelab when it can be reached (at Finish, or else before uploading).
    /// Only the phone's automatic name is replaced, and only before the hike is uploaded. Quiet when offline.
    func autoName(_ id: String) async {
        guard let hike = hikes.first(where: { $0.id == id }), hike.autoNamed == true, hike.source == "ios", !synced.contains(id),
              Self.hasAutomaticName(hike.name), hike.points.count > 1, hike.endedAt != nil else { return }
        let asked = account, askedServer = server
        // The track goes only to this hike's own account on its own server.
        guard let session: AuthSession = try? await request("session"), session.user?.login.lowercased() == asked, account == asked, server == askedServer,
              let suggestion: NameSuggestion = try? await request("suggest-name", method: "POST", document: hike),
              !suggestion.name.isEmpty, account == asked, server == askedServer,
              let i = hikes.firstIndex(where: { $0.id == id }), hikes[i].autoNamed == true, !synced.contains(id) else { return }
        hikes[i].name = String(suggestion.name.prefix(120)); hikes[i].autoNamed = false; try? persist()
    }
    /// After Finish: for each pause, how far the step counter saw you walk while recording was paused (it keeps 7 days).
    /// Asks for Motion & Fitness access the first time; without it, or without a step counter, nothing is added.
    func addWalkedDistances(_ id: String) async {
        let library = file
        guard CMPedometer.isDistanceAvailable(), let hike = hikes.first(where: { $0.id == id }), let pauses = hike.pauses, !pauses.isEmpty else { return }
        let pedometer = CMPedometer()
        let parse = TrackTime.parse
        var walked: [Double?] = []
        for pause in pauses {
            guard let from = parse(pause.from), let to = parse(pause.to), to > from else { walked.append(nil); continue }
            // The step counter normally answers at once; if it never does, give up after 5 s so Finish carries on.
            let metres: Double? = await withCheckedContinuation { done in
                let once = ResumeOnce(done)
                pedometer.queryPedometerData(from: from, to: to) { data, _ in once.resume(data?.distance?.doubleValue) }
                DispatchQueue.main.asyncAfter(deadline: .now() + 5) { once.resume(nil) }
            }
            walked.append(metres)
        }
        guard library == file, let i = hikes.firstIndex(where: { $0.id == id }), hikes[i].pauses?.count == walked.count else { return }
        for (k, m) in walked.enumerated() where m != nil { hikes[i].pauses?[k].walked = m }
        try? persist()
    }
    /// Uploads each hike in turn; a failure does not stop the rest. Returns (uploaded, first error).
    func uploadAll(_ list: [RouteDocument]) async -> (Int, Error?) {
        // The batch belongs to the account it started under: a Sync that switches accounts midway stops it, so one
        // person's hikes never upload to another's library.
        let owner = account, library = file
        var done = 0, firstError: Error?
        for hike in list {
            guard file == library else { return (done, firstError ?? AppError.message("Account changed. Uploaded \(done).")) }
            guard hikes.contains(where: { $0.id == hike.id }) else { continue }  // removed from this phone meanwhile
            do { try await upload(hike, owner: owner, reviewed: true); done += 1 } catch { if firstError == nil { firstError = error } }
        }
        return (done, firstError)
    }
    /// Resolve older GPS-only and offline recordings before presenting their profile or writing Health ascent.
    func withElevation(_ hike: RouteDocument) async throws -> RouteDocument {
        guard hike.elevationSource != "barometer", hike.points.contains(where: { $0.terrainAltitude == nil }) else { return hike }
        if let pauses = hike.pauses, !pauses.isEmpty {
            let intervals = pauses.compactMap { pause -> (Date, Date)? in
                guard let start = TrackTime.parse(pause.from), let end = TrackTime.parse(pause.to), start < end else { return nil }
                return (start, end)
            }
            let needsTerrain = hike.points.contains { point in
                guard point.terrainAltitude == nil else { return false }
                guard let date = point.time.flatMap(TrackTime.parse) else { return true }
                return !intervals.contains { $0.0 < date && date < $0.1 }
            }
            if !needsTerrain { return hike }
        }
        let owner = account, destination = server
        guard hike.recordedBy == nil || hike.recordedBy == owner else { throw CancellationError() }
        var query = hike
        query.keepPausesInside()
        let resolved: RouteDocument = try await request("hike-elevation", method: "POST", document: query)
        guard owner == account, destination == server, resolved.points.count == hike.points.count else { throw CancellationError() }
        var result = hike
        result.elevationSource = "terrain"
        for i in result.points.indices { result.points[i].terrainAltitude = resolved.points[i].terrainAltitude }
        if let i = hikes.firstIndex(where: { $0.id == hike.id }), hikes[i].points == hike.points {
            hikes[i].points = result.points; hikes[i].elevationSource = result.elevationSource; try persist()
        }
        return result
    }

    /// The current temperature (°C) and humidity (%) from your server's forecast, for a workout in Apple Health.
    func currentWeather(lat: Double, lng: Double) async -> [String: Double]? {
        struct Reply: Decodable { struct Now: Decodable { let temperature_2m: Double?, relative_humidity_2m: Double? }; let current: Now }
        guard let reply: Reply = try? await request(String(format: "weather?lat=%.4f&lng=%.4f", lat, lng)), let t = reply.current.temperature_2m else { return nil }
        var out = ["temperature_2m": t]
        if let h = reply.current.relative_humidity_2m { out["relative_humidity_2m"] = h }
        return out
    }
    /// The weather where each phone-recorded hike started, by hike id (kept on the phone only, for its Health workout).
    private func scoped(_ key: String) -> String {
        key + ":" + (deployment.isEmpty ? (account ?? "") : file.lastPathComponent)
    }
    var openAfterUpload: [String] {
        get { (UserDefaults.standard.string(forKey: scoped("openAfterUpload")) ?? "").split(separator: ",").map(String.init) }
        set { UserDefaults.standard.set(newValue.suffix(20).joined(separator: ","), forKey: scoped("openAfterUpload")) }
    }
    func weather(for id: String) -> HikeWeather? {
        (UserDefaults.standard.dictionary(forKey: scoped("hikeWeather"))?[id] as? Data).flatMap { try? JSONDecoder().decode(HikeWeather.self, from: $0) }
    }
    func setWeather(_ weather: HikeWeather, for id: String) {
        var all = UserDefaults.standard.dictionary(forKey: scoped("hikeWeather")) ?? [:]
        if all.count > 200 { all.removeAll() }// a handful of hikes wait for Health at most
        all[id] = try? JSONEncoder().encode(weather)
        UserDefaults.standard.set(all, forKey: scoped("hikeWeather"))
    }

    func request<T: Decodable>(_ path: String, method: String = "GET", document: RouteDocument? = nil) async throws -> T {
        let (data, response, current) = try await apiData(path, method: method, body: document.map { try JSONEncoder().encode($0) })
        let result = try JSONDecoder().decode(T.self, from: data)
        if let session = result as? AuthSession {
            guard session.accepts(publicServer: PublicSignIn.matches(response.url)) else {
                throw AppError.message("Sign-in failed.")
            }
            // A retry can answer on the alternate listener. Only the selected one may grant access.
            if current { updateOwner(session) }
        }
        if current { setServerUnreachable(false) }
        return result
    }

    func ownerData(_ path: String, method: String = "GET", body: [String: String?]? = nil,
                   connection: [String]) async throws -> Data {
        guard isOwner, connection == connectionID else { throw CancellationError() }
        let encoded = try body.map { try JSONEncoder().encode($0) }
        let (data, _, current) = try await apiData("owner/" + path, method: method, body: encoded, ownerOnly: true)
        guard current, isOwner, connection == connectionID else { throw CancellationError() }
        return data
    }

    private func apiData(_ path: String, method: String, body: Data?, ownerOnly: Bool = false) async throws -> (Data, URLResponse, current: Bool) {
        guard !AppDelegate.testing else { throw CancellationError() }
        guard let base = URL(string: server), base.scheme == "https", base.host != nil, base.query == nil, base.user == nil else { throw AppError.message("Connect in Settings.") }
        let parts = path.split(separator: "?", maxSplits: 1).map(String.init)
        var components = URLComponents(url: base.appendingPathComponent("api/" + parts[0]), resolvingAgainstBaseURL: false)
        if parts.count > 1 { components?.percentEncodedQuery = parts[1] }
        guard let url = components?.url else { throw AppError.message("Invalid server address.") }
        var req = URLRequest(url: url); req.httpMethod = method; req.timeoutInterval = 30
        // The server refuses an account-scoped request if Tailscale has since switched to another login.
        if let account, parts[0] != "session" { req.setValue(account, forHTTPHeaderField: "X-RC-Account") }
        if let body { req.httpBody = body; req.setValue("application/json", forHTTPHeaderField: "Content-Type") }
        if ownerOnly { req.cachePolicy = .reloadIgnoringLocalCacheData }
        let data: Data, response: URLResponse
        do { (data, response) = try await serverData(for: req, allowRetry: !ownerOnly) }
        catch let error as URLError {
            switch error.code {
            case .notConnectedToInternet, .networkConnectionLost, .dataNotAllowed: throw AppError.message("You're offline")
            case .timedOut, .cannotFindHost, .cannotConnectToHost, .dnsLookupFailed:
                throw AppError.message(usesPublicServer ? "Server unreachable." : "Tailscale unreachable.")
            default: throw AppError.message("Network error: \(error.localizedDescription)")
            }
        }
        guard let http = response as? HTTPURLResponse else { throw AppError.message("Unexpected response from your server.") }
        guard (200..<300).contains(http.statusCode) else {
            if (ownerOnly || path == "session"), [401, 403].contains(http.statusCode),
               server == base.absoluteString, response.url == url { updateOwner(nil) }
            if [401, 403, 409].contains(http.statusCode) { scheduleSelection() }
            // Show the server's own explanation (e.g. a validation error) instead of blaming Tailscale.
            let detail = (try? JSONDecoder().decode(ServerError.self, from: data))?.error
            switch http.statusCode {
            case 401, 403: throw AppError.message(detail ?? "Account not invited.")
            case 500...: throw AppError.message("Server not responding. Try again shortly.")
            default: throw AppError.message(detail ?? "The server rejected the request (\(http.statusCode)).")
            }
        }
        return (data, response, server == base.absoluteString && response.url == url)
    }
    /// A small JSON POST for live groups: the HTTP status, or nil when the server could not be reached. Never retried.
    /// The live group's small requests: the status and body of an answer from the server's own API, or nil otherwise.
    func groupJSON(_ path: String, body: [String: Any]? = nil, origin: String, account: String?) async -> (status: Int, data: Data)? {
        if case .reply(let status, let data) = await groupCall(path, body: body, origin: origin, account: account) { return (status, data) }
        return nil
    }
    enum GroupReply {
        /// A JSON answer from the configured server's own origin (not a redirect to a sign-in page or a portal).
        case reply(status: Int, data: Data)
        /// Certainly never reached the server: no connection, no such host, refused.
        case notSent
        /// Sent, but no usable answer came back (timeout, lost connection, a page that is not the API): it may have arrived.
        case unconfirmed
    }
    /// A live group is bound to its original deployment and login. Never replay commands.
    /// `account` likewise: the login the request was prepared as. If Tailscale's account changed since, nothing is sent.
    func groupCall(_ path: String, body: [String: Any]? = nil, origin: String, account captured: String?) async -> GroupReply {
        guard let base = URL(string: server), base.scheme == "https", base.host != nil, base.query == nil, base.user == nil,
              matchesDeployment(origin), captured == account else { return .notSent }
        var req = URLRequest(url: base.appendingPathComponent("api/" + path), cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 10)
        if let account { req.setValue(account, forHTTPHeaderField: "X-RC-Account") }
        if let body {
            guard let data = try? JSONSerialization.data(withJSONObject: body) else { return .notSent }
            req.httpMethod = "POST"; req.httpBody = data; req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        do {
            let (data, response) = try await serverData(for: req)
            guard let http = response as? HTTPURLResponse, Self.origin(of: http.url) == Self.origin(of: base),
                  (http.value(forHTTPHeaderField: "Content-Type") ?? "").lowercased().contains("json") else { return .unconfirmed }
            return .reply(status: http.statusCode, data: data)
        } catch let error as URLError {
            switch error.code {
            case .notConnectedToInternet, .cannotFindHost, .cannotConnectToHost, .dnsLookupFailed, .dataNotAllowed, .internationalRoamingOff, .callIsActive, .appTransportSecurityRequiresSecureConnection, .badURL, .unsupportedURL:
                return .notSent
            default: return .unconfirmed
            }
        } catch { return .unconfirmed }
    }
    private var pushToken: String?
    private var registeredPush: [String] = []
    func sendPushToken(_ token: String) async {
        pushToken = token
        await registerPushIfNeeded()
    }
    // Xcode can install a development-signed Release build. Its provisioning profile names the APNs environment.
    static func pushEnvironment(profile: Data?) -> String? {
        guard let profile else {
            #if targetEnvironment(simulator)
            return "sandbox"
            #else
            return "production" // App Store installations have no embedded profile.
            #endif
        }
        guard let start = profile.range(of: Data("<plist".utf8)),
              let end = profile.range(of: Data("</plist>".utf8), in: start.lowerBound..<profile.endIndex),
              let plist = try? PropertyListSerialization.propertyList(from: profile[start.lowerBound..<end.upperBound], format: nil) as? [String: Any],
              let entitlements = plist["Entitlements"] as? [String: Any] else { return nil }
        switch entitlements["aps-environment"] as? String {
        case "development": return "sandbox"
        case "production": return "production"
        default: return nil
        }
    }
    private func registerPushIfNeeded() async {
        guard let token = pushToken, let account, let origin = serverOrigin else { return }
        let key = [origin, account, token]
        guard registeredPush != key else { return }
        registeredPush = []
        let profile: Data?
        do { profile = try Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision").map { try Data(contentsOf: $0) } }
        catch { return }
        guard let env = Self.pushEnvironment(profile: profile) else { return }
        if case .reply(200, _) = await groupCall("push-token", body: ["token": token, "env": env], origin: origin, account: account),
           self.account == account, serverOrigin == origin, pushToken == token { registeredPush = key }
    }
    /// "https://host:port" (lowercased, default port filled in): what live-group membership is bound to.
    static func origin(of url: URL?) -> String? {
        guard let url, let scheme = url.scheme?.lowercased(), let host = url.host?.lowercased() else { return nil }
        return "\(scheme)://\(host):\(url.port ?? (scheme == "http" ? 80 : 443))"
    }
    var serverOrigin: String? { Self.origin(of: URL(string: server)) }
    func matchesDeployment(_ origin: String) -> Bool {
        if origin == serverOrigin { return true }
        return AccessPath.trusted(server) && [AccessPath.lab, AccessPath.direct, AccessPath.publicServer].contains {
            Self.origin(of: URL(string: $0)) == origin
        }
    }
    /// An uncached, identity-free probe also works when WebKit serves the planner from its offline cache.
    func checkServer() async -> Bool {
        guard let base = URL(string: server), base.scheme == "https", base.host != nil else { return false }
        connectionGeneration += 1
        let generation = connectionGeneration, url = base.appendingPathComponent("healthz")
        func answers() async -> Bool {
            do {
                let (data, response) = try await serverData(for: URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 5))
                let http = response as? HTTPURLResponse
                struct Health: Decodable { var ok: Bool?; var error: String? }
                let health = try? JSONDecoder().decode(Health.self, from: data)
                return response.url == url && ((http?.statusCode == 200 && health?.ok == true) ||
                    ((http?.statusCode == 401 || http?.statusCode == 403) && health?.error != nil))
            } catch { return false }
        }
        func current() -> Bool { !Task.isCancelled && generation == connectionGeneration && server == base.absoluteString }
        var reachable = await answers()
        if !reachable && !serverUnreachable && current() {
            do { try await Task.sleep(for: .seconds(3)) } catch { return false }
            guard current() else { return false }
            reachable = await answers()
        }
        guard current() else { return false }
        setServerUnreachable(!reachable)
        return reachable
    }
    private func openAccount(_ login: String, at destination: String) throws {
        let next = AccessPath.deployment(destination)
        guard login != account || next != deployment else { return }
        if cacheReady { try persist() }
        applyCache(nil)
        uploadedFinish = nil
        deployment = next
        account = login
        UserDefaults.standard.set(login, forKey: "account")
        UserDefaults.standard.set(destination, forKey: "lastRecordingServer")
        try loadCache()
    }
    func refresh() async throws {
        let requestedServer = server
        let session: AuthSession = try await request("session")
        guard server == requestedServer else { throw CancellationError() }
        guard session.user?.login.lowercased() == account else {
            scheduleSelection(delay: 0)
            throw AppError.message("Account changed. Sync again.")
        }
        Task { await registerPushIfNeeded() }
        try requireCache()
        let owner = account, askedServer = server
        let loaded: [RouteDocument] = try await request("routes")
        // Routes others shared with you are cached too, so you can follow them offline. They stay read-only.
        let shared: [RouteDocument]
        do {
            let fetched: [RouteDocument] = try await request("shared-with-me?kind=routes")
            // Prefix shared ids with the owner so they never collide with your own route ids.
            shared = fetched.map { var r = $0; r.id = "shared-\(r.sharedBy ?? "")-\(r.id)"; return r }
        } catch { shared = routes.filter { $0.sharedBy != nil } }
        guard account == owner, server == askedServer else { return }
        routes = loaded + shared; try persist()
        // Hikes are large (every GPS point): list only ids, then download just the hikes this phone does not have yet.
        let generation = uploadGeneration
        let index: [IndexEntry] = try await request("activities?index=1")
        guard account == owner, server == askedServer else { return }
        if generation == uploadGeneration { apply(index) }
        adoptTrackEdits(index)  // hikes trimmed or swapped on the homelab: Sync brings the new track too
        for entry in index where !removedHikes.contains(entry.id) && !hikes.contains(where: { $0.id == entry.id }) {
            let hike: RouteDocument
            do { hike = try await request("activities/" + entry.id) }
            catch AppError.message("Not found.") { continue }  // deleted since the list was read
            catch { try? persist(); throw error }  // any other failure stops Sync; keep the hikes already downloaded
            // Another Sync may have run during the download: it may have switched accounts, added this hike, or the
            // person may have removed it. Re-check before keeping it.
            guard account == owner, server == askedServer else { return }
            guard !removedHikes.contains(hike.id), !hikes.contains(where: { $0.id == hike.id }) else { continue }
            hikes.append(hike); synced.insert(hike.id)
        }
        try persist()
        retryFinishedUploads()
        pruneCaches()
    }
    // Only empty, old account caches with no removal history can be rebuilt without losing phone-only state.
    // Unknown formats (including quarantined copies) also prevent sweeping the shared thumbnail directory.
    private var lastPrune = Date.distantPast
    private func pruneCaches() {
        guard Date().timeIntervalSince(lastPrune) >= 86400 else { return }
        lastPrune = Date()
        let fm = FileManager.default, cutoff = Date().addingTimeInterval(-90 * 86400)
        guard let files = try? fm.contentsOfDirectory(at: directory, includingPropertiesForKeys: [.contentModificationDateKey]) else { return }
        var thumbnails = Set(hikes.map(ThumbnailRenderer.key))
        for url in files where url.pathExtension == "json" && (url == legacyFile || url.lastPathComponent.hasPrefix("cache-") || url.lastPathComponent.hasPrefix("cache.corrupt-")) {
            guard url != file else { continue }
            guard !url.lastPathComponent.contains(".corrupt-"), let cache = try? readLocal(Cache.self, at: url) else { return }
            thumbnails.formUnion(cache.hikes.map(ThumbnailRenderer.key))
            if url != legacyFile, cache.hikes.isEmpty, cache.synced.isEmpty, cache.healthSaved.isEmpty,
               (cache.removedHikes ?? []).isEmpty, (cache.watchImports ?? [:]).isEmpty, cache.routes.allSatisfy({ $0.updatedAt != nil && $0.draft != true }),
               let date = try? url.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate, date < cutoff {
                try? fm.removeItem(at: url)
            }
        }
        ThumbnailRenderer.prune(keeping: thumbnails, before: cutoff)
    }
    func previouslyRemoved(_ id: String) -> Bool { removedHikes.contains(id) }

    @Published var uploadedFinish: String?
    private var finishing = Set<[String]>()
    /// How long a partial phone track waits for the Watch's full one before it uploads as it is (never stuck for good).
    private static let watchTrackWait: TimeInterval = 2 * 3600
    private func waitingForWatchTrack(_ hike: RouteDocument) -> Bool {
        guard hike.needsWatchTrack == true, let session = hike.workoutSessionUUID else { return false }
        if let ended = hike.endedAt.flatMap({ TrackTime.parse($0) }), Date().timeIntervalSince(ended) > Self.watchTrackWait { return false }
        return RecordingLink.shared.watchHealth(for: session) != .released
    }
    func canResume(_ hike: RouteDocument) -> Bool {
        guard let pending = hike.pendingUploadServer, !server.isEmpty, hike.recordedBy == nil || hike.recordedBy == account else { return false }
        if pending == server { return true }
        // Pending tracks live in this login's cache. Only the known entrances
        // to this deployment are interchangeable, never a newly entered host.
        return account != nil && AccessPath.trusted(pending) && AccessPath.trusted(server)
    }
    func finished(_ hike: RouteDocument, announce: Bool = true) {
        if waitingForWatchTrack(hike) {
            if let id = hike.workoutSessionUUID { queueWatchImport(id) }
            if announce { inform("Phone track saved. Waiting for Watch track.") }
            return
        }
        guard hike.points.count >= 2 else {
            if announce { inform("Phone track kept. Import the Watch hike from Health.") }
            return
        }
        if announce {
            openAfterUpload = openAfterUpload.filter { $0 != hike.id } + [hike.id]
        }
        guard canResume(hike) else {
            if announce { inform("Hike saved. Uploads when connected.") }
            return
        }
        let key = [account ?? "", hike.id]
        guard finishing.insert(key).inserted else { return }
        let destination = server, owner = account
        Task {
            defer { finishing.remove(key) }
            await addWalkedDistances(hike.id)
            do {
                guard server == destination, account == owner,
                      let current = hikes.first(where: { $0.id == hike.id }), canResume(current) else { throw CancellationError() }
                try await upload(current, owner: .some(owner))
                guard server == destination, account == owner else { throw CancellationError() }
                uploadedFinish = hike.id
            } catch {
                if announce { inform("Hike saved. Uploads when connected.") }
            }
        }
    }

    func retryFinishedUploads() {
        for hike in hikes where canResume(hike) && hike.points.count >= 2 {
            finished(hike, announce: false)
        }
    }

    func upload(_ given: RouteDocument, owner: String?? = nil, reviewed: Bool = false) async throws {
        beginOperation()
        defer { endOperation() }
        if waitingForWatchTrack(given) { throw AppError.message("Waiting for Watch track") }
        guard given.endedAt != nil else { throw AppError.message("Finish this hike before uploading.") }
        let destination = server, originalOwner = account
        let session: AuthSession = try await request("session")
        guard server == destination, account == originalOwner else { throw CancellationError() }
        let signedIn = session.user?.login.lowercased()
        // owner: the account a batch started under (it must still be the one signed in).
        guard signedIn == account, owner.map({ $0 == signedIn }) ?? true, given.recordedBy == nil || given.recordedBy == signedIn else {
            scheduleSelection()
            throw AppError.message("Different account. Hike kept on iPhone.")
        }
        // Recorded offline: name it now (after the account check: the track goes only to its own homelab account).
        let checkedAccount = account, checkedServer = server
        await autoName(given.id)
        // Settings may have switched account or server while naming: never send this hike into another context.
        guard account == checkedAccount, server == checkedServer, let hike = hikes.first(where: { $0.id == given.id }) else {
            throw AppError.message("The account or server changed during the upload. Nothing was uploaded.")
        }
        uploadGeneration += 1
        var sent = hike; sent.pendingUploadServer = nil; sent.keepPausesInside()  // hikes finished before that fix could not upload
        // The server's copy differs (trimmed or renamed there): the iPhone's version wins, so name the version it
        // replaces. Without it the server keeps its copy; a newer edit there since the check is reported, not lost.
        if (reviewed || (sent.baseUpdatedAt == nil && hike.source != "healthkit")), status(of: hike) == .edited, let version = remoteVersions?[hike.id], !version.isEmpty { sent.baseUpdatedAt = version }
        let saved: RouteDocument = try await request("activities/" + hike.id, method: "PUT", document: sent)
        // An index requested while this upload ran may predate it: bump again so that answer is dropped.
        uploadGeneration += 1
        guard account == checkedAccount, server == checkedServer else { return }
        // Remember the homelab's version: an edit made there later shows as "edited on server".
        guard let i = hikes.firstIndex(where: { $0.id == hike.id }) else { return }
        if hikes[i].source == "healthkit", hike.source == "ios" {
            // Health completed the track while this shorter upload was in flight.
            hikes[i].baseUpdatedAt = saved.updatedAt
            try persist()
            try await upload(hikes[i], owner: owner, reviewed: reviewed)
            return
        }
        if hike.source == "healthkit", hike.workoutSessionUUID != nil,
           saved.startedAt != hike.startedAt || saved.endedAt != hike.endedAt || saved.source != hike.source ||
               !saved.points.elementsEqual(hike.points, by: { $0.lat == $1.lat && $0.lng == $1.lng && $0.time == $1.time && $0.altitude == $1.altitude }) {
            throw AppError.message("Server copy differs. Sync to review.")
        }
        if hikes[i].points == hike.points, saved.points.elementsEqual(hike.points, by: { $0.lat == $1.lat && $0.lng == $1.lng && $0.time == $1.time }) {
            var points = hike.points
            for j in points.indices { points[j].terrainAltitude = saved.points[j].terrainAltitude }
            hikes[i].points = points
            hikes[i].elevationSource = saved.elevationSource
        }
        hikes[i].distance = saved.distance
        hikes[i].updatedAt = saved.updatedAt
        hikes[i].baseUpdatedAt = nil
        hikes[i].pendingUploadServer = nil
        remoteVersions?[hike.id] = saved.updatedAt ?? ""
        synced.insert(hike.id); try persist()
    }
    func saveConnection(server: String) async throws {
        let address = server.trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        if !address.isEmpty {
            guard let url = URL(string: address), url.scheme == "https", url.host != nil, url.user == nil, url.password == nil,
                  url.query == nil, url.fragment == nil, url.path.isEmpty, !PublicSignIn.matches(url) else {
                throw AppError.message("Enter a Tailscale HTTPS address.")
            }
        }
        if tailscaleServer != address {
            failures = AccessPath.Failures()
            tailscaleServer = address
            tailscaleLogin = nil
            tailscaleConnected = false
            UserDefaults.standard.removeObject(forKey: "tailscaleLogin")
            UserDefaults.standard.set(address, forKey: "server")
        }
        await selectConnection()
    }
}
