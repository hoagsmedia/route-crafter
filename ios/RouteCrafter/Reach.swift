import Foundation
import Network
import Darwin

/// Why the server can't be reached, as far as this phone can tell. The server's address is a Tailscale (100.x) one, so a
/// timeout looks the same with Tailscale off and with one bar of signal; the phone's own interfaces tell them apart.
enum Reach: Equatable {
    /// No network at all (airplane mode, no service).
    case noSignal
    /// A network, but no Tailscale tunnel on this phone.
    case tailscaleOff
    /// Tailscale is up and there is a network, but it's too weak (or the server is down): nothing for the user to fix.
    case weakSignal

    static func now() -> Reach {
        if !NetworkWatch.shared.online { return .noSignal }
        return tailscaleTunnelUp() ? .weakSignal : .tailscaleOff
    }

    var message: String {
        switch self {
        case .noSignal: return "No signal. Saved maps and recordings still work."
        case .tailscaleOff: return "Tailscale is off. Open it to connect."
        case .weakSignal: return "Weak signal. Offline maps still work."
        }
    }

    /// The banner's one line.
    var short: String {
        switch self {
        case .noSignal: return "No signal · offline maps work"
        case .tailscaleOff: return "Tailscale is off"
        case .weakSignal: return "Weak signal · offline maps work"
        }
    }

    /// Tailscale's tunnel is a utun interface holding this device's tailnet address (100.64.0.0/10). Only the utun
    /// interfaces count: some carriers hand out 100.64/10 addresses on cellular too.
    static func tailscaleTunnelUp() -> Bool {
        var list: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&list) == 0, let first = list else { return true }
        defer { freeifaddrs(list) }
        for entry in sequence(first: first, next: { $0.pointee.ifa_next }) {
            let item = entry.pointee
            guard let addr = item.ifa_addr, addr.pointee.sa_family == UInt8(AF_INET),
                  (Int32(item.ifa_flags) & IFF_UP) != 0,
                  String(cString: item.ifa_name).hasPrefix("utun") else { continue }
            let ip = addr.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { UInt32(bigEndian: $0.pointee.sin_addr.s_addr) }
            if ip >> 24 == 100 && (ip >> 22) & 0x3 == 1 { return true }
        }
        return false
    }
}

/// Whether the phone has any usable network path, kept current by the system.
final class NetworkWatch: @unchecked Sendable {
    static let shared = NetworkWatch()
    static let changed = Notification.Name("RouteCrafterNetworkChanged")
    static let reconnected = Notification.Name("RouteCrafterNetworkReconnected")
    private let monitor = NWPathMonitor()
    private let lock = NSLock()
    private var satisfied = true
    var online: Bool { lock.lock(); defer { lock.unlock() }; return satisfied }
    private init() {
        monitor.pathUpdateHandler = { [weak self] path in
            guard let self else { return }
            self.lock.lock()
            let wasOnline = self.satisfied
            self.satisfied = path.status == .satisfied
            self.lock.unlock()
            // VPN changes can leave the underlying Wi-Fi or cellular path satisfied.
            DispatchQueue.main.async { NotificationCenter.default.post(name: Self.changed, object: nil) }
            if !wasOnline, path.status == .satisfied {
                DispatchQueue.main.async { NotificationCenter.default.post(name: Self.reconnected, object: nil) }
            }
        }
        monitor.start(queue: DispatchQueue(label: "route-crafter.network-watch"))
    }
    /// Starts watching early, so the first answer is the system's rather than the optimistic default.
    static func start() { _ = shared }
}
