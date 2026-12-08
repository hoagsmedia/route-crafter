import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openPlanner} from './support/planner.mjs';

// Offline route editing: the walking network is saved with each offline map in 1/50° cells (public/offline-network.js)
// and snapping falls back to it with no signal. Maps with missing pieces finish on their own when the server answers.
const origin='https://home.example';
function memoryPacks(){const rows=new Map();
  const db={close(){},transaction(){let pending=0;const t={};
    const req=read=>{pending++;const q={};setImmediate(()=>{q.result=read();q.onsuccess?.();if(--pending===0)setImmediate(()=>{if(!pending)t.oncomplete?.();});});return q;};
    t.objectStore=()=>({get:id=>req(()=>structuredClone(rows.get(id))),getAll:()=>req(()=>[...rows.values()].map(v=>structuredClone(v))),
      put:v=>{rows.set(v.id,structuredClone(v));return req(()=>v.id);},delete:id=>{rows.delete(id);return req(()=>undefined);}});return t;}};
  return {rows,open(){const r={result:db};setImmediate(()=>r.onsuccess?.());return r;}};}
function browser(t,cache=new Map()){
  const globals={window:new EventTarget(),location:{origin},indexedDB:memoryPacks(),
    caches:{open:async()=>({match:async k=>cache.get(typeof k==='string'?k:k.url)?.clone(),put:async(k,v)=>{cache.set(k,v);},keys:async()=>[],delete:async k=>cache.delete(k)})}};
  for(const [k,v] of Object.entries(globals)){globalThis[k]=v;t.after(()=>delete globalThis[k]);}
  return cache;
}
const cellOf=url=>url.match(/network-cell\/(-?\d+)\/(-?\d+)\.json$/).slice(1).map(Number);
// A path along latitude 37.01 from -119.03 to -118.97: it crosses the cell edges at -119.02, -119.00 and -118.98.
const LAT=37.01,lons=[-119.03,-119.02,-119.01,-119.0,-118.99,-118.98,-118.97];
function cellNetwork(i,j){const w=j/50,e=(j+1)/50,nodes=lons.map((lon,k)=>({type:'node',id:k+1,lat:LAT,lon}));
  // Each cell holds the whole ways that touch it, as the server sends them; here one way per edge between nodes.
  const ways=[];for(let k=0;k<lons.length-1;k++)if(lons[k+1]>=w&&lons[k]<=e&&Math.floor(LAT*50)===i)ways.push({type:'way',id:100+k,nodes:[k+1,k+2],tags:{highway:'path',name:'Long Trail'}});
  const used=new Set(ways.flatMap(w=>w.nodes));return {elements:[...nodes.filter(n=>used.has(n.id)),...ways]};}

test('network cells cover each box once, and a very large map saves none',async()=>{
  globalThis.location={origin};
  try{const {networkCells,MAX_NETWORK_CELLS}=await import('../public/offline-network.js');
    const cells=networkCells([{s:37.001,n:37.019,w:-119.001,e:-118.979},{s:37.005,n:37.006,w:-118.99,e:-118.985}]);
    assert.deepEqual(cells.map(cellOf).sort(),[[1850,-5951],[1850,-5950],[1850,-5949]].sort());
    assert.ok(MAX_NETWORK_CELLS>=100);
    assert.deepEqual(networkCells([{s:36,n:38,w:-120,e:-118}]),[]);
  }finally{delete globalThis.location;}
});

test('a downloaded route map saves its walking network, one cell at a time, and edits snap on it offline',async t=>{
  const cache=browser(t);
  const {downloadPack,TILE_CACHE}=await import('../public/packs.js'),{snapSaved}=await import('../public/offline-network.js');
  let running=0,most=0;
  t.mock.method(globalThis,'fetch',async url=>{
    if(url==='/api/elevation-weather/pack')return new Response(null,{status:503});
    if(url.includes('/api/network-cell/')){running++;most=Math.max(most,running);await new Promise(r=>setTimeout(r,2));running--;
      return Response.json(cellNetwork(...cellOf(url)));}
    return new Response(new Uint8Array(10),{headers:{'content-type':'image/png'}});
  });
  const route=lons.map(lng=>({lat:LAT,lng}));
  const pack=await downloadPack({name:'Long Trail',area:{route,buffer:200},layers:['terrain'],id:'route:hike',routeId:'hike',routeUpdatedAt:'v1'});
  const cells=pack.urls.filter(u=>u.includes('/api/network-cell/'));
  assert.ok(cells.length>=4,'every cell along the route');assert.equal(pack.failed,0);assert.equal(pack.net,true);
  assert.equal(most,1,'the server is asked for one network cell at a time');
  // Offline: a leg across three cells routes on the joined network, along the trail.
  const leg=await snapSaved({start:{lat:LAT+.0003,lng:-119.025},end:{lat:LAT,lng:-118.975}},TILE_CACHE);
  assert.equal(leg.stale,true);assert.ok(leg.points.length>=5);
  assert.ok(leg.points.every(p=>Math.abs(p.lat-LAT)<.001),'it follows the trail');
  // Nowhere near a saved map: nothing, so the caller tries its other offline network.
  assert.equal(await snapSaved({start:{lat:40,lng:-110},end:{lat:40.001,lng:-110}},TILE_CACHE),null);
  assert.ok(cache.size>0);
});

