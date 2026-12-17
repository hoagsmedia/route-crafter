import test from 'node:test';
import {addDetected} from '../lib/detected.mjs';
import assert from 'node:assert/strict';
import http from 'node:http';
import {listen} from './support/server.mjs';
import {DatabaseSync} from 'node:sqlite';
import {Networks,routeWidening,nearestRoad} from '../lib/network.mjs';
import {routeOnGraph} from '../public/routing.js';

// A stand-in for cluster/trails: a footpath, a freeway bridge over it, and a viewpoint.
const area={elements:[{type:'node',id:1,lat:32.95,lon:-117},{type:'node',id:2,lat:32.96,lon:-117},{type:'node',id:3,lat:32.955,lon:-117.01},{type:'node',id:4,lat:32.955,lon:-116.99},
  {type:'node',id:5,lat:32.958,lon:-117.001,tags:{tourism:'viewpoint'}},
  {type:'way',id:10,nodes:[1,2],tags:{highway:'path',name:'Canyon Trail'}},{type:'way',id:11,nodes:[3,4],tags:{highway:'motorway',ref:'I 15',bridge:'yes'}}]};
async function serve(handler){
  const server=http.createServer(handler);
  await listen(server);
  return server;
}

test('map areas come from the homelab trail network, without freeways in the walking graph',async t=>{
  const asked=[];const s=await serve((req,res)=>{asked.push(req.url);res.setHeader('Content-Type','application/json');res.end(JSON.stringify(area));});t.after(()=>s.close());
  const n=new Networks(new DatabaseSync(':memory:'),{trails:`http://127.0.0.1:${s.address().port}`});
  const v=await n.get([{lat:32.951,lng:-117},{lat:32.959,lng:-117}]);
  assert.match(asked[0],/^\/area\?s=32\.9[0-9]*&w=-117\.0[0-9]*&n=32\.9[0-9]*&e=-116\.9[0-9]*$/);
  assert.deepEqual(v.elements.filter(e=>e.type==='way').map(e=>e.id),[10]);
  assert.equal(v.structures.length,1);assert.match(v.provider,/Route Crafter server/);
  assert.ok(routeOnGraph(v,{lat:32.951,lng:-117},{lat:32.959,lng:-117}).points.length>=2);
  // The second tap in the same area is answered from the local cache.
  await n.get([{lat:32.951,lng:-117},{lat:32.959,lng:-117}]);assert.equal(asked.length,1);
});

test('Forest Service trails from the trail network are credited to the Forest Service, not only OpenStreetMap',async t=>{
  const withUsfs={elements:[...area.elements,{type:'node',id:-20000000002,lat:32.95,lon:-117.005},{type:'way',id:-20000000003,nodes:[1,-20000000002],tags:{highway:'path',name:'Ridge Trail',source:'USFS National Forest System Trails'}}]};
  let response;
  const server=await serve((req,res)=>{
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify(response));
  });
  t.after(()=>server.close());
  // Use a fresh cache for each response from the same trail service.
  const get=async data=>{
    response=data;
    const db=new DatabaseSync(':memory:');
    try{
      const trails='http://127.0.0.1:'+server.address().port;
      return await new Networks(db,{trails}).get([{lat:32.951,lng:-117},{lat:32.959,lng:-117}]);
    }finally{db.close();}
  };
  const v=await get(withUsfs);
  assert.match(v.provider,/US Forest Service/);assert.match(v.attribution,/OpenStreetMap contributors.*US Forest Service/);
  const w=await get(area);assert.doesNotMatch(w.provider+w.attribution,/Forest Service/);
  // A mapped trail that only gained its Forest Service name and id is credited too.
  const named={elements:area.elements.map(e=>e.id===10?{...e,tags:{...e.tags,'usfs:trail_cn':'123'}}:e)};
  const x=await get(named);
  assert.match(x.attribution,/US Forest Service/);
});

test('outside homelab coverage it falls back to OpenStreetMap, and a refused dense area says why',async t=>{
  const s=await serve((req,res)=>{res.statusCode=404;res.end('{}');});t.after(()=>s.close());
  const realFetch=globalThis.fetch;t.after(()=>{globalThis.fetch=realFetch;});
  globalThis.fetch=async(url,opts)=>String(url).startsWith('https://api.openstreetmap.org/')?new Response('You requested too many nodes (limit is 50000).',{status:400}):realFetch(url,opts);
  const n=new Networks(new DatabaseSync(':memory:'),{trails:`http://127.0.0.1:${s.address().port}`});
  await assert.rejects(n.get([{lat:32.72,lng:-117.23}]),/too much map data.*Straight line/);
});

