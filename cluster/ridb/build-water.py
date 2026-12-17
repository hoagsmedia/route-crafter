#!/usr/bin/env python3
"""Build water.geojson from the RIDB full export in ./raw (Recreation.gov): each campground whose campsites list drinking
water, one point at the campground, with whether it is seasonal or a hand pump. Run by refresh-export.py after
build-trails.py. Campsite attributes are ~300 MB of JSON: read as text and matched, so memory stays modest."""
import json, pathlib, re, sys
from collections import defaultdict
raw = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else pathlib.Path(__file__).parent / "raw"
load = lambda n: json.load(open(raw / f"{n}_API_v1.json"))["RECDATA"]
# Attribute name (upper case) -> what it says about water at that campsite.
WATER = {"DRINKING WATER": "drinking", "ACCESSIBLE DRINKING WATER": "drinking", "WATER SPIGOT": "drinking", "WATER HOOKUPS": "hookup",
         "WATER HOOKUP": "hookup", "WATER (SEASONAL)": "seasonal", "DRINKING WATER (PEAK SEASON)": "seasonal", "DRINKING WATER (HAND PUMP)": "pump"}
RECORD = re.compile(r'"AttributeName"\s*:\s*"([^"]*)"\s*,\s*"AttributeValue"\s*:\s*"([^"]*)"\s*,\s*"EntityID"\s*:\s*"([^"]*)"\s*,\s*"EntityType"\s*:\s*"Campsite"')
site_has = defaultdict(set)
text = (raw / "CampsiteAttributes_API_v1.json").read_text()
for match in RECORD.finditer(text):
    name, value, site = match.groups()
    kind = WATER.get(name.upper())
    if not kind or (kind == "hookup" and value.strip().lower() != "yes"): continue
    site_has[site].add("drinking" if kind == "hookup" else kind)
del text
facility_has = defaultdict(set)
for s in load("Campsites"):
    site = str(s["CampsiteID"])
    if site in site_has: facility_has[str(s["FacilityID"])] |= site_has[site]
feats = []
for f in load("Facilities"):
    has = facility_has.get(str(f["FacilityID"]))
    lon, lat = f.get("FacilityLongitude"), f.get("FacilityLatitude")
    if not has or not lon or not lat: continue
    feats.append({"type": "Feature", "geometry": {"type": "Point", "coordinates": [lon, lat]},
                  "properties": {"id": f"ridb-{f['FacilityID']}", "name": f["FacilityName"].strip().title(), "kind": "campground",
                                 "seasonal": "seasonal" in has, "pump": "pump" in has,
                                 "url": f"https://www.recreation.gov/camping/campgrounds/{f['FacilityID']}"}})
out = raw.parent / "water.geojson"
out.write_text(json.dumps({"type": "FeatureCollection", "features": feats}, separators=(",", ":")))
print(f"water.geojson: {len(feats)} campgrounds with water")
