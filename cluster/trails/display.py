# One clean trail layer for the map, from a region's routing network (OpenStreetMap plus the Forest Service trails
# conflate.py added): every trail drawn once.
#
# Overlap: a stretch of RUN metres or more where a trail lies within NEAR metres of another trail, heading the same way
# (within ANGLE degrees). That is the same tread drawn twice: a path traced over a track, a footpath mapped twice, a
# Forest Service line along an OpenStreetMap one. Two trails that only meet or cross never overlap this long.
# Of two overlapping trails the better one is drawn (open to walkers, then named, then a footpath over a track or bike path, then
# numbered, then OpenStreetMap over an added Forest Service line, then the more detailed); on the other only the overlapping stretch is hidden, so a trail that
# shares part of its line with another still shows everywhere else. The rule depends only on the two trails, so each
# trail is decided on its own and the result is the same in any order. Routing is untouched: this is display only.
#
# Tables written into the region file: trail(id, way, props, coords) with trail_box (rtree), overlap(way, other,
# metres, hidden) for checking, and meta 'display' (counts, kilometres, overlaps by source pair).
import json, math, re, time
from bisect import bisect_left, bisect_right

try:
    from conflate import SOURCE, Plane, project, walkable
except ImportError:  # imported as a package in tests
    from .conflate import SOURCE, Plane, project, walkable

KINDS = {'path', 'footway', 'bridleway', 'track', 'steps', 'cycleway'}
FOOTPATHS = {'path', 'footway', 'bridleway', 'steps'}
CELL = 16    # metres: segment buckets for the nearest-segment search
NOT_TRAILS = {'sidewalk', 'crossing', 'access_aisle', 'traffic_island', 'link'}  # footway=* parts of streets
NEAR = 8      # metres: closer than this, heading the same way, is the same tread
ANGLE = 25    # degrees
RUN = 40      # metres: a shorter shared stretch is a junction or a crossing, not an overlap
STEP = 5      # metres between samples along a trail
GAP = 2       # samples: a run survives this many stray samples (a bend, a gap in one line)
TILE = 0.05   # degrees: trails are processed in tiles, each by the tile its first point is in
VERSION = 2   # of the layer's rules: a region file with an older layer gets a new one (trails.py add_trail_layer)
PARKING = 300 + 1e-7  # metres to tread or a trailhead; include the boundary after lat/lon subtraction
HIKING = {'path', 'track', 'bridleway'}  # trail kinds whose nearby lots count; town footways and bike paths do not
CROWD, CROWD_MAX = 600, 1  # a lot by a trail shows only with at most CROWD_MAX other lots within CROWD metres
MARGIN = max(PARKING, CROWD)  # how far beyond the box lots and trailheads are fetched
TRAILHEAD_LOT = re.compile(r'trail ?head|national (park|forest|monument|recreation area|seashore|lakeshore|preserve|grassland)'
                           r'|forest service|\busfs\b|\bnps\b|park service|bureau of land management|\bblm\b|wilderness', re.I)


def is_trailhead(t):
    return t.get('highway') == 'trailhead' or t.get('information') == 'trailhead'


def parking_margin(lat):
    return MARGIN / 110574, MARGIN / Plane(lat, 0).kx