test('an invalid trail service address is ignored',()=>{
  assert.equal(new Networks(new DatabaseSync(':memory:'),{trails:'http://x/; rm -rf'}).trails,'');
});

test('sidewalk data is added only when a route asks for it, and areas are cached without it',async t=>{
  const s=await serve((req,res)=>{res.setHeader('Content-Type','application/json');res.end(JSON.stringify(area));});t.after(()=>s.close());
  let reads=0;const detected={lines:[[{lat:32.95003,lng:-117.0001},{lat:32.95997,lng:-117.0001}]],current(){reads++;return this.lines;},add(elements,bounds){return addDetected(elements,this.current(),bounds);}};
  const db=new DatabaseSync(':memory:'),n=new Networks(db,{trails:`http://127.0.0.1:${s.address().port}`,detected});
  const pts=[{lat:32.951,lng:-117},{lat:32.959,lng:-117}];
  const plain=await n.get(pts);assert.equal(reads,0);assert.ok(!plain.elements.some(e=>e.tags?.['rc:detected']));
  const routed=await n.get(pts,{sidewalks:true});assert.ok(routed.elements.some(e=>e.tags?.['rc:detected']));
  assert.equal(await n.get(pts,{sidewalks:true}),routed);// reused while the data is unchanged
  assert.ok(!db.prepare('SELECT body FROM networks').get().body.includes('rc:detected'));
});

test('driving directions go to the nearest road a car may use, never a path, track or private road',()=>{
  const node=(id,lat,lon)=>({type:'node',id,lat,lon}),T={lat:36.4537,lng:-118.1702};
  const net={elements:[node(1,36.4538,-118.1703),node(2,36.4560,-118.1702),node(3,36.4541,-118.1700),node(4,36.4550,-118.1690),node(5,36.4600,-118.1700),node(6,36.4610,-118.1700),node(7,36.4539,-118.1701),node(8,36.4545,-118.1695),
    {type:'way',id:10,nodes:[1,2],tags:{highway:'path',name:'Trail'}},
    {type:'way',id:11,nodes:[3,4],tags:{highway:'service',access:'private',name:'Ranch road'}},
    {type:'way',id:12,nodes:[7,8],tags:{highway:'track'}},
    {type:'way',id:13,nodes:[5,6],tags:{highway:'tertiary',name:'Horseshoe Meadow Road'}}]};
  const r=nearestRoad(net,T);assert.equal(r.road,'Horseshoe Meadow Road');assert.equal(r.lat,36.46);assert.ok(r.metres>600&&r.metres<800);
  assert.equal(nearestRoad({elements:net.elements.filter(e=>e.id!==13)},T),null,'no drivable road: none');
});

test('a trail that swings out of the box around two taps is found over a wider area, not called disconnected',async t=>{
  // A and B are 2 km apart; the only trail between them goes about 5 km west and back (over a pass, say).
  const nodes=[[1,37,-118.30],[7,37,-118.31],[2,37,-118.36],[3,37.02,-118.36],[8,37.02,-118.31],[4,37.02,-118.30],[5,37.01,-118.2],[6,37.011,-118.2]];
  const all=[...nodes.map(([id,lat,lon])=>({type:'node',id,lat,lon})),{type:'way',id:10,nodes:[1,7,2,3,8,4],tags:{highway:'path',name:'Pass Trail'}},{type:'way',id:11,nodes:[5,6],tags:{highway:'path',name:'Other Trail'}}];
  // Like the trail service: only what lies inside the area asked for.
  const asked=[];const s=await serve((req,res)=>{const q=new URL(req.url,'http://x').searchParams,[S,W,N,E]=['s','w','n','e'].map(k=>+q.get(k));asked.push(W);
    const inside=new Set(all.filter(e=>e.type==='node'&&e.lat>=S&&e.lat<=N&&e.lon>=W&&e.lon<=E).map(e=>e.id));
    // A trail leaving the area is cut where it leaves: each run of points inside is a way of its own.
    const ways=all.filter(e=>e.type==='way').flatMap(w=>{const runs=[[]];for(const id of w.nodes){if(inside.has(id))runs.at(-1).push(id);else runs.push([]);}
      return runs.filter(r=>r.length>1).map((nodes,i)=>({...w,id:w.id*100+i,nodes}));});
    res.setHeader('Content-Type','application/json');res.end(JSON.stringify({elements:[...all.filter(e=>e.type==='node'&&inside.has(e.id)),...ways]}));});t.after(()=>s.close());
  const n=new Networks(new DatabaseSync(':memory:'),{trails:`http://127.0.0.1:${s.address().port}`});
  const A={lat:37,lng:-118.30},B={lat:37.02,lng:-118.30},route=async margin=>routeOnGraph(await n.get([A,B],{margin}),A,B);
  await assert.rejects(route(),/disconnected/,'the usual box around the taps cuts the trail');
  const r=await routeWidening(route);
  assert.ok(r.points.some(p=>p.lng<=-118.359),'it follows the trail out west and back');assert.equal(asked.length,3,'the usual area, then the two wider ones');
  // Places with no trail between them at all still say so.
  const C={lat:37.01,lng:-118.2};
  await assert.rejects(routeWidening(async margin=>routeOnGraph(await n.get([A,C],{margin}),A,C)),/disconnected/);
});

