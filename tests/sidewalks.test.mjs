import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {baseName,parseSegments,markMissingSidewalks,MissingSidewalks} from '../lib/sidewalks.mjs';
import {routeOnGraph} from '../public/routing.js';
// A street along lat 32.75 in four 100 m stretches; the City lists the middle two as missing a sidewalk.
const nodes=[0,1,2,3,4].map(i=>({type:'node',id:i+1,lat:32.75,lon:-117.2+i*.00107}));
const street={type:'way',id:9,nodes:[1,2,3,4,5],tags:{highway:'residential',name:'Voltaire Street'}};
const city={features:[{properties:{rd20full:'VOLTAIRE ST'},geometry:{type:'LineString',coordinates:[[-117.2+.00107,32.75005],[-117.2+.00321,32.75005]]}}]};
test('street names match without their street-type word',()=>{assert.equal(baseName('VOLTAIRE ST'),baseName('Voltaire Street'));assert.equal(baseName('FAMOSA BL'),baseName('Famosa Boulevard'));assert.notEqual(baseName('Voltaire St'),baseName('Catalina Blvd'));});
test('only the listed stretch of a street is marked sidewalk=no',()=>{const out=markMissingSidewalks([...nodes,street],parseSegments(city)),ways=out.filter(e=>e.type==='way');
  assert.deepEqual(ways.map(w=>[w.nodes,w.tags.sidewalk||null]),[[[1,2],null],[[2,3,4],'no'],[[4,5],null]]);assert.equal(street.tags.sidewalk,undefined);
  // Routing still runs end to end across the split street.
  assert.ok(routeOnGraph({elements:out},{lat:32.75,lng:-117.2},{lat:32.75,lng:-117.2+4*.00107}).distance>390);});
test('another street, or OSM sidewalk tags, are left alone',()=>{const other={...street,tags:{highway:'residential',name:'Catalina Boulevard'}},tagged={...street,tags:{...street.tags,sidewalk:'separate'}};
  for(const w of [other,tagged]){const els=[...nodes,w];assert.equal(markMissingSidewalks(els,parseSegments(city)),els);}});
test('the list downloads once, is kept on the server, and a failure never blocks routing',async t=>{
  const warn=t.mock.method(console,'warn',()=>{});let calls=0;const db=new DatabaseSync(':memory:');
  const ok=new MissingSidewalks(db,{fetch:async()=>{calls++;return {ok:true,json:async()=>city};}});
  assert.deepEqual(await ok.current(),[]);await ok.loading;assert.equal((await ok.current()).length,1);assert.equal(calls,1);
  assert.equal((await new MissingSidewalks(db,{fetch:async()=>{throw Error('offline');}}).current()).length,1);
  const down=new MissingSidewalks(new DatabaseSync(':memory:'),{fetch:async()=>{throw Error('offline');}});const els=[...nodes,street];
  assert.equal(await down.mark(els),els);await down.loading;
  assert.match(warn.mock.calls[0].arguments[0],/not refreshed/);});
import {parseDetected,addDetected} from '../lib/detected.mjs';
import {walkCost} from '../public/routing.js';
test('AI-detected sidewalks join the walking graph at their ends and are mildly preferred',()=>{
  // A residential street along lat 32.75 (nodes 1–5); a detected sidewalk 8 m north of it from node 1 to node 5.
  const near=[{lat:32.75007,lng:-117.2+.00002},{lat:32.75007,lng:-117.2+4*.00107-.00002}];
  const fc={features:[{properties:{status:'new'},geometry:{type:'LineString',coordinates:near.map(p=>[p.lng,p.lat])}},{properties:{status:'mapped'},geometry:{type:'LineString',coordinates:near.map(p=>[p.lng,p.lat])}}]};
  const lines=parseDetected(fc);assert.equal(lines.length,1);// "mapped" lines are already in OSM
  const els=addDetected([...nodes,street],lines,{south:32.7,north:32.8,west:-117.3,east:-117.1});
  const ways=els.filter(e=>e.type==='way'&&e.tags['rc:detected']);assert.equal(ways.length,3);// the sidewalk and two joins
  const streetNodes=els.find(e=>e.type==='way'&&e.tags.highway==='residential').nodes;assert.ok(ways.slice(1).every(w=>streetNodes.includes(w.nodes[1])),'each join lands on the street');
  const r=routeOnGraph({elements:els},{lat:32.75,lng:-117.2},{lat:32.75,lng:-117.2+4*.00107});
  assert.ok(r.points.some(p=>p.lat===32.75007),'the route follows the detected sidewalk');
  assert.ok(walkCost({highway:'footway','rc:detected':'yes'})<walkCost({highway:'residential'})&&walkCost({highway:'footway','rc:detected':'yes'})>walkCost({highway:'footway'}));
  assert.equal(addDetected(els,lines,{south:0,north:1,west:0,east:1}),els);});

