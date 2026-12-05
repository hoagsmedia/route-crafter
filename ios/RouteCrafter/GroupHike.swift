import SwiftUI
import UIKit
import AVFoundation
import VisionKit
import CoreLocation
import UserNotifications

/// Live group hikes (lib/live-group.mjs). The planner relays the group's numbered commands,
/// {type:'groupCommand', seq, command:'start'|'pause'|'resume', at, byName, groupId}, and this applies each one to the
/// native recording once, in order: a seq at or below the last one applied for that group is ignored (duplicates, late
/// arrivals, a reloaded planner replaying them). The last seq per group survives an app restart.
///
/// The planner is suspended while the phone is locked, so this also asks the server itself (GET /api/live-groups/:id,
/// at most every 15 s) whenever the app is running and this phone is in a group: pauses and resumes, SOS, regroup
/// points and the turnaround time arrive that way. Locked, the app only runs while a hike records (its location
/// session keeps it awake); with no recording, alerts arrive only while the app is open.
@MainActor final class GroupHike: ObservableObject {
    static let shared = GroupHike()
    /// Sending SOS from this iPhone (the hold control, "I'm OK", the planner's hand-over, retries). Off in this build:
    /// SOS from others is still received, shown and can be marked Seen.
    static let sosEnabled = false
    /// "Paused by Jesse": a short banner over every screen.
    @Published private(set) var notice: String?
    /// A group start while nothing records: the name of who started it, until the person answers. Never starts on its own.
    @Published var startRequest: String?
    private let seqKey = "groupCommandSeq"
    private var hide: Task<Void, Never>?
    /// Commands already announced while nothing was recording (not applied, so a later re-sync can still apply them).
    private var announced: [String: Int] = [:]
    /// The recorder and store (set at launch): polls apply commands to the recorder and redraw its Live Activity.
    weak var recorder: Recorder?
    weak var store: Store? { didSet { if let store { launch(store: store) } } }
    /// At launch, before any group work resumes: an SOS left by an older build is dropped (never sent); a group this phone
    /// was leaving is not treated as joined; the leave is retried first; and nothing is posted until the server (a poll)
    /// or the planner (groupJoined) has confirmed the membership.
    private func launch(store: Store) {
        UserDefaults.standard.removeObject(forKey: "liveGroupPendingSOS")
        if let pending = pendingLeave, joined?.id == pending.id { setJoined(nil) }
        membershipVerified = false
        updateTimer()
        Task {
            await retryLeave(store: store, announce: false)
            if Self.sosEnabled { resumePendingSOS(store: store) }
            lastPoll = .distantPast; poll(store: store)
        }
    }
    /// The server or the planner has confirmed this membership since launch: positions may be posted.
    private var membershipVerified = false

    // ---- The group this person is in (the planner says so: groupJoined / groupLeft), kept across restarts ----
    /// Bound to the server origin and Tailscale login that joined: after a switch of either, nothing is posted, polled
    /// or sent for it until that server's planner confirms the membership again (groupJoined).
    struct Joined: Codable, Equatable { var id: String; var shareVitals: Bool; var members: Int?; var account: String?; var origin: String? }
    private static let joinedKey = "liveGroupJoined"
    @Published private(set) var joined: Joined? = UserDefaults.standard.data(forKey: joinedKey).flatMap { try? JSONDecoder().decode(Joined.self, from: $0) }
    private func setJoined(_ value: Joined?) {
        guard value != joined else { return }
        let changedGroup = value?.id != joined?.id, old = joined?.id
        joined = value
        UserDefaults.standard.set(value.flatMap { try? JSONEncoder().encode($0) }, forKey: Self.joinedKey)
        if changedGroup { resetSignals() }
        // Out of a group: its SOS is no longer retried ("delivery unconfirmed" if a request went out).
        if changedGroup, let old { for pending in pendingSOSList where pending.group == old { stopPending(pending) } }
        updateTimer()
        recorder?.groupMembershipChanged()
        if value != nil { stateDirty = true }
    }
    func membership(_ message: [String: Any], store: Store) {
        guard let id = message["groupId"] as? String, Self.validID(id) else { return }
        if message["type"] as? String == "groupLeft" {
            if pendingLeave?.id == id { setPendingLeave(nil) }
            // The planner left: a pause the group started is closed when the hike is being finished, else resumed.
            if joined?.id == id { setJoined(nil); recorder?.groupLeft(finishing: message["finishing"] as? Bool == true) }
            return
        }
        // Left on this phone, and the server has not confirmed it yet: the planner's view of the group is out of date.
        if pendingLeave?.id == id { return }
        let members = (message["members"] as? NSNumber)?.intValue
        // Asked once, on joining: SOS, regroup and turnaround alerts reach a locked phone only as notifications.
        if joined?.id != id { Self.requestNotifications() }
        setJoined(Joined(id: id, shareVitals: message["shareVitals"] as? Bool == true, members: members.map { max(1, min($0, 30)) },
                         account: store.account, origin: store.serverOrigin))
        membershipVerified = true
    }
    /// The group as this phone may use it now: joined on this same server origin with the login Tailscale is signed in
    /// as, and not being left. `origin` goes with every request so a server switch in between sends nothing.
    private func usable(_ store: Store) -> (group: Joined, path: String, origin: String)? {
        guard let group = joined, let origin = group.origin, origin == store.serverOrigin, group.account == store.account,
              Self.validID(group.id), pendingLeave?.id != group.id else { return nil }
        return (group, "live-groups/\(group.id)", origin)
    }
    /// Whether a message from the planner about `groupId` may act: it is this phone's current, usable group.
    func isCurrent(_ groupId: String?, store: Store) -> Bool { groupId != nil && usable(store)?.group.id == groupId }
    private static func validID(_ id: String) -> Bool { id.range(of: "^[0-9a-f]{24}$", options: .regularExpression) != nil }
    static func requestNotifications() {
        UNUserNotificationCenter.current().getNotificationSettings { settings in
            guard settings.authorizationStatus == .notDetermined else { return }
            UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { _, _ in }
        }
    }

    // ---- A 15 s timer while in a group (or a leave or SOS is waiting): polls, recorder state, retries. It only fires
    // while the app runs: open, or recording in the background.
    private var timer: Timer?
    private func updateTimer() {
        let want = store != nil && (joined != nil || pendingLeave != nil || (Self.sosEnabled && !pendingSOSList.isEmpty))
        if want, timer == nil {
            timer = Timer.scheduledTimer(withTimeInterval: 15, repeats: true) { _ in Task { @MainActor in GroupHike.shared.tick() } }
        } else if !want { timer?.invalidate(); timer = nil }
    }
    func tick() {
        guard let store else { return }
        poll(store: store)
        postState(store: store)
        if Self.sosEnabled, !pendingSOSList.isEmpty, delivery == nil { delivery = Task { await deliverSOS(store: store) } }
        Task { await retryLeave(store: store, announce: false) }
    }

