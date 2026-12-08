import Foundation
import HealthKit
import WatchConnectivity
import CoreLocation
import WatchKit

/// One hike on the Watch: an outdoor hiking workout (heart rate, energy, distance), its GPS route, and, when following
/// a planned route, taps on the wrist on leaving it, returning to it and at an out & back's turnaround. Everything is
/// saved to Apple Health on the Watch; the iPhone's Apple Health import brings it to the homelab.
///
/// A recorded track is never thrown away: every GPS fix is also kept in a file on the Watch, deleted only once Health
/// has the workout and every route fix. An incomplete save leaves the track on the Watch to save later.
@MainActor final class WorkoutManager: NSObject, ObservableObject {
    static let shared = WorkoutManager()

    enum Phase { case idle, starting, running, paused, saving, done }
    @Published private(set) var phase = Phase.idle {
        didSet {
            guard phase != oldValue, phase != .starting else { return }
            RecordingLink.shared.publish()
            PhoneLink.shared.updateTerrain()
        }
    }
    var recordingState: RecordingState? {
        guard !recovering, backup.workoutSessionUUID != nil, phase != .idle else { return nil }
        let status: RecordingState.Phase = phase == .starting || phase == .running ? .running : phase == .paused ? .paused : .ended
        return RecordingState(device: .watch, workoutSessionUUID: backup.workoutSessionUUID, alternateSession: backup.phoneSession,
                              watchHealth: healthStatus, phase: status,
                              routeId: backup.routeId, routeName: backup.routeName, turnaround: backup.turnaround, started: (started ?? backup.start).timeIntervalSince1970,
                              elapsed: elapsed(at: .now), distance: covered, gain: climb)
    }
    var healthStatus: RecordingState.WatchHealth? {
        switch phase {
        case .running, .paused: return .recording
        case .saving: return .saving
        case .done: return saved ? .saved : backup.inHealth == true ? .needsRoute : .failed
        case .idle, .starting: return nil
        }
    }
    @Published private(set) var heartRate = 0.0
    @Published private(set) var energy = 0.0
    @Published private(set) var climb = 0.0
    /// Metres from the route while off it.
    @Published private(set) var offBy: Double?
    @Published private(set) var joined = false
    @Published private(set) var route: WatchRoute?
    /// The latest GPS fix and direction of travel (degrees from north; nil until you have moved), for the wireframe view.
    @Published private(set) var here: CLLocation?
    @Published private(set) var heading: Double?
    /// Whether the latest fix was at walking pace with a usable course, and the compass (degrees; nil while it is
    /// off): standing or shuffling, the compass says which way you face. It reports only turns of `compassStep`
    /// degrees or more, as they are (the view glides to each), so a still wrist costs no redraws.
    @Published private(set) var striding = false
    @Published private(set) var compass: Double?
    var facing: Double? { Wireframe.facing(course: heading, moving: striding, compass: compass) }
    private var compassOn = false
    private static let walking = 0.8, courseEase = 0.35, compassStep = 6.0
    /// For the health page: the workout's average heart rate, the energy burned at rest meanwhile (0 until Health
    /// says), when it began, and a lap for every kilometre or mile (its time and average heart rate, 0 if unknown).
    @Published private(set) var averageHeartRate = 0.0
    /// The most your heart should beat, from your age in Health (208 − 0.7 × age): nil without a birth date.
    @Published private(set) var maxHeartRate: Double?
    @Published private(set) var restingEnergy = 0.0
    @Published private(set) var started: Date?
    struct Lap: Codable, Equatable { var seconds: Double, metres: Double, heartRate: Double }
    @Published private(set) var laps: [Lap] = []
    private var lap = PaceState.Lap()
    /// The ground covered fix to fix, and the part of it (and the time) spent actually moving: pace without the stops.
    @Published private(set) var path = 0.0
    @Published private(set) var movingSeconds = 0.0
    @Published private(set) var verticalRate: Double?
    // A bounded overlay; the backup retains the entire track independently.
    private(set) var breadcrumb: [Wireframe.BreadcrumbLeg] = []
    private static let breadcrumbLimit = 120
    private var lastFix: CLLocation?
    /// Pace is trusted after the first 200 metres of moving.
    private static let paceAfter = 200.0, lowBattery: Float = 0.2, checkEvery: TimeInterval = 30, usualGap = 15.0, saverGap = 90.0
    /// The time left at your moving pace (stops not counted); nil without a route or before a pace is known.
    var timeLeft: TimeInterval? {
        guard let line, covered >= Self.paceAfter, movingSeconds > 0 else { return nil }
        return max(0, line.length - progress) * movingSeconds / covered
    }
    /// The distance walked: accepted GPS legs, reset at every pause.
    var covered: Double { path }
    /// "Sunset 4:52 PM: turn back by 3:10 PM to finish in daylight", once the time left runs past sunset.
    @Published private(set) var sunsetNote: String?
    private var sunset: Date?, sunsetAsked = Date.distantPast, sunsetWarned = false, checked = Date.distantPast
    #if DEBUG
    private var simSunset: Date?
    #endif
    /// Saving battery (Low Power Mode, or a low battery, unless turned off on the controls page): coarser GPS, no
    /// compass, no gliding and no contours.
    @Published private(set) var saver = false
    static let saverKey = WatchPreferences.saverKey
    /// The last hike reached Apple Health (its details may be unreadable until the Watch is unlocked).
    @Published private(set) var finishedBackupName: String?
    var finishedBackup: URL? { finishedBackupName.map { Self.folder.appendingPathComponent($0) } }
    @Published private(set) var retryMessage: String?
    @Published private(set) var saved = false
    @Published private(set) var duration: TimeInterval = 0
    /// Tracks kept on the Watch whose save did not complete.
    @Published private(set) var unsaved: [URL] = []
    @Published var error: String?

    private let health = HKHealthStore()
    private let location = CLLocationManager()
    /// Where the Watch last knew it was, before this hike's first fix.
    @Published private var approximate: CLLocation?
    var mapFix: CLLocation? {
        if let here { return here }
        guard let fix = approximate ?? location.location, (0...1000).contains(fix.horizontalAccuracy),
              abs(fix.timestamp.timeIntervalSinceNow) < 300, CLLocationCoordinate2DIsValid(fix.coordinate) else { return nil }
        return fix
    }
    private var pendingPhase: Phase?
    private var session: HKWorkoutSession?
    private var builder: HKLiveWorkoutBuilder?
    private var routeBuilder: HKWorkoutRouteBuilder?
    private var routeWrite: Task<Void, Never>?
    /// The route being followed, measured once.
    private(set) var line: RouteLine?
    /// Metres along the route you have reached (never goes back): what is left is line.length - progress.
    @Published private(set) var progress = 0.0
    private var turn: CLLocation?
    private var turnAlong: Double?
    private var straying = Straying()
    /// Past the turnaround: an out & back's, or where you turned round (`turnAround`).
    @Published private(set) var turned = false
    /// Walking back along the route you came by: asked "Turning around?" (with a tap on the wrist).
    @Published private(set) var askTurn = false
    private var reversal = Reversal()
    /// Keep the original beside the track. Recovery folds it at the saved distance along this path.
    private var plannedRoute: WatchRoute?
    private var runningSince = Date.distantPast
    private let altimeter = HikingAltimeter()
    private var walked = WalkedTrack()
    private var lastAnchorTime: Date?
    private var dryStart: Date?
    private var backup = TrackBackup()
    private var lastBackup = Date.distantPast
    /// Asking HealthKit for a workout to carry on (it may also hand one back a little later, by itself).
    private var recovering = false
    // HealthKit can deliver historical transitions after reattaching the delegate.
    private var phaseHapticsAfter = Date.distantPast
    @Published private(set) var savingBackups = Set<String>()
    /// The track shelved when HealthKit said there was no workout, should one turn up after all; and a hike whose unreadable backup could not be moved aside
    /// (it writes none, rather than write over it).
    private var shelved: URL?, backupBlocked = false

    private static let folder = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
    static let activeURL = folder.appendingPathComponent("active-track.json")
    /// The route of the hike in progress (with its terrain), written once rather than with every backup of the track.
    private static let routeURL = folder.appendingPathComponent("active-route.json")
    /// How long HealthKit gets to hand back a workout before its track is shelved as unsaved, and how long the last
    /// route points get to reach Health before the hike is finished without them (seconds).
    private static let recoveryGrace = 5.0, routeWriteGrace = 10.0

