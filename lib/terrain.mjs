import http from 'node:http';
import {PNG} from 'pngjs';
import {distance,validCoordinate} from './geo.mjs';
import {TileStore,GB} from './tilecache.mjs';
import {climb} from '../public/geo.js';
import {Worker} from 'node:worker_threads';
import {scheduler} from 'node:timers/promises';
export {climb} from '../public/geo.js';
// Elevation tiles (Terrarium PNG). Zoom 10+ comes from the server lidar tiler (cluster/lidar: USGS 3DEP 1 m, one pod
// and SSD per cluster node) when LIDAR_URLS is set; everything else, and any time the cluster cannot answer, from the
// global Mapzen/AWS model (~30 m in the US), cached here. Each area always goes to the same pod (sharded by its zoom-13
// parent tile) so that pod's SSD holds the lidar for it.
// Lidar from zoom 10: below it the global model (a different ground by metres to a hundred metres in steep country,
// and not even consistent between its own zooms). Where a model tile met a lidar tile in 3D, the mesh stood a wall
// along the tile edge; from zoom 10 down that is only near the horizon.
// Tiles are shared among the pods by their zoom-13 area (SHARD_Z), as before, so each pod keeps its sources.
export const LIDAR_MIN=10;
const SHARD_Z=13,MAX_Z=17,AWS_MAX=15;
// Across the date line a segment runs the short way round, as its distance does.
const shortLng=(a,b)=>{const d=b.lng-a.lng;return d>180?d-360:d<-180?d+360:d;},wrapLng=l=>l>180?l-360:l<-180?l+360:l;
const pngSize=b=>b.length>24&&b.readUInt32BE(0)===0x89504e47?[b.readUInt32BE(16),b.readUInt32BE(20)]:[0,0];
// Measure along the box itself so nearly 360 degrees across the date line cannot look like a short route.
function gridSize({west,south,east,north}){
  if(!validCoordinate({lat:south,lng:west})||!validCoordinate({lat:north,lng:east})||east<=west||north<=south)return null;
  const metresPerDegree=111320*Math.cos((south+north)/2*Math.PI/180);
  const wide=(east-west)*metresPerDegree,tall=(north-south)*110540;
  if(wide>60000||tall>60000)return null;
  return {wide,tall,metresPerDegree};
}
export function watchGridBox(params){
  const values=params.getAll('bbox'),parts=values[0]?.split(',');
  if(values.length!==1||parts.length!==4||parts.some(p=>!p.trim()))throw Error('Invalid area.');
  const [west,south,east,north]=parts.map(Number),box={west,south,east,north};
  if(!gridSize(box))throw Error('Invalid area or side over 60 km.');
  return box;
}
/** The overnight want-list's route part: each route's bounding box with `buffer` metres all round, as
 *  [west, south, east, north] rounded outwards to 0.01 degrees. Boxes only: no names, ids, owners, points or times
 *  leave the app. Identical boxes are sent once; a box over 3 degrees a side (not a hike) is left out. */
