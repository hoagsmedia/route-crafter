"""Mapterhorn's elevation tiles (https://mapterhorn.com): the same USGS 3DEP 1 m lidar the tiler cuts, already cut, as
512 px Terrarium WebP tiles of zoom 13-16 in one PMTiles archive per zoom-6 area, read by HTTP range requests. A tile
whose USGS sources are not on the pod's SSD yet is cut from these in a fraction of a second instead of by slow range
reads of the USGS files (checked at Mt Whitney: median difference 1.6 cm). Pure Python (no GDAL), so it is unit-tested:
tests/lidar-night.test.mjs.
"""
import gzip, http.client, struct, threading, urllib.error, urllib.parse, urllib.request

URL = 'https://data.source.coop/mapterhorn/mapterhorn/{}.pmtiles'
UA = {'User-Agent': 'route-crafter-lidar/1'}
MIN_Z, MAX_Z = 13, 16  # the zooms the regional archives hold
_headers, _dirs, _guard = {}, {}, threading.Lock()
MAX_DIRS = 4000  # leaf directories kept in memory (a few KB each)
# Recent tiles (~180 KB each): one 512 px tile is four of the tiler's 256 px tiles, asked for one after another.
_tiles, MAX_TILES, _fetching = {}, 256, {}


def tile_id(z, x, y):
    """PMTiles' tile id: all tiles of lower zooms, then the position along the Hilbert curve at this zoom."""
    acc = (4 ** z - 1) // 3
    n, d, s = 2 ** z, 0, 2 ** z // 2
    while s > 0:
        rx = 1 if x & s else 0
        ry = 1 if y & s else 0
        d += s * s * ((3 * rx) ^ ry)
        if ry == 0:
            if rx == 1:
                x, y = n - 1 - x, n - 1 - y
            x, y = y, x
        s //= 2
    return acc + d


def archive(z, x, y):
    """The regional archive holding a tile: named by its zoom-6 parent."""
    d = z - 6
    return f'6-{x >> d}-{y >> d}'


def _varint(b, i):
    v = shift = 0
    while True:
        c = b[i]
        i += 1
        v |= (c & 0x7f) << shift
        shift += 7
        if c < 0x80:
            return v, i


def parse_directory(b):
    """A PMTiles directory: [(tile id, run length, length, offset)], ids ascending."""
    n, i = _varint(b, 0)
    ids, last = [], 0
    for _ in range(n):
        delta, i = _varint(b, i)
        last += delta
        ids.append(last)
    runs, lens, offs = [], [], []
    for _ in range(n):
        v, i = _varint(b, i)
        runs.append(v)
    for _ in range(n):
        v, i = _varint(b, i)
        lens.append(v)
    for k in range(n):
        v, i = _varint(b, i)
        offs.append(offs[k - 1] + lens[k - 1] if v == 0 and k > 0 else v - 1)
    return list(zip(ids, runs, lens, offs))


def find(entries, tid):
    """The entry covering tile id `tid` (a tile, a run of tiles, or a leaf directory), or None."""
    lo, hi, hit = 0, len(entries) - 1, None
    while lo <= hi:
        mid = (lo + hi) // 2
        if entries[mid][0] <= tid:
            hit, lo = entries[mid], mid + 1
        else:
            hi = mid - 1
    if hit is None:
        return None
    i, run, _, _ = hit
    return hit if run == 0 or tid < i + run else None


# At most CONNECTIONS requests at once per pod, each on a kept-open connection (one per thread). A new HTTPS connection
# for every range request, hundreds at once, took the cluster's network down twice (connections reset, then "network
# unreachable" on every pod).
CONNECTIONS = 8
_conns, _local = threading.BoundedSemaphore(CONNECTIONS), threading.local()


def _get(url, start, length, timeout=20):
    parts = urllib.parse.urlsplit(url)
    headers = {**UA, 'Range': f'bytes={start}-{start + length - 1}'}
    with _conns:
        for attempt in (0, 1):  # a kept-open connection the server has closed: open a new one once
            conn = getattr(_local, 'conn', None)
            if conn is None:
                conn = _local.conn = http.client.HTTPSConnection(parts.netloc, timeout=timeout)
            try:
                conn.request('GET', parts.path, headers=headers)
                r = conn.getresponse()
                body = r.read()
            except (http.client.HTTPException, OSError):
                conn.close()
                _local.conn = None
                if attempt:
                    raise
                continue
            if r.status == 404:
                raise urllib.error.HTTPError(url, 404, 'Not Found', r.headers, None)
            if r.status not in (200, 206):
                raise OSError(f'Mapterhorn answered {r.status}')
            return body


def _header(name):
    with _guard:
        h = _headers.get(name)
    if h is None:
        url = URL.format(name)
        raw = _get(url, 0, 16384)  # header and, in practice, the root directory with it
        if raw[:7] != b'PMTiles' or raw[7] != 3:
            raise ValueError('not a PMTiles v3 archive')
        root_off, root_len, _, _, leaf_off, _, data_off = struct.unpack('<7Q', raw[8:64])
        gz = raw[97] == 2
        body = raw[root_off:root_off + root_len] if root_off + root_len <= len(raw) else _get(url, root_off, root_len)
        h = {'url': url, 'leaf': leaf_off, 'data': data_off, 'gz': gz, 'root': parse_directory(gzip.decompress(body) if gz else body)}
        with _guard:
            _headers[name] = h
    return h


def fetch(z, x, y):
    """The WebP bytes of tile z/x/y (zoom 13-16, 512 px), or None where Mapterhorn has no such tile."""
    if not MIN_Z <= z <= MAX_Z:
        return None
    key = (z, x, y)
    with _guard:
        hit = _tiles.get(key)
        if hit is None:  # one fetch per tile: the others asking at the same moment wait for it
            lock = _fetching.setdefault(key, threading.Lock())
    if hit is not None:
        return hit
    with lock:
        with _guard:
            hit = _tiles.get(key)
        if hit is not None:
            return hit
        try:
            data = _fetch(z, x, y)
        finally:
            with _guard:
                _fetching.pop(key, None)
        if data:
            with _guard:
                if len(_tiles) >= MAX_TILES:
                    _tiles.pop(next(iter(_tiles)))
                _tiles[key] = data
        return data


def _fetch(z, x, y):
    try:
        h = _header(archive(z, x, y))
    except urllib.error.HTTPError as e:
        if e.code == 404:  # no archive for this area (sea, outside the high-resolution coverage)
            return None
        raise
    tid, entries = tile_id(z, x, y), h['root']
    for _ in range(4):
        e = find(entries, tid)
        if e is None:
            return None
        _, run, length, offset = e
        if run:
            return _get(h['url'], h['data'] + offset, length)
        key = (h['url'], offset)
        with _guard:
            entries = _dirs.get(key)
        if entries is None:
            raw = _get(h['url'], h['leaf'] + offset, length)
            entries = parse_directory(gzip.decompress(raw) if h['gz'] else raw)
            with _guard:
                if len(_dirs) >= MAX_DIRS:
                    _dirs.pop(next(iter(_dirs)))
                _dirs[key] = entries
    return None