    // ---- Native position posting: the web view is suspended while the phone is locked, so the recorder's own fixes go
    // to POST /api/live-groups/:id/position, at most every 5 s. Nothing is queued: a fix that cannot go now is dropped.
    private var lastPost = Date.distantPast, posting = false
    /// The recorder's state changed (paused, resumed, finished) since the last post that carried it.
    private var stateDirty = false, lastStatePost = Date.distantPast
    func recorded(_ fix: CLLocation, recorder: Recorder, store: Store) {
        guard fix.horizontalAccuracy >= 0, fix.horizontalAccuracy <= 100, abs(fix.timestamp.timeIntervalSinceNow) < 30 else { return }
        post(fix, recorder: recorder, store: store)
    }
    /// The recorder paused, resumed or finished: the group learns at once, with the last fix and its own time.
    func recorderChanged() {
        stateDirty = true
        if let store { postState(store: store) }
    }
    /// Recorder state without a new coordinate: on a change, every minute while paused in the group, and every 2 min
    /// while idle in it. Only fixes this account recorded; idle, only one under 9.5 min old (no stale coordinates).
    private func postState(store: Store) {
        guard let recorder, recorder.ownsForPosting(account: store.account) else { stateDirty = false; return }
        let idle = recorder.active == nil
        let since = Date().timeIntervalSince(lastStatePost)
        guard stateDirty || (!idle && !recorder.recording && since >= 60) || (idle && since >= 120) else { return }
        guard let fix = recorder.stateFix(account: store.account), !idle || fix.timestamp.timeIntervalSinceNow > -9.5 * 60 else {
            if idle { stateDirty = false }
            return
        }
        post(fix, recorder: recorder, store: store)
    }
    private func post(_ fix: CLLocation, recorder: Recorder, store: Store) {
        // A recording that belongs to another account is never shared as this one (coordinates or vitals).
        guard membershipVerified, recorder.ownsForPosting(account: store.account), let (group, path, origin) = usable(store), !posting, !store.serverUnreachable, Date().timeIntervalSince(lastPost) >= 5 else { return }
        let state = recorder.recording ? "running" : recorder.active == nil ? "idle" : "paused"
        var body: [String: Any] = ["lat": fix.coordinate.latitude, "lng": fix.coordinate.longitude,
                                   "accuracy": min(max(fix.horizontalAccuracy, 0), 100_000).rounded(), "recorder": state]
        // The fix's own time, when the server will take it (at most 10 min old); older, the age is left unknown.
        let age = -fix.timestamp.timeIntervalSinceNow
        if age > -25, age < 9.5 * 60 { body["fixAt"] = (fix.timestamp.timeIntervalSince1970 * 1000).rounded() }
        if fix.verticalAccuracy >= 0, (-1000...10000).contains(fix.altitude) { body["alt"] = fix.altitude.rounded() }
        if fix.course >= 0, fix.course <= 360, age < 30 { body["heading"] = fix.course.rounded() }
        if fix.speed >= 0, fix.speed <= 150, age < 30 { body["speed"] = fix.speed }
        if group.shareVitals {
            // pace s/km, distance m, elevation m; heartRate stays out until the Watch sends it (Phase 2, see groupDetail).
            var vitals: [String: Any] = [:]
            let v = recorder.groupVitals
            if let pace = v.pace, pace <= 86400 { vitals["pace"] = pace }
            if (0...2e6).contains(v.distance) { vitals["distance"] = v.distance }
            if let e = v.elevation, (-1000...10000).contains(e) { vitals["elevation"] = e }
            body["vitals"] = vitals
        }
        lastPost = Date(); posting = true
        let wasDirty = stateDirty; stateDirty = false
        let sentAs = group.account
        Task {
            let status = await store.groupJSON("\(path)/position", body: body, origin: origin, account: sentAs)?.status
            posting = false
            if let status, (200..<300).contains(status) { lastStatePost = Date() } else if wasDirty { stateDirty = true }
            // Not in the group any more (removed, ended, no longer a member): stop posting. 429 and anything else: drop.
            if let status, [403, 404, 410].contains(status), joined?.id == group.id { left(group.id, notice: status == 410 ? "The group hike has ended" : nil) }
        }
    }

    /// A command relayed by the planner: only for this phone's current group (never one being left).
    func handle(_ message: [String: Any], recorder: Recorder, store: Store) {
        guard let group = message["groupId"] as? String, isCurrent(group, store: store),
              let seq = (message["seq"] as? NSNumber)?.intValue, seq > 0,
              let command = message["command"] as? String, ["start", "pause", "resume"].contains(command),
              let at = Self.serverTime(message["at"]) else { return }
        apply(group: group, seq: seq, command: command, at: at, byName: message["byName"] as? String, recorder: recorder)
    }
    /// The planner caught up on a pause and resume that are both over: {type:'groupInterval', groupId, from, to, seq}
    /// (seq: the resume's). Written straight into the saved track, like a poll's late pair.
    func interval(_ message: [String: Any], recorder: Recorder, store: Store) {
        guard let group = message["groupId"] as? String, isCurrent(group, store: store),
              let seq = (message["seq"] as? NSNumber)?.intValue, seq > appliedSeq(group) ?? 0,
              let from = Self.serverTime(message["from"]), let to = Self.serverTime(message["to"]), to >= from else { return }
        applyInterval(group: group, seq: seq, from: from, to: to, byName: message["byName"] as? String, recorder: recorder)
    }
    private func applyInterval(group: String, seq: Int, from: Date, to: Date, byName: String?, recorder: Recorder) {
        guard recorder.active != nil else { return }  // nothing recording: nothing to apply (not marked applied)
        let name = Self.displayName(byName)
        // Paused by the group already (the pause came on time, the resume late): end that pause at the resume's time.
        // Otherwise (recording, or paused by hand) the parts of the interval not already inside a pause go in.
        let refusal = recorder.isGroupPaused ? recorder.groupResume(at: to, by: name) : recorder.groupInterval(from: from, to: to)
        if let refusal {
            // Not applied (another account's recording): said once, tried again by a later poll.
            if refused[group] != seq { refused[group] = seq; show(refusal, seconds: 8) }
            return
        }
        markApplied(group, seq)
        show("Paused and resumed by \(name)")
    }
    private var refused: [String: Int] = [:]
    private static func displayName(_ byName: String?) -> String {
        let given = byName?.trimmingCharacters(in: .whitespacesAndNewlines).prefix(60)
        return given.map(String.init).flatMap { $0.isEmpty ? nil : $0 } ?? "the group"
    }
    private func appliedSeq(_ group: String) -> Int? { (UserDefaults.standard.dictionary(forKey: seqKey) as? [String: Int])?[group] }
    private func markApplied(_ group: String, _ seq: Int) {
        var applied = UserDefaults.standard.dictionary(forKey: seqKey) as? [String: Int] ?? [:]
        if applied.count >= 20 { applied = [:] }  // one active group per person: old groups need not be remembered
        applied[group] = max(seq, applied[group] ?? 0)
        UserDefaults.standard.set(applied, forKey: seqKey)
    }
    /// One group command, from the planner or a native poll. `at` is on this phone's clock.
    private func apply(group: String, seq: Int, command: String, at: Date, byName: String?, recorder: Recorder) {
        var at = at
        let applied = appliedSeq(group)
        guard seq > applied ?? 0 else { return }
        let name = Self.displayName(byName)
        // Nothing recording: a pause or resume has nothing to apply to. It is not marked applied, so once recording
        // starts its own sync applies the group's state; it is announced once.
        if command != "start", recorder.active == nil {
            if seq > announced[group] ?? 0 { announced[group] = seq; show("\(command == "pause" ? "Paused" : "Resumed") by \(name)") }
            return
        }
        // The first command applied for a group (joined late, or recording started late) is that group's current state,
        // not an event to replay: it never reaches back before now.
        if applied == nil { at = max(at, Date()) }
        markApplied(group, seq)
        switch command {
        case "pause":
            if let refusal = recorder.groupPause(at: at, by: name) { show(refusal, seconds: 8); return }
            // The Watch recording this same session pauses too (RecordingLink's control path).
            if recorder.active != nil { RecordingLink.shared.userControl(.paused) }
            show("Paused by \(name)")
        case "resume":
            if let refusal = recorder.groupResume(at: at, by: name) { show(refusal, seconds: 8); return }
            if recorder.recording { RecordingLink.shared.userControl(.running) }
            show("Resumed by \(name)")
        default:
            if recorder.active == nil { startRequest = name; UIImpactFeedbackGenerator(style: .light).impactOccurred() }
            else { show("Started by \(name)") }
        }
    }
    /// A recording just started: on the next poll it follows the group's state from its own start (pauses that overlap
    /// it, and a pause still open), whatever commands were applied to earlier recordings.
    private var syncRecording: String?
    func recordingStarted(_ id: String) {
        syncRecording = id; lastPoll = .distantPast
        if let store { poll(store: store) }
    }

