import SwiftUI
import MapKit

/// A small map of a hike with its track drawn on it, so a list shows what each hike was at a glance.
/// Rendered once with MapKit's snapshotter, one at a time, and kept on disk (Caches) so a long list stays cheap.
struct HikeThumbnail: View {
    let hike: RouteDocument
    var size: CGFloat = 76, corner: CGFloat = 10
    @State private var image: UIImage?
    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: corner).fill(Color.appTint.opacity(0.08))
            if let image { Image(uiImage: image).resizable().scaledToFill() } else { Image(systemName: "map").foregroundStyle(.secondary) }
        }
        .frame(width: size, height: size).clipShape(RoundedRectangle(cornerRadius: corner))
        // A hairline edge, so a pale map does not melt into the white card.
        .overlay(RoundedRectangle(cornerRadius: corner).strokeBorder(Color.black.opacity(0.06), lineWidth: 1))
        .accessibilityHidden(true)
        .task(id: ThumbnailRenderer.key(for: hike)) { image = await ThumbnailRenderer.shared.image(for: hike) }
    }
}

actor ThumbnailRenderer {
    static let shared = ThumbnailRenderer()
    private let memory = NSCache<NSString, UIImage>()
    private static let folder: URL = {
        let url = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("HikeThumbnails", isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        return url
    }()
    /// Changes when the track does (a trim or an edit on the homelab), so a stale picture is never shown.
    static func key(for hike: RouteDocument) -> String {
        let safe = hike.id.map { $0.isLetter || $0.isNumber || $0 == "-" ? String($0) : "_" }.joined()
        // Plain numbers, not hashValue: Swift's string hashes change every launch, which would defeat the disk cache.
        let first = hike.points.first, last = hike.points.last
        let ends = [first?.lat, first?.lng, last?.lat, last?.lng].map { String(Int(($0 ?? 0) * 100_000)) }.joined(separator: "_")
        return "\(safe)-\(hike.points.count)-\(ends)-\(hike.assumed?.count ?? 0)"
    }
    @MainActor static func prune(keeping keys: Set<String>, before cutoff: Date) {
        let fm = FileManager.default
        guard let files = try? fm.contentsOfDirectory(at: folder, includingPropertiesForKeys: [.contentModificationDateKey]) else { return }
        for file in files where file.pathExtension == "png" {
            let key = file.deletingPathExtension().lastPathComponent
            if !keys.contains(key), let date = try? file.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate, date < cutoff {
                try? fm.removeItem(at: file)
            }
        }
    }
    func image(for hike: RouteDocument) async -> UIImage? {
        let key = Self.key(for: hike) as NSString
        if let hit = memory.object(forKey: key) { return hit }
        let file = Self.folder.appendingPathComponent("\(key).png")
        if let data = try? Data(contentsOf: file), let saved = UIImage(data: data) { memory.setObject(saved, forKey: key); return saved }
        // A row asking again while its picture is being drawn waits for that one instead of drawing it twice.
        if let running = inflight[key as String] { return await running.value }
        // Actors let other calls in while one awaits, so the queue is explicit: each render waits for the previous one.
        let previous = queue
        let job = Task<UIImage?, Never> { _ = await previous?.value; return await self.render(hike) }
        queue = Task { _ = await job.value }
        inflight[key as String] = job
        let made = await job.value
        inflight[key as String] = nil
        guard let made else { return nil }
        memory.setObject(made, forKey: key)
        if let png = made.pngData() { try? png.write(to: file, options: .atomic) }
        return made
    }
    private var inflight: [String: Task<UIImage?, Never>] = [:]
    private var queue: Task<Void, Never>?
    /// One snapshot at a time (image(for:) queues them), so scrolling 200 hikes never starts 200 map renders.
    private func render(_ hike: RouteDocument) async -> UIImage? {
        // A thinned copy of the track is plenty at this size.
        let every = max(1, hike.points.count / 300)
        let coords = hike.points.enumerated().filter { $0.offset % every == 0 || $0.offset == hike.points.count - 1 }.map { $0.element.coordinate }
        guard coords.count > 1 else { return nil }
        var rect = MKPolyline(coordinates: coords, count: coords.count).boundingMapRect
        let pad = max(rect.size.width, rect.size.height) * 0.18 + 200
        rect = rect.insetBy(dx: -pad, dy: -pad)
        // Square region around the track.
        let side = max(rect.size.width, rect.size.height)
        rect = MKMapRect(x: rect.midX - side / 2, y: rect.midY - side / 2, width: side, height: side)
        let options = MKMapSnapshotter.Options()
        options.mapRect = rect; options.size = CGSize(width: 76, height: 76); options.scale = 3
        options.pointOfInterestFilter = .excludingAll; options.traitCollection = UITraitCollection(userInterfaceStyle: .light)
        guard let snapshot = try? await MKMapSnapshotter(options: options).start() else { return nil }
        return UIGraphicsImageRenderer(size: options.size, format: { let f = UIGraphicsImageRendererFormat(); f.scale = 3; return f }()).image { context in
            snapshot.image.draw(at: .zero)
            let path = UIBezierPath()
            for (i, c) in coords.enumerated() { let p = snapshot.point(for: c); if i == 0 { path.move(to: p) } else { path.addLine(to: p) } }
            path.lineWidth = 2.5; path.lineJoinStyle = .round; path.lineCapStyle = .round
            UIColor(red: 0.75, green: 0.41, blue: 0.26, alpha: 1).setStroke(); path.stroke()
            // Filled-in stretches (a forgotten Resume, filled on the homelab) are dotted white over the line.
            for range in hike.assumed ?? [] where range.from >= 0 && range.to < hike.points.count && range.from < range.to {
                let part = hike.points[range.from...range.to], step = max(1, part.count / 60), dots = UIBezierPath()
                for (k, p) in part.enumerated() where k % step == 0 || k == part.count - 1 { let q = snapshot.point(for: p.coordinate); if k == 0 { dots.move(to: q) } else { dots.addLine(to: q) } }
                dots.lineWidth = 1.5; dots.lineCapStyle = .round; dots.setLineDash([0.5, 4], count: 2, phase: 0); UIColor.white.setStroke(); dots.stroke()
            }
            for (c, color) in [(coords[0], UIColor(red: 0.24, green: 0.49, blue: 0.31, alpha: 1)), (coords[coords.count - 1], UIColor(red: 0.71, green: 0.28, blue: 0.18, alpha: 1))] {
                let p = snapshot.point(for: c), dot = UIBezierPath(ovalIn: CGRect(x: p.x - 3.5, y: p.y - 3.5, width: 7, height: 7))
                color.setFill(); dot.fill(); UIColor.white.setStroke(); dot.lineWidth = 1.5; dot.stroke()
            }
        }
    }
}