test('maps with missing tiles, or without their network, finish on their own once the server answers',async t=>{
  browser(t);
  const {downloadPack,listPacks,resumePacks,needsResume,runRouteDownload,routeDownloads}=await import('../public/packs.js');
  let down=true,healthChecks=0;const asked=[];
  t.mock.method(globalThis,'fetch',async url=>{
    if(url==='/healthz'){healthChecks++;if(down)throw new TypeError('offline');return Response.json({ok:true});}
    if(url==='/api/elevation-weather/pack')return new Response(null,{status:503});
    asked.push(url);if(down)throw new TypeError('offline');
    if(url.includes('/api/network-cell/'))return Response.json({elements:[]});
    return new Response(new Uint8Array(10),{headers:{'content-type':'image/png'}});
  });
  const area={bounds:{s:37.001,n:37.003,w:-119.003,e:-119.001}};
  const partial=await downloadPack({name:'Ridge',area,layers:['terrain'],id:'ridge'});
  assert.equal(partial.failed,partial.tiles,'no signal: everything is missing');assert.ok(needsResume(partial));
  const toasts=[];
  await resumePacks({toast:m=>toasts.push(m),soon:true});
  assert.equal((await listPacks())[0].failed,partial.tiles,'the server does not answer: nothing is tried');assert.equal(healthChecks,1);
  await resumePacks({toast:m=>toasts.push(m)});assert.equal(healthChecks,1,'not asked again within ten minutes');
  down=false;asked.length=0;
  await resumePacks({toast:m=>toasts.push(m),soon:true});
  const done=(await listPacks())[0];
  assert.equal(done.failed,0);assert.equal(needsResume(done),false);assert.deepEqual(toasts,['“Ridge” saved offline']);
  assert.equal(asked.length,partial.tiles,'only the missing pieces');
  // A map saved before the network went with maps gains it, quietly; one already downloading is left alone.
  const {rows}=globalThis.indexedDB;const old={...done,id:'old',net:undefined,urls:done.urls.filter(u=>!u.includes('/network-cell/')),tiles:done.urls.length-1};
  rows.set('old',old);rows.delete('ridge');assert.ok(needsResume(old));
  let release;const busy=runRouteDownload('old','Old',new AbortController(),()=>new Promise(r=>release=r));
  await resumePacks({toast:m=>toasts.push(m),soon:true});assert.equal((await listPacks())[0].net,undefined);
  release(old);await busy;assert.equal(routeDownloads.size,0);
  await resumePacks({toast:m=>toasts.push(m),soon:true});
  const fixed=(await listPacks())[0];assert.equal(fixed.net,true);assert.ok(fixed.urls.some(u=>u.includes('/network-cell/')));
  assert.equal(toasts.length,1);
  // Removed from the device, or saved before the current map format: left for the person to download again.
  for(const changes of [{removed:true},{v:1}])assert.equal(needsResume({...fixed,failed:3,...changes}),false);
});

test('the server answers one network cell of the walking network',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'rc-cell-test-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  Object.assign(process.env,{DATA_DIR:dir,AUTH_MODE:'development',HOST:'127.0.0.1',PROXY_PORT:'',SOCKET_PATH:'',OWNER_LOGIN:'developer@localhost',LIDAR_URLS:'',TRAILS_URL:'',OSM_FIXTURE:new URL('./fixtures/network.json',import.meta.url).pathname});
  const request=await openPlanner();
  const r=await request('/api/network-cell/1850/-5950.json');
  assert.equal(r.status,200);const net=JSON.parse(r.bytes);
  assert.ok(net.elements.some(e=>e.type==='way'&&e.tags?.name==='Test trail'));
  for(const bad of ['/api/network-cell/9000/0.json','/api/network-cell/0/9000.json'])assert.equal((await request(bad)).status,400);
});

test('joined cells keep every piece of a split street and keep made-up ids apart',async()=>{
  globalThis.location={origin};
  try{const {joinCells}=await import('../public/offline-network.js'),{routeOnGraph}=await import('../public/routing.js');
    const n=(id,lat,lon)=>({type:'node',id,lat,lon});
    // Cell 0: a street split into two pieces with one id (sidewalk marking), and a detected sidewalk with made-up ids.
    const a={elements:[n(1,37,-119),n(2,37,-118.999),n(3,37,-118.998),n(-1e12,37.0005,-118.998),
      {type:'way',id:7,nodes:[1,2],tags:{highway:'residential'}},{type:'way',id:7,nodes:[2,3],tags:{highway:'residential',sidewalk:'no'}},
      {type:'way',id:-1e12,nodes:[3,-1e12],tags:{highway:'footway','rc:detected':'yes'}}]};
    // Cell 1: the same made-up ids for a different sidewalk far away, and the shared street piece again.
    const b={elements:[n(2,37,-118.999),n(3,37,-118.998),n(-1e12,37.02,-118.97),n(4,37.02,-118.971),
      {type:'way',id:7,nodes:[2,3],tags:{highway:'residential',sidewalk:'no'}},{type:'way',id:-1e12,nodes:[4,-1e12],tags:{highway:'footway','rc:detected':'yes'}}]};
    const net=joinCells([a,b]),ways=net.elements.filter(e=>e.type==='way');
    assert.equal(ways.filter(w=>w.id===7).length,2,'both street pieces, the shared one once');
    assert.equal(ways.filter(w=>typeof w.id==='string').length,2,'the two sidewalks stay two');
    const leg=routeOnGraph(net,{lat:37,lng:-119},{lat:37.0005,lng:-118.998});
    assert.ok(leg.distance<300,'along the street and its sidewalk, never via the other cell');
  }finally{delete globalThis.location;}
});

