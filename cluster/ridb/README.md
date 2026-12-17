# Recreation.gov and USGS mirrors

Both CronJobs write as UID 1000 to the existing `/srv/route-crafter/ridb` directory. Compose mounts it read-only at `/ridb`. The app keeps its six-hour permit lookup cache in its own writable map cache. Live creek flow uses a separate 15-minute in-memory cache.

| Pacific time | Job | Published data |
| --- | --- | --- |
| 04:15 daily | `ridb-export` | Full public ZIP (about 575 MB), all extracted files in `raw/`, `trails.geojson` and `water.geojson`. |
| 02:30 on the first of each month | `springs` | USGS NHD spring points in `springs.geojson`. |
| 23:10 nightly | `ridb-demand` | `demand.sqlite` with daily facility aggregates and import state. |

The export job revalidates a complete mirror with its ETag, then checks the expected datasets on a new download and every member’s CRC. It requires at least 501 permit entrances, one permit entrance attribute, 10,001 facilities and 1,001 recreation areas before it builds the map layer in staging. It exchanges the complete `raw/` directory on the app server’s Linux filesystem and replaces the ZIP and map file individually. Allow space for two complete copies of the ZIP, expanded export and derived layer during refresh. To measure the current copy on the app server, run `du -sh ~/route-crafter/ridb/{raw,*.zip,trails.geojson,demand.sqlite}`. The manual export fallback is `scripts/refresh-ridb.sh` from the checkout. It uses the same publisher and lock.

The demand init container seeds the two newest available fiscal-year reservation ZIPs within the past four completed years. It streams their CSVs into staged stay-date aggregates, then commits a complete year. Completed years take precedence over overlapping daily data. The daily job probes backwards in 30-day ranges and bisects the newest populated range, up to 730 days on first use. Annual coverage uses stay dates. Daily report checkpoints remain independent so reservations for the next fiscal year are still imported. The first backfill covers 400 report days ending on the newest populated query date. Subsequent runs replay the checkpoint day and advance through newly published dates. Each fully paged query day replaces its own contributions and advances the SQLite checkpoint in one transaction. Aggregates use the reservation’s start date, even when it differs from the query date. The probe requests one row from page 0. Imports start at page 0 and request 1,000 rows at a time, with at most five request starts per second. Observed days contain about 6,000–46,000 reservations. A 429 or 5xx gets up to four retries with exponential backoff and Retry-After. A wait exceeding five minutes defers the import to the next run.

Only facility ID, park and parent names, start date, inventory and use types, and summed reservations, people and nights are retained, with the pull date for replay. Blank nights and the provider’s empty “days” value count as zero. Malformed durations are skipped. Logs report skipped invalid rows by date and count. The newest populated query date and the last fully imported date are tracked separately.

## Deployment

Set `K3S_HOST` to the SSH name of your control-plane node. Set the manifest’s node selector to the app node and its host path to the same directory the app mounts at `/ridb`. These examples assume the app and control plane share a host and `~/route-crafter/ridb` points to that directory. Copy the job files from your checkout.

```sh
ssh "$K3S_HOST" 'mkdir -p ~/route-crafter/cluster/ridb ~/route-crafter/ridb'
scp cluster/ridb/{build-trails.py,build-water.py,build-springs.py,refresh-export.py,seed-demand.py,demand.mjs,k8s.yaml} "${K3S_HOST}":route-crafter/cluster/ridb/
```

On the app server, set `RIDB_API_KEY` in your `~/route-crafter/.env` (mode 600) for Compose. Keep the key and its source file outside `~/route-crafter/ridb/`, which is mounted into the app and the job pods. Recreate the app container after changing its environment or mounts.

The jobs load their scripts from the `ridb-code` ConfigMap. k3s pulls `node:24-alpine` for demand and `python:3.12-slim-bookworm` for export when absent. The Python image supplies glibc’s `renameat2` for atomic directory exchange. Pin both tags to tested linux/arm64-compatible digests for reproducible deployment. Jobs have deadlines of 2 hours for export and 12 hours for demand.

