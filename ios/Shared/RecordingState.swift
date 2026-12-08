import Foundation
import Combine
import WatchConnectivity

/// Only these summary fields go to the paired device. Track points stay with the recorder.
struct RecordingState: Codable, Equatable {
    enum Device: String, Codable { case iPhone, watch }
    enum Phase: String, Codable { case running, paused, ended }
    let device: Device
    var workoutSessionUUID: UUID?
    // The phone's original UUID when the devices started independently.
    var alternateSession: UUID?
    var sessions: [UUID] { [workoutSessionUUID, alternateSession].compactMap { $0 } }
    func matches(_ other: RecordingState) -> Bool { sessions.contains(where: other.sessions.contains) }
    func suppliesRoute(over local: RecordingState) -> Bool {
        guard let routeId, routeId != local.routeId else { return false }
        return local.routeId == nil || started < local.started || (started == local.started && device == .watch)
    }
    var control: Control?
    struct Control: Codable, Equatable {
        let session: UUID, phase: Phase, updated: TimeInterval
        let sender: Device
        func follows(_ other: Control?) -> Bool {
            guard let other else { return true }
            return updated == other.updated ? sender.rawValue > other.sender.rawValue : updated > other.updated
        }
    }
    typealias WatchHealth = RecordingHistory.Health
    var waitingForLocation: Bool?
    var sharedPause: Bool { phase == .paused && waitingForLocation != true }
    var watchHealth: WatchHealth?
    var phase: Phase
    var routeId: String?, routeName: String?
    var turnaround: TurnaroundPoint?
    func turnaround(for local: RecordingState) -> TurnaroundPoint? {
        guard matches(local), routeId != nil, routeId == local.routeId, turnaround != local.turnaround,
              local.turnaround == nil || device == .watch else { return nil }
        return turnaround
    }
    let started: TimeInterval
    var elapsed: TimeInterval, distance: Double, gain: Double
    var updated = Date().timeIntervalSince1970
}

/// Both delegates use the same timestamp-ordered mailbox for live and queued deliveries.
@MainActor final class RecordingLink: ObservableObject {
    static let shared = RecordingLink()
    private static let key = "recordingState", contextKey = "currentRecordingState"
    private let localKey = "localRecordingState", controlKey = "lastRecordingControl"
    var observePeer: ((RecordingState) -> Void)?
    /// The other device discarded the hike with this session: throw this device's copy away too.
    var discardSession: ((UUID) -> Void)?
    var applyControl: ((RecordingState.Phase) -> Void)?
    var applyTurnaround: ((TurnaroundPoint) -> Void)?
    private var lastControl: RecordingState.Control? {
        UserDefaults.standard.data(forKey: controlKey).flatMap { try? JSONDecoder().decode(RecordingState.Control.self, from: $0) }
    }
    private let savedKey = "pairedRecordingState"
    @Published private(set) var remote: RecordingState?
    private(set) var lastClosure: TimeInterval = 0
    private var newest: RecordingState?
    private var expiry: Task<Void, Never>?, heartbeat: Task<Void, Never>?
    var isRecovering: (() -> Bool)?
    var snapshot: (() -> RecordingState?)?

    var watchSaved: ((UUID) -> Void)?
    var watchBackupReleased: ((UUID) -> Void)?
    func restorePeer() {
        if let data = UserDefaults.standard.data(forKey: savedKey) { receive(data) }
    }

