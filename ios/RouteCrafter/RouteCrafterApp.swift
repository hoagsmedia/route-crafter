import SwiftUI
import Combine
import MapKit
import WebKit
import UserNotifications
import UniformTypeIdentifiers

/// Hosts in Info.plist WKAppBoundDomains. Only these get the app bridge (native tabs, Record hand-off) and offline maps.
func isAppBound(_ server: String) -> Bool {
    let bound = (Bundle.main.object(forInfoDictionaryKey: "WKAppBoundDomains") as? [String]) ?? []
    guard let host = URL(string: server)?.host?.lowercased() else { return false }
    return bound.contains(host)
}
/// Home-screen quick actions (long-press the icon): Record a hike, Create route, Navigate.
@MainActor final class QuickActions: ObservableObject {
    static let shared = QuickActions()
    @Published var pending: String?
}
@MainActor final class AppDelegate: NSObject, UIApplicationDelegate, ObservableObject {
    @Published private(set) var libraryOpened = false
    static let testing = ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil
        || NSClassFromString("XCTestCase") != nil
    lazy var store = Store()
    lazy var recorder = Recorder()
    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        guard !Self.testing else { return true }
        NetworkWatch.start()
        Task {
            store.recorder = recorder
            await store.openInitialLibrary()
            await store.selectConnection()
            // Terrain messages can launch the companion before a SwiftUI scene exists.
            recorder.attach(store)
            WatchSync.shared.activate(); WatchSync.shared.send(store.routes, store: store)
            libraryOpened = true
            NotificationPresenter.shared.register(recorder)
            application.registerForRemoteNotifications()
        }
        return true
    }
    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        guard !Self.testing else { return }
        let token = deviceToken.map { String(format: "%02x", $0) }.joined()
        Task { await store.sendPushToken(token) }
    }
    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        NSLog("APNs registration failed (%ld)", (error as NSError).code)
    }
    func application(_ application: UIApplication, configurationForConnecting session: UISceneSession, options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        // A cold launch from a quick action arrives here; a running app gets it in the scene delegate.
        if let item = options.shortcutItem { QuickActions.shared.pending = item.type }
        let config = UISceneConfiguration(name: nil, sessionRole: session.role)
        config.delegateClass = SceneDelegate.self
        return config
    }
}
@MainActor final class SceneDelegate: NSObject, UIWindowSceneDelegate {
    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        if let item = connectionOptions.shortcutItem { QuickActions.shared.pending = item.type }
    }
    func windowScene(_ windowScene: UIWindowScene, performActionFor shortcutItem: UIApplicationShortcutItem, completionHandler: @escaping (Bool) -> Void) {
        Task { @MainActor in QuickActions.shared.pending = shortcutItem.type; completionHandler(true) }
    }
}

@main struct RouteCrafterApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    var body: some Scene { WindowGroup {
        if AppDelegate.testing { Color.clear }
        else {
            LibraryScene(appDelegate: appDelegate)
                .onOpenURL { appDelegate.store.openInvite($0) }
                .onContinueUserActivity(NSUserActivityTypeBrowsingWeb) { activity in
                    if let url = activity.webpageURL { appDelegate.store.openInvite(url) }
                }
        }
    } }
}
private struct LibraryScene: View {
    @ObservedObject var appDelegate: AppDelegate
    @StateObject private var health = HealthBridge()
    var body: some View {
        if appDelegate.libraryOpened {
            ContentView().environmentObject(appDelegate.store).environmentObject(appDelegate.recorder).environmentObject(health).tint(.appTint)
        } else { ProgressView("Opening library…") }
    }
}
struct ContentView: View {
    @EnvironmentObject var store: Store
    @EnvironmentObject var recorder: Recorder
    @EnvironmentObject var health: HealthBridge
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.scenePhase) private var scenePhase
    @ObservedObject private var paired = RecordingLink.shared
    @ObservedObject private var group = GroupHike.shared
    @State private var startFeedback = 0
    @State private var pauseFeedback = 0
    @State private var saveFeedback = 0
    @State private var confirmStart = false
    @State private var farRoute = false
    @State private var selected: RouteDocument?
    @State private var routeSelectionNotice: String?
    @State private var mapStyle = 0
    @State private var camera: MapCameraPosition = .automatic
    @State private var working = false
    @State private var showingMembers = false
    @State private var discardID: String?
    @State private var confirmFinishGroup = false
    /// Opened while the Watch records: its state reaches the phone a moment after launch. Record opens then too.