    // ---- Native poll ----
    private struct Snapshot: Decodable {
        struct Turnaround: Decodable { let at: Double; let byName: String? }
        struct Regroup: Decodable { let id: String?; let seq: Int; let note: String?; let at: Double; let by: String?; let byName: String? }
        struct Ack: Decodable { let login: String; let name: String? }
        struct SOS: Decodable { let id: String?; let seq: Int; let login: String; let name: String?; let at: Double; let fixAt: Double?; let ackedBy: [Ack]? }
        struct Command: Decodable { let seq: Int; let type: String; let at: Double; let byName: String? }
        struct Hike: Decodable { let state: String; let seq: Int; let pausedAt: Double?; let events: [Command]? }
        struct Member: Decodable { let login: String }
        let id: String; let serverTime: Double; let endedAt: Double?; let signalSeq: Int?; let epoch: Int?
        let turnaround: Turnaround?; let regroup: Regroup?; let sos: [SOS]?; let hike: Hike; let members: [Member]?
    }
    private var lastPoll = Date.distantPast, polling = false
    /// Called on location updates and by the 15 s timer; asks the server at most every 15 s. With no recording, only
    /// while the app is open.
    func poll(store: Store) {
        guard let recorder, recorder.active != nil || UIApplication.shared.applicationState == .active,
              let (group, path, origin) = usable(store), !polling, Date().timeIntervalSince(lastPoll) >= 14.5 else { return }
        lastPoll = Date(); polling = true
        Task {
            defer { polling = false }
            let asked = Date()
            guard let answer = await store.groupJSON(path, origin: origin, account: group.account), joined?.id == group.id, usable(store) != nil else { return }
            if [403, 404, 410].contains(answer.status) { left(group.id, notice: answer.status == 410 ? "The group hike has ended" : "You are no longer in the group"); return }
            guard answer.status == 200, let snap = try? JSONDecoder().decode(Snapshot.self, from: answer.data), snap.id == group.id else { return }
            // The server answered as this account: it is reachable again (positions resume), and the membership holds.
            if store.serverUnreachable { store.setServerUnreachable(false) }
            membershipVerified = true
            adopt(snap, store: store, asked: asked)
        }
    }
    private func adopt(_ snap: Snapshot, store: Store, asked: Date) {
        // The server's clock against this phone's: every server time is moved onto this phone's clock.
        let offset = snap.serverTime / 1000 - Date().timeIntervalSince1970
        clockOffset = offset
        let local = { (ms: Double) in Date(timeIntervalSince1970: ms / 1000 - offset) }
        if snap.endedAt != nil || snap.hike.state == "ended" { left(snap.id, notice: "The group hike has ended"); return }
        if var group = joined, let count = snap.members?.count, group.members != count { group.members = max(1, min(count, 30)); setJoined(group) }
        if let recorder { adoptCommands(snap, recorder: recorder, local: local) }
        setTurnaround(server: snap.turnaround?.at, local: snap.turnaround.map { local($0.at) }, byName: snap.turnaround?.byName)
        let signalSeq = snap.signalSeq ?? 0, epoch = snap.epoch
        if let epoch { latestEpoch = max(latestEpoch ?? epoch, epoch) }
        // SOS, by incident id. One a relayed clear already ended stays ended; one this snapshot still lists stays up.
        let me = store.account?.lowercased()
        var listed: [String: SOSAlert] = [:]
        var mine: Snapshot.SOS?
        for s in snap.sos ?? [] where !(s.id.map(endedIncidents.contains) ?? false) {
            if s.login.lowercased() == me { mine = s; myLogin = s.login; continue }
            var alert = SOSAlert(login: s.login, name: Self.clean(s.name) ?? s.login, at: s.at, seq: s.seq, id: s.id,
                                 fixAge: s.fixAt.map { max(0, (s.at - $0) / 1000) },
                                 seenByMe: (s.ackedBy ?? []).contains { $0.login.lowercased() == me }, signalSeq: s.seq, epoch: epoch)
            if let current = activeSOS[s.login] {
                // An ack this phone sent that this (older) snapshot does not show yet is kept.
                if current.id == alert.id, current.seenByMe { alert.seenByMe = true }
                // A newer incident from the same sender (relayed after this snapshot was taken) is never replaced.
                if current.id != alert.id, Self.newer(current, than: alert) { listed[s.login] = current; continue }
            }
            listed[s.login] = alert
            if firstSight("sos|\(s.id ?? "\(s.login.lowercased())|\(Int(s.at))")") { alertSOS(alert) }
        }
        var next = listed
        for (login, alert) in activeSOS where listed[login] == nil {
            // Not listed: gone, unless this snapshot predates the signal that raised it (lower signalSeq and no later
            // server time; after a restart the time is later, so it goes). A tie keeps the banner.
            if Self.older(epoch, signalSeq, serverTime: snap.serverTime, than: alert.epoch, alert.signalSeq ?? alert.seq ?? 0, at: alert.at) { next[login] = alert } else { clearedSOS(login) }
        }
        activeSOS = next
        if asked > sosChangedAt {
            if let mine, mySOS != nil, mine.id != mySOSID, let serverAt = mySOSServerAt, serverAt > mine.at {
                // A newer SOS of this person's own (from a relayed signal) than the snapshot lists: keep it.
            } else if let mine {
                setMine(mine.id, seq: mine.seq, at: local(mine.at), seen: (mine.ackedBy ?? []).map { Self.clean($0.name) ?? $0.login })
                mySignalSeq = mine.seq; mySOSServerAt = mine.at; myEpoch = epoch
            } else if mySOS != nil, Self.older(epoch, signalSeq, serverTime: snap.serverTime, than: myEpoch, mySignalSeq ?? 0, at: mySOSServerAt ?? 0) {
                // A snapshot older than the signal that raised it: keep it showing.
            } else { setMine(nil, seq: nil, at: nil, seen: []) }
        }
        if let r = snap.regroup, !(r.id.map(endedIncidents.contains) ?? false), firstSight("regroup|\(r.id ?? "\(r.by ?? "")|\(Int(r.at))")") { alertRegroup(note: r.note, byName: r.byName) }
        recorder?.groupChanged()
    }
    private func adoptCommands(_ snap: Snapshot, recorder: Recorder, local: (Double) -> Date) {
        let events = (snap.hike.events ?? []).sorted { $0.seq < $1.seq }.filter { ["start", "pause", "resume"].contains($0.type) }
        // A recording that just started follows the group from its own start: finished pauses that overlap it go into
        // the track (it may have started offline, mid-pause), and a pause still open pauses it.
        if let sync = syncRecording, let hike = recorder.active, hike.id == sync {
            syncRecording = nil
            let began = hike.startedAt.flatMap { ISO8601DateFormatter().date(from: $0) } ?? Date()
            for (i, c) in events.enumerated() where c.type == "pause" && i + 1 < events.count && events[i + 1].type == "resume" {
                let to = local(events[i + 1].at)
                if to > began { _ = recorder.groupInterval(from: local(c.at), to: to) }
            }
            if snap.hike.state == "paused", let pausedAt = snap.hike.pausedAt {
                let name = Self.displayName(events.last(where: { $0.type == "pause" })?.byName)
                if let refusal = recorder.groupPause(at: local(pausedAt), by: name) { show(refusal, seconds: 8) } else { show("Paused by \(name)") }
            }
            if snap.hike.seq > 0 { markApplied(snap.id, snap.hike.seq) }
            return
        }
        // The first command seen for this group is its current state; after that, every newer one in order.
        let applied = appliedSeq(snap.id)
        let due = applied == nil ? events.filter { $0.seq == snap.hike.seq } : events.filter { $0.seq > applied! }
        var i = 0
        while i < due.count {
            let c = due[i]
            // A pause and its resume both arrived late: the finished interval goes straight into the track. GPS keeps
            // running, and no second pause is inferred for the moment GPS would otherwise have stopped.
            if c.type == "pause", i + 1 < due.count, due[i + 1].type == "resume", recorder.active != nil {
                applyInterval(group: snap.id, seq: due[i + 1].seq, from: local(c.at), to: local(due[i + 1].at), byName: due[i + 1].byName, recorder: recorder)
                i += 2; continue
            }
            apply(group: snap.id, seq: c.seq, command: c.type, at: local(c.at), byName: c.byName, recorder: recorder)
            i += 1
        }
    }

