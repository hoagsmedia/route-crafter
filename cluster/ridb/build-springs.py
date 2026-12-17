#!/usr/bin/env python3
"""Publish a local GeoJSON mirror of USGS NHD springs using the Python standard library."""
from http.client import HTTPException
import fcntl
import json
import math
import os
from pathlib import Path
import sys
from collections import defaultdict
import time
from urllib.parse import urlencode
from urllib.request import Request, urlopen

QUERY = "https://hydro.nationalmap.gov/arcgis/rest/services/nhd/MapServer/0/query"
# Enclosing whole degrees, in west, south, east, north order.
DEFAULT_BOXES = [
    (-125, 32, -114, 43),  # California
    (-121, 35, -114, 43),  # Nevada
    (-115, 31, -109, 38),  # Arizona
    (-115, 36, -109, 43),  # Utah
    (-125, 41, -116, 47),  # Oregon
    (-125, 45, -116, 50),  # Washington
    (-110, 36, -102, 42),  # Colorado
    (-118, 41, -111, 50),  # Idaho
    (-117, 44, -104, 50),  # Montana
    (-112, 40, -104, 46),  # Wyoming
    (-110, 31, -103, 38),  # New Mexico
]


def tiles(boxes):
    seen = set()
    for w, s, e, n in boxes:
        if not (-180 <= w < e <= 180 and -90 <= s < n <= 90):
            raise ValueError(f"Invalid spring box: {(w, s, e, n)}")
        for x in range(math.floor(w), math.ceil(e)):
            for y in range(math.floor(s), math.ceil(n)):
                tile = (max(w, x), max(s, y), min(e, x + 1), min(n, y + 1))
                if tile not in seen:
                    yield tile
                    seen.add(tile)


def fetch_page(params):
    request = Request(QUERY + "?" + urlencode(params), headers={"User-Agent": "Route Crafter (monthly NHD springs mirror)"})
    for attempt in range(4):
        time.sleep(2 ** (attempt - 1) if attempt else 0.2)
        try:
            with urlopen(request, timeout=45) as response:
                page = json.load(response)
            if not isinstance(page, dict):
                raise ValueError("Invalid NHD response")
            if not isinstance(page.get("features"), list):
                raise ValueError(page.get("error", "Missing NHD features"))
            return page
        except (OSError, HTTPException, ValueError) as error:
            if attempt == 3:
                raise
            print(f"Retrying tile {params['geometry']} offset {params['resultOffset']}: {error}", file=sys.stderr)


def read_tile(tile, fetch=fetch_page):
    offset, limit, previous = 0, 1000, None
    while True:
        page = fetch(dict(where="FTYPE=458", geometry=",".join(map(str, tile)), geometryType="esriGeometryEnvelope",
                          inSR=4326, outSR=4326, outFields="GNIS_NAME,FTYPE,FCODE", returnGeometry="true",
                          f="geojson", orderByFields="OBJECTID", resultOffset=offset, resultRecordCount=limit))
        features = page["features"]
        if features and features == previous:
            raise ValueError(f"Repeated NHD page at offset {offset}")
        for feature in features:
            if not isinstance(feature, dict):
                continue
            geometry = feature.get("geometry") or {}
            if geometry.get("type") != "Point":
                continue
            lon, lat = geometry["coordinates"][:2]
            if not (-180 <= lon <= 180 and -90 <= lat <= 90):
                continue
            props = {"id": f"usgs-{lon:.5f},{lat:.5f}", "kind": "spring"}
            name = (feature.get("properties") or {}).get("GNIS_NAME")
            if isinstance(name, str) and name.strip():
                props["name"] = name.strip()
            yield {"type": "Feature", "geometry": {"type": "Point", "coordinates": [lon, lat]}, "properties": props}
        more = page.get("exceededTransferLimit", (page.get("properties") or {}).get("exceededTransferLimit"))
        if more is False or (more is None and len(features) < limit):
            return
        if not features:
            raise ValueError(f"Empty NHD page with more results at offset {offset}")
        previous = features
        offset += len(features)


def refresh(root, boxes, fetch=fetch_page):
    target = root / "springs.geojson"
    stage = target.with_suffix(".geojson.tmp")
    stage.unlink(missing_ok=True)
    previous = json.loads(target.read_text())["features"] if target.exists() else []
    cells = defaultdict(list)
    for feature in previous:
        x, y = feature["geometry"]["coordinates"]
        cells[math.floor(x), math.floor(y)].append(feature)

    records = {}
    failures = consecutive = 0
    for tile in tiles(boxes):
        w, s, e, n = tile
        old = [f for col in range(math.floor(w), math.floor(e) + 1)
               for row in range(math.floor(s), math.floor(n) + 1) for f in cells.get((col, row), ())
               if w <= f["geometry"]["coordinates"][0] <= e and s <= f["geometry"]["coordinates"][1] <= n]
        try:
            # Only accept a tile after its last page.
            batch = list(read_tile(tile, fetch))
            if not batch and old:
                raise ValueError("empty response for a previously populated tile")
            consecutive = 0
        except (OSError, HTTPException, ValueError, KeyError, TypeError, IndexError) as error:
            print(f"Warning: failed tile {tile}: {error}", file=sys.stderr)
            failures += 1
            consecutive += 1
            if consecutive == 10:
                if not previous:
                    raise ValueError("10 consecutive failed tiles; no previous mirror") from error
                print("Warning: 10 consecutive failed tiles; stopping with previous file intact", file=sys.stderr)
                return failures
            batch = old
        for feature in batch:
            props = feature["properties"]
            if props["id"] not in records or props.get("name"):
                records[props["id"]] = feature
    if not records or len(records) * 10 < len(previous) * 9:
        raise ValueError(f"Only {len(records)} springs (previously {len(previous)}); previous file retained")
    try:
        with stage.open("w") as output:
            json.dump({"type": "FeatureCollection", "features": list(records.values())}, output, separators=(",", ":"))
            output.flush()
            os.fchmod(output.fileno(), 0o644)
            os.fsync(output.fileno())
        os.replace(stage, target)
    finally:
        stage.unlink(missing_ok=True)
    print(f"Published {len(records)} springs; {failures} failed tiles")
    return failures


if __name__ == "__main__":
    root = Path(sys.argv[1] if len(sys.argv) > 1 else "/ridb")
    boxes = json.loads(os.environ["SPRING_BOXES"]) if "SPRING_BOXES" in os.environ else DEFAULT_BOXES
    with (root / ".springs.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        refresh(root, boxes)
