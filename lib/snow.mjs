// Where snow usually lies around a hike's date: the map paints it onto the sharp aerial photos (public/snow.js). From
// Sentinel-2 L2A (ESA Copernicus) through the same keyless Planetary Computer service as the other imagery: for each of
// the window's three years several passes spread over its days, cloud taken out, averaged over time, and the middle of
// the three years kept, so one freak storm or one cloudy day does not decide it. Each pass is fetched on its own: one
// mosaic of a year's clearest scenes puts different weeks side by side, and new snow then ends in a straight line.
// The service takes seconds whatever the size, so the ground is fetched in big blocks (a zoom 11 tile at four times the
// detail: 16 map tiles in one request) and cut up here. Finished tiles are kept: past seasons do not change. They are
// 260 px, 2 px of the neighbours on each side, so tiles meet without a seam. Zoom 13 is as fine as the 20 m snow band.
import {Worker} from 'node:worker_threads';
import {TileStore,GB,MONTH} from './tilecache.mjs';
import {setTimeout as delay} from 'node:timers/promises';
import {parseWindow,seasonWindow} from '../public/season-window.js';
const PC='https://planetarycomputer.microsoft.com/api/data/v1',STAC='https://planetarycomputer.microsoft.com/api/stac/v1/search';
export const SNOW_MIN=9,SNOW_MAX=13,SNOW_STYLE='snow3',LOOK_CLOUD=85,PARTS=5,REGION=7;
// Zooms 12–13 are cut from zoom 11 blocks, 9–11 from zoom 9 blocks. EDGE: how much of the neighbours a block brings.
const EDGE=8,blockFor=z=>z>11?{zoom:11,levels:[0,1]}:{zoom:9,levels:[0,1,2]};
const NONE=Buffer.alloc(0);// cached "never seen clearly here"
const tileKey=(window,z,x,y)=>`${SNOW_STYLE}/${window}/${z}/${x}/${y}`;
const isPng=b=>b.length>8&&b.readUInt32BE(0)===0x89504e47;

/** The mosaic search for one pass: everything the satellite saw along one orbit on one day. */
export const lookSearch=({day,orbit})=>({collections:['sentinel-2-l2a'],'filter-lang':'cql2-json',filter:{op:'and',args:[{op:'=',args:[{property:'collection'},'sentinel-2-l2a']},{op:'=',args:[{property:'sat:relative_orbit'},orbit]},
  {op:'anyinteracts',args:[{property:'datetime'},{interval:[day+'T00:00:00Z',day+'T23:59:59Z']}]}]},sortby:[{field:'eo:cloud_cover',direction:'asc'}]});
const inside=([lng,lat],ring)=>{let hit=false;for(let i=0,j=ring.length-1;i<ring.length;j=i++){const [x,y]=ring[i],[u,v]=ring[j];if(y>lat!==v>lat&&lng<(u-x)*(lat-y)/(v-y)+x)hit=!hit;}return hit;};
const covers=(g,p)=>(g?.type==='MultiPolygon'?g.coordinates:g?.type==='Polygon'?[g.coordinates]:[]).some(([ring])=>inside(p,ring));
/** Which passes to look at in a year's window, for a whole region: the window is cut into PARTS equal parts, and in each
 *  every orbit gives its least cloudy pass, judged over all of the region. Chosen block by block, neighbours could look at
 *  different days, and the snow then changed along a straight line where they meet.
 *  → [{day, orbit, at (days into the window), shapes (what it saw)}], in time order. */
