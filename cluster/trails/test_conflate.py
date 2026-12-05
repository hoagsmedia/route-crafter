# Run by tests/conflate.test.mjs (npm test), or directly: python3 cluster/trails/test_conflate.py
import json, math, os, sqlite3, sys, unittest, warnings
warnings.simplefilter('ignore', ResourceWarning)  # the in-memory test databases
sys.path.insert(0, os.path.dirname(__file__))
import conflate

LAT, LON = 40.0, -123.0
KX = 111320 * math.cos(math.radians(LAT))


def ll(x, y):
    """Metres east/north of a fixed point, as (lat, lon)."""
    return (LAT + y / 110574, LON + x / KX)


class Net:
    def __init__(self):
        self.db = sqlite3.connect(':memory:')
        self.db.executescript('CREATE TABLE way(id INTEGER PRIMARY KEY, tags TEXT NOT NULL, nodes TEXT NOT NULL);'
                              'CREATE VIRTUAL TABLE way_box USING rtree(id, s, n, w, e);')
        self.nid = 1000

    def way(self, wid, xys, **tags):
        pts = []
        for p in xys:
            if isinstance(p, int):  # an existing node id: a junction shared with another way
                pts.append(self.find(p))
                continue
            self.nid += 1
            pts.append([self.nid, *ll(*p)])
        self.db.execute('INSERT INTO way VALUES (?,?,?)', (wid, json.dumps(tags), json.dumps(pts)))
        self.db.execute('INSERT INTO way_box VALUES (?,?,?,?,?)', (wid, min(p[1] for p in pts), max(p[1] for p in pts), min(p[2] for p in pts), max(p[2] for p in pts)))
        return [p[0] for p in pts]

    def find(self, nid):
        for (nodes,) in self.db.execute('SELECT nodes FROM way'):
            for p in json.loads(nodes):
                if p[0] == nid:
                    return p
        raise KeyError(nid)

    def ways(self):
        return {wid: (json.loads(t), json.loads(n)) for wid, t, n in self.db.execute('SELECT id, tags, nodes FROM way')}

    def merge(self, *features, failures=0):
        stats = conflate.merge_all(self.db, 'test/region', conflate.Region((LAT - 1, LON - 1, LAT + 1, LON + 1)), list(features), log=lambda *a: None)
        assert stats['failed'] == failures, stats  # a record that fails is a bug, never silently skipped in tests
        return stats


def trail(xys, name='BEAR CREEK', no='12W01', cn='111', **props):
    return {'type': 'Feature', 'geometry': {'type': 'LineString', 'coordinates': [[ll(*p)[1], ll(*p)[0]] for p in xys]},
            'properties': {'trail_name': name, 'trail_no': no, 'trail_cn': cn, 'bmp': 0, 'emp': 1, 'hiker_pedestrian_managed': '01/01-12/31', **props}}


def added(net):
    return {wid: v for wid, v in net.ways().items() if v[0].get('source') == conflate.SOURCE}


