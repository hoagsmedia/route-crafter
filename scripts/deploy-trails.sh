#!/bin/sh
# Deploys the trail network service to your k3s cluster (control plane: $K3S_HOST). Safe to re-run; the SSD volumes
# persist. A pod becomes ready once its first regional build finishes (about half an hour); until then, and whenever
# no pod is ready, Route Crafter falls back to OpenStreetMap.
set -eu
HOST=${K3S_HOST:?Set K3S_HOST to the SSH name of your k3s control-plane node}
DIR=$(cd "$(dirname "$0")/.." && pwd)
scp -q "$DIR/cluster/trails/trails.py" "$HOST:/tmp/trails.py"
scp -q "$DIR/cluster/trails/conflate.py" "$HOST:/tmp/conflate.py"
scp -q "$DIR/cluster/trails/display.py" "$HOST:/tmp/display.py"
scp -q "$DIR/cluster/trails/names.py" "$HOST:/tmp/names.py"
scp -q "$DIR/cluster/trails/water.py" "$HOST:/tmp/water.py"
scp -q "$DIR/cluster/trails/k8s.yaml" "$HOST:/tmp/trails-k8s.yaml"
ssh "$HOST" 'set -eu
K="sudo -n k3s kubectl"
$K apply -f /tmp/trails-k8s.yaml >/dev/null
old=$($K -n route-crafter get configmap trails-code -o jsonpath="{.data.trails\.py}{.data.conflate\.py}{.data.display\.py}{.data.names\.py}{.data.water\.py}" 2>/dev/null | sha256sum | cut -c1-16 || true)
$K -n route-crafter create configmap trails-code --from-file=trails.py=/tmp/trails.py --from-file=conflate.py=/tmp/conflate.py --from-file=display.py=/tmp/display.py --from-file=names.py=/tmp/names.py --from-file=water.py=/tmp/water.py --dry-run=client -o yaml | $K apply -f - >/dev/null
new=$(cat /tmp/trails.py /tmp/conflate.py /tmp/display.py /tmp/names.py /tmp/water.py | sha256sum | cut -c1-16)
# Restart only when the code changed (the same files on both sides), and wait for the restart to finish: a refresh
# sent while a pod is still being replaced is lost with it.
if [ "$old" != "$new" ]; then $K -n route-crafter rollout restart statefulset/trails >/dev/null; $K -n route-crafter rollout status statefulset/trails --timeout=10m; fi
$K -n route-crafter get pods -l app=trails -o wide
rm -f /tmp/trails.py /tmp/conflate.py /tmp/display.py /tmp/names.py /tmp/water.py /tmp/trails-k8s.yaml'
