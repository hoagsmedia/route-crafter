#!/usr/bin/env python3
"""Build trails.geojson from the RIDB full export in ./raw (Recreation.gov). Run by scripts/refresh-ridb.sh."""
import html, json, re, pathlib, sys
from collections import defaultdict
raw = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else pathlib.Path(__file__).parent / "raw"
load = lambda n: json.load(open(raw / f"{n}_API_v1.json"))["RECDATA"]
# Non-motorized trail activities
TRAIL = {14: "HIKING", 100066: "HIKING TRAIL", 100076: "TRAILS, DIFFICULT HIKING", 100036: "BACKPACKING",
         100075: "TRAILS, HORSE", 100046: "SNOWSHOEING", 100020: "CROSS COUNTRY SKIING", 100027: "GUIDED INTERPRETIVE WALKS"}
NAME = re.compile(r"\btrail(head)?s?\b", re.I)
def entity_key(kind, ident):
    kind = re.sub(r"[^a-z]", "", kind.lower())
    return ("permitentrance" if kind == "entrance" else kind, str(ident))


acts = defaultdict(list)
for a in load("EntityActivities"):
    if a["ActivityID"] in TRAIL:
        acts[entity_key(a["EntityType"], a["EntityID"])].append(TRAIL[a["ActivityID"]])
links = defaultdict(list)
for l in load("Links"):
    links[entity_key(l["EntityType"], l["EntityID"])].append({"type": l["LinkType"], "title": l["Title"], "url": l["URL"], "description": l.get("Description")})
media = defaultdict(list)
for m in load("Media"):
    media[entity_key(m["EntityType"], m["EntityID"])].append({
        "type": m.get("MediaType"), "title": m.get("Title"), "url": m.get("URL"),
        "credit": m.get("Credits"), "description": m.get("Description")})
entrances = defaultdict(list)
for e in load("PermitEntrances"):
    entrances[e["FacilityID"]].append(e)
strip = lambda s: re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", " ", s or ""))).strip()
feats = []
# Keep additional public entity fields inspectable as text, including fields introduced in later exports.
represented = {
    "facility": "FacilityID FacilityName FacilityLongitude FacilityLatitude FacilityTypeDescription ParentRecAreaID FacilityDescription FacilityDirections FacilityPhone Reservable LastUpdatedDate",
    "recarea": "RecAreaID RecAreaName RecAreaLongitude RecAreaLatitude RecAreaDescription RecAreaDirections RecAreaPhone LastUpdatedDate",
    "permit-entrance": "PermitEntranceID PermitEntranceName Longitude Latitude PermitEntranceType FacilityID PermitEntranceDescription District Town PermitEntranceCode LastUpdatedDate"
}
def add(lon, lat, props, row):
    used = represented[props["kind"]].split()
    props["details"] = {k: strip(str(v)) for k, v in row.items() if k not in used and v not in (None, "", [])}
    entity = {"recarea": "rec area", "facility": "facility", "permit-entrance": "permit entrance"}[props["kind"]]
    key = entity_key(entity, props["id"])
    props.update(links=links.get(key, []), media=media.get(key, []))
    geom = {"type": "Point", "coordinates": [lon, lat]} if lon and lat else None  # RIDB has no location for some records
    feats.append({"type": "Feature", "geometry": geom, "properties": props})
for r in load("RecAreas"):
    a = acts.get(entity_key("Rec Area", r["RecAreaID"]))
    if a or NAME.search(r["RecAreaName"]):
        add(r["RecAreaLongitude"], r["RecAreaLatitude"], {"kind": "recarea", "id": r["RecAreaID"], "name": r["RecAreaName"],
            "activities": sorted(set(a or [])), "description": strip(r["RecAreaDescription"]), "directions": strip(r["RecAreaDirections"]),
            "phone": r["RecAreaPhone"], "updated": r["LastUpdatedDate"]}, r)
for f in load("Facilities"):
    a = acts.get(entity_key("Facility", f["FacilityID"]))
    ents = entrances.get(f["FacilityID"], [])
    if a or NAME.search(f["FacilityName"]) or ents:
        add(f["FacilityLongitude"], f["FacilityLatitude"], {"kind": "facility", "id": f["FacilityID"], "name": f["FacilityName"],
            "phone": f.get("FacilityPhone", ""), "type": f["FacilityTypeDescription"], "recarea": f["ParentRecAreaID"], "activities": sorted(set(a or [])),
            "description": strip(f["FacilityDescription"]), "directions": strip(f["FacilityDirections"]), "reservable": f["Reservable"],
            "url": f"https://www.recreation.gov/camping/campgrounds/{f['FacilityID']}" if f["FacilityTypeDescription"] == "Campground" else "",
            "updated": f["LastUpdatedDate"]}, f)
    for e in ents:
        add(e["Longitude"], e["Latitude"], {"kind": "permit-entrance", "id": e["PermitEntranceID"], "name": e["PermitEntranceName"],
            "type": e["PermitEntranceType"], "facility": f["FacilityID"], "permit": f["FacilityName"],
            "description": strip(e["PermitEntranceDescription"]), "district": e["District"], "town": e.get("Town"), "code": e.get("PermitEntranceCode"), "updated": e.get("LastUpdatedDate")}, e)
out = raw.parent / "trails.geojson"
# Written beside the live file and swapped in whole, so the app never reads a half-written export.
assert feats, "RIDB export produced no places; keeping the previous file"
tmp = out.with_suffix(".geojson.tmp")
with open(tmp, "w") as fh:
    json.dump({"type": "FeatureCollection", "source": "Recreation.gov RIDB full export", "features": feats}, fh)
json.load(open(tmp))
tmp.replace(out)
from collections import Counter
print(out, len(feats), "without location:", sum(1 for x in feats if not x["geometry"]), dict(Counter(x["properties"]["kind"] for x in feats)))