def parking_features(lines, pois, s, w, n, e):
    """Points for the lots a hiker would want marked, among the accessible lots in the box:
    - beside a trailhead (within PARKING metres of one), or
    - signed as trail or public-lands parking by its own name or operator (TRAILHEAD_LOT), or
    - beside a hiking trail (a path, track or bridleway; not a town footway or bike path) and out on its own, with at most
      CROWD_MAX other lots within CROWD metres. Town and beach lots come in crowds; the gravel pull-out at a trail does not."""
    lots, heads, public = [], [], []
    for lat, lon, tags in pois:
        if is_trailhead(tags):
            heads.append((lon, lat))
        if tags.get('amenity') == 'parking' and tags.get('access') not in ('private', 'no'):
            public.append((lat, lon))
            if s <= lat <= n and w <= lon <= e:
                lots.append((lat, lon, tags, Plane(lat, lon)))
    if not lots:
        return []
    # Each segment checks only lots in its widened box. A trailhead is a zero-length segment.
    lots.sort(key=lambda lot: lot[0])
    lats = [lot[0] for lot in lots]
    dy, dx = parking_margin(max(abs(lats[0]), abs(lats[-1])))
    keep, by_trail = {i for i, lot in enumerate(lots) if trailhead_lot(lot[2])}, set()

    def check(a, b, found):
        west, east = min(a[0], b[0]) - dx, max(a[0], b[0]) + dx
        for i in range(bisect_left(lats, min(a[1], b[1]) - dy), bisect_right(lats, max(a[1], b[1]) + dy)):
            _, lon, _, pl = lots[i]
            if i not in found and west <= lon <= east and project((0, 0), pl.xy(a[1], a[0]), pl.xy(b[1], b[0]))[1] <= PARKING:
                found.add(i)

    for p in heads:
        check(p, p, keep)
    for line in lines:
        if (line.get('properties') or {}).get('kind') not in HIKING:
            continue
        coords = line['geometry']['coordinates']
        for a, b in zip(coords, coords[1:]):
            check(a, b, by_trail)
    # Crowding counts every accessible lot the query brought in, including those just outside the box (parking_margin
    # covers CROWD), so a lot near a tile edge is judged the same in each tile that draws it.
    public.sort()
    plats = [p[0] for p in public]
    for i in by_trail - keep:
        lat, lon, _, pl = lots[i]
        cy, cx = CROWD / 110574, CROWD / pl.kx
        others = sum(1 for j in range(bisect_left(plats, lat - cy), bisect_right(plats, lat + cy))
                     if abs(public[j][1] - lon) <= cx and (public[j][0], public[j][1]) != (lat, lon)
                     and math.hypot(*pl.xy(public[j][0], public[j][1])) <= CROWD)
        if others <= CROWD_MAX:
            keep.add(i)
    out = []
    for i in sorted(keep):
        lat, lon, tags, _ = lots[i]
        p = {'kind': 'parking'}
        if tags.get('name'):
            p['name'] = tags['name']
        out.append({'type': 'Feature', 'properties': p, 'geometry': {'type': 'Point', 'coordinates': [lon, lat]}})
    return out


def trailhead_lot(tags):
    """A lot that says what it is for: a trailhead's, or one run by the park, forest or land agency."""
    return any(TRAILHEAD_LOT.search(tags.get(k) or '') for k in ('name', 'official_name', 'operator', 'description'))


def is_trail(t):
    if t.get('highway') not in KINDS or t.get('area') == 'yes' or t.get('footway') in NOT_TRAILS:
        return False
    return not (t.get('indoor') in ('yes', 'corridor') or t.get('construction') or t.get('proposed'))


def source(t):
    return 'usfs' if t.get('source') == SOURCE else 'osm'


def props(t):
    """What the map needs: name, number, kind, source, roughness (0 plain, 1 rough, 2 alpine), closed to walkers."""
    sac = t.get('sac_scale', '')
    rough = 2 if sac in ('alpine_hiking', 'demanding_alpine_hiking', 'difficult_alpine_hiking') else \
        1 if sac == 'demanding_mountain_hiking' or t.get('trail_visibility') in ('bad', 'horrible', 'no') or \
        t.get('informal') == 'yes' or t.get('abandoned') == 'yes' else 0
    p = {'kind': t.get('highway'), 'source': source(t), 'rough': rough, 'closed': 0 if walkable(t) else 1}
    name = t.get('name') or t.get('alt_name')
    ref = t.get('ref') or (f"FS {t['usfs:trail_no']}" if t.get('usfs:trail_no') else '')
    if name:
        p['name'] = name
    if ref:
        p['ref'] = ref
    if t.get('tunnel') not in (None, 'no'):
        p['tunnel'] = 1  # underground: the 3D view leaves it off the terrain
    return p


