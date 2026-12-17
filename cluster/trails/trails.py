# Route Crafter trail network service: OpenStreetMap paths, roads, bridges and points of interest for whole regions,
# answered from indexed SQLite files on this node's SSD in milliseconds instead of downloading every area from the
# public OpenStreetMap API (which refuses dense city areas outright and takes seconds elsewhere).
#
# Pipeline: every CHECK_MINUTES it asks Geofabrik whether a region's extract is newer than the local build (Geofabrik
# publishes daily) and rebuilds only regions that changed; POST /refresh starts a check at once (?force=1 rebuilds).
# Each region is its own file (DATA_DIR/regions/<name>.sqlite), swapped in atomically, so adding a region never
# rebuilds the others and the previous file keeps serving during a rebuild.
#
# GET /area?s=&w=&n=&e= returns Overpass-style JSON for a box inside coverage; outside coverage it answers 404 so the
# app falls back to OpenStreetMap. GET /status lists each region's build and source dates.
# GET /trails?s=&w=&n=&e= returns the map's trail layer for a box (display.py: every trail once, overlaps cleaned up)
# and GET /outline the outlines of the regions whose trail layer is ready (the app draws its own trails only there).
import glob, json, os, re, shutil, sqlite3, subprocess, sys, threading, time, urllib.request
import conflate  # Forest Service trails merged into the OpenStreetMap network (conflate.py)
import display   # the map's trail layer: every trail once, overlaps cleaned up (display.py)
import names     # trail and lake names for map search (names.py), built from the trail layer and water.py
import water     # named lakes, ponds and reservoirs for map search (water.py)
from email.utils import parsedate_to_datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

DATA = os.environ.get('DATA_DIR', '/data')
REGION_DIR = os.path.join(DATA, 'regions')
REGIONS = [r.strip() for r in os.environ.get('REGIONS', 'north-america/us/california').split(',') if r.strip()]
CHECK_MINUTES = float(os.environ.get('CHECK_MINUTES', '60'))
USFS = os.environ.get('USFS', '1') == '1'
# Named lakes for name search (water.py), found in a child process before the main pass (find_water): about 1 GiB on
# California, released before the main pass's 3 GiB (a first version, run after it in the same process, was killed at
# 4 GiB). WATER=0 turns it off.
WATER = os.environ.get('WATER', '1') == '1'
MAX_SIDE = 0.35
WALK = re.compile(r'^(path|footway|track|pedestrian|steps|bridleway|cycleway|living_street|residential|service|unclassified|tertiary|secondary|primary)$')
FREEWAY = re.compile(r'^(motorway|trunk|motorway_link|trunk_link)$')
POI = {'tourism': re.compile(r'^(camp_site|alpine_hut|wilderness_hut|viewpoint|picnic_site)$'), 'natural': re.compile(r'^(peak|spring)$'),
       'amenity': re.compile(r'^(drinking_water|water_point|shelter|toilets|parking)$'), 'man_made': re.compile(r'^water_tap$')}
UA = {'User-Agent': 'RouteCrafter/0.3 homelab trail network (checks hourly, downloads only new extracts)'}
state = {'building': None, 'errors': {}, 'checked': None}
wake = threading.Event()
layer_failed = {}  # region -> time a trail layer could not be added to its file
force = set()


def log(*a):
    print(time.strftime('%H:%M:%S'), *a, flush=True)


def name(region):
    return region.rstrip('/').split('/')[-1]


def path(region):
    return os.path.join(REGION_DIR, name(region) + '.sqlite')


def url(region):
    # Geofabrik moved extracts into a folder per region (2026-11); the old flat link now redirects to a 404.
    return f'https://download.geofabrik.de/{region}/{name(region)}-latest.osm.pbf'


def keep_way(t):
    hw = t.get('highway', '')
    return bool(WALK.match(hw) or FREEWAY.match(hw) or 'railway' in t or 'bridge' in t or 'tunnel' in t)


def closed_to_walkers(t):
    # Mirrors nodeOpen in public/routing.js: a gate or barrier a walker may not pass. Kept with its tags so the
    # router and the AI-sidewalk joins see it (ordinary way nodes are stored without tags).
    foot, access = t.get('foot'), t.get('access')
    return foot in ('no', 'private') or (access in ('no', 'private') and foot not in ('yes', 'designated', 'permissive'))