    // ---- Signals: SOS and regroup, from a poll or relayed by the planner ({type:'groupSignal'}) ----
    struct SOSAlert: Equatable {
        var login: String
        var name: String
        /// Server epoch ms.
        var at: Double
        var seq: Int?
        /// The incident id (unique across server restarts): acks and clears name it.
        var id: String?
        /// How old the sender's fix was when the SOS went, in seconds (nil when the sender did not say).
        var fixAge: Double?
        /// This person has acknowledged it ("Seen").
        var seenByMe = false
        /// The signal seq and server epoch it was raised with, to tell an older snapshot from a clear.
        var signalSeq: Int?
        var epoch: Int?
        var text: String {
            guard let fixAge else { return "SOS · \(name) (location age unknown)" }
            return fixAge >= 60 ? "SOS · \(name) (position \(Int(fixAge / 60)) min old)" : "SOS · \(name)"
        }
    }
    /// Which of two incidents from the same sender is newer: the later server time, then the incident id.
    static func newer(_ a: SOSAlert, than b: SOSAlert) -> Bool { a.at != b.at ? a.at > b.at : (a.id ?? "") > (b.id ?? "") }
    /// Active SOS from other members, by login: the newest is on the Live Activity; each has its banner.
    @Published private(set) var activeSOS: [String: SOSAlert] = [:] { didSet { if activeSOS != oldValue { recorder?.groupChanged() } } }
    /// SOS and regroup incidents a relayed clear has ended: an older snapshot cannot bring them back.
    private var endedIncidents = Set<String>()
    /// This person's own SOS (when it went, on this phone's clock), until it is cleared.
    @Published private(set) var mySOS: Date?
    private var mySOSID: String?, mySOSSeq: Int?, mySignalSeq: Int?, mySOSServerAt: Double?, myEpoch: Int?
    /// The newest server epoch seen (raised at every server start): signals from an older epoch are dropped.
    private var latestEpoch: Int?
    /// Whether a snapshot at (epoch, signalSeq) predates a signal at (epoch, seq): compared by epoch, then signalSeq.
    /// Without epochs (an older server): a lower seq and no later server time. A same-millisecond tie counts as older, so the banner stays.
    static func older(_ epoch: Int?, _ seq: Int, serverTime: Double, than otherEpoch: Int?, _ otherSeq: Int, at: Double) -> Bool {
        if let epoch, let otherEpoch { return epoch != otherEpoch ? epoch < otherEpoch : seq < otherSeq }
        return seq < otherSeq && serverTime <= at
    }
    /// Who has acknowledged this person's own SOS ("Seen by Jesse"), in order.
    @Published private(set) var seenBy: [String] = [] { didSet { if seenBy != oldValue { recorder?.groupChanged() } } }
    private var myLogin: String?
    /// When this phone last sent or cleared its own SOS: a poll asked before then does not undo it on screen.
    private var sosChangedAt = Date.distantPast
    private func setMine(_ id: String?, seq: Int?, at: Date?, seen: [String]) {
        if id != mySOSID { seenBy = [] }
        mySOSID = id; mySOSSeq = seq; mySOS = at
        if at == nil { seenBy = [] } else if !seen.isEmpty || id == nil { seenBy = seen }
        recorder?.groupChanged()
    }
    /// "SOS · Jesse" (+ how many more), or "SOS sent" for your own; nil when there is none.
    var liveAlert: String? {
        if let newest = activeSOS.values.max(by: { $0.at < $1.at }) { return newest.text + (activeSOS.count > 1 ? " +\(activeSOS.count - 1)" : "") }
        guard mySOS != nil else { return nil }
        return seenBy.isEmpty ? "SOS sent" : "SOS sent · seen by \(Self.names(seenBy))"
    }
    /// "Jesse", "Jesse and Sam", "Jesse, Sam +2".
    static func names(_ list: [String]) -> String {
        switch list.count {
        case 0: return ""
        case 1: return list[0]
        case 2: return "\(list[0]) and \(list[1])"
        default: return "\(list[0]), \(list[1]) +\(list.count - 2)"
        }
    }

    /// The planner's live stream saw a signal: {type:'groupSignal', groupId, signal:'sos'|'sos-clear'|'sos-ack'|
    /// 'regroup'|'regroup-clear', id (incident), seq, at (server epoch ms), login, name, fixAt, cleared, sos, ackedBy,
    /// ackedByName, by, byName, note}. Shown once, matched to what a poll shows by incident id.
    func signal(_ message: [String: Any], store: Store) {
        guard let groupId = message["groupId"] as? String, isCurrent(groupId, store: store), let kind = message["signal"] as? String else { return }
        let at = (message["at"] as? NSNumber)?.doubleValue ?? 0
        let seq = (message["seq"] as? NSNumber)?.intValue ?? 0
        let epoch = (message["epoch"] as? NSNumber)?.intValue
        // From before the newest server start seen: out of date.
        if let epoch, let latest = latestEpoch, epoch < latest { return }
        if let epoch { latestEpoch = max(latestEpoch ?? epoch, epoch) }
        let incident = (message["id"] as? String).flatMap { $0.range(of: "^[0-9a-f]{32}$", options: .regularExpression) != nil ? $0 : nil }
        let login = (message["login"] as? String).flatMap { (1...320).contains($0.count) ? $0 : nil }
        let mine = login != nil && login?.lowercased() == store.account?.lowercased()
        switch kind {
        case "sos":
            guard let login, !(incident.map(endedIncidents.contains) ?? false) else { return }
            if mine {
                setMine(incident, seq: seq > 0 ? seq : nil, at: mySOS ?? Date(), seen: incident == mySOSID ? seenBy : [])
                mySignalSeq = seq; mySOSServerAt = at; myEpoch = epoch; myLogin = login; return
            }
            let fixAt = (message["fixAt"] as? NSNumber)?.doubleValue
            let alert = SOSAlert(login: login, name: Self.clean(message["name"] as? String) ?? login, at: at, seq: seq > 0 ? seq : nil, id: incident,
                                 fixAge: fixAt.flatMap { at > 0 ? max(0, (at - $0) / 1000) : nil }, signalSeq: seq > 0 ? seq : nil, epoch: epoch)
            if let current = activeSOS[login], current.id != alert.id, Self.newer(current, than: alert) { return }
            activeSOS[login] = alert
            if firstSight("sos|\(incident ?? "\(login.lowercased())|\(Int(at))")") { alertSOS(alert) }
        case "sos-clear":
            guard let login else { return }
            if let incident { endedIncidents.insert(incident) }
            // Only the SOS it names: a clear of an earlier SOS leaves a newer one up.
            if mine { if incident == nil || incident == mySOSID { setMine(nil, seq: nil, at: nil, seen: []) }; return }
            if let active = activeSOS[login], incident == nil || active.id == nil || active.id == incident { clearedSOS(login); activeSOS[login] = nil }
        case "sos-ack":
            // {login: whose SOS, id, sos: its seq, ackedBy, ackedByName}
            guard let login, let by = message["ackedBy"] as? String else { return }
            if mine, mySOS != nil, incident == nil || mySOSID == nil || incident == mySOSID {
                let name = Self.clean(message["ackedByName"] as? String) ?? by
                if !seenBy.contains(name) { seenBy.append(name); UIImpactFeedbackGenerator(style: .medium).impactOccurred() }
            } else if by.lowercased() == store.account?.lowercased(), var alert = activeSOS[login], incident == nil || alert.id == incident {
                alert.seenByMe = true; activeSOS[login] = alert
            }
        case "regroup":
            guard !(incident.map(endedIncidents.contains) ?? false) else { return }
            let by = (message["by"] as? String) ?? ""
            if firstSight("regroup|\(incident ?? "\(by)|\(Int(at))")") { alertRegroup(note: message["note"] as? String, byName: message["byName"] as? String) }
        case "regroup-clear":
            if let incident { endedIncidents.insert(incident) }
        default: break
        }
    }

