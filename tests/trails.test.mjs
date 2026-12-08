import test from 'node:test';
import {addDetected} from '../lib/detected.mjs';
import assert from 'node:assert/strict';
import http from 'node:http';
import {DatabaseSync} from 'node:sqlite';
import {Networks,routeWidening,nearestRoad} from '../lib/network.mjs';
import {routeOnGraph} from '../public/routing.js';

// A stand-in for cluster/trails: a footpath, a freeway bridge over it, and a viewpoint.
const area={elements:[{type:'node',id:1,lat:32.95,lon:-117},{type:'node',id:2,lat:32.96,lon:-117},{type:'node',id:3,lat:32.955,lon:-117.01},{type:'node',id:4,lat:32.955,lon:-116.99},
  {type:'node',id:5,lat:32.958,lon:-117.001,tags:{tourism:'viewpoint'}},
  {type:'way',id:10,nodes:[1,2],tags:{highway:'path',name:'Canyon Trail'}},{type:'way',id:11,nodes:[3,4],tags:{highway:'motorway',ref:'I 15',bridge:'yes'}}]};
const serve=handler=>new Promise(done=>{const s=http.createServer(handler).listen(0,'127.0.0.1',()=>done(s));});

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
  const s=await serve((req,res)=>{res.setHeader('Content-Type','application/json');res.end(JSON.stringify(withUsfs));});t.after(()=>s.close());
  const n=new Networks(new DatabaseSync(':memory:'),{trails:`http://127.0.0.1:${s.address().port}`});
  const v=await n.get([{lat:32.951,lng:-117},{lat:32.959,lng:-117}]);
  assert.match(v.provider,/US Forest Service/);assert.match(v.attribution,/OpenStreetMap contributors.*US Forest Service/);
  const plain=new Networks(new DatabaseSync(':memory:'),{trails:`http://127.0.0.1:${(await serve((req,res)=>{res.end(JSON.stringify(area));}).then(x=>{t.after(()=>x.close());return x;})).address().port}`});
  const w=await plain.get([{lat:32.951,lng:-117},{lat:32.959,lng:-117}]);assert.doesNotMatch(w.provider+w.attribution,/Forest Service/);
  // A mapped trail that only gained its Forest Service name and id is credited too.
  const named={elements:area.elements.map(e=>e.id===10?{...e,tags:{...e.tags,'usfs:trail_cn':'123'}}:e)};
  const s2=await serve((req,res)=>{res.end(JSON.stringify(named));});t.after(()=>s2.close());
  const x=await new Networks(new DatabaseSync(':memory:'),{trails:`http://127.0.0.1:${s2.address().port}`}).get([{lat:32.951,lng:-117},{lat:32.959,lng:-117}]);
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
