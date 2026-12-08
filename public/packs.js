import {availability} from './control-state.js';
import {say} from './device.js';
import {deviceMenu} from './devices.js';
// Offline map packs: topo, satellite and 3D terrain tiles for an area, saved on this device so the maps work with no
// connection (the service worker answers tile requests from them). Only sources that allow it are offered: USGS
// topo, NAIP aerial imagery (public domain, cached by your server) and terrain from your own server. Tiles shared by several packs are stored
// once; deleting a pack removes only tiles no other pack uses.
import {askDelete} from './ask.js';
import {distance} from './geo.js';
import {offlineDatabase} from './account.js';
import {validSnapshot} from './forecast-snapshot.js';
import {serverAnswers,withTimeout} from './reachability.js';
import {networkCells} from './offline-network.js';
// v2: tiles saved after stand-in tiles were refused. Earlier packs may hold scaled tiles and must be downloaded again.
export const TILE_CACHE='route-crafter-tiles-v2';
const inFlight=new Map();// Every URL a running job needs, including hits already in the cache.
let localJob=Promise.resolve();
function packLock(mode,fn,signal){
  // Other tabs share the tile bytes too. A deletion reads pack records after outstanding downloads publish them.
  signal?.throwIfAborted();if(navigator.locks)return navigator.locks.request(TILE_CACHE,{mode,signal},fn);
  return new Promise((resolve,reject)=>{const cancel=()=>reject(signal.reason);signal?.addEventListener('abort',cancel,{once:true});
    localJob=localJob.then(()=>{signal?.removeEventListener('abort',cancel);signal?.throwIfAborted();return fn();}).then(resolve,reject);});
}
// The caller holds the origin-wide exclusive download lock throughout enumeration and deletion.
export async function sweepPackTiles(cache, manifests, candidates){
  const kept=new Set();
  for(const name of await manifests.names()){
    for(const pack of await manifests.read(name)){
      if(!Array.isArray(pack.urls)||pack.urls.some(url=>typeof url!=='string'||!url))return;
      for(const url of pack.urls)kept.add(new URL(url,location.origin).href);
    }
  }
  for(const request of candidates??await cache.keys()){
    const url=typeof request==='string'?new URL(request,location.origin).href:request.url;
    if(!kept.has(url)&&!inFlight.has(url))await cache.delete(request);
  }
}
function cleanLater(urls){
  if(!navigator.locks||!indexedDB.databases||urls?.length===0)return;
  packLock('exclusive',async()=>sweepPackTiles(await caches.open(TILE_CACHE),{
    names:async()=>{
      const names=(await indexedDB.databases()).map(d=>d.name);
      if(names.some(n=>typeof n!=='string'))throw Error('Incomplete database inventory');
      return names.filter(n=>n.startsWith('route-crafter-packs'));
    },
    read:readManifest
  },urls)).catch(()=>console.warn('Offline tile cleanup deferred.'));
}
export const PACK_LAYERS={
  // Topo and Terrain are vector maps from your server: saving the vector tiles covers both (relief and contours come
  // from the terrain layer below).
  topo:{label:'Topo & Terrain maps',note:'OpenStreetMap vector map from your server',url:'/api/basemap/{z}/{x}/{y}.mvt',min:8,max:15,avg:30000},
  imagery:{label:'Satellite imagery',note:'NAIP aerial photos, ~0.6 m (lower 48 states), via your server',url:'/api/imagery-tile/{z}/{x}/{y}.webp',min:12,max:17,avg:9000},
  terrain:{label:'3D terrain & slope',note:'1 m lidar from your server',url:'/api/terrain-tile/{z}/{x}/{y}.png',min:8,max:16,avg:90000}};
// Saved with every Topo & Terrain pack: the trail layer (every trail once, lib/trailtiles.mjs), so trails show offline.
const PACK_TILES={...PACK_LAYERS,trails:{url:'/api/trails/{z}/{x}/{y}.mvt',min:11,max:14,avg:6000}};
export const MAX_TILES=20000;
// Label fonts (common Latin ranges) and icons the vector maps need offline; saved with any pack that has map tiles.
const MAP_ASSETS=[...['Noto Sans Regular','Noto Sans Medium','Noto Sans Italic'].flatMap(f=>['0-255','256-511','8192-8447'].map(r=>`/api/basemap-assets/fonts/${encodeURIComponent(f)}/${r}.pbf`)),
  ...['light.json','light.png','light@2x.json','light@2x.png'].map(n=>`/api/basemap-assets/sprites/v4/${n}`)];
const tileUrl=(layer,t)=>{const u=PACK_TILES[layer].url.replace('{z}',t.z).replace('{x}',t.x).replace('{y}',t.y);return u.startsWith('/')?location.origin+u:u;};
const tileX=(lng,n)=>Math.min(n-1,Math.max(0,Math.floor((lng+180)/360*n))),tileY=(lat,n)=>Math.min(n-1,Math.max(0,Math.floor((1-Math.asinh(Math.tan(lat*Math.PI/180))/Math.PI)/2*n)));

