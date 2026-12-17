import Foundation
import HealthKit
import CoreLocation

@MainActor final class HealthBridge: ObservableObject {
    private static let readKey = "hasReadHealthTrack"
    var hasReadHikes: Bool { UserDefaults.standard.bool(forKey: Self.readKey) }
    private let health = HKHealthStore()
    private var saving = Set<String>()
    private let routeType = HKSeriesType.workoutRoute()
    func authorize() async throws {
        guard HKHealthStore.isHealthDataAvailable() else { throw AppError.message("Apple Health is unavailable on this device.") }
        try await health.requestAuthorization(toShare: [HKObjectType.workoutType(), routeType, HKQuantityType(.distanceWalkingRunning)], read: [HKObjectType.workoutType(), routeType])
    }
    func save(_ hike: RouteDocument, store: Store) async throws {
        store.beginOperation()
        defer { store.endOperation() }
        guard !store.healthSaved.contains(hike.id), hike.source == "ios" else { return }
        guard saving.insert(hike.id).inserted else { throw AppError.message("Save in progress") }
        defer { saving.remove(hike.id) }
        let link = RecordingLink.shared
        if let id = hike.workoutSessionUUID, link.watchHealth(for: id) == .saved {
            store.healthSaved.insert(hike.id); try store.persist(); return
        }
        guard let start = hike.startedAt.flatMap({ TrackTime.parse($0) }), let end = hike.endedAt.flatMap({ TrackTime.parse($0) }), hike.points.count >= 2 else { throw AppError.message("Finish recording before saving to Health.") }
        try await authorize()
        // requestAuthorization succeeds even when the user declines, so check write access explicitly.
        guard health.authorizationStatus(for: .workoutType()) == .sharingAuthorized, health.authorizationStatus(for: routeType) == .sharingAuthorized else {
            throw AppError.message("Allow workouts and routes in Settings › Health")
        }
        // Check the stable metadata ID before creating a workout, including after an interrupted save.
        var identities = [HKQuery.predicateForObjects(withMetadataKey: "RouteCrafterID", allowedValues: [hike.id])]
        if let session = hike.workoutSessionUUID {
            identities.append(HKQuery.predicateForObjects(withMetadataKey: WatchMetadata.session, allowedValues: [session.uuidString]))
        }
        let predicate = NSCompoundPredicate(orPredicateWithSubpredicates: identities)
        let existing: [HKWorkout] = try await samples(type: .workoutType(), predicate: predicate)
        if let id = hike.workoutSessionUUID {
            switch link.watchHealth(for: id) {
            case .saved: store.healthSaved.insert(hike.id); try store.persist(); return
            case .failed, .needsRoute: throw AppError.message("Finish saving on your Watch")
            case .recording, .saving: throw AppError.message("Waiting for Watch workout")
            case nil:
                if link.remote?.sessions.contains(id) == true ||
                    (hike.watchRecordsHealth == true && Date().timeIntervalSince(end) < 120) {
                    throw AppError.message("Waiting for Apple Watch")
                }
            case .released: break
            }
        }
        if let workout = existing.first {
            let routes: [HKWorkoutRoute] = try await samples(type: routeType, predicate: HKQuery.predicateForObjects(from: workout))
            if routes.isEmpty {
                // Only a confirmed release of the Watch backup hands its empty route to the phone.
                let released = hike.workoutSessionUUID.flatMap(link.watchHealth(for:)) == .released
                guard workout.metadata?["RouteCrafterID"] as? String == hike.id || released else {
                    throw AppError.message("Waiting for Watch route")
                }
                try await saveRoute(store.withElevation(hike), workout: workout)
            }
        } else {
            let hike = try await store.withElevation(hike)
            let config = HKWorkoutConfiguration(); config.activityType = .hiking; config.locationType = .outdoor
            let builder = HKWorkoutBuilder(healthStore: health, configuration: config, device: .local())
            try await builder.beginCollection(at: start)
            var metadata = Self.metadata(for: hike)
            // Weather and Humidity, as Fitness shows them, from where the hike started.
            if let weather = store.weather(for: hike.id) {
                metadata[HKMetadataKeyWeatherTemperature] = HKQuantity(unit: .degreeCelsius(), doubleValue: weather.celsius)
                if let h = weather.humidity { metadata[HKMetadataKeyWeatherHumidity] = HKQuantity(unit: .percent(), doubleValue: h / 100) }
            }
            try await builder.addMetadata(metadata)
            let events = Self.pauseEvents(hike)
            if !events.isEmpty { try await builder.addWorkoutEvents(events) }
            let samples = hike.workoutTrack.intervals.filter { $0.metres > 0 }.map { leg in
                HKQuantitySample(type: HKQuantityType(.distanceWalkingRunning), quantity: HKQuantity(unit: .meter(), doubleValue: leg.metres), start: leg.start, end: leg.end)
            }
            if !samples.isEmpty { try await builder.addSamples(samples) }
            try await builder.endCollection(at: end)
            guard let workout = try await builder.finishWorkout() else { throw AppError.message("Health did not return a workout.") }
            try await saveRoute(hike, workout: workout)
        }
        store.healthSaved.insert(hike.id); try store.persist()
    }
    /// Workout pauses are paired instant events, clipped to this workout's collection window.
    nonisolated static func pauseEvents(_ hike: RouteDocument) -> [HKWorkoutEvent] {
        guard let start = hike.startedAt.flatMap(TrackTime.parse), let end = hike.endedAt.flatMap(TrackTime.parse) else { return [] }
        return (hike.pauses ?? []).flatMap { pause -> [HKWorkoutEvent] in
            guard let from = TrackTime.parse(pause.from), let to = TrackTime.parse(pause.to),
                  max(start, from) < min(end, to) else { return [] }
            return [HKWorkoutEvent(type: .pause, dateInterval: DateInterval(start: max(start, from), duration: 0), metadata: nil),
                    HKWorkoutEvent(type: .resume, dateInterval: DateInterval(start: min(end, to), duration: 0), metadata: nil)]
        }
    }
    /// HealthKit expects a length quantity for cumulative ascent.
    nonisolated static func metadata(for hike: RouteDocument) -> [String: Any] {
        var metadata: [String: Any] = ["RouteCrafterID": hike.id, HKMetadataKeyWorkoutBrandName: "Route Crafter", HKMetadataKeySyncIdentifier: "route-crafter-" + (hike.workoutSessionUUID?.uuidString ?? hike.id), HKMetadataKeySyncVersion: 1]
        metadata[WatchMetadata.session] = hike.workoutSessionUUID?.uuidString
        metadata[WatchMetadata.elevationSource] = hike.elevationSource ?? "terrain"
        metadata[HKMetadataKeyElevationAscended] = HKQuantity(unit: .meter(), doubleValue: hike.workoutTrack.walked.climb.total)
        return metadata
    }
    /// A measured route supplies the distance. Summary-only workouts can use their Health total.
    nonisolated static func importedDistance(total: Double?, points: [RoutePoint], pauses: [Pause]) -> Double {
        guard points.count >= 2 else { return total ?? 0 }
        return RouteDocument(id: "", name: "", points: points).trackDistance(with: pauses)
    }
    private func saveRoute(_ hike: RouteDocument, workout: HKWorkout) async throws {
        let builder = HKWorkoutRouteBuilder(healthStore: health, device: .local())
        // Only what the iPhone recorded goes to Health: a filled-in (assumed) stretch is a guess, not a measurement.
        let recorded = hike.recordedPoints.map { original in
            var point = original
            if hike.elevationSource != "barometer" { point.altitude = point.terrainAltitude }
            return point
        }
        for offset in stride(from: 0, to: recorded.count, by: 500) { try await builder.insertRouteData(Array(recorded[offset..<min(offset+500,recorded.count)]).map(\.location)) }
        _ = try await builder.finishRoute(with: workout, metadata: ["RouteCrafterID": hike.id])
    }
    private func samples<T: HKSample>(type: HKSampleType, predicate: NSPredicate, limit: Int = HKObjectQueryNoLimit) async throws -> [T] {
        try await withCheckedThrowingContinuation { continuation in
            let query = HKSampleQuery(sampleType: type, predicate: predicate, limit: limit, sortDescriptors: [NSSortDescriptor(key: HKSampleSortIdentifierStartDate, ascending: false)]) { _, samples, error in
                if let error { continuation.resume(throwing: error) } else { continuation.resume(returning: samples as? [T] ?? []) }
            }
            health.execute(query)
        }
    }
    private func locations(_ route: HKWorkoutRoute) async throws -> [CLLocation] {
        try await withCheckedThrowingContinuation { continuation in
            var all: [CLLocation] = []
            let query = HKWorkoutRouteQuery(route: route) { _, locations, done, error in
                if let error { continuation.resume(throwing: error); return }
                all.append(contentsOf: locations ?? [])
                if done { continuation.resume(returning: all) }
            }
            health.execute(query)
        }
    }
    /// Hikes and walks recorded with a GPS route (Apple Watch Workout app, or any app writing to Health): the newest
    /// 100 of each, so frequent walks cannot crowd out hikes. Indoor walks have no route and are skipped. Pauses
    /// (Pause/Resume, auto-pause, and gaps between the workout's route segments) are kept, and GPS fixes logged during a
    /// pause are dropped, so a drive or a stop is never drawn, measured or played back as walking.
    /// Workouts imported once are remembered (per account), so one you delete here is not imported again.
    func importHikes(store: Store, recorder: Recorder, watchSessions: [String]? = nil) async throws -> Int {
        let owner = store.account, server = store.server
        if let notice = recorder.recoveryNotice { throw AppError.message(notice) }
        if watchSessions == nil { try await authorize() }
        else { try await health.requestAuthorization(toShare: [], read: [.workoutType(), routeType]) }
        let workouts: [HKWorkout]
        if let watchSessions {
            workouts = try await samples(type: .workoutType(), predicate: HKQuery.predicateForObjects(
                withMetadataKey: WatchMetadata.session, allowedValues: watchSessions))
        } else {
            let hikes: [HKWorkout] = try await samples(type: .workoutType(), predicate: HKQuery.predicateForWorkouts(with: .hiking), limit: 100)
            let walks: [HKWorkout] = try await samples(type: .workoutType(), predicate: HKQuery.predicateForWorkouts(with: .walking), limit: 100)
            workouts = hikes + walks
        }
        func checkAccount() throws {
            try Task.checkCancellation()
            guard store.account == owner, store.server == server else { throw AppError.message("Account changed during import") }
        }
        try checkAccount()
        let doneKey = "healthImported-\(owner ?? "")"
        var done = Set(UserDefaults.standard.stringArray(forKey: doneKey) ?? [])
        // A workout can be visible even when its GPS route is private. Past local imports prove route access.
        if !hasReadHikes, !done.isEmpty {
            UserDefaults.standard.set(true, forKey: Self.readKey)
        }
        if watchSessions == nil {
            let visible = workouts.map { "health-" + $0.uuid.uuidString } + store.hikes.map(\.id)
            done.formIntersection(visible)
            UserDefaults.standard.set(Array(done), forKey: doneKey)
        }
        func imported(_ id: String) {
            done.insert(id)
            // Another query may have completed during a HealthKit await.
            var current = Set(UserDefaults.standard.stringArray(forKey: doneKey) ?? [])
            current.insert(id)
            UserDefaults.standard.set(Array(current), forKey: doneKey)
            store.completedWatchImport(id)
        }
        let formatter = TrackTime.fractional
        func incompletePhone(_ session: UUID?, alias: UUID?, start: Date, end: Date) -> RouteDocument? {
            guard let session else { return nil }
            let ids = Set([session, alias].compactMap { $0 })
            return store.hikes.first { phone in
                guard phone.source == "ios", [phone.workoutSessionUUID, UUID(uuidString: phone.id)].compactMap({ $0 }).contains(where: ids.contains),
                      let phoneEnd = phone.endedAt.flatMap(TrackTime.parse),
                      phone.recordedBy == nil || phone.recordedBy == owner else { return false }
                // Only a phone copy that is known to be partial (joined late, lost location) or has no track. A start or end
                // time off by seconds is normal for every paired hike and must never rewrite one already uploaded.
                _ = phoneEnd
                return phone.needsWatchTrack == true || phone.points.count < 2
            }
        }
        var count = 0, overlapping = 0
        for workout in workouts.sorted(by: { $0.startDate > $1.startDate }) {
            try checkAccount()
            let workoutSession = (workout.metadata?[WatchMetadata.session] as? String).flatMap(UUID.init(uuidString:))
            let alias = (workout.metadata?[WatchMetadata.phoneSession] as? String).flatMap(UUID.init(uuidString:))
            let legacyID = "health-" + workout.uuid.uuidString
            let lookupID = workoutSession?.uuidString ?? legacyID
            if store.previouslyRemoved(lookupID) || store.previouslyRemoved(legacyID) { store.completedWatchImport(lookupID); continue }
            if let active = recorder.recordingState, [workoutSession, alias].compactMap({ $0 }).contains(where: active.sessions.contains) { continue }
            if done.contains(legacyID) || store.hikes.contains(where: { $0.id == legacyID }) { store.completedWatchImport(lookupID); continue }
            if done.contains(lookupID), !store.hikes.contains(where: { $0.source == "ios" && $0.workoutSessionUUID == workoutSession && workoutSession != nil }) {
                store.completedWatchImport(lookupID); continue
            }
            let segments: [HKWorkoutRoute] = try await samples(type: routeType, predicate: HKQuery.predicateForObjects(from: workout))
            // A Watch backup can repair the existing phone workout for this session.
            var parts: [[CLLocation]] = []
            let complete = segments.first { $0.metadata?[WatchMetadata.recoveredRoute] is String }
            if workout.metadata?["RouteCrafterID"] != nil && complete == nil { continue }
            let session = (complete?.metadata?[WatchMetadata.session] as? String).flatMap(UUID.init(uuidString:)) ?? workoutSession
            let id = session?.uuidString ?? legacyID
            for route in complete.map({ [$0] }) ?? segments { let part = try await locations(route).sorted { $0.timestamp < $1.timestamp }; if !part.isEmpty { parts.append(part) } }
            parts.sort { $0[0].timestamp < $1[0].timestamp }
            // Route samples can overlap: order every fix by time.
            let all = parts.flatMap { $0 }.sorted { $0.timestamp < $1.timestamp }
            guard all.count >= 2 else { continue }
            if let expected = workout.metadata?[WatchMetadata.fixCount] as? Int,
               Set(all.map(\.timestamp)).count < expected { continue }
            let start = min(workout.startDate, all[0].timestamp), end = max(workout.endDate, all[all.count - 1].timestamp)
            let paused = Self.pauses(workout.workoutEvents ?? [], parts: parts, start: start, end: end)
            let points = all.filter { fix in !paused.contains { $0.start < fix.timestamp && fix.timestamp < $0.end } }
            guard points.count >= 2 else { continue }
            if !hasReadHikes { UserDefaults.standard.set(true, forKey: Self.readKey) }
            let watch = workout.device?.model == "Watch" || workout.sourceRevision.source.bundleIdentifier.lowercased().contains("watch")
            let kind = workout.workoutActivityType == .walking ? "walk" : "hike"
            // Recorded with Route Crafter on the Watch while following a route: named after it and linked to it.
            let followed = workout.metadata?[WatchMetadata.routeName] as? String
            var hike = RouteDocument(id: id, name: followed ?? "\(watch ? "Apple Watch" : "Health") \(kind) · \(workout.startDate.formatted(date: .abbreviated, time: .omitted))", points: points.map { RoutePoint(lat: $0.coordinate.latitude, lng: $0.coordinate.longitude, altitude: $0.verticalAccuracy >= 0 ? $0.altitude : nil, time: formatter.string(from: $0.timestamp), speed: $0.speed, accuracy: $0.horizontalAccuracy) }, startedAt: formatter.string(from: start), endedAt: formatter.string(from: end), source: "healthkit", pauses: paused.map { Pause(from: formatter.string(from: $0.start), to: formatter.string(from: $0.end)) }.nilIfEmpty)
            let origin = workout.metadata?[WatchMetadata.elevationSource] as? String
            hike.elevationSource = origin == "barometer" ? "barometer" : "terrain"
            if origin == "terrain" {
                for i in hike.points.indices { hike.points[i].terrainAltitude = hike.points[i].altitude }
            }
            hike.distance = Self.importedDistance(total: workout.totalDistance?.doubleValue(for: .meter()), points: hike.points, pauses: hike.pauses ?? [])
            if let routeId = workout.metadata?[WatchMetadata.routeId] as? String, store.routes.contains(where: { $0.id == routeId && $0.sharedBy == nil }) { hike.routeId = routeId }
            try checkAccount()
            let sessionIDs = Set([session, alias, workoutSession].compactMap { $0 })
            if store.previouslyRemoved(legacyID) || sessionIDs.contains(where: { store.previouslyRemoved($0.uuidString) }) {
                store.completedWatchImport(lookupID); continue
            }
            if let session {
                if let active = recorder.recordingState, !sessionIDs.isDisjoint(with: active.sessions) { continue }
                RecordingLink.shared.confirmHealthSave(session)
                hike.workoutSessionUUID = session
                hike.recordedBy = owner
                hike.pendingUploadServer = store.watchImports[lookupID] ?? store.recordingServer
            }
            if let phone = incompletePhone(session, alias: alias ?? workoutSession, start: start, end: end) {
                hike = phone.completingTrack(with: hike)
                // Only send an older phone copy back to its original destination.
                hike.pendingUploadServer = phone.pendingUploadServer ?? (store.synced.contains(phone.id) ? store.recordingServer : store.watchImports[lookupID])
                try store.add(hike)
                store.finished(hike, announce: false)
                imported(id); store.completedWatchImport(lookupID); count += 1
                continue
            }
            if store.hikes.contains(where: { $0.id == id }) || sessionIDs.contains(where: store.containsSession) {
                store.completedWatchImport(lookupID); continue
            }
            if session != nil {
                // Both devices can start and finish offline before exchanging identities.
                // Leave an ambiguous watch track in Health and eligible for a later import.
                let candidates = store.hikes + [recorder.active].compactMap { $0 }
                if candidates.contains(where: { phone in
                    guard phone.source == "ios", let began = phone.startedAt.flatMap(TrackTime.parse) else { return false }
                    return began < workout.endDate && (phone.endedAt.flatMap(TrackTime.parse) ?? Date()) > workout.startDate
                }) { overlapping += 1; continue }
            }
            try store.add(hike); imported(id); store.completedWatchImport(lookupID); count += 1
            if session != nil { store.finished(hike, announce: false) }
        }
        if overlapping > 0 {
            throw AppError.message("Imported \(count). Skipped \(overlapping) duplicates.")
        }
        return count
    }
    /// Paused intervals: the workout's pause/resume events, plus any gap of more than a few seconds between route
    /// segments. Manual pauses and auto-pauses are tracked separately (they can interleave) and their union is kept.
    /// Merged, ordered and kept inside the hike, as the server requires.
    nonisolated static func pauses(_ events: [HKWorkoutEvent], parts: [[CLLocation]], start: Date, end: Date) -> [DateInterval] {
        var spans: [DateInterval] = [], manual: Date?, motion: Date?
        func close(_ open: inout Date?, at time: Date) { if let from = open, time > from { spans.append(DateInterval(start: from, end: time)) }; open = nil }
        for event in events.sorted(by: { $0.dateInterval.start < $1.dateInterval.start }) {
            let time = event.dateInterval.start
            switch event.type {
            case .pause: if manual == nil { manual = time }
            case .resume: close(&manual, at: time)
            case .motionPaused: if motion == nil { motion = time }
            // Auto-pause flickers on and off for a second or two while walking slowly: not a stop, and it would split the line.
            case .motionResumed: if let from = motion, time.timeIntervalSince(from) < 10 { motion = nil } else { close(&motion, at: time) }
            default: break
            }
        }
        close(&manual, at: end); close(&motion, at: end)
        for (a, b) in zip(parts, parts.dropFirst()) {
            let from = a[a.count - 1].timestamp.addingTimeInterval(0.5), to = b[0].timestamp.addingTimeInterval(-0.5)
            if to.timeIntervalSince(from) > 3 { spans.append(DateInterval(start: from, end: to)) }
        }
        var merged: [DateInterval] = []
        for span in spans.sorted(by: { $0.start < $1.start }) {
            let s = max(span.start, start), e = min(span.end, end); guard e > s else { continue }
            if let last = merged.last, s <= last.end { merged[merged.count - 1] = DateInterval(start: last.start, end: max(last.end, e)) } else { merged.append(DateInterval(start: s, end: e)) }
        }
        return merged
    }
}
extension Array {
    /// nil for an empty array, so optional JSON fields stay absent.
    var nilIfEmpty: [Element]? { isEmpty ? nil : self }
}