class Conflate(unittest.TestCase):
    def test_a_trail_mapped_in_both_sources_stays_one_way_and_gains_the_name(self):
        net = Net()
        net.way(1, [(0, 0), (500, 0), (1000, 0)], highway='path')
        # The Forest Service line wanders up to 20 m off the mapped one.
        stats = net.merge(trail([(0, 15), (250, -20), (500, 10), (750, -15), (1000, 12)]))
        self.assertEqual(added(net), {})
        tags = net.ways()[1][0]
        self.assertEqual((tags['name'], tags['ref']), ('Bear Creek Trail', '12W01'))
        self.assertGreater(stats['covered_m'], 900)

    def test_an_existing_name_is_kept_and_the_forest_service_name_becomes_alt_name(self):
        net = Net()
        net.way(1, [(0, 0), (1000, 0)], highway='path', name='Bear Creek Trail 12W01')
        net.way(2, [(0, 200), (1000, 200)], highway='path', name='Ridge Route')
        net.merge(trail([(0, 5), (1000, 5)]), trail([(0, 205), (1000, 205)], name='HIGH LINE', cn='222'))
        ways = net.ways()
        self.assertEqual(ways[1][0]['name'], 'Bear Creek Trail 12W01')
        self.assertNotIn('alt_name', ways[1][0])  # the same trail by another spelling
        self.assertEqual((ways[2][0]['name'], ways[2][0]['alt_name']), ('Ridge Route', 'High Line Trail'))

    def test_a_missing_branch_is_added_and_joined_where_it_leaves_the_mapped_trail(self):
        net = Net()
        main = net.way(1, [(0, 0), (1000, 0)], highway='path', name='Bear Creek Trail')
        # Follows the mapped trail for 500 m, then climbs away from it for 800 m.
        net.merge(trail([(0, 0), (500, 0), (500, 800)], name='EAGLE PEAK', cn='333'))
        new = list(added(net).values())
        self.assertEqual(len(new), 1)
        tags, pts = new[0]
        self.assertEqual((tags['name'], tags['highway'], tags['foot']), ('Eagle Peak Trail', 'path', 'designated'))
        start = pts[0][0]
        self.assertIn(start, [p[0] for p in net.ways()[1][1]], 'the branch starts on a node of the mapped trail')
        self.assertTrue(all(-10**12 < p[0] < 0 for p in pts[1:]), 'new nodes have ids of their own')

    def test_a_missing_trail_joins_ways_it_crosses_but_not_a_bridge(self):
        net = Net()
        net.way(1, [(-500, 300), (500, 300)], highway='track')
        net.way(2, [(-500, 600), (500, 600)], highway='secondary', bridge='yes', layer='1')
        net.merge(trail([(0, -100), (0, 900)], name='CROSSING', cn='444'))
        (tags, pts), = added(net).values()
        ids = [p[0] for p in pts]
        track = [p[0] for p in net.ways()[1][1]]
        bridge = [p[0] for p in net.ways()[2][1]]
        self.assertEqual(len(set(ids) & set(track)), 1, 'one junction with the track it crosses')
        self.assertEqual(set(ids) & set(bridge), set(), 'passes under the bridge without joining it')

    def test_a_trail_on_a_private_road_gains_no_access_but_one_beside_it_is_its_own_path(self):
        # On the road (10 m): OpenStreetMap's restriction stands and nothing is added. 60 m away: a path of its own.
        net = Net()
        net.way(1, [(0, 0), (1000, 0)], highway='track', access='private', name='Ranch Road')
        stats = net.merge(trail([(0, 10), (1000, 10)], name='ON RANCH ROAD', cn='777'))
        self.assertEqual(added(net), {})
        self.assertGreater(stats['blocked_m'], 900)
        net.merge(trail([(0, 60), (1000, 60)], name='VALLEY LOOP', cn='778'))
        (tags, pts), = added(net).values()
        self.assertEqual(set(p[0] for p in pts) & set(p[0] for p in net.ways()[1][1]), set())
        self.assertEqual(net.ways()[1][0], {'highway': 'track', 'access': 'private', 'name': 'Ranch Road'})

    def test_a_trail_over_a_way_walkers_may_not_use_is_never_added_across_it(self):
        # Review (Opus P1): path A, 100 or 200 m closed to walkers, path B; a continuous Forest Service line over all
        # three became a new foot=designated path across the closed stretch.
        for length, tags in ((100, dict(highway='footway', bridge='yes', foot='no')), (100, dict(highway='track', access='private')),
                             (100, dict(highway='motorway', bridge='yes')), (200, dict(highway='footway', bridge='yes', foot='no'))):
            with self.subTest(length=length, **tags):
                net = Net()
                a = net.way(1, [(0, 0), (400, 0)], highway='path')
                c = net.way(3, [a[-1], (400 + length, 0)], **tags)
                net.way(2, [c[-1], (900, 0)], highway='path')
                stats = net.merge(trail([(0, 0), (900, 0)], name='OVER IT', cn='908'))
                self.assertEqual(added(net), {})
                self.assertGreaterEqual(stats['blocked_m'], length - 2 * conflate.STEP)

    def test_an_offset_survey_of_a_mapped_trail_adds_nothing(self):
        net = Net()
        net.way(1, [(0, 0), (2000, 0)], highway='path', name='Bear Creek Trail')
        # 80 m off for most of its length: too far for a sample-by-sample match, inside the named corridor.
        net.merge(trail([(0, 0), (200, 80), (1800, 80), (2000, 0)]))
        self.assertEqual(added(net), {})

    def test_a_second_alignment_of_a_named_trail_is_not_added_but_a_bypass_is(self):
        net = Net()
        net.way(1, [(0, 0), (1000, 0), (1000, 1000), (2000, 1000)], highway='path', name='Stuart Fork Trail')
        old = [(0, 0), (500, 0), (600, 400), (700, 900), (1000, 1000), (2000, 1000)]  # cuts the corner, far from the mapped line
        net.merge(trail(old, name='STUART FORK', cn='555'))
        self.assertEqual(added(net), {})
        net.merge(trail(old, name='STUART FORK LOW WATER BYPASS', cn='666'))
        self.assertEqual(len(added(net)), 1)

    def test_closed_to_hikers_and_outside_the_region_are_left_out(self):
        net = Net()
        stats = net.merge(trail([(0, 0), (500, 0)], hiker_pedestrian_managed=None, hiker_pedestrian_restricted='01/01-12/31'))
        self.assertEqual((stats['skipped'], added(net)), (1, {}))
        far = trail([(0, 0), (500, 0)])
        far['geometry']['coordinates'] = [[c[0] + 5, c[1]] for c in far['geometry']['coordinates']]
        net.merge(far)
        self.assertEqual(added(net), {})

    def test_a_trail_beside_a_road_or_track_stays_a_trail_and_the_road_keeps_its_name(self):
        net = Net()
        net.way(1, [(0, 0), (2000, 0)], highway='primary')
        net.way(2, [(0, 500), (2000, 500)], highway='track')
        net.merge(trail([(0, 25), (2000, 25)], name='BESIDE ROAD', cn='801'), trail([(0, 555), (2000, 555)], name='BESIDE TRACK', cn='802'))
        self.assertEqual(sorted(t['name'] for t, _ in added(net).values()), ['Beside Road Trail', 'Beside Track Trail'])
        self.assertEqual({k: v for k, v in net.ways()[1][0].items()}, {'highway': 'primary'})
        self.assertNotIn('name', net.ways()[2][0])

    def test_a_trail_on_a_road_is_that_road_but_the_road_is_not_renamed(self):
        net = Net()
        net.way(1, [(0, 0), (2000, 0)], highway='unclassified', name='Forest Road 3N14')
        net.merge(trail([(0, 4), (2000, 4)], name='ON ROAD', cn='803'))
        self.assertEqual(added(net), {})
        self.assertEqual(net.ways()[1][0], {'highway': 'unclassified', 'name': 'Forest Road 3N14'})

    def test_leaving_a_bridge_partway_never_cuts_a_junction_into_the_bridge(self):
        net = Net()
        net.way(1, [(0, 0), (1000, 0)], highway='path', bridge='yes', layer='1')
        net.merge(trail([(0, 0), (500, 0), (500, 800)], name='OFF THE BRIDGE', cn='804'))
        bridge = net.ways()[1][1]
        self.assertEqual(len(bridge), 2, 'the bridge keeps only its own two nodes')
        (tags, pts), = added(net).values()
        self.assertNotIn(pts[0][0], [p[0] for p in bridge])

    def test_a_straight_stretch_crossing_one_way_twice_joins_it_twice(self):
        net = Net()
        net.way(1, [(-300, 300), (300, 300), (300, 600), (-300, 600)], highway='track')  # a U the trail cuts through
        stats = net.merge(trail([(0, -100), (0, 900)], name='STRAIGHT', cn='805'))
        (tags, pts), = added(net).values()
        self.assertEqual(len(set(p[0] for p in pts) & set(p[0] for p in net.ways()[1][1])), 2)
        self.assertEqual(stats['junctions'], 2)

    def test_trail_outside_the_region_outline_is_left_to_its_own_region(self):
        net = Net()
        # The outline is the western half of the box: a trail in the eastern half (inside the box) is not added.
        west = conflate.Region((LAT - 1, LON - 1, LAT + 1, LON + 1), [(False, [(LAT - 1, LON - 1), (LAT + 1, LON - 1), (LAT + 1, LON), (LAT - 1, LON)])])
        self.assertTrue(west(LAT, LON - 0.5))
        self.assertFalse(west(LAT, LON + 0.5))
        conflate.merge_all(net.db, 'test/region', west, [trail([(-3000, 0), (3000, 0)], name='BORDER', cn='806')], log=lambda *a: None)
        (tags, pts), = added(net).values()
        self.assertTrue(all(p[2] <= LON + 0.0005 for p in pts))

    def test_one_bad_record_does_not_stop_the_rest(self):
        net = Net()
        bad = trail([(0, 0), (500, 0)], cn='807')
        bad['geometry']['coordinates'][1] = ['x', None]
        stats = net.merge(bad, trail([(0, 900), (500, 900)], name='GOOD', cn='808'), failures=1)
        self.assertEqual(stats['failed'], 1)
        self.assertEqual([t['name'] for t, _ in added(net).values()], ['Good Trail'])

    def test_a_differently_named_parallel_trail_is_its_own_trail(self):
        # Review (Fable P2-6, Astra P1): 50 m beside "North Bank Trail", a "South Bank" trail was dropped and its name
        # became the other trail's alt_name.
        net = Net()
        net.way(1, [(0, 0), (1000, 0)], highway='path', name='North Bank Trail')
        net.merge(trail([(0, 50), (1000, 50)], name='SOUTH BANK', cn='901'))
        self.assertEqual([t['name'] for t, _ in added(net).values()], ['South Bank Trail'])
        self.assertEqual(net.ways()[1][0], {'highway': 'path', 'name': 'North Bank Trail'})

    def test_a_gap_between_two_unconnected_paths_is_added_and_joins_them(self):
        # Review (Astra P1): a continuous trail over a 90 m gap between two disconnected mapped paths added nothing.
        net = Net()
        net.way(1, [(0, 0), (400, 0)], highway='path')
        net.way(2, [(490, 0), (900, 0)], highway='path')
        net.merge(trail([(0, 0), (900, 0)], name='GAP', cn='902'))
        (tags, pts), = added(net).values()
        ids = {p[0] for p in pts}
        self.assertTrue(ids & {p[0] for p in net.ways()[1][1]} and ids & {p[0] for p in net.ways()[2][1]}, 'joins both paths')

    def test_a_gap_on_one_connected_path_adds_nothing(self):
        net = Net()
        a = net.way(1, [(0, 0), (400, 0)], highway='path')
        net.way(2, [a[-1], (420, 30), (490, 0), (900, 0)], highway='path')  # the mapped path bends around the gap
        stats = net.merge(trail([(0, 0), (900, 0)], name='NO GAP', cn='903'))
        self.assertEqual((added(net), stats['junctions']), ({}, 0))

    def test_a_crossing_exactly_on_a_mapped_node_is_a_junction(self):
        # Review (Astra P1): crossing a track at its middle node shared no node with it.
        net = Net()
        net.way(1, [(-500, 300), (0, 300), (500, 300)], highway='track')
        net.merge(trail([(0, -100), (0, 900)], name='THROUGH NODE', cn='904'))
        (tags, pts), = added(net).values()
        self.assertEqual(len({p[0] for p in pts} & {p[0] for p in net.ways()[1][1]}), 1)

    def test_seasonal_closures_are_not_added_as_year_round_walking(self):
        # Review (Astra P1): managed June-October, restricted November-May became foot=designated all year.
        net = Net()
        net.merge(trail([(0, 0), (1000, 0)], name='SUMMER ONLY', cn='905', hiker_pedestrian_managed='06/01-10/31',
                        hiker_pedestrian_restricted='11/01-05/31'))
        self.assertEqual(added(net), {})
        t = conflate.tags_for({'trail_name': 'X', 'hiker_pedestrian_managed': '01/01-12/31', 'pack_saddle_managed': '06/01-10/31',
                               'pack_saddle_restricted': '11/01-05/31'})
        self.assertNotIn('horse', t, 'a seasonal horse closure is not turned into horse=designated')

    def test_fetch_pages_by_what_the_server_returns_and_refuses_short_or_empty_answers(self):
        # Review (Fable P3, Astra P2): pages assumed 2,000 records; an empty {} answer replaced the last good download.
        total, page_size, calls = 2500, 1000, []

        class Resp:
            def __init__(self, body): self.body = json.dumps(body).encode()
            def read(self, *a): return self.body
            def __enter__(self): return self
            def __exit__(self, *a): return False

        def serve(req, timeout=None):
            q = dict(x.split('=', 1) for x in req.full_url.split('?', 1)[1].split('&'))
            calls.append(q)
            if q.get('returnCountOnly') == 'true':
                return Resp({'count': total})
            off = int(q['resultOffset'])
            n = max(0, min(page_size, total - off))
            return Resp({'type': 'FeatureCollection', 'features': [{'properties': {'objectid': off + k}} for k in range(n)],
                         **({'exceededTransferLimit': True} if off + n < total else {})})
        real = conflate.urllib.request.urlopen
        try:
            conflate.urllib.request.urlopen = serve
            got = conflate.fetch((0, 0, 1, 1), {}, log=lambda *a: None)
            self.assertEqual(sorted(f['properties']['objectid'] for f in got), list(range(total)))
            conflate.urllib.request.urlopen = lambda req, timeout=None: Resp({})
            with self.assertRaises(IOError):
                conflate.fetch((0, 0, 1, 1), {}, log=lambda *a: None)
            conflate.urllib.request.urlopen = lambda req, timeout=None: serve(req) if 'returnCountOnly' in req.full_url else Resp(
                {'features': [{'properties': {'objectid': 1}}] if 'resultOffset=0&' in req.full_url else []})
            with self.assertRaises(IOError):
                conflate.fetch((0, 0, 1, 1), {}, log=lambda *a: None)
        finally:
            conflate.urllib.request.urlopen = real

    def test_every_configured_region_gets_its_own_id_band(self):
        # Review (Fable P3): crc32 % 90 gives r10 and r11 the same band.
        regions = ['north-america/us/r10', 'north-america/us/r11', 'north-america/us/california']
        bands = [conflate.id_band(r, regions) for r in regions]
        self.assertEqual(len(set(bands)), 3)
        self.assertTrue(all(-10**12 < b - 10**10 and b < 0 for b in bands))

    def test_an_empty_download_never_replaces_the_last_good_one(self):
        # Review (Astra P2): an empty answer was promoted over the saved download, then an OSM-only region published.
        import tempfile
        import trails
        net, saved = Net(), [trail([(0, 0), (500, 0)], name='SAVED', cn='906')]
        with tempfile.TemporaryDirectory() as d:
            real = (trails.DATA, conflate.fetch, trails.outline, trails.log)
            try:
                trails.DATA, trails.log = d, (lambda *a: None)
                trails.outline = lambda region, box: conflate.Region(box)
                os.makedirs(os.path.join(d, 'usfs'))
                with open(os.path.join(d, 'usfs', 'test.json'), 'w') as f:
                    json.dump({'fetched': '2026-11-19T00:00:00Z', 'features': saved}, f)
                conflate.fetch = lambda box, ua, log=None: []
                meta = dict(trails.usfs_trails(net.db, 'x/test', (LAT - 1, LON - 1, LAT + 1, LON + 1)))
                self.assertIn('usfs_error', meta)
                self.assertEqual(meta['usfs_fetched'], '2026-11-19T00:00:00Z')
                self.assertEqual([t['name'] for t, _ in added(net).values()], ['Saved Trail'])
                with open(os.path.join(d, 'usfs', 'test.json')) as f:
                    self.assertEqual(len(json.load(f)['features']), 1, 'the saved download is kept')
            finally:
                trails.DATA, conflate.fetch, trails.outline, trails.log = real

    def test_n_a_and_padded_use_values(self):
        # 1,367 California segments carry 'N/A' in every use field: no data, not "allowed" or "restricted".
        na = {f'{u}_{k}': 'N/A' for u in ('hiker_pedestrian', 'pack_saddle', 'bicycle') for k in ('managed', 'accpt', 'disc', 'accpt_disc', 'restricted')}
        self.assertTrue(conflate.hikeable(na))
        self.assertFalse(conflate.seasonal(na))
        t = conflate.tags_for({'trail_name': 'X', **na})
        self.assertEqual((t['foot'], 'horse' in t, 'bicycle' in t), ('yes', False, False))
        self.assertFalse(conflate.hikeable({'hiker_pedestrian_restricted': '01/01-12/31 '}))
        self.assertTrue(conflate.hikeable({'hiker_pedestrian_restricted': ' N/A '}))
        self.assertEqual(conflate.tags_for({'trail_name': 'X', 'bicycle_restricted': ' 01/01-12/31'})['bicycle'], 'no')
        net = Net()
        net.merge(trail([(0, 0), (500, 0)], name='NO DATA', cn='907', **na))
        self.assertEqual([t['foot'] for t, _ in added(net).values()], ['yes'])

    def test_the_same_trail_under_a_shorter_name_is_not_doubled(self):
        # Review (Opus P2): OSM "Mount Whitney Trail" and a Forest Service "WHITNEY" 45 m off were doubled.
        net = Net()
        net.way(1, [(0, 0), (1000, 0)], highway='path', name='Mount Whitney Trail')
        net.merge(trail([(0, 45), (1000, 45)], name='WHITNEY', no=None, cn='909'))
        self.assertEqual(added(net), {})
        net.way(2, [(0, 500), (1000, 500)], highway='path', name='Ridge Trail', ref='9E01')
        net.merge(trail([(0, 545), (1000, 545)], name='RIDGE', no='9E02', cn='910'))  # a different trail number: two trails
        self.assertEqual(len(added(net)), 1)

    def test_a_long_detour_does_not_count_as_joined(self):
        # A 90 m gap whose two sides meet only by a 2 km loop is still a missing link (the walk-length limit).
        net = Net()
        a = net.way(1, [(0, 0), (400, 0)], highway='path')
        b = net.way(2, [(490, 0), (900, 0)], highway='path')
        net.way(3, [a[0], (0, -900), (900, -900), b[-1]], highway='path')
        net.merge(trail([(0, 0), (900, 0)], name='SHORTCUT', cn='911'))
        self.assertEqual(len(added(net)), 1)

    def test_a_bend_exactly_on_a_crossed_way_is_one_node(self):
        net = Net()
        net.way(1, [(-500, 300), (500, 300)], highway='track')
        stats = net.merge(trail([(0, -100), (0, 300), (300, 900)], name='BEND', cn='912'))
        (tags, pts), = added(net).values()
        coords = [(round(p[1], 7), round(p[2], 7)) for p in pts]
        self.assertEqual(len(coords), len(set(coords)), 'no two nodes at one spot')
        self.assertEqual(len({p[0] for p in pts} & {p[0] for p in net.ways()[1][1]}), 1)

    def test_crossing_counts_a_vertex_of_the_way_once_and_not_the_paths_start(self):
        self.assertIsNotNone(conflate.crossing((0, -1), (0, 1), (-1, 0), (0, 0)))  # at the way's vertex
        self.assertIsNotNone(conflate.crossing((0, -1), (0, 0), (-1, 0), (1, 0)))  # at the path's end (t = 1)
        self.assertIsNone(conflate.crossing((0, 0), (0, 1), (-1, 0), (1, 0)))  # at the path's start (t = 0): found by the stretch before

    def test_a_download_that_loses_half_the_trails_is_refused(self):
        import tempfile
        import trails
        with tempfile.TemporaryDirectory() as d:
            real = (trails.DATA, conflate.fetch, trails.outline, trails.log)
            try:
                trails.DATA, trails.log = d, (lambda *a: None)
                trails.outline = lambda region, box: conflate.Region(box)
                os.makedirs(os.path.join(d, 'usfs'))
                saved = [trail([(0, 0), (500, 0)], name=f'T{k}', cn=str(k)) for k in range(10)]
                with open(os.path.join(d, 'usfs', 'test.json'), 'w') as f:
                    json.dump({'fetched': 'then', 'features': saved}, f)
                conflate.fetch = lambda box, ua, log=None: saved[:4]
                meta = dict(trails.usfs_trails(Net().db, 'x/test', (LAT - 1, LON - 1, LAT + 1, LON + 1)))
                self.assertIn('4 segments where the last download had 10', meta['usfs_error'])  # kept aside
                self.assertEqual(meta['usfs_fetched'], 'then')
            finally:
                trails.DATA, conflate.fetch, trails.outline, trails.log = real

    def test_closed_roads_and_railways_block_only_what_lies_on_them(self):
        # Review round 3 (Opus): every closed way blocked within 30 m, so a trail 20 m beside a motorway disappeared.
        cases = [  # (closed way tags, its y, the trail's y, metres added)
            (dict(highway='motorway'), 0, 20, 1000),  # beside a motorway: its own trail
            (dict(railway='rail'), 0, 20, 1000),  # beside a railway
            (dict(highway='service', access='private'), 0, 25, 1000),  # beside a private driveway
            (dict(railway='rail', tunnel='yes', layer='-1'), 0, 5, 1000),  # above a railway tunnel
            (dict(railway='rail'), 0, 5, 0),  # on a railway: blocked
            (dict(highway='motorway'), 0, 5, 0),  # on a motorway: blocked
        ]
        for tags, at, y, want in cases:
            with self.subTest(y=y, **tags):
                net = Net()
                net.way(1, [(0, at), (1000, at)], **tags)
                stats = net.merge(trail([(0, y), (1000, y)], name='CLOSE BY', cn='913'))
                self.assertEqual(stats['added_m'], want)

    def test_a_road_crossing_the_trail_does_not_block_it(self):
        net = Net()
        net.way(1, [(500, -500), (500, 500)], highway='motorway')
        stats = net.merge(trail([(0, 0), (1000, 0)], name='UNDERPASS', cn='914'))
        self.assertEqual((stats['blocked_m'], stats['added_m']), (0, 1000))

    def test_a_path_nearer_than_a_closed_road_is_the_trail(self):
        # Review round 3 (Opus, case X): path at 0 m, motorway at 30 m, survey at 16 m.
        net = Net()
        net.way(1, [(0, 0), (1000, 0)], highway='path')
        net.way(2, [(0, 30), (1000, 30)], highway='motorway')
        stats = net.merge(trail([(0, 16), (1000, 16)], name='OFFSET', cn='915'))
        self.assertEqual((added(net), stats['blocked_m']), ({}, 0))
        self.assertEqual(net.ways()[1][0]['name'], 'Offset Trail')
        # A closed footpath (30 m reach) farther away than an open one does not take the trail either.
        net = Net()
        net.way(1, [(0, 0), (1000, 0)], highway='path')
        net.way(2, [(0, 25), (1000, 25)], highway='footway', foot='no')
        stats = net.merge(trail([(0, 5), (1000, 5)], name='NEARER', cn='919'))
        self.assertEqual((added(net), stats['blocked_m']), ({}, 0))

    def test_word_containment_and_trail_number_spellings(self):
        for osm, fs in (('Washington Trail', 'ASH'), ('Bear Creek Trail', 'CREEK'), ('Pinecrest Trail', 'PINE'), ('North Fork Trail', 'FORK')):
            with self.subTest(osm=osm, fs=fs):
                net = Net()
                net.way(1, [(0, 0), (1000, 0)], highway='path', name=osm)
                net.merge(trail([(0, 45), (1000, 45)], name=fs, no=None, cn='916'))
                self.assertEqual(len(added(net)), 1, 'a different trail, not a shorter name for this one')
        for ref in ('FS 1E22', '1E22;PCT', 'fs-1e22'):
            with self.subTest(ref=ref):
                net = Net()
                net.way(1, [(0, 0), (1000, 0)], highway='path', name='Cougar Crest Trail', ref=ref)
                net.merge(trail([(0, 45), (1000, 45)], name='COUGAR CREST', no='1E22', cn='917'))
                self.assertEqual(added(net), {})
        self.assertEqual(conflate.refs('FS 1E22; PCT'), {'1E22', 'PCT'})

    def test_a_second_alignment_is_recognised_by_trail_number_alone(self):
        net = Net()
        net.way(1, [(0, 0), (1000, 0), (1000, 1000), (2000, 1000)], highway='path', ref='12W01', name='Stuart Fork Trail')  # another name
        net.merge(trail([(0, 0), (500, 0), (600, 400), (700, 900), (1000, 1000), (2000, 1000)], name='OLD LINE', no='12W01', cn='918'))
        self.assertEqual(added(net), {})

    def test_a_smaller_download_is_kept_aside_until_the_next_one_agrees(self):
        import tempfile
        import trails
        with tempfile.TemporaryDirectory() as d:
            real = (trails.DATA, conflate.fetch, trails.outline, trails.log)
            try:
                trails.DATA, trails.log = d, (lambda *a: None)
                trails.outline = lambda region, box: conflate.Region(box)
                os.makedirs(os.path.join(d, 'usfs'))
                cache = os.path.join(d, 'usfs', 'test.json')
                saved = [trail([(0, 0), (500, 0)], name=f'T{k}', cn=str(k)) for k in range(10)]
                with open(cache, 'w') as f:
                    json.dump({'fetched': 'then', 'features': saved}, f)
                box = (LAT - 1, LON - 1, LAT + 1, LON + 1)
                conflate.fetch = lambda box, ua, log=None: saved[:4]
                meta = dict(trails.usfs_trails(Net().db, 'x/test', box))
                self.assertEqual(meta['usfs_fetched'], 'then')  # first smaller download: kept aside
                self.assertTrue(os.path.exists(cache + '.pending'))
                meta = dict(trails.usfs_trails(Net().db, 'x/test', box))
                self.assertNotIn('usfs_error', meta)  # the next agrees: accepted
                self.assertFalse(os.path.exists(cache + '.pending'))
                with open(cache) as f:
                    self.assertEqual(len(json.load(f)['features']), 4)
                with open(cache, 'w') as f:
                    f.write('{damaged')  # a damaged saved copy never blocks a healthy download
                conflate.fetch = lambda box, ua, log=None: saved
                self.assertNotIn('usfs_error', dict(trails.usfs_trails(Net().db, 'x/test', box)))
                with open(cache, 'w') as f:
                    f.write('{damaged')  # nor crashes when the download fails
                conflate.fetch = lambda box, ua, log=None: (_ for _ in ()).throw(IOError('down'))
                self.assertIn('down', dict(trails.usfs_trails(Net().db, 'x/test', box))['usfs_error'])
            finally:
                trails.DATA, conflate.fetch, trails.outline, trails.log = real

    def test_names(self):
        self.assertEqual(conflate.nice_name('PACIFIC CREST'), 'Pacific Crest Trail')
        self.assertEqual(conflate.nice_name('PCT SECTION 20'), 'Pacific Crest Trail')
        self.assertEqual(conflate.nice_name("RAY'S GULCH"), "Ray's Gulch Trail")
        self.assertEqual(conflate.nice_name('BEAR LOOP'), 'Bear Loop')
        self.assertTrue(conflate.same_name('Sugarloaf National Recreational Trail', 'Sugarloaf National Rec Trail'))
        self.assertTrue(conflate.same_name('Cougar Crest Trail 1E22', 'Cougar Crest Trail'))
        self.assertTrue(conflate.same_name('Pacific Crest Trail', 'PCT Section 15 Trail'))
        self.assertFalse(conflate.same_name('North Fork Trail', 'North Fork Low Water Bypass B Trail'))
        self.assertEqual(conflate.nice_name('PCT: STANISLAUS'), 'Pacific Crest Trail')
        self.assertEqual(conflate.nice_name('PCT RALSTON LAKE SPUR'), 'PCT Ralston Lake Spur')
        self.assertEqual(conflate.nice_name('CDT ACCESS'), 'CDT Access Trail')
        self.assertFalse(conflate.same_name('PCT Ralston Lake Spur', 'Pacific Crest Trail'))
        self.assertFalse(conflate.same_name('Road 3N14', 'Road 4N01'))
        self.assertTrue(conflate.same_name('Papooose Scramble Trail', 'Papoose Scramble'))
        self.assertFalse(conflate.same_name('Bear Creek Trail', 'Deer Creek Trail'))


if __name__ == '__main__':
    unittest.main(warnings='ignore')