    private func alertSOS(_ alert: SOSAlert) {
        // A strong haptic while the app is open; locked, the time-sensitive notification sounds and vibrates.
        UINotificationFeedbackGenerator().notificationOccurred(.error)
        UIImpactFeedbackGenerator(style: .heavy).impactOccurred()
        UIAccessibility.post(notification: .announcement, argument: "SOS from \(alert.name)")
        let age = alert.fixAge.map { $0 >= 60 ? " Their position was \(Int($0 / 60)) min old when they sent it." : "" } ?? " The location's age is unknown."
        notify(id: "group-sos-\(alert.login.lowercased())", title: alert.text, body: "\(alert.name) needs help.\(age) Open Route Crafter to see where they are.", urgent: true)
    }
    private func clearedSOS(_ login: String) {
        UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: ["group-sos-\(login.lowercased())"])
    }
    private func alertRegroup(note: String?, byName: String?) {
        let text = "Regroup · \(Self.clean(note) ?? "Meet at the regroup point")"
        UINotificationFeedbackGenerator().notificationOccurred(.warning)
        if UIApplication.shared.applicationState == .active { show(text, seconds: 8) }
        else { notify(id: "group-regroup", title: text, body: Self.clean(byName).map { "From \($0). Open Route Crafter to see the meeting point." } ?? "Open Route Crafter to see the meeting point.", urgent: false) }
    }
    private func notify(id: String, title: String, body: String, urgent: Bool) {
        let content = UNMutableNotificationContent()
        content.title = title; content.body = body; content.sound = .default
        // Time-sensitive breaks through Focus (no critical-alert entitlement: Silent mode still silences it).
        content.interruptionLevel = urgent ? .timeSensitive : .active
        if urgent { content.relevanceScore = 1 }
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: id, content: content, trigger: nil))
    }
    /// Plain text, one line, at most 80 characters (the server's own limit for a note).
    private static func clean(_ text: String?) -> String? {
        guard let text else { return nil }
        let line = text.components(separatedBy: .newlines).joined(separator: " ").trimmingCharacters(in: .whitespaces)
        return line.isEmpty ? nil : String(line.prefix(80))
    }

    /// Signals already shown (by incident id), kept across restarts so a relaunch does not alert again. Cleared with a
    /// new group. A re-raised SOS is a new incident, so it alerts again.
    private static let seenKey = "groupSignalsSeen"
    private lazy var seen: [String] = UserDefaults.standard.stringArray(forKey: Self.seenKey) ?? []
    private func firstSight(_ key: String) -> Bool {
        guard !seen.contains(key) else { return false }
        seen = Array((seen + [key]).suffix(100))
        UserDefaults.standard.set(seen, forKey: Self.seenKey)
        return true
    }
    private func resetSignals() {
        seen = []; UserDefaults.standard.removeObject(forKey: Self.seenKey)
        for login in activeSOS.keys { clearedSOS(login) }
        activeSOS = [:]; endedIncidents = []; myLogin = nil; syncRecording = nil; mySignalSeq = nil; mySOSServerAt = nil; myEpoch = nil; latestEpoch = nil
        setMine(nil, seq: nil, at: nil, seen: [])
        sosStatus = nil; sosNote = nil
        setTurnaround(server: nil, local: nil, byName: nil)
        recorder?.groupChanged()
    }

    // ---- Turnaround: on the Live Activity, and notifications 15 min before and at the time ----
    /// The group's turnaround time, on this phone's clock.
    private(set) var turnaround: Date?
    /// The server's own deadline (epoch ms) the reminders were scheduled for: they change only when it does.
    private var turnaroundKey: Double?
    private func setTurnaround(server: Double?, local: Date?, byName: String?) {
        // Moved onto this phone's clock once per server value: a jittery clock offset must not redraw the card each poll.
        guard server != turnaroundKey else { return }
        turnaroundKey = server; turnaround = local
        let ids = ["group-turnaround-soon", "group-turnaround-now"], center = UNUserNotificationCenter.current()
        center.removePendingNotificationRequests(withIdentifiers: ids)
        guard let at = local else { return }
        let clock = at.formatted(date: .omitted, time: .shortened), by = Self.clean(byName).map { " (set by \($0))" } ?? ""
        for (id, fire, title, body) in [(ids[0], at.addingTimeInterval(-15 * 60), "Turnaround in 15 min", "Head back at \(clock)\(by)."),
                                        (ids[1], at, "Turnaround time", "It's \(clock): time to head back\(by).")] {
            let wait = fire.timeIntervalSinceNow
            guard wait > 1 else { continue }  // already past: no late alert
            let content = UNMutableNotificationContent()
            content.title = title; content.body = body; content.sound = .default; content.interruptionLevel = .timeSensitive
            center.add(UNNotificationRequest(identifier: id, content: content, trigger: UNTimeIntervalNotificationTrigger(timeInterval: wait, repeats: false)))
        }
    }

    // ---- SOS from this phone: kept (with its commandId) across relaunches and retried until the server answers. One
    // pending SOS per group, server and account: an old account's unsent SOS never blocks the current one, and is only
    // ever sent as that account to that server.
    struct PendingSOS: Codable, Equatable {
        var group: String, origin: String, account: String?, commandId: String
        var lat: Double, lng: Double, accuracy: Double
        /// The fix's time (epoch ms, server clock); nil once too old for the server: the group sees a last-known position.
        var fixAt: Double?
        /// A request has gone out, so it may have arrived.
        var dispatched = false
        var command: [String: Any] {
            var c: [String: Any] = ["type": "sos", "commandId": commandId, "lat": lat, "lng": lng, "accuracy": accuracy]
            if let fixAt { c["fixAt"] = fixAt }
            return c
        }
        func same(_ other: PendingSOS) -> Bool { group == other.group && origin == other.origin && account == other.account }
    }
    private static let pendingSOSKey = "liveGroupPendingSOSList"
    @Published private(set) var pendingSOSList: [PendingSOS] = UserDefaults.standard.data(forKey: pendingSOSKey).flatMap { try? JSONDecoder().decode([PendingSOS].self, from: $0) } ?? []
    /// The pending SOS for this phone's current group, server and account (what the Record screen shows).
    var pendingSOS: PendingSOS? {
        guard let store, let (group, _, origin) = usable(store) else { return nil }
        return pendingSOSList.first { $0.group == group.id && $0.origin == origin && $0.account == store.account }
    }
    private func savePending(_ list: [PendingSOS]) {
        pendingSOSList = list
        UserDefaults.standard.set(try? JSONEncoder().encode(list), forKey: Self.pendingSOSKey)
        updateTimer()
    }
    private func setPending(_ value: PendingSOS) { savePending(pendingSOSList.filter { !$0.same(value) } + [value]) }
    private func dropPending(_ value: PendingSOS) { savePending(pendingSOSList.filter { $0.commandId != value.commandId }) }
    @Published private(set) var sending = false
    /// The SOS's delivery state while it is not confirmed ("Delivery unconfirmed · retrying"), or why it failed.
    @Published private(set) var sosStatus: String?
    /// "Sent with your last known position (2:41 PM)" when the SOS could not use a fresh fix.
    @Published private(set) var sosNote: String?
    private var delivery: Task<Void, Never>?
    private var clearCommand: [String: Any]?
    /// How commands leave this phone: the server now; the Bluetooth and LoRa relays (slices F and G) later.
    var transport: GroupTransport = ServerTransport()

    /// The guarded SOS (a 2 s hold on the Record screen, or the planner's own SOS handed over as {type:'groupSOS'}).
    /// Returns why it could not be queued, or nil once it is queued (and saved).
    @discardableResult
    func sendSOS(store: Store, from fix: (location: CLLocation, lastKnown: Bool)?, commandId given: String? = nil) -> String? {
        guard Self.sosEnabled else { return "SOS is not available in this version" }
        guard let (group, _, origin) = usable(store) else { return "Not a current member of this group on this server and account." }
        if let current = pendingSOS { return given == current.commandId ? nil : "An SOS is already being sent." }
        guard let fix, fix.location.horizontalAccuracy >= 0 else {  // an old position beats none
            sosStatus = "SOS NOT sent: no position yet. Call emergency services if you need help."
            return "No position on this iPhone yet."
        }
        let location = fix.location, age = -location.timestamp.timeIntervalSinceNow
        // The fix's own time (on the server's clock) when the server will take it (at most 10 min old); older, it goes as
        // a last-known position, and says so.
        let fixAt = age > -25 && age < 9 * 60 ? ((location.timestamp.timeIntervalSince1970 + clockOffset) * 1000).rounded() : nil
        let clock = location.timestamp.formatted(date: .omitted, time: .shortened)
        sosNote = location.timestamp == .distantPast ? "Sent with your last known position (its age is unknown)."
            : fixAt == nil ? "Sent with your last position (\(clock))"
            : fix.lastKnown ? "Sent with your last known position, from \(clock)." : nil
        let id = given.flatMap { $0.range(of: "^[A-Za-z0-9_-]{1,64}$", options: .regularExpression) != nil ? $0 : nil }
            ?? "sos-" + UUID().uuidString.replacingOccurrences(of: "-", with: "")
        setPending(PendingSOS(group: group.id, origin: origin, account: store.account, commandId: id,
                              lat: location.coordinate.latitude, lng: location.coordinate.longitude,
                              accuracy: min(location.horizontalAccuracy, 100_000).rounded(), fixAt: fixAt))
        sosStatus = "Sending SOS…"
        if delivery == nil { delivery = Task { await deliverSOS(store: store) } }
        return nil
    }
    /// The page's reply channel (set by the planner view): JavaScript run on the server's own page only.
    var toPlanner: ((String) -> Void)?
    /// The planner's own SOS button, handed to native so it is retried the same way: {type:'groupSOS', groupId,
    /// commandId, lat, lng, accuracy, fixAt (server clock ms, or null)}. Without a usable position, this iPhone's own
    /// (fresh, else last known and labelled). The page hears back 'group-sos-queued' {commandId, ok, error?}.
    func sosFromPlanner(_ message: [String: Any], store: Store) {
        let given = (message["commandId"] as? String).flatMap { $0.range(of: "^[A-Za-z0-9_-]{1,64}$", options: .regularExpression) != nil ? $0 : nil }
        var error: String?
        if !Self.sosEnabled { error = "SOS is not available in this version" }
        else if let groupId = message["groupId"] as? String, isCurrent(groupId, store: store) {
            var fix: (location: CLLocation, lastKnown: Bool)?
            if let lat = (message["lat"] as? NSNumber)?.doubleValue, (-90...90).contains(lat),
               let lng = (message["lng"] as? NSNumber)?.doubleValue, (-180...180).contains(lng), lat != 0 || lng != 0 {
                let accuracy = (message["accuracy"] as? NSNumber)?.doubleValue ?? -1
                // fixAt is on the server's clock (or null): moved onto this phone's.
                let at = Self.serverTime(message["fixAt"]).map { $0.addingTimeInterval(-clockOffset) }
                fix = (CLLocation(coordinate: CLLocationCoordinate2D(latitude: lat, longitude: lng), altitude: 0,
                                  horizontalAccuracy: accuracy >= 0 ? min(accuracy, 100_000) : 1000, verticalAccuracy: -1, timestamp: at ?? .distantPast),
                       at.map { $0.timeIntervalSinceNow < -30 } ?? true)
            } else { fix = recorder?.sosLocation(account: store.account) }
            error = fix == nil ? "No position on this iPhone yet." : sendSOS(store: store, from: fix, commandId: given)
        } else { error = "Not a current member of this group on this server and account." }
        var detail: [String: Any] = ["ok": error == nil]
        if let given { detail["commandId"] = given }
        if let error { detail["error"] = error }
        if let data = try? JSONSerialization.data(withJSONObject: detail), let json = String(data: data, encoding: .utf8) {
            toPlanner?("window.dispatchEvent(new CustomEvent('group-sos-queued',{detail:\(json)}))")
        }
    }
    /// Pending SOS from before a relaunch carry on (each only on its own server and account).
    private func resumePendingSOS(store: Store) {
        guard Self.sosEnabled, !pendingSOSList.isEmpty, delivery == nil else { return }
        if pendingSOS != nil { sosStatus = "Delivery unconfirmed · retrying" }
        delivery = Task { await deliverSOS(store: store) }
    }
    /// Sends the pending SOS this server and account can send, one at a time, until each is answered. The others wait
    /// (the 15 s timer starts this again).
    private func deliverSOS(store: Store) async {
        defer { delivery = nil }
        var wait = 3.0
        while var pending = pendingSOSList.first(where: { $0.origin == store.serverOrigin && $0.account == store.account }), !Task.isCancelled {
            let shown = pending.group == joined?.id
            // A long retry: a fix now too old for the server goes as a last-known position, and says so.
            if let ms = pending.fixAt, (Date().timeIntervalSince1970 + clockOffset) * 1000 - ms > 9 * 60_000 {
                pending.fixAt = nil
                if shown { sosNote = "Sent with your last position" }
            }
            pending.dispatched = true; setPending(pending)
            sending = true
            let result = await transport.send(pending.command, group: pending.group, origin: pending.origin, account: pending.account, store: store)
            sending = false
            guard !Task.isCancelled, pendingSOSList.contains(where: { $0.commandId == pending.commandId }) else { return }
            switch result {
            case .sent(let ack):
                dropPending(pending); wait = 3
                guard shown else { continue }
                sosStatus = nil; sosChangedAt = Date()
                // A duplicate receipt (a retry of one that arrived) names the incident too.
                setMine(ack.id ?? mySOSID, seq: ack.duplicate ? mySOSSeq : ack.seq, at: Date(), seen: [])
                UINotificationFeedbackGenerator().notificationOccurred(.success)
                lastPoll = .distantPast; poll(store: store)  // the group's own view of it
                continue
            case .notSent: if shown { sosStatus = "You're offline: SOS not delivered yet · retrying" }
            case .unconfirmed: if shown { sosStatus = "Delivery unconfirmed · retrying" }
            case .refused(429, _): if shown { sosStatus = "Delivery unconfirmed · retrying after the 10 s limit" }; wait = max(wait, 11)
            case .refused(let status, let message):
                dropPending(pending)
                if shown {
                    UINotificationFeedbackGenerator().notificationOccurred(.error)
                    sosStatus = [403, 404, 410].contains(status) ? "You are no longer in this group, so the server refused the SOS."
                        : "The server refused the SOS: \(message ?? "error \(status)")."
                }
                continue
            }
            try? await Task.sleep(for: .seconds(wait)); wait = min(wait * 2, 30)
        }
    }
    /// Stop retrying this group's SOS. It may already have arrived: the group's own view (the next poll) decides.
    func cancelSOS() {
        guard let pending = pendingSOS else { return }
        stopPending(pending)
        if pending.dispatched, let store { lastPoll = .distantPast; poll(store: store) }
    }
    private func stopPending(_ pending: PendingSOS) {
        delivery?.cancel(); delivery = nil; sending = false
        dropPending(pending)
        sosStatus = pending.dispatched ? "Retries stopped · delivery unconfirmed" : "SOS cancelled before it was sent."
        // Other scopes' SOS carry on.
        if let store, !pendingSOSList.isEmpty { delivery = Task { await deliverSOS(store: store) } }
    }
    /// The planner cancelled the SOS it handed over: {type:'groupSOSCancel', groupId}.
    /// {type:'groupSOSCancel', groupId, commandId}: only the pending SOS with that commandId, if it is still pending.
    func sosCancelFromPlanner(_ message: [String: Any], store: Store) {
        guard let groupId = message["groupId"] as? String, let commandId = message["commandId"] as? String,
              let pending = pendingSOSList.first(where: { $0.group == groupId && $0.commandId == commandId }) else { return }
        stopPending(pending)
        if pending.dispatched, pending.group == joined?.id { lastPoll = .distantPast; poll(store: store) }
    }
    /// Server clock minus this phone's (seconds), from the latest poll.
    private var clockOffset: TimeInterval = 0
    /// "I'm OK": clears this person's own SOS (the incident it names) for the whole group.
    func clearSOS(store: Store) async {
        guard !sending, let (group, _, origin) = usable(store), let login = myLogin ?? store.account, let id = mySOSID else {
            if mySOS != nil, mySOSID == nil { sosStatus = "Waiting for the group's copy of your SOS; try again in a few seconds." }
            return
        }
        // A retry of an unconfirmed clear keeps its commandId.
        let command = clearCommand.flatMap { $0["id"] as? String == id ? $0 : nil }
            ?? ["type": "sos-clear", "login": login, "id": id, "commandId": "sosclear-" + UUID().uuidString.replacingOccurrences(of: "-", with: "")]
        clearCommand = command
        sending = true; defer { sending = false }
        switch await transport.send(command, group: group.id, origin: origin, account: group.account, store: store) {
        case .sent:
            clearCommand = nil; endedIncidents.insert(id); sosStatus = nil; sosNote = nil; sosChangedAt = Date()
            setMine(nil, seq: nil, at: nil, seen: [])
            lastPoll = .distantPast; poll(store: store)  // a newer SOS of yours (not the one cleared) shows again
        case .notSent: sosStatus = "Offline. The SOS is still showing; try again with signal."
        case .unconfirmed: sosStatus = "Clearing not confirmed. Tap again to retry."
        case .refused(let status, let message):
            clearCommand = nil
            sosStatus = status == 429 ? "Wait a moment, then clear again." : "Could not clear the SOS: \(message ?? "error \(status)")."
        }
    }
    /// "Seen": tells this sender that this person saw this SOS ({type:'sos-ack', login, id}).
    func ackSOS(_ alert: SOSAlert, store: Store) async {
        guard !sending, let (group, _, origin) = usable(store), let id = alert.id else { return }
        sending = true; defer { sending = false }
        let command: [String: Any] = ["type": "sos-ack", "login": alert.login, "id": id, "commandId": "sosack-" + UUID().uuidString.replacingOccurrences(of: "-", with: "")]
        switch await transport.send(command, group: group.id, origin: origin, account: group.account, store: store) {
        case .sent: if var current = activeSOS[alert.login], current.id == id { current.seenByMe = true; activeSOS[alert.login] = current }
        case .notSent: show("You're offline: \(alert.name) hasn't been told you saw the SOS.", seconds: 6)
        case .unconfirmed: show("Not confirmed: tap Seen again.", seconds: 6)
        case .refused(_, let message): show(message ?? "Could not acknowledge the SOS.", seconds: 6)
        }
    }

    // ---- Leaving: kept until the server confirms, so an offline leave is not undone by the planner ----
    struct PendingLeave: Codable, Equatable { var id: String; var origin: String; var account: String? }
    private static let pendingLeaveKey = "liveGroupPendingLeave"
    private(set) var pendingLeave: PendingLeave? = UserDefaults.standard.data(forKey: pendingLeaveKey).flatMap { try? JSONDecoder().decode(PendingLeave.self, from: $0) }
    private func setPendingLeave(_ value: PendingLeave?) {
        pendingLeave = value
        UserDefaults.standard.set(value.flatMap { try? JSONEncoder().encode($0) }, forKey: Self.pendingLeaveKey)
        updateTimer()
    }
    private var leaving = false
    /// Finish → leave: forget the group here at once (nothing more is posted), then POST /leave until the server confirms
    /// (a leaving lead hands the lead on).
    func leave(store: Store) async {
        guard let (group, _, origin) = usable(store) else { if joined != nil { setJoined(nil) }; return }
        setPendingLeave(PendingLeave(id: group.id, origin: origin, account: store.account))
        setJoined(nil)
        await retryLeave(store: store, announce: true)
    }
    private func retryLeave(store: Store, announce: Bool) async {
        guard let pending = pendingLeave, !leaving else { return }
        guard pending.origin == store.serverOrigin, pending.account == store.account else { return }  // only on that server, as that login
        leaving = true; defer { leaving = false }
        let answer = await store.groupJSON("live-groups/\(pending.id)/leave", body: [:], origin: pending.origin, account: pending.account)
        guard pendingLeave == pending else { return }
        if let status = answer?.status, (200..<300).contains(status) || [403, 404, 410].contains(status) {
            setPendingLeave(nil)
            if announce { show("You left the group") }
        } else if announce {
            show("Leaving the group when connected", seconds: 8)
        }
    }
    /// This phone is out of the group (removed, or the group ended): stop posting, polling and alerting for it. A pause
    /// the group started cannot be ended by the group any more, so recording resumes.
    private func left(_ id: String, notice: String?, seconds: Double = 5) {
        guard joined?.id == id else { return }
        setJoined(nil)
        recorder?.groupLeft(finishing: false)
        if let notice { show(notice, seconds: seconds) }
    }

    func show(_ text: String, seconds: Double = 4) {
        withAnimation(.snappy) { notice = text }
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        UIAccessibility.post(notification: .announcement, argument: text)
        hide?.cancel()
        hide = Task { try? await Task.sleep(for: .seconds(seconds)); if !Task.isCancelled { withAnimation(.snappy) { notice = nil } } }
    }

    /// A time from the server or the planner: epoch milliseconds (the server's own form) or an ISO 8601 string.
    private static func serverTime(_ value: Any?) -> Date? {
        if let ms = value as? NSNumber, ms.doubleValue.isFinite, ms.doubleValue > 0 { return Date(timeIntervalSince1970: ms.doubleValue / 1000) }
        guard let text = value as? String else { return nil }
        let fractional = ISO8601DateFormatter(); fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return fractional.date(from: text) ?? ISO8601DateFormatter().date(from: text)
    }
}

