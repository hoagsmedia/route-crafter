# Configuration

Settings for the Docker Compose deployment in the [README](../README.md): the sign-in token, access from other devices, every variable and mount, and backups.

## Sign-in token

After `docker compose up -d`, read the generated token with `docker compose exec route-crafter cat /data/access-token`, open **http://localhost:3000** on that computer and paste the token into the sign-in form. Prefer the generated token over a hand-picked one. If you supply your own, set `ACCESS_TOKEN` to at least 24 random characters in `.env` before starting and sign in with that value. [.env.example](../.env.example)

Signing out clears only this browser’s cookie. To revoke all sessions, change `ACCESS_TOKEN` in `.env` and run `docker compose up -d`. If you use the generated token, delete `/data/access-token` in the container and restart it to generate a new one.

## Using it from other devices

Compose publishes the port on `127.0.0.1` so only the Docker host can reach it directly. A plain `docker run -p 3000:3000` exposes HTTP on every host interface. Use the Compose file or bind explicitly with `-p 127.0.0.1:3000:3000`.

To connect another device, serve the loopback port over HTTPS with `tailscale serve --bg 3000` on the host or configure a TLS reverse proxy. Set `PUBLIC_ORIGIN=https://your-host` in `.env` to the exact external origin, including any nonstandard port, and run `docker compose up -d` again. Keep plain HTTP off the network because it would carry the sign-in token unencrypted. Browser GPS recording requires HTTPS or localhost, location permission and an open screen. [Tailscale Serve](https://tailscale.com/docs/reference/tailscale-cli/serve)

The sign-in form and Bearer API requests share a limit of ten incorrect tokens per address in a 15-minute window. If Docker or a proxy presents one address for everyone, anyone who can reach the server can block new sign-ins and Bearer access for everyone for the rest of that window. Existing browser sessions keep working.

Serve in front of the default Compose deployment still uses token sign-in. For separate libraries and automatic sign-in for invited people, use the [Tailscale identity example](../examples/tailscale/README.md).

## All settings

Compose reads substitutions from the shell or a local `.env`. Run `docker compose up -d` after changing them. The optional RIDB mount and APNs settings require the corresponding mounts and environment entries in Compose.

| Variable or mount | Default | What it does | Without it |
| --- | --- | --- | --- |
| `AUTH_MODE` | `token` in public Compose, `tailscale` in the server | Compose selects token sign-in for one user. Tailscale mode identifies invited accounts. Development mode admits loopback clients. | A bare server expects Tailscale configuration. |
| `ACCESS_TOKEN` | Generated in `/data/access-token` | Sets a fixed sign-in token of at least 24 characters. | First start creates a random token. Later starts reuse it. |
| `PUBLIC_ORIGIN` | Unset | Exact external origins, comma-separated, for browser requests through a proxy. | A supplied Origin must match the host and port the server sees. |
| `BIND_ADDRESS`, `HOST_PORT` | `127.0.0.1`, `3000` | Host interface and port published by Compose. | Local machine only. |
| `DATA_DIR` | `/data` in Docker | Named volume for the library, refillable caches and generated token. | A bare server uses `.data` in the checkout. |
| `NWS_CONTACT` | Unset | Contact email or URL in the User-Agent sent to api.weather.gov. | Sends `no-contact-set`. Set a real contact for your installation. |
| `OVERPASS_URL` | Unset | Your own or licensed Overpass endpoint for walking data outside trail-service coverage. | Small bounding boxes go to the OpenStreetMap API. Long or dense routes may need closer anchors. |
| `TRAILS_URL` | Unset | Prebuilt walking network, trail layer and name index. | Routing uses bounded OSM downloads. The service’s layer and regional name index are unavailable. |
| `LIDAR_URLS` | Unset | Comma-separated tilers for USGS 1 m elevation. | Public AWS Terrarium elevation, roughly 30 m. |
| `BASEMAP_URL` | Unset | Vector Topo and Terrain tiles. Use `http://host:port` for this and the trail/lidar services. | USGS raster topo and relief, OSM streets and Esri imagery remain available. Vector lake and water checks are off. |
| `MAPBOX_TOKEN` | Unset | Public `pk.` token for Mapbox Satellite. | That layer is hidden. |
| `/ridb`, `RIDB_DIR`, `RIDB_TRAILS`, `WILDERNESS_FILE` | `/ridb`, `/ridb/trails.geojson`, `/ridb/wilderness.geojson` | Mount local RIDB exports, reservation aggregates and wilderness boundaries read-only. | The corresponding local places, demand and permit details are unavailable. |
| `RIDB_API_KEY` | Unset | Live RIDB detail refresh for known individual entrances. | Entrance details come from the local export. The separately configured availability feed uses no RIDB key. |
| `PERMIT_AVAILABILITY` | Off | `on` reads Inyo and Mt. Whitney availability from Recreation.gov’s undocumented website feed. | No live quota counts or opening alerts. |
| `APNS_KEY_PATH`, `APNS_KEY_ID`, `APNS_TEAM_ID`, `APNS_TOPIC` | Unset | Sends permit-opening alerts to registered devices for your own app build. | No push delivery. Live availability can still be read if enabled. |
| `TERRAIN_RAM_MB`, `TERRAIN_CACHE_GB` | 256, 4 in Compose | Memory and disk budgets for elevation tiles. | The bare server defaults to 1024 MiB and 16 GiB. |

## Backups

The library is `/data/routes.sqlite` inside the `route-crafter-data` volume. Compose normally prefixes the volume name with its project name. The volume also holds the generated token and `map-cache.sqlite`. Stop the container before copying the volume, or use SQLite’s online backup for a consistent live database copy. Keep the generated token with the backup if you want it to survive a restore. Run `docker compose down -v` only if you intend to delete the volume and its contents.