    override init() {
        super.init()
        location.delegate = self; location.activityType = .fitness; location.desiredAccuracy = kCLLocationAccuracyBest
        refreshUnsaved()
        if FileManager.default.fileExists(atPath: Self.activeURL.path) { recover() }
    }

    func elapsed(at date: Date) -> TimeInterval { builder?.elapsedTime(at: date) ?? duration + (dryStart.map { date.timeIntervalSince($0) } ?? 0) }

    // ---- Start ----
    func start(following choice: WatchRoute?, joining expected: UUID? = nil) async {
        guard phase == .idle || phase == .done else { return }
        let peer = RecordingLink.shared.remote
        if let expected, peer?.sessions.contains(expected) != true { return }
        let route: WatchRoute?
        if let id = peer?.routeId { route = PhoneLink.shared.routes.first { $0.id == id } }
        else { route = choice }
        let sessionID = peer?.workoutSessionUUID ?? UUID()
        // Discarded on the iPhone before this Watch got going: nothing to record.
        guard !RecordingLink.shared.isClosed(sessionID) else { return }
        phase = .starting; reset(); setRoute(route)
        backup.workoutSessionUUID = sessionID
        backup.phoneSession = peer?.alternateSession ?? peer?.workoutSessionUUID
        backup.routeId = peer?.routeId ?? route?.id
        backup.routeName = peer?.routeName ?? route?.name
        let attempt = backup.watchTrackID
        if peer?.sharedPause == true { pendingPhase = .paused }
        #if DEBUG
        // Simulator checks (debug builds only): `-dryRun YES` follows the route with GPS but records no workout,
        // since the Simulator's Health sheet cannot be answered from a script.
        if UserDefaults.standard.bool(forKey: "dryRun") {
            dryStart = Date(); if location.authorizationStatus == .notDetermined { location.requestWhenInUseAuthorization() }
            // `-simHeartRate N` shows the heart-rate zones without a workout.
            let bpm = UserDefaults.standard.double(forKey: "simHeartRate")
            if bpm > 0 { heartRate = bpm; maxHeartRate = 185 }
            beganRunning(); return
        }
        #endif
        var created: HKWorkoutSession?, ownsBackup = false
        do {
            // Energy at rest is only read (for the total); Health asks once more for it.
            let share: Set<HKSampleType> = [.workoutType(), HKSeriesType.workoutRoute(), HKQuantityType(.activeEnergyBurned), HKQuantityType(.distanceWalkingRunning), HKQuantityType(.heartRate)]
            let read: Set<HKObjectType> = [.workoutType(), HKSeriesType.workoutRoute(), HKQuantityType(.heartRate), HKQuantityType(.activeEnergyBurned), HKQuantityType(.basalEnergyBurned), HKQuantityType(.distanceWalkingRunning), HKCharacteristicType(.dateOfBirth)]
            try await health.requestAuthorization(toShare: share, read: read)
            maxHeartRate = Self.maxHeartRate(health)
            guard canContinueStart(attempt) else { return }
            // Without saving workouts and their routes there is nothing to bring home: say so instead of a hollow hike.
            guard health.authorizationStatus(for: .workoutType()) == .sharingAuthorized, health.authorizationStatus(for: HKSeriesType.workoutRoute()) == .sharingAuthorized else {
                throw Failure("Allow Workouts and Workout Routes in Settings › Health")
            }
            switch location.authorizationStatus {
            case .denied, .restricted: throw Failure("Turn on Location in Settings")
            case .notDetermined: location.requestWhenInUseAuthorization()
            default: break
            }
            let config = HKWorkoutConfiguration(); config.activityType = .hiking; config.locationType = .outdoor
            let session = try HKWorkoutSession(healthStore: health, configuration: config); created = session
            let builder = session.associatedWorkoutBuilder()
            builder.dataSource = HKLiveWorkoutDataSource(healthStore: health, workoutConfiguration: config)
            attach(session, builder)
            let now = Date()
            do { try archiveActive() }
            catch CocoaError.fileNoSuchFile { }
            catch CocoaError.fileReadNoSuchFile { }
            started = now
            backup.start = now
            ownsBackup = true; writeRoute(); writeBackup(); runningSince = now
            session.startActivity(with: now)
            try await builder.beginCollection(at: now)
            guard canContinueStart(attempt), self.session === session else { return }
            beganRunning()
        } catch {
            // A session already started must not run on with no controls: end it and forget it.
            guard canContinueStart(attempt) else { return }
            created?.end(); session = nil; builder = nil; routeBuilder = nil
            if ownsBackup { shelveActive(withRoute: true) }
            self.error = (error as? Failure)?.message ?? "Could not start the workout: \(error.localizedDescription)"; phase = .idle
        }
    }

    // A late authorization or builder completion belongs only to the start that requested it.
    private func canContinueStart(_ attempt: UUID) -> Bool {
        guard backup.watchTrackID == attempt, phase == .starting else { return false }
        RecordingLink.shared.reconcileCurrent()
        return phase == .starting
    }

    private func beganRunning() {
        altimeter.start(); location.startUpdatingLocation()
        phase = .running
        completePhaseChange()
        RecordingLink.shared.reconcileCurrent()
    }

    /// The Watch UUID stays stable. The iPhone's document UUID remains a valid control address.
    func observePhone(_ state: RecordingState, routes: [WatchRoute]) {
        guard let local = recordingState, local.phase != .ended, let id = state.workoutSessionUUID,
              local.matches(state) || (backup.phoneSession == nil && state.phase != .ended && RecordingLink.shared.remote == state) else { return }
        let phoneID = state.alternateSession ?? id
        let oldID = backup.phoneSession, oldRoute = backup.routeId
        backup.phoneSession = phoneID
        if let id = state.routeId, state.suppliesRoute(over: local) {
            backup.routeId = id
            if let name = state.routeName { backup.routeName = name }
            if route?.id != id {
                backup.turnaround = nil; backup.turnaroundAlong = nil
                setRoute(routes.first { $0.id == id })
                progress = 0; joined = false; turned = false; askTurn = false; reversal = Reversal(); straying = Straying(); offBy = nil
                if session != nil { writeRoute() }
            }
        }
        if oldID != phoneID || oldRoute != backup.routeId { writeBackup(); RecordingLink.shared.publish() }
    }

    /// The route is part of the workout (a series of its builder), so finishing the workout saves it too.
    private func attach(_ session: HKWorkoutSession, _ builder: HKLiveWorkoutBuilder) {
        builder.dataSource?.disableCollection(for: HKQuantityType(.distanceWalkingRunning))
        session.delegate = self; builder.delegate = self
        self.session = session; self.builder = builder
        routeBuilder = builder.seriesBuilder(for: HKSeriesType.workoutRoute()) as? HKWorkoutRouteBuilder
    }

    private func setRoute(_ route: WatchRoute?) {
        plannedRoute = route
        installRoute(route)
        if let point = backup.turnaround { fold(at: point, along: backup.turnaroundAlong) }
    }

    private func installRoute(_ route: WatchRoute?) {
        self.route = route
        line = route.flatMap { RouteLine($0.coordinates) }
        let apex = route?.turnaround.flatMap(WatchRoute.coordinate) ?? line.map { $0.point(at: $0.length / 2) }
        turn = route?.outAndBack == true ? apex.map { CLLocation(latitude: $0.latitude, longitude: $0.longitude) } : nil
        turnAlong = turn.flatMap { line?.nearest($0.coordinate).along }

    }

    /// Keep the chosen path for the duration of a hike, including recovery. A later download
    /// can supply terrain or a new name for that path without changing what progress means.
    func refreshRoute(from routes: [WatchRoute]) {
        if route == nil, let id = backup.routeId, let next = routes.first(where: { $0.id == id }), phase != .idle {
            setRoute(next)
            if session != nil {
                writeRoute()
                if backup.turnaroundAlong != nil { writeBackup() }
            }
            return
        }
        guard let route = plannedRoute, let next = routes.first(where: { $0.id == route.id }),
              next.samePath(as: route), next != route else { return }
        var updated = next
        updated.terrain = next.terrain ?? route.terrain
        updated.profile = next.profile ?? route.profile
        let reached = progress
        setRoute(updated)
        progress = reached
        backup.routeName = next.name; writeRoute()
    }

