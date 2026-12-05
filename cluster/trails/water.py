# Named water bodies for map search: lakes, ponds, reservoirs and dry lakes, so a lake can be found by name anywhere in a
# region, not only near the map (names.py indexes them with the trails; trails.py serves them at /names).
#
# One pass over the region's OpenStreetMap extract, after the trail network is built. osmium assembles areas (closed
# ways and multipolygon relations) for only the tag values below, so the millions of other land-use areas are never
# built. A feature counts when it is named and is:
#   - open water (natural=water) that is not a river, stream, canal or other moving or artificial channel;
#   - a reservoir or basin (landuse=reservoir, landuse=basin);
#   - a mudflat, wetland, sand or salt flat whose name says it is a lake ("Silurian Lake" is natural=mud,
#     intermittent=yes; "Soda Lake" a salt flat).
# For each: its name, a type (lake, pond, reservoir, dry lake, wetland), a point inside it to show (the centroid of its
# largest outer ring, or a point inside that ring when the centroid falls outside, as for a crescent), its bounds and
# its area. Table written into the region file: water(id, name, type, lat, lon, s, w, n, e, km2).
import math, os, re, time

TAGS = [('natural', 'water'), ('landuse', 'reservoir'), ('landuse', 'basin'), ('landuse', 'salt_pond'),
        ('natural', 'mud'), ('natural', 'wetland'), ('natural', 'sand'), ('natural', 'bare_rock'), ('natural', 'salt')]
NOT_STILL = {'river', 'stream', 'canal', 'ditch', 'drain', 'wastewater', 'pool', 'fountain', 'moat', 'fish_pass', 'lock',
             'rapids', 'stream_pool', 'tidal_channel', 'oxbow_channel'}
LAKE_WORDS = re.compile(r'\b(lake|lakes|pond|ponds|playa|lagoon|tarn|sink|slough|reservoir|laguna|lago)\b', re.I)


def classify(t):
    """The water type of a feature's tags, or None when it is not a named water body."""
    name = (t.get('name') or '').strip()
    if not name:
        return None
    n, lu, w = t.get('natural'), t.get('landuse'), t.get('water')
    dry = t.get('intermittent') == 'yes' or w == 'intermittent'
    if n == 'water':
        if w in NOT_STILL or t.get('waterway'):
            return None
        if w == 'reservoir':
            return 'reservoir'
        if w == 'pond' or re.search(r'\bponds?\b', name, re.I):
            return 'pond'
        return 'dry lake' if dry else 'lake'
    if lu in ('reservoir', 'basin'):
        return 'reservoir' if lu == 'reservoir' or re.search(r'\breservoir\b', name, re.I) else \
            'pond' if re.search(r'\bponds?\b', name, re.I) else 'reservoir' if lu == 'reservoir' else None
    if n in ('mud', 'sand', 'bare_rock', 'salt') or lu == 'salt_pond':
        return 'dry lake' if LAKE_WORDS.search(name) else None
    if n == 'wetland':
        return 'wetland' if LAKE_WORDS.search(name) else None
    return None


def ring_area(ring, k):
    """Signed area of a [(lat, lon)] ring in square metres (local plane, k = metres per degree of longitude)."""
    return sum((a[1] * k) * (b[0] * 110574) - (b[1] * k) * (a[0] * 110574) for a, b in zip(ring, ring[1:] + ring[:1])) / 2


def inside(ring, lat, lon):
    hit = False
    for (y1, x1), (y2, x2) in zip(ring, ring[1:] + ring[:1]):
        if (y1 > lat) != (y2 > lat) and lon < x1 + (lat - y1) * (x2 - x1) / (y2 - y1):
            hit = not hit
    return hit


def label_point(ring, k):
    """A point inside the ring: its centroid, or, when that is outside (a crescent), the middle of the widest span of
    the ring along the centroid's latitude."""
    A = ring_area(ring, k)
    if abs(A) < 1e-6:
        return ring[0]
    cx = cy = 0.0
    for a, b in zip(ring, ring[1:] + ring[:1]):
        x1, y1, x2, y2 = a[1] * k, a[0] * 110574, b[1] * k, b[0] * 110574
        f = x1 * y2 - x2 * y1
        cx, cy = cx + (x1 + x2) * f, cy + (y1 + y2) * f
    lat, lon = cy / (6 * A) / 110574, cx / (6 * A) / k
    if inside(ring, lat, lon):
        return (lat, lon)
    xs = sorted(x1 + (lat - y1) * (x2 - x1) / (y2 - y1)
                for (y1, x1), (y2, x2) in zip(ring, ring[1:] + ring[:1]) if (y1 > lat) != (y2 > lat))
    spans = [(b - a, (a + b) / 2) for a, b in zip(xs[::2], xs[1::2])]
    return (lat, max(spans)[1]) if spans else ring[0]