def keep_node(t):
    return display.is_trailhead(t) or any(k in t and p.match(t[k]) for k, p in POI.items()) or closed_to_walkers(t)


def parking_poi(way, tags):
    """A closed parking way as one POI at its area centroid. Incomplete or collapsed rings have no centre."""
    nodes = way.nodes
    if len(nodes) < 4 or not all(n.location.valid() for n in nodes):
        return None
    # Work relative to the first vertex: the area of a small lot is tiny beside its absolute map coordinates.
    lat, lon = nodes[0].lat, nodes[0].lon
    ring = [(n.lon - lon, n.lat - lat) for n in nodes]
    area = cx = cy = 0
    for (x, y), (u, v) in zip(ring, ring[1:]):
        cross = x * v - u * y
        area += cross
        cx += (x + u) * cross
        cy += (y + v) * cross
    if area:
        return -way.id, lat + cy / (3 * area), lon + cx / (3 * area), json.dumps(tags, separators=(',', ':'))


def remote_modified(region):
    req = urllib.request.Request(url(region), method='HEAD', headers=UA)
    with urllib.request.urlopen(req, timeout=30) as r:
        return parsedate_to_datetime(r.headers['Last-Modified']).timestamp()


def download(region, dest):
    req = urllib.request.Request(url(region), headers=UA)
    with urllib.request.urlopen(req, timeout=120) as r, open(dest + '.part', 'wb') as f:
        want = int(r.headers.get('Content-Length') or 0)
        modified = parsedate_to_datetime(r.headers['Last-Modified']).timestamp()
        shutil.copyfileobj(r, f, 1 << 20)
    got = os.path.getsize(dest + '.part')
    if want and got != want:
        raise IOError(f'{region}: download incomplete ({got} of {want} bytes)')
    os.replace(dest + '.part', dest)
    log('downloaded', region, got >> 20, 'MB')
    return modified


