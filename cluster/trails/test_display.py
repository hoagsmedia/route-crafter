# Run by tests/conflate.test.mjs (npm test), or directly: python3 cluster/trails/test_display.py
import json, math, os, sys, unittest, warnings
warnings.simplefilter('ignore', ResourceWarning)
sys.path.insert(0, os.path.dirname(__file__))
import display
from conflate import SOURCE
from test_conflate import Net, ll, LAT, LON, KX


def layer(net):
    stats = display.build(net.db, log=lambda *a: None)
    feats = display.features(net.db, LAT - 1, LON - 1, LAT + 1, LON + 1)
    return stats, feats


def drawn(feats, way_id_of, wid):
    """Metres of way wid that the map draws."""
    total = 0.0
    for f in feats:
        if way_id_of[f['id']] != wid:
            continue
        c = f['geometry']['coordinates']
        total += sum(math.hypot((b[0] - a[0]) * KX, (b[1] - a[1]) * 110574) for a, b in zip(c, c[1:]))
    return total


def owners(net):
    return dict(net.db.execute('SELECT id, way FROM trail'))


class Display(unittest.TestCase):
    def test_a_trail_starting_exactly_on_a_tile_edge_is_drawn(self):
        # Tile edges built by adding TILE drift: a trail whose first point lay exactly on one (here 123.0 W, 40.0 N)
        # fell between two tiles and was never drawn.
        net = Net()
        net.way(1, [(0, 0), (300, 0)], highway='path', name='Edge Trail')
        stats, feats = layer(net)
        self.assertEqual(stats['trails'], 1)
        self.assertEqual(len(feats), 1)

    def test_the_same_trail_drawn_twice_is_drawn_once_keeping_the_named_line(self):
        net = Net()
        net.way(1, [(0, 0), (300, 0)], highway='path')
        net.way(2, [(0, 4), (300, 4)], highway='path', name='Bear Creek Trail')
        stats, feats = layer(net)
        own = owners(net)
        self.assertAlmostEqual(drawn(feats, own, 2), 300, delta=1)
        self.assertLess(drawn(feats, own, 1), 1)
        self.assertEqual(stats['overlaps'], {'osm-osm': 1})
        self.assertEqual(net.db.execute('SELECT way, other, hidden FROM overlap WHERE hidden=1').fetchall(), [(1, 2, 1)])

    def test_trails_that_cross_meet_or_run_apart_do_not_overlap(self):
        net = Net()
        a = net.way(1, [(0, 0), (200, 0), (400, 0)], highway='path')
        net.way(2, [(200, -150), (200, 150)], highway='path')                 # crosses at right angles
        net.way(3, [a[1], (300, 60), (400, 120)], highway='path')             # leaves a junction at an angle
        net.way(4, [(0, 25), (400, 25)], highway='path')                      # parallel, 25 m apart (other bank)
        stats, feats = layer(net)
        own = owners(net)
        self.assertEqual(stats['overlaps'], {})
        for wid, metres in ((1, 400), (2, 300), (4, 400)):
            self.assertAlmostEqual(drawn(feats, own, wid), metres, delta=1)

    def test_only_the_shared_stretch_is_hidden(self):
        net = Net()
        net.way(1, [(0, 0), (600, 0)], highway='track', name='Ridge Road')
        # a path runs along the track from 200 to 400 m, then turns away
        net.way(2, [(100, 80), (200, 3), (400, 3), (500, 90)], highway='path')
        stats, feats = layer(net)
        own = owners(net)
        self.assertAlmostEqual(drawn(feats, own, 1), 600, delta=1)
        visible = drawn(feats, own, 2)
        self.assertGreater(visible, 200)          # both ends that leave the track stay on the map
        self.assertLess(visible, 300)             # the 200 m along the track is not drawn twice
        self.assertEqual(sum(1 for f in feats if own[f['id']] == 2), 2)

    def test_opposite_directions_are_the_same_tread(self):
        net = Net()
        net.way(1, [(0, 0), (200, 0)], highway='path', name='A')
        net.way(2, [(200, 2), (0, 2)], highway='path')
        stats, _ = layer(net)
        self.assertEqual(stats['overlaps'], {'osm-osm': 1})

    def test_openstreetmap_wins_over_an_added_forest_service_line_and_unnamed_loses(self):
        net = Net()
        net.way(1, [(0, 0), (300, 0)], highway='path', name='Bear Creek Trail', source=SOURCE, **{'usfs:trail_cn': '7'})
        net.way(2, [(0, 3), (300, 3)], highway='path', name='Bear Creek Trail', ref='12W01')
        stats, feats = layer(net)
        own = owners(net)
        self.assertGreater(drawn(feats, own, 2), 299)
        self.assertLess(drawn(feats, own, 1), 1)
        self.assertEqual(stats['overlaps'], {'osm-usfs': 1})

    def test_a_closed_line_never_hides_an_open_one_and_a_path_beats_the_track_it_follows(self):
        net = Net()
        net.way(1, [(0, 0), (300, 0)], highway='path', name='Closed Path', access='no')
        net.way(2, [(0, 3), (300, 3)], highway='track')
        net.way(3, [(0, 100), (300, 100)], highway='track', name='North Road')
        net.way(4, [(0, 103), (300, 103)], highway='path', name='Pacific Crest Trail')
        _, feats = layer(net)
        own = owners(net)
        self.assertGreater(drawn(feats, own, 2), 299)
        self.assertLess(drawn(feats, own, 1), 1)
        self.assertGreater(drawn(feats, own, 4), 299)
        self.assertLess(drawn(feats, own, 3), 1)

    def test_sidewalks_and_crossings_are_not_trails(self):
        net = Net()
        net.way(1, [(0, 0), (100, 0)], highway='footway', footway='sidewalk')
        net.way(2, [(0, 10), (100, 10)], highway='footway', footway='crossing')
        net.way(3, [(0, 20), (100, 20)], highway='residential')
        net.way(4, [(0, 30), (100, 30)], highway='footway')
        _, feats = layer(net)
        self.assertEqual(sorted(owners(net)[f['id']] for f in feats), [4])

    def test_properties_for_the_map(self):
        p = display.props({'highway': 'path', 'name': 'Mist Trail', 'sac_scale': 'alpine_hiking'})
        self.assertEqual(p, {'kind': 'path', 'source': 'osm', 'rough': 2, 'closed': 0, 'name': 'Mist Trail'})
        self.assertEqual(display.props({'highway': 'track', 'access': 'private'})['closed'], 1)
        self.assertEqual(display.props({'highway': 'path', 'trail_visibility': 'bad'})['rough'], 1)
        self.assertEqual(display.props({'highway': 'footway', 'tunnel': 'yes'})['tunnel'], 1)
        self.assertNotIn('tunnel', display.props({'highway': 'footway', 'tunnel': 'no'}))
        self.assertEqual(display.props({'highway': 'path', 'source': SOURCE, 'usfs:trail_no': '3E05'})['ref'], 'FS 3E05')

    def test_order_does_not_matter(self):
        def run(order):
            net = Net()
            shapes = {1: ([(0, 0), (300, 0)], {'highway': 'path'}), 2: ([(0, 3), (300, 3)], {'highway': 'path'}),
                      3: ([(0, 6), (300, 6)], {'highway': 'track', 'name': 'Fire Road'})}
            for wid in order:
                net.way(wid, shapes[wid][0], **shapes[wid][1])
            _, feats = layer(net)
            own = owners(net)
            return {wid: round(drawn(feats, own, wid)) for wid in shapes}
        self.assertEqual(run([1, 2, 3]), run([3, 2, 1]))
        self.assertEqual(run([1, 2, 3]), {1: 0, 2: 0, 3: 300})

    def test_pieces_cut_cleanly(self):
        pts = [ll(0, 0), ll(100, 0), ll(200, 0)]
        xy = [(0, 0), (100, 0), (200, 0)]
        parts = display.pieces(pts, xy, [(50, 150)])
        self.assertEqual(len(parts), 2)
        ends = [(round((p[-1][1] - LON) * KX), round((p[0][1] - LON) * KX)) for p in parts]
        self.assertEqual(ends, [(50, 0), (200, 150)])
        self.assertEqual(display.pieces(pts, xy, [(0, 200)]), [])
        self.assertEqual(display.pieces(pts, xy, []), [pts])

    def test_a_path_zigzagging_across_a_trail_does_not_follow_it(self):
        net = Net()
        net.way(1, [(0, 0), (300, 0)], highway='path')
        zig = [(x, 6 if i % 2 else -6) for i, x in enumerate(range(0, 301, 7))]   # legs at about 60 degrees
        net.way(2, zig, highway='path')
        stats, _ = layer(net)
        self.assertEqual(stats['overlaps'], {})

    def test_overlaps_are_found_across_tile_lines_and_far_along_long_trails(self):
        net = Net()                                                    # LON is a tile line (display.TILE)
        net.way(1, [(-100, 0), (900, 0)], highway='path')
        net.way(2, [(100, 3), (900, 3)], highway='path', name='Bear Creek Trail')
        _, feats = layer(net)
        self.assertLess(drawn(feats, owners(net), 1), 250)
        net = Net()                                                    # 12 km: tiles away from its first point
        net.way(1, [(-500, 0), (11500, 0)], highway='path')
        net.way(2, [(0, 3), (1000, 3)], highway='path', name='A')
        net.way(3, [(10000, 3), (11000, 3)], highway='path', name='B')
        _, feats = layer(net)
        self.assertAlmostEqual(drawn(feats, owners(net), 1), 10000, delta=60)

    def test_short_shared_stretch_at_a_junction_is_not_an_overlap(self):
        net = Net()
        net.way(1, [(0, 0), (400, 0)], highway='path')
        net.way(2, [(200, 80), (200, 2), (225, 2), (300, 80)], highway='path')   # 25 m alongside, then away
        stats, _ = layer(net)
        self.assertEqual(stats['overlaps'], {})


