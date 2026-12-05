"""Publish a complete RIDB export on the app server. Manual and scheduled runs share the lock."""
import ctypes
import fcntl
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import urllib.error
import urllib.request
import zipfile

ARCHIVE = "RIDBFullExport_V1_JSON.zip"
URL = "https://ridb.recreation.gov/downloads/" + ARCHIVE
REQUIRED = {name + "_API_v1.json" for name in (
    "RecAreas Facilities PermitEntrances PermitEntranceAttributes PermitEntranceZones "
    "Campsites CampsiteAttributes Tours TourAttributes Activities EntityActivities "
    "Links Media Organizations FacilityAddresses RecAreaAddresses PermittedEquipment"
).split()}
MIN_ROWS = {"PermitEntrances": 501, "PermitEntranceAttributes": 1, "Facilities": 10001, "RecAreas": 1001}


def unpack(archive, raw):
    with zipfile.ZipFile(archive) as z:
        names = z.namelist()
        if len(set(names)) != len(names) or not REQUIRED.issubset(names):
            raise ValueError(f"Duplicate or missing RIDB files: {sorted(REQUIRED.difference(names))}")
        for member in z.infolist():
            if member.filename in REQUIRED and not member.file_size:
                raise ValueError("Empty RIDB dataset: " + member.filename)
            path = Path(member.filename)
            if path.is_absolute() or ".." in path.parts:
                raise ValueError("Invalid export path")
            # Reading each member through EOF verifies its CRC before anything goes live.
            z.extract(member, raw)
    for table, minimum in MIN_ROWS.items():
        with (raw / f"{table}_API_v1.json").open() as data:
            rows = json.load(data)["RECDATA"]
        if not isinstance(rows, list) or len(rows) < minimum:
            raise ValueError(f"{table} requires at least {minimum} RIDB records")
        del rows


def publish_raw(new, live):
    if not live.exists():
        new.rename(live)
        return
    # POSIX rename cannot replace a populated directory. Exchange on the same Linux
    # filesystem also handles the original manual installation with a real raw/ directory.
    libc = ctypes.CDLL(None, use_errno=True)
    if sys.platform == "darwin":
        result = libc.renamex_np(bytes(new), bytes(live), 2)  # RENAME_SWAP
    else:
        result = libc.renameat2(-100, bytes(new), -100, bytes(live), 2)  # RENAME_EXCHANGE
    if result:
        raise OSError(ctypes.get_errno(), "Cannot atomically exchange RIDB directories")


def refresh(root, url=URL):
    with (root / ".export.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        # A pod killed during download or build can leave only private staging data here.
        stage = root / ".export-staging"
        if stage.exists():
            shutil.rmtree(stage)
        stage.mkdir()
        try:
            archive = stage / ARCHIVE
            marker = root / "export-checked.json"
            conditional = {}
            if marker.is_file() and (root / ARCHIVE).is_file() and (root / "trails.geojson").is_file() and all((root / "raw" / f).is_file() for f in REQUIRED):
                try:
                    previous = json.loads(marker.read_text())
                except (ValueError, OSError):
                    previous = {}
                if isinstance(previous, dict) and previous.get("url") == url and previous.get("etag"):
                    conditional["If-None-Match"] = previous["etag"]
            try:
                response = urllib.request.urlopen(urllib.request.Request(url, headers=conditional), timeout=120)
            except urllib.error.HTTPError as error:
                if error.code != 304 or not conditional:
                    raise
                error.close()
                marker.touch()
                return
            with response, archive.open("wb") as dest:
                etag = response.headers.get("ETag")
                shutil.copyfileobj(response, dest, 1024 * 1024)
            raw = stage / "raw"
            raw.mkdir()
            unpack(archive, raw)
            subprocess.run([sys.executable, Path(__file__).with_name("build-trails.py"), raw], check=True)
            publish_raw(raw, root / "raw")
            os.replace(stage / "trails.geojson", root / "trails.geojson")
            os.replace(archive, root / ARCHIVE)
            check = stage / marker.name
            check.write_text(json.dumps({"url": url, "etag": etag}))
            os.replace(check, marker)
        finally:
            shutil.rmtree(stage)


if __name__ == "__main__":
    refresh(Path(sys.argv[1] if len(sys.argv) > 1 else "/ridb").resolve())