Create the demand job’s Secret on the app server from a mode-600 file containing only the key, for example `~/.config/route-crafter/ridb-apikey`. Only the demand pod mounts this Secret, read-only.

```sh
cd ~/route-crafter/cluster/ridb
k() { sudo k3s kubectl -n route-crafter "$@"; }
k create secret generic ridb-api --from-file=apikey="$HOME/.config/route-crafter/ridb-apikey"
k create configmap ridb-code --from-file=refresh-export.py --from-file=build-trails.py --from-file=build-water.py \
  --from-file=build-springs.py --from-file=seed-demand.py --from-file=demand.mjs --dry-run=client -o yaml | k apply -f -
k apply -f k8s.yaml
k get cronjobs ridb-export ridb-demand springs
```

To start the first refresh immediately, run the following on the app server while the scheduled jobs are idle. Repeat the ConfigMap and manifest apply commands after job code changes.

```sh
run=$(date +%s)
k create job "ridb-export-$run" --from=cronjob/ridb-export
k create job "ridb-demand-$run" --from=cronjob/ridb-demand
k logs -f "job/ridb-demand-$run"
```

Read freshness at any time with Python’s standard SQLite module on the app server.

```sh
python3 - <<'PY'
from pathlib import Path
import sqlite3
file = Path.home() / "route-crafter/ridb/demand.sqlite"
with sqlite3.connect(file.as_uri() + "?mode=ro", uri=True) as db:
    print(db.execute("SELECT probedOn,latestWithData,lastPulled FROM demand_state").fetchone())
PY
```

## USGS springs

After applying the ConfigMap and manifest above, run the monthly job immediately on the control-plane node.

```sh
sudo k3s kubectl -n route-crafter create job "springs-$(date +%s)" --from=cronjob/springs
```

Or run the same publisher on the host from the checkout.

```sh
python3 cluster/ridb/build-springs.py ~/route-crafter/ridb
```

The default boxes cover California, Nevada, Arizona, Utah, Oregon, Washington, Colorado, Idaho, Montana, Wyoming and New Mexico. To replace the coverage, set `SPRING_BOXES` to a JSON array of envelopes, for example `[[-120,37,-119,38],[-112,40,-111,41]]` (west, south, east, north). Set it in the CronJob container environment or on the host command. A successful run publishes only the selected coverage.

The job requests NHD spring points one page at a time in tiles up to one degree wide and high. It retries failed requests with backoff and logs failed tiles. Failed tiles and unexpectedly empty tiles retain previous points and log a warning. After ten consecutive failures the job stops with the previous file intact. These warnings exit successfully when a mirror is available. Empty publications and counts below 90% of the previous count fail and leave the previous file in place. The host and pod share a lock and replace the output atomically. The app reloads it when its modification time changes.

## Planner API

- `GET /api/poi?lat=37&lng=-119&name=Example&kind=peak` combines local wilderness rules, trailheads, permit entries and reservation demand matched by entrance name where possible. Unmatched totals are labeled facility-wide. No POI lookup goes upstream. Distances are straight-line.
- `GET /api/permits/entrances?lat=37&lng=-119&radius=25` searches locally. Radius is in km, defaults to 25 and accepts up to 100. Results are nearest first, capped at 200 with a truncation flag.
- `GET /api/permits/entrances/72` returns a known public entrance. The source is `live`, `cache` (under six hours old), or `export`. A mirror checked within 24 hours serves details locally. Rate limits pause all live entrance lookups. After a live lookup fails, requests for that entrance use the export for ten minutes. Only the public entrance ID is sent upstream. Attributes are plain text, capped at 600 characters per value.
- `GET /api/permits/demand?facility=41&from=2025-07-01&to=2025-07-31` returns start-date totals by inventory type, use type and park/parent name for up to 120 inclusive days. A busy or unreadable demand database returns HTTP 503. Results include the import checkpoint and latest populated source date. Demand describes historical use. Reservation availability and route-specific permit decisions require separate planner logic.