private struct LateHikeOpensRecord: ViewModifier {
    let hiking: Bool
    @Binding var tab: Int
    let activatedAt: Date
    func body(content: Content) -> some View {
        content.onChange(of: hiking) { _, now in if now, tab == 0, Date().timeIntervalSince(activatedAt) < 5 { tab = 2 } }
    }
}
/// Stop and the manual Turn around ask first: one stray tap would end the hike, or fold its route for good.
    @State private var confirmStop = false
    /// Start was tapped: three, two, one (a tap skips it), then the hike starts.
    @State private var countingDown = false
    @State private var confirmTurn = false
    /// Back from the background (or just launched): only then does a hike in progress open Record.
    @State private var fromBackground = true
    @State private var activatedAt = Date()
    /// Nothing open over the planner's map (its menu bar and panes closed): only then does the hike chip show.
    @State private var mapClear = true
    /// Which way the Record map is turned (degrees), so the direction cone points the right way on it.
    @State private var mapHeading = 0.0
    @State private var tab = ContentView.firstTab
    private static var firstTab: Int {
        #if DEBUG
        // Simulator checks: `-startTab 3` opens on another tab (the map can't load from a test server, and its loading
        // cover hides the tab bar).
        if let tab = UserDefaults.standard.string(forKey: "startTab").flatMap(Int.init) { return tab }
        #endif
        return 0
    }
    /// The planner page has drawn (or failed and shows its offline page): until then a loading screen, not black.
    @State private var plannerShown = false
    /// The loading cover's clock: when it appeared, and when the map said it was ready (the fill is worked out from these).
    @State private var coverStart = Date()
    @State private var coverReady: Date?
    @State private var plannerRevision = 0
    @State private var plannerFailed = false
    @AppStorage("nightHikeID") private var nightHikeID = ""
    @AppStorage("plannerAppearance") private var plannerAppearance = "auto"
    @Environment(\.colorScheme) private var systemScheme
    private var coverScheme: ColorScheme { plannerAppearance == "dark" ? .dark : plannerAppearance == "light" ? .light : systemScheme }
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    private var hikeID: String? { recorder.active?.id ?? paired.remote.map { "watch-\($0.started)" } }
    private var night: Bool {
        get { hikeID == nightHikeID }
        nonmutating set { nightHikeID = newValue ? hikeID ?? "" : "" }
    }
    @StateObject private var quick = QuickActions.shared
    /// Set to open a planner page (e.g. Navigate) from a quick action; the planner view applies and clears it.
    @State private var plannerPage: String?
    /// The planner asked to keep the screen on (Navigate showing your position); honoured while the Map tab is showing.
    @State private var wantsAwake = false
    /// A route hand-off from the planner is still being synced: Start waits so it cannot record against another route.
    @State private var handoff: UUID?
    /// Activities: Select mode, the checked hikes, and hikes waiting for the remove confirmation.
    @State private var showHealthAccess = false
    @State private var selecting = false
    @State private var hikeSelection = Set<String>()
    @State private var pendingRemoval: Set<String>?
    // "Remove, and don't ask again" on the confirmation; the Undo bar after a removal (cleared after a few seconds).
    @AppStorage("removeWithoutAsking") private var removeWithoutAsking = false
    // Watched so a change made in the planner's Settings (see "setting" below) is sent back to the page at once.
    @AppStorage(Wireframe.Palette.key) private var watchTheme = "auto"
    @AppStorage(WatchPreferences.saverKey) private var watchSaver = true
    struct RemovedHikes {
        let hikes: [RouteDocument]
        let synced: Set<String>, healthSaved: Set<String>
        let openAfterUpload: [String]
        let server: String, account: String?
        let token = UUID()
    }
    @State private var lastRemoval: RemovedHikes?
    /// Hikes waiting for the replace confirmation: some of them are already on the homelab and were changed there.
    @State private var pendingUpload: [RouteDocument]?
    /// A finished hike that could not upload straight away: opened on its page once a later upload succeeds.
    /// Hikes finished offline, waiting to open on their page once uploaded (kept across app restarts).
    private var openAfterUpload: [String] {
        get { store.openAfterUpload }
        nonmutating set { store.openAfterUpload = newValue }
    }
    /// Record: the hike panel folded down to one row (time, distance, pace and the buttons) so the map gets the screen.
    /// Units (Settings here or in the planner): nil until chosen, then the planner adopts it.
    @AppStorage(UnitsChoice.key) private var units: String?
    private var replaceTitle: String { let n = pendingUpload?.filter { store.status(of: $0) == .edited }.count ?? 0; return n == 1 ? "Replace the copy on your server?" : "Replace \(n) copies on your server?" }
    private func recordingsWithoutHealth(_ ids: Set<String>) -> [RouteDocument] {
        store.hikes.filter { ids.contains($0.id) && $0.source == "ios" && !store.healthSaved.contains($0.id) }
    }
    /// A past upload is insufficient when the server cannot confirm it still has the recording.
    private func onlyCopy(_ ids: Set<String>) -> Bool {
        recordingsWithoutHealth(ids).contains { hike in
            switch store.status(of: hike) { case .new, .unknown: return true; case .same, .edited: return false }
        }
    }
    private func askOrRemove(_ ids: Set<String>) {
        guard !working else { return }
        guard removeWithoutAsking, !onlyCopy(ids) else { pendingRemoval = ids; return }
        guard !recordingsWithoutHealth(ids).isEmpty else { removeNow(ids); return }
        // The phone may have gone offline since Activities opened. Recheck before skipping the prompt.
        let server = store.server, account = store.account
        working = true
        Task {
            defer { working = false }
            let confirmed = await store.loadRemoteIndex()
            guard store.server == server, store.account == account, tab == 3 else { return }
            if confirmed && removeWithoutAsking && !onlyCopy(ids) { removeNow(ids) } else { pendingRemoval = ids }
        }
    }
    private func removeNow(_ requested: Set<String>) {
        let hikes = listedHikes.filter { requested.contains($0.id) }
        guard !hikes.isEmpty else { return }
        let ids = Set(hikes.map(\.id))
        let removed = RemovedHikes(hikes: hikes, synced: store.synced.intersection(ids), healthSaved: store.healthSaved.intersection(ids),
                                   openAfterUpload: openAfterUpload, server: store.server, account: store.account)
        do { try store.remove(ids); hikeSelection.subtract(ids); openAfterUpload = openAfterUpload.filter { !ids.contains($0) } }
        catch { store.message = error.localizedDescription; return }
        withAnimation { lastRemoval = removed }
        Task { try? await Task.sleep(for: .seconds(6)); if lastRemoval?.token == removed.token { withAnimation { lastRemoval = nil } } }
    }
    private func undo(_ removed: RemovedHikes) {
        guard removed.token == lastRemoval?.token, removed.server == store.server, removed.account == store.account else { return }
        do {
            try store.restore(removed.hikes, synced: removed.synced, healthSaved: removed.healthSaved)
            // Preserve queue order: the most recently finished hike opens after a batch upload.
            let ids = Set(removed.hikes.map(\.id)), current = openAfterUpload
            openAfterUpload = removed.openAfterUpload.filter { ids.contains($0) || current.contains($0) }
                + current.filter { !removed.openAfterUpload.contains($0) }
            withAnimation { lastRemoval = nil }
        } catch { store.message = error.localizedDescription }
    }
    private var removalTitle: String { let n = pendingRemoval?.count ?? 0; return n == 1 ? "Remove this hike from your iPhone?" : "Remove \(n) hikes from your iPhone?" }
    private var removalMessage: String {
        // Phone-only: not on the homelab by its own index (even if uploaded once and deleted there since), or never
        // uploaded when the homelab cannot be asked.
        let ids = pendingRemoval ?? [], chosen = store.hikes.filter { ids.contains($0.id) }
        let local = chosen.filter(phoneOnly).count
        // Offline, an uploaded hike may have been deleted on the homelab since: say so instead of promising a copy.
        let unconfirmed = chosen.filter { store.status(of: $0) == .unknown && store.synced.contains($0.id) }.count
        if local > 0 { return "Not on your server yet. Removing deletes it." }
        if unconfirmed > 0 { return "Can't check your server. This may be the only copy." }
        return chosen.count == 1 ? "It stays on your server." : "They stay on your server."
    }
    /// Activities lists the newest hike first, by when it started (not by when it reached this phone).
    private var hikesNewestFirst: [RouteDocument] {
        let start = { (h: RouteDocument) -> Date in h.startedAt.flatMap(TrackTime.parse) ?? .distantPast }
        return store.hikes.map { ($0, start($0)) }.sorted { $0.1 > $1.1 }.map(\.0)
    }
    /// Activities lists only what still needs doing: hikes not on the server (or not known to be), and iPhone recordings
    /// not yet saved to Apple Health. A hike already on the server, even a version that differs there, is left out.
    private func needsAction(_ hike: RouteDocument) -> Bool {
        if store.canResume(hike) { return true }
        if hike.endedAt == nil || (hike.source == "ios" && !store.healthSaved.contains(hike.id)) { return true }
        return phoneOnly(hike)
    }
    private var listedHikes: [RouteDocument] { hikesNewestFirst.filter(needsAction) }
    /// Finished hikes the homelab does not have yet (when it cannot be asked: the ones never uploaded from this phone).
    private var notOnServer: [RouteDocument] {
        store.hikes.filter { hike in
            guard hike.endedAt != nil else { return false }
            // A hike uploaded once and then deleted on the homelab stays deleted: only its own row offers Upload again.
            return phoneOnly(hike) && !store.synced.contains(hike.id)
        }
    }
    private func phoneOnly(_ hike: RouteDocument) -> Bool {
        switch store.status(of: hike) { case .new: return true; case .unknown: return !store.synced.contains(hike.id); default: return false }
    }
    /// Uploads straight away when nothing on the homelab would be replaced; otherwise asks first. Hikes the homelab
    /// already has in this exact version are skipped.
    /// After Finish: add what the step counter saw during pauses, name the hike, upload it, and open it on the planner's
    /// hike page (elevation, weather, trim, fill a forgotten-resume gap). Offline it stays on the phone and opens once
    /// it is uploaded from Activities.
    /// A guarded SOS for the live group while a hike records: a 2 s hold, never a tap.
    @ViewBuilder private var groupSOS: some View {
        // Also after "Finish, stay in the group": SOS can still be sent, received and cleared while a member.
        if GroupHike.sosEnabled, group.joined != nil || group.mySOS != nil {
            GroupSOSControl(group: group, recording: recorder.active != nil, send: { group.sendSOS(store: store, from: recorder.sosLocation(account: store.account)) },
                            clear: { Task { await group.clearSOS(store: store) } })
        }
    }
    /// Finish: save the hike (a group pause still open is closed by stop), then leave the live group if asked.
    private func finishHike(leaveGroup: Bool) {
        do { try recorder.stop(store: store) } catch { store.message = error.localizedDescription; return }
        if recorder.active == nil { saveFeedback += 1 }
        if leaveGroup { Task { await group.leave(store: store) } }
    }
    /// A hike finished earlier whose upload went through even though the phone never heard back (or the app was closed):
    /// once the homelab's list shows it, its page opens as Finish meant to.
    private func openConfirmedFinish() {
        let confirmed = openAfterUpload.filter { id in store.status(of: RouteDocument(id: id, name: "", points: [])) != .new && store.remoteVersions?[id] != nil }
        guard let id = confirmed.last else { return }
        openAfterUpload = openAfterUpload.filter { !confirmed.contains($0) }; openFinished(id)
    }
    private func openFinished(_ id: String) {
        openAfterUpload = openAfterUpload.filter { $0 != id }
        guard isAppBound(store.server) else { store.inform("Hike uploaded"); return }
        tab = 0; plannerPage = "hike/" + id
    }
    /// Upload new: hikes the homelab's own list does not have (asked first when unknown, then worked out again).
    private func uploadNew() {
        guard !working else { return }
        guard store.remoteVersions != nil else {
            working = true
            Task { await store.loadRemoteIndex(); working = false
                if store.remoteVersions == nil { store.message = "Can't reach your server" } else { uploadNew() } }
            return
        }
        requestUpload(notOnServer)
    }
    private func requestUpload(_ list: [RouteDocument]) {
        guard !working else { return }
        // Never upload blind: without the homelab's list an upload could replace a copy edited there without asking.
        guard store.remoteVersions != nil else {
            working = true
            Task { await store.loadRemoteIndex(); working = false
                if store.remoteVersions == nil { store.message = "Can't reach your server" } else { requestUpload(list) } }
            return
        }
        let ready = uploadCandidates(list)
        guard !ready.isEmpty else {
            if !list.isEmpty { store.inform("Already on your server") }
            return
        }
        if ready.contains(where: { store.status(of: $0) == .edited }) { pendingUpload = ready } else { uploadMany(ready) }
    }
    private func uploadCandidates(_ requested: [RouteDocument]) -> [RouteDocument] {
        guard !requested.isEmpty else { return [] }
        let ids = Set(requested.map(\.id))
        return store.hikes.filter { ids.contains($0.id) && needsAction($0) && $0.endedAt != nil && store.status(of: $0) != .same }
    }
    /// Uploads hikes one after another; failures do not stop the rest, and the count and first error are reported.
    private func uploadMany(_ requested: [RouteDocument]) {
        guard !working else { return }
        guard store.remoteVersions != nil else { requestUpload(requested); return }
        let list = uploadCandidates(requested)
        guard !list.isEmpty else { return }
        working = true
        Task { defer { working = false }
            let (done, error) = await store.uploadAll(list)
            if done < list.count { store.message = "Uploaded \(done) of \(list.count). \(error?.localizedDescription ?? "")" }
            if selecting && error == nil { selecting = false; hikeSelection = [] }
            // The hike finished offline is on the homelab now: show its page as Finish would have.
            // Finished offline and now uploaded: open the most recent one; the others stop waiting.
            let uploaded = openAfterUpload.filter { id in store.synced.contains(id) && list.contains(where: { $0.id == id }) }
            if let id = uploaded.last { openAfterUpload = openAfterUpload.filter { !uploaded.contains($0) }; openFinished(id) }
        }
    }
    /// One hike in Activities: its map, name, and one line with distance, source and where it stands; a hike only on
    /// this iPhone has a sync button. Health and Sync are also on the row's swipe; tapping it opens the hike.
    private func hikeRow(_ hike: RouteDocument) -> some View {
        let local = phoneOnly(hike)
        let source = hike.source == "healthkit" ? "Apple Health" : hike.source == "ios" ? "iPhone" : (hike.source ?? "Hike")
        let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading)) : AnyLayout(HStackLayout(spacing: 12))
        return layout {
            HikeThumbnail(hike: hike, size: 72, corner: 12)
            VStack(alignment: .leading, spacing: 3) {
                Text(hike.name).font(.headline).foregroundStyle(.primary)
                let status = local ? (store.synced.contains(hike.id) ? "Removed from server" : "Local") : "Synced"
                Text("\(HikeUnits.distanceText(hike.distance)) · \(source) · \(status)")
                    .font(.footnote).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
            if local && !selecting {
                Button { requestUpload([hike]) } label: {
                    Image(systemName: "icloud.and.arrow.up").font(.body.weight(.medium)).frame(width: 44, height: 44)
                        .overlay(Circle().stroke(Color.appTint.opacity(0.35), lineWidth: 1)).contentShape(Rectangle())
                }
                .buttonStyle(.borderless).tint(.appTint).disabled(working).accessibilityLabel("Sync \(hike.name)")
            }
        }
        .padding(.vertical, 4)
    }
    private func saveToHealth(_ hike: RouteDocument) {
        run { try await health.save(hike, store: store) }
    }
    /// Save All to Health: one after another; the first failure stops the rest and is reported.
    private func saveAllToHealth(_ list: [RouteDocument]) {
        run { for hike in list { try await health.save(hike, store: store) } }
    }
    @ViewBuilder private var recordingControls: some View {
        let finishReason = recorder.finishUnavailableReason(account: store.account)
        if let hike = recorder.active, hike.turnQuestionPending == true, recorder.canTurnAround, let route = hike.guideId ?? hike.routeId {
            VStack {
                Text("Turning around?").font(.headline)
                HStack {
                    Button("Turn around") { recorder.answerTurn(true, hike: hike.id, route: route) }
                    Button("No") { recorder.answerTurn(false, hike: hike.id, route: route) }
                }.buttonStyle(.bordered)
            }
        }
        if recorder.signalLost {
            Label("GPS lost · Waiting for signal", systemImage: "location.slash").font(.footnote)
        }
        if !recorder.recording, let reason = recorder.locationSettingsReason {
            Text(reason).font(.caption)
            Button("Open Settings") { UIApplication.shared.open(URL(string: UIApplication.openSettingsURLString)!) }
                .buttonStyle(.borderedProminent).accessibilityHint(Text(reason))
        }
        HStack(spacing: 10) {
            if recorder.active == nil {
                RecordButton(title: handoff != nil ? "Loading the route…" : paired.remote == nil ? "Start" : "Record on iPhone too", symbol: "play.fill", tint: night ? .red : .go) { startHike() }
                    .disabled(handoff != nil || recorder.locationSettingsReason != nil)
            } else if recorder.recording {
                RecordButton(title: "Pause", symbol: "pause.fill", tint: night ? .red : .primary) { pauseHike() }
                RecordButton(title: "Stop", symbol: "stop.fill", tint: night ? .red : .go) { confirmStop = true }.disabled(finishReason != nil)
            } else {
                RecordButton(title: "Resume", symbol: "play.fill", tint: night ? .red : .primary) { resumeHike() }.disabled(recorder.locationSettingsReason != nil)
                RecordButton(title: "Save", symbol: "checkmark.circle.fill", tint: night ? .red : .go) { saveHike() }.disabled(finishReason != nil)
            }
            if recorder.active != nil || group.joined != nil {
                moreMenu(finishReason: finishReason)
            }
        }
        if recorder.active != nil, let finishReason { Text(finishReason).font(.caption).lineLimit(1).padding(.horizontal) }
    }
    private func pauseHike() {
        guard recorder.recording else { return }
        recorder.pause()
        if !recorder.recording { pauseFeedback += 1 }
    }
    private func resumeHike() { recorder.resume(store: store) }
    private func saveHike() { if group.joined != nil { confirmFinishGroup = true } else { finishHike(leaveGroup: false) } }
    /// Secondary actions for the current hike or group.
    private func moreMenu(finishReason: String?) -> some View {
        Menu {
            if recorder.active != nil {
                if recorder.recording { Button { pauseHike() } label: { Label("Pause", systemImage: "pause.fill") } }
                else { Button { resumeHike() } label: { Label("Resume", systemImage: "play.fill") }.disabled(recorder.locationSettingsReason != nil) }
                if recorder.canTurnAround { Button { confirmTurn = true } label: { Label("Turn around", systemImage: "arrow.uturn.backward") } }
                Button { saveHike() } label: { Label("Save", systemImage: "checkmark.circle.fill") }.disabled(finishReason != nil)
                Button(role: .destructive) { discardID = recorder.active?.id } label: { Label("Discard", systemImage: "trash") }
            }
            if let joined = group.joined {
                Button { tab = 0; NotificationCenter.default.post(name: PlannerView.openGroup, object: nil) } label: {
                    Label(joined.members.map { "Group · \($0)" } ?? "Group", systemImage: "person.3.fill")
                }
            }
        } label: {
            Image(systemName: "ellipsis").font(.headline).foregroundStyle(.primary)
                .frame(width: 56, height: 56).background(Color.primary.opacity(0.06), in: Circle()).overlay(Circle().stroke(Color.primary.opacity(0.12)))
        }
        .accessibilityLabel("More")
    }
    @ViewBuilder private var bulkHikeActions: some View {
        let checked = listedHikes.filter { hikeSelection.contains($0.id) }
        let ready = uploadCandidates(checked)
        let reason = checked.isEmpty ? "Select a finished hike to upload."
            : checked.allSatisfy { store.status(of: $0) == .same } ? "Already on your server."
            : "Select a finished hike that needs uploading."
        VStack {
            HStack(spacing: 12) {
                Button { requestUpload(ready) } label: { Label("Upload (\(ready.count))", systemImage: "icloud.and.arrow.up").frame(maxWidth: .infinity) }
                    .primaryAction(enabled: !ready.isEmpty && !working).accessibilityHint(Text(ready.isEmpty ? reason : ""))
                Button(role: .destructive) { askOrRemove(Set(checked.map(\.id))) } label: { Label("Remove (\(checked.count))", systemImage: "trash").frame(maxWidth: .infinity) }.buttonStyle(.bordered).disabled(checked.isEmpty || working)
            }
            if ready.isEmpty { Text(reason).font(.caption) }
        }.padding(.horizontal).padding(.vertical, 10).background(.bar)
    }
    private var canChooseRoute: Bool { recorder.active == nil && paired.remote == nil }

    private func openRoute(_ route: RouteDocument?) {
        guard canChooseRoute else { return }
        handoff = nil
        chooseRoute(route)
        camera = route == nil ? .userLocation(fallback: .automatic) : .automatic
        tab = 2
    }

    private var recordRoutePicker: some View {
        Menu {
            Picker("Route", selection: Binding(get: { selected?.id ?? "" }, set: { id in
                openRoute(store.routes.first { $0.id == id })
            })) {
                Text("Free hike").tag("")
                if nearbyRoutes.isEmpty { Text("No saved routes within a mile") }
                // Nearest first, with how far each is from here (as known), so a close hike is the first to pick.
                ForEach(nearbyRoutes, id: \.route.id) { item in
                    Text(item.away.map { "\(item.route.name) · \(HikeUnits.distanceText($0))" } ?? item.route.name).tag(item.route.id)
                }
            }
        } label: {
            HStack {
                Label(selected?.name ?? "Free hike", systemImage: "map").lineLimit(1)
                Image(systemName: "chevron.up.chevron.down").font(.footnote)
            }.font(.subheadline.weight(.semibold)).frame(minHeight: 44)
        }
        .accessibilityLabel("Route")
        .accessibilityValue(selected?.name ?? "Free hike")
    }

    /// Saved routes by distance from here (the phone's last known fix); in saved order without one.
    /// Saved routes within a mile of here (the phone's last known fix), nearest first; the chosen route always stays
    /// (Track on a route's page picks it from anywhere). Without a fix only the chosen one shows.
    private var nearbyRoutes: [(route: RouteDocument, away: Double?)] {
        let fix = recorder.currentLocation.flatMap { $0.horizontalAccuracy >= 0 && abs($0.timestamp.timeIntervalSinceNow) < 1800 ? $0 : nil }
        return store.routes.map { route in (route, fix.flatMap { RouteLine(route.points.map(\.coordinate))?.nearest($0.coordinate).distance }) }
            .filter { $0.route.id == selected?.id || ($0.away ?? .infinity) <= 1609.344 }
            .sorted { ($0.away ?? .infinity) < ($1.away ?? .infinity) }
    }
    private func chooseRoute(_ route: RouteDocument?) {
        selected = route
        routeSelectionNotice = nil
    }
    @discardableResult private func reconcileSelectedRoute(in routes: [RouteDocument]) -> Bool {
        guard recorder.active == nil, let previous = selected else { return true }
        selected = routes.first { $0.id == previous.id }
        guard selected == nil else { return true }
        routeSelectionNotice = "“\(previous.name)” is no longer in your saved routes. Choose another route or start a free hike."
        camera = .userLocation(fallback: .automatic)
        confirmStart = false
        return false
    }
    private var plannerTab: some View {
        Group {
            if store.server.isEmpty { WelcomeView(working: working, run: run) }
            else { PlannerView(server: store.server, publicSession: store.usesPublicServer ? store.publicSession : nil, onMessage: handlePlanner, page: $plannerPage, recording: recorder.active != nil, watch: paired.remote, returnLeg: .init(hike: recorder.active, watch: paired.remote), night: night, appearance: plannerAppearance, units: units, recorder: recorder).id(plannerRevision).ignoresSafeArea()
                .task(id: plannerShown && scenePhase == .active) {
                    guard plannerShown, scenePhase == .active else { return }
                    // Give the network a moment to come up on launch or after switching back from Tailscale.
                    do { try await Task.sleep(for: .seconds(1)) } catch { return }
                    await checkPlannerConnection()
                }
                .id(store.connectionID)
            }
        }
        .overlay(alignment: .top) {
            if plannerShown && store.serverUnreachable {
                PlannerConnectionBanner(reach: store.reach, path: store.usesPublicServer ? store.provider.title : "Tailscale") {
                    // Reload only a page that failed to load. A loaded planner (perhaps mid-edit) keeps
                    // its state and reconnects by itself once the server answers.
                    if plannerFailed { plannerFailed = false; plannerRevision += 1 }
                    Task { await checkPlannerConnection() }
                } settings: { tab = 4 }
                .task(id: scenePhase) {
                    while scenePhase == .active && !Task.isCancelled {
                        do { try await Task.sleep(for: .seconds(15)) } catch { return }
                        await checkPlannerConnection()
                    }
                }
            }
        }
        .onChange(of: store.connectionID) { plannerShown = false; plannerFailed = false; coverStart = Date(); coverReady = nil }
        // Only during a hike: its live time and distance, back to Record. Otherwise the planner's own tab bar has Record.
        .overlay(alignment: .bottom) {
            if isAppBound(store.server), plannerShown, mapClear, recorder.active != nil || paired.remote != nil {
                HStack(spacing: 0) {
                    Button { tab = 2 } label: {
                        if let hike = recorder.active {
                            TimelineView(.periodic(from: .now, by: 1)) { tick in
                                let elapsed = RecordStats.elapsed(hike, recording: recorder.recording, at: tick.date)
                                let watch = hike.watchMetrics(paired.remote)
                                let clock = watch.map { $0.elapsed + ($0.phase == .running ? max(0, tick.date.timeIntervalSince1970 - $0.updated) : 0) }
                                recordingChip(elapsed: clock ?? elapsed, distance: watch?.distance ?? hike.distance, paused: hike.pausedAt != nil)
                            }
                        } else if let peer = paired.remote {
                            TimelineView(.periodic(from: .now, by: 1)) { tick in
                                let extra = peer.phase == .running ? max(0, tick.date.timeIntervalSince1970 - peer.updated) : 0
                                recordingChip(elapsed: peer.elapsed + extra, distance: peer.distance, paused: peer.phase == .paused)
                            }
                        }
                    }
                    Button { tab = 3 } label: { Image(systemName: "figure.hiking").frame(width: 44, height: 44) }
                        .accessibilityLabel("Activities")
                }
                .font(.subheadline.weight(.semibold)).glassPane(in: Capsule())
                // Level with the planner's round menu button (26 pt above the safe area, 52 pt tall), centred on it.
                .padding(.bottom, 30)
            }
        }
        .ignoresSafeArea(.keyboard, edges: .bottom)
    }

    private func recordingChip(elapsed: TimeInterval, distance: Double, paused: Bool) -> some View {
        Label("\(RecordStats.clock(elapsed)) · \(HikeUnits.distanceText(distance))", systemImage: paused ? "pause.fill" : "record.circle")
            .monospacedDigit().padding(.horizontal, 10).frame(minHeight: 44)
            .accessibilityLabel("\(paused ? "Paused" : "Recording"), \(RecordStats.clock(elapsed)), \(HikeUnits.distanceText(distance))")
            .accessibilityHint("Opens Record")
    }

    private var savedRoutesTab: some View {
        NavigationStack {
            List {
                Section {
                    if store.routes.isEmpty { Text("Save a route in the planner, then tap Sync.").foregroundStyle(.secondary) }
                    ForEach(store.routes) { route in
                        let count = route.checkpoints.count
                        let detail = HikeUnits.distanceText(route.distance) + (count > 0 ? " · \(count) \(count == 1 ? "waypoint" : "waypoints")" : "")
                        Button { openRoute(route) } label: {
                            let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading)) : AnyLayout(HStackLayout())
                            layout {
                                VStack(alignment: .leading) {
                                    Text(route.name).font(.headline).foregroundStyle(.primary)
                                    Text(detail + (route.sharedBy.map { " · shared by \($0)" } ?? ""))
                                        .font(.footnote).foregroundStyle(.secondary)
                                }
                                if !typeSize.isAccessibilitySize { Spacer() }
                                Label("Record", systemImage: "record.circle").font(.footnote.weight(.semibold))
                            }.frame(minHeight: 44)
                        }
                        .disabled(!canChooseRoute)
                        .swipeActions(edge: .trailing) { ShareLink(item: GPXFile(route: route), preview: SharePreview(route.name)) { Label("GPX", systemImage: "square.and.arrow.up") }.tint(.blue) }
                    }
                } header: {
                    Text("Available offline")
                } footer: {
                    if !canChooseRoute && !store.routes.isEmpty { Text("Finish recording to change route.") }
                }
            }.scrollContentBackground(.hidden).background(Color.paper).navigationTitle("Saved routes").backToMap().toolbar { Button { run { try await store.refresh() } } label: { Image(systemName: "arrow.triangle.2.circlepath") }.accessibilityLabel("Sync").disabled(working) }
        }
    }

    private var libraryTabs: some View {
        TabView(selection: $tab) {
            plannerTab
                .toolbar(isAppBound(store.server) ? .hidden : .visible, for: .tabBar)
            .tabItem { Label("Map", systemImage: "map") }.tag(0)
            savedRoutesTab.tabItem { Label("Saved routes", systemImage: "square.stack.3d.up") }.tag(1)
            NavigationStack {
                VStack(spacing: 0) {
                    Map(position: $camera) {
                        // You, with a cone showing which way the phone faces (as in Apple Maps).
                        UserAnnotation { _ in HeadingDot(heading: recorder.heading.map { $0 - mapHeading }) }
                        if let selected {
                            MapPolyline(coordinates: selected.points.map(\.coordinate)).stroke(.green, lineWidth: 4)
                            ForEach(Array(selected.checkpoints.enumerated()), id: \.offset) { _, point in Annotation(point.name, coordinate: .init(latitude: point.lat, longitude: point.lng)) { Image(systemName: "flag.fill").foregroundStyle(.green).padding(8).background(.regularMaterial,in:Circle()) } }
                        }
                        if let active = recorder.active {
                            ForEach(Array(active.breadcrumbSegments.enumerated()), id: \.offset) { _, segment in
                                MapPolyline(coordinates: segment).stroke(.orange, lineWidth: 5)
                            }
                        }
                    }.mapStyle(mapStyle == 1 ? .imagery : mapStyle == 2 ? .hybrid : .standard(elevation: .realistic)).mapControls { MapUserLocationButton(); MapCompass(); MapScaleView() }
                    .onMapCameraChange(frequency: .continuous) { mapHeading = $0.camera.heading }
                    .onChange(of: tab == 2 && scenePhase == .active, initial: true) { _, shown in recorder.showHeading(shown) }
                    // The hike panel floats on the map as a glass card (as in Apple Maps), with the map style button above it.
                    .safeAreaInset(edge: .bottom, spacing: 0) {
                    VStack(alignment: .trailing, spacing: 8) {
                    Menu { Picker("Map style", selection: $mapStyle) { Label("Standard", systemImage: "map").tag(0); Label("Satellite", systemImage: "globe.americas").tag(1); Label("Hybrid", systemImage: "square.2.layers.3d").tag(2) } }
                    label: { Image(systemName: "square.3.layers.3d").font(.title3).frame(width: 44, height: 44).glassPane(in: Circle()) }
                    .accessibilityLabel("Map style")
                    VStack(spacing: 12) {
                    // Only a route being followed gets a title; a free hike needs none.
                    let title = recorder.active.flatMap { $0.guideId != nil ? $0.name : nil } ?? (paired.remote != nil ? paired.remote?.routeName : selected?.name)
                    if canChooseRoute { recordRoutePicker }
                    else if paired.remote != nil || title != nil {
                        HStack(spacing: 6) {
                            if paired.remote != nil { Image(systemName: "applewatch").accessibilityLabel(recorder.active == nil ? "Recording on Apple Watch" : "Both devices recording") }
                            if let title { Text(title).lineLimit(1) }
                            if paired.remote?.phase == .paused, recorder.active == nil { Text("· Paused").foregroundStyle(.secondary) }
                        }.font(.subheadline.weight(.semibold))
                    }
                    if recorder.active == nil, let routeSelectionNotice { Text(routeSelectionNotice).font(.caption) }
                    RecordStats(hike: recorder.active, climb: recorder.climb, recording: recorder.recording, peer: paired.remote)
                    groupSOS
                    recordingControls
                    }
                    .padding(14).frame(maxWidth: .infinity)
                    .glassPane(in: RoundedRectangle(cornerRadius: 32, style: .continuous))
                    }
                    .padding(.horizontal, 10).padding(.bottom, 6)
                    }
                }.navigationTitle("Record").backToMap().navigationBarTitleDisplayMode(.inline)
                .modifier(FinishGroupQuestion(isPresented: $confirmFinishGroup, finish: finishHike))
                .modifier(HikeQuestions(stop: $confirmStop, turn: $confirmTurn, save: saveHike, turnAround: { recorder.turnAround() }))
                .overlay { if countingDown { StartCountdown(start: launchHike).transition(.opacity) } }
                .confirmationDialog(farRoute ? "This route is over 5 km away" : "Record on iPhone too?", isPresented: $confirmStart, titleVisibility: .visible) {
                    if farRoute {
                        Button("Free hike") { chooseRoute(nil); startConfirmed() }
                        Button("Pick a nearby route") { tab = 1 }
                    }
                    Button(farRoute ? "Follow this route anyway" : "Record on iPhone") { startConfirmed() }
                } message: { Text(paired.remote != nil ? "Your Apple Watch will keep recording its own track." : "Choose a free hike or a route closer to you.") }
                // Red-light night mode is for hiking after dark: offered only while a hike is recording.
                .toolbar { if recorder.active != nil { Button { night.toggle() } label: { Image(systemName: night ? "moon.fill" : "moon") }.accessibilityLabel(night ? "Turn off night mode" : "Night mode (red light)") } }
                .tint(night ? .red : .appTint)
            }.tabItem { Label("Record", systemImage: "location.circle") }.tag(2)
            NavigationStack {
                // Rows are selectable only in Select mode: a selection binding outside it made a tap select the row
                // (grey) instead of opening the hike.
                List(selection: selecting ? $hikeSelection : nil) {
                    // Import, as one compact row: what it does is in its name.
                    Section {
                        Button {
                            run {
                                showHealthAccess = false
                                let count = try await health.importHikes(store: store, recorder: recorder)
                                showHealthAccess = count == 0 && !health.hasReadHikes
                                if count == 0 && !showHealthAccess { store.inform("No new hikes") }
                            }
                        } label: {
                            HStack(spacing: 12) {
                                Image(systemName: "applewatch").font(.title3).foregroundStyle(Color.appTint).frame(width: 28)
                                Text("Import hikes from Apple Watch & Health").font(.headline).foregroundStyle(.primary)
                                Spacer(minLength: 4)
                                Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(.tertiary)
                            }
                            .frame(minHeight: 44)
                        }.disabled(working || selecting)
                        if showHealthAccess {
                            Text("No hikes found. Check Health app › Sharing › Apps › Route Crafter.")
                                .font(.footnote).foregroundStyle(.secondary)
                        }
                    }.selectionDisabled()
                    Section {
                        ForEach(listedHikes) { hike in
                            // Tapping the row opens the hike; no chevron, so a synced row's right side stays clear.
                            hikeRow(hike)
                                .background { NavigationLink(value: hike.id) { EmptyView() }.opacity(0) }
                                .tag(hike.id)
                                // The divider starts at the text, not under the thumbnail.
                                .alignmentGuide(.listRowSeparatorLeading) { _ in typeSize.isAccessibilitySize ? 0 : 84 }
                                .swipeActions(edge: .trailing) {
                                    Button(role: .destructive) { askOrRemove([hike.id]) } label: { Label("Remove", systemImage: "trash") }.disabled(working)
                                    if hike.source == "ios" && !store.healthSaved.contains(hike.id) { Button { saveToHealth(hike) } label: { Label("Health", systemImage: "heart.fill") }.tint(.pink).disabled(working) }
                                    if phoneOnly(hike) { Button { requestUpload([hike]) } label: { Label("Sync", systemImage: "icloud.and.arrow.up") }.tint(.appTint).disabled(working) }
                                }
                        }
                        // Everything imported is already on the server (and phone recordings in Apple Health): say so instead of an empty list.
                        if listedHikes.isEmpty && !store.hikes.isEmpty {
                            Label("All hikes are on your server", systemImage: "checkmark.icloud").font(.subheadline).foregroundStyle(.secondary).selectionDisabled()
                        }
                    }
                }
                .navigationDestination(for: String.self) { id in
                    if let hike = store.hikes.first(where: { $0.id == id }) {
                        ActivityDetailView(hike: hike, elevationStore: store, synced: !phoneOnly(hike), savedToHealth: store.healthSaved.contains(hike.id),
                                           saveToHealth: hike.source == "ios" ? { saveToHealth(hike) } : nil,
                                           sync: phoneOnly(hike) ? { requestUpload([hike]) } : nil)
                    }
                }
                .environment(\.editMode, .constant(selecting ? .active : .inactive))
                .onChange(of: listedHikes.isEmpty) { _, empty in if empty { selecting = false; hikeSelection = [] } }
                .scrollContentBackground(.hidden).background(Color.paper)
                .navigationTitle("Activities").backToMap()
                // Ask the homelab which hikes it has whenever Activities opens (pull down to ask again).
                .task(id: tab) { if tab == 3 { await store.loadRemoteIndex(); openConfirmedFinish() } }
                .refreshable { await store.loadRemoteIndex() }
                .toolbar {
                    if selecting {
                        ToolbarItem(placement: .topBarTrailing) {
                            Menu("Select") {
                                Button("All (\(listedHikes.count))") { hikeSelection = Set(listedHikes.map(\.id)) }
                                Button("Not on server (\(notOnServer.count))") { hikeSelection = Set(notOnServer.map(\.id)) }
                                Button("None") { hikeSelection = [] }
                            }
                        }
                        ToolbarItem(placement: .topBarTrailing) { Button("Done") { selecting = false; hikeSelection = [] } }
                    } else {
                        // Upload all sends only hikes the homelab does not have: it never replaces a copy there.
                        let pending = notOnServer, unsaved = listedHikes.filter { $0.source == "ios" && $0.endedAt != nil && !store.healthSaved.contains($0.id) }
                        if !pending.isEmpty {
                            ToolbarItem(placement: .topBarTrailing) {
                                Button { uploadNew() } label: {
                                    Image(systemName: "icloud.and.arrow.up").frame(minWidth: 44, minHeight: 44)
                                        .overlay(alignment: .topTrailing) {
                                            Text(pending.count > 999 ? "999+" : "\(pending.count)").font(.caption2.bold().monospacedDigit()).foregroundStyle(.white)
                                                .padding(.horizontal, 4).frame(minWidth: 16, minHeight: 16).background(Color.red, in: Capsule())
                                        }
                                }
                                .disabled(working).accessibilityLabel("Upload \(pending.count) new \(pending.count == 1 ? "hike" : "hikes")")
                            }
                        }
                        ToolbarItem(placement: .topBarTrailing) {
                            Menu {
                                if !listedHikes.isEmpty { Button { selecting = true; hikeSelection = [] } label: { Label("Select Activities", systemImage: "checkmark.circle") } }
                                if !pending.isEmpty { Button { uploadNew() } label: { Label("Upload All (\(pending.count))", systemImage: "icloud.and.arrow.up") }.disabled(working) }
                                if !unsaved.isEmpty { Button { saveAllToHealth(unsaved) } label: { Label("Save All to Health (\(unsaved.count))", systemImage: "heart") }.disabled(working) }
                                Button { tab = 4 } label: { Label("Server Settings", systemImage: "gearshape") }
                            } label: { Image(systemName: "ellipsis") }
                            .accessibilityLabel("More")
                        }
                    }
                }
                .confirmationDialog(removalTitle, isPresented: Binding(get: { pendingRemoval != nil }, set: { if !$0 { pendingRemoval = nil } }), titleVisibility: .visible) {
                    Button("Remove from this iPhone", role: .destructive) { if let ids = pendingRemoval { removeNow(ids) }; pendingRemoval = nil }
                    if let ids = pendingRemoval, !onlyCopy(ids) { Button("Remove, and don't ask again", role: .destructive) { removeWithoutAsking = true; removeNow(ids); pendingRemoval = nil } }
                } message: { Text(removalMessage) }
                // Undo after a removal: a bar at the bottom for a few seconds.
                .safeAreaInset(edge: .bottom, spacing: 0) {
                    if let removed = lastRemoval, removed.server == store.server, removed.account == store.account {
                        HStack {
                            Text(removed.hikes.count == 1 ? "Hike removed" : "\(removed.hikes.count) hikes removed").font(.subheadline.weight(.medium))
                            Spacer()
                            Button("Undo") { undo(removed) }.font(.subheadline.weight(.semibold)).tint(.appTint)
                        }
                        .padding(.horizontal, 20).padding(.vertical, 14).background(.regularMaterial, in: Capsule()).shadow(color: .black.opacity(0.12), radius: 12, y: 4)
                        .padding(.horizontal, 16).padding(.bottom, 8).transition(.move(edge: .bottom).combined(with: .opacity))
                    }
                }
                .safeAreaInset(edge: .bottom, spacing: 0) {
                    if selecting {
                        bulkHikeActions
                    }
                }
            }.tabItem { Label("Activities", systemImage: "figure.hiking") }.tag(3)
            SettingsView(working: working, run: run).tabItem { Label("Settings", systemImage: "gear") }.tag(4)
        }
    }

    var body: some View {
        Group {
            if store.needsSignIn && recorder.active == nil { WelcomeView(working: working, run: run) }
            else { libraryTabs }
        }
        #if DEBUG
        // Simulator checks: `-demoActivity YES` (with `-demoPick <metres>` for the chart's readout) shows the detail of a
        // sample hike over everything, so it can be seen without opening anyone's real hikes.
        .overlay {
            if UserDefaults.standard.bool(forKey: "demoActivity") {
                NavigationStack { ActivityDetailView(hike: previewHike, synced: !UserDefaults.standard.bool(forKey: "demoLocal"), savedToHealth: false, saveToHealth: {}, sync: {}, picked: UserDefaults.standard.string(forKey: "demoPick").flatMap(Double.init), showPace: UserDefaults.standard.bool(forKey: "demoPace")) }
            }
        }
        #endif
        // The web planner's dock is the app's one main navigation (it opens these native screens); each native screen gets a
        // way back to the map instead of a second tab bar. Another server address has no bridge, so the tab bar stays there.
        .environment(\.backToMap, isAppBound(store.server) ? { tab = 0 } : nil)
        .onReceive(NotificationCenter.default.publisher(for: MembersView.open)) { _ in
            guard store.isOwner else { return }
            tab = 4
            store.openMembers = true
        }
        .alert("Route Crafter", isPresented: Binding(get: { store.cacheNotice != nil || recorder.recoveryNotice != nil || store.message != nil || recorder.error != nil }, set: { _ in }),
               presenting: (account: store.account, cache: store.cacheNotice, recovery: recorder.recoveryNotice, message: store.message ?? recorder.error)) { shown in
            Button("OK") {
                if shown.cache != nil {
                    if store.account == shown.account && store.cacheNotice == shown.cache { store.acknowledgeCacheNotice() }
                } else if shown.recovery != nil {
                    if recorder.recoveryNotice == shown.recovery { recorder.readRecovery(afterNotice: true) }
                } else { store.message = nil; recorder.error = nil }
            }
        } message: { shown in Text(shown.cache ?? shown.recovery ?? shown.message ?? "") }
        .confirmationDialog(replaceTitle, isPresented: Binding(get: { pendingUpload != nil }, set: { if !$0 { pendingUpload = nil } }), titleVisibility: .visible) {
            let list = uploadCandidates(pendingUpload ?? []), fresh = list.filter { store.status(of: $0) != .edited }
            Button(fresh.isEmpty ? (list.count == 1 ? "Replace server copy" : "Replace \(list.count) server copies") : "Upload all \(list.count), replacing \(list.count - fresh.count)") { uploadMany(list); pendingUpload = nil }
            if !fresh.isEmpty { Button("Upload only the \(fresh.count) new") { uploadMany(fresh); pendingUpload = nil } }
            Button("Cancel", role: .cancel) { pendingUpload = nil }
        } message: { Text("Your server has a different copy. Uploading replaces it.") }
        .alert("Discard track?", isPresented: Binding(get: { discardID != nil }, set: { if !$0 { discardID = nil } }), presenting: discardID) { id in
            Button("Cancel", role: .cancel) {}
            Button("Discard", role: .destructive) {
                guard recorder.active?.id == id else { return }
                do { try recorder.discard() } catch { store.message = error.localizedDescription }
            }
        } message: { _ in Text(recorder.active?.watchRecordsHealth == true || WatchSync.shared.hasCompanion ? "Discards it on your Apple Watch too." : "This can't be undone.") }
        .task {
            // Screenshots and UI checks: launch with `-initialTab 3` to open a native tab directly (ignored otherwise).
            if UserDefaults.standard.object(forKey: "initialTab") != nil { tab = UserDefaults.standard.integer(forKey: "initialTab") }
            // `-startHike YES` starts a recording on the Record tab, so its screen can be checked in the Simulator.
            if UserDefaults.standard.bool(forKey: "startHike") { tab = 2; startHike() }
        }
        // Back in the app: terrain that failed to load (no connection) is tried again for the Watch.
        .onChange(of: scenePhase, initial: true) { _, phase in
            WatchSync.shared.setForeground(phase == .active)
            // Opened during a hike (on this phone or the Watch): straight to its recording. Only from the background:
            // Control Center, a call banner or a permission alert only make the app inactive for a moment.
            if phase == .background { fromBackground = true }
            if phase == .active, fromBackground { store.scheduleSelection(delay: 0, retryUploads: true); fromBackground = false; activatedAt = Date(); if recorder.active != nil || paired.remote != nil { tab = 2 } }
            if phase == .active { recorder.becameActive(); RecordingLink.shared.connected(); WatchSync.shared.send(store.routes, store: store) }
            else { recorder.flush() }
        }
        .task(id: scenePhase == .active ? store.watchImports : [:]) {
            guard scenePhase == .active else { return }
            // The Watch receipt and its Health route can reach the phone in either order.
            var delay = 15
            while !Task.isCancelled, !store.watchImports.isEmpty {
                let ids = Array(store.watchImports.keys)
                _ = try? await health.importHikes(store: store, recorder: recorder, watchSessions: ids)
                do { try await Task.sleep(for: .seconds(delay)) } catch { return }
                delay = min(delay * 2, 900)
            }
        }
        .onChange(of: store.uploadedFinish, initial: true) { _, id in
            if let id { openFinished(id); store.uploadedFinish = nil }
        }
        .modifier(ConnectionLifecycle(serverChanged: serverChanged, accountChanged: accountChanged, recovered: recovered))
        .onReceive(store.$routes) { routes in reconcileSelectedRoute(in: routes) }
        // Night mode ends with the hike.
        .onChange(of: recorder.active == nil) { _, ended in if ended { night = false; reconcileSelectedRoute(in: store.routes); store.scheduleSelection() } }
        .onChange(of: units) { recorder.unitsChanged(); WatchSync.shared.sendSettings() }
        .modifier(LateHikeOpensRecord(hiking: recorder.active != nil || paired.remote != nil, tab: $tab, activatedAt: activatedAt))
        .onChange(of: tab) { old, now in
            if now != 2 { handoff = nil }
            if now == 0, old != 0, recorder.active != nil || paired.remote != nil { NotificationCenter.default.post(name: PlannerView.focusHike, object: nil) }
            UIApplication.shared.isIdleTimerDisabled = wantsAwake && now == 0
        }
        .onChange(of: quick.pending, initial: true) { _, action in
            guard let action else { return }
            quick.pending = nil
            if action.hasSuffix(".record") { tab = 2; handoff = nil; chooseRoute(nil); startHike() } else if action.hasSuffix(".navigate") { tab = 0; plannerPage = "navigate" } else if action.hasSuffix(".newroute") { tab = 0; plannerPage = "new-route" }
        }
        // Night mode in the planner: hide the bright status bar on the map and keep native screens dark.
        .statusBarHidden(night && tab == 0)
        .sensoryFeedback(.impact(weight: .medium), trigger: startFeedback)
        .sensoryFeedback(.impact(weight: .light), trigger: pauseFeedback)
        .sensoryFeedback(.success, trigger: saveFeedback)
        // The app's own screens follow the Light / Dark / Auto choice made in Settings, like the planner.
        .preferredColorScheme(night ? .dark : plannerAppearance == "dark" ? .dark : plannerAppearance == "light" ? .light : nil)
        .tint(night ? .red : .appTint)
        .overlay(alignment: .top) { if working { ProgressView().padding(12).background(.regularMaterial,in:Capsule()) } }
        .modifier(GroupHikeOverlay(group: group, recording: recorder.active != nil, start: startConfirmed,
                                   openGroup: { tab = 0; NotificationCenter.default.post(name: PlannerView.openGroup, object: nil) }))
        .overlay { if tab == 0 && !plannerShown && !store.server.isEmpty && !store.needsSignIn { PlannerLoading(night: night, start: coverStart, ready: coverReady, still: reduceMotion)
            // The fill begins a second after the launch screen first showed (the app's start), or as soon as this
            // cover is drawn if that is later: never a jump from empty.
            .onAppear { if coverReady == nil { coverStart = max(PlannerLoading.launched, Date().addingTimeInterval(-PlannerLoading.delay)) } }
            .environment(\.colorScheme, coverScheme)
            .transition(.opacity) } }
        // Outermost, so the spinner, group/SOS banners and the loading cover sit below the notice, never over it.
        .modifier(NoticeBanner(reduceMotion: reduceMotion))
        .sheet(isPresented: $showingMembers) {
            NavigationStack {
                MembersView(connection: store.connectionID).id(store.connectionID)
                    .toolbar {
                        ToolbarItem(placement: .confirmationAction) { Button("Done") { showingMembers = false } }
                    }
            }
        }
        // Keep the current planner and recording mounted underneath an incoming invitation.
        .fullScreenCover(item: $store.invite) { link in
            WelcomeView(working: working, run: run, invite: link)
                .overlay(alignment: .top) { if working { ProgressView().padding() } }
        }
    }
    private func serverChanged() {
        lastRemoval = nil
        if store.server.isEmpty { tab = recorder.active == nil ? 0 : 2 }
    }
    private func accountChanged() {
        lastRemoval = nil
        pendingUpload = nil
        pendingRemoval = nil
        hikeSelection = []
        handoff = nil
        plannerPage = nil
        chooseRoute(nil)
        RecordingLink.shared.reconcileCurrent()
    }
    private func recovered() {
        if plannerFailed { plannerFailed = false; plannerRevision += 1 }
    }
    /// The map is ready: the mountain glides to full, holds a second, then the map fades in.
    private func revealPlanner() {
        guard !plannerShown, coverReady == nil else { return }
        let now = Date(); coverReady = now
        let wait = PlannerLoading.untilFull(start: coverStart, ready: now, still: reduceMotion) + (reduceMotion ? 0.6 : 1.0)
        Task { @MainActor in
            try? await Task.sleep(for: .seconds(wait))
            guard coverReady == now else { return } // the planner started loading again meanwhile
            withAnimation(reduceMotion ? nil : .easeOut(duration: 0.3)) { plannerShown = true }
        }
    }
    private func checkPlannerConnection() async {
        if await store.checkServer(), plannerFailed {
            plannerFailed = false
            plannerRevision += 1
        }
    }
    /// Messages from the web planner (window.webkit.messageHandlers.routecrafter).
    private func handlePlanner(_ message: [String: Any]) {
        switch message["type"] as? String {
        case "members": if store.isOwner { showingMembers = true }
        case "accountChanged": store.scheduleSelection(delay: 0)
        case "googleSignOut":
            guard store.usesPublicServer else { return }
            Task { do { try await store.signOut() } catch { store.message = error.localizedDescription } }
        case "googleSessionEnded":
            guard store.usesPublicServer, store.publicSession != nil else { return }
            store.scheduleSelection(delay: 0) // confirm rejection with the native session probe
        case "plannerFailed":
            plannerFailed = true
            if plannerShown { Task { await checkPlannerConnection() } }
        case "serverStatus": if let down = message["unreachable"] as? Bool, plannerShown || !down { store.setServerUnreachable(down) }
        // The page starting to load keeps a cover that is already filling; one shown again starts empty.
        case "loading": if plannerShown || coverReady != nil { coverStart = Date(); coverReady = nil }; plannerShown = false
        case "ready": revealPlanner()
        case "permitWatch":
            guard tab == 0, scenePhase == .active, isAppBound(store.server) else { return }
            RouteGuide.requestPermission { granted in
                if granted { UIApplication.shared.registerForRemoteNotifications() }
            }
        case "appearance": if let choice = message["choice"] as? String, ["light", "dark", "auto"].contains(choice) { plannerAppearance = choice }
        case "tab": tab = ["map": 0, "routes": 1, "record": 2, "activities": 3, "settings": 4][message["tab"] as? String ?? ""] ?? 0
            guard tab == 2 else { return }
            // Follow the route that was open in the planner, if this phone has it synced.
            let autostart = message["start"] as? Bool ?? false
            if let id = message["routeId"] as? String {
                // The route may have just been saved or edited in the planner: sync first, then follow exactly that route.
                let request = UUID(); chooseRoute(nil); handoff = request
                Task {
                    try? await store.refresh()
                    guard handoff == request else { return }// a newer hand-off replaced this one
                    handoff = nil
                    if let route = store.routes.first(where: { $0.id == id }) { chooseRoute(route); camera = .automatic }
                    else { camera = .userLocation(fallback: .automatic); store.message = "Save the route first"; return }
                    if autostart { startHike(far: message["farRoute"] as? Bool == true, confirmWatch: message["confirmWatch"] as? Bool == true) }
                }
            } else {
                if autostart || message["routeId"] is NSNull { chooseRoute(nil); handoff = nil }
                if tab == 2 && selected == nil { camera = .userLocation(fallback: .automatic) }
                if autostart { startHike(confirmWatch: message["confirmWatch"] as? Bool == true) }
            }
        // The planner's menu bar or a pane is open: the hike chip steps aside (it would cover them).
        case "mapClear": mapClear = message["clear"] as? Bool ?? true
        case "night": night = message["on"] as? Bool ?? false
        // The app's own settings, changed on the planner's Settings page (there is one Settings page).
        case "setting":
            switch (message["key"] as? String, message["value"]) {
            case ("watchTheme", let v as String) where Wireframe.Palette.choices.contains(v): watchTheme = v; WatchPreferences.changed(); WatchSync.shared.sendSettings()
            case ("watchSaver", let v as Bool): watchSaver = v; WatchPreferences.changed(); WatchSync.shared.sendSettings()
            case ("askBeforeRemoving", let v as Bool): removeWithoutAsking = !v
            default: break
            }
        // Units chosen in the planner's Settings: native screens and the lock screen card use them too.
        case "units": if let choice = message["units"] as? String, UnitsChoice.choices.contains(choice) { units = choice }
        // The planner requests a tap when a press-and-hold gesture engages; style 'warning' for group alerts (separation,
        // positions unverified).
        case "haptic":
            if message["style"] as? String == "warning" { UINotificationFeedbackGenerator().notificationOccurred(.warning) }
            else { UIImpactFeedbackGenerator(style: .medium).impactOccurred() }
        // A live group's start, pause or resume (checked to come from the server's own page by the coordinator).
        case "groupCommand": group.handle(message, recorder: recorder, store: store)
        // A pause and resume that are both over, caught up by the planner: written straight into the saved track.
        case "groupInterval": group.interval(message, recorder: recorder, store: store)
        // The planner's own SOS button: native sends it (and keeps retrying it, also locked or after a relaunch).
        case "groupSOS": group.sosFromPlanner(message, store: store)
        case "groupSOSCancel": group.sosCancelFromPlanner(message, store: store)
        // The group this person is in (and whether they share vitals): native posts positions while the phone is locked.
        case "groupJoined", "groupLeft": group.membership(message, store: store)
        // An SOS or regroup the planner's live stream saw while open: one native banner and alert (de-duplicated
        // against what the native poll already showed).
        case "groupSignal": group.signal(message, store: store)
        // Navigate is showing your position: keep the screen on while it does (iOS would lock it mid-hike).
        case "awake": wantsAwake = message["on"] as? Bool ?? false; UIApplication.shared.isIdleTimerDisabled = wantsAwake && tab == 0
        default: break
        }
    }
    /// "Record a hike" from the planner or the home screen: start right away (nothing to do if a hike is already recording).
    private func startHike(far: Bool = false, confirmWatch: Bool = false) {
        guard recorder.active == nil, handoff == nil else { return }
        if recorder.locationSettingsReason != nil { tab = 2; return }
        farRoute = far
        if let route = selected, let fix = recorder.currentLocation, fix.horizontalAccuracy >= 0, abs(fix.timestamp.timeIntervalSinceNow) < 300 {
            farRoute = farRoute || (RouteLine(route.points.map(\.coordinate))?.nearest(fix.coordinate).distance ?? 0) > 5000
        }
        if paired.remote != nil || confirmWatch || farRoute { confirmStart = true } else { startConfirmed() }
    }
    private func startConfirmed() {
        guard recorder.active == nil, handoff == nil else { return }
        countingDown = true
    }
    private func launchHike() {
        countingDown = false
        guard recorder.active == nil, handoff == nil else { return }
        guard paired.remote != nil || reconcileSelectedRoute(in: store.routes) else { return }
        routeSelectionNotice = nil
        // Joining a hike the Watch is recording: follow its route.
        if let peer = paired.remote { selected = peer.routeId.flatMap { id in store.routes.first { $0.id == id } } }
        let watchWasRecording = paired.remote != nil
        recorder.start(route: selected, store: store)
        if recorder.active != nil { startFeedback += 1 }
        // The Watch records it too, so its map and numbers pages show on the wrist.
        if recorder.active != nil && !watchWasRecording {
            WatchSync.shared.send(store.routes, store: store)
            WatchSync.shared.startWatchHike()
        }
    }
    private func run(_ action: @escaping () async throws -> Void) {
        guard !working else { return }
        working = true
        Task {
            defer { working = false }
            do { try await action() } catch { store.message = error.localizedDescription }
        }
    }
}
/// The Record panel's numbers: time, distance and climb, each with a small unit, divided by hairlines.
private struct RecordStats: View {
    let hike: RouteDocument?, climb: Double, recording: Bool, peer: RecordingState?
    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { context in
            let (seconds, metres, gain) = numbers(at: context.date)
            let distance = Self.split(HikeUnits.distanceText(metres)), climb = Self.split(HikeUnits.elevationText(gain))
            HStack(spacing: 0) {
                cell(Self.clock(seconds), nil, "Time")
                Divider()
                cell(distance.0, distance.1, "Distance")
                Divider()
                cell("+" + climb.0, climb.1, "Climb")
            }.fixedSize(horizontal: false, vertical: true)
        }
    }
    /// Seconds, metres and climb so far: this phone's hike, else the Watch's, else nothing yet.
    private func numbers(at now: Date) -> (TimeInterval, Double, Double) {
        if let watch = hike == nil ? peer : hike?.watchMetrics(peer) {
            let extra = watch.phase == .running ? max(0, now.timeIntervalSince1970 - watch.updated) : 0
            return (watch.elapsed + extra, watch.distance, watch.gain)
        }
        guard let hike else { return (0, 0, 0) }
        return (Self.elapsed(hike, recording: recording, at: now), hike.distance, climb)
    }
    static func elapsed(_ hike: RouteDocument, recording: Bool, at now: Date) -> TimeInterval {
        let start = hike.startedAt.flatMap { TrackTime.parse($0) } ?? now
        let end = recording ? now : (hike.points.last?.time.flatMap { TrackTime.parse($0) } ?? now)
        return hike.elapsed(since: start, at: end)
    }
    private func cell(_ value: String, _ unit: String?, _ label: String) -> some View {
        VStack(spacing: 4) {
            HStack(alignment: .firstTextBaseline, spacing: 4) {
                Text(value).font(.title.weight(.bold)).monospacedDigit()
                if let unit { Text(unit).font(.headline.weight(.semibold)) }
            }.lineLimit(1).minimumScaleFactor(0.6)
            Text(label).font(.subheadline).foregroundStyle(.secondary)
        }.frame(maxWidth: .infinity).padding(.vertical, 4)
        .accessibilityElement(children: .combine)
    }
    /// "0.00 mi" → ("0.00", "mi"): the number large, its unit small.
    static func split(_ text: String) -> (String, String?) {
        guard let space = text.lastIndex(where: { $0 == " " || $0 == "\u{a0}" || $0 == "\u{202f}" }) else { return (text, nil) }
        return (String(text[..<space]), String(text[text.index(after: space)...]))
    }
    static func clock(_ s: TimeInterval) -> String {
        let t = max(0, Int(s.rounded())); return t >= 3600 ? String(format: "%d:%02d:%02d", t / 3600, t / 60 % 60, t % 60) : String(format: "%02d:%02d", t / 60, t % 60)
    }
}
/// A big pill button on the Record panel: a tinted wash with its icon and title in the tint.
/// Stop and the manual Turn around ask first: one stray tap would end the hike, or fold its route for good.
private struct HikeQuestions: ViewModifier {
    @Binding var stop: Bool
    @Binding var turn: Bool
    let save: () -> Void, turnAround: () -> Void
    func body(content: Content) -> some View {
        content
            .confirmationDialog("End and save this hike?", isPresented: $stop, titleVisibility: .visible) {
                Button("Save hike") { save() }
                Button("Keep recording", role: .cancel) {}
            }
            .confirmationDialog("Turn around here?", isPresented: $turn, titleVisibility: .visible) {
                Button("Turn around") { turnAround() }
                Button("Cancel", role: .cancel) {}
            } message: { Text("To go counts the way back to the start.") }
    }
}

