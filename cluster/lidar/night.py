"""Pure helpers for the lidar tiler's overnight warm-up (no GDAL, so they are unit-tested: tests/lidar-night.test.mjs).

Route Crafter pushes a want-list of bounding boxes (saved routes plus a buffer, and a few named regions: boxes only,
no route data). Each pod keeps the part of it that shards to it, downloads those areas' lidar sources at night and
cuts their tiles, so a first visit is as fast as a repeat one.
"""
import math
from datetime import datetime, timedelta, timezone

try:
    from zoneinfo import ZoneInfo
    LA = ZoneInfo('America/Los_Angeles')
except Exception:  # noqa: BLE001 - an image without tzdata: Pacific Standard Time all year (an hour off in summer)
    LA = timezone(timedelta(hours=-8))

SHARD_Z = 13


def in_window(now=None, start=1, end=5):
    """Whether it is night in Los Angeles (01:00 up to 05:00 local, daylight saving included)."""
    now = now or datetime.now(timezone.utc)
    return start <= now.astimezone(LA).hour < end


def shard(z, x, y):
    """Route Crafter's pod choice for a tile (lib/terrain.mjs `shard`): by its zoom-13 parent."""
    d = max(0, z - SHARD_Z)
    kx, ky = x >> d, y >> d
    return (((kx * 73856093) & 0xffffffff) ^ ((ky * 19349663) & 0xffffffff)) & 0xffffffff


def clean_boxes(raw, limit=2000):
    """[west, south, east, north] boxes that are plausible areas (at most 3 degrees a side); anything else is dropped."""
    out = []
    for box in raw if isinstance(raw, list) else []:
        if not (isinstance(box, (list, tuple)) and len(box) == 4):
            continue
        if not all(isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) for v in box):
            continue
        w, s, e, n = (float(v) for v in box)
        if -180 <= w < e <= 180 and -85 <= s < n <= 85 and e - w <= 3 and n - s <= 3:
            out.append([w, s, e, n])
        if len(out) >= limit:
            break
    return out


def tile_xy(lat, lng, z):
    n = 2 ** z
    x = int((lng + 180) / 360 * n)
    y = int((1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * n)
    return min(n - 1, max(0, x)), min(n - 1, max(0, y))


def wanted_tiles(boxes, pod, pods, limit=6000):
    """The zoom-13 tiles of the want-list that belong to this pod, in list order (routes first), each once."""
    out, seen = [], set()
    for w, s, e, n in boxes:
        x0, y0 = tile_xy(n, w, SHARD_Z)
        x1, y1 = tile_xy(s, e, SHARD_Z)
        for x in range(x0, x1 + 1):
            for y in range(y0, y1 + 1):
                if (x, y) in seen or shard(SHARD_Z, x, y) % pods != pod:
                    continue
                seen.add((x, y))
                out.append((x, y))
                if len(out) >= limit:
                    return out
    return out


def area_tiles(x, y, deepest=17):
    """Every tile inside one zoom-13 area, zoom 13 down to `deepest`, coarse first (zoom 13: 1 tile, 14: 4, ... 17: 256).
    The 3D view goes to zoom 17, and its close-ups are nearly all zoom 16-17 tiles: cutting only 13-15 left every
    close-up to be cut while someone waited."""
    return [(SHARD_Z + d, (x << d) + dx, (y << d) + dy)
            for d in range(deepest - SHARD_Z + 1) for dy in range(2 ** d) for dx in range(2 ** d)]


def wanted_parents(boxes, pod, pods, shallowest=10, limit=6000):
    """The want-list's tiles above zoom 13 (zoom `shallowest` to 12) that belong to this pod. A tile above zoom 13 is
    sharded by itself, not by an area, so it is listed apart from the areas."""
    out, seen = [], set()
    for w, s, e, n in boxes:
        for z in range(shallowest, SHARD_Z):
            x0, y0 = tile_xy(n, w, z)
            x1, y1 = tile_xy(s, e, z)
            for x in range(x0, x1 + 1):
                for y in range(y0, y1 + 1):
                    if (z, x, y) in seen or shard(z, x, y) % pods != pod:
                        continue
                    seen.add((z, x, y))
                    out.append((z, x, y))
                    if len(out) >= limit:
                        return out
    return out


def eviction_order(files, wanted):
    """Source files that may make room, least recently used first. `files`: (last used, name). A source on the
    want-list (a saved route's area, a named region) is never offered."""
    return sorted((used, name) for used, name in files if name not in wanted)


def has_room(free, source_bytes, need, min_free, max_source):
    """Whether a source of `need` bytes may be downloaded: the node keeps `min_free` bytes free (other services share
    its SSD, and Kubernetes evicts pods from a node that runs low), and this pod's sources stay within `max_source`."""
    return free - need >= min_free and source_bytes + need <= max_source


def trim_order(files, wanted, total, cap):
    """Sources to delete so the cache fits its cap: `files` are (last used, name, bytes); least recently used first.
    A source on the want-list is never deleted (a want-list larger than the cap simply stays)."""
    out = []
    for used, name, size in sorted(files):
        if total <= cap:
            break
        if name in wanted:
            continue
        out.append(name)
        total -= size
    return out
