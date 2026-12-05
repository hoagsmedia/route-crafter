"""Route Crafter lidar tiler: USGS 3DEP 1 m bare-earth elevation as Terrarium PNG tiles.

Runs as one pod per cluster node, each with its own SSD volume (/data). Route Crafter sends every tile in an area to
the same pod (sharded by the tile's zoom-13 parent), so that pod's SSD builds up the source lidar files and rendered
tiles for that area. Sources are USGS Cloud-Optimized GeoTIFFs: read remotely by range requests on first use, then
downloaded to the SSD in the background so later renders are local. Where no lidar covers a pixel, the tile is filled
from the global Mapzen/AWS terrain model, so every tile is complete. Public data only; no user data reaches this pod.
"""
import json, math, os, queue, shutil, threading, time, urllib.error, urllib.parse, urllib.request, uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np
from osgeo import gdal

import mapterhorn
import night as nightly

gdal.UseExceptions()
for k, v in {'GDAL_DISABLE_READDIR_ON_OPEN': 'EMPTY_DIR', 'CPL_VSIL_CURL_ALLOWED_EXTENSIONS': '.tif,.png', 'GDAL_HTTP_MULTIRANGE': 'YES',
             'GDAL_HTTP_MERGE_CONSECUTIVE_RANGES': 'YES', 'VSI_CACHE': 'TRUE', 'VSI_CACHE_SIZE': '134217728', 'GDAL_CACHEMAX': '512',
             'GDAL_HTTP_TIMEOUT': '30', 'GDAL_HTTP_MAX_RETRY': '3', 'GDAL_HTTP_RETRY_DELAY': '1', 'GDAL_NUM_THREADS': '2'}.items():
    gdal.SetConfigOption(k, v)

DATA = os.environ.get('DATA_DIR', '/data')
PORT = int(os.environ.get('PORT', '8080'))
MIN_Z, MAX_Z, INDEX_Z = 10, 17, 10  # from zoom 10 the surveys' overviews cut a tile in seconds
MIN_FREE = float(os.environ.get('MIN_FREE_GB', '45')) * 2**30  # stop downloading sources below this much free SSD
# This pod's source cache never grows past this (least recently used sources go first): the node's SSD is shared.
MAX_SOURCE = float(os.environ.get('MAX_SOURCE_GB', '100')) * 2**30
TNM = 'https://tnmaccess.nationalmap.gov/api/v1/products'
SOURCE_PREFIX = 'https://prd-tnm.s3.amazonaws.com/StagedProducts/Elevation/1m/'
AWS = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'
ND = -99999.0
HALF = math.pi * 6378137
UA = {'User-Agent': 'route-crafter-lidar/1'}

renders = threading.BoundedSemaphore(int(os.environ.get('RENDERS', '3')))
locks, locks_guard = {}, threading.Lock()
index_locks = [threading.Lock() for _ in range(64)]
LOW_DISK = 20 * 2**30  # below this, rendered tiles are served without being stored, and the janitor prunes
TTL = {'full': 180 * 86400, 'partial': 7 * 86400, 'none': 7 * 86400, 'mt': 3 * 86400}  # 'mt': re-cut from our own sources once downloaded  # re-render to pick up new surveys and downloads
# Where the source changes (one survey to an older one, or lidar to the global model) the two rarely agree: a step of
# a metre or more, which 3D draws as a wall. Each newly used source is bent to meet what is already there, fully at the
# join and not at all FEATHER_M metres away. Tiles are cut with a margin, so a join just outside a tile is seen too and
# neighbouring tiles agree. RENDER names the tile files: a change in how tiles are cut gives new names.
FEATHER_M, RENDER = 60.0, 'r2'
stats = {'rendered': 0, 'hits': 0, 'lidar': 0, 'partial': 0, 'fallback': 0, 'mapterhorn': 0, 'errors': 0, 'downloaded': 0, 'prefetched': 0, 'evicted': 0}
STARTED, EVICT_AFTER = time.time(), 3 * 86400  # a source unused this long may give its room to a new area
# The want-list (night.py): boxes pushed by Route Crafter, this pod's zoom-13 tiles of them, and the source files those
# need (None until worked out: until then nothing is evicted, so a wanted source cannot be deleted by mistake).
PODS = int(os.environ.get('PODS', '3'))
try:
    POD = int(os.environ.get('HOSTNAME', '').rsplit('-', 1)[-1]) % PODS
except ValueError:
    POD = 0
want = {'boxes': [], 'tiles': [], 'parents': [], 'sources': None}
want_changed, download_lock = threading.Event(), threading.Lock()
stats.update({'night': 'idle', 'nightTiles': 0, 'nightDownloads': 0, 'wantBoxes': 0, 'wantTiles': 0, 'wantSources': 0, 'wantDone': 0})
downloads, queued_downloads = queue.Queue(), set()
prefetches = queue.Queue(maxsize=20000)


def log(message):
    print(f'{datetime.now(timezone.utc).isoformat(timespec="seconds")} {message}', flush=True)