def score(t):
    """Which of two overlapping trails is drawn: open to walkers (a closed line never hides an open one), named, a footpath (a hiker's line, not the track or bike path it runs
    along), numbered, OpenStreetMap, more detail."""
    return (walkable(t), bool(t.get('name')), t.get('highway') in FOOTPATHS, bool(t.get('ref') or t.get('usfs:trail_cn')), source(t) == 'osm',
            sum(k in t for k in ('sac_scale', 'surface', 'trail_visibility', 'tracktype', 'width')))


def wins(a, b):
    """True when trail a is drawn over trail b. Total order: score, then length, then the smaller id."""
    sa, sb = (score(a['tags']), a['length'], -a['id']), (score(b['tags']), b['length'], -b['id'])
    return sa > sb


def length(pl, pts):
    xy = [pl.xy(*p) for p in pts]
    return sum(math.hypot(b[0] - a[0], b[1] - a[1]) for a, b in zip(xy, xy[1:]))


def samples(xy):
    """Points every STEP metres along a line, each with its distance along the line and its direction."""
    out, along = [], 0.0
    for a, b in zip(xy, xy[1:]):
        d = math.hypot(b[0] - a[0], b[1] - a[1])
        if d == 0:
            continue
        u = ((b[0] - a[0]) / d, (b[1] - a[1]) / d)
        k = 0
        while k * STEP < d or (not out and k == 0):
            t = min(k * STEP, d)
            out.append((a[0] + u[0] * t, a[1] + u[1] * t, along + t, u))
            k += 1
        along += d
    if xy and len(xy) > 1:
        out.append((xy[-1][0], xy[-1][1], along, out[-1][3] if out else (1, 0)))
    return out, along


def covered(sa, other_xy):
    """Distances along trail a (start, end) where it lies on other: runs of samples within NEAR, heading the same way."""
    segs = [(p, q) for p, q in zip(other_xy, other_xy[1:]) if p != q]
    if not segs:
        return []
    xs, ys = [p[0] for p in other_xy], [p[1] for p in other_xy]
    lo_x, hi_x, lo_y, hi_y = min(xs) - NEAR, max(xs) + NEAR, min(ys) - NEAR, max(ys) + NEAR
    # Each segment in the CELL buckets its NEAR-widened box touches, so a sample checks only the segments around it.
    cells = {}
    for p, q in segs:
        for cx in range(math.floor((min(p[0], q[0]) - NEAR) / CELL), math.floor((max(p[0], q[0]) + NEAR) / CELL) + 1):
            for cy in range(math.floor((min(p[1], q[1]) - NEAR) / CELL), math.floor((max(p[1], q[1]) + NEAR) / CELL) + 1):
                cells.setdefault((cx, cy), []).append((p, q))
    flags = []
    for x, y, along, u in sa:
        hit = False
        if lo_x <= x <= hi_x and lo_y <= y <= hi_y:
            best, dirn = NEAR + 1, None
            for p, q in cells.get((math.floor(x / CELL), math.floor(y / CELL)), ()):
                _, d, _ = project((x, y), p, q)
                if d < best:
                    best, dirn = d, (q[0] - p[0], q[1] - p[1])
            if best <= NEAR and dirn is not None:
                n = math.hypot(*dirn)
                cos = abs(u[0] * dirn[0] + u[1] * dirn[1]) / n
                hit = cos >= math.cos(math.radians(ANGLE))
        flags.append(hit)
    runs, start, miss = [], None, 0
    for i, f in enumerate(flags + [False] * (GAP + 1)):
        if f:
            if start is None:
                start = i
            last, miss = i, 0
        elif start is not None:
            miss += 1
            if miss > GAP:
                a, b = sa[start][2], sa[last][2]
                if b - a >= RUN:
                    runs.append((a, b))
                start = None
    return runs


