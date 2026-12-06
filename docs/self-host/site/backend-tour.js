const NS='http://www.w3.org/2000/svg';
const reduced=matchMedia('(prefers-reduced-motion: reduce)');
const compact=matchMedia('(max-width:600px)');
const $=id=>document.getElementById(id);
// ---- Sequence diagram ----
// kind: yours (your devices and server), out (outside provider), opt (optional service you run)
const PARTS={
  you:{name:'You',sub:'web app',kind:'yours'},
  friend:{name:'Recipient',sub:'browser',kind:'out'},
  phone:{name:'Your iPhone',sub:'iPhone app',kind:'yours'},
  sw:{name:'Service worker',sub:'offline cache',kind:'yours'},
  srv:{name:'Your server',sub:'server.mjs',kind:'yours'},
  db:{name:'SQLite',sub:'your library',kind:'yours'},
  net:{name:'Walking network',sub:'cache in SQLite',kind:'yours'},
  mc:{name:'Map cache',sub:'map-cache.sqlite',kind:'yours'},
  osm:{name:'OpenStreetMap',sub:'API or Overpass',kind:'out'},
  tiles:{name:'Map tiles',sub:'browser-direct',kind:'out'},
  elev:{name:'Elevation tiles',sub:'Terrarium on AWS',kind:'out'},
  nws:{name:'api.weather.gov',sub:'forecast',kind:'out'},
  rec:{name:'Recreation.gov',sub:'availability',kind:'out'},
  apns:{name:'Apple Push',sub:'APNs',kind:'out'},
  trail:{name:'Trail service',sub:'optional',kind:'opt'},
  lidar:{name:'Lidar tiler',sub:'optional',kind:'opt'}
};
const FLOWS=[
/*The sequence diagram's data. Each flow is one JSON block: "parts" are the lifelines in order (an id, or [id, sub-label]),
  "steps" are [from, to, kind, label, caption, source, guard?] with kind req (solid arrow), res (dashed) or self.
  Every call was traced in the repository; the comment above each flow lists where.*/

/*1. Snap a route to trails
  public/app.js:520 (snapLeg → POST snap, lenient), :211-224 (api(); offline fallback tools.snapOffline)
  server.mjs:572-584 (/api/snap: routeWidening → networks.get → routeOnGraph; sidewalk/own-track fallbacks)
  lib/network.mjs:26-30 (routeWidening margins), :65-74 (trailArea GET /area), :76-121 (area(): memo 1 h, SELECT networks,
    30-day / 1-hour freshness, trail service first, api.openstreetmap.org/api/0.6/map or OVERPASS_URL, INSERT INTO networks,
    newest 100 kept, stale cached copy on failure)
  public/routing.js:55-91 (routeOnGraph: snap within maxSnap, lowest-cost path, "disconnected" error, returned fields)
  public/route-edit.js:79-97 (calculate(): "No walkable path within" → dashed straight leg, reported; other errors throw)
  public/offline-network.js:33-38 (snapSaved with the saved walking network)*/
{ "id":"snap", "label":"Snap a route to trails","desc":"You tap points on the map. Your server routes each leg along the walking network for that small area.",
 "parts":["you","srv","net","trail","osm"],
 "steps":[
  ["you","srv","req","POST /api/snap {start, end}","You tap two points. The web app asks your server for the walking leg between them.","public/app.js:520 · server.mjs:572"],
  ["srv","net","req","SELECT … networks WHERE key=?","The server rounds the two points to a small map box and looks for its walking network: memory first, then SQLite. Public downloads are kept for 30 days.","lib/network.mjs:76-90"],
  ["net","srv","res","cached area, or a miss","A hit goes straight to routing. On a miss the server downloads that one bounded area.","lib/network.mjs:85-92"],
  ["srv","trail","req","GET /area?s&w&n&e","With your own trail service configured, it is asked first.","lib/network.mjs:65-70, 100","miss · if TRAILS_URL"],
  ["srv","osm","req","GET /api/0.6/map?bbox=…","Otherwise the bounding box goes to api.openstreetmap.org, or as a query to your own OVERPASS_URL. The request carries the box and nothing about your route.","lib/network.mjs:102-104","miss"],
  ["osm","srv","res","ways + nodes","The answer is reduced to walkable ways. Bridges, tunnels and railways are kept apart for crossing detection.","lib/network.mjs:6-14, 110-111"],
  ["srv","net","req","INSERT INTO networks","The area is cached in SQLite and the newest 100 areas are kept. If a later download fails, the cached copy is used and flagged as stale.","lib/network.mjs:118-120"],
  ["srv","srv","self","routeOnGraph(network, start, end)","The graph engine in public/routing.js, shared with the offline browser, moves each tap onto the nearest walkable path and finds the lowest-cost way between them. If the paths look disconnected it looks again over wider areas.","public/routing.js:55 · lib/network.mjs:26 · server.mjs:574-583"],
  ["srv","you","res","200 {points, distance, trails}","The snapped line comes back. Your anchors stay in the draft, so you can drag them later.","public/routing.js:91 · server.mjs:584"],
  ["you","you","self","calculate() in route-edit.js","No mapped path near a tap: that leg becomes a dashed straight line and is reported, never hidden. Paths that do not connect: you see the error and your draft is unchanged. Server unreachable: the same engine routes on a walking network saved with an offline map.","public/route-edit.js:79-97 · public/app.js:224 · public/offline-network.js:33"]
 ]}
,

/*2. Save a route
  public/app.js:936-941 (put(): PUT routes/:id with createId on a first save, baseUpdatedAt afterwards)
  server.mjs:798-801 (route match), :821 (validateDocument), :826-830 (existing row; keepRouting, checkNewGaps), :846-853 (409 on a
    changed version), :855-860 (BEGIN IMMEDIATE; INSERT INTO documents … ON CONFLICT DO UPDATE; routeEdits.add; COMMIT),
    :862 (terrain.prefetch, wantSoon), :863 (200 doc)
  lib/geo.mjs:30-33 (checkRouting: anchors and legs must join), :62-99 (validateDocument)
  lib/permit-watch.mjs:19-24 (trigger changed_permit_watch: entryDate, permitEntry, trip, outAndBack, points)
  lib/terrain.mjs:166-171 (prefetch: only with lidar pods; POST /prefetch {tiles}, not awaited)*/
{ "id":"save", "label":"Save a route","desc":"One document write. The snapped path and its editable points are stored together.",
 "parts":["you","srv","db","lidar"],
 "steps":[
  ["you","srv","req","PUT /api/routes/:id","Saving sends the snapped path together with its editable anchors and legs. A first save carries a createId; later saves name the version you opened.","public/app.js:940 · server.mjs:798, 821"],
  ["srv","srv","self","validateDocument()","Name, coordinates, anchors and legs are checked. Every leg must still join its anchors, so the line and its edit points cannot drift apart.","lib/geo.mjs:30-33, 62 · server.mjs:821"],
  ["srv","db","req","SELECT … FROM documents WHERE id=?","The stored copy is read first.","server.mjs:826"],
  ["db","srv","res","stored version","If the route changed since you opened it, the server answers 409 with the current version and writes nothing.","server.mjs:852-853"],
  ["srv","db","req","INSERT … ON CONFLICT DO UPDATE","One transaction writes the route as JSON into routes.sqlite (name, path, anchors, legs, waypoints and a new updatedAt) and adds a line to its edit history.","server.mjs:855-860"],
  ["db","db","self","TRIGGER changed_permit_watch","If the entry date, permit entrance, trip type or path changed, a SQL trigger drops that route's permit watch. No alert fires for a plan you no longer have.","lib/permit-watch.mjs:19-24"],
  ["srv","lidar","req","POST /prefetch {tiles}","With the optional lidar tiler, the server asks it to warm 1 m terrain along the route. The save does not wait for it.","server.mjs:862 · lib/terrain.mjs:166-171","if LIDAR_URLS"],
  ["srv","you","res","200 {id, updatedAt, …}","The saved route comes back with its new version stamp, which the next save must name.","server.mjs:855, 863"]
 ]}
,

/*3. Open the 3D map
  public/terrain-tools.js:14 (TOPO / SATELLITE provider URLs), :148-165 (3D style: elevation through carve.js, raster base from the provider)
  public/carve.js:492-493 (rcdem:// protocol → terrainTileUrl), public/dem.js:29 (/api/terrain-tile/z/x/y.png?v=2)
  server.mjs:667-678 (terrain-tile route: patience 350 ms, stopgap headers, max-age 2 / 5 s or 30 days), :111, :127 (map-cache.sqlite, LIDAR_URLS)
  lib/terrain.mjs:69-74 (fromLidar GET /terrain/z/x/y.png, x-lidar), :88-113 (tileInfo: RAM cache, stand-in), :133-150 (loadTile),
    :153-160 (renderTile worker), :177-187 (model(): store.get, fetch s3.amazonaws.com/elevation-tiles-prod/terrarium, store.put)
  lib/terrain-worker.mjs:6-12 (decode, enlarge, mend), lib/tilecache.mjs:21-26 (TileStore, monthly max age)
  public/sw.js:18-20 (USGS / Esri tile requests recognised), :119-130 (saved tile first, else fetch, else cut from a saved parent)
  Left out: the service worker in front of the elevation tile (sw.js:22 returns before the terrain match when the URL has a
  query, and the map asks with ?v=2), NAIP imagery and the vector basemap.*/
{ "id":"3d", "label":"Open the 3D map","desc":"Elevation comes through your server and is cached there. The picture draped over it goes from your browser straight to the map provider.",
 "parts":["you","sw","srv","mc","lidar","elev","tiles"],
 "steps":[
  ["you","srv","req","GET /api/terrain-tile/z/x/y.png","Turning on 3D makes the map ask your server for elevation tiles for the ground in view.","public/dem.js:29 · public/carve.js:492 · server.mjs:667"],
  ["srv","lidar","req","GET /terrain/z/x/y.png","With the optional lidar tiler, close zooms are cut from 1 m lidar. If that takes longer than 350 ms the server answers with a stand-in and keeps cutting.","lib/terrain.mjs:69-73, 88-113, 133-139","if LIDAR_URLS · z ≥ 10"],
  ["lidar","srv","res","PNG · x-lidar: full | partial | none","The tiler says whether lidar covers all, part or none of the tile.","lib/terrain.mjs:65, 150"],
  ["srv","mc","req","terrain_tiles: get z/x/y","Without lidar the global elevation model is used. The server looks first in map-cache.sqlite, which is kept apart from your library.","lib/terrain.mjs:177-181 · server.mjs:111, 127","no lidar"],
  ["srv","elev","req","GET …/terrarium/z/x/y.png","Only on a miss does the tile coordinate go to the public Terrarium elevation tiles on AWS.","lib/terrain.mjs:184","miss"],
  ["elev","srv","res","256 px PNG","Heights arrive encoded as colour.","lib/terrain.mjs:184-185"],
  ["srv","mc","req","store.put(z/x/y)","The tile is stored the moment it arrives and refreshed monthly, so the provider is not asked for it again.","lib/terrain.mjs:186 · lib/tilecache.mjs:21-26"],
  ["srv","srv","self","renderTile() in a worker","A worker thread mends gaps and impossible spikes in the heights, off the HTTP loop.","lib/terrain.mjs:153-160 · lib/terrain-worker.mjs:6-12"],
  ["srv","you","res","200 image/png","Your browser gets the tile with a long cache lifetime. A stand-in is marked X-Terrain-Stopgap and asked for again in 2 to 5 seconds.","server.mjs:669-678"],
  ["you","sw","req","GET USGSTopo tile z/y/x","Base map tiles are different: your browser asks for them, not your server. The service worker sees the request first, and a tile saved in an offline map answers at once.","public/terrain-tools.js:14, 165 · public/sw.js:18-20, 121-123"],
  ["sw","tiles","req","fetch(tile)","Otherwise it goes straight to the map provider (USGS, or Esri for satellite), which sees the tile coordinates.","public/sw.js:124-125"],
  ["tiles","sw","res","tile image","The provider answers the browser directly.","public/sw.js:79-90"],
  ["sw","you","res","tile","If the provider cannot be reached, the service worker cuts the tile from a saved parent tile instead.","public/sw.js:28-32, 126-130"]
 ]}
,

/*4. Check permits and live availability
  public/app.js:1362-1369 (permit-check, debounced 900 ms), public/permits.js:54 (permitQuery fields)
  server.mjs:707-711 (/api/permit-check → permitCheck with wilderness, recgov, permits.nearby), :117, :121 (RIDB export and wilderness
    files on disk), lib/permits.mjs:62-115 (permitCheck → {items, entry, choices, …}), lib/ridb-live.mjs:161-174 (nearby reads the export)
  public/permits.js:6-10 (supported permit ids; liveMonth, kept 5 minutes), server.mjs:30 (PERMIT_AVAILABILITY=on), :698-700
  lib/permit-availability.mjs:9 (FRESH 15 min, BACKOFF 30 min), :41-45 (disabled → null; shared months cache), :57 (permitinyo …
    availabilityv2), :28 (permitcontent, entrance names kept a day), :69-71 (value / backoff)
  ios/RouteCrafter/RouteCrafterApp.swift:28-37 (register for pushes at launch), ios/RouteCrafter/Models.swift:607-639 (POST push-token),
    server.mjs:702, lib/permit-watch.mjs:37-41 (setToken)
  public/permits.js:39-46, :162 (syncFullWatch when remaining is 0), server.mjs:703-705, lib/permit-watch.mjs:43-55 (watch → INSERT INTO permit_watches)
  server.mjs:110 (permitWatcher.start), lib/permit-watch.mjs:103 (every 15 min), :65-73 (check through availability.month, fresh only),
    :78-89 (message; apns.send), :95 (INSERT OR IGNORE INTO permit_deliveries), :75 (cleared once full again)
  lib/push.mjs:8 (api.push.apple.com / sandbox), :42 (POST /3/device/:token), :16-19 (off without APNs settings)
  ios/RouteCrafter/Guide.swift:97 (a tap opens the permitBooking link)*/
{ "id":"permits", "label":"Check permits","desc":"Which permits a route needs is worked out on your server. Live spots and opening alerts are optional extras.",
 "parts":["you","srv","db","rec","apns","phone"],
 "steps":[
  ["you","srv","req","POST /api/permit-check","When a route changes, the web app sends its points, day or overnight, and the entry date to your server.","public/app.js:1366 · server.mjs:707"],
  ["srv","srv","self","permitCheck()","Your server matches the route against wilderness boundaries and the Recreation.gov export on its own disk. The route is not sent anywhere.","server.mjs:117-121, 710-711 · lib/permits.mjs:62"],
  ["srv","you","res","200 {items, entry, choices}","The permit card shows what you need and which entrances are near your start.","lib/permits.mjs:115"],
  ["you","srv","req","GET /api/permit-availability","For Inyo and Mt. Whitney permits the card asks for live spots in the entry month. The page keeps each answer for 5 minutes.","public/permits.js:6-10 · server.mjs:698"],
  ["srv","srv","self","months cache · 15 min","Off unless PERMIT_AVAILABILITY=on, and the answer is then empty. When on, everyone on this server shares one cached answer per permit and month for 15 minutes.","server.mjs:30 · lib/permit-availability.mjs:9, 41-45"],
  ["srv","rec","req","GET …/permitinyo/:id/availabilityv2","Only when that cache is stale does one read-only request go to www.recreation.gov, with the permit id and the month. It never books, and backs off for 30 minutes after an error.","lib/permit-availability.mjs:57, 69-71","stale"],
  ["rec","srv","res","quota per entrance and day","Remaining and total spots for each entrance and date.","lib/permit-availability.mjs:62-68"],
  ["srv","you","res","200 {checkedAt, entrances}","The card shows spots left, with the time they were checked.","server.mjs:698-700"],
  ["phone","srv","req","POST /api/push-token {token, env}","Separately, the iPhone app sends its push address to your server each time it launches.","ios/RouteCrafter/RouteCrafterApp.swift:28-37 · ios/RouteCrafter/Models.swift:639 · server.mjs:702"],
  ["you","srv","req","PUT /api/permit-watch","If a saved route's entry date shows as full, the card arms a watch for that route, entrance and date.","public/permits.js:39-46, 162 · server.mjs:703"],
  ["srv","db","req","INSERT INTO permit_watches","The server checks that the date is still full, then stores the watch beside your library.","lib/permit-watch.mjs:43-55"],
  ["srv","you","res","200 {ok, watching}","The card shows a bell when an opening would reach a phone.","server.mjs:705 · lib/permit-watch.mjs:57-60 · public/permits.js:162"],
  ["srv","srv","self","PermitWatcher.check()","A background checker wakes on your server every 15 minutes.","server.mjs:110 · lib/permit-watch.mjs:65, 103","every 15 min"],
  ["srv","rec","req","GET …/availabilityv2","It reads each watched month through the same shared 15-minute cache, and acts only on a fresh answer.","lib/permit-watch.mjs:70-74"],
  ["rec","srv","res","remaining > 0","A spot has opened: a cancellation or a release.","lib/permit-watch.mjs:74, 78"],
  ["srv","apns","req","POST /3/device/:token","The server sends one alert through Apple Push with the entrance, the spots left and a booking link. Without your APNs key nothing is sent.","lib/permit-watch.mjs:78-89 · lib/push.mjs:8, 42"],
  ["srv","db","req","INSERT INTO permit_deliveries","Once Apple accepts it, the delivery is recorded. Each phone hears once per opening, and again only after the date has filled up once more.","lib/permit-watch.mjs:77, 95"],
  ["apns","phone","req","alert: Permit open …","Apple delivers it to your iPhone. Tapping it opens the Recreation.gov booking page.","ios/RouteCrafter/Guide.swift:97"]
 ]}
,

/*5. Record and sync a hike from the iPhone
  ios/RouteCrafter/Recorder.swift:265-273 (saveActive: the active recording written to the device, at most every 15 s, atomically)
  ios/RouteCrafter/Models.swift:760-795 (finished(): pendingUploadServer; "Hike saved. Uploads when connected."),
    :797-801 (retryFinishedUploads), :323, :725 (called again after a Watch import and after each sync),
    :803-848 (upload(): GET session and account check, PUT activities/<hike.id>, then synced.insert + persist)
  server.mjs:483 (/api/session), :798-801 (activities route), :821-823 (validate; recordedBy must match), :826 (existing row),
    :843-844 (a stable recording id creates once; a retry gets the stored copy), :855-858 (INSERT INTO documents), :863
  Left out: POST /api/suggest-name for hikes recorded without a planned route (Models.swift:484-493), the Apple Watch track
  hand-off and Apple Health import.*/
{ "id":"record", "label":"Record and sync a hike","desc":"The iPhone records on its own. Uploading is safe to repeat, and a failed upload never deletes a recording.",
 "parts":[["you","iPhone app"],"srv","db"],
 "steps":[
  ["you","you","self","Recorder.saveActive()","While you hike, the iPhone records GPS on the device and writes the track to its own storage at most every 15 seconds. No connection is needed.","ios/RouteCrafter/Recorder.swift:265-273"],
  ["you","you","self","finished(hike)","Finish keeps the hike on the phone, marked as waiting to upload to this server.","ios/RouteCrafter/Models.swift:760-795"],
  ["you","srv","req","GET /api/session","Before uploading, the app confirms that the account signed in now is the one that recorded the hike.","ios/RouteCrafter/Models.swift:803-812 · server.mjs:483"],
  ["srv","you","res","200 {user}","A different account stops here and nothing is uploaded.","ios/RouteCrafter/Models.swift:808-812"],
  ["you","srv","req","PUT /api/activities/:id","The whole track is uploaded under the hike's own stable id, so sending it twice can never make two hikes.","ios/RouteCrafter/Models.swift:826 · server.mjs:798, 821"],
  ["srv","db","req","SELECT … WHERE owner=? AND id=?","The server looks for that id. If the hike is already there, as after a lost reply, it returns the stored copy and overwrites nothing.","server.mjs:826, 843-844"],
  ["srv","db","req","INSERT INTO documents","A new hike is written to routes.sqlite as an activity, separate from planned routes.","server.mjs:855-858","new id"],
  ["srv","you","res","200 {id, updatedAt}","The server confirms with its version stamp.","server.mjs:863"],
  ["you","you","self","synced.insert(id); persist()","Only now does the phone mark the hike as uploaded. It keeps its own copy.","ios/RouteCrafter/Models.swift:844-848"],
  ["you","you","self","retryFinishedUploads()","If any step failed, the hike stays on the phone as “Hike saved. Uploads when connected.” and is tried again after each sync. A failed upload never deletes a recording.","ios/RouteCrafter/Models.swift:725, 777, 797-801"]
 ]}
,

/*6. Share a link
  public/tools.js:50 (POST shares; link is origin + /share.html# + token), server.mjs:552
  lib/shares.mjs:14-24 (create: scope item or folder, randomBytes(32), SHA-256 hash stored, 30-day expiry, token returned once)
  public/share.js:2 (token from location.hash), :3 (USGS topo tiles), :5 (GET /api/shared with Authorization: Bearer)
  server.mjs:441-447 (/api/shared: find → 401; GET documents; POST contribute; anything else 405)
  lib/shares.mjs:26 (find: hash and expires), :27 (documents: one item, or one folder, of that owner), :4 (forLink strips
    planning lines, editedBy and who drew each leg), :30-31 (forgetItem, revoke)*/
{ "id":"share", "label":"Share a link","desc":"A share is a random token that opens one item or one folder, and nothing else.",
 "parts":["you",["friend","share.html"],"srv","db","tiles"],
 "steps":[
  ["you","srv","req","POST /api/shares {scope, permission}","You choose one item or one folder to share: view-only, or contribute for a folder.","public/tools.js:50 · server.mjs:552"],
  ["srv","srv","self","randomBytes(32) → SHA-256","The server makes a random 64-character token and hashes it.","lib/shares.mjs:21-22"],
  ["srv","db","req","INSERT INTO shares (hash, scope, …)","Only the hash is stored, with the scope and a 30-day expiry. The token itself is never written down.","lib/shares.mjs:22"],
  ["srv","you","res","200 {token, expires}","The token is returned once. The web app builds /share.html#token and copies it for you. The part after # stays in the browser.","lib/shares.mjs:23 · public/tools.js:50"],
  ["friend","srv","req","GET /share.html","The recipient opens the link. The page loads like any static file, and the token is not part of this request.","server.mjs:870-876"],
  ["friend","srv","req","GET /api/shared · Bearer token","The page reads the token from the URL fragment and sends it as a Bearer header to the one endpoint that accepts share tokens.","public/share.js:2, 5 · server.mjs:441-442"],
  ["srv","db","req","SELECT … shares WHERE hash=? AND expires>?","The server hashes what it received and looks for a live share. No match, expired or revoked: 401.","lib/shares.mjs:26 · server.mjs:443"],
  ["srv","db","req","SELECT … documents WHERE kind=? AND id=?","It reads only what the grant names: that one item, or the items in that one folder, from that one person's library.","lib/shares.mjs:27"],
  ["srv","friend","res","200 {scope, permission, documents}","The recipient gets those documents with planning lines and members' logins removed. Editing and deleting are refused. Revoking the share or deleting the item ends the link.","lib/shares.mjs:4, 30-31 · server.mjs:444-446"],
  ["friend","tiles","req","GET USGSTopo tile z/y/x","The share page's base map comes straight from USGS to the recipient's browser.","public/share.js:3"]
 ]}
,

/*7. Weather for a point
  public/shell.js:50-55 (pointWeather: GET elevation-weather?lat&lng&elevationMeters[&time]; savedForecast when the server is unreachable)
  server.mjs:341 (createElevationWeather), :689-692 (GET /api/elevation-weather)
  lib/elevation-weather.mjs:21-24 (nwsSeries: nwsPoint, then /gridpoints/…, kept 45 min), :47-51 (0.05° cells; NWS first, Open-Meteo otherwise),
    :65, :78 (elevation and lapse-rate adjustment), :82 (answer)
  lib/weather.mjs:11 (api.weather.gov/points/lat,lng to three decimals, kept a day), lib/external.mjs:19 (NWS contact in the User-Agent)
  Left out: historical monthly averages for past or far-future times (archive-api.open-meteo.com).*/
{ "id":"weather", "label":"Weather for a point","desc":"Your server asks the National Weather Service for the forecast cell, then adjusts it to the height of your point.",
 "parts":["you","srv","nws"],
 "steps":[
  ["you","srv","req","GET /api/elevation-weather?lat&lng","Open a point and the web app asks your server for the forecast there, at that point's elevation.","public/shell.js:50-53 · server.mjs:689"],
  ["srv","nws","req","GET /points/{lat,lng}","Coordinates rounded to three decimals go to api.weather.gov, with your NWS_CONTACT in the User-Agent. The answer is kept for a day.","lib/weather.mjs:11 · lib/external.mjs:19"],
  ["nws","srv","res","forecastGridData URL","The service names the forecast grid cell for that place.","lib/elevation-weather.mjs:22-23"],
  ["srv","nws","req","GET /gridpoints/{office}/{x,y}","The hourly grid for that cell is fetched and kept for 45 minutes.","lib/elevation-weather.mjs:24"],
  ["nws","srv","res","hourly grid + cell elevation","Temperature, wind, sky cover and chance of precipitation, with the cell's own elevation.","lib/elevation-weather.mjs:25-32"],
  ["srv","srv","self","downscale(lapse × Δ elevation)","The forecast is adjusted from the cell's elevation to your point's. Outside NWS coverage the server asks Open-Meteo instead, with coordinates rounded to 0.05°.","lib/elevation-weather.mjs:47-51, 65, 78"],
  ["srv","you","res","200 {periods, elevationMeters}","Up to four periods come back, each with its source.","lib/elevation-weather.mjs:70-82"],
  ["you","you","self","savedForecast()","With no connection, the same panel reads the forecast snapshot saved with an offline map.","public/shell.js:54"]
 ]}
,
];
const STEP_MS=1700,DRAW_MS=650;
const svg=$('seq'),headSvg=$('seq-head'),heads=$('heads'),stage=$('stage'),scroller=$('scroller'),caption=$('caption'),count=$('count'),playBtn=$('b-play'),playIcon=$('i-play');
const el=(name,attrs={},parent)=>{const n=document.createElementNS(NS,name);for(const k in attrs)n.setAttribute(k,attrs[k]);parent?.append(n);return n;};
let flow=null,steps=[],bars=[],dot=null,shown=0,playing=false,userPaused=false,inView=false,timer=0,raf=0;

