# Route Crafter

**[Website](https://hoagsmedia.github.io/route-crafter/) · [Self-host guide and interactive backend tour →](https://hoagsmedia.github.io/route-crafter/self-host/)**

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

A self-hosted hiking planner. Draw routes on mapped trails, record hikes and keep your library on your own server. The web app works on its own. An iPhone and Apple Watch app is optional.

## Highlights

- **Snap to trail.** Routes follow mapped walking paths. Drag points to change them, or use Point Draw for an off-trail leg.
- **Terrain.** Elevation, slope, aspect and visibility, on the flat map and in 3D.
- **Sun and snow.** In 3D, drag through your hike date's daylight and the mountain shadows follow. Hike Season paints the snow that usually lies there around your date onto the aerial photos or the topo map. [How the snow is worked out](docs/CALCULATIONS.md#usual-snow-hike-season)
- **Places and conditions.** Named trails, trailheads, recreation sites, weather, air quality and fire perimeters.
- **Offline.** Save trip data, maps and a walking graph before you leave.
- **Recording and replay.** Record GPS tracks in the browser or on iPhone, import Apple Health workouts, and replay a hike.
- **Your files.** GPX, KML and GeoJSON import and export, with waypoints, lines, areas and photos in folders.
- **Sharing.** Expiring, revocable links for single items or folders.

Navigation has no spoken turn-by-turn directions or automatic rerouting. [Features and limits](docs/FEATURES.md)

## Quick start (Docker)

```sh
git clone https://github.com/hoagsmedia/route-crafter.git
cd route-crafter
docker compose up -d
docker compose exec route-crafter cat /data/access-token
```

Open **http://localhost:3000** on that computer and paste the printed token into the sign-in form.

## Use it from your phone and other devices

Compose publishes the port on `127.0.0.1` only. To reach it from another device, serve it over HTTPS with `tailscale serve --bg 3000` or a TLS reverse proxy, then set `PUBLIC_ORIGIN=https://your-host` in `.env` and run `docker compose up -d` again. Never put plain HTTP on the network: it would carry the sign-in token unencrypted. [Details](docs/CONFIGURATION.md#using-it-from-other-devices) · [Tailscale Serve](https://tailscale.com/docs/reference/tailscale-cli/serve) · [Separate libraries per person](examples/tailscale/README.md)

## How it works

Pick an action on the [website](https://hoagsmedia.github.io/route-crafter/self-host/#how) and watch each call it makes, step by step.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/diagrams/architecture-dark.svg">
  <img src="docs/diagrams/architecture-light.svg" alt="Architecture: the web app and iPhone app talk to your server, which keeps your library in SQLite and asks public map, elevation, walking network and weather providers only for the area you view. Optional services are a trail service, lidar tiler, vector basemap, Recreation.gov permit data and Apple Push." width="880">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/diagrams/snap-dark.svg">
  <img src="docs/diagrams/snap-light.svg" alt="Snap to trail: you tap two points, your server gets and caches the walking network for that area, routes along mapped paths and returns a snapped route with editable points. With no mapped path nearby the leg is a dashed straight line and is reported. If paths do not connect the draft stays unchanged." width="880">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/diagrams/permit-alert-dark.svg">
  <img src="docs/diagrams/permit-alert-light.svg" alt="Permit alert: your server checks Recreation.gov availability every 15 minutes for a saved route with a full entry date. When a spot opens it sends an Apple Push alert to your iPhone, which opens the booking page." width="880">
</picture>

More detail: [Architecture](docs/ARCHITECTURE.md) · [How distance, time and climb are calculated](docs/CALCULATIONS.md) · [Optional cluster services](cluster/README.md) for lidar, walking trails, vector maps and a Recreation.gov mirror.

## Configuration

Compose reads settings from the shell or a local `.env` ([.env.example](.env.example)). Run `docker compose up -d` after changing them.

| Variable | Default | What it does |
| --- | --- | --- |
| `ACCESS_TOKEN` | Generated in `/data/access-token` | Fixed sign-in token, at least 24 characters. |
| `PUBLIC_ORIGIN` | Unset | Exact external HTTPS origin when you use a proxy. |
| `BIND_ADDRESS`, `HOST_PORT` | `127.0.0.1`, `3000` | Host interface and port published by Compose. |
| `NWS_CONTACT` | Unset | Contact email or URL sent to api.weather.gov. |
| `OVERPASS_URL` | Unset | Your own Overpass endpoint for walking data. |
| `TRAILS_URL`, `LIDAR_URLS`, `BASEMAP_URL` | Unset | Your own trail, 1 m lidar and vector map services. |
| `PERMIT_AVAILABILITY` | Off | `on` reads live Inyo and Mt. Whitney permit availability. |

[All settings](docs/CONFIGURATION.md#all-settings), including sign-out and token rotation, the sign-in lockout, the `docker run` warning, RIDB mounts, APNs and [backups](docs/CONFIGURATION.md#backups).

## Privacy

- Your routes and hikes stay on your server. There are no analytics and no hosted backend.
- Map, elevation, walking network and weather providers receive requests only for the areas, places or times you look up.
- During a recording, Apple Watch can request nearby streets and paths through your iPhone. The phone or Watch looks up the weather at the start for Apple Health. Your server can also request map data to fill short GPS gaps. Estimated stretches appear as dotted lines.
- Optional features add their own providers: Mapbox, Recreation.gov and Apple Push are off until you configure them.
- Share links are random, revocable and expire after 30 days. The server stores them hashed.

[Every provider and what it receives](docs/PRIVACY.md)

## iPhone and Apple Watch

The companion app is optional and you build it yourself with Xcode, XcodeGen and your own Apple Developer team. It needs a Tailscale-mode server and does not support token sign-in. There is no App Store or TestFlight build. [Build notes](docs/IOS.md)

## Development

Use Node 24.22.1 or later and Python 3. The development server admits loopback connections without sign-in.

```sh
npm ci
npm run dev
npm test
```

Run `npm test` in a shell that allows local TCP and Unix listeners. [API](docs/API.md) · [Contributing](CONTRIBUTING.md)

## Licence

[MIT License](LICENSE). Third-party software, maps and datasets keep their own terms and attribution, including OpenStreetMap (ODbL), USGS, USDA NAIP, Esri, Protomaps and Mapterhorn.