/// How a group command leaves this phone. The server is the first; slices F (Bluetooth relay between iPhones) and G
/// (Meshtastic LoRa) add relays that queue a command and pass it on until a phone with signal reaches the server.
@MainActor protocol GroupTransport {
    /// `origin`: the server the membership (and so this command) belongs to.
    func send(_ command: [String: Any], group: String, origin: String, account: String?, store: Store) async -> GroupSendResult
}
/// The server's acknowledgement of a command: its seq, incident id, and whether it was a repeat or a no-op.
struct GroupAck { var seq: Int?; var id: String?; var duplicate: Bool }
enum GroupSendResult {
    /// The server acknowledged it (a JSON answer naming this command's type).
    case sent(GroupAck)
    /// Certainly not delivered (no connection).
    case notSent
    /// May or may not have arrived: retry with the same commandId (the server answers a repeat as a duplicate).
    case unconfirmed
    case refused(status: Int, message: String?)
}
/// POST /api/live-groups/:id/command.
struct ServerTransport: GroupTransport {
    func send(_ command: [String: Any], group: String, origin: String, account: String?, store: Store) async -> GroupSendResult {
        switch await store.groupCall("live-groups/\(group)/command", body: command, origin: origin, account: account) {
        case .notSent: return .notSent
        case .unconfirmed: return .unconfirmed
        case .reply(let status, let data):
            let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
            if (200..<300).contains(status) {
                // Only the command's own acknowledgement counts as sent.
                guard let json, json["type"] as? String == command["type"] as? String, let duplicate = json["duplicate"] as? Bool else { return .unconfirmed }
                return .sent(GroupAck(seq: (json["seq"] as? NSNumber)?.intValue, id: json["id"] as? String, duplicate: duplicate))
            }
            if status >= 500 { return .unconfirmed }
            return .refused(status: status, message: (json?["error"] as? String).map { String($0.prefix(200)) })
        }
    }
}

