# Adds USFS National Forest System Trails to a region's OpenStreetMap trail network without doubling any trail.
#
# Each Forest Service trail is walked every STEP metres. Where it runs along an existing path or track (OpenStreetMap,
# or a Forest Service trail already added) in the same direction, it is that way: the way keeps its geometry and its
# junctions, and gains the Forest Service name and number (its own name stays; a different Forest Service name becomes
# alt_name). A trail counts as a road only where it lies on the road itself, and roads are never renamed after one.
# Known limit: within MATCH (30 m) heading the same way, a differently named path is taken to be the same tread (two
# trails sharing it, such as the PCT and a concurrent trail), so the Forest Service name becomes its alt_name.
# A trail lying on a way walkers may not use (foot=no, private, a motorway, a railway) gains no access from this merge:
# on a closed path within MATCH, on a closed road or railway within MATCH_ROAD (a trail beside one is its own line);
# a road or railway in a tunnel is under the trail and blocks nothing. Only the stretches no existing way covers are added, as new paths that share a node with the network
# wherever they leave a covered stretch, end on a way, or cross one at grade (never a bridge, tunnel, freeway or railway).
#
# Works on the region file trails.py builds: way(id, tags, nodes=[[node id, lat, lon], ...]) and way_box (rtree).
# New ways and nodes get negative ids in a band per region, above -1e12 (where the app's AI-sidewalk ids start).
import difflib, heapq, json, math, re, time, urllib.parse, urllib.request, zlib

SERVICE = 'https://apps.fs.usda.gov/arcx/rest/services/EDW/EDW_TrailNFSPublish_01/MapServer/0/query'
SOURCE = 'USFS National Forest System Trails'
STEP = 10           # metres between samples along a Forest Service trail
MATCH = 30          # a sample this close to a parallel path or track is on that way
MATCH_NAMED = 60    # ... this close when that way already has the same trail name (survey offsets)
MATCH_ROAD = 10     # a trail is on a road only when it lies on the road itself (a trail beside a road is its own)
ANGLE = 40          # degrees: a way crossing the trail at a steeper angle is a junction, not the same trail
FILL = 60           # an uncovered stretch shorter than this between covered ones is GPS scatter, not a missing trail
CORRIDOR = 60       # an uncovered stretch mostly this close to footpaths heading its way is the same trail surveyed
CORRIDOR_NAMED = 120  #   along another line; this close to paths or tracks with the trail's name (never other tracks or roads)
DUP_SHARE = 0.75    #   ... "mostly"
CORRIDOR_ANGLE = 45
MIN_NEW = 40        # a missing stretch shorter than this (at a trail's end) is not worth adding
ATTACH = 20         # a missing stretch's free end joins a way within this distance
REUSE = 8           # ... at that way's existing node when one is this close, otherwise at a new node on the way
PATHS = {'path', 'footway', 'bridleway', 'track', 'steps', 'cycleway', 'pedestrian'}  # may be a trail; the rest are roads
FOOTPATHS = PATHS - {'track'}  # tracks are often roads in all but name
BLOCK = 'blocked'  # a sample lying on a way walkers may not use (foot=no, private, a motorway): never filled, absorbed or added
on_way = lambda m: isinstance(m, tuple)  # a sample matched to a walkable way (not None, not BLOCK)
WALK = re.compile(r'^(path|footway|track|pedestrian|steps|bridleway|cycleway|living_street|residential|service|unclassified|tertiary|secondary|primary)$')
FIELDS = ('trail_name,trail_no,trail_cn,bmp,emp,trail_type,trail_class,attributesubset,terra_motorized,'
          + ','.join(f'{u}_{k}' for u in ('hiker_pedestrian', 'pack_saddle', 'bicycle') for k in ('managed', 'accpt', 'disc', 'accpt_disc', 'restricted')))


def fetch(box, ua, log=print):
    """Every land (TERRA) Forest Service trail segment touching box = (s, w, n, e), as GeoJSON features.

    Raises IOError unless it gets every segment the service counts: a short or empty answer must never replace the
    last good download (trails.py then merges that saved copy instead)."""
    s, w, n, e = box
    base = {'where': "trail_type='TERRA'", 'geometry': f'{w},{s},{e},{n}', 'geometryType': 'esriGeometryEnvelope',
            'inSR': 4326, 'spatialRel': 'esriSpatialRelIntersects'}

    def get(params):
        url = SERVICE + '?' + urllib.parse.urlencode({**base, **params})
        with urllib.request.urlopen(urllib.request.Request(url, headers=ua), timeout=120) as r:
            page = json.loads(r.read())
        if not isinstance(page, dict) or 'error' in page:
            raise IOError(f"Forest Service trails: {page.get('error') if isinstance(page, dict) else 'unreadable answer'}")
        return page

    count = get({'returnCountOnly': 'true', 'f': 'json'}).get('count')
    if not isinstance(count, int) or count < 0:
        raise IOError('Forest Service trails: no segment count in the answer')
    out = []
    while len(out) < count:
        # Page by what the server actually returns: its page size may be smaller than the 2,000 asked for.
        page = get({'outSR': 4326, 'outFields': FIELDS, 'orderByFields': 'objectid', 'resultOffset': len(out),
                    'resultRecordCount': 2000, 'f': 'geojson'})
        if not isinstance(page.get('features'), list):
            raise IOError('Forest Service trails: an answer without features')
        if not page['features']:
            break
        out += page['features']
    if len(out) != count:
        raise IOError(f'Forest Service trails: got {len(out)} of {count} segments')
    log('Forest Service trails:', len(out), 'segments')
    return out


