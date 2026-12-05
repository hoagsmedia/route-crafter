import Foundation

/// Small, dated receipts. GPS tracks and library removals live in their own stores.
final class RecordingHistory {
    enum Health: String, Codable {
        case recording, saving, saved, needsRoute, failed, released
    }
    enum Terminal: String, Codable { case ended, discarded }
    private struct Entry: Codable {
        var health: Health?, healthAt: TimeInterval?
        var terminal: Terminal?, terminalAt: TimeInterval?
        var legacyDiscard: Bool?
    }
    private let defaults: UserDefaults
    private let key = "recordingHistory"
    private var entries: [UUID: Entry]
    private static let retention: TimeInterval = 30 * 86400
    private static let transient: TimeInterval = 6 * 3600
    init(defaults: UserDefaults = .standard, now: TimeInterval = Date().timeIntervalSince1970) {
        self.defaults = defaults
        entries = defaults.data(forKey: key).flatMap { try? JSONDecoder().decode([UUID: Entry].self, from: $0) } ?? [:]
        // Old receipts have no dates. Give durable ones one retention period and expire old busy flags.
        let terminals = defaults.dictionary(forKey: "recordingTerminals") as? [String: String] ?? [:]
        for (key, value) in terminals {
            guard let id = UUID(uuidString: key), let action = Terminal(rawValue: value) else { continue }
            entries[id, default: Entry()].terminal = action
            entries[id]?.terminalAt = now
            entries[id]?.legacyDiscard = action == .discarded
        }
        let oldHealth = defaults.dictionaryRepresentation().keys.filter { $0.hasPrefix("watchHealth-") }
        for key in oldHealth {
            guard let id = UUID(uuidString: String(key.dropFirst("watchHealth-".count))),
                  let value = defaults.string(forKey: key).flatMap(Health.init(rawValue:)) else { continue }
            entries[id, default: Entry()].health = value
            entries[id]?.healthAt = value == .recording || value == .saving ? now - Self.transient : now
        }
        prune(at: now)
        persist()
        defaults.removeObject(forKey: "recordingTerminals")
        for key in oldHealth { defaults.removeObject(forKey: key) }
    }

    private func persist() { defaults.set(try? JSONEncoder().encode(entries), forKey: key) }
    private func prune(at now: TimeInterval) {
        for (id, var entry) in entries {
            if (entry.terminalAt ?? 0) <= now - Self.retention { entry.terminal = nil; entry.terminalAt = nil }
            if (entry.healthAt ?? 0) <= now - Self.retention { entry.health = nil; entry.healthAt = nil }
            entries[id] = entry.terminal == nil && entry.health == nil ? nil : entry
        }
    }
    func health(_ id: UUID, at now: TimeInterval = Date().timeIntervalSince1970) -> Health? {
        guard let entry = entries[id], let value = entry.health, let date = entry.healthAt else { return nil }
        let age = value == .recording || value == .saving ? Self.transient : Self.retention
        return date > now - age ? value : nil
    }
    func wasLegacyDiscard(_ id: UUID) -> Bool { entries[id]?.legacyDiscard == true }
    func terminal(_ ids: [UUID], at now: TimeInterval = Date().timeIntervalSince1970) -> Terminal? {
        let actions = ids.compactMap { id -> Terminal? in
            guard let entry = entries[id], (entry.terminalAt ?? 0) > now - Self.retention else { return nil }
            if entry.terminal == .discarded, health(id, at: now) == .saved { return .ended }
            return entry.terminal
        }
        if actions.contains(.discarded), !ids.contains(where: { health($0, at: now) == .saved }) { return .discarded }
        return actions.isEmpty ? nil : .ended
    }
    func remember(_ action: Terminal, for ids: [UUID], updated: TimeInterval, now: TimeInterval = Date().timeIntervalSince1970) {
        guard updated > now - Self.retention else { return }
        prune(at: now)
        let saved = ids.contains { health($0, at: now) == .saved }
        for id in ids {
            var entry = entries[id] ?? Entry()
            if !saved && entry.terminal == .discarded && action == .ended { continue }
            entry.terminal = saved ? .ended : action
            entry.terminalAt = max(entry.terminalAt ?? 0, min(updated, now))
            entries[id] = entry
        }
        persist()
    }
    func remember(_ result: Health, for id: UUID, updated: TimeInterval, now: TimeInterval = Date().timeIntervalSince1970) {
        guard updated > now - Self.retention else { return }
        prune(at: now)
        let previous = entries[id]?.health
        if previous == .saved && result != .saved { return }
        if result != .saved {
            if updated < (entries[id]?.healthAt ?? 0) || previous == .released { return }
            if result == .recording && previous != nil && previous != .recording { return }
            if result == .saving && previous != nil && previous != .recording && previous != .saving { return }
        }
        entries[id, default: Entry()].health = result
        let date = min(updated, now)
        let previousDate = entries[id]?.healthAt ?? 0
        entries[id]?.healthAt = max(previousDate, date)
        if result == .saved && entries[id]?.terminal == .discarded {
            entries[id]?.terminal = .ended
            entries[id]?.terminalAt = min(updated, now)
        }
        persist()
    }
}