test('a map that keeps failing is retried less and less often',async t=>{
  browser(t);
  const {downloadPack,listPacks,resumePacks,needsResume}=await import('../public/packs.js');
  t.mock.method(globalThis,'fetch',async url=>{
    if(url==='/healthz')return Response.json({ok:true});
    if(url==='/api/elevation-weather/pack')return new Response(null,{status:503});
    if(url.includes('/api/network-cell/'))return new Response(null,{status:502});// the server cannot give its network
    return new Response(new Uint8Array(10),{headers:{'content-type':'image/png'}});
  });
  const p=await downloadPack({name:'Stuck',area:{bounds:{s:37.001,n:37.003,w:-119.003,e:-119.001}},layers:['terrain'],id:'stuck'});
  assert.ok(p.failed>0&&needsResume(p));
  await resumePacks({soon:true});
  let now=(await listPacks())[0];assert.equal(now.resumeTries,1);assert.ok(now.resumeAfter>Date.now()+3500000);assert.equal(needsResume(now),false);
  globalThis.indexedDB.rows.set('stuck',{...now,resumeAfter:0});
  await resumePacks({soon:true});now=(await listPacks())[0];assert.equal(now.resumeTries,2);assert.ok(now.resumeAfter>Date.now()+7100000);
});

test('an unreachable snap with no usable saved area reports connectivity and preserves the drawn leg',async t=>{
  browser(t);
  const {snapOffline}=await import('../public/offline-network.js');
  const {calculate}=await import('../public/route-edit.js');
  const start={lat:37,lng:-119},end={lat:37.01,lng:-119};
  for(const network of [null,{elements:[],bounds:{south:32,north:33,west:-118,east:-117}}]){
    const offline={snap:(_,read)=>read(),getJSON:async()=>network};
    const route={anchors:[start,end],legs:[{mode:'snap',points:[start,end]}]};
    const original=structuredClone(route);
    await assert.rejects(calculate(route,[0],()=>snapOffline(offline,{start,end},'tiles')),{
      message:"Can't reach your server. Use Straight line for now, or save an offline area."
    });
    assert.deepEqual(route,original);
  }
});

test('offline graph errors reach the editor for both trip and downloaded cell graphs',async t=>{
  const cache=browser(t),{snapOffline}=await import('../public/offline-network.js');
  const {calculate}=await import('../public/route-edit.js');
  const start={lat:37.029,lng:-119.011},end={lat:37.029,lng:-119.009};
  const offline={snap:(_,load)=>load(),getJSON:async()=>({elements:[]})};
  const snap=()=>snapOffline(offline,{start,end,lenient:true},'tiles');
  await assert.rejects(snap(),/^Error: No walkable paths in this map area/);
  // A valid nearby cell has a trail, but both anchors are over 1500 metres from it.
  cache.set(origin+'/api/network-cell/1850/-5951.json',Response.json(cellNetwork(1850,-5951)));
  await assert.rejects(snap(),/^Error: No walkable path within 1500 m/);
  const route={anchors:[start,end],legs:[{mode:'snap',points:[]}]},reported=[];
  await calculate(route,[0],snap,null,{onOffTrail:value=>reported.push(value)});
  assert.deepEqual(route.legs[0].offTrail,[[0,1]]);
  assert.equal(reported[0].none,true);
});

test('a saved area that fails falls back to the trip graph covering both ends',async t=>{
  const cache=browser(t),{snapOffline}=await import('../public/offline-network.js');
  const start={lat:37.029,lng:-119.011},end={lat:37.029,lng:-119.009};
  cache.set(origin+'/api/network-cell/1850/-5951.json',Response.json(cellNetwork(1850,-5951)));
  const trip={elements:[
    {type:'node',id:1,lat:37.029,lon:-119.0111},{type:'node',id:2,lat:37.029,lon:-119.0089},
    {type:'way',id:9,nodes:[1,2],tags:{highway:'path'}}],bounds:{south:37,north:37.1,west:-119.1,east:-119}};
  const offline={snap:(_,load)=>load(),getJSON:async()=>trip};
  const leg=await snapOffline(offline,{start,end,lenient:true},'tiles');
  assert.ok(leg.points.length>=2);assert.equal(leg.stale,true);
});