// The boxes an area covers: a map view (bounds), or boxes every half buffer along a route.
function areaBoxes(area){
  const boxes=[];
  if(area.route&&!area.route.length)throw Error('Draw the route first, then save its map.');
  if(area.route){const pts=area.route,b=area.buffer||800,box=p=>{const dLat=b/111320,dLng=b/(111320*Math.cos(p.lat*Math.PI/180));boxes.push({s:p.lat-dLat,n:p.lat+dLat,w:p.lng-dLng,e:p.lng+dLng});};
    // A box every half buffer along the route, including along long straight legs.
    let carry=0;box(pts[0]);for(let i=1;i<pts.length;i++){const a=pts[i-1],c=pts[i],d=distance([a,c]);let s=b/2-carry;
      while(s<=d){const t=s/(d||1);box({lat:a.lat+(c.lat-a.lat)*t,lng:a.lng+(c.lng-a.lng)*t});s+=b/2;}carry=(carry+d)%(b/2);}box(pts.at(-1));}
  else boxes.push(area.bounds);
  return boxes;
}
// The tiles for an area: a map view (bounds) or a corridor `buffer` metres either side of a route.
export function packTiles(area,layers){
  const boxes=areaBoxes(area),out=[];
  for(const layer of layers.flatMap(l=>l==='topo'?['topo','trails']:[l])){const L=PACK_TILES[layer];for(let z=L.min;z<=L.max;z++){const n=2**z,seen=new Set();
    for(const b of boxes)for(let x=tileX(b.w,n);x<=tileX(b.e,n);x++)for(let y=tileY(b.n,n);y<=tileY(b.s,n);y++){const k=x+','+y;if(seen.has(k))continue;seen.add(k);out.push({layer,z,x,y});if(out.length>MAX_TILES)return out;}}}
  return out;
}
// The saved forecast (lib/elevation-weather.mjs packForecast) is small: a few kB per reference cell, at most 64 cells.
export const FORECAST_BYTES=150000;
export const estimateBytes=tiles=>tiles.length?tiles.reduce((s,t)=>s+PACK_TILES[t.layer].avg,0)+FORECAST_BYTES:0;
// The forecast for a pack's box, saved with it so the weather can be read offline. Never fails the pack: null when
// the forecast cannot be had (the pack notes it as missing); a cancelled download stops it too.
export async function packForecast(bounds,signal,load=fetch){
  try{const r=await load('/api/elevation-weather/pack',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({bounds}),signal:withTimeout(signal,180000)});
    if(!r.ok)return null;const s=await r.json();return validSnapshot(s)?s:null;}
  catch{return null;}
}

// Pack records live in IndexedDB next to the other offline data.
// Each person signed in on this browser has their own list (map names and route outlines are private); the tile
// bytes are shared and only deleted when no one's map uses them.
const PACK_DB=offlineDatabase.replace('route-crafter-offline','route-crafter-packs');
export function routePackLock(id,signal,run){signal?.throwIfAborted();return navigator.locks?navigator.locks.request(PACK_DB+'/route/'+id,{signal},run):run();}
// All entry points in this tab use the same route job, including retries and maps sent by a phone's peer.
export const routeDownloads=new Map();
export async function runRouteDownload(id,name,controller,run){
  if(routeDownloads.has(id))throw Error('Map already downloading.');
  const job={name,controller,pct:0,started:performance.now()};
  const notify=changed=>window.dispatchEvent(new CustomEvent('route-pack-progress',{detail:{id,changed}}));
  routeDownloads.set(id,job);notify(true);
  try{return await routePackLock(id,controller.signal,()=>run((done,total)=>{
    const pct=Math.round(100*done/total)/100;if(pct!==job.pct){job.pct=pct;notify(false);}
  }));}finally{routeDownloads.delete(id);notify(true);}
}
async function readManifest(name){
  const db=await new Promise((resolve,reject)=>{const r=indexedDB.open(name);
    r.onupgradeneeded=()=>r.transaction.abort();r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});
  try{return await new Promise((resolve,reject)=>{const t=db.transaction('packs'),q=t.objectStore('packs').getAll();
    t.oncomplete=()=>resolve(q.result);t.onabort=()=>reject(t.error);});}finally{db.close();}
}
function store(){return new Promise((resolve,reject)=>{const r=indexedDB.open(PACK_DB,1);r.onupgradeneeded=()=>r.result.createObjectStore('packs',{keyPath:'id'});r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});}
async function tx(mode,fn,signal){const db=await store();signal?.throwIfAborted();return new Promise((resolve,reject)=>{const t=db.transaction('packs',mode),req=fn(t.objectStore('packs'));t.oncomplete=()=>{db.close();resolve(req?.result);if(mode==='readwrite')window.dispatchEvent(new Event('packschange'));};t.onabort=()=>{db.close();reject(t.error);};});}
function editPack(id,edit,signal){return tx('readwrite',s=>{const q=s.get(id);q.onsuccess=()=>edit(s,q.result);return q;},signal);}
export const listPacks=async()=>((await tx('readonly',s=>s.getAll()))||[]).sort((a,b)=>b.savedAt.localeCompare(a.savedAt));

// The bounding box of a pack's area (a map view, or a route corridor).
export function areaBounds(area){if(area.bounds)return area.bounds;const b=(area.buffer||800)/111320,lats=area.route.map(p=>p.lat),lngs=area.route.map(p=>p.lng),mid=(Math.min(...lats)+Math.max(...lats))/2;
  return {s:Math.min(...lats)-b,n:Math.max(...lats)+b,w:Math.min(...lngs)-b/Math.cos(mid*Math.PI/180),e:Math.max(...lngs)+b/Math.cos(mid*Math.PI/180)};}
