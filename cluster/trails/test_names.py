# Run by tests/conflate.test.mjs (npm test), or directly: python3 cluster/trails/test_names.py
import json, os, sys, unittest, warnings
warnings.simplefilter('ignore', ResourceWarning)
sys.path.insert(0, os.path.dirname(__file__))
import display, names
from conflate import SOURCE
from test_conflate import Net, ll, LAT, LON


def index(net):
    display.build(net.db, log=lambda *a: None)
    return names.build(net.db, log=lambda *a: None)


def find(net, q, at=None, limit=10):
    lat, lng = ll(*at) if at else (None, None)
    return names.ranked([names.search(net.db, q, lat, lng, limit)], limit)


class Names(unittest.TestCase):
    def test_search_near_the_far_end_of_a_long_trail(self):
        net = Net()
        end = 126 * 600
        net.way(1, [(x, 0) for x in range(0, end + 1, 600)], highway='path', name='Long Ridge')
        index(net)
        (r,) = find(net, 'long ridge', at=(end, 0))
        self.assertAlmostEqual(r['lng'], ll(end, 0)[1], places=4)

    def test_a_trail_in_pieces_is_one_result_with_its_whole_extent(self):
        net = Net()
        a = net.way(1, [(0, 0), (1000, 0)], highway='path', name='High Sierra Trail')
        net.way(2, [a[-1], (2000, 0)], highway='path', name='High Sierra Trail')
        net.way(3, [(2600, 0), (3500, 0)], highway='path', name='High Sierra Trail')  # a 600 m gap: still the same trail
        stats = index(net)
        self.assertEqual(stats['trails'], 1)
        (r,) = find(net, 'High Sierra Trail')
        self.assertEqual(r['name'], 'High Sierra Trail')
        self.assertAlmostEqual(r['lengthKm'], 2.9, delta=0.05)  # 1 + 1 + 0.9 km; the gap is not trail
        w, s, e, n = r['bbox']
        self.assertAlmostEqual(w, ll(0, 0)[1], places=4)
        self.assertAlmostEqual(e, ll(3500, 0)[1], places=4)

    def test_the_same_name_far_apart_is_two_trails_and_the_nearer_comes_first_among_equals(self):
        net = Net()
        net.way(1, [(0, 0), (1000, 0)], highway='path', name='Bear Creek Trail')
        net.way(2, [(0, 30000), (1000, 30000)], highway='path', name='Bear Creek Trail')
        index(net)
        found = find(net, 'bear creek', at=(500, 29000))
        self.assertEqual(len(found), 2)
        self.assertGreater(found[0]['lat'], found[1]['lat'], 'the one near the centre first')
        self.assertAlmostEqual(found[0]['lat'], ll(500, 30000)[0], places=3)  # a point on it near the centre

    def test_prefix_words_any_case_and_accents(self):
        net = Net()
        net.way(1, [(0, 0), (1000, 0)], highway='path', name='Señor Peak Trail', ref='12W01')
        net.way(2, [(0, 500), (1000, 500)], highway='path', name='Peak Loop')
        index(net)
        self.assertEqual([r['name'] for r in find(net, 'SENOR pe')], ['Señor Peak Trail'])
        self.assertEqual(find(net, 'senor peak')[0]['ref'], '12W01')
        self.assertEqual([r['name'] for r in find(net, '12w0')], ['Señor Peak Trail'])  # by trail number
        self.assertEqual(find(net, 'nothing here'), [])
        self.assertEqual(find(net, 'peak trail sierra'), [])  # every word must match

    def test_ranking_whole_name_then_start_then_words_then_length(self):
        net = Net()
        net.way(1, [(0, 0), (500, 0)], highway='path', name='Lake Trail')
        net.way(2, [(0, 5000), (3000, 5000)], highway='path', name='Lake Shore Trail')
        net.way(3, [(0, 10000), (9000, 10000)], highway='path', name='Upper Lake Trail')
        index(net)
        self.assertEqual([r['name'] for r in find(net, 'lake')], ['Lake Trail', 'Lake Shore Trail', 'Upper Lake Trail'])
        self.assertEqual([r['name'] for r in find(net, 'lake', limit=2)], ['Lake Trail', 'Lake Shore Trail'])

    def test_forest_service_trails_and_closed_or_unnamed_ones(self):
        net = Net()
        net.way(1, [(0, 0), (1000, 0)], highway='path', name='Ridge Trail', source=SOURCE)
        net.way(2, [(0, 500), (1000, 500)], highway='path', name='Private Way', access='private')
        net.way(3, [(0, 900), (1000, 900)], highway='path')
        stats = index(net)
        self.assertEqual(stats['trails'], 1)
        self.assertEqual(find(net, 'ridge')[0]['source'], 'usfs')
        self.assertEqual(find(net, 'private'), [], 'closed to walkers: not offered as a hike')

    def test_many_matches_are_answered_and_capped(self):
        net = Net()
        for k in range(1200):  # more ids than one SQLite statement may bind
            net.way(10 + k, [(0, k * 2000), (300, k * 2000)], highway='path', name=f'Common Trail {k}')
        index(net)
        self.assertEqual(len(find(net, 'common', limit=25)), 25)

    def test_results_from_two_region_files_merge_in_rank_order(self):
        a, b = Net(), Net()
        a.way(1, [(0, 0), (500, 0)], highway='path', name='Upper Lake Trail')
        b.way(1, [(0, 0), (500, 0)], highway='path', name='Lake Trail')
        index(a), index(b)
        merged = names.ranked([names.search(a.db, 'lake'), names.search(b.db, 'lake')])
        self.assertEqual([r['name'] for r in merged], ['Lake Trail', 'Upper Lake Trail'])

    def test_the_names_endpoint(self):
        import shutil, tempfile, threading, urllib.request, urllib.error
        import trails
        real = (trails.REGION_DIR, trails.log)
        d = tempfile.mkdtemp()
        try:
            f = os.path.join(d, 'test.sqlite')
            net = Net()
            net.way(1, [(0, 0), (2000, 0)], highway='path', name='High Sierra Trail', ref='FS 31E10')
            index(net)
            net.db.commit()
            net.db.execute(f"VACUUM INTO '{f}'")
            trails.REGION_DIR, trails.log = d, (lambda *a: None)
            with trails.ThreadingHTTPServer(('127.0.0.1', 0), trails.Handler) as srv:
                # Avoid the default half-second shutdown poll after the last request.
                thread = threading.Thread(target=srv.serve_forever, kwargs={'poll_interval': 0.01})
                thread.start()
                try:
                    base = f'http://127.0.0.1:{srv.server_address[1]}/names'
                    get = lambda q: json.load(urllib.request.urlopen(base + q, timeout=10))
                    r = get('?q=high%20sierra&lat=40.01&lng=-122.99&limit=5')['results']
                    self.assertEqual([(x['name'], x['ref'], x['source']) for x in r], [('High Sierra Trail', 'FS 31E10', 'osm')])
                    self.assertEqual(set(r[0]), {'name', 'ref', 'lat', 'lng', 'bbox', 'kind', 'lengthKm', 'source'})
                    self.assertEqual(get('?q=zz')['results'], [])
                    for bad in ('?q=a', '?q=' + 'x' * 101, '?q=ok&lat=40', '?q=ok&limit=0', '?q=ok&limit=26', '?q=ok&lat=91&lng=0', ''):
                        with self.subTest(bad=bad), self.assertRaises(urllib.error.HTTPError) as e:
                            urllib.request.urlopen(base + bad, timeout=10)
                        self.assertEqual(e.exception.code, 400)
                finally:
                    srv.shutdown()
                    thread.join()
        finally:
            trails.REGION_DIR, trails.log = real
            shutil.rmtree(d, ignore_errors=True)

    def test_abbreviations_the_main_number_and_the_word_trail(self):
        net = Net()
        a = net.way(1, [(0, 0), (3000, 0)], highway='path', name='Mount Whitney Trail', ref='2000;2000.12')
        net.way(2, [a[-1], (3500, 0)], highway='path', name='Mount Whitney Trail', ref='2000.13')
        index(net)
        (r,) = find(net, 'mt whitney trl')
        self.assertEqual((r['name'], r['ref']), ('Mount Whitney Trail', '2000'), 'the number most of its length carries')
        self.assertEqual(len(find(net, '2000.13')), 1, 'any of its numbers finds it')
        self.assertEqual(len(find(net, 'whitney trail')), 1)

    def test_review_round_one(self):
        net = Net()
        net.way(1, [(0, 0), (1000, 0)], highway='path', name='Lost Trail Creek')
        net.way(2, [(0, 3000), (5000, 3000)], highway='path', name='Lost Creek Cutoff')
        net.way(3, [(0, 6000), (1000, 6000)], highway='path', name='Mount Whitney Trail')
        net.way(4, [(0, 9000), (1000, 9000)], highway='path', name='Bear Springs Trail')
        net.way(5, [(0, 12000), (1000, 12000)], highway='path', name='Tropical Ridge')
        index(net)
        self.assertEqual(find(net, 'Lost Trail Creek')[0]['name'], 'Lost Trail Creek', 'exact name first, trail in it or not')
        self.assertEqual([r['name'] for r in find(net, 'Mount W')], ['Mount Whitney Trail'], 'half-typed last word')
        net.way(6, [(0, 15000), (9000, 15000)], highway='path', name='White Top Mountain Road')  # longer, words anywhere
        index(net)
        self.assertEqual(find(net, 'Mount W')[0]['name'], 'Mount Whitney Trail', 'a name starting with what was typed first')
        self.assertEqual([r['name'] for r in find(net, 'Bear S')], ['Bear Springs Trail'])
        self.assertIn('Tropical Ridge', [r['name'] for r in find(net, 'Tr')], "'Tr' as typed, not only as 'trail'")
        self.assertEqual(find(net, 'lost ' * 30), find(net, 'lost'), 'repeated words count once')

    def test_pieces_a_little_under_a_kilometre_apart_east_west_are_one_trail(self):
        for shift in range(0, 1000, 125):  # every alignment against the grid cells
            with self.subTest(shift=shift):
                net = Net()
                net.way(1, [(shift, 0), (shift + 500, 0)], highway='path', name='Gap Trail')
                net.way(2, [(shift + 1450, 0), (shift + 2000, 0)], highway='path', name='Gap Trail')  # 950 m east
                self.assertEqual(index(net)['trails'], 1)

    def test_pieces_a_little_under_a_kilometre_apart_north_south_are_one_trail(self):
        step = names.JOIN / 110574  # one JOIN of latitude
        piece = lambda lat: ('Gap Trail', '', 'osm', 0, (lat, -120.0, lat, -120.0), [(lat, -120.0)])
        for shift in range(2000):  # every alignment against the grid cells, half a metre apart
            lat = 45 + shift * step / 2000
            self.assertEqual(len(list(names.groups([piece(lat), piece(lat + step * 0.999)]))), 1, shift)

    def test_a_nearby_trail_of_similar_length_comes_before_a_far_one(self):
        net = Net()
        net.way(1, [(0, 0), (1000, 0)], highway='path', name='Pine Trail')
        net.way(2, [(0, 30000), (1010, 30000)], highway='path', name='Pine Trail')  # 1% longer, 30 km away
        index(net)
        self.assertAlmostEqual(find(net, 'pine', at=(500, 0))[0]['lat'], ll(500, 0)[0], places=3)

    def test_a_failed_layer_or_index_never_leaves_stale_names_or_costs_the_layer(self):
        import trails
        net = Net()
        net.way(1, [(0, 0), (1000, 0)], highway='path', name='Old Trail')
        index(net)
        real = (display.build, names.build, trails.log)
        try:
            trails.log = lambda *a: None
            display.build = lambda db, log=None: (_ for _ in ()).throw(RuntimeError('layer'))
            meta = dict(trails.trail_layer(net.db, 'x/test', (LAT - 1, LON - 1, LAT + 1, LON + 1)))
            self.assertIn('display_error', meta)
            self.assertIsNone(net.db.execute("SELECT 1 FROM sqlite_master WHERE name='trail_name'").fetchone(), 'old names gone')
            display.build = real[0]
            display.build(net.db, log=lambda *a: None)
            names.build = lambda db, log=None: (_ for _ in ()).throw(RuntimeError('names'))
            self.assertIn('names_error', dict(trails.name_index(net.db, 'x/test')))
            self.assertIsNotNone(net.db.execute("SELECT 1 FROM sqlite_master WHERE name='trail'").fetchone(), 'layer kept')
        finally:
            display.build, names.build, trails.log = real

    def test_fold(self):
        self.assertEqual(names.fold("Ray's Gulch – Señor Pk Trl"), 'rays gulch senor peak trail')


if __name__ == '__main__':
    unittest.main(warnings='ignore')
