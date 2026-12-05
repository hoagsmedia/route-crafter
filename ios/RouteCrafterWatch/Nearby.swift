import CoreLocation

/// Where the Watch is now, asked for once whenever the start screen shows, so saved routes can be offered by distance.
/// A single fix: no GPS stays on while you are choosing.
@MainActor final class Nearby: NSObject, ObservableObject, CLLocationManagerDelegate {
    @Published private(set) var here: CLLocation?
    private let manager = CLLocationManager()
    private var awaitingAuthorization = false

    override init() { super.init(); manager.delegate = self; manager.desiredAccuracy = kCLLocationAccuracyHundredMeters }

    func refresh() {
        switch manager.authorizationStatus {
        case .notDetermined: awaitingAuthorization = true; manager.requestWhenInUseAuthorization()
        case .authorizedWhenInUse, .authorizedAlways: manager.requestLocation()
        default: break
        }
    }

    func cancel() {
        awaitingAuthorization = false
        manager.stopUpdatingLocation()
    }

    private var cache: (routes: [WatchRoute], fix: CLLocation, value: [(route: WatchRoute, distance: Double?)])?
    /// Metres from here to the nearest point of each route, nearest first (routes in the received order without a fix).
    /// Worked out once per route list and fix, not on every redraw of the start screen.
    func sorted(_ routes: [WatchRoute]) -> [(route: WatchRoute, distance: Double?)] {
        guard let here else { return routes.map { ($0, nil) } }
        if let cache, cache.fix === here, cache.routes == routes { return cache.value }
        let value = routes.map { route in (route: route, distance: RouteLine(route.coordinates)?.nearest(here.coordinate).distance) }
            .sorted { ($0.distance ?? .infinity) < ($1.distance ?? .infinity) }
        cache = (routes, here, value); return value
    }

    nonisolated func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        Task { @MainActor in
            guard self.awaitingAuthorization, self.manager.authorizationStatus != .notDetermined else { return }
            self.awaitingAuthorization = false; self.refresh()
        }
    }
    nonisolated func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard let fix = locations.last, fix.horizontalAccuracy >= 0, CLLocationCoordinate2DIsValid(fix.coordinate) else { return }
        Task { @MainActor in self.here = fix }
    }
    nonisolated func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {}
}