function build(){
  if(compact.matches){
    svg.replaceChildren(); headSvg.replaceChildren();
    steps=[]; bars=[]; dot=null;
    return;
  }
  const parts=flow.parts.map(p=>Array.isArray(p)?{id:p[0],...PARTS[p[0]],sub:p[1]}:{id:p,...PARTS[p]});
  const n=parts.length,avail=scroller.clientWidth-parseFloat(getComputedStyle(scroller).paddingLeft)*2;
  const narrow=avail<640,minCol=narrow?122:138,colW=Math.max(minCol,Math.min(196,avail/n)),W0=colW*n;
  const xOf=Object.fromEntries(parts.map((p,i)=>[p.id,colW*(i+.5)]));
  const HEAD=46,TOP=1,ROW=46,SELF=52,BW=5;
  svg.replaceChildren();headSvg.replaceChildren();
  el('title',{id:'seq-title'},svg).textContent=`Sequence diagram: ${flow.label}. ${flow.steps.length} steps between ${parts.map(p=>p.name).join(', ')}.`;
  const gLife=el('g',{},svg),gBars=el('g',{},svg),gSteps=el('g',{},svg);
  // Rows
  let y=40;const ys=[];
  for(const s of flow.steps){const self=s[2]==='self';if(self)y+=4;ys.push(y);y+=self?SELF:ROW;}
  const H=y-6;
  // Lifelines and headers
  const hw=Math.min(colW-12,150);
  for(const p of parts){const x=xOf[p.id];
    el('line',{class:'ll',x1:x,y1:0,x2:x,y2:H-4},gLife);
    el('rect',{class:'hd '+p.kind,x:x-hw/2,y:TOP,width:hw,height:HEAD,rx:12},headSvg);
    el('text',{class:'hn',x,y:TOP+20},headSvg).textContent=p.name;
    el('text',{class:'hs',x,y:TOP+35},headSvg).textContent=p.sub;}
  // Activation bars: a request's callee is active until its response; otherwise while it keeps acting.
  bars=[];const taken=new Set();
  flow.steps.forEach((s,i)=>{const [f,t,k]=s;let end=i,on=t;
    if(k==='req'){let j=flow.steps.findIndex((r,q)=>q>i&&r[2]==='res'&&r[0]===t&&r[1]===f&&!taken.has(q));
      // A reply only closes this call if the caller has not started another call to the same callee in between.
      if(j>-1&&flow.steps.slice(i+1,j).some(r=>r[2]==='req'&&r[0]===f&&r[1]===t))j=-1;
      if(j>-1){taken.add(j);end=j;}}
    else if(k==='self')on=f;else return;
    // ...and stays active while it goes on calling others and hearing back from them.
    if(end===i||k==='self')while(end+1<flow.steps.length&&((flow.steps[end+1][0]===on&&flow.steps[end+1][2]!=='res')||(flow.steps[end+1][1]===on&&flow.steps[end+1][2]==='res')))end++;
    const y1=ys[i]-(k==='self'?12:7),y2=ys[end]+(flow.steps[end][2]==='self'?14:7);
    bars.push({start:i,end,y1,y2,ys:ys.slice(i,end+1),node:el('rect',{class:'bar',x:xOf[on]-BW,y:y1,width:BW*2,height:y2-y1,rx:3},gBars)});});
  // Steps
  steps=flow.steps.map((s,i)=>{const [f,t,k,label,,,guard]=s,g=el('g',{class:'step'},gSteps),yy=ys[i];let d,mid,head,left=false,lo=0,hi=0;
    if(k==='self'){const x=xOf[f];left=parts.at(-1).id===f&&n>2;const sgn=left?-1:1,x0=x+sgn*BW,x1=x+sgn*34;
      d=`M${x0} ${yy-9}H${x1-sgn*8}Q${x1} ${yy-9} ${x1} ${yy-1}V${yy+1}Q${x1} ${yy+9} ${x1-sgn*8} ${yy+9}H${x0+sgn*2}`;
      head={x:x0+sgn*1,y:yy+9,dir:-sgn};mid=x1+sgn*10;}
    else{const dir=xOf[t]>xOf[f]?1:-1,x0=xOf[f]+dir*BW,x1=xOf[t]-dir*BW;d=`M${x0} ${yy}H${x1-dir*2}`;head={x:x1,y:yy,dir};mid=(x0+x1)/2;lo=Math.min(x0,x1);hi=Math.max(x0,x1);}
    const path=el('path',{class:'m',d},g),len=path.getTotalLength();
    if(k==='res'){const reps=Math.ceil(len/11);path.style.strokeDasharray=Array(reps).fill('6 5').join(' ')+` 0 ${len+12}`;path.style.setProperty('--off',reps*11);}
    else{path.style.strokeDasharray=`${len} ${len}`;path.style.setProperty('--off',len);}
    const a=head.dir;el('path',{class:'ah'+(k==='res'?' open':''),d:`M${head.x-a*9} ${head.y-4.500}L${head.x} ${head.y}L${head.x-a*9} ${head.y+4.500}${k==='res'?'':'Z'}`},g);
    // Label: number badge, optional guard, the call.
    const lg=el('g',{class:'lg'},g),bg=el('rect',{class:'lbg',rx:6},lg),badge=el('circle',{class:'bd',r:8.500},lg),num=el('text',{class:'bn'},lg),text=el('text',{class:'lb'},lg);
    num.textContent=i+1;
    if(guard){const ts=el('tspan',{class:'g'},text);ts.textContent='['+guard+'] ';}
    text.append(document.createTextNode(label));
    return {g,path,k,mid,left,lo,hi,yy,bg,badge,num,text,self:k==='self'};});
  // Measure and place labels (kept inside the drawing; the drawing grows when a self-call label needs room).
  let minX=0,maxX=W0;
  for(const s of steps){const w=s.text.getComputedTextLength(),total=w+24;let x0;
    if(s.self)x0=s.left?s.mid-total:s.mid;
    // Centred on its arrow when it fits between the two lifelines; otherwise it starts just clear of the left one.
    else x0=Math.max(4,Math.min(W0-total-4,total<=s.hi-s.lo-14?s.mid-total/2:s.lo+7));
    const ty=s.self?s.yy+4:s.yy-9;
    s.text.setAttribute('x',x0+22);s.text.setAttribute('y',ty);
    s.badge.setAttribute('cx',x0+9);s.badge.setAttribute('cy',ty-4);s.num.setAttribute('x',x0+9);s.num.setAttribute('y',ty-.5);
    s.bg.setAttribute('x',x0-3);s.bg.setAttribute('y',ty-15);s.bg.setAttribute('width',total+6);s.bg.setAttribute('height',21);
    s.x0=x0;s.x1=x0+total;minX=Math.min(minX,x0-8);maxX=Math.max(maxX,x0+total+8);}
  const W=maxX-minX;
  svg.setAttribute('viewBox',`${minX} 0 ${W} ${H}`);svg.setAttribute('width',W);svg.setAttribute('height',H);svg.style.minWidth=W+'px';
  svg.dataset.minx=minX;
  headSvg.setAttribute('viewBox',`${minX} 0 ${W} ${TOP+HEAD+1}`);headSvg.setAttribute('width',W);headSvg.setAttribute('height',TOP+HEAD+1);headSvg.style.minWidth=W+'px';heads.scrollLeft=0;
  dot=el('g',{class:'dot'},svg);el('circle',{class:'halo',r:9},dot);el('circle',{class:'core',r:4},dot);
}

