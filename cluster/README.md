# Optional cluster services

The lidar tiler, trail network, vector basemap and Recreation.gov mirror are examples built for one homelab and provided without support.
The manifests assume k3s or Kubernetes with SSD storage. The tile and trail services use `storageClassName: local-path`. The mirror uses an SSD host directory on the app node.
Edit the worker names and app node selector in the manifests to match your cluster.
Point `LIDAR_URLS`, `TRAILS_URL` and `BASEMAP_URL` at the respective services and mount the [RIDB export](ridb/README.md) read-only at `/ridb`.