def walkable(t):
    """Mirrors walkable() in public/routing.js: a way the app's router lets a walker use. Only these count as the same
    trail or take a junction; a trail beside a private road is its own public path, not that road."""
    if not WALK.match(t.get('highway', '')) or t.get('foot') in ('no', 'private', 'use_sidepath') or t.get('area') == 'yes' or t.get('construction') or t.get('proposed'):
        return False
    if t.get('access') in ('no', 'private', 'customers', 'permit') and t.get('foot') not in ('yes', 'designated', 'permissive'):
        return False
    closed = lambda v: v in ('no', 'private')
    forward = not (t.get('oneway:foot') == '-1' or closed(t.get('foot:forward')))
    backward = not (t.get('oneway:foot') == 'yes' or closed(t.get('foot:backward')))
    return forward or backward


def val(p, key):
    """A Forest Service use field: a season such as '06/15-10/30', or None. 'N/A' and blanks are no data (one
    California load has 'N/A' in every use field), and values arrive with stray spaces."""
    v = (p.get(key) or '').strip()
    return None if v.upper() in ('', 'N/A', 'NA', 'NONE', 'NULL') else v


def allowed(p, use):
    return any(val(p, f'{use}_{k}') for k in ('managed', 'accpt', 'disc', 'accpt_disc'))


def hikeable(p):
    # Closed to hikers only when the agency restricts hiking and allows it in no season.
    return not (val(p, 'hiker_pedestrian_restricted') and not allowed(p, 'hiker_pedestrian'))


def seasonal(p, use='hiker_pedestrian'):
    """Allowed in some seasons and restricted in others. The router has no calendar, so such a trail is never added
    as a year-round walking path (it can still name an OpenStreetMap way it runs along, whose access tags stay)."""
    return bool(val(p, f'{use}_restricted') and allowed(p, use))


SUFFIX = re.compile(r'\b(trail|trl|tr|loop|path|cutoff|cut-off|route|connector|spur|tie|way|trail system)$', re.I)


LONG = {'pct': 'Pacific Crest Trail', 'cdt': 'Continental Divide Trail'}
# 'PCT SECTION 20', 'PCT: STANISLAUS', 'PCT 2000.20' are the PCT itself; 'PCT RALSTON LAKE SPUR' is a side trail.
SECTION = re.compile(r'^(\s*[:\-–].*|\s+(sec(tion)?\.?|seg(ment)?)\s*\S+|\s+[\d.]+[a-z]?|\s+[a-z])?(\s+trail)?\s*$', re.I)


def long_name(raw):
    m = re.match(r'\s*(pct|cdt)\b(.*)$', raw or '', re.I)
    return LONG[m.group(1).lower()] if m and SECTION.match(m.group(2)) else None


def nice_name(raw):
    """'PACIFIC CREST' -> 'Pacific Crest Trail'; 'PCT SECTION 20' -> 'Pacific Crest Trail'; keeps numbers and short codes."""
    raw = re.sub(r'\s+', ' ', (raw or '').strip())
    if not raw:
        return ''
    if long_name(raw):
        return long_name(raw)
    words = [w if re.search(r'\d', w) or (len(w) <= 3 and w.upper() in ('OHV', 'PCT', 'CDT', 'NRT', 'II', 'III', 'IV')) else w.capitalize() for w in raw.split(' ')]
    name = ' '.join(re.sub(r"(?<=[-/])([a-z])", lambda m: m.group(1).upper(), w) for w in words)
    return name if SUFFIX.search(name) else name + ' Trail'


ABBREV = {'rec': 'recreation', 'recreational': 'recreation', 'natl': 'national', 'mtn': 'mountain', 'mt': 'mount', 'pk': 'peak', 'cyn': 'canyon',
          'crk': 'creek', 'ck': 'creek', 'cr': 'creek', 'lk': 'lake', 'spg': 'spring', 'spgs': 'springs', 'rdg': 'ridge', 'st': 'saint'}


def name_parts(s):
    """The identifying words and trail numbers, with section labels, type words and abbreviations folded away."""
    s = long_name(s) or s or ''
    s = re.sub(r'\bsection \w+\b', ' ', s.lower().replace("'", ''))
    drop = {'trail', 'trl', 'tr', 'national', 'scenic', 'recreation', 'historic', 'nrt', 'nst', 'the'}
    words, numbers = [], set()
    for w in re.findall(r'[a-z0-9]+', s):
        w = ABBREV.get(w, w)
        if re.search(r'\d', w):
            numbers.add(w)
        elif w not in drop:
            words.append(w)
    return words, numbers


