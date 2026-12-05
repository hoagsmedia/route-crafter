# Route Crafter

![Route planner: a route snapped to mapped trails, with distance, time and elevation](docs/screenshots/planner.jpg)

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/terrain-3d.jpg" alt="Mt. Whitney in 3D satellite terrain with 1 m lidar elevation"></td>
    <td width="25%"><img src="docs/screenshots/permit-card.jpg" alt="Permit card with live spots left for the entry date"></td>
    <td width="25%"><img src="docs/screenshots/watch.jpg" alt="Apple Watch map with the next waypoint, distance to go and climb"></td>
  </tr>
  <tr>
    <td>Mt. Whitney in 3D (satellite over 1 m lidar terrain)</td>
    <td>Permit card with live availability (optional, <code>PERMIT_AVAILABILITY=on</code>)</td>
    <td>Apple Watch companion (build it yourself)</td>
  </tr>
</table>

Route Crafter is a self-hosted hiking planner for drawing routes on trails, recording hikes and keeping your library on your own server. Use the web app on its own or build the optional iPhone and Apple Watch companion.

## Features

- Snap a route to mapped walking paths, drag anchors to change it, or choose Point Draw for an off-trail leg.
- Add checkpoints, reverse a plan, close a loop or combine saved routes.
- Import and export GPX. Organize waypoints, lines, areas and photos in folders, with KML and GeoJSON interchange.
- Inspect elevation, slope, aspect and terrain visibility in the flat map and 3D view.
- Explore named trails, trailheads and recreation sites. Check weather, air quality and reported fire perimeters.
- Save trip data, maps and a walking graph before going offline.
- Record GPS tracks in an open browser or in the background on iPhone. Import GPS-equipped Walking and Hiking workouts from Apple Health.
- Replay a recorded hike at adjustable speed, scrub to a point or follow the marker. Pauses are skipped.
- Share individual items or folders with expiring, revocable links.

Navigation has no spoken turn-by-turn directions or automatic rerouting. [Features and limits](docs/FEATURES.md)

## Quick start (Docker)

From a computer with Docker Compose, run:

```sh
git clone https://github.com/hoagsmedia/route-crafter.git
cd route-crafter
docker compose up -d
docker compose exec route-crafter cat /data/access-token
```

Open **http://localhost:3000** on that computer and paste the generated token into the sign-in form. Prefer the generated token over a hand-picked one. If you supply your own, set `ACCESS_TOKEN` to at least 24 random characters in `.env` before starting and sign in with that value. [.env.example](.env.example)

Signing out clears only this browser’s cookie. To revoke all sessions, change `ACCESS_TOKEN` in `.env` and run `docker compose up -d`. If you use the generated token, delete `/data/access-token` in the container and restart it to generate a new one.

## Using it from other devices

Compose publishes the port on `127.0.0.1` so only the Docker host can reach it directly. A plain `docker run -p 3000:3000` exposes HTTP on every host interface. Use the Compose file or bind explicitly with `-p 127.0.0.1:3000:3000`.