function runDot(path){
  cancelAnimationFrame(raf);if(!dot)return;
  if(reduced.matches||!path){dot.style.opacity=0;return;}
  const len=path.getTotalLength(),t0=performance.now();dot.style.opacity=1;
  const frame=now=>{const t=Math.min(1,(now-t0)/DRAW_MS),e=t<.5?4*t*t*t:1-Math.pow(-2*t+2,3)/2,p=path.getPointAtLength(len*e);
    dot.setAttribute('transform',`translate(${p.x} ${p.y})`);
    if(t<1)raf=requestAnimationFrame(frame);else{dot.style.transition='opacity .4s ease';dot.style.opacity=0;}};
  dot.style.transition='none';raf=requestAnimationFrame(frame);
}

function render(announce=true){
  const total=flow.steps.length;
  $('b-prev').disabled = compact.matches && shown <= 1;
  $('b-next').disabled = compact.matches && shown >= total;
  steps.forEach((s,i)=>{s.g.classList.toggle('on',i<shown);s.g.classList.toggle('cur',i===shown-1);});
  for(const b of bars){const last=Math.min(shown-1,b.end),full=b.y2-b.y1;
    const reach=shown<=b.start?0:last>=b.end?full:b.ys[last-b.start]+7-b.y1;
    b.node.style.transform=`scaleY(${Math.max(0,reach/full).toFixed(4)})`;}
  count.textContent=`${shown} / ${total}`;
  stage.dataset.shown=shown;stage.dataset.total=total;stage.dataset.flow=flow.id;
  stage.dataset.state=playing?'playing':shown>=total?'done':'paused';
  const done=shown>=total&&!playing;
  playBtn.setAttribute('aria-label',playing?'Pause':done?'Replay':'Play');
  playIcon.setAttribute('d',playing?'M7 5h4v14H7zM13 5h4v14h-4z':done?'M12 5V2L7 6l5 4V7a5 5 0 1 1-5 5H5a7 7 0 1 0 7-7z':'M8 5v14l11-7z');
  if(announce){
    const s=flow.steps[shown-1];caption.replaceChildren();
    const p=document.createElement('p');
    if(s && compact.matches){
      const [from,to,kind,label,detail,source,guard]=s;
      const heading=document.createElement('strong'), call=document.createElement('code'), ref=document.createElement('span');
      heading.textContent=PARTS[from].name+(from===to?'':(' → '+PARTS[to].name));
      call.textContent=(guard?'['+guard+'] ':'')+label;
      ref.className='src'; ref.textContent=source;
      p.append(heading,call,document.createTextNode(detail),ref);
      caption.setAttribute('aria-label','Step '+shown+' of '+total);
    }else if(s){p.textContent=`${shown}. ${s[4]}`;const src=document.createElement('span');src.className='src';src.textContent=s[5];p.append(src);}
    else p.textContent=flow.desc;
    caption.append(p);
  }
  // Keep the current call in view when the diagram scrolls sideways.
  const cur=steps[shown-1];
  if(scroller.scrollWidth>scroller.clientWidth+2){
    const minX=Number(svg.dataset.minx)||0,pad=parseFloat(getComputedStyle(scroller).paddingLeft);
    const centre=cur?(cur.self?(cur.x0+cur.x1)/2:cur.mid)-minX+pad:0;
    scroller.scrollTo({left:Math.max(0,centre-scroller.clientWidth/2),behavior:reduced.matches?'auto':'smooth'});
  }
}