const thinRoute=pts=>pts.length<=600?pts.map(({lat,lng})=>({lat,lng})):Array.from({length:600},(_,i)=>pts[Math.round(i*(pts.length-1)/599)]).map(({lat,lng})=>({lat,lng}));
export function packStatus(pack,routeVersion){
  if(!pack||pack.removed)return 'download';
  if(pack.v!==2||(routeVersion&&(!pack.routeUpdatedAt||pack.routeUpdatedAt<routeVersion)))return 'update';
  return pack.tiles>0&&Number.isInteger(pack.failed)&&pack.failed>=0&&pack.failed*100<=2*pack.tiles?'complete':'partial';
}
export const packAction={download:'Download',update:'Update map',partial:'Partial · retry missing tiles',complete:'Offline'};
export const packOutcome=pack=>packStatus(pack)!=='complete'?'Partial map saved.':pack?.failed>0?`Saved offline. ${pack.failed} tiles missing.`:'Saved offline';
export function packRetryAction(pack,status=packStatus(pack)){
  if(status==='download')return 'Download again';
  if(status==='update')return packAction.update;
  return pack.failed>0||status==='partial'?'Retry missing tiles':'';
}
// The map APIs return 204 for empty vector tiles and 404 outside imagery coverage.
export function tileOutcome(response,size){
  const {status,headers}=response;
  if(status===404||status===204)return 'absent';
  if(!response.ok)return 'retry';
  if(headers.has('x-rc-scaled')||headers.has('x-terrain-stopgap'))return 'stand-in';
  if(!size)return 'absent';
  if(/^(image\/|application\/(x-protobuf|json))/.test(headers.get('content-type')||''))return 'save';
  return 'retry';
}
export async function downloadPack({name,area,layers,id,notes='',routeId,routeUpdatedAt,previous},{progress=()=>{},signal}={}){
  // A route outline in an installed pack can be simplified. Repair its exact tile manifest.
  const status=packStatus(previous,routeUpdatedAt);
  const repair=(status==='partial'||status==='complete')&&previous.urls?.length;
  const tiles=repair?[]:packTiles(area,layers);
  if(!repair&&!tiles.length)throw Error('Nothing to download for this area.');
  if(tiles.length>MAX_TILES)throw Error(`This pack needs over ${MAX_TILES.toLocaleString()} tiles. Choose a smaller area or fewer layers.`);
  // The walking network goes with the map (offline-network.js), so the route can be edited with no signal. A map saved
  // before that gains it on its next repair.
  const saved=repair&&previous.area?.route?{route:previous.area.route,buffer:previous.area.buffer}:repair&&previous.area?.bounds?{bounds:previous.area.bounds}:null;
  const cells=repair?(saved&&!previous.net?networkCells(areaBoxes(saved)).filter(u=>!previous.urls.includes(u)):[]):networkCells(areaBoxes(area));
  const urls=repair?[...previous.urls,...cells]:[...tiles.map(t=>tileUrl(t.layer,t)),...(layers.includes('topo')?MAP_ASSETS.map(u=>location.origin+u):[]),...cells],added=[];
  for(const url of urls)inFlight.set(url,(inFlight.get(url)||0)+1);
  const bounds=repair&&previous.bounds||areaBounds(area);
  // A repair keeps a forecast under 12 hours old (refreshForecasts keeps it current) instead of asking again.
  const forecastJob=repair&&Date.now()-Date.parse(previous.forecast?.fetchedAt)<12*3600000?Promise.resolve(null):packForecast(bounds,signal);// alongside the tiles
  let failedJob=true;try{return await packLock('shared',async()=>{
  const cache=await caches.open(TILE_CACHE);let done=0,bytes=0,failed=0;
  const absent=new Set(repair?previous.absent:[]);
  // Network cells one at a time: the server builds at most two map areas at once and refuses a third.
  let cellQueue=Promise.resolve();
  const saveTile=i=>{if(!urls[i].includes('/api/network-cell/'))return saveOne(i);const run=cellQueue.then(()=>saveOne(i));cellQueue=run.catch(()=>{});return run;};
  async function saveOne(i){
    if(absent.has(i))return;
    const url=urls[i];
    let hit=await cache.match(url);
    for(let attempt=0;attempt<2&&!hit;attempt++){
      let response,body,outcome;
      try{
        response=await fetch(url.includes('/api/terrain-tile/')?url+'?wait=1':url,{mode:'cors',credentials:url.startsWith(location.origin)?'same-origin':'omit',signal});
        body=response.ok?await response.blob():null;
        outcome=tileOutcome(response,body?.size);
      }catch(e){if(e.name==='AbortError')throw e;continue;}
      if(outcome==='absent'){absent.add(i);return;}
      if(outcome==='stand-in')break;
      if(outcome==='save'){
        // Fetch decoded the body. Store headers for those bytes, including the actual tile size.
        const headers=new Headers(response.headers);headers.delete('content-encoding');headers.set('content-length',String(body.size));
        hit=new Response(body,{headers});await cache.put(url,hit);added.push(url);
      }
    }
    if(hit)bytes+=Number(hit.headers.get('content-length'))||PACK_TILES[tiles[i]?.layer||'topo'].avg;
    else failed++;
  }
  let next=0;const worker=async()=>{while(next<urls.length){
    signal?.throwIfAborted();await saveTile(next++);progress(++done,urls.length);
  }};
  // Wait for every worker (a cache write in progress finishes even after a cancel) before cleaning up.
  const results=await Promise.allSettled(Array.from({length:6},worker)),failure=results.find(r=>r.status==='rejected');
  if(failure)throw failure.reason;signal?.throwIfAborted();
  const forecast=await forecastJob||(repair?previous.forecast:null);signal?.throwIfAborted();
  if(forecast)bytes+=JSON.stringify(forecast).length;
  // The forecast lives in the pack record, so deleting or removing the pack deletes it too.
  const pack={v:2,id:id||crypto.randomUUID(),name,notes,layers:repair?previous.layers:layers,area:repair&&previous.area|| (area.route?{route:thinRoute(area.route),buffer:area.buffer}:{bounds:area.bounds}),bounds,tiles:urls.length,failed,bytes,net:repair?!!(saved||previous.net):true,savedAt:new Date().toISOString(),urls,
    absent:[...absent],...(forecast?{forecast}:{forecastMissing:true}),...(routeId?{routeId,routeUpdatedAt}:{})};
  let published=false;const replaced=await editPack(pack.id,(s,current)=>{
    if(signal?.aborted||previous&&(!current||current.removed!==previous.removed||current.savedAt!==previous.savedAt))return;
    // A rename or note edit made during this download belongs on the finished map too.
    if(current&&previous){if(current.name!==previous.name)pack.name=current.name;if(current.notes!==previous.notes)pack.notes=current.notes;}
    s.put(pack);published=true;
  },signal);
  if(!published){signal?.throwIfAborted();throw Error('This offline map changed during the download. Open it again to retry.');}
  failedJob=false;
  if(replaced?.urls?.length){const kept=new Set(urls);cleanLater(replaced.urls.filter(url=>!kept.has(url)));}
  await navigator.storage?.persist?.().catch(()=>{});return pack;
  },signal);}finally{for(const url of urls){const left=inFlight.get(url)-1;if(left)inFlight.set(url,left);else inFlight.delete(url);}
    if(failedJob&&added.length)cleanLater(added);}
}
export async function deletePack(id){const pack=await editPack(id,(s,p)=>{if(p)s.delete(id);});if(pack?.urls)cleanLater(pack.urls);}

