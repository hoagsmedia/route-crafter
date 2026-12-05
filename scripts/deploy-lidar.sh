#!/bin/sh
# Deploys the lidar tiler to your k3s cluster (control plane: $K3S_HOST). Safe to re-run; the tiler's SSD volumes persist.
set -eu
HOST=${K3S_HOST:?Set K3S_HOST to the SSH name of your k3s control-plane node}
DIR=$(cd "$(dirname "$0")/.." && pwd)
scp -q "$DIR/cluster/lidar/tiler.py" "$DIR/cluster/lidar/night.py" "$DIR/cluster/lidar/mapterhorn.py" "$DIR/cluster/lidar/k8s.yaml" "$HOST:/tmp/"
ssh "$HOST" 'set -eu
K="sudo -n k3s kubectl"
$K apply -f /tmp/k8s.yaml >/dev/null
old=$($K -n route-crafter get configmap lidar-tiler -o jsonpath="{.data.tiler\.py}{.data.night\.py}{.data.mapterhorn\.py}" 2>/dev/null | sha256sum | cut -c1-16 || true)
$K -n route-crafter create configmap lidar-tiler --from-file=tiler.py=/tmp/tiler.py --from-file=night.py=/tmp/night.py --from-file=mapterhorn.py=/tmp/mapterhorn.py --dry-run=client -o yaml | $K apply -f - >/dev/null
new=$(cat /tmp/tiler.py /tmp/night.py /tmp/mapterhorn.py | sha256sum | cut -c1-16)
[ "$old" = "$new" ] || $K -n route-crafter rollout restart statefulset/lidar >/dev/null
$K -n route-crafter rollout status statefulset/lidar --timeout=300s
$K -n route-crafter get pods -o wide
rm -f /tmp/tiler.py /tmp/night.py /tmp/mapterhorn.py /tmp/k8s.yaml'
