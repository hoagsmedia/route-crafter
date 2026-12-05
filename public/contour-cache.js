// Only maplibre-contour's output tiles go here. The full protocol URL includes tile, units and contour options.
// Its worker doesn't expose the input DEM revisions. Expire within the server's shortest DEM lifetime (stand-ins).
const LIMIT=192,TTL=600000;
// Terrain tiles answered with a stand-in (lidar still being cut, or scaled from a saved parent offline), as the service
// worker reports them. Contours traced while one may be in play (its ten-minute life) are neither kept nor reused.
const standIns=new Map();
export function noteStandIn(tile,now=Date.now()){
  if(!/^\d+\/\d+\/\d+$/.test(tile))return;
  standIns.delete(tile);standIns.set(tile,now);if(standIns.size>512)standIns.delete(standIns.keys().next().value);
}
// The terrain tiles maplibre-contour reads for contour tile z/x/y: the tile and its eight neighbours, at most at `maxzoom`.
export function demTiles(z,x,y,maxzoom=15){
  const zoom=Math.min(z,maxzoom),div=2**(z-zoom),n=2**z,out=new Set();
  for(let iy=y-1;iy<=y+1;iy++)if(iy>=0&&iy<n)for(let ix=x-1;ix<=x+1;ix++)out.add(zoom+'/'+Math.floor((ix+n)%n/div)+'/'+Math.floor(iy/div));
  return [...out];
}
function standInNear(url,now){
  const m=url.match(/:\/\/(\d+)\/(\d+)\/(\d+)/);
  return !!m&&demTiles(+m[1],+m[2],+m[3]).some(tile=>standIns.get(tile)>now-TTL);
}
let opening;
function database(){
  if(!opening)opening=new Promise(resolve=>{
    const req=indexedDB.open('route-crafter-contours',1);
    req.onupgradeneeded=()=>req.result.createObjectStore('tiles').createIndex('written','written');
    req.onerror=req.onblocked=()=>resolve(null);
    req.onsuccess=()=>{const db=req.result;db.onversionchange=()=>{db.close();opening=null;};resolve(db);};
  }).catch(()=>null);
  return opening;
}
function lookup(db,key){return new Promise(resolve=>{
  const req=db.transaction('tiles').objectStore('tiles').get(key);
  req.onsuccess=()=>resolve(req.result);req.onerror=()=>resolve(null);
});}
function save(db,key,data,written){
  // IDB clones the buffer at put(), before MapLibre transfers it to its rendering worker.
  const store=db.transaction('tiles','readwrite').objectStore('tiles');store.put({data,written},key);
  const count=store.count();count.onsuccess=()=>{let excess=count.result-LIMIT;if(excess<=0)return;
    const oldest=store.index('written').openKeyCursor();
    oldest.onsuccess=()=>{const row=oldest.result;if(row){store.delete(row.primaryKey);if(--excess>0)row.continue();}};};
}
export function cachedContours(generate){
  return async(request,abort)=>{
    const key='v1/'+request.url,db=await database(),row=db&&await lookup(db,key).catch(()=>null);
    abort.signal.throwIfAborted();
    if(row&&row.written+TTL>Date.now()&&!standInNear(request.url,Date.now()))return {data:row.data};
    const written=Date.now(),result=await generate(request,abort);
    if(db&&!abort.signal.aborted&&!standInNear(request.url,Date.now())&&result.data.byteLength&&result.data.byteLength<=256*1024){
      try{save(db,key,result.data,written);}catch{/* Storage is optional. */}}
    return result;
  };
}