    /// Resolve an active backup against HealthKit before a new hike can overwrite it. Asked at launch, and again when
    /// HealthKit hands the workout back by itself (which can be a moment later). The track is shelved as unsaved only
    /// when HealthKit says outright that there is no workout, after a short grace; an error leaves it where it is
    /// (a new hike shelves it then). A workout that turns up after the shelving gets its track and route back.
    func recover() {
        guard phase == .idle || recovering else { return }
        phase = .starting; recovering = true
        health.recoverActiveWorkoutSession { session, error in
            Task { @MainActor in
                // An earlier answer, or a new hike, already has a workout.
                guard self.session == nil, self.recovering || self.phase == .idle else { return }
                guard let session else {
                    guard self.recovering else { return }
                    self.recovering = false; self.phase = .idle
                    if error != nil { self.error = "Couldn't recover the workout. The track is kept."; return }
                    try? await Task.sleep(for: .seconds(Self.recoveryGrace))
                    if self.session == nil, self.phase == .idle { self.shelved = self.shelveActive(withRoute: true) }
                    return
                }
                self.recovering = false
                let builder = session.associatedWorkoutBuilder()
                builder.dataSource = HKLiveWorkoutDataSource(healthStore: self.health, workoutConfiguration: session.workoutConfiguration)
                self.attach(session, builder)
                // Shelved a moment ago, before this workout turned up: its track and route come back.
                if let shelved = self.shelved, !FileManager.default.fileExists(atPath: Self.activeURL.path) {
                    do {
                        try FileManager.default.moveItem(at: shelved, to: Self.activeURL)
                        try? FileManager.default.moveItem(at: Self.route(of: shelved), to: Self.routeURL)
                    } catch { self.error = "The earlier track is still under Unsaved hikes." }
                    self.refreshUnsaved()
                }
                self.shelved = nil
                // No file: nil. A file that cannot be read is set aside (its route stays: the hike goes on with it),
                // never written over: if it cannot be moved, this hike writes no backups at all.
                var saved: TrackBackup?
                do { saved = try JSONDecoder().decode(TrackBackup.self, from: Data(contentsOf: Self.activeURL)) }
                catch CocoaError.fileReadNoSuchFile { }
                catch {
                    self.backupBlocked = self.shelveActive(withRoute: false) == nil
                    self.error = self.backupBlocked ? "The previous GPS backup cannot be read or moved. It is protected." : "The unreadable GPS backup was kept under Unsaved hikes."
                }
                self.backup = TrackBackup(workoutSessionUUID: UUID(), start: session.startDate ?? Date())
                // With no backup to take it from, Elapsed still counts from the session's own start.
                self.started = self.backup.start
                if let saved {
                    self.backup = saved
                    if self.backup.workoutSessionUUID == nil { self.backup.workoutSessionUUID = UUID() }
                    self.started = saved.start
                    let routes = PhoneLink.savedRoutes(), kept = (try? Data(contentsOf: Self.routeURL)).flatMap { try? JSONDecoder().decode(WatchRoute.self, from: $0) }
                    if saved.turnaround != nil, saved.turnaroundAlong == nil, let state = saved.state {
                        self.progress = state.progress; self.joined = state.joined
                    }
                    self.setRoute(kept.flatMap { $0.id == saved.routeId ? $0 : nil } ?? saved.route ?? routes.first { $0.id == saved.routeId })
                    self.refreshRoute(from: routes)
                    let recent = saved.fixes.suffix(Self.breadcrumbLimit + 1)
                    self.breadcrumb = zip(recent, recent.dropFirst()).compactMap { a, b in
                        b.drawsFromPrevious == true ? .init(from: a.location.coordinate, to: b.location.coordinate) : nil
                    }
                    self.here = saved.fixes.last?.location
                    if let state = saved.state {
                        self.climb = state.climb
                        // A peer's turn can reach the backup before the route download does.
                        if saved.turnaround == nil || state.turned {
                            self.progress = state.progress; self.joined = state.joined; self.turned = state.turned
                        }
                        self.straying = state.straying; self.offBy = state.straying.off
                        if let pace = state.pace { self.laps = pace.laps; self.lap = pace.lap; self.path = pace.path; self.movingSeconds = pace.movingSeconds; self.sunsetWarned = pace.sunsetWarned }
                    } else {
                        // Older backups only have fixes. Reconstruct guidance without playing historical alerts.
                        for fix in saved.fixes { self.follow(fix.location, notify: false) }
                    }
                }
                self.walked = self.backup.workoutTrack.walked
                self.path = self.walked.metres; self.climb = self.walked.climb.total
                self.writeBackup()
                self.updateMetrics(builder)
                if session.state == .ended {
                    RecordingLink.shared.reconcileCurrent()
                    guard self.session === session else { return }
                    if self.backup.endRequested == true, let id = self.backup.workoutSessionUUID, !RecordingLink.shared.isClosed(id) { RecordingLink.shared.userControl(.ended) }
                    self.phase = .saving
                    await self.finish(at: session.endDate ?? Date())
                    return
                }
                self.phaseHapticsAfter = Date()
                self.phase = session.state == .paused ? .paused : .running
                if self.phase == .running { self.altimeter.start(); self.location.startUpdatingLocation() }
                RecordingLink.shared.reconcileCurrent()
            }
        }
    }

    func pause() { requestPhase(.paused) }
    func resume() { requestPhase(.running) }

    private func requestPhase(_ target: Phase) {
        if phase == .starting { pendingPhase = target; return }
        guard phase == .running || phase == .paused else { return }
        // HealthKit reports a transition asynchronously. A second tap or a queued
        // peer command changes the destination even while the first change is in flight.
        if pendingPhase != nil { pendingPhase = target; return }
        guard phase != target else { return }
        pendingPhase = target
        if let session {
            if target == .paused { session.pause() } else { session.resume() }
        } else if target == .paused {
            duration = elapsed(at: .now); dryStart = nil; didPause(at: .now)
        } else { dryStart = Date(); didResume(at: .now) }
    }

    private func completePhaseChange() {
        let target = pendingPhase
        pendingPhase = nil
        if let target, target != phase { requestPhase(target) }
    }
    private func didPause(at date: Date) {
        if !recovering && date > phaseHapticsAfter { WKInterfaceDevice.current().play(.stop) }
        backup.pauses = (backup.pauses ?? []) + [.init(from: date)]
        verticalRate = nil; phase = .paused; useCompass(false); straying.pause(); reversal.reset()
        altimeter.stop(); location.stopUpdatingLocation(); writeBackup(); completePhaseChange()
    }
    private func didResume(at date: Date) {
        if !recovering && date > phaseHapticsAfter { WKInterfaceDevice.current().play(.start) }
        if let i = backup.pauses?.indices.last, backup.pauses?[i].to == nil { backup.pauses?[i].to = date; writeBackup() }
        phase = .running; runningSince = date; walked.resume(); lastAnchorTime = nil; lastFix = nil; altimeter.start(); location.startUpdatingLocation(); completePhaseChange()
    }

    func discardHike(notifyPeer: Bool = true) {
        guard let state = recordingState, state.phase != .ended, let id = state.workoutSessionUUID else { return }
        if notifyPeer { RecordingLink.shared.sendDiscard(id) }
        altimeter.stop(); location.stopUpdatingLocation(); useCompass(false)
        session?.end()
        dropDiscarded()
        RecordingLink.shared.backupDiscarded(session: id)
    }

    private func dropDiscarded() {
        builder?.discardWorkout()
        // Before authorization there is no backup for this attempt. Any file belongs to an older hike.
        if session != nil, !backupBlocked {
            try? FileManager.default.removeItem(at: Self.activeURL)
            try? FileManager.default.removeItem(at: Self.routeURL)
        }
        session = nil; builder = nil; routeBuilder = nil; routeWrite = nil; dryStart = nil
        dismiss()
    }