def forever(work):
    """Runs a background loop for good: an unexpected error is logged and the loop starts again a minute later, instead
    of its thread dying silently."""
    def run():
        while True:
            try:
                work()
            except Exception as e:  # noqa: BLE001
                log(f'{work.__name__} stopped: {e!r}; restarting in 60 s')
                time.sleep(60)
    threading.Thread(target=run, daemon=True, name=work.__name__).start()


def bounds(z, x, y):
    size = 2 * HALF / 2**z
    return (-HALF + x * size, HALF - (y + 1) * size, -HALF + (x + 1) * size, HALF - y * size)


def lonlat(z, x, y):
    n = 2**z
    lat = lambda t: math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * t / n))))
    return (x / n * 360 - 180, lat(y + 1), (x + 1) / n * 360 - 180, lat(y))


def fetch(url, timeout=30):
    with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=timeout) as r:
        return r.read()


def atomic_write(path, data):
    if shutil.disk_usage(DATA).free < LOW_DISK:
        return
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = f'{path}.{uuid.uuid4().hex}.part'
    with open(tmp, 'wb') as f:
        f.write(data)
    os.replace(tmp, path)


def products(z, x, y, pad=0.0):
    """1 m DEM products covering a tile (and `pad` tiles' width around it), newest first. The USGS index is cached
    per zoom-10 area on the SSD."""
    d = z - INDEX_Z
    ix, iy = x >> d, y >> d
    path = f'{DATA}/index/{ix}_{iy}.json'
    with index_locks[hash((ix, iy)) % len(index_locks)]:
        items = load_index(path, ix, iy)
    w, s, e, n = lonlat(z, x, y)
    dw, dh = (e - w) * pad, (n - s) * pad
    w, s, e, n = w - dw, s - dh, e + dw, n + dh
    hits = {i['url']: i for i in items if i['box'][0] < e and i['box'][2] > w and i['box'][1] < n and i['box'][3] > s}
    return sorted(hits.values(), key=lambda i: i['date'], reverse=True)


def load_index(path, ix, iy):
    items = None
    try:
        if time.time() - os.path.getmtime(path) < 30 * 86400:
            items = json.load(open(path))
    except OSError:
        pass
    if items is None:
        w, s, e, n = lonlat(INDEX_Z, ix, iy)
        items, offset = [], 0
        while True:
            q = urllib.parse.urlencode({'datasets': 'Digital Elevation Model (DEM) 1 meter', 'bbox': f'{w},{s},{e},{n}',
                                        'prodFormats': 'GeoTIFF', 'max': 200, 'offset': offset})
            page = json.loads(fetch(f'{TNM}?{q}', 60))
            for i in page.get('items', []):
                url, box = i.get('downloadURL', ''), i.get('boundingBox') or {}
                if url.startswith(SOURCE_PREFIX) and url.endswith('.tif') and '..' not in url and all(k in box for k in ('minX', 'minY', 'maxX', 'maxY')):
                    items.append({'url': url, 'date': i.get('publicationDate') or '', 'box': [box['minX'], box['minY'], box['maxX'], box['maxY']], 'size': i.get('sizeInBytes')})
            offset += len(page.get('items', []))
            if not page.get('items') or offset >= page.get('total', 0) or offset >= 1000:
                break
        atomic_write(path, json.dumps(items).encode())
    return items


def local_path(url):
    return f'{DATA}/src/' + url[len(SOURCE_PREFIX):].replace('/', '__')


def source(item):
    p = local_path(item['url'])
    if os.path.exists(p):
        try:
            if time.time() - os.path.getmtime(p) > 6 * 3600:
                os.utime(p)  # "last used": when the SSD is full, the least recently used sources make room (make_room)
        except OSError:
            pass
        return p, True
    return '/vsicurl/' + item['url'], False


def warp(src, box, size=256):
    ds = gdal.Warp('', src, format='MEM', outputBounds=box, width=size, height=size, dstSRS='EPSG:3857',
                   resampleAlg='bilinear', dstNodata=ND, outputType=gdal.GDT_Float32, multithread=True)
    a = ds.GetRasterBand(1).ReadAsArray().astype(np.float32)
    a[~np.isfinite(a) | (a < -500) | (a > 9000)] = ND
    return a


def aws_tile(zp, ax, ay):
    """One tile of the global terrain model as heights (cached on the SSD), or None off the map."""
    if not 0 <= ay < 2**zp:
        return None
    ax %= 2**zp
    path = f'{DATA}/aws/{zp}/{ax}/{ay}.png'
    data = None
    if not os.path.exists(path):
        data = fetch(AWS.format(z=zp, x=ax, y=ay), 20)
        atomic_write(path, data)
    if os.path.exists(path):
        rgb = gdal.Open(path).ReadAsArray().astype(np.float32)
    else:  # low on disk, so not stored: read it from memory
        name = f'/vsimem/{uuid.uuid4().hex}.png'
        gdal.FileFromMemBuffer(name, data)
        try:
            rgb = gdal.Open(name).ReadAsArray().astype(np.float32)
        finally:
            gdal.Unlink(name)
    return rgb[0] * 256 + rgb[1] + rgb[2] / 256 - 32768