// While it plays, keep the current call above the caption dock (never against a scroll you just made).
let lastUserScroll=0;
for(const type of ['wheel','touchmove','keydown'])addEventListener(type,()=>{lastUserScroll=performance.now();},{passive:true});
function follow(){
  const cur=steps[shown-1];if(!playing||!cur||performance.now()-Math.max(lastUserScroll,window.rcJumpAt||0)<3500)return;
  const box=svg.getBoundingClientRect(),row=box.top+cur.yy,floor=$('dock').getBoundingClientRect().top-34,ceil=heads.getBoundingClientRect().bottom+30;
  const by=row>floor?row-floor+40:row<ceil?row-ceil-40:0;
  // Only ever a nudge: if the call is far away, you have gone to read something else.
  if(by&&Math.abs(by)<240)scrollBy({top:by,behavior:reduced.matches?'auto':'smooth'});
}
function setShown(n,animate=true){
  const forward=n===shown+1;shown=Math.max(compact.matches?1:0,Math.min(flow.steps.length,n));render();
  runDot(!compact.matches&&animate&&forward&&shown?steps[shown-1].path:null);follow();
}
function stop(){playing=false;clearTimeout(timer);}
function tick(){
  clearTimeout(timer);if(!playing)return;
  if(shown>=steps.length){playing=false;render(false);return;}
  setShown(shown+1);
  timer=setTimeout(tick,STEP_MS);
}
function play(){if(shown>=steps.length)shown=0;playing=true;tick();}
function pause(){stop();render(false);}