    func end(notifyPeer: Bool = true) {
        guard let state = recordingState, state.phase != .ended else { return }
        if notifyPeer {
            backup.endRequested = true; writeBackup()
            RecordingLink.shared.userControl(.ended)
        }
        altimeter.stop(); location.stopUpdatingLocation(); useCompass(false)
        if let session { phase = .saving; session.end() }
        else if phase == .starting { dismiss() }
        else { dryStart = nil; phase = .done }
    }

    /// Back to the start screen after the summary.
    func dismiss() { phase = .idle; saved = false; setRoute(nil); here = nil; approximate = nil; heading = nil; striding = false; useCompass(false) }
    /// Turns the compass on or off (the wireframe view asks for it only while it shows): it costs battery.
    func useCompass(_ on: Bool) {
        let on = on && phase == .running && !saver && CLLocationManager.headingAvailable()
        guard on != compassOn else { return }
        compassOn = on
        if on { location.headingFilter = Self.compassStep; location.startUpdatingHeading() } else { location.stopUpdatingHeading(); compass = nil }
    }

    /// 208 − 0.7 × age (Tanaka), from the birth date in Health; nil when there is none or it may not be read.
    private static func maxHeartRate(_ health: HKHealthStore) -> Double? {
        guard let born = (try? health.dateOfBirthComponents())?.date,
              let age = Calendar.current.dateComponents([.year], from: born, to: Date()).year, (10...100).contains(age) else { return nil }
        return 208 - 0.7 * Double(age)
    }

    private func reset() {
        pendingPhase = nil
        finishedBackupName = nil; retryMessage = nil
        heartRate = 0; energy = 0; climb = 0; offBy = nil; joined = false; saved = false; duration = 0; error = nil
        straying = Straying(); turned = false; askTurn = false; reversal = Reversal(); progress = 0; walked = WalkedTrack(); lastAnchorTime = nil
        here = nil; approximate = nil; heading = nil; striding = false; backup = TrackBackup(); runningSince = Date()
        averageHeartRate = 0; restingEnergy = 0; started = Date(); laps = []; lap = PaceState.Lap(); path = 0; movingSeconds = 0; lastFix = nil; verticalRate = nil; breadcrumb = []
        sunsetNote = nil; sunsetHidden = nil; sunset = nil; sunsetWarned = false; checked = .distantPast; backupBlocked = false; shelved = nil; judgeSaver()
    }

    // ---- Saving ----
    private var finishingWorkout = false
    private func finish(at end: Date) async {
        guard let builder, !finishingWorkout else { return }
        finishingWorkout = true
        defer { finishingWorkout = false }
        writeBackup()
        // The last route points get a moment to reach Health; a write that hangs must not keep the hike from saving.
        if let write = routeWrite {
            await withCheckedContinuation { (waiting: CheckedContinuation<Void, Never>) in
                var done = false
                let go = { if !done { done = true; waiting.resume() } }
                Task { @MainActor in await write.value; go() }
                Task { @MainActor in try? await Task.sleep(for: .seconds(Self.routeWriteGrace)); go() }
            }
        }
        routeWrite = nil
        do {
            if builder.endDate == nil {
                await addDistance(backup.workoutTrack, to: builder)
                try await builder.endCollection(at: end)
            }
            var metadata: [String: Any] = [:]
            if let origin = backup.elevationSource {
                metadata[WatchMetadata.elevationSource] = origin
                metadata[HKMetadataKeyElevationAscended] = HKQuantity(unit: .meter(), doubleValue: climb)
            }
            metadata[WatchMetadata.session] = backup.workoutSessionUUID?.uuidString
            metadata[WatchMetadata.phoneSession] = backup.phoneSession?.uuidString
            metadata[HKMetadataKeySyncIdentifier] = "route-crafter-" + (backup.workoutSessionUUID ?? backup.watchTrackID).uuidString
            metadata[HKMetadataKeySyncVersion] = 1
            metadata[WatchMetadata.watchTrack] = backup.watchTrackID.uuidString
            metadata[WatchMetadata.fixCount] = backup.fixes.count
            metadata[WatchMetadata.routeId] = backup.routeId
            metadata[WatchMetadata.routeName] = backup.routeName
            metadata.merge(Self.weatherMetadata(backup.weather)) { a, _ in a }
            try await builder.addMetadata(metadata)
            duration = builder.elapsedTime(at: end)
            // nil without an error: saved, but unreadable while the Watch is locked.
            let workout = try await builder.finishWorkout()
            // Fitness draws the map from the route attached to the workout: check Health really has it. Without it the
            // track is kept and attached just below (as Retry would), so the workout never stays without its map.
            var routed = routeBuilder != nil && (backup.confirmedFixes ?? 0) == backup.fixes.count
            if routed, let workout {
                // The live route can become readable a moment after the workout: look a few times before calling it
                // missing (attaching a second, recovered route otherwise).
                for attempt in 0..<4 {
                    let routes: [HKWorkoutRoute]? = try? await samples(HKSeriesType.workoutRoute(), matching: HKQuery.predicateForObjects(from: workout))
                    routed = routes.map { !$0.isEmpty } ?? true// unreadable (Watch locked): trust the confirmed writes
                    if routed || attempt == 3 { break }
                    try? await Task.sleep(for: .seconds(1))
                }
            }
            if routed {
                saved = true
                WKInterfaceDevice.current().play(.success)
                if !backupBlocked {
                    try? FileManager.default.removeItem(at: Self.activeURL)
                    try? FileManager.default.removeItem(at: Self.routeURL)
                }
            } else {
                backup.inHealth = true
            }
        } catch {
            // The summary shows the save outcome. Leave unrelated recorder errors intact.
            saved = false
        }
        if !saved {
            do { finishedBackupName = try keepFinishedBackup().lastPathComponent }
            catch { self.error = [self.error, "Could not archive the GPS track."].compactMap { $0 }.joined(separator: " ") }
        }
        if let state = recordingState {
            RecordingLink.shared.finishedOnWatch(state.sessions)
            if saved { for id in Set(state.sessions) { RecordingLink.shared.confirmHealthSave(id) } }
        }
        session = nil; self.builder = nil; routeBuilder = nil; phase = .done
        // The route did not reach Health with the workout: attach it now from the kept track (Retry stays if this fails).
        if !saved, let url = finishedBackup { await save(url) }
    }
    /// Weather and Humidity for the workout in Apple Health (Fitness shows them).
    static func weatherMetadata(_ weather: HikeWeather?) -> [String: Any] {
        guard let weather else { return [:] }
        var out: [String: Any] = [HKMetadataKeyWeatherTemperature: HKQuantity(unit: .degreeCelsius(), doubleValue: weather.celsius)]
        if let h = weather.humidity { out[HKMetadataKeyWeatherHumidity] = HKQuantity(unit: .percent(), doubleValue: h / 100) }
        return out
    }
    private var weatherAsked = Date.distantPast
    /// Asks the iPhone (which asks your server) for the weather where you are, once it has a fix; again every five
    /// minutes until it has an answer.
    private func askWeather(_ fix: CLLocation) {
        guard backup.weather == nil, Date().timeIntervalSince(weatherAsked) > 300, WCSession.isSupported() else { return }
        let session = WCSession.default
        guard session.activationState == .activated, session.isReachable else { return }
        weatherAsked = Date()
        let hike = backup.start
        session.sendMessage(["weatherRequest": true, "weatherLat": fix.coordinate.latitude, "weatherLng": fix.coordinate.longitude], replyHandler: { reply in
            let weather = HikeWeather(current: reply["current"] as? [String: Any])
            Task { @MainActor in if let weather, self.backup.start == hike, self.backup.weather == nil { self.backup.weather = weather; self.writeBackup() } }
        }, errorHandler: nil)
    }

    private func keepFinishedBackup() throws -> URL {
        // Write all fixes before moving the active file. An older unreadable active file belongs to another recovery.
        if backupBlocked {
            let url = Self.folder.appendingPathComponent("unsaved-" + UUID().uuidString + ".json")
            try JSONEncoder().encode(backup).write(to: url, options: .atomic)
            refreshUnsaved()
            return url
        } else {
            try JSONEncoder().encode(backup).write(to: Self.activeURL, options: .atomic)
            return try archiveActive()
        }
    }