    // A queued heartbeat must never restart a finished hike, including after relaunch.
    private let history = RecordingHistory()
    private let pendingKey = "pendingRecordingMessages"
    func watchHealth(for id: UUID) -> RecordingState.WatchHealth? { history.health(id) }
    func confirmHealthSave(_ id: UUID) {
        if history.health(id) != .saved { history.remember(.saved, for: id, updated: Date().timeIntervalSince1970) }
    }
    func backupSaved(session id: UUID, workoutSession: String?) {
        var message: [String: Any] = ["savedWatchSession": id.uuidString, "updated": Date().timeIntervalSince1970]
        message["healthWorkoutSession"] = workoutSession
        send(message)
    }
    func backupDiscarded(session id: UUID) {
        send(["watchHealth": RecordingState.WatchHealth.failed.rawValue, "discardedBackup": id.uuidString,
              "updated": Date().timeIntervalSince1970])
    }
    func wasLegacyDiscard(_ id: UUID) -> Bool { history.wasLegacyDiscard(id) }
    func finishedOnWatch(_ ids: [UUID]) { remember(.ended, for: ids) }
    func isClosed(_ id: UUID) -> Bool { history.terminal([id]) != nil }
    private func remember(_ action: RecordingHistory.Terminal, for ids: [UUID], updated: TimeInterval = Date().timeIntervalSince1970) {
        let now = Date().timeIntervalSince1970
        if updated > now - 120, history.terminal(ids) == nil { lastClosure = now }
        history.remember(action, for: ids, updated: updated)
        if let remote, history.terminal(remote.sessions) != nil { self.remote = nil }
    }

    func receive(_ data: Data?) {
        guard let data, let state = try? JSONDecoder().decode(RecordingState.self, from: data) else { return }
        if state.device == .watch, Date().timeIntervalSince1970 - state.updated < 30 * 86400, let result = state.watchHealth {
            if result == .saved, let id = state.workoutSessionUUID, history.health(id) != .saved { watchSaved?(id) }
            for id in Set(state.sessions) { history.remember(result, for: id, updated: state.updated) }
        }
        if let command = state.control, command.phase == .ended, state.sessions.contains(command.session) {
            remember(.ended, for: state.sessions, updated: command.updated)
        }
        if newest.map({ state.updated > $0.updated }) ?? true {
            newest = state
            UserDefaults.standard.set(data, forKey: savedKey)
            expire()
            if remote != nil { observePeer?(state) }
        }
        // The first packet carrying the Watch UUID can also be its last. Bind the alias
        // before filing the phone track, but never start a recorder from terminal state.
        if state.phase == .ended, let local = snapshot?(), local.phase != .ended, local.matches(state) {
            observePeer?(state)
        }
        // A newer summary can belong to the next hike. Still deliver controls for our active one.
        reconcile(state)
    }

    /// Retry after authorization/recovery, when there was no recorder to accept the delivery.
    func reconcileCurrent() {
        guard !applyTerminal() else { return }
        if let newest { reconcile(newest) }
        // A process can stop after persisting a control but before GPS/HealthKit applies it.
        if let local = snapshot?(), local.phase != .ended, let command = lastControl,
           local.sessions.contains(command.session), command.phase != local.phase || (command.phase == .paused && local.waitingForLocation == true) {
            applyControl?(command.phase)
        }
    }

    @discardableResult private func applyTerminal() -> Bool {
        guard let local = snapshot?(), local.phase != .ended, let action = history.terminal(local.sessions) else { return false }
        if action == .discarded, let id = local.workoutSessionUUID { discardSession?(id) }
        else { applyControl?(.ended) }
        return true
    }

    private func reconcile(_ state: RecordingState) {
        guard !applyTerminal(), let local = snapshot?(), local.phase != .ended, state.phase != .ended,
              local.matches(state), let applyControl else { return }
        if let point = state.turnaround(for: local) { applyTurnaround?(point) }
        let previous = lastControl.flatMap { local.sessions.contains($0.session) ? $0 : nil }
        guard let command = state.control, state.sessions.contains(command.session) else {
            // Older recordings can have an open pause without a control. Preserve that pause
            // when joining two live recorders, and give it a revision for future reconnects.
            if previous == nil, remote?.updated == state.updated, state.sharedPause, local.phase == .running {
                userControl(.paused)
                applyControl(.paused)
            }
            return
        }
        guard command.follows(previous) else { return }
        UserDefaults.standard.set(try? JSONEncoder().encode(command), forKey: controlKey)
        applyControl(command.phase)
    }