class Service(unittest.TestCase):
    def test_standalone_taps_are_kept_in_region_extracts(self):
        import trails
        self.assertTrue(trails.keep_node({"amenity": "water_point"}))
        self.assertTrue(trails.keep_node({"man_made": "water_tap"}))

    """trails.py: the layer is added to a region file built without it, and /trails and /outline serve it."""
    def test_layer_added_to_an_older_file_and_served(self):
        import shutil, sqlite3, tempfile
        import conflate, trails
        tmp = tempfile.mkdtemp()
        try:
            trails.DATA, trails.REGION_DIR, trails.REGIONS = tmp, os.path.join(tmp, 'regions'), ['test/region']
            os.makedirs(trails.REGION_DIR)
            net = Net()
            net.way(1, [(0, 0), (300, 0)], highway='path')
            net.way(2, [(0, 4), (300, 4)], highway='path', name='Bear Creek Trail')
            net.db.executescript('CREATE TABLE coverage(region TEXT PRIMARY KEY, s REAL, w REAL, n REAL, e REAL);'
                                 'CREATE TABLE poi(id INTEGER PRIMARY KEY, lat REAL, lon REAL, tags TEXT NOT NULL);'
                                 'CREATE VIRTUAL TABLE poi_box USING rtree(id, s, n, w, e);'
                                 'CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT);')
            # Along the trail, by a trailhead just outside the request, and outside the box beside that same trailhead.
            for pid, lat, lon, tags in [(-1, LAT, LON, {'amenity': 'parking', 'name': 'Creek Lot'}),
                    (1, LAT + .009, LON, {'amenity': 'parking'}), (2, LAT + .011, LON, {'highway': 'trailhead'}),
                    (3, LAT + .0101, LON, {'amenity': 'parking', 'name': 'Outside'})]:
                net.db.execute('INSERT INTO poi VALUES (?,?,?,?)', (pid, lat, lon, json.dumps(tags)))
                net.db.execute('INSERT INTO poi_box VALUES (?,?,?,?,?)', (pid, lat, lat, lon, lon))
            net.db.execute('INSERT INTO coverage VALUES (?,?,?,?,?)', ('test/region', LAT - .1, LON - .1, LAT + .1, LON + .1))
            net.db.commit()
            f = trails.path('test/region')
            out = sqlite3.connect(f); net.db.backup(out); out.close()
            ring = [(LAT - .1, LON - .1), (LAT - .1, LON + .1), (LAT + .1, LON + .1), (LAT + .1, LON - .1)]
            trails.outline = lambda region, box: conflate.Region(box, [(False, ring)])
            self.assertEqual(trails.outlines()['coordinates'], [])           # no layer yet: the app keeps its own trails
            trails.add_trail_layer('test/region')
            got = trails.trails(LAT - .01, LON - .01, LAT + .01, LON + .01)['features']
            self.assertEqual([g['properties'].get('name') for g in got], ['Bear Creek Trail', 'Creek Lot', None])
            self.assertEqual(len(trails.outlines()['coordinates']), 1)
            ino = os.stat(f).st_ino
            trails.add_trail_layer('test/region')                            # already there: nothing to do
            self.assertEqual(os.stat(f).st_ino, ino)
            with sqlite3.connect(f) as db:                                   # a layer made under older rules is redone
                db.execute("UPDATE meta SET v=? WHERE k='display'", (json.dumps({'version': display.VERSION - 1}),))
            trails.local.__dict__.clear()
            trails.add_trail_layer('test/region')
            self.assertNotEqual(os.stat(f).st_ino, ino)
            with sqlite3.connect(f) as db:
                self.assertEqual(json.loads(db.execute("SELECT v FROM meta WHERE k='display'").fetchone()[0])['version'], display.VERSION)
        finally:
            trails.local.__dict__.clear()
            shutil.rmtree(tmp, ignore_errors=True)


