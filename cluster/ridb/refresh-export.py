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
# Only these tables are kept on the server's disk (the app reads them, lib/ridb-live.mjs); the 0.5 GB download and its
# full unpacking live in the staging directory, which the job puts in memory, so the Pi's SD card sees ~40 MB a night.
KEEP = {name + "_API_v1.json" for name in ("PermitEntrances", "PermitEntranceAttributes", "PermitEntranceZones", "Facilities")}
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


def settle(src, root, name):
    """Copy a finished file from staging (which may be another filesystem) next to its target, then swap it in."""
    tmp = root / f".{name}.new"
    shutil.copyfile(src, tmp)
    with tmp.open("rb") as f:
        os.fsync(f.fileno())
    os.replace(tmp, root / name)


def refresh(root, url=URL, scratch=None):
    with (root / ".export.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        # A pod killed during download or build can leave only private staging data here.
        stage = Path(scratch or os.environ.get("RIDB_SCRATCH") or root) / ".export-staging"
        if stage.exists():
            shutil.rmtree(stage)
        for leftover in (root / ".export-staging", root / ".raw-new"):
            if leftover.exists():
                shutil.rmtree(leftover)
        stage.mkdir(parents=True)
        try:
            archive = stage / ARCHIVE
            marker = root / "export-checked.json"
            conditional = {}
            if marker.is_file() and all((root / name).is_file() for name in ("trails.geojson", "water.geojson")) and all((root / "raw" / f).is_file() for f in KEEP):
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
            subprocess.run([sys.executable, Path(__file__).with_name("build-water.py"), raw], check=True)
            # Only the tables the app reads go to disk, swapped in whole (same filesystem as raw/).
            kept = root / ".raw-new"
            kept.mkdir()
            for name in KEEP:
                shutil.copyfile(raw / name, kept / name)
            publish_raw(kept, root / "raw")
            if kept.exists():
                shutil.rmtree(kept)  # the previous generation, exchanged out
            settle(stage / "trails.geojson", root, "trails.geojson")
            settle(stage / "water.geojson", root, "water.geojson")
            (root / ARCHIVE).unlink(missing_ok=True)  # no longer kept: the ETag is enough to skip an unchanged export
            check = stage / marker.name
            check.write_text(json.dumps({"url": url, "etag": etag}))
            settle(check, root, marker.name)
        finally:
            shutil.rmtree(stage)


if __name__ == "__main__":
    refresh(Path(sys.argv[1] if len(sys.argv) > 1 else "/ridb").resolve())