    func sendDiscard(_ id: UUID) {
        let ids = snapshot?()?.sessions ?? [id]
        remember(.discarded, for: ids)
        send(["discardSession": id.uuidString, "discardSessions": ids.map(\.uuidString), "updated": Date().timeIntervalSince1970])
    }

    func userControl(_ phase: RecordingState.Phase) {
        guard let local = snapshot?(), let id = local.workoutSessionUUID else { return }
        let previous = lastControl.flatMap { local.sessions.contains($0.session) ? $0.updated : nil } ?? 0
        let command = RecordingState.Control(session: id, phase: phase, updated: max(Date().timeIntervalSince1970, previous.nextUp), sender: local.device)
        UserDefaults.standard.set(try? JSONEncoder().encode(command), forKey: controlKey)
        if phase == .ended { remember(.ended, for: local.sessions) }
        publish()
    }

    private func expire() {
        expiry?.cancel()
        guard let newest, newest.phase != .ended, history.terminal(newest.sessions) == nil else { remote = nil; return }
        let remaining = min(120, newest.updated + 120 - Date().timeIntervalSince1970)
        guard remaining > 0 else { remote = nil; return }
        remote = newest
        expiry = Task {
            try? await Task.sleep(for: .seconds(remaining))
            if !Task.isCancelled { remote = nil }
        }
    }

    func connected() {
        guard WCSession.isSupported(), WCSession.default.activationState == .activated else { return }
        let session = WCSession.default
        receive((session.receivedApplicationContext[Self.contextKey] ?? session.receivedApplicationContext[Self.key]) as? Data)
        expire()
        flushPending()
        if let remote { observePeer?(remote) }
        reconcileCurrent()
        publish()
        if session.isReachable { session.sendMessage(["requestRecordingState": true], replyHandler: nil) }
    }

    func received(_ message: [String: Any]) {
        let updated = message["updated"] as? TimeInterval ?? Date().timeIntervalSince1970
        if message["watchHealth"] as? String == RecordingState.WatchHealth.failed.rawValue,
           let id = (message["discardedBackup"] as? String).flatMap(UUID.init(uuidString:)) {
            history.remember(.released, for: id, updated: updated)
            if history.health(id) == .released { watchBackupReleased?(id) }
        }
        if let id = (message["savedWatchSession"] as? String).flatMap(UUID.init(uuidString:)) {
            if history.health(id) != .saved {
                let workoutID = (message["healthWorkoutSession"] as? String).flatMap(UUID.init(uuidString:))
                watchSaved?(workoutID ?? id)
            }
            history.remember(.saved, for: id, updated: updated)
        }
        if let id = (message["discardSession"] as? String).flatMap(UUID.init(uuidString:)) {
            let ids = (message["discardSessions"] as? [String] ?? []).compactMap(UUID.init(uuidString:))
            remember(.discarded, for: ids + [id], updated: updated)
            applyTerminal()
        }
        receive((message[Self.key] ?? message[Self.contextKey]) as? Data)
        if message["requestRecordingState"] as? Bool == true { publish() }
    }

    func publish(periodic: Bool = false) {
        heartbeat?.cancel()
        guard WCSession.isSupported(), isRecovering?() != true, let snapshot else { return }
        let session = WCSession.default
        let defaults = UserDefaults.standard
        var state: RecordingState
        if let current = snapshot() {
            state = current
            if let command = lastControl, current.sessions.contains(command.session) {
                state.control = command
                if command.phase == .ended { state.phase = .ended }
            }
            if state.phase != .ended {
                #if os(watchOS)
                let frequent = session.isReachable && session.receivedApplicationContext["phoneForeground"] as? Bool == true
                #else
                let frequent = session.isReachable
                #endif
                heartbeat = Task {
                    try? await Task.sleep(for: .seconds(frequent ? 15 : 60))
                    if !Task.isCancelled { publish(periodic: true) }
                }
            }
        } else {
            guard let data = defaults.data(forKey: localKey) ?? session.applicationContext[Self.key] as? Data,
                  var last = try? JSONDecoder().decode(RecordingState.self, from: data) else { return }
            if last.phase != .ended { last.phase = .ended; last.updated = Date().timeIntervalSince1970 }
            state = last
        }
        guard let data = try? JSONEncoder().encode(state) else { return }
        defaults.set(data, forKey: localKey)
        send([Self.key: data, "heartbeat": periodic], periodic: periodic)
    }

