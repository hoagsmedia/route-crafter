import Foundation
import CoreLocation

/// Contour lines of a height grid (marching squares), for the Watch's terrain view: segments at round heights, every
/// fifth one an index contour that gets labelled. The grid is coarse (cells of ~60 m), so heights are first filled in
/// `fine` times finer along smooth curves; the lines then bend instead of turning a corner at every cell. Worked out
/// once per grid and units, then kept by the view.
struct Contours {
    /// `cell` is the grid's cell the segment lies in (its north-west height: row × cols + col), for hiding lines behind
    /// ridges. `rank` thins the lines with distance: 0 for an index contour, 1 for every other line between, 2 for the rest.
    struct Segment { var a: CLLocationCoordinate2D, b: CLLocationCoordinate2D, height: Double, rank: Int, cell: Int }
    let segments: [Segment]
    /// The grid's size: `cell` indexes that grid and no other.
    let cols: Int, rows: Int
    private static let segmentLimit = 8192
    /// How far apart (metres on the ground) the lines are to
    /// be on a slope of the grid's average steepness, dense like a topo map whether the hills are low or the mountains
    /// high; how many levels at most; and which lines are index contours.
    static let spacing = 21.0, most = 400.0, indexEvery = 5

    /// A row of heights with `fine - 1` more between each pair, on a smooth curve through them (Catmull-Rom), kept
    /// within the heights around it so a cliff does not make the curve overshoot.
    private static func refine(_ v: [Double], by fine: Int) -> [Double] {
        var out: [Double] = []
        for i in 0..<(v.count - 1) {
            let a = v[max(i - 1, 0)], b = v[i], c = v[i + 1], d = v[min(i + 2, v.count - 1)]
            for j in 0..<fine {
                let t = Double(j) / Double(fine)
                let curve = 0.5 * (2 * b + (c - a) * t + (2 * a - 5 * b + 4 * c - d) * t * t + (3 * b - a - 3 * c + d) * t * t * t)
                out.append(min(max(curve, min(a, b, c, d)), max(a, b, c, d)))
            }
        }
        return out + [v[v.count - 1]]
    }

    /// A small patch of finer contours around the hiker. Move it only after crossing four grid
    /// cells, so normal GPS fixes and crown turns reuse the same geometry.
    struct Patch: Equatable {
        let rows: ClosedRange<Int>, cols: ClosedRange<Int>
        init?(_ g: TerrainGrid?, at coordinate: CLLocationCoordinate2D?) {
            guard let g, g.valid, let c = coordinate, g.height(c) != nil else { return nil }
            func samples(_ fraction: Double, _ count: Int) -> ClosedRange<Int> {
                let block = min(count - 2, Int(fraction * Double(count - 1))) / 4 * 4
                return max(0, block - 4)...min(count - 1, block + 8)
            }
            rows = samples((g.north - c.latitude) / (g.north - g.south), g.rows)
            cols = samples((c.longitude - g.west) / (g.east - g.west), g.cols)
        }
        func contains(cell: Int, width: Int) -> Bool {
            let row = cell / width, col = cell % width
            return row >= rows.lowerBound && row < rows.upperBound && col >= cols.lowerBound && col < cols.upperBound
        }
    }
    let patch: Patch?

