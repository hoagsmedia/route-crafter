import Foundation
import CoreLocation
import UIKit
import UserNotifications

@MainActor final class Recorder: NSObject, ObservableObject, @preconcurrency CLLocationManagerDelegate {
    @Published var active: RouteDocument?
    @Published var recording = false
    @Published var error: String?
    @Published private(set) var signalLost = false
    @Published private(set) var locationSettingsReason: String?
    /// The way the phone faces (degrees from north), while the Record map shows it; nil when unknown or not asked for.
    @Published private(set) var heading: Double?
    private let manager = CLLocationManager()
    private var backgroundSession: CLBackgroundActivitySession?
    private var lossCheck: Task<Void, Never>?
    private var pendingNotice: String?
    private var hasRecordingFix = false
    private var fixesSince = Date.distantPast
    private var foreground: Bool { UIApplication.shared.applicationState == .active }
    private var canStartGPS: Bool { foreground || backgroundSession != nil || manager.authorizationStatus == .authorizedAlways }

    private func holdBackgroundSession() {
        guard let active, backgroundSession == nil,
              manager.authorizationStatus == .authorizedWhenInUse || manager.authorizationStatus == .authorizedAlways,
              foreground || UserDefaults.standard.string(forKey: "backgroundLocationHike") == active.id else { return }
        backgroundSession = CLBackgroundActivitySession()
        UserDefaults.standard.set(active.id, forKey: "backgroundLocationHike")
    }
    func becameActive() {
        refreshLocationAccess()
        guard active != nil else { return }
        holdBackgroundSession()
        retryLocationPause()
        RecordingLink.shared.reconcileCurrent()
        if manager.authorizationStatus == .notDetermined { manager.requestWhenInUseAuthorization() }
        else { beginUpdates() }
        checkGuidePermission()
        showLiveActivity()
    }

    private var checkingGuidePermission = false
    private func checkGuidePermission(reportDenial: Bool = false) {
        guard foreground, active?.guideId != nil, let id = active?.id, !checkingGuidePermission else { return }
        checkingGuidePermission = true
        Task {
            let settings = await UNUserNotificationCenter.current().notificationSettings()
            guard foreground, active?.id == id, settings.authorizationStatus == .notDetermined else {
                if reportDenial, foreground, active?.id == id, settings.authorizationStatus == .denied {
                    error = "Turn on notifications for route alerts"
                }
                checkingGuidePermission = false
                return
            }
            RouteGuide.requestPermission { granted in
                self.checkingGuidePermission = false
                if !granted, self.active?.id == id { self.error = "Turn on notifications for route alerts" }
            }
        }
    }