def build(region):
    import osmium  # installed by the deps init container (see k8s.yaml)
    work = os.path.join(DATA, 'build', name(region))
    shutil.rmtree(work, ignore_errors=True)
    os.makedirs(work)
    pbf, out = os.path.join(work, 'extract.osm.pbf'), os.path.join(work, 'region.sqlite')
    t0 = time.time()
    modified = download(region, pbf)
    lakes = find_water(region, pbf, work) if WATER else None
    db = sqlite3.connect(out)
    db.executescript('''PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF;
      CREATE TABLE way(id INTEGER PRIMARY KEY, tags TEXT NOT NULL, nodes TEXT NOT NULL);
      CREATE VIRTUAL TABLE way_box USING rtree(id, s, n, w, e);
      CREATE TABLE poi(id INTEGER PRIMARY KEY, lat REAL, lon REAL, tags TEXT NOT NULL);
      CREATE VIRTUAL TABLE poi_box USING rtree(id, s, n, w, e);
      CREATE TABLE coverage(region TEXT PRIMARY KEY, s REAL, w REAL, n REAL, e REAL);
      CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT);''')
    box = osmium.io.Reader(pbf, osmium.osm.osm_entity_bits.NOTHING).header().box()
    db.execute('INSERT INTO coverage VALUES (?,?,?,?,?)', (region, box.bottom_left.lat, box.bottom_left.lon, box.top_right.lat, box.top_right.lon))
    idx = osmium.index.create_map('sparse_file_array,' + os.path.join(work, 'nodes.idx'))
    fp = osmium.FileProcessor(pbf, osmium.osm.NODE | osmium.osm.WAY).with_locations(idx) \
        .with_filter(osmium.filter.KeyFilter('highway', 'railway', 'bridge', 'tunnel', 'tourism', 'natural', 'amenity', 'man_made', 'information', 'foot', 'access'))
    ways, boxes, pois = [], [], []
    count = 0

    def flush():
        db.executemany('INSERT OR REPLACE INTO way VALUES (?,?,?)', ways)
        db.executemany('INSERT OR REPLACE INTO way_box VALUES (?,?,?,?,?)', boxes)
        db.executemany('INSERT OR REPLACE INTO poi VALUES (?,?,?,?)', [p[:4] for p in pois])
        db.executemany('INSERT OR REPLACE INTO poi_box VALUES (?,?,?,?,?)', [(p[0], p[1], p[1], p[2], p[2]) for p in pois])
        ways.clear(); boxes.clear(); pois.clear()

    for o in fp:
        if o.is_way():
            t = dict(o.tags)
            if t.get('amenity') == 'parking' and o.is_closed():
                lot = parking_poi(o, t)
                if lot:
                    pois.append(lot)
            elif keep_way(t):
                pts = [[n.ref, round(n.lat, 7), round(n.lon, 7)] for n in o.nodes if n.location.valid()]
                if len(pts) < 2:
                    continue
                lats = [p[1] for p in pts]
                lons = [p[2] for p in pts]
                ways.append((o.id, json.dumps(t, separators=(',', ':')), json.dumps(pts, separators=(',', ':'))))
                boxes.append((o.id, min(lats), max(lats), min(lons), max(lons)))
                count += 1
        elif o.is_node():
            t = dict(o.tags)
            if keep_node(t) and o.location.valid():
                pois.append((o.id, o.location.lat, o.location.lon, json.dumps(t, separators=(',', ':'))))
        if len(ways) >= 20000 or len(pois) >= 20000:
            flush()
    flush()
    if count < 1000:
        raise RuntimeError(f'{region}: build produced almost no ways; keeping the previous file')
    del fp, idx
    os.remove(os.path.join(work, 'nodes.idx'))  # the water pass builds its own
    bounds = (box.bottom_left.lat, box.bottom_left.lon, box.top_right.lat, box.top_right.lon)
    if WATER: db.executemany('INSERT INTO meta VALUES (?,?)', water_bodies(db, lakes))
    db.executemany('INSERT INTO meta VALUES (?,?)', usfs_trails(db, region, bounds))
    db.executemany('INSERT OR REPLACE INTO meta VALUES (?,?)', trail_layer(db, region, bounds))
    db.executemany('INSERT INTO meta VALUES (?,?)', [('built', time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())),
                                                     ('source', time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(modified)))])
    db.commit()
    db.close()
    os.makedirs(REGION_DIR, exist_ok=True)
    os.replace(out, path(region))
    os.utime(path(region), (modified, modified))  # the file's mtime records which extract it was built from
    shutil.rmtree(work, ignore_errors=True)
    log('built', region, count, 'ways', round(time.time() - t0), 's')


def find_water(region, pbf, work):
    """Named lakes and ponds for name search (water.py), found in a child process before the main pass, so the two
    never hold memory at once (together they came within 1% of the pod's 4 GiB). (rows, seconds), or the error."""
    out, t0 = os.path.join(work, 'water.json'), time.time()
    try:
        subprocess.run([sys.executable, water.__file__, pbf, work, out], check=True, timeout=3600)
        with open(out) as f:
            return [tuple(r) for r in json.load(f)], round(time.time() - t0)
    except Exception as e:
        log('water bodies failed:', region, repr(e))
        return e


def water_bodies(db, found):
    """The lakes found before the main pass, written to the region file, as meta rows. A failure costs lake search,
    not the build."""
    if isinstance(found, Exception):
        db.execute('DROP TABLE IF EXISTS water')
        return [('water_error', repr(found)[:300])]
    rows, seconds = found
    return [('water', json.dumps({'water': water.write(db, rows), 'seconds': seconds}, separators=(',', ':')))]