    init(_ g: TerrainGrid, metric: Bool, patch: Patch? = nil) {
        self.patch = patch
        cols = g.cols; rows = g.rows
        guard g.valid else { segments = []; return }
        let rowRange = patch?.rows ?? 0...(g.rows - 1), colRange = patch?.cols ?? 0...(g.cols - 1)
        let lo = Double(g.heights.min() ?? 0), hi = Double(g.heights.max() ?? 0)
        guard hi > lo else { segments = []; return }
        // The contour interval: a round number of metres (or of feet), by how steep the ground is on average (the rise
        // over `spacing` metres), not by how high it reaches: a big mountain is drawn as densely as a small hill.
        let dx = (g.east - g.west) * 111_320 * cos((g.south + g.north) / 2 * .pi / 180) / Double(max(1, g.cols - 1)), dy = (g.north - g.south) * 110_540 / Double(max(1, g.rows - 1))
        var slopes = 0.0
        for r in rowRange.dropLast() { for c in colRange.dropLast() {
            let here = Double(g.heights[r * g.cols + c])
            slopes += hypot((Double(g.heights[r * g.cols + c + 1]) - here) / dx, (Double(g.heights[(r + 1) * g.cols + c]) - here) / dy)
        } }
        let rise = slopes / Double(max(1, (rowRange.count - 1) * (colRange.count - 1))) * (patch == nil ? Self.spacing : 12)
        let steps = metric ? [5, 10, 20, 25, 50, 100, 200].map(Double.init) : [10, 20, 40, 50, 100, 200, 500].map { Double($0) * 0.3048 }
        var step = steps.first { $0 >= rise && (hi - lo) / $0 <= Self.most } ?? steps[steps.count - 1]
        var out: [Segment] = []
        // The finer grid: each row filled in, then each column of those.
        // At most 190 refined intervals per axis, including on a 96-sample mountain grid.
        let fine = g.exceedsLegacySize ? 2 : 3
        let wide = rowRange.map { r in Self.refine(colRange.map { Double(g.heights[r * g.cols + $0]) }, by: fine) }, fineCols = wide[0].count
        let tall = (0..<fineCols).map { c in Self.refine(wide.map { $0[c] }, by: fine) }, fineRows = tall[0].count
        let at = { (r: Double, c: Double) in CLLocationCoordinate2D(latitude: g.north - (g.north - g.south) * (Double(rowRange.lowerBound) + r / Double(fine)) / Double(g.rows - 1), longitude: g.west + (g.east - g.west) * (Double(colRange.lowerBound) + c / Double(fine)) / Double(g.cols - 1)) }
        // Each cell is visited once, for just the levels that cross it. A cancelled build (the route or units changed
        // again) stops at the next row; its lines are not used.
        func trace(interval step: Double) -> Bool {
            for r in 0..<(fineRows - 1) {
                if Task.isCancelled { return true }
                for c in 0..<(fineCols - 1) {
                    let tl = tall[c][r], tr = tall[c + 1][r], br = tall[c + 1][r + 1], bl = tall[c][r + 1], top = max(tl, tr, br, bl)
                    var k = Int((min(tl, tr, br, bl) / step).rounded(.down)) + 1
                    let R = Double(r), C = Double(c), cell = (rowRange.lowerBound + r / fine) * g.cols + colRange.lowerBound + c / fine
                    while Double(k) * step <= top {
                        let level = Double(k) * step, rank = k % Self.indexEvery == 0 ? 0 : k % 2 == 0 ? 1 : 2
                        // Crossings on the top, right, bottom and left edges, in order.
                        var p: [CLLocationCoordinate2D] = []
                        func edge(_ a: Double, _ b: Double, _ ra: Double, _ ca: Double, _ rb: Double, _ cb: Double) {
                            guard (a < level) != (b < level) else { return }
                            let t = (level - a) / (b - a)
                            p.append(at(ra + (rb - ra) * t, ca + (cb - ca) * t))
                        }
                        edge(tl, tr, R, C, R, C + 1); edge(tr, br, R, C + 1, R + 1, C + 1)
                        edge(br, bl, R + 1, C + 1, R + 1, C); edge(bl, tl, R + 1, C, R, C)
                        // A saddle has four crossings. Pair edges on the side of the bilinear saddle
                        // that contains this level instead of always connecting top to right.
                        if p.count == 4, (tl - level) * (br - level) < (tr - level) * (bl - level) { p.swapAt(1, 3) }
                        if p.count >= 2 { out.append(Segment(a: p[0], b: p[1], height: level, rank: rank, cell: cell)) }
                        if p.count == 4 { out.append(Segment(a: p[2], b: p[3], height: level, rank: rank, cell: cell)) }
                        if out.count > Self.segmentLimit { return false }
                        k += 1
                    }
                }
            }
            return true
        }
        // Increase the interval across the whole map if rough terrain would produce too many segments.
        while !trace(interval: step) {
            out.removeAll(keepingCapacity: true)
            // Once only sea level can cross the box, doubling again cannot reduce its crossings.
            if step > max(abs(lo), abs(hi)) { break }
            step *= 2
        }
        segments = out
    }
}