def same_name(a, b):
    """'Cougar Crest Trail 1E22' is 'Cougar Crest Trail'; 'Road 3N14' is not 'Road 4N01'."""
    if not (a and b):
        return False
    (wa, na), (wb, nb) = name_parts(a), name_parts(b)
    ka, kb = ''.join(wa), ''.join(wb)
    # Near-identical spellings count (a doubled letter in one source: 'Papooose' / 'Papoose').
    alike = ka == kb or (min(len(ka), len(kb)) >= 8 and difflib.SequenceMatcher(None, ka, kb).ratio() >= 0.92)
    return bool(ka) and alike and (not na or not nb or na == nb)


def refs(v):
    """Trail numbers as a set: 'FS 1E22;PCT' -> {'1E22', 'PCT'}."""
    out = set()
    for r in str(v or '').split(';'):
        r = re.sub(r'[^A-Z0-9]', '', r.upper())
        r = re.sub(r'^(USFS|FS|FT|TR|NF)(?=\d)', '', r)
        if r:
            out.add(r)
    return out


def same_trail(t, tags, name):
    """An existing way is this Forest Service trail by Forest Service id, trail number or name, in that order: two
    different ids or numbers are two trails whatever their names."""
    if tags.get('usfs:trail_cn') and t.get('usfs:trail_cn'):
        return t['usfs:trail_cn'] == tags['usfs:trail_cn']
    a, b = refs(t.get('ref')), refs(tags.get('ref'))
    if a and b:
        return bool(a & b)
    return same_name(t.get('name'), name)


def other_trail(t, tags, name):
    """An existing way that says it is a different trail: a different number or Forest Service id, or a name that is
    neither this trail's nor contains it (or is contained in it). 'Mount Whitney Trail' is the Forest Service's
    'WHITNEY'; 'North Bank Trail' is not 'SOUTH BANK'."""
    if same_trail(t, tags, name):
        return False
    if tags.get('usfs:trail_cn') and t.get('usfs:trail_cn') or refs(t.get('ref')) and refs(tags.get('ref')):
        return True  # ids or numbers that differ (same_trail compared them)
    if not t.get('name'):
        return False
    # Whole words, and enough of them to mean something: 'WHITNEY' is in 'Mount Whitney'; 'ASH' is not in 'Washington',
    # and 'CREEK' alone does not make a trail 'Bear Creek'.
    a, b = name_parts(t['name'])[0], name_parts(name)[0]
    short, long_ = sorted((a, b), key=lambda w: len(''.join(w)))
    return not (short and len(''.join(short)) >= 6 and set(short) <= set(long_))


def tags_for(p):
    t = {'highway': 'path', 'source': SOURCE, 'usfs:trail_cn': str(p.get('trail_cn') or '')}
    if nice_name(p.get('trail_name')):
        t['name'] = nice_name(p.get('trail_name'))
    if p.get('trail_no'):
        t['ref'] = str(p['trail_no'])
    t['foot'] = 'designated' if val(p, 'hiker_pedestrian_managed') else 'yes'
    for use, key in (('pack_saddle', 'horse'), ('bicycle', 'bicycle')):
        if seasonal(p, use):
            continue  # neither a year-round yes nor a year-round no
        if val(p, f'{use}_managed'):
            t[key] = 'designated'
        elif allowed(p, use):
            t[key] = 'yes'
        elif val(p, f'{use}_restricted'):
            t[key] = 'no'
    if p.get('terra_motorized') == 'N':
        t['motor_vehicle'] = 'no'
    if p.get('trail_class'):
        t['usfs:trail_class'] = str(p['trail_class'])
    return {k: v for k, v in t.items() if v}


def parse_poly(text):
    """Geofabrik/Osmosis .poly: rings of 'lon lat' lines; a ring named with a leading '!' is a hole."""
    rings, ring, hole = [], None, False
    for line in text.splitlines()[1:]:
        line = line.strip()
        if not line:
            continue
        if line == 'END':
            if ring is None:
                break
            rings.append((hole, ring))
            ring = None
        elif ring is None:
            ring, hole = [], line.startswith('!')
        else:
            lon, lat = map(float, line.split()[:2])
            ring.append((lat, lon))
    return rings