def merge_runs(runs):
    out = []
    for a, b in sorted(runs):
        if out and a <= out[-1][1]:
            out[-1] = (out[-1][0], max(out[-1][1], b))
        else:
            out.append((a, b))
    return out


def pieces(pts, xy, hidden):
    """The visible parts of a trail (lists of (lat, lon)) once the hidden stretches (distances along it) are cut out.
    Each segment is split at the cut points; a part is kept when its middle is outside every hidden stretch."""
    if not hidden:
        return [list(pts)]
    cuts = merge_runs(hidden)
    inside = lambda d: any(a < d < b for a, b in cuts)
    lerp = lambda p, q, f: (p[0] + (q[0] - p[0]) * f, p[1] + (q[1] - p[1]) * f)
    out, cur, along = [], [], 0.0
    for i in range(1, len(pts)):
        d = math.hypot(xy[i][0] - xy[i - 1][0], xy[i][1] - xy[i - 1][1])
        stops = [0.0] + sorted((c - along) / d for a, b in cuts for c in (a, b) if d and along < c < along + d) + [1.0]
        for f0, f1 in zip(stops, stops[1:]):
            if f1 <= f0:
                continue
            if inside(along + d * (f0 + f1) / 2):
                if len(cur) > 1:
                    out.append(cur)
                cur = []
            else:
                if not cur:
                    cur = [lerp(pts[i - 1], pts[i], f0)]
                cur.append(lerp(pts[i - 1], pts[i], f1))
        along += d
    if len(cur) > 1:
        out.append(cur)
    return out


def decide(way, neighbours):
    """For one trail and the trails near it: (visible pieces, overlaps). Overlaps are (other id, metres, hidden here)."""
    pts = way['pts']
    pl = Plane(*pts[0])
    xy = [pl.xy(*p) for p in pts]
    sa, _ = samples(xy)
    hidden, found = [], []
    for other in neighbours:
        if other['id'] == way['id']:
            continue
        runs = covered(sa, [pl.xy(*p) for p in other['pts']])
        if not runs:
            continue
        metres = sum(b - a for a, b in runs)
        lose = wins(other, way)
        if lose:
            hidden += runs
        found.append((other['id'], round(metres, 1), int(lose)))
    return pieces(pts, xy, hidden), found


