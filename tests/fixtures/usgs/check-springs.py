import importlib.util
import json
from pathlib import Path
import sys
import tempfile
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("springs", sys.argv[1])
job = importlib.util.module_from_spec(spec)
spec.loader.exec_module(job)
pages = json.loads(Path(__file__).with_name("nhd-pages.json").read_text())
west = (-120, 37, -119, 38)
east = (-119, 37, -118, 38)
calls = []


def fetch(query):
    calls.append(query)
    if query["geometry"] == "-119,37,-118,38":
        raise OSError("fixture tile unavailable")
    return {0: pages[0], 2: pages[1]}[query["resultOffset"]]


assert list(job.tiles([(-120.2, 37.2, -119.7, 38)])) == [
    (-120.2, 37.2, -120, 38), (-120, 37.2, -119.7, 38)]
tiles = list(job.tiles(job.DEFAULT_BOXES))
assert len(tiles) == len(set(tiles)) and all(0 < e-w <= 1 and 0 < n-s <= 1 for w,s,e,n in tiles)
with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    target = root / "springs.geojson"
    old = {"type": "Feature", "geometry": {"type": "Point", "coordinates": [-118.5, 37.2]}, "properties": {"id":"previous"}}
    target.write_text(json.dumps({"type":"FeatureCollection", "features":[old]}))
    stage = target.with_suffix(".geojson.tmp")
    stage.write_text("interrupted previous generation")

    def checked_fetch(query):
        assert not stage.exists()
        return fetch(query)

    with patch.object(job.os, "fsync", wraps=job.os.fsync) as sync:
        def publish(src, dst, replace=job.os.replace):
            sync.assert_called_once()
            replace(src, dst)
        with patch.object(job.os, "replace", side_effect=publish):
            assert job.refresh(root, [east, west], checked_fetch) == 1
    assert not stage.exists()
    assert [q["resultOffset"] for q in calls] == [0, 0, 2]
    assert calls[-1] == dict(where="FTYPE=458", geometry="-120,37,-119,38", geometryType="esriGeometryEnvelope",
                             inSR=4326, outSR=4326, outFields="GNIS_NAME,FTYPE,FCODE", returnGeometry="true",
                             f="geojson", orderByFields="OBJECTID", resultOffset=2, resultRecordCount=1000)
    features = json.loads(target.read_text())["features"]
    assert len(features) == 3 and old in features
    assert features[1]["properties"] == dict(id="usgs--119.87654,37.12346", kind="spring", name="Pine Spring")
    assert "name" not in features[2]["properties"]
    def empty_east(query):
        return {"features": []} if query["geometry"] == "-119,37,-118,38" else fetch(query)

    assert job.refresh(root, [east, west], empty_east) == 1
    assert json.loads(target.read_text())["features"] == features

    # Nine of ten may publish, eight must leave the exact old file in place.
    ten = [dict(old, geometry={"type":"Point", "coordinates":[-118.9 + i/100, 37.2]},
                properties={"id":str(i)}) for i in range(10)]
    target.write_text(json.dumps({"features":ten}))
    before = target.read_bytes()
    try:
        job.refresh(root, [east], lambda _: {"features":ten[:8]})
    except ValueError:
        pass
    else:
        raise AssertionError("Published below 90%")
    assert target.read_bytes() == before
    job.refresh(root, [east], lambda _: {"features":ten[:9]})
    assert len(json.loads(target.read_text())["features"]) == 9

    before = target.read_bytes()
    def failed(*_):
        raise OSError("offline")
    with patch.object(job, "read_tile", side_effect=failed) as read:
        assert job.refresh(root, [(-120, 30, -100, 31)]) == 10
        assert read.call_count == 10 and target.read_bytes() == before

    # Check the actual transport contract and retry path offline.
    import io
    answer = io.BytesIO(json.dumps(pages[0]).encode())
    with patch.object(job, "urlopen", side_effect=[OSError("retry"), answer]) as get, patch.object(job.time, "sleep") as wait:
        assert job.fetch_page(calls[-1]) == pages[0]
        req = get.call_args.args[0]
        assert req.full_url.startswith(job.QUERY + "?where=FTYPE%3D458&")
        assert "Route Crafter" in req.get_header("User-agent")
        assert wait.call_count == 2