To connect another device, serve the loopback port over HTTPS with `tailscale serve --bg 3000` on the host or configure a TLS reverse proxy. Set `PUBLIC_ORIGIN=https://your-host` in `.env` to the exact external origin, including any nonstandard port, and run `docker compose up -d` again. Keep plain HTTP off the network because it would carry the sign-in token unencrypted. Browser GPS recording requires HTTPS or localhost, location permission and an open screen. [Tailscale Serve](https://tailscale.com/docs/reference/tailscale-cli/serve)

The sign-in form and Bearer API requests share a limit of ten incorrect tokens per address in a 15-minute window. If Docker or a proxy presents one address for everyone, anyone who can reach the server can block new sign-ins and Bearer access for everyone for the rest of that window. Existing browser sessions keep working.

Serve in front of the default Compose deployment still uses token sign-in. For separate libraries and automatic sign-in for invited people, use the [Tailscale identity example](examples/tailscale/README.md).

## Configuration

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

## Data and privacy

Your route and hike library stays on your server. There are no analytics and no hosted application backend. Providers receive requests for the map areas, places or times you look up.

### Maps and imagery

- MapLibre draws the flat map and 3D terrain. The standalone share page uses Leaflet. The trail layer includes mapped parking within 300 m of a trail or trailhead.
- The default raster topo and shaded relief come from USGS The National Map. Streets come from OpenStreetMap. Hybrid blends USGS topo over Esri World Imagery.
- The optional cluster serves lower-48 vector maps from OpenStreetMap in the Protomaps schema, about 19 GB per pod with weekly refreshes from the daily builds. The browser computes contours and relief from elevation tiles. The server fetches and caches Protomaps label fonts and icons.
- Satellite places USDA NAIP true-colour aerial photos (about 0.6 m, lower 48 states, zoom 12 and closer) over Esri imagery. Microsoft Planetary Computer receives the tile coordinates. The server caches up to 40,000 NAIP tiles and can include them in offline packs.
- Set `MAPBOX_TOKEN` for the optional Mapbox Satellite Static Tiles API. The browser sends the public token and tile coordinates directly to Mapbox. Mapbox tiles are excluded from server caches and offline downloads.
- Custom transit or other overlays need your own licensed HTTPS tile source and attribution. No transit subscription is bundled. The native recording map uses Apple MapKit standard, satellite or hybrid maps.

Map providers receive tile requests for the viewed area. The optional lidar tiler reads USGS 3DEP 1 m elevation files from USGS’s S3 bucket. For areas whose surveys are not yet on its SSD, it reads Mapterhorn’s tiles of the same survey from data.source.coop. Those elevation requests originate at the cluster. [© Mapterhorn attribution](https://mapterhorn.com/attribution)

Standard basemaps require internet. The Tools offline downloader can save up to 300 tiles from a CORS-enabled provider that expressly permits offline use. It blocks bulk downloads from public OSM, OpenTopoMap and Esri endpoints. Synced routes and recordings stay on the iPhone while disconnected. An interrupted recording can be recovered after restarting the app. Force-quitting stops recording until the app runs again.

### Trail snapping and privacy

The server downloads small, bounded OpenStreetMap areas and caches public downloads for 30 days in SQLite (one hour for the configured trail service). Coordinates are snapped to walkable edges within 200 m, then routed over the connected graph. Restricted walking access is excluded; ordinary motor-vehicle one-way tags do not prohibit walking, while explicit foot one-way tags are respected. Failed/disconnected snaps leave the draft unchanged. No live closure verification is performed.

Downloads normally use `api.openstreetmap.org`, which receives the requested map bounding box. This fallback works for small personal use; use a self-hosted or appropriately licensed Overpass instance for larger or repeated regional downloads. Set `OVERPASS_URL` in the server environment to use that instead. Requests are cached and concurrent downloads are bounded. Long/dense routes may require closer intermediate anchors. There is no undisclosed straight-line routing fallback.

Elevation tiles are fetched from Mapzen/AWS and cached on the server. Map caches (elevation, NAIP imagery, label fonts and icons) live in `map-cache.sqlite`, separate from the library database `routes.sqlite`, so library backups stay small. With the optional basemap service, offline packs can save the vector Topo/Terrain tiles, terrain and NAIP imagery, plus a forecast snapshot for the pack's area (about 150 kB at most). Your server fetches the snapshot from the same weather providers as the point forecast (NWS, or Open-Meteo outside NWS coverage), with rounded cell coordinates only. The snapshot is stored with the pack on the device, deleted with it, and fetched again every 12 hours while the app is open and online. With no connection, the point forecast, the temperature layer and waypoint temperatures use it, adjusted for elevation from the saved terrain. Only hours still to come are shown; past the saved forecast's end they show no forecast. The connection banner says when the forecast in use was saved. NAIP aerial tiles are requested by the server from Microsoft Planetary Computer (it receives the tile coordinates you view). With the Mapbox basemap selected, your browser requests tiles directly from Mapbox with the token. Weather uses NOAA/NWS in US coverage with Open-Meteo fallback elsewhere. Named-place search uses Open-Meteo/GeoNames. Search suggestions while typing combine names already in the loaded map tiles (no request), Recreation.gov places and wilderness names kept on your server, and Open-Meteo/GeoNames geocoding, which receives only the typed text through your server (the map centre stays on your server, used for ranking). Point-of-interest details (`GET /api/poi`) use local Recreation.gov records, reservation aggregates and wilderness boundaries. Only the separate forecast uses weather providers. Air quality uses Open-Meteo/CAMS. Fire data uses NIFC/WFIGS. These providers receive the map area or rounded forecast coordinates. Provider failures display an error rather than fabricated values.

The point forecast sends rounded coordinates to NWS or Open-Meteo. For past dates and times seven days or more ahead, it requests calendar months from the Open-Meteo Historical Weather API (archive-api.open-meteo.com). The server permanently caches ten-year averages by cell, local month and hour in the map cache. Historical precipitation chance is the fraction of sampled hours with precipitation. The server adjusts point forecasts for elevation. The optional map layer batches reference cells for the area in view and adjusts temperatures against terrain tiles in the browser. Weather requests contain only location, time ranges and fixed weather options. Set `NWS_CONTACT` to supply the NWS User-Agent contact through Compose.

`GET /api/elevation-weather?lat=…&lng=…` defaults to now and samples the terrain. Optional `time` accepts an ISO timestamp with a UTC offset, and `elevationMeters` supplies a known height. Each of up to four periods includes its source, grid, time zone, reference elevation and temperature, adjusted °F, apparent °F, wind in mph and degrees from north, and precipitation and sky cover in percent. `POST /api/elevation-weather/pack` accepts `bounds` `{s,n,w,e}` (at most 5° each way) and returns the offline snapshot: up to 64 reference cells on the 0.05° grid, each with its source, time zone, reference elevation and hourly series (from the current hour to the end of the forecast), plus `fetchedAt` and NWS `issuedAt`. `POST /api/elevation-weather/grid` accepts up to 16 `{lat,lng}` cells in `cells` and an optional `time`. Its ordered `refs` contain reference temperatures, elevations, lapse rates and sources, with nulls for unavailable cells. Open-Meteo point requests use a 0.05° grid.

### Outside hosts

- **Walking and sidewalks.** `api.openstreetmap.org` or your configured Overpass endpoint receives a bounding box. The optional trail service downloads regional extracts from `download.geofabrik.de` and Forest Service trail data from `apps.fs.usda.gov`. Walking routes can also use the City of San Diego’s missing-sidewalk list from `webmaps.sandiego.gov`, downloaded monthly. Optional, locally processed detections use SANDAG 2023 aerial photos.
- **Map tiles and elevation.** `basemap.nationalmap.gov`, `tile.openstreetmap.org` and `server.arcgisonline.com` serve USGS, OSM and Esri tiles. `planetarycomputer.microsoft.com` supplies NAIP, and `s3.amazonaws.com` supplies Terrarium. With the lidar tiler, `tnmaccess.nationalmap.gov`, `prd-tnm.s3.amazonaws.com` and `data.source.coop` supply USGS and Mapterhorn data. With a Mapbox token, the browser also contacts `api.mapbox.com`. A licensed custom layer sends tile requests to the host you configure.
- **Vector maps.** `protomaps.github.io` supplies fonts and icons. The optional basemap service reads `build-metadata.protomaps.dev` and `build.protomaps.com` for map builds and downloads its PMTiles utility from GitHub.
- **Weather, fires and place names.** `api.weather.gov` receives rounded forecast coordinates and the NWS contact. Open-Meteo’s `api.open-meteo.com`, `archive-api.open-meteo.com`, `air-quality-api.open-meteo.com` and `geocoding-api.open-meteo.com` provide forecasts, historical weather, air quality and GeoNames search. NIFC/WFIGS fire perimeters come from `services3.arcgis.com`.
- **Recreation and wilderness.** `ridb.recreation.gov` serves exports, reservation records and optional live entrance details. With availability enabled, `www.recreation.gov` receives the supported permit ID and requested dates. The read-only website feed is undocumented, never books a permit and backs off after errors. Wilderness boundary refreshes download the wilderness.net dataset from `services1.arcgis.com`. Opening a booking link visits Recreation.gov directly.
- **Native features and links.** An enabled opening alert sends the registered device token and permit alert to `api.push.apple.com` or `api.sandbox.push.apple.com`. Opening driving directions sends the selected destination to `maps.apple.com`. Provider credits link to OpenStreetMap, USGS, USDA NAIP, Protomaps, Mapterhorn, Mapbox, Maxar and the Forest Service, including `openstreetmap.org`, `www.openstreetmap.org`, `www.usgs.gov`, `naip-usdaonline.hub.arcgis.com`, `protomaps.com`, `mapterhorn.com`, `www.mapbox.com`, `www.maxar.com` and `www.fs.usda.gov`.

### Scoped sharing

An ordinary private route URL requires a signed-in account with access to that route. **Create view-only share link** and **Share selected folder** issue random, revocable, 30-day tokens scoped to the selected content. Folder contributors can add waypoints. Existing items and other folders remain protected. Tokens are stored hashed on the server and carried in the URL fragment. In token mode, anyone who holds the link and can reach the server can open it without signing in. In Tailscale mode the recipient also needs access through your tailnet. Removing a folder revokes its folder grants. Renaming it preserves them.

## Backups

The library is `/data/routes.sqlite` inside the `route-crafter-data` volume. Compose normally prefixes the volume name with its project name. The volume also holds the generated token and `map-cache.sqlite`. Stop the container before copying the volume, or use SQLite’s online backup for a consistent live database copy. Keep the generated token with the backup if you want it to survive a restore. Run `docker compose down -v` only if you intend to delete the volume and its contents.

## iPhone and Apple Watch app (build it yourself)

The companion requires Xcode, XcodeGen, your own Apple Developer team and a Tailscale-mode server. The native app uses automatic identity and does not support token sign-in. There is no App Store or TestFlight build.

1. In `ios/project.yml`, replace `YOURTEAMID` and the `com.example` prefix with your own team and bundle identifiers.
2. Set `WKCompanionAppBundleIdentifier` in `ios/RouteCrafterWatch/Info.plist` to the iPhone app’s bundle ID.
3. Put your server’s hostname in `WKAppBoundDomains` in `ios/RouteCrafter/Info.plist` to enable offline maps and recording from the web planner.
4. Run `cd ios && xcodegen generate && open RouteCrafter.xcodeproj`. Select the iPhone target, enable signing and run on your device. Enable Tailscale, then enter the full HTTPS server address in Settings.

In the app, approve Location and Apple Health permissions when prompted. Health write and read are separate permissions. iOS does not disclose whether Health read access was denied. An empty Health import can mean no accessible workouts or no GPS routes. Test GPS and background recording on a physical iPhone with iOS 17 or later. [Apple workout routes](https://developer.apple.com/documentation/healthkit/creating-a-workout-route)

For permit-opening alerts, enable the live availability feed, supply your own APNs key and set `APNS_TOPIC` to the built app’s bundle ID.

## Development

Use Node 24.22.1 or later and Python 3. The development server admits loopback connections without sign-in.

```sh
npm ci
npm run dev
```

Run `npm test` in a shell that allows local TCP and Unix listeners.

### API

In token mode send `Authorization: Bearer <token>`. In Tailscale mode the proxy supplies the identity.

| Operation | Endpoint |
| --- | --- |
| List / create planned routes | `GET /api/routes`, `POST /api/routes` |
| Read / update / delete route | `GET`, `PUT`, `DELETE /api/routes/:id` |
| List / create actual hikes | `GET /api/activities`, `POST /api/activities` |
| Read / idempotently upload / delete actual hike | `GET`, `PUT`, `DELETE /api/activities/:id` |

Documents contain `name`, `points: [{lat,lng,altitude?,time?}]`, and `checkpoints: [{lat,lng,name}]`. Activities additionally require ISO-8601 `startedAt` and `endedAt`, and may include `routeId` and `source` (`ios`, `healthkit`, or `browser`). The server computes distance, assigns IDs for POST, and returns `id`, `distance`, and `updatedAt`.

## Optional cluster services

The example cluster serves lidar, walking trails, vector maps and a Recreation.gov mirror.
Each service can be configured independently. [Cluster setup](cluster/README.md) · [Architecture](docs/ARCHITECTURE.md)

## Licence

Route Crafter is distributed under the [MIT License](LICENSE). Third-party software, maps and datasets retain their own terms and attribution, including OpenStreetMap (ODbL), USGS, USDA NAIP, Esri, Protomaps and Mapterhorn.