/// The Record screen's SOS: press and hold for 2 s while a ring fills; a tap alone never sends. While it is being
/// delivered, its state and a way to stop; once sent, the time it went and "I'm OK" to clear it.
struct GroupSOSControl: View {
    @ObservedObject var group: GroupHike
    /// A hike is recording: alerts also reach the phone while it is locked.
    let recording: Bool
    let send: () -> Void
    let clear: () -> Void
    @State private var progress = 0.0
    @State private var fired = false
    @State private var hint = false
    @State private var confirmVoiceOver = false
    var body: some View {
        VStack(spacing: 6) {
            if let sent = group.mySOS {
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Label("SOS sent \(sent.formatted(date: .omitted, time: .shortened))", systemImage: "sos.circle.fill").font(.subheadline.weight(.bold)).foregroundStyle(.red)
                        Text(group.seenBy.isEmpty ? "Not seen by anyone yet" : "Seen by \(GroupHike.names(group.seenBy))").font(.caption).foregroundStyle(.secondary)
                    }
                    Spacer()
                    Button("I'm OK, clear SOS") { clear() }.buttonStyle(.bordered).disabled(group.sending)
                }
            } else if group.pendingSOS != nil {
                HStack {
                    ProgressView()
                    Text(group.sosStatus ?? "Sending SOS…").font(.subheadline.weight(.semibold)).foregroundStyle(.red)
                    Spacer()
                    Button("Stop") { group.cancelSOS() }.buttonStyle(.bordered)
                }
            } else {
                HStack(spacing: 12) {
                    ZStack {
                        Circle().fill(Color.red.opacity(0.15))
                        Circle().trim(from: 0, to: progress).stroke(Color.red, style: StrokeStyle(lineWidth: 5, lineCap: .round)).rotationEffect(.degrees(-90))
                        Text("SOS").font(.headline.weight(.heavy)).foregroundStyle(.red)
                    }
                    .frame(width: 58, height: 58).contentShape(Circle())
                    .onLongPressGesture(minimumDuration: 2, maximumDistance: 30) {
                        fired = true; progress = 0; hint = false
                        UINotificationFeedbackGenerator().notificationOccurred(.warning); send()
                    } onPressingChanged: { pressing in
                        if pressing {
                            fired = false; UIImpactFeedbackGenerator(style: .rigid).impactOccurred()
                            withAnimation(.linear(duration: 2)) { progress = 1 }
                        } else {
                            withAnimation(.easeOut(duration: 0.2)) { progress = 0 }
                            if !fired { hint = true }
                        }
                    }
                    .accessibilityElement().accessibilityLabel("SOS").accessibilityAddTraits(.isButton)
                    .accessibilityHint("Sends an SOS with your position to everyone in the group.")
                    .accessibilityAction { confirmVoiceOver = true }
                    VStack(alignment: .leading, spacing: 2) {
                        Text(hint ? "Keep holding for 2 seconds to send an SOS to the group." : "Hold for 2 s to send an SOS with your position to the group.")
                            .font(.caption).foregroundStyle(hint ? .red : .secondary)
                        if !recording { Text("Group alerts arrive only while the app is open").font(.caption2).foregroundStyle(.secondary) }
                    }.frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            if let note = group.sosNote, group.mySOS != nil || group.pendingSOS != nil { Text(note).font(.caption).foregroundStyle(.secondary).frame(maxWidth: .infinity, alignment: .leading) }
            if let status = group.sosStatus, group.pendingSOS == nil { Text(status).font(.caption.weight(.semibold)).foregroundStyle(.red).frame(maxWidth: .infinity, alignment: .leading) }
        }
        .alert("Send an SOS to the group?", isPresented: $confirmVoiceOver) {
            Button("Send SOS", role: .destructive) { send() }
            Button("Cancel", role: .cancel) {}
        } message: { Text("Everyone in the group gets an alert with your position.") }
    }
}