class Parking(unittest.TestCase):
    def test_parking_area_uses_its_area_centroid_and_own_id_space(self):
        from types import SimpleNamespace
        import trails
        # An extra vertex on one edge shifts the vertex average, but not the centroid.
        valid = SimpleNamespace(valid=lambda: True)
        nodes = [SimpleNamespace(lat=lat, lon=lon, location=valid) for lat, lon in
                 [(40., -123.), (40., -122.999), (40., -122.998), (40.001, -122.998), (40.001, -123.), (40., -123.)]]
        way, tags = SimpleNamespace(id=71, nodes=nodes), {'amenity': 'parking', 'name': 'Creek Lot', 'surface': 'gravel'}
        pid, lat, lon, saved = trails.parking_poi(way, tags)
        self.assertEqual((pid, json.loads(saved)), (-71, tags))
        self.assertAlmostEqual(lat, 40.0005)
        self.assertAlmostEqual(lon, -122.999)
        nodes[2].location = SimpleNamespace(valid=lambda: False)
        self.assertIsNone(trails.parking_poi(way, tags))

    def test_distance_to_tread_and_trailheads(self):
        import trails
        box = (LAT - .1, LON - .1, LAT + .1, LON + .1)
        def poi(x, y, **tags):
            return (*ll(x, y), tags)
        def lot(x, y, **tags):
            return poi(x, y, amenity='parking', **tags)
        # The midpoint of this segment is 1 km from either vertex. A lot beyond the endpoint measures to its end.
        line = {'properties': {'kind': 'path'}, 'geometry': {'type': 'LineString', 'coordinates': [ll(x, 0)[::-1] for x in (-1000, 1000)]}}
        pois = [lot(0, 300, name='Ridge Lot'), lot(0, 301), lot(1220, 220), lot(1301, 0), lot(0, 20, access='no'),
                lot(0, 0, access='private'), poi(0, 10, amenity='toilets'), lot(0, 4000)]
        self.assertEqual(display.parking_features([line], pois, *box), [
            {'type': 'Feature', 'properties': {'kind': 'parking', 'name': 'Ridge Lot'},
             'geometry': {'type': 'Point', 'coordinates': list(ll(0, 300)[::-1])}}])
        for tags in ({'highway': 'trailhead'}, {'tourism': 'information', 'information': 'trailhead'}):
            self.assertTrue(trails.keep_node(tags))
            heads = [poi(0, 0, **tags), lot(299, 0), lot(220, 220), lot(301, 0)]
            self.assertEqual(display.parking_features([], heads, *box), [
                {'type': 'Feature', 'properties': {'kind': 'parking'},
                 'geometry': {'type': 'Point', 'coordinates': list(ll(299, 0)[::-1])}}])


    def test_only_lots_a_hiker_needs(self):
        box = (LAT - .1, LON - .1, LAT + .1, LON + .1)
        def lot(x, y, **tags):
            return (*ll(x, y), {'amenity': 'parking', **tags})
        def path(kind):
            return {'properties': {'kind': kind}, 'geometry': {'type': 'LineString', 'coordinates': [ll(x, 0)[::-1] for x in (-1000, 1000)]}}
        names = lambda feats: sorted(f['properties'].get('name', '') for f in feats)
        # Out on its own by a hiking trail: shown. The same lot in a crowd of town lots: not.
        self.assertEqual(names(display.parking_features([path('path')], [lot(0, 100, name='Pullout')], *box)), ['Pullout'])
        crowd = [lot(0, 100, name='A'), lot(200, 150, name='B'), lot(-200, 150, name='C')]
        self.assertEqual(display.parking_features([path('path')], crowd, *box), [])
        # A lot just outside the box still counts toward the crowd, so tiles agree at their edges.
        edge = (LAT - .1, LON - .1, LAT + .1, ll(0, 0)[1] + 50 / KX)
        self.assertEqual(names(display.parking_features([path('path')], crowd[:2] + [lot(400, 100, name='D')], *edge)), [])
        # Town footways and bike paths do not bring in their lots.
        for kind in ('footway', 'cycleway'):
            self.assertEqual(display.parking_features([path(kind)], [lot(0, 100, name='Pullout')], *box), [])
        # Signed trail or public-lands parking shows anywhere, crowd or not, trail or not.
        signed = [lot(0, 3000, name='Mill Creek Trailhead Parking'), lot(100, 3000, operator='USDA Forest Service'),
                  lot(-100, 3000, operator='National Park Service'), lot(0, 3100, name='Pinnacles National Park Lot'),
                  lot(50, 3050, name='Mall Garage')]
        self.assertEqual(len(display.parking_features([], signed, *box)), 4)
        self.assertTrue(all(display.trailhead_lot(t) for t in ({'name': 'Trail Head Lot'}, {'operator': 'BLM'}, {'name': 'Pinnacles NPS'})))
        self.assertFalse(any(display.trailhead_lot(t) for t in ({'name': 'Bloom Plaza'}, {'operator': 'City of San Diego'}, {})))


if __name__ == '__main__':
    unittest.main()