/// Three, two, one before a hike starts (as Apple Fitness counts down): a ring fills each second; a tap starts at once.
struct StartCountdown: View {
    let start: () -> Void
    @State private var left = 3
    @State private var fill = 0.0
    @State private var started = false
    var body: some View {
        ZStack {
            Color.black.opacity(0.82).ignoresSafeArea()
            ZStack {
                Circle().stroke(Color.white.opacity(0.18), lineWidth: 10)
                Circle().trim(from: 0, to: fill).stroke(Color.green, style: StrokeStyle(lineWidth: 10, lineCap: .round)).rotationEffect(.degrees(-90))
                Text("\(left)").font(.system(size: 72, weight: .bold, design: .rounded)).monospacedDigit().foregroundStyle(.white).contentTransition(.numericText(countsDown: true))
            }
            .frame(width: 200, height: 200)
        }
        .contentShape(Rectangle())
        .onTapGesture { go() }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Starting in \(left)")
        .accessibilityHint("Tap to start now")
        .accessibilityAddTraits(.isButton)
        .task {
            for n in stride(from: 3, through: 1, by: -1) {
                guard !started else { return }
                withAnimation(.snappy) { left = n }
                fill = 0; withAnimation(.linear(duration: 1)) { fill = 1 }
                try? await Task.sleep(for: .seconds(1))
            }
            go()
        }
    }
    private func go() { guard !started else { return }; started = true; start() }
}
private struct RecordButton: View {
    let title: String, symbol: String, tint: Color, action: () -> Void
    @Environment(\.isEnabled) private var enabled
    var body: some View {
        Button(action: action) {
            Label(title, systemImage: symbol).font(.title3.weight(.bold)).lineLimit(1).minimumScaleFactor(0.7)
                .foregroundStyle(tint).frame(maxWidth: .infinity, minHeight: 56)
                .background(tint.opacity(0.14), in: Capsule()).overlay(Capsule().stroke(tint.opacity(0.22)))
                .contentShape(Capsule())
        }.buttonStyle(.plain).opacity(enabled ? 1 : 0.45)
    }
}
/// You on the Record map: a blue dot, with a soft cone toward where the phone faces (relative to the map's turn).
private struct HeadingDot: View {
    let heading: Double?
    @State private var angle: Double?
    var body: some View {
        ZStack {
            if let angle {
                Path { p in p.move(to: CGPoint(x: 40, y: 40)); p.addArc(center: CGPoint(x: 40, y: 40), radius: 40, startAngle: .degrees(-120), endAngle: .degrees(-60), clockwise: false); p.closeSubpath() }
                    .fill(RadialGradient(colors: [.blue.opacity(0.55), .blue.opacity(0)], center: .center, startRadius: 6, endRadius: 40))
                    .frame(width: 80, height: 80).rotationEffect(.degrees(angle))
            }
            Circle().fill(.blue).frame(width: 16, height: 16).overlay(Circle().stroke(.white, lineWidth: 3)).shadow(color: .black.opacity(0.25), radius: 3)
        }
        .frame(width: 80, height: 80)
        .onChange(of: heading, initial: true) { _, next in
            guard let next, let previous = angle else { angle = next; return }
            let delta = (next - previous).remainder(dividingBy: 360)
            withAnimation(.easeOut(duration: 0.25)) { angle = previous + delta }
        }
        .accessibilityLabel(heading == nil ? "Your location" : "Your location and facing direction")
    }
}
private extension View {
    /// Apple Maps' glass (iOS 26), or the closest material before it.
    @ViewBuilder func glassPane<S: Shape>(in shape: S) -> some View {
        if #available(iOS 26, *) { glassEffect(.regular.tint(Color.paper.opacity(0.55)), in: shape) }
        else { background(.regularMaterial, in: shape).shadow(color: .black.opacity(0.12), radius: 12, y: 4) }
    }
    @ViewBuilder func primaryAction(enabled: Bool) -> some View {
        if enabled { buttonStyle(.borderedProminent) } else { buttonStyle(.bordered).disabled(true) }
    }
}
private struct ConnectionLifecycle: ViewModifier {
    @EnvironmentObject var store: Store
    @Environment(\.scenePhase) private var phase
    let serverChanged: () -> Void
    let accountChanged: () -> Void
    let recovered: () -> Void

