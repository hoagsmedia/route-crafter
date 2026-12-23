const VERSION='route-crafter-shell-v529';
// Reuse the former glyph/sprite cache so labels saved alongside older offline packs survive the upgrade.
const RUNTIME='route-crafter-map-assets-v1',MAX_TILES=384,MAX_BYTES=512*1024;
const SHELL=['/','/style.css','/dark.css','/app.js','/content-list.js','/reachability.js','/geo.js','/routing.js','/route-edit.js','/route-display.js','/route-merge.js','/permits.js','/hold.js','/dem.js','/temperature.js','/temperature-scale.js','/forecast-snapshot.js','/offline-forecast.js','/schedule.js','/schedule-editor.js','/date-picker.js','/zones/tz.js','/devices.js','/bridge.js','/tips.js','/whats-new.js','/structures3d.js','/carve.js','/ask.js','/gestures.js','/shell.js','/search-suggest.js','/device.js','/control-state.js','/keys.js','/crossings.js','/steepness.js','/recgov.js','/water.js','/basemap.js','/contour-cache.js','/lmap.js','/packs.js','/account.js','/account-link.js','/nav.js','/trim.js','/playback.js','/units.js','/tools.js','/bookmark-icons.js','/poi.js','/poi-info.js','/pace.js','/pin-depth.js','/ground-markers.js','/bookmark-pins.js','/bookmark-sync.js','/loupe.js','/keyboard.js','/terrain-tools.js','/terrain-strokes.js','/season.js','/season-window.js','/snow.js','/sun-dial.js','/sun-position.js','/sunlight.js','/contour-style.js','/terrain-contours.js','/offline.js','/offline-network.js','/interchange.js','/live-group.js','/live-group-core.js','/live-group-guide.js','/point-menu.js','/qr.js','/icon.svg','/manifest.webmanifest','/maplibre/maplibre-gl.mjs','/maplibre/maplibre-gl-worker.mjs','/maplibre/maplibre-gl.css','/protomaps/index.js','/contour/index.mjs'];
self.addEventListener('install',event=>event.waitUntil(caches.open(VERSION).then(c=>c.addAll(SHELL.map(path=>new Request(new URL(path,self.location.origin),{redirect:'error'})))).then(()=>self.skipWaiting())));
self.addEventListener('activate',event=>event.waitUntil(caches.keys().then(keys=>Promise.all(keys.filter(k=>(k.startsWith('route-crafter-shell-')&&k!==VERSION)||k.startsWith('route-crafter-terrain-')||k==='route-crafter-tiles').map(k=>caches.delete(k)))).then(async()=>{await caches.open(RUNTIME).then(reserveRoom).catch(()=>{});await self.clients.claim();})));
// Network first so deploys show up immediately. Fall back to the cached shell when
// offline, and also when the proxy answers with an error page (service restarting),
// so the planner and its locally saved draft still open. A weak signal neither fails nor
// answers: after 4 s the cached copy opens and the download finishes in the background.
// ---- Offline map packs (packs.js) ----
// Saved tiles answer first, followed by the disposable provider cache. With no connection, a zoom beyond
// what was saved is cut from the nearest saved parent tile, and the online satellite (Esri, not storable) is replaced
// by saved NAIP aerial imagery for the same tile (or older packs' USGS imagery).
const TILES='route-crafter-tiles-v2',USGS='https://basemap.nationalmap.gov/arcgis/rest/services/';
const usgs=(service,z,x,y)=>`${USGS}${service}/MapServer/tile/${z}/${y}/${x}`,naip=(z,x,y)=>`${self.location.origin}/api/imagery-tile/${z}/${x}/${y}.webp`;
const urlOf=t=>t.kind==='naip'?naip:(z,x,y)=>usgs(t.service,z,x,y);
function tileRequest(url){let m=url.href.match(/^https:\/\/basemap\.nationalmap\.gov\/arcgis\/rest\/services\/(USGSTopo|USGSImageryOnly)\/MapServer\/tile\/(\d+)\/(\d+)\/(\d+)$/);
  if(m)return {kind:'image',service:m[1],z:+m[2],y:+m[3],x:+m[4]};
  m=url.href.match(/^https:\/\/server\.arcgisonline\.com\/ArcGIS\/rest\/services\/World_Imagery\/MapServer\/tile\/(\d+)\/(\d+)\/(\d+)$/);if(m)return {kind:'esri',service:'USGSImageryOnly',z:+m[1],y:+m[2],x:+m[3]};
  // Vector map tiles (Topo/Terrain, and the trail layer) from offline packs; label fonts and icons, kept after first use.
  // Elevation tiles are asked for with a version query (?v=2, dem.js); saved ones answer any version.
  if(url.origin===self.location.origin&&/^\/api\/terrain-tile\/\d+\/\d+\/\d+\.png$/.test(url.pathname))return {kind:'terrain'};
  if(url.origin!==self.location.origin||url.search)return null;
  if(/^\/api\/(basemap|trails)\/\d+\/\d+\/\d+\.mvt$/.test(url.pathname))return {kind:'vector'};
  if(/^\/api\/basemap-assets\/(?:fonts\/[^/]+\/\d+-\d+\.pbf|sprites\/v4\/(?:light|dark|white|grayscale|black)(?:@2x)?\.(?:json|png))$/.test(url.pathname))return {kind:'asset'};
  if(url.pathname==='/api/trails/outline.json')return {kind:'outline'};
  m=url.pathname.match(/^\/api\/imagery-tile\/(\d+)\/(\d+)\/(\d+)\.webp$/);if(m)return {kind:'naip',z:+m[1],x:+m[2],y:+m[3]};
  m=url.pathname.match(/^\/api\/terrain-tile\/(\d+)\/(\d+)\/(\d+)\.png$/);if(m)return {kind:'terrain'};return null;}
