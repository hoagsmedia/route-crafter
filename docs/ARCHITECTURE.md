# Route Crafter — high-level architecture

The k3s services are optional. Without them the server falls back to public providers, as the [configuration table](CONFIGURATION.md#all-settings) describes.

A component view of the whole system: the iPhone and Watch apps, the web app they host, the self-hosted server, and the outside data providers it fetches from.

```mermaid
flowchart TB
  %% Rows, top to bottom: devices, web app, ingress, server, cluster, outside sources.
  subgraph Devices["On your devices"]
    direction LR
    subgraph Watch["Apple Watch app · SwiftUI"]
      direction TB
      W1["WatchApp · WorkoutManager<br/>workout + GPS recording"]
      W2["PhoneLink<br/>WatchConnectivity"]
    end
    subgraph iOS["iPhone app · SwiftUI shell"]
      direction TB
      I1["PlannerView<br/>WKWebView hosting the web app"]
      I2["Recorder · LiveHike · Guide<br/>background GPS · off-route alerts · Live Activity"]
      I3["Store · Activities<br/>local hikes · upload · sync"]
      I4["HealthBridge · WatchSync"]
    end
    Health[("Apple Health")]
  end

  subgraph Web["Web app · JS + MapLibre"]
    direction LR
    A1["app.js · shell.js<br/>route editor · pages · dock · library"]
    A2["tools.js · lmap.js<br/>bookmarks · measure · map adapter"]
    A3["route-edit.js · routing.js<br/>snapping · walking graph"]
    A4["terrain-tools.js · dem.js<br/>3D · slope · viewshed"]
    A5["packs.js · offline.js · sw.js<br/>offline maps · app shell cache"]
    A6["bridge.js<br/>messages to the iPhone app"]
  end

  Edge["Reverse proxy or Tailscale Serve"]

  subgraph Server["Server · Docker"]
    direction LR
    S1["server.mjs · auth.mjs<br/>REST API · identity check"]
    S2[("SQLite<br/>routes · tracks · bookmarks · grants")]
    S3["tracks · shares · people · group-hikes<br/>devices · places · weather"]
    S4["network.mjs<br/>trail areas"]
    S5["terrain.mjs + worker<br/>elevation tiles"]
    S6["tilecache · imagery · snow · assets<br/>basemap + imagery + snow cover"]
    S7["sidewalks.mjs<br/>streets missing a sidewalk"]
  end

  subgraph K3s["k3s cluster (optional)"]
    direction LR
    K1["trails ×2<br/>OSM walking network · 40 Gi each"]
    K2["lidar ×3<br/>USGS 1 m → elevation tiles · 150 Gi each"]
    K3["basemap ×2<br/>vector tiles · 50 Gi each"]
    K4[("RIDB mirror<br/>trailheads and permits")]
  end

  subgraph Ext["Outside sources"]
    direction LR
    X1["Geofabrik · OpenStreetMap / Overpass"]
    X2["USGS 3DEP · Mapzen/AWS terrain"]
    X3["USDA NAIP · Sentinel-2 · Esri / Mapbox imagery"]
    X4["NWS · Open-Meteo · NIFC"]
    X5["City of San Diego · SANDAG<br/>sidewalk list · 2023 aerial photos"]
  end

  %% Keep the rows in order, top to bottom.
  Health ~~~ A1

  %% Devices
  W2 <-->|routes · finished hikes| I4
  I4 <-->|workouts + GPS routes| Health
  I1 -->|hosts · bridge messages| A6

  %% To the server
  I1 -->|loads the web app| Edge
  A1 -->|HTTPS /api| Edge
  I3 -->|uploads hikes| Edge
  Edge --> S1
  S1 --> S2
  S1 --> S3

  %% Map data: cluster first, public sources as fallback (dashed)
  S4 -->|whole regions| K1
  S5 -->|zoom 13+| K2
  S6 -->|proxy| K3
  K4 -->|read-only export| S3
  K1 --> X1
  K2 --> X2
  S4 -.->|fallback| X1
  S5 -.->|fallback| X2
  S6 --> X3
  S3 --> X4
  S4 -->|marks streets| S7
  S7 -->|monthly| X5
```

Sidewalk detection from aerial photos is a separate proof of concept, not yet part of this picture: see [Sidewalk detection](#sidewalk-detection-proof-of-concept) below.

## Reading the diagram

The diagram has six layers, from the device in your hand to the data sources behind the server.

1. **Apple Watch app:** records a workout with GPS and sends finished hikes, and the route you're following, to and from the iPhone.
2. **iPhone app:** a thin native shell around the web app. It adds what a web page can't do:
   - GPS recording in the background with the screen locked
   - Apple Health import and save
   - Watch sync, off-route alerts and the Live Activity
   - its own Activities list for uploading hikes

   The web app and the shell talk through a small message bridge.
3. **Web app:** where nearly everything happens: planning and editing routes, the map and 3D terrain, bookmarks and measuring, My Content, Navigate and offline maps. The same code runs in a desktop browser, a phone browser and inside the iPhone app.
4. **Server:** a Node API in Docker with a SQLite database.
   - **Ways in:** an access token in the single-user deployment, or verified identity from Tailscale Serve or a trusted reverse proxy.
   - **Stores:** your routes, tracks, bookmarks and sharing grants. A grant is view-only, or `edit` for a single route: the member then saves into the owner's route through `/api/collab/<grant>`, always against the version they opened. The server records who saved each route and when (`editedBy` and the `route_edits` history).
   - **Fetches for you:** map data, trail data, terrain and weather.
   - **Sidewalks:** in San Diego, `sidewalks.mjs` marks OSM streets that the City lists as missing a sidewalk, so walking routes lean away from them. Like the AI-detected sidewalks, this is applied only when a route is being calculated.
5. **k3s cluster (Kubernetes):** Worker nodes run the disk-intensive services, each keeping its own SSD copy:
   - **lidar:** elevation tiles
   - **basemap:** vector maps
   - **trails:** walking network
   - **RIDB:** Recreation.gov export and reservation aggregates

   The server calls these first.
6. **Outside providers:** the public sources behind it all: OpenStreetMap/Geofabrik, USGS lidar, aerial imagery and weather/fire feeds. The server falls back to them (dashed lines) when a cluster service can't answer.

**How to read the arrows:**
- **Solid arrows:** normal calls and data flow.
- **Dashed arrows:** fallbacks.
- **Arrows with labels:** say what crosses the line.

**Key ideas the diagram encodes:**
- **Private data stays home:** only map data comes from outside.
- **Planned and recorded stay separate:** planned routes and recorded hikes are stored separately.
- **No lost hikes:** a hike is never deleted because an upload failed.
- **Offline works:** the app shell, maps and the walking graph are cached on the device.

## Sidewalk detection (proof of concept)

OpenStreetMap rarely records where city sidewalks are. This experiment uses AI to find them in aerial photos. The technique is called **semantic segmentation of aerial imagery**: a model labels every pixel, and the labels become a walkable map. It runs on an Apple-silicon Mac for one test area (Shelter Island and nearby Point Loma streets), and its filtered results are used by walking routes there.

```mermaid
flowchart TB
  subgraph Choose["1 · Choose where to look"]
    direction LR
    C1["Areas you view often<br/>(network.mjs download history)"]
    C2["POC: Shelter Island<br/>fixed test box"]
  end

  subgraph Photos["2 · Aerial photos"]
    D1["SANDAG 2023 imagery<br/>≈23 cm per pixel"]
    D2["tiles.mjs<br/>standard zoom-19 tiles"]
  end

  subgraph Detect["3 · Detect · Apple-silicon GPU"]
    direction LR
    M1["Tile2Net<br/>HRNet segmentation model"]
    M2["Pixel labels<br/>sidewalk · crosswalk · footpath · road"]
  end

  subgraph Shape["4 · Turn pixels into a map"]
    direction LR
    V1["Polygons<br/>sidewalk outlines"]
    V2["Centrelines<br/>joined at corners + crosswalks"]
  end

  subgraph Merge["5 · Filter, then merge on the server"]
    direction LR
    G1["filter.py<br/>narrow · beside a road · not in OSM"]
    G2[("detected-sidewalks.geojson<br/>server data volume")]
    G3["detected.mjs → network.mjs<br/>joined to the walking graph"]
  end

  subgraph Use["6 · Use"]
    direction LR
    U1["Web app"]
    U2["iPhone app"]
  end

  C1 -.->|planned| D1
  C2 --> D1
  D1 --> D2 --> M1 --> M2 --> V1 --> V2
  V2 --> G1
  G1 -->|copied to the server| G2 --> G3
  G3 -->|/api/network| U1
  G3 -->|/api/network| U2
```

**Steps**
1. **Choose where to look:** the plan is to scan only the areas you view or route in often, which the server already knows from its map-area downloads. The proof of concept uses one fixed box.
2. **Aerial photos:** SANDAG's 2023 regional imagery (about 23 cm per pixel) is cut into standard zoom-19 map tiles. NAIP imagery, at about 60 cm, is too coarse to show sidewalks.
3. **Detect:** [Tile2Net](https://github.com/VIDA-NYU/tile2net) (BSD-3, NYU VIDA) labels each pixel. It expects an NVIDIA GPU; here a small wrapper runs it on an Apple-silicon Mac's GPU instead. The optional cluster does not need a GPU.
4. **Turn pixels into a map:** the sidewalk pixels become outlines, then centrelines joined at corners and crosswalks: a pedestrian network.
5. **Filter, then merge:** `filter.py` keeps only sidewalk-shaped results: at most 4.5 m wide, running beside and parallel to a street, and not tiny or isolated. Lines OpenStreetMap already has are dropped. The rest go to `detected-sidewalks.geojson` on the server data volume. `detected.mjs` adds them to the walking graph as footways tagged `rc:detected=yes`, joined to the map at their ends (an OSM node, or a new point on a path or street, within 15 m) and partway along, where they pass a street intersection (within 10 m) or touch a footpath or crossing (within 3 m). They never join a bridge, tunnel or other level, and they follow the router's own rules for gates and one-way footways. Lines that meet share a node, but a line's own points are always its own: it reaches the map only through joins. Between each pair of neighbouring joins along the lines (D metres apart), the plain map must link the two join points within 1.5 × D + 30 m in both directions; joins that fail are dropped, worst first, and a connected set of lines needs two join points left or it is left out. So an isolated detection is left out and a false one cannot invent a crossing through a fence, across water or between levels. In the test area 37 of 42 lines (2.95 km) join this way, with 101 joins. They cost 1.15 per metre, against 1.3 for a residential street and 1 for a mapped path: beside a residential street a route walks at most about 13% farther to use one, beside a main road (2.0) up to about 70%. If a route fails with sidewalk data, it is calculated again on the plain map. In the test area that is 3.0 km of new sidewalk from 13.4 km of raw detections.
6. **Use:** only route editing gets sidewalk data: `/api/snap`, and `/api/network` when the editing tools ask with `sidewalks: true` (the offline trip download). Map areas are cached without it, and other uses of map data, such as suggesting a hike's name, skip the sidewalk work.

**Dashed arrows** are planned steps that aren't built yet: choosing areas automatically. The detection and filter scripts live outside the repository, on an Apple-silicon Mac, while this is a proof of concept. **Limits:** trees, shadows and parked cars hide sidewalks. The model was trained on East Coast cities, so its accuracy in San Diego is what this proof of concept is testing. SANDAG's terms for this use of its imagery still need checking.

**Measured accuracy (2026-11-19, test area):** the raw detections cover 62% of the sidewalk length OSM has mapped there (within 5 m), and 51% after filtering. In a by-eye check of 24 random 20 m pieces of the new sidewalks against the photos, about 19 were real sidewalks (3 of them a few metres off), 2 were wrong (a parking lot, a seawall edge) and 3 were unclear: roughly 79%, with wide error bars at this sample size. About half of what the filter removes is real walkway, mostly the shoreline promenade, which isn't beside a street; the rest is roofs and Navy-yard pavement. The script and sample images are in `.local/sidewalk-poc` (`accuracy.py`).