/// "Paused by Jesse" over every screen, and the question a group start asks (it never starts recording by itself).
struct GroupHikeOverlay: ViewModifier {
    @ObservedObject var group: GroupHike
    let recording: Bool
    let start: () -> Void
    /// Opens the planner's group pane (where everyone is).
    let openGroup: () -> Void
    func body(content: Content) -> some View {
        content
            .overlay(alignment: .top) {
                VStack(spacing: 6) {
                    // Each active SOS stays on screen until it is cleared: a tap shows where; "Seen" tells that sender.
                    ForEach(group.activeSOS.values.sorted { $0.at > $1.at }, id: \.login) { alert in
                        HStack(spacing: 8) {
                            Button(action: openGroup) {
                                Label("\(alert.text) · tap to see where", systemImage: "sos.circle.fill").font(.subheadline.weight(.bold)).foregroundStyle(.white)
                                    .lineLimit(2).padding(.horizontal, 16).padding(.vertical, 10).background(Color.red, in: Capsule())
                            }.buttonStyle(.plain)
                            if !alert.seenByMe, alert.id != nil, let store = group.store {
                                Button("Seen") { Task { await group.ackSOS(alert, store: store) } }.buttonStyle(.borderedProminent).tint(.red).disabled(group.sending)
                                    .accessibilityLabel("Seen, \(alert.name)").accessibilityHint("Tells \(alert.name) you have seen their SOS.")
                            }
                        }.padding(.horizontal, 16).transition(.move(edge: .top).combined(with: .opacity))
                    }
                    if let notice = group.notice { GroupNoticeBanner(text: notice) }
                }.padding(.top, group.activeSOS.isEmpty ? 0 : 8)
            }
            .alert("\(group.startRequest ?? "The group") started the group hike. Start recording?",
                   isPresented: Binding(get: { group.startRequest != nil && !recording }, set: { if !$0 { group.startRequest = nil } })) {
                Button("Start recording") { group.startRequest = nil; start() }
                Button("Not now", role: .cancel) { group.startRequest = nil }
            }
    }
}

/// The group banner: non-blocking, never takes a tap.
struct GroupNoticeBanner: View {
    let text: String
    var body: some View {
        Label(text, systemImage: text.hasPrefix("Paused") ? "pause.circle.fill" : text.hasPrefix("Resumed") || text.hasPrefix("Started") ? "play.circle.fill" : text.hasPrefix("Regroup") ? "mappin.and.ellipse" : "person.3.fill")
            .font(.subheadline.weight(.semibold)).lineLimit(2).minimumScaleFactor(0.8)
            .padding(.horizontal, 16).padding(.vertical, 10).background(.regularMaterial, in: Capsule())
            .shadow(color: .black.opacity(0.15), radius: 10, y: 4).padding(.horizontal, 16).padding(.top, 8)
            .transition(.move(edge: .top).combined(with: .opacity)).allowsHitTesting(false)
    }
}

/// "Scan to join" for the planner's group pane: WKWebView has no BarcodeDetector, so the planner posts
/// {type:'scanQR'} and this scans natively. A QR code for this same server whose fragment is #group-join=<token> is
/// handed back as window 'group-join' {detail:{token}}; anything else is named and scanning carries on.
@MainActor final class GroupCodeScanner: NSObject, DataScannerViewControllerDelegate, UIAdaptivePresentationControllerDelegate {
    private let server: URL
    private let found: (String) -> Void
    /// The sheet has gone (Cancel, swiped down, or a code was found): the owner lets go of this scanner.
    private let closed: () -> Void
    private weak var scanner: DataScannerViewController?
    private var done = false
    init(server: URL, found: @escaping (String) -> Void, closed: @escaping () -> Void) { self.server = server; self.found = found; self.closed = closed }

    /// The controller to present, or a reason it cannot scan.
    func controller() -> Result<UIViewController, AppError> {
        guard DataScannerViewController.isSupported else { return .failure(.message("This device can't scan codes.")) }
        guard DataScannerViewController.isAvailable else { return .failure(.message("Allow camera access in Settings to scan")) }
        let scanner = DataScannerViewController(recognizedDataTypes: [.barcode(symbologies: [.qr])], qualityLevel: .balanced, recognizesMultipleItems: false, isHighFrameRateTrackingEnabled: false, isHighlightingEnabled: true)
        scanner.delegate = self
        scanner.navigationItem.title = "Scan a group code"
        scanner.navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .cancel, primaryAction: UIAction { [weak self, weak scanner] _ in
            scanner?.stopScanning(); scanner?.dismiss(animated: true) { self?.closed() }
        })
        self.scanner = scanner
        let sheet = UINavigationController(rootViewController: scanner)
        sheet.presentationController?.delegate = self
        return .success(sheet)
    }
    func start() { try? scanner?.startScanning() }
    nonisolated func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
        MainActor.assumeIsolated { scanner?.stopScanning(); closed() }
    }

    nonisolated func dataScanner(_ dataScanner: DataScannerViewController, didAdd addedItems: [RecognizedItem], allItems: [RecognizedItem]) {
        MainActor.assumeIsolated {
            for item in addedItems { if case .barcode(let code) = item, let text = code.payloadStringValue { check(text) } }
        }
    }
    nonisolated func dataScanner(_ dataScanner: DataScannerViewController, becameUnavailableWithError error: DataScannerViewController.ScanningUnavailable) {
        MainActor.assumeIsolated { scanner?.navigationItem.prompt = "The camera stopped. Close and try again." }
    }

    private func check(_ text: String) {
        guard !done else { return }
        if let token = Self.joinToken(text, server: server) {
            done = true
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            scanner?.stopScanning()
            scanner?.dismiss(animated: true) { [found, closed] in found(token); closed() }
        } else {
            scanner?.navigationItem.prompt = "Not a group code for your server"
        }
    }
    /// Same origin (scheme, host, port) as the configured server, and a well-formed join token in the fragment.
    static func joinToken(_ text: String, server: URL) -> String? {
        guard let url = URL(string: text.trimmingCharacters(in: .whitespacesAndNewlines)),
              url.scheme?.lowercased() == server.scheme?.lowercased(), url.host?.lowercased() == server.host?.lowercased(),
              (url.port ?? (url.scheme?.lowercased() == "http" ? 80 : 443)) == (server.port ?? (server.scheme?.lowercased() == "http" ? 80 : 443)),
              let fragment = url.fragment, fragment.hasPrefix("group-join=") else { return nil }
        let token = String(fragment.dropFirst("group-join=".count))
        return token.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil ? token : nil
    }
    /// Asks for camera access the first time; afterwards DataScanner's availability tells.
    static func requestCamera(_ then: @escaping @MainActor () -> Void) {
        guard AVCaptureDevice.authorizationStatus(for: .video) == .notDetermined else { then(); return }
        AVCaptureDevice.requestAccess(for: .video) { _ in Task { @MainActor in then() } }
    }
}