def aws_fill(z, x, y, box, size):
    """The global terrain model over a window (resampled from zoom 15 at most), for pixels no lidar covers: the
    model tile under the tile and its eight neighbours, so a window's margin is covered too."""
    zp = min(z, 15)
    ax, ay = x >> (z - zp), y >> (z - zp)
    mosaic = np.full((768, 768), ND, np.float32)
    for dy in (-1, 0, 1):
        for dx in (-1, 0, 1):
            e = aws_tile(zp, ax + dx, ay + dy)
            if e is not None:
                mosaic[(dy + 1) * 256:(dy + 2) * 256, (dx + 1) * 256:(dx + 2) * 256] = e
    mem = gdal.GetDriverByName('MEM').Create('', 768, 768, 1, gdal.GDT_Float32)
    minx, _, _, maxy = bounds(zp, ax - 1, ay - 1)
    step = 2 * HALF / 2**zp / 256
    mem.SetGeoTransform((minx, step, 0, maxy, 0, -step))
    mem.SetProjection('EPSG:3857')
    band = mem.GetRasterBand(1)
    band.SetNoDataValue(ND)
    band.WriteArray(mosaic)
    return warp(mem, box, size)


def blur(a, h):
    """Box blur of radius h (zero outside), twice: a soft, wide average."""
    for _ in range(2):
        for axis in (0, 1):
            c = np.cumsum(np.pad(a, [(h + 1, h) if i == axis else (0, 0) for i in range(2)]), axis=axis, dtype=np.float64)
            hi = [slice(None)] * 2
            lo = [slice(None)] * 2
            hi[axis], lo[axis] = slice(2 * h + 1, None), slice(None, -(2 * h + 1))
            a = ((c[tuple(hi)] - c[tuple(lo)]) / (2 * h + 1)).astype(np.float32)
    return a


