#!/bin/sh
# Deploys the vector basemap service to your k3s cluster (control plane: $K3S_HOST). Safe to re-run; the SSD volumes
# persist. A pod becomes ready once its first lower-48 extract (~20 GB from Protomaps) finishes; until then Route
# Crafter's vector map falls back to its raster basemaps. Restart the app with the new service address.
set -eu
HOST=${K3S_HOST:?Set K3S_HOST to the SSH name of your k3s control-plane node}
DIR=$(cd "$(dirname "$0")/.." && pwd)
scp -q "$DIR/cluster/basemap/basemap.sh" "$HOST:/tmp/basemap.sh"
scp -q "$DIR/cluster/basemap/k8s.yaml" "$HOST:/tmp/basemap-k8s.yaml"
ssh "$HOST" 'set -eu
K="sudo -n k3s kubectl"
$K apply -f /tmp/basemap-k8s.yaml >/dev/null
old=$($K -n route-crafter get configmap basemap-code -o jsonpath="{.data.basemap\.sh}" 2>/dev/null | sha256sum | cut -c1-16 || true)
$K -n route-crafter create configmap basemap-code --from-file=basemap.sh=/tmp/basemap.sh --dry-run=client -o yaml | $K apply -f - >/dev/null
new=$(sha256sum < /tmp/basemap.sh | cut -c1-16)
[ "$old" = "$new" ] || $K -n route-crafter rollout restart statefulset/basemap >/dev/null
$K -n route-crafter get pods -l app=basemap -o wide
rm -f /tmp/basemap.sh /tmp/basemap-k8s.yaml'