export function routeBoxes(routes,buffer=5000,limit=1500){
  const out=new Map();
  for(const route of routes){
    const pts=(route?.points||[]).filter(validCoordinate);if(!pts.length)continue;
    let w=180,s=90,e=-180,n=-90;for(const p of pts){if(p.lng<w)w=p.lng;if(p.lng>e)e=p.lng;if(p.lat<s)s=p.lat;if(p.lat>n)n=p.lat;}
    const dLat=buffer/110540,dLng=buffer/(111320*Math.max(.1,Math.cos((s+n)/2*Math.PI/180)));
    const box=[Math.floor((w-dLng)*100)/100,Math.floor((s-dLat)*100)/100,Math.ceil((e+dLng)*100)/100,Math.ceil((n+dLat)*100)/100];
    if(box[0]<-180||box[2]>180||box[1]<-85||box[3]>85||box[2]-box[0]>3||box[3]-box[1]>3)continue;
    out.set(box.join(','),box);if(out.size>=limit)break;
  }
  return [...out.values()];
}
export class Terrain {
  // `slots`: lidar tiles asked of the cluster at once (each pod cuts a few at a time). `queue`: how many more may wait.
  // `ram`: bytes of finished tiles kept in memory, so a repeat view costs neither a pod round trip nor a decode (0: off).
  constructor(db,{lidar=[],budget=4*GB,dir=null,maxAge,minFree,slots=6,queue=160,ram=0,
    workers=Number(process.env.TERRAIN_WORKERS??2),decoded=Number(process.env.TERRAIN_DECODED_MB??128)*2**20}={}){this.db=db;this.queueLimit=queue;this.ram=new Map();this.ramBytes=0;this.ramLimit=ram;
    this.lidar=lidar.map(u=>new URL(u));this.down=this.lidar.map(()=>0);
    // Persistent connections: opening one from the app container into the cluster costs ~1 s on this host.
    this.agent=new http.Agent({keepAlive:true,keepAliveMsecs:20000,maxSockets:Math.max(6,slots)});this.pending=new Map();this.tiles=new Map();this.waiting=new Map();this.slots=slots;this.nextTile=0;this.rendered=new Map();this.joins=new Map();
    this.workers=Array(Math.max(1,Math.min(4,Number.isFinite(workers)?Math.trunc(workers):2))).fill(null);
    // Like ram, decoded is a byte budget. Only completed RGBA images count against it.
    this.decodedLimit=Number.isFinite(decoded)?Math.max(0,decoded):128*2**20;
    this.decodedBytes=0;this.decoding=new Map();this.images=new Map();
    // The global elevation model, kept here as it arrives (refreshed monthly; least used goes past the budget).
    this.store=new TileStore(db,'terrain_tiles',{budget,dir,...(maxAge?{maxAge}:{}),...(minFree!=null?{minFree}:{})});}
  shard(z,x,y){const d=Math.max(0,z-SHARD_Z),kx=x>>>d,ky=y>>>d;return (Math.imul(kx,73856093)^Math.imul(ky,19349663))>>>0;}
  lidarGet(i,path,{method='GET',payload=null,timeout=45000}={}){const u=this.lidar[i];return new Promise((resolve,reject)=>{
    const req=http.request({host:u.hostname,port:u.port,path,method,agent:this.agent,timeout,headers:payload?{'Content-Type':'application/json','Content-Length':Buffer.byteLength(payload)}:{}},res=>{const chunks=[];let size=0;
      res.on('data',c=>{size+=c.length;if(size>1500000){req.destroy(Error('Lidar tile too large.'));return;}chunks.push(c);});
      res.on('end',()=>res.statusCode>=200&&res.statusCode<300?resolve({bytes:Buffer.concat(chunks),source:res.headers['x-lidar']}):reject(Error(`Lidar tiler answered ${res.statusCode}.`)));
      // A pod that dies mid-response (restart, out of memory) closes the socket without an 'end'.
      res.on('close',()=>{if(!res.complete)reject(Object.assign(Error('Lidar tiler connection closed.'),{code:'ECONNRESET'}));});res.on('error',reject);});
    req.on('timeout',()=>req.destroy(Error('Lidar tiler timed out.')));req.on('error',reject);req.end(payload);});}
  async fromLidar(z,x,y){const n=this.lidar.length,first=this.shard(z,x,y)%n;
    for(let k=0;k<n;k++){const i=(first+k)%n;if(this.down[i]>Date.now())continue;
      try{const r=await this.lidarGet(i,`/terrain/${z}/${x}/${y}.png`,{timeout:120000}),[w,h]=pngSize(r.bytes);if(w!==256||h!==256)throw Error('Invalid lidar tile.');return r;}
      // Only an unreachable pod is skipped for a while; a slow first render or one bad tile is not the pod being down.
      catch(e){if(['ECONNREFUSED','ECONNRESET','EHOSTUNREACH','ENETUNREACH','EPIPE'].includes(e.code))this.down[i]=Date.now()+30000;}}
    return null;}
  // {bytes, source}: 'full'/'partial' (lidar covers all/part of the tile), 'none' (no lidar here; global model), 'retry'
  // (the tiler could not read a survey this time) or 'model' (served here without the cluster).
  // Finished tiles in memory, least recently used out first. Lidar and plain model tiles stay an hour (a new survey
  // or a model refresh shows within that); a stand-in for ground still being cut stays ten minutes.
  cached(key){const hit=this.ram.get(key);if(!hit)return null;
    if(hit.until<Date.now()){this.ram.delete(key);this.ramBytes-=hit.bytes.length;return null;}
    this.ram.delete(key);this.ram.set(key,hit);return {bytes:hit.bytes,source:hit.source};}
  remember(key,{bytes,source},ttl=3600000){if(!this.ramLimit||bytes.length>this.ramLimit)return;
    const old=this.ram.get(key);if(old){this.ram.delete(key);this.ramBytes-=old.bytes.length;}
    this.ram.set(key,{bytes,source,until:Date.now()+ttl});this.ramBytes+=bytes.length;
    while(this.ramBytes>this.ramLimit){const [k,v]=this.ram.entries().next().value;this.ram.delete(k);this.ramBytes-=v.bytes.length;}}
  // `patience` (ms; the map's tile route): a lidar tile not ready by then is answered with the global model cut to the
  // tile ('pending'), while the lidar goes on being cut for the next ask. Without it (profiles, samples) the real tile is awaited.
  async tileInfo(z,x,y,signal,{patience=Infinity}={}){
    if(![z,x,y].every(Number.isInteger)||z<0||z>MAX_Z||x<0||y<0||x>=2**z||y>=2**z)throw Error('Invalid terrain tile.');
    signal?.throwIfAborted();const key=`${z}/${x}/${y}`,ready=this.cached(key);if(ready)return ready;
    let job=this.tiles.get(key);const lidar=this.lidar.length&&z>=LIDAR_MIN;
    // Only lidar tiles can pile up (they wait for the cluster's slots); model tiles are always served.
    if(!job){
      // A full queue lets go of its oldest waiting tile (asked for longest ago, so least likely still on screen)
      // instead of refusing the newest.
      if(lidar&&this.waiting.size>=this.queueLimit){const [oldest,queued]=this.waiting.entries().next().value;this.waiting.delete(oldest);this.tiles.delete(oldest);
        queued.reject(Object.assign(Error('Terrain is busy. Try again in a moment.'),{status:503}));}
      job={clients:0};this.tiles.set(key,job);
      job.promise=this.loadTile(z,x,y,key).then(r=>{if(r.source==='full'||r.source==='partial'||r.source==='none'||(r.source==='model'&&!lidar))this.remember(key,r);return r;})
        .finally(()=>{if(this.tiles.get(key)===job)this.tiles.delete(key);});job.promise.catch(()=>{});}
    const patient=!(lidar&&patience<Infinity);
    if(patient&&!this.waiting.has(key))return job.promise;
    // A second request (including a profile sample) may still need the same queued tile.
    job.clients++;let stay=false;const close=()=>{if(stay||--job.clients||this.tiles.get(key)!==job)return;const queued=this.waiting.get(key);
      if(queued){this.waiting.delete(key);this.tiles.delete(key);queued.reject(signal.reason);}};
    signal?.addEventListener('abort',close,{once:true});let timer;
    try{
      if(patient)return await job.promise;
      const first=await Promise.race([job.promise.then(r=>r,()=>null),new Promise(resolve=>{timer=setTimeout(resolve,patience,null);})]);
      if(first)return first;
      signal?.throwIfAborted();stay=true;// answered with the stand-in: its lidar stays in the queue for the next ask
      return await this.standIn(z,x,y,key);
    }finally{clearTimeout(timer);signal?.removeEventListener('abort',close);}
  }
  // A 512-px tile of zoom z: the four 256-px tiles of zoom z+1 joined (the same ground and detail in a quarter of the
  // requests). Its source is its least settled child's, so a join with any stand-in in it is kept only as briefly.
  async tile512(z,x,y,signal,options){
    if(![z,x,y].every(Number.isInteger)||z<0||z>=MAX_Z||x<0||y<0||x>=2**z||y>=2**z)throw Error('Invalid terrain tile.');
    signal?.throwIfAborted();const key=`512/${z}/${x}/${y}`,ready=this.cached(key);if(ready)return ready;
    const kids=await Promise.all([[0,0],[1,0],[0,1],[1,1]].map(([dx,dy])=>this.tileInfo(z+1,2*x+dx,2*y+dy,signal,options)));
    const rank=['full','partial','none','model','retry','pending'],source=kids.map(k=>k.source).sort((a,b)=>rank.indexOf(b)-rank.indexOf(a))[0];
    // Requests for the same tile at once share one join (of the same four children).
    let join=this.joins.get(key);
    if(!join||join.kids.some((b,i)=>b!==kids[i].bytes)){const mine={kids:kids.map(k=>k.bytes)};join=mine;this.joins.set(key,mine);
      mine.promise=this.renderTile({join:mine.kids}).then(bytes=>{const out={bytes,source};
        if(['full','partial','none'].includes(source)||(source==='model'&&!(this.lidar.length&&z+1>=LIDAR_MIN)))this.remember(key,out);return out;})
        .finally(()=>{if(this.joins.get(key)===mine)this.joins.delete(key);});}
    return join.promise;
  }
  async standIn(z,x,y,key){const hit=this.cached('m:'+key);if(hit)return hit;
    const d=Math.max(0,z-AWS_MAX),bytes=await this.model(z-d,x>>>d,y>>>d),out={bytes:await this.renderTile({bytes,z,x,y,d}),source:'pending'};
    this.remember('m:'+key,out,600000);return out;}
  async loadTile(z,x,y,key){
    let lidar;if(this.lidar.length&&z>=LIDAR_MIN){
      if(this.slots)this.slots--;else await new Promise((resolve,reject)=>this.waiting.set(key,{resolve,reject}));
      // The slot goes to the newest waiting tile: after a fast pan that is where the camera has come to rest.
      try{lidar=await this.fromLidar(z,x,y);}finally{let next;for(const k of this.waiting.keys())next=k;if(next===undefined)this.slots++;
        else{const queued=this.waiting.get(next);this.waiting.delete(next);queued.resolve();}}}
    const d=lidar?0:Math.max(0,z-AWS_MAX),bytes=lidar?.bytes||await this.model(z-d,x>>>d,y>>>d);
    // Compare actual source bytes, so a survey update or model refresh replaces the rendered tile immediately.
    const hit=this.rendered.get(key);
    let rendered=hit?.d===d&&bytes.equals(hit.input)?hit.output:null;
    if(!rendered){
      rendered=await this.renderTile({bytes,z,x,y,d});
      if(bytes.length+rendered.length<=1024*1024){
        this.rendered.set(key,{d,input:bytes,output:rendered});
        if(this.rendered.size>32)this.rendered.delete(this.rendered.keys().next().value);
      }
    }
    return {bytes:rendered,source:lidar?(['full','partial','none','retry'].includes(lidar.source)?lidar.source:'retry'):'model'};
  }
  // PNG decoding, hole repair and enlargement run off the HTTP event loop.
  startWorker(index){
    const worker=new Worker(new URL('./terrain-worker.mjs',import.meta.url)),jobs=new Map();
    const slot=this.workers[index]={worker,jobs};
    // Late exit events from a timed-out worker must leave its replacement alone.
    const fail=error=>{if(this.workers[index]!==slot)return;this.workers[index]=null;
      for(const job of jobs.values()){clearTimeout(job.timer);job.reject(error);}jobs.clear();};
    worker.on('error',fail);worker.on('exit',()=>fail(Error('Terrain processing stopped. Try again.')));
    worker.on('message',({id,bytes,error})=>{
      const job=jobs.get(id);if(!job)return;clearTimeout(job.timer);jobs.delete(id);if(!jobs.size)worker.unref();
      if(error)job.reject(Error(error));else job.resolve(bytes&&Buffer.from(bytes));
    });
    slot.timeout=()=>{fail(Error('Terrain processing timed out. Try again.'));worker.terminate();};
    return slot;
  }
  renderTile(tile){
    let index=0;
    for(let i=1;i<this.workers.length;i++)if((this.workers[i]?.jobs.size||0)<(this.workers[index]?.jobs.size||0))index=i;
    const {worker,jobs,timeout}=this.workers[index]||this.startWorker(index),id=++this.nextTile;
    return new Promise((resolve,reject)=>{
      worker.postMessage({id,...tile});worker.ref();
      jobs.set(id,{resolve,reject,timer:setTimeout(timeout,30000)});
    });
  }
  async tile(z,x,y){return (await this.tileInfo(z,x,y)).bytes;}
  // Warms the cluster's caches along a saved route or track, so its profile and 3D view load fast later. Best effort.
  async prefetch(points){if(!this.lidar.length||!Array.isArray(points)||points.length<2)return;
    // Warm at most what the pods accept. Long tracks yield between batches so other requests can run.
    await scheduler.yield();let full=0,samples=0;
    const want=new Map(),add=(z,lat,lng)=>{const n=2**z,x=Math.floor((lng+180)/360*n),y=Math.floor((1-Math.asinh(Math.tan(lat*Math.PI/180))/Math.PI)/2*n);if(x<0||y<0||x>=n||y>=n)return;const i=this.shard(z,x,y)%this.lidar.length;if(!want.has(i))want.set(i,new Set());const set=want.get(i);if(set.size<2000){set.add(`${z},${x},${y}`);if(set.size===2000)full++;}};
    for(let i=1;i<points.length&&full<this.lidar.length;i++){const a=points[i-1],b=points[i],steps=Math.min(200,Math.ceil(distance([a,b])/150));for(let s=0;s<=steps;s++){const t=s/(steps||1),lat=a.lat+(b.lat-a.lat)*t,lng=a.lng+(b.lng-a.lng)*t;for(const z of [13,14,15,16])add(z,lat,lng);if(++samples%2048===0)await scheduler.yield();}}
    for(const [i,set] of want){if(this.down[i]>Date.now())continue;const tiles=[...set].map(k=>k.split(',').map(Number));this.lidarGet(i,'/prefetch',{method:'POST',payload:JSON.stringify({tiles}),timeout:10000}).catch(()=>{});}
  }
  // The overnight want-list (cluster/lidar/night.py): every pod gets the whole list of boxes and keeps its own share.
  // Sent to `pods` (indices; all by default). Returns the pods that did not take it, to be sent it again.
  async want(boxes,pods=this.lidar.map((_,i)=>i)){const payload=JSON.stringify({boxes}),missed=[];
    await Promise.all(pods.map(i=>this.lidarGet(i,'/want',{method:'POST',payload,timeout:10000}).catch(()=>{missed.push(i);})));return missed.sort((a,b)=>a-b);}
  async model(z,x,y){
    const key=`${z}/${x}/${y}`,hit=this.store.get(key);
    if(hit){if(hit.stale&&this.pending.size<6)this.fetchModel(key).catch(()=>{});return hit.body;}
    return this.fetchModel(key);
  }
  // One download per tile at a time; stored the moment it arrives.
  fetchModel(key){if(this.pending.has(key))return this.pending.get(key);
    const promise=(async()=>{let bytes;try{const r=await fetch(`https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${key}.png`,{signal:AbortSignal.timeout(15000)});if(!r.ok)throw Error();bytes=Buffer.from(await r.arrayBuffer());}catch{throw Error('Elevation tiles are temporarily unavailable.');}
      if(bytes.length>1000000)throw Error('Invalid elevation tile.');await this.renderTile({kind:'validate',bytes});
      this.store.put(key,bytes);return bytes;})().finally(()=>this.pending.delete(key));
    this.pending.set(key,promise);return promise;}

