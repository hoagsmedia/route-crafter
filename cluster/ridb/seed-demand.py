"""Seed historical stay-date totals from published fiscal-year ZIPs on the server."""
import csv
import datetime
import io
from pathlib import Path
import re
import shutil
import sqlite3
import sys
import tempfile
import urllib.error
import urllib.request
import zipfile

SCHEMA = """(facility TEXT,date TEXT,inventory_type TEXT,use_type TEXT,park TEXT,parent_location TEXT,
             reservations INTEGER,people INTEGER,nights INTEGER,
             PRIMARY KEY(facility,date,inventory_type,use_type,park,parent_location)) WITHOUT ROWID"""


def seed(db, archive, year, stage):
    start, end = f"{year-1}-10-01", f"{year}-09-30"
    # Build outside the live database. ZIP validation, parsing and aggregation may take minutes.
    db.execute("ATTACH DATABASE ? AS seed", (str(stage),))
    try:
        db.execute("CREATE TABLE seed.totals " + SCHEMA)
        with zipfile.ZipFile(archive) as z, db:
            csvs = [name for name in z.namelist() if name.lower().endswith(".csv") and not name.startswith("__MACOSX/")]
            if len(csvs) != 1:
                raise ValueError("Expected one fiscal-year reservation CSV")
            with z.open(csvs[0]) as stream, io.TextIOWrapper(stream, encoding="utf-8-sig", errors="replace", newline="") as text:
                rows = csv.DictReader(text)
                rows.fieldnames = [k.strip().lower().replace("_", "") for k in rows.fieldnames or []]
                if not {"facilityid", "startdate", "numberofpeople", "nights"} <= set(rows.fieldnames):
                    raise ValueError("Unrecognized fiscal-year reservation header")
                for row in rows:
                    day = row["startdate"][:10]
                    if not start <= day <= end or not row["facilityid"]:
                        continue
                    try:
                        datetime.date.fromisoformat(day)
                        people = int(row["numberofpeople"] or 0)
                    except ValueError:
                        continue
                    nights = re.fullmatch(r"\s*(\d+)(?:\s+days?(?:,\s*\d{1,2}:\d\d:\d\d)?|:\d\d:\d\d)?\s*", row["nights"] or "")
                    if people < 0 or (not nights and (row["nights"] or "").strip() not in ("", "days")):
                        continue
                    dims = [row.get(k) or "" for k in ("inventorytype", "usetype", "park", "parentlocation")]
                    db.execute("""INSERT INTO seed.totals VALUES(?,?,?,?,?,?,1,?,?) ON CONFLICT DO UPDATE SET
                        reservations=reservations+1,people=people+excluded.people,nights=nights+excluded.nights""",
                               (row["facilityid"], day, *dims, people, int(nights[1]) if nights else 0))
        if not db.execute("SELECT 1 FROM seed.totals LIMIT 1").fetchone():
            raise ValueError("Fiscal-year archive has zero usable rows")
        with db:
            db.execute("BEGIN IMMEDIATE")
            db.execute("CREATE TABLE IF NOT EXISTS demand_fiscal " + SCHEMA)
            db.execute("INSERT OR REPLACE INTO demand_fiscal SELECT * FROM seed.totals")
            db.execute("INSERT INTO fiscal_years VALUES(?, ?, ?)", (year, start, end))
    finally:
        db.execute("DETACH DATABASE seed")


def refresh(root, today):
    db = sqlite3.connect(root / "demand.sqlite", timeout=10)
    try:
        db.execute("CREATE TABLE IF NOT EXISTS fiscal_years(year INTEGER PRIMARY KEY,start TEXT,end TEXT)")
        latest = today.year if today.month >= 10 else today.year - 1
        found = 0
        for year in range(latest, latest-4, -1):
            if not db.execute("SELECT 1 FROM fiscal_years WHERE year=?", (year,)).fetchone():
                try:
                    response = urllib.request.urlopen(f"https://ridb.recreation.gov/downloads/reservations{year}.zip", timeout=90)
                except urllib.error.HTTPError as error:
                    if error.code not in (403, 404):
                        raise
                    error.close()
                    continue
                with response, tempfile.TemporaryDirectory(dir=root) as work, tempfile.TemporaryFile(dir=work) as archive:
                    shutil.copyfileobj(response, archive, 1024*1024)
                    seed(db, archive, year, Path(work) / "totals.sqlite")
            found += 1
            if found == 2:
                break
    finally:
        db.close()


if __name__ == "__main__":
    try:
        refresh(Path(sys.argv[1]), datetime.date.today())
    except (OSError, ValueError, sqlite3.Error, zipfile.BadZipFile) as error:
        # An unavailable annual download must not stop the incremental API importer.
        print("Fiscal-year seed deferred:", type(error).__name__, file=sys.stderr)
