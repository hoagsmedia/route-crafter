# Run by tests/conflate.test.mjs (npm test), or directly: python3 cluster/trails/test_water.py
# The OpenStreetMap-file test needs pyosmium (in the trail service's image) and is skipped without it.
import json, os, shutil, sqlite3, sys, tempfile, unittest, warnings
warnings.simplefilter('ignore', ResourceWarning)
sys.path.insert(0, os.path.dirname(__file__))
import names, water

try:
    import osmium
except ImportError:
    osmium = None

LAT, LON = 33.0, -116.5
D = 0.001  # ~111 m of latitude


def square(x, y, size):
    """Corners of a square, lower left at (x, y) in units of D from LAT, LON."""
    return [(LAT + y * D, LON + x * D), (LAT + y * D, LON + (x + size) * D), (LAT + (y + size) * D, LON + (x + size) * D),
            (LAT + (y + size) * D, LON + x * D)]


class Osm:
    """A small .osm XML file: closed ways and multipolygon relations."""
    def __init__(self):
        self.nodes, self.ways, self.rels, self.nid, self.wid = [], [], [], 0, 0

    def ring(self, pts, **tags):
        ids = []
        for lat, lon in pts:
            self.nid += 1
            self.nodes.append(f'<node id="{self.nid}" version="1" lat="{lat:.7f}" lon="{lon:.7f}"/>')
            ids.append(self.nid)
        self.wid += 1
        self.ways.append(f'<way id="{self.wid}" version="1">' + ''.join(f'<nd ref="{i}"/>' for i in ids + ids[:1])
                         + tag_xml(tags) + '</way>')
        return self.wid

    def multipolygon(self, rid, outers, inners, **tags):
        members = [f'<member type="way" ref="{w}" role="outer"/>' for w in outers] + \
                  [f'<member type="way" ref="{w}" role="inner"/>' for w in inners]
        self.rels.append(f'<relation id="{rid}" version="1">' + ''.join(members) + tag_xml({'type': 'multipolygon', **tags}) + '</relation>')

    def save(self, path):
        with open(path, 'w') as f:
            f.write('<?xml version="1.0" encoding="UTF-8"?><osm version="0.6">' + ''.join(self.nodes + self.ways + self.rels) + '</osm>')


def tag_xml(tags):
    return ''.join(f'<tag k="{k}" v="{v}"/>' for k, v in tags.items())


class Classify(unittest.TestCase):
    def test_which_features_are_named_water_bodies(self):
        c = water.classify
        self.assertEqual(c({'natural': 'water', 'name': 'Lake Cuyamaca'}), 'lake')
        self.assertEqual(c({'natural': 'water', 'water': 'lake', 'name': 'Big Bear Lake'}), 'lake')
        self.assertEqual(c({'natural': 'water', 'water': 'pond', 'name': 'Doane Pond'}), 'pond')
        self.assertEqual(c({'natural': 'water', 'name': 'Mud Pond'}), 'pond')
        self.assertEqual(c({'natural': 'water', 'water': 'reservoir', 'name': 'El Capitan Reservoir'}), 'reservoir')
        self.assertEqual(c({'landuse': 'reservoir', 'name': 'Lake Henshaw'}), 'reservoir')
        self.assertEqual(c({'natural': 'water', 'intermittent': 'yes', 'name': 'Lake Elsinore'}), 'dry lake')
        self.assertEqual(c({'natural': 'mud', 'intermittent': 'yes', 'name': 'Silurian Lake'}), 'dry lake')
        self.assertEqual(c({'natural': 'sand', 'name': 'Coyote Dry Lake'}), 'dry lake')
        self.assertEqual(c({'natural': 'wetland', 'name': 'Laguna Meadow Slough'}), 'wetland')
        # Not lakes: rivers and canals, unnamed water, a meadow, a sand dune, a basin that is only a drainage basin.
        for t in ({'natural': 'water', 'water': 'river', 'name': 'San Diego River'}, {'natural': 'water', 'water': 'canal', 'name': 'All-American Canal'},
                  {'natural': 'water'}, {'natural': 'water', 'name': '  '}, {'natural': 'wetland', 'name': 'Big Meadow'},
                  {'natural': 'sand', 'name': 'Algodones Dunes'}, {'landuse': 'basin', 'name': 'Detention Basin 4'},
                  {'natural': 'water', 'waterway': 'riverbank', 'name': 'Colorado River'}, {'natural': 'water', 'water': 'pool', 'name': 'Town Pool'}):
            with self.subTest(t=t):
                self.assertIsNone(c(t))
        self.assertEqual(c({'landuse': 'basin', 'name': 'Upper Otay Ponds'}), 'pond')