def usfs_trails(db, region, box):
    # Forest Service trails for the region, kept on disk: when the agency service is down, the last download is merged
    # again so a rebuild never drops trails it had. Returns meta rows describing what was merged.
    if not USFS:
        return []
    cache = os.path.join(DATA, 'usfs', name(region) + '.json')
    pending = cache + '.pending'

    def read(path):
        try:
            with open(path) as f:
                saved = json.load(f)
            return saved if isinstance(saved.get('features'), list) else None
        except (OSError, ValueError, AttributeError):
            return None
    try:
        features, fetched = conflate.fetch(box, UA, log), time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())
        saved = read(cache)  # a damaged saved copy never blocks a healthy download
        had = len(saved['features']) if saved else 0
        if len(features) < had / 2:
            # A region does not lose half its forest trails between two downloads, unless the agency really removed
            # them: a smaller download is kept aside and accepted when the next one agrees (or USFS_ACCEPT_SMALLER=1).
            earlier = read(pending)
            if not (os.environ.get('USFS_ACCEPT_SMALLER') == '1' or earlier and abs(len(earlier['features']) - len(features)) <= 0.1 * len(features)):
                os.makedirs(os.path.dirname(cache), exist_ok=True)
                with open(pending + '.part', 'w') as f:
                    json.dump({'fetched': fetched, 'features': features}, f)
                os.replace(pending + '.part', pending)
                raise IOError(f'Forest Service trails: {len(features)} segments where the last download had {had} '
                              '(kept aside; accepted if the next download agrees)')
        if os.path.exists(pending):
            os.remove(pending)
        os.makedirs(os.path.dirname(cache), exist_ok=True)
        with open(cache + '.part', 'w') as f:
            json.dump({'fetched': fetched, 'features': features}, f)
        os.replace(cache + '.part', cache)
        note = []
    except Exception as e:
        log('Forest Service trails download failed:', e)
        saved = read(cache)
        if not saved:
            return [('usfs_error', str(e))]
        features, fetched, note = saved['features'], saved['fetched'], [('usfs_error', f'{e} (merged the {saved["fetched"]} download)')]
    stats = conflate.merge_all(db, region, outline(region, box), features, log, REGIONS)
    return [('usfs', json.dumps(stats, separators=(',', ':'))), ('usfs_fetched', fetched)] + note


def trail_layer(db, region, bounds):
    """The map's trail layer and the region outline it covers, as meta rows. A failure leaves the region without its
    own trail layer (the app then draws OpenStreetMap's trails there), never without its routing network."""
    try:
        stats = display.build(db, log)
        rings = outline(region, bounds).rings
        polys = [[[[lon, lat] for lat, lon in conflate.simplify(ring + ring[:1], .001)]] for hole, ring in rings if not hole]
        if not polys:
            s, w, n, e = bounds
            polys = [[[[w, s], [e, s], [e, n], [w, n], [w, s]]]]
        return [('display', json.dumps(stats, separators=(',', ':'))),
                ('outline', json.dumps({'type': 'MultiPolygon', 'coordinates': polys}, separators=(',', ':')))] + name_index(db, region)
    except Exception as e:
        log('trail layer failed:', region, repr(e))
        db.executescript('DROP TABLE IF EXISTS trail; DROP TABLE IF EXISTS trail_box; DROP TABLE IF EXISTS overlap; '
                         'DROP TABLE IF EXISTS trail_name; DROP TABLE IF EXISTS trail_name_word;')  # no names for a missing layer
        return [('display_error', repr(e)[:300])]


def name_index(db, region):
    """The trail-name index, as meta rows. A failure leaves the region without name search, never without its layer."""
    try:
        return [('names', json.dumps(names.build(db, log), separators=(',', ':')))]
    except Exception as e:
        log('trail names failed:', region, repr(e))
        try:  # its own try: a failed cleanup must not reach trail_layer's handler and cost the layer
            db.executescript('DROP TABLE IF EXISTS trail_name; DROP TABLE IF EXISTS trail_name_word;')
        except Exception as cleanup:
            log('trail names cleanup failed:', region, repr(cleanup))
        return [('names_error', repr(e)[:300])]