    private func showLiveActivity() {
        guard foreground, let active else { return }
        live.start(active, guided: guide != nil, startedAt: active.startedAt.flatMap(TrackTime.parse) ?? Date(), state: liveState())
    }
    private var store: Store?
    /// Off-route and turnaround alerts for the planned route this hike follows, if any.
    private var guide: RouteGuide?
    /// Lock screen and Dynamic Island while recording.
    private let live = LiveHike()
    /// Climb so far with a 3 m hysteresis (GPS altitude jitters), kept up as fixes arrive.
    private let altimeter = HikingAltimeter()
    private var terrainGrid: TerrainGrid?
    private var terrainRequest: Task<Void,Never>?
    private var nextTerrainAttempt = Date.distantPast
    private func terrainHeight(_ coordinate: CLLocationCoordinate2D) -> Double? {
        if let height = terrainGrid?.height(coordinate) { return height }
        guard terrainRequest == nil, Date() >= nextTerrainAttempt, let store, let id = active?.id,
              active?.recordedBy == nil || active?.recordedBy == store.account,
              let box = WatchSync.box(south: coordinate.latitude, north: coordinate.latitude,
                                      west: coordinate.longitude, east: coordinate.longitude, padding: 800) else { return nil }
        let owner = store.account, server = store.server
        nextTerrainAttempt = Date().addingTimeInterval(30)
        terrainRequest = Task {
            defer { terrainRequest = nil }
            let grid: TerrainGrid? = try? await store.request("terrain-grid?bbox=\(box)&adaptive=1")
            guard let grid, active?.id == id, store.account == owner, store.server == server else { return }
            terrainGrid = grid
            if active?.elevationSource != "barometer", var hike = active {
                for i in hike.points.indices where hike.points[i].terrainAltitude == nil {
                    hike.points[i].terrainAltitude = grid.height(hike.points[i].coordinate)
                }
                if hike.elevationSource == "terrain" { active = hike; restoreMetrics(hike); pushLive() }
            }
        }
        return nil
    }
    private var walked = WalkedTrack()
    var climb: Double { walked.climb.total }
    private static let iso = TrackTime.fractional
    private var lastSave = Date.distantPast
    private let activeURL = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("active-hike.json")
    override init() {
        super.init()
        manager.delegate = self; manager.activityType = .fitness
        // Never let iOS pause updates on its own: in the background it does not resume them, and the hike would stop recording.
        manager.pausesLocationUpdatesAutomatically = false
        refreshLocationAccess()
        setPrecision(.trail)
        readRecovery()
    }
    @Published private(set) var recoveryNotice: String?
    func readRecovery(afterNotice: Bool = false) {
        do {
            do { active = try readLocal(RouteDocument.self, at: activeURL) }
            catch is DecodingError where afterNotice { try archiveCorrupt(activeURL) }
            recoveryNotice = nil
            if afterNotice, let store { attach(store); RecordingLink.shared.publish() }
        } catch {
            recoveryNotice = "Couldn't read the last recording. Tap OK to retry."
        }
    }
    func start(route: RouteDocument?, store: Store) {
        guard recoveryNotice == nil else { return }
        if active == nil { readRecovery() }
        guard recoveryNotice == nil else { return }
        guard active == nil else { error = "Finish or recover the existing recording first."; return }
        refreshLocationAccess()
        let peer = RecordingLink.shared.remote
        if peer == nil, let locationSettingsReason { error = locationSettingsReason; return }
        self.store = store
        let watchID = peer?.workoutSessionUUID
        let id = watchID ?? UUID()
        guard !store.containsSession(id), !store.previouslyRemoved(id.uuidString) else {
            error = "End the hike on your Watch first"
            return
        }
        let now = Date()
        active = RouteDocument(
            id: id.uuidString, name: route?.name ?? peer?.routeName ?? "Hike \(now.formatted(date: .abbreviated, time: .shortened))",
            points: [], startedAt: Self.iso.string(from: now), routeId: route?.sharedBy == nil ? route?.id : nil,
            source: "ios", guideId: route?.id ?? peer?.routeId, pausedAt: peer?.sharedPause == true || locationSettingsReason != nil ? now : nil,
            recordedBy: store.account, autoNamed: route == nil && peer?.routeId == nil ? true : nil, workoutSessionUUID: id,
            watchRecordsHealth: watchID == nil ? nil : true, recordingBeganAt: now, needsWatchTrack: peer.map { now.timeIntervalSince1970 > $0.started },
            pausedForLocation: locationSettingsReason != nil && peer?.sharedPause != true, pendingUploadServer: store.recordingServer
        )
        guide = route.flatMap { RouteGuide(route: $0, hikeID: id.uuidString) }
        if let peer, let local = recordingState, let point = peer.turnaround(for: local) { turnAround(at: point) }
        checkGuidePermission(reportDenial: true)
        saveActive(force: true)
        holdBackgroundSession()
        if manager.authorizationStatus == .notDetermined { if foreground { manager.requestWhenInUseAuthorization() } }
        else { beginUpdates() }
        if !recording { RecordingLink.shared.publish() }
        // In a live group: this recording follows the group's state from its own start (a paused group pauses it).
        if let id = active?.id { GroupHike.shared.recordingStarted(id) }
    }
    private func beginUpdates() {
        holdBackgroundSession()
        guard active != nil, active?.pausedAt == nil, !recording, canStartGPS else { return }
        guard manager.authorizationStatus == .authorizedAlways || manager.authorizationStatus == .authorizedWhenInUse else { error = "Allow location access to record your hike."; return }
        restoreGuide()
        setPrecision(.trail); startRestWatch()
        manager.allowsBackgroundLocationUpdates = true; manager.showsBackgroundLocationIndicator = true
        // Resuming a hike that already has points (after permission loss or an app restart): the gap becomes a pause.
        heldJump = nil; previousSample = nil
        if !recording, !(active?.points.isEmpty ?? true), !continuousResume { resumedAfterGap = true }
        continuousResume = false
        fixesSince = Date()
        altimeter.start(); recording = true; manager.startUpdatingLocation(); updateGroupWatch(); RecordingLink.shared.publish()
        // The card appears once GPS is really recording (not while permission is pending or denied).
        showLiveActivity()
    }
    /// The next fix starts a new segment: the time since the last point is a pause, not walking.
    private var resumedAfterGap = false
    /// A fix that would mean running (over spikeSpeed m/s) from the last one: held back as a likely GPS spike. It is
    /// recorded if the next fix carries on from it (GPS caught up after cover, or a drive), dropped if the next fix is
    /// back nearer where you were. Cleared whenever recording starts, stops or resumes.
    private var previousSample: CLLocation?
    private var heldJump: CLLocation?
    private static let spikeSpeed = 4.0
    func refreshLocationAccess() {
        let reason: String?
        switch manager.authorizationStatus {
        case .denied:
            reason = CLLocationManager.locationServicesEnabled()
                ? "Allow location access in Settings to record"
                : "Turn on Location Services to record"
        case .restricted:
            reason = "Location is restricted on this iPhone"
        default:
            reason = nil
        }
        if reason != locationSettingsReason { locationSettingsReason = reason }
    }
    private func retryLocationPause() {
        guard active?.pausedForLocation == true, locationSettingsReason == nil,
              let peer = RecordingLink.shared.remote, peer.phase == .running,
              recordingState?.matches(peer) == true else { return }
        resume(notifyPeer: false)
    }
    func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        refreshLocationAccess()
        if locationSettingsReason != nil {
            // Permission revoked mid-hike: stop honestly and keep every point recorded so far.
            if let hikeID = active?.id, active?.pausedAt == nil {
                active?.pausedForLocation = true
                if active?.watchRecordsHealth == true { active?.needsWatchTrack = true }
                pause(from: nil, notifyPeer: false)
                let message = "Recording paused. " + (locationSettingsReason ?? "Check location access.")
                error = message
                if UIApplication.shared.applicationState == .background {
                    Task {
                        let center = UNUserNotificationCenter.current()
                        let settings = await center.notificationSettings()
                        guard [.authorized, .provisional, .ephemeral].contains(settings.authorizationStatus),
                              UIApplication.shared.applicationState == .background,
                              active?.id == hikeID, active?.pausedForLocation == true else { return }
                        let content = UNMutableNotificationContent()
                        content.title = "Route Crafter"
                        content.body = message
                        content.sound = .default
                        try? await center.add(UNNotificationRequest(identifier: "location-paused-" + hikeID, content: content, trigger: nil))
                    }
                }
            }
        } else if manager.authorizationStatus != .notDetermined, active != nil && !recording {
            retryLocationPause()
            RecordingLink.shared.reconcileCurrent()
            beginUpdates()
        }
    }
    /// Compass updates for the Record map's direction cone: only while that map shows (they cost battery).
    func showHeading(_ on: Bool) {
        guard CLLocationManager.headingAvailable() else { return }
        if on { manager.headingFilter = 5; manager.startUpdatingHeading() } else { manager.stopUpdatingHeading(); heading = nil }
    }
    func locationManager(_ manager: CLLocationManager, didUpdateHeading newHeading: CLHeading) {
        guard newHeading.headingAccuracy >= 0 else { heading = nil; return }
        heading = newHeading.trueHeading >= 0 ? newHeading.trueHeading : newHeading.magneticHeading
    }
    func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        guard let code = (error as? CLError)?.code else { return }
        if code == .denied { locationManagerDidChangeAuthorization(manager); return }
        guard code == .locationUnknown, recording, !signalLost, lossCheck == nil else { return }
        // A stationary hiker may get no callbacks. Only start this grace period on a location error.
        lossCheck = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(25)) } catch { return }
            guard !Task.isCancelled, let self, self.recording else { return }
            self.lossCheck = nil
            self.signalLost = true
            self.pushLive()
        }
    }
    func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        // Kept with the recording and the account it was taken for: never shared as another account's.
        if let latest = locations.last, latest.horizontalAccuracy >= 0 { lastFix = (latest, active?.id, active == nil ? store?.account : active?.recordedBy) }
        // Paused in a live group: these coarse fixes only keep the app awake to hear the group. Nothing is recorded.
        if !recording { if listening, let store { GroupHike.shared.poll(store: store) }; return }
        guard active != nil else { return }
        var updateCard = false
        defer { if updateCard { pushLive() } }
        if (lossCheck != nil || signalLost), locations.contains(where: { $0.timestamp >= fixesSince && $0.horizontalAccuracy >= 0 && abs($0.timestamp.timeIntervalSinceNow) < 30 }) {
            lossCheck?.cancel(); lossCheck = nil
            updateCard = signalLost
            signalLost = false
        }
        // A live group sees this position even while the phone is locked (the planner is suspended then).
        if let latest = locations.last, let store, groupRefusal == nil { GroupHike.shared.recorded(latest, recorder: self, store: store) }
        if let store { GroupHike.shared.poll(store: store) }
        // Resting: low-power fixes only tell us when you move on; they are too coarse to record.
        // Checking: precise fixes, recorded only once you are clearly away from where you stopped.
        if precision != .trail {
            guard let anchor = active?.points.last?.location, let latest = locations.last else { return }
            if precision == .resting {
                // A coarse fix only hints that you moved: confirm with precise fixes before recording anything.
                if abs(latest.timestamp.timeIntervalSinceNow) < 30, latest.distance(from: anchor) > max(40, latest.horizontalAccuracy) { setPrecision(.checking) }
                return
            }
            guard abs(latest.timestamp.timeIntervalSinceNow) < 30, latest.horizontalAccuracy >= 0, latest.horizontalAccuracy <= 25, latest.distance(from: anchor) > max(25, latest.horizontalAccuracy) else { return }
            setPrecision(.trail)
        }
        restoreGuide()
        for location in locations where location.timestamp >= fixesSince && location.horizontalAccuracy >= 0 && location.horizontalAccuracy <= 50 && abs(location.timestamp.timeIntervalSinceNow) < 30 {
            if let previous = active?.points.last?.location, !resumedAfterGap {
                guard location.timestamp > previous.timestamp else { continue }
                if let held = heldJump {
                    heldJump = nil
                    // The next fix is nearer the held one than where you were: a real move. Keep both.
                    if held.timestamp > previous.timestamp, location.timestamp > held.timestamp, location.distance(from: held) <= location.distance(from: previous) {
                        record(held, after: previous); record(location, after: held); continue
                    }
                }
                let moved = location.distance(from: previous)
                if moved > 20, moved / max(1, location.timestamp.timeIntervalSince(previous.timestamp)) > Self.spikeSpeed { heldJump = location; continue }
            }
            record(location, after: active?.points.last?.location)
        }
        saveActive(); updateCard = true
    }
    private var weatherAsked: (id: String, at: Date)?
    /// The weather where the hike started, for its workout in Apple Health: asked at a fix, again every five minutes until known.
    private func askWeather(_ location: CLLocation) {
        guard let id = active?.id, let store, active?.recordedBy == store.account, store.weather(for: id) == nil,
              weatherAsked.map({ $0.id != id || Date().timeIntervalSince($0.at) > 300 }) ?? true else { return }
        let account = store.account
        weatherAsked = (id, Date())
        Task { @MainActor in
            if store.account == account, let weather = HikeWeather(current: await store.currentWeather(lat: location.coordinate.latitude, lng: location.coordinate.longitude)), store.account == account { store.setWeather(weather, for: id) }
        }
    }
    private func record(_ location: CLLocation, after previous: CLLocation?) {
        askWeather(location)
            if let previous {
                guard location.timestamp > previous.timestamp else { return }
                if resumedAfterGap {
                    // Resume already saved an explicit pause. Infer the gap only after an unplanned interruption.
                    let explicit = active?.pauses?.last.flatMap { TrackTime.parse($0.to) }.map { $0 >= previous.timestamp } ?? false
                    let from = previous.timestamp.addingTimeInterval(1), to = location.timestamp.addingTimeInterval(-1)
                    if !explicit, to > from { active?.pauses = (active?.pauses ?? []) + [Pause(from: Self.iso.string(from: from), to: Self.iso.string(from: to))] }
                }
            }
            let draw = !resumedAfterGap && HikeMotion.duration(from: previousSample, to: location, maximumGap: 90) != nil
            previousSample = location
            let newSegment = resumedAfterGap
            resumedAfterGap = false
            guide?.update(location, asksAboutTurns: active?.watchRecordsHealth != true)
            let asking = guide?.asking == true
            let source = active?.elevationSource
            let height = altimeter.sample(location, source: source, terrain: source == "barometer" ? nil : terrainHeight(location.coordinate))
            if source == nil, height.source == "terrain", let grid = terrainGrid, var hike = active {
                hike.elevationSource = "terrain"
                for i in hike.points.indices { hike.points[i].terrainAltitude = grid.height(hike.points[i].coordinate) }
                active = hike
                restoreMetrics(hike)
            }
            active?.elevationSource = height.source
            if newSegment { walked.resume() }
            walked.add(location.coordinate, altitude: height.height, speed: location.speed, accuracy: location.horizontalAccuracy)
            active?.distance = walked.metres
            active?.points.append(RoutePoint(lat: location.coordinate.latitude, lng: location.coordinate.longitude,
                altitude: height.source == "barometer" ? height.height : nil, time: Self.iso.string(from: location.timestamp),
                speed: location.speed, accuracy: location.horizontalAccuracy, terrainAltitude: height.source == "terrain" ? height.height : nil,
                drawsFromPrevious: draw))
            if asking != (active?.turnQuestionPending == true) {
                active?.turnQuestionPending = asking ? true : nil
                saveActive(force: true)
            }
            if !hasRecordingFix { hasRecordingFix = true; RecordingLink.shared.publish() }
    }
    private func restoreMetrics(_ hike: RouteDocument) {
        walked = hike.measuredTrack(with: hike.pauses ?? [], openFrom: hike.pausedAt)
        active?.distance = walked.metres
    }
    /// When the clock on the card stopped: the pause's start, else (waiting for location access) the last fix. Frozen,
    /// so a paused card is not redrawn every time something else asks for an update.
    private var stoppedAt: Date {
        active?.pausedAt ?? active?.points.last?.time.flatMap { TrackTime.parse($0) } ?? active?.startedAt.flatMap { TrackTime.parse($0) } ?? Date()
    }
    private func liveState() -> HikeActivityAttributes.ContentState {
        let started = active?.startedAt.flatMap { TrackTime.parse($0) } ?? Date()
        let peer = active?.watchMetrics(RecordingLink.shared.remote)
        let notice = groupNotice.flatMap { $0.until > Date() ? $0.text : nil }, paused = active?.pausedSeconds ?? 0
        // The group's turnaround time, or sunset here when that comes first (the earlier one wins).
        var turnBack = GroupHike.shared.turnaround, label = turnBack == nil ? nil : "Turnaround"
        if let turn = turnBack, let sunset = sunsetHere(), sunset < turn { turnBack = sunset; label = "Sunset" }
        let status: HikeActivityAttributes.ContentState.Status?
        if active?.pausedForLocation == true { status = .gpsStopped }
        else if active?.pausedAt != nil { status = .paused }
        else { status = signalLost ? .signalLost : nil }
        return .init(distance: peer?.distance ?? active?.distance ?? 0, climb: peer?.gain ?? climb, offRoute: guide?.off == true ? guide?.distance : nil, status: status, stoppedAfter: recording ? nil : peer?.elapsed ?? max(0, stoppedAt.timeIntervalSince(started) - paused), paused: peer.map { $0.updated - started.timeIntervalSince1970 - $0.elapsed } ?? paused, joined: guide?.joined ?? false, metric: UnitsChoice.metric, notice: notice,
                     alert: GroupHike.shared.liveAlert, turnBack: turnBack, turnBackLabel: label)
    }
    private func pushLive() { if active != nil { live.update(liveState()) } }
    /// The next sunset where the hike last was (no network), looked up at most every 10 minutes; nil once the sun is down.
    private var sunset: (asked: Date, at: Date?)?
    private func sunsetHere() -> Date? {
        guard let here = active?.points.last?.coordinate ?? manager.location?.coordinate else { return nil }
        if let sunset, Date().timeIntervalSince(sunset.asked) < 600, sunset.at.map({ $0 > Date() }) ?? true { return sunset.at }
        let at = Wireframe.Palette.sunset(at: here, after: Date())
        sunset = (Date(), at)
        return at
    }
    /// The units setting changed: the lock screen card follows at once.
    func unitsChanged() { pushLive() }
    // Rewriting a long track on every fix wastes battery and flash; save at most every 15 s.
    // Start, stop, pause and permission changes force an immediate save.
    private func saveActive(force: Bool = false) {
        guard let active else { return }
        guard force || Date().timeIntervalSince(lastSave) >= 15 else { return }
        lastSave = Date()
        do { try JSONEncoder().encode(active).write(to: activeURL, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication]) }
        catch { self.error = "Could not save GPS recording: \(error.localizedDescription)" }
    }
    // ---- Battery ----
    // GPS is the largest drain after the screen. On the trail a 10 m fix every 10 m walked matches what hiking apps
    // use and gives a clean track; following a planned route asks for the best fix, because off-route alerts need it.
    // After 3 minutes without moving (lunch, a summit), GPS drops to a low-power check until you walk on.
    private enum Precision { case trail, resting, checking }
    private var precision = Precision.trail
    private var restTimer: Timer?
    private var restingSince = Date.distantPast
    private func setPrecision(_ next: Precision) {
        precision = next
        switch next {
        case .trail:
            manager.desiredAccuracy = guide == nil ? kCLLocationAccuracyNearestTenMeters : kCLLocationAccuracyBest
            manager.distanceFilter = guide == nil ? 10 : 8
        case .resting:
            manager.desiredAccuracy = kCLLocationAccuracyHundredMeters; manager.distanceFilter = 25; restingSince = Date()
        case .checking:
            manager.desiredAccuracy = kCLLocationAccuracyNearestTenMeters; manager.distanceFilter = kCLDistanceFilterNone; restingSince = Date()
        }
    }
    private func startRestWatch() {
        restTimer?.invalidate()
        restTimer = Timer.scheduledTimer(withTimeInterval: 60, repeats: true) { [weak self] _ in
            Task { @MainActor in
                guard let self, self.recording, let last = self.active?.points.last?.location else { return }
                switch self.precision {
                // Still for 3 minutes: rest.
                case .trail: if Date().timeIntervalSince(last.timestamp) >= 180 { self.setPrecision(.resting) }
                // Every 2 minutes at rest, take precise fixes for a minute: walking a small loop (closer than the
                // coarse fixes can tell) is noticed and recorded. Still not moving, rest again.
                case .resting: if Date().timeIntervalSince(self.restingSince) >= 120 { self.setPrecision(.checking) }
                case .checking: if Date().timeIntervalSince(self.restingSince) >= 60 { self.setPrecision(.resting) }
                }
            }
        }
    }
    private func stopRestWatch() { restTimer?.invalidate(); restTimer = nil }
    func finishUnavailableReason(account: String?) -> String? {
        guard let hike = active else { return "No hike is being recorded." }
        // A hike belongs to the account that started it; never file it in another person's library.
        if let owner = hike.recordedBy, owner != account {
            return "Switch to \(owner) to save"
        }
        return hike.points.count < 2 && hike.watchRecordsHealth != true ? "Waiting for a second GPS point" : nil
    }
    func stop(store: Store, fromWatch: Bool = false) throws {
        let pausedBeforeStop = active?.pausedAt
        if fromWatch {
            // Keep even a single fix on a remote finish. A different account can never file it.
            pause(from: nil, notifyPeer: false)
            if let owner = active?.recordedBy, owner != store.account {
                throw AppError.message("Switch to \(owner) to finish")
            }
        } else {
            if let reason = finishUnavailableReason(account: store.account) { throw AppError.message(reason) }
            pause(from: nil, notifyPeer: false)
        }
        // GPS has stopped: the card says so at once, and ends only once the hike is safely saved below.
        pushLive()
        guard var hike = active else { return }
        let end = Date()
        hike.endedAt = Self.iso.string(from: end)
        if let paused = pausedBeforeStop, paused < end {
            hike.pauses = (hike.pauses ?? []) + [Pause(from: Self.iso.string(from: paused), to: Self.iso.string(from: end))]
        }
        hike.pausedAt = nil; hike.turnDeclinedAt = nil; hike.turnQuestionPending = nil
        hike.endedAt = hike.points.last?.time ?? Self.iso.string(from: Date())
        hike.distance = hike.trackDistance(with: hike.pauses ?? [])
        // Recorded on the Watch too: its track becomes the hike's once it reaches Health (Store.waitingForWatchTrack,
        // HealthBridge). The phone's track is saved now and uploads as it is if the Watch's never comes.
        if hike.watchRecordsHealth == true { hike.needsWatchTrack = true }
        hike.keepPausesInside()
        // A recording recovered alongside a saved copy of the same session: merge into that copy (its name and trim
        // stay; fixes recorded after it are added) rather than refusing to finish.
        let session = hike.workoutSessionUUID
        if let saved = store.hikes.first(where: { $0.id == hike.id || (session != nil && ($0.workoutSessionUUID == session || UUID(uuidString: $0.id) == session)) }) {
            hike = saved.merging(recovered: hike)
        }
        hike.pendingUploadServer = hike.pendingUploadServer ?? store.recordingServer
        do { try store.add(hike) }
        catch {
            if !fromWatch { RecordingLink.shared.userControl(.paused) }
            throw error
        }
        if !fromWatch { RecordingLink.shared.userControl(.ended) }
        clearRecording()
        store.finished(hike)
    }

    private func clearRecording() {
        try? FileManager.default.removeItem(at: activeURL)
        backgroundSession?.invalidate(); backgroundSession = nil
        UserDefaults.standard.removeObject(forKey: "backgroundLocationHike")
        lossCheck?.cancel(); lossCheck = nil
        hasRecordingFix = false
        altimeter.stop(); terrainGrid = nil; nextTerrainAttempt = .distantPast
        stopRestWatch(); manager.stopUpdatingLocation(); recording = false
        guide?.clearQuestion()
        signalLost = false; groupPaused = false; active = nil; guide = nil; heldJump = nil; groupNotice = nil
        live.end(); walked = WalkedTrack()
        updateGroupWatch(); RecordingLink.shared.publish(); GroupHike.shared.recorderChanged()
    }
    /// `end`: when the pause ended (a live group resume's server time), never later than now; nil is now.
    func resume(store: Store? = nil, endingPauseAt end: Date? = nil, notice: String? = nil, notifyPeer: Bool = true) {
        if let store { self.store = store }
        holdBackgroundSession()
        guard canStartGPS else { return }
        refreshLocationAccess()
        if let locationSettingsReason { error = locationSettingsReason; return }
        if manager.authorizationStatus == .notDetermined { manager.requestWhenInUseAuthorization(); return }
        guard manager.authorizationStatus == .authorizedAlways || manager.authorizationStatus == .authorizedWhenInUse else {
            error = "Allow location access to resume your hike."; return
        }
        active?.pausedForLocation = nil
        if let paused = active?.pausedAt, let hike = active {
            let now = Date(), interval = Pause(from: Self.iso.string(from: paused), to: Self.iso.string(from: max(paused, min(end ?? now, now))))
            if interval.from != interval.to { active?.pauses = (hike.pauses ?? []) + [interval] }
            active?.pausedAt = nil
            // Fixes recorded inside the pause (a group pause that arrived late) no longer count: measure as the server will.
            if interval.from == interval.to || hike.hasFixes(after: paused), let updated = active { restoreMetrics(updated) }
            // A group pause and resume that both arrived late: the track already carries on after the pause's end, so
            // the moment GPS was stopped is not a second, inferred pause.
            if interval.from == interval.to { continuousResume = true }
            else if let end, let updated = active, updated.hasFixes(after: end) { continuousResume = true }
        }
        groupNotice = notice.map { ($0, Date().addingTimeInterval(120)) }
        groupPaused = false
        saveActive(force: true); beginUpdates(); pushLive(); GroupHike.shared.recorderChanged()
        if notifyPeer, recording { RecordingLink.shared.userControl(.running) }
    }
    func pause() { pause(from: nil) }
    /// `start`: when the pause began (a live group pause's server time); nil is now.
    private func pause(from start: Date?, notice: String? = nil, notifyPeer: Bool = true) {
        guard recording || (active != nil && active?.pausedAt == nil) else { return }
        guide?.pause()
        // In a live group the location session stays on at low power (below), so a locked phone still hears the group.
        altimeter.stop()
        stopRestWatch(); if !wantsGroupWatch { manager.stopUpdatingLocation() }; active?.pausedAt = start ?? Date(); recording = false; updateGroupWatch()
        lossCheck?.cancel(); lossCheck = nil
        hasRecordingFix = false
        signalLost = false
        groupNotice = notice.map { ($0, .distantFuture) }
        groupPaused = notice != nil
        saveActive(force: true); pushLive()
        if notifyPeer { RecordingLink.shared.userControl(.paused) } else { RecordingLink.shared.publish() }
        GroupHike.shared.recorderChanged()
    }

    // ---- Live group hikes ----
    /// While a hike is recorded in a live group, GroupHike's 15 s timer asks the server for the group's state (it runs
    /// because the location session keeps the app alive in the background; standing still, fixes stop coming). While paused, the
    /// location session stays on at kilometre accuracy (cell and Wi-Fi, not GPS) and records nothing: only so a locked
    /// phone still hears the group's resume, SOS and regroup.
    private var listening = false
    /// The next resume continues the track (see resume): no gap is inferred before its first fix.
    private var continuousResume = false
    private var wantsGroupWatch: Bool {
        active != nil && canStartGPS && GroupHike.shared.joined != nil && (manager.authorizationStatus == .authorizedAlways || manager.authorizationStatus == .authorizedWhenInUse)
    }
    private func updateGroupWatch() {
        let listen = wantsGroupWatch && !recording
        guard listen != listening else { return }
        listening = listen
        if listen {
            // Never stopped since recording (see pause): only made coarser, so it may carry on in the background.
            manager.desiredAccuracy = kCLLocationAccuracyKilometer; manager.distanceFilter = 500
            manager.allowsBackgroundLocationUpdates = true; manager.startUpdatingLocation()
        } else if !recording { manager.stopUpdatingLocation() }
    }
    /// A group pause and its resume that both reached this phone late (resume already past), while recording: the finished
    /// interval goes straight into the saved track. GPS keeps running; fixes inside it stay but no longer count.
    /// Only the parts not already inside a pause go in (a pause made here by hand, or one still open), so pauses never
    /// overlap; they stay in time order. Works recording or paused.
    func groupInterval(from: Date, to: Date) -> String? {
        guard let hike = active else { return nil }
        if let refusal = groupRefusal { return refusal }
        let started = hike.startedAt.flatMap(TrackTime.parse) ?? .distantPast
        var free = [(max(started, min(from, Date())), min(to, Date()))].filter { $0.0 < $0.1 }
        var covered = (hike.pauses ?? []).compactMap { p -> (Date, Date)? in
            guard let a = TrackTime.parse(p.from), let b = TrackTime.parse(p.to) else { return nil }
            return (a, b)
        }
        if let open = hike.pausedAt { covered.append((open, .distantFuture)) }
        for (a, b) in covered {
            free = free.flatMap { (x, y) -> [(Date, Date)] in
                guard a < y, b > x else { return [(x, y)] }
                return [(x, min(y, a)), (max(x, b), y)].filter { $0.0 < $0.1 }
            }
        }
        // Gaps of under a second are not worth a pause (the server's times are in milliseconds, the track's in seconds).
        free = free.filter { $0.1.timeIntervalSince($0.0) >= 1 }
        guard !free.isEmpty else { return nil }
        let added = free.map { Pause(from: Self.iso.string(from: $0.0), to: Self.iso.string(from: $0.1)) }
        active?.pauses = ((hike.pauses ?? []) + added).sorted { (TrackTime.parse($0.from) ?? .distantPast) < (TrackTime.parse($1.from) ?? .distantPast) }
        if let updated = active { restoreMetrics(updated) }
        saveActive(force: true); pushLive()
        return nil
    }
    /// Out of the group while it had this recording paused: the pause stays open for Finish to close when finishing,
    /// otherwise recording resumes (nobody can resume it for the group any more).
    func groupLeft(finishing: Bool) {
        guard active != nil, !recording, groupPaused else { return }
        if finishing { groupPaused = false; groupNotice = nil; pushLive() }
        else { resume(notice: "Left the group · recording resumed") }
    }
    /// Joined or left a group: start or stop hearing it.
    func groupMembershipChanged() { updateGroupWatch(); pushLive() }
    /// The group's SOS or turnaround changed: the lock screen card follows.
    func groupChanged() { pushLive() }
    /// "Paused by Jesse" on the lock screen card, until `until`.
    private var groupNotice: (text: String, until: Date)?
    /// The current pause was started by the group (kept across restarts): only such a pause ends on a group resume.
    /// A pause made here by hand stays until resumed by hand.
    private var groupPaused: Bool {
        get { active.map { UserDefaults.standard.string(forKey: "groupPausedHike") == $0.id } ?? false }
        set { UserDefaults.standard.set(newValue ? active?.id : nil, forKey: "groupPausedHike") }
    }
    /// Why this recording must not follow the group: it belongs to another account. nil when it may.
    /// The current pause was started by the group (and is still open).
    var isGroupPaused: Bool { active != nil && !recording && active?.pausedAt != nil && groupPaused }
    /// Whether this phone's recording may be shared with the group as `account`: only one recorded by that very account
    /// (one with no owner is never shared). With nothing recording, there is nothing of another account's to share.
    func ownsForPosting(account: String?) -> Bool {
        guard let account else { return false }
        guard let hike = active else { return true }
        return hike.recordedBy == account
    }
    var groupRefusal: String? {
        guard let owner = active?.recordedBy, let account = store?.account, owner != account else { return nil }
        return "This recording belongs to \(owner)"
    }
    /// A group pause, from the server time `at` (lib/live-group.mjs). Fixes recorded after `at`, before the command got
    /// here, stay in the track inside the pause (excluded from distance and time). The start is clamped between the end
    /// of the last pause (or the hike's start) and now, so a skewed clock cannot make an invalid or future pause.
    /// Returns a reason when refused.
    func groupPause(at: Date, by name: String) -> String? {
        guard let hike = active else { return nil }
        if let refusal = groupRefusal { return refusal }
        let started = hike.startedAt.flatMap(TrackTime.parse) ?? .distantPast
        let lastEnd = hike.pauses?.last.flatMap { TrackTime.parse($0.to) } ?? .distantPast
        let start = max(started, lastEnd, min(at, Date()))
        if recording { pause(from: start, notice: "Paused by \(name)") }
        else {
            // Already paused (by hand, or waiting for location access): the pause now began when the group's did.
            // Not paused at all (waiting for location access) means the group's pause is the one in force.
            if hike.pausedAt == nil { groupPaused = true }
            if hike.pausedAt.map({ start < $0 }) ?? true { active?.pausedAt = start }
            groupNotice = ("Paused by \(name)", .distantFuture)
            saveActive(force: true); pushLive()
            if hike.pausedAt == nil { RecordingLink.shared.userControl(.paused) } else { RecordingLink.shared.publish() }
        }
        // The live total drops the fixes now inside the pause at once.
        if let hike = active, let paused = hike.pausedAt, hike.hasFixes(after: paused) {
            restoreMetrics(hike)
            saveActive(force: true); pushLive()
        }
        return nil
    }
    /// A group resume: recording restarts now; the pause ends at the server time `at` when that is after it began.
    func groupResume(at: Date, by name: String) -> String? {
        guard let hike = active else { return nil }
        if let refusal = groupRefusal { return refusal }
        guard !recording, let paused = hike.pausedAt, groupPaused else { return nil }
        // A resume time before this pause began (it was clamped later here) ends it where it began, never at now.
        resume(endingPauseAt: max(at, paused), notice: "Resumed by \(name)")
        return nil
    }
    /// For the planner's live group (the native-recording event): the phase and the numbers a member may share.
    /// Average moving pace (s per km, from 100 m), distance (m) and the current elevation (m).
    var groupVitals: (pace: Double?, distance: Double, elevation: Double?) {
        guard let hike = active, let start = hike.startedAt.flatMap(TrackTime.parse) else { return (nil, 0, nil) }
        let now = Date(), peer = hike.watchMetrics(RecordingLink.shared.remote)
        let distance = peer?.distance ?? hike.distance
        let elapsed = peer.map { $0.elapsed + ($0.phase == .running ? max(0, now.timeIntervalSince1970 - $0.updated) : 0) }
            ?? hike.elapsed(since: start, at: now)
        let pace = distance >= 100 && elapsed > 0 ? (elapsed * 1000 / distance).rounded() : nil
        let height = hike.elevationSource == "barometer" ? hike.points.last?.altitude : hike.points.last?.terrainAltitude
        return (pace, distance.rounded(), height?.rounded())
    }
    var groupDetail: (phase: String, json: String) {
        let phase = recording ? "running" : active == nil ? "idle" : "paused"
        let (pace, distance, elevation) = groupVitals
        // PHASE 2 HOOK, live heart rate: RecordingState (the Watch link) carries no heart rate yet, so this stays null.
        // Once the Watch workout sends bpm through RecordingLink, use it here, and only for this same workoutSessionUUID.
        let heartRate: Double? = nil
        let detail: [String: Any] = ["phase": phase, "distance": distance, "elevation": elevation ?? NSNull(),
                                     "pace": pace ?? NSNull(), "heartRate": heartRate ?? NSNull()]
        let json = (try? JSONSerialization.data(withJSONObject: detail)).flatMap { String(data: $0, encoding: .utf8) } ?? "{\"phase\":\"\(phase)\"}"
        return (phase, json)
    }
    var currentLocation: CLLocation? { manager.location }
    /// The latest fix Core Location delivered (also while paused in a group, and after Finish).
    private var lastFix: (location: CLLocation, hike: String?, account: String?)?
    /// Fixes this account may share: the last recorded point (only if this account recorded it) and the cached fix
    /// (only if taken for this account, and for this recording while one is active).
    private func ownedFixes(account: String?) -> [CLLocation] {
        var out: [CLLocation] = []
        guard let account else { return [] }
        if let hike = active, hike.recordedBy == account, let point = hike.points.last {
            let p = point.location
            out.append(CLLocation(coordinate: p.coordinate, altitude: p.altitude, horizontalAccuracy: 50, verticalAccuracy: p.verticalAccuracy, timestamp: p.timestamp))
        }
        if let fix = lastFix, fix.account == account, active == nil || fix.hike == active?.id { out.append(fix.location) }
        return out
    }
    /// Where this phone is for a recorder-state post: the newest owned fix, with its own time (the post says how old).
    func stateFix(account: String?) -> CLLocation? {
        guard groupRefusal == nil else { return nil }
        return ownedFixes(account: account).max(by: { $0.timestamp < $1.timestamp })
    }
    /// Where an SOS says you are: a fresh fix from Core Location (at most 30 s old, within 500 m: where the phone is
    /// now); else the newest owned fix, as a last-known position.
    func sosLocation(account: String?) -> (location: CLLocation, lastKnown: Bool)? {
        if let live = manager.location, live.horizontalAccuracy >= 0, live.horizontalAccuracy <= 500, live.timestamp.timeIntervalSinceNow > -30 { return (live, false) }
        return ownedFixes(account: account).max(by: { $0.timestamp < $1.timestamp }).map { ($0, true) }
    }
    var recordingState: RecordingState? {
        guard let active, let start = active.startedAt.flatMap(TrackTime.parse) else { return nil }
        let route = active.guideId ?? active.routeId
        return RecordingState(device: .iPhone, workoutSessionUUID: active.workoutSessionUUID ?? UUID(uuidString: active.id), alternateSession: UUID(uuidString: active.id),
                              waitingForLocation: active.pausedForLocation == true || (active.pausedAt == nil && !hasRecordingFix),
                              phase: recording && hasRecordingFix ? .running : .paused, routeId: route,
                              routeName: route == nil ? nil : active.name, turnaround: active.turnaround, started: (active.recordingBeganAt ?? start).timeIntervalSince1970,
                              elapsed: active.elapsed(since: start, at: Date()), distance: active.distance, gain: climb)
    }
    /// Called at launch: a recording recovered from disk resumes on its own, so it needs the store for its route alerts.
    func attach(_ store: Store) {
        self.store = store; restoreGuide()
        if let pendingNotice { store.inform(pendingNotice); self.pendingNotice = nil }
        GroupHike.shared.recorder = self; GroupHike.shared.store = store
        defer { updateGroupWatch() }
        RecordingLink.shared.isRecovering = { [weak self] in self?.recoveryNotice != nil }
        RecordingLink.shared.snapshot = { [weak self] in self?.recordingState }
        RecordingLink.shared.applyTurnaround = { [weak self] point in self?.turnAround(at: point) }
        RecordingLink.shared.observePeer = { [weak self] state in
            guard let self, let uuid = state.workoutSessionUUID else { return }
            if self.active == nil {
                guard store.cacheNotice == nil, self.recoveryNotice == nil, !store.containsSession(uuid),
                      !store.previouslyRemoved(uuid.uuidString), state.phase != .ended else { return }
                self.start(route: store.routes.first { $0.id == state.routeId }, store: store)
                return
            }
            self.restoreGuide()
            defer { self.pushLive() }
            self.retryLocationPause()
            guard let hike = self.active,
                  hike.watchRecordsHealth != true || hike.workoutSessionUUID == uuid,
                  state.alternateSession == nil || self.recordingState?.matches(state) == true,
                  let start = hike.startedAt.flatMap(TrackTime.parse), state.updated >= start.timeIntervalSince1970,
                  !store.containsSession(uuid), !store.previouslyRemoved(uuid.uuidString) else { return }
            // Concurrent starts converge on the Watch identity. The phone document keeps its stable file/server ID.
            guard let local = self.recordingState else { return }
            let takeRoute = state.suppliesRoute(over: local)
            guard hike.watchRecordsHealth != true || takeRoute else { return }
            self.guide?.clearQuestion(); self.active?.turnQuestionPending = nil
            if takeRoute {
                self.active?.turnaround = nil; self.active?.turnaroundAlong = nil; self.active?.turnDeclinedAt = nil
                let route = store.routes.first { $0.id == state.routeId }
                self.active?.guideId = state.routeId
                self.active?.routeId = route?.sharedBy == nil ? route?.id : nil
                self.active?.name = state.routeName ?? route?.name ?? hike.name
                self.active?.autoNamed = false
                self.guide = nil; self.restoreGuide()
            }
            if state.started < local.started || hike.pausedForLocation == true { self.active?.needsWatchTrack = true }
            self.active?.workoutSessionUUID = uuid
            self.active?.watchRecordsHealth = true
            self.saveActive(force: true)
            RecordingLink.shared.publish()
        }
        RecordingLink.shared.applyControl = { [weak self] phase in
            guard let self, self.active != nil else { return }
            switch phase {
            case .paused:
                self.active?.pausedForLocation = nil
                self.pause(from: nil, notifyPeer: false)
            case .running:
                if !self.recording {
                    self.resume(notifyPeer: false)
                    if self.locationSettingsReason != nil {
                        self.active?.pausedForLocation = true
                        self.saveActive(force: true)
                    }
                }
            case .ended:
                do { try self.stop(store: store, fromWatch: true) }
                catch { self.error = error.localizedDescription }
            }
        }
        RecordingLink.shared.discardSession = { [weak self] _ in
            do { try self?.discard(notifyPeer: false) } catch { self?.error = error.localizedDescription }
        }
        // A crash after store.add left the already-saved active file behind. Complete Save locally.
        if let hike = active, store.hikes.contains(where: { $0.id == hike.id && $0.source == "ios" && $0.points == hike.points && $0.endedAt != nil }) {
            RecordingLink.shared.userControl(.ended)
            clearRecording()
        }
        RecordingLink.shared.watchSaved = { [weak self] id in
            if let active = self?.active, active.workoutSessionUUID == id,
               let owner = active.recordedBy, owner != store.account { return }
            store.queueWatchImport(id)
        }
        RecordingLink.shared.watchBackupReleased = { [weak self] id in
            if self?.active?.workoutSessionUUID == id {
                self?.active?.needsWatchTrack = false
                self?.saveActive(force: true)
            }
            store.releasedWatchBackup(id)
        }
        RecordingLink.shared.restorePeer()
        holdBackgroundSession()
        RecordingLink.shared.reconcileCurrent()
        // A recording recovered after a restart: rebuild the climb and bring its Live Activity back.
        guard let active else { live.end(); return }
        restoreMetrics(active)
        if recording || active.pausedAt != nil { showLiveActivity() }
        else if active.pausedAt == nil { beginUpdates() }
    }
    private func restoreGuide() {
        guard guide == nil, let hike = active, let id = hike.guideId ?? hike.routeId,
              let route = store?.routes.first(where: { $0.id == id }) else { return }
        guide = RouteGuide(route: route, hikeID: hike.id)
        // A legacy coordinate-only turn needs the recorded progress to distinguish overlapping passes.
        if let point = hike.turnaround, let at = hike.turnaroundAlong { _ = guide?.fold(at: point, along: at) }
        guide?.prime(with: hike.points, declinedAt: hike.turnDeclinedAt, questionPending: hike.turnQuestionPending == true)
        if let point = hike.turnaround, hike.turnaroundAlong == nil, let at = guide?.fold(at: point, along: nil) {
            active?.turnaroundAlong = at
            saveActive(force: true)
        }
    }

    var canTurnAround: Bool { active?.turnaround == nil && guide?.canTurnAround == true }
    func turnAround() {
        guard canTurnAround, let point = guide?.turnaroundPoint else { return }
        turnAround(at: point, along: guide?.progress)
    }
    private func turnAround(at point: TurnaroundPoint, along: Double? = nil) {
        guard active != nil, active?.turnaround != point, CLLocationCoordinate2DIsValid(point.coordinate) else { return }
        // A Watch can start the hike before its route is in the phone's cache. Restore folds it when available.
        let at = guide?.fold(at: point, along: along)
        guard guide == nil || at != nil else { return }
        active?.turnaround = point; active?.turnaroundAlong = at; active?.turnQuestionPending = nil
        saveActive(force: true); pushLive(); RecordingLink.shared.publish()
    }
    func answerTurn(_ accept: Bool, hike: String, route: String) {
        guard active?.id == hike, (active?.guideId ?? active?.routeId) == route, active?.watchRecordsHealth != true, active?.turnQuestionPending == true, canTurnAround else { return }
        if accept { turnAround() }
        else { guide?.decline(); active?.turnQuestionPending = nil; active?.turnDeclinedAt = guide?.declinedAt; saveActive(force: true) }
    }
    /// Called when the app moves to the background so the latest points survive termination.
    func flush() { saveActive(force: true) }
    func discard(notifyPeer: Bool = true) throws {
        guard recoveryNotice == nil, let state = recordingState, let id = state.workoutSessionUUID else { return }
        // The Watch already saved this hike to Apple Health (saved wins): drop only this phone's copy, never upload it.
        if state.sessions.contains(where: { RecordingLink.shared.watchHealth(for: $0) == .saved }) {
            if FileManager.default.fileExists(atPath: activeURL.path) { try FileManager.default.removeItem(at: activeURL) }
            clearRecording()
            let notice = "Discarded here. Your Watch saved it."
            if let store { store.inform(notice) } else { pendingNotice = notice }
            return
        }
        if notifyPeer { RecordingLink.shared.sendDiscard(id) }
        if FileManager.default.fileExists(atPath: activeURL.path) { try FileManager.default.removeItem(at: activeURL) }
        clearRecording()
    }
}