/** Frees a pack's space on this device but keeps its entry (name, notes, area) so it can be downloaded again. */
export async function removePackTiles(id){const pack=await editPack(id,(s,p)=>{if(p){const {forecast,forecastMissing,...rest}=p;s.put({...rest,urls:[],bytes:0,removed:true});}});if(pack?.urls)cleanLater(pack.urls);}
// A saved forecast goes stale in days. While the app is open and online, each saved map's forecast (or a missing
// one) is fetched again every 12 hours, one map at a time; a server that cannot answer is tried next time.
let refreshingForecasts=false;
export async function refreshForecasts(now=Date.now()){
  if(refreshingForecasts||navigator.onLine===false)return;refreshingForecasts=true;
  try{for(const p of await listPacks()){
    if(p.removed||p.v!==2||!p.bounds||now-Date.parse(p.forecast?.fetchedAt)<12*3600000)continue;
    const forecast=await packForecast(p.bounds);if(!forecast)break;
    const size=f=>f?JSON.stringify(f).length:0;
    // Only onto the same download: a pack downloaded, removed or deleted meanwhile is left as it is.
    await editPack(p.id,(s,cur)=>{if(cur&&!cur.removed&&cur.savedAt===p.savedAt){const {forecastMissing,...rest}=cur;s.put({...rest,forecast,bytes:Math.max(0,(cur.bytes||0)-size(cur.forecast)+size(forecast))});}});
  }}catch{/* tried again later */}finally{refreshingForecasts=false;}
}
// Maps saved with tiles missing (no signal partway through, a server that could not answer), or saved before the walking
// network went with them, finish on their own once your server answers again: on reconnecting, on returning to the app,
// and hourly. One map at a time; only the missing pieces are fetched (of the area as it was downloaded).
let resuming=null,lastResume=0;
export const needsResume=p=>!!p&&!p.removed&&p.v===2&&p.urls?.length>0&&['partial','complete'].includes(packStatus(p))&&
  (p.failed>0||!p.net&&!!(p.area?.route||p.area?.bounds))&&!(Date.now()<p.resumeAfter);