    private func flushPending() {
        let defaults = UserDefaults.standard
        guard let pending = defaults.array(forKey: pendingKey) as? [[String: Any]] else { return }
        for message in pending { send(message) }
        defaults.removeObject(forKey: pendingKey)
    }

    private func send(_ message: [String: Any], periodic: Bool = false) {
        guard WCSession.isSupported() else { return }
        let session = WCSession.default
        guard session.activationState == .activated else {
            if !periodic {
                let defaults = UserDefaults.standard
                var pending = defaults.array(forKey: pendingKey) as? [[String: Any]] ?? []
                pending.append(message)
                defaults.set(pending, forKey: pendingKey)
            }
            return
        }
        #if os(iOS)
        guard session.isPaired, session.isWatchAppInstalled else { return }
        #endif
        // The launch configuration has no session ID. Give a waking peer the latest snapshot
        // immediately, even if earlier transfers are still queued. Keep the settings context.
        if !periodic, let data = message[Self.key] as? Data {
            var context = session.applicationContext
            context[Self.contextKey] = data
            try? session.updateApplicationContext(context)
        }
        if !session.isReachable {
            enqueue(message, session: session, periodic: periodic)
        } else if periodic {
            session.sendMessage(message, replyHandler: nil) { _ in
                Task { @MainActor in self.enqueue(message, session: session, periodic: true) }
            }
        } else {
            // The app can suspend after the live send. Give phase changes a durable copy now.
            enqueue(message, session: session, periodic: false)
            session.sendMessage(message, replyHandler: nil)
        }
    }

    private func enqueue(_ message: [String: Any], session: WCSession, periodic: Bool) {
        // One waiting heartbeat suffices. Keep each start, pause, resume and end.
        if periodic, session.outstandingUserInfoTransfers.contains(where: { $0.userInfo["heartbeat"] as? Bool == true }) { return }
        session.transferUserInfo(message)
    }
}

/// Either device can edit the Watch controls offline. Replaying an older context must
/// not undo a later choice. Units have a single owner (the phone) and travel separately.
enum WatchPreferences {
    static let saverKey = "batterySaver"
    private static let revision = "watchPreferencesUpdated"
    static func changed() {
        UserDefaults.standard.set(Date().timeIntervalSince1970, forKey: revision)
    }
    static func merge(into context: inout [String: Any]) -> Bool {
        let defaults = UserDefaults.standard
        let updated = defaults.double(forKey: revision)
        // Earlier versions left a recording summary in the persistent settings dictionary.
        let removedLegacyState = context.removeValue(forKey: "recordingState") != nil
        #if os(iOS)
        guard updated > 0 else { return removedLegacyState }
        #endif
        guard context[revision] as? Double != updated else { return removedLegacyState }
        context[revision] = updated
        context[Wireframe.Palette.key] = defaults.string(forKey: Wireframe.Palette.key) ?? "auto"
        context[saverKey] = defaults.object(forKey: saverKey) as? Bool ?? true
        return true
    }
    static func receive(_ context: [String: Any]) {
        let defaults = UserDefaults.standard
        guard let updated = context[revision] as? Double,
              defaults.object(forKey: revision) == nil || updated > defaults.double(forKey: revision),
              let theme = context[Wireframe.Palette.key] as? String, Wireframe.Palette.choices.contains(theme),
              let saver = context[saverKey] as? Bool else { return }
        defaults.set(theme, forKey: Wireframe.Palette.key)
        defaults.set(saver, forKey: saverKey)
        defaults.set(updated, forKey: revision)
    }
}