class Shape(unittest.TestCase):
    def test_area_bounds_and_a_label_inside_even_for_a_crescent(self):
        g = water.shape([(square(0, 0, 10), [square(3, 3, 2)])])  # a ~1.11 x ~0.93 km lake with a small island
        k = 111320 * __import__('math').cos(__import__('math').radians(LAT + 5 * D))
        self.assertAlmostEqual(g['km2'], (10 * D * 110574 * 10 * D * k - 2 * D * 110574 * 2 * D * k) / 1e6, places=3)
        self.assertAlmostEqual(g['lat'], LAT + 5 * D, places=5)
        self.assertEqual((g['s'], g['w']), square(0, 0, 10)[0])
        # A C shape whose centroid is in the open middle: the label must land on water.
        c = [(LAT, LON), (LAT, LON + 10 * D), (LAT + 2 * D, LON + 10 * D), (LAT + 2 * D, LON + 2 * D), (LAT + 8 * D, LON + 2 * D),
             (LAT + 8 * D, LON + 10 * D), (LAT + 10 * D, LON + 10 * D), (LAT + 10 * D, LON)]
        g = water.shape([(c, [])])
        self.assertTrue(water.inside(c, g['lat'], g['lon']))

    def test_two_parts_label_on_the_larger(self):
        g = water.shape([(square(0, 0, 1), []), (square(20, 0, 5), [])])
        self.assertGreater(g['lon'], LON + 20 * D)
        self.assertEqual((g['w'], g['e']), (LON, LON + 25 * D))


def water_db(rows):
    db = sqlite3.connect(':memory:')
    db.executescript('CREATE TABLE trail(id INTEGER PRIMARY KEY, props TEXT, coords TEXT);')  # an empty trail layer
    water.write(db, rows)
    return db


def row(name, kind, x, y, size):
    g = water.shape([(square(x, y, size), [])])
    return (name, kind, g['lat'], g['lon'], g['s'], g['w'], g['n'], g['e'], g['km2'])