class Region:
    """Whether a point is inside the region's own outline (not just its bounding box, which for California takes in
    western Nevada). Cells of 0.02 degrees away from the outline are decided once from their centre."""
    CELL = 0.02

    def __init__(self, box, rings=None):
        self.box, self.rings, self.cells, self.edge = box, rings or [], {}, set()
        for _, ring in self.rings:
            for (a, b) in zip(ring, ring[1:] + ring[:1]):
                steps = int(max(abs(b[0] - a[0]), abs(b[1] - a[1])) / (self.CELL / 4)) + 1
                for k in range(steps + 1):
                    lat, lon = a[0] + (b[0] - a[0]) * k / steps, a[1] + (b[1] - a[1]) * k / steps
                    cy, cx = math.floor(lat / self.CELL), math.floor(lon / self.CELL)
                    self.edge.update((cy + dy, cx + dx) for dy in (-1, 0, 1) for dx in (-1, 0, 1))

    @staticmethod
    def within(ring, lat, lon):
        hit = False
        for (y1, x1), (y2, x2) in zip(ring, ring[1:] + ring[:1]):
            if (y1 > lat) != (y2 > lat) and lon < x1 + (lat - y1) * (x2 - x1) / (y2 - y1):
                hit = not hit
        return hit

    def exact(self, lat, lon):
        return (any(self.within(r, lat, lon) for hole, r in self.rings if not hole)
                and not any(self.within(r, lat, lon) for hole, r in self.rings if hole))

    def __call__(self, lat, lon):
        s, w, n, e = self.box
        if not (s <= lat <= n and w <= lon <= e):
            return False
        if not self.rings:
            return True
        c = (math.floor(lat / self.CELL), math.floor(lon / self.CELL))
        if c in self.edge:
            return self.exact(lat, lon)
        if c not in self.cells:
            self.cells[c] = self.exact((c[0] + .5) * self.CELL, (c[1] + .5) * self.CELL)
        return self.cells[c]


class Plane:
    """Local metres around a latitude: plenty accurate within one trail's extent."""
    def __init__(self, lat, lon):
        self.lat0, self.lon0, self.kx = lat, lon, 111320 * math.cos(math.radians(lat))

    def xy(self, lat, lon):
        return ((lon - self.lon0) * self.kx, (lat - self.lat0) * 110574)

    def ll(self, x, y):
        return (self.lat0 + y / 110574, self.lon0 + x / self.kx)


def project(p, a, b):
    dx, dy = b[0] - a[0], b[1] - a[1]
    L = dx * dx + dy * dy
    t = 0 if not L else max(0, min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L))
    q = (a[0] + dx * t, a[1] + dy * t)
    return t, math.hypot(p[0] - q[0], p[1] - q[1]), q


def bearing_diff(u, v):
    a = abs(math.degrees(math.atan2(u[1], u[0]) - math.atan2(v[1], v[0]))) % 180
    return min(a, 180 - a)


def crossing(p1, p2, q1, q2):
    """Point where segment p1-p2 crosses q1-q2 (as fractions along each), or None. A crossing exactly at a vertex of
    q counts (u = 0 or 1: both segments around that vertex report it, and node_on reuses the vertex). On p, t = 1
    counts and t = 0 does not, so a crossing at p's own vertex is found once."""
    r, s = (p2[0] - p1[0], p2[1] - p1[1]), (q2[0] - q1[0], q2[1] - q1[1])
    den = r[0] * s[1] - r[1] * s[0]
    if abs(den) < 1e-9:
        return None
    qp = (q1[0] - p1[0], q1[1] - p1[1])
    t, u = (qp[0] * s[1] - qp[1] * s[0]) / den, (qp[0] * r[1] - qp[1] * r[0]) / den
    eps = 1e-9
    return (t, u) if eps < t <= 1 + eps and -eps <= u <= 1 + eps else None


def densify(line, step=STEP):
    out = [line[0]]
    for a, b in zip(line, line[1:]):
        d = math.hypot(b[0] - a[0], b[1] - a[1])
        for k in range(1, max(1, math.ceil(d / step)) + 1):
            f = k / max(1, math.ceil(d / step))
            out.append((a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f))
    return out


def simplify(pts, tol=2.0):
    if len(pts) < 3:
        return pts
    keep, stack = {0, len(pts) - 1}, [(0, len(pts) - 1)]
    while stack:
        i, j = stack.pop()
        best, at = 0, None
        for k in range(i + 1, j):
            d = project(pts[k], pts[i], pts[j])[1]
            if d > best:
                best, at = d, k
        if at is not None and best > tol:
            keep.add(at)
            stack += [(i, at), (at, j)]
    return [pts[k] for k in sorted(keep)]


def id_band(region, regions):
    """The first id of a region's band of 1e10 ids, so two regions' added trails never share an id when an area spans
    both. Stable for a region while the configured set stays the same: a hash slot, probed past slots taken by
    configured regions earlier in name order. 98 slots stay above -1e12, where the app's AI-sidewalk ids start."""
    taken = {}
    for r in sorted(set(regions) | {region}):
        slot = zlib.crc32(r.encode()) % 98
        while slot in taken.values():
            slot = (slot + 1) % 98
        taken[r] = slot
    return -(1 + taken[region]) * 10**10 - 1