    func body(content: Content) -> some View {
        content
            .onReceive(NotificationCenter.default.publisher(for: NetworkWatch.changed)) { _ in store.scheduleSelection(retryUploads: true) }
            .onReceive(NotificationCenter.default.publisher(for: NetworkWatch.reconnected)) { _ in
                UIApplication.shared.registerForRemoteNotifications()
            }
            .onChange(of: store.serverUnreachable) { _, down in
                if !down { store.retryFinishedUploads(); recovered() }
            }
            .onChange(of: store.server) {
                serverChanged()
                if !store.server.isEmpty { WatchSync.shared.send(store.routes, store: store) }
            }
            .onChange(of: store.account, accountChanged)
            .onReceive(store.$routes.dropFirst().debounce(for: .seconds(2), scheduler: RunLoop.main)) { routes in
                WatchSync.shared.send(routes, store: store)
            }
            // A VPN can return without changing the default Wi-Fi path. Retry while its
            // interface is up, including when the welcome screen has no planner to poll.
            .task(id: phase) {
                while phase == .active {
                    do { try await Task.sleep(for: .seconds(15)) } catch { return }
                    if !store.tailscaleServer.isEmpty, !store.tailscaleConnected, Reach.tailscaleTunnelUp() {
                        store.scheduleSelection(delay: 0)
                    }
                }
            }
    }
}

