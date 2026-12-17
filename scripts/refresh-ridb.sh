#!/bin/sh
# Manual fallback for the daily export job. No API key required.
set -eu
HOST=${K3S_HOST:?Set K3S_HOST to the SSH name of your k3s control-plane node}
DIR=$(cd "$(dirname "$0")/.." && pwd)
ssh "$HOST" 'mkdir -p ~/route-crafter/ridb'
scp -q "$DIR/cluster/ridb/refresh-export.py" "$DIR/cluster/ridb/build-trails.py" "$DIR/cluster/ridb/build-water.py" "$HOST:route-crafter/ridb/"
ssh "$HOST" 'cd ~/route-crafter/ridb && python3 refresh-export.py .'