async function fromParent(t){const cache=await caches.open(TILES);
  const at=urlOf(t);for(let d=1;d<=4&&t.z-d>=0;d++){const hit=await cache.match(at(t.z-d,t.x>>d,t.y>>d));if(!hit)continue;
    try{const img=await createImageBitmap(await hit.blob()),f=2**d,size=img.width/f,canvas=new OffscreenCanvas(256,256),ctx=canvas.getContext('2d');ctx.imageSmoothingQuality='high';
      ctx.drawImage(img,(t.x%f)*size,(t.y%f)*size,size,size,0,0,256,256);const type=t.kind==='naip'?'image/png':'image/jpeg';return new Response(await canvas.convertToBlob({type,quality:.85}),{headers:{'Content-Type':type,'X-RC-Scaled':'1'}});}catch{return null;}}
  return null;}
// Terrain is elevation encoded in colour, so a closer zoom interpolates heights (not colours) from the saved parent.
async function terrainFromParent(url){const [,z,x,y]=url.pathname.match(/(\d+)\/(\d+)\/(\d+)\.png$/).map(Number),cache=await caches.open(TILES);
  for(let d=1;d<=3&&z-d>=0;d++){const hit=await cache.match(`${self.location.origin}/api/terrain-tile/${z-d}/${x>>d}/${y>>d}.png`);if(!hit)continue;
    try{const img=await createImageBitmap(await hit.blob(),{colorSpaceConversion:'none',premultiplyAlpha:'none'}),c=new OffscreenCanvas(256,256),ctx=c.getContext('2d',{willReadFrequently:true});ctx.drawImage(img,0,0);
      const src=ctx.getImageData(0,0,256,256).data,out=new ImageData(256,256),f=2**d,ox=(x%f)*256,oy=(y%f)*256,h=(i,j)=>{i=Math.min(255,Math.max(0,i));j=Math.min(255,Math.max(0,j));const k=(j*256+i)*4;return src[k]*256+src[k+1]+src[k+2]/256;};
      for(let j=0;j<256;j++)for(let i=0;i<256;i++){const sx=(ox+i+.5)/f-.5,sy=(oy+j+.5)/f-.5,x0=Math.floor(sx),y0=Math.floor(sy),fx=sx-x0,fy=sy-y0,v=h(x0,y0)*(1-fx)*(1-fy)+h(x0+1,y0)*fx*(1-fy)+h(x0,y0+1)*(1-fx)*fy+h(x0+1,y0+1)*fx*fy,k=(j*256+i)*4;
        out.data[k]=Math.floor(v/256);out.data[k+1]=Math.floor(v)%256;out.data[k+2]=Math.floor((v-Math.floor(v))*256);out.data[k+3]=255;}
      ctx.putImageData(out,0,0);return new Response(await c.convertToBlob({type:'image/png'}),{headers:{'Content-Type':'image/png','X-RC-Scaled':'1'}});}catch{return null;}}
  return null;}