class Merger:
    def __init__(self, db, region, inside, log=print, regions=()):
        # inside(lat, lon): the region's outline. Trail outside it is another region's to add: there is no
        # OpenStreetMap data here to compare it with, so adding it would double trails that region already has.
        self.db, self.log, self.inside = db, log, inside
        # A band of 1e10 ids per region, so two regions' added trails never share an id when an area spans both.
        self.next = id_band(region, list(regions) or [region])
        self.stats = {'failed': 0, 'segments': 0, 'skipped': 0, 'covered_m': 0, 'added_m': 0, 'added_ways': 0, 'named_ways': 0, 'junctions': 0, 'realigned_m': 0, 'seasonal_m': 0, 'blocked_m': 0}

    def new_id(self):
        self.next -= 1
        return self.next

    # ---- the ways near one trail, with a segment grid in that trail's plane ----
    def load(self, plane, box):
        s, w, n, e = box
        ways, blockers = {}, {}
        for wid, tags, nodes in self.db.execute('SELECT way.id, tags, nodes FROM way_box JOIN way ON way.id=way_box.id '
                                                'WHERE way_box.n>=? AND way_box.s<=? AND way_box.e>=? AND way_box.w<=?', (s, n, w, e)):
            t = json.loads(tags)
            if not walkable(t):
                # Kept apart as a blocker: a trail lying on it gains no walking access from this merge.
                # A road or railway in a tunnel is under the trail, not on it. A closed path blocks within MATCH, like
                # a match; a road or railway only within MATCH_ROAD, so a trail beside one keeps its own line.
                path = t.get('highway') in PATHS
                tunnel = t.get('tunnel') not in (None, 'no')
                if (t.get('highway') and t.get('area') != 'yes' and t.get('highway') != 'proposed'
                        or t.get('railway') not in (None, 'abandoned', 'disused', 'razed')) and (path or not tunnel):
                    xy, r = [plane.xy(p[1], p[2]) for p in json.loads(nodes)], MATCH if path else MATCH_ROAD
                    for a, b in zip(xy, xy[1:]):
                        for c in self.cells(a, b):
                            blockers.setdefault(c, []).append((a, b, r))
                continue
            pts = json.loads(nodes)
            ways[wid] = {'tags': t, 'pts': pts, 'xy': [plane.xy(p[1], p[2]) for p in pts], 'dirty': False, 'path': t.get('highway') in PATHS,
                         # A trail may follow a bridge or tunnel but never joins one partway.
                         'joinable': not (t.get('bridge') not in (None, 'no') or t.get('tunnel') not in (None, 'no') or t.get('layer', '0') not in ('0', ''))}
        self.ways, self.grid, self.cells_of, self.named, self.graph, self.blockers = ways, {}, {}, None, None, blockers
        for wid, w_ in ways.items():
            self.index(wid, w_)

    def index(self, wid, w_):
        if wid in self.cells_of:  # re-indexing one way after a cut shifted its segment numbers
            for c in self.cells_of[wid]:
                self.grid[c] = [x for x in self.grid[c] if x[0] != wid]
        mine = set()
        for i, (a, b) in enumerate(zip(w_['xy'], w_['xy'][1:])):
            for c in self.cells(a, b):
                self.grid.setdefault(c, []).append((wid, i))
                mine.add(c)
        self.cells_of[wid] = mine

    @staticmethod
    def cells(a, b, size=50):
        x0, x1 = sorted((int(a[0] // size), int(b[0] // size)))
        y0, y1 = sorted((int(a[1] // size), int(b[1] // size)))
        return [(x, y) for x in range(x0, x1 + 1) for y in range(y0, y1 + 1)]

    def blocked(self, p, d):
        """How far p is from a way walkers may not use that heads direction d (within its radius and ANGLE), or None."""
        best = None
        for c in self.cells((p[0] - MATCH, p[1] - MATCH), (p[0] + MATCH, p[1] + MATCH)):
            for a, b, r in self.blockers.get(c, ()):
                dist = project(p, a, b)[1]
                if dist <= r and (best is None or dist < best) and bearing_diff(d, (b[0] - a[0], b[1] - a[1])) <= ANGLE:
                    best = dist
        return best

    def near(self, p, r):
        seen, out = set(), []
        for c in self.cells((p[0] - r, p[1] - r), (p[0] + r, p[1] + r)):
            for wid, i in self.grid.get(c, ()):
                if (wid, i) in seen or wid not in self.ways:
                    continue
                seen.add((wid, i))
                w_ = self.ways[wid]
                if i + 1 >= len(w_['xy']):
                    continue
                t, d, q = project(p, w_['xy'][i], w_['xy'][i + 1])
                if d <= r:
                    out.append((d, wid, i, t, q))
        return sorted(out, key=lambda x: x[0])

    # ---- a node on a way at q: its own node when one is close, otherwise a new node cut into the way ----
    def node_on(self, wid, q, plane):
        w_ = self.ways[wid]
        best = min(range(len(w_['xy'])), key=lambda k: math.hypot(w_['xy'][k][0] - q[0], w_['xy'][k][1] - q[1]))
        if math.hypot(w_['xy'][best][0] - q[0], w_['xy'][best][1] - q[1]) <= REUSE:
            return w_['pts'][best][0], w_['xy'][best]
        segs = [(project(q, w_['xy'][i], w_['xy'][i + 1])[1], i) for i in range(len(w_['xy']) - 1)]
        i = min(segs)[1]
        t, _, q = project(q, w_['xy'][i], w_['xy'][i + 1])
        nid, (lat, lon) = self.new_id(), plane.ll(*q)
        w_['pts'].insert(i + 1, [nid, round(lat, 7), round(lon, 7)])
        w_['xy'].insert(i + 1, q)
        w_['dirty'] = True
        self.index(wid, w_)
        self.graph = None
        self.stats['junctions'] += 1
        return nid, q

    def merge(self, feature):
        p, g = feature.get('properties') or {}, feature.get('geometry') or {}
        lines = g.get('coordinates') if g.get('type') == 'MultiLineString' else [g.get('coordinates')] if g.get('type') == 'LineString' else []
        lines = [l for l in lines if l and len(l) >= 2]
        if not lines or not hikeable(p):
            self.stats['skipped'] += 1
            return
        self.stats['segments'] += 1
        lats = [c[1] for l in lines for c in l]
        lons = [c[0] for l in lines for c in l]
        plane = Plane(sum(lats) / len(lats), sum(lons) / len(lons))
        pad = CORRIDOR_NAMED / 100000 * 2
        self.load(plane, (min(lats) - pad, min(lons) - pad / math.cos(math.radians(plane.lat0)), max(lats) + pad, max(lons) + pad / math.cos(math.radians(plane.lat0))))
        tags, name = tags_for(p), nice_name(p.get('trail_name'))
        self.year_round = not seasonal(p)
        for line in lines:
            samples = densify([plane.xy(c[1], c[0]) for c in line])
            inside = [self.inside(*plane.ll(*q)) for q in samples]
            k = 0
            while k < len(samples):  # each stretch inside the region on its own
                if not inside[k]:
                    k += 1
                    continue
                j = k
                while j < len(samples) and inside[j]:
                    j += 1
                if j - k >= 2:
                    self.merge_line(samples[k:j], tags, name, plane)
                k = j
        self.save()

    def merge_line(self, samples, tags, name, plane):
        self.tags, n = tags, len(samples)
        match = [None] * n
        for k, s in enumerate(samples):
            d = (samples[min(n - 1, k + 1)][0] - samples[max(0, k - 1)][0], samples[min(n - 1, k + 1)][1] - samples[max(0, k - 1)][1])
            on = None
            for dist, wid, i, t, q in self.near(s, MATCH_NAMED):
                w_ = self.ways[wid]
                if dist > (MATCH_ROAD if not w_['path'] else MATCH_NAMED if same_trail(w_['tags'], tags, name) else MATCH):
                    continue
                a, b = w_['xy'][i], w_['xy'][i + 1]
                if bearing_diff(d, (b[0] - a[0], b[1] - a[1])) <= ANGLE:
                    match[k], on = (wid, q), dist
                    break
            # On a closed way, rather than beside it or past the end of an open one: blocked.
            shut = self.blocked(s, d) if self.blockers else None
            if shut is not None and (on is None or shut < on):
                match[k] = BLOCK
                self.stats['blocked_m'] += STEP
        # Short uncovered gaps between covered stretches are scatter in the survey, not a trail OpenStreetMap lacks.
        k = 0
        while k < n:
            if match[k] is None:
                j = k
                while j < n and match[j] is None:
                    j += 1
                if 0 < k and j < n and on_way(match[k - 1]) and on_way(match[j]) and (j - k) * STEP < FILL \
                        and self.linked(match[k - 1], match[j], (j - k) * STEP):
                    for m in range(k, j):
                        match[m] = match[k - 1]
                k = j
            else:
                k += 1
        # A stretch still uncovered may be the same trail surveyed along another line (an offset survey, switchbacks
        # cut straight): when most of it stays in a corridor of ways heading its way, it is those ways, not a new trail.
        k = 0
        while k < n:
            if match[k] is not None:
                k += 1
                continue
            j = k
            while j < n and match[j] is None:
                j += 1
            near = [self.alongside(samples, m, name) for m in range(k, j)]
            # Between two covered stretches, it is the network's own line only if the network joins them: a trail
            # over a gap between two unconnected paths is the missing link, and is added.
            ends_linked = not (k and j < n and on_way(match[k - 1]) and on_way(match[j])) or self.linked(match[k - 1], match[j], (j - k) * STEP)
            if ends_linked and sum(1 for x in near if x) >= DUP_SHARE * (j - k):
                last = next(x for x in near if x)
                for m in range(k, j):
                    last = near[m - k] or last
                    match[m] = last
            k = j
        # Name the ways the trail runs along: a way takes the name when most of its length is this trail.
        along = {}
        for m in match:
            if on_way(m):
                along[m[0]] = along.get(m[0], 0) + STEP
        self.stats['covered_m'] += sum(along.values())
        for wid, metres in along.items():
            w_ = self.ways[wid]
            length = sum(math.hypot(b[0] - a[0], b[1] - a[1]) for a, b in zip(w_['xy'], w_['xy'][1:])) or 1
            if not w_['path'] or metres < 0.5 * length or w_['tags'].get('source') == SOURCE and w_['tags'].get('usfs:trail_cn') == tags.get('usfs:trail_cn'):
                continue
            t, before = w_['tags'], dict(w_['tags'])
            if name and not t.get('name'):
                t['name'] = name
            elif name and not same_name(t.get('name'), name) and not same_name(t.get('alt_name'), name):
                t['alt_name'] = ';'.join(x for x in (t.get('alt_name'), name) if x)
            if tags.get('ref') and not t.get('ref'):
                t['ref'] = tags['ref']
            if tags.get('usfs:trail_cn') and not t.get('usfs:trail_cn'):
                t['usfs:trail_cn'] = tags['usfs:trail_cn']
            if t != before:
                w_['dirty'] = True
                self.named = None
                self.stats['named_ways'] += 1
        # The stretches nothing covers become new paths.
        k = 0
        while k < n:
            if match[k] is not None:
                k += 1
                continue
            j = k
            while j < n and match[j] is None:
                j += 1
            # Next to a blocked stretch, a run's end is free: it joins nothing across the closed way.
            free_start, free_end = k == 0 or not on_way(match[k - 1]), j == n or not on_way(match[j])
            if not (free_start or free_end) and self.realigned(match[k - 1], match[j], name):
                self.stats['realigned_m'] += (j - k) * STEP
            elif not self.year_round:
                self.stats['seasonal_m'] += (j - k) * STEP
            elif (j - k) * STEP >= MIN_NEW or not (free_start or free_end):
                self.add_run(samples[k - (not free_start):j + (not free_end)], None if free_start else match[k - 1],
                             None if free_end else match[j], tags, plane)
            k = j

    def linked(self, a, b, gap):
        """Whether the network already joins the points a and b ((way id, point) matches) by a walk not much longer than
        the gap between them: shared nodes only, as the router sees it."""
        if a[0] == b[0]:
            return True
        if self.graph is None:
            self.graph = {}
            for w_ in self.ways.values():
                for (p, x), (q, y) in zip(zip(w_['pts'], w_['xy']), zip(w_['pts'][1:], w_['xy'][1:])):
                    d = math.hypot(y[0] - x[0], y[1] - x[1])
                    self.graph.setdefault(p[0], []).append((q[0], d))
                    self.graph.setdefault(q[0], []).append((p[0], d))

        def ends(m):  # the two nodes around the matched point, with the distance to each
            w_ = self.ways[m[0]]
            i = min(range(len(w_['xy']) - 1), key=lambda i: project(m[1], w_['xy'][i], w_['xy'][i + 1])[1])
            return [(w_['pts'][k][0], math.hypot(w_['xy'][k][0] - m[1][0], w_['xy'][k][1] - m[1][1])) for k in (i, i + 1)]
        limit = 3 * gap + 200
        goal = dict(ends(b))
        best, heap = {}, []
        for nid, d in ends(a):
            heapq.heappush(heap, (d, nid))
        while heap:
            d, nid = heapq.heappop(heap)
            if d > limit:
                return False
            if nid in best:
                continue
            best[nid] = d
            if nid in goal and d + goal[nid] <= limit:
                return True
            for nxt, step in self.graph.get(nid, ()):
                if nxt not in best:
                    heapq.heappush(heap, (d + step, nxt))
        return False

    def realigned(self, a, b, name):
        """Whether a missing stretch between a and b is another line for a trail the network already has: both ends on
        ways with the trail's name, and those ways connected to each other (an old alignment, or a survey that left
        the mapped switchbacks). A differently named trail between the same points (a bypass) is a trail of its own."""
        if not name:
            return False
        if self.named is None:  # once per trail (and again after this trail names a way)
            self.named = {wid for wid, w_ in self.ways.items() if w_['path'] and same_trail(w_['tags'], self.tags, name)}
        named = self.named
        if a[0] not in named or b[0] not in named:
            return False
        by_node = {}
        for wid in named:
            for p in self.ways[wid]['pts']:
                by_node.setdefault(p[0], set()).add(wid)
        seen, todo = {a[0]}, [a[0]]
        while todo:
            wid = todo.pop()
            if wid == b[0]:
                return True
            for p in self.ways[wid]['pts']:
                for nxt in by_node[p[0]] - seen:
                    seen.add(nxt)
                    todo.append(nxt)
        return False

    def alongside(self, samples, k, name):
        # Directions over about 60 m on both lines, so a switchback does not read as a crossing.
        n = len(samples)
        a, b = samples[max(0, k - 3)], samples[min(n - 1, k + 3)]
        for dist, wid, i, t, q in self.near(samples[k], CORRIDOR_NAMED):
            w_ = self.ways[wid]
            if not w_['path']:
                continue
            # Up to CORRIDOR_NAMED from a path that is this trail (name, number or id). Up to CORRIDOR from a footpath
            # that names no other trail. Never onto a path that says it is another trail: two parallel trails stay two.
            if not same_trail(w_['tags'], self.tags, name) and (other_trail(w_['tags'], self.tags, name) or dist > CORRIDOR
                                                                or w_['tags'].get('highway') not in FOOTPATHS):
                continue
            c, d = w_['xy'][max(0, i - 2)], w_['xy'][min(len(w_['xy']) - 1, i + 3)]
            if bearing_diff((b[0] - a[0], b[1] - a[1]), (d[0] - c[0], d[1] - c[1])) <= CORRIDOR_ANGLE:
                return (wid, q)
        return None

    def attach(self, end, toward, plane):
        """A node for a new path's end: on the covered way it leaves, or on a way it ends on, or its own."""
        if toward and self.ways[toward[0]]['joinable']:
            return self.node_on(toward[0], toward[1], plane)  # a bridge or tunnel it leaves: joins below, at a way it ends on
        for d, wid, i, t, q in self.near(end, ATTACH):
            if self.ways[wid]['joinable']:
                return self.node_on(wid, q, plane)
        return self.new_id(), end

    def add_run(self, pts, start_match, end_match, tags, plane):
        pts = simplify(pts)
        first, last = self.attach(pts[0], start_match, plane), self.attach(pts[-1], end_match, plane)
        nodes = [first] + [(self.new_id(), q) for q in pts[1:-1]] + [last]
        # At-grade crossings with the network become junctions on both ways (not within REUSE of this path's ends).
        out = [nodes[0]]
        for (aid, a), (bid, b) in zip(nodes, nodes[1:]):
            cuts, seen = [], set()
            for c in self.cells(a, b):
                for wid, i in self.grid.get(c, ()):
                    w_ = self.ways.get(wid)
                    if not w_ or not w_['joinable'] or i + 1 >= len(w_['xy']):
                        continue
                    if (wid, i) in seen:
                        continue
                    seen.add((wid, i))
                    x = crossing(a, b, w_['xy'][i], w_['xy'][i + 1])
                    if x:
                        q = (a[0] + (b[0] - a[0]) * x[0], a[1] + (b[1] - a[1]) * x[0])
                        if min(math.hypot(q[0] - e[0], q[1] - e[1]) for e in (first[1], last[1])) > REUSE:
                            cuts.append((x[0], wid, q))
            for f, wid, q in sorted(cuts):
                # A cut renumbers that way's segments; node_on finds the nearest segment again, so each crossing
                # (a way crossed twice by one straight stretch included) gets its own junction.
                nid, at = self.node_on(wid, q, plane)
                if nid != out[-1][0]:
                    out.append((nid, at))
            # This path's own vertex lying exactly on the way it crosses: the junction node is that vertex (no second
            # node at the same spot, no zero-length edge).
            if len(out) > 1 and out[-1][0] != aid and math.hypot(out[-1][1][0] - b[0], out[-1][1][1] - b[1]) < 0.5 and (bid, b) != last:
                continue
            out.append((bid, b))
        coords = [(nid, *plane.ll(*q)) for nid, q in out]
        coords = [c for k, c in enumerate(coords) if k == 0 or c[0] != coords[k - 1][0]]
        if len(coords) < 2:
            return
        wid = self.new_id()
        w_ = {'tags': dict(tags), 'pts': [[nid, round(lat, 7), round(lon, 7)] for nid, lat, lon in coords], 'dirty': True, 'new': True, 'joinable': True, 'path': True}
        w_['xy'] = [plane.xy(p[1], p[2]) for p in w_['pts']]
        self.ways[wid] = w_
        self.index(wid, w_)
        self.named, self.graph = None, None
        self.stats['added_ways'] += 1
        self.stats['added_m'] += round(sum(math.hypot(b[0] - a[0], b[1] - a[1]) for a, b in zip(w_['xy'], w_['xy'][1:])))

    def save(self):
        for wid, w_ in self.ways.items():
            if not w_['dirty']:
                continue
            body = (json.dumps(w_['tags'], separators=(',', ':')), json.dumps(w_['pts'], separators=(',', ':')))
            lats, lons = [p[1] for p in w_['pts']], [p[2] for p in w_['pts']]
            if w_.get('new'):
                self.db.execute('INSERT INTO way VALUES (?,?,?)', (wid, *body))
                self.db.execute('INSERT INTO way_box VALUES (?,?,?,?,?)', (wid, min(lats), max(lats), min(lons), max(lons)))
                w_['new'] = False
            else:
                self.db.execute('UPDATE way SET tags=?, nodes=? WHERE id=?', (*body, wid))
            w_['dirty'] = False


def merge_all(db, region, inside, features, log=print, regions=()):
    m, t0 = Merger(db, region, inside, log, regions), time.time()
    # Longest first: a trail's main line is added before the short connectors and duplicates that run along it.
    length = lambda f: ((f.get('properties') or {}).get('emp') or 0) - ((f.get('properties') or {}).get('bmp') or 0)
    for f in sorted(features, key=lambda f: -length(f)):
        try:
            m.merge(f)
        except Exception as e:  # one odd record must not cost the region its OpenStreetMap refresh
            m.stats['failed'] += 1
            log('Forest Service trail not merged:', (f.get('properties') or {}).get('trail_cn'), repr(e))
    m.stats['seconds'] = round(time.time() - t0)
    log('Forest Service trails merged:', m.stats)
    return m.stats