private struct WelcomeView: View {
    let working: Bool
    let run: (@escaping () async throws -> Void) -> Void
    var invite: InviteLink?
    @EnvironmentObject private var store: Store
    @Environment(\.colorScheme) private var scheme
    @State private var showingSettings = false
    @State private var requesting: PublicSignIn.JoinRequest?

    var body: some View {
        if showingSettings {
            SettingsView(working: working, run: run, close: { showingSettings = false })
                .environment(\.backToMap, nil)
        } else {
            ScrollView {
                VStack(spacing: 0) {
                    Image("LaunchMountain").renderingMode(.template).resizable().scaledToFit()
                        .foregroundStyle(Color(red: 222/255, green: 240/255, blue: 132/255))
                        .frame(width: 84, height: 84).background(Color.pine, in: RoundedRectangle(cornerRadius: 19))
                        .accessibilityHidden(true)
                    Text("Route Crafter").font(.largeTitle.bold()).padding(.top, 20)
                    Text(invite == nil ? "Plan, record and share hikes." : "You're invited.").foregroundStyle(.secondary).padding(.top, 6)
                    AppleButton(dark: scheme == .dark) { run { await store.signIn(.apple, invite: invite) } }
                        .id(scheme).frame(height: 50).disabled(working).padding(.top, 32)
                    Button {
                        run { await store.signIn(.google, invite: invite) }
                    } label: {
                        Text("Sign in with Google").font(.headline).frame(maxWidth: .infinity, minHeight: 32)
                    }
                    .buttonStyle(.borderedProminent).buttonBorderShape(.capsule)
                    .controlSize(.large).disabled(working).padding(.top, 12)
                    if let error = store.signInError {
                        Text(error).font(.subheadline).foregroundStyle(.red).padding(.top, 12)
                            .onAppear { UIAccessibility.post(notification: .announcement, argument: error) }
                    }
                    if let request = store.joinRequest {
                        Button("Request access") { requesting = request }
                            .font(.headline).frame(minHeight: 44).disabled(working).padding(.top, 8)
                    } else if store.requestSent {
                        Text("Request sent.").font(.subheadline).foregroundStyle(.secondary).padding(.top, 12)
                    }
                    if invite == nil, !store.tailscaleServer.isEmpty {
                        Text("Or turn on Tailscale").font(.footnote).foregroundStyle(.secondary).padding(.top, 12)
                    }
                    Button(invite == nil ? "Settings" : "Cancel") {
                        if invite == nil { showingSettings = true }
                        else { store.invite = nil }
                    }
                        .font(.subheadline).frame(minHeight: 44).disabled(working).padding(.top, 12)
                }
                .multilineTextAlignment(.center).frame(maxWidth: 340).padding(24).frame(maxWidth: .infinity)
            }
            .defaultScrollAnchor(.center).background(Color.paper)
            .sheet(item: $requesting) { request in RequestAccessView(request: request) }
        }
    }
}