function choose(id,autoplay=true){
  stop();flow=FLOWS.find(f=>f.id===id)||FLOWS[0];
  for(const b of $('flows').children)b.setAttribute('aria-pressed',String(b.dataset.flow===flow.id));
  $('flow-desc').textContent=flow.desc;
  build();shown=0;scroller.scrollLeft=0;
  if(compact.matches||reduced.matches){setShown(1,false);return;}
  render();
  if(autoplay&&inView){userPaused=false;play();}
}

// The buttons are already in the page, so the keyboard reaches them before this file loads.
for(const f of FLOWS){let b=$('flows').querySelector('[data-flow="'+f.id+'"]');
  if(!b){b=document.createElement('button');b.type='button';b.className='pill';b.dataset.flow=f.id;b.textContent=f.label;b.setAttribute('aria-pressed','false');$('flows').append(b);}
  b.addEventListener('click',()=>{
    // Bring the diagram up if most of it is below the fold, then play.
    const top=stage.getBoundingClientRect().top;if(top>innerHeight*.45||top<-40)scrollBy({top:$('flows').getBoundingClientRect().top-12,behavior:reduced.matches?'auto':'smooth'});
    inView=true;choose(f.id);});}
playBtn.addEventListener('click',()=>{if(playing){userPaused=true;pause();}else{userPaused=false;play();}});
$('b-prev').addEventListener('click',()=>{userPaused=true;stop();setShown(shown-1,false);});
$('b-next').addEventListener('click',()=>{userPaused=true;stop();setShown(shown+1);});
scroller.addEventListener('scroll',()=>{heads.scrollLeft=scroller.scrollLeft;},{passive:true});
scroller.addEventListener('keydown',e=>{
  if(e.key==='ArrowRight'){e.preventDefault();$('b-next').click();}
  else if(e.key==='ArrowLeft'){e.preventDefault();$('b-prev').click();}
  else if(e.key===' '){e.preventDefault();playBtn.click();}
});

// A button pressed while this file was loading is played now.
const pending=$('flows').dataset.pending;delete $('flows').dataset.pending;window.rcTourReady=true;
if(pending){inView=true;choose(pending);}else choose(FLOWS[0].id,false);
reduced.addEventListener('change',()=>{if(reduced.matches)pause();});
// Autoplay when scrolled into view; pause when it leaves (unless you paused or it finished).
if('IntersectionObserver' in window){
  new IntersectionObserver(es=>{for(const e of es){inView=e.isIntersecting;
    if(compact.matches||reduced.matches)continue;
    if(inView&&!playing&&!userPaused&&shown<steps.length)play();
    else if(!inView&&playing)pause();}},{rootMargin:'-90px 0px -90px 0px'}).observe(stage);
}
let resizeTimer=0,lastWidth=scroller.clientWidth;
addEventListener('resize',()=>{clearTimeout(resizeTimer);resizeTimer=setTimeout(()=>{
  if(scroller.clientWidth===lastWidth)return;lastWidth=scroller.clientWidth;
  const was=playing;stop();build();setShown(shown,false);if(was&&!compact.matches&&!reduced.matches)play();},150);});