export function choosePasses(scenes,[from,to]){
  const start=Date.parse(from+'T00:00:00Z'),days=(Date.parse(to+'T00:00:00Z')-start)/864e5+1,passes=new Map(),best=new Map();
  for(const {geometry,properties:p} of scenes){const day=p.datetime.slice(0,10),orbit=p['sat:relative_orbit'],key=day+'/'+orbit,at=(Date.parse(p.datetime)-start)/864e5;
    if(at<0||at>=days)continue;
    const q=passes.get(key)||{day,orbit,at,clouds:0,shapes:[]};passes.set(key,q);q.at=Math.min(q.at,at);q.clouds+=p['eo:cloud_cover'];q.shapes.push(geometry);}
  for(const {clouds,...q} of [...passes.values()].sort((a,b)=>a.at-b.at)){const cloud=clouds/q.shapes.length,slot=Math.floor(q.at/days*PARTS)+'/'+q.orbit;
    if(cloud<=LOOK_CLOUD&&!(best.get(slot)?.cloud<=cloud))best.set(slot,{cloud,q});}
  return [...best.values()].map(b=>b.q).sort((a,b)=>a.at-b.at||a.orbit-b.orbit);
}
const lngOf=(x,n)=>x/n*360-180,latOf=(y,n)=>Math.atan(Math.sinh(Math.PI*(1-2*y/n)))*180/Math.PI;
// Three numbers per pixel: the snow index (green against short-wave infrared), the plant index, and the scene class with
// how bright the ground is (near infrared, steps of 2%). The bands carry +1000; what falls below it is taken as 0, or
// dark water and shade would turn into snow.
const band=b=>`where(${b}>1000,${b}-1000,0)`,ratio=(a,b)=>`(${band(a)}-${band(b)})/(${band(a)}+${band(b)}+1)`;
const EXPRESSION=[ratio('B03','B11'),ratio('B08','B04'),`SCL*16+where(${band('B08')}>3000,15,${band('B08')}/200)`].join(';');
export const lookURL=(id,z,x,y)=>`${PC}/mosaic/${id}/tiles/WebMercatorQuad/${z}/${x}/${y}@4x?collection=sentinel-2-l2a&${['B03','B04','B08','B11','SCL'].map(b=>'assets='+b).join('&')}&asset_as_band=true&nodata=0&expression=${encodeURIComponent(EXPRESSION)}&rescale=-1%2C1&rescale=-1%2C1&rescale=0%2C255&buffer=${EDGE}&format=png`;