test('large trail areas join each element once and fail if any tile fails',async t=>{
  const asked=[];
  t.mock.method(globalThis,'fetch',async url=>{const q=new URL(url).searchParams,[s,w,n,e]=['s','w','n','e'].map(k=>+q.get(k));asked.push([s,w,n,e]);
    assert.ok(n-s<=.35&&e-w<=.35,'every tile within the service limit');
    return Response.json({elements:[{type:'node',id:1,lat:s,lon:w},{type:'node',id:asked.length+10,lat:n,lon:e}]});});
  const net=new Networks({exec(){}},{trails:'http://trails:8080'});
  const v=await net.trailArea(36.40,-118.40,37.00,-118.10);
  assert.equal(asked.length,2);// 0.6° tall → 2 rows, 0.3° wide → 1 column
  assert.deepEqual(v.elements.map(e=>e.id).sort((a,b)=>a-b),[1,11,12]);// node 1 in both tiles: once
  t.mock.method(globalThis,'fetch',async()=>new Response('no',{status:500}));
  assert.equal(await net.trailArea(36.40,-118.40,37.00,-118.10),null);
});

// A small OpenStreetMap API answer: one footpath.
const osmXML=`<osm><node id="1" lat="32.95" lon="-117"/><node id="2" lat="32.96" lon="-117"/><way id="10"><nd ref="1"/><nd ref="2"/><tag k="highway" v="path"/></way></osm>`;
const point=i=>({lat:33+i*.1,lng:-117});
const tick=()=>new Promise(r=>setImmediate(r));
// Public downloads that finish only when told: `open` holds the pending ones.
function heldDownloads(t){
  const held={open:[],asked:0,inFlight:0,most:0};
  t.mock.method(globalThis,'fetch',async url=>{assert.match(String(url),/^https:\/\/api\.openstreetmap\.org\//);held.asked++;held.inFlight++;held.most=Math.max(held.most,held.inFlight);
    await new Promise(r=>held.open.push(r));held.inFlight--;return new Response(osmXML);});
  return held;
}

test('five new areas at once all load, with at most two public downloads in flight',async t=>{
  const held=heldDownloads(t),n=new Networks(new DatabaseSync(':memory:'));
  const all=Promise.all([0,1,2,3,4].map(i=>n.get([point(i)])));
  for(let i=0;i<20&&held.asked<5;i++){await tick();held.open.splice(0).forEach(r=>r());}
  const nets=await all;
  assert.equal(nets.length,5);assert.ok(nets.every(v=>v.elements.some(e=>e.type==='way')));
  assert.equal(held.asked,5);assert.equal(held.most,2,'never more than two public requests at a time');
});

test('a ninth waiter, and a wait of 20 s, get the busy error; a local lookup never downloads',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const held=heldDownloads(t),n=new Networks(new DatabaseSync(':memory:'));
  const running=[0,1].map(i=>n.get([point(i)])),waiting=[2,3,4,5,6,7,8,9].map(i=>n.get([point(i)]));
  waiting.forEach(p=>p.catch(()=>{}));
  await tick();assert.equal(held.asked,2);
  await assert.rejects(n.get([point(10)]),/Two map areas are already downloading/,'the ninth waiter');
  // A local lookup (water on the map) neither downloads nor waits, even for an area being downloaded.
  await assert.rejects(n.get([point(0)],{local:true}),/Not in the server's map data/);
  await assert.rejects(n.get([point(11)],{local:true}),/Not in the server's map data/);
  assert.equal(held.asked,2);
  t.mock.timers.tick(20000);
  for(const p of waiting)await assert.rejects(p,/Two map areas are already downloading/);
  held.open.splice(0).forEach(r=>r());assert.equal((await Promise.all(running)).length,2);
});

test('the memo holds many small areas and drops the least recently used past its size budget',async t=>{
  t.mock.method(globalThis,'fetch',async()=>new Response(osmXML));
  const n=new Networks(new DatabaseSync(':memory:'));
  const first=[];for(let i=0;i<20;i++)first.push(await n.get([point(i)]));
  for(let i=0;i<20;i++)assert.equal(await n.get([point(i)]),first[i],'all 20 kept in memory');
  // A budget of about three areas: the fourth pushes out the one used longest ago.
  const chars=n.memo.values().next().value.chars,small=new Networks(new DatabaseSync(':memory:'),{memoMB:chars*3.5/1e6});
  const a=await small.get([point(0)]),b=await small.get([point(1)]),c=await small.get([point(2)]);
  assert.equal(await small.get([point(0)]),a);// a is now the most recently used
  await small.get([point(3)]);
  assert.equal(await small.get([point(0)]),a);assert.equal(await small.get([point(2)]),c);
  assert.notEqual(await small.get([point(1)]),b,'b was evicted and is read again from the cache database');
});

test('with the trail service, an hour-old area answers at once and is refreshed in the background',async t=>{
  let clock=Date.parse('2026-12-01T12:00Z');t.mock.method(Date,'now',()=>clock);
  let respond=()=>Response.json(area),asked=0;t.mock.method(globalThis,'fetch',async()=>{asked++;return respond();});
  const unhandled=[],onUnhandled=e=>unhandled.push(e);process.on('unhandledRejection',onUnhandled);t.after(()=>process.off('unhandledRejection',onUnhandled));
  const db=new DatabaseSync(':memory:'),n=new Networks(db,{trails:'http://trails:8080'}),pts=[{lat:32.951,lng:-117},{lat:32.959,lng:-117}];
  const v1=await n.get(pts);assert.equal(asked,1);
  const settle=async()=>{for(let i=0;i<20&&n.refreshing.size;i++)await tick();assert.equal(n.refreshing.size,0);};
  // Unchanged map data: the same object survives (its routing graph with it) and only the fetch time is stored.
  clock+=3600001;const body=db.prepare('SELECT body FROM networks').get().body;
  assert.equal(await n.get(pts),v1);await settle();assert.equal(asked,2);
  assert.equal(db.prepare('SELECT body FROM networks').get().body,body);assert.equal(db.prepare('SELECT fetched FROM networks').get().fetched,clock);
  assert.equal(v1.fetchedAt,new Date(clock).toISOString(),'the kept object shows the new fetch time');
  assert.equal(await n.get(pts),v1);assert.equal(asked,2,'fresh again: no refresh');
  // A refresh that never answers does not hold up the request.
  clock+=3600001;let finish;respond=()=>new Promise(r=>{finish=r;});
  assert.equal(await Promise.race([n.get(pts),new Promise(r=>setTimeout(()=>r('waited'),200))]),v1);
  assert.equal(await n.get(pts),v1);assert.equal(asked,3,'one refresh per area');
  // When it answers with new data, the next call sees it.
  finish(Response.json({elements:[...area.elements,{type:'node',id:6,lat:32.957,lon:-117,tags:{natural:'spring'}}]}));await settle();
  const v2=await n.get(pts);assert.notEqual(v2,v1);assert.ok(v2.elements.some(e=>e.id===6));
  // A failed refresh changes nothing and leaves no unhandled rejection.
  clock+=3600001;respond=()=>{throw TypeError('fetch failed');};
  assert.equal(await n.get(pts),v2);await settle();assert.equal(await n.get(pts),v2);
  await tick();assert.deepEqual(unhandled,[]);
  // A day-old copy is fetched again while the request waits.
  clock+=86400000;respond=()=>Response.json(area);
  const v3=await n.get(pts);assert.ok(!v3.elements.some(e=>e.id===6));
});

test('with the trail service, an area from a public download is refreshed on demand, never in the background',async t=>{
  let clock=Date.parse('2026-12-01T12:00Z');t.mock.method(Date,'now',()=>clock);
  // Outside trail-service coverage: the trail service says no, the public API answers (when released).
  let release=null,publicAsked=0;
  t.mock.method(globalThis,'fetch',async url=>{if(String(url).startsWith('http://trails:8080/'))return new Response('no',{status:404});
    publicAsked++;if(release===null)return new Response(osmXML);await new Promise(r=>{release=r;});return new Response(osmXML);});
  const n=new Networks(new DatabaseSync(':memory:'),{trails:'http://trails:8080'});
  const v1=await n.get([point(0)]);assert.equal(publicAsked,1);assert.match(v1.provider,/OpenStreetMap map API/);
  clock+=3600001;release=undefined;
  const next=n.get([point(0)]);
  assert.equal(await Promise.race([next,new Promise(r=>setTimeout(()=>r('waited'),100))]),'waited','the request waits for its refresh');
  assert.equal(n.refreshing.size,0,'no background refresh');assert.equal(publicAsked,2);
  release();assert.equal(await next,v1,'unchanged data: the same object');assert.equal(v1.fetchedAt,new Date(clock).toISOString());
});
