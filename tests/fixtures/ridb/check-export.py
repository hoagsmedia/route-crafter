"""Exercise the production publisher against tiny local ZIPs without contacting RIDB."""
import importlib.util
import json
from pathlib import Path
import sys
import zipfile

fixtures = Path(__file__).with_name("raw")
root = Path(sys.argv[1])
spec = importlib.util.spec_from_file_location("export", sys.argv[2])
publisher = importlib.util.module_from_spec(spec)
spec.loader.exec_module(publisher)
source = root / "fixture.zip"
live = root / "mirror"
live.mkdir()
raw = live / "raw"
raw.mkdir()  # Old manual downloads already have a populated raw/ directory.
(raw / "old").write_text("previous generation")


def archive(omit=None, damage=False, bad_trails=False, short=None):
    # Keep the extra records outside the map layer so the four fixture features stay identifiable.
    fillers = {"PermitEntrances": (501, {"FacilityID": "unmapped"}),
               "Facilities": (10001, {"FacilityName": "Camp"}),
               "RecAreas": (1001, {"RecAreaName": "Lake"})}
    with zipfile.ZipFile(source, "w", compression=zipfile.ZIP_STORED) as z:
        for name in sorted(publisher.REQUIRED - {omit}):
            fixture = fixtures / name
            data = fixture.read_bytes() if fixture.is_file() else b'{"RECDATA":[]}'
            table = name.removesuffix("_API_v1.json")
            if table in fillers:
                count, fields = fillers[table]
                rows = json.loads(data)["RECDATA"]
                id_field = {"PermitEntrances": "PermitEntranceID", "Facilities": "FacilityID", "RecAreas": "RecAreaID"}[table]
                rows.extend({**fields, id_field: str(i + 100000)} for i in range(count - len(rows)))
                data = json.dumps({"RECDATA": rows[:-1] if table == short else rows}).encode()
            elif table == short:
                data = b'{"RECDATA":[]}'
            if table in ("Links", "Media"):
                rows = [{"EntityType": kind, "EntityID": "41", "LinkType": "Website", "MediaType": "Image",
                         "Title": kind, "URL": "https://example.org/" + kind} for kind in ["Facility", "RecArea", "Campsite"]]
                data = json.dumps({"RECDATA": rows}).encode()
            if bad_trails and table == "Links":
                data = b"broken"
            z.writestr(zipfile.ZipInfo(name), data)
        z.writestr(zipfile.ZipInfo("AdditionalDataset_API_v1.json"), b'{"RECDATA":["crc-marker"]}')
    if damage:
        source.write_bytes(source.read_bytes().replace(b"crc-marker", b"bad-marker"))


archive()
publisher.refresh(live, source.as_uri())
assert not (raw / "old").exists()
assert (raw / "AdditionalDataset_API_v1.json").is_file()
features = json.loads((live / "trails.geojson").read_text())["features"]
assert len(features) == 4
p = next(f["properties"] for f in features if f["properties"]["kind"] == "facility")
assert [r["title"] for r in p["links"]] == ["Facility"] == [r["title"] for r in p["media"]]
good = {p: p.read_bytes() for p in live.rglob("*") if p.is_file()}
for opts in (dict(omit="Media_API_v1.json"), dict(damage=True), dict(bad_trails=True),
             *(dict(short=name) for name in ("PermitEntrances", "PermitEntranceAttributes", "Facilities", "RecAreas"))):
    archive(**opts)
    try:
        publisher.refresh(live, source.as_uri())
    except Exception as error:
        if "short" in opts:
            assert isinstance(error, ValueError) and opts["short"] in str(error), error
    else:
        raise AssertionError("Damaged export was published")
    assert good == {p: p.read_bytes() for p in live.rglob("*") if p.is_file()}
archive()
publisher.refresh(live, source.as_uri())
assert good == {p: p.read_bytes() for p in live.rglob("*") if p.is_file()}

# A strong validator is sent only after the previous set of published files is complete.
import io
import urllib.error
import unittest.mock

class Download(io.BytesIO):
    headers = {"ETag": '"generation-1"'}

with unittest.mock.patch.object(publisher.urllib.request, "urlopen", return_value=Download(source.read_bytes())):
    publisher.refresh(live)
before = (live / "trails.geojson").stat().st_ino

def unchanged(request, timeout):
    assert request.get_header("If-none-match") == '"generation-1"'
    raise urllib.error.HTTPError(request.full_url, 304, "Not Modified", {}, None)

with unittest.mock.patch.object(publisher.urllib.request, "urlopen", side_effect=unchanged):
    publisher.refresh(live)
assert (live / "trails.geojson").stat().st_ino == before