test('an AI-detected sidewalk is left out when it joins nothing, or would link streets the map does not link',()=>{
  // Two dead-end streets 9 m apart (a wall between them), and a detection whose ends land on both.
  const n=(id,lat,lng)=>({type:'node',id,lat,lon:lng});
  const els=[n(1,32.75,-117.2),n(2,32.75,-117.199),n(3,32.75008,-117.199),n(4,32.75008,-117.198),
    {type:'way',id:10,nodes:[1,2],tags:{highway:'residential'}},{type:'way',id:11,nodes:[3,4],tags:{highway:'residential'}}];
  const bounds={south:32.7,north:32.8,west:-117.3,east:-117.1};
  const bridge=[[{lat:32.75003,lng:-117.19905},{lat:32.75005,lng:-117.19895}]];
  assert.throws(()=>routeOnGraph({elements:addDetected(els,bridge,bounds)},{lat:32.75,lng:-117.2},{lat:32.75008,lng:-117.198}),/disconnected/,'no invented crossing');
  const island=[[{lat:32.7503,lng:-117.1997},{lat:32.7503,lng:-117.1993}]];// 33 m from both streets
  assert.ok(!addDetected(els,island,bounds).some(e=>e.tags?.['rc:detected']),'no unconnected island');
  // Along street 10, from one end to the other: kept, and two lines meeting mid-block share a node.
  const along=[[{lat:32.75005,lng:-117.19998},{lat:32.75005,lng:-117.1995}],[{lat:32.75005,lng:-117.1995},{lat:32.75005,lng:-117.19902}]];
  const out=addDetected(els,along,bounds),ways=out.filter(e=>e.type==='way'&&e.tags['rc:detected']);
  assert.equal(ways.length,5);// two lines, joined at both ends and where they meet
  const lines=ways.filter(w=>w.nodes.length>2);assert.equal(lines.length,2);assert.equal(lines[0].nodes.at(-1),lines[1].nodes[0]);
  assert.ok(routeOnGraph({elements:out},{lat:32.75006,lng:-117.1995},{lat:32.75,lng:-117.2}).points.length>=2);
});

test('City street names match OSM spellings',()=>{
  for(const [city,osm] of [['05TH AV','5th Avenue'],['W WASHINGTON ST','West Washington Street'],['CAM DEL RIO NORTH','Camino del Rio North'],['MT ACADIA BL','Mount Acadia Boulevard'],['ST JAMES PL','Saint James Place']])
    assert.equal(baseName(city),baseName(osm),city);
});