    /// Removes a track kept on the Watch (one that cannot be read, or that Health already has).
    func discard(_ url: URL) {
        guard !savingBackups.contains(url.lastPathComponent) else { return }
        let track = (try? Data(contentsOf: url)).flatMap { try? JSONDecoder().decode(TrackBackup.self, from: $0) }
        do {
            try FileManager.default.removeItem(at: url)
            try? FileManager.default.removeItem(at: Self.route(of: url))
            if let id = track?.workoutSessionUUID { RecordingLink.shared.backupDiscarded(session: id) }
            refreshUnsaved()
        } catch { self.error = "Couldn’t discard this track." }
    }

    /// Saves a track kept on the Watch as a hiking workout with its route.
    func save(_ url: URL) async {
        let name = url.lastPathComponent
        guard savingBackups.insert(name).inserted else { return }
        if finishedBackupName == name { retryMessage = nil }
        defer { savingBackups.remove(name); refreshUnsaved() }
        do {
            guard var track = try? JSONDecoder().decode(TrackBackup.self, from: Data(contentsOf: url)) else { throw Failure("This track cannot be read") }
            if track.workoutSessionUUID == nil { track.workoutSessionUUID = UUID() }
            // Persist the lookup key before any operation that could commit a workout.
            try JSONEncoder().encode(track).write(to: url, options: .atomic)
            let fixes = track.fixes.map(\.location)
            guard let first = fixes.first, let last = fixes.last else {
                throw Failure("This track has no GPS fixes")
            }
            var identities = [HKQuery.predicateForObjects(withMetadataKey: WatchMetadata.watchTrack, allowedValues: [track.watchTrackID.uuidString])]
            let sessions = [track.workoutSessionUUID, track.phoneSession].compactMap { $0?.uuidString }
            if !sessions.isEmpty {
                identities.append(HKQuery.predicateForObjects(withMetadataKey: WatchMetadata.session, allowedValues: sessions))
            }
            var existing: [HKWorkout] = try await samples(.workoutType(), matching: NSCompoundPredicate(orPredicateWithSubpredicates: identities))
            if existing.isEmpty, track.inHealth == true {
                let dates = HKQuery.predicateForSamples(withStart: track.start.addingTimeInterval(-1), end: track.start.addingTimeInterval(1), options: .strictStartDate)
                let source = HKQuery.predicateForObjects(from: HKSource.default())
                let candidates: [HKWorkout] = try await samples(.workoutType(), matching: NSCompoundPredicate(andPredicateWithSubpredicates: [dates, source]))
                existing = candidates.filter { abs($0.startDate.timeIntervalSince(track.start)) < 0.001 && $0.workoutActivityType == .hiking }
                guard existing.count == 1 else { throw Failure("Original workout not found") }
            }
            let workout: HKWorkout
            if let saved = existing.first {
                workout = saved
            } else {
                let config = HKWorkoutConfiguration(); config.activityType = .hiking; config.locationType = .outdoor
                let builder = HKWorkoutBuilder(healthStore: health, configuration: config, device: .local())
                try await builder.beginCollection(at: min(track.start, first.timestamp))
                // Its pauses, inside the workout (it ends at the last fix).
                let events = (track.pauses ?? []).filter { $0.from < last.timestamp }.flatMap { pause in
                    [HKWorkoutEvent(type: .pause, dateInterval: DateInterval(start: pause.from, duration: 0), metadata: nil),
                     HKWorkoutEvent(type: .resume, dateInterval: DateInterval(start: min(pause.to ?? last.timestamp, last.timestamp), duration: 0), metadata: nil)]
                }
                if !events.isEmpty { try await builder.addWorkoutEvents(events) }
                let measured = track.workoutTrack
                await addDistance(measured, to: builder)
                try await builder.endCollection(at: last.timestamp)
                var metadata: [String: Any] = [WatchMetadata.watchTrack: track.watchTrackID.uuidString, WatchMetadata.fixCount: fixes.count,
                                               HKMetadataKeySyncIdentifier: "route-crafter-" + (track.workoutSessionUUID ?? track.watchTrackID).uuidString,
                                               HKMetadataKeySyncVersion: 1]
                if let origin = track.elevationSource {
                    metadata[WatchMetadata.elevationSource] = origin
                    metadata[HKMetadataKeyElevationAscended] = HKQuantity(unit: .meter(), doubleValue: measured.walked.climb.total)
                }
                metadata[WatchMetadata.session] = track.workoutSessionUUID?.uuidString
                metadata[WatchMetadata.phoneSession] = track.phoneSession?.uuidString
                if let id = track.routeId, let name = track.routeName { metadata[WatchMetadata.routeId] = id; metadata[WatchMetadata.routeName] = name }
                metadata.merge(Self.weatherMetadata(track.weather)) { a, _ in a }
                try await builder.addMetadata(metadata)
                let finished = try await builder.finishWorkout()
                track.inHealth = true
                try JSONEncoder().encode(track).write(to: url, options: .atomic)
                guard let finished else { throw Failure("Unlock your Watch and try again") }
                workout = finished
            }
            let routes: [HKWorkoutRoute] = try await samples(HKSeriesType.workoutRoute(), matching: HKQuery.predicateForObjects(from: workout))
            if !routes.contains(where: { $0.metadata?[WatchMetadata.recoveredRoute] as? String == track.watchTrackID.uuidString }) {
                let routeBuilder = HKWorkoutRouteBuilder(healthStore: health, device: .local())
                for start in stride(from: 0, to: fixes.count, by: 500) {
                    try await routeBuilder.insertRouteData(Array(fixes[start..<min(start + 500, fixes.count)]))
                }
                var metadata = [WatchMetadata.recoveredRoute: track.watchTrackID.uuidString]
                metadata[WatchMetadata.session] = track.workoutSessionUUID?.uuidString
                try await routeBuilder.finishRoute(with: workout, metadata: metadata)
            }
            if let id = track.workoutSessionUUID { RecordingLink.shared.backupSaved(session: id, workoutSession: workout.metadata?[WatchMetadata.session] as? String) }
            try FileManager.default.removeItem(at: url); try? FileManager.default.removeItem(at: Self.route(of: url))
            if phase == .done, finishedBackupName == name {
                saved = true
                finishedBackupName = nil
            }
            WKInterfaceDevice.current().play(.success)
        } catch {
            let message = (error as? Failure).map { "\($0.message)." } ?? "Couldn’t save to Apple Health."
            if phase == .done, finishedBackupName == name { retryMessage = message }
            else { self.error = message }
        }
    }

    private func samples<T: HKSample>(_ type: HKSampleType, matching predicate: NSPredicate) async throws -> [T] {
        try await withCheckedThrowingContinuation { continuation in
            health.execute(HKSampleQuery(sampleType: type, predicate: predicate, limit: HKObjectQueryNoLimit, sortDescriptors: nil) { _, results, error in
                if let error { continuation.resume(throwing: error) }
                else { continuation.resume(returning: results as? [T] ?? []) }
            })
        }
    }