// Only these provider responses enter disposable storage. Pack tiles always win and have their own lifetime.
function mapLifetime(response,kind,url){
  if(!response||response.redirected||response.headers.has('x-terrain-stopgap')||response.headers.has('x-rc-scaled'))return null;
  const type=response.headers.get('content-type')?.split(';')[0];
  const expected=kind==='asset'?(url.endsWith('.png')?'image/png':url.endsWith('.json')?'application/json':'application/x-protobuf'):
    {terrain:'image/png',naip:'image/webp',vector:'application/x-protobuf',outline:'application/json'}[kind];
  if(!(response.status===204&&kind==='vector')&&(response.status!==200||type!==expected))return null;
  const control=response.headers.get('cache-control')||'',date=Date.parse(response.headers.get('date'));
  const age=Number(control.match(/(?:^|,\s*)max-age=(\d+)/i)?.[1]);
  if(!age||!Number.isFinite(date)||/no-store|no-cache/i.test(control))return null;
  const fresh=date+Math.min(age,31536000)*1000;
  return {fresh,stale:fresh+Math.min(Number(control.match(/stale-while-revalidate=(\d+)/i)?.[1]||0),86400)*1000};
}
let writes=Promise.resolve(),room=0;
async function reserveRoom(cache){
  const keys=await cache.keys(),remove=keys.length>=MAX_TILES?keys.length-MAX_TILES+32:0;
  for(const old of keys.slice(0,remove))await cache.delete(old);
  room=MAX_TILES-keys.length+remove;
}
function storeTile(cache,key,response){
  // Serialize admission, including across simultaneous tile loads. Trim in batches to avoid a full scan per tile.
  writes=writes.then(async()=>{
    const blob=await response.blob();if(blob.size>MAX_BYTES)return;
    if(!room)await reserveRoom(cache);
    const headers=new Headers(response.headers);headers.delete('content-encoding');headers.delete('content-length');
    await cache.put(key,new Response(response.status===204?null:blob,{status:response.status,headers}));room--;
  }).catch(()=>{room=0;});
  return writes;
}
// MapLibre starts a new max-age timer when it receives a tile; pass on only the remaining freshness.
function cachedTile(hit,seconds){
  const headers=new Headers(hit.headers);headers.set('cache-control',headers.get('cache-control').replace(/max-age=\d+/i,'max-age='+seconds));
  return new Response(hit.body,{status:hit.status,headers});
}
const refreshing=new Map();
// A provider fault or a slow tile only asks the planner to check its own server. Never send tile URLs.
let lastHint=0;
async function fetchTile(event,options){
  const hint=()=>{
    if(event.request.signal?.aborted||Date.now()-lastHint<3000)return;
    lastHint=Date.now();
    event.waitUntil(self.clients.matchAll({type:'window'}).then(clients=>clients.forEach(c=>c.postMessage('server-check'))));
  };
  const slow=setTimeout(hint,8000);
  try{return await fetch(event.request,options);}
  catch(error){if(error.name!=='AbortError')hint();throw error;}
  finally{clearTimeout(slow);}
}
// A stand-in terrain tile: the page keeps contours traced from it out of its cache (contour-cache.js). Tile numbers only.
function reportStandIn(event,response){
  if(!response?.headers?.has?.('x-terrain-stopgap')&&!response?.headers?.has?.('x-rc-scaled'))return;
  const tile=new URL(event.request.url).pathname.match(/(\d+\/\d+\/\d+)\.png$/)?.[1];
  // Never in the way of the tile itself.
  if(tile)event.waitUntil(Promise.resolve().then(()=>self.clients.matchAll({type:'window'})).then(clients=>clients.forEach(c=>c.postMessage({standIn:tile}))).catch(()=>{}));
}
async function runtimeTile(event,kind){
  const key=event.request.url,cache=await caches.open(RUNTIME).catch(()=>null);
  const hit=await cache?.match(key).catch(()=>null),life=mapLifetime(hit,kind,key),now=Date.now();
  if(life&&now<life.fresh)return cachedTile(hit,Math.ceil((life.fresh-now)/1000));
  const load=async(background=false)=>{
    const response=await fetchTile(event,hit?{cache:'no-cache'}:undefined);
    if(kind==='terrain')reportStandIn(event,response);
    const next=mapLifetime(response,kind,key);
    if(cache&&next&&Date.now()<next.fresh){
      const write=storeTile(cache,key,background?response:response.clone());
      if(background)await write;else event.waitUntil(write);
    }
    else if(hit&&(response.ok||[401,403,404].includes(response.status)))await cache.delete(key).catch(()=>{});
    return response;
  };
  if(life&&now<life.stale){
    if(!refreshing.has(key))refreshing.set(key,load(true).catch(()=>{}).finally(()=>refreshing.delete(key)));
    event.waitUntil(refreshing.get(key));return cachedTile(hit,5);
  }
  try{return await load();}catch(error){if(kind==='asset'&&life)return hit;throw error;}
}
self.addEventListener('fetch',event=>{const req=event.request;
  if(req.method!=='GET'||req.cache==='no-store'||req.headers?.has('range')||req.headers?.has('authorization'))return;
  const t=tileRequest(new URL(req.url));if(!t)return;
  event.respondWith((async()=>{const cache=await caches.open(TILES).catch(()=>null);
    // A saved terrain tile answers whatever version the map asks for (?v=…): offline packs keep working.
    if(t.kind!=='esri'){const hit=await cache?.match(req.url,{ignoreSearch:t.kind==='terrain'}).catch(()=>null);if(hit)return hit;}
    try{if(t.kind!=='esri'&&t.kind!=='image')return await runtimeTile(event,t.kind);
      return await fetchTile(event);}catch(error){
      if(!cache||['vector','asset','outline'].includes(t.kind))throw error;
      if(t.kind==='terrain'){const scaled=await terrainFromParent(new URL(event.request.url));if(scaled){reportStandIn(event,scaled);return scaled;}throw error;}
      if(t.kind==='esri'){const aerial=await cache.match(naip(t.z,t.x,t.y));if(aerial)return aerial;const scaledAerial=await fromParent({...t,kind:'naip'});if(scaledAerial)return scaledAerial;}
      if(t.kind!=='naip'){const saved=await cache.match(usgs(t.service,t.z,t.x,t.y));if(saved)return saved;}
      const scaled=await fromParent(t);if(scaled)return scaled;throw error;}})());});
self.addEventListener('fetch',event=>{const url=new URL(event.request.url);if(url.origin!==self.location.origin||event.request.method!=='GET'||!SHELL.includes(url.pathname))return;
  const network=fetch(event.request).then(async response=>{if(response.status===401||response.status===403||response.redirected||response.type==='opaqueredirect'||(response.status>=300&&response.status<400))return response;if(response.ok){const copy=response.clone();event.waitUntil(caches.open(VERSION).then(cache=>cache.put(event.request,copy)).catch(()=>{}));return response;}return (await caches.match(url.pathname))||response;});
  const slow=new Promise(resolve=>setTimeout(resolve,4000)).then(()=>caches.match(url.pathname)).then(cached=>cached||network);slow.catch(()=>{});
  event.waitUntil(network.catch(()=>{}));
  event.respondWith(Promise.race([network,slow]).catch(()=>caches.match(url.pathname)));});
