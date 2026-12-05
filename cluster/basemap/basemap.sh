#!/bin/sh
# Route Crafter basemap: OpenStreetMap vector tiles (Protomaps basemap schema, zoom 0–15) for the lower 48 states,
# kept on this pod's SSD and served by `pmtiles serve` at /us/{z}/{x}/{y}.mvt.
# On first start it extracts the region from Protomaps' newest daily world build (~20 GB, read with HTTP ranges, not
# the whole 140 GB file). Every UPDATE_DAYS (30) it checks for a newer build, extracts it beside the live file, swaps it
# in and restarts the server. Map data © OpenStreetMap contributors (ODbL), tiles by Protomaps.
set -eu
DATA=${DATA_DIR:-/data}
BIN=/tools/pmtiles
BBOX=${BBOX:--125.0,24.3,-66.8,49.5}
latest(){ curl -fsS --max-time 30 https://build-metadata.protomaps.dev/builds.json | python3 -c 'import json,sys;print(json.load(sys.stdin)[-1]["key"])'; }
update(){
  build=$(latest) || { echo "build list unavailable"; return 1; }
  [ "$(cat "$DATA/version" 2>/dev/null)" = "$build" ] && return 2
  echo "extracting $build ($BBOX)"
  rm -f "$DATA/us.next.pmtiles"
  "$BIN" extract "https://build.protomaps.com/$build" "$DATA/us.next.pmtiles" --bbox="$BBOX" --download-threads=4 || { rm -f "$DATA/us.next.pmtiles"; return 1; }
  mv "$DATA/us.next.pmtiles" "$DATA/us.pmtiles" && echo "$build" > "$DATA/version" && echo "now serving $build"
}
# First start: wait for a usable extract (retry hourly if Protomaps is unreachable).
while [ ! -s "$DATA/us.pmtiles" ]; do update || sleep 3600; done
# The tile server runs under a restart loop: if it ever exits it is back within seconds, and an update simply stops it
# so the loop starts it again on the new extract.
(
  while true; do
    "$BIN" serve "$DATA" --port=8080 --cache-size=256 & echo $! > /tmp/serve.pid
    wait $! || echo "tile server exited ($?); restarting"
    sleep 2
  done
) &
# Once every UPDATE_DAYS (counted from the last extract or check, kept on the SSD, so restarts do not reset it) look for
# a newer build. No newer build: wait another full period. Protomaps unreachable or a failed extract: try again tomorrow.
while sleep 86400; do
  [ -n "$(find "$DATA/version" -mtime -"${UPDATE_DAYS:-30}" 2>/dev/null)" ] && continue
  rc=0; update || rc=$?
  if [ "$rc" = 0 ]; then kill "$(cat /tmp/serve.pid)" 2>/dev/null || true; elif [ "$rc" = 2 ]; then touch "$DATA/version"; fi
done