  async decode(key,z,tx,ty){
    const {bytes,source}=await this.tileInfo(z,tx,ty),data=await this.renderTile({kind:'decode',bytes});
    const image={data,source};
    // A stand-in for lidar is used once: the next sample asks again.
    if(data.byteLength>this.decodedLimit||(this.lidar.length&&z>=LIDAR_MIN&&!['full','partial','none'].includes(source)))return image;
    this.images.set(key,image);this.decodedBytes+=data.byteLength;
    while(this.decodedBytes>this.decodedLimit){
      const [k,v]=this.images.entries().next().value;this.images.delete(k);this.decodedBytes-=v.data.byteLength;
    }
    return image;
  }
  async pixel(z,X,Y){const n=2**z*256;X=Math.min(n-1,Math.max(0,X));Y=Math.min(n-1,Math.max(0,Y));const tx=Math.floor(X/256),ty=Math.floor(Y/256),key=`${z}/${tx}/${ty}`;
    let image=this.images.get(key);
    if(image){this.images.delete(key);this.images.set(key,image);}
    else{
      if(!this.decoding.has(key))this.decoding.set(key,this.decode(key,z,tx,ty).finally(()=>this.decoding.delete(key)));
      image=await this.decoding.get(key);
    }
    const {data,source}=image,i=((Y-ty*256)*256+(X-tx*256))*4;
    return {value:data[i]*256+data[i+1]+data[i+2]/256-32768,source};}
  // Bilinear sampling: nearest-pixel lookups step between cells and inflate climb totals. With the lidar tiler, zoom-15
  // tiles (~4 m pixels from the 1 m survey); otherwise zoom 12 of the ~38 m global model.
  // The phone supplies its usual 1.5 km of padding. Probe that local terrain before spending another
  // 2.5 km per side. If the wider box would exceed coverage or the request limit, keep the usable local grid.
  async watchGrid(box,adaptive,onBounds){
    let size=gridSize(box),limit=64;
    if(!size)throw Error('Invalid terrain area.');
    if(adaptive){
      const dx=2500/size.metresPerDegree,dy=2500/110540;
      const wider={west:box.west-dx,south:box.south-dy,east:box.east+dx,north:box.north+dy};
      const widerSize=gridSize(wider);
      if(widerSize){
        const probe=await this.grid(box,16,16);
        if(Math.max(...probe)-Math.min(...probe)>800){box=wider;size=widerSize;limit=96;}
      }
    }
    const {wide,tall}=size,long=Math.max(wide,tall),cols=Math.max(8,Math.round(limit*wide/long)),rows=Math.max(8,Math.round(limit*tall/long));
    onBounds?.(box); // Start optional map work alongside the final height samples.
    return {...box,cols,rows,heights:await this.grid(box,cols,rows),...(adaptive?{adaptive:true}:{})};
  }
  /** Heights (whole metres) on a rows×cols grid over a box, north row first: the Watch's wireframe terrain. Bilinear from
   *  the zoom-12 global model (~38 m pixels; the grid is much coarser), so no lidar work is queued for it. */
  async grid(box,cols,rows){
    if(![cols,rows].every(n=>Number.isInteger(n)&&n>=2&&n<=96))throw Error('Invalid terrain dimensions.');
    if(!gridSize(box))throw Error('Invalid terrain area.');
    const {west,south,east,north}=box,z=12,n=2**z*256,heights=new Array(cols*rows);
    const at=async(lat,lng)=>{const xf=(lng+180)/360*n-0.5,yf=(1-Math.asinh(Math.tan(lat*Math.PI/180))/Math.PI)/2*n-0.5,x0=Math.floor(xf),y0=Math.floor(yf),fx=xf-x0,fy=yf-y0;
      const [a,b,c,d]=(await Promise.all([this.pixel(z,x0,y0),this.pixel(z,x0+1,y0),this.pixel(z,x0,y0+1),this.pixel(z,x0+1,y0+1)])).map(v=>v.value);
      return Math.round(a*(1-fx)*(1-fy)+b*fx*(1-fy)+c*(1-fx)*fy+d*fx*fy);};
    for(let r=0;r<rows;r++){const lat=north-(north-south)*r/(rows-1);
      await Promise.all(Array.from({length:cols},async(_,c)=>{heights[r*cols+c]=await at(lat,west+(east-west)*c/(cols-1));}));}
    return heights;}
  async sample(p){const z=this.lidar.length?15:12,n=2**z*256,xf=(p.lng+180)/360*n-0.5,yf=(1-Math.asinh(Math.tan(p.lat*Math.PI/180))/Math.PI)/2*n-0.5,x0=Math.floor(xf),y0=Math.floor(yf),fx=xf-x0,fy=yf-y0;
    const px=await Promise.all([this.pixel(z,x0,y0),this.pixel(z,x0+1,y0),this.pixel(z,x0,y0+1),this.pixel(z,x0+1,y0+1)]),[a,b,c,d]=px.map(v=>v.value);
    return {value:a*(1-fx)*(1-fy)+b*fx*(1-fy)+c*(1-fx)*fy+d*fx*fy,lidar:px.every(v=>v.source==='full'||v.source==='partial')};}
  async profile(points,{spans=[],breaks=new Set()}={}){
    // No distance is travelled into a break index (the first point after a pause on a recorded track).
    // Fixed spatial resolution for every route. Restart the grid at each segment and include both endpoints.
    const step=20,samples=[{...points[0],distance:0,seg:0}];
    let traveled=0,next=step,seg=0;
    for(let i=1;i<points.length;i++){
      const a=points[i-1],b=points[i];
      if(breaks.has(i)){
        seg++;samples.push({...b,distance:traveled,seg});next=traveled+step;continue;
      }
      const d=distance([a,b]),end=traveled+d;
      if(samples.length+(end-next)/step>100000)throw Error('Route too long for a 20 m elevation profile.');
      while(next<end){
        const t=(next-traveled)/d;
        samples.push({lat:a.lat+(b.lat-a.lat)*t,lng:wrapLng(a.lng+shortLng(a,b)*t),distance:next,seg});
        next+=step;
      }
      traveled=end;
      if((i===points.length-1||breaks.has(i+1))&&samples.at(-1).distance!==end)samples.push({...b,distance:end,seg});
    }
    let lidar=0;
    for(let i=0;i<samples.length;i+=16)await Promise.all(samples.slice(i,i+16).map(async p=>{const v=await this.sample(p);p.altitude=v.value;if(v.lidar)lidar++;}));
    // Under a bridge the bare-earth survey is right, but a culvert's road embankment (or a footbridge's road cut) is not the
    // path: replace samples inside those stretches with a straight line between the ground on either side.
    for(const [from,to] of spans){const inside=samples.filter(p=>p.distance>from&&p.distance<to);if(!inside.length)continue;
      const before=samples.filter(p=>p.distance<=from).at(-1),after=samples.find(p=>p.distance>=to);if(!before||!after)continue;
      for(const p of inside)p.altitude=before.altitude+(after.altitude-before.altitude)*(p.distance-before.distance)/((after.distance-before.distance)||1);}
    // Count climb only once it exceeds a 3 m dead-band, filtering DEM noise
    // (checked against a recorded 9.2 mi hike: 1,262 ft reported by the recording app, 1,354 ft here).
    const segs=[];for(const p of samples)(segs[p.seg]??=[]).push(p.altitude);
    const {gain,loss}=segs.filter(Boolean).map(a=>climb(a)).reduce((t,c)=>({gain:t.gain+c.gain,loss:t.loss+c.loss}),{gain:0,loss:0});
    return {samples,gain,loss,min:samples.reduce((m,p)=>Math.min(m,p.altitude),Infinity),max:samples.reduce((m,p)=>Math.max(m,p.altitude),-Infinity),...(lidar>samples.length/2?{resolution:`USGS 1 m lidar survey (bare earth)${lidar<samples.length?'; part of the route uses the ~30 m model':''}`,attribution:'USGS 3D Elevation Program',lidar:true}:{resolution:'~30–40 m terrain model; approximate, not surveyed',attribution:'Mapzen/AWS open elevation data',lidar:false})};
  }
}