    // ---- The backup file ----
    private func writeBackup() {
        // A dry run (simulator checks) records nothing, so it keeps nothing either.
        guard dryStart == nil, session != nil, !backupBlocked else { return }
        backup.state = .init(climb: climb, climbRef: walked.climb.reference, progress: progress, joined: joined, turned: turned, straying: straying,
                             pace: .init(laps: laps, lap: lap, path: path, movingSeconds: movingSeconds, sunsetWarned: sunsetWarned))
        do {
            try JSONEncoder().encode(backup).write(to: Self.activeURL, options: .atomic)
            lastBackup = Date()
        } catch { self.error = "Could not update the GPS backup: \(error.localizedDescription)" }
    }
    /// The route goes in its own file, once per hike (and when a download improves it): with its terrain it is far
    /// bigger than the track's regular backups need to carry.
    private func writeRoute() {
        guard !backupBlocked else { return }
        guard dryStart == nil, session != nil, let plannedRoute, let data = try? JSONEncoder().encode(plannedRoute) else { try? FileManager.default.removeItem(at: Self.routeURL); return }
        try? data.write(to: Self.routeURL, options: .atomic)
    }
    /// The active track becomes an unsaved hike (kept, listed on the start screen); returns where it went. Its route
    /// goes with it (`withRoute`) as a file of the same name, so a hike that resumes after all can have both back;
    /// it stays when the hike goes on.
    @discardableResult private func shelveActive(withRoute: Bool) -> URL? {
        guard FileManager.default.fileExists(atPath: Self.activeURL.path) else { return nil }
        do { return try archiveActive(withRoute: withRoute) } catch { self.error = "Could not archive the active track: \(error.localizedDescription)"; return nil }
    }
    @discardableResult private func archiveActive(withRoute: Bool = true) throws -> URL {
        let target = Self.folder.appendingPathComponent("unsaved-\(Date().timeIntervalSince1970).json")
        try FileManager.default.moveItem(at: Self.activeURL, to: target)
        if withRoute { try? FileManager.default.moveItem(at: Self.routeURL, to: Self.route(of: target)) }
        refreshUnsaved(); return target
    }
    /// The route file kept beside a shelved track.
    private static func route(of track: URL) -> URL { folder.appendingPathComponent(track.lastPathComponent.replacingOccurrences(of: "unsaved-", with: "route-")) }
    private func refreshUnsaved() {
        unsaved = ((try? FileManager.default.contentsOfDirectory(at: Self.folder, includingPropertiesForKeys: nil)) ?? []).filter { $0.lastPathComponent.hasPrefix("unsaved-") }.sorted { $0.lastPathComponent > $1.lastPathComponent }
    }

    // ---- Staying on the route ----
    private func follow(_ fix: CLLocation, notify: Bool = true) {
        guard let line, fix.horizontalAccuracy >= 0, fix.horizontalAccuracy <= Straying.worstFix, CLLocationCoordinate2DIsValid(fix.coordinate) else { return }
        let d = line.nearest(fix.coordinate).distance
        // Starting at the car park away from the trail is not "off route": alerts begin once you have joined it.
        if d <= RouteLine.joinWithin {
            joined = true
            let halfway = turnAlong
            if let ahead = line.progress(fix.coordinate, from: progress, within: RouteLine.joinWithin, through: turned ? line.length : halfway ?? line.length) {
                progress = max(progress, ahead)
            }
            if let halfway, !turned, progress >= halfway * 0.8,
               (turn.map { fix.distance(from: $0) <= RouteLine.turnRadius } ?? (halfway - progress <= RouteLine.turnRadius)) {
                turned = true; askTurn = false; reversal.reset()
                if notify { WKInterfaceDevice.current().play(.notification) }
            }
            if notify, canTurnAround, !askTurn, reversal.shouldAsk(fix, on: line, progress: progress) {
                askTurn = true; WKInterfaceDevice.current().play(.notification)
            }
        } else { reversal.reset() }
        guard joined else { return }
        // A tap on the wrist on leaving the route and, ever more rarely, while you stay off it; none on coming back.
        let event = straying.update(d, fix: fix)
        switch notify ? event : nil {
        case .left: WKInterfaceDevice.current().play(.failure)
        case .reminder: WKInterfaceDevice.current().play(.directionDown)
        case .back, nil: break
        }
        offBy = straying.off
    }

    var canTurnAround: Bool {
        guard let line, joined, !turned, phase == .running || phase == .paused else { return false }
        return Reversal.possible(progress: progress, end: route?.outAndBack == true ? line.length / 2 : line.length)
    }
    func declineTurn() { askTurn = false; reversal.reset(); reversal.declinedAt = progress }

    func turnAround() {
        guard canTurnAround, let line else { return }
        applyTurnaround(TurnaroundPoint(line.point(at: progress), fraction: progress / line.length), along: progress)
        WKInterfaceDevice.current().play(.success)
    }

    func applyTurnaround(_ point: TurnaroundPoint, along: Double? = nil) {
        guard !turned, backup.turnaround == nil, CLLocationCoordinate2DIsValid(point.coordinate) else { return }
        // The route download may arrive after the recording summary. Keep the point for setRoute.
        backup.turnaround = point
        fold(at: point, along: along)
        writeBackup(); RecordingLink.shared.publish()
    }

    private func fold(at point: TurnaroundPoint, along: Double?) {
        guard var route = plannedRoute, let line else { return }
        let at = along ?? line.turnaroundAlong(point, near: joined ? progress : nil, through: route.outAndBack ? line.length / 2 : line.length)
        // A point that cannot fold this route (it maps to its start) is dropped, so the Watch neither claims a turn it
        // did not make nor blocks its own Turn around.
        guard let folded = line.folded(at: at) else { backup.turnaround = nil; return }
        backup.turnaroundAlong = at
        route.points = folded.points.map { [$0.latitude, $0.longitude] }
        let tip = line.point(at: at)
        route.turnaround = [tip.latitude, tip.longitude]; route.outAndBack = true
        route.profile = nil // Resampled on the folded line from the terrain.
        route.checkpoints = route.checkpoints.filter { line.nearest($0.coordinate).along <= at + RouteLine.turnRadius }
        installRoute(route)
        progress = folded.length / 2
        if let here, let along = folded.progress(here.coordinate, from: progress, within: RouteLine.joinWithin) { progress = along }
        joined = true; turned = true; askTurn = false; reversal.reset()
    }

    private func record(_ fixes: [CLLocation]) {
        if let fix = fixes.last { askWeather(fix) }
        let firstIndex = backup.fixes.count
        backup.fixes.append(contentsOf: fixes.map(TrackBackup.Fix.init))
        if let routeBuilder {
            let previous = routeWrite, hike = backup.start
            routeWrite = Task {
                await previous?.value
                do {
                    try await routeBuilder.insertRouteData(fixes)
                    // A write finishing after its hike ended must not count toward the next one.
                    if backup.start == hike, self.routeBuilder === routeBuilder { backup.confirmedFixes = (backup.confirmedFixes ?? 0) + fixes.count }
                } catch { /* The unconfirmed fixes stay in the backup. */ }
            }
        }
        for (i, fix) in fixes.enumerated() {
            if walked.add(fix.coordinate, altitude: fix.verticalAccuracy >= 0 ? fix.altitude : nil, speed: fix.speed, accuracy: fix.horizontalAccuracy) {
                let previous = path
                path = walked.metres; climb = walked.climb.total
                let now = elapsed(at: fix.timestamp), unit = UnitsChoice.metric ? 1000.0 : 1609.344
                let interval = lastAnchorTime.map { fix.timestamp.timeIntervalSince($0) } ?? 0
                if path > previous, interval > 0, interval <= (saver ? Self.saverGap : Self.usualGap) { movingSeconds += interval }
                while let mark = Splits.advance(path: path, mark: lap.mark, unit: unit), path > previous {
                    let crossing = max(lap.began, now - interval * min(1, (path - mark) / (path - previous)))
                    laps.append(Lap(seconds: crossing - lap.began, metres: unit, heartRate: lap.samples > 0 ? lap.beats / lap.samples : 0))
                    lap = PaceState.Lap(began: crossing, mark: mark)
                }
            }
            // A rest belongs to the lap in progress. Interpolate only the final fix interval.
            lastAnchorTime = fix.timestamp
            follow(fix)
            if let leg = pace(fix) {
                backup.fixes[firstIndex + i].drawsFromPrevious = true
                breadcrumb.append(leg)
            }
        }
        if breadcrumb.count > Self.breadcrumbLimit { breadcrumb.removeFirst(breadcrumb.count - Self.breadcrumbLimit) }
        if Date().timeIntervalSince(checked) >= Self.checkEvery { checked = Date(); judgeSaver(); judgeSunset() }
        if Date().timeIntervalSince(lastBackup) >= 30 { writeBackup() }
    }

    /// Counts the ground covered, the time moving, and a lap at each kilometre or mile.
    private func pace(_ fix: CLLocation) -> Wireframe.BreadcrumbLeg? {
        defer { lastFix = fix }
        // Fixes come seconds apart, or with the battery saver every ten metres (a slow climb: a minute apart). Longer
        // gaps are pauses or lost signal. Standing still, GPS wanders: only ground covered at a stroll or faster counts.
        guard let last = lastFix,
              let dt = HikeMotion.duration(from: last, to: fix, maximumGap: saver ? Self.saverGap : Self.usualGap) else {
            verticalRate = nil
            return nil
        }
        let d = TrackMath.distance(last.coordinate, fix.coordinate)
        guard d / dt >= 0.4 else { verticalRate = nil; return nil }
        if last.verticalAccuracy >= 0, fix.verticalAccuracy >= 0 {
            let rate = (fix.altitude - last.altitude) / dt
            let weight = 1 - exp(-dt / 30)
            verticalRate = verticalRate.map { $0 + weight * (rate - $0) } ?? rate
        } else { verticalRate = nil }
        return .init(from: last.coordinate, to: fix.coordinate)
    }