def shape(polygons):
    """polygons: [(outer [(lat, lon)], [inner rings])]. Label point, bounds and area in km²."""
    lats = [p[0] for o, _ in polygons for p in o]
    lons = [p[1] for o, _ in polygons for p in o]
    k = 111320 * math.cos(math.radians((min(lats) + max(lats)) / 2))
    m2 = sum(abs(ring_area(o, k)) - sum(abs(ring_area(i, k)) for i in inner) for o, inner in polygons)
    largest = max(polygons, key=lambda p: abs(ring_area(p[0], k)))[0]
    lat, lon = label_point(largest, k)
    return {'lat': lat, 'lon': lon, 's': min(lats), 'w': min(lons), 'n': max(lats), 'e': max(lons), 'km2': max(0.0, m2 / 1e6)}


def copy_named(pbf, small):
    """Copies the named water bodies (closed ways and multipolygons classify() keeps), the ways they are drawn from
    and those ways' nodes, into `small`. The ids wanted (under a million on California) are kept in plain sets:
    pyosmium's BackReferenceWriter and IdFilter mark ids in a bitmap as long as the largest node id, about 1.7 GiB."""
    import osmium
    relations, ways, nodes = set(), set(), set()
    for o in osmium.FileProcessor(pbf, osmium.osm.WAY | osmium.osm.RELATION).with_filter(osmium.filter.TagFilter(*TAGS)):
        if not classify(dict(o.tags)):
            continue
        if o.is_relation():
            relations.add(o.id)
            ways.update(m.ref for m in o.members if m.type == 'w')
        else:
            ways.add(o.id)
    # Every way's nodes, the multipolygons' member ways included (a closed way already kept is read again: harmless).
    if ways:
        for o in osmium.FileProcessor(pbf, osmium.osm.WAY).with_filter(osmium.filter.IdFilter(ways)):
            nodes.update(n.ref for n in o.nodes)
    with osmium.SimpleWriter(small, overwrite=True) as out:
        # Nodes checked against the set in Python: an IdFilter marks its ids in a bitmap as long as the largest one,
        # about 1.7 GiB for node ids (13 billion and counting). Way ids are ten times smaller: the filter is fine there.
        class Nodes(osmium.SimpleHandler):
            def node(self, o):
                if o.id in nodes:
                    out.add_node(o)
        Nodes().apply_file(pbf)
        for kind, ids, add in ((osmium.osm.WAY, ways, out.add_way), (osmium.osm.RELATION, relations, out.add_relation)):
            if ids:
                for o in osmium.FileProcessor(pbf, kind).with_filter(osmium.filter.IdFilter(ids)):
                    add(o)


def extract(pbf, work, log=print):
    """Named water bodies in an OpenStreetMap file, as rows for the water table.

    In two steps, so it fits a small machine whatever the extract's size: the named features classify() keeps are
    copied, with the ways and nodes they are drawn from, into a small file of their own (copy_named); then areas are
    built from that file with a sparse in-memory location index ('flex_mem' would lay out a dense array as long as the
    largest node id: about 1.7 GiB). Building areas straight from a whole state's extract kept
    every node's location and went past 4 GiB on California."""
    import osmium  # installed by the deps init container (see k8s.yaml)
    small = os.path.join(work, 'water.osm.pbf')
    copy_named(pbf, small)
    fp = osmium.FileProcessor(small, osmium.osm.NODE | osmium.osm.WAY | osmium.osm.RELATION) \
        .with_locations(osmium.index.create_map('sparse_mem_array')) \
        .with_areas(osmium.filter.TagFilter(*TAGS)).with_filter(osmium.filter.EntityFilter(osmium.osm.AREA))
    # Only the assembled areas reach Python; the nodes, ways and relations they are built from stay in C++.
    rows, skipped = [], 0
    for o in fp:
        if not o.is_area():
            continue
        t = dict(o.tags)
        kind = classify(t)
        if not kind:
            continue
        try:
            polygons = [([(n.lat, n.lon) for n in outer][:-1], [[(n.lat, n.lon) for n in inner][:-1] for inner in o.inner_rings(outer)])
                        for outer in o.outer_rings()]
            polygons = [(o_, i_) for o_, i_ in polygons if len(o_) >= 3]
            if not polygons:
                continue
            g = shape(polygons)
        except Exception:  # a broken geometry (missing node locations) loses that one feature, not the build
            skipped += 1
            continue
        rows.append((t['name'].strip(), kind, round(g['lat'], 6), round(g['lon'], 6), g['s'], g['w'], g['n'], g['e'], round(g['km2'], 4)))
    del fp
    os.remove(small)
    log('water bodies:', len(rows), 'named', '| skipped (broken geometry):', skipped)
    return rows


def write(db, rows):
    db.executescript('''DROP TABLE IF EXISTS water;
      CREATE TABLE water(id INTEGER PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL, lat REAL, lon REAL,
                         s REAL, w REAL, n REAL, e REAL, km2 REAL);''')
    db.executemany('INSERT INTO water(name, type, lat, lon, s, w, n, e, km2) VALUES (?,?,?,?,?,?,?,?,?)', rows)
    return len(rows)


if __name__ == '__main__':
    # Run by trails.py as a child process before the region's main pass, so the two never hold memory at once: the
    # rows go to a JSON file, and all of this process's memory goes back when it ends.
    import json, sys
    pbf_path, work_dir, out_path = sys.argv[1:4]
    with open(out_path, 'w') as f:
        json.dump(extract(pbf_path, work_dir, log=lambda *a: print(time.strftime('%H:%M:%S'), *a, flush=True)), f)