def add_trail_layer(region):
    """A region file built before the trail layer existed gets it without a new download: on a copy, swapped in."""
    f = path(region)
    with sqlite3.connect(f'file:{f}?mode=ro', uri=True) as db:
        row = db.execute("SELECT v FROM meta WHERE k='display'").fetchone()
        layer_ok = row and json.loads(row[0]).get('version') == display.VERSION or \
            db.execute("SELECT 1 FROM meta WHERE k='display_error'").fetchone()  # failed once: the next build retries
        row = db.execute("SELECT v FROM meta WHERE k='names'").fetchone()
        names_ok = not layer_ok or not db.execute("SELECT 1 FROM sqlite_master WHERE name='trail'").fetchone() or \
            row and json.loads(row[0]).get('version') == names.VERSION or db.execute("SELECT 1 FROM meta WHERE k='names_error'").fetchone()
        if layer_ok and names_ok:
            return
        box = db.execute('SELECT s, w, n, e FROM coverage LIMIT 1').fetchone()
    state['building'] = region
    work = os.path.join(DATA, 'build', name(region) + '-layer')
    shutil.rmtree(work, ignore_errors=True)
    os.makedirs(work)
    copy, t0, modified = os.path.join(work, 'region.sqlite'), time.time(), os.path.getmtime(f)
    shutil.copyfile(f, copy)
    db = sqlite3.connect(copy)
    if not layer_ok:
        db.execute("DELETE FROM meta WHERE k IN ('display', 'display_error', 'outline', 'names', 'names_error')")
        db.executemany('INSERT OR REPLACE INTO meta VALUES (?,?)', trail_layer(db, region, box))
    else:  # the layer is current; only the name index is new
        db.execute("DELETE FROM meta WHERE k IN ('names', 'names_error')")
        db.executemany('INSERT OR REPLACE INTO meta VALUES (?,?)', name_index(db, region))
    db.commit()
    db.close()
    os.replace(copy, f)
    os.utime(f, (modified, modified))  # still the same extract
    shutil.rmtree(work, ignore_errors=True)
    log('trail layer added to', region, round(time.time() - t0), 's')


def outline(region, box):
    # The region's own boundary from Geofabrik (kept on disk), so Forest Service trails just over the border, inside
    # the extract's bounding box but outside its data, are left to their own region. Without it: the bounding box.
    cache = os.path.join(DATA, 'usfs', name(region) + '.poly')
    os.makedirs(os.path.dirname(cache), exist_ok=True)
    try:
        with urllib.request.urlopen(urllib.request.Request(f'https://download.geofabrik.de/{region}/{name(region)}.poly', headers=UA), timeout=60) as r:
            text = r.read().decode()
        rings = conflate.parse_poly(text)
        assert rings, 'empty outline'
        with open(cache + '.part', 'w') as f:
            f.write(text)
        os.replace(cache + '.part', cache)
    except Exception as e:
        log('region outline download failed:', e)
        try:
            with open(cache) as f:
                rings = conflate.parse_poly(f.read())
        except OSError:
            log('using the bounding box for', region)
            rings = []
    return conflate.Region(box, rings)


def adopt_legacy():
    # The first deployment built one combined file; keep serving it as the first region's file until that rebuilds.
    legacy = os.path.join(DATA, 'trails.sqlite')
    if os.path.exists(legacy) and REGIONS and not os.path.exists(path(REGIONS[0])):
        os.makedirs(REGION_DIR, exist_ok=True)
        os.replace(legacy, path(REGIONS[0]))
        log('adopted the earlier combined build as', name(REGIONS[0]))
    shutil.rmtree(os.path.join(DATA, 'build'), ignore_errors=True)
    wanted = {path(r) for r in REGIONS}
    for f in glob.glob(os.path.join(REGION_DIR, '*.sqlite')):
        if f not in wanted:
            os.remove(f)
            log('removed region no longer configured:', os.path.basename(f))


def refresher():
    while True:
        state['checked'] = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())
        for region in REGIONS:
            try:
                local = os.path.getmtime(path(region)) if os.path.exists(path(region)) else 0
                if region in force or remote_modified(region) > local + 60:
                    force.discard(region)
                    state['building'] = region
                    build(region)
                state['errors'].pop(region, None)
            except Exception as e:  # keep serving the previous file; the next check retries
                state['errors'][region] = str(e)
                log('build failed:', region, e)
            finally:
                state['building'] = None
            # A file built before the trail layer (or under older layer rules) gets it here. Separately, so a failure
            # never holds up the region's rebuilds, and tried again only after a day (it copies the whole file).
            if os.path.exists(path(region)) and time.time() - layer_failed.get(region, 0) > 86400:
                try:
                    add_trail_layer(region)
                except Exception as e:
                    layer_failed[region] = time.time()
                    log('trail layer not added:', region, repr(e))
                finally:
                    state['building'] = None
                    shutil.rmtree(os.path.join(DATA, 'build', name(region) + '-layer'), ignore_errors=True)
        wake.wait(CHECK_MINUTES * 60)
        wake.clear()


