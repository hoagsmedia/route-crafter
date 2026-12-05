# Trail and lake names for map search: find a named trail or lake anywhere in a region, not only in the area on screen.
#
# Built from the map's trail layer (display.py: every trail once, OpenStreetMap plus the Forest Service trails conflate.py
# added). The pieces of one trail share a name; pieces with the same name that connect or come within JOIN metres of
# each other are one trail ("Bear Creek Trail" in two forests is two results). For each trail: its name, number,
# sources, bounds, length, and up to POINTS points along it (to answer with a point near the map centre).
#
# Named lakes, ponds and reservoirs come from the water table (water.py); same-name ones within JOIN of each other are
# one result. Their size counts as the length of a trail around a square of the same area, so a big lake ranks with a
# long trail.
#
# Tables written into the region file: trail_name(id, name, ref, sources, s, w, n, e, km, points, kind, type) and
# trail_name_word(word, id), every word of a name and its number, accent- and case-folded, for prefix search.
# Search (search()): every word of the query must start a word of the trail's name or number. Results are ranked by
# match (the whole name, then the name's start, then words anywhere), then length, then distance from the given centre.
import json, math, re, time, unicodedata

JOIN = 1000    # metres: same-name pieces this close are one trail
POINTS = 64    # points kept along each trail, for "a point near the map centre"
VERSION = 2    # of the index's rules: a region file with an older index gets a new one (trails.py add_trail_layer)


ABBREV = {'mt': 'mount', 'mtn': 'mountain', 'pk': 'peak', 'cyn': 'canyon', 'crk': 'creek', 'ck': 'creek', 'lk': 'lake',
          'trl': 'trail', 'tr': 'trail', 'rd': 'road', 'spgs': 'springs', 'spg': 'spring', 'ft': 'fort', 'n': 'north',
          's': 'south', 'e': 'east', 'w': 'west'}


def raw_words(s):
    """Accent-, case- and punctuation-folded words, abbreviations as written."""
    s = unicodedata.normalize('NFKD', s or '').encode('ascii', 'ignore').decode().lower()
    return re.findall(r'[a-z0-9]+', s.replace("'", ''))


def fold(s):
    """'Señor Pk Trl' -> 'senor peak trail': accents, case, punctuation and common abbreviations folded."""
    return ' '.join(ABBREV.get(w, w) for w in raw_words(s))


def words(s):
    return fold(s).split()


def metres(a, b):
    k = math.cos(math.radians((a[0] + b[0]) / 2))
    return math.hypot((a[0] - b[0]) * 110574, (a[1] - b[1]) * 111320 * k)


def compact(name, ref, src, coords):
    """A piece as (name, ref, source, km, (s, w, n, e), points every ~JOIN/2 and its ends): its whole geometry is not
    kept, so all of California's named trails fit in a few hundred MB."""
    pts, along, total, last = [coords[0]], 0.0, 0.0, coords[0]
    for q in coords[1:]:
        d = metres(last, q)
        along, total, last = along + d, total + d, q
        if along >= JOIN / 2:
            pts.append(q)
            along = 0.0
    if pts[-1] is not coords[-1]:
        pts.append(coords[-1])
    la, lo = [q[0] for q in coords], [q[1] for q in coords]
    return (name, ref, src, total / 1000, (min(la), min(lo), max(la), max(lo)), [(round(q[0], 5), round(q[1], 5)) for q in pts])