    /// Low Power Mode or a low battery turns the saver on (unless switched off): a fix only every ten metres, and no
    /// compass (the map turns it on again when the saver ends).
    func judgeSaver() {
        let device = WKInterfaceDevice.current(); device.isBatteryMonitoringEnabled = true
        var low = ProcessInfo.processInfo.isLowPowerModeEnabled || (device.batteryLevel >= 0 && device.batteryLevel <= Self.lowBattery)
        #if DEBUG
        // Simulator checks: `-simSaver YES` stands in for a low battery.
        low = low || UserDefaults.standard.bool(forKey: "simSaver")
        #endif
        let on = low && (UserDefaults.standard.object(forKey: Self.saverKey) as? Bool ?? true)
        guard on != saver else { return }
        saver = on
        // Fixes stay as good as they get (route guidance ignores poor ones): the saving is in asking for fewer.
        location.distanceFilter = on ? 10 : kCLDistanceFilterNone
        if on { useCompass(false) }
    }

    /// Once the time left (at your moving pace) runs past sunset: a note, and one tap on the wrist. On the way out it
    /// says when to turn back so the way home (as long as the way out so far, and as far again as you go on) ends by
    /// sunset; on the way home, how long you will walk in the dark; after sunset, how long is left. Before dawn, and
    /// where the sun does not set today, there is nothing to say.
    private func judgeSunset() {
        let now = Date()
        guard let here, let line, let left = timeLeft, left > 60 else { sunsetNote = nil; return }
        let minutes = { (t: TimeInterval) in "\(Int(t / 60) + 1) min" }
        var down = !Wireframe.Palette.sunUp(at: here.coordinate, on: now)
        // The next sunset is looked up when the last one has passed, and not again for an hour when there is none.
        if sunset.map({ $0 < now }) ?? (now.timeIntervalSince(sunsetAsked) >= 3600) { sunset = down ? nil : Wireframe.Palette.sunset(at: here.coordinate, after: now); sunsetAsked = now }
        #if DEBUG
        // Simulator checks: `-simSunsetIn 30` puts sunset that many minutes after the hike's first check (0: already set).
        if let after = UserDefaults.standard.string(forKey: "simSunsetIn").flatMap(Double.init) {
            simSunset = simSunset ?? now.addingTimeInterval(after * 60); sunset = simSunset; down = simSunset! <= now
        } else if down, Wireframe.Palette.sunElevation(at: here.coordinate, on: now.addingTimeInterval(600)) > Wireframe.Palette.sunElevation(at: here.coordinate, on: now) { sunsetNote = nil; return }
        #else
        // Dark and the sun climbing: before dawn.
        if down, Wireframe.Palette.sunElevation(at: here.coordinate, on: now.addingTimeInterval(600)) > Wireframe.Palette.sunElevation(at: here.coordinate, on: now) { sunsetNote = nil; return }
        #endif
        if down { sunsetNote = "Sun has set · \(minutes(left)) to finish" }
        else if let sunset, now.addingTimeInterval(left) > sunset {
            let clock = { (d: Date) in d.formatted(date: .omitted, time: .shortened) }, back = progress * movingSeconds / covered
            let turn = now.addingTimeInterval((sunset.timeIntervalSince(now) - back) / 2)
            if turned || progress > line.length / 2 { sunsetNote = "Sunset \(clock(sunset)): about \(minutes(left - sunset.timeIntervalSince(now))) of dark at this pace" }
            else { sunsetNote = turn > now.addingTimeInterval(60) ? "Sunset \(clock(sunset)): turn back by \(clock(turn)) to finish in daylight" : "Sunset \(clock(sunset)): turn back now to finish in daylight" }
        } else { sunsetNote = nil; return }
        // Hidden by a tap: it stays hidden until it says something new (turn back, dark ahead, or the sun has set).
        if let note = sunsetNote, sunsetHidden == Self.sunsetKind(note) { sunsetNote = nil; return }
        // Its own tap (not the turnaround's).
        if !sunsetWarned { sunsetWarned = true; WKInterfaceDevice.current().play(.retry) }
    }

    private var sunsetHidden: String?
    private static func sunsetKind(_ note: String) -> String { note.hasPrefix("Sun has set") ? "set" : note.contains("of dark") ? "dark" : "turn" }
    /// A tap on the sunset note hides it.
    func hideSunsetNote() { if let note = sunsetNote { sunsetHidden = Self.sunsetKind(note) }; sunsetNote = nil }

    /// Write only distance still missing from this builder when recovering a workout.
    private func addDistance(_ track: WorkoutTrack, to builder: HKWorkoutBuilder) async {
        let type = HKQuantityType(.distanceWalkingRunning)
        let metres = track.walked.metres
        let existing = builder.statistics(for: type)?.sumQuantity()?.doubleValue(for: .meter()) ?? 0
        guard metres - existing > 0.001 else { return }
        let remaining = (metres - existing) / metres
        let samples = track.intervals.filter { $0.metres > 0 }.map { leg in
            HKQuantitySample(type: type, quantity: HKQuantity(unit: .meter(), doubleValue: leg.metres * remaining), start: leg.start, end: leg.end)
        }
        do { try await builder.addSamples(samples) }
        catch { NSLog("Optional walking distance samples could not be saved: %@", error.localizedDescription) }
    }

}

private struct Failure: Error { let message: String; init(_ m: String) { message = m } }

/// The health page's running counts, kept in the backup so a relaunch carries them on.
struct PaceState: Codable {
    /// The lap under way: when it began (workout seconds), where (metres of `path`), and its heart-rate samples.
    struct Lap: Codable { var began = 0.0, mark = 0.0, beats = 0.0, samples = 0.0 }
    var laps: [WorkoutManager.Lap], lap: Lap, path: Double, movingSeconds: Double, sunsetWarned: Bool
}