test('an AI-detected sidewalk joins partway, at an intersection it passes, and its end can join the middle of a block',()=>{
  // A 300 m street (nodes 1, 2, 3) with a side street at node 2; a detection 6 m beside it from 30 m to 270 m.
  const n=(id,lat,lng)=>({type:'node',id,lat,lon:lng}),k=1/93600;
  const els=[n(1,32.75,-117.2),n(2,32.75,-117.2+150*k),n(3,32.75,-117.2+300*k),n(4,32.749,-117.2+150*k),
    {type:'way',id:10,nodes:[1,2,3],tags:{highway:'residential'}},{type:'way',id:12,nodes:[2,4],tags:{highway:'residential'}}];
  const line=[[{lat:32.75005,lng:-117.2+30*k},{lat:32.75005,lng:-117.2+270*k}]];
  const out=addDetected(els,line,{south:32.7,north:32.8,west:-117.3,east:-117.1});
  const joins=out.filter(e=>e.type==='way'&&e.tags['rc:detected']&&e.nodes.length===2);
  assert.ok(joins.some(w=>w.nodes[1]===2),'joined at the intersection it passes');
  const street=out.find(e=>e.id===10);assert.ok(street.nodes.length>3,'its ends join the street mid-block, on new points in the street');
  assert.deepEqual([street.nodes[0],street.nodes.at(-1)],[1,3]);
  assert.ok(routeOnGraph({elements:out},{lat:32.75006,lng:-117.2+100*k},{lat:32.749,lng:-117.2+150*k}).points.length>=2);
});

// Review findings (Fable 5.2, GPT-6.2 Astra): a detection must never link what the plain map does not link nearby.
const K=1/93600,L=1/110540,B={south:32.7,north:32.8,west:-117.3,east:-117.1};
const nd=(id,x,y,tags)=>({type:'node',id,lat:32.75+y*L,lon:-117.2+x*K,...(tags?{tags}:{})});
const wy=(id,nodes,tags={})=>({type:'way',id,nodes,tags:{highway:'residential',...tags}});
const ln=(...xy)=>[xy.map(([x,y])=>({lat:32.75+y*L,lng:-117.2+x*K}))];
const routes=(els,a,b)=>{try{return routeOnGraph({elements:els},{lat:a.lat,lng:a.lon},{lat:b.lat,lng:b.lon}).distance;}catch{return null;}};
test('an end lying on a node of an unlinked street does not link it',()=>{
  // Street A along y=0 with a side street; dead-end street B starts 6 m off A and is not linked to it.
  const els=[nd(1,0,0),nd(2,100,0),nd(3,200,0),nd(4,100,-80),nd(5,20,6),nd(6,20,80),wy(10,[1,2,3]),wy(11,[2,4]),wy(12,[5,6])];
  const out=addDetected(els,ln([20,6],[180,6]),B);
  assert.equal(routes(out,els[5],els[0]),null);
});
test('a false sidewalk across the tips of a U-shaped street adds no shortcut',()=>{
  const els=[nd(1,0,0),nd(2,0,-100),nd(3,24,-100),nd(4,24,0),wy(10,[1,2,3,4])];
  const before=routes(els,els[0],els[3]);
  const out=addDetected(els,[...ln([0,2],[24,2]),...ln([0,2],[2,-60])],B);
  assert.ok(routes(out,els[0],els[3])>before*.9);
});
test('a detection does not bypass a gate walkers may not pass, or reverse a one-way footway',()=>{
  const gate=[nd(1,0,0),nd(2,60,0,{foot:'no'}),nd(3,120,0),wy(10,[1,2,3])];
  assert.equal(routes(addDetected(gate,ln([5,6],[115,6]),B),gate[0],gate[2]),null);
  const one=[nd(1,0,0),nd(2,60,0),nd(3,120,0),wy(10,[1,2,3],{highway:'footway','oneway:foot':'yes'})];
  assert.equal(routes(addDetected(one,ln([5,4],[115,4]),B),one[2],one[0]),null);
});
test('a detection under a footbridge does not join the bridge',()=>{
  // A footbridge over the street, with ramps down to it 60 m apart.
  const els=[nd(1,0,0),nd(8,40,0),nd(9,160,0),nd(2,200,0),nd(5,60,4),nd(6,100,4),nd(7,140,4),wy(10,[1,8,9,2]),wy(11,[5,6,7],{highway:'footway',bridge:'yes',layer:'1'}),wy(13,[8,5],{highway:'footway'}),wy(14,[7,9],{highway:'footway'})];
  const out=addDetected(els,ln([10,5],[190,5]),B);
  assert.deepEqual(out.find(e=>e.id===11).nodes,[5,6,7]);
  assert.ok(!out.some(e=>e.type==='way'&&e.tags['rc:detected']&&e.nodes.some(id=>[5,6,7].includes(id))));
});
test('joins on one long edge support each other; partway joins need no end joins; plain bends are not intersections',()=>{
  const long=[nd(1,0,0),nd(2,400,0),wy(10,[1,2])];
  assert.ok(addDetected(long,ln([170,3],[230,3]),B).some(e=>e.tags?.['rc:detected']),'kept beside the middle of a 400 m edge');
  const two=[nd(1,0,0),nd(2,100,0),nd(3,200,0),nd(4,300,0),nd(5,100,-80),nd(6,200,-80),wy(10,[1,2,3,4]),wy(11,[2,5]),wy(12,[3,6])];
  const mids=addDetected(two,ln([60,40],[60,5],[240,5],[240,40]),B);
  assert.ok(mids.some(e=>e.type==='way'&&e.tags['rc:detected']&&e.nodes.length===2),'joined at the two intersections it passes');
  const bend=[nd(1,0,0),nd(2,100,0),nd(3,200,0),wy(10,[1,2,3])];
  assert.ok(!addDetected(bend,ln([20,5],[180,5]),B).some(e=>e.type==='way'&&e.tags['rc:detected']&&e.nodes.includes(2)));
});
test('very many detected points do not overflow',()=>{
  const lines=Array.from({length:1600},(_,i)=>({lat:32.70+i*1e-5,lng:-117.29}));
  assert.doesNotThrow(()=>addDetected([nd(1,0,0),nd(2,10,0),wy(10,[1,2])],lines.map(p=>[p,{lat:p.lat,lng:p.lng+.005}]),B));
});