export class SnowTiles {
  constructor(db,{dir=null,budget=3*GB,maxAge=12*MONTH,fetcher=fetch,now=Date.now,concurrency=24,maxWaiting=400,patience=6000,combine,...options}={}){
    Object.assign(this,{fetcher,now,patience,slots:concurrency,maxWaiting,waiting:[],pending:new Map(),searches:new Map(),jobs:new Map(),recent:new Map(),halfway:new Map(),regions:new Map(),next:0});
    if(combine)this.combine=combine;
    this.store=new TileStore(db,'snow_tiles',{budget,dir,maxAge,now,...options});}
  async slot(){if(this.slots>0){this.slots--;return;}if(this.waiting.length>=this.maxWaiting)throw Object.assign(Error('Snow is busy; try again in a moment.'),{status:503});await new Promise(r=>this.waiting.push(r));}
  release(){const next=this.waiting.shift();if(next)next();else this.slots++;}
  // Each pass's search is registered once, and again if it ever expires.
  search(pass,fresh=false){const key=pass.day+'/'+pass.orbit;let id=this.searches.get(key);
    if(fresh||!id){id=(async()=>{const v=await this.post(`${PC}/mosaic/register`,lookSearch(pass));if(!v?.searchid)throw Error('Planetary Computer sent no search.');return v.searchid;})();
      this.searches.delete(key);this.searches.set(key,id);if(this.searches.size>400)this.searches.delete(this.searches.keys().next().value);
      id.catch(()=>{if(this.searches.get(key)===id)this.searches.delete(key);});}
    return id;}
  async post(url,body){const r=await this.fetcher(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(20000)});
    if(!r.ok)throw Error(`Planetary Computer answered ${r.status}.`);return r.json();}
  /** The passes to look at for a block in one year: its region's, those that saw some of it. */
  async passes(range,z,x,y){
    const n=2**z,west=lngOf(x,n),east=lngOf(x+1,n),north=latOf(y,n),south=latOf(y+1,n),steps=[.02,.26,.5,.74,.98];
    const points=steps.flatMap(a=>steps.map(b=>[west+(east-west)*a,north+(south-north)*b])),d=z-REGION;
    return (await this.region(range,x>>d,y>>d)).filter(q=>q.shapes.some(g=>points.some(p=>covers(g,p))));}
  region([from,to],x,y){const key=[from,to,x,y].join('/');let passes=this.regions.get(key);if(passes)return passes;
    const n=2**REGION,ask={collections:['sentinel-2-l2a'],bbox:[lngOf(x,n),latOf(y+1,n),lngOf(x+1,n),latOf(y,n)],datetime:`${from}T00:00:00Z/${to}T23:59:59Z`,limit:1000,
      fields:{include:['geometry','properties.datetime','properties.eo:cloud_cover','properties.sat:relative_orbit'],exclude:['assets','links']}};
    passes=this.post(STAC,ask).catch(()=>this.post(STAC,ask)).then(found=>choosePasses(found.features||[],[from,to]),e=>{throw Object.assign(Error('Snow is temporarily unavailable: '+e.message),{status:502});});
    this.regions.set(key,passes);if(this.regions.size>60)this.regions.delete(this.regions.keys().next().value);
    passes.catch(()=>{if(this.regions.get(key)===passes)this.regions.delete(key);});return passes;}
  // The service usually answers in a few seconds but now and then takes twenty: after `patience` the same is asked once
  // more, and the first good answer is used.
  async ask(url){
    const control=new AbortController(),send=()=>this.fetcher(url,{signal:AbortSignal.any([control.signal,AbortSignal.timeout(60000)])}).then(async r=>({status:r.status,ok:r.ok,body:Buffer.from(await r.arrayBuffer())}));
    const first=send(),usable=p=>p.then(r=>{if(!r.ok&&r.status!==404)throw r;return r;});
    try{return await Promise.any([usable(first),delay(this.patience,null,{signal:control.signal}).then(()=>usable(send()))]);}
    catch{return await first;}finally{control.abort();}}
  /** One pass's look at a block: PNG bytes, or null where it has no scene. Anything else throws: a failure is not bare ground. */
  async look(pass,z,x,y){
    await this.slot();
    try{let error;
      for(let attempt=0;attempt<2;attempt++)try{
        const r=await this.ask(lookURL(await this.search(pass,attempt>0),z,x,y));
        if(r.status===404){if(/no assets/i.test(r.body.toString()))return null;throw Error('mosaic not found');}
        if(!r.ok)throw Error(`Planetary Computer answered ${r.status}.`);
        const {body}=r;if(!isPng(body)||body.length>12000000)throw Error('Planetary Computer returned something other than an image.');
        return body;}catch(e){error=e;}
      throw Object.assign(Error('Snow is temporarily unavailable: '+error.message),{status:502});
    }finally{this.release();}}
  // Decoding, combining and cutting run off the HTTP event loop: → [{level, x, y, bytes}].
  combine(years,levels){
    if(!this.worker){const worker=this.worker=new Worker(new URL('./snow-worker.mjs',import.meta.url));worker.unref();
      const stop=error=>{if(this.worker!==worker)return;this.worker=null;for(const j of this.jobs.values())j.reject(error);this.jobs.clear();};
      worker.on('error',stop);worker.on('exit',()=>stop(Error('Snow processing stopped. Try again.')));
      worker.on('message',({id,tiles,error})=>{const j=this.jobs.get(id);if(!j)return;this.jobs.delete(id);if(!this.jobs.size)worker.unref();if(error)j.reject(Error(error));else j.resolve(tiles);});}
    const id=++this.next;this.worker.ref();
    return new Promise((resolve,reject)=>{this.jobs.set(id,{resolve,reject});this.worker.postMessage({id,years,edge:EDGE,levels});});}
  /** The snow tile (PNG bytes) for a Hike Season window, or null where no year was ever seen clearly. */
  async tile(window,z,x,y){
    const w=parseWindow(window,new Date(this.now()).toISOString().slice(0,10));
    if(!w||w.kind!=='season')throw Object.assign(Error('Unknown snow window.'),{status:400});
    if(![z,x,y].every(Number.isInteger)||z<SNOW_MIN||z>SNOW_MAX||x<0||y<0||x>=2**z||y>=2**z)throw Object.assign(Error('Invalid snow tile.'),{status:400});
    const hit=this.store.get(tileKey(window,z,x,y));
    if(hit){if(hit.stale)this.block(window,w,z,x,y).catch(()=>{});return hit.body.length?hit.body:null;}
    const {zoom}=blockFor(z),made=this.recent.get(`${window}/${zoom}/${x>>z-zoom}/${y>>z-zoom}`)||await this.block(window,w,z,x,y);
    return made.get(`${z}/${x}/${y}`)??null;}
  /** Makes the snow along a saved hike ahead of time, so its Hike Season view is ready when it is opened. Best effort, one
   *  block at a time, at most `limit` (a long trail's first ones). */
  async prefetch(points,start,limit=8){
    const at=Date.parse(start||''),today=new Date(this.now()).toISOString().slice(0,10);if(!Number.isFinite(at)||!Array.isArray(points)||!points.length)return 0;
    const window=seasonWindow(start,today)?.key,want=new Map();if(!window||this.warming)return 0;
    for(const z of [13,11])for(const p of points){const n=2**z,x=Math.floor((p.lng+180)/360*n),y=Math.floor((1-Math.asinh(Math.tan(p.lat*Math.PI/180))/Math.PI)/2*n);
      if(!(x>=0&&y>=0&&x<n&&y<n))continue;const {zoom}=blockFor(z),key=[zoom,x>>z-zoom,y>>z-zoom].join('/');if(!want.has(key)&&want.size<limit)want.set(key,[z,x,y]);}
    // A hike being edited saves often: one preparation at a time.
    this.warming=true;let made=0;
    try{for(const t of want.values())if(!this.store.get(tileKey(window,...t))){await this.tile(window,...t);made++;}}catch{/* made when it is looked at */}finally{this.warming=false;}
    return made;}
  /** Makes the block a tile lies in, once however many of its tiles are asked for: zoom/x/y → PNG bytes or null. */
  block(window,w,z,x,y){
    const {zoom,levels}=blockFor(z),bx=x>>z-zoom,by=y>>z-zoom,key=`${window}/${zoom}/${bx}/${by}`;
    if(this.pending.has(key))return this.pending.get(key);
    const task=(async()=>{// If a look fails, the ones that came are used when the block is asked for again.
      const got=this.halfway.get(key)||new Map();this.halfway.set(key,got);if(this.halfway.size>8)this.halfway.delete(this.halfway.keys().next().value);
      const years=await Promise.all(w.ranges.map(async range=>{const passes=await this.passes(range,zoom,bx,by);
        return {days:(Date.parse(range[1])-Date.parse(range[0]))/864e5+1,looks:await Promise.all(passes.map(async p=>{const name=p.day+'/'+p.orbit;
          if(!got.has(name))got.set(name,await this.look(p,zoom,bx,by));return {at:p.at,bytes:got.get(name)};}))};}));
      this.halfway.delete(key);const made=new Map();
      const fresh=levels.map(level=>({level,n:4/2**level}));
      const tiles=years.some(q=>q.looks.some(l=>l.bytes))?await this.combine(years,levels):fresh.flatMap(({level,n})=>Array.from({length:n*n},(_,i)=>({level,x:i%n,y:i/n|0,bytes:null})));
      this.store.batch(()=>{for(const t of tiles){const n=4/2**t.level,at=[zoom+2-t.level,bx*n+t.x,by*n+t.y],bytes=t.bytes?Buffer.from(t.bytes):null;
        made.set(at.join('/'),bytes);this.store.put(tileKey(window,...at),bytes||NONE);}});
      // Short of disk, the store keeps nothing: the last blocks stay in memory, or each of their 16 tiles would fetch it all again.
      if(this.store.free()<this.store.minFree){this.recent.delete(key);this.recent.set(key,made);if(this.recent.size>16)this.recent.delete(this.recent.keys().next().value);}
      return made;})();
    this.pending.set(key,task);task.finally(()=>this.pending.delete(key)).catch(()=>{});return task;}
}
