#!/bin/sh
# Trail network pipeline controls (cluster/trails). The service already checks Geofabrik every hour and rebuilds a
# region as soon as a newer extract is published; use this to see where things stand or to start a check right now.
#
#   sh scripts/refresh-trails.sh           show each pod's regions: source date, build date, size, any error
#   sh scripts/refresh-trails.sh now       check Geofabrik now and rebuild any region with a newer extract
#   sh scripts/refresh-trails.sh force     rebuild every region now, even if unchanged (about 15 min for California)
#
# Adding a region: put its Geofabrik path (e.g. north-america/us/nevada) in REGIONS in cluster/trails/k8s.yaml and
# run scripts/deploy-trails.sh; the other regions are not rebuilt.
set -eu
HOST=${K3S_HOST:?Set K3S_HOST to the SSH name of your k3s control-plane node}
case "${1:-status}" in
  status) action='urllib.request.urlopen("http://127.0.0.1:8080/status")' ;;
  now) action='urllib.request.urlopen(urllib.request.Request("http://127.0.0.1:8080/refresh",method="POST",data=b""))' ;;
  force) action='urllib.request.urlopen(urllib.request.Request("http://127.0.0.1:8080/refresh?force=1",method="POST",data=b""))' ;;
  *) echo "usage: $0 [status|now|force]" >&2; exit 2 ;;
esac
ssh "$HOST" sh -s <<SCRIPT
for pod in \$(sudo -n k3s kubectl -n route-crafter get pods -l app=trails -o name); do
  name=\${pod#pod/}
  echo "== \$name"
  sudo -n k3s kubectl -n route-crafter exec "\$name" -c trails -- python3 -c 'import json,urllib.request;r=$action;print(json.dumps(json.load(r),indent=1))' || true
done
SCRIPT