// Review hardening (Fable 5.2 and Astra 6.2 reviews, 2026-11-20).
import {DetectedSidewalks} from '../lib/detected.mjs';
import {Networks} from '../lib/network.mjs';
import {mkdtempSync,writeFileSync,utimesSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const KX=1/93600,LY=1/110540,AREA={south:32.7,north:32.8,west:-117.3,east:-117.1};
const at=(id,x,y,tags)=>({type:"node",id,lat:32.75+y*LY,lon:-117.2+x*KX,...(tags?{tags}:{})});
const lineAt=(...xy)=>xy.map(([x,y])=>({lat:32.75+y*LY,lng:-117.2+x*KX}));
const detectedWays=els=>els.filter(e=>e.type==='way'&&e.tags['rc:detected']);

test('a long detection beside a locked gate never links the two sides, however many joins it has',()=>{
  // A footway closed by a foot=no gate in the middle, and a detection 2 m beside it the whole way (over 200 joins).
  for(const half of [700,1200]){const n=2*half/50,ns=Array.from({length:n+1},(_,i)=>at(i+1,i*50,0,i===n/2?{barrier:'gate',foot:'no'}:undefined));
    const els=[...ns,{type:'way',id:10,nodes:ns.map(x=>x.id),tags:{highway:'footway'}}];
    const out=addDetected(els,[lineAt([3,2],[2*half-3,2])],AREA);
    assert.throws(()=>routeOnGraph({elements:out},{lat:ns[0].lat,lng:ns[0].lon},{lat:ns[n].lat,lng:ns[n].lon}),/disconnected/,`half ${half} m`);}});

test('detected lines are never bridged across a bad point, and malformed features are skipped',()=>{
  const f=coordinates=>({features:[{properties:{status:'new'},geometry:{type:'LineString',coordinates}}]});
  const a=[-117.2,32.75],b=[-117.1999,32.75],c=[-117.1,32.75],d=[-117.0999,32.75];
  assert.deepEqual(parseDetected(f([a,b,null,c,d])).map(l=>l.length),[2,2],'split at the bad point, not joined across 9 km');
  const e=[-117.1993,32.75],g=[-117.1992,32.75];// 60 m on: close enough that only the bad point separates them
  assert.deepEqual(parseDetected(f([a,b,null,e,g])).map(l=>l.length),[2,2],'split at a bad point even when the gap is short');
  assert.deepEqual(parseDetected(f([a,b,c,d])).map(l=>l.length),[2,2],'an over-long step splits the line');
  assert.equal(parseDetected(f('oops')).length,0);assert.equal(parseDetected({features:[null,{geometry:{type:'MultiLineString',coordinates:5}}]}).length,0);
  assert.equal(parseDetected({features:'nope'}).length,0);});

test('an indoor or upper-level footway is never a join target',()=>{
  // A ground street 20 m south; an indoor walkway on level 1 right beside the detection.
  for(const tags of [{highway:'footway',indoor:'yes'},{highway:'footway',level:'1'}]){
    const els=[at(1,0,0),at(2,200,0),{type:'way',id:1,nodes:[1,2],tags:{highway:'residential'}},at(3,0,26),at(4,200,26),{type:'way',id:2,nodes:[3,4],tags}];
    const out=addDetected(els,[lineAt([5,30],[195,30])],AREA);
    assert.ok(detectedWays(out).every(w=>!w.nodes.includes(3)&&!w.nodes.includes(4)),JSON.stringify(tags));
    assert.ok(out.find(e=>e.type==='way'&&e.id===2).nodes.length===2,'the walkway gets no inserted join points');}});

test('a join never crosses a ground railway or freeway',()=>{
  // A road at y=0, a railway at y=7 beside it, and a detection at y=12 on the far side of the tracks.
  const els=[at(1,0,0),at(2,300,0),{type:'way',id:1,nodes:[1,2],tags:{highway:'secondary'}}];
  const rail=[{kind:'rail',cls:'rail',bridge:false,tunnel:false,coords:[[32.75+7*LY,-117.2-50*KX],[32.75+7*LY,-117.2+350*KX]]}];
  assert.ok(detectedWays(addDetected(els,[lineAt([10,12],[290,12])],AREA)).length>0,'joined without the railway');
  assert.equal(detectedWays(addDetected(els,[lineAt([10,12],[290,12])],AREA,rail)).length,0,'left out with it');
  const bridge=[{...rail[0],bridge:true}];
  assert.ok(detectedWays(addDetected(els,[lineAt([10,12],[290,12])],AREA,bridge)).length>0,'a rail bridge overhead is no barrier');});

test('the detected file reloads on any change, and a damaged file keeps the last good copy',t=>{
  const warn=t.mock.method(console,'warn',()=>{});
  const dir=mkdtempSync(join(tmpdir(),'rc-detected-')),file=join(dir,'d.geojson');
  const fc=n=>JSON.stringify({features:Array.from({length:n},(_,i)=>({properties:{status:'new'},geometry:{type:'LineString',coordinates:[[-117.2,32.75+i*.001],[-117.1999,32.75+i*.001]]}}))});
  const d=new DetectedSidewalks(file);assert.equal(d.current().length,0,'no file');
  writeFileSync(file,fc(1));assert.equal(d.current().length,1);
  writeFileSync(file,'{"features":[');assert.equal(d.current().length,1,'half-written: previous copy kept');
  assert.match(warn.mock.calls[0].arguments[0],/keeping the previous copy/);
  const T=1700000000;utimesSync(file,T,T);d.current();const before=statSync(file).mtimeMs;
  writeFileSync(file,fc(2)+' '.repeat(Math.max(0,fs0(file)-fc(2).length)));utimesSync(file,T,T);assert.equal(statSync(file).mtimeMs,before);
  assert.equal(d.current().length,2,'replaced with the same modification time: reloaded');});
const fs0=f=>statSync(f).size;

test('simultaneous route requests share one sidewalk build',async()=>{
  let builds=0;const detected={lines:[1],current(){return this.lines;},add(els){builds++;return [...els];}};
  const sidewalks={segments:[],async current(){return [];},async mark(els){await new Promise(setImmediate);return els;}};
  const nets=new Networks(new DatabaseSync(':memory:'),{detected,sidewalks});const net={elements:[],bounds:AREA,structures:[]};
  const [a,b]=await Promise.all([nets.withSidewalks(net),nets.withSidewalks(net)]);
  assert.equal(builds,1);assert.equal(a,b);});

test('a trail server answer that is not a map area falls back to the next provider',async()=>{
  const real=globalThis.fetch,asked=[];
  globalThis.fetch=async url=>{asked.push(String(url));return String(url).startsWith('http://trails.test:1')?{ok:true,json:async()=>({error:'incomplete'})}:
    {ok:true,status:200,text:async()=>'<osm><node id="1" lat="32.75" lon="-117.2"/><node id="2" lat="32.751" lon="-117.2"/><way id="3"><nd ref="1"/><nd ref="2"/><tag k="highway" v="footway"/></way></osm>'};};
  try{const nets=new Networks(new DatabaseSync(':memory:'),{trails:'http://trails.test:1'});const net=await nets.get([{lat:32.75,lng:-117.2}]);
    assert.equal(asked.length,2);assert.match(net.provider,/OpenStreetMap map API/);assert.ok(net.elements.some(e=>e.type==='way'));}
  finally{globalThis.fetch=real;}});

test('the city list matches street types and rejects damaged, empty or incomplete replacements',async()=>{
  const court={...street,tags:{highway:'residential',name:'Voltaire Court'}};
  assert.equal(markMissingSidewalks([...nodes,court],parseSegments(city)).filter(e=>e.tags?.sidewalk).length,0,'VOLTAIRE ST does not mark Voltaire Court');
  assert.equal(parseSegments({features:[null,{properties:{rd20full:'A ST'},geometry:{type:'LineString'}},...city.features]}).length,1,'malformed features skipped');
  const db=new DatabaseSync(':memory:');let calls=0;const two={features:[...city.features,{properties:{rd20full:'CATALINA BL'},geometry:{type:'LineString',coordinates:[[-117.25,32.72],[-117.249,32.72]]}}]};
  const warn=console.warn;console.warn=()=>{};
  try{const ms=new MissingSidewalks(db,{fetch:async()=>{calls++;return {ok:true,json:async()=>calls===1?two:{features:[]}};}});
    db.exec('CREATE TABLE IF NOT EXISTS city_sidewalks (key TEXT PRIMARY KEY, body TEXT NOT NULL, fetched INTEGER NOT NULL)');
    db.prepare("INSERT INTO city_sidewalks VALUES ('missing',?,?)").run('{"error":"corrupt"}',Date.now());
    await ms.current();await ms.loading;assert.equal(calls,1,'empty saved copy refreshed');assert.equal((await ms.current()).length,2);
    ms.segments=[...ms.segments,...ms.segments];// pretend the list was twice as long
    const before=ms.segments.length;await ms.refresh();assert.equal(ms.segments.length,before,'an empty answer is not saved');
    const shrink=new MissingSidewalks(new DatabaseSync(':memory:'),{fetch:async()=>({ok:true,json:async()=>city})});shrink.segments=parseSegments(two).concat(parseSegments(two));
    await shrink.refresh();assert.equal(shrink.segments.length,4,'a list that lost more than half is not trusted');}
  finally{console.warn=warn;}});

test('detected sidewalks respect railway crossings, bridge points and area limits',()=>{
  // Two roads 40 m apart, linked by a street at x=110; a railway between them at y=20; a detection from road to road at x=100.
  const els=[at(1,0,0),at(2,200,0),at(3,0,40),at(4,200,40),at(5,110,0),at(6,110,40),
    {type:'way',id:1,nodes:[1,5,2],tags:{highway:'residential'}},{type:'way',id:2,nodes:[3,6,4],tags:{highway:'residential'}},{type:'way',id:3,nodes:[5,6],tags:{highway:'residential'}}];
  const rail=[{kind:'rail',cls:'rail',bridge:false,tunnel:false,coords:[[32.75+20*LY,-117.2-50*KX],[32.75+20*LY,-117.2+250*KX]]}];
  const line=[lineAt([100,3],[100,37])];
  assert.ok(detectedWays(addDetected(els,line,AREA)).length>0,'kept without the railway');
  assert.equal(detectedWays(addDetected(els,line,AREA,rail)).length,0,'the line itself crosses the railway');
  // A footway node shared with a freeway bridge that only the structures describe is never a join point.
  const foot=[at(1,0,0),at(2,100,0),{type:'way',id:1,nodes:[1,2],tags:{highway:'footway'}}];
  const deck=[{kind:'road',cls:'motorway',bridge:true,tunnel:false,coords:[[+(32.75).toFixed(6),+(-117.2+100*KX).toFixed(6)],[+(32.75+50*LY).toFixed(6),+(-117.2+100*KX).toFixed(6)]]}];
  foot[1]={...foot[1],lat:deck[0].coords[0][0],lon:deck[0].coords[0][1]};
  const bridged=addDetected(foot,[lineAt([5,5],[100,5])],AREA,deck);
  assert.ok(detectedWays(addDetected(foot,[lineAt([5,5],[100,5])],AREA)).some(w=>w.nodes.includes(2)),'joins the node without the bridge');
  assert.ok(detectedWays(bridged).every(w=>!w.nodes.includes(2)),'not with it');
  // The point budget stops before allocating: 1,100 km of detected line in one area.
  assert.throws(()=>addDetected(foot,[Array.from({length:1101},(_,i)=>({lat:32.75,lng:-117.2+i*999*KX}))],{south:32,north:33,west:-118,east:-100}),/more than/);
  // At 80° a degree of longitude is short: a detection 8 m east of a north-south street still joins it.
  const k=1/(111320*Math.cos(80*Math.PI/180)),n80=[{type:'node',id:1,lat:80,lon:0},{type:'node',id:2,lat:80.002,lon:0},{type:'way',id:1,nodes:[1,2],tags:{highway:'residential'}}];
  assert.ok(detectedWays(addDetected(n80,[[{lat:80.0001,lng:8*k},{lat:80.0019,lng:8*k}]],{south:79.9,north:80.1,west:-1,east:1})).length>0);});

test('Overpass keeps node tags and a smaller city list needs two matching downloads',async()=>{
  const real=globalThis.fetch,env=process.env.OVERPASS_URL;let sent='';
  process.env.OVERPASS_URL='http://overpass.test/api';globalThis.fetch=async(url,o)=>{sent=String(o?.body||'');return {ok:true,status:200,text:async()=>JSON.stringify({elements:[{type:'node',id:1,lat:32.75,lon:-117.2,tags:{barrier:'gate',foot:'no'}}]})};};
  try{const net=await new Networks(new DatabaseSync(':memory:')).get([{lat:32.75,lng:-117.2}]);
    assert.match(decodeURIComponent(sent.replace(/\+/g,' ')),/out body;>;out body qt;/);assert.equal(net.elements[0].tags.foot,'no');assert.equal(net.nodeTags,true);}
  finally{globalThis.fetch=real;if(env===undefined)delete process.env.OVERPASS_URL;else process.env.OVERPASS_URL=env;}
  const warn=console.warn;console.warn=()=>{};
  try{const ms=new MissingSidewalks(new DatabaseSync(':memory:'),{fetch:async()=>({ok:true,json:async()=>city})});ms.segments=Array(4).fill(parseSegments(city)[0]);
    await ms.refresh();assert.equal(ms.segments.length,4,'first smaller answer doubted');await ms.refresh();assert.equal(ms.segments.length,1,'the same answer again is believed');}
  finally{console.warn=warn;}});