local = threading.local()


def connections():
    out = []
    cache = getattr(local, 'dbs', {})
    for f in sorted(glob.glob(os.path.join(REGION_DIR, '*.sqlite'))):
        ino = os.stat(f).st_ino
        if cache.get(f, (None, None))[0] != ino:  # new file, or a rebuild replaced it
            cache[f] = (ino, sqlite3.connect(f'file:{f}?mode=ro', uri=True, check_same_thread=False))
        out.append(cache[f][1])
    local.dbs = cache
    return out


def area(s, w, n, e):
    dbs = connections()
    if not dbs:
        return 503, {'error': 'Trail network is still being built.'}
    covering = [db for db in dbs if db.execute('SELECT 1 FROM coverage WHERE n>=? AND s<=? AND e>=? AND w<=? LIMIT 1', (s, n, w, e)).fetchone()]
    if not any(db.execute('SELECT 1 FROM coverage WHERE s<=? AND w<=? AND n>=? AND e>=? LIMIT 1', (s, w, n, e)).fetchone() for db in covering):
        return 404, {'error': 'Outside the homelab trail network.'}
    nodes, ways, seen, built = {}, [], set(), []
    for db in covering:
        for wid, tags, pts in db.execute('SELECT way.id, tags, nodes FROM way_box JOIN way ON way.id=way_box.id WHERE way_box.n>=? AND way_box.s<=? AND way_box.e>=? AND way_box.w<=?', (s, n, w, e)):
            if wid in seen:
                continue
            seen.add(wid)
            pts = json.loads(pts)
            for nid, lat, lon in pts:
                nodes.setdefault(nid, {'type': 'node', 'id': nid, 'lat': lat, 'lon': lon})
            ways.append({'type': 'way', 'id': wid, 'nodes': [p[0] for p in pts], 'tags': json.loads(tags)})
        for pid, lat, lon, tags in db.execute('SELECT poi.id, lat, lon, tags FROM poi_box JOIN poi ON poi.id=poi_box.id WHERE poi_box.s>=? AND poi_box.n<=? AND poi_box.w>=? AND poi_box.e<=?', (s, n, w, e)):
            nodes[pid] = {'type': 'node', 'id': pid, 'lat': lat, 'lon': lon, 'tags': json.loads(tags)}
        b = db.execute("SELECT v FROM meta WHERE k='built'").fetchone()
        if b:
            built.append(b[0])
    return 200, {'elements': list(nodes.values()) + ways, 'built': min(built) if built else None}


def trails(s, w, n, e):
    """Trail lines and nearby parking across the ready regions, including along their shared borders."""
    feats, pois = [], {}
    # Trailheads just outside the box can serve lots inside. The R-tree rounds outwards, so query by overlap.
    dy, dx = display.parking_margin(max(abs(s), abs(n)))
    for db in connections():
        if db.execute("SELECT 1 FROM sqlite_master WHERE name='trail'").fetchone():
            feats += display.features(db, s, w, n, e)
            for pid, lat, lon, tags in db.execute('SELECT poi.id, lat, lon, tags FROM poi_box JOIN poi ON poi.id=poi_box.id '
                    'WHERE poi_box.n>=? AND poi_box.s<=? AND poi_box.e>=? AND poi_box.w<=?', (s - dy, n + dy, w - dx, e + dx)):
                pois[pid] = (lat, lon, json.loads(tags))
    feats += display.parking_features(feats, pois.values(), s, w, n, e)
    return {'type': 'FeatureCollection', 'features': feats}


def name_search(q, lat, lng, limit):
    """Named trails and lakes across every region file whose name index is current (names.py)."""
    return names.ranked([names.search(db, q, lat, lng, limit) for db in connections()
                         if db.execute("SELECT 1 FROM pragma_table_info('trail_name') WHERE name='kind'").fetchone()], limit)