def groups(pieces):
    """pieces: compact() tuples. Same-name pieces within JOIN metres of each other, joined."""
    by_name = {}
    for p in pieces:
        by_name.setdefault(fold(p[0]), []).append(p)
    for same in by_name.values():
        parent = list(range(len(same)))

        def root(i):
            while parent[i] != i:
                parent[i] = parent[parent[i]]
                i = parent[i]
            return i
        # Points every ~JOIN/2 along each piece (and its ends), bucketed by JOIN-sized cells: two pieces with points in
        # the same or nearby cells and within JOIN of each other are joined. A degree of longitude is shorter than one
        # of latitude (half as long at 60 degrees), so two cells either side are searched east and west.
        # A cell is no shorter than JOIN north to south (metres() counts 110574 m to a degree), so one row either side is enough.
        cell = JOIN / 110000
        grid = {}
        for i, piece in enumerate(same):
            for q in piece[5]:
                key = (int(q[0] // cell), int(q[1] // cell))
                for dy in (-1, 0, 1):
                    for dx in (-2, -1, 0, 1, 2):
                        for j, r in grid.get((key[0] + dy, key[1] + dx), ()):
                            if root(i) != root(j) and metres(q, r) <= JOIN:
                                parent[root(i)] = root(j)
                grid.setdefault(key, []).append((i, q))
        joined = {}
        for i, p in enumerate(same):
            joined.setdefault(root(i), []).append(p)
        yield from joined.values()


def summary(parts):
    names = {}
    for p in parts:
        names[p[0]] = names.get(p[0], 0) + 1
    name = max(names, key=lambda k: (names[k], k))  # the spelling most pieces use
    refs = {}
    for p in parts:  # the number most of its length carries ('2000' for the PCT, not every section number)
        for r in filter(None, (p[1] or '').split(';')):
            refs[r.strip()] = refs.get(r.strip(), 0) + p[3]
    coords = [q for p in parts for q in p[5]]
    if len(coords) > POINTS:  # sample the whole trail, including both ends
        coords = [coords[i * (len(coords) - 1) // (POINTS - 1)] for i in range(POINTS)]
    return {'name': name, 'ref': max(refs, key=lambda k: (refs[k], -len(k), k)) if refs else '', 'all_refs': ' '.join(refs),
            'sources': ','.join(sorted({p[2] for p in parts})),
            's': min(p[4][0] for p in parts), 'w': min(p[4][1] for p in parts), 'n': max(p[4][2] for p in parts), 'e': max(p[4][3] for p in parts),
            'km': round(sum(p[3] for p in parts), 2), 'points': [list(q) for q in coords]}


def build(db, log=print):
    t0 = time.time()
    db.executescript('''DROP TABLE IF EXISTS trail_name; DROP TABLE IF EXISTS trail_name_word;
      CREATE TABLE trail_name(id INTEGER PRIMARY KEY, name TEXT NOT NULL, folded TEXT NOT NULL, ref TEXT, sources TEXT, s REAL, w REAL, n REAL, e REAL,
                              km REAL, points TEXT, kind TEXT NOT NULL DEFAULT 'trail', type TEXT);
      CREATE TABLE trail_name_word(word TEXT NOT NULL, id INTEGER NOT NULL);''')
    pieces = []
    for props, coords in db.execute('SELECT props, coords FROM trail'):
        p = json.loads(props)
        if p.get('name') and not p.get('closed'):
            pieces.append(compact(p['name'], p.get('ref', ''), p.get('source', 'osm'), json.loads(coords)))
    rows, index = [], []
    for k, parts in enumerate(groups(pieces), 1):
        t = summary(parts)
        rows.append((k, t['name'], fold(t['name']), t['ref'], t['sources'], t['s'], t['w'], t['n'], t['e'], t['km'], json.dumps(t['points'], separators=(',', ':')), 'trail', None))
        index += [(w, k) for w in set(words(t['name']) + words(t['all_refs']))]  # every number finds it
    trails = len(rows)
    for parts in water_groups(db):
        k = len(rows) + 1
        big = max(parts, key=lambda p: p[8])
        rows.append((k, big[0], fold(big[0]), '', 'osm', min(p[4] for p in parts), min(p[5] for p in parts), max(p[6] for p in parts),
                     max(p[7] for p in parts), round(sum(p[8] for p in parts), 4), json.dumps([[big[2], big[3]]]), 'water', big[1]))
        index += [(w, k) for w in set(words(big[0]))]
    db.executemany('INSERT INTO trail_name VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)', rows)
    db.executemany('INSERT INTO trail_name_word VALUES (?,?)', index)
    db.execute('CREATE INDEX trail_name_word_word ON trail_name_word(word)')
    stats = {'trails': trails, 'water': len(rows) - trails, 'pieces': len(pieces), 'words': len(index), 'version': VERSION, 'seconds': round(time.time() - t0)}
    log('trail names:', stats)
    return stats


def water_groups(db):
    """Rows of the water table (water.py), same-name ones within JOIN of each other's bounds joined."""
    if not db.execute("SELECT 1 FROM sqlite_master WHERE name='water'").fetchone():
        return
    by_name = {}
    for r in db.execute('SELECT name, type, lat, lon, s, w, n, e, km2 FROM water'):
        by_name.setdefault(fold(r[0]), []).append(r)
    for same in by_name.values():
        parent = list(range(len(same)))

        def root(i):
            while parent[i] != i:
                parent[i] = parent[parent[i]]
                i = parent[i]
            return i

        def gap(a, b):  # metres between two bounding boxes (0 when they overlap)
            dy = max(0.0, a[4] - b[6], b[4] - a[6]) * 110574
            dx = max(0.0, a[5] - b[7], b[5] - a[7]) * 111320 * math.cos(math.radians(a[2]))
            return math.hypot(dx, dy)
        for i in range(len(same)):  # few lakes share a name in one region: pairs are cheap
            for j in range(i):
                if root(i) != root(j) and gap(same[i], same[j]) <= JOIN:
                    parent[root(i)] = root(j)
        joined = {}
        for i, r in enumerate(same):
            joined.setdefault(root(i), []).append(r)
        yield from joined.values()


def size_km(kind, km):
    """A trail's length; for a lake, the perimeter of a square of its area."""
    return 4 * math.sqrt(km) if kind == 'water' else km


def length_bucket(km):
    """Lengths within about 25% of each other count as equal, so the nearer of two similar trails comes first."""
    return math.floor(math.log(km + 0.05, 1.25))


def search(db, q, lat=None, lng=None, limit=10):
    """Named trails and lakes matching every word of q (each word a prefix of a word of the name or of a trail number), best
    first, as (sort key, result) pairs so results from several region files can be merged (see ranked()).

    The last word may be half typed, so it matches as typed and expanded ('Mount W', 'Tr'). Rank: the whole name, then
    its start, then words anywhere; then length (in buckets); then distance from lat, lng. Only the matches that can
    reach the top `limit` have their points read, so a word that matches most of the index stays fast."""
    raw = list(dict.fromkeys(raw_words(q)))  # dedupe, keep order
    if not raw:
        return []
    # The whole query, before 'trail' is dropped (exact names keep rank 0), with its last word expanded or as typed.
    every = raw_words(q)
    head = ' '.join(ABBREV.get(w, w) for w in every[:-1])
    wholes = {(head + ' ' + last).strip() for last in (ABBREV.get(every[-1], every[-1]), every[-1])}
    terms = [{ABBREV.get(w, w)} for w in raw[:-1]] + [{raw[-1], ABBREV.get(raw[-1], raw[-1])}]
    if len(terms) > 1:  # 'trail' is in most names: with other words it only slows the search down
        terms = [t for t in terms if not t & {'trail', 'trails'}] or terms
    ids = None
    for alts in terms:
        found = set()
        for w in alts:
            found |= {i for (i,) in db.execute('SELECT id FROM trail_name_word WHERE word >= ? AND word < ?', (w, w + '\x7f'))}
        ids = found if ids is None else ids & found
        if not ids:
            return []
    strip = lambda f: re.sub(r' trails?$', '', f)
    targets, cands = {strip(w) for w in wholes}, []
    ids = sorted(ids)
    for k in range(0, len(ids), 500):  # SQLite caps the number of bound values per statement
        chunk = ids[k:k + 500]
        for i, folded, kind, km in db.execute(f'SELECT id, folded, kind, km FROM trail_name WHERE id IN ({",".join("?" * len(chunk))})', chunk):
            km = size_km(kind, km)
            # The name as typed, then as typed but for 'trail' ('Lake Morena Trail' is the trail, 'Lake Morena' the lake),
            # then the name's start, then words anywhere.
            rank = 0 if folded in wholes else 1 if strip(folded) in targets else 2 if any(folded.startswith(w) for w in wholes) else 3
            cands.append(((rank, -length_bucket(km)), -km, i))
    cands.sort()
    # Distance only decides among equals: keep the top `limit`, plus everything tied with the last of them.
    keep = cands[:limit]
    if keep:
        keep += [c for c in cands[limit:] if c[0] == keep[-1][0]][:500]
    here, out = (lat, lng) if lat is not None and lng is not None else None, []
    rows = {r[0]: r for r in db.execute(f'SELECT id, name, ref, sources, s, w, n, e, km, points, kind, type FROM trail_name WHERE id IN ({",".join("?" * len(keep))})',
                                       [c[2] for c in keep])} if keep else {}
    for (rank, bucket), negkm, i in keep:
        _, name, ref, sources, s, w_, n, e, km, points, kind, type_ = rows[i]
        pts = json.loads(points)
        at = min(pts, key=lambda p: metres(p, here)) if here else pts[len(pts) // 2]
        out.append(((rank, bucket, metres(at, here) if here else 0, negkm),
                    {'name': name, **({'ref': ref} if ref else {}), 'lat': at[0], 'lng': at[1],
                     'bbox': [round(w_, 5), round(s, 5), round(e, 5), round(n, 5)], 'kind': kind,
                     **({'type': type_, 'areaKm2': round(km, 3)} if kind == 'water' else {'lengthKm': round(km, 1)}), 'source': sources}))
    out.sort(key=lambda r: r[0])
    return out[:limit]


def ranked(lists, limit=10):
    """Results of several search() calls (one per region file), merged best first."""
    return [r for _, r in sorted((x for l in lists for x in l), key=lambda x: x[0])[:limit]]