def build(db, log=print):
    """Write the display layer into a region file built by trails.py (after the Forest Service merge)."""
    t0 = time.time()
    db.executescript('''DROP TABLE IF EXISTS trail; DROP TABLE IF EXISTS trail_box; DROP TABLE IF EXISTS overlap;
      CREATE TABLE trail(id INTEGER PRIMARY KEY, way INTEGER NOT NULL, props TEXT NOT NULL, coords TEXT NOT NULL);
      CREATE VIRTUAL TABLE trail_box USING rtree(id, s, n, w, e);
      CREATE TABLE overlap(way INTEGER NOT NULL, other INTEGER NOT NULL, metres REAL NOT NULL, hidden INTEGER NOT NULL);''')
    (s0, n0, w0, e0) = db.execute('SELECT min(s), max(n), min(w), max(e) FROM way_box').fetchone()
    pad = NEAR / 111000 * 2
    stats = {'trails': 0, 'km': 0.0, 'pieces': 0, 'overlaps': {}, 'hidden_km': 0.0, 'version': VERSION}
    rows, boxes, over, tid = [], [], [], 0
    cache = {}  # parsed trails of this tile and its neighbours (None: not a trail)

    def get(wid, tags=None, nodes=None):
        if wid not in cache:
            if tags is None:
                tags, nodes = db.execute('SELECT tags, nodes FROM way WHERE id=?', (wid,)).fetchone()
            t, w = json.loads(tags), None
            if is_trail(t):
                pts = [(p[1], p[2]) for p in json.loads(nodes)]
                if len(pts) > 1:
                    la, lo = [p[0] for p in pts], [p[1] for p in pts]
                    w = {'id': wid, 'tags': t, 'pts': pts, 'length': length(Plane(*pts[0]), pts),
                         'box': (min(la), max(la), min(lo), max(lo))}
            cache[wid] = w
        return cache[wid]
    # Tiles by integer index: each trail belongs to the tile of floor(first point / TILE), so a first point exactly on
    # a tile edge is in exactly one tile (edges built by adding TILE drift, and could leave it in neither).
    tile = lambda v: math.floor(v / TILE)
    eps = 1e-9
    for ti in range(tile(s0), tile(n0) + 1):
        lat = ti * TILE
        for tj in range(tile(w0), tile(e0) + 1):
            lon = tj * TILE
            cache.clear()
            mine = []
            for wid, tags, nodes in db.execute(
                    'SELECT way.id, tags, nodes FROM way_box JOIN way ON way.id=way_box.id '
                    'WHERE way_box.n>=? AND way_box.s<=? AND way_box.e>=? AND way_box.w<=?',
                    (lat - eps, lat + TILE + eps, lon - eps, lon + TILE + eps)):
                w = get(wid, tags, nodes)
                if w and tile(w['pts'][0][0]) == ti and tile(w['pts'][0][1]) == tj:
                    mine.append(w)
            for w in mine:
                # Neighbours from the trail's own extent (it may run far beyond this tile), by the spatial index.
                s1, n1, w1, e1 = w['box']
                near = [o for (oid,) in db.execute('SELECT id FROM way_box WHERE n>=? AND s<=? AND e>=? AND w<=?',
                                                  (s1 - pad, n1 + pad, w1 - pad, e1 + pad))
                        if oid != w['id'] and (o := get(oid))]
                parts, found = decide(w, near)
                p = json.dumps(props(w['tags']), separators=(',', ':'))
                for part in parts:
                    tid += 1
                    rows.append((tid, w['id'], p, json.dumps([[round(a, 6), round(b, 6)] for a, b in part], separators=(',', ':'))))
                    boxes.append((tid, min(q[0] for q in part), max(q[0] for q in part), min(q[1] for q in part), max(q[1] for q in part)))
                stats['trails'] += 1
                stats['km'] += w['length'] / 1000
                stats['pieces'] += len(parts)
                for other, metres, hid in found:
                    over.append((w['id'], other, metres, hid))
                    if hid:
                        pair = '-'.join(sorted((source(w['tags']), source(get(other)['tags']))))
                        stats['overlaps'][pair] = stats['overlaps'].get(pair, 0) + 1
                        stats['hidden_km'] += metres / 1000
            if len(rows) > 20000:
                db.executemany('INSERT INTO trail VALUES (?,?,?,?)', rows); db.executemany('INSERT INTO trail_box VALUES (?,?,?,?,?)', boxes)
                rows.clear(); boxes.clear()
    db.executemany('INSERT INTO trail VALUES (?,?,?,?)', rows); db.executemany('INSERT INTO trail_box VALUES (?,?,?,?,?)', boxes)
    db.executemany('INSERT INTO overlap VALUES (?,?,?,?)', over)
    stats.update(km=round(stats['km'], 1), hidden_km=round(stats['hidden_km'], 1), seconds=round(time.time() - t0))
    log('display layer:', stats)
    return stats


def features(db, s, w, n, e):
    """GeoJSON features of the display layer in a box (the map's trail tiles)."""
    out = []
    for tid, p, coords in db.execute('SELECT trail.id, props, coords FROM trail_box JOIN trail ON trail.id=trail_box.id '
                                     'WHERE trail_box.n>=? AND trail_box.s<=? AND trail_box.e>=? AND trail_box.w<=?', (s, n, w, e)):
        out.append({'type': 'Feature', 'id': tid, 'properties': json.loads(p),
                    'geometry': {'type': 'LineString', 'coordinates': [[b, a] for a, b in json.loads(coords)]}})
    return out