extension PublicSignIn.JoinRequest: Identifiable { var id: String { token } }

/// Ask the owner to join: a name (prefilled from the provider) and an optional note.
private struct RequestAccessView: View {
    let request: PublicSignIn.JoinRequest
    @EnvironmentObject private var store: Store
    @Environment(\.dismiss) private var dismiss
    @State private var name = ""
    @State private var note = ""
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        NavigationStack {
            Form {
                TextField("Name", text: $name).textContentType(.name)
                    .onChange(of: name) { _, value in if value.count > 60 { name = String(value.prefix(60)) } }
                TextField("Note (optional)", text: $note, axis: .vertical).lineLimit(3...6)
                    .onChange(of: note) { _, value in if value.count > 280 { note = String(value.prefix(280)) } }
                if let error { Text(error).foregroundStyle(.red) }
            }
            .navigationTitle("Request access").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Send") {
                        busy = true
                        Task {
                            defer { busy = false }
                            do { try await store.requestAccess(name: name, note: note); dismiss() }
                            catch { self.error = (error as? AppError)?.errorDescription ?? "Couldn’t send the request." }
                        }
                    }
                    .disabled(busy || name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
            .disabled(busy)
        }
        .onAppear { if name.isEmpty { name = request.name ?? "" } }
        .interactiveDismissDisabled(busy)
    }
}

struct SettingsView: View {
    let working: Bool
    let run: (@escaping () async throws -> Void) -> Void
    var close: (() -> Void)? = nil
    @EnvironmentObject var store: Store
    @Environment(\.colorScheme) private var scheme
    @State private var address = ""
    @AppStorage(UnitsChoice.key) private var units = "device"
    @AppStorage("removeWithoutAsking") private var removeWithoutAsking = false
    @State private var showingMembers = false
    var body: some View {
        NavigationStack { Form {
            Section("Account") {
                accountRow("Tailscale", store.tailscaleLogin, configured: !store.tailscaleServer.isEmpty, connected: store.tailscaleConnected)
                if store.publicSession != nil {
                    accountRow(store.provider.title, store.publicIdentity, configured: true, connected: store.publicConnected)
                    if let login = store.publicLogin, login != store.publicIdentity, !login.hasPrefix("apple:") {
                        LabeledContent("Library", value: login)
                    }
                    Button("Sign out of \(store.provider.title)") { run { try await store.signOut() } }.disabled(working)
                } else {
                    AppleButton(dark: scheme == .dark) { run { await store.signIn(.apple) } }
                        .id(scheme).frame(height: 50).disabled(working)
                    Button("Sign in with Google") { run { await store.signIn(.google) } }.disabled(working)
                    if let error = store.signInError { Text(error).font(.footnote).foregroundStyle(.red) }
                }
                LabeledContent("Tailscale server") {
                    TextField("", text: $address).textInputAutocapitalization(.never).autocorrectionDisabled()
                        .keyboardType(.URL).multilineTextAlignment(.trailing).accessibilityLabel("Tailscale server")
                }
                Button("Save and test connection") {
                    let server = address
                    run { try await store.saveConnection(server: server) }
                }.disabled(working)
            }
            if store.isOwner {
                NavigationLink {
                    MembersView(connection: store.connectionID).id(store.connectionID)
                } label: { Label("Members", systemImage: "person.2") }
            }
            Section("Preferences") {
                Picker("Units", selection: $units) {
                    Text("Same as iPhone").tag("device")
                    Text("Imperial").tag("imperial")
                    Text("Metric").tag("metric")
                }
                Toggle("Ask before removing a hike", isOn: Binding(get: { !removeWithoutAsking }, set: { removeWithoutAsking = !$0 }))
            }
            NavigationLink("About & privacy") {
                List {
                    if store.usesPublicServer {
                        Text("\(store.provider.title) shares your name and email with your server when available.")
                    } else { Text("Tailscale signs you in to your server.") }
                    Text("Recordings save as you go. Finishing uploads your hike to your server. Keep the app running while recording.")
                    Text("With Motion & Fitness access, your hike includes distance walked while paused.")
                    Text("Apple MapKit draws the Record map. Your server looks up trails and summits through its OpenStreetMap trail service or the public Overpass API.")
                }
                .navigationTitle("About & privacy").navigationBarTitleDisplayMode(.inline)
            }
        }.scrollContentBackground(.hidden).background(Color.paper).navigationTitle("Settings").backToMap()
            .navigationDestination(isPresented: $showingMembers) {
                MembersView(connection: store.connectionID).id(store.connectionID)
            }
            // A request-to-join notification opens Members (owner only).
            .onChange(of: store.openMembers, initial: true) { _, open in
                guard open else { return }
                store.openMembers = false
                if store.isOwner { showingMembers = true }
            }
            .toolbar {
                if let close { ToolbarItem(placement: .confirmationAction) { Button("Done", action: close) } }
            }
        }.onAppear { address = store.tailscaleServer }
    }

    private func accountRow(_ name: String, _ login: String?, configured: Bool, connected: Bool) -> some View {
        LabeledContent(login.map { name + ": " + $0 } ?? name, value: !configured ? "Signed out" : connected ? "Connected" : "Unreachable")
    }
}
/// Shown over the planner while it loads from the server (a few seconds over Tailscale), instead of a black screen.
/// The mountain shows engraved (as on the launch screen) for a second, then fills with its colour from the bottom in one
/// slow, smooth motion worked out from time alone: it eases in, then climbs gently toward 90% while the map loads. Once
/// the map is ready it glides on to full at the speed it had (never a jump), and the map follows a second later.
private struct PlannerLoading: View {
    var night: Bool
    var start: Date
    var ready: Date?
    var still: Bool
    static let delay = 1.0, pace = 5.0
    /// When this process started: the system launch screen (the same engraved mountain) shows from about then.
    static let launched: Date = {
        var info = kinfo_proc(), size = MemoryLayout<kinfo_proc>.stride
        var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, getpid()]
        guard sysctl(&mib, 4, &info, &size, nil, 0) == 0 else { return Date() }
        let t = info.kp_proc.p_un.__p_starttime
        return Date(timeIntervalSince1970: Double(t.tv_sec) + Double(t.tv_usec) / 1_000_000)
    }()
    /// The fill while loading, `t` seconds after the cover showed: nothing for `delay`, a gentle start, then slowing
    /// as it nears 90% (about 60% five seconds in).
    static func creep(_ t: Double) -> Double {
        let u = max(0, t - delay), ramp = min(1, u / 1.2), ease = ramp * ramp * (3 - 2 * ramp)
        return 0.9 * (1 - exp(-u / pace)) * ease
    }
    static func creepSpeed(_ t: Double) -> Double { (creep(t + 0.01) - creep(t - 0.01)) / 0.02 }
    /// When the glide to full begins: the ready moment, but never inside the first `delay`.
    static func glideStart(start: Date, ready: Date) -> Double { max(ready.timeIntervalSince(start), delay) }
    /// How long the glide to full takes: unhurried, longer the further it has to go.
    static func finish(start: Date, ready: Date, still: Bool) -> Double {
        still ? 0 : max(1.0, (1 - creep(glideStart(start: start, ready: ready))) * 2.5)
    }
    /// Seconds from the ready moment until the fill is full.
    static func untilFull(start: Date, ready: Date, still: Bool) -> Double {
        still ? 0 : glideStart(start: start, ready: ready) - ready.timeIntervalSince(start) + finish(start: start, ready: ready, still: still)
    }
    static func fill(at now: Date, start: Date, ready: Date?, still: Bool) -> Double {
        let t = now.timeIntervalSince(start)
        guard let ready else { return still ? 0 : creep(t) }
        let r = glideStart(start: start, ready: ready), d = finish(start: start, ready: ready, still: still)
        guard d > 0 else { return 1 }
        if t <= r { return creep(t) }
        // Cubic Hermite from (value, speed) where the glide begins to (1, 0): continuous, settling softly at the top.
        let s = min(1, (t - r) / d), s2 = s * s, s3 = s2 * s
        let v0 = creep(r), m0 = creepSpeed(r) * d
        return min(1, (2*s3 - 3*s2 + 1) * v0 + (s3 - 2*s2 + s) * m0 + (-2*s3 + 3*s2))
    }
    private var mountain: some View {
        Group {
            if night { Image("LaunchMountain").renderingMode(.template).foregroundStyle(Color(red: 240/255, green: 54/255, blue: 31/255)) }
            else { Image("LaunchMountain") }
        }
    }
    var body: some View {
        ZStack {
            (night ? Color.black : Color("LaunchBackground"))
            // Engraved: the outline pressed into the background (the same image as the system launch screen, so the
            // hand-over from it is seamless).
            Image("LaunchMountainEngraved")
            TimelineView(.animation(paused: still && ready == nil)) { context in
                let f = Self.fill(at: context.date, start: start, ready: ready, still: still), band = 0.06
                // A soft top edge: the colour fades in over a narrow band instead of a hard line.
                let edge = (1 + band) - f * (1 + 2 * band)
                mountain.mask {
                    LinearGradient(stops: [.init(color: .clear, location: min(1, max(0, edge - band))),
                                           .init(color: .white, location: min(1, max(0, edge + band)))],
                                   startPoint: .top, endPoint: .bottom)
                }
            }
        }
        .ignoresSafeArea()
        .accessibilityElement(children: .ignore).accessibilityLabel(ready == nil ? "Loading the map" : "Map ready")
    }
}

/// The visible capsule stays compact while the entire 44-point button responds to a tap.
struct CompactCapsuleButtonStyle: ButtonStyle {
    var tint: Color = .accentColor
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .padding(.horizontal, 12).padding(.vertical, 6)
            .foregroundStyle(tint).background(tint.opacity(0.14), in: Capsule())
            .opacity(configuration.isPressed ? 0.65 : 1)
            .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
    }
}

private struct PlannerConnectionBanner: View {
    /// Only a phone without Tailscale's tunnel is sent to Tailscale: with one bar of signal there is nothing to fix there.
    /// A one-line pill below the map's top buttons (search, tools: 52 pt from 12 pt down), so it never covers them.
    var reach: Reach
    var path: String
    var retry: () -> Void
    /// The app's own Settings (the server address): the planner's Settings page cannot open while the server is down.
    var settings: () -> Void = {}
    @Environment(\.dynamicTypeSize) private var typeSize
    var body: some View {
        let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading)) : AnyLayout(HStackLayout(spacing: 6))
        layout {
            Label(reach == .tailscaleOff ? reach.short : "\(path) · \(reach == .noSignal ? "Offline" : "Unreachable")", systemImage: reach == .tailscaleOff ? "network.slash" : "antenna.radiowaves.left.and.right.slash")
                .font(.subheadline.weight(.semibold)).lineLimit(typeSize.isAccessibilitySize ? 2 : 1)
                .fixedSize(horizontal: false, vertical: true).padding(.leading, 6)
                .accessibilityLabel(reach.message)
            HStack(spacing: 4) {
                if reach == .tailscaleOff {
                    Button {
                        let app = URL(string: "tailscale://")!
                        UIApplication.shared.open(UIApplication.shared.canOpenURL(app) ? app : URL(string: "https://apps.apple.com/app/id1470499037")!)
                    } label: { Text("Open").font(.subheadline.weight(.semibold)) }
                    .buttonStyle(CompactCapsuleButtonStyle(tint: .appTint))
                    .accessibilityLabel("Open Tailscale")
                }
                Button(action: retry) { Image(systemName: "arrow.clockwise").font(.subheadline.weight(.semibold)).frame(width: 44, height: 44) }
                    .buttonStyle(.plain).contentShape(Circle()).accessibilityLabel("Retry")
                Button(action: settings) { Image(systemName: "gearshape").font(.subheadline.weight(.semibold)).frame(width: 44, height: 44) }
                    .buttonStyle(.plain).contentShape(Circle()).accessibilityLabel("Server settings")
            }
        }
        .padding(.leading, 8).padding(.trailing, 4).padding(.vertical, 4)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 24))
        .padding(.top, 72).padding(.horizontal, 12)
    }
}