def outlines():
    polys = []
    for db in connections():
        row = db.execute("SELECT v FROM meta WHERE k='outline'").fetchone()
        if row and db.execute("SELECT 1 FROM sqlite_master WHERE name='trail'").fetchone():
            polys += json.loads(row[0])['coordinates']
    return {'type': 'MultiPolygon', 'coordinates': polys}


def status():
    regions = []
    for region in REGIONS:
        f = path(region)
        info = {'region': region, 'ready': os.path.exists(f)}
        if info['ready']:
            db = sqlite3.connect(f'file:{f}?mode=ro', uri=True)
            info.update(dict(db.execute('SELECT k, v FROM meta').fetchall()))
            info['source'] = info.get('source') or time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(os.path.getmtime(f)))
            info['megabytes'] = os.path.getsize(f) >> 20
            db.close()
        if region in state['errors']:
            info['error'] = state['errors'][region]
        regions.append(info)
    return {'regions': regions, 'building': state['building'], 'checked': state['checked'], 'checkMinutes': CHECK_MINUTES}


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def send(self, code, value):
        body = json.dumps(value, separators=(',', ':')).encode()
        self.send_response(code)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        u = urlparse(self.path)
        if u.path != '/refresh':
            return self.send(404, {'error': 'Not found.'})
        if parse_qs(u.query).get('force') == ['1']:
            force.update(REGIONS)
        wake.set()
        self.send(202, {'ok': True, 'force': sorted(force)})

    def do_GET(self):
        u = urlparse(self.path)
        ready = bool(glob.glob(os.path.join(REGION_DIR, '*.sqlite')))
        if u.path == '/healthz':
            return self.send(200, {'ok': True, 'building': state['building'], 'ready': ready})
        if u.path == '/ready':
            return self.send(200 if ready else 503, {'ready': ready})
        if u.path == '/status':
            return self.send(200, status())
        if u.path == '/outline':
            return self.send(200, outlines())
        if u.path == '/names':
            # GET /names?q=<2-100 characters>&lat=&lng=&limit=<1-25, default 10>: named trails and lakes anywhere in coverage.
            try:
                a = parse_qs(u.query)
                q = a.get('q', [''])[0].strip()
                assert 2 <= len(q) <= 100
                lat = float(a['lat'][0]) if 'lat' in a else None
                lng = float(a['lng'][0]) if 'lng' in a else None
                assert (lat is None) == (lng is None) and (lat is None or -90 <= lat <= 90 and -180 <= lng <= 180)
                limit = int(a.get('limit', ['10'])[0])
                assert 1 <= limit <= 25
            except Exception:
                return self.send(400, {'error': 'Give q (2-100 characters), optionally lat and lng together, and limit 1-25.'})
            t0 = time.time()
            found = name_search(q, lat, lng, limit)
            log('names', repr(q[:40]), len(found), 'found', round((time.time() - t0) * 1000), 'ms')
            return self.send(200, {'results': found})
        if u.path not in ('/area', '/trails'):
            return self.send(404, {'error': 'Not found.'})
        try:
            q = {k: float(v[0]) for k, v in parse_qs(u.query).items() if k in ('s', 'w', 'n', 'e')}
            s, w, n, e = q['s'], q['w'], q['n'], q['e']
            assert -90 <= s < n <= 90 and -180 <= w < e <= 180 and n - s <= MAX_SIDE and e - w <= MAX_SIDE
        except Exception:
            return self.send(400, {'error': 'Give s, w, n, e for an area at most 0.35 degrees on a side.'})
        t0 = time.time()
        if u.path == '/trails':
            return self.send(200, trails(s, w, n, e))
        code, value = area(s, w, n, e)
        self.send(code, value)
        if code == 200:
            log('area', s, w, n, e, len(value['elements']), 'elements', round((time.time() - t0) * 1000), 'ms')

    def log_message(self, *a):
        pass


if __name__ == '__main__':
    os.makedirs(REGION_DIR, exist_ok=True)
    adopt_legacy()
    threading.Thread(target=refresher, daemon=True).start()
    port = int(os.environ.get('PORT', '8080'))
    log('serving on', port, '| regions:', ', '.join(REGIONS), '| checks every', CHECK_MINUTES, 'min')
    ThreadingHTTPServer(('', port), Handler).serve_forever()