/// Every GPS fix of the hike in progress, on the Watch's own storage. Reading one back asks only for its fixes: a
/// route or guidance state that no longer decodes (an older or damaged file) is dropped, never the track with it.
struct TrackBackup: Encodable {
    struct Fix: Codable {
        var lat: Double, lng: Double, alt: Double?, t: Date, acc: Double
        var speed: Double?
        var drawsFromPrevious: Bool?
        init(_ l: CLLocation) { lat = l.coordinate.latitude; lng = l.coordinate.longitude; alt = l.verticalAccuracy >= 0 && l.altitude.isFinite ? l.altitude : nil; t = l.timestamp; acc = l.horizontalAccuracy; speed = l.speed }
        var location: CLLocation { CLLocation(coordinate: .init(latitude: lat, longitude: lng), altitude: alt ?? 0, horizontalAccuracy: acc, verticalAccuracy: alt == nil ? -1 : 10, course: -1, speed: speed ?? -1, timestamp: t) }
    }
    /// Replay the stored fixes for recovery, applying the live recorder's movement and pause rules.
    var workoutTrack: WorkoutTrack {
        var track = WorkoutTrack(), index = 0
        let intervals = (pauses ?? []).filter { pause in pause.to.map { $0 > pause.from } ?? true }
        for fix in fixes {
            while index < intervals.count, let end = intervals[index].to, fix.t >= end {
                index += 1; track.resume()
            }
            if index < intervals.count && fix.t > intervals[index].from { continue }
            track.add(fix.location.coordinate, altitude: elevationSource == nil ? nil : fix.alt, at: fix.t, speed: fix.speed, accuracy: fix.acc)
        }
        return track
    }
    var elevationSource: String?
    var watchTrackID = UUID()
    var workoutSessionUUID: UUID?
    var endRequested: Bool?
    var turnaround: TurnaroundPoint?, turnaroundAlong: Double?
    var weather: HikeWeather?
    var phoneSession: UUID?
    var start = Date(), routeId: String? = nil, routeName: String? = nil, fixes: [Fix] = []
    struct State: Codable {
        var climb: Double, climbRef: Double?, progress: Double, joined: Bool, turned: Bool, straying: Straying
        var pace: PaceState?
    }
    /// Health already has this hike's workout (only its route was unsure): saving the track would make a second one.
    var inHealth: Bool?
    /// `route` is only read, from backups written before the route had its own file.
    var route: WatchRoute?, state: State?
    /// Pause and Resume times: a workout rebuilt from this backup pauses where the hike did (travel while paused is not walked).
    struct Pause: Codable { var from: Date; var to: Date? = nil }
    var pauses: [Pause]?
    // Failed or outstanding batches stay unconfirmed, including after recovery from an older backup.
    var confirmedFixes: Int?
}
extension TrackBackup: Decodable {
    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        self.init(watchTrackID: (try? fields.decode(UUID.self, forKey: .watchTrackID)) ?? UUID(), workoutSessionUUID: try? fields.decode(UUID.self, forKey: .workoutSessionUUID), start: (try? fields.decode(Date.self, forKey: .start)) ?? Date(), routeId: try? fields.decode(String.self, forKey: .routeId), routeName: try? fields.decode(String.self, forKey: .routeName),
                  fixes: try fields.decode([Fix].self, forKey: .fixes))
        elevationSource = try fields.decodeIfPresent(String.self, forKey: .elevationSource)
        turnaround = try? fields.decode(TurnaroundPoint.self, forKey: .turnaround)
        turnaroundAlong = try? fields.decode(Double.self, forKey: .turnaroundAlong)
        endRequested = try? fields.decode(Bool.self, forKey: .endRequested)
        phoneSession = try? fields.decode(UUID.self, forKey: .phoneSession)
        route = try? fields.decode(WatchRoute.self, forKey: .route); state = try? fields.decode(State.self, forKey: .state); confirmedFixes = try? fields.decode(Int.self, forKey: .confirmedFixes); inHealth = try? fields.decode(Bool.self, forKey: .inHealth)
        pauses = try? fields.decode([Pause].self, forKey: .pauses)
        weather = try? fields.decode(HikeWeather.self, forKey: .weather)
    }
}

extension WorkoutManager: HKWorkoutSessionDelegate, HKLiveWorkoutBuilderDelegate, CLLocationManagerDelegate {
    nonisolated func workoutSession(_ workoutSession: HKWorkoutSession, didChangeTo toState: HKWorkoutSessionState, from fromState: HKWorkoutSessionState, date: Date) {
        Task { @MainActor in
            guard workoutSession === self.session else { return }
            switch toState {
            // A new altitude reference after a pause: a drive uphill while paused is not climbing.
            case .running: if self.phase == .paused {
                if self.pendingPhase == nil { RecordingLink.shared.userControl(.running) }
                self.didResume(at: date)
            }
            case .paused: if self.phase == .running {
                if self.pendingPhase == nil { RecordingLink.shared.userControl(.paused) }
                self.didPause(at: date)
            }
            // Also when watchOS ends it (another workout started): stop GPS and save, at the moment it really ended.
            case .ended: self.useCompass(false); self.altimeter.stop(); self.location.stopUpdatingLocation()
                if self.backup.endRequested == true, let id = self.backup.workoutSessionUUID, !RecordingLink.shared.isClosed(id) { RecordingLink.shared.userControl(.ended) }
                self.phase = .saving; await self.finish(at: date)
            default: break
            }
        }
    }
    nonisolated func workoutSession(_ workoutSession: HKWorkoutSession, didFailWithError error: Error) {
        Task { @MainActor in
            guard workoutSession === self.session else { return }
            self.pendingPhase = nil
            self.error = "Workout problem: \(error.localizedDescription)"
        }
    }
    nonisolated func workoutBuilderDidCollectEvent(_ workoutBuilder: HKLiveWorkoutBuilder) {}
    nonisolated func workoutBuilder(_ workoutBuilder: HKLiveWorkoutBuilder, didCollectDataOf collectedTypes: Set<HKSampleType>) {
        Task { @MainActor in
            guard workoutBuilder === self.builder else { return }
            self.updateMetrics(workoutBuilder)
        }
    }
    private func updateMetrics(_ builder: HKLiveWorkoutBuilder) {
        let beats = HKUnit.count().unitDivided(by: .minute())
        if let bpm = builder.statistics(for: HKQuantityType(.heartRate))?.mostRecentQuantity()?.doubleValue(for: beats), bpm.isFinite { heartRate = bpm; lap.beats += bpm; lap.samples += 1 }
        if let bpm = builder.statistics(for: HKQuantityType(.heartRate))?.averageQuantity()?.doubleValue(for: beats), bpm.isFinite { averageHeartRate = bpm }
        if let kcal = builder.statistics(for: HKQuantityType(.basalEnergyBurned))?.sumQuantity()?.doubleValue(for: .kilocalorie()), kcal.isFinite { restingEnergy = kcal }
        if let kcal = builder.statistics(for: HKQuantityType(.activeEnergyBurned))?.sumQuantity()?.doubleValue(for: .kilocalorie()), kcal.isFinite { energy = kcal }
    }
    nonisolated func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        let fixes = locations.filter { CLLocationCoordinate2DIsValid($0.coordinate) && $0.horizontalAccuracy >= 0 && $0.horizontalAccuracy <= 50 && abs($0.timestamp.timeIntervalSinceNow) < 30 }
        Task { @MainActor in
            guard self.phase == .running else { return }
            if fixes.isEmpty, self.here == nil, let fix = locations.last,
               (0...1000).contains(fix.horizontalAccuracy), abs(fix.timestamp.timeIntervalSinceNow) < 30,
               CLLocationCoordinate2DIsValid(fix.coordinate) {
                // Enough to choose terrain while GPS settles. The recorded track still requires a 50 m fix.
                self.approximate = fix; PhoneLink.shared.updateTerrain(); return
            }
            var latest = self.here?.timestamp ?? .distantPast
            var fixes = fixes.filter { fix in
                guard fix.timestamp >= self.runningSince, fix.timestamp > latest else { return false }
                latest = fix.timestamp
                return true
            }
            guard !fixes.isEmpty else { return }
            fixes = fixes.map { fix in
                let grid = self.route?.terrain?.height(fix.coordinate) ?? PhoneLink.shared.terrain?.height(fix.coordinate)
                let sample = self.altimeter.sample(fix, source: self.backup.elevationSource, terrain: grid)
                self.backup.elevationSource = sample.source
                return CLLocation(coordinate: fix.coordinate, altitude: sample.height ?? 0, horizontalAccuracy: fix.horizontalAccuracy,
                                  verticalAccuracy: sample.height == nil ? -1 : 1, course: fix.course, courseAccuracy: fix.courseAccuracy,
                                  speed: fix.speed, speedAccuracy: fix.speedAccuracy, timestamp: fix.timestamp)
            }
            if let last = fixes.last {
                self.here = last
                PhoneLink.shared.updateTerrain()
                // Direction of travel, smoothed (raw GPS course swings by tens of degrees at walking pace).
                let course = (0..<360).contains(last.course) && (last.courseAccuracy < 0 || last.courseAccuracy <= 45)
                if course, last.speed > 0.7 { self.heading = self.heading.map { Wireframe.turn($0, toward: last.course, by: Self.courseEase) } ?? last.course }
                self.striding = course && last.speed >= Self.walking
            }
            self.record(fixes)
        }
    }
    nonisolated func locationManager(_ manager: CLLocationManager, didUpdateHeading new: CLHeading) {
        // True north when the Watch knows it (it needs a location), else magnetic.
        guard new.headingAccuracy >= 0 else { return }
        let value = new.trueHeading >= 0 ? new.trueHeading : new.magneticHeading
        guard (0..<360).contains(value) else { return }
        Task { @MainActor in if self.compassOn { self.compass = value } }
    }
    nonisolated func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        let status = manager.authorizationStatus
        Task { @MainActor in
            if (status == .denied || status == .restricted) && (self.phase == .running || self.phase == .paused) {
                self.error = "Location is off. Only heart rate is recorded."
            }
        }
    }
    nonisolated func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {}
}