export function resumePacks({toast=()=>{},soon=false}={}){
  if(resuming||navigator.onLine===false||navigator.connection?.saveData)return resuming;
  if(!soon&&Date.now()-lastResume<600000)return null;// a server that keeps failing a tile is not asked every minute
  lastResume=Date.now();
  return resuming=(async()=>{
    const waiting=(await listPacks().catch(()=>[])).filter(needsResume);
    if(!waiting.length||!await serverAnswers())return;
    for(const p of waiting){
      if(navigator.onLine===false)break;
      const key=p.routeId||p.id;if(routeDownloads.has(key))continue;
      const controller=new AbortController();let pack;
      const job=progress=>downloadPack({name:p.name,notes:p.notes,area:p.area,layers:p.layers,id:p.id,routeId:p.routeId,routeUpdatedAt:p.routeUpdatedAt,previous:p},{progress,signal:controller.signal});
      try{pack=await runRouteDownload(key,p.name,controller,job);}catch{continue;}// tried again later
      if(p.failed>0&&!pack.failed)toast(`“${pack.name}” saved offline`);
      // Pieces the server cannot give (a stand-in tile, an area it refuses) are asked for less and less often: an hour
      // after a try that fetched nothing more, then two, four… up to a week. Any progress starts over.
      else if(pack.failed>0){const tries=pack.failed<p.failed?0:(p.resumeTries||0)+1;
        if(tries)await updatePack(pack.id,{resumeTries:tries,resumeAfter:Date.now()+Math.min(168,2**(tries-1))*3600000}).catch(()=>{});}
    }
  })().finally(()=>{resuming=null;});
}
export function updatePack(id,changes){return editPack(id,(s,p)=>{if(p)s.put({...p,...changes});});}
const mb=b=>b>=1e9?`${(b/1e9).toFixed(1)} GB`:`${Math.max(1,Math.round(b/1e6))} MB`;
// A map saved before areas were kept cannot be downloaded again, so it is never only removed from the device.
const canAgain=p=>!!(p.area?.bounds||Array.isArray(p.area?.route)||p.bounds);
const esc=t=>String(t??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const ICON={check:'<path d="M5 12.5l4.5 4.5L19 7.5"/>',warn:'<path d="M12 4 2.5 20h19z"/><path d="M12 10v4.5M12 17.6v.1"/>',cloud:'<path d="M7 18h10a4 4 0 0 0 .5-8 5.5 5.5 0 0 0-10.6 1.5A3.3 3.3 0 0 0 7 18z"/>',
  dots:'<circle cx="6" cy="12" r="1.5" fill="currentColor"/><circle cx="12" cy="12" r="1.5" fill="currentColor"/><circle cx="18" cy="12" r="1.5" fill="currentColor"/>',trash:'<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
  edit:'<path d="M15 4.5a2.1 2.1 0 0 1 3 3L8 17.5 4 19l1.5-4z"/>',remove:'<path d="M12 4v11M7.5 10.5 12 15l4.5-4.5"/><path d="M4 20h16"/><path d="M4 4l16 16"/>',plus:'<path d="M12 5v14M5 12h14"/>',
  area:'<path d="M4 7l7-4 9 5-3 12-11 1z"/>',size:'<rect x="4" y="5" width="16" height="14" rx="2"/><path d="M8 9h8M8 13h5"/>'};
const icon=(n,s=20)=>`<svg width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[n]}</svg>`;
const acres=b=>{const h=(b.n-b.s)*111320,w=(b.e-b.w)*111320*Math.cos((b.n+b.s)/2*Math.PI/180);return Math.round(h*w/4046.86);};

// Offline page: ＋ New map and Sort on top, the saved maps below with ⋯ Edit / Remove from device /
// Delete, and the rarely used tools (trip data, custom basemap, saved forecast) behind the header's ⋯.
export function installPacks({map,toast,api,tools}){
  if(window.requestIdleCallback)window.requestIdleCallback(()=>cleanLater());else setTimeout(()=>cleanLater(),2000);
  setTimeout(()=>refreshForecasts(),5000);window.addEventListener('online',()=>setTimeout(()=>refreshForecasts(),5000));
  setInterval(()=>{if(!document.hidden)refreshForecasts();},3600000);
  const resume=soon=>resumePacks({toast,soon});setTimeout(()=>resume(true),8000);
  window.addEventListener('online',()=>setTimeout(()=>resume(true),5000));window.addEventListener('server-recovered',()=>resume(true));
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)resume(false);});setInterval(()=>{if(!document.hidden)resume(false);},3600000);
  const host=document.getElementById('packs');if(!host)return;
  host.innerHTML=`<div class="offline-head">
      <button class="chip-button primary-chip" id="pack-new" type="button">${icon('plus',18)} New map</button>
      <button class="offline-help" id="offline-empty-help" type="button" aria-controls="offline-help" aria-expanded="false" hidden>What works offline</button>
      <label class="offline-sort" hidden><select id="pack-sort" aria-label="Sort offline maps"><option value="new">Newest first</option><option value="old">Oldest first</option><option value="name">Name</option><option value="size">Size</option></select><svg class="sort-chev" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg></label>
      <button class="icon-button offline-more" id="offline-more" hidden type="button" aria-label="More offline options" aria-haspopup="menu" aria-expanded="false">${icon('dots')}</button>
      <div class="more-menu offline-menu" id="offline-menu" role="menu" hidden><button type="button" role="menuitem" data-offline="help">What works offline</button><button type="button" role="menuitem" data-offline="advanced">Advanced tools</button></div>
    </div>
    <p class="helper pack-warning" id="pack-warning" hidden></p>
    <div class="pack-card" id="pack-new-card" hidden>
      <b>New offline map</b>
      <p class="helper pack-area-note">The area inside the dashed frame on the map. Move or zoom the map to change it. To save a route, use Download on the route’s page.</p>
      <div class="pack-layers">${Object.entries(PACK_LAYERS).map(([k,v])=>`<label class="set-row"><span class="set-label">${v.label}<small>${v.note}</small></span><input type="checkbox" class="set-switch" data-pack-layer="${k}" checked></label>`).join('')}</div>
      <p class="helper" id="pack-estimate"></p>
      <progress id="pack-progress" max="1" value="0" hidden></progress>
      <div class="pack-buttons"><button class="secondary" id="pack-close" type="button">Cancel</button><button class="secondary" id="pack-send" type="button" hidden>To phone</button><button class="primary" id="pack-download" type="button">Download</button></div>
    </div>
    <div id="pack-list" class="pack-list"></div>
    <p class="set-note" id="pack-storage"></p>
    <div id="pack-edit" hidden></div>`;
  const $=id=>document.getElementById(id);let controller=null,outline=null;
  const page=host.closest('[data-page]'),help=page?.querySelector('.callout'),advanced=document.getElementById('offline-pane');
  if(help)help.hidden=true;if(advanced)advanced.hidden=true;
  const layers=()=>[...host.querySelectorAll('[data-pack-layer]:checked')].map(i=>i.dataset.packLayer);
  // The area saved is shown as a dashed frame over the part of the map the panel does not cover; it stays put while the
  // map moves under it, so what is inside is what is saved.
  const frame=document.createElement('div');frame.className='pack-frame';frame.hidden=true;map.getContainer().append(frame);
  const mapContainer=()=>tools.getScene3D()?.getContainer()||map.getContainer();
  function frameBox(){const c=mapContainer().getBoundingClientRect(),s=host.closest('.sheet')?.getBoundingClientRect();let l=c.left,t=c.top,r=c.right,b=c.bottom;
    if(s&&s.width&&s.height){const right=(c.right-Math.max(c.left,s.right))*c.height,above=(Math.min(c.bottom,s.top)-c.top)*c.width;if(right>=above)l=Math.max(l,s.right);else b=Math.min(b,s.top);}
    // Clear of the search button, the map buttons and (beside a side panel) the tab bar.
    const dock=b===c.bottom?document.querySelector('.tabbar')?.getBoundingClientRect():null,low=dock?.height?c.bottom-dock.top+12:24;
    const box={l:l-c.left+28,t:t-c.top+76,r:r-c.left-76,b:b-c.top-low};return box.r-box.l>60&&box.b-box.t>60?box:null;}
  const area=()=>{const box=frameBox();if(!box)return null;const scene=tools.getScene3D();
    if(scene&&scene.getPitch()>60){const b=map.getBounds();return {bounds:{s:b.getSouth(),n:b.getNorth(),w:b.getWest(),e:b.getEast()}};}
    const corners=[[box.l,box.t],[box.r,box.t],[box.r,box.b],[box.l,box.b]].map(p=>scene?scene.unproject(p):map.containerPointToLatLng(p));
    const lat=corners.map(p=>p.lat),lng=corners.map(p=>p.lng);
    return {bounds:{s:Math.min(...lat),n:Math.max(...lat),w:Math.min(...lng),e:Math.max(...lng)}};};
  function placeFrame(){const container=mapContainer();
    if(frame.parentElement!==container)container.append(frame);
    const show=!controller&&!host.classList.contains('pack-editing')&&!$('pack-new-card').hidden&&!host.closest('[hidden]')&&document.body.dataset.page==='offline'&&document.body.dataset.sheet!=='closed';const box=show&&frameBox();frame.hidden=!box;
    if(box)Object.assign(frame.style,{left:box.l+'px',top:box.t+'px',width:box.r-box.l+'px',height:box.b-box.t+'px'});}
  const estimate=()=>{placeFrame();queueMicrotask(()=>{const s=$('pack-send');if(s)s.disabled=$('pack-download').disabled;});if(controller)return;const a=area(),l=layers();if(!a){$('pack-estimate').textContent='Lower the panel to see the area to save.';$('pack-download').disabled=true;return;}
    if(!l.length){$('pack-estimate').textContent='Choose at least one layer.';$('pack-download').disabled=true;return;}
    const tiles=packTiles(a,l);$('pack-download').disabled=tiles.length>MAX_TILES;
    $('pack-estimate').textContent=tiles.length>MAX_TILES?'Too large: zoom in or choose fewer layers.':`About ${mb(estimateBytes(tiles))} for the framed area.`;};
  host.querySelectorAll('[data-pack-layer]').forEach(i=>i.onchange=estimate);
  map.on('moveend',()=>{if(!host.closest('[hidden]'))estimate();});
  window.addEventListener('view3d',()=>{if(!frame.hidden)requestAnimationFrame(estimate);});
  // The frame follows the panel (dragged, opened, closed) and goes when the card or the page closes.
  for(const ev of ['resize','pagechange','sheetstate','terrain-scene'])window.addEventListener(ev,()=>requestAnimationFrame(estimate));
  host.closest('.sheet')?.addEventListener('transitionend',()=>estimate());
  $('pack-new').onclick=()=>{const card=$('pack-new-card');card.hidden=!card.hidden;estimate();if(!card.hidden)card.scrollIntoView({block:'nearest'});};
  $('pack-close').onclick=()=>{if(controller)return controller.abort();$('pack-new-card').hidden=true;placeFrame();};
  // Header ⋯: help and the advanced tools, both out of the way until asked for.
  const menu=$('offline-menu');$('offline-more').onclick=()=>{menu.hidden=!menu.hidden;$('offline-more').setAttribute('aria-expanded',String(!menu.hidden));};
  document.addEventListener('pointerdown',e=>{if(!menu.hidden&&!e.target.closest('.offline-head')){menu.hidden=true;$('offline-more').setAttribute('aria-expanded','false');}},true);
  const emptyHelp=$('offline-empty-help');
  function toggleInfo(panel){
    if(!panel)return;
    panel.hidden=!panel.hidden;
    if(panel===help)emptyHelp.setAttribute('aria-expanded',String(!help.hidden));
    if(!panel.hidden)panel.scrollIntoView({block:'nearest',behavior:'smooth'});
  }
  emptyHelp.onclick=()=>toggleInfo(help);
  menu.querySelectorAll('[data-offline]').forEach(b=>b.onclick=()=>{
    menu.hidden=true;$('offline-more').setAttribute('aria-expanded','false');
    toggleInfo(b.dataset.offline==='help'?help:advanced);
  });
  // On a computer the framed area can be sent to a phone, which saves it the next time the app opens there.
  if(api&&matchMedia('(min-width:700px) and (hover:hover) and (pointer:fine)').matches){const b=$('pack-send');b.hidden=false;
    b.after(deviceMenu(b,{api,toast,title:'Save this area offline on your phone',send:async d=>{const a=area(),l=layers();if(!a||!l.length||packTiles(a,l).length>MAX_TILES)throw Error('Choose a smaller area or fewer layers first.');
      const name=`Map area ${new Date().toLocaleDateString()}`;await api(`devices/${d.id}/send`,'POST',{area:{name,bounds:a.bounds,layers:l}});
      return `Sent to your ${d.name}`;}}));}
  $('pack-sort').onchange=()=>renderList();
  function showOutline(p){
    outline?.remove();outline=null;
    if(!p?.bounds){tools.setOverlay3D('pack-outline',null);return;}
    const b=p.bounds,corners=[{lat:b.n,lng:b.w},{lat:b.n,lng:b.e},{lat:b.s,lng:b.e},{lat:b.s,lng:b.w}];
    outline=L.polygon(corners,{color:'#8dc63f',weight:4,fill:false,interactive:false}).addTo(map);
    tools.setOverlay3D('pack-outline',{lines:[{coords:[...corners,corners[0]].map(({lat,lng})=>[lng,lat]),color:'#8dc63f',width:4}]});
    const scene=tools.getScene3D();
    if(scene){
      const box=frameBox(),canvas=scene.getContainer();
      const padding=box?{left:box.l,right:canvas.clientWidth-box.r,top:box.t,bottom:canvas.clientHeight-box.b}:30;
      scene.fitBounds([[b.w,b.s],[b.e,b.n]],{padding,pitch:scene.getPitch(),bearing:scene.getBearing()});
    }
    else map.fitBounds(outline.getBounds(),{padding:[30,30]});
  }
  const free=async()=>{const e=await navigator.storage?.estimate?.().catch(()=>null);return e?Math.max(0,(e.quota||0)-(e.usage||0)):null;};

  let listRevision=0;
  async function renderList(){
    const revision=++listRevision;
    const order=$('pack-sort').value,list=$('pack-list'),packs=(await listPacks().catch(()=>[])).sort(order==='old'?(a,b)=>a.savedAt.localeCompare(b.savedAt):order==='name'?(a,b)=>a.name.localeCompare(b.name):order==='size'?(a,b)=>(b.bytes||0)-(a.bytes||0):(a,b)=>b.savedAt.localeCompare(a.savedAt));
    if(revision!==listRevision)return;
    const empty=packs.length===0;
    $('pack-sort').parentElement.hidden=empty;
    $('offline-more').hidden=empty;
    emptyHelp.hidden=!empty;
    if(empty){
      menu.hidden=true;$('offline-more').setAttribute('aria-expanded','false');
      if(advanced)advanced.hidden=true;
    }
    const activeRows=Array.from(routeDownloads,([id,job])=>{
      const row=document.createElement('div');row.className='pack-row';
      const name=document.createElement('b');name.textContent=job.name;
      const percent=document.createElement('span');percent.dataset.packProgress=id;percent.textContent=Math.round(job.pct*100)+'%';
      row.append(name,percent);return row;
    });
    list.replaceChildren(...activeRows,...packs.filter(p=>!routeDownloads.has(p.routeId||p.id)).map(p=>{const status=packStatus(p),state=p.removed?'cloud':status==='complete'?'check':'warn';
      const retry=packRetryAction(p,status);
      const row=document.createElement('div');row.className='pack-row';
      row.innerHTML=`<span class="pack-state ${state}" title="${state==='check'?'Saved on this device':state==='cloud'?'Removed from this device':'Some tiles are missing'}">${icon(state,18)}</span>
        <button type="button" class="pack-text"><b>${esc(p.name)}</b><small>${p.removed?'Not on this device':p.v!==2?'Saved before a map update':`${mb(p.bytes)}${p.failed?` · ${p.failed} tiles missing`:''}${p.forecastMissing?' · forecast not saved':''}`}</small></button>
        <button type="button" class="icon-button pack-more" aria-label="More for ${esc(p.name)}" aria-haspopup="menu">${icon('dots')}</button>
        <div class="more-menu" role="menu" hidden>
          <button type="button" role="menuitem" data-act="edit">${icon('edit')}<span>Edit</span></button>
          ${retry&&canAgain(p)?`<button type="button" role="menuitem" data-act="again">${icon('remove')}<span>${retry}</span></button>`:''}
          ${!p.removed&&canAgain(p)?`<button type="button" role="menuitem" data-act="remove">${icon('remove')}<span>Remove from device</span></button>`:''}
          <button type="button" role="menuitem" class="danger" data-act="delete">${icon('trash')}<span>Delete</span></button></div>`;
      const m=row.querySelector('.more-menu');row.querySelector('.pack-more').onclick=e=>{list.querySelectorAll('.more-menu').forEach(x=>{if(x!==m)x.hidden=true;});m.hidden=!m.hidden;e.currentTarget.setAttribute('aria-expanded',String(!m.hidden));};
      row.querySelector('.pack-text').onclick=()=>edit(p);
      m.querySelectorAll('[data-act]').forEach(b=>b.onclick=async()=>{m.hidden=true;const act=b.dataset.act;
        if(act==='edit')return edit(p);
        if(act==='remove'){try{await removePackTiles(p.id);toast(`Removed “${p.name}” from this device.`);}catch{toast('Not removed from this device.');}return renderList();}
        if(act==='again')return again(p);
        if(act==='delete'&&await askDelete(p.name,'It is removed from this device and from your list. Tiles other maps use are kept.')){try{await deletePack(p.id);}catch{toast('Offline map not deleted.');}renderList();}});
      return row;}));
    if(!list.childElementCount)list.append(Object.assign(document.createElement('p'),{className:'helper pack-empty',textContent:'Save an area to use it without signal'}));
    const f=await free();if(revision!==listRevision)return;$('pack-storage').textContent=packs.length&&f!==null?`${mb(f)} available for offline maps on this device.`:'';
  }
  window.addEventListener('packschange',()=>{if(!page?.hidden)renderList();});
  window.addEventListener('route-pack-progress',({detail:{id,changed}})=>{
    if(page?.hidden)return;
    if(changed)return void renderList();
    const percent=host.querySelector(`[data-pack-progress="${CSS.escape(id)}"]`);
    if(percent)percent.textContent=Math.round(routeDownloads.get(id).pct*100)+'%';
  });
  document.addEventListener('pointerdown',e=>{if(!e.target.closest('.pack-row'))host.querySelectorAll('.pack-list .more-menu').forEach(m=>m.hidden=true);},true);
  // Escape closes an open ⋯ menu here (not the panel) and returns to its button.
  host.addEventListener('keydown',e=>{const open=e.key==='Escape'&&[...host.querySelectorAll('.more-menu')].find(m=>!m.hidden);if(!open)return;
    e.stopPropagation();open.hidden=true;const b=open.id==='offline-menu'?$('offline-more'):open.parentElement.querySelector('.pack-more');b?.setAttribute('aria-expanded','false');b?.focus();});

  // Edit: name, notes, what it covers and how much space it takes.
  let editingPack=null;
  async function edit(p){const box=$('pack-edit');editingPack=p;const f=await free();if(editingPack!==p||page?.hidden)return;
    host.classList.add('pack-editing');box.hidden=false;placeFrame();showOutline(p);
    box.innerHTML=`<label class="pack-field"><span>Name</span><input id="pack-name" maxlength="120" value="${esc(p.name)}"></label>
      <p class="helper">${new Date(p.savedAt).toLocaleString([], {dateStyle:'medium',timeStyle:'short'})}</p>
      <div class="stat-tiles">${p.bounds?`<div class="tile"><span>Area</span><strong>${icon('area',16)}<span>${acres(p.bounds).toLocaleString()} acres</span></strong></div>`:''}<div class="tile"><span>Size</span><strong>${icon('size',16)}<span>${p.removed?'—':mb(p.bytes)}</span></strong></div></div>
      <p class="helper">${p.layers.map(l=>esc(PACK_LAYERS[l]?.label||l)).join(' · ')}</p>
      <div class="pack-space"><b>${p.removed?'Not on this device':`Current map size: ${mb(p.bytes)}`}</b><small>${f!==null?`You have ${mb(f)} available on this device.`:''}</small></div>
      <label class="pack-field"><span>Notes for this map</span><textarea id="pack-notes" maxlength="255" rows="4" placeholder="Start typing…">${esc(p.notes||'')}</textarea><small id="pack-notes-left"></small></label>
      <div class="pack-buttons"><button class="secondary" id="pack-edit-cancel" type="button">Cancel</button><button class="primary" id="pack-edit-save" type="button">Save</button><button class="icon-button danger" id="pack-edit-delete" type="button" aria-label="Delete this offline map">${icon('trash')}</button></div>`;
    const save=$('pack-edit-save'),nameInput=$('pack-name'),notesInput=$('pack-notes');
    let saving=false;
    const fields=()=>({name:nameInput.value.trim()||p.name,notes:notesInput.value.trim()});
    const paint=()=>{
      const {name,notes}=fields(),changed=name!==p.name.trim()||notes!==(p.notes||'').trim();
      const reason=saving?'Saving…':changed?'':'Change the map name or notes to save.';
      availability(save,reason,'Save');save.className=reason?'secondary':'primary';
      $('pack-notes-left').textContent=say(reason||`${255-notesInput.value.length} characters remaining`);
    };
    notesInput.oninput=nameInput.oninput=paint;paint();
    const closeEdit=()=>{editingPack=null;box.hidden=true;box.replaceChildren();host.classList.remove('pack-editing');placeFrame();showOutline(null);renderList();};
    $('pack-edit-cancel').onclick=closeEdit;
    save.onclick=async()=>{paint();if(save.disabled)return;saving=true;paint();nameInput.disabled=notesInput.disabled=true;
      try{await updatePack(p.id,fields());if(save.isConnected)closeEdit();}
      catch(e){toast(e.message);if(save.isConnected){saving=false;nameInput.disabled=notesInput.disabled=false;paint();}}};
    $('pack-edit-delete').onclick=async()=>{if(!await askDelete(p.name,'It is removed from this device and from your list. Tiles other maps use are kept.'))return;try{await deletePack(p.id);}catch{return toast('Offline map not deleted.');}closeEdit();};
    box.scrollIntoView({block:'start'});}

  async function run(options){if(controller)return toast('Wait for the current download.');
    if(routeDownloads.has(options.routeId||options.id))return toast('Map already downloading.');
    const owner=controller=new AbortController();$('pack-new-card').hidden=false;$('pack-send').disabled=$('pack-download').disabled=true;$('pack-close').textContent='Stop';const bar=$('pack-progress');bar.hidden=false;bar.value=0;placeFrame();
    $('pack-estimate').textContent='Downloading 0%…';
    for(const field of host.querySelectorAll('[data-pack-layer]'))field.disabled=true;
    const signal=owner.signal;
    const download=async(progress)=>{
      const f=await free(),need=estimateBytes(packTiles(options.area,options.layers));if(!options.previous?.urls?.length&&f!==null&&f<need*1.2)throw Error('Not enough storage on this device for this map.');
      signal.throwIfAborted();
      if(options.routeId){
        const current=(await listPacks()).find(p=>p.id===options.id);if(current&&packStatus(current,options.routeUpdatedAt)==='complete'&&!current.failed)return current;
        if(!current||current.savedAt!==options.previous?.savedAt)throw Error('This map changed. Open it again to retry.');
      }
      return downloadPack(options,{signal,progress:(d,t)=>{progress?.(d,t);bar.max=t;bar.value=d;$('pack-estimate').textContent=`Downloading ${Math.round(d/t*100)}%…`;}});
    };
    // A map with an id runs as that map's one job, so it never races an automatic resume of the same map.
    try{const key=options.routeId||options.id,pack=key?await runRouteDownload(key,options.name,owner,download):await download();
      toast(packOutcome(pack));$('pack-new-card').hidden=true;placeFrame();}
    catch(e){toast(e.name==='AbortError'?'Download stopped.':e.message);}
    finally{if(controller===owner){controller=null;for(const field of host.querySelectorAll('[data-pack-layer]'))field.disabled=false;$('pack-close').textContent='Cancel';bar.hidden=true;estimate();renderList();}}}
  async function again(p){if(controller)return toast('Wait for the current download.');const a=p.area?.bounds?{bounds:p.area.bounds}:Array.isArray(p.area?.route)?{route:p.area.route,buffer:p.area.buffer||800}:p.bounds?{bounds:p.bounds}:null;
    if(!a)return toast('Recreate this offline map.');
    await run({name:p.name,notes:p.notes,area:a,layers:p.layers,id:p.id,routeId:p.routeId,routeUpdatedAt:p.routeUpdatedAt,previous:p});}
  $('pack-download').onclick=()=>{const a=area(),l=layers();if(a&&l.length)return run({name:`Map area ${new Date().toLocaleDateString()}`,area:a,layers:l});};
  // The estimate follows the map; refresh it (and the list) whenever the Offline page is opened.
  if(page)new MutationObserver(()=>{if(page.hidden){if($('pack-edit').hidden)editingPack=null;showOutline(null);}else{if(editingPack)showOutline(editingPack);estimate();renderList();}}).observe(page,{attributes:true,attributeFilter:['hidden']});
  // Maps are served by the service worker; without one (an older iPhone app build, private browsing) they cannot work.
  const w=$('pack-warning');navigator.serviceWorker?.addEventListener('controllerchange',()=>{w.hidden=!!navigator.serviceWorker.controller;});
  w.textContent=/RouteCrafterApp\//.test(navigator.userAgent)?'Update the app to use offline maps':'Offline maps aren’t available here';
  Promise.race([navigator.serviceWorker?.ready,new Promise(r=>setTimeout(r,10000))]).then(()=>setTimeout(()=>{w.hidden=!!navigator.serviceWorker?.controller;},3000));
  estimate();renderList();
}