// Enlarges part of a Terrarium tile (bilinear on elevation, not on colour bytes) to a full 256 px tile.
/** One 512-px Terrarium tile from its four 256-px children (decoded PNGs in the order NW, NE, SW, SE): the pixels are
 *  copied, never resampled, so every elevation is exactly its child's. A light deflate: it is cut once and cached. */
export function joinTiles(children){
  const out=new PNG({width:512,height:512});
  children.forEach((png,i)=>{if(png.width!==256||png.height!==256)throw Error('Invalid terrain dimensions.');
    const ox=(i&1)*256,oy=(i>>1)*256;for(let row=0;row<256;row++)png.data.copy(out.data,((oy+row)*512+ox)*4,row*1024,row*1024+1024);});
  return PNG.sync.write(out,{deflateLevel:3});
}
export function enlarge(png,d,ox,oy){const f=1<<d,out=new PNG({width:256,height:256}),src=png.data,at=(x,y)=>{x=Math.min(255,Math.max(0,x));y=Math.min(255,Math.max(0,y));const i=(y*256+x)*4;return src[i]*256+src[i+1]+src[i+2]/256-32768;};
  for(let y=0;y<256;y++)for(let x=0;x<256;x++){const sx=(ox*256+x+.5)/f-.5,sy=(oy*256+y+.5)/f-.5,x0=Math.floor(sx),y0=Math.floor(sy),fx=sx-x0,fy=sy-y0;
    const e=at(x0,y0)*(1-fx)*(1-fy)+at(x0+1,y0)*fx*(1-fy)+at(x0,y0+1)*(1-fx)*fy+at(x0+1,y0+1)*fx*fy,v=Math.min(65535.996,Math.max(0,e+32768)),i=(y*256+x)*4;
    out.data[i]=Math.floor(v/256);out.data[i+1]=Math.floor(v)%256;out.data[i+2]=Math.floor((v-Math.floor(v))*256);out.data[i+3]=255;}
  return PNG.sync.write(out);}