class Search(unittest.TestCase):
    def test_lakes_are_found_by_name_with_their_type_and_area(self):
        db = water_db([row('Silurian Lake', 'dry lake', 0, 0, 20), row('Lake Cuyamaca', 'reservoir', 100, 0, 15),
                       row('Mud Pond', 'pond', 200, 0, 1)])
        stats = names.build(db, log=lambda *a: None)
        self.assertEqual((stats['trails'], stats['water']), (0, 3))
        (r,) = names.ranked([names.search(db, 'silurian', limit=5)])
        self.assertEqual((r['name'], r['kind'], r['type'], r['source']), ('Silurian Lake', 'water', 'dry lake', 'osm'))
        self.assertAlmostEqual(r['areaKm2'], 20 * D * 110574 * 20 * D * 111320 * __import__('math').cos(__import__('math').radians(LAT)) / 1e6, delta=0.05)
        self.assertNotIn('lengthKm', r)
        self.assertAlmostEqual(r['lat'], LAT + 10 * D, places=4)
        self.assertEqual(r['bbox'], [round(LON, 5), round(LAT, 5), round(LON + 20 * D, 5), round(LAT + 20 * D, 5)])
        self.assertEqual([x['name'] for x in names.ranked([names.search(db, 'lake', limit=5)])], ['Lake Cuyamaca', 'Silurian Lake'])  # the name's start first
        self.assertEqual([x['name'] for x in names.ranked([names.search(db, 'lk cuy', limit=5)])], ['Lake Cuyamaca'])

    def test_same_name_lakes_close_together_are_one_and_far_apart_two(self):
        db = water_db([row('Twin Lakes', 'lake', 0, 0, 2), row('Twin Lakes', 'lake', 5, 0, 3),  # ~330 m apart: one
                       row('Twin Lakes', 'lake', 500, 0, 2)])  # ~47 km away: another
        names.build(db, log=lambda *a: None)
        found = sorted(names.ranked([names.search(db, 'twin lakes', LAT, LON + 500 * D, 5)]), key=lambda r: r['lng'])
        self.assertEqual(len(found), 2)
        far = found[0]
        self.assertEqual(far['bbox'][0], round(LON, 5))
        self.assertEqual(far['bbox'][2], round(LON + 8 * D, 5))
        self.assertGreater(far['lng'], LON + 5 * D, 'labelled on the larger part')

    def test_a_big_lake_ranks_with_a_long_trail(self):
        import test_names
        from test_names import Net, index
        net = Net()
        net.way(1, [(0, 0), (300, 0)], highway='path', name='Lake Morena Trail')  # 0.3 km of trail
        index(net)
        water.write(net.db, [row('Lake Morena', 'reservoir', 50, 50, 15)])  # ~2.8 km², ~6.7 km 'around'
        names.build(net.db, log=lambda *a: None)
        self.assertEqual([r['name'] for r in names.ranked([names.search(net.db, 'morena', limit=5)])], ['Lake Morena', 'Lake Morena Trail'])
        self.assertEqual(names.ranked([names.search(net.db, 'lake morena trail', limit=5)])[0]['kind'], 'trail')  # the whole name first


@unittest.skipIf(osmium is None, 'pyosmium not installed')
class Extract(unittest.TestCase):
    def test_named_water_from_an_openstreetmap_file(self):
        o = Osm()
        o.ring(square(0, 0, 3), natural='water', name='Doane Pond', water='pond')
        outer, island = o.ring(square(10, 0, 10)), o.ring(square(13, 3, 2))
        o.multipolygon(1, [outer], [island], natural='water', water='lake', name='Big Laguna Lake')
        o.ring(square(30, 0, 8), natural='mud', intermittent='yes', name='Silurian Lake')
        o.ring(square(40, 0, 2), natural='water', water='river', name='San Diego River')
        o.ring(square(45, 0, 2), natural='water')
        o.ring(square(50, 0, 6), natural='wetland', name='Big Meadow')
        o.ring(square(60, 0, 4), landuse='reservoir', name='Lake Henshaw')
        d = tempfile.mkdtemp()
        try:
            f = os.path.join(d, 'test.osm')
            o.save(f)
            rows = {r[0]: r for r in water.extract(f, d, log=lambda *a: None)}
        finally:
            shutil.rmtree(d, ignore_errors=True)
        self.assertEqual(set(rows), {'Doane Pond', 'Big Laguna Lake', 'Silurian Lake', 'Lake Henshaw'})
        self.assertEqual({k: r[1] for k, r in rows.items()},
                         {'Doane Pond': 'pond', 'Big Laguna Lake': 'lake', 'Silurian Lake': 'dry lake', 'Lake Henshaw': 'reservoir'})
        lake = rows['Big Laguna Lake']
        full, hole = water.shape([(square(10, 0, 10), [])])['km2'], water.shape([(square(13, 3, 2), [])])['km2']
        self.assertAlmostEqual(lake[8], full - hole, places=3)  # the island is not water
        self.assertTrue(water.inside(square(10, 0, 10), lake[2], lake[3]))


if __name__ == '__main__':
    unittest.main(warnings='ignore')