def meet(out, a, fill, reach):
    """`a` bent to meet `out` where `a` fills in (`fill`) next to pixels `out` already has: by the local height
    difference along the join, fully there and fading to nothing `reach` pixels away. The step a join between two
    sources would leave becomes a smooth slope."""
    have = out != ND
    total = np.zeros(out.shape, np.float32)
    count = np.zeros(out.shape, np.float32)
    for dy, dx in ((-1, 0), (1, 0), (0, -1), (0, 1)):
        src = (slice(max(dy, 0), out.shape[0] + min(dy, 0)), slice(max(dx, 0), out.shape[1] + min(dx, 0)))
        dst = (slice(max(-dy, 0), out.shape[0] + min(-dy, 0)), slice(max(-dx, 0), out.shape[1] + min(-dx, 0)))
        ok = have[src] & fill[dst]
        total[dst] += np.where(ok, out[src] - a[dst], 0)
        count[dst] += ok
    seam = count > 0
    if not seam.any():
        return a
    # A difference this large is not two surveys of one ground (a cliff edge, a bad pixel): leave it.
    step = np.clip(np.where(seam, total / np.maximum(count, 1), 0), -40, 40)
    h = max(1, reach // 2)
    weight = blur(seam.astype(np.float32), h)
    offset = np.where(weight > 1e-6, blur(step * seam, h) / np.maximum(weight, 1e-6), 0)
    near = np.clip(2 * blur(have.astype(np.float32), h), 0, 1)
    return np.where(fill, a + offset * near, a)


def quantum(z):
    """The height step a tile at zoom z is rounded to: 2^(18-z)/256 m (8 mm at zoom 17, 3 cm at 15, 12.5 cm at 13, 1 m at
    10), well inside the survey's ~10 cm accuracy for the pixel size. Terrarium otherwise stores 4 mm steps of noise,
    which PNG cannot compress: rounded, tiles are 12-40% smaller (measured on Sierra tiles, zooms 12-17)."""
    return 2.0 ** (18 - z) / 256


def terrarium(elev, z=MAX_Z + 1):
    step = quantum(z)
    elev = np.round(elev / step) * step
    v = np.clip(elev + 32768, 0, 65535.996)
    r = np.floor(v / 256)
    g = np.floor(v) - r * 256
    b = np.floor((v - np.floor(v)) * 256)
    mem = gdal.GetDriverByName('MEM').Create('', 256, 256, 3, gdal.GDT_Byte)
    for i, band in enumerate((r, g, b)):
        mem.GetRasterBand(i + 1).WriteArray(band.astype(np.uint8))
    name = f'/vsimem/{uuid.uuid4().hex}.png'
    gdal.Translate(name, mem, format='PNG', creationOptions=['ZLEVEL=6'])
    f = gdal.VSIFOpenL(name, 'rb')
    try:
        gdal.VSIFSeekL(f, 0, 2)
        size = gdal.VSIFTellL(f)
        gdal.VSIFSeekL(f, 0, 0)
        return bytes(gdal.VSIFReadL(1, size, f))
    finally:
        gdal.VSIFCloseL(f)
        gdal.Unlink(name)


MT_MIN = mapterhorn.MIN_Z - 2  # zoom 11 is 16 of Mapterhorn's zoom-13 tiles; zoom 10 (64) was too many requests
# Mapterhorn cuts are network waits, not CPU work: they have their own limit and leave the render slots to USGS cuts.
mt_slots = threading.BoundedSemaphore(int(os.environ.get('MT_FETCHES', '24')))


def _webp_heights(data):
    name = f'/vsimem/{uuid.uuid4().hex}.webp'
    gdal.FileFromMemBuffer(name, data)
    try:
        rgb = gdal.Open(name).ReadAsArray().astype(np.float32)
    finally:
        gdal.Unlink(name)
    return rgb[0] * 256 + rgb[1] + rgb[2] / 256 - 32768 if rgb.shape[1:] == (512, 512) else None


def _halve(a, times):
    """Average 2x2 blocks, `times` times (the same ground at half the detail each time)."""
    for _ in range(times):
        a = a.reshape(a.shape[0] // 2, 2, a.shape[1] // 2, 2).mean(axis=(1, 3))
    return a


def from_mapterhorn(z, x, y):
    """Tile z/x/y's heights from Mapterhorn's 512 px tiles (zoom 13-16), or None where it has none or cannot be
    reached. Zoom 14-17: a quarter of the tile one zoom up, as it is. Zoom 13: its own tile halved.
    Zoom 12 and 11:
    their 4 or 16 zoom-13 tiles, halved two or three times."""
    try:
        if z >= mapterhorn.MIN_Z + 1:
            data = mapterhorn.fetch(z - 1, x >> 1, y >> 1)
            elev = _webp_heights(data) if data else None
            if elev is None:
                return None
            ox, oy = (x & 1) * 256, (y & 1) * 256
            return np.ascontiguousarray(elev[oy:oy + 256, ox:ox + 256])
        d = mapterhorn.MIN_Z - z  # 0 at zoom 13, 1 at 12, 2 at 11
        n = 2 ** d
        cells = [(dx, dy) for dy in range(n) for dx in range(n)]
        with ThreadPoolExecutor(min(8, len(cells))) as pool:
            parts = list(pool.map(lambda c: mapterhorn.fetch(mapterhorn.MIN_Z, (x << d) + c[0], (y << d) + c[1]), cells))
        big = np.empty((512 * n, 512 * n), np.float32)
        for (dx, dy), data in zip(cells, parts):
            elev = _webp_heights(data) if data else None
            if elev is None:
                return None
            big[dy * 512:(dy + 1) * 512, dx * 512:(dx + 1) * 512] = elev
        return np.ascontiguousarray(_halve(big, d + 1), dtype=np.float32)
    except Exception as e:  # noqa: BLE001 - unreachable: cut from the USGS files as before
        log(f'mapterhorn {z}/{x}/{y}: {e!r}')
        return None


FROM_CHILDREN = (10, 11)  # built from their four children when those are cut already


def from_children(z, x, y):
    """Zoom 10 or 11 as the average of its four tiles one zoom down, when the pods that serve them have all four cut
    already: no USGS reads, and it matches the zoom below exactly. (bytes, kind), or None when a child is not cut yet
    (asking it to be cut would chain: a cold zoom 10 waited for 16 zoom-12 cuts, mostly outside the view). Kept a week
    ('partial'), as its children may be cut again."""
    kids = [(z + 1, 2 * x + dx, 2 * y + dy) for dy in (0, 1) for dx in (0, 1)]

    def get(t):
        url = f'http://lidar-{nightly.shard(*t) % PODS}.lidar:{PORT}/terrain/{t[0]}/{t[1]}/{t[2]}.png?cached=1'
        with urllib.request.urlopen(url, timeout=10) as r:
            source, data = r.headers.get('X-Lidar'), r.read()
        if source not in ('full', 'partial', 'none'):
            raise RuntimeError(f'child {t} answered {source}')
        name = f'/vsimem/{uuid.uuid4().hex}.png'
        gdal.FileFromMemBuffer(name, data)
        try:
            rgb = gdal.Open(name).ReadAsArray().astype(np.float32)
        finally:
            gdal.Unlink(name)
        return source, rgb[0] * 256 + rgb[1] + rgb[2] / 256 - 32768
    try:
        with ThreadPoolExecutor(4) as pool:
            parts = list(pool.map(get, kids))
    except urllib.error.HTTPError as e:
        if e.code != 404:
            log(f'zoom {z} from its children {z}/{x}/{y}: {e!r}')
        return None
    except Exception as e:  # noqa: BLE001
        log(f'zoom {z} from its children {z}/{x}/{y}: {e!r}')
        return None
    big = np.empty((512, 512), np.float32)
    for (_, cx, cy), (_, elev) in zip(kids, parts):
        big[(cy & 1) * 256:(cy & 1) * 256 + 256, (cx & 1) * 256:(cx & 1) * 256 + 256] = elev
    kind = 'none' if all(src == 'none' for src, _ in parts) else 'partial'
    return terrarium(np.ascontiguousarray(_halve(big, 1), dtype=np.float32), z), kind


def quick(z, x, y):
    """A first visit (the tile's USGS files not on the SSD yet): Mapterhorn's cut of the same survey, in about half a
    second instead of seconds to minutes of range reads. The USGS files are queued, and the tile is cut again from them
    once its 'mt' copy is three days old. None where this does not apply."""
    if z < MT_MIN:
        return None
    items = products(z, x, y, 0.1)
    if not items or all(source(i)[1] for i in items):
        return None
    with mt_slots:
        elev = from_mapterhorn(z, x, y)
    if elev is None:
        return None
    for item in items:
        want_download(item)
    return terrarium(elev, z)


def render(z, x, y):
    # Metres per pixel here, the blend's reach in pixels, and the margin cut around the tile (two reaches: the blur
    # runs twice) so joins just outside it are blended the same way the neighbouring tile blends them.
    mpp = 2 * HALF / 2**z / 256 * math.cos(math.radians((lonlat(z, x, y)[1] + lonlat(z, x, y)[3]) / 2))
    reach = int(min(64, max(2, round(FEATHER_M / mpp))))
    m = 2 * reach + 2
    size = 256 + 2 * m
    w, s, e, n = bounds(z, x, y)
    px = (e - w) / 256
    box = (w - m * px, s - m * px, e + m * px, n + m * px)
    core = (slice(m, m + 256), slice(m, m + 256))
    items = products(z, x, y, m / 256)
    out = np.full((size, size), ND, np.float32)
    used, failed = [], False
    for item in items:
        if not (out == ND).any():
            break
        src, _ = source(item)
        try:
            a = warp(src, box, size)
        except RuntimeError as e:
            log(f'read failed {item["url"]} for {z}/{x}/{y}: {e}')
            failed = True
            continue
        fill = (out == ND) & (a != ND)
        if fill.any():
            out[fill] = meet(out, a, fill, reach)[fill]
            used.append(item)
    lidar = (out[core] != ND).any()
    gap = out == ND
    kind = 'full' if lidar and not gap[core].any() else 'partial' if lidar else 'none'
    if gap.any():
        model = aws_fill(z, x, y, box, size)
        fill = gap & (model != ND)
        out[fill] = meet(out, model, fill, reach)[fill]
    tile = out[core]
    if (tile == ND).any():  # not even the model here (off its edge): the middle height of the rest
        rest = tile[tile != ND]
        tile[tile == ND] = np.median(rest) if rest.size else 0
    for item in used:
        want_download(item)
    return terrarium(np.ascontiguousarray(tile), z), kind, failed


def cached(path):
    for kind in ('full', 'partial', 'none', 'mt'):
        try:  # cut the old way (a step at every change of source): cut again
            os.remove(f'{path}.{kind}.png')
        except OSError:
            pass
        f = f'{path}.{RENDER}.{kind}.png'
        try:
            if time.time() - os.path.getmtime(f) < TTL[kind]:
                return open(f, 'rb').read(), kind
            os.remove(f)
        except OSError:
            pass
    return None


def tile(z, x, y):
    path = f'{DATA}/tiles/{z}/{x}/{y}'
    hit = cached(path)
    if hit:
        stats['hits'] += 1
        return (*hit, False)
    key = (z, x, y)
    with locks_guard:
        lock = locks.setdefault(key, threading.Lock())
    with lock:
        try:
            hit = cached(path)
            if hit:
                return (*hit, False)
            # Zoom 10-11 from their children; a first visit's tile from Mapterhorn; otherwise cut from the USGS files.
            got = from_children(z, x, y) if z in FROM_CHILDREN else None
            if got is None:
                mt = quick(z, x, y)
                got = (mt, 'mt') if mt is not None else None
            if got:
                (data, kind), failed = got, False
            else:
                with renders:
                    data, kind, failed = render(z, x, y)
            if not failed:  # a source that could not be read this time (throttling, network) must not stick
                atomic_write(f'{path}.{RENDER}.{kind}.png', data)
            stats['rendered'] += 1
            stats['lidar' if kind == 'full' else 'mapterhorn' if kind == 'mt' else kind if kind == 'partial' else 'fallback'] += 1
            return data, kind, failed
        finally:
            with locks_guard:
                locks.pop(key, None)


def want_download(item):
    if item['url'] in queued_downloads or os.path.exists(local_path(item['url'])):
        return
    queued_downloads.add(item['url'])
    downloads.put(item)


source_size = {'bytes': None}


def source_bytes():
    """Bytes of lidar sources on this pod's SSD (counted once, then kept up to date)."""
    if source_size['bytes'] is None:
        try:
            source_size['bytes'] = sum(e.stat().st_size for e in os.scandir(f'{DATA}/src') if e.name.endswith('.tif'))
        except OSError:
            source_size['bytes'] = 0
    return source_size['bytes']


def room(need):
    return nightly.has_room(shutil.disk_usage(DATA).free, source_bytes(), need, MIN_FREE, MAX_SOURCE)


def drop_source(name):
    path = f'{DATA}/src/{name}'
    size = os.path.getsize(path)
    os.remove(path)
    source_size['bytes'] = max(0, source_bytes() - size)
    stats['evicted'] += 1


def make_room(need):
    """Frees SSD room for a new area's source: deletes sources no render has used for days, least recently used first.

    Without this a full SSD stops caching for good: every tile of a newly visited area is then read from USGS by range
    requests (about a second each) instead of from the SSD (tens of milliseconds). A deleted source is only a cache:
    it is read remotely, and downloaded again, if its area is visited again."""
    if time.time() - STARTED < 86400:  # uses are recorded only since this start: give them a day to show
        return False
    src = f'{DATA}/src'
    try:
        if want['boxes'] and want['sources'] is None:  # the want-list's sources are not known yet: delete nothing
            return False
        files = nightly.eviction_order([(os.path.getmtime(f'{src}/{n}'), n) for n in os.listdir(src) if n.endswith('.tif')],
                                       want['sources'] or set())
        for used, name in files[:6]:
            if room(need):
                return True
            if time.time() - used < EVICT_AFTER:
                break
            # A want-list may have arrived since the list was made: its sources are not known yet, or include this one.
            if want['boxes'] and want['sources'] is None:
                break
            if name in (want['sources'] or set()):
                continue
            drop_source(name)
    except OSError as e:
        log(f'make_room: {e}')
    return room(need)


def download(item):
    """Copies one lidar source to this node's SSD (one at a time). True when it arrived."""
    path = local_path(item['url'])
    with download_lock:
        try:
            need = item.get('size') or 6e8
            if os.path.exists(path) or (not room(need) and not make_room(need)):
                return False
            os.makedirs(os.path.dirname(path), exist_ok=True)
            tmp = path + '.part'
            with urllib.request.urlopen(urllib.request.Request(item['url'], headers=UA), timeout=60) as r, open(tmp, 'wb') as f:
                expected = int(r.headers.get('Content-Length') or 0)
                # The real size, before copying: a source bigger than its estimate must not eat into the reserve.
                if not expected:
                    raise IOError('no Content-Length')
                if expected > need and not room(expected) and not make_room(expected):
                    raise IOError(f'{expected} bytes would go below the free-SSD floor or past the source cap')
                shutil.copyfileobj(r, f, 1 << 20)
            if not expected or os.path.getsize(tmp) != expected:
                raise IOError(f'incomplete download ({os.path.getsize(tmp)} of {expected} bytes)')
            ds = gdal.Open(tmp)  # keep a reference: a temporary dataset is freed before its band is used
            if ds is None or ds.RasterCount < 1:
                raise IOError('not a readable GeoTIFF')
            ds = None
            os.replace(tmp, path)
            source_size['bytes'] = source_bytes() + os.path.getsize(path)
            stats['downloaded'] += 1
            return True
        except Exception as e:  # noqa: BLE001 - one failed download must not stop the queue
            log(f'download failed {item["url"]}: {e}')
            try:
                os.remove(path + '.part')
            except OSError:
                pass
            return False


def downloader():
    """Copies lidar sources to this node's SSD one at a time, so later renders read locally instead of from USGS."""
    while True:
        item = downloads.get()
        try:
            download(item)
        finally:
            queued_downloads.discard(item['url'])


def set_want(boxes, save=True):
    """Takes a new want-list (the whole list each time) and keeps it on the SSD."""
    boxes = nightly.clean_boxes(boxes)
    # The same list again (it is sent after every save, and at every app start) keeps its sources: working them out
    # again would hold up the night shift for nothing.
    if boxes and boxes == want['boxes']:
        return
    want.update(boxes=boxes, tiles=nightly.wanted_tiles(boxes, POD, PODS), parents=nightly.wanted_parents(boxes, POD, PODS), sources=None)
    stats.update(wantBoxes=len(boxes), wantTiles=len(want['tiles']), wantSources=0, wantDone=0)
    log(f'want-list: {len(boxes)} boxes, {len(want["tiles"])} areas for pod {POD} of {PODS}')
    if save:
        atomic_write(f'{DATA}/want.json', json.dumps({'boxes': boxes}).encode())
    want_changed.set()


def planner():
    """Works out which source files the want-list needs (from the USGS index, cached on the SSD), so eviction spares them."""
    while True:
        want_changed.wait()
        want_changed.clear()
        tiles, names, started = list(want['tiles']), set(), time.time()
        log(f'want-list: working out the sources of {len(tiles)} areas')
        try:
            for x, y in tiles:
                for item in products(nightly.SHARD_Z, x, y):
                    names.add(os.path.basename(local_path(item['url'])))
                if want_changed.is_set():
                    break
            else:
                want['sources'] = names
                stats['wantSources'] = len(names)
                log(f'want-list: {len(names)} sources for {len(tiles)} areas worked out in {time.time() - started:.0f} s')
        except Exception as e:  # noqa: BLE001 - the index could not be read: try again shortly, evicting nothing meanwhile
            log(f'want-list: sources not worked out ({e!r}); trying again in 5 minutes')
            time.sleep(300)
            want_changed.set()


NIGHT_WORKERS = int(os.environ.get('NIGHT_WORKERS', '3'))  # tiles cut at once overnight (a core left for requests)


def cut_all(tiles, over):
    """Cuts the tiles not yet cached, NIGHT_WORKERS at a time. True when all are done; False when `over()` stopped it."""
    todo = [t for t in tiles if not cached(f'{DATA}/tiles/{t[0]}/{t[1]}/{t[2]}')]

    def cut(t):
        if over():
            return False
        try:  # one bad tile must not cancel the rest of its area
            tile(*t)
        except Exception as e:  # noqa: BLE001
            stats['errors'] += 1
            log(f'night tile {t[0]}/{t[1]}/{t[2]}: {e!r}')
            return False
        stats['nightTiles'] += 1
        return True
    with ThreadPoolExecutor(NIGHT_WORKERS) as pool:
        return all(list(pool.map(cut, todo)))


def night_shift():
    """01:00-05:00 in Los Angeles: downloads the want-list's missing sources (one at a time, a pause between: polite to
    USGS), then cuts tiles NIGHT_WORKERS at a time (a core stays free for requests): first the want-list's zoom 10-12
    tiles, then every zoom 13-17 tile of each area (the 3D view's close-ups are zoom 16-17). A tile that fails is tried
    again on the next pass, two minutes on."""
    done, waiting, tonight, parents_cut = set(), False, (0, 0), None  # parents_cut: the parents list fully cut tonight
    while True:
        time.sleep(120)
        if not nightly.in_window():
            if stats['night'] != 'idle' or waiting:
                log(f'night shift over: {len(done)} of {len(want["tiles"])} areas done'
                    + ('; it never started: the want-list sources were not worked out in time' if stats['night'] == 'idle' else ''))
            done.clear()
            parents_cut = None
            waiting = False
            stats['night'] = 'idle'
            continue
        if want['sources'] is None:
            if not waiting:
                log(f'night shift waiting: the sources of {len(want["tiles"])} areas are still being worked out')
            waiting = True
            continue
        waiting, was = False, stats['night']
        if was == 'idle':
            tonight = (stats['nightTiles'], stats['nightDownloads'])
            log(f'night shift started: {len(want["tiles"])} areas, {len(want["sources"])} sources')
        stats['night'] = 'running'
        before = (stats['nightTiles'], stats['nightDownloads'])
        # A new want-list (the planner clears want_changed at once, so it is told apart by identity) stops this pass.
        tiles = want['tiles']
        over = lambda: not nightly.in_window() or want['tiles'] is not tiles  # noqa: E731 - checked before every tile
        # The want-list's coarse tiles (zoom 10-12) first: few, and seen first when the map opens. They shard by
        # themselves rather than by area.
        if parents_cut is not want['parents']:
            parents = want['parents']
            if cut_all(list(parents), over):
                parents_cut = parents
        for x, y in list(tiles):
            if over():
                break
            if (x, y) in done:
                continue
            try:
                for item in products(nightly.SHARD_Z, x, y):
                    if over():
                        break
                    if not os.path.exists(local_path(item['url'])) and download(item):
                        stats['nightDownloads'] += 1
                        time.sleep(5)
                if cut_all(nightly.area_tiles(x, y), over):
                    done.add((x, y))
                    stats['wantDone'] = len(done)
            except Exception as e:  # noqa: BLE001 - one bad area must not end the night
                stats['errors'] += 1
                log(f'night {x}/{y}: {e}')
        else:
            if parents_cut is not want['parents'] or any(t not in done for t in tiles):
                continue  # something failed: tried again on the next pass
            if was != 'done' or (stats['nightTiles'], stats['nightDownloads']) != before:
                log(f'night shift finished: {len(done)} of {len(want["tiles"])} areas done; tonight '
                    f'{stats["nightTiles"] - tonight[0]} tiles cut, {stats["nightDownloads"] - tonight[1]} sources downloaded')
            stats['night'] = 'done'


def prefetcher():
    while True:
        z, x, y = prefetches.get()
        try:
            tile(z, x, y)
            stats['prefetched'] += 1
        except Exception as e:  # noqa: BLE001
            stats['errors'] += 1
            log(f'prefetch failed {z}/{x}/{y}: {e}')


def trim_sources():
    """Keeps this pod's source cache within MAX_SOURCE: least recently used sources go first, never the want-list's."""
    if source_bytes() <= MAX_SOURCE or (want['boxes'] and want['sources'] is None):
        return
    src = f'{DATA}/src'
    with download_lock:
        files = []
        for e in os.scandir(src):
            if e.name.endswith('.tif'):
                st = e.stat()
                files.append((st.st_mtime, e.name, st.st_size))
        source_size['bytes'] = sum(f[2] for f in files)
        names = nightly.trim_order(files, want['sources'] or set(), source_size['bytes'], MAX_SOURCE)
        for name in names:
            drop_source(name)
    if names:
        log(f'source cache trimmed to its cap: {len(names)} sources deleted, {source_bytes() / 2**30:.1f} GB kept')


def janitor():
    """Keeps the SSD from filling: the source cache within its cap, and when free space runs low, deletes the least
    recently written cached tiles."""
    while True:
        try:
            trim_sources()
        except OSError as e:
            log(f'trim_sources: {e}')
        time.sleep(600)
        try:
            if shutil.disk_usage(DATA).free >= LOW_DISK + 5 * 2**30:
                continue
            files = []
            for d in ('tiles', 'aws'):
                for root, _, names in os.walk(f'{DATA}/{d}'):
                    files += [(os.path.getmtime(f'{root}/{n}'), f'{root}/{n}') for n in names]
            for _, f in sorted(files):
                os.remove(f)
                if shutil.disk_usage(DATA).free >= LOW_DISK + 10 * 2**30:
                    break
        except OSError as e:
            log(f'janitor: {e}')


def valid(z, x, y):
    return MIN_Z <= z <= MAX_Z and 0 <= x < 2**z and 0 <= y < 2**z


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def send(self, code, body, ctype='application/json', headers=None):
        self.send_response(code)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(body)))
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        parts = self.path.split('?')[0].strip('/').split('/')
        if parts == ['healthz']:
            return self.send(200, b'ok', 'text/plain')
        if parts == ['stats']:
            disk = shutil.disk_usage(DATA)
            sources = sum(n.endswith('.tif') for n in os.listdir(f'{DATA}/src')) if os.path.isdir(f'{DATA}/src') else 0
            body = {**stats, 'sources': sources, 'downloading': len(queued_downloads), 'prefetchQueue': prefetches.qsize(),
                    'freeGB': round(disk.free / 2**30, 1), 'node': os.environ.get('NODE_NAME', '')}
            return self.send(200, json.dumps(body).encode())
        if len(parts) == 4 and parts[0] == 'terrain' and parts[3].endswith('.png'):
            try:
                z, x, y = int(parts[1]), int(parts[2]), int(parts[3][:-4])
            except ValueError:
                return self.send(400, b'{"error":"bad tile"}')
            if not valid(z, x, y):
                return self.send(400, b'{"error":"bad tile"}')
            if self.path.endswith('?cached=1'):  # a parent asking whether its child is cut: never cuts
                hit = cached(f'{DATA}/tiles/{z}/{x}/{y}')
                if not hit:
                    return self.send(404, b'{"error":"not cut"}')
                data, kind = hit
                return self.send(200, data, 'image/png', {'X-Lidar': 'full' if kind == 'mt' else kind})
            try:
                data, kind, failed = tile(z, x, y)
            except Exception as e:  # noqa: BLE001
                stats['errors'] += 1
                log(f'render failed {z}/{x}/{y}: {e}')
                return self.send(502, b'{"error":"render failed"}')
            return self.send(200, data, 'image/png', {'X-Lidar': 'retry' if failed else 'full' if kind == 'mt' else kind, 'Cache-Control': 'no-store' if failed else 'public, max-age=2592000'})
        self.send(404, b'{"error":"not found"}')

    def json_body(self, limit):
        # A negative length would read until the connection closes, holding this thread for good.
        n = int(self.headers.get('Content-Length', '0'))
        if not 0 <= n <= limit:
            raise ValueError
        return json.loads(self.rfile.read(n))

    def do_POST(self):
        if self.path == '/want':  # the whole want-list: bounding boxes only (night.py)
            try:
                set_want(self.json_body(400000)['boxes'])
            except (ValueError, KeyError, TypeError, RecursionError):
                return self.send(400, b'{"error":"bad request"}')
            return self.send(202, json.dumps({'boxes': len(want['boxes']), 'tiles': len(want['tiles'])}).encode())
        if self.path != '/prefetch':
            return self.send(404, b'{"error":"not found"}')
        try:
            tiles = self.json_body(200000)['tiles'][:2000]
            queued = 0
            for t in tiles:
                z, x, y = (int(v) for v in t)
                if valid(z, x, y):
                    prefetches.put_nowait((z, x, y))
                    queued += 1
        except queue.Full:
            pass
        except (ValueError, KeyError, TypeError, RecursionError, OverflowError):
            return self.send(400, b'{"error":"bad request"}')
        self.send(202, json.dumps({'queued': queued}).encode())

    def log_message(self, *args):
        pass


if __name__ == '__main__':
    for d in ('index', 'src', 'tiles', 'aws'):
        os.makedirs(f'{DATA}/{d}', exist_ok=True)
    for name in os.listdir(f'{DATA}/src'):  # leftovers from a download interrupted by a restart
        if name.endswith('.part'):
            os.remove(f'{DATA}/src/{name}')
    for work in (downloader, prefetcher, janitor):
        forever(work)
    try:
        with open(f'{DATA}/want.json') as f:
            set_want(json.load(f)['boxes'], save=False)
    except (OSError, ValueError, KeyError, TypeError):
        log('want-list: none saved yet; waiting for Route Crafter to send one')
    forever(planner)
    forever(night_shift)
    ThreadingHTTPServer.daemon_threads = True
    log(f'lidar tiler on :{PORT}, data in {DATA}, pod {POD} of {PODS}')
    ThreadingHTTPServer(('0.0.0.0', PORT), Handler).serve_forever()