struct PlannerView: UIViewRepresentable {
    @EnvironmentObject private var store: Store
    let server: String
    var publicSession: String?
    var onMessage: ([String: Any]) -> Void = { _ in }
    @Binding var page: String?
    /// A hike is recording in the app; the planner offers night mode only then.
    var recording = false
    var watch: RecordingState?
    var returnLeg: ReturnLeg?
    var night = false
    var appearance = "auto"
    var units: String?
    /// Its phase and numbers go to the planner's live group (native-recording events).
    var recorder: Recorder?
    struct ReturnLeg: Encodable, Equatable {
        let routeId: String, turnaround: TurnaroundPoint
        init?(hike: RouteDocument?, watch: RecordingState?) {
            if let hike {
                guard let id = hike.guideId ?? hike.routeId, let point = hike.turnaround else { return nil }
                routeId = id; turnaround = point
            } else {
                guard let id = watch?.routeId, let point = watch?.turnaround else { return nil }
                routeId = id; turnaround = point
            }
        }
    }
    private func configureBoot(_ coordinator: Coordinator, _ controller: WKUserContentController) {
        coordinator.owner = store.isOwner
        coordinator.returnLeg = returnLeg
        coordinator.recording = recording; coordinator.watch = watch; coordinator.night = night; coordinator.units = units
        guard isAppBound(server) else { return }
        struct Boot: Encodable {
            let account: String?, googleEmail: String?, draft: String?
            let server: String, recording: Bool, night: Bool, appearance: String, watch: RecordingState?, returnLeg: ReturnLeg?, units: String?, deviceUnits: String
            /// This phone, the same across reinstalls of the app and server addresses (one entry under Devices).
            let deviceId: String?
        }
        // Only Google accounts can migrate the planner’s legacy email-keyed drafts.
        let email = store.usesPublicServer && store.provider == .google && store.account == store.publicLogin ? store.publicIdentity : nil
        let boot = Boot(account: store.account, googleEmail: email, draft: store.incomingDraft, server: server, recording: recording, night: night, appearance: appearance, watch: watch, returnLeg: returnLeg, units: units, deviceUnits: UnitsChoice.device,
                        deviceId: UIDevice.current.identifierForVendor.map { $0.uuidString.replacingOccurrences(of: "-", with: "").lowercased() })
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        guard let data = try? encoder.encode(boot), data != coordinator.bootData,
              let json = String(data: data, encoding: .utf8) else { return }
        coordinator.bootData = data
        let script = "(() => { const state = \(json); if (location.origin === new URL(state.server).origin) window.plannerBoot = state; })()"
        controller.removeAllUserScripts()
        controller.addUserScript(WKUserScript(source: script, injectionTime: .atDocumentStart, forMainFrameOnly: true))
    }
    func makeCoordinator() -> Coordinator { Coordinator(server: server, publicSession: publicSession, onMessage: onMessage) }
    /// The native Record screen's group button: the planner opens its group pane ('open-group').
    static let openGroup = Notification.Name("RouteCrafterOpenGroup")
    /// Back on the map during a hike: the planner centres on you, so the live track is in view.
    static let focusHike = Notification.Name("RouteCrafterFocusHike")
    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        // Lets the planner know it is inside the app (single tab bar, native recording hand-off).
        config.applicationNameForUserAgent = "RouteCrafterApp/\(Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0")"
        config.userContentController.add(WeakMessageHandler(context.coordinator), name: "routecrafter")
        // Service workers (offline map packs, the offline app shell) run in a web view only for App-Bound Domains
        // (Info.plist WKAppBoundDomains). Limit navigation to them only when the chosen server is one of them, so a
        // different server address still loads, just without offline maps.
        if isAppBound(server) { config.limitsNavigationsToAppBoundDomains = true }
        configureBoot(context.coordinator, config.userContentController)
        let web = WKWebView(frame: .zero, configuration: config)
        store.planner = web
        web.uiDelegate = context.coordinator
        web.navigationDelegate = context.coordinator
        web.scrollView.bounces = false
        web.scrollView.contentInsetAdjustmentBehavior = .never
        web.isOpaque = false
        web.backgroundColor = night ? .black : UIColor(named: "LaunchBackground")
        web.underPageBackgroundColor = web.backgroundColor
        let shortcut = QuickActions.shared.pending
        let initialPage = page ?? (shortcut?.hasSuffix(".navigate") == true ? "navigate" : shortcut?.hasSuffix(".newroute") == true ? "new-route" : nil)
        context.coordinator.initialPage = initialPage
        context.coordinator.load(web, page: initialPage)
        return web
    }
    func updateUIView(_ uiView: WKWebView, context: Context) {
        context.coordinator.onMessage = onMessage; context.coordinator.recorder = recorder
        // Renew the same library in place. Reloading would discard a route being drawn.
        if let publicSession, publicSession != context.coordinator.publicSession,
           store.usesPublicServer, store.publicLogin == store.account {
            context.coordinator.publicSession = publicSession
            _ = PublicSignIn.updateCookie(publicSession, in: uiView.configuration.websiteDataStore.httpCookieStore)
        }
        configureBoot(context.coordinator, uiView.configuration.userContentController)
        context.coordinator.sendState(uiView)
        if let page {
            // The planner opens a page named in the URL hash (#navigate): now if it has loaded, else when it finishes.
            if page != context.coordinator.initialPage {
                context.coordinator.pendingPage = page
                if !uiView.isLoading { context.coordinator.applyPage(uiView) }
            }
            context.coordinator.initialPage = nil
            DispatchQueue.main.async { self.page = nil }
        }
    }
    static func dismantleUIView(_ uiView: WKWebView, coordinator: Coordinator) { uiView.configuration.userContentController.removeScriptMessageHandler(forName: "routecrafter"); coordinator.stopRecordingUpdates(); coordinator.revealDeadline?.cancel() }

    /// WKUserContentController retains its handlers; a weak hop avoids a retain cycle with the coordinator.
    final class WeakMessageHandler: NSObject, WKScriptMessageHandler {
        weak var target: WKScriptMessageHandler?
        init(_ target: WKScriptMessageHandler) { self.target = target }
        func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage) { target?.userContentController(c, didReceive: m) }
    }

    final class Coordinator: NSObject, WKUIDelegate, WKNavigationDelegate, WKDownloadDelegate, WKScriptMessageHandler {
        let server: String
        var onMessage: ([String: Any]) -> Void
        private var downloads: [ObjectIdentifier: URL] = [:]
        /// Removed with the coordinator: every planner reload makes a new one.
        nonisolated(unsafe) private var observers: [NSObjectProtocol] = []
        deinit { observers.forEach(NotificationCenter.default.removeObserver) }
        var publicSession: String?
        init(server: String, publicSession: String?, onMessage: @escaping ([String: Any]) -> Void) {
            self.publicSession = publicSession
            self.server = server; self.onMessage = onMessage; super.init()
            // "Same as iPhone": a measurement system change in iOS Settings reaches the planner without a reload.
            observers.append(NotificationCenter.default.addObserver(forName: NSLocale.currentLocaleDidChangeNotification, object: nil, queue: .main) { [weak self] _ in
                guard let self, let web = self.web else { return }
                MainActor.assumeIsolated { self.sendState(web) }
            })
            observers.append(NotificationCenter.default.addObserver(forName: PlannerView.focusHike, object: nil, queue: .main) { [weak self] _ in
                guard let self else { return }
                MainActor.assumeIsolated { if let web = self.web, !web.isLoading, self.sameOrigin(web.url) { web.evaluateJavaScript("window.dispatchEvent(new Event('hikefocus'))") } }
            })
            observers.append(NotificationCenter.default.addObserver(forName: PlannerView.openGroup, object: nil, queue: .main) { [weak self] _ in
                guard let self else { return }
                MainActor.assumeIsolated {
                    self.pendingOpenGroup = true
                    if let web = self.web { self.applyOpenGroup(web) }
                }
            })
        }
        private var pendingOpenGroup = false
        @MainActor private func applyOpenGroup(_ web: WKWebView) {
            guard pendingOpenGroup, !web.isLoading, sameOrigin(web.url) else { return }
            pendingOpenGroup = false
            web.evaluateJavaScript("window.dispatchEvent(new Event('open-group'))")
        }
        /// Same scheme, host and port as the configured server.
        func sameOrigin(_ url: URL?) -> Bool {
            guard let url, let base = URL(string: server) else { return false }
            let port = { (u: URL) in u.port ?? (u.scheme?.lowercased() == "http" ? 80 : 443) }
            return url.scheme?.lowercased() == base.scheme?.lowercased() && url.host?.lowercased() == base.host?.lowercased() && port(url) == port(base)
        }
        private weak var web: WKWebView?

        var bootData: Data?
        var initialPage: String?
        func load(_ web: WKWebView, page: String? = nil) {
            self.web = web; startRecordingUpdates()
            // Native's replies to the group pane ('group-sos-queued'): only to the server's own page.
            MainActor.assumeIsolated {
                GroupHike.shared.toPlanner = { [weak self] script in
                    guard let self, let web = self.web, !web.isLoading, self.sameOrigin(web.url) else { return }
                    web.evaluateJavaScript(script)
                }
            }
            guard var parts = URLComponents(string: server), parts.scheme == "https" else { return }
            if let page { parts.fragment = page }
            guard let url = parts.url else { return }
            if PublicSignIn.matches(url) {
                guard let publicSession else { return }
                let update = PublicSignIn.updateCookie(publicSession, in: web.configuration.websiteDataStore.httpCookieStore)
                Task { @MainActor [weak web] in
                    await update.value
                    guard PublicSignIn.storedSession() == publicSession else { return }
                    web?.load(URLRequest(url: url))
                }
            } else { web.load(URLRequest(url: url)) }
        }
        private var offlineNavigation: WKNavigation?
        private var committedNavigation: WKNavigation?
        var revealDeadline: Task<Void, Never>?

        private func isPlannerPage(_ url: URL?) -> Bool {
            guard let url, sameOrigin(url) else { return false }
            return ["", "/", "/index.html"].contains(url.path)
        }
        private func ready() {
            revealDeadline?.cancel()
            revealDeadline = nil
            onMessage(["type": "ready"])
        }
        func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
            committedNavigation = navigation
            // Commit identifies the actual document after redirects and keeps a slow fetch behind the initial cover.
            if navigation === offlineNavigation || !isPlannerPage(webView.url) {
                ready()
            } else {
                onMessage(["type": "loading"])
                revealDeadline?.cancel()
                revealDeadline = Task { @MainActor [weak self] in
                    do { try await Task.sleep(for: .seconds(8)) } catch { return }
                    self?.ready()
                }
            }
            onMessage(["type": "awake", "on": false])
            sentRecording = nil; sentNight = nil; sentUnits = nil; sentPhase = nil; sentSettings = nil
        }
        // Recording and night state for the planner page (recordingchange / nightchange events), sent once per change.
        var recording = false, night = false, units: String?
        var watch: RecordingState?
        private var sentWatch: RecordingState?
        var returnLeg: ReturnLeg?
        private var sentReturnLeg: ReturnLeg?
        var owner = false
        private var sentRecording: Bool?, sentNight: Bool?, sentUnits: String?, sentSettings: String?
        func sendState(_ web: WKWebView) {
            guard !web.isLoading, sameOrigin(web.url) else { return }
            if sentRecording != recording || sentWatch != watch || sentReturnLeg != returnLeg {
                sentReturnLeg = returnLeg
                sentRecording = recording; sentWatch = watch
                let data = isAppBound(server) ? watch.flatMap { try? JSONEncoder().encode($0) } : nil
                let legData = isAppBound(server) ? returnLeg.flatMap { try? JSONEncoder().encode($0) } : nil
                let leg = legData.flatMap { String(data: $0, encoding: .utf8) } ?? "null"
                let peer = data.flatMap { String(data: $0, encoding: .utf8) } ?? "null"
                web.evaluateJavaScript("window.dispatchEvent(new CustomEvent('recordingchange',{detail:{active:\(recording || data != nil),phone:\(recording),watch:\(peer),returnLeg:\(leg)}}))")
            }
            if sentNight != night { sentNight = night; web.evaluateJavaScript("window.dispatchEvent(new CustomEvent('nightchange',{detail:{on:\(night)}}))") }
            // The units choice (null: none yet, the planner sends its own) and the iPhone's measurement system, for Auto.
            let choice = units.flatMap { UnitsChoice.choices.contains($0) ? "'\($0)'" : nil } ?? "null", unitsState = choice + "/" + UnitsChoice.device
            // The app's own settings, shown on the planner's Settings page.
            let defaults = UserDefaults.standard
            let settings = "{owner:\(owner),watchTheme:'\(defaults.string(forKey: Wireframe.Palette.key) ?? "auto")',watchSaver:\(defaults.object(forKey: WatchPreferences.saverKey) as? Bool ?? true),askBeforeRemoving:\(!defaults.bool(forKey: "removeWithoutAsking"))}"
            if sentSettings != settings {
                sentSettings = settings
                // The app-bound planner owns the visible Settings page when the map is online.
                web.evaluateJavaScript("""
                (() => {
                    const settings = \(settings);
                    window.dispatchEvent(new CustomEvent('appsettings',{detail:settings}));
                    const row = document.getElementById('ios-members');
                    if (!settings.owner) { row?.remove(); return; }
                    const group = document.querySelector('#app-section .set-group');
                    if (!group || row) return;
                    const button = document.createElement('button');
                    button.id = 'ios-members'; button.type = 'button'; button.className = 'set-row';
                    button.innerHTML = '<span class="set-label">Members</span><span class="set-chev" aria-hidden="true">›</span>';
                    button.onclick = () => window.webkit.messageHandlers.routecrafter.postMessage({type:'members'});
                    group.append(button);
                })()
                """)
            }
            if sentUnits != unitsState { sentUnits = unitsState; web.evaluateJavaScript("window.dispatchEvent(new CustomEvent('appunits',{detail:{choice:\(choice),device:'\(UnitsChoice.device)'}}))") }
            MainActor.assumeIsolated { sendRecording(web, heartbeat: false) }
        }
        // ---- Live group ----
        weak var recorder: Recorder?
        private var sentPhase: String?
        private var recordingTimer: Timer?
        private var scanner: GroupCodeScanner?
        /// native-recording {phase, distance, elevation, pace, heartRate} on every phase change, and every 5 s while
        /// recording (only while the app is open: a backgrounded web view is suspended).
        @MainActor func sendRecording(_ web: WKWebView, heartbeat: Bool) {
            guard !web.isLoading, sameOrigin(web.url), let recorder else { return }
            let detail = recorder.groupDetail
            guard detail.phase != sentPhase || (heartbeat && detail.phase == "running") else { return }
            let started = sentPhase == "idle" && detail.phase != "idle"
            sentPhase = detail.phase
            web.evaluateJavaScript("window.dispatchEvent(new CustomEvent('native-recording',{detail:\(detail.json)}))")
            // Recording just started: commands skipped while nothing recorded can apply now, so ask for the group's state.
            if started, sameOrigin(web.url) { web.evaluateJavaScript("window.dispatchEvent(new Event('group-resync'))") }
        }
        func stopRecordingUpdates() { recordingTimer?.invalidate(); recordingTimer = nil }
        private func startRecordingUpdates() {
            guard recordingTimer == nil else { return }
            recordingTimer = Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { [weak self] _ in
                MainActor.assumeIsolated {
                    guard let self, let web = self.web, UIApplication.shared.applicationState == .active else { return }
                    self.sendRecording(web, heartbeat: true)
                }
            }
        }
        /// The planner's "Scan to join": a native camera sheet; the token goes back as a 'group-join' event.
        @MainActor private func scanGroupCode(_ web: WKWebView) {
            guard let base = URL(string: server), scanner == nil else { return }
            GroupCodeScanner.requestCamera { [weak self, weak web] in
                guard let self, let web else { return }
                let scanner = GroupCodeScanner(server: base, found: { [weak self, weak web] token in
                    guard let web, self?.sameOrigin(web.url) == true else { return }
                    web.evaluateJavaScript("window.dispatchEvent(new CustomEvent('group-join',{detail:{token:'\(token)'}}))")
                }, closed: { [weak self] in self?.scanner = nil })
                switch scanner.controller() {
                case .success(let controller):
                    self.scanner = scanner
                    self.present(controller, from: web) { self.scanner = nil }  // over whatever is showing (present() finds the top)
                    scanner.start()
                case .failure(let reason):
                    self.showAlert(reason.localizedDescription, over: web)
                }
            }
        }
        private func showAlert(_ text: String, over web: WKWebView) {
            let alert = UIAlertController(title: nil, message: text, preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: "OK", style: .default))
            present(alert, from: web) {}
        }
        var pendingPage: String?
        func applyPage(_ webView: WKWebView) { guard let page = pendingPage, sameOrigin(webView.url) else { return }; pendingPage = nil; webView.evaluateJavaScript("location.hash='\(page)'") }
        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            guard sameOrigin(webView.url) else { return }
            applyPage(webView); sendState(webView); MainActor.assumeIsolated { applyOpenGroup(webView) }
            guard navigation !== offlineNavigation, isPlannerPage(webView.url) else { return }
            webView.evaluateJavaScript("window.firstMap?.pending === false") { [weak self] value, _ in
                guard let self, self.committedNavigation === navigation, value as? Bool == true else { return }
                self.ready()
            }
        }
        // iOS can end the web content process under memory pressure (3D terrain is heavy): reload instead of a blank map.
        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { load(webView) }

        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
            guard let body = message.body as? [String: Any] else { return }
            // Group control and the camera only for the server's own page, never a frame inside it.
            if ["loading", "plannerFailed"].contains(body["type"] as? String ?? "") { return }
            if ["members", "accountChanged", "googleSignOut", "googleSessionEnded", "ready", "permitWatch", "appearance", "night", "serverStatus", "groupCommand", "groupInterval", "groupSOS", "groupSOSCancel", "groupJoined", "groupLeft", "groupSignal", "scanQR"].contains(body["type"] as? String ?? "") {
                let origin = message.frameInfo.securityOrigin
                var parts = URLComponents(); parts.scheme = origin.protocol; parts.host = origin.host; if origin.port != 0 { parts.port = origin.port }
                guard message.frameInfo.isMainFrame, sameOrigin(parts.url) else { return }
                if body["type"] as? String == "scanQR", let web = message.webView { MainActor.assumeIsolated { scanGroupCode(web) }; return }
            }
            if body["type"] as? String == "ready" { ready(); return }
            onMessage(body)
        }

        private func present(_ controller: UIViewController, from webView: WKWebView, fallback: () -> Void) {
            guard var top = webView.window?.rootViewController else { fallback(); return }
            while let next = top.presentedViewController { top = next }
            if let popover = controller.popoverPresentationController { popover.sourceView = webView; popover.sourceRect = CGRect(x: webView.bounds.midX, y: webView.bounds.maxY - 80, width: 1, height: 1) }
            top.present(controller, animated: true)
        }
        // Without a UI delegate, WKWebView answers every confirm() with "Cancel" and drops alert(),
        // so Delete, unsaved-change and conflict prompts in the planner would silently do nothing.
        func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
            let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler() })
            present(alert, from: webView, fallback: completionHandler)
        }
        func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
            let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in completionHandler(false) })
            alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler(true) })
            present(alert, from: webView) { completionHandler(false) }
        }
        // Map attribution and provider links open in Safari instead of replacing the planner.
        func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
            if let url = navigationAction.request.url { UIApplication.shared.open(url) }
            return nil
        }

        // GPX/KML/GeoJSON exports are blob downloads: save to a temporary file, then offer the share sheet.
        func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, preferences: WKWebpagePreferences, decisionHandler: @escaping (WKNavigationActionPolicy, WKWebpagePreferences) -> Void) {
            if navigationAction.targetFrame?.isMainFrame == true, let url = navigationAction.request.url,
               PublicSignIn.matches(url), sameOrigin(url), ["/welcome", "/auth/google/start"].contains(url.path) {
                onMessage(["type": "googleSessionEnded"]); decisionHandler(.cancel, preferences); return
            }
            if navigationAction.shouldPerformDownload { decisionHandler(.download, preferences); return }
            // The planner's main frame stays on the server's own origin (scheme, host and port); other pages open in Safari.
            if navigationAction.targetFrame?.isMainFrame == true, let url = navigationAction.request.url, url.host != nil, !sameOrigin(url), ["http", "https"].contains(url.scheme ?? "") {
                UIApplication.shared.open(url); decisionHandler(.cancel, preferences); return
            }
            decisionHandler(.allow, preferences)
        }
        func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
            if let response = navigationResponse.response as? HTTPURLResponse,
               response.statusCode == 401 || (navigationResponse.isForMainFrame && response.url?.path == "/welcome"),
               PublicSignIn.matches(response.url), sameOrigin(response.url) {
                onMessage(["type": "googleSessionEnded"]); decisionHandler(.cancel); return
            }
            // A proxy's error page (502 while the server restarts) is a failed load: reloaded once the server answers.
            if navigationResponse.isForMainFrame, let http = navigationResponse.response as? HTTPURLResponse, http.statusCode >= 500 { onMessage(["type": "plannerFailed"]) }
            decisionHandler(navigationResponse.canShowMIMEType ? .allow : .download)
        }
        func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) { download.delegate = self }
        func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) { download.delegate = self }
        func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
            let name = suggestedFilename.replacingOccurrences(of: "/", with: "-")
            let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
            do { try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true) } catch { completionHandler(nil); return }
            let url = folder.appendingPathComponent(name.isEmpty ? "route-crafter-export" : name)
            downloads[ObjectIdentifier(download)] = url
            completionHandler(url)
        }
        func downloadDidFinish(_ download: WKDownload) {
            guard let url = downloads.removeValue(forKey: ObjectIdentifier(download)), let web = download.webView else { return }
            present(UIActivityViewController(activityItems: [url], applicationActivities: nil), from: web) {}
        }
        func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
            downloads.removeValue(forKey: ObjectIdentifier(download))
            if let web = download.webView { showAlert("Export failed: \(error.localizedDescription)", over: web) }
        }

        // A blank white screen helps nobody on the trail: explain and offer a retry.
        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { showOffline(webView, error) }
        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { if (error as NSError).code != NSURLErrorCancelled { showOffline(webView, error) } }
        private func showOffline(_ webView: WKWebView, _ error: Error) {
            guard (error as NSError).code != NSURLErrorCancelled, (error as NSError).code != 102 else { return }
            onMessage(["type": "plannerFailed"])
            let nightStyle = night ? "<style>body{background:#000;color:#f0361f}button{background:#2a0606;color:#f0361f}</style>" : ""
            let html = """
            <!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><style>body{font:17px -apple-system;background:#0d1f1a;color:#e8efe0;display:grid;place-items:center;height:100vh;margin:0;text-align:center;padding:0 28px}button{font:600 17px -apple-system;background:#deef91;color:#173e36;border:0;border-radius:14px;padding:14px 26px;margin-top:18px}</style>
            \(nightStyle)
            <div><nav><button onclick="openTab('record')">Record</button>
            <button onclick="openTab('activities')">Activities</button>
            <button onclick="openTab('routes')">Saved routes</button>
            <button onclick="openTab('settings')">Settings</button></nav></div>
            <script>function openTab(tab){webkit.messageHandlers.routecrafter.postMessage({type:'tab',tab:tab})}</script>
            """
            // Based on the server's address so it counts as an app-bound page: its buttons keep working
            // (App-Bound Domains turns script message handlers off on other pages).
            offlineNavigation = webView.loadHTMLString(html, baseURL: URL(string: server))
        }
    }
}

