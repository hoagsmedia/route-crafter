import {offlineDatabase,failedBookmarkPrefix} from './account.js';
export class Offline {
  constructor(toast){this.toast=toast;this.db=new Promise((resolve,reject)=>{const req=indexedDB.open(offlineDatabase,1);req.onupgradeneeded=()=>{req.result.createObjectStore('data');};req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);});this.overlay=null;}
  async saveJSON(key,value){const db=await this.db;return new Promise((resolve,reject)=>{const tx=db.transaction('data','readwrite');tx.objectStore('data').put(value,key);tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error);});}
  async getJSON(key){const db=await this.db;return new Promise((resolve,reject)=>{const req=db.transaction('data').objectStore('data').get(key);req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);});}
  // Append or acknowledge one operation atomically, including when two tabs are open.
  async updateBookmarkWrites(change){
    const db=await this.db;
    return new Promise((resolve,reject)=>{
      const tx=db.transaction('data','readwrite'),store=tx.objectStore('data'),request=store.get('bookmark-writes');
      request.onsuccess=()=>store.put(change(request.result||[]),'bookmark-writes');
      tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error);
    });
  }
  // Fixed slots bound storage and avoid a separate eviction index. A collision is a miss.
  // Keep only fresh legs computed entirely on the public walking map, in this person's database.
  async snap({start,end,lenient},load){
    const key=JSON.stringify([1,start.lat,start.lng,end.lat,end.lng,lenient===true]);
    let hash=0;for(let i=0;i<key.length;i++)hash=Math.imul(hash,31)+key.charCodeAt(i)|0;
    const slot='snap-leg-'+(hash&127),hit=await Promise.race([this.getJSON(slot).catch(()=>null),new Promise(r=>setTimeout(r,200,null))]);
    if(hit?.key===key&&hit.expires>Date.now())return hit.leg;
    const leg=await load();
    if(leg.mapOnly===true&&!leg.stale&&!leg.usedTracks&&JSON.stringify(leg).length<=32768)
      this.saveJSON(slot,{key,leg,expires:Date.now()+300000}).catch(()=>{});// not awaited: a stalled store never holds up a snap
    return leg;
  }
  // Merge the acknowledgement with all cached routes, even before the first library refresh.
  async cacheRoute(id,route){const db=await this.db;return new Promise((resolve,reject)=>{const tx=db.transaction('data','readwrite'),store=tx.objectStore('data'),q=store.get('routes');
    q.onsuccess=()=>{const rest=(q.result||[]).filter(r=>r.id!==id);store.put(route?[route,...rest]:rest,'routes');};tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error);});}
  async saveTrip(value){const db=await this.db;await new Promise((resolve,reject)=>{const tx=db.transaction('data','readwrite'),store=tx.objectStore('data');
    for(const [key,v] of Object.entries(value))store.put(v,key);store.put(new Date().toISOString(),'savedAt');tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error);});await navigator.storage?.persist?.();}
  async download(bounds,settings,progress){
    const {url,min,max,credit,license}=settings;
    if(!license||!credit||!url.startsWith('https://')||!['{x}','{y}','{z}'].every(x=>url.includes(x)))throw Error('Confirm an offline-capable licensed HTTPS tile source and attribution.');
    const host=new URL(url).hostname;if(['tile.openstreetmap.org','tile.opentopomap.org','server.arcgisonline.com'].some(h=>host===h||host.endsWith('.'+h)))throw Error('This standard public tile source does not permit this offline downloader. Use an offline-licensed source.');
    if(!Number.isInteger(min)||!Number.isInteger(max)||min<0||max>17||min>max)throw Error('Choose zooms between 0 and 17.');
    if(bounds.getWest()< -180||bounds.getEast()>180||bounds.getNorth()>85||bounds.getSouth()< -85)throw Error('Choose an area within the normal world map bounds.');
    const tiles=[],y=(lat,n)=>Math.floor((1-Math.asinh(Math.tan(lat*Math.PI/180))/Math.PI)/2*n);
    for(let z=min;z<=max;z++){const n=2**z;for(let x=Math.floor((bounds.getWest()+180)/360*n);x<=Math.min(n-1,Math.floor((bounds.getEast()+180)/360*n));x++)for(let ty=y(bounds.getNorth(),n);ty<=Math.min(n-1,y(bounds.getSouth(),n));ty++){tiles.push({z,x,y:ty});if(tiles.length>300)throw Error('This area requires over 300 tiles. Zoom in or reduce maximum zoom.');}}
    const box=[bounds.getWest(),bounds.getSouth(),bounds.getEast(),bounds.getNorth()].join(','),cacheName='route-crafter-basemap-'+crypto.randomUUID();
    const cache=await caches.open(cacheName);let completed=0,previous;
    try{for(let i=0;i<tiles.length;i+=3){const results=await Promise.allSettled(tiles.slice(i,i+3).map(async t=>{const target=url.replace('{z}',t.z).replace('{x}',t.x).replace('{y}',t.y),response=await fetch(target,{mode:'cors',signal:AbortSignal.timeout?.(30000)});if(!response.ok||!response.headers.get('content-type')?.startsWith('image/'))throw Error('The tile provider refused the download or does not allow CORS.');await cache.put(target,response);progress(`Downloaded ${++completed} / ${tiles.length} tiles…`);}));
        const failed=results.find(r=>r.status==='rejected');if(failed)throw failed.reason;}
      previous=await this.changeBasemap({...settings,cacheName,bounds:box,tiles:tiles.length,savedAt:new Date().toISOString()});
    }catch(e){await caches.delete(cacheName);throw e;}
    if(previous)await caches.delete(previous.cacheName||'route-crafter-basemap');
    progress(`Saved ${tiles.length} tiles.`);
  }
  // Publish the complete cache and read the one it replaces in the same transaction.
  async changeBasemap(value){const db=await this.db;return new Promise((resolve,reject)=>{const tx=db.transaction('data','readwrite'),store=tx.objectStore('data'),old=store.get('basemap');
    if(value)store.put(value,'basemap');
    else{
      // Queued edits and rejected writes archived here are the owner's only local copies.
      const keys=store.getAllKeys();
      keys.onsuccess=()=>{for(const key of keys.result)if(key!=='bookmark-writes'&&!String(key).startsWith(failedBookmarkPrefix))store.delete(key);};
    }
    tx.oncomplete=()=>resolve(old.result);tx.onabort=()=>reject(tx.error);});}
  async show(map){const value=await this.getJSON('basemap');if(!value)throw Error('No offline basemap downloaded.');if(this.overlay)this.overlay.remove();const Tile=L.TileLayer.extend({createTile(coords,done){const image=document.createElement('img'),url=value.url.replace('{z}',coords.z).replace('{x}',coords.x).replace('{y}',coords.y);caches.match(url,{cacheName:value.cacheName||'route-crafter-basemap'}).then(async response=>{if(!response)throw Error('Tile outside the downloaded area.');const object=URL.createObjectURL(await response.blob());image.onload=()=>{URL.revokeObjectURL(object);done(null,image);};image.onerror=()=>{URL.revokeObjectURL(object);done(Error('Downloaded tile failed.'),image);};image.src=object;}).catch(e=>done(e,image));return image;}});this.overlay=new Tile(value.url,{minZoom:value.min,maxNativeZoom:value.max,maxZoom:19,attribution:value.credit}).addTo(map);this.toast(`Offline map from ${new Date(value.savedAt).toLocaleDateString()}`);}
  async clear(){const previous=await this.changeBasemap(null);if(previous)await caches.delete(previous.cacheName||'route-crafter-basemap');this.overlay?.remove();}
}