enum HikeUnits {
    static func distanceText(_ metres: Double) -> String { Units.long(metres) }
    static func elevationText(_ metres: Double) -> String { Units.height(metres) }
}

enum LiveStats {
    /// GPS altitude jitters by metres: count a rise only once it passes 3 m, as the planner's profiles do.
    static func climb(_ altitudes: [Double]) -> Double {
        var counter = ClimbCounter()
        altitudes.forEach { counter.add($0) }
        return counter.total
    }
}

// The planner's colours, so native screens look like the same app.
// The action that returns a native screen to the map; nil where the native tab bar is kept (no planner bridge).
private struct BackToMapKey: EnvironmentKey { static let defaultValue: (() -> Void)? = nil }
extension EnvironmentValues { var backToMap: (() -> Void)? { get { self[BackToMapKey.self] } set { self[BackToMapKey.self] = newValue } } }
private struct BackToMap: ViewModifier {
    @Environment(\.backToMap) private var back
    func body(content: Content) -> some View {
        content.toolbar(back == nil ? .visible : .hidden, for: .tabBar).toolbar {
            if let back { ToolbarItem(placement: .navigation) { Button(action: back) { Label("Map", systemImage: "chevron.backward") }.labelStyle(.titleAndIcon) } }
        }
    }
}
extension View { func backToMap() -> some View { modifier(BackToMap()) } }
extension Color {
    static let pine = Color(red: 0x17 / 255, green: 0x3e / 255, blue: 0x36 / 255)
    /// Start and Save: the app's pine green, brighter in dark mode so it reads on dark glass.
    static let go = Color(uiColor: UIColor { $0.userInterfaceStyle == .dark ? UIColor(red: 0.45, green: 0.80, blue: 0.55, alpha: 1) : UIColor(red: 0x2e / 255, green: 0x7d / 255, blue: 0x4f / 255, alpha: 1) })
    /// Buttons and links: pine green, lighter in dark mode so text in that color reads on black.
    static let appTint = Color(uiColor: UIColor { $0.userInterfaceStyle == .dark ? UIColor(red: 0.55, green: 0.82, blue: 0.64, alpha: 1) : UIColor(red: 0.12, green: 0.29, blue: 0.23, alpha: 1) })
    static let paper = Color(uiColor: UIColor { traits in
        traits.userInterfaceStyle == .dark ? .systemGroupedBackground : UIColor(red: 0xf9 / 255, green: 0xfa / 255, blue: 0xf6 / 255, alpha: 1)
    })
}
/// A saved route as a GPX file for the share sheet (built only when shared).
struct GPXFile: Transferable {
    let route: RouteDocument
    static var transferRepresentation: some TransferRepresentation {
        DataRepresentation(exportedContentType: UTType(filenameExtension: "gpx") ?? .xml) { file in Data(file.gpx.utf8) }
            .suggestedFileName { $0.fileName }
    }
    var fileName: String { (route.name.components(separatedBy: CharacterSet(charactersIn: "/\\:*?\"<>|")).joined(separator: "-").trimmingCharacters(in: .whitespaces).prefix(80)) + ".gpx" }
    var gpx: String {
        func esc(_ s: String) -> String { s.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;").replacingOccurrences(of: ">", with: "&gt;").replacingOccurrences(of: "\"", with: "&quot;") }
        let waypoints = route.checkpoints.map { "<wpt lat=\"\($0.lat)\" lon=\"\($0.lng)\"><name>\(esc($0.name))</name></wpt>" }.joined()
        let points = route.points.map { p in "<trkpt lat=\"\(p.lat)\" lon=\"\(p.lng)\">" + (p.altitude.map { "<ele>\($0)</ele>" } ?? "") + (p.time.map { "<time>\(esc($0))</time>" } ?? "") + "</trkpt>" }.joined()
        return "<?xml version=\"1.0\" encoding=\"UTF-8\"?><gpx version=\"1.1\" creator=\"Route Crafter\" xmlns=\"http://www.topografix.com/GPX/1/1\">\(waypoints)<trk><name>\(esc(route.name))</name><trkseg>\(points)</trkseg></trk></gpx>"
    }
}

/// Finishing in a live group: leave it too (the default), or stay in it.
struct FinishGroupQuestion: ViewModifier {
    @Binding var isPresented: Bool
    let finish: (_ leaveGroup: Bool) -> Void
    func body(content: Content) -> some View {
        content.confirmationDialog("Leave the group too?", isPresented: $isPresented, titleVisibility: .visible) {
            Button("Finish and leave the group") { finish(true) }
            Button("Finish, stay in the group") { finish(false) }
            Button("Cancel", role: .cancel) {}
        } message: { Text("Leaving stops sharing your position.") }
    }
}

/// Routine feedback shown briefly at the top, above every other overlay.
private struct NoticeBanner: ViewModifier {
    @EnvironmentObject var store: Store
    let reduceMotion: Bool
    func body(content: Content) -> some View {
        content
        .safeAreaInset(edge: .top, spacing: 0) {
            if let notice = store.notice {
                Text(notice.text).font(.subheadline.weight(.medium)).multilineTextAlignment(.center)
                    .padding(.horizontal, 18).padding(.vertical, 10).background(.regularMaterial, in: Capsule())
                    .padding(.vertical, 4).padding(.horizontal).allowsHitTesting(false)
                    .transition(.move(edge: .top).combined(with: .opacity))
                    .task(id: notice.id) {
                        UIAccessibility.post(notification: .announcement, argument: notice.text)
                        do { try await Task.sleep(for: .seconds(4)) } catch { return }
                        if store.notice?.id == notice.id { store.notice = nil }
                    }
            }
        }
        .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: store.notice?.id)
    }
}
